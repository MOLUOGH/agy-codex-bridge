import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, win32 as win32Path } from 'node:path';

export const PLUGIN_ID = 'agy-codex-bridge';
export const MIN_NODE_VERSION = [22, 13];

export function inferHomeFromInstalledScript(scriptOrRootPath) {
  if (typeof scriptOrRootPath !== 'string' || !scriptOrRootPath.trim()) return '';
  let cur = resolve(scriptOrRootPath);
  for (let i = 0; i < 6 && cur !== dirname(cur); i++) {
    if (
      basename(cur).toLowerCase() === PLUGIN_ID
      && basename(dirname(cur)).toLowerCase() === 'plugins'
      && basename(dirname(dirname(cur))).toLowerCase() === 'config'
      && basename(dirname(dirname(dirname(cur)))).toLowerCase() === '.gemini'
    ) {
      return dirname(dirname(dirname(dirname(cur))));
    }
    cur = dirname(cur);
  }
  return '';
}

export function parseNodeVersion(raw) {
  const match = String(raw || '').trim().match(/^v?(\d+)\.(\d+)(?:\.(\d+))?/i);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3] || 0)];
}

export function isSupportedNodeVersion(raw) {
  const parsed = parseNodeVersion(raw);
  if (!parsed) return false;
  return parsed[0] > MIN_NODE_VERSION[0]
    || (parsed[0] === MIN_NODE_VERSION[0] && parsed[1] >= MIN_NODE_VERSION[1]);
}

export function hasNonAscii(value) {
  return typeof value === 'string' && /[^\x00-\x7f]/.test(value);
}

export function resolveSidecarAppDataFromExecDir(execDataDir) {
  if (typeof execDataDir !== 'string' || !execDataDir.trim()) return '';
  const initial = resolve(execDataDir.trim());
  for (let d = initial; d !== dirname(d); d = dirname(d)) {
    const base = basename(d).toLowerCase();
    if (base === 'sidecar_data' || base === 'plugin_data') return dirname(d);
  }
  if (existsSync(join(initial, 'annotations')) || existsSync(join(initial, 'conversation_summaries.db'))) {
    return initial;
  }
  return '';
}

export function resolveEnvAntigravityAppRoot(env = process.env) {
  if (typeof env?.ANTIGRAVITY_APP_DATA_DIR === 'string' && env.ANTIGRAVITY_APP_DATA_DIR.trim()) {
    return resolve(env.ANTIGRAVITY_APP_DATA_DIR.trim());
  }
  if (typeof env?.ANTIGRAVITY_SIDECAR_APP_DATA_DIR === 'string' && env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR.trim()) {
    return resolve(env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR.trim());
  }
  const fromExec = resolveSidecarAppDataFromExecDir(env?.ANTIGRAVITY_EXECUTABLE_DATA_DIR);
  if (fromExec) return fromExec;
  return '';
}

export function shouldIgnoreAmbientAntigravityEnv(rawHome, rawEnv) {
  if (typeof rawHome !== 'string' || !rawHome.trim()) return false;
  if (rawEnv !== undefined && rawEnv !== process.env) return false;
  const effectiveEnv = rawEnv || process.env;
  const defaultHome = effectiveEnv?.USERPROFILE || effectiveEnv?.HOME || homedir();
  if (typeof defaultHome !== 'string' || !defaultHome.trim()) return false;
  const a = resolve(rawHome.trim());
  const b = resolve(defaultHome.trim());
  return process.platform === 'win32' ? a.toLowerCase() !== b.toLowerCase() : a !== b;
}

function isMismatchedAmbientDefaultAppRoot(candidateAppRoot, resolvedHome) {
  if (!candidateAppRoot || !resolvedHome) return false;
  const resolvedCand = resolve(candidateAppRoot);
  if (
    basename(resolvedCand).toLowerCase() === 'antigravity'
    && basename(dirname(resolvedCand)).toLowerCase() === '.gemini'
  ) {
    const ownerHome = resolve(dirname(dirname(resolvedCand)));
    return process.platform === 'win32'
      ? ownerHome.toLowerCase() !== resolvedHome.toLowerCase()
      : ownerHome !== resolvedHome;
  }
  return false;
}

function readInstalledReceiptOptions(installDir) {
  if (!installDir) return null;
  const receiptFile = join(installDir, '.agy-install.json');
  if (!existsSync(receiptFile)) return null;
  try {
    const parsed = JSON.parse(readFileSync(receiptFile, 'utf8'));
    return parsed?.options && typeof parsed.options === 'object' ? parsed.options : null;
  } catch {
    return null;
  }
}

