/**
 * Bridge DSH's `ctx.agentPresets` (`@deepseek-ai/dsh-agent-preset-registry`) into
 * ACP `configOptions` (`configId: "agent_preset"`) and `/preset` slash command.
 *
 * - On `session/new`: resolves and mounts the configured/default DSH preset so
 *   IDEA sessions inherit full preset compositions (`standard`, `minimal`, `freehand`, etc.)
 *   including preset-scoped `planMode`, commands, tools, and isolation rules.
 * - Before the first turn: switching `agent_preset` live-recomposes the session
 *   via `ctx.agentPresets.select(agent, presetId)`.
 * - After the first turn: DSH locks the session's preset for transcript integrity;
 *   attempts return a clear error explaining to start a new session.
 *
 * @module dsh-acp-idea/lib/presets
 */

export const PRESET_CONFIG_ID = 'agent_preset'

export class AcpPresetError extends Error {
  constructor(message) {
    super(message)
    this.name = 'AcpPresetError'
  }
}

/**
 * Resolve the preset id to mount for a new or restored session when `ctx.agentPresets` is available.
 * @param {any} ctx
 * @param {string | undefined} requestedId
 * @returns {Promise<string | undefined>}
 */
export async function resolveInitialPresetId(ctx, requestedId) {
  const presets = ctx.get?.('agentPresets')
  if (!presets || typeof presets.resolve !== 'function') return undefined
  try {
    const resolved = await presets.resolve(requestedId)
    return resolved?.broken === undefined ? resolved?.id : undefined
  } catch {
    return undefined
  }
}

/**
 * Mount a resolved preset onto an unpublished Agent context during `setup`.
 * @param {any} ctx
 * @param {any} agentCtx
 * @param {string | undefined} presetId
 * @returns {Promise<string | undefined>}
 */
export async function mountAgentPreset(ctx, agentCtx, presetId) {
  const presets = ctx.get?.('agentPresets')
  if (!presets || typeof presets.mount !== 'function') return undefined
  try {
    const mounted = await presets.mount(agentCtx, presetId)
    return mounted?.id
  } catch (error) {
    ctx.logger?.warn?.(
      `acp-idea: failed to mount agent preset "${String(presetId ?? 'default')}": ${error instanceof Error ? error.message : String(error)}`,
    )
    return undefined
  }
}

/**
 * Per-session DSH Agent Preset controller.
 */
export class AcpPresetControl {
  ctx
  agent

  /**
   * @param {any} ctx
   * @param {any} agent
   */
  constructor(ctx, agent) {
    this.ctx = ctx
    this.agent = agent
  }

  get registry() {
    return this.ctx.get?.('agentPresets')
  }

  /**
   * Read the session's current preset id (recorded, composed, or registry default).
   * @returns {string | undefined}
   */
  currentId() {
    const reg = this.registry
    if (!reg) return undefined
    try {
      return (
        reg.presetForSession?.(this.agent.session) ??
        reg.composedPreset?.(this.agent.ctx) ??
        reg.defaultId ??
        undefined
      )
    } catch {
      return reg.defaultId ?? undefined
    }
  }

  /**
   * List all usable (non-broken) presets registered in DSH.
   * @returns {Promise<Array<{ id: string, name: string, description?: string, isDefault: boolean }>>}
   */
  async listUsable() {
    const reg = this.registry
    if (!reg || typeof reg.list !== 'function') return []
    try {
      const rows = (await reg.list()) ?? []
      const defaultId = reg.defaultId
      return rows
        .filter((row) => row && typeof row.id === 'string' && row.broken === undefined)
        .map((row) => ({
          id: row.id,
          name: row.name || row.id,
          ...(row.description ? { description: row.description } : {}),
          isDefault: row.id === defaultId,
        }))
    } catch {
      return []
    }
  }

  /**
   * Whether DSH still allows selecting/changing the preset for this session.
   * DSH permits choosing a preset only while a session is blank (before its first `turn/start`);
   * mid-session preset switching is intentionally unsupported by DSH.
   * @returns {boolean}
   */
  isSelectable() {
    const reg = this.registry
    if (!reg) return false
    try {
      const projections = this.ctx.get?.('sessionProjections')
      if (projections && typeof projections.viewOf === 'function') {
        const view = projections.viewOf(this.agent.session, 'agentPresetSelectable')
        if (typeof view === 'boolean') return view
      }
    } catch {
      // fall through to log check
    }
    try {
      const events = this.agent.session?.snapshotEvents?.(0, this.agent.session.seq) ?? []
      return !events.some((ev) => ev?.type === 'turn/start')
    } catch {
      return true
    }
  }

  /**
   * Build the ACP `SessionConfigOption` for `agent_preset`, or `undefined` when
   * no `agentPresets` service is mounted OR the session has already started
   * (DSH does not support switching presets mid-session).
   * @returns {Promise<any | undefined>}
   */
  async configOption() {
    if (!this.isSelectable()) return undefined
    const usable = await this.listUsable()
    if (usable.length === 0) return undefined

    const currentValue = this.currentId() ?? usable[0].id
    const options = usable.map((preset) => ({
      value: preset.id,
      name: preset.isDefault ? `${preset.name} (default)` : preset.name,
      ...(preset.description ? { description: preset.description } : {}),
    }))

    if (!options.some((o) => o.value === currentValue)) {
      options.unshift({ value: currentValue, name: currentValue })
    }

    return {
      id: PRESET_CONFIG_ID,
      name: 'Preset',
      description: 'DeepSeek Harness agent preset (can be changed before the first message)',
      type: 'select',
      currentValue,
      options,
    }
  }

  /**
   * Switch the session's preset before its first turn.
   * @param {string} presetId
   * @returns {Promise<string>} committed preset id
   */
  async select(presetId) {
    const reg = this.registry
    if (!reg || typeof reg.select !== 'function') {
      throw new AcpPresetError('agent preset service is not mounted')
    }
    if (typeof presetId !== 'string' || presetId.trim().length === 0) {
      throw new AcpPresetError('agent_preset requires a non-empty preset id')
    }

    const usable = await this.listUsable()
    if (!usable.some((p) => p.id === presetId)) {
      throw new AcpPresetError(
        `unknown agent preset "${presetId}" (available: ${usable.map((p) => p.id).join(', ') || 'none'})`,
      )
    }

    try {
      return await reg.select(this.agent, presetId)
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      if (msg.includes('already started') || error?.code === 'agent-preset/locked') {
        throw new AcpPresetError(
          'Agent preset is locked once the session has started; start a new session to switch presets.',
        )
      }
      throw new AcpPresetError(`failed to select agent preset "${presetId}": ${msg}`)
    }
  }
}
