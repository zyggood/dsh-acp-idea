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

import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { createInterface } from 'node:readline/promises'
import { PACKAGE_VERSION } from './version.js'

export const AGENT_AUTH_METHOD_ID = 'deepseek-account'
export const TERMINAL_AUTH_METHOD_ID = 'dsh-terminal-auth'

/**
 * Open a URL in the user's default system browser without blocking or writing to stdout.
 * @param {string} url
 * @returns {boolean}
 */
export function openBrowserUrl(url) {
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) return false
  try {
    let child
    if (process.platform === 'win32') {
      child = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url], {
        stdio: 'ignore',
        detached: true,
        windowsHide: true,
      })
    } else if (process.platform === 'darwin') {
      child = spawn('open', [url], { stdio: 'ignore', detached: true })
    } else {
      child = spawn('xdg-open', [url], { stdio: 'ignore', detached: true })
    }
    child.on('error', () => {})
    child.unref?.()
    return true
  } catch {
    return false
  }
}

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
 * - Advertises standard ACP Agent Auth (`id: "deepseek-account"`, `type: "agent"`)
 *   when DSH's `ctx.deepseekAccount` service is mounted (browser OAuth flow).
 * - Advertises Terminal Auth (`id: "dsh-terminal-auth"`) ONLY when the client
 *   explicitly enabled terminal authentication capability (`clientCapabilities.auth.terminal`
 *   and/or legacy `_meta["terminal-auth"]`).
 *
 * @param {any} initializeParams
 * @param {{
 *   ctx?: any,
 *   hasAccountService?: boolean,
 *   authCommand?: string,
 *   authArgs?: string[],
 *   dshHome?: string,
 *   env?: Record<string, string | undefined>,
 * }} [options]
 * @returns {Array<any>}
 */
