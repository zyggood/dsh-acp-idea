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
 * Check whether a DSH `user-questions/request` represents a permission-style intent
 * (`plan-review` from `exit_plan_mode` or fixed `approval` card) that maps cleanly
 * onto ACP `session/request_permission`.
 *
 * @param {any} request
 * @returns {boolean}
 */
export function isPermissionIntentQuestion(request) {
  const questions = request?.questions
  if (!Array.isArray(questions) || questions.length === 0) return false
  return questions.every(
    (q) =>
      q &&
      q.multiSelect !== true &&
      Array.isArray(q.options) &&
      q.options.length >= 2 &&
      (q.intent?.kind === 'plan-review' || q.intent?.kind === 'approval'),
  )
}

/**
 * Check whether a DSH `user-questions/request` can be answered through ACP
 * `elicitation/create` (`mode: "form"`). Handles single-select, multi-select,
 * open-ended questions without options, and multi-question batches.
 *
 * @param {any} request
 * @returns {boolean}
 */
export function canElicitUserQuestion(request) {
  const questions = request?.questions
  if (!Array.isArray(questions) || questions.length === 0) return false
  return questions.every(
    (q) =>
      q &&
      typeof q.id === 'string' &&
      q.id.length > 0 &&
      typeof q.question === 'string' &&
      q.question.length > 0,
  )
}

const CJK_RE = /[\u3400-\u9fff]/

function hasCjk(text) {
  return typeof text === 'string' && CJK_RE.test(text)
}

function isRequestChinese(request) {
  const questions = Array.isArray(request?.questions) ? request.questions : []
  return questions.some((q) => hasCjk(q?.header) || hasCjk(q?.question) || hasCjk(q?.detail))
}

function claimUniqueKey(usedKeys, preferred) {
  let candidate = preferred
  let suffix = 1
  while (usedKeys.has(candidate)) {
    candidate = `${preferred}_${suffix}`
    suffix += 1
  }
  usedKeys.add(candidate)
  return candidate
}

/**
 * Build an ACP `elicitation/create` (`mode: "form"`) request for a DSH
 * `user-questions/request`. All fields are optional so the user may skip any
 * question or fill only the "Other" free-text companion field.
 *
 * @param {string} sessionId
 * @param {any} request
 * @param {{ toolCallId?: string }} [options]
 * @returns {{ params: any, fields: Array<{ id: string, kind: 'single' | 'multi' | 'text', choiceKey?: string, customKey?: string, textKey?: string }> }}
 */
export function buildQuestionElicitationRequest(sessionId, request, options = {}) {
  const questions = Array.isArray(request?.questions) ? request.questions : []
  const total = questions.length
  const isZh = isRequestChinese(request)
  const usedKeys = new Set()
  const properties = {}
  const fields = []

  // Reserve primary question keys first so companion `__other` keys never collide with another question id.
  const choiceKeys = questions.map((q, i) => {
    const base = typeof q?.id === 'string' && q.id.length > 0 ? q.id : `q_${i}`
    return claimUniqueKey(usedKeys, base)
  })

  for (let i = 0; i < total; i += 1) {
    const q = questions[i]
    const prefix = total > 1 ? `[${i + 1}/${total}] ` : ''
    const choiceKey = choiceKeys[i]
    const fieldTitle = q.header ? `${prefix}${q.header}` : `${prefix}${q.question}`
    const fieldDescParts = []
    if (q.header && q.question) fieldDescParts.push(q.question)
    if (q.detail) fieldDescParts.push(q.detail)
    const fieldDesc = fieldDescParts.join('\n\n')
    const hasOptions = Array.isArray(q.options) && q.options.length > 0

    if (hasOptions) {
      const enumOptions = q.options.map((opt) => ({
        const: opt.label,
        title: opt.label,
        ...(opt.description ? { description: opt.description } : {}),
      }))

      if (q.multiSelect === true) {
        properties[choiceKey] = {
          type: 'array',
          title: fieldTitle,
          ...(fieldDesc ? { description: fieldDesc } : {}),
          items: { anyOf: enumOptions },
        }
      } else {
        properties[choiceKey] = {
          type: 'string',
          title: fieldTitle,
          ...(fieldDesc ? { description: fieldDesc } : {}),
          oneOf: enumOptions,
        }
      }

      const customKey = claimUniqueKey(usedKeys, `${choiceKey}__other`)
      const otherLabel = isZh ? '其他（自定义输入）' : 'Other (custom answer)'
      const otherTitle = q.header ? `${prefix}${q.header} — ${otherLabel}` : `${prefix}${otherLabel}`
      const otherDesc = isZh
        ? '可选：如果以上选项都不合适，可直接输入你的回答；留空则使用上面选项，都不填则跳过本题。'
        : 'Optional: type a custom answer if none of the options fit; leave blank to use the selection above, or leave both blank to skip.'
      properties[customKey] = {
        type: 'string',
        title: otherTitle,
        description: otherDesc,
      }

      fields.push({
        id: q.id,
        kind: q.multiSelect === true ? 'multi' : 'single',
        choiceKey,
        customKey,
      })
    } else {
      properties[choiceKey] = {
        type: 'string',
        title: fieldTitle,
        ...(fieldDesc ? { description: fieldDesc } : {}),
      }
      fields.push({
        id: q.id,
        kind: 'text',
        textKey: choiceKey,
      })
    }
  }

  let message
  if (total === 1) {
    const q = questions[0]
    message =
      [q?.question, q?.detail].filter(Boolean).join('\n\n') || q?.header || 'Please answer the question'
  } else {
    message = questions
      .map((q, i) => `${i + 1}. ${q.header ? `${q.header}: ${q.question}` : q.question}`)
      .join('\n')
  }

  const schemaTitle =
    total === 1
      ? questions[0]?.header || (isZh ? '提问' : 'Question')
      : isZh
        ? `提问（共 ${total} 题）`
        : `Questions (${total})`

  const toolCallId =
    typeof options?.toolCallId === 'string' && options.toolCallId.length > 0
      ? options.toolCallId
      : undefined

  const params = {
    mode: 'form',
    sessionId,
    ...(toolCallId ? { toolCallId } : {}),
    message,
    requestedSchema: {
      type: 'object',
      title: schemaTitle,
      properties,
    },
  }

  return { params, fields }
}