export function resolvePaths(rawOptions = {}) {
  const {
    home,
    appDataDir,
    codexHome,
    codexSqliteHome,
    claudeConfigPath,
    dbPath,
    ignoreReceipt = false,
    env = process.env
  } = rawOptions;
  const fallbackHome = env?.USERPROFILE || env?.HOME || homedir();
  const resolvedHome = resolve(typeof home === 'string' && home.trim() ? home.trim() : fallbackHome);
  const usingAmbientEnv = rawOptions.env === undefined || rawOptions.env === process.env;
  const ignoreAmbient = shouldIgnoreAmbientAntigravityEnv(home, rawOptions.env);
  const geminiRoot = join(resolvedHome, '.gemini');
  const configDir = join(geminiRoot, 'config');
  const rawEnvAppRoot = ignoreAmbient ? '' : resolveEnvAntigravityAppRoot(env);
  const envAppRoot = (usingAmbientEnv && isMismatchedAmbientDefaultAppRoot(rawEnvAppRoot, resolvedHome))
    ? ''
    : rawEnvAppRoot;
  const appRoot = typeof appDataDir === 'string' && appDataDir.trim()
    ? resolve(appDataDir.trim())
    : (envAppRoot || join(geminiRoot, 'antigravity'));
  const installDir = join(configDir, 'plugins', PLUGIN_ID);
  const dataDir = join(appRoot, 'plugin_data', PLUGIN_ID);
  const sidecarDataDir = join(appRoot, 'sidecar_data', PLUGIN_ID);
  const receiptOpts = ignoreReceipt ? null : readInstalledReceiptOptions(installDir);
  const receiptCodexHome = typeof receiptOpts?.codexHome === 'string' && receiptOpts.codexHome.trim()
    ? receiptOpts.codexHome.trim()
    : '';
  const receiptDbPath = typeof receiptOpts?.dbPath === 'string' && receiptOpts.dbPath.trim()
    ? receiptOpts.dbPath.trim()
    : '';
  const receiptClaudeConfigPath = typeof receiptOpts?.claudeConfigPath === 'string' && receiptOpts.claudeConfigPath.trim()
    ? receiptOpts.claudeConfigPath.trim()
    : '';

  const rawCodexHome = typeof codexHome === 'string' && codexHome.trim()
    ? codexHome.trim()
    : (!ignoreAmbient && typeof env?.CODEX_HOME === 'string' && env.CODEX_HOME.trim()
      ? env.CODEX_HOME.trim()
      : receiptCodexHome);
  const resolvedCodexHome = resolve(rawCodexHome || join(resolvedHome, '.codex'));

  const rawCodexSqliteHome = typeof codexSqliteHome === 'string' && codexSqliteHome.trim()
    ? codexSqliteHome.trim()
    : (!ignoreAmbient && typeof env?.CODEX_SQLITE_HOME === 'string' && env.CODEX_SQLITE_HOME.trim() ? env.CODEX_SQLITE_HOME.trim() : '');
  const resolvedCodexSqliteHome = resolve(rawCodexSqliteHome || resolvedCodexHome);

  const rawDbPath = typeof dbPath === 'string' && dbPath.trim()
    ? dbPath.trim()
    : (!ignoreAmbient && typeof env?.AGY_CODEX_BRIDGE_DB === 'string' && env.AGY_CODEX_BRIDGE_DB.trim()
      ? env.AGY_CODEX_BRIDGE_DB.trim()
      : receiptDbPath);
  const resolvedDbPath = resolve(rawDbPath || join(dataDir, 'bridge.sqlite3'));

  const rawClaudeConfigPath = typeof claudeConfigPath === 'string' && claudeConfigPath.trim()
    ? claudeConfigPath.trim()
    : (!ignoreAmbient && typeof env?.AGY_CLAUDE_CONFIG === 'string' && env.AGY_CLAUDE_CONFIG.trim()
      ? env.AGY_CLAUDE_CONFIG.trim()
      : (!ignoreAmbient && typeof env?.CLAUDE_CONFIG_DIR === 'string' && env.CLAUDE_CONFIG_DIR.trim()
        ? join(env.CLAUDE_CONFIG_DIR.trim(), '.claude.json')
        : receiptClaudeConfigPath));
  const resolvedClaudeConfigPath = resolve(rawClaudeConfigPath || join(resolvedHome, '.claude.json'));

  return {
    home: resolvedHome,
    geminiRoot,
    configDir,
    appRoot,
    configPath: join(configDir, 'config.json'),
    hooksPath: join(configDir, 'hooks.json'),
    mcpConfigPath: join(configDir, 'mcp_config.json'),
    legacySidecarDir: join(configDir, 'sidecars', 'codex-bridge'),
    installDir,
    installedBridgeScript: join(installDir, 'scripts', 'bridge.mjs'),
    receiptPath: join(installDir, '.agy-install.json'),
    dataDir,
    sidecarDataDir,
    sidecarRuntimePath: join(dataDir, 'sidecar-runtime.json'),
    dbPath: resolvedDbPath,
    codexHome: resolvedCodexHome,
    codexSqliteHome: resolvedCodexSqliteHome,
    codexConfigPath: join(resolvedCodexHome, 'config.toml'),
    claudeConfigPath: resolvedClaudeConfigPath
  };
}

