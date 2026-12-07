import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  DEFAULT_API_ATTACHMENT_MAX_BYTES,
  DEFAULT_READ_ATTACHMENT_CHARS,
  DEFAULT_READ_ATTACHMENT_LINES,
  INLINE_PROMPT_LIMIT,
  INLINE_RESULT_LIMIT,
  MAX_API_ATTACHMENT_MAX_BYTES,
  MAX_EXPLICIT_ATTACHMENTS,
  MAX_READ_ATTACHMENT_CHARS,
  MAX_READ_ATTACHMENT_LINES,
  MIN_READ_ATTACHMENT_CHARS,
  buildOffloadedInlineEnvelope,
  formatAttachmentMetadata,
  isValidAttachmentId,
  readVerifiedAttachmentBuffer,
  removeManagedAttachmentFiles,
  sliceHeadWithoutSplittingSurrogate,
  sweepOrphanedDiskAttachments,
  writeManagedAttachmentFile
} from './attachments.mjs';
import { BIND_PREFIX } from './bind-constants.mjs';
import {
  DEFAULT_ASK_CODEX_TIMEOUT_SEC,
  MAX_ASK_CODEX_TIMEOUT_SEC,
  MIN_ASK_CODEX_TIMEOUT_SEC,
  VALID_CODEX_MODEL_RE,
  VALID_CODEX_SANDBOX_MODES,
  VALID_CODEX_SESSION_ID_RE,
  VALID_CODEX_SESSION_MODES,
  runCodexExecProcess,
  validateExistingDirectory
} from './codex-exec.mjs';
import {
  createCodexInspectionSession,
  enqueueCodexNotificationViaCli,
  formatNotificationForCodexQueue,
  inspectCodexNotificationDelivery,
  isCodexThreadCurrentlyBusy,
  lookupCodexThreadMetadata,
  resolveCodexCliCommand,
  resolveCodexSqliteDir
} from './codex-notify.mjs';
import {
  normalizeWorkspaceForStorage,
  parseWorkspaceUris,
  pickDisplayTitle,
  resolveConversationMetadata
} from './conversation-titles.mjs';

const { DatabaseSync } = process.getBuiltinModule?.('node:sqlite')
  || createRequire(import.meta.url)('node:sqlite');

export {
  BIND_PREFIX,
  DEFAULT_ASK_CODEX_TIMEOUT_SEC,
  DEFAULT_READ_ATTACHMENT_CHARS,
  INLINE_PROMPT_LIMIT,
  INLINE_RESULT_LIMIT,
  MAX_ASK_CODEX_TIMEOUT_SEC,
  MAX_READ_ATTACHMENT_CHARS,
  MIN_ASK_CODEX_TIMEOUT_SEC,
  MIN_READ_ATTACHMENT_CHARS
};
export const CURRENT_SCHEMA_VERSION = 5;
export const BIND_CODE_TTL_SEC = 1800;
export const MAX_PROMPT = 1_000_000;
export const MAX_RESULT = 2_000_000;
export const MAX_SUMMARY = 4000;
export const MAX_EVIDENCE_PATHS = 50;
export const MAX_EVIDENCE_PATH_LEN = 1024;
export const MAX_PROGRESS = 2000;
export const MAX_TITLE = 120;
export const MAX_REASON = 500;
export const MAX_QUEUE_DEPTH = 20;
export const MAX_WAIT_SECONDS = 30;
export const DELIVERY_TIMEOUT_SEC = 35;
export const DEFAULT_RESULT_TIMEOUT_SEC = 1800;
export const MIN_TIMEOUT_SECONDS = 10;
export const MAX_TIMEOUT_SECONDS = 86400;
export const SIDECAR_HEALTHY_SEC = 10;
export const MAX_TERMINAL_HISTORY_RETENTION = 500;

export const NOTIFICATION_STATUS_LABELS = Object.freeze({
  saved: '已保存',
  delivered_to_chat: '已送达聊天',
  processed_by_codex: 'Codex 已处理'
});
export const NOTIFICATION_STATUS_LABELS_EN = Object.freeze({
  saved: 'Saved',
  delivered_to_chat: 'Delivered to Chat',
  processed_by_codex: 'Processed by Codex'
});
const NOTIFICATION_STATE_RANK = Object.freeze({
  saved: 0,
  delivered_to_chat: 1,
  processed_by_codex: 2
});

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BIND_CODE_RE = /^[0-9a-f]{24}$/;
const TASK_FROM_CODEX_ID_RE = /Task from Codex\.\s*Task ID:\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
const AUTO_MIGRATION_LABEL = 'Migrated from prototype';

export const ACTIVE_STATUSES = new Set(['queued', 'sending', 'sent']);
export const QUEUE_BLOCKING_STATUSES = new Set([
  'sending',
  'sent',
  'delivery_unknown',
  'result_timeout'
]);
export const CANCELLABLE_STATUSES = new Set([
  'queued',
  'sending',
  'sent',
  'delivery_unknown',
  'result_timeout'
]);
export const REPLY_ACCEPTING_STATUSES = new Set([
  'queued',
  'sending',
  'sent',
  'delivery_unknown',
  'result_timeout'
]);
export const TERMINAL_HISTORY_STATUSES = new Set([
  'done',
  'cancelled',
  'send_failed'
]);

export class BridgeError extends Error {
  constructor(message, code = 'BRIDGE_ERROR') {
    super(message);
    this.name = 'BridgeError';
    this.code = code;
    this.isBridgeError = true;
  }
}

function nowSec(options) {
  return typeof options?.now === 'function' ? options.now() : Date.now() / 1000;
}

function resolveResultTimeoutSec(options, db = null) {
  if (Number.isFinite(options?.resultTimeoutSec) && options.resultTimeoutSec > 0) {
    return options.resultTimeoutSec;
  }
  const envVal = Number(process.env.AGY_CODEX_BRIDGE_RESULT_TIMEOUT_SEC);
  if (Number.isFinite(envVal) && envVal >= MIN_TIMEOUT_SECONDS) return envVal;
  if (db) {
    const storedVal = Number(readSetting(db, 'default_timeout_sec'));
    if (
      Number.isInteger(storedVal)
      && storedVal >= MIN_TIMEOUT_SECONDS
      && storedVal <= MAX_TIMEOUT_SECONDS
    ) {
      return storedVal;
    }
  }
  return DEFAULT_RESULT_TIMEOUT_SEC;
}

export function normalizeUuid(value, fieldName = 'conversation_id') {
  if (typeof value !== 'string' || !UUID_RE.test(value.trim())) {
    throw new BridgeError(`${fieldName} must be a valid UUID`, 'INVALID_UUID');
  }
  return value.trim().toLowerCase();
}

export function validateText(value, limit, fieldName) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit || value.includes('\0')) {
    throw new BridgeError(`${fieldName} must be a non-empty string up to ${limit} characters`, 'INVALID_TEXT');
  }
  return value;
}

export function validateOptionalText(value, limit, fieldName) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || value.length > limit || value.includes('\0')) {
    throw new BridgeError(`${fieldName} must be a string up to ${limit} characters`, 'INVALID_TEXT');
  }
  const trimmed = value.trim();
  return trimmed || null;
}

function validateOptionalBodyText(value, limit, fieldName) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || value.length > limit || value.includes('\0')) {
    throw new BridgeError(`${fieldName} must be a string up to ${limit} characters`, 'INVALID_TEXT');
  }
  return value.trim() ? value : null;
}

function validateWaitSeconds(waitSeconds) {
  if (waitSeconds === undefined || waitSeconds === null) return 0;
  if (!Number.isInteger(waitSeconds) || waitSeconds < 0 || waitSeconds > MAX_WAIT_SECONDS) {
    throw new BridgeError(`wait_seconds must be an integer between 0 and ${MAX_WAIT_SECONDS}`, 'INVALID_WAIT');
  }
  return waitSeconds;
}

function validateOptionalTimeoutSeconds(timeoutSeconds, fieldName = 'timeout_seconds') {
  if (timeoutSeconds === undefined || timeoutSeconds === null) return null;
  if (
    !Number.isInteger(timeoutSeconds)
    || timeoutSeconds < MIN_TIMEOUT_SECONDS
    || timeoutSeconds > MAX_TIMEOUT_SECONDS
  ) {
    throw new BridgeError(
      `${fieldName} must be an integer between ${MIN_TIMEOUT_SECONDS} and ${MAX_TIMEOUT_SECONDS}`,
      'INVALID_TIMEOUT'
    );
  }
  return timeoutSeconds;
}

function validateOptionalPercent(percent) {
  if (percent === undefined || percent === null) return null;
  if (!Number.isInteger(percent) || percent < 0 || percent > 100) {
    throw new BridgeError('percent must be an integer between 0 and 100', 'INVALID_PERCENT');
  }
  return percent;
}

export function validateCodexThreadRef(value, fieldName = 'codex_thread_id') {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > MAX_TITLE || /[\r\n\0]/.test(value)) {
    throw new BridgeError(
      `${fieldName} must be a non-empty Codex session UUID or thread name up to ${MAX_TITLE} characters`,
      'INVALID_CODEX_THREAD'
    );
  }
  const trimmed = value.trim();
  return UUID_RE.test(trimmed) ? trimmed.toLowerCase() : trimmed;
}

function validateOptionalCodexThreadRef(value, fieldName = 'codex_thread_id') {
  if (value === undefined || value === null || value === '') return null;
  return validateCodexThreadRef(value, fieldName);
}

function validateOptionalDeliveryMode(value, fieldName = 'delivery_mode') {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !['auto', 'poll_only'].includes(value.trim())) {
    throw new BridgeError(`${fieldName} must be either "auto" or "poll_only"`, 'INVALID_DELIVERY_MODE');
  }
  return value.trim();
}

export function validateOptionalClientKind(value, fieldName = 'client') {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') {
    throw new BridgeError(`${fieldName} must be "codex" or "claude-code"`, 'INVALID_CLIENT');
  }
  const clean = value.trim().toLowerCase();
  if (clean === 'codex') return 'codex';
  if (clean === 'claude-code' || clean === 'claude') return 'claude-code';
  throw new BridgeError(`${fieldName} must be "codex" or "claude-code"`, 'INVALID_CLIENT');
}

export function resolveEffectiveClientKind(explicitClient, options = {}) {
  const explicit = validateOptionalClientKind(explicitClient, 'client');
  if (explicit) return explicit;
  const envVal = String((options?.env || process.env)?.AGY_BRIDGE_CLIENT || '').trim().toLowerCase();
  if (envVal === 'claude-code' || envVal === 'claude') {
    return 'claude-code';
  }
  return 'codex';
}

function validateExplicitAttachments(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new BridgeError('attachments must be an array of { title?, content, ext? } objects', 'INVALID_ATTACHMENTS');
  }
  if (value.length > MAX_EXPLICIT_ATTACHMENTS) {
    throw new BridgeError(`attachments may contain at most ${MAX_EXPLICIT_ATTACHMENTS} items`, 'INVALID_ATTACHMENTS');
  }
  const out = [];
  for (let i = 0; i < value.length; i++) {
    const item = value[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new BridgeError(`attachments[${i}] must be a JSON object`, 'INVALID_ATTACHMENTS');
    }
    const content = validateText(item.content, MAX_RESULT, `attachments[${i}].content`);
    const title = validateOptionalText(item.title, MAX_TITLE, `attachments[${i}].title`);
    const ext = validateOptionalText(item.ext, 16, `attachments[${i}].ext`);
    out.push({ title, content, ext });
  }
  return out;
}

export function validateEvidencePaths(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new BridgeError('evidence_paths must be an array of file/directory path strings', 'INVALID_EVIDENCE_PATHS');
  }
  if (value.length > MAX_EVIDENCE_PATHS) {
    throw new BridgeError(`evidence_paths may contain at most ${MAX_EVIDENCE_PATHS} items`, 'INVALID_EVIDENCE_PATHS');
  }
  const seen = new Set();
  const out = [];
  for (let i = 0; i < value.length; i++) {
    const item = value[i];
    if (typeof item !== 'string' || !item.trim() || item.trim().length > MAX_EVIDENCE_PATH_LEN || /[\r\n\0]/.test(item)) {
      throw new BridgeError(
        `evidence_paths[${i}] must be a non-empty path string up to ${MAX_EVIDENCE_PATH_LEN} characters without control characters`,
        'INVALID_EVIDENCE_PATHS'
      );
    }
    const clean = item.trim();
    if (!seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

export function buildCodexPairingPrompt({
  conversation_id,
  title,
  workspace_name,
  workspace_path,
  label,
  codex_thread_id,
  codex_thread_title,
  lang = 'zh-CN'
} = {}) {
  const cleanConv = normalizeUuid(conversation_id, 'conversation_id');
  const cleanTitle = typeof title === 'string' && title.trim() ? title.trim() : null;
  const cleanLabel = typeof label === 'string' && label.trim() && label.trim() !== AUTO_MIGRATION_LABEL
    ? label.trim()
    : null;
  const wsName = typeof workspace_name === 'string' && workspace_name.trim() ? workspace_name.trim() : null;
  const wsPath = typeof workspace_path === 'string' && workspace_path.trim() ? workspace_path.trim() : null;
  const cleanCodexId = typeof codex_thread_id === 'string' && codex_thread_id.trim() ? codex_thread_id.trim() : null;
  const cleanCodexTitle = typeof codex_thread_title === 'string' && codex_thread_title.trim() ? codex_thread_title.trim() : null;

  if (lang === 'en') {
    const enLines = [
      'Connect to the following Antigravity session 1-to-1 via the `codex_bridge` MCP server (no global default change needed):',
      `- Session title: ${cleanTitle || cleanLabel || 'Untitled Conversation'}`
    ];
    if (cleanLabel && cleanTitle && cleanLabel !== cleanTitle) {
      enLines.push(`- Label: ${cleanLabel}`);
    }
    if (wsName && wsPath && wsPath !== wsName) {
      enLines.push(`- Workspace: ${wsName} (${wsPath})`);
    } else if (wsPath || wsName) {
      enLines.push(`- Workspace: ${wsPath || wsName}`);
    }
    enLines.push(`- conversation_id: \`${cleanConv}\``);
    if (cleanCodexId) {
      enLines.push(`- Paired Codex chat for notifications: ${cleanCodexTitle ? `${cleanCodexTitle} (\`${cleanCodexId}\`)` : `\`${cleanCodexId}\``}`);
    }
    enLines.push(
      `When dispatching tasks or checking status, pass \`conversation_id: "${cleanConv}"\` explicitly to \`send_task\` / \`get_status\`, and poll \`get_result\` (or inspect large artifacts via \`read_attachment\`).`
    );
    enLines.push(
      `To receive standalone notifications (\`notify_codex\`) from this Antigravity session without an active \`task_id\`, read \`CODEX_THREAD_ID\` from your environment and call \`bind_codex_chat\` with \`conversation_id: "${cleanConv}"\` and \`codex_thread_id\` (or pass \`delivery_mode: "poll_only"\` and use \`get_notifications\` / \`ack_notification\` if \`CODEX_THREAD_ID\` is unavailable).`
    );
    return enLines.join('\n');
  }

  const lines = [
    '请通过 `codex_bridge` MCP 定向连接以下 Antigravity 会话（一对一派单，无需改动全局默认绑定）：',
    `- 会话标题：${cleanTitle || cleanLabel || '未命名对话'}`
  ];
  if (cleanLabel && cleanTitle && cleanLabel !== cleanTitle) {
    lines.push(`- 备注标签：${cleanLabel}`);
  }
  if (wsName && wsPath && wsPath !== wsName) {
    lines.push(`- 所属工作区：${wsName} (${wsPath})`);
  } else if (wsPath || wsName) {
    lines.push(`- 所属工作区：${wsPath || wsName}`);
  }
  lines.push(`- conversation_id：\`${cleanConv}\``);
  if (cleanCodexId) {
    lines.push(`- 已绑定接收通知的 Codex 会话：${cleanCodexTitle ? `${cleanCodexTitle} (\`${cleanCodexId}\`)` : `\`${cleanCodexId}\``}`);
  }
  lines.push(
    `后续向 Antigravity 派发任务或查询状态时，请在 \`send_task\` / \`get_status\` 中显式传入 \`conversation_id: "${cleanConv}"\`，并用 \`get_result\` 轮询实时进度与最终回执。`
  );
  lines.push(
    `如需接收该 Antigravity 会话在无 \`task_id\` 时主动发来的独立通知（\`notify_codex\`），请读取当前环境 \`CODEX_THREAD_ID\` 并调用 \`bind_codex_chat\`（传入 \`conversation_id: "${cleanConv}"\` 与 \`codex_thread_id\`；若当前宿主无本地 \`CODEX_THREAD_ID\`，可传 \`delivery_mode: "poll_only"\` 并通过 \`get_notifications\` / \`ack_notification\` 处理）。`
  );
  return lines.join('\n');
}

export function buildClaudePairingPrompt({
  conversation_id,
  title,
  workspace_name,
  workspace_path,
  label,
  lang = 'zh-CN'
} = {}) {
  const cleanConv = normalizeUuid(conversation_id, 'conversation_id');
  const cleanTitle = typeof title === 'string' && title.trim() ? title.trim() : null;
  const cleanLabel = typeof label === 'string' && label.trim() && label.trim() !== AUTO_MIGRATION_LABEL
    ? label.trim()
    : null;
  const wsName = typeof workspace_name === 'string' && workspace_name.trim() ? workspace_name.trim() : null;
  const wsPath = typeof workspace_path === 'string' && workspace_path.trim() ? workspace_path.trim() : null;

  if (lang === 'en') {
    const enLines = [
      'Connect to the following Antigravity session 1-to-1 via the `codex_bridge` MCP server from Claude Code:',
      `- Session title: ${cleanTitle || cleanLabel || 'Untitled Conversation'}`
    ];
    if (cleanLabel && cleanTitle && cleanLabel !== cleanTitle) {
      enLines.push(`- Label: ${cleanLabel}`);
    }
    if (wsName && wsPath && wsPath !== wsName) {
      enLines.push(`- Workspace: ${wsName} (${wsPath})`);
    } else if (wsPath || wsName) {
      enLines.push(`- Workspace: ${wsPath || wsName}`);
    }
    enLines.push(`- conversation_id: \`${cleanConv}\``);
    enLines.push(
      `Pass \`conversation_id: "${cleanConv}"\` explicitly to \`send_task\` / \`get_status\`, poll \`get_result\` for live progress and final answers, and use \`read_attachment\` if large payloads are offloaded.`
    );
    enLines.push(
      `To receive standalone notifications (\`notify_codex\`) from this Antigravity session, call \`bind_codex_chat\` with \`conversation_id: "${cleanConv}"\`, \`delivery_mode: "poll_only"\`, and \`client: "claude-code"\`, then check \`get_notifications\` and acknowledge via \`ack_notification\`.`
    );
    return enLines.join('\n');
  }

  const lines = [
    '请在 Claude Code 中通过 `codex_bridge` MCP 一对一连接以下 Antigravity 会话（无需改动全局默认绑定）：',
    `- 会话标题：${cleanTitle || cleanLabel || '未命名对话'}`
  ];
  if (cleanLabel && cleanTitle && cleanLabel !== cleanTitle) {
    lines.push(`- 备注标签：${cleanLabel}`);
  }
  if (wsName && wsPath && wsPath !== wsName) {
    lines.push(`- 所属工作区：${wsName} (${wsPath})`);
  } else if (wsPath || wsName) {
    lines.push(`- 所属工作区：${wsPath || wsName}`);
  }
  lines.push(`- conversation_id：\`${cleanConv}\``);
  lines.push(
    `后续向 Antigravity 派发任务或查询状态时，请在 \`send_task\` / \`get_status\` 中显式传入 \`conversation_id: "${cleanConv}"\`，并用 \`get_result\` 轮询进度与最终回执（大文本附件可通过 \`read_attachment\` 分片读取）。`
  );
  lines.push(
    `如需接收该 Antigravity 会话主动发来的独立通知（\`notify_codex\`），请调用 \`bind_codex_chat\`（传入 \`conversation_id: "${cleanConv}"\`、\`delivery_mode: "poll_only"\` 与 \`client: "claude-code"\`），并通过 \`get_notifications\` / \`ack_notification\` 读取与确认。`
  );
  return lines.join('\n');
}

function openDatabase(dbPath) {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
  return db;
}

function withDb(dbPath, fn) {
  const db = openDatabase(dbPath);
  try {
    ensureSchemaOnConnection(db);
    return fn(db);
  } finally {
    try { db.close(); } catch {}
  }
}

function inImmediateTx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    throw err;
  }
}

function readUserVersion(db) {
  const row = db.prepare('PRAGMA user_version').get();
  return Number(row?.user_version || 0);
}

function hasAllCoreTables(db) {
  const row = db.prepare(`
    SELECT COUNT(*) AS cnt
    FROM sqlite_master
    WHERE type = 'table'
      AND name IN ('settings', 'authorized_conversations', 'jobs', 'notifications', 'codex_asks', 'attachments')
  `).get();
  return Number(row?.cnt || 0) === 6;
}

function ensureSchemaOnConnection(db) {
  if (readUserVersion(db) >= CURRENT_SCHEMA_VERSION && hasAllCoreTables(db)) {
    return;
  }

  inImmediateTx(db, () => {
    if (readUserVersion(db) >= CURRENT_SCHEMA_VERSION && hasAllCoreTables(db)) {
      return;
    }

    db.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS authorized_conversations (
        conversation_id TEXT PRIMARY KEY,
        label TEXT,
        workspace TEXT,
        codex_thread_id TEXT,
        codex_thread_title TEXT,
        codex_cwd TEXT,
        codex_delivery_mode TEXT,
        codex_bound_at REAL,
        client_kind TEXT,
        bound_at REAL NOT NULL,
        last_used_at REAL NOT NULL
      );
      CREATE TABLE IF NOT EXISTS jobs (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        conversation_id TEXT NOT NULL,
        title TEXT,
        prompt TEXT NOT NULL,
        status TEXT NOT NULL,
        result TEXT,
        error TEXT,
        timeout_sec INTEGER,
        progress TEXT,
        progress_percent INTEGER,
        progress_at REAL,
        progress_count INTEGER NOT NULL DEFAULT 0,
        stop_reminded INTEGER NOT NULL DEFAULT 0,
        client_kind TEXT,
        created REAL NOT NULL,
        updated REAL NOT NULL
      );
      CREATE TABLE IF NOT EXISTS notifications (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        conversation_id TEXT NOT NULL,
        codex_thread_id TEXT,
        codex_thread_title TEXT,
        title TEXT,
        summary TEXT NOT NULL,
        message TEXT,
        evidence_paths TEXT,
        related_task_id TEXT,
        status TEXT NOT NULL,
        transport_status TEXT NOT NULL,
        delivery_mode TEXT NOT NULL,
        codex_queue_id TEXT,
        codex_client_id TEXT,
        codex_queue_popped_at REAL,
        codex_turn_id TEXT,
        codex_turn_status TEXT,
        wake_attempted INTEGER NOT NULL DEFAULT 0,
        wake_succeeded INTEGER NOT NULL DEFAULT 0,
        host_capability_note TEXT,
        ack_note TEXT,
        delivered_at REAL,
        processed_at REAL,
        created REAL NOT NULL,
        updated REAL NOT NULL
      );
      CREATE TABLE IF NOT EXISTS codex_asks (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        conversation_id TEXT,
        title TEXT,
        prompt TEXT NOT NULL,
        response TEXT,
        error TEXT,
        status TEXT NOT NULL,
        sandbox TEXT NOT NULL,
        session_mode TEXT NOT NULL,
        codex_session_id TEXT,
        model TEXT,
        cwd TEXT,
        timeout_sec INTEGER,
        runner_pid INTEGER,
        duration_ms INTEGER,
        created_at REAL NOT NULL,
        updated_at REAL NOT NULL
      );
      CREATE TABLE IF NOT EXISTS attachments (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        source_kind TEXT NOT NULL,
        source_id TEXT NOT NULL,
        conversation_id TEXT,
        field_name TEXT,
        title TEXT,
        ext TEXT NOT NULL DEFAULT 'txt',
        rel_path TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        byte_size INTEGER NOT NULL,
        char_count INTEGER NOT NULL,
        line_count INTEGER NOT NULL,
        preview_head TEXT,
        preview_tail TEXT,
        created REAL NOT NULL
      );
    `);

    const authCols = new Set(db.prepare('PRAGMA table_info(authorized_conversations)').all().map(c => c.name));
    if (!authCols.has('workspace')) {
      db.exec('ALTER TABLE authorized_conversations ADD COLUMN workspace TEXT');
    }
    if (!authCols.has('codex_thread_id')) {
      db.exec('ALTER TABLE authorized_conversations ADD COLUMN codex_thread_id TEXT');
    }
    if (!authCols.has('codex_thread_title')) {
      db.exec('ALTER TABLE authorized_conversations ADD COLUMN codex_thread_title TEXT');
    }
    if (!authCols.has('codex_cwd')) {
      db.exec('ALTER TABLE authorized_conversations ADD COLUMN codex_cwd TEXT');
    }
    if (!authCols.has('codex_delivery_mode')) {
      db.exec('ALTER TABLE authorized_conversations ADD COLUMN codex_delivery_mode TEXT');
    }
    if (!authCols.has('codex_bound_at')) {
      db.exec('ALTER TABLE authorized_conversations ADD COLUMN codex_bound_at REAL');
    }
    if (!authCols.has('client_kind')) {
      db.exec('ALTER TABLE authorized_conversations ADD COLUMN client_kind TEXT');
    }

    const notifCols = new Set(db.prepare('PRAGMA table_info(notifications)').all().map(c => c.name));
    if (!notifCols.has('codex_thread_title')) {
      db.exec('ALTER TABLE notifications ADD COLUMN codex_thread_title TEXT');
    }
    if (!notifCols.has('codex_queue_popped_at')) {
      db.exec('ALTER TABLE notifications ADD COLUMN codex_queue_popped_at REAL');
    }

    // Seamless non-destructive upgrades for existing SQLite files
    const cols = new Set(db.prepare('PRAGMA table_info(jobs)').all().map(c => c.name));
    if (!cols.has('title')) {
      db.exec('ALTER TABLE jobs ADD COLUMN title TEXT');
    }
    if (!cols.has('created')) {
      db.exec('ALTER TABLE jobs ADD COLUMN created REAL');
      db.exec('UPDATE jobs SET created = updated WHERE created IS NULL');
    }
    if (!cols.has('timeout_sec')) {
      db.exec('ALTER TABLE jobs ADD COLUMN timeout_sec INTEGER');
    }
    if (!cols.has('progress')) {
      db.exec('ALTER TABLE jobs ADD COLUMN progress TEXT');
    }
    if (!cols.has('progress_percent')) {
      db.exec('ALTER TABLE jobs ADD COLUMN progress_percent INTEGER');
    }
    if (!cols.has('progress_at')) {
      db.exec('ALTER TABLE jobs ADD COLUMN progress_at REAL');
    }
    if (!cols.has('progress_count')) {
      db.exec('ALTER TABLE jobs ADD COLUMN progress_count INTEGER NOT NULL DEFAULT 0');
    }
    if (!cols.has('stop_reminded')) {
      db.exec('ALTER TABLE jobs ADD COLUMN stop_reminded INTEGER NOT NULL DEFAULT 0');
    }
    if (!cols.has('client_kind')) {
      db.exec('ALTER TABLE jobs ADD COLUMN client_kind TEXT');
    }

    const askCols = new Set(db.prepare('PRAGMA table_info(codex_asks)').all().map(c => c.name));
    if (!askCols.has('model')) {
      db.exec('ALTER TABLE codex_asks ADD COLUMN model TEXT');
    }
    if (!askCols.has('timeout_sec')) {
      db.exec('ALTER TABLE codex_asks ADD COLUMN timeout_sec INTEGER');
    }
    if (!askCols.has('runner_pid')) {
      db.exec('ALTER TABLE codex_asks ADD COLUMN runner_pid INTEGER');
    }

    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_jobs_conv_status ON jobs(conversation_id, status);
      CREATE INDEX IF NOT EXISTS idx_jobs_updated ON jobs(updated DESC);
      CREATE INDEX IF NOT EXISTS idx_notifications_conv_status ON notifications(conversation_id, status);
      CREATE INDEX IF NOT EXISTS idx_notifications_thread_status ON notifications(codex_thread_id, status);
      CREATE INDEX IF NOT EXISTS idx_notifications_updated ON notifications(updated DESC);
      CREATE INDEX IF NOT EXISTS idx_codex_asks_conv ON codex_asks(conversation_id, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_codex_asks_updated ON codex_asks(updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_attachments_source ON attachments(source_kind, source_id);
      CREATE INDEX IF NOT EXISTS idx_attachments_conv ON attachments(conversation_id);
    `);

    // Ensure current bound conversation_id is also present in authorized_conversations
    const currentBound = readSetting(db, 'conversation_id');
    if (currentBound && UUID_RE.test(currentBound)) {
      const ts = Number(readSetting(db, 'bound_at')) || (Date.now() / 1000);
      db.prepare(`
        INSERT OR IGNORE INTO authorized_conversations (conversation_id, label, workspace, bound_at, last_used_at)
        VALUES (?, NULL, NULL, ?, ?)
      `).run(currentBound.toLowerCase(), ts, ts);
    }

    db.exec(`PRAGMA user_version = ${CURRENT_SCHEMA_VERSION}`);
  });
}

function readSetting(db, key) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : null;
}

