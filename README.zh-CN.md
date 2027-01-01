# `dsh-acp-idea`

[English](README.md) | 中文

面向 **JetBrains IntelliJ IDEA** 原生 ACP（Agent Client Protocol）体验打造的 **DeepSeek Harness (`dsh`)** 插件。

官方内置的 `@deepseek-ai/dsh-acp` 是纯自动化（automation-only）协议桥，刻意省略了流式输出、原生 Diff、历史回放、模式切换、预设、Plan、斜杠命令与嵌入上下文。`dsh-acp-idea` 在不破坏 DSH 原生能力的前提下，把这些交互能力完整映射到标准 ACP v1，并支持**直接桥接正在运行的 DSH Desktop 或 DSH Web（`dsh web`）**，让 IDEA 中的 DSH 拥有原生 IDE 编程智能体体验。

## 核心能力

- **Desktop / Web 活进程环回桥接（推荐，握手 < 50ms）**：
  - 安装到 **DSH Desktop** 或 **DSH Web CLI（`web` profile）** 后，插件会自动开启仅限本机 `127.0.0.1` + 256-bit 随机 Token 鉴权的 NDJSON-RPC 桥接（`$DSH_HOME/acp-idea/endpoint.json`），**不改宿主系统提示词、不占用 stdout**。
  - IDEA 侧启动器自动秒连活进程，直接复用你在 Desktop 或 `dsh web` 中配置的**全部 Provider/模型、已安装插件、Agent 预设（Presets）与会话**；使用 `dsh web` 时纯 Node.js 运行，无需启动 Electron 桌面端；Desktop 退出升级/重启时自动缓冲 `stdin` 并等待 Desktop 恢复（写入 `shutdown.json` 标记 + 检测 Windows NSIS 更新/目录替换），绝不拉起 `DeepSeek Harness.exe` 锁盘阻碍升级。
- **逐 Token 实时流式输出**：监听 DSH `agent/assistant-stream`，实时推送 `agent_thought_chunk`（思考过程）与 `agent_message_chunk`，并与已提交的 `assistant/message` 精确去重。
- **原生 Diff 审阅与文件行号跳转**：直接复用 DSH 工具的 `presentCall` / `presentResult` 呈现层，输出语义 `kind`（`read` / `edit` / `search` / `execute` / `fetch` 等）、绝对路径 `locations`（点击直达文件与行号）以及结构化 `{ type: "diff", path, oldText, newText }`，触发 IDEA 原生 Diff 视图。
- **IDEA 选区与 `@文件` 嵌入上下文（`embeddedContext: true`）**：完整支持 `resource`（文本文件/代码选区/图片 blob）、`resource_link` 与内联图片。
- **回答里的本机图片可直接显示**：Markdown 图片指向本地文件（`![截图](<C:\tmp\a.png>)`）时，实时流与 `session/load` 回放都会投影成 `file:` URL，因为 IDEA 的 Swing 渲染器无法加载裸 Windows 路径；DSH Desktop 端仍使用它自己的投影。
- **干净的会话生命周期与工作区归组**：
  - 完整支持 `session/list`（带标题 `title` 与 `updatedAt`，自动过滤 0 消息空白会话）、`session/load`（历史回放 + 支持活跃会话无缝复用/跨连接接管）、`session/resume`、`session/close` 及实时 `session_info_update`。
  - IDEA 预创建的空白会话不会提前落盘，关闭自动清理，不再污染 Desktop 的「未分组」列表；实际发消息后若项目路径已注册为 Desktop 工作区，会自动归组到对应工作区下（也可在插件设置中开启「自动创建工作区」）。
- **DSH 预设（Agent Preset）挂载与选择**：新建/恢复会话自动挂载 DSH 预设；在发出第一条消息前支持通过 ACP `configOptions`（`agent_preset`）或 `/preset` 切换预设，首轮开始后按 DSH 规则自动隐藏并锁定。
- **智能体团队协作（`agent_team` 与 `/team`）**：将 DSH `ctx.agentTeams` 映射为 ACP `configOptions` 开关（`Off` / `On`）与 `/team [on|off]` 斜杠命令，支持对话前及对话中随时切换，并与 DSH Desktop 双向同步 `team/mode` 状态。
- **Mode 模式切换 & 模型控制**：
  - 将 DSH `permissionPresets` + `planMode` 映射为 IDEA 模式切换（`Code` / `Plan` / `Read-Only` / `Full Access` / `Auto Review`），双向同步 `current_mode_update`；
  - 通过 `configOptions` 实时切换 Provider/Model 与 `reasoning_effort`。
