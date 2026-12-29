/**
 * Standalone CLI Agent Presets overlay generation and shipped preset discovery
 * (including reading manifest-ordered presets from Electron `app.asar` archives).
 *
 * @module dsh-acp-idea/lib/runtime-presets
 */

import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'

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
