/**
 * Bridge DSH `ctx.agentTeams` (`@deepseek-ai/dsh-agent-team`) into ACP
 * `configOptions` (`configId: "agent_team"`) and the `/team` slash command.
 *
 * Unlike `agent_preset` (which locks after the first turn), DSH supports
 * toggling Agent Teams before or during a conversation without stopping
 * existing subagents or deleting tasks.
 *
 * @module dsh-acp-idea/lib/team
 */

export const TEAM_CONFIG_ID = 'agent_team'

export class AcpTeamError extends Error {
  constructor(message) {
    super(message)
    this.name = 'AcpTeamError'
  }
}

/**
 * Normalize an ACP `agent_team` config value into a boolean.
 * Accepts `'on'` / `'off'` (advertised select values) as well as boolean
 * `true` / `false` and `'true'` / `'false'` / `'enabled'` / `'disabled'`.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function parseTeamToggleValue(value) {
  if (typeof value === 'boolean') return value
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase()
    if (normalized === 'on' || normalized === 'true' || normalized === 'enabled') return true
    if (normalized === 'off' || normalized === 'false' || normalized === 'disabled') return false
  }
  throw new AcpTeamError(`unknown agent_team option: ${String(value)} (expected "on" or "off")`)
}

/**
 * Per-session Agent Teams controller bridging `ctx.agentTeams`.
 */
export class AcpTeamControl {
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

  /** @returns {any | undefined} */
  get service() {
    return this.agent?.ctx?.get?.('agentTeams') ?? this.ctx.get?.('agentTeams')
  }

  /** @returns {boolean} */
  isAvailable() {
    const svc = this.service
    return Boolean(svc && typeof svc.isEnabled === 'function' && typeof svc.setEnabled === 'function')
  }

  /** @returns {boolean} */
  isEnabled() {
    const svc = this.service
    if (!svc || typeof svc.isEnabled !== 'function') return false
    try {
      return svc.isEnabled(this.agent) === true
    } catch {
      return false
    }
  }

  /**
   * Build the ACP `SessionConfigOption` for Agent Teams, or `undefined` when
   * `agentTeams` is not mounted.
   *
   * Uses `type: "select"` (`off` / `on`) for broad compatibility across ACP
   * clients including IntelliJ IDEA builds that only render select configOptions.
   */
  configOption() {
    if (!this.isAvailable()) return undefined
    const enabled = this.isEnabled()
    return {
      id: TEAM_CONFIG_ID,
      name: 'Agent Teams',
      description: 'Coordinate subagents through a durable shared task board',
      type: 'select',
      currentValue: enabled ? 'on' : 'off',
      options: [
        {
          value: 'off',
          name: 'Off',
          description: 'Standard single-agent and plain subagent mode',
        },
        {
          value: 'on',
          name: 'On',
          description: 'Enable shared task board and team coordination tools',
        },
      ],
    }
  }

  /**
   * Persist the root session's Agent Teams toggle.
   *
   * @param {unknown} value
   * @param {AbortSignal} [signal]
   * @returns {Promise<boolean>}
   */
  async setEnabled(value, signal) {
    const svc = this.service
    if (!svc || typeof svc.setEnabled !== 'function') {
      throw new AcpTeamError('agent teams service is not mounted')
    }
    const enabled = parseTeamToggleValue(value)
    try {
      await svc.setEnabled(this.agent, enabled, signal)
      return enabled
    } catch (error) {
      if (error instanceof AcpTeamError) throw error
      const msg = error instanceof Error ? error.message : String(error)
      throw new AcpTeamError(`failed to set Agent Teams mode: ${msg}`)
    }
  }
}
