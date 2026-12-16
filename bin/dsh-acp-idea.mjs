#!/usr/bin/env node
/**
 * Out-of-the-box JetBrains IntelliJ IDEA ACP stdio launcher for `dsh-acp-idea`.
 *
 * Runtime modes (`--runtime auto|bridge|cli|desktop`, default `auto`):
 * - `auto`:   If DSH Desktop is running with `dsh-acp-idea` installed (indicated by
 *             `$DSH_HOME/acp-idea/endpoint.json`), connects immediately over loopback TCP
 *             (<50ms startup, sharing all Desktop providers, models, plugins, and sessions!).
 *             Otherwise falls back to spawning standalone `dsh --profile acp`.
 * - `bridge`: Connect exclusively to a running DSH Desktop loopback bridge.
 * - `cli`:    Spawn standalone `@deepseek-ai/dsh --profile acp --patch ...`.
 * - `desktop`: Spawn bundled DeepSeek Harness Desktop runtime in headless node mode.
 *
 * Usage in `~/.jetbrains/acp.json`:
 *   "command": "<absolute path to node>",
 *   "args": ["<absolute path to bin/dsh-acp-idea.mjs>"]
 *
 * @module dsh-acp-idea/bin/dsh-acp-idea
 */

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { readEndpointFile, resolveEndpointFilePath } from '../lib/desktop-bridge.js'
import { selectStandaloneRuntime } from '../lib/dsh-runtime.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = resolve(__dirname, '..')

function parseArgs(argv) {
  const opts = {
    runtime: process.env.DSH_ACP_IDEA_RUNTIME || 'auto',
    profile: process.env.DSH_ACP_IDEA_PROFILE || 'acp',
    provider: process.env.DSH_ACP_IDEA_PROVIDER || 'deepseek-official',
    model: process.env.DSH_ACP_IDEA_MODEL || 'deepseek-v4-flash',
    maskDshTools: process.env.DSH_ACP_IDEA_MASK_DSH_TOOLS || '',
    endpointPath: process.env.DSH_ACP_IDEA_ENDPOINT || '',
    traceLog: process.env.DSH_ACP_IDEA_TRACE_LOG || '',
    extraPatches: [],
    help: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '-h' || arg === '--help') {
      opts.help = true
    } else if (arg === '--runtime' && argv[i + 1]) {
      opts.runtime = argv[++i]
    } else if (arg === '--profile' && argv[i + 1]) {
      opts.profile = argv[++i]
    } else if (arg === '--provider' && argv[i + 1]) {
      opts.provider = argv[++i]
    } else if (arg === '--model' && argv[i + 1]) {
      opts.model = argv[++i]
    } else if (arg === '--mask-dsh-tools' && argv[i + 1]) {
      opts.maskDshTools = argv[++i]
    } else if (arg === '--endpoint' && argv[i + 1]) {
      opts.endpointPath = argv[++i]
    } else if (arg === '--trace' && argv[i + 1]) {
      opts.traceLog = argv[++i]
    } else if (arg === '--patch' && argv[i + 1]) {
      opts.extraPatches.push(resolve(argv[++i]))
    }
  }
  return opts
}

function buildLocalPatchYaml(opts) {
  const pluginEntryPath = join(PKG_ROOT, 'index.js').replaceAll('\\', '/')
  return [
    '# Auto-generated local overlay by dsh-acp-idea launcher.',
    '- id: acp',
    '  disabled: true',
    '',
    '- id: session-title-llm',
    '  disabled: false',
    '',
    '- id: system-prompt',
    '  config:',
    '    personaPrefix: >-',
    '      You are a coding agent powered by the {{model}} model, running natively inside JetBrains IntelliJ IDEA via Agent Client Protocol (ACP). When JetBrains IDEA MCP tools are mounted, prefer them for IDE-indexed search, inspections, and refactoring while keeping file edits crisp and verifiable.',
    '',
    '- insert:',
    '    - id: acp-idea',
    `      name: ${JSON.stringify(pluginEntryPath)}`,
    '      inject:',
    '        - acpAppStartup',
    '      config:',
    '        transport: stdio',
    `        provider: ${JSON.stringify(opts.provider)}`,
    `        model: ${JSON.stringify(opts.model)}`,
    ...(opts.maskDshTools ? [`        maskDshTools: ${JSON.stringify(opts.maskDshTools)}`] : []),
    '',
  ].join('\n')
}