function saveSetting(db, key, value) {
  db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(key, String(value));
}

function deleteSetting(db, key) {
  db.prepare('DELETE FROM settings WHERE key = ?').run(key);
}

function insertAttachmentRecordOnDb(
  db,
  att,
  { sourceKind, sourceId, conversationId = null, fieldName = null, now }
) {
  db.prepare(`
    INSERT INTO attachments (
      id, source_kind, source_id, conversation_id, field_name, title, ext, rel_path,
      sha256, byte_size, char_count, line_count, preview_head, preview_tail, created
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    att.id,
    sourceKind,
    sourceId,
    conversationId,
    fieldName,
    att.title ?? null,
    att.ext || 'txt',
    att.rel_path,
    att.sha256,
    att.byte_size,
    att.char_count,
    att.line_count,
    att.preview_head ?? '',
    att.preview_tail ?? '',
    now
  );
}

function loadAttachmentsBySourceIdsOnDb(db, dbPath, sourceIds, allowedSourceKinds = null) {
  const uniqueIds = [...new Set((sourceIds || []).filter(Boolean))];
  const map = new Map();
  if (uniqueIds.length === 0) return map;
  const idPlaceholders = uniqueIds.map(() => '?').join(', ');
  let sql = `SELECT * FROM attachments WHERE source_id IN (${idPlaceholders})`;
  const params = [...uniqueIds];
  if (Array.isArray(allowedSourceKinds) && allowedSourceKinds.length > 0) {
    sql += ` AND source_kind IN (${allowedSourceKinds.map(() => '?').join(', ')})`;
    params.push(...allowedSourceKinds);
  }
  sql += ' ORDER BY seq ASC';
  const rows = db.prepare(sql).all(...params);
  for (const row of rows) {
    const list = map.get(row.source_id) || [];
    list.push(formatAttachmentMetadata(dbPath, row));
    map.set(row.source_id, list);
  }
  return map;
}

function collectAndDeleteOrphanedAttachmentsInTx(db) {
  const orphanRows = db.prepare(`
    SELECT id, rel_path
    FROM attachments
    WHERE (
      source_kind IN ('task_prompt', 'task_result', 'task_attachment')
      AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.id = attachments.source_id)
    ) OR (
      source_kind IN ('notification_message', 'notification_attachment')
      AND NOT EXISTS (SELECT 1 FROM notifications n WHERE n.id = attachments.source_id)
    ) OR (
      source_kind IN ('codex_ask_prompt', 'codex_ask_response', 'codex_ask_attachment')
      AND NOT EXISTS (SELECT 1 FROM codex_asks a WHERE a.id = attachments.source_id)
    )
  `).all();

  if (orphanRows.length > 0) {
    const delStmt = db.prepare('DELETE FROM attachments WHERE id = ?');
    for (const r of orphanRows) {
      delStmt.run(r.id);
    }
  }

  const remainingRows = db.prepare('SELECT rel_path FROM attachments').all();
  return {
    deletedAttachmentRows: orphanRows.length,
    orphanRelPaths: orphanRows.map(r => r.rel_path).filter(Boolean),
    validRelPathsSet: new Set(remainingRows.map(r => r.rel_path).filter(Boolean))
  };
}

function finalizeOrphanedDiskCleanup(dbPath, cleanupPlan, options = {}) {
  if (!cleanupPlan) return 0;
  let removedFiles = 0;
  if (Array.isArray(cleanupPlan.orphanRelPaths) && cleanupPlan.orphanRelPaths.length > 0) {
    removedFiles += removeManagedAttachmentFiles(dbPath, cleanupPlan.orphanRelPaths);
  }
  if (cleanupPlan.validRelPathsSet) {
    removedFiles += sweepOrphanedDiskAttachments(
      dbPath,
      cleanupPlan.validRelPathsSet,
      options?.orphanSweepOptions || {}
    );
  }
  return removedFiles;
}

function formatTimeoutDurationText(timeoutSec) {
  if (timeoutSec >= 60 && timeoutSec % 60 === 0) {
    return `${Math.round(timeoutSec / 60)} minutes`;
  }
  if (timeoutSec >= 120) {
    return `${Math.round(timeoutSec / 60)} minutes`;
  }
  return `${Math.round(timeoutSec)} seconds`;
}

function defaultIsPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function expireStaleRunningAsks(db, now, options = {}) {
  const runningRows = db.prepare(`
    SELECT id, timeout_sec, runner_pid, created_at, updated_at
    FROM codex_asks
    WHERE status = 'running'
  `).all();
  if (runningRows.length === 0) return;

  const checkPidAlive = typeof options?.isPidAliveFn === 'function'
    ? options.isPidAliveFn
    : defaultIsPidAlive;

  const markDeadStmt = db.prepare(`
    UPDATE codex_asks
    SET status = 'failed',
        error = COALESCE(error, 'codex exec runner process terminated unexpectedly before recording completion.'),
        runner_pid = NULL,
        duration_ms = COALESCE(duration_ms, ?),
        updated_at = ?
    WHERE id = ? AND status = 'running'
  `);
  const markTimedOutStmt = db.prepare(`
    UPDATE codex_asks
    SET status = 'timed_out',
        error = COALESCE(error, 'codex exec process did not finish before timeout window expired.'),
        runner_pid = NULL,
        duration_ms = COALESCE(duration_ms, ?),
        updated_at = ?
    WHERE id = ? AND status = 'running'
  `);

  for (const r of runningRows) {
    const pid = r.runner_pid != null ? Number(r.runner_pid) : null;
    const elapsedMs = Math.max(0, Math.round((now - Number(r.created_at ?? r.updated_at ?? now)) * 1000));
    if (Number.isInteger(pid) && pid > 0 && !checkPidAlive(pid)) {
      markDeadStmt.run(elapsedMs, now, r.id);
      continue;
    }
    const rawTimeout = r.timeout_sec != null ? Number(r.timeout_sec) : null;
    const deadlineSec = (Number.isFinite(rawTimeout) && rawTimeout > 0)
      ? (rawTimeout + 15)
      : (MAX_ASK_CODEX_TIMEOUT_SEC + 60);
    if (now > Number(r.updated_at) + deadlineSec) {
      markTimedOutStmt.run(elapsedMs, now, r.id);
    }
  }
}

function expireStaleJobs(db, now, options) {
  const defaultTimeoutSec = resolveResultTimeoutSec(options, db);
  db.prepare(`
    UPDATE jobs
    SET status = 'delivery_unknown',
        error = ?,
        updated = ?
    WHERE status = 'sending' AND updated < ?
  `).run(
    'The Sidecar did not confirm delivery within timeout (conversation queue paused to prevent duplicate dispatch). A late submit_result or report_progress can still resume/complete this task, or call cancel_task to advance.',
    now,
    now - DELIVERY_TIMEOUT_SEC - 15
  );

  const staleSentRows = db.prepare(`
    SELECT id, COALESCE(timeout_sec, ?) AS eff_timeout
    FROM jobs
    WHERE status = 'sent' AND updated < (? - COALESCE(timeout_sec, ?))
  `).all(defaultTimeoutSec, now, defaultTimeoutSec);

  if (staleSentRows.length > 0) {
    const markTimeoutStmt = db.prepare(`
      UPDATE jobs
      SET status = 'result_timeout',
          error = ?,
          updated = ?
      WHERE id = ? AND status = 'sent'
    `);
    for (const r of staleSentRows) {
      const eff = Number(r.eff_timeout) || defaultTimeoutSec;
      markTimeoutStmt.run(
        `No callback arrived within ${formatTimeoutDurationText(eff)} (conversation queue paused to prevent mid-turn collision). A late submit_result or report_progress can still resume/complete this task, or call cancel_task to advance queued tasks.`,
        now,
        r.id
      );
    }
  }

  expireStaleRunningAsks(db, now, options);
}

function computeQueuePosition(db, conversationId, rowid) {
  const row = db.prepare(`
    SELECT COUNT(*) AS pos
    FROM jobs
    WHERE conversation_id = ? AND status = 'queued' AND rowid <= ?
  `).get(conversationId, rowid);
  return Number(row?.pos || 1);
}

function findConversationQueueBlocker(db, conversationId) {
  const row = db.prepare(`
    SELECT id, status
    FROM jobs
    WHERE conversation_id = ? AND status IN ('result_timeout', 'delivery_unknown')
    ORDER BY rowid ASC
    LIMIT 1
  `).get(conversationId);
  return row ? { id: row.id, status: row.status } : null;
}

export function initializeStore(dbPath) {
  return withDb(dbPath, () => true);
}

const VALID_SETTING_KEYS = new Set([
  'default_timeout_sec',
  'stop_hook_enabled',
  'auto_allow_mcp',
  'update_channel',
  'auto_check_updates',
  'auto_install_updates',
  'ui_language'
]);

const VALID_UI_LANGUAGES = new Set(['auto', 'zh-CN', 'en']);

function readBridgeSettingsFromDb(db) {
  const timeoutRaw = Number(readSetting(db, 'default_timeout_sec'));
  const defaultTimeoutSec = (
    Number.isInteger(timeoutRaw)
    && timeoutRaw >= MIN_TIMEOUT_SECONDS
    && timeoutRaw <= MAX_TIMEOUT_SECONDS
  )
    ? timeoutRaw
    : DEFAULT_RESULT_TIMEOUT_SEC;
  const stopHookRaw = readSetting(db, 'stop_hook_enabled');
  const autoAllowRaw = readSetting(db, 'auto_allow_mcp');
  const channelRaw = readSetting(db, 'update_channel');
  const autoCheckRaw = readSetting(db, 'auto_check_updates');
  const autoInstallRaw = readSetting(db, 'auto_install_updates');
  const uiLangRaw = readSetting(db, 'ui_language');

  return {
    default_timeout_sec: defaultTimeoutSec,
    stop_hook_enabled: stopHookRaw === null ? true : stopHookRaw !== '0',
    auto_allow_mcp: autoAllowRaw === null ? true : autoAllowRaw !== '0',
    update_channel: channelRaw === 'beta' ? 'beta' : 'stable',
    auto_check_updates: autoCheckRaw === null ? true : autoCheckRaw !== '0',
    auto_install_updates: autoInstallRaw === '1',
    ui_language: VALID_UI_LANGUAGES.has(uiLangRaw) ? uiLangRaw : 'auto'
  };
}

export function getBridgeSettings(dbPath) {
  return withDb(dbPath, db => readBridgeSettingsFromDb(db));
}

export function updateBridgeSettings(dbPath, patch = {}) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new BridgeError('Settings payload must be a JSON object', 'INVALID_SETTINGS');
  }
  for (const key of Object.keys(patch)) {
    if (!VALID_SETTING_KEYS.has(key)) {
      throw new BridgeError(`Unknown setting key: ${key}`, 'INVALID_SETTINGS');
    }
  }

  return withDb(dbPath, db => inImmediateTx(db, () => {
    if (patch.default_timeout_sec !== undefined) {
      const cleanTimeout = validateOptionalTimeoutSeconds(patch.default_timeout_sec, 'default_timeout_sec');
      if (cleanTimeout === null) {
        throw new BridgeError(
          `default_timeout_sec must be an integer between ${MIN_TIMEOUT_SECONDS} and ${MAX_TIMEOUT_SECONDS}`,
          'INVALID_SETTINGS'
        );
      }
      saveSetting(db, 'default_timeout_sec', String(cleanTimeout));
    }
    if (patch.stop_hook_enabled !== undefined) {
      if (typeof patch.stop_hook_enabled !== 'boolean') {
        throw new BridgeError('stop_hook_enabled must be a boolean', 'INVALID_SETTINGS');
      }
      saveSetting(db, 'stop_hook_enabled', patch.stop_hook_enabled ? '1' : '0');
    }
    if (patch.auto_allow_mcp !== undefined) {
      if (typeof patch.auto_allow_mcp !== 'boolean') {
        throw new BridgeError('auto_allow_mcp must be a boolean', 'INVALID_SETTINGS');
      }
      saveSetting(db, 'auto_allow_mcp', patch.auto_allow_mcp ? '1' : '0');
    }
    if (patch.update_channel !== undefined) {
      if (patch.update_channel !== 'stable' && patch.update_channel !== 'beta') {
        throw new BridgeError('update_channel must be "stable" or "beta"', 'INVALID_SETTINGS');
      }
      saveSetting(db, 'update_channel', patch.update_channel);
    }
    if (patch.auto_check_updates !== undefined) {
      if (typeof patch.auto_check_updates !== 'boolean') {
        throw new BridgeError('auto_check_updates must be a boolean', 'INVALID_SETTINGS');
      }
      saveSetting(db, 'auto_check_updates', patch.auto_check_updates ? '1' : '0');
    }
    if (patch.auto_install_updates !== undefined) {
      if (typeof patch.auto_install_updates !== 'boolean') {
        throw new BridgeError('auto_install_updates must be a boolean', 'INVALID_SETTINGS');
      }
      saveSetting(db, 'auto_install_updates', patch.auto_install_updates ? '1' : '0');
    }
    if (patch.ui_language !== undefined) {
      if (typeof patch.ui_language !== 'string' || !VALID_UI_LANGUAGES.has(patch.ui_language)) {
        throw new BridgeError('ui_language must be "auto", "zh-CN", or "en"', 'INVALID_SETTINGS');
      }
      saveSetting(db, 'ui_language', patch.ui_language);
    }
    return readBridgeSettingsFromDb(db);
  }));
}

export function isBridgeCompletelyIdle(dbPath, options = {}) {
  if (!existsSync(dbPath)) return true;
  const now = nowSec(options);
  return withDb(dbPath, db => {
    expireStaleJobs(db, now, options);
    const busyRow = db.prepare(`
      SELECT 1 FROM jobs
      WHERE status IN ('queued', 'sending', 'sent', 'delivery_unknown', 'result_timeout')
      LIMIT 1
    `).get();
    if (busyRow) return false;
    const busyAskRow = db.prepare(`
      SELECT 1 FROM codex_asks
      WHERE status = 'running'
      LIMIT 1
    `).get();
    return !busyAskRow;
  });
}

export function createBindCommand(dbPath, options = {}) {
  const code = randomBytes(12).toString('hex');
  const now = nowSec(options);
  withDb(dbPath, db => inImmediateTx(db, () => {
    saveSetting(db, 'bind_code', code);
    saveSetting(db, 'bind_code_at', String(now));
  }));
  return {
    bind_command: BIND_PREFIX + code,
    code,
    expires_in_seconds: BIND_CODE_TTL_SEC
  };
}

function cleanPublicLabel(label) {
  if (typeof label !== 'string') return null;
  const trimmed = label.trim();
  if (!trimmed || trimmed === AUTO_MIGRATION_LABEL) return null;
  return trimmed;
}

export function authorizeConversation(
  dbPath,
  conversationId,
  {
    label,
    workspace,
    makeDefault = false,
    codex_thread_id,
    codex_delivery_mode,
    codex_title,
    codex_cwd,
    client,
    ...options
  } = {}
) {
  const cleanConv = normalizeUuid(conversationId, 'conversation_id');
  const hasExplicitLabel = label !== undefined;
  const cleanLabel = validateOptionalText(label, 80, 'label');
  const rawWorkspace = validateOptionalText(workspace, 400, 'workspace');
  const storedWorkspaceValue = rawWorkspace
    ? (normalizeWorkspaceForStorage(rawWorkspace) || rawWorkspace)
    : null;

  const hasExplicitClient = client !== undefined && client !== null && client !== '';
  const explicitClientKind = validateOptionalClientKind(client, 'client');
  const envClientKind = String((options?.env || process.env)?.AGY_BRIDGE_CLIENT || '').trim().toLowerCase();
  const inferredClientKind = explicitClientKind
    || (envClientKind === 'claude-code' || envClientKind === 'claude' ? 'claude-code' : null);

  const hasExplicitCodexThread = codex_thread_id !== undefined;
  const cleanCodexRef = validateOptionalCodexThreadRef(codex_thread_id, 'codex_thread_id');
  const hasExplicitDeliveryMode = codex_delivery_mode !== undefined;
  const cleanDeliveryMode = validateOptionalDeliveryMode(codex_delivery_mode, 'codex_delivery_mode');
  const cleanCodexTitle = validateOptionalText(codex_title, MAX_TITLE, 'codex_title');
  const cleanCodexCwd = validateOptionalText(codex_cwd, 500, 'codex_cwd');

  const codexSqliteDir = resolveCodexSqliteDir(options);
  const threadMeta = cleanCodexRef
    ? lookupCodexThreadMetadata(cleanCodexRef, { codexSqliteDir })
    : { found: false };
  const resolvedCodexId = cleanCodexRef
    ? (threadMeta.found ? threadMeta.id : cleanCodexRef)
    : null;
  const resolvedCodexTitle = cleanCodexTitle || (threadMeta.found ? threadMeta.title : null);
  const resolvedCodexCwd = cleanCodexCwd || (threadMeta.found ? threadMeta.cwd : null);
  const resolvedDeliveryMode = cleanDeliveryMode
    || (hasExplicitCodexThread ? (resolvedCodexId ? 'auto' : null) : null);
  const updateCodexBinding = hasExplicitCodexThread || hasExplicitDeliveryMode;
  const effectiveClientUpdate = inferredClientKind || (resolvedCodexId ? 'codex' : null);

  const now = nowSec(options);

  let currentDefault = null;
  let storedRow = null;
  withDb(dbPath, db => inImmediateTx(db, () => {
    if (makeDefault) {
      saveSetting(db, 'conversation_id', cleanConv);
      saveSetting(db, 'bound_at', String(now));
      deleteSetting(db, 'bind_code');
      deleteSetting(db, 'bind_code_at');
    }
    db.prepare(`
      INSERT INTO authorized_conversations (
        conversation_id, label, workspace,
        codex_thread_id, codex_thread_title, codex_cwd, codex_delivery_mode, codex_bound_at, client_kind,
        bound_at, last_used_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(conversation_id) DO UPDATE SET
        label = CASE WHEN ? THEN excluded.label ELSE authorized_conversations.label END,
        workspace = COALESCE(excluded.workspace, authorized_conversations.workspace),
        codex_thread_id = CASE WHEN ? THEN excluded.codex_thread_id ELSE authorized_conversations.codex_thread_id END,
        codex_thread_title = CASE
          WHEN ? THEN excluded.codex_thread_title
          ELSE COALESCE(excluded.codex_thread_title, authorized_conversations.codex_thread_title)
        END,
        codex_cwd = CASE
          WHEN ? THEN excluded.codex_cwd
          ELSE COALESCE(excluded.codex_cwd, authorized_conversations.codex_cwd)
        END,
        codex_delivery_mode = CASE
          WHEN ? THEN excluded.codex_delivery_mode
          ELSE authorized_conversations.codex_delivery_mode
        END,
        codex_bound_at = CASE
          WHEN ? THEN excluded.codex_bound_at
          ELSE authorized_conversations.codex_bound_at
        END,
        client_kind = CASE
          WHEN ? THEN excluded.client_kind
          ELSE COALESCE(excluded.client_kind, authorized_conversations.client_kind)
        END,
        bound_at = CASE WHEN ? THEN excluded.bound_at ELSE authorized_conversations.bound_at END,
        last_used_at = excluded.last_used_at
    `).run(
      cleanConv,
      cleanLabel,
      storedWorkspaceValue,
      resolvedCodexId,
      resolvedCodexTitle,
      resolvedCodexCwd,
      resolvedDeliveryMode,
      updateCodexBinding ? now : null,
      effectiveClientUpdate,
      now,
      now,
      hasExplicitLabel ? 1 : 0,
      hasExplicitCodexThread ? 1 : 0,
      hasExplicitCodexThread ? 1 : 0,
      hasExplicitCodexThread ? 1 : 0,
      updateCodexBinding ? 1 : 0,
      updateCodexBinding ? 1 : 0,
      hasExplicitClient || Boolean(effectiveClientUpdate) ? 1 : 0,
      makeDefault ? 1 : 0
    );

    const rawDef = readSetting(db, 'conversation_id');
    currentDefault = rawDef ? rawDef.trim().toLowerCase() : null;
    storedRow = db.prepare(`
      SELECT label, workspace, codex_thread_id, codex_thread_title, codex_cwd, codex_delivery_mode, codex_bound_at, client_kind, bound_at, last_used_at
      FROM authorized_conversations
      WHERE conversation_id = ?
    `).get(cleanConv);
  }));

  const metaMap = resolveConversationMetadata([cleanConv], { ...options, dbPath });
  const meta = metaMap.get(cleanConv) || { title: null, workspace_name: null, workspace_path: null };
  const fallbackWs = (!meta.workspace_path && storedRow?.workspace)
    ? parseWorkspaceUris(storedRow.workspace)
    : { workspace_name: null, workspace_path: null };
  const wsName = meta.workspace_name || fallbackWs.workspace_name || null;
  const wsPath = meta.workspace_path || fallbackWs.workspace_path || null;
  const effectiveLabel = storedRow?.label ?? cleanLabel ?? null;
  const displayTitle = pickDisplayTitle({ title: meta.title, label: effectiveLabel });
  const isDefault = Boolean(currentDefault && currentDefault === cleanConv);
  const storedCodexId = storedRow?.codex_thread_id ?? null;
  const liveCodexMeta = storedCodexId && !storedRow?.codex_thread_title
    ? lookupCodexThreadMetadata(storedCodexId, { codexSqliteDir })
    : { found: false };
  const effectiveCodexTitle = storedRow?.codex_thread_title || (liveCodexMeta.found ? liveCodexMeta.title : null);
  const effectiveCodexCwd = storedRow?.codex_cwd || (liveCodexMeta.found ? liveCodexMeta.cwd : null);
  const effectiveCodexMode = storedRow?.codex_delivery_mode || (storedCodexId ? 'auto' : 'poll_only');
  const storedClientKind = storedRow?.client_kind || (storedCodexId ? 'codex' : null);

  return {
    bound: isDefault,
    authorized: true,
    is_default: isDefault,
    conversation_id: cleanConv,
    title: meta.title ?? null,
    display_title: displayTitle,
    label: effectiveLabel,
    workspace_name: wsName,
    workspace_path: wsPath,
    client_kind: storedClientKind,
    codex_thread_id: storedCodexId,
    codex_thread_title: effectiveCodexTitle,
    codex_cwd: effectiveCodexCwd,
    codex_delivery_mode: effectiveCodexMode,
    codex_bound_at: storedRow?.codex_bound_at ?? null,
    bound_at: storedRow?.bound_at ?? now,
    pairing_prompt: buildCodexPairingPrompt({
      conversation_id: cleanConv,
      title: displayTitle,
      workspace_name: wsName,
      workspace_path: wsPath,
      label: effectiveLabel,
      codex_thread_id: storedCodexId,
      codex_thread_title: effectiveCodexTitle,
      lang: 'zh-CN'
    }),
    pairing_prompt_en: buildCodexPairingPrompt({
      conversation_id: cleanConv,
      title: displayTitle,
      workspace_name: wsName,
      workspace_path: wsPath,
      label: effectiveLabel,
      codex_thread_id: storedCodexId,
      codex_thread_title: effectiveCodexTitle,
      lang: 'en'
    }),
    claude_pairing_prompt: buildClaudePairingPrompt({
      conversation_id: cleanConv,
      title: displayTitle,
      workspace_name: wsName,
      workspace_path: wsPath,
      label: effectiveLabel,
      lang: 'zh-CN'
    }),
    claude_pairing_prompt_en: buildClaudePairingPrompt({
      conversation_id: cleanConv,
      title: displayTitle,
      workspace_name: wsName,
      workspace_path: wsPath,
      label: effectiveLabel,
      lang: 'en'
    })
  };
}

export function bindConversationDirect(
  dbPath,
  conversationId,
  { label, workspace, codex_thread_id, codex_delivery_mode, codex_title, codex_cwd, client, ...options } = {}
) {
  const res = authorizeConversation(dbPath, conversationId, {
    label,
    workspace,
    ...(codex_thread_id !== undefined ? { codex_thread_id } : {}),
    ...(codex_delivery_mode !== undefined ? { codex_delivery_mode } : {}),
    ...(codex_title !== undefined ? { codex_title } : {}),
    ...(codex_cwd !== undefined ? { codex_cwd } : {}),
    ...(client !== undefined ? { client } : {}),
    makeDefault: true,
    ...options
  });
  return {
    bound: true,
    conversation_id: res.conversation_id,
    bound_at: res.bound_at,
    title: res.title,
    display_title: res.display_title,
    workspace_name: res.workspace_name,
    workspace_path: res.workspace_path,
    client_kind: res.client_kind,
    codex_thread_id: res.codex_thread_id,
    codex_thread_title: res.codex_thread_title,
    codex_cwd: res.codex_cwd,
    codex_delivery_mode: res.codex_delivery_mode,
    codex_bound_at: res.codex_bound_at,
    pairing_prompt: res.pairing_prompt,
    pairing_prompt_en: res.pairing_prompt_en,
    claude_pairing_prompt: res.claude_pairing_prompt,
    claude_pairing_prompt_en: res.claude_pairing_prompt_en
  };
}

export function bindCodexChat(
  dbPath,
  {
    conversation_id,
    codex_thread_id,
    delivery_mode,
    codex_title,
    codex_cwd,
    client
  } = {},
  options = {}
) {
  const explicitConv = conversation_id !== undefined && conversation_id !== null && conversation_id !== ''
    ? normalizeUuid(conversation_id, 'conversation_id')
    : null;
  const cleanCodexRef = validateOptionalCodexThreadRef(codex_thread_id, 'codex_thread_id');
  const explicitMode = validateOptionalDeliveryMode(delivery_mode, 'delivery_mode');
  const resolvedClientKind = resolveEffectiveClientKind(client, options);
  if (explicitMode === 'auto' && !cleanCodexRef) {
    throw new BridgeError(
      'codex_thread_id is required when delivery_mode is "auto" (or pass delivery_mode: "poll_only" for hosts that only support polling).',
      'MISSING_CODEX_THREAD'
    );
  }
  const effectiveMode = explicitMode || (cleanCodexRef ? 'auto' : 'poll_only');

  let targetConv = null;
  let pendingSavedCount = 0;
  withDb(dbPath, db => {
    const rawDefaultConv = readSetting(db, 'conversation_id');
    const defaultConv = rawDefaultConv ? rawDefaultConv.trim().toLowerCase() : null;
    targetConv = explicitConv || defaultConv;
    if (!targetConv) {
      throw new BridgeError(
        'Antigravity has not been bound yet. Bind or copy a pairing prompt in Antigravity first.',
        'UNBOUND'
      );
    }
    const isAuthorized = targetConv === defaultConv
      || Boolean(db.prepare('SELECT 1 FROM authorized_conversations WHERE conversation_id = ?').get(targetConv));
    if (!isAuthorized) {
      throw new BridgeError(
        `Conversation ${targetConv} is not bound/authorized in Antigravity. Copy its pairing prompt or bind it in Antigravity first.`,
        'UNAUTHORIZED_CONVERSATION'
      );
    }
    const cntRow = db.prepare(`
      SELECT COUNT(*) AS cnt FROM notifications WHERE conversation_id = ? AND status = 'saved'
    `).get(targetConv);
    pendingSavedCount = Number(cntRow?.cnt || 0);
  });

  const updated = authorizeConversation(dbPath, targetConv, {
    codex_thread_id: cleanCodexRef,
    codex_delivery_mode: effectiveMode,
    codex_title,
    codex_cwd,
    client: resolvedClientKind,
    makeDefault: false,
    ...options
  });

  return {
    bound_codex: true,
    conversation_id: updated.conversation_id,
    conversation_title: updated.display_title,
    is_default_conversation: updated.is_default,
    client_kind: updated.client_kind,
    codex_thread_id: updated.codex_thread_id,
    codex_thread_title: updated.codex_thread_title,
    codex_cwd: updated.codex_cwd,
    delivery_mode: updated.codex_delivery_mode,
    codex_bound_at: updated.codex_bound_at,
    pending_saved_notifications: pendingSavedCount,
    pairing_prompt: updated.pairing_prompt,
    pairing_prompt_en: updated.pairing_prompt_en,
    claude_pairing_prompt: updated.claude_pairing_prompt,
    claude_pairing_prompt_en: updated.claude_pairing_prompt_en
  };
}

export function unbindConversation(
  dbPath,
  { conversationId, clearAuthorized = false } = {},
  options = {}
) {
  const now = nowSec(options);
  return withDb(dbPath, db => inImmediateTx(db, () => {
    const rawCurrent = readSetting(db, 'conversation_id');
    const current = rawCurrent ? rawCurrent.trim().toLowerCase() : null;
    let cancelledTasks = 0;

    if (conversationId) {
      const clean = normalizeUuid(conversationId, 'conversation_id');
      db.prepare('DELETE FROM authorized_conversations WHERE lower(conversation_id) = ?').run(clean);
      if (current && current === clean) {
        deleteSetting(db, 'conversation_id');
        deleteSetting(db, 'bound_at');
      }
      const cancelRes = db.prepare(`
        UPDATE jobs
        SET status = 'cancelled',
            error = 'Cancelled (conversation unbound)',
            updated = ?
        WHERE lower(conversation_id) = ?
          AND status IN ('queued', 'sending', 'sent', 'delivery_unknown', 'result_timeout')
      `).run(now, clean);
      cancelledTasks = Number(cancelRes.changes || 0);
    } else {
      deleteSetting(db, 'conversation_id');
      deleteSetting(db, 'bound_at');
      if (clearAuthorized) {
        const cancelRes = db.prepare(`
          UPDATE jobs
          SET status = 'cancelled',
              error = 'Cancelled (conversation unbound)',
              updated = ?
          WHERE status IN ('queued', 'sending', 'sent', 'delivery_unknown', 'result_timeout')
        `).run(now);
        cancelledTasks = Number(cancelRes.changes || 0);
        db.exec('DELETE FROM authorized_conversations');
      } else if (current) {
        db.prepare('DELETE FROM authorized_conversations WHERE lower(conversation_id) = ?').run(current);
        const cancelRes = db.prepare(`
          UPDATE jobs
          SET status = 'cancelled',
              error = 'Cancelled (conversation unbound)',
              updated = ?
          WHERE lower(conversation_id) = ?
            AND status IN ('queued', 'sending', 'sent', 'delivery_unknown', 'result_timeout')
        `).run(now, current);
        cancelledTasks = Number(cancelRes.changes || 0);
      }
    }

    const after = readSetting(db, 'conversation_id');
    return {
      bound: Boolean(after),
      conversation_id: after || null,
      cancelled_count: cancelledTasks
    };
  }));
}

function extractBindCodeFromInput(rawInput) {
  if (typeof rawInput !== 'string') return null;
  let cleaned = rawInput.trim();
  if (cleaned.startsWith('`') && cleaned.endsWith('`') && cleaned.length > 2) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  if (!cleaned.startsWith(BIND_PREFIX)) return null;
  const candidate = cleaned.slice(BIND_PREFIX.length).trim().toLowerCase();
  return BIND_CODE_RE.test(candidate) ? candidate : null;
}

export function bindFromHookPayload(dbPath, payload, options = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return {};
  const candidateCode = extractBindCodeFromInput(payload.lastUserInput);
  if (!candidateCode) return {};
  if (!existsSync(dbPath)) return {};

  let cleanConv;
  try {
    cleanConv = normalizeUuid(payload.conversationId, 'conversationId');
  } catch {
    return {};
  }

  const wsFromHook = Array.isArray(payload.workspacePaths) && payload.workspacePaths.length > 0
    ? normalizeWorkspaceForStorage(payload.workspacePaths)
    : null;

  const now = nowSec(options);
  let boundNow = false;
  withDb(dbPath, db => inImmediateTx(db, () => {
    const expected = readSetting(db, 'bind_code');
    if (!expected || !BIND_CODE_RE.test(expected)) return;
    const issuedAt = Number(readSetting(db, 'bind_code_at') || 0);
    if (issuedAt > 0 && now - issuedAt > BIND_CODE_TTL_SEC) {
      deleteSetting(db, 'bind_code');
      deleteSetting(db, 'bind_code_at');
      return;
    }
    const a = Buffer.from(expected, 'utf8');
    const b = Buffer.from(candidateCode, 'utf8');
    if (a.length === b.length && timingSafeEqual(a, b)) {
      saveSetting(db, 'conversation_id', cleanConv);
      saveSetting(db, 'bound_at', String(now));
      deleteSetting(db, 'bind_code');
      deleteSetting(db, 'bind_code_at');
      db.prepare(`
        INSERT INTO authorized_conversations (conversation_id, label, workspace, bound_at, last_used_at)
        VALUES (?, NULL, ?, ?, ?)
        ON CONFLICT(conversation_id) DO UPDATE SET
          workspace = COALESCE(excluded.workspace, authorized_conversations.workspace),
          bound_at = excluded.bound_at,
          last_used_at = excluded.last_used_at
      `).run(cleanConv, wsFromHook, now, now);
      boundNow = true;
    }
  }));
  if (boundNow) {
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: `Codex Bridge PreInvocation hook verified the one-time bind code and bound this conversation (${cleanConv}) as the active Codex Bridge target. Briefly confirm to the user that this conversation is now bound; do not run shell commands.`
          }
        }
      ]
    };
  }
  return {};
}

export function checkStopHookPayload(dbPath, payload, options = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return {};
  const reason = typeof payload.terminationReason === 'string' ? payload.terminationReason.trim() : '';
  if (reason !== 'NO_TOOL_CALL' && reason !== 'EXECUTOR_TERMINATION_REASON_NO_TOOL_CALL') {
    return {};
  }
  if (typeof payload.error === 'string' && payload.error.trim()) {
    return {};
  }
  if (payload.fullyIdle !== true) {
    return {};
  }
  if (!existsSync(dbPath)) {
    return {};
  }

  let cleanConv;
  try {
    cleanConv = normalizeUuid(payload.conversationId, 'conversationId');
  } catch {
    return {};
  }

  const inputMatch = typeof payload.lastUserInput === 'string'
    ? TASK_FROM_CODEX_ID_RE.exec(payload.lastUserInput)
    : null;
  const inputTaskId = inputMatch ? inputMatch[1].toLowerCase() : null;
  const now = nowSec(options);

  let pendingJob = null;
  withDb(dbPath, db => inImmediateTx(db, () => {
    expireStaleJobs(db, now, options);
    if (readSetting(db, 'stop_hook_enabled') === '0') {
      return;
    }
    const isAuthorized = Boolean(
      db.prepare('SELECT 1 FROM authorized_conversations WHERE lower(conversation_id) = ?').get(cleanConv)
    );
    if (!isAuthorized) {
      return;
    }

    if (inputTaskId) {
      pendingJob = db.prepare(`
        SELECT j.id, j.title, j.status
        FROM jobs j
        WHERE j.id = ?
          AND lower(j.conversation_id) = ?
          AND EXISTS (
            SELECT 1 FROM authorized_conversations auth
            WHERE lower(auth.conversation_id) = lower(j.conversation_id)
          )
          AND j.status IN ('sending', 'sent', 'delivery_unknown', 'result_timeout')
          AND COALESCE(j.stop_reminded, 0) = 0
      `).get(inputTaskId, cleanConv) || null;
    }
    if (!pendingJob) {
      pendingJob = db.prepare(`
        SELECT j.id, j.title, j.status
        FROM jobs j
        WHERE lower(j.conversation_id) = ?
          AND EXISTS (
            SELECT 1 FROM authorized_conversations auth
            WHERE lower(auth.conversation_id) = lower(j.conversation_id)
          )
          AND j.status IN ('sent', 'result_timeout', 'delivery_unknown')
          AND COALESCE(j.stop_reminded, 0) = 0
        ORDER BY j.rowid ASC
        LIMIT 1
      `).get(cleanConv) || null;
    }
    if (pendingJob) {
      db.prepare('UPDATE jobs SET stop_reminded = 1 WHERE id = ?').run(pendingJob.id);
    }
  }));

  if (!pendingJob) {
    return {};
  }

  const titleHint = pendingJob.title ? ` ("${pendingJob.title}")` : '';
  return {
    decision: 'continue',
    reason:
      `Codex Bridge Stop Hook gatekeeper: Bridge task \`${pendingJob.id}\`${titleHint} in this conversation is still awaiting \`submit_result\`, and all background tasks are now idle. `
      + `Please call \`submit_result\` on MCP server \`agy-codex-bridge_bridge\` (or \`codex_bridge\`) with \`task_id: "${pendingJob.id}"\` and your complete final answer in \`result\` `
      + `(fallback CLI: pipe your answer into \`~/.gemini/config/plugins/agy-codex-bridge/scripts/bridge.mjs submit-result ${pendingJob.id} --stdin\`), then write a short confirmation. `
      + `If you intentionally paused to await user input on an unrelated message, you may stop now.`
  };
}

