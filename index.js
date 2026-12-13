/**
 * `dsh-acp-idea` — JetBrains IntelliJ IDEA-native Agent Client Protocol (ACP)
 * bridge plugin for DeepSeek Harness (`dsh`).
 *
 * Unlike `@deepseek-ai/dsh-acp` (which is deliberately automation-only), this
 * plugin exposes the complete interactive ACP v1 surface tailored for IntelliJ IDEA:
 * - Real-time streaming (`agent/assistant-stream` -> `agent_thought_chunk` / `agent_message_chunk`)
 * - Rich tool cards (`kind`, `title`, absolute `locations`, and native `{ type: "diff" }` review)
 * - `embeddedContext` (`resource` / `resource_link` / `image` prompt admission)
 * - Full `session/load` history replay + `session/list` (`title`, `updatedAt`) + `session_info_update`
 * - Modes (`session/set_mode` + `current_mode_update`) backed by DSH `planMode` + `permissionPresets`
 * - Model & reasoning effort switching (`configOptions` / `session/set_config_option`)
 * - Todo list -> ACP `plan` updates
 * - DSH slash commands -> `available_commands_update` + direct execution in `session/prompt`
 * - Interactive permissions (`allow_once`, `allow_always`, `reject_once`, `reject_always`)
 *   and `user-questions/request` (including `exit_plan_mode` plan-review!)
 * - Full MCP mounting (stdio + Streamable HTTP, incl. IDEA built-in MCP via `use_idea_mcp: true`)
 *
 * @module dsh-acp-idea
 */

import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { Readable, Writable } from 'node:stream'
import {
  compareSessionIds,
  decodeSessionListCursor,
  encodeSessionListCursor,
  isAfterSessionListCursor,
  sameDirectory,
  validateWorkspaceParams,
} from './lib/codec.js'
import { supportsAcpImagePrompts } from './lib/content.js'
import { loadDshDepsSync } from './lib/dsh-runtime.js'
import { AcpMcpConfigError } from './lib/mcp.js'
import { AcpModelConfigError } from './lib/model-control.js'
import { AcpModeError } from './lib/modes.js'
import {
  buildApprovalPermissionRequest,
  buildQuestionPermissionRequest,
  canBridgeUserQuestion,
} from './lib/permissions.js'
import { readPersistedSessionMeta } from './lib/replay.js'
import { IdeaAcpSession } from './lib/session.js'

const DEFAULT_SESSION_LIST_PAGE_SIZE = 100
const AGENT_NAME = 'deepseek-harness-idea'
const AGENT_TITLE = 'DeepSeek Harness (IDEA)'
const AGENT_VERSION = '0.1.0'

/** Stable Cordis plugin name. */
export const name = 'acp-idea'

/** Core DSH services required by the interactive ACP bridge. */
export const inject = ['agents', 'llm', 'sessionPersistence', 'sessions']

function agentOptions(config) {
  return {
    ...(config.provider !== undefined ? { provider: config.provider } : {}),
    ...(config.model !== undefined ? { model: config.model } : {}),
  }
}

function initialSelection(config) {
  return config.provider === undefined || config.model === undefined
    ? undefined
    : { provider: config.provider, model: config.model }
}

function resolveSessionListPageSize(value) {
  const resolved = value ?? DEFAULT_SESSION_LIST_PAGE_SIZE
  if (!Number.isSafeInteger(resolved) || resolved < 1) {
    throw new Error('acp-idea: sessionListPageSize must be a positive safe integer')
  }
  return resolved
}

/**
 * Mount the JetBrains IDEA-native ACP server on a Cordis context.
 * @param {any} ctx
 * @param {{ provider?: string, model?: string, sessionListPageSize?: number, stream?: any }} [rawConfig]
 */
