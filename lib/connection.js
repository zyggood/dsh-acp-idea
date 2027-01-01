/**
 * Per-connection ACP JSON-RPC router, session activation/handoff lifecycle,
 * and DSH event subscriptions.
 *
 * Each IDEA window gets its own isolated connection & session table while sharing
 * the host DSH services (`agents`, `llm`, `sessions`, `commands`, `planMode`, etc.).
 *
 * @module dsh-acp-idea/lib/connection
 */

import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import {
  AGENT_AUTH_METHOD_ID,
  TERMINAL_AUTH_METHOD_ID,
  buildAuthMethods,
  checkAuthStatus,
  resolvePreferredDeepSeekRoute,
  signInWithDeepSeekAccount,
} from './auth.js'
import {
  compareSessionIds,
  decodeSessionListCursor,
  encodeSessionListCursor,
  isAfterSessionListCursor,
  sameDirectory,
  validateWorkspaceParams,
} from './codec.js'
import { supportsAcpImagePrompts } from './content.js'
import { AcpMcpConfigError } from './mcp.js'
import { AcpModelConfigError } from './model-control.js'
import { AcpModeError } from './modes.js'
import {
  buildApprovalPermissionRequest,
  buildQuestionElicitationRequest,
  buildQuestionPermissionRequest,
  canElicitUserQuestion,
  formatDesktopQuestionFallbackNotice,
  isPermissionIntentQuestion,
  parseQuestionElicitationResponse,
} from './permissions.js'
import { buildPlanMarkdownUpdate } from './plan.js'
import { AcpPresetError } from './presets.js'
import { readPersistedSessionMeta } from './replay.js'
import { IdeaAcpSession } from './session.js'
import { AcpTeamError } from './team.js'
import { PACKAGE_VERSION } from './version.js'

const DEFAULT_SESSION_LIST_PAGE_SIZE = 100
const AGENT_NAME = 'deepseek-harness-idea'
const AGENT_TITLE_BRIDGE = 'DeepSeek Harness (IDEA · Bridge)'
const AGENT_TITLE_STANDALONE = 'DeepSeek Harness (IDEA · Standalone)'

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
 * Read a possibly-volatile string config value (`volatile()` schema fields arrive as
 * `{ get() }` handles in DSH Desktop Plugin Settings).
 * @param {unknown} value
 * @returns {string}
 */
function resolveConfigString(value) {
  if (typeof value === 'string') return value
  if (value && typeof value.get === 'function') {
    try {
      const live = value.get()
      return typeof live === 'string' ? live : ''
    } catch {
      return ''
    }
  }
  return ''
}

/**
 * Read a possibly-volatile boolean config value (`volatile()` schema fields arrive as
 * `{ get() }` handles in DSH Desktop Plugin Settings).
 * @param {unknown} value
 * @param {boolean} [fallback=false]
 * @returns {boolean}
 */
function resolveConfigBoolean(value, fallback = false) {
  if (typeof value === 'boolean') return value
  if (value && typeof value.get === 'function') {
    try {
      const live = value.get()
      return typeof live === 'boolean' ? live : fallback
    } catch {
      return fallback
    }
  }
  return fallback
}

/** Await a promise while respecting an optional AbortSignal. */
function awaitWithSignal(promise, signal) {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('aborted'))
  return new Promise((resolvePromise, rejectPromise) => {
    const onAbort = () => rejectPromise(signal.reason ?? new Error('aborted'))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolvePromise(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        rejectPromise(error)
      },
    )
  })
}

function findForkBoundary(events) {
  if (!Array.isArray(events) || events.length === 0) return undefined
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (events[i]?.type === 'turn/end' && typeof events[i].seq === 'number') {
      return events[i].seq
    }
  }
  const last = events.at(-1)
  return typeof last?.seq === 'number' ? last.seq : undefined
}

/**
 * When `ctx.sessions.get(sessionId)` is transiently populated without `ctx.agents.get(sessionId)`
 * (for example, while DSH Desktop is running async `setup()` inside `ctx.agents.resume()`),
 * wait briefly for the live Agent to publish or the session entry to clear before failing.
 */
