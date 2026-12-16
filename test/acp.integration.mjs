/**
 * Full end-to-end integration test for `dsh-acp-idea` running against the REAL
 * DeepSeek Harness Cordis service stack AND the real `@agentclientprotocol/sdk`
 * client/agent connection over an in-memory NDJSON stream pair.
 *
 * Verifies every Phase 1 native JetBrains IDEA capability:
 *  1. `initialize` advertises `loadSession: true`, `embeddedContext: true`, `mcpCapabilities.http: true`
 *  2. `session/new` returns `modes` (Code/Plan/Read-Only/Full Access) & `configOptions` (model + reasoning)
 *     and pushes `available_commands_update`
 *  3. Real-time streaming (`agent/assistant-stream` -> `agent_thought_chunk` + `agent_message_chunk`)
 *     with zero duplicate text when `assistant/message` commits
 *  4. `embeddedContext` (`resource` text block + `resource_link`) reaches the model cleanly
 *  5. Native IDEA Diff & Locations: `tool_call` + `tool_call_update` emit `{ type: "diff", path, oldText, newText }`
 *     and absolute `locations`
 *  6. `todo_write` emits ACP `plan` updates
 *  7. `approval/request` triggers `session/request_permission` with 4 options & `allow_always` session memory
 *  8. `session/set_mode` switches to `plan`, `exit_plan_mode` triggers `plan-review` permission dialog,
 *     and approving exits plan mode and pushes `current_mode_update`
 *  9. Slash command (`/echo hi`) executes locally via `ctx.commands` without invoking the LLM
 * 10. `session/close` -> `session/list` returns `title` & `updatedAt` -> `session/load` replays full history
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { TransformStream } from 'node:stream/web'
import * as acpIdeaPlugin from '../index.js'
import { requireDshModuleSync } from '../lib/dsh-runtime.js'

const { Context } = requireDshModuleSync('@deepseek-ai/cordis')
const { SessionProjectionRegistry } = requireDshModuleSync('@deepseek-ai/dsh-session-projection')
const { SessionStore } = requireDshModuleSync('@deepseek-ai/dsh-session')
const persistenceJsonl = requireDshModuleSync('@deepseek-ai/dsh-session-persistence-jsonl')
const { TokenMeter } = requireDshModuleSync('@deepseek-ai/dsh-token-meter')
const { SystemPrompt } = requireDshModuleSync('@deepseek-ai/dsh-system-prompt')
const { ToolRuntime } = requireDshModuleSync('@deepseek-ai/dsh-tools')
const { AgentRegistry } = requireDshModuleSync('@deepseek-ai/dsh-agent')
const { AgentLoop } = requireDshModuleSync('@deepseek-ai/dsh-agent-loop')
const { LlmAdapter, LlmRuntime } = requireDshModuleSync('@deepseek-ai/dsh-llm')
const { CommandRuntime } = requireDshModuleSync('@deepseek-ai/dsh-commands')
const { SkillRegistry } = requireDshModuleSync('@deepseek-ai/dsh-skill')
const PlanModeController = requireDshModuleSync('@deepseek-ai/dsh-plan-mode').default
const { ApprovalService } = requireDshModuleSync('@deepseek-ai/dsh-user-approval')
const { UserQuestionService } = requireDshModuleSync('@deepseek-ai/dsh-user-questions')
const toolTodo = requireDshModuleSync('@deepseek-ai/dsh-tool-todo')
const { SessionTitleService } = requireDshModuleSync('@deepseek-ai/dsh-session-title')
const acpSdk = requireDshModuleSync('@agentclientprotocol/sdk')

/**
 * Scripted streaming LLM adapter emitting multi-chunk reasoning + text + tool calls.
 */
class ScriptedIdeaAdapter extends LlmAdapter {
  responses = []
  requests = []

  listProviders() {
    return [{ id: 'scripted', name: 'Scripted Provider' }]
  }

  async listModels() {
    return [
      { id: 'model-fast', name: 'Model Fast' },
      { id: 'model-pro', name: 'Model Pro' },
    ]
  }