export function buildWindowsCmdBatchInvocation(file, args = [], baseEnv = process.env) {
  if (typeof file !== 'string' || !file.trim() || /["\r\n\0]/.test(file)) {
    throw new Error('Invalid Windows batch script path');
  }
  const batchEnv = {};
  for (const [k, v] of Object.entries(baseEnv || {})) {
    if (v === undefined) continue;
    if (/^_AGY_CMD_(?:FILE|ARG_\d+)$/i.test(k)) continue;
    batchEnv[k] = v;
  }
  batchEnv._AGY_CMD_FILE = file.replace(/(\\+)$/, '$1$1');
  const refs = ['"%_AGY_CMD_FILE%"'];
  for (let i = 0; i < args.length; i++) {
    const raw = String(args[i] ?? '');
    if (/[\r\n\0]/.test(raw)) {
      throw new Error('Invalid control character in Windows batch argument');
    }
    let prepared = raw;
    if (prepared.includes('"')) {
      if (/[&|<>^()%!]/.test(prepared)) {
        throw new Error('Unsafe double-quote combined with cmd.exe metacharacters in Windows batch argument');
      }
      prepared = prepared.replace(/(\\*)"/g, '$1$1\\"');
    }
    prepared = prepared.replace(/(\\+)$/, '$1$1');
    batchEnv[`_AGY_CMD_ARG_${i}`] = prepared;
    refs.push(`"%_AGY_CMD_ARG_${i}%"`);
  }
  const sysRoot = batchEnv.SystemRoot || batchEnv.WINDIR || process.env.SystemRoot || 'C:\\Windows';
  const comSpec = batchEnv.ComSpec
    || batchEnv.COMSPEC
    || process.env.ComSpec
    || win32Path.join(sysRoot, 'System32', 'cmd.exe');
  return {
    comSpec,
    cmdArgs: ['/d', '/v:off', '/s', '/c', `"${refs.join(' ')}"`],
    env: batchEnv
  };
}

function probeNodeCandidate(command, extraEnv = {}, spawnSyncFn = spawnSync) {
  if (typeof command !== 'string' || !command.trim() || /[\r\n\0]/.test(command)) {
    return null;
  }
  const mergedEnv = { ...process.env, ...extraEnv, NODE_NO_WARNINGS: '1', NODE_USE_ENV_PROXY: '0' };
  const probeArgs = ['-p', 'JSON.stringify({v:process.versions.node,e:Boolean(process.versions.electron),p:process.execPath})'];
  let res;
  if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(command)) {
    let spec;
    try {
      spec = buildWindowsCmdBatchInvocation(command, probeArgs, mergedEnv);
    } catch {
      return null;
    }
    res = spawnSyncFn(spec.comSpec, spec.cmdArgs, {
      encoding: 'utf8',
      windowsHide: true,
      windowsVerbatimArguments: true,
      timeout: 5000,
      env: spec.env
    });
  } else {
    res = spawnSyncFn(command, probeArgs, {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000,
      env: mergedEnv
    });
  }
  if (!res || res.error || res.status !== 0) return null;
  const line = String(res.stdout || '').trim().split(/\r?\n/).pop() || '';
  try {
    const info = JSON.parse(line);
    if (!isSupportedNodeVersion(info?.v)) return null;
    return {
      version: info.v,
      isElectron: Boolean(info.e),
      execPath: typeof info.p === 'string' && info.p ? info.p : command
    };
  } catch {
    return null;
  }
}

function findSystemNodeCandidates({ platform = process.platform, env = process.env, spawnSyncFn = spawnSync } = {}) {
  const out = [];
  if (platform === 'win32') {
    const res = spawnSyncFn('where.exe', ['node'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 4000,
      env
    });
    if (!res.error && res.status === 0) {
      for (const line of String(res.stdout || '').split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed && /\.exe$/i.test(trimmed)) out.push(trimmed);
      }
    }
    const pf = env?.ProgramFiles || 'C:\\Program Files';
    out.push(join(pf, 'nodejs', 'node.exe'));
  } else {
    const res = spawnSyncFn('sh', ['-c', 'command -v node 2>/dev/null || true'], {
      encoding: 'utf8',
      timeout: 4000,
      env
    });
    if (!res.error && res.status === 0) {
      const found = String(res.stdout || '').trim();
      if (found) out.push(found);
    }
    for (const std of ['/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node', '/bin/node']) {
      try {
        accessSync(std, fsConstants.X_OK);
        out.push(std);
      } catch {}
    }
  }
  return [...new Set(out)];
}

export function hasSupportedSystemNodeOnPath({
  platform = process.platform,
  env = process.env,
  spawnSyncFn = spawnSync,
  probeFn = probeNodeCandidate
} = {}) {
  let firstOnPath = '';
  try {
    if (platform === 'win32') {
      const res = spawnSyncFn('where.exe', ['node'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 4000,
        env
      });
      if (!res?.error && res?.status === 0 && res.stdout) {
        for (const line of String(res.stdout).split(/\r?\n/)) {
          const trimmed = line.trim();
          if (trimmed && /\.exe$/i.test(trimmed)) {
            firstOnPath = trimmed;
            break;
          }
        }
      }
    } else {
      const res = spawnSyncFn('sh', ['-c', 'command -v node 2>/dev/null || true'], {
        encoding: 'utf8',
        timeout: 4000,
        env
      });
      if (!res?.error && res?.status === 0 && res.stdout) {
        firstOnPath = String(res.stdout).trim().split(/\r?\n/)[0]?.trim() || '';
      }
    }
  } catch {
    return false;
  }
  if (!firstOnPath || !existsSync(firstOnPath)) return false;
  const probed = probeFn(firstOnPath, {}, spawnSyncFn);
  return Boolean(probed && !probed.isElectron && isSupportedNodeVersion(probed.version));
}

