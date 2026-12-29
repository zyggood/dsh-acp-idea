/**
 * Local loopback ACP bridge server for DeepSeek Harness Desktop / Web profiles.
 *
 * When `dsh-acp-idea` is installed as a plugin inside a running DSH Desktop app,
 * stdout belongs to Electron rather than an IDE subprocess. This module opens a
 * loopback-only (`127.0.0.1`) NDJSON-RPC TCP server protected by a per-process
 * random 256-bit token written to `$DSH_HOME/acp-idea/endpoint.json` (`0o600`).
 *
 * `bin/dsh-acp-idea.mjs` connects from IntelliJ IDEA, authenticates with one
 * handshake line, and immediately bridges stdin/stdout to a dedicated ACP
 * session router running inside the live Desktop process — inheriting all
 * Desktop providers, models, plugins, and sessions with <50ms startup latency.
 *
 * @module dsh-acp-idea/lib/desktop-bridge
 */

import { randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { Readable, Writable } from 'node:stream'
import { PACKAGE_VERSION } from './version.js'

const AUTH_TYPE = 'dsh-acp-idea-auth'
const SHUTDOWN_TYPE = 'dsh-acp-idea-shutdown'
const READY_LINE = `${JSON.stringify({ type: 'dsh-acp-idea-ready' })}\n`
const AUTH_TIMEOUT_MS = 5000
const BRIDGE_VERSION = PACKAGE_VERSION

/**
 * Resolve the `$DSH_HOME/acp-idea/endpoint.json` discovery file path.
 * @param {string} [overridePath]
 * @returns {string}
 */
export function resolveEndpointFilePath(overridePath) {
  if (overridePath) return overridePath
  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(dshHome, 'acp-idea', 'endpoint.json')
}

/**
 * Resolve the sibling `shutdown.json` marker written when DSH Desktop closes cleanly
 * (e.g. during a restart or auto-update handoff) so IDEA launchers know Desktop is
 * restarting/updating instead of immediately spawning a locking `DeepSeek Harness.exe`.
 * @param {string} [overrideEndpointPath]
 * @returns {string}
 */
export function resolveShutdownFilePath(overrideEndpointPath) {
  return join(dirname(resolveEndpointFilePath(overrideEndpointPath)), 'shutdown.json')
}

/**
 * Read and parse the latest Desktop bridge shutdown descriptor if present.
 * @param {string} [overrideEndpointPath]
 * @returns {{ pid?: number, closedAt: string, reason?: string, version?: string } | undefined}
 */
export function readShutdownFile(overrideEndpointPath) {
  const filePath = resolveShutdownFilePath(overrideEndpointPath)
  if (!existsSync(filePath)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
    if (parsed && typeof parsed.closedAt === 'string' && Number.isFinite(Date.parse(parsed.closedAt))) {
      return parsed
    }
  } catch {
    // ignore corrupt or half-written shutdown marker
  }
  return undefined
}

/**
 * Persist a Desktop bridge shutdown marker (fail-soft).
 * @param {string | undefined} overrideEndpointPath
 * @param {{ pid?: number, closedAt?: string, reason?: string, version?: string }} [info]
 */
export function writeShutdownFile(overrideEndpointPath, info = {}) {
  const filePath = resolveShutdownFilePath(overrideEndpointPath)
  const payload = {
    pid: info.pid ?? process.pid,
    closedAt: info.closedAt ?? new Date().toISOString(),
    reason: info.reason ?? 'desktop-shutdown',
    version: info.version ?? BRIDGE_VERSION,
  }
  try {
    mkdirSync(dirname(filePath), { recursive: true })
    writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    })
  } catch {
    // ignore shutdown marker write errors
  }
}

/**
 * Remove any stale Desktop bridge shutdown marker once a new bridge is listening.
 * @param {string} [overrideEndpointPath]
 */
export function clearShutdownFile(overrideEndpointPath) {
  try {
    rmSync(resolveShutdownFilePath(overrideEndpointPath), { force: true })
  } catch {
    // ignore cleanup error
  }
}

