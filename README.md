# `dsh-acp-idea`

English | [中文](README.zh-CN.md)

A **DeepSeek Harness (`dsh`)** Agent Client Protocol (ACP v1) plugin built specifically for a native **JetBrains IntelliJ IDEA** experience.

While `@deepseek-ai/dsh-acp` is intentionally automation-only, `dsh-acp-idea` exposes the full interactive ACP v1 surface by **bridging directly into a live DSH Desktop or DSH Web (`dsh web`) runtime**:

- **Live Desktop / Web Loopback Bridge (< 50ms handshake)**: Non-invasively serves loopback (`127.0.0.1`) token-authenticated ACP inside DSH Desktop or headless `dsh web` (Node.js) without touching the system prompt or stdio — letting IDEA inherit all providers, models, plugins, Agent Presets, and sessions. In Desktop mode, detects shutdown/NSIS updates (`shutdown.json`, pending installer version, `DeepSeek Harness.old-*`) and buffers `stdin` while waiting for Desktop to return instead of locking `DeepSeek Harness.exe` during Windows upgrades.
- **Token-by-token streaming** (`agent/assistant-stream` -> `agent_thought_chunk` / `agent_message_chunk`, deduplicated against committed `assistant/message`)
- **Native IDEA Diffs & Locations** (bridges DSH `ToolDefinition.presentCall` / `presentResult` into ACP `kind`, `title`, absolute `locations`, and `{ type: "diff", path, oldText, newText }`)
- **Embedded Context (`embeddedContext: true`)** for IDEA editor selections, open buffers (`resource`), `resource_link`, and raster images
- **Inline local images in answers**: Markdown image links that point at local files (`![shot](<C:\tmp\a.png>)`) are projected onto `file:` URLs for the live stream and `session/load` replay, because IDEA's Swing renderer cannot load a bare Windows path — DSH Desktop keeps its own projection
- **Clean Session Lifecycle & Workspace Grouping**: suppresses blank speculative sessions from disk & `session/list`, handles active `session/load` tab reuse/handoffs cleanly, replays full history, and auto-attaches real sessions to matching Desktop Workspaces (with an optional **Auto-create Workspace** plugin setting)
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

#### Option B: Install into DSH Web CLI (`web` profile, headless / no Desktop GUI required)

`web` is a built-in DSH profile running purely on Node.js with full Agent Presets and plugin support, initialized automatically on first use (no manual creation needed):

```bash
# Install into the `web` profile (serves the loopback bridge when running `dsh web`)
dsh plugin --profile web add dsh-acp-idea
# GitHub fallback:
dsh plugin --profile web add github:zyggood/dsh-acp-idea

# Start the headless Web runtime (exposes the loopback ACP bridge automatically)
dsh web
```

#### Option C: Standalone CLI (`acp` profile, on-demand / no background process)

Use the built-in `acp` profile when you want IDEA to spawn `dsh --profile acp` on demand over stdio without keeping Desktop or `dsh web` running.

> Note: The `acp` profile disables `agent-preset-registry` by default and mounts base tools directly. Pass `--presets` (or `--default-preset <id>`) to enable the Agent Preset selector in standalone `cli`/`desktop` mode, or use **Desktop** / **DSH Web CLI (`dsh web`)**.

```bash
# Install into the `acp` profile
dsh plugin --profile acp add dsh-acp-idea
# GitHub fallback:
dsh plugin --profile acp add github:zyggood/dsh-acp-idea
```

> Or install the launcher globally: `npm install -g dsh-acp-idea && dsh-acp-idea-setup --runtime cli`.

### 2. Configure `~/.jetbrains/acp.json` (backs up any existing file automatically)

