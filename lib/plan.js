/**
 * Bridge DSH's `todo/write` snapshots (`@deepseek-ai/dsh-tool-todo`) to ACP `plan` updates.
 *
 * @module dsh-acp-idea/lib/plan
 */

const VALID_STATUSES = new Set(['pending', 'in_progress', 'completed'])

/**
 * Convert a DSH `todo/write` payload into an ACP `plan` SessionUpdate.
 * @param {Array<{ content?: string, status?: string }> | undefined} todos
 * @returns {{ sessionUpdate: 'plan', entries: Array<{ content: string, priority: 'high' | 'medium' | 'low', status: 'pending' | 'in_progress' | 'completed' }> }}
 */
export function todosToAcpPlan(todos) {
  const entries = []
  if (Array.isArray(todos)) {
    for (const item of todos) {
      if (!item || typeof item.content !== 'string' || item.content.trim().length === 0) continue
      const status = VALID_STATUSES.has(item.status) ? item.status : 'pending'
      entries.push({
        content: item.content,
        priority: status === 'in_progress' ? 'high' : 'medium',
        status,
      })
    }
  }
  return {
    sessionUpdate: 'plan',
    entries,
  }
}

/**
 * Build an ACP `plan_update` notification carrying a Markdown plan document
 * (used when the client advertises `clientCapabilities.plan` and `exit_plan_mode`
 * submits a plan for review).
 *
 * @param {string | undefined} planId
 * @param {unknown} content
 * @returns {{ sessionUpdate: 'plan_update', plan: { type: 'markdown', planId: string, content: string } } | undefined}
 */
export function buildPlanMarkdownUpdate(planId, content) {
  if (typeof content !== 'string' || content.trim().length === 0) return undefined
  const id = typeof planId === 'string' && planId.length > 0 ? planId : 'plan-review'
  return {
    sessionUpdate: 'plan_update',
    plan: {
      type: 'markdown',
      planId: id,
      content,
    },
  }
}
