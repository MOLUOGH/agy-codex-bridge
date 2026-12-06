import { spawnSync } from 'node:child_process';
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  readFileSync,
  realpathSync,
  statSync
} from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseTomlSectionHeader, stripMcpServerFromToml } from './codex-config.mjs';
import {
  clearCodexCliCache,
  resolveCodexCliCommand,
  resolveCodexSqliteDir,
  resolveLatestCodexSqliteFile
} from './codex-notify.mjs';
import {
  isSupportedNodeVersion,
  resolveExternalNodeRuntime,
  resolvePaths
} from './paths.mjs';
import { SIDECAR_HEALTHY_SEC } from './store.mjs';
import { resolveAgentApiCommand } from './worker.mjs';

function unescapeTomlBasicStringBody(body, multiline = false) {
  let src = body;
  if (multiline && src.startsWith('\r\n')) src = src.slice(2);
  else if (multiline && src.startsWith('\n')) src = src.slice(1);

  let out = '';
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    const next = src[++i];
    if (next === undefined) break;
    if (multiline && (next === '\n' || next === '\r' || next === ' ' || next === '\t')) {
      while (i < src.length && /[ \t\r\n]/.test(src[i])) i++;
      i--;
      continue;
    }
    switch (next) {
      case 'b': out += '\b'; break;
      case 't': out += '\t'; break;
      case 'n': out += '\n'; break;
      case 'f': out += '\f'; break;
      case 'r': out += '\r'; break;
      case 'e': out += '\x1b'; break;
      case '"': out += '"'; break;
      case '\\': out += '\\'; break;
      case 'x': {
        const hex = src.slice(i + 1, i + 3);
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          out += String.fromCodePoint(parseInt(hex, 16));
          i += 2;
        } else {
          out += next;
        }
        break;
      }
      case 'u': {
        const hex = src.slice(i + 1, i + 5);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          out += String.fromCodePoint(parseInt(hex, 16));
          i += 4;
        } else {
          out += next;
        }
        break;
      }
      case 'U': {
        const hex = src.slice(i + 1, i + 9);
        if (/^[0-9a-fA-F]{8}$/.test(hex)) {
          const cp = parseInt(hex, 16);
          out += cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
          i += 8;
        } else {
          out += next;
        }
        break;
      }
      default:
        out += next;
        break;
    }
  }
  return out;
}

