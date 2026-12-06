import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  statSync
} from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { BIND_PREFIX } from './bind-constants.mjs';
import {
  resolveEnvAntigravityAppRoot,
  resolveSidecarAppDataFromExecDir,
  shouldIgnoreAmbientAntigravityEnv
} from './paths.mjs';

export { resolveSidecarAppDataFromExecDir };

const { DatabaseSync } = process.getBuiltinModule?.('node:sqlite')
  || createRequire(import.meta.url)('node:sqlite');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PBTXT_TITLE_RE = /(?:^|\s)title\s*:\s*("(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*')/;
const AUTO_MIGRATION_LABEL = 'Migrated from prototype';
const FALLBACK_CACHE_TTL_MS = 2500;
const MAX_CACHE_ENTRIES = 256;
const TRANSCRIPT_HEAD_BYTES = 128 * 1024;
const MAX_FALLBACK_TITLE_CHARS = 80;

const annotationCache = new Map();
const fallbackCache = new Map();

export function clearConversationTitleCache() {
  annotationCache.clear();
  fallbackCache.clear();
}

function inferAppDataDirFromDbPath(dbPath) {
  if (typeof dbPath !== 'string' || !dbPath.trim()) return '';
  for (let d = resolve(dbPath.trim()); d !== dirname(d); d = dirname(d)) {
    if (basename(d).toLowerCase() === 'plugin_data') {
      return dirname(d);
    }
  }
  return '';
}

function sameNormalizedPath(a, b) {
  if (!a || !b) return false;
  const ra = resolve(a);
  const rb = resolve(b);
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

export function resolveAppDataDir(rawOptions = {}) {
  const { appDataDir, dbPath, home, env = process.env } = rawOptions;
  if (typeof appDataDir === 'string' && appDataDir.trim()) {
    return resolve(appDataDir.trim());
  }
  const usingAmbientEnv = rawOptions.env === undefined || rawOptions.env === process.env;
  const ignoreAmbient = shouldIgnoreAmbientAntigravityEnv(home, rawOptions.env);
  const dbDerivedAppRoot = inferAppDataDirFromDbPath(dbPath);
  const hasExplicitDbPath = typeof dbPath === 'string' && Boolean(dbPath.trim());
  const ambientEnvDbMatches = Boolean(
    typeof env?.AGY_CODEX_BRIDGE_DB === 'string'
    && env.AGY_CODEX_BRIDGE_DB.trim()
    && hasExplicitDbPath
    && sameNormalizedPath(env.AGY_CODEX_BRIDGE_DB.trim(), dbPath.trim())
  );

  // When using ambient process.env with an isolated `<appRoot>/plugin_data/...` dbPath not sourced from AGY_CODEX_BRIDGE_DB,
  // prefer that dbPath's own appRoot so isolated callers/tests never read host titles from ambient ANTIGRAVITY_*_DATA_DIR.
  if (usingAmbientEnv && dbDerivedAppRoot && !ambientEnvDbMatches) {
    return dbDerivedAppRoot;
  }

  if (!ignoreAmbient) {
    const fromEnv = resolveEnvAntigravityAppRoot(env);
    if (fromEnv) return fromEnv;
  }

  if (hasExplicitDbPath) {
    return dbDerivedAppRoot;
  }
  if (typeof home === 'string' && home.trim()) {
    return join(resolve(home.trim()), '.gemini', 'antigravity');
  }
  const defaultHome = env?.USERPROFILE || env?.HOME || homedir();
  if (typeof defaultHome === 'string' && defaultHome.trim()) {
    return join(resolve(defaultHome.trim()), '.gemini', 'antigravity');
  }
  return '';
}

function setBoundedMap(map, key, value) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > MAX_CACHE_ENTRIES) {
    const oldestKey = map.keys().next().value;
    if (oldestKey === undefined) break;
    map.delete(oldestKey);
  }
}

