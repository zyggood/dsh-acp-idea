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
import { validateHeaderName, validateHeaderValue } from 'node:http'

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
 * Mount one session's ACP MCP server list onto an Agent scope.
 * Individual MCP server connection failures are logged and contained so the IDE
 * chat session always opens cleanly.
 *
 * @param {any} agentCtx
 * @param {Array<any>} servers
 * @param {string} sessionCwd
 * @param {any} McpClient - `@deepseek-ai/dsh-mcp-client` module.
 * @param {{ logger?: any, failOnStartupError?: boolean }} [options]
 */
export async function mountAcpMcpServers(agentCtx, servers, sessionCwd, McpClient, options = {}) {
  if (!Array.isArray(servers) || servers.length === 0) return
  const logger = options.logger ?? agentCtx?.logger
  const failOnStartupError = options.failOnStartupError === true
  const names = new Set()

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
        const env = entriesToRecord(server.env, `mcpServers[${index}].env`, 'environment')
        config = {
          ...validateClientConfig(index, () =>
            McpClient.Config({
              transport: 'stdio',
              serverName,
              command: server.command,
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

    try {
      await agentCtx.plugin(McpClient, config)
    } catch (error) {
      logger?.warn?.(
        `acp-idea: failed to mount MCP server "${serverName}" (continuing session without blocking IDE): ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }
}