function writeLocalPatchFile(yamlText) {
  const hash = createHash('sha256').update(yamlText).digest('hex').slice(0, 12)
  const patchPath = join(tmpdir(), `dsh-acp-idea-patch-${hash}.yml`)
  writeFileSync(patchPath, yamlText, 'utf8')
  return patchPath
}

function createTracer(tracePath) {
  if (!tracePath) return () => {}
  const resolved = resolve(tracePath)
  return (dir, line) => {
    try {
      appendFileSync(resolved, `${new Date().toISOString()} [${dir}] ${line}\n`, 'utf8')
    } catch {
      // never disrupt protocol traffic on trace write error
    }
  }
}

function isJsonRpcLine(line) {
  const trimmed = line.trim()
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return false
  try {
    const parsed = JSON.parse(trimmed)
    return parsed !== null && typeof parsed === 'object' && parsed.jsonrpc === '2.0'
  } catch {
    return false
  }
}

/**
 * Collect JetBrains IDE-injected environment variables (`AIR_*`, `JB_*`, `JETBRAINS_*`,
 * `IDEA_*`, `IJ_*`) plus any IDE-prepended `PATH` entries (such as `air-ide-cli-*`)
 * so Desktop-hosted `stdio` MCP servers like `jetbrains_air_ide` receive the exact
 * credentials and binary lookup path that IntelliJ IDEA passed to this launcher.
 */
function collectIdeForwardEnv() {
  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value !== 'string') continue
    if (/^(AIR_|JB_|JETBRAINS_|IDEA_|IJ_)/i.test(key)) {
      env[key] = value
    }
  }
  // Forward PATH so Desktop can resolve IDEA-injected binaries (e.g. `air-ide.exe`).
  const pathKey = Object.keys(process.env).find((k) => k.toLowerCase() === 'path')
  if (pathKey && typeof process.env[pathKey] === 'string') {
    env.PATH = process.env[pathKey]
    if (process.platform === 'win32') {
      env.Path = process.env[pathKey]
    }
  }
  return env
}

/**
 * Try connecting to a live DSH Desktop loopback ACP bridge (`$DSH_HOME/acp-idea/endpoint.json`).
 * Resolves with the authenticated socket, or `undefined` when no live bridge is reachable.
 */
function tryConnectDesktopBridge(endpointPath, timeoutMs = 1500) {
  const endpoint = readEndpointFile(endpointPath || undefined)
  if (!endpoint) return Promise.resolve(undefined)

  return new Promise((resolveConn) => {
    let settled = false
    const done = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolveConn(value)
    }

    const socket = net.createConnection({ host: endpoint.host, port: endpoint.port })
    socket.setNoDelay(true)

    const timer = setTimeout(() => {
      socket.destroy()
      done(undefined)
    }, timeoutMs)

    let buf = ''
    const onData = (chunk) => {
      buf += chunk.toString('utf8')
      const nl = buf.indexOf('\n')
      if (nl === -1) return
      socket.removeListener('data', onData)
      const firstLine = buf.slice(0, nl).replace(/\r$/, '')
      const remainder = buf.slice(nl + 1)
      try {
        const ack = JSON.parse(firstLine)
        if (ack?.type === 'dsh-acp-idea-ready') {
          done({ socket, remainder, endpoint })
          return
        }
      } catch {
        // fall through
      }
      socket.destroy()
      done(undefined)
    }

    socket.on('connect', () => {
      const clientEnv = collectIdeForwardEnv()
      socket.write(`${JSON.stringify({ type: 'dsh-acp-idea-auth', token: endpoint.token, clientEnv })}\n`)
    })
    socket.on('data', onData)
    socket.on('error', () => done(undefined))
    socket.on('close', () => done(undefined))
  })
}