function winOrPosixPath(samplePath) {
  const s = String(samplePath || '');
  if (s.includes('\\') || /^[A-Za-z]:/.test(s)) return win32Path;
  return { basename, dirname, join };
}

function cleanQuotedWindowsPath(raw) {
  return String(raw || '').trim().replace(/^"+|"+$/g, '').replace(/[\\/]+$/, '');
}

function expandWindowsEnvVars(raw, env = process.env) {
  return String(raw || '').replace(/%([^%\r\n]+)%/g, (full, name) => {
    const direct = env?.[name];
    if (typeof direct === 'string' && direct) return direct;
    const lower = name.toLowerCase();
    for (const [k, v] of Object.entries(env || {})) {
      if (k.toLowerCase() === lower && typeof v === 'string' && v) return v;
    }
    return full;
  });
}

function addRegistryCandidateEntry(kind, rawValue, { env = process.env, addDir, addExe }) {
  const expanded = expandWindowsEnvVars(rawValue, env).trim();
  if (!expanded) return;
  if (kind === 'dir') {
    const dir = cleanQuotedWindowsPath(expanded);
    if (dir && dir !== '.') {
      const p = winOrPosixPath(dir);
      addDir(dir);
      addExe(p.join(dir, 'Antigravity.exe'));
    }
    return;
  }
  if (kind === 'icon') {
    const strippedIcon = expanded.replace(/,\s*-?\d+\s*$/, '').trim().replace(/^"+|"+$/g, '');
    if (strippedIcon) {
      const p = winOrPosixPath(strippedIcon);
      if (/[\\/]Antigravity\.exe$/i.test(strippedIcon)) {
        addExe(strippedIcon);
        addDir(p.dirname(strippedIcon));
      } else if (/\.exe$/i.test(strippedIcon)) {
        const dir = p.dirname(strippedIcon);
        if (dir && dir !== '.') {
          addDir(dir);
          addExe(p.join(dir, 'Antigravity.exe'));
        }
      }
    }
    return;
  }
  if (kind === 'uninst') {
    const m = /^(?:"([^"]+\.exe)"|([^\r\n"]*?\.exe))(?:\s|$)/i.exec(expanded);
    const uninstExe = (m?.[1] || m?.[2] || '').trim();
    if (uninstExe) {
      const p = winOrPosixPath(uninstExe);
      const dir = p.dirname(uninstExe);
      if (dir && dir !== '.') {
        addDir(dir);
        addExe(p.join(dir, 'Antigravity.exe'));
      }
    }
  }
}

function extractAntigravityExeFromBatchWrapper(cmdPath) {
  if (!cmdPath || !existsSync(cmdPath)) return '';
  try {
    const raw = readFileSync(cmdPath, 'utf8');
    const quoted = /"([^"\r\n]*Antigravity\.exe)"/i.exec(raw);
    if (quoted?.[1]) return quoted[1].trim();
    const bare = /([^\s"\r\n]*Antigravity\.exe)/i.exec(raw);
    return bare?.[1] ? bare[1].trim() : '';
  } catch {
    return '';
  }
}

export function parseWindowsProcessPathsOutput(stdout, env = process.env) {
  const installDirs = [];
  const antigravityExes = [];
  const languageServerExes = [];
  const seenDirs = new Set();
  const seenAgy = new Set();
  const seenLs = new Set();

  const addDir = dir => {
    const clean = cleanQuotedWindowsPath(dir);
    if (!clean || clean === '.') return;
    const key = clean.toLowerCase();
    if (!seenDirs.has(key)) {
      seenDirs.add(key);
      installDirs.push(clean);
    }
  };
  const addExe = exe => {
    const clean = String(exe || '').trim().replace(/^"+|"+$/g, '');
    if (!clean) return;
    const key = clean.toLowerCase();
    if (!seenAgy.has(key)) {
      seenAgy.add(key);
      antigravityExes.push(clean);
    }
  };

  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const rawTrimmed = String(rawLine || '').trim();
    if (!rawTrimmed) continue;
    if (rawTrimmed.startsWith('REG_DIR|')) {
      addRegistryCandidateEntry('dir', rawTrimmed.slice('REG_DIR|'.length), { env, addDir, addExe });
      continue;
    }
    if (rawTrimmed.startsWith('REG_ICON|')) {
      addRegistryCandidateEntry('icon', rawTrimmed.slice('REG_ICON|'.length), { env, addDir, addExe });
      continue;
    }
    if (rawTrimmed.startsWith('REG_UNINST|')) {
      addRegistryCandidateEntry('uninst', rawTrimmed.slice('REG_UNINST|'.length), { env, addDir, addExe });
      continue;
    }
    const trimmed = cleanQuotedWindowsPath(rawTrimmed);
    if (!trimmed) continue;
    const p = winOrPosixPath(trimmed);
    if (/[\\/]Antigravity\.exe$/i.test(trimmed) || /^Antigravity\.exe$/i.test(trimmed)) {
      addExe(trimmed);
      const parent = p.dirname(trimmed);
      if (parent && parent !== '.' && parent !== trimmed) addDir(parent);
    } else if (/[\\/]language_server[^\\/]*\.exe$/i.test(trimmed)) {
      const k = trimmed.toLowerCase();
      if (!seenLs.has(k)) {
        seenLs.add(k);
        languageServerExes.push(trimmed);
      }
      const binDir = p.dirname(trimmed);
      const resDir = binDir ? p.dirname(binDir) : '';
      const appDir = resDir ? p.dirname(resDir) : '';
      if (
        appDir
        && appDir !== resDir
        && p.basename(binDir).toLowerCase() === 'bin'
        && p.basename(resDir).toLowerCase() === 'resources'
      ) {
        addDir(appDir);
      }
    }
  }

  return { installDirs, antigravityExes, languageServerExes };
}

