/**
 * Adaptive IntelliJ IDEA MCP tool detection, optional overlapping DSH tool masking,
 * and shape-aware system-prompt guidance.
 *
 * JetBrains IntelliJ IDEA exposes its built-in MCP server (`jetbrains_air_ide`) in
 * three distinct shapes depending on IDE version and the user's
 * *Settings -> Tools -> MCP Server -> Exposed Tools -> Enable router-only mode* setting:
 *
 * 1. `router-only` (IDEA 2026.3 default for ACP agents):
 *    Only a single aggregated router tool (`mcp__jetbrains_air_ide__execute_tool`)
 *    is exposed, with a one-line description and no built-in `help` subcommand.
 *    We inject a concise, verified IDEA 2026.3 subcommand & `--paramName value` guide.
 * 2. `direct` (Router-only mode disabled, or IDEA 2025.2/2026.2):
 *    Individual MCP tools (`read_file`, `apply_patch`, `get_file_text_by_path`, etc.)
 *    are exposed directly with full JSON Schemas. We inject a brief preference hint
 *    listing the mounted tools without wasting tokens on CLI syntax tables.
 * 3. `hybrid` (Selected tools set to `Enabled`, others left as `Router-only`):
 *    Both direct tools and `execute_tool` are exposed. We tell the model to call
 *    the direct tools with structured JSON arguments and use `execute_tool` only
 *    for remaining router-only IDE capabilities.
 *
 * Optional DSH built-in tool masking (`maskDshTools`):
 * - `'off'` (default): keep all DSH built-in tools untouched.
 * - `'file-io'`: mask `read`, `edit`, `write`, `apply_patch` (keeps `glob`/`grep`/`pwsh`).
 * - `'file-and-search'`: mask `read`, `edit`, `write`, `apply_patch`, `glob`, `grep` (keeps `pwsh`).
 *
 * Safety: masking is **strictly fail-open** — it is applied onto the session's own
 * `agentCtx.tools` scope ONLY when an IDEA MCP server is actually mounted and serving
 * tools, so desktop sessions are never affected and IDEA sessions never lose file I/O
 * if `use_idea_mcp` is disabled or IDEA's MCP handshake fails.
 *
 * @module dsh-acp-idea/lib/idea-tools
 */

export const MASK_DSH_TOOLS_MODES = Object.freeze(['off', 'file-io', 'file-and-search'])

/** DSH built-in file read/write/edit tools overlapping with IDEA MCP. */
export const FILE_IO_DSH_TOOLS = Object.freeze(['read', 'edit', 'write', 'apply_patch'])

/** DSH built-in workspace search tools overlapping with IDEA MCP. */
export const SEARCH_DSH_TOOLS = Object.freeze(['glob', 'grep'])

/** Reserved PTC program entry point that `tools.restrict()` forbids naming. */
const RESERVED_PTC_TOOL = 'run_code'

