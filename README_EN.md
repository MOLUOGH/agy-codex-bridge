# Agy Codex Bridge

[![CI](https://github.com/MOLUOGH/agy-codex-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/MOLUOGH/agy-codex-bridge/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

[中文文档](./README.md) | [English README](./README_EN.md) | [Quick Install](#quick-install) | [Highlights](#highlights) | [Agent Install Guide](./docs/INSTALL_AGENT.md)

**Agy Codex Bridge** is a local, screenless bridge plugin connecting **OpenAI Codex (CLI / Desktop)** and **Antigravity 2.38+**. Built purely on **built-in Node.js APIs with zero npm dependencies**, it provides a **Codex <-> Antigravity workflow with multi-turn FIFO queueing, standalone `notify_codex` three-state upstream notifications (no `task_id` needed), a Stop Hook gatekeeper, custom long-task timeouts + live `report_progress` heartbeats, 1-to-1 Codex session pairing snippets, dual Web UI entrypoints (Global Left Sidebar Console + Conversation Aux Pane)**, and a **one-click dual-end installer**.

---

## Preview

### Global Sidebar Console (`/sidebar`)

![Global Sidebar Console](./docs/images/sidebar-console.png)

### Conversation Aux Pane (`/`)

<img src="./docs/images/conversation-aux-pane.png" alt="Conversation Aux Pane" width="480" />

---

## Quick Install

> Requirements: Antigravity installed and launched at least once. Prefers local Node.js `>= 22.13` and automatically falls back to Antigravity's bundled runtime (`Antigravity.exe` / `agy-node`, including automatic process & Registry discovery for custom Windows drive installs such as `D:\`). **No `npm install`, Python, or administrator privileges required.**

### Option 1: Let an Agent install it (Recommended)

Send this prompt directly to Antigravity (recommended—live-refreshes MCP tools in place) or Codex to install both ends automatically:

> Please install Agy Codex Bridge from https://github.com/MOLUOGH/agy-codex-bridge . Read README_EN.md and docs/INSTALL_AGENT.md first, and run the unified installer (`./install.ps1` on Windows or `./install.sh` on macOS/Linux) using local Node.js >= 22.13 or Antigravity's bundled runtime. Keep all other plugins, account settings, permissions, and chat history intact, and do not force-close the running client. Run `doctor` afterward to verify the setup, and remind me to start a new Codex chat to load the `codex_bridge` MCP tools.

See [Agent Install Guide](./docs/INSTALL_AGENT.md) for details.

### Option 2: Download Release `.zip` or Command Line (`install.ps1` / `install.sh`)

Download and extract the latest `agy-codex-bridge-v*.zip` from [Releases](https://github.com/MOLUOGH/agy-codex-bridge/releases) (no Git required), or clone this repository and run:

```powershell
# Windows (PowerShell)
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
```

```sh
# macOS / Linux
sh ./install.sh
```

> - **First-time Codex tip**: After installing for the first time, **start a new chat in Codex** (or reopen Codex) so it loads the `codex_bridge` MCP server newly written to `~/.codex/config.toml`.
> - **One-click Environment Self-Check (`doctor`)**: Open **Codex Bridge -> Settings -> Environment Self-Check (Doctor)** in the left sidebar, or run `powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 --doctor` / `sh ./install.sh --doctor` (or `node ~/.gemini/config/plugins/agy-codex-bridge/scripts/bridge.mjs doctor`).
> - Pass `--no-auto-allow-mcp` if you prefer manual MCP permission confirmation prompts on first use.

---

## Highlights

- **Zero External Dependencies**: Uses built-in Node.js `>= 22.13` modules (`node:sqlite` in WAL mode, `node:http`, `node:crypto`, `node:child_process`). Automatically falls back to Antigravity's bundled Node runtime (`Antigravity.exe` `ELECTRON_RUN_AS_NODE=1` / `agy-node`) when standalone Node.js is not installed.
- **Stop Hook Gatekeeper (Anti-Forgotten Callback)**: A lightweight `Stop` hook intercepts end-of-turn stops (`NO_TOOL_CALL`) **only** when the current conversation has an active bridge task, all background tasks/subagents are idle (`fullyIdle: true`), and `submit_result` has not been called yet—reminding the model at most once per task so Codex never hangs unnecessarily.
- **Long-Running Task Protection & Live Progress (`report_progress`)**:
  - `send_task` accepts per-task `timeout_seconds` (`10..86400`, default `900`s / 15 min).
  - Timed-out (`result_timeout`) tasks **pause that conversation's FIFO queue** instead of letting subsequent queued tasks collide mid-execution, until resolved by a late `submit_result` / `report_progress` or explicit `cancel_task`.
  - Antigravity gets an optional `report_progress` MCP tool (`task_id`, `message`, `percent?`, `extend_timeout_seconds?`) that streams live milestone updates to Codex and automatically renews the timeout lease.
- **1-to-1 Codex Pairing & Session Whitelist**:
  - Click the primary **复制指令发给 Codex** button in any conversation's Aux Pane (or session row in the Sidebar) to whitelist that conversation without disturbing the global default fallback (`★`), copying a ready-to-paste Codex instruction containing the **human-readable conversation title, optional session label, workspace name/path, and exact `conversation_id` UUID**.
  - Only whitelisted conversations can receive tasks or notifications (preventing stray tasks sent to stale UUIDs), with accessible `?` tooltips explaining session authorization vs. global fallback.
- **Standalone Upstream Notifications (`notify_codex`, v0.4.0)**:
  - Antigravity can send standalone messages with `summary`, optional `message`, `evidence_paths`, and optional `related_task_id` to an authorized/bound Codex chat **without needing an active `task_id`**, returning a queryable `message_id`.
  - **Idle Wakeup & Busy Queueing**: Uses `codex queue --thread <id> --message ... --resume` when paired with a local `codex_thread_id`. If the target Codex chat is currently running a turn, the message queues cleanly and executes automatically as soon as the current turn completes; if the target chat is idle, `--resume` attempts daemon wakeup and honestly reports when the current host (e.g. stdio-only Desktop `app-server` without a local daemon, or `poll_only` mode) only supports queueing/saving or MCP polling.
  - **Honest Three-State Tracking**: Clearly distinguishes `"saved"` (`已保存`), `"delivered_to_chat"` (`已送达聊天`), and `"processed_by_codex"` (`Codex 已处理`) via `get_notification`, `get_notifications`, `ack_notification`, and Web UI cards.
- **Dual Web UI Entrypoints + Settings & SHA-256 Hot Updates**:
  - **Left Sidebar (`Codex Bridge`, `SIDECAR_UI_ENTRYPOINT_SIDEBAR`)**: Includes **Console (`控制台`)** and **Settings (`设置`)** tabs—featuring a 3-step animated SVG onboarding card on empty installs, authorized session management, task & three-state `notify_codex` inspection (click any card to **expand full untruncated text and evidence paths**), a 6-point **Environment Self-Check (`Doctor`)** card, default task timeouts / Stop Hook / MCP auto-allow toggles, and **SHA-256 verified** GitHub Release hot updates (`Stable` / `Beta` channels) when idle without restarting Antigravity.
  - **Conversation Aux Pane (`+ -> Codex Bridge`, `SIDECAR_UI_ENTRYPOINT_AUX_PANE`)**: Clean two-state 1-to-1 view—unauthorized conversations leak zero tasks/notifications, while authorized conversations directly display their own scoped task queue, history, and `notify_codex` board.
- **Unattended First Run & One-Click Dual-End Installer**: Pre-authorizes scoped local MCP allow rules and a plugin-scoped `PreToolUse` allow hook strictly for `agy-codex-bridge_bridge` (`submit_result`, `report_progress`, `notify_codex`, `get_notification`, `get_status`; opt out via `--no-auto-allow-mcp`), live-refreshes `agy-codex-bridge_bridge` when run inside Antigravity, and configures `~/.codex/config.toml` `[mcp_servers.codex_bridge]` non-destructively.

---

## Uninstall

```powershell
# Windows
powershell -NoProfile -ExecutionPolicy Bypass -File ./uninstall.ps1
```

```sh
# macOS / Linux
sh ./uninstall.sh
```

Pass `--keep-settings` to retain `~/.gemini/antigravity/plugin_data/agy-codex-bridge/bridge.sqlite3`.

## Security & Scope Disclosure

- **Local-Only Bridge Traffic & Release Update Check Disclosure**: All tasks, callbacks, and `notify_codex` messages stay 100% local via SQLite and `127.0.0.1` (`X-Sidecar-Token` constant-time verified) with zero analytics. Read-only 12-hour GitHub Releases update checks (`github.com/MOLUOGH/agy-codex-bridge`) are **enabled by default** (while auto-install is **off** by default) and can be toggled off anytime in **Settings -> About & Updates**; all release bundles enforce SHA-256 verification.
- **No Binary Patching or Credential Harvesting**: Never touches `app.asar`, OAuth/refresh tokens, or OS keyring entries.

## Development & Tests

```sh
node --test
```

## License

[MIT](./LICENSE)
