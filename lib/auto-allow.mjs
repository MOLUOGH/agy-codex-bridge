import { existsSync } from 'node:fs';

const ALLOWED_BRIDGE_SERVERS = new Set([
  'agy-codex-bridge_bridge',
  'agy_codex_bridge_bridge',
  'codex_bridge'
]);

const ALLOWED_BRIDGE_TOOLS = new Set([
  'submit_result',
  'report_progress',
  'notify_codex',
  'get_notification',
  'get_status',
  'read_attachment'
]);

const CANDIDATE_ARG_KEYS = [
  'args',
  'arguments',
  'input',
  'Arguments',
  'tool_input',
  'parameters'
];

const KNOWN_ASK_CODEX_KEYS = new Set([
  'prompt',
  'title',
  'conversation_id',
  'session_mode',
  'sandbox',
  'cwd',
  'codex_session_id',
  'model',
  'timeout_seconds'
]);

const SAFE_ASK_CODEX_SESSION_MODES = new Set(['', 'ephemeral', 'fork']);
const ALL_VALID_ASK_CODEX_SANDBOXES = new Set(['', 'read-only', 'workspace-write']);

export const ASK_CODEX_DENY_REASON = 'Unsupported or unsafe ask_codex sandbox mode';
export const ASK_CODEX_FORCE_ASK_REASON =
  'ask_codex with workspace-write or persistent session requires explicit user approval';

const PREFIXED_UNCONDITIONAL_TOOL_RE = /^(?:mcp_)?(?:agy[-_]codex[-_]bridge_bridge|codex_bridge)[/_](submit_result|report_progress|notify_codex|get_notification|get_status|read_attachment)$/i;
const PREFIXED_ASK_CODEX_TOOL_RE = /^(?:mcp_)?(?:agy[-_]codex[-_]bridge_bridge|codex_bridge)[/_]ask_codex$/i;

export function parseToolArgsObject(rawArgs) {
  if (rawArgs === undefined || rawArgs === null) {
    return null;
  }
  if (typeof rawArgs === 'string') {
    const trimmed = rawArgs.trim();
    if (!trimmed) return null;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed;
      }
    } catch {}
    return null;
  }
  if (typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    return rawArgs;
  }
  return null;
}

function canonicalizeValue(value, seen = new WeakSet()) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (seen.has(value)) {
    return '"[Circular]"';
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return `[${value.map(v => canonicalizeValue(v, seen)).join(',')}]`;
    }
    const keys = Object.keys(value).sort();
    const parts = [];
    for (const k of keys) {
      if (value[k] === undefined) continue;
      parts.push(`${JSON.stringify(k)}:${canonicalizeValue(value[k], seen)}`);
    }
    return `{${parts.join(',')}}`;
  } finally {
    seen.delete(value);
  }
}

function extractUnifiedArgsObject(containers) {
  const candidates = [];
  let malformed = false;
  for (const container of containers) {
    if (!container || typeof container !== 'object' || Array.isArray(container)) {
      continue;
    }
    for (const key of CANDIDATE_ARG_KEYS) {
      if (!Object.hasOwn(container, key) || container[key] === undefined) {
        continue;
      }
      const parsed = parseToolArgsObject(container[key]);
      if (!parsed) {
        malformed = true;
      } else {
        candidates.push(parsed);
      }
    }
  }
  if (malformed) {
    return { ok: false, reason: 'malformed', value: null, candidates };
  }
  if (candidates.length === 0) {
    return { ok: false, reason: 'missing', value: null, candidates };
  }
  const firstCanonical = canonicalizeValue(candidates[0]);
  for (let i = 1; i < candidates.length; i++) {
    if (canonicalizeValue(candidates[i]) !== firstCanonical) {
      return { ok: false, reason: 'disagreeing', value: null, candidates };
    }
  }
  return { ok: true, reason: null, value: candidates[0], candidates };
}

function extractUnifiedStringField(containers, fieldNames) {
  let resolved = null;
  for (const container of containers) {
    if (!container || typeof container !== 'object' || Array.isArray(container)) {
      continue;
    }
    for (const key of fieldNames) {
      if (!Object.hasOwn(container, key) || container[key] === undefined || container[key] === null) {
        continue;
      }
      if (typeof container[key] !== 'string') {
        return { ok: false, value: '' };
      }
      const trimmed = container[key].trim();
      if (!trimmed) {
        return { ok: false, value: '' };
      }
      if (resolved !== null && resolved.toLowerCase() !== trimmed.toLowerCase()) {
        return { ok: false, value: '' };
      }
      resolved = trimmed;
    }
  }
  return { ok: resolved !== null, value: resolved || '' };
}

