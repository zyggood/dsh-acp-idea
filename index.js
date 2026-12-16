/**
 * `dsh-acp-idea` — JetBrains IntelliJ IDEA-native Agent Client Protocol (ACP)
 * bridge plugin for DeepSeek Harness (`dsh`).
 *
 * Dual-mode transport:
 * 1. **Stdio mode** (`dsh --profile acp`, `config.stream`, or `config.transport === 'stdio'`):
 *    Binds directly to process stdio (or an injected test stream).
 * 2. **Desktop / Web loopback bridge mode** (default when installed in DSH Desktop):
 *    Starts a loopback-only (`127.0.0.1`) token-authenticated NDJSON-RPC server and
 *    publishes `$DSH_HOME/acp-idea/endpoint.json`, allowing IntelliJ IDEA to connect
 *    directly into the live Desktop runtime (inheriting all Desktop providers, models,
 *    plugins, and sessions) with <50ms startup latency and zero impact on Desktop UI.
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
import { startDesktopAcpBridge } from './lib/desktop-bridge.js'
import { loadDshDepsSync, requireDshModuleSync } from './lib/dsh-runtime.js'
import { AcpMcpConfigError } from './lib/mcp.js'
import { AcpModelConfigError } from './lib/model-control.js'
import { AcpModeError } from './lib/modes.js'
import {
  buildApprovalPermissionRequest,
  buildQuestionPermissionRequest,
  canBridgeUserQuestion,
} from './lib/permissions.js'
import { AcpPresetError } from './lib/presets.js'
import { readPersistedSessionMeta } from './lib/replay.js'
import { IdeaAcpSession } from './lib/session.js'

const DEFAULT_SESSION_LIST_PAGE_SIZE = 100
const AGENT_NAME = 'deepseek-harness-idea'
const AGENT_TITLE = 'DeepSeek Harness (IDEA)'
const AGENT_VERSION = '0.1.3'

/** Stable Cordis plugin name. */
export const name = 'acp-idea'

/** Core DSH services required by the interactive ACP bridge. */
export const inject = ['agents', 'llm', 'sessionPersistence', 'sessions']

function applySchemaLabels(node, en, zh) {
  if (typeof node?.i18n === 'function') return node.i18n({ en, zh })
  if (typeof node?.description === 'function') return node.description(en)
  return node
}

function createPluginConfigSchema() {
  try {
    const mod = requireDshModuleSync('@deepseek-ai/schemastery')
    const Schema = mod?.default ?? mod
    if (typeof Schema?.object !== 'function') return undefined

    const maskMode = applySchemaLabels(
      Schema.union([
        applySchemaLabels(Schema.const('off'), 'Off — keep all DSH built-in tools', '关闭 — 保留全部 DSH 内置工具'),
        applySchemaLabels(
          Schema.const('file-io'),
          'File I/O — mask DSH read / edit / write / apply_patch when IDEA MCP is active',
          '屏蔽文件读写 — 当 IDEA MCP 就绪时屏蔽 DSH 的 read / edit / write / apply_patch',
        ),
        applySchemaLabels(
          Schema.const('file-and-search'),
          'File & Search — mask DSH file I/O plus glob / grep when IDEA MCP is active',
          '屏蔽文件读写与搜索 — 当 IDEA MCP 就绪时屏蔽文件读写与 glob / grep',
        ),
      ]).default('off'),
      'Mask overlapping DSH built-in tools in IDEA sessions (automatically fail-open when IDEA MCP is unavailable)',
      '在 IDEA 会话中屏蔽与 IDEA MCP 功能重叠的 DSH 内置工具（IDEA MCP 未连接时自动回退保留）',
    )

    const extraDeny = applySchemaLabels(
      Schema.array(Schema.string()).default([]),
      'Extra DSH built-in tool names to mask when masking mode is enabled',
      '开启屏蔽模式时额外屏蔽的 DSH 内置工具名列表',
    )

    return Schema.object({
      maskDshTools: typeof maskMode.volatile === 'function' ? maskMode.volatile() : maskMode,
      extraDenyTools: typeof extraDeny.volatile === 'function' ? extraDeny.volatile() : extraDeny,
    })
  } catch {
    return undefined
  }
}

