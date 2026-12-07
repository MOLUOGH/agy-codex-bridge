import { execFile } from 'node:child_process';
import { timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  parseWorkspaceUris,
  pickDisplayTitle,
  resolveConversationMetadata,
  resolveSidecarAppDataFromExecDir
} from './conversation-titles.mjs';
import { runBridgeDoctorAsync, runConnectivityPing } from './doctor.mjs';
import { syncAutoAllowMcpSetting } from './installer.mjs';
import {
  BridgeError,
  authorizeConversation,
  bindCodexChat,
  bindConversationDirect,
  buildClaudePairingPrompt,
  buildCodexPairingPrompt,
  cancelTask,
  clearCodexAsks,
  clearHistory,
  clearHistoryTasks,
  clearProcessedNotifications,
  createBindCommand,
  getAskDetail,
  getAttachmentContent,
  getBridgeSettings,
  getNotification,
  getStatus,
  getTaskDetail,
  isBridgeCompletelyIdle,
  normalizeUuid,
  unbindConversation,
  updateBridgeSettings
} from './store.mjs';
import { createPluginUpdateManager } from './updater.mjs';
import { resolveAgentApiCommand } from './worker.mjs';

const ZERO_QUEUE_COUNTS = Object.freeze({
  queued: 0,
  sending: 0,
  sent: 0,
  done: 0,
  cancelled: 0,
  error_states: 0,
  history_cleanable: 0
});

const ZERO_NOTIFICATION_COUNTS = Object.freeze({
  saved: 0,
  delivered_to_chat: 0,
  processed_by_codex: 0,
  total: 0
});

const ZERO_ASK_COUNTS = Object.freeze({
  running: 0,
  done: 0,
  failed: 0,
  timed_out: 0,
  total: 0,
  history_cleanable: 0
});

function findPreloadJs(env = process.env) {
  let resolvedViaRequire = '';
  try {
    resolvedViaRequire = createRequire(import.meta.url).resolve('sidecar_sdk/preload.js');
  } catch {}

  const execAppData = resolveSidecarAppDataFromExecDir(env?.ANTIGRAVITY_EXECUTABLE_DATA_DIR);
  const candidates = [
    env?.ANTIGRAVITY_APP_DATA_DIR && join(env.ANTIGRAVITY_APP_DATA_DIR, 'lib', 'node_modules', 'sidecar_sdk', 'preload.js'),
    env?.ANTIGRAVITY_SIDECAR_APP_DATA_DIR && join(env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR, 'lib', 'node_modules', 'sidecar_sdk', 'preload.js'),
    execAppData && join(execAppData, 'lib', 'node_modules', 'sidecar_sdk', 'preload.js'),
    resolvedViaRequire,
    join(homedir(), '.gemini', 'antigravity', 'lib', 'node_modules', 'sidecar_sdk', 'preload.js'),
    join(homedir(), '.gemini', 'antigravity-ide', 'lib', 'node_modules', 'sidecar_sdk', 'preload.js')
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      try {
        return readFileSync(candidate, 'utf8');
      } catch {}
    }
  }
  return '';
}

function fetchConversationMetadata(conversationId, env = process.env) {
  let cleanId;
  try {
    cleanId = normalizeUuid(conversationId, 'conversationId');
  } catch {
    return Promise.resolve({});
  }
  if (!env?.ANTIGRAVITY_LS_ADDRESS || !env?.ANTIGRAVITY_CSRF_TOKEN) {
    return Promise.resolve({});
  }
  const { file, prefixArgs } = resolveAgentApiCommand({ env });
  return new Promise(resolvePromise => {
    execFile(
      file,
      [...prefixArgs, 'get-conversation-metadata', cleanId],
      { env, encoding: 'utf8', windowsHide: true, timeout: 4000 },
      (err, stdout) => {
        if (err || !stdout?.trim()) {
          resolvePromise({});
          return;
        }
        try {
          resolvePromise(JSON.parse(stdout));
        } catch {
          resolvePromise({});
        }
      }
    );
  });
}

function readJsonBody(req, maxBytes = 16384) {
  return new Promise((resolvePromise, rejectPromise) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', chunk => {
      raw += chunk;
      if (Buffer.byteLength(raw, 'utf8') > maxBytes) {
        rejectPromise(new BridgeError('Request body too large', 'BODY_TOO_LARGE'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!raw.trim()) {
        resolvePromise({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          rejectPromise(new BridgeError('Request body must be a JSON object', 'INVALID_JSON'));
          return;
        }
        resolvePromise(parsed);
      } catch {
        rejectPromise(new BridgeError('Malformed JSON body', 'INVALID_JSON'));
      }
    });
    req.on('error', rejectPromise);
  });
}

export function renderBridgeSidebarHtml({ version = '0.5.0-beta.1' } = {}) {
  return renderBridgeAuxPaneHtml({ version, surface: 'sidebar' });
}

