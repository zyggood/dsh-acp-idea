/**
 * Enhanced interactive permissions & user-questions bridge for JetBrains IDEA:
 * - `approval/request` -> `session/request_permission` with 4 options
 *   (`allow_once`, `allow_always`, `reject_once`, `reject_always`), per-session memory,
 *   and rich `toolCall` context (title, kind, locations, diff/reason).
 * - `user-questions/request` (including `exit_plan_mode`'s `plan-review` intent!) ->
 *   `session/request_permission` so Plan Mode approval and single-select questions
 *   work natively inside IntelliJ IDEA's permission dialog.
 *
 * @module dsh-acp-idea/lib/permissions
 */

import { inferToolKind } from './presentation.js'

/**
 * Per-session approval memory (`allow_always` / `reject_always`).
 */
export class SessionPermissionMemory {
  alwaysAllow = new Set()
  alwaysReject = new Set()

  /**
   * @param {string} toolName
   * @returns {'allowed-once' | 'rejected' | undefined}
   */
  check(toolName) {
    if (this.alwaysAllow.has(toolName)) return 'allowed-once'
    if (this.alwaysReject.has(toolName)) return 'rejected'
    return undefined
  }

  /**
   * Record a user's permission choice and return the DSH `ApprovalOutcome`.
   * @param {string} toolName
   * @param {{ outcome: 'cancelled' } | { outcome: 'selected', optionId: string }} outcome
   * @returns {'allowed-once' | 'rejected' | 'cancelled'}
   */
  applyOutcome(toolName, outcome) {
    if (!outcome || outcome.outcome === 'cancelled') return 'cancelled'
    switch (outcome.optionId) {
      case 'allow-once':
        return 'allowed-once'
      case 'allow-always':
        this.alwaysReject.delete(toolName)
        this.alwaysAllow.add(toolName)
        return 'allowed-once'
      case 'reject-always':
        this.alwaysAllow.delete(toolName)
        this.alwaysReject.add(toolName)
        return 'rejected'
      case 'reject-once':
      default:
        return 'rejected'
    }
  }
}

/**
 * Build the 4 standard ACP permission options for a tool approval prompt.
 * @param {string} toolName
 * @returns {Array<{ optionId: string, name: string, kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always' }>}
 */
export function buildToolPermissionOptions(toolName) {
  return [
    { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
    { optionId: 'allow-always', name: `Always allow "${toolName}" (session)`, kind: 'allow_always' },
    { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
    { optionId: 'reject-always', name: `Always reject "${toolName}" (session)`, kind: 'reject_always' },
  ]
}

/**
 * Build a rich ACP `RequestPermissionRequest` for a DSH `approval/request`.
 * @param {string} sessionId
 * @param {{ toolName: string, callId?: string, reason?: string, displayReason?: { en?: string } }} request
 * @param {any | undefined} callRecord - enriched tool-call record from `presentation.js`.
 */
export function buildApprovalPermissionRequest(sessionId, request, callRecord) {
  const toolName = request.toolName
  const callId = request.callId ?? `approval-${Date.now()}`
  const reason = request.displayReason?.en ?? request.reason
  const baseTitle = callRecord?.title ?? toolName
  const title = reason ? `${baseTitle} — ${reason}` : baseTitle

  const toolCall = {
    toolCallId: callId,
    name: toolName,
    title,
    kind: callRecord?.kind ?? inferToolKind(toolName),
    status: 'pending',
    ...(callRecord?.locations ? { locations: callRecord.locations } : {}),
    ...(Array.isArray(callRecord?.content) && callRecord.content.length > 0
      ? { content: callRecord.content }
      : reason
        ? { content: [{ type: 'content', content: { type: 'text', text: reason } }] }
        : {}),
    ...(callRecord?.args !== undefined ? { rawInput: callRecord.args } : {}),
  }

  return {
    sessionId,
    toolCall,
    options: buildToolPermissionOptions(toolName),
  }
}

/**
 * Check whether a DSH `user-questions/request` can be natively answered through
 * ACP `session/request_permission` (specifically `plan-review` from `exit_plan_mode`
 * and one or more single-select multiple-choice questions).
 *
 * @param {any} request
 * @returns {boolean}
 */
export function canBridgeUserQuestion(request) {
  const questions = request?.questions
  if (!Array.isArray(questions) || questions.length === 0) return false
  return questions.every(
    (q) => q && q.multiSelect !== true && Array.isArray(q.options) && q.options.length >= 2,
  )
}

/**
 * Translate one single-select question from a DSH `user-questions/request` into an ACP
 * `RequestPermissionRequest` plus a reverse lookup map `optionId -> option.label`.
 *
 * @param {string} sessionId
 * @param {any} request
 * @param {number} [questionIndex=0]
 * @returns {{ params: any, labelByOptionId: Map<string, string>, questionId: string }}
 */
export function buildQuestionPermissionRequest(sessionId, request, questionIndex = 0) {
  const total = Array.isArray(request?.questions) ? request.questions.length : 1
  const q = request.questions[questionIndex]
  const isPlanReview = q.intent?.kind === 'plan-review'
  const approveLabel = isPlanReview ? q.intent.approve : undefined
  const baseCallId = q.intent?.callId ?? request.wait?.callId ?? `question-${q.id}`
  const callId = total > 1 ? `${baseCallId}-${q.id ?? questionIndex}` : baseCallId

  const labelByOptionId = new Map()
  const options = q.options.map((opt, index) => {
    const optionId = `opt-${index}`
    labelByOptionId.set(optionId, opt.label)
    let kind = 'allow_once'
    if (isPlanReview) {
      kind = opt.label === approveLabel ? 'allow_once' : 'reject_once'
    } else if (/^(no|reject|deny|cancel|decline|keep planning)/i.test(opt.label.trim())) {
      kind = 'reject_once'
    }
    const name = opt.description ? `${opt.label} — ${opt.description}` : opt.label
    return { optionId, name, kind }
  })

  const bodyParts = []
  if (q.question) bodyParts.push(q.question)
  if (q.detail) bodyParts.push(q.detail)
  const contentText = bodyParts.join('\n\n')
  const rawTitle = isPlanReview ? 'Review implementation plan' : q.header || q.question || 'User input required'
  const title = total > 1 ? `[${questionIndex + 1}/${total}] ${rawTitle}` : rawTitle

  const params = {
    sessionId,
    toolCall: {
      toolCallId: callId,
      title,
      kind: isPlanReview ? 'switch_mode' : 'other',
      status: 'pending',
      ...(contentText
        ? { content: [{ type: 'content', content: { type: 'text', text: contentText } }] }
        : {}),
    },
    options,
  }

  return { params, labelByOptionId, questionId: q.id }
}