export function parseWindowsUninstallRegistryOutput(stdout, env = process.env) {
  const installDirs = [];
  const antigravityExes = [];
  const seenDirs = new Set();
  const seenExes = new Set();

  const addDir = dir => {
    const clean = cleanQuotedWindowsPath(dir);
    if (!clean || clean === '.') return;
    const key = clean.toLowerCase();
    if (!seenDirs.has(key)) {
      seenDirs.add(key);
      installDirs.push(clean);
    }
  };
  const addExe = exe => {
    const clean = String(exe || '').trim().replace(/^"+|"+$/g, '');
    if (!clean) return;
    const key = clean.toLowerCase();
    if (!seenExes.has(key)) {
      seenExes.add(key);
      antigravityExes.push(clean);
    }
  };

  const blocks = String(stdout || '').split(/\r?\n(?=HKEY_)/i);
  for (const block of blocks) {
    if (!block.trim()) continue;
    const lines = block.split(/\r?\n/);
    const keyHeader = lines[0]?.trim() || '';
    if (!/^HKEY_/i.test(keyHeader)) continue;

    const values = new Map();
    for (let i = 1; i < lines.length; i++) {
      const m = /^\s+(.+?)\s+REG_(?:EXPAND_)?SZ\s+(.+)$/i.exec(lines[i]);
      if (m) {
        values.set(m[1].trim().toLowerCase(), m[2].trim());
      }
    }

    const displayName = values.get('displayname') || '';
    const displayIcon = values.get('displayicon') || '';
    const uninstallString = values.get('uninstallstring') || '';
    const quietUninstallString = values.get('quietuninstallstring') || '';

    const isAntigravity = /antigravity/i.test(keyHeader)
      || /antigravity/i.test(displayName)
      || /antigravity\.exe/i.test(displayIcon)
      || /antigravity/i.test(uninstallString)
      || /antigravity/i.test(quietUninstallString);
    if (!isAntigravity) continue;

    for (const locKey of ['installlocation', 'inno setup: app path']) {
      const loc = values.get(locKey);
      if (loc) addRegistryCandidateEntry('dir', loc, { env, addDir, addExe });
    }

    if (displayIcon) {
      addRegistryCandidateEntry('icon', displayIcon, { env, addDir, addExe });
    }

    for (const uninst of [uninstallString, quietUninstallString]) {
      if (uninst) addRegistryCandidateEntry('uninst', uninst, { env, addDir, addExe });
    }
  }

  return { installDirs, antigravityExes };
}

let cachedWinInstallKey = null;
let cachedWinInstallSlowResult = null;

export function clearWindowsAntigravityDiscoveryCache() {
  cachedWinInstallKey = null;
  cachedWinInstallSlowResult = null;
}

// Writes UTF-8 directly to STD_OUTPUT_HANDLE via StreamWriter (never calls [Console]::OutputEncoding,
// which throws ERROR_INVALID_HANDLE on headless CI/service runners with no attached Win32 console)
// and reads Uninstall hives via Microsoft.Win32.Registry for speed and full UTF-16LE Unicode fidelity.
export const UTF8_WIN_DISCOVERY_PS_COMMAND = [
  '$__w = New-Object System.IO.StreamWriter([Console]::OpenStandardOutput(), (New-Object System.Text.UTF8Encoding($false)))',
  '$__w.AutoFlush = $true',
  "Get-Process -Name 'Antigravity','language_server*' -ErrorAction SilentlyContinue | ForEach-Object { try { if ($_.Path) { $__w.WriteLine($_.Path) } } catch {} }",
  "$__hives = @(@([Microsoft.Win32.Registry]::CurrentUser, 'Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall'), @([Microsoft.Win32.Registry]::LocalMachine, 'Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall'), @([Microsoft.Win32.Registry]::LocalMachine, 'Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall'))",
  "foreach ($__h in $__hives) { try { $__base = $__h[0].OpenSubKey($__h[1]); if (-not $__base) { continue }; try { foreach ($__sn in $__base.GetSubKeyNames()) { try { $__sk = $__base.OpenSubKey($__sn); if (-not $__sk) { continue }; try { $__dn = [string]$__sk.GetValue('DisplayName', ''); $__di = [string]$__sk.GetValue('DisplayIcon', ''); $__us = [string]$__sk.GetValue('UninstallString', ''); $__qu = [string]$__sk.GetValue('QuietUninstallString', ''); if ($__dn -match 'Antigravity' -or $__di -match 'Antigravity\\.exe' -or $__us -match 'Antigravity' -or $__qu -match 'Antigravity' -or $__sn -match 'Antigravity') { foreach ($__d in @([string]$__sk.GetValue('InstallLocation', ''), [string]$__sk.GetValue('Inno Setup: App Path', ''))) { if ($__d) { $__w.WriteLine('REG_DIR|' + $__d) } }; if ($__di) { $__w.WriteLine('REG_ICON|' + $__di) }; foreach ($__u in @($__us, $__qu)) { if ($__u) { $__w.WriteLine('REG_UNINST|' + $__u) } } } } finally { $__sk.Dispose() } } catch {} } } finally { $__base.Dispose() } } catch {} }"
].join('; ');