export function renderBridgeAuxPaneHtml({ version = '0.5.0-beta.1', surface = 'aux' } = {}) {
  const safeVersion = String(version).replace(/[^0-9A-Za-z._+-]/g, '');
  const safeSurface = surface === 'sidebar' ? 'sidebar' : 'aux';
  return `<!doctype html>
<html lang="zh-CN" data-surface="${safeSurface}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta http-equiv="Content-Security-Policy" content="frame-src 'none'; child-src 'none'; object-src 'none'" />
  <title>Codex Bridge</title>
  <script src="/preload.js"></script>
  <style>
    :root {
      color-scheme: dark;
      --background: #09090b;
      --foreground: #f4f4f5;
      --muted-foreground: #a1a1aa;
      --card: rgba(127, 127, 127, 0.06);
      --secondary: rgba(127, 127, 127, 0.10);
      --border: rgba(127, 127, 127, 0.22);
      --popover: #18181b;
      --popover-foreground: #f4f4f5;
      --primary: #2563eb;
      --primary-foreground: #ffffff;
    }
    * { box-sizing: border-box; }
    [hidden] { display: none !important; }
    body {
      margin: 0;
      padding: 0;
      background: var(--background, #09090b);
      color: var(--foreground, #f4f4f5);
      font: 13px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    .ptmod-codex-bridge-wrap {
      width: 100%;
      box-sizing: border-box;
      display: flex;
      flex-direction: column;
      gap: 10px;
      max-width: 680px;
      margin: 0 auto;
      padding: 14px 16px;
      min-width: 0;
    }
    html[data-surface="sidebar"] .ptmod-codex-bridge-wrap {
      max-width: 1060px;
      gap: 14px;
      padding: 18px 22px;
    }
    html[data-surface="sidebar"] #heartbeat-text {
      order: 10;
    }
    .ptmod-codex-bridge-card {
      border: 1px solid var(--border, rgba(127, 127, 127, 0.22));
      background: var(--card, rgba(127, 127, 127, 0.05));
      border-radius: 12px;
      padding: 14px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    html[data-surface="sidebar"] .ptmod-codex-bridge-card {
      padding: 16px 18px;
      gap: 12px;
    }
    .ptmod-codex-bridge-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
    }
    .ptmod-codex-bridge-badge {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      font-size: 13px;
      font-weight: 600;
    }
    .ptmod-codex-bridge-dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: #f59e0b;
      flex-shrink: 0;
    }
    .ptmod-codex-bridge-dot[data-state="healthy"] { background: #16a34a; }
    .ptmod-codex-bridge-dot[data-state="offline"] { background: #dc2626; }
    .ptmod-codex-bridge-meta {
      font-size: 11px;
      color: var(--muted-foreground, #a1a1aa);
      font-variant-numeric: tabular-nums;
    }
    .ptmod-codex-bridge-section-title {
      margin: 0;
      font-size: 13px;
      font-weight: 600;
    }
    .ptmod-codex-bridge-conv-card {
      border: 1px solid var(--border, rgba(127, 127, 127, 0.2));
      border-radius: 10px;
      padding: 10px 12px;
      background: var(--secondary, rgba(127, 127, 127, 0.07));
      display: flex;
      flex-direction: column;
      gap: 5px;
    }
    .ptmod-codex-bridge-conv-title {
      font-size: 13px;
      font-weight: 600;
      color: var(--foreground, #f4f4f5);
      word-break: break-word;
    }
    .ptmod-codex-bridge-conv-uuid,
    button.ptmod-codex-bridge-uuid-badge {
      appearance: none;
      border: 1px solid var(--border, rgba(127, 127, 127, 0.22));
      border-radius: 5px;
      padding: 1px 6px;
      background: var(--card, rgba(127, 127, 127, 0.08));
      font: 11px/1.4 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      color: var(--muted-foreground, #94a3b8);
      cursor: pointer;
      flex-shrink: 0;
      transition: color 120ms ease, border-color 120ms ease;
    }
    button.ptmod-codex-bridge-uuid-badge:hover {
      color: var(--foreground, #f4f4f5);
      border-color: var(--primary, #2563eb);
    }
    .ptmod-codex-bridge-menu-wrap {
      position: relative;
      display: inline-flex;
      align-items: center;
    }
    button.ptmod-codex-bridge-more-btn {
      appearance: none;
      border: 1px solid var(--border, rgba(127, 127, 127, 0.24));
      border-radius: 6px;
      padding: 3px 8px;
      font: 700 13px/1.2 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: var(--secondary, rgba(127, 127, 127, 0.14));
      color: var(--foreground, #f4f4f5);
      cursor: pointer;
      transition: border-color 120ms ease, background 120ms ease;
    }
    button.ptmod-codex-bridge-more-btn:hover,
    button.ptmod-codex-bridge-more-btn[aria-expanded="true"] {
      border-color: var(--primary, #2563eb);
      background: rgba(37, 99, 235, 0.14);
    }
    .ptmod-codex-bridge-overflow-menu {
      position: absolute;
      right: 0;
      top: calc(100% + 5px);
      z-index: 60;
      min-width: 176px;
      max-width: min(240px, calc(100vw - 28px));
      padding: 4px;
      border-radius: 9px;
      border: 1px solid var(--border, rgba(127, 127, 127, 0.32));
      background: var(--popover, var(--card, #18181b));
      color: var(--popover-foreground, var(--foreground, #f4f4f5));
      box-shadow: 0 10px 26px rgba(0, 0, 0, 0.34);
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    button.ptmod-codex-bridge-menu-item {
      appearance: none;
      border: 0;
      background: transparent;
      color: inherit;
      width: 100%;
      text-align: left;
      padding: 6px 10px;
      border-radius: 6px;
      font: inherit;
      font-size: 12px;
      cursor: pointer;
      white-space: nowrap;
    }
    button.ptmod-codex-bridge-menu-item:hover:not(:disabled) {
      background: var(--secondary, rgba(127, 127, 127, 0.18));
    }
    button.ptmod-codex-bridge-menu-item:disabled {
      opacity: 0.5;
      cursor: default;
    }
    button.ptmod-codex-bridge-menu-item.danger-item {
      color: #ef4444;
    }
    .ptmod-codex-bridge-conv-desc {
      margin: 0;
      font-size: 11.5px;
      line-height: 1.45;
      color: var(--muted-foreground, #a1a1aa);
    }
    .ptmod-codex-bridge-mono {
      font: 11px/1.48 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      padding: 9px 11px;
      border-radius: 8px;
      background: var(--secondary, rgba(127, 127, 127, 0.1));
      color: var(--foreground, #f4f4f5);
      white-space: pre-wrap;
      word-break: break-word;
      user-select: all;
    }
    .ptmod-codex-bridge-actions {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      align-items: center;
    }
    button.ptmod-codex-bridge-btn {
      appearance: none;
      border: 1px solid transparent;
      border-radius: 8px;
      padding: 6px 12px;
      font: inherit;
      font-size: 12px;
      font-weight: 500;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 5px;
      background: var(--primary, #2563eb);
      color: var(--primary-foreground, #ffffff);
      transition: opacity 120ms ease;
    }
    button.ptmod-codex-bridge-btn:hover:not(:disabled) { opacity: 0.9; }
    button.ptmod-codex-bridge-btn:disabled { opacity: 0.55; cursor: default; }
    button.ptmod-codex-bridge-btn.secondary {
      background: var(--secondary, rgba(127, 127, 127, 0.14));
      color: var(--foreground, #f4f4f5);
      border-color: var(--border, rgba(127, 127, 127, 0.18));
    }
    button.ptmod-codex-bridge-btn.accent {
      background: rgba(59, 130, 246, 0.15);
      color: color-mix(in srgb, #3b82f6 72%, var(--foreground, #f4f4f5));
      border-color: rgba(59, 130, 246, 0.36);
    }
    button.ptmod-codex-bridge-btn.danger {
      background: rgba(239, 68, 68, 0.14);
      color: color-mix(in srgb, #ef4444 76%, var(--foreground, #f4f4f5));
      border-color: rgba(239, 68, 68, 0.32);
    }
    button.ptmod-codex-bridge-btn.small {
      padding: 3px 8px;
      font-size: 11px;
      border-radius: 6px;
    }
    .ptmod-codex-bridge-pill {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 500;
      background: var(--secondary, rgba(127, 127, 127, 0.14));
      color: var(--foreground, #f4f4f5);
    }
    .ptmod-codex-bridge-pill[data-status="done"],
    .ptmod-codex-bridge-pill[data-status="processed_by_codex"],
    .ptmod-codex-bridge-pill[data-tone="success"] {
      background: rgba(34, 197, 94, 0.15);
      color: color-mix(in srgb, #16a34a 72%, var(--foreground, #f4f4f5));
    }
    .ptmod-codex-bridge-pill[data-status="queued"],
    .ptmod-codex-bridge-pill[data-status="saved"],
    .ptmod-codex-bridge-pill[data-tone="info"] {
      background: rgba(59, 130, 246, 0.16);
      color: color-mix(in srgb, #3b82f6 72%, var(--foreground, #f4f4f5));
    }
    .ptmod-codex-bridge-pill[data-status="sending"],
    .ptmod-codex-bridge-pill[data-status="sent"],
    .ptmod-codex-bridge-pill[data-status="running"],
    .ptmod-codex-bridge-pill[data-status="delivered_to_chat"],
    .ptmod-codex-bridge-pill[data-tone="warning"] {
      background: rgba(245, 158, 11, 0.16);
      color: color-mix(in srgb, #d97706 74%, var(--foreground, #f4f4f5));
    }
    .ptmod-codex-bridge-pill[data-status="cancelled"],
    .ptmod-codex-bridge-pill[data-tone="muted"] {
      background: rgba(127, 127, 127, 0.16);
      color: var(--muted-foreground, #a1a1aa);
    }
    .ptmod-codex-bridge-pill[data-status="send_failed"],
    .ptmod-codex-bridge-pill[data-status="failed"],
    .ptmod-codex-bridge-pill[data-status="timed_out"],
    .ptmod-codex-bridge-pill[data-status="delivery_unknown"],
    .ptmod-codex-bridge-pill[data-status="result_timeout"],
    .ptmod-codex-bridge-pill[data-tone="danger"] {
      background: rgba(239, 68, 68, 0.15);
      color: color-mix(in srgb, #ef4444 76%, var(--foreground, #f4f4f5));
    }
    .ptmod-codex-bridge-session-list {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .ptmod-codex-bridge-session-item {
      position: relative;
      border: 1px solid var(--border, rgba(127, 127, 127, 0.2));
      border-radius: 10px;
      padding: 8px 12px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
      background: var(--background, rgba(127, 127, 127, 0.02));
      cursor: pointer;
      transition: border-color 120ms ease, background 120ms ease;
    }
    .ptmod-codex-bridge-session-item:hover {
      border-color: rgba(148, 163, 184, 0.45);
    }
    .ptmod-codex-bridge-session-item[data-default="true"] {
      border-color: rgba(22, 163, 74, 0.36);
      background: rgba(22, 163, 74, 0.03);
    }
    .ptmod-codex-bridge-session-item[data-selected="true"] {
      border-color: var(--primary, #2563eb);
      background: rgba(37, 99, 235, 0.1);
    }
    .ptmod-codex-bridge-session-item[data-menu-open="true"] {
      z-index: 70;
    }
    .ptmod-codex-bridge-session-main {
      display: flex;
      flex-direction: column;
      gap: 3px;
      min-width: 180px;
      flex: 1 1 240px;
    }
    .ptmod-codex-bridge-session-sub {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
      font-size: 11.5px;
      color: var(--muted-foreground, #94a3b8);
    }
    .ptmod-codex-bridge-tabs {
      display: flex;
      gap: 6px;
      flex-wrap: wrap;
      align-items: center;
    }
    .ptmod-codex-bridge-tab {
      appearance: none;
      border: 1px solid var(--border, rgba(127, 127, 127, 0.2));
      background: var(--secondary, rgba(127, 127, 127, 0.1));
      color: var(--muted-foreground, #94a3b8);
      padding: 4px 10px;
      border-radius: 999px;
      font-size: 11.5px;
      font-weight: 500;
      font-variant-numeric: tabular-nums;
      cursor: pointer;
      transition: background 120ms ease, color 120ms ease;
    }
    .ptmod-codex-bridge-tab:hover:not([aria-selected="true"]) {
      color: var(--foreground, #f4f4f5);
    }
    .ptmod-codex-bridge-tab[aria-selected="true"] {
      background: var(--primary, #2563eb);
      color: var(--primary-foreground, #ffffff);
      border-color: transparent;
    }
    .ptmod-codex-bridge-task-list {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .ptmod-codex-bridge-task {
      border: 1px solid var(--border, rgba(127, 127, 127, 0.18));
      border-radius: 10px;
      padding: 10px 12px;
      display: flex;
      flex-direction: column;
      gap: 6px;
      background: var(--background, rgba(127, 127, 127, 0.02));
      cursor: pointer;
      transition: border-color 120ms ease;
    }
    .ptmod-codex-bridge-task:hover {
      border-color: rgba(37, 99, 235, 0.35);
    }
    .ptmod-codex-bridge-task[data-expanded="true"] {
      border-color: rgba(37, 99, 235, 0.45);
      background: var(--card, rgba(127, 127, 127, 0.04));
    }
    .ptmod-codex-bridge-task-text {
      margin: 0;
      font-size: 12px;
      line-height: 1.45;
      color: var(--foreground, #f4f4f5);
      word-break: break-word;
    }
    .ptmod-codex-bridge-task-progress {
      margin: 0;
      font-size: 11.5px;
      line-height: 1.4;
      color: color-mix(in srgb, #3b82f6 72%, var(--foreground, #f4f4f5));
      word-break: break-word;
    }
    .ptmod-codex-bridge-task-sub {
      margin: 0;
      font-size: 11px;
      line-height: 1.4;
      color: var(--muted-foreground, #a1a1aa);
      word-break: break-word;
    }
    .ptmod-codex-bridge-task-detail {
      margin-top: 4px;
      padding-top: 8px;
      border-top: 1px dashed var(--border, rgba(127, 127, 127, 0.25));
      display: flex;
      flex-direction: column;
      gap: 8px;
      cursor: default;
    }
    .ptmod-codex-bridge-detail-block {
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .ptmod-codex-bridge-fulltext {
      margin: 0;
      padding: 8px 10px;
      border-radius: 8px;
      border: 1px solid var(--border, rgba(127, 127, 127, 0.18));
      background: var(--secondary, rgba(127, 127, 127, 0.08));
      color: var(--foreground, #f4f4f5);
      font: 11.5px/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      white-space: pre-wrap;
      word-break: break-word;
      max-height: 280px;
      overflow: auto;
      user-select: text;
    }
    .ptmod-codex-bridge-att-list {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .ptmod-codex-bridge-att-card {
      border: 1px solid var(--border, rgba(127, 127, 127, 0.24));
      border-radius: 9px;
      padding: 8px 10px;
      background: var(--background, rgba(127, 127, 127, 0.03));
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .ptmod-codex-bridge-ping-box {
      border: 1px solid var(--border, rgba(127, 127, 127, 0.22));
      border-radius: 10px;
      padding: 10px 12px;
      background: var(--secondary, rgba(127, 127, 127, 0.06));
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .ptmod-codex-bridge-ping-hop {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 6px 0;
      border-top: 1px solid var(--border, rgba(127, 127, 127, 0.14));
      flex-wrap: wrap;
    }
    .ptmod-codex-bridge-ping-hop:first-child {
      border-top: 0;
      padding-top: 2px;
    }
    .ptmod-codex-bridge-empty {
      padding: 16px 8px;
      text-align: center;
      font-size: 12px;
      color: var(--muted-foreground, #a1a1aa);
    }
    .ptmod-codex-bridge-toast {
      position: fixed;
      right: 16px;
      bottom: 16px;
      z-index: 10000;
      max-width: min(380px, calc(100vw - 32px));
      padding: 9px 13px;
      border-radius: 9px;
      font-size: 12px;
      line-height: 1.45;
      background: var(--card, #18181b);
      color: var(--foreground, #f4f4f5);
      border: 1px solid rgba(59, 130, 246, 0.5);
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.48);
    }
    .ptmod-codex-bridge-toast[data-tone="error"] {
      border-color: rgba(245, 158, 11, 0.68);
      color: color-mix(in srgb, #f59e0b 68%, var(--foreground, #f4f4f5));
    }
    .ptmod-codex-bridge-update-banner {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
      padding: 7px 10px;
      border-radius: 8px;
      border: 1px solid rgba(59, 130, 246, 0.42);
      background: rgba(37, 99, 235, 0.12);
      font-size: 12px;
    }
    .ptmod-codex-bridge-update-banner-text {
      font-weight: 500;
      color: var(--foreground, #f4f4f5);
    }
    .ptmod-codex-bridge-update-alert {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
      padding: 8px 10px;
      margin-top: 4px;
      border-radius: 8px;
      border: 1px solid rgba(245, 158, 11, 0.45);
      background: rgba(245, 158, 11, 0.1);
      color: color-mix(in srgb, #f59e0b 68%, var(--foreground, #f4f4f5));
      font-size: 12px;
      line-height: 1.45;
    }
    .ptmod-codex-bridge-md {
      white-space: normal;
      display: flex;
      flex-direction: column;
      gap: 5px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      font-size: 12px;
      line-height: 1.55;
    }
    .ptmod-codex-bridge-md-h {
      font-size: 12.5px;
      font-weight: 600;
      color: var(--foreground, #f4f4f5);
      margin-top: 4px;
    }
    .ptmod-codex-bridge-md-p,
    .ptmod-codex-bridge-md-li {
      color: var(--muted-foreground, #d4d4d8);
    }
    .ptmod-codex-bridge-md-li {
      display: flex;
      align-items: baseline;
      gap: 6px;
    }
    .ptmod-codex-bridge-md-bullet {
      color: color-mix(in srgb, #3b82f6 76%, var(--foreground, #f4f4f5));
      flex-shrink: 0;
    }
    .ptmod-codex-bridge-md code {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 11px;
      padding: 1px 5px;
      border-radius: 4px;
      background: rgba(127, 127, 127, 0.18);
      color: var(--foreground, #f4f4f5);
    }
    .ptmod-codex-bridge-md strong {
      color: var(--foreground, #f4f4f5);
      font-weight: 600;
    }
    .ptmod-codex-bridge-md a {
      color: color-mix(in srgb, #3b82f6 76%, var(--foreground, #f4f4f5));
      text-decoration: underline;
    }
    .ptmod-codex-bridge-md-hr {
      border: 0;
      border-top: 1px solid var(--border, rgba(127, 127, 127, 0.22));
      margin: 4px 0;
    }
    .ptmod-codex-bridge-input {
      color-scheme: dark;
      font: inherit;
      font-size: 12px;
      padding: 4px 8px;
      border-radius: 6px;
      border: 1px solid var(--border, rgba(127, 127, 127, 0.3));
      background: var(--background, #18181b);
      color: var(--foreground, #f4f4f5);
      min-width: 140px;
      max-width: 220px;
    }
    .ptmod-codex-bridge-ctrl-group {
      display: inline-flex;
      align-items: center;
      gap: 4px;
    }
    button.ptmod-codex-bridge-help-btn {
      appearance: none;
      width: 18px;
      height: 18px;
      padding: 0;
      border-radius: 50%;
      border: 1px solid var(--border, rgba(127, 127, 127, 0.36));
      background: var(--secondary, rgba(127, 127, 127, 0.12));
      color: var(--muted-foreground, #a1a1aa);
      font: 600 11px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      flex-shrink: 0;
      transition: border-color 120ms ease, color 120ms ease, background 120ms ease;
    }
    button.ptmod-codex-bridge-help-btn:hover,
    button.ptmod-codex-bridge-help-btn[aria-expanded="true"] {
      border-color: var(--primary, #2563eb);
      color: var(--primary, #2563eb);
      background: rgba(37, 99, 235, 0.12);
    }
    .ptmod-codex-bridge-popover {
      position: fixed;
      z-index: 9999;
      left: 12px;
      top: 12px;
      width: max-content;
      max-width: min(276px, calc(100vw - 24px));
      padding: 9px 11px;
      border-radius: 9px;
      border: 1px solid var(--border, rgba(127, 127, 127, 0.32));
      background: var(--popover, var(--card, #18181b));
      color: var(--popover-foreground, var(--foreground, #f8fafc));
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.34);
      font-size: 11.5px;
      line-height: 1.5;
      word-break: break-word;
      white-space: normal;
    }
    .ptmod-codex-bridge-nav-tabs {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 3px;
      border-radius: 9px;
      background: var(--secondary, rgba(127, 127, 127, 0.12));
      border: 1px solid var(--border, rgba(127, 127, 127, 0.18));
    }
    button.ptmod-codex-bridge-nav-tab {
      appearance: none;
      border: 0;
      background: transparent;
      color: var(--muted-foreground, #a1a1aa);
      padding: 4px 12px;
      border-radius: 6px;
      font: inherit;
      font-size: 12px;
      font-weight: 500;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 6px;
    }
    button.ptmod-codex-bridge-nav-tab[aria-selected="true"] {
      background: var(--primary, #2563eb);
      color: var(--primary-foreground, #ffffff);
      box-shadow: 0 1px 2px rgba(0, 0, 0, 0.16);
    }
    button.ptmod-codex-bridge-nav-tab[aria-selected="true"] .ptmod-codex-bridge-update-dot {
      background: #ffffff;
    }
    .ptmod-codex-bridge-update-dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: #3b82f6;
      flex-shrink: 0;
    }
    .ptmod-codex-bridge-settings-stack {
      display: flex;
      flex-direction: column;
      gap: 16px;
    }
    .ptmod-codex-bridge-setting-list {
      display: flex;
      flex-direction: column;
    }
    .ptmod-codex-bridge-setting-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      padding: 12px 0;
      border-top: 1px solid var(--border, rgba(127, 127, 127, 0.16));
      flex-wrap: wrap;
    }
    .ptmod-codex-bridge-setting-row:first-child {
      border-top: 0;
      padding-top: 4px;
    }
    .ptmod-codex-bridge-setting-row:last-child {
      padding-bottom: 2px;
    }
    .ptmod-codex-bridge-setting-info {
      display: flex;
      flex-direction: column;
      gap: 3px;
      min-width: 200px;
      flex: 1 1 280px;
    }
    .ptmod-codex-bridge-setting-title {
      font-size: 13px;
      font-weight: 500;
      color: var(--foreground, #f4f4f5);
    }
    .ptmod-codex-bridge-setting-desc {
      font-size: 11.5px;
      line-height: 1.45;
      color: var(--muted-foreground, #a1a1aa);
    }
    .ptmod-codex-bridge-select {
      color-scheme: dark;
      font: inherit;
      font-size: 12px;
      padding: 5px 10px;
      border-radius: 8px;
      border: 1px solid var(--border, rgba(127, 127, 127, 0.28));
      background: var(--secondary, #18181b);
      color: var(--foreground, #f4f4f5);
      min-width: 148px;
      cursor: pointer;
    }
    .ptmod-codex-bridge-select.compact {
      min-width: 0;
      padding: 3px 6px;
      font-size: 11px;
      border-radius: 6px;
    }
    .ptmod-codex-bridge-select option,
    .ptmod-codex-bridge-select optgroup {
      background-color: #18181b;
      color: #f4f4f5;
    }
    button.ptmod-codex-bridge-switch {
      appearance: none;
      width: 38px;
      height: 22px;
      padding: 2px;
      border-radius: 999px;
      border: 1px solid var(--border, rgba(127, 127, 127, 0.28));
      background: rgba(127, 127, 127, 0.28);
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      transition: background 140ms ease, border-color 140ms ease;
      flex-shrink: 0;
    }
    button.ptmod-codex-bridge-switch[aria-checked="true"] {
      background: var(--primary, #2563eb);
      border-color: transparent;
    }
    button.ptmod-codex-bridge-switch:disabled {
      opacity: 0.55;
      cursor: default;
    }
    .ptmod-codex-bridge-switch-thumb {
      width: 16px;
      height: 16px;
      border-radius: 50%;
      background: #ffffff;
      box-shadow: 0 1px 2px rgba(0, 0, 0, 0.22);
      transform: translateX(0);
      transition: transform 140ms ease;
    }
    button.ptmod-codex-bridge-switch[aria-checked="true"] .ptmod-codex-bridge-switch-thumb {
      transform: translateX(16px);
    }
    .ptmod-codex-bridge-repo-link {
      font-size: 13px;
      font-weight: 600;
      color: var(--foreground, #f4f4f5);
      text-decoration: none;
      display: inline-flex;
      align-items: center;
      gap: 4px;
    }
    .ptmod-codex-bridge-repo-link:hover {
      text-decoration: underline;
    }
    .ptmod-codex-bridge-onboard-card {
      border-color: rgba(37, 99, 235, 0.28);
      background: linear-gradient(180deg, rgba(37, 99, 235, 0.06), rgba(127, 127, 127, 0.03));
    }
    .ptmod-codex-bridge-onboard-svg {
      width: 100%;
      max-height: 88px;
      height: auto;
      display: block;
    }
    .ptmod-codex-bridge-flow-line {
      stroke-dasharray: 6 6;
      animation: ptmodBridgeFlowDash 1.4s linear infinite;
    }
    .ptmod-codex-bridge-pulse-ring {
      transform-box: fill-box;
      transform-origin: center;
      animation: ptmodBridgePulseRing 2.2s ease-in-out infinite;
    }
    @keyframes ptmodBridgeFlowDash {
      from { stroke-dashoffset: 24; }
      to { stroke-dashoffset: 0; }
    }
    @keyframes ptmodBridgePulseRing {
      0%, 100% { opacity: 0.22; transform: scale(0.96); }
      50% { opacity: 0.55; transform: scale(1.08); }
    }
    @media (prefers-reduced-motion: reduce) {
      .ptmod-codex-bridge-flow-line,
      .ptmod-codex-bridge-pulse-ring {
        animation: none;
      }
    }
    .ptmod-codex-bridge-onboard-steps {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 8px;
    }
    @media (max-width: 640px) {
      .ptmod-codex-bridge-onboard-steps {
        grid-template-columns: minmax(0, 1fr);
      }
    }
    .ptmod-codex-bridge-onboard-step {
      padding: 8px 10px;
      border-radius: 9px;
      border: 1px solid var(--border, rgba(127, 127, 127, 0.18));
      background: var(--background, rgba(127, 127, 127, 0.04));
      display: flex;
      flex-direction: column;
      gap: 3px;
    }
    .ptmod-codex-bridge-onboard-step-title {
      font-size: 12px;
      font-weight: 600;
      color: var(--foreground, #f4f4f5);
    }
    .ptmod-codex-bridge-onboard-step-desc {
      margin: 0;
      font-size: 11px;
      line-height: 1.45;
      color: var(--muted-foreground, #a1a1aa);
    }
  </style>
</head>
<body>
  <div class="ptmod-codex-bridge-wrap" data-testid="codex-bridge-root">
    <section class="ptmod-codex-bridge-card">
      <div class="ptmod-codex-bridge-row" data-testid="bridge-top-header">
        <div class="ptmod-codex-bridge-badge">
          <span class="ptmod-codex-bridge-dot" id="status-dot"></span>
          <span id="status-headline">Codex Bridge</span>
        </div>
        <div class="ptmod-codex-bridge-actions">
          <div class="ptmod-codex-bridge-nav-tabs" id="sidebar-nav-tabs" role="tablist" ${safeSurface === 'sidebar' ? '' : 'hidden'}>
            <button type="button" class="ptmod-codex-bridge-nav-tab" role="tab" id="nav-tab-console" data-testid="nav-tab-console" aria-selected="true">控制台</button>
            <button type="button" class="ptmod-codex-bridge-nav-tab" role="tab" id="nav-tab-settings" data-testid="nav-tab-settings" aria-selected="false">
              <span id="nav-tab-settings-label">设置</span>
              <span class="ptmod-codex-bridge-update-dot" id="settings-update-dot" hidden></span>
            </button>
          </div>
          <span class="ptmod-codex-bridge-meta" id="heartbeat-text">正在连接…</span>
          <button type="button" class="ptmod-codex-bridge-btn secondary small" id="header-ping-btn" data-testid="ping-btn">⚡ 连通测试</button>
          <select class="ptmod-codex-bridge-select compact" id="header-lang-select" data-testid="header-lang-select" aria-label="Language">
            <option value="auto">中/EN</option>
            <option value="zh-CN">中文</option>
            <option value="en">EN</option>
          </select>
          <button type="button" class="ptmod-codex-bridge-btn secondary small" id="header-refresh-btn" hidden>刷新</button>
        </div>
      </div>

      <div class="ptmod-codex-bridge-update-banner" id="update-available-banner" data-testid="update-available-banner" hidden>
        <span class="ptmod-codex-bridge-update-banner-text" id="update-banner-text"></span>
        <div class="ptmod-codex-bridge-actions">
          <button type="button" class="ptmod-codex-bridge-btn small" id="update-banner-action-btn" data-testid="update-banner-action-btn">查看并更新</button>
          <button type="button" class="ptmod-codex-bridge-btn secondary small" id="update-banner-dismiss-btn" data-testid="update-banner-dismiss-btn" aria-label="Dismiss">×</button>
        </div>
      </div>

      <div class="ptmod-codex-bridge-ping-box" id="ping-result-panel" data-testid="ping-result-panel" hidden>
        <div class="ptmod-codex-bridge-row">
          <div class="ptmod-codex-bridge-actions">
            <span class="ptmod-codex-bridge-setting-title" id="ping-panel-title">连通测试结果</span>
            <span class="ptmod-codex-bridge-pill" id="ping-overall-pill" data-testid="ping-overall-pill" data-tone="muted">PASS</span>
            <span class="ptmod-codex-bridge-meta" id="ping-total-latency"></span>
          </div>
          <button type="button" class="ptmod-codex-bridge-btn secondary small" id="close-ping-btn">收起</button>
        </div>
        <div id="ping-hop-list" data-testid="ping-hop-list"></div>
      </div>

      <div class="ptmod-codex-bridge-conv-card" id="aux-conv-box" ${safeSurface === 'sidebar' ? 'hidden' : ''}>
        <div class="ptmod-codex-bridge-row">
          <div class="ptmod-codex-bridge-actions" style="min-width:0;">
            <span class="ptmod-codex-bridge-conv-title" id="bound-conv-title">正在读取当前对话状态…</span>
            <span class="ptmod-codex-bridge-pill" id="bound-conv-badge" data-tone="muted">检查中</span>
            <button type="button" class="ptmod-codex-bridge-help-btn" id="auth-badge-help-btn" data-testid="auth-badge-help-btn" aria-label="会话授权白名单说明">?</button>
          </div>
          <button type="button" class="ptmod-codex-bridge-uuid-badge" id="bound-conv-uuid" data-testid="bound-conv-uuid" hidden></button>
        </div>
        <div class="ptmod-codex-bridge-actions" id="aux-meta-row" hidden>
          <span class="ptmod-codex-bridge-pill" id="bound-conv-workspace" data-tone="muted" hidden></span>
          <span class="ptmod-codex-bridge-pill" id="bound-conv-label" data-tone="muted" hidden></span>
          <span class="ptmod-codex-bridge-pill" id="bound-conv-codex" data-tone="info" hidden></span>
        </div>
        <p class="ptmod-codex-bridge-conv-desc" id="bound-conv-desc" hidden></p>
        <div class="ptmod-codex-bridge-actions" id="aux-label-editor" hidden>
          <input type="text" class="ptmod-codex-bridge-input" id="aux-label-input" maxlength="80" placeholder="可选会话备注（区分同名/新会话）" />
          <button type="button" class="ptmod-codex-bridge-btn small" id="save-aux-label-btn">保存备注</button>
          <button type="button" class="ptmod-codex-bridge-btn secondary small" id="cancel-aux-label-btn">取消</button>
        </div>
        <div class="ptmod-codex-bridge-actions" id="aux-codex-editor" hidden>
          <input type="text" class="ptmod-codex-bridge-input" id="aux-codex-input" maxlength="120" placeholder="输入 Codex 会话 UUID（留空切为仅信箱轮询）" />
          <button type="button" class="ptmod-codex-bridge-btn small" id="save-aux-codex-btn">保存配对</button>
          <button type="button" class="ptmod-codex-bridge-btn secondary small" id="cancel-aux-codex-btn">取消</button>
        </div>
        <div class="ptmod-codex-bridge-row" id="top-actions" ${safeSurface === 'sidebar' ? 'hidden' : ''}>
          <div class="ptmod-codex-bridge-actions">
            <button type="button" class="ptmod-codex-bridge-btn small" id="copy-pairing-btn" data-testid="copy-pairing-btn" hidden>复制指令 · Codex</button>
            <button type="button" class="ptmod-codex-bridge-btn secondary small" id="copy-claude-pairing-btn" data-testid="copy-claude-pairing-btn" hidden>Claude</button>
          </div>
          <div class="ptmod-codex-bridge-menu-wrap" id="aux-more-wrap" hidden>
            <button type="button" class="ptmod-codex-bridge-more-btn" id="aux-more-btn" data-testid="aux-more-btn" aria-haspopup="menu" aria-expanded="false" aria-label="更多会话操作">⋯</button>
            <div class="ptmod-codex-bridge-overflow-menu" id="aux-more-menu" data-testid="aux-more-menu" role="menu" hidden>
              <button type="button" class="ptmod-codex-bridge-menu-item" role="menuitem" id="edit-aux-label-btn" data-testid="edit-aux-label-btn" hidden>修改会话备注</button>
              <button type="button" class="ptmod-codex-bridge-menu-item" role="menuitem" id="edit-aux-codex-btn" data-testid="edit-aux-codex-btn" hidden>手动配对 ID</button>
              <button type="button" class="ptmod-codex-bridge-menu-item" role="menuitem" id="bind-current-btn" data-testid="bind-current-btn" hidden>设为默认兜底会话</button>
              <button type="button" class="ptmod-codex-bridge-menu-item danger-item" role="menuitem" id="unbind-btn" data-testid="unbind-btn" hidden>移除本会话授权</button>
            </div>
          </div>
        </div>
      </div>

      <div id="pairing-panel" hidden>
        <div class="ptmod-codex-bridge-row" style="margin-bottom:4px;">
          <span class="ptmod-codex-bridge-meta" id="pairing-panel-hint">把以下指令粘贴发送给目标 Codex 聊天，即可一对一连通本会话（无需改动全局默认 ★）：</span>
          <div class="ptmod-codex-bridge-actions">
            <button type="button" class="ptmod-codex-bridge-btn secondary small" id="copy-pairing-again-btn">再次复制</button>
            <button type="button" class="ptmod-codex-bridge-btn secondary small" id="close-pairing-btn">收起</button>
          </div>
        </div>
        <div class="ptmod-codex-bridge-mono" id="pairing-box"></div>
        <p class="ptmod-codex-bridge-conv-desc" id="pairing-first-run-tip" style="margin-top:6px;">提示：首次安装插件后，请在 Codex 中新建一条对话（或重开 Codex）以加载刚写入 config.toml 的 codex_bridge 工具。</p>
      </div>
    </section>

    <section class="ptmod-codex-bridge-card ptmod-codex-bridge-onboard-card" id="onboarding-guide-card" data-testid="onboarding-guide-card" hidden>
      <div class="ptmod-codex-bridge-row">
        <div class="ptmod-codex-bridge-actions">
          <h2 class="ptmod-codex-bridge-section-title" id="onboard-heading">3 步快速开启一对一双向桥接</h2>
          <span class="ptmod-codex-bridge-pill" id="onboard-pill" data-tone="info">首次使用引导</span>
        </div>
        <span class="ptmod-codex-bridge-meta" id="onboard-submeta">零轮询空闲唤醒 · 免改全局默认</span>
      </div>
      <svg class="ptmod-codex-bridge-onboard-svg" id="onboard-svg" viewBox="0 0 540 84" role="img" aria-label="三步快速配对引导图">
        <line x1="112" y1="38" x2="228" y2="38" stroke="#64748b" stroke-opacity="0.28" stroke-width="2" />
        <line class="ptmod-codex-bridge-flow-line" x1="112" y1="38" x2="228" y2="38" stroke="#3b82f6" stroke-width="2.2" stroke-linecap="round" />
        <line x1="312" y1="38" x2="428" y2="38" stroke="#64748b" stroke-opacity="0.28" stroke-width="2" />
        <line class="ptmod-codex-bridge-flow-line" x1="312" y1="38" x2="428" y2="38" stroke="#0ea5e9" stroke-width="2.2" stroke-linecap="round" />

        <g transform="translate(70, 38)">
          <circle r="22" fill="#16a34a" fill-opacity="0.16" stroke="#16a34a" stroke-width="1.6" />
          <path d="M-7 0.5 L-2 5.5 L8 -5" fill="none" stroke="#16a34a" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" />
          <text id="onboard-svg-step1" x="0" y="34" text-anchor="middle" fill="#64748b" font-size="10.5" font-weight="600">① 配置就绪 ✓</text>
        </g>

        <g transform="translate(270, 38)">
          <circle class="ptmod-codex-bridge-pulse-ring" r="25" fill="none" stroke="#2563eb" stroke-width="1.6" />
          <circle r="21" fill="#2563eb" fill-opacity="0.16" stroke="#2563eb" stroke-width="1.6" />
          <rect x="-7" y="-8" width="11" height="13" rx="2" fill="none" stroke="#3b82f6" stroke-width="1.8" />
          <path d="M-3 -4 H7 V8 H-3" fill="none" stroke="#3b82f6" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
          <text id="onboard-svg-step2" x="0" y="34" text-anchor="middle" fill="#3b82f6" font-size="10.5" font-weight="600">② 复制配对指令</text>
        </g>

        <g transform="translate(470, 38)">
          <circle class="ptmod-codex-bridge-pulse-ring" r="25" fill="none" stroke="#0ea5e9" stroke-width="1.4" />
          <circle r="21" fill="#0ea5e9" fill-opacity="0.15" stroke="#0ea5e9" stroke-width="1.6" />
          <path d="M-8 -6 H8 V5 H-2 L-7 9 V5 H-8 Z" fill="none" stroke="#0ea5e9" stroke-width="1.8" stroke-linejoin="round" />
          <path d="M0 -3.5 V2.5 M-3 -0.5 H3" fill="none" stroke="#0ea5e9" stroke-width="1.8" stroke-linecap="round" />
          <text id="onboard-svg-step3" x="0" y="34" text-anchor="middle" fill="#0ea5e9" font-size="10.5" font-weight="600">③ Codex 新建发送</text>
        </g>
      </svg>
      <div class="ptmod-codex-bridge-onboard-steps">
        <div class="ptmod-codex-bridge-onboard-step">
          <span class="ptmod-codex-bridge-onboard-step-title" id="onboard-s1-title">① 双端配置已就绪 ✓</span>
          <p class="ptmod-codex-bridge-onboard-step-desc" id="onboard-s1-desc">Antigravity 插件与 Codex / Claude Code MCP 工具已自动就绪。</p>
        </div>
        <div class="ptmod-codex-bridge-onboard-step">
          <span class="ptmod-codex-bridge-onboard-step-title" id="onboard-s2-title">② 在目标对话点「复制指令 · Codex」</span>
          <p class="ptmod-codex-bridge-onboard-step-desc" id="onboard-s2-desc">在任意对话右上角「+ -> Codex Bridge」点击主按钮（或「Claude」），自动开启本会话白名单。</p>
        </div>
        <div class="ptmod-codex-bridge-onboard-step">
          <span class="ptmod-codex-bridge-onboard-step-title" id="onboard-s3-title">③ 去 Codex 点「新建对话」粘贴发送</span>
          <p class="ptmod-codex-bridge-onboard-step-desc" id="onboard-s3-desc">首次安装插件后，请在 Codex 中新建一条对话（或重开 Codex）以加载刚写入 config.toml 的 codex_bridge 工具。</p>
        </div>
      </div>
      <div class="ptmod-codex-bridge-actions" id="onboard-actions" data-testid="onboard-actions" hidden>
        <button type="button" class="ptmod-codex-bridge-btn small" id="onboard-copy-codex-btn" data-testid="onboard-copy-codex-btn">复制指令 · Codex</button>
        <button type="button" class="ptmod-codex-bridge-btn accent small" id="onboard-copy-claude-btn" data-testid="onboard-copy-claude-btn">复制 Claude Code 指令</button>
      </div>
    </section>

    <section class="ptmod-codex-bridge-card" id="sidebar-sessions-section" data-testid="sidebar-sessions-section" ${safeSurface === 'sidebar' ? '' : 'hidden'}>
      <div class="ptmod-codex-bridge-row">
        <div class="ptmod-codex-bridge-actions">
          <h2 class="ptmod-codex-bridge-section-title" id="sidebar-sessions-title">已授权会话 · 点击任意行即过滤下方任务</h2>
          <button type="button" class="ptmod-codex-bridge-help-btn" id="sessions-help-btn" data-testid="sessions-help-btn" aria-label="会话授权白名单说明">?</button>
          <span class="ptmod-codex-bridge-meta" id="authorized-count-text">0 个会话</span>
        </div>
        <div class="ptmod-codex-bridge-actions">
          <button type="button" class="ptmod-codex-bridge-btn secondary small" id="clear-session-filter-btn" data-testid="clear-session-filter-btn" hidden>显示全部会话 ×</button>
          <button type="button" class="ptmod-codex-bridge-btn danger small" id="clear-all-bindings-btn" hidden>全部解绑</button>
        </div>
      </div>
      <div class="ptmod-codex-bridge-session-list" id="authorized-conv-list" data-testid="authorized-conv-list"></div>
    </section>

    <section class="ptmod-codex-bridge-card" id="task-section" data-testid="task-section" ${safeSurface === 'sidebar' ? '' : 'hidden'}>
      <div class="ptmod-codex-bridge-row">
        <h2 class="ptmod-codex-bridge-section-title" id="task-section-title">${safeSurface === 'sidebar' ? '全局任务队列与历史记录' : '本对话任务队列与记录'}</h2>
        <div class="ptmod-codex-bridge-actions">
          <button type="button" class="ptmod-codex-bridge-btn secondary small" id="clear-history-btn" data-testid="clear-history-btn" hidden>清理历史已完成记录</button>
          <button type="button" class="ptmod-codex-bridge-btn danger small" id="cancel-queued-btn" hidden>清空排队</button>
          <button type="button" class="ptmod-codex-bridge-btn secondary small" id="refresh-btn" hidden>刷新</button>
        </div>
      </div>

      <div class="ptmod-codex-bridge-tabs" role="tablist">
        <button type="button" class="ptmod-codex-bridge-tab" id="filter-tab-all" role="tab" data-filter="all" aria-selected="true">全部 0</button>
        <button type="button" class="ptmod-codex-bridge-tab" id="filter-tab-active" role="tab" data-filter="active" aria-selected="false">排队/执行中 0</button>
        <button type="button" class="ptmod-codex-bridge-tab" id="filter-tab-done" role="tab" data-filter="done" aria-selected="false">已完成 0</button>
        <button type="button" class="ptmod-codex-bridge-tab" id="filter-tab-cancelled" role="tab" data-filter="cancelled" aria-selected="false">已取消 0</button>
        <button type="button" class="ptmod-codex-bridge-tab" id="filter-tab-failed" role="tab" data-filter="failed" aria-selected="false">异常/超时 0</button>
      </div>

      <div class="ptmod-codex-bridge-task-list" id="task-list" data-testid="task-list"></div>
    </section>

    <section class="ptmod-codex-bridge-card" id="notification-section" data-testid="notification-section" ${safeSurface === 'sidebar' ? '' : 'hidden'}>
      <div class="ptmod-codex-bridge-row">
        <div class="ptmod-codex-bridge-actions">
          <h2 class="ptmod-codex-bridge-section-title" id="notification-section-title">${safeSurface === 'sidebar' ? '上行独立通知 (Antigravity → Codex · notify_codex)' : '本对话上行通知 (notify_codex)'}</h2>
          <span class="ptmod-codex-bridge-pill" data-tone="info"><span id="notif-label-saved">已保存</span> <span id="notif-count-saved">0</span></span>
          <span class="ptmod-codex-bridge-pill" data-tone="warning"><span id="notif-label-delivered">已送达聊天</span> <span id="notif-count-delivered">0</span></span>
          <span class="ptmod-codex-bridge-pill" data-tone="success"><span id="notif-label-processed">Codex 已处理</span> <span id="notif-count-processed">0</span></span>
        </div>
        <div class="ptmod-codex-bridge-actions">
          <button type="button" class="ptmod-codex-bridge-btn secondary small" id="clear-notifications-btn" data-testid="clear-notifications-btn" hidden>清理已处理通知</button>
        </div>
      </div>

      <div class="ptmod-codex-bridge-task-list" id="notification-list" data-testid="notification-list"></div>
    </section>

    <section class="ptmod-codex-bridge-card" id="ask-section" data-testid="ask-section" ${safeSurface === 'sidebar' ? '' : 'hidden'}>
      <div class="ptmod-codex-bridge-row">
        <div class="ptmod-codex-bridge-actions">
          <h2 class="ptmod-codex-bridge-section-title" id="ask-section-title">${safeSurface === 'sidebar' ? '对等委派记录 (Antigravity → Codex · ask_codex)' : '本对话对等委派 (ask_codex)'}</h2>
          <span class="ptmod-codex-bridge-pill" id="ask-direction-pill" data-tone="info">Agy → Codex</span>
          <span class="ptmod-codex-bridge-pill" data-tone="warning"><span id="ask-label-running">执行中</span> <span id="ask-count-running">0</span></span>
          <span class="ptmod-codex-bridge-pill" data-tone="success"><span id="ask-label-done">已完成</span> <span id="ask-count-done">0</span></span>
          <span class="ptmod-codex-bridge-pill" data-tone="danger"><span id="ask-label-failed">失败/超时</span> <span id="ask-count-failed">0</span></span>
        </div>
        <div class="ptmod-codex-bridge-actions">
          <button type="button" class="ptmod-codex-bridge-btn secondary small" id="clear-asks-btn" data-testid="clear-asks-btn" hidden>清理已完成委派</button>
        </div>
      </div>

      <div class="ptmod-codex-bridge-task-list" id="ask-list" data-testid="ask-list"></div>
    </section>

    <div class="ptmod-codex-bridge-settings-stack" id="settings-view" data-testid="settings-view" hidden>
      <section class="ptmod-codex-bridge-card" id="bridge-settings-card" data-testid="bridge-settings-card">
        <h2 class="ptmod-codex-bridge-section-title" id="settings-card-title">桥接运行与安全设置</h2>
        <div class="ptmod-codex-bridge-setting-list">
          <div class="ptmod-codex-bridge-setting-row">
            <div class="ptmod-codex-bridge-setting-info">
              <span class="ptmod-codex-bridge-setting-title" id="setting-lang-title">界面语言 (Language)</span>
              <span class="ptmod-codex-bridge-setting-desc" id="setting-lang-desc">切换控制台、右侧栏、诊断卡片与复制的配对指令语言。</span>
            </div>
            <select class="ptmod-codex-bridge-select" id="setting-language-select" data-testid="setting-language-select">
              <option value="auto">跟随系统 (Auto)</option>
              <option value="zh-CN">简体中文</option>
              <option value="en">English</option>
            </select>
          </div>

          <div class="ptmod-codex-bridge-setting-row">
            <div class="ptmod-codex-bridge-setting-info">
              <span class="ptmod-codex-bridge-setting-title" id="setting-timeout-title">默认任务超时时间</span>
              <span class="ptmod-codex-bridge-setting-desc" id="setting-timeout-desc">Codex 调用 send_task 未显式指定 timeout_seconds 时的默认等待上限；调用 report_progress 会自动续期。</span>
            </div>
            <div class="ptmod-codex-bridge-actions">
              <select class="ptmod-codex-bridge-select" id="setting-timeout-select" data-testid="setting-timeout-select">
                <option value="900">15 分钟</option>
                <option value="1800" selected>30 分钟（默认）</option>
                <option value="3600">60 分钟</option>
                <option value="7200">2 小时</option>
                <option value="21600">6 小时</option>
                <option value="custom">自定义…</option>
              </select>
              <div class="ptmod-codex-bridge-actions" id="setting-timeout-custom-row" data-testid="setting-timeout-custom-row" hidden>
                <input type="number" class="ptmod-codex-bridge-input" id="setting-timeout-custom-input" data-testid="setting-timeout-custom-input" min="1" max="86400" placeholder="时长" style="min-width:78px;max-width:98px;" />
                <select class="ptmod-codex-bridge-select" id="setting-timeout-custom-unit" data-testid="setting-timeout-custom-unit" style="min-width:80px;">
                  <option value="60">分钟</option>
                  <option value="1">秒</option>
                </select>
                <button type="button" class="ptmod-codex-bridge-btn small" id="save-custom-timeout-btn" data-testid="save-custom-timeout-btn">应用</button>
              </div>
            </div>
          </div>

          <div class="ptmod-codex-bridge-setting-row">
            <div class="ptmod-codex-bridge-setting-info">
              <span class="ptmod-codex-bridge-setting-title" id="setting-stop-title">Stop Hook 防忘交卷提醒</span>
              <span class="ptmod-codex-bridge-setting-desc" id="setting-stop-desc">当会话处理桥接任务进入空闲但尚未调用 submit_result 时，自动提醒补交一次回执。</span>
            </div>
            <button type="button" role="switch" aria-checked="true" class="ptmod-codex-bridge-switch" id="setting-stop-hook-toggle" data-testid="setting-stop-hook-toggle">
              <span class="ptmod-codex-bridge-switch-thumb"></span>
            </button>
          </div>

          <div class="ptmod-codex-bridge-setting-row">
            <div class="ptmod-codex-bridge-setting-info">
              <span class="ptmod-codex-bridge-setting-title" id="setting-auto-allow-title">本插件 MCP 工具免确认执行</span>
              <span class="ptmod-codex-bridge-setting-desc" id="setting-auto-allow-desc">自动放行只读与回执类工具（ask_codex 在 workspace-write 模式下仍需用户手动确认）。</span>
            </div>
            <button type="button" role="switch" aria-checked="true" class="ptmod-codex-bridge-switch" id="setting-auto-allow-toggle" data-testid="setting-auto-allow-toggle">
              <span class="ptmod-codex-bridge-switch-thumb"></span>
            </button>
          </div>
        </div>
      </section>

      <section class="ptmod-codex-bridge-card" id="doctor-card" data-testid="doctor-card">
        <div class="ptmod-codex-bridge-row">
          <div class="ptmod-codex-bridge-actions">
            <h2 class="ptmod-codex-bridge-section-title" id="doctor-card-title">环境自检 (Doctor)</h2>
            <span class="ptmod-codex-bridge-pill" id="doctor-overall-pill" data-testid="doctor-overall-pill" data-tone="muted">待检测</span>
          </div>
          <button type="button" class="ptmod-codex-bridge-btn secondary small" id="run-doctor-btn" data-testid="run-doctor-btn">↻ 重新自检</button>
        </div>
        <div class="ptmod-codex-bridge-setting-list" id="doctor-check-list" data-testid="doctor-check-list"></div>
      </section>

      <section class="ptmod-codex-bridge-card" id="about-updates-card" data-testid="about-updates-card">
        <h2 class="ptmod-codex-bridge-section-title" id="about-card-title">关于与更新</h2>
        <div class="ptmod-codex-bridge-setting-list">
          <div class="ptmod-codex-bridge-setting-row">
            <div class="ptmod-codex-bridge-actions">
              <a href="https://github.com/MOLUOGH/agy-codex-bridge" target="_blank" rel="noopener noreferrer" class="ptmod-codex-bridge-repo-link" id="about-repo-link">Agy Codex Bridge ↗</a>
              <span class="ptmod-codex-bridge-pill" id="about-version-pill" data-tone="muted">v${safeVersion}</span>
              <span class="ptmod-codex-bridge-meta" id="update-status-text"></span>
            </div>
            <div class="ptmod-codex-bridge-actions">
              <button type="button" class="ptmod-codex-bridge-btn small" id="install-update-btn" data-testid="install-update-btn" hidden>立即更新</button>
              <button type="button" class="ptmod-codex-bridge-btn secondary small" id="check-updates-btn" data-testid="check-updates-btn">↻ 检查更新</button>
            </div>
          </div>

          <div class="ptmod-codex-bridge-update-alert" id="update-inline-alert" data-testid="update-inline-alert" hidden>
            <span id="update-inline-alert-text"></span>
            <div class="ptmod-codex-bridge-actions">
              <button type="button" class="ptmod-codex-bridge-btn small" id="queue-idle-update-btn" data-testid="queue-idle-update-btn" hidden>⏱ 任务完成后自动更新本次版本</button>
              <button type="button" class="ptmod-codex-bridge-btn secondary small" id="cancel-queued-update-btn" data-testid="cancel-queued-update-btn" hidden>取消预约</button>
            </div>
          </div>

          <div id="update-notes-box" class="ptmod-codex-bridge-conv-card" hidden>
            <div class="ptmod-codex-bridge-row">
              <span class="ptmod-codex-bridge-meta" id="update-notes-header">新版本更新说明</span>
              <a href="https://github.com/MOLUOGH/agy-codex-bridge/releases" target="_blank" rel="noopener noreferrer" class="ptmod-codex-bridge-meta" id="update-release-link">查看 GitHub Release ↗</a>
            </div>
            <div class="ptmod-codex-bridge-fulltext ptmod-codex-bridge-md" id="update-notes-text"></div>
          </div>

          <div class="ptmod-codex-bridge-setting-row">
            <div class="ptmod-codex-bridge-setting-info">
              <span class="ptmod-codex-bridge-setting-title" id="setting-channel-title">更新渠道</span>
              <span class="ptmod-codex-bridge-setting-desc" id="setting-channel-desc">稳定版仅接收正式 Release；测试版包含 Pre-release 预览版（切回稳定版不会降级已装版本）。</span>
            </div>
            <select class="ptmod-codex-bridge-select" id="update-channel-select" data-testid="update-channel-select">
              <option value="stable">稳定版 (Stable)</option>
              <option value="beta">测试版 (Beta)</option>
            </select>
          </div>

          <div class="ptmod-codex-bridge-setting-row">
            <div class="ptmod-codex-bridge-setting-info">
              <span class="ptmod-codex-bridge-setting-title" id="setting-autocheck-title">自动检查更新</span>
              <span class="ptmod-codex-bridge-setting-desc" id="setting-autocheck-desc">每 12 小时静默向 GitHub Releases 检查一次新版本。</span>
            </div>
            <button type="button" role="switch" aria-checked="true" class="ptmod-codex-bridge-switch" id="auto-check-updates-toggle" data-testid="auto-check-updates-toggle">
              <span class="ptmod-codex-bridge-switch-thumb"></span>
            </button>
          </div>

          <div class="ptmod-codex-bridge-setting-row">
            <div class="ptmod-codex-bridge-setting-info">
              <span class="ptmod-codex-bridge-setting-title" id="setting-autoinstall-title">空闲时自动安装更新</span>
              <span class="ptmod-codex-bridge-setting-desc" id="setting-autoinstall-desc">当全部会话均无排队或执行中任务时，校验 SHA-256 并自动热安装同主版本更新（无需重启 Antigravity）。</span>
            </div>
            <button type="button" role="switch" aria-checked="false" class="ptmod-codex-bridge-switch" id="auto-install-updates-toggle" data-testid="auto-install-updates-toggle">
              <span class="ptmod-codex-bridge-switch-thumb"></span>
            </button>
          </div>
        </div>
      </section>
    </div>

    <div class="ptmod-codex-bridge-popover" id="help-popover" data-testid="help-popover" role="tooltip" hidden></div>
    <div class="ptmod-codex-bridge-toast" id="feedback-toast" data-testid="feedback-toast" role="status" aria-live="polite" hidden></div>
  </div>

  <script>
    (() => {
      const injectedCfg = (typeof window.__ANTIGRAVITY_SIDECAR_CONFIG__ === 'object' && window.__ANTIGRAVITY_SIDECAR_CONFIG__)
        ? window.__ANTIGRAVITY_SIDECAR_CONFIG__
        : null;
      const rawSearch = (typeof window.__ANTIGRAVITY_SIDECAR_SEARCH__ === 'string' && window.__ANTIGRAVITY_SIDECAR_SEARCH__)
        || window.location.search
        || '';
      const urlParams = new URLSearchParams(rawSearch && !rawSearch.startsWith('?') ? ('?' + rawSearch) : rawSearch);
      const fallbackToken = (injectedCfg && typeof injectedCfg.token === 'string' ? injectedCfg.token : '')
        || urlParams.get('token')
        || '';
      const UUID_CLIENT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      function getHostConvId() {
        const liveCfg = (typeof window.__ANTIGRAVITY_SIDECAR_CONFIG__ === 'object' && window.__ANTIGRAVITY_SIDECAR_CONFIG__)
          ? window.__ANTIGRAVITY_SIDECAR_CONFIG__
          : injectedCfg;
        const raw = (window.sidecar && typeof window.sidecar.conversationId === 'string' && window.sidecar.conversationId)
          || (liveCfg && typeof liveCfg.conversationId === 'string' ? liveCfg.conversationId : '')
          || urlParams.get('conversationId')
          || '';
        return UUID_CLIENT_RE.test(raw.trim()) ? raw.trim().toLowerCase() : '';
      }

      const bakedSurface = document.documentElement.getAttribute('data-surface') === 'sidebar' ? 'sidebar' : 'aux';
      const surface = urlParams.get('view') === 'sidebar' ? 'sidebar' : bakedSurface;
      if (surface !== bakedSurface) {
        document.documentElement.setAttribute('data-surface', surface);
      }
      const isSidebar = surface === 'sidebar';

      const statusDot = document.getElementById('status-dot');
      const statusHeadline = document.getElementById('status-headline');
      const sidebarNavTabs = document.getElementById('sidebar-nav-tabs');
      const navTabConsole = document.getElementById('nav-tab-console');
      const navTabSettings = document.getElementById('nav-tab-settings');
      const navTabSettingsLabel = document.getElementById('nav-tab-settings-label');
      const settingsUpdateDot = document.getElementById('settings-update-dot');
      const heartbeatText = document.getElementById('heartbeat-text');
      const headerPingBtn = document.getElementById('header-ping-btn');
      const headerLangSelect = document.getElementById('header-lang-select');
      const headerRefreshBtn = document.getElementById('header-refresh-btn');
      const updateAvailableBanner = document.getElementById('update-available-banner');
      const updateBannerText = document.getElementById('update-banner-text');
      const updateBannerActionBtn = document.getElementById('update-banner-action-btn');
      const updateBannerDismissBtn = document.getElementById('update-banner-dismiss-btn');
      const pingResultPanel = document.getElementById('ping-result-panel');
      const pingPanelTitle = document.getElementById('ping-panel-title');
      const pingOverallPill = document.getElementById('ping-overall-pill');
      const pingTotalLatency = document.getElementById('ping-total-latency');
      const closePingBtn = document.getElementById('close-ping-btn');
      const pingHopList = document.getElementById('ping-hop-list');
      const auxConvBox = document.getElementById('aux-conv-box');
      const auxMetaRow = document.getElementById('aux-meta-row');
      const boundConvTitle = document.getElementById('bound-conv-title');
      const boundConvLabel = document.getElementById('bound-conv-label');
      const boundConvWorkspace = document.getElementById('bound-conv-workspace');
      const boundConvCodex = document.getElementById('bound-conv-codex');
      const editAuxCodexBtn = document.getElementById('edit-aux-codex-btn');
      const editAuxLabelBtn = document.getElementById('edit-aux-label-btn');
      const auxLabelEditor = document.getElementById('aux-label-editor');
      const auxLabelInput = document.getElementById('aux-label-input');
      const saveAuxLabelBtn = document.getElementById('save-aux-label-btn');
      const cancelAuxLabelBtn = document.getElementById('cancel-aux-label-btn');
      const auxCodexEditor = document.getElementById('aux-codex-editor');
      const auxCodexInput = document.getElementById('aux-codex-input');
      const saveAuxCodexBtn = document.getElementById('save-aux-codex-btn');
      const cancelAuxCodexBtn = document.getElementById('cancel-aux-codex-btn');
      const boundConvBadge = document.getElementById('bound-conv-badge');
      const authBadgeHelpBtn = document.getElementById('auth-badge-help-btn');
      const boundConvUuid = document.getElementById('bound-conv-uuid');
      const boundConvDesc = document.getElementById('bound-conv-desc');
      const topActions = document.getElementById('top-actions');
      const copyPairingBtn = document.getElementById('copy-pairing-btn');
      const copyClaudePairingBtn = document.getElementById('copy-claude-pairing-btn');
      const auxMoreWrap = document.getElementById('aux-more-wrap');
      const auxMoreBtn = document.getElementById('aux-more-btn');
      const auxMoreMenu = document.getElementById('aux-more-menu');
      const unbindBtn = document.getElementById('unbind-btn');
      const bindCurrentBtn = document.getElementById('bind-current-btn');
      const pairingPanel = document.getElementById('pairing-panel');
      const pairingPanelHint = document.getElementById('pairing-panel-hint');
      const pairingBox = document.getElementById('pairing-box');
      const pairingFirstRunTip = document.getElementById('pairing-first-run-tip');
      const copyPairingAgainBtn = document.getElementById('copy-pairing-again-btn');
      const closePairingBtn = document.getElementById('close-pairing-btn');
      const feedbackToast = document.getElementById('feedback-toast');
      const onboardingGuideCard = document.getElementById('onboarding-guide-card');
      const onboardHeading = document.getElementById('onboard-heading');
      const onboardPill = document.getElementById('onboard-pill');
      const onboardSubmeta = document.getElementById('onboard-submeta');
      const onboardSvg = document.getElementById('onboard-svg');
      const onboardSvgStep1 = document.getElementById('onboard-svg-step1');
      const onboardSvgStep2 = document.getElementById('onboard-svg-step2');
      const onboardSvgStep3 = document.getElementById('onboard-svg-step3');
      const onboardS1Title = document.getElementById('onboard-s1-title');
      const onboardS1Desc = document.getElementById('onboard-s1-desc');
      const onboardS2Title = document.getElementById('onboard-s2-title');
      const onboardS2Desc = document.getElementById('onboard-s2-desc');
      const onboardS3Title = document.getElementById('onboard-s3-title');
      const onboardS3Desc = document.getElementById('onboard-s3-desc');
      const onboardActions = document.getElementById('onboard-actions');
      const onboardCopyCodexBtn = document.getElementById('onboard-copy-codex-btn');
      const onboardCopyClaudeBtn = document.getElementById('onboard-copy-claude-btn');
      const sidebarSessionsSection = document.getElementById('sidebar-sessions-section');
      const sidebarSessionsTitle = document.getElementById('sidebar-sessions-title');
      const sessionsHelpBtn = document.getElementById('sessions-help-btn');
      const authorizedCountText = document.getElementById('authorized-count-text');
      const clearSessionFilterBtn = document.getElementById('clear-session-filter-btn');
      const clearAllBindingsBtn = document.getElementById('clear-all-bindings-btn');
      const authorizedConvList = document.getElementById('authorized-conv-list');
      const taskSection = document.getElementById('task-section');
      const taskSectionTitle = document.getElementById('task-section-title');
      const clearHistoryBtn = document.getElementById('clear-history-btn');
      const cancelQueuedBtn = document.getElementById('cancel-queued-btn');
      const refreshBtn = document.getElementById('refresh-btn');
      const taskList = document.getElementById('task-list');
      const notificationSection = document.getElementById('notification-section');
      const notificationSectionTitle = document.getElementById('notification-section-title');
      const clearNotificationsBtn = document.getElementById('clear-notifications-btn');
      const notifCountSaved = document.getElementById('notif-count-saved');
      const notifCountDelivered = document.getElementById('notif-count-delivered');
      const notifCountProcessed = document.getElementById('notif-count-processed');
      const notifLabelSaved = document.getElementById('notif-label-saved');
      const notifLabelDelivered = document.getElementById('notif-label-delivered');
      const notifLabelProcessed = document.getElementById('notif-label-processed');
      const notificationList = document.getElementById('notification-list');
      const askSection = document.getElementById('ask-section');
      const askSectionTitle = document.getElementById('ask-section-title');
      const clearAsksBtn = document.getElementById('clear-asks-btn');
      const askCountRunning = document.getElementById('ask-count-running');
      const askCountDone = document.getElementById('ask-count-done');
      const askCountFailed = document.getElementById('ask-count-failed');
      const askLabelRunning = document.getElementById('ask-label-running');
      const askLabelDone = document.getElementById('ask-label-done');
      const askLabelFailed = document.getElementById('ask-label-failed');
      const askList = document.getElementById('ask-list');
      const settingsView = document.getElementById('settings-view');
      const settingsCardTitle = document.getElementById('settings-card-title');
      const settingLangTitle = document.getElementById('setting-lang-title');
      const settingLangDesc = document.getElementById('setting-lang-desc');
      const settingLanguageSelect = document.getElementById('setting-language-select');
      const settingTimeoutTitle = document.getElementById('setting-timeout-title');
      const settingTimeoutDesc = document.getElementById('setting-timeout-desc');
      const settingTimeoutSelect = document.getElementById('setting-timeout-select');
      const settingTimeoutCustomRow = document.getElementById('setting-timeout-custom-row');
      const settingTimeoutCustomInput = document.getElementById('setting-timeout-custom-input');
      const settingTimeoutCustomUnit = document.getElementById('setting-timeout-custom-unit');
      const saveCustomTimeoutBtn = document.getElementById('save-custom-timeout-btn');
      const settingStopTitle = document.getElementById('setting-stop-title');
      const settingStopDesc = document.getElementById('setting-stop-desc');
      const settingStopHookToggle = document.getElementById('setting-stop-hook-toggle');
      const settingAutoAllowTitle = document.getElementById('setting-auto-allow-title');
      const settingAutoAllowDesc = document.getElementById('setting-auto-allow-desc');
      const settingAutoAllowToggle = document.getElementById('setting-auto-allow-toggle');
      const doctorCardTitle = document.getElementById('doctor-card-title');
      const doctorOverallPill = document.getElementById('doctor-overall-pill');
      const runDoctorBtn = document.getElementById('run-doctor-btn');
      const doctorCheckList = document.getElementById('doctor-check-list');
      const aboutCardTitle = document.getElementById('about-card-title');
      const aboutUpdatesCard = document.getElementById('about-updates-card');
      const aboutRepoLink = document.getElementById('about-repo-link');
      const aboutVersionPill = document.getElementById('about-version-pill');
      const updateStatusText = document.getElementById('update-status-text');
      const installUpdateBtn = document.getElementById('install-update-btn');
      const checkUpdatesBtn = document.getElementById('check-updates-btn');
      const updateInlineAlert = document.getElementById('update-inline-alert');
      const updateInlineAlertText = document.getElementById('update-inline-alert-text');
      const queueIdleUpdateBtn = document.getElementById('queue-idle-update-btn');
      const cancelQueuedUpdateBtn = document.getElementById('cancel-queued-update-btn');
      const updateNotesBox = document.getElementById('update-notes-box');
      const updateNotesHeader = document.getElementById('update-notes-header');
      const updateReleaseLink = document.getElementById('update-release-link');
      const updateNotesText = document.getElementById('update-notes-text');
      const settingChannelTitle = document.getElementById('setting-channel-title');
      const settingChannelDesc = document.getElementById('setting-channel-desc');
      const updateChannelSelect = document.getElementById('update-channel-select');
      const settingAutocheckTitle = document.getElementById('setting-autocheck-title');
      const settingAutocheckDesc = document.getElementById('setting-autocheck-desc');
      const autoCheckUpdatesToggle = document.getElementById('auto-check-updates-toggle');
      const settingAutoinstallTitle = document.getElementById('setting-autoinstall-title');
      const settingAutoinstallDesc = document.getElementById('setting-autoinstall-desc');
      const autoInstallUpdatesToggle = document.getElementById('auto-install-updates-toggle');
      const helpPopover = document.getElementById('help-popover');
      const filterTabs = Array.from(document.querySelectorAll('.ptmod-codex-bridge-tab[data-filter]'));

      let uiLanguageSetting = 'auto';
      function resolveEffectiveLang() {
        if (uiLanguageSetting === 'zh-CN' || uiLanguageSetting === 'en') {
          return uiLanguageSetting;
        }
        const navLang = (typeof navigator === 'object' && navigator && typeof navigator.language === 'string' && navigator.language)
          ? navigator.language
          : 'en';
        return navLang.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en';
      }
      function isEn() {
        return resolveEffectiveLang() === 'en';
      }
      function tr(zh, en) {
        return isEn() ? en : zh;
      }

      const AUTH_WHITELIST_HELP_ZH = '授权白名单说明：为防止 Codex 拿着以前的旧 UUID 往不想被打扰的聊天里乱塞消息，只有登记在已授权白名单里的对话才允许收发任务。点击「复制指令 · Codex」会自动开启本会话一对一授权（不改动全局默认 ★）；在 ⋯ 菜单点击「移除本会话授权」即刻吊销收信权限。';
      const AUTH_WHITELIST_HELP_EN = 'Authorization Allowlist: Only explicitly authorized conversations may receive tasks, preventing stale UUIDs from interrupting unrelated chats. Clicking "Copy · Codex" (or "Claude") authorizes this conversation 1-to-1 without changing your global default (★).';

      auxConvBox.hidden = isSidebar;
      if (topActions) topActions.hidden = isSidebar;
      if (sidebarNavTabs) sidebarNavTabs.hidden = !isSidebar;
      sidebarSessionsSection.hidden = !isSidebar;
      if (headerRefreshBtn) headerRefreshBtn.hidden = true;
      if (refreshBtn) refreshBtn.hidden = true;
      if (isSidebar) {
        taskSection.hidden = false;
        if (notificationSection) notificationSection.hidden = false;
        if (askSection) askSection.hidden = false;
      }

      let activeSidebarTab = urlParams.get('tab') === 'settings' ? 'settings' : 'console';
      let activeFilter = 'all';
      let selectedConvFilter = '';
      let currentHostWorkspaceUri = '';
      let initialWorkspaceProbed = false;
      let currentAuxHostUuid = '';
      let currentAuxHostLabel = '';
      let currentAuxHostCodexId = '';
      let openRowMenuConvId = '';
      let activeRowMenuBtn = null;
      let activeRowMenuEl = null;
      let activeRowMenuRowEl = null;
      let editingSessionLabelConvId = '';
      let editingSessionLabelDraft = '';
      let editingSessionCodexConvId = '';
      let editingSessionCodexDraft = '';
      let lastFilterCounts = { all: 0, active: 0, done: 0, cancelled: 0, failed: 0 };
      let lastCopiedPairingText = '';
      let lastCopiedPairingTarget = 'codex';
      let lastCopiedPairingSourceObj = null;
      let unbindTargetConvId = '';
      let currentUpdateSnapshot = null;
      let lastDoctorReport = null;
      let lastPingReport = null;
      let lastStatusPayload = null;
      let settingsLoadedOnce = false;
      let doctorLoadedOnce = false;
      let hasZeroGlobalSessions = false;
      let activeHelpAnchor = null;
      let pinnedHelpAnchor = null;
      let confirmClearAllArmed = false;
      let confirmClearAllTimer = null;
      let confirmClearHistoryArmed = false;
      let confirmClearHistoryTimer = null;
      let lastCleanableHistoryCount = 0;
      let confirmClearNotifsArmed = false;
      let confirmClearNotifsTimer = null;
      let lastProcessedNotifCount = 0;
      let confirmClearAsksArmed = false;
      let confirmClearAsksTimer = null;
      let lastCleanableAskCount = 0;
      let toastTimer = null;
      let pollInFlight = false;
      let latestPollSeq = 0;
      let appliedPollSeq = 0;
      let lastRenderedTasks = [];
      let lastRenderedNotifications = [];
      let lastRenderedAsks = [];
      let detailEpoch = 0;

      const expandedTaskIds = new Set();
      const taskDetailCache = new Map();
      const taskDetailLoading = new Set();
      const taskDetailFailed = new Map();

      const expandedNotifIds = new Set();
      const notifDetailCache = new Map();
      const notifDetailLoading = new Set();
      const notifDetailFailed = new Map();

      const expandedAskIds = new Set();
      const askDetailCache = new Map();
      const askDetailLoading = new Set();
      const askDetailFailed = new Map();

      const expandedAttachmentIds = new Set();
      const attachmentContentCache = new Map();
      const attachmentLoadingIds = new Set();
      const attachmentErrorMap = new Map();

      function updateFilterTabLabels() {
        for (const tab of filterTabs) {
          const f = tab.dataset.filter;
          if (f === 'all') tab.textContent = tr('全部 ', 'All ') + lastFilterCounts.all;
          else if (f === 'active') tab.textContent = tr('排队/执行中 ', 'Active ') + lastFilterCounts.active;
          else if (f === 'done') tab.textContent = tr('已完成 ', 'Done ') + lastFilterCounts.done;
          else if (f === 'cancelled') tab.textContent = tr('已取消 ', 'Cancelled ') + lastFilterCounts.cancelled;
          else if (f === 'failed') tab.textContent = tr('异常/超时 ', 'Failed ') + lastFilterCounts.failed;
        }
      }

      function applyStaticLocale() {
        document.documentElement.setAttribute('lang', isEn() ? 'en' : 'zh-CN');
        if (navTabConsole) navTabConsole.textContent = tr('控制台', 'Console');
        if (navTabSettingsLabel) {
          navTabSettingsLabel.textContent = tr('设置', 'Settings');
        } else if (navTabSettings && navTabSettings.children.length === 0) {
          navTabSettings.textContent = tr('设置', 'Settings');
        }
        if (!lastStatusPayload) {
          if (heartbeatText) heartbeatText.textContent = tr('正在连接…', 'Connecting…');
          if (boundConvTitle) boundConvTitle.textContent = tr('正在读取当前对话状态…', 'Loading conversation status…');
          if (boundConvBadge) boundConvBadge.textContent = tr('检查中', 'Checking');
        }
        if (headerLangSelect) headerLangSelect.setAttribute('aria-label', tr('界面语言', 'UI Language'));
        if (authBadgeHelpBtn) authBadgeHelpBtn.setAttribute('aria-label', tr('会话授权白名单说明', 'Session allowlist help'));
        if (sessionsHelpBtn) sessionsHelpBtn.setAttribute('aria-label', tr('会话授权白名单说明', 'Session allowlist help'));
        if (auxMoreBtn) auxMoreBtn.setAttribute('aria-label', tr('更多会话操作', 'More session actions'));
        if (headerPingBtn && !headerPingBtn.disabled) {
          headerPingBtn.textContent = tr('⚡ 连通测试', '⚡ Ping');
        }
        if (headerRefreshBtn) headerRefreshBtn.textContent = tr('刷新', 'Refresh');
        if (pingPanelTitle) pingPanelTitle.textContent = tr('连通测试结果', 'Connectivity Ping');
        if (closePingBtn) closePingBtn.textContent = tr('收起', 'Hide');

        if (headerLangSelect) {
          for (const opt of Array.from(headerLangSelect.options || [])) {
            if (opt.value === 'auto') opt.textContent = tr('中/EN', 'EN/中');
            else if (opt.value === 'zh-CN') opt.textContent = '中文';
            else if (opt.value === 'en') opt.textContent = 'EN';
          }
          headerLangSelect.value = uiLanguageSetting;
        }
        if (settingLanguageSelect) {
          for (const opt of Array.from(settingLanguageSelect.options || [])) {
            if (opt.value === 'auto') opt.textContent = tr('跟随系统 (Auto)', 'System Default (Auto)');
            else if (opt.value === 'zh-CN') opt.textContent = '简体中文';
            else if (opt.value === 'en') opt.textContent = 'English';
          }
          settingLanguageSelect.value = uiLanguageSetting;
        }

        if (auxLabelInput) auxLabelInput.placeholder = tr('可选会话备注（区分同名/新会话）', 'Optional session note');
        if (saveAuxLabelBtn) saveAuxLabelBtn.textContent = tr('保存备注', 'Save Note');
        if (cancelAuxLabelBtn) cancelAuxLabelBtn.textContent = tr('取消', 'Cancel');
        if (auxCodexInput) auxCodexInput.placeholder = tr('输入 Codex 会话 UUID（留空切为仅信箱轮询）', 'Codex thread UUID (leave blank for poll-only)');
        if (saveAuxCodexBtn) saveAuxCodexBtn.textContent = tr('保存配对', 'Save Pairing');
        if (cancelAuxCodexBtn) cancelAuxCodexBtn.textContent = tr('取消', 'Cancel');

        if (copyPairingBtn) copyPairingBtn.textContent = tr('复制指令 · Codex', 'Copy · Codex');
        if (copyClaudePairingBtn) {
          copyClaudePairingBtn.textContent = 'Claude';
          copyClaudePairingBtn.title = tr('复制 Claude Code 一对一配对指令', 'Copy 1-to-1 pairing prompt for Claude Code');
        }
        if (editAuxLabelBtn) editAuxLabelBtn.textContent = tr('修改会话备注', 'Edit Note');
        if (editAuxCodexBtn) editAuxCodexBtn.textContent = tr('手动配对 ID', 'Pair Chat ID');
        if (bindCurrentBtn) bindCurrentBtn.textContent = tr('设为默认兜底会话', 'Set as Default');
        if (unbindBtn) unbindBtn.textContent = tr('移除本会话授权', 'Revoke Authorization');

        if (copyPairingAgainBtn) copyPairingAgainBtn.textContent = tr('再次复制', 'Copy Again');
        if (closePairingBtn) closePairingBtn.textContent = tr('收起', 'Hide');
        updatePairingPanelCopy();

        if (onboardHeading) onboardHeading.textContent = tr('3 步快速开启一对一双向桥接', '3 Steps to Start 1-to-1 Bidirectional Bridge');
        if (onboardPill) onboardPill.textContent = tr('首次使用引导', 'Quick Start');
        if (onboardSubmeta) onboardSubmeta.textContent = tr('零轮询空闲唤醒 · 免改全局默认', 'Zero-poll wakeup · Keep global default untouched');
        if (onboardSvg) onboardSvg.setAttribute('aria-label', tr('三步快速配对引导图', '3-step quick pairing guide'));
        if (onboardSvgStep1) onboardSvgStep1.textContent = tr('① 配置就绪 ✓', '① Config Ready ✓');
        if (onboardSvgStep2) onboardSvgStep2.textContent = tr('② 复制配对指令', '② Copy Prompt');
        if (onboardSvgStep3) onboardSvgStep3.textContent = tr('③ Codex 新建发送', '③ Paste in Chat');
        if (onboardS1Title) onboardS1Title.textContent = tr('① 双端配置已就绪 ✓', '① Bridge Configured ✓');
        if (onboardS1Desc) onboardS1Desc.textContent = tr('Antigravity 插件与 Codex / Claude Code MCP 工具已自动就绪。', 'Antigravity plugin and Codex / Claude Code MCP tools are registered.');
        if (onboardS2Title) onboardS2Title.textContent = tr('② 在目标对话点「复制指令 · Codex」', '② Click "Copy · Codex"');
        if (onboardS2Desc) onboardS2Desc.textContent = tr('在任意对话右上角「+ -> Codex Bridge」点击主按钮（或「Claude」），自动开启本会话白名单。', 'Open "+ -> Codex Bridge" in any chat and copy the 1-to-1 prompt (or "Claude").');
        if (onboardS3Title) onboardS3Title.textContent = tr('③ 去 Codex 点「新建对话」粘贴发送', '③ Paste in a New Codex / Claude Chat');
        if (onboardS3Desc) onboardS3Desc.textContent = tr('首次安装插件后，请在 Codex 中新建一条对话（或重开 Codex）以加载刚写入 config.toml 的 codex_bridge 工具。', 'After first install, open a new Codex chat (or restart Claude Code) to load codex_bridge, then paste & send.');
        if (onboardCopyCodexBtn) onboardCopyCodexBtn.textContent = tr('复制指令 · Codex', 'Copy · Codex');
        if (onboardCopyClaudeBtn) onboardCopyClaudeBtn.textContent = tr('复制 Claude Code 指令', 'Copy for Claude Code');

        if (sidebarSessionsTitle) sidebarSessionsTitle.textContent = tr('已授权会话 · 点击任意行即过滤下方任务', 'Authorized Sessions · Click any row to filter');
        if (clearSessionFilterBtn) clearSessionFilterBtn.textContent = tr('显示全部会话 ×', 'Show All ×');
        if (clearAllBindingsBtn && !confirmClearAllArmed) clearAllBindingsBtn.textContent = tr('全部解绑', 'Unbind All');
        if (refreshBtn) refreshBtn.textContent = tr('刷新', 'Refresh');

        updateFilterTabLabels();

        if (notifLabelSaved) notifLabelSaved.textContent = tr('已保存', 'Saved');
        if (notifLabelDelivered) notifLabelDelivered.textContent = tr('已送达聊天', 'Delivered to Chat');
        if (notifLabelProcessed) notifLabelProcessed.textContent = tr('Codex 已处理', 'Processed by Codex');

        if (askLabelRunning) askLabelRunning.textContent = tr('执行中', 'Running');
        if (askLabelDone) askLabelDone.textContent = tr('已完成', 'Done');
        if (askLabelFailed) askLabelFailed.textContent = tr('失败/超时', 'Failed/Timeout');

        if (settingsCardTitle) settingsCardTitle.textContent = tr('桥接运行与安全设置', 'Bridge Runtime & Security Settings');
        if (settingLangTitle) settingLangTitle.textContent = tr('界面语言 (Language)', 'UI Language');
        if (settingLangDesc) settingLangDesc.textContent = tr('切换控制台、右侧栏、诊断卡片与复制的配对指令语言。', 'Switch language across Sidebar Console, Aux Pane, diagnostics, and copied pairing prompts.');
        if (settingTimeoutTitle) settingTimeoutTitle.textContent = tr('默认任务超时时间', 'Default Task Timeout');
        if (settingTimeoutDesc) settingTimeoutDesc.textContent = tr('Codex 调用 send_task 未显式指定 timeout_seconds 时的默认等待上限；调用 report_progress 会自动续期。', 'Default timeout when send_task omits timeout_seconds; renewed automatically on report_progress.');
        if (settingTimeoutSelect) {
          for (const opt of Array.from(settingTimeoutSelect.options || [])) {
            if (opt.value === '900') opt.textContent = tr('15 分钟', '15 min');
            else if (opt.value === '1800') opt.textContent = tr('30 分钟（默认）', '30 min (Default)');
            else if (opt.value === '3600') opt.textContent = tr('60 分钟', '60 min');
            else if (opt.value === '7200') opt.textContent = tr('2 小时', '2 hours');
            else if (opt.value === '21600') opt.textContent = tr('6 小时', '6 hours');
            else if (opt.value === 'custom' && settingTimeoutSelect.value !== 'custom') opt.textContent = tr('自定义…', 'Custom…');
          }
        }
        if (settingTimeoutCustomInput) settingTimeoutCustomInput.placeholder = tr('时长', 'Duration');
        if (settingTimeoutCustomUnit) {
          for (const opt of Array.from(settingTimeoutCustomUnit.options || [])) {
            if (opt.value === '60') opt.textContent = tr('分钟', 'min');
            else if (opt.value === '1') opt.textContent = tr('秒', 'sec');
          }
        }
        if (saveCustomTimeoutBtn) saveCustomTimeoutBtn.textContent = tr('应用', 'Apply');
        if (settingStopTitle) settingStopTitle.textContent = tr('Stop Hook 防忘交卷提醒', 'Stop Hook Missing-Result Reminder');
        if (settingStopDesc) settingStopDesc.textContent = tr('当会话处理桥接任务进入空闲但尚未调用 submit_result 时，自动提醒补交一次回执。', 'Remind Antigravity once if an active bridge turn goes idle before calling submit_result.');
        if (settingAutoAllowTitle) settingAutoAllowTitle.textContent = tr('本插件 MCP 工具免确认执行', 'Auto-Allow Safe Bridge MCP Tools');
        if (settingAutoAllowDesc) settingAutoAllowDesc.textContent = tr('自动放行只读与回执类工具（ask_codex 在 workspace-write 模式下仍需用户手动确认）。', 'Auto-allow read-only & result tools (ask_codex with workspace-write still prompts for approval).');

        if (doctorCardTitle) doctorCardTitle.textContent = tr('环境自检 (Doctor)', 'Environment Doctor');
        if (doctorOverallPill && !lastDoctorReport) doctorOverallPill.textContent = tr('待检测', 'Pending');
        if (runDoctorBtn && !runDoctorBtn.disabled) runDoctorBtn.textContent = tr('↻ 重新自检', '↻ Run Doctor');

        if (aboutCardTitle) aboutCardTitle.textContent = tr('关于与更新', 'About & Updates');
        if (checkUpdatesBtn && !checkUpdatesBtn.disabled) checkUpdatesBtn.textContent = tr('↻ 检查更新', '↻ Check Updates');
        if (updateReleaseLink) updateReleaseLink.textContent = tr('查看 GitHub Release ↗', 'View GitHub Release ↗');
        if (settingChannelTitle) settingChannelTitle.textContent = tr('更新渠道', 'Update Channel');
        if (settingChannelDesc) settingChannelDesc.textContent = tr('稳定版仅接收正式 Release；测试版包含 Pre-release 预览版（切回稳定版不会降级已装版本）。', 'Stable receives official releases; Beta includes pre-releases (switching back never downgrades).');
        if (updateChannelSelect) {
          for (const opt of Array.from(updateChannelSelect.options || [])) {
            if (opt.value === 'stable') opt.textContent = tr('稳定版 (Stable)', 'Stable');
            else if (opt.value === 'beta') opt.textContent = tr('测试版 (Beta)', 'Beta');
          }
        }
        if (settingAutocheckTitle) settingAutocheckTitle.textContent = tr('自动检查更新', 'Auto-Check for Updates');
        if (settingAutocheckDesc) settingAutocheckDesc.textContent = tr('每 12 小时静默向 GitHub Releases 检查一次新版本。', 'Silently check GitHub Releases every 12 hours.');
        if (settingAutoinstallTitle) settingAutoinstallTitle.textContent = tr('空闲时自动安装更新', 'Auto-Install Updates When Idle');
        if (settingAutoinstallDesc) settingAutoinstallDesc.textContent = tr('当全部会话均无排队或执行中任务时，校验 SHA-256 并自动热安装同主版本更新（无需重启 Antigravity）。', 'Verify SHA-256 and hot-install same-major updates when all sessions are idle.');

        if (lastDoctorReport) renderDoctorReport(lastDoctorReport);
        if (lastPingReport) renderPingReport(lastPingReport, { reveal: false });
        if (currentUpdateSnapshot) applyUpdateStatusUi(currentUpdateSnapshot);
      }

      function updatePairingPanelCopy() {
        if (pairingPanelHint) {
          pairingPanelHint.textContent = lastCopiedPairingTarget === 'claude-code'
            ? tr('把以下指令粘贴发送给 Claude Code，即可一对一连通本会话（无需改动全局默认 ★）：', 'Paste and send this prompt in Claude Code to pair 1-to-1 with this session (keeps global default ★ untouched):')
            : tr('把以下指令粘贴发送给目标 Codex 聊天，即可一对一连通本会话（无需改动全局默认 ★）：', 'Paste and send this prompt in your target Codex chat to pair 1-to-1 with this session (keeps global default ★ untouched):');
        }
        if (pairingFirstRunTip) {
          pairingFirstRunTip.textContent = lastCopiedPairingTarget === 'claude-code'
            ? tr('提示：首次安装插件后，请重启一次 Claude Code 会话以加载 ~/.claude.json 中的 codex_bridge 工具。', 'Tip: After first install, restart your Claude Code session once to load codex_bridge from ~/.claude.json.')
            : tr('提示：首次安装插件后，请在 Codex 中新建一条对话（或重开 Codex）以加载刚写入 config.toml 的 codex_bridge 工具。', 'Tip: After first install, start a new chat in Codex (or reopen Codex) to load codex_bridge from config.toml.');
        }
      }

      function syncLanguageFromPayload(settingsObj) {
        if (!settingsObj || typeof settingsObj !== 'object') return;
        const nextLang = settingsObj.ui_language;
        if (nextLang === 'auto' || nextLang === 'zh-CN' || nextLang === 'en') {
          if (nextLang !== uiLanguageSetting) {
            uiLanguageSetting = nextLang;
          }
        }
        applyStaticLocale();
      }

      async function ensureHostWorkspaceUri() {
        if (currentHostWorkspaceUri) return currentHostWorkspaceUri;
        if (window.sidecar && typeof window.sidecar.getWorkspaceUris === 'function') {
          try {
            const uris = await window.sidecar.getWorkspaceUris();
            if (Array.isArray(uris) && uris.length > 0) {
              currentHostWorkspaceUri = uris.join('; ');
            }
          } catch {}
        }
        return currentHostWorkspaceUri;
      }

      if (window.sidecar && typeof window.sidecar.onWorkspaceChange === 'function') {
        try {
          window.sidecar.onWorkspaceChange(uris => {
            if (Array.isArray(uris) && uris.length > 0) {
              currentHostWorkspaceUri = uris.join('; ');
            }
          });
        } catch {}
      }

      const canJumpConversation = () => Boolean(
        window.sidecar && window.sidecar.ui && typeof window.sidecar.ui.toggleConversation === 'function'
      );

      function shortUuid(id) {
        return typeof id === 'string' && id.length >= 8 ? id.slice(0, 8) : String(id || '');
      }

      function formatBytesHuman(bytes) {
        const n = Number(bytes || 0);
        if (!Number.isFinite(n) || n <= 0) return '0 B';
        if (n < 1024) return n + ' B';
        if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
        return (n / (1024 * 1024)).toFixed(2) + ' MB';
      }

      let dismissedUpdateBannerVersion = '';

      function showToast(msg, tone = 'info') {
        if (!feedbackToast) return;
        if (toastTimer) clearTimeout(toastTimer);
        feedbackToast.setAttribute('data-tone', tone === 'error' ? 'error' : 'info');
        feedbackToast.hidden = false;
        feedbackToast.textContent = msg;
        toastTimer = setTimeout(() => {
          feedbackToast.hidden = true;
        }, tone === 'error' ? 5200 : 3400);
      }

      function appendSafeInlineMarkdown(parent, text) {
        const bt = String.fromCharCode(96);
        const tokenRe = /(\\x60[^\\x60\\r\\n]+\\x60|\\*\\*[^*\\r\\n]+\\*\\*|\\[[^\\]\\r\\n]+\\]\\(https:\\/\\/github\\.com\\/[^)\\s]+\\))/g;
        let lastIdx = 0;
        let match;
        while ((match = tokenRe.exec(text)) !== null) {
          if (match.index > lastIdx) {
            const span = document.createElement('span');
            span.textContent = text.slice(lastIdx, match.index);
            parent.appendChild(span);
          }
          const tok = match[0];
          if (tok.startsWith(bt) && tok.endsWith(bt)) {
            const code = document.createElement('code');
            code.textContent = tok.slice(1, -1);
            parent.appendChild(code);
          } else if (tok.startsWith('**') && tok.endsWith('**')) {
            const strong = document.createElement('strong');
            strong.textContent = tok.slice(2, -2);
            parent.appendChild(strong);
          } else if (tok.startsWith('[')) {
            const closeBracket = tok.indexOf('](');
            const label = tok.slice(1, closeBracket);
            const url = tok.slice(closeBracket + 2, -1);
            const link = document.createElement('a');
            link.href = url;
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
            link.textContent = label;
            if (window.sidecar && typeof window.sidecar.openExternal === 'function') {
              link.addEventListener('click', e => {
                e.preventDefault();
                window.sidecar.openExternal(url);
              });
            }
            parent.appendChild(link);
          }
          lastIdx = match.index + tok.length;
        }
        if (lastIdx < text.length) {
          const tail = document.createElement('span');
          tail.textContent = text.slice(lastIdx);
          parent.appendChild(tail);
        }
      }

      function renderSafeMarkdownInto(container, rawText) {
        if (!container) return;
        const clean = String(rawText || '').trim();
        container.textContent = clean;
        if (typeof container.replaceChildren !== 'function') return;
        container.replaceChildren();
        if (!clean) return;
        for (const rawLine of clean.split(/\\r?\\n/)) {
          const trimmed = rawLine.trim();
          if (!trimmed) continue;
          if (/^---+$/.test(trimmed)) {
            const hr = document.createElement('hr');
            hr.className = 'ptmod-codex-bridge-md-hr';
            container.appendChild(hr);
            continue;
          }
          const hMatch = /^#{1,4}\\s+(.+)$/.exec(trimmed);
          if (hMatch) {
            const h = document.createElement('div');
            h.className = 'ptmod-codex-bridge-md-h';
            appendSafeInlineMarkdown(h, hMatch[1].trim());
            container.appendChild(h);
            continue;
          }
          const liMatch = /^(\\s*)[-*]\\s+(.+)$/.exec(rawLine);
          if (liMatch) {
            const row = document.createElement('div');
            row.className = 'ptmod-codex-bridge-md-li';
            const indentLevel = Math.min(3, Math.floor(liMatch[1].length / 2));
            if (indentLevel > 0) {
              row.style.paddingLeft = (indentLevel * 14) + 'px';
            }
            const bullet = document.createElement('span');
            bullet.className = 'ptmod-codex-bridge-md-bullet';
            bullet.textContent = indentLevel > 0 ? '◦' : '•';
            const body = document.createElement('span');
            appendSafeInlineMarkdown(body, liMatch[2].trim());
            row.appendChild(bullet);
            row.appendChild(body);
            container.appendChild(row);
            continue;
          }
          const p = document.createElement('div');
          p.className = 'ptmod-codex-bridge-md-p';
          appendSafeInlineMarkdown(p, trimmed);
          container.appendChild(p);
        }
      }

      function positionHelpPopover(anchorEl) {
        if (!helpPopover || helpPopover.hidden || !anchorEl) return;
        const margin = 12;
        helpPopover.style.left = margin + 'px';
        helpPopover.style.top = margin + 'px';
        const vw = Number(window.innerWidth || (document.documentElement && document.documentElement.clientWidth) || 360);
        const vh = Number(window.innerHeight || (document.documentElement && document.documentElement.clientHeight) || 640);
        const aRect = typeof anchorEl.getBoundingClientRect === 'function'
          ? anchorEl.getBoundingClientRect()
          : { left: 24, right: 42, top: 40, bottom: 58, width: 18, height: 18 };
        const pRect = typeof helpPopover.getBoundingClientRect === 'function'
          ? helpPopover.getBoundingClientRect()
          : { width: Math.min(276, Math.max(180, vw - 24)), height: 84 };
        const popW = Math.min(Number(pRect.width || 260), Math.max(120, vw - margin * 2));
        const popH = Number(pRect.height || 84);
        const desiredLeft = aRect.left + (aRect.width / 2) - (popW / 2);
        const maxLeft = Math.max(margin, vw - popW - margin);
        const clampedLeft = Math.min(Math.max(margin, desiredLeft), maxLeft);
        let top = aRect.bottom + 6;
        if (top + popH + margin > vh && aRect.top - popH - 6 >= margin) {
          top = aRect.top - popH - 6;
        }
        helpPopover.style.left = Math.round(clampedLeft) + 'px';
        helpPopover.style.top = Math.round(Math.max(margin, top)) + 'px';
      }

      function closeHelpPopover() {
        if (activeHelpAnchor) {
          activeHelpAnchor.setAttribute('aria-expanded', 'false');
        }
        activeHelpAnchor = null;
        pinnedHelpAnchor = null;
        if (helpPopover) {
          helpPopover.hidden = true;
          helpPopover.textContent = '';
        }
      }

      function openHelpPopover(anchorEl, textOrGetter, { pin = false } = {}) {
        const text = typeof textOrGetter === 'function' ? textOrGetter() : textOrGetter;
        if (!helpPopover || !anchorEl || !text) return;
        if (activeHelpAnchor && activeHelpAnchor !== anchorEl) {
          activeHelpAnchor.setAttribute('aria-expanded', 'false');
        }
        activeHelpAnchor = anchorEl;
        if (pin) pinnedHelpAnchor = anchorEl;
        anchorEl.setAttribute('aria-expanded', 'true');
        helpPopover.textContent = text;
        helpPopover.hidden = false;
        positionHelpPopover(anchorEl);
      }

      function bindHelpButton(btnEl, textGetter) {
        if (!btnEl) return;
        btnEl.setAttribute('aria-expanded', 'false');
        btnEl.setAttribute('aria-controls', 'help-popover');
        btnEl.addEventListener('mouseenter', () => {
          if (!pinnedHelpAnchor) openHelpPopover(btnEl, textGetter, { pin: false });
        });
        btnEl.addEventListener('mouseleave', () => {
          if (!pinnedHelpAnchor && activeHelpAnchor === btnEl) closeHelpPopover();
        });
        btnEl.addEventListener('focus', () => {
          if (!pinnedHelpAnchor) openHelpPopover(btnEl, textGetter, { pin: false });
        });
        btnEl.addEventListener('blur', () => {
          if (!pinnedHelpAnchor && activeHelpAnchor === btnEl) closeHelpPopover();
        });
        btnEl.addEventListener('click', e => {
          e.stopPropagation();
          if (pinnedHelpAnchor === btnEl && !helpPopover.hidden) {
            closeHelpPopover();
            return;
          }
          openHelpPopover(btnEl, textGetter, { pin: true });
        });
      }

      function positionOverflowMenu(btnEl, menuEl) {
        if (!btnEl || !menuEl || menuEl.hidden) return;
        menuEl.style.top = 'calc(100% + 5px)';
        menuEl.style.bottom = 'auto';
        const vh = Number(window.innerHeight || (document.documentElement && document.documentElement.clientHeight) || 640);
        const bRect = typeof btnEl.getBoundingClientRect === 'function' ? btnEl.getBoundingClientRect() : null;
        const mRect = typeof menuEl.getBoundingClientRect === 'function' ? menuEl.getBoundingClientRect() : null;
        const menuH = Number((mRect && mRect.height) || 148);
        if (bRect && bRect.bottom + menuH + 12 > vh && bRect.top - menuH - 12 >= 0) {
          menuEl.style.top = 'auto';
          menuEl.style.bottom = 'calc(100% + 5px)';
        }
      }

      function resetArmedClearConfirmations() {
        if (confirmClearHistoryTimer) clearTimeout(confirmClearHistoryTimer);
        confirmClearHistoryTimer = null;
        confirmClearHistoryArmed = false;
        if (confirmClearNotifsTimer) clearTimeout(confirmClearNotifsTimer);
        confirmClearNotifsTimer = null;
        confirmClearNotifsArmed = false;
        if (confirmClearAsksTimer) clearTimeout(confirmClearAsksTimer);
        confirmClearAsksTimer = null;
        confirmClearAsksArmed = false;
      }

      function closeAuxMoreMenu() {
        if (auxMoreMenu) auxMoreMenu.hidden = true;
        if (auxMoreBtn) auxMoreBtn.setAttribute('aria-expanded', 'false');
      }

      function closeRowMoreMenu() {
        openRowMenuConvId = '';
        if (activeRowMenuEl) activeRowMenuEl.hidden = true;
        if (activeRowMenuBtn) activeRowMenuBtn.setAttribute('aria-expanded', 'false');
        if (activeRowMenuRowEl) activeRowMenuRowEl.setAttribute('data-menu-open', 'false');
        activeRowMenuEl = null;
        activeRowMenuBtn = null;
        activeRowMenuRowEl = null;
      }

      function closeAllOverflowMenus() {
        closeAuxMoreMenu();
        closeRowMoreMenu();
      }

      const getAuthHelpText = () => tr(AUTH_WHITELIST_HELP_ZH, AUTH_WHITELIST_HELP_EN);

      bindHelpButton(authBadgeHelpBtn, getAuthHelpText);
      bindHelpButton(sessionsHelpBtn, getAuthHelpText);

      if (auxMoreBtn && auxMoreMenu) {
        auxMoreBtn.addEventListener('click', e => {
          e.stopPropagation();
          closeHelpPopover();
          closeRowMoreMenu();
          const willOpen = Boolean(auxMoreMenu.hidden);
          auxMoreMenu.hidden = !willOpen;
          auxMoreBtn.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
          if (willOpen) {
            positionOverflowMenu(auxMoreBtn, auxMoreMenu);
          }
        });
      }

      if (boundConvUuid) {
        boundConvUuid.addEventListener('click', async e => {
          e.stopPropagation();
          if (!currentAuxHostUuid) return;
          const ok = await copyText(currentAuxHostUuid);
          showToast(ok ? tr('已复制完整会话 UUID', 'Copied full session UUID') : currentAuxHostUuid);
        });
      }

      if (clearSessionFilterBtn) {
        clearSessionFilterBtn.addEventListener('click', () => {
          if (selectedConvFilter) resetArmedClearConfirmations();
          selectedConvFilter = '';
          closeRowMoreMenu();
          void pollStatus({ force: true });
        });
      }

      if (typeof document.addEventListener === 'function') {
        document.addEventListener('click', e => {
          const hasClosest = Boolean(e && e.target && typeof e.target.closest === 'function');
          if (helpPopover && !helpPopover.hidden) {
            if (!hasClosest || (!e.target.closest('.ptmod-codex-bridge-help-btn') && !e.target.closest('#help-popover'))) {
              closeHelpPopover();
            }
          }
          if ((auxMoreMenu && !auxMoreMenu.hidden) || openRowMenuConvId) {
            if (!hasClosest || !e.target.closest('.ptmod-codex-bridge-menu-wrap')) {
              closeAllOverflowMenus();
            }
          }
        });
        document.addEventListener('keydown', e => {
          if (e && e.key === 'Escape') {
            if (helpPopover && !helpPopover.hidden) closeHelpPopover();
            if ((auxMoreMenu && !auxMoreMenu.hidden) || openRowMenuConvId) closeAllOverflowMenus();
          }
        });
      }
      if (typeof window.addEventListener === 'function') {
        window.addEventListener('resize', () => {
          if (activeHelpAnchor && helpPopover && !helpPopover.hidden) {
            positionHelpPopover(activeHelpAnchor);
          }
          if (auxMoreBtn && auxMoreMenu && !auxMoreMenu.hidden) {
            positionOverflowMenu(auxMoreBtn, auxMoreMenu);
          }
          if (activeRowMenuBtn && activeRowMenuEl && !activeRowMenuEl.hidden) {
            positionOverflowMenu(activeRowMenuBtn, activeRowMenuEl);
          }
        });
      }

      function pickCodexPairingPrompt(obj) {
        if (!obj) return '';
        return isEn() ? (obj.pairing_prompt_en || obj.pairing_prompt || '') : (obj.pairing_prompt || '');
      }

      function pickClaudePairingPrompt(obj) {
        if (!obj) return '';
        return isEn()
          ? (obj.claude_pairing_prompt_en || obj.claude_pairing_prompt || '')
          : (obj.claude_pairing_prompt || '');
      }

      function localizeUpdateError(rawErr) {
        const msg = String(rawErr || '');
        if (!isEn() || !msg) return msg;
        if (msg.includes('当前仍有排队或执行中的桥接任务') || msg.includes('会话已进入忙碌状态')) {
          return 'Bridge tasks are still active or queued; please retry when idle.';
        }
        if (msg.includes('更新正在安装中')) {
          return 'An update is already installing; please wait.';
        }
        if (msg.includes('当前已是最新版本')) {
          return 'Already on the latest version.';
        }
        if (msg.includes('SHA-256')) {
          return 'Update bundle SHA-256 verification failed; installation refused.';
        }
        if (msg.includes('跨主版本更新')) {
          return 'Major-version upgrade requires manual confirmation.';
        }
        if (msg.includes('未附带可校验的自动更新包')) {
          return 'No verifiable auto-update bundle attached; download from GitHub Releases.';
        }
        return msg;
      }

      function showPairingSnippet(text, targetKind = 'codex', sourceObj = null) {
        lastCopiedPairingText = text || '';
        lastCopiedPairingTarget = targetKind || 'codex';
        if (sourceObj !== undefined) {
          lastCopiedPairingSourceObj = lastCopiedPairingText ? sourceObj : null;
        }
        if (!pairingPanel || !pairingBox) return;
        updatePairingPanelCopy();
        if (!lastCopiedPairingText) {
          pairingPanel.hidden = true;
          pairingBox.textContent = '';
          return;
        }
        pairingBox.textContent = lastCopiedPairingText;
        pairingPanel.hidden = false;
      }

      async function copyText(text) {
        if (!text) return false;
        try {
          if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            await navigator.clipboard.writeText(text);
            return true;
          }
        } catch {}
        try {
          const area = document.createElement('textarea');
          area.value = text;
          area.setAttribute('readonly', 'readonly');
          area.style.position = 'fixed';
          area.style.opacity = '0';
          document.body.appendChild(area);
          area.select();
          const ok = document.execCommand('copy');
          document.body.removeChild(area);
          return Boolean(ok);
        } catch {
          return false;
        }
      }

      async function apiRequest(path, { method = 'GET', body } = {}) {
        if (window.sidecar && typeof window.sidecar.fetch === 'function') {
          const opts = { method };
          if (body !== undefined) opts.body = JSON.stringify(body);
          const res = await window.sidecar.fetch(path, opts);
          const payload = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(payload.error || ('HTTP ' + res.status));
          return payload;
        }
        const sep = path.includes('?') ? '&' : '?';
        const fullUrl = fallbackToken ? (path + sep + 'token=' + encodeURIComponent(fallbackToken)) : path;
        const headers = {};
        if (fallbackToken) headers['X-Sidecar-Token'] = fallbackToken;
        if (body !== undefined) headers['Content-Type'] = 'application/json';
        const res = await fetch(fullUrl, {
          method,
          headers,
          ...(body !== undefined ? { body: JSON.stringify(body) } : {})
        });
        const payload = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(payload.error || ('HTTP ' + res.status));
        return payload;
      }

      function formatStatusLabel(task) {
        switch (task.status) {
          case 'queued':
            if (task.queue_blocked_by_task_id) {
              return task.queue_position
                ? tr('排队暂挂 #' + task.queue_position, 'Paused #' + task.queue_position)
                : tr('排队暂挂', 'Queue Paused');
            }
            return task.queue_position
              ? tr('排队 #' + task.queue_position, 'Queued #' + task.queue_position)
              : tr('排队中', 'Queued');
          case 'sending':
            return tr('投递中', 'Sending');
          case 'sent':
            return tr('执行中', 'Running');
          case 'done':
            return tr('已完成', 'Done');
          case 'cancelled':
            return tr('已取消', 'Cancelled');
          case 'result_timeout':
            return tr('等待超时(队列已挂起)', 'Timed Out (Queue Paused)');
          case 'delivery_unknown':
            return tr('投递未知(队列已挂起)', 'Delivery Unknown (Paused)');
          case 'send_failed':
            return tr('投递失败', 'Delivery Failed');
          default:
            return task.status;
        }
      }

      function formatAskStatusLabel(ask) {
        switch (ask.status) {
          case 'running': return tr('执行中', 'Running');
          case 'done': return tr('已完成', 'Done');
          case 'timed_out': return tr('执行超时', 'Timed Out');
          case 'failed': return tr('执行失败', 'Failed');
          default: return ask.status || tr('未知', 'Unknown');
        }
      }

      function formatRelativeTime(epochSec) {
        if (!epochSec) return '';
        const diff = Math.max(0, Math.round(Date.now() / 1000 - Number(epochSec)));
        if (diff < 5) return tr('刚刚', 'just now');
        if (diff < 60) return diff + tr('s 前', 's ago');
        if (diff < 3600) return Math.floor(diff / 60) + tr('m 前', 'm ago');
        return Math.floor(diff / 3600) + tr('h 前', 'h ago');
      }

      function rerenderAllVisibleLists() {
        if (lastStatusPayload) {
          if (isSidebar) applySidebarStatus(lastStatusPayload);
          else applyAuxStatus(lastStatusPayload);
        }
      }

      const MAX_WEB_UI_ATTACHMENT_BYTES = 8 * 1024 * 1024;
      async function fetchAttachmentContent(attId, expectedByteSize = 0) {
        if (!attId) return null;
        const desiredMax = Math.min(
          MAX_WEB_UI_ATTACHMENT_BYTES,
          Math.max(512 * 1024, (Number(expectedByteSize) || 0) + 1024)
        );
        if (attachmentContentCache.has(attId)) {
          const existing = attachmentContentCache.get(attId);
          if (existing && (!existing.truncated || Number(existing.returned_bytes || 0) >= desiredMax)) {
            return existing;
          }
        }
        if (attachmentLoadingIds.has(attId)) return null;
        attachmentLoadingIds.add(attId);
        try {
          const payload = await apiRequest(
            '/api/attachment?id=' + encodeURIComponent(attId) + '&max_bytes=' + String(desiredMax)
          );
          attachmentErrorMap.delete(attId);
          attachmentContentCache.set(attId, payload);
          return payload;
        } catch (err) {
          const msg = err && err.message ? err.message : String(err);
          attachmentErrorMap.set(attId, msg);
          showToast(tr('读取附件失败：', 'Failed to load attachment: ') + msg);
          return null;
        } finally {
          attachmentLoadingIds.delete(attId);
          rerenderAllVisibleLists();
        }
      }

      function createAttachmentListBlock(attachments) {
        const list = Array.isArray(attachments) ? attachments : [];
        if (list.length === 0) return null;

        const container = document.createElement('div');
        container.className = 'ptmod-codex-bridge-detail-block';
        container.setAttribute('data-testid', 'attachment-list-block');

        const hdr = document.createElement('span');
        hdr.className = 'ptmod-codex-bridge-meta';
        hdr.textContent = tr('大文本/产物附件 (' + list.length + ')', 'Attachments (' + list.length + ')');
        container.appendChild(hdr);

        const stack = document.createElement('div');
        stack.className = 'ptmod-codex-bridge-att-list';

        for (const att of list) {
          const attId = att.id || att.attachment_id || '';
          const card = document.createElement('div');
          card.className = 'ptmod-codex-bridge-att-card';
          card.setAttribute('data-testid', 'attachment-card');
          card.setAttribute('data-attachment-id', attId);

          const top = document.createElement('div');
          top.className = 'ptmod-codex-bridge-row';

          const metaLeft = document.createElement('div');
          metaLeft.className = 'ptmod-codex-bridge-actions';

          const titleSpan = document.createElement('span');
          titleSpan.className = 'ptmod-codex-bridge-setting-title';
          titleSpan.style.fontSize = '12px';
          titleSpan.textContent = att.title || attId;
          metaLeft.appendChild(titleSpan);

          const extPill = document.createElement('span');
          extPill.className = 'ptmod-codex-bridge-pill';
          extPill.dataset.tone = 'info';
          extPill.textContent = '.' + (att.ext || 'txt');
          metaLeft.appendChild(extPill);

          const sizeSpan = document.createElement('span');
          sizeSpan.className = 'ptmod-codex-bridge-meta';
          const lineCount = Number(att.line_count || 0);
          sizeSpan.textContent = formatBytesHuman(att.byte_size) + ' · ' + lineCount + tr(' 行', ' lines');
          metaLeft.appendChild(sizeSpan);

          if (att.sha256) {
            const shaBtn = document.createElement('button');
            shaBtn.type = 'button';
            shaBtn.className = 'ptmod-codex-bridge-btn secondary small';
            shaBtn.setAttribute('data-testid', 'attachment-sha-btn');
            shaBtn.title = tr('点击复制完整 SHA-256: ', 'Click to copy full SHA-256: ') + att.sha256;
            shaBtn.textContent = 'SHA-256: ' + String(att.sha256).slice(0, 10) + '…';
            shaBtn.addEventListener('click', async e => {
              e.stopPropagation();
              const ok = await copyText(att.sha256);
              showToast(ok ? tr('已复制完整 SHA-256 校验值', 'Copied full SHA-256 hash') : att.sha256);
            });
            metaLeft.appendChild(shaBtn);
          }

          top.appendChild(metaLeft);

          const btnGroup = document.createElement('div');
          btnGroup.className = 'ptmod-codex-bridge-actions';

          const isAttExpanded = expandedAttachmentIds.has(attId);
          const expandAttBtn = document.createElement('button');
          expandAttBtn.type = 'button';
          expandAttBtn.className = 'ptmod-codex-bridge-btn secondary small';
          expandAttBtn.setAttribute('data-testid', 'attachment-expand-btn');
          expandAttBtn.textContent = isAttExpanded
            ? tr('收起全文', 'Collapse')
            : tr('加载全文', 'Load Full Content');
          expandAttBtn.addEventListener('click', async e => {
            e.stopPropagation();
            if (expandedAttachmentIds.has(attId)) {
              expandedAttachmentIds.delete(attId);
              rerenderAllVisibleLists();
              return;
            }
            expandedAttachmentIds.add(attId);
            rerenderAllVisibleLists();
            await fetchAttachmentContent(attId, att.byte_size);
          });
          btnGroup.appendChild(expandAttBtn);

          const copyFullBtn = document.createElement('button');
          copyFullBtn.type = 'button';
          copyFullBtn.className = 'ptmod-codex-bridge-btn secondary small';
          copyFullBtn.setAttribute('data-testid', 'attachment-copy-content-btn');
          copyFullBtn.textContent = tr('复制全文', 'Copy Full Content');
          copyFullBtn.addEventListener('click', async e => {
            e.stopPropagation();
            const loaded = await fetchAttachmentContent(attId, att.byte_size);
            if (loaded && typeof loaded.content === 'string') {
              const ok = await copyText(loaded.content);
              if (!ok) {
                showToast(tr('复制受限', 'Clipboard unavailable'));
              } else if (loaded.truncated) {
                showToast(tr(
                  '已复制前 ' + formatBytesHuman(loaded.returned_bytes) + '（超大附件可通过 read_attachment 读取余下内容）',
                  'Copied first ' + formatBytesHuman(loaded.returned_bytes) + ' (use read_attachment for remaining slices)'
                ));
              } else {
                showToast(tr('已复制附件全文', 'Copied full attachment content'));
              }
            }
          });
          btnGroup.appendChild(copyFullBtn);

          if (att.file_path) {
            const copyPathBtn = document.createElement('button');
            copyPathBtn.type = 'button';
            copyPathBtn.className = 'ptmod-codex-bridge-btn secondary small';
            copyPathBtn.setAttribute('data-testid', 'attachment-copy-path-btn');
            copyPathBtn.textContent = tr('复制路径', 'Copy Path');
            copyPathBtn.addEventListener('click', async e => {
              e.stopPropagation();
              const ok = await copyText(att.file_path);
              showToast(ok ? tr('已复制附件路径', 'Copied attachment file path') : att.file_path);
            });
            btnGroup.appendChild(copyPathBtn);
          }

          top.appendChild(btnGroup);
          card.appendChild(top);

          if (isAttExpanded) {
            const cachedAtt = attachmentContentCache.get(attId);
            const attErr = attachmentErrorMap.get(attId);
            if (cachedAtt && typeof cachedAtt.content === 'string') {
              const pre = document.createElement('pre');
              pre.className = 'ptmod-codex-bridge-fulltext';
              pre.setAttribute('data-testid', 'attachment-content-pre');
              pre.textContent = cachedAtt.content;
              card.appendChild(pre);
              if (cachedAtt.truncated) {
                const truncNote = document.createElement('span');
                truncNote.className = 'ptmod-codex-bridge-meta';
                truncNote.textContent = tr(
                  '已展示前 ' + formatBytesHuman(cachedAtt.returned_bytes) + ' / 共 ' + formatBytesHuman(cachedAtt.byte_size) + '（可通过本地文件路径或 read_attachment 查看余下内容）',
                  'Showing first ' + formatBytesHuman(cachedAtt.returned_bytes) + ' of ' + formatBytesHuman(cachedAtt.byte_size) + ' (open file_path or use read_attachment for remaining slices)'
                );
                card.appendChild(truncNote);
              }
            } else if (attErr) {
              const errSpan = document.createElement('span');
              errSpan.className = 'ptmod-codex-bridge-meta';
              errSpan.textContent = tr('加载失败：', 'Load failed: ') + attErr;
              card.appendChild(errSpan);
            } else {
              const loadingSpan = document.createElement('span');
              loadingSpan.className = 'ptmod-codex-bridge-meta';
              loadingSpan.textContent = tr('正在校验 SHA-256 并加载附件全文…', 'Verifying SHA-256 and loading attachment…');
              card.appendChild(loadingSpan);
            }
          }

          stack.appendChild(card);
        }

        container.appendChild(stack);
        return container;
      }

      async function ensureTaskDetailLoaded(task, { userInitiated = false } = {}) {
        if (!task || !task.task_id) return;
        const cached = taskDetailCache.get(task.task_id);
        if (
          cached
          && cached.status === task.status
          && cached.updated_at === task.updated_at
          && cached.progress_updated_at === (task.progress_updated_at || null)
        ) {
          return;
        }
        if (!userInitiated) {
          const failedEntry = taskDetailFailed.get(task.task_id);
          if (failedEntry && failedEntry.updated_at === task.updated_at) {
            return;
          }
        }
        if (taskDetailLoading.has(task.task_id)) return;
        const myEpoch = detailEpoch;
        taskDetailLoading.add(task.task_id);
        try {
          const detail = await apiRequest('/api/tasks/detail?task_id=' + encodeURIComponent(task.task_id));
          if (myEpoch !== detailEpoch || !expandedTaskIds.has(task.task_id)) return;
          taskDetailFailed.delete(task.task_id);
          taskDetailCache.set(task.task_id, detail);
        } catch (err) {
          if (myEpoch !== detailEpoch || !expandedTaskIds.has(task.task_id)) return;
          const errMsg = err && err.message ? err.message : String(err);
          if (/Unknown task ID/i.test(errMsg)) {
            expandedTaskIds.delete(task.task_id);
            taskDetailCache.delete(task.task_id);
            taskDetailFailed.delete(task.task_id);
          } else {
            taskDetailFailed.set(task.task_id, {
              updated_at: task.updated_at,
              error: errMsg
            });
            showToast(tr('读取任务全文失败：', 'Failed to load task detail: ') + errMsg);
          }
        } finally {
          taskDetailLoading.delete(task.task_id);
          if (myEpoch === detailEpoch) {
            renderTasks(lastRenderedTasks);
          }
        }
      }

      async function toggleTaskExpand(task) {
        if (!task || !task.task_id) return;
        if (expandedTaskIds.has(task.task_id)) {
          expandedTaskIds.delete(task.task_id);
          taskDetailFailed.delete(task.task_id);
          renderTasks(lastRenderedTasks);
          return;
        }
        expandedTaskIds.add(task.task_id);
        taskDetailFailed.delete(task.task_id);
        const loadPromise = ensureTaskDetailLoaded(task, { userInitiated: true });
        renderTasks(lastRenderedTasks);
        await loadPromise;
      }

      function createDetailBlock(labelText, contentText, copySuccessMsg) {
        const block = document.createElement('div');
        block.className = 'ptmod-codex-bridge-detail-block';

        const hdr = document.createElement('div');
        hdr.className = 'ptmod-codex-bridge-row';

        const lbl = document.createElement('span');
        lbl.className = 'ptmod-codex-bridge-meta';
        lbl.textContent = labelText;
        hdr.appendChild(lbl);

        if (copySuccessMsg && contentText) {
          const cpBtn = document.createElement('button');
          cpBtn.type = 'button';
          cpBtn.className = 'ptmod-codex-bridge-btn secondary small';
          cpBtn.textContent = tr('一键复制', 'Copy');
          cpBtn.addEventListener('click', async e => {
            e.stopPropagation();
            const ok = await copyText(contentText);
            showToast(ok ? copySuccessMsg : tr('复制受限，请直接选中文本复制', 'Clipboard unavailable; select text manually'));
          });
          hdr.appendChild(cpBtn);
        }

        block.appendChild(hdr);

        const pre = document.createElement('pre');
        pre.className = 'ptmod-codex-bridge-fulltext';
        pre.textContent = contentText;
        block.appendChild(pre);

        return block;
      }

      function renderAuthorizedSessions(sessions, { isBackgroundPoll = false } = {}) {
        const list = Array.isArray(sessions) ? sessions : [];
        if (openRowMenuConvId && !list.some(s => s.conversation_id === openRowMenuConvId)) {
          openRowMenuConvId = '';
        }
        if (editingSessionLabelConvId && !list.some(s => s.conversation_id === editingSessionLabelConvId)) {
          editingSessionLabelConvId = '';
          editingSessionLabelDraft = '';
        }
        if (editingSessionCodexConvId && !list.some(s => s.conversation_id === editingSessionCodexConvId)) {
          editingSessionCodexConvId = '';
          editingSessionCodexDraft = '';
        }
        authorizedCountText.textContent = isEn() ? (list.length + ' session(s)') : (list.length + ' 个会话');
        if (clearSessionFilterBtn) {
          clearSessionFilterBtn.hidden = !selectedConvFilter;
          clearSessionFilterBtn.textContent = tr('显示全部会话 ×', 'Show All ×');
        }
        clearAllBindingsBtn.hidden = list.length === 0;
        if (!confirmClearAllArmed && clearAllBindingsBtn) {
          clearAllBindingsBtn.textContent = tr('全部解绑', 'Unbind All');
        }

        // Preserve live <input> focus/IME composition & open '⋯' menu click targets during 2s background polls
        if (
          isBackgroundPoll
          && (openRowMenuConvId || editingSessionLabelConvId || editingSessionCodexConvId)
          && authorizedConvList.children.length > 0
        ) {
          return;
        }

        authorizedConvList.replaceChildren();
        activeRowMenuBtn = null;
        activeRowMenuEl = null;
        activeRowMenuRowEl = null;

        if (list.length === 0) {
          const empty = document.createElement('div');
          empty.className = 'ptmod-codex-bridge-empty';
          empty.textContent = tr(
            '当前尚无已配对会话。可在任意对话右上角「+ -> Codex Bridge」点击「复制指令 · Codex」一键开启一对一配对。',
            'No paired sessions yet. Open "+ -> Codex Bridge" in any Antigravity chat and click "Copy · Codex" or "Claude" to pair 1-to-1.'
          );
          authorizedConvList.appendChild(empty);
          return;
        }

        for (const item of list) {
          const isSelectedRow = selectedConvFilter === item.conversation_id;
          const row = document.createElement('div');
          row.className = 'ptmod-codex-bridge-session-item';
          row.setAttribute('data-conversation-id', item.conversation_id);
          row.setAttribute('data-selected', isSelectedRow ? 'true' : 'false');
          if (item.is_default) row.dataset.default = 'true';

          const mainCol = document.createElement('div');
          mainCol.className = 'ptmod-codex-bridge-session-main';

          // Line 1: Session Title + ★ Default (only on default) + optional note + live activity pill + #shortUuid badge
          const titleRow = document.createElement('div');
          titleRow.className = 'ptmod-codex-bridge-actions';

          const titleSpan = document.createElement('span');
          titleSpan.className = 'ptmod-codex-bridge-conv-title';
          titleSpan.textContent = item.display_title || item.title || tr('未命名对话', 'Untitled Conversation');
          titleRow.appendChild(titleSpan);

          if (item.is_default) {
            const defPill = document.createElement('span');
            defPill.className = 'ptmod-codex-bridge-pill';
            defPill.dataset.tone = 'success';
            defPill.setAttribute('data-testid', 'session-default-pill');
            defPill.textContent = tr('★ 默认', '★ Default');
            titleRow.appendChild(defPill);
          }

          if (item.label && item.label !== 'Migrated from prototype' && item.label !== item.display_title) {
            const labelPill = document.createElement('span');
            labelPill.className = 'ptmod-codex-bridge-pill';
            labelPill.dataset.tone = 'muted';
            labelPill.textContent = item.label;
            titleRow.appendChild(labelPill);
          }

          const activeCnt = Number(item.active_count || 0);
          const queuedCnt = Number(item.queued_count || 0);
          if (activeCnt > 0 || queuedCnt > 0) {
            const actPill = document.createElement('span');
            actPill.className = 'ptmod-codex-bridge-pill';
            actPill.dataset.tone = 'warning';
            actPill.setAttribute('data-testid', 'session-activity-pill');
            if (activeCnt > 0 && queuedCnt > 0) {
              actPill.textContent = tr(
                '⚡ ' + activeCnt + ' 执行 · ' + queuedCnt + ' 排队',
                '⚡ ' + activeCnt + ' run · ' + queuedCnt + ' queue'
              );
            } else if (activeCnt > 0) {
              actPill.textContent = tr('⚡ ' + activeCnt + ' 执行', '⚡ ' + activeCnt + ' run');
            } else {
              actPill.textContent = tr('⚡ ' + queuedCnt + ' 排队', '⚡ ' + queuedCnt + ' queue');
            }
            titleRow.appendChild(actPill);
          }

          const uuidBtn = document.createElement('button');
          uuidBtn.type = 'button';
          uuidBtn.className = 'ptmod-codex-bridge-uuid-badge';
          uuidBtn.setAttribute('data-testid', 'session-uuid-badge');
          uuidBtn.title = item.conversation_id;
          uuidBtn.textContent = '#' + shortUuid(item.conversation_id);
          uuidBtn.addEventListener('click', async e => {
            e.stopPropagation();
            const ok = await copyText(item.conversation_id);
            showToast(ok ? tr('已复制完整会话 UUID', 'Copied full session UUID') : item.conversation_id);
          });
          titleRow.appendChild(uuidBtn);
          mainCol.appendChild(titleRow);

          // Line 2: 📁 <workspace> + paired client pill
          const subRow = document.createElement('div');
          subRow.className = 'ptmod-codex-bridge-session-sub';

          if (item.workspace_name) {
            const wsSpan = document.createElement('span');
            wsSpan.title = item.workspace_path || item.workspace_name;
            wsSpan.textContent = '📁 ' + item.workspace_name;
            subRow.appendChild(wsSpan);
          }

          const peerPill = document.createElement('span');
          peerPill.className = 'ptmod-codex-bridge-pill';
          if (item.codex_thread_id) {
            peerPill.dataset.tone = 'info';
            const codexDisp = item.codex_thread_title || shortUuid(item.codex_thread_id);
            peerPill.title = tr('已绑定接收 notify_codex 的 Codex 会话: ', 'Paired Codex thread for notify_codex: ') + item.codex_thread_id;
            peerPill.textContent = '⇄ Codex: ' + codexDisp;
          } else if (item.client_kind === 'claude-code') {
            peerPill.dataset.tone = 'info';
            peerPill.setAttribute('data-client-kind', 'claude-code');
            peerPill.textContent = '⇄ Claude Code';
          } else if (item.codex_bound_at) {
            peerPill.dataset.tone = 'muted';
            peerPill.textContent = tr('⇄ Codex: 仅信箱轮询', '⇄ Codex: Poll Only');
          } else {
            peerPill.dataset.tone = 'muted';
            peerPill.textContent = tr('⇄ 待配对客户端', '⇄ Ready to pair');
          }
          subRow.appendChild(peerPill);
          mainCol.appendChild(subRow);

          if (editingSessionLabelConvId === item.conversation_id) {
            const editRow = document.createElement('div');
            editRow.className = 'ptmod-codex-bridge-actions';
            editRow.addEventListener('click', e => e.stopPropagation());
            const inputEl = document.createElement('input');
            inputEl.type = 'text';
            inputEl.className = 'ptmod-codex-bridge-input';
            inputEl.maxLength = 80;
            inputEl.placeholder = tr('输入备注（留空清除）', 'Enter note (leave blank to clear)');
            inputEl.value = editingSessionLabelDraft;
            inputEl.addEventListener('input', () => {
              editingSessionLabelDraft = inputEl.value;
            });
            editRow.appendChild(inputEl);

            const saveBtn = document.createElement('button');
            saveBtn.type = 'button';
            saveBtn.className = 'ptmod-codex-bridge-btn small';
            saveBtn.textContent = tr('保存', 'Save');
            saveBtn.addEventListener('click', async e => {
              e.stopPropagation();
              saveBtn.disabled = true;
              try {
                const res = await apiRequest('/api/authorize-conversation', {
                  method: 'POST',
                  body: {
                    conversation_id: item.conversation_id,
                    label: inputEl.value.trim(),
                    make_default: false
                  }
                });
                editingSessionLabelConvId = '';
                editingSessionLabelDraft = '';
                if (lastCopiedPairingText && lastCopiedPairingText.includes(item.conversation_id)) {
                  const nextPrompt = lastCopiedPairingTarget === 'claude-code'
                    ? pickClaudePairingPrompt(res)
                    : pickCodexPairingPrompt(res);
                  if (nextPrompt) showPairingSnippet(nextPrompt, lastCopiedPairingTarget, res);
                }
                showToast(tr('已更新会话备注', 'Updated session note'));
                await pollStatus({ force: true });
              } catch (err) {
                saveBtn.disabled = false;
                showToast(tr('保存备注失败：', 'Failed to save note: ') + err.message);
              }
            });
            editRow.appendChild(saveBtn);

            const cancelEditBtn = document.createElement('button');
            cancelEditBtn.type = 'button';
            cancelEditBtn.className = 'ptmod-codex-bridge-btn secondary small';
            cancelEditBtn.textContent = tr('取消', 'Cancel');
            cancelEditBtn.addEventListener('click', e => {
              e.stopPropagation();
              editingSessionLabelConvId = '';
              editingSessionLabelDraft = '';
              void pollStatus({ force: true });
            });
            editRow.appendChild(cancelEditBtn);
            mainCol.appendChild(editRow);
          }

          if (editingSessionCodexConvId === item.conversation_id) {
            const codexEditRow = document.createElement('div');
            codexEditRow.className = 'ptmod-codex-bridge-actions';
            codexEditRow.addEventListener('click', e => e.stopPropagation());
            const cInput = document.createElement('input');
            cInput.type = 'text';
            cInput.className = 'ptmod-codex-bridge-input';
            cInput.maxLength = 120;
            cInput.placeholder = tr('Codex 会话 UUID（留空切为仅信箱轮询）', 'Codex thread UUID (leave blank for poll-only)');
            cInput.value = editingSessionCodexDraft;
            cInput.addEventListener('input', () => {
              editingSessionCodexDraft = cInput.value;
            });
            codexEditRow.appendChild(cInput);

            const saveCodexBtn = document.createElement('button');
            saveCodexBtn.type = 'button';
            saveCodexBtn.className = 'ptmod-codex-bridge-btn small';
            saveCodexBtn.textContent = tr('保存配对', 'Save Pairing');
            saveCodexBtn.addEventListener('click', async e => {
              e.stopPropagation();
              saveCodexBtn.disabled = true;
              try {
                const trimmedId = cInput.value.trim();
                const res = await apiRequest('/api/bind-codex-chat', {
                  method: 'POST',
                  body: {
                    conversation_id: item.conversation_id,
                    codex_thread_id: trimmedId || null,
                    delivery_mode: trimmedId ? 'auto' : 'poll_only'
                  }
                });
                editingSessionCodexConvId = '';
                editingSessionCodexDraft = '';
                if (lastCopiedPairingText && lastCopiedPairingText.includes(item.conversation_id)) {
                  const nextPrompt = pickCodexPairingPrompt(res);
                  if (nextPrompt) showPairingSnippet(nextPrompt, 'codex', res);
                }
                showToast(trimmedId ? tr('已绑定 Codex 会话 ID', 'Bound Codex thread ID') : tr('已切换为仅信箱保存/轮询模式', 'Switched to poll-only mode'));
                await pollStatus({ force: true });
              } catch (err) {
                saveCodexBtn.disabled = false;
                showToast(tr('保存 Codex 配对失败：', 'Failed to bind Codex ID: ') + err.message);
              }
            });
            codexEditRow.appendChild(saveCodexBtn);

            const cancelCodexBtn = document.createElement('button');
            cancelCodexBtn.type = 'button';
            cancelCodexBtn.className = 'ptmod-codex-bridge-btn secondary small';
            cancelCodexBtn.textContent = tr('取消', 'Cancel');
            cancelCodexBtn.addEventListener('click', e => {
              e.stopPropagation();
              editingSessionCodexConvId = '';
              editingSessionCodexDraft = '';
              void pollStatus({ force: true });
            });
            codexEditRow.appendChild(cancelCodexBtn);
            mainCol.appendChild(codexEditRow);
          }

          row.appendChild(mainCol);

          // Exactly 3 row controls: [打开 / Open] + [复制指令 / Copy Prompt] + [⋯]
          const actionsCol = document.createElement('div');
          actionsCol.className = 'ptmod-codex-bridge-actions';
          actionsCol.addEventListener('click', e => e.stopPropagation());

          const jumpBtn = document.createElement('button');
          jumpBtn.type = 'button';
          jumpBtn.className = 'ptmod-codex-bridge-btn secondary small';
          jumpBtn.setAttribute('data-testid', 'session-open-btn');
          jumpBtn.textContent = tr('打开', 'Open');
          jumpBtn.addEventListener('click', async e => {
            e.stopPropagation();
            if (canJumpConversation()) {
              window.sidecar.ui.toggleConversation(item.conversation_id);
            } else {
              const ok = await copyText(item.conversation_id);
              showToast(ok ? tr('已复制完整会话 UUID', 'Copied full session UUID') : item.conversation_id);
            }
          });
          actionsCol.appendChild(jumpBtn);

          const pairBtn = document.createElement('button');
          pairBtn.type = 'button';
          pairBtn.className = 'ptmod-codex-bridge-btn small';
          pairBtn.setAttribute('data-testid', 'session-copy-codex-btn');
          pairBtn.textContent = tr('复制指令', 'Copy Prompt');
          pairBtn.title = tr(
            '复制带会话标题、工作区与 UUID 的指令，发给目标 Codex 窗口即可一对一直连',
            'Copy 1-to-1 pairing prompt for OpenAI Codex'
          );
          pairBtn.addEventListener('click', async e => {
            e.stopPropagation();
            const pStr = pickCodexPairingPrompt(item);
            if (!pStr) return;
            showPairingSnippet(pStr, 'codex', item);
            const ok = await copyText(pStr);
            const sName = item.display_title || item.title || shortUuid(item.conversation_id);
            showToast(
              ok
                ? tr('已复制「' + sName + '」指令！去目标 Codex 聊天粘贴发送即可一对一连通', 'Copied prompt for "' + sName + '"! Paste in Codex to pair 1-to-1')
                : tr('已在上方展开配对指令，请手动复制', 'Pairing prompt shown above; copy manually')
            );
          });
          actionsCol.appendChild(pairBtn);

          const menuWrap = document.createElement('div');
          menuWrap.className = 'ptmod-codex-bridge-menu-wrap';

          const moreBtn = document.createElement('button');
          moreBtn.type = 'button';
          moreBtn.className = 'ptmod-codex-bridge-more-btn';
          moreBtn.setAttribute('data-testid', 'session-more-btn');
          moreBtn.setAttribute('aria-haspopup', 'menu');
          const isMenuOpen = openRowMenuConvId === item.conversation_id;
          row.setAttribute('data-menu-open', isMenuOpen ? 'true' : 'false');
          moreBtn.setAttribute('aria-expanded', isMenuOpen ? 'true' : 'false');
          moreBtn.setAttribute('aria-label', tr('更多操作', 'More actions'));
          moreBtn.textContent = '⋯';

          const rowMenu = document.createElement('div');
          rowMenu.className = 'ptmod-codex-bridge-overflow-menu';
          rowMenu.setAttribute('data-testid', 'session-more-menu');
          rowMenu.setAttribute('role', 'menu');
          rowMenu.hidden = !isMenuOpen;
          if (isMenuOpen) {
            activeRowMenuBtn = moreBtn;
            activeRowMenuEl = rowMenu;
            activeRowMenuRowEl = row;
          }

          moreBtn.addEventListener('click', e => {
            e.stopPropagation();
            closeHelpPopover();
            closeAuxMoreMenu();
            if (openRowMenuConvId === item.conversation_id) {
              closeRowMoreMenu();
              return;
            }
            closeRowMoreMenu();
            openRowMenuConvId = item.conversation_id;
            activeRowMenuBtn = moreBtn;
            activeRowMenuEl = rowMenu;
            activeRowMenuRowEl = row;
            row.setAttribute('data-menu-open', 'true');
            rowMenu.hidden = false;
            moreBtn.setAttribute('aria-expanded', 'true');
            positionOverflowMenu(moreBtn, rowMenu);
          });
          menuWrap.appendChild(moreBtn);

          const claudePairBtn = document.createElement('button');
          claudePairBtn.type = 'button';
          claudePairBtn.className = 'ptmod-codex-bridge-menu-item';
          claudePairBtn.setAttribute('role', 'menuitem');
          claudePairBtn.setAttribute('data-testid', 'sidebar-copy-claude-btn');
          claudePairBtn.textContent = tr('复制 Claude Code 指令', 'Copy for Claude Code');
          claudePairBtn.addEventListener('click', async e => {
            e.stopPropagation();
            closeRowMoreMenu();
            claudePairBtn.disabled = true;
            try {
              const res = await apiRequest('/api/authorize-conversation', {
                method: 'POST',
                body: {
                  conversation_id: item.conversation_id,
                  client: 'claude-code',
                  make_default: false
                }
              });
              const cStr = pickClaudePairingPrompt(res) || pickClaudePairingPrompt(item);
              if (!cStr) return;
              showPairingSnippet(cStr, 'claude-code', res);
              const ok = await copyText(cStr);
              const sName = res.display_title || item.display_title || item.title || shortUuid(item.conversation_id);
              showToast(
                ok
                  ? tr('已复制「' + sName + '」Claude Code 配对指令！', 'Copied Claude Code prompt for "' + sName + '"!')
                  : tr('已在上方展开配对指令，请手动复制', 'Pairing prompt shown above; copy manually')
              );
              await pollStatus({ force: true });
            } catch (err) {
              showToast(tr('生成 Claude Code 指令失败：', 'Failed to generate Claude Code prompt: ') + err.message);
            } finally {
              claudePairBtn.disabled = false;
            }
          });
          rowMenu.appendChild(claudePairBtn);

          const noteBtn = document.createElement('button');
          noteBtn.type = 'button';
          noteBtn.className = 'ptmod-codex-bridge-menu-item';
          noteBtn.setAttribute('role', 'menuitem');
          noteBtn.setAttribute('data-testid', 'session-edit-note-btn');
          noteBtn.textContent = tr('修改备注', 'Edit Note');
          noteBtn.addEventListener('click', e => {
            e.stopPropagation();
            closeRowMoreMenu();
            editingSessionCodexConvId = '';
            editingSessionCodexDraft = '';
            if (editingSessionLabelConvId === item.conversation_id) {
              editingSessionLabelConvId = '';
              editingSessionLabelDraft = '';
            } else {
              editingSessionLabelConvId = item.conversation_id;
              editingSessionLabelDraft = (item.label && item.label !== 'Migrated from prototype') ? item.label : '';
            }
            renderAuthorizedSessions(sessions);
          });
          rowMenu.appendChild(noteBtn);

          const codexPairIdBtn = document.createElement('button');
          codexPairIdBtn.type = 'button';
          codexPairIdBtn.className = 'ptmod-codex-bridge-menu-item';
          codexPairIdBtn.setAttribute('role', 'menuitem');
          codexPairIdBtn.setAttribute('data-testid', 'session-pair-id-btn');
          codexPairIdBtn.textContent = tr('手动配对 ID', 'Pair Chat ID');
          codexPairIdBtn.addEventListener('click', e => {
            e.stopPropagation();
            closeRowMoreMenu();
            editingSessionLabelConvId = '';
            editingSessionLabelDraft = '';
            if (editingSessionCodexConvId === item.conversation_id) {
              editingSessionCodexConvId = '';
              editingSessionCodexDraft = '';
            } else {
              editingSessionCodexConvId = item.conversation_id;
              editingSessionCodexDraft = item.codex_thread_id || '';
            }
            renderAuthorizedSessions(sessions);
          });
          rowMenu.appendChild(codexPairIdBtn);

          if (!item.is_default) {
            const makeDefaultBtn = document.createElement('button');
            makeDefaultBtn.type = 'button';
            makeDefaultBtn.className = 'ptmod-codex-bridge-menu-item';
            makeDefaultBtn.setAttribute('role', 'menuitem');
            makeDefaultBtn.setAttribute('data-testid', 'session-set-default-btn');
            makeDefaultBtn.textContent = tr('设为默认', 'Set as Default');
            makeDefaultBtn.addEventListener('click', async e => {
              e.stopPropagation();
              closeRowMoreMenu();
              makeDefaultBtn.disabled = true;
              try {
                await apiRequest('/api/bind-conversation', {
                  method: 'POST',
                  body: { conversation_id: item.conversation_id }
                });
                showToast(tr('已设为默认兜底会话：', 'Set as default fallback: ') + (item.display_title || item.title || shortUuid(item.conversation_id)));
                await pollStatus({ force: true });
              } catch (err) {
                makeDefaultBtn.disabled = false;
                showToast(tr('切换默认会话失败：', 'Failed to set default: ') + err.message);
              }
            });
            rowMenu.appendChild(makeDefaultBtn);
          }

          const removeBtn = document.createElement('button');
          removeBtn.type = 'button';
          removeBtn.className = 'ptmod-codex-bridge-menu-item danger-item';
          removeBtn.setAttribute('role', 'menuitem');
          removeBtn.setAttribute('data-testid', 'session-revoke-btn');
          removeBtn.textContent = tr('移除授权', 'Revoke Authorization');
          removeBtn.addEventListener('click', async e => {
            e.stopPropagation();
            closeRowMoreMenu();
            removeBtn.disabled = true;
            try {
              await apiRequest('/api/unbind', {
                method: 'POST',
                body: { conversation_id: item.conversation_id }
              });
              if (editingSessionLabelConvId === item.conversation_id) {
                editingSessionLabelConvId = '';
                editingSessionLabelDraft = '';
              }
              if (editingSessionCodexConvId === item.conversation_id) {
                editingSessionCodexConvId = '';
                editingSessionCodexDraft = '';
              }
              if (selectedConvFilter === item.conversation_id) {
                resetArmedClearConfirmations();
                selectedConvFilter = '';
              }
              showToast(tr('已移除会话授权：', 'Revoked session: ') + (item.display_title || item.title || shortUuid(item.conversation_id)));
              await pollStatus({ force: true });
            } catch (err) {
              removeBtn.disabled = false;
              showToast(tr('移除授权失败：', 'Failed to revoke session: ') + err.message);
            }
          });
          rowMenu.appendChild(removeBtn);

          menuWrap.appendChild(rowMenu);
          actionsCol.appendChild(menuWrap);
          row.appendChild(actionsCol);

          row.addEventListener('click', e => {
            if (e && e.target && typeof e.target.closest === 'function') {
              if (
                e.target.closest('button')
                || e.target.closest('input')
                || e.target.closest('.ptmod-codex-bridge-menu-wrap')
              ) {
                return;
              }
            }
            closeRowMoreMenu();
            resetArmedClearConfirmations();
            selectedConvFilter = isSelectedRow ? '' : item.conversation_id;
            void pollStatus({ force: true });
          });

          authorizedConvList.appendChild(row);
        }
      }

      function renderTasks(tasks) {
        lastRenderedTasks = Array.isArray(tasks) ? tasks : [];
        taskList.replaceChildren();
        if (lastRenderedTasks.length === 0) {
          const empty = document.createElement('div');
          empty.className = 'ptmod-codex-bridge-empty';
          empty.textContent = tr('暂无匹配的任务记录', 'No matching tasks');
          taskList.appendChild(empty);
          return;
        }

        for (const task of lastRenderedTasks) {
          const isExpanded = expandedTaskIds.has(task.task_id);
          if (isExpanded) {
            const cached = taskDetailCache.get(task.task_id);
            if (!cached || cached.updated_at !== task.updated_at || cached.status !== task.status) {
              void ensureTaskDetailLoaded(task);
            }
          }

          const item = document.createElement('div');
          item.className = 'ptmod-codex-bridge-task';
          item.setAttribute('data-task-id', task.task_id);
          item.setAttribute('data-expanded', isExpanded ? 'true' : 'false');

          const topRow = document.createElement('div');
          topRow.className = 'ptmod-codex-bridge-row';

          const leftInfo = document.createElement('div');
          leftInfo.className = 'ptmod-codex-bridge-actions';

          const pill = document.createElement('span');
          pill.className = 'ptmod-codex-bridge-pill';
          pill.dataset.status = task.status;
          pill.textContent = formatStatusLabel(task);
          leftInfo.appendChild(pill);

          const idBtn = document.createElement('button');
          idBtn.type = 'button';
          idBtn.className = 'ptmod-codex-bridge-btn secondary small';
          idBtn.title = tr('点击复制完整 Task ID: ', 'Click to copy Task ID: ') + task.task_id;
          idBtn.textContent = shortUuid(task.task_id);
          idBtn.addEventListener('click', async e => {
            e.stopPropagation();
            const ok = await copyText(task.task_id);
            showToast(ok ? (tr('已复制 Task ID: ', 'Copied Task ID: ') + shortUuid(task.task_id)) : task.task_id);
          });
          leftInfo.appendChild(idBtn);

          if (isSidebar && task.conversation_id) {
            const convBtn = document.createElement('button');
            convBtn.type = 'button';
            convBtn.className = 'ptmod-codex-bridge-btn secondary small';
            const convParts = [];
            if (task.conversation_title) convParts.push(task.conversation_title);
            if (task.conversation_label && task.conversation_label !== task.conversation_title) {
              convParts.push(task.conversation_label);
            }
            if (task.conversation_workspace) convParts.push(task.conversation_workspace);
            convParts.push(shortUuid(task.conversation_id));
            const convLabel = convParts.join(' · ');
            const wsTooltip = task.conversation_workspace_path
              ? (tr(' | 工作区: ', ' | Workspace: ') + task.conversation_workspace_path)
              : '';
            convBtn.title = (canJumpConversation() ? tr('点击打开会话 ', 'Click to open chat ') : tr('会话 UUID: ', 'Conversation UUID: '))
              + task.conversation_id + wsTooltip;
            convBtn.textContent = convLabel;
            convBtn.addEventListener('click', async e => {
              e.stopPropagation();
              if (canJumpConversation()) {
                window.sidecar.ui.toggleConversation(task.conversation_id);
              } else {
                const ok = await copyText(task.conversation_id);
                showToast(ok ? (tr('已复制会话 ID: ', 'Copied conversation ID: ') + shortUuid(task.conversation_id)) : task.conversation_id);
              }
            });
            leftInfo.appendChild(convBtn);
          }

          const clientKind = task.client_kind === 'claude-code' ? 'claude-code' : 'codex';
          const dirPill = document.createElement('span');
          dirPill.className = 'ptmod-codex-bridge-pill';
          dirPill.dataset.tone = 'muted';
          dirPill.setAttribute('data-client-kind', clientKind);
          dirPill.textContent = clientKind === 'claude-code' ? 'Claude Code → Agy' : 'Codex → Agy';
          leftInfo.appendChild(dirPill);

          if (Array.isArray(task.attachments) && task.attachments.length > 0) {
            const attBadge = document.createElement('span');
            attBadge.className = 'ptmod-codex-bridge-pill';
            attBadge.dataset.tone = 'info';
            attBadge.textContent = tr('附件 ', 'Att ') + task.attachments.length;
            leftInfo.appendChild(attBadge);
          }

          const timeSpan = document.createElement('span');
          timeSpan.className = 'ptmod-codex-bridge-meta';
          timeSpan.textContent = formatRelativeTime(task.updated_at);
          leftInfo.appendChild(timeSpan);

          topRow.appendChild(leftInfo);

          const rightActions = document.createElement('div');
          rightActions.className = 'ptmod-codex-bridge-actions';

          const expandBtn = document.createElement('button');
          expandBtn.type = 'button';
          expandBtn.className = 'ptmod-codex-bridge-btn secondary small';
          expandBtn.setAttribute('data-testid', 'toggle-task-detail-btn');
          expandBtn.textContent = isExpanded ? tr('收起全文', 'Collapse') : tr('展开全文', 'Expand');
          expandBtn.addEventListener('click', async e => {
            e.stopPropagation();
            await toggleTaskExpand(task);
          });
          rightActions.appendChild(expandBtn);

          if (task.cancellable) {
            const cancelBtn = document.createElement('button');
            cancelBtn.type = 'button';
            cancelBtn.className = 'ptmod-codex-bridge-btn danger small';
            cancelBtn.textContent = tr('取消任务', 'Cancel');
            cancelBtn.addEventListener('click', async e => {
              e.stopPropagation();
              cancelBtn.disabled = true;
              try {
                await apiRequest('/api/tasks/cancel', {
                  method: 'POST',
                  body: {
                    task_id: task.task_id,
                    reason: isSidebar ? 'Cancelled from Sidebar Console' : 'Cancelled from Aux Pane UI'
                  }
                });
                showToast(tr('已取消任务 ', 'Cancelled task ') + shortUuid(task.task_id));
                await pollStatus({ force: true });
              } catch (err) {
                cancelBtn.disabled = false;
                showToast(tr('取消失败：', 'Cancel failed: ') + err.message);
              }
            });
            rightActions.appendChild(cancelBtn);
          }

          topRow.appendChild(rightActions);
          item.appendChild(topRow);

          // Child index 1 MUST remain promptP for deterministic task-card layout & tests
          const promptP = document.createElement('p');
          promptP.className = 'ptmod-codex-bridge-task-text';
          promptP.textContent = (task.title ? ('[' + task.title + '] ') : '') + (task.prompt_preview || '');
          item.appendChild(promptP);

          if (task.progress && task.status !== 'done') {
            const progP = document.createElement('p');
            progP.className = 'ptmod-codex-bridge-task-progress';
            const pctPrefix = task.progress_percent != null
              ? tr('进度 ' + task.progress_percent + '% · ', 'Progress ' + task.progress_percent + '% · ')
              : tr('实时进度 · ', 'Live progress · ');
            progP.textContent = pctPrefix + task.progress;
            item.appendChild(progP);
          }

          if (task.error) {
            const errP = document.createElement('p');
            errP.className = 'ptmod-codex-bridge-task-sub';
            errP.textContent = tr('状态说明：', 'Status detail: ') + task.error;
            item.appendChild(errP);
          } else if (task.queue_blocked_by_task_id) {
            const pauseP = document.createElement('p');
            pauseP.className = 'ptmod-codex-bridge-task-sub';
            pauseP.textContent = tr(
              '防插队保护：前序任务 ' + shortUuid(task.queue_blocked_by_task_id) + ' 超时未结单，本会话队列已暂停，待其补交回执或手动取消后继续派发。',
              'Queue guard: prior task ' + shortUuid(task.queue_blocked_by_task_id) + ' timed out without submit_result; queue paused until resolved or cancelled.'
            );
            item.appendChild(pauseP);
          } else if (task.result_preview) {
            const resP = document.createElement('p');
            resP.className = 'ptmod-codex-bridge-task-sub';
            resP.textContent = tr('回执摘要：', 'Result preview: ') + task.result_preview;
            item.appendChild(resP);
          }

          if (isExpanded) {
            const detailBox = document.createElement('div');
            detailBox.className = 'ptmod-codex-bridge-task-detail';
            detailBox.setAttribute('data-testid', 'task-detail-box');
            detailBox.addEventListener('click', e => {
              e.stopPropagation();
            });

            const detail = taskDetailCache.get(task.task_id);
            const failedDetail = taskDetailFailed.get(task.task_id);
            if (!detail) {
              if (failedDetail) {
                const errRow = document.createElement('div');
                errRow.className = 'ptmod-codex-bridge-row';
                const errSpan = document.createElement('span');
                errSpan.className = 'ptmod-codex-bridge-meta';
                errSpan.textContent = tr('加载全文失败：', 'Failed to load detail: ') + failedDetail.error;
                errRow.appendChild(errSpan);
                const retryBtn = document.createElement('button');
                retryBtn.type = 'button';
                retryBtn.className = 'ptmod-codex-bridge-btn secondary small';
                retryBtn.textContent = tr('重试加载', 'Retry');
                retryBtn.addEventListener('click', async e => {
                  e.stopPropagation();
                  taskDetailFailed.delete(task.task_id);
                  await ensureTaskDetailLoaded(task, { userInitiated: true });
                });
                errRow.appendChild(retryBtn);
                detailBox.appendChild(errRow);
              } else {
                const loadingSpan = document.createElement('span');
                loadingSpan.className = 'ptmod-codex-bridge-meta';
                loadingSpan.textContent = tr('正在加载完整派单指令与回执全文…', 'Loading full prompt & result…');
                detailBox.appendChild(loadingSpan);
              }
            } else {
              detailBox.appendChild(
                createDetailBlock(
                  tr('完整派单指令 (Prompt)', 'Full Task Prompt'),
                  detail.prompt || '',
                  tr('已复制完整派单指令', 'Copied full prompt')
                )
              );
              if (detail.progress) {
                const progLabel = detail.progress_percent != null
                  ? tr('阶段进度记录 (' + detail.progress_percent + '%)', 'Progress (' + detail.progress_percent + '%)')
                  : tr('阶段进度记录', 'Progress');
                detailBox.appendChild(
                  createDetailBlock(progLabel, detail.progress, tr('已复制阶段进度内容', 'Copied progress'))
                );
              }
              if (detail.result) {
                detailBox.appendChild(
                  createDetailBlock(
                    tr('完整回执结果 (Result)', 'Full Task Result'),
                    detail.result,
                    tr('已复制完整回执结果', 'Copied full result')
                  )
                );
              } else if (detail.error) {
                detailBox.appendChild(
                  createDetailBlock(tr('状态/超时说明', 'Error / Timeout Detail'), detail.error, tr('已复制状态说明', 'Copied error detail'))
                );
              } else {
                const noRes = document.createElement('span');
                noRes.className = 'ptmod-codex-bridge-meta';
                noRes.textContent = tr('尚无最终回执（任务仍在排队或执行中）', 'No final result yet (task is still queued or running)');
                detailBox.appendChild(noRes);
              }
              const attBlock = createAttachmentListBlock(detail.attachments || task.attachments);
              if (attBlock) {
                detailBox.appendChild(attBlock);
              }
            }
            item.appendChild(detailBox);
          }

          item.addEventListener('click', async e => {
            if (e && e.target && typeof e.target.closest === 'function') {
              if (e.target.closest('button') || e.target.closest('.ptmod-codex-bridge-task-detail')) {
                return;
              }
            }
            if (typeof window.getSelection === 'function') {
              const sel = window.getSelection();
              if (sel && String(sel).trim().length > 0) return;
            }
            await toggleTaskExpand(task);
          });

          taskList.appendChild(item);
        }
      }

      function buildDisplayTasks(data) {
        const recent = Array.isArray(data.recent_tasks) ? data.recent_tasks : [];
        if (activeFilter !== 'all' && activeFilter !== 'active') {
          return recent;
        }
        const activeList = Array.isArray(data.active_tasks)
          ? data.active_tasks
          : (data.active_task ? [data.active_task] : []);
        const blockingList = activeFilter === 'all' && Array.isArray(data.blocking_tasks)
          ? data.blocking_tasks
          : [];
        const queuedList = Array.isArray(data.queued_tasks) ? data.queued_tasks : [];
        const recentById = new Map(recent.map(t => [t.task_id, t]));
        const combined = [];
        const seen = new Set();

        for (const t of activeList) {
          if (!t || !t.task_id || seen.has(t.task_id)) continue;
          seen.add(t.task_id);
          const extra = recentById.get(t.task_id);
          combined.push({ ...(extra || {}), ...t, cancellable: true });
        }
        for (const t of blockingList) {
          if (!t || !t.task_id || seen.has(t.task_id)) continue;
          seen.add(t.task_id);
          const extra = recentById.get(t.task_id);
          combined.push({ ...(extra || {}), ...t, cancellable: true });
        }
        for (const t of queuedList) {
          if (!t || !t.task_id || seen.has(t.task_id)) continue;
          seen.add(t.task_id);
          const extra = recentById.get(t.task_id);
          combined.push({ ...(extra || {}), ...t, status: t.status || 'queued', cancellable: true });
        }
        for (const t of recent) {
          if (!t || !t.task_id || seen.has(t.task_id)) continue;
          if (activeFilter === 'active' && t.status !== 'queued' && t.status !== 'sending' && t.status !== 'sent') {
            continue;
          }
          seen.add(t.task_id);
          combined.push(t);
        }
        return combined;
      }

      function applyTaskSectionCountsAndList(data) {
        const qc = data.queue_counts || {};
        const qNum = Number(qc.queued || 0);
        const activeNum = Number(qc.sending || 0) + Number(qc.sent || 0);
        const doneNum = Number(qc.done || 0);
        const cancelledOnlyNum = Number(qc.cancelled || 0);
        const failedNum = Number(qc.error_states || 0);
        const allNum = qNum + activeNum + doneNum + cancelledOnlyNum + failedNum;
        const cleanableNum = qc.history_cleanable != null
          ? Number(qc.history_cleanable)
          : (doneNum + cancelledOnlyNum);
        lastCleanableHistoryCount = cleanableNum;

        lastFilterCounts = {
          all: allNum,
          active: qNum + activeNum,
          done: doneNum,
          cancelled: cancelledOnlyNum,
          failed: failedNum
        };
        updateFilterTabLabels();

        if (clearHistoryBtn) {
          if (isSidebar && cleanableNum > 0) {
            clearHistoryBtn.hidden = false;
            if (!confirmClearHistoryArmed) {
              clearHistoryBtn.textContent = tr(
                '清理历史已完成记录 (' + cleanableNum + ')',
                'Clear History (' + cleanableNum + ')'
              );
            }
          } else {
            clearHistoryBtn.hidden = true;
            confirmClearHistoryArmed = false;
          }
        }

        if (qNum > 0) {
          cancelQueuedBtn.hidden = false;
          cancelQueuedBtn.textContent = tr('清空排队 (' + qNum + ')', 'Clear Queue (' + qNum + ')');
        } else {
          cancelQueuedBtn.hidden = true;
        }

        renderTasks(buildDisplayTasks(data));
      }

      function formatNotifStatusLabel(notif) {
        switch (notif.status) {
          case 'saved': return tr('已保存', 'Saved');
          case 'delivered_to_chat': return tr('已送达聊天', 'Delivered to Chat');
          case 'processed_by_codex': return tr('Codex 已处理', 'Processed by Codex');
          default: return notif.status_label || notif.status || tr('未知', 'Unknown');
        }
      }

      async function ensureNotifDetailLoaded(notif, { userInitiated = false } = {}) {
        if (!notif || !notif.message_id) return;
        const cached = notifDetailCache.get(notif.message_id);
        if (cached && cached.status === notif.status && cached.updated_at === notif.updated_at) {
          return;
        }
        if (!userInitiated) {
          const failed = notifDetailFailed.get(notif.message_id);
          if (failed && failed.updated_at === notif.updated_at) return;
        }
        if (notifDetailLoading.has(notif.message_id)) return;
        const myEpoch = detailEpoch;
        notifDetailLoading.add(notif.message_id);
        try {
          const detail = await apiRequest('/api/notifications/detail?message_id=' + encodeURIComponent(notif.message_id));
          if (myEpoch !== detailEpoch || !expandedNotifIds.has(notif.message_id)) return;
          notifDetailFailed.delete(notif.message_id);
          notifDetailCache.set(notif.message_id, detail);
        } catch (err) {
          if (myEpoch !== detailEpoch || !expandedNotifIds.has(notif.message_id)) return;
          const errMsg = err && err.message ? err.message : String(err);
          if (/Unknown notification/i.test(errMsg)) {
            expandedNotifIds.delete(notif.message_id);
            notifDetailCache.delete(notif.message_id);
            notifDetailFailed.delete(notif.message_id);
          } else {
            notifDetailFailed.set(notif.message_id, { updated_at: notif.updated_at, error: errMsg });
          }
        } finally {
          notifDetailLoading.delete(notif.message_id);
          if (myEpoch === detailEpoch) {
            renderNotifications(lastRenderedNotifications);
          }
        }
      }

      async function toggleNotifExpand(notif) {
        if (!notif || !notif.message_id) return;
        if (expandedNotifIds.has(notif.message_id)) {
          expandedNotifIds.delete(notif.message_id);
          notifDetailFailed.delete(notif.message_id);
          renderNotifications(lastRenderedNotifications);
          return;
        }
        expandedNotifIds.add(notif.message_id);
        notifDetailFailed.delete(notif.message_id);
        const loadPromise = ensureNotifDetailLoaded(notif, { userInitiated: true });
        renderNotifications(lastRenderedNotifications);
        await loadPromise;
      }

      function renderNotifications(notifications) {
        if (!notificationList) return;
        lastRenderedNotifications = Array.isArray(notifications) ? notifications : [];
        notificationList.replaceChildren();
        if (lastRenderedNotifications.length === 0) {
          const empty = document.createElement('div');
          empty.className = 'ptmod-codex-bridge-empty';
          empty.textContent = tr(
            '暂无上行通知记录（Antigravity 可在无需 task_id 时直接调用 notify_codex 推送摘要与证据路径）',
            'No upstream notifications yet (Antigravity can call notify_codex anytime without an active task_id)'
          );
          notificationList.appendChild(empty);
          return;
        }

        for (const notif of lastRenderedNotifications) {
          const msgId = notif.message_id || notif.notification_id;
          const isExpanded = expandedNotifIds.has(msgId);
          if (isExpanded) {
            const cached = notifDetailCache.get(msgId);
            if (!cached || cached.updated_at !== notif.updated_at || cached.status !== notif.status) {
              void ensureNotifDetailLoaded(notif);
            }
          }

          const card = document.createElement('div');
          card.className = 'ptmod-codex-bridge-task';
          card.setAttribute('data-message-id', msgId);
          card.setAttribute('data-expanded', isExpanded ? 'true' : 'false');

          const topRow = document.createElement('div');
          topRow.className = 'ptmod-codex-bridge-row';

          const leftInfo = document.createElement('div');
          leftInfo.className = 'ptmod-codex-bridge-actions';

          const pill = document.createElement('span');
          pill.className = 'ptmod-codex-bridge-pill';
          pill.dataset.status = notif.status;
          pill.textContent = formatNotifStatusLabel(notif);
          leftInfo.appendChild(pill);

          const idBtn = document.createElement('button');
          idBtn.type = 'button';
          idBtn.className = 'ptmod-codex-bridge-btn secondary small';
          idBtn.title = tr('点击复制消息 ID: ', 'Click to copy Message ID: ') + msgId;
          idBtn.textContent = shortUuid(msgId);
          idBtn.addEventListener('click', async e => {
            e.stopPropagation();
            const ok = await copyText(msgId);
            showToast(ok ? (tr('已复制消息 ID: ', 'Copied Message ID: ') + shortUuid(msgId)) : msgId);
          });
          leftInfo.appendChild(idBtn);

          if (notif.codex_thread_id) {
            const cSpan = document.createElement('span');
            cSpan.className = 'ptmod-codex-bridge-pill';
            cSpan.dataset.tone = 'muted';
            cSpan.title = tr('目标 Codex 会话: ', 'Target Codex thread: ') + notif.codex_thread_id;
            cSpan.textContent = '→ Codex ' + (notif.codex_thread_title || shortUuid(notif.codex_thread_id));
            leftInfo.appendChild(cSpan);
          } else {
            const pollSpan = document.createElement('span');
            pollSpan.className = 'ptmod-codex-bridge-pill';
            pollSpan.dataset.tone = 'muted';
            pollSpan.textContent = tr('仅保存/轮询', 'Saved / Poll Only');
            leftInfo.appendChild(pollSpan);
          }

          if (Array.isArray(notif.attachments) && notif.attachments.length > 0) {
            const attBadge = document.createElement('span');
            attBadge.className = 'ptmod-codex-bridge-pill';
            attBadge.dataset.tone = 'info';
            attBadge.textContent = tr('附件 ', 'Att ') + notif.attachments.length;
            leftInfo.appendChild(attBadge);
          }

          const timeSpan = document.createElement('span');
          timeSpan.className = 'ptmod-codex-bridge-meta';
          timeSpan.textContent = formatRelativeTime(notif.updated_at);
          leftInfo.appendChild(timeSpan);

          topRow.appendChild(leftInfo);

          const rightActions = document.createElement('div');
          rightActions.className = 'ptmod-codex-bridge-actions';
          const expandBtn = document.createElement('button');
          expandBtn.type = 'button';
          expandBtn.className = 'ptmod-codex-bridge-btn secondary small';
          expandBtn.setAttribute('data-testid', 'toggle-notif-detail-btn');
          expandBtn.textContent = isExpanded ? tr('收起详情', 'Collapse') : tr('展开详情', 'Expand');
          expandBtn.addEventListener('click', async e => {
            e.stopPropagation();
            await toggleNotifExpand(notif);
          });
          rightActions.appendChild(expandBtn);
          topRow.appendChild(rightActions);
          card.appendChild(topRow);

          const summaryP = document.createElement('p');
          summaryP.className = 'ptmod-codex-bridge-task-text';
          summaryP.textContent = (notif.title ? ('[' + notif.title + '] ') : '') + (notif.summary_preview || notif.summary || '');
          card.appendChild(summaryP);

          if (notif.evidence_count > 0) {
            const evP = document.createElement('p');
            evP.className = 'ptmod-codex-bridge-task-progress';
            const firstEv = Array.isArray(notif.evidence_paths) && notif.evidence_paths[0] ? (' · ' + notif.evidence_paths[0]) : '';
            evP.textContent = tr('证据路径 (' + notif.evidence_count + ')', 'Evidence Paths (' + notif.evidence_count + ')') + firstEv;
            card.appendChild(evP);
          }

          const capNote = isEn()
            ? (notif.host_capability_note_en || notif.host_capability_note)
            : notif.host_capability_note;
          if (capNote) {
            const capP = document.createElement('p');
            capP.className = 'ptmod-codex-bridge-task-sub';
            capP.textContent = tr('投递说明：', 'Delivery note: ') + capNote;
            card.appendChild(capP);
          }

          if (isExpanded) {
            const detailBox = document.createElement('div');
            detailBox.className = 'ptmod-codex-bridge-task-detail';
            detailBox.setAttribute('data-testid', 'notif-detail-box');
            detailBox.addEventListener('click', e => e.stopPropagation());

            const detail = notifDetailCache.get(msgId);
            const failed = notifDetailFailed.get(msgId);
            if (!detail) {
              if (failed) {
                const errRow = document.createElement('div');
                errRow.className = 'ptmod-codex-bridge-row';
                const errSpan = document.createElement('span');
                errSpan.className = 'ptmod-codex-bridge-meta';
                errSpan.textContent = tr('加载通知详情失败：', 'Failed to load notification: ') + failed.error;
                errRow.appendChild(errSpan);
                const retryBtn = document.createElement('button');
                retryBtn.type = 'button';
                retryBtn.className = 'ptmod-codex-bridge-btn secondary small';
                retryBtn.setAttribute('data-testid', 'retry-notif-detail-btn');
                retryBtn.textContent = tr('重试加载', 'Retry');
                retryBtn.addEventListener('click', async e => {
                  e.stopPropagation();
                  notifDetailFailed.delete(msgId);
                  await ensureNotifDetailLoaded(notif, { userInitiated: true });
                });
                errRow.appendChild(retryBtn);
                detailBox.appendChild(errRow);
              } else {
                const span = document.createElement('span');
                span.className = 'ptmod-codex-bridge-meta';
                span.textContent = tr('正在加载完整通知内容与证据路径…', 'Loading notification details & evidence…');
                detailBox.appendChild(span);
              }
            } else {
              detailBox.appendChild(
                createDetailBlock(
                  tr('通知摘要 (Summary)', 'Summary'),
                  detail.summary || '',
                  tr('已复制通知摘要', 'Copied summary')
                )
              );
              if (detail.message) {
                detailBox.appendChild(
                  createDetailBlock(
                    tr('详细内容 (Message)', 'Message'),
                    detail.message,
                    tr('已复制通知正文', 'Copied message')
                  )
                );
              }
              if (Array.isArray(detail.evidence_paths) && detail.evidence_paths.length > 0) {
                detailBox.appendChild(
                  createDetailBlock(
                    tr('证据路径 (Evidence Paths)', 'Evidence Paths'),
                    detail.evidence_paths.join('\\n'),
                    tr('已复制全部证据路径', 'Copied evidence paths')
                  )
                );
              }
              const detailCapNote = isEn()
                ? (detail.host_capability_note_en || detail.host_capability_note)
                : detail.host_capability_note;
              if (detailCapNote) {
                detailBox.appendChild(
                  createDetailBlock(
                    tr('宿主唤醒/投递状态说明', 'Host Wakeup / Delivery Note'),
                    detailCapNote,
                    tr('已复制状态说明', 'Copied delivery note')
                  )
                );
              }
              if (detail.ack_note) {
                detailBox.appendChild(
                  createDetailBlock(
                    tr('Codex 处理回执备注', 'Codex Ack Note'),
                    detail.ack_note,
                    tr('已复制回执备注', 'Copied ack note')
                  )
                );
              }
              const attBlock = createAttachmentListBlock(detail.attachments || notif.attachments);
              if (attBlock) {
                detailBox.appendChild(attBlock);
              }
            }
            card.appendChild(detailBox);
          }

          card.addEventListener('click', async e => {
            if (e && e.target && typeof e.target.closest === 'function') {
              if (e.target.closest('button') || e.target.closest('.ptmod-codex-bridge-task-detail')) {
                return;
              }
            }
            await toggleNotifExpand(notif);
          });

          notificationList.appendChild(card);
        }
      }

      function applyNotificationSection(data) {
        if (!notificationSection) return;
        const nc = data.notification_counts || {};
        const savedNum = Number(nc.saved || 0);
        const deliveredNum = Number(nc.delivered_to_chat || 0);
        const processedNum = Number(nc.processed_by_codex || 0);
        lastProcessedNotifCount = processedNum;

        if (notifCountSaved) notifCountSaved.textContent = String(savedNum);
        if (notifCountDelivered) notifCountDelivered.textContent = String(deliveredNum);
        if (notifCountProcessed) notifCountProcessed.textContent = String(processedNum);

        if (clearNotificationsBtn) {
          if (isSidebar && processedNum > 0) {
            clearNotificationsBtn.hidden = false;
            if (!confirmClearNotifsArmed) {
              clearNotificationsBtn.textContent = tr(
                '清理已处理通知 (' + processedNum + ')',
                'Clear Processed (' + processedNum + ')'
              );
            }
          } else {
            clearNotificationsBtn.hidden = true;
            confirmClearNotifsArmed = false;
          }
        }

        renderNotifications(Array.isArray(data.recent_notifications) ? data.recent_notifications : []);
      }

      async function ensureAskDetailLoaded(ask, { userInitiated = false } = {}) {
        const askId = ask && (ask.ask_id || ask.id);
        if (!askId) return;
        const cached = askDetailCache.get(askId);
        if (cached && cached.status === ask.status && cached.updated_at === ask.updated_at) {
          return;
        }
        if (!userInitiated) {
          const failed = askDetailFailed.get(askId);
          if (failed && failed.updated_at === ask.updated_at) return;
        }
        if (askDetailLoading.has(askId)) return;
        const myEpoch = detailEpoch;
        askDetailLoading.add(askId);
        try {
          const detail = await apiRequest('/api/asks/detail?ask_id=' + encodeURIComponent(askId));
          if (myEpoch !== detailEpoch || !expandedAskIds.has(askId)) return;
          askDetailFailed.delete(askId);
          askDetailCache.set(askId, detail);
        } catch (err) {
          if (myEpoch !== detailEpoch || !expandedAskIds.has(askId)) return;
          const errMsg = err && err.message ? err.message : String(err);
          if (/Unknown ask_id/i.test(errMsg)) {
            expandedAskIds.delete(askId);
            askDetailCache.delete(askId);
            askDetailFailed.delete(askId);
          } else {
            askDetailFailed.set(askId, { updated_at: ask.updated_at, error: errMsg });
          }
        } finally {
          askDetailLoading.delete(askId);
          if (myEpoch === detailEpoch) {
            renderAsks(lastRenderedAsks);
          }
        }
      }

      async function toggleAskExpand(ask) {
        const askId = ask && (ask.ask_id || ask.id);
        if (!askId) return;
        if (expandedAskIds.has(askId)) {
          expandedAskIds.delete(askId);
          askDetailFailed.delete(askId);
          renderAsks(lastRenderedAsks);
          return;
        }
        expandedAskIds.add(askId);
        askDetailFailed.delete(askId);
        const p = ensureAskDetailLoaded(ask, { userInitiated: true });
        renderAsks(lastRenderedAsks);
        await p;
      }

      function renderAsks(asks) {
        if (!askList) return;
        lastRenderedAsks = Array.isArray(asks) ? asks : [];
        askList.replaceChildren();
        if (lastRenderedAsks.length === 0) {
          const empty = document.createElement('div');
          empty.className = 'ptmod-codex-bridge-empty';
          empty.textContent = tr(
            '暂无 ask_codex 对等委派记录（Antigravity 可直接调用 ask_codex 让 Codex 只读审查或沙箱协作）',
            'No ask_codex delegations yet (Antigravity can call ask_codex for symmetric Codex peer reviews or tasks)'
          );
          askList.appendChild(empty);
          return;
        }

        for (const ask of lastRenderedAsks) {
          const askId = ask.ask_id || ask.id;
          const isExpanded = expandedAskIds.has(askId);
          if (isExpanded) {
            const cached = askDetailCache.get(askId);
            if (!cached || cached.updated_at !== ask.updated_at || cached.status !== ask.status) {
              void ensureAskDetailLoaded(ask);
            }
          }

          const card = document.createElement('div');
          card.className = 'ptmod-codex-bridge-task';
          card.setAttribute('data-ask-id', askId);
          card.setAttribute('data-expanded', isExpanded ? 'true' : 'false');

          const topRow = document.createElement('div');
          topRow.className = 'ptmod-codex-bridge-row';

          const leftInfo = document.createElement('div');
          leftInfo.className = 'ptmod-codex-bridge-actions';

          const pill = document.createElement('span');
          pill.className = 'ptmod-codex-bridge-pill';
          pill.dataset.status = ask.status;
          pill.textContent = formatAskStatusLabel(ask);
          leftInfo.appendChild(pill);

          const dirBadge = document.createElement('span');
          dirBadge.className = 'ptmod-codex-bridge-pill';
          dirBadge.dataset.tone = 'info';
          dirBadge.setAttribute('data-direction', 'agy_to_codex');
          dirBadge.textContent = 'Agy → Codex';
          leftInfo.appendChild(dirBadge);

          const idBtn = document.createElement('button');
          idBtn.type = 'button';
          idBtn.className = 'ptmod-codex-bridge-btn secondary small';
          idBtn.textContent = shortUuid(askId);
          idBtn.addEventListener('click', async e => {
            e.stopPropagation();
            const ok = await copyText(askId);
            showToast(ok ? (tr('已复制 Ask ID: ', 'Copied Ask ID: ') + shortUuid(askId)) : askId);
          });
          leftInfo.appendChild(idBtn);

          if (isSidebar && ask.conversation_id) {
            const convBtn = document.createElement('button');
            convBtn.type = 'button';
            convBtn.className = 'ptmod-codex-bridge-btn secondary small';
            const convParts = [];
            if (ask.conversation_title) convParts.push(ask.conversation_title);
            if (ask.conversation_label && ask.conversation_label !== ask.conversation_title) {
              convParts.push(ask.conversation_label);
            }
            if (ask.conversation_workspace) convParts.push(ask.conversation_workspace);
            convParts.push(shortUuid(ask.conversation_id));
            convBtn.title = (canJumpConversation() ? tr('点击打开会话 ', 'Click to open chat ') : tr('会话 UUID: ', 'Conversation UUID: '))
              + ask.conversation_id;
            convBtn.textContent = convParts.join(' · ');
            convBtn.addEventListener('click', async e => {
              e.stopPropagation();
              if (canJumpConversation()) {
                window.sidecar.ui.toggleConversation(ask.conversation_id);
              } else {
                const ok = await copyText(ask.conversation_id);
                showToast(ok ? (tr('已复制会话 ID: ', 'Copied conversation ID: ') + shortUuid(ask.conversation_id)) : ask.conversation_id);
              }
            });
            leftInfo.appendChild(convBtn);
          }

          const sbPill = document.createElement('span');
          sbPill.className = 'ptmod-codex-bridge-pill';
          sbPill.dataset.tone = ask.sandbox === 'workspace-write' ? 'warning' : 'muted';
          sbPill.textContent = (ask.session_mode || 'ephemeral') + ' · ' + (ask.sandbox || 'read-only');
          leftInfo.appendChild(sbPill);

          if (Array.isArray(ask.attachments) && ask.attachments.length > 0) {
            const attBadge = document.createElement('span');
            attBadge.className = 'ptmod-codex-bridge-pill';
            attBadge.dataset.tone = 'info';
            attBadge.textContent = tr('附件 ', 'Att ') + ask.attachments.length;
            leftInfo.appendChild(attBadge);
          }

          if (ask.duration_ms != null) {
            const durSpan = document.createElement('span');
            durSpan.className = 'ptmod-codex-bridge-meta';
            durSpan.textContent = ask.duration_ms >= 1000
              ? ((ask.duration_ms / 1000).toFixed(1) + 's')
              : (ask.duration_ms + 'ms');
            leftInfo.appendChild(durSpan);
          }

          topRow.appendChild(leftInfo);

          const rightActions = document.createElement('div');
          rightActions.className = 'ptmod-codex-bridge-actions';
          const expandBtn = document.createElement('button');
          expandBtn.type = 'button';
          expandBtn.className = 'ptmod-codex-bridge-btn secondary small';
          expandBtn.setAttribute('data-testid', 'toggle-ask-detail-btn');
          expandBtn.textContent = isExpanded ? tr('收起详情', 'Collapse') : tr('展开详情', 'Expand');
          expandBtn.addEventListener('click', async e => {
            e.stopPropagation();
            await toggleAskExpand(ask);
          });
          rightActions.appendChild(expandBtn);
          topRow.appendChild(rightActions);
          card.appendChild(topRow);

          const promptP = document.createElement('p');
          promptP.className = 'ptmod-codex-bridge-task-text';
          promptP.textContent = (ask.title ? ('[' + ask.title + '] ') : '') + (ask.prompt_preview || '');
          card.appendChild(promptP);

          if (ask.error) {
            const errP = document.createElement('p');
            errP.className = 'ptmod-codex-bridge-task-sub';
            errP.textContent = tr('错误说明：', 'Error: ') + ask.error;
            card.appendChild(errP);
          } else if (ask.response_preview) {
            const respP = document.createElement('p');
            respP.className = 'ptmod-codex-bridge-task-sub';
            respP.textContent = tr('Codex 回复：', 'Codex reply: ') + ask.response_preview;
            card.appendChild(respP);
          }

          if (isExpanded) {
            const detailBox = document.createElement('div');
            detailBox.className = 'ptmod-codex-bridge-task-detail';
            detailBox.setAttribute('data-testid', 'ask-detail-box');
            detailBox.addEventListener('click', e => e.stopPropagation());

            const detail = askDetailCache.get(askId);
            const failed = askDetailFailed.get(askId);
            if (!detail) {
              if (failed) {
                const errRow = document.createElement('div');
                errRow.className = 'ptmod-codex-bridge-row';
                const errSpan = document.createElement('span');
                errSpan.className = 'ptmod-codex-bridge-meta';
                errSpan.textContent = tr('加载详情失败：', 'Failed to load detail: ') + failed.error;
                errRow.appendChild(errSpan);
                const retryBtn = document.createElement('button');
                retryBtn.type = 'button';
                retryBtn.className = 'ptmod-codex-bridge-btn secondary small';
                retryBtn.setAttribute('data-testid', 'retry-ask-detail-btn');
                retryBtn.textContent = tr('重试加载', 'Retry');
                retryBtn.addEventListener('click', async e => {
                  e.stopPropagation();
                  askDetailFailed.delete(askId);
                  await ensureAskDetailLoaded(ask, { userInitiated: true });
                });
                errRow.appendChild(retryBtn);
                detailBox.appendChild(errRow);
              } else {
                const span = document.createElement('span');
                span.className = 'ptmod-codex-bridge-meta';
                span.textContent = tr('正在加载完整委派详情…', 'Loading delegation details…');
                detailBox.appendChild(span);
              }
            } else {
              detailBox.appendChild(
                createDetailBlock(
                  tr('委派提示词 (Prompt)', 'Delegation Prompt'),
                  detail.prompt || '',
                  tr('已复制委派提示词', 'Copied prompt')
                )
              );
              if (detail.response) {
                detailBox.appendChild(
                  createDetailBlock(
                    tr('Codex 完整回复 (Response)', 'Codex Response'),
                    detail.response,
                    tr('已复制 Codex 回复', 'Copied response')
                  )
                );
              }
              if (detail.error) {
                detailBox.appendChild(
                  createDetailBlock(
                    tr('异常/超时信息', 'Error / Timeout'),
                    detail.error,
                    tr('已复制异常信息', 'Copied error')
                  )
                );
              }
              const attBlock = createAttachmentListBlock(detail.attachments || ask.attachments);
              if (attBlock) {
                detailBox.appendChild(attBlock);
              }
            }
            card.appendChild(detailBox);
          }

          card.addEventListener('click', async e => {
            if (e && e.target && typeof e.target.closest === 'function') {
              if (e.target.closest('button') || e.target.closest('.ptmod-codex-bridge-task-detail')) {
                return;
              }
            }
            await toggleAskExpand(ask);
          });

          askList.appendChild(card);
        }
      }

      function applyAskSection(data) {
        if (!askSection) return;
        const ac = data.ask_counts || {};
        const runningNum = Number(ac.running || 0);
        const doneNum = Number(ac.done || 0);
        const failedNum = Number(ac.failed || 0) + Number(ac.timed_out || 0);
        const cleanableNum = ac.history_cleanable != null ? Number(ac.history_cleanable) : (doneNum + failedNum);
        lastCleanableAskCount = cleanableNum;

        if (askCountRunning) askCountRunning.textContent = String(runningNum);
        if (askCountDone) askCountDone.textContent = String(doneNum);
        if (askCountFailed) askCountFailed.textContent = String(failedNum);

        if (clearAsksBtn) {
          if (isSidebar && cleanableNum > 0) {
            clearAsksBtn.hidden = false;
            if (!confirmClearAsksArmed) {
              clearAsksBtn.textContent = tr(
                '清理已完成委派 (' + cleanableNum + ')',
                'Clear Delegations (' + cleanableNum + ')'
              );
            }
          } else {
            clearAsksBtn.hidden = true;
            confirmClearAsksArmed = false;
          }
        }

        renderAsks(Array.isArray(data.recent_asks) ? data.recent_asks : []);
      }

      function renderPingReport(report, { reveal = true } = {}) {
        if (!report || typeof report !== 'object' || !pingResultPanel) return;
        lastPingReport = report;
        if (reveal) {
          pingResultPanel.hidden = false;
        }

        if (pingOverallPill) {
          if (report.overall === 'pass') {
            pingOverallPill.dataset.tone = 'success';
            pingOverallPill.textContent = tr('全部连通 (PASS)', 'PASS');
          } else if (report.overall === 'warn') {
            pingOverallPill.dataset.tone = 'warning';
            pingOverallPill.textContent = tr('可用·含提示 (WARN)', 'WARN');
          } else {
            pingOverallPill.dataset.tone = 'danger';
            pingOverallPill.textContent = tr('存在异常 (FAIL)', 'FAIL');
          }
        }
        if (pingTotalLatency) {
          pingTotalLatency.textContent = (report.total_latency_ms != null ? report.total_latency_ms : 0) + 'ms';
        }

        if (!pingHopList) return;
        pingHopList.replaceChildren();
        const hops = Array.isArray(report.hops) ? report.hops : [];
        for (const hop of hops) {
          const row = document.createElement('div');
          row.className = 'ptmod-codex-bridge-ping-hop';
          row.setAttribute('data-hop-id', hop.id || '');
          row.setAttribute('data-hop-status', hop.status || '');

          const info = document.createElement('div');
          info.className = 'ptmod-codex-bridge-setting-info';

          const titleSpan = document.createElement('span');
          titleSpan.className = 'ptmod-codex-bridge-setting-title';
          titleSpan.style.fontSize = '12px';
          titleSpan.textContent = isEn() ? (hop.title_en || hop.title || hop.id) : (hop.title || hop.id);
          info.appendChild(titleSpan);

          const summaryStr = isEn() ? (hop.summary_en || hop.summary || '') : (hop.summary || '');
          const detailStr = isEn() ? (hop.detail_en || hop.detail || '') : (hop.detail || '');
          const descSpan = document.createElement('span');
          descSpan.className = 'ptmod-codex-bridge-setting-desc';
          descSpan.textContent = detailStr ? (summaryStr + ' — ' + detailStr) : summaryStr;
          info.appendChild(descSpan);

          row.appendChild(info);

          const right = document.createElement('div');
          right.className = 'ptmod-codex-bridge-actions';

          const latSpan = document.createElement('span');
          latSpan.className = 'ptmod-codex-bridge-meta';
          latSpan.textContent = (hop.latency_ms != null ? hop.latency_ms : 0) + 'ms';
          right.appendChild(latSpan);

          const pill = document.createElement('span');
          pill.className = 'ptmod-codex-bridge-pill';
          if (hop.status === 'pass') {
            pill.dataset.tone = 'success';
            pill.textContent = tr('正常', 'PASS');
          } else if (hop.status === 'not_installed' || hop.status === 'skipped' || hop.skipped) {
            pill.dataset.tone = 'muted';
            pill.textContent = hop.status === 'not_installed'
              ? tr('未安装(已跳过)', 'Skipped')
              : tr('已跳过', 'Skipped');
          } else if (hop.status === 'warn') {
            pill.dataset.tone = 'warning';
            pill.textContent = tr('注意', 'WARN');
          } else {
            pill.dataset.tone = 'danger';
            pill.textContent = tr('异常', 'FAIL');
          }
          right.appendChild(pill);

          row.appendChild(right);
          pingHopList.appendChild(row);
        }
      }

      async function runPingCheck() {
        if (!headerPingBtn) return;
        headerPingBtn.disabled = true;
        headerPingBtn.textContent = tr('⚡ 测试中…', '⚡ Pinging…');
        try {
          const targetConv = isSidebar ? (selectedConvFilter || undefined) : (getHostConvId() || undefined);
          const report = await apiRequest('/api/ping', {
            method: 'POST',
            body: targetConv ? { conversation_id: targetConv } : {}
          });
          renderPingReport(report);
          showToast(
            report.overall === 'pass'
              ? tr('连通测试通过 (' + report.total_latency_ms + 'ms)', 'Connectivity Ping passed (' + report.total_latency_ms + 'ms)')
              : (report.overall === 'warn'
                ? tr('连通测试完成：核心可用 (' + report.total_latency_ms + 'ms)', 'Ping complete with warnings (' + report.total_latency_ms + 'ms)')
                : tr('连通测试发现异常，请查看详情', 'Connectivity Ping found issues'))
          );
        } catch (err) {
          showToast(tr('连通测试失败：', 'Connectivity Ping failed: ') + err.message);
        } finally {
          headerPingBtn.disabled = false;
          headerPingBtn.textContent = tr('⚡ 连通测试', '⚡ Ping');
        }
      }

      function applyAuxStatus(data) {
        lastStatusPayload = data;
        if (data.settings) syncLanguageFromPayload(data.settings);

        const globalBoundTitle = data.conversation_title || '';
        const healthy = Boolean(data.sidecar_healthy);

        const hostInfo = data.host_conversation || {};
        const effectiveHostId = hostInfo.conversation_id || getHostConvId() || '';
        currentAuxHostUuid = effectiveHostId;
        const hostTitle = hostInfo.title || '';
        const hostLabel = hostInfo.label || '';
        currentAuxHostLabel = hostLabel;
        const hostCodexId = hostInfo.codex_thread_id || '';
        const hostCodexTitle = hostInfo.codex_thread_title || '';
        const hostCodexBound = Boolean(hostInfo.codex_bound);
        const hostClientKind = hostInfo.client_kind || '';
        currentAuxHostCodexId = hostCodexId;
        const hostWsName = hostInfo.workspace_name || '';
        const hostWsPath = hostInfo.workspace_path || '';
        const isDefault = Boolean(hostInfo.is_default);
        const isAuthorized = Boolean(hostInfo.is_authorized);
        const isPaired = isDefault || isAuthorized;
        const showTasks = Boolean(hostInfo.show_tasks);
        const showNotifications = Boolean(hostInfo.show_notifications);
        const showAsks = Boolean(hostInfo.show_asks);
        const hasActiveTasks = Boolean(hostInfo.has_active_tasks);
        const hasErrorTasks = Boolean(hostInfo.has_error_tasks);

        heartbeatText.textContent = data.sidecar_seen_seconds_ago != null
          ? tr('心跳 ' + data.sidecar_seen_seconds_ago + 's', 'Heartbeat ' + data.sidecar_seen_seconds_ago + 's')
          : tr('等待心跳', 'No heartbeat');

        statusHeadline.textContent = 'Codex Bridge';
        if (!healthy) {
          statusDot.dataset.state = 'offline';
        } else if (showTasks && hasErrorTasks) {
          statusDot.dataset.state = 'pending';
        } else if (isPaired) {
          statusDot.dataset.state = 'healthy';
        } else {
          statusDot.dataset.state = 'pending';
        }

        if (boundConvLabel) {
          if (hostLabel && hostLabel !== hostTitle) {
            boundConvLabel.hidden = false;
            boundConvLabel.textContent = hostLabel;
          } else {
            boundConvLabel.hidden = true;
            boundConvLabel.textContent = '';
          }
        }

        if (editAuxLabelBtn) {
          editAuxLabelBtn.hidden = !effectiveHostId;
        }
        if (editAuxCodexBtn) {
          editAuxCodexBtn.hidden = !(effectiveHostId && isPaired);
        }
        if (boundConvCodex) {
          if (hostCodexId) {
            boundConvCodex.hidden = false;
            boundConvCodex.dataset.tone = 'info';
            boundConvCodex.title = tr('目标 Codex 会话: ', 'Target Codex thread: ') + hostCodexId;
            boundConvCodex.textContent = '⇄ Codex: ' + (hostCodexTitle || shortUuid(hostCodexId));
          } else if (hostClientKind === 'claude-code' && isPaired) {
            boundConvCodex.hidden = false;
            boundConvCodex.dataset.tone = 'info';
            boundConvCodex.title = 'Claude Code';
            boundConvCodex.textContent = '⇄ Claude Code';
          } else if (hostCodexBound && isPaired) {
            boundConvCodex.hidden = false;
            boundConvCodex.dataset.tone = 'muted';
            boundConvCodex.title = tr('当前仅保存/MCP 轮询模式', 'Saved / MCP Poll-Only Mode');
            boundConvCodex.textContent = tr('⇄ Codex: 仅信箱轮询', '⇄ Codex: Poll Only');
          } else {
            boundConvCodex.hidden = true;
            boundConvCodex.textContent = '';
          }
        }

        if (boundConvWorkspace) {
          if (hostWsName) {
            boundConvWorkspace.hidden = false;
            boundConvWorkspace.textContent = '📁 ' + hostWsName;
            boundConvWorkspace.title = hostWsPath || hostWsName;
          } else {
            boundConvWorkspace.hidden = true;
            boundConvWorkspace.textContent = '';
          }
        }

        if (auxMetaRow) {
          auxMetaRow.hidden = Boolean(
            (!boundConvWorkspace || boundConvWorkspace.hidden)
            && (!boundConvLabel || boundConvLabel.hidden)
            && (!boundConvCodex || boundConvCodex.hidden)
          );
        }

        if (effectiveHostId) {
          boundConvUuid.hidden = false;
          boundConvUuid.textContent = '#' + shortUuid(effectiveHostId);
          boundConvUuid.title = effectiveHostId;
        } else {
          boundConvUuid.hidden = true;
          boundConvUuid.textContent = '';
          boundConvUuid.title = '';
        }

        if (topActions) {
          topActions.hidden = !effectiveHostId;
        }
        if (copyPairingBtn) {
          copyPairingBtn.hidden = !effectiveHostId;
        }
        if (copyClaudePairingBtn) {
          copyClaudePairingBtn.hidden = !effectiveHostId;
        }
        if (auxMoreWrap) {
          auxMoreWrap.hidden = !effectiveHostId;
          if (!effectiveHostId) closeAuxMoreMenu();
        }
        if (!effectiveHostId) {
          if (auxLabelEditor) auxLabelEditor.hidden = true;
          if (auxCodexEditor) auxCodexEditor.hidden = true;
        } else if (!isPaired && auxCodexEditor) {
          auxCodexEditor.hidden = true;
        }

        if (isPaired) {
          boundConvTitle.textContent = hostTitle || (isDefault ? globalBoundTitle : '') || tr('当前对话', 'Current Chat');
          boundConvDesc.hidden = true;
          boundConvDesc.textContent = '';

          if (hasErrorTasks) {
            boundConvBadge.dataset.tone = 'warning';
            boundConvBadge.textContent = isDefault
              ? tr('★ 默认 · 待处理', '★ Default · Action Needed')
              : tr('待处理', 'Action Needed');
          } else if (isDefault) {
            boundConvBadge.dataset.tone = 'success';
            boundConvBadge.textContent = tr('★ 默认', '★ Default');
          } else if (hasActiveTasks) {
            boundConvBadge.dataset.tone = 'info';
            boundConvBadge.textContent = tr('执行中', 'Running');
          } else {
            boundConvBadge.dataset.tone = 'success';
            boundConvBadge.textContent = tr('已授权', 'Authorized');
          }

          unbindTargetConvId = effectiveHostId;
          unbindBtn.hidden = false;
          unbindBtn.textContent = tr('移除本会话授权', 'Revoke Authorization');

          bindCurrentBtn.hidden = isDefault || !effectiveHostId;
          bindCurrentBtn.textContent = tr('设为默认兜底会话', 'Set as Default');
        } else {
          boundConvTitle.textContent = effectiveHostId
            ? (hostTitle || tr('当前对话（未命名）', 'Current Chat (Untitled)'))
            : tr('未检测到当前对话上下文', 'No Active Conversation Detected');
          boundConvBadge.dataset.tone = 'muted';
          boundConvBadge.textContent = tr('未配对授权', 'Not Paired');
          boundConvDesc.hidden = false;
          boundConvDesc.textContent = effectiveHostId
            ? tr(
                '点下方「复制指令 · Codex」或「Claude」即可自动授权并复制一对一配对指令。',
                'Click "Copy · Codex" or "Claude" below to authorize this chat and copy its 1-to-1 prompt.'
              )
            : tr(
                '请从具体对话右上角打开右侧栏配对当前对话，或在左侧栏 Codex Bridge 查看全局面板。',
                'Open the Aux Pane from a specific chat to pair it, or use the Sidebar Console for global management.'
              );

          unbindTargetConvId = '';
          unbindBtn.hidden = true;

          bindCurrentBtn.hidden = !effectiveHostId;
          bindCurrentBtn.textContent = tr('设为默认兜底会话', 'Set as Default');
        }

        const globalSessions = Array.isArray(data.authorized_conversations) ? data.authorized_conversations : [];
        hasZeroGlobalSessions = globalSessions.length === 0 && !data.conversation_id;
        if (onboardingGuideCard) {
          onboardingGuideCard.hidden = isPaired || !hasZeroGlobalSessions;
        }
        if (onboardActions) {
          onboardActions.hidden = Boolean(isSidebar || isPaired || !hasZeroGlobalSessions || !effectiveHostId);
        }

        if (showTasks) {
          taskSection.hidden = false;
          taskSectionTitle.textContent = tr('本对话任务队列与记录', 'Session Task Queue & History');
          applyTaskSectionCountsAndList(data);
        } else {
          taskSection.hidden = true;
          cancelQueuedBtn.hidden = true;
          if (clearHistoryBtn) clearHistoryBtn.hidden = true;
          lastRenderedTasks = [];
          taskList.replaceChildren();
        }

        if (notificationSection) {
          if (showNotifications) {
            notificationSection.hidden = false;
            if (notificationSectionTitle) {
              notificationSectionTitle.textContent = tr('本对话上行通知 (notify_codex)', 'Session Notifications (notify_codex)');
            }
            applyNotificationSection(data);
          } else {
            notificationSection.hidden = true;
            lastRenderedNotifications = [];
            if (notificationList) notificationList.replaceChildren();
          }
        }

        if (askSection) {
          if (showAsks) {
            askSection.hidden = false;
            if (askSectionTitle) {
              askSectionTitle.textContent = tr('本对话对等委派 (ask_codex)', 'Session Delegations (ask_codex)');
            }
            applyAskSection(data);
          } else {
            askSection.hidden = true;
            lastRenderedAsks = [];
            if (askList) askList.replaceChildren();
          }
        }
      }

      function applySidebarTabVisibility() {
        if (!isSidebar) return;
        const onSettings = activeSidebarTab === 'settings';
        if (navTabConsole) navTabConsole.setAttribute('aria-selected', onSettings ? 'false' : 'true');
        if (navTabSettings) navTabSettings.setAttribute('aria-selected', onSettings ? 'true' : 'false');
        if (onboardingGuideCard) onboardingGuideCard.hidden = onSettings || !hasZeroGlobalSessions;
        sidebarSessionsSection.hidden = onSettings;
        taskSection.hidden = onSettings;
        if (notificationSection) notificationSection.hidden = onSettings;
        if (askSection) askSection.hidden = onSettings;
        if (settingsView) settingsView.hidden = !onSettings;
      }

      function setSwitchVisual(btn, checked) {
        if (!btn) return;
        btn.setAttribute('aria-checked', checked ? 'true' : 'false');
      }

      const PRESET_TIMEOUTS = new Set(['900', '1800', '3600', '7200', '21600']);

      function applySettingsData(payload) {
        if (!payload || typeof payload !== 'object') return;
        const s = payload.settings || {};
        if (lastStatusPayload && typeof lastStatusPayload === 'object') {
          lastStatusPayload.settings = { ...(lastStatusPayload.settings || {}), ...s };
        }
        syncLanguageFromPayload(s);
        if (settingTimeoutSelect && s.default_timeout_sec != null) {
          const secNum = Number(s.default_timeout_sec);
          const valStr = String(secNum);
          const customOpt = Array.from(settingTimeoutSelect.options || []).find(o => o.value === 'custom') || null;
          if (PRESET_TIMEOUTS.has(valStr)) {
            if (customOpt) customOpt.textContent = tr('自定义…', 'Custom…');
            settingTimeoutSelect.value = valStr;
            if (settingTimeoutCustomRow) settingTimeoutCustomRow.hidden = true;
          } else {
            if (customOpt) {
              customOpt.textContent = (secNum >= 60 && secNum % 60 === 0)
                ? tr('自定义（' + (secNum / 60) + ' 分钟）', 'Custom (' + (secNum / 60) + ' min)')
                : tr('自定义（' + secNum + ' 秒）', 'Custom (' + secNum + ' sec)');
            }
            settingTimeoutSelect.value = 'custom';
            if (settingTimeoutCustomRow) settingTimeoutCustomRow.hidden = false;
            if (settingTimeoutCustomInput && settingTimeoutCustomUnit) {
              if (secNum >= 60 && secNum % 60 === 0) {
                settingTimeoutCustomUnit.value = '60';
                settingTimeoutCustomInput.value = String(secNum / 60);
              } else {
                settingTimeoutCustomUnit.value = '1';
                settingTimeoutCustomInput.value = String(secNum);
              }
            }
          }
        }
        setSwitchVisual(settingStopHookToggle, Boolean(s.stop_hook_enabled));
        setSwitchVisual(settingAutoAllowToggle, Boolean(s.auto_allow_mcp));
        if (updateChannelSelect && s.update_channel) {
          updateChannelSelect.value = s.update_channel === 'beta' ? 'beta' : 'stable';
        }
        setSwitchVisual(autoCheckUpdatesToggle, Boolean(s.auto_check_updates));
        setSwitchVisual(autoInstallUpdatesToggle, Boolean(s.auto_install_updates));

        if (payload.update) {
          applyUpdateStatusUi(payload.update);
        }
      }

      function applyUpdateStatusUi(upd) {
        if (!upd || typeof upd !== 'object') return;
        currentUpdateSnapshot = upd;
        if (aboutVersionPill && upd.current_version) {
          aboutVersionPill.textContent = 'v' + String(upd.current_version).replace(/^v/i, '');
        }
        const isAvailable = upd.status === 'available';
        const queuedIdleVer = typeof upd.queued_for_idle_version === 'string' && upd.queued_for_idle_version
          ? upd.queued_for_idle_version
          : '';
        if (settingsUpdateDot) {
          settingsUpdateDot.hidden = !isAvailable;
        }
        if (updateInlineAlert && updateInlineAlertText) {
          if (queuedIdleVer && isAvailable) {
            updateInlineAlert.hidden = false;
            updateInlineAlertText.textContent = tr(
              '⏱ 已预约单次更新：当前任务全部完成后将自动校验 SHA-256 并安装 v' + queuedIdleVer + '（不影响后续版本自动更新设置）。',
              '⏱ One-shot update scheduled: v' + queuedIdleVer + ' will install automatically once active tasks finish.'
            );
            if (queueIdleUpdateBtn) queueIdleUpdateBtn.hidden = true;
            if (cancelQueuedUpdateBtn) {
              cancelQueuedUpdateBtn.hidden = false;
              cancelQueuedUpdateBtn.textContent = tr('取消预约', 'Cancel');
            }
          } else if (!isAvailable) {
            updateInlineAlert.hidden = true;
          }
        }
        if (updateAvailableBanner && updateBannerText && updateBannerActionBtn) {
          const onSettingsTab = isSidebar && activeSidebarTab === 'settings';
          const showBanner = Boolean(
            isAvailable
            && upd.latest_version
            && upd.latest_version !== dismissedUpdateBannerVersion
            && !onSettingsTab
          );
          updateAvailableBanner.hidden = !showBanner;
          if (showBanner) {
            updateBannerText.textContent = tr(
              '🎉 发现新版本 v' + upd.latest_version + (upd.prerelease ? ' (Beta)' : ''),
              '🎉 New version v' + upd.latest_version + (upd.prerelease ? ' (Beta)' : '') + ' available'
            );
            updateBannerActionBtn.textContent = isSidebar
              ? tr('查看并更新', 'View & Update')
              : (upd.can_install
                ? (tr('立即更新 v', 'Install v') + upd.latest_version)
                : tr('查看 Release ↗', 'View Release ↗'));
          }
        }
        if (installUpdateBtn) {
          installUpdateBtn.hidden = !(isAvailable && upd.can_install);
          if (isAvailable && upd.latest_version) {
            installUpdateBtn.textContent = tr('立即更新 v', 'Install v') + upd.latest_version;
          }
        }
        if (updateStatusText) {
          if (upd.install_state === 'downloading' || upd.install_state === 'verifying' || upd.install_state === 'installing') {
            updateStatusText.textContent = tr('正在校验并安装更新…', 'Verifying and installing update…');
          } else if (upd.pending_reload_version) {
            updateStatusText.textContent = isEn()
              ? ('Installed v' + upd.pending_reload_version + ', hot-reload pending idle')
              : (upd.message || ('已安装 v' + upd.pending_reload_version + '，待空闲后自动热重载'));
          } else if (isAvailable && upd.latest_version) {
            updateStatusText.textContent = isEn()
              ? ('New version v' + upd.latest_version + (upd.can_install ? ' available' : ' (download from GitHub Release)'))
              : ('发现新版本 v' + upd.latest_version + (upd.can_install ? '' : '（请前往 GitHub Release 下载）'));
          } else if (upd.status === 'up_to_date') {
            updateStatusText.textContent = isEn() ? 'Up to date' : (upd.message || '当前已是最新版本');
          } else if (upd.status === 'rate_limited') {
            updateStatusText.textContent = isEn()
              ? 'GitHub API rate limited; please try again later'
              : (upd.message || 'GitHub API 请求频率受限，请稍后再试');
          } else if (upd.install_state === 'failed' && upd.install_error) {
            updateStatusText.textContent = tr('上次更新失败：', 'Last update failed: ') + localizeUpdateError(upd.install_error);
          } else {
            updateStatusText.textContent = '';
          }
        }
        if (updateNotesBox && updateNotesText) {
          if (isAvailable && (upd.notes || !upd.can_install)) {
            updateNotesBox.hidden = false;
            if (updateNotesHeader) {
              updateNotesHeader.textContent = 'v' + (upd.latest_version || '') + tr(' 更新说明', ' Release Notes');
            }
            if (updateReleaseLink) {
              const candidateUrl = typeof upd.release_url === 'string' ? upd.release_url.trim() : '';
              const validGitHubUrl = /^https:\\/\\/github\\.com\\//i.test(candidateUrl);
              updateReleaseLink.hidden = Boolean(candidateUrl && !validGitHubUrl);
              updateReleaseLink.href = validGitHubUrl
                ? candidateUrl
                : 'https://github.com/MOLUOGH/agy-codex-bridge/releases';
            }
            renderSafeMarkdownInto(
              updateNotesText,
              upd.notes || tr(
                '该版本已在 GitHub Releases 发布，可点击右上角链接查看详情。',
                'Published on GitHub Releases; click the link above for full details.'
              )
            );
          } else {
            updateNotesBox.hidden = true;
            renderSafeMarkdownInto(updateNotesText, '');
          }
        }
      }

      function renderDoctorReport(report) {
        if (!report || typeof report !== 'object') return;
        lastDoctorReport = report;
        if (doctorOverallPill) {
          const sum = report.summary || {};
          if (report.overall === 'pass') {
            doctorOverallPill.dataset.tone = 'success';
            doctorOverallPill.textContent = (sum.pass || 0) + '/' + (sum.total || 0) + tr(' 正常', ' Passed');
          } else if (report.overall === 'warn') {
            doctorOverallPill.dataset.tone = 'warning';
            doctorOverallPill.textContent = isEn()
              ? ((sum.pass || 0) + ' Passed · ' + (sum.warn || 0) + ' Warn')
              : ((sum.pass || 0) + ' 正常 · ' + (sum.warn || 0) + ' 注意');
          } else {
            doctorOverallPill.dataset.tone = 'danger';
            doctorOverallPill.textContent = isEn()
              ? ((sum.fail || 0) + ' Failed')
              : ((sum.fail || 0) + ' 项异常待处理');
          }
        }
        if (!doctorCheckList) return;
        doctorCheckList.replaceChildren();
        const items = Array.isArray(report.checks) ? report.checks : [];
        for (const item of items) {
          const row = document.createElement('div');
          row.className = 'ptmod-codex-bridge-setting-row';
          row.setAttribute('data-check-id', item.id || '');
          row.setAttribute('data-check-status', item.status || '');

          const info = document.createElement('div');
          info.className = 'ptmod-codex-bridge-setting-info';

          const titleSpan = document.createElement('span');
          titleSpan.className = 'ptmod-codex-bridge-setting-title';
          titleSpan.textContent = isEn() ? (item.title_en || item.title || item.id || '') : (item.title || item.id || '');
          info.appendChild(titleSpan);

          const summaryStr = isEn() ? (item.summary_en || item.summary || '') : (item.summary || '');
          const detailStr = isEn() ? (item.detail_en || item.detail || '') : (item.detail || '');
          const descSpan = document.createElement('span');
          descSpan.className = 'ptmod-codex-bridge-setting-desc';
          descSpan.textContent = detailStr ? (summaryStr + ' — ' + detailStr) : summaryStr;
          info.appendChild(descSpan);

          row.appendChild(info);

          const pill = document.createElement('span');
          pill.className = 'ptmod-codex-bridge-pill';
          if (item.status === 'pass') {
            pill.dataset.tone = 'success';
            pill.textContent = tr('正常', 'Pass');
          } else if (item.status === 'warn') {
            pill.dataset.tone = 'warning';
            pill.textContent = tr('注意', 'Warn');
          } else {
            pill.dataset.tone = 'danger';
            pill.textContent = tr('异常', 'Fail');
          }
          row.appendChild(pill);

          doctorCheckList.appendChild(row);
        }
      }

      async function loadDoctor({ showFeedback = false } = {}) {
        if (runDoctorBtn) runDoctorBtn.disabled = true;
        try {
          const report = await apiRequest('/api/doctor');
          doctorLoadedOnce = true;
          renderDoctorReport(report);
          if (showFeedback) {
            showToast(
              report.overall === 'pass'
                ? tr('环境自检完成：全部检查项正常', 'Environment self-check complete: all checks passed')
                : (report.overall === 'warn'
                  ? tr('环境自检完成：核心可用，存在提示项', 'Environment self-check complete: core ready with warnings')
                  : tr('环境自检发现异常项，请按提示修复', 'Environment self-check found issues to fix'))
            );
          }
        } catch (err) {
          if (showFeedback) showToast(tr('环境自检失败：', 'Doctor check failed: ') + err.message);
        } finally {
          if (runDoctorBtn) {
            runDoctorBtn.disabled = false;
            runDoctorBtn.textContent = tr('↻ 重新自检', '↻ Run Doctor');
          }
        }
      }

      async function loadSettings() {
        try {
          const res = await apiRequest('/api/settings');
          settingsLoadedOnce = true;
          applySettingsData(res);
        } catch (err) {
          showToast(tr('读取设置失败：', 'Failed to load settings: ') + err.message);
        }
      }

      async function saveSettingPatch(patch, successMsg) {
        try {
          const res = await apiRequest('/api/settings', {
            method: 'POST',
            body: patch
          });
          applySettingsData(res);
          rerenderAllVisibleLists();
          if (successMsg) showToast(successMsg);
          return res;
        } catch (err) {
          showToast(tr('保存设置失败：', 'Failed to save settings: ') + err.message);
          void loadSettings();
          return null;
        }
      }

      function applySidebarStatus(data, { isBackgroundPoll = false } = {}) {
        lastStatusPayload = data;
        if (data.settings) syncLanguageFromPayload(data.settings);
        if (data.update) applyUpdateStatusUi(data.update);

        const globalBoundConv = data.conversation_id || '';
        const healthy = Boolean(data.sidecar_healthy);
        const sessions = Array.isArray(data.authorized_conversations) ? data.authorized_conversations : [];
        hasZeroGlobalSessions = sessions.length === 0 && !globalBoundConv;
        const activeSessionCount = sessions.length || (globalBoundConv ? 1 : 0);

        if (settingsUpdateDot && data.update_available !== undefined) {
          settingsUpdateDot.hidden = !data.update_available;
        }

        let staleConvFilterCleared = false;
        if (selectedConvFilter && !sessions.some(s => s.conversation_id === selectedConvFilter)) {
          resetArmedClearConfirmations();
          selectedConvFilter = '';
          staleConvFilterCleared = Boolean(data.filter_conversation_id);
        }

        heartbeatText.textContent = data.sidecar_seen_seconds_ago != null
          ? tr('心跳 ' + data.sidecar_seen_seconds_ago + 's', 'Heartbeat ' + data.sidecar_seen_seconds_ago + 's')
          : tr('等待心跳', 'No heartbeat');

        if (!healthy) {
          statusDot.dataset.state = 'offline';
        } else if (activeSessionCount > 0) {
          statusDot.dataset.state = 'healthy';
        } else {
          statusDot.dataset.state = 'pending';
        }
        statusHeadline.textContent = tr(
          'Codex Bridge · ' + activeSessionCount + ' 个活跃会话',
          'Codex Bridge · ' + activeSessionCount + (activeSessionCount === 1 ? ' Session' : ' Sessions')
        );

        if (topActions) topActions.hidden = true;
        bindCurrentBtn.hidden = true;
        if (copyPairingBtn) copyPairingBtn.hidden = true;
        if (copyClaudePairingBtn) copyClaudePairingBtn.hidden = true;
        if (auxMoreWrap) auxMoreWrap.hidden = true;
        unbindBtn.hidden = true;

        renderAuthorizedSessions(sessions, { isBackgroundPoll });

        if (selectedConvFilter) {
          const matched = sessions.find(s => s.conversation_id === selectedConvFilter);
          const matchedName = matched ? (matched.display_title || matched.title || shortUuid(selectedConvFilter)) : shortUuid(selectedConvFilter);
          taskSectionTitle.textContent = tr('会话任务队列与记录 · ', 'Session Tasks · ') + matchedName;
        } else {
          taskSectionTitle.textContent = tr('全局任务队列与历史记录', 'Global Task Queue & History');
        }
        applyTaskSectionCountsAndList(data);
        if (notificationSection) {
          if (notificationSectionTitle) {
            if (selectedConvFilter) {
              const matched = sessions.find(s => s.conversation_id === selectedConvFilter);
              const matchedName = matched ? (matched.display_title || matched.title || shortUuid(selectedConvFilter)) : shortUuid(selectedConvFilter);
              notificationSectionTitle.textContent = tr('会话上行通知 (notify_codex) · ', 'Session Notifications (notify_codex) · ') + matchedName;
            } else {
              notificationSectionTitle.textContent = tr(
                '上行独立通知 (Antigravity → Codex · notify_codex)',
                'Upstream Notifications (Antigravity → Codex · notify_codex)'
              );
            }
          }
          applyNotificationSection(data);
        }
        if (askSection) {
          if (askSectionTitle) {
            if (selectedConvFilter) {
              const matched = sessions.find(s => s.conversation_id === selectedConvFilter);
              const matchedName = matched ? (matched.display_title || matched.title || shortUuid(selectedConvFilter)) : shortUuid(selectedConvFilter);
              askSectionTitle.textContent = tr('会话对等委派 (ask_codex) · ', 'Session Delegations (ask_codex) · ') + matchedName;
            } else {
              askSectionTitle.textContent = tr(
                '对等委派记录 (Antigravity → Codex · ask_codex)',
                'Peer Delegations (Antigravity → Codex · ask_codex)'
              );
            }
          }
          applyAskSection(data);
        }
        applySidebarTabVisibility();
        if (activeSidebarTab === 'settings') {
          if (!settingsLoadedOnce) void loadSettings();
          if (!doctorLoadedOnce) void loadDoctor();
        }
        if (staleConvFilterCleared) {
          void pollStatus({ force: true });
        }
      }

      async function pollStatus({ force = false } = {}) {
        if (pollInFlight && !force) return;
        const isBackgroundPoll = !force && lastStatusPayload !== null;
        const reqSeq = ++latestPollSeq;
        pollInFlight = true;
        try {
          const currentHostId = getHostConvId();
          if (!isSidebar && !initialWorkspaceProbed && !currentHostWorkspaceUri) {
            initialWorkspaceProbed = true;
            void ensureHostWorkspaceUri().then(foundUri => {
              if (foundUri) void pollStatus({ force: true });
            });
          }
          const params = new URLSearchParams();
          params.set('surface', surface);
          params.set('limit', isSidebar ? '25' : '15');
          params.set('status_filter', activeFilter);
          if (isSidebar) {
            if (selectedConvFilter) params.set('conversation_id', selectedConvFilter);
          } else if (currentHostId) {
            params.set('host_conversation_id', currentHostId);
            if (currentHostWorkspaceUri) {
              params.set('host_workspace_uri', currentHostWorkspaceUri);
            }
          }
          const data = await apiRequest('/api/status?' + params.toString());
          if (reqSeq < appliedPollSeq) return;
          appliedPollSeq = reqSeq;
          if (isSidebar) {
            applySidebarStatus(data, { isBackgroundPoll });
          } else {
            if (data.update) applyUpdateStatusUi(data.update);
            applyAuxStatus(data);
          }
        } catch (err) {
          if (reqSeq < appliedPollSeq) return;
          statusDot.dataset.state = 'offline';
          heartbeatText.textContent = tr('连接异常：', 'Connection error: ') + err.message;
        } finally {
          if (reqSeq === latestPollSeq) {
            pollInFlight = false;
          }
        }
      }

      async function handleLanguageSelectChange(nextVal) {
        if (nextVal !== 'auto' && nextVal !== 'zh-CN' && nextVal !== 'en') return;
        uiLanguageSetting = nextVal;
        if (lastStatusPayload && typeof lastStatusPayload === 'object') {
          lastStatusPayload.settings = { ...(lastStatusPayload.settings || {}), ui_language: nextVal };
        }
        applyStaticLocale();
        if (lastCopiedPairingText && lastCopiedPairingSourceObj && pairingPanel && !pairingPanel.hidden) {
          const refreshedPrompt = lastCopiedPairingTarget === 'claude-code'
            ? pickClaudePairingPrompt(lastCopiedPairingSourceObj)
            : pickCodexPairingPrompt(lastCopiedPairingSourceObj);
          if (refreshedPrompt) {
            lastCopiedPairingText = refreshedPrompt;
            if (pairingBox) pairingBox.textContent = refreshedPrompt;
          }
        }
        rerenderAllVisibleLists();
        const labelText = nextVal === 'en'
          ? 'Switched language to English'
          : (nextVal === 'zh-CN' ? '已切换界面语言为简体中文' : tr('已切换为跟随系统语言', 'Switched language to System Auto'));
        await saveSettingPatch({ ui_language: nextVal }, labelText);
      }

      if (headerLangSelect) {
        headerLangSelect.addEventListener('change', () => {
          void handleLanguageSelectChange(headerLangSelect.value);
        });
      }
      if (settingLanguageSelect) {
        settingLanguageSelect.addEventListener('change', () => {
          void handleLanguageSelectChange(settingLanguageSelect.value);
        });
      }

      if (headerPingBtn) {
        headerPingBtn.addEventListener('click', () => {
          void runPingCheck();
        });
      }
      if (closePingBtn && pingResultPanel) {
        closePingBtn.addEventListener('click', () => {
          pingResultPanel.hidden = true;
        });
      }

      if (navTabConsole && navTabSettings) {
        navTabConsole.addEventListener('click', () => {
          closeAllOverflowMenus();
          closeHelpPopover();
          if (pairingPanel) pairingPanel.hidden = true;
          if (pingResultPanel) pingResultPanel.hidden = true;
          activeSidebarTab = 'console';
          applySidebarTabVisibility();
          if (currentUpdateSnapshot) applyUpdateStatusUi(currentUpdateSnapshot);
          void pollStatus({ force: true });
        });
        navTabSettings.addEventListener('click', () => {
          closeAllOverflowMenus();
          closeHelpPopover();
          if (pairingPanel) pairingPanel.hidden = true;
          if (pingResultPanel) pingResultPanel.hidden = true;
          activeSidebarTab = 'settings';
          applySidebarTabVisibility();
          void loadSettings();
          void loadDoctor();
        });
      }

      if (runDoctorBtn) {
        runDoctorBtn.addEventListener('click', () => {
          void loadDoctor({ showFeedback: true });
        });
      }

      if (settingTimeoutSelect) {
        settingTimeoutSelect.addEventListener('change', async () => {
          if (settingTimeoutSelect.value === 'custom') {
            if (settingTimeoutCustomRow) settingTimeoutCustomRow.hidden = false;
            if (settingTimeoutCustomInput && !settingTimeoutCustomInput.value) {
              settingTimeoutCustomInput.value = '45';
              if (settingTimeoutCustomUnit) settingTimeoutCustomUnit.value = '60';
            }
            return;
          }
          if (settingTimeoutCustomRow) settingTimeoutCustomRow.hidden = true;
          const val = Number(settingTimeoutSelect.value);
          if (!Number.isInteger(val) || val < 10) return;
          await saveSettingPatch(
            { default_timeout_sec: val },
            tr('已更新默认任务超时时间', 'Updated default task timeout')
          );
        });
      }

      if (saveCustomTimeoutBtn && settingTimeoutCustomInput) {
        const submitCustomTimeout = async () => {
          const rawNum = Number(String(settingTimeoutCustomInput.value || '').trim());
          const mult = Number(settingTimeoutCustomUnit ? settingTimeoutCustomUnit.value : 60) || 60;
          const totalSec = Math.round(rawNum * mult);
          if (!Number.isFinite(rawNum) || rawNum <= 0 || !Number.isInteger(totalSec) || totalSec < 10 || totalSec > 86400) {
            showToast(tr('自定义超时时间需在 10 秒至 86400 秒（1440 分钟）之间', 'Custom timeout must be between 10s and 86400s (1440 min)'));
            return;
          }
          saveCustomTimeoutBtn.disabled = true;
          try {
            await saveSettingPatch(
              { default_timeout_sec: totalSec },
              tr('已保存自定义任务超时时间', 'Saved custom task timeout')
            );
          } finally {
            saveCustomTimeoutBtn.disabled = false;
          }
        };
        saveCustomTimeoutBtn.addEventListener('click', () => {
          void submitCustomTimeout();
        });
        settingTimeoutCustomInput.addEventListener('keydown', e => {
          if (e && e.key === 'Enter') {
            e.preventDefault();
            void submitCustomTimeout();
          }
        });
      }

      if (settingStopHookToggle) {
        settingStopHookToggle.addEventListener('click', async () => {
          const nextVal = settingStopHookToggle.getAttribute('aria-checked') !== 'true';
          setSwitchVisual(settingStopHookToggle, nextVal);
          await saveSettingPatch(
            { stop_hook_enabled: nextVal },
            nextVal
              ? tr('已开启 Stop Hook 防忘交卷提醒', 'Enabled Stop Hook reminder')
              : tr('已关闭 Stop Hook 防忘交卷提醒', 'Disabled Stop Hook reminder')
          );
        });
      }

      if (settingAutoAllowToggle) {
        settingAutoAllowToggle.addEventListener('click', async () => {
          const nextVal = settingAutoAllowToggle.getAttribute('aria-checked') !== 'true';
          setSwitchVisual(settingAutoAllowToggle, nextVal);
          await saveSettingPatch(
            { auto_allow_mcp: nextVal },
            nextVal
              ? tr('已开启本插件 MCP 工具免确认执行', 'Enabled MCP auto-allow')
              : tr('已关闭本插件 MCP 工具免确认执行', 'Disabled MCP auto-allow')
          );
        });
      }

      async function triggerManualUpdateCheck() {
        if (!checkUpdatesBtn) return;
        checkUpdatesBtn.disabled = true;
        checkUpdatesBtn.textContent = tr('正在检查…', 'Checking…');
        try {
          const res = await apiRequest('/api/updates/check', {
            method: 'POST',
            body: {
              force: true,
              ...(updateChannelSelect && updateChannelSelect.value ? { channel: updateChannelSelect.value } : {})
            }
          });
          if (res.update) applyUpdateStatusUi(res.update);
          if (res.update && res.update.status === 'available') {
            showToast(tr('发现新版本 v' + res.update.latest_version + '！', 'New version v' + res.update.latest_version + ' available!'));
          } else if (res.update && res.update.status === 'rate_limited') {
            showToast(isEn() ? 'GitHub API rate limited; try again later' : (res.update.message || 'GitHub API 请求受限，请稍后再试'));
          } else {
            showToast(isEn() ? 'Up to date' : ((res.update && res.update.message) || '当前已是最新版本'));
          }
        } catch (err) {
          showToast(tr('检查更新失败：', 'Update check failed: ') + err.message);
        } finally {
          checkUpdatesBtn.disabled = false;
          checkUpdatesBtn.textContent = tr('↻ 检查更新', '↻ Check Updates');
        }
      }

      if (updateChannelSelect) {
        updateChannelSelect.addEventListener('change', async () => {
          const nextChan = updateChannelSelect.value === 'beta' ? 'beta' : 'stable';
          const saved = await saveSettingPatch(
            { update_channel: nextChan },
            nextChan === 'beta'
              ? tr('已切换至测试版 (Beta) 更新渠道', 'Switched to Beta channel')
              : tr('已切换至稳定版 (Stable) 更新渠道', 'Switched to Stable channel')
          );
          if (saved) {
            await triggerManualUpdateCheck();
          }
        });
      }

      if (autoCheckUpdatesToggle) {
        autoCheckUpdatesToggle.addEventListener('click', async () => {
          const nextVal = autoCheckUpdatesToggle.getAttribute('aria-checked') !== 'true';
          setSwitchVisual(autoCheckUpdatesToggle, nextVal);
          await saveSettingPatch(
            { auto_check_updates: nextVal },
            nextVal ? tr('已开启自动检查更新', 'Enabled auto-check updates') : tr('已关闭自动检查更新', 'Disabled auto-check updates')
          );
        });
      }

      if (autoInstallUpdatesToggle) {
        autoInstallUpdatesToggle.addEventListener('click', async () => {
          const nextVal = autoInstallUpdatesToggle.getAttribute('aria-checked') !== 'true';
          setSwitchVisual(autoInstallUpdatesToggle, nextVal);
          await saveSettingPatch(
            { auto_install_updates: nextVal },
            nextVal ? tr('已开启空闲时自动安装更新', 'Enabled idle auto-install') : tr('已关闭空闲时自动安装更新', 'Disabled idle auto-install')
          );
        });
      }

      if (checkUpdatesBtn) {
        checkUpdatesBtn.addEventListener('click', async () => {
          await triggerManualUpdateCheck();
        });
      }

      async function runInteractiveUpdateInstall() {
        if (installUpdateBtn) installUpdateBtn.disabled = true;
        if (updateBannerActionBtn) updateBannerActionBtn.disabled = true;
        const prevText = installUpdateBtn ? installUpdateBtn.textContent : '';
        if (installUpdateBtn) installUpdateBtn.textContent = tr('正在安装…', 'Installing…');
        if (updateInlineAlert) updateInlineAlert.hidden = true;
        try {
          const expectedVer = currentUpdateSnapshot && currentUpdateSnapshot.latest_version
            ? currentUpdateSnapshot.latest_version
            : undefined;
          const res = await apiRequest('/api/updates/install', {
            method: 'POST',
            body: expectedVer
              ? { expected_version: expectedVer, require_idle: true }
              : { require_idle: true }
          });
          if (res.update) applyUpdateStatusUi(res.update);
          showToast(tr(
            '已更新至 v' + (res.version || expectedVer || '') + '，后台服务即将自动热重载',
            'Updated to v' + (res.version || expectedVer || '') + '; hot-reloading when idle'
          ));
        } catch (err) {
          const localErr = localizeUpdateError(err.message);
          const isBusyErr = /执行中|排队中|排队或执行中|忙碌状态|暂缓热更新|active or queued|busy/i.test(String(err.message || '') + ' ' + localErr);
          showToast(tr('暂未安装更新：', 'Update deferred: ') + localErr, 'error');
          if (updateInlineAlert && updateInlineAlertText) {
            updateInlineAlert.hidden = false;
            updateInlineAlertText.textContent = '⚠️ ' + localErr;
            if (queueIdleUpdateBtn) {
              queueIdleUpdateBtn.hidden = !isBusyErr;
              queueIdleUpdateBtn.textContent = tr('⏱ 任务完成后自动更新本次版本', '⏱ Update Once Tasks Finish');
            }
            if (cancelQueuedUpdateBtn) {
              cancelQueuedUpdateBtn.hidden = true;
            }
          }
        } finally {
          if (installUpdateBtn) {
            installUpdateBtn.disabled = false;
            installUpdateBtn.textContent = prevText || tr('立即更新', 'Install Update');
          }
          if (updateBannerActionBtn) {
            updateBannerActionBtn.disabled = false;
          }
        }
      }

      if (installUpdateBtn) {
        installUpdateBtn.addEventListener('click', async () => {
          await runInteractiveUpdateInstall();
        });
      }

      if (queueIdleUpdateBtn) {
        queueIdleUpdateBtn.addEventListener('click', async () => {
          queueIdleUpdateBtn.disabled = true;
          try {
            const expectedVer = currentUpdateSnapshot && currentUpdateSnapshot.latest_version
              ? currentUpdateSnapshot.latest_version
              : undefined;
            const res = await apiRequest('/api/updates/queue-idle', {
              method: 'POST',
              body: expectedVer ? { expected_version: expectedVer } : {}
            });
            if (res.update) applyUpdateStatusUi(res.update);
            if (res.installed) {
              showToast(tr(
                '队列已空闲，已直接更新至 v' + (res.version || expectedVer || '') + '！',
                'Queue is now idle; updated directly to v' + (res.version || expectedVer || '') + '!'
              ));
            } else {
              showToast(tr(
                '已预约：当前任务完成后将自动安装 v' + (res.queued_for_idle_version || expectedVer || ''),
                'Scheduled: v' + (res.queued_for_idle_version || expectedVer || '') + ' will install once tasks finish'
              ));
            }
          } catch (err) {
            showToast(tr('预约失败：', 'Schedule failed: ') + localizeUpdateError(err.message), 'error');
          } finally {
            queueIdleUpdateBtn.disabled = false;
          }
        });
      }

      if (cancelQueuedUpdateBtn) {
        cancelQueuedUpdateBtn.addEventListener('click', async () => {
          cancelQueuedUpdateBtn.disabled = true;
          try {
            const res = await apiRequest('/api/updates/cancel-queue', { method: 'POST', body: {} });
            if (res.update) applyUpdateStatusUi(res.update);
            if (updateInlineAlert) updateInlineAlert.hidden = true;
            showToast(tr('已取消本次空闲自动更新预约', 'Cancelled scheduled idle update'));
          } catch (err) {
            showToast(localizeUpdateError(err.message), 'error');
          } finally {
            cancelQueuedUpdateBtn.disabled = false;
          }
        });
      }

      if (updateBannerActionBtn) {
        updateBannerActionBtn.addEventListener('click', async () => {
          if (isSidebar && navTabSettings) {
            await navTabSettings.click();
            if (aboutUpdatesCard && typeof aboutUpdatesCard.scrollIntoView === 'function') {
              aboutUpdatesCard.scrollIntoView({ behavior: 'smooth', block: 'start' });
            }
            return;
          }
          if (currentUpdateSnapshot && currentUpdateSnapshot.can_install) {
            await runInteractiveUpdateInstall();
          } else if (currentUpdateSnapshot && typeof currentUpdateSnapshot.release_url === 'string' && /^https:\\/\\/github\\.com\\//i.test(currentUpdateSnapshot.release_url)) {
            if (window.sidecar && typeof window.sidecar.openExternal === 'function') {
              window.sidecar.openExternal(currentUpdateSnapshot.release_url);
            }
          }
        });
      }

      if (updateBannerDismissBtn) {
        updateBannerDismissBtn.addEventListener('click', () => {
          if (currentUpdateSnapshot && currentUpdateSnapshot.latest_version) {
            dismissedUpdateBannerVersion = currentUpdateSnapshot.latest_version;
          }
          if (updateAvailableBanner) {
            updateAvailableBanner.hidden = true;
          }
        });
      }

      for (const extLink of [aboutRepoLink, updateReleaseLink]) {
        if (extLink && window.sidecar && typeof window.sidecar.openExternal === 'function') {
          extLink.addEventListener('click', e => {
            e.preventDefault();
            if (typeof extLink.href === 'string' && /^https:\\/\\/github\\.com\\//i.test(extLink.href.trim())) {
              window.sidecar.openExternal(extLink.href);
            }
          });
        }
      }

      if (copyPairingBtn) {
        copyPairingBtn.addEventListener('click', async () => {
          const currentHostId = getHostConvId();
          if (!currentHostId) return;
          copyPairingBtn.disabled = true;
          try {
            await ensureHostWorkspaceUri();
            const res = await apiRequest('/api/authorize-conversation', {
              method: 'POST',
              body: {
                conversation_id: currentHostId,
                ...(currentHostWorkspaceUri ? { workspace: currentHostWorkspaceUri } : {}),
                client: 'codex',
                make_default: false
              }
            });
            const promptText = pickCodexPairingPrompt(res);
            showPairingSnippet(promptText, 'codex', res);
            const copied = await copyText(promptText);
            showToast(
              copied
                ? tr('已复制！去目标 Codex 聊天粘贴发送即可一对一连通本会话', 'Copied! Paste and send in your Codex chat to pair 1-to-1')
                : tr('已开启本会话授权并在下方展开配对指令，请手动复制发给 Codex', 'Session authorized; copy the pairing prompt below manually')
            );
            await pollStatus({ force: true });
          } catch (err) {
            showToast(tr('生成配对指令失败：', 'Failed to generate pairing prompt: ') + err.message);
          } finally {
            copyPairingBtn.disabled = false;
          }
        });
      }

      if (copyClaudePairingBtn) {
        copyClaudePairingBtn.addEventListener('click', async () => {
          const currentHostId = getHostConvId();
          if (!currentHostId) return;
          copyClaudePairingBtn.disabled = true;
          try {
            await ensureHostWorkspaceUri();
            const res = await apiRequest('/api/authorize-conversation', {
              method: 'POST',
              body: {
                conversation_id: currentHostId,
                ...(currentHostWorkspaceUri ? { workspace: currentHostWorkspaceUri } : {}),
                client: 'claude-code',
                make_default: false
              }
            });
            const promptText = pickClaudePairingPrompt(res);
            showPairingSnippet(promptText, 'claude-code', res);
            const copied = await copyText(promptText);
            showToast(
              copied
                ? tr('已复制！去 Claude Code 粘贴发送即可一对一连通本会话', 'Copied! Paste and send in Claude Code to pair 1-to-1')
                : tr('已开启本会话授权并在下方展开 Claude Code 指令，请手动复制', 'Session authorized; copy the Claude Code prompt below manually')
            );
            await pollStatus({ force: true });
          } catch (err) {
            showToast(tr('生成 Claude Code 指令失败：', 'Failed to generate Claude Code prompt: ') + err.message);
          } finally {
            copyClaudePairingBtn.disabled = false;
          }
        });
      }

      if (onboardCopyCodexBtn && copyPairingBtn) {
        onboardCopyCodexBtn.addEventListener('click', () => {
          copyPairingBtn.click();
        });
      }
      if (onboardCopyClaudeBtn && copyClaudePairingBtn) {
        onboardCopyClaudeBtn.addEventListener('click', () => {
          copyClaudePairingBtn.click();
        });
      }

      if (copyPairingAgainBtn) {
        copyPairingAgainBtn.addEventListener('click', async () => {
          if (!lastCopiedPairingText) return;
          const ok = await copyText(lastCopiedPairingText);
          showToast(
            ok
              ? tr('已复制！去目标聊天粘贴发送即可一对一连通', 'Copied! Paste and send in your target chat to pair 1-to-1')
              : tr('复制受限，请直接选中文本框复制', 'Clipboard unavailable; select text manually')
          );
        });
      }

      if (closePairingBtn) {
        closePairingBtn.addEventListener('click', () => {
          showPairingSnippet('');
        });
      }

      if (editAuxLabelBtn && auxLabelEditor && auxLabelInput && saveAuxLabelBtn && cancelAuxLabelBtn) {
        editAuxLabelBtn.addEventListener('click', e => {
          e.stopPropagation();
          closeAuxMoreMenu();
          if (auxCodexEditor) auxCodexEditor.hidden = true;
          auxLabelEditor.hidden = !auxLabelEditor.hidden;
          if (!auxLabelEditor.hidden) {
            auxLabelInput.value = currentAuxHostLabel || '';
          }
        });
        cancelAuxLabelBtn.addEventListener('click', () => {
          auxLabelEditor.hidden = true;
        });
        saveAuxLabelBtn.addEventListener('click', async () => {
          const currentHostId = getHostConvId();
          if (!currentHostId) return;
          saveAuxLabelBtn.disabled = true;
          try {
            await ensureHostWorkspaceUri();
            const res = await apiRequest('/api/authorize-conversation', {
              method: 'POST',
              body: {
                conversation_id: currentHostId,
                label: auxLabelInput.value.trim(),
                ...(currentHostWorkspaceUri ? { workspace: currentHostWorkspaceUri } : {}),
                make_default: false
              }
            });
            auxLabelEditor.hidden = true;
            if (lastCopiedPairingText) {
              const nextP = lastCopiedPairingTarget === 'claude-code'
                ? pickClaudePairingPrompt(res)
                : pickCodexPairingPrompt(res);
              if (nextP) showPairingSnippet(nextP, lastCopiedPairingTarget, res);
            }
            showToast(tr('已保存当前会话备注', 'Saved session note'));
            await pollStatus({ force: true });
          } catch (err) {
            showToast(tr('保存备注失败：', 'Failed to save note: ') + err.message);
          } finally {
            saveAuxLabelBtn.disabled = false;
          }
        });
      }

      if (editAuxCodexBtn && auxCodexEditor && auxCodexInput && saveAuxCodexBtn && cancelAuxCodexBtn) {
        editAuxCodexBtn.addEventListener('click', e => {
          e.stopPropagation();
          closeAuxMoreMenu();
          if (auxLabelEditor) auxLabelEditor.hidden = true;
          auxCodexEditor.hidden = !auxCodexEditor.hidden;
          if (!auxCodexEditor.hidden) {
            auxCodexInput.value = currentAuxHostCodexId || '';
          }
        });
        cancelAuxCodexBtn.addEventListener('click', () => {
          auxCodexEditor.hidden = true;
        });
        saveAuxCodexBtn.addEventListener('click', async () => {
          const currentHostId = getHostConvId();
          if (!currentHostId) return;
          saveAuxCodexBtn.disabled = true;
          try {
            const trimmedId = auxCodexInput.value.trim();
            const res = await apiRequest('/api/bind-codex-chat', {
              method: 'POST',
              body: {
                conversation_id: currentHostId,
                codex_thread_id: trimmedId || null,
                delivery_mode: trimmedId ? 'auto' : 'poll_only'
              }
            });
            auxCodexEditor.hidden = true;
            if (lastCopiedPairingText) {
              const nextP = pickCodexPairingPrompt(res);
              if (nextP) showPairingSnippet(nextP, 'codex', res);
            }
            showToast(trimmedId ? tr('已配对目标 Codex 会话 ID', 'Paired target Codex thread ID') : tr('已设为仅保存/轮询模式', 'Set to poll-only mode'));
            await pollStatus({ force: true });
          } catch (err) {
            showToast(tr('保存 Codex 配对失败：', 'Failed to save Codex pairing: ') + err.message);
          } finally {
            saveAuxCodexBtn.disabled = false;
          }
        });
      }

      bindCurrentBtn.addEventListener('click', async e => {
        e.stopPropagation();
        closeAuxMoreMenu();
        const currentHostId = getHostConvId();
        if (!currentHostId) return;
        bindCurrentBtn.disabled = true;
        try {
          await ensureHostWorkspaceUri();
          await apiRequest('/api/bind-conversation', {
            method: 'POST',
            body: {
              conversation_id: currentHostId,
              ...(currentHostWorkspaceUri ? { workspace: currentHostWorkspaceUri } : {})
            }
          });
          showToast(tr('已将本对话设为全局默认兜底会话！', 'Set this conversation as global default fallback!'));
          await pollStatus({ force: true });
        } catch (err) {
          showToast(tr('设置默认会话失败：', 'Failed to set default session: ') + err.message);
        } finally {
          bindCurrentBtn.disabled = false;
        }
      });

      unbindBtn.addEventListener('click', async e => {
        e.stopPropagation();
        closeAuxMoreMenu();
        if (auxLabelEditor) auxLabelEditor.hidden = true;
        if (auxCodexEditor) auxCodexEditor.hidden = true;
        unbindBtn.disabled = true;
        try {
          await apiRequest('/api/unbind', {
            method: 'POST',
            body: unbindTargetConvId ? { conversation_id: unbindTargetConvId } : {}
          });
          showPairingSnippet('');
          showToast(tr('已移除本会话收信授权', 'Revoked session authorization'));
          await pollStatus({ force: true });
        } catch (err) {
          showToast(tr('移除授权失败：', 'Failed to revoke authorization: ') + err.message);
        } finally {
          unbindBtn.disabled = false;
        }
      });

      clearAllBindingsBtn.addEventListener('click', async () => {
        if (!confirmClearAllArmed) {
          confirmClearAllArmed = true;
          clearAllBindingsBtn.textContent = tr('再次点击确认全部解绑', 'Click again to confirm unbind all');
          if (confirmClearAllTimer) clearTimeout(confirmClearAllTimer);
          confirmClearAllTimer = setTimeout(() => {
            confirmClearAllArmed = false;
            clearAllBindingsBtn.textContent = tr('全部解绑', 'Unbind All');
          }, 3500);
          return;
        }
        if (confirmClearAllTimer) clearTimeout(confirmClearAllTimer);
        confirmClearAllArmed = false;
        clearAllBindingsBtn.textContent = tr('全部解绑', 'Unbind All');
        clearAllBindingsBtn.disabled = true;
        try {
          await apiRequest('/api/unbind', {
            method: 'POST',
            body: { clear_authorized: true }
          });
          editingSessionLabelConvId = '';
          editingSessionLabelDraft = '';
          editingSessionCodexConvId = '';
          editingSessionCodexDraft = '';
          if (selectedConvFilter) resetArmedClearConfirmations();
          selectedConvFilter = '';
          showPairingSnippet('');
          showToast(tr('已清空全部已绑定与已授权会话', 'Cleared all bound & authorized sessions'));
          await pollStatus({ force: true });
        } catch (err) {
          showToast(tr('全部解绑失败：', 'Unbind all failed: ') + err.message);
        } finally {
          clearAllBindingsBtn.disabled = false;
        }
      });

      if (clearHistoryBtn) {
        clearHistoryBtn.addEventListener('click', async () => {
          if (!confirmClearHistoryArmed) {
            confirmClearHistoryArmed = true;
            clearHistoryBtn.textContent = tr(
              '再次点击确认清理 (' + lastCleanableHistoryCount + ')',
              'Click again to clear (' + lastCleanableHistoryCount + ')'
            );
            if (confirmClearHistoryTimer) clearTimeout(confirmClearHistoryTimer);
            confirmClearHistoryTimer = setTimeout(() => {
              confirmClearHistoryArmed = false;
              clearHistoryBtn.textContent = tr(
                '清理历史已完成记录 (' + lastCleanableHistoryCount + ')',
                'Clear History (' + lastCleanableHistoryCount + ')'
              );
            }, 3500);
            return;
          }
          if (confirmClearHistoryTimer) clearTimeout(confirmClearHistoryTimer);
          confirmClearHistoryArmed = false;
          clearHistoryBtn.disabled = true;
          try {
            const reqBody = selectedConvFilter ? { conversation_id: selectedConvFilter } : {};
            const res = await apiRequest('/api/tasks/clear-history', {
              method: 'POST',
              body: reqBody
            });
            detailEpoch++;
            expandedTaskIds.clear();
            taskDetailCache.clear();
            taskDetailLoading.clear();
            taskDetailFailed.clear();
            expandedAttachmentIds.clear();
            attachmentContentCache.clear();
            showToast(tr(
              '已清理 ' + (res.deleted_count || 0) + ' 条历史已完成/已关闭记录',
              'Cleared ' + (res.deleted_count || 0) + ' historical record(s)'
            ));
            await pollStatus({ force: true });
          } catch (err) {
            showToast(tr('清理历史记录失败：', 'Clear history failed: ') + err.message);
          } finally {
            clearHistoryBtn.disabled = false;
          }
        });
      }

      if (clearNotificationsBtn) {
        clearNotificationsBtn.addEventListener('click', async () => {
          if (!confirmClearNotifsArmed) {
            confirmClearNotifsArmed = true;
            clearNotificationsBtn.textContent = tr(
              '再次点击确认清理 (' + lastProcessedNotifCount + ')',
              'Click again to clear (' + lastProcessedNotifCount + ')'
            );
            if (confirmClearNotifsTimer) clearTimeout(confirmClearNotifsTimer);
            confirmClearNotifsTimer = setTimeout(() => {
              confirmClearNotifsArmed = false;
              clearNotificationsBtn.textContent = tr(
                '清理已处理通知 (' + lastProcessedNotifCount + ')',
                'Clear Processed (' + lastProcessedNotifCount + ')'
              );
            }, 3500);
            return;
          }
          if (confirmClearNotifsTimer) clearTimeout(confirmClearNotifsTimer);
          confirmClearNotifsArmed = false;
          clearNotificationsBtn.disabled = true;
          try {
            const reqBody = selectedConvFilter ? { conversation_id: selectedConvFilter } : {};
            const res = await apiRequest('/api/notifications/clear-processed', {
              method: 'POST',
              body: reqBody
            });
            detailEpoch++;
            expandedNotifIds.clear();
            notifDetailCache.clear();
            notifDetailLoading.clear();
            notifDetailFailed.clear();
            expandedAttachmentIds.clear();
            attachmentContentCache.clear();
            attachmentErrorMap.clear();
            showToast(tr(
              '已清理 ' + (res.deleted_count || 0) + ' 条已处理通知',
              'Cleared ' + (res.deleted_count || 0) + ' processed notification(s)'
            ));
            await pollStatus({ force: true });
          } catch (err) {
            showToast(tr('清理通知失败：', 'Clear notifications failed: ') + err.message);
          } finally {
            clearNotificationsBtn.disabled = false;
          }
        });
      }

      if (clearAsksBtn) {
        clearAsksBtn.addEventListener('click', async () => {
          if (!confirmClearAsksArmed) {
            confirmClearAsksArmed = true;
            clearAsksBtn.textContent = tr(
              '再次点击确认清理 (' + lastCleanableAskCount + ')',
              'Click again to clear (' + lastCleanableAskCount + ')'
            );
            if (confirmClearAsksTimer) clearTimeout(confirmClearAsksTimer);
            confirmClearAsksTimer = setTimeout(() => {
              confirmClearAsksArmed = false;
              clearAsksBtn.textContent = tr(
                '清理已完成委派 (' + lastCleanableAskCount + ')',
                'Clear Delegations (' + lastCleanableAskCount + ')'
              );
            }, 3500);
            return;
          }
          if (confirmClearAsksTimer) clearTimeout(confirmClearAsksTimer);
          confirmClearAsksArmed = false;
          clearAsksBtn.disabled = true;
          try {
            const reqBody = selectedConvFilter ? { conversation_id: selectedConvFilter } : {};
            const res = await apiRequest('/api/asks/clear-history', {
              method: 'POST',
              body: reqBody
            });
            detailEpoch++;
            expandedAskIds.clear();
            askDetailCache.clear();
            askDetailLoading.clear();
            askDetailFailed.clear();
            expandedAttachmentIds.clear();
            attachmentContentCache.clear();
            attachmentErrorMap.clear();
            showToast(tr(
              '已清理 ' + (res.deleted_count || 0) + ' 条委派记录',
              'Cleared ' + (res.deleted_count || 0) + ' delegation record(s)'
            ));
            await pollStatus({ force: true });
          } catch (err) {
            showToast(tr('清理委派记录失败：', 'Clear delegations failed: ') + err.message);
          } finally {
            clearAsksBtn.disabled = false;
          }
        });
      }

      cancelQueuedBtn.addEventListener('click', async () => {
        cancelQueuedBtn.disabled = true;
        try {
          const cancelBody = {
            cancel_all_queued: true,
            reason: isSidebar ? 'Queue cleared from Sidebar Console' : 'Queue cleared from Aux Pane UI'
          };
          const currentHostId = getHostConvId();
          if (isSidebar) {
            if (selectedConvFilter) cancelBody.conversation_id = selectedConvFilter;
          } else if (currentHostId) {
            cancelBody.conversation_id = currentHostId;
          }
          const res = await apiRequest('/api/tasks/cancel', {
            method: 'POST',
            body: cancelBody
          });
          showToast(tr(
            '已清空 ' + (res.cancelled_count || 0) + ' 个排队任务',
            'Cleared ' + (res.cancelled_count || 0) + ' queued task(s)'
          ));
          await pollStatus({ force: true });
        } catch (err) {
          showToast(tr('清空失败：', 'Clear queue failed: ') + err.message);
        } finally {
          cancelQueuedBtn.disabled = false;
        }
      });

      refreshBtn.addEventListener('click', () => {
        void pollStatus({ force: true });
      });

      headerRefreshBtn.addEventListener('click', () => {
        void pollStatus({ force: true });
      });

      for (const tab of filterTabs) {
        tab.addEventListener('click', () => {
          activeFilter = tab.dataset.filter || 'all';
          for (const t of filterTabs) {
            t.setAttribute('aria-selected', t === tab ? 'true' : 'false');
          }
          void pollStatus({ force: true });
        });
      }

      applyStaticLocale();
      if (isSidebar) {
        applySidebarTabVisibility();
        if (activeSidebarTab === 'settings') {
          void loadSettings();
          void loadDoctor();
        }
      }
      void pollStatus();
      setInterval(() => {
        if (!document.hidden) void pollStatus();
      }, 2000);
    })();
  </script>
</body>
</html>`;
}