export async function sendTask(
  dbPath,
  {
    prompt,
    title,
    conversation_id,
    expected_conversation_id,
    codex_thread_id,
    client,
    attachments,
    wait_seconds = 0,
    timeout_seconds
  } = {},
  options = {}
) {
  const effectiveEnv = options?.env || process.env;
  if (String(effectiveEnv?.AGY_BRIDGE_NO_RECURSE || '').trim() === '1') {
    throw new BridgeError(
      'Recursive send_task inside ask_codex is blocked to prevent infinite agent loops',
      'RECURSION_BLOCKED'
    );
  }

  const cleanPrompt = validateText(prompt, MAX_PROMPT, 'prompt');
  const cleanTitle = validateOptionalText(title, MAX_TITLE, 'title');
  const cleanWait = validateWaitSeconds(wait_seconds);
  const cleanTimeoutSec = validateOptionalTimeoutSeconds(timeout_seconds, 'timeout_seconds');
  const clientKind = resolveEffectiveClientKind(client, options);
  const explicitAttachmentItems = validateExplicitAttachments(attachments);
  const explicitConv = conversation_id !== undefined && conversation_id !== null && conversation_id !== ''
    ? normalizeUuid(conversation_id, 'conversation_id')
    : null;
  const expectedConv = expected_conversation_id !== undefined && expected_conversation_id !== null && expected_conversation_id !== ''
    ? normalizeUuid(expected_conversation_id, 'expected_conversation_id')
    : null;
  const cleanCodexRef = validateOptionalCodexThreadRef(codex_thread_id, 'codex_thread_id');
  const codexSqliteDir = cleanCodexRef ? resolveCodexSqliteDir(options) : null;
  const codexMeta = cleanCodexRef
    ? lookupCodexThreadMetadata(cleanCodexRef, { codexSqliteDir })
    : { found: false };
  const resolvedCodexId = cleanCodexRef
    ? (codexMeta.found ? codexMeta.id : cleanCodexRef)
    : null;
  const resolvedCodexTitle = codexMeta.found ? codexMeta.title : null;
  const resolvedCodexCwd = codexMeta.found ? codexMeta.cwd : null;

  const now = nowSec(options);
  const writtenRelPaths = [];
  let queued;
  try {
    queued = withDb(dbPath, db => inImmediateTx(db, () => {
      expireStaleJobs(db, now, options);
      const effectiveTimeoutSec = cleanTimeoutSec ?? resolveResultTimeoutSec(options, db);
      const rawDefaultConv = readSetting(db, 'conversation_id');
      const defaultConv = rawDefaultConv ? rawDefaultConv.trim().toLowerCase() : null;
      let targetConv = explicitConv || defaultConv;
      if (!targetConv) {
        throw new BridgeError(
          'Antigravity has not been bound yet. Open the Codex Bridge Aux Pane in Antigravity or run `bind-code` and send that line in your target Antigravity conversation.',
          'UNBOUND'
        );
      }
      targetConv = targetConv.toLowerCase();

      if (explicitConv) {
        const isAuthorized = explicitConv === defaultConv
          || Boolean(db.prepare('SELECT 1 FROM authorized_conversations WHERE conversation_id = ?').get(explicitConv));
        if (!isAuthorized) {
          throw new BridgeError(
            `Conversation ${explicitConv} is not bound/authorized. Bind or copy its Codex pairing prompt in Antigravity first.`,
            'UNAUTHORIZED_CONVERSATION'
          );
        }
      }
      if (expectedConv && expectedConv !== targetConv) {
        throw new BridgeError(
          `Bound conversation mismatch: expected ${expectedConv}, currently bound to ${targetConv}.`,
          'CONVERSATION_MISMATCH'
        );
      }

      const queueCountRow = db.prepare(`
        SELECT COUNT(*) AS cnt FROM jobs WHERE conversation_id = ? AND status = 'queued'
      `).get(targetConv);
      if (Number(queueCountRow?.cnt || 0) >= MAX_QUEUE_DEPTH) {
        throw new BridgeError(
          `Conversation ${targetConv} already has ${MAX_QUEUE_DEPTH} queued tasks. Wait for tasks to complete or call cancel_task.`,
          'QUEUE_FULL'
        );
      }

      const activeRow = db.prepare(`
        SELECT id FROM jobs
        WHERE conversation_id = ? AND status IN ('sending', 'sent', 'delivery_unknown', 'result_timeout')
        ORDER BY rowid ASC LIMIT 1
      `).get(targetConv);
      const blocker = findConversationQueueBlocker(db, targetConv);

      const taskId = randomUUID();
      let storedPrompt = cleanPrompt;
      if (cleanPrompt.length > INLINE_PROMPT_LIMIT) {
        const offloaded = writeManagedAttachmentFile({
          dbPath,
          content: cleanPrompt,
          title: cleanTitle ? `${cleanTitle} (Prompt)` : 'Task Prompt',
          nowSec: now
        });
        writtenRelPaths.push(offloaded.rel_path);
        storedPrompt = buildOffloadedInlineEnvelope(cleanPrompt, offloaded);
        insertAttachmentRecordOnDb(db, offloaded, {
          sourceKind: 'task_prompt',
          sourceId: taskId,
          conversationId: targetConv,
          fieldName: 'prompt',
          now
        });
      }

      for (let i = 0; i < explicitAttachmentItems.length; i++) {
        const item = explicitAttachmentItems[i];
        const explicitAtt = writeManagedAttachmentFile({
          dbPath,
          content: item.content,
          ext: item.ext,
          title: item.title || `Attachment ${i + 1}`,
          nowSec: now
        });
        writtenRelPaths.push(explicitAtt.rel_path);
        insertAttachmentRecordOnDb(db, explicitAtt, {
          sourceKind: 'task_attachment',
          sourceId: taskId,
          conversationId: targetConv,
          fieldName: 'attachment',
          now
        });
      }

      const insertRes = db.prepare(`
        INSERT INTO jobs (id, conversation_id, title, prompt, status, timeout_sec, client_kind, created, updated)
        VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?)
      `).run(taskId, targetConv, cleanTitle, storedPrompt, cleanTimeoutSec, clientKind, now, now);

      const rowid = Number(insertRes.lastInsertRowid);
      const queuePos = computeQueuePosition(db, targetConv, rowid);

      if (resolvedCodexId) {
        db.prepare(`
          UPDATE authorized_conversations
          SET last_used_at = ?,
              client_kind = ?,
              codex_thread_title = CASE
                WHEN codex_thread_id IS NOT NULL AND lower(codex_thread_id) = lower(?)
                THEN COALESCE(?, codex_thread_title)
                ELSE ?
              END,
              codex_cwd = CASE
                WHEN codex_thread_id IS NOT NULL AND lower(codex_thread_id) = lower(?)
                THEN COALESCE(?, codex_cwd)
                ELSE ?
              END,
              codex_delivery_mode = CASE
                WHEN codex_thread_id IS NULL OR lower(codex_thread_id) != lower(?)
                THEN 'auto'
                ELSE COALESCE(NULLIF(codex_delivery_mode, 'poll_only'), 'auto')
              END,
              codex_thread_id = ?,
              codex_bound_at = ?
          WHERE conversation_id = ?
        `).run(
          now,
          clientKind,
          resolvedCodexId,
          resolvedCodexTitle,
          resolvedCodexTitle,
          resolvedCodexId,
          resolvedCodexCwd,
          resolvedCodexCwd,
          resolvedCodexId,
          resolvedCodexId,
          now,
          targetConv
        );
      } else {
        db.prepare(`
          UPDATE authorized_conversations
          SET last_used_at = ?,
              client_kind = ?
          WHERE conversation_id = ?
        `).run(now, clientKind, targetConv);
      }

      const attMap = loadAttachmentsBySourceIdsOnDb(
        db,
        dbPath,
        [taskId],
        ['task_prompt', 'task_result', 'task_attachment']
      );

      return {
        task_id: taskId,
        conversation_id: targetConv,
        client_kind: clientKind,
        ...(resolvedCodexId ? { codex_thread_id: resolvedCodexId } : {}),
        title: cleanTitle,
        status: 'queued',
        queue_position: queuePos,
        timeout_seconds: effectiveTimeoutSec,
        active_task_id: activeRow?.id || null,
        queue_blocked_by_task_id: blocker?.id || null,
        attachments: attMap.get(taskId) || []
      };
    }));
  } catch (err) {
    if (writtenRelPaths.length > 0) {
      removeManagedAttachmentFiles(dbPath, writtenRelPaths);
    }
    throw err;
  }

  if (cleanWait > 0) {
    return getResult(dbPath, { task_id: queued.task_id, wait_seconds: cleanWait }, options);
  }
  return queued;
}