export function unescapeProtoTextString(rawLiteral) {
  if (typeof rawLiteral !== 'string' || !rawLiteral) return '';
  let inner = rawLiteral;
  if (
    inner.length >= 2
    && ((inner.startsWith('"') && inner.endsWith('"')) || (inner.startsWith("'") && inner.endsWith("'")))
  ) {
    inner = inner.slice(1, -1);
  }
  if (!inner) return '';
  if (!inner.includes('\\')) {
    return inner.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
  }

  let out = '';
  const pendingBytes = [];
  const flushBytes = () => {
    if (pendingBytes.length === 0) return;
    out += Buffer.from(pendingBytes).toString('utf8');
    pendingBytes.length = 0;
  };

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch !== '\\' || i + 1 >= inner.length) {
      flushBytes();
      out += ch;
      continue;
    }

    const next = inner[i + 1];
    if (next >= '0' && next <= '7') {
      let oct = next;
      let j = i + 2;
      while (j < inner.length && oct.length < 3 && inner[j] >= '0' && inner[j] <= '7') {
        oct += inner[j++];
      }
      pendingBytes.push(parseInt(oct, 8) & 0xff);
      i = j - 1;
      continue;
    }

    if (next === 'x' || next === 'X') {
      const hexMatch = /^[0-9a-fA-F]{1,2}/.exec(inner.slice(i + 2));
      if (hexMatch) {
        pendingBytes.push(parseInt(hexMatch[0], 16) & 0xff);
        i += 1 + hexMatch[0].length;
        continue;
      }
    }

    flushBytes();
    if (next === 'u') {
      const uMatch = /^[0-9a-fA-F]{4}/.exec(inner.slice(i + 2));
      if (uMatch) {
        out += String.fromCharCode(parseInt(uMatch[0], 16));
        i += 5;
        continue;
      }
    }
    if (next === 'U') {
      const bigUMatch = /^[0-9a-fA-F]{8}/.exec(inner.slice(i + 2));
      if (bigUMatch) {
        const cp = parseInt(bigUMatch[0], 16);
        if (cp <= 0x10ffff) out += String.fromCodePoint(cp);
        i += 9;
        continue;
      }
    }

    i += 1;
    if (next === 'n' || next === 'r' || next === 't' || next === 'v' || next === 'f') {
      out += ' ';
    } else if (next === '"' || next === "'" || next === '\\' || next === '?') {
      out += next;
    } else {
      out += next;
    }
  }
  flushBytes();

  return out.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
}

export function parseAnnotationPbtxtTitle(pbtxtContent) {
  if (typeof pbtxtContent !== 'string' || !pbtxtContent) return '';
  const match = PBTXT_TITLE_RE.exec(pbtxtContent);
  if (!match) return '';
  return unescapeProtoTextString(match[1]);
}

function readAnnotationTitle(appDataDir, id) {
  const pbtxtPath = join(appDataDir, 'annotations', `${id}.pbtxt`);
  let st;
  try {
    st = statSync(pbtxtPath);
  } catch {
    return '';
  }
  if (!st.isFile()) return '';
  const cacheKey = `${appDataDir}\0${id}`;
  const cached = annotationCache.get(cacheKey);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    return cached.title;
  }
  let title = '';
  try {
    const raw = readFileSync(pbtxtPath, 'utf8');
    title = parseAnnotationPbtxtTitle(raw);
  } catch {
    return '';
  }
  setBoundedMap(annotationCache, cacheKey, { mtimeMs: st.mtimeMs, size: st.size, title });
  return title;
}

function cleanSingleLineText(raw) {
  return String(raw || '')
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function safeDecodeUriComponent(raw) {
  if (typeof raw !== 'string' || !raw) return '';
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw.replace(/%[0-9A-Fa-f]{2}/g, seq => {
      try {
        return decodeURIComponent(seq);
      } catch {
        return seq;
      }
    });
  }
}

function decodeSingleWorkspaceEntry(rawEntry) {
  if (typeof rawEntry !== 'string') return null;
  const trimmed = cleanSingleLineText(rawEntry);
  if (!trimmed) return null;

  let displayPath = trimmed;
  if (/^file:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const decodedPath = safeDecodeUriComponent(parsed.pathname || '');
      if (/^\/[A-Za-z]:(?:\/|$)/.test(decodedPath)) {
        const drive = decodedPath[1].toUpperCase();
        const rest = decodedPath.slice(3).replace(/^\/+/, '').replace(/\/+$/, '').replaceAll('/', '\\');
        displayPath = rest ? `${drive}:\\${rest}` : `${drive}:\\`;
      } else if (parsed.hostname && parsed.hostname.toLowerCase() !== 'localhost') {
        const rest = decodedPath.replace(/^\/+/, '').replace(/\/+$/, '').replaceAll('/', '\\');
        displayPath = rest ? `\\\\${parsed.hostname}\\${rest}` : `\\\\${parsed.hostname}`;
      } else {
        const stripped = decodedPath.replace(/\/+$/, '');
        displayPath = stripped || '/';
      }
    } catch {
      return null;
    }
  } else if (/^[A-Za-z]:[\\/]/.test(trimmed)) {
    const drive = trimmed[0].toUpperCase();
    const rest = trimmed.slice(2).replace(/^[\\/]+/, '').replace(/[\\/]+$/, '').replaceAll('/', '\\');
    displayPath = rest ? `${drive}:\\${rest}` : `${drive}:\\`;
  } else if (trimmed.startsWith('\\\\')) {
    displayPath = trimmed.replace(/\\+$/, '');
  } else if (trimmed.startsWith('/')) {
    displayPath = trimmed.replace(/\/+$/, '') || '/';
  } else {
    return null;
  }

  const segments = displayPath.split(/[\\/]+/).filter(Boolean);
  let shortName = segments.length > 0 ? segments[segments.length - 1] : displayPath;
  if (/^[A-Za-z]:$/.test(shortName)) {
    shortName = `${shortName}\\`;
  }
  return {
    path: displayPath,
    name: shortName || displayPath
  };
}

