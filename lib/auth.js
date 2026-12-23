/**
 * ACP Terminal Auth & `AUTH_REQUIRED` helper module for `dsh-acp-idea`.
 *
 * Keeps auth negotiation compliant with the ACP specification & Registry:
 * - Only advertises `type: "terminal"` in `initialize.authMethods` when the
 *   client explicitly enables terminal authentication capability.
 * - Checks DSH `ctx.deepseekAuth` (and `DEEPSEEK_API_KEY` env) before creating
 *   sessions on DeepSeek-managed routes, failing open for DSH 0.2.x and custom
 *   third-party providers.
 * - Provides an interactive `--auth` / `--login` flow that writes credentials
 *   safely into `$DSH_HOME/.credentials.yaml` (`version: 1`, `refs:` mapping,
 *   mode `0600` on POSIX) compatible with `@deepseek-ai/dsh-credentials-local`.
 *
 * @module dsh-acp-idea/lib/auth
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { createInterface } from 'node:readline/promises'

export const TERMINAL_AUTH_METHOD_ID = 'dsh-terminal-auth'

/**
 * Determine whether the connecting ACP client advertised terminal authentication support.
 * @param {any} initializeParams
 * @returns {boolean}
 */
export function clientSupportsTerminalAuth(initializeParams) {
  const caps = initializeParams?.clientCapabilities
  if (!caps || typeof caps !== 'object') return false
  return caps.auth?.terminal === true || caps._meta?.['terminal-auth'] === true
}

function resolveLegacyTerminalAuthLaunch(options = {}) {
  const env = options.env ?? process.env
  const command =
    options.authCommand ||
    env.DSH_ACP_IDEA_AUTH_COMMAND ||
    (env.ELECTRON_RUN_AS_NODE ? 'node' : process.execPath)

  let args
  if (Array.isArray(options.authArgs) && options.authArgs.length > 0) {
    args = options.authArgs
  } else if (env.DSH_ACP_IDEA_AUTH_ARGS) {
    try {
      const parsed = JSON.parse(env.DSH_ACP_IDEA_AUTH_ARGS)
      if (Array.isArray(parsed) && parsed.length > 0) {
        args = parsed.map(String)
      }
    } catch {
      // fall through to default launcher path
    }
  }
  if (!args) {
    args = [resolve(import.meta.dirname, '..', 'bin', 'dsh-acp-idea.mjs'), '--auth']
    const dshHome = options.dshHome ?? env.DSH_HOME
    if (dshHome) args.push('--dsh-home', dshHome)
  }
  return { command, args }
}

/**
 * Build the `authMethods` array for the ACP `initialize` response.
 * Per ACP spec, `type: "terminal"` MUST only be advertised when the client
 * enabled its terminal authentication capability (`clientCapabilities.auth.terminal`).
 * For clients that advertise the legacy `_meta["terminal-auth"]` extension
 * (e.g. JetBrains IntelliJ IDEA 2026.3 / Zed), includes `_meta["terminal-auth"]`
 * with `{ command, args, label }` so the IDE can launch the interactive login flow.
 *
 * @param {any} initializeParams
 * @param {{ authCommand?: string, authArgs?: string[], dshHome?: string, env?: Record<string, string | undefined> }} [options]
 * @returns {Array<any>}
 */
export function buildAuthMethods(initializeParams, options = {}) {
  const caps = initializeParams?.clientCapabilities
  if (!caps || typeof caps !== 'object') return []
  const hasStandard = caps.auth?.terminal === true
  const hasLegacyMeta = caps._meta?.['terminal-auth'] === true
  if (!hasStandard && !hasLegacyMeta) return []

  const label = 'Configure DeepSeek API Key (Terminal)'
  const method = {
    id: TERMINAL_AUTH_METHOD_ID,
    name: label,
    description: 'Interactively save DEEPSEEK_API_KEY into $DSH_HOME/.credentials.yaml',
  }
  if (hasStandard) {
    method.type = 'terminal'
    method.args = ['--auth']
  }
  if (hasLegacyMeta) {
    const { command, args } = resolveLegacyTerminalAuthLaunch(options)
    method._meta = {
      'terminal-auth': {
        command,
        args,
        label,
      },
    }
  }
  return [method]
}

