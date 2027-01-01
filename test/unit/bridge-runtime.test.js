/**
 * Unit tests for Desktop loopback ACP bridge, upgrade lock protection, presets overlay, and CLI wrapper.
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'
import {
  clearShutdownFile,
  readEndpointFile,
  readShutdownFile,
  startDesktopAcpBridge,
  writeShutdownFile,
} from '../../lib/desktop-bridge.js'
import {
  HOST_TOOL_IDS_FOR_PRESETS,
  buildPresetOverlayYaml,
  detectDesktopUpdateInProgress,
  evaluateStandaloneFallbackPolicy,
  findDshWebAppPresetPatches,
  parseInstallerVersion,
  resolveCoInstalledDshPackageJson,
  resolvePresetsEnvOptions,
  shouldApplyPresetOverlay,
  readInstalledDesktopVersion,
  requireDshModuleSync,
} from '../../lib/dsh-runtime.js'

describe('desktop loopback ACP bridge', () => {
  it('writes endpoint.json, rejects wrong token, and serves ACP JSON-RPC after valid auth', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-acp-bridge-test-'))
    const endpointPath = join(dir, 'endpoint.json')
    const acp = requireDshModuleSync('@agentclientprotocol/sdk')

    const bridge = startDesktopAcpBridge({
      endpointPath,
      ndJsonStream: acp.ndJsonStream,
      onConnection: (stream) => {
        const conn = acp
          .agent({ name: 'bridge-test' })
          .onRequest(acp.methods.agent.initialize, async () => ({
            protocolVersion: acp.PROTOCOL_VERSION,
            agentInfo: { name: 'bridge-test', version: '0.1.0' },
            agentCapabilities: { loadSession: true },
            authMethods: [],
          }))
          .connect(stream)
        return { closed: conn.closed, quiesce: async () => {} }
      },
    })

    try {
      const info = await bridge.ready
      const saved = readEndpointFile(endpointPath)
      assert.equal(saved.port, info.port)
      assert.equal(saved.token, info.token)

      // 1. Unauthorized token must be rejected
      const badAck = await new Promise((resolveAck) => {
        const sock = net.createConnection({ host: info.host, port: info.port })
        let data = ''
        sock.on('connect', () => {
          sock.write(`${JSON.stringify({ type: 'dsh-acp-idea-auth', token: 'wrong-token' })}\n`)
        })
        sock.on('data', (c) => {
          data += c.toString('utf8')
        })
        sock.on('close', () => resolveAck(data))
      })
      assert.ok(badAck.includes('unauthorized'))

      // 2. Valid token succeeds and forwards ACP initialize
      const initReply = await new Promise((resolveReply, rejectReply) => {
        const sock = net.createConnection({ host: info.host, port: info.port })
        let buf = ''
        let authed = false
        sock.on('connect', () => {
          sock.write(`${JSON.stringify({ type: 'dsh-acp-idea-auth', token: info.token })}\n`)
        })
        sock.on('data', (chunk) => {
          buf += chunk.toString('utf8')
          let nl
          while ((nl = buf.indexOf('\n')) !== -1) {
            const line = buf.slice(0, nl).trim()
            buf = buf.slice(nl + 1)
            if (!line) continue
            const msg = JSON.parse(line)
            if (!authed && msg.type === 'dsh-acp-idea-ready') {
              authed = true
              sock.write(
                `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } })}\n`,
              )
            } else if (authed && msg.id === 1) {
              sock.end()
              resolveReply(msg.result)
            }
          }
        })
        sock.on('error', rejectReply)
      })

      assert.equal(initReply.agentInfo.name, 'bridge-test')
      assert.equal(initReply.agentCapabilities.loadSession, true)
    } finally {
      await bridge.close()
      assert.equal(readEndpointFile(endpointPath), undefined, 'endpoint.json cleaned up on close')
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('seamlessly hands off initialize to a Desktop bridge that comes online during standalone fallback boot', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-acp-handoff-test-'))
    const endpointPath = join(dir, 'endpoint.json')
    const fakeDshBin = join(dir, 'slow-dsh.mjs')
    writeFileSync(
      fakeDshBin,
      [
        '// Simulates a slow standalone DSH boot that has not answered initialize yet.',
        'process.stdin.resume()',
        'const timer = setTimeout(() => process.exit(0), 10000)',
        'process.stdin.on("end", () => { clearTimeout(timer); process.exit(0) })',
      ].join('\n'),
      'utf8',
    )

    const { spawn } = await import('node:child_process')
    const acp = requireDshModuleSync('@agentclientprotocol/sdk')
    const launcherPath = resolve(import.meta.dirname, '..', '..', 'bin', 'dsh-acp-idea.mjs')
    const child = spawn(
      process.execPath,
      [launcherPath, '--runtime', 'auto', '--endpoint', endpointPath],
      {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          ...process.env,
          DSH_HOME: dir,
          DSH_BIN: fakeDshBin,
          DSH_ACP_IDEA_PREFER_CLI: '1',
          DSH_DESKTOP_DIR: join(dir, 'nonexistent-desktop'),
          DSH_ACP_IDEA_BRIDGE_WATCH_MS: '100',
        },
      },
    )

    let bridge
    let stderr = ''
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (c) => {
      stderr += c
    })

    try {
      const initReplyPromise = new Promise((resolveReply, rejectReply) => {
        let outBuf = ''
        const timer = setTimeout(() => rejectReply(new Error(`timed out waiting for initialize reply; stderr=${stderr}`)), 6000)
        child.stdout.setEncoding('utf8')
        child.stdout.on('data', (chunk) => {
          outBuf += chunk
          let nl
          while ((nl = outBuf.indexOf('\n')) !== -1) {
            const line = outBuf.slice(0, nl).trim()
            outBuf = outBuf.slice(nl + 1)
            if (!line) continue
            const msg = JSON.parse(line)
            if (msg.id === 1 && msg.result) {
              clearTimeout(timer)
              resolveReply(msg.result)
              return
            }
          }
        })
        child.once('exit', (code) => {
          clearTimeout(timer)
          rejectReply(new Error(`launcher exited prematurely with code ${code}; stderr=${stderr}`))
        })
      })

      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: acp.PROTOCOL_VERSION,
            clientCapabilities: {},
            clientInfo: { name: 'idea-handoff-test', version: '1.0.0' },
          },
        })}\n`,
      )

      await new Promise((r) => setTimeout(r, 200))
      bridge = startDesktopAcpBridge({
        endpointPath,
        ndJsonStream: acp.ndJsonStream,
        onConnection: (stream) => {
          const conn = acp
            .agent({ name: 'deepseek-harness-idea' })
            .onRequest(acp.methods.agent.initialize, async () => ({
              protocolVersion: acp.PROTOCOL_VERSION,
              agentInfo: {
                name: 'deepseek-harness-idea',
                title: 'DeepSeek Harness (IDEA · Bridge)',
                version: '0.1.15',
              },
              agentCapabilities: { loadSession: true },
              authMethods: [],
            }))
            .connect(stream)
          return { closed: conn.closed, quiesce: async () => {} }
        },
      })
      await bridge.ready

      const initResult = await initReplyPromise
      assert.equal(initResult.agentInfo.name, 'deepseek-harness-idea')
      assert.equal(initResult.agentInfo.title, 'DeepSeek Harness (IDEA · Bridge)')

      const exitCode = await new Promise((resolveExit) => {
        child.once('exit', (code) => resolveExit(code))
        child.stdin.end()
      })
      assert.equal(exitCode, 0)
    } finally {
      if (child.exitCode === null) child.kill()
      if (bridge) await bridge.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('Desktop upgrade lock protection (shutdown marker, update detection, fallback policy)', () => {
  it('writes shutdown.json and notifies sockets on bridge.close(), and clears shutdown.json on next start', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-acp-idea-shutdown-'))
    const endpointPath = join(dir, 'endpoint.json')
    const { ndJsonStream } = requireDshModuleSync('@agentclientprotocol/sdk')
    let bridge1
    let bridge2
    try {
      bridge1 = startDesktopAcpBridge({
        endpointPath,
        ndJsonStream,
        onConnection: () => ({ closed: new Promise(() => {}), quiesce: async () => {} }),
      })
      const info1 = await bridge1.ready
      assert.equal(readShutdownFile(endpointPath), undefined, 'no shutdown marker while bridge is running')

      const sock = net.createConnection({ host: info1.host, port: info1.port })
      const receivedLines = []
      const ready = Promise.withResolvers()
      const closed = Promise.withResolvers()
      let buf = ''
      sock.on('connect', () => {
        sock.write(`${JSON.stringify({ type: 'dsh-acp-idea-auth', token: info1.token })}\n`)
      })
      sock.on('data', (chunk) => {
        buf += chunk.toString('utf8')
        let nl
        while ((nl = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, nl).trim()
          buf = buf.slice(nl + 1)
          if (!line) continue
          receivedLines.push(line)
          if (line.includes('dsh-acp-idea-ready')) ready.resolve()
        }
      })
      sock.on('close', () => closed.resolve())

      await ready.promise
      await bridge1.close()
      await closed.promise

      const shutdownInfo = readShutdownFile(endpointPath)
      assert.ok(shutdownInfo?.closedAt, 'shutdown.json written on clean close')
      assert.equal(shutdownInfo.reason, 'desktop-shutdown')
      assert.ok(
        receivedLines.some((l) => l.includes('dsh-acp-idea-shutdown')),
        'active socket notified of clean Desktop shutdown',
      )

      // Starting a fresh Desktop bridge clears the stale shutdown marker.
      bridge2 = startDesktopAcpBridge({
        endpointPath,
        ndJsonStream,
        onConnection: () => ({ closed: new Promise(() => {}), quiesce: async () => {} }),
      })
      await bridge2.ready
      assert.equal(readShutdownFile(endpointPath), undefined, 'shutdown.json cleared when new bridge starts')
    } finally {
      await bridge1?.close?.()
      await bridge2?.close?.()
      clearShutdownFile(endpointPath)
      writeShutdownFile(endpointPath, { reason: 'cleanup-check' })
      clearShutdownFile(endpointPath)
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('detects Windows NSIS directory-swap and pending-update without false positives once installed', () => {
    assert.equal(parseInstallerVersion('deepseek-harness-0.3.0-rc.3-win-x64.exe'), '0.3.0-rc.3')
    assert.equal(parseInstallerVersion('deepseek-harness-0.3.1-win-arm64.exe'), '0.3.1')
    assert.equal(parseInstallerVersion('unrelated.exe'), undefined)

    const root = mkdtempSync(join(tmpdir(), 'dsh-acp-idea-upd-'))
    try {
      const programsDir = join(root, 'Programs')
      const desktopDir = join(programsDir, 'DeepSeek Harness')
      const runtimeDir = join(desktopDir, 'resources', 'runtime', 'primary-runtime')
      const updaterDir = join(root, '@deepseek-aidsh-desktop-updater')
      const pendingDir = join(updaterDir, 'pending')
      mkdirSync(runtimeDir, { recursive: true })
      mkdirSync(pendingDir, { recursive: true })

      writeFileSync(join(runtimeDir, 'runtime.json'), JSON.stringify({ desktopVersion: '0.3.0-rc.2' }), 'utf8')
      assert.equal(readInstalledDesktopVersion(desktopDir, 'win32'), '0.3.0-rc.2')

      // 1. No pending update yet -> updating: false
      assert.deepEqual(
        detectDesktopUpdateInProgress({ platform: 'win32', desktopDir, updaterDir }),
        { updating: false },
      )

      // 2. Pending installer for 0.3.0-rc.3 while 0.3.0-rc.2 is installed -> pending-update
      writeFileSync(
        join(pendingDir, 'update-info.json'),
        JSON.stringify({ fileName: 'deepseek-harness-0.3.0-rc.3-win-x64.exe' }),
        'utf8',
      )
      writeFileSync(join(pendingDir, 'deepseek-harness-0.3.0-rc.3-win-x64.exe'), 'stub', 'utf8')
      const pending = detectDesktopUpdateInProgress({ platform: 'win32', desktopDir, updaterDir })
      assert.equal(pending.updating, true)
      assert.equal(pending.reason, 'pending-update')
      assert.equal(pending.installedVersion, '0.3.0-rc.2')
      assert.equal(pending.pendingVersion, '0.3.0-rc.3')

      // 3. Once installed version catches up to 0.3.0-rc.3 -> no false positive even if pending/ remains
      writeFileSync(join(runtimeDir, 'runtime.json'), JSON.stringify({ desktopVersion: '0.3.0-rc.3' }), 'utf8')
      assert.deepEqual(
        detectDesktopUpdateInProgress({ platform: 'win32', desktopDir, updaterDir }),
        { updating: false },
      )

      // 4. Active NSIS MoveFileExW backup dir -> directory-swap
      const oldDir = join(programsDir, 'DeepSeek Harness.old-{874D895A-54C4-4FE8-9924-3B1D1FA2A644}')
      mkdirSync(oldDir, { recursive: true })
      const swap = detectDesktopUpdateInProgress({ platform: 'win32', desktopDir, updaterDir })
      assert.equal(swap.updating, true)
      assert.equal(swap.reason, 'directory-swap')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('refuses locking DeepSeek Harness.exe during updates or after Windows Desktop close, preferring CLI when available', () => {
    const desktopSelected = {
      kind: 'desktop',
      desktop: { executable: 'C:/Programs/DeepSeek Harness/DeepSeek Harness.exe', cliEntry: 'cli.js', dshPkgJson: 'pkg.json' },
    }
    const cliSelected = { kind: 'cli', dshBin: 'C:/npm/dsh/lib/bin.js', dshPkgJson: 'C:/npm/dsh/package.json' }
    const now = Date.parse('2026-12-17T02:00:00.000Z')

    // 1. Update in progress + no standalone CLI -> wait-bridge (never spawn DeepSeek Harness.exe)
    const duringUpdateNoCli = evaluateStandaloneFallbackPolicy({
      runtime: 'auto',
      platform: 'win32',
      env: {},
      selected: desktopSelected,
      cliFallback: undefined,
      updateStatus: { updating: true, reason: 'pending-update', pendingVersion: '0.3.0-rc.3' },
      nowMs: now,
    })
    assert.equal(duringUpdateNoCli.action, 'wait-bridge')
    assert.equal(duringUpdateNoCli.allowFallbackAfterWait, false)

    // 2. Update in progress + standalone npm CLI installed -> safely spawn CLI
    const duringUpdateWithCli = evaluateStandaloneFallbackPolicy({
      runtime: 'auto',
      platform: 'win32',
      env: {},
      selected: desktopSelected,
      cliFallback: cliSelected,
      updateStatus: { updating: true, reason: 'pending-update', pendingVersion: '0.3.0-rc.3' },
      nowMs: now,
    })
    assert.equal(duringUpdateWithCli.action, 'spawn')
    assert.equal(duringUpdateWithCli.selected, cliSelected)

    // 3. Recent Desktop shutdown (10s ago) -> wait-bridge for remaining grace window
    const recentShutdown = evaluateStandaloneFallbackPolicy({
      runtime: 'auto',
      platform: 'win32',
      env: {},
      selected: desktopSelected,
      shutdownInfo: { closedAt: '2026-12-17T01:59:50.000Z' },
      nowMs: now,
      shutdownGraceMs: 60_000,
    })
    assert.equal(recentShutdown.action, 'wait-bridge')
    assert.equal(recentShutdown.reason, 'recent-desktop-shutdown')
    assert.equal(recentShutdown.allowFallbackAfterWait, false)

    // 4. Older Desktop shutdown on win32 (5m ago) -> avoid locking DeepSeek Harness.exe unless opted in
    const olderWinShutdown = evaluateStandaloneFallbackPolicy({
      runtime: 'auto',
      platform: 'win32',
      env: {},
      selected: desktopSelected,
      shutdownInfo: { closedAt: '2026-12-17T01:55:00.000Z' },
      nowMs: now,
      shutdownGraceMs: 60_000,
    })
    assert.equal(olderWinShutdown.action, 'wait-bridge')
    assert.equal(olderWinShutdown.reason, 'win32-desktop-closed')
    assert.equal(olderWinShutdown.allowFallbackAfterWait, false)

    // 5. Explicit opt-in allows DeepSeek Harness.exe fallback when no update is running
    const optIn = evaluateStandaloneFallbackPolicy({
      runtime: 'auto',
      platform: 'win32',
      env: { DSH_ACP_IDEA_ALLOW_DESKTOP_EXE_FALLBACK: '1' },
      selected: desktopSelected,
      shutdownInfo: { closedAt: '2026-12-17T01:55:00.000Z' },
      nowMs: now,
      shutdownGraceMs: 60_000,
    })
    assert.equal(optIn.action, 'spawn')
    assert.equal(optIn.selected, desktopSelected)

    // 6. Standalone npm CLI always spawns immediately
    const directCli = evaluateStandaloneFallbackPolicy({
      runtime: 'cli',
      platform: 'win32',
      env: {},
      selected: cliSelected,
      updateStatus: { updating: true, reason: 'directory-swap' },
      nowMs: now,
    })
    assert.equal(directCli.action, 'spawn')
    assert.equal(directCli.selected, cliSelected)
  })
})

describe('standalone CLI presets overlay', () => {
  it('buildPresetOverlayYaml disables host tools, inserts cordis-host-runner, and enables agent-preset-registry', () => {
    const yaml = buildPresetOverlayYaml({ defaultPreset: 'ptc' })
    for (const id of HOST_TOOL_IDS_FOR_PRESETS) {
      assert.ok(yaml.includes(`- id: ${id}\n  disabled: true`), `expected host tool ${id} to be disabled`)
    }
    assert.ok(yaml.includes("- id: cordis-host-runner\n      name: '@deepseek-ai/dsh-cordis-host-runner'"))
    assert.ok(yaml.includes('- id: agent-preset-registry\n  disabled: false\n  config:\n    default: "ptc"'))
  })

  it('findDshWebAppPresetPatches reads ordered presets/*.patch.yml from @deepseek-ai/dsh-web-app manifest', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-acp-idea-presets-test-'))
    try {
      const dshDir = join(root, 'node_modules', '@deepseek-ai', 'dsh')
      const webAppDir = join(dshDir, 'node_modules', '@deepseek-ai', 'dsh-web-app')
      const presetsDir = join(webAppDir, 'presets')
      mkdirSync(presetsDir, { recursive: true })
      writeFileSync(join(dshDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh' }))
      writeFileSync(join(presetsDir, 'standard.patch.yml'), '[]\n')
      writeFileSync(join(presetsDir, 'minimal.patch.yml'), '[]\n')
      writeFileSync(
        join(webAppDir, 'package.json'),
        JSON.stringify({
          name: '@deepseek-ai/dsh-web-app',
          dsh: {
            bundle: {
              patch: [
                './cordis.patch.yml',
                './presets/standard.patch.yml',
                './presets/minimal.patch.yml',
                './presets/missing.patch.yml',
              ],
            },
          },
        }),
      )
      const found = findDshWebAppPresetPatches({ dshPkgJson: join(dshDir, 'package.json') })
      assert.deepEqual(found, [join(presetsDir, 'standard.patch.yml'), join(presetsDir, 'minimal.patch.yml')])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('findDshWebAppPresetPatches returns empty array when runtime has no dsh-web-app', () => {
    assert.deepEqual(findDshWebAppPresetPatches(undefined), [])
    assert.deepEqual(findDshWebAppPresetPatches({ dshPkgJson: join(tmpdir(), 'nonexistent-dsh', 'package.json') }), [])
  })

  it('findDshWebAppPresetPatches falls back to sorted directory scan when manifest omits dsh.bundle.patch', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-acp-idea-presets-scan-'))
    try {
      const dshDir = join(root, 'node_modules', '@deepseek-ai', 'dsh')
      const webAppDir = join(dshDir, 'node_modules', '@deepseek-ai', 'dsh-web-app')
      const presetsDir = join(webAppDir, 'presets')
      mkdirSync(presetsDir, { recursive: true })
      writeFileSync(join(dshDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh' }))
      writeFileSync(join(webAppDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-web-app' }))
      writeFileSync(join(presetsDir, 'ptc.patch.yml'), '[]\n')
      writeFileSync(join(presetsDir, 'chat.patch.yml'), '[]\n')
      writeFileSync(join(presetsDir, 'notes.txt'), 'ignore')

      const found = findDshWebAppPresetPatches({ dshPkgJson: join(dshDir, 'package.json') })
      assert.deepEqual(found, [join(presetsDir, 'chat.patch.yml'), join(presetsDir, 'ptc.patch.yml')])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('findDshWebAppPresetPatches reads manifest-ordered presets from a Desktop app.asar archive', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-acp-idea-presets-asar-'))
    try {
      const asarPath = join(root, 'app.asar')
      const pkgBuf = Buffer.from(
        JSON.stringify({
          name: '@deepseek-ai/dsh-web-app',
          dsh: {
            bundle: {
              patch: [
                './cordis.patch.yml',
                './presets/standard.patch.yml',
                './presets/minimal.patch.yml',
                './presets/missing.patch.yml',
              ],
            },
          },
        }),
        'utf8',
      )
      const stdBuf = Buffer.from('[]\n', 'utf8')
      const minBuf = Buffer.from('[]\n', 'utf8')
      const tree = {
        files: {
          dsh: {
            files: {
              node_modules: {
                files: {
                  '@deepseek-ai': {
                    files: {
                      dsh: {
                        files: {
                          'package.json': { size: 0, offset: '0' },
                        },
                      },
                      'dsh-web-app': {
                        files: {
                          'package.json': { size: pkgBuf.length, offset: '0' },
                          presets: {
                            files: {
                              'standard.patch.yml': { size: stdBuf.length, offset: String(pkgBuf.length) },
                              'minimal.patch.yml': {
                                size: minBuf.length,
                                offset: String(pkgBuf.length + stdBuf.length),
                              },
                            },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      }
      const jsonBuf = Buffer.from(JSON.stringify(tree), 'utf8')
      const paddedLen = Math.ceil(jsonBuf.length / 4) * 4
      const header = Buffer.alloc(16 + paddedLen)
      header.writeUInt32LE(4, 0)
      header.writeUInt32LE(8 + paddedLen, 4)
      header.writeUInt32LE(4 + paddedLen, 8)
      header.writeUInt32LE(jsonBuf.length, 12)
      jsonBuf.copy(header, 16)
      writeFileSync(asarPath, Buffer.concat([header, pkgBuf, stdBuf, minBuf]))

      const dshPkgJson = join(asarPath, 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'package.json')
      const found = findDshWebAppPresetPatches({ desktop: { dshPkgJson } })
      const expectedBase = join(
        asarPath,
        'dsh',
        'node_modules',
        '@deepseek-ai',
        'dsh-web-app',
        'presets',
      )
      assert.deepEqual(found, [join(expectedBase, 'standard.patch.yml'), join(expectedBase, 'minimal.patch.yml')])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('resolvePresetsEnvOptions keeps DSH_ACP_IDEA_DEFAULT_PRESET aligned with --default-preset', () => {
    assert.deepEqual(resolvePresetsEnvOptions({}), { presets: false, defaultPreset: 'standard' })
    assert.deepEqual(resolvePresetsEnvOptions({ DSH_ACP_IDEA_PRESETS: '1' }), {
      presets: true,
      defaultPreset: 'standard',
    })
    assert.deepEqual(resolvePresetsEnvOptions({ DSH_ACP_IDEA_DEFAULT_PRESET: 'ptc' }), {
      presets: true,
      defaultPreset: 'ptc',
    })
    assert.deepEqual(
      resolvePresetsEnvOptions({ DSH_ACP_IDEA_PRESETS: '0', DSH_ACP_IDEA_DEFAULT_PRESET: 'ptc' }),
      { presets: false, defaultPreset: 'ptc' },
    )
  })

  it('shouldApplyPresetOverlay skips web/desktop profiles and fails open when no presets exist', () => {
    assert.deepEqual(
      shouldApplyPresetOverlay({ profile: 'web', shippedPresets: ['/a.yml'] }),
      { apply: false, reason: 'profile-already-owns-presets' },
    )
    assert.deepEqual(
      shouldApplyPresetOverlay({ profile: 'desktop', shippedPresets: ['/a.yml'] }),
      { apply: false, reason: 'profile-already-owns-presets' },
    )
    assert.deepEqual(
      shouldApplyPresetOverlay({ profile: 'acp', shippedPresets: [], extraPatches: [] }),
      { apply: false, reason: 'no-presets-found' },
    )
    assert.deepEqual(
      shouldApplyPresetOverlay({ profile: 'acp', shippedPresets: ['/a.yml'], extraPatches: [] }),
      { apply: true },
    )
    assert.deepEqual(
      shouldApplyPresetOverlay({ profile: 'acp', shippedPresets: [], extraPatches: ['/custom.yml'] }),
      { apply: true },
    )
  })
})

describe('co-installed DSH resolution & npx CLI wrapper', () => {
  it('resolveCoInstalledDshPackageJson finds sibling @deepseek-ai/dsh and returns undefined when absent', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-acp-idea-coinstall-'))
    try {
      const pluginLib = join(root, 'node_modules', 'dsh-acp-idea', 'lib', 'dsh-runtime.js')
      mkdirSync(join(root, 'node_modules', 'dsh-acp-idea', 'lib'), { recursive: true })
      writeFileSync(pluginLib, '')

      assert.equal(resolveCoInstalledDshPackageJson(pathToFileURL(pluginLib)), undefined)

      const dshDir = join(root, 'node_modules', '@deepseek-ai', 'dsh')
      mkdirSync(join(dshDir, 'lib'), { recursive: true })
      const dshPkgJson = join(dshDir, 'package.json')
      writeFileSync(dshPkgJson, JSON.stringify({ name: '@deepseek-ai/dsh' }))
      writeFileSync(join(dshDir, 'lib', 'bin.js'), '')

      assert.equal(resolveCoInstalledDshPackageJson(pathToFileURL(pluginLib)), dshPkgJson)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('packages/cli/bin/cli.mjs --help delegates to launcher and advertises --presets / --no-presets', () => {
    const wrapperPath = resolve(import.meta.dirname, '..', '..', 'packages', 'cli', 'bin', 'cli.mjs')
    const res = spawnSync(process.execPath, [wrapperPath, '--help'], { encoding: 'utf8' })
    assert.equal(res.status, 0, `expected exit 0, got ${res.status}: ${res.stderr}`)
    assert.ok(res.stderr.includes('--presets'), 'expected --presets in help output')
    assert.ok(res.stderr.includes('--no-presets'), 'expected --no-presets in help output')
  })
})
