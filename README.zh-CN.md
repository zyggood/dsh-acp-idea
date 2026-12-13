# `dsh-acp-idea`

面向 **JetBrains IntelliJ IDEA** 原生 ACP（Agent Client Protocol）体验打造的 **DeepSeek Harness (`dsh`)** 插件。

官方内置的 `@deepseek-ai/dsh-acp` 是纯自动化（automation-only）协议桥，刻意省略了流式输出、原生 Diff、历史回放、模式切换、Plan、斜杠命令与嵌入上下文。`dsh-acp-idea` 在不破坏 DSH 原生能力的前提下，把这些交互能力完整映射到标准 ACP v1，让 IDEA 中的 DSH 拥有原生 IDE 编程智能体体验。

## 核心能力（Phase 1）

- **逐 Token 实时流式输出**：监听 DSH `agent/assistant-stream`，实时推送 `agent_thought_chunk`（思考过程）与 `agent_message_chunk`，并与已提交的 `assistant/message` 精确去重。
- **原生 Diff 审阅与文件行号跳转**：直接复用 DSH 工具的 `presentCall` / `presentResult` 呈现层，输出语义 `kind`（`read` / `edit` / `search` / `execute` / `fetch` 等）、绝对路径 `locations`（点击直达文件与行号）以及结构化 `{ type: "diff", path, oldText, newText }`，触发 IDEA 原生 Diff 视图。
- **IDEA 选区与 `@文件` 嵌入上下文（`embeddedContext: true`）**：完整支持 `resource`（文本文件/代码选区/图片 blob）、`resource_link` 与内联图片。
- **完整历史会话管理**：支持 `session/list`（带标题 `title` 与 `updatedAt`）、`session/load`（完整回放历史消息、工具调用/Diff 与 Plan）、`session/resume`、`session/close` 及实时 `session_info_update`（重新启用 DSH 自动会话标题）。
- **Mode 模式切换**：将 DSH `permissionPresets` + `planMode` 映射为 IDEA 模式下拉菜单（`Code` / `Plan` / `Read-Only` / `Full Access`），并双向同步 `current_mode_update`（包括模型调用 `exit_plan_mode` 退出规划模式时自动切回）。
- **模型与推理强度切换**：通过 ACP `configOptions` 实时切换 DSH 已配置的 Provider/Model 与 `reasoning_effort`。
- **Plan 任务清单**：将 DSH `todo_write`（`todo/write` 事件）实时映射为 ACP `plan` 进度清单。
- **斜杠命令自动补全与直执行**：通过 `available_commands_update` 暴露 DSH `ctx.commands`（如 `/compact`、`/plan`、`/goal`），在 IDEA 输入斜杠命令时直接本地执行并返回结果。
- **增强型权限交互与规划评审**：
  - `approval/request` 携带完整工具标题/文件路径/Diff 预览，并提供 4 档选项：`Allow once`、`Always allow (session)`、`Reject`、`Always reject (session)`。
  - `user-questions/request`（含 `exit_plan_mode` 的 `plan-review` 规划审批与单选提问）自动桥接到 IDEA 原生审批弹窗。
- **JetBrains IDEA 内置 MCP 支持**：完整挂载 ACP `stdio` / Streamable `http` MCP 服务器；配合 `use_idea_mcp: true` 让 DSH 直接调用 IDEA 的 PSI 代码分析、查找引用与重构工具。
- **Stdout 纯净保护与协议抓包**：启动器逐行过滤 stdout，防止任何第三方插件日志破坏 JSON-RPC 帧；支持 `--trace <file>` 双向记录协议帧便于联调。

## 快速接入 IntelliJ IDEA

### 方式 1：一键写入 `~/.jetbrains/acp.json`（推荐）

先预览配置（不修改文件）：

```bash
node bin/setup-idea.mjs --dry-run
```

确认后一键写入（如已有 `acp.json` 会自动备份）：

```bash
node bin/setup-idea.mjs
```

如需自定义默认模型或开启联调抓包日志：

```bash
node bin/setup-idea.mjs --provider deepseek-official --model deepseek-v4-pro --trace ./acp-trace.log
```

完成后在 IntelliJ IDEA 打开 **AI Chat** 工具窗口，即可在 Agent 列表中选择 **DeepSeek Harness (IDEA)**。

### 方式 2：作为 DSH 插件 / `--patch` 使用

通过 `--patch` 挂载到 `acp` profile：

```bash
dsh --profile acp --patch ./cordis.patch.yml
```

或安装到 `acp` profile：

```bash
dsh plugin --profile acp add ./dsh-acp-idea
```

## 测试与验证

```bash
# 运行单元测试（内容准入、Diff/Locations 呈现、Mode、Plan、Commands、Permissions、Replay）
npm test

# 运行真实 DSH Cordis 运行时端到端 ACP 协议集成测试
npm run test:integration

# 运行真实本机 dsh CLI 子进程握手烟雾测试（含 stdout 纯净保护验证）
npm run test:live

# 全部运行
npm run test:all
```

## 兼容性说明

- 同时兼容 **DSH `0.2.x`**（如 `0.2.1-rc.3`）与 **DSH `0.3.0-rc.1+`**：
  - 自动探测 `agent.model`（`0.3.0+` 原生模型句柄 + 1 参 `installModelSelection(agentCtx)`）与 `0.2.x` 的 2 参 `installModelSelection(agentCtx, ref)`。
  - 使用 `brandString` 替代已移除的 `ReasoningEffortId`，并在 `session/new` 中优先用 `ctx.fs.resolve/processPath` 规范化 `cwd`。
  - `initialize` 中的图片能力探测带 3 秒超时保护，避免模型列表网络慢导致 IDEA 启动卡死。
- 支持 `@agentclientprotocol/sdk` `1.4.0`。

## Phase 2 路线图

- 基于 IDEA `clientCapabilities.fs` 的 `fs/read_text_file`（读取未保存编辑器缓冲）与 `fs/write_text_file`（走 IDEA VFS / Undo / Local History）代理层。
- 基于 IDEA `clientCapabilities.terminal` 的内嵌终端执行与实时流输出。