- **Plan 任务清单 & 斜杠命令**：将 DSH `todo_write` 实时映射为 ACP `plan`；通过 `available_commands_update` 暴露 DSH 全部斜杠命令（如 `/compact`、`/plan`、`/goal` 以及 Desktop 插件命令与 `/preset`），在 IDEA 中直接本地执行。
- **增强型权限交互与用户提问 / 规划评审**：
  - `approval/request` 与 `user-questions/request` 均以 `{ prepend: true }` 优先挂载在 DSH Desktop 远端钩子之前：IDEA 发起的轮次（含其派生的子 Agent）直接在 IDEA 弹出原生审批/选择框，Desktop 发起的轮次自动 `next()` 交回 Desktop UI，互不串台；
  - `approval/request` 携带工具详情/路径/Diff 预览，提供 4 档选项：`Allow once`、`Always allow (session)`、`Reject`、`Always reject (session)`；
  - `user-questions/request` 支持 `exit_plan_mode` 规划审批及单题/多题连续单选提问（`ask_user_question`）；**说明：由于 ACP 协议的 `session/request_permission` 本身只支持单选点选，若是 `multiSelect: true`（多选）的问题仍会通过 `next()` 回退到 DSH Desktop UI**。
- **JetBrains IDEA 内置 MCP（`jetbrains_air_ide`）原生兼容**：
  - 启动器自动采集并透传 IDEA 注入的 `AIR_*` / `IJ_*` / `JB_*` 环境变量与 `PATH`，使 Desktop 托管的 `jetbrains_air_ide` MCP 正常握手；
  - 采用 fail-soft 挂载策略，单个 MCP 异常绝不阻塞 IDEA 打开会话。
- **Stdout 纯净保护与协议抓包**：逐行过滤 stdout 防止第三方插件日志破坏 JSON-RPC 帧；支持 `--trace <file>` 双向记录协议帧便于联调。

## 快速上手

### 1. 安装本插件（三选一）

#### 方式 A：在 DSH Desktop 中安装本插件（推荐）

在 DeepSeek Harness Desktop 的 **插件管理** 界面中搜索并安装 `dsh-acp-idea`（或填写 `github:zyggood/dsh-acp-idea`）。安装后会在 Desktop 中自动启用环回桥接，无需任何额外配置。

> 说明：`desktop` profile 由 Electron 桌面应用独占管理，DSH CLI 会禁止 `dsh plugin --profile desktop add ...`（报错 `profile "desktop" is managed exclusively by the Electron application`）。

#### 方式 B：在 DSH Web CLI（`web` profile）中安装（无需启动 Desktop 桌面端）

`web` 是 DSH 官方内置的 profile 模板，纯 Node.js 运行并完整支持 Agent 预设与插件生态，首次运行 `dsh plugin --profile web ...` 时会自动初始化，无需手动创建：

```bash
# 安装到 web profile（启动 `dsh web` 时自动开启环回桥接）
dsh plugin --profile web add dsh-acp-idea
# GitHub 源：
dsh plugin --profile web add github:zyggood/dsh-acp-idea

# 启动无桌面 GUI 的 Web 运行时（自动暴露环回 ACP 桥接）
dsh web
```

#### 方式 C：独立 CLI 模式（`acp` profile，按需拉起、无需后台常驻）

当你不想常驻运行 Desktop 或 `dsh web`、希望由 IDEA 按需通过 stdio 拉起 `dsh --profile acp` 时，可以使用内置 `acp` profile。

> 说明：`acp` profile 默认禁用 `agent-preset-registry`，直接平铺挂载基础工具。在独立 `cli`/`desktop` 模式下传入 `--presets`（或 `--default-preset <id>`）即可开启 Agent Preset 预设选择，或直接使用 **DSH Desktop** / **DSH Web CLI（`dsh web`）**。

```bash
# 安装到 acp profile
dsh plugin --profile acp add dsh-acp-idea
# GitHub 源：
dsh plugin --profile acp add github:zyggood/dsh-acp-idea
```

> 也可直接全局安装启动器：`npm install -g dsh-acp-idea && dsh-acp-idea-setup --runtime cli`。

### 2. 一键写入 `~/.jetbrains/acp.json` 接入 IntelliJ IDEA

直接运行已安装插件目录中的配置脚本（在源码目录中也可运行 `node bin/setup-idea.mjs`）：

```bash
# Desktop 安装路径：先预览生成的配置（不写文件）
node ~/.dsh/profiles/desktop/node_modules/dsh-acp-idea/bin/setup-idea.mjs --dry-run

# 确认写入（如已有 acp.json 会自动备份，默认 --runtime auto 连接正在运行的 Desktop/Web 桥接）
node ~/.dsh/profiles/desktop/node_modules/dsh-acp-idea/bin/setup-idea.mjs

# Web CLI 安装路径（dsh web）：专连环回桥接（使用 --runtime auto 同样可用）
node ~/.dsh/profiles/web/node_modules/dsh-acp-idea/bin/setup-idea.mjs --runtime bridge

# 独立 CLI 安装路径（acp profile）：由 IDEA 按需拉起 `dsh --profile acp`
node ~/.dsh/profiles/acp/node_modules/dsh-acp-idea/bin/setup-idea.mjs --runtime cli

# 独立 CLI 安装路径（acp profile）并启用 Agent 预设
node ~/.dsh/profiles/acp/node_modules/dsh-acp-idea/bin/setup-idea.mjs --runtime cli --presets
```

### 在 `~/.jetbrains/acp.json` 中自定义 `acp` 模式（内置参数与 `--patch`）

