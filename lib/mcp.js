/**
 * Standard ACP MCP-server declarations (`stdio` & Streamable `http`) translated
 * into Agent-scoped DSH MCP clients — including JetBrains IntelliJ IDEA's built-in
 * MCP server (`jetbrains_air_ide` when `use_idea_mcp: true` is enabled in `~/.jetbrains/acp.json`).
 *
 * Fail-soft by design for interactive IDE sessions: if an IDE-injected MCP server
 * fails initial startup or uses an unsupported transport, we log the error and let
 * `session/new` / `session/load` succeed (while `dsh-mcp-client` continues background
 * reconnection) instead of blocking IntelliJ IDEA from opening the chat session.
 *
 * @module dsh-acp-idea/lib/mcp
 */

import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { validateHeaderName, validateHeaderValue } from 'node:http'
import { delimiter, isAbsolute, join } from 'node:path'
import { IDEA_MCP_PROMPT_HINT, reconcileIdeaSessionTools } from './idea-tools.js'

export { IDEA_MCP_PROMPT_HINT }

const VALID_SERVER_NAME = /^[A-Za-z0-9_-]{1,32}$/

export class AcpMcpConfigError extends Error {
  constructor(message) {
    super(message)
    this.name = 'AcpMcpConfigError'
  }
}

/**
 * Produce a stable DSH tool namespace from ACP's human-readable server name.
 * @param {string} name
 * @returns {string}
 */
export function normalizeServerName(name) {
  if (typeof name !== 'string' || name.trim().length === 0 || /[\u0000-\u001f\u007f]/.test(name)) {
    throw new AcpMcpConfigError('mcpServers contains an invalid server name')
  }
  if (VALID_SERVER_NAME.test(name)) return name
  const slug =
    name
      .normalize('NFKD')
      .replace(/[^A-Za-z0-9_-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 20) || 'server'
  const hash = createHash('sha256').update(name).digest('hex').slice(0, 8)
  return `${slug}_${hash}`.slice(0, 32)
}

function entriesToRecord(entries, field, kind) {
  const result = Object.create(null)
  const names = new Set()
  for (const entry of entries ?? []) {
    if (!entry || typeof entry.name !== 'string' || typeof entry.value !== 'string') continue
    if (kind === 'header') {
      try {
        validateHeaderName(entry.name)
        validateHeaderValue(entry.name, entry.value)
      } catch {
        throw new AcpMcpConfigError(`${field} contains an invalid header entry`)
      }
    } else if (
      entry.name.length === 0 ||
      entry.name.includes('=') ||
      entry.name.includes('\0') ||
      entry.value.includes('\0')
    ) {
      throw new AcpMcpConfigError(`${field} contains an invalid environment entry`)
    }
    const identity = kind === 'header' ? entry.name.toLowerCase() : entry.name
    if (names.has(identity)) continue
    names.add(identity)
    result[entry.name] = entry.value
  }
  return result
}

function assertHttpUrl(value, field) {
  try {
    const url = new URL(value)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error('unsupported protocol')
    }
  } catch {
    throw new AcpMcpConfigError(`${field} must be an absolute HTTP(S) URL`)
  }
}

