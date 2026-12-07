# Changelog / 版本更新日志

All notable changes to **Agy Codex Bridge** are documented in this file in both Simplified Chinese and English.

---

## [0.5.0]

### 简体中文

- **双语精简双面板 Web UI（`auto` / `zh-CN` / `en`）与主题回退加固**：
  - 全局侧边栏（`/sidebar`）与对话右侧栏（`/`）支持跟随系统、简体中文与 English 实时切换并持久化至 SQLite，同步覆盖配对提示词、三态通知徽章、自检报告与引导卡片。
  - **瘦身无冗余首屏布局**：精简顶部单行状态栏；已配对会话自动收起引导长文，改为 `#shortUuid` 一键复制徽章与 `⋯` 折叠操作菜单（底部边缘自动向上翻转）；左侧栏支持点击任意会话行直接过滤下方队列（带实时执行/排队计数徽章）；原四宫格统计框合并为带实时计数的胶囊过滤标签。
  - **深浅主题与 Windows 下拉框对比度修复**：在 `:root` 预置完整默认主题变量与 `color-mix` 自适应回退，并为全部 `<select>` / `<option>` 声明高对比度配色，修复 Windows Chromium 深色下拉菜单及独立渲染时的白底白字问题。
- **非阻塞一键四跳连通测试（`POST /api/ping` & `bridge.mjs ping`）**：
  - 全程基于异步 `spawn` 非阻塞只读探测 `sidecar_db`、`agentapi`、`codex`（含已配对 `codex_thread_id` 会话库核验）与 `claude_code`（未安装时优雅标记为已跳过，不影响纯 Codex 环境全绿通过），绝不阻塞 Sidecar HTTP 事件循环。
- **对等反向委派（`ask_codex`）**：
  - Antigravity 可直接调用 `ask_codex` 通过 UTF-8 标准输入流式委派代码审查或子任务给本地 `codex exec`（支持 `ephemeral` 默认无痕、`fork`、`new`、`resume`）。
  - 安全分级与防递归守卫：`read-only` 默认免确认放行，`workspace-write` 强制交由用户审批（严禁 `danger-full-access`）；自动注入 `AGY_BRIDGE_NO_RECURSE=1` 与项目受信检查下的 MCP 禁用参数，从根源阻断双 Agent 无限乒乓递归。
- **超长载荷自动落盘与受管附件卡片（`read_attachment`）**：
  - `prompt > 32,000` 字符（上限 `1,000,000`）与 `result` / `notify_codex` / `ask_codex` 回复 `> 64,000` 字符（上限 `2,000,000`）自动无损落盘至 `<pluginDataDir>/attachments/YYYY-MM/` 并校验 SHA-256；双端提供 `read_attachment` 按行/字符安全分页读取，Web UI 内置交互式附件卡片（支持 `>512KB` 全文展开/复制、路径复制与孤儿文件清理）。
- **Claude Code 横向兼容 + 默认任务超时提升至 30 分钟（`1800s`）**：
  - 安装器自动探测或通过 `--claude` / `--skip-claude` / `--claude-config` 原子化维护 `~/.claude.json` 中的 `mcpServers.codex_bridge`（损坏 JSON 严格拒绝覆盖），支持 `Codex → Agy` / `Claude Code → Agy` 来源徽章与专属配对指令；`send_task` 默认超时提升至 `1800s`（30 分钟）。
- **更贴心的热更新体验（单次预约空闲更新 + Markdown 更新说明 + 顶部提醒条）**：
  - 当队列仍有执行/排队任务时点击「立即更新」，除右下角固定悬浮 Toast 外，按钮下方直接展示当前忙碌计数并提供 **「⏱ 任务完成后自动更新本次版本」** 一键预约按钮（支持随时取消，任务清零后 3 秒内自动校验 SHA-256 并热重载，不改动全局自动更新开关）。
  - 内置纯 DOM（零 `innerHTML`）安全 Markdown 渲染器排版展示更新说明，并在检测到新版本时于控制台与右侧栏顶部展示可关闭的快捷更新提醒条。

### English

