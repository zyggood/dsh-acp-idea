# `dsh-acp-idea`

English | [中文](README.zh-CN.md)

A **DeepSeek Harness (`dsh`)** Agent Client Protocol (ACP v1) plugin built specifically for a native **JetBrains IntelliJ IDEA** experience.

While `@deepseek-ai/dsh-acp` is intentionally automation-only, `dsh-acp-idea` exposes the full interactive ACP v1 surface and supports **bridging directly into a live DSH Desktop instance** (with automatic fallback to standalone `dsh --profile acp`):

- **Live Desktop Loopback Bridge (< 50ms handshake)**: Non-invasively serves loopback (`127.0.0.1`) token-authenticated ACP inside DSH Desktop without touching Desktop's system prompt or stdio — letting IDEA inherit all Desktop providers, models, plugins, presets, and sessions.
- **Token-by-token streaming** (`agent/assistant-stream` -> `agent_thought_chunk` / `agent_message_chunk`, deduplicated against committed `assistant/message`)
- **Native IDEA Diffs & Locations** (bridges DSH `ToolDefinition.presentCall` / `presentResult` into ACP `kind`, `title`, absolute `locations`, and `{ type: "diff", path, oldText, newText }`)
- **Embedded Context (`embeddedContext: true`)** for IDEA editor selections, open buffers (`resource`), `resource_link`, and raster images
- **Clean Session Lifecycle & Workspace Grouping**: suppresses blank speculative sessions from disk & `session/list`, handles active `session/load` tab reuse/handoffs cleanly, replays full history, and auto-attaches real sessions to matching Desktop Workspaces
- **DSH Agent Presets**: mounts configured/default presets and allows switching via `agent_preset` configOption or `/preset` before the first turn (automatically hidden/locked once a turn starts)
- **Modes (`session/set_mode` + `current_mode_update`)** backed by DSH `permissionPresets` + `planMode`
- **Model & Reasoning Effort (`configOptions`)** over DSH `ctx.llm` (dual-compatible with DSH `0.2.x` and `0.3.0-rc.1+`)
- **Live Plan (`todo/write` -> ACP `plan`)** & **Slash Commands (`available_commands_update` + direct execution)**
- **Interactive Permissions & Plan Review** (`allow_once`, `allow_always`, `reject_once`, `reject_always` + `exit_plan_mode` review via `user-questions/request`)
- **IDEA Built-in MCP (`jetbrains_air_ide`) Resilience**: forwards IDEA-injected `AIR_*`/`IJ_*` env & `PATH` through the bridge and mounts MCP servers fail-soft

## Quick Setup for IntelliJ IDEA

1. Install `github:zyggood/dsh-acp-idea` into DeepSeek Harness Desktop (optional for standalone `--runtime cli` mode).
2. Configure `~/.jetbrains/acp.json` (backs up any existing file automatically):

```bash
# Preview generated ~/.jetbrains/acp.json
node bin/setup-idea.mjs --dry-run

# Apply (default --runtime auto connects to running Desktop or falls back to CLI)
node bin/setup-idea.mjs
```

## Tests

```bash
npm run test:all
```

See [README.zh-CN.md](README.zh-CN.md) for detailed Chinese documentation.