/** Verified IDEA 2026.3 `execute_tool` subcommand catalog grouped by capability. */
const ROUTER_SUBCOMMANDS = Object.freeze({
  fileIo: Object.freeze([
    { name: 'read_file', usage: 'read_file --file_path <path> [--offset <1-based>] [--limit <n>]' },
    {
      name: 'apply_patch',
      usage: "apply_patch --input '<Codex apply_patch or unified git diff>' (supports Add/Update/Delete/Move)",
    },
    {
      name: 'create_new_file',
      usage: "create_new_file --pathInProject <relPath> --text '<content>' [--overwrite true]",
    },
  ]),
  search: Object.freeze([
    {
      name: 'search_file',
      usage: 'search_file --q \'<glob>\' [--paths \'["..."]\'] [--includeExcluded false] [--limit 50]',
    },
    { name: 'search_text', usage: 'search_text --q \'<text>\' [--paths \'["..."]\'] [--limit 50]' },
    { name: 'search_regex', usage: 'search_regex --q \'<regex>\' [--paths \'["..."]\'] [--limit 50]' },
    { name: 'list_directory_tree', usage: 'list_directory_tree --directoryPath <dir> [--maxDepth 3]' },
  ]),
  ideInsight: Object.freeze([
    { name: 'search_symbol', usage: 'search_symbol --q <name> [--include_external true]' },
    { name: 'get_symbol_info', usage: 'get_symbol_info --filePath <path> --line <1-based> --column <1-based>' },
    { name: 'analyze_calls', usage: 'analyze_calls --symbolFqn <fqn> [--depth 2]' },
    { name: 'get_file_problems', usage: 'get_file_problems --filePath <path> [--errorsOnly true]' },
    { name: 'lint_files', usage: 'lint_files --files \'["path1","path2"]\'' },
    { name: 'build_project', usage: 'build_project [--rebuild false]' },
    {
      name: 'rename_refactoring',
      usage: 'rename_refactoring --pathInProject <path> --symbolName <old> --newName <new>',
    },
    { name: 'reformat_file', usage: 'reformat_file --files \'["path"]\' [--optimizeImports true]' },
    { name: 'get_project_modules', usage: 'get_project_modules' },
    { name: 'get_all_open_file_paths', usage: 'get_all_open_file_paths' },
    { name: 'open_file_in_editor', usage: 'open_file_in_editor --filePath <path>' },
  ]),
})

/**
 * Unwrap a Cordis volatile config wrapper (`{ get() }`) or return a plain value.
 * @param {unknown} value
 * @returns {unknown}
 */
export function readVolatile(value) {
  if (value !== null && typeof value === 'object' && typeof value.get === 'function') {
    try {
      return value.get()
    } catch {
      return undefined
    }
  }
  return value
}

/**
 * Normalize the `maskDshTools` setting into one of the three valid modes.
 * @param {unknown} raw
 * @returns {'off' | 'file-io' | 'file-and-search'}
 */
export function normalizeMaskDshTools(raw) {
  const value = readVolatile(raw)
  if (typeof value !== 'string') return 'off'
  const normalized = value.trim().toLowerCase()
  if (normalized === 'file-io' || normalized === 'file-and-search' || normalized === 'off') {
    return normalized
  }
  return 'off'
}

/**
 * Normalize optional `extraDenyTools` (array of strings or comma-separated string).
 * Filters out blank entries and the reserved PTC `run_code` entry.
 * @param {unknown} raw
 * @returns {string[]}
 */
export function normalizeExtraDenyTools(raw) {
  const value = readVolatile(raw)
  let items = []
  if (Array.isArray(value)) {
    items = value
  } else if (typeof value === 'string' && value.trim().length > 0) {
    items = value.split(',')
  }
  const seen = new Set()
  const result = []
  for (const item of items) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!trimmed || trimmed === RESERVED_PTC_TOOL || seen.has(trimmed)) continue
    seen.add(trimmed)
    result.push(trimmed)
  }
  return result
}

/**
 * Compute the list of DSH built-in tool names to deny for a given mode.
 * Returns `[]` when `maskMode === 'off'`.
 * @param {unknown} maskMode
 * @param {unknown} [extraDenyTools]
 * @returns {string[]}
 */
export function computeDshDenyList(maskMode, extraDenyTools = []) {
  const mode = normalizeMaskDshTools(maskMode)
  if (mode === 'off') return []

  const deny = new Set(FILE_IO_DSH_TOOLS)
  if (mode === 'file-and-search') {
    for (const name of SEARCH_DSH_TOOLS) deny.add(name)
  }
  for (const extra of normalizeExtraDenyTools(extraDenyTools)) {
    deny.add(extra)
  }
  deny.delete(RESERVED_PTC_TOOL)
  return [...deny]
}

/**
 * Whether an ACP MCP server name refers to IntelliJ IDEA's built-in IDE MCP server.
 * @param {unknown} serverName
 * @returns {boolean}
 */
