/**
 * Unit tests for turn isolation, cross-end handoff, session/load concurrency, and permission waterfall priority.
 */

import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { describe, it } from 'node:test'
import { requireDshModuleSync } from '../../lib/dsh-runtime.js'
import { IdeaAcpSession } from '../../lib/session.js'
import { buildQuestionPermissionRequest } from '../../lib/permissions.js'

const makeTestDeps = (acpSdk) => ({
  acp: acpSdk,
  brand: { brandString: (v) => v },
  llm: { errorChain: (e) => (e instanceof Error ? e.message : String(e)) },
  agent: { installModelSelection: () => {} },
  attachment: { isImageAdmissionError: () => false },
  mcpClient: { Config: (c) => c },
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

describe('session/load concurrency & transient Desktop handoff (no false session is already active)', () => {
  it('waits for transient ctx.sessions -> ctx.agents transition and serializes concurrent session/load calls', async () => {
    const { apply } = await import('../../index.js')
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
    const { apply } = await import('../../index.js')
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
  it('supports multiple sequential single-select questions in buildQuestionPermissionRequest', () => {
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
    const first = buildQuestionPermissionRequest('s1', req, 0)
    const second = buildQuestionPermissionRequest('s1', req, 1)
    assert.equal(first.params.toolCall.title, '[1/2] Scope')
    assert.equal(second.params.toolCall.title, '[2/2] Push')
    assert.notEqual(first.params.toolCall.toolCallId, second.params.toolCall.toolCallId)
    assert.equal(first.labelByOptionId.get('opt-0'), 'Current org')
    assert.equal(second.labelByOptionId.get('opt-1'), 'No')
  })

  it('registers approval/request and user-questions/request with { prepend: true }', async () => {
    const { apply } = await import('../../index.js')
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

describe('Desktop workspace auto-attach & autoCreateWorkspace', () => {
  const makeWorkspaceSession = ({ registry, getAutoCreateWorkspace, flush }) => {
    const fakeAgent = {
      status: 'idle',
      session: { id: 'sess-ws-1', seq: 1, header: { cwd: '/workspace/new-project' }, snapshotEvents: () => [] },
    }
    const fakeCtx = {
      get: (name) => (name === 'workspaceRegistry' ? registry : undefined),
      sessions: { flush: flush ?? (async () => {}) },
      logger: { warn() {} },
    }
    const fakeDeps = { llm: { errorChain: (e) => String(e) } }
    return new IdeaAcpSession(
      fakeCtx,
      fakeDeps,
      '/workspace/new-project',
      { agent: fakeAgent, dispose: async () => {} },
      {},
      async () => {},
      undefined,
      { getAutoCreateWorkspace },
    )
  }

  const flushMicrotasks = () => new Promise((r) => setTimeout(r, 15))

  it('does not create a workspace when autoCreateWorkspace is false', async () => {
    let createCalls = 0
    let flushCalls = 0
    const session = makeWorkspaceSession({
      registry: {
        resolveByPath: async () => undefined,
        create: async () => {
          createCalls += 1
          return { attachSession: async () => {} }
        },
      },
      getAutoCreateWorkspace: () => false,
      flush: async () => {
        flushCalls += 1
      },
    })
    session.attachToMatchingDesktopWorkspace()
    await flushMicrotasks()
    assert.equal(createCalls, 0)
    assert.equal(flushCalls, 0)
    assert.equal(session.workspaceAttached, false)
  })

  it('retries and auto-creates a workspace once autoCreateWorkspace is toggled on, then stops repeating', async () => {
    let enabled = false
    const events = []
    let createCalls = 0
    let attachCalls = 0
    const session = makeWorkspaceSession({
      registry: {
        resolveByPath: async () => undefined,
        create: async (path) => {
          createCalls += 1
          events.push(`create:${path}`)
          return {
            attachSession: async (sessionId) => {
              attachCalls += 1
              events.push(`attach:${sessionId}`)
            },
          }
        },
      },
      getAutoCreateWorkspace: () => enabled,
      flush: async () => {
        events.push('flush')
      },
    })

    // Turn 1: disabled
    session.attachToMatchingDesktopWorkspace()
    await flushMicrotasks()
    assert.equal(createCalls, 0)

    // Turn 2: enabled dynamically
    enabled = true
    session.attachToMatchingDesktopWorkspace()
    await flushMicrotasks()
    assert.equal(createCalls, 1)
    assert.equal(attachCalls, 1)
    assert.deepEqual(events, ['create:/workspace/new-project', 'flush', 'attach:sess-ws-1'])
    assert.equal(session.workspaceAttached, true)

    // Turn 3: already attached, should be a no-op
    session.attachToMatchingDesktopWorkspace()
    await flushMicrotasks()
    assert.equal(createCalls, 1)
    assert.equal(attachCalls, 1)
  })

  it('attaches to an existing workspace without calling create even when autoCreateWorkspace is true', async () => {
    let createCalls = 0
    const attached = []
    const session = makeWorkspaceSession({
      registry: {
        resolveByPath: async () => ({
          attachSession: async (id) => attached.push(id),
        }),
        create: async () => {
          createCalls += 1
          return { attachSession: async () => {} }
        },
      },
      getAutoCreateWorkspace: () => true,
    })

    session.attachToMatchingDesktopWorkspace()
    await flushMicrotasks()
    assert.equal(createCalls, 0)
    assert.deepEqual(attached, ['sess-ws-1'])
    assert.equal(session.workspaceAttached, true)
  })

  it('fails soft, clears in-flight state, and stops retrying after registry.create rejects', async () => {
    let createCalls = 0
    let flushCalls = 0
    const session = makeWorkspaceSession({
      registry: {
        resolveByPath: async () => undefined,
        create: async () => {
          createCalls += 1
          throw new Error('ENOENT')
        },
      },
      getAutoCreateWorkspace: () => true,
      flush: async () => {
        flushCalls += 1
      },
    })

    session.attachToMatchingDesktopWorkspace()
    await flushMicrotasks()
    assert.equal(session.workspaceAttached, false)
    assert.equal(session.workspaceAttachFailed, true)
    assert.equal(session.workspaceAttachInFlight, false)
    assert.equal(createCalls, 1)
    assert.equal(flushCalls, 0)

    // Subsequent turn should NOT retry after an actual failure
    session.attachToMatchingDesktopWorkspace()
    await flushMicrotasks()
    assert.equal(createCalls, 1)
    assert.equal(flushCalls, 0)
  })
})

describe('session/fork lifecycle & failure cleanup', () => {
  const setupForkHarness = async ({
    liveSession,
    sessionDataOpen,
    createFromData,
    listProviders,
    listModels,
    persistenceDelete,
    persistenceStat,
  }) => {
    const { apply } = await import('../../index.js')
    const acpSdk = requireDshModuleSync('@agentclientprotocol/sdk')
    const { TransformStream } = await import('node:stream/web')

    const c2s = new TransformStream()
    const s2c = new TransformStream()
    const serverStream = acpSdk.ndJsonStream(s2c.writable, c2s.readable)
    const clientStream = acpSdk.ndJsonStream(c2s.writable, s2c.readable)

    const fakeCtx = {
      agents: {
        get: (id) => (liveSession && id === liveSession.id ? { id, session: liveSession } : undefined),
        createFromData,
      },
      sessions: {
        get: (id) => (liveSession && id === liveSession.id ? liveSession : undefined),
        flush: async () => {},
      },
      sessionPersistence: {
        stat: persistenceStat ?? (async () => ({ header: { id: 'src-1', cwd: resolve('/workspace/project') } })),
        list: async () => [],
        delete: persistenceDelete ?? (async () => {}),
      },
      llm: {
        listProviders: listProviders ?? (() => [{ id: 'deepseek-official', name: 'DeepSeek' }]),
        listModels: listModels ?? (async () => [{ id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash' }]),
        resolveCallConfig: async () => ({
          config: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
          adapterDefaults: {},
        }),
        resolveModel: async () => ({ provider: 'deepseek-official', id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash' }),
        resolveModelInfo: async () => ({ provider: 'deepseek-official', id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash' }),
      },
      logger: { warn() {}, info() {} },
      get: (name) => (name === 'sessionData' && sessionDataOpen ? { open: sessionDataOpen } : undefined),
      on: () => () => {},
      effect: () => {},
    }

    apply(fakeCtx, { stream: serverStream, deps: makeTestDeps(acpSdk) })
    const clientConn = acpSdk
      .client({ name: 'idea-fork-test' })
      .onNotification(acpSdk.methods.client.session.update, () => {})
      .connect(clientStream)

    return { acpSdk, clientConn, close: () => c2s.writable.close() }
  }

  it('prefers liveSession.readonlyView().fork() without calling sessionData.open()', async () => {
    const cwd = resolve('/workspace/project')
    let openCalls = 0
    let forkOpts
    const childData = {
      header: { id: 'child-1', cwd },
      close: async () => {},
    }
    const liveSession = {
      id: 'src-live',
      seq: 3,
      header: { id: 'src-live', cwd },
      readonlyView: () => ({
        header: { id: 'src-live', cwd },
        snapshotEvents: () => [
          { type: 'user/message', seq: 0 },
          { type: 'turn/end', seq: 1 },
        ],
        fork: async (childId, opts) => {
          forkOpts = { childId, opts }
          return { ...childData, header: { id: childId, cwd } }
        },
      }),
    }

    const harness = await setupForkHarness({
      liveSession,
      sessionDataOpen: async () => {
        openCalls += 1
        throw new Error('sessionData.open should not be called for live readonlyView')
      },
      createFromData: async (data, options) => {
        const agent = {
          id: data.header.id,
          status: 'idle',
          session: {
            id: data.header.id,
            seq: 2,
            header: data.header,
            snapshotEvents: () => [{ type: 'user/message', seq: 0, data: { source: { kind: 'user' } } }],
            requestHeader: () => undefined,
          },
          ctx: {},
          model: {
            current: () => ({ provider: 'deepseek-official', model: 'deepseek-v4-flash' }),
            select: () => {},
          },
          whenIdle: async () => {},
        }
        await options.setup({}, agent)
        return { agent, dispose: async () => {} }
      },
    })

    const res = await harness.clientConn.agent.request(harness.acpSdk.methods.agent.session.fork, {
      sessionId: 'src-live',
      cwd,
      mcpServers: [],
    })
    assert.equal(openCalls, 0)
    assert.equal(forkOpts.opts.at, 1)
    assert.ok(forkOpts.opts.signal instanceof AbortSignal)
    assert.equal(res.sessionId, forkOpts.childId)
    await harness.close()
  })

  it('clamps fork boundary to persistedEventCount when opening persisted session data', async () => {
    const cwd = resolve('/workspace/project')
    let forkAt
    const allEvents = [
      { type: 'user/message', seq: 0 },
      { type: 'turn/end', seq: 1 },
      { type: 'turn/end', seq: 2 },
    ]
    const harness = await setupForkHarness({
      sessionDataOpen: async () => ({
        header: { id: 'src-disk', cwd },
        persistedEventCount: 2,
        snapshotEvents: (from = 0, to = allEvents.length) => allEvents.slice(from, to),
        fork: async (childId, opts) => {
          forkAt = opts.at
          return { header: { id: childId, cwd }, close: async () => {} }
        },
        close: async () => {},
      }),
      createFromData: async (data, options) => {
        const agent = {
          id: data.header.id,
          status: 'idle',
          session: {
            id: data.header.id,
            seq: 2,
            header: data.header,
            snapshotEvents: () => [{ type: 'user/message', seq: 0, data: { source: { kind: 'user' } } }],
            requestHeader: () => undefined,
          },
          ctx: {},
          model: {
            current: () => ({ provider: 'deepseek-official', model: 'deepseek-v4-flash' }),
            select: () => {},
          },
          whenIdle: async () => {},
        }
        await options.setup({}, agent)
        return { agent, dispose: async () => {} }
      },
    })

    await harness.clientConn.agent.request(harness.acpSdk.methods.agent.session.fork, {
      sessionId: 'src-disk',
      cwd,
      mcpServers: [],
    })
    assert.equal(forkAt, 1, 'fork boundary must ignore synthetic events at seq >= persistedEventCount')
    await harness.close()
  })

  it('closes childData and deletes orphan childId when createFromData throws', async () => {
    const cwd = resolve('/workspace/project')
    let childClosed = 0
    const deletedIds = []
    let forkedChildId
    const liveSession = {
      id: 'src-fail-create',
      header: { id: 'src-fail-create', cwd },
      readonlyView: () => ({
        header: { id: 'src-fail-create', cwd },
        snapshotEvents: () => [
          { type: 'user/message', seq: 0 },
          { type: 'turn/end', seq: 1 },
        ],
        fork: async (childId) => {
          forkedChildId = childId
          return {
            header: { id: childId, cwd },
            close: async () => {
              childClosed += 1
            },
          }
        },
      }),
    }

    const harness = await setupForkHarness({
      liveSession,
      createFromData: async () => {
        throw new Error('boom in createFromData')
      },
      persistenceDelete: async (id) => {
        deletedIds.push(id)
      },
    })

    await assert.rejects(
      () =>
        harness.clientConn.agent.request(harness.acpSdk.methods.agent.session.fork, {
          sessionId: 'src-fail-create',
          cwd,
          mcpServers: [],
        }),
      /boom in createFromData|Internal error/,
    )
    assert.equal(childClosed, 1, 'childData.close() must be called when createFromData fails')
    assert.deepEqual(deletedIds, [forkedChildId], 'orphan childId must be deleted from persistence')
    await harness.close()
  })

  it('closes record and deletes orphan childId when activation fails after IdeaAcpSession.fork', async () => {
    const cwd = resolve('/workspace/project')
    let disposed = 0
    const deletedIds = []
    let forkedChildId
    let forked = false
    const liveSession = {
      id: 'src-fail-activate',
      header: { id: 'src-fail-activate', cwd },
      readonlyView: () => ({
        header: { id: 'src-fail-activate', cwd },
        snapshotEvents: () => [
          { type: 'user/message', seq: 0 },
          { type: 'turn/end', seq: 1 },
        ],
        fork: async (childId) => {
          forkedChildId = childId
          forked = true
          return {
            header: { id: childId, cwd },
            close: async () => {},
          }
        },
      }),
    }

    const harness = await setupForkHarness({
      liveSession,
      listProviders: () => {
        // Succeed before fork, fail during post-fork record.configOptions()
        if (forked) throw new Error('boom in configOptions')
        return [{ id: 'deepseek-official', name: 'DeepSeek' }]
      },
      createFromData: async (data, options) => {
        const agent = {
          id: data.header.id,
          status: 'idle',
          session: {
            id: data.header.id,
            seq: 2,
            header: data.header,
            snapshotEvents: () => [{ type: 'user/message', seq: 0, data: { source: { kind: 'user' } } }],
            requestHeader: () => undefined,
          },
          ctx: {},
          model: {
            current: () => ({ provider: 'deepseek-official', model: 'deepseek-v4-flash' }),
            select: () => {},
          },
          whenIdle: async () => {},
        }
        await options.setup({}, agent)
        return {
          agent,
          dispose: async () => {
            disposed += 1
          },
        }
      },
      persistenceDelete: async (id) => {
        deletedIds.push(id)
      },
    })

    await assert.rejects(
      () =>
        harness.clientConn.agent.request(harness.acpSdk.methods.agent.session.fork, {
          sessionId: 'src-fail-activate',
          cwd,
          mcpServers: [],
        }),
      /boom in configOptions|Internal error/,
    )
    assert.equal(disposed, 1, 'record.close() must dispose the forked agent when activation fails')
    assert.ok(deletedIds.includes(forkedChildId), 'orphan childId must be deleted even though inherited events mark hasUserActivity() true')
    await harness.close()
  })
})

describe('slash-command abort & concurrency hardening', () => {
  const makeSlashSession = (fakeAgent, waitForMcpReady) => {
    const acpSdk = requireDshModuleSync('@agentclientprotocol/sdk')
    const fakeCtx = {
      get: (name) =>
        name === 'commands'
          ? {
              get: () => ({ name: 'compact' }),
              execute: async () => ({ ok: true, message: 'done' }),
            }
          : undefined,
      logger: { warn() {} },
    }
    const fakeDeps = { acp: acpSdk, llm: { errorChain: (e) => String(e) } }
    const session = new IdeaAcpSession(
      fakeCtx,
      fakeDeps,
      '/workspace',
      { agent: fakeAgent, dispose: async () => {} },
      {},
      async () => {},
    )
    session.waitForMcpReady = waitForMcpReady
    return session
  }

  it('returns cancelled when requestSignal aborts while waiting for MCP servers before slash command', async () => {
    const controller = new AbortController()
    const fakeAgent = {
      status: 'idle',
      inbox: { nextTurn: [], nextStep: [] },
      session: { id: 'sess-slash-abort', seq: 0, header: { cwd: '/workspace' }, snapshotEvents: () => [] },
    }
    const session = makeSlashSession(fakeAgent, async (signal) => {
      await new Promise((_, reject) => {
        signal.addEventListener('abort', () => {
          const err = new Error('aborted')
          err.name = 'AbortError'
          reject(err)
        }, { once: true })
        setTimeout(() => controller.abort(errAbort()), 10)
      })
    })
    const errAbort = () => {
      const e = new Error('cancelled')
      e.name = 'AbortError'
      return e
    }

    const res = await session.prompt({ prompt: [{ type: 'text', text: '/compact' }] }, false, controller.signal)
    assert.deepEqual(res, { stopReason: 'cancelled' })
    assert.equal(session.inflight, undefined)
  })

  it('throws invalidParams when Desktop becomes busy during MCP wait before slash command', async () => {
    const fakeAgent = {
      status: 'idle',
      inbox: { nextTurn: [], nextStep: [] },
      session: { id: 'sess-slash-busy', seq: 0, header: { cwd: '/workspace' }, snapshotEvents: () => [] },
    }
    const session = makeSlashSession(fakeAgent, async () => {
      // Simulate Desktop starting a turn concurrently during MCP wait.
      fakeAgent.status = 'running'
    })

    await assert.rejects(
      () => session.prompt({ prompt: [{ type: 'text', text: '/compact' }] }, false, new AbortController().signal),
      (err) => err?.code === -32602 && /DSH Desktop/.test(String(err?.data?.details ?? err?.message)),
    )
    assert.equal(session.inflight, undefined)
  })
})
