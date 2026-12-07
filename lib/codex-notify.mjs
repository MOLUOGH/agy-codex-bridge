import { execFile, spawnSync } from 'node:child_process';
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  readdirSync,
  readFileSync,
  statSync
} from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const { DatabaseSync } = process.getBuiltinModule?.('node:sqlite')
  || createRequire(import.meta.url)('node:sqlite');

export const DEFAULT_CODEX_QUEUE_TIMEOUT_MS = 12000;
export const MAX_INLINE_CODEX_QUEUE_CHARS = 16000;
export const MAX_WIN32_ESCAPED_QUEUE_CHARS = 24000;
export const QUEUE_DROP_GRACE_SEC = 3;

const QUEUED_STDOUT_RE = /Queued message\s+([0-9a-fA-F-]{8,64})\s+for thread\s+([^\s.]+)/i;
const RESUME_WARNING_RE = /could not resume thread|failed to resume|start a local daemon|specify a server with --remote/i;

let cachedCodexCliKey = null;
let cachedCodexCliResolved = undefined;

export function clearCodexCliCache() {
  cachedCodexCliKey = null;
  cachedCodexCliResolved = undefined;
}

export function resolveCodexSqliteDir({
  codexSqliteHome,
  codexHome,
  home = homedir(),
  env = process.env
} = {}) {
  if (typeof codexSqliteHome === 'string' && codexSqliteHome.trim()) {
    return resolve(codexSqliteHome.trim());
  }
  if (typeof env?.CODEX_SQLITE_HOME === 'string' && env.CODEX_SQLITE_HOME.trim()) {
    return resolve(env.CODEX_SQLITE_HOME.trim());
  }
  if (typeof codexHome === 'string' && codexHome.trim()) {
    return resolve(codexHome.trim());
  }
  if (typeof env?.CODEX_HOME === 'string' && env.CODEX_HOME.trim()) {
    return resolve(env.CODEX_HOME.trim());
  }
  return resolve(join(home, '.codex'));
}

function parseVersionNumbers(text) {
  const m = /OpenAI\.Codex_(\d+(?:\.\d+)*)_/i.exec(String(text || ''));
  if (!m) return [0];
  return m[1].split('.').map(n => Number(n) || 0);
}