function tokenizeTomlSnippet(src) {
  const tokens = [];
  let i = src.charCodeAt(0) === 0xfeff ? 1 : 0;
  let atLineStart = true;

  while (i < src.length) {
    const ch = src[i];
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      i++;
      continue;
    }
    if (ch === '\n') {
      tokens.push({ type: 'nl' });
      atLineStart = true;
      i++;
      continue;
    }
    if (ch === '#') {
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    if (atLineStart && ch === '[') {
      const lineEnd = src.indexOf('\n', i);
      const rawLine = lineEnd === -1 ? src.slice(i) : src.slice(i, lineEnd);
      const header = parseTomlSectionHeader(rawLine);
      if (header) {
        tokens.push({ type: 'header', parts: header.parts, isArrayTable: header.isArrayTable });
        i = lineEnd === -1 ? src.length : lineEnd;
        atLineStart = false;
        continue;
      }
    }
    atLineStart = false;

    if (src.startsWith('"""', i)) {
      i += 3;
      let body = '';
      while (i < src.length) {
        if (src[i] === '\\') {
          body += src.slice(i, i + 2);
          i += 2;
          continue;
        }
        if (src.startsWith('"""', i)) {
          let quotes = 3;
          while (src[i + quotes] === '"' && quotes < 5) quotes++;
          body += '"'.repeat(quotes - 3);
          i += quotes;
          break;
        }
        body += src[i++];
      }
      tokens.push({ type: 'string', value: unescapeTomlBasicStringBody(body, true) });
      continue;
    }

    if (src.startsWith("'''", i)) {
      i += 3;
      const closeIdx = src.indexOf("'''", i);
      let body = closeIdx === -1 ? src.slice(i) : src.slice(i, closeIdx);
      i = closeIdx === -1 ? src.length : closeIdx + 3;
      if (body.startsWith('\r\n')) body = body.slice(2);
      else if (body.startsWith('\n')) body = body.slice(1);
      tokens.push({ type: 'string', value: body });
      continue;
    }

    if (ch === '"') {
      i++;
      let body = '';
      while (i < src.length && src[i] !== '\n') {
        if (src[i] === '\\') {
          body += src.slice(i, i + 2);
          i += 2;
          continue;
        }
        if (src[i] === '"') {
          i++;
          break;
        }
        body += src[i++];
      }
      tokens.push({ type: 'string', value: unescapeTomlBasicStringBody(body, false) });
      continue;
    }

    if (ch === "'") {
      i++;
      let body = '';
      while (i < src.length && src[i] !== '\n' && src[i] !== "'") {
        body += src[i++];
      }
      if (src[i] === "'") i++;
      tokens.push({ type: 'string', value: body });
      continue;
    }

    if ('[]{}=,.'.includes(ch)) {
      tokens.push({ type: ch });
      i++;
      continue;
    }

    let bare = '';
    while (i < src.length && !/[ \t\r\n#[\]{}=,.'"]/.test(src[i])) {
      bare += src[i++];
    }
    if (bare) tokens.push({ type: 'bare', value: bare });
    else i++;
  }

  return tokens;
}

function resolveTargetCodexBridgeField(fullKeyParts, serverName = 'codex_bridge') {
  if (fullKeyParts.length === 1) return fullKeyParts[0];
  if (fullKeyParts.length === 2 && fullKeyParts[0] === serverName) return fullKeyParts[1];
  if (
    fullKeyParts.length === 3
    && fullKeyParts[0] === 'mcp_servers'
    && fullKeyParts[1] === serverName
  ) {
    return fullKeyParts[2];
  }
  return '';
}

export function parseCodexMcpSectionDetails(sectionText, serverName = 'codex_bridge') {
  const tokens = tokenizeTomlSnippet(String(sectionText || ''));
  let command = '';
  let args = [];
  let currentSection = [];
  let idx = 0;

  const skipNewlines = () => {
    while (idx < tokens.length && tokens[idx].type === 'nl') idx++;
  };

  const readDottedKey = () => {
    const parts = [];
    while (idx < tokens.length) {
      const t = tokens[idx];
      if (t.type === 'bare' || t.type === 'string') {
        parts.push(t.value);
        idx++;
        if (idx < tokens.length && tokens[idx].type === '.') {
          idx++;
          continue;
        }
      }
      break;
    }
    return parts;
  };

  const skipValue = () => {
    skipNewlines();
    if (idx >= tokens.length) return;
    const t = tokens[idx];
    if (t.type === '[') {
      let depth = 1;
      idx++;
      while (idx < tokens.length && depth > 0) {
        if (tokens[idx].type === '[') depth++;
        else if (tokens[idx].type === ']') depth--;
        idx++;
      }
      return;
    }
    if (t.type === '{') {
      let depth = 1;
      idx++;
      while (idx < tokens.length && depth > 0) {
        if (tokens[idx].type === '{') depth++;
        else if (tokens[idx].type === '}') depth--;
        idx++;
      }
      return;
    }
    idx++;
  };

  const readStringArray = () => {
    const list = [];
    if (idx >= tokens.length || tokens[idx].type !== '[') {
      skipValue();
      return list;
    }
    idx++; // consume '['
    while (idx < tokens.length) {
      const t = tokens[idx];
      if (t.type === 'nl' || t.type === ',') {
        idx++;
        continue;
      }
      if (t.type === ']') {
        idx++;
        break;
      }
      if (t.type === 'string') {
        list.push(t.value);
        idx++;
        continue;
      }
      skipValue();
    }
    return list;
  };

  const parseAssignments = (prefixParts, stopAtBrace) => {
    while (idx < tokens.length) {
      const t = tokens[idx];
      if (t.type === 'nl' || t.type === ',') {
        idx++;
        continue;
      }
      if (stopAtBrace && t.type === '}') {
        idx++;
        return;
      }
      if (!stopAtBrace && t.type === 'header') {
        currentSection = t.isArrayTable ? ['__ignored_array_table__'] : t.parts;
        idx++;
        continue;
      }
      const keyParts = readDottedKey();
      if (keyParts.length === 0) {
        idx++;
        continue;
      }
      if (idx >= tokens.length || tokens[idx].type !== '=') {
        continue;
      }
      idx++; // consume '='
      skipNewlines();
      const effectivePrefix = stopAtBrace ? prefixParts : currentSection;
      const fullKey = [...effectivePrefix, ...keyParts];

      if (idx < tokens.length && tokens[idx].type === '{') {
        idx++; // consume '{'
        parseAssignments(fullKey, true);
        continue;
      }

      const field = resolveTargetCodexBridgeField(fullKey, serverName);
      if (field === 'command') {
        if (idx < tokens.length && tokens[idx].type === 'string') {
          command = tokens[idx].value.trim();
          idx++;
        } else {
          skipValue();
        }
      } else if (field === 'args') {
        args = readStringArray();
      } else {
        skipValue();
      }
    }
  };

  parseAssignments([], false);
  return { command, args };
}

function normalizeComparablePath(p, platform = process.platform) {
  const raw = String(p || '').trim();
  if (!raw) return '';
  const fsPath = toFsPath(raw, platform);
  let resolved = (platform === 'win32' || /^[A-Za-z]:[\\/]/.test(fsPath))
    ? fsPath.replaceAll('/', '\\').replace(/\\+$/, '')
    : resolve(fsPath);
  try {
    if (existsSync(resolved)) {
      resolved = realpathSync(resolved);
    }
  } catch {}
  if (platform === 'win32' || /^[A-Za-z]:[\\/]/.test(resolved)) {
    return resolved.replaceAll('/', '\\').replace(/\\+$/, '').toLowerCase();
  }
  return resolved;
}

function toFsPath(p, platform = process.platform) {
  const raw = String(p || '').trim();
  if (!raw) return '';
  if (platform === 'win32' && /^[A-Za-z]:\//.test(raw)) {
    return raw.replaceAll('/', '\\');
  }
  return raw;
}

function isDirectExecutableFile(filePath, platform = process.platform) {
  if (typeof filePath !== 'string' || !filePath.trim()) return false;
  try {
    if (!existsSync(filePath) || !statSync(filePath).isFile()) return false;
    if (platform === 'win32') {
      return /\.(?:exe|com)$/i.test(filePath.trim());
    }
    accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isLaunchableMcpCommandFile(filePath, platform = process.platform) {
  if (typeof filePath !== 'string' || !filePath.trim()) return false;
  try {
    if (!existsSync(filePath) || !statSync(filePath).isFile()) return false;
    if (platform === 'win32') {
      return /\.(?:exe|com|cmd|bat)$/i.test(filePath.trim());
    }
    accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function findCommandOnPath(
  cmdName,
  { platform = process.platform, env = process.env, spawnSyncFn = spawnSync, directExeOnly = false } = {}
) {
  try {
    if (platform === 'win32') {
      const res = spawnSyncFn('where.exe', [cmdName], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 3000,
        env
      });
      if (!res?.error && res?.status === 0 && res.stdout) {
        const lines = String(res.stdout).split(/\r?\n/).map(s => s.trim()).filter(Boolean);
        const directExe = lines.find(l => /\.(?:exe|com)$/i.test(l));
        if (directExe) return directExe;
        if (!directExeOnly) {
          const wrapper = lines.find(l => /\.(?:cmd|bat)$/i.test(l));
          if (wrapper) return wrapper;
        }
      }
      return '';
    }
    const res = spawnSyncFn('sh', ['-c', `command -v ${cmdName} 2>/dev/null || true`], {
      encoding: 'utf8',
      timeout: 3000,
      env
    });
    if (!res?.error && res?.status === 0 && res.stdout) {
      return String(res.stdout).trim().split(/\r?\n/)[0]?.trim() || '';
    }
  } catch {}
  return '';
}

export function runBridgeDoctor(rawOptions = {}) {
  const {
    home = homedir(),
    codexHome,
    codexSqliteHome,
    dbPath,
    agentapi,
    codexCli,
    version = '0.4.0',
    env = process.env,
    platform = process.platform,
    execPath = process.execPath,
    versions = process.versions,
    spawnSyncFn = spawnSync
  } = rawOptions;
  const paths = resolvePaths({
    ...(rawOptions.home !== undefined ? { home } : {}),
    codexHome,
    codexSqliteHome,
    dbPath,
    ...(rawOptions.env !== undefined ? { env } : {})
  });

  const checks = [];

  // 1. Node runtime & built-in node:sqlite
  let sqliteClass = null;
  let sqliteMemOk = false;
  try {
    const mod = process.getBuiltinModule?.('node:sqlite')
      || createRequire(import.meta.url)('node:sqlite');
    sqliteClass = mod?.DatabaseSync || null;
    if (sqliteClass) {
      const mem = new sqliteClass(':memory:');
      const row = mem.prepare('SELECT 1 AS ok').get();
      sqliteMemOk = row?.ok === 1;
      mem.close();
    }
  } catch {}

  let externalRuntime = null;
  let externalRuntimeErr = '';
  try {
    externalRuntime = resolveExternalNodeRuntime({
      platform,
      home: paths.home,
      env,
      execPath,
      versions,
      spawnSyncFn
    });
  } catch (err) {
    externalRuntimeErr = err?.message || String(err);
  }

  const currentNodeSupported = isSupportedNodeVersion(versions?.node);
  if (currentNodeSupported && sqliteMemOk && externalRuntime) {
    const extLabel = externalRuntime.isElectron
      ? `${externalRuntime.command} (Electron-as-Node v${externalRuntime.version})`
      : `${externalRuntime.command} (Node v${externalRuntime.version})`;
    checks.push({
      id: 'node_runtime',
      title: 'Node 运行环境与 node:sqlite',
      status: 'pass',
      summary: `Node v${versions.node} · node:sqlite 正常`,
      detail: `外部 MCP 运行环境: ${extLabel}`
    });
  } else {
    const reasons = [];
    if (!currentNodeSupported) reasons.push(`当前 Node 版本过低 (${versions?.node || 'unknown'} < 22.13)`);
    if (!sqliteMemOk) reasons.push('内置 node:sqlite 不可用');
    if (!externalRuntime) reasons.push(`未能定位外部运行环境: ${externalRuntimeErr}`);
    checks.push({
      id: 'node_runtime',
      title: 'Node 运行环境与 node:sqlite',
      status: 'fail',
      summary: '运行环境自检未通过',
      detail: reasons.join('；')
    });
  }

  // 2. SQLite DB health (strictly read-only: NEVER creates missing DB/directories or mutates job/notification rows)
  let dbHealthy = false;
  let sidecarHealthy = false;
  let sidecarSeenAgo = null;
  if (!sqliteClass) {
    checks.push({
      id: 'sqlite_db',
      title: 'SQLite 状态数据库读写',
      status: 'fail',
      summary: '无法加载 node:sqlite 驱动',
      detail: paths.dbPath
    });
  } else if (!existsSync(paths.dbPath)) {
    let ancestor = dirname(paths.dbPath);
    while (ancestor !== dirname(ancestor) && !existsSync(ancestor)) {
      ancestor = dirname(ancestor);
    }
    let ancestorWritable = false;
    try {
      if (existsSync(ancestor) && statSync(ancestor).isDirectory()) {
        accessSync(ancestor, fsConstants.R_OK | fsConstants.W_OK);
        ancestorWritable = true;
      }
    } catch {}
    if (ancestorWritable) {
      checks.push({
        id: 'sqlite_db',
        title: 'SQLite 状态数据库读写',
        status: 'warn',
        summary: '数据库文件尚未创建（只读自检未生成新文件，首次使用或安装时将自动初始化）',
        detail: paths.dbPath
      });
    } else {
      checks.push({
        id: 'sqlite_db',
        title: 'SQLite 状态数据库读写',
        status: 'fail',
        summary: '数据库父目录不可写或路径无效',
        detail: paths.dbPath
      });
    }
  } else {
    let conn = null;
    try {
      const dbStat = statSync(paths.dbPath);
      if (!dbStat.isFile()) {
        throw new Error('Target path is not a regular file');
      }
      accessSync(paths.dbPath, fsConstants.R_OK | fsConstants.W_OK);
      conn = new sqliteClass(paths.dbPath, { readOnly: true, timeout: 5000 });
      const journalRow = conn.prepare('PRAGMA journal_mode').get();
      const journalMode = String(journalRow?.journal_mode || '').toLowerCase();
      const integrityRow = conn.prepare('PRAGMA quick_check(1)').get();
      const integrityVal = String(Object.values(integrityRow || {})[0] || '').toLowerCase();

      let authCount = 0;
      try {
        const cntRow = conn.prepare('SELECT COUNT(*) AS cnt FROM authorized_conversations').get();
        authCount = Number(cntRow?.cnt || 0);
      } catch {}

      try {
        const seenRow = conn.prepare("SELECT value FROM settings WHERE key = 'sidecar_seen'").get();
        if (seenRow && seenRow.value != null && Number.isFinite(Number(seenRow.value))) {
          const nowSecVal = typeof rawOptions.now === 'function' ? rawOptions.now() : (Date.now() / 1000);
          sidecarSeenAgo = Math.max(0, Number((nowSecVal - Number(seenRow.value)).toFixed(1)));
          sidecarHealthy = sidecarSeenAgo <= SIDECAR_HEALTHY_SEC;
        }
      } catch {}

      conn.close();
      conn = null;

      if (integrityVal && integrityVal !== 'ok') {
        checks.push({
          id: 'sqlite_db',
          title: 'SQLite 状态数据库读写',
          status: 'fail',
          summary: `数据库完整性检查异常 (${integrityVal})`,
          detail: paths.dbPath
        });
      } else {
        dbHealthy = true;
        checks.push({
          id: 'sqlite_db',
          title: 'SQLite 状态数据库读写',
          status: 'pass',
          summary: `只读校验与权限正常 (${journalMode.toUpperCase() || 'WAL'} · 已授权 ${authCount} 个会话)`,
          detail: paths.dbPath
        });
      }
    } catch (err) {
      checks.push({
        id: 'sqlite_db',
        title: 'SQLite 状态数据库读写',
        status: 'fail',
        summary: '数据库只读校验或读写权限检查失败',
        detail: `${paths.dbPath} (${err?.message || err})`
      });
    } finally {
      try { conn?.close(); } catch {}
    }
  }

  // 3. Sidecar heartbeat health
  let runtimePidAlive = false;
  let runtimePid = 0;
  if (existsSync(paths.sidecarRuntimePath)) {
    try {
      const rt = JSON.parse(readFileSync(paths.sidecarRuntimePath, 'utf8'));
      runtimePid = Number(rt?.pid || 0);
      runtimePidAlive = isProcessAlive(runtimePid);
    } catch {}
  }

  if (dbHealthy && sidecarHealthy) {
    const ago = sidecarSeenAgo != null
      ? `${sidecarSeenAgo}s 前`
      : '刚刚';
    checks.push({
      id: 'sidecar_heartbeat',
      title: 'Sidecar 后台服务心跳',
      status: 'pass',
      summary: `在线健康（最近心跳 ${ago}）`,
      detail: runtimePidAlive
        ? `Sidecar 进程运行中 (PID ${runtimePid})`
        : 'Sidecar 心跳活跃'
    });
  } else {
    const seenDesc = sidecarSeenAgo != null
      ? `上次心跳在 ${sidecarSeenAgo}s 前`
      : '尚无心跳记录';
    checks.push({
      id: 'sidecar_heartbeat',
      title: 'Sidecar 后台服务心跳',
      status: 'warn',
      summary: `当前未检测到活跃心跳（${seenDesc}）`,
      detail: '若当前仅在独立终端运行自检属正常现象；使用桥接时请保持 Antigravity 客户端开启并已启用本插件。'
    });
  }

  // 4. Antigravity language_server / agentapi resolution
  const explicitAgentApi = (typeof agentapi === 'string' && agentapi.trim())
    || (typeof env?.ANTIGRAVITY_AGENTAPI_EXE === 'string' && env.ANTIGRAVITY_AGENTAPI_EXE.trim())
    || '';
  const resolvedApi = resolveAgentApiCommand({
    agentapi,
    env,
    platform,
    home: paths.home,
    execPath,
    spawnSyncFn
  });

  if (resolvedApi.file !== 'agentapi') {
    if (isDirectExecutableFile(resolvedApi.file, platform)) {
      const cmdDesc = resolvedApi.prefixArgs.length > 0
        ? `${resolvedApi.file} ${resolvedApi.prefixArgs.join(' ')}`
        : resolvedApi.file;
      checks.push({
        id: 'agentapi',
        title: 'Antigravity 投递通道 (language_server / agentapi)',
        status: 'pass',
        summary: '已定位本地投递可执行文件',
        detail: cmdDesc
      });
    } else {
      const missingOrNotLaunchable = existsSync(resolvedApi.file)
        ? '指定的投递文件不可由系统直接启动（Windows 下需为 .exe/.com 可执行文件）'
        : '指定的投递可执行文件不存在';
      checks.push({
        id: 'agentapi',
        title: 'Antigravity 投递通道 (language_server / agentapi)',
        status: explicitAgentApi ? 'fail' : 'warn',
        summary: missingOrNotLaunchable,
        detail: resolvedApi.file
      });
    }
  } else {
    const onPath = findCommandOnPath('agentapi', { platform, env, spawnSyncFn, directExeOnly: true });
    if (onPath && isDirectExecutableFile(onPath, platform)) {
      checks.push({
        id: 'agentapi',
        title: 'Antigravity 投递通道 (language_server / agentapi)',
        status: 'pass',
        summary: '已在 PATH 中定位 agentapi',
        detail: onPath
      });
    } else {
      checks.push({
        id: 'agentapi',
        title: 'Antigravity 投递通道 (language_server / agentapi)',
        status: 'warn',
        summary: '外部环境暂未探测到 language_server',
        detail: '未在默认目录、运行进程或注册表中找到 Antigravity 安装目录；Sidecar 在客户端内部运行时会自动注入 ANTIGRAVITY_AGENTAPI_EXE。'
      });
    }
  }

  // 5. ~/.codex/config.toml [mcp_servers.codex_bridge] registration match
  if (!existsSync(paths.codexConfigPath)) {
    checks.push({
      id: 'codex_config',
      title: 'Codex MCP 配置 (config.toml)',
      status: 'fail',
      summary: '未找到 ~/.codex/config.toml',
      detail: `缺失文件: ${paths.codexConfigPath}（请重新运行 install.ps1 / install.sh 同步配置）`
    });
  } else {
    try {
      const rawToml = readFileSync(paths.codexConfigPath, 'utf8');
      const stripped = stripMcpServerFromToml(rawToml, 'codex_bridge');
      if (!stripped.hadSection) {
        checks.push({
          id: 'codex_config',
          title: 'Codex MCP 配置 (config.toml)',
          status: 'fail',
          summary: '尚未注册 [mcp_servers.codex_bridge]',
          detail: `${paths.codexConfigPath} 中未包含 codex_bridge 配置段，请重新运行安装器。`
        });
      } else {
        const parsedMcp = parseCodexMcpSectionDetails(stripped.removedSectionText);
        const cmdFs = toFsPath(parsedMcp.command, platform);
        const cmdLooksLikePath = cmdFs.includes('/') || cmdFs.includes('\\');
        const cmdExists = cmdFs
          ? (cmdLooksLikePath
            ? isLaunchableMcpCommandFile(cmdFs, platform)
            : Boolean(findCommandOnPath(cmdFs, { platform, env, spawnSyncFn })))
          : false;
        const scriptArg = parsedMcp.args[0] ? toFsPath(parsedMcp.args[0], platform) : '';
        const hasCodexRoleArgs = parsedMcp.args[1] === 'mcp' && parsedMcp.args[2] === 'codex';
        const scriptExists = Boolean(scriptArg && existsSync(scriptArg));

        if (!parsedMcp.command || !cmdExists) {
          checks.push({
            id: 'codex_config',
            title: 'Codex MCP 配置 (config.toml)',
            status: 'fail',
            summary: 'config.toml 中的运行环境路径无效或已变更',
            detail: `command = ${parsedMcp.command || '(空)'} 不可用，请重新运行安装器刷新路径。`
          });
        } else if (!scriptArg || !scriptExists || !hasCodexRoleArgs) {
          checks.push({
            id: 'codex_config',
            title: 'Codex MCP 配置 (config.toml)',
            status: 'fail',
            summary: 'config.toml 中的桥接脚本参数不完整或文件缺失',
            detail: `args = ${JSON.stringify(parsedMcp.args)}（期望指向存在的 bridge.mjs mcp codex）`
          });
        } else if (
          existsSync(paths.installedBridgeScript)
          && normalizeComparablePath(scriptArg, platform) !== normalizeComparablePath(paths.installedBridgeScript, platform)
        ) {
          checks.push({
            id: 'codex_config',
            title: 'Codex MCP 配置 (config.toml)',
            status: 'warn',
            summary: '已注册但指向另一处桥接脚本副本',
            detail: `当前指向 ${scriptArg}（标准插件路径为 ${paths.installedBridgeScript}）`
          });
        } else {
          checks.push({
            id: 'codex_config',
            title: 'Codex MCP 配置 (config.toml)',
            status: 'pass',
            summary: '[mcp_servers.codex_bridge] 已就绪且路径匹配',
            detail: `${paths.codexConfigPath}（首次安装后请在 Codex 新建一条对话以加载工具）`
          });
        }
      }
    } catch (err) {
      checks.push({
        id: 'codex_config',
        title: 'Codex MCP 配置 (config.toml)',
        status: 'fail',
        summary: '读取 config.toml 失败',
        detail: `${paths.codexConfigPath} (${err?.message || err})`
      });
    }
  }

  // 6. Local codex CLI / Desktop binary discovery
  if (spawnSyncFn === spawnSync) {
    clearCodexCliCache();
  }
  const resolvedCodex = resolveCodexCliCommand({
    codexCli,
    env,
    platform,
    home: paths.home,
    spawnSyncFn
  });
  const codexSqliteDir = resolveCodexSqliteDir({
    codexSqliteHome: paths.codexSqliteHome,
    codexHome: paths.codexHome,
    home: paths.home,
    env
  });
  const stateDbPath = resolveLatestCodexSqliteFile(codexSqliteDir, 'state', 'state_5.sqlite');
  const hasCodexStateDb = Boolean(stateDbPath && existsSync(stateDbPath));
  const codexScriptOk = !resolvedCodex?.prefixArgs?.length || existsSync(resolvedCodex.prefixArgs[0]);

  if (resolvedCodex && isDirectExecutableFile(resolvedCodex.file, platform) && codexScriptOk) {
    const dispBin = resolvedCodex.prefixArgs?.length
      ? `${resolvedCodex.file} ${resolvedCodex.prefixArgs.join(' ')}`
      : resolvedCodex.file;
    checks.push({
      id: 'codex_cli',
      title: '本地 Codex CLI / Desktop 探测',
      status: 'pass',
      summary: `已定位本地 codex 可执行文件${hasCodexStateDb ? '（含本地会话库）' : ''}`,
      detail: dispBin
    });
  } else {
    checks.push({
      id: 'codex_cli',
      title: '本地 Codex CLI / Desktop 探测',
      status: 'warn',
      summary: '未在 PATH 或应用商店目录探测到 codex 可执行文件',
      detail: 'send_task / submit_result 任务派发不受影响；notify_codex 将自动回退为仅保存/MCP 轮询模式 (poll_only)。'
    });
  }

  const summary = {
    pass: checks.filter(c => c.status === 'pass').length,
    warn: checks.filter(c => c.status === 'warn').length,
    fail: checks.filter(c => c.status === 'fail').length,
    total: checks.length
  };
  const overall = summary.fail > 0 ? 'fail' : (summary.warn > 0 ? 'warn' : 'pass');

  return {
    ok: summary.fail === 0,
    overall,
    version,
    checked_at: Math.floor(Date.now() / 1000),
    paths: {
      installDir: paths.installDir,
      dbPath: paths.dbPath,
      codexConfigPath: paths.codexConfigPath
    },
    summary,
    checks
  };
}

export function formatDoctorReportText(report) {
  const iconFor = st => (st === 'pass' ? '[PASS]' : (st === 'warn' ? '[WARN]' : '[FAIL]'));
  const overallText = report.overall === 'pass'
    ? '全部检查项正常'
    : (report.overall === 'warn' ? '核心可用（存在提示项）' : '存在需要修复的配置异常');
  const lines = [
    `Agy Codex Bridge v${report.version} 环境自检 (Doctor) — ${overallText} (${report.summary.pass} 正常 / ${report.summary.warn} 注意 / ${report.summary.fail} 异常)`,
    ''
  ];
  for (const item of report.checks) {
    lines.push(`${iconFor(item.status)} ${item.title}: ${item.summary}`);
    if (item.detail) {
      lines.push(`       ${item.detail}`);
    }
  }
  return `${lines.join('\n')}\n`;
}