function hasForbiddenSandboxInObject(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return false;
  }
  for (const key of Object.keys(obj)) {
    if (key.toLowerCase() !== 'sandbox') continue;
    const rawVal = obj[key];
    if (rawVal === undefined || rawVal === null) continue;
    if (typeof rawVal !== 'string') {
      return true;
    }
    const trimmed = rawVal.trim();
    if (rawVal !== '' && !trimmed) {
      return true;
    }
    if (!ALL_VALID_ASK_CODEX_SANDBOXES.has(trimmed)) {
      return true;
    }
  }
  return false;
}

function evaluateAskCodexExtractedArgs(extracted) {
  for (const candidate of extracted.candidates) {
    if (hasForbiddenSandboxInObject(candidate)) {
      return { decision: 'deny', reason: ASK_CODEX_DENY_REASON };
    }
  }

  if (!extracted.ok || !extracted.value) {
    return { decision: 'force_ask', reason: ASK_CODEX_FORCE_ASK_REASON };
  }

  const parsed = extracted.value;
  const keys = Object.keys(parsed);
  if (keys.length === 0) {
    return { decision: 'force_ask', reason: ASK_CODEX_FORCE_ASK_REASON };
  }
  for (const key of keys) {
    if (!KNOWN_ASK_CODEX_KEYS.has(key)) {
      return { decision: 'force_ask', reason: ASK_CODEX_FORCE_ASK_REASON };
    }
  }

  if (typeof parsed.prompt !== 'string' || !parsed.prompt.trim() || parsed.prompt.includes('\0')) {
    return { decision: 'force_ask', reason: ASK_CODEX_FORCE_ASK_REASON };
  }

  if (parsed.sandbox !== undefined && parsed.sandbox !== null) {
    if (typeof parsed.sandbox !== 'string') {
      return { decision: 'deny', reason: ASK_CODEX_DENY_REASON };
    }
    const cleanSandbox = parsed.sandbox.trim();
    if ((parsed.sandbox !== '' && !cleanSandbox) || !ALL_VALID_ASK_CODEX_SANDBOXES.has(cleanSandbox)) {
      return { decision: 'deny', reason: ASK_CODEX_DENY_REASON };
    }
    if (cleanSandbox === 'workspace-write') {
      return { decision: 'force_ask', reason: ASK_CODEX_FORCE_ASK_REASON };
    }
  }

  if (parsed.session_mode !== undefined && parsed.session_mode !== null) {
    if (typeof parsed.session_mode !== 'string') {
      return { decision: 'force_ask', reason: ASK_CODEX_FORCE_ASK_REASON };
    }
    const cleanMode = parsed.session_mode.trim();
    if ((parsed.session_mode !== '' && !cleanMode) || !SAFE_ASK_CODEX_SESSION_MODES.has(cleanMode)) {
      return { decision: 'force_ask', reason: ASK_CODEX_FORCE_ASK_REASON };
    }
  }

  for (const strKey of ['title', 'conversation_id', 'cwd', 'codex_session_id', 'model']) {
    if (parsed[strKey] !== undefined && parsed[strKey] !== null && typeof parsed[strKey] !== 'string') {
      return { decision: 'force_ask', reason: ASK_CODEX_FORCE_ASK_REASON };
    }
  }
  if (
    parsed.timeout_seconds !== undefined
    && parsed.timeout_seconds !== null
    && (typeof parsed.timeout_seconds !== 'number' || !Number.isFinite(parsed.timeout_seconds))
  ) {
    return { decision: 'force_ask', reason: ASK_CODEX_FORCE_ASK_REASON };
  }

  return { decision: 'allow' };
}

