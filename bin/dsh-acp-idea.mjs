#!/usr/bin/env node
/**
 * Out-of-the-box JetBrains IntelliJ IDEA ACP stdio launcher for `dsh-acp-idea`.
 *
 * Launches `dsh --profile acp --patch <generated-local-patch>` with:
 * - Automatic discovery of `@deepseek-ai/dsh/lib/bin.js` (no shell PATH needed)
 * - Stdout JSON-RPC purity guard (any stray non-JSON line is diverted to stderr)
 * - Optional bidirectional JSON-RPC trace logging (`--trace <path>` or `DSH_ACP_IDEA_TRACE_LOG`)
 * - Optional `--provider`, `--model`, `--profile`, `--patch` overrides
 *
 * Usage in `~/.jetbrains/acp.json`:
 *   "command": "<absolute path to node>",
 *   "args": ["<absolute path to bin/dsh-acp-idea.mjs>"]
 *
 * @module dsh-acp-idea/bin/dsh-acp-idea
 */

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { findDesktopDshRuntime, findDshBinPath, findDshPackageJson } from '../lib/dsh-runtime.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = resolve(__dirname, '..')

function parseArgs(argv) {
  const opts = {
    runtime: process.env.DSH_ACP_IDEA_RUNTIME || 'cli',
    profile: process.env.DSH_ACP_IDEA_PROFILE || 'acp',
    provider: process.env.DSH_ACP_IDEA_PROVIDER || 'deepseek-official',
    model: process.env.DSH_ACP_IDEA_MODEL || 'deepseek-v4-flash',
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
    } else if (arg === '--trace' && argv[i + 1]) {
      opts.traceLog = argv[++i]
    } else if (arg === '--patch' && argv[i + 1]) {
      opts.extraPatches.push(resolve(argv[++i]))
    }
  }
  return opts
}

function buildLocalPatchYaml(opts) {
  // dsh-app-boot's HostResolvedRootInclude expects an absolute filesystem path
  // (it converts absolute paths to file:// URLs internally).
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
    `        provider: ${JSON.stringify(opts.provider)}`,
    `        model: ${JSON.stringify(opts.model)}`,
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

const opts = parseArgs(process.argv.slice(2))
if (opts.help) {
  process.stderr.write(
    [
      'dsh-acp-idea — JetBrains IntelliJ IDEA ACP launcher for DeepSeek Harness (dsh)',
      '',
      'Options:',
      '  --runtime <mode>    DSH runtime: cli | desktop (default: cli)',
      '  --profile <name>    DSH profile to boot (default: acp)',
      '  --provider <id>     Default LLM provider (default: deepseek-official)',
      '  --model <id>        Default LLM model (default: deepseek-v4-flash)',
      '  --patch <path>      Extra Cordis patch overlay (repeatable)',
      '  --trace <file>      Log bidirectional JSON-RPC frames to a file for debugging',
      '  -h, --help          Show this help',
      '',
    ].join('\n'),
  )
  process.exit(0)
}

const patchPath = writeLocalPatchFile(buildLocalPatchYaml(opts))
const trace = createTracer(opts.traceLog)

let spawnExe
let spawnArgs
let spawnEnv = { ...process.env }

if (opts.runtime === 'desktop') {
  const desktop = findDesktopDshRuntime()
  if (!desktop) {
    process.stderr.write(
      'dsh-acp-idea: could not locate DeepSeek Harness Desktop runtime. Set DSH_DESKTOP_DIR or use --runtime cli.\n',
    )
    process.exit(1)
  }
  spawnExe = desktop.executable
  spawnArgs = ['--expose-internals', desktop.cliEntry, '--profile', opts.profile, '--patch', patchPath]
  spawnEnv.ELECTRON_RUN_AS_NODE = '1'
  spawnEnv.DSH_PACKAGE_JSON = desktop.dshPkgJson
} else {
  const dshBin = findDshBinPath()
  if (!dshBin) {
    process.stderr.write(
      'dsh-acp-idea: could not locate @deepseek-ai/dsh/lib/bin.js. Set DSH_BIN, install @deepseek-ai/dsh globally, or pass --runtime desktop.\n',
    )
    process.exit(1)
  }
  const dshPkgJson = findDshPackageJson()
  spawnExe = process.execPath
  spawnArgs = [dshBin, '--profile', opts.profile, '--patch', patchPath]
  if (dshPkgJson) spawnEnv.DSH_PACKAGE_JSON = dshPkgJson
}

for (const extra of opts.extraPatches) {
  spawnArgs.push('--patch', extra)
}

const child = spawn(spawnExe, spawnArgs, {
  stdio: ['pipe', 'pipe', 'pipe'],
  env: spawnEnv,
})

// Forward client stdin -> child stdin (with optional trace).
let inBuf = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  if (opts.traceLog) {
    inBuf += chunk
    let nl
    while ((nl = inBuf.indexOf('\n')) !== -1) {
      const line = inBuf.slice(0, nl).replace(/\r$/, '')
      inBuf = inBuf.slice(nl + 1)
      if (line.length > 0) trace('IDEA->DSH', line)
    }
  }
  child.stdin.write(chunk)
})
process.stdin.on('end', () => {
  child.stdin.end()
})

// Forward child stdout -> client stdout with JSON-RPC purity guard.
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
      process.stdout.write(`${line}\n`)
    } else {
      trace('STDOUT-LEAK', line)
      process.stderr.write(`[dsh-acp-idea stdout-leak] ${line}\n`)
    }
  }
})

// Forward child stderr -> stderr (and trace if enabled).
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
  if (outBuf.trim().length > 0 && isJsonRpcLine(outBuf)) {
    process.stdout.write(`${outBuf.trim()}\n`)
  }
  if (signal !== null) {
    process.kill(process.pid, signal)
  } else {
    process.exit(code ?? 0)
  }
})
