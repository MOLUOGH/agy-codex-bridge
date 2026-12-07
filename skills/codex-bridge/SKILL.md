---
name: codex-bridge
description: Symmetric peer-to-peer bridge for Antigravity, OpenAI Codex, and Claude Code — handle incoming tasks via submit_result & report_progress, delegate reviews/tasks to Codex CLI via ask_codex, send standalone three-state notifications via notify_codex, inspect large offloaded payloads via read_attachment, or pair/diagnose conversations.
---

# Agy Codex Bridge Skill (`v0.5.0`)

Use this skill whenever:
- An incoming user message starts with `Task from Codex. Task ID: <uuid>` (dispatched from OpenAI Codex or Claude Code);
- You want to delegate an independent second-opinion review, audit, or task from Antigravity to OpenAI Codex CLI via `ask_codex`;
- A prompt, result, notification, or `ask_codex` response offloaded large text (`>32K` / `>64K`) to a managed attachment and you need line-paginated inspection via `read_attachment`;
- You need to proactively notify a bound/authorized Codex or Claude Code chat via `notify_codex` (without an active `task_id`), or inspect/pair conversations.

## 1. Returning Answers & Reporting Progress (`submit_result` / `report_progress`)

1. Complete the requested analysis, coding, testing, or verification task thoroughly.
2. **Optional intermediate progress (`report_progress`)**: During long-running tasks (integration test suites, large refactors, full builds), call `report_progress` on MCP server `agy-codex-bridge_bridge` (or `codex_bridge`) to stream stage updates and automatically renew the task timeout lease (`send_task` defaults to `1800s` / 30 minutes when `timeout_seconds` is omitted):
   - `task_id`: exact `<uuid>` from `Task ID: <uuid>` in the incoming prompt
   - `message`: concise milestone note (e.g. `"Step 2/4: Completed unit tests, starting benchmark"`)
   - `percent`: optional integer `0..100`
   - `extend_timeout_seconds`: optional integer `10..86400`
3. **Final callback (`submit_result`)**: Before stopping, call `submit_result` on MCP server `agy-codex-bridge_bridge` (or `codex_bridge`):
   - `task_id`: exact `<uuid>` from `Task ID: <uuid>` in the incoming prompt
   - `result`: your complete final response (`>64K` chars automatically offload to a lossless SHA-256 verified attachment)
   - `attachments` (optional): array of `{ title?, content, ext? }` text artifacts
   - Fallback CLI (only if MCP servers have not been refreshed in an already-open pre-install window): pipe the result text into `~/.gemini/config/plugins/agy-codex-bridge/scripts/bridge.mjs submit-result <task_id> --stdin`.
4. After `submit_result` returns `{ "status": "done" }` (or `{ "status": "cancelled" }` if cancelled upstream), write a brief confirmation in chat.

## 2. Symmetric Peer Delegation from Antigravity to Codex (`ask_codex`)

Antigravity can delegate reviews, root-cause analyses, or tasks directly to local `codex exec` via `ask_codex` on `agy-codex-bridge_bridge`:

- Arguments:
  - `prompt` (required): instructions streamed via UTF-8 stdin (`>32K` prompts auto-offload to attachments for UI/audit while streaming full text to Codex)
  - `title` (optional): short headline shown in Bridge UI (`Agy → Codex` badge)
  - `conversation_id` (optional): source `Conversation ID` from `<user_information>` (falls back to bound conversation if available)
  - `session_mode` (optional, default `"ephemeral"`):
    - `"ephemeral"`: isolated run (`--ephemeral`), never mutating open Codex Desktop chats
    - `"fork"`: ephemeral fork (`codex exec fork --ephemeral`) of `codex_session_id` or the conversation's paired `codex_thread_id`
    - `"new"`: starts a persisted Codex session and returns `codex_session_id`
    - `"resume"`: resumes an existing `codex_session_id` (`codex exec resume`)
  - `sandbox` (optional, default `"read-only"`):
    - `"read-only"`: safe read-only analysis (auto-allowed by `PreToolUse` when MCP auto-allow is enabled)
    - `"workspace-write"`: allows workspace edits — always defers to Antigravity user approval! (`"danger-full-access"` is strictly forbidden)
  - `cwd` (optional): existing directory path (defaults to conversation workspace path, else `process.cwd()`)
  - `codex_session_id` (optional): explicit Codex session UUID/name for `"fork"` or `"resume"`
  - `model` (optional): model override (`-m <model>`)
  - `timeout_seconds` (optional): integer `15..1800` (default `300`)
- Anti-recursion protection automatically disables `codex_bridge` inside spawned `codex exec` (`AGY_BRIDGE_NO_RECURSE=1`) so two agents can never enter infinite ping-pong loops.

## 3. Reading Offloaded Large Attachments (`read_attachment`)

Whenever a task prompt (`>32K`), task result (`>64K`), notification message (`>64K`), or `ask_codex` output (`>64K`) is offloaded to `<pluginDataDir>/attachments/`, call `read_attachment` (available on both `codex_bridge` and `agy-codex-bridge_bridge`):

- `attachment_id` (required): managed `att_...` ID from the inline envelope or `attachments` array
- `start_line` (optional, default `1`): 1-based starting line
- `max_lines` (optional, default `200`, max `2000`): number of lines to read per slice
- `verify_sha256` (optional, default `true`): verifies recorded SHA-256 digest before returning content

## 4. Standalone Upstream Notifications (`notify_codex` / `get_notification`)

Send standalone messages to an **authorized/bound Codex or Claude Code chat** without needing an active `task_id`:

1. Call `notify_codex` with `summary` (required), optional `message`, `title`, `evidence_paths`, `attachments`, `conversation_id`, `codex_thread_id`, `related_task_id`, `wait_seconds`.
2. Tracks honest three-state delivery:
   - `"saved"` (`已保存` / `Saved`)
   - `"delivered_to_chat"` (`已送达聊天` / `Delivered to Chat`)
   - `"processed_by_codex"` (`Codex 已处理` / `Processed by Codex`)

## 5. Bilingual Web UI, Connectivity Ping, & Claude Code Pairing

- **Bilingual Web UI (`auto` / `zh-CN` / `en`)**: Both the Global Sidebar Console (`/sidebar`) and Conversation Aux Pane (`/`) support instant switching between `跟随系统 (Auto)`, `简体中文`, and `English`, including localized pairing prompts.
- **One-Click Connectivity Ping**: Click **⚡ 连通测试** / **⚡ Ping** (or run `scripts/bridge.mjs ping --json`) for a `< 3s` non-blocking read-only 4-hop check (`sidecar_db`, `agentapi`, `codex`, and `claude_code` — skipped cleanly on Codex-only hosts).
- **Codex & Claude Code Pairing**: Use **复制指令 · Codex** / **Copy · Codex** for OpenAI Codex, or **Claude** / **Copy for Claude Code** for Claude Code (`~/.claude.json` `mcpServers.codex_bridge`).
