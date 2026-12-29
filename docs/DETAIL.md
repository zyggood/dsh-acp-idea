# IDEA ACP Bridge (`dsh-acp-idea`)

English | [中文](DETAIL.zh-CN.md)

`dsh-acp-idea` provides a **JetBrains IntelliJ IDEA**-native Agent Client Protocol (ACP v1) server for DeepSeek Harness (`dsh`).

## Highlights

- **Sub-50ms Live Desktop Bridge & Upgrade-Safe Fallback**: When installed in DSH Desktop, starts a loopback-only (`127.0.0.1`) 256-bit token-authenticated ACP bridge (`$DSH_HOME/acp-idea/endpoint.json`) without modifying Desktop's system prompt or touching stdio. IntelliJ IDEA inherits every Desktop provider, model, plugin, preset, and session immediately; during Desktop shutdowns or Windows NSIS updates (`shutdown.json` / pending updater / directory swap), the launcher buffers `stdin` and waits for Desktop to come back online instead of spawning a locking `DeepSeek Harness.exe`.
- **Native IDE Experience**:
  - Real-time token streaming (`agent/assistant-stream` -> `agent_thought_chunk` & `agent_message_chunk`, deduplicated)
  - Native Diff review & click-to-navigate `locations` bridged from DSH `ToolDefinition.presentCall` / `presentResult`
  - Full `embeddedContext: true` (`resource`, `resource_link`, raster `image`)
  - Clean session lifecycle & cross-end handoff: blank speculative sessions are never flushed or listed; real sessions auto-attach to matching Desktop Workspaces; strict per-turn isolation prevents Desktop turns/approvals from colliding with IDEA, fails fast when Desktop is mid-turn, and serializes concurrent `session/load` calls while waiting/attaching seamlessly to active or transitioning Desktop sessions (avoiding `session is already active` races) with non-destructive detach on close
  - DSH Agent Preset mounting & pre-first-turn switching (`agent_preset` configOption + `/preset`, locked after first turn to match DSH semantics)
  - Permission & execution Modes (`Code` / `Plan` / `Read-Only` / `Full Access` / `Auto Review`) exposed via both standard ACP `configOptions` (`category: "mode"`, `session/set_config_option`) and legacy `modes` (`session/set_mode`) with preset-scoped `planMode` resolution and live `config_option_update` sync, Todo -> ACP `plan`, slash command & user-invocable DSH skill (`/skill-name`) completion & execution with live `skills/change` refresh, 4-option permissions + `exit_plan_mode` review & single-select `ask_user_question` (single or sequential multi-question; prepended ahead of Desktop UI for IDEA turns while Desktop turns pass through via `next()`; note that because ACP `session/request_permission` only supports single-option selection, `multiSelect: true` questions fall back to Desktop UI via `next()`)
  - IDEA `AIR_CLI_*` / `IJ_*` env & `PATH` forwarding plus fail-soft MCP mounting for `jetbrains_air_ide`
  - **Adaptive IDEA MCP & Optional Overlapping Tool Masking (`maskDshTools`)**: Configure in DSH Desktop Plugin Settings (`off` / `file-io` / `file-and-search`) to mask overlapping DSH local tools (`read`, `edit`, `write`, `apply_patch`, and optionally `glob`, `grep`) only when `jetbrains_air_ide` is active (automatic fail-open), and automatically adapt prompt guidance for IDEA's `router-only` (`execute_tool`), `direct`, and `hybrid` MCP tool layouts

## Settings (`maskDshTools`, `defaultPermissionMode` & `autoCreateWorkspace`)

In DSH Desktop **Plugins -> IDEA ACP Bridge**, you can configure `maskDshTools`, `defaultPermissionMode`, and `autoCreateWorkspace` live (no restart required):

- `autoCreateWorkspace` (default `false`): Automatically create a DSH Workspace for the IDEA project directory (`workspaceRegistry.create`) when none exists yet so sessions group under the project instead of Ungrouped.
- `defaultPermissionMode`: Default permission mode for newly created IDEA sessions (`""` inherits the DSH Desktop default; or choose `read-only` / `workspace-write` / `danger-full-access` / `auto`; also configurable via CLI `--permission-mode <preset>`).
- `maskDshTools`:
  - `off` (default): Keep all DSH built-in tools.
  - `file-io`: When `jetbrains_air_ide` is connected, mask DSH `read`, `edit`, `write`, and `apply_patch` (keeps `glob`, `grep`, and `pwsh`/`bash`) — ideal for enterprise transparent-encryption environments where IntelliJ IDEA is whitelisted.
  - `file-and-search`: Also mask DSH `glob` and `grep` so file search runs through IntelliJ IDEA's index.

> Tip (IntelliJ IDEA 2026.3+): In IDEA **Settings -> Tools -> MCP Server -> Exposed Tools**, setting `read_file`, `apply_patch`, and `create_new_file` to **Enabled** exposes structured JSON schemas directly; leaving them in **Router-only mode** is also supported automatically via `execute_tool`.

## Connect IntelliJ IDEA

1. **Install in DSH Desktop (recommended)**: Install `dsh-acp-idea` from **DSH Desktop -> Plugins** (note: `dsh plugin --profile desktop` is disallowed by DSH CLI because the `desktop` profile is managed exclusively by the Electron app).
2. **Install in another profile (`web` / `acp`)**: Both `web` and `acp` are built-in DSH templates initialized automatically on first use — run `dsh plugin --profile web add dsh-acp-idea` or `dsh plugin --profile acp add dsh-acp-idea`.

Then run once (backs up any existing `~/.jetbrains/acp.json`):

```bash
node ~/.dsh/profiles/desktop/node_modules/dsh-acp-idea/bin/setup-idea.mjs
```

Then open **AI Chat** in IntelliJ IDEA and select **DeepSeek Harness (IDEA)**.