function validateClientConfig(index, parse) {
  try {
    return parse()
  } catch (error) {
    throw new AcpMcpConfigError(
      `mcpServers[${index}] is invalid: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

/**
 * Resolve a bare stdio command (e.g. `air-ide`) against forwarded IDE `PATH` entries
 * when running inside Desktop, so `StdioClientTransport` finds IDEA-injected CLIs.
 * @param {string} command
 * @param {Record<string, string>} env
 * @returns {string}
 */
function resolveCommandFromEnvPath(command, env) {
  if (!command || isAbsolute(command) || command.includes('/') || command.includes('\\')) {
    return command
  }
  const pathVal = env.PATH ?? env.Path ?? ''
  if (!pathVal) return command
  const exts = process.platform === 'win32' ? ['', '.exe', '.cmd', '.bat'] : ['']
  for (const dir of pathVal.split(delimiter)) {
    if (!dir) continue
    for (const ext of exts) {
      const candidate = join(dir, `${command}${ext}`)
      if (existsSync(candidate)) return candidate
    }
  }
  return command
}

/**
 * Mount one session's ACP MCP server list onto an Agent scope in parallel.
 * Individual MCP server connection failures are logged and contained so the IDE
 * chat session always opens cleanly.
 *
 * When running inside DSH Desktop, `clientEnv` carries IDEA-injected environment
 * variables (`AIR_CLI_ACCESS`, `AIR_CLI_SOCKET`, IDE `PATH`) forwarded from the
 * launcher so IDEA's built-in `jetbrains_air_ide` MCP server authenticates cleanly.
 *
 * @param {any} agentCtx
 * @param {Array<any>} servers
 * @param {string} sessionCwd
 * @param {any} McpClient - `@deepseek-ai/dsh-mcp-client` module.
 * @param {{
 *   logger?: any,
 *   failOnStartupError?: boolean,
 *   clientEnv?: Record<string, string>,
 *   isDisposed?: () => boolean,
 *   agent?: any,
 *   maskDshTools?: unknown,
 *   extraDenyTools?: unknown,
 *   ideaToolsState?: any,
 *   mountedDisposers?: Array<() => void>,
 * }} [options]
 * @returns {Promise<string[]>} mounted server names.
 */
export async function mountAcpMcpServers(agentCtx, servers, sessionCwd, McpClient, options = {}) {
  if (!Array.isArray(servers) || servers.length === 0) return []
  const logger = options.logger ?? agentCtx?.logger
  const failOnStartupError = options.failOnStartupError === true
  const clientEnv = options.clientEnv ?? {}
  const isDisposed = typeof options.isDisposed === 'function' ? options.isDisposed : () => false
  const mountedDisposers = Array.isArray(options.mountedDisposers) ? options.mountedDisposers : undefined
  const names = new Set()
  const prepared = []

  for (let index = 0; index < servers.length; index += 1) {
    const server = servers[index]
    if (!server || typeof server !== 'object') continue

    let config
    let serverName
    try {
      serverName = normalizeServerName(server.name)
      if (names.has(serverName)) {
        logger?.warn?.(`acp-idea: skipping duplicate MCP server name "${serverName}"`)
        continue
      }
      names.add(serverName)

      if (!('type' in server) || server.type === 'stdio') {
        if (typeof server.command !== 'string' || server.command.trim().length === 0) {
          logger?.warn?.(`acp-idea: skipping MCP server "${serverName}" with empty command`)
          continue
        }
        const explicitEnv = entriesToRecord(server.env, `mcpServers[${index}].env`, 'environment')
        // Merge IDEA-forwarded env (AIR_CLI_ACCESS, AIR_CLI_SOCKET, PATH) underneath explicit server.env.
        const env = Object.assign(Object.create(null), clientEnv, explicitEnv)
        const command = resolveCommandFromEnvPath(server.command, env)
        config = {
          ...validateClientConfig(index, () =>
            McpClient.Config({
              transport: 'stdio',
              serverName,
              command,
              args: server.args ?? [],
              env,
              cwd: sessionCwd,
              failOnStartupError,
            }),
          ),
          env,
        }
      } else if (server.type === 'http') {
        assertHttpUrl(server.url, `mcpServers[${index}].url`)
        const headers = entriesToRecord(server.headers, `mcpServers[${index}].headers`, 'header')
        config = {
          ...validateClientConfig(index, () =>
            McpClient.Config({
              transport: 'streamable-http',
              serverName,
              url: server.url,
              headers,
              failOnStartupError,
            }),
          ),
          headers,
        }
      } else {
        logger?.warn?.(`acp-idea: skipping MCP server "${serverName}" with unsupported transport "${server.type}"`)
        continue
      }
    } catch (error) {
      logger?.warn?.(`acp-idea: skipping invalid MCP server[${index}]: ${error instanceof Error ? error.message : String(error)}`)
      continue
    }

    prepared.push({ serverName, config })
  }

  if (prepared.length === 0 || isDisposed()) return []

  const results = await Promise.all(
    prepared.map(async ({ serverName, config }) => {
      if (isDisposed()) return undefined
      try {
        const fork = agentCtx.plugin(McpClient, config)
        await fork
        if (isDisposed()) {
          try {
            fork?.dispose?.()
          } catch {
            // ignore cleanup error
          }
          return undefined
        }
        if (mountedDisposers && typeof fork?.dispose === 'function') {
          mountedDisposers.push(() => fork.dispose())
        }
        return serverName
      } catch (error) {
        logger?.warn?.(
          `acp-idea: failed to mount MCP server "${serverName}" (continuing session without blocking IDE): ${error instanceof Error ? error.message : String(error)}`,
        )
        return undefined
      }
    }),
  )

  const mountedServers = results.filter((name) => typeof name === 'string')

  if (!isDisposed() && mountedServers.length > 0) {
    reconcileIdeaSessionTools(agentCtx, options.agent, {
      mountedServers,
      maskDshTools: options.maskDshTools,
      extraDenyTools: options.extraDenyTools,
      logger,
      state: options.ideaToolsState,
    })
  }

  return mountedServers
}
