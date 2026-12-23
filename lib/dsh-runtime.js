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
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'

export const MIN_NODE_MAJOR = 22

/** @type {string | undefined} */
let cachedDshPkgJson

/**
 * Resolve a co-installed `@deepseek-ai/dsh/package.json` from the module resolution
 * graph (e.g. when `dsh-acp-idea` is installed alongside `@deepseek-ai/dsh` inside
 * an `npx` cache or wrapper package such as `dsh-acp-idea-cli`).
 *
 * @param {string | URL} [fromUrl]
 * @returns {string | undefined}
 */
export function resolveCoInstalledDshPackageJson(fromUrl = import.meta.url) {
  try {
    const req = createRequire(fromUrl)
    const candidate = req.resolve('@deepseek-ai/dsh/package.json')
    if (!candidate || !existsSync(candidate)) return undefined
    const dir = dirname(candidate)
    if (
      existsSync(join(dir, 'lib', 'bin.js')) ||
      existsSync(join(dir, 'node_modules', '@agentclientprotocol', 'sdk', 'package.json'))
    ) {
      return candidate
    }
  } catch {
    // `@deepseek-ai/dsh` is not co-installed in this dependency tree.
  }
  return undefined
}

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

  // Co-installed `@deepseek-ai/dsh` (e.g. via `dsh-acp-idea-cli` / `npx` cache).
  const coInstalled = resolveCoInstalledDshPackageJson()
  if (coInstalled) {
    candidates.push(coInstalled)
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

/**
 * Host-plane tool rows disabled when enabling Agent Presets in standalone `acp` profile mode.
 * Mirrors `@deepseek-ai/dsh-web-app/cordis.patch.yml` so presets own their own tool surfaces.
 */
export const HOST_TOOL_IDS_FOR_PRESETS = Object.freeze([
  'tool-plugin-manager',
  'tool-bash',
  'tool-pwsh',
  'tool-jobs',
  'tool-fs',
  'tool-fs-search',
  'skill-filesystem',
  'tool-skill',
  'command-goal',
  'tool-goal',
  'plan-mode',
  'compaction-basic',
  'command-compact',
  'tool-result-pruner',
  'tool-subagent-control',
  'tool-subagent',
  'tool-subagent-fork',
  'workflow-ptc',
  'tool-workflow',
  'agent-instructions',
  'tool-todo',
  'tool-web',
])

/**
 * Build a Cordis YAML overlay that enables `agent-preset-registry` and moves
 * model-facing tools off the host plane so shipped/custom Agent Presets take over.
 *
 * @param {{ defaultPreset?: string }} [options]
 * @returns {string}
 */
export function buildPresetOverlayYaml({ defaultPreset = 'standard' } = {}) {
  const lines = [
    '# Auto-generated preset overlay by dsh-acp-idea launcher (--presets).',
    '# Mirrors @deepseek-ai/dsh-web-app/cordis.patch.yml host/preset tool split.',
    '',
  ]
  for (const id of HOST_TOOL_IDS_FOR_PRESETS) {
    lines.push(`- id: ${id}`, '  disabled: true', '')
  }
  lines.push(
    '- insert:',
    '    - id: cordis-host-runner',
    "      name: '@deepseek-ai/dsh-cordis-host-runner'",
    '',
    '- id: agent-preset-registry',
    '  disabled: false',
    '  config:',
    `    default: ${JSON.stringify(defaultPreset)}`,
    '',
  )
  return lines.join('\n')
}

function lookupAsarNode(root, segments) {
  let node = root
  for (const seg of segments) {
    if (!node || typeof node !== 'object' || !node.files || typeof node.files !== 'object') {
      return undefined
    }
    node = node.files[seg]
  }
  return node
}

function splitAsarPath(rawPath) {
  const parts = rawPath.split(/[\\/]+/)
  const asarIndex = parts.findIndex((seg) => /\.asar$/i.test(seg))
  if (asarIndex === -1) return undefined
  const prefixParts = parts.slice(0, asarIndex + 1)
  let asarFilePath = prefixParts.join(process.platform === 'win32' ? '\\' : '/')
  if (/^[a-zA-Z]:$/.test(asarFilePath)) return undefined
  if (rawPath.startsWith('/') && !asarFilePath.startsWith('/')) {
    asarFilePath = `/${asarFilePath}`
  }
  if (/^\\\\/.test(rawPath) && !/^\\\\/.test(asarFilePath)) {
    asarFilePath = `\\\\${asarFilePath}`
  }
  const internalSegments = parts.slice(asarIndex + 1).filter(Boolean)
  return { asarFilePath, internalSegments }
}

/**
 * Locate shipped Agent Preset patch files (`presets/*.patch.yml`) inside an Electron
 * `app.asar` archive without requiring Electron runtime fs patches.
 *
 * @param {string} dshPkgJson
 * @returns {string[]}
 */
function findAsarWebAppPresetPatches(dshPkgJson) {
  const split = splitAsarPath(dshPkgJson)
  if (!split) return []
  const { asarFilePath, internalSegments } = split
  if (!existsSync(asarFilePath)) return []

  let fd
  try {
    fd = openSync(asarFilePath, 'r')
    const hdr = Buffer.alloc(16)
    if (readSync(fd, hdr, 0, 16, 0) !== 16) return []
    const headerSize = hdr.readUInt32LE(4)
    const jsonLen = hdr.readUInt32LE(12)
    if (jsonLen <= 0 || jsonLen >= 64 * 1024 * 1024) return []
    const dataOffset = 8 + headerSize

    const jsonBuf = Buffer.alloc(jsonLen)
    if (readSync(fd, jsonBuf, 0, jsonLen, 16) !== jsonLen) return []
    const tree = JSON.parse(jsonBuf.toString('utf8'))

    let webAppNode
    let webAppSegments
    const dirSegments = internalSegments.slice(0, -1)
    for (let len = dirSegments.length; len >= 0; len -= 1) {
      const candidateSegments = [...dirSegments.slice(0, len), 'node_modules', '@deepseek-ai', 'dsh-web-app']
      const node = lookupAsarNode(tree, candidateSegments)
      if (node?.files) {
        webAppNode = node
        webAppSegments = candidateSegments
        break
      }
    }
    if (!webAppNode || !webAppSegments) return []

    const pkgEntry = webAppNode.files?.['package.json']
    if (pkgEntry && !pkgEntry.files) {
      try {
        let pkgText
        if (pkgEntry.unpacked) {
          const unpackedPkg = join(`${asarFilePath}.unpacked`, ...webAppSegments, 'package.json')
          if (existsSync(unpackedPkg)) pkgText = readFileSync(unpackedPkg, 'utf8')
        } else if (typeof pkgEntry.size === 'number' && pkgEntry.size > 0 && pkgEntry.offset !== undefined) {
          const pkgBuf = Buffer.alloc(pkgEntry.size)
          const bytesRead = readSync(fd, pkgBuf, 0, pkgEntry.size, dataOffset + Number(pkgEntry.offset))
          if (bytesRead === pkgEntry.size) {
            pkgText = pkgBuf.toString('utf8')
          }
        }
        if (pkgText) {
          const pkg = JSON.parse(pkgText)
          const declared = pkg?.dsh?.bundle?.patch
          if (Array.isArray(declared)) {
            const fromManifest = []
            for (const entry of declared) {
              if (typeof entry !== 'string' || !/^\.?\/?presets\/.+\.patch\.yml$/i.test(entry)) continue
              const relSegs = entry.replace(/^\.?\//, '').split(/[\\/]+/).filter(Boolean)
              const target = lookupAsarNode(webAppNode, relSegs)
              if (target && !target.files) {
                fromManifest.push(join(asarFilePath, ...webAppSegments, ...relSegs))
              }
            }
            if (fromManifest.length > 0) return fromManifest
          }
        }
      } catch {
        // Fall through to ASAR directory scan.
      }
    }

    const presetFiles = webAppNode.files?.presets?.files
    if (!presetFiles || typeof presetFiles !== 'object') return []
    return Object.keys(presetFiles)
      .filter((name) => name.endsWith('.patch.yml') && !presetFiles[name]?.files)
      .sort()
      .map((name) => join(asarFilePath, ...webAppSegments, 'presets', name))
  } catch {
    return []
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // ignore close error
      }
    }
  }
}