export function buildWindowsProbeEnv(env = process.env) {
  if (!env || env === process.env || process.platform !== 'win32') return env;
  const merged = { ...env };
  const existingKeys = new Set(Object.keys(merged).map(k => k.toLowerCase()));
  for (const sysKey of ['SystemRoot', 'WINDIR', 'COMSPEC', 'PSModulePath', 'TEMP', 'TMP', 'PATH']) {
    if (!existingKeys.has(sysKey.toLowerCase())) {
      const val = process.env[sysKey] ?? (sysKey === 'PATH' ? process.env.Path : undefined);
      if (typeof val === 'string' && val) {
        merged[sysKey] = val;
      }
    }
  }
  return merged;
}

export function discoverWindowsAntigravityPaths({
  home = homedir(),
  env = process.env,
  execPath = process.execPath,
  spawnSyncFn = spawnSync,
  includeSlowProbes = true
} = {}) {
  const installDirs = [];
  const antigravityExes = [];
  const languageServerExes = [];
  const seenDirs = new Set();
  const seenAgy = new Set();
  const seenLs = new Set();

  const addDir = dir => {
    const clean = cleanQuotedWindowsPath(dir);
    if (!clean || clean === '.') return;
    const key = clean.toLowerCase();
    if (!seenDirs.has(key)) {
      seenDirs.add(key);
      installDirs.push(clean);
    }
  };
  const addAgyExe = exe => {
    const clean = String(exe || '').trim().replace(/^"+|"+$/g, '');
    if (!clean) return;
    const key = clean.toLowerCase();
    if (!seenAgy.has(key)) {
      seenAgy.add(key);
      antigravityExes.push(clean);
    }
  };
  const addLsExe = exe => {
    const clean = String(exe || '').trim().replace(/^"+|"+$/g, '');
    if (!clean) return;
    const key = clean.toLowerCase();
    if (!seenLs.has(key)) {
      seenLs.add(key);
      languageServerExes.push(clean);
    }
  };

  const localAppData = env?.LOCALAPPDATA || join(home, 'AppData', 'Local');
  const appData = env?.APPDATA || join(home, 'AppData', 'Roaming');

  const defaultDir = winOrPosixPath(localAppData).join(localAppData, 'Programs', 'antigravity');
  addDir(defaultDir);
  addAgyExe(winOrPosixPath(defaultDir).join(defaultDir, 'Antigravity.exe'));

  if (typeof execPath === 'string' && /[\\/]Antigravity\.exe$/i.test(execPath.trim())) {
    const cleanExec = execPath.trim();
    addAgyExe(cleanExec);
    addDir(winOrPosixPath(cleanExec).dirname(cleanExec));
  }

  const envAgentApi = typeof env?.ANTIGRAVITY_AGENTAPI_EXE === 'string' ? env.ANTIGRAVITY_AGENTAPI_EXE.trim() : '';
  if (envAgentApi) {
    const parsedEnvLs = parseWindowsProcessPathsOutput(envAgentApi, env);
    for (const d of parsedEnvLs.installDirs) addDir(d);
    for (const l of parsedEnvLs.languageServerExes) addLsExe(l);
  }

  const agyNodeCmd = winOrPosixPath(appData).join(appData, 'Antigravity', 'bin', 'agy-node.cmd');
  const wrapperExe = extractAntigravityExeFromBatchWrapper(agyNodeCmd);
  if (wrapperExe) {
    addAgyExe(wrapperExe);
    addDir(winOrPosixPath(wrapperExe).dirname(wrapperExe));
  }

  if (includeSlowProbes) {
    const cacheKey = `${home}|${localAppData}|${appData}`;
    let slowRes = (spawnSyncFn === spawnSync && cachedWinInstallKey === cacheKey)
      ? cachedWinInstallSlowResult
      : null;

    if (!slowRes) {
      const slowDirs = [];
      const slowAgy = [];
      const slowLs = [];
      let psProbedOk = false;

      // 1. UTF-8 PowerShell probe for running Antigravity.exe / language_server*.exe processes + Uninstall Registry hives
      // (avoids OEM/CP437/CP936 mojibake on non-ASCII custom install directories such as D:\软件\Antigravity)
      const psEnv = spawnSyncFn === spawnSync ? buildWindowsProbeEnv(env) : env;
      try {
        const psRes = spawnSyncFn(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            UTF8_WIN_DISCOVERY_PS_COMMAND
          ],
          { encoding: 'utf8', windowsHide: true, timeout: 8000, env: psEnv }
        );
        if (!psRes?.error && psRes?.status === 0) {
          psProbedOk = true;
          if (psRes.stdout) {
            const parsedProc = parseWindowsProcessPathsOutput(psRes.stdout, env);
            slowDirs.push(...parsedProc.installDirs);
            slowAgy.push(...parsedProc.antigravityExes);
            slowLs.push(...parsedProc.languageServerExes);
          }
        }
      } catch {}

      // 2. Fallback reg.exe query (when PowerShell is unavailable or when a custom spawnSyncFn mock is injected)
      if (!psProbedOk || spawnSyncFn !== spawnSync) {
        const hives = [
          'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
          'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
          'HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall'
        ];
        for (const hive of hives) {
          try {
            const regRes = spawnSyncFn('reg.exe', ['query', hive, '/s'], {
              encoding: 'utf8',
              windowsHide: true,
              timeout: 3500,
              env: psEnv
            });
            if (!regRes?.error && regRes?.status === 0 && regRes.stdout) {
              const parsedReg = parseWindowsUninstallRegistryOutput(regRes.stdout, env);
              slowDirs.push(...parsedReg.installDirs);
              slowAgy.push(...parsedReg.antigravityExes);
            }
          } catch {}
        }
      }

      slowRes = { slowDirs, slowAgy, slowLs };
      if (spawnSyncFn === spawnSync) {
        cachedWinInstallKey = cacheKey;
        cachedWinInstallSlowResult = slowRes;
      }
    }

    for (const exe of slowRes.slowAgy) addAgyExe(exe);
    for (const ls of slowRes.slowLs) addLsExe(ls);
    for (const dir of slowRes.slowDirs) {
      addDir(dir);
      addAgyExe(winOrPosixPath(dir).join(dir, 'Antigravity.exe'));
    }
  }

  return { installDirs, antigravityExes, languageServerExes };
}