function compareVersionArraysDesc(a, b) {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const diff = (b[i] || 0) - (a[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function resolveLatestCodexSqliteFile(codexSqliteDir, prefix, fallbackFileName) {
  if (typeof codexSqliteDir !== 'string' || !codexSqliteDir.trim()) return '';
  const dir = resolve(codexSqliteDir.trim());
  const fallback = join(dir, fallbackFileName);
  if (!existsSync(dir)) return fallback;
  try {
    const escaped = String(prefix).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`^${escaped}_(\\d+)\\.sqlite$`, 'i');
    let bestNum = -1;
    let bestName = '';
    for (const name of readdirSync(dir)) {
      const m = re.exec(name);
      if (!m) continue;
      const num = Number(m[1]);
      if (Number.isSafeInteger(num) && num > bestNum) {
        bestNum = num;
        bestName = name;
      }
    }
    if (bestName) {
      return join(dir, bestName);
    }
  } catch {}
  return fallback;
}

export function estimateWin32QuotedArgLength(rawArg) {
  const arg = String(rawArg ?? '');
  if (arg.length === 0) return 2;
  if (!/[ \t\r\n\v"]/.test(arg)) return arg.length;
  let len = 2;
  let backslashes = 0;
  for (let i = 0; i < arg.length; i++) {
    const ch = arg.charCodeAt(i);
    if (ch === 0x5c) {
      backslashes++;
    } else if (ch === 0x22) {
      len += backslashes * 2 + 2;
      backslashes = 0;
    } else {
      len += backslashes + 1;
      backslashes = 0;
    }
  }
  len += backslashes * 2;
  return len;
}

function sliceWithoutSplittingSurrogatePair(str, maxLen) {
  if (maxLen <= 0) return '';
  if (str.length <= maxLen) return str;
  let end = maxLen;
  const prevCode = str.charCodeAt(end - 1);
  if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
    end--;
  }
  return str.slice(0, end);
}

function isRegularFile(filePath) {
  try {
    return existsSync(filePath) && statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function expandBatchToken(rawToken, wrapperDir, env = process.env) {
  let out = String(rawToken || '').trim();
  if (!out) return '';
  if (process.platform !== 'win32') {
    out = out.replaceAll('\\', '/');
  }
  out = out
    .replace(/%~dp0[\\/]?/gi, () => `${wrapperDir}/`)
    .replace(/%dp0%[\\/]?/gi, () => `${wrapperDir}/`);
  out = out.replace(/%([^%\r\n]+)%/g, (full, name) => {
    const direct = env?.[name];
    if (typeof direct === 'string' && direct) {
      return process.platform !== 'win32' ? direct.replaceAll('\\', '/') : direct;
    }
    const lower = name.toLowerCase();
    for (const [k, v] of Object.entries(env || {})) {
      if (k.toLowerCase() === lower && typeof v === 'string' && v) {
        return process.platform !== 'win32' ? v.replaceAll('\\', '/') : v;
      }
    }
    return full;
  });
  return out;
}

function hasNodeShebang(filePath) {
  try {
    const head = readFileSync(filePath, 'utf8').slice(0, 128);
    const firstLine = head.split(/\r?\n/)[0] || '';
    return /^#!.*\bnode\b/i.test(firstLine);
  } catch {
    return false;
  }
}

export function resolveNpmCodexWrapperToNodeArgs(cmdPath, env = process.env) {
  const dir = dirname(cmdPath);
  const candidates = [
    join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js'),
    join(dir, '..', 'lib', 'node_modules', '@openai', 'codex', 'bin', 'codex.js')
  ];
  for (const jsPath of candidates) {
    if (isRegularFile(jsPath)) {
      return {
        file: process.execPath,
        prefixArgs: [resolve(jsPath)],
        extraEnv: process.versions?.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}
      };
    }
  }

  if (!isRegularFile(cmdPath)) return null;
  try {
    const raw = readFileSync(cmdPath, 'utf8');
    const parsedTokens = [];
    const extlessScriptTokens = [];
    for (const rawLine of raw.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed || /^@?rem(?:\s|$)/i.test(trimmed) || trimmed.startsWith('::')) continue;
      for (const m of trimmed.matchAll(/"([^"\r\n]+\.(?:mjs|cjs|js|exe))"|([^\s"&|<>^]+\.(?:mjs|cjs|js|exe))/gi)) {
        const token = m[1] || m[2] || '';
        if (token) parsedTokens.push(token);
      }
      for (const m of trimmed.matchAll(/"(%(?:~dp0|dp0%)[\\/][^"\r\n]+)"/gi)) {
        if (m[1]) extlessScriptTokens.push(m[1]);
      }
    }
    for (const tok of parsedTokens) {
      const expanded = expandBatchToken(tok, dir, env);
      if (!expanded || /%[^%\r\n]+%/.test(expanded)) continue;
      const targetFull = resolve(dir, expanded);
      if (!isRegularFile(targetFull)) continue;
      if (/\.(?:mjs|cjs|js)$/i.test(targetFull)) {
        return {
          file: process.execPath,
          prefixArgs: [targetFull],
          extraEnv: process.versions?.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}
        };
      }
      if (/\.exe$/i.test(targetFull) && !/[\\/](?:node|iojs|cmd)\.exe$/i.test(targetFull)) {
        return {
          file: targetFull,
          prefixArgs: [],
          extraEnv: {}
        };
      }
    }
    for (const tok of extlessScriptTokens) {
      const expanded = expandBatchToken(tok, dir, env);
      if (!expanded || /%[^%\r\n]+%/.test(expanded)) continue;
      const targetFull = resolve(dir, expanded);
      if (isRegularFile(targetFull) && hasNodeShebang(targetFull)) {
        return {
          file: process.execPath,
          prefixArgs: [targetFull],
          extraEnv: process.versions?.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}
        };
      }
    }
  } catch {}
  return null;
}

export function normalizeCandidateBinary(rawPath, platform = process.platform, env = process.env) {
  if (typeof rawPath !== 'string' || !rawPath.trim() || /[\r\n\0]/.test(rawPath)) {
    return null;
  }
  const full = resolve(rawPath.trim());
  if (/\.(?:mjs|cjs|js)$/i.test(full)) {
    if (!isRegularFile(full)) return null;
    return {
      file: process.execPath,
      prefixArgs: [full],
      extraEnv: process.versions?.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}
    };
  }
  if (platform === 'win32') {
    if (/\.(?:exe|com)$/i.test(full)) {
      return isRegularFile(full) ? { file: full, prefixArgs: [], extraEnv: {} } : null;
    }
    if (/\.(?:cmd|bat)$/i.test(full)) {
      return isRegularFile(full) ? resolveNpmCodexWrapperToNodeArgs(full, env) : null;
    }
    // Reject extensionless POSIX scripts on win32; probe native .exe/.com then .cmd/.bat siblings
    for (const ext of ['.exe', '.com']) {
      const sib = `${full}${ext}`;
      if (isRegularFile(sib)) {
        return { file: sib, prefixArgs: [], extraEnv: {} };
      }
    }
    for (const ext of ['.cmd', '.bat']) {
      const sib = `${full}${ext}`;
      if (isRegularFile(sib)) {
        const wrapped = resolveNpmCodexWrapperToNodeArgs(sib, env);
        if (wrapped) return wrapped;
      }
    }
    return null;
  }

  if (!isRegularFile(full)) return null;
  try {
    accessSync(full, fsConstants.X_OK);
  } catch {
    return null;
  }
  return { file: full, prefixArgs: [], extraEnv: {} };
}