export function buildAuthMethods(initializeParams, options = {}) {
  const methods = []
  const hasAccountService =
    options.hasAccountService ?? Boolean(options.ctx?.get?.('deepseekAccount')?.startSignIn)

  if (hasAccountService) {
    methods.push({
      id: AGENT_AUTH_METHOD_ID,
      type: 'agent',
      name: 'Sign in with DeepSeek Account',
      description: 'Sign in via browser OAuth using your DeepSeek account',
    })
  }

  const caps = initializeParams?.clientCapabilities
  if (caps && typeof caps === 'object') {
    const hasStandard = caps.auth?.terminal === true
    const hasLegacyMeta = caps._meta?.['terminal-auth'] === true
    if (hasStandard || hasLegacyMeta) {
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
      methods.push(method)
    }
  }
  return methods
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
 * Check whether a persisted DeepSeek account grant (`records: account/deepseek`) exists
 * on disk inside `$DSH_HOME/.credentials.yaml`.
 *
 * @param {{ dshHome?: string, credentialsPath?: string }} [options]
 * @returns {boolean}
 */
export function hasDeepSeekAccountRecordInFile({ dshHome, credentialsPath } = {}) {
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
  let inRecords = false
  for (const line of lines) {
    if (/^records:\s*(?:#.*)?$/.test(line)) {
      inRecords = true
      continue
    }
    if (!inRecords) continue
    if (line.trim() === '' || /^\s*#/.test(line)) continue
    if (!/^\s/.test(line)) break
    if (/^\s{2}['"]?(?:deepseek-account-platform\/default|account\/deepseek)['"]?:\s*(?:#.*)?$/.test(line)) {
      return true
    }
  }
  return false
}

/**
 * Check whether a DeepSeek API key is configured via env, `.credentials.yaml`,
 * or `ctx.deepseekAuth` API-key candidates.
 * @param {any} ctx
 * @param {{ env?: Record<string, string | undefined>, dshHome?: string }} [options]
 * @returns {Promise<boolean>}
 */
export async function hasConfiguredApiKey(ctx, { env = process.env, dshHome } = {}) {
  if (typeof env.DEEPSEEK_API_KEY === 'string' && env.DEEPSEEK_API_KEY.trim().length > 0) {
    return true
  }
  if (hasCredentialRefInFile('DEEPSEEK_API_KEY', { dshHome: dshHome ?? env.DSH_HOME })) {
    return true
  }
  const deepseekAuth = ctx?.get?.('deepseekAuth')
  if (deepseekAuth && typeof deepseekAuth.candidates === 'function') {
    try {
      const candidates =
        deepseekAuth.candidates({
          consumer: 'dsh-acp-idea',
          accepts: ['api-key'],
          billing: 'auto',
          route: 'deepseek-official',
          destination: { path: '/v1/messages' },
        }) ?? []
      for (const candidate of candidates) {
        if (typeof candidate?.configured !== 'function') continue
        try {
          if ((await candidate.configured()) === true) return true
        } catch {
          // ignore individual probe errors
        }
      }
    } catch {
      // ignore candidates errors
    }
  }
  return false
}

/**
 * Check whether a DeepSeek Account OAuth grant is configured via `ctx.deepseekAccount`
 * or persisted in `$DSH_HOME/.credentials.yaml`.
 * @param {any} ctx
 * @param {{ env?: Record<string, string | undefined>, dshHome?: string }} [options]
 * @returns {Promise<boolean>}
 */
export async function hasConfiguredDeepSeekAccount(ctx, { env = process.env, dshHome } = {}) {
  const deepseekAccount = ctx?.get?.('deepseekAccount')
  if (typeof deepseekAccount?.getState === 'function') {
    const state = await deepseekAccount.getState().catch(() => undefined)
    if (state?.status === 'credential-stored' || state?.signedIn === true) {
      return true
    }
  }
  return hasDeepSeekAccountRecordInFile({ dshHome: dshHome ?? env.DSH_HOME })
}

/**
 * When DeepSeek Account OAuth is signed in and no `DEEPSEEK_API_KEY` is configured,
 * hide the unconfigured `deepseek-official` provider from the ACP model picker so
 * IDE clients do not keep re-selecting an unusable route.
 * @param {any} ctx
 * @param {{ env?: Record<string, string | undefined>, dshHome?: string }} [options]
 * @returns {Promise<boolean>}
 */
export async function shouldHideUnconfiguredDeepSeekApi(ctx, options = {}) {
  return (await hasConfiguredDeepSeekAccount(ctx, options)) && !(await hasConfiguredApiKey(ctx, options))
}

/**
 * Prefer the `deepseek-account` route when the default route is unset or
 * `deepseek-official`, DeepSeek Account OAuth is signed in, and no API key is configured.
 * @param {any} ctx
 * @param {{ provider?: string, model?: string, reasoningEffort?: string } | undefined} route
 * @param {{ env?: Record<string, string | undefined>, dshHome?: string }} [options]
 * @returns {Promise<{ provider?: string, model?: string, reasoningEffort?: string } | undefined>}
 */
export async function resolvePreferredDeepSeekRoute(ctx, route, options = {}) {
  if (route?.provider && route.provider !== 'deepseek-official') {
    return route
  }
  if (!(await shouldHideUnconfiguredDeepSeekApi(ctx, options))) {
    return route
  }

  const providers = typeof ctx?.llm?.listProviders === 'function' ? ctx.llm.listProviders() : []
  const hasAccountProvider = providers.some((p) => p?.id === 'deepseek-account')
  let models = []
  if (typeof ctx?.llm?.listModels === 'function') {
    try {
      models = (await ctx.llm.listModels('deepseek-account')) ?? []
    } catch {
      models = []
    }
  }
  if (!hasAccountProvider && models.length === 0) {
    return route
  }

  const model = models[0]?.id || 'deepseek-flash'
  return {
    provider: 'deepseek-account',
    model,
    ...(route?.reasoningEffort !== undefined ? { reasoningEffort: route.reasoningEffort } : {}),
  }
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

  const deepseekAccount = ctx?.get?.('deepseekAccount')
  if (typeof deepseekAccount?.getState === 'function') {
    const state = await deepseekAccount.getState().catch(() => undefined)
    if (state?.status === 'credential-stored' || state?.signedIn === true) {
      return { authenticated: true }
    }
  }

  if (typeof env.DEEPSEEK_API_KEY === 'string' && env.DEEPSEEK_API_KEY.trim().length > 0) {
    return { authenticated: true }
  }

  if (hasCredentialRefInFile('DEEPSEEK_API_KEY', { dshHome: dshHome ?? env.DSH_HOME })) {
    return { authenticated: true }
  }

  if (hasDeepSeekAccountRecordInFile({ dshHome: dshHome ?? env.DSH_HOME })) {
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
 * Run the standard ACP Agent Auth browser OAuth flow backed by DSH's native
 * `ctx.deepseekAccount` service. When no `webServer` service is mounted (e.g.
 * standalone `acp` profile), spins up an ephemeral `127.0.0.1` callback server
 * and temporarily provides `webServer` for the duration of the sign-in attempt.
 *
 * @param {any} ctx
 * @param {{
 *   version?: string,
 *   locale?: string,
 *   signal?: AbortSignal,
 *   openUrl?: (url: string) => boolean,
 *   timeoutMs?: number,
 *   logger?: any,
 * }} [options]
 * @returns {Promise<{ signedIn: true }>}
 */
export async function signInWithDeepSeekAccount(ctx, options = {}) {
  const {
    version = PACKAGE_VERSION,
    locale,
    signal,
    openUrl = openBrowserUrl,
    timeoutMs = 180_000,
    logger = ctx?.logger,
  } = options

  const account = ctx?.get?.('deepseekAccount')
  if (
    !account ||
    typeof account.startSignIn !== 'function' ||
    typeof account.watchState !== 'function'
  ) {
    throw new Error('DeepSeek Account sign-in service is not mounted in this DSH runtime.')
  }

  const isSignedIn = (state) => state?.status === 'credential-stored' || state?.signedIn === true
  const getAttempt = (state) => state?.attempt ?? state?.login

  const hostCtx = ctx
  const existingWebServer = ctx.get?.('webServer')
  const ephemeral = existingWebServer === undefined
  const webServerOwner = existingWebServer ?? { ctx: hostCtx }
  let server
  let disposeWebServer
  let attemptId
  let opened = false
  let completed = false

  const watchController = new AbortController()
  const onCallerAbort = () => watchController.abort(signal?.reason)
  if (signal) {
    if (signal.aborted) throw new Error('DeepSeek account sign-in cancelled.')
    signal.addEventListener('abort', onCallerAbort, { once: true })
  }
  const timer = setTimeout(() => {
    watchController.abort(new Error('DeepSeek account sign-in timed out.'))
  }, timeoutMs)
  timer.unref?.()

  const trace = (msg) => {
    logger?.info?.(`acp-idea: ${msg}`)
  }

  try {
    let callbackOrigin
    if (ephemeral) {
      server = http.createServer((req, res) => {
        const reqPath = (req.url ?? '/').split('?')[0]
        trace(`callback request path=${reqPath}`)
        Promise.resolve()
          .then(() =>
            hostCtx.waterfall(webServerOwner, 'webserver/request', req, res, () => {
              if (!res.headersSent) res.writeHead(404).end()
            }),
          )
          .catch((error) => {
            logger?.warn?.(
              `acp-idea: oauth callback dispatch failed: ${error instanceof Error ? error.message : String(error)}`,
            )
            if (!res.headersSent) res.writeHead(500).end()
            else res.destroy()
          })
      })
      await new Promise((resolveListen, rejectListen) => {
        server.once('error', rejectListen)
        server.listen(0, '127.0.0.1', resolveListen)
      })
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      if (!port) throw new Error('Failed to bind local OAuth callback port.')
      callbackOrigin = `http://127.0.0.1:${port}`
      webServerOwner.port = port
      webServerOwner.url = callbackOrigin
      if (typeof hostCtx.provide === 'function') {
        disposeWebServer = hostCtx.provide('webServer', webServerOwner)
        const deadline = Date.now() + 500
        while (hostCtx.get?.('webServer') === undefined && Date.now() < deadline) {
          await new Promise((res) => setTimeout(res, 10))
        }
      }
      trace(`ephemeral callback server ready origin=${callbackOrigin} webServerVisible=${hostCtx.get?.('webServer') !== undefined}`)
    } else if (typeof existingWebServer.url === 'string' && /^http:\/\/(?:127\.0\.0\.1|localhost):\d+/i.test(existingWebServer.url)) {
      callbackOrigin = new URL(existingWebServer.url).origin
      trace(`reusing existing webServer origin=${callbackOrigin}`)
    } else if (typeof existingWebServer.port === 'number' && existingWebServer.port > 0) {
      callbackOrigin = `http://127.0.0.1:${existingWebServer.port}`
      trace(`reusing existing webServer origin=${callbackOrigin}`)
    } else {
      throw new Error('Running webServer does not expose a loopback callback origin.')
    }

    const clientInfo = {
      version,
      locale: locale || Intl.DateTimeFormat().resolvedOptions().locale || 'en-US',
      timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
    }

    const openAuthorizeUrl = (url) => {
      opened = true
      const didOpen = openUrl(url)
      trace(`opening browser -> ${didOpen}`)
      if (!didOpen) {
        logger?.warn?.(`acp-idea: open this URL in your browser to sign in: ${url}`)
      }
    }

    const startedState = await account.startSignIn(clientInfo, callbackOrigin, 'web')
    const startedAttempt = getAttempt(startedState)
    attemptId = startedAttempt?.id ?? attemptId
    trace(
      `started status=${startedState?.status} phase=${startedAttempt?.phase} hasUrl=${Boolean(startedAttempt?.authorizeUrl)}`,
    )
    if (startedAttempt?.phase === 'succeeded') {
      completed = true
      return { signedIn: true }
    }
    if (!opened && startedAttempt?.phase === 'waiting-browser' && typeof startedAttempt.authorizeUrl === 'string') {
      openAuthorizeUrl(startedAttempt.authorizeUrl)
    }

    for await (const update of account.watchState(watchController.signal)) {
      const state = update?.state
      const attempt = getAttempt(state)
      if (attempt?.id) attemptId = attempt.id
      trace(
        `update type=${update?.type} status=${state?.status} phase=${attempt?.phase} hasUrl=${Boolean(attempt?.authorizeUrl)}`,
      )

      if (!opened && attempt?.phase === 'waiting-browser' && typeof attempt.authorizeUrl === 'string') {
        openAuthorizeUrl(attempt.authorizeUrl)
      }

      if (attempt?.phase === 'succeeded') {
        completed = true
        return { signedIn: true }
      }

      if (attempt?.phase === 'failed' || attempt?.phase === 'expired' || attempt?.phase === 'cancelled') {
        throw new Error(
          `DeepSeek account sign-in ${attempt.phase}${attempt.errorCode ? ` (${attempt.errorCode})` : ''}`,
        )
      }
    }

    if (watchController.signal.aborted) {
      throw watchController.signal.reason instanceof Error
        ? watchController.signal.reason
        : new Error('DeepSeek account sign-in aborted.')
    }
    throw new Error('DeepSeek account sign-in ended before completing.')
  } finally {
    clearTimeout(timer)
    if (signal) signal.removeEventListener('abort', onCallerAbort)
    watchController.abort()
    if (!completed && attemptId && typeof account.cancelSignIn === 'function') {
      await account.cancelSignIn(attemptId).catch(() => {})
    }
    if (server) {
      await new Promise((resolveClose) => {
        server.close(() => resolveClose())
        server.closeAllConnections?.()
      })
    }
    if (typeof disposeWebServer === 'function') {
      try {
        disposeWebServer()
      } catch {
        // ignore dispose errors
      }
    }
  }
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