export function startBridgeWebUi({
  dbPath,
  port = Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || 0),
  token = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '',
  version = '0.5.0-beta.1',
  home = homedir(),
  codexHome,
  claudeConfigPath,
  updateManager = null,
  doctorFn = runBridgeDoctorAsync,
  pingFn = runConnectivityPing,
  onNudgeWorker,
  env = process.env,
  storeOptions = {}
} = {}) {
  if (!Number.isInteger(port) || port < 0 || port > 65535 || (port === 0 && !optionsAllowEphemeral(port, env))) {
    return Promise.resolve({ port: 0, close: async () => {} });
  }
  const preloadJs = findPreloadJs(env);
  const cleanToken = typeof token === 'string' ? token.trim() : '';
  const effectiveStoreOptions = { home, env, ...storeOptions };
  const effectiveUpdateManager = updateManager || createPluginUpdateManager({
    dataDir: dirname(dbPath),
    home,
    codexHome,
    claudeConfigPath,
    dbPath,
    getCurrentVersion: () => version,
    getSettings: () => getBridgeSettings(dbPath),
    isIdleFn: () => isBridgeCompletelyIdle(dbPath, effectiveStoreOptions),
    env
  });

  const isReadMethod = method => method === 'GET' || method === 'HEAD';

  const isPublicPageGet = (req, url) => (
    isReadMethod(req.method)
    && (url.pathname === '/preload.js' || url.pathname === '/' || url.pathname === '/sidebar')
  );

  const isAuthorized = (req, url) => {
    if (isPublicPageGet(req, url)) {
      return true;
    }
    if (!cleanToken) return false;
    const rawHeader = req.headers['x-sidecar-token'];
    const provided = String((Array.isArray(rawHeader) ? rawHeader[0] : rawHeader) || url.searchParams.get('token') || '');
    const a = Buffer.from(provided, 'utf8');
    const b = Buffer.from(cleanToken, 'utf8');
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  };

  const SECURITY_HEADERS = Object.freeze({
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Cross-Origin-Resource-Policy': 'same-origin'
  });

  const sendJson = (res, statusCode, data) => {
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      ...SECURITY_HEADERS
    });
    res.end(JSON.stringify(data));
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');

    if (!isAuthorized(req, url)) {
      sendJson(res, 401, { error: 'unauthorized' });
      return;
    }

    try {
      if (isReadMethod(req.method) && url.pathname === '/preload.js') {
        res.writeHead(200, {
          'Content-Type': 'application/javascript; charset=utf-8',
          ...SECURITY_HEADERS
        });
        res.end(req.method === 'HEAD' ? undefined : preloadJs);
        return;
      }

      if (isReadMethod(req.method) && (url.pathname === '/' || url.pathname === '/sidebar')) {
        const requestedSurface = url.pathname === '/sidebar' || url.searchParams.get('view') === 'sidebar'
          ? 'sidebar'
          : 'aux';
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          ...SECURITY_HEADERS
        });
        res.end(req.method === 'HEAD' ? undefined : renderBridgeAuxPaneHtml({ version, surface: requestedSurface }));
        return;
      }

      if (req.method === 'GET' && (url.pathname === '/api/status' || url.pathname === '/api/state')) {
        const surface = url.searchParams.get('surface') || '';
        const limitParam = url.searchParams.get('limit');
        const defaultLimit = surface === 'sidebar' ? 25 : 15;
        const parsedLimit = limitParam ? Number(limitParam) : defaultLimit;
        const limit = Number.isInteger(parsedLimit) ? Math.min(50, Math.max(1, parsedLimit)) : defaultLimit;
        const statusFilter = url.searchParams.get('status_filter') || 'all';

        if (surface === 'aux') {
          const rawHostConv = url.searchParams.get('host_conversation_id') || '';
          const hostConv = rawHostConv.trim()
            ? normalizeUuid(rawHostConv, 'host_conversation_id')
            : null;
          const rawHostWsUri = url.searchParams.get('host_workspace_uri') || '';
          const hostPassedWs = rawHostWsUri.trim()
            ? parseWorkspaceUris(rawHostWsUri)
            : { workspace_name: null, workspace_path: null };

          const globalMeta = getStatus(
            dbPath,
            { limit: 1, status_filter: statusFilter },
            effectiveStoreOptions
          );
          const auxCachedUpdate = effectiveUpdateManager.getCachedStatus();
          globalMeta.update = auxCachedUpdate;

          const isDefault = Boolean(
            hostConv && globalMeta.conversation_id && hostConv === globalMeta.conversation_id
          );
          const authEntry = hostConv
            ? globalMeta.authorized_conversations.find(c => c.conversation_id === hostConv)
            : null;
          const isAuthorizedConv = Boolean(authEntry);

          let hostTitle = null;
          let hostWsName = null;
          let hostWsPath = null;
          if (hostConv) {
            if (authEntry) {
              hostTitle = authEntry.display_title;
              hostWsName = authEntry.workspace_name || hostPassedWs.workspace_name || null;
              hostWsPath = authEntry.workspace_path || hostPassedWs.workspace_path || null;
            } else {
              const metaMap = resolveConversationMetadata([hostConv], { ...effectiveStoreOptions, dbPath });
              const meta = metaMap.get(hostConv) || { title: null, workspace_name: null, workspace_path: null };
              hostTitle = pickDisplayTitle({ title: meta.title, label: null });
              hostWsName = meta.workspace_name || hostPassedWs.workspace_name || null;
              hostWsPath = meta.workspace_path || hostPassedWs.workspace_path || null;
            }
          }

          const hostLabel = authEntry?.label && authEntry.label !== 'Migrated from prototype'
            ? authEntry.label
            : null;
          const hostCodexId = authEntry?.codex_thread_id || null;
          const hostCodexTitle = authEntry?.codex_thread_title || null;
          const hostCodexMode = authEntry?.codex_delivery_mode || (hostCodexId ? 'auto' : 'poll_only');
          const hostCodexBound = Boolean(authEntry?.codex_bound_at || hostCodexId);
          const hostClientKind = authEntry?.client_kind || (hostCodexId ? 'codex' : null);

          const hostPairingPrompt = hostConv
            ? buildCodexPairingPrompt({
                conversation_id: hostConv,
                title: hostTitle,
                workspace_name: hostWsName,
                workspace_path: hostWsPath,
                label: hostLabel,
                codex_thread_id: hostCodexId,
                codex_thread_title: hostCodexTitle,
                lang: 'zh-CN'
              })
            : null;
          const hostPairingPromptEn = hostConv
            ? buildCodexPairingPrompt({
                conversation_id: hostConv,
                title: hostTitle,
                workspace_name: hostWsName,
                workspace_path: hostWsPath,
                label: hostLabel,
                codex_thread_id: hostCodexId,
                codex_thread_title: hostCodexTitle,
                lang: 'en'
              })
            : null;
          const hostClaudePairingPrompt = hostConv
            ? buildClaudePairingPrompt({
                conversation_id: hostConv,
                title: hostTitle,
                workspace_name: hostWsName,
                workspace_path: hostWsPath,
                label: hostLabel,
                lang: 'zh-CN'
              })
            : null;
          const hostClaudePairingPromptEn = hostConv
            ? buildClaudePairingPrompt({
                conversation_id: hostConv,
                title: hostTitle,
                workspace_name: hostWsName,
                workspace_path: hostWsPath,
                label: hostLabel,
                lang: 'en'
              })
            : null;

          if (hostConv && (isDefault || isAuthorizedConv)) {
            const scoped = getStatus(
              dbPath,
              { limit, status_filter: statusFilter, conversation_id: hostConv },
              effectiveStoreOptions
            );
            const activeOnHost = Number(scoped.queue_counts.queued || 0)
              + Number(scoped.queue_counts.sending || 0)
              + Number(scoped.queue_counts.sent || 0);
            const errorOnHost = Number(scoped.queue_counts.error_states || 0);
            const totalOnHost = activeOnHost
              + errorOnHost
              + Number(scoped.queue_counts.done || 0)
              + Number(scoped.queue_counts.cancelled || 0);
            const notifTotalOnHost = Number(scoped.notification_counts?.total || 0);
            const askTotalOnHost = Number(scoped.ask_counts?.total || 0);
            const showTasks = true;
            const showNotifications = notifTotalOnHost > 0 || Boolean(hostCodexId || hostCodexBound);
            const showAsks = askTotalOnHost > 0;

            sendJson(res, 200, {
              version,
              surface: 'aux',
              ...globalMeta,
              queue_counts: showTasks ? scoped.queue_counts : { ...ZERO_QUEUE_COUNTS },
              notification_counts: showNotifications ? scoped.notification_counts : { ...ZERO_NOTIFICATION_COUNTS },
              recent_notifications: showNotifications ? scoped.recent_notifications : [],
              ask_counts: showAsks ? scoped.ask_counts : { ...ZERO_ASK_COUNTS },
              recent_asks: showAsks ? scoped.recent_asks : [],
              active_task: showTasks ? scoped.active_task : null,
              active_tasks: showTasks ? scoped.active_tasks : [],
              blocking_tasks: showTasks ? scoped.blocking_tasks : [],
              queued_tasks: showTasks ? scoped.queued_tasks : [],
              recent_tasks: showTasks ? scoped.recent_tasks : [],
              host_conversation: {
                conversation_id: hostConv,
                title: hostTitle,
                label: hostLabel,
                workspace_name: hostWsName,
                workspace_path: hostWsPath,
                client_kind: hostClientKind,
                codex_thread_id: hostCodexId,
                codex_thread_title: hostCodexTitle,
                codex_delivery_mode: hostCodexMode,
                codex_bound: hostCodexBound,
                pairing_prompt: hostPairingPrompt,
                pairing_prompt_en: hostPairingPromptEn,
                claude_pairing_prompt: hostClaudePairingPrompt,
                claude_pairing_prompt_en: hostClaudePairingPromptEn,
                is_bound: isDefault,
                is_default: isDefault,
                is_authorized: isAuthorizedConv,
                has_active_tasks: activeOnHost > 0,
                has_error_tasks: errorOnHost > 0,
                history_count: totalOnHost,
                notification_count: notifTotalOnHost,
                ask_count: askTotalOnHost,
                show_tasks: showTasks,
                show_notifications: showNotifications,
                show_asks: showAsks
              }
            });
            return;
          }

          let unboundAskCounts = { ...ZERO_ASK_COUNTS };
          let unboundRecentAsks = [];
          let unboundAskTotal = 0;
          if (hostConv) {
            const unboundScoped = getStatus(
              dbPath,
              { limit, status_filter: statusFilter, conversation_id: hostConv },
              effectiveStoreOptions
            );
            unboundAskTotal = Number(unboundScoped.ask_counts?.total || 0);
            if (unboundAskTotal > 0) {
              unboundAskCounts = unboundScoped.ask_counts;
              unboundRecentAsks = unboundScoped.recent_asks;
            }
          }

          sendJson(res, 200, {
            version,
            surface: 'aux',
            ...globalMeta,
            queue_counts: { ...ZERO_QUEUE_COUNTS },
            notification_counts: { ...ZERO_NOTIFICATION_COUNTS },
            recent_notifications: [],
            ask_counts: unboundAskCounts,
            recent_asks: unboundRecentAsks,
            active_task: null,
            active_tasks: [],
            blocking_tasks: [],
            queued_tasks: [],
            recent_tasks: [],
            host_conversation: {
              conversation_id: hostConv,
              title: hostTitle,
              label: hostLabel,
              workspace_name: hostWsName,
              workspace_path: hostWsPath,
              client_kind: null,
              codex_thread_id: null,
              codex_thread_title: null,
              codex_delivery_mode: 'poll_only',
              codex_bound: false,
              pairing_prompt: hostPairingPrompt,
              pairing_prompt_en: hostPairingPromptEn,
              claude_pairing_prompt: hostClaudePairingPrompt,
              claude_pairing_prompt_en: hostClaudePairingPromptEn,
              is_bound: false,
              is_default: false,
              is_authorized: false,
              has_active_tasks: false,
              has_error_tasks: false,
              history_count: 0,
              notification_count: 0,
              ask_count: unboundAskTotal,
              show_tasks: false,
              show_notifications: false,
              show_asks: unboundAskTotal > 0
            }
          });
          return;
        }

        const rawFilterConv = url.searchParams.get('conversation_id') || '';
        const filterConv = rawFilterConv.trim()
          ? normalizeUuid(rawFilterConv, 'conversation_id')
          : undefined;

        const status = getStatus(
          dbPath,
          {
            limit,
            status_filter: statusFilter,
            ...(filterConv ? { conversation_id: filterConv } : {})
          },
          effectiveStoreOptions
        );
        const cachedUpdate = effectiveUpdateManager.getCachedStatus();
        sendJson(res, 200, {
          version,
          surface: surface === 'sidebar' ? 'sidebar' : 'global',
          filter_conversation_id: filterConv || null,
          update_available: cachedUpdate.status === 'available',
          latest_version: cachedUpdate.latest_version || version,
          update: cachedUpdate,
          ...status
        });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/doctor') {
        const report = await doctorFn({
          home,
          codexHome: codexHome || effectiveStoreOptions.codexHome,
          codexSqliteHome: effectiveStoreOptions.codexSqliteHome,
          claudeConfigPath: claudeConfigPath || effectiveStoreOptions.claudeConfigPath,
          dbPath,
          version,
          env,
          storeOptions: effectiveStoreOptions
        });
        sendJson(res, 200, report);
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/ping') {
        const body = await readJsonBody(req);
        if (
          body.conversation_id !== undefined
          && body.conversation_id !== null
          && body.conversation_id !== ''
        ) {
          normalizeUuid(body.conversation_id, 'conversation_id');
        }
        const pingReport = await pingFn({
          home,
          codexHome: codexHome || effectiveStoreOptions.codexHome,
          codexSqliteHome: effectiveStoreOptions.codexSqliteHome,
          claudeConfigPath: claudeConfigPath || effectiveStoreOptions.claudeConfigPath,
          dbPath,
          conversation_id: body.conversation_id,
          inSidecarProcess: true,
          env
        });
        sendJson(res, 200, pingReport);
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/attachment') {
        const attId = url.searchParams.get('id') || url.searchParams.get('attachment_id') || '';
        const rawMaxBytes = url.searchParams.get('max_bytes');
        const attData = getAttachmentContent(dbPath, {
          id: attId,
          ...(rawMaxBytes !== null && rawMaxBytes !== '' ? { max_bytes: rawMaxBytes } : {})
        });
        sendJson(res, 200, attData);
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/settings') {
        sendJson(res, 200, {
          settings: getBridgeSettings(dbPath),
          update: effectiveUpdateManager.getCachedStatus()
        });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/settings') {
        const body = await readJsonBody(req);
        const settings = updateBridgeSettings(dbPath, body);
        if (body.auto_allow_mcp !== undefined) {
          syncAutoAllowMcpSetting({
            home,
            dbPath,
            enabled: settings.auto_allow_mcp,
            env
          });
        }
        sendJson(res, 200, {
          settings,
          update: effectiveUpdateManager.getCachedStatus()
        });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/updates/check') {
        const body = await readJsonBody(req);
        const update = await effectiveUpdateManager.checkNow({
          channel: body.channel,
          force: body.force !== false
        });
        sendJson(res, 200, { update });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/updates/install') {
        const body = await readJsonBody(req);
        try {
          const result = await effectiveUpdateManager.installUpdate({
            expectedVersion: body.expected_version,
            requireIdle: body.require_idle !== false
          });
          sendJson(res, 200, {
            ...result,
            update: effectiveUpdateManager.getCachedStatus()
          });
        } catch (err) {
          if (err?.code === 'UPDATE_BUSY') {
            try {
              const st = getStatus(dbPath, { limit: 1 }, effectiveStoreOptions);
              const runCount = Number(st?.queue_counts?.sending || 0) + Number(st?.queue_counts?.sent || 0) + Number(st?.ask_counts?.running || 0);
              const qCount = Number(st?.queue_counts?.queued || 0);
              const detailParts = [];
              if (runCount > 0) detailParts.push(`${runCount} 个执行中`);
              if (qCount > 0) detailParts.push(`${qCount} 个排队中`);
              if (detailParts.length > 0) {
                throw new BridgeError(
                  `当前仍有 ${detailParts.join('、')}桥接任务，为避免打断任务已暂缓热更新`,
                  'UPDATE_BUSY'
                );
              }
            } catch (enriched) {
              if (enriched?.code === 'UPDATE_BUSY') throw enriched;
            }
          }
          throw err;
        }
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/updates/queue-idle') {
        const body = await readJsonBody(req);
        if (typeof effectiveUpdateManager.queueInstallWhenIdle !== 'function') {
          throw new BridgeError('当前运行环境不支持单次空闲预约更新', 'UNSUPPORTED');
        }
        const out = await effectiveUpdateManager.queueInstallWhenIdle({
          expectedVersion: body.expected_version
        });
        sendJson(res, 200, {
          ...out,
          update: effectiveUpdateManager.getCachedStatus()
        });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/updates/cancel-queue') {
        if (typeof effectiveUpdateManager.cancelQueuedInstall === 'function') {
          effectiveUpdateManager.cancelQueuedInstall();
        }
        sendJson(res, 200, {
          queued: false,
          update: effectiveUpdateManager.getCachedStatus()
        });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/tasks/detail') {
        const taskId = url.searchParams.get('task_id') || '';
        const detail = getTaskDetail(dbPath, taskId, effectiveStoreOptions);
        sendJson(res, 200, detail);
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/asks/detail') {
        const askId = url.searchParams.get('ask_id') || '';
        const detail = getAskDetail(dbPath, askId, effectiveStoreOptions);
        sendJson(res, 200, detail);
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/asks/clear-history') {
        const body = await readJsonBody(req);
        const out = clearCodexAsks(
          dbPath,
          {
            conversation_id: body.conversation_id,
            only_done: Boolean(body.only_done)
          },
          effectiveStoreOptions
        );
        sendJson(res, 200, out);
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/notifications/detail') {
        const msgId = url.searchParams.get('message_id') || url.searchParams.get('notification_id') || '';
        const detail = await getNotification(dbPath, { message_id: msgId }, effectiveStoreOptions);
        sendJson(res, 200, detail);
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/bind-codex-chat') {
        const body = await readJsonBody(req);
        const out = bindCodexChat(
          dbPath,
          {
            conversation_id: body.conversation_id,
            codex_thread_id: body.codex_thread_id,
            delivery_mode: body.delivery_mode,
            codex_title: body.codex_title,
            codex_cwd: body.codex_cwd,
            ...(body.client !== undefined ? { client: body.client } : {})
          },
          effectiveStoreOptions
        );
        sendJson(res, 200, out);
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/notifications/clear-processed') {
        const body = await readJsonBody(req);
        const out = clearProcessedNotifications(
          dbPath,
          { conversation_id: body.conversation_id },
          effectiveStoreOptions
        );
        sendJson(res, 200, out);
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/bind-code') {
        await readJsonBody(req);
        const created = createBindCommand(dbPath, effectiveStoreOptions);
        sendJson(res, 200, created);
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/authorize-conversation') {
        const body = await readJsonBody(req);
        const makeDefault = Boolean(body.make_default);
        const out = authorizeConversation(
          dbPath,
          body.conversation_id,
          {
            label: body.label,
            workspace: body.workspace,
            ...(body.client !== undefined ? { client: body.client } : {}),
            makeDefault,
            ...effectiveStoreOptions
          }
        );
        if (makeDefault) onNudgeWorker?.();
        sendJson(res, 200, out);
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/bind-conversation') {
        const body = await readJsonBody(req);
        const bound = bindConversationDirect(
          dbPath,
          body.conversation_id,
          {
            label: body.label,
            workspace: body.workspace,
            ...(body.client !== undefined ? { client: body.client } : {}),
            ...effectiveStoreOptions
          }
        );
        onNudgeWorker?.();
        sendJson(res, 200, bound);
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/unbind') {
        const body = await readJsonBody(req);
        const out = unbindConversation(
          dbPath,
          {
            conversationId: body.conversation_id,
            clearAuthorized: Boolean(body.clear_authorized)
          },
          effectiveStoreOptions
        );
        if (out.cancelled_count > 0) onNudgeWorker?.();
        sendJson(res, 200, out);
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/tasks/cancel') {
        const body = await readJsonBody(req);
        const out = cancelTask(
          dbPath,
          {
            task_id: body.task_id,
            cancel_all_queued: Boolean(body.cancel_all_queued),
            conversation_id: body.conversation_id,
            reason: body.reason
          },
          effectiveStoreOptions
        );
        onNudgeWorker?.();
        sendJson(res, 200, out);
        return;
      }

      if (req.method === 'POST' && (url.pathname === '/api/tasks/clear-history' || url.pathname === '/api/clear-history')) {
        const body = await readJsonBody(req);
        const out = url.pathname === '/api/clear-history'
          ? clearHistory(
              dbPath,
              {
                conversation_id: body.conversation_id,
                only_done: Boolean(body.only_done),
                include_asks: body.include_asks !== false
              },
              effectiveStoreOptions
            )
          : clearHistoryTasks(
              dbPath,
              {
                conversation_id: body.conversation_id,
                only_done: Boolean(body.only_done),
                include_asks: Boolean(body.include_asks)
              },
              effectiveStoreOptions
            );
        sendJson(res, 200, out);
        return;
      }

      if (req.method === 'POST' && url.pathname === '/_sidecar/get-conversation-metadata') {
        const body = await readJsonBody(req);
        const metadata = await fetchConversationMetadata(body?.conversationId, env);
        sendJson(res, 200, metadata);
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      const status = err?.code === 'UNKNOWN_ATTACHMENT' || err?.code === 'UNKNOWN_ASK'
        ? 404
        : (err?.isBridgeError ? 400 : 500);
      sendJson(res, status, { error: err?.message || 'Internal server error', ...(err?.code ? { code: err.code } : {}) });
    }
  });

  return new Promise((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise);
    server.listen(port, '127.0.0.1', () => {
      const addr = server.address();
      const boundPort = typeof addr === 'object' && addr ? addr.port : port;
      resolvePromise({
        port: boundPort,
        close: () => new Promise(done => server.close(() => done()))
      });
    });
  });
}

function optionsAllowEphemeral(port, env) {
  return port === 0 && env?.AGY_CODEX_BRIDGE_TEST_EPHEMERAL_PORT === '1';
}