独立 CLI（`acp`）模式下，可以直接在 `~/.jetbrains/acp.json` 的 `args` 中通过内置参数和/或可重复传入的 `--patch` Cordis YAML 补丁覆盖默认行为：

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

常用参数说明：

- `--runtime cli` / `--profile <name>`：以 stdio 模式拉起独立 `dsh` 进程，并指定 profile（默认 `acp`）。
- `--provider <id>` / `--model <id>`：新会话的默认 LLM Provider 与模型。
- `--permission-mode <preset>`：新会话的默认权限模式（`read-only` | `workspace-write` | `danger-full-access` | `auto`）。
- `--mask-dsh-tools <mode>`：IDEA MCP 就绪时屏蔽重叠的 DSH 内置工具（`off` | `file-io` | `file-and-search`）。
- `--presets` / `--no-presets` / `--default-preset <id>`：在独立 `cli`/`desktop` 模式下启用/关闭 Agent 预设（`standard` / `chat` / `ptc` / `minimal` / `cordis`），自动完成 host/preset 工具拆分并加载 `@deepseek-ai/dsh-web-app/presets/*.patch.yml`（默认 `standard`）。支持 `DSH_ACP_IDEA_PRESETS` / `DSH_ACP_IDEA_DEFAULT_PRESET` 环境变量，兼容 npm CLI 与 Desktop `app.asar` 自动发现；未找到预设声明且未提供 `--patch` 时自动 fail-open 保留宿主工具。
- `--auth` / `--login`（可选 `--dsh-home <path>`）：交互式配置 `DEEPSEEK_API_KEY` 并写入 `$DSH_HOME/.credentials.yaml`（`version: 1` `refs:` 结构，POSIX 下权限 `0600`），用于 ACP Terminal Auth 登录。
- `--patch <path>`：在 profile 配置层之上叠加额外 Cordis YAML 补丁（可重复传入），用于自定义 Provider/模型、系统提示词、插件开关或工具增减。
- `--trace <file>`：可选，双向记录 JSON-RPC 协议帧便于联调排障。

更多 `setup-idea.mjs` 示例：

```bash
# 指定运行时模式：auto（默认，优先连活 Desktop/Web 桥接）| bridge（专连环回桥接）
node ~/.dsh/profiles/desktop/node_modules/dsh-acp-idea/bin/setup-idea.mjs --runtime bridge

# 开启协议抓包日志便于联调
node ~/.dsh/profiles/desktop/node_modules/dsh-acp-idea/bin/setup-idea.mjs --trace ./acp-trace.log
```

完成后在 IntelliJ IDEA 打开 **AI Chat** 工具窗口，即可选择 **DeepSeek Harness (IDEA)** 开始使用。

## 测试与验证

```bash
# 运行单元测试 + 插件展示资源规范校验
npm test

# 运行真实 DSH Cordis 运行时端到端 ACP 协议集成测试
npm run test:integration

# 运行真实本机 dsh CLI 子进程握手烟雾测试（含 stdout 纯净保护验证）
npm run test:live

# 全部运行
npm run test:all
```

## 兼容性说明

- **JetBrains IntelliJ IDEA（及同代 JetBrains IDE）**：
  - 需 **2025.3+** 且启用 JetBrains AI Assistant / AI Chat（原生支持 `~/.jetbrains/acp.json` 自定义 ACP Agent）。
  - **2026.3+** 进一步支持内置 MCP Server（`jetbrains_air_ide`）的工具暴露模式配置（Router-only / 直出 / 混合，本插件均已自适应）。
- **Node.js**：需 `>= 22.0.0`（`setup-idea.mjs` 会自动检测并在系统存在多版本 Node 时选择 `>= 22` 的可执行文件）。
- **DSH**：同时兼容 **DSH `0.2.x`**（如 `0.2.1-rc.3`）、**DSH `0.3.x`** 与 **DSH `0.4.0-rc.1+`**（已验证至 `0.4.0-rc.1`）：
  - 运行时自动探测 `agent.model`（`0.3.0+` 原生模型句柄 + 1 参 `installModelSelection(agentCtx)`）与 `0.2.x` 的 2 参 `installModelSelection(agentCtx, ref)`。
  - 使用 `brandString` 替代已移除的 `ReasoningEffortId`，并在 `session/new` 中优先用 `ctx.fs.resolve/processPath` 规范化 `cwd`。
  - `initialize` 中的图片能力探测带 3 秒超时保护，避免模型列表网络慢导致 IDEA 启动卡死。
- **`@agentclientprotocol/sdk`**：优先从当前宿主 DSH 解析并支持 `1.4.0`（`agent()` 路由 API），同时兼容仅提供 `AgentSideConnection` 的旧版 SDK（自动回退）。

## Phase 2 路线图

- 基于 IDEA `clientCapabilities.fs` 的 `fs/read_text_file`（读取未保存编辑器缓冲）与 `fs/write_text_file`（走 IDEA VFS / Undo / Local History）代理层。
- 基于 IDEA `clientCapabilities.terminal` 的内嵌终端执行与实时流输出。

## DSH Plugin 收录声明

本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。
