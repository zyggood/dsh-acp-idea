/**
 * Bridge DSH's `ctx.commands` (`@deepseek-ai/dsh-commands`), user-invocable
 * skills (`ctx.skills` / preset-scoped `@deepseek-ai/dsh-skill`), and built-in
 * bridge commands (such as `/preset`) to ACP's `available_commands_update` and
 * direct slash-command execution inside `session/prompt`.
 *
 * Skills are advertised in `available_commands_update` so IntelliJ IDEA's `/`
 * autocomplete lists them alongside built-in commands; when the user sends
 * `/<skill-name> ...`, `tryExecuteSlashCommand` returns `undefined` (skills are
 * not registered in `ctx.commands`), so the prompt falls through cleanly to DSH
 * where `@deepseek-ai/dsh-tool-skill` deterministically injects `<skill_content>`.
 *
 * @module dsh-acp-idea/lib/commands
 */

/**
 * Format a DSH skill description for ACP's single-line command completion list.
 * Collapses whitespace/newlines and adds a `[Skill]` prefix when absent so
 * skills are clearly distinguished from built-in commands in IDEA's `/` menu.
 *
 * @param {any} skill
 * @returns {string}
 */
function formatSkillDescription(skill) {
  const raw = typeof skill?.description === 'string' ? skill.description.replace(/\s+/g, ' ').trim() : ''
  const userOnly = skill?.invocation?.modelInvocable === false
  const prefix = userOnly ? '[Skill · user-only]' : '[Skill]'
  if (!raw) return `${prefix} Use /${skill.name}`
  if (/^\[skill\b/i.test(raw)) return raw
  return `${prefix} ${raw}`
}

/**
 * Resolve the effective skill registry and read-only lookup options for an agent
 * without mutating blank sessions, mirroring DSH Desktop's `SessionSkillCatalog`.
 *
 * @param {any} ctx
 * @param {any} agent
 * @param {{ cwd?: string, signal?: AbortSignal }} [options]
 * @returns {Promise<Array<any>>}
 */
export async function listUserInvocableSkills(ctx, agent, options = {}) {
  const presets = ctx?.get?.('agentPresets')
  let skillRegistry
  if (agent && presets && typeof presets.serviceFor === 'function') {
    try {
      skillRegistry = presets.serviceFor(agent, 'skills')
    } catch {
      skillRegistry = undefined
    }
  }
  skillRegistry ??= ctx?.get?.('skills')
  if (!skillRegistry || typeof skillRegistry.list !== 'function') return []

  const signal = options.signal
  const workingDirectory = ctx?.get?.('workingDirectory')

  let host
  if (agent?.session && workingDirectory && typeof workingDirectory.host === 'function') {
    try {
      host = workingDirectory.host(agent.session)
    } catch {
      host = undefined
    }
  }

  let lookup
  if (host !== undefined && host !== null) {
    lookup = {
      cwd: host.cwd,
      host: host.id,
      ...(agent !== undefined ? { scope: agent } : {}),
      ...(signal !== undefined ? { signal } : {}),
    }
  } else {
    let cwd
    if (agent?.session && workingDirectory && typeof workingDirectory.get === 'function') {
      try {
        cwd = workingDirectory.get(agent.session)
      } catch {
        cwd = undefined
      }
    }
    cwd ??= options.cwd ?? agent?.session?.header?.cwd
    lookup = {
      ...(cwd !== undefined ? { cwd } : {}),
      ...(agent !== undefined ? { scope: agent } : {}),
      ...(signal !== undefined ? { signal } : {}),
    }
  }

  let skills
  try {
    skills = (await skillRegistry.list(lookup)) ?? []
  } catch {
    return []
  }
  if (!Array.isArray(skills)) return []

  return skills.filter((skill) => {
    if (!skill || typeof skill.name !== 'string' || skill.name.length === 0) return false
    // Respect DSH `user-invocable: false` frontmatter policy.
    if (skill.invocation && skill.invocation.userInvocable === false) return false
    return true
  })
}

/**
 * Build an ACP `available_commands_update` payload for an agent.
 * Includes `/preset` automatically when `ctx.agentPresets` is mounted, plus any
 * user-invocable DSH skills passed in `skills` (deduplicated after commands).
 *
 * @param {any} ctx
 * @param {any} agent
 * @param {Array<any>} [skills=[]]
 * @returns {{ sessionUpdate: 'available_commands_update', availableCommands: Array<any> }}
 */
export function buildAvailableCommandsUpdate(ctx, agent, skills = []) {
  const commands = ctx.get?.('commands')
  let list = []
  if (commands && typeof commands.list === 'function') {
    try {
      list = commands.list(agent) ?? []
    } catch {
      list = []
    }
  }

  const seen = new Set()
  const availableCommands = []
  for (const cmd of list) {
    if (!cmd?.name || seen.has(cmd.name)) continue
    seen.add(cmd.name)
    availableCommands.push({
      name: cmd.name,
      description: cmd.description || `Run /${cmd.name}`,
      ...(cmd.input?.hint ? { input: { hint: cmd.input.hint } } : {}),
    })
  }

  if (ctx.get?.('agentPresets') && !seen.has('preset')) {
    seen.add('preset')
    availableCommands.push({
      name: 'preset',
      description: 'List or switch DeepSeek Harness agent preset (before the first message)',
      input: { hint: '[preset-id]' },
    })
  }

  if ((agent?.ctx?.get?.('agentTeams') ?? ctx.get?.('agentTeams')) && !seen.has('team')) {
    seen.add('team')
    availableCommands.push({
      name: 'team',
      description: 'Inspect or toggle Agent Teams (shared task board) mode',
      input: { hint: '[on|off]' },
    })
  }

  if (Array.isArray(skills)) {
    for (const skill of skills) {
      if (!skill?.name || seen.has(skill.name)) continue
      if (skill.invocation && skill.invocation.userInvocable === false) continue
      seen.add(skill.name)
      availableCommands.push({
        name: skill.name,
        description: formatSkillDescription(skill),
        input: { hint: '[instructions]' },
      })
    }
  }

  return {
    sessionUpdate: 'available_commands_update',
    availableCommands,
  }
}

/**
 * Asynchronously resolve DSH commands, `/preset`, and user-invocable DSH skills
 * into an ACP `available_commands_update` payload.
 *
 * @param {any} ctx
 * @param {any} agent
 * @param {{ cwd?: string, signal?: AbortSignal }} [options]
 * @returns {Promise<{ sessionUpdate: 'available_commands_update', availableCommands: Array<any> }>}
 */
export async function resolveAvailableCommandsUpdate(ctx, agent, options = {}) {
  const skills = await listUserInvocableSkills(ctx, agent, options)
  return buildAvailableCommandsUpdate(ctx, agent, skills)
}

/**
 * Handle built-in `/preset [id]` command directly in the ACP bridge so users can
 * inspect or switch DSH presets from IDEA chat even if a toolbar hides custom configOptions.
 *
 * @param {import('./presets.js').AcpPresetControl | undefined} presetControl
 * @param {string} line
 * @returns {Promise<{ handled: true, ok: boolean, text: string, changed?: boolean } | undefined>}
 */
export async function tryExecutePresetCommand(presetControl, line) {
  const match = /^\/preset(?:\s+(.*))?$/i.exec(line.trim())
  if (!match || !presetControl?.registry) return undefined

  const arg = (match[1] ?? '').trim()
  if (arg.length === 0) {
    const usable = await presetControl.listUsable()
    const current = presetControl.currentId()
    if (usable.length === 0) {
      return { handled: true, ok: true, text: 'No agent presets are currently registered.' }
    }
    const lines = [
      `Current preset: **${current ?? '(none)'}**`,
      '',
      'Available presets (use `/preset <id>` before sending the first message):',
      ...usable.map((p) => {
        const mark = p.id === current ? ' (active)' : p.isDefault ? ' (default)' : ''
        const desc = p.description ? ` — ${p.description}` : ''
        return `- \`${p.id}\`${mark}: ${p.name}${desc}`
      }),
    ]
    return { handled: true, ok: true, text: lines.join('\n') }
  }

  try {
    const committed = await presetControl.select(arg)
    return {
      handled: true,
      ok: true,
      changed: true,
      text: `Switched agent preset to \`${committed}\`.`,
    }
  } catch (error) {
    return {
      handled: true,
      ok: false,
      text: error instanceof Error ? error.message : String(error),
    }
  }
}

/**
 * Handle built-in `/team [on|off]` command directly in the ACP bridge so users
 * can inspect or toggle Agent Teams from IDEA chat even if a toolbar hides
 * custom configOptions.
 *
 * @param {import('./team.js').AcpTeamControl | undefined} teamControl
 * @param {string} line
 * @param {AbortSignal} [signal]
 * @returns {Promise<{ handled: true, ok: boolean, text: string, changed?: boolean } | undefined>}
 */
export async function tryExecuteTeamCommand(teamControl, line, signal) {
  const match = /^\/team(?:\s+(.*))?$/i.exec(line.trim())
  if (!match || !teamControl?.isAvailable()) return undefined

  const arg = (match[1] ?? '').trim().toLowerCase()
  if (arg.length === 0 || arg === 'status') {
    const enabled = teamControl.isEnabled()
    return {
      handled: true,
      ok: true,
      text: [
        `Agent Teams: **${enabled ? 'On' : 'Off'}**`,
        '',
        'Use `/team on` to enable or `/team off` to disable shared task board coordination.',
      ].join('\n'),
    }
  }

  let nextEnabled
  if (arg === 'on' || arg === 'enable' || arg === 'true' || arg === '1') {
    nextEnabled = true
  } else if (arg === 'off' || arg === 'disable' || arg === 'false' || arg === '0') {
    nextEnabled = false
  } else {
    return {
      handled: true,
      ok: false,
      text: `Unknown /team argument "${arg}". Use \`/team\`, \`/team on\`, or \`/team off\`.`,
    }
  }

  try {
    const previous = teamControl.isEnabled()
    await teamControl.setEnabled(nextEnabled, signal)
    return {
      handled: true,
      ok: true,
      changed: previous !== nextEnabled,
      text: nextEnabled
        ? 'Agent Teams enabled (shared task board and coordination tools are now active).'
        : 'Agent Teams disabled (existing tasks and subagents are preserved).',
    }
  } catch (error) {
    return {
      handled: true,
      ok: false,
      text: error instanceof Error ? error.message : String(error),
    }
  }
}

/**
 * Try executing a plain slash-command line through DSH's `ctx.commands`.
 * Returns `undefined` when the line is not a registered command (so the caller
 * falls through to send it as a normal prompt to the model).
 *
 * @param {any} ctx
 * @param {any} agent
 * @param {string} line
 * @param {AbortSignal} signal
 * @returns {Promise<{ handled: true, ok: boolean, text: string } | undefined>}
 */
export async function tryExecuteSlashCommand(ctx, agent, line, signal) {
  const commands = ctx.get?.('commands')
  if (!commands || typeof commands.execute !== 'function') return undefined

  const execution = await commands.execute(agent, line, [], signal)
  if (execution === undefined) return undefined

  const result = execution.result
  if (result.kind === 'error') {
    return {
      handled: true,
      ok: false,
      text: result.text || `Command failed: ${line}`,
    }
  }

  return {
    handled: true,
    ok: true,
    text: result.text || `Executed ${line}`,
  }
}
