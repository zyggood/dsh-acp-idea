/**
 * Session history replay (`session/load`) and session metadata enrichment
 * (`session/list` with `title` and `updatedAt`) for JetBrains IntelliJ IDEA.
 *
 * @module dsh-acp-idea/lib/replay
 */

import { dshBlockToAcp } from './content.js'
import { todosToAcpPlan } from './plan.js'
import { buildToolCallUpdate, buildToolResultUpdate } from './presentation.js'

/**
 * Extract lightweight `title` and `updatedAtMs` metadata for a persisted session
 * so IntelliJ IDEA's session history list displays meaningful titles and timestamps.
 *
 * Uses `sessionProjectionCache` when available (O(1) memory/cache lookup), falling
 * back to `header.createdAt` if no cached/stored title is present.
 *
 * @param {any} ctx
 * @param {{ header: { id: string, cwd?: string, createdAt: number } }} snapshot
 * @returns {Promise<{ title?: string, updatedAtMs: number }>}
 */
export async function readPersistedSessionMeta(ctx, snapshot) {
  const header = snapshot.header
  let title
  let updatedAtMs = typeof header.createdAt === 'number' ? header.createdAt : 0

  // 1. Check live session first (if active in-process, e.g. via sessionTitle service).
  const liveSession = ctx.get?.('sessions')?.get?.(header.id)
  if (liveSession) {
    try {
      const liveTitle = ctx.get?.('sessionTitle')?.get?.(liveSession)?.title
      if (typeof liveTitle === 'string' && liveTitle.trim().length > 0) {
        title = liveTitle.trim()
      }
    } catch {
      // ignore
    }
    const lastEvent = liveSession.snapshotEvents?.(Math.max(0, liveSession.seq - 1), liveSession.seq)?.[0]
    if (typeof lastEvent?.time === 'number' && lastEvent.time > updatedAtMs) {
      updatedAtMs = lastEvent.time
    }
    return { ...(title ? { title } : {}), updatedAtMs }
  }

  // 2. Try persisted projection cache (fast path — avoids full JSONL scan).
  const projCache = ctx.get?.('sessionProjectionCache')
  if (projCache && typeof projCache.get === 'function') {
    try {
      const cached = projCache.get(header)
      const cachedTitle = cached?.state?.title?.title ?? cached?.rows?.title?.title
      if (typeof cachedTitle === 'string' && cachedTitle.trim().length > 0) {
        title = cachedTitle.trim()
      }
      if (typeof cached?.updatedAt === 'number' && cached.updatedAt > updatedAtMs) {
        updatedAtMs = cached.updatedAt
      }
    } catch {
      // ignore cache miss/errors
    }
  }

  // 3. Lightweight tail/header scan via persistence read handle if title is still missing.
  if (title === undefined) {
    const persistence = ctx.get?.('sessionPersistence')
    if (persistence && typeof persistence.open === 'function') {
      let handle
      try {
        handle = await persistence.open(header.id, 'read')
        const readResult = await handle.read?.(0)
        const events = readResult?.events ?? []
        for (const ev of events) {
          if (typeof ev?.time === 'number' && ev.time > updatedAtMs) {
            updatedAtMs = ev.time
          }
          if (ev?.type === 'session/title' && typeof ev.data?.title === 'string' && ev.data.title.trim()) {
            title = ev.data.title.trim()
          }
        }
        // Fallback: first user prompt snippet if no `session/title` event was ever logged.
        if (title === undefined) {
          for (const ev of events) {
            if (ev?.type === 'user/message' && ev.data?.source?.kind === 'user') {
              const text = (ev.data.content ?? [])
                .filter((b) => b?.type === 'text' && typeof b.text === 'string')
                .map((b) => b.text)
                .join(' ')
                .replace(/\s+/g, ' ')
                .trim()
              if (text.length > 0) {
                title = text.length > 60 ? `${text.slice(0, 57)}...` : text
                break
              }
            }
          }
        }
      } catch {
        // fail-soft on metadata scan
      } finally {
        try {
          await handle?.close?.()
        } catch {
          // ignore
        }
      }
    }
  }

  return { ...(title ? { title } : {}), updatedAtMs }
}

/**
 * Build the ordered list of ACP `SessionUpdate`s replaying a restored DSH session's
 * durable event log for `session/load`.
 *
 * Replays:
 * - User messages (`user_message_chunk`)
 * - Assistant thoughts & text/images (`agent_thought_chunk`, `agent_message_chunk`)
 * - Tool calls & results (`tool_call`, `tool_call_update` with full Diffs & Locations!)
 * - Latest todo list (`plan`)
 * - Latest session title (`session_info_update`)
 *
 * @param {any} ctx
 * @param {any} agent
 * @param {string | undefined} cwd
 * @returns {Promise<Array<any>>}
 */
export async function buildReplayUpdates(ctx, agent, cwd) {
  const session = agent.session
  const events = session.snapshotEvents(0, session.seq)
  const updates = []
  const callRecords = new Map()
  let latestTodos
  let latestTitle
  let latestTime

  for (const event of events) {
    if (typeof event.time === 'number') latestTime = event.time

    if (event.type === 'user/message') {
      // Only replay real human user messages — never internal notices/system context injections.
      if (event.data?.source?.kind !== 'user') continue
      for (const block of event.data.content ?? []) {
        const acpBlock = await dshBlockToAcp(ctx, block, { strictImages: false })
        if (acpBlock !== undefined) {
          updates.push({
            sessionUpdate: 'user_message_chunk',
            ...(event.data.id ? { messageId: event.data.id } : {}),
            content: acpBlock,
          })
        }
      }
      continue
    }

    if (event.type === 'assistant/message') {
      const msg = event.data?.message
      if (!msg) continue
      for (const block of msg.content ?? []) {
        if (block.type === 'reasoning') {
          if (block.text && block.text.length > 0) {
            updates.push({
              sessionUpdate: 'agent_thought_chunk',
              ...(msg.id ? { messageId: msg.id } : {}),
              content: { type: 'text', text: block.text },
            })
          }
          continue
        }
        const acpBlock = await dshBlockToAcp(ctx, block, { strictImages: false })
        if (acpBlock !== undefined) {
          updates.push({
            sessionUpdate: 'agent_message_chunk',
            ...(msg.id ? { messageId: msg.id } : {}),
            content: acpBlock,
          })
        }
      }
      continue
    }

    if (event.type === 'tool/call') {
      const { update, record } = await buildToolCallUpdate(ctx, agent, cwd, event, { strictImages: false })
      callRecords.set(record.callId, record)
      updates.push(update)
      continue
    }

    if (event.type === 'tool/result') {
      const callId = event.data?.message?.toolCallId
      const callRecord = callId ? callRecords.get(callId) : undefined
      const update = await buildToolResultUpdate(ctx, agent, cwd, callRecord, event, { strictImages: false })
      updates.push(update)
      continue
    }

    if (event.type === 'todo/write') {
      latestTodos = event.data?.todos
      continue
    }

    if (event.type === 'session/title' && typeof event.data?.title === 'string') {
      latestTitle = event.data.title
    }
  }

  if (latestTodos !== undefined) {
    updates.push(todosToAcpPlan(latestTodos))
  }

  if (latestTitle !== undefined) {
    updates.push({
      sessionUpdate: 'session_info_update',
      title: latestTitle,
      ...(latestTime !== undefined ? { updatedAt: new Date(latestTime).toISOString() } : {}),
    })
  }

  return updates
}
