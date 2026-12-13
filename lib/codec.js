/**
 * Pure ACP/DSH codec utilities: stop-reason mapping, pagination cursors,
 * workspace validation, and physical directory identity.
 *
 * @module dsh-acp-idea/lib/codec
 */

import { Buffer } from 'node:buffer'
import { realpath } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'

/**
 * Map a DSH turn end reason to the ACP `StopReason` vocabulary.
 * @param {{ kind?: string } | undefined} reason
 * @returns {'end_turn' | 'max_tokens' | 'cancelled'}
 */
export function turnEndToStopReason(reason) {
  switch (reason?.kind) {
    case 'completed':
      return 'end_turn'
    case 'max-tokens':
      return 'max_tokens'
    case 'interrupted':
      return 'cancelled'
    case 'aborted':
    case 'blocked':
    case 'error':
    default:
      return 'end_turn'
  }
}

/**
 * Compare opaque session ids by stable UTF-8 byte order.
 * @param {string} left
 * @param {string} right
 * @returns {number}
 */
export function compareSessionIds(left, right) {
  return Buffer.compare(Buffer.from(left), Buffer.from(right))
}

/**
 * Encode a session-list continuation cursor.
 * @param {{ updatedAtMs: number, sessionId: string }} entry
 * @returns {string}
 */
export function encodeSessionListCursor(entry) {
  return Buffer.from(JSON.stringify([entry.updatedAtMs, entry.sessionId]), 'utf8').toString('base64url')
}

/**
 * Decode and strictly validate a session-list continuation cursor.
 * @param {string | null | undefined} value
 * @returns {{ updatedAtMs: number, sessionId: string } | undefined}
 */
export function decodeSessionListCursor(value) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new Error('session/list cursor is invalid')
  }
  try {
    const decoded = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'))
    const updatedAtMs = Array.isArray(decoded) ? decoded[0] : undefined
    const sessionId = Array.isArray(decoded) ? decoded[1] : undefined
    if (
      !Array.isArray(decoded) ||
      decoded.length !== 2 ||
      typeof updatedAtMs !== 'number' ||
      !Number.isSafeInteger(updatedAtMs) ||
      updatedAtMs < 0 ||
      typeof sessionId !== 'string' ||
      sessionId.length === 0
    ) {
      throw new Error('invalid cursor fields')
    }
    if (Buffer.from(JSON.stringify(decoded), 'utf8').toString('base64url') !== value) {
      throw new Error('non-canonical cursor')
    }
    return { updatedAtMs, sessionId }
  } catch {
    throw new Error('session/list cursor is invalid')
  }
}

/**
 * Test whether `entry` sorts strictly after `cursor` in newest-first order.
 * @param {{ updatedAtMs: number, sessionId: string }} entry
 * @param {{ updatedAtMs: number, sessionId: string }} cursor
 * @returns {boolean}
 */
export function isAfterSessionListCursor(entry, cursor) {
  return (
    entry.updatedAtMs < cursor.updatedAtMs ||
    (entry.updatedAtMs === cursor.updatedAtMs && compareSessionIds(entry.sessionId, cursor.sessionId) > 0)
  )
}

/**
 * Compare two directory paths by physical realpath when possible, falling back
 * to normalized lexical equality (case-insensitive on Windows).
 * @param {string | undefined} left
 * @param {string | undefined} right
 * @returns {Promise<boolean>}
 */
export async function sameDirectory(left, right) {
  if (!left || !right) return false
  try {
    const [realLeft, realRight] = await Promise.all([realpath(left), realpath(right)])
    return process.platform === 'win32'
      ? realLeft.toLowerCase() === realRight.toLowerCase()
      : realLeft === realRight
  } catch {
    const normLeft = resolve(left)
    const normRight = resolve(right)
    return process.platform === 'win32'
      ? normLeft.toLowerCase() === normRight.toLowerCase()
      : normLeft === normRight
  }
}

/**
 * Validate `cwd` on workspace-bearing ACP requests.
 * @param {{ cwd?: string }} params
 * @param {(detail: string) => Error} invalidParams
 */
export function validateWorkspaceParams(params, invalidParams) {
  if (typeof params?.cwd !== 'string' || !isAbsolute(params.cwd)) {
    throw invalidParams(`cwd must be an absolute path: ${String(params?.cwd)}`)
  }
}
