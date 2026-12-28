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
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { runInteractiveAuth } from '../lib/auth.js'
import { readEndpointFile, readShutdownFile, resolveEndpointFilePath } from '../lib/desktop-bridge.js'
import {
  DEFAULT_SHUTDOWN_GRACE_MS,
  DEFAULT_UPDATE_WAIT_MS,
  buildPresetOverlayYaml,
  detectDesktopUpdateInProgress,
  evaluateStandaloneFallbackPolicy,
  findDshWebAppPresetPatches,
  resolvePresetsEnvOptions,
  selectStandaloneRuntime,
  shouldApplyPresetOverlay,
} from '../lib/dsh-runtime.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = resolve(__dirname, '..')

function parseArgs(argv) {
  const presetEnv = resolvePresetsEnvOptions(process.env)
  const opts = {
    runtime: process.env.DSH_ACP_IDEA_RUNTIME || 'auto',
    profile: process.env.DSH_ACP_IDEA_PROFILE || 'acp',
    provider: process.env.DSH_ACP_IDEA_PROVIDER || 'deepseek-official',
    model: process.env.DSH_ACP_IDEA_MODEL || 'deepseek-v4-flash',
    maskDshTools: process.env.DSH_ACP_IDEA_MASK_DSH_TOOLS || '',
    permissionMode: process.env.DSH_ACP_IDEA_PERMISSION_MODE || '',
    endpointPath: process.env.DSH_ACP_IDEA_ENDPOINT || '',
    traceLog: process.env.DSH_ACP_IDEA_TRACE_LOG || '',
    presets: presetEnv.presets,
    defaultPreset: presetEnv.defaultPreset,
    extraPatches: [],
    dshHome: '',
    auth: false,
    help: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '-h' || arg === '--help') {
      opts.help = true
    } else if (arg === '--auth' || arg === '--login') {
      opts.auth = true
    } else if (arg === '--dsh-home' && argv[i + 1]) {
      opts.dshHome = resolve(argv[++i])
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
    } else if (arg === '--permission-mode' && argv[i + 1]) {
      opts.permissionMode = argv[++i]
    } else if (arg === '--endpoint' && argv[i + 1]) {
      opts.endpointPath = argv[++i]
    } else if (arg === '--trace' && argv[i + 1]) {
      opts.traceLog = argv[++i]
    } else if (arg === '--presets') {
      opts.presets = true
    } else if (arg === '--no-presets') {
      opts.presets = false
    } else if (arg === '--default-preset' && argv[i + 1]) {
      opts.defaultPreset = argv[++i]
      opts.presets = true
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
    ...(opts.permissionMode ? [`        defaultPermissionMode: ${JSON.stringify(opts.permissionMode)}`] : []),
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
      mkdirSync(dirname(resolved), { recursive: true })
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
 * Buffer early stdin bytes while waiting for a Desktop bridge restart/update so
 * IDEA's initial `initialize` frame is never lost, and detect early stdin EOF.
 */
function createEarlyStdinCapture() {
  const chunks = []
  let ended = false
  let onEndCallbacks = []

  const onData = (chunk) => {
    chunks.push(chunk)
  }
  const onEnd = () => {
    if (ended) return
    ended = true
    for (const cb of onEndCallbacks.splice(0)) cb()
  }

  process.stdin.setEncoding('utf8')
  process.stdin.on('data', onData)
  process.stdin.on('end', onEnd)
  process.stdin.on('close', onEnd)

  return {
    isEnded: () => ended,
    onEnded: (cb) => {
      if (ended) cb()
      else onEndCallbacks.push(cb)
    },
    release() {
      process.stdin.removeListener('data', onData)
      process.stdin.removeListener('end', onEnd)
      process.stdin.removeListener('close', onEnd)
      onEndCallbacks = []
      return { chunks: chunks.splice(0), ended }
    },
  }
}

function parsePositiveMs(raw, fallback) {
  if (!raw) return fallback
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

/**
 * Poll for a live Desktop loopback bridge for up to `maxWaitMs`, stopping immediately
 * if IDEA closes stdin or the bridge comes online.
 */
async function waitForDesktopBridge(endpointPath, maxWaitMs, earlyStdin, intervalMs = 500) {
  const deadline = Date.now() + Math.max(0, maxWaitMs)
  while (!earlyStdin.isEnded()) {
    const connected = await tryConnectDesktopBridge(endpointPath)
    if (connected) return connected
    const remaining = deadline - Date.now()
    if (remaining <= 0) break
    await new Promise((resolveSleep) => {
      const timer = setTimeout(resolveSleep, Math.min(intervalMs, remaining))
      earlyStdin.onEnded(() => {
        clearTimeout(timer)
        resolveSleep()
      })
    })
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
function runBridgeProxy({ socket, remainder }, trace, traceEnabled, earlyInput = { chunks: [], ended: false }) {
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
  const forwardStdinChunk = (chunk) => {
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
  }

  for (const buffered of earlyInput.chunks) {
    forwardStdinChunk(buffered)
  }

  process.stdin.setEncoding('utf8')
  process.stdin.on('data', forwardStdinChunk)
  const endSocketOnStdin = () => {
    if (!socket.destroyed) socket.end()
  }
  process.stdin.on('end', endSocketOnStdin)
  process.stdin.on('close', endSocketOnStdin)
  if (earlyInput.ended) {
    endSocketOnStdin()
  }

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
      '  --permission-mode <preset>  Default permission mode for new sessions: read-only |',
      '                             workspace-write | danger-full-access | auto (default: inherit DSH Desktop)',
      '  --endpoint <path>   Custom Desktop bridge endpoint.json path',
      '  --presets           Enable Agent Presets (standard/chat/ptc/minimal/cordis) in cli/desktop mode',
      '  --no-presets        Disable Agent Presets even if enabled by env/wrapper',
      '  --default-preset <id>  Default Agent Preset when --presets is enabled (default: standard)',
      '  --patch <path>      Extra Cordis patch overlay (repeatable)',
      '  --trace <file>      Log bidirectional JSON-RPC frames to a file for debugging',
      '  --auth, --login     Interactively configure DEEPSEEK_API_KEY in $DSH_HOME/.credentials.yaml',
      '  -h, --help          Show this help',
      '',
    ].join('\n'),
  )
  process.exit(0)
}

if (opts.auth) {
  const code = await runInteractiveAuth({
    dshHome: opts.dshHome || undefined,
    input: process.stdin,
    output: process.stderr,
  })
  process.exit(code)
}

const trace = createTracer(opts.traceLog)
const earlyStdin = createEarlyStdinCapture()
const shutdownGraceMs = parsePositiveMs(process.env.DSH_ACP_IDEA_BRIDGE_WAIT_MS, DEFAULT_SHUTDOWN_GRACE_MS)

// 1. Try live DSH Desktop loopback bridge first in `auto` or `bridge` mode.
if (opts.runtime === 'auto' || opts.runtime === 'bridge') {
  let connected = await tryConnectDesktopBridge(opts.endpointPath)
  const resolvedEndpoint = resolveEndpointFilePath(opts.endpointPath || undefined)

  if (!connected && opts.runtime === 'bridge') {
    const updateStatus = detectDesktopUpdateInProgress()
    const shutdownInfo = readShutdownFile(opts.endpointPath || undefined)
    const waitMs = updateStatus.updating
      ? parsePositiveMs(process.env.DSH_ACP_IDEA_BRIDGE_WAIT_MS, DEFAULT_UPDATE_WAIT_MS)
      : shutdownInfo
        ? shutdownGraceMs
        : parsePositiveMs(process.env.DSH_ACP_IDEA_BRIDGE_WAIT_MS, 10_000)
    connected = await waitForDesktopBridge(opts.endpointPath, waitMs, earlyStdin)
  } else if (!connected && opts.runtime === 'auto' && existsSync(resolvedEndpoint)) {
    // Stale endpoint.json (e.g. Desktop crashed or is mid-restart): brief wait before policy check.
    connected = await waitForDesktopBridge(opts.endpointPath, 2400, earlyStdin, 400)
  }

  if (earlyStdin.isEnded() && !connected) {
    process.exit(0)
  }

  if (connected) {
    trace('BRIDGE', `connected to live DSH Desktop PID ${connected.endpoint.pid} on ${connected.endpoint.host}:${connected.endpoint.port}`)
    runBridgeProxy(connected, trace, Boolean(opts.traceLog), earlyStdin.release())
    // Process stays alive on socket & stdin listeners.
  } else if (opts.runtime === 'bridge') {
    process.stderr.write(
      'dsh-acp-idea: no running DSH Desktop ACP bridge found. Open DeepSeek Harness Desktop (with dsh-acp-idea installed) or use --runtime auto/cli.\n',
    )
    process.exit(1)
  } else {
    await resolveAndSpawnStandalone()
  }
} else {
  await resolveAndSpawnStandalone()
}

async function resolveAndSpawnStandalone() {
  const selected = selectStandaloneRuntime({ runtime: opts.runtime })
  const cliFallback = opts.runtime === 'auto' ? selectStandaloneRuntime({ runtime: 'cli' }) : undefined
  const updateStatus = detectDesktopUpdateInProgress()
  const shutdownInfo = readShutdownFile(opts.endpointPath || undefined)
  const policy = evaluateStandaloneFallbackPolicy({
    runtime: opts.runtime,
    selected,
    cliFallback,
    updateStatus,
    shutdownInfo,
    shutdownGraceMs,
  })

  if (policy.action === 'wait-bridge') {
    if (policy.reason === 'no-runtime') {
      spawnStandaloneSubprocess(undefined, earlyStdin.release())
      return
    }
    const waitMs = parsePositiveMs(process.env.DSH_ACP_IDEA_BRIDGE_WAIT_MS, policy.waitMs ?? shutdownGraceMs)
    trace('BRIDGE-WAIT', `deferring standalone fallback (${policy.reason}) for up to ${waitMs}ms`)
    const connected = await waitForDesktopBridge(opts.endpointPath, waitMs, earlyStdin)
    if (earlyStdin.isEnded() && !connected) {
      process.exit(0)
    }
    if (connected) {
      trace('BRIDGE', `connected to live DSH Desktop PID ${connected.endpoint.pid} on ${connected.endpoint.host}:${connected.endpoint.port}`)
      runBridgeProxy(connected, trace, Boolean(opts.traceLog), earlyStdin.release())
      return
    }

    const postUpdateStatus = detectDesktopUpdateInProgress()
    if (postUpdateStatus.updating) {
      process.stderr.write(
        `dsh-acp-idea: DeepSeek Harness Desktop update is ${postUpdateStatus.reason} (${postUpdateStatus.detail ?? 'pending'}); refusing to spawn DeepSeek Harness.exe so the installer is not blocked. Start or let DeepSeek Harness Desktop finish updating.\n`,
      )
      process.exit(1)
    }

    if (policy.allowFallbackAfterWait) {
      const reselected = selectStandaloneRuntime({ runtime: opts.runtime })
      spawnStandaloneSubprocess(reselected, earlyStdin.release())
      return
    }

    process.stderr.write(
      'dsh-acp-idea: DeepSeek Harness Desktop is not running. Start DeepSeek Harness Desktop to reconnect without locking its install directory (or install @deepseek-ai/dsh CLI / set DSH_ACP_IDEA_ALLOW_DESKTOP_EXE_FALLBACK=1).\n',
    )
    process.exit(1)
  }

  spawnStandaloneSubprocess(policy.selected, earlyStdin.release())
}

function spawnStandaloneSubprocess(selected, earlyInput = { chunks: [], ended: false }) {
  const patchPath = writeLocalPatchFile(buildLocalPatchYaml(opts))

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

  const authArgs = [fileURLToPath(import.meta.url), '--auth']
  if (spawnEnv.DSH_HOME) authArgs.push('--dsh-home', spawnEnv.DSH_HOME)
  spawnEnv.DSH_ACP_IDEA_AUTH_COMMAND ||= process.execPath
  spawnEnv.DSH_ACP_IDEA_AUTH_ARGS ||= JSON.stringify(authArgs)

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

  if (opts.presets) {
    const shippedPresets = findDshWebAppPresetPatches(selected)
    const decision = shouldApplyPresetOverlay({
      profile: opts.profile,
      shippedPresets,
      extraPatches: opts.extraPatches,
    })
    if (!decision.apply) {
      if (decision.reason === 'profile-already-owns-presets') {
        process.stderr.write(
          `dsh-acp-idea: --presets ignored for --profile ${opts.profile} (profile already manages Agent Presets).\n`,
        )
      } else {
        process.stderr.write(
          'dsh-acp-idea: --presets enabled, but no shipped @deepseek-ai/dsh-web-app/presets/*.patch.yml files were found and no --patch overrides were provided; keeping host tools enabled.\n',
        )
      }
    } else {
      const presetOverlayPath = writeLocalPatchFile(
        buildPresetOverlayYaml({ defaultPreset: opts.defaultPreset || 'standard' }),
      )
      spawnArgs.push('--patch', presetOverlayPath)
      if (shippedPresets.length === 0) {
        process.stderr.write(
          'dsh-acp-idea: --presets enabled, but no shipped @deepseek-ai/dsh-web-app/presets/*.patch.yml files were found; relying on --patch preset declarations.\n',
        )
      } else {
        for (const presetPatch of shippedPresets) {
          spawnArgs.push('--patch', presetPatch)
        }
      }
    }
  }

  for (const extra of opts.extraPatches) {
    spawnArgs.push('--patch', extra)
  }

  const fallbackStartedAt = Date.now()
  const inflightRequests = new Set()
  const preResponseStdinChunks = []
  let receivedFirstResponse = false
  let stdinEnded = Boolean(earlyInput.ended)
  let handedOffToBridge = false
  let recyclingToBridge = false
  let shuttingDownCleanly = false

  const child = spawn(spawnExe, spawnArgs, {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: spawnEnv,
  })

  const terminateChildCleanly = (forceDelayMs = 2000) => {
    shuttingDownCleanly = true
    if (!child.stdin.destroyed) child.stdin.end()
    const killTimer = setTimeout(() => {
      if (!child.killed && child.exitCode === null) {
        try {
          child.kill()
        } catch {
          // ignore kill error
        }
      }
    }, forceDelayMs)
    killTimer.unref?.()
  }

  let inBuf = ''
  const forwardStdinToChild = (chunk) => {
    if (handedOffToBridge) return
    if (!receivedFirstResponse) {
      preResponseStdinChunks.push(chunk)
    }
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
          if (typeof parsed?.method === 'string' && parsed.id !== undefined) {
            inflightRequests.add(String(parsed.id))
          }
        } catch {
          // ignore non-JSON input
        }
      }
    }
    if (!child.stdin.destroyed && child.stdin.writable) {
      child.stdin.write(chunk)
    }
  }

  for (const buffered of earlyInput.chunks) {
    forwardStdinToChild(buffered)
  }

  process.stdin.setEncoding('utf8')
  process.stdin.on('data', forwardStdinToChild)
  const endChildOnStdin = () => {
    stdinEnded = true
    if (!handedOffToBridge) {
      terminateChildCleanly(3000)
    }
  }
  process.stdin.on('end', endChildOnStdin)
  process.stdin.on('close', endChildOnStdin)
  if (earlyInput.ended) {
    endChildOnStdin()
  }

  let outBuf = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    if (handedOffToBridge) return
    outBuf += chunk
    let nl
    while ((nl = outBuf.indexOf('\n')) !== -1) {
      const line = outBuf.slice(0, nl).replace(/\r$/, '')
      outBuf = outBuf.slice(nl + 1)
      if (line.length === 0) continue
      if (isJsonRpcLine(line)) {
        if (!receivedFirstResponse) {
          receivedFirstResponse = true
          preResponseStdinChunks.length = 0
        }
        trace('DSH->IDEA', line)
        if (opts.runtime === 'auto' && inflightRequests.size > 0) {
          try {
            const parsed = JSON.parse(line)
            if (parsed?.id !== undefined && ('result' in parsed || 'error' in parsed)) {
              inflightRequests.delete(String(parsed.id))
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

  const forwardSigint = () => {
    if (!child.killed) child.kill('SIGINT')
  }
  const forwardSigterm = () => {
    if (!child.killed) child.kill('SIGTERM')
  }
  process.on('SIGINT', forwardSigint)
  process.on('SIGTERM', forwardSigterm)

  // Watch for either:
  // 1. A DSH Desktop update/installer starting while we hold `DeepSeek Harness.exe` open
  //    (release immediately so Windows NSIS MoveFileExW never fails with err 5/32), or
  // 2. A freshly started Desktop bridge coming online in `auto` mode so IDEA reconnects.
  //    If `initialize` (first RPC response) has not arrived yet, seamlessly hand off the
  //    buffered stdin frames to the live Desktop bridge instead of exiting during initialize.
  const bridgeWatchMs = Math.max(50, parsePositiveMs(process.env.DSH_ACP_IDEA_BRIDGE_WATCH_MS, 2000))
  let bridgeWatchTimer
  if (opts.runtime === 'auto' || selected.kind === 'desktop') {
    bridgeWatchTimer = setInterval(async () => {
      if (recyclingToBridge) return

      if (selected.kind === 'desktop') {
        const upd = detectDesktopUpdateInProgress()
        if (upd.updating && (upd.reason === 'directory-swap' || inflightRequests.size === 0)) {
          recyclingToBridge = true
          clearInterval(bridgeWatchTimer)
          trace('UPDATE-RELEASE', `detected DSH Desktop update (${upd.reason}); releasing DeepSeek Harness.exe`)
          process.stderr.write(
            `dsh-acp-idea: detected DeepSeek Harness Desktop update (${upd.reason}); exiting standalone fallback so the installer is not blocked.\n`,
          )
          terminateChildCleanly(1500)
          return
        }
      }

      if (opts.runtime !== 'auto') return
      const ep = readEndpointFile(opts.endpointPath || undefined)
      if (!ep?.startedAt) return
      const epStartedMs = Date.parse(ep.startedAt)
      if (!Number.isFinite(epStartedMs) || epStartedMs <= fallbackStartedAt) return

      if (!receivedFirstResponse) {
        const connected = await tryConnectDesktopBridge(opts.endpointPath)
        if (!connected) return
        if (recyclingToBridge || receivedFirstResponse) {
          connected.socket.destroy()
          return
        }
        recyclingToBridge = true
        handedOffToBridge = true
        clearInterval(bridgeWatchTimer)
        process.stdin.removeListener('data', forwardStdinToChild)
        process.stdin.removeListener('end', endChildOnStdin)
        process.stdin.removeListener('close', endChildOnStdin)
        process.removeListener('SIGINT', forwardSigint)
        process.removeListener('SIGTERM', forwardSigterm)
        terminateChildCleanly(1000)
        trace(
          'BRIDGE',
          `live DSH Desktop bridge came online (PID ${connected.endpoint.pid} on ${connected.endpoint.host}:${connected.endpoint.port}); seamlessly handing off before initialize completed`,
        )
        runBridgeProxy(connected, trace, Boolean(opts.traceLog), {
          chunks: preResponseStdinChunks.splice(0),
          ended: stdinEnded,
        })
        return
      }

      if (inflightRequests.size > 0) return
      const reachable = await probeTcpReachable(ep.host, ep.port)
      if (!reachable || recyclingToBridge || inflightRequests.size > 0) return
      recyclingToBridge = true
      clearInterval(bridgeWatchTimer)
      trace(
        'BRIDGE',
        `live DSH Desktop bridge came online (PID ${ep.pid} on ${ep.host}:${ep.port}); recycling fallback process`,
      )
      process.stderr.write(
        'dsh-acp-idea: live DSH Desktop bridge came online; exiting standalone fallback so IDE reconnects to Desktop.\n',
      )
      terminateChildCleanly(2000)
    }, bridgeWatchMs)
    bridgeWatchTimer.unref?.()
  }

  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => {
    if (handedOffToBridge) return
    if (opts.traceLog) {
      for (const line of chunk.split(/\r?\n/)) {
        if (line.length > 0) trace('STDERR', line)
      }
    }
    process.stderr.write(chunk)
  })

  child.on('error', (error) => {
    if (handedOffToBridge) {
      if (bridgeWatchTimer) clearInterval(bridgeWatchTimer)
      return
    }
    process.stderr.write(`dsh-acp-idea: failed to spawn dsh: ${error.message}\n`)
    process.exit(1)
  })

  child.on('exit', (code, signal) => {
    if (bridgeWatchTimer) clearInterval(bridgeWatchTimer)
    if (handedOffToBridge) return
    if (outBuf.trim().length > 0 && isJsonRpcLine(outBuf)) {
      process.stdout.write(`${outBuf.trim()}\n`)
    }
    if (shuttingDownCleanly) {
      process.exit(0)
    } else if (signal !== null) {
      process.kill(process.pid, signal)
    } else {
      process.exit(code ?? 0)
    }
  })
}