/**
 * Locate shipped Agent Preset patch files (`presets/*.patch.yml`) inside the active
 * `@deepseek-ai/dsh-web-app` package belonging to a standalone DSH runtime.
 *
 * @param {{ dshPkgJson?: string, desktop?: { dshPkgJson?: string } } | string | undefined} selectedOrPkgJson
 * @returns {string[]} ordered absolute paths to existing `presets/*.patch.yml` files
 */
export function findDshWebAppPresetPatches(selectedOrPkgJson) {
  const dshPkgJson =
    typeof selectedOrPkgJson === 'string'
      ? selectedOrPkgJson
      : selectedOrPkgJson?.dshPkgJson || selectedOrPkgJson?.desktop?.dshPkgJson
  if (!dshPkgJson) return []

  if (/\.asar(?:[\\/]|$)/i.test(dshPkgJson)) {
    return findAsarWebAppPresetPatches(dshPkgJson)
  }

  let webAppPkgJson
  try {
    const req = createRequire(dshPkgJson)
    webAppPkgJson = req.resolve('@deepseek-ai/dsh-web-app/package.json')
  } catch {
    const fallback = join(dirname(dshPkgJson), 'node_modules', '@deepseek-ai', 'dsh-web-app', 'package.json')
    if (existsSync(fallback)) webAppPkgJson = fallback
  }
  if (!webAppPkgJson || !existsSync(webAppPkgJson)) return []

  const webAppDir = dirname(webAppPkgJson)
  try {
    const pkg = JSON.parse(readFileSync(webAppPkgJson, 'utf8'))
    const declared = pkg?.dsh?.bundle?.patch
    if (Array.isArray(declared)) {
      const fromManifest = declared
        .filter((entry) => typeof entry === 'string' && /^\.?\/?presets\/.+\.patch\.yml$/i.test(entry))
        .map((entry) => resolve(webAppDir, entry))
        .filter((filePath) => existsSync(filePath))
      if (fromManifest.length > 0) return fromManifest
    }
  } catch {
    // Fall through to directory scan.
  }

  const presetsDir = join(webAppDir, 'presets')
  if (!existsSync(presetsDir)) return []
  try {
    return readdirSync(presetsDir)
      .filter((name) => name.endsWith('.patch.yml'))
      .sort()
      .map((name) => join(presetsDir, name))
  } catch {
    return []
  }
}

