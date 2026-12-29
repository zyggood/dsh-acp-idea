# IDEA 原生 ACP 桥接 (`dsh-acp-idea`)

[English](DETAIL.md) | 中文

`dsh-acp-idea` 为 DeepSeek Harness (`dsh`) 提供面向 **JetBrains IntelliJ IDEA** 原生体验的 Agent Client Protocol（ACP v1）服务。

## 为什么选择 `dsh-acp-idea`

- **Desktop 活进程秒连（< 50ms）与升级防锁盘**：在 DSH Desktop 中安装本插件后，会自动在 `127.0.0.1` 开启带 256-bit 随机 Token 鉴权的环回 ACP 桥接（`$DSH_HOME/acp-idea/endpoint.json`），**不改 Desktop 的系统提示词、不占用 stdout**。IDEA 侧直接秒连正在运行的 Desktop，完整复用你在 Desktop 中配置的所有 Provider / 模型、插件、权限策略与会话历史；Desktop 关闭或执行 Windows 更新时自动记录 `shutdown.json` 并检测更新状态，缓冲等待 Desktop 重启上线，避免拉起 `DeepSeek Harness.exe` 锁住安装目录导致升级失败。
- **原生 IDE 交互能力**：
  - 逐 Token 实时流式输出（思考过程 `agent_thought_chunk` + 正文 `agent_message_chunk`，严格去重）
  - 复用 DSH 工具 `presentCall` / `presentResult`，输出语义 `kind`、绝对路径 `locations` 与结构化 `{ type: "diff" }` 触发 IDEA 原生 Diff 审阅
  - 完整支持 IDEA 选区/`@文件` 嵌入上下文（`embeddedContext: true`）
  - 完整历史会话管理与跨端接力：`session/list` 过滤空白幽灵会话；按轮次严格隔离流式输出、工具事件与权限审批，DSH Desktop 正在运行轮次时 IDEA 侧快速提示不串台；`session/load` 跨连接并发串行化并自动等待/附着到 Desktop 已激活或正在恢复的会话（消除 `session is already active` 竞态），关闭标签仅安全解绑不销毁 Desktop 活跃 Agent
  - 自动归入匹配的 Desktop 工作区（`workspaceRegistry.resolveByPath`）；开启 `autoCreateWorkspace` 后可在未匹配时按项目目录自动创建工作区，不再堆积会话到「未分组」
  - 支持 DSH Agent Preset 挂载与首条消息前切换（`agent_preset` + `/preset`，首轮开始后自动锁定）
  - 支持权限与执行模式切换（`Code` / `Plan` / `Read-Only` / `Full Access` / `Auto Review`），同时通过标准 ACP `configOptions`（`category: "mode"`、`session/set_config_option`）与旧版 `modes`（`session/set_mode`）暴露，支持 preset 作用域下的 `planMode` 解析与 `config_option_update` 实时同步；同时支持 Todo → ACP `plan`、斜杠命令与用户可调用 DSH Skill（`/skill-name`）自动补全及动态刷新、4 档权限弹窗与 `exit_plan_mode` 规划审批 / 单选用户提问（`ask_user_question`，支持单题及多题连续单选；以 `{ prepend: true }` 优先路由至 IDEA，Desktop 轮次自动 `next()` 回退；注：由于 ACP 协议的 `session/request_permission` 本身只支持选项点选，若是 `multiSelect: true` 多选问题仍会通过 `next()` 回退到 Desktop UI）
  - 自动透传 IDEA 注入的 `AIR_CLI_*` / `IJ_*` 环境变量与 `PATH`，并对 MCP 采用 fail-soft 挂载，兼容 `jetbrains_air_ide` 内置 MCP
  - **IDEA MCP 三态自适应 + 可选重叠工具屏蔽（`maskDshTools`）**：可在 DSH Desktop 插件设置中即时切换三档（`off` / `file-io` / `file-and-search`），仅在 `jetbrains_air_ide` 确认就绪时屏蔽与 IDEA 重叠的 DSH 本地工具（失败自动 fail-open 回退），并自动识别 IDEA 的纯路由 `execute_tool`、独立直出、混合三种工具形态注入精准提示词

## 插件设置（`maskDshTools`、`defaultPermissionMode` 与 `autoCreateWorkspace`）

在 DSH Desktop **插件管理 → IDEA 原生 ACP 桥接** 中可直接热修改以下设置（无需重启）：

- `autoCreateWorkspace`（默认关闭）：开启后，当 IDEA 项目目录尚未对应 DSH 工作区时，自动根据项目目录创建工作区并将新会话归入其中；关闭时未匹配工作区的会话会显示在「未分组」中。
- `defaultPermissionMode`：新建 IDEA 会话的默认权限模式（留空默认继承 DSH Desktop 设置，或可选 `read-only` / `workspace-write` / `danger-full-access` / `auto`；独立启动器也支持 `--permission-mode <preset>`）。
- `maskDshTools`：
  - `off`（默认）：保留全部 DSH 内置工具。
  - `file-io`（推荐用于企业透明加密环境）：当 `jetbrains_air_ide` 就绪时，仅在 IDEA 会话内屏蔽 DSH 的 `read` / `edit` / `write` / `apply_patch`（保留 `glob`、`grep` 与 `pwsh`/`bash`），让文件读写直走白名单内的 IDEA VFS。
  - `file-and-search`：在 `file-io` 基础上进一步屏蔽 `glob` 和 `grep`，文件检索也走 IDEA 索引。

> 小技巧（IntelliJ IDEA 2026.3+）：在 IDEA **Settings → Tools → MCP Server → Exposed Tools** 中将 `read_file`、`apply_patch`、`create_new_file` 等设为 **Enabled** 可直接暴露结构化 JSON Schema；保持默认 **Router-only mode** 时插件也会自动注入 `execute_tool` 子命令与 `--paramName value` 用法指南。

## 在 IntelliJ IDEA 中接入

1. **在 DSH Desktop 中安装（推荐）**：在 **DSH Desktop → 插件管理** 中搜索并安装 `dsh-acp-idea`（`desktop` profile 由桌面端独占管理，不支持 `dsh plugin --profile desktop`）。
2. **在其他 profile 中安装（如 `web` / `acp`）**：`web`、`acp` 为 DSH 内置模板，首次使用时自动初始化，可通过 `dsh plugin --profile web add dsh-acp-idea` 或 `dsh plugin --profile acp add dsh-acp-idea` 安装。

安装完成后，执行一次配置脚本（自动备份已有 `~/.jetbrains/acp.json`）：

```bash
node ~/.dsh/profiles/desktop/node_modules/dsh-acp-idea/bin/setup-idea.mjs
```

完成后在 IntelliJ IDEA 打开 **AI Chat** 工具窗口，选择 **DeepSeek Harness (IDEA)** 即可使用。
