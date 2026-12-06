---
name: codex-bridge
description: Handle incoming tasks dispatched from OpenAI Codex via Agy Codex Bridge, return answers through submit_result, report long-task progress via report_progress, send standalone three-state notifications to bound Codex chats via notify_codex, bind/pair conversations, or inspect bridge binding & queue status.
---

# Agy Codex Bridge Skill

Use this skill whenever an incoming user message starts with `Task from Codex. Task ID: <uuid>`, when you need to proactively notify a bound/authorized Codex chat via `notify_codex` (even without an active `task_id`), when the user asks to bind, pair, or unbind a conversation for Codex Bridge, or when the user asks to inspect the Codex Bridge status/queue/notifications.

## 1. Returning Answers & Reporting Progress (`submit_result` / `report_progress`)

1. Complete the requested analysis, coding, testing, or verification task thoroughly.
2. **Optional intermediate progress (`report_progress`)**: During long-running tasks (e.g. integration test suites, large refactors, full builds), call `report_progress` on MCP server `agy-codex-bridge_bridge` (or `codex_bridge`) to share stage updates with Codex and automatically renew the task timeout lease:
   - Tool: `report_progress`
   - Arguments:
     - `task_id`: exact `<uuid>` from `Task ID: <uuid>` in the incoming prompt
     - `message`: concise milestone note (e.g. `"Step 2/4: Completed unit tests, starting benchmark"`)
     - `percent`: optional integer `0..100`
     - `extend_timeout_seconds`: optional integer `10..86400` if remaining work requires a longer timeout window
3. **Final callback (`submit_result`)**: Before stopping, call `call_mcp_tool` on MCP server `agy-codex-bridge_bridge` (or `codex_bridge`):
   - Tool: `submit_result`
   - Arguments:
     - `task_id`: exact `<uuid>` from `Task ID: <uuid>` in the incoming prompt
     - `result`: your complete final response for Codex
   - Fallback (only if MCP servers have not been refreshed in an already-open pre-install window): pipe the result text into `~/.gemini/config/plugins/agy-codex-bridge/scripts/bridge.mjs submit-result <task_id> --stdin` using `node` or `$env:APPDATA\Antigravity\bin\agy-node.cmd`.
4. After `submit_result` returns `{ "status": "done" }` (or `{ "status": "cancelled" }` if cancelled upstream), write a brief confirmation in chat summarizing that the reply was delivered to Codex.

## 2. Standalone Upstream Notifications to Codex (`notify_codex` / `get_notification`)

Antigravity can send standalone messages to an **authorized/bound Codex chat** without needing an existing `task_id`:

1. Call `notify_codex` on MCP server `agy-codex-bridge_bridge` (or `codex_bridge`):
   - `summary` (required): concise summary of findings, completion, or alert
   - `evidence_paths` (optional `string[]`): file, log, or artifact paths for Codex to inspect
   - `message` (optional): full detailed body
   - `title` (optional): short headline title
   - `conversation_id` (optional): your current `Conversation ID` from `<user_information>` (falls back to global default bound conversation)
   - `codex_thread_id` (optional): target authorized Codex thread ID (omit to use the Codex chat paired with `conversation_id`)
   - `related_task_id` (optional): optional historical `task_id` reference (never required)
   - `wait_seconds` (optional `0..30`): short wait to observe immediate wakeup/delivery state transitions
2. `notify_codex` returns a queryable `message_id` (and `notification_id`) with honest three-state tracking:
   - `"saved"` (`已保存`): persisted in the bridge mailbox or queued in Codex's pending input queue (`queued_in_codex`) awaiting the next input boundary / wakeup / MCP poll
   - `"delivered_to_chat"` (`已送达聊天`): popped into an active Codex chat turn or fetched into Codex's chat context via `get_notifications`
   - `"processed_by_codex"` (`Codex 已处理`): target Codex turn completed or acknowledged via `ack_notification`
3. Query status later with `get_notification` (`message_id`, optional `wait_seconds`).

## 3. Checking Bridge, Queue & Notification Status (`get_status`)

Call `get_status` on `agy-codex-bridge_bridge` (or `codex_bridge`) to inspect:
- `bound`, `conversation_id`, `conversation_title`, `conversation_workspace`, and `codex_thread_id`
- `authorized_conversations` (with `title`, `display_title`, `workspace_name`, `codex_thread_id`, `codex_delivery_mode`, `is_default`, and ready-to-paste `pairing_prompt`)
- `sidecar_healthy` and `sidecar_seen_seconds_ago`
- `queue_counts`, `notification_counts`, `active_task`, `queued_tasks`, `recent_tasks`, and `recent_notifications`

## 4. Binding or Pairing a Conversation & Codex Chat

- **Right-hand Aux Pane (`+ -> Codex Bridge` in any conversation)**:
  - Click the primary **复制指令发给 Codex** button to authorize the current chat in the session whitelist (without changing the global default `★`) and copy a ready-to-paste 1-to-1 Codex instruction; when pasted into Codex, Codex can also call `bind_codex_chat` with its `CODEX_THREAD_ID` to enable standalone `notify_codex` push & wakeup.
  - Click **配对 Codex ID** to directly bind or update a target Codex session UUID (or leave empty for save/poll-only mode), **移除本会话授权** to revoke access, or **设为默认绑定会话** (at the end) if you want a global fallback when `conversation_id` is omitted.
- **Left-hand Sidebar (`Codex Bridge` under Plugins)**: View the global queue, task history, and three-state `notify_codex` notifications; copy 1-to-1 Codex instructions; or switch to the **设置** tab to run the 6-point **环境自检 (Doctor)**, configure default timeouts, Stop Hook / MCP auto-allow toggles, and GitHub Release updates.
- **CLI Direct Bind / Authorize / Notify / Doctor**: Run `~/.gemini/config/plugins/agy-codex-bridge/scripts/bridge.mjs doctor [--json]`, `bind <conversation_uuid> [--codex-thread <thread_id>]`, `bind-codex <thread_id> [--conversation <conversation_uuid>]`, or `notify-codex --summary "..." --evidence <path> [--related-task <task_id>]`. (Note: after installing the plugin for the first time, remind the user to start a new chat in Codex so `codex_bridge` MCP tools load from `config.toml`.)