function readTaskSnapshot(dbPath, taskId, options = {}) {
  const now = nowSec(options);
  return withDb(dbPath, db => {
    const defaultTimeoutSec = resolveResultTimeoutSec(options, db);
    expireStaleJobs(db, now, options);
    const row = db.prepare(`
      SELECT rowid AS _rowid, id AS task_id, conversation_id, title, status, result, error,
             timeout_sec, progress, progress_percent, progress_at, progress_count, client_kind, created, updated
      FROM jobs WHERE id = ?
    `).get(taskId);
    if (!row) {
      throw new BridgeError(`Unknown task ID: ${taskId}`, 'UNKNOWN_TASK');
    }
    const queuePosition = row.status === 'queued'
      ? computeQueuePosition(db, row.conversation_id, row._rowid)
      : null;
    const blocker = row.status === 'queued'
      ? findConversationQueueBlocker(db, row.conversation_id)
      : null;
    const attMap = loadAttachmentsBySourceIdsOnDb(
      db,
      dbPath,
      [row.task_id],
      ['task_prompt', 'task_result', 'task_attachment']
    );
    return {
      task_id: row.task_id,
      conversation_id: row.conversation_id,
      client_kind: row.client_kind || 'codex',
      title: row.title ?? null,
      status: row.status,
      queue_position: queuePosition,
      queue_blocked_by_task_id: blocker?.id || null,
      timeout_seconds: Number(row.timeout_sec) || defaultTimeoutSec,
      progress: row.progress ?? null,
      progress_percent: row.progress_percent ?? null,
      progress_updated_at: row.progress_at ?? null,
      progress_count: Number(row.progress_count || 0),
      result: row.result ?? null,
      error: row.error ?? null,
      attachments: attMap.get(row.task_id) || [],
      created_at: row.created ?? row.updated,
      updated_at: row.updated
    };
  });
}

export async function getResult(
  dbPath,
  { task_id, wait_seconds = 0 } = {},
  options = {}
) {
  const cleanId = validateText(task_id, 128, 'task_id').trim();
  const cleanWait = validateWaitSeconds(wait_seconds);
  const pollIntervalMs = Number.isFinite(options?.pollIntervalMs) && options.pollIntervalMs > 0
    ? options.pollIntervalMs
    : 200;
  const deadline = performance.now() + cleanWait * 1000;

  while (true) {
    const snapshot = readTaskSnapshot(dbPath, cleanId, options);
    const remainingMs = deadline - performance.now();
    if (!ACTIVE_STATUSES.has(snapshot.status) || remainingMs <= 0 || options?.signal?.aborted) {
      return snapshot;
    }
    try {
      await delay(Math.min(pollIntervalMs, Math.max(10, Math.ceil(remainingMs))), undefined, {
        ...(options?.signal ? { signal: options.signal } : {})
      });
    } catch (err) {
      if (err?.name === 'AbortError') {
        return readTaskSnapshot(dbPath, cleanId, options);
      }
      throw err;
    }
  }
}

export function reportProgress(
  dbPath,
  { task_id, message, percent, extend_timeout_seconds } = {},
  options = {}
) {
  const cleanId = validateText(task_id, 128, 'task_id').trim();
  const cleanMessage = validateText(message, MAX_PROGRESS, 'message').trim();
  const cleanPercent = validateOptionalPercent(percent);
  const cleanExtendTimeout = validateOptionalTimeoutSeconds(extend_timeout_seconds, 'extend_timeout_seconds');
  const now = nowSec(options);

  return withDb(dbPath, db => inImmediateTx(db, () => {
    const defaultTimeoutSec = resolveResultTimeoutSec(options, db);
    const row = db.prepare(`
      SELECT status, timeout_sec, progress_percent, progress_count
      FROM jobs WHERE id = ?
    `).get(cleanId);
    if (!row) {
      throw new BridgeError(`Unknown task ID: ${cleanId}`, 'UNKNOWN_TASK');
    }
    if (row.status === 'cancelled') {
      return {
        task_id: cleanId,
        status: 'cancelled',
        accepted: false,
        note: 'Task was cancelled upstream; progress update ignored.'
      };
    }
    if (row.status === 'done') {
      return {
        task_id: cleanId,
        status: 'done',
        accepted: false,
        note: 'Task is already completed; progress update ignored.'
      };
    }
    if (!REPLY_ACCEPTING_STATUSES.has(row.status)) {
      throw new BridgeError(`Task does not accept progress updates in status ${row.status}`, 'INVALID_STATE');
    }

    const nextStatus = row.status === 'queued' ? 'queued' : 'sent';
    const currentEffectiveTimeout = Number(row.timeout_sec) || defaultTimeoutSec;
    const nextTimeoutCol = cleanExtendTimeout !== null
      ? Math.max(currentEffectiveTimeout, cleanExtendTimeout)
      : (row.timeout_sec ?? null);
    const effectiveTimeoutSec = Number(nextTimeoutCol) || defaultTimeoutSec;
    const nextPercent = cleanPercent !== null ? cleanPercent : (row.progress_percent ?? null);
    const nextCount = Number(row.progress_count || 0) + 1;

    db.prepare(`
      UPDATE jobs
      SET status = ?,
          progress = ?,
          progress_percent = ?,
          progress_at = ?,
          progress_count = ?,
          timeout_sec = ?,
          error = NULL,
          updated = ?
      WHERE id = ?
    `).run(
      nextStatus,
      cleanMessage,
      nextPercent,
      now,
      nextCount,
      nextTimeoutCol,
      now,
      cleanId
    );

    return {
      task_id: cleanId,
      status: nextStatus,
      accepted: true,
      progress: cleanMessage,
      progress_percent: nextPercent,
      progress_count: nextCount,
      timeout_seconds: effectiveTimeoutSec,
      expires_in_seconds: effectiveTimeoutSec
    };
  }));
}

export function submitResult(dbPath, { task_id, result, attachments } = {}, options = {}) {
  const cleanId = validateText(task_id, 128, 'task_id').trim();
  const cleanResult = validateText(result, MAX_RESULT, 'result');
  const explicitAttachmentItems = validateExplicitAttachments(attachments);
  const now = nowSec(options);

  const writtenRelPaths = [];
  try {
    return withDb(dbPath, db => inImmediateTx(db, () => {
      const row = db.prepare('SELECT status, result, title, conversation_id FROM jobs WHERE id = ?').get(cleanId);
      if (!row) {
        throw new BridgeError(`Unknown task ID: ${cleanId}`, 'UNKNOWN_TASK');
      }
      if (row.status === 'done' && explicitAttachmentItems.length === 0) {
        if (cleanResult.length <= INLINE_RESULT_LIMIT && row.result === cleanResult) {
          const attMap = loadAttachmentsBySourceIdsOnDb(
            db,
            dbPath,
            [cleanId],
            ['task_prompt', 'task_result', 'task_attachment']
          );
          return { task_id: cleanId, status: 'done', accepted: true, attachments: attMap.get(cleanId) || [] };
        }
        if (cleanResult.length > INLINE_RESULT_LIMIT) {
          const resultSha = createHash('sha256').update(Buffer.from(cleanResult, 'utf8')).digest('hex');
          const existingResAtt = db.prepare(`
            SELECT sha256 FROM attachments WHERE source_kind = 'task_result' AND source_id = ? ORDER BY seq DESC LIMIT 1
          `).get(cleanId);
          if (existingResAtt?.sha256 === resultSha) {
            const attMap = loadAttachmentsBySourceIdsOnDb(
              db,
              dbPath,
              [cleanId],
              ['task_prompt', 'task_result', 'task_attachment']
            );
            return { task_id: cleanId, status: 'done', accepted: true, attachments: attMap.get(cleanId) || [] };
          }
        }
      }
      if (row.status === 'cancelled') {
        return {
          task_id: cleanId,
          status: 'cancelled',
          accepted: false,
          note: 'Task was cancelled before completion; late result discarded.'
        };
      }
      if (!REPLY_ACCEPTING_STATUSES.has(row.status)) {
        throw new BridgeError(`Task does not accept a reply in status ${row.status}`, 'INVALID_STATE');
      }

      let storedResult = cleanResult;
      if (cleanResult.length > INLINE_RESULT_LIMIT) {
        const offloaded = writeManagedAttachmentFile({
          dbPath,
          content: cleanResult,
          title: row.title ? `${row.title} (Result)` : 'Task Result',
          nowSec: now
        });
        writtenRelPaths.push(offloaded.rel_path);
        storedResult = buildOffloadedInlineEnvelope(cleanResult, offloaded);
        insertAttachmentRecordOnDb(db, offloaded, {
          sourceKind: 'task_result',
          sourceId: cleanId,
          conversationId: row.conversation_id ?? null,
          fieldName: 'result',
          now
        });
      }

      for (let i = 0; i < explicitAttachmentItems.length; i++) {
        const item = explicitAttachmentItems[i];
        const explicitAtt = writeManagedAttachmentFile({
          dbPath,
          content: item.content,
          ext: item.ext,
          title: item.title || `Result Attachment ${i + 1}`,
          nowSec: now
        });
        writtenRelPaths.push(explicitAtt.rel_path);
        insertAttachmentRecordOnDb(db, explicitAtt, {
          sourceKind: 'task_attachment',
          sourceId: cleanId,
          conversationId: row.conversation_id ?? null,
          fieldName: 'attachment',
          now
        });
      }

      db.prepare(`
        UPDATE jobs
        SET status = 'done',
            result = ?,
            progress_percent = CASE WHEN progress IS NOT NULL THEN 100 ELSE progress_percent END,
            error = NULL,
            updated = ?
        WHERE id = ?
      `).run(storedResult, now, cleanId);

      const attMap = loadAttachmentsBySourceIdsOnDb(
        db,
        dbPath,
        [cleanId],
        ['task_prompt', 'task_result', 'task_attachment']
      );
      return {
        task_id: cleanId,
        status: 'done',
        accepted: true,
        attachments: attMap.get(cleanId) || []
      };
    }));
  } catch (err) {
    if (writtenRelPaths.length > 0) {
      removeManagedAttachmentFiles(dbPath, writtenRelPaths);
    }
    throw err;
  }
}

export function cancelTask(
  dbPath,
  { task_id, cancel_all_queued = false, conversation_id, reason } = {},
  options = {}
) {
  if (task_id !== undefined && task_id !== null && typeof task_id !== 'string') {
    throw new BridgeError('task_id must be a string', 'INVALID_TEXT');
  }
  const clearAll = cancel_all_queued == null ? false : cancel_all_queued;
  if (typeof clearAll !== 'boolean') {
    throw new BridgeError('cancel_all_queued must be a boolean', 'INVALID_CANCEL_ARGS');
  }
  const hasTaskId = typeof task_id === 'string' && task_id.trim().length > 0;
  if (!hasTaskId && clearAll !== true) {
    throw new BridgeError('Provide either task_id or cancel_all_queued: true', 'INVALID_CANCEL_ARGS');
  }
  if (hasTaskId && clearAll === true) {
    throw new BridgeError('Pass either task_id or cancel_all_queued: true, not both', 'INVALID_CANCEL_ARGS');
  }
  const cleanReason = validateOptionalText(reason, MAX_REASON, 'reason');
  const filterConv = conversation_id !== undefined && conversation_id !== null && conversation_id !== ''
    ? normalizeUuid(conversation_id, 'conversation_id')
    : null;
  const now = nowSec(options);

  return withDb(dbPath, db => inImmediateTx(db, () => {
    expireStaleJobs(db, now, options);

    if (clearAll === true) {
      const rows = filterConv
        ? db.prepare(`SELECT id FROM jobs WHERE status = 'queued' AND conversation_id = ? ORDER BY rowid ASC`).all(filterConv)
        : db.prepare(`SELECT id FROM jobs WHERE status = 'queued' ORDER BY rowid ASC`).all();
      const ids = rows.map(r => r.id);
      if (ids.length > 0) {
        const msg = cleanReason || 'Cancelled (queue cleared)';
        if (filterConv) {
          db.prepare(`
            UPDATE jobs SET status = 'cancelled', error = ?, updated = ?
            WHERE status = 'queued' AND conversation_id = ?
          `).run(msg, now, filterConv);
        } else {
          db.prepare(`
            UPDATE jobs SET status = 'cancelled', error = ?, updated = ?
            WHERE status = 'queued'
          `).run(msg, now);
        }
      }
      return {
        cancelled_count: ids.length,
        cancelled_task_ids: ids
      };
    }

    const cleanId = validateText(task_id, 128, 'task_id').trim();
    const row = db.prepare('SELECT id, conversation_id, status FROM jobs WHERE id = ?').get(cleanId);
    if (!row) {
      throw new BridgeError(`Unknown task ID: ${cleanId}`, 'UNKNOWN_TASK');
    }
    if (row.status === 'cancelled') {
      return {
        task_id: cleanId,
        conversation_id: row.conversation_id,
        previous_status: 'cancelled',
        status: 'cancelled'
      };
    }
    if (!CANCELLABLE_STATUSES.has(row.status)) {
      throw new BridgeError(`Cannot cancel task in terminal status ${row.status}`, 'INVALID_STATE');
    }
    db.prepare(`
      UPDATE jobs SET status = 'cancelled', error = ?, updated = ? WHERE id = ?
    `).run(cleanReason || 'Cancelled by caller', now, cleanId);
    return {
      task_id: cleanId,
      conversation_id: row.conversation_id,
      previous_status: row.status,
      status: 'cancelled'
    };
  }));
}

export function pruneOrphanedAttachments(dbPath) {
  let cleanupPlan = null;
  withDb(dbPath, db => inImmediateTx(db, () => {
    cleanupPlan = collectAndDeleteOrphanedAttachmentsInTx(db);
  }));
  const removedFiles = finalizeOrphanedDiskCleanup(dbPath, cleanupPlan);
  return {
    deleted_attachment_rows: cleanupPlan?.deletedAttachmentRows || 0,
    deleted_files: removedFiles
  };
}

function pruneTerminalTablesInTx(
  db,
  {
    maxTerminalTasks = MAX_TERMINAL_HISTORY_RETENTION,
    maxProcessedNotifications = MAX_TERMINAL_HISTORY_RETENTION,
    maxTerminalAsks = MAX_TERMINAL_HISTORY_RETENTION,
    maxAgeSeconds = null,
    now
  }
) {
  let prunedTasks = 0;
  let prunedNotifications = 0;
  let prunedAsks = 0;
  const hasAgeCutoff = Number.isFinite(maxAgeSeconds) && maxAgeSeconds > 0;
  const cutoffSec = hasAgeCutoff ? (now - maxAgeSeconds) : null;

  if (hasAgeCutoff) {
    prunedTasks += Number(
      db.prepare(`
        DELETE FROM jobs
        WHERE status IN ('done', 'cancelled', 'send_failed') AND updated < ?
      `).run(cutoffSec).changes || 0
    );
    prunedNotifications += Number(
      db.prepare(`
        DELETE FROM notifications
        WHERE status = 'processed_by_codex' AND updated < ?
      `).run(cutoffSec).changes || 0
    );
    prunedAsks += Number(
      db.prepare(`
        DELETE FROM codex_asks
        WHERE status IN ('done', 'failed', 'timed_out') AND updated_at < ?
      `).run(cutoffSec).changes || 0
    );
  }

  if (Number.isInteger(maxTerminalTasks) && maxTerminalTasks >= 0) {
    const cnt = Number(
      db.prepare(`SELECT COUNT(*) AS cnt FROM jobs WHERE status IN ('done', 'cancelled', 'send_failed')`).get()?.cnt || 0
    );
    if (cnt > maxTerminalTasks) {
      prunedTasks += Number(
        db.prepare(`
          DELETE FROM jobs
          WHERE id IN (
            SELECT id FROM jobs
            WHERE status IN ('done', 'cancelled', 'send_failed')
            ORDER BY updated DESC, rowid DESC
            LIMIT -1 OFFSET ?
          )
        `).run(maxTerminalTasks).changes || 0
      );
    }
  }

  if (Number.isInteger(maxProcessedNotifications) && maxProcessedNotifications >= 0) {
    const cnt = Number(
      db.prepare(`SELECT COUNT(*) AS cnt FROM notifications WHERE status = 'processed_by_codex'`).get()?.cnt || 0
    );
    if (cnt > maxProcessedNotifications) {
      prunedNotifications += Number(
        db.prepare(`
          DELETE FROM notifications
          WHERE id IN (
            SELECT id FROM notifications
            WHERE status = 'processed_by_codex'
            ORDER BY updated DESC, rowid DESC
            LIMIT -1 OFFSET ?
          )
        `).run(maxProcessedNotifications).changes || 0
      );
    }
  }

  if (Number.isInteger(maxTerminalAsks) && maxTerminalAsks >= 0) {
    const cnt = Number(
      db.prepare(`SELECT COUNT(*) AS cnt FROM codex_asks WHERE status IN ('done', 'failed', 'timed_out')`).get()?.cnt || 0
    );
    if (cnt > maxTerminalAsks) {
      prunedAsks += Number(
        db.prepare(`
          DELETE FROM codex_asks
          WHERE id IN (
            SELECT id FROM codex_asks
            WHERE status IN ('done', 'failed', 'timed_out')
            ORDER BY updated_at DESC, rowid DESC
            LIMIT -1 OFFSET ?
          )
        `).run(maxTerminalAsks).changes || 0
      );
    }
  }

  const totalPrunedRows = prunedTasks + prunedNotifications + prunedAsks;
  const cleanupPlan = collectAndDeleteOrphanedAttachmentsInTx(db);
  return {
    prunedTasks,
    prunedNotifications,
    prunedAsks,
    totalPrunedRows,
    cleanupPlan
  };
}

export function pruneHistoryByRetention(
  dbPath,
  {
    maxTerminalTasks = MAX_TERMINAL_HISTORY_RETENTION,
    maxProcessedNotifications = MAX_TERMINAL_HISTORY_RETENTION,
    maxTerminalAsks = MAX_TERMINAL_HISTORY_RETENTION,
    maxAgeSeconds = null
  } = {},
  options = {}
) {
  if (!existsSync(dbPath)) {
    return {
      pruned_tasks_count: 0,
      pruned_notifications_count: 0,
      pruned_asks_count: 0,
      deleted_attachments_count: 0,
      deleted_attachment_files: 0
    };
  }
  const now = nowSec(options);
  let outcome = null;
  withDb(dbPath, db => inImmediateTx(db, () => {
    expireStaleJobs(db, now, options);
    outcome = pruneTerminalTablesInTx(db, {
      maxTerminalTasks,
      maxProcessedNotifications,
      maxTerminalAsks,
      maxAgeSeconds,
      now
    });
  }));
  const deletedFiles = finalizeOrphanedDiskCleanup(dbPath, outcome?.cleanupPlan);
  return {
    pruned_tasks_count: outcome?.prunedTasks || 0,
    pruned_notifications_count: outcome?.prunedNotifications || 0,
    pruned_asks_count: outcome?.prunedAsks || 0,
    deleted_attachments_count: outcome?.cleanupPlan?.deletedAttachmentRows || 0,
    deleted_attachment_files: deletedFiles
  };
}

export function clearHistoryTasks(
  dbPath,
  { conversation_id, only_done = false, include_asks = false } = {},
  options = {}
) {
  if (typeof only_done !== 'boolean') {
    throw new BridgeError('only_done must be a boolean', 'INVALID_ARGS');
  }
  const filterConv = conversation_id !== undefined && conversation_id !== null && conversation_id !== ''
    ? normalizeUuid(conversation_id, 'conversation_id')
    : null;
  const now = nowSec(options);

  let cleanupPlan = null;
  const out = withDb(dbPath, db => inImmediateTx(db, () => {
    expireStaleJobs(db, now, options);
    const statusListSql = only_done ? `('done')` : `('done', 'cancelled', 'send_failed')`;
    const res = filterConv
      ? db.prepare(`DELETE FROM jobs WHERE conversation_id = ? AND status IN ${statusListSql}`).run(filterConv)
      : db.prepare(`DELETE FROM jobs WHERE status IN ${statusListSql}`).run();
    let deletedAsksCount = 0;
    if (include_asks) {
      const askStatusSql = only_done ? `('done')` : `('done', 'failed', 'timed_out')`;
      const askRes = filterConv
        ? db.prepare(`DELETE FROM codex_asks WHERE conversation_id = ? AND status IN ${askStatusSql}`).run(filterConv)
        : db.prepare(`DELETE FROM codex_asks WHERE status IN ${askStatusSql}`).run();
      deletedAsksCount = Number(askRes.changes || 0);
    }
    cleanupPlan = collectAndDeleteOrphanedAttachmentsInTx(db);
    return {
      deleted_count: Number(res.changes || 0) + deletedAsksCount,
      deleted_tasks_count: Number(res.changes || 0),
      ...(include_asks ? { deleted_asks_count: deletedAsksCount } : {}),
      conversation_id: filterConv
    };
  }));
  const deletedFiles = finalizeOrphanedDiskCleanup(dbPath, cleanupPlan);
  return {
    ...out,
    deleted_attachments_count: cleanupPlan?.deletedAttachmentRows || 0,
    deleted_attachment_files: deletedFiles
  };
}

