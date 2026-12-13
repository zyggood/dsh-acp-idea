# IDEA ACP Bridge (`dsh-acp-idea`)

English | [中文](DETAIL.zh-CN.md)

`dsh-acp-idea` provides a **JetBrains IntelliJ IDEA**-native Agent Client Protocol (ACP v1) server for DeepSeek Harness (`dsh`).

## Highlights

- **Sub-50ms Live Desktop Bridge**: When installed in DSH Desktop, starts a loopback-only (`127.0.0.1`) 256-bit token-authenticated ACP bridge (`$DSH_HOME/acp-idea/endpoint.json`) without modifying Desktop's system prompt or touching stdio. IntelliJ IDEA inherits every Desktop provider, model, plugin, preset, and session immediately.
- **Native IDE Experience**:
  - Real-time token streaming (`agent/assistant-stream` -> `agent_thought_chunk` & `agent_message_chunk`, deduplicated)
  - Native Diff review & click-to-navigate `locations` bridged from DSH `ToolDefinition.presentCall` / `presentResult`
  - Full `embeddedContext: true` (`resource`, `resource_link`, raster `image`)
  - Clean session lifecycle: blank speculative sessions are never flushed or listed; active `session/load` handoffs succeed seamlessly; real sessions auto-attach to matching Desktop Workspaces
  - DSH Agent Preset mounting & pre-first-turn switching (`agent_preset` configOption + `/preset`, locked after first turn to match DSH semantics)
  - Modes (`Code` / `Plan` / `Read-Only` / `Full Access` / `Auto Review`), Todo -> ACP `plan`, slash command completion & execution, 4-option permissions + `exit_plan_mode` review
  - IDEA `AIR_CLI_*` / `IJ_*` env & `PATH` forwarding plus fail-soft MCP mounting for `jetbrains_air_ide`

## Connect IntelliJ IDEA

After installing into DSH Desktop, run once from the plugin directory (backs up any existing `~/.jetbrains/acp.json`):

```bash
node bin/setup-idea.mjs
```

Then open **AI Chat** in IntelliJ IDEA and select **DeepSeek Harness (IDEA)**.