/**
 * Resolve Agent Presets enablement and default preset id from environment variables,
 * keeping `DSH_ACP_IDEA_DEFAULT_PRESET` aligned with `--default-preset`.
 *
 * @param {Record<string, string | undefined>} [env]
 * @returns {{ presets: boolean, defaultPreset: string }}
 */
export function resolvePresetsEnvOptions(env = process.env) {
  const presetsRaw = (env.DSH_ACP_IDEA_PRESETS || '').trim()
  const defaultPresetRaw = (env.DSH_ACP_IDEA_DEFAULT_PRESET || '').trim()
  const explicitlyDisabled = /^(0|false|no|off)$/i.test(presetsRaw)
  const presets = /^(1|true|yes|on)$/i.test(presetsRaw) || (Boolean(defaultPresetRaw) && !explicitlyDisabled)
  return {
    presets,
    defaultPreset: defaultPresetRaw || 'standard',
  }
}

/**
 * Decide whether the launcher should apply the standalone host/preset tool split overlay.
 *
 * @param {{ profile?: string, shippedPresets?: string[], extraPatches?: string[] }} [options]
 * @returns {{ apply: boolean, reason?: 'profile-already-owns-presets' | 'no-presets-found' }}
 */
export function shouldApplyPresetOverlay({ profile, shippedPresets = [], extraPatches = [] } = {}) {
  if (profile === 'web' || profile === 'desktop') {
    return { apply: false, reason: 'profile-already-owns-presets' }
  }
  if (shippedPresets.length === 0 && extraPatches.length === 0) {
    return { apply: false, reason: 'no-presets-found' }
  }
  return { apply: true }
}
