/**
 * Bridge DSH's `ctx.commands` (`@deepseek-ai/dsh-commands`) to ACP's
 * `available_commands_update` and direct slash-command execution inside `session/prompt`.
 *
 * @module dsh-acp-idea/lib/commands
 */

/**
 * Build an ACP `available_commands_update` payload for an agent.
 * @param {any} ctx
 * @param {any} agent
 * @returns {{ sessionUpdate: 'available_commands_update', availableCommands: Array<any> }}
 */
export function buildAvailableCommandsUpdate(ctx, agent) {
  const commands = ctx.get?.('commands')
  if (!commands || typeof commands.list !== 'function') {
    return {
      sessionUpdate: 'available_commands_update',
      availableCommands: [],
    }
  }

  let list = []
  try {
    list = commands.list(agent) ?? []
  } catch {
    list = []
  }

  const availableCommands = list.map((cmd) => ({
    name: cmd.name,
    description: cmd.description || `Run /${cmd.name}`,
    ...(cmd.input?.hint ? { input: { hint: cmd.input.hint } } : {}),
  }))

  return {
    sessionUpdate: 'available_commands_update',
    availableCommands,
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