- **Decluttered Bilingual Dual-Pane Web UI (`auto` / `zh-CN` / `en`) & Theme Hardening**:
  - Instant switching between **System Default (Auto)**, **简体中文**, and **English** persisted in SQLite across the Global Sidebar Console (`/sidebar`), Conversation Aux Pane (`/`), diagnostics, and 1-to-1 pairing prompts.
  - **Streamlined Above-the-Fold Layout**: Single-line header, clickable `#shortUuid` copy badges, viewport-aware `⋯` overflow menus, click-to-filter session rows with live `run / queue` badges, and count-bearing filter pills replacing the 4-column stat grid.
  - **Theme Fallback & Windows `<select>` Contrast Fix**: Complete `:root` CSS custom property defaults, `color-mix` adaptive accents, and explicit `<select>` / `<option>` dark styling eliminate white-on-white dropdowns and standalone light-background flashes.
- **Non-Blocking 4-Hop Connectivity Ping (`POST /api/ping` & `bridge.mjs ping`)**:
  - Async `spawn`-based read-only latency check across `sidecar_db`, `agentapi`, `codex` (including paired thread lookup), and `claude_code` (cleanly marked `Skipped` when not installed), never blocking the Sidecar HTTP event loop.
- **Symmetric Peer Delegation (`ask_codex`)**:
  - Stream prompts over UTF-8 stdin from Antigravity to `codex exec` (`ephemeral` default, `fork`, `new`, `resume`) with `read-only` vs user-approved `workspace-write` sandboxing and anti-recursion guards (`AGY_BRIDGE_NO_RECURSE=1`).
- **Automatic Large-Payload Offloading & Attachment Cards (`read_attachment`)**:
  - Losslessly offloads prompts `> 32K` chars (up to `1M`) and results/notifications/`ask_codex` replies `> 64K` chars (up to `2M`) to SHA-256 verified files under `<pluginDataDir>/attachments/YYYY-MM/`, with line/char-paginated `read_attachment`, interactive Web UI Attachment Cards (`>512KB` full-content support), and automatic orphan cleanup.
- **Claude Code Compatibility & 30-Minute (`1800s`) Default Task Timeout**:
  - Auto-detects Claude Code (`~/.claude.json`) or accepts `--claude` / `--skip-claude` / `--claude-config` installer & uninstaller flags with atomic `mcpServers.codex_bridge` registration (refusing to overwrite corrupt JSON), `client_kind` attribution badges, dedicated Claude Code pairing prompts, and an `1800s` (30 min) default `send_task` timeout.
- **Seamless In-App Update UX (One-Shot Queue-When-Idle + Safe Markdown Notes + Top Banner)**:
  - Clicking **Install Update** while bridge tasks are active/queued shows exact busy counts inline with a one-click **`⏱ Update Once Tasks Finish`** scheduler (`POST /api/updates/queue-idle`, cancellable anytime, auto-installing within 3s of idle without changing global auto-update settings), pure-DOM (`0` `innerHTML`) formatted Markdown release notes, a dismissible top new-version banner, and a fixed bottom-right floating toast.

---

## [0.5.0-beta.2]

### 简体中文

- **单次预约「任务完成后自动更新本次版本」（`POST /api/updates/queue-idle`）**：
  - 当队列仍有执行中或排队中任务时点击「立即更新」，除了右下角固定悬浮提示外，按钮下方会直接展示当前执行/排队任务数量，并提供 **「⏱ 任务完成后自动更新本次版本」** 一键预约按钮（支持随时取消预约，任务清零后 3 秒内自动完成 SHA-256 校验与热重载，无需二次手动点击，也不改动全局自动更新开关）。
- **更新说明安全 Markdown 排版渲染**：
  - 基于纯 DOM 节点构建（零 `innerHTML`）将 GitHub Release Notes 中的标题、嵌套列表、加粗、行内代码胶囊与安全链接格式化展示，告别原始 Markdown 符号直出。
- **新版本顶部提醒横条 + 固定右下角悬浮 Toast**：
  - 后台自动检测或手动检测到新版本时，在控制台与右侧面板顶部展示可关闭的 `🎉 发现新版本` 快捷提醒条（支持一键跳转查看或安装），并将全局状态提示改为 `position: fixed` 右下角悬浮气泡，页面滚动到底部也清晰可见。

### English

