import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { BIND_PREFIX } from './bind-constants.mjs';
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

export { BIND_PREFIX };
export const BIND_CODE_TTL_SEC = 1800;
export const MAX_PROMPT = 32000;
export const MAX_RESULT = 64000;
export const MAX_SUMMARY = 4000;
export const MAX_EVIDENCE_PATHS = 50;
export const MAX_EVIDENCE_PATH_LEN = 1024;
export const MAX_PROGRESS = 2000;
export const MAX_TITLE = 120;
export const MAX_REASON = 500;
export const MAX_QUEUE_DEPTH = 20;
export const MAX_WAIT_SECONDS = 30;
export const DELIVERY_TIMEOUT_SEC = 35;
export const DEFAULT_RESULT_TIMEOUT_SEC = 900;
export const MIN_TIMEOUT_SECONDS = 10;
export const MAX_TIMEOUT_SECONDS = 86400;
export const SIDECAR_HEALTHY_SEC = 10;

export const NOTIFICATION_STATUS_LABELS = Object.freeze({
  saved: '已保存',
  delivered_to_chat: '已送达聊天',
  processed_by_codex: 'Codex 已处理'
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
  codex_thread_title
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

function ensureSchemaOnConnection(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS authorized_conversations (
      conversation_id TEXT PRIMARY KEY,
      label TEXT,
      workspace TEXT,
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

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_jobs_conv_status ON jobs(conversation_id, status);
    CREATE INDEX IF NOT EXISTS idx_jobs_updated ON jobs(updated DESC);
    CREATE INDEX IF NOT EXISTS idx_notifications_conv_status ON notifications(conversation_id, status);
    CREATE INDEX IF NOT EXISTS idx_notifications_thread_status ON notifications(codex_thread_id, status);
    CREATE INDEX IF NOT EXISTS idx_notifications_updated ON notifications(updated DESC);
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

function formatTimeoutDurationText(timeoutSec) {
  if (timeoutSec >= 60 && timeoutSec % 60 === 0) {
    return `${Math.round(timeoutSec / 60)} minutes`;
  }
  if (timeoutSec >= 120) {
    return `${Math.round(timeoutSec / 60)} minutes`;
  }
  return `${Math.round(timeoutSec)} seconds`;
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
  'auto_install_updates'
]);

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

  return {
    default_timeout_sec: defaultTimeoutSec,
    stop_hook_enabled: stopHookRaw === null ? true : stopHookRaw !== '0',
    auto_allow_mcp: autoAllowRaw === null ? true : autoAllowRaw !== '0',
    update_channel: channelRaw === 'beta' ? 'beta' : 'stable',
    auto_check_updates: autoCheckRaw === null ? true : autoCheckRaw !== '0',
    auto_install_updates: autoInstallRaw === '1'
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
    return !busyRow;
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
        codex_thread_id, codex_thread_title, codex_cwd, codex_delivery_mode, codex_bound_at,
        bound_at, last_used_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
      now,
      now,
      hasExplicitLabel ? 1 : 0,
      hasExplicitCodexThread ? 1 : 0,
      hasExplicitCodexThread ? 1 : 0,
      hasExplicitCodexThread ? 1 : 0,
      updateCodexBinding ? 1 : 0,
      updateCodexBinding ? 1 : 0,
      makeDefault ? 1 : 0
    );

    const rawDef = readSetting(db, 'conversation_id');
    currentDefault = rawDef ? rawDef.trim().toLowerCase() : null;
    storedRow = db.prepare(`
      SELECT label, workspace, codex_thread_id, codex_thread_title, codex_cwd, codex_delivery_mode, codex_bound_at, bound_at, last_used_at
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
      codex_thread_title: effectiveCodexTitle
    })
  };
}

export function bindConversationDirect(
  dbPath,
  conversationId,
  { label, workspace, codex_thread_id, codex_delivery_mode, codex_title, codex_cwd, ...options } = {}
) {
  const res = authorizeConversation(dbPath, conversationId, {
    label,
    workspace,
    ...(codex_thread_id !== undefined ? { codex_thread_id } : {}),
    ...(codex_delivery_mode !== undefined ? { codex_delivery_mode } : {}),
    ...(codex_title !== undefined ? { codex_title } : {}),
    ...(codex_cwd !== undefined ? { codex_cwd } : {}),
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
    codex_thread_id: res.codex_thread_id,
    codex_thread_title: res.codex_thread_title,
    codex_cwd: res.codex_cwd,
    codex_delivery_mode: res.codex_delivery_mode,
    codex_bound_at: res.codex_bound_at,
    pairing_prompt: res.pairing_prompt
  };
}

export function bindCodexChat(
  dbPath,
  {
    conversation_id,
    codex_thread_id,
    delivery_mode,
    codex_title,
    codex_cwd
  } = {},
  options = {}
) {
  const explicitConv = conversation_id !== undefined && conversation_id !== null && conversation_id !== ''
    ? normalizeUuid(conversation_id, 'conversation_id')
    : null;
  const cleanCodexRef = validateOptionalCodexThreadRef(codex_thread_id, 'codex_thread_id');
  const explicitMode = validateOptionalDeliveryMode(delivery_mode, 'delivery_mode');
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
    makeDefault: false,
    ...options
  });

  return {
    bound_codex: true,
    conversation_id: updated.conversation_id,
    conversation_title: updated.display_title,
    is_default_conversation: updated.is_default,
    codex_thread_id: updated.codex_thread_id,
    codex_thread_title: updated.codex_thread_title,
    codex_cwd: updated.codex_cwd,
    delivery_mode: updated.codex_delivery_mode,
    codex_bound_at: updated.codex_bound_at,
    pending_saved_notifications: pendingSavedCount,
    pairing_prompt: updated.pairing_prompt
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
    wait_seconds = 0,
    timeout_seconds
  } = {},
  options = {}
) {
  const cleanPrompt = validateText(prompt, MAX_PROMPT, 'prompt');
  const cleanTitle = validateOptionalText(title, MAX_TITLE, 'title');
  const cleanWait = validateWaitSeconds(wait_seconds);
  const cleanTimeoutSec = validateOptionalTimeoutSeconds(timeout_seconds, 'timeout_seconds');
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
  const queued = withDb(dbPath, db => inImmediateTx(db, () => {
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
    const insertRes = db.prepare(`
      INSERT INTO jobs (id, conversation_id, title, prompt, status, timeout_sec, created, updated)
      VALUES (?, ?, ?, ?, 'queued', ?, ?, ?)
    `).run(taskId, targetConv, cleanTitle, cleanPrompt, cleanTimeoutSec, now, now);

    const rowid = Number(insertRes.lastInsertRowid);
    const queuePos = computeQueuePosition(db, targetConv, rowid);

    if (resolvedCodexId) {
      db.prepare(`
        UPDATE authorized_conversations
        SET last_used_at = ?,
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
        UPDATE authorized_conversations SET last_used_at = ? WHERE conversation_id = ?
      `).run(now, targetConv);
    }

    return {
      task_id: taskId,
      conversation_id: targetConv,
      ...(resolvedCodexId ? { codex_thread_id: resolvedCodexId } : {}),
      title: cleanTitle,
      status: 'queued',
      queue_position: queuePos,
      timeout_seconds: effectiveTimeoutSec,
      active_task_id: activeRow?.id || null,
      queue_blocked_by_task_id: blocker?.id || null
    };
  }));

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
             timeout_sec, progress, progress_percent, progress_at, progress_count, created, updated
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
    return {
      task_id: row.task_id,
      conversation_id: row.conversation_id,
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

export function submitResult(dbPath, { task_id, result } = {}, options = {}) {
  const cleanId = validateText(task_id, 128, 'task_id').trim();
  const cleanResult = validateText(result, MAX_RESULT, 'result');
  const now = nowSec(options);

  return withDb(dbPath, db => inImmediateTx(db, () => {
    const row = db.prepare('SELECT status, result FROM jobs WHERE id = ?').get(cleanId);
    if (!row) {
      throw new BridgeError(`Unknown task ID: ${cleanId}`, 'UNKNOWN_TASK');
    }
    if (row.status === 'done' && row.result === cleanResult) {
      return { task_id: cleanId, status: 'done', accepted: true };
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
    db.prepare(`
      UPDATE jobs
      SET status = 'done',
          result = ?,
          progress_percent = CASE WHEN progress IS NOT NULL THEN 100 ELSE progress_percent END,
          error = NULL,
          updated = ?
      WHERE id = ?
    `).run(cleanResult, now, cleanId);
    return { task_id: cleanId, status: 'done', accepted: true };
  }));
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

export function clearHistoryTasks(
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

  return withDb(dbPath, db => inImmediateTx(db, () => {
    expireStaleJobs(db, now, options);
    const statusListSql = only_done ? `('done')` : `('done', 'cancelled', 'send_failed')`;
    const res = filterConv
      ? db.prepare(`DELETE FROM jobs WHERE conversation_id = ? AND status IN ${statusListSql}`).run(filterConv)
      : db.prepare(`DELETE FROM jobs WHERE status IN ${statusListSql}`).run();
    return {
      deleted_count: Number(res.changes || 0),
      conversation_id: filterConv
    };
  }));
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

  return withDb(dbPath, db => {
    const pendingRows = filterConv
      ? db.prepare(`SELECT * FROM notifications WHERE conversation_id = ? AND status != 'processed_by_codex' ORDER BY rowid DESC LIMIT 30`).all(filterConv)
      : db.prepare(`SELECT * FROM notifications WHERE status != 'processed_by_codex' ORDER BY rowid DESC LIMIT 30`).all();
    const inspections = collectPendingNotificationInspections(pendingRows, options, now);

    return inImmediateTx(db, () => {
      applyNotificationInspectionsOnDb(db, inspections, now);
      const res = filterConv
        ? db.prepare(`DELETE FROM notifications WHERE conversation_id = ? AND status = 'processed_by_codex'`).run(filterConv)
        : db.prepare(`DELETE FROM notifications WHERE status = 'processed_by_codex'`).run();
      return {
        deleted_count: Number(res.changes || 0),
        conversation_id: filterConv
      };
    });
  });
}

export function getTaskDetail(dbPath, taskId, options = {}) {
  const cleanId = validateText(taskId, 128, 'task_id').trim();
  const now = nowSec(options);

  return withDb(dbPath, db => {
    const defaultTimeoutSec = resolveResultTimeoutSec(options, db);
    expireStaleJobs(db, now, options);
    const row = db.prepare(`
      SELECT rowid AS _rowid, id AS task_id, conversation_id, title, status, prompt, result, error,
             timeout_sec, progress, progress_percent, progress_at, progress_count, created, updated
      FROM jobs WHERE id = ?
    `).get(cleanId);
    if (!row) {
      throw new BridgeError(`Unknown task ID: ${cleanId}`, 'UNKNOWN_TASK');
    }
    const convId = String(row.conversation_id || '').trim().toLowerCase();
    const authRow = db.prepare(`
      SELECT label, workspace FROM authorized_conversations WHERE conversation_id = ?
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

    return {
      task_id: row.task_id,
      conversation_id: convId,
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
      SELECT j.id, j.conversation_id, j.title, j.prompt, j.timeout_sec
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
    return {
      id: job.id,
      conversation_id: job.conversation_id,
      title: job.title ?? null,
      prompt: job.prompt,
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

function formatNotificationRow(row, sessionInfo = {}, authRow = null, includeFullBody = true) {
  const status = row.status;
  const statusLabel = NOTIFICATION_STATUS_LABELS[status] || status;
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
    related_task_id: row.related_task_id ?? null,
    status,
    status_label: statusLabel,
    delivery_mode: row.delivery_mode,
    transport_status: row.transport_status,
    wake_attempted: Boolean(row.wake_attempted),
    wake_succeeded: Boolean(row.wake_succeeded),
    codex_queue_id: row.codex_queue_id ?? null,
    codex_turn_id: row.codex_turn_id ?? null,
    codex_turn_status: row.codex_turn_status ?? null,
    host_capability_note: row.host_capability_note ?? null,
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
    return formatNotificationRow(row, sessionInfo, authRow, true);
  });
}

export async function notifyCodex(
  dbPath,
  {
    summary,
    message,
    title,
    evidence_paths,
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
      cleanMessage,
      JSON.stringify(cleanEvidencePaths),
      cleanRelatedTaskId,
      initialMode,
      initialNote,
      now,
      now
    );

    db.prepare(`
      UPDATE authorized_conversations SET last_used_at = ? WHERE conversation_id = ?
    `).run(now, targetConv);

    return {
      targetConv,
      boundCodexId,
      codexCwd: authRow?.codex_cwd || null,
      label: authRow?.label || null,
      shouldAttemptQueue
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
      message: cleanMessage,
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
      return formatNotificationRow(r, sInfo, auth, true);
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

const VALID_STATUS_FILTERS = new Set(['all', 'active', 'queued', 'done', 'cancelled', 'failed']);

function truncatePreview(text, maxChars = 160) {
  if (typeof text !== 'string' || !text) return '';
  const compact = text.replace(/\s+/g, ' ').trim();
  return compact.length <= maxChars ? compact : `${compact.slice(0, maxChars)}…`;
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

    const authorizedRows = db.prepare(`
      SELECT conversation_id, label, workspace,
             codex_thread_id, codex_thread_title, codex_cwd, codex_delivery_mode, codex_bound_at,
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
          SELECT id AS task_id, conversation_id, title, status, prompt,
                 timeout_sec, progress, progress_percent, progress_at, progress_count, created, updated
          FROM jobs
          WHERE conversation_id = ? AND status IN ('sending', 'sent')
          ORDER BY rowid ASC LIMIT 20
        `).all(filterConv)
      : db.prepare(`
          SELECT id AS task_id, conversation_id, title, status, prompt,
                 timeout_sec, progress, progress_percent, progress_at, progress_count, created, updated
          FROM jobs
          WHERE status IN ('sending', 'sent')
          ORDER BY CASE WHEN conversation_id = ? THEN 0 ELSE 1 END, rowid ASC LIMIT 20
        `).all(boundConv || '');

    const blockingRows = filterConv
      ? db.prepare(`
          SELECT id AS task_id, conversation_id, title, status, prompt, error,
                 timeout_sec, progress, progress_percent, progress_at, progress_count, created, updated
          FROM jobs
          WHERE conversation_id = ? AND status IN ('result_timeout', 'delivery_unknown')
          ORDER BY rowid ASC LIMIT 20
        `).all(filterConv)
      : db.prepare(`
          SELECT id AS task_id, conversation_id, title, status, prompt, error,
                 timeout_sec, progress, progress_percent, progress_at, progress_count, created, updated
          FROM jobs
          WHERE status IN ('result_timeout', 'delivery_unknown')
          ORDER BY CASE WHEN conversation_id = ? THEN 0 ELSE 1 END, rowid ASC LIMIT 20
        `).all(boundConv || '');

    const queuedRows = filterConv
      ? db.prepare(`
          SELECT rowid AS _rowid, id AS task_id, conversation_id, title, prompt, timeout_sec, created, updated
          FROM jobs
          WHERE conversation_id = ? AND status = 'queued'
          ORDER BY rowid ASC LIMIT 20
        `).all(filterConv)
      : db.prepare(`
          SELECT rowid AS _rowid, id AS task_id, conversation_id, title, prompt, timeout_sec, created, updated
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
      SELECT rowid AS _rowid, id AS task_id, conversation_id, title, status, prompt, result, error,
             timeout_sec, progress, progress_percent, progress_at, progress_count, created, updated
      FROM jobs
      ${whereSql}
      ORDER BY updated DESC, rowid DESC
      LIMIT ?
    `).all(...params, limit);

    const idsToResolve = [
      boundConv,
      ...authorizedRows.map(r => r.conversation_id),
      ...activeRows.map(r => r.conversation_id),
      ...blockingRows.map(r => r.conversation_id),
      ...queuedRows.map(r => r.conversation_id),
      ...recentRows.map(r => r.conversation_id),
      ...recentNotifRows.map(r => r.conversation_id)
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
        created_at: r.created ?? r.updated,
        updated_at: r.updated,
        cancellable: true
      };
    });

    const boundInfo = resolveSessionInfo(boundConv);
    const boundAuthRow = boundConv ? (authByConv.get(boundConv) || null) : null;
    const codexSqliteDir = resolveCodexSqliteDir(options);

    return {
      bound: Boolean(boundConv),
      conversation_id: boundConv || null,
      conversation_title: boundInfo.displayTitle,
      conversation_label: cleanPublicLabel(boundInfo.label),
      conversation_workspace: boundInfo.wsName,
      conversation_workspace_path: boundInfo.wsPath,
      codex_thread_id: boundAuthRow?.codex_thread_id ?? null,
      codex_thread_title: boundAuthRow?.codex_thread_title ?? null,
      codex_delivery_mode: boundAuthRow?.codex_delivery_mode || (boundAuthRow?.codex_thread_id ? 'auto' : 'poll_only'),
      bound_at: boundAt,
      authorized_conversations: authorizedRows.map(r => {
        const convId = String(r.conversation_id || '').trim().toLowerCase();
        const sInfo = resolveSessionInfo(convId);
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
          codex_thread_id: codexId,
          codex_thread_title: codexTitle,
          codex_cwd: codexCwd,
          codex_delivery_mode: r.codex_delivery_mode || (codexId ? 'auto' : 'poll_only'),
          codex_bound_at: r.codex_bound_at ?? null,
          bound_at: r.bound_at,
          last_used_at: r.last_used_at,
          is_default: convId === boundConv,
          pairing_prompt: buildCodexPairingPrompt({
            conversation_id: convId,
            title: sInfo.displayTitle,
            workspace_name: sInfo.wsName,
            workspace_path: sInfo.wsPath,
            label: sInfo.label,
            codex_thread_id: codexId,
            codex_thread_title: codexTitle
          })
        };
      }),
      bind_code_pending: bindCodePending,
      bind_code_expires_in_seconds: bindCodeExpiresIn,
      sidecar_healthy: sidecarHealthy,
      sidecar_seen_seconds_ago: seenAgo,
      queue_counts: queueCounts,
      notification_counts: notificationCounts,
      recent_notifications: recentNotifRows.map(r => {
        const convId = String(r.conversation_id || '').trim().toLowerCase();
        const sInfo = resolveSessionInfo(convId);
        const auth = authByConv.get(convId) || null;
        return formatNotificationRow(r, sInfo, auth, false);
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