```bash
# Desktop install: preview generated ~/.jetbrains/acp.json
node ~/.dsh/profiles/desktop/node_modules/dsh-acp-idea/bin/setup-idea.mjs --dry-run

# Apply (default --runtime auto connects to a running Desktop/Web bridge)
node ~/.dsh/profiles/desktop/node_modules/dsh-acp-idea/bin/setup-idea.mjs

# Web CLI install (`dsh web`): connect exclusively to the live loopback bridge (--runtime auto also works)
node ~/.dsh/profiles/web/node_modules/dsh-acp-idea/bin/setup-idea.mjs --runtime bridge

# Standalone CLI install (`acp` profile): spawn `dsh --profile acp` on demand over stdio
node ~/.dsh/profiles/acp/node_modules/dsh-acp-idea/bin/setup-idea.mjs --runtime cli

# Standalone CLI install (`acp` profile) with Agent Presets enabled
node ~/.dsh/profiles/acp/node_modules/dsh-acp-idea/bin/setup-idea.mjs --runtime cli --presets
```

### Customizing Standalone `acp` Mode in `~/.jetbrains/acp.json` (`args` & `--patch`)

In standalone CLI (`acp`) mode, you can customize behavior directly via `args` in `~/.jetbrains/acp.json` using built-in launcher flags and/or repeatable `--patch` Cordis YAML overlays:

```json
{
  "agent_servers": {
    "DeepSeek Harness (IDEA CLI)": {
      "command": "/path/to/node",
      "args": [
        "/path/to/dsh-acp-idea/bin/dsh-acp-idea.mjs",
        "--runtime", "cli",
        "--profile", "acp",
        "--provider", "deepseek-official",
        "--model", "deepseek-v4-flash",
        "--permission-mode", "workspace-write",
        "--mask-dsh-tools", "off",
        "--presets",
        "--patch", "/path/to/custom-override.yml"
      ],
      "env": {
        "DEEPSEEK_API_KEY": "your-api-key"
      },
      "use_idea_mcp": true
    }
  }
}
```

Supported flags for standalone `acp` mode:

- `--runtime cli` / `--profile <name>`: launch standalone `dsh` over stdio using the given profile (default: `acp`).
- `--provider <id>` / `--model <id>`: default LLM provider and model for new sessions.
- `--permission-mode <preset>`: default permission mode for new sessions (`read-only` | `workspace-write` | `danger-full-access` | `auto`).
- `--mask-dsh-tools <mode>`: mask overlapping DSH built-in tools when IDEA MCP is active (`off` | `file-io` | `file-and-search`).
- `--presets` / `--no-presets` / `--default-preset <id>`: enable/disable Agent Presets (`standard` / `chat` / `ptc` / `minimal` / `cordis`) in standalone `cli`/`desktop` mode by applying the host/preset tool split and auto-loading shipped `@deepseek-ai/dsh-web-app/presets/*.patch.yml` declarations (default preset: `standard`). Supports `DSH_ACP_IDEA_PRESETS` / `DSH_ACP_IDEA_DEFAULT_PRESET` env vars, discovers presets from both npm CLI installs and Desktop `app.asar` archives, and fails open (keeping host tools enabled) if no preset declarations are found.
- `--auth` / `--login` (with optional `--dsh-home <path>`): interactively configure `DEEPSEEK_API_KEY` inside `$DSH_HOME/.credentials.yaml` (`version: 1`, `refs:` mapping, mode `0600` on POSIX) for ACP Terminal Auth.
- `--patch <path>`: extra Cordis patch YAML overlay applied after the profile layer (repeatable) to customize providers/models, system prompt, plugin toggles, or tools.
- `--trace <file>`: optional path to log bidirectional JSON-RPC frames for debugging.

## Compatibility

- **JetBrains IntelliJ IDEA (and JetBrains IDEs)**: **2025.3+** with JetBrains AI Assistant / AI Chat enabled (`~/.jetbrains/acp.json` ACP support); **2026.3+** additionally supports configurable `jetbrains_air_ide` MCP tool layouts (router-only / direct / hybrid — all handled automatically).
- **Node.js**: `>= 22.0.0`.
- **DeepSeek Harness (`dsh`)**: `0.2.x` (e.g. `0.2.1-rc.3`), `0.3.x`, and `0.4.0-rc.1+` (verified through `0.4.0-rc.1`).
- **`@agentclientprotocol/sdk`**: `1.4.0` (`agent()` router API), with automatic fallback to `AgentSideConnection` for older SDK builds.

## Tests

```bash
npm run test:all
```

See [README.zh-CN.md](README.zh-CN.md) for detailed Chinese documentation.

## DSH Plugin Listing Authorization

本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。