function findEmbeddedAntigravityCandidates({
  platform = process.platform,
  home = homedir(),
  env = process.env,
  execPath = process.execPath,
  spawnSyncFn = spawnSync
} = {}) {
  const candidates = [];
  if (platform === 'win32') {
    const appData = env?.APPDATA || join(home, 'AppData', 'Roaming');
    const fast = discoverWindowsAntigravityPaths({
      home,
      env,
      execPath,
      spawnSyncFn,
      includeSlowProbes: false
    });
    const hasExistingFastExe = fast.antigravityExes.some(exe => existsSync(exe));
    const discovered = hasExistingFastExe
      ? fast
      : discoverWindowsAntigravityPaths({
          home,
          env,
          execPath,
          spawnSyncFn,
          includeSlowProbes: true
        });
    for (const exe of discovered.antigravityExes) {
      candidates.push({
        command: exe,
        extraEnv: { ELECTRON_RUN_AS_NODE: '1' }
      });
    }
    candidates.push({
      command: winOrPosixPath(appData).join(appData, 'Antigravity', 'bin', 'agy-node.cmd'),
      extraEnv: {}
    });
  } else if (platform === 'darwin') {
    const userData = env?.ANTIGRAVITY_USER_DATA_DIR || join(home, 'Library', 'Application Support', 'Antigravity');
    candidates.push({ command: join(userData, 'bin', 'agy-node'), extraEnv: {} });
    candidates.push({
      command: '/Applications/Antigravity.app/Contents/MacOS/Electron',
      extraEnv: { ELECTRON_RUN_AS_NODE: '1' }
    });
    candidates.push({
      command: '/Applications/Antigravity.app/Contents/MacOS/Antigravity',
      extraEnv: { ELECTRON_RUN_AS_NODE: '1' }
    });
    candidates.push({
      command: join(home, 'Applications', 'Antigravity.app', 'Contents', 'MacOS', 'Antigravity'),
      extraEnv: { ELECTRON_RUN_AS_NODE: '1' }
    });
    candidates.push({
      command: join(home, 'Applications', 'Antigravity.app', 'Contents', 'MacOS', 'Electron'),
      extraEnv: { ELECTRON_RUN_AS_NODE: '1' }
    });
  } else {
    const configBase = env?.XDG_CONFIG_HOME || join(home, '.config');
    const userData = env?.ANTIGRAVITY_USER_DATA_DIR || join(configBase, 'Antigravity');
    candidates.push({ command: join(userData, 'bin', 'agy-node'), extraEnv: {} });
    candidates.push({ command: '/usr/share/antigravity/antigravity', extraEnv: { ELECTRON_RUN_AS_NODE: '1' } });
    candidates.push({ command: '/opt/Antigravity/antigravity', extraEnv: { ELECTRON_RUN_AS_NODE: '1' } });
    candidates.push({ command: '/opt/antigravity/antigravity', extraEnv: { ELECTRON_RUN_AS_NODE: '1' } });
  }
  return candidates;
}

/**
 * Resolves a concrete executable + env suitable for external processes (such as Codex MCP)
 * where Antigravity's internal `node` alias is not on PATH.
 */
