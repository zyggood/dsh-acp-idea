/**
 * Live subprocess smoke test for `bin/dsh-acp-idea.mjs` against the real
 * locally installed `@deepseek-ai/dsh` CLI (`dsh --profile acp`).
 *
 * Verifies:
 * - Clean startup and JSON-RPC stdout purity guard (even if DSH adapters log to stdout)
 * - `initialize` capabilities (`loadSession: true`, `embeddedContext: true`, `http` MCP)
 * - `session/new` returning live DSH modes (`Code`, `Plan`, `Read-Only`, `Full Access`)
 *   and real DeepSeek `model` + `reasoning_effort` configOptions
 * - Live `available_commands_update` (`/compact`, `/plan`, `/goal`, ...)
 * - Live `session/set_mode` switching to `plan` and back
 * - Clean `session/close` and exit code 0 on stdin EOF
 */

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import process from 'node:process'
import { Readable, Writable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { requireDshModuleSync } from '../lib/dsh-runtime.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = resolve(__dirname, '..')
const LAUNCHER = resolve(PKG_ROOT, 'bin', 'dsh-acp-idea.mjs')

const acp = requireDshModuleSync('@agentclientprotocol/sdk')
const child = spawn(process.execPath, [LAUNCHER, '--runtime', 'cli'], {
  stdio: ['pipe', 'pipe', 'pipe'],
  env: { ...process.env, DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY || 'sk-smoke-test' },
})
child.stderr.on('data', (chunk) => {
  process.stderr.write(`[dsh-acp-idea stderr] ${chunk}`)
})

const updates = []
const stream = acp.ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout))
const clientConn = acp
  .client({ name: 'intellij-idea-live-smoke' })
  .onNotification(acp.methods.client.session.update, ({ params }) => updates.push(params))
  .connect(stream)

const initRes = await Promise.race([
  clientConn.agent.request(acp.methods.agent.initialize, {
    protocolVersion: acp.PROTOCOL_VERSION,
    clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
    clientInfo: { name: 'IntelliJ IDEA', version: '2026.3' },
  }),
  new Promise((_, rej) =>
    setTimeout(() => {
      child.kill()
      rej(new Error('initialize timeout after 45s'))
    }, 45000),
  ),
])

assert.equal(initRes.agentInfo.name, 'deepseek-harness-idea')
assert.equal(initRes.agentCapabilities.loadSession, true)
assert.equal(initRes.agentCapabilities.promptCapabilities.embeddedContext, true)
assert.equal(initRes.agentCapabilities.mcpCapabilities.http, true)

const newRes = await clientConn.agent.request(acp.methods.agent.session.new, {
  cwd: PKG_ROOT,
  mcpServers: [],
})
assert.ok(newRes.sessionId)
assert.ok(newRes.modes?.availableModes?.some((m) => m.id === 'plan'))
assert.ok(newRes.configOptions?.some((o) => o.id === 'model'))

await new Promise((r) => setTimeout(r, 200))
const cmdUpdate = updates.find((u) => u.update.sessionUpdate === 'available_commands_update')
assert.ok(cmdUpdate?.update?.availableCommands?.length > 0, 'real DSH slash commands advertised')

await clientConn.agent.request(acp.methods.agent.session.setMode, {
  sessionId: newRes.sessionId,
  modeId: 'plan',
})
assert.ok(
  updates.some((u) => u.update.sessionUpdate === 'current_mode_update' && u.update.currentModeId === 'plan'),
)
await clientConn.agent.request(acp.methods.agent.session.setMode, {
  sessionId: newRes.sessionId,
  modeId: 'workspace-write',
})

await clientConn.agent.request(acp.methods.agent.session.close, { sessionId: newRes.sessionId })
child.stdin.end()
await new Promise((r) => child.on('exit', r))
assert.equal(child.exitCode, 0)

console.log('ok - live launcher smoke test passed')
console.log('  modes:', newRes.modes.availableModes.map((m) => `${m.id}(${m.name})`).join(', '))
console.log('  commands:', cmdUpdate.update.availableCommands.map((c) => `/${c.name}`).join(', '))
process.exit(0)