/** Live plugin configuration schema surfaced in DSH Desktop Plugin Settings. */
export const Config = createPluginConfigSchema()

/**
 * Resolve the effective default provider/model for newly created sessions.
 * Prefers explicit plugin config, then Desktop's live `agentDefaultModel` service.
 * @param {any} ctx
 * @param {any} config
 */
function resolveDefaultRoute(ctx, config) {
  if (config.provider !== undefined && config.model !== undefined) {
    return { provider: config.provider, model: config.model }
  }
  try {
    const liveDefault = ctx.get?.('agentDefaultModel')?.currentSelection?.()
    if (liveDefault?.provider && liveDefault?.model) {
      return {
        provider: config.provider ?? liveDefault.provider,
        model: config.model ?? liveDefault.model,
        ...(liveDefault.reasoningEffort !== undefined ? { reasoningEffort: liveDefault.reasoningEffort } : {}),
      }
    }
  } catch {
    // ignore unavailable default-model service
  }
  if (config.provider !== undefined || config.model !== undefined) {
    return {
      ...(config.provider !== undefined ? { provider: config.provider } : {}),
      ...(config.model !== undefined ? { model: config.model } : {}),
    }
  }
  return undefined
}

function agentOptionsFor(route) {
  if (!route) return {}
  return {
    ...(route.provider !== undefined ? { provider: route.provider } : {}),
    ...(route.model !== undefined ? { model: route.model } : {}),
  }
}

function initialSelectionFor(route) {
  if (!route || route.provider === undefined || route.model === undefined) return undefined
  return {
    provider: route.provider,
    model: route.model,
    ...(route.reasoningEffort !== undefined ? { reasoningEffort: route.reasoningEffort } : {}),
  }
}

function resolveSessionListPageSize(value) {
  const resolved = value ?? DEFAULT_SESSION_LIST_PAGE_SIZE
  if (!Number.isSafeInteger(resolved) || resolved < 1) {
    throw new Error('acp-idea: sessionListPageSize must be a positive safe integer')
  }
  return resolved
}

/**
 * Attach one ACP JSON-RPC connection onto a bidirectional NDJSON stream.
 * Each IDEA window gets its own isolated connection & session table while sharing
 * the host DSH services (`agents`, `llm`, `sessions`, `commands`, `planMode`, etc.).
 */