function findWindowsStoreCodexBinary(
  env = process.env,
  spawnSyncFn = spawnSync,
  { fastOnly = false, timeoutMs = 4000 } = {}
) {
  // 1. Fast path via reg.exe (~15ms, works under standard user ACLs where WindowsApps is non-enumerable)
  try {
    const regRes = spawnSyncFn(
      'reg.exe',
      [
        'query',
        'HKCU\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages',
        '/s',
        '/v',
        'PackageRootFolder'
      ],
      { encoding: 'utf8', windowsHide: true, timeout: Math.min(timeoutMs, fastOnly ? 900 : 4000), env }
    );
    if (!regRes.error && regRes.status === 0 && regRes.stdout) {
      const matches = [];
      let currentKey = '';
      for (const rawLine of String(regRes.stdout).split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        if (/^HKEY_/i.test(line)) {
          currentKey = line;
          continue;
        }
        if (/\\OpenAI\.Codex_\d/i.test(currentKey) && /^PackageRootFolder\s+REG_SZ\s+/i.test(line)) {
          const folder = line.replace(/^PackageRootFolder\s+REG_SZ\s+/i, '').trim();
          const exePath = join(folder, 'app', 'resources', 'codex.exe');
          if (folder && existsSync(exePath)) {
            matches.push({ exePath, ver: parseVersionNumbers(currentKey) });
          }
        }
      }
      if (matches.length > 0) {
        matches.sort((a, b) => compareVersionArraysDesc(a.ver, b.ver));
        return matches[0].exePath;
      }
    }
  } catch {}

  if (fastOnly) {
    return '';
  }

  // 2. Fallback via Get-AppxPackage
  try {
    const psRes = spawnSyncFn(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "$__w = New-Object System.IO.StreamWriter([Console]::OpenStandardOutput(), (New-Object System.Text.UTF8Encoding($false))); $__w.AutoFlush = $true; $__p = (Get-AppxPackage -Name 'OpenAI.Codex' -ErrorAction SilentlyContinue | Sort-Object Version -Descending | Select-Object -First 1).InstallLocation; if ($__p) { $__w.WriteLine($__p) }"
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 5000, env }
    );
    if (!psRes.error && psRes.status === 0 && psRes.stdout) {
      const folder = String(psRes.stdout).trim().split(/\r?\n/).pop()?.trim() || '';
      const exePath = folder ? join(folder, 'app', 'resources', 'codex.exe') : '';
      if (exePath && existsSync(exePath)) {
        return exePath;
      }
    }
  } catch {}

  return '';
}

