/**
 * Bridge DSH `compaction/*` session events onto ACP `compaction_update`
 * notifications (`in_progress` -> `completed` / `failed`).
 *
 * ACP requires `compaction_update` to be emitted ONLY when the client
 * advertises `clientCapabilities.session.compaction`, and only attaches a
 * non-empty `summary` on the terminal `completed` update.
 *
 * @module dsh-acp-idea/lib/compaction
 */

/**
 * Extract displayable ACP text content blocks from a DSH `compaction/summary`
 * event's `summary` array.
 *
 * @param {unknown} summary
 * @returns {Array<{ type: 'text', text: string }>}
 */
export function extractCompactionSummaryBlocks(summary) {
  if (!Array.isArray(summary)) return []
  const blocks = []
  for (const block of summary) {
    if (block?.type === 'text' && typeof block.text === 'string' && block.text.length > 0) {
      blocks.push({ type: 'text', text: block.text })
    }
  }
  return blocks
}

/**
 * Create a per-session tracker that folds DSH `compaction/start`,
 * `compaction/summary`, and `compaction/end` events into ACP
 * `compaction_update` payloads.
 *
 * @returns {{ handleEvent: (event: any) => any | undefined }}
 */
export function createCompactionTracker() {
  /** @type {Map<string, Array<{ type: 'text', text: string }>>} */
  const summariesById = new Map()
  /** @type {string | undefined} */
  let activeFallbackId

  return {
    handleEvent(event) {
      if (!event || typeof event !== 'object') return undefined

      if (event.type === 'compaction/start') {
        const hasExplicitId =
          typeof event.data?.compactionId === 'string' && event.data.compactionId.length > 0
        const compactionId = hasExplicitId
          ? event.data.compactionId
          : `compaction-${event.seq ?? Date.now()}`
        activeFallbackId = hasExplicitId ? undefined : compactionId
        return {
          sessionUpdate: 'compaction_update',
          compactionId,
          status: 'in_progress',
        }
      }

      if (event.type === 'compaction/summary') {
        const compactionId =
          typeof event.data?.compactionId === 'string' && event.data.compactionId.length > 0
            ? event.data.compactionId
            : activeFallbackId
        if (typeof compactionId === 'string' && compactionId.length > 0) {
          const blocks = extractCompactionSummaryBlocks(event.data?.summary)
          if (blocks.length > 0) {
            summariesById.set(compactionId, blocks)
          }
        }
        return undefined
      }

      if (event.type === 'compaction/end') {
        const compactionId =
          typeof event.data?.compactionId === 'string' && event.data.compactionId.length > 0
            ? event.data.compactionId
            : (activeFallbackId ?? `compaction-${event.seq ?? Date.now()}`)
        if (compactionId === activeFallbackId) {
          activeFallbackId = undefined
        }
        const summary = summariesById.get(compactionId)
        summariesById.delete(compactionId)

        if (event.data?.error !== undefined && event.data?.error !== null) {
          const errorMsg =
            typeof event.data.error === 'string'
              ? event.data.error
              : typeof event.data.error.message === 'string'
                ? event.data.error.message
                : String(event.data.error)
          return {
            sessionUpdate: 'compaction_update',
            compactionId,
            status: 'failed',
            error: errorMsg,
          }
        }

        return {
          sessionUpdate: 'compaction_update',
          compactionId,
          status: 'completed',
          ...(summary && summary.length > 0 ? { summary } : {}),
        }
      }

      return undefined
    },
  }
}