export function parseWorkspaceUris(rawInput) {
  if (!rawInput) return { workspace_name: null, workspace_path: null };
  let items = [];
  if (Array.isArray(rawInput)) {
    items = rawInput;
  } else if (typeof rawInput === 'string') {
    const trimmed = rawInput.trim();
    if (!trimmed) return { workspace_name: null, workspace_path: null };
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) items = parsed;
      } catch {
        items = [];
      }
    } else {
      items = trimmed.split(/\s*;\s*/).filter(Boolean);
    }
  }

  const decoded = [];
  const seen = new Set();
  for (const raw of items) {
    const entry = decodeSingleWorkspaceEntry(raw);
    if (!entry) continue;
    const key = entry.path.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    decoded.push(entry);
  }

  if (decoded.length === 0) {
    return { workspace_name: null, workspace_path: null };
  }
  if (decoded.length === 1) {
    return {
      workspace_name: decoded[0].name,
      workspace_path: decoded[0].path
    };
  }
  return {
    workspace_name: `${decoded[0].name} +${decoded.length - 1}`,
    workspace_path: decoded.map(d => d.path).join('; ')
  };
}

export function normalizeWorkspaceForStorage(rawInput) {
  if (!rawInput) return null;
  let items = [];
  if (Array.isArray(rawInput)) {
    items = rawInput;
  } else if (typeof rawInput === 'string') {
    const trimmed = rawInput.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) items = parsed;
      } catch {
        items = [];
      }
    } else {
      items = trimmed.split(/\s*;\s*/).filter(Boolean);
    }
  }
  const paths = [];
  const seen = new Set();
  for (const raw of items) {
    const entry = decodeSingleWorkspaceEntry(raw);
    if (!entry) continue;
    const key = entry.path.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    paths.push(entry.path);
  }
  if (paths.length === 0) return null;
  if (paths.length === 1 && !paths[0].includes(';')) return paths[0];
  return JSON.stringify(paths);
}

