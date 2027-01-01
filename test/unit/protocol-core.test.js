/**
 * Unit tests for codec, content admission, presentation, plan, meta.diffs/ptc-dispatch, and ACP SDK compatibility.
 */

import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { describe, it } from 'node:test'
import {
  decodeSessionListCursor,
  encodeSessionListCursor,
  isAfterSessionListCursor,
  turnEndToStopReason,
} from '../../lib/codec.js'
import {
  createCompactionTracker,
  extractCompactionSummaryBlocks,
} from '../../lib/compaction.js'
import {
  AcpContentError,
  admitAcpPrompt,
  extractPlainSlashCommandLine,
  formatEmbeddedTextResource,
  formatResourceLink,
} from '../../lib/content.js'
import { buildPlanMarkdownUpdate, todosToAcpPlan } from '../../lib/plan.js'
import { buildReplayUpdates } from '../../lib/replay.js'
import {
  buildToolCallUpdate,
  buildToolResultUpdate,
  inferToolKind,
  normalizeDiffs,
  normalizeLocations,
} from '../../lib/presentation.js'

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

describe('DSH 0.3.0-rc.1 meta.diffs fallback & ptc-dispatch bridging', () => {
  it('emits native ACP diff content from event.data.meta.diffs even when presentResult is absent', async () => {
    const { buildToolCallUpdate, buildToolResultUpdate } = await import('../../lib/presentation.js')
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

describe('ACP SDK compatibility (AgentSideConnection fallback)', () => {
  const mockRequestError = {
    invalidParams: (_d, msg) => new Error(msg),
    internalError: (_d, msg) => new Error(msg),
  }

  it('falls back to AgentSideConnection when @agentclientprotocol/sdk does not export agent()', async () => {
    const { apply } = await import('../../index.js')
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
    const { apply } = await import('../../index.js')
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

describe('compaction (compaction/* -> ACP compaction_update)', () => {
  it('extracts only non-empty text summary blocks', () => {
    assert.deepEqual(
      extractCompactionSummaryBlocks([
        { type: 'text', text: 'Summary line 1' },
        { type: 'text', text: '' },
        { type: 'image', data: 'abc' },
        { type: 'text', text: 'Summary line 2' },
      ]),
      [
        { type: 'text', text: 'Summary line 1' },
        { type: 'text', text: 'Summary line 2' },
      ],
    )
    assert.deepEqual(extractCompactionSummaryBlocks(undefined), [])
  })

  it('tracks compaction/start -> compaction/summary -> compaction/end and errors', () => {
    const tracker = createCompactionTracker()
    assert.deepEqual(
      tracker.handleEvent({ type: 'compaction/start', seq: 10, data: { compactionId: 'cmp-1', turn: 1 } }),
      { sessionUpdate: 'compaction_update', compactionId: 'cmp-1', status: 'in_progress' },
    )
    assert.equal(
      tracker.handleEvent({
        type: 'compaction/summary',
        seq: 11,
        data: { compactionId: 'cmp-1', summary: [{ type: 'text', text: 'Kept key decisions.' }] },
      }),
      undefined,
    )
    assert.deepEqual(
      tracker.handleEvent({ type: 'compaction/end', seq: 12, data: { compactionId: 'cmp-1', turn: 1 } }),
      {
        sessionUpdate: 'compaction_update',
        compactionId: 'cmp-1',
        status: 'completed',
        summary: [{ type: 'text', text: 'Kept key decisions.' }],
      },
    )

    // Failed compaction
    assert.deepEqual(
      tracker.handleEvent({ type: 'compaction/start', seq: 20, data: { compactionId: 'cmp-2', turn: null } }),
      { sessionUpdate: 'compaction_update', compactionId: 'cmp-2', status: 'in_progress' },
    )
    assert.deepEqual(
      tracker.handleEvent({
        type: 'compaction/end',
        seq: 21,
        data: { compactionId: 'cmp-2', turn: null, error: new Error('context unchanged') },
      }),
      {
        sessionUpdate: 'compaction_update',
        compactionId: 'cmp-2',
        status: 'failed',
        error: 'context unchanged',
      },
    )
  })

  it('correlates fallback compactionId across start, summary, and end when compactionId is omitted', () => {
    const tracker = createCompactionTracker()
    const started = tracker.handleEvent({ type: 'compaction/start', seq: 30, data: { turn: null } })
    assert.equal(started.sessionUpdate, 'compaction_update')
    assert.equal(started.status, 'in_progress')
    assert.equal(started.compactionId, 'compaction-30')

    assert.equal(
      tracker.handleEvent({
        type: 'compaction/summary',
        seq: 31,
        data: { summary: [{ type: 'text', text: 'Fallback summary.' }] },
      }),
      undefined,
    )

    assert.deepEqual(
      tracker.handleEvent({ type: 'compaction/end', seq: 32, data: { turn: null } }),
      {
        sessionUpdate: 'compaction_update',
        compactionId: 'compaction-30',
        status: 'completed',
        summary: [{ type: 'text', text: 'Fallback summary.' }],
      },
    )
  })
})

describe('plan_update markdown document', () => {
  it('builds plan_update for non-empty markdown and ignores empty content', () => {
    assert.deepEqual(buildPlanMarkdownUpdate('call-plan-1', '# Plan\n\n1. Step'), {
      sessionUpdate: 'plan_update',
      plan: {
        type: 'markdown',
        planId: 'call-plan-1',
        content: '# Plan\n\n1. Step',
      },
    })
    assert.equal(buildPlanMarkdownUpdate('call-plan-1', '   '), undefined)
    assert.equal(buildPlanMarkdownUpdate('call-plan-1', undefined), undefined)
  })

  it('replays exit_plan_mode as plan_update only when includePlanUpdate is true', async () => {
    const events = [
      {
        type: 'tool/call',
        seq: 1,
        time: 1000,
        data: {
          callId: 'tc-plan-1',
          name: 'exit_plan_mode',
          arguments: JSON.stringify({ plan: '# Replay Plan\n\n- Item A' }),
        },
      },
    ]
    const fakeCtx = { get: () => undefined }
    const fakeAgent = { session: { seq: 1, snapshotEvents: () => events } }

    const withoutPlan = await buildReplayUpdates(fakeCtx, fakeAgent, '/ws')
    assert.equal(withoutPlan.some((u) => u.sessionUpdate === 'plan_update'), false)

    const withPlan = await buildReplayUpdates(fakeCtx, fakeAgent, '/ws', { includePlanUpdate: true })
    const planUpdate = withPlan.find((u) => u.sessionUpdate === 'plan_update')
    assert.deepEqual(planUpdate, {
      sessionUpdate: 'plan_update',
      plan: {
        type: 'markdown',
        planId: 'tc-plan-1',
        content: '# Replay Plan\n\n- Item A',
      },
    })
  })
})
