/**
 * Per-session JetBrains IntelliJ IDEA ACP runtime (`IdeaAcpSession`).
 *
 * Owns:
 * - Unpublished Agent composition (model control + MCP servers)
 * - Real-time token streaming via `agent/assistant-stream` with exact deduplication
 *   against committed `assistant/message` events
 * - Rich `tool_call` / `tool_call_update` presentation (kind, title, locations, diffs)
 * - Mode management (`planMode` + `permissionPresets`) and `current_mode_update` sync
 * - Todo-list -> ACP `plan` projection
 * - Session title -> `session_info_update`
 * - Direct slash-command execution via `ctx.commands`
 * - Per-session permission memory (`allow_always` / `reject_always`)
 * - Quiescent cancellation and ordered teardown
 *
 * @module dsh-acp-idea/lib/session
 */

import { shouldHideUnconfiguredDeepSeekApi } from './auth.js'
import { turnEndToStopReason } from './codec.js'
import { resolveAvailableCommandsUpdate } from './commands.js'
import { createCompactionTracker } from './compaction.js'
import { AcpContentError, admitAcpPrompt, dshBlockToAcp, extractPlainSlashCommandLine } from './content.js'
import { disposeIdeaSessionTools, reconcileIdeaSessionTools } from './idea-tools.js'
import { mountAcpMcpServers } from './mcp.js'
import { AcpModelControl } from './model-control.js'
import { AcpModeControl, MODE_CONFIG_ID } from './modes.js'
import { SessionPermissionMemory } from './permissions.js'
import { todosToAcpPlan } from './plan.js'
import { buildToolCallUpdate, buildToolResultUpdate, recordPtcDispatch } from './presentation.js'
import { AcpPresetControl, PRESET_CONFIG_ID, mountAgentPreset, resolveInitialPresetId } from './presets.js'
import { AcpTeamControl, TEAM_CONFIG_ID } from './team.js'
import { buildReplayUpdates } from './replay.js'
import { rewriteLocalImageLinks } from './local-image-links.js'
import { handleAssistantStreamFrame, tryHandleSessionSlashCommand } from './session-helpers.js'

/** Restore the latest logged route before falling back to deployment config. */
function selectionFor(logged, fallback) {
  return logged === undefined
    ? fallback
    : {
        provider: logged.config.provider,
        model: logged.config.model,
        ...(logged.config.reasoningEffort === undefined || logged.adapterDefaults?.reasoningEffort === true
          ? {}
          : { reasoningEffort: logged.config.reasoningEffort }),
      }
}

function modelControlHelpers(ctx, deps) {
  return {
    installModelSelection: deps.agent.installModelSelection,
    brandString: deps.brand.brandString,
    filterProvider: async (providerId) =>
      providerId !== 'deepseek-official' || !(await shouldHideUnconfiguredDeepSeekApi(ctx)),
  }
}

/** Build a usage update when both context window and token meter facts are present. */
function buildUsageUpdate(ctx, session, event) {
  if (event.data?.usage === undefined) return undefined
  const size = session.requestContext?.()?.contextWindow
  const meter = ctx.get?.('tokenMeter')
  if (size === undefined || meter === undefined) return undefined
  return {
    sessionUpdate: 'usage_update',
    used: meter.measure(session).totalTokens,
    size,
  }
}

/** Whether any queued inbox entry is an external human/retry prompt (ignoring non-waking `inject()` notices like Plan Mode). */
function hasExternalUserInboxMessage(agent, ignoreMessageId = undefined) {
  const lists = [agent?.inbox?.nextTurn, agent?.inbox?.nextStep]
  for (const list of lists) {
    if (!Array.isArray(list)) continue
    for (const msg of list) {
      if (!msg || (ignoreMessageId !== undefined && msg.id === ignoreMessageId)) continue
      const kind = msg.source?.kind
      if (kind === 'user' || kind === 'retry') return true
    }
  }
  return false
}

export const RUNTIME_MODE_CONFIG_ID = 'runtime_mode'

export class IdeaAcpSession {
  ctx
  deps
  cwd
  notify
  agent
  modelControl
  modeControl
  presetControl
  teamControl
  permissionMemory = new SessionPermissionMemory()
  callRecords = new Map()
  outputTail = Promise.resolve()
  inflight
  closing
  pendingSelections = new Map()
  /** @type {{ attemptId: unknown, turn?: unknown, streamedText: boolean, streamedReasoning: boolean, textRewriter?: ReturnType<typeof createLocalImageLinkRewriter> } | undefined} */
  activeStream
  lastEmittedModeId
  /** Suppress `config_option_update` pushes while `setConfig('mode')` returns them inline. */
  suppressConfigUpdateOnModeChange = false
  /** Suppress `config_option_update` pushes while `setConfig('agent_team')` returns them inline. */
  suppressConfigUpdateOnTeamChange = false
  workspaceAttached = false
  workspaceAttachInFlight = false
  getAutoCreateWorkspace
  getClientSupportsCompaction
  getClientSupportsPlanUpdate
  compactionTracker = createCompactionTracker()
  mcpReady = Promise.resolve([])
  agentCtx
  mountedMcpServers = []
  mountedMcpDisposers = []
  ideaToolsState = {}
  reconcilingIdeaTools = false
  maskConfig
  availableCommandsSeq = 0
  ownsAgentLifecycle = true
  runtimeMode
  currentTurn
  lastSyncedSeq = 0
  disposeAgent

  constructor(ctx, deps, cwd, handle, modelControl, notify, maskConfig = undefined, sessionOptions = undefined) {
    this.ctx = ctx
    this.deps = deps
    this.cwd = cwd
    this.notify = notify
    this.maskConfig = maskConfig
    this.agent = handle.agent
    this.modelControl = modelControl
    this.modeControl = new AcpModeControl(ctx, handle.agent)
    this.presetControl = new AcpPresetControl(ctx, handle.agent)
    this.teamControl = new AcpTeamControl(ctx, handle.agent)
    this.lastEmittedModeId = this.modeControl.state()?.currentModeId
    this.ownsAgentLifecycle = sessionOptions?.ownsAgentLifecycle !== false
    this.runtimeMode = sessionOptions?.runtimeMode
    this.getAutoCreateWorkspace = sessionOptions?.getAutoCreateWorkspace
    this.getClientSupportsCompaction = sessionOptions?.getClientSupportsCompaction ?? (() => false)
    this.getClientSupportsPlanUpdate = sessionOptions?.getClientSupportsPlanUpdate ?? (() => false)
    this.lastSyncedSeq = typeof handle.agent?.session?.seq === 'number' ? handle.agent.session.seq : 0
    try {
      const boundary = ctx.agents?.turnBoundaryOf?.(handle.agent?.session)
      if (boundary?.openTurnStartSeq !== null && boundary?.openTurnStartSeq !== undefined && typeof boundary.lastTurn === 'number') {
        this.currentTurn = boundary.lastTurn
      }
    } catch {
      // ignore if turnBoundaryOf is unavailable in minimal mocks
    }
    this.disposeAgent = () => handle.dispose()
  }

