# `dsh-acp-idea-cli`

Self-contained `npx` launcher for [`dsh-acp-idea`](https://github.com/zyggood/dsh-acp-idea) and [DeepSeek Harness (`@deepseek-ai/dsh`)](https://www.npmjs.com/package/@deepseek-ai/dsh), designed for JetBrains IntelliJ IDEA and [ACP Registry](https://github.com/agentclientprotocol/registry) clients.

## Why a separate package?

- The core `dsh-acp-idea` plugin stays lightweight with zero heavy dependencies when installed inside DSH Desktop or `dsh web`.
- `dsh-acp-idea-cli` declares both `dsh-acp-idea` and `@deepseek-ai/dsh` as dependencies so `npx dsh-acp-idea-cli` runs out of the box in a clean environment with no pre-installed DSH runtime.

## Usage

```bash
npx -y dsh-acp-idea-cli
```

- If **DSH Desktop** (or `dsh web`) is running with `dsh-acp-idea` installed, it connects immediately over the local loopback bridge.
- Otherwise, it spawns the co-installed `@deepseek-ai/dsh` runtime with Agent Presets enabled by default (`--presets`). Pass `--no-presets` to disable presets, or pass any flag supported by `dsh-acp-idea`.

## 中文说明

`dsh-acp-idea-cli` 是面向 JetBrains IntelliJ IDEA 与 ACP Registry 的独立 `npx` 启动包：

- 保持主插件 `dsh-acp-idea` 零重依赖（安装到 DSH Desktop / `dsh web` 时不额外携带 `@deepseek-ai/dsh`）；
- 本包自带 `@deepseek-ai/dsh` 与 `dsh-acp-idea` 依赖，在干净环境下执行 `npx -y dsh-acp-idea-cli` 即可直接完成 ACP 握手与运行；
- 本机若已启动 DSH Desktop / `dsh web` 桥接则优先秒连，否则自动回退到随包安装的 `@deepseek-ai/dsh`，并默认启用 `--presets`（可通过 `--no-presets` 关闭）。