/**
 * Retry connecting to the Desktop loopback bridge briefly when Desktop is restarting
 * (e.g. applying an update). Avoids delaying CLI-only users when no endpoint file exists.
 */
async function connectDesktopBridgeWithRetry(endpointPath, runtime) {
  const first = await tryConnectDesktopBridge(endpointPath)
  if (first) return first

  const resolvedEndpoint = resolveEndpointFilePath(endpointPath || undefined)
  const shouldRetry = runtime === 'bridge' || existsSync(resolvedEndpoint)
  if (!shouldRetry) return undefined

  const maxAttempts = runtime === 'bridge' ? 20 : 6
  const delayMs = runtime === 'bridge' ? 400 : 350
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    await new Promise((r) => setTimeout(r, delayMs))
    const connected = await tryConnectDesktopBridge(endpointPath)
    if (connected) return connected
  }
  return undefined
}

/**
 * Lightweight TCP probe used by the `auto` fallback watcher to verify a newly
 * started Desktop bridge is genuinely accepting connections before recycling.
 */
function probeTcpReachable(host, port, timeoutMs = 800) {
  return new Promise((resolveReachable) => {
    let settled = false
    const done = (ok) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolveReachable(ok)
    }
    const sock = net.createConnection({ host, port })
    const timer = setTimeout(() => {
      sock.destroy()
      done(false)
    }, timeoutMs)
    timer.unref?.()
    sock.on('connect', () => {
      sock.destroy()
      done(true)
    })
    sock.on('error', () => done(false))
    sock.on('close', () => done(false))
  })
}

/** Forward process stdio <-> authenticated Desktop bridge socket. */
function runBridgeProxy({ socket, remainder }, trace, traceEnabled) {
  let outBuf = remainder || ''
  const flushOut = () => {
    let nl
    while ((nl = outBuf.indexOf('\n')) !== -1) {
      const line = outBuf.slice(0, nl).replace(/\r$/, '')
      outBuf = outBuf.slice(nl + 1)
      if (line.length === 0) continue
      if (isJsonRpcLine(line)) {
        trace('DESKTOP->IDEA', line)
        process.stdout.write(`${line}\n`)
      } else {
        trace('BRIDGE-NONRPC', line)
      }
    }
  }
  flushOut()

  socket.on('data', (chunk) => {
    outBuf += chunk.toString('utf8')
    flushOut()
  })

  let inBuf = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => {
    if (traceEnabled) {
      inBuf += chunk
      let nl
      while ((nl = inBuf.indexOf('\n')) !== -1) {
        const line = inBuf.slice(0, nl).replace(/\r$/, '')
        inBuf = inBuf.slice(nl + 1)
        if (line.length > 0) trace('IDEA->DESKTOP', line)
      }
    }
    if (!socket.destroyed && socket.writable) {
      socket.write(chunk)
    }
  })
  process.stdin.on('end', () => {
    if (!socket.destroyed) socket.end()
  })

  const closeSocket = () => {
    if (!socket.destroyed) socket.end()
  }
  process.on('SIGINT', closeSocket)
  process.on('SIGTERM', closeSocket)

  socket.on('error', (error) => {
    process.stderr.write(`dsh-acp-idea: desktop bridge socket error: ${error.message}\n`)
    process.exit(1)
  })
  socket.on('close', () => {
    process.exit(0)
  })
}

