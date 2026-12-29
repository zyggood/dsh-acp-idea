/**
 * Unit tests for model-control compatibility, MCP mounting, runtime fallback priority, and IDEA MCP tool masking.
 */

import assert from 'node:assert/strict'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, it } from 'node:test'
import {
  MIN_NODE_MAJOR,
  parseNodeMajor,
  readDesktopDefaultModel,
  resolveNodeBinary,
  selectStandaloneRuntime,
} from '../../lib/dsh-runtime.js'
import { IdeaAcpSession } from '../../lib/session.js'
import { supportsAcpImagePrompts } from '../../lib/content.js'
import { AcpModelControl, encodeModelValue } from '../../lib/model-control.js'
import {
  FILE_IO_DSH_TOOLS,
  SEARCH_DSH_TOOLS,
  buildIdeaMcpPromptHint,
  computeDshDenyList,
  disposeIdeaSessionTools,
  inspectIdeaMcpTools,
  normalizeExtraDenyTools,
  normalizeMaskDshTools,
  reconcileIdeaSessionTools,
} from '../../lib/idea-tools.js'
import { IDEA_MCP_PROMPT_HINT, mountAcpMcpServers } from '../../lib/mcp.js'

describe('model-control dual compatibility (DSH 0.3.0-rc.1 & 0.2.x)', () => {
  const fakeLlm = {
    listProviders: () => [{ id: 'deepseek-official', name: 'DeepSeek' }],
    listModels: async () => [
      { id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash' },
      { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' },
    ],
    resolveCallConfig: async (sel) => ({ ...sel }),
    resolveModelInfo: async () => ({
      reasoning: {
        efforts: [
          { id: 'low', name: 'Low' },
          { id: 'high', name: 'High' },
        ],
      },
    }),
  }

  it('delegates directly to DSH 0.3.0+ native agent.model (current/select + 1-arg installModelSelection)', async () => {
    let stored = { provider: 'deepseek-official', model: 'deepseek-v4-flash' }
    const selectCalls = []
    const agentModel = {
      current: () => stored,
      select: (next) => {
        selectCalls.push(next)
        stored = next
      },
    }
    const installArgs = []
    const ctrl = new AcpModelControl(
      fakeLlm,
      { agentModel },
      {
        installModelSelection: (...args) => installArgs.push(args),
        brandString: (v) => v,
      },
    )

    assert.equal(ctrl.isNativeModelHandle, true)
    const fakeAgentCtx = { id: 'agent-ctx' }
    ctrl.install(fakeAgentCtx)
    assert.deepEqual(installArgs, [[fakeAgentCtx]], 'DSH 0.3.0+ calls installModelSelection(agentCtx) with 1 arg')

    const opts = await ctrl.options()
    assert.equal(opts[0].id, 'model')
    assert.equal(opts[1].id, 'reasoning_effort')

    await ctrl.set('model', encodeModelValue('deepseek-official', 'deepseek-v4-pro'))
    assert.equal(stored.model, 'deepseek-v4-pro')
    await ctrl.set('reasoning_effort', 'high')
    assert.equal(stored.reasoningEffort, 'high')
    assert.equal(selectCalls.length, 2)
  })

  it('supports DSH 0.2.x legacy selection reference (2-arg installModelSelection)', async () => {
    const installArgs = []
    const ctrl = new AcpModelControl(
      fakeLlm,
      { initial: { provider: 'deepseek-official', model: 'deepseek-v4-flash' } },
      {
        installModelSelection: (...args) => installArgs.push(args),
        brandString: (v) => v,
      },
    )

    assert.equal(ctrl.isNativeModelHandle, false)
    const fakeAgentCtx = { id: 'agent-ctx' }
    ctrl.install(fakeAgentCtx)
    assert.equal(installArgs[0].length, 2, 'DSH 0.2.x calls installModelSelection(agentCtx, selectionRef)')

    await ctrl.set('model', encodeModelValue('deepseek-official', 'deepseek-v4-pro'))
    assert.equal(ctrl.snapshot().model, 'deepseek-v4-pro')
  })

  it('bounds supportsAcpImagePrompts so a hanging model catalog never stalls initialize', async () => {
    const hangingCtx = {
      get: (k) => {
        if (k === 'attachments') return { imageLimits: { mediaTypes: ['image/png'] } }
        if (k === 'llm') return { resolveModelInfo: () => new Promise(() => {}) }
        return undefined
      },
    }
    const t0 = Date.now()
    const enabled = await supportsAcpImagePrompts(hangingCtx, 'p', 'm', 60)
    assert.equal(enabled, false)
    assert.ok(Date.now() - t0 < 500, 'bounded timeout returned quickly')
  })
})

describe('mcp fail-soft mounting (IDE built-in MCP resilience)', () => {
  it('defaults failOnStartupError to false and isolates failing MCP servers without aborting session/new', async () => {
    const mounted = []
    const warnings = []
    const fakeAgentCtx = {
      plugin: async (_mod, cfg) => {
        mounted.push(cfg)
        if (cfg.serverName === 'jetbrains_air_ide') {
          throw new Error('simulated startup error')
        }
      },
    }
    const fakeMcp = { Config: (c) => c }
    await mountAcpMcpServers(
      fakeAgentCtx,
      [
        { name: 'jetbrains_air_ide', type: 'http', url: 'http://127.0.0.1:9999/mcp', headers: [] },
        { name: 'unsupported_sse', type: 'sse', url: 'http://127.0.0.1:9999/sse', headers: [] },
        { name: 'local_helper', command: 'node', args: ['helper.js'], env: [] },
      ],
      '/workspace',
      fakeMcp,
      { logger: { warn: (m) => warnings.push(m) } },
    )
    assert.equal(mounted.length, 2, 'both http and stdio servers attempted mount; sse skipped gracefully')
    assert.equal(mounted[0].failOnStartupError, false)
    assert.equal(mounted[1].failOnStartupError, false)
    assert.ok(warnings.some((w) => w.includes('jetbrains_air_ide')))
    assert.ok(warnings.some((w) => w.includes('unsupported_sse')))
  })

  it('forwards IDEA clientEnv (AIR_CLI_ACCESS, AIR_CLI_SOCKET) into stdio MCP servers', async () => {
    const mounted = []
    const fakeAgentCtx = {
      plugin: async (_mod, cfg) => mounted.push(cfg),
    }
    const fakeMcp = { Config: (c) => c }
    await mountAcpMcpServers(
      fakeAgentCtx,
      [
        {
          name: 'jetbrains_air_ide',
          command: 'air-ide',
          args: ['mcp'],
          env: [{ name: 'EXPLICIT_VAR', value: '1' }],
        },
      ],
      '/workspace',
      fakeMcp,
      {
        clientEnv: {
          AIR_CLI_ACCESS: 'secret-token',
          AIR_CLI_SOCKET: '\\\\.\\pipe\\air-ide',
          EXPLICIT_VAR: 'overridden',
        },
      },
    )
    assert.equal(mounted.length, 1)
    assert.equal(mounted[0].env.AIR_CLI_ACCESS, 'secret-token')
    assert.equal(mounted[0].env.AIR_CLI_SOCKET, '\\\\.\\pipe\\air-ide')
    assert.equal(mounted[0].env.EXPLICIT_VAR, '1', 'explicit server.env takes precedence over clientEnv')
  })
})

describe('IDEA MCP prompt hint & setup-idea Node >= 22 validation', () => {
  it('registers an agent-scoped prompt hint when jetbrains_air_ide MCP mounts', async () => {
    const sections = []
    const fakeAgentCtx = {
      plugin: async () => {},
      systemPrompt: { section: (s) => sections.push(s) },
    }
    const fakeMcp = { Config: (c) => c }
    const mounted = await mountAcpMcpServers(
      fakeAgentCtx,
      [{ name: 'jetbrains_air_ide', command: 'air-ide', args: ['mcp'], env: [] }],
      '/workspace',
      fakeMcp,
    )
    assert.deepEqual(mounted, ['jetbrains_air_ide'])
    assert.equal(sections.length, 1)
    assert.equal(sections[0].name, 'acp-idea-mcp-hint')
    assert.equal(sections[0].text, IDEA_MCP_PROMPT_HINT)
  })

  it('validates Node >= 22 and falls back to discovered Node >= 22 when active Node is legacy v14', () => {
    assert.equal(parseNodeMajor('v22.14.0'), 22)
    assert.equal(parseNodeMajor('14.21.3'), 14)

    // Current Node >= 22 is accepted directly
    const okCurrent = resolveNodeBinary({
      currentExecPath: '/node26/node',
      currentVersion: '26.12.0',
      minMajor: MIN_NODE_MAJOR,
    })
    assert.equal(okCurrent.source, 'current')
    assert.equal(okCurrent.major, 26)

    // Legacy active Node v14 discovers highest candidate >= 22 instead of writing broken config
    const discovered = resolveNodeBinary({
      currentExecPath: '/nvm/v14.21.3/node',
      currentVersion: '14.21.3',
      candidates: ['/nvm/v18.20.0/node', '/nvm/v22.12.0/node', '/nvm/v26.12.0/node'],
      probe: (p) => (p.includes('26') ? 26 : p.includes('22') ? 22 : 18),
    })
    assert.equal(discovered.source, 'discovered')
    assert.equal(discovered.path, '/nvm/v26.12.0/node')
    assert.equal(discovered.major, 26)

    // No Node >= 22 available must throw
    assert.throws(
      () =>
        resolveNodeBinary({
          currentExecPath: '/nvm/v14.21.3/node',
          currentVersion: '14.21.3',
          candidates: ['/nvm/v18.20.0/node'],
          probe: () => 18,
        }),
      /requires|Node >= 22/,
    )

    // Explicit legacy --node must throw
    assert.throws(
      () =>
        resolveNodeBinary({
          explicitNode: '/nvm/v14.21.3/node',
          probe: () => 14,
        }),
      /requires Node >= 22/,
    )
  })

  it('reads agent-default-model from Desktop cordis.patch.yml when present', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-acp-idea-home-'))
    try {
      const desktopDir = join(dir, 'profiles', 'desktop')
      mkdirSync(desktopDir, { recursive: true })
      writeFileSync(
        join(desktopDir, 'cordis.patch.yml'),
        '- id: agent-default-model\n  name: "@deepseek-ai/dsh-agent-default-model"\n  config:\n    provider: llmsec\n    model: Deepseek-v4.1-1017\n- id: other\n  config:\n    provider: ignored\n',
        'utf8',
      )
      assert.deepEqual(readDesktopDefaultModel(dir), {
        provider: 'llmsec',
        model: 'Deepseek-v4.1-1017',
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('parallel background MCP mount & standalone runtime fallback priority', () => {
  it('mounts multiple MCP servers in parallel and skips mounting when disposed', async () => {
    let active = 0
    let maxConcurrent = 0
    const fakeAgentCtx = {
      plugin: async () => {
        active += 1
        if (active > maxConcurrent) maxConcurrent = active
        await new Promise((r) => setTimeout(r, 40))
        active -= 1
      },
    }
    const fakeMcp = { Config: (c) => c }
    const mounted = await mountAcpMcpServers(
      fakeAgentCtx,
      [
        { name: 'srv_a', command: 'node', args: ['a.js'], env: [] },
        { name: 'srv_b', command: 'node', args: ['b.js'], env: [] },
        { name: 'srv_c', command: 'node', args: ['c.js'], env: [] },
      ],
      '/workspace',
      fakeMcp,
    )
    assert.deepEqual(mounted, ['srv_a', 'srv_b', 'srv_c'])
    assert.ok(maxConcurrent >= 2, `expected parallel MCP mounting, saw maxConcurrent=${maxConcurrent}`)

    const skipped = await mountAcpMcpServers(
      fakeAgentCtx,
      [{ name: 'srv_d', command: 'node', args: ['d.js'], env: [] }],
      '/workspace',
      fakeMcp,
      { isDisposed: () => true },
    )
    assert.deepEqual(skipped, [])
  })

  it('aborts waitForMcpReady promptly when prompt signal cancels', async () => {
    const fakeCtx = { get: () => undefined, logger: { warn: () => {} } }
    const fakeDeps = { mcpClient: { Config: (c) => c } }
    const fakeHandle = { agent: { session: { id: 's1' } }, dispose: async () => {} }
    const session = new IdeaAcpSession(fakeCtx, fakeDeps, '/workspace', fakeHandle, {}, async () => {})
    session.startMcpMount(
      { plugin: () => new Promise(() => {}) },
      [{ name: 'slow_mcp', command: 'node', args: ['slow.js'], env: [] }],
      {},
    )
    const ac = new AbortController()
    setTimeout(() => ac.abort(new Error('cancelled')), 30)
    await assert.rejects(() => session.waitForMcpReady(ac.signal), /cancelled/)
  })

  it('prefers Desktop bundled runtime over global CLI in auto fallback mode', () => {
    const desktop = { executable: '/desktop/dsh.exe', cliEntry: '/desktop/cli.js', dshPkgJson: '/desktop/package.json' }
    const cli = '/nvm/dsh/lib/bin.js'
    const cliPkg = '/nvm/dsh/package.json'

    const autoRes = selectStandaloneRuntime({
      runtime: 'auto',
      env: {},
      findDesktop: () => desktop,
      findCli: () => cli,
      findCliPkgJson: () => cliPkg,
    })
    assert.equal(autoRes.kind, 'desktop')
    assert.equal(autoRes.desktop, desktop)

    const preferCli = selectStandaloneRuntime({
      runtime: 'auto',
      env: { DSH_ACP_IDEA_PREFER_CLI: '1' },
      findDesktop: () => desktop,
      findCli: () => cli,
      findCliPkgJson: () => cliPkg,
    })
    assert.equal(preferCli.kind, 'cli')
    assert.equal(preferCli.dshBin, cli)

    const explicitCli = selectStandaloneRuntime({
      runtime: 'cli',
      env: {},
      findDesktop: () => desktop,
      findCli: () => cli,
      findCliPkgJson: () => cliPkg,
    })
    assert.equal(explicitCli.kind, 'cli')

    const noDesktopFallback = selectStandaloneRuntime({
      runtime: 'auto',
      env: {},
      findDesktop: () => undefined,
      findCli: () => cli,
      findCliPkgJson: () => cliPkg,
    })
    assert.equal(noDesktopFallback.kind, 'cli')
  })
})

describe('IDEA MCP three-shape detection & 3-tier DSH tool masking', () => {
  it('normalizes maskDshTools modes, volatile wrappers, and extraDenyTools safely', () => {
    assert.equal(normalizeMaskDshTools(undefined), 'off')
    assert.equal(normalizeMaskDshTools('invalid-mode'), 'off')
    assert.equal(normalizeMaskDshTools('file-io'), 'file-io')
    assert.equal(normalizeMaskDshTools({ get: () => ' FILE-AND-SEARCH ' }), 'file-and-search')

    assert.deepEqual(normalizeExtraDenyTools(['foo', 'run_code', 'foo', '  bar  ', '']), ['foo', 'bar'])
    assert.deepEqual(normalizeExtraDenyTools({ get: () => 'alpha, run_code, beta' }), ['alpha', 'beta'])

    assert.deepEqual(computeDshDenyList('off', ['pwsh']), [])
    assert.deepEqual(computeDshDenyList('file-io'), [...FILE_IO_DSH_TOOLS])
    assert.deepEqual(computeDshDenyList('file-and-search'), [...FILE_IO_DSH_TOOLS, ...SEARCH_DSH_TOOLS])
    assert.deepEqual(computeDshDenyList('file-io', ['glob', 'run_code']), [...FILE_IO_DSH_TOOLS, 'glob'])
  })

  it('classifies router-only, direct, hybrid, unavailable, and none IDEA MCP shapes accurately', () => {
    const makeCtx = (toolNames) => ({
      tools: {
        names: () => ({ known: new Set(toolNames), restrictable: new Set(['read', 'edit', 'write', 'apply_patch', 'glob', 'grep', 'pwsh']) }),
      },
    })

    // 1. No IDEA MCP server
    assert.equal(inspectIdeaMcpTools(makeCtx(['read', 'pwsh']), ['other_mcp']).mode, 'none')

    // 2. IDEA MCP server mounted fail-soft, but 0 tools exposed (disconnected)
    const unavailable = inspectIdeaMcpTools(makeCtx(['read', 'pwsh']), ['jetbrains_air_ide'])
    assert.equal(unavailable.mode, 'unavailable')
    assert.equal(buildIdeaMcpPromptHint(unavailable, { maskMode: 'file-io', deniedTools: [] }), undefined)

    // 3. Router-only (IDEA 2026.3 default ACP mode)
    const routerOnly = inspectIdeaMcpTools(
      makeCtx(['read', 'edit', 'pwsh', 'mcp__jetbrains_air_ide__execute_tool']),
      ['jetbrains_air_ide'],
    )
    assert.equal(routerOnly.mode, 'router-only')
    assert.equal(routerOnly.routerTool, 'mcp__jetbrains_air_ide__execute_tool')
    const routerPrompt = buildIdeaMcpPromptHint(routerOnly, {
      maskMode: 'file-io',
      deniedTools: ['read', 'edit', 'write', 'apply_patch'],
    })
    assert.ok(routerPrompt.includes('NO `help` or `list` subcommand'))
    assert.ok(routerPrompt.includes('read_file --file_path'))
    assert.ok(routerPrompt.includes('apply_patch --input'))
    assert.ok(routerPrompt.includes('create_new_file --pathInProject'))
    assert.ok(routerPrompt.includes('intentionally disabled'))

    // 4. Direct tools (Router-only disabled or IDEA 2025.2/2026.2)
    const direct = inspectIdeaMcpTools(
      makeCtx([
        'read',
        'pwsh',
        'mcp__jetbrains_air_ide__read_file',
        'mcp__jetbrains_air_ide__apply_patch',
        'mcp__jetbrains_air_ide__create_new_file',
      ]),
      ['jetbrains_air_ide'],
    )
    assert.equal(direct.mode, 'direct')
    assert.equal(direct.routerTool, undefined)
    assert.equal(direct.directTools.length, 3)
    const directPrompt = buildIdeaMcpPromptHint(direct, { maskMode: 'off', deniedTools: [] })
    assert.ok(directPrompt.includes('mcp__jetbrains_air_ide__read_file'))
    assert.ok(directPrompt.includes('structured JSON arguments'))
    assert.ok(!directPrompt.includes('Router entry'), 'direct mode must not inject execute_tool CLI syntax table')

    // 5. Hybrid (selected tools Enabled + remaining Router-only via execute_tool)
    const hybrid = inspectIdeaMcpTools(
      makeCtx([
        'read',
        'pwsh',
        'mcp__jetbrains_air_ide__read_file',
        'mcp__jetbrains_air_ide__apply_patch',
        'mcp__jetbrains_air_ide__execute_tool',
      ]),
      ['jetbrains_air_ide'],
    )
    assert.equal(hybrid.mode, 'hybrid')
    assert.equal(hybrid.routerTool, 'mcp__jetbrains_air_ide__execute_tool')
    assert.deepEqual(hybrid.directSubcommands, ['apply_patch', 'read_file'])
    const hybridPrompt = buildIdeaMcpPromptHint(hybrid, {
      maskMode: 'file-io',
      deniedTools: ['read', 'edit', 'write', 'apply_patch'],
    })
    assert.ok(hybridPrompt.includes('Directly exposed IDE MCP tools'))
    assert.ok(hybridPrompt.includes('mcp__jetbrains_air_ide__read_file'))
    assert.ok(hybridPrompt.includes('Router entry `mcp__jetbrains_air_ide__execute_tool'))
    assert.ok(!hybridPrompt.includes('- `read_file --file_path'), 'hybrid mode omits already-direct subcommands from router table')
    assert.ok(hybridPrompt.includes('create_new_file --pathInProject'), 'hybrid mode keeps remaining router-only subcommands')
  })

  it('fails open when IDEA MCP has 0 tools, masks on reconnect, and hot-updates when volatile config changes', () => {
    const knownTools = new Set(['read', 'edit', 'write', 'apply_patch', 'glob', 'grep', 'pwsh'])
    const activeRestrictions = []
    const activeSections = []
    let currentMode = 'file-io'
    const volatileMode = { get: () => currentMode }

    const fakeAgentCtx = {
      tools: {
        names: () => ({ known: new Set(knownTools), restrictable: new Set(knownTools) }),
        restrict: (filter) => {
          activeRestrictions.push(filter)
          return () => {
            const idx = activeRestrictions.indexOf(filter)
            if (idx !== -1) activeRestrictions.splice(idx, 1)
          }
        },
      },
      systemPrompt: {
        section: (sec) => {
          activeSections.push(sec)
          return () => {
            const idx = activeSections.indexOf(sec)
            if (idx !== -1) activeSections.splice(idx, 1)
          }
        },
      },
    }

    const state = {}
    // Step 1: IDEA MCP disconnected (0 tools) -> MUST fail-open (no restrict, no prompt)
    const res1 = reconcileIdeaSessionTools(fakeAgentCtx, undefined, {
      mountedServers: ['jetbrains_air_ide'],
      maskDshTools: volatileMode,
      state,
    })
    assert.deepEqual(res1.deniedTools, [])
    assert.equal(activeRestrictions.length, 0)
    assert.equal(activeSections.length, 0)

    // Step 2: IDEA MCP connects in background with execute_tool -> masks file-io & injects router-only prompt
    knownTools.add('mcp__jetbrains_air_ide__execute_tool')
    const res2 = reconcileIdeaSessionTools(fakeAgentCtx, undefined, {
      mountedServers: ['jetbrains_air_ide'],
      maskDshTools: volatileMode,
      state,
    })
    assert.deepEqual(res2.deniedTools, ['read', 'edit', 'write', 'apply_patch'])
    assert.equal(activeRestrictions.length, 1)
    assert.deepEqual(activeRestrictions[0].deny, ['read', 'edit', 'write', 'apply_patch'])
    assert.equal(activeSections.length, 1)
    assert.ok(activeSections[0].text.includes('execute_tool'))

    // Step 3: Live switch in Desktop Plugin Settings -> file-and-search
    currentMode = 'file-and-search'
    const res3 = reconcileIdeaSessionTools(fakeAgentCtx, undefined, {
      mountedServers: ['jetbrains_air_ide'],
      maskDshTools: volatileMode,
      state,
    })
    assert.deepEqual(res3.deniedTools, ['read', 'edit', 'write', 'apply_patch', 'glob', 'grep'])
    assert.equal(activeRestrictions.length, 1)
    assert.equal(activeSections.length, 1)

    // Step 4: Live switch back to off -> lifts restriction while keeping IDEA MCP hint
    currentMode = 'off'
    const res4 = reconcileIdeaSessionTools(fakeAgentCtx, undefined, {
      mountedServers: ['jetbrains_air_ide'],
      maskDshTools: volatileMode,
      state,
    })
    assert.deepEqual(res4.deniedTools, [])
    assert.equal(activeRestrictions.length, 0)
    assert.equal(activeSections.length, 1)
    assert.ok(!activeSections[0].text.includes('intentionally disabled'))

    // Step 5: Dispose cleans everything up
    disposeIdeaSessionTools(state)
    assert.equal(activeRestrictions.length, 0)
    assert.equal(activeSections.length, 0)
  })

  it('registers Desktop Plugin Manager plugins.bundle.config slot from lib/client.js', async () => {
    const { readFileSync } = await import('node:fs')
    const vm = await import('node:vm')
    const clientCode = readFileSync(resolve(import.meta.dirname, '..', '..', 'lib', 'client.js'), 'utf8')

    let loadedDef
    const sandbox = {
      window: {
        __ModuleLoader__: {
          load: (def) => {
            loadedDef = def
          },
        },
      },
    }
    vm.runInNewContext(clientCode, sandbox)
    assert.equal(loadedDef?.id, 'dsh-acp-idea')
    assert.equal(typeof loadedDef?.factory, 'function')

    const stateSlots = []
    let cursor = 0
    const mockReact = {
      createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
      useState: (init) => {
        const idx = cursor++
        if (!(idx in stateSlots)) stateSlots[idx] = typeof init === 'function' ? init() : init
        return [
          stateSlots[idx],
          (next) => {
            stateSlots[idx] = typeof next === 'function' ? next(stateSlots[idx]) : next
          },
        ]
      },
      useEffect: (fn) => {
        const cleanup = fn()
        if (typeof cleanup === 'function') cleanup()
      },
      useCallback: (fn) => fn,
    }
    const clientPlugin = loadedDef.factory((id) => {
      if (id === 'react') return mockReact
      throw new Error(`unexpected require: ${id}`)
    })
    assert.equal(clientPlugin.name, 'acp-idea-client')
    assert.deepEqual([...clientPlugin.inject], ['slots', 'locale'])

    const registeredSlots = []
    const registeredLocales = []
    const setCalls = []
    const mockForm = {
      getSnapshot: () => ({
        status: 'ready',
        writable: true,
        revision: 1,
        value: { maskDshTools: 'off', extraDenyTools: [], autoCreateWorkspace: false },
      }),
      subscribe: () => () => {},
      set: async (key, val) => {
        setCalls.push({ key, val })
        return true
      },
    }
    const mockCtx = {
      get: (service) => {
        if (service === 'locale') {
          return {
            register: (ns, dicts) => {
              registeredLocales.push({ ns, langs: Object.keys(dicts) })
              return () => {}
            },
            bind: () => (k) => k,
            getSnapshot: () => ({ language: 'zh' }),
            subscribe: () => () => {},
          }
        }
        if (service === 'configForms') {
          return {
            describe: () => ({ getSnapshot: () => ({ view: { namespaces: [{ ns: 'acp-idea' }] } }) }),
            get: (ns) => (ns === 'acp-idea' ? mockForm : null),
          }
        }
        return undefined
      },
      effect: (fn) => fn(),
      slots: {
        inject: (_slotName, cb) => cb(),
        register: (opts, Comp) => {
          registeredSlots.push({ opts, Comp })
          return () => {}
        },
      },
    }

    clientPlugin.apply(mockCtx)
    assert.equal(registeredLocales.length, 1)
    assert.equal(registeredLocales[0].ns, 'acp-idea')
    assert.deepEqual([...registeredLocales[0].langs], ['zh', 'en'])
    assert.equal(registeredSlots.length, 1)
    assert.equal(registeredSlots[0].opts.name, 'plugins.bundle.config')
    assert.equal(registeredSlots[0].opts.key, 'dsh-acp-idea')

    // Render pass 1 runs useEffect (syncs status='ready' from mockForm); pass 2 renders active radios
    cursor = 0
    registeredSlots[0].Comp()
    cursor = 0
    const tree = registeredSlots[0].Comp()
    const findButtonsByRole = (node, role, out = []) => {
      if (!node || typeof node !== 'object') return out
      if (node.type === 'button' && node.props?.role === role) out.push(node)
      for (const child of node.children ?? []) findButtonsByRole(child, role, out)
      return out
    }
    const radioButtons = findButtonsByRole(tree, 'radio')
    assert.equal(radioButtons.length, 3, 'should render 3 mode radio options (off / file-io / file-and-search)')
    assert.equal(radioButtons[1].props.disabled, false, 'radio button should be enabled when form is ready & writable')
    radioButtons[1].props.onClick()
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(setCalls.length, 1)
    assert.equal(setCalls[0].key, 'maskDshTools')
    assert.equal(setCalls[0].val, 'file-io')

    const switches = findButtonsByRole(tree, 'switch')
    assert.equal(switches.length, 1, 'should render autoCreateWorkspace switch')
    assert.equal(switches[0].props['aria-checked'], false)
    assert.equal(switches[0].props.disabled, false)
    switches[0].props.onClick()
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(setCalls.length, 2)
    assert.equal(setCalls[1].key, 'autoCreateWorkspace')
    assert.equal(setCalls[1].val, true)
  })
})