export function clearHistory(
  dbPath,
  { conversation_id, only_done = false, include_asks = true } = {},
  options = {}
) {
  return clearHistoryTasks(dbPath, { conversation_id, only_done, include_asks }, options);
}

export function clearProcessedNotifications(
  dbPath,
  { conversation_id } = {},
  options = {}
) {
  const filterConv = conversation_id !== undefined && conversation_id !== null && conversation_id !== ''
    ? normalizeUuid(conversation_id, 'conversation_id')
    : null;
  const now = nowSec(options);

  let cleanupPlan = null;
  const out = withDb(dbPath, db => {
    const pendingRows = filterConv
      ? db.prepare(`SELECT * FROM notifications WHERE conversation_id = ? AND status != 'processed_by_codex' ORDER BY rowid DESC LIMIT 30`).all(filterConv)
      : db.prepare(`SELECT * FROM notifications WHERE status != 'processed_by_codex' ORDER BY rowid DESC LIMIT 30`).all();
    const inspections = collectPendingNotificationInspections(pendingRows, options, now);

    return inImmediateTx(db, () => {
      applyNotificationInspectionsOnDb(db, inspections, now);
      const res = filterConv
        ? db.prepare(`DELETE FROM notifications WHERE conversation_id = ? AND status = 'processed_by_codex'`).run(filterConv)
        : db.prepare(`DELETE FROM notifications WHERE status = 'processed_by_codex'`).run();
      cleanupPlan = collectAndDeleteOrphanedAttachmentsInTx(db);
      return {
        deleted_count: Number(res.changes || 0),
        conversation_id: filterConv
      };
    });
  });
  const deletedFiles = finalizeOrphanedDiskCleanup(dbPath, cleanupPlan);
  return {
    ...out,
    deleted_attachments_count: cleanupPlan?.deletedAttachmentRows || 0,
    deleted_attachment_files: deletedFiles
  };
}

export function getTaskDetail(dbPath, taskId, options = {}) {
  const cleanId = validateText(taskId, 128, 'task_id').trim();
  const now = nowSec(options);

  return withDb(dbPath, db => {
    const defaultTimeoutSec = resolveResultTimeoutSec(options, db);
    expireStaleJobs(db, now, options);
    const row = db.prepare(`
      SELECT rowid AS _rowid, id AS task_id, conversation_id, title, status, prompt, result, error,
             timeout_sec, progress, progress_percent, progress_at, progress_count, client_kind, created, updated
      FROM jobs WHERE id = ?
    `).get(cleanId);
    if (!row) {
      throw new BridgeError(`Unknown task ID: ${cleanId}`, 'UNKNOWN_TASK');
    }
    const convId = String(row.conversation_id || '').trim().toLowerCase();
    const authRow = db.prepare(`
      SELECT label, workspace, client_kind FROM authorized_conversations WHERE conversation_id = ?
    `).get(convId);
    const metaMap = resolveConversationMetadata([convId], { ...options, dbPath });
    const meta = metaMap.get(convId) || { title: null, workspace_name: null, workspace_path: null };
    const fallbackWs = (!meta.workspace_path && authRow?.workspace)
      ? parseWorkspaceUris(authRow.workspace)
      : { workspace_name: null, workspace_path: null };
    const wsName = meta.workspace_name || fallbackWs.workspace_name || null;
    const wsPath = meta.workspace_path || fallbackWs.workspace_path || null;
    const displayTitle = pickDisplayTitle({ title: meta.title, label: authRow?.label ?? null });
    const blocker = row.status === 'queued'
      ? findConversationQueueBlocker(db, row.conversation_id)
      : null;
    const attMap = loadAttachmentsBySourceIdsOnDb(
      db,
      dbPath,
      [row.task_id],
      ['task_prompt', 'task_result', 'task_attachment']
    );

    return {
      task_id: row.task_id,
      conversation_id: convId,
      client_kind: row.client_kind || authRow?.client_kind || 'codex',
      conversation_title: displayTitle,
      conversation_label: cleanPublicLabel(authRow?.label),
      conversation_workspace: wsName,
      conversation_workspace_path: wsPath,
      title: row.title ?? null,
      status: row.status,
      queue_position: row.status === 'queued' ? computeQueuePosition(db, row.conversation_id, row._rowid) : null,
      queue_blocked_by_task_id: blocker?.id || null,
      timeout_seconds: Number(row.timeout_sec) || defaultTimeoutSec,
      prompt: row.prompt,
      result: row.result ?? null,
      error: row.error ?? null,
      attachments: attMap.get(row.task_id) || [],
      progress: row.progress ?? null,
      progress_percent: row.progress_percent ?? null,
      progress_updated_at: row.progress_at ?? null,
      progress_count: Number(row.progress_count || 0),
      created_at: row.created ?? row.updated,
      updated_at: row.updated,
      cancellable: CANCELLABLE_STATUSES.has(row.status)
    };
  });
}

export function claimNextQueuedTask(dbPath, options = {}) {
  const now = nowSec(options);
  return withDb(dbPath, db => inImmediateTx(db, () => {
    expireStaleJobs(db, now, options);
    const job = db.prepare(`
      SELECT j.id, j.conversation_id, j.title, j.prompt, j.timeout_sec, j.client_kind
      FROM jobs j
      WHERE j.status = 'queued'
        AND EXISTS (
          SELECT 1 FROM authorized_conversations auth
          WHERE lower(auth.conversation_id) = lower(j.conversation_id)
        )
        AND NOT EXISTS (
          SELECT 1 FROM jobs active
          WHERE active.conversation_id = j.conversation_id
            AND active.status IN ('sending', 'sent', 'delivery_unknown', 'result_timeout')
        )
      ORDER BY j.rowid ASC
      LIMIT 1
    `).get();
    if (!job) return null;
    db.prepare(`
      UPDATE jobs SET status = 'sending', updated = ? WHERE id = ?
    `).run(now, job.id);
    const extraAttMap = loadAttachmentsBySourceIdsOnDb(db, dbPath, [job.id], ['task_attachment']);
    const extraAtts = extraAttMap.get(job.id) || [];
    let effectivePrompt = job.prompt;
    if (extraAtts.length > 0) {
      const attLines = extraAtts.map(
        a => `- ${a.title || a.id} (${a.byte_size} bytes, ${a.line_count} lines) -> call read_attachment(attachment_id="${a.id}")`
      );
      effectivePrompt = `${effectivePrompt}\n\n[Attached Artifacts]\n${attLines.join('\n')}`;
    }
    return {
      id: job.id,
      conversation_id: job.conversation_id,
      client_kind: job.client_kind || 'codex',
      title: job.title ?? null,
      prompt: effectivePrompt,
      timeout_seconds: job.timeout_sec ?? null
    };
  }));
}

export function finalizeTaskDelivery(dbPath, taskId, { status, error = null } = {}, options = {}) {
  const now = nowSec(options);
  return withDb(dbPath, db => inImmediateTx(db, () => {
    const res = db.prepare(`
      UPDATE jobs
      SET status = ?, error = ?, updated = ?
      WHERE id = ? AND status = 'sending'
    `).run(status, error, now, taskId);
    saveSetting(db, 'sidecar_seen', String(now));
    return Number(res.changes || 0) > 0;
  }));
}

export function recordSidecarHeartbeat(dbPath, options = {}) {
  const now = nowSec(options);
  withDb(dbPath, db => {
    saveSetting(db, 'sidecar_seen', String(now));
  });
}