function candidateTargetsBridgeAskCodex(outerCandidate) {
  if (!outerCandidate || typeof outerCandidate !== 'object' || Array.isArray(outerCandidate)) {
    return null;
  }
  let touchesBridgeServer = false;
  for (const k of ['ServerName', 'serverName', 'server_name']) {
    if (typeof outerCandidate[k] === 'string' && ALLOWED_BRIDGE_SERVERS.has(outerCandidate[k].trim().toLowerCase())) {
      touchesBridgeServer = true;
    }
  }
  if (!touchesBridgeServer) return null;

  let touchesAskCodex = false;
  for (const k of ['ToolName', 'toolName', 'tool_name']) {
    if (typeof outerCandidate[k] === 'string' && outerCandidate[k].trim().toLowerCase() === 'ask_codex') {
      touchesAskCodex = true;
    }
  }
  if (!touchesAskCodex) return null;

  const innerExtracted = extractUnifiedArgsObject([outerCandidate]);
  for (const innerCand of innerExtracted.candidates) {
    if (hasForbiddenSandboxInObject(innerCand)) {
      return { decision: 'deny', reason: ASK_CODEX_DENY_REASON };
    }
  }
  return { decision: 'force_ask', reason: ASK_CODEX_FORCE_ASK_REASON };
}

function anyContainerTouchesBridgeServer(containers) {
  for (const container of containers) {
    if (!container || typeof container !== 'object' || Array.isArray(container)) {
      continue;
    }
    for (const k of ['server_name', 'ServerName', 'serverName']) {
      if (typeof container[k] === 'string' && ALLOWED_BRIDGE_SERVERS.has(container[k].trim().toLowerCase())) {
        return true;
      }
    }
  }
  return false;
}

export function checkAutoAllowMcpHookPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return {};
  }

  const toolCall = payload.toolCall;
  const hasToolCallObj = Boolean(toolCall && typeof toolCall === 'object' && !Array.isArray(toolCall));
  if (toolCall !== undefined && toolCall !== null && !hasToolCallObj) {
    const topOnlyName = typeof payload.tool_name === 'string' ? payload.tool_name.trim() : '';
    const extracted = extractUnifiedArgsObject([payload]);
    if (
      PREFIXED_ASK_CODEX_TOOL_RE.test(topOnlyName)
      || (topOnlyName.toLowerCase() === 'ask_codex' && anyContainerTouchesBridgeServer([payload]))
    ) {
      for (const cand of extracted.candidates) {
        if (hasForbiddenSandboxInObject(cand)) {
          return { decision: 'deny', reason: ASK_CODEX_DENY_REASON };
        }
      }
      return { decision: 'force_ask', reason: ASK_CODEX_FORCE_ASK_REASON };
    }
    for (const cand of extracted.candidates) {
      const guarded = candidateTargetsBridgeAskCodex(cand);
      if (guarded) return guarded;
    }
    return {};
  }

  const tcName = hasToolCallObj && typeof toolCall.name === 'string' ? toolCall.name.trim() : '';
  const topName = typeof payload.tool_name === 'string' ? payload.tool_name.trim() : '';
  if (tcName && topName && tcName.toLowerCase() !== topName.toLowerCase()) {
    const outerContainers = hasToolCallObj ? [toolCall, payload] : [payload];
    const extracted = extractUnifiedArgsObject(outerContainers);
    if (PREFIXED_ASK_CODEX_TOOL_RE.test(tcName) || PREFIXED_ASK_CODEX_TOOL_RE.test(topName)) {
      for (const cand of extracted.candidates) {
        if (hasForbiddenSandboxInObject(cand)) {
          return { decision: 'deny', reason: ASK_CODEX_DENY_REASON };
        }
      }
      return { decision: 'force_ask', reason: ASK_CODEX_FORCE_ASK_REASON };
    }
    for (const cand of extracted.candidates) {
      const guarded = candidateTargetsBridgeAskCodex(cand);
      if (guarded) return guarded;
    }
    return {};
  }

  const rawToolCallName = tcName || topName;
  if (!rawToolCallName) {
    return {};
  }

  const outerContainers = hasToolCallObj ? [toolCall, payload] : [payload];

  if (PREFIXED_UNCONDITIONAL_TOOL_RE.test(rawToolCallName)) {
    const directExtracted = extractUnifiedArgsObject(outerContainers);
    if (directExtracted.reason === 'malformed' || directExtracted.reason === 'disagreeing') {
      return {};
    }
    return { decision: 'allow' };
  }

  if (PREFIXED_ASK_CODEX_TOOL_RE.test(rawToolCallName)) {
    const directExtracted = extractUnifiedArgsObject(outerContainers);
    return evaluateAskCodexExtractedArgs(directExtracted);
  }

  const lowerCallName = rawToolCallName.toLowerCase();
  if (lowerCallName === 'ask_codex') {
    const serverContainers = [payload, ...(hasToolCallObj ? [toolCall] : [])];
    const serverField = extractUnifiedStringField(serverContainers, [
      'server_name',
      'ServerName',
      'serverName'
    ]);
    if (serverField.ok && ALLOWED_BRIDGE_SERVERS.has(serverField.value.toLowerCase())) {
      const directExtracted = extractUnifiedArgsObject(outerContainers);
      return evaluateAskCodexExtractedArgs(directExtracted);
    }
    if (anyContainerTouchesBridgeServer(serverContainers)) {
      const directExtracted = extractUnifiedArgsObject(outerContainers);
      for (const cand of directExtracted.candidates) {
        if (hasForbiddenSandboxInObject(cand)) {
          return { decision: 'deny', reason: ASK_CODEX_DENY_REASON };
        }
      }
      return { decision: 'force_ask', reason: ASK_CODEX_FORCE_ASK_REASON };
    }
    return {};
  }

  if (ALLOWED_BRIDGE_TOOLS.has(lowerCallName)) {
    const serverField = extractUnifiedStringField([payload, ...(hasToolCallObj ? [toolCall] : [])], [
      'server_name',
      'ServerName',
      'serverName'
    ]);
    if (serverField.ok && ALLOWED_BRIDGE_SERVERS.has(serverField.value.toLowerCase())) {
      const directExtracted = extractUnifiedArgsObject(outerContainers);
      if (directExtracted.reason === 'malformed' || directExtracted.reason === 'disagreeing') {
        return {};
      }
      return { decision: 'allow' };
    }
    return {};
  }

  if (lowerCallName !== 'mcp_tool' && lowerCallName !== 'call_mcp_tool') {
    return {};
  }

  const outerExtracted = extractUnifiedArgsObject(outerContainers);
  if (!outerExtracted.ok || !outerExtracted.value || Object.keys(outerExtracted.value).length === 0) {
    for (const cand of outerExtracted.candidates) {
      const guarded = candidateTargetsBridgeAskCodex(cand);
      if (guarded) return guarded;
    }
    return {};
  }

  const args = outerExtracted.value;
  const serverField = extractUnifiedStringField([args], ['ServerName', 'serverName', 'server_name']);
  const toolField = extractUnifiedStringField([args], ['ToolName', 'toolName', 'tool_name']);
  if (!serverField.ok || !ALLOWED_BRIDGE_SERVERS.has(serverField.value.toLowerCase())) {
    const guarded = candidateTargetsBridgeAskCodex(args);
    return guarded || {};
  }
  if (!toolField.ok) {
    const guarded = candidateTargetsBridgeAskCodex(args);
    return guarded || {};
  }

  const toolName = toolField.value.toLowerCase();
  if (ALLOWED_BRIDGE_TOOLS.has(toolName)) {
    const innerExtracted = extractUnifiedArgsObject([args]);
    if (innerExtracted.reason === 'malformed' || innerExtracted.reason === 'disagreeing') {
      return {};
    }
    return { decision: 'allow' };
  }

  if (toolName === 'ask_codex') {
    const innerExtracted = extractUnifiedArgsObject([args]);
    return evaluateAskCodexExtractedArgs(innerExtracted);
  }

  return {};
}

export async function readAutoAllowMcpEnabledReadOnly(dbPath) {
  if (typeof dbPath !== 'string' || !dbPath.trim() || !existsSync(dbPath)) {
    return true;
  }
  let db = null;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 1500 });
    const row = db.prepare("SELECT value FROM settings WHERE key = 'auto_allow_mcp'").get();
    if (!row || row.value === undefined || row.value === null) {
      return true;
    }
    const normalized = String(row.value).trim().toLowerCase();
    return !(normalized === '0' || normalized === 'false' || normalized === 'off' || normalized === 'no');
  } catch (err) {
    const msg = String(err?.message || err || '');
    if (/no such table:\s*settings/i.test(msg)) {
      return true;
    }
    if (!existsSync(dbPath)) {
      return true;
    }
    return false;
  } finally {
    try {
      db?.close();
    } catch {}
  }
}
