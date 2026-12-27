/**
 * Rich JetBrains IntelliJ IDEA tool-call presentation bridge.
 *
 * Maps DSH's provider-neutral `ToolDefinition.presentCall` / `ToolDefinition.presentResult`
 * views directly into ACP `tool_call` and `tool_call_update` payloads:
 * - Semantic `kind` (`read`, `edit`, `delete`, `move`, `search`, `execute`, `fetch`, `switch_mode`, `other`)
 * - Concise human-readable `title`
 * - Absolute `locations` (`[{ path, line }]`) so IDEA jumps directly to touched files/lines
 * - Structured `{ type: "diff", path, oldText, newText }` blocks so IDEA opens its native Diff viewer
 * - Clean heuristics for MCP tools (including IntelliJ IDEA built-in MCP) and third-party tools.
 *
 * @module dsh-acp-idea/lib/presentation
 */

import { isAbsolute, resolve } from 'node:path'
import { dshBlockToAcp } from './content.js'

const VALID_ACP_KINDS = new Set([
  'read',
  'edit',
  'delete',
  'move',
  'search',
  'execute',
  'think',
  'fetch',
  'switch_mode',
  'other',
])

/**
 * Safely parse tool call JSON arguments without throwing on malformed model output.
 * @param {unknown} value
 * @returns {unknown}
 */
export function parseToolArguments(value) {
  if (typeof value !== 'string') return value
  try {
    return JSON.parse(value)
  } catch {
    return value
  }
}

/**
 * Resolve a model-facing path to an absolute path for IntelliJ IDEA.
 * @param {string | undefined} cwd
 * @param {string} targetPath
 * @returns {string}
 */
export function resolveIdeaPath(cwd, targetPath) {
  if (typeof targetPath !== 'string' || targetPath.length === 0) return ''
  if (isAbsolute(targetPath)) return targetPath
  return cwd ? resolve(cwd, targetPath) : targetPath
}

/**
 * Normalize and deduplicate file locations to absolute paths.
 * @param {Array<{ path?: string, line?: number | null }> | undefined} rawLocations
 * @param {string | undefined} cwd
 * @returns {Array<{ path: string, line?: number }> | undefined}
 */