const opts = parseArgs(process.argv.slice(2))
if (opts.help) {
  process.stderr.write(
    [
      'dsh-acp-idea — JetBrains IntelliJ IDEA ACP launcher for DeepSeek Harness (dsh)',
      '',
      'Options:',
      '  --runtime <mode>    auto | bridge | cli | desktop (default: auto)',
      '  --profile <name>    DSH profile for cli/desktop fallback (default: acp)',
      '  --provider <id>     Default LLM provider for cli/desktop fallback',
      '  --model <id>        Default LLM model for cli/desktop fallback',
      '  --mask-dsh-tools <mode>  off | file-io | file-and-search (standalone fallback)',
      '  --endpoint <path>   Custom Desktop bridge endpoint.json path',
      '  --patch <path>      Extra Cordis patch overlay (repeatable)',
      '  --trace <file>      Log bidirectional JSON-RPC frames to a file for debugging',
      '  -h, --help          Show this help',
      '',
    ].join('\n'),
  )
  process.exit(0)
}

const trace = createTracer(opts.traceLog)

// 1. Try live DSH Desktop loopback bridge first in `auto` or `bridge` mode.
if (opts.runtime === 'auto' || opts.runtime === 'bridge') {
  const connected = await connectDesktopBridgeWithRetry(opts.endpointPath, opts.runtime)
  if (connected) {
    trace('BRIDGE', `connected to live DSH Desktop PID ${connected.endpoint.pid} on ${connected.endpoint.host}:${connected.endpoint.port}`)
    runBridgeProxy(connected, trace, Boolean(opts.traceLog))
    // Process stays alive on socket & stdin listeners.
  } else if (opts.runtime === 'bridge') {
    process.stderr.write(
      'dsh-acp-idea: no running DSH Desktop ACP bridge found. Open DeepSeek Harness Desktop (with dsh-acp-idea installed) or use --runtime auto/cli.\n',
    )
    process.exit(1)
  } else {
    spawnStandaloneSubprocess()
  }
} else {
  spawnStandaloneSubprocess()
}