- **One-Shot "Update Once Tasks Finish" Scheduling (`POST /api/updates/queue-idle`)**:
  - Clicking **Install Update** while bridge tasks are active/queued now displays exact active/queued counts inline right below the button alongside a floating bottom-right toast, with a one-click **`⏱ Update Once Tasks Finish`** scheduler (cancellable anytime; automatically verifies SHA-256 and hot-reloads as soon as tasks finish without altering global auto-update preferences).
- **Safe Rich Markdown Rendering for Release Notes**:
  - Pure-DOM (`0` `innerHTML`) Markdown formatter rendering headings, nested bullet lists, bold labels, inline `code` pills, and verified GitHub links inside the update card.
- **Top New-Version Notification Banner & Fixed Floating Toast**:
  - Surfaces a dismissible top update banner across Console and Aux Pane whenever background or manual checks detect a new release, and anchors `#feedback-toast` as a fixed bottom-right floating notification visible at any scroll offset.

---

## [0.5.0-beta.1]

### 简体中文

- **双语精简双面板 Web UI（`auto` / `zh-CN` / `en`）**：
  - 全局侧边栏（`/sidebar`）与对话右侧栏（`/`）支持跟随系统、简体中文与 English 实时切换（持久化至 SQLite），并同步翻译配对提示词、三态通知徽章、诊断报告与引导卡片。
  - **瘦身无冗余布局**：精简顶部单行状态栏；已配对会话自动收起引导长文，改为 `#shortUuid` 一键复制徽章与 `⋯` 折叠操作菜单；左侧栏支持点击任意会话行直接过滤下方队列（带实时执行/排队计数徽章）；原四宫格统计框合并为带实时计数的胶囊过滤标签，首屏直达任务与产物卡片。
  - **Windows Chromium 深色下拉菜单修复**：为 `:root` 与全部 `<select>` / `<option>` 显式声明 `color-scheme: dark` 与深色高对比度背景/前景色，彻底修复深色主题下原生下拉选项白底白字不可见问题。
- **非阻塞一键四跳连通测试（`POST /api/ping` & `bridge.mjs ping`）**：
  - 全程基于异步 `spawn` 非阻塞探测 `sidecar_db`、`agentapi`、`codex`（含已配对 `codex_thread_id` 本地会话库核验）与 `claude_code`（未安装时优雅标记为已跳过，不影响纯 Codex 环境全绿通过），绝不阻塞 Sidecar HTTP 事件循环。
- **对等反向委派（`ask_codex`）**：
  - Antigravity 可直接调用 `ask_codex` 通过 UTF-8 标准输入流式委派代码审查或子任务给本地 `codex exec`（支持 `ephemeral` 默认无痕、`fork`、`new`、`resume`）。
  - 安全分级与防递归守卫：`read-only` 默认免确认放行，`workspace-write` 强制交由用户审批（严禁 `danger-full-access`）；自动注入 `-c mcp_servers.codex_bridge.enabled=false` 与 `AGY_BRIDGE_NO_RECURSE=1` 阻断双 Agent 死循环。
- **超长载荷自动落盘与受管附件卡片（`read_attachment`）**：
  - `prompt > 32,000` 字符（上限 `1,000,000`）与 `result` / `notify_codex` / `ask_codex` 回复 `> 64,000` 字符（上限 `2,000,000`）自动无损落盘至 `<pluginDataDir>/attachments/YYYY-MM/` 并校验 SHA-256；双端提供 `read_attachment` 按行分页读取，Web UI 内置交互式附件卡片（支持 `>512KB` 全文展开/复制、路径复制与孤儿文件清理）。
- **Claude Code 横向兼容 + 默认任务超时提升至 30 分钟（`1800s`）**：
  - 安装器自动探测或通过 `--claude` / `--skip-claude` / `--claude-config` 原子化维护 `~/.claude.json` 中的 `mcpServers.codex_bridge`（损坏 JSON 严格拒绝覆盖），支持 `Codex → Agy` / `Claude Code → Agy` 来源徽章与专属配对指令。
  - `send_task` 默认等待超时提升至 `1800` 秒（30 分钟），长任务测试与重构更从容，且 `report_progress` 持续自动续期。

### English