function attachAcpConnection(ctx, deps, config, stream, bridgeMeta = {}) {
  const { PROTOCOL_VERSION, RequestError, agent: createAgentRouter, methods } = deps.acp
  const { brandString } = deps.brand
  const { errorChain } = deps.llm
  const clientEnv = bridgeMeta.clientEnv ?? {}
  /** Shared across all connections of this bridge so `session/load` can hand off cleanly. */
  const bridgeRegistry = bridgeMeta.bridgeRegistry ?? new Map()

  const invalidParams = (detail) => RequestError.invalidParams(undefined, detail)
  const internalError = (detail) => RequestError.internalError(undefined, detail)

  const persistence = ctx.sessionPersistence
  const logger = ctx.logger
  const sessionListPageSize = resolveSessionListPageSize(config.sessionListPageSize)
  const maskConfig = {
    getMaskDshTools: () => config.maskDshTools,
    getExtraDenyTools: () => config.extraDenyTools,
  }
  const sessions = new Map()
  const activating = new Set()
  const listeners = []

  let closed = false
  let imagePromptEnabled = false

  const ownedRecord = (liveAgent) => {
    const record = sessions.get(liveAgent?.session?.id)
    return record?.owns(liveAgent) === true ? record : undefined
  }

  /** Match only when this IDEA connection owns the Agent's currently active turn. */
  const ownedActiveTurnRecord = (liveAgent) => {
    const record = ownedRecord(liveAgent)
    return record?.ownsActiveTurn() === true ? record : undefined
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

  const on = (event, handler) => {
    const dispose = ctx.on(event, handler)
    if (typeof dispose === 'function') listeners.push(dispose)
  }

  // ---- Per-connection DSH event subscriptions (auto-unwound on disconnect) ----

  on('agent/assistant-stream', ({ agent: liveAgent, frame }) => {
    ownedRecord(liveAgent)?.onAssistantStream(frame)
  })

  on('session/event', (session, event) => {
    const record = sessions.get(session.header.id)
    if (record?.ownsSession(session) === true) {
      record.onSessionEvent(session, event)
    }
  })

  on('agent/inbox/claimed', ({ agent: liveAgent, message, turn }) => {
    ownedRecord(liveAgent)?.onInboxClaimed(message, turn)
  })

  on('agent/error', ({ agent: liveAgent, error }) => {
    ownedRecord(liveAgent)?.onAgentError(error)
  })

  on('agent/status', ({ agent: liveAgent, status }) => {
    ownedRecord(liveAgent)?.onAgentStatus(status)
  })

  on('agent/disposed', ({ agent: liveAgent }) => {
    const record = ownedRecord(liveAgent)
    if (record === undefined) return
    const sessionId = liveAgent?.session?.id
    if (sessions.get(sessionId) === record) sessions.delete(sessionId)
    if (bridgeRegistry.get(sessionId)?.record === record) bridgeRegistry.delete(sessionId)
    record.onExternalAgentDisposed()
  })

  on('llm/adapters-updated', () => {
    for (const record of sessions.values()) record.topologyChanged()
  })

  on('commands/change', () => {
    for (const record of sessions.values()) record.pushAvailableCommands()
  })

  on('skills/change', () => {
    for (const record of sessions.values()) record.pushAvailableCommands()
  })

  on('permission-presets/catalog-changed', () => {
    for (const record of sessions.values()) record.emitModeChangeIfNeeded()
  })

  on('tools/change', () => {
    for (const record of sessions.values()) record.onToolsChanged()
  })

  // Enhanced interactive approval bridge with session-level allow_always / reject_always.
  // Strictly scoped to turns owned by this IDEA prompt so DSH Desktop turns keep their own UI prompts.
  on('approval/request', (request, next) => {
    const record = ownedActiveTurnRecord(request.agent)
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
  // Strictly scoped to turns owned by this IDEA prompt so DSH Desktop turns keep their own UI prompts.
  on('user-questions/request', (request, next) => {
    const record = ownedActiveTurnRecord(request.agent)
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

    // Case A: Already active on THIS connection (IDEA frequently calls session/load when
    // switching tabs or clicking a live session in the sidebar without closing it first).
    const existingHere = sessions.get(sessionId)
    if (existingHere !== undefined) {
      if (replay) {
        await existingHere.replayHistory()
      }
      const configOptions = await existingHere.configOptions(signal)
      const modes = existingHere.modesState()
      queueMicrotask(() => existingHere.pushAvailableCommands())
      return {
        ...(modes ? { modes } : {}),
        configOptions,
      }
    }

    // Case B: Active on ANOTHER connection of this bridge (e.g. IDEA connection pool handoff).
    // Gracefully release the previous connection's handle before resuming here.
    const existingOther = bridgeRegistry.get(sessionId)
    if (existingOther !== undefined && existingOther.sessions !== sessions) {
      try {
        existingOther.sessions.delete(sessionId)
        bridgeRegistry.delete(sessionId)
        await existingOther.record.close('handed off to new ACP connection')
      } catch {
        // continue to attempt resume
      }
    }

    if (activating.has(sessionId)) {
      throw invalidParams(`session is already active: ${sessionId}`)
    }
    const existingLiveAgent = ctx.agents.get(sessionId)
    if (existingLiveAgent === undefined && ctx.sessions.get(sessionId) !== undefined) {
      throw invalidParams(`session is already active: ${sessionId}`)
    }
    activating.add(sessionId)
    try {
      const route = resolveDefaultRoute(ctx, config)
      let record

      // Case C: Already active in DSH Desktop (`ctx.agents.get(sessionId)` exists).
      // Attach IDEA as a non-owning view so the user can seamlessly hand off from
      // Desktop back to IDEA without `session is already active` errors.
      if (existingLiveAgent !== undefined) {
        const header = existingLiveAgent.session?.header
        if (header === undefined || header.origin === 'subagent' || header.parentSession !== undefined) {
          throw invalidParams(`session is not loadable: ${sessionId}`)
        }
        if (!(await sameDirectory(header.cwd, params.cwd))) {
          throw invalidParams(`session cwd does not match: ${params.cwd}`)
        }
        try {
          record = await IdeaAcpSession.attach(ctx, deps, {
            agent: existingLiveAgent,
            cwd: params.cwd,
            mcpServers: params.mcpServers ?? [],
            clientEnv,
            maskConfig,
            fallbackSelection: initialSelectionFor(route),
            notify,
          })
        } catch (error) {
          if (error instanceof AcpMcpConfigError) throw invalidParams(error.message)
          throw error
        }
      } else {
        const persisted = (await persistence.stat(sessionId, { signal }))?.header
        if (persisted === undefined || persisted.origin === 'subagent' || persisted.parentSession !== undefined) {
          throw invalidParams(`session is not loadable: ${sessionId}`)
        }
        if (!(await sameDirectory(persisted.cwd, params.cwd))) {
          throw invalidParams(`session cwd does not match: ${params.cwd}`)
        }

        try {
          record = await IdeaAcpSession.resume(ctx, deps, {
            sessionId,
            cwd: params.cwd,
            mcpServers: params.mcpServers ?? [],
            agentPreset: config.agentPreset,
            persistedPreset: persisted.agentPreset,
            clientEnv,
            maskConfig,
            agentOptions: agentOptionsFor(route),
            fallbackSelection: initialSelectionFor(route),
            signal,
            notify,
          })
        } catch (error) {
          if (error instanceof AcpMcpConfigError) throw invalidParams(error.message)
          throw error
        }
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
      bridgeRegistry.set(sessionId, { sessions, record })
      try {
        if (replay) {
          await record.replayHistory()
        }
        const configOptions = await record.configOptions(signal)
        const modes = record.modesState()
        assertOpen()
        queueMicrotask(() => record.pushAvailableCommands())
        return {
          ...(modes ? { modes } : {}),
          configOptions,
        }
      } catch (error) {
        sessions.delete(sessionId)
        if (bridgeRegistry.get(sessionId)?.record === record) bridgeRegistry.delete(sessionId)
        await record.close('session activation failed')
        throw error
      }
    } finally {
      activating.delete(sessionId)
    }
  }

  // ---- ACP JSON-RPC handlers ----

  const implementation = {
    async initialize(_params) {
      const route = resolveDefaultRoute(ctx, config)
      imagePromptEnabled = await supportsAcpImagePrompts(ctx, route?.provider, route?.model)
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
      const route = resolveDefaultRoute(ctx, config)
      let record
      try {
        record = await IdeaAcpSession.create(ctx, deps, {
          sessionId,
          cwd: params.cwd,
          mcpServers: params.mcpServers ?? [],
          agentPreset: config.agentPreset,
          clientEnv,
          maskConfig,
          agentOptions: agentOptionsFor(route),
          fallbackSelection: initialSelectionFor(route),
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
      bridgeRegistry.set(sessionId, { sessions, record })
      try {
        const configOptions = await record.configOptions(signal)
        const modes = record.modesState()
        assertOpen()
        // Do NOT force-flush on session/new: IDEA speculatively prepares blank sessions
        // before the user sends any message, so defer persistence until a real turn runs.
        queueMicrotask(() => record.pushAvailableCommands())
        return {
          sessionId,
          ...(modes ? { modes } : {}),
          configOptions,
        }
      } catch (error) {
        sessions.delete(sessionId)
        if (bridgeRegistry.get(sessionId)?.record === record) bridgeRegistry.delete(sessionId)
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
            // Hide blank speculative sessions (0 user/assistant messages) from IDEA's history list
            // so IDEA never displays raw-UUID ghost entries.
            if (!meta.hasMessages) return undefined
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
        if (error instanceof AcpModelConfigError || error instanceof AcpPresetError) {
          throw invalidParams(error.message)
        }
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
        if (bridgeRegistry.get(sessionId)?.record === record) bridgeRegistry.delete(sessionId)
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
    for (const dispose of listeners.splice(0)) {
      try {
        dispose()
      } catch {
        // ignore listener cleanup error
      }
    }
    const records = [...sessions.values()]
    quiescing = (async () => {
      const disposals = await Promise.allSettled(records.map((r) => r.close('ACP bridge disposed')))
      for (const record of records) {
        if (sessions.get(record.agent.session.id) === record) {
          sessions.delete(record.agent.session.id)
        }
        if (bridgeRegistry.get(record.agent.session.id)?.record === record) {
          bridgeRegistry.delete(record.agent.session.id)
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

  const closedPromise = connection.closed
    .catch((error) => {
      logger?.warn?.(`acp-idea: connection closed with an error: ${String(error)}`)
    })
    .then(quiesce)
    .catch((error) => {
      logger?.warn?.(`acp-idea: connection-close teardown failed: ${String(error)}`)
    })

  return { closed: closedPromise, quiesce }
}

/**
 * Mount the JetBrains IDEA-native ACP server on a Cordis context.
 * @param {any} ctx
 * @param {{
 *   provider?: string,
 *   model?: string,
 *   sessionListPageSize?: number,
 *   stream?: any,
 *   transport?: 'auto' | 'stdio' | 'desktop-bridge',
 *   host?: string,
 *   port?: number,
 *   endpointPath?: string,
 *   maskDshTools?: 'off' | 'file-io' | 'file-and-search',
 *   extraDenyTools?: string[],
 * }} [rawConfig]
 */
export function apply(ctx, rawConfig = {}) {
  const config = rawConfig ?? {}
  const deps = loadDshDepsSync()
  const { ndJsonStream } = deps.acp

  // 1. Explicit test stream
  if (config.stream) {
    const handle = attachAcpConnection(ctx, deps, config, config.stream)
    ctx.effect(() => handle.quiesce, 'acp-idea.stream')
    return
  }

  // 2. Stdio transport (explicitly requested or running inside `dsh --profile acp`)
  const useStdio =
    config.transport === 'stdio' ||
    (config.transport !== 'desktop-bridge' && ctx.get?.('acpAppStartup') !== undefined)

  if (useStdio) {
    const stream = ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin))
    const handle = attachAcpConnection(ctx, deps, config, stream)
    ctx.effect(() => handle.quiesce, 'acp-idea.stdio')
    return
  }

  // 3. Desktop / Web profile: expose local loopback ACP bridge (127.0.0.1) without touching stdio.
  const bridgeRegistry = new Map()
  const bridge = startDesktopAcpBridge({
    host: config.host,
    port: config.port,
    endpointPath: config.endpointPath,
    logger: ctx.logger,
    ndJsonStream,
    onConnection: (stream, meta) => attachAcpConnection(ctx, deps, config, stream, { ...meta, bridgeRegistry }),
  })
  ctx.effect(() => bridge.close, 'acp-idea.desktop-bridge')
}
