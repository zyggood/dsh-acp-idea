/**
 * Bridge DSH `permissionPresets` + `planMode` into ACP `SessionModeState`
 * (`modes` in `session/new`/`session/load`, `session/set_mode`, and `current_mode_update`).
 *
 * Mode mapping designed for IntelliJ IDEA's Mode selector:
 * - `workspace-write` ("Code"): standard coding in workspace with approval prompts
 * - `plan` ("Plan"): read-only architecture & planning via DSH `planMode`
 * - `read-only` ("Read-Only"): explore & analyze without editing files
 * - `danger-full-access` ("Full Access"): autonomous execution without prompts
 * - Any extra presets from `ctx.permissionPresets.catalog()` (e.g. `auto`)
 *
 * @module dsh-acp-idea/lib/modes
 */

export const PLAN_MODE_ID = 'plan'

const FRIENDLY_LABELS = {
  'workspace-write': {
    name: 'Code',
    description: 'Read, edit workspace files, and run commands with approval prompts',
  },
  'read-only': {
    name: 'Read-Only',
    description: 'Explore and analyze code without modifying files',
  },
  'danger-full-access': {
    name: 'Full Access',
    description: 'Edit files and run commands autonomously without approval prompts',
  },
  auto: {
    name: 'Auto Review',
    description: 'Automatically approve safe operations and prompt on sensitive actions',
  },
}

export class AcpModeError extends Error {
  constructor(message) {
    super(message)
    this.name = 'AcpModeError'
  }
}

/**
 * Per-session mode controller bridging `ctx.planMode` and `ctx.permissionPresets`.
 */
export class AcpModeControl {
  ctx
  agent
  /** Remember the last non-plan permission preset so leaving Plan Mode restores it cleanly. */
  lastPreset

  /**
   * @param {any} ctx
   * @param {any} agent
   */
  constructor(ctx, agent) {
    this.ctx = ctx
    this.agent = agent
    this.lastPreset = this.readCurrentPreset()
  }

  /** @returns {any | undefined} */
  get planMode() {
    return this.agent?.ctx?.get?.('planMode') ?? this.ctx.get?.('planMode')
  }

  /** @returns {any | undefined} */
  get permissionPresets() {
    return this.agent?.ctx?.get?.('permissionPresets') ?? this.ctx.get?.('permissionPresets')
  }

  /** @returns {string | undefined} */
  readCurrentPreset() {
    const svc = this.permissionPresets
    if (!svc || typeof svc.current !== 'function') return undefined
    try {
      return svc.current(this.agent.session)
    } catch {
      return undefined
    }
  }

  /** @returns {boolean} */
  isPlanActive() {
    const svc = this.planMode
    if (!svc || typeof svc.get !== 'function') return false
    try {
      const state = svc.get(this.agent)
      return state.pending !== undefined ? state.pending : state.active
    } catch {
      return false
    }
  }

  /**
   * Compute the complete ACP `SessionModeState`, or `undefined` when neither
   * `planMode` nor `permissionPresets` is mounted.
   * @returns {{ currentModeId: string, availableModes: Array<{ id: string, name: string, description?: string }> } | undefined}
   */
  state() {
    const presetsSvc = this.permissionPresets
    const planSvc = this.planMode
    if (!presetsSvc && !planSvc) return undefined

    /** @type {Array<{ id: string, name: string, description?: string }>} */
    const availableModes = []
    const seen = new Set()

    const catalogOptions = presetsSvc?.catalog?.()?.options ?? []
    for (const opt of catalogOptions) {
      if (!opt || typeof opt.value !== 'string' || seen.has(opt.value)) continue
      seen.add(opt.value)
      const friendly = FRIENDLY_LABELS[opt.value]
      const name = opt.name && opt.name !== opt.value ? opt.name : friendly?.name ?? opt.value
      const description = opt.description ?? friendly?.description
      availableModes.push({
        id: opt.value,
        name,
        ...(description ? { description } : {}),
      })
    }

    if (availableModes.length === 0 && planSvc) {
      availableModes.push({
        id: 'code',
        name: 'Code',
        description: 'Standard coding mode',
      })
      seen.add('code')
    }

    if (planSvc && !seen.has(PLAN_MODE_ID)) {
      const planEntry = {
        id: PLAN_MODE_ID,
        name: 'Plan',
        description: 'Inspect the codebase and draft a plan for review before making edits',
      }
      // Place Plan right after the default/first Code mode for fast IDEA switching.
      if (availableModes.length > 0) {
        availableModes.splice(1, 0, planEntry)
      } else {
        availableModes.push(planEntry)
      }
      seen.add(PLAN_MODE_ID)
    }

    let currentModeId
    if (this.isPlanActive()) {
      currentModeId = PLAN_MODE_ID
    } else {
      const preset = this.readCurrentPreset()
      if (preset && seen.has(preset)) {
        currentModeId = preset
        this.lastPreset = preset
      } else if (preset) {
        // Custom preset active — advertise it truthfully so IDEA reflects current state.
        availableModes.push({
          id: preset,
          name: preset === 'custom' ? 'Custom' : preset,
        })
        currentModeId = preset
      } else {
        currentModeId = availableModes[0]?.id ?? 'code'
      }
    }

    return {
      currentModeId,
      availableModes,
    }
  }

  /**
   * Switch the session's active mode via ACP `session/set_mode`.
   * @param {string} modeId
   * @returns {string} the effective `currentModeId` after switching.
   */
  setMode(modeId) {
    if (typeof modeId !== 'string' || modeId.trim().length === 0) {
      throw new AcpModeError('modeId must be a non-empty string')
    }

    const currentState = this.state()
    if (!currentState) {
      throw new AcpModeError('no mode or permission-preset service is mounted')
    }

    const exists = currentState.availableModes.some((m) => m.id === modeId)
    if (!exists) {
      throw new AcpModeError(`unknown session mode: ${modeId}`)
    }

    if (modeId === PLAN_MODE_ID) {
      if (!this.planMode) {
        throw new AcpModeError('plan mode service is not mounted')
      }
      const preset = this.readCurrentPreset()
      if (preset && preset !== 'custom') this.lastPreset = preset
      this.planMode.set(this.agent, true)
      return PLAN_MODE_ID
    }

    if (this.planMode && this.isPlanActive()) {
      this.planMode.set(this.agent, false)
    }

    if (this.permissionPresets && modeId !== 'code') {
      try {
        this.permissionPresets.set(this.agent.session, modeId)
        this.lastPreset = modeId
      } catch (error) {
        throw new AcpModeError(`failed to set permission preset "${modeId}": ${error instanceof Error ? error.message : String(error)}`)
      }
    }

    return this.state()?.currentModeId ?? modeId
  }
}
