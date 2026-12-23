#!/usr/bin/env node
/**
 * One-click JetBrains IntelliJ IDEA `~/.jetbrains/acp.json` configurator for `dsh-acp-idea`.
 *
 * Safely merges a `DeepSeek Harness (IDEA)` entry into `~/.jetbrains/acp.json`
 * using absolute `node` and launcher paths (so IDEA never fails on missing Scoop/NVM PATH),
 * backs up any existing file, and enables `use_idea_mcp: true` by default.
 *
 * Usage:
 *   node bin/setup-idea.mjs [--dry-run] [--name "DeepSeek Harness (IDEA)"]
 *                           [--provider deepseek-official] [--model deepseek-v4-flash]
 *                           [--no-idea-mcp] [--trace <path>]
 *
 * @module dsh-acp-idea/bin/setup-idea
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import {
  findDesktopDshRuntime,
  findDshBinPath,
  MIN_NODE_MAJOR,
  readDesktopDefaultModel,
  resolveNodeBinary,
} from '../lib/dsh-runtime.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const LAUNCHER_PATH = resolve(__dirname, 'dsh-acp-idea.mjs')

function parseArgs(argv) {
  const opts = {
    name: 'DeepSeek Harness (IDEA)',
    runtime: 'auto',
    provider: '',
    model: '',
    node: '',
    maskDshTools: '',
    presets: false,
    defaultPreset: '',
    useIdeaMcp: true,
    trace: '',
    dryRun: false,
    configPath: join(homedir(), '.jetbrains', 'acp.json'),
    help: false,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '-h' || arg === '--help') opts.help = true
    else if (arg === '--dry-run') opts.dryRun = true
    else if (arg === '--no-idea-mcp') opts.useIdeaMcp = false
    else if (arg === '--runtime' && argv[i + 1]) opts.runtime = argv[++i]
    else if (arg === '--name' && argv[i + 1]) opts.name = argv[++i]
    else if (arg === '--provider' && argv[i + 1]) opts.provider = argv[++i]
    else if (arg === '--model' && argv[i + 1]) opts.model = argv[++i]
    else if (arg === '--node' && argv[i + 1]) opts.node = argv[++i]
    else if (arg === '--mask-dsh-tools' && argv[i + 1]) opts.maskDshTools = argv[++i]
    else if (arg === '--presets') opts.presets = true
    else if (arg === '--default-preset' && argv[i + 1]) {
      opts.defaultPreset = argv[++i]
      opts.presets = true
    }
    else if (arg === '--trace' && argv[i + 1]) opts.trace = resolve(argv[++i])
    else if (arg === '--config' && argv[i + 1]) opts.configPath = resolve(argv[++i])
  }
  return opts
}

const opts = parseArgs(process.argv.slice(2))
if (opts.help) {
  console.log(
    [
      'dsh-acp-idea-setup — Configure JetBrains IntelliJ IDEA ~/.jetbrains/acp.json',
      '',
      'Options:',
      '  --name <label>      Agent display name in IDEA (default: "DeepSeek Harness (IDEA)")',
      '  --runtime <mode>    DSH runtime: auto | bridge | cli | desktop (default: auto)',
      '  --node <path>       Explicit Node.js >= 22 executable path (auto-detected by default)',
      '  --provider <id>     Default DSH provider (inherits Desktop config or deepseek-official)',
      '  --model <id>        Default DSH model (inherits Desktop config or deepseek-v4-flash)',
      '  --mask-dsh-tools <mode>  off | file-io | file-and-search (for standalone CLI fallback)',
      '  --presets           Enable Agent Presets (standard/chat/ptc/minimal/cordis) in cli/desktop mode',
      '  --default-preset <id>  Default Agent Preset when --presets is enabled (default: standard)',
      '  --no-idea-mcp       Disable IDEA built-in MCP server exposure (use_idea_mcp: false)',
      '  --trace <file>      Enable JSON-RPC trace logging to a file for debugging',
      '  --config <path>     Custom acp.json path (default: ~/.jetbrains/acp.json)',
      '  --dry-run           Print the resulting acp.json without writing',
      '  -h, --help          Show this help',
    ].join('\n'),
  )
  process.exit(0)
}

let resolvedNode
try {
  resolvedNode = resolveNodeBinary({
    explicitNode: opts.node || undefined,
    minMajor: MIN_NODE_MAJOR,
  })
} catch (error) {
  console.error(`Error: ${error.message}`)
  process.exit(1)
}
if (resolvedNode.source === 'discovered') {
  console.error(
    `Notice: current Node.js is ${process.version} (< ${MIN_NODE_MAJOR}); auto-selected Node v${resolvedNode.major} at ${resolvedNode.path}.`,
  )
}

const desktopDefault = readDesktopDefaultModel()
const provider = opts.provider || desktopDefault?.provider || 'deepseek-official'
const model = opts.model || desktopDefault?.model || 'deepseek-v4-flash'

const dshBin = findDshBinPath()
const desktopRuntime = findDesktopDshRuntime()
if (!dshBin && !desktopRuntime) {
  console.error('Warning: neither @deepseek-ai/dsh CLI nor DeepSeek Harness Desktop was auto-detected.')
  console.error('Install DeepSeek Harness Desktop or @deepseek-ai/dsh, or set DSH_BIN in env inside acp.json.')
}

let existing = {}
if (existsSync(opts.configPath)) {
  try {
    existing = JSON.parse(readFileSync(opts.configPath, 'utf8'))
    if (typeof existing !== 'object' || existing === null || Array.isArray(existing)) {
      throw new Error('root must be a JSON object')
    }
  } catch (error) {
    console.error(`Failed to parse existing ${opts.configPath}: ${error.message}`)
    process.exit(1)
  }
}

const args = [LAUNCHER_PATH, '--runtime', opts.runtime, '--provider', provider, '--model', model]
if (opts.maskDshTools) {
  args.push('--mask-dsh-tools', opts.maskDshTools)
}
if (opts.defaultPreset) {
  args.push('--default-preset', opts.defaultPreset)
} else if (opts.presets) {
  args.push('--presets')
}
if (opts.trace) {
  args.push('--trace', opts.trace)
}

const entry = {
  command: resolvedNode.path,
  args,
  env: {
    ...(!desktopRuntime && dshBin ? { DSH_BIN: dshBin } : {}),
  },
  use_idea_mcp: opts.useIdeaMcp,
}

// Detect other DSH-backed ACP servers sharing ~/.dsh/sessions (which cause duplicate rows
// and `already owned by an active write handle` errors when coexisting in IDEA's acp.json).
const conflictingDshServers = Object.entries(existing.agent_servers ?? {})
  .filter(([name, cfg]) => {
    if (name === opts.name || !cfg || typeof cfg !== 'object') return false
    const joined = `${cfg.command ?? ''} ${Array.isArray(cfg.args) ? cfg.args.join(' ') : ''}`
    return /deepseek-harness-acp|@deepseek-ai[\\/]+dsh|dsh-acp-idea/i.test(joined)
  })
  .map(([name]) => name)

const next = {
  ...existing,
  default_mcp_settings: {
    use_idea_mcp: opts.useIdeaMcp,
    use_custom_mcp: true,
    ...(existing.default_mcp_settings ?? {}),
    ...(opts.useIdeaMcp ? { use_idea_mcp: true } : {}),
  },
  agent_servers: {
    ...(existing.agent_servers ?? {}),
    [opts.name]: entry,
  },
}

const rendered = `${JSON.stringify(next, null, 2)}\n`

if (opts.dryRun) {
  console.log(`# Dry run — target: ${opts.configPath}`)
  console.log(rendered)
  process.exit(0)
}

mkdirSync(dirname(opts.configPath), { recursive: true })
if (existsSync(opts.configPath)) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const backupPath = `${opts.configPath}.bak-${stamp}`
  copyFileSync(opts.configPath, backupPath)
  console.log(`Backed up existing config to: ${backupPath}`)
}

writeFileSync(opts.configPath, rendered, 'utf8')
console.log(`Updated JetBrains ACP config: ${opts.configPath}`)
console.log(`Registered agent: "${opts.name}"`)
console.log(`  node:     ${resolvedNode.path} (v${resolvedNode.major})`)
console.log(`  launcher: ${LAUNCHER_PATH}`)
console.log(`  model:    ${provider} / ${model}`)
console.log(`  dsh bin:  ${desktopRuntime ? '(Desktop bundled runtime)' : (dshBin ?? '(auto-discover at runtime)')}`)
console.log(`  idea mcp: ${opts.useIdeaMcp}`)
if (opts.presets) {
  console.log(`  presets:  ${opts.defaultPreset || 'standard'}`)
}
if (conflictingDshServers.length > 0) {
  console.warn(
    `\nWarning: detected other DSH ACP server(s) in ${opts.configPath}: ${conflictingDshServers.map((s) => `"${s}"`).join(', ')}`,
  )
  console.warn(
    'Running multiple DSH ACP servers against the same ~/.dsh/sessions directory causes duplicate session entries and "already owned by an active write handle" errors in IDEA. Consider removing the unused entries.',
  )
}
console.log('\nNext step: restart or reopen AI Chat in IntelliJ IDEA and select "' + opts.name + '".')