export function isIdeaMcpServerName(serverName) {
  return typeof serverName === 'string' && /jetbrains.*ide|air_ide/i.test(serverName)
}

/**
 * Read the set of all known tool names visible in an Agent's scope (works on
 * DSH 0.3 `standard` and `ptc` presets as well as DSH 0.2.x fallback APIs).
 * Returns `undefined` when the runtime does not expose a tool-enumeration API.
 * @param {any} agentCtx
 * @param {any} [agent]
 * @returns {Set<string> | undefined}
 */
export function readScopeToolNames(agentCtx, agent) {
  const tools = agentCtx?.tools ?? agentCtx?.get?.('tools')
  if (!tools) return undefined
  const scope = agent ?? agentCtx

  if (typeof tools.names === 'function') {
    try {
      const info = tools.names(scope)
      if (info?.known instanceof Set) return info.known
    } catch {
      // fall through to next accessor
    }
  }
  if (typeof tools.view === 'function') {
    try {
      const view = tools.view(scope)
      if (view?.knownNames instanceof Set) return view.knownNames
      if (Array.isArray(view?.knownNames)) return new Set(view.knownNames)
    } catch {
      // fall through
    }
  }
  if (typeof tools.getAll === 'function') {
    try {
      const list = tools.getAll(scope)
      if (Array.isArray(list)) {
        return new Set(list.map((def) => def?.name).filter((n) => typeof n === 'string'))
      }
    } catch {
      // fall through
    }
  }
  if (typeof tools.definitions === 'function') {
    try {
      const list = tools.definitions()
      if (Array.isArray(list)) {
        return new Set(list.map((def) => def?.name).filter((n) => typeof n === 'string'))
      }
    } catch {
      // fall through
    }
  }
  return undefined
}

/**
 * Inspect which tools IDEA's mounted MCP server actually exposed in this session
 * and classify its exposure shape (`router-only`, `direct`, `hybrid`, `unknown`, or `none`).
 *
 * @param {any} agentCtx
 * @param {string[]} mountedServers
 * @param {any} [agent]
 * @returns {{
 *   mounted: boolean,
 *   enumerable: boolean,
 *   serverNames: string[],
 *   mode: 'none' | 'unavailable' | 'unknown' | 'router-only' | 'direct' | 'hybrid',
 *   routerTool: string | undefined,
 *   directTools: string[],
 *   directSubcommands: string[],
 *   allTools: string[],
 * }}
 */
export function inspectIdeaMcpTools(agentCtx, mountedServers, agent) {
  const serverNames = (mountedServers ?? []).filter(isIdeaMcpServerName)
  if (serverNames.length === 0) {
    return {
      mounted: false,
      enumerable: false,
      serverNames: [],
      mode: 'none',
      routerTool: undefined,
      directTools: [],
      directSubcommands: [],
      allTools: [],
    }
  }

  const known = readScopeToolNames(agentCtx, agent)
  if (known === undefined) {
    return {
      mounted: true,
      enumerable: false,
      serverNames,
      mode: 'unknown',
      routerTool: undefined,
      directTools: [],
      directSubcommands: [],
      allTools: [],
    }
  }

  const prefixes = serverNames.map((name) => `mcp__${name}__`)
  const matched = []
  for (const toolName of known) {
    const prefix = prefixes.find((p) => toolName.startsWith(p))
    if (prefix) {
      matched.push({ fullName: toolName, subName: toolName.slice(prefix.length) })
    }
  }
  matched.sort((a, b) => a.fullName.localeCompare(b.fullName))

  if (matched.length === 0) {
    return {
      mounted: true,
      enumerable: true,
      serverNames,
      mode: 'unavailable',
      routerTool: undefined,
      directTools: [],
      directSubcommands: [],
      allTools: [],
    }
  }

  const routerEntry = matched.find((m) => m.subName === 'execute_tool')
  const directEntries = matched.filter((m) => m.subName !== 'execute_tool')

  let mode
  if (routerEntry && directEntries.length === 0) {
    mode = 'router-only'
  } else if (!routerEntry && directEntries.length > 0) {
    mode = 'direct'
  } else {
    mode = 'hybrid'
  }

  return {
    mounted: true,
    enumerable: true,
    serverNames,
    mode,
    routerTool: routerEntry?.fullName,
    directTools: directEntries.map((m) => m.fullName),
    directSubcommands: directEntries.map((m) => m.subName),
    allTools: matched.map((m) => m.fullName),
  }
}

