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
let PersistedSessionDataService
try {
  PersistedSessionDataService = requireDshModuleSync('@deepseek-ai/dsh-session-data-persisted').PersistedSessionDataService
} catch {
  // DSH 0.2.x does not require separate sessionData service
}
const SessionStore =
  requireDshModuleSync('@deepseek-ai/dsh-session').SessionStore ??
  requireDshModuleSync('@deepseek-ai/dsh-session-store').SessionStore
const persistenceJsonl = requireDshModuleSync('@deepseek-ai/dsh-session-persistence-jsonl')
const { TokenMeter } = requireDshModuleSync('@deepseek-ai/dsh-token-meter')
const { SystemPrompt } = requireDshModuleSync('@deepseek-ai/dsh-system-prompt')
const { ToolRuntime } = requireDshModuleSync('@deepseek-ai/dsh-tools')
let toolRegistryNative
try {
  toolRegistryNative = requireDshModuleSync('@deepseek-ai/dsh-tool-registry-native')
} catch {
  // DSH 0.2.x bundles native tool registry inside ToolRuntime
}
const { AgentRegistry } = requireDshModuleSync('@deepseek-ai/dsh-agent')
const { AgentLoop } = requireDshModuleSync('@deepseek-ai/dsh-agent-loop')
const { LlmAdapter, LlmRuntime, createUserMessage } = requireDshModuleSync('@deepseek-ai/dsh-llm')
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
    if (typeof response.onEnter === 'function') {
      await response.onEnter(options)
    }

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
    if (typeof response.beforeFinish === 'function') {
      await response.beforeFinish(options)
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

  ctx.plugin(persistenceJsonl, { root: sessionsDir })
  if (PersistedSessionDataService) {
    ctx.plugin(PersistedSessionDataService)
  }
  ctx.plugin(SessionProjectionRegistry)
  ctx.plugin(SessionStore)
  ctx.plugin(TokenMeter)
  ctx.plugin(SystemPrompt, { personaPrefix: 'Test IDEA Agent.' })
  ctx.plugin(ToolRuntime)
  if (toolRegistryNative) {
    ctx.plugin(toolRegistryNative)
  }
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

  // Register DSH Desktop waterfall handlers BEFORE mounting `dsh-acp-idea`, matching
  // real Desktop boot order where `@deepseek-ai/dsh-api-remotes` loads before plugins and
  // long before IDEA TCP connections attach. `dsh-acp-idea` must prepend its handlers so
  // IDEA-owned turns prompt in IDEA while Desktop-owned turns still fall through via `next()`.
  const desktopApprovals = []
  ctx.on('approval/request', (request) => {
    desktopApprovals.push(request)
    return Promise.resolve('allowed-once')
  })
  const desktopQuestions = []
  ctx.on('user-questions/request', (request) => {
    desktopQuestions.push(request)
    return Promise.resolve({
      answers: request.questions.map((q) => ({ id: q.id, selected: [q.options[0].label] })),
    })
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
  const elicitationRequests = []
  let nextElicitationResponse = { action: 'decline' }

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
    .onRequest(acpSdk.methods.client.elicitation.create, async ({ params }) => {
      elicitationRequests.push(params)
      return nextElicitationResponse
    })
    .connect(clientStream)

  const rpc = clientConn.agent

  // 1. initialize
  const initRes = await rpc.request(acpSdk.methods.agent.initialize, {
    protocolVersion: acpSdk.PROTOCOL_VERSION,
    clientCapabilities: {
      fs: { readTextFile: true, writeTextFile: true },
      terminal: true,
      elicitation: { form: {} },
      session: { compaction: {} },
      plan: {},
    },
    clientInfo: { name: 'IntelliJ IDEA', version: '2026.3' },
  })
  assert.equal(initRes.agentCapabilities.loadSession, true, 'loadSession must be advertised')
  assert.equal(initRes.agentCapabilities.promptCapabilities.embeddedContext, true, 'embeddedContext must be advertised')
  assert.equal(initRes.agentCapabilities.mcpCapabilities.http, true, 'HTTP MCP must be advertised')
  if (typeof ctx.agents?.createFromData === 'function' && typeof ctx.get?.('sessionData')?.open === 'function') {
    assert.deepEqual(initRes.agentCapabilities.sessionCapabilities.fork, {}, 'session/fork must be advertised')
  }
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
  const newModeOption = newRes.configOptions.find((o) => o.id === 'mode')
  assert.ok(newModeOption, 'session/new advertises the ACP mode configOption')
  assert.equal(newModeOption.category, 'mode', 'mode configOption carries category: mode')
  assert.equal(newModeOption.type, 'select')
  assert.ok(
    newModeOption.options.some((o) => o.value === 'plan'),
    'mode configOption exposes the plan mode',
  )
  assert.equal(newModeOption.currentValue, 'code', 'initial mode is the default code mode')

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

  // Verify allow_always prevented second permission prompt, and Desktop UI was NOT prompted!
  assert.equal(permissionRequests.length, 1, 'second demo_edit reused allow_always session memory')
  assert.equal(permissionRequests[0].options.length, 4, 'approval exposed all 4 permission options')
  assert.equal(desktopApprovals.length, 0, 'IDEA-owned approval must prepend before Desktop UI handler')
  console.log('ok 4 - streaming, embeddedContext, Diff/Locations, Plan, and allow_always verified')

  // 4b. ACP `configOptions` mode selector drives permission modes (new IDEA toolbars)
  receivedUpdates.length = 0
  const setPlanConfigRes = await rpc.request(acpSdk.methods.agent.session.setConfigOption, {
    sessionId,
    configId: 'mode',
    value: 'plan',
  })
  assert.equal(
    setPlanConfigRes.configOptions.find((o) => o.id === 'mode').currentValue,
    'plan',
    'set_config_option(mode=plan) returns the refreshed mode option',
  )
  assert.ok(
    receivedUpdates.some(
      (u) => u.update.sessionUpdate === 'current_mode_update' && u.update.currentModeId === 'plan',
    ),
    'set_config_option(mode=plan) also pushes legacy current_mode_update',
  )
  assert.equal(
    receivedUpdates.filter((u) => u.update.sessionUpdate === 'config_option_update').length,
    0,
    'set_config_option result already carries configOptions, so no duplicate push',
  )

  receivedUpdates.length = 0
  const setCodeConfigRes = await rpc.request(acpSdk.methods.agent.session.setConfigOption, {
    sessionId,
    configId: 'mode',
    value: 'code',
  })
  assert.equal(setCodeConfigRes.configOptions.find((o) => o.id === 'mode').currentValue, 'code')
  assert.ok(
    receivedUpdates.some(
      (u) => u.update.sessionUpdate === 'current_mode_update' && u.update.currentModeId === 'code',
    ),
    'switching back to the normal mode pushes current_mode_update',
  )

  await assert.rejects(
    () =>
      rpc.request(acpSdk.methods.agent.session.setConfigOption, {
        sessionId,
        configId: 'mode',
        value: 'nonexistent-mode',
      }),
    /invalid params|unknown session mode/i,
    'unknown mode value is mapped to an invalidParams ACP error',
  )
  console.log('ok 4b - mode configOption, set_config_option switching, and invalid mode rejection verified')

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
  assert.equal(desktopQuestions.length, 0, 'IDEA-owned user-question must prepend before Desktop UI handler')
  assert.ok(
    receivedUpdates.some(
      (u) =>
        u.update.sessionUpdate === 'plan_update' &&
        u.update.plan?.type === 'markdown' &&
        u.update.plan?.content?.includes('# Implementation Plan'),
    ),
    'exit_plan_mode emits native ACP plan_update markdown document when client advertises plan capability',
  )
  assert.ok(
    receivedUpdates.some((u) => u.update.sessionUpdate === 'current_mode_update' && u.update.currentModeId !== 'plan'),
    'exiting plan mode automatically synced current_mode_update back out of plan',
  )
  assert.ok(
    receivedUpdates.some(
      (u) =>
        u.update.sessionUpdate === 'config_option_update' &&
        (u.update.configOptions ?? []).some((o) => o.id === 'mode' && o.currentValue !== 'plan'),
    ),
    'exiting plan mode also refreshes config_option_update so the IDEA mode selector follows',
  )
  console.log('ok 5 - Plan mode + exit_plan_mode review bridge verified')

  // 5b. Normal user questions use ACP elicitation/create (form mode) in a single batch
  permissionRequests.length = 0
  elicitationRequests.length = 0
  desktopQuestions.length = 0
  const askAgent = ctx.agents.get(sessionId)
  const askBatch = {
    agent: askAgent,
    wait: { callId: 'call_ask_batch_1' },
    questions: [
      {
        id: 'poster',
        header: '第3点「海报」',
        question: '导出PDF最上面的「海报」指哪个？',
        options: [
          { label: '标题区', description: '顶部标题和统计区间' },
          { label: '水印' },
        ],
      },
      {
        id: 'fields',
        header: '统计列',
        question: '需要显示哪些列？',
        multiSelect: true,
        options: [
          { label: '里程' },
          { label: '工时' },
        ],
      },
    ],
  }

  let acceptAnswer
  nextElicitationResponse = {
    action: 'accept',
    content: {
      poster: '标题区',
      poster__other: '写错了，是海拔',
      fields: ['里程', '工时'],
      fields__other: '海拔时长',
    },
  }
  adapter.responses = [
    {
      onEnter: async () => {
        acceptAnswer = await ctx.userQuestions.ask(askBatch)
      },
      blocks: [{ type: 'text', text: 'Got your elicitation answers.' }],
      finish: { kind: 'stop' },
    },
  ]
  await rpc.request(acpSdk.methods.agent.session.prompt, {
    sessionId,
    prompt: [{ type: 'text', text: 'Ask me with elicitation' }],
  })
  assert.equal(elicitationRequests.length, 1, 'entire batch sent in one elicitation/create request')
  assert.equal(elicitationRequests[0].mode, 'form')
  assert.equal(permissionRequests.length, 0, 'normal questions must NOT use session/request_permission')
  assert.equal(desktopQuestions.length, 0, 'elicitation-capable IDEA must handle question without Desktop fallback')
  assert.deepEqual(acceptAnswer, {
    answers: [
      { id: 'poster', selected: [], custom: '写错了，是海拔' },
      { id: 'fields', selected: ['里程', '工时'], custom: '海拔时长' },
    ],
  })

  // Decline skips the whole batch
  let declineAnswer
  nextElicitationResponse = { action: 'decline' }
  elicitationRequests.length = 0
  adapter.responses = [
    {
      onEnter: async () => {
        declineAnswer = await ctx.userQuestions.ask(askBatch)
      },
      blocks: [{ type: 'text', text: 'Skipped.' }],
      finish: { kind: 'stop' },
    },
  ]
  await rpc.request(acpSdk.methods.agent.session.prompt, {
    sessionId,
    prompt: [{ type: 'text', text: 'Ask me and decline' }],
  })
  assert.equal(elicitationRequests.length, 1)
  assert.deepEqual(declineAnswer, {
    answers: [
      { id: 'poster', selected: [] },
      { id: 'fields', selected: [] },
    ],
  })

  // Abort settles immediately even when the client leaves elicitation/create open (e.g. IDEA 2026.3.2 without $/cancel_request)
  let abortError
  nextElicitationResponse = new Promise(() => {})
  elicitationRequests.length = 0
  const abortStart = Date.now()
  adapter.responses = [
    {
      onEnter: async () => {
        const ac = new AbortController()
        const timer = setTimeout(() => ac.abort(new Error('question timeout')), 30)
        try {
          await ctx.userQuestions.ask({ ...askBatch, signal: ac.signal })
        } catch (err) {
          abortError = err
        } finally {
          clearTimeout(timer)
        }
      },
      blocks: [{ type: 'text', text: 'Continued after timeout.' }],
      finish: { kind: 'stop' },
    },
  ]
  await rpc.request(acpSdk.methods.agent.session.prompt, {
    sessionId,
    prompt: [{ type: 'text', text: 'Ask me and time out' }],
  })
  const abortElapsed = Date.now() - abortStart
  assert.ok(abortError, 'aborted elicitation must reject promptly')
  assert.ok(abortElapsed < 1000, `aborted elicitation took ${abortElapsed}ms (expected < 1000ms)`)
  console.log('ok 5b - ACP elicitation/create form batch (other override, multi-select, decline skip, abort) verified')

  // 5c. `/plan <message>` slash command starts a real turn that IDEA must own and stream completely
  receivedUpdates.length = 0
  permissionRequests.length = 0
  adapter.responses = [
    {
      blocks: [
        { type: 'reasoning', text: 'Planning via /plan command.', chunks: ['Planning via ', '/plan command.'] },
        { type: 'text', text: 'Drafting slash plan.', chunks: ['Drafting ', 'slash plan.'] },
        {
          type: 'tool-call',
          id: 'tc-slash-exit-plan',
          name: 'exit_plan_mode',
          arguments: JSON.stringify({ plan: '# Slash Plan\n\n1. Verify streaming' }),
        },
      ],
      finish: { kind: 'tool-calls' },
    },
    {
      blocks: [{ type: 'text', text: 'Slash plan approved.' }],
      finish: { kind: 'stop' },
    },
  ]
  const slashPlanRes = await rpc.request(acpSdk.methods.agent.session.prompt, {
    sessionId,
    prompt: [{ type: 'text', text: '/plan Draft a refactor plan via slash command' }],
  })
  assert.equal(slashPlanRes.stopReason, 'end_turn')
  const slashPlanText = receivedUpdates
    .filter((u) => u.update.sessionUpdate === 'agent_message_chunk')
    .map((u) => u.update.content?.text ?? '')
    .join('')
  assert.ok(slashPlanText.includes('Plan mode on.'), 'IDEA receives /plan command acknowledgement')
  assert.ok(slashPlanText.includes('Drafting slash plan.'), 'IDEA streams model output from turn started by /plan')
  assert.ok(slashPlanText.includes('Slash plan approved.'), 'IDEA streams final output after exit_plan_mode approval')
  assert.ok(
    receivedUpdates.some(
      (u) =>
        u.update.sessionUpdate === 'plan_update' &&
        u.update.plan?.type === 'markdown' &&
        u.update.plan?.content?.includes('# Slash Plan'),
    ),
    'IDEA receives plan_update markdown document from /plan <message> turn',
  )
  assert.equal(permissionRequests.length, 1, 'exit_plan_mode approval routed to IDEA for /plan <message> turn')
  console.log('ok 5c - /plan <message> slash-command turn ownership & streaming verified')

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

  // 9. Turn isolation + approval routing + Strategy A fail-fast while DSH Desktop runs a turn
  const liveAgent = ctx.agents.get(sessionId)
  assert.ok(liveAgent, 'session is active in ctx.agents after session/load')

  receivedUpdates.length = 0
  permissionRequests.length = 0
  desktopApprovals.length = 0

  const desktopEntered = Promise.withResolvers()
  const releaseDesktopTurn = Promise.withResolvers()
  adapter.responses = [
    {
      onEnter: async () => {
        desktopEntered.resolve()
        await releaseDesktopTurn.promise
      },
      blocks: [
        { type: 'reasoning', text: 'Desktop private reasoning', chunks: ['Desktop private ', 'reasoning'] },
        { type: 'text', text: 'Desktop editing file', chunks: ['Desktop ', 'editing file'] },
        {
          type: 'tool-call',
          id: 'tc-desktop-edit',
          name: 'demo_edit',
          arguments: JSON.stringify({ file_path: 'src/Main.java', old_string: 'v3', new_string: 'v4' }),
        },
      ],
      finish: { kind: 'tool-calls' },
    },
    {
      blocks: [{ type: 'text', text: 'Desktop turn complete.' }],
      finish: { kind: 'stop' },
    },
  ]

  // Simulate DSH Desktop continuing the shared live session
  liveAgent.followup(
    createUserMessage({
      content: [{ type: 'text', text: 'Desktop turn 2: bump to v4' }],
      source: { kind: 'user' },
    }),
  )
  await desktopEntered.promise

  // Strategy A: IDEA prompt while DSH Desktop is running must fail fast with a clear message
  await assert.rejects(
    () =>
      rpc.request(acpSdk.methods.agent.session.prompt, {
        sessionId,
        prompt: [{ type: 'text', text: 'Concurrent prompt from IDEA' }],
      }),
    /currently running in DSH Desktop/,
    'IDEA prompt while DSH Desktop is running must fail fast',
  )

  // Stray IDEA cancel while DSH Desktop owns the active turn must NOT cancel Desktop's turn
  await rpc.notify(acpSdk.methods.agent.session.cancel, { sessionId })
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(liveAgent.status, 'running', 'IDEA cancel must not abort an external DSH Desktop turn')

  releaseDesktopTurn.resolve()
  await liveAgent.whenIdle()
  await new Promise((r) => setTimeout(r, 50))

  // Zero content/tool leaks to IDEA during Desktop's turn, and approval went to Desktop (not IDEA!)
  const leakedUpdates = receivedUpdates.filter((u) =>
    ['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update', 'plan'].includes(
      u.update.sessionUpdate,
    ),
  )
  assert.equal(leakedUpdates.length, 0, 'DSH Desktop turn output/tools must not leak into IDEA')
  assert.equal(permissionRequests.length, 0, 'DSH Desktop approval must not be hijacked by IDEA')
  assert.equal(desktopApprovals.length, 1, 'DSH Desktop fallback approval handler received its own approval')
  console.log('ok 7 - turn isolation, Desktop approval routing, Strategy A busy fail-fast, and cancel isolation verified')

  // 10. Continuing in IDEA after DSH Desktop finished (without reloading) emits synced-context notice once
  receivedUpdates.length = 0
  adapter.requests.length = 0
  adapter.responses = [
    {
      blocks: [{ type: 'text', text: 'Continuing smoothly in IDEA.', chunks: ['Continuing ', 'smoothly in IDEA.'] }],
      finish: { kind: 'stop' },
    },
  ]
  const afterDesktopRes = await rpc.request(acpSdk.methods.agent.session.prompt, {
    sessionId,
    prompt: [{ type: 'text', text: 'IDEA turn 3 after Desktop' }],
  })
  assert.equal(afterDesktopRes.stopReason, 'end_turn')
  const sawDesktopContext = adapter.requests[0].messages.some(
    (m) => m.role === 'user' && (m.content ?? []).some((b) => b.text?.includes('Desktop turn 2: bump to v4')),
  )
  assert.ok(sawDesktopContext, 'IDEA turn 3 sees DSH Desktop turn 2 in model context')
  const afterDesktopText = receivedUpdates
    .filter((u) => u.update.sessionUpdate === 'agent_message_chunk')
    .map((u) => u.update.content.text)
    .join('')
  assert.ok(
    afterDesktopText.includes('Synced context: 1 turn completed in DSH Desktop'),
    'IDEA receives concise synced-context notice before reply',
  )
  assert.ok(afterDesktopText.includes('Continuing smoothly in IDEA.'))

  // Next consecutive IDEA turn must NOT repeat the synced-context notice
  receivedUpdates.length = 0
  adapter.responses = [{ blocks: [{ type: 'text', text: 'Steady IDEA turn.' }], finish: { kind: 'stop' } }]
  await rpc.request(acpSdk.methods.agent.session.prompt, {
    sessionId,
    prompt: [{ type: 'text', text: 'IDEA turn 4' }],
  })
  const steadyText = receivedUpdates
    .filter((u) => u.update.sessionUpdate === 'agent_message_chunk')
    .map((u) => u.update.content.text)
    .join('')
  assert.ok(!steadyText.includes('Synced context:'), 'synced-context notice must not repeat without new external turns')
  console.log('ok 8 - cross-end context continuity and one-shot synced-context notice verified')

  // 11. IDEA turn running while DSH Desktop queues next turn: IDEA settles without hanging on Desktop's turn
  receivedUpdates.length = 0
  const desktopQueuedEntered = Promise.withResolvers()
  const releaseQueuedDesktop = Promise.withResolvers()
  adapter.responses = [
    {
      beforeFinish: async () => {
        // Queue a Desktop follow-up turn while IDEA's turn is still running
        liveAgent.followup(
          createUserMessage({
            content: [{ type: 'text', text: 'Desktop queued turn while IDEA ran' }],
            source: { kind: 'user' },
          }),
        )
      },
      blocks: [{ type: 'text', text: 'IDEA turn finished cleanly.' }],
      finish: { kind: 'stop' },
    },
    {
      onEnter: async () => {
        desktopQueuedEntered.resolve()
        await releaseQueuedDesktop.promise
      },
      blocks: [{ type: 'text', text: 'Desktop queued reply must stay in Desktop.' }],
      finish: { kind: 'stop' },
    },
  ]

  const ideaTurnPromise = rpc.request(acpSdk.methods.agent.session.prompt, {
    sessionId,
    prompt: [{ type: 'text', text: 'IDEA turn before Desktop queue' }],
  })
  await desktopQueuedEntered.promise
  // IDEA's prompt MUST settle BEFORE `releaseQueuedDesktop` is resolved!
  const ideaTurnRes = await ideaTurnPromise
  assert.equal(ideaTurnRes.stopReason, 'end_turn', 'IDEA turn settled without blocking on queued Desktop turn')

  releaseQueuedDesktop.resolve()
  await liveAgent.whenIdle()
  await new Promise((r) => setTimeout(r, 50))
  const ideaTurnText = receivedUpdates
    .filter((u) => u.update.sessionUpdate === 'agent_message_chunk')
    .map((u) => u.update.content.text)
    .join('')
  assert.ok(ideaTurnText.includes('IDEA turn finished cleanly.'))
  assert.ok(
    !ideaTurnText.includes('Desktop queued reply must stay in Desktop.'),
    'queued Desktop turn output must not leak into IDEA',
  )
  console.log('ok 9 - IDEA turn settles cleanly when DSH Desktop queues a follow-up turn')

  // 12. Cross-end handoff: IDEA closes -> DSH Desktop resumes & runs -> IDEA session/load attaches cleanly
  await rpc.request(acpSdk.methods.agent.session.close, { sessionId })
  assert.equal(ctx.agents.get(sessionId), undefined, 'idle IDEA-owned session disposed on close')

  const desktopHandle = await ctx.agents.resume({
    resumeSessionId: sessionId,
    agentOptions: { provider: 'scripted', model: 'model-fast' },
  })
  adapter.responses = [{ blocks: [{ type: 'text', text: 'Desktop-owned reply.' }], finish: { kind: 'stop' } }]
  desktopHandle.agent.followup(
    createUserMessage({
      content: [{ type: 'text', text: 'Desktop-owned turn after IDEA closed' }],
      source: { kind: 'user' },
    }),
  )
  await desktopHandle.agent.whenIdle()

  // Now IDEA loads the session that is ALREADY active in DSH Desktop!
  receivedUpdates.length = 0
  const attachLoadRes = await rpc.request(acpSdk.methods.agent.session.load, {
    sessionId,
    cwd: workspaceDir,
    mcpServers: [],
  })
  assert.ok(attachLoadRes.configOptions.length >= 1, 'session/load attached to live Desktop session')
  const replayedText = receivedUpdates
    .filter((u) => u.update.sessionUpdate === 'user_message_chunk' || u.update.sessionUpdate === 'agent_message_chunk')
    .map((u) => u.update.content?.text ?? '')
    .join('\n')
  assert.ok(replayedText.includes('Desktop-owned turn after IDEA closed'), 'attached load replayed Desktop user prompt')
  assert.ok(replayedText.includes('Desktop-owned reply.'), 'attached load replayed Desktop assistant reply')

  // IDEA can continue chatting on the attached session
  receivedUpdates.length = 0
  adapter.responses = [{ blocks: [{ type: 'text', text: 'Attached IDEA reply!' }], finish: { kind: 'stop' } }]
  const attachedPromptRes = await rpc.request(acpSdk.methods.agent.session.prompt, {
    sessionId,
    prompt: [{ type: 'text', text: 'Continue after attaching in IDEA' }],
  })
  assert.equal(attachedPromptRes.stopReason, 'end_turn')
  const attachedReplyText = receivedUpdates
    .filter((u) => u.update.sessionUpdate === 'agent_message_chunk')
    .map((u) => u.update.content.text)
    .join('')
  assert.equal(attachedReplyText, 'Attached IDEA reply!')

  // Closing the attached IDEA tab must detach WITHOUT disposing Desktop's live Agent!
  await rpc.request(acpSdk.methods.agent.session.close, { sessionId })
  assert.equal(
    ctx.agents.get(sessionId),
    desktopHandle.agent,
    'closing attached IDEA view must not dispose live DSH Desktop Agent',
  )
  await desktopHandle.dispose()

  // Also verify closing an IDEA-created session while DSH Desktop is mid-turn detaches without aborting Desktop
  const s2Res = await rpc.request(acpSdk.methods.agent.session.new, { cwd: workspaceDir, mcpServers: [] })
  const s2Id = s2Res.sessionId
  adapter.responses = [{ blocks: [{ type: 'text', text: 's2 turn 1' }], finish: { kind: 'stop' } }]
  await rpc.request(acpSdk.methods.agent.session.prompt, {
    sessionId: s2Id,
    prompt: [{ type: 'text', text: 'start s2' }],
  })
  const s2Agent = ctx.agents.get(s2Id)
  const s2DesktopEntered = Promise.withResolvers()
  const s2DesktopRelease = Promise.withResolvers()
  adapter.responses = [
    {
      onEnter: async () => {
        s2DesktopEntered.resolve()
        await s2DesktopRelease.promise
      },
      blocks: [{ type: 'text', text: 's2 desktop turn survived IDEA close' }],
      finish: { kind: 'stop' },
    },
  ]
  s2Agent.followup(
    createUserMessage({
      content: [{ type: 'text', text: 's2 desktop turn' }],
      source: { kind: 'user' },
    }),
  )
  await s2DesktopEntered.promise
  await rpc.request(acpSdk.methods.agent.session.close, { sessionId: s2Id })
  assert.equal(ctx.agents.get(s2Id), s2Agent, 'closing IDEA tab during active Desktop turn detaches without disposing')
  assert.equal(s2Agent.status, 'running', 'Desktop turn remains running after IDEA tab closes')
  s2DesktopRelease.resolve()
  await s2Agent.whenIdle()
  const s2Events = s2Agent.session.snapshotEvents(0, s2Agent.session.seq)
  assert.ok(
    s2Events.some(
      (ev) =>
        ev.type === 'assistant/message' &&
        (ev.data?.message?.content ?? []).some((b) => b.text?.includes('s2 desktop turn survived IDEA close')),
    ),
    'Desktop turn completed cleanly after IDEA detached',
  )
  console.log('ok 10 - cross-end live Desktop attach, non-destructive detach, and mid-turn close protection verified')

  // 11. Legacy ACP client WITHOUT `elicitation.form` -> hint in IDEA + fall through to DSH Desktop UI
  const legacyC2s = new TransformStream()
  const legacyS2c = new TransformStream()
  const legacyAgentStream = acpSdk.ndJsonStream(legacyS2c.writable, legacyC2s.readable)
  const legacyClientStream = acpSdk.ndJsonStream(legacyC2s.writable, legacyS2c.readable)

  const legacyDispose = ctx.plugin(
    { name: `${acpIdeaPlugin.name}-legacy`, inject: acpIdeaPlugin.inject, apply: acpIdeaPlugin.apply },
    { provider: 'scripted', model: 'model-fast', stream: legacyAgentStream },
  )
  await new Promise((r) => setTimeout(r, 100))

  const legacyUpdates = []
  const legacyPermissions = []
  const legacyClient = acpSdk
    .client({ name: 'legacy-idea-test-client' })
    .onNotification(acpSdk.methods.client.session.update, ({ params }) => {
      legacyUpdates.push(params)
    })
    .onRequest(acpSdk.methods.client.session.requestPermission, async ({ params }) => {
      legacyPermissions.push(params)
      return { outcome: { outcome: 'cancelled' } }
    })
    .connect(legacyClientStream)
  const legacyRpc = legacyClient.agent

  await legacyRpc.request(acpSdk.methods.agent.initialize, {
    protocolVersion: acpSdk.PROTOCOL_VERSION,
    clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
    clientInfo: { name: 'Legacy IDEA', version: '2025.2' },
  })
  const legacyNew = await legacyRpc.request(acpSdk.methods.agent.session.new, {
    cwd: workspaceDir,
    mcpServers: [],
  })
  const legacySessionId = legacyNew.sessionId
  const legacyAgent = ctx.agents.get(legacySessionId)

  desktopQuestions.length = 0
  let legacyFallbackAnswer
  adapter.responses = [
    {
      onEnter: async () => {
        legacyFallbackAnswer = await ctx.userQuestions.ask({
          agent: legacyAgent,
          questions: [
            {
              id: 'layout',
              header: 'Layout',
              question: 'Which layout?',
              options: [{ label: 'Compact' }, { label: 'Spacious' }],
            },
          ],
        })
      },
      blocks: [{ type: 'text', text: 'Answered on Desktop.' }],
      finish: { kind: 'stop' },
    },
  ]
  await legacyRpc.request(acpSdk.methods.agent.session.prompt, {
    sessionId: legacySessionId,
    prompt: [{ type: 'text', text: 'Ask via legacy client' }],
  })
  assert.equal(legacyPermissions.length, 0, 'legacy client must NOT hijack normal question into request_permission')
  assert.equal(desktopQuestions.length, 1, 'legacy client must fall through to DSH Desktop user-questions handler')
  assert.deepEqual(legacyFallbackAnswer, { answers: [{ id: 'layout', selected: ['Compact'] }] })
  const legacyHintText = legacyUpdates
    .filter((u) => u.update.sessionUpdate === 'agent_message_chunk')
    .map((u) => u.update.content?.text ?? '')
    .join('')
  assert.match(legacyHintText, /DSH\) Desktop/, 'legacy IDEA receives a hint directing the user to DSH Desktop')

  // Verify legacy client without `clientCapabilities.session.compaction` does NOT receive `compaction_update`
  legacyUpdates.length = 0
  legacyAgent.session.append('compaction/start', { compactionId: 'cmp-legacy-1', turn: null })
  legacyAgent.session.append('compaction/summary', {
    compactionId: 'cmp-legacy-1',
    summary: [{ type: 'text', text: 'Should be gated out.' }],
  })
  legacyAgent.session.append('compaction/end', { compactionId: 'cmp-legacy-1', turn: null })
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(
    legacyUpdates.some((u) => u.update.sessionUpdate === 'compaction_update'),
    false,
    'compaction_update must NOT be sent when client omitted session.compaction capability',
  )

  await legacyRpc.request(acpSdk.methods.agent.session.close, { sessionId: legacySessionId })
  await legacyDispose?.dispose?.()
  console.log('ok 11 - legacy client without elicitation.form hints IDEA and falls through to DSH Desktop verified')

  // 12. Live compaction_update forwarding (capability-gated) + session/fork
  const modernSessionRes = await rpc.request(acpSdk.methods.agent.session.new, {
    cwd: workspaceDir,
    mcpServers: [],
  })
  const modernSessionId = modernSessionRes.sessionId
  adapter.responses = [{ blocks: [{ type: 'text', text: 'Parent turn before fork.' }], finish: { kind: 'stop' } }]
  await rpc.request(acpSdk.methods.agent.session.prompt, {
    sessionId: modernSessionId,
    prompt: [{ type: 'text', text: 'Remember marker: FORK_SOURCE_42' }],
  })

  receivedUpdates.length = 0
  const modernAgent = ctx.agents.get(modernSessionId)
  modernAgent.session.append('compaction/start', { compactionId: 'cmp-modern-1', turn: null })
  modernAgent.session.append('compaction/summary', {
    compactionId: 'cmp-modern-1',
    summary: [{ type: 'text', text: 'Condensed prior turns.' }],
  })
  modernAgent.session.append('compaction/end', { compactionId: 'cmp-modern-1', turn: null })
  await new Promise((r) => setTimeout(r, 40))
  const compactionUpdates = receivedUpdates
    .filter((u) => u.sessionId === modernSessionId && u.update.sessionUpdate === 'compaction_update')
    .map((u) => u.update)
  assert.equal(compactionUpdates.length, 2, 'emits in_progress and completed compaction_update')
  assert.equal(compactionUpdates[0].status, 'in_progress')
  assert.equal(compactionUpdates[1].status, 'completed')
  assert.deepEqual(compactionUpdates[1].summary, [{ type: 'text', text: 'Condensed prior turns.' }])

  if (initRes.agentCapabilities.sessionCapabilities.fork) {
    const forkRes = await rpc.request(acpSdk.methods.agent.session.fork, {
      sessionId: modernSessionId,
      cwd: workspaceDir,
      mcpServers: [],
    })
    assert.ok(forkRes.sessionId && forkRes.sessionId !== modernSessionId, 'session/fork returned a new sessionId')
    assert.ok(Array.isArray(forkRes.configOptions) && forkRes.configOptions.length >= 1)

    adapter.requests.length = 0
    adapter.responses = [{ blocks: [{ type: 'text', text: 'Fork reply!' }], finish: { kind: 'stop' } }]
    const forkPromptRes = await rpc.request(acpSdk.methods.agent.session.prompt, {
      sessionId: forkRes.sessionId,
      prompt: [{ type: 'text', text: 'Follow up in fork' }],
    })
    assert.equal(forkPromptRes.stopReason, 'end_turn')
    const sawParentContext = adapter.requests[0].messages.some(
      (m) => m.role === 'user' && (m.content ?? []).some((b) => b.text?.includes('FORK_SOURCE_42')),
    )
    assert.ok(sawParentContext, 'forked session inherits parent conversation context')
    await rpc.request(acpSdk.methods.agent.session.close, { sessionId: forkRes.sessionId })
  }
  await rpc.request(acpSdk.methods.agent.session.close, { sessionId: modernSessionId })
  console.log('ok 12 - compaction_update capability gating and session/fork verified')

  console.log('\nALL LIVE DSH-ACP-IDEA INTEGRATION CHECKS PASSED!')
  process.exit(0)
} finally {
  rmSync(tempRoot, { recursive: true, force: true })
}
