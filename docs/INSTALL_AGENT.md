# Agent 安装与迁移指南

适用于 Antigravity、Codex 以及其他可以运行本地终端命令的 Agent。安装过程**零第三方依赖**（无需 `npm install`、无需 Python），安装脚本本身不发送任何外部网络请求（运行期默认每 12 小时只读检查一次 GitHub Releases 新版本，可在「设置 -> 关于与更新」中关闭），也不修改 Antigravity 客户端安装包。

## 已下载项目安装

1. 确认项目根目录包含 `plugin.json`（`name` 为 `agy-codex-bridge`）及 `package.json`。
2. 在项目根目录执行统一安装入口：
   - **Windows (PowerShell)**：`powershell -NoProfile -ExecutionPolicy Bypass -File ./install.ps1`
   - **macOS / Linux**：`sh ./install.sh`
   - *可选参数*：默认会为本插件自身的 `agy-codex-bridge_bridge`（`submit_result`、`report_progress`、`notify_codex`、`get_notification`、`get_status`）预写本地 MCP 免确认规则并启用专属 `PreToolUse` 免确认 Hook，确保即使客户端已打开，首单回传与主动通知也全程无人值守；如需关闭可追加 `--no-auto-allow-mcp`。
3. 安装器优先检测系统已有 Node.js（`>= 22.13`，内置 `node:sqlite`），若未安装则自动回退到 Antigravity 自带运行环境（`Antigravity.exe` + `ELECTRON_RUN_AS_NODE=1` / `agy-node`；Windows 下若客户端安装在 `D:` 等自定义路径，会自动探测运行中的 `Antigravity.exe` / `language_server` 进程与注册表 `Uninstall` 项）。
4. 安装器会自动完成双端配置：
   - **Antigravity 端**：安装到 `~/.gemini/config/plugins/agy-codex-bridge` 并在 `~/.gemini/config/config.json` 中启用插件（含后台 Sidecar 投递器、左侧栏全局控制台 Sidebar UI + 对话右侧栏 Aux Pane Web UI、`PreInvocation` 绑定码 Hook + `Stop` 防忘交卷兜底 Hook，以及 `submit_result` / `report_progress` / `notify_codex` / `get_notification` / `get_status` MCP 服务）。若在运行中的 Antigravity 会话内执行安装，还会自动调用本地 `RefreshMcpServers` 在线刷新 `agy-codex-bridge_bridge`。若检测到早期临时原型配置（如 `sidecars/codex-bridge`、`hooks.json` 中的 `codex-bridge-bind` 及旧版 `bridge.sqlite3`），会自动迁移历史记录与已绑定会话并清理临时配置。
   - **Codex 端**：无损更新 `~/.codex/config.toml` 中的 `[mcp_servers.codex_bridge]` 段落，保留其他全部配置与注释（如仅需安装 Antigravity 端可传 `--skip-codex`）。
5. 核对 `~/.gemini/config/plugins/agy-codex-bridge/.agy-install.json` 生成成功，并运行 `./install.ps1 --doctor`（或 `./install.sh --doctor` / `scripts/bridge.mjs doctor`）核对双端环境自检结果。**切勿强制关闭或重启正在承载当前会话的 Antigravity 客户端**；如当前窗口顶部右侧「`+`」菜单尚未列出 `Codex Bridge` 面板，提醒用户在当前任务结束后重开客户端即可。同时务必提醒用户：**首次安装插件后，请在 Codex 中新建一条对话（或重开 Codex）以加载刚写入 `config.toml` 的 `codex_bridge` 工具**。

## 可以直接复制给 Agent 的安装提示词

> 请帮我安装 Agy Codex Bridge：https://github.com/MOLUOGH/agy-codex-bridge 。先阅读 `README.md` 和 `docs/INSTALL_AGENT.md`，使用项目自带的 `./install.ps1`（Windows）或 `./install.sh`（macOS / Linux）一键双端安装器，优先复用已有 Node.js >= 22.13 或 Antigravity 自带运行环境。保留我原有的所有插件、账户、权限与聊天记录，不要关闭或重启正在运行的客户端。安装后运行 `doctor` 核对状态，并提醒我在 Codex 中新建一条对话后再粘贴配对指令。

## 卸载

- **Windows**：`powershell -NoProfile -ExecutionPolicy Bypass -File ./uninstall.ps1`
- **macOS / Linux**：`sh ./uninstall.sh`
- 默认清理 `~/.gemini/antigravity/plugin_data/agy-codex-bridge` 插件数据库、移除本插件注册的本地 MCP 允许项，并移除 `~/.codex/config.toml` 中归属本插件的 `[mcp_servers.codex_bridge]`；传入 `--keep-settings` 可保留绑定关系与历史任务记录。原生聊天记录与其他插件始终完整保留。
