/**
 * Fast unit tests for `dsh-acp-idea` pure bridge modules:
 * - codec (stop reasons, cursors, workspace validation)
 * - content (embeddedContext resource/resource_link/image admission, slash-command extraction)
 * - presentation (ToolCallView / ToolResultView -> ACP kind, title, absolute locations, diffs, MCP fallback)
 * - plan (todo/write -> ACP plan)
 * - modes (planMode + permissionPresets -> SessionModeState & setMode)
 * - permissions (allow_once/allow_always/reject_once/reject_always memory + plan-review question bridge)
 * - commands (available_commands_update + direct execution)
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'
import {
  AGENT_AUTH_METHOD_ID,
  TERMINAL_AUTH_METHOD_ID,
  buildAuthMethods,
  checkAuthStatus,
  clientSupportsTerminalAuth,
  hasCredentialRefInFile,
  hasDeepSeekAccountRecordInFile,
  openBrowserUrl,
  resolvePreferredDeepSeekRoute,
  runInteractiveAuth,
  saveCredentialRefToFile,
  shouldHideUnconfiguredDeepSeekApi,
  signInWithDeepSeekAccount,
} from '../lib/auth.js'
import {
  clearShutdownFile,
  readEndpointFile,
  readShutdownFile,
  startDesktopAcpBridge,
  writeShutdownFile,
} from '../lib/desktop-bridge.js'
import {
  HOST_TOOL_IDS_FOR_PRESETS,
  MIN_NODE_MAJOR,
  buildPresetOverlayYaml,
  detectDesktopUpdateInProgress,
  evaluateStandaloneFallbackPolicy,
  findDshWebAppPresetPatches,
  parseInstallerVersion,
  parseNodeMajor,
  readDesktopDefaultModel,
  resolveCoInstalledDshPackageJson,
  resolvePresetsEnvOptions,
  shouldApplyPresetOverlay,
  readInstalledDesktopVersion,
  requireDshModuleSync,
  resolveNodeBinary,
  selectStandaloneRuntime,
} from '../lib/dsh-runtime.js'
import { IdeaAcpSession } from '../lib/session.js'
import {
  decodeSessionListCursor,
  encodeSessionListCursor,
  isAfterSessionListCursor,
  turnEndToStopReason,
} from '../lib/codec.js'
import {
  buildAvailableCommandsUpdate,
  listUserInvocableSkills,
  resolveAvailableCommandsUpdate,
  tryExecutePresetCommand,
  tryExecuteSlashCommand,
  tryExecuteTeamCommand,
} from '../lib/commands.js'
import {
  AcpContentError,
  admitAcpPrompt,
  extractPlainSlashCommandLine,
  formatEmbeddedTextResource,
  formatResourceLink,
  supportsAcpImagePrompts,
} from '../lib/content.js'
import { AcpModelControl, encodeModelValue } from '../lib/model-control.js'
import {
  FILE_IO_DSH_TOOLS,
  SEARCH_DSH_TOOLS,
  buildIdeaMcpPromptHint,
  computeDshDenyList,
  disposeIdeaSessionTools,
  inspectIdeaMcpTools,
  normalizeExtraDenyTools,
  normalizeMaskDshTools,
  reconcileIdeaSessionTools,
} from '../lib/idea-tools.js'
import { createLocalImageLinkRewriter, rewriteLocalImageLinks } from '../lib/local-image-links.js'
import { IDEA_MCP_PROMPT_HINT, mountAcpMcpServers } from '../lib/mcp.js'
import { AcpModeControl, AcpModeError, MODE_CONFIG_ID, PLAN_MODE_ID } from '../lib/modes.js'
import {
  SessionPermissionMemory,
  buildApprovalPermissionRequest,
  buildQuestionPermissionRequest,
  canBridgeUserQuestion,
} from '../lib/permissions.js'
import { todosToAcpPlan } from '../lib/plan.js'
import { buildReplayUpdates } from '../lib/replay.js'
import { AcpPresetControl, AcpPresetError, PRESET_CONFIG_ID } from '../lib/presets.js'
import { AcpTeamControl, AcpTeamError, TEAM_CONFIG_ID } from '../lib/team.js'
import {
  buildToolCallUpdate,
  buildToolResultUpdate,
  inferToolKind,
  normalizeDiffs,
  normalizeLocations,
} from '../lib/presentation.js'

describe('codec', () => {
  it('maps DSH turn end reasons to ACP stopReason', () => {
    assert.equal(turnEndToStopReason({ kind: 'completed' }), 'end_turn')
    assert.equal(turnEndToStopReason({ kind: 'max-tokens' }), 'max_tokens')
    assert.equal(turnEndToStopReason({ kind: 'interrupted' }), 'cancelled')
    assert.equal(turnEndToStopReason({ kind: 'error' }), 'end_turn')
  })

  it('round-trips session/list cursors and enforces ordering', () => {
    const a = { updatedAtMs: 2000, sessionId: 'sess-a' }
    const b = { updatedAtMs: 1000, sessionId: 'sess-b' }
    const cursor = encodeSessionListCursor(a)
    assert.deepEqual(decodeSessionListCursor(cursor), a)
    assert.equal(isAfterSessionListCursor(b, a), true)
    assert.equal(isAfterSessionListCursor(a, a), false)
    assert.throws(() => decodeSessionListCursor('not-valid-base64!!!'))
  })
})

describe('content admission (embeddedContext & slash commands)', () => {
  it('admits IDEA embedded text resource, resource_link, and text in order', async () => {
    const fakeCtx = { get: () => undefined }
    const prompt = [
      { type: 'text', text: 'Explain this method:' },
      {
        type: 'resource',
        resource: {
          uri: 'file:///project/src/Main.java#L10-L20',
          mimeType: 'text/x-java-source',
          text: 'public void run() {}',
        },
      },
      {
        type: 'resource_link',
        name: 'Main.java',
        uri: 'file:///project/src/Main.java',
        mimeType: 'text/x-java-source',
      },
    ]

    const admitted = await admitAcpPrompt(fakeCtx, undefined, prompt, false, new AbortController().signal)
    assert.equal(admitted.length, 1)
    assert.equal(admitted[0].type, 'text')
    assert.ok(admitted[0].text.includes('Explain this method:'))
    assert.ok(admitted[0].text.includes('<embedded_resource uri="file:///project/src/Main.java#L10-L20"'))
    assert.ok(admitted[0].text.includes('public void run() {}'))
    assert.ok(admitted[0].text.includes('[resource_link name="Main.java"'))
  })

  it('rejects empty prompt and audio blocks cleanly', async () => {
    const fakeCtx = { get: () => undefined }
    await assert.rejects(
      () => admitAcpPrompt(fakeCtx, undefined, [{ type: 'text', text: '   ' }], false, new AbortController().signal),
      (err) => err instanceof AcpContentError && err.kind === 'invalid',
    )
    await assert.rejects(
      () => admitAcpPrompt(fakeCtx, undefined, [{ type: 'audio', data: '', mimeType: 'audio/wav' }], false, new AbortController().signal),
      (err) => err instanceof AcpContentError && err.kind === 'invalid',
    )
  })

  it('extracts plain single-line slash commands only', () => {
    assert.equal(extractPlainSlashCommandLine([{ type: 'text', text: ' /compact ' }]), '/compact')
    assert.equal(extractPlainSlashCommandLine([{ type: 'text', text: '/plan off' }]), '/plan off')
    assert.equal(extractPlainSlashCommandLine([{ type: 'text', text: 'hello' }]), undefined)
    assert.equal(extractPlainSlashCommandLine([{ type: 'text', text: '/plan\nsecond line' }]), undefined)
    assert.equal(
      extractPlainSlashCommandLine([
        { type: 'text', text: '/compact' },
        { type: 'resource_link', name: 'a', uri: 'file:///a' },
      ]),
      undefined,
    )
  })

  it('formats embedded text and resource link cleanly', () => {
    assert.match(formatEmbeddedTextResource({ uri: 'file:///a.ts', text: 'const x = 1' }), /<embedded_resource/)
    assert.match(formatResourceLink({ name: 'a.ts', uri: 'file:///a.ts', title: 'A' }), /title="A"/)
  })
})

describe('presentation (native IDEA Diff & Locations)', () => {
  const cwd = resolve('/workspace/demo')

  it('maps DSH DiffCallView and DiffResultView into ACP diff content and absolute locations', async () => {
    const fakeEditTool = {
      presentCall(args) {
        return {
          card: 'diff',
          title: `Edit ${args.file_path}`,
          diffs: [{ path: args.file_path, oldText: args.old_string, newText: args.new_string }],
          locations: [{ path: args.file_path, line: 12 }],
        }
      },
      presentResult(args, result) {
        return {
          card: 'diff',
          title: `Edited ${args.file_path}`,
          diffs: [{ path: args.file_path, oldText: result.meta.before, newText: result.meta.after }],
        }
      },
    }
    const fakeCtx = {
      get: (key) => (key === 'tools' ? { get: (n) => (n === 'edit' ? fakeEditTool : undefined) } : undefined),
    }

    const { update: callUpdate, record } = await buildToolCallUpdate(fakeCtx, {}, cwd, {
      data: {
        callId: 'c1',
        name: 'edit',
        arguments: JSON.stringify({ file_path: 'src/App.java', old_string: 'v1', new_string: 'v2' }),
      },
    })

    assert.equal(callUpdate.sessionUpdate, 'tool_call')
    assert.equal(callUpdate.kind, 'edit')
    assert.equal(callUpdate.title, 'Edit src/App.java')
    assert.deepEqual(callUpdate.locations, [{ path: resolve(cwd, 'src/App.java'), line: 12 }])
    assert.deepEqual(callUpdate.content, [
      { type: 'diff', path: resolve(cwd, 'src/App.java'), oldText: 'v1', newText: 'v2' },
    ])

    const resultUpdate = await buildToolResultUpdate(fakeCtx, {}, cwd, record, {
      data: {
        message: { toolCallId: 'c1', content: [{ type: 'text', text: 'ok' }], isError: false },
        meta: { before: 'int x = 1;', after: 'int x = 2;' },
      },
    })

    assert.equal(resultUpdate.sessionUpdate, 'tool_call_update')
    assert.equal(resultUpdate.status, 'completed')
    assert.equal(resultUpdate.title, 'Edited src/App.java')
    assert.deepEqual(resultUpdate.content, [
      { type: 'diff', path: resolve(cwd, 'src/App.java'), oldText: 'int x = 1;', newText: 'int x = 2;' },
    ])
    assert.deepEqual(resultUpdate.locations, [{ path: resolve(cwd, 'src/App.java') }])
  })

  it('infers sensible kind, title, and locations for IntelliJ MCP tools without presentCall', async () => {
    const fakeCtx = { get: () => undefined }
    const { update } = await buildToolCallUpdate(fakeCtx, {}, cwd, {
      data: {
        callId: 'c2',
        name: 'mcp__intellij__get_file_problems',
        arguments: JSON.stringify({ filePath: 'src/Service.kt', line: 42 }),
      },
    })
    assert.equal(update.kind, 'read')
    assert.equal(update.title, 'intellij: get_file_problems src/Service.kt')
    assert.deepEqual(update.locations, [{ path: resolve(cwd, 'src/Service.kt'), line: 42 }])
    assert.equal(inferToolKind('exit_plan_mode'), 'switch_mode')
    assert.equal(inferToolKind('pwsh'), 'execute')
    assert.equal(normalizeLocations([], cwd), undefined)
    assert.equal(normalizeDiffs([], cwd).length, 0)
  })
})

describe('plan (todo/write -> ACP plan)', () => {
  it('maps todo items to ACP plan entries with priority and status', () => {
    const plan = todosToAcpPlan([
      { content: 'Inspect codebase', status: 'completed' },
      { content: 'Implement ACP bridge', status: 'in_progress' },
      { content: 'Run tests', status: 'pending' },
    ])
    assert.equal(plan.sessionUpdate, 'plan')
    assert.deepEqual(plan.entries, [
      { content: 'Inspect codebase', priority: 'medium', status: 'completed' },
      { content: 'Implement ACP bridge', priority: 'high', status: 'in_progress' },
      { content: 'Run tests', priority: 'medium', status: 'pending' },
    ])
  })
})

describe('modes (planMode + permissionPresets)', () => {
  const makePresetService = (options) => {
    let current = options[0]
    return {
      catalog: () => ({ options: options.map((value) => ({ value, name: value })) }),
      current: () => current,
      set: (_session, preset) => {
        current = preset
      },
    }
  }

  it('exposes friendly modes and switches cleanly between Code and Plan', () => {
    let planActive = false
    let currentPreset = 'workspace-write'
    const fakeCtx = {
      get: (k) => {
        if (k === 'planMode') {
          return {
            get: () => ({ active: planActive }),
            set: (_agent, active) => {
              planActive = active
              return 'committed'
            },
          }
        }
        if (k === 'permissionPresets') {
          return {
            catalog: () => ({
              options: [
                { value: 'workspace-write', name: 'workspace-write' },
                { value: 'read-only', name: 'read-only' },
                { value: 'danger-full-access', name: 'danger-full-access' },
              ],
            }),
            current: () => currentPreset,
            set: (_session, preset) => {
              currentPreset = preset
            },
          }
        }
        return undefined
      },
    }

    const ctrl = new AcpModeControl(fakeCtx, { session: {} })
    const initial = ctrl.state()
    assert.equal(initial.currentModeId, 'workspace-write')
    assert.deepEqual(
      initial.availableModes.map((m) => m.id),
      ['workspace-write', 'plan', 'read-only', 'danger-full-access'],
    )
    assert.equal(initial.availableModes[0].name, 'Code')

    assert.equal(ctrl.setMode(PLAN_MODE_ID), PLAN_MODE_ID)
    assert.equal(planActive, true)
    assert.equal(ctrl.state().currentModeId, PLAN_MODE_ID)

    assert.equal(ctrl.setMode('danger-full-access'), 'danger-full-access')
    assert.equal(planActive, false)
    assert.equal(currentPreset, 'danger-full-access')

    assert.throws(() => ctrl.setMode('nonexistent'), AcpModeError)
  })

  it('builds a standard ACP mode configOption (category: mode)', () => {
    let planActive = false
    const fakeCtx = {
      get: (k) => {
        if (k === 'planMode') {
          return { get: () => ({ active: planActive }), set: () => {} }
        }
        if (k === 'permissionPresets') {
          return {
            catalog: () => ({
              options: [
                { value: 'workspace-write', name: 'workspace-write' },
                { value: 'read-only', name: 'read-only' },
              ],
            }),
            current: () => 'workspace-write',
            set: () => {},
          }
        }
        return undefined
      },
    }
    const ctrl = new AcpModeControl(fakeCtx, { session: {} })
    const option = ctrl.configOption()

    assert.equal(option.id, MODE_CONFIG_ID)
    assert.equal(option.id, 'mode')
    assert.equal(option.category, 'mode')
    assert.equal(option.type, 'select')
    assert.equal(option.currentValue, 'workspace-write')
    assert.deepEqual(
      option.options.map((o) => o.value),
      ['workspace-write', 'plan', 'read-only'],
    )
    assert.equal(option.options[0].name, 'Code')
    assert.ok(option.options[1].description)

    planActive = true
    assert.equal(ctrl.configOption().currentValue, PLAN_MODE_ID)

    // No mode service at all -> no option advertised.
    assert.equal(new AcpModeControl({ get: () => undefined }, { session: {} }).configOption(), undefined)
  })

  it('resolves preset-scoped planMode ahead of the disabled root service', () => {
    const scopedPlan = { get: () => ({ active: false }), set: () => {} }
    const rootPlan = { get: () => ({ active: false }), set: () => {} }
    const agent = { session: {} }
    const fakeCtx = {
      get: (k) => {
        if (k === 'agentPresets') {
          return {
            serviceFor: (target, service) =>
              target === agent && service === 'planMode' ? scopedPlan : undefined,
          }
        }
        if (k === 'planMode') return rootPlan
        return undefined
      },
    }
    const ctrl = new AcpModeControl(fakeCtx, agent)
    assert.equal(ctrl.planMode, scopedPlan)
    assert.ok(ctrl.state().availableModes.some((m) => m.id === PLAN_MODE_ID))
  })

  it('switches presets via permissionPresets.apply + approval.setPolicy, falling back to set', () => {
    const calls = { apply: [], set: [], setPolicy: [] }
    const agent = { session: { id: 'sess-apply' }, ctx: { get: () => undefined } }
    let currentPreset = 'workspace-write'
    const permissionPresets = {
      catalog: () => ({
        options: [{ value: 'workspace-write', name: 'workspace-write' }, { value: 'danger-full-access', name: 'danger-full-access' }],
      }),
      current: () => currentPreset,
      apply: (session, name, setApproval) => {
        calls.apply.push({ session, name })
        currentPreset = name
        setApproval(name === 'danger-full-access' ? 'never' : 'ask')
      },
      set: () => calls.set.push('set'),
    }
    const approval = {
      setPolicy: (target, policy) => calls.setPolicy.push({ agent: target, policy }),
    }
    const fakeCtx = {
      get: (k) => (k === 'permissionPresets' ? permissionPresets : k === 'approval' ? approval : undefined),
    }

    const ctrl = new AcpModeControl(fakeCtx, agent)
    assert.equal(ctrl.setMode('danger-full-access'), 'danger-full-access')
    assert.equal(calls.apply.length, 1)
    assert.equal(calls.apply[0].session, agent.session)
    assert.equal(calls.apply[0].name, 'danger-full-access')
    assert.deepEqual(calls.setPolicy, [{ agent, policy: 'never' }])
    assert.equal(calls.set.length, 0, 'apply path must not fall back to permissionPresets.set')

    // Legacy/service without apply() -> smooth fallback to set()
    const legacyCalls = []
    const legacyPresets = makePresetService(['workspace-write', 'read-only'])
    legacyPresets.set = (session, preset) => {
      legacyCalls.push({ session, preset })
      legacyPresets.current = () => preset
    }
    const legacyCtx = { get: (k) => (k === 'permissionPresets' ? legacyPresets : undefined) }
    const legacyAgent = { session: { id: 'sess-legacy' } }
    const legacyCtrl = new AcpModeControl(legacyCtx, legacyAgent)
    assert.equal(legacyCtrl.setMode('read-only'), 'read-only')
    assert.deepEqual(legacyCalls, [{ session: legacyAgent.session, preset: 'read-only' }])
  })

  it('advertises the mode configOption and syncs setConfig + sandbox/approval events', async () => {
    let currentPreset = 'workspace-write'
    const permissionPresets = {
      catalog: () => ({
        options: [
          { value: 'workspace-write', name: 'workspace-write' },
          { value: 'read-only', name: 'read-only' },
          { value: 'danger-full-access', name: 'danger-full-access' },
        ],
      }),
      current: () => currentPreset,
      apply: (_session, name) => {
        currentPreset = name
      },
    }
    const fakeCtx = {
      get: (k) => {
        if (k === 'permissionPresets') return permissionPresets
        if (k === 'approval') return { setPolicy: () => {} }
        return undefined
      },
      logger: { warn() {} },
    }
    const emitted = []
    const fakeModelControl = {
      options: async () => [
        { id: 'model', name: 'Model', type: 'select', currentValue: 'm', options: [{ value: 'm', name: 'm' }] },
      ],
      set: async () => {},
    }
    const fakeAgent = {
      status: 'idle',
      session: { id: 'sess-mode', seq: 0, header: { cwd: '/workspace' } },
      ctx: { get: () => undefined },
    }
    const fakeDeps = { llm: { errorChain: (e) => String(e) } }
    const session = new IdeaAcpSession(
      fakeCtx,
      fakeDeps,
      '/workspace',
      { agent: fakeAgent, dispose: async () => {} },
      fakeModelControl,
      async (notification) => {
        emitted.push(notification)
      },
    )
    const flush = async () => {
      await new Promise((r) => setTimeout(r, 10))
      await session.drainUpdates()
    }
    const modeOptionOf = (options) => options.find((o) => o.id === MODE_CONFIG_ID)

    const initialMode = modeOptionOf(await session.configOptions())
    assert.ok(initialMode, 'configOptions advertises the mode selector')
    assert.equal(initialMode.category, 'mode')
    assert.equal(initialMode.currentValue, 'workspace-write')

    // setConfig('mode') switches the mode and returns the refreshed configOptions.
    emitted.length = 0
    const updatedMode = modeOptionOf(await session.setConfig('mode', 'read-only'))
    assert.equal(updatedMode.currentValue, 'read-only')
    await flush()
    assert.deepEqual(
      emitted.map((n) => n.update.sessionUpdate),
      ['current_mode_update'],
      'setConfig suppresses the duplicate config_option_update (its RPC result carries them)',
    )
    assert.equal(emitted[0].update.currentModeId, 'read-only')

    // External `sandbox/mode` changes must sync both the legacy and modern selectors.
    emitted.length = 0
    currentPreset = 'danger-full-access'
    session.onSessionEvent(fakeAgent.session, { type: 'sandbox/mode', data: { mode: 'danger-full-access' } })
    await flush()
    assert.ok(
      emitted.some((n) => n.update.sessionUpdate === 'current_mode_update' && n.update.currentModeId === 'danger-full-access'),
      'sandbox/mode pushes current_mode_update',
    )
    const pushedOptions = emitted.filter((n) => n.update.sessionUpdate === 'config_option_update')
    assert.equal(pushedOptions.length, 1, 'sandbox/mode pushes one config_option_update')
    assert.equal(modeOptionOf(pushedOptions[0].update.configOptions).currentValue, 'danger-full-access')

    // `approval/policy` and `permission/preset` are synced the same way.
    emitted.length = 0
    currentPreset = 'workspace-write'
    session.onSessionEvent(fakeAgent.session, { type: 'approval/policy', data: { policy: 'ask' } })
    await flush()
    assert.ok(emitted.some((n) => n.update.sessionUpdate === 'current_mode_update' && n.update.currentModeId === 'workspace-write'))
    assert.ok(emitted.some((n) => n.update.sessionUpdate === 'config_option_update'))

    emitted.length = 0
    currentPreset = 'read-only'
    session.onSessionEvent(fakeAgent.session, { type: 'permission/preset', data: { preset: 'read-only' } })
    await flush()
    assert.ok(emitted.some((n) => n.update.sessionUpdate === 'current_mode_update' && n.update.currentModeId === 'read-only'))
    assert.ok(emitted.some((n) => n.update.sessionUpdate === 'config_option_update'))
  })
})

describe('permissions & plan-review question bridge', () => {
  it('remembers allow_always and reject_always per session', () => {
    const mem = new SessionPermissionMemory()
    assert.equal(mem.check('pwsh'), undefined)
    assert.equal(mem.applyOutcome('pwsh', { outcome: 'selected', optionId: 'allow-always' }), 'allowed-once')
    assert.equal(mem.check('pwsh'), 'allowed-once')
    assert.equal(mem.applyOutcome('edit', { outcome: 'selected', optionId: 'reject-always' }), 'rejected')
    assert.equal(mem.check('edit'), 'rejected')
  })

  it('builds rich approval request and bridges exit_plan_mode plan-review', () => {
    const req = buildApprovalPermissionRequest(
      'sess-1',
      { toolName: 'edit', callId: 'call-1', reason: 'Outside sandbox' },
      {
        title: 'Edit Main.java',
        kind: 'edit',
        locations: [{ path: '/project/Main.java' }],
        content: [{ type: 'diff', path: '/project/Main.java', oldText: 'a', newText: 'b' }],
      },
    )
    assert.equal(req.options.length, 4)
    assert.equal(req.toolCall.kind, 'edit')
    assert.equal(req.toolCall.content[0].type, 'diff')

    const planQ = {
      questions: [
        {
          id: 'plan-review',
          question: 'Approve this plan?',
          detail: '# Refactor Plan\n1. Split module',
          options: [{ label: 'Approve' }, { label: 'Keep planning' }],
          intent: { kind: 'plan-review', approve: 'Approve', callId: 'call-plan' },
        },
      ],
    }
    assert.equal(canBridgeUserQuestion(planQ), true)
    const bridged = buildQuestionPermissionRequest('sess-1', planQ)
    assert.equal(bridged.params.toolCall.title, 'Review implementation plan')
    assert.equal(bridged.params.options[0].kind, 'allow_once')
    assert.equal(bridged.params.options[1].kind, 'reject_once')
    assert.equal(bridged.labelByOptionId.get('opt-0'), 'Approve')
  })
})

describe('commands bridge', () => {
  it('maps DSH commands to available_commands_update and executes known commands', async () => {
    const fakeCtx = {
      get: (k) =>
        k === 'commands'
          ? {
              list: () => [{ name: 'compact', description: 'Compact context', input: { hint: '[focus]' } }],
              execute: async (_agent, line) =>
                line.startsWith('/compact')
                  ? { commandId: 'cmd-1', result: { kind: 'success', text: 'Compacted 42%.' } }
                  : undefined,
            }
          : undefined,
    }

    const update = buildAvailableCommandsUpdate(fakeCtx, {})
    assert.deepEqual(update, {
      sessionUpdate: 'available_commands_update',
      availableCommands: [{ name: 'compact', description: 'Compact context', input: { hint: '[focus]' } }],
    })

    const res = await tryExecuteSlashCommand(fakeCtx, {}, '/compact', new AbortController().signal)
    assert.deepEqual(res, { handled: true, ok: true, text: 'Compacted 42%.' })
    const unknown = await tryExecuteSlashCommand(fakeCtx, {}, '/unknown', new AbortController().signal)
    assert.equal(unknown, undefined)
  })

  it('merges user-invocable DSH skills into available_commands_update without clobbering commands', async () => {
    const capturedLookups = []
    const fakeAgent = { id: 'agent-1', session: { header: { cwd: '/workspace/demo' } } }
    const fakeCtx = {
      get: (k) => {
        if (k === 'commands') {
          return {
            list: () => [{ name: 'compact', description: 'Compact context' }],
          }
        }
        if (k === 'agentPresets') {
          return {
            serviceFor: () => undefined,
          }
        }
        if (k === 'workingDirectory') {
          return {
            host: () => undefined,
            get: () => '/workspace/active',
          }
        }
        if (k === 'skills') {
          return {
            list: async (opts) => {
              capturedLookups.push(opts)
              return [
                {
                  name: 'compact',
                  description: 'Shadowed by command',
                  invocation: { modelInvocable: true, userInvocable: true },
                },
                {
                  name: 'pms-worktime-bug',
                  description: 'Query PMS worktime\nand bug stats',
                  invocation: { modelInvocable: true, userInvocable: true },
                },
                {
                  name: 'manual-deploy',
                  description: 'Run manual deploy checklist',
                  invocation: { modelInvocable: false, userInvocable: true },
                },
                {
                  name: 'hidden-model-skill',
                  description: 'Should not show in slash menu',
                  invocation: { modelInvocable: true, userInvocable: false },
                },
              ]
            },
          }
        }
        return undefined
      },
    }

    const update = await resolveAvailableCommandsUpdate(fakeCtx, fakeAgent, { cwd: '/workspace/fallback' })
    assert.equal(capturedLookups.length, 1)
    assert.equal(capturedLookups[0].cwd, '/workspace/active')
    assert.equal(capturedLookups[0].scope, fakeAgent)

    assert.deepEqual(
      update.availableCommands.map((c) => c.name),
      ['compact', 'preset', 'pms-worktime-bug', 'manual-deploy'],
    )
    const pms = update.availableCommands.find((c) => c.name === 'pms-worktime-bug')
    assert.equal(pms.description, '[Skill] Query PMS worktime and bug stats')
    assert.deepEqual(pms.input, { hint: '[instructions]' })

    const manual = update.availableCommands.find((c) => c.name === 'manual-deploy')
    assert.equal(manual.description, '[Skill · user-only] Run manual deploy checklist')
  })

  it('prefers preset-scoped skill registry and fails soft when skills.list throws', async () => {
    const fakeAgent = { id: 'agent-2', session: { header: { cwd: '/workspace/demo' } } }
    const scopedSkills = {
      list: async () => [
        {
          name: 'preset-only-skill',
          description: 'Scoped skill',
          invocation: { modelInvocable: true, userInvocable: true },
        },
      ],
    }
    const fakeCtx = {
      get: (k) => {
        if (k === 'agentPresets') {
          return {
            serviceFor: (agent, service) => (agent === fakeAgent && service === 'skills' ? scopedSkills : undefined),
          }
        }
        if (k === 'skills') {
          return {
            list: async () => {
              throw new Error('global registry should not be called when preset provides one')
            },
          }
        }
        return undefined
      },
    }

    const skills = await listUserInvocableSkills(fakeCtx, fakeAgent)
    assert.deepEqual(
      skills.map((s) => s.name),
      ['preset-only-skill'],
    )

    const failingCtx = {
      get: (k) =>
        k === 'skills'
          ? {
              list: async () => {
                throw new Error('disk unreadable')
              },
            }
          : k === 'commands'
            ? { list: () => [{ name: 'plan', description: 'Plan mode' }] }
            : undefined,
    }
    const fallbackUpdate = await resolveAvailableCommandsUpdate(failingCtx, fakeAgent)
    assert.deepEqual(fallbackUpdate.availableCommands, [{ name: 'plan', description: 'Plan mode' }])
  })

  it('IdeaAcpSession.pushAvailableCommands ignores stale out-of-order skill snapshots', async () => {
    const first = Promise.withResolvers()
    const second = Promise.withResolvers()
    let call = 0
    const emitted = []
    const fakeCtx = {
      get: (k) => {
        if (k === 'commands') return { list: () => [{ name: 'compact', description: 'Compact' }] }
        if (k === 'skills') {
          return {
            list: () => {
              call += 1
              return call === 1 ? first.promise : second.promise
            },
          }
        }
        return undefined
      },
      logger: { warn() {} },
    }
    const fakeHandle = {
      agent: { session: { id: 'sess-seq', header: { cwd: '/workspace/demo' } } },
      dispose: async () => {},
    }
    const fakeDeps = { llm: { errorChain: (e) => String(e) } }
    const session = new IdeaAcpSession(fakeCtx, fakeDeps, '/workspace/demo', fakeHandle, {}, async (n) => {
      emitted.push(n)
    })

    const p1 = session.pushAvailableCommands()
    const p2 = session.pushAvailableCommands()

    second.resolve([{ name: 'newer-skill', description: 'Newer', invocation: { modelInvocable: true, userInvocable: true } }])
    await p2
    first.resolve([{ name: 'stale-skill', description: 'Stale', invocation: { modelInvocable: true, userInvocable: true } }])
    await p1

    assert.equal(emitted.length, 1, 'stale first resolution must not overwrite newer update')
    assert.deepEqual(
      emitted[0].update.availableCommands.map((c) => c.name),
      ['compact', 'newer-skill'],
    )
  })
})

describe('model-control dual compatibility (DSH 0.3.0-rc.1 & 0.2.x)', () => {
  const fakeLlm = {
    listProviders: () => [{ id: 'deepseek-official', name: 'DeepSeek' }],
    listModels: async () => [
      { id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash' },
      { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' },
    ],
    resolveCallConfig: async (sel) => ({ ...sel }),
    resolveModelInfo: async () => ({
      reasoning: {
        efforts: [
          { id: 'low', name: 'Low' },
          { id: 'high', name: 'High' },
        ],
      },
    }),
  }

  it('delegates directly to DSH 0.3.0+ native agent.model (current/select + 1-arg installModelSelection)', async () => {
    let stored = { provider: 'deepseek-official', model: 'deepseek-v4-flash' }
    const selectCalls = []
    const agentModel = {
      current: () => stored,
      select: (next) => {
        selectCalls.push(next)
        stored = next
      },
    }
    const installArgs = []
    const ctrl = new AcpModelControl(
      fakeLlm,
      { agentModel },
      {
        installModelSelection: (...args) => installArgs.push(args),
        brandString: (v) => v,
      },
    )

    assert.equal(ctrl.isNativeModelHandle, true)
    const fakeAgentCtx = { id: 'agent-ctx' }
    ctrl.install(fakeAgentCtx)
    assert.deepEqual(installArgs, [[fakeAgentCtx]], 'DSH 0.3.0+ calls installModelSelection(agentCtx) with 1 arg')

    const opts = await ctrl.options()
    assert.equal(opts[0].id, 'model')
    assert.equal(opts[1].id, 'reasoning_effort')

    await ctrl.set('model', encodeModelValue('deepseek-official', 'deepseek-v4-pro'))
    assert.equal(stored.model, 'deepseek-v4-pro')
    await ctrl.set('reasoning_effort', 'high')
    assert.equal(stored.reasoningEffort, 'high')
    assert.equal(selectCalls.length, 2)
  })

  it('supports DSH 0.2.x legacy selection reference (2-arg installModelSelection)', async () => {
    const installArgs = []
    const ctrl = new AcpModelControl(
      fakeLlm,
      { initial: { provider: 'deepseek-official', model: 'deepseek-v4-flash' } },
      {
        installModelSelection: (...args) => installArgs.push(args),
        brandString: (v) => v,
      },
    )

    assert.equal(ctrl.isNativeModelHandle, false)
    const fakeAgentCtx = { id: 'agent-ctx' }
    ctrl.install(fakeAgentCtx)
    assert.equal(installArgs[0].length, 2, 'DSH 0.2.x calls installModelSelection(agentCtx, selectionRef)')

    await ctrl.set('model', encodeModelValue('deepseek-official', 'deepseek-v4-pro'))
    assert.equal(ctrl.snapshot().model, 'deepseek-v4-pro')
  })

  it('bounds supportsAcpImagePrompts so a hanging model catalog never stalls initialize', async () => {
    const hangingCtx = {
      get: (k) => {
        if (k === 'attachments') return { imageLimits: { mediaTypes: ['image/png'] } }
        if (k === 'llm') return { resolveModelInfo: () => new Promise(() => {}) }
        return undefined
      },
    }
    const t0 = Date.now()
    const enabled = await supportsAcpImagePrompts(hangingCtx, 'p', 'm', 60)
    assert.equal(enabled, false)
    assert.ok(Date.now() - t0 < 500, 'bounded timeout returned quickly')
  })
})

describe('desktop loopback ACP bridge', () => {
  it('writes endpoint.json, rejects wrong token, and serves ACP JSON-RPC after valid auth', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-acp-bridge-test-'))
    const endpointPath = join(dir, 'endpoint.json')
    const acp = requireDshModuleSync('@agentclientprotocol/sdk')

    const bridge = startDesktopAcpBridge({
      endpointPath,
      ndJsonStream: acp.ndJsonStream,
      onConnection: (stream) => {
        const conn = acp
          .agent({ name: 'bridge-test' })
          .onRequest(acp.methods.agent.initialize, async () => ({
            protocolVersion: acp.PROTOCOL_VERSION,
            agentInfo: { name: 'bridge-test', version: '0.1.0' },
            agentCapabilities: { loadSession: true },
            authMethods: [],
          }))
          .connect(stream)
        return { closed: conn.closed, quiesce: async () => {} }
      },
    })

    try {
      const info = await bridge.ready
      const saved = readEndpointFile(endpointPath)
      assert.equal(saved.port, info.port)
      assert.equal(saved.token, info.token)

      // 1. Unauthorized token must be rejected
      const badAck = await new Promise((resolveAck) => {
        const sock = net.createConnection({ host: info.host, port: info.port })
        let data = ''
        sock.on('connect', () => {
          sock.write(`${JSON.stringify({ type: 'dsh-acp-idea-auth', token: 'wrong-token' })}\n`)
        })
        sock.on('data', (c) => {
          data += c.toString('utf8')
        })
        sock.on('close', () => resolveAck(data))
      })
      assert.ok(badAck.includes('unauthorized'))

      // 2. Valid token succeeds and forwards ACP initialize
      const initReply = await new Promise((resolveReply, rejectReply) => {
        const sock = net.createConnection({ host: info.host, port: info.port })
        let buf = ''
        let authed = false
        sock.on('connect', () => {
          sock.write(`${JSON.stringify({ type: 'dsh-acp-idea-auth', token: info.token })}\n`)
        })
        sock.on('data', (chunk) => {
          buf += chunk.toString('utf8')
          let nl
          while ((nl = buf.indexOf('\n')) !== -1) {
            const line = buf.slice(0, nl).trim()
            buf = buf.slice(nl + 1)
            if (!line) continue
            const msg = JSON.parse(line)
            if (!authed && msg.type === 'dsh-acp-idea-ready') {
              authed = true
              sock.write(
                `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } })}\n`,
              )
            } else if (authed && msg.id === 1) {
              sock.end()
              resolveReply(msg.result)
            }
          }
        })
        sock.on('error', rejectReply)
      })

      assert.equal(initReply.agentInfo.name, 'bridge-test')
      assert.equal(initReply.agentCapabilities.loadSession, true)
    } finally {
      await bridge.close()
      assert.equal(readEndpointFile(endpointPath), undefined, 'endpoint.json cleaned up on close')
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('seamlessly hands off initialize to a Desktop bridge that comes online during standalone fallback boot', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-acp-handoff-test-'))
    const endpointPath = join(dir, 'endpoint.json')
    const fakeDshBin = join(dir, 'slow-dsh.mjs')
    writeFileSync(
      fakeDshBin,
      [
        '// Simulates a slow standalone DSH boot that has not answered initialize yet.',
        'process.stdin.resume()',
        'const timer = setTimeout(() => process.exit(0), 10000)',
        'process.stdin.on("end", () => { clearTimeout(timer); process.exit(0) })',
      ].join('\n'),
      'utf8',
    )

    const { spawn } = await import('node:child_process')
    const acp = requireDshModuleSync('@agentclientprotocol/sdk')
    const launcherPath = resolve(import.meta.dirname, '..', 'bin', 'dsh-acp-idea.mjs')
    const child = spawn(
      process.execPath,
      [launcherPath, '--runtime', 'auto', '--endpoint', endpointPath],
      {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          ...process.env,
          DSH_HOME: dir,
          DSH_BIN: fakeDshBin,
          DSH_ACP_IDEA_BRIDGE_WATCH_MS: '100',
        },
      },
    )

    let bridge
    let stderr = ''
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (c) => {
      stderr += c
    })

    try {
      const initReplyPromise = new Promise((resolveReply, rejectReply) => {
        let outBuf = ''
        const timer = setTimeout(() => rejectReply(new Error(`timed out waiting for initialize reply; stderr=${stderr}`)), 6000)
        child.stdout.setEncoding('utf8')
        child.stdout.on('data', (chunk) => {
          outBuf += chunk
          let nl
          while ((nl = outBuf.indexOf('\n')) !== -1) {
            const line = outBuf.slice(0, nl).trim()
            outBuf = outBuf.slice(nl + 1)
            if (!line) continue
            const msg = JSON.parse(line)
            if (msg.id === 1 && msg.result) {
              clearTimeout(timer)
              resolveReply(msg.result)
              return
            }
          }
        })
        child.once('exit', (code) => {
          clearTimeout(timer)
          rejectReply(new Error(`launcher exited prematurely with code ${code}; stderr=${stderr}`))
        })
      })

      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: acp.PROTOCOL_VERSION,
            clientCapabilities: {},
            clientInfo: { name: 'idea-handoff-test', version: '1.0.0' },
          },
        })}\n`,
      )

      await new Promise((r) => setTimeout(r, 200))
      bridge = startDesktopAcpBridge({
        endpointPath,
        ndJsonStream: acp.ndJsonStream,
        onConnection: (stream) => {
          const conn = acp
            .agent({ name: 'deepseek-harness-idea' })
            .onRequest(acp.methods.agent.initialize, async () => ({
              protocolVersion: acp.PROTOCOL_VERSION,
              agentInfo: {
                name: 'deepseek-harness-idea',
                title: 'DeepSeek Harness (IDEA · Bridge)',
                version: '0.1.15',
              },
              agentCapabilities: { loadSession: true },
              authMethods: [],
            }))
            .connect(stream)
          return { closed: conn.closed, quiesce: async () => {} }
        },
      })
      await bridge.ready

      const initResult = await initReplyPromise
      assert.equal(initResult.agentInfo.name, 'deepseek-harness-idea')
      assert.equal(initResult.agentInfo.title, 'DeepSeek Harness (IDEA · Bridge)')

      const exitCode = await new Promise((resolveExit) => {
        child.once('exit', (code) => resolveExit(code))
        child.stdin.end()
      })
      assert.equal(exitCode, 0)
    } finally {
      if (child.exitCode === null) child.kill()
      if (bridge) await bridge.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('mcp fail-soft mounting (IDE built-in MCP resilience)', () => {
  it('defaults failOnStartupError to false and isolates failing MCP servers without aborting session/new', async () => {
    const mounted = []
    const warnings = []
    const fakeAgentCtx = {
      plugin: async (_mod, cfg) => {
        mounted.push(cfg)
        if (cfg.serverName === 'jetbrains_air_ide') {
          throw new Error('simulated startup error')
        }
      },
    }
    const fakeMcp = { Config: (c) => c }
    await mountAcpMcpServers(
      fakeAgentCtx,
      [
        { name: 'jetbrains_air_ide', type: 'http', url: 'http://127.0.0.1:9999/mcp', headers: [] },
        { name: 'unsupported_sse', type: 'sse', url: 'http://127.0.0.1:9999/sse', headers: [] },
        { name: 'local_helper', command: 'node', args: ['helper.js'], env: [] },
      ],
      '/workspace',
      fakeMcp,
      { logger: { warn: (m) => warnings.push(m) } },
    )
    assert.equal(mounted.length, 2, 'both http and stdio servers attempted mount; sse skipped gracefully')
    assert.equal(mounted[0].failOnStartupError, false)
    assert.equal(mounted[1].failOnStartupError, false)
    assert.ok(warnings.some((w) => w.includes('jetbrains_air_ide')))
    assert.ok(warnings.some((w) => w.includes('unsupported_sse')))
  })

  it('forwards IDEA clientEnv (AIR_CLI_ACCESS, AIR_CLI_SOCKET) into stdio MCP servers', async () => {
    const mounted = []
    const fakeAgentCtx = {
      plugin: async (_mod, cfg) => mounted.push(cfg),
    }
    const fakeMcp = { Config: (c) => c }
    await mountAcpMcpServers(
      fakeAgentCtx,
      [
        {
          name: 'jetbrains_air_ide',
          command: 'air-ide',
          args: ['mcp'],
          env: [{ name: 'EXPLICIT_VAR', value: '1' }],
        },
      ],
      '/workspace',
      fakeMcp,
      {
        clientEnv: {
          AIR_CLI_ACCESS: 'secret-token',
          AIR_CLI_SOCKET: '\\\\.\\pipe\\air-ide',
          EXPLICIT_VAR: 'overridden',
        },
      },
    )
    assert.equal(mounted.length, 1)
    assert.equal(mounted[0].env.AIR_CLI_ACCESS, 'secret-token')
    assert.equal(mounted[0].env.AIR_CLI_SOCKET, '\\\\.\\pipe\\air-ide')
    assert.equal(mounted[0].env.EXPLICIT_VAR, '1', 'explicit server.env takes precedence over clientEnv')
  })
})

describe('agent preset selection (ACP configOptions & /preset)', () => {
  it('lists usable presets, switches before first turn, and reports clear error when locked', async () => {
    let current = 'standard'
    let locked = false
    const fakeRegistry = {
      defaultId: 'standard',
      presetForSession: () => current,
      list: async () => [
        { id: 'standard', name: 'Standard', description: 'Full coding agent' },
        { id: 'freehand', name: 'FreeHand', description: 'Minimal shell + editable context' },
        { id: 'broken-one', name: 'Broken', broken: 'missing plugin' },
      ],
      select: async (_agent, next) => {
        if (locked) throw Object.assign(new Error('This session has already started'), { code: 'agent-preset/locked' })
        current = next
        return next
      },
    }
    const fakeCtx = { get: (k) => (k === 'agentPresets' ? fakeRegistry : undefined) }
    const ctrl = new AcpPresetControl(fakeCtx, { session: {}, ctx: {} })

    const opt = await ctrl.configOption()
    assert.equal(opt.id, PRESET_CONFIG_ID)
    assert.equal(opt.currentValue, 'standard')
    assert.deepEqual(
      opt.options.map((o) => o.value),
      ['standard', 'freehand'],
      'broken presets are excluded',
    )

    // Switch via ACP configOption
    assert.equal(await ctrl.select('freehand'), 'freehand')
    assert.equal((await ctrl.configOption()).currentValue, 'freehand')

    // List & switch via /preset slash command
    const listOut = await tryExecutePresetCommand(ctrl, '/preset')
    assert.equal(listOut.ok, true)
    assert.ok(listOut.text.includes('freehand'))

    const switchOut = await tryExecutePresetCommand(ctrl, '/preset standard')
    assert.equal(switchOut.ok, true)
    assert.equal(switchOut.changed, true)
    assert.equal(current, 'standard')

    // Locked after first turn (DSH does not support mid-session preset switching)
    locked = true
    const startedCtx = {
      get: (k) => {
        if (k === 'agentPresets') return fakeRegistry
        if (k === 'sessionProjections') return { viewOf: () => false }
        return undefined
      },
    }
    const startedCtrl = new AcpPresetControl(startedCtx, { session: {}, ctx: {} })
    assert.equal(startedCtrl.isSelectable(), false)
    assert.equal(await startedCtrl.configOption(), undefined, 'preset option hides once session starts')

    await assert.rejects(() => ctrl.select('freehand'), AcpPresetError)
    const lockedCmd = await tryExecutePresetCommand(ctrl, '/preset freehand')
    assert.equal(lockedCmd.ok, false)
    assert.match(lockedCmd.text, /locked/i)

    // /preset advertised in available_commands_update
    const cmds = buildAvailableCommandsUpdate(fakeCtx, {})
    assert.ok(cmds.availableCommands.some((c) => c.name === 'preset'))
  })
})

describe('DSH 0.3.0-rc.1 meta.diffs fallback & ptc-dispatch bridging', () => {
  it('emits native ACP diff content from event.data.meta.diffs even when presentResult is absent', async () => {
    const { buildToolCallUpdate, buildToolResultUpdate } = await import('../lib/presentation.js')
    const fakeCtx = { get: () => undefined }
    const cwd = resolve('/workspace/project')
    const { record } = await buildToolCallUpdate(fakeCtx, {}, cwd, {
      data: {
        callId: 'call_edit_1',
        name: 'edit',
        arguments: JSON.stringify({ file_path: 'src/App.java', old_string: 'old', new_string: 'new' }),
      },
    })
    const resultUpdate = await buildToolResultUpdate(fakeCtx, {}, cwd, record, {
      data: {
        message: {
          toolCallId: 'call_edit_1',
          isError: false,
          content: [{ type: 'text', text: 'Updated successfully' }],
        },
        meta: {
          path: 'src/App.java',
          diffs: [{ path: 'src/App.java', oldText: 'old\n', newText: 'new\n' }],
        },
      },
    })
    assert.equal(resultUpdate.status, 'completed')
    assert.equal(resultUpdate.content[0].type, 'diff')
    assert.equal(resultUpdate.content[0].path, resolve(cwd, 'src/App.java'))
    assert.equal(resultUpdate.content[0].oldText, 'old\n')
    assert.equal(resultUpdate.content[0].newText, 'new\n')
    assert.deepEqual(resultUpdate.locations, [{ path: resolve(cwd, 'src/App.java') }])
  })

  it('aggregates tool/ptc-dispatch locations & diffs onto parent run_code in live and replay flows', async () => {
    const cwd = resolve('/workspace/project')
    const events = [
      {
        type: 'tool/call',
        time: 1000,
        data: { callId: 'call_ptc_1', name: 'run_code', arguments: JSON.stringify({ code: '...', description: 'patch' }) },
      },
      {
        type: 'tool/ptc-dispatch',
        time: 1001,
        data: {
          rootCallId: 'call_ptc_1',
          parentCallId: 'call_ptc_1',
          subCallId: 'call_ptc_1:ptc:1',
          name: 'read',
          arguments: { file_path: 'src/Main.java', offset: 12 },
          isError: false,
        },
      },
      {
        type: 'tool/ptc-dispatch',
        time: 1002,
        data: {
          rootCallId: 'call_ptc_1',
          parentCallId: 'call_ptc_1',
          subCallId: 'call_ptc_1:ptc:2',
          name: 'apply_patch',
          arguments: { path: 'src/Main.java' },
          isError: false,
          meta: {
            diffs: [{ path: 'src/Main.java', oldText: 'a', newText: 'b' }],
          },
        },
      },
      {
        type: 'tool/result',
        time: 1003,
        data: {
          message: {
            toolCallId: 'call_ptc_1',
            isError: false,
            content: [{ type: 'text', text: 'done' }],
          },
        },
      },
    ]
    const fakeCtx = { get: () => undefined }
    const fakeAgent = {
      session: {
        seq: events.length,
        snapshotEvents: () => events,
      },
    }
    const updates = await buildReplayUpdates(fakeCtx, fakeAgent, cwd)
    const resultUpdate = updates.find((u) => u.sessionUpdate === 'tool_call_update')
    assert.ok(resultUpdate)
    assert.ok(resultUpdate.content.some((c) => c.type === 'diff' && c.path === resolve(cwd, 'src/Main.java')))
    assert.ok(resultUpdate.locations.some((l) => l.path === resolve(cwd, 'src/Main.java') && l.line === 12))
  })
})

describe('IDEA MCP prompt hint & setup-idea Node >= 22 validation', () => {
  it('registers an agent-scoped prompt hint when jetbrains_air_ide MCP mounts', async () => {
    const sections = []
    const fakeAgentCtx = {
      plugin: async () => {},
      systemPrompt: { section: (s) => sections.push(s) },
    }
    const fakeMcp = { Config: (c) => c }
    const mounted = await mountAcpMcpServers(
      fakeAgentCtx,
      [{ name: 'jetbrains_air_ide', command: 'air-ide', args: ['mcp'], env: [] }],
      '/workspace',
      fakeMcp,
    )
    assert.deepEqual(mounted, ['jetbrains_air_ide'])
    assert.equal(sections.length, 1)
    assert.equal(sections[0].name, 'acp-idea-mcp-hint')
    assert.equal(sections[0].text, IDEA_MCP_PROMPT_HINT)
  })

  it('validates Node >= 22 and falls back to discovered Node >= 22 when active Node is legacy v14', () => {
    assert.equal(parseNodeMajor('v22.14.0'), 22)
    assert.equal(parseNodeMajor('14.21.3'), 14)

    // Current Node >= 22 is accepted directly
    const okCurrent = resolveNodeBinary({
      currentExecPath: '/node26/node',
      currentVersion: '26.12.0',
      minMajor: MIN_NODE_MAJOR,
    })
    assert.equal(okCurrent.source, 'current')
    assert.equal(okCurrent.major, 26)

    // Legacy active Node v14 discovers highest candidate >= 22 instead of writing broken config
    const discovered = resolveNodeBinary({
      currentExecPath: '/nvm/v14.21.3/node',
      currentVersion: '14.21.3',
      candidates: ['/nvm/v18.20.0/node', '/nvm/v22.12.0/node', '/nvm/v26.12.0/node'],
      probe: (p) => (p.includes('26') ? 26 : p.includes('22') ? 22 : 18),
    })
    assert.equal(discovered.source, 'discovered')
    assert.equal(discovered.path, '/nvm/v26.12.0/node')
    assert.equal(discovered.major, 26)

    // No Node >= 22 available must throw
    assert.throws(
      () =>
        resolveNodeBinary({
          currentExecPath: '/nvm/v14.21.3/node',
          currentVersion: '14.21.3',
          candidates: ['/nvm/v18.20.0/node'],
          probe: () => 18,
        }),
      /requires|Node >= 22/,
    )

    // Explicit legacy --node must throw
    assert.throws(
      () =>
        resolveNodeBinary({
          explicitNode: '/nvm/v14.21.3/node',
          probe: () => 14,
        }),
      /requires Node >= 22/,
    )
  })

  it('reads agent-default-model from Desktop cordis.patch.yml when present', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-acp-idea-home-'))
    try {
      const desktopDir = join(dir, 'profiles', 'desktop')
      mkdirSync(desktopDir, { recursive: true })
      writeFileSync(
        join(desktopDir, 'cordis.patch.yml'),
        '- id: agent-default-model\n  name: "@deepseek-ai/dsh-agent-default-model"\n  config:\n    provider: llmsec\n    model: Deepseek-v4.1-1017\n- id: other\n  config:\n    provider: ignored\n',
        'utf8',
      )
      assert.deepEqual(readDesktopDefaultModel(dir), {
        provider: 'llmsec',
        model: 'Deepseek-v4.1-1017',
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('parallel background MCP mount & standalone runtime fallback priority', () => {
  it('mounts multiple MCP servers in parallel and skips mounting when disposed', async () => {
    let active = 0
    let maxConcurrent = 0
    const fakeAgentCtx = {
      plugin: async () => {
        active += 1
        if (active > maxConcurrent) maxConcurrent = active
        await new Promise((r) => setTimeout(r, 40))
        active -= 1
      },
    }
    const fakeMcp = { Config: (c) => c }
    const mounted = await mountAcpMcpServers(
      fakeAgentCtx,
      [
        { name: 'srv_a', command: 'node', args: ['a.js'], env: [] },
        { name: 'srv_b', command: 'node', args: ['b.js'], env: [] },
        { name: 'srv_c', command: 'node', args: ['c.js'], env: [] },
      ],
      '/workspace',
      fakeMcp,
    )
    assert.deepEqual(mounted, ['srv_a', 'srv_b', 'srv_c'])
    assert.ok(maxConcurrent >= 2, `expected parallel MCP mounting, saw maxConcurrent=${maxConcurrent}`)

    const skipped = await mountAcpMcpServers(
      fakeAgentCtx,
      [{ name: 'srv_d', command: 'node', args: ['d.js'], env: [] }],
      '/workspace',
      fakeMcp,
      { isDisposed: () => true },
    )
    assert.deepEqual(skipped, [])
  })

  it('aborts waitForMcpReady promptly when prompt signal cancels', async () => {
    const fakeCtx = { get: () => undefined, logger: { warn: () => {} } }
    const fakeDeps = { mcpClient: { Config: (c) => c } }
    const fakeHandle = { agent: { session: { id: 's1' } }, dispose: async () => {} }
    const session = new IdeaAcpSession(fakeCtx, fakeDeps, '/workspace', fakeHandle, {}, async () => {})
    session.startMcpMount(
      { plugin: () => new Promise(() => {}) },
      [{ name: 'slow_mcp', command: 'node', args: ['slow.js'], env: [] }],
      {},
    )
    const ac = new AbortController()
    setTimeout(() => ac.abort(new Error('cancelled')), 30)
    await assert.rejects(() => session.waitForMcpReady(ac.signal), /cancelled/)
  })

  it('prefers Desktop bundled runtime over global CLI in auto fallback mode', () => {
    const desktop = { executable: '/desktop/dsh.exe', cliEntry: '/desktop/cli.js', dshPkgJson: '/desktop/package.json' }
    const cli = '/nvm/dsh/lib/bin.js'
    const cliPkg = '/nvm/dsh/package.json'

    const autoRes = selectStandaloneRuntime({
      runtime: 'auto',
      env: {},
      findDesktop: () => desktop,
      findCli: () => cli,
      findCliPkgJson: () => cliPkg,
    })
    assert.equal(autoRes.kind, 'desktop')
    assert.equal(autoRes.desktop, desktop)

    const preferCli = selectStandaloneRuntime({
      runtime: 'auto',
      env: { DSH_ACP_IDEA_PREFER_CLI: '1' },
      findDesktop: () => desktop,
      findCli: () => cli,
      findCliPkgJson: () => cliPkg,
    })
    assert.equal(preferCli.kind, 'cli')
    assert.equal(preferCli.dshBin, cli)

    const explicitCli = selectStandaloneRuntime({
      runtime: 'cli',
      env: {},
      findDesktop: () => desktop,
      findCli: () => cli,
      findCliPkgJson: () => cliPkg,
    })
    assert.equal(explicitCli.kind, 'cli')

    const noDesktopFallback = selectStandaloneRuntime({
      runtime: 'auto',
      env: {},
      findDesktop: () => undefined,
      findCli: () => cli,
      findCliPkgJson: () => cliPkg,
    })
    assert.equal(noDesktopFallback.kind, 'cli')
  })
})

describe('IDEA MCP three-shape detection & 3-tier DSH tool masking', () => {
  it('normalizes maskDshTools modes, volatile wrappers, and extraDenyTools safely', () => {
    assert.equal(normalizeMaskDshTools(undefined), 'off')
    assert.equal(normalizeMaskDshTools('invalid-mode'), 'off')
    assert.equal(normalizeMaskDshTools('file-io'), 'file-io')
    assert.equal(normalizeMaskDshTools({ get: () => ' FILE-AND-SEARCH ' }), 'file-and-search')

    assert.deepEqual(normalizeExtraDenyTools(['foo', 'run_code', 'foo', '  bar  ', '']), ['foo', 'bar'])
    assert.deepEqual(normalizeExtraDenyTools({ get: () => 'alpha, run_code, beta' }), ['alpha', 'beta'])

    assert.deepEqual(computeDshDenyList('off', ['pwsh']), [])
    assert.deepEqual(computeDshDenyList('file-io'), [...FILE_IO_DSH_TOOLS])
    assert.deepEqual(computeDshDenyList('file-and-search'), [...FILE_IO_DSH_TOOLS, ...SEARCH_DSH_TOOLS])
    assert.deepEqual(computeDshDenyList('file-io', ['glob', 'run_code']), [...FILE_IO_DSH_TOOLS, 'glob'])
  })

  it('classifies router-only, direct, hybrid, unavailable, and none IDEA MCP shapes accurately', () => {
    const makeCtx = (toolNames) => ({
      tools: {
        names: () => ({ known: new Set(toolNames), restrictable: new Set(['read', 'edit', 'write', 'apply_patch', 'glob', 'grep', 'pwsh']) }),
      },
    })

    // 1. No IDEA MCP server
    assert.equal(inspectIdeaMcpTools(makeCtx(['read', 'pwsh']), ['other_mcp']).mode, 'none')

    // 2. IDEA MCP server mounted fail-soft, but 0 tools exposed (disconnected)
    const unavailable = inspectIdeaMcpTools(makeCtx(['read', 'pwsh']), ['jetbrains_air_ide'])
    assert.equal(unavailable.mode, 'unavailable')
    assert.equal(buildIdeaMcpPromptHint(unavailable, { maskMode: 'file-io', deniedTools: [] }), undefined)

    // 3. Router-only (IDEA 2026.3 default ACP mode)
    const routerOnly = inspectIdeaMcpTools(
      makeCtx(['read', 'edit', 'pwsh', 'mcp__jetbrains_air_ide__execute_tool']),
      ['jetbrains_air_ide'],
    )
    assert.equal(routerOnly.mode, 'router-only')
    assert.equal(routerOnly.routerTool, 'mcp__jetbrains_air_ide__execute_tool')
    const routerPrompt = buildIdeaMcpPromptHint(routerOnly, {
      maskMode: 'file-io',
      deniedTools: ['read', 'edit', 'write', 'apply_patch'],
    })
    assert.ok(routerPrompt.includes('NO `help` or `list` subcommand'))
    assert.ok(routerPrompt.includes('read_file --file_path'))
    assert.ok(routerPrompt.includes('apply_patch --input'))
    assert.ok(routerPrompt.includes('create_new_file --pathInProject'))
    assert.ok(routerPrompt.includes('intentionally disabled'))

    // 4. Direct tools (Router-only disabled or IDEA 2025.2/2026.2)
    const direct = inspectIdeaMcpTools(
      makeCtx([
        'read',
        'pwsh',
        'mcp__jetbrains_air_ide__read_file',
        'mcp__jetbrains_air_ide__apply_patch',
        'mcp__jetbrains_air_ide__create_new_file',
      ]),
      ['jetbrains_air_ide'],
    )
    assert.equal(direct.mode, 'direct')
    assert.equal(direct.routerTool, undefined)
    assert.equal(direct.directTools.length, 3)
    const directPrompt = buildIdeaMcpPromptHint(direct, { maskMode: 'off', deniedTools: [] })
    assert.ok(directPrompt.includes('mcp__jetbrains_air_ide__read_file'))
    assert.ok(directPrompt.includes('structured JSON arguments'))
    assert.ok(!directPrompt.includes('Router entry'), 'direct mode must not inject execute_tool CLI syntax table')

    // 5. Hybrid (selected tools Enabled + remaining Router-only via execute_tool)
    const hybrid = inspectIdeaMcpTools(
      makeCtx([
        'read',
        'pwsh',
        'mcp__jetbrains_air_ide__read_file',
        'mcp__jetbrains_air_ide__apply_patch',
        'mcp__jetbrains_air_ide__execute_tool',
      ]),
      ['jetbrains_air_ide'],
    )
    assert.equal(hybrid.mode, 'hybrid')
    assert.equal(hybrid.routerTool, 'mcp__jetbrains_air_ide__execute_tool')
    assert.deepEqual(hybrid.directSubcommands, ['apply_patch', 'read_file'])
    const hybridPrompt = buildIdeaMcpPromptHint(hybrid, {
      maskMode: 'file-io',
      deniedTools: ['read', 'edit', 'write', 'apply_patch'],
    })
    assert.ok(hybridPrompt.includes('Directly exposed IDE MCP tools'))
    assert.ok(hybridPrompt.includes('mcp__jetbrains_air_ide__read_file'))
    assert.ok(hybridPrompt.includes('Router entry `mcp__jetbrains_air_ide__execute_tool'))
    assert.ok(!hybridPrompt.includes('- `read_file --file_path'), 'hybrid mode omits already-direct subcommands from router table')
    assert.ok(hybridPrompt.includes('create_new_file --pathInProject'), 'hybrid mode keeps remaining router-only subcommands')
  })

  it('fails open when IDEA MCP has 0 tools, masks on reconnect, and hot-updates when volatile config changes', () => {
    const knownTools = new Set(['read', 'edit', 'write', 'apply_patch', 'glob', 'grep', 'pwsh'])
    const activeRestrictions = []
    const activeSections = []
    let currentMode = 'file-io'
    const volatileMode = { get: () => currentMode }

    const fakeAgentCtx = {
      tools: {
        names: () => ({ known: new Set(knownTools), restrictable: new Set(knownTools) }),
        restrict: (filter) => {
          activeRestrictions.push(filter)
          return () => {
            const idx = activeRestrictions.indexOf(filter)
            if (idx !== -1) activeRestrictions.splice(idx, 1)
          }
        },
      },
      systemPrompt: {
        section: (sec) => {
          activeSections.push(sec)
          return () => {
            const idx = activeSections.indexOf(sec)
            if (idx !== -1) activeSections.splice(idx, 1)
          }
        },
      },
    }

    const state = {}
    // Step 1: IDEA MCP disconnected (0 tools) -> MUST fail-open (no restrict, no prompt)
    const res1 = reconcileIdeaSessionTools(fakeAgentCtx, undefined, {
      mountedServers: ['jetbrains_air_ide'],
      maskDshTools: volatileMode,
      state,
    })
    assert.deepEqual(res1.deniedTools, [])
    assert.equal(activeRestrictions.length, 0)
    assert.equal(activeSections.length, 0)

    // Step 2: IDEA MCP connects in background with execute_tool -> masks file-io & injects router-only prompt
    knownTools.add('mcp__jetbrains_air_ide__execute_tool')
    const res2 = reconcileIdeaSessionTools(fakeAgentCtx, undefined, {
      mountedServers: ['jetbrains_air_ide'],
      maskDshTools: volatileMode,
      state,
    })
    assert.deepEqual(res2.deniedTools, ['read', 'edit', 'write', 'apply_patch'])
    assert.equal(activeRestrictions.length, 1)
    assert.deepEqual(activeRestrictions[0].deny, ['read', 'edit', 'write', 'apply_patch'])
    assert.equal(activeSections.length, 1)
    assert.ok(activeSections[0].text.includes('execute_tool'))

    // Step 3: Live switch in Desktop Plugin Settings -> file-and-search
    currentMode = 'file-and-search'
    const res3 = reconcileIdeaSessionTools(fakeAgentCtx, undefined, {
      mountedServers: ['jetbrains_air_ide'],
      maskDshTools: volatileMode,
      state,
    })
    assert.deepEqual(res3.deniedTools, ['read', 'edit', 'write', 'apply_patch', 'glob', 'grep'])
    assert.equal(activeRestrictions.length, 1)
    assert.equal(activeSections.length, 1)

    // Step 4: Live switch back to off -> lifts restriction while keeping IDEA MCP hint
    currentMode = 'off'
    const res4 = reconcileIdeaSessionTools(fakeAgentCtx, undefined, {
      mountedServers: ['jetbrains_air_ide'],
      maskDshTools: volatileMode,
      state,
    })
    assert.deepEqual(res4.deniedTools, [])
    assert.equal(activeRestrictions.length, 0)
    assert.equal(activeSections.length, 1)
    assert.ok(!activeSections[0].text.includes('intentionally disabled'))

    // Step 5: Dispose cleans everything up
    disposeIdeaSessionTools(state)
    assert.equal(activeRestrictions.length, 0)
    assert.equal(activeSections.length, 0)
  })

  it('registers Desktop Plugin Manager plugins.bundle.config slot from lib/client.js', async () => {
    const { readFileSync } = await import('node:fs')
    const vm = await import('node:vm')
    const clientCode = readFileSync(resolve(import.meta.dirname, '..', 'lib', 'client.js'), 'utf8')

    let loadedDef
    const sandbox = {
      window: {
        __ModuleLoader__: {
          load: (def) => {
            loadedDef = def
          },
        },
      },
    }
    vm.runInNewContext(clientCode, sandbox)
    assert.equal(loadedDef?.id, 'dsh-acp-idea')
    assert.equal(typeof loadedDef?.factory, 'function')

    const stateSlots = []
    let cursor = 0
    const mockReact = {
      createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
      useState: (init) => {
        const idx = cursor++
        if (!(idx in stateSlots)) stateSlots[idx] = typeof init === 'function' ? init() : init
        return [
          stateSlots[idx],
          (next) => {
            stateSlots[idx] = typeof next === 'function' ? next(stateSlots[idx]) : next
          },
        ]
      },
      useEffect: (fn) => {
        const cleanup = fn()
        if (typeof cleanup === 'function') cleanup()
      },
      useCallback: (fn) => fn,
    }
    const clientPlugin = loadedDef.factory((id) => {
      if (id === 'react') return mockReact
      throw new Error(`unexpected require: ${id}`)
    })
    assert.equal(clientPlugin.name, 'acp-idea-client')
    assert.deepEqual([...clientPlugin.inject], ['slots', 'locale'])

    const registeredSlots = []
    const registeredLocales = []
    const setCalls = []
    const mockForm = {
      getSnapshot: () => ({
        status: 'ready',
        writable: true,
        revision: 1,
        value: { maskDshTools: 'off', extraDenyTools: [] },
      }),
      subscribe: () => () => {},
      set: async (key, val) => {
        setCalls.push({ key, val })
        return true
      },
    }
    const mockCtx = {
      get: (service) => {
        if (service === 'locale') {
          return {
            register: (ns, dicts) => {
              registeredLocales.push({ ns, langs: Object.keys(dicts) })
              return () => {}
            },
            bind: () => (k) => k,
            getSnapshot: () => ({ language: 'zh' }),
            subscribe: () => () => {},
          }
        }
        if (service === 'configForms') {
          return {
            describe: () => ({ getSnapshot: () => ({ view: { namespaces: [{ ns: 'acp-idea' }] } }) }),
            get: (ns) => (ns === 'acp-idea' ? mockForm : null),
          }
        }
        return undefined
      },
      effect: (fn) => fn(),
      slots: {
        inject: (_slotName, cb) => cb(),
        register: (opts, Comp) => {
          registeredSlots.push({ opts, Comp })
          return () => {}
        },
      },
    }

    clientPlugin.apply(mockCtx)
    assert.equal(registeredLocales.length, 1)
    assert.equal(registeredLocales[0].ns, 'acp-idea')
    assert.deepEqual([...registeredLocales[0].langs], ['zh', 'en'])
    assert.equal(registeredSlots.length, 1)
    assert.equal(registeredSlots[0].opts.name, 'plugins.bundle.config')
    assert.equal(registeredSlots[0].opts.key, 'dsh-acp-idea')

    // Render pass 1 runs useEffect (syncs status='ready' from mockForm); pass 2 renders active radios
    cursor = 0
    registeredSlots[0].Comp()
    cursor = 0
    const tree = registeredSlots[0].Comp()
    const findButtons = (node, out = []) => {
      if (!node || typeof node !== 'object') return out
      if (node.type === 'button' && node.props?.role === 'radio') out.push(node)
      for (const child of node.children ?? []) findButtons(child, out)
      return out
    }
    const radioButtons = findButtons(tree)
    assert.equal(radioButtons.length, 3, 'should render 3 mode radio options (off / file-io / file-and-search)')
    assert.equal(radioButtons[1].props.disabled, false, 'radio button should be enabled when form is ready & writable')
    radioButtons[1].props.onClick()
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(setCalls.length, 1)
    assert.equal(setCalls[0].key, 'maskDshTools')
    assert.equal(setCalls[0].val, 'file-io')
  })
})

describe('turn isolation & cross-end handoff (unit)', () => {
  it('isExternallyBusy flags running/user-queued work but ignores passive inject() notices', () => {
    const fakeCtx = { get: () => undefined, logger: { warn() {} } }
    const fakeDeps = { llm: { errorChain: (e) => String(e) } }
    const fakeAgent = {
      status: 'idle',
      inbox: { nextTurn: [], nextStep: [{ id: 'sys-1', source: { kind: 'plan-mode' }, content: [] }] },
      session: { id: 'sess-busy', seq: 0, header: { cwd: '/workspace' }, snapshotEvents: () => [] },
    }
    const session = new IdeaAcpSession(fakeCtx, fakeDeps, '/workspace', { agent: fakeAgent, dispose: async () => {} }, {}, async () => {})

    assert.equal(session.isExternallyBusy(), false, 'passive non-user inject() must not mark session externally busy')

    fakeAgent.inbox.nextTurn = [{ id: 'u-1', source: { kind: 'user' }, content: [] }]
    assert.equal(session.isExternallyBusy(), true, 'external user message in nextTurn marks session busy')

    fakeAgent.inbox.nextTurn = []
    fakeAgent.status = 'running'
    assert.equal(session.isExternallyBusy(), true, 'running external agent marks session busy')
  })

  it('IdeaAcpSession.attach detaches cleanly and unmounts IDEA-only MCP forks without disposing shared agent', async () => {
    const disposedForks = []
    let installCalled = 0
    let agentDisposeCalled = 0
    const fakeAgentCtx = {
      plugin: (_mod, cfg) => {
        const fork = Promise.resolve()
        fork.dispose = () => disposedForks.push(cfg.serverName)
        return fork
      },
      tools: {
        names: () => ({ known: new Set(['mcp__jetbrains_air_ide__execute_tool']) }),
        restrict: () => () => disposedForks.push('restrict'),
      },
      systemPrompt: {
        section: () => () => disposedForks.push('prompt-hint'),
      },
    }
    const fakeAgent = {
      id: 'sess-attach',
      status: 'idle',
      ctx: fakeAgentCtx,
      model: {
        current: () => ({ provider: 'deepseek-official', model: 'deepseek-v4-flash' }),
        select: () => {},
      },
      session: {
        id: 'sess-attach',
        seq: 4,
        header: { cwd: '/workspace' },
        snapshotEvents: () => [],
      },
      whenIdle: async () => {},
      cancel: () => {
        throw new Error('attach close must not cancel external agent')
      },
      dispose: () => {
        agentDisposeCalled += 1
      },
    }
    const fakeCtx = {
      llm: { listProviders: () => [] },
      get: () => undefined,
      logger: { warn() {} },
    }
    const fakeDeps = {
      agent: {
        installModelSelection: () => {
          installCalled += 1
        },
      },
      brand: { brandString: (v) => v },
      llm: { errorChain: (e) => String(e) },
      mcpClient: { Config: (c) => c },
    }

    const session = await IdeaAcpSession.attach(fakeCtx, fakeDeps, {
      agent: fakeAgent,
      cwd: '/workspace',
      mcpServers: [{ name: 'jetbrains_air_ide', command: 'air-ide', args: ['mcp'], env: [] }],
      maskConfig: { getMaskDshTools: () => 'file-io', getExtraDenyTools: () => [] },
      notify: async () => {},
    })

    await session.waitForMcpReady()
    assert.equal(session.ownsAgentLifecycle, false)
    assert.equal(installCalled, 0, 'attach must not re-install model selection on live agent')

    await session.close('tab closed')
    assert.equal(agentDisposeCalled, 0, 'attached session close must not dispose shared agent')
    assert.ok(disposedForks.includes('jetbrains_air_ide'), 'IDEA MCP fork unmounted on detach')
    assert.ok(disposedForks.includes('restrict'), 'IDEA tool restriction lifted on detach')
    assert.ok(disposedForks.includes('prompt-hint'), 'IDEA prompt hint removed on detach')
  })

  it('onExternalAgentDisposed cleanly unblocks an in-flight IDEA prompt with an error', async () => {
    const fakeCtx = { get: () => undefined, logger: { warn() {} } }
    const fakeDeps = {
      acp: { RequestError: { internalError: (_d, m) => new Error(m) } },
      llm: { errorChain: (e) => String(e) },
    }
    const fakeAgent = {
      status: 'running',
      session: { id: 'sess-disp', seq: 0, header: { cwd: '/workspace' } },
      whenIdle: () => new Promise(() => {}),
    }
    const session = new IdeaAcpSession(fakeCtx, fakeDeps, '/workspace', { agent: fakeAgent, dispose: async () => {} }, {}, async () => {})
    const completion = Promise.withResolvers()
    session.inflight = {
      resolve: completion.resolve,
      reject: completion.reject,
      messageId: 'm1',
      messageQueued: true,
      turn: 1,
      endReason: undefined,
      admissionDone: Promise.resolve(),
      finishAdmission: () => {},
      admissionController: new AbortController(),
      cancellationDone: Promise.withResolvers(),
      externalTakeover: Promise.withResolvers(),
      handedOffToExternal: false,
      cancelStartedIdle: false,
      settlementStarted: false,
      outputError: undefined,
      agentError: undefined,
    }
    session.settleAfterQuiescence(session.inflight)
    session.onExternalAgentDisposed()
    await assert.rejects(() => completion.promise, /disposed outside the bridge/)
  })
})

describe('Desktop upgrade lock protection (shutdown marker, update detection, fallback policy)', () => {
  it('writes shutdown.json and notifies sockets on bridge.close(), and clears shutdown.json on next start', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-acp-idea-shutdown-'))
    const endpointPath = join(dir, 'endpoint.json')
    const { ndJsonStream } = requireDshModuleSync('@agentclientprotocol/sdk')
    let bridge1
    let bridge2
    try {
      bridge1 = startDesktopAcpBridge({
        endpointPath,
        ndJsonStream,
        onConnection: () => ({ closed: new Promise(() => {}), quiesce: async () => {} }),
      })
      const info1 = await bridge1.ready
      assert.equal(readShutdownFile(endpointPath), undefined, 'no shutdown marker while bridge is running')

      const sock = net.createConnection({ host: info1.host, port: info1.port })
      const receivedLines = []
      const ready = Promise.withResolvers()
      const closed = Promise.withResolvers()
      let buf = ''
      sock.on('connect', () => {
        sock.write(`${JSON.stringify({ type: 'dsh-acp-idea-auth', token: info1.token })}\n`)
      })
      sock.on('data', (chunk) => {
        buf += chunk.toString('utf8')
        let nl
        while ((nl = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, nl).trim()
          buf = buf.slice(nl + 1)
          if (!line) continue
          receivedLines.push(line)
          if (line.includes('dsh-acp-idea-ready')) ready.resolve()
        }
      })
      sock.on('close', () => closed.resolve())

      await ready.promise
      await bridge1.close()
      await closed.promise

      const shutdownInfo = readShutdownFile(endpointPath)
      assert.ok(shutdownInfo?.closedAt, 'shutdown.json written on clean close')
      assert.equal(shutdownInfo.reason, 'desktop-shutdown')
      assert.ok(
        receivedLines.some((l) => l.includes('dsh-acp-idea-shutdown')),
        'active socket notified of clean Desktop shutdown',
      )

      // Starting a fresh Desktop bridge clears the stale shutdown marker.
      bridge2 = startDesktopAcpBridge({
        endpointPath,
        ndJsonStream,
        onConnection: () => ({ closed: new Promise(() => {}), quiesce: async () => {} }),
      })
      await bridge2.ready
      assert.equal(readShutdownFile(endpointPath), undefined, 'shutdown.json cleared when new bridge starts')
    } finally {
      await bridge1?.close?.()
      await bridge2?.close?.()
      clearShutdownFile(endpointPath)
      writeShutdownFile(endpointPath, { reason: 'cleanup-check' })
      clearShutdownFile(endpointPath)
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('detects Windows NSIS directory-swap and pending-update without false positives once installed', () => {
    assert.equal(parseInstallerVersion('deepseek-harness-0.3.0-rc.3-win-x64.exe'), '0.3.0-rc.3')
    assert.equal(parseInstallerVersion('deepseek-harness-0.3.1-win-arm64.exe'), '0.3.1')
    assert.equal(parseInstallerVersion('unrelated.exe'), undefined)

    const root = mkdtempSync(join(tmpdir(), 'dsh-acp-idea-upd-'))
    try {
      const programsDir = join(root, 'Programs')
      const desktopDir = join(programsDir, 'DeepSeek Harness')
      const runtimeDir = join(desktopDir, 'resources', 'runtime', 'primary-runtime')
      const updaterDir = join(root, '@deepseek-aidsh-desktop-updater')
      const pendingDir = join(updaterDir, 'pending')
      mkdirSync(runtimeDir, { recursive: true })
      mkdirSync(pendingDir, { recursive: true })

      writeFileSync(join(runtimeDir, 'runtime.json'), JSON.stringify({ desktopVersion: '0.3.0-rc.2' }), 'utf8')
      assert.equal(readInstalledDesktopVersion(desktopDir, 'win32'), '0.3.0-rc.2')

      // 1. No pending update yet -> updating: false
      assert.deepEqual(
        detectDesktopUpdateInProgress({ platform: 'win32', desktopDir, updaterDir }),
        { updating: false },
      )

      // 2. Pending installer for 0.3.0-rc.3 while 0.3.0-rc.2 is installed -> pending-update
      writeFileSync(
        join(pendingDir, 'update-info.json'),
        JSON.stringify({ fileName: 'deepseek-harness-0.3.0-rc.3-win-x64.exe' }),
        'utf8',
      )
      writeFileSync(join(pendingDir, 'deepseek-harness-0.3.0-rc.3-win-x64.exe'), 'stub', 'utf8')
      const pending = detectDesktopUpdateInProgress({ platform: 'win32', desktopDir, updaterDir })
      assert.equal(pending.updating, true)
      assert.equal(pending.reason, 'pending-update')
      assert.equal(pending.installedVersion, '0.3.0-rc.2')
      assert.equal(pending.pendingVersion, '0.3.0-rc.3')

      // 3. Once installed version catches up to 0.3.0-rc.3 -> no false positive even if pending/ remains
      writeFileSync(join(runtimeDir, 'runtime.json'), JSON.stringify({ desktopVersion: '0.3.0-rc.3' }), 'utf8')
      assert.deepEqual(
        detectDesktopUpdateInProgress({ platform: 'win32', desktopDir, updaterDir }),
        { updating: false },
      )

      // 4. Active NSIS MoveFileExW backup dir -> directory-swap
      const oldDir = join(programsDir, 'DeepSeek Harness.old-{874D895A-54C4-4FE8-9924-3B1D1FA2A644}')
      mkdirSync(oldDir, { recursive: true })
      const swap = detectDesktopUpdateInProgress({ platform: 'win32', desktopDir, updaterDir })
      assert.equal(swap.updating, true)
      assert.equal(swap.reason, 'directory-swap')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('refuses locking DeepSeek Harness.exe during updates or after Windows Desktop close, preferring CLI when available', () => {
    const desktopSelected = {
      kind: 'desktop',
      desktop: { executable: 'C:/Programs/DeepSeek Harness/DeepSeek Harness.exe', cliEntry: 'cli.js', dshPkgJson: 'pkg.json' },
    }
    const cliSelected = { kind: 'cli', dshBin: 'C:/npm/dsh/lib/bin.js', dshPkgJson: 'C:/npm/dsh/package.json' }
    const now = Date.parse('2026-12-17T02:00:00.000Z')

    // 1. Update in progress + no standalone CLI -> wait-bridge (never spawn DeepSeek Harness.exe)
    const duringUpdateNoCli = evaluateStandaloneFallbackPolicy({
      runtime: 'auto',
      platform: 'win32',
      env: {},
      selected: desktopSelected,
      cliFallback: undefined,
      updateStatus: { updating: true, reason: 'pending-update', pendingVersion: '0.3.0-rc.3' },
      nowMs: now,
    })
    assert.equal(duringUpdateNoCli.action, 'wait-bridge')
    assert.equal(duringUpdateNoCli.allowFallbackAfterWait, false)

    // 2. Update in progress + standalone npm CLI installed -> safely spawn CLI
    const duringUpdateWithCli = evaluateStandaloneFallbackPolicy({
      runtime: 'auto',
      platform: 'win32',
      env: {},
      selected: desktopSelected,
      cliFallback: cliSelected,
      updateStatus: { updating: true, reason: 'pending-update', pendingVersion: '0.3.0-rc.3' },
      nowMs: now,
    })
    assert.equal(duringUpdateWithCli.action, 'spawn')
    assert.equal(duringUpdateWithCli.selected, cliSelected)

    // 3. Recent Desktop shutdown (10s ago) -> wait-bridge for remaining grace window
    const recentShutdown = evaluateStandaloneFallbackPolicy({
      runtime: 'auto',
      platform: 'win32',
      env: {},
      selected: desktopSelected,
      shutdownInfo: { closedAt: '2026-12-17T01:59:50.000Z' },
      nowMs: now,
      shutdownGraceMs: 60_000,
    })
    assert.equal(recentShutdown.action, 'wait-bridge')
    assert.equal(recentShutdown.reason, 'recent-desktop-shutdown')
    assert.equal(recentShutdown.allowFallbackAfterWait, false)

    // 4. Older Desktop shutdown on win32 (5m ago) -> avoid locking DeepSeek Harness.exe unless opted in
    const olderWinShutdown = evaluateStandaloneFallbackPolicy({
      runtime: 'auto',
      platform: 'win32',
      env: {},
      selected: desktopSelected,
      shutdownInfo: { closedAt: '2026-12-17T01:55:00.000Z' },
      nowMs: now,
      shutdownGraceMs: 60_000,
    })
    assert.equal(olderWinShutdown.action, 'wait-bridge')
    assert.equal(olderWinShutdown.reason, 'win32-desktop-closed')
    assert.equal(olderWinShutdown.allowFallbackAfterWait, false)

    // 5. Explicit opt-in allows DeepSeek Harness.exe fallback when no update is running
    const optIn = evaluateStandaloneFallbackPolicy({
      runtime: 'auto',
      platform: 'win32',
      env: { DSH_ACP_IDEA_ALLOW_DESKTOP_EXE_FALLBACK: '1' },
      selected: desktopSelected,
      shutdownInfo: { closedAt: '2026-12-17T01:55:00.000Z' },
      nowMs: now,
      shutdownGraceMs: 60_000,
    })
    assert.equal(optIn.action, 'spawn')
    assert.equal(optIn.selected, desktopSelected)

    // 6. Standalone npm CLI always spawns immediately
    const directCli = evaluateStandaloneFallbackPolicy({
      runtime: 'cli',
      platform: 'win32',
      env: {},
      selected: cliSelected,
      updateStatus: { updating: true, reason: 'directory-swap' },
      nowMs: now,
    })
    assert.equal(directCli.action, 'spawn')
    assert.equal(directCli.selected, cliSelected)
  })
})

describe('session/load concurrency & transient Desktop handoff (no false session is already active)', () => {
  const makeTestDeps = (acpSdk) => ({
    acp: acpSdk,
    brand: { brandString: (v) => v },
    llm: { errorChain: (e) => (e instanceof Error ? e.message : String(e)) },
    agent: { installModelSelection: () => {} },
    attachment: { isImageAdmissionError: () => false },
    mcpClient: { Config: (c) => c },
  })

  it('waits for transient ctx.sessions -> ctx.agents transition and serializes concurrent session/load calls', async () => {
    const { apply } = await import('../index.js')
    const acpSdk = requireDshModuleSync('@agentclientprotocol/sdk')
    const { TransformStream } = await import('node:stream/web')

    const c2s = new TransformStream()
    const s2c = new TransformStream()
    const serverStream = acpSdk.ndJsonStream(s2c.writable, c2s.readable)
    const clientStream = acpSdk.ndJsonStream(c2s.writable, s2c.readable)

    const cwd = resolve('/workspace/project')
    const sessionId = '68727c00-c7b7-4917-a51d-2aac6d6ea088'
    const fakeSession = {
      id: sessionId,
      seq: 0,
      header: { id: sessionId, cwd },
      snapshotEvents: () => [],
      requestHeader: () => undefined,
    }
    const fakeAgent = {
      id: sessionId,
      status: 'idle',
      session: fakeSession,
      ctx: {},
      model: {
        current: () => ({ provider: 'deepseek-official', model: 'deepseek-v4-flash' }),
        select: () => {},
      },
      whenIdle: async () => {},
    }

    const eventHandlers = new Map()
    let liveAgent = undefined
    const liveSessions = new Map([[sessionId, fakeSession]])

    const fakeCtx = {
      agents: {
        get: (id) => (id === sessionId ? liveAgent : undefined),
        resume: async () => {
          throw new Error('should attach instead of resume once Desktop publishes live agent')
        },
      },
      sessions: {
        get: (id) => liveSessions.get(id),
        flush: async () => {},
      },
      sessionPersistence: {
        stat: async () => ({ header: fakeSession.header }),
        list: async () => [],
      },
      llm: {
        listProviders: () => [{ id: 'deepseek-official', name: 'DeepSeek' }],
        listModels: async () => [{ id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash' }],
        resolveCallConfig: async () => ({
          config: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
          adapterDefaults: {},
        }),
        resolveModel: async () => ({ provider: 'deepseek-official', id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash' }),
        resolveModelInfo: async () => ({ provider: 'deepseek-official', id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash' }),
      },
      logger: { warn() {}, info() {} },
      get: () => undefined,
      on: (event, fn) => {
        if (!eventHandlers.has(event)) eventHandlers.set(event, new Set())
        eventHandlers.get(event).add(fn)
        return () => eventHandlers.get(event)?.delete(fn)
      },
      effect: () => {},
    }

    apply(fakeCtx, { stream: serverStream, deps: makeTestDeps(acpSdk) })
    const clientConn = acpSdk
      .client({ name: 'idea-concurrency-test' })
      .onNotification(acpSdk.methods.client.session.update, () => {})
      .connect(clientStream)

    // Simulate Desktop publishing the live agent 80ms after IDEA sends TWO concurrent session/load calls
    setTimeout(() => {
      liveAgent = fakeAgent
      for (const fn of eventHandlers.get('agent/created') ?? []) {
        fn({ agent: fakeAgent })
      }
    }, 80)

    const [res1, res2] = await Promise.all([
      clientConn.agent.request(acpSdk.methods.agent.session.load, { sessionId, cwd, mcpServers: [] }),
      clientConn.agent.request(acpSdk.methods.agent.session.load, { sessionId, cwd, mcpServers: [] }),
    ])

    assert.ok(Array.isArray(res1.configOptions))
    assert.ok(Array.isArray(res2.configOptions))
    await c2s.writable.close()
  })

  it('recovers from resume() racing with Desktop opening the same session by attaching cleanly', async () => {
    const { apply } = await import('../index.js')
    const acpSdk = requireDshModuleSync('@agentclientprotocol/sdk')
    const { TransformStream } = await import('node:stream/web')

    const c2s = new TransformStream()
    const s2c = new TransformStream()
    const serverStream = acpSdk.ndJsonStream(s2c.writable, c2s.readable)
    const clientStream = acpSdk.ndJsonStream(c2s.writable, s2c.readable)

    const cwd = resolve('/workspace/project')
    const sessionId = 'race-session-1'
    const fakeSession = {
      id: sessionId,
      seq: 0,
      header: { id: sessionId, cwd },
      snapshotEvents: () => [],
      requestHeader: () => undefined,
    }
    const fakeAgent = {
      id: sessionId,
      status: 'idle',
      session: fakeSession,
      ctx: {},
      model: {
        current: () => ({ provider: 'deepseek-official', model: 'deepseek-v4-flash' }),
        select: () => {},
      },
      whenIdle: async () => {},
    }

    let liveAgent = undefined
    const fakeCtx = {
      agents: {
        get: (id) => (id === sessionId ? liveAgent : undefined),
        resume: async () => {
          // Simulate Desktop claiming the session right before resume() acquires the handle.
          liveAgent = fakeAgent
          const err = new Error('session already owned by Desktop')
          err.name = 'SessionAlreadyOwnedError'
          throw err
        },
      },
      sessions: {
        get: (id) => (id === sessionId && liveAgent ? fakeSession : undefined),
        flush: async () => {},
      },
      sessionPersistence: {
        stat: async () => ({ header: fakeSession.header }),
        list: async () => [],
      },
      llm: {
        listProviders: () => [{ id: 'deepseek-official', name: 'DeepSeek' }],
        listModels: async () => [{ id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash' }],
        resolveCallConfig: async () => ({
          config: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
          adapterDefaults: {},
        }),
        resolveModel: async () => ({ provider: 'deepseek-official', id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash' }),
        resolveModelInfo: async () => ({ provider: 'deepseek-official', id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash' }),
      },
      logger: { warn() {}, info() {} },
      get: () => undefined,
      on: () => () => {},
      effect: () => {},
    }

    apply(fakeCtx, { stream: serverStream, deps: makeTestDeps(acpSdk) })
    const clientConn = acpSdk
      .client({ name: 'idea-resume-race-test' })
      .onNotification(acpSdk.methods.client.session.update, () => {})
      .connect(clientStream)

    const res = await clientConn.agent.request(acpSdk.methods.agent.session.load, {
      sessionId,
      cwd,
      mcpServers: [],
    })
    assert.ok(Array.isArray(res.configOptions))
    await c2s.writable.close()
  })
})

describe('approval & user-questions waterfall priority (IDEA before Desktop UI)', () => {
  it('supports multiple sequential single-select questions in canBridgeUserQuestion/buildQuestionPermissionRequest', () => {
    const req = {
      wait: { callId: 'call_multi_1' },
      questions: [
        {
          id: 'scope',
          header: 'Scope',
          question: 'Pick scope?',
          options: [
            { label: 'Current org', description: 'Restrict to own org' },
            { label: 'Region', description: 'Whole region' },
          ],
        },
        {
          id: 'push',
          header: 'Push',
          question: 'Push now?',
          options: [
            { label: 'Yes' },
            { label: 'No' },
          ],
        },
      ],
    }
    assert.equal(canBridgeUserQuestion(req), true)
    const first = buildQuestionPermissionRequest('s1', req, 0)
    const second = buildQuestionPermissionRequest('s1', req, 1)
    assert.equal(first.params.toolCall.title, '[1/2] Scope')
    assert.equal(second.params.toolCall.title, '[2/2] Push')
    assert.notEqual(first.params.toolCall.toolCallId, second.params.toolCall.toolCallId)
    assert.equal(first.labelByOptionId.get('opt-0'), 'Current org')
    assert.equal(second.labelByOptionId.get('opt-1'), 'No')

    // Multi-select still returns false (not representable in single-pick ACP permission dialog)
    assert.equal(
      canBridgeUserQuestion({
        questions: [{ id: 'm', multiSelect: true, options: [{ label: 'A' }, { label: 'B' }] }],
      }),
      false,
    )
  })

  it('registers approval/request and user-questions/request with { prepend: true }', async () => {
    const { apply } = await import('../index.js')
    const acpSdk = requireDshModuleSync('@agentclientprotocol/sdk')
    const { TransformStream } = await import('node:stream/web')

    const c2s = new TransformStream()
    const s2c = new TransformStream()
    const recordedOnCalls = []
    const fakeCtx = {
      agents: { get: () => undefined },
      sessions: { get: () => undefined },
      sessionPersistence: { stat: async () => undefined, list: async () => [] },
      llm: { listProviders: () => [], listModels: async () => [] },
      logger: { warn() {}, info() {} },
      get: () => undefined,
      on: (event, _fn, opts) => {
        recordedOnCalls.push({ event, opts })
        return () => {}
      },
      effect: () => {},
    }

    apply(fakeCtx, {
      stream: acpSdk.ndJsonStream(s2c.writable, c2s.readable),
      deps: {
        acp: acpSdk,
        brand: { brandString: (v) => v },
        llm: { errorChain: (e) => String(e) },
        agent: { installModelSelection: () => {} },
        attachment: { isImageAdmissionError: () => false },
        mcpClient: { Config: (c) => c },
      },
    })
    const approvalReg = recordedOnCalls.find((c) => c.event === 'approval/request')
    const questionReg = recordedOnCalls.find((c) => c.event === 'user-questions/request')
    assert.equal(approvalReg?.opts?.prepend, true, 'approval/request must prepend before Desktop UI')
    assert.equal(questionReg?.opts?.prepend, true, 'user-questions/request must prepend before Desktop UI')
    await c2s.writable.close()
  })
})

describe('local image links (IDEA Markdown projection)', () => {
  it('projects Windows, POSIX, and UNC absolute path images onto file: URLs', () => {
    assert.equal(
      rewriteLocalImageLinks('![修复前](<C:\\Users\\me\\AppData\\Local\\Temp\\crop3.png>)'),
      '![修复前](file:///C:/Users/me/AppData/Local/Temp/crop3.png)',
    )
    assert.equal(
      rewriteLocalImageLinks('![demo](D:\\repo\\out\\demo-1.png)'),
      '![demo](file:///D:/repo/out/demo-1.png)',
    )
    assert.equal(
      rewriteLocalImageLinks('![mac](/tmp/shot 12:30.png)'),
      '![mac](file:///tmp/shot%2012%3A30.png)',
    )
    assert.equal(
      rewriteLocalImageLinks('![unc](\\\\fileserver\\share\\shots\\a b.png)'),
      '![unc](file://fileserver/share/shots/a%20b.png)',
    )
  })

  it('leaves remote, protocol-relative, data and relative destinations untouched', () => {
    const text =
      '![a](https://example.com/a.png) ![p](//cdn.example.com/a.png) ![b](data:image/png;base64,AAAA) ![c](./rel/a.png)'
    assert.equal(rewriteLocalImageLinks(text), text)
  })

  it('percent-encodes spaces and parentheses while preserving optional Markdown title suffixes', () => {
    assert.equal(
      rewriteLocalImageLinks('![t](C:\\dir with space\\a b.png "title")'),
      '![t](file:///C:/dir%20with%20space/a%20b.png "title")',
    )
    assert.equal(
      rewriteLocalImageLinks('![shot](<C:\\shots\\img (1).png> "before")'),
      '![shot](file:///C:/shots/img%20%281%29.png "before")',
    )
    assert.equal(
      rewriteLocalImageLinks('![edge](<C:\\shots\\1).png>)'),
      '![edge](file:///C:/shots/1%29.png)',
    )
  })

  it('skips fenced code blocks and inline code spans without mutating code examples', () => {
    const md = [
      '前文 ![ok](<C:\\T\\a.png>)',
      '```md',
      '![in-fence](C:\\T\\b.png)',
      '![web-root](/assets/logo.png)',
      '```',
      '~~~markdown',
      '![in-tilde](/tmp/c.png)',
      '~~~',
      '行内 `![inline](C:\\T\\d.png)` 与 `` `![inline2](/assets/e.png)` ``',
      '后文 ![ok2](D:\\T\\f.png)',
    ].join('\n')
    const expected = [
      '前文 ![ok](file:///C:/T/a.png)',
      '```md',
      '![in-fence](C:\\T\\b.png)',
      '![web-root](/assets/logo.png)',
      '```',
      '~~~markdown',
      '![in-tilde](/tmp/c.png)',
      '~~~',
      '行内 `![inline](C:\\T\\d.png)` 与 `` `![inline2](/assets/e.png)` ``',
      '后文 ![ok2](file:///D:/T/f.png)',
    ].join('\n')
    assert.equal(rewriteLocalImageLinks(md), expected)
  })

  it('buffers partial image links across streamed deltas including parens and trailing !', () => {
    // Basic split inside destination
    {
      const rewriter = createLocalImageLinkRewriter()
      let out = rewriter.push('结果 ![修复前](<C:\\T\\a.p')
      assert.equal(out, '结果 ')
      out += rewriter.push('ng>) 结束')
      out += rewriter.flush()
      assert.equal(out, '结果 ![修复前](file:///C:/T/a.png) 结束')
    }
    // Trailing `!` right after a completed image link
    {
      const rewriter = createLocalImageLinkRewriter()
      let out = rewriter.push('![first](C:\\a.png) !')
      out += rewriter.push('[second](C:\\b.png)')
      out += rewriter.flush()
      assert.equal(out, '![first](file:///C:/a.png) ![second](file:///C:/b.png)')
    }
    // Parentheses inside alt text and inside `<...>` path
    {
      const rewriter = createLocalImageLinkRewriter()
      let out = rewriter.push('![修复前 (首页)](<C:\\shots\\img (1)')
      assert.equal(out, '')
      out += rewriter.push('.png>) 完成')
      out += rewriter.flush()
      assert.equal(out, '![修复前 (首页)](file:///C:/shots/img%20%281%29.png) 完成')
    }
    // Literal `![` followed by a newline must release immediately instead of stalling
    {
      const rewriter = createLocalImageLinkRewriter()
      const out = rewriter.push('Notice ![ syntax.\nHere is paragraph 1.\n')
      assert.equal(out, 'Notice ![ syntax.\nHere is paragraph 1.\n')
      assert.equal(rewriter.pendingLength, 0)
    }
  })

  it('produces identical output whether fed in one shot or one character at a time', () => {
    const doc = [
      'A ![修复前 (1)](<C:\\T\\img (1).png> "t (1)") !![next](D:\\x y\\z.png)',
      '```md',
      '![code](C:\\no\\touch.png)',
      '```',
      'inline `![no](/a/b.png)` and ```![no2](/c/d.png)```',
      'unclosed ` tick in paragraph 1',
      '',
      'new paragraph ![after](C:\\ok\\after.png)',
    ].join('\n')
    const batch = rewriteLocalImageLinks(doc)
    const rewriter = createLocalImageLinkRewriter()
    let streamed = ''
    for (const ch of doc) {
      streamed += rewriter.push(ch)
    }
    streamed += rewriter.flush()
    assert.equal(streamed, batch)
    assert.ok(batch.includes('![修复前 (1)](file:///C:/T/img%20%281%29.png "t (1)")'))
    assert.ok(batch.includes('![next](file:///D:/x%20y/z.png)'))
    assert.ok(batch.includes('![code](C:\\no\\touch.png)'))
    assert.ok(batch.includes('`![no](/a/b.png)`'))
    assert.ok(batch.includes('![after](file:///C:/ok/after.png)'))
  })

  it('replays assistant history with file: image URLs', async () => {
    const events = [
      {
        type: 'assistant/message',
        time: 1,
        data: {
          turn: 1,
          message: {
            id: 'm1',
            role: 'assistant',
            content: [{ type: 'text', text: '![图](<C:\\T\\a.png>)' }],
          },
        },
      },
    ]
    const updates = await buildReplayUpdates(
      { get: () => undefined },
      { session: { seq: events.length, snapshotEvents: () => events } },
      resolve('/workspace/project'),
    )
    assert.deepEqual(updates[0].content, { type: 'text', text: '![图](file:///C:/T/a.png)' })
  })

  it('IdeaAcpSession isolates stream rewriter by attemptId and flushes pending tail without duplication', async () => {
    const notifications = []
    const fakeCtx = { get: () => undefined, logger: { warn() {} } }
    const fakeDeps = { llm: { errorChain: (e) => String(e) } }
    const fakeAgent = {
      status: 'running',
      inbox: { nextTurn: [], nextStep: [] },
      session: { id: 'sess-img', seq: 0, header: { cwd: '/workspace' }, snapshotEvents: () => [] },
    }
    const session = new IdeaAcpSession(
      fakeCtx,
      fakeDeps,
      '/workspace',
      { agent: fakeAgent, dispose: async () => {} },
      { releaseTurn() {} },
      async (n) => {
        notifications.push(n.update)
      },
    )
    session.inflight = { turn: 1, handedOffToExternal: false }
    session.currentTurn = 1

    // 1. Owned stream buffers a partial local image link; an unowned start & unrelated end must not wipe/flush it.
    session.onAssistantStream({ type: 'start', turn: 1, attemptId: 'att-1' })
    session.onAssistantStream({
      type: 'chunk',
      attemptId: 'att-1',
      chunk: { type: 'text-delta', text: '看图 ![修复前 (1)](<C:\\T\\a.p' },
    })
    session.onAssistantStream({ type: 'start', turn: 99, attemptId: 'att-other' })
    session.onAssistantStream({ type: 'end', attemptId: 'att-other' })
    session.onAssistantStream({
      type: 'chunk',
      attemptId: 'att-1',
      chunk: { type: 'text-delta', text: 'ng>)!' },
    })
    // Commit assistant/message before `end` arrives: trailing `!` flushes once and block.text is skipped.
    session.onSessionEvent(fakeAgent.session, {
      type: 'assistant/message',
      data: {
        turn: 1,
        message: {
          id: 'm-streamed',
          role: 'assistant',
          content: [{ type: 'text', text: '看图 ![修复前 (1)](<C:\\T\\a.png>)!' }],
        },
      },
    })
    // Late `end` frame after commit must be a no-op.
    session.onAssistantStream({ type: 'end', attemptId: 'att-1' })
    await session.drainUpdates()

    const streamedText = notifications
      .filter((u) => u.sessionUpdate === 'agent_message_chunk')
      .map((u) => u.content.text)
      .join('')
    assert.equal(streamedText, '看图 ![修复前 (1)](file:///C:/T/a.png)!')

    // 2. Switching attemptId on chunk resets buffered text rather than leaking stale tail.
    notifications.length = 0
    session.onAssistantStream({ type: 'start', turn: 1, attemptId: 'att-2' })
    session.onAssistantStream({
      type: 'chunk',
      attemptId: 'att-2',
      chunk: { type: 'text-delta', text: '![stale](<C:\\T\\s' },
    })
    session.onAssistantStream({
      type: 'chunk',
      attemptId: 'att-3',
      chunk: { type: 'text-delta', text: '新图 ![ok](<C:\\T\\b.png>)' },
    })
    session.onAssistantStream({ type: 'end', attemptId: 'att-3' })
    await session.drainUpdates()
    const attempt3Text = notifications
      .filter((u) => u.sessionUpdate === 'agent_message_chunk')
      .map((u) => u.content.text)
      .join('')
    assert.equal(attempt3Text, '新图 ![ok](file:///C:/T/b.png)')

    // 3. Non-streamed assistant/message still rewrites local image links.
    notifications.length = 0
    session.onSessionEvent(fakeAgent.session, {
      type: 'assistant/message',
      data: {
        turn: 1,
        message: {
          id: 'm-nonstreamed',
          role: 'assistant',
          content: [{ type: 'text', text: '离线 ![pic](D:\\out\\p.png)' }],
        },
      },
    })
    await session.drainUpdates()
    assert.deepEqual(
      notifications.map((u) => u.content.text),
      ['离线 ![pic](file:///D:/out/p.png)'],
    )
  })
})

describe('ACP SDK compatibility (AgentSideConnection fallback)', () => {
  const mockRequestError = {
    invalidParams: (_d, msg) => new Error(msg),
    internalError: (_d, msg) => new Error(msg),
  }

  it('falls back to AgentSideConnection when @agentclientprotocol/sdk does not export agent()', async () => {
    const { apply } = await import('../index.js')
    const { ReadableStream, WritableStream } = globalThis
    const noopStream = {
      readable: new ReadableStream({ start() {} }),
      writable: new WritableStream({ write() {} }),
    }

    let capturedHandler
    const sentUpdates = []
    const permissionCalls = []
    class FakeAgentSideConnection {
      constructor(toAgent, stream) {
        assert.equal(stream, noopStream)
        capturedHandler = toAgent(this)
        this.closed = new Promise(() => {})
      }
      async sessionUpdate(params) {
        sentUpdates.push(params)
      }
      async requestPermission(params) {
        permissionCalls.push(params)
        return { outcome: { outcome: 'selected', optionId: 'allow_once' } }
      }
    }

    const listeners = new Map()
    const fakeCtx = {
      logger: { info() {}, warn() {} },
      llm: { listModels: async () => [] },
      on(event, handler) {
        listeners.set(event, handler)
        return () => listeners.delete(event)
      },
      effect() {},
    }

    const legacyDeps = {
      acp: {
        PROTOCOL_VERSION: 1,
        RequestError: mockRequestError,
        ndJsonStream: () => noopStream,
        AgentSideConnection: FakeAgentSideConnection,
        // Deliberately omit `agent` and `methods` to simulate @agentclientprotocol/sdk 0.x
      },
      brand: { brandString: (s) => s },
      llm: { errorChain: (e) => String(e) },
      agent: {},
      attachment: { isImageAdmissionError: () => false },
      mcpClient: {},
      schemastery: {},
    }

    apply(fakeCtx, { stream: noopStream, deps: legacyDeps })
    assert.ok(capturedHandler, 'AgentSideConnection factory should be invoked')
    assert.equal(typeof capturedHandler.initialize, 'function')
    assert.equal(typeof capturedHandler.newSession, 'function')
    assert.equal(typeof capturedHandler.unstable_resumeSession, 'function')
    assert.equal(typeof capturedHandler.unstable_closeSession, 'function')

    const initRes = await capturedHandler.initialize({ protocolVersion: 1 })
    assert.equal(initRes.protocolVersion, 1)
    assert.equal(initRes.agentInfo.name, 'deepseek-harness-idea')
  })

  it('throws a clear diagnostic error when neither agent() nor AgentSideConnection is exported', async () => {
    const { apply } = await import('../index.js')
    const fakeCtx = {
      logger: { info() {}, warn() {} },
      on() {
        return () => {}
      },
      effect() {},
    }
    assert.throws(
      () =>
        apply(fakeCtx, {
          stream: {},
          deps: {
            acp: { PROTOCOL_VERSION: 1, RequestError: mockRequestError, ndJsonStream: () => ({}) },
            brand: { brandString: (s) => s },
            llm: { errorChain: (e) => String(e) },
          },
        }),
      /incompatible @agentclientprotocol\/sdk/,
    )
  })
})

describe('agent teams toggle (ACP configOptions, /team, & live sync)', () => {
  it('omits agent_team when agentTeams is unmounted and bridges it when mounted', async () => {
    const unmounted = new AcpTeamControl({ get: () => undefined }, { session: {}, ctx: {} })
    assert.equal(unmounted.isAvailable(), false)
    assert.equal(unmounted.configOption(), undefined)
    await assert.rejects(() => unmounted.setEnabled('on'), AcpTeamError)

    let enabled = false
    const fakeAgentTeams = {
      isEnabled: () => enabled,
      setEnabled: async (_agent, next) => {
        enabled = next
      },
    }
    const fakeCtx = { get: (k) => (k === 'agentTeams' ? fakeAgentTeams : undefined) }
    const ctrl = new AcpTeamControl(fakeCtx, { session: {}, ctx: {} })

    assert.equal(ctrl.isAvailable(), true)
    const offOpt = ctrl.configOption()
    assert.equal(offOpt.id, TEAM_CONFIG_ID)
    assert.equal(offOpt.type, 'select')
    assert.equal(offOpt.currentValue, 'off')
    assert.deepEqual(
      offOpt.options.map((o) => o.value),
      ['off', 'on'],
    )

    assert.equal(await ctrl.setEnabled('on'), true)
    assert.equal(ctrl.configOption().currentValue, 'on')

    assert.equal(await ctrl.setEnabled(false), false)
    assert.equal(ctrl.configOption().currentValue, 'off')

    await assert.rejects(() => ctrl.setEnabled('maybe'), AcpTeamError)

    // /team slash command & available_commands_update
    const statusOut = await tryExecuteTeamCommand(ctrl, '/team')
    assert.equal(statusOut.ok, true)
    assert.match(statusOut.text, /Off/)

    const onOut = await tryExecuteTeamCommand(ctrl, '/team on')
    assert.equal(onOut.ok, true)
    assert.equal(onOut.changed, true)
    assert.equal(enabled, true)

    const offOut = await tryExecuteTeamCommand(ctrl, '/team off')
    assert.equal(offOut.ok, true)
    assert.equal(offOut.changed, true)
    assert.equal(enabled, false)

    const badOut = await tryExecuteTeamCommand(ctrl, '/team invalid')
    assert.equal(badOut.ok, false)

    const cmds = buildAvailableCommandsUpdate(fakeCtx, {})
    assert.ok(cmds.availableCommands.some((c) => c.name === 'team'))
  })

  it('IdeaAcpSession exposes agent_team in configOptions, handles setConfig without duplicate push, and syncs team/mode events', async () => {
    const { IdeaAcpSession } = await import('../lib/session.js')
    let teamEnabled = false
    const notifications = []
    let sessionRef
    const fakeAgent = {
      id: 'sess-team-1',
      ctx: {},
      session: { id: 'sess-team-1', seq: 0, header: { cwd: '/repo' } },
      dispose: async () => {},
    }
    const fakeAgentTeams = {
      isEnabled: () => teamEnabled,
      setEnabled: async (_agent, next) => {
        teamEnabled = next
        sessionRef?.onSessionEvent(fakeAgent.session, { type: 'team/mode', data: { enabled: next } })
      },
    }
    const fakeCtx = {
      get: (key) => {
        if (key === 'agentTeams') return fakeAgentTeams
        return undefined
      },
      logger: { warn: () => {} },
    }
    const fakeDeps = { llm: { errorChain: (e) => String(e) }, acp: {} }
    const fakeModelControl = { options: async () => [] }

    sessionRef = new IdeaAcpSession(
      fakeCtx,
      fakeDeps,
      '/repo',
      { agent: fakeAgent, dispose: async () => {} },
      fakeModelControl,
      async (payload) => {
        notifications.push(payload)
      },
    )

    const initial = await sessionRef.configOptions()
    const teamOpt = initial.find((o) => o.id === TEAM_CONFIG_ID)
    assert.ok(teamOpt)
    assert.equal(teamOpt.currentValue, 'off')

    // setConfig('agent_team', 'on') returns refreshed options and suppresses duplicate push
    const updated = await sessionRef.setConfig(TEAM_CONFIG_ID, 'on')
    assert.equal(updated.find((o) => o.id === TEAM_CONFIG_ID).currentValue, 'on')
    assert.equal(notifications.length, 0)

    // External team/mode change (e.g. from DSH Desktop) pushes config_option_update
    teamEnabled = false
    sessionRef.onSessionEvent(fakeAgent.session, { type: 'team/mode', data: { enabled: false } })
    await new Promise((r) => setTimeout(r, 20))
    await sessionRef.drainUpdates()
    assert.equal(notifications.length, 1)
    assert.equal(notifications[0].update.sessionUpdate, 'config_option_update')
    assert.equal(
      notifications[0].update.configOptions.find((o) => o.id === TEAM_CONFIG_ID).currentValue,
      'off',
    )
  })
})

describe('standalone CLI presets overlay', () => {
  it('buildPresetOverlayYaml disables host tools, inserts cordis-host-runner, and enables agent-preset-registry', () => {
    const yaml = buildPresetOverlayYaml({ defaultPreset: 'ptc' })
    for (const id of HOST_TOOL_IDS_FOR_PRESETS) {
      assert.ok(yaml.includes(`- id: ${id}\n  disabled: true`), `expected host tool ${id} to be disabled`)
    }
    assert.ok(yaml.includes("- id: cordis-host-runner\n      name: '@deepseek-ai/dsh-cordis-host-runner'"))
    assert.ok(yaml.includes('- id: agent-preset-registry\n  disabled: false\n  config:\n    default: "ptc"'))
  })

  it('findDshWebAppPresetPatches reads ordered presets/*.patch.yml from @deepseek-ai/dsh-web-app manifest', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-acp-idea-presets-test-'))
    try {
      const dshDir = join(root, 'node_modules', '@deepseek-ai', 'dsh')
      const webAppDir = join(dshDir, 'node_modules', '@deepseek-ai', 'dsh-web-app')
      const presetsDir = join(webAppDir, 'presets')
      mkdirSync(presetsDir, { recursive: true })
      writeFileSync(join(dshDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh' }))
      writeFileSync(join(presetsDir, 'standard.patch.yml'), '[]\n')
      writeFileSync(join(presetsDir, 'minimal.patch.yml'), '[]\n')
      writeFileSync(
        join(webAppDir, 'package.json'),
        JSON.stringify({
          name: '@deepseek-ai/dsh-web-app',
          dsh: {
            bundle: {
              patch: [
                './cordis.patch.yml',
                './presets/standard.patch.yml',
                './presets/minimal.patch.yml',
                './presets/missing.patch.yml',
              ],
            },
          },
        }),
      )
      const found = findDshWebAppPresetPatches({ dshPkgJson: join(dshDir, 'package.json') })
      assert.deepEqual(found, [join(presetsDir, 'standard.patch.yml'), join(presetsDir, 'minimal.patch.yml')])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('findDshWebAppPresetPatches returns empty array when runtime has no dsh-web-app', () => {
    assert.deepEqual(findDshWebAppPresetPatches(undefined), [])
    assert.deepEqual(findDshWebAppPresetPatches({ dshPkgJson: join(tmpdir(), 'nonexistent-dsh', 'package.json') }), [])
  })

  it('findDshWebAppPresetPatches falls back to sorted directory scan when manifest omits dsh.bundle.patch', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-acp-idea-presets-scan-'))
    try {
      const dshDir = join(root, 'node_modules', '@deepseek-ai', 'dsh')
      const webAppDir = join(dshDir, 'node_modules', '@deepseek-ai', 'dsh-web-app')
      const presetsDir = join(webAppDir, 'presets')
      mkdirSync(presetsDir, { recursive: true })
      writeFileSync(join(dshDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh' }))
      writeFileSync(join(webAppDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-web-app' }))
      writeFileSync(join(presetsDir, 'ptc.patch.yml'), '[]\n')
      writeFileSync(join(presetsDir, 'chat.patch.yml'), '[]\n')
      writeFileSync(join(presetsDir, 'notes.txt'), 'ignore')

      const found = findDshWebAppPresetPatches({ dshPkgJson: join(dshDir, 'package.json') })
      assert.deepEqual(found, [join(presetsDir, 'chat.patch.yml'), join(presetsDir, 'ptc.patch.yml')])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('findDshWebAppPresetPatches reads manifest-ordered presets from a Desktop app.asar archive', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-acp-idea-presets-asar-'))
    try {
      const asarPath = join(root, 'app.asar')
      const pkgBuf = Buffer.from(
        JSON.stringify({
          name: '@deepseek-ai/dsh-web-app',
          dsh: {
            bundle: {
              patch: [
                './cordis.patch.yml',
                './presets/standard.patch.yml',
                './presets/minimal.patch.yml',
                './presets/missing.patch.yml',
              ],
            },
          },
        }),
        'utf8',
      )
      const stdBuf = Buffer.from('[]\n', 'utf8')
      const minBuf = Buffer.from('[]\n', 'utf8')
      const tree = {
        files: {
          dsh: {
            files: {
              node_modules: {
                files: {
                  '@deepseek-ai': {
                    files: {
                      dsh: {
                        files: {
                          'package.json': { size: 0, offset: '0' },
                        },
                      },
                      'dsh-web-app': {
                        files: {
                          'package.json': { size: pkgBuf.length, offset: '0' },
                          presets: {
                            files: {
                              'standard.patch.yml': { size: stdBuf.length, offset: String(pkgBuf.length) },
                              'minimal.patch.yml': {
                                size: minBuf.length,
                                offset: String(pkgBuf.length + stdBuf.length),
                              },
                            },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      }
      const jsonBuf = Buffer.from(JSON.stringify(tree), 'utf8')
      const paddedLen = Math.ceil(jsonBuf.length / 4) * 4
      const header = Buffer.alloc(16 + paddedLen)
      header.writeUInt32LE(4, 0)
      header.writeUInt32LE(8 + paddedLen, 4)
      header.writeUInt32LE(4 + paddedLen, 8)
      header.writeUInt32LE(jsonBuf.length, 12)
      jsonBuf.copy(header, 16)
      writeFileSync(asarPath, Buffer.concat([header, pkgBuf, stdBuf, minBuf]))

      const dshPkgJson = join(asarPath, 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'package.json')
      const found = findDshWebAppPresetPatches({ desktop: { dshPkgJson } })
      const expectedBase = join(
        asarPath,
        'dsh',
        'node_modules',
        '@deepseek-ai',
        'dsh-web-app',
        'presets',
      )
      assert.deepEqual(found, [join(expectedBase, 'standard.patch.yml'), join(expectedBase, 'minimal.patch.yml')])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('resolvePresetsEnvOptions keeps DSH_ACP_IDEA_DEFAULT_PRESET aligned with --default-preset', () => {
    assert.deepEqual(resolvePresetsEnvOptions({}), { presets: false, defaultPreset: 'standard' })
    assert.deepEqual(resolvePresetsEnvOptions({ DSH_ACP_IDEA_PRESETS: '1' }), {
      presets: true,
      defaultPreset: 'standard',
    })
    assert.deepEqual(resolvePresetsEnvOptions({ DSH_ACP_IDEA_DEFAULT_PRESET: 'ptc' }), {
      presets: true,
      defaultPreset: 'ptc',
    })
    assert.deepEqual(
      resolvePresetsEnvOptions({ DSH_ACP_IDEA_PRESETS: '0', DSH_ACP_IDEA_DEFAULT_PRESET: 'ptc' }),
      { presets: false, defaultPreset: 'ptc' },
    )
  })

  it('shouldApplyPresetOverlay skips web/desktop profiles and fails open when no presets exist', () => {
    assert.deepEqual(
      shouldApplyPresetOverlay({ profile: 'web', shippedPresets: ['/a.yml'] }),
      { apply: false, reason: 'profile-already-owns-presets' },
    )
    assert.deepEqual(
      shouldApplyPresetOverlay({ profile: 'desktop', shippedPresets: ['/a.yml'] }),
      { apply: false, reason: 'profile-already-owns-presets' },
    )
    assert.deepEqual(
      shouldApplyPresetOverlay({ profile: 'acp', shippedPresets: [], extraPatches: [] }),
      { apply: false, reason: 'no-presets-found' },
    )
    assert.deepEqual(
      shouldApplyPresetOverlay({ profile: 'acp', shippedPresets: ['/a.yml'], extraPatches: [] }),
      { apply: true },
    )
    assert.deepEqual(
      shouldApplyPresetOverlay({ profile: 'acp', shippedPresets: [], extraPatches: ['/custom.yml'] }),
      { apply: true },
    )
  })
})

describe('co-installed DSH resolution & npx CLI wrapper', () => {
  it('resolveCoInstalledDshPackageJson finds sibling @deepseek-ai/dsh and returns undefined when absent', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-acp-idea-coinstall-'))
    try {
      const pluginLib = join(root, 'node_modules', 'dsh-acp-idea', 'lib', 'dsh-runtime.js')
      mkdirSync(join(root, 'node_modules', 'dsh-acp-idea', 'lib'), { recursive: true })
      writeFileSync(pluginLib, '')

      assert.equal(resolveCoInstalledDshPackageJson(pathToFileURL(pluginLib)), undefined)

      const dshDir = join(root, 'node_modules', '@deepseek-ai', 'dsh')
      mkdirSync(join(dshDir, 'lib'), { recursive: true })
      const dshPkgJson = join(dshDir, 'package.json')
      writeFileSync(dshPkgJson, JSON.stringify({ name: '@deepseek-ai/dsh' }))
      writeFileSync(join(dshDir, 'lib', 'bin.js'), '')

      assert.equal(resolveCoInstalledDshPackageJson(pathToFileURL(pluginLib)), dshPkgJson)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('packages/cli/bin/cli.mjs --help delegates to launcher and advertises --presets / --no-presets', () => {
    const wrapperPath = resolve(import.meta.dirname, '..', 'packages', 'cli', 'bin', 'cli.mjs')
    const res = spawnSync(process.execPath, [wrapperPath, '--help'], { encoding: 'utf8' })
    assert.equal(res.status, 0, `expected exit 0, got ${res.status}: ${res.stderr}`)
    assert.ok(res.stderr.includes('--presets'), 'expected --presets in help output')
    assert.ok(res.stderr.includes('--no-presets'), 'expected --no-presets in help output')
  })
})

describe('ACP terminal auth & AUTH_REQUIRED compliance', () => {
  it('advertises agent auth when deepseekAccount is mounted and terminal auth only when client enables it', () => {
    assert.equal(clientSupportsTerminalAuth(undefined), false)
    assert.deepEqual(buildAuthMethods({}, { hasAccountService: false }), [])
    assert.deepEqual(buildAuthMethods({ clientCapabilities: { terminal: true } }, { hasAccountService: false }), [])

    const agentOnly = buildAuthMethods({}, { hasAccountService: true })
    assert.deepEqual(agentOnly, [
      {
        id: AGENT_AUTH_METHOD_ID,
        type: 'agent',
        name: 'Sign in with DeepSeek Account',
        description: 'Sign in via browser OAuth using your DeepSeek account',
      },
    ])

    const both = buildAuthMethods(
      { clientCapabilities: { auth: { terminal: true } } },
      { hasAccountService: true },
    )
    assert.equal(both.length, 2)
    assert.equal(both[0].id, AGENT_AUTH_METHOD_ID)
    assert.equal(both[0].type, 'agent')
    assert.deepEqual(both[1], {
      id: TERMINAL_AUTH_METHOD_ID,
      type: 'terminal',
      name: 'Configure DeepSeek API Key (Terminal)',
      description: 'Interactively save DEEPSEEK_API_KEY into $DSH_HOME/.credentials.yaml',
      args: ['--auth'],
    })

    const legacyMethods = buildAuthMethods(
      { clientCapabilities: { _meta: { 'terminal-auth': true } } },
      {
        hasAccountService: false,
        authCommand: '/usr/bin/node',
        authArgs: ['/path/to/dsh-acp-idea.mjs', '--auth', '--dsh-home', '/tmp/dsh'],
      },
    )
    assert.equal(legacyMethods.length, 1)
    assert.equal(legacyMethods[0].id, TERMINAL_AUTH_METHOD_ID)
    assert.equal(legacyMethods[0].type, undefined)
    assert.deepEqual(legacyMethods[0]._meta, {
      'terminal-auth': {
        command: '/usr/bin/node',
        args: ['/path/to/dsh-acp-idea.mjs', '--auth', '--dsh-home', '/tmp/dsh'],
        label: 'Configure DeepSeek API Key (Terminal)',
      },
    })
  })

  it('hasDeepSeekAccountRecordInFile detects persisted deepseek-account-platform/default and legacy account/deepseek grants', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-acp-idea-acct-rec-'))
    try {
      const credsPath = join(root, '.credentials.yaml')
      assert.equal(hasDeepSeekAccountRecordInFile({ credentialsPath: credsPath }), false)
      writeFileSync(
        credsPath,
        'version: 1\nrefs:\n  OTHER_KEY: "x"\nrecords:\n  account/deepseek:\n    kind: grant\n    payload:\n      token: "t"\n',
        'utf8',
      )
      assert.equal(hasDeepSeekAccountRecordInFile({ credentialsPath: credsPath }), true)
      writeFileSync(
        credsPath,
        'version: 1\nrecords:\n  deepseek-account-platform/default:\n    kind: grant\n    payload:\n      version: 1\n      token: "t"\n      issuer: https://platform.deepseek.com\n',
        'utf8',
      )
      assert.equal(hasDeepSeekAccountRecordInFile({ credentialsPath: credsPath }), true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('signInWithDeepSeekAccount spins up loopback callback, opens browser URL, and resolves on success', async () => {
    let requestHandler
    let providedWebServer
    let disposed = false
    let wakeState
    let stateQueue = []
    let capturedOrigin
    const openedUrls = []

    const pushState = (state) => {
      stateQueue.push({ type: 'snapshot', state })
      wakeState?.()
      wakeState = undefined
    }

    const mockAccount = {
      getState: async () => ({ status: 'signed-out', attempt: null }),
      startSignIn: async (_client, callbackOrigin) => {
        assert.notEqual(mockCtx.get('webServer'), undefined, 'webServer must be visible before startSignIn runs')
        capturedOrigin = callbackOrigin
        setTimeout(() => {
          pushState({
            status: 'signed-out',
            attempt: { id: 'attempt-1', phase: 'waiting-browser', authorizeUrl: 'https://platform.deepseek.com/dsh/authorize?test=1' },
          })
        }, 10)
        return { status: 'signed-out', attempt: { id: 'attempt-1', phase: 'initializing' } }
      },
      async *watchState(signal) {
        while (!signal.aborted) {
          if (stateQueue.length > 0) {
            yield stateQueue.shift()
            continue
          }
          await new Promise((res) => {
            wakeState = res
            signal.addEventListener('abort', res, { once: true })
          })
        }
      },
      cancelSignIn: async () => {},
    }

    const mockCtx = {
      get: (name) => {
        if (name === 'deepseekAccount') return mockAccount
        if (name === 'webServer') return providedWebServer
        return undefined
      },
      provide: (name, value) => {
        let active = true
        const timer = setTimeout(() => {
          if (active && name === 'webServer') providedWebServer = value
        }, 15)
        return () => {
          active = false
          clearTimeout(timer)
          if (name === 'webServer') {
            providedWebServer = undefined
            disposed = true
          }
        }
      },
      on: (event, handler) => {
        if (event === 'webserver/request') requestHandler = handler
        return () => {}
      },
      waterfall: async (_owner, event, req, res, fallback) => {
        if (event === 'webserver/request' && requestHandler) {
          return await requestHandler(req, res, fallback)
        }
        return fallback()
      },
    }

    // Register a mock webserver/request listener representing dsh-deepseek-account's callback handler
    mockCtx.on('webserver/request', async (req, res) => {
      if (req.url?.startsWith('/oauth/callback')) {
        res.writeHead(200).end('ok')
        pushState({ status: 'credential-stored', attempt: { id: 'attempt-1', phase: 'succeeded' } })
      } else {
        res.writeHead(404).end('not found')
      }
    })

    const signInPromise = signInWithDeepSeekAccount(mockCtx, {
      version: '0.1.12',
      openUrl: (url) => {
        openedUrls.push(url)
        // Simulate browser completing OAuth redirect back to our ephemeral loopback port
        fetch(`${capturedOrigin}/oauth/callback?code=abc&state=xyz`).catch(() => {})
        return true
      },
    })

    const result = await signInPromise
    assert.deepEqual(result, { signedIn: true })
    assert.deepEqual(openedUrls, ['https://platform.deepseek.com/dsh/authorize?test=1'])
    assert.equal(providedWebServer, undefined)
    assert.equal(disposed, true)
  })

  it('signInWithDeepSeekAccount re-authenticates even when already credential-stored and waits for succeeded', async () => {
    let requestHandler
    let providedWebServer
    let disposed = false
    let wakeState
    let stateQueue = []
    let capturedOrigin
    const openedUrls = []

    const pushState = (state) => {
      stateQueue.push({ type: 'snapshot', state })
      wakeState?.()
      wakeState = undefined
    }

    const mockAccount = {
      getState: async () => ({ status: 'credential-stored', attempt: null }),
      startSignIn: async (_client, callbackOrigin) => {
        assert.notEqual(mockCtx.get('webServer'), undefined, 'webServer must be visible before startSignIn runs')
        capturedOrigin = callbackOrigin
        setTimeout(() => {
          pushState({
            status: 'credential-stored',
            attempt: { id: 'attempt-reauth', phase: 'waiting-browser', authorizeUrl: 'https://platform.deepseek.com/dsh/authorize?reauth=1' },
          })
        }, 10)
        return { status: 'credential-stored', attempt: { id: 'attempt-reauth', phase: 'initializing' } }
      },
      async *watchState(signal) {
        while (!signal.aborted) {
          if (stateQueue.length > 0) {
            yield stateQueue.shift()
            continue
          }
          await new Promise((res) => {
            wakeState = res
            signal.addEventListener('abort', res, { once: true })
          })
        }
      },
      cancelSignIn: async () => {},
    }

    const mockCtx = {
      get: (name) => {
        if (name === 'deepseekAccount') return mockAccount
        if (name === 'webServer') return providedWebServer
        return undefined
      },
      provide: (name, value) => {
        if (name === 'webServer') providedWebServer = value
        return () => {
          if (name === 'webServer') {
            providedWebServer = undefined
            disposed = true
          }
        }
      },
      on: (event, handler) => {
        if (event === 'webserver/request') requestHandler = handler
        return () => {}
      },
      waterfall: async (_owner, event, req, res, fallback) => {
        if (event === 'webserver/request' && requestHandler) {
          return await requestHandler(req, res, fallback)
        }
        return fallback()
      },
    }

    mockCtx.on('webserver/request', async (req, res) => {
      if (req.url?.startsWith('/oauth/callback')) {
        res.writeHead(200).end('ok')
        pushState({ status: 'credential-stored', attempt: { id: 'attempt-reauth', phase: 'succeeded' } })
      } else {
        res.writeHead(404).end('not found')
      }
    })

    const result = await signInWithDeepSeekAccount(mockCtx, {
      version: '0.1.13',
      openUrl: (url) => {
        openedUrls.push(url)
        fetch(`${capturedOrigin}/oauth/callback?code=abc&state=xyz`).catch(() => {})
        return true
      },
    })

    assert.deepEqual(result, { signedIn: true })
    assert.deepEqual(openedUrls, ['https://platform.deepseek.com/dsh/authorize?reauth=1'])
    assert.equal(providedWebServer, undefined)
    assert.equal(disposed, true)
  })

  it('resolvePreferredDeepSeekRoute and shouldHideUnconfiguredDeepSeekApi prefer deepseek-account when API key is absent', async () => {
    const emptyHome = mkdtempSync(join(tmpdir(), 'dsh-acp-idea-route-'))
    try {
      const ctxAccountOnly = {
        get: (name) => {
          if (name === 'deepseekAccount') {
            return { getState: async () => ({ status: 'credential-stored', attempt: null }) }
          }
          if (name === 'deepseekAuth') {
            return { candidates: () => [{ kind: 'api-key', configured: async () => false }] }
          }
          return undefined
        },
        llm: {
          listProviders: () => [{ id: 'deepseek-official' }, { id: 'deepseek-account' }],
          listModels: async (id) =>
            id === 'deepseek-account' ? [{ id: 'deepseek-flash' }, { id: 'deepseek-v4-pro' }] : [{ id: 'deepseek-v4-flash' }],
        },
      }

      assert.equal(await shouldHideUnconfiguredDeepSeekApi(ctxAccountOnly, { env: {}, dshHome: emptyHome }), true)
      assert.deepEqual(
        await resolvePreferredDeepSeekRoute(
          ctxAccountOnly,
          { provider: 'deepseek-official', model: 'deepseek-v4-flash', reasoningEffort: 'high' },
          { env: {}, dshHome: emptyHome },
        ),
        { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' },
      )

      // When DEEPSEEK_API_KEY is configured, preserve deepseek-official and do not hide it
      assert.equal(
        await shouldHideUnconfiguredDeepSeekApi(ctxAccountOnly, { env: { DEEPSEEK_API_KEY: 'sk-test' }, dshHome: emptyHome }),
        false,
      )
      assert.deepEqual(
        await resolvePreferredDeepSeekRoute(
          ctxAccountOnly,
          { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
          { env: { DEEPSEEK_API_KEY: 'sk-test' }, dshHome: emptyHome },
        ),
        { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
      )
    } finally {
      rmSync(emptyHome, { recursive: true, force: true })
    }
  })

  it('openBrowserUrl rejects non-http(s) URLs', () => {
    assert.equal(openBrowserUrl('javascript:alert(1)'), false)
  })

  it('checkAuthStatus fails open without deepseekAuth or on custom providers, and flags missing DeepSeek creds', async () => {
    const emptyHome = mkdtempSync(join(tmpdir(), 'dsh-acp-idea-auth-empty-'))
    try {
      assert.deepEqual(
        await checkAuthStatus({ get: () => undefined }, { provider: 'deepseek-official' }, { env: {}, dshHome: emptyHome }),
        { authenticated: true },
      )

      const unconfiguredAuth = {
        routeKind: (p) => (p === 'deepseek-official' ? 'api-key' : undefined),
        candidates: () => [{ kind: 'api-key', configured: async () => false }],
      }
      const ctxUnconfigured = { get: (name) => (name === 'deepseekAuth' ? unconfiguredAuth : undefined) }

      assert.deepEqual(await checkAuthStatus(ctxUnconfigured, { provider: 'llmsec' }, { env: {}, dshHome: emptyHome }), {
        authenticated: true,
      })
      assert.deepEqual(
        await checkAuthStatus(
          ctxUnconfigured,
          { provider: 'deepseek-official' },
          { env: { DEEPSEEK_API_KEY: 'sk-test' }, dshHome: emptyHome },
        ),
        { authenticated: true },
      )
      const missing = await checkAuthStatus(ctxUnconfigured, { provider: 'deepseek-official' }, { env: {}, dshHome: emptyHome })
      assert.equal(missing.authenticated, false)
      assert.match(missing.reason ?? '', /DEEPSEEK_API_KEY/)

      assert.equal(hasCredentialRefInFile('DEEPSEEK_API_KEY', { dshHome: emptyHome }), false)
      saveCredentialRefToFile('DEEPSEEK_API_KEY', 'sk-disk-key-1234', { dshHome: emptyHome })
      assert.equal(hasCredentialRefInFile('DEEPSEEK_API_KEY', { dshHome: emptyHome }), true)
      assert.deepEqual(
        await checkAuthStatus(ctxUnconfigured, { provider: 'deepseek-official' }, { env: {}, dshHome: emptyHome }),
        { authenticated: true },
      )

      const ctxAccountStored = {
        get: (name) => {
          if (name === 'deepseekAuth') return unconfiguredAuth
          if (name === 'deepseekAccount') {
            return { getState: async () => ({ status: 'credential-stored', attempt: null }) }
          }
          return undefined
        },
      }
      assert.deepEqual(
        await checkAuthStatus(ctxAccountStored, { provider: 'deepseek-official' }, { env: {}, dshHome: emptyHome }),
        { authenticated: true },
      )

      const configuredAuth = {
        routeKind: () => 'account',
        candidates: () => [{ kind: 'account', configured: async () => true }],
      }
      assert.deepEqual(
        await checkAuthStatus(
          { get: (name) => (name === 'deepseekAuth' ? configuredAuth : undefined) },
          { provider: 'deepseek-account' },
          { env: {}, dshHome: emptyHome },
        ),
        { authenticated: true },
      )
    } finally {
      rmSync(emptyHome, { recursive: true, force: true })
    }
  })

  it('saveCredentialRefToFile writes version:1 credentials.yaml, preserves sibling keys/records, and validates input', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-acp-idea-auth-'))
    try {
      const credsPath = join(root, '.credentials.yaml')
      const created = saveCredentialRefToFile('DEEPSEEK_API_KEY', 'sk-1234567890abcdef', { credentialsPath: credsPath })
      assert.equal(created.filePath, credsPath)
      assert.ok(!created.masked.includes('1234567890'))
      assert.equal(
        readFileSync(credsPath, 'utf8'),
        'version: 1\nrefs:\n  DEEPSEEK_API_KEY: "sk-1234567890abcdef"\n',
      )

      writeFileSync(
        credsPath,
        'version: 1\nrefs:\n  OTHER_KEY: "keep-me"\n  DEEPSEEK_API_KEY: "old"\nrecords:\n  account/deepseek:\n    kind: grant\n    payload:\n      ok: true\n',
        'utf8',
      )
      saveCredentialRefToFile('DEEPSEEK_API_KEY', 'sk-new-secret-value-9999', { credentialsPath: credsPath })
      const updated = readFileSync(credsPath, 'utf8')
      assert.ok(updated.includes('  OTHER_KEY: "keep-me"'))
      assert.ok(updated.includes('  DEEPSEEK_API_KEY: "sk-new-secret-value-9999"'))
      assert.ok(updated.includes('records:\n  account/deepseek:'))

      assert.throws(() => saveCredentialRefToFile('DEEPSEEK_API_KEY', '   ', { credentialsPath: credsPath }))
      assert.throws(() => saveCredentialRefToFile('DEEPSEEK_API_KEY', 'sk-bad\nline', { credentialsPath: credsPath }))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('runInteractiveAuth saves piped API key with masked output and cancels on empty input', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-acp-idea-auth-cli-'))
    try {
      const credsPath = join(root, '.credentials.yaml')
      const secret = 'sk-super-secret-value-1234'

      const inputOk = new PassThrough()
      const outputOk = new PassThrough()
      let capturedOk = ''
      outputOk.on('data', (chunk) => {
        capturedOk += chunk.toString('utf8')
      })
      const codePromise = runInteractiveAuth({ credentialsPath: credsPath, input: inputOk, output: outputOk })
      inputOk.end(`${secret}\n`)
      const code = await codePromise
      assert.equal(code, 0)
      assert.ok(readFileSync(credsPath, 'utf8').includes(`DEEPSEEK_API_KEY: "${secret}"`))
      assert.ok(capturedOk.includes('Saved DEEPSEEK_API_KEY'))
      assert.ok(!capturedOk.includes('super-secret'))

      const inputEmpty = new PassThrough()
      const outputEmpty = new PassThrough()
      const cancelPromise = runInteractiveAuth({ credentialsPath: credsPath, input: inputEmpty, output: outputEmpty })
      inputEmpty.end('\n')
      assert.equal(await cancelPromise, 1)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('hides authMethods and skips AUTH_REQUIRED gating in desktop-bridge mode while preserving stdio auth', async () => {
    const { apply } = await import('../index.js')
    const acpSdk = requireDshModuleSync('@agentclientprotocol/sdk')
    const makeTestDeps = (sdk) => ({
      acp: sdk,
      brand: { brandString: (v) => v },
      llm: { errorChain: (e) => (e instanceof Error ? e.message : String(e)) },
      agent: { installModelSelection: () => {} },
      attachment: { isImageAdmissionError: () => false },
      mcpClient: { Config: (c) => c },
    })
    const { TransformStream } = await import('node:stream/web')
    const { Readable, Writable } = await import('node:stream')
    const root = mkdtempSync(join(tmpdir(), 'dsh-acp-bridge-no-auth-'))
    const endpointPath = join(root, 'endpoint.json')
    const emptyHome = join(root, 'empty-dsh-home')
    mkdirSync(emptyHome, { recursive: true })
    const prevDshHome = process.env.DSH_HOME
    const prevApiKey = process.env.DEEPSEEK_API_KEY
    process.env.DSH_HOME = emptyHome
    delete process.env.DEEPSEEK_API_KEY

    const disposers = []
    const makeFakeCtx = () => {
      const eventHandlers = new Map()
      const cwd = resolve('/workspace/project')
      return {
        agents: {
          get: () => undefined,
          create: async ({ sessionId }) => {
            const fakeSession = {
              id: sessionId,
              seq: 0,
              header: { id: sessionId, cwd },
              snapshotEvents: () => [],
              requestHeader: () => undefined,
            }
            const fakeAgent = {
              id: sessionId,
              status: 'idle',
              session: fakeSession,
              ctx: {},
              model: {
                current: () => ({ provider: 'deepseek-official', model: 'deepseek-v4-flash' }),
                select: () => {},
              },
              whenIdle: async () => {},
              dispose: async () => {},
            }
            return { agent: fakeAgent, dispose: async () => {} }
          },
        },
        sessions: {
          get: () => undefined,
          flush: async () => {},
        },
        sessionPersistence: {
          stat: async () => undefined,
          list: async () => [],
        },
        llm: {
          listProviders: () => [{ id: 'deepseek-official', name: 'DeepSeek' }],
          listModels: async () => [{ id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash' }],
          resolveCallConfig: async () => ({
            config: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
            adapterDefaults: {},
          }),
          resolveModel: async () => ({ provider: 'deepseek-official', id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash' }),
          resolveModelInfo: async () => ({ provider: 'deepseek-official', id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash' }),
        },
        logger: { warn() {}, info() {} },
        get: (name) => {
          if (name === 'deepseekAccount') {
            return {
              startSignIn: async () => ({ status: 'signed-out', attempt: null }),
              getState: async () => ({ status: 'signed-out', attempt: null }),
            }
          }
          if (name === 'deepseekAuth') {
            return {
              routeKind: () => 'api-key',
              candidates: () => [{ kind: 'api-key', configured: async () => false }],
            }
          }
          return undefined
        },
        on: (event, fn) => {
          if (!eventHandlers.has(event)) eventHandlers.set(event, new Set())
          eventHandlers.get(event).add(fn)
          return () => eventHandlers.get(event)?.delete(fn)
        },
        effect: (fn) => {
          disposers.push(fn())
        },
      }
    }

    const clientCaps = { auth: { terminal: true }, _meta: { 'terminal-auth': true } }
    let bridgeSocket
    try {
      // 1. Desktop bridge mode: hides authMethods and allows session/new without AUTH_REQUIRED
      const bridgeCtx = makeFakeCtx()
      apply(bridgeCtx, { transport: 'desktop-bridge', endpointPath, deps: makeTestDeps(acpSdk) })
      const deadline = Date.now() + 2000
      let endpoint
      while (!endpoint && Date.now() < deadline) {
        endpoint = readEndpointFile(endpointPath)
        if (!endpoint) await new Promise((r) => setTimeout(r, 20))
      }
      assert.ok(endpoint, 'endpoint.json should be written by desktop bridge')

      bridgeSocket = await new Promise((resolveSock, rejectSock) => {
        const sock = net.createConnection({ host: endpoint.host, port: endpoint.port })
        sock.once('error', rejectSock)
        let buf = ''
        const onData = (chunk) => {
          buf += chunk.toString('utf8')
          const nl = buf.indexOf('\n')
          if (nl === -1) return
          sock.removeListener('data', onData)
          const ack = JSON.parse(buf.slice(0, nl))
          assert.equal(ack.type, 'dsh-acp-idea-ready')
          resolveSock(sock)
        }
        sock.on('data', onData)
        sock.on('connect', () => {
          sock.write(`${JSON.stringify({ type: 'dsh-acp-idea-auth', token: endpoint.token })}\n`)
        })
      })

      const bridgeClientStream = acpSdk.ndJsonStream(
        Writable.toWeb(bridgeSocket),
        Readable.toWeb(bridgeSocket),
      )
      const bridgeClient = acpSdk
        .client({ name: 'idea-bridge-auth-test' })
        .onNotification(acpSdk.methods.client.session.update, () => {})
        .connect(bridgeClientStream)

      const bridgeInit = await bridgeClient.agent.request(acpSdk.methods.agent.initialize, {
        protocolVersion: acpSdk.PROTOCOL_VERSION,
        clientCapabilities: clientCaps,
        clientInfo: { name: 'idea-test', version: '1.0.0' },
      })
      assert.equal(bridgeInit.agentInfo.name, 'deepseek-harness-idea')
      assert.equal(bridgeInit.agentInfo.title, 'DeepSeek Harness (IDEA · Bridge)')
      assert.deepEqual(bridgeInit.authMethods, [])

      const newSessionRes = await bridgeClient.agent.request(acpSdk.methods.agent.session.new, {
        cwd: resolve('/workspace/project'),
        mcpServers: [],
      })
      assert.ok(newSessionRes.sessionId)
      const bridgeRuntimeOpt = newSessionRes.configOptions.find((o) => o.id === 'runtime_mode')
      assert.ok(bridgeRuntimeOpt, 'desktop bridge should expose runtime_mode configOption')
      assert.equal(bridgeRuntimeOpt.currentValue, 'bridge')
      assert.equal(bridgeRuntimeOpt.options[0].name, 'Bridge')

      const setRuntimeRes = await bridgeClient.agent.request(acpSdk.methods.agent.session.setConfigOption, {
        sessionId: newSessionRes.sessionId,
        configId: 'runtime_mode',
        value: 'bridge',
      })
      assert.equal(
        setRuntimeRes.configOptions.find((o) => o.id === 'runtime_mode')?.currentValue,
        'bridge',
      )
      bridgeSocket.destroy()
      bridgeSocket = undefined

      // 2. Non-bridge mode (stream / stdio): still advertises deepseek-account and dsh-terminal-auth
      const c2s = new TransformStream()
      const s2c = new TransformStream()
      const serverStream = acpSdk.ndJsonStream(s2c.writable, c2s.readable)
      const clientStream = acpSdk.ndJsonStream(c2s.writable, s2c.readable)
      const stdioCtx = makeFakeCtx()
      apply(stdioCtx, { stream: serverStream, deps: makeTestDeps(acpSdk) })
      const stdioClient = acpSdk
        .client({ name: 'idea-stdio-auth-test' })
        .onNotification(acpSdk.methods.client.session.update, () => {})
        .connect(clientStream)

      const stdioInit = await stdioClient.agent.request(acpSdk.methods.agent.initialize, {
        protocolVersion: acpSdk.PROTOCOL_VERSION,
        clientCapabilities: clientCaps,
        clientInfo: { name: 'idea-test', version: '1.0.0' },
      })
      assert.equal(stdioInit.agentInfo.name, 'deepseek-harness-idea')
      assert.equal(stdioInit.agentInfo.title, 'DeepSeek Harness (IDEA · Standalone)')
      assert.deepEqual(
        stdioInit.authMethods.map((m) => m.id),
        [AGENT_AUTH_METHOD_ID, TERMINAL_AUTH_METHOD_ID],
      )
      await c2s.writable.close()

      // 3. Authenticated non-bridge mode exposes runtime_mode: 'standalone'
      const sc2s = new TransformStream()
      const ss2c = new TransformStream()
      const authedStdioCtx = makeFakeCtx()
      authedStdioCtx.get = (name) => {
        if (name === 'deepseekAccount') {
          return {
            startSignIn: async () => ({ status: 'credential-stored', attempt: null }),
            getState: async () => ({ status: 'credential-stored', attempt: null }),
          }
        }
        if (name === 'deepseekAuth') {
          return {
            routeKind: () => 'api-key',
            candidates: () => [{ kind: 'api-key', configured: async () => true }],
          }
        }
        return undefined
      }
      apply(authedStdioCtx, {
        stream: acpSdk.ndJsonStream(ss2c.writable, sc2s.readable),
        deps: makeTestDeps(acpSdk),
      })
      const authedStdioClient = acpSdk
        .client({ name: 'idea-stdio-runtime-mode-test' })
        .onNotification(acpSdk.methods.client.session.update, () => {})
        .connect(acpSdk.ndJsonStream(sc2s.writable, ss2c.readable))
      await authedStdioClient.agent.request(acpSdk.methods.agent.initialize, {
        protocolVersion: acpSdk.PROTOCOL_VERSION,
        clientCapabilities: clientCaps,
        clientInfo: { name: 'idea-test', version: '1.0.0' },
      })
      const stdioNewRes = await authedStdioClient.agent.request(acpSdk.methods.agent.session.new, {
        cwd: resolve('/workspace/project'),
        mcpServers: [],
      })
      const stdioRuntimeOpt = stdioNewRes.configOptions.find((o) => o.id === 'runtime_mode')
      assert.ok(stdioRuntimeOpt, 'standalone mode should expose runtime_mode configOption')
      assert.equal(stdioRuntimeOpt.currentValue, 'standalone')
      assert.equal(stdioRuntimeOpt.options[0].name, 'Standalone')
      await sc2s.writable.close()
    } finally {
      bridgeSocket?.destroy()
      await Promise.allSettled(disposers.map((d) => (typeof d === 'function' ? d() : d)))
      if (prevDshHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevDshHome
      if (prevApiKey === undefined) delete process.env.DEEPSEEK_API_KEY
      else process.env.DEEPSEEK_API_KEY = prevApiKey
      rmSync(root, { recursive: true, force: true })
    }
  })
})