export function resolveCodexCliCommand({
  codexCli,
  env = process.env,
  platform = process.platform,
  home = homedir(),
  spawnSyncFn = spawnSync,
  fastOnly = false
} = {}) {
  if (codexCli === null) return null;
  const rawOverride = typeof codexCli === 'string' && codexCli.trim()
    ? codexCli.trim()
    : (typeof env?.AGY_CODEX_CLI === 'string' && env.AGY_CODEX_CLI.trim()
      ? env.AGY_CODEX_CLI.trim()
      : (typeof env?.AGY_CODEX_CLI_PATH === 'string' && env.AGY_CODEX_CLI_PATH.trim()
        ? env.AGY_CODEX_CLI_PATH.trim()
        : (typeof env?.CODEX_CLI_PATH === 'string' && env.CODEX_CLI_PATH.trim() ? env.CODEX_CLI_PATH.trim() : '')));

  if (rawOverride) {
    if (/^(?:none|disabled|false|off)$/i.test(rawOverride)) {
      return null;
    }
    return normalizeCandidateBinary(rawOverride, platform, env);
  }

  const envPathVal = env?.PATH ?? env?.Path ?? '';
  const cacheKey = `${platform}|${home}|${envPathVal}|${env?.APPDATA || ''}|${env?.LOCALAPPDATA || ''}`;
  if (spawnSyncFn === spawnSync && cachedCodexCliKey === cacheKey && cachedCodexCliResolved !== undefined) {
    return cachedCodexCliResolved;
  }

  let resolved = null;
  if (platform === 'win32') {
    const whereLines = [];
    try {
      const whereRes = spawnSyncFn('where.exe', ['codex'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: fastOnly ? 800 : 4000,
        env
      });
      if (!whereRes.error && whereRes.status === 0 && whereRes.stdout) {
        for (const s of String(whereRes.stdout).split(/\r?\n/)) {
          const trimmed = s.trim();
          if (trimmed) whereLines.push(trimmed);
        }
      }
    } catch {}

    // 1. Prioritize native .exe / .com binaries (PATH native .exe + Windows Store codex.exe) ahead of .cmd wrappers
    const nativeCandidates = [];
    const wrapperCandidates = [];
    for (const line of whereLines) {
      if (/\.(?:exe|com)$/i.test(line)) {
        nativeCandidates.push(line);
      } else if (/\.(?:cmd|bat)$/i.test(line)) {
        wrapperCandidates.push(line);
      } else {
        nativeCandidates.push(`${line}.exe`, `${line}.com`);
        wrapperCandidates.push(line);
      }
    }

    for (const cand of nativeCandidates) {
      const norm = normalizeCandidateBinary(cand, platform, env);
      if (norm) {
        resolved = norm;
        break;
      }
    }

    if (!resolved) {
      const storeExe = findWindowsStoreCodexBinary(env, spawnSyncFn, { fastOnly });
      if (storeExe) {
        resolved = normalizeCandidateBinary(storeExe, platform, env);
      }
    }

    if (!resolved) {
      const appData = env?.APPDATA || join(home, 'AppData', 'Roaming');
      wrapperCandidates.push(join(appData, 'npm', 'codex.cmd'));
      for (const cand of wrapperCandidates) {
        const norm = normalizeCandidateBinary(cand, platform, env);
        if (norm) {
          resolved = norm;
          break;
        }
      }
    }
  } else {
    const candidates = [];
    try {
      const shRes = spawnSyncFn('sh', ['-c', 'command -v codex 2>/dev/null || true'], {
        encoding: 'utf8',
        timeout: fastOnly ? 800 : 4000,
        env
      });
      if (!shRes.error && shRes.status === 0 && shRes.stdout) {
        const found = String(shRes.stdout).trim();
        if (found) candidates.push(found);
      }
    } catch {}
    candidates.push(
      '/Applications/Codex.app/Contents/Resources/codex',
      join(home, 'Applications', 'Codex.app', 'Contents', 'Resources', 'codex'),
      '/opt/homebrew/bin/codex',
      '/usr/local/bin/codex',
      '/usr/bin/codex'
    );
    for (const cand of candidates) {
      const norm = normalizeCandidateBinary(cand, platform);
      if (norm) {
        resolved = norm;
        break;
      }
    }
  }

  if (spawnSyncFn === spawnSync && (resolved || !fastOnly)) {
    cachedCodexCliKey = cacheKey;
    cachedCodexCliResolved = resolved;
  }
  return resolved;
}

export function lookupCodexThreadMetadata(threadRef, { codexSqliteDir } = {}) {
  const ref = typeof threadRef === 'string' ? threadRef.trim() : '';
  if (!ref || !codexSqliteDir) return { found: false };
  const stateDbPath = resolveLatestCodexSqliteFile(codexSqliteDir, 'state', 'state_5.sqlite');
  if (!stateDbPath || !existsSync(stateDbPath)) return { found: false };

  let db;
  try {
    db = new DatabaseSync(stateDbPath, { readOnly: true, timeout: 2500 });
    const row = db.prepare(`
      SELECT id, title, name, cwd, archived, updated_at
      FROM threads
      WHERE id = ? OR lower(id) = lower(?) OR name = ?
      ORDER BY updated_at DESC
      LIMIT 1
    `).get(ref, ref, ref);
    if (!row || !row.id) return { found: false };
    const cleanName = typeof row.name === 'string' && row.name.trim() ? row.name.trim() : null;
    const cleanTitle = typeof row.title === 'string' && row.title.trim() ? row.title.trim() : null;
    const cleanCwd = typeof row.cwd === 'string' && row.cwd.trim() ? row.cwd.trim() : null;
    return {
      found: true,
      id: String(row.id).trim(),
      title: cleanName || cleanTitle || null,
      native_title: cleanTitle,
      name: cleanName,
      cwd: cleanCwd,
      archived: Boolean(row.archived),
      updated_at: Number(row.updated_at || 0) || null
    };
  } catch {
    return { found: false };
  } finally {
    try { db?.close(); } catch {}
  }
}

