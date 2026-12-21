# `dsh-acp-idea`

English | [中文](README.zh-CN.md)

A **DeepSeek Harness (`dsh`)** Agent Client Protocol (ACP v1) plugin built specifically for a native **JetBrains IntelliJ IDEA** experience.

While `@deepseek-ai/dsh-acp` is intentionally automation-only, `dsh-acp-idea` exposes the full interactive ACP v1 surface and supports **bridging directly into a live DSH Desktop instance** (with automatic fallback to standalone `dsh --profile acp`):

- **Live Desktop Loopback Bridge (< 50ms handshake) & Upgrade-Safe Fallback**: Non-invasively serves loopback (`127.0.0.1`) token-authenticated ACP inside DSH Desktop without touching Desktop's system prompt or stdio — letting IDEA inherit all Desktop providers, models, plugins, presets, and sessions. Detects Desktop shutdown/NSIS updates (`shutdown.json`, pending installer version, `DeepSeek Harness.old-*`) and buffers `stdin` while waiting for Desktop to return instead of locking `DeepSeek Harness.exe` during Windows upgrades (set `DSH_ACP_IDEA_ALLOW_DESKTOP_EXE_FALLBACK=1` or `--runtime desktop` to explicitly allow headless `.exe` fallback).
- **Token-by-token streaming** (`agent/assistant-stream` -> `agent_thought_chunk` / `agent_message_chunk`, deduplicated against committed `assistant/message`)
- **Native IDEA Diffs & Locations** (bridges DSH `ToolDefinition.presentCall` / `presentResult` into ACP `kind`, `title`, absolute `locations`, and `{ type: "diff", path, oldText, newText }`)
- **Embedded Context (`embeddedContext: true`)** for IDEA editor selections, open buffers (`resource`), `resource_link`, and raster images
- **Inline local images in answers**: Markdown image links that point at local files (`![shot](<C:\tmp\a.png>)`) are projected onto `file:` URLs for the live stream and `session/load` replay, because IDEA's Swing renderer cannot load a bare Windows path — DSH Desktop keeps its own projection
- **Clean Session Lifecycle & Workspace Grouping**: suppresses blank speculative sessions from disk & `session/list`, handles active `session/load` tab reuse/handoffs cleanly, replays full history, and auto-attaches real sessions to matching Desktop Workspaces
- **DSH Agent Presets**: mounts configured/default presets and allows switching via `agent_preset` configOption or `/preset` before the first turn (automatically hidden/locked once a turn starts)
- **Agent Teams (`agent_team` & `/team`)**: exposes DSH `ctx.agentTeams` as an ACP `configOptions` toggle (`Off` / `On`) and `/team [on|off]` slash command with live `team/mode` sync across Desktop and IDEA
- **Modes (`session/set_mode` + `current_mode_update`)** backed by DSH `permissionPresets` + `planMode`
- **Model & Reasoning Effort (`configOptions`)** over DSH `ctx.llm` (dual-compatible with DSH `0.2.x` and `0.3.0-rc.1+`)
- **Live Plan (`todo/write` -> ACP `plan`)** & **Slash Commands (`available_commands_update` + direct execution)**
- **Interactive Permissions, User Questions & Plan Review**: Prepends `approval/request` (`allow_once`, `allow_always`, `reject_once`, `reject_always`) and `user-questions/request` (`exit_plan_mode` plan review + single-question and sequential multi-question single-select `ask_user_question`) ahead of Desktop UI for IDEA-owned turns while passing Desktop turns through via `next()`. *Note: because ACP's `session/request_permission` only supports single-option selection, `multiSelect: true` questions fall back to DSH Desktop UI via `next()`.*
- **IDEA Built-in MCP (`jetbrains_air_ide`) Resilience**: forwards IDEA-injected `AIR_*`/`IJ_*` env & `PATH` through the bridge and mounts MCP servers fail-soft

## Quick Setup for IntelliJ IDEA

### 1. Install `dsh-acp-idea` (choose one)

#### Option A: Install into DeepSeek Harness Desktop (recommended)

Install `dsh-acp-idea` (or `github:zyggood/dsh-acp-idea`) from **DSH Desktop -> Plugins** in the Desktop UI.

> Note: DSH CLI (`dsh plugin`) intentionally forbids `--profile desktop` because the `desktop` profile is managed exclusively by the Electron Desktop app.

#### Option B: Install into another profile (`web` / `acp`) via CLI

Both `web` and `acp` are built-in DSH profile templates and are automatically initialized on first use (no manual creation needed):

```bash
# Install into the `web` profile (serves the loopback bridge when running `dsh web`)
dsh plugin --profile web add dsh-acp-idea

# Or install into the `acp` profile (standalone CLI stdio mode)
dsh plugin --profile acp add dsh-acp-idea
# GitHub fallback:
dsh plugin --profile acp add github:zyggood/dsh-acp-idea
```

> Or install the launcher globally for standalone CLI mode: `npm install -g dsh-acp-idea && dsh-acp-idea-setup --runtime cli`.

### 2. Configure `~/.jetbrains/acp.json` (backs up any existing file automatically)

```bash
# Desktop install: preview generated ~/.jetbrains/acp.json
node ~/.dsh/profiles/desktop/node_modules/dsh-acp-idea/bin/setup-idea.mjs --dry-run

# Apply (default --runtime auto connects to running Desktop or falls back to CLI)
node ~/.dsh/profiles/desktop/node_modules/dsh-acp-idea/bin/setup-idea.mjs

# If installed in another profile (e.g. `web` or `acp`), replace `desktop` in the path:
node ~/.dsh/profiles/acp/node_modules/dsh-acp-idea/bin/setup-idea.mjs --runtime cli
```

## Compatibility

- **JetBrains IntelliJ IDEA (and JetBrains IDEs)**: **2025.3+** with JetBrains AI Assistant / AI Chat enabled (`~/.jetbrains/acp.json` ACP support); **2026.3+** additionally supports configurable `jetbrains_air_ide` MCP tool layouts (router-only / direct / hybrid — all handled automatically).
- **Node.js**: `>= 22.0.0`.
- **DeepSeek Harness (`dsh`)**: `0.2.x` (e.g. `0.2.1-rc.3`) and `0.3.0-rc.1+` (verified through `0.3.0-rc.4`).
- **`@agentclientprotocol/sdk`**: `1.4.0` (`agent()` router API), with automatic fallback to `AgentSideConnection` for older SDK builds.

## Tests

```bash
npm run test:all
```

See [README.zh-CN.md](README.zh-CN.md) for detailed Chinese documentation.