async function waitForSessionAgentTransition(ctx, sessionId, signal, timeoutMs = 3000) {
  const check = () => {
    const agent = ctx.agents.get(sessionId)
    const liveSession = ctx.sessions.get(sessionId)
    const header = liveSession?.header
    const isSubagent = header !== undefined && (header.origin === 'subagent' || header.parentSession !== undefined)
    return { agent, liveSession, isSubagent }
  }

  let state = check()
  if (state.agent !== undefined || state.liveSession === undefined || state.isSubagent) {
    return state
  }

  let wake
  const disposeCreated = ctx.on?.('agent/created', ({ agent: created }) => {
    if (created?.session?.id === sessionId || created?.id === sessionId) {
      wake?.()
    }
  })
  const deadline = Date.now() + timeoutMs
  try {
    while (Date.now() < deadline) {
      if (signal?.aborted) throw signal.reason ?? new Error('aborted')
      await awaitWithSignal(
        new Promise((resolveSleep) => {
          const timer = setTimeout(() => {
            wake = undefined
            resolveSleep()
          }, 50)
          wake = () => {
            clearTimeout(timer)
            wake = undefined
            resolveSleep()
          }
        }),
        signal,
      )
      state = check()
      if (state.agent !== undefined || state.liveSession === undefined || state.isSubagent) {
        return state
      }
    }
    return check()
  } finally {
    if (typeof disposeCreated === 'function') {
      try {
        disposeCreated()
      } catch {
        // ignore listener dispose error
      }
    }
  }
}

/** Register per-connection DSH event subscriptions (auto-unwound on disconnect). */
function registerConnectionEventHandlers(state) {
  const { ctx, sessions, bridgeRegistry, listeners } = state

  const ownedRecord = (liveAgent) => {
    const record = sessions.get(liveAgent?.session?.id)
    return record?.owns(liveAgent) === true ? record : undefined
  }

  /** Match when this IDEA connection owns the Agent's (or its ancestor's) currently active turn. */
  const ownedActiveTurnRecord = (liveAgent) => {
    const direct = ownedRecord(liveAgent)
    if (direct?.ownsActiveTurn() === true) return direct
    // Walk subagent parentSession chain so subagents spawned by an IDEA prompt also route to IDEA.
    let parentId = liveAgent?.session?.header?.parentSession
    const visited = new Set()
    for (let depth = 0; depth < 8 && parentId && !visited.has(parentId); depth += 1) {
      visited.add(parentId)
      const parentRecord = sessions.get(parentId)
      if (parentRecord?.ownsActiveTurn() === true) return parentRecord
      parentId = ctx.sessions?.get?.(parentId)?.header?.parentSession
    }
    return undefined
  }

  const on = (event, handler, options) => {
    const dispose = options !== undefined ? ctx.on(event, handler, options) : ctx.on(event, handler)
    if (typeof dispose === 'function') listeners.push(dispose)
  }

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
    for (const record of sessions.values()) {
      record.emitModeChangeIfNeeded()
      // Dynamic preset catalogs (e.g. `auto` coming online) must refresh the option list too.
      record.topologyChanged()
    }
  })

  on('tools/change', () => {
    for (const record of sessions.values()) record.onToolsChanged()
  })

  // Enhanced interactive approval bridge with session-level allow_always / reject_always.
  // Prepend before DSH Desktop's `dsh-api-remotes` waterfall hook so IDEA-owned turns prompt
  // inside IDEA instead of Desktop UI, while non-IDEA turns fall straight through via `next()`.
  on(
    'approval/request',
    (request, next) => {
      const record = ownedActiveTurnRecord(request.agent)
      if (record === undefined) return next()

      const remembered = record.permissionMemory.check(request.toolName)
      if (remembered !== undefined) {
        return Promise.resolve(remembered)
      }

      return record.drainUpdates().then(() => {
        const callRecord = record.getCallRecord(request.callId)
        const params = buildApprovalPermissionRequest(record.agent.session.id, request, callRecord)
        return state
          .requestClientPermission(params, request.signal)
          .then(({ outcome }) => record.permissionMemory.applyOutcome(request.toolName, outcome))
          .catch(() => 'cancelled')
      })
    },
    { prepend: true },
  )

  // Bridge user-questions by intent & client capability. Prepend before DSH Desktop's
  // `dsh-api-remotes` waterfall hook so IDEA-owned turns stay inside IDEA when supported:
  // 1. `plan-review` / `approval` intents -> ACP `session/request_permission`
  // 2. General questions -> ACP `elicitation/create` (`mode: "form"`) when client supports it
  // 3. Older clients without `elicitation.form` -> hint in IDEA and fall through to DSH Desktop UI
  on(
    'user-questions/request',
    (request, next) => {
      const record = ownedActiveTurnRecord(request.agent)
      if (record === undefined) return next()

      // 1. Plan-review & fixed approval intents use ACP permission dialog natively.
      if (isPermissionIntentQuestion(request)) {
        return record.drainUpdates().then(async () => {
          const answers = []
          for (let i = 0; i < request.questions.length; i += 1) {
            const q = request.questions[i]
            if (
              state.clientSupportsPlanUpdate === true &&
              q?.intent?.kind === 'plan-review' &&
              typeof q.detail === 'string' &&
              q.detail.trim().length > 0
            ) {
              const planUpdate = buildPlanMarkdownUpdate(
                q.intent?.callId ?? request.wait?.callId ?? q.id,
                q.detail,
              )
              if (planUpdate) {
                await record.enqueueUpdate(planUpdate)
              }
            }
            const { params, labelByOptionId, questionId } = buildQuestionPermissionRequest(
              record.agent.session.id,
              request,
              i,
            )
            const { outcome } = await state.requestClientPermission(params, request.signal)
            if (!outcome || outcome.outcome === 'cancelled') {
              throw new Error('user question cancelled')
            }
            const chosen = labelByOptionId.get(outcome.optionId)
            if (chosen === undefined) {
              throw new Error(`unknown option selected: ${outcome.optionId}`)
            }
            answers.push({ id: questionId, selected: [chosen] })
          }
          return { answers }
        })
      }

      // 2. General user questions: use ACP form elicitation when the client supports it.
      if (
        state.clientSupportsFormElicitation === true &&
        typeof state.requestClientElicitation === 'function' &&
        canElicitUserQuestion(request)
      ) {
        return record.drainUpdates().then(async () => {
          const waitCallId = request.wait?.callId
          const toolCallId =
            typeof waitCallId === 'string' && record.getCallRecord(waitCallId) !== undefined
              ? waitCallId
              : undefined
          const { params, fields } = buildQuestionElicitationRequest(
            record.agent.session.id,
            request,
            { toolCallId },
          )
          const response = await state.requestClientElicitation(params, request.signal)
          return parseQuestionElicitationResponse(request, fields, response)
        })
      }

      // 3. Older ACP clients without `elicitation.form`: notify IDEA and fall through to DSH Desktop UI.
      const notice = formatDesktopQuestionFallbackNotice(request)
      if (notice) {
        record.enqueueUpdate({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: notice },
        })
      }
      return next()
    },
    { prepend: true },
  )
}