export function resolveExternalNodeRuntime({
  platform = process.platform,
  home = homedir(),
  env = process.env,
  execPath = process.execPath,
  versions = process.versions,
  probeFn = probeNodeCandidate,
  spawnSyncFn = spawnSync
} = {}) {
  // 1. Prefer a standalone system Node.js >= 22.13 when available.
  if (execPath && !versions?.electron && isSupportedNodeVersion(versions?.node)) {
    return {
      command: execPath,
      env: { NODE_NO_WARNINGS: '1', NODE_USE_ENV_PROXY: '0' },
      isElectron: false,
      version: versions.node
    };
  }

  for (const cand of findSystemNodeCandidates({ platform, env, spawnSyncFn })) {
    if (!existsSync(cand)) continue;
    const probed = probeFn(cand, {}, spawnSyncFn);
    if (probed && !probed.isElectron) {
      return {
        command: probed.execPath,
        env: { NODE_NO_WARNINGS: '1', NODE_USE_ENV_PROXY: '0' },
        isElectron: false,
        version: probed.version
      };
    }
  }

  // 2. Fallback to the currently running Electron-as-Node binary (e.g. Antigravity.exe via agy-node.cmd).
  if (execPath && versions?.electron && isSupportedNodeVersion(versions?.node)) {
    return {
      command: execPath,
      env: {
        ELECTRON_RUN_AS_NODE: '1',
        NODE_NO_WARNINGS: '1',
        NODE_USE_ENV_PROXY: '0'
      },
      isElectron: true,
      version: versions.node
    };
  }

  // 3. Probe known Antigravity embedded runtime locations (including Windows custom drive process + Registry fallbacks).
  for (const cand of findEmbeddedAntigravityCandidates({ platform, home, env, execPath, spawnSyncFn })) {
    if (!existsSync(cand.command)) continue;
    const probed = probeFn(cand.command, cand.extraEnv, spawnSyncFn);
    if (probed) {
      // Always prefer the underlying native binary (e.g. Antigravity.exe) over a .cmd wrapper on Windows.
      const useDirectBinary = Boolean(probed.execPath && !/\.(?:cmd|bat)$/i.test(probed.execPath));
      const finalCommand = useDirectBinary ? probed.execPath : cand.command;
      const needElectronFlag = probed.isElectron && useDirectBinary;
      return {
        command: finalCommand,
        env: {
          ...(needElectronFlag ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
          NODE_NO_WARNINGS: '1',
          NODE_USE_ENV_PROXY: '0'
        },
        isElectron: probed.isElectron,
        version: probed.version
      };
    }
  }

  throw new Error(
    'Unable to locate Node.js >= 22.13 or Antigravity built-in runtime (agy-node). '
    + 'Install Node.js 22.13+ or launch Antigravity once first.'
  );
}

export function atomicWriteText(filePath, content, { mode = 0o600 } = {}) {
  let targetPath = filePath;
  let effectiveMode = mode;
  let preserveTargetPermissions = false;

  const lst = lstatSync(filePath, { throwIfNoEntry: false });
  if (lst?.isSymbolicLink()) {
    try {
      targetPath = realpathSync(filePath);
    } catch (err) {
      throw new Error(
        `Target path "${filePath}" is a dangling or unresolvable symbolic link (${err?.code || err?.message || err}); refusing to overwrite symlink.`
      );
    }
    const targetStat = statSync(targetPath, { throwIfNoEntry: false });
    if (targetStat) {
      if (targetStat.isDirectory()) {
        throw new Error(`Target symbolic link "${filePath}" points to a directory "${targetPath}"; refusing to overwrite it.`);
      }
      effectiveMode = (targetStat.mode & 0o777) || mode;
      preserveTargetPermissions = true;
    }
  }

  const dir = dirname(targetPath);
  mkdirSync(dir, { recursive: true });
  const tempPath = join(dir, `.agy-bridge-${randomUUID()}.tmp`);
  try {
    writeFileSync(tempPath, content, { encoding: 'utf8', mode: effectiveMode });
    if (preserveTargetPermissions && process.platform !== 'win32') {
      try { chmodSync(tempPath, effectiveMode); } catch {}
    }
    let lastErr = null;
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        renameSync(tempPath, targetPath);
        return;
      } catch (err) {
        lastErr = err;
        if (!['EPERM', 'EACCES', 'EBUSY'].includes(err?.code)) throw err;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (attempt + 1));
      }
    }
    // Last-resort direct overwrite if a file watcher on Windows prevents rename replacement
    writeFileSync(targetPath, content, { encoding: 'utf8', mode: effectiveMode });
    if (preserveTargetPermissions && process.platform !== 'win32') {
      try { chmodSync(targetPath, effectiveMode); } catch {}
    }
    if (lastErr) {
      try { unlinkSync(tempPath); } catch {}
    }
  } finally {
    if (existsSync(tempPath)) {
      try { unlinkSync(tempPath); } catch {}
    }
  }
}

export function atomicWriteJson(filePath, value, options) {
  atomicWriteText(filePath, `${JSON.stringify(value, null, 2)}\n`, options);
}

export function readJsonObjectOrEmpty(filePath) {
  if (!existsSync(filePath)) return {};
  const raw = readFileSync(filePath, 'utf8');
  if (!raw.trim()) return {};
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Expected JSON object in ${filePath}`);
  }
  return parsed;
}
