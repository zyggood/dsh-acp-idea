/**
 * Extracted slash-command dispatch and real-time assistant stream helpers
 * for `IdeaAcpSession`.
 *
 * @module dsh-acp-idea/lib/session-helpers
 */

import { tryExecutePresetCommand, tryExecuteSlashCommand, tryExecuteTeamCommand } from './commands.js'
import { createLocalImageLinkRewriter } from './local-image-links.js'

/**
 * Push a refreshed `config_option_update` notification when available.
 * @param {any} session
 * @param {AbortSignal | undefined} requestSignal
 */
async function pushConfigOptionsUpdate(session, requestSignal) {
  const updatedOptions = await session.configOptions(requestSignal).catch(() => undefined)
  if (updatedOptions) {
    session.enqueueUpdate({
      sessionUpdate: 'config_option_update',
      configOptions: updatedOptions,
    })
  }
}

/**
 * Emit a text response chunk for a completed slash command.
 * @param {any} session
 * @param {{ ok: boolean, text?: string }} outcome
 * @param {string} [suffix='']
 */
function emitSlashCommandText(session, outcome, suffix = '') {
  if (!outcome.text) return
  session.enqueueUpdate({
    sessionUpdate: 'agent_message_chunk',
    content: {
      type: 'text',
      text: `${outcome.ok ? outcome.text : `Error: ${outcome.text}`}${suffix}`,
    },
  })
}

/**
 * Try handling a plain single-line slash command (`/preset`, `/team`, or a
 * registered DSH command). Returns `{ stopReason }` when handled,
 * or `undefined` when the prompt should proceed as a normal user turn.
 *
 * When a DSH command starts a real agent turn (e.g. `/plan <message>` calling
 * `agent.steer(...)`), optional `hooks` let `IdeaAcpSession` claim that turn
 * and keep streaming updates until quiescence instead of dropping the turn.
 *
 * @param {any} session
 * @param {string} slashLine
 * @param {AbortSignal | undefined} requestSignal
 * @param {{
 *   beforeDshCommand?: () => Promise<void> | void,
 *   afterDshCommandUnhandled?: () => void,
 *   afterDshCommandIdle?: () => void,
 *   checkDshCommandStartedTurn?: () => boolean,
 *   waitForDshCommandTurn?: () => Promise<{ stopReason: string }>,
 *   onDshCommandError?: () => void,
 * }} [hooks]
 * @returns {Promise<{ stopReason: string } | undefined>}
 */
export async function tryHandleSessionSlashCommand(session, slashLine, requestSignal, hooks = undefined) {
  const presetCmd = await tryExecutePresetCommand(session.presetControl, slashLine)
  if (presetCmd !== undefined) {
    if (presetCmd.changed) {
      session.emitModeChangeIfNeeded()
      session.pushAvailableCommands()
      await pushConfigOptionsUpdate(session, requestSignal)
    }
    emitSlashCommandText(session, presetCmd)
    await session.outputTail
    return { stopReason: 'end_turn' }
  }

  const previousSuppress = session.suppressConfigUpdateOnTeamChange
  session.suppressConfigUpdateOnTeamChange = true
  let teamCmd
  try {
    teamCmd = await tryExecuteTeamCommand(session.teamControl, slashLine, requestSignal)
  } finally {
    session.suppressConfigUpdateOnTeamChange = previousSuppress
  }
  if (teamCmd !== undefined) {
    if (teamCmd.changed) {
      await pushConfigOptionsUpdate(session, requestSignal)
    }
    emitSlashCommandText(session, teamCmd)
    await session.outputTail
    return { stopReason: 'end_turn' }
  }

  await hooks?.beforeDshCommand?.()
  let cmdOutcome
  try {
    cmdOutcome = await tryExecuteSlashCommand(session.ctx, session.agent, slashLine, requestSignal)
  } catch (error) {
    hooks?.onDshCommandError?.()
    throw error
  }
  if (cmdOutcome === undefined) {
    hooks?.afterDshCommandUnhandled?.()
    return undefined
  }
  const turnStarted = hooks?.checkDshCommandStartedTurn?.() === true
  emitSlashCommandText(session, cmdOutcome, turnStarted ? '\n\n' : '')
  session.emitModeChangeIfNeeded()
  if (turnStarted && typeof hooks?.waitForDshCommandTurn === 'function') {
    return hooks.waitForDshCommandTurn()
  }
  hooks?.afterDshCommandIdle?.()
  await session.outputTail
  return { stopReason: 'end_turn' }
}

/**
 * Handle one real-time `agent/assistant-stream` frame for token-by-token IDEA
 * streaming, isolating buffered text rewriters by `attemptId` so unrelated
 * attempts never corrupt or flush each other's partial image links.
 *
 * @param {any} session
 * @param {any} frame
 */
export function handleAssistantStreamFrame(session, frame) {
  if (session.closing !== undefined || !frame) return

  if (frame.type === 'start') {
    const owned = frame.turn !== undefined ? session.ownsTurn(frame.turn) : session.ownsActiveTurn()
    if (!owned) {
      if (session.activeStream?.attemptId === frame.attemptId) {
        session.activeStream = undefined
      }
      return
    }
    session.activeStream = {
      attemptId: frame.attemptId,
      turn: frame.turn,
      streamedText: false,
      streamedReasoning: false,
      textRewriter: createLocalImageLinkRewriter(),
    }
    return
  }

  if (frame.type === 'chunk') {
    const chunk = frame.chunk
    if (!chunk || !session.ownsActiveTurn()) return
    if (!session.activeStream || session.activeStream.attemptId !== frame.attemptId) {
      session.activeStream = {
        attemptId: frame.attemptId,
        turn: session.inflight?.turn,
        streamedText: false,
        streamedReasoning: false,
        textRewriter: createLocalImageLinkRewriter(),
      }
    }
    if (chunk.type === 'text-delta' && typeof chunk.text === 'string' && chunk.text.length > 0) {
      session.activeStream.textRewriter ??= createLocalImageLinkRewriter()
      // IDEA renders Markdown locally with Swing: a bare Windows path never
      // becomes an image URL, so project completed local image links onto
      // `file:` URLs; a possibly partial link stays buffered for the next delta.
      const text = session.activeStream.textRewriter.push(chunk.text)
      session.activeStream.streamedText = true
      if (text.length > 0) {
        session.enqueueUpdate({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text },
        })
      }
    } else if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string' && chunk.text.length > 0) {
      session.activeStream.streamedReasoning = true
      session.enqueueUpdate({
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: chunk.text },
      })
    }
    return
  }

  if (frame.type === 'end') {
    // Only the stream that owns the buffered text may flush it; an unrelated
    // attempt ending must not release a partial link into the wrong message.
    if (session.activeStream?.attemptId === frame.attemptId) {
      const tail = session.activeStream.textRewriter?.flush() ?? ''
      if (tail.length > 0) {
        session.enqueueUpdate({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: tail },
        })
      }
      session.activeStream = undefined
    }
  }
}