  async resolveModel(provider, model) {
    return {
      provider,
      id: model,
      name: model,
      context: { contextWindow: 128000 },
      reasoning: {
        efforts: [
          { id: 'low', name: 'Low' },
          { id: 'high', name: 'High' },
        ],
      },
    }
  }

  async *stream(options) {
    this.requests.push(options)
    const response = this.responses.shift()
    if (!response) throw new Error('ScriptedIdeaAdapter ran out of responses')

    let index = 0
    for (const block of response.blocks) {
      yield { type: 'block-start', index, blockType: block.type }
      if (block.type === 'reasoning') {
        for (const piece of block.chunks ?? [block.text]) {
          yield { type: 'reasoning-delta', index, text: piece }
        }
      } else if (block.type === 'text') {
        for (const piece of block.chunks ?? [block.text]) {
          yield { type: 'text-delta', index, text: piece }
        }
      } else if (block.type === 'tool-call') {
        yield {
          type: 'tool-call-delta',
          index,
          id: block.id,
          name: block.name,
          argumentsDelta: block.arguments,
        }
      }
      yield { type: 'block-end', index, block }
      index += 1
    }
    yield { type: 'usage', usage: response.usage ?? { inputTokens: 200, outputTokens: 50, totalTokens: 250 } }
    yield { type: 'finish', reason: response.finish ?? { kind: 'stop' } }
  }
}

function createInMemoryStreamPair() {
  const clientToAgent = new TransformStream()
  const agentToClient = new TransformStream()
  return {
    agentStream: acpSdk.ndJsonStream(agentToClient.writable, clientToAgent.readable),
    clientStream: acpSdk.ndJsonStream(clientToAgent.writable, agentToClient.readable),
  }
}

const tempRoot = mkdtempSync(join(tmpdir(), 'dsh-acp-idea-test-'))
const workspaceDir = resolve(tempRoot, 'workspace')
const sessionsDir = resolve(tempRoot, 'sessions')
mkdirSync(workspaceDir, { recursive: true })
mkdirSync(sessionsDir, { recursive: true })