export function normalizeLocations(rawLocations, cwd) {
  if (!Array.isArray(rawLocations) || rawLocations.length === 0) return undefined
  const seen = new Set()
  const out = []
  for (const loc of rawLocations) {
    if (!loc || typeof loc.path !== 'string' || loc.path.trim().length === 0) continue
    const absPath = resolveIdeaPath(cwd, loc.path)
    const line = typeof loc.line === 'number' && Number.isFinite(loc.line) && loc.line >= 1
      ? Math.trunc(loc.line)
      : undefined
    const key = `${absPath}:${line ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(line !== undefined ? { path: absPath, line } : { path: absPath })
  }
  return out.length > 0 ? out : undefined
}

/**
 * Normalize DSH `FileDiff[]` into ACP `{ type: 'diff', path, oldText, newText }[]`.
 * @param {Array<{ path: string, oldText: string | null, newText: string }> | undefined} diffs
 * @param {string | undefined} cwd
 * @returns {Array<{ type: 'diff', path: string, oldText: string | null, newText: string }>}
 */
export function normalizeDiffs(diffs, cwd) {
  if (!Array.isArray(diffs) || diffs.length === 0) return []
  const out = []
  for (const diff of diffs) {
    if (!diff || typeof diff.path !== 'string' || typeof diff.newText !== 'string') continue
    out.push({
      type: 'diff',
      path: resolveIdeaPath(cwd, diff.path),
      oldText: typeof diff.oldText === 'string' ? diff.oldText : null,
      newText: diff.newText,
    })
  }
  return out
}

/**
 * Infer ACP `ToolKind` from a tool name when no `presentCall` view provides one.
 * @param {string} toolName
 * @returns {string}
 */
export function inferToolKind(toolName) {
  const lower = String(toolName ?? '').toLowerCase()
  if (lower === 'exit_plan_mode') return 'switch_mode'
  if (lower === 'todo_write' || lower.includes('plan')) return 'think'
  if (/(^|[_:/-])(edit|write|replace|patch|modify|update|create_file|insert|refactor|format)/.test(lower)) {
    return 'edit'
  }
  if (/(^|[_:/-])(delete|remove|rm|unlink)/.test(lower)) return 'delete'
  if (/(^|[_:/-])(move|rename|mv)/.test(lower)) return 'move'
  if (/(^|[_:/-])(read|view|open|get_file|cat|inspect|problem|diagnostic|symbol|definition|hierarchy)/.test(lower)) {
    return 'read'
  }
  if (/(^|[_:/-])(search|grep|glob|find|list|locate|usages|references)/.test(lower)) return 'search'
  if (/(^|[_:/-])(bash|pwsh|shell|exec|run|terminal|cmd|command|test|build)/.test(lower)) return 'execute'
  if (/(^|[_:/-])(fetch|web|http|url|browse)/.test(lower)) return 'fetch'
  return 'other'
}

/**
 * Extract fallback locations from common argument conventions (`file_path`, `path`, `filePath`).
 * @param {unknown} args
 * @param {string | undefined} cwd
 * @returns {Array<{ path: string, line?: number }> | undefined}
 */
function fallbackLocations(args, cwd) {
  if (!args || typeof args !== 'object') return undefined
  const record = /** @type {Record<string, any>} */ (args)
  const rawPath = record.file_path ?? record.filePath ?? record.path
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0) return undefined
  const rawLine = record.line ?? record.offset ?? record.start_line ?? record.startLine
  const line = typeof rawLine === 'number' && Number.isFinite(rawLine) && rawLine >= 1 ? Math.trunc(rawLine) : undefined
  return normalizeLocations([{ path: rawPath, line }], cwd)
}

/**
 * Format a clean fallback title for tools that do not implement `presentCall`
 * (e.g. MCP tools like IntelliJ IDEA's built-in MCP server).
 * @param {string} toolName
 * @param {unknown} args
 * @returns {string}
 */
function fallbackTitle(toolName, args) {
  const displayName = toolName.replace(/^mcp__([^_]+)__/, '$1: ')
  if (!args || typeof args !== 'object') return displayName
  const record = /** @type {Record<string, any>} */ (args)
  const target =
    record.file_path ??
    record.filePath ??
    record.path ??
    record.command ??
    record.pattern ??
    record.query ??
    record.url
  if (typeof target === 'string' && target.trim().length > 0) {
    const snippet = target.trim().replace(/\s+/g, ' ')
    const short = snippet.length > 72 ? `${snippet.slice(0, 69)}...` : snippet
    return `${displayName} ${short}`
  }
  return displayName
}

/**
 * Look up a registered DSH `ToolDefinition` safely across agent scope or host scope.
 * @param {any} ctx
 * @param {any} agent
 * @param {string} toolName
 * @returns {any | undefined}
 */
function resolveToolDef(ctx, agent, toolName) {
  const tools = ctx.get?.('tools')
  if (!tools) return undefined
  for (const scope of [agent, agent?.ctx, undefined]) {
    if (typeof tools.get === 'function') {
      try {
        const def = scope === undefined ? tools.get(toolName) : tools.get(toolName, scope)
        if (def !== undefined) return def
      } catch {
        // try scoped registration lookup or next signature
      }
    }
    if (typeof tools.getRegistration === 'function') {
      try {
        const def = scope === undefined ? tools.getRegistration(toolName) : tools.getRegistration(toolName, scope)
        if (def !== undefined) return def
      } catch {
        // try legacy registered lookup or next signature
      }
    }
    if (typeof tools.registered === 'function') {
      try {
        const def = scope === undefined ? tools.registered(toolName) : tools.registered(toolName, scope)
        if (def !== undefined) return def
      } catch {
        // try next lookup signature
      }
    }
  }
  return undefined
}

/**
 * Convert DSH `ContentBlock[]` into ACP `ToolCallContent[]`.
 * @param {any} ctx
 * @param {Array<any> | undefined} blocks
 * @param {{ strictImages?: boolean }} [options]
 * @returns {Promise<Array<any>>}
 */
async function blocksToToolContent(ctx, blocks, options = {}) {
  if (!Array.isArray(blocks) || blocks.length === 0) return []
  const out = []
  for (const block of blocks) {
    const converted = await dshBlockToAcp(ctx, block, options)
    if (converted !== undefined) {
      out.push({ type: 'content', content: converted })
    }
  }
  return out
}

/**
 * Build a rich ACP `tool_call` update from a committed DSH `tool/call` event.
 * Also returns a `callRecord` retained by the session for `tool/result` and `approval/request`.
 *
 * @param {any} ctx
 * @param {any} agent
 * @param {string | undefined} cwd
 * @param {{ data: { callId: string, name: string, arguments: string } }} event
 * @param {{ strictImages?: boolean }} [options]
 * @returns {Promise<{ update: any, record: any }>}
 */
export async function buildToolCallUpdate(ctx, agent, cwd, event, options = {}) {
  const callId = event.data.callId
  const name = event.data.name
  const args = parseToolArguments(event.data.arguments)
  const toolDef = resolveToolDef(ctx, agent, name)

  let view
  if (typeof toolDef?.presentCall === 'function') {
    try {
      view = toolDef.presentCall(args)
    } catch {
      view = undefined
    }
  }

  let title = fallbackTitle(name, args)
  let kind = inferToolKind(name)
  let locations = fallbackLocations(args, cwd)
  /** @type {Array<any>} */
  let content = []

  if (view && typeof view === 'object') {
    if (view.card === 'diff') {
      title = view.title || title
      kind = 'edit'
      const diffs = normalizeDiffs(view.diffs, cwd)
      content = diffs
      locations =
        normalizeLocations(view.locations, cwd) ??
        normalizeLocations(
          diffs.map((d) => ({ path: d.path })),
          cwd,
        )
    } else if (view.card === 'terminal') {
      title = view.description ? `${view.description}: ${view.title}` : view.title || title
      kind = 'execute'
      locations = undefined
    } else if (view.card === 'generic') {
      title = view.title || title
      if (view.kind && VALID_ACP_KINDS.has(view.kind)) {
        kind = view.kind
      }
      locations = normalizeLocations(view.locations, cwd) ?? locations
      if (Array.isArray(view.content) && view.content.length > 0) {
        content = await blocksToToolContent(ctx, view.content, options)
      }
    }
  }

  const update = {
    sessionUpdate: 'tool_call',
    toolCallId: callId,
    name,
    title,
    kind,
    status: 'in_progress',
    ...(content.length > 0 ? { content } : {}),
    ...(locations ? { locations } : {}),
    rawInput: args,
  }

  const record = {
    callId,
    name,
    args,
    title,
    kind,
    locations,
    content,
  }

  return { update, record }
}

/**
 * Format a `SearchResultView` into concise markdown text and file locations.
 * @param {any} view
 * @param {string | undefined} cwd
 */
function formatSearchResult(view, cwd) {
  if (view.shape === 'paths') {
    const lines = view.paths.slice(0, 50)
    if (view.truncated) lines.push(`... (${view.paths.length} of ${view.total} paths shown)`)
    const locations = normalizeLocations(
      view.paths.slice(0, 10).map((p) => ({ path: p })),
      cwd,
    )
    return {
      text: lines.join('\n') || '(no matches)',
      locations,
    }
  }
  const chunks = []
  const rawLocs = []
  for (const group of view.files ?? []) {
    if (rawLocs.length < 10) {
      rawLocs.push({ path: group.path, line: group.matches?.[0]?.lineNumber })
    }
    chunks.push(`${group.path}:`)
    for (const m of (group.matches ?? []).slice(0, 20)) {
      chunks.push(`  L${m.lineNumber}: ${m.line}`)
    }
  }
  if (view.truncated) {
    chunks.push(`... (truncated; ${view.total} total matches)`)
  }
  return {
    text: chunks.join('\n') || '(no matches)',
    locations: normalizeLocations(rawLocs, cwd),
  }
}

/**
 * Format a `ReadResultView` into a fenced code block with file location.
 * @param {any} view
 * @param {string | undefined} cwd
 */
function formatReadResult(view, cwd) {
  const lang = typeof view.lang === 'string' ? view.lang : ''
  const body = (view.lines ?? []).map((l) => `${l.number}: ${l.text}`).join('\n')
  const header = `${view.path} (${view.lines?.length ?? 0} of ${view.totalLines ?? 0} lines, starting at L${view.offset ?? 1})`
  const text = body.length > 0 ? `${header}\n\`\`\`${lang}\n${body}\n\`\`\`` : header
  const locations = normalizeLocations([{ path: view.path, line: view.offset ?? 1 }], cwd)
  return { text, locations }
}

/**
 * Format a `TerminalResultView` into fenced console output with exit status.
 * @param {any} view
 */
function formatTerminalResult(view) {
  const parts = []
  if (typeof view.output === 'string' && view.output.length > 0) {
    parts.push(`\`\`\`console\n${view.output}\n\`\`\``)
  }
  if (typeof view.exitCode === 'number' && view.exitCode !== 0) {
    parts.push(`Exit code: ${view.exitCode}`)
  } else if (typeof view.signal === 'string' && view.signal.length > 0) {
    parts.push(`Terminated by signal: ${view.signal}`)
  }
  return parts.join('\n')
}

/**
 * Format a `WebResultView` into concise markdown links/summary.
 * @param {any} view
 */
function formatWebResult(view) {
  if (view.kind === 'search') {
    const lines = []
    if (view.answer) lines.push(view.answer, '')
    for (const src of view.sources ?? []) {
      const label = src.title ? `[${src.title}](${src.url})` : src.url
      lines.push(`- ${label}${src.snippet ? ` — ${src.snippet}` : ''}`)
    }
    if (view.truncated) lines.push('_(results truncated)_')
    return lines.join('\n')
  }
  return `Fetched ${view.url} (HTTP ${view.statusCode})${view.truncated ? ' [truncated]' : ''}`
}

/**
 * Accumulate file locations and diffs emitted by inner `tool/ptc-dispatch` sub-calls
 * (e.g. `read`, `grep`, `write`, `edit`, `apply_patch` inside `run_code`) onto the
 * parent `run_code` call record so IntelliJ IDEA receives native Locations and Diffs
 * even under the `ptc` preset.
 *
 * @param {Map<string, any>} callRecords
 * @param {string | undefined} cwd
 * @param {{ data?: { rootCallId?: string, parentCallId?: string, name?: string, arguments?: unknown, isError?: boolean, meta?: any } }} event
 */
export function recordPtcDispatch(callRecords, cwd, event) {
  const data = event?.data
  if (!data || typeof data !== 'object') return
  const parentId = data.rootCallId ?? data.parentCallId
  if (typeof parentId !== 'string' || !callRecords?.has?.(parentId)) return
  const record = callRecords.get(parentId)
  if (!record) return

  const subLocations = []
  const argLocs = fallbackLocations(data.arguments, cwd)
  if (argLocs) subLocations.push(...argLocs)
  if (typeof data.meta?.path === 'string' && data.meta.path.trim().length > 0) {
    const metaLocs = normalizeLocations([{ path: data.meta.path }], cwd)
    if (metaLocs) subLocations.push(...metaLocs)
  }
  if (!data.isError && Array.isArray(data.meta?.diffs) && data.meta.diffs.length > 0) {
    const subDiffs = normalizeDiffs(data.meta.diffs, cwd)
    if (subDiffs.length > 0) {
      if (!Array.isArray(record.ptcDiffs)) record.ptcDiffs = []
      record.ptcDiffs.push(...subDiffs)
      const diffLocs = normalizeLocations(
        subDiffs.map((d) => ({ path: d.path })),
        cwd,
      )
      if (diffLocs) subLocations.push(...diffLocs)
    }
  }
  if (subLocations.length > 0) {
    if (!Array.isArray(record.ptcLocations)) record.ptcLocations = []
    const seen = new Set(record.ptcLocations.map((l) => `${l.path}:${l.line ?? ''}`))
    for (const loc of subLocations) {
      const key = `${loc.path}:${loc.line ?? ''}`
      if (!seen.has(key)) {
        seen.add(key)
        record.ptcLocations.push(loc)
      }
    }
  }
}

/**
 * Build a rich ACP `tool_call_update` from a committed DSH `tool/result` event.
 * Uses `presentResult` when available to emit native ACP `diff` blocks, locations, and titles.
 *
 * @param {any} ctx
 * @param {any} agent
 * @param {string | undefined} cwd
 * @param {any | undefined} callRecord - record returned by `buildToolCallUpdate`.
 * @param {{ data: { message: any, meta?: unknown } }} event
 * @param {{ strictImages?: boolean }} [options]
 * @returns {Promise<any>}
 */
export async function buildToolResultUpdate(ctx, agent, cwd, callRecord, event, options = {}) {
  const message = event.data.message
  const isError = message.isError === true
  const toolName = callRecord?.name ?? message.toolName
  const toolDef = toolName ? resolveToolDef(ctx, agent, toolName) : undefined

  let view
  if (!isError && typeof toolDef?.presentResult === 'function') {
    try {
      view = toolDef.presentResult(callRecord?.args, {
        content: message.content ?? [],
        isError,
        meta: event.data.meta,
      })
    } catch {
      view = undefined
    }
  }

  let title
  let locations
  /** @type {Array<any> | undefined} */
  let content

  if (view && typeof view === 'object') {
    if (typeof view.title === 'string' && view.title.length > 0) {
      title = view.title
    }
    if (view.card === 'diff') {
      const diffs = normalizeDiffs(view.diffs, cwd)
      if (diffs.length > 0) {
        content = diffs
        locations = normalizeLocations(
          diffs.map((d) => ({ path: d.path })),
          cwd,
        )
      }
    } else if (view.card === 'terminal') {
      const text = formatTerminalResult(view)
      if (text.length > 0) {
        content = [{ type: 'content', content: { type: 'text', text } }]
      }
    } else if (view.card === 'read') {
      const formatted = formatReadResult(view, cwd)
      content = [{ type: 'content', content: { type: 'text', text: formatted.text } }]
      locations = formatted.locations
    } else if (view.card === 'search') {
      const formatted = formatSearchResult(view, cwd)
      content = [{ type: 'content', content: { type: 'text', text: formatted.text } }]
      locations = formatted.locations
    } else if (view.card === 'web') {
      const text = formatWebResult(view)
      if (text.length > 0) {
        content = [{ type: 'content', content: { type: 'text', text } }]
      }
    } else if (view.card === 'generic' && Array.isArray(view.content)) {
      content = await blocksToToolContent(ctx, view.content, options)
    }
  }

  // Fallback for DSH 0.3.0-rc.1+ tools (e.g. `edit` / `write` / `apply_patch`) that attach
  // structured `meta.diffs` directly on `tool/result` even when `presentResult` is absent or misses.
  if (content === undefined && !isError && Array.isArray(event.data?.meta?.diffs) && event.data.meta.diffs.length > 0) {
    const metaDiffs = normalizeDiffs(event.data.meta.diffs, cwd)
    if (metaDiffs.length > 0) {
      content = metaDiffs
      locations =
        locations ??
        normalizeLocations(
          metaDiffs.map((d) => ({ path: d.path })),
          cwd,
        )
    }
  }

  if (content === undefined) {
    content = await blocksToToolContent(ctx, message.content, options)
  }

  // Merge accumulated `tool/ptc-dispatch` diffs & locations from inner `run_code` sub-calls.
  if (Array.isArray(callRecord?.ptcDiffs) && callRecord.ptcDiffs.length > 0) {
    const existingDiffPaths = new Set(content.filter((c) => c?.type === 'diff').map((c) => c.path))
    const extraDiffs = callRecord.ptcDiffs.filter((d) => !existingDiffPaths.has(d.path))
    if (extraDiffs.length > 0) {
      content = [...extraDiffs, ...content]
    }
  }
  if (Array.isArray(callRecord?.ptcLocations) && callRecord.ptcLocations.length > 0) {
    const merged = [...(locations ?? []), ...callRecord.ptcLocations]
    const seen = new Set()
    locations = merged.filter((l) => {
      const key = `${l.path}:${l.line ?? ''}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
  }

  return {
    sessionUpdate: 'tool_call_update',
    toolCallId: message.toolCallId,
    ...(title ? { title } : {}),
    ...(locations ? { locations } : {}),
    status: isError ? 'failed' : 'completed',
    content,
  }
}
