# Agy Codex Bridge

[![CI](https://github.com/MOLUOGH/agy-codex-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/MOLUOGH/agy-codex-bridge/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

[中文文档](./README.md) | [English README](./README_EN.md) | [更新日志](./CHANGELOG.md) | [快速安装](#快速安装) | [核心特性](#核心特性) | [使用流程](#使用流程) | [Agent 安装指南](./docs/INSTALL_AGENT.md)

**Agy Codex Bridge** 是一个面向 **Antigravity 2.38+**、**OpenAI Codex (CLI / Desktop)** 与 **Claude Code** 的本地无屏（Screenless）对等桥接插件：采用**纯内置 Node.js（`>= 22.13` + `node:sqlite`）零第三方依赖**实现，支持 **Codex / Claude Code ⇄ Antigravity 双向对等协同（含多轮 FIFO 排队派单 `send_task`、Antigravity 反向对等委派 `ask_codex`、无需 `task_id` 的 `notify_codex` 三态独立通知）、超长文本自动落盘与 `read_attachment` 分片读取、中英双语（`auto` / `zh-CN` / `en`）可视化控制台 + 一键四跳连通测试（Ping）、Stop Hook 防忘交卷兜底、长任务实时阶段进度回传（`report_progress`）**，并提供**一键跨平台安装/卸载器**。

---

## 界面预览

### 左侧栏全局控制台（Sidebar Console）

支持中英双语实时切换、一键连通测试（Ping）、跨会话队列与三态通知监控、`ask_codex` 对等委派记录、大文本附件卡片（SHA-256 校验、全文展开与一键复制），以及内置「设置 / 环境自检 (Doctor) / 关于与更新」面板：

![Global Sidebar Console](./docs/images/sidebar-console.png)

### 对话右侧栏（Conversation Aux Pane）

支持单对话一对一隔离视图、一键复制 **Codex** 或 **Claude Code** 配对指令（自动将本会话加入授权白名单，不改动全局默认 `★`），并直接展示本对话自身的任务队列、上行通知、对等委派与产物附件：

<img src="./docs/images/conversation-aux-pane.png" alt="Conversation Aux Pane" width="480" />

---

## 快速安装

> 环境要求：先安装并启动过一次 Antigravity。安装器优先复用本机 Node.js `>= 22.13`，未安装时自动回退到客户端自带运行环境（`Antigravity.exe` / `agy-node`，Windows 下支持自动探测 `D:` 等自定义盘符进程与注册表安装路径），**无需 `npm install`、无需 Python 或管理员权限**。

### 方式一：发给 Agent 自动安装（推荐）

将下面这段提示词直接发给 Antigravity（推荐，支持当场热刷新工具）、Codex 或 Claude Code，即可自动完成安装：

> 请帮我安装 Agy Codex Bridge：https://github.com/MOLUOGH/agy-codex-bridge 。先阅读 README.md 和 docs/INSTALL_AGENT.md，使用项目自带的 `./install.ps1`（Windows）或 `./install.sh`（macOS / Linux）一键安装器，优先复用已有 Node.js >= 22.13 或 Antigravity 自带运行环境。保留其他插件、账户设置、权限与聊天记录，不要强制退出当前客户端。安装后运行 `doctor` 核对版本与环境，并提醒我在 Codex（或 Claude Code）中新建对话以加载 `codex_bridge` 工具。

详细步骤见 [Agent 安装指南](./docs/INSTALL_AGENT.md)。

### 方式二：下载 Release `.zip` 或命令行安装（`install.ps1` / `install.sh`）

从 [Releases](https://github.com/MOLUOGH/agy-codex-bridge/releases) 下载最新 `agy-codex-bridge-v*.zip` 解压（无需安装 Git），或克隆仓库后在项目目录运行：

```powershell
# Windows (PowerShell) — 自动探测 Codex 与已安装的 Claude Code
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1

# 显式启用或跳过 Claude Code 配置 (~/.claude.json)
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 --claude
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 --skip-claude
```

```sh
# macOS / Linux
sh ./install.sh
```

> - **新手必读提示**：首次安装插件后，请在 Codex 中新建一条对话（或重开 Codex / Claude Code 会话）以加载刚写入配置文件的 `codex_bridge` 工具。
> - **环境自检 (`doctor`) 与一键连通测试 (`ping`)**：可在面板右上角点击 **「⚡ 连通测试」**（`< 3s` 异步非阻塞只读检测 Sidecar SQLite、`agentapi`、Codex 与可选 Claude Code 四跳延迟），或在 **设置 -> 环境自检 (Doctor)** / 终端运行 `.\install.ps1 --doctor`、`sh ./install.sh --doctor`。
> - 如需关闭本地只读/回执类 MCP 免确认规则预写，可在安装命令末尾追加 `--no-auto-allow-mcp`。

---

## 核心特性

1. **纯内置 Node 零依赖跨平台运行**
   - 完全基于 Node.js `>= 22.13` 原生内置模块（`node:sqlite` WAL 模式、`node:http`、`node:crypto`、`node:child_process`），**无需 `npm install`、无需 `node_modules`、无需 Python**，完整兼容 Windows / macOS / Linux。
2. **中英双语 Web UI（`auto` / `zh-CN` / `en`）+ 面板内一键连通测试（v0.5.0 新增）**
   - 左侧全局控制台（`/sidebar`）与对话右侧栏（`/`）均支持 **跟随系统 (Auto) / 简体中文 / English** 实时切换并持久化至 SQLite，覆盖全部状态徽章、三态通知、三步 SVG 引导、设置项、自检报告及复制的一对一中/英文配对提示词。
   - 内置 `< 3s` 只读无损 **一键连通测试 (`POST /api/ping`)**，逐跳展示 `sidecar_db`、`agentapi`、`codex`（含已配对 `codex_thread_id` 会话库核验）与 `claude_code`（未安装时自动标记为已跳过，不影响 Codex 用户全绿通过）延迟与状态。
3. **对等反向委派（`ask_codex`，v0.5.0 新增）**
   - Antigravity 可直接调用 `ask_codex` 将代码审查、根因分析或子任务通过标准输入流式委派给本地 `codex exec`（彻底避开 Win32 32K 命令行上限）。
   - 支持 `session_mode`：`ephemeral`（**默认**，无副作用独立沙箱运行，绝不污染打开中的 Codex Desktop 聊天）、`fork`（基于 `codex_session_id` 或已配对 `codex_thread_id` 派生临时分支）、`new`（新建持久化会话）与 `resume`（续接已有会话）。
   - **安全分级免确认与防死循环守卫**：默认 `sandbox: "read-only"` 自动免确认放行，而 `sandbox: "workspace-write"` 强制交由用户审批（严禁 `danger-full-access`）；子进程自动注入 `-c mcp_servers.codex_bridge.enabled=false` 与 `AGY_BRIDGE_NO_RECURSE=1`，从根源阻断双 Agent 无限乒乓递归。
4. **超长载荷自动落盘 + 产物附件卡片（`read_attachment`，v0.5.0 新增）**
   - 当任务 `prompt > 32,000` 字符（上限提升至 `1,000,000`）或 `submit_result` / `notify_codex` / `ask_codex` 回复 `> 64,000` 字符（上限提升至 `2,000,000`）时，自动将完整 UTF-8 原文写入受管目录 `<pluginDataDir>/attachments/YYYY-MM/` 并记录 SHA-256、字节数、行数与首尾预览，数据库中保存紧凑无损信封与 `attachments` 元数据。
   - 双端均提供 `read_attachment` MCP 工具支持按行分页读取（`start_line` / `max_lines`）并强制校验路径包含关系与 SHA-256 完整性；Web UI 内置交互式**附件卡片**（支持展开加载全文、一键复制全文、复制路径与点击复制完整 SHA-256），清理历史记录时自动清理磁盘孤儿附件。
5. **Claude Code 横向兼容（v0.5.0 新增）**
   - 安装器支持自动探测本机 Claude Code（或通过 `--claude` / `--skip-claude` / `--claude-config <path>` 控制），原子化无损维护 `~/.claude.json` 中的 `mcpServers.codex_bridge`（若原文件 JSON 损坏则拒绝覆盖并安全报错）。
   - 任务与会话自动记录 `client_kind`（展示 `Codex → Agy` / `Claude Code → Agy` 徽章），面板同时提供 **「复制指令 · Codex」** 与 **「Claude」**（或 `⋯` 菜单内「复制 Claude Code 指令」，自动去除 Codex 专属 `CODEX_THREAD_ID` 模板词）。
6. **独立上行通知（`notify_codex`）三态追踪 + Stop Hook 防忘交卷 + 长任务进度续期（`report_progress`）**
   - 无需已有 `task_id` 即可调用 `notify_codex` 推送摘要与证据路径，严格区分 `saved`（已保存）→ `delivered_to_chat`（已送达聊天）→ `processed_by_codex`（Codex 已处理）。
   - 长任务超时自动暂停对应会话 FIFO 队列防止插队冲撞，`report_progress` 实时回传百分比并续期超时，Stop Hook 在回合空闲忘交卷时自动兜底提醒一次。

---

## 使用流程

### 1. 配对或绑定目标 Antigravity 会话

- **一对一定向直连（推荐）**：在目标 Antigravity 对话右上角 `+ -> Codex Bridge` 点击 **「复制指令 · Codex」**（或 **「Claude」**），粘贴发送给对应客户端聊天，即可建立一对一收发通道而不改动全局默认 `★`。
- **设为默认兜底会话（可选）**：打开会话卡片右上角 `⋯` 菜单点击 **「设为默认兜底会话」**，当调用方省略 `conversation_id` 时兜底发往该会话。

### 2. MCP 工具一览

Codex / Claude Code 侧（`codex_bridge` MCP Server）：

| 工具名 | 参数 | 说明 |
| --- | --- | --- |
| `send_task` | `prompt` (必填), `title?`, `conversation_id?`, `expected_conversation_id?`, `codex_thread_id?`, `client?`, `attachments?`, `timeout_seconds?` (`10..86400`, 默认 `1800` / 30 分钟), `wait_seconds?` (`0..30`) | 向已授权 Antigravity 会话投递任务（`>32K` 自动转存附件，支持多轮 FIFO 排队与来源归属） |
| `get_result` | `task_id` (必填), `wait_seconds?` (`0..30`) | 查询队列位置、实时进度（`progress` / `progress_percent`）、附件列表与最终回执 |
| `read_attachment` | `attachment_id` (必填), `start_line?`, `max_lines?` (`1..2000`), `verify_sha256?` | 按行分页读取受管大文本附件并校验 SHA-256 完整性 |
| `bind_codex_chat` | `conversation_id?`, `codex_thread_id?`, `delivery_mode?` (`auto` \| `poll_only`), `codex_title?`, `codex_cwd?`, `client?` | 绑定当前聊天至指定 Antigravity 会话以接收 `notify_codex` 独立通知 |
| `get_notifications` | `conversation_id?`, `codex_thread_id?`, `status_filter?`, `limit?`, `mark_delivered?` | 拉取 Antigravity 发来的独立通知 |
| `ack_notification` | `message_id` (或 `notification_id`), `note?` | 标记独立通知为 `processed_by_codex`（Codex 已处理） |
| `get_notification` | `message_id` (或 `notification_id`), `wait_seconds?` (`0..30`) | 按消息 ID 查询单条通知三态详情与附件 |
| `get_status` | `limit?` (`1..50`), `status_filter?`, `conversation_id?` | 查询绑定会话、Sidecar 心跳、任务队列、通知与 `ask_codex` 委派概况 |
| `cancel_task` | `task_id?` 或 `cancel_all_queued?: true`, `conversation_id?`, `reason?` | 取消单条任务或清空排队队列 |

Antigravity 侧（`agy-codex-bridge_bridge` MCP Server）：

| 工具名 | 参数 | 说明 |
| --- | --- | --- |
| `submit_result` | `task_id` (必填), `result` (必填), `attachments?` | 写回当前桥接任务的最终完整答案（`>64K` 自动转存无损附件） |
| `report_progress` | `task_id` (必填), `message` (必填), `percent?` (`0..100`), `extend_timeout_seconds?` | 回传长任务阶段进度并自动续期超时窗口 |
| `ask_codex` | `prompt` (必填), `title?`, `conversation_id?`, `session_mode?` (`ephemeral` \| `fork` \| `new` \| `resume`), `sandbox?` (`read-only` \| `workspace-write`), `cwd?`, `codex_session_id?`, `model?`, `timeout_seconds?` (`15..1800`) | 从 Antigravity 对等委派审查或任务给本地 `codex exec`（内置防递归死循环守卫） |
| `read_attachment` | `attachment_id` (必填), `start_line?`, `max_lines?` (`1..2000`), `verify_sha256?` | 按行分页读取大文本或产物附件 |
| `notify_codex` | `summary` (必填), `evidence_paths?`, `message?`, `title?`, `attachments?`, `conversation_id?`, `codex_thread_id?`, `related_task_id?`, `wait_seconds?` | **无需 `task_id`**，主动推送三态独立通知与证据附件 |
| `get_notification` | `message_id` (或 `notification_id`), `wait_seconds?` (`0..30`) | 查询单条独立通知的三态流转 |
| `get_status` | `limit?`, `status_filter?`, `conversation_id?` | 查看桥接状态、最近任务、独立通知与 `ask_codex` 记录 |

---

## 安全与运行时范围披露

- **本地闭环与受控边界**：桥接任务、对等委派、附件与通知全程仅通过本机 SQLite、受管 `attachments/` 目录（强制 `realpath` 边界与 SHA-256 校验，禁止任意宿主文件读取）及 `127.0.0.1` 回环地址（`ANTIGRAVITY_SIDECAR_UI_TOKEN` 常量时间鉴权）流转，**零遥测、零云端中转**。「自动检查更新」默认每 12 小时只读查询一次 GitHub Releases（可在「设置 -> 关于与更新」中随时关闭），安装包全程强制 SHA-256 校验。
- **不触碰客户端二进制与凭据**：绝不修改 `app.asar`，绝不读取、导出任何账户 OAuth / Refresh Token 或系统钥匙串密钥。
- **本地读写范围**：
  - 插件代码：`~/.gemini/config/plugins/agy-codex-bridge/`
  - 插件状态库与受管附件：`~/.gemini/antigravity/plugin_data/agy-codex-bridge/`（`bridge.sqlite3` 与 `attachments/`）
  - 插件启用与最小权限规则：`~/.gemini/config/config.json`（仅放行只读/回执类工具，绝不静态放行 `ask_codex` 写模式）
  - Codex MCP 配置：`~/.codex/config.toml`（`[mcp_servers.codex_bridge]`）
  - Claude Code MCP 配置（可选）：`~/.claude.json`（`mcpServers.codex_bridge`）

---

## 卸载

```powershell
# Windows
powershell -NoProfile -ExecutionPolicy Bypass -File ./uninstall.ps1

# 保留绑定记录与历史任务数据库
powershell -NoProfile -ExecutionPolicy Bypass -File ./uninstall.ps1 --keep-settings
```

```sh
# macOS / Linux
sh ./uninstall.sh
```

---

## 开发与测试

```powershell
node --test
```

## License

[MIT](./LICENSE)
