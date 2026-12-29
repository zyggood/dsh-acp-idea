/**
 * `dsh-acp-idea` — JetBrains IntelliJ IDEA-native Agent Client Protocol (ACP)
 * bridge plugin for DeepSeek Harness (`dsh`).
 *
 * Dual-mode transport:
 * 1. **Stdio mode** (`dsh --profile acp`, `config.stream`, or `config.transport === 'stdio'`):
 *    Binds directly to process stdio (or an injected test stream).
 * 2. **Desktop / Web loopback bridge mode** (default when installed in DSH Desktop):
 *    Starts a loopback-only (`127.0.0.1`) token-authenticated NDJSON-RPC server and
 *    publishes `$DSH_HOME/acp-idea/endpoint.json`, allowing IntelliJ IDEA to connect
 *    directly into the live Desktop runtime (inheriting all Desktop providers, models,
 *    plugins, and sessions) with <50ms startup latency and zero impact on Desktop UI.
 *
 * @module dsh-acp-idea
 */

import { Readable, Writable } from 'node:stream'
import { attachAcpConnection } from './lib/connection.js'
import { startDesktopAcpBridge } from './lib/desktop-bridge.js'
import { loadDshDepsSync, requireDshModuleSync } from './lib/dsh-runtime.js'

/** Stable Cordis plugin name. */
export const name = 'acp-idea'

/** Core DSH services required by the interactive ACP bridge. */
export const inject = ['agents', 'llm', 'sessionPersistence', 'sessions']

function applySchemaLabels(node, en, zh) {
  if (typeof node?.i18n === 'function') return node.i18n({ en, zh })
  if (typeof node?.description === 'function') return node.description(en)
  return node
}

function createPluginConfigSchema() {
  try {
    const mod = requireDshModuleSync('@deepseek-ai/schemastery')
    const Schema = mod?.default ?? mod
    if (typeof Schema?.object !== 'function') return undefined

    const maskMode = applySchemaLabels(
      Schema.union([
        applySchemaLabels(Schema.const('off'), 'Off — keep all DSH built-in tools', '关闭 — 保留全部 DSH 内置工具'),
        applySchemaLabels(
          Schema.const('file-io'),
          'File I/O — mask DSH read / edit / write / apply_patch when IDEA MCP is active',
          '屏蔽文件读写 — 当 IDEA MCP 就绪时屏蔽 DSH 的 read / edit / write / apply_patch',
        ),
        applySchemaLabels(
          Schema.const('file-and-search'),
          'File & Search — mask DSH file I/O plus glob / grep when IDEA MCP is active',
          '屏蔽文件读写与搜索 — 当 IDEA MCP 就绪时屏蔽文件读写与 glob / grep',
        ),
      ]).default('off'),
      'Mask overlapping DSH built-in tools in IDEA sessions (automatically fail-open when IDEA MCP is unavailable)',
      '在 IDEA 会话中屏蔽与 IDEA MCP 功能重叠的 DSH 内置工具（IDEA MCP 未连接时自动回退保留）',
    )

    const extraDeny = applySchemaLabels(
      Schema.array(Schema.string()).default([]),
      'Extra DSH built-in tool names to mask when masking mode is enabled',
      '开启屏蔽模式时额外屏蔽的 DSH 内置工具名列表',
    )

    const defaultPermissionMode = applySchemaLabels(
      Schema.union([
        applySchemaLabels(
          Schema.const(''),
          'Inherit — use the DSH Desktop default permission mode',
          '继承 — 使用 DSH Desktop 的默认权限模式',
        ),
        applySchemaLabels(Schema.const('read-only'), 'Read-Only', '只读'),
        applySchemaLabels(
          Schema.const('workspace-write'),
          'Workspace Write — edit files in the workspace with approval prompts',
          '工作区内修改 — 在工作区内编辑文件并请求批准',
        ),
        applySchemaLabels(
          Schema.const('danger-full-access'),
          'Full Access — autonomous edits without approval prompts',
          '完全访问 — 无需批准即可自动编辑',
        ),
        applySchemaLabels(Schema.const('auto'), 'Auto Review', '自动审查'),
      ]).default(''),
      'Default permission mode for new IDEA sessions (empty inherits the DSH Desktop default mode)',
      '新建 IDEA 会话时使用的默认权限模式（留空表示继承 DSH Desktop 的默认权限模式）',
    )

    const autoCreateWorkspace = applySchemaLabels(
      Schema.boolean().default(false),
      'Automatically create a DSH Workspace for the IDEA project directory when none exists yet (otherwise sessions without a matching workspace appear under Ungrouped)',
      '当 IDEA 项目目录尚未对应 DSH 工作区时，自动根据项目目录创建工作区（关闭时未匹配工作区的会话会显示在「未分组」中）',
    )

    return Schema.object({
      maskDshTools: typeof maskMode.volatile === 'function' ? maskMode.volatile() : maskMode,
      extraDenyTools: typeof extraDeny.volatile === 'function' ? extraDeny.volatile() : extraDeny,
      defaultPermissionMode:
        typeof defaultPermissionMode.volatile === 'function'
          ? defaultPermissionMode.volatile()
          : defaultPermissionMode,
      autoCreateWorkspace:
        typeof autoCreateWorkspace.volatile === 'function'
          ? autoCreateWorkspace.volatile()
          : autoCreateWorkspace,
    })
  } catch {
    return undefined
  }
}