function readSummariesDbMetadata(appDataDir, ids) {
  const out = new Map();
  if (ids.length === 0) return out;
  const sumDbPath = join(appDataDir, 'conversation_summaries.db');
  if (!existsSync(sumDbPath)) return out;

  let db;
  try {
    db = new DatabaseSync(sumDbPath, { readOnly: true });
    let hasLineageCols = true;
    let hasWorkspaceCol = true;
    let stmt;
    try {
      stmt = db.prepare(
        'SELECT title, preview, workspace_uris, agent_name, parent_conversation_id FROM conversation_summaries WHERE conversation_id = ?'
      );
    } catch {
      hasWorkspaceCol = false;
      try {
        stmt = db.prepare(
          'SELECT title, preview, agent_name, parent_conversation_id FROM conversation_summaries WHERE conversation_id = ?'
        );
      } catch {
        hasLineageCols = false;
        stmt = db.prepare(
          'SELECT title, preview FROM conversation_summaries WHERE conversation_id = ?'
        );
      }
    }

    const resolveAncestorInfo = startParentId => {
      let cur = cleanSingleLineText(startParentId).toLowerCase();
      const visited = new Set();
      let foundTitle = '';
      let foundWorkspace = { workspace_name: null, workspace_path: null };
      for (let hop = 0; hop < 4 && cur && UUID_RE.test(cur) && !visited.has(cur); hop++) {
        visited.add(cur);
        if (!foundTitle) {
          const ann = readAnnotationTitle(appDataDir, cur);
          if (ann) foundTitle = ann;
        }
        const pRow = stmt.get(cur);
        if (!pRow) break;
        if (!foundTitle) {
          const direct = cleanSingleLineText(pRow.title || pRow.preview);
          if (direct) foundTitle = direct;
        }
        if (hasWorkspaceCol && !foundWorkspace.workspace_path && pRow.workspace_uris) {
          const ws = parseWorkspaceUris(pRow.workspace_uris);
          if (ws.workspace_path) foundWorkspace = ws;
        }
        if (foundTitle && (!hasWorkspaceCol || foundWorkspace.workspace_path)) break;
        cur = hasLineageCols ? cleanSingleLineText(pRow.parent_conversation_id).toLowerCase() : '';
      }
      return { title: foundTitle, workspace: foundWorkspace };
    };

    for (const id of ids) {
      const row = stmt.get(id);
      if (!row) continue;
      let resolvedTitle = cleanSingleLineText(row.title || row.preview);
      let resolvedWs = hasWorkspaceCol && row.workspace_uris
        ? parseWorkspaceUris(row.workspace_uris)
        : { workspace_name: null, workspace_path: null };

      if (hasLineageCols && (!resolvedTitle || !resolvedWs.workspace_path) && row.parent_conversation_id) {
        const ancestor = resolveAncestorInfo(row.parent_conversation_id);
        if (!resolvedWs.workspace_path && ancestor.workspace.workspace_path) {
          resolvedWs = ancestor.workspace;
        }
        if (!resolvedTitle) {
          const agentName = cleanSingleLineText(row.agent_name);
          if (ancestor.title && agentName) {
            resolvedTitle = `${ancestor.title} · ${agentName}`;
          } else if (agentName) {
            resolvedTitle = `子代理 · ${agentName}`;
          }
        }
      } else if (!resolvedTitle && hasLineageCols) {
        const agentName = cleanSingleLineText(row.agent_name);
        if (agentName) resolvedTitle = `子代理 · ${agentName}`;
      }

      if (resolvedTitle || resolvedWs.workspace_path) {
        out.set(id, {
          title: resolvedTitle || '',
          workspace_name: resolvedWs.workspace_name,
          workspace_path: resolvedWs.workspace_path
        });
      }
    }
  } catch {
    // Summaries DB may be mid-checkpoint or unavailable; fall through safely.
  } finally {
    try { db?.close(); } catch {}
  }
  return out;
}

