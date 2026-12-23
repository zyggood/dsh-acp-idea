/**
 * Standard ACP session configuration (`model` & `reasoning_effort`) over one
 * DSH Agent's live model selection.
 *
 * Dual-compatible across DSH versions:
 * - DSH 0.3.0+: delegates directly to `agent.model` (`current()` / `select()`)
 * - DSH 0.2.x:  manages a scoped mutable selection reference via `installModelSelection(agentCtx, ref)`
 *
 * @module dsh-acp-idea/lib/model-control
 */

const MODEL_CONFIG_ID = 'model'
const REASONING_CONFIG_ID = 'reasoning_effort'
const PROVIDER_DEFAULT_REASONING_VALUE = ''
const DEFAULT_LIST_MODELS_TIMEOUT_MS = 2500

function withTimeout(promise, timeoutMs) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`listModels timed out after ${timeoutMs}ms`)), timeoutMs)
    timer.unref?.()
  })
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  })
}

export class AcpModelConfigError extends Error {
  constructor(message) {
    super(message)
    this.name = 'AcpModelConfigError'
  }
}

/** Opaque ACP selector value carrying the full route identity. */
export function encodeModelValue(provider, model) {
  return JSON.stringify([provider, model])
}

/**
 * Project and mutate one Agent's provider/model/reasoning selection through ACP `configOptions`.
 */
export class AcpModelControl {
  llm
  helpers
  /** Present on DSH 0.3.0+ (`agent.model` handle). */
  agentModel
  /** Present on DSH 0.2.x (mutable selection carrier for `installModelSelection`). */
  selection
  tail = Promise.resolve()
  selected
  turnSelection
  hasResolvedState = false

  /**
   * @param {any} llm
   * @param {{ agentModel?: { current: () => any, select: (sel: any) => void }, initial?: { provider: string, model: string, reasoningEffort?: string } }} source
   * @param {{ installModelSelection?: Function, brandString: (v: string) => any }} helpers
   */
  constructor(llm, source, helpers) {
    this.llm = llm
    this.helpers = helpers
    this.agentModel = source?.agentModel
    this.selected = source?.initial

    if (!this.agentModel) {
      const getCurrent = () => this.turnSelection?.selection ?? this.selected
      const setCurrent = (value) => {
        this.selected = value
      }
      this.selection = {
        get current() {
          return getCurrent()
        },
        set current(value) {
          setCurrent(value)
        },
        assembled: undefined,
      }
    }
  }

  /** @returns {boolean} true when backed by DSH 0.3.0+ `agent.model`. */
  get isNativeModelHandle() {
    return this.agentModel !== undefined
  }

  /** Install request/prompt consistency listeners in the unpublished Agent scope. */
  install(agentCtx) {
    if (this.agentModel) {
      this.helpers.installModelSelection?.(agentCtx)
    } else {
      this.helpers.installModelSelection?.(agentCtx, this.selection)
    }
  }

  /** Read the current effective selection across both DSH 0.3.0+ and 0.2.x. */
  currentSelection() {
    return this.agentModel ? this.agentModel.current() : this.selected
  }

  /** Apply a validated selection across both DSH 0.3.0+ and 0.2.x. */
  applySelection(next) {
    if (this.agentModel) {
      this.agentModel.select(next)
    } else {
      this.selected = next
    }
  }

  /** Snapshot the selection attached to the next accepted ACP prompt. */
  snapshot() {
    const current = this.currentSelection()
    return current === undefined ? undefined : { ...current }
  }

  /** Pin one admitted ACP message's selection for every step in its turn (0.2.x only; 0.3.0+ owns step routing). */
  pinTurn(turn, selection) {
    if (this.agentModel) return
    this.turnSelection = { turn, selection: { ...selection } }
  }

  /** Release only the exact completed turn's routing override (0.2.x only). */
  releaseTurn(turn) {
    if (this.agentModel) return
    if (this.turnSelection?.turn === turn) this.turnSelection = undefined
  }

  /** Return all current standard configuration options after prior mutations settle. */
  options(signal) {
    return this.serialize(async () => (await this.state(signal)).options)
  }

