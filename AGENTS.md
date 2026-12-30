# AGENTS.md — `dsh-acp-idea`

`dsh-acp-idea` is a pure-ESM (Node.js >= 22, zero build step) DeepSeek Harness (`dsh`) Cordis plugin and launcher that bridges JetBrains IntelliJ IDEA's Agent Client Protocol (ACP) client to a live DSH runtime.

## Architecture & Transport Modes

1. **Desktop / Web Loopback Bridge (`transport: 'desktop-bridge'`, default in DSH Desktop & `dsh web`)**
   - `index.js` starts a `127.0.0.1` token-authenticated NDJSON-RPC server (`lib/desktop-bridge.js`) and writes `$DSH_HOME/acp-idea/endpoint.json`.
   - `bin/dsh-acp-idea.mjs` connects IDEA's stdio to the loopback bridge (< 50ms startup), forwarding IDEA-injected `AIR_*`/`IJ_*` env vars and `PATH`.
   - During Windows Desktop shutdown / NSIS upgrades, the launcher detects `shutdown.json` / pending updates and buffers `stdin` instead of locking `DeepSeek Harness.exe`.
2. **Standalone Stdio (`transport: 'stdio'` or `dsh --profile acp`)**
   - `index.js` binds directly to `process.stdin`/`process.stdout` when `acpAppStartup` is present or `transport: 'stdio'`.
   - `packages/cli` (`dsh-acp-idea-cli`) is the thin `npx` wrapper over `bin/dsh-acp-idea.mjs`.

## Module Map

- `index.js` — Cordis plugin entry (`name = 'acp-idea'`, `inject = ['agents', 'llm', 'sessionPersistence', 'sessions']`), Desktop Plugin Settings schema (`Config`), and transport selection.
- `bin/dsh-acp-idea.mjs` — IDEA ACP launcher (bridge client, standalone fallback, `--presets`, `--patch`, `--auth`, `--trace`).
- `bin/setup-idea.mjs` — Safe `~/.jetbrains/acp.json` generator with automatic backup and Node >= 22 discovery.
- `lib/connection.js` — Per-connection ACP JSON-RPC router (`agent()` router with `AgentSideConnection` fallback), session activation/handoff (`Case A/B/C`), and DSH event subscriptions.
- `lib/session.js` & `lib/session-helpers.js` — `IdeaAcpSession` lifecycle, prompt dispatch, token-by-token streaming (`agent_thought_chunk` / `agent_message_chunk`), turn isolation against DSH Desktop, and slash-command interception.
- `lib/permissions.js` — Tool approval (`session/request_permission` + per-session `alwaysAllow`/`alwaysReject`), `plan-review`/`approval` intent bridging, ACP form elicitation (`elicitation/create` for `ask_user_question` with "Other" & skip), and legacy-client DSH Desktop fallback notices.
- `lib/presentation.js` — DSH tool call/result & `meta.diffs` / `tool/ptc-dispatch` -> ACP `tool_call` / `tool_call_update` with native `diff` and absolute `locations`.
- `lib/idea-tools.js` — IDEA built-in MCP (`jetbrains_air_ide`) exposure shape detection (`router-only` / `direct` / `hybrid`), fail-open DSH tool masking, and adaptive system-prompt hints.
- `lib/model-control.js`, `lib/modes.js`, `lib/presets.js`, `lib/team.js` — ACP `configOptions` & mode/preset/team controls (dual-compatible with DSH 0.2.x and 0.3+/0.4+).
- `lib/commands.js`, `lib/content.js`, `lib/plan.js`, `lib/replay.js`, `lib/local-image-links.js` — Slash commands + user-invocable skills, `embeddedContext` + image admission, `todo/write` -> ACP `plan`, `session/load` history replay, and Windows local image `file:` URL projection.
- `lib/auth.js` — DeepSeek Account OAuth (`type: 'agent'`) and Terminal Auth (`type: 'terminal'`, `$DSH_HOME/.credentials.yaml`).
- `lib/dsh-runtime.js`, `lib/runtime-deps.js`, `lib/runtime-discovery.js`, `lib/runtime-presets.js` — Dynamic DSH runtime & `@agentclientprotocol/sdk` resolution, Node discovery, and standalone preset overlays.
- `lib/client.js` — DSH Desktop Web UI settings panel component.
- `locale/{en,zh}.json` & `docs/DETAIL{,.zh-CN}.md` — Plugin metadata & localized documentation (validated by `test/resources.test.mjs`).

## Core Invariants (Do Not Break)

- **Turn isolation & cross-end handoff**: An IDEA tab and DSH Desktop can view the same live `Agent`. IDEA must only forward stream/events/approvals/questions for turns owned by IDEA (`ownedActiveTurnRecord`), never leak Desktop turns into IDEA, fail fast when Desktop is busy, and detach without disposing Desktop's live `Agent` on `session/close`.
- **Waterfall priority (`{ prepend: true }`)**: `approval/request` and `user-questions/request` listeners MUST register with `{ prepend: true }` so IDEA intercepts its own turns before DSH Desktop's `dsh-api-remotes` UI, while calling `next()` for Desktop turns or unsupported legacy-client fallbacks.
- **User questions protocol**:
  - `plan-review` / `approval` intents -> `session/request_permission`.
  - Normal `ask_user_question` -> `elicitation/create` (`mode: 'form'`) when `clientCapabilities.elicitation.form` is advertised (single-select `custom` MUST clear `selected: []`; multi-select `custom` supplements `selected`; `decline` skips all).
  - Clients without `elicitation.form` -> emit IDEA hint via `agent_message_chunk` and `return next()` to DSH Desktop. Do NOT hijack general questions into `session/request_permission`.
- **Fail-open IDEA MCP masking**: `maskDshTools` only restricts `agentCtx.tools` when IDEA MCP is actually mounted and serving tools, and never names the reserved PTC tool `run_code`.
- **Volatile config fields**: Desktop Plugin Settings fields wrapped with `volatile()` arrive as `{ get() }` handles — always unwrap via helper (`readVolatile` / `resolveConfig*`).
- **No ghost sessions**: Never force-flush blank speculative sessions created by IDEA on `session/new`, and filter 0-message sessions out of `session/list`.
- **Dual DSH & ACP SDK compatibility**: Maintain compatibility with DSH `0.2.x` / `0.3.x` / `0.4.x` and both ACP SDK `agent()` router and legacy `AgentSideConnection`.

## Conventions & Testing

- **Language & runtime**: Plain ES Modules (`"type": "module"`), Node.js >= 22, JSDoc types, no TypeScript compilation step.
- **Tests**: Node built-in `node:test` + `node:assert/strict`.
  - Unit & resource checks: `npm test` (`node --test "test/unit/*.test.js" && node test/resources.test.mjs`)
  - Live DSH + ACP integration suite: `npm run test:integration` (`node test/acp.integration.mjs`)
  - Launcher smoke test: `npm run test:live`
  - Full suite: `npm run test:all`
- **Commits**: Conventional Commits (`feat(scope): ...`, `fix(scope): ...`, `refactor(scope): ...`, `release(vX.Y.Z): ...`).
- **Manifest/docs sync**: If changing `package.json`, `locale/*.json`, `docs/DETAIL*.md`, or `icon.svg`, verify `node test/resources.test.mjs` passes.
