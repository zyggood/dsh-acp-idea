/**
 * Unit tests for local Markdown image link projection onto file: URLs.
 */

import assert from 'node:assert/strict'
import { join, resolve } from 'node:path'
import { describe, it } from 'node:test'
import { IdeaAcpSession } from '../../lib/session.js'
import { createLocalImageLinkRewriter, rewriteLocalImageLinks } from '../../lib/local-image-links.js'
import { buildReplayUpdates } from '../../lib/replay.js'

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