  /** Apply one advertised option and return the complete resulting option state. */
  set(configId, value, signal) {
    return this.serialize(async () => {
      if (typeof value !== 'string') {
        throw new AcpModelConfigError(`${configId} requires a select value`)
      }
      const current = this.currentSelection()
      if (current === undefined) {
        throw new AcpModelConfigError('this session has no model selection')
      }
      if (configId === MODEL_CONFIG_ID) {
        const selected = (await this.state(signal)).choices.get(value)
        if (selected === undefined) {
          throw new AcpModelConfigError(`unknown model option: ${value}`)
        }
        await this.resolveSelection(selected, signal)
        this.applySelection(selected)
      } else if (configId === REASONING_CONFIG_ID) {
        const info = await this.llm.resolveModelInfo(current.provider, current.model, signal)
        const providerDefault =
          value === PROVIDER_DEFAULT_REASONING_VALUE && info.reasoning?.defaultEffort === undefined
        if (
          info.reasoning === undefined ||
          (!providerDefault && !info.reasoning.efforts.some((effort) => effort.id === value))
        ) {
          throw new AcpModelConfigError(
            `unknown reasoning effort for ${current.provider}/${current.model}: ${value}`,
          )
        }
        const resolved = await this.resolveSelection(
          {
            provider: current.provider,
            model: current.model,
            ...(providerDefault ? {} : { reasoningEffort: this.helpers.brandString(value) }),
          },
          signal,
        )
        this.applySelection(resolved)
      } else {
        throw new AcpModelConfigError(`unknown session config option: ${configId}`)
      }
      return (await this.state(signal)).options
    })
  }

  serialize(operation) {
    const result = this.tail.then(operation)
    this.tail = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }

  async state(signal) {
    const selected = this.currentSelection()
    if (selected === undefined) {
      return { choices: new Map(), options: [] }
    }

    let resolved
    let routeAvailable = true
    try {
      resolved = await this.resolveSelection(selected, signal)
      this.hasResolvedState = true
    } catch (error) {
      if (!this.hasResolvedState) throw error
      resolved = selected
      routeAvailable = false
    }

    const choices = new Map()
    const rawProviders = typeof this.llm.listProviders === 'function' ? this.llm.listProviders() : []
    const providers =
      typeof this.helpers?.filterProvider === 'function'
        ? (
            await Promise.all(
              rawProviders.map(async (provider) => {
                if (provider.id === resolved.provider) return provider
                try {
                  return (await this.helpers.filterProvider(provider.id)) ? provider : undefined
                } catch {
                  return provider
                }
              }),
            )
          ).filter((provider) => provider !== undefined)
        : rawProviders
    const groups = await Promise.all(
      providers.map(async (provider) => {
        try {
          const entries = (await withTimeout(this.llm.listModels(provider.id), DEFAULT_LIST_MODELS_TIMEOUT_MS)).map((model) => {
            const choice = {
              value: encodeModelValue(provider.id, model.id),
              selection: { provider: provider.id, model: model.id },
            }
            choices.set(choice.value, choice.selection)
            return {
              value: choice.value,
              name: model.name,
              ...(model.description === undefined ? {} : { description: model.description }),
            }
          })
          return {
            group: provider.id,
            name: provider.name,
            options: entries,
          }
        } catch {
          return {
            group: provider.id,
            name: provider.name,
            options: [],
          }
        }
      }),
    )

    const currentValue = encodeModelValue(resolved.provider, resolved.model)
    if (!choices.has(currentValue)) {
      choices.set(currentValue, { provider: resolved.provider, model: resolved.model })
      let group = groups.find((item) => item.group === resolved.provider)
      if (group === undefined) {
        group = { group: resolved.provider, name: resolved.provider, options: [] }
        groups.push(group)
      }
      group.options.unshift({ value: currentValue, name: resolved.model })
    }

    const options = [
      {
        id: MODEL_CONFIG_ID,
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue,
        options: groups.filter((group) => group.options.length > 0),
      },
    ]

    const info = routeAvailable
      ? await this.llm.resolveModelInfo(resolved.provider, resolved.model, signal).catch(() => undefined)
      : undefined
    if (info?.reasoning !== undefined) {
      options.push({
        id: REASONING_CONFIG_ID,
        name: 'Reasoning effort',
        category: 'thought_level',
        type: 'select',
        currentValue:
          resolved.reasoningEffort === undefined
            ? PROVIDER_DEFAULT_REASONING_VALUE
            : String(resolved.reasoningEffort),
        options: [
          ...(info.reasoning.defaultEffort === undefined
            ? [{ value: PROVIDER_DEFAULT_REASONING_VALUE, name: 'Provider default' }]
            : []),
          ...info.reasoning.efforts.map((effort) => ({
            value: String(effort.id),
            name: effort.name,
            ...(effort.description === undefined ? {} : { description: effort.description }),
          })),
        ],
      })
    }

    return { choices, options }
  }

  async resolveSelection(selection, signal) {
    const resolved = await this.llm.resolveCallConfig(selection, signal)
    return {
      provider: resolved.provider,
      model: resolved.model,
      ...(resolved.reasoningEffort === undefined ? {} : { reasoningEffort: resolved.reasoningEffort }),
    }
  }
}