- **Decluttered Bilingual Dual-Pane Web UI (`auto` / `zh-CN` / `en`)**:
  - Instant switching between **System Default (Auto)**, **简体中文**, and **English** persisted in SQLite across the Global Sidebar Console (`/sidebar`), Conversation Aux Pane (`/`), diagnostics, and 1-to-1 pairing prompts.
  - **Streamlined Above-the-Fold Layout**: Crisp single-line header, clickable `#shortUuid` copy badges, `⋯` overflow menus for secondary session actions, click-to-filter session rows with live per-session `run / queue` badges, and count-bearing filter pills replacing the bulky 4-column stat grid.
  - **Windows Dark-Mode `<select>` Fix**: Explicit `color-scheme: dark` and `#18181b` / `#f4f4f5` `<option>` styling prevent white-on-white dropdown menus on Windows Chromium/Electron.
- **Non-Blocking 4-Hop Connectivity Ping (`POST /api/ping` & `bridge.mjs ping`)**:
  - Async `spawn`-based read-only latency check across `sidecar_db`, `agentapi`, `codex` (including paired thread lookup), and `claude_code` (cleanly marked `Skipped` when not installed), never blocking the Sidecar HTTP event loop.
- **Symmetric Peer Delegation (`ask_codex`)**:
  - Stream prompts over UTF-8 stdin from Antigravity to `codex exec` (`ephemeral` default, `fork`, `new`, `resume`) with `read-only` vs user-approved `workspace-write` sandboxing and built-in anti-recursion guards (`AGY_BRIDGE_NO_RECURSE=1`).
- **Automatic Large-Payload Offloading & Attachment Cards (`read_attachment`)**:
  - Losslessly offloads prompts `> 32K` chars (up to `1M`) and results/notifications/`ask_codex` replies `> 64K` chars (up to `2M`) to SHA-256 verified files under `<pluginDataDir>/attachments/YYYY-MM/`, with line-paginated `read_attachment`, interactive Web UI Attachment Cards (`>512KB` full-content support), and automatic orphan cleanup.
- **Claude Code Compatibility & 30-Minute (`1800s`) Default Task Timeout**:
  - Auto-detects Claude Code (`~/.claude.json`) or accepts explicit `--claude` / `--skip-claude` / `--claude-config` installer & uninstaller flags with atomic `mcpServers.codex_bridge` registration (refusing to overwrite corrupt JSON), `client_kind` attribution badges, dedicated Claude Code pairing prompts, and a bumped `1800s` (30 min) default `send_task` timeout.

---

## [0.4.0]

### 简体中文

- **零第三方依赖双向桥接核心**：纯 Node.js `>= 22.13` + 内置 `node:sqlite`（WAL 模式）实现本地无屏 Codex ⇄ Antigravity 多轮 FIFO 任务排队（`send_task` / `get_result` / `submit_result` / `cancel_task`）。
- **三态独立上行通知（`notify_codex`）**：无需活跃 `task_id` 即可向已绑定 Codex 会话推送摘要与证据路径，追踪 `saved` → `delivered_to_chat` → `processed_by_codex` 三态流转。
- **双入口可视化面板与防忘交卷守护**：提供对话右侧栏（`/`）一对一授权隔离与左侧全局控制台（`/sidebar`）、`report_progress` 实时进度续期、Stop Hook 防忘交卷提醒、环境自检（`doctor`）、SHA-256 校验热更新及跨平台一键安装/卸载器（`install.ps1` / `install.sh`）。

### English

- **Zero-Dependency Local Bridge Core**: Pure built-in Node.js `>= 22.13` + `node:sqlite` (WAL) multi-turn FIFO task queueing (`send_task`, `get_result`, `submit_result`, `cancel_task`) between OpenAI Codex and Antigravity.
- **Three-State Standalone Notifications (`notify_codex`)**: Proactive upstream notifications with evidence paths without requiring an active `task_id` (`saved` → `delivered_to_chat` → `processed_by_codex`).
- **Dual-Surface Web UI, Stop Hook & Cross-Platform Installer**: Scoped Conversation Aux Pane (`/`) + Global Sidebar Console (`/sidebar`), `report_progress` lease renewal, Stop Hook reminder, `doctor` diagnostics, SHA-256 verified idle hot-updates, and `install.ps1` / `install.sh` installers (including custom Windows drive & non-ASCII path support).