/** Live plugin configuration schema surfaced in DSH Desktop Plugin Settings. */
export const Config = createPluginConfigSchema()

/**
 * Mount the JetBrains IDEA-native ACP server on a Cordis context.
 * @param {any} ctx
 * @param {{
 *   provider?: string,
 *   model?: string,
 *   sessionListPageSize?: number,
 *   stream?: any,
 *   transport?: 'auto' | 'stdio' | 'desktop-bridge',
 *   host?: string,
 *   port?: number,
 *   endpointPath?: string,
 *   maskDshTools?: 'off' | 'file-io' | 'file-and-search',
 *   extraDenyTools?: string[],
 *   autoCreateWorkspace?: boolean,
 * }} [rawConfig]
 */
export function apply(ctx, rawConfig = {}) {
  const config = rawConfig ?? {}
  const deps = config.deps ?? loadDshDepsSync()
  const { ndJsonStream } = deps.acp

  // 1. Explicit test stream
  if (config.stream) {
    const handle = attachAcpConnection(ctx, deps, config, config.stream, {
      isDesktopBridge: config.transport === 'desktop-bridge',
    })
    ctx.effect(() => handle.quiesce, 'acp-idea.stream')
    return
  }

  // 2. Stdio transport (explicitly requested or running inside `dsh --profile acp`)
  const useStdio =
    config.transport === 'stdio' ||
    (config.transport !== 'desktop-bridge' && ctx.get?.('acpAppStartup') !== undefined)

  if (useStdio) {
    const stream = ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin))
    const handle = attachAcpConnection(ctx, deps, config, stream)
    ctx.effect(() => handle.quiesce, 'acp-idea.stdio')
    return
  }

  // 3. Desktop / Web profile: expose local loopback ACP bridge (127.0.0.1) without touching stdio.
  const bridgeRegistry = new Map()
  const activatingPromises = new Map()
  const bridge = startDesktopAcpBridge({
    host: config.host,
    port: config.port,
    endpointPath: config.endpointPath,
    logger: ctx.logger,
    ndJsonStream,
    onConnection: (stream, meta) =>
      attachAcpConnection(ctx, deps, config, stream, { ...meta, bridgeRegistry, activatingPromises, isDesktopBridge: true }),
  })
  ctx.effect(() => bridge.close, 'acp-idea.desktop-bridge')
}