function parseEvidencePathsJson(raw) {
  if (!raw || typeof raw !== 'string') return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(x => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function resolveNotificationIdInput({ message_id, notification_id } = {}) {
  const hasMsgId = message_id !== undefined && message_id !== null && String(message_id).trim() !== '';
  const hasNotifId = notification_id !== undefined && notification_id !== null && String(notification_id).trim() !== '';
  if (!hasMsgId && !hasNotifId) {
    throw new BridgeError('Provide message_id (or notification_id) to query or acknowledge a notification', 'MISSING_ARG');
  }
  const cleanMsg = hasMsgId ? validateText(message_id, 128, 'message_id').trim() : null;
  const cleanNotif = hasNotifId ? validateText(notification_id, 128, 'notification_id').trim() : null;
  if (cleanMsg && cleanNotif && cleanMsg !== cleanNotif) {
    throw new BridgeError('message_id and notification_id must match when both are provided', 'INVALID_ARGS');
  }
  return cleanMsg || cleanNotif;
}

function collectPendingNotificationInspections(rows, options = {}, now = nowSec(options)) {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  const candidates = rows.filter(
    r => r && r.status !== 'processed_by_codex' && r.codex_thread_id && r.delivery_mode === 'codex_queue'
  );
  if (candidates.length === 0) return [];

  const codexSqliteDir = resolveCodexSqliteDir(options);
  const customInspectFn = typeof options?.inspectCodexFn === 'function' ? options.inspectCodexFn : null;
  const inspectFn = customInspectFn || inspectCodexNotificationDelivery;
  const sharedSession = customInspectFn ? null : createCodexInspectionSession(codexSqliteDir);

  const out = [];
  try {
    for (const row of candidates) {
      const inspected = inspectFn({
        notificationId: row.id,
        threadId: row.codex_thread_id,
        codexQueueId: row.codex_queue_id,
        codexClientId: row.codex_client_id,
        queuePoppedAtSec: row.codex_queue_popped_at ?? null,
        createdAtSec: row.created,
        updatedAtSec: row.updated,
        codexSqliteDir,
        ...(sharedSession ? { sharedSession } : {}),
        nowSec: now
      });
      if (inspected) {
        out.push({ id: row.id, inspected });
      }
    }
  } finally {
    sharedSession?.close();
  }
  return out;
}

function applyNotificationInspectionsOnDb(db, inspections, now) {
  if (!Array.isArray(inspections) || inspections.length === 0) return false;
  const selectRowStmt = db.prepare(`
    SELECT id, status, transport_status, codex_client_id, codex_queue_popped_at, codex_turn_status, host_capability_note
    FROM notifications
    WHERE id = ?
  `);

  let anyUpdated = false;
  for (const { id, inspected } of inspections) {
    const row = selectRowStmt.get(id);
    if (!row || row.status === 'processed_by_codex') continue;

    const currentRank = NOTIFICATION_STATE_RANK[row.status] ?? 0;
    const nextRank = NOTIFICATION_STATE_RANK[inspected.state] ?? 0;
    const discoveredClientId = inspected.clientId && inspected.clientId !== row.codex_client_id
      ? inspected.clientId
      : null;
    const nextQueuePoppedAt = inspected.queuePoppedAt === undefined
      ? (row.codex_queue_popped_at ?? null)
      : inspected.queuePoppedAt;
    const poppedAtChanged = nextQueuePoppedAt !== (row.codex_queue_popped_at ?? null);

    if (nextRank > currentRank) {
      if (inspected.state === 'processed_by_codex') {
        db.prepare(`
          UPDATE notifications
          SET status = 'processed_by_codex',
              transport_status = ?,
              codex_client_id = COALESCE(?, codex_client_id),
              codex_queue_popped_at = NULL,
              codex_turn_id = COALESCE(?, codex_turn_id),
              codex_turn_status = COALESCE(?, codex_turn_status),
              delivered_at = COALESCE(delivered_at, ?, ?),
              processed_at = COALESCE(processed_at, ?, ?),
              host_capability_note = ?,
              updated = ?
          WHERE id = ? AND status != 'processed_by_codex'
        `).run(
          inspected.transportStatus || 'chat_turn_completed',
          discoveredClientId,
          inspected.turnId || null,
          inspected.turnStatus || 'completed',
          inspected.deliveredAt ?? null,
          now,
          inspected.processedAt ?? null,
          now,
          '目标 Codex 聊天已完成该独立消息所在回合的处理（Codex 已处理）。',
          now,
          row.id
        );
        anyUpdated = true;
      } else if (inspected.state === 'delivered_to_chat') {
        const incompleteNote = inspected.transportStatus === 'chat_turn_incomplete'
          ? `消息已送达目标 Codex 聊天（回合状态：${inspected.turnStatus || 'interrupted'}，尚未完成最终处理）。`
          : '消息已进入目标 Codex 聊天当前回合，正在由 Codex 处理中（已送达聊天）。';
        db.prepare(`
          UPDATE notifications
          SET status = 'delivered_to_chat',
              transport_status = ?,
              codex_client_id = COALESCE(?, codex_client_id),
              codex_queue_popped_at = NULL,
              codex_turn_id = COALESCE(?, codex_turn_id),
              codex_turn_status = COALESCE(?, codex_turn_status),
              delivered_at = COALESCE(delivered_at, ?, ?),
              host_capability_note = ?,
              updated = ?
          WHERE id = ? AND status = 'saved'
        `).run(
          inspected.transportStatus || 'chat_turn_in_progress',
          discoveredClientId,
          inspected.turnId || null,
          inspected.turnStatus || 'inProgress',
          inspected.deliveredAt ?? null,
          now,
          incompleteNote,
          now,
          row.id
        );
        anyUpdated = true;
      }
    } else if (
      row.status === 'saved'
      && inspected.transportStatus === 'queue_dropped'
      && row.transport_status !== 'queue_dropped'
    ) {
      db.prepare(`
        UPDATE notifications
        SET transport_status = 'queue_dropped',
            codex_client_id = COALESCE(?, codex_client_id),
            codex_queue_popped_at = ?,
            host_capability_note = ?,
            updated = ?
        WHERE id = ? AND status = 'saved'
      `).run(
        discoveredClientId,
        nextQueuePoppedAt,
        '该通知在进入聊天回合前已从 Codex 线程待收队列移除，现仍持久化保存在桥接信箱（已保存），Codex 可通过 get_notifications 拉取。',
        now,
        row.id
      );
      anyUpdated = true;
    } else if (
      row.status === 'delivered_to_chat'
      && inspected.state === 'delivered_to_chat'
      && inspected.turnStatus
      && inspected.turnStatus !== row.codex_turn_status
    ) {
      const updatedNote = inspected.transportStatus === 'chat_turn_incomplete'
        ? `消息已送达目标 Codex 聊天（回合状态：${inspected.turnStatus}，尚未完成最终处理）。`
        : row.host_capability_note;
      db.prepare(`
        UPDATE notifications
        SET transport_status = ?,
            codex_client_id = COALESCE(?, codex_client_id),
            codex_turn_id = COALESCE(?, codex_turn_id),
            codex_turn_status = ?,
            host_capability_note = ?,
            updated = ?
        WHERE id = ? AND status = 'delivered_to_chat'
      `).run(
        inspected.transportStatus || row.transport_status,
        discoveredClientId,
        inspected.turnId || null,
        inspected.turnStatus,
        updatedNote,
        now,
        row.id
      );
      anyUpdated = true;
    } else if (discoveredClientId || poppedAtChanged) {
      db.prepare(`
        UPDATE notifications
        SET codex_client_id = COALESCE(?, codex_client_id),
            codex_queue_popped_at = ?
        WHERE id = ?
      `).run(discoveredClientId, nextQueuePoppedAt, row.id);
      anyUpdated = true;
    }
  }
  return anyUpdated;
}

function deriveEnglishHostCapabilityNote(row) {
  if (!row || !row.host_capability_note) return null;
  const st = row.status;
  const ts = row.transport_status;
  const dm = row.delivery_mode;
  const turnStatus = row.codex_turn_status;

  if (st === 'processed_by_codex') {
    if (ts === 'chat_turn_completed') {
      return 'Target Codex chat completed the turn containing this standalone notification (Processed by Codex).';
    }
    return 'Acknowledged as processed via ack_notification (Processed by Codex).';
  }
  if (st === 'delivered_to_chat') {
    if (ts === 'mcp_delivered') {
      return 'Fetched into chat context via get_notifications (Delivered to Chat).';
    }
    if (ts === 'chat_turn_incomplete') {
      return `Delivered to target Codex chat (turn status: ${turnStatus || 'interrupted'}; awaiting final completion).`;
    }
    return 'Delivered into the active Codex chat turn and currently in progress (Delivered to Chat).';
  }
  if (ts === 'queue_dropped') {
    return 'Removed from the Codex thread input queue before entering a turn; still safely persisted in the bridge mailbox (Saved) for get_notifications polling.';
  }
  if (ts === 'queued_in_codex') {
    if (row.wake_succeeded) {
      return 'Target Codex chat was idle; message queued and host wakeup requested via --resume.';
    }
    if (String(row.host_capability_note).includes('正在执行回合')) {
      return 'Target Codex chat is currently mid-turn; message queued (queued_in_codex) for automatic next-input delivery when the current turn finishes.';
    }
    return 'Queued in target Codex chat (queued_in_codex); local app-server daemon is not active (stdio mode), so it will deliver automatically on the next chat turn or via get_notifications.';
  }
  if (dm === 'poll_only' || ts === 'mailbox_saved') {
    if (!row.codex_thread_id) {
      return 'No local codex_thread_id paired on this session (poll-only mode): persisted in the bridge mailbox (Saved) for retrieval via get_notifications and ack_notification.';
    }
    if (String(row.host_capability_note).includes('未检测到可用的本地 codex CLI')) {
      return 'Local codex CLI not detected (poll-only fallback): persisted in the bridge mailbox (Saved) for get_notifications polling.';
    }
    if (String(row.host_capability_note).includes('尝试通过 codex queue 投递未成功')) {
      return 'codex queue delivery was unavailable; message remains safely persisted in the bridge mailbox (Saved) for get_notifications polling.';
    }
    return 'Session configured in poll_only mode: persisted in the bridge mailbox (Saved), awaiting get_notifications polling.';
  }
  return 'Message persisted in bridge mailbox; delivering to paired Codex chat…';
}

function formatNotificationRow(row, sessionInfo = {}, authRow = null, includeFullBody = true, attachments = []) {
  const status = row.status;
  const statusLabel = NOTIFICATION_STATUS_LABELS[status] || status;
  const statusLabelEn = NOTIFICATION_STATUS_LABELS_EN[status] || status;
  const hostCapabilityNoteEn = deriveEnglishHostCapabilityNote(row);
  const evidencePaths = parseEvidencePathsJson(row.evidence_paths);
  const matchingAuthCodexTitle = (
    row.codex_thread_id
    && authRow?.codex_thread_id
    && String(authRow.codex_thread_id).trim().toLowerCase() === String(row.codex_thread_id).trim().toLowerCase()
  )
    ? (authRow.codex_thread_title ?? null)
    : null;
  const base = {
    message_id: row.id,
    notification_id: row.id,
    conversation_id: row.conversation_id,
    conversation_title: sessionInfo.displayTitle ?? null,
    conversation_label: cleanPublicLabel(sessionInfo.label ?? authRow?.label ?? null),
    conversation_workspace: sessionInfo.wsName ?? null,
    conversation_workspace_path: sessionInfo.wsPath ?? null,
    codex_thread_id: row.codex_thread_id ?? null,
    codex_thread_title: row.codex_thread_title ?? matchingAuthCodexTitle ?? null,
    title: row.title ?? null,
    summary: includeFullBody ? row.summary : truncatePreview(row.summary, 220),
    summary_preview: truncatePreview(row.summary, 160),
    ...(includeFullBody ? { message: row.message ?? null } : { message_preview: row.message ? truncatePreview(row.message, 160) : null, has_message: Boolean(row.message) }),
    evidence_paths: evidencePaths,
    evidence_count: evidencePaths.length,
    attachments,
    related_task_id: row.related_task_id ?? null,
    status,
    status_label: statusLabel,
    status_label_en: statusLabelEn,
    delivery_mode: row.delivery_mode,
    transport_status: row.transport_status,
    wake_attempted: Boolean(row.wake_attempted),
    wake_succeeded: Boolean(row.wake_succeeded),
    codex_queue_id: row.codex_queue_id ?? null,
    codex_turn_id: row.codex_turn_id ?? null,
    codex_turn_status: row.codex_turn_status ?? null,
    host_capability_note: row.host_capability_note ?? null,
    host_capability_note_en: hostCapabilityNoteEn,
    ack_note: row.ack_note ?? null,
    delivered_at: row.delivered_at ?? null,
    processed_at: row.processed_at ?? null,
    created_at: row.created,
    updated_at: row.updated
  };
  return base;
}

function readNotificationSnapshot(dbPath, id, options = {}) {
  const now = nowSec(options);
  return withDb(dbPath, db => {
    let row = db.prepare('SELECT * FROM notifications WHERE id = ?').get(id);
    if (!row) {
      throw new BridgeError(`Unknown notification message_id: ${id}`, 'UNKNOWN_NOTIFICATION');
    }
    const inspections = collectPendingNotificationInspections([row], options, now);
    if (inspections.length > 0) {
      const changed = inImmediateTx(db, () => applyNotificationInspectionsOnDb(db, inspections, now));
      if (changed) {
        row = db.prepare('SELECT * FROM notifications WHERE id = ?').get(id);
      }
    }
    const convId = String(row.conversation_id || '').trim().toLowerCase();
    const authRow = db.prepare(`
      SELECT label, workspace, codex_thread_id, codex_thread_title
      FROM authorized_conversations WHERE conversation_id = ?
    `).get(convId);
    const attMap = loadAttachmentsBySourceIdsOnDb(
      db,
      dbPath,
      [row.id],
      ['notification_message', 'notification_attachment']
    );
    const metaMap = resolveConversationMetadata([convId], { ...options, dbPath });
    const meta = metaMap.get(convId) || { title: null, workspace_name: null, workspace_path: null };
    const fallbackWs = (!meta.workspace_path && authRow?.workspace)
      ? parseWorkspaceUris(authRow.workspace)
      : { workspace_name: null, workspace_path: null };
    const sessionInfo = {
      displayTitle: pickDisplayTitle({ title: meta.title, label: authRow?.label ?? null }),
      label: authRow?.label ?? null,
      wsName: meta.workspace_name || fallbackWs.workspace_name || null,
      wsPath: meta.workspace_path || fallbackWs.workspace_path || null
    };
    return formatNotificationRow(row, sessionInfo, authRow, true, attMap.get(row.id) || []);
  });
}

export async function notifyCodex(
  dbPath,
  {
    summary,
    message,
    title,
    evidence_paths,
    attachments,
    conversation_id,
    codex_thread_id,
    related_task_id,
    wait_seconds = 0
  } = {},
  options = {}
) {
  const cleanSummary = validateText(summary, MAX_SUMMARY, 'summary').trim();
  const cleanMessage = validateOptionalBodyText(message, MAX_RESULT, 'message');
  const cleanTitle = validateOptionalText(title, MAX_TITLE, 'title');
  const cleanEvidencePaths = validateEvidencePaths(evidence_paths);
  const explicitAttachmentItems = validateExplicitAttachments(attachments);
  const cleanRelatedTaskId = validateOptionalText(related_task_id, 128, 'related_task_id');
  const cleanWait = validateWaitSeconds(wait_seconds);

  const explicitConv = conversation_id !== undefined && conversation_id !== null && conversation_id !== ''
    ? normalizeUuid(conversation_id, 'conversation_id')
    : null;
  const explicitCodexRef = validateOptionalCodexThreadRef(codex_thread_id, 'codex_thread_id');

  const codexSqliteDir = resolveCodexSqliteDir(options);
  const explicitCodexMeta = explicitCodexRef
    ? lookupCodexThreadMetadata(explicitCodexRef, { codexSqliteDir })
    : { found: false };
  const resolvedExplicitCodexId = explicitCodexRef
    ? (explicitCodexMeta.found ? explicitCodexMeta.id : explicitCodexRef)
    : null;

  const now = nowSec(options);
  const notificationId = randomUUID();

  // Step 1: Atomically verify authorization and persist notification as 'saved' before external CLI invocation
  const prepared = withDb(dbPath, db => inImmediateTx(db, () => {
    const rawDefaultConv = readSetting(db, 'conversation_id');
    const defaultConv = rawDefaultConv ? rawDefaultConv.trim().toLowerCase() : null;

    let targetConv = explicitConv;
    let authRow = null;

    if (targetConv) {
      authRow = db.prepare(`
        SELECT conversation_id, label, workspace, codex_thread_id, codex_thread_title, codex_cwd, codex_delivery_mode
        FROM authorized_conversations WHERE conversation_id = ?
      `).get(targetConv);
      if (!authRow && targetConv !== defaultConv) {
        throw new BridgeError(
          `Conversation ${targetConv} is not bound/authorized. Bind or authorize it in Codex Bridge first.`,
          'UNAUTHORIZED_CONVERSATION'
        );
      }
    } else if (resolvedExplicitCodexId) {
      authRow = db.prepare(`
        SELECT conversation_id, label, workspace, codex_thread_id, codex_thread_title, codex_cwd, codex_delivery_mode
        FROM authorized_conversations
        WHERE lower(codex_thread_id) = lower(?) OR lower(codex_thread_id) = lower(?)
        ORDER BY CASE WHEN conversation_id = ? THEN 0 ELSE 1 END, last_used_at DESC
        LIMIT 1
      `).get(resolvedExplicitCodexId, explicitCodexRef, defaultConv || '');
      if (!authRow) {
        throw new BridgeError(
          `Codex chat "${explicitCodexRef}" is not bound/authorized to any Antigravity conversation. Bind it via bind_codex_chat or the Bridge panel first.`,
          'UNAUTHORIZED_CODEX_CHAT'
        );
      }
      targetConv = String(authRow.conversation_id).trim().toLowerCase();
    } else {
      if (!defaultConv) {
        throw new BridgeError(
          'Antigravity has not been bound yet. Bind a conversation and pair a Codex chat first.',
          'UNBOUND'
        );
      }
      targetConv = defaultConv;
      authRow = db.prepare(`
        SELECT conversation_id, label, workspace, codex_thread_id, codex_thread_title, codex_cwd, codex_delivery_mode
        FROM authorized_conversations WHERE conversation_id = ?
      `).get(targetConv);
    }

    const boundCodexId = authRow?.codex_thread_id ? String(authRow.codex_thread_id).trim() : null;
    if (resolvedExplicitCodexId) {
      if (!boundCodexId) {
        throw new BridgeError(
          `Conversation ${targetConv} has not bound Codex chat "${explicitCodexRef}". Bind it via bind_codex_chat or the Bridge UI first.`,
          'UNAUTHORIZED_CODEX_CHAT'
        );
      }
      const boundMatches = boundCodexId.toLowerCase() === resolvedExplicitCodexId.toLowerCase()
        || boundCodexId.toLowerCase() === explicitCodexRef.toLowerCase();
      if (!boundMatches) {
        throw new BridgeError(
          `Codex chat mismatch for conversation ${targetConv}: bound to "${boundCodexId}", requested "${explicitCodexRef}".`,
          'UNAUTHORIZED_CODEX_CHAT'
        );
      }
    }

    let boundCodexTitle = authRow?.codex_thread_title ? String(authRow.codex_thread_title).trim() : null;
    if (!boundCodexTitle && boundCodexId) {
      if (explicitCodexMeta.found && explicitCodexMeta.id.toLowerCase() === boundCodexId.toLowerCase()) {
        boundCodexTitle = explicitCodexMeta.title;
      } else {
        const liveMeta = lookupCodexThreadMetadata(boundCodexId, { codexSqliteDir });
        if (liveMeta.found) boundCodexTitle = liveMeta.title;
      }
    }

    const configuredMode = authRow?.codex_delivery_mode || (boundCodexId ? 'auto' : 'poll_only');
    const shouldAttemptQueue = Boolean(boundCodexId && configuredMode !== 'poll_only');
    const initialMode = shouldAttemptQueue ? 'codex_queue' : 'poll_only';
    const initialNote = !boundCodexId
      ? '当前已授权会话尚未绑定本地 codex_thread_id（宿主当前仅支持保存或轮询）：消息已保存至桥接信箱（已保存），配对的 Codex 可调用 get_notifications 拉取并通过 ack_notification 标记处理。'
      : (configuredMode === 'poll_only'
        ? '当前绑定会话配置为仅保存/轮询模式（poll_only）：消息已保存至桥接信箱（已保存），等待 Codex 轮询读取。'
        : '消息已持久化保存，正在向已绑定的 Codex 聊天投递…');

    let storedMessage = cleanMessage;
    const writtenRelPaths = [];
    try {
      if (cleanMessage && cleanMessage.length > INLINE_RESULT_LIMIT) {
        const offloaded = writeManagedAttachmentFile({
          dbPath,
          content: cleanMessage,
          title: cleanTitle ? `${cleanTitle} (Notification)` : 'Notification Message',
          nowSec: now
        });
        writtenRelPaths.push(offloaded.rel_path);
        storedMessage = buildOffloadedInlineEnvelope(cleanMessage, offloaded);
        insertAttachmentRecordOnDb(db, offloaded, {
          sourceKind: 'notification_message',
          sourceId: notificationId,
          conversationId: targetConv,
          fieldName: 'message',
          now
        });
      }

      for (let i = 0; i < explicitAttachmentItems.length; i++) {
        const item = explicitAttachmentItems[i];
        const explicitAtt = writeManagedAttachmentFile({
          dbPath,
          content: item.content,
          ext: item.ext,
          title: item.title || `Notification Attachment ${i + 1}`,
          nowSec: now
        });
        writtenRelPaths.push(explicitAtt.rel_path);
        insertAttachmentRecordOnDb(db, explicitAtt, {
          sourceKind: 'notification_attachment',
          sourceId: notificationId,
          conversationId: targetConv,
          fieldName: 'attachment',
          now
        });
      }

      db.prepare(`
        INSERT INTO notifications (
          id, conversation_id, codex_thread_id, codex_thread_title, title, summary, message, evidence_paths, related_task_id,
          status, transport_status, delivery_mode, host_capability_note, created, updated
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'saved', 'mailbox_saved', ?, ?, ?, ?)
      `).run(
        notificationId,
        targetConv,
        boundCodexId,
        boundCodexTitle,
        cleanTitle,
        cleanSummary,
        storedMessage,
        JSON.stringify(cleanEvidencePaths),
        cleanRelatedTaskId,
        initialMode,
        initialNote,
        now,
        now
      );
    } catch (err) {
      if (writtenRelPaths.length > 0) {
        removeManagedAttachmentFiles(dbPath, writtenRelPaths);
      }
      throw err;
    }

    db.prepare(`
      UPDATE authorized_conversations SET last_used_at = ? WHERE conversation_id = ?
    `).run(now, targetConv);

    return {
      targetConv,
      boundCodexId,
      codexCwd: authRow?.codex_cwd || null,
      label: authRow?.label || null,
      shouldAttemptQueue,
      storedMessage
    };
  }));

  // Step 2: If bound to a local Codex thread in auto mode, attempt codex queue --resume
  if (prepared.shouldAttemptQueue && prepared.boundCodexId) {
    const metaMap = resolveConversationMetadata([prepared.targetConv], { ...options, dbPath });
    const convMeta = metaMap.get(prepared.targetConv) || { title: null, workspace_path: null };
    const convTitle = pickDisplayTitle({ title: convMeta.title, label: prepared.label });
    const effectiveCwd = prepared.codexCwd || convMeta.workspace_path || null;

    const busyCheckFn = typeof options?.isCodexBusyFn === 'function'
      ? options.isCodexBusyFn
      : isCodexThreadCurrentlyBusy;
    const preBusy = busyCheckFn(prepared.boundCodexId, { codexSqliteDir });

    const { text: queueMessageText } = formatNotificationForCodexQueue({
      notificationId,
      conversationId: prepared.targetConv,
      conversationTitle: convTitle,
      title: cleanTitle,
      summary: cleanSummary,
      message: prepared.storedMessage,
      evidencePaths: cleanEvidencePaths
    });

    const enqueueFn = typeof options?.enqueueCodexFn === 'function'
      ? options.enqueueCodexFn
      : enqueueCodexNotificationViaCli;

    const queueOutcome = await enqueueFn({
      threadId: prepared.boundCodexId,
      text: queueMessageText,
      cwd: effectiveCwd,
      codexCli: options?.codexCli,
      codexHome: options?.codexHome,
      codexSqliteHome: options?.codexSqliteHome,
      env: options?.env || process.env
    });

    const postNow = nowSec(options);
    const refreshed = withDb(dbPath, db => inImmediateTx(db, () => {
      const curRow = db.prepare('SELECT * FROM notifications WHERE id = ?').get(notificationId);
      if (!curRow) return null;

      if (!queueOutcome.queued) {
        const fallbackNote = !queueOutcome.cliAvailable
          ? '当前宿主未检测到可用的本地 codex CLI，仅支持保存与 MCP 轮询：消息已保存至桥接信箱（已保存），等待 Codex 调用 get_notifications 拉取。'
          : `尝试通过 codex queue 投递未成功（${queueOutcome.error || '未知原因'}）；消息已安全保存在桥接信箱（已保存），Codex 仍可通过 get_notifications 轮询读取。`;
        if (curRow.status === 'saved') {
          db.prepare(`
            UPDATE notifications
            SET delivery_mode = 'poll_only',
                transport_status = 'mailbox_saved',
                wake_attempted = ?,
                wake_succeeded = 0,
                host_capability_note = ?,
                updated = ?
            WHERE id = ? AND status = 'saved'
          `).run(queueOutcome.wakeAttempted ? 1 : 0, fallbackNote, postNow, notificationId);
        }
        return null;
      }

      const resolvedThread = queueOutcome.resolvedThreadId || prepared.boundCodexId;
      let capabilityNote;
      if (preBusy?.busy) {
        capabilityNote =
          '目标 Codex 聊天当前正在执行回合，消息已排入该聊天输入队列（queued_in_codex），将在当前回合结束、下一次可接收输入时自动送达并触发新一轮处理。';
      } else if (queueOutcome.wakeSucceeded) {
        capabilityNote =
          '目标 Codex 聊天空闲，消息已排入队列并已通过 --resume 请求宿主唤醒 Codex 处理。';
      } else {
        capabilityNote =
          '消息已排入目标 Codex 聊天待收队列（queued_in_codex）；当前宿主未运行本地 app-server daemon（Windows 桌面端采用 stdio 模式），--resume 无法直接跨进程唤醒空闲聊天，将在该聊天下次启动队列/新回合时自动送达，或由 Codex 调用 get_notifications 轮询读取。';
      }

      if (curRow.status === 'saved') {
        db.prepare(`
          UPDATE notifications
          SET codex_thread_id = ?,
              delivery_mode = 'codex_queue',
              transport_status = 'queued_in_codex',
              codex_queue_id = ?,
              wake_attempted = ?,
              wake_succeeded = ?,
              host_capability_note = ?,
              updated = ?
          WHERE id = ? AND status = 'saved'
        `).run(
          resolvedThread,
          queueOutcome.codexQueueId || null,
          queueOutcome.wakeAttempted ? 1 : 0,
          queueOutcome.wakeSucceeded ? 1 : 0,
          capabilityNote,
          postNow,
          notificationId
        );
      } else {
        db.prepare(`
          UPDATE notifications
          SET codex_queue_id = COALESCE(?, codex_queue_id),
              wake_attempted = ?,
              wake_succeeded = ?
          WHERE id = ?
        `).run(
          queueOutcome.codexQueueId || null,
          queueOutcome.wakeAttempted ? 1 : 0,
          queueOutcome.wakeSucceeded ? 1 : 0,
          notificationId
        );
      }

      return db.prepare('SELECT * FROM notifications WHERE id = ?').get(notificationId) || null;
    }));

    if (refreshed) {
      const inspections = collectPendingNotificationInspections([refreshed], options, postNow);
      if (inspections.length > 0) {
        withDb(dbPath, db => inImmediateTx(db, () => applyNotificationInspectionsOnDb(db, inspections, postNow)));
      }
    }
  }

  if (cleanWait > 0) {
    return getNotification(dbPath, { message_id: notificationId, wait_seconds: cleanWait }, options);
  }
  return readNotificationSnapshot(dbPath, notificationId, options);
}

export async function getNotification(
  dbPath,
  { message_id, notification_id, wait_seconds = 0 } = {},
  options = {}
) {
  const cleanId = resolveNotificationIdInput({ message_id, notification_id });
  const cleanWait = validateWaitSeconds(wait_seconds);
  const pollIntervalMs = Number.isFinite(options?.pollIntervalMs) && options.pollIntervalMs > 0
    ? options.pollIntervalMs
    : 200;

  const initial = readNotificationSnapshot(dbPath, cleanId, options);
  if (cleanWait <= 0 || initial.status === 'processed_by_codex' || options?.signal?.aborted) {
    return initial;
  }

  const initialStatus = initial.status;
  const deadline = performance.now() + cleanWait * 1000;

  while (true) {
    const remainingMs = deadline - performance.now();
    if (remainingMs <= 0 || options?.signal?.aborted) {
      return readNotificationSnapshot(dbPath, cleanId, options);
    }
    try {
      await delay(Math.min(pollIntervalMs, Math.max(10, Math.ceil(remainingMs))), undefined, {
        ...(options?.signal ? { signal: options.signal } : {})
      });
    } catch (err) {
      if (err?.name === 'AbortError') {
        return readNotificationSnapshot(dbPath, cleanId, options);
      }
      throw err;
    }
    const snap = readNotificationSnapshot(dbPath, cleanId, options);
    // Wake immediately when status advances (saved -> delivered_to_chat/processed_by_codex, or delivered_to_chat -> processed_by_codex)
    if (snap.status === 'processed_by_codex' || snap.status !== initialStatus) {
      return snap;
    }
  }
}

const VALID_NOTIFICATION_FILTERS = new Set([
  'unread',
  'all',
  'saved',
  'delivered_to_chat',
  'processed_by_codex'
]);

export function getNotifications(
  dbPath,
  {
    conversation_id,
    codex_thread_id,
    status_filter: rawFilter,
    limit: rawLimit,
    mark_delivered: rawMarkDelivered
  } = {},
  options = {}
) {
  const limit = rawLimit == null ? 20 : rawLimit;
  const status_filter = rawFilter == null ? 'unread' : rawFilter;
  const mark_delivered = rawMarkDelivered == null ? true : rawMarkDelivered;

  if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
    throw new BridgeError('limit must be an integer between 1 and 50', 'INVALID_LIMIT');
  }
  if (typeof status_filter !== 'string' || !VALID_NOTIFICATION_FILTERS.has(status_filter)) {
    throw new BridgeError(
      `status_filter must be one of: ${[...VALID_NOTIFICATION_FILTERS].join(', ')}`,
      'INVALID_FILTER'
    );
  }
  if (typeof mark_delivered !== 'boolean') {
    throw new BridgeError('mark_delivered must be a boolean', 'INVALID_ARGS');
  }

  const filterConv = conversation_id !== undefined && conversation_id !== null && conversation_id !== ''
    ? normalizeUuid(conversation_id, 'conversation_id')
    : null;
  const filterCodexRef = validateOptionalCodexThreadRef(codex_thread_id, 'codex_thread_id');
  const codexSqliteDir = filterCodexRef ? resolveCodexSqliteDir(options) : null;
  const filterCodexMeta = filterCodexRef
    ? lookupCodexThreadMetadata(filterCodexRef, { codexSqliteDir })
    : { found: false };
  const resolvedFilterCodexId = filterCodexRef
    ? (filterCodexMeta.found ? filterCodexMeta.id : filterCodexRef)
    : null;
  const now = nowSec(options);

  return withDb(dbPath, db => {
    // M4: Never mutate other 1-to-1 sessions' saved rows on an unscoped get_notifications({}) call.
    // When mark_delivered is true and neither conversation_id nor codex_thread_id was passed,
    // scope to the global default settings.conversation_id (if set), or skip mark_delivered mutation.
    const isUnscoped = !filterConv && !filterCodexRef;
    const rawDefaultConv = isUnscoped && mark_delivered ? readSetting(db, 'conversation_id') : null;
    const defaultConv = rawDefaultConv ? rawDefaultConv.trim().toLowerCase() : null;
    const effectiveFilterConv = filterConv || (isUnscoped && mark_delivered && defaultConv ? defaultConv : null);
    const effectiveMarkDelivered = mark_delivered && (!isUnscoped || Boolean(defaultConv));

    const pendingToSync = effectiveFilterConv
      ? db.prepare(`SELECT * FROM notifications WHERE conversation_id = ? AND status != 'processed_by_codex' ORDER BY rowid DESC LIMIT 50`).all(effectiveFilterConv)
      : db.prepare(`SELECT * FROM notifications WHERE status != 'processed_by_codex' ORDER BY rowid DESC LIMIT 50`).all();
    const inspections = collectPendingNotificationInspections(pendingToSync, options, now);

    const { rows, authRows, convIds } = inImmediateTx(db, () => {
      applyNotificationInspectionsOnDb(db, inspections, now);

      const clauses = [];
      const params = [];
      if (effectiveFilterConv) {
        clauses.push('conversation_id = ?');
        params.push(effectiveFilterConv);
      }
      if (filterCodexRef) {
        clauses.push('(lower(codex_thread_id) = lower(?) OR lower(codex_thread_id) = lower(?))');
        params.push(resolvedFilterCodexId, filterCodexRef);
      }
      if (status_filter === 'unread') {
        clauses.push(`status IN ('saved', 'delivered_to_chat')`);
      } else if (status_filter !== 'all') {
        clauses.push('status = ?');
        params.push(status_filter);
      }
      const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
      let fetchedRows = db.prepare(`
        SELECT * FROM notifications
        ${whereSql}
        ORDER BY rowid ASC
        LIMIT ?
      `).all(...params, limit);

      if (effectiveMarkDelivered && fetchedRows.length > 0) {
        const savedIds = fetchedRows.filter(r => r.status === 'saved').map(r => r.id);
        if (savedIds.length > 0) {
          const updateStmt = db.prepare(`
            UPDATE notifications
            SET status = 'delivered_to_chat',
                transport_status = CASE
                  WHEN transport_status IN ('mailbox_saved', 'queue_dropped', 'queued_in_codex') THEN 'mcp_delivered'
                  ELSE transport_status
                END,
                codex_queue_popped_at = NULL,
                delivered_at = COALESCE(delivered_at, ?),
                host_capability_note = ?,
                updated = ?
            WHERE id = ? AND status = 'saved'
          `);
          for (const sid of savedIds) {
            updateStmt.run(
              now,
              'Codex 已通过 get_notifications 拉取该独立消息进入当前会话上下文（已送达聊天）。',
              now,
              sid
            );
          }
          const placeholders = fetchedRows.map(() => '?').join(', ');
          fetchedRows = db.prepare(`
            SELECT * FROM notifications WHERE id IN (${placeholders}) ORDER BY rowid ASC
          `).all(...fetchedRows.map(r => r.id));
        }
      }

      const uniqueConvIds = [...new Set(fetchedRows.map(r => String(r.conversation_id || '').trim().toLowerCase()).filter(Boolean))];
      const fetchedAuthRows = uniqueConvIds.length > 0
        ? db.prepare(`
            SELECT conversation_id, label, workspace, codex_thread_id, codex_thread_title
            FROM authorized_conversations
            WHERE conversation_id IN (${uniqueConvIds.map(() => '?').join(', ')})
          `).all(...uniqueConvIds)
        : [];
      return { rows: fetchedRows, authRows: fetchedAuthRows, convIds: uniqueConvIds };
    });

    const metaMap = resolveConversationMetadata(convIds, { ...options, dbPath });
    const authByConv = new Map(authRows.map(r => [String(r.conversation_id).toLowerCase(), r]));
    const notifAttMap = loadAttachmentsBySourceIdsOnDb(
      db,
      dbPath,
      rows.map(r => r.id),
      ['notification_message', 'notification_attachment']
    );

    const formatted = rows.map(r => {
      const convId = String(r.conversation_id || '').trim().toLowerCase();
      const auth = authByConv.get(convId) || null;
      const meta = metaMap.get(convId) || { title: null, workspace_name: null, workspace_path: null };
      const fallbackWs = (!meta.workspace_path && auth?.workspace)
        ? parseWorkspaceUris(auth.workspace)
        : { workspace_name: null, workspace_path: null };
      const sInfo = {
        displayTitle: pickDisplayTitle({ title: meta.title, label: auth?.label ?? null }),
        label: auth?.label ?? null,
        wsName: meta.workspace_name || fallbackWs.workspace_name || null,
        wsPath: meta.workspace_path || fallbackWs.workspace_path || null
      };
      return formatNotificationRow(r, sInfo, auth, true, notifAttMap.get(r.id) || []);
    });

    return {
      count: formatted.length,
      notifications: formatted
    };
  });
}

export function ackNotification(
  dbPath,
  { message_id, notification_id, note } = {},
  options = {}
) {
  const cleanId = resolveNotificationIdInput({ message_id, notification_id });
  const cleanNote = validateOptionalText(note, MAX_REASON, 'note');
  const now = nowSec(options);

  withDb(dbPath, db => inImmediateTx(db, () => {
    const row = db.prepare('SELECT id, status, ack_note FROM notifications WHERE id = ?').get(cleanId);
    if (!row) {
      throw new BridgeError(`Unknown notification message_id: ${cleanId}`, 'UNKNOWN_NOTIFICATION');
    }
    db.prepare(`
      UPDATE notifications
      SET status = 'processed_by_codex',
          transport_status = CASE
            WHEN transport_status = 'chat_turn_completed' THEN 'chat_turn_completed'
            ELSE 'mcp_acknowledged'
          END,
          ack_note = COALESCE(?, ack_note),
          delivered_at = COALESCE(delivered_at, ?),
          processed_at = COALESCE(processed_at, ?),
          host_capability_note = ?,
          updated = ?
      WHERE id = ?
    `).run(
      cleanNote,
      now,
      now,
      'Codex 已确认处理完该独立消息（Codex 已处理）。',
      now,
      cleanId
    );
  }));

  return readNotificationSnapshot(dbPath, cleanId, options);
}

function sliceUtf8BufferSafe(buf, maxBytes) {
  if (buf.byteLength <= maxBytes) return buf;
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end--;
  }
  return buf.subarray(0, end);
}

