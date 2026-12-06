# Agy Codex Bridge

[![CI](https://github.com/MOLUOGH/agy-codex-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/MOLUOGH/agy-codex-bridge/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

[中文文档](./README.md) | [English README](./README_EN.md) | [快速安装](#快速安装) | [核心特性](#核心特性) | [使用流程](#使用流程) | [Agent 安装指南](./docs/INSTALL_AGENT.md)

**Agy Codex Bridge** 是一个面向 **Antigravity 2.38+** 与 **OpenAI Codex (CLI / Desktop)** 的本地无屏（Screenless）桥接插件：采用**纯内置 Node.js 零第三方依赖**实现，支持 **Codex ⇄ Antigravity 双向协同（含多轮 FIFO 顺序排队派单 + 无需 `task_id` 的 `notify_codex` 三态独立上行通知）、Stop Hook 防忘交卷兜底、长任务自定义超时与实时阶段进度回传（`report_progress`）、一键「复制指令发给 Codex」一对一直连配对、左侧栏全局控制台（含运行设置与 SHA-256 热更新）+ 对话右侧栏（Aux Pane）双入口可视化面板**，并提供**一键双端安装/卸载器**。

---

## 界面预览

### 左侧栏全局控制台（Sidebar Console）

支持跨会话队列与三态通知监控、人类可读标题 + 所属工作区识别、点击任意任务或通知卡片展开完整正文与证据路径（一键复制）、一键清理历史记录，以及内置「设置 / 关于与更新」面板：

![Global Sidebar Console](./docs/images/sidebar-console.png)

### 对话右侧栏（Conversation Aux Pane）

支持单对话一对一隔离视图、首按钮一键「复制指令发给 Codex」（自动将本会话加入授权白名单并复制带标题、工作区与 `conversation_id` 的直连指令，不改动全局默认 `★`），并直接展示本对话自身的任务队列与上行通知：

<img src="./docs/images/conversation-aux-pane.png" alt="Conversation Aux Pane" width="480" />

---

## 快速安装

> 环境要求：先安装并启动过一次 Antigravity。安装器优先复用本机 Node.js `>= 22.13`，未安装时自动回退到客户端自带运行环境（`Antigravity.exe` / `agy-node`，Windows 下支持自动探测 `D:` 等自定义盘符进程与注册表安装路径），**无需 `npm install`、无需 Python 或管理员权限**。

### 方式一：发给 Agent 自动安装（推荐）

将下面这段提示词直接发给 Antigravity（推荐，支持当场热刷新工具）或 Codex，即可自动完成双端安装：

> 请帮我安装 Agy Codex Bridge：https://github.com/MOLUOGH/agy-codex-bridge 。先阅读 README.md 和 docs/INSTALL_AGENT.md，使用项目自带的 `./install.ps1`（Windows）或 `./install.sh`（macOS / Linux）一键双端安装器，优先复用已有 Node.js >= 22.13 或 Antigravity 自带运行环境。保留其他插件、账户设置、权限与聊天记录，不要强制退出当前客户端。安装后运行 `doctor` 核对版本与双端环境，并提醒我在 Codex 中新建一条对话以加载 `codex_bridge` 工具。

详细步骤见 [Agent 安装指南](./docs/INSTALL_AGENT.md)。

### 方式二：下载 Release `.zip` 或命令行安装（`install.ps1` / `install.sh`）

从 [Releases](https://github.com/MOLUOGH/agy-codex-bridge/releases) 下载最新 `agy-codex-bridge-v*.zip` 解压（无需安装 Git），或克隆仓库后在项目目录运行：

```powershell
# Windows (PowerShell)
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
```

```sh
# macOS / Linux
sh ./install.sh
```

> - **新手必读提示**：首次安装插件后，请在 Codex 中新建一条对话（或重开 Codex）以加载刚写入 `config.toml` 的 `codex_bridge` 工具。
> - **环境自检 (`doctor`)**：安装后可在左侧栏 **Codex Bridge -> 设置 -> 环境自检 (Doctor)** 查看六项连通诊断，或运行 `powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 --doctor` / `sh ./install.sh --doctor`（无独立 `node` 亦可自动复用客户端运行环境；已有 `node` 时也可直接运行 `node ~/.gemini/config/plugins/agy-codex-bridge/scripts/bridge.mjs doctor`）。
> - 如需关闭本地 `agy-codex-bridge_bridge` MCP 免确认规则预写，可在安装命令末尾追加 `--no-auto-allow-mcp`。

---

## 核心特性

1. **纯内置 Node 零依赖运行**
   - 完全基于 Node.js `>= 22.13` 原生内置模块（`node:sqlite` WAL 模式、`node:http`、`node:crypto`、`node:child_process`），**无需 `npm install`、无需 `node_modules`、无需安装 Python**。
   - 若本机未安装独立 Node.js，安装器自动复用 Antigravity 自带运行环境（`Antigravity.exe` `ELECTRON_RUN_AS_NODE=1` / `agy-node`）。
2. **「防忘交卷」自动兜底（Stop Hook 守门员）**
   - 内置轻量 `Stop` Hook：仅当检测到「当前对话存在待回传的桥接任务 + 所有后台任务/子代理已空闲（`fullyIdle: true`）+ 模型未调用 `submit_result` 便准备结束回合」时，自动拦截并提醒模型交回结果（每单最多提醒一次，绝不死循环，也不干扰后台异步任务等待）。
3. **长任务防误判超时 + 防插队挂起 + 阶段进度回传（`report_progress`）**
   - `send_task` 支持按单传入自定义 `timeout_seconds`（`10..86400` 秒，默认 `900` 秒 / 15 分钟）。
   - 若长任务超时进入 `result_timeout`，**当前对话队列自动挂起而不放行下一条任务插队**，直至迟到的 `submit_result` / `report_progress` 恢复或手动调用 `cancel_task`，彻底杜绝长耗时测试/跨文件重构中途被后续排队任务冲撞。
   - Antigravity 侧新增可选工具 `report_progress`：长任务中途可随时向信箱写入阶段进度（如 `"第 2/4 步：已完成单元验证"` + 百分比），**自动续期超时窗口**，Codex 轮询 `get_result` 与面板均可实时查看进度。
4. **一对一精准配对（免改全局默认 `★`）+ 授权白名单保护**
   - 在任意对话右侧栏或左侧全局面板会话行点击主按钮 **「复制指令发给 Codex」**，即可自动将该对话登记入收信白名单（不惊动全局默认 `★`），并复制包含 **人类可读对话标题 + 可选会话备注 + 所属工作区名称/路径 + 精确 `conversation_id` UUID** 的指令；粘给目标 Codex 窗口即可一对一定向连通。
   - 只有登记在「已授权白名单」中的会话才允许接收任务或通知，防止 Codex 误持旧会话 UUID 往无关聊天塞消息；点击 **「移除本会话授权」** 即可随时吊销。
5. **独立上行通知（`notify_codex`）与三态诚实追踪（v0.4.0 新增）**
   - Antigravity **无需已有 `task_id`**，即可调用 `notify_codex` 向已授权绑定的 Codex 聊天发送独立消息，附上摘要（`summary`）、正文（`message`）与证据路径列表（`evidence_paths`），并返回可查询的 `message_id`。
   - **空闲唤醒与忙碌顺延**：绑定了本地 `codex_thread_id` 时，自动调用 `codex queue --thread <id> --message ... --resume`：
     - **目标聊天正在工作时**：消息排入该会话输入队列，**在当前回合结束、下一次可接收输入时自动出队送达并触发新一轮处理**；
     - **目标聊天空闲时**：尝试通过 `--resume` 请求本地 daemon 唤醒处理；若当前宿主（如 Windows 桌面端 `stdio` 模式 `app-server`）无本地 daemon 套接字无法跨进程直接唤醒，或当前绑定为仅保存/轮询模式（`poll_only`），则**如实报告状态与原因说明，绝不虚报“已送达聊天”**。
   - **严格区分三态**：`saved`（**已保存**）→ `delivered_to_chat`（**已送达聊天**）→ `processed_by_codex`（**Codex 已处理**），自动结合 Codex 本地队列/回合状态投影与 MCP `get_notifications` / `ack_notification` 单调推进。
6. **双入口可视化面板 + 运行设置与一键热更新**
   - **左侧导航栏 `Codex Bridge`（`SIDECAR_UI_ENTRYPOINT_SIDEBAR`）**：提供 **「控制台」** 与 **「设置」** 双标签页——控制台支持 0 会话三步动画引导、全屏管理已授权会话、三态上行通知与跨会话任务队列（点击任意卡片**展开完整正文与证据路径**）；设置页提供在线超时与安全开关、**「环境自检 (Doctor)」** 六项一键诊断，以及 **「关于与更新」**（Stable / Beta 渠道切换、GitHub Releases 检查更新、SHA-256 完整性校验与空闲免重启热更新）。
   - **对话右上角 `+ -> Codex Bridge`（`SIDECAR_UI_ENTRYPOINT_AUX_PANE`）**：严格按当前对话隔离——未配对对话绝不泄露其他会话的任务或通知；已配对授权对话直接展示本会话自身的任务队列、历史记录与上行通知，并附带防溢出的 `?` 授权与默认兜底说明提示。
7. **首次回传免弹窗（无人值守就绪）+ 一键双端安装/无痕卸载**
   - 安装器默认仅针对本插件自身的 `agy-codex-bridge_bridge`（`submit_result`、`report_progress`、`notify_codex`、`get_notification`、`get_status`）预写入本地最小权限允许规则并启用本插件专属 `PreToolUse` 免确认守卫（可通过 `--no-auto-allow-mcp` 一键关闭），**即使安装时 Antigravity 已在运行，装完第一单也可立即全程无人值守免点 Allow**。
   - 自动同步 Antigravity 插件（在客户端内执行时自动在线刷新 `agy-codex-bridge_bridge` MCP）与 `~/.codex/config.toml` 的 `[mcp_servers.codex_bridge]`，无损保留原有配置、注释与其他插件。

---

## 使用流程

### 1. 配对或绑定目标 Antigravity 会话

- **方式 A（一对一定向直连，日常多窗口首选）**：在目标 Antigravity 对话右上角 `+ -> Codex Bridge` 点击蓝色主按钮 **「复制指令发给 Codex」**，粘贴发送给对应的 Codex 聊天——自动完成本会话白名单授权并建立一对一收发通道，无需改动全局默认 `★`。
- **方式 B（设为默认兜底会话，可选）**：点击面板末尾次级按钮 **「设为默认绑定会话」**，当旧脚本或调用方省略 `conversation_id` 时将兜底发往该会话。
- **方式 C（命令行无头环境备用）**：运行 `node ~/.gemini/config/plugins/agy-codex-bridge/scripts/bridge.mjs bind <conversation_uuid>`（或 `bind-code` 生成一次性口令 `Codex bridge bind <24-hex>` 在对话中发送完成校验）。

### 2. MCP 工具一览

Codex 侧（`codex_bridge` MCP Server）：

| 工具名 | 参数 | 说明 |
| --- | --- | --- |
| `send_task` | `prompt` (必填), `title?`, `conversation_id?`, `expected_conversation_id?`, `codex_thread_id?`, `timeout_seconds?` (`10..86400`), `wait_seconds?` (`0..30`) | 向默认或指定 UUID 的已授权 Antigravity 会话投递任务（支持多轮 FIFO 排队、自定义超时及顺带配对 `codex_thread_id`） |
| `get_result` | `task_id` (必填), `wait_seconds?` (`0..30`) | 查询队列位置、实时阶段进度（`progress` / `progress_percent`）与最终回执 |
| `bind_codex_chat` | `conversation_id?`, `codex_thread_id?`, `delivery_mode?` (`auto` \| `poll_only`), `codex_title?`, `codex_cwd?` | 将当前 Codex 聊天（如 `CODEX_THREAD_ID` 或仅轮询模式）授权绑定到指定 Antigravity 会话，开启 `notify_codex` 独立通知接收 |
| `get_notifications` | `conversation_id?`, `codex_thread_id?`, `status_filter?`, `limit?`, `mark_delivered?` | 拉取 Antigravity 发来的独立通知（默认自动推进为“已送达聊天”） |
| `ack_notification` | `message_id` (或 `notification_id`), `note?` | 标记某条独立通知为“Codex 已处理”并可附处理备注 |
| `get_notification` | `message_id` (或 `notification_id`), `wait_seconds?` (`0..30`) | 按消息 ID 查询单条独立通知的三态详情 |
| `get_status` | `limit?` (`1..50`), `status_filter?`, `conversation_id?` | 查询绑定会话（含标题、工作区与配对 Codex ID）、Sidecar 心跳、任务队列与通知概况 |
| `cancel_task` | `task_id?` 或 `cancel_all_queued?: true`, `conversation_id?`, `reason?` | 取消单条排队/执行中/超时挂起任务，或清空排队队列 |

Antigravity 侧（`agy-codex-bridge_bridge` MCP Server）：

| 工具名 | 参数 | 说明 |
| --- | --- | --- |
| `submit_result` | `task_id` (必填), `result` (必填) | 将当前桥接任务的最终完整答案写回给 Codex |
| `report_progress` | `task_id` (必填), `message` (必填), `percent?` (`0..100`), `extend_timeout_seconds?` | 回传长任务阶段进度并自动续期超时窗口 |
| `notify_codex` | `summary` (必填), `evidence_paths?` (`string[]`), `message?`, `title?`, `conversation_id?`, `codex_thread_id?`, `related_task_id?`, `wait_seconds?` | **无需 `task_id`**，向已授权绑定的 Codex 聊天发送独立通知并附摘要与证据路径（可选关联历史 `related_task_id`），返回可查询 `message_id` 与诚实三态 |
| `get_notification` | `message_id` (或 `notification_id`), `wait_seconds?` (`0..30`) | 按消息 ID 查询或短轮询通知的三态流转（`已保存` / `已送达聊天` / `Codex 已处理`） |
| `get_status` | `limit?`, `status_filter?`, `conversation_id?` | 查看桥接状态、最近任务与最近独立通知 |

---

## 安全与运行时范围披露

- **本地闭环与版本更新检查披露**：桥接任务与独立通知全程仅通过本机 SQLite 与 `127.0.0.1` 回环地址（`ANTIGRAVITY_SIDECAR_UI_TOKEN` 常量时间鉴权）流转，**零遥测、零云端中转**。「自动检查更新」**默认开启**（每 12 小时向 GitHub Releases `github.com/MOLUOGH/agy-codex-bridge` 发起一次只读版本查询，「空闲时自动安装更新」默认关闭；可在左侧栏 **「设置 -> 关于与更新」** 中随时一键关闭），更新安装包全程强制 SHA-256 校验。
- **不触碰客户端二进制与凭据**：绝不修改 `app.asar`，绝不读取、导出任何账户 OAuth / Refresh Token 或系统钥匙串密钥。
- **本地读写范围**：
  - 插件代码：`~/.gemini/config/plugins/agy-codex-bridge/`
  - 插件状态库：`~/.gemini/antigravity/plugin_data/agy-codex-bridge/bridge.sqlite3`
  - 插件启用与可选 MCP 允许项：`~/.gemini/config/config.json`（仅维护 `plugins["agy-codex-bridge"]` 与可选 `mcp(agy-codex-bridge_bridge/*)` 子项，卸载自动移除）
  - Codex MCP 配置：`~/.codex/config.toml`（仅维护 `[mcp_servers.codex_bridge]` 及其 `.env` 子表）
- **注册组件**：1 个 Sidecar（`agy-codex-bridge/bridge`，含 Sidebar + Aux Pane UI 与 `agentapi send-message` 本地派发器）、`PreInvocation`（绑定码校验）+ `Stop`（防忘交卷兜底）+ 可选 `PreToolUse`（本插件自身 `agy-codex-bridge_bridge` 免确认）Hook、双端 stdio MCP Server。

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
