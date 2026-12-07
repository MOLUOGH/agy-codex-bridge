# Agent 安装与迁移指南

适用于 Antigravity、OpenAI Codex、Claude Code 以及其他可以运行本地终端命令的 Agent。安装过程**零第三方依赖**（无需 `npm install`、无需 Python），安装脚本本身不发送任何外部网络请求（运行期默认每 12 小时只读检查一次 GitHub Releases 新版本，可在「设置 -> 关于与更新」中关闭），也不修改 Antigravity 客户端安装包。

## 已下载项目安装

1. 确认项目根目录包含 `plugin.json`（`name` 为 `agy-codex-bridge`）及 `package.json`。
2. 在项目根目录执行统一安装入口：
   - **Windows (PowerShell)**：`powershell -NoProfile -ExecutionPolicy Bypass -File ./install.ps1`
   - **macOS / Linux**：`sh ./install.sh`
   - **可选参数**：
     - `--claude`（或 `--with-claude`）：显式在 `~/.claude.json` 中写入 `mcpServers.codex_bridge`（默认在检测到本机存在 `~/.claude.json`、`~/.claude` 目录或 `PATH` 中的 `claude` 命令时自动配置；未检测到时绝不凭空创建 `~/.claude.json`）。
     - `--skip-claude`：跳过 Claude Code 配置同步。
     - `--claude-config <path>`：指定自定义 Claude 配置文件路径。
     - `--skip-codex`：跳过 `~/.codex/config.toml` 配置同步。
     - `--no-auto-allow-mcp`：关闭本地只读/回执类 MCP 工具免确认规则预写（注：即使开启免确认，`ask_codex` 在 `sandbox: "workspace-write"` 写工作区模式下也**始终强制弹窗交由用户审批**，绝不静默放行写操作）。
3. 安装器优先检测系统已有 Node.js（`>= 22.13`，内置 `node:sqlite`），若未安装则自动回退到 Antigravity 自带运行环境（`Antigravity.exe` + `ELECTRON_RUN_AS_NODE=1` / `agy-node`；Windows 下若客户端安装在 `D:` 等自定义路径，会自动探测运行中的 `Antigravity.exe` / `language_server` 进程与注册表 `Uninstall` 项）。
4. 安装器会自动完成多端配置：
   - **Antigravity 端**：安装到 `~/.gemini/config/plugins/agy-codex-bridge` 并在 `~/.gemini/config/config.json` 中启用插件（含后台 Sidecar 投递器、支持中英双语切换与一键 Ping 的左侧栏全局控制台 + 对话右侧栏 Web UI、`PreInvocation` 绑定码 Hook + `Stop` 防忘交卷兜底 Hook + 安全感知的 `PreToolUse` Hook，以及 `submit_result` / `report_progress` / `notify_codex` / `ask_codex` / `read_attachment` / `get_notification` / `get_status` MCP 服务）。若在运行中的 Antigravity 会话内执行安装，还会自动调用本地 `RefreshMcpServers` 在线刷新 `agy-codex-bridge_bridge`。
   - **OpenAI Codex 端**：无损更新 `~/.codex/config.toml` 中的 `[mcp_servers.codex_bridge]` 段落，保留其他全部配置与注释。
   - **Claude Code 端（可选横向兼容）**：当本机已安装 Claude Code（或传入 `--claude`）时，原子化无损更新 `~/.claude.json` 中的 `mcpServers.codex_bridge`（注入 `AGY_BRIDGE_CLIENT="claude-code"` 以区分来源徽章），保留全部其他字段与其他 MCP Server；若 `~/.claude.json` 存在语法损坏，安装器会立即报错中止并**绝不覆盖原文件**。
5. 核对 `~/.gemini/config/plugins/agy-codex-bridge/.agy-install.json` 生成成功，并运行 `./install.ps1 --doctor`（或 `./install.sh --doctor`，也可运行 `scripts/bridge.mjs ping` 执行 `< 3s` 四跳连通性测试）核对环境自检结果。**切勿强制关闭或重启正在承载当前会话的 Antigravity 客户端**；同时提醒用户：**首次安装插件后，请在 Codex 中新建一条对话（或重开 Codex / Claude Code 会话）以加载刚写入配置文件的 `codex_bridge` 工具**。

## 可以直接复制给 Agent 的安装提示词

> 请帮我安装 Agy Codex Bridge：https://github.com/MOLUOGH/agy-codex-bridge 。先阅读 `README.md` 和 `docs/INSTALL_AGENT.md`，使用项目自带的 `./install.ps1`（Windows）或 `./install.sh`（macOS / Linux）一键安装器，优先复用已有 Node.js >= 22.13 或 Antigravity 自带运行环境。保留我原有的所有插件、账户、权限与聊天记录，不要关闭或重启正在运行的客户端。安装后运行 `doctor` 核对状态，并提醒我在 Codex（或 Claude Code）中新建对话后再粘贴配对指令。

## 卸载

- **Windows**：`powershell -NoProfile -ExecutionPolicy Bypass -File ./uninstall.ps1`
- **macOS / Linux**：`sh ./uninstall.sh`
- 默认清理 `~/.gemini/antigravity/plugin_data/agy-codex-bridge` 插件数据库与托管附件目录、移除本插件注册的本地 MCP 允许项，并无损移除 `~/.codex/config.toml` 与 `~/.claude.json` 中归属本插件的 `codex_bridge` 条目（传入 `--keep-settings` 可保留绑定关系与历史任务记录，传入 `--claude` / `--skip-claude` / `--claude-config <path>` 或 `--skip-codex` 可显式指定或跳过对应端配置清理；若用户配置文件本身存在语法损坏，卸载器会保留原文件不作修改并继续完成插件目录清理）。原生聊天记录与其他配置始终完整保留。