export function apply(ctx, rawConfig = {}) {
  const config = rawConfig ?? {}
  const deps = loadDshDepsSync()
  const { PROTOCOL_VERSION, RequestError, agent: createAgentRouter, methods, ndJsonStream } = deps.acp
  const { brandString } = deps.brand
  const { errorChain } = deps.llm

  const invalidParams = (detail) => RequestError.invalidParams(undefined, detail)
  const internalError = (detail) => RequestError.internalError(undefined, detail)

  const persistence = ctx.sessionPersistence
  const logger = ctx.logger
  const sessionListPageSize = resolveSessionListPageSize(config.sessionListPageSize)
  const sessions = new Map()
  const activating = new Set()

  let closed = false
  let imagePromptEnabled = false
  let clientCapabilities = {}

  const ownedRecord = (liveAgent) => {
    const record = sessions.get(liveAgent?.session?.id)
    return record?.owns(liveAgent) === true ? record : undefined
  }

  const assertOpen = () => {
    if (closed) throw internalError('the ACP bridge has been disposed')
  }

  const requireSession = (sessionId) => {
    const record = sessions.get(sessionId)
    if (record === undefined) throw invalidParams(`unknown session: ${sessionId}`)
    return record
  }

  const notify = async (notification) => {
    try {
      await conn.notify(methods.client.session.update, notification)
    } catch (error) {
      logger?.warn?.(`acp-idea: session/update failed: ${String(error)}`)
    }
  }

  // ---- DSH event subscriptions ----

  ctx.on('agent/assistant-stream', ({ agent: liveAgent, frame }) => {
    ownedRecord(liveAgent)?.onAssistantStream(frame)
  })

  ctx.on('session/event', (session, event) => {
    const record = sessions.get(session.header.id)
    if (record?.ownsSession(session) === true) {
      record.onSessionEvent(session, event)
    }
  })

  ctx.on('agent/inbox/claimed', ({ agent: liveAgent, message, turn }) => {
    ownedRecord(liveAgent)?.onInboxClaimed(message, turn)
  })

  ctx.on('agent/error', ({ agent: liveAgent, error }) => {
    ownedRecord(liveAgent)?.onAgentError(error)
  })

  ctx.on('agent/status', ({ agent: liveAgent, status }) => {
    ownedRecord(liveAgent)?.onAgentStatus(status)
  })

  ctx.on('llm/adapters-updated', () => {
    for (const record of sessions.values()) record.topologyChanged()
  })

  ctx.on('commands/change', () => {
    for (const record of sessions.values()) record.pushAvailableCommands()
  })

  ctx.on('permission-presets/catalog-changed', () => {
    for (const record of sessions.values()) record.emitModeChangeIfNeeded()
  })

  // Enhanced interactive approval bridge with session-level allow_always / reject_always.
  ctx.on('approval/request', (request, next) => {
    const record = ownedRecord(request.agent)
    if (record === undefined) return next()

    const remembered = record.permissionMemory.check(request.toolName)
    if (remembered !== undefined) {
      return Promise.resolve(remembered)
    }

    return record.drainUpdates().then(() => {
      const callRecord = record.getCallRecord(request.callId)
      const params = buildApprovalPermissionRequest(record.agent.session.id, request, callRecord)
      return conn
        .request(methods.client.session.requestPermission, params, { signal: request.signal })
        .then(({ outcome }) => record.permissionMemory.applyOutcome(request.toolName, outcome))
        .catch(() => 'cancelled')
    })
  })

  // Bridge single-select user-questions (including `exit_plan_mode` plan review!) into ACP permissions.
  ctx.on('user-questions/request', (request, next) => {
    const record = ownedRecord(request.agent)
    if (record === undefined || !canBridgeUserQuestion(request)) return next()

    return record.drainUpdates().then(() => {
      const { params, labelByOptionId, questionId } = buildQuestionPermissionRequest(
        record.agent.session.id,
        request,
      )
      return conn
        .request(methods.client.session.requestPermission, params, { signal: request.signal })
        .then(({ outcome }) => {
          if (!outcome || outcome.outcome === 'cancelled') {
            throw new Error('user question cancelled')
          }
          const chosen = labelByOptionId.get(outcome.optionId)
          if (chosen === undefined) {
            throw new Error(`unknown option selected: ${outcome.optionId}`)
          }
          return {
            answers: [{ id: questionId, selected: [chosen] }],
          }
        })
    })
  })

  /** Shared helper for `session/load` and `session/resume`. */
  async function activatePersistedSession(params, signal, { replay }) {
    assertOpen()
    validateWorkspaceParams(params, invalidParams)
    const sessionId = brandString(params.sessionId)
    if (sessions.has(sessionId) || activating.has(sessionId) || ctx.sessions.get(sessionId) !== undefined) {
      throw invalidParams(`session is already active: ${sessionId}`)
    }
    activating.add(sessionId)
    try {
      const persisted = (await persistence.stat(sessionId, { signal }))?.header
      if (persisted === undefined || persisted.origin === 'subagent' || persisted.parentSession !== undefined) {
        throw invalidParams(`session is not loadable: ${sessionId}`)
      }
      if (!(await sameDirectory(persisted.cwd, params.cwd))) {
        throw invalidParams(`session cwd does not match: ${params.cwd}`)
      }

      let record
      try {
        record = await IdeaAcpSession.resume(ctx, deps, {
          sessionId,
          cwd: params.cwd,
          mcpServers: params.mcpServers ?? [],
          agentOptions: agentOptions(config),
          fallbackSelection: initialSelection(config),
          signal,
          notify,
        })
      } catch (error) {
        if (error instanceof AcpMcpConfigError) throw invalidParams(error.message)
        throw error
      }

      if (!(await sameDirectory(record.agent.session.header.cwd, params.cwd))) {
        await record.close('session restore cwd mismatch')
        throw invalidParams(`session cwd does not match: ${params.cwd}`)
      }
      if (closed) {
        await record.close('connection closed during session restore')
        throw internalError('connection closed during session restore')
      }

      sessions.set(sessionId, record)
      try {
        if (replay) {
          await record.replayHistory()
        }
        const configOptions = await record.configOptions(signal)
        const modes = record.modesState()
        assertOpen()
        // Advertise slash commands right after session activation.
        queueMicrotask(() => record.pushAvailableCommands())
        return {
          ...(modes ? { modes } : {}),
          configOptions,
        }
      } catch (error) {
        sessions.delete(sessionId)
        await record.close('session activation failed')
        throw error
      }
    } finally {
      activating.delete(sessionId)
    }
  }

  // ---- ACP JSON-RPC handlers ----

  const implementation = {
    async initialize(params) {
      clientCapabilities = params?.clientCapabilities ?? {}
      imagePromptEnabled = await supportsAcpImagePrompts(ctx, config.provider, config.model)
      return {
        protocolVersion: PROTOCOL_VERSION,
        agentInfo: {
          name: AGENT_NAME,
          title: AGENT_TITLE,
          version: AGENT_VERSION,
        },
        agentCapabilities: {
          loadSession: true,
          mcpCapabilities: {
            http: true,
            sse: false,
          },
          promptCapabilities: {
            image: imagePromptEnabled,
            audio: false,
            embeddedContext: true,
          },
          sessionCapabilities: {
            list: {},
            resume: {},
            close: {},
          },
        },
        authMethods: [],
      }
    },

    authenticate(_params) {
      return Promise.resolve({})
    },

    async newSession(params, signal) {
      assertOpen()
      validateWorkspaceParams(params, invalidParams)
      const sessionId = brandString(randomUUID())
      let record
      try {
        record = await IdeaAcpSession.create(ctx, deps, {
          sessionId,
          cwd: params.cwd,
          mcpServers: params.mcpServers ?? [],
          agentOptions: agentOptions(config),
          fallbackSelection: initialSelection(config),
          signal,
          notify,
        })
      } catch (error) {
        if (error instanceof AcpMcpConfigError) throw invalidParams(error.message)
        throw error
      }

      if (closed) {
        await record.close('connection closed during session/new')
        throw internalError('connection closed during session/new')
      }

      sessions.set(sessionId, record)
      try {
        const configOptions = await record.configOptions(signal)
        const modes = record.modesState()
        assertOpen()
        await ctx.sessions.flush(record.agent.session)
        assertOpen()
        // Push available slash commands asynchronously right after session/new returns.
        queueMicrotask(() => record.pushAvailableCommands())
        return {
          sessionId,
          ...(modes ? { modes } : {}),
          configOptions,
        }
      } catch (error) {
        sessions.delete(sessionId)
        await record.close('session/new activation failed')
        throw error
      }
    },

    loadSession(params, signal) {
      return activatePersistedSession(params, signal, { replay: true })
    },

    resumeSession(params, signal) {
      return activatePersistedSession(params, signal, { replay: false })
    },

    async listSessions(params, signal) {
      assertOpen()
      if (params?.cwd !== undefined && params.cwd !== null && !isAbsolute(params.cwd)) {
        throw invalidParams(`cwd must be an absolute path: ${params.cwd}`)
      }
      let cursor
      try {
        cursor = decodeSessionListCursor(params?.cursor)
      } catch (error) {
        throw invalidParams(error.message)
      }

      const listed = await persistence.list({ signal })
      const entries = (
        await Promise.all(
          listed.map(async (snapshot) => {
            const { header } = snapshot
            if (
              header.origin === 'subagent' ||
              header.parentSession !== undefined ||
              header.cwd === undefined ||
              !isAbsolute(header.cwd)
            ) {
              return undefined
            }
            if (params?.cwd !== undefined && params.cwd !== null && !(await sameDirectory(header.cwd, params.cwd))) {
              return undefined
            }
            const meta = await readPersistedSessionMeta(ctx, snapshot)
            return {
              sessionId: header.id,
              cwd: header.cwd,
              ...(meta.title ? { title: meta.title } : {}),
              updatedAtMs: meta.updatedAtMs,
              updatedAt: new Date(meta.updatedAtMs).toISOString(),
            }
          }),
        )
      )
        .filter((entry) => entry !== undefined)
        .sort(
          (left, right) =>
            right.updatedAtMs - left.updatedAtMs || compareSessionIds(left.sessionId, right.sessionId),
        )

      const remaining = cursor === undefined ? entries : entries.filter((e) => isAfterSessionListCursor(e, cursor))
      const page = remaining.slice(0, sessionListPageSize)
      const next = remaining.length > page.length ? page.at(-1) : undefined

      return {
        sessions: page.map(({ sessionId, cwd, title, updatedAt }) => ({
          sessionId,
          cwd,
          ...(title ? { title } : {}),
          updatedAt,
        })),
        ...(next === undefined ? {} : { nextCursor: encodeSessionListCursor(next) }),
      }
    },

    async setSessionMode(params) {
      assertOpen()
      const record = requireSession(brandString(params.sessionId))
      try {
        record.setMode(params.modeId)
        await record.drainUpdates()
        return {}
      } catch (error) {
        if (error instanceof AcpModeError) throw invalidParams(error.message)
        throw error
      }
    },

    async setSessionConfigOption(params, signal) {
      assertOpen()
      const record = requireSession(brandString(params.sessionId))
      try {
        return {
          configOptions: await record.setConfig(params.configId, params.value, signal),
        }
      } catch (error) {
        if (error instanceof AcpModelConfigError) throw invalidParams(error.message)
        throw error
      }
    },

    async closeSession(params) {
      assertOpen()
      const sessionId = brandString(params.sessionId)
      const record = requireSession(sessionId)
      try {
        await record.close('ACP session closed')
      } catch (error) {
        throw internalError(`session close failed: ${errorChain(error)}`)
      } finally {
        if (sessions.get(sessionId) === record) sessions.delete(sessionId)
      }
      return {}
    },

    async prompt(params, requestSignal) {
      assertOpen()
      return requireSession(brandString(params.sessionId)).prompt(params, imagePromptEnabled, requestSignal)
    },

    cancel(params) {
      sessions.get(brandString(params.sessionId))?.cancel()
      return Promise.resolve()
    },
  }

  // ---- Wire up ACP stdio transport ----

  const stream = config.stream ?? ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin))
  const router = createAgentRouter({ name: AGENT_NAME })
    .onRequest(methods.agent.initialize, ({ params }) => implementation.initialize(params))
    .onRequest(methods.agent.authenticate, ({ params }) => implementation.authenticate(params))
    .onRequest(methods.agent.session.new, ({ params, signal }) => implementation.newSession(params, signal))
    .onRequest(methods.agent.session.load, ({ params, signal }) => implementation.loadSession(params, signal))
    .onRequest(methods.agent.session.list, ({ params, signal }) => implementation.listSessions(params, signal))
    .onRequest(methods.agent.session.resume, ({ params, signal }) => implementation.resumeSession(params, signal))
    .onRequest(methods.agent.session.close, ({ params }) => implementation.closeSession(params))
    .onRequest(methods.agent.session.setMode, ({ params }) => implementation.setSessionMode(params))
    .onRequest(methods.agent.session.setConfigOption, ({ params, signal }) =>
      implementation.setSessionConfigOption(params, signal),
    )
    .onRequest(methods.agent.session.prompt, ({ params, signal }) => implementation.prompt(params, signal))
    .onNotification(methods.agent.session.cancel, ({ params }) => implementation.cancel(params))

  const connection = router.connect(stream)
  const conn = connection.client

  let quiescing
  const quiesce = () => {
    if (quiescing !== undefined) return quiescing
    closed = true
    const records = [...sessions.values()]
    quiescing = (async () => {
      const disposals = await Promise.allSettled(records.map((r) => r.close('ACP bridge disposed')))
      for (const record of records) {
        if (sessions.get(record.agent.session.id) === record) {
          sessions.delete(record.agent.session.id)
        }
      }
      const failures = []
      for (const result of disposals) {
        if (result.status === 'rejected') failures.push(result.reason)
      }
      if (failures.length > 0) {
        const detail = failures.map((f) => errorChain(f)).join('; ')
        throw new AggregateError(failures, `ACP agent teardown failed for ${failures.length} session(s): ${detail}`)
      }
    })()
    return quiescing
  }

  connection.closed
    .catch((error) => {
      logger?.warn?.(`acp-idea: connection closed with an error: ${String(error)}`)
    })
    .then(quiesce)
    .catch((error) => {
      logger?.warn?.(`acp-idea: connection-close teardown failed: ${String(error)}`)
    })

  ctx.effect(() => quiesce, 'acp-idea.connection')
}