export function readAttachment(
  dbPath,
  {
    attachment_id,
    start_line: rawStartLine,
    max_lines: rawMaxLines,
    char_offset: rawCharOffset,
    max_chars: rawMaxChars,
    verify_sha256: rawVerifySha
  } = {}
) {
  if (typeof attachment_id !== 'string' || !isValidAttachmentId(attachment_id)) {
    throw new BridgeError('attachment_id must be a valid managed attachment ID', 'INVALID_ATTACHMENT_ID');
  }
  const cleanId = attachment_id.trim();
  const startLine = rawStartLine == null ? 1 : rawStartLine;
  const maxLines = rawMaxLines == null ? DEFAULT_READ_ATTACHMENT_LINES : rawMaxLines;
  const charOffset = rawCharOffset == null ? 0 : rawCharOffset;
  const maxChars = rawMaxChars == null ? DEFAULT_READ_ATTACHMENT_CHARS : rawMaxChars;
  const verifySha = rawVerifySha == null ? true : rawVerifySha;

  if (!Number.isInteger(startLine) || startLine < 1) {
    throw new BridgeError('start_line must be an integer >= 1', 'INVALID_ARGS');
  }
  if (!Number.isInteger(maxLines) || maxLines < 1 || maxLines > MAX_READ_ATTACHMENT_LINES) {
    throw new BridgeError(
      `max_lines must be an integer between 1 and ${MAX_READ_ATTACHMENT_LINES}`,
      'INVALID_ARGS'
    );
  }
  if (!Number.isInteger(charOffset) || charOffset < 0) {
    throw new BridgeError('char_offset must be an integer >= 0', 'INVALID_ARGS');
  }
  if (!Number.isInteger(maxChars) || maxChars < MIN_READ_ATTACHMENT_CHARS || maxChars > MAX_READ_ATTACHMENT_CHARS) {
    throw new BridgeError(
      `max_chars must be an integer between ${MIN_READ_ATTACHMENT_CHARS} and ${MAX_READ_ATTACHMENT_CHARS}`,
      'INVALID_ARGS'
    );
  }
  if (typeof verifySha !== 'boolean') {
    throw new BridgeError('verify_sha256 must be a boolean', 'INVALID_ARGS');
  }

  const row = withDb(dbPath, db => db.prepare('SELECT * FROM attachments WHERE id = ?').get(cleanId));
  if (!row) {
    throw new BridgeError(`Unknown attachment_id: ${cleanId}`, 'UNKNOWN_ATTACHMENT');
  }

  const { bytes, fullPath, sha256Verified } = readVerifiedAttachmentBuffer(dbPath, row, {
    verifySha256: verifySha,
    ErrorClass: BridgeError
  });
  const text = bytes.toString('utf8');
  const lines = text.length === 0 ? [] : text.split(/\r\n|\r|\n/);
  const totalLines = lines.length;

  let content = '';
  let returnedLines = 0;
  let endLine = startLine - 1;
  let effectiveOffset = charOffset;
  let lineTruncated = false;
  let nextCharOffset = null;
  let hasMore = false;
  let nextStartLine = null;

  if (startLine <= totalLines) {
    const firstRawLine = lines[startLine - 1];
    if (
      effectiveOffset > 0
      && effectiveOffset < firstRawLine.length
      && firstRawLine.charCodeAt(effectiveOffset) >= 0xdc00
      && firstRawLine.charCodeAt(effectiveOffset) <= 0xdfff
      && firstRawLine.charCodeAt(effectiveOffset - 1) >= 0xd800
      && firstRawLine.charCodeAt(effectiveOffset - 1) <= 0xdbff
    ) {
      effectiveOffset++;
    }

    if (effectiveOffset > 0 && effectiveOffset >= firstRawLine.length) {
      hasMore = startLine < totalLines;
      nextStartLine = hasMore ? (startLine + 1) : null;
    } else {
      const firstCandidate = effectiveOffset > 0 ? firstRawLine.slice(effectiveOffset) : firstRawLine;
      if (firstCandidate.length > maxChars) {
        content = sliceHeadWithoutSplittingSurrogate(firstCandidate, maxChars);
        returnedLines = 1;
        endLine = startLine;
        lineTruncated = true;
        nextCharOffset = effectiveOffset + content.length;
        hasMore = true;
        nextStartLine = startLine;
      } else {
        const included = [firstCandidate];
        let usedChars = firstCandidate.length;
        const limitIdx = Math.min(totalLines, startLine - 1 + maxLines);
        for (let idx = startLine; idx < limitIdx; idx++) {
          const cand = lines[idx];
          const nextChars = usedChars + 1 + cand.length;
          if (nextChars > maxChars) {
            break;
          }
          included.push(cand);
          usedChars = nextChars;
        }
        content = included.join('\n');
        returnedLines = included.length;
        endLine = startLine + included.length - 1;
        lineTruncated = false;
        nextCharOffset = null;
        hasMore = (startLine - 1 + included.length) < totalLines;
        nextStartLine = hasMore ? (startLine + included.length) : null;
      }
    }
  }

  return {
    attachment_id: row.id,
    id: row.id,
    title: row.title ?? null,
    ext: row.ext || 'txt',
    source_kind: row.source_kind,
    source_id: row.source_id,
    conversation_id: row.conversation_id ?? null,
    sha256: row.sha256,
    sha256_verified: sha256Verified,
    byte_size: bytes.byteLength,
    char_count: text.length,
    total_lines: totalLines,
    line_count: totalLines,
    start_line: startLine,
    end_line: endLine,
    returned_lines: returnedLines,
    char_offset: effectiveOffset,
    max_chars: maxChars,
    returned_chars: content.length,
    line_truncated: lineTruncated,
    next_char_offset: nextCharOffset,
    has_more: hasMore,
    next_start_line: nextStartLine,
    file_path: fullPath,
    content
  };
}

export function getAttachmentContent(
  dbPath,
  { id, attachment_id, max_bytes: rawMaxBytes } = {}
) {
  const rawId = id !== undefined && id !== null && String(id).trim() !== '' ? id : attachment_id;
  if (typeof rawId !== 'string' || !isValidAttachmentId(rawId)) {
    throw new BridgeError('id must be a valid managed attachment ID', 'INVALID_ATTACHMENT_ID');
  }
  const cleanId = rawId.trim();
  let maxBytes = DEFAULT_API_ATTACHMENT_MAX_BYTES;
  if (rawMaxBytes !== undefined && rawMaxBytes !== null && rawMaxBytes !== '') {
    const num = Number(rawMaxBytes);
    if (!Number.isInteger(num) || num < 256 || num > MAX_API_ATTACHMENT_MAX_BYTES) {
      throw new BridgeError(
        `max_bytes must be an integer between 256 and ${MAX_API_ATTACHMENT_MAX_BYTES}`,
        'INVALID_ARGS'
      );
    }
    maxBytes = num;
  }

  const row = withDb(dbPath, db => db.prepare('SELECT * FROM attachments WHERE id = ?').get(cleanId));
  if (!row) {
    throw new BridgeError(`Unknown attachment ID: ${cleanId}`, 'UNKNOWN_ATTACHMENT');
  }

  const { bytes, fullPath } = readVerifiedAttachmentBuffer(dbPath, row, {
    verifySha256: true,
    ErrorClass: BridgeError
  });
  const sliced = sliceUtf8BufferSafe(bytes, maxBytes);
  const content = sliced.toString('utf8');

  return {
    id: row.id,
    attachment_id: row.id,
    title: row.title ?? null,
    ext: row.ext || 'txt',
    source_kind: row.source_kind,
    source_id: row.source_id,
    conversation_id: row.conversation_id ?? null,
    field_name: row.field_name ?? null,
    sha256: row.sha256,
    sha256_verified: true,
    byte_size: bytes.byteLength,
    returned_bytes: sliced.byteLength,
    truncated: bytes.byteLength > sliced.byteLength,
    char_count: Number(row.char_count || content.length),
    line_count: Number(row.line_count || 0),
    file_path: fullPath,
    content
  };
}