export function isCodexThreadCurrentlyBusy(threadId, { codexSqliteDir } = {}) {
  const cleanId = typeof threadId === 'string' ? threadId.trim() : '';
  if (!cleanId || !codexSqliteDir) {
    return { busy: false, activeTurnId: null, latestTurnStatus: null };
  }
  const histDbPath = resolveLatestCodexSqliteFile(codexSqliteDir, 'thread_history', 'thread_history_1.sqlite');
  if (!histDbPath || !existsSync(histDbPath)) {
    return { busy: false, activeTurnId: null, latestTurnStatus: null };
  }

  let db;
  try {
    db = new DatabaseSync(histDbPath, { readOnly: true, timeout: 2500 });
    const row = db.prepare(`
      SELECT turn_id, status
      FROM thread_turns
      WHERE thread_id = ?
      ORDER BY rollout_ordinal DESC
      LIMIT 1
    `).get(cleanId);
    const status = typeof row?.status === 'string' ? row.status : null;
    const busy = status === 'inProgress';
    return {
      busy,
      activeTurnId: busy ? (row?.turn_id || null) : null,
      latestTurnStatus: status
    };
  } catch {
    return { busy: false, activeTurnId: null, latestTurnStatus: null };
  } finally {
    try { db?.close(); } catch {}
  }
}

