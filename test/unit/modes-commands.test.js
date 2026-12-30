/**
 * Unit tests for modes, permissions/question bridge, commands bridge, presets, and agent teams toggle.
 */

import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { describe, it } from 'node:test'
import { IdeaAcpSession } from '../../lib/session.js'
import {
  buildAvailableCommandsUpdate,
  listUserInvocableSkills,
  resolveAvailableCommandsUpdate,
  tryExecutePresetCommand,
  tryExecuteSlashCommand,
  tryExecuteTeamCommand,
} from '../../lib/commands.js'
import {
  AcpModeControl,
  AcpModeError,
  MODE_CONFIG_ID,
  PLAN_MODE_ID,
} from '../../lib/modes.js'
import {
  SessionPermissionMemory,
  buildApprovalPermissionRequest,
  buildQuestionElicitationRequest,
  buildQuestionPermissionRequest,
  canBridgeUserQuestion,
  canElicitUserQuestion,
  formatDesktopQuestionFallbackNotice,
  isPermissionIntentQuestion,
  parseQuestionElicitationResponse,
} from '../../lib/permissions.js'
import { AcpPresetControl, AcpPresetError, PRESET_CONFIG_ID } from '../../lib/presets.js'
import { AcpTeamControl, AcpTeamError, TEAM_CONFIG_ID } from '../../lib/team.js'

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
    assert.equal(isPermissionIntentQuestion(planQ), true)
    const bridged = buildQuestionPermissionRequest('sess-1', planQ)
    assert.equal(bridged.params.toolCall.title, 'Review implementation plan')
    assert.equal(bridged.params.options[0].kind, 'allow_once')
    assert.equal(bridged.params.options[1].kind, 'reject_once')
    assert.equal(bridged.labelByOptionId.get('opt-0'), 'Approve')

    // Fixed approval intent also uses permission dialog
    assert.equal(
      isPermissionIntentQuestion({
        questions: [
          {
            id: 'perm',
            question: 'Allow access?',
            options: [{ label: 'Allow' }, { label: 'Deny' }],
            intent: { kind: 'approval', approve: 'Allow', reject: 'Deny' },
          },
        ],
      }),
      true,
    )

    // Plain user question without intent must NOT be routed to permission dialog
    assert.equal(
      isPermissionIntentQuestion({
        questions: [
          {
            id: 'poster',
            question: 'What does poster mean?',
            options: [{ label: 'A' }, { label: 'B' }],
          },
        ],
      }),
      false,
    )
  })

  it('builds and parses ACP form elicitation for single-select, multi-select, text, other, and skip', () => {
    const batch = {
      wait: { callId: 'call_ask_1' },
      questions: [
        {
          id: 'poster',
          header: '第3点「海报」',
          question: '这里的海报指哪个？',
          options: [
            { label: '标题区', description: '顶部的标题块' },
            { label: '水印' },
          ],
        },
        {
          id: 'fields',
          header: '展示字段',
          question: '还要显示哪些列？',
          multiSelect: true,
          options: [
            { label: '里程' },
            { label: '工时' },
          ],
        },
        {
          id: 'note',
          question: '有没有其他补充要求？',
        },
      ],
    }

    assert.equal(canElicitUserQuestion(batch), true)
    assert.equal(isPermissionIntentQuestion(batch), false)

    const { params, fields } = buildQuestionElicitationRequest('sess-e1', batch, {
      toolCallId: 'call_ask_1',
    })
    assert.equal(params.mode, 'form')
    assert.equal(params.sessionId, 'sess-e1')
    assert.equal(params.toolCallId, 'call_ask_1')
    assert.equal(params.requestedSchema.type, 'object')
    assert.equal(params.requestedSchema.required, undefined)

    const props = params.requestedSchema.properties
    assert.equal(props.poster.type, 'string')
    assert.equal(props.poster.oneOf.length, 2)
    assert.equal(props.poster.oneOf[0].const, '标题区')
    assert.equal(props.poster.oneOf[0].description, '顶部的标题块')
    assert.equal(props.poster__other.type, 'string')
    assert.equal(props.fields.type, 'array')
    assert.equal(props.fields.items.anyOf.length, 2)
    assert.equal(props.fields__other.type, 'string')
    assert.equal(props.note.type, 'string')

    // Single-select custom text overrides selected; multi-select preserves both; text maps to custom
    const parsedOverride = parseQuestionElicitationResponse(batch, fields, {
      action: 'accept',
      content: {
        poster: '标题区',
        poster__other: '写错了，是海拔',
        fields: ['里程', '工时'],
        fields__other: '海拔时长',
        note: '字体放大',
      },
    })
    assert.deepEqual(parsedOverride, {
      answers: [
        { id: 'poster', selected: [], custom: '写错了，是海拔' },
        { id: 'fields', selected: ['里程', '工时'], custom: '海拔时长' },
        { id: 'note', selected: [], custom: '字体放大' },
      ],
    })

    // Single-select option without custom; blank fields become skipped ({ selected: [] })
    const parsedSelectedAndSkip = parseQuestionElicitationResponse(batch, fields, {
      action: 'accept',
      content: {
        poster: '水印',
        poster__other: '   ',
        fields: [],
        note: '',
      },
    })
    assert.deepEqual(parsedSelectedAndSkip, {
      answers: [
        { id: 'poster', selected: ['水印'] },
        { id: 'fields', selected: [] },
        { id: 'note', selected: [] },
      ],
    })

    // Decline skips the entire batch
    const parsedDecline = parseQuestionElicitationResponse(batch, fields, { action: 'decline' })
    assert.deepEqual(parsedDecline, {
      answers: [
        { id: 'poster', selected: [] },
        { id: 'fields', selected: [] },
        { id: 'note', selected: [] },
      ],
    })

    // Cancel throws
    assert.throws(
      () => parseQuestionElicitationResponse(batch, fields, { action: 'cancel' }),
      /user question cancelled/,
    )
  })

  it('formats Desktop fallback notices in Chinese and English', () => {
    const zhNotice = formatDesktopQuestionFallbackNotice({
      questions: [{ id: 'q1', header: '第3点', question: '这里的海报指哪个？' }],
    })
    assert.match(zhNotice, /DSH\) 桌面端/)
    assert.match(zhNotice, /elicitation/)
    assert.match(zhNotice, /第3点: 这里的海报指哪个？/)

    const enNotice = formatDesktopQuestionFallbackNotice({
      questions: [{ id: 'q1', question: 'Which layout do you prefer?' }],
    })
    assert.match(enNotice, /DSH\) Desktop/)
    assert.match(enNotice, /elicitation/)
    assert.match(enNotice, /Which layout do you prefer\?/)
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
    const { IdeaAcpSession } = await import('../../lib/session.js')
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
