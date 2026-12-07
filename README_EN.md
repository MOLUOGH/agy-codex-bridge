# Agy Codex Bridge

[![CI](https://github.com/MOLUOGH/agy-codex-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/MOLUOGH/agy-codex-bridge/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

[中文文档](./README.md) | [English README](./README_EN.md) | [Changelog](./CHANGELOG.md) | [Quick Install](#quick-install) | [Highlights](#highlights) | [MCP Tools](#mcp-tools) | [Agent Install Guide](./docs/INSTALL_AGENT.md)

**Agy Codex Bridge** is a local, screenless, symmetric peer-to-peer bridge plugin connecting **Antigravity 2.38+**, **OpenAI Codex (CLI / Desktop)**, and **Claude Code**. Built purely on **built-in Node.js APIs (`>= 22.13` + `node:sqlite`) with zero external npm dependencies**, it delivers **Codex / Claude Code ⇄ Antigravity multi-turn FIFO task dispatch (`send_task`), symmetric Antigravity → Codex peer delegation (`ask_codex`), standalone three-state notifications (`notify_codex`), automatic large-payload attachment offloading (`read_attachment`), a Bilingual Web UI (`auto` / `zh-CN` / `en`) with one-click 4-hop Connectivity Ping, Stop Hook gatekeeper, and live `report_progress` heartbeats**.

---

## Preview

### Global Sidebar Console (`/sidebar`)

![Global Sidebar Console](./docs/images/sidebar-console.png)

### Conversation Aux Pane (`/`)

<img src="./docs/images/conversation-aux-pane.png" alt="Conversation Aux Pane" width="480" />

---

## Quick Install

> Requirements: Antigravity installed and launched at least once. Prefers local Node.js `>= 22.13` and automatically falls back to Antigravity's bundled runtime (`Antigravity.exe` / `agy-node`, including automatic process & Registry discovery for custom Windows drive installs). **No `npm install`, Python, or administrator privileges required.**

### Option 1: Let an Agent install it (Recommended)

Send this prompt directly to Antigravity (recommended—live-refreshes MCP tools in place), Codex, or Claude Code:

> Please install Agy Codex Bridge from https://github.com/MOLUOGH/agy-codex-bridge . Read README_EN.md and docs/INSTALL_AGENT.md first, and run the unified installer (`./install.ps1` on Windows or `./install.sh` on macOS/Linux) using local Node.js >= 22.13 or Antigravity's bundled runtime. Keep all other plugins, account settings, permissions, and chat history intact, and do not force-close the running client. Run `doctor` afterward to verify the setup, and remind me to start a new Codex (or Claude Code) chat to load the `codex_bridge` MCP tools.

See [Agent Install Guide](./docs/INSTALL_AGENT.md) for details.

### Option 2: Download Release `.zip` or Command Line (`install.ps1` / `install.sh`)

Download and extract the latest `agy-codex-bridge-v*.zip` from [Releases](https://github.com/MOLUOGH/agy-codex-bridge/releases) (no Git required), or clone this repository and run:

```powershell
# Windows (PowerShell) — auto-configures Codex and detected Claude Code
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1

# Explicitly force or skip Claude Code (~/.claude.json)
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 --claude
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 --skip-claude
```

```sh
# macOS / Linux
sh ./install.sh
```

> - **First-time tip**: After installing for the first time, **start a new chat in Codex** (or restart your Claude Code session) so it loads `codex_bridge`.
> - **Connectivity Ping & Environment Doctor**: Click **⚡ Ping** right inside the Aux Pane or Sidebar Console for a `< 3s` non-blocking read-only 4-hop latency check (`sidecar_db`, `agentapi`, `codex`, and optional `claude_code`), or run `.\install.ps1 --doctor` / `sh ./install.sh --doctor`.
> - Pass `--no-auto-allow-mcp` if you prefer manual MCP confirmation prompts for read-only/callback tools.

---

## Highlights

- **Zero External Dependencies**: Pure built-in Node.js `>= 22.13` (`node:sqlite` WAL mode, `node:http`, `node:crypto`, `node:child_process`) across Windows, macOS, and Linux.
- **Bilingual Web UI (`auto` / `zh-CN` / `en`) & One-Click Connectivity Ping (`v0.5.0`)**:
  - Instant switching between **System Default (Auto)**, **简体中文**, and **English** persisted in SQLite—localizing every status pill, 3-state notification badge (`Saved` / `Delivered to Chat` / `Processed by Codex`), 3-step SVG onboarding guide, Settings, Doctor checks, Attachment cards, and copied 1-to-1 pairing prompts.
  - Non-destructive `< 3s` **Connectivity Ping (`POST /api/ping`)** measuring per-hop latency across Sidecar SQLite WAL, Antigravity `agentapi`, OpenAI Codex (`config.toml` + CLI + paired thread lookup), and Claude Code (cleanly marked `Skipped` when not installed so Codex-only setups pass green).
- **Symmetric Peer-to-Peer Delegation (`ask_codex`, `v0.5.0`)**:
  - Antigravity can invoke `ask_codex` to stream prompts over UTF-8 stdin directly into `codex exec` (`ephemeral` default, `fork` of paired/explicit thread, `new`, or `resume`).
  - **Security-Aware Auto-Allow & Anti-Recursion**: `sandbox: "read-only"` (default) is auto-allowed, whereas `sandbox: "workspace-write"` always defers to Antigravity user approval (`danger-full-access` is forbidden). Automatically injects `-c mcp_servers.codex_bridge.enabled=false` and `AGY_BRIDGE_NO_RECURSE=1` to block infinite agent ping-pong loops.
- **Automatic Large-Payload Offloading & Artifact Attachment Cards (`v0.5.0`)**:
  - Prompts `> 32,000` chars (up to `1,000,000`) and results / notifications / `ask_codex` responses `> 64,000` chars (up to `2,000,000`) automatically persist byte-exact UTF-8 files under `<pluginDataDir>/attachments/YYYY-MM/` with SHA-256 digests, storing a compact head+tail inline envelope and structured `attachments` metadata.
  - Both roles expose `read_attachment` for SHA-256 verified line-paginated reading (`start_line`, `max_lines`), and the Web UI renders interactive **Attachment Cards** (Load Full Content, Copy Full Content, Copy Path, click-to-copy SHA-256) with automatic orphan file cleanup on `clearHistory`.
- **Horizontal Compatibility with Claude Code (`v0.5.0`)**:
  - Auto-detects Claude Code (`~/.claude.json`, `~/.claude`, or `claude` on `PATH`; override with `--claude`, `--skip-claude`, `--claude-config <path>`) and atomically registers `mcpServers.codex_bridge` with `AGY_BRIDGE_CLIENT="claude-code"`—preserving all other keys/servers and refusing to overwrite corrupt JSON.
  - Tracks `client_kind` (`Codex → Agy` vs `Claude Code → Agy` badges) and provides a dedicated **Copy for Claude Code** pairing button free of Codex-specific `CODEX_THREAD_ID` boilerplate.
- **Three-State `notify_codex`, Stop Hook Gatekeeper, & Live `report_progress`**: Proactive upstream notifications without an active `task_id`, anti-collision FIFO queue pause on timeout, live progress lease renewal, and SHA-256 verified idle hot-updates.

---

## MCP Tools

**Codex / Claude Code Role (`codex_bridge`)**:
- `send_task` (`prompt`, `title?`, `conversation_id?`, `expected_conversation_id?`, `codex_thread_id?`, `client?`, `attachments?`, `timeout_seconds?` [default `1800` / 30 min], `wait_seconds?`)
- `get_result` (`task_id`, `wait_seconds?`)
- `read_attachment` (`attachment_id`, `start_line?`, `max_lines?`, `verify_sha256?`)
- `bind_codex_chat` (`conversation_id?`, `codex_thread_id?`, `delivery_mode?`, `codex_title?`, `codex_cwd?`, `client?`)
- `get_notifications` / `get_notification` / `ack_notification`
- `get_status` / `cancel_task`

**Antigravity Role (`agy-codex-bridge_bridge`)**:
- `submit_result` (`task_id`, `result`, `attachments?`)
- `report_progress` (`task_id`, `message`, `percent?`, `extend_timeout_seconds?`)
- `ask_codex` (`prompt`, `title?`, `conversation_id?`, `session_mode?`, `sandbox?`, `cwd?`, `codex_session_id?`, `model?`, `timeout_seconds?`)
- `read_attachment` (`attachment_id`, `start_line?`, `max_lines?`, `verify_sha256?`)
- `notify_codex` / `get_notification` / `get_status`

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

- **100% Local Traffic & Strict Attachment Containment**: All bridge traffic stays local via SQLite, contained `<pluginDataDir>/attachments/` (`realpath` + SHA-256 verified, zero arbitrary host file exfiltration), and `127.0.0.1` (`X-Sidecar-Token` constant-time verified). Read-only 12-hour GitHub Releases update checks (`github.com/MOLUOGH/agy-codex-bridge`) can be disabled anytime in **Settings -> About & Updates**.
- **No Binary Patching or Credential Harvesting**: Never touches `app.asar`, OAuth/refresh tokens, or OS keyring entries.

## Development & Tests

```sh
node --test
```

## License

[MIT](./LICENSE)
