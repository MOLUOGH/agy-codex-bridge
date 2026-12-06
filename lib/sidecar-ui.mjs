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
import { runBridgeDoctor } from './doctor.mjs';
import { syncAutoAllowMcpSetting } from './installer.mjs';
import {
  BridgeError,
  authorizeConversation,
  bindCodexChat,
  bindConversationDirect,
  buildCodexPairingPrompt,
  cancelTask,
  clearHistoryTasks,
  clearProcessedNotifications,
  createBindCommand,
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

export function renderBridgeSidebarHtml({ version = '0.4.0' } = {}) {
  return renderBridgeAuxPaneHtml({ version, surface: 'sidebar' });
}

export function renderBridgeAuxPaneHtml({ version = '0.4.0', surface = 'aux' } = {}) {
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
      color-scheme: light dark;
    }
    * { box-sizing: border-box; }
    [hidden] { display: none !important; }
    body {
      margin: 0;
      padding: 0;
      background: var(--background, #fafafa);
      color: var(--foreground, #1f2328);
      font: 13px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    .ptmod-codex-bridge-wrap {
      display: flex;
      flex-direction: column;
      gap: 12px;
      max-width: 680px;
      margin: 0 auto;
      padding: 14px;
    }
    html[data-surface="sidebar"] .ptmod-codex-bridge-wrap {
      max-width: 1060px;
      gap: 16px;
      padding: 20px 24px;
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
      color: var(--muted-foreground, #667085);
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
      color: var(--foreground, #1f2328);
      word-break: break-word;
    }
    .ptmod-codex-bridge-conv-uuid {
      font: 11px/1.4 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      color: var(--muted-foreground, #667085);
      word-break: break-all;
      user-select: all;
    }
    .ptmod-codex-bridge-conv-desc {
      margin: 0;
      font-size: 11.5px;
      line-height: 1.45;
      color: var(--muted-foreground, #667085);
    }
    .ptmod-codex-bridge-hint-box {
      border: 1px dashed var(--border, rgba(127, 127, 127, 0.28));
      border-radius: 9px;
      padding: 8px 10px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
      background: rgba(127, 127, 127, 0.04);
    }
    .ptmod-codex-bridge-mono {
      font: 11px/1.48 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      padding: 9px 11px;
      border-radius: 8px;
      background: var(--secondary, rgba(127, 127, 127, 0.1));
      color: var(--foreground, #1f2328);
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
      color: var(--foreground, #1f2328);
      border-color: var(--border, rgba(127, 127, 127, 0.18));
    }
    button.ptmod-codex-bridge-btn.accent {
      background: rgba(59, 130, 246, 0.15);
      color: color-mix(in srgb, #3b82f6 72%, var(--foreground, #1f2328));
      border-color: rgba(59, 130, 246, 0.36);
    }
    button.ptmod-codex-bridge-btn.danger {
      background: rgba(239, 68, 68, 0.14);
      color: color-mix(in srgb, #ef4444 76%, var(--foreground, #1f2328));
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
      color: var(--foreground, #1f2328);
    }
    .ptmod-codex-bridge-pill[data-status="done"],
    .ptmod-codex-bridge-pill[data-status="processed_by_codex"],
    .ptmod-codex-bridge-pill[data-tone="success"] {
      background: rgba(34, 197, 94, 0.15);
      color: color-mix(in srgb, #16a34a 72%, var(--foreground, #1f2328));
    }
    .ptmod-codex-bridge-pill[data-status="queued"],
    .ptmod-codex-bridge-pill[data-status="saved"],
    .ptmod-codex-bridge-pill[data-tone="info"] {
      background: rgba(59, 130, 246, 0.16);
      color: color-mix(in srgb, #3b82f6 72%, var(--foreground, #1f2328));
    }
    .ptmod-codex-bridge-pill[data-status="sending"],
    .ptmod-codex-bridge-pill[data-status="sent"],
    .ptmod-codex-bridge-pill[data-status="delivered_to_chat"],
    .ptmod-codex-bridge-pill[data-tone="warning"] {
      background: rgba(245, 158, 11, 0.16);
      color: color-mix(in srgb, #d97706 74%, var(--foreground, #1f2328));
    }
    .ptmod-codex-bridge-pill[data-status="cancelled"],
    .ptmod-codex-bridge-pill[data-tone="muted"] {
      background: rgba(127, 127, 127, 0.16);
      color: var(--muted-foreground, #667085);
    }
    .ptmod-codex-bridge-pill[data-status="send_failed"],
    .ptmod-codex-bridge-pill[data-status="delivery_unknown"],
    .ptmod-codex-bridge-pill[data-status="result_timeout"],
    .ptmod-codex-bridge-pill[data-tone="danger"] {
      background: rgba(239, 68, 68, 0.15);
      color: color-mix(in srgb, #ef4444 76%, var(--foreground, #1f2328));
    }
    .ptmod-codex-bridge-session-list {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .ptmod-codex-bridge-session-item {
      border: 1px solid var(--border, rgba(127, 127, 127, 0.2));
      border-radius: 10px;
      padding: 10px 12px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
      background: var(--background, rgba(127, 127, 127, 0.02));
    }
    .ptmod-codex-bridge-session-item[data-default="true"] {
      border-color: rgba(22, 163, 74, 0.42);
      background: rgba(22, 163, 74, 0.04);
    }
    .ptmod-codex-bridge-session-main {
      display: flex;
      flex-direction: column;
      gap: 4px;
      min-width: 200px;
      flex: 1 1 260px;
    }
    .ptmod-codex-bridge-stats {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 8px;
    }
    @media (max-width: 420px) {
      .ptmod-codex-bridge-stats {
        grid-template-columns: repeat(2, minmax(0, 1fr));
      }
    }
    .ptmod-codex-bridge-stat {
      padding: 8px 10px;
      border-radius: 8px;
      background: var(--secondary, rgba(127, 127, 127, 0.08));
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .ptmod-codex-bridge-stat-num {
      font-size: 15px;
      font-weight: 600;
      font-variant-numeric: tabular-nums;
    }
    .ptmod-codex-bridge-stat-label {
      font-size: 11px;
      color: var(--muted-foreground, #667085);
    }
    .ptmod-codex-bridge-tabs {
      display: flex;
      gap: 6px;
      flex-wrap: wrap;
    }
    .ptmod-codex-bridge-tab {
      appearance: none;
      border: 1px solid var(--border, rgba(127, 127, 127, 0.2));
      background: transparent;
      color: var(--muted-foreground, #667085);
      padding: 4px 10px;
      border-radius: 999px;
      font-size: 11px;
      cursor: pointer;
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
      color: var(--foreground, #1f2328);
      word-break: break-word;
    }
    .ptmod-codex-bridge-task-progress {
      margin: 0;
      font-size: 11.5px;
      line-height: 1.4;
      color: color-mix(in srgb, #3b82f6 72%, var(--foreground, #1f2328));
      word-break: break-word;
    }
    .ptmod-codex-bridge-task-sub {
      margin: 0;
      font-size: 11px;
      line-height: 1.4;
      color: var(--muted-foreground, #667085);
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
      color: var(--foreground, #1f2328);
      font: 11.5px/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      white-space: pre-wrap;
      word-break: break-word;
      max-height: 280px;
      overflow: auto;
      user-select: text;
    }
    .ptmod-codex-bridge-empty {
      padding: 16px 8px;
      text-align: center;
      font-size: 12px;
      color: var(--muted-foreground, #667085);
    }
    .ptmod-codex-bridge-toast {
      font-size: 11px;
      color: color-mix(in srgb, #3b82f6 72%, var(--foreground, #1f2328));
      min-height: 16px;
    }
    .ptmod-codex-bridge-input {
      font: inherit;
      font-size: 12px;
      padding: 4px 8px;
      border-radius: 6px;
      border: 1px solid var(--border, rgba(127, 127, 127, 0.3));
      background: var(--background, #ffffff);
      color: var(--foreground, #1f2328);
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
      color: var(--muted-foreground, #667085);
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
      background: var(--popover, var(--card, #1f2328));
      color: var(--popover-foreground, var(--foreground, #f8fafc));
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.24);
      font-size: 11.5px;
      line-height: 1.5;
      word-break: break-word;
      white-space: normal;
    }
    @media (prefers-color-scheme: light) {
      .ptmod-codex-bridge-popover {
        background: var(--popover, #ffffff);
        color: var(--popover-foreground, #1f2328);
        box-shadow: 0 8px 24px rgba(15, 23, 42, 0.14);
      }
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
      color: var(--muted-foreground, #667085);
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
      color: var(--foreground, #1f2328);
    }
    .ptmod-codex-bridge-setting-desc {
      font-size: 11.5px;
      line-height: 1.45;
      color: var(--muted-foreground, #667085);
    }
    .ptmod-codex-bridge-select {
      font: inherit;
      font-size: 12px;
      padding: 5px 10px;
      border-radius: 8px;
      border: 1px solid var(--border, rgba(127, 127, 127, 0.28));
      background: var(--secondary, rgba(127, 127, 127, 0.12));
      color: var(--foreground, #1f2328);
      min-width: 148px;
      cursor: pointer;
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
      color: var(--foreground, #1f2328);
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
      color: var(--foreground, #1f2328);
    }
    .ptmod-codex-bridge-onboard-step-desc {
      margin: 0;
      font-size: 11px;
      line-height: 1.45;
      color: var(--muted-foreground, #667085);
    }
  </style>
</head>
<body>
  <div class="ptmod-codex-bridge-wrap" data-testid="codex-bridge-root">
    <section class="ptmod-codex-bridge-card">
      <div class="ptmod-codex-bridge-row">
        <div class="ptmod-codex-bridge-badge">
          <span class="ptmod-codex-bridge-dot" id="status-dot"></span>
          <span id="status-headline">Codex Bridge v${safeVersion}</span>
          <span class="ptmod-codex-bridge-pill" id="surface-pill" data-tone="muted">${safeSurface === 'sidebar' ? '全局控制台' : '当前对话'}</span>
        </div>
        <div class="ptmod-codex-bridge-actions">
          <div class="ptmod-codex-bridge-nav-tabs" id="sidebar-nav-tabs" role="tablist" ${safeSurface === 'sidebar' ? '' : 'hidden'}>
            <button type="button" class="ptmod-codex-bridge-nav-tab" role="tab" id="nav-tab-console" data-testid="nav-tab-console" aria-selected="true">控制台</button>
            <button type="button" class="ptmod-codex-bridge-nav-tab" role="tab" id="nav-tab-settings" data-testid="nav-tab-settings" aria-selected="false">
              <span>设置</span>
              <span class="ptmod-codex-bridge-update-dot" id="settings-update-dot" hidden></span>
            </button>
          </div>
          <span class="ptmod-codex-bridge-meta" id="heartbeat-text">正在连接…</span>
          <button type="button" class="ptmod-codex-bridge-btn secondary small" id="header-refresh-btn" ${safeSurface === 'sidebar' ? '' : 'hidden'}>刷新</button>
        </div>
      </div>

      <div class="ptmod-codex-bridge-conv-card" id="aux-conv-box" ${safeSurface === 'sidebar' ? 'hidden' : ''}>
        <div class="ptmod-codex-bridge-row">
          <div class="ptmod-codex-bridge-actions">
            <span class="ptmod-codex-bridge-conv-title" id="bound-conv-title">正在读取当前对话状态…</span>
            <span class="ptmod-codex-bridge-pill" id="bound-conv-label" data-tone="muted" hidden></span>
            <span class="ptmod-codex-bridge-pill" id="bound-conv-workspace" data-tone="info" hidden></span>
            <span class="ptmod-codex-bridge-pill" id="bound-conv-codex" data-tone="info" hidden></span>
          </div>
          <div class="ptmod-codex-bridge-ctrl-group">
            <span class="ptmod-codex-bridge-pill" id="bound-conv-badge" data-tone="muted">检查中</span>
            <button type="button" class="ptmod-codex-bridge-help-btn" id="auth-badge-help-btn" data-testid="auth-badge-help-btn" aria-label="会话授权白名单说明">?</button>
          </div>
        </div>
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
        <div class="ptmod-codex-bridge-conv-uuid" id="bound-conv-uuid" hidden></div>
        <p class="ptmod-codex-bridge-conv-desc" id="bound-conv-desc" hidden></p>
      </div>

      <div class="ptmod-codex-bridge-actions" id="top-actions" ${safeSurface === 'sidebar' ? 'hidden' : ''}>
        <button type="button" class="ptmod-codex-bridge-btn" id="copy-pairing-btn" data-testid="copy-pairing-btn" hidden>复制指令发给 Codex</button>
        <button type="button" class="ptmod-codex-bridge-btn secondary" id="edit-aux-label-btn" data-testid="edit-aux-label-btn" hidden>备注</button>
        <button type="button" class="ptmod-codex-bridge-btn secondary" id="edit-aux-codex-btn" data-testid="edit-aux-codex-btn" hidden>配对 Codex ID</button>
        <span class="ptmod-codex-bridge-ctrl-group" id="unbind-group" hidden>
          <button type="button" class="ptmod-codex-bridge-btn danger" id="unbind-btn">移除本会话授权</button>
          <button type="button" class="ptmod-codex-bridge-help-btn" id="unbind-help-btn" data-testid="unbind-help-btn" aria-label="移除本会话授权说明">?</button>
        </span>
        <span class="ptmod-codex-bridge-ctrl-group" id="bind-default-group" hidden>
          <button type="button" class="ptmod-codex-bridge-btn secondary" id="bind-current-btn" data-testid="bind-current-btn">设为默认绑定会话</button>
          <button type="button" class="ptmod-codex-bridge-help-btn" id="default-help-btn" data-testid="default-help-btn" aria-label="设为默认绑定会话说明">?</button>
        </span>
      </div>

      <div id="pairing-panel" hidden>
        <div class="ptmod-codex-bridge-row" style="margin-bottom:4px;">
          <span class="ptmod-codex-bridge-meta">把以下指令粘贴发送给目标 Codex 聊天，即可一对一连通本会话（无需改动全局默认 ★）：</span>
          <div class="ptmod-codex-bridge-actions">
            <button type="button" class="ptmod-codex-bridge-btn secondary small" id="copy-pairing-again-btn">再次复制</button>
            <button type="button" class="ptmod-codex-bridge-btn secondary small" id="close-pairing-btn">收起</button>
          </div>
        </div>
        <div class="ptmod-codex-bridge-mono" id="pairing-box"></div>
        <p class="ptmod-codex-bridge-conv-desc" id="pairing-first-run-tip" style="margin-top:6px;">提示：首次安装插件后，请在 Codex 中新建一条对话（或重开 Codex）以加载刚写入 config.toml 的 codex_bridge 工具。</p>
      </div>

      <div class="ptmod-codex-bridge-toast" id="feedback-toast" hidden></div>
    </section>

    <section class="ptmod-codex-bridge-card ptmod-codex-bridge-onboard-card" id="onboarding-guide-card" data-testid="onboarding-guide-card" hidden>
      <div class="ptmod-codex-bridge-row">
        <div class="ptmod-codex-bridge-actions">
          <h2 class="ptmod-codex-bridge-section-title">3 步快速开启一对一双向桥接</h2>
          <span class="ptmod-codex-bridge-pill" data-tone="info">首次使用引导</span>
        </div>
        <span class="ptmod-codex-bridge-meta">零轮询空闲唤醒 · 免改全局默认</span>
      </div>
      <svg class="ptmod-codex-bridge-onboard-svg" viewBox="0 0 540 84" role="img" aria-label="三步快速配对引导图">
        <line x1="112" y1="38" x2="228" y2="38" stroke="#64748b" stroke-opacity="0.28" stroke-width="2" />
        <line class="ptmod-codex-bridge-flow-line" x1="112" y1="38" x2="228" y2="38" stroke="#3b82f6" stroke-width="2.2" stroke-linecap="round" />
        <line x1="312" y1="38" x2="428" y2="38" stroke="#64748b" stroke-opacity="0.28" stroke-width="2" />
        <line class="ptmod-codex-bridge-flow-line" x1="312" y1="38" x2="428" y2="38" stroke="#0ea5e9" stroke-width="2.2" stroke-linecap="round" />

        <g transform="translate(70, 38)">
          <circle r="22" fill="#16a34a" fill-opacity="0.16" stroke="#16a34a" stroke-width="1.6" />
          <path d="M-7 0.5 L-2 5.5 L8 -5" fill="none" stroke="#16a34a" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" />
          <text x="0" y="34" text-anchor="middle" fill="#64748b" font-size="10.5" font-weight="600">① 配置就绪 ✓</text>
        </g>

        <g transform="translate(270, 38)">
          <circle class="ptmod-codex-bridge-pulse-ring" r="25" fill="none" stroke="#2563eb" stroke-width="1.6" />
          <circle r="21" fill="#2563eb" fill-opacity="0.16" stroke="#2563eb" stroke-width="1.6" />
          <rect x="-7" y="-8" width="11" height="13" rx="2" fill="none" stroke="#3b82f6" stroke-width="1.8" />
          <path d="M-3 -4 H7 V8 H-3" fill="none" stroke="#3b82f6" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
          <text x="0" y="34" text-anchor="middle" fill="#3b82f6" font-size="10.5" font-weight="600">② 复制配对指令</text>
        </g>

        <g transform="translate(470, 38)">
          <circle class="ptmod-codex-bridge-pulse-ring" r="25" fill="none" stroke="#0ea5e9" stroke-width="1.4" />
          <circle r="21" fill="#0ea5e9" fill-opacity="0.15" stroke="#0ea5e9" stroke-width="1.6" />
          <path d="M-8 -6 H8 V5 H-2 L-7 9 V5 H-8 Z" fill="none" stroke="#0ea5e9" stroke-width="1.8" stroke-linejoin="round" />
          <path d="M0 -3.5 V2.5 M-3 -0.5 H3" fill="none" stroke="#0ea5e9" stroke-width="1.8" stroke-linecap="round" />
          <text x="0" y="34" text-anchor="middle" fill="#0ea5e9" font-size="10.5" font-weight="600">③ Codex 新建发送</text>
        </g>
      </svg>
      <div class="ptmod-codex-bridge-onboard-steps">
        <div class="ptmod-codex-bridge-onboard-step">
          <span class="ptmod-codex-bridge-onboard-step-title">① 双端配置已就绪 ✓</span>
          <p class="ptmod-codex-bridge-onboard-step-desc">Antigravity 插件与 Codex MCP 工具已自动注册完毕。</p>
        </div>
        <div class="ptmod-codex-bridge-onboard-step">
          <span class="ptmod-codex-bridge-onboard-step-title">② 在目标对话点「复制指令发给 Codex」</span>
          <p class="ptmod-codex-bridge-onboard-step-desc">在任意对话右上角「+ -> Codex Bridge」点击蓝色主按钮，自动开启本会话白名单。</p>
        </div>
        <div class="ptmod-codex-bridge-onboard-step">
          <span class="ptmod-codex-bridge-onboard-step-title">③ 去 Codex 点「新建对话」粘贴发送</span>
          <p class="ptmod-codex-bridge-onboard-step-desc">首次安装插件后，请在 Codex 中新建一条对话（或重开 Codex）以加载刚写入 config.toml 的 codex_bridge 工具。</p>
        </div>
      </div>
    </section>

    <section class="ptmod-codex-bridge-card" id="sidebar-sessions-section" data-testid="sidebar-sessions-section" ${safeSurface === 'sidebar' ? '' : 'hidden'}>
      <div class="ptmod-codex-bridge-row">
        <div class="ptmod-codex-bridge-actions">
          <h2 class="ptmod-codex-bridge-section-title">已绑定与已授权会话</h2>
          <button type="button" class="ptmod-codex-bridge-help-btn" id="sessions-help-btn" data-testid="sessions-help-btn" aria-label="会话授权白名单说明">?</button>
          <span class="ptmod-codex-bridge-meta" id="authorized-count-text">0 个会话</span>
        </div>
        <button type="button" class="ptmod-codex-bridge-btn danger small" id="clear-all-bindings-btn" hidden>全部解绑</button>
      </div>
      <div class="ptmod-codex-bridge-session-list" id="authorized-conv-list" data-testid="authorized-conv-list"></div>
    </section>

    <section class="ptmod-codex-bridge-card" id="task-section" data-testid="task-section" ${safeSurface === 'sidebar' ? '' : 'hidden'}>
      <div class="ptmod-codex-bridge-row">
        <h2 class="ptmod-codex-bridge-section-title" id="task-section-title">${safeSurface === 'sidebar' ? '全局任务队列与历史记录' : '本对话任务队列与记录'}</h2>
        <div class="ptmod-codex-bridge-actions">
          <button type="button" class="ptmod-codex-bridge-btn secondary small" id="clear-history-btn" data-testid="clear-history-btn" hidden>清理历史已完成记录</button>
          <button type="button" class="ptmod-codex-bridge-btn danger small" id="cancel-queued-btn" hidden>清空排队</button>
          <button type="button" class="ptmod-codex-bridge-btn secondary small" id="refresh-btn">刷新</button>
        </div>
      </div>

      <div class="ptmod-codex-bridge-tabs" id="conv-scope-bar" ${safeSurface === 'sidebar' ? '' : 'hidden'}></div>

      <div class="ptmod-codex-bridge-stats">
        <div class="ptmod-codex-bridge-stat">
          <span class="ptmod-codex-bridge-stat-num" id="count-queued">0</span>
          <span class="ptmod-codex-bridge-stat-label">排队中</span>
        </div>
        <div class="ptmod-codex-bridge-stat">
          <span class="ptmod-codex-bridge-stat-num" id="count-active">0</span>
          <span class="ptmod-codex-bridge-stat-label">执行中</span>
        </div>
        <div class="ptmod-codex-bridge-stat">
          <span class="ptmod-codex-bridge-stat-num" id="count-done">0</span>
          <span class="ptmod-codex-bridge-stat-label">已完成</span>
        </div>
        <div class="ptmod-codex-bridge-stat">
          <span class="ptmod-codex-bridge-stat-num" id="count-cancelled">0</span>
          <span class="ptmod-codex-bridge-stat-label">已取消/异常</span>
        </div>
      </div>

      <div class="ptmod-codex-bridge-tabs" role="tablist">
        <button type="button" class="ptmod-codex-bridge-tab" role="tab" data-filter="all" aria-selected="true">全部</button>
        <button type="button" class="ptmod-codex-bridge-tab" role="tab" data-filter="active" aria-selected="false">排队/执行中</button>
        <button type="button" class="ptmod-codex-bridge-tab" role="tab" data-filter="done" aria-selected="false">已完成</button>
        <button type="button" class="ptmod-codex-bridge-tab" role="tab" data-filter="cancelled" aria-selected="false">已取消</button>
        <button type="button" class="ptmod-codex-bridge-tab" role="tab" data-filter="failed" aria-selected="false">异常/超时</button>
      </div>

      <div class="ptmod-codex-bridge-task-list" id="task-list" data-testid="task-list"></div>
    </section>

    <section class="ptmod-codex-bridge-card" id="notification-section" data-testid="notification-section" ${safeSurface === 'sidebar' ? '' : 'hidden'}>
      <div class="ptmod-codex-bridge-row">
        <div class="ptmod-codex-bridge-actions">
          <h2 class="ptmod-codex-bridge-section-title" id="notification-section-title">${safeSurface === 'sidebar' ? '上行独立通知 (Antigravity → Codex · notify_codex)' : '本对话上行通知 (notify_codex)'}</h2>
        </div>
        <div class="ptmod-codex-bridge-actions">
          <button type="button" class="ptmod-codex-bridge-btn secondary small" id="clear-notifications-btn" data-testid="clear-notifications-btn" hidden>清理已处理通知</button>
        </div>
      </div>

      <div class="ptmod-codex-bridge-stats" style="grid-template-columns: repeat(3, minmax(0, 1fr));">
        <div class="ptmod-codex-bridge-stat">
          <span class="ptmod-codex-bridge-stat-num" id="notif-count-saved">0</span>
          <span class="ptmod-codex-bridge-stat-label">已保存</span>
        </div>
        <div class="ptmod-codex-bridge-stat">
          <span class="ptmod-codex-bridge-stat-num" id="notif-count-delivered">0</span>
          <span class="ptmod-codex-bridge-stat-label">已送达聊天</span>
        </div>
        <div class="ptmod-codex-bridge-stat">
          <span class="ptmod-codex-bridge-stat-num" id="notif-count-processed">0</span>
          <span class="ptmod-codex-bridge-stat-label">Codex 已处理</span>
        </div>
      </div>

      <div class="ptmod-codex-bridge-task-list" id="notification-list" data-testid="notification-list"></div>
    </section>

    <div class="ptmod-codex-bridge-settings-stack" id="settings-view" data-testid="settings-view" hidden>
      <section class="ptmod-codex-bridge-card" id="bridge-settings-card" data-testid="bridge-settings-card">
        <h2 class="ptmod-codex-bridge-section-title">桥接运行与安全设置</h2>
        <div class="ptmod-codex-bridge-setting-list">
          <div class="ptmod-codex-bridge-setting-row">
            <div class="ptmod-codex-bridge-setting-info">
              <span class="ptmod-codex-bridge-setting-title">默认任务超时时间</span>
              <span class="ptmod-codex-bridge-setting-desc">Codex 调用 send_task 未显式指定 timeout_seconds 时的默认等待上限；调用 report_progress 会自动续期。</span>
            </div>
            <div class="ptmod-codex-bridge-actions">
              <select class="ptmod-codex-bridge-select" id="setting-timeout-select" data-testid="setting-timeout-select">
                <option value="900">15 分钟（默认）</option>
                <option value="1800">30 分钟</option>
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
              <span class="ptmod-codex-bridge-setting-title">Stop Hook 防忘交卷提醒</span>
              <span class="ptmod-codex-bridge-setting-desc">当会话处理桥接任务进入空闲但尚未调用 submit_result 时，自动提醒补交一次回执。</span>
            </div>
            <button type="button" role="switch" aria-checked="true" class="ptmod-codex-bridge-switch" id="setting-stop-hook-toggle" data-testid="setting-stop-hook-toggle">
              <span class="ptmod-codex-bridge-switch-thumb"></span>
            </button>
          </div>

          <div class="ptmod-codex-bridge-setting-row">
            <div class="ptmod-codex-bridge-setting-info">
              <span class="ptmod-codex-bridge-setting-title">本插件 MCP 工具免确认执行</span>
              <span class="ptmod-codex-bridge-setting-desc">自动放行本插件名下 submit_result / report_progress / notify_codex / get_notification / get_status，避免无人值守卡在确认框。</span>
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
            <h2 class="ptmod-codex-bridge-section-title">环境自检 (Doctor)</h2>
            <span class="ptmod-codex-bridge-pill" id="doctor-overall-pill" data-testid="doctor-overall-pill" data-tone="muted">待检测</span>
          </div>
          <button type="button" class="ptmod-codex-bridge-btn secondary small" id="run-doctor-btn" data-testid="run-doctor-btn">↻ 重新自检</button>
        </div>
        <div class="ptmod-codex-bridge-setting-list" id="doctor-check-list" data-testid="doctor-check-list"></div>
      </section>

      <section class="ptmod-codex-bridge-card" id="about-updates-card" data-testid="about-updates-card">
        <h2 class="ptmod-codex-bridge-section-title">关于与更新</h2>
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

          <div id="update-notes-box" class="ptmod-codex-bridge-conv-card" hidden>
            <div class="ptmod-codex-bridge-row">
              <span class="ptmod-codex-bridge-meta" id="update-notes-header">新版本更新说明</span>
              <a href="https://github.com/MOLUOGH/agy-codex-bridge/releases" target="_blank" rel="noopener noreferrer" class="ptmod-codex-bridge-meta" id="update-release-link">查看 GitHub Release ↗</a>
            </div>
            <pre class="ptmod-codex-bridge-fulltext" id="update-notes-text"></pre>
          </div>

          <div class="ptmod-codex-bridge-setting-row">
            <div class="ptmod-codex-bridge-setting-info">
              <span class="ptmod-codex-bridge-setting-title">更新渠道</span>
              <span class="ptmod-codex-bridge-setting-desc">稳定版仅接收正式 Release；测试版包含 Pre-release 预览版（切回稳定版不会降级已装版本）。</span>
            </div>
            <select class="ptmod-codex-bridge-select" id="update-channel-select" data-testid="update-channel-select">
              <option value="stable">稳定版 (Stable)</option>
              <option value="beta">测试版 (Beta)</option>
            </select>
          </div>

          <div class="ptmod-codex-bridge-setting-row">
            <div class="ptmod-codex-bridge-setting-info">
              <span class="ptmod-codex-bridge-setting-title">自动检查更新</span>
              <span class="ptmod-codex-bridge-setting-desc">每 12 小时静默向 GitHub Releases 检查一次新版本。</span>
            </div>
            <button type="button" role="switch" aria-checked="true" class="ptmod-codex-bridge-switch" id="auto-check-updates-toggle" data-testid="auto-check-updates-toggle">
              <span class="ptmod-codex-bridge-switch-thumb"></span>
            </button>
          </div>

          <div class="ptmod-codex-bridge-setting-row">
            <div class="ptmod-codex-bridge-setting-info">
              <span class="ptmod-codex-bridge-setting-title">空闲时自动安装更新</span>
              <span class="ptmod-codex-bridge-setting-desc">当全部会话均无排队或执行中任务时，校验 SHA-256 并自动热安装同主版本更新（无需重启 Antigravity）。</span>
            </div>
            <button type="button" role="switch" aria-checked="false" class="ptmod-codex-bridge-switch" id="auto-install-updates-toggle" data-testid="auto-install-updates-toggle">
              <span class="ptmod-codex-bridge-switch-thumb"></span>
            </button>
          </div>
        </div>
      </section>
    </div>

    <div class="ptmod-codex-bridge-popover" id="help-popover" data-testid="help-popover" role="tooltip" hidden></div>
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
      const surfacePill = document.getElementById('surface-pill');
      const sidebarNavTabs = document.getElementById('sidebar-nav-tabs');
      const navTabConsole = document.getElementById('nav-tab-console');
      const navTabSettings = document.getElementById('nav-tab-settings');
      const settingsUpdateDot = document.getElementById('settings-update-dot');
      const heartbeatText = document.getElementById('heartbeat-text');
      const headerRefreshBtn = document.getElementById('header-refresh-btn');
      const auxConvBox = document.getElementById('aux-conv-box');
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
      const unbindGroup = document.getElementById('unbind-group');
      const unbindBtn = document.getElementById('unbind-btn');
      const unbindHelpBtn = document.getElementById('unbind-help-btn');
      const bindDefaultGroup = document.getElementById('bind-default-group');
      const bindCurrentBtn = document.getElementById('bind-current-btn');
      const defaultHelpBtn = document.getElementById('default-help-btn');
      const pairingPanel = document.getElementById('pairing-panel');
      const pairingBox = document.getElementById('pairing-box');
      const copyPairingAgainBtn = document.getElementById('copy-pairing-again-btn');
      const closePairingBtn = document.getElementById('close-pairing-btn');
      const feedbackToast = document.getElementById('feedback-toast');
      const onboardingGuideCard = document.getElementById('onboarding-guide-card');
      const sidebarSessionsSection = document.getElementById('sidebar-sessions-section');
      const sessionsHelpBtn = document.getElementById('sessions-help-btn');
      const authorizedCountText = document.getElementById('authorized-count-text');
      const clearAllBindingsBtn = document.getElementById('clear-all-bindings-btn');
      const authorizedConvList = document.getElementById('authorized-conv-list');
      const taskSection = document.getElementById('task-section');
      const taskSectionTitle = document.getElementById('task-section-title');
      const convScopeBar = document.getElementById('conv-scope-bar');
      const clearHistoryBtn = document.getElementById('clear-history-btn');
      const cancelQueuedBtn = document.getElementById('cancel-queued-btn');
      const refreshBtn = document.getElementById('refresh-btn');
      const countQueued = document.getElementById('count-queued');
      const countActive = document.getElementById('count-active');
      const countDone = document.getElementById('count-done');
      const countCancelled = document.getElementById('count-cancelled');
      const taskList = document.getElementById('task-list');
      const notificationSection = document.getElementById('notification-section');
      const notificationSectionTitle = document.getElementById('notification-section-title');
      const clearNotificationsBtn = document.getElementById('clear-notifications-btn');
      const notifCountSaved = document.getElementById('notif-count-saved');
      const notifCountDelivered = document.getElementById('notif-count-delivered');
      const notifCountProcessed = document.getElementById('notif-count-processed');
      const notificationList = document.getElementById('notification-list');
      const settingsView = document.getElementById('settings-view');
      const settingTimeoutSelect = document.getElementById('setting-timeout-select');
      const settingTimeoutCustomRow = document.getElementById('setting-timeout-custom-row');
      const settingTimeoutCustomInput = document.getElementById('setting-timeout-custom-input');
      const settingTimeoutCustomUnit = document.getElementById('setting-timeout-custom-unit');
      const saveCustomTimeoutBtn = document.getElementById('save-custom-timeout-btn');
      const settingStopHookToggle = document.getElementById('setting-stop-hook-toggle');
      const settingAutoAllowToggle = document.getElementById('setting-auto-allow-toggle');
      const doctorOverallPill = document.getElementById('doctor-overall-pill');
      const runDoctorBtn = document.getElementById('run-doctor-btn');
      const doctorCheckList = document.getElementById('doctor-check-list');
      const aboutRepoLink = document.getElementById('about-repo-link');
      const aboutVersionPill = document.getElementById('about-version-pill');
      const updateStatusText = document.getElementById('update-status-text');
      const installUpdateBtn = document.getElementById('install-update-btn');
      const checkUpdatesBtn = document.getElementById('check-updates-btn');
      const updateNotesBox = document.getElementById('update-notes-box');
      const updateNotesHeader = document.getElementById('update-notes-header');
      const updateReleaseLink = document.getElementById('update-release-link');
      const updateNotesText = document.getElementById('update-notes-text');
      const updateChannelSelect = document.getElementById('update-channel-select');
      const autoCheckUpdatesToggle = document.getElementById('auto-check-updates-toggle');
      const autoInstallUpdatesToggle = document.getElementById('auto-install-updates-toggle');
      const helpPopover = document.getElementById('help-popover');
      const filterTabs = Array.from(document.querySelectorAll('.ptmod-codex-bridge-tab[data-filter]'));

      const AUTH_WHITELIST_HELP_TEXT = '授权白名单说明：为防止 Codex 拿着以前的旧 UUID 往不想被打扰的聊天里乱塞消息，只有登记在已授权白名单里的对话才允许收发任务。点击「复制指令发给 Codex」会自动开启本会话一对一授权（不改动全局默认 ★）；点击「移除本会话授权」即刻吊销收信权限。';
      const DEFAULT_FALLBACK_HELP_TEXT = '默认绑定会话（★）：日常多窗口使用推荐直接点「复制指令发给 Codex」一对一直连对应会话，一般无需设置默认。仅当某个旧脚本或 Codex 调用 send_task 时省略了 conversation_id，才会兜底发往全局默认会话。';

      surfacePill.textContent = isSidebar ? '全局控制台' : '当前对话';
      auxConvBox.hidden = isSidebar;
      if (topActions) topActions.hidden = isSidebar;
      if (sidebarNavTabs) sidebarNavTabs.hidden = !isSidebar;
      sidebarSessionsSection.hidden = !isSidebar;
      headerRefreshBtn.hidden = !isSidebar;
      convScopeBar.hidden = !isSidebar;
      if (isSidebar) {
        taskSection.hidden = false;
        if (notificationSection) notificationSection.hidden = false;
      }

      let activeSidebarTab = urlParams.get('tab') === 'settings' ? 'settings' : 'console';
      let activeFilter = 'all';
      let selectedConvFilter = '';
      let currentHostWorkspaceUri = '';
      let initialWorkspaceProbed = false;
      let currentAuxHostLabel = '';
      let currentAuxHostCodexId = '';
      let editingSessionLabelConvId = '';
      let editingSessionCodexConvId = '';
      let lastCopiedPairingText = '';
      let unbindTargetConvId = '';
      let currentUpdateSnapshot = null;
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
      let toastTimer = null;
      let pollInFlight = false;
      let latestPollSeq = 0;
      let appliedPollSeq = 0;
      let lastRenderedTasks = [];
      let lastRenderedNotifications = [];
      let detailEpoch = 0;

      const expandedTaskIds = new Set();
      const taskDetailCache = new Map();
      const taskDetailLoading = new Set();
      const taskDetailFailed = new Map();

      const expandedNotifIds = new Set();
      const notifDetailCache = new Map();
      const notifDetailLoading = new Set();
      const notifDetailFailed = new Map();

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

      function formatConvDisplay(title, id, workspaceName) {
        const cleanTitle = typeof title === 'string' ? title.trim() : '';
        const cleanWs = typeof workspaceName === 'string' ? workspaceName.trim() : '';
        const wsPart = cleanWs ? (' · ' + cleanWs) : '';
        if (cleanTitle) return '「' + cleanTitle + '」' + wsPart + ' (' + shortUuid(id) + '…)';
        return (cleanWs ? (cleanWs + ' · ') : '') + shortUuid(id) + '…';
      }

      function showToast(msg) {
        if (toastTimer) clearTimeout(toastTimer);
        feedbackToast.hidden = false;
        feedbackToast.textContent = msg;
        toastTimer = setTimeout(() => {
          feedbackToast.hidden = true;
        }, 3400);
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

      function openHelpPopover(anchorEl, text, { pin = false } = {}) {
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

      function bindHelpButton(btnEl, text) {
        if (!btnEl) return;
        btnEl.setAttribute('aria-expanded', 'false');
        btnEl.setAttribute('aria-controls', 'help-popover');
        btnEl.addEventListener('mouseenter', () => {
          if (!pinnedHelpAnchor) openHelpPopover(btnEl, text, { pin: false });
        });
        btnEl.addEventListener('mouseleave', () => {
          if (!pinnedHelpAnchor && activeHelpAnchor === btnEl) closeHelpPopover();
        });
        btnEl.addEventListener('focus', () => {
          if (!pinnedHelpAnchor) openHelpPopover(btnEl, text, { pin: false });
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
          openHelpPopover(btnEl, text, { pin: true });
        });
      }

      bindHelpButton(authBadgeHelpBtn, AUTH_WHITELIST_HELP_TEXT);
      bindHelpButton(unbindHelpBtn, AUTH_WHITELIST_HELP_TEXT);
      bindHelpButton(defaultHelpBtn, DEFAULT_FALLBACK_HELP_TEXT);
      bindHelpButton(sessionsHelpBtn, AUTH_WHITELIST_HELP_TEXT);

      if (typeof document.addEventListener === 'function') {
        document.addEventListener('click', e => {
          if (!helpPopover || helpPopover.hidden) return;
          if (e && e.target && typeof e.target.closest === 'function') {
            if (e.target.closest('.ptmod-codex-bridge-help-btn') || e.target.closest('#help-popover')) {
              return;
            }
          }
          closeHelpPopover();
        });
        document.addEventListener('keydown', e => {
          if (e && e.key === 'Escape' && helpPopover && !helpPopover.hidden) {
            closeHelpPopover();
          }
        });
      }
      if (typeof window.addEventListener === 'function') {
        window.addEventListener('resize', () => {
          if (activeHelpAnchor && helpPopover && !helpPopover.hidden) {
            positionHelpPopover(activeHelpAnchor);
          }
        });
      }

      function showPairingSnippet(text) {
        lastCopiedPairingText = text || '';
        if (!pairingPanel || !pairingBox) return;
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
              return task.queue_position ? ('排队暂挂 #' + task.queue_position) : '排队暂挂';
            }
            return task.queue_position ? ('排队 #' + task.queue_position) : '排队中';
          case 'sending':
            return '投递中';
          case 'sent':
            return '执行中';
          case 'done':
            return '已完成';
          case 'cancelled':
            return '已取消';
          case 'result_timeout':
            return '等待超时(队列已挂起)';
          case 'delivery_unknown':
            return '投递未知(队列已挂起)';
          case 'send_failed':
            return '投递失败';
          default:
            return task.status;
        }
      }

      function formatRelativeTime(epochSec) {
        if (!epochSec) return '';
        const diff = Math.max(0, Math.round(Date.now() / 1000 - Number(epochSec)));
        if (diff < 5) return '刚刚';
        if (diff < 60) return diff + 's 前';
        if (diff < 3600) return Math.floor(diff / 60) + 'm 前';
        return Math.floor(diff / 3600) + 'h 前';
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
            showToast('读取任务全文失败：' + errMsg);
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
          cpBtn.textContent = '一键复制';
          cpBtn.addEventListener('click', async e => {
            e.stopPropagation();
            const ok = await copyText(contentText);
            showToast(ok ? copySuccessMsg : '复制受限，请直接选中文本复制');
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

      function renderAuthorizedSessions(sessions) {
        authorizedConvList.replaceChildren();
        const list = Array.isArray(sessions) ? sessions : [];
        authorizedCountText.textContent = list.length + ' 个会话';
        clearAllBindingsBtn.hidden = list.length === 0;

        if (list.length === 0) {
          const empty = document.createElement('div');
          empty.className = 'ptmod-codex-bridge-empty';
          empty.textContent = '当前尚无已配对会话。可在任意对话右上角「+ -> Codex Bridge」点击「复制指令发给 Codex」一键开启一对一配对。';
          authorizedConvList.appendChild(empty);
          return;
        }

        for (const item of list) {
          const row = document.createElement('div');
          row.className = 'ptmod-codex-bridge-session-item';
          if (item.is_default) row.dataset.default = 'true';

          const mainCol = document.createElement('div');
          mainCol.className = 'ptmod-codex-bridge-session-main';

          const titleRow = document.createElement('div');
          titleRow.className = 'ptmod-codex-bridge-actions';

          const titleSpan = document.createElement('span');
          titleSpan.className = 'ptmod-codex-bridge-conv-title';
          titleSpan.textContent = item.display_title || item.title || '未命名对话';
          titleRow.appendChild(titleSpan);

          const rolePill = document.createElement('span');
          rolePill.className = 'ptmod-codex-bridge-pill';
          rolePill.dataset.tone = 'success';
          rolePill.textContent = item.is_default ? '★ 已授权 · 默认兜底' : '已授权 · 一对一直连';
          titleRow.appendChild(rolePill);

          if (item.workspace_name) {
            const wsPill = document.createElement('span');
            wsPill.className = 'ptmod-codex-bridge-pill';
            wsPill.dataset.tone = 'info';
            wsPill.title = item.workspace_path || item.workspace_name;
            wsPill.textContent = '工作区: ' + item.workspace_name;
            titleRow.appendChild(wsPill);
          }

          if (item.label && item.label !== 'Migrated from prototype' && item.label !== item.display_title) {
            const labelPill = document.createElement('span');
            labelPill.className = 'ptmod-codex-bridge-pill';
            labelPill.dataset.tone = 'muted';
            labelPill.textContent = item.label;
            titleRow.appendChild(labelPill);
          }

          if (item.codex_thread_id) {
            const codexPill = document.createElement('span');
            codexPill.className = 'ptmod-codex-bridge-pill';
            codexPill.dataset.tone = 'info';
            const codexDisp = item.codex_thread_title
              ? (item.codex_thread_title + ' (' + shortUuid(item.codex_thread_id) + ')')
              : shortUuid(item.codex_thread_id);
            codexPill.title = '已绑定接收 notify_codex 的 Codex 会话: ' + item.codex_thread_id;
            codexPill.textContent = '⇄ Codex: ' + codexDisp;
            titleRow.appendChild(codexPill);
          } else if (item.codex_bound_at) {
            const pollPill = document.createElement('span');
            pollPill.className = 'ptmod-codex-bridge-pill';
            pollPill.dataset.tone = 'muted';
            pollPill.textContent = '⇄ Codex: 仅信箱轮询';
            titleRow.appendChild(pollPill);
          }

          mainCol.appendChild(titleRow);

          const uuidSpan = document.createElement('span');
          uuidSpan.className = 'ptmod-codex-bridge-conv-uuid';
          uuidSpan.title = '点击复制会话 UUID';
          uuidSpan.style.cursor = 'pointer';
          uuidSpan.textContent = item.conversation_id;
          uuidSpan.addEventListener('click', async () => {
            const ok = await copyText(item.conversation_id);
            showToast(ok ? ('已复制会话 ID: ' + shortUuid(item.conversation_id)) : item.conversation_id);
          });
          mainCol.appendChild(uuidSpan);

          if (editingSessionLabelConvId === item.conversation_id) {
            const editRow = document.createElement('div');
            editRow.className = 'ptmod-codex-bridge-actions';
            const inputEl = document.createElement('input');
            inputEl.type = 'text';
            inputEl.className = 'ptmod-codex-bridge-input';
            inputEl.maxLength = 80;
            inputEl.placeholder = '输入备注（留空清除）';
            inputEl.value = (item.label && item.label !== 'Migrated from prototype') ? item.label : '';
            editRow.appendChild(inputEl);

            const saveBtn = document.createElement('button');
            saveBtn.type = 'button';
            saveBtn.className = 'ptmod-codex-bridge-btn small';
            saveBtn.textContent = '保存';
            saveBtn.addEventListener('click', async () => {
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
                if (lastCopiedPairingText && lastCopiedPairingText.includes(item.conversation_id) && res.pairing_prompt) {
                  showPairingSnippet(res.pairing_prompt);
                }
                showToast('已更新会话备注');
                await pollStatus({ force: true });
              } catch (err) {
                saveBtn.disabled = false;
                showToast('保存备注失败：' + err.message);
              }
            });
            editRow.appendChild(saveBtn);

            const cancelEditBtn = document.createElement('button');
            cancelEditBtn.type = 'button';
            cancelEditBtn.className = 'ptmod-codex-bridge-btn secondary small';
            cancelEditBtn.textContent = '取消';
            cancelEditBtn.addEventListener('click', () => {
              editingSessionLabelConvId = '';
              void pollStatus({ force: true });
            });
            editRow.appendChild(cancelEditBtn);
            mainCol.appendChild(editRow);
          }

          if (editingSessionCodexConvId === item.conversation_id) {
            const codexEditRow = document.createElement('div');
            codexEditRow.className = 'ptmod-codex-bridge-actions';
            const cInput = document.createElement('input');
            cInput.type = 'text';
            cInput.className = 'ptmod-codex-bridge-input';
            cInput.maxLength = 120;
            cInput.placeholder = 'Codex 会话 UUID（留空切为仅信箱轮询）';
            cInput.value = item.codex_thread_id || '';
            codexEditRow.appendChild(cInput);

            const saveCodexBtn = document.createElement('button');
            saveCodexBtn.type = 'button';
            saveCodexBtn.className = 'ptmod-codex-bridge-btn small';
            saveCodexBtn.textContent = '保存配对';
            saveCodexBtn.addEventListener('click', async () => {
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
                if (lastCopiedPairingText && lastCopiedPairingText.includes(item.conversation_id) && res.pairing_prompt) {
                  showPairingSnippet(res.pairing_prompt);
                }
                showToast(trimmedId ? '已绑定 Codex 会话 ID' : '已切换为仅信箱保存/轮询模式');
                await pollStatus({ force: true });
              } catch (err) {
                saveCodexBtn.disabled = false;
                showToast('保存 Codex 配对失败：' + err.message);
              }
            });
            codexEditRow.appendChild(saveCodexBtn);

            const cancelCodexBtn = document.createElement('button');
            cancelCodexBtn.type = 'button';
            cancelCodexBtn.className = 'ptmod-codex-bridge-btn secondary small';
            cancelCodexBtn.textContent = '取消';
            cancelCodexBtn.addEventListener('click', () => {
              editingSessionCodexConvId = '';
              void pollStatus({ force: true });
            });
            codexEditRow.appendChild(cancelCodexBtn);
            mainCol.appendChild(codexEditRow);
          }

          row.appendChild(mainCol);

          const actionsCol = document.createElement('div');
          actionsCol.className = 'ptmod-codex-bridge-actions';

          if (item.pairing_prompt) {
            const pairBtn = document.createElement('button');
            pairBtn.type = 'button';
            pairBtn.className = 'ptmod-codex-bridge-btn small';
            pairBtn.textContent = '复制指令发给 Codex';
            pairBtn.title = '复制带会话标题、工作区与 UUID 的指令，发给目标 Codex 窗口即可一对一直连';
            pairBtn.addEventListener('click', async () => {
              showPairingSnippet(item.pairing_prompt);
              const ok = await copyText(item.pairing_prompt);
              const sName = item.display_title || item.title || shortUuid(item.conversation_id);
              showToast(ok ? ('已复制「' + sName + '」指令！去目标 Codex 聊天粘贴发送即可一对一连通') : '已在上方展开配对指令，请手动复制');
            });
            actionsCol.appendChild(pairBtn);
          }

          const noteBtn = document.createElement('button');
          noteBtn.type = 'button';
          noteBtn.className = 'ptmod-codex-bridge-btn secondary small';
          noteBtn.textContent = '备注';
          noteBtn.title = '设置或修改该会话的可选备注标签';
          noteBtn.addEventListener('click', () => {
            editingSessionLabelConvId = editingSessionLabelConvId === item.conversation_id ? '' : item.conversation_id;
            renderAuthorizedSessions(sessions);
          });
          actionsCol.appendChild(noteBtn);

          const codexPairIdBtn = document.createElement('button');
          codexPairIdBtn.type = 'button';
          codexPairIdBtn.className = 'ptmod-codex-bridge-btn secondary small';
          codexPairIdBtn.textContent = '配对 Codex ID';
          codexPairIdBtn.title = '绑定或修改接收 notify_codex 通知的目标 Codex 聊天 UUID';
          codexPairIdBtn.addEventListener('click', () => {
            editingSessionCodexConvId = editingSessionCodexConvId === item.conversation_id ? '' : item.conversation_id;
            renderAuthorizedSessions(sessions);
          });
          actionsCol.appendChild(codexPairIdBtn);

          if (canJumpConversation()) {
            const jumpBtn = document.createElement('button');
            jumpBtn.type = 'button';
            jumpBtn.className = 'ptmod-codex-bridge-btn secondary small';
            jumpBtn.textContent = '打开会话';
            jumpBtn.addEventListener('click', () => {
              window.sidecar.ui.toggleConversation(item.conversation_id);
            });
            actionsCol.appendChild(jumpBtn);
          }

          const filterBtn = document.createElement('button');
          filterBtn.type = 'button';
          const isFilteredThis = selectedConvFilter === item.conversation_id;
          filterBtn.className = 'ptmod-codex-bridge-btn secondary small';
          filterBtn.textContent = isFilteredThis ? '显示全部任务' : '仅看此会话';
          filterBtn.addEventListener('click', () => {
            selectedConvFilter = isFilteredThis ? '' : item.conversation_id;
            void pollStatus({ force: true });
          });
          actionsCol.appendChild(filterBtn);

          const removeBtn = document.createElement('button');
          removeBtn.type = 'button';
          removeBtn.className = 'ptmod-codex-bridge-btn danger small';
          removeBtn.textContent = '移除授权';
          removeBtn.addEventListener('click', async () => {
            removeBtn.disabled = true;
            try {
              await apiRequest('/api/unbind', {
                method: 'POST',
                body: { conversation_id: item.conversation_id }
              });
              if (selectedConvFilter === item.conversation_id) {
                selectedConvFilter = '';
              }
              showToast('已移除会话授权：' + (item.display_title || item.title || shortUuid(item.conversation_id)));
              await pollStatus({ force: true });
            } catch (err) {
              removeBtn.disabled = false;
              showToast('移除授权失败：' + err.message);
            }
          });
          actionsCol.appendChild(removeBtn);

          if (!item.is_default) {
            const defGroup = document.createElement('span');
            defGroup.className = 'ptmod-codex-bridge-ctrl-group';

            const makeDefaultBtn = document.createElement('button');
            makeDefaultBtn.type = 'button';
            makeDefaultBtn.className = 'ptmod-codex-bridge-btn secondary small';
            makeDefaultBtn.textContent = '设为默认';
            makeDefaultBtn.addEventListener('click', async () => {
              makeDefaultBtn.disabled = true;
              try {
                await apiRequest('/api/bind-conversation', {
                  method: 'POST',
                  body: { conversation_id: item.conversation_id }
                });
                showToast('已设为默认兜底会话：' + (item.display_title || item.title || shortUuid(item.conversation_id)));
                await pollStatus({ force: true });
              } catch (err) {
                makeDefaultBtn.disabled = false;
                showToast('切换默认会话失败：' + err.message);
              }
            });
            defGroup.appendChild(makeDefaultBtn);

            const defHelpBtn = document.createElement('button');
            defHelpBtn.type = 'button';
            defHelpBtn.className = 'ptmod-codex-bridge-help-btn';
            defHelpBtn.setAttribute('aria-label', '设为默认会话说明');
            defHelpBtn.textContent = '?';
            bindHelpButton(defHelpBtn, DEFAULT_FALLBACK_HELP_TEXT);
            defGroup.appendChild(defHelpBtn);

            actionsCol.appendChild(defGroup);
          }

          row.appendChild(actionsCol);
          authorizedConvList.appendChild(row);
        }
      }

      function renderConvScopeBar(sessions) {
        convScopeBar.replaceChildren();
        const list = Array.isArray(sessions) ? sessions : [];
        if (list.length === 0) {
          convScopeBar.hidden = true;
          return;
        }
        convScopeBar.hidden = false;

        const allBtn = document.createElement('button');
        allBtn.type = 'button';
        allBtn.className = 'ptmod-codex-bridge-tab';
        allBtn.setAttribute('aria-selected', selectedConvFilter === '' ? 'true' : 'false');
        allBtn.textContent = '全部已绑定会话';
        allBtn.addEventListener('click', () => {
          selectedConvFilter = '';
          void pollStatus({ force: true });
        });
        convScopeBar.appendChild(allBtn);

        for (const item of list) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'ptmod-codex-bridge-tab';
          btn.setAttribute('aria-selected', selectedConvFilter === item.conversation_id ? 'true' : 'false');
          const labelTitle = item.display_title || item.title || shortUuid(item.conversation_id);
          const wsSuffix = item.workspace_name ? (' · ' + item.workspace_name) : '';
          btn.textContent = (item.is_default ? '★ ' : '') + labelTitle + wsSuffix + ' (' + shortUuid(item.conversation_id) + ')';
          btn.addEventListener('click', () => {
            selectedConvFilter = selectedConvFilter === item.conversation_id ? '' : item.conversation_id;
            void pollStatus({ force: true });
          });
          convScopeBar.appendChild(btn);
        }
      }

      function renderTasks(tasks) {
        lastRenderedTasks = Array.isArray(tasks) ? tasks : [];
        taskList.replaceChildren();
        if (lastRenderedTasks.length === 0) {
          const empty = document.createElement('div');
          empty.className = 'ptmod-codex-bridge-empty';
          empty.textContent = '暂无匹配的任务记录';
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
          idBtn.title = '点击复制完整 Task ID: ' + task.task_id;
          idBtn.textContent = shortUuid(task.task_id);
          idBtn.addEventListener('click', async e => {
            e.stopPropagation();
            const ok = await copyText(task.task_id);
            showToast(ok ? ('已复制 Task ID: ' + shortUuid(task.task_id)) : task.task_id);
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
            const wsTooltip = task.conversation_workspace_path ? (' | 工作区: ' + task.conversation_workspace_path) : '';
            convBtn.title = (canJumpConversation() ? '点击打开会话 ' : '会话 UUID: ')
              + task.conversation_id + wsTooltip;
            convBtn.textContent = convLabel;
            convBtn.addEventListener('click', async e => {
              e.stopPropagation();
              if (canJumpConversation()) {
                window.sidecar.ui.toggleConversation(task.conversation_id);
              } else {
                const ok = await copyText(task.conversation_id);
                showToast(ok ? ('已复制会话 ID: ' + shortUuid(task.conversation_id)) : task.conversation_id);
              }
            });
            leftInfo.appendChild(convBtn);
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
          expandBtn.textContent = isExpanded ? '收起全文' : '展开全文';
          expandBtn.addEventListener('click', async e => {
            e.stopPropagation();
            await toggleTaskExpand(task);
          });
          rightActions.appendChild(expandBtn);

          if (task.cancellable) {
            const cancelBtn = document.createElement('button');
            cancelBtn.type = 'button';
            cancelBtn.className = 'ptmod-codex-bridge-btn danger small';
            cancelBtn.textContent = '取消任务';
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
                showToast('已取消任务 ' + shortUuid(task.task_id));
                await pollStatus({ force: true });
              } catch (err) {
                cancelBtn.disabled = false;
                showToast('取消失败：' + err.message);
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
            const pctPrefix = task.progress_percent != null ? ('进度 ' + task.progress_percent + '% · ') : '实时进度 · ';
            progP.textContent = pctPrefix + task.progress;
            item.appendChild(progP);
          }

          if (task.error) {
            const errP = document.createElement('p');
            errP.className = 'ptmod-codex-bridge-task-sub';
            errP.textContent = '状态说明：' + task.error;
            item.appendChild(errP);
          } else if (task.queue_blocked_by_task_id) {
            const pauseP = document.createElement('p');
            pauseP.className = 'ptmod-codex-bridge-task-sub';
            pauseP.textContent = '防插队保护：前序任务 ' + shortUuid(task.queue_blocked_by_task_id) + ' 超时未结单，本会话队列已暂停，待其补交回执或手动取消后继续派发。';
            item.appendChild(pauseP);
          } else if (task.result_preview) {
            const resP = document.createElement('p');
            resP.className = 'ptmod-codex-bridge-task-sub';
            resP.textContent = '回执摘要：' + task.result_preview;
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
                errSpan.textContent = '加载全文失败：' + failedDetail.error;
                errRow.appendChild(errSpan);
                const retryBtn = document.createElement('button');
                retryBtn.type = 'button';
                retryBtn.className = 'ptmod-codex-bridge-btn secondary small';
                retryBtn.textContent = '重试加载';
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
                loadingSpan.textContent = '正在加载完整派单指令与回执全文…';
                detailBox.appendChild(loadingSpan);
              }
            } else {
              detailBox.appendChild(
                createDetailBlock('完整派单指令 (Prompt)', detail.prompt || '', '已复制完整派单指令')
              );
              if (detail.progress) {
                const progLabel = detail.progress_percent != null
                  ? ('阶段进度记录 (' + detail.progress_percent + '%)')
                  : '阶段进度记录';
                detailBox.appendChild(
                  createDetailBlock(progLabel, detail.progress, '已复制阶段进度内容')
                );
              }
              if (detail.result) {
                detailBox.appendChild(
                  createDetailBlock('完整回执结果 (Result)', detail.result, '已复制完整回执结果')
                );
              } else if (detail.error) {
                detailBox.appendChild(
                  createDetailBlock('状态/超时说明', detail.error, '已复制状态说明')
                );
              } else {
                const noRes = document.createElement('span');
                noRes.className = 'ptmod-codex-bridge-meta';
                noRes.textContent = '尚无最终回执（任务仍在排队或执行中）';
                detailBox.appendChild(noRes);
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
        const cancelErrNum = Number(qc.cancelled || 0) + Number(qc.error_states || 0);
        const cleanableNum = qc.history_cleanable != null
          ? Number(qc.history_cleanable)
          : (doneNum + Number(qc.cancelled || 0));
        lastCleanableHistoryCount = cleanableNum;

        countQueued.textContent = String(qNum);
        countActive.textContent = String(activeNum);
        countDone.textContent = String(doneNum);
        countCancelled.textContent = String(cancelErrNum);

        if (clearHistoryBtn) {
          if (isSidebar && cleanableNum > 0) {
            clearHistoryBtn.hidden = false;
            if (!confirmClearHistoryArmed) {
              clearHistoryBtn.textContent = '清理历史已完成记录 (' + cleanableNum + ')';
            }
          } else {
            clearHistoryBtn.hidden = true;
            confirmClearHistoryArmed = false;
          }
        }

        if (qNum > 0) {
          cancelQueuedBtn.hidden = false;
          cancelQueuedBtn.textContent = '清空排队 (' + qNum + ')';
        } else {
          cancelQueuedBtn.hidden = true;
        }

        renderTasks(buildDisplayTasks(data));
      }

      function formatNotifStatusLabel(notif) {
        if (notif.status_label) return notif.status_label;
        switch (notif.status) {
          case 'saved': return '已保存';
          case 'delivered_to_chat': return '已送达聊天';
          case 'processed_by_codex': return 'Codex 已处理';
          default: return notif.status || '未知';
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
          empty.textContent = '暂无上行通知记录（Antigravity 可在无需 task_id 时直接调用 notify_codex 推送摘要与证据路径）';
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
          idBtn.title = '点击复制消息 ID: ' + msgId;
          idBtn.textContent = shortUuid(msgId);
          idBtn.addEventListener('click', async e => {
            e.stopPropagation();
            const ok = await copyText(msgId);
            showToast(ok ? ('已复制消息 ID: ' + shortUuid(msgId)) : msgId);
          });
          leftInfo.appendChild(idBtn);

          if (notif.codex_thread_id) {
            const cSpan = document.createElement('span');
            cSpan.className = 'ptmod-codex-bridge-pill';
            cSpan.dataset.tone = 'muted';
            cSpan.title = '目标 Codex 会话: ' + notif.codex_thread_id;
            cSpan.textContent = '→ Codex ' + (notif.codex_thread_title || shortUuid(notif.codex_thread_id));
            leftInfo.appendChild(cSpan);
          } else {
            const pollSpan = document.createElement('span');
            pollSpan.className = 'ptmod-codex-bridge-pill';
            pollSpan.dataset.tone = 'muted';
            pollSpan.textContent = '仅保存/轮询';
            leftInfo.appendChild(pollSpan);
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
          expandBtn.textContent = isExpanded ? '收起详情' : '展开详情';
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
            evP.textContent = '证据路径 (' + notif.evidence_count + ')' + firstEv;
            card.appendChild(evP);
          }

          if (notif.host_capability_note) {
            const capP = document.createElement('p');
            capP.className = 'ptmod-codex-bridge-task-sub';
            capP.textContent = '投递说明：' + notif.host_capability_note;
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
                errSpan.textContent = '加载通知详情失败：' + failed.error;
                errRow.appendChild(errSpan);
                const retryBtn = document.createElement('button');
                retryBtn.type = 'button';
                retryBtn.className = 'ptmod-codex-bridge-btn secondary small';
                retryBtn.setAttribute('data-testid', 'retry-notif-detail-btn');
                retryBtn.textContent = '重试加载';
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
                span.textContent = '正在加载完整通知内容与证据路径…';
                detailBox.appendChild(span);
              }
            } else {
              detailBox.appendChild(
                createDetailBlock('通知摘要 (Summary)', detail.summary || '', '已复制通知摘要')
              );
              if (detail.message) {
                detailBox.appendChild(
                  createDetailBlock('详细内容 (Message)', detail.message, '已复制通知正文')
                );
              }
              if (Array.isArray(detail.evidence_paths) && detail.evidence_paths.length > 0) {
                detailBox.appendChild(
                  createDetailBlock('证据路径 (Evidence Paths)', detail.evidence_paths.join('\\n'), '已复制全部证据路径')
                );
              }
              if (detail.host_capability_note) {
                detailBox.appendChild(
                  createDetailBlock('宿主唤醒/投递状态说明', detail.host_capability_note, '已复制状态说明')
                );
              }
              if (detail.ack_note) {
                detailBox.appendChild(
                  createDetailBlock('Codex 处理回执备注', detail.ack_note, '已复制回执备注')
                );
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
              clearNotificationsBtn.textContent = '清理已处理通知 (' + processedNum + ')';
            }
          } else {
            clearNotificationsBtn.hidden = true;
            confirmClearNotifsArmed = false;
          }
        }

        renderNotifications(Array.isArray(data.recent_notifications) ? data.recent_notifications : []);
      }

      function applyAuxStatus(data) {
        const globalBoundTitle = data.conversation_title || '';
        const healthy = Boolean(data.sidecar_healthy);

        const hostInfo = data.host_conversation || {};
        const effectiveHostId = hostInfo.conversation_id || getHostConvId() || '';
        const hostTitle = hostInfo.title || '';
        const hostLabel = hostInfo.label || '';
        currentAuxHostLabel = hostLabel;
        const hostCodexId = hostInfo.codex_thread_id || '';
        const hostCodexTitle = hostInfo.codex_thread_title || '';
        const hostCodexBound = Boolean(hostInfo.codex_bound);
        currentAuxHostCodexId = hostCodexId;
        const hostWsName = hostInfo.workspace_name || '';
        const hostWsPath = hostInfo.workspace_path || '';
        const isDefault = Boolean(hostInfo.is_default);
        const isAuthorized = Boolean(hostInfo.is_authorized);
        const isPaired = isDefault || isAuthorized;
        const showTasks = Boolean(hostInfo.show_tasks);
        const showNotifications = Boolean(hostInfo.show_notifications);
        const hasActiveTasks = Boolean(hostInfo.has_active_tasks);
        const hasErrorTasks = Boolean(hostInfo.has_error_tasks);

        heartbeatText.textContent = data.sidecar_seen_seconds_ago != null
          ? ('心跳 ' + data.sidecar_seen_seconds_ago + 's 前')
          : '尚无心跳记录';

        if (!healthy) {
          statusDot.dataset.state = 'offline';
          statusHeadline.textContent = 'Sidecar 心跳等待中';
        } else if (showTasks && hasErrorTasks) {
          statusDot.dataset.state = 'pending';
          statusHeadline.textContent = '本对话有异常/超时任务待处理';
        } else if (isPaired) {
          statusDot.dataset.state = 'healthy';
          statusHeadline.textContent = '当前对话已配对授权';
        } else {
          statusDot.dataset.state = 'pending';
          statusHeadline.textContent = '当前对话未配对授权';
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
            boundConvCodex.title = '目标 Codex 会话: ' + hostCodexId;
            boundConvCodex.textContent = '⇄ Codex: ' + (hostCodexTitle || shortUuid(hostCodexId));
          } else if (hostCodexBound && isPaired) {
            boundConvCodex.hidden = false;
            boundConvCodex.dataset.tone = 'muted';
            boundConvCodex.title = '当前仅保存/MCP 轮询模式';
            boundConvCodex.textContent = '⇄ Codex: 仅信箱轮询';
          } else {
            boundConvCodex.hidden = true;
            boundConvCodex.textContent = '';
          }
        }

        if (boundConvWorkspace) {
          if (hostWsName) {
            boundConvWorkspace.hidden = false;
            boundConvWorkspace.textContent = '工作区: ' + hostWsName;
            boundConvWorkspace.title = hostWsPath || hostWsName;
          } else {
            boundConvWorkspace.hidden = true;
            boundConvWorkspace.textContent = '';
          }
        }

        if (effectiveHostId) {
          boundConvUuid.hidden = false;
          boundConvUuid.textContent = effectiveHostId;
        } else {
          boundConvUuid.hidden = true;
          boundConvUuid.textContent = '';
        }

        if (copyPairingBtn) {
          copyPairingBtn.hidden = !effectiveHostId;
        }

        if (isPaired) {
          boundConvTitle.textContent = hostTitle || (isDefault ? globalBoundTitle : '') || '当前对话';
          if (hasErrorTasks) {
            boundConvBadge.dataset.tone = 'warning';
            boundConvBadge.textContent = isDefault ? '★ 已授权 · 待处理' : '已授权 · 待处理';
            boundConvDesc.hidden = false;
            boundConvDesc.textContent = '本对话存在超时挂起或异常任务，可点击任务卡片展开查看、取消或继续补交回执。';
          } else if (isDefault) {
            boundConvBadge.dataset.tone = 'success';
            boundConvBadge.textContent = '★ 已授权 · 默认兜底';
            boundConvDesc.hidden = false;
            boundConvDesc.textContent = '已开启会话授权白名单（同时作为省略 conversation_id 时的默认兜底目标）。点下方「复制指令发给 Codex」即可连上任意 Codex 聊天。';
          } else if (hasActiveTasks) {
            boundConvBadge.dataset.tone = 'info';
            boundConvBadge.textContent = '已授权 · 执行中';
            boundConvDesc.hidden = false;
            boundConvDesc.textContent = '本对话正在接收或执行一对一定向任务。';
          } else {
            boundConvBadge.dataset.tone = 'success';
            boundConvBadge.textContent = '已授权 · 一对一直连';
            boundConvDesc.hidden = false;
            boundConvDesc.textContent = '本会话已在收信白名单中。点击下方「复制指令发给 Codex」去目标 Codex 聊天粘贴发送，即可一对一精准连通。';
          }

          unbindTargetConvId = effectiveHostId;
          unbindBtn.hidden = false;
          unbindBtn.textContent = '移除本会话授权';
          if (unbindGroup) unbindGroup.hidden = false;

          bindCurrentBtn.hidden = isDefault || !effectiveHostId;
          bindCurrentBtn.textContent = '设为默认绑定会话';
          if (bindDefaultGroup) bindDefaultGroup.hidden = isDefault || !effectiveHostId;
        } else {
          boundConvTitle.textContent = effectiveHostId
            ? (hostTitle || '当前对话（未命名）')
            : '未检测到当前对话上下文';
          boundConvBadge.dataset.tone = 'muted';
          boundConvBadge.textContent = '未配对授权';
          boundConvDesc.hidden = false;
          boundConvDesc.textContent = effectiveHostId
            ? '点击下方蓝色按钮「复制指令发给 Codex」，即可自动为本会话开启授权并复制一对一配对指令。'
            : '请从具体对话右上角打开右侧栏配对当前对话，或在左侧栏 Codex Bridge 查看全局面板。';

          unbindTargetConvId = '';
          unbindBtn.hidden = true;
          if (unbindGroup) unbindGroup.hidden = true;

          bindCurrentBtn.hidden = !effectiveHostId;
          bindCurrentBtn.textContent = '设为默认绑定会话';
          if (bindDefaultGroup) bindDefaultGroup.hidden = !effectiveHostId;
        }

        const globalSessions = Array.isArray(data.authorized_conversations) ? data.authorized_conversations : [];
        hasZeroGlobalSessions = globalSessions.length === 0 && !data.conversation_id;
        if (onboardingGuideCard) {
          onboardingGuideCard.hidden = isPaired || !hasZeroGlobalSessions;
        }

        if (showTasks) {
          taskSection.hidden = false;
          taskSectionTitle.textContent = '本对话任务队列与记录';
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
            if (notificationSectionTitle) notificationSectionTitle.textContent = '本对话上行通知 (notify_codex)';
            applyNotificationSection(data);
          } else {
            notificationSection.hidden = true;
            lastRenderedNotifications = [];
            if (notificationList) notificationList.replaceChildren();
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
        if (settingTimeoutSelect && s.default_timeout_sec != null) {
          const secNum = Number(s.default_timeout_sec);
          const valStr = String(secNum);
          const customOpt = Array.from(settingTimeoutSelect.options || []).find(o => o.value === 'custom') || null;
          if (PRESET_TIMEOUTS.has(valStr)) {
            if (customOpt) customOpt.textContent = '自定义…';
            settingTimeoutSelect.value = valStr;
            if (settingTimeoutCustomRow) settingTimeoutCustomRow.hidden = true;
          } else {
            if (customOpt) {
              customOpt.textContent = (secNum >= 60 && secNum % 60 === 0)
                ? ('自定义（' + (secNum / 60) + ' 分钟）')
                : ('自定义（' + secNum + ' 秒）');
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
        if (settingsUpdateDot) {
          settingsUpdateDot.hidden = !isAvailable;
        }
        if (installUpdateBtn) {
          installUpdateBtn.hidden = !(isAvailable && upd.can_install);
          if (isAvailable && upd.latest_version) {
            installUpdateBtn.textContent = '立即更新 v' + upd.latest_version;
          }
        }
        if (updateStatusText) {
          if (upd.install_state === 'downloading' || upd.install_state === 'verifying' || upd.install_state === 'installing') {
            updateStatusText.textContent = '正在校验并安装更新…';
          } else if (upd.pending_reload_version) {
            updateStatusText.textContent = upd.message || ('已安装 v' + upd.pending_reload_version + '，待空闲后自动热重载');
          } else if (isAvailable && upd.latest_version) {
            updateStatusText.textContent = '发现新版本 v' + upd.latest_version + (upd.can_install ? '' : '（请前往 GitHub Release 下载）');
          } else if (upd.status === 'up_to_date') {
            updateStatusText.textContent = upd.message || '当前已是最新版本';
          } else if (upd.status === 'rate_limited') {
            updateStatusText.textContent = upd.message || 'GitHub API 请求频率受限，请稍后再试';
          } else if (upd.install_state === 'failed' && upd.install_error) {
            updateStatusText.textContent = '上次更新失败：' + upd.install_error;
          } else {
            updateStatusText.textContent = '';
          }
        }
        if (updateNotesBox && updateNotesText) {
          if (isAvailable && (upd.notes || !upd.can_install)) {
            updateNotesBox.hidden = false;
            if (updateNotesHeader) {
              updateNotesHeader.textContent = 'v' + (upd.latest_version || '') + ' 更新说明';
            }
            if (updateReleaseLink) {
              const candidateUrl = typeof upd.release_url === 'string' ? upd.release_url.trim() : '';
              const validGitHubUrl = /^https:\\/\\/github\\.com\\//i.test(candidateUrl);
              updateReleaseLink.hidden = Boolean(candidateUrl && !validGitHubUrl);
              updateReleaseLink.href = validGitHubUrl
                ? candidateUrl
                : 'https://github.com/MOLUOGH/agy-codex-bridge/releases';
            }
            updateNotesText.textContent = upd.notes || '该版本已在 GitHub Releases 发布，可点击右上角链接查看详情。';
          } else {
            updateNotesBox.hidden = true;
            updateNotesText.textContent = '';
          }
        }
      }

      function renderDoctorReport(report) {
        if (!report || typeof report !== 'object') return;
        if (doctorOverallPill) {
          const sum = report.summary || {};
          if (report.overall === 'pass') {
            doctorOverallPill.dataset.tone = 'success';
            doctorOverallPill.textContent = (sum.pass || 0) + '/' + (sum.total || 0) + ' 正常';
          } else if (report.overall === 'warn') {
            doctorOverallPill.dataset.tone = 'warning';
            doctorOverallPill.textContent = (sum.pass || 0) + ' 正常 · ' + (sum.warn || 0) + ' 注意';
          } else {
            doctorOverallPill.dataset.tone = 'danger';
            doctorOverallPill.textContent = (sum.fail || 0) + ' 项异常待处理';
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
          titleSpan.textContent = item.title || item.id || '';
          info.appendChild(titleSpan);

          const descSpan = document.createElement('span');
          descSpan.className = 'ptmod-codex-bridge-setting-desc';
          descSpan.textContent = item.detail ? (item.summary + ' — ' + item.detail) : (item.summary || '');
          info.appendChild(descSpan);

          row.appendChild(info);

          const pill = document.createElement('span');
          pill.className = 'ptmod-codex-bridge-pill';
          if (item.status === 'pass') {
            pill.dataset.tone = 'success';
            pill.textContent = '正常';
          } else if (item.status === 'warn') {
            pill.dataset.tone = 'warning';
            pill.textContent = '注意';
          } else {
            pill.dataset.tone = 'danger';
            pill.textContent = '异常';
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
                ? '环境自检完成：全部检查项正常'
                : (report.overall === 'warn' ? '环境自检完成：核心可用，存在提示项' : '环境自检发现异常项，请按提示修复')
            );
          }
        } catch (err) {
          if (showFeedback) showToast('环境自检失败：' + err.message);
        } finally {
          if (runDoctorBtn) runDoctorBtn.disabled = false;
        }
      }

      async function loadSettings() {
        try {
          const res = await apiRequest('/api/settings');
          settingsLoadedOnce = true;
          applySettingsData(res);
        } catch (err) {
          showToast('读取设置失败：' + err.message);
        }
      }

      async function saveSettingPatch(patch, successMsg) {
        try {
          const res = await apiRequest('/api/settings', {
            method: 'POST',
            body: patch
          });
          applySettingsData(res);
          if (successMsg) showToast(successMsg);
          return res;
        } catch (err) {
          showToast('保存设置失败：' + err.message);
          void loadSettings();
          return null;
        }
      }

      function applySidebarStatus(data) {
        const globalBoundConv = data.conversation_id || '';
        const globalBoundTitle = data.conversation_title || '';
        const globalBoundWorkspace = data.conversation_workspace || '';
        const healthy = Boolean(data.sidecar_healthy);
        const sessions = Array.isArray(data.authorized_conversations) ? data.authorized_conversations : [];
        hasZeroGlobalSessions = sessions.length === 0 && !globalBoundConv;

        if (settingsUpdateDot && data.update_available !== undefined) {
          settingsUpdateDot.hidden = !data.update_available;
        }

        let staleConvFilterCleared = false;
        if (selectedConvFilter && !sessions.some(s => s.conversation_id === selectedConvFilter)) {
          selectedConvFilter = '';
          staleConvFilterCleared = Boolean(data.filter_conversation_id);
        }

        heartbeatText.textContent = data.sidecar_seen_seconds_ago != null
          ? ('Sidecar 心跳 ' + data.sidecar_seen_seconds_ago + 's 前')
          : '尚无心跳记录';

        if (!healthy) {
          statusDot.dataset.state = 'offline';
          statusHeadline.textContent = 'Codex Bridge · Sidecar 心跳等待中';
        } else if (sessions.length > 0) {
          statusDot.dataset.state = 'healthy';
          statusHeadline.textContent = globalBoundConv
            ? ('Codex Bridge · 已授权 ' + sessions.length + ' 个会话（★ 默认兜底：' + formatConvDisplay(globalBoundTitle, globalBoundConv, globalBoundWorkspace) + '）')
            : ('Codex Bridge · 已授权 ' + sessions.length + ' 个会话（一对一直连）');
        } else if (globalBoundConv) {
          statusDot.dataset.state = 'healthy';
          statusHeadline.textContent = 'Codex Bridge · 默认兜底 '
            + formatConvDisplay(globalBoundTitle, globalBoundConv, globalBoundWorkspace);
        } else {
          statusDot.dataset.state = 'pending';
          statusHeadline.textContent = 'Codex Bridge · 尚未配对会话';
        }

        bindCurrentBtn.hidden = true;
        if (bindDefaultGroup) bindDefaultGroup.hidden = true;
        if (copyPairingBtn) copyPairingBtn.hidden = true;
        unbindBtn.hidden = true;
        if (unbindGroup) unbindGroup.hidden = true;

        renderAuthorizedSessions(sessions);
        renderConvScopeBar(sessions);

        if (selectedConvFilter) {
          const matched = sessions.find(s => s.conversation_id === selectedConvFilter);
          const matchedName = matched ? (matched.display_title || matched.title || shortUuid(selectedConvFilter)) : shortUuid(selectedConvFilter);
          taskSectionTitle.textContent = '会话任务队列与记录 · ' + matchedName;
        } else {
          taskSectionTitle.textContent = '全局任务队列与历史记录';
        }
        applyTaskSectionCountsAndList(data);
        if (notificationSection) {
          if (notificationSectionTitle) {
            if (selectedConvFilter) {
              const matched = sessions.find(s => s.conversation_id === selectedConvFilter);
              const matchedName = matched ? (matched.display_title || matched.title || shortUuid(selectedConvFilter)) : shortUuid(selectedConvFilter);
              notificationSectionTitle.textContent = '会话上行通知 (notify_codex) · ' + matchedName;
            } else {
              notificationSectionTitle.textContent = '上行独立通知 (Antigravity → Codex · notify_codex)';
            }
          }
          applyNotificationSection(data);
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
            applySidebarStatus(data);
          } else {
            applyAuxStatus(data);
          }
        } catch (err) {
          if (reqSeq < appliedPollSeq) return;
          statusDot.dataset.state = 'offline';
          heartbeatText.textContent = '连接异常：' + err.message;
        } finally {
          if (reqSeq === latestPollSeq) {
            pollInFlight = false;
          }
        }
      }

      if (navTabConsole && navTabSettings) {
        navTabConsole.addEventListener('click', () => {
          activeSidebarTab = 'console';
          applySidebarTabVisibility();
          void pollStatus({ force: true });
        });
        navTabSettings.addEventListener('click', () => {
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
          await saveSettingPatch({ default_timeout_sec: val }, '已更新默认任务超时时间');
        });
      }

      if (saveCustomTimeoutBtn && settingTimeoutCustomInput) {
        const submitCustomTimeout = async () => {
          const rawNum = Number(String(settingTimeoutCustomInput.value || '').trim());
          const mult = Number(settingTimeoutCustomUnit ? settingTimeoutCustomUnit.value : 60) || 60;
          const totalSec = Math.round(rawNum * mult);
          if (!Number.isFinite(rawNum) || rawNum <= 0 || !Number.isInteger(totalSec) || totalSec < 10 || totalSec > 86400) {
            showToast('自定义超时时间需在 10 秒至 86400 秒（1440 分钟）之间');
            return;
          }
          saveCustomTimeoutBtn.disabled = true;
          try {
            await saveSettingPatch({ default_timeout_sec: totalSec }, '已保存自定义任务超时时间');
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
            nextVal ? '已开启 Stop Hook 防忘交卷提醒' : '已关闭 Stop Hook 防忘交卷提醒'
          );
        });
      }

      if (settingAutoAllowToggle) {
        settingAutoAllowToggle.addEventListener('click', async () => {
          const nextVal = settingAutoAllowToggle.getAttribute('aria-checked') !== 'true';
          setSwitchVisual(settingAutoAllowToggle, nextVal);
          await saveSettingPatch(
            { auto_allow_mcp: nextVal },
            nextVal ? '已开启本插件 MCP 工具免确认执行' : '已关闭本插件 MCP 工具免确认执行'
          );
        });
      }

      async function triggerManualUpdateCheck() {
        if (!checkUpdatesBtn) return;
        checkUpdatesBtn.disabled = true;
        const prevLabel = checkUpdatesBtn.textContent;
        checkUpdatesBtn.textContent = '正在检查…';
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
            showToast('发现新版本 v' + res.update.latest_version + '！');
          } else if (res.update && res.update.status === 'rate_limited') {
            showToast(res.update.message || 'GitHub API 请求受限，请稍后再试');
          } else {
            showToast((res.update && res.update.message) || '当前已是最新版本');
          }
        } catch (err) {
          showToast('检查更新失败：' + err.message);
        } finally {
          checkUpdatesBtn.disabled = false;
          checkUpdatesBtn.textContent = prevLabel || '↻ 检查更新';
        }
      }

      if (updateChannelSelect) {
        updateChannelSelect.addEventListener('change', async () => {
          const nextChan = updateChannelSelect.value === 'beta' ? 'beta' : 'stable';
          const saved = await saveSettingPatch(
            { update_channel: nextChan },
            nextChan === 'beta' ? '已切换至测试版 (Beta) 更新渠道' : '已切换至稳定版 (Stable) 更新渠道'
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
            nextVal ? '已开启自动检查更新' : '已关闭自动检查更新'
          );
        });
      }

      if (autoInstallUpdatesToggle) {
        autoInstallUpdatesToggle.addEventListener('click', async () => {
          const nextVal = autoInstallUpdatesToggle.getAttribute('aria-checked') !== 'true';
          setSwitchVisual(autoInstallUpdatesToggle, nextVal);
          await saveSettingPatch(
            { auto_install_updates: nextVal },
            nextVal ? '已开启空闲时自动安装更新' : '已关闭空闲时自动安装更新'
          );
        });
      }

      if (checkUpdatesBtn) {
        checkUpdatesBtn.addEventListener('click', async () => {
          await triggerManualUpdateCheck();
        });
      }

      if (installUpdateBtn) {
        installUpdateBtn.addEventListener('click', async () => {
          installUpdateBtn.disabled = true;
          const prevText = installUpdateBtn.textContent;
          installUpdateBtn.textContent = '正在安装…';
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
            showToast('已更新至 v' + (res.version || expectedVer || '') + '，后台服务即将自动热重载');
          } catch (err) {
            showToast('安装更新失败：' + err.message);
          } finally {
            installUpdateBtn.disabled = false;
            installUpdateBtn.textContent = prevText || '立即更新';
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
                make_default: false
              }
            });
            const promptText = res.pairing_prompt || '';
            showPairingSnippet(promptText);
            const copied = await copyText(promptText);
            showToast(
              copied
                ? '已复制！去目标 Codex 聊天粘贴发送即可一对一连通本会话'
                : '已开启本会话授权并在下方展开配对指令，请手动复制发给 Codex'
            );
            await pollStatus({ force: true });
          } catch (err) {
            showToast('生成配对指令失败：' + err.message);
          } finally {
            copyPairingBtn.disabled = false;
          }
        });
      }

      if (copyPairingAgainBtn) {
        copyPairingAgainBtn.addEventListener('click', async () => {
          if (!lastCopiedPairingText) return;
          const ok = await copyText(lastCopiedPairingText);
          showToast(ok ? '已复制！去目标 Codex 聊天粘贴发送即可一对一连通' : '复制受限，请直接选中文本框复制');
        });
      }

      if (closePairingBtn) {
        closePairingBtn.addEventListener('click', () => {
          showPairingSnippet('');
        });
      }

      if (editAuxLabelBtn && auxLabelEditor && auxLabelInput && saveAuxLabelBtn && cancelAuxLabelBtn) {
        editAuxLabelBtn.addEventListener('click', () => {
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
            if (lastCopiedPairingText && res.pairing_prompt) {
              showPairingSnippet(res.pairing_prompt);
            }
            showToast('已保存当前会话备注');
            await pollStatus({ force: true });
          } catch (err) {
            showToast('保存备注失败：' + err.message);
          } finally {
            saveAuxLabelBtn.disabled = false;
          }
        });
      }

      if (editAuxCodexBtn && auxCodexEditor && auxCodexInput && saveAuxCodexBtn && cancelAuxCodexBtn) {
        editAuxCodexBtn.addEventListener('click', () => {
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
            if (lastCopiedPairingText && res.pairing_prompt) {
              showPairingSnippet(res.pairing_prompt);
            }
            showToast(trimmedId ? '已配对目标 Codex 会话 ID' : '已设为仅保存/轮询模式');
            await pollStatus({ force: true });
          } catch (err) {
            showToast('保存 Codex 配对失败：' + err.message);
          } finally {
            saveAuxCodexBtn.disabled = false;
          }
        });
      }

      bindCurrentBtn.addEventListener('click', async () => {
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
          showToast('已将本对话设为全局默认兜底会话！');
          await pollStatus({ force: true });
        } catch (err) {
          showToast('设置默认会话失败：' + err.message);
        } finally {
          bindCurrentBtn.disabled = false;
        }
      });

      unbindBtn.addEventListener('click', async () => {
        unbindBtn.disabled = true;
        try {
          await apiRequest('/api/unbind', {
            method: 'POST',
            body: unbindTargetConvId ? { conversation_id: unbindTargetConvId } : {}
          });
          showPairingSnippet('');
          showToast('已移除本会话收信授权');
          await pollStatus({ force: true });
        } catch (err) {
          showToast('移除授权失败：' + err.message);
        } finally {
          unbindBtn.disabled = false;
        }
      });

      clearAllBindingsBtn.addEventListener('click', async () => {
        if (!confirmClearAllArmed) {
          confirmClearAllArmed = true;
          clearAllBindingsBtn.textContent = '再次点击确认全部解绑';
          if (confirmClearAllTimer) clearTimeout(confirmClearAllTimer);
          confirmClearAllTimer = setTimeout(() => {
            confirmClearAllArmed = false;
            clearAllBindingsBtn.textContent = '全部解绑';
          }, 3500);
          return;
        }
        if (confirmClearAllTimer) clearTimeout(confirmClearAllTimer);
        confirmClearAllArmed = false;
        clearAllBindingsBtn.textContent = '全部解绑';
        clearAllBindingsBtn.disabled = true;
        try {
          await apiRequest('/api/unbind', {
            method: 'POST',
            body: { clear_authorized: true }
          });
          selectedConvFilter = '';
          showPairingSnippet('');
          showToast('已清空全部已绑定与已授权会话');
          await pollStatus({ force: true });
        } catch (err) {
          showToast('全部解绑失败：' + err.message);
        } finally {
          clearAllBindingsBtn.disabled = false;
        }
      });

      if (clearHistoryBtn) {
        clearHistoryBtn.addEventListener('click', async () => {
          if (!confirmClearHistoryArmed) {
            confirmClearHistoryArmed = true;
            clearHistoryBtn.textContent = '再次点击确认清理 (' + lastCleanableHistoryCount + ')';
            if (confirmClearHistoryTimer) clearTimeout(confirmClearHistoryTimer);
            confirmClearHistoryTimer = setTimeout(() => {
              confirmClearHistoryArmed = false;
              clearHistoryBtn.textContent = '清理历史已完成记录 (' + lastCleanableHistoryCount + ')';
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
            showToast('已清理 ' + (res.deleted_count || 0) + ' 条历史已完成/已关闭记录');
            await pollStatus({ force: true });
          } catch (err) {
            showToast('清理历史记录失败：' + err.message);
          } finally {
            clearHistoryBtn.disabled = false;
          }
        });
      }

      if (clearNotificationsBtn) {
        clearNotificationsBtn.addEventListener('click', async () => {
          if (!confirmClearNotifsArmed) {
            confirmClearNotifsArmed = true;
            clearNotificationsBtn.textContent = '再次点击确认清理 (' + lastProcessedNotifCount + ')';
            if (confirmClearNotifsTimer) clearTimeout(confirmClearNotifsTimer);
            confirmClearNotifsTimer = setTimeout(() => {
              confirmClearNotifsArmed = false;
              clearNotificationsBtn.textContent = '清理已处理通知 (' + lastProcessedNotifCount + ')';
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
            showToast('已清理 ' + (res.deleted_count || 0) + ' 条已处理通知');
            await pollStatus({ force: true });
          } catch (err) {
            showToast('清理通知失败：' + err.message);
          } finally {
            clearNotificationsBtn.disabled = false;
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
          showToast('已清空 ' + (res.cancelled_count || 0) + ' 个排队任务');
          await pollStatus({ force: true });
        } catch (err) {
          showToast('清空失败：' + err.message);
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
  version = '0.4.0',
  home = homedir(),
  codexHome,
  updateManager = null,
  doctorFn = runBridgeDoctor,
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

      if (req.method === 'GET' && url.pathname === '/api/status') {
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
          const hostPairingPrompt = hostConv
            ? buildCodexPairingPrompt({
                conversation_id: hostConv,
                title: hostTitle,
                workspace_name: hostWsName,
                workspace_path: hostWsPath,
                label: hostLabel,
                codex_thread_id: hostCodexId,
                codex_thread_title: hostCodexTitle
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
            const showTasks = true;
            const showNotifications = notifTotalOnHost > 0 || Boolean(hostCodexId || hostCodexBound);

            sendJson(res, 200, {
              version,
              surface: 'aux',
              ...globalMeta,
              queue_counts: showTasks ? scoped.queue_counts : { ...ZERO_QUEUE_COUNTS },
              notification_counts: showNotifications ? scoped.notification_counts : { ...ZERO_NOTIFICATION_COUNTS },
              recent_notifications: showNotifications ? scoped.recent_notifications : [],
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
                codex_thread_id: hostCodexId,
                codex_thread_title: hostCodexTitle,
                codex_delivery_mode: hostCodexMode,
                codex_bound: hostCodexBound,
                pairing_prompt: hostPairingPrompt,
                is_bound: isDefault,
                is_default: isDefault,
                is_authorized: isAuthorizedConv,
                has_active_tasks: activeOnHost > 0,
                has_error_tasks: errorOnHost > 0,
                history_count: totalOnHost,
                notification_count: notifTotalOnHost,
                show_tasks: showTasks,
                show_notifications: showNotifications
              }
            });
            return;
          }

          sendJson(res, 200, {
            version,
            surface: 'aux',
            ...globalMeta,
            queue_counts: { ...ZERO_QUEUE_COUNTS },
            notification_counts: { ...ZERO_NOTIFICATION_COUNTS },
            recent_notifications: [],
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
              codex_thread_id: null,
              codex_thread_title: null,
              codex_delivery_mode: 'poll_only',
              codex_bound: false,
              pairing_prompt: hostPairingPrompt,
              is_bound: false,
              is_default: false,
              is_authorized: false,
              has_active_tasks: false,
              has_error_tasks: false,
              history_count: 0,
              notification_count: 0,
              show_tasks: false,
              show_notifications: false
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
          ...status
        });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/doctor') {
        const report = doctorFn({
          home,
          codexHome: codexHome || effectiveStoreOptions.codexHome,
          codexSqliteHome: effectiveStoreOptions.codexSqliteHome,
          dbPath,
          version,
          env,
          storeOptions: effectiveStoreOptions
        });
        sendJson(res, 200, report);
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
        const result = await effectiveUpdateManager.installUpdate({
          expectedVersion: body.expected_version,
          requireIdle: body.require_idle !== false
        });
        sendJson(res, 200, {
          ...result,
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
            codex_cwd: body.codex_cwd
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

      if (req.method === 'POST' && url.pathname === '/api/tasks/clear-history') {
        const body = await readJsonBody(req);
        const out = clearHistoryTasks(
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

      if (req.method === 'POST' && url.pathname === '/_sidecar/get-conversation-metadata') {
        const body = await readJsonBody(req);
        const metadata = await fetchConversationMetadata(body?.conversationId, env);
        sendJson(res, 200, metadata);
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      const status = err?.isBridgeError ? 400 : 500;
      sendJson(res, status, { error: err?.message || 'Internal server error' });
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