/**
 * Check whether a non-empty credential reference exists on disk inside
 * `$DSH_HOME/.credentials.yaml` (`version: 1` `refs:` section or flat legacy layout).
 * Avoids false `AUTH_REQUIRED` responses before `dsh-credentials-local` completes its
 * asynchronous `Service.init` reload.
 *
 * @param {string} refName
 * @param {{ dshHome?: string, credentialsPath?: string }} [options]
 * @returns {boolean}
 */
export function hasCredentialRefInFile(refName, { dshHome, credentialsPath } = {}) {
  if (typeof refName !== 'string' || !/^[A-Z_][A-Z0-9_]*$/.test(refName)) return false
  const filePath = resolve(
    credentialsPath || join(dshHome || process.env.DSH_HOME || join(homedir(), '.dsh'), '.credentials.yaml'),
  )
  if (!existsSync(filePath)) return false
  let text
  try {
    text = readFileSync(filePath, 'utf8')
  } catch {
    return false
  }
  const lines = text.split(/\r?\n/)
  const hasVersion = lines.some((l) => /^version:\s*1\b/.test(l))
  const isNonEmptyValue = (raw) => {
    const trimmed = raw.trim()
    if (!trimmed) return false
    if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
      return trimmed.slice(1, -1).trim().length > 0
    }
    return true
  }

  if (hasVersion) {
    let inRefs = false
    const keyRe = new RegExp(`^\\s{2}${refName}:\\s*(.+?)\\s*$`)
    for (const line of lines) {
      if (/^refs:\s*(?:#.*)?$/.test(line)) {
        inRefs = true
        continue
      }
      if (!inRefs) continue
      if (line.trim() === '' || /^\s*#/.test(line)) continue
      if (!/^\s/.test(line)) break
      const m = line.match(keyRe)
      if (m) return isNonEmptyValue(m[1])
    }
    return false
  }

  const flatRe = new RegExp(`^${refName}:\\s*(.+?)\\s*$`)
  for (const line of lines) {
    if (line.trim() === '' || /^\s*#/.test(line)) continue
    const m = line.match(flatRe)
    if (m) return isNonEmptyValue(m[1])
  }
  return false
}

/**
 * Check whether the active default route has usable credentials configured.
 * Fails open when `ctx.deepseekAuth` is absent (DSH 0.2.x / minimal mocks) or
 * when the route belongs to a custom third-party provider.
 *
 * @param {any} ctx
 * @param {{ provider?: string, model?: string } | undefined} route
 * @param {{ env?: Record<string, string | undefined>, dshHome?: string }} [options]
 * @returns {Promise<{ authenticated: boolean, reason?: string }>}
 */
export async function checkAuthStatus(ctx, route, { env = process.env, dshHome } = {}) {
  const provider = route?.provider
  const deepseekAuth = ctx?.get?.('deepseekAuth')
  if (!deepseekAuth || typeof deepseekAuth.candidates !== 'function') {
    return { authenticated: true }
  }

  const routeKind = typeof deepseekAuth.routeKind === 'function' ? deepseekAuth.routeKind(provider) : undefined
  const isDeepSeekRoute =
    !provider ||
    provider === 'deepseek-official' ||
    provider === 'deepseek-account' ||
    routeKind === 'api-key' ||
    routeKind === 'account'

  if (!isDeepSeekRoute) {
    return { authenticated: true }
  }

  try {
    const candidates =
      deepseekAuth.candidates({
        consumer: 'dsh-acp-idea',
        accepts: ['account', 'api-key'],
        billing: 'auto',
        route: provider,
        destination: { path: '/v1/messages' },
      }) ?? []

    for (const candidate of candidates) {
      if (typeof candidate?.configured !== 'function') continue
      try {
        if ((await candidate.configured()) === true) {
          return { authenticated: true }
        }
      } catch {
        // Ignore individual candidate probe errors and continue checking others.
      }
    }
  } catch {
    return { authenticated: true }
  }

  if (typeof env.DEEPSEEK_API_KEY === 'string' && env.DEEPSEEK_API_KEY.trim().length > 0) {
    return { authenticated: true }
  }

  if (hasCredentialRefInFile('DEEPSEEK_API_KEY', { dshHome: dshHome ?? env.DSH_HOME })) {
    return { authenticated: true }
  }

  return {
    authenticated: false,
    reason: 'DeepSeek credentials not configured. Run with --auth or set DEEPSEEK_API_KEY in $DSH_HOME/.credentials.yaml.',
  }
}

/**
 * Produce a safe masked preview of an API key for terminal feedback.
 * @param {string} value
 * @returns {string}
 */
export function maskApiKey(value) {
  const chars = Array.from(String(value ?? ''))
  if (chars.length === 0) return ''
  const sepIndex = chars.findIndex((c) => c === '-' || c === '_')
  const prefixLen = sepIndex >= 0 && sepIndex < 8 ? sepIndex + 4 : 3
  const suffixLen = 4
  if (chars.length <= prefixLen + suffixLen + 4) {
    return '*'.repeat(chars.length)
  }
  return `${chars.slice(0, prefixLen).join('')}${'*'.repeat(chars.length - prefixLen - suffixLen)}${chars.slice(-suffixLen).join('')}`
}

/**
 * Insert or update a single entry under `refs:` in DSH's `version: 1` `.credentials.yaml`,
 * preserving untouched `refs:` entries, comments, and `records:`.
 *
 * @param {string} existingText
 * @param {string} refName
 * @param {string} rawValue
 * @returns {string}
 */
function upsertCredentialsYamlRef(existingText, refName, rawValue) {
  const encodedLine = `  ${refName}: ${JSON.stringify(rawValue)}`
  if (!existingText || existingText.trim().length === 0) {
    return `version: 1\nrefs:\n${encodedLine}\n`
  }

  const newline = existingText.includes('\r\n') ? '\r\n' : '\n'
  const lines = existingText.split(/\r?\n/)

  let refsIndex = -1
  for (let i = 0; i < lines.length; i += 1) {
    if (/^refs:\s*(?:\{\s*\})?\s*(?:#.*)?$/.test(lines[i])) {
      refsIndex = i
      break
    }
  }

  if (refsIndex === -1) {
    const trimmed = existingText.replace(/[\r\n]+$/, '')
    const hasVersion = /^version:\s*1\b/m.test(trimmed)
    const prefix = hasVersion ? trimmed : `version: 1${newline}${trimmed}`
    return `${prefix}${newline}refs:${newline}${encodedLine}${newline}`
  }

  // Handle inline empty mapping `refs: {}`
  if (/^refs:\s*\{\s*\}\s*(?:#.*)?$/.test(lines[refsIndex])) {
    lines[refsIndex] = 'refs:'
    lines.splice(refsIndex + 1, 0, encodedLine)
    return lines.join(newline) + (existingText.endsWith('\n') ? '' : newline)
  }

  // Scan inside the `refs:` block until the next top-level key (non-indented, non-comment, non-blank).
  let sectionEnd = lines.length
  const keyPattern = new RegExp(`^  ${refName}:(?:\\s|$)`)
  for (let i = refsIndex + 1; i < lines.length; i += 1) {
    const line = lines[i]
    if (line.trim() === '' || /^\s*#/.test(line)) continue
    if (!/^\s/.test(line)) {
      sectionEnd = i
      break
    }
    if (keyPattern.test(line)) {
      lines[i] = encodedLine
      return lines.join(newline) + (existingText.endsWith('\n') ? '' : newline)
    }
  }

  lines.splice(sectionEnd > refsIndex + 1 ? refsIndex + 1 : sectionEnd, 0, encodedLine)
  return lines.join(newline) + (existingText.endsWith('\n') ? '' : newline)
}

/**
 * Persist a credential reference into `$DSH_HOME/.credentials.yaml` (`version: 1`).
 *
 * @param {string} refName - POSIX uppercase env-style reference name (e.g. `DEEPSEEK_API_KEY`)
 * @param {string} value - non-empty secret value without newlines or NUL bytes
 * @param {{ dshHome?: string, credentialsPath?: string }} [options]
 * @returns {{ filePath: string, masked: string }}
 */
export function saveCredentialRefToFile(refName, value, { dshHome, credentialsPath } = {}) {
  if (typeof refName !== 'string' || !/^[A-Z_][A-Z0-9_]*$/.test(refName)) {
    throw new TypeError(`Invalid credential reference name: ${String(refName)}`)
  }
  if (typeof value !== 'string') {
    throw new TypeError('Credential value must be a string')
  }
  const trimmed = value.trim()
  if (trimmed.length === 0) {
    throw new Error(`Credential value for ${refName} must not be empty`)
  }
  if (/[\r\n\0]/.test(trimmed)) {
    throw new Error(`Credential value for ${refName} contains invalid control characters`)
  }

  const filePath = resolve(
    credentialsPath || join(dshHome || process.env.DSH_HOME || join(homedir(), '.dsh'), '.credentials.yaml'),
  )
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })

  const existingText = existsSync(filePath) ? readFileSync(filePath, 'utf8') : ''
  const nextText = upsertCredentialsYamlRef(existingText, refName, trimmed)
  writeFileSync(filePath, nextText, { encoding: 'utf8', mode: 0o600 })
  if (process.platform !== 'win32') {
    try {
      chmodSync(filePath, 0o600)
    } catch {
      // ignore chmod failures on filesystems without POSIX modes
    }
  }

  return { filePath, masked: maskApiKey(trimmed) }
}

/**
 * Interactive terminal authentication flow (`--auth` / `--login`).
 * Prompts for `DEEPSEEK_API_KEY` and writes it to `$DSH_HOME/.credentials.yaml`.
 *
 * @param {{
 *   dshHome?: string,
 *   credentialsPath?: string,
 *   input?: NodeJS.ReadableStream,
 *   output?: NodeJS.WritableStream,
 *   env?: Record<string, string | undefined>,
 * }} [options]
 * @returns {Promise<number>} process exit code (`0` on success, `1` on cancel/failure)
 */
export async function runInteractiveAuth({
  dshHome,
  credentialsPath,
  input = process.stdin,
  output = process.stderr,
  env = process.env,
} = {}) {
  const targetPath = resolve(
    credentialsPath || join(dshHome || env.DSH_HOME || join(homedir(), '.dsh'), '.credentials.yaml'),
  )
  output.write(`DeepSeek Harness ACP Authentication\n`)
  output.write(`Credentials file: ${targetPath}\n\n`)

  const rl = createInterface({ input, output })
  try {
    const answer = await rl.question('Enter DEEPSEEK_API_KEY (leave empty to cancel): ')
    const trimmed = answer.trim()
    if (!trimmed) {
      output.write('\nCancelled: no API key saved.\n')
      return 1
    }
    const { filePath, masked } = saveCredentialRefToFile('DEEPSEEK_API_KEY', trimmed, {
      dshHome: dshHome ?? env.DSH_HOME,
      credentialsPath,
    })
    output.write(`\nSaved DEEPSEEK_API_KEY (${masked}) to ${filePath}\n`)
    return 0
  } catch (error) {
    output.write(`\nFailed to save credentials: ${error instanceof Error ? error.message : String(error)}\n`)
    return 1
  } finally {
    rl.close()
  }
}