function cleanUserInputTitle(rawContent) {
  if (typeof rawContent !== 'string' || !rawContent) return '';
  const extracted = rawContent.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/)?.[1] ?? rawContent;
  const trimmed = extracted.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith(BIND_PREFIX)) return '';
  if (/^Error:\s*The stream was interrupted/i.test(trimmed)) return '';
  const firstLine = trimmed
    .split(/\r?\n/)
    .map(l => l.replace(/^#+\s*/, '').trim())
    .find(Boolean) || '';
  if (!firstLine || firstLine.startsWith('`Codex bridge bind ')) return '';
  return firstLine.length <= MAX_FALLBACK_TITLE_CHARS
    ? firstLine
    : `${firstLine.slice(0, MAX_FALLBACK_TITLE_CHARS)}…`;
}

function extractWorkspacesFromUserInfo(rawContent) {
  if (typeof rawContent !== 'string' || !rawContent.includes('Active Workspaces:')) return null;
  const blockMatch = /Active Workspaces:\r?\n((?:-\s+.+\r?\n?)+)/i.exec(rawContent);
  if (!blockMatch) return null;
  const items = blockMatch[1]
    .split(/\r?\n/)
    .map(line => line.replace(/^-\s+/, '').trim())
    .filter(Boolean);
  if (items.length === 0) return null;
  const ws = parseWorkspaceUris(items);
  return ws.workspace_path ? ws : null;
}

function readTranscriptFallbackMetadata(appDataDir, id, { needTitle = true, needWorkspace = true } = {}) {
  const out = { title: '', workspace_name: null, workspace_path: null };
  if (!needTitle && !needWorkspace) return out;

  const logsDir = join(appDataDir, 'brain', id, '.system_generated', 'logs');
  for (const name of ['transcript.jsonl', 'transcript_full.jsonl']) {
    const filePath = join(logsDir, name);
    if (!existsSync(filePath)) continue;
    let fd = null;
    try {
      fd = openSync(filePath, 'r');
      const buf = Buffer.alloc(TRANSCRIPT_HEAD_BYTES);
      const bytesRead = readSync(fd, buf, 0, buf.length, 0);
      if (bytesRead <= 0) continue;
      const lines = buf.subarray(0, bytesRead).toString('utf8').split(/\r?\n/);
      if (bytesRead === buf.length) lines.pop();
      for (const line of lines) {
        if (!line) continue;
        if (needWorkspace && !out.workspace_path && line.includes('Active Workspaces:')) {
          try {
            const step = JSON.parse(line);
            const ws = extractWorkspacesFromUserInfo(step?.content);
            if (ws) {
              out.workspace_name = ws.workspace_name;
              out.workspace_path = ws.workspace_path;
            }
          } catch {}
        }
        if (needTitle && !out.title && line.includes('USER_INPUT')) {
          try {
            const step = JSON.parse(line);
            if (step?.type === 'USER_INPUT') {
              const cleaned = cleanUserInputTitle(step.content);
              if (cleaned) out.title = cleaned;
            }
          } catch {}
        }
        if ((!needTitle || out.title) && (!needWorkspace || out.workspace_path)) {
          return out;
        }
      }
      if (out.title || out.workspace_path) return out;
    } catch {
      // Ignore unreadable transcript files.
    } finally {
      if (fd !== null) {
        try { closeSync(fd); } catch {}
      }
    }
  }
  return out;
}

export function pickDisplayTitle({ title, label } = {}) {
  if (typeof title === 'string' && title.trim()) {
    return title.trim();
  }
  if (typeof label === 'string' && label.trim() && label.trim() !== AUTO_MIGRATION_LABEL) {
    return label.trim();
  }
  return null;
}

export function resolveConversationMetadata(conversationIds, options = {}) {
  const result = new Map();
  if (!conversationIds) return result;

  const appDataDir = resolveAppDataDir(options);
  if (!appDataDir || !existsSync(appDataDir)) return result;

  const uniqueIds = [];
  const seen = new Set();
  for (const rawId of conversationIds) {
    if (typeof rawId !== 'string') continue;
    const clean = rawId.trim().toLowerCase();
    if (!UUID_RE.test(clean) || seen.has(clean)) continue;
    seen.add(clean);
    uniqueIds.push(clean);
  }
  if (uniqueIds.length === 0) return result;

  const nowMs = Date.now();
  const annTitles = new Map();
  const missingForDb = [];

  for (const id of uniqueIds) {
    const annTitle = readAnnotationTitle(appDataDir, id);
    if (annTitle) annTitles.set(id, annTitle);

    const fbKey = `${appDataDir}\0${id}`;
    const cachedFb = fallbackCache.get(fbKey);
    if (cachedFb && nowMs - cachedFb.at < FALLBACK_CACHE_TTL_MS) {
      const finalTitle = annTitle || cachedFb.title || null;
      if (finalTitle || cachedFb.workspace_path) {
        result.set(id, {
          title: finalTitle,
          workspace_name: cachedFb.workspace_name || null,
          workspace_path: cachedFb.workspace_path || null
        });
      }
      continue;
    }
    missingForDb.push(id);
  }

  if (missingForDb.length > 0) {
    const dbMeta = readSummariesDbMetadata(appDataDir, missingForDb);
    for (const id of missingForDb) {
      const annTitle = annTitles.get(id) || '';
      const fromDb = dbMeta.get(id) || { title: '', workspace_name: null, workspace_path: null };
      let fallbackTitle = fromDb.title || '';
      let wsName = fromDb.workspace_name || null;
      let wsPath = fromDb.workspace_path || null;

      if ((!annTitle && !fallbackTitle) || !wsPath) {
        const fromTranscript = readTranscriptFallbackMetadata(appDataDir, id, {
          needTitle: !annTitle && !fallbackTitle,
          needWorkspace: !wsPath
        });
        if (!fallbackTitle && fromTranscript.title) fallbackTitle = fromTranscript.title;
        if (!wsPath && fromTranscript.workspace_path) {
          wsName = fromTranscript.workspace_name;
          wsPath = fromTranscript.workspace_path;
        }
      }

      setBoundedMap(fallbackCache, `${appDataDir}\0${id}`, {
        at: nowMs,
        title: fallbackTitle,
        workspace_name: wsName,
        workspace_path: wsPath
      });

      const finalTitle = annTitle || fallbackTitle || null;
      if (finalTitle || wsPath) {
        result.set(id, {
          title: finalTitle,
          workspace_name: wsName,
          workspace_path: wsPath
        });
      }
    }
  }

  return result;
}

export function resolveConversationTitles(conversationIds, options = {}) {
  const out = new Map();
  const metaMap = resolveConversationMetadata(conversationIds, options);
  for (const [id, meta] of metaMap.entries()) {
    if (meta.title) out.set(id, meta.title);
  }
  return out;
}

export function resolveConversationTitle(conversationId, options = {}) {
  if (typeof conversationId !== 'string' || !UUID_RE.test(conversationId.trim())) {
    return null;
  }
  const clean = conversationId.trim().toLowerCase();
  const map = resolveConversationTitles([clean], options);
  return map.get(clean) || null;
}