function spawnStandaloneSubprocess() {
  const patchPath = writeLocalPatchFile(buildLocalPatchYaml(opts))
  const selected = selectStandaloneRuntime({ runtime: opts.runtime })

  if (!selected) {
    const msg =
      opts.runtime === 'desktop'
        ? 'dsh-acp-idea: could not locate DeepSeek Harness Desktop runtime. Set DSH_DESKTOP_DIR or use --runtime cli.\n'
        : 'dsh-acp-idea: could not locate DeepSeek Harness Desktop runtime or @deepseek-ai/dsh/lib/bin.js. Set DSH_BIN, install @deepseek-ai/dsh globally, or run DeepSeek Harness Desktop with dsh-acp-idea.\n'
    process.stderr.write(msg)
    process.exit(1)
  }

  let spawnExe
  let spawnArgs
  const spawnEnv = { ...process.env }

  if (selected.kind === 'desktop') {
    spawnExe = selected.desktop.executable
    spawnArgs = ['--expose-internals', selected.desktop.cliEntry, '--profile', opts.profile, '--patch', patchPath]
    spawnEnv.ELECTRON_RUN_AS_NODE = '1'
    spawnEnv.DSH_PACKAGE_JSON = selected.desktop.dshPkgJson
  } else {
    spawnExe = process.execPath
    spawnArgs = [selected.dshBin, '--profile', opts.profile, '--patch', patchPath]
    if (selected.dshPkgJson) spawnEnv.DSH_PACKAGE_JSON = selected.dshPkgJson
  }

  for (const extra of opts.extraPatches) {
    spawnArgs.push('--patch', extra)
  }

  const fallbackStartedAt = Date.now()
  const inflightPrompts = new Set()
  let recyclingToBridge = false

  const child = spawn(spawnExe, spawnArgs, {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: spawnEnv,
  })

  let inBuf = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => {
    inBuf += chunk
    let nl
    while ((nl = inBuf.indexOf('\n')) !== -1) {
      const line = inBuf.slice(0, nl).replace(/\r$/, '')
      inBuf = inBuf.slice(nl + 1)
      if (line.length === 0) continue
      if (opts.traceLog) trace('IDEA->DSH', line)
      if (opts.runtime === 'auto') {
        try {
          const parsed = JSON.parse(line)
          if (parsed?.method === 'session/prompt' && parsed.id !== undefined) {
            inflightPrompts.add(String(parsed.id))
          }
        } catch {
          // ignore non-JSON input
        }
      }
    }
    if (!child.stdin.destroyed && child.stdin.writable) {
      child.stdin.write(chunk)
    }
  })
  process.stdin.on('end', () => {
    child.stdin.end()
  })

  let outBuf = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    outBuf += chunk
    let nl
    while ((nl = outBuf.indexOf('\n')) !== -1) {
      const line = outBuf.slice(0, nl).replace(/\r$/, '')
      outBuf = outBuf.slice(nl + 1)
      if (line.length === 0) continue
      if (isJsonRpcLine(line)) {
        trace('DSH->IDEA', line)
        if (opts.runtime === 'auto' && inflightPrompts.size > 0) {
          try {
            const parsed = JSON.parse(line)
            if (parsed?.id !== undefined && ('result' in parsed || 'error' in parsed)) {
              inflightPrompts.delete(String(parsed.id))
            }
          } catch {
            // ignore
          }
        }
        process.stdout.write(`${line}\n`)
      } else {
        trace('STDOUT-LEAK', line)
        process.stderr.write(`[dsh-acp-idea stdout-leak] ${line}\n`)
      }
    }
  })

  // When `auto` fell back during a Desktop upgrade/restart, watch for a freshly started
  // Desktop bridge and cleanly recycle once idle so IDEA automatically re-attaches to
  // Desktop (restoring full Desktop providers, plugins, and agent presets).
  let bridgeWatchTimer
  if (opts.runtime === 'auto') {
    bridgeWatchTimer = setInterval(async () => {
      if (recyclingToBridge || inflightPrompts.size > 0) return
      const ep = readEndpointFile(opts.endpointPath || undefined)
      if (!ep?.startedAt) return
      const epStartedMs = Date.parse(ep.startedAt)
      if (!Number.isFinite(epStartedMs) || epStartedMs <= fallbackStartedAt) return
      const reachable = await probeTcpReachable(ep.host, ep.port)
      if (!reachable || recyclingToBridge || inflightPrompts.size > 0) return
      recyclingToBridge = true
      clearInterval(bridgeWatchTimer)
      trace(
        'BRIDGE',
        `live DSH Desktop bridge came online (PID ${ep.pid} on ${ep.host}:${ep.port}); recycling fallback process`,
      )
      process.stderr.write(
        'dsh-acp-idea: live DSH Desktop bridge came online; exiting standalone fallback so IDE reconnects to Desktop.\n',
      )
      child.stdin.end()
    }, 10000)
    bridgeWatchTimer.unref?.()
  }

  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => {
    if (opts.traceLog) {
      for (const line of chunk.split(/\r?\n/)) {
        if (line.length > 0) trace('STDERR', line)
      }
    }
    process.stderr.write(chunk)
  })

  const forwardSignal = (sig) => {
    if (!child.killed) child.kill(sig)
  }
  process.on('SIGINT', () => forwardSignal('SIGINT'))
  process.on('SIGTERM', () => forwardSignal('SIGTERM'))

  child.on('error', (error) => {
    process.stderr.write(`dsh-acp-idea: failed to spawn dsh: ${error.message}\n`)
    process.exit(1)
  })

  child.on('exit', (code, signal) => {
    if (bridgeWatchTimer) clearInterval(bridgeWatchTimer)
    if (outBuf.trim().length > 0 && isJsonRpcLine(outBuf)) {
      process.stdout.write(`${outBuf.trim()}\n`)
    }
    if (signal !== null) {
      process.kill(process.pid, signal)
    } else {
      process.exit(code ?? 0)
    }
  })
}
