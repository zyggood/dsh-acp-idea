/**
 * Unit tests for ACP terminal auth, DeepSeek account OAuth, and AUTH_REQUIRED compliance.
 */

import assert from 'node:assert/strict'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, it } from 'node:test'
import {
  AGENT_AUTH_METHOD_ID,
  TERMINAL_AUTH_METHOD_ID,
  buildAuthMethods,
  checkAuthStatus,
  clientSupportsTerminalAuth,
  hasCredentialRefInFile,
  hasDeepSeekAccountRecordInFile,
  openBrowserUrl,
  resolvePreferredDeepSeekRoute,
  runInteractiveAuth,
  saveCredentialRefToFile,
  shouldHideUnconfiguredDeepSeekApi,
  signInWithDeepSeekAccount,
} from '../../lib/auth.js'
import { readEndpointFile } from '../../lib/desktop-bridge.js'
import { requireDshModuleSync } from '../../lib/dsh-runtime.js'

describe('ACP terminal auth & AUTH_REQUIRED compliance', () => {
  it('advertises agent auth when deepseekAccount is mounted and terminal auth only when client enables it', () => {
    assert.equal(clientSupportsTerminalAuth(undefined), false)
    assert.deepEqual(buildAuthMethods({}, { hasAccountService: false }), [])
    assert.deepEqual(buildAuthMethods({ clientCapabilities: { terminal: true } }, { hasAccountService: false }), [])

    const agentOnly = buildAuthMethods({}, { hasAccountService: true })
    assert.deepEqual(agentOnly, [
      {
        id: AGENT_AUTH_METHOD_ID,
        type: 'agent',
        name: 'Sign in with DeepSeek Account',
        description: 'Sign in via browser OAuth using your DeepSeek account',
      },
    ])

    const both = buildAuthMethods(
      { clientCapabilities: { auth: { terminal: true } } },
      { hasAccountService: true },
    )
    assert.equal(both.length, 2)
    assert.equal(both[0].id, AGENT_AUTH_METHOD_ID)
    assert.equal(both[0].type, 'agent')
    assert.deepEqual(both[1], {
      id: TERMINAL_AUTH_METHOD_ID,
      type: 'terminal',
      name: 'Configure DeepSeek API Key (Terminal)',
      description: 'Interactively save DEEPSEEK_API_KEY into $DSH_HOME/.credentials.yaml',
      args: ['--auth'],
    })

    const legacyMethods = buildAuthMethods(
      { clientCapabilities: { _meta: { 'terminal-auth': true } } },
      {
        hasAccountService: false,
        authCommand: '/usr/bin/node',
        authArgs: ['/path/to/dsh-acp-idea.mjs', '--auth', '--dsh-home', '/tmp/dsh'],
      },
    )
    assert.equal(legacyMethods.length, 1)
    assert.equal(legacyMethods[0].id, TERMINAL_AUTH_METHOD_ID)
    assert.equal(legacyMethods[0].type, undefined)
    assert.deepEqual(legacyMethods[0]._meta, {
      'terminal-auth': {
        command: '/usr/bin/node',
        args: ['/path/to/dsh-acp-idea.mjs', '--auth', '--dsh-home', '/tmp/dsh'],
        label: 'Configure DeepSeek API Key (Terminal)',
      },
    })
  })

  it('hasDeepSeekAccountRecordInFile detects persisted deepseek-account-platform/default and legacy account/deepseek grants', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-acp-idea-acct-rec-'))
    try {
      const credsPath = join(root, '.credentials.yaml')
      assert.equal(hasDeepSeekAccountRecordInFile({ credentialsPath: credsPath }), false)
      writeFileSync(
        credsPath,
        'version: 1\nrefs:\n  OTHER_KEY: "x"\nrecords:\n  account/deepseek:\n    kind: grant\n    payload:\n      token: "t"\n',
        'utf8',
      )
      assert.equal(hasDeepSeekAccountRecordInFile({ credentialsPath: credsPath }), true)
      writeFileSync(
        credsPath,
        'version: 1\nrecords:\n  deepseek-account-platform/default:\n    kind: grant\n    payload:\n      version: 1\n      token: "t"\n      issuer: https://platform.deepseek.com\n',
        'utf8',
      )
      assert.equal(hasDeepSeekAccountRecordInFile({ credentialsPath: credsPath }), true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('signInWithDeepSeekAccount spins up loopback callback, opens browser URL, and resolves on success', async () => {
    let requestHandler
    let providedWebServer
    let disposed = false
    let wakeState
    let stateQueue = []
    let capturedOrigin
    const openedUrls = []

    const pushState = (state) => {
      stateQueue.push({ type: 'snapshot', state })
      wakeState?.()
      wakeState = undefined
    }

    const mockAccount = {
      getState: async () => ({ status: 'signed-out', attempt: null }),
      startSignIn: async (_client, callbackOrigin) => {
        assert.notEqual(mockCtx.get('webServer'), undefined, 'webServer must be visible before startSignIn runs')
        capturedOrigin = callbackOrigin
        setTimeout(() => {
          pushState({
            status: 'signed-out',
            attempt: { id: 'attempt-1', phase: 'waiting-browser', authorizeUrl: 'https://platform.deepseek.com/dsh/authorize?test=1' },
          })
        }, 10)
        return { status: 'signed-out', attempt: { id: 'attempt-1', phase: 'initializing' } }
      },
      async *watchState(signal) {
        while (!signal.aborted) {
          if (stateQueue.length > 0) {
            yield stateQueue.shift()
            continue
          }
          await new Promise((res) => {
            wakeState = res
            signal.addEventListener('abort', res, { once: true })
          })
        }
      },
      cancelSignIn: async () => {},
    }

    const mockCtx = {
      get: (name) => {
        if (name === 'deepseekAccount') return mockAccount
        if (name === 'webServer') return providedWebServer
        return undefined
      },
      provide: (name, value) => {
        let active = true
        const timer = setTimeout(() => {
          if (active && name === 'webServer') providedWebServer = value
        }, 15)
        return () => {
          active = false
          clearTimeout(timer)
          if (name === 'webServer') {
            providedWebServer = undefined
            disposed = true
          }
        }
      },
      on: (event, handler) => {
        if (event === 'webserver/request') requestHandler = handler
        return () => {}
      },
      waterfall: async (_owner, event, req, res, fallback) => {
        if (event === 'webserver/request' && requestHandler) {
          return await requestHandler(req, res, fallback)
        }
        return fallback()
      },
    }

    // Register a mock webserver/request listener representing dsh-deepseek-account's callback handler
    mockCtx.on('webserver/request', async (req, res) => {
      if (req.url?.startsWith('/oauth/callback')) {
        res.writeHead(200).end('ok')
        pushState({ status: 'credential-stored', attempt: { id: 'attempt-1', phase: 'succeeded' } })
      } else {
        res.writeHead(404).end('not found')
      }
    })

    const signInPromise = signInWithDeepSeekAccount(mockCtx, {
      version: '0.1.12',
      openUrl: (url) => {
        openedUrls.push(url)
        // Simulate browser completing OAuth redirect back to our ephemeral loopback port
        fetch(`${capturedOrigin}/oauth/callback?code=abc&state=xyz`).catch(() => {})
        return true
      },
    })

    const result = await signInPromise
    assert.deepEqual(result, { signedIn: true })
    assert.deepEqual(openedUrls, ['https://platform.deepseek.com/dsh/authorize?test=1'])
    assert.equal(providedWebServer, undefined)
    assert.equal(disposed, true)
  })

  it('signInWithDeepSeekAccount re-authenticates even when already credential-stored and waits for succeeded', async () => {
    let requestHandler
    let providedWebServer
    let disposed = false
    let wakeState
    let stateQueue = []
    let capturedOrigin
    const openedUrls = []

    const pushState = (state) => {
      stateQueue.push({ type: 'snapshot', state })
      wakeState?.()
      wakeState = undefined
    }

    const mockAccount = {
      getState: async () => ({ status: 'credential-stored', attempt: null }),
      startSignIn: async (_client, callbackOrigin) => {
        assert.notEqual(mockCtx.get('webServer'), undefined, 'webServer must be visible before startSignIn runs')
        capturedOrigin = callbackOrigin
        setTimeout(() => {
          pushState({
            status: 'credential-stored',
            attempt: { id: 'attempt-reauth', phase: 'waiting-browser', authorizeUrl: 'https://platform.deepseek.com/dsh/authorize?reauth=1' },
          })
        }, 10)
        return { status: 'credential-stored', attempt: { id: 'attempt-reauth', phase: 'initializing' } }
      },
      async *watchState(signal) {
        while (!signal.aborted) {
          if (stateQueue.length > 0) {
            yield stateQueue.shift()
            continue
          }
          await new Promise((res) => {
            wakeState = res
            signal.addEventListener('abort', res, { once: true })
          })
        }
      },
      cancelSignIn: async () => {},
    }

    const mockCtx = {
      get: (name) => {
        if (name === 'deepseekAccount') return mockAccount
        if (name === 'webServer') return providedWebServer
        return undefined
      },
      provide: (name, value) => {
        if (name === 'webServer') providedWebServer = value
        return () => {
          if (name === 'webServer') {
            providedWebServer = undefined
            disposed = true
          }
        }
      },
      on: (event, handler) => {
        if (event === 'webserver/request') requestHandler = handler
        return () => {}
      },
      waterfall: async (_owner, event, req, res, fallback) => {
        if (event === 'webserver/request' && requestHandler) {
          return await requestHandler(req, res, fallback)
        }
        return fallback()
      },
    }

    mockCtx.on('webserver/request', async (req, res) => {
      if (req.url?.startsWith('/oauth/callback')) {
        res.writeHead(200).end('ok')
        pushState({ status: 'credential-stored', attempt: { id: 'attempt-reauth', phase: 'succeeded' } })
      } else {
        res.writeHead(404).end('not found')
      }
    })

    const result = await signInWithDeepSeekAccount(mockCtx, {
      version: '0.1.13',
      openUrl: (url) => {
        openedUrls.push(url)
        fetch(`${capturedOrigin}/oauth/callback?code=abc&state=xyz`).catch(() => {})
        return true
      },
    })

    assert.deepEqual(result, { signedIn: true })
    assert.deepEqual(openedUrls, ['https://platform.deepseek.com/dsh/authorize?reauth=1'])
    assert.equal(providedWebServer, undefined)
    assert.equal(disposed, true)
  })

  it('resolvePreferredDeepSeekRoute and shouldHideUnconfiguredDeepSeekApi prefer deepseek-account when API key is absent', async () => {
    const emptyHome = mkdtempSync(join(tmpdir(), 'dsh-acp-idea-route-'))
    try {
      const ctxAccountOnly = {
        get: (name) => {
          if (name === 'deepseekAccount') {
            return { getState: async () => ({ status: 'credential-stored', attempt: null }) }
          }
          if (name === 'deepseekAuth') {
            return { candidates: () => [{ kind: 'api-key', configured: async () => false }] }
          }
          return undefined
        },
        llm: {
          listProviders: () => [{ id: 'deepseek-official' }, { id: 'deepseek-account' }],
          listModels: async (id) =>
            id === 'deepseek-account' ? [{ id: 'deepseek-flash' }, { id: 'deepseek-v4-pro' }] : [{ id: 'deepseek-v4-flash' }],
        },
      }

      assert.equal(await shouldHideUnconfiguredDeepSeekApi(ctxAccountOnly, { env: {}, dshHome: emptyHome }), true)
      assert.deepEqual(
        await resolvePreferredDeepSeekRoute(
          ctxAccountOnly,
          { provider: 'deepseek-official', model: 'deepseek-v4-flash', reasoningEffort: 'high' },
          { env: {}, dshHome: emptyHome },
        ),
        { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'high' },
      )

      // When DEEPSEEK_API_KEY is configured, preserve deepseek-official and do not hide it
      assert.equal(
        await shouldHideUnconfiguredDeepSeekApi(ctxAccountOnly, { env: { DEEPSEEK_API_KEY: 'sk-test' }, dshHome: emptyHome }),
        false,
      )
      assert.deepEqual(
        await resolvePreferredDeepSeekRoute(
          ctxAccountOnly,
          { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
          { env: { DEEPSEEK_API_KEY: 'sk-test' }, dshHome: emptyHome },
        ),
        { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
      )
    } finally {
      rmSync(emptyHome, { recursive: true, force: true })
    }
  })

  it('openBrowserUrl rejects non-http(s) URLs', () => {
    assert.equal(openBrowserUrl('javascript:alert(1)'), false)
  })

  it('checkAuthStatus fails open without deepseekAuth or on custom providers, and flags missing DeepSeek creds', async () => {
    const emptyHome = mkdtempSync(join(tmpdir(), 'dsh-acp-idea-auth-empty-'))
    try {
      assert.deepEqual(
        await checkAuthStatus({ get: () => undefined }, { provider: 'deepseek-official' }, { env: {}, dshHome: emptyHome }),
        { authenticated: true },
      )

      const unconfiguredAuth = {
        routeKind: (p) => (p === 'deepseek-official' ? 'api-key' : undefined),
        candidates: () => [{ kind: 'api-key', configured: async () => false }],
      }
      const ctxUnconfigured = { get: (name) => (name === 'deepseekAuth' ? unconfiguredAuth : undefined) }

      assert.deepEqual(await checkAuthStatus(ctxUnconfigured, { provider: 'llmsec' }, { env: {}, dshHome: emptyHome }), {
        authenticated: true,
      })
      assert.deepEqual(
        await checkAuthStatus(
          ctxUnconfigured,
          { provider: 'deepseek-official' },
          { env: { DEEPSEEK_API_KEY: 'sk-test' }, dshHome: emptyHome },
        ),
        { authenticated: true },
      )
      const missing = await checkAuthStatus(ctxUnconfigured, { provider: 'deepseek-official' }, { env: {}, dshHome: emptyHome })
      assert.equal(missing.authenticated, false)
      assert.match(missing.reason ?? '', /DEEPSEEK_API_KEY/)

      assert.equal(hasCredentialRefInFile('DEEPSEEK_API_KEY', { dshHome: emptyHome }), false)
      saveCredentialRefToFile('DEEPSEEK_API_KEY', 'sk-disk-key-1234', { dshHome: emptyHome })
      assert.equal(hasCredentialRefInFile('DEEPSEEK_API_KEY', { dshHome: emptyHome }), true)
      assert.deepEqual(
        await checkAuthStatus(ctxUnconfigured, { provider: 'deepseek-official' }, { env: {}, dshHome: emptyHome }),
        { authenticated: true },
      )

      const ctxAccountStored = {
        get: (name) => {
          if (name === 'deepseekAuth') return unconfiguredAuth
          if (name === 'deepseekAccount') {
            return { getState: async () => ({ status: 'credential-stored', attempt: null }) }
          }
          return undefined
        },
      }
      assert.deepEqual(
        await checkAuthStatus(ctxAccountStored, { provider: 'deepseek-official' }, { env: {}, dshHome: emptyHome }),
        { authenticated: true },
      )

      const configuredAuth = {
        routeKind: () => 'account',
        candidates: () => [{ kind: 'account', configured: async () => true }],
      }
      assert.deepEqual(
        await checkAuthStatus(
          { get: (name) => (name === 'deepseekAuth' ? configuredAuth : undefined) },
          { provider: 'deepseek-account' },
          { env: {}, dshHome: emptyHome },
        ),
        { authenticated: true },
      )
    } finally {
      rmSync(emptyHome, { recursive: true, force: true })
    }
  })

  it('saveCredentialRefToFile writes version:1 credentials.yaml, preserves sibling keys/records, and validates input', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-acp-idea-auth-'))
    try {
      const credsPath = join(root, '.credentials.yaml')
      const created = saveCredentialRefToFile('DEEPSEEK_API_KEY', 'sk-1234567890abcdef', { credentialsPath: credsPath })
      assert.equal(created.filePath, credsPath)
      assert.ok(!created.masked.includes('1234567890'))
      assert.equal(
        readFileSync(credsPath, 'utf8'),
        'version: 1\nrefs:\n  DEEPSEEK_API_KEY: "sk-1234567890abcdef"\n',
      )

      writeFileSync(
        credsPath,
        'version: 1\nrefs:\n  OTHER_KEY: "keep-me"\n  DEEPSEEK_API_KEY: "old"\nrecords:\n  account/deepseek:\n    kind: grant\n    payload:\n      ok: true\n',
        'utf8',
      )
      saveCredentialRefToFile('DEEPSEEK_API_KEY', 'sk-new-secret-value-9999', { credentialsPath: credsPath })
      const updated = readFileSync(credsPath, 'utf8')
      assert.ok(updated.includes('  OTHER_KEY: "keep-me"'))
      assert.ok(updated.includes('  DEEPSEEK_API_KEY: "sk-new-secret-value-9999"'))
      assert.ok(updated.includes('records:\n  account/deepseek:'))

      assert.throws(() => saveCredentialRefToFile('DEEPSEEK_API_KEY', '   ', { credentialsPath: credsPath }))
      assert.throws(() => saveCredentialRefToFile('DEEPSEEK_API_KEY', 'sk-bad\nline', { credentialsPath: credsPath }))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('runInteractiveAuth saves piped API key with masked output and cancels on empty input', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-acp-idea-auth-cli-'))
    try {
      const credsPath = join(root, '.credentials.yaml')
      const secret = 'sk-super-secret-value-1234'

      const inputOk = new PassThrough()
      const outputOk = new PassThrough()
      let capturedOk = ''
      outputOk.on('data', (chunk) => {
        capturedOk += chunk.toString('utf8')
      })
      const codePromise = runInteractiveAuth({ credentialsPath: credsPath, input: inputOk, output: outputOk })
      inputOk.end(`${secret}\n`)
      const code = await codePromise
      assert.equal(code, 0)
      assert.ok(readFileSync(credsPath, 'utf8').includes(`DEEPSEEK_API_KEY: "${secret}"`))
      assert.ok(capturedOk.includes('Saved DEEPSEEK_API_KEY'))
      assert.ok(!capturedOk.includes('super-secret'))

      const inputEmpty = new PassThrough()
      const outputEmpty = new PassThrough()
      const cancelPromise = runInteractiveAuth({ credentialsPath: credsPath, input: inputEmpty, output: outputEmpty })
      inputEmpty.end('\n')
      assert.equal(await cancelPromise, 1)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('hides authMethods and skips AUTH_REQUIRED gating in desktop-bridge mode while preserving stdio auth', async () => {
    const { apply } = await import('../../index.js')
    const acpSdk = requireDshModuleSync('@agentclientprotocol/sdk')
    const makeTestDeps = (sdk) => ({
      acp: sdk,
      brand: { brandString: (v) => v },
      llm: { errorChain: (e) => (e instanceof Error ? e.message : String(e)) },
      agent: { installModelSelection: () => {} },
      attachment: { isImageAdmissionError: () => false },
      mcpClient: { Config: (c) => c },
    })
    const { TransformStream } = await import('node:stream/web')
    const { Readable, Writable } = await import('node:stream')
    const root = mkdtempSync(join(tmpdir(), 'dsh-acp-bridge-no-auth-'))
    const endpointPath = join(root, 'endpoint.json')
    const emptyHome = join(root, 'empty-dsh-home')
    mkdirSync(emptyHome, { recursive: true })
    const prevDshHome = process.env.DSH_HOME
    const prevApiKey = process.env.DEEPSEEK_API_KEY
    process.env.DSH_HOME = emptyHome
    delete process.env.DEEPSEEK_API_KEY

    const disposers = []
    const makeFakeCtx = () => {
      const eventHandlers = new Map()
      const cwd = resolve('/workspace/project')
      return {
        agents: {
          get: () => undefined,
          create: async ({ sessionId }) => {
            const fakeSession = {
              id: sessionId,
              seq: 0,
              header: { id: sessionId, cwd },
              snapshotEvents: () => [],
              requestHeader: () => undefined,
            }
            const fakeAgent = {
              id: sessionId,
              status: 'idle',
              session: fakeSession,
              ctx: {},
              model: {
                current: () => ({ provider: 'deepseek-official', model: 'deepseek-v4-flash' }),
                select: () => {},
              },
              whenIdle: async () => {},
              dispose: async () => {},
            }
            return { agent: fakeAgent, dispose: async () => {} }
          },
        },
        sessions: {
          get: () => undefined,
          flush: async () => {},
        },
        sessionPersistence: {
          stat: async () => undefined,
          list: async () => [],
        },
        llm: {
          listProviders: () => [{ id: 'deepseek-official', name: 'DeepSeek' }],
          listModels: async () => [{ id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash' }],
          resolveCallConfig: async () => ({
            config: { provider: 'deepseek-official', model: 'deepseek-v4-flash' },
            adapterDefaults: {},
          }),
          resolveModel: async () => ({ provider: 'deepseek-official', id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash' }),
          resolveModelInfo: async () => ({ provider: 'deepseek-official', id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash' }),
        },
        logger: { warn() {}, info() {} },
        get: (name) => {
          if (name === 'deepseekAccount') {
            return {
              startSignIn: async () => ({ status: 'signed-out', attempt: null }),
              getState: async () => ({ status: 'signed-out', attempt: null }),
            }
          }
          if (name === 'deepseekAuth') {
            return {
              routeKind: () => 'api-key',
              candidates: () => [{ kind: 'api-key', configured: async () => false }],
            }
          }
          return undefined
        },
        on: (event, fn) => {
          if (!eventHandlers.has(event)) eventHandlers.set(event, new Set())
          eventHandlers.get(event).add(fn)
          return () => eventHandlers.get(event)?.delete(fn)
        },
        effect: (fn) => {
          disposers.push(fn())
        },
      }
    }

    const clientCaps = { auth: { terminal: true }, _meta: { 'terminal-auth': true } }
    let bridgeSocket
    try {
      // 1. Desktop bridge mode: hides authMethods and allows session/new without AUTH_REQUIRED
      const bridgeCtx = makeFakeCtx()
      apply(bridgeCtx, { transport: 'desktop-bridge', endpointPath, deps: makeTestDeps(acpSdk) })
      const deadline = Date.now() + 2000
      let endpoint
      while (!endpoint && Date.now() < deadline) {
        endpoint = readEndpointFile(endpointPath)
        if (!endpoint) await new Promise((r) => setTimeout(r, 20))
      }
      assert.ok(endpoint, 'endpoint.json should be written by desktop bridge')

      bridgeSocket = await new Promise((resolveSock, rejectSock) => {
        const sock = net.createConnection({ host: endpoint.host, port: endpoint.port })
        sock.once('error', rejectSock)
        let buf = ''
        const onData = (chunk) => {
          buf += chunk.toString('utf8')
          const nl = buf.indexOf('\n')
          if (nl === -1) return
          sock.removeListener('data', onData)
          const ack = JSON.parse(buf.slice(0, nl))
          assert.equal(ack.type, 'dsh-acp-idea-ready')
          resolveSock(sock)
        }
        sock.on('data', onData)
        sock.on('connect', () => {
          sock.write(`${JSON.stringify({ type: 'dsh-acp-idea-auth', token: endpoint.token })}\n`)
        })
      })

      const bridgeClientStream = acpSdk.ndJsonStream(
        Writable.toWeb(bridgeSocket),
        Readable.toWeb(bridgeSocket),
      )
      const bridgeClient = acpSdk
        .client({ name: 'idea-bridge-auth-test' })
        .onNotification(acpSdk.methods.client.session.update, () => {})
        .connect(bridgeClientStream)

      const bridgeInit = await bridgeClient.agent.request(acpSdk.methods.agent.initialize, {
        protocolVersion: acpSdk.PROTOCOL_VERSION,
        clientCapabilities: clientCaps,
        clientInfo: { name: 'idea-test', version: '1.0.0' },
      })
      assert.equal(bridgeInit.agentInfo.name, 'deepseek-harness-idea')
      assert.equal(bridgeInit.agentInfo.title, 'DeepSeek Harness (IDEA · Bridge)')
      assert.deepEqual(bridgeInit.authMethods, [])

      const newSessionRes = await bridgeClient.agent.request(acpSdk.methods.agent.session.new, {
        cwd: resolve('/workspace/project'),
        mcpServers: [],
      })
      assert.ok(newSessionRes.sessionId)
      const bridgeRuntimeOpt = newSessionRes.configOptions.find((o) => o.id === 'runtime_mode')
      assert.ok(bridgeRuntimeOpt, 'desktop bridge should expose runtime_mode configOption')
      assert.equal(bridgeRuntimeOpt.currentValue, 'bridge')
      assert.equal(bridgeRuntimeOpt.options[0].name, 'Bridge')

      const setRuntimeRes = await bridgeClient.agent.request(acpSdk.methods.agent.session.setConfigOption, {
        sessionId: newSessionRes.sessionId,
        configId: 'runtime_mode',
        value: 'bridge',
      })
      assert.equal(
        setRuntimeRes.configOptions.find((o) => o.id === 'runtime_mode')?.currentValue,
        'bridge',
      )
      bridgeSocket.destroy()
      bridgeSocket = undefined

      // 2. Non-bridge mode (stream / stdio): still advertises deepseek-account and dsh-terminal-auth
      const c2s = new TransformStream()
      const s2c = new TransformStream()
      const serverStream = acpSdk.ndJsonStream(s2c.writable, c2s.readable)
      const clientStream = acpSdk.ndJsonStream(c2s.writable, s2c.readable)
      const stdioCtx = makeFakeCtx()
      apply(stdioCtx, { stream: serverStream, deps: makeTestDeps(acpSdk) })
      const stdioClient = acpSdk
        .client({ name: 'idea-stdio-auth-test' })
        .onNotification(acpSdk.methods.client.session.update, () => {})
        .connect(clientStream)

      const stdioInit = await stdioClient.agent.request(acpSdk.methods.agent.initialize, {
        protocolVersion: acpSdk.PROTOCOL_VERSION,
        clientCapabilities: clientCaps,
        clientInfo: { name: 'idea-test', version: '1.0.0' },
      })
      assert.equal(stdioInit.agentInfo.name, 'deepseek-harness-idea')
      assert.equal(stdioInit.agentInfo.title, 'DeepSeek Harness (IDEA · Standalone)')
      assert.deepEqual(
        stdioInit.authMethods.map((m) => m.id),
        [AGENT_AUTH_METHOD_ID, TERMINAL_AUTH_METHOD_ID],
      )
      await c2s.writable.close()

      // 3. Authenticated non-bridge mode exposes runtime_mode: 'standalone'
      const sc2s = new TransformStream()
      const ss2c = new TransformStream()
      const authedStdioCtx = makeFakeCtx()
      authedStdioCtx.get = (name) => {
        if (name === 'deepseekAccount') {
          return {
            startSignIn: async () => ({ status: 'credential-stored', attempt: null }),
            getState: async () => ({ status: 'credential-stored', attempt: null }),
          }
        }
        if (name === 'deepseekAuth') {
          return {
            routeKind: () => 'api-key',
            candidates: () => [{ kind: 'api-key', configured: async () => true }],
          }
        }
        return undefined
      }
      apply(authedStdioCtx, {
        stream: acpSdk.ndJsonStream(ss2c.writable, sc2s.readable),
        deps: makeTestDeps(acpSdk),
      })
      const authedStdioClient = acpSdk
        .client({ name: 'idea-stdio-runtime-mode-test' })
        .onNotification(acpSdk.methods.client.session.update, () => {})
        .connect(acpSdk.ndJsonStream(sc2s.writable, ss2c.readable))
      await authedStdioClient.agent.request(acpSdk.methods.agent.initialize, {
        protocolVersion: acpSdk.PROTOCOL_VERSION,
        clientCapabilities: clientCaps,
        clientInfo: { name: 'idea-test', version: '1.0.0' },
      })
      const stdioNewRes = await authedStdioClient.agent.request(acpSdk.methods.agent.session.new, {
        cwd: resolve('/workspace/project'),
        mcpServers: [],
      })
      const stdioRuntimeOpt = stdioNewRes.configOptions.find((o) => o.id === 'runtime_mode')
      assert.ok(stdioRuntimeOpt, 'standalone mode should expose runtime_mode configOption')
      assert.equal(stdioRuntimeOpt.currentValue, 'standalone')
      assert.equal(stdioRuntimeOpt.options[0].name, 'Standalone')
      await sc2s.writable.close()
    } finally {
      bridgeSocket?.destroy()
      await Promise.allSettled(disposers.map((d) => (typeof d === 'function' ? d() : d)))
      if (prevDshHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevDshHome
      if (prevApiKey === undefined) delete process.env.DEEPSEEK_API_KEY
      else process.env.DEEPSEEK_API_KEY = prevApiKey
      rmSync(root, { recursive: true, force: true })
    }
  })
})