/**
 * Read and parse the active Desktop bridge endpoint descriptor if present.
 * @param {string} [overridePath]
 * @returns {{ host: string, port: number, pid: number, token: string, version?: string, startedAt?: string } | undefined}
 */
export function readEndpointFile(overridePath) {
  const filePath = resolveEndpointFilePath(overridePath)
  if (!existsSync(filePath)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
    if (
      parsed &&
      typeof parsed.host === 'string' &&
      typeof parsed.port === 'number' &&
      parsed.port > 0 &&
      typeof parsed.token === 'string' &&
      parsed.token.length >= 16
    ) {
      return parsed
    }
  } catch {
    // ignore corrupt or half-written endpoint file
  }
  return undefined
}

/**
 * Constant-time token verification.
 * @param {string} expected
 * @param {unknown} received
 * @returns {boolean}
 */
function verifyToken(expected, received) {
  if (typeof received !== 'string') return false
  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(received, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

/**
 * Sanitize optional client environment variables forwarded from the IDEA subprocess
 * launcher so Desktop-hosted `stdio` MCP servers (like JetBrains `jetbrains_air_ide`
 * requiring `AIR_CLI_ACCESS`, `AIR_CLI_SOCKET`, and IDEA's `air-ide-cli` `PATH` entry)
 * can authenticate back to IntelliJ IDEA.
 *
 * @param {unknown} rawEnv
 * @returns {Record<string, string>}
 */
function sanitizeClientEnv(rawEnv) {
  const out = Object.create(null)
  if (!rawEnv || typeof rawEnv !== 'object' || Array.isArray(rawEnv)) return out
  for (const [key, value] of Object.entries(rawEnv)) {
    if (typeof key !== 'string' || key.length === 0 || key.includes('=') || key.includes('\0')) continue
    if (typeof value !== 'string' || value.includes('\0')) continue
    out[key] = value
  }
  return out
}

/**
 * Start a loopback TCP ACP bridge inside DSH Desktop and write `endpoint.json`.
 *
 * @param {{
 *   host?: string,
 *   port?: number,
 *   endpointPath?: string,
 *   logger?: any,
 *   ndJsonStream: Function,
 *   onConnection: (stream: any, meta: { clientEnv: Record<string, string> }) => { closed: Promise<void>, quiesce: () => Promise<void> },
 * }} options
 * @returns {{ ready: Promise<{ host: string, port: number, token: string, endpointPath: string }>, close: () => Promise<void> }}
 */
export function startDesktopAcpBridge(options) {
  const host = options.host || '127.0.0.1'
  const requestedPort = options.port ?? 0
  const endpointPath = resolveEndpointFilePath(options.endpointPath)
  const token = randomBytes(32).toString('hex')
  const logger = options.logger
  const activeSockets = new Set()
  const activeCleanups = new Set()

  const server = net.createServer((socket) => {
    socket.setNoDelay(true)
    activeSockets.add(socket)
    socket.on('close', () => activeSockets.delete(socket))

    let authBuf = ''
    let authenticated = false

    const authTimer = setTimeout(() => {
      if (!authenticated) socket.destroy()
    }, AUTH_TIMEOUT_MS)
    authTimer.unref?.()

    const onAuthData = (chunk) => {
      authBuf += chunk.toString('utf8')
      if (authBuf.length > 65536) {
        clearTimeout(authTimer)
        socket.destroy()
        return
      }
      const nl = authBuf.indexOf('\n')
      if (nl === -1) return

      clearTimeout(authTimer)
      socket.removeListener('data', onAuthData)

      const firstLine = authBuf.slice(0, nl).replace(/\r$/, '')
      const remainder = authBuf.slice(nl + 1)

      let parsed
      try {
        parsed = JSON.parse(firstLine)
      } catch {
        socket.destroy()
        return
      }

      if (parsed?.type !== AUTH_TYPE || !verifyToken(token, parsed?.token)) {
        socket.end(`${JSON.stringify({ type: 'dsh-acp-idea-error', error: 'unauthorized' })}\n`)
        socket.destroy()
        return
      }

      const clientEnv = sanitizeClientEnv(parsed?.clientEnv)
      authenticated = true
      socket.write(READY_LINE)

      // Feed any leftover bytes that arrived in the same TCP packet into the ACP stream.
      const incoming = new Readable({
        read() {},
      })
      let incomingEnded = false
      const endIncoming = () => {
        if (incomingEnded) return
        incomingEnded = true
        incoming.push(null)
      }
      if (remainder.length > 0) {
        incoming.push(Buffer.from(remainder, 'utf8'))
      }
      socket.on('data', (data) => {
        if (!incomingEnded) incoming.push(data)
      })
      socket.on('end', endIncoming)
      socket.on('error', endIncoming)
      socket.on('close', endIncoming)

      const outgoing = new Writable({
        write(data, encoding, callback) {
          if (socket.destroyed || !socket.writable) {
            callback()
            return
          }
          socket.write(data, encoding, callback)
        },
        final(callback) {
          if (!socket.destroyed) socket.end()
          callback()
        },
      })

      const stream = options.ndJsonStream(Writable.toWeb(outgoing), Readable.toWeb(incoming))
      const handle = options.onConnection(stream, { clientEnv })
      activeCleanups.add(handle.quiesce)
      handle.closed
        .catch(() => {})
        .finally(() => {
          activeCleanups.delete(handle.quiesce)
          if (!socket.destroyed) socket.end()
        })
    }

    socket.on('data', onAuthData)
    socket.on('error', () => {
      clearTimeout(authTimer)
    })
  })

  const ready = new Promise((resolveReady, rejectReady) => {
    server.once('error', (error) => {
      logger?.warn?.(`acp-idea: desktop bridge listen error: ${String(error)}`)
      rejectReady(error)
    })
    server.listen(requestedPort, host, () => {
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : requestedPort
      const descriptor = {
        host,
        port,
        pid: process.pid,
        token,
        version: BRIDGE_VERSION,
        startedAt: new Date().toISOString(),
      }
      try {
        clearShutdownFile(endpointPath)
        mkdirSync(dirname(endpointPath), { recursive: true })
        writeFileSync(endpointPath, `${JSON.stringify(descriptor, null, 2)}\n`, {
          encoding: 'utf8',
          mode: 0o600,
        })
      } catch (error) {
        logger?.warn?.(`acp-idea: failed to write endpoint descriptor: ${String(error)}`)
      }
      logger?.info?.(`acp-idea: desktop loopback ACP bridge listening on ${host}:${port}`)
      resolveReady({ host, port, token, endpointPath })
    })
  })

  let closing
  const close = () => {
    if (closing) return closing
    closing = (async () => {
      // Record a shutdown marker before removing endpoint.json so reconnecting IDEA
      // launchers know Desktop is restarting/updating and won't spawn a locking exe.
      writeShutdownFile(endpointPath, { pid: process.pid, reason: 'desktop-shutdown' })
      // Only remove endpoint.json if it still belongs to this process.
      try {
        const current = readEndpointFile(endpointPath)
        if (current?.pid === process.pid && current?.token === token) {
          rmSync(endpointPath, { force: true })
        }
      } catch {
        // ignore cleanup error
      }
      const shutdownNotice = `${JSON.stringify({ type: SHUTDOWN_TYPE, reason: 'desktop-shutdown' })}\n`
      for (const socket of activeSockets) {
        if (!socket.destroyed && socket.writable) {
          try {
            socket.write(shutdownNotice)
          } catch {
            // ignore write error on closing socket
          }
        }
      }
      await Promise.allSettled([...activeCleanups].map((fn) => fn()))
      for (const socket of activeSockets) {
        socket.destroy()
      }
      await new Promise((resolveClose) => {
        if (!server.listening) return resolveClose()
        server.close(() => resolveClose())
      })
    })()
    return closing
  }

  return { ready, close }
}
