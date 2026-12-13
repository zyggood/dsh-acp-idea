/**
 * Standard ACP MCP-server declarations (`stdio` & Streamable `http`) translated
 * into Agent-scoped DSH MCP clients — including JetBrains IntelliJ IDEA's built-in
 * MCP server when `use_idea_mcp: true` is enabled in `~/.jetbrains/acp.json`.
 *
 * @module dsh-acp-idea/lib/mcp
 */

import { createHash } from 'node:crypto'
import { validateHeaderName, validateHeaderValue } from 'node:http'
import { isAbsolute } from 'node:path'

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
    if (names.has(identity)) {
      throw new AcpMcpConfigError(`${field} contains duplicate name: ${entry.name}`)
    }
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
 * Validate and mount one session's complete ACP MCP server list before Agent publication.
 * @param {any} agentCtx
 * @param {Array<any>} servers
 * @param {string} sessionCwd
 * @param {any} McpClient - `@deepseek-ai/dsh-mcp-client` module.
 */
export async function mountAcpMcpServers(agentCtx, servers, sessionCwd, McpClient) {
  if (!Array.isArray(servers) || servers.length === 0) return
  const names = new Set()
  const configs = servers.map((server, index) => {
    const serverName = normalizeServerName(server.name)
    if (names.has(serverName)) {
      throw new AcpMcpConfigError(`mcpServers contains duplicate normalized name: ${serverName}`)
    }
    names.add(serverName)

    if (!('type' in server) || server.type === 'stdio') {
      if (!isAbsolute(server.command)) {
        throw new AcpMcpConfigError(`mcpServers[${index}].command must be an absolute path`)
      }
      const env = entriesToRecord(server.env, `mcpServers[${index}].env`, 'environment')
      return {
        ...validateClientConfig(index, () =>
          McpClient.Config({
            transport: 'stdio',
            serverName,
            command: server.command,
            args: server.args ?? [],
            env,
            cwd: sessionCwd,
            failOnStartupError: true,
          }),
        ),
        env,
      }
    }

    if (server.type === 'http') {
      assertHttpUrl(server.url, `mcpServers[${index}].url`)
      const headers = entriesToRecord(server.headers, `mcpServers[${index}].headers`, 'header')
      return {
        ...validateClientConfig(index, () =>
          McpClient.Config({
            transport: 'streamable-http',
            serverName,
            url: server.url,
            headers,
            failOnStartupError: true,
          }),
        ),
        headers,
      }
    }

    throw new AcpMcpConfigError(`mcpServers[${index}] transport ${server.type} is not supported`)
  })

  for (const config of configs) {
    await agentCtx.plugin(McpClient, config)
  }
}
