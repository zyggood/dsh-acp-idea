/**
 * Resolve host DSH runtime dependencies cleanly whether `dsh-acp-idea` is:
 * 1. Installed inside a DSH profile (`dsh plugin --profile acp add ...`),
 * 2. Mounted directly from a local workspace via `--patch`, or
 * 3. Imported from standalone unit / integration tests.
 *
 * @module dsh-acp-idea/lib/runtime-deps
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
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