/**
 * Legacy/fallback prompt hint exported for compatibility and minimal embedders
 * where tool enumeration is unavailable.
 */
export const IDEA_MCP_PROMPT_HINT =
  'IntelliJ IDEA built-in MCP (`jetbrains_air_ide`) is mounted for this session. When local file reads fail or return garbled/encrypted content, or when you need IDE-indexed search/inspections, prefer `jetbrains_air_ide` tools. If an aggregated `execute_tool` entry is exposed, pass arguments in `--paramName value` syntax and inspect available subcommands before guessing names.'

/**
 * Format the router-only `execute_tool` syntax and verified IDEA 2026.3 subcommand table.
 * In `hybrid` mode, omits subcommands that are already exposed directly to avoid duplication.
 * @param {string} routerToolName
 * @param {Set<string>} [excludeSubcommands]
 * @returns {string}
 */
function formatRouterToolReference(routerToolName, excludeSubcommands = new Set()) {
  const filterGroup = (entries) => entries.filter((entry) => !excludeSubcommands.has(entry.name))
  const fileIo = filterGroup(ROUTER_SUBCOMMANDS.fileIo)
  const search = filterGroup(ROUTER_SUBCOMMANDS.search)
  const ideInsight = filterGroup(ROUTER_SUBCOMMANDS.ideInsight)

  const lines = [
    `Router entry \`${routerToolName}({ command })\` rules:`,
    '- `execute_tool` has NO `help` or `list` subcommand; invoke subcommands directly by exact name below.',
    '- Syntax: `<subcommand> --paramName value ...`. Wrap multi-line text or values with spaces in single quotes `\'...\'` or double quotes `"..."`; pass arrays/objects as JSON strings (e.g. `--paths \'["src/**"]\'`), booleans as `true`/`false`.',
  ]

  if (fileIo.length > 0) {
    lines.push('File I/O subcommands (via IDEA VFS & encryption whitelist):')
    for (const entry of fileIo) lines.push(`- \`${entry.usage}\``)
  }
  if (search.length > 0) {
    lines.push('Search & browse subcommands:')
    for (const entry of search) lines.push(`- \`${entry.usage}\``)
  }
  if (ideInsight.length > 0) {
    lines.push('IDE code insight, build & refactor subcommands:')
    for (const entry of ideInsight) lines.push(`- \`${entry.usage}\``)
  }
  return lines.join('\n')
}

/**
 * Build an adaptive system-prompt hint matching the session's actual IDEA MCP
 * exposure shape (`router-only`, `direct`, `hybrid`, or `unknown`) and DSH tool
 * masking state.
 *
 * Returns `undefined` when IDEA MCP is not mounted or currently exposes 0 tools.
 *
 * @param {ReturnType<typeof inspectIdeaMcpTools>} inspection
 * @param {{ maskMode?: string, deniedTools?: string[] }} [options]
 * @returns {string | undefined}
 */