  /** Compose a fresh Agent with preset, model control, and MCP servers before publication. */
  static async create(ctx, deps, options) {
    const fs = ctx.get?.('fs')
    const cwd =
      fs !== undefined && typeof fs.resolve === 'function' && typeof fs.processPath === 'function'
        ? fs.processPath(await fs.resolve(options.cwd, { signal: options.signal }))
        : options.cwd

    const resolvedPresetId = await resolveInitialPresetId(ctx, options.agentPreset)

    let modelControl
    let capturedAgentCtx
    const handle = await ctx.agents.create({
      sessionId: options.sessionId,
      meta: {
        cwd,
        ...(resolvedPresetId !== undefined ? { agentPreset: resolvedPresetId } : {}),
      },
      agentOptions: options.agentOptions,
      signal: options.signal,
      setup: async (agentCtx, agent) => {
        capturedAgentCtx = agentCtx
        if (resolvedPresetId !== undefined) {
          await mountAgentPreset(ctx, agentCtx, resolvedPresetId)
        }
        if (agent?.model && typeof agent.model.select === 'function') {
          // DSH 0.3.0+ native Agent.model handle
          if (options.fallbackSelection?.provider && options.fallbackSelection?.model) {
            const cur = agent.model.current?.()
            if (
              cur?.provider !== options.fallbackSelection.provider ||
              cur?.model !== options.fallbackSelection.model
            ) {
              try {
                agent.model.select(options.fallbackSelection)
              } catch {
                // fail-soft: keep DSH's default model selection if unavailable
              }
            }
          }
          modelControl = new AcpModelControl(
            ctx.llm,
            { agentModel: agent.model },
            modelControlHelpers(ctx, deps),
          )
        } else {
          // DSH 0.2.x scoped selection reference
          modelControl = new AcpModelControl(
            ctx.llm,
            { initial: options.fallbackSelection },
            modelControlHelpers(ctx, deps),
          )
        }
        modelControl.install(agentCtx)
      },
    })
    if (modelControl === undefined) {
      modelControl = new AcpModelControl(
        ctx.llm,
        handle.agent?.model && typeof handle.agent.model.select === 'function'
          ? { agentModel: handle.agent.model }
          : { initial: options.fallbackSelection },
        {
          installModelSelection: deps.agent.installModelSelection,
          brandString: deps.brand.brandString,
          filterProvider: async (providerId) =>
            providerId !== 'deepseek-official' || !(await shouldHideUnconfiguredDeepSeekApi(ctx)),
        },
      )
    }
    const session = new IdeaAcpSession(ctx, deps, cwd, handle, modelControl, options.notify, options.maskConfig, {
      runtimeMode: options.runtimeMode,
      getAutoCreateWorkspace: options.getAutoCreateWorkspace,
      getClientSupportsCompaction: options.getClientSupportsCompaction,
      getClientSupportsPlanUpdate: options.getClientSupportsPlanUpdate,
    })
    // Apply an explicitly configured default permission mode (fail-soft: a rejected
    // preset must never abort `session/new`, IDEA simply keeps the DSH Desktop default).
    if (typeof options.defaultPermissionMode === 'string' && options.defaultPermissionMode.trim().length > 0) {
      const requestedMode = options.defaultPermissionMode.trim()
      try {
        session.modeControl.setMode(requestedMode)
        session.lastEmittedModeId = session.modeControl.state()?.currentModeId
      } catch (error) {
        ctx.logger?.warn?.(
          `acp-idea: failed to apply default permission mode "${requestedMode}": ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }
    // Mount MCP servers concurrently in the background so `session/new` returns `configOptions`
    // (including `agent_preset`) immediately instead of blocking 2–10s on MCP handshakes.
    // `prompt()` awaits `waitForMcpReady()` before submitting the first turn to the model.
    session.startMcpMount(capturedAgentCtx ?? handle.agent?.ctx, options.mcpServers, options.clientEnv)
    return session
  }

  /** Restore a persisted Agent and compose its preset + fresh MCP connections. */
  static async resume(ctx, deps, options) {
    let modelControl
    let capturedAgentCtx
    const handle = await ctx.agents.resume({
      resumeSessionId: options.sessionId,
      agentOptions: options.agentOptions,
      signal: options.signal,
      setup: async (agentCtx, agent) => {
        capturedAgentCtx = agentCtx
        const recordedPreset =
          ctx.get?.('agentPresets')?.presetForSession?.(agent.session) ??
          options.persistedPreset ??
          options.agentPreset
        const presetId = await resolveInitialPresetId(ctx, recordedPreset ?? undefined)
        if (presetId !== undefined) {
          await mountAgentPreset(ctx, agentCtx, presetId)
        }
        if (agent?.model && typeof agent.model.select === 'function') {
          // DSH 0.3.0+ native Agent.model handle
          modelControl = new AcpModelControl(
            ctx.llm,
            { agentModel: agent.model },
            modelControlHelpers(ctx, deps),
          )
        } else {
          // DSH 0.2.x scoped selection reference
          modelControl = new AcpModelControl(
            ctx.llm,
            { initial: selectionFor(agent.session.requestHeader(), options.fallbackSelection) },
            modelControlHelpers(ctx, deps),
          )
        }
        modelControl.install(agentCtx)
      },
    })
    if (modelControl === undefined) {
      await handle.dispose()
      throw deps.acp.RequestError.internalError(undefined, 'session restore did not compose model selection')
    }
    const session = new IdeaAcpSession(ctx, deps, options.cwd, handle, modelControl, options.notify, options.maskConfig, {
      runtimeMode: options.runtimeMode,
      getAutoCreateWorkspace: options.getAutoCreateWorkspace,
      getClientSupportsCompaction: options.getClientSupportsCompaction,
      getClientSupportsPlanUpdate: options.getClientSupportsPlanUpdate,
    })
    session.startMcpMount(capturedAgentCtx ?? handle.agent?.ctx, options.mcpServers, options.clientEnv)
    return session
  }

  /**
   * Create a live IDEA ACP session from a forked `SessionData` snapshot
   * (`sourceData.fork(...)`) without re-emitting inherited history events.
   */
  static async fork(ctx, deps, options) {
    let modelControl
    let capturedAgentCtx
    const handle = await ctx.agents.createFromData(options.childData, {
      mode: 'create',
      agentOptions: options.agentOptions,
      signal: options.signal,
      setup: async (agentCtx, agent) => {
        capturedAgentCtx = agentCtx
        const recordedPreset =
          ctx.get?.('agentPresets')?.presetForSession?.(agent.session) ??
          options.persistedPreset ??
          options.agentPreset
        const presetId = await resolveInitialPresetId(ctx, recordedPreset ?? undefined)
        if (presetId !== undefined) {
          await mountAgentPreset(ctx, agentCtx, presetId)
        }
        if (agent?.model && typeof agent.model.select === 'function') {
          if (options.fallbackSelection?.provider && options.fallbackSelection?.model) {
            const cur = agent.model.current?.()
            if (
              cur?.provider !== options.fallbackSelection.provider ||
              cur?.model !== options.fallbackSelection.model
            ) {
              try {
                agent.model.select(options.fallbackSelection)
              } catch {
                // fail-soft: keep DSH's default model selection if unavailable
              }
            }
          }
          modelControl = new AcpModelControl(
            ctx.llm,
            { agentModel: agent.model },
            modelControlHelpers(ctx, deps),
          )
        } else {
          modelControl = new AcpModelControl(
            ctx.llm,
            { initial: selectionFor(agent.session?.requestHeader?.(), options.fallbackSelection) },
            modelControlHelpers(ctx, deps),
          )
        }
        modelControl.install(agentCtx)
      },
    })
    if (modelControl === undefined) {
      await handle.dispose()
      throw deps.acp.RequestError.internalError(undefined, 'session fork did not compose model selection')
    }
    const session = new IdeaAcpSession(ctx, deps, options.cwd, handle, modelControl, options.notify, options.maskConfig, {
      runtimeMode: options.runtimeMode,
      getAutoCreateWorkspace: options.getAutoCreateWorkspace,
      getClientSupportsCompaction: options.getClientSupportsCompaction,
      getClientSupportsPlanUpdate: options.getClientSupportsPlanUpdate,
    })
    session.markSyncedSeq(handle.agent?.session?.seq ?? 0)
    session.startMcpMount(capturedAgentCtx ?? handle.agent?.ctx, options.mcpServers, options.clientEnv)
    return session
  }

  /**
   * Attach an IDEA ACP view to an already-live DSH Agent (e.g. a session activated by
   * DSH Desktop) without re-resuming or taking ownership of the Agent's lifecycle.
   * Closing the IDEA tab detaches cleanly and removes IDEA-only overlays without
   * interrupting or disposing the live Desktop Agent.
   */
  static async attach(ctx, deps, options) {
    const agent = options.agent
    const modelControl =
      agent?.model && typeof agent.model.select === 'function'
        ? new AcpModelControl(
            ctx.llm,
            { agentModel: agent.model },
            modelControlHelpers(ctx, deps),
          )
        : new AcpModelControl(
            ctx.llm,
            { initial: selectionFor(agent.session?.requestHeader?.(), options.fallbackSelection) },
            modelControlHelpers(ctx, deps),
          )
    const handle = {
      agent,
      dispose: async () => {},
    }
    const session = new IdeaAcpSession(
      ctx,
      deps,
      options.cwd,
      handle,
      modelControl,
      options.notify,
      options.maskConfig,
      {
        ownsAgentLifecycle: false,
        runtimeMode: options.runtimeMode,
        getAutoCreateWorkspace: options.getAutoCreateWorkspace,
        getClientSupportsCompaction: options.getClientSupportsCompaction,
        getClientSupportsPlanUpdate: options.getClientSupportsPlanUpdate,
      },
    )
    session.startMcpMount(agent.ctx, options.mcpServers, options.clientEnv)
    return session
  }

  /**
   * Kick off parallel background MCP mounting onto this session's Agent context
   * so `session/new` & `session/load` never stall IDEA's toolbar/preset rendering.
   */
  startMcpMount(agentCtx, mcpServers, clientEnv) {
    this.agentCtx = agentCtx
    if (!agentCtx || !Array.isArray(mcpServers) || mcpServers.length === 0) {
      this.mountedMcpServers = []
      this.mcpReady = Promise.resolve([])
      return
    }
    this.mcpReady = mountAcpMcpServers(agentCtx, mcpServers, this.cwd, this.deps.mcpClient, {
      logger: this.ctx.logger,
      clientEnv,
      isDisposed: () => this.closing !== undefined,
      agent: this.agent,
      maskDshTools: this.maskConfig?.getMaskDshTools?.(),
      extraDenyTools: this.maskConfig?.getExtraDenyTools?.(),
      ideaToolsState: this.ideaToolsState,
      mountedDisposers: this.mountedMcpDisposers,
    })
      .then((mounted) => {
        this.mountedMcpServers = Array.isArray(mounted) ? mounted : []
        this.reconcileIdeaTools()
        return this.mountedMcpServers
      })
      .catch((error) => {
        this.ctx.logger?.warn?.(
          `acp-idea: background MCP mount failed: ${error instanceof Error ? error.message : String(error)}`,
        )
        return []
      })
  }

  /**
   * Re-evaluate IDEA MCP exposure shape (`router-only` / `direct` / `hybrid`),
   * scoped overlapping DSH tool masking, and adaptive prompt hints.
   * Safe to call on `tools/change` (e.g. background IDEA MCP reconnect) or before
   * each prompt (picks up live Desktop Plugin Settings edits immediately).
   */
  reconcileIdeaTools() {
    if (
      this.closing !== undefined ||
      this.reconcilingIdeaTools ||
      !this.agentCtx ||
      this.mountedMcpServers.length === 0
    ) {
      return
    }
    this.reconcilingIdeaTools = true
    try {
      reconcileIdeaSessionTools(this.agentCtx, this.agent, {
        mountedServers: this.mountedMcpServers,
        maskDshTools: this.maskConfig?.getMaskDshTools?.(),
        extraDenyTools: this.maskConfig?.getExtraDenyTools?.(),
        logger: this.ctx.logger,
        state: this.ideaToolsState,
      })
    } finally {
      this.reconcilingIdeaTools = false
    }
  }

  /** Respond to dynamic `tools/change` events (e.g. late IDEA MCP connection). */
  onToolsChanged() {
    this.reconcileIdeaTools()
  }

  /**
   * Wait for background MCP server mounting to settle before dispatching a turn,
   * while respecting prompt cancellation signals immediately.
   */
  async waitForMcpReady(signal) {
    if (!this.mcpReady) return
    if (signal?.aborted) {
      signal.throwIfAborted()
    }
    if (!signal) {
      await this.mcpReady
      return
    }
    let onAbort
    const aborted = new Promise((_, reject) => {
      onAbort = () => reject(signal.reason ?? new Error('ACP prompt cancelled while waiting for MCP servers'))
      signal.addEventListener('abort', onAbort, { once: true })
    })
    try {
      await Promise.race([this.mcpReady, aborted])
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort)
    }
  }

  owns(agent) {
    return this.agent === agent
  }

  ownsSession(session) {
    return this.agent.session === session
  }

  /**
   * Whether the shared Agent is currently running or queuing a turn that was NOT
   * initiated by this IDEA ACP session (for example, an active turn in DSH Desktop).
   * Ignores passive non-waking `inject()` context notices (such as Plan Mode prompts).
   */
  isExternallyBusy() {
    if (this.inflight !== undefined && !this.inflight.handedOffToExternal) return false
    if (this.agent?.status === 'running') return true
    return hasExternalUserInboxMessage(this.agent)
  }

  /** Whether a specific turn number belongs to the active IDEA prompt. */
  ownsTurn(turn) {
    return (
      this.inflight !== undefined &&
      !this.inflight.handedOffToExternal &&
      this.inflight.turn !== undefined &&
      turn !== undefined &&
      this.inflight.turn === turn
    )
  }

  /** Whether the Agent's currently active turn belongs to this IDEA prompt. */
  ownsActiveTurn() {
    if (this.inflight === undefined || this.inflight.handedOffToExternal) return false
    if (this.inflight.turn === undefined) return false
    if (this.currentTurn !== undefined) return this.currentTurn === this.inflight.turn
    return true
  }

  /** Whether a durable session event belongs to this IDEA prompt's turn. */
  ownsEventTurn(event) {
    const turn = event?.data?.turn
    if (turn !== undefined) return this.ownsTurn(turn)
    return this.ownsActiveTurn()
  }

  /** Monotonically record the latest session sequence synced into this IDEA view. */
  markSyncedSeq(seq) {
    if (typeof seq === 'number' && Number.isFinite(seq) && seq > this.lastSyncedSeq) {
      this.lastSyncedSeq = seq
    }
  }

  /** Count external human turns committed to the shared session since IDEA last synced. */
  countExternalTurnsSinceSync() {
    try {
      const currentSeq = this.agent?.session?.seq
      if (typeof currentSeq !== 'number' || currentSeq <= this.lastSyncedSeq) return 0
      const events = this.agent.session.snapshotEvents(this.lastSyncedSeq, currentSeq)
      let count = 0
      for (const ev of events) {
        if (ev?.type === 'user/message' && ev.data?.source?.kind === 'user') {
          count += 1
        }
      }
      return count
    } catch {
      return 0
    }
  }

  /** Unmount any IDEA-only MCP server forks mounted onto a shared Agent context. */
  disposeMountedMcpServers() {
    for (const dispose of this.mountedMcpDisposers.splice(0)) {
      try {
        dispose()
      } catch {
        // ignore MCP unmount error
      }
    }
    this.mountedMcpServers = []
  }

  /** Clean up local overlays if the underlying Agent was disposed outside the bridge. */
  onExternalAgentDisposed() {
    disposeIdeaSessionTools(this.ideaToolsState)
    this.disposeMountedMcpServers()
    this.currentTurn = undefined
    const inflight = this.inflight
    if (inflight !== undefined && !inflight.handedOffToExternal) {
      inflight.externalDisposed = true
      inflight.agentError ??= new Error('the agent was disposed outside the bridge')
      inflight.externalTakeover.resolve()
      this.settleAfterQuiescence(inflight)
    }
  }

  /**
   * Whether this session has any real user interaction (so blank speculative
   * sessions created by IDEA's UI never get flushed to disk as empty ghosts).
   */
  hasUserActivity() {
    try {
      const events = this.agent.session.snapshotEvents(0, this.agent.session.seq)
      return events.some(
        (ev) =>
          (ev.type === 'user/message' && ev.data?.source?.kind === 'user') ||
          ev.type === 'assistant/message' ||
          ev.type === 'turn/start',
      )
    } catch {
      return false
    }
  }

  /**
   * When running inside Desktop and the session's `cwd` matches a registered
   * Desktop Workspace, attach the session to that Workspace once its first turn
   * starts so it groups cleanly under the project instead of "Ungrouped".
   */
  attachToMatchingDesktopWorkspace() {
    if (this.workspaceAttached || this.workspaceAttachInFlight || !this.cwd) return
    const registry = this.ctx.get?.('workspaceRegistry')
    if (!registry || (typeof registry.resolveByPath !== 'function' && typeof registry.create !== 'function')) return
    this.workspaceAttachInFlight = true
    ;(async () => {
      try {
        let workspace = typeof registry.resolveByPath === 'function' ? await registry.resolveByPath(this.cwd) : undefined
        if (!workspace && this.getAutoCreateWorkspace?.() === true && typeof registry.create === 'function') {
          workspace = await registry.create(this.cwd)
        }
        if (!workspace || typeof workspace.attachSession !== 'function') return
        await this.ctx.sessions.flush(this.agent.session)
        await workspace.attachSession(this.agent.session.id)
        this.workspaceAttached = true
      } catch {
        // fail-soft: grouping is a convenience enhancement, never fatal
      } finally {
        this.workspaceAttachInFlight = false
      }
    })()
  }

  getCallRecord(callId) {
    return callId ? this.callRecords.get(callId) : undefined
  }

  modesState() {
    this.assertActive()
    return this.modeControl.state()
  }

  setMode(modeId, options = {}) {
    this.assertActive()
    // The permission-preset service appends `permission/preset` synchronously inside
    // `modeControl.setMode()`, so `onSessionEvent` can emit before we return. Hold the
    // suppression across both calls to keep `setConfig('mode')` free of duplicate pushes.
    const previousSuppress = this.suppressConfigUpdateOnModeChange
    if (options.emitConfigUpdate === false) this.suppressConfigUpdateOnModeChange = true
    try {
      const nextModeId = this.modeControl.setMode(modeId)
      this.emitModeChangeIfNeeded(nextModeId, { emitConfigUpdate: options.emitConfigUpdate !== false })
      return nextModeId
    } finally {
      this.suppressConfigUpdateOnModeChange = previousSuppress
    }
  }

  runtimeModeConfigOption() {
    if (this.runtimeMode !== 'bridge' && this.runtimeMode !== 'standalone') {
      return undefined
    }
    const isBridge = this.runtimeMode === 'bridge'
    return {
      id: RUNTIME_MODE_CONFIG_ID,
      name: 'Runtime',
      description: isBridge
        ? 'Connected to running DSH Desktop / Web via loopback bridge (read-only indicator)'
        : 'Running as a standalone DSH stdio subprocess (read-only indicator)',
      type: 'select',
      currentValue: this.runtimeMode,
      options: [
        {
          value: this.runtimeMode,
          name: isBridge ? 'Bridge' : 'Standalone',
          description: isBridge
            ? 'Loopback bridge to running DSH Desktop / Web'
            : 'Standalone DSH CLI / Desktop subprocess',
        },
      ],
    }
  }

  async configOptions(signal) {
    this.assertActive()
    const [modelOptions, presetOption] = await Promise.all([
      this.modelControl.options(signal),
      this.presetControl.configOption(),
    ])
    const modeOption = this.modeControl.configOption()
    const teamOption = this.teamControl.configOption()
    const runtimeOption = this.runtimeModeConfigOption()
    return [
      ...modelOptions,
      ...(modeOption ? [modeOption] : []),
      ...(teamOption ? [teamOption] : []),
      ...(presetOption ? [presetOption] : []),
      ...(runtimeOption ? [runtimeOption] : []),
    ]
  }

  async setConfig(configId, value, signal) {
    this.assertActive()
    if (configId === RUNTIME_MODE_CONFIG_ID) {
      return this.configOptions(signal)
    }
    if (configId === PRESET_CONFIG_ID) {
      await this.presetControl.select(value)
      this.emitModeChangeIfNeeded()
      this.pushAvailableCommands()
      return this.configOptions(signal)
    }
    if (configId === TEAM_CONFIG_ID) {
      const previousSuppress = this.suppressConfigUpdateOnTeamChange
      this.suppressConfigUpdateOnTeamChange = true
      try {
        await this.teamControl.setEnabled(value, signal)
      } finally {
        this.suppressConfigUpdateOnTeamChange = previousSuppress
      }
      return this.configOptions(signal)
    }
    if (configId === MODE_CONFIG_ID) {
      // The RPC result already carries the refreshed `configOptions`, so suppress the
      // extra `config_option_update` push here; `emitModeChangeIfNeeded` still keeps the
      // legacy `current_mode_update` in sync for older IDEA builds.
      this.setMode(value, { emitConfigUpdate: false })
      return this.configOptions(signal)
    }
    await this.modelControl.set(configId, value, signal)
    return this.configOptions(signal)
  }

  /** Enqueue one ordered `session/update` notification on this session's output chain. */
  enqueueUpdate(update, onError) {
    const previous = this.outputTail
    this.outputTail = previous
      .then(() =>
        this.notify({
          sessionId: this.agent.session.id,
          update,
        }),
      )
      .catch((error) => {
        if (onError) onError(error)
        else this.ctx.logger?.warn?.(`acp-idea: session/update failed: ${this.deps.llm.errorChain(error)}`)
      })
    return this.outputTail
  }

  /** Push the current `available_commands_update` snapshot (commands + `/preset` + skills) to IDEA. */
  pushAvailableCommands() {
    if (this.closing !== undefined) return
    const seq = ++this.availableCommandsSeq
    return resolveAvailableCommandsUpdate(this.ctx, this.agent, { cwd: this.cwd })
      .then((update) => {
        if (this.closing !== undefined || seq !== this.availableCommandsSeq) return
        return this.enqueueUpdate(update)
      })
      .catch((error) => {
        this.ctx.logger?.warn?.(
          `acp-idea: available_commands_update failed: ${this.deps.llm.errorChain(error)}`,
        )
      })
  }

  /** Replay all persisted history updates for `session/load` before resolving the RPC. */
  async replayHistory() {
    const seqBefore = typeof this.agent?.session?.seq === 'number' ? this.agent.session.seq : this.lastSyncedSeq
    const updates = await buildReplayUpdates(this.ctx, this.agent, this.cwd, {
      includeCompaction: this.getClientSupportsCompaction?.() === true,
      includePlanUpdate: this.getClientSupportsPlanUpdate?.() === true,
    })
    for (const update of updates) {
      this.enqueueUpdate(update)
    }
    await this.outputTail
    this.markSyncedSeq(seqBefore)
  }

  /**
   * Emit `current_mode_update` (and, unless suppressed, a refreshed `config_option_update`)
   * only when the effective mode actually changed.
   */
  emitModeChangeIfNeeded(explicitModeId, options = {}) {
    if (this.closing !== undefined) return
    const nextModeId = explicitModeId ?? this.modeControl.state()?.currentModeId
    if (!nextModeId || nextModeId === this.lastEmittedModeId) return
    this.lastEmittedModeId = nextModeId
    this.enqueueUpdate({
      sessionUpdate: 'current_mode_update',
      currentModeId: nextModeId,
    })
    // New IDEA builds drive the toolbar from `configOptions`, so mirror every mode change
    // into a fresh `config_option_update` to keep the mode selector's current value in sync.
    if (options.emitConfigUpdate !== false && !this.suppressConfigUpdateOnModeChange) this.topologyChanged()
  }

  /** Re-publish model & preset options when LLM adapters change dynamically. */
  topologyChanged() {
    if (this.closing !== undefined) return
    this.configOptions()
      .then((configOptions) => {
        if (this.closing !== undefined) return
        this.enqueueUpdate({
          sessionUpdate: 'config_option_update',
          configOptions,
        })
      })
      .catch((error) => {
        this.ctx.logger?.warn?.(`acp-idea: config-option update failed: ${this.deps.llm.errorChain(error)}`)
      })
  }

  /**
   * Handle real-time `agent/assistant-stream` frames for token-by-token IDEA streaming.
   * Deduplicated against the committed `assistant/message` event in `onSessionEvent`
   * and strictly isolated to turns owned by this IDEA prompt.
   */
  onAssistantStream(frame) {
    handleAssistantStreamFrame(this, frame)
  }

  /**
   * Admit one ACP prompt (or execute a registered DSH slash command directly)
   * and settle once root agent, descendants, and ordered updates reach quiescence.
   */
  async prompt(params, imageEnabled, requestSignal) {
    const { RequestError } = this.deps.acp
    const invalidParams = (detail) => RequestError.invalidParams(undefined, detail)
    const internalError = (detail) => RequestError.internalError(undefined, detail)

    this.assertActive()
    if (this.inflight !== undefined) {
      throw invalidParams('a prompt is already in flight for this session')
    }
    if (this.isExternallyBusy()) {
      throw invalidParams(
        'This session is currently running in DSH Desktop. Please wait for the active turn to finish before sending a message from IDEA.',
      )
    }

    const createInflightState = ({ awaitingSlashCommandTurn = false } = {}) => {
      const completion = Promise.withResolvers()
      const admission = Promise.withResolvers()
      const admissionController = new AbortController()
      const inflight = {
        resolve: completion.resolve,
        reject: completion.reject,
        messageId: undefined,
        messageQueued: false,
        awaitingSlashCommandTurn,
        turn: undefined,
        endReason: undefined,
        admissionDone: admission.promise,
        finishAdmission: admission.resolve,
        admissionController,
        cancellationDone: Promise.withResolvers(),
        externalTakeover: Promise.withResolvers(),
        handedOffToExternal: false,
        cancelStartedIdle: false,
        settlementStarted: false,
        outputError: undefined,
        agentError: undefined,
      }
      const onRequestAbort = () => {
        this.cancelPrompt('ACP prompt request cancelled')
      }
      return { inflight, completion, admissionController, onRequestAbort }
    }

    // Check built-in `/preset`, `/team`, and registered DSH slash commands (e.g. `/compact`, `/plan`, `/goal`).
    // DSH commands like `/plan <message>` may enqueue/steer a real agent turn, so arm `inflight` beforehand
    // and keep owning the turn until quiescence instead of returning immediately and dropping its output.
    const slashLine = extractPlainSlashCommandLine(params.prompt)
    if (slashLine !== undefined) {
      let slashState
      const cleanupSlash = () => {
        if (!slashState) return
        requestSignal?.removeEventListener('abort', slashState.onRequestAbort)
        if (this.inflight === slashState.inflight) {
          this.inflight = undefined
        }
        slashState.inflight.finishAdmission()
        slashState = undefined
      }
      const handled = await tryHandleSessionSlashCommand(this, slashLine, requestSignal, {
        beforeDshCommand: async () => {
          await this.waitForMcpReady(requestSignal)
          this.reconcileIdeaTools()
          slashState = createInflightState({ awaitingSlashCommandTurn: true })
          this.inflight = slashState.inflight
          requestSignal?.addEventListener('abort', slashState.onRequestAbort, { once: true })
          if (requestSignal?.aborted === true) slashState.onRequestAbort()
        },
        afterDshCommandUnhandled: cleanupSlash,
        afterDshCommandIdle: cleanupSlash,
        onDshCommandError: cleanupSlash,
        checkDshCommandStartedTurn: () =>
          slashState !== undefined &&
          (slashState.inflight.turn !== undefined ||
            this.agent?.status === 'running' ||
            hasExternalUserInboxMessage(this.agent)),
        waitForDshCommandTurn: async () => {
          const active = slashState
          active.inflight.awaitingSlashCommandTurn = false
          active.inflight.messageQueued = true
          active.inflight.finishAdmission()
          this.settleAfterQuiescence(active.inflight)
          try {
            return { stopReason: await active.completion.promise }
          } finally {
            requestSignal?.removeEventListener('abort', active.onRequestAbort)
          }
        },
      })
      if (handled !== undefined) return handled
    }

    const { inflight, completion, admissionController, onRequestAbort } = createInflightState()
    this.inflight = inflight
    requestSignal?.addEventListener('abort', onRequestAbort, { once: true })
    if (requestSignal?.aborted === true) onRequestAbort()

    try {
      let admissionFailure
      const promptSelection = this.modelControl.snapshot()
      try {
        if (this.ctx.agents.get(this.agent.id) !== this.agent) {
          throw internalError('prompt was not queued: the agent was disposed outside the bridge')
        }
        const [content] = await Promise.all([
          admitAcpPrompt(
            this.ctx,
            promptSelection,
            params.prompt,
            imageEnabled,
            admissionController.signal,
            { isImageAdmissionError: this.deps.attachment.isImageAdmissionError },
          ),
          this.waitForMcpReady(admissionController.signal),
        ])
        admissionController.signal.throwIfAborted()
        this.reconcileIdeaTools()
        if (this.ctx.agents.get(this.agent.id) !== this.agent) {
          throw internalError('prompt was not queued: the agent was disposed outside the bridge')
        }
        // Re-check after async admission/MCP wait in case DSH Desktop started a turn concurrently.
        if (this.agent?.status === 'running' || hasExternalUserInboxMessage(this.agent)) {
          throw invalidParams(
            'This session is currently running in DSH Desktop. Please wait for the active turn to finish before sending a message from IDEA.',
          )
        }
        // Notify IDEA when DSH Desktop added turns since this view last synced, so the user knows
        // those turns are already in the model context and can be viewed by reopening from history.
        const externalTurns = this.countExternalTurnsSinceSync()
        if (externalTurns > 0) {
          const notice =
            externalTurns === 1
              ? '> _Synced context: 1 turn completed in DSH Desktop is included in this conversation. Reopen this session from history to view it._\n\n'
              : `> _Synced context: ${externalTurns} turns completed in DSH Desktop are included in this conversation. Reopen this session from history to view them._\n\n`
          this.enqueueUpdate({
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: notice },
          })
          this.markSyncedSeq(this.agent.session.seq)
        }
        const message = this.deps.llm.createUserMessage({
          content,
          source: { kind: 'user' },
        })
        inflight.messageId = message.id
        inflight.messageQueued = true
        if (promptSelection !== undefined) {
          this.pendingSelections.set(message.id, promptSelection)
        }
        try {
          this.agent.followup(message)
        } catch (error) {
          inflight.messageQueued = false
          this.pendingSelections.delete(message.id)
          throw error
        }
      } catch (error) {
        admissionFailure = error
      } finally {
        inflight.finishAdmission()
      }

      if (inflight.admissionController.signal.aborted) {
        this.settleAfterQuiescence(inflight)
        return { stopReason: await completion.promise }
      }
      if (admissionFailure !== undefined) {
        this.inflight = undefined
        if (admissionFailure instanceof AcpContentError) {
          throw admissionFailure.kind === 'invalid'
            ? invalidParams(admissionFailure.message)
            : internalError(admissionFailure.message)
        }
        if (admissionFailure instanceof RequestError) throw admissionFailure
        throw internalError(`prompt was not queued: ${admissionFailure.message}`)
      }

      this.settleAfterQuiescence(inflight)
      return { stopReason: await completion.promise }
    } finally {
      requestSignal?.removeEventListener('abort', onRequestAbort)
    }
  }

  cancel() {
    if (this.inflight === undefined || this.inflight.handedOffToExternal) return
    this.cancelPrompt('ACP prompt cancelled')
  }

  /** Process one durable DSH session event and enqueue its rich ACP updates. */
  onSessionEvent(session, event) {
    if (event.type === 'turn/start') {
      this.currentTurn = event.data?.turn
      // Once the first turn starts, DSH locks the session's preset; refresh configOptions
      // so the preset selector hides automatically instead of offering mid-session switching.
      if (event.data.turn === 1 && this.presetControl.registry) {
        this.topologyChanged()
      }
      // Attach real (non-blank) sessions to any matching Desktop Workspace so they
      // don't land in "Ungrouped".
      this.attachToMatchingDesktopWorkspace()
    }
    try {
      if (event.type === 'assistant/message') {
        if (!this.ownsEventTurn(event)) return
        const inflight = this.inflight?.turn === event.data.turn ? this.inflight : undefined
        const skipText = this.activeStream?.streamedText === true
        const skipReasoning = this.activeStream?.streamedReasoning === true
        // A stream that commits before its `end` frame (or without one) can leave
        // buffered text; flush it once when skipping the streamed text blocks.
        const pendingTail = skipText ? (this.activeStream?.textRewriter?.flush() ?? '') : ''
        this.activeStream = undefined

        const delivery = this.outputTail.then(async () => {
          const msg = event.data.message
          if (pendingTail.length > 0) {
            await this.notify({
              sessionId: this.agent.session.id,
              update: {
                sessionUpdate: 'agent_message_chunk',
                messageId: msg.id,
                content: { type: 'text', text: pendingTail },
              },
            })
          }
          for (const block of msg.content ?? []) {
            if (block.type === 'reasoning') {
              if (!skipReasoning && block.text.length > 0) {
                await this.notify({
                  sessionId: this.agent.session.id,
                  update: {
                    sessionUpdate: 'agent_thought_chunk',
                    messageId: msg.id,
                    content: { type: 'text', text: block.text },
                  },
                })
              }
              continue
            }
            if (block.type === 'text') {
              if (!skipText && block.text.length > 0) {
                await this.notify({
                  sessionId: this.agent.session.id,
                  update: {
                    sessionUpdate: 'agent_message_chunk',
                    messageId: msg.id,
                    content: { type: 'text', text: rewriteLocalImageLinks(block.text) },
                  },
                })
              }
              continue
            }
            const converted = await dshBlockToAcp(this.ctx, block)
            if (converted !== undefined) {
              await this.notify({
                sessionId: this.agent.session.id,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  messageId: msg.id,
                  content: converted,
                },
              })
            }
          }
          const usage = buildUsageUpdate(this.ctx, session, event)
          if (usage !== undefined) {
            await this.notify({
              sessionId: this.agent.session.id,
              update: usage,
            })
          }
        })
        this.outputTail = delivery.catch((error) => {
          if (inflight !== undefined) inflight.outputError ??= error
          this.ctx.logger?.warn?.(
            `acp-idea: assistant output delivery failed: ${this.deps.llm.errorChain(error)}`,
          )
        })
      } else if (event.type === 'tool/call') {
        if (!this.ownsEventTurn(event)) return
        const previous = this.outputTail
        this.outputTail = previous
          .then(async () => {
            const { update, record } = await buildToolCallUpdate(this.ctx, this.agent, this.cwd, event)
            this.callRecords.set(record.callId, record)
            await this.notify({
              sessionId: this.agent.session.id,
              update,
            })
          })
          .catch((error) => {
            this.ctx.logger?.warn?.(`acp-idea: tool-call update failed: ${this.deps.llm.errorChain(error)}`)
          })
      } else if (event.type === 'tool/ptc-dispatch') {
        if (!this.ownsEventTurn(event)) return
        const previous = this.outputTail
        this.outputTail = previous
          .then(() => {
            recordPtcDispatch(this.callRecords, this.cwd, event)
          })
          .catch(() => {})
      } else if (event.type === 'tool/result') {
        if (!this.ownsEventTurn(event)) return
        const previous = this.outputTail
        this.outputTail = previous
          .then(async () => {
            const callId = event.data.message?.toolCallId
            const callRecord = callId ? this.callRecords.get(callId) : undefined
            const update = await buildToolResultUpdate(this.ctx, this.agent, this.cwd, callRecord, event)
            await this.notify({
              sessionId: this.agent.session.id,
              update,
            })
          })
          .catch((error) => {
            this.ctx.logger?.warn?.(`acp-idea: tool-result update failed: ${this.deps.llm.errorChain(error)}`)
          })
      } else if (event.type === 'todo/write') {
        if (!this.ownsEventTurn(event)) return
        this.enqueueUpdate(todosToAcpPlan(event.data?.todos))
      } else if (
        event.type === 'compaction/start' ||
        event.type === 'compaction/summary' ||
        event.type === 'compaction/end'
      ) {
        if (this.getClientSupportsCompaction?.() !== true) return
        if (
          event.data?.turn !== null &&
          event.data?.turn !== undefined &&
          !this.ownsEventTurn(event)
        ) {
          return
        }
        const update = this.compactionTracker.handleEvent(event)
        if (update !== undefined) this.enqueueUpdate(update)
      } else if (event.type === 'session/title' && typeof event.data?.title === 'string') {
        this.enqueueUpdate({
          sessionUpdate: 'session_info_update',
          title: event.data.title,
          updatedAt: new Date(typeof event.time === 'number' ? event.time : Date.now()).toISOString(),
        })
      } else if (
        event.type === 'plan/mode' ||
        event.type === 'permission/preset' ||
        event.type === 'sandbox/mode' ||
        event.type === 'approval/policy'
      ) {
        this.emitModeChangeIfNeeded()
      } else if (event.type === 'team/mode') {
        if (!this.suppressConfigUpdateOnTeamChange) this.topologyChanged()
      } else if (event.type === 'workspace-root/change') {
        this.pushAvailableCommands()
      }
    } finally {
      const inflight = this.inflight
      if (event.type === 'turn/end') {
        if (this.currentTurn === event.data.turn) {
          this.currentTurn = undefined
        }
        if (inflight !== undefined && !inflight.handedOffToExternal && inflight.turn === event.data.turn) {
          inflight.endReason = event.data.reason
          inflight.agentError = undefined
          if (typeof event.seq === 'number') {
            this.markSyncedSeq(event.seq + 1)
          }
        }
        this.modelControl.releaseTurn(event.data.turn)
      }
    }
  }

  onInboxClaimed(message, turn) {
    const inflight = this.inflight
    if (inflight !== undefined && !inflight.handedOffToExternal) {
      if (inflight.messageId === message.id) {
        inflight.turn = turn
        inflight.endReason = undefined
      } else if (inflight.awaitingSlashCommandTurn === true && inflight.turn === undefined) {
        inflight.awaitingSlashCommandTurn = false
        inflight.messageId = message.id
        inflight.messageQueued = true
        inflight.turn = turn
        inflight.endReason = undefined
      } else if (inflight.turn !== undefined && turn !== inflight.turn) {
        const sourceKind = message?.source?.kind
        if (sourceKind === 'user' || sourceKind === 'retry') {
          // Another client (e.g. DSH Desktop) queued a turn that started right after ours.
          // Hand off immediately so IDEA settles its own turn without leaking or blocking on it.
          inflight.handedOffToExternal = true
          inflight.externalTakeover.resolve()
        } else {
          // Subagent / internal continuation turn belonging to this same IDEA prompt.
          inflight.turn = turn
          inflight.endReason = undefined
        }
      }
    }
    const selection = this.pendingSelections.get(message.id)
    this.pendingSelections.delete(message.id)
    if (selection !== undefined) {
      this.modelControl.pinTurn(turn, selection)
    }
  }

  onAgentError(error) {
    const inflight = this.inflight
    if (inflight === undefined || !inflight.messageQueued || inflight.handedOffToExternal) return
    if (inflight.turn !== undefined && !this.ownsActiveTurn()) return
    inflight.agentError = new Error(this.deps.llm.errorChain(error))
    this.settleAfterQuiescence(inflight)
  }

  onAgentStatus(status) {
    const inflight = this.inflight
    if (inflight === undefined || !inflight.messageQueued || !inflight.admissionController.signal.aborted) {
      return
    }
    if (status === 'idle' || inflight.cancelStartedIdle) {
      inflight.cancellationDone.resolve(this.outputTail)
    }
  }

  drainUpdates() {
    return this.outputTail
  }

  close(detail) {
    if (this.closing !== undefined) return this.closing
    this.closing = (async () => {
      const failures = []
      const inflight = this.inflight
      const hadOwnInflight = inflight !== undefined && !inflight.handedOffToExternal
      const externalBusy = this.isExternallyBusy()
      const detachOnly = !this.ownsAgentLifecycle || externalBusy

      if (hadOwnInflight) {
        this.cancelPrompt(detail)
      }
      try {
        await inflight?.admissionDone
        if (!detachOnly) {
          await this.agent.whenIdle()
        } else if (hadOwnInflight && !inflight.handedOffToExternal && this.ownsActiveTurn()) {
          await Promise.race([this.agent.whenIdle(), inflight.externalTakeover.promise])
        }
        await this.outputTail
      } catch (error) {
        failures.push(new Error('ACP session activity drain failed', { cause: error }))
      }

      if (detachOnly) {
        disposeIdeaSessionTools(this.ideaToolsState)
        this.disposeMountedMcpServers()
        this.pendingSelections.clear()
        this.callRecords.clear()
        if (failures.length === 1) throw failures[0]
        if (failures.length > 1) {
          throw new AggregateError(
            failures,
            `ACP session detach failed: ${failures.map(this.deps.llm.errorChain).join('; ')}`,
          )
        }
        return
      }

      const subagents = this.ctx.get?.('subagents')
      try {
        await subagents?.drainDescendants?.([this.agent])
      } catch (error) {
        this.ctx.logger?.warn?.(`acp-idea: subagent teardown failed: ${this.deps.llm.errorChain(error)}`)
        failures.push(new Error('subagent teardown failed', { cause: error }))
      }
      const shouldPersist = this.hasUserActivity()
      if (shouldPersist) {
        try {
          await this.ctx.sessions.flush(this.agent.session)
        } catch (error) {
          failures.push(new Error('ACP session persistence flush failed', { cause: error }))
        }
      }
      disposeIdeaSessionTools(this.ideaToolsState)
      this.disposeMountedMcpServers()
      try {
        await this.disposeAgent()
      } catch (error) {
        failures.push(error)
      }
      // If a blank speculative session (0 user messages) was somehow materialized on disk,
      // remove the empty ghost so neither IDEA nor Desktop shows blank "Untitled" rows.
      if (!shouldPersist) {
        try {
          const persistence = this.ctx.get?.('sessionPersistence')
          if (persistence && typeof persistence.delete === 'function') {
            await persistence.delete(this.agent.session.id).catch(() => {})
          }
        } catch {
          // ignore cleanup failures
        }
      }
      this.pendingSelections.clear()
      this.callRecords.clear()
      if (failures.length === 1) throw failures[0]
      if (failures.length > 1) {
        throw new AggregateError(
          failures,
          `ACP session teardown failed: ${failures.map(this.deps.llm.errorChain).join('; ')}`,
        )
      }
    })()
    return this.closing
  }

  assertActive() {
    if (this.closing !== undefined) {
      throw this.deps.acp.RequestError.invalidParams(undefined, `session is closing: ${this.agent.session.id}`)
    }
  }

  cancelPrompt(detail) {
    const inflight = this.inflight
    if (inflight === undefined) return
    const firstCancellation = !inflight.admissionController.signal.aborted
    if (firstCancellation) inflight.cancelStartedIdle = this.agent.status === 'idle'
    inflight.admissionController.abort(new Error(detail))
    this.settleAfterQuiescence(inflight)
    if (!inflight.messageQueued || inflight.handedOffToExternal) {
      inflight.cancellationDone.resolve()
      return
    }
    if (inflight.turn === undefined && inflight.messageId !== undefined) {
      const removed = this.agent.inbox?.remove?.(inflight.messageId)
      if (removed === true) {
        inflight.cancellationDone.resolve(this.outputTail)
        return
      }
    }
    if (!this.ownsActiveTurn() && this.isExternallyBusy()) {
      inflight.cancellationDone.resolve(this.outputTail)
      return
    }
    this.agent.cancel({ kind: 'user' })
    if (firstCancellation) {
      const done = inflight.cancellationDone
      Promise.race([this.agent.whenIdle(), inflight.externalTakeover.promise]).then(() => {
        done.resolve(this.outputTail)
      }, done.reject)
    }
  }

  settleAfterQuiescence(inflight) {
    if (inflight.settlementStarted) return
    inflight.settlementStarted = true
    const { RequestError } = this.deps.acp
    const internalError = (detail) => RequestError.internalError(undefined, detail)

    ;(async () => {
      await inflight.admissionDone
      if (inflight.messageQueued) {
        const subagents = this.ctx.get?.('subagents')
        const cancelled = inflight.cancellationDone.promise
        const handedOff = inflight.externalTakeover.promise
        const isCancelled = () => inflight.admissionController.signal.aborted
        const isHandedOff = () => inflight.handedOffToExternal || inflight.externalDisposed === true
        const idleAt = (seq) => this.agent.status === 'idle' && this.agent.session.seq === seq
        while (true) {
          await Promise.race([this.agent.whenIdle(), handedOff, cancelled])
          if (isCancelled() || isHandedOff()) break
          const idleSeq = this.agent.session.seq
          const children = await Promise.race([subagents?.waitForChildren?.(this.agent), handedOff, cancelled])
          if (isCancelled() || isHandedOff()) break
          if (children || !idleAt(idleSeq)) continue
          await this.outputTail
          if (isCancelled() || isHandedOff() || idleAt(idleSeq)) break
        }
        if (isHandedOff()) await this.outputTail
        else if (isCancelled()) await cancelled
      }
      if (this.inflight !== inflight) return
      this.inflight = undefined
      if (inflight.admissionController.signal.aborted) {
        inflight.resolve('cancelled')
        return
      }
      if (inflight.outputError !== undefined) {
        inflight.reject(internalError(`assistant output delivery failed: ${inflight.outputError.message}`))
        return
      }
      if (inflight.agentError !== undefined) {
        inflight.reject(internalError(`turn failed: ${inflight.agentError.message}`))
        return
      }
      const end = inflight.endReason
      if (end === undefined) inflight.resolve('cancelled')
      else if (end.kind === 'error') inflight.reject(internalError(`turn failed: ${end.error.message}`))
      else inflight.resolve(turnEndToStopReason(end))
    })().catch((error) => {
      if (this.inflight !== inflight) return
      this.inflight = undefined
      inflight.reject(internalError(`prompt settlement failed: ${this.deps.llm.errorChain(error)}`))
    })
  }
}