try {
  const ctx = new Context()
  const { agentStream, clientStream } = createInMemoryStreamPair()

  ctx.plugin(SessionProjectionRegistry)
  ctx.plugin(persistenceJsonl, { root: sessionsDir })
  ctx.plugin(SessionStore)
  ctx.plugin(TokenMeter)
  ctx.plugin(SystemPrompt, { personaPrefix: 'Test IDEA Agent.' })
  ctx.plugin(ToolRuntime)
  ctx.plugin(AgentRegistry)
  ctx.plugin(LlmRuntime)
  ctx.plugin(ApprovalService, { policy: 'ask' })
  ctx.plugin(UserQuestionService)
  ctx.plugin(CommandRuntime)
  ctx.plugin(SkillRegistry)
  ctx.plugin(PlanModeController, { section: 'Plan carefully before editing.' })
  ctx.plugin(toolTodo, { allowParallelInProgress: true })
  ctx.plugin(SessionTitleService, { fallbackMaxWords: 5, fallbackMaxBytes: 40, maxTitleBytes: 80 })
  ctx.plugin(AgentLoop, { agents: [] })

  await new Promise((r) => setTimeout(r, 250))

  const adapter = new ScriptedIdeaAdapter()
  ctx.llm.registerAdapter(['scripted'], adapter)

  // Register a slash command for testing `/echo`
  ctx.commands.register({
    name: 'echo',
    description: 'Echo input directly without calling the LLM',
    input: { hint: '<message>' },
    handler: ({ rawInput }) => ({ kind: 'success', text: `Echo:${rawInput}` }),
  })

  // Register user-invocable and non-user-invocable skills for testing skill discovery in IDEA
  ctx.skills.register({
    name: 'pms-worktime-bug',
    description: 'Inspect PMS worktime and bug reports',
    source: 'runtime',
    content: 'Follow PMS worktime checklist.',
    invocation: { modelInvocable: true, userInvocable: true },
  })
  ctx.skills.register({
    name: 'internal-only-skill',
    description: 'Hidden from user slash menu',
    source: 'runtime',
    content: 'Internal instructions.',
    invocation: { modelInvocable: true, userInvocable: false },
  })

  // Register a rich Diff-presenting edit tool that also requests approval
  ctx.tools.register({
    name: 'demo_edit',
    description: 'Edit a file with approval and diff presentation.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['file_path', 'old_string', 'new_string'],
      properties: {
        file_path: { type: 'string' },
        old_string: { type: 'string' },
        new_string: { type: 'string' },
      },
    },
    output: {
      schema: {
        type: 'object',
        properties: { path: { type: 'string' }, before: { type: 'string' }, after: { type: 'string' } },
        required: ['path', 'before', 'after'],
      },
      render: (_args, value) => [{ type: 'text', text: `Updated ${value.path}` }],
      presentationMeta: (_args, value) => value,
    },
    presentCall(args) {
      return {
        card: 'diff',
        title: `Edit ${args.file_path}`,
        diffs: [{ path: args.file_path, oldText: args.old_string, newText: args.new_string }],
        locations: [{ path: args.file_path, line: 5 }],
      }
    },
    presentResult(args, result) {
      return {
        card: 'diff',
        title: `Edited ${args.file_path}`,
        diffs: [{ path: result.meta.path, oldText: result.meta.before, newText: result.meta.after }],
      }
    },
    async execute(args, toolCtx) {
      const outcome = await ctx.approval.request({
        agent: toolCtx.agent,
        toolName: 'demo_edit',
        callId: toolCtx.callId,
        reason: `Modify ${args.file_path}`,
      })
      if (outcome !== 'allowed-once') {
        throw new Error(`Approval denied: ${outcome}`)
      }
      return { path: args.file_path, before: args.old_string, after: args.new_string }
    },
  })

  // Mount dsh-acp-idea plugin on our in-memory stream!
  ctx.plugin(
    { name: acpIdeaPlugin.name, inject: acpIdeaPlugin.inject, apply: acpIdeaPlugin.apply },
    { provider: 'scripted', model: 'model-fast', stream: agentStream },
  )

  await new Promise((r) => setTimeout(r, 150))

  // Connect a real ACP Client acting as IntelliJ IDEA
  const receivedUpdates = []
  const permissionRequests = []

  const clientConn = acpSdk
    .client({ name: 'intellij-idea-test-client' })
    .onNotification(acpSdk.methods.client.session.update, ({ params }) => {
      receivedUpdates.push(params)
    })
    .onRequest(acpSdk.methods.client.session.requestPermission, async ({ params }) => {
      permissionRequests.push(params)
      // Always approve plan reviews (opt-0) and always-allow demo_edit
      const allowAlways = params.options.find((o) => o.kind === 'allow_always')
      const allowOnce = params.options.find((o) => o.kind === 'allow_once')
      const pick = allowAlways ?? allowOnce ?? params.options[0]
      return { outcome: { outcome: 'selected', optionId: pick.optionId } }
    })
    .connect(clientStream)

  const rpc = clientConn.agent

  // 1. initialize
  const initRes = await rpc.request(acpSdk.methods.agent.initialize, {
    protocolVersion: acpSdk.PROTOCOL_VERSION,
    clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
    clientInfo: { name: 'IntelliJ IDEA', version: '2026.3' },
  })
  assert.equal(initRes.agentCapabilities.loadSession, true, 'loadSession must be advertised')
  assert.equal(initRes.agentCapabilities.promptCapabilities.embeddedContext, true, 'embeddedContext must be advertised')
  assert.equal(initRes.agentCapabilities.mcpCapabilities.http, true, 'HTTP MCP must be advertised')
  console.log('ok 1 - initialize capabilities verified')

  // 2. session/new
  const newRes = await rpc.request(acpSdk.methods.agent.session.new, {
    cwd: workspaceDir,
    mcpServers: [],
  })
  const sessionId = newRes.sessionId
  assert.ok(sessionId, 'session/new returned a sessionId')
  assert.ok(newRes.modes, 'session/new returned modes')
  assert.ok(newRes.modes.availableModes.some((m) => m.id === 'plan'), 'Plan mode is available')
  assert.ok(newRes.configOptions.some((o) => o.id === 'model'), 'Model config option advertised')
  assert.ok(newRes.configOptions.some((o) => o.id === 'reasoning_effort'), 'Reasoning effort option advertised')

  // Wait briefly for microtask `available_commands_update`
  await new Promise((r) => setTimeout(r, 80))
  const cmdUpdate = receivedUpdates.find((u) => u.update.sessionUpdate === 'available_commands_update')
  assert.ok(cmdUpdate, 'available_commands_update pushed after session/new')
  assert.ok(
    cmdUpdate.update.availableCommands.some((c) => c.name === 'echo'),
    'registered /echo command is advertised to IDEA',
  )
  assert.ok(
    cmdUpdate.update.availableCommands.some((c) => c.name === 'pms-worktime-bug'),
    'user-invocable DSH skill /pms-worktime-bug is advertised to IDEA',
  )
  assert.ok(
    !cmdUpdate.update.availableCommands.some((c) => c.name === 'internal-only-skill'),
    'non-user-invocable skill must not appear in available_commands_update',
  )

  // Dynamically register a new skill and verify `skills/change` re-pushes `available_commands_update`
  const beforeSkillChangeCount = receivedUpdates.filter(
    (u) => u.update.sessionUpdate === 'available_commands_update',
  ).length
  ctx.skills.register({
    name: 'late-skill',
    description: 'Dynamically registered skill',
    source: 'runtime',
    content: 'Dynamic instructions.',
    invocation: { modelInvocable: true, userInvocable: true },
  })
  await new Promise((r) => setTimeout(r, 80))
  const cmdUpdatesAfter = receivedUpdates.filter((u) => u.update.sessionUpdate === 'available_commands_update')
  assert.ok(cmdUpdatesAfter.length > beforeSkillChangeCount, 'skills/change pushes refreshed available_commands_update')
  assert.ok(
    cmdUpdatesAfter.at(-1).update.availableCommands.some((c) => c.name === 'late-skill'),
    'newly registered /late-skill appears in refreshed available_commands_update',
  )
  console.log('ok 2 - session/new modes, configOptions, and available_commands_update (commands + skills) verified')

  // 3. Direct slash command execution (no LLM call!)
  const cmdPromptRes = await rpc.request(acpSdk.methods.agent.session.prompt, {
    sessionId,
    prompt: [{ type: 'text', text: '/echo hello IDEA' }],
  })
  assert.equal(cmdPromptRes.stopReason, 'end_turn')
  assert.equal(adapter.requests.length, 0, 'slash command must not call the LLM')
  const echoChunk = receivedUpdates.find(
    (u) => u.update.sessionUpdate === 'agent_message_chunk' && u.update.content?.text?.includes('Echo: hello IDEA'),
  )
  assert.ok(echoChunk, 'slash command response delivered as agent_message_chunk')
  console.log('ok 3 - direct slash command execution verified')

  // 4. Streaming + embeddedContext + Diff tool + allow_always + todo -> plan
  receivedUpdates.length = 0
  adapter.responses = [
    // Step 1: reasoning stream + text stream + todo_write + demo_edit (triggers approval)
    {
      blocks: [
        { type: 'reasoning', text: 'Let me think carefully.', chunks: ['Let me ', 'think carefully.'] },
        { type: 'text', text: 'Updating Main.java now.', chunks: ['Updating ', 'Main.java now.'] },
        {
          type: 'tool-call',
          id: 'tc-todo',
          name: 'todo_write',
          arguments: JSON.stringify({
            todos: [
              { content: 'Edit Main.java', status: 'in_progress' },
              { content: 'Verify result', status: 'pending' },
            ],
          }),
        },
        {
          type: 'tool-call',
          id: 'tc-edit-1',
          name: 'demo_edit',
          arguments: JSON.stringify({ file_path: 'src/Main.java', old_string: 'v1', new_string: 'v2' }),
        },
      ],
      finish: { kind: 'tool-calls' },
    },
    // Step 2: second demo_edit (must auto-approve via allow_always without re-prompting!)
    {
      blocks: [
        {
          type: 'tool-call',
          id: 'tc-edit-2',
          name: 'demo_edit',
          arguments: JSON.stringify({ file_path: 'src/Main.java', old_string: 'v2', new_string: 'v3' }),
        },
      ],
      finish: { kind: 'tool-calls' },
    },
    // Step 3: final streamed answer
    {
      blocks: [{ type: 'text', text: 'All edits complete!', chunks: ['All edits ', 'complete!'] }],
      finish: { kind: 'stop' },
    },
  ]

  const promptRes = await rpc.request(acpSdk.methods.agent.session.prompt, {
    sessionId,
    prompt: [
      { type: 'text', text: 'Upgrade version in Main.java' },
      {
        type: 'resource',
        resource: {
          uri: 'file:///workspace/src/Main.java',
          mimeType: 'text/x-java-source',
          text: 'String VERSION = "v1";',
        },
      },
    ],
  })
  assert.equal(promptRes.stopReason, 'end_turn')

  // Verify embeddedContext reached the model
  const firstUserMsg = adapter.requests[0].messages.find((m) => m.role === 'user')
  const firstUserText = firstUserMsg.content.map((b) => b.text).join('')
  assert.ok(firstUserText.includes('String VERSION = "v1";'), 'embeddedContext text reached the model')

  // Verify real-time streaming chunks with ZERO duplicates
  const thoughtText = receivedUpdates
    .filter((u) => u.update.sessionUpdate === 'agent_thought_chunk')
    .map((u) => u.update.content.text)
    .join('')
  const msgText = receivedUpdates
    .filter((u) => u.update.sessionUpdate === 'agent_message_chunk')
    .map((u) => u.update.content.text)
    .join('')
  assert.equal(thoughtText, 'Let me think carefully.', 'thought streamed once with zero duplication')
  assert.equal(msgText, 'Updating Main.java now.All edits complete!', 'message streamed once with zero duplication')

  // Verify rich tool_call & tool_call_update with native ACP Diff + absolute Locations
  const editCall = receivedUpdates.find(
    (u) => u.update.sessionUpdate === 'tool_call' && u.update.toolCallId === 'tc-edit-1',
  )
  assert.equal(editCall.update.kind, 'edit')
  assert.equal(editCall.update.locations[0].path, resolve(workspaceDir, 'src/Main.java'))
  assert.equal(editCall.update.content[0].type, 'diff')

  const editResult = receivedUpdates.find(
    (u) => u.update.sessionUpdate === 'tool_call_update' && u.update.toolCallId === 'tc-edit-1',
  )
  assert.equal(editResult.update.status, 'completed')
  assert.deepEqual(editResult.update.content, [
    { type: 'diff', path: resolve(workspaceDir, 'src/Main.java'), oldText: 'v1', newText: 'v2' },
  ])

  // Verify todo_write -> ACP plan
  const planUpdate = receivedUpdates.find((u) => u.update.sessionUpdate === 'plan')
  assert.ok(planUpdate, 'ACP plan update emitted from todo_write')
  assert.equal(planUpdate.update.entries[0].content, 'Edit Main.java')
  assert.equal(planUpdate.update.entries[0].status, 'in_progress')

  // Verify allow_always prevented second permission prompt!
  assert.equal(permissionRequests.length, 1, 'second demo_edit reused allow_always session memory')
  assert.equal(permissionRequests[0].options.length, 4, 'approval exposed all 4 permission options')
  console.log('ok 4 - streaming, embeddedContext, Diff/Locations, Plan, and allow_always verified')

  // 5. Mode switch -> Plan Mode + exit_plan_mode approval
  receivedUpdates.length = 0
  permissionRequests.length = 0
  await rpc.request(acpSdk.methods.agent.session.setMode, { sessionId, modeId: 'plan' })
  assert.ok(
    receivedUpdates.some((u) => u.update.sessionUpdate === 'current_mode_update' && u.update.currentModeId === 'plan'),
    'current_mode_update emitted for plan mode',
  )

  adapter.responses = [
    {
      blocks: [
        {
          type: 'tool-call',
          id: 'tc-exit-plan',
          name: 'exit_plan_mode',
          arguments: JSON.stringify({ plan: '# Implementation Plan\n\n1. Ship dsh-acp-idea' }),
        },
      ],
      finish: { kind: 'tool-calls' },
    },
    {
      blocks: [{ type: 'text', text: 'Plan approved, ready to execute.' }],
      finish: { kind: 'stop' },
    },
  ]

  await rpc.request(acpSdk.methods.agent.session.prompt, {
    sessionId,
    prompt: [{ type: 'text', text: 'Draft a plan' }],
  })
  assert.equal(permissionRequests.length, 1, 'exit_plan_mode prompted client via session/request_permission')
  assert.equal(permissionRequests[0].toolCall.title, 'Review implementation plan')
  assert.ok(
    receivedUpdates.some((u) => u.update.sessionUpdate === 'current_mode_update' && u.update.currentModeId !== 'plan'),
    'exiting plan mode automatically synced current_mode_update back out of plan',
  )
  console.log('ok 5 - Plan mode + exit_plan_mode review bridge verified')

  // 6. Test active session/load (IDEA re-opens an active tab without calling session/close)
  receivedUpdates.length = 0
  const liveReloadRes = await rpc.request(acpSdk.methods.agent.session.load, {
    sessionId,
    cwd: workspaceDir,
    mcpServers: [],
  })
  assert.ok(liveReloadRes.configOptions.length >= 1, 'session/load on already-active session succeeded')
  assert.ok(
    receivedUpdates.some((u) => u.update.sessionUpdate === 'user_message_chunk'),
    'session/load on active session replayed history',
  )

  // 7. Create a blank speculative session (0 user messages) and close it -> must NOT pollute session/list!
  const blankRes = await rpc.request(acpSdk.methods.agent.session.new, {
    cwd: workspaceDir,
    mcpServers: [],
  })
  await rpc.request(acpSdk.methods.agent.session.close, { sessionId: blankRes.sessionId })

  // 8. Close real session -> session/list (with title & updatedAt, blank session filtered out!) -> session/load replay
  await rpc.request(acpSdk.methods.agent.session.close, { sessionId })

  const listRes = await rpc.request(acpSdk.methods.agent.session.list, { cwd: workspaceDir })
  assert.equal(listRes.sessions.length, 1, 'blank speculative session must not appear in session/list')
  assert.equal(listRes.sessions[0].sessionId, sessionId)
  assert.ok(listRes.sessions[0].title, `session/list returned a title (${listRes.sessions[0].title})`)
  assert.ok(listRes.sessions[0].updatedAt, 'session/list returned ISO updatedAt')

  receivedUpdates.length = 0
  const loadRes = await rpc.request(acpSdk.methods.agent.session.load, {
    sessionId,
    cwd: workspaceDir,
    mcpServers: [],
  })
  assert.ok(loadRes.configOptions.length >= 1)
  assert.ok(
    receivedUpdates.some((u) => u.update.sessionUpdate === 'user_message_chunk'),
    'session/load replayed user_message_chunk',
  )
  assert.ok(
    receivedUpdates.some((u) => u.update.sessionUpdate === 'agent_message_chunk'),
    'session/load replayed agent_message_chunk',
  )
  assert.ok(
    receivedUpdates.some(
      (u) => u.update.sessionUpdate === 'tool_call_update' && u.update.content?.[0]?.type === 'diff',
    ),
    'session/load replayed tool_call_update with native diff',
  )
  assert.ok(
    receivedUpdates.some((u) => u.update.sessionUpdate === 'plan'),
    'session/load replayed latest plan',
  )
  console.log('ok 6 - active session/load reuse, blank session suppression, session/list, and cold session/load replay verified')

  await rpc.request(acpSdk.methods.agent.session.close, { sessionId })
  console.log('\nALL LIVE DSH-ACP-IDEA INTEGRATION CHECKS PASSED!')
  process.exit(0)
} finally {
  rmSync(tempRoot, { recursive: true, force: true })
}
