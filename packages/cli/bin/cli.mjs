#!/usr/bin/env node
/**
 * Self-contained `npx dsh-acp-idea-cli` launcher for ACP Registry & JetBrains IDEs.
 *
 * Keeps the main `dsh-acp-idea` plugin free of heavy runtime dependencies while
 * bundling `@deepseek-ai/dsh` alongside it so `npx dsh-acp-idea-cli` can perform
 * the ACP handshake cleanly on machines without a pre-installed DSH Desktop or CLI.
 */

import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const req = createRequire(import.meta.url)

// 1. Point the launcher at the co-installed `@deepseek-ai/dsh` when not overridden.
try {
  const dshPkgJson = req.resolve('@deepseek-ai/dsh/package.json')
  if (dshPkgJson && existsSync(dshPkgJson)) {
    process.env.DSH_PACKAGE_JSON ||= dshPkgJson
    const dshBin = join(dirname(dshPkgJson), 'lib', 'bin.js')
    if (existsSync(dshBin)) {
      process.env.DSH_BIN ||= dshBin
    }
  }
} catch {
  // Fall back to dsh-acp-idea's normal runtime discovery (Desktop/global CLI).
}

// 2. Enable Agent Presets by default for standalone `npx` runs unless explicitly configured
//    via `DSH_ACP_IDEA_PRESETS` or overridden on argv via `--no-presets`.
if (process.env.DSH_ACP_IDEA_PRESETS === undefined) {
  process.env.DSH_ACP_IDEA_PRESETS = '1'
}

// 3. Load `dsh-acp-idea/bin/dsh-acp-idea.mjs` in-process (zero extra hop / stdio overhead).
let launcherPath
try {
  launcherPath = req.resolve('dsh-acp-idea/bin/dsh-acp-idea.mjs')
} catch {
  const localFallback = resolve(dirname(fileURLToPath(import.meta.url)), '../../../bin/dsh-acp-idea.mjs')
  if (existsSync(localFallback)) {
    launcherPath = localFallback
  }
}

if (!launcherPath) {
  process.stderr.write(
    'dsh-acp-idea-cli: could not locate dsh-acp-idea/bin/dsh-acp-idea.mjs. Reinstall dsh-acp-idea-cli.\n',
  )
  process.exit(1)
}

await import(pathToFileURL(launcherPath).href)
