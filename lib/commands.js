/**
 * Bridge DSH's `ctx.commands` (`@deepseek-ai/dsh-commands`) and built-in bridge
 * commands (such as `/preset`) to ACP's `available_commands_update` and direct
 * slash-command execution inside `session/prompt`.
 *
 * @module dsh-acp-idea/lib/commands
 */

/**
 * Build an ACP `available_commands_update` payload for an agent.
 * Includes `/preset` automatically when `ctx.agentPresets` is mounted.
 *
 * @param {any} ctx
 * @param {any} agent
 * @returns {{ sessionUpdate: 'available_commands_update', availableCommands: Array<any> }}
 */
export function buildAvailableCommandsUpdate(ctx, agent) {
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
    availableCommands.push({
      name: 'preset',
      description: 'List or switch DeepSeek Harness agent preset (before the first message)',
      input: { hint: '[preset-id]' },
    })
  }

  return {
    sessionUpdate: 'available_commands_update',
    availableCommands,
  }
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