/** Build the `activatePersistedSession` helper shared by `session/load` and `session/resume`. */
function createSessionActivator(state) {
  const {
    ctx,
    deps,
    config,
    clientEnv,
    maskConfig,
    runtimeMode,
    sessions,
    bridgeRegistry,
    activatingPromises,
    invalidParams,
    internalError,
    assertOpen,
    notify,
  } = state
  const { brandString } = deps.brand
  const persistence = ctx.sessionPersistence

  /** Attach to an already-live DSH Agent (Case C). */
  async function attachLiveAgent(sessionId, liveAgent, params, route) {
    const header = liveAgent.session?.header
    if (header === undefined || header.origin === 'subagent' || header.parentSession !== undefined) {
      throw invalidParams(`session is not loadable: ${sessionId}`)
    }
    if (!(await sameDirectory(header.cwd, params.cwd))) {
      throw invalidParams(`session cwd does not match: ${params.cwd}`)
    }
    try {
      return await IdeaAcpSession.attach(ctx, deps, {
        agent: liveAgent,
        cwd: params.cwd,
        mcpServers: params.mcpServers ?? [],
        clientEnv,
        maskConfig,
        getAutoCreateWorkspace: state.getAutoCreateWorkspace,
        getClientSupportsCompaction: state.getClientSupportsCompaction,
        getClientSupportsPlanUpdate: state.getClientSupportsPlanUpdate,
        fallbackSelection: initialSelectionFor(route),
        runtimeMode,
        notify,
      })
    } catch (error) {
      if (error instanceof AcpMcpConfigError) throw invalidParams(error.message)
      throw error
    }
  }

  return async function activatePersistedSession(params, signal, { replay }) {
    assertOpen()
    validateWorkspaceParams(params, invalidParams)
    const sessionId = brandString(params.sessionId)

    // Serialize overlapping `session/load` / `session/resume` calls for the same sessionId
    // across all connections of this bridge so IDEA rehydration races never throw
    // `session is already active`.
    while (activatingPromises.has(sessionId)) {
      await awaitWithSignal(
        activatingPromises.get(sessionId).catch(() => {}),
        signal,
      )
      assertOpen()
    }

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

    const activationGate = Promise.withResolvers()
    activatingPromises.set(sessionId, activationGate.promise)
    try {
      // Case B: Active on ANOTHER connection of this bridge (e.g. IDEA connection pool handoff).
      // Gracefully release the previous connection's handle before resuming/attaching here.
      const existingOther = bridgeRegistry.get(sessionId)
      if (existingOther !== undefined && existingOther.sessions !== sessions) {
        try {
          existingOther.sessions.delete(sessionId)
          bridgeRegistry.delete(sessionId)
          await existingOther.record.close('handed off to new ACP connection')
        } catch {
          // continue to attempt resume/attach
        }
      }

      let existingLiveAgent = ctx.agents.get(sessionId)
      if (existingLiveAgent === undefined && ctx.sessions.get(sessionId) !== undefined) {
        const transition = await waitForSessionAgentTransition(ctx, sessionId, signal)
        if (transition.isSubagent) {
          throw invalidParams(`session is not loadable: ${sessionId}`)
        }
        existingLiveAgent = transition.agent
        if (existingLiveAgent === undefined && transition.liveSession !== undefined) {
          throw invalidParams(`session is already active: ${sessionId}`)
        }
      }

      const route = resolveDefaultRoute(ctx, config)
      let record

      // Case C: Already active in DSH Desktop (`ctx.agents.get(sessionId)` exists).
      // Attach IDEA as a non-owning view so the user can seamlessly hand off from
      // Desktop back to IDEA without `session is already active` errors.
      if (existingLiveAgent !== undefined) {
        record = await attachLiveAgent(sessionId, existingLiveAgent, params, route)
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
            getAutoCreateWorkspace: state.getAutoCreateWorkspace,
            getClientSupportsCompaction: state.getClientSupportsCompaction,
            getClientSupportsPlanUpdate: state.getClientSupportsPlanUpdate,
            agentOptions: agentOptionsFor(route),
            fallbackSelection: initialSelectionFor(route),
            runtimeMode,
            signal,
            notify,
          })
        } catch (error) {
          if (error instanceof AcpMcpConfigError) throw invalidParams(error.message)
          // Recover cleanly if Desktop concurrently resumed the same session while we were stating it.
          const racedTransition = await waitForSessionAgentTransition(ctx, sessionId, signal, 1500).catch(() => ({
            agent: ctx.agents.get(sessionId),
          }))
          if (racedTransition.agent !== undefined) {
            record = await attachLiveAgent(sessionId, racedTransition.agent, params, route)
          } else {
            throw error
          }
        }
      }

      if (!(await sameDirectory(record.agent.session.header.cwd, params.cwd))) {
        await record.close('session restore cwd mismatch')
        throw invalidParams(`session cwd does not match: ${params.cwd}`)
      }
      if (state.closed) {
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
      if (activatingPromises.get(sessionId) === activationGate.promise) {
        activatingPromises.delete(sessionId)
      }
      activationGate.resolve()
    }
  }
}