export function buildIdeaMcpPromptHint(inspection, options = {}) {
  if (!inspection?.mounted || inspection.mode === 'none' || inspection.mode === 'unavailable') {
    return undefined
  }

  const serverLabel = inspection.serverNames.map((n) => `\`${n}\``).join(', ')
  const denied = Array.isArray(options.deniedTools) ? options.deniedTools : []

  if (inspection.mode === 'unknown') {
    if (denied.length === 0) return IDEA_MCP_PROMPT_HINT
    return `${IDEA_MCP_PROMPT_HINT} Overlapping DSH local tools (${denied.map((t) => `\`${t}\``).join(', ')}) are disabled for this session; use ${serverLabel} for those operations.`
  }

  const sections = []

  if (denied.length > 0) {
    sections.push(
      `IntelliJ IDEA built-in MCP (${serverLabel}) is active for this session. Overlapping DSH local tools (${denied.map((t) => `\`${t}\``).join(', ')}) are intentionally disabled so file operations run through IntelliJ IDEA (preserving IDE VFS sync, indexing, and local file encryption). Use ${serverLabel} for those operations and keep DSH shell tools (e.g. \`pwsh\`/\`bash\`) for terminal commands.`,
    )
  } else {
    sections.push(
      `IntelliJ IDEA built-in MCP (${serverLabel}) is active for this session. Prefer ${serverLabel} when local file reads fail or return \`binary file\`/encrypted content, or when you need IDE-indexed search, inspections, refactoring, or build diagnostics.`,
    )
  }

  if (inspection.mode === 'router-only') {
    sections.push(formatRouterToolReference(inspection.routerTool ?? 'mcp__jetbrains_air_ide__execute_tool'))
  } else if (inspection.mode === 'direct') {
    const listed = inspection.directTools.slice(0, 24).map((t) => `\`${t}\``).join(', ')
    const suffix = inspection.directTools.length > 24 ? `, ... (+${inspection.directTools.length - 24} more)` : ''
    sections.push(
      `Direct IDE MCP tools are exposed with full JSON schemas: ${listed}${suffix}. Call them directly with structured JSON arguments.`,
    )
  } else if (inspection.mode === 'hybrid') {
    const listed = inspection.directTools.slice(0, 20).map((t) => `\`${t}\``).join(', ')
    const suffix = inspection.directTools.length > 20 ? `, ... (+${inspection.directTools.length - 20} more)` : ''
    sections.push(
      `Directly exposed IDE MCP tools (prefer calling these directly with structured JSON arguments): ${listed}${suffix}.`,
    )
    sections.push(
      formatRouterToolReference(
        inspection.routerTool ?? 'mcp__jetbrains_air_ide__execute_tool',
        new Set(inspection.directSubcommands),
      ),
    )
  }

  return sections.join('\n\n')
}

/**
 * Determine whether overlapping DSH built-in tools can safely be masked for this
 * session: requires `maskMode !== 'off'` AND an active IDEA MCP server that has
 * actually exposed tools (fail-open when IDEA MCP is unavailable or disconnected).
 *
 * @param {ReturnType<typeof inspectIdeaMcpTools>} inspection
 * @param {unknown} maskMode
 * @param {unknown} [extraDenyTools]
 * @returns {string[]}
 */
export function resolveEffectiveDenyList(inspection, maskMode, extraDenyTools = []) {
  if (!inspection?.mounted) return []
  // When tool enumeration is available, verify IDEA MCP actually exposed at least 1 tool.
  if (inspection.enumerable && inspection.allTools.length === 0) return []
  return computeDshDenyList(maskMode, extraDenyTools)
}

/**
 * Reconcile both the scoped DSH tool restriction (`agentCtx.tools.restrict({ deny })`)
 * and the adaptive `acp-idea-mcp-hint` system-prompt section for one IDEA ACP session.
 *
 * Safe to call repeatedly (on initial MCP mount, on `tools/change` if IDEA MCP connects
 * or disconnects in the background, or before `prompt()` if the user changed Desktop
 * plugin settings live).
 *
 * @param {any} agentCtx
 * @param {any} agent
 * @param {{
 *   mountedServers: string[],
 *   maskDshTools?: unknown,
 *   extraDenyTools?: unknown,
 *   logger?: any,
 *   state?: {
 *     restrictDispose?: (() => void) | undefined,
 *     promptDispose?: (() => void) | undefined,
 *     signature?: string | undefined,
 *   },
 * }} options
 * @returns {{
 *   inspection: ReturnType<typeof inspectIdeaMcpTools>,
 *   deniedTools: string[],
 *   promptHint: string | undefined,
 *   changed: boolean,
 * }}
 */