export function formatNotificationForCodexQueue({
  notificationId,
  conversationId,
  conversationTitle,
  title,
  summary,
  message,
  evidencePaths = [],
  maxChars = MAX_INLINE_CODEX_QUEUE_CHARS,
  maxWin32EscapedChars = MAX_WIN32_ESCAPED_QUEUE_CHARS,
  platform = process.platform
}) {
  const headerLines = [
    `Notification from Antigravity via Codex Bridge. Notification ID: ${notificationId}`,
    conversationTitle
      ? `Source Conversation: ${conversationTitle} (${conversationId})`
      : `Source Conversation: ${conversationId}`
  ];
  if (title) {
    headerLines.push(`Title: ${title}`);
  }

  const footer =
    `(Inspect the summary/evidence above. You may call \`get_notification\` or \`ack_notification\` `
    + `on \`codex_bridge\` with \`message_id: "${notificationId}"\` once handled.)`;

  const sections = [
    headerLines.join('\n'),
    `Summary:\n${summary}`
  ];
  if (message && message.trim() && message.trim() !== summary.trim()) {
    sections.push(`Details:\n${message}`);
  }
  if (Array.isArray(evidencePaths) && evidencePaths.length > 0) {
    sections.push(`Evidence Paths:\n${evidencePaths.map(p => `- ${p}`).join('\n')}`);
  }
  sections.push(footer);

  const fullText = sections.join('\n\n');
  const fitsInline = fullText.length <= maxChars
    && (platform !== 'win32' || estimateWin32QuotedArgLength(fullText) <= maxWin32EscapedChars);
  if (fitsInline) {
    return { text: fullText, truncated: false };
  }

  const truncNote =
    `\n\n[Inline queue message truncated (${fullText.length} chars total); `
    + `call \`get_notification\` on \`codex_bridge\` with \`message_id: "${notificationId}"\` for complete untruncated details and evidence paths.]`;
  let hi = Math.min(fullText.length, Math.max(0, maxChars - truncNote.length));
  if (hi === 0 && maxChars > truncNote.length) {
    hi = maxChars - truncNote.length;
  }
  let candidate = `${sliceWithoutSplittingSurrogatePair(fullText, hi)}${truncNote}`;
  if (platform === 'win32' && estimateWin32QuotedArgLength(candidate) > maxWin32EscapedChars) {
    let lo = 0;
    let best = truncNote;
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const trial = `${sliceWithoutSplittingSurrogatePair(fullText, mid)}${truncNote}`;
      if (estimateWin32QuotedArgLength(trial) <= maxWin32EscapedChars) {
        best = trial;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    candidate = best;
  }
  return {
    text: candidate,
    truncated: true
  };
}

export function enqueueCodexNotificationViaCli({
  threadId,
  text,
  cwd,
  codexCli,
  codexHome,
  codexSqliteHome,
  env = process.env,
  timeoutMs = DEFAULT_CODEX_QUEUE_TIMEOUT_MS
}) {
  const resolvedCli = typeof codexCli === 'object' && codexCli?.file
    ? codexCli
    : resolveCodexCliCommand({ codexCli, env });

  if (!resolvedCli) {
    return Promise.resolve({
      cliAvailable: false,
      queued: false,
      wakeAttempted: false,
      wakeSucceeded: false,
      codexQueueId: null,
      resolvedThreadId: null,
      resumeWarning: null,
      error: 'Codex CLI executable not found on this host.'
    });
  }

  const args = [
    ...(resolvedCli.prefixArgs || []),
    'queue',
    '--thread',
    threadId,
    '--message',
    text,
    '--resume'
  ];
  if (typeof cwd === 'string' && cwd.trim() && existsSync(cwd.trim())) {
    args.push('--cd', cwd.trim());
  }

  const childEnv = {
    ...env,
    ...(resolvedCli.extraEnv || {}),
    ...(typeof codexHome === 'string' && codexHome.trim() ? { CODEX_HOME: codexHome.trim() } : {}),
    ...(typeof codexSqliteHome === 'string' && codexSqliteHome.trim() ? { CODEX_SQLITE_HOME: codexSqliteHome.trim() } : {})
  };

  return new Promise(resolvePromise => {
    let settled = false;
    const finish = out => {
      if (settled) return;
      settled = true;
      resolvePromise(out);
    };

    let child;
    try {
      child = execFile(
        resolvedCli.file,
        args,
        {
          env: childEnv,
          encoding: 'utf8',
          windowsHide: true,
          timeout: timeoutMs,
          maxBuffer: 2 * 1024 * 1024
        },
        (error, stdout, stderr) => {
          const outStr = String(stdout || '').trim();
          const errStr = String(stderr || '').trim();

          if (!error) {
            const match = QUEUED_STDOUT_RE.exec(outStr);
            const codexQueueId = match ? match[1].trim() : null;
            const resolvedThreadId = match ? match[2].trim() : threadId;
            const hasResumeWarning = RESUME_WARNING_RE.test(errStr);
            finish({
              cliAvailable: true,
              queued: true,
              wakeAttempted: true,
              wakeSucceeded: !hasResumeWarning,
              codexQueueId,
              resolvedThreadId,
              resumeWarning: hasResumeWarning ? errStr.slice(0, 400) : null,
              error: null
            });
            return;
          }

          if (error.code === 'ENOENT') {
            finish({
              cliAvailable: false,
              queued: false,
              wakeAttempted: false,
              wakeSucceeded: false,
              codexQueueId: null,
              resolvedThreadId: null,
              resumeWarning: null,
              error: 'Codex CLI executable not found on this host.'
            });
            return;
          }

          if (error.killed || error.signal === 'SIGTERM' || error.code === 'ETIMEDOUT') {
            finish({
              cliAvailable: true,
              queued: false,
              wakeAttempted: true,
              wakeSucceeded: false,
              codexQueueId: null,
              resolvedThreadId: null,
              resumeWarning: null,
              error: 'codex queue timed out while enqueueing notification.'
            });
            return;
          }

          const snippet = (errStr || outStr || error.message || String(error)).trim().slice(0, 320);
          finish({
            cliAvailable: true,
            queued: false,
            wakeAttempted: true,
            wakeSucceeded: false,
            codexQueueId: null,
            resolvedThreadId: null,
            resumeWarning: null,
            error: `codex queue failed: ${snippet}`
          });
        }
      );
    } catch (err) {
      const isMissingCli = err?.code === 'ENOENT';
      finish({
        cliAvailable: !isMissingCli,
        queued: false,
        wakeAttempted: !isMissingCli,
        wakeSucceeded: false,
        codexQueueId: null,
        resolvedThreadId: null,
        resumeWarning: null,
        error: `Unable to start codex CLI (${err?.code || err?.message || String(err)}).`
      });
    }
    child?.unref?.();
  });
}

export function createCodexInspectionSession(codexSqliteDir) {
  let queueDb = undefined;
  let queueStmt = null;
  let histDb = undefined;
  let histItemsStmt = null;
  let histTurnStmt = null;

  const getQueueStmt = () => {
    if (queueDb !== undefined) return queueStmt;
    queueDb = null;
    if (!codexSqliteDir) return null;
    const queueDbPath = resolveLatestCodexSqliteFile(codexSqliteDir, 'queue', 'queue_1.sqlite');
    if (!queueDbPath || !existsSync(queueDbPath)) return null;
    try {
      queueDb = new DatabaseSync(queueDbPath, { readOnly: true, timeout: 2500 });
      queueStmt = queueDb.prepare('SELECT payload_json FROM queued_items WHERE id = ?');
    } catch {
      try { queueDb?.close(); } catch {}
      queueDb = null;
      queueStmt = null;
    }
    return queueStmt;
  };

  const getHistStmts = () => {
    if (histDb !== undefined) return histItemsStmt ? { histItemsStmt, histTurnStmt } : null;
    histDb = null;
    if (!codexSqliteDir) return null;
    const histDbPath = resolveLatestCodexSqliteFile(codexSqliteDir, 'thread_history', 'thread_history_1.sqlite');
    if (!histDbPath || !existsSync(histDbPath)) return null;
    try {
      histDb = new DatabaseSync(histDbPath, { readOnly: true, timeout: 2500 });
      histItemsStmt = histDb.prepare(`
        SELECT turn_id, item_id, created_at_ms, item_json
        FROM thread_items
        WHERE thread_id = ? AND item_type = 'userMessage' AND created_at_ms >= ?
        ORDER BY rollout_ordinal DESC
        LIMIT 50
      `);
      histTurnStmt = histDb.prepare(`
        SELECT status, started_at, completed_at
        FROM thread_turns
        WHERE thread_id = ? AND turn_id = ?
      `);
    } catch {
      try { histDb?.close(); } catch {}
      histDb = null;
      histItemsStmt = null;
      histTurnStmt = null;
    }
    return histItemsStmt ? { histItemsStmt, histTurnStmt } : null;
  };

  return {
    getQueueStmt,
    getHistStmts,
    hasHistDbFile: () => {
      if (!codexSqliteDir) return false;
      const p = resolveLatestCodexSqliteFile(codexSqliteDir, 'thread_history', 'thread_history_1.sqlite');
      return Boolean(p && existsSync(p));
    },
    close() {
      try { queueDb?.close(); } catch {}
      try { histDb?.close(); } catch {}
      queueDb = null;
      histDb = null;
      queueStmt = null;
      histItemsStmt = null;
      histTurnStmt = null;
    }
  };
}

export function inspectCodexNotificationDelivery({
  notificationId,
  threadId,
  codexQueueId,
  codexClientId,
  queuePoppedAtSec,
  createdAtSec,
  updatedAtSec,
  codexSqliteDir,
  sharedSession = null,
  nowSec = Date.now() / 1000
}) {
  const cleanThreadId = typeof threadId === 'string' ? threadId.trim() : '';
  if (!cleanThreadId || !codexSqliteDir) {
    return null;
  }

  const ownsSession = !sharedSession;
  const session = sharedSession || createCodexInspectionSession(codexSqliteDir);

  let effectiveClientId = typeof codexClientId === 'string' && codexClientId.trim()
    ? codexClientId.trim()
    : null;
  let queueDbChecked = false;
  let stillInQueue = null;
  let histQueryFailed = false;

  try {
    if (codexQueueId) {
      const qStmt = session.getQueueStmt();
      if (qStmt) {
        try {
          const qRow = qStmt.get(codexQueueId);
          queueDbChecked = true;
          if (qRow) {
            stillInQueue = true;
            if (!effectiveClientId && typeof qRow.payload_json === 'string') {
              try {
                const parsed = JSON.parse(qRow.payload_json);
                const cid = parsed?.UserInput?.client_id || parsed?.client_id || null;
                if (typeof cid === 'string' && cid.trim()) {
                  effectiveClientId = cid.trim();
                }
              } catch {}
            }
          } else {
            stillInQueue = false;
          }
        } catch {
          queueDbChecked = false;
        }
      }
    }

    if (session.hasHistDbFile()) {
      const stmts = session.getHistStmts();
      if (!stmts) {
        histQueryFailed = true;
      } else {
        try {
          const minCreatedMs = Number.isFinite(createdAtSec)
            ? Math.max(0, Math.floor((createdAtSec - 5) * 1000))
            : 0;
          const rows = stmts.histItemsStmt.all(cleanThreadId, minCreatedMs);

          const exactHeaderMarker = notificationId
            ? `Notification from Antigravity via Codex Bridge. Notification ID: ${notificationId}`
            : '';
          const idMarker = notificationId ? `Notification ID: ${notificationId}` : '';
          let matchedItem = null;
          if (effectiveClientId) {
            for (let i = rows.length - 1; i >= 0; i--) {
              const r = rows[i];
              const rawJson = typeof r.item_json === 'string' ? r.item_json : '';
              if (!rawJson || !rawJson.includes(effectiveClientId)) continue;
              try {
                const parsed = JSON.parse(rawJson);
                if (parsed?.clientId === effectiveClientId) {
                  matchedItem = r;
                  break;
                }
              } catch {}
            }
          }
          if (!matchedItem && exactHeaderMarker) {
            for (let i = rows.length - 1; i >= 0; i--) {
              const r = rows[i];
              const rawJson = typeof r.item_json === 'string' ? r.item_json : '';
              if (rawJson && rawJson.includes(exactHeaderMarker)) {
                matchedItem = r;
                break;
              }
            }
          }
          if (!matchedItem && idMarker) {
            for (let i = rows.length - 1; i >= 0; i--) {
              const r = rows[i];
              const rawJson = typeof r.item_json === 'string' ? r.item_json : '';
              if (rawJson && rawJson.includes(idMarker)) {
                matchedItem = r;
                break;
              }
            }
          }

          if (matchedItem) {
            const turnRow = stmts.histTurnStmt.get(cleanThreadId, matchedItem.turn_id);

            const turnStatus = typeof turnRow?.status === 'string' ? turnRow.status : 'inProgress';
            const itemCreatedSec = matchedItem.created_at_ms ? Number(matchedItem.created_at_ms) / 1000 : null;
            const startedAt = Number(turnRow?.started_at) || itemCreatedSec || nowSec;
            const completedAt = Number(turnRow?.completed_at) || null;

            if (turnStatus === 'completed') {
              return {
                state: 'processed_by_codex',
                transportStatus: 'chat_turn_completed',
                turnId: matchedItem.turn_id,
                turnStatus: 'completed',
                deliveredAt: startedAt,
                processedAt: completedAt || nowSec,
                clientId: effectiveClientId,
                stillInQueue: false
              };
            }

            if (turnStatus === 'interrupted' || turnStatus === 'failed') {
              return {
                state: 'delivered_to_chat',
                transportStatus: 'chat_turn_incomplete',
                turnId: matchedItem.turn_id,
                turnStatus,
                deliveredAt: startedAt,
                processedAt: null,
                clientId: effectiveClientId,
                stillInQueue: false
              };
            }

            return {
              state: 'delivered_to_chat',
              transportStatus: 'chat_turn_in_progress',
              turnId: matchedItem.turn_id,
              turnStatus,
              deliveredAt: startedAt,
              processedAt: null,
              clientId: effectiveClientId,
              stillInQueue: false
            };
          }
        } catch {
          histQueryFailed = true;
        }
      }
    }
  } finally {
    if (ownsSession) {
      session.close();
    }
  }

  if (stillInQueue === true) {
    return {
      state: 'saved',
      transportStatus: 'queued_in_codex',
      turnId: null,
      turnStatus: null,
      deliveredAt: null,
      processedAt: null,
      clientId: effectiveClientId,
      stillInQueue: true,
      queuePoppedAt: null
    };
  }

  if (queueDbChecked && stillInQueue === false && !histQueryFailed) {
    const fallbackBaselineSec = Number.isFinite(updatedAtSec)
      ? updatedAtSec
      : (Number.isFinite(createdAtSec) ? createdAtSec : nowSec);
    const effectivePoppedAtSec = queuePoppedAtSec === undefined
      ? fallbackBaselineSec
      : (Number.isFinite(queuePoppedAtSec) && queuePoppedAtSec > 0 ? queuePoppedAtSec : nowSec);
    if ((nowSec - effectivePoppedAtSec) >= QUEUE_DROP_GRACE_SEC) {
      return {
        state: 'saved',
        transportStatus: 'queue_dropped',
        turnId: null,
        turnStatus: null,
        deliveredAt: null,
        processedAt: null,
        clientId: effectiveClientId,
        stillInQueue: false,
        queuePoppedAt: effectivePoppedAtSec
      };
    }
    return {
      state: 'saved',
      transportStatus: 'queued_in_codex',
      turnId: null,
      turnStatus: null,
      deliveredAt: null,
      processedAt: null,
      clientId: effectiveClientId,
      stillInQueue: false,
      queuePoppedAt: effectivePoppedAtSec
    };
  }

  return {
    state: 'saved',
    transportStatus: codexQueueId ? 'queued_in_codex' : 'mailbox_saved',
    turnId: null,
    turnStatus: null,
    deliveredAt: null,
    processedAt: null,
    clientId: effectiveClientId,
    stillInQueue,
    queuePoppedAt: null
  };
}
