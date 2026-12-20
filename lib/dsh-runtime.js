/**
 * Resolve host DSH runtime dependencies cleanly whether `dsh-acp-idea` is:
 * 1. Installed inside a DSH profile (`dsh plugin --profile acp add ...`),
 * 2. Mounted directly from a local workspace via `--patch`, or
 * 3. Imported from standalone unit / integration tests.
 *
 * Trying standard ESM/CJS resolution first and falling back to the active
 * `@deepseek-ai/dsh` installation avoids duplicating heavy packages or drifting
 * across `@agentclientprotocol/sdk` / `@deepseek-ai/*` versions.
 *
 * @module dsh-acp-idea/lib/dsh-runtime
 */

import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'

export const MIN_NODE_MAJOR = 22

/** @type {string | undefined} */
let cachedDshPkgJson

/**
 * Locate the nearest `@deepseek-ai/dsh/package.json` for fallback resolution.
 * @returns {string | undefined} absolute path to `@deepseek-ai/dsh/package.json`.
 */
export function findDshPackageJson() {
  if (cachedDshPkgJson !== undefined && existsSync(cachedDshPkgJson)) {
    return cachedDshPkgJson
  }

  const candidates = []

  if (process.env.DSH_PACKAGE_JSON) {
    candidates.push(process.env.DSH_PACKAGE_JSON)
  }
  if (process.env.DSH_PACKAGE_ROOT) {
    candidates.push(join(process.env.DSH_PACKAGE_ROOT, 'package.json'))
  }

  // When running inside `dsh` or Desktop ASAR (`dsh-desktop-host/lib/cli.js`),
  // `process.argv[1]` sits inside `@deepseek-ai/dsh` or `app.asar/dsh`.
  if (process.argv[1]) {
    let dir = dirname(resolve(process.argv[1]))
    for (let depth = 0; depth < 7; depth += 1) {
      candidates.push(join(dir, 'package.json'))
      candidates.push(join(dir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'))
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  }

  // Common Node / Scoop / npm global locations next to `process.execPath`.
  const execDir = dirname(process.execPath)
  candidates.push(
    join(execDir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'),
    join(execDir, '..', 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'),
  )

  if (process.env.APPDATA) {
    candidates.push(join(process.env.APPDATA, 'npm', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'))
  }

  for (const candidate of candidates) {
    if (!candidate || !existsSync(candidate)) continue
    // Verify it is `@deepseek-ai/dsh` or Desktop `app.asar/dsh` (hoisted node_modules).
    const dir = dirname(candidate)
    if (
      existsSync(join(dir, 'lib', 'bin.js')) ||
      existsSync(join(dir, 'node_modules', '@agentclientprotocol', 'sdk', 'package.json'))
    ) {
      cachedDshPkgJson = candidate
      return candidate
    }
  }

  return undefined
}

/**
 * Locate the bundled DeepSeek Harness Desktop runtime (Electron in `ELECTRON_RUN_AS_NODE=1` mode),
 * which ships `@deepseek-ai/dsh` (e.g. `0.3.0-rc.1`) inside `resources/app.asar`.
 * @returns {{ executable: string, cliEntry: string, dshPkgJson: string } | undefined}
 */
export function findDesktopDshRuntime() {
  const candidates = []
  if (process.env.DSH_DESKTOP_DIR) candidates.push(process.env.DSH_DESKTOP_DIR)
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    candidates.push(join(process.env.LOCALAPPDATA, 'Programs', 'DeepSeek Harness'))
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/DeepSeek Harness.app/Contents')
  }
  for (const dir of candidates) {
    const executable =
      process.platform === 'darwin'
        ? join(dir, 'MacOS', 'DeepSeek Harness')
        : join(dir, 'DeepSeek Harness.exe')
    const asar =
      process.platform === 'darwin'
        ? join(dir, 'Resources', 'app.asar')
        : join(dir, 'resources', 'app.asar')
    if (existsSync(executable) && existsSync(asar)) {
      return {
        executable,
        cliEntry: join(asar, 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js'),
        dshPkgJson: join(asar, 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'),
      }
    }
  }
  return undefined
}

/**
 * Locate the `@deepseek-ai/dsh` CLI entry script (`lib/bin.js`).
 * @returns {string | undefined} absolute path to `lib/bin.js`.
 */
export function findDshBinPath() {
  if (process.env.DSH_BIN && existsSync(process.env.DSH_BIN)) {
    return resolve(process.env.DSH_BIN)
  }
  const pkgJson = findDshPackageJson()
  if (!pkgJson) return undefined
  const binPath = join(dirname(pkgJson), 'lib', 'bin.js')
  return existsSync(binPath) ? binPath : undefined
}

/**
 * Import a host package (e.g. `@agentclientprotocol/sdk`, `@deepseek-ai/dsh-llm`),
 * preferring the active `@deepseek-ai/dsh` host dependency tree first so stray
 * profile/user `node_modules` copies cannot shadow the host DSH runtime, and
 * falling back to standard ESM resolution when running standalone.
 *
 * @param {string} specifier - package or subpath specifier.
 * @returns {Promise<any>} resolved module namespace.
 */
export async function importDshModule(specifier) {
  const dshPkgJson = findDshPackageJson()
  if (dshPkgJson) {
    try {
      const req = createRequire(dshPkgJson)
      const resolved = req.resolve(specifier)
      return await import(pathToFileURL(resolved).href)
    } catch {
      // Fall through to standard resolution when the host DSH tree does not ship `specifier`.
    }
  }
  return await import(specifier)
}

/** @type {Record<string, any> | undefined} */
let cachedDepsSync

/**
 * Synchronously resolve a host DSH package via `createRequire` (supported for
 * both CJS and ESM modules on Node 22.12+ / 24+ / 26+).
 *
 * Prefers the active host `@deepseek-ai/dsh` dependency tree first so incompatible
 * copies (e.g. `@agentclientprotocol/sdk` 0.x in a profile or ancestor `node_modules`)
 * cannot shadow the host DSH's own packages.
 * @param {string} specifier
 * @returns {any}
 */
export function requireDshModuleSync(specifier) {
  const dshPkgJson = findDshPackageJson()
  if (dshPkgJson) {
    try {
      const dshReq = createRequire(dshPkgJson)
      return dshReq(specifier)
    } catch {
      // Fall through to local resolution when the host DSH tree does not ship `specifier`.
    }
  }
  const localReq = createRequire(import.meta.url)
  return localReq(specifier)
}

/**
 * Synchronously load all shared runtime modules required by the ACP Idea bridge.
 * @returns {{
 *   acp: any,
 *   brand: any,
 *   llm: any,
 *   agent: any,
 *   attachment: any,
 *   mcpClient: any,
 *   schemastery: any,
 * }}
 */
export function loadDshDepsSync() {
  if (!cachedDepsSync) {
    cachedDepsSync = {
      acp: requireDshModuleSync('@agentclientprotocol/sdk'),
      brand: requireDshModuleSync('@deepseek-ai/dsh-brand'),
      llm: requireDshModuleSync('@deepseek-ai/dsh-llm'),
      agent: requireDshModuleSync('@deepseek-ai/dsh-agent'),
      attachment: requireDshModuleSync('@deepseek-ai/dsh-attachment'),
      mcpClient: requireDshModuleSync('@deepseek-ai/dsh-mcp-client'),
      schemastery: requireDshModuleSync('@deepseek-ai/schemastery'),
    }
  }
  return cachedDepsSync
}

/** @type {Promise<Record<string, any>> | undefined} */
let depsPromise

/**
 * Load all shared runtime modules required by the ACP Idea bridge once.
 * @returns {Promise<{
 *   acp: any,
 *   brand: any,
 *   llm: any,
 *   agent: any,
 *   attachment: any,
 *   mcpClient: any,
 *   schemastery: any,
 * }>}
 */
export function loadDshDeps() {
  if (!depsPromise) {
    depsPromise = (async () => {
      const [acp, brand, llm, agent, attachment, mcpClient, schemastery] = await Promise.all([
        importDshModule('@agentclientprotocol/sdk'),
        importDshModule('@deepseek-ai/dsh-brand'),
        importDshModule('@deepseek-ai/dsh-llm'),
        importDshModule('@deepseek-ai/dsh-agent'),
        importDshModule('@deepseek-ai/dsh-attachment'),
        importDshModule('@deepseek-ai/dsh-mcp-client'),
        importDshModule('@deepseek-ai/schemastery'),
      ])
      return { acp, brand, llm, agent, attachment, mcpClient, schemastery }
    })()
  }
  return depsPromise
}

/**
 * Parse a Node.js version string (e.g. `"v22.14.0"` or `"26.12.0"`) into its major version integer.
 * @param {unknown} raw
 * @returns {number | undefined}
 */
export function parseNodeMajor(raw) {
  if (typeof raw !== 'string') return undefined
  const match = raw.trim().match(/^v?(\d+)(?:\.\d+)?/)
  if (!match) return undefined
  const major = Number(match[1])
  return Number.isInteger(major) && major > 0 ? major : undefined
}

/**
 * Probe the major version of a Node.js executable safely.
 * @param {string} nodePath
 * @returns {number | undefined}
 */
export function probeNodeMajor(nodePath) {
  if (!nodePath || !existsSync(nodePath)) return undefined
  try {
    const res = spawnSync(nodePath, ['-p', 'process.versions.node'], {
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true,
    })
    if (res.status !== 0) return undefined
    return parseNodeMajor(res.stdout)
  } catch {
    return undefined
  }
}

/**
 * Collect candidate Node.js executables from common version-manager roots (NVM, Scoop, fnm, Volta) and PATH.
 * @param {{ env?: Record<string, string | undefined>, platform?: string, homeDir?: string }} [options]
 * @returns {string[]}
 */
export function collectNodeCandidates(options = {}) {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const home = options.homeDir ?? homedir()
  const exe = platform === 'win32' ? 'node.exe' : 'node'
  const candidates = []
  const seen = new Set()
  const add = (p) => {
    if (!p || typeof p !== 'string') return
    const key = platform === 'win32' ? p.toLowerCase() : p
    if (seen.has(key)) return
    seen.add(key)
    candidates.push(p)
  }

  // Versioned directories (newest major version first)
  const versionRoots = []
  if (env.NVM_HOME) versionRoots.push(env.NVM_HOME)
  if (platform === 'win32') {
    versionRoots.push(
      join(home, 'scoop', 'persist', 'nvm', 'nodejs'),
      join(home, 'AppData', 'Roaming', 'nvm'),
      join(home, 'AppData', 'Local', 'nvm'),
      join(home, '.fnm', 'node-versions'),
    )
  } else {
    versionRoots.push(join(home, '.nvm', 'versions', 'node'), join(home, '.fnm', 'node-versions'))
  }

  for (const root of versionRoots) {
    if (!existsSync(root)) continue
    let entries
    try {
      entries = readdirSync(root, { withFileTypes: true })
    } catch {
      continue
    }
    const dirs = entries
      .filter((d) => d.isDirectory() && /^v?\d+/.test(d.name))
      .sort((a, b) => (parseNodeMajor(b.name) ?? 0) - (parseNodeMajor(a.name) ?? 0))
    for (const dir of dirs) {
      if ((parseNodeMajor(dir.name) ?? 0) < MIN_NODE_MAJOR) continue
      const direct = join(root, dir.name, exe)
      const unixBin = join(root, dir.name, 'bin', exe)
      const fnmBin = join(root, dir.name, 'installation', exe)
      if (existsSync(direct)) add(direct)
      else if (existsSync(unixBin)) add(unixBin)
      else if (existsSync(fnmBin)) add(fnmBin)
    }
  }

  // PATH entries
  const pathVal = env.PATH ?? env.Path ?? ''
  for (const dir of pathVal.split(delimiter)) {
    const trimmed = dir.trim().replace(/^"|"$/g, '')
    if (!trimmed) continue
    const candidate = join(trimmed, exe)
    if (existsSync(candidate)) add(candidate)
  }

  return candidates
}

/**
 * Resolve a Node.js executable meeting `MIN_NODE_MAJOR` (>= 22) so `~/.jetbrains/acp.json`
 * is never written with an incompatible legacy runtime (e.g. an active NVM v14 shim).
 *
 * @param {{
 *   explicitNode?: string,
 *   currentExecPath?: string,
 *   currentVersion?: string,
 *   minMajor?: number,
 *   candidates?: string[],
 *   probe?: (nodePath: string) => number | undefined,
 * }} [options]
 * @returns {{ path: string, major: number, source: 'explicit' | 'current' | 'discovered' }}
 */
export function resolveNodeBinary(options = {}) {
  const minMajor = options.minMajor ?? MIN_NODE_MAJOR
  const probe = options.probe ?? probeNodeMajor

  if (options.explicitNode) {
    const resolved = resolve(options.explicitNode)
    const major = probe(resolved)
    if (major === undefined) {
      throw new Error(`--node "${resolved}" is not a runnable Node.js executable.`)
    }
    if (major < minMajor) {
      throw new Error(`--node "${resolved}" is Node v${major}, but dsh-acp-idea requires Node >= ${minMajor}.`)
    }
    return { path: resolved, major, source: 'explicit' }
  }

  const currentPath = options.currentExecPath ?? process.execPath
  const currentMajor = parseNodeMajor(options.currentVersion ?? process.versions.node)
  if (currentMajor !== undefined && currentMajor >= minMajor) {
    return { path: currentPath, major: currentMajor, source: 'current' }
  }

  const candidates = options.candidates ?? collectNodeCandidates()
  let best
  for (const candidate of candidates) {
    const major = probe(candidate)
    if (major !== undefined && major >= minMajor) {
      if (!best || major > best.major) {
        best = { path: candidate, major, source: 'discovered' }
      }
    }
  }
  if (best) return best

  throw new Error(
    `Current Node.js is v${currentMajor ?? 'unknown'} (${currentPath}), and no Node >= ${minMajor} binary was found in NVM/PATH. Install Node >= ${minMajor} or pass --node <path>.`,
  )
}

/**
 * Select the standalone subprocess runtime when Desktop loopback bridge is unavailable.
 *
 * In `auto` mode, prefers the bundled DeepSeek Harness Desktop runtime (which tracks
 * the latest Desktop DSH version, e.g. 0.3.0+) over a potentially stale global npm CLI
 * install (e.g. 0.2.x), unless `DSH_ACP_IDEA_PREFER_CLI=1` is set.
 *
 * @param {{
 *   runtime: string,
 *   env?: Record<string, string | undefined>,
 *   findDesktop?: () => { executable: string, cliEntry: string, dshPkgJson: string } | undefined,
 *   findCli?: () => string | undefined,
 *   findCliPkgJson?: () => string | undefined,
 * }} options
 * @returns {{ kind: 'desktop', desktop: { executable: string, cliEntry: string, dshPkgJson: string } } | { kind: 'cli', dshBin: string, dshPkgJson?: string } | undefined}
 */
export function selectStandaloneRuntime(options) {
  const runtime = options.runtime ?? 'auto'
  const env = options.env ?? process.env
  const findDesktop = options.findDesktop ?? findDesktopDshRuntime
  const findCli = options.findCli ?? findDshBinPath
  const findCliPkgJson = options.findCliPkgJson ?? findDshPackageJson

  if (runtime === 'desktop') {
    const desktop = findDesktop()
    return desktop ? { kind: 'desktop', desktop } : undefined
  }

  if (runtime === 'cli') {
    const dshBin = findCli()
    return dshBin ? { kind: 'cli', dshBin, dshPkgJson: findCliPkgJson() } : undefined
  }

  // `auto` fallback: prefer Desktop's newer bundled runtime unless CLI is explicitly preferred.
  if (env.DSH_ACP_IDEA_PREFER_CLI !== '1') {
    const desktop = findDesktop()
    if (desktop) return { kind: 'desktop', desktop }
  }

  const dshBin = findCli()
  if (dshBin) return { kind: 'cli', dshBin, dshPkgJson: findCliPkgJson() }

  const desktop = findDesktop()
  return desktop ? { kind: 'desktop', desktop } : undefined
}

export const DEFAULT_SHUTDOWN_GRACE_MS = 60_000
export const DEFAULT_UPDATE_WAIT_MS = 120_000

/**
 * Extract the semantic version from a DSH Desktop installer filename such as
 * `deepseek-harness-0.3.0-rc.3-win-x64.exe` -> `"0.3.0-rc.3"`.
 * @param {unknown} fileName
 * @returns {string | undefined}
 */
export function parseInstallerVersion(fileName) {
  if (typeof fileName !== 'string') return undefined
  const match = fileName.trim().match(/^deepseek-harness-(.+?)-(?:win|mac|darwin|linux)(?:[-.].+)?$/i)
  const version = match?.[1]?.trim()
  return version && version.length > 0 ? version : undefined
}

/**
 * Read the currently installed DSH Desktop version from `resources/runtime/primary-runtime/runtime.json`.
 * @param {string | undefined} desktopDir
 * @param {string} [platform]
 * @returns {string | undefined}
 */
export function readInstalledDesktopVersion(desktopDir, platform = process.platform) {
  if (!desktopDir) return undefined
  const resDir = platform === 'darwin' ? 'Resources' : 'resources'
  const runtimeJson = join(desktopDir, resDir, 'runtime', 'primary-runtime', 'runtime.json')
  if (!existsSync(runtimeJson)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(runtimeJson, 'utf8'))
    return typeof parsed?.desktopVersion === 'string' && parsed.desktopVersion.trim().length > 0
      ? parsed.desktopVersion.trim()
      : undefined
  } catch {
    return undefined
  }
}

/**
 * Detect whether a DSH Desktop installation or update is currently in progress or pending
 * on disk (Windows NSIS directory swap `DeepSeek Harness.old-*` or a downloaded pending
 * update whose version differs from the installed Desktop version).
 *
 * Uses fast, pure filesystem checks so it never spawns external shells or blocks startup.
 *
 * @param {{
 *   platform?: string,
 *   env?: Record<string, string | undefined>,
 *   desktopDir?: string,
 *   updaterDir?: string,
 * }} [options]
 * @returns {{
 *   updating: boolean,
 *   reason?: 'directory-swap' | 'pending-update',
 *   installedVersion?: string,
 *   pendingVersion?: string,
 *   detail?: string,
 * }}
 */
export function detectDesktopUpdateInProgress(options = {}) {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  if (platform !== 'win32') {
    return { updating: false }
  }

  const desktopDir =
    options.desktopDir ??
    env.DSH_DESKTOP_DIR ??
    (env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'Programs', 'DeepSeek Harness') : undefined)

  // 1. Active NSIS MoveFileExW directory swap (`Programs/DeepSeek Harness.old-{GUID}`)
  if (desktopDir) {
    const parentDir = dirname(desktopDir)
    const oldPrefix = `${basename(desktopDir).toLowerCase()}.old-`
    if (existsSync(parentDir)) {
      try {
        const entries = readdirSync(parentDir, { withFileTypes: true })
        const backup = entries.find((e) => e.name.toLowerCase().startsWith(oldPrefix))
        if (backup) {
          return {
            updating: true,
            reason: 'directory-swap',
            detail: backup.name,
          }
        }
      } catch {
        // ignore unreadable parent dir
      }
    }
  }

  // 2. Pending downloaded installer in electron-updater cache whose version != installed version
  const updaterDir =
    options.updaterDir ??
    env.DSH_DESKTOP_UPDATER_DIR ??
    (env.LOCALAPPDATA ? join(env.LOCALAPPDATA, '@deepseek-aidsh-desktop-updater') : undefined)

  if (updaterDir) {
    const pendingDir = join(updaterDir, 'pending')
    const infoPath = join(pendingDir, 'update-info.json')
    if (existsSync(infoPath)) {
      try {
        const info = JSON.parse(readFileSync(infoPath, 'utf8'))
        const fileName = typeof info?.fileName === 'string' ? info.fileName : undefined
        const pendingVersion = parseInstallerVersion(fileName)
        const installerExists = fileName ? existsSync(join(pendingDir, fileName)) : false
        if (pendingVersion && installerExists) {
          const installedVersion = readInstalledDesktopVersion(desktopDir, platform)
          if (!installedVersion || pendingVersion !== installedVersion) {
            return {
              updating: true,
              reason: 'pending-update',
              installedVersion,
              pendingVersion,
              detail: fileName,
            }
          }
        }
      } catch {
        // ignore corrupt update-info.json
      }
    }
  }

  return { updating: false }
}

/**
 * Decide whether the launcher may safely spawn a standalone runtime or must wait for
 * DSH Desktop's loopback bridge instead of locking `DeepSeek Harness.exe` on Windows.
 *
 * @param {{
 *   runtime: string,
 *   platform?: string,
 *   env?: Record<string, string | undefined>,
 *   selected: ReturnType<typeof selectStandaloneRuntime>,
 *   cliFallback?: ReturnType<typeof selectStandaloneRuntime>,
 *   updateStatus?: ReturnType<typeof detectDesktopUpdateInProgress>,
 *   shutdownInfo?: { closedAt: string, reason?: string } | undefined,
 *   nowMs?: number,
 *   shutdownGraceMs?: number,
 * }} options
 * @returns {{
 *   action: 'spawn' | 'wait-bridge',
 *   selected?: ReturnType<typeof selectStandaloneRuntime>,
 *   reason?: string,
 *   waitMs?: number,
 *   allowFallbackAfterWait?: boolean,
 * }}
 */
export function evaluateStandaloneFallbackPolicy(options) {
  const runtime = options.runtime ?? 'auto'
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const selected = options.selected
  const cliFallback = options.cliFallback
  const updateStatus = options.updateStatus ?? { updating: false }
  const shutdownInfo = options.shutdownInfo
  const nowMs = options.nowMs ?? Date.now()
  const shutdownGraceMs = options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS

  if (!selected) {
    return { action: 'wait-bridge', reason: 'no-runtime', waitMs: 0, allowFallbackAfterWait: false }
  }

  // Standalone npm CLI (`node.exe <dsh>`) never touches or locks `DeepSeek Harness.exe`.
  if (selected.kind !== 'desktop') {
    return { action: 'spawn', selected }
  }

  // Explicit `--runtime desktop` only defers if the Desktop directory is literally mid-rename.
  if (runtime === 'desktop') {
    if (updateStatus.updating && updateStatus.reason === 'directory-swap') {
      return {
        action: 'wait-bridge',
        reason: 'directory-swap',
        waitMs: DEFAULT_UPDATE_WAIT_MS,
        allowFallbackAfterWait: true,
      }
    }
    return { action: 'spawn', selected }
  }

  // `auto` mode protecting `DeepSeek Harness.exe`:
  // 1. Never spawn `DeepSeek Harness.exe` while a Desktop update is pending or running.
  if (updateStatus.updating) {
    if (cliFallback && cliFallback.kind === 'cli') {
      return { action: 'spawn', selected: cliFallback, reason: 'avoid-desktop-exe-during-update' }
    }
    return {
      action: 'wait-bridge',
      reason: updateStatus.reason ?? 'pending-update',
      waitMs: DEFAULT_UPDATE_WAIT_MS,
      allowFallbackAfterWait: false,
    }
  }

  // 2. If Desktop just shut down cleanly (restart or update handoff), give it a grace window
  //    to come back online before falling back.
  const closedAtMs = shutdownInfo?.closedAt ? Date.parse(shutdownInfo.closedAt) : Number.NaN
  const shutdownAgeMs = Number.isFinite(closedAtMs) ? Math.max(0, nowMs - closedAtMs) : Number.POSITIVE_INFINITY
  if (shutdownAgeMs < shutdownGraceMs) {
    return {
      action: 'wait-bridge',
      reason: 'recent-desktop-shutdown',
      waitMs: Math.max(2000, shutdownGraceMs - shutdownAgeMs),
      allowFallbackAfterWait: platform !== 'win32' || env.DSH_ACP_IDEA_ALLOW_DESKTOP_EXE_FALLBACK === '1',
    }
  }

  // 3. On Windows, if DSH Desktop bridge has been used on this machine (`shutdown.json` present),
  //    avoid spawning `DeepSeek Harness.exe` behind the user's back because it locks
  //    `Programs\DeepSeek Harness` and makes NSIS installers silently exit with code 2.
  if (platform === 'win32' && shutdownInfo && env.DSH_ACP_IDEA_ALLOW_DESKTOP_EXE_FALLBACK !== '1') {
    if (cliFallback && cliFallback.kind === 'cli') {
      return { action: 'spawn', selected: cliFallback, reason: 'win32-avoid-desktop-exe-lock' }
    }
    return {
      action: 'wait-bridge',
      reason: 'win32-desktop-closed',
      waitMs: 5000,
      allowFallbackAfterWait: false,
    }
  }

  return { action: 'spawn', selected }
}

/**
 * Read the user's configured default provider & model from `$DSH_HOME/profiles/desktop/cordis.patch.yml`
 * when present, so `setup-idea.mjs` inherits Desktop defaults for CLI fallback instead of hardcoding.
 *
 * @param {string} [dshHome]
 * @returns {{ provider?: string, model?: string } | undefined}
 */
export function readDesktopDefaultModel(dshHome) {
  const root = dshHome || process.env.DSH_HOME || join(homedir(), '.dsh')
  const patchPath = join(root, 'profiles', 'desktop', 'cordis.patch.yml')
  if (!existsSync(patchPath)) return undefined
  try {
    const text = readFileSync(patchPath, 'utf8')
    const blockMatch = text.match(/-\s+id:\s*agent-default-model\b[\s\S]*?(?=\n-\s+id:|\s*$)/)
    if (!blockMatch) return undefined
    const block = blockMatch[0]
    const providerMatch = block.match(/^\s+provider:\s*["']?([^"'\r\n#]+)["']?/m)
    const modelMatch = block.match(/^\s+model:\s*["']?([^"'\r\n#]+)["']?/m)
    const provider = providerMatch?.[1]?.trim()
    const model = modelMatch?.[1]?.trim()
    if (!provider && !model) return undefined
    return { ...(provider ? { provider } : {}), ...(model ? { model } : {}) }
  } catch {
    return undefined
  }
}