function formatAskRow(row, sessionInfo = {}, attachments = [], includeFullBody = true) {
  return {
    ok: row.status === 'done',
    ask_id: row.id,
    id: row.id,
    direction: 'agy_to_codex',
    conversation_id: row.conversation_id ?? null,
    conversation_title: sessionInfo.displayTitle ?? null,
    conversation_label: cleanPublicLabel(sessionInfo.label ?? null),
    conversation_workspace: sessionInfo.wsName ?? null,
    conversation_workspace_path: sessionInfo.wsPath ?? null,
    title: row.title ?? null,
    status: row.status,
    sandbox: row.sandbox,
    session_mode: row.session_mode,
    codex_session_id: row.codex_session_id ?? null,
    model: row.model ?? null,
    cwd: row.cwd ?? null,
    duration_ms: row.duration_ms != null ? Number(row.duration_ms) : null,
    prompt_preview: truncatePreview(row.prompt),
    ...(includeFullBody ? { prompt: row.prompt } : {}),
    response_preview: row.response ? truncatePreview(row.response) : null,
    has_response: Boolean(row.response),
    ...(includeFullBody ? { response: row.response ?? null } : {}),
    error: row.error ?? null,
    attachments,
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

export function getAskDetail(dbPath, askId, options = {}) {
  const cleanId = validateText(askId, 128, 'ask_id').trim();
  const now = nowSec(options);
  return withDb(dbPath, db => {
    expireStaleJobs(db, now, options);
    const row = db.prepare('SELECT * FROM codex_asks WHERE id = ?').get(cleanId);
    if (!row) {
      throw new BridgeError(`Unknown ask_id: ${cleanId}`, 'UNKNOWN_ASK');
    }
    const convId = row.conversation_id ? String(row.conversation_id).trim().toLowerCase() : '';
    const authRow = convId
      ? db.prepare('SELECT label, workspace FROM authorized_conversations WHERE conversation_id = ?').get(convId)
      : null;
    const metaMap = convId ? resolveConversationMetadata([convId], { ...options, dbPath }) : new Map();
    const meta = (convId && metaMap.get(convId)) || { title: null, workspace_name: null, workspace_path: null };
    const fallbackWs = (!meta.workspace_path && authRow?.workspace)
      ? parseWorkspaceUris(authRow.workspace)
      : { workspace_name: null, workspace_path: null };
    const sInfo = {
      displayTitle: convId ? pickDisplayTitle({ title: meta.title, label: authRow?.label ?? null }) : null,
      label: authRow?.label ?? null,
      wsName: meta.workspace_name || fallbackWs.workspace_name || null,
      wsPath: meta.workspace_path || fallbackWs.workspace_path || null
    };
    const attMap = loadAttachmentsBySourceIdsOnDb(
      db,
      dbPath,
      [row.id],
      ['codex_ask_prompt', 'codex_ask_response', 'codex_ask_attachment']
    );
    return formatAskRow(row, sInfo, attMap.get(row.id) || [], true);
  });
}

export function clearCodexAsks(
  dbPath,
  { conversation_id, only_done = false } = {},
  options = {}
) {
  if (typeof only_done !== 'boolean') {
    throw new BridgeError('only_done must be a boolean', 'INVALID_ARGS');
  }
  const filterConv = conversation_id !== undefined && conversation_id !== null && conversation_id !== ''
    ? normalizeUuid(conversation_id, 'conversation_id')
    : null;
  const now = nowSec(options);
  let cleanupPlan = null;
  const out = withDb(dbPath, db => inImmediateTx(db, () => {
    expireStaleJobs(db, now, options);
    const statusSql = only_done ? `('done')` : `('done', 'failed', 'timed_out')`;
    const res = filterConv
      ? db.prepare(`DELETE FROM codex_asks WHERE conversation_id = ? AND status IN ${statusSql}`).run(filterConv)
      : db.prepare(`DELETE FROM codex_asks WHERE status IN ${statusSql}`).run();
    cleanupPlan = collectAndDeleteOrphanedAttachmentsInTx(db);
    return {
      deleted_count: Number(res.changes || 0),
      conversation_id: filterConv
    };
  }));
  const deletedFiles = finalizeOrphanedDiskCleanup(dbPath, cleanupPlan);
  return {
    ...out,
    deleted_attachments_count: cleanupPlan?.deletedAttachmentRows || 0,
    deleted_attachment_files: deletedFiles
  };
}

export async function askCodex(
  dbPath,
  {
    prompt,
    title,
    conversation_id,
    session_mode,
    sandbox,
    cwd,
    codex_session_id,
    model,
    timeout_seconds
  } = {},
  options = {}
) {
  const effectiveEnv = options?.env || process.env;
  if (String(effectiveEnv?.AGY_BRIDGE_NO_RECURSE || '').trim() === '1') {
    throw new BridgeError(
      'Recursive ask_codex inside ask_codex is blocked to prevent infinite agent loops',
      'RECURSION_BLOCKED'
    );
  }

  const cleanPrompt = validateText(prompt, MAX_PROMPT, 'prompt');
  const cleanTitle = validateOptionalText(title, MAX_TITLE, 'title');
  const cleanMode = session_mode === undefined || session_mode === null || session_mode === ''
    ? 'ephemeral'
    : (typeof session_mode === 'string' ? session_mode.trim() : '');
  if (!VALID_CODEX_SESSION_MODES.has(cleanMode)) {
    throw new BridgeError(
      'session_mode must be one of: ephemeral, fork, new, resume',
      'INVALID_SESSION_MODE'
    );
  }

  const cleanSandbox = sandbox === undefined || sandbox === null || sandbox === ''
    ? 'read-only'
    : (typeof sandbox === 'string' ? sandbox.trim() : '');
  if (!VALID_CODEX_SANDBOX_MODES.has(cleanSandbox)) {
    throw new BridgeError(
      'sandbox must be "read-only" or "workspace-write" (danger-full-access is forbidden)',
      'INVALID_SANDBOX'
    );
  }

  const cleanTimeoutSec = timeout_seconds === undefined || timeout_seconds === null
    ? DEFAULT_ASK_CODEX_TIMEOUT_SEC
    : timeout_seconds;
  if (
    !Number.isInteger(cleanTimeoutSec)
    || cleanTimeoutSec < MIN_ASK_CODEX_TIMEOUT_SEC
    || cleanTimeoutSec > MAX_ASK_CODEX_TIMEOUT_SEC
  ) {
    throw new BridgeError(
      `timeout_seconds must be an integer between ${MIN_ASK_CODEX_TIMEOUT_SEC} and ${MAX_ASK_CODEX_TIMEOUT_SEC}`,
      'INVALID_TIMEOUT'
    );
  }

  let cleanModel = null;
  if (model !== undefined && model !== null && model !== '') {
    if (typeof model !== 'string' || model.includes('\0')) {
      throw new BridgeError(
        'model must match /^[A-Za-z0-9][A-Za-z0-9._:@/+=-]{0,127}$/',
        'INVALID_MODEL'
      );
    }
    const trimmedModel = model.trim();
    if (trimmedModel) {
      if (!VALID_CODEX_MODEL_RE.test(trimmedModel)) {
        throw new BridgeError(
          'model must match /^[A-Za-z0-9][A-Za-z0-9._:@/+=-]{0,127}$/',
          'INVALID_MODEL'
        );
      }
      cleanModel = trimmedModel;
    }
  }

  const explicitSessionRef = validateOptionalCodexThreadRef(codex_session_id, 'codex_session_id');
  if (explicitSessionRef && !VALID_CODEX_SESSION_ID_RE.test(explicitSessionRef)) {
    throw new BridgeError(
      'codex_session_id must match /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/',
      'INVALID_CODEX_THREAD'
    );
  }

  const explicitConv = conversation_id !== undefined && conversation_id !== null && conversation_id !== ''
    ? normalizeUuid(conversation_id, 'conversation_id')
    : null;

  const { targetConv, authRow } = withDb(dbPath, db => {
    const rawDef = readSetting(db, 'conversation_id');
    const defConv = rawDef ? rawDef.trim().toLowerCase() : null;
    const chosenConv = explicitConv || defConv || null;
    const auth = chosenConv
      ? db.prepare(`
          SELECT conversation_id, label, workspace, codex_thread_id, codex_cwd
          FROM authorized_conversations WHERE conversation_id = ?
        `).get(chosenConv)
      : null;
    return { targetConv: chosenConv, authRow: auth };
  });

  const convMetaMap = targetConv ? resolveConversationMetadata([targetConv], { ...options, dbPath }) : new Map();
  const convMeta = (targetConv && convMetaMap.get(targetConv)) || { workspace_path: null };
  const fallbackWs = (!convMeta.workspace_path && authRow?.workspace)
    ? parseWorkspaceUris(authRow.workspace)
    : { workspace_path: null };

  let resolvedCwd = null;
  if (cwd !== undefined && cwd !== null && String(cwd).trim() !== '') {
    if (typeof cwd !== 'string') {
      throw new BridgeError('cwd must be a valid directory path string', 'INVALID_CWD');
    }
    resolvedCwd = validateExistingDirectory(cwd);
    if (!resolvedCwd) {
      throw new BridgeError(`cwd does not exist or is not a directory on disk: ${cwd}`, 'INVALID_CWD');
    }
  } else {
    for (const candidateDir of [convMeta.workspace_path, fallbackWs.workspace_path, authRow?.codex_cwd, process.cwd()]) {
      if (candidateDir) {
        const valid = validateExistingDirectory(candidateDir);
        if (valid) {
          resolvedCwd = valid;
          break;
        }
      }
    }
    if (!resolvedCwd) {
      resolvedCwd = process.cwd();
    }
  }

  let targetSessionId = null;
  const codexSqliteDir = resolveCodexSqliteDir(options);
  if (cleanMode === 'fork' || cleanMode === 'resume') {
    const rawSession = explicitSessionRef || (authRow?.codex_thread_id ? String(authRow.codex_thread_id).trim() : null);
    if (!rawSession) {
      throw new BridgeError(
        `session_mode "${cleanMode}" requires codex_session_id or a conversation paired with a codex_thread_id`,
        'MISSING_CODEX_SESSION'
      );
    }
    const threadMeta = lookupCodexThreadMetadata(rawSession, { codexSqliteDir });
    targetSessionId = threadMeta.found ? threadMeta.id : rawSession;
    if (!VALID_CODEX_SESSION_ID_RE.test(targetSessionId)) {
      throw new BridgeError(
        'codex_session_id must match /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/',
        'INVALID_CODEX_THREAD'
      );
    }
  }

  const askId = randomUUID();
  const startNow = nowSec(options);
  const effectiveRunnerPid = Number.isInteger(options?.runnerPid) && options.runnerPid > 0
    ? options.runnerPid
    : process.pid;
  const promptRelPaths = [];
  try {
    withDb(dbPath, db => inImmediateTx(db, () => {
      let storedPrompt = cleanPrompt;
      if (cleanPrompt.length > INLINE_PROMPT_LIMIT) {
        const offloadedPrompt = writeManagedAttachmentFile({
          dbPath,
          content: cleanPrompt,
          title: cleanTitle ? `${cleanTitle} (Ask Prompt)` : 'Ask Codex Prompt',
          nowSec: startNow
        });
        promptRelPaths.push(offloadedPrompt.rel_path);
        storedPrompt = buildOffloadedInlineEnvelope(cleanPrompt, offloadedPrompt);
        insertAttachmentRecordOnDb(db, offloadedPrompt, {
          sourceKind: 'codex_ask_prompt',
          sourceId: askId,
          conversationId: targetConv,
          fieldName: 'prompt',
          now: startNow
        });
      }
      db.prepare(`
        INSERT INTO codex_asks (
          id, conversation_id, title, prompt, response, error, status,
          sandbox, session_mode, codex_session_id, model, cwd, timeout_sec, runner_pid, duration_ms,
          created_at, updated_at
        )
        VALUES (?, ?, ?, ?, NULL, NULL, 'running', ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
      `).run(
        askId,
        targetConv,
        cleanTitle,
        storedPrompt,
        cleanSandbox,
        cleanMode,
        targetSessionId,
        cleanModel,
        resolvedCwd,
        cleanTimeoutSec,
        effectiveRunnerPid,
        startNow,
        startNow
      );
    }));
  } catch (err) {
    if (promptRelPaths.length > 0) {
      removeManagedAttachmentFiles(dbPath, promptRelPaths);
    }
    throw err;
  }

  const execRunner = typeof options?.execCodexFn === 'function'
    ? options.execCodexFn
    : runCodexExecProcess;

  const execStartedPerf = performance.now();
  let outcome;
  try {
    outcome = await execRunner({
      prompt: cleanPrompt,
      sessionMode: cleanMode,
      sandbox: cleanSandbox,
      cwd: resolvedCwd,
      codexSessionId: targetSessionId,
      model: cleanModel,
      timeoutMs: cleanTimeoutSec * 1000,
      codexCli: options?.codexCli,
      codexHome: options?.codexHome,
      codexSqliteHome: options?.codexSqliteHome,
      env: effectiveEnv,
      platform: options?.platform,
      home: options?.home,
      signal: options?.signal
    });
  } catch (execErr) {
    const errNow = nowSec(options);
    const elapsedMs = Math.max(0, Math.round(performance.now() - execStartedPerf));
    const errMsg = execErr?.message || String(execErr);
    try {
      withDb(dbPath, db => inImmediateTx(db, () => {
        db.prepare(`
          UPDATE codex_asks
          SET status = 'failed',
              error = ?,
              runner_pid = NULL,
              duration_ms = ?,
              updated_at = ?
          WHERE id = ?
        `).run(errMsg, elapsedMs, errNow, askId);
      }));
    } catch {}
    throw execErr;
  }

  const finishNow = nowSec(options);
  const responseRelPaths = [];
  try {
    withDb(dbPath, db => inImmediateTx(db, () => {
      let storedResponse = typeof outcome?.response === 'string' && outcome.response.length > 0
        ? outcome.response
        : null;
      if (storedResponse && storedResponse.length > INLINE_RESULT_LIMIT) {
        const offloadedResp = writeManagedAttachmentFile({
          dbPath,
          content: storedResponse,
          title: cleanTitle ? `${cleanTitle} (Codex Response)` : 'Codex Response',
          nowSec: finishNow
        });
        responseRelPaths.push(offloadedResp.rel_path);
        storedResponse = buildOffloadedInlineEnvelope(storedResponse, offloadedResp);
        insertAttachmentRecordOnDb(db, offloadedResp, {
          sourceKind: 'codex_ask_response',
          sourceId: askId,
          conversationId: targetConv,
          fieldName: 'response',
          now: finishNow
        });
      }

      const finalStatus = ['done', 'failed', 'timed_out'].includes(outcome?.status)
        ? outcome.status
        : (outcome?.ok ? 'done' : 'failed');
      const finalSessionId = outcome?.codexSessionId || targetSessionId || null;

      db.prepare(`
        UPDATE codex_asks
        SET status = ?,
            response = ?,
            error = ?,
            codex_session_id = ?,
            runner_pid = NULL,
            duration_ms = ?,
            updated_at = ?
        WHERE id = ?
      `).run(
        finalStatus,
        storedResponse,
        outcome?.error ?? null,
        finalSessionId,
        Number.isFinite(outcome?.durationMs) ? Math.max(0, Math.round(outcome.durationMs)) : 0,
        finishNow,
        askId
      );
    }));
  } catch (err) {
    if (responseRelPaths.length > 0) {
      removeManagedAttachmentFiles(dbPath, responseRelPaths);
    }
    throw err;
  }

  return getAskDetail(dbPath, askId, options);
}

const VALID_STATUS_FILTERS = new Set(['all', 'active', 'queued', 'done', 'cancelled', 'failed']);

function truncatePreview(text, maxChars = 160) {
  if (typeof text !== 'string' || !text) return '';
  const compact = text.replace(/\s+/g, ' ').trim();
  return compact.length <= maxChars
    ? compact
    : `${sliceHeadWithoutSplittingSurrogate(compact, maxChars)}…`;
}

export function getStatus(
  dbPath,
  { limit: rawLimit, status_filter: rawFilter, conversation_id } = {},
  options = {}
) {
  const limit = rawLimit == null ? 10 : rawLimit;
  const status_filter = rawFilter == null ? 'all' : rawFilter;
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
    throw new BridgeError('limit must be an integer between 1 and 50', 'INVALID_LIMIT');
  }
  if (typeof status_filter !== 'string' || !VALID_STATUS_FILTERS.has(status_filter)) {
    throw new BridgeError(
      `status_filter must be one of: ${[...VALID_STATUS_FILTERS].join(', ')}`,
      'INVALID_FILTER'
    );
  }
  const filterConv = conversation_id !== undefined && conversation_id !== null && conversation_id !== ''
    ? normalizeUuid(conversation_id, 'conversation_id')
    : null;
  const now = nowSec(options);

  return withDb(dbPath, db => {
    const defaultTimeoutSec = resolveResultTimeoutSec(options, db);
    expireStaleJobs(db, now, options);

    const rawBoundConv = readSetting(db, 'conversation_id');
    const boundConv = rawBoundConv ? rawBoundConv.trim().toLowerCase() : null;
    const boundAtRaw = readSetting(db, 'bound_at');
    const boundAt = boundAtRaw ? Number(boundAtRaw) : null;

    let bindCodePending = false;
    let bindCodeExpiresIn = null;
    const bindCode = readSetting(db, 'bind_code');
    if (bindCode) {
      const issuedAt = Number(readSetting(db, 'bind_code_at') || 0);
      if (issuedAt > 0 && now - issuedAt > BIND_CODE_TTL_SEC) {
        bindCodePending = false;
      } else {
        bindCodePending = true;
        bindCodeExpiresIn = issuedAt > 0 ? Math.max(0, Math.round(BIND_CODE_TTL_SEC - (now - issuedAt))) : null;
      }
    }

    const seenRaw = readSetting(db, 'sidecar_seen');
    const seenAgo = seenRaw ? Math.max(0, Number((now - Number(seenRaw)).toFixed(1))) : null;
    const sidecarHealthy = seenAgo !== null && seenAgo <= SIDECAR_HEALTHY_SEC;

    const settingsSnapshot = readBridgeSettingsFromDb(db);
    const authorizedRows = db.prepare(`
      SELECT conversation_id, label, workspace,
             codex_thread_id, codex_thread_title, codex_cwd, codex_delivery_mode, codex_bound_at, client_kind,
             bound_at, last_used_at
      FROM authorized_conversations
      ORDER BY last_used_at DESC
    `).all();

    const pendingNotifSyncRows = filterConv
      ? db.prepare(`SELECT * FROM notifications WHERE conversation_id = ? AND status != 'processed_by_codex' ORDER BY rowid DESC LIMIT 30`).all(filterConv)
      : db.prepare(`SELECT * FROM notifications WHERE status != 'processed_by_codex' ORDER BY rowid DESC LIMIT 30`).all();
    const statusInspections = collectPendingNotificationInspections(pendingNotifSyncRows, options, now);
    if (statusInspections.length > 0) {
      inImmediateTx(db, () => applyNotificationInspectionsOnDb(db, statusInspections, now));
    }

    const notifCountRows = filterConv
      ? db.prepare('SELECT status, COUNT(*) AS cnt FROM notifications WHERE conversation_id = ? GROUP BY status').all(filterConv)
      : db.prepare('SELECT status, COUNT(*) AS cnt FROM notifications GROUP BY status').all();
    const notifCountsMap = new Map(notifCountRows.map(r => [r.status, Number(r.cnt)]));
    const notifSavedCnt = notifCountsMap.get('saved') || 0;
    const notifDeliveredCnt = notifCountsMap.get('delivered_to_chat') || 0;
    const notifProcessedCnt = notifCountsMap.get('processed_by_codex') || 0;
    const notificationCounts = {
      saved: notifSavedCnt,
      delivered_to_chat: notifDeliveredCnt,
      processed_by_codex: notifProcessedCnt,
      total: notifSavedCnt + notifDeliveredCnt + notifProcessedCnt
    };

    const recentNotifRows = filterConv
      ? db.prepare(`
          SELECT * FROM notifications
          WHERE conversation_id = ?
          ORDER BY updated DESC, rowid DESC
          LIMIT ?
        `).all(filterConv, limit)
      : db.prepare(`
          SELECT * FROM notifications
          ORDER BY updated DESC, rowid DESC
          LIMIT ?
        `).all(limit);

    const countRows = filterConv
      ? db.prepare('SELECT status, COUNT(*) AS cnt FROM jobs WHERE conversation_id = ? GROUP BY status').all(filterConv)
      : db.prepare('SELECT status, COUNT(*) AS cnt FROM jobs GROUP BY status').all();

    const countsByStatus = new Map(countRows.map(r => [r.status, Number(r.cnt)]));
    const sendFailedCnt = countsByStatus.get('send_failed') || 0;
    const deliveryUnknownCnt = countsByStatus.get('delivery_unknown') || 0;
    const resultTimeoutCnt = countsByStatus.get('result_timeout') || 0;
    const doneCnt = countsByStatus.get('done') || 0;
    const cancelledCnt = countsByStatus.get('cancelled') || 0;

    const queueCounts = {
      queued: countsByStatus.get('queued') || 0,
      sending: countsByStatus.get('sending') || 0,
      sent: countsByStatus.get('sent') || 0,
      done: doneCnt,
      cancelled: cancelledCnt,
      error_states: sendFailedCnt + deliveryUnknownCnt + resultTimeoutCnt,
      history_cleanable: doneCnt + cancelledCnt + sendFailedCnt
    };

    const activeRows = filterConv
      ? db.prepare(`
          SELECT id AS task_id, conversation_id, title, status, prompt, client_kind,
                 timeout_sec, progress, progress_percent, progress_at, progress_count, created, updated
          FROM jobs
          WHERE conversation_id = ? AND status IN ('sending', 'sent')
          ORDER BY rowid ASC LIMIT 20
        `).all(filterConv)
      : db.prepare(`
          SELECT id AS task_id, conversation_id, title, status, prompt, client_kind,
                 timeout_sec, progress, progress_percent, progress_at, progress_count, created, updated
          FROM jobs
          WHERE status IN ('sending', 'sent')
          ORDER BY CASE WHEN conversation_id = ? THEN 0 ELSE 1 END, rowid ASC LIMIT 20
        `).all(boundConv || '');

    const blockingRows = filterConv
      ? db.prepare(`
          SELECT id AS task_id, conversation_id, title, status, prompt, error, client_kind,
                 timeout_sec, progress, progress_percent, progress_at, progress_count, created, updated
          FROM jobs
          WHERE conversation_id = ? AND status IN ('result_timeout', 'delivery_unknown')
          ORDER BY rowid ASC LIMIT 20
        `).all(filterConv)
      : db.prepare(`
          SELECT id AS task_id, conversation_id, title, status, prompt, error, client_kind,
                 timeout_sec, progress, progress_percent, progress_at, progress_count, created, updated
          FROM jobs
          WHERE status IN ('result_timeout', 'delivery_unknown')
          ORDER BY CASE WHEN conversation_id = ? THEN 0 ELSE 1 END, rowid ASC LIMIT 20
        `).all(boundConv || '');

    const queuedRows = filterConv
      ? db.prepare(`
          SELECT rowid AS _rowid, id AS task_id, conversation_id, title, prompt, timeout_sec, client_kind, created, updated
          FROM jobs
          WHERE conversation_id = ? AND status = 'queued'
          ORDER BY rowid ASC LIMIT 20
        `).all(filterConv)
      : db.prepare(`
          SELECT rowid AS _rowid, id AS task_id, conversation_id, title, prompt, timeout_sec, client_kind, created, updated
          FROM jobs
          WHERE status = 'queued'
          ORDER BY rowid ASC LIMIT 20
        `).all();

    const whereClauses = [];
    const params = [];
    if (filterConv) {
      whereClauses.push('conversation_id = ?');
      params.push(filterConv);
    }
    if (status_filter === 'active') {
      whereClauses.push(`status IN ('queued', 'sending', 'sent')`);
    } else if (status_filter === 'queued') {
      whereClauses.push(`status = 'queued'`);
    } else if (status_filter === 'done') {
      whereClauses.push(`status = 'done'`);
    } else if (status_filter === 'cancelled') {
      whereClauses.push(`status = 'cancelled'`);
    } else if (status_filter === 'failed') {
      whereClauses.push(`status IN ('send_failed', 'delivery_unknown', 'result_timeout')`);
    }
    const whereSql = whereClauses.length ? `WHERE ${whereClauses.join(' AND ')}` : '';
    const recentRows = db.prepare(`
      SELECT rowid AS _rowid, id AS task_id, conversation_id, title, status, prompt, result, error, client_kind,
             timeout_sec, progress, progress_percent, progress_at, progress_count, created, updated
      FROM jobs
      ${whereSql}
      ORDER BY updated DESC, rowid DESC
      LIMIT ?
    `).all(...params, limit);

    const askCountRows = filterConv
      ? db.prepare('SELECT status, COUNT(*) AS cnt FROM codex_asks WHERE conversation_id = ? GROUP BY status').all(filterConv)
      : db.prepare('SELECT status, COUNT(*) AS cnt FROM codex_asks GROUP BY status').all();
    const askCountMap = new Map(askCountRows.map(r => [r.status, Number(r.cnt)]));
    const askRunningCnt = askCountMap.get('running') || 0;
    const askDoneCnt = askCountMap.get('done') || 0;
    const askFailedCnt = askCountMap.get('failed') || 0;
    const askTimedOutCnt = askCountMap.get('timed_out') || 0;
    const askCounts = {
      running: askRunningCnt,
      done: askDoneCnt,
      failed: askFailedCnt,
      timed_out: askTimedOutCnt,
      total: askRunningCnt + askDoneCnt + askFailedCnt + askTimedOutCnt,
      history_cleanable: askDoneCnt + askFailedCnt + askTimedOutCnt
    };

    const recentAskRows = filterConv
      ? db.prepare(`
          SELECT * FROM codex_asks
          WHERE conversation_id = ?
          ORDER BY updated_at DESC, rowid DESC
          LIMIT ?
        `).all(filterConv, limit)
      : db.prepare(`
          SELECT * FROM codex_asks
          ORDER BY updated_at DESC, rowid DESC
          LIMIT ?
        `).all(limit);

    const allSourceIds = [
      ...activeRows.map(r => r.task_id),
      ...blockingRows.map(r => r.task_id),
      ...queuedRows.map(r => r.task_id),
      ...recentRows.map(r => r.task_id),
      ...recentNotifRows.map(r => r.id),
      ...recentAskRows.map(r => r.id)
    ];
    const allAttMap = loadAttachmentsBySourceIdsOnDb(db, dbPath, allSourceIds);

    const idsToResolve = [
      boundConv,
      ...authorizedRows.map(r => r.conversation_id),
      ...activeRows.map(r => r.conversation_id),
      ...blockingRows.map(r => r.conversation_id),
      ...queuedRows.map(r => r.conversation_id),
      ...recentRows.map(r => r.conversation_id),
      ...recentNotifRows.map(r => r.conversation_id),
      ...recentAskRows.map(r => r.conversation_id)
    ].filter(Boolean);
    const metaMap = resolveConversationMetadata(idsToResolve, { ...options, dbPath });
    const authByConv = new Map(
      authorizedRows.map(r => [String(r.conversation_id || '').trim().toLowerCase(), r])
    );

    const resolveSessionInfo = convId => {
      const clean = typeof convId === 'string' ? convId.trim().toLowerCase() : '';
      if (!clean) {
        return { displayTitle: null, nativeTitle: null, label: null, wsName: null, wsPath: null };
      }
      const meta = metaMap.get(clean) || { title: null, workspace_name: null, workspace_path: null };
      const auth = authByConv.get(clean);
      const label = auth?.label ?? null;
      const fallbackWs = (!meta.workspace_path && auth?.workspace)
        ? parseWorkspaceUris(auth.workspace)
        : { workspace_name: null, workspace_path: null };
      return {
        nativeTitle: meta.title ?? null,
        displayTitle: pickDisplayTitle({ title: meta.title ?? null, label }),
        label,
        wsName: meta.workspace_name || fallbackWs.workspace_name || null,
        wsPath: meta.workspace_path || fallbackWs.workspace_path || null
      };
    };

    const blockerByConv = new Map();
    const getBlockerIdForConv = convId => {
      if (!blockerByConv.has(convId)) {
        const b = findConversationQueueBlocker(db, convId);
        blockerByConv.set(convId, b?.id || null);
      }
      return blockerByConv.get(convId);
    };

    const activeTasks = activeRows.map(r => {
      const convId = String(r.conversation_id || '').trim().toLowerCase();
      const sInfo = resolveSessionInfo(convId);
      return {
        task_id: r.task_id,
        conversation_id: convId,
        client_kind: r.client_kind || 'codex',
        conversation_title: sInfo.displayTitle,
        conversation_label: cleanPublicLabel(sInfo.label),
        conversation_workspace: sInfo.wsName,
        conversation_workspace_path: sInfo.wsPath,
        title: r.title ?? null,
        status: r.status,
        timeout_seconds: Number(r.timeout_sec) || defaultTimeoutSec,
        prompt_preview: truncatePreview(r.prompt),
        progress: r.progress ?? null,
        progress_percent: r.progress_percent ?? null,
        progress_updated_at: r.progress_at ?? null,
        progress_count: Number(r.progress_count || 0),
        attachments: allAttMap.get(r.task_id) || [],
        created_at: r.created ?? r.updated,
        updated_at: r.updated,
        age_seconds: Math.max(0, Number((now - r.updated).toFixed(1))),
        cancellable: true
      };
    });

    const blockingTasks = blockingRows.map(r => {
      const convId = String(r.conversation_id || '').trim().toLowerCase();
      const sInfo = resolveSessionInfo(convId);
      return {
        task_id: r.task_id,
        conversation_id: convId,
        client_kind: r.client_kind || 'codex',
        conversation_title: sInfo.displayTitle,
        conversation_label: cleanPublicLabel(sInfo.label),
        conversation_workspace: sInfo.wsName,
        conversation_workspace_path: sInfo.wsPath,
        title: r.title ?? null,
        status: r.status,
        timeout_seconds: Number(r.timeout_sec) || defaultTimeoutSec,
        prompt_preview: truncatePreview(r.prompt),
        progress: r.progress ?? null,
        progress_percent: r.progress_percent ?? null,
        progress_updated_at: r.progress_at ?? null,
        progress_count: Number(r.progress_count || 0),
        error: r.error ?? null,
        attachments: allAttMap.get(r.task_id) || [],
        created_at: r.created ?? r.updated,
        updated_at: r.updated,
        cancellable: true
      };
    });

    const boundInfo = resolveSessionInfo(boundConv);
    const boundAuthRow = boundConv ? (authByConv.get(boundConv) || null) : null;
    const codexSqliteDir = resolveCodexSqliteDir(options);
    const perSessionJobRows = db.prepare(`
      SELECT lower(conversation_id) AS conv_id, status, COUNT(*) AS cnt
      FROM jobs
      WHERE status IN ('queued', 'sending', 'sent')
      GROUP BY lower(conversation_id), status
    `).all();
    const perSessionCounts = new Map();
    for (const jr of perSessionJobRows) {
      if (!jr?.conv_id) continue;
      const entry = perSessionCounts.get(jr.conv_id) || { active: 0, queued: 0 };
      if (jr.status === 'queued') entry.queued += Number(jr.cnt || 0);
      else entry.active += Number(jr.cnt || 0);
      perSessionCounts.set(jr.conv_id, entry);
    }

    return {
      settings: settingsSnapshot,
      bound: Boolean(boundConv),
      conversation_id: boundConv || null,
      conversation_title: boundInfo.displayTitle,
      conversation_label: cleanPublicLabel(boundInfo.label),
      conversation_workspace: boundInfo.wsName,
      conversation_workspace_path: boundInfo.wsPath,
      client_kind: boundAuthRow?.client_kind || (boundAuthRow?.codex_thread_id ? 'codex' : null),
      codex_thread_id: boundAuthRow?.codex_thread_id ?? null,
      codex_thread_title: boundAuthRow?.codex_thread_title ?? null,
      codex_delivery_mode: boundAuthRow?.codex_delivery_mode || (boundAuthRow?.codex_thread_id ? 'auto' : 'poll_only'),
      bound_at: boundAt,
      authorized_conversations: authorizedRows.map(r => {
        const convId = String(r.conversation_id || '').trim().toLowerCase();
        const sInfo = resolveSessionInfo(convId);
        const sCounts = perSessionCounts.get(convId) || { active: 0, queued: 0 };
        const codexId = r.codex_thread_id ?? null;
        let codexTitle = r.codex_thread_title ?? null;
        let codexCwd = r.codex_cwd ?? null;
        if (codexId && !codexTitle) {
          const cMeta = lookupCodexThreadMetadata(codexId, { codexSqliteDir });
          if (cMeta.found) {
            codexTitle = cMeta.title;
            codexCwd = codexCwd || cMeta.cwd;
          }
        }
        return {
          conversation_id: convId,
          title: sInfo.nativeTitle,
          display_title: sInfo.displayTitle,
          label: sInfo.label,
          workspace_name: sInfo.wsName,
          workspace_path: sInfo.wsPath,
          client_kind: r.client_kind || (codexId ? 'codex' : null),
          codex_thread_id: codexId,
          codex_thread_title: codexTitle,
          codex_cwd: codexCwd,
          codex_delivery_mode: r.codex_delivery_mode || (codexId ? 'auto' : 'poll_only'),
          codex_bound_at: r.codex_bound_at ?? null,
          bound_at: r.bound_at,
          last_used_at: r.last_used_at,
          is_default: convId === boundConv,
          active_count: sCounts.active,
          queued_count: sCounts.queued,
          pairing_prompt: buildCodexPairingPrompt({
            conversation_id: convId,
            title: sInfo.displayTitle,
            workspace_name: sInfo.wsName,
            workspace_path: sInfo.wsPath,
            label: sInfo.label,
            codex_thread_id: codexId,
            codex_thread_title: codexTitle,
            lang: 'zh-CN'
          }),
          pairing_prompt_en: buildCodexPairingPrompt({
            conversation_id: convId,
            title: sInfo.displayTitle,
            workspace_name: sInfo.wsName,
            workspace_path: sInfo.wsPath,
            label: sInfo.label,
            codex_thread_id: codexId,
            codex_thread_title: codexTitle,
            lang: 'en'
          }),
          claude_pairing_prompt: buildClaudePairingPrompt({
            conversation_id: convId,
            title: sInfo.displayTitle,
            workspace_name: sInfo.wsName,
            workspace_path: sInfo.wsPath,
            label: sInfo.label,
            lang: 'zh-CN'
          }),
          claude_pairing_prompt_en: buildClaudePairingPrompt({
            conversation_id: convId,
            title: sInfo.displayTitle,
            workspace_name: sInfo.wsName,
            workspace_path: sInfo.wsPath,
            label: sInfo.label,
            lang: 'en'
          })
        };
      }),
      bind_code_pending: bindCodePending,
      bind_code_expires_in_seconds: bindCodeExpiresIn,
      sidecar_healthy: sidecarHealthy,
      sidecar_seen_seconds_ago: seenAgo,
      queue_counts: queueCounts,
      notification_counts: notificationCounts,
      ask_counts: askCounts,
      recent_notifications: recentNotifRows.map(r => {
        const convId = String(r.conversation_id || '').trim().toLowerCase();
        const sInfo = resolveSessionInfo(convId);
        const auth = authByConv.get(convId) || null;
        return formatNotificationRow(r, sInfo, auth, false, allAttMap.get(r.id) || []);
      }),
      recent_asks: recentAskRows.map(r => {
        const convId = r.conversation_id ? String(r.conversation_id).trim().toLowerCase() : '';
        const sInfo = convId ? resolveSessionInfo(convId) : {};
        return formatAskRow(r, sInfo, allAttMap.get(r.id) || [], false);
      }),
      active_task: activeTasks[0] || null,
      active_tasks: activeTasks,
      blocking_tasks: blockingTasks,
      queued_tasks: queuedRows.map(r => {
        const convId = String(r.conversation_id || '').trim().toLowerCase();
        const sInfo = resolveSessionInfo(convId);
        return {
          task_id: r.task_id,
          conversation_id: convId,
          client_kind: r.client_kind || 'codex',
          conversation_title: sInfo.displayTitle,
          conversation_label: cleanPublicLabel(sInfo.label),
          conversation_workspace: sInfo.wsName,
          conversation_workspace_path: sInfo.wsPath,
          title: r.title ?? null,
          status: 'queued',
          queue_position: computeQueuePosition(db, r.conversation_id, r._rowid),
          queue_blocked_by_task_id: getBlockerIdForConv(r.conversation_id),
          timeout_seconds: Number(r.timeout_sec) || defaultTimeoutSec,
          prompt_preview: truncatePreview(r.prompt),
          attachments: allAttMap.get(r.task_id) || [],
          created_at: r.created ?? r.updated,
          updated_at: r.updated,
          cancellable: true
        };
      }),
      recent_tasks: recentRows.map(r => {
        const convId = String(r.conversation_id || '').trim().toLowerCase();
        const sInfo = resolveSessionInfo(convId);
        return {
          task_id: r.task_id,
          conversation_id: convId,
          client_kind: r.client_kind || 'codex',
          conversation_title: sInfo.displayTitle,
          conversation_label: cleanPublicLabel(sInfo.label),
          conversation_workspace: sInfo.wsName,
          conversation_workspace_path: sInfo.wsPath,
          title: r.title ?? null,
          status: r.status,
          queue_position: r.status === 'queued' ? computeQueuePosition(db, r.conversation_id, r._rowid) : null,
          queue_blocked_by_task_id: r.status === 'queued' ? getBlockerIdForConv(r.conversation_id) : null,
          timeout_seconds: Number(r.timeout_sec) || defaultTimeoutSec,
          prompt_preview: truncatePreview(r.prompt),
          result_preview: r.result ? truncatePreview(r.result) : null,
          has_result: Boolean(r.result),
          progress: r.progress ?? null,
          progress_percent: r.progress_percent ?? null,
          progress_updated_at: r.progress_at ?? null,
          progress_count: Number(r.progress_count || 0),
          error: r.error ?? null,
          attachments: allAttMap.get(r.task_id) || [],
          created_at: r.created ?? r.updated,
          updated_at: r.updated,
          cancellable: CANCELLABLE_STATUSES.has(r.status)
        };
      })
    };
  });
}

export function migrateLegacyDatabase(legacyDbPath, targetDbPath) {
  if (!legacyDbPath || !existsSync(legacyDbPath)) {
    return { migrated: false, jobsImported: 0, conversationId: null };
  }
  const legacyDb = new DatabaseSync(legacyDbPath, { readOnly: true });
  try {
    const legacySettings = legacyDb.prepare('SELECT key, value FROM settings').all();
    const legacyJobs = legacyDb.prepare(`
      SELECT id, conversation_id, prompt, status, result, error, updated
      FROM jobs ORDER BY updated ASC, rowid ASC
    `).all();

    return withDb(targetDbPath, db => inImmediateTx(db, () => {
      let migratedConv = null;
      const now = Date.now() / 1000;
      for (const { key, value } of legacySettings) {
        if (key === 'sidecar_seen' || key === 'bind_code' || key === 'bind_code_at') continue;
        const existing = readSetting(db, key);
        if (existing === null) {
          saveSetting(db, key, value);
        }
        if (key === 'conversation_id' && UUID_RE.test(value)) {
          migratedConv = value.toLowerCase();
          db.prepare(`
            INSERT OR IGNORE INTO authorized_conversations (conversation_id, label, workspace, bound_at, last_used_at)
            VALUES (?, 'Migrated from prototype', NULL, ?, ?)
          `).run(migratedConv, now, now);
        }
      }

      let imported = 0;
      const insertStmt = db.prepare(`
        INSERT OR IGNORE INTO jobs (id, conversation_id, title, prompt, status, result, error, created, updated)
        VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?)
      `);
      for (const job of legacyJobs) {
        if (!job?.id || !job?.conversation_id || !job?.prompt) continue;
        const conv = String(job.conversation_id).toLowerCase();
        const res = insertStmt.run(
          job.id,
          conv,
          job.prompt,
          job.status || 'done',
          job.result ?? null,
          job.error ?? null,
          job.updated || now,
          job.updated || now
        );
        if (Number(res.changes || 0) > 0) imported++;
        if (UUID_RE.test(conv)) {
          db.prepare(`
            INSERT OR IGNORE INTO authorized_conversations (conversation_id, label, workspace, bound_at, last_used_at)
            VALUES (?, NULL, NULL, ?, ?)
          `).run(conv, job.updated || now, job.updated || now);
        }
      }

      return {
        migrated: true,
        jobsImported: imported,
        conversationId: readSetting(db, 'conversation_id') || migratedConv
      };
    }));
  } finally {
    try { legacyDb.close(); } catch {}
  }
}