export function reconcileIdeaSessionTools(agentCtx, agent, options) {
  const state = options.state ?? {}
  const logger = options.logger ?? agentCtx?.logger
  const inspection = inspectIdeaMcpTools(agentCtx, options.mountedServers, agent)
  const maskMode = normalizeMaskDshTools(options.maskDshTools)
  const desiredDeny = resolveEffectiveDenyList(inspection, maskMode, options.extraDenyTools)

  // Apply or lift the scoped DSH tool restriction ONLY when IDEA MCP is ready.
  const restrictSignature = desiredDeny.join(',')
  let appliedDeny = desiredDeny

  if (state.restrictSignature !== restrictSignature) {
    if (typeof state.restrictDispose === 'function') {
      try {
        state.restrictDispose()
      } catch {
        // ignore disposal failure
      }
      state.restrictDispose = undefined
    }
    if (desiredDeny.length > 0) {
      const scopedTools = agentCtx?.tools
      if (scopedTools && typeof scopedTools.restrict === 'function') {
        try {
          const dispose = scopedTools.restrict({ deny: desiredDeny })
          state.restrictDispose = typeof dispose === 'function' ? dispose : undefined
        } catch (error) {
          appliedDeny = []
          logger?.warn?.(
            `acp-idea: failed to mask overlapping DSH tools (${desiredDeny.join(', ')}): ${error instanceof Error ? error.message : String(error)}`,
          )
        }
      } else {
        appliedDeny = []
      }
    }
    state.restrictSignature = appliedDeny.join(',')
  } else {
    appliedDeny = state.restrictSignature ? state.restrictSignature.split(',') : []
  }

  const promptHint = buildIdeaMcpPromptHint(inspection, { maskMode, deniedTools: appliedDeny })
  const nextSignature = `${inspection.mode}|${appliedDeny.join(',')}|${promptHint ?? ''}`
  const changed = state.signature !== nextSignature

  if (changed) {
    if (typeof state.promptDispose === 'function') {
      try {
        state.promptDispose()
      } catch {
        // ignore disposal failure
      }
      state.promptDispose = undefined
    }
    if (promptHint !== undefined) {
      try {
        const dispose = agentCtx?.systemPrompt?.section?.({
          name: 'acp-idea-mcp-hint',
          order: 10160,
          interpolate: false,
          text: promptHint,
        })
        state.promptDispose = typeof dispose === 'function' ? dispose : undefined
      } catch {
        // ignore if systemPrompt service is absent in minimal embedders
      }
    }
    state.signature = nextSignature
  }

  return {
    inspection,
    deniedTools: appliedDeny,
    promptHint,
    changed,
  }
}

/**
 * Release any active tool restriction and prompt section owned by a session state.
 * @param {{ restrictDispose?: (() => void) | undefined, promptDispose?: (() => void) | undefined, signature?: string | undefined, restrictSignature?: string | undefined } | undefined} state
 */
export function disposeIdeaSessionTools(state) {
  if (!state) return
  if (typeof state.restrictDispose === 'function') {
    try {
      state.restrictDispose()
    } catch {
      // ignore
    }
    state.restrictDispose = undefined
  }
  if (typeof state.promptDispose === 'function') {
    try {
      state.promptDispose()
    } catch {
      // ignore
    }
    state.promptDispose = undefined
  }
  state.signature = undefined
  state.restrictSignature = undefined
}
