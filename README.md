# `dsh-acp-idea`

A **DeepSeek Harness (`dsh`)** Agent Client Protocol (ACP) plugin built specifically for a native **JetBrains IntelliJ IDEA** experience.

While `@deepseek-ai/dsh-acp` is intentionally automation-only, `dsh-acp-idea` exposes the full interactive ACP v1 surface on top of `dsh-base`:

- **Token-by-token streaming** (`agent/assistant-stream` -> `agent_thought_chunk` / `agent_message_chunk`, deduplicated against committed `assistant/message`)
- **Native IDEA Diffs & Locations** (bridges DSH `ToolDefinition.presentCall` / `presentResult` into ACP `kind`, `title`, absolute `locations`, and `{ type: "diff", path, oldText, newText }`)
- **Embedded Context (`embeddedContext: true`)** for IDEA editor selections, open buffers (`resource`), `resource_link`, and raster images
- **Session History Replay (`session/load`)**, rich `session/list` (`title`, `updatedAt`), and live `session_info_update`
- **Modes (`session/set_mode` + `current_mode_update`)** backed by DSH `permissionPresets` + `planMode`
- **Model & Reasoning Effort (`configOptions`)** over DSH `ctx.llm`
- **Live Plan (`todo/write` -> ACP `plan`)**
- **Slash Commands (`available_commands_update` + direct `/command` execution via `ctx.commands`)**
- **Interactive Permissions & Plan Review** (`allow_once`, `allow_always`, `reject_once`, `reject_always` + `exit_plan_mode` review via `user-questions/request`)
- **Stdio Launcher + One-click `~/.jetbrains/acp.json` Setup** with `use_idea_mcp: true` and JSON-RPC stdout purity guard

## Quick Setup for IntelliJ IDEA

```bash
# Preview generated ~/.jetbrains/acp.json
node bin/setup-idea.mjs --dry-run

# Apply (automatically backs up existing acp.json)
node bin/setup-idea.mjs
```

## Tests

```bash
npm run test:all
```

See [README.zh-CN.md](./README.zh-CN.md) for detailed Chinese documentation.