/**
 * Parse an ACP `elicitation/create` response into a DSH `AskUserQuestionAnswer`.
 *
 * - `accept`: maps each field according to DSH semantics:
 *   - single-select: non-empty `custom` overrides `selected` and sets `selected: []`.
 *   - multi-select: `custom` supplements `selected`.
 *   - open-ended text: non-empty text maps to `custom` with `selected: []`.
 *   - blank field: `{ id, selected: [] }` (skipped).
 * - `decline`: returns all questions as skipped (`selected: []`).
 * - `cancel` (or missing response): throws `'user question cancelled'`.
 *
 * @param {any} request
 * @param {Array<{ id: string, kind: 'single' | 'multi' | 'text', choiceKey?: string, customKey?: string, textKey?: string }>} fields
 * @param {any} response
 * @returns {{ answers: Array<{ id: string, selected: string[], custom?: string }> }}
 */
export function parseQuestionElicitationResponse(_request, fields, response) {
  if (!response || response.action === 'cancel') {
    throw new Error('user question cancelled')
  }
  if (response.action === 'decline') {
    return {
      answers: fields.map((f) => ({ id: f.id, selected: [] })),
    }
  }
  if (response.action === 'accept') {
    const content = response.content && typeof response.content === 'object' ? response.content : {}
    const answers = fields.map((f) => {
      if (f.kind === 'text') {
        const text = typeof content[f.textKey] === 'string' ? content[f.textKey].trim() : ''
        return text.length > 0 ? { id: f.id, selected: [], custom: text } : { id: f.id, selected: [] }
      }
      if (f.kind === 'single') {
        const custom = typeof content[f.customKey] === 'string' ? content[f.customKey].trim() : ''
        if (custom.length > 0) {
          return { id: f.id, selected: [], custom }
        }
        const picked =
          typeof content[f.choiceKey] === 'string' && content[f.choiceKey].length > 0
            ? [content[f.choiceKey]]
            : []
        return { id: f.id, selected: picked }
      }
      const picked = Array.isArray(content[f.choiceKey])
        ? content[f.choiceKey].filter((v) => typeof v === 'string' && v.length > 0)
        : []
      const custom = typeof content[f.customKey] === 'string' ? content[f.customKey].trim() : ''
      return custom.length > 0
        ? { id: f.id, selected: picked, custom }
        : { id: f.id, selected: picked }
    })
    return { answers }
  }
  throw new Error(`unexpected elicitation action: ${response.action}`)
}

/**
 * Format a short notice displayed in IDEA when the ACP client does not support
 * `elicitation.form` and the question is delegated to DSH Desktop UI.
 *
 * @param {any} request
 * @returns {string}
 */
export function formatDesktopQuestionFallbackNotice(request) {
  const questions = Array.isArray(request?.questions) ? request.questions : []
  const isZh = isRequestChinese(request)
  const heading = isZh
    ? '> 当前 IDEA / ACP 客户端不支持原生表单提问（`elicitation`），请在 **DeepSeek Harness (DSH) 桌面端** 中查看并回答以下问题：'
    : '> This IDEA / ACP client does not support interactive question forms (`elicitation`). Please answer in **DeepSeek Harness (DSH) Desktop**:'
  const lines = questions
    .map((q) => {
      const label = q?.header && q?.question ? `${q.header}: ${q.question}` : q?.question || q?.header || ''
      return label.trim()
    })
    .filter(Boolean)
    .map((text) => `> - ${text}`)
  return [heading, ...lines].join('\n') + '\n\n'
}

/**
 * Check whether a DSH `user-questions/request` can be natively answered through
 * ACP `session/request_permission` (single-select multiple-choice questions).
 * Note: `connection.js` uses `isPermissionIntentQuestion` for permission-dialog
 * routing and `canElicitUserQuestion` for ACP form elicitation.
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