/** Build the ACP JSON-RPC method handler object. */
function createAcpImplementation(state, activatePersistedSession) {
  const {
    ctx,
    deps,
    config,
    isDesktopBridge,
    clientEnv,
    maskConfig,
    runtimeMode,
    sessionListPageSize,
    sessions,
    bridgeRegistry,
    invalidParams,
    internalError,
    authRequired,
    assertOpen,
    requireSession,
    notify,
  } = state
  const { PROTOCOL_VERSION } = deps.acp
  const { brandString } = deps.brand
  const { errorChain } = deps.llm
  const persistence = ctx.sessionPersistence

  return {
    async initialize(params) {
      const route = resolveDefaultRoute(ctx, config)
      state.imagePromptEnabled = await supportsAcpImagePrompts(ctx, route?.provider, route?.model)
      // `dsh-deepseek-account` mounts asynchronously behind `credentials` (chokidar init).
      // Wait briefly in real DSH compositions so `initialize` advertises `deepseek-account`
      // (`type: "agent"`) without stalling mock tests or DSH 0.2.x runtimes.
      if (
        !isDesktopBridge &&
        !ctx.get?.('deepseekAccount')?.startSignIn &&
        (ctx.get?.('loader') || ctx.get?.('profileContext'))
      ) {
        const deadline = Date.now() + 4000
        while (!state.closed && !ctx.get?.('deepseekAccount')?.startSignIn && Date.now() < deadline) {
          await new Promise((res) => setTimeout(res, 100))
        }
      }
      const authMethods = isDesktopBridge ? [] : buildAuthMethods(params, { ctx })
      state.clientSupportsAuth = authMethods.length > 0
      state.hasAgentAuth = authMethods.some((m) => m.type === 'agent')
      state.clientSupportsFormElicitation =
        params?.clientCapabilities?.elicitation?.form !== undefined &&
        params?.clientCapabilities?.elicitation?.form !== null
      state.clientSupportsCompaction =
        params?.clientCapabilities?.session?.compaction !== undefined &&
        params?.clientCapabilities?.session?.compaction !== null
      state.clientSupportsPlanUpdate =
        params?.clientCapabilities?.plan !== undefined &&
        params?.clientCapabilities?.plan !== null
      const supportsSessionFork =
        typeof ctx.agents?.createFromData === 'function' &&
        typeof ctx.get?.('sessionData')?.open === 'function'
      return {
        protocolVersion: PROTOCOL_VERSION,
        agentInfo: {
          name: AGENT_NAME,
          title: isDesktopBridge ? AGENT_TITLE_BRIDGE : AGENT_TITLE_STANDALONE,
          version: PACKAGE_VERSION,
        },
        agentCapabilities: {
          loadSession: true,
          mcpCapabilities: {
            http: true,
            sse: false,
          },
          promptCapabilities: {
            image: state.imagePromptEnabled,
            audio: false,
            embeddedContext: true,
          },
          sessionCapabilities: {
            list: {},
            resume: {},
            close: {},
            ...(supportsSessionFork ? { fork: {} } : {}),
          },
        },
        authMethods,
      }
    },

    async authenticate(params, signal) {
      if (params?.methodId === TERMINAL_AUTH_METHOD_ID) {
        throw invalidParams('Terminal authentication method must be executed interactively by the client.')
      }
      if (params?.methodId === AGENT_AUTH_METHOD_ID) {
        try {
          await signInWithDeepSeekAccount(ctx, { version: PACKAGE_VERSION, signal })
          return {}
        } catch (error) {
          throw authRequired(error instanceof Error ? error.message : String(error))
        }
      }
      const status = await checkAuthStatus(ctx, resolveDefaultRoute(ctx, config))
      if (!status.authenticated) {
        throw authRequired(status.reason)
      }
      return {}
    },

    async newSession(params, signal) {
      assertOpen()
      validateWorkspaceParams(params, invalidParams)
      const sessionId = brandString(randomUUID())
      const route = await resolvePreferredDeepSeekRoute(ctx, resolveDefaultRoute(ctx, config))
      if (state.hasAgentAuth) {
        const authStatus = await checkAuthStatus(ctx, route)
        if (!authStatus.authenticated) {
          throw authRequired(authStatus.reason)
        }
      }
      let record
      try {
        record = await IdeaAcpSession.create(ctx, deps, {
          sessionId,
          cwd: params.cwd,
          mcpServers: params.mcpServers ?? [],
          agentPreset: config.agentPreset,
          defaultPermissionMode: resolveConfigString(config.defaultPermissionMode),
          clientEnv,
          maskConfig,
          getAutoCreateWorkspace: state.getAutoCreateWorkspace,
          getClientSupportsCompaction: state.getClientSupportsCompaction,
          getClientSupportsPlanUpdate: state.getClientSupportsPlanUpdate,
          agentOptions: agentOptionsFor(route),
          fallbackSelection: initialSelectionFor(route),
          runtimeMode,
          signal,
          notify,
        })
      } catch (error) {
        if (error instanceof AcpMcpConfigError) throw invalidParams(error.message)
        throw error
      }

      if (state.closed) {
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

    async forkSession(params, signal) {
      assertOpen()
      validateWorkspaceParams(params, invalidParams)
      if (typeof ctx.agents?.createFromData !== 'function') {
        throw invalidParams('session/fork is not supported by this DSH runtime')
      }
      const sourceSessionId = brandString(params.sessionId)
      const liveSession = ctx.agents.get(sourceSessionId)?.session ?? ctx.sessions.get(sourceSessionId)
      let sourceData
      let shouldCloseSourceData = false

      const liveView =
        typeof liveSession?.readonlyView === 'function'
          ? liveSession.readonlyView()
          : liveSession?.data
      if (liveView && typeof liveView.fork === 'function') {
        sourceData = liveView
      } else {
        const sessionDataSvc = ctx.get?.('sessionData')
        if (!sessionDataSvc || typeof sessionDataSvc.open !== 'function') {
          throw invalidParams('session/fork is not supported by this DSH runtime')
        }
        const persisted = (await persistence.stat(sourceSessionId, { signal }))?.header
        if (persisted === undefined || persisted.origin === 'subagent' || persisted.parentSession !== undefined) {
          throw invalidParams(`session is not forkable: ${sourceSessionId}`)
        }
        sourceData = await sessionDataSvc.open(sourceSessionId, { mode: 'read', signal })
        shouldCloseSourceData = true
      }

      let childId
      let childData
      let recordedPreset
      let record
      try {
        const header = sourceData.header
        if (header?.origin === 'subagent' || header?.parentSession !== undefined) {
          throw invalidParams(`session is not forkable: ${sourceSessionId}`)
        }
        const forkableEvents =
          typeof sourceData.persistedEventCount === 'number'
            ? sourceData.snapshotEvents(0, sourceData.persistedEventCount)
            : sourceData.snapshotEvents()
        const boundary = findForkBoundary(forkableEvents)
        if (boundary === undefined) {
          throw invalidParams(`session has no events to fork: ${sourceSessionId}`)
        }
        childId = brandString(randomUUID())
        recordedPreset = header?.agentPreset
        childData = await sourceData.fork(childId, {
          at: boundary,
          meta: {
            cwd: params.cwd,
            ...(recordedPreset !== undefined ? { agentPreset: recordedPreset } : {}),
          },
          signal,
        })
      } finally {
        if (shouldCloseSourceData) {
          await sourceData.close().catch(() => {})
        }
      }

      const cleanupForkFailure = async (closeReason) => {
        if (record) {
          const id = record.agent.session.id
          sessions.delete(id)
          if (bridgeRegistry.get(id)?.record === record) bridgeRegistry.delete(id)
          await record.close(closeReason).catch(() => {})
        } else if (childData) {
          await childData.close?.().catch(() => {})
        }
        if (childId && typeof persistence?.delete === 'function') {
          await persistence.delete(childId).catch(() => {})
        }
      }

      let route
      try {
        route = await resolvePreferredDeepSeekRoute(ctx, resolveDefaultRoute(ctx, config))
      } catch (error) {
        await cleanupForkFailure('session/fork route resolution failed')
        throw error
      }

      try {
        record = await IdeaAcpSession.fork(ctx, deps, {
          childData,
          cwd: params.cwd,
          mcpServers: params.mcpServers ?? [],
          agentPreset: config.agentPreset,
          persistedPreset: recordedPreset,
          clientEnv,
          maskConfig,
          getAutoCreateWorkspace: state.getAutoCreateWorkspace,
          getClientSupportsCompaction: state.getClientSupportsCompaction,
          getClientSupportsPlanUpdate: state.getClientSupportsPlanUpdate,
          agentOptions: agentOptionsFor(route),
          fallbackSelection: initialSelectionFor(route),
          runtimeMode,
          signal,
          notify,
        })
      } catch (error) {
        await cleanupForkFailure('session/fork creation failed')
        if (error instanceof AcpMcpConfigError) throw invalidParams(error.message)
        throw error
      }

      if (state.closed) {
        await cleanupForkFailure('connection closed during session/fork')
        throw internalError('connection closed during session/fork')
      }

      const childSessionId = record.agent.session.id
      sessions.set(childSessionId, record)
      bridgeRegistry.set(childSessionId, { sessions, record })
      try {
        const configOptions = await record.configOptions(signal)
        const modes = record.modesState()
        assertOpen()
        queueMicrotask(() => record.pushAvailableCommands())
        return {
          sessionId: childSessionId,
          ...(modes ? { modes } : {}),
          configOptions,
        }
      } catch (error) {
        await cleanupForkFailure('session/fork activation failed')
        throw error
      }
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
        if (
          error instanceof AcpModelConfigError ||
          error instanceof AcpPresetError ||
          error instanceof AcpModeError ||
          error instanceof AcpTeamError
        ) {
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
      const record = requireSession(brandString(params.sessionId))
      if (state.clientSupportsAuth) {
        const currentRoute = record.modelControl?.currentSelection?.() ?? resolveDefaultRoute(ctx, config)
        const authStatus = await checkAuthStatus(ctx, currentRoute)
        if (!authStatus.authenticated) {
          throw authRequired(authStatus.reason)
        }
      }
      return record.prompt(params, state.imagePromptEnabled, requestSignal)
    },

    cancel(params) {
      sessions.get(brandString(params.sessionId))?.cancel()
      return Promise.resolve()
    },
  }
}

/** Connect the ACP implementation to either the modern `agent()` router or legacy `AgentSideConnection`. */
function connectAcpTransport(deps, stream, implementation) {
  const { agent: createAgentRouter, AgentSideConnection, methods } = deps.acp

  if (typeof createAgentRouter === 'function' && methods?.agent && methods?.client) {
    const router = createAgentRouter({ name: AGENT_NAME })
      .onRequest(methods.agent.initialize, ({ params }) => implementation.initialize(params))
      .onRequest(methods.agent.authenticate, ({ params, signal }) => implementation.authenticate(params, signal))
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

    if (methods.agent.session.fork !== undefined) {
      router.onRequest(methods.agent.session.fork, ({ params, signal }) => implementation.forkSession(params, signal))
    }

    const connection = router.connect(stream)
    const conn = connection.client
    return {
      connection,
      sendSessionUpdate: (notification) => conn.notify(methods.client.session.update, notification),
      requestClientPermission: (params, signal) => {
        if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('aborted'))
        return awaitWithSignal(
          conn.request(methods.client.session.requestPermission, params, { signal }),
          signal,
        )
      },
      requestClientElicitation:
        methods.client.elicitation?.create !== undefined
          ? (params, signal) => {
              if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('aborted'))
              return awaitWithSignal(
                conn.request(methods.client.elicitation.create, params, { signal }),
                signal,
              )
            }
          : undefined,
    }
  }

  if (typeof AgentSideConnection === 'function') {
    const legacyAgent = {
      initialize: (params) => implementation.initialize(params),
      authenticate: (params) => implementation.authenticate(params),
      newSession: (params) => implementation.newSession(params),
      loadSession: (params) => implementation.loadSession(params),
      listSessions: (params) => implementation.listSessions(params),
      resumeSession: (params) => implementation.resumeSession(params),
      unstable_resumeSession: (params) => implementation.resumeSession(params),
      forkSession: (params) => implementation.forkSession(params),
      unstable_forkSession: (params) => implementation.forkSession(params),
      closeSession: (params) => implementation.closeSession(params),
      unstable_closeSession: (params) => implementation.closeSession(params),
      setSessionMode: (params) => implementation.setSessionMode(params),
      setSessionConfigOption: (params) => implementation.setSessionConfigOption(params),
      prompt: (params) => implementation.prompt(params),
      cancel: (params) => implementation.cancel(params),
    }
    const connection = new AgentSideConnection(() => legacyAgent, stream)
    return {
      connection,
      sendSessionUpdate: (notification) => connection.sessionUpdate(notification),
      requestClientPermission: (params, signal) => awaitWithSignal(connection.requestPermission(params), signal),
      requestClientElicitation:
        typeof connection.createElicitation === 'function'
          ? (params, signal) => awaitWithSignal(connection.createElicitation(params), signal)
          : undefined,
    }
  }

  const exported = Object.keys(deps.acp ?? {}).join(', ') || '(none)'
  throw new TypeError(
    `acp-idea: incompatible @agentclientprotocol/sdk (expected agent() router or AgentSideConnection; found exports: ${exported})`,
  )
}

/** Build the idempotent teardown function for a connection. */
function createConnectionQuiescer(state) {
  const { deps, listeners, sessions, bridgeRegistry } = state
  const { errorChain } = deps.llm
  let quiescing

  return () => {
    if (quiescing !== undefined) return quiescing
    state.closed = true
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
}

/**
 * Attach one ACP JSON-RPC connection onto a bidirectional NDJSON stream.
 * Each IDEA window gets its own isolated connection & session table while sharing
 * the host DSH services (`agents`, `llm`, `sessions`, `commands`, `planMode`, etc.).
 */
export function attachAcpConnection(ctx, deps, config, stream, bridgeMeta = {}) {
  const { RequestError } = deps.acp
  const isDesktopBridge = Boolean(bridgeMeta.isDesktopBridge)
  const invalidParams = (detail) => RequestError.invalidParams(undefined, detail)
  const internalError = (detail) => RequestError.internalError(undefined, detail)
  const authRequired = (detail, data) =>
    typeof RequestError.authRequired === 'function'
      ? RequestError.authRequired(data, detail)
      : new RequestError(-32000, detail || 'Authentication required', data)

  const sessions = new Map()
  const logger = ctx.logger

  const state = {
    ctx,
    deps,
    config,
    isDesktopBridge,
    runtimeMode: isDesktopBridge ? 'bridge' : 'standalone',
    clientEnv: bridgeMeta.clientEnv ?? {},
    /** Shared across all connections of this bridge so `session/load` can hand off cleanly. */
    bridgeRegistry: bridgeMeta.bridgeRegistry ?? new Map(),
    /** Shared in-flight activation promises so concurrent `session/load` calls serialize instead of failing. */
    activatingPromises: bridgeMeta.activatingPromises ?? new Map(),
    sessionListPageSize: resolveSessionListPageSize(config.sessionListPageSize),
    maskConfig: {
      getMaskDshTools: () => config.maskDshTools,
      getExtraDenyTools: () => config.extraDenyTools,
    },
    getAutoCreateWorkspace: () => resolveConfigBoolean(config.autoCreateWorkspace, false),
    clientSupportsCompaction: false,
    getClientSupportsCompaction: () => state.clientSupportsCompaction,
    clientSupportsPlanUpdate: false,
    getClientSupportsPlanUpdate: () => state.clientSupportsPlanUpdate,
    sessions,
    listeners: [],
    closed: false,
    imagePromptEnabled: false,
    clientSupportsAuth: false,
    hasAgentAuth: false,
    clientSupportsFormElicitation: false,
    invalidParams,
    internalError,
    authRequired,
    assertOpen() {
      if (state.closed) throw internalError('the ACP bridge has been disposed')
    },
    requireSession(sessionId) {
      const record = sessions.get(sessionId)
      if (record === undefined) throw invalidParams(`unknown session: ${sessionId}`)
      return record
    },
    sendSessionUpdate: async () => {},
    requestClientPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
    requestClientElicitation: undefined,
    async notify(notification) {
      try {
        await state.sendSessionUpdate(notification)
      } catch (error) {
        logger?.warn?.(`acp-idea: session/update failed: ${String(error)}`)
      }
    },
  }

  registerConnectionEventHandlers(state)
  const activatePersistedSession = createSessionActivator(state)
  const implementation = createAcpImplementation(state, activatePersistedSession)
  const transport = connectAcpTransport(deps, stream, implementation)
  state.sendSessionUpdate = transport.sendSessionUpdate
  state.requestClientPermission = transport.requestClientPermission
  state.requestClientElicitation = transport.requestClientElicitation

  const quiesce = createConnectionQuiescer(state)
  const closedPromise = transport.connection.closed
    .catch((error) => {
      logger?.warn?.(`acp-idea: connection closed with an error: ${String(error)}`)
    })
    .then(quiesce)
    .catch((error) => {
      logger?.warn?.(`acp-idea: connection-close teardown failed: ${String(error)}`)
    })

  return { closed: closedPromise, quiesce }
}
