import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  rmdirSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  detectClaudeCodeInstalled,
  readClaudeConfigStrict,
  removeClaudeMcpServer,
  upsertClaudeMcpServer
} from './claude-config.mjs';
import { removeCodexMcpConfig, stripMcpServerFromToml, upsertCodexMcpConfig } from './codex-config.mjs';
import {
  PLUGIN_ID,
  atomicWriteJson,
  hasNonAscii,
  hasSupportedSystemNodeOnPath,
  readJsonObjectOrEmpty,
  resolveExternalNodeRuntime,
  resolvePaths,
  shouldIgnoreAmbientAntigravityEnv
} from './paths.mjs';
import {
  getBridgeSettings,
  initializeStore,
  migrateLegacyDatabase,
  updateBridgeSettings
} from './store.mjs';

export const BRIDGE_MCP_PERMISSION_GRANTS = Object.freeze([
  'mcp(agy-codex-bridge_bridge/submit_result)',
  'mcp(agy-codex-bridge_bridge/report_progress)',
  'mcp(agy-codex-bridge_bridge/notify_codex)',
  'mcp(agy-codex-bridge_bridge/get_notification)',
  'mcp(agy-codex-bridge_bridge/get_status)',
  'mcp(agy-codex-bridge_bridge/read_attachment)'
]);

export const COMPAT_MCP_PERMISSION_GRANTS = Object.freeze([
  'mcp(codex_bridge/submit_result)',
  'mcp(codex_bridge/report_progress)',
  'mcp(codex_bridge/notify_codex)',
  'mcp(codex_bridge/get_notification)',
  'mcp(codex_bridge/get_status)',
  'mcp(codex_bridge/read_attachment)'
]);

const FORBIDDEN_STATIC_ASK_CODEX_GRANT_RE = /^mcp\((?:agy[-_]codex[-_]bridge_bridge|codex_bridge)\/(?:ask_codex|\*)\)$/i;
const OWNED_MCP_GRANT_RE = /^mcp\((?:agy[-_]codex[-_]bridge_bridge|codex_bridge)\/[A-Za-z0-9_*-]+\)$/;
const AUTO_ALLOW_PRETOOL_MATCHER =
  'mcp_tool|call_mcp_tool|(?:mcp_)?(?:agy[-_]codex[-_]bridge_bridge|codex_bridge)[/_](?:submit_result|report_progress|notify_codex|get_notification|get_status|read_attachment|ask_codex)';

const PACKAGE_ENTRIES = [
  'assets',
  'CHANGELOG.md',
  'docs/INSTALL_AGENT.md',
  'lib',
  'scripts',
  'sidecars',
  'skills',
  'hooks.json',
  'install.ps1',
  'install.sh',
  'LICENSE',
  'mcp_config.json',
  'package.json',
  'plugin.json',
  'README.md',
  'README_EN.md',
  'uninstall.ps1',
  'uninstall.sh'
];

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function removePathEntrySync(target, st) {
  if (st?.isSymbolicLink()) {
    try {
      unlinkSync(target);
      return;
    } catch {
      try {
        rmdirSync(target);
        return;
      } catch {}
    }
  }
  rmSync(target, { recursive: true, force: true });
}

// Pure libuv recursive copy (lstatSync/mkdirSync/readdirSync/copyFileSync) avoids Node.js 22's
// Windows fs.cpSync std::filesystem::path ANSI codepage (CP1252) bug on non-ASCII paths (#58768).
function copyPathRecursiveSync(src, dst) {
  const st = lstatSync(src);
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing symbolic link in package source: ${src}`);
  }
  let dstStat = null;
  try {
    dstStat = lstatSync(dst);
  } catch {}
  if (st.isDirectory()) {
    if (dstStat && (dstStat.isSymbolicLink() || !dstStat.isDirectory())) {
      removePathEntrySync(dst, dstStat);
    }
    mkdirSync(dst, { recursive: true });
    for (const entry of readdirSync(src)) {
      copyPathRecursiveSync(join(src, entry), join(dst, entry));
    }
    return;
  }
  if (st.isFile()) {
    if (dstStat && (dstStat.isDirectory() || dstStat.isSymbolicLink())) {
      removePathEntrySync(dst, dstStat);
    }
    mkdirSync(dirname(dst), { recursive: true });
    try {
      copyFileSync(src, dst);
    } catch (err) {
      if (err?.code === 'EPERM' || err?.code === 'EACCES') {
        try { chmodSync(dst, 0o666); } catch {}
        copyFileSync(src, dst);
      } else {
        throw err;
      }
    }
    if (process.platform !== 'win32') {
      try { chmodSync(dst, st.mode & 0o777); } catch {}
    }
  }
}

function samePhysicalPath(a, b) {
  if (!existsSync(a) || !existsSync(b)) {
    const normA = process.platform === 'win32' ? resolve(a).toLowerCase() : resolve(a);
    const normB = process.platform === 'win32' ? resolve(b).toLowerCase() : resolve(b);
    return normA === normB;
  }
  const realA = realpathSync(a);
  const realB = realpathSync(b);
  return process.platform === 'win32'
    ? realA.toLowerCase() === realB.toLowerCase()
    : realA === realB;
}

function findLegacyPrototypeDbCandidates(paths) {
  const found = new Set();
  const addFromScriptPath = maybeScript => {
    if (typeof maybeScript !== 'string' || !maybeScript.includes('bridge.py')) return;
    const cleaned = maybeScript.replace(/^"+|"+$/g, '').trim();
    const candidateDb = join(dirname(cleaned), 'bridge.sqlite3');
    if (existsSync(candidateDb)) found.add(resolve(candidateDb));
  };

  // 1. Check ~/.gemini/config/sidecars/codex-bridge/sidecar.json
  const legacySidecarJson = join(paths.legacySidecarDir, 'sidecar.json');
  if (existsSync(legacySidecarJson)) {
    try {
      const sidecar = JSON.parse(readFileSync(legacySidecarJson, 'utf8'));
      for (const arg of sidecar?.args || []) addFromScriptPath(arg);
    } catch {}
  }

  // 2. Check ~/.gemini/config/mcp_config.json
  if (existsSync(paths.mcpConfigPath)) {
    try {
      const mcp = readJsonObjectOrEmpty(paths.mcpConfigPath);
      for (const arg of mcp?.mcpServers?.codex_bridge?.args || []) addFromScriptPath(arg);
    } catch {}
  }

  // 3. Check ~/.gemini/config/hooks.json
  if (existsSync(paths.hooksPath)) {
    try {
      const hooks = readJsonObjectOrEmpty(paths.hooksPath);
      const hookList = hooks?.['codex-bridge-bind']?.PreInvocation || [];
      for (const item of hookList) {
        const cmd = String(item?.command || '');
        const match = /"([^"]*bridge\.py)"|(\S*bridge\.py)/i.exec(cmd);
        addFromScriptPath(match?.[1] || match?.[2] || '');
      }
    } catch {}
  }

  // 4. Check ~/.codex/config.toml [mcp_servers.codex_bridge]
  if (existsSync(paths.codexConfigPath)) {
    try {
      const rawToml = readFileSync(paths.codexConfigPath, 'utf8');
      const stripped = stripMcpServerFromToml(rawToml, 'codex_bridge');
      if (stripped.hadSection) {
        const match = /['"]([^'"]*bridge\.py)['"]/i.exec(stripped.removedSectionText);
        if (match?.[1]) {
          const scriptCand = /^[A-Za-z]:\//.test(match[1])
            ? match[1].replaceAll('/', '\\')
            : match[1];
          addFromScriptPath(scriptCand);
        }
      }
    } catch {}
  }

  return [...found];
}

function collectExpectedPackagePaths(sourceRoot, platform = process.platform) {
  const expected = new Set();
  function addEntry(srcPath, relPrefix) {
    if (!existsSync(srcPath)) return;
    const st = lstatSync(srcPath);
    if (st.isSymbolicLink()) return;
    if (st.isDirectory()) {
      for (const child of readdirSync(srcPath)) {
        addEntry(join(srcPath, child), relPrefix ? `${relPrefix}/${child}` : child);
      }
    } else if (st.isFile()) {
      expected.add(relPrefix.replaceAll('\\', '/'));
    }
  }
  for (const item of PACKAGE_ENTRIES) {
    addEntry(join(sourceRoot, item), item.replaceAll('\\', '/'));
  }
  const hookExt = platform === 'win32' ? 'cmd' : 'sh';
  expected.add(`scripts/bind-hook.${hookExt}`);
  expected.add(`scripts/stop-hook.${hookExt}`);
  expected.add(`scripts/auto-allow-hook.${hookExt}`);
  return expected;
}

function collectInstalledHashes(installDir) {
  const files = [];
  function walk(dir) {
    for (const entry of readdirSync(dir).sort()) {
      if (entry === '.agy-install.json') continue;
      const full = join(dir, entry);
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) throw new Error(`Refusing symbolic link in package: ${full}`);
      if (stat.isDirectory()) {
        walk(full);
      } else if (stat.isFile()) {
        const rel = relative(installDir, full).replaceAll('\\', '/');
        files.push({ path: rel, sha256: sha256(readFileSync(full)) });
      }
    }
  }
  walk(installDir);
  return files;
}

function escapeCmdLiteral(raw) {
  return String(raw).replaceAll('%', '%%');
}

export function renderWindowsHookCmd(scriptFileName, runtime, dbPathOverride = '') {
  const safeScript = escapeCmdLiteral(scriptFileName);
  const lines = [
    '@echo off',
    'setlocal',
    'set "NODE_NO_WARNINGS=1"',
    'set "NODE_USE_ENV_PROXY=0"'
  ];
  if (dbPathOverride && !hasNonAscii(dbPathOverride) && !dbPathOverride.includes('"') && !/[\r\n\0]/.test(dbPathOverride)) {
    lines.push(`set "AGY_CODEX_BRIDGE_DB=${escapeCmdLiteral(dbPathOverride)}"`);
  }
  // If runtime.command is pure ASCII and a direct executable, pin it as primary fast-path
  if (
    runtime?.command
    && !hasNonAscii(runtime.command)
    && !runtime.command.includes('"')
    && !/[\r\n\0]/.test(runtime.command)
    && !/\.(?:cmd|bat)$/i.test(runtime.command)
  ) {
    const escapedRuntime = escapeCmdLiteral(runtime.command);
    lines.push(`if not exist "${escapedRuntime}" goto :try_agentapi`);
    if (runtime.isElectron) {
      lines.push('set "ELECTRON_RUN_AS_NODE=1"');
    }
    lines.push(`"${escapedRuntime}" "%~dp0${safeScript}"`);
    lines.push('exit /b %ERRORLEVEL%');
    lines.push('');
    lines.push(':try_agentapi');
  }
  // Pure-ASCII env-expanded fallbacks work even when %ANTIGRAVITY_AGENTAPI_EXE%/%LOCALAPPDATA%/%APPDATA% contain non-ASCII or '!' characters!
  lines.push(
    'if not defined ANTIGRAVITY_AGENTAPI_EXE goto :try_localappdata',
    'set "AGY_HOOK_ELECTRON_EXE="',
    'for %%I in ("%ANTIGRAVITY_AGENTAPI_EXE%\\..\\..\\..") do (',
    '  if exist "%%~fI\\Antigravity.exe" set "AGY_HOOK_ELECTRON_EXE=%%~fI\\Antigravity.exe"',
    ')',
    'if not defined AGY_HOOK_ELECTRON_EXE goto :try_localappdata',
    'set "ELECTRON_RUN_AS_NODE=1"',
    `"%AGY_HOOK_ELECTRON_EXE%" "%~dp0${safeScript}"`,
    'exit /b %ERRORLEVEL%',
    '',
    ':try_localappdata',
    'if not exist "%LOCALAPPDATA%\\Programs\\antigravity\\Antigravity.exe" goto :try_agynode',
    'set "ELECTRON_RUN_AS_NODE=1"',
    `"%LOCALAPPDATA%\\Programs\\antigravity\\Antigravity.exe" "%~dp0${safeScript}"`,
    'exit /b %ERRORLEVEL%',
    '',
    ':try_agynode',
    'if not exist "%APPDATA%\\Antigravity\\bin\\agy-node.cmd" goto :try_node',
    `call "%APPDATA%\\Antigravity\\bin\\agy-node.cmd" "%~dp0${safeScript}"`,
    'exit /b %ERRORLEVEL%',
    '',
    ':try_node',
    'where node <nul >nul 2>nul',
    'if errorlevel 1 goto :fallback',
    'call node -e "const v=process.versions.node.split(\'.\').map(Number);process.exit(v[0]>22||(v[0]===22&&v[1]>=13)?0:1)" <nul >nul 2>nul',
    'if errorlevel 1 goto :fallback',
    `call node "%~dp0${safeScript}"`,
    'exit /b %ERRORLEVEL%',
    '',
    ':fallback',
    'echo {}',
    'exit /b 0',
    ''
  );
  return lines.join('\r\n');
}

function shSingleQuote(str) {
  return `'${String(str).replaceAll("'", "'\\''")}'`;
}

function renderPosixHookSh(scriptFileName, runtime, dbPathOverride = '') {
  const lines = [
    '#!/bin/sh',
    'set -eu',
    'case "$0" in',
    '  */*) _agy_dir=${0%/*} ;;',
    '  *) _agy_dir=. ;;',
    'esac',
    'script_dir=$(CDPATH=\'\' cd -- "$_agy_dir" && (pwd -W 2>/dev/null || pwd))',
    'export NODE_NO_WARNINGS=1',
    'export NODE_USE_ENV_PROXY=0'
  ];
  if (dbPathOverride && !/[\r\n\0]/.test(dbPathOverride)) {
    lines.push(`export AGY_CODEX_BRIDGE_DB=${shSingleQuote(dbPathOverride)}`);
  }
  if (runtime?.command && !/[\r\n\0]/.test(runtime.command)) {
    const qCmd = shSingleQuote(runtime.command);
    lines.push(`if [ -x ${qCmd} ]; then`);
    if (runtime.isElectron) {
      lines.push('  export ELECTRON_RUN_AS_NODE=1');
    }
    lines.push(`  exec ${qCmd} "$script_dir/${scriptFileName}"`);
    lines.push('fi');
  }
  lines.push(
    'check_node() {',
    '  "$1" -p "Number(process.versions.node.split(\'.\')[0])>22||(Number(process.versions.node.split(\'.\')[0])===22&&Number(process.versions.node.split(\'.\')[1])>=13)" </dev/null 2>/dev/null || true',
    '}',
    'if command -v node >/dev/null 2>&1; then',
    '  cand=$(command -v node)',
    '  if [ "$(check_node "$cand")" = "true" ]; then',
    `    exec "$cand" "$script_dir/${scriptFileName}"`,
    '  fi',
    'fi',
    'case "$(uname -s)" in',
    '  Darwin)',
    '    for emb in \\',
    '      "${ANTIGRAVITY_USER_DATA_DIR:-$HOME/Library/Application Support/Antigravity}/bin/agy-node" \\',
    '      "/Applications/Antigravity.app/Contents/MacOS/Antigravity" \\',
    '      "/Applications/Antigravity.app/Contents/MacOS/Electron" \\',
    '      "$HOME/Applications/Antigravity.app/Contents/MacOS/Antigravity" \\',
    '      "$HOME/Applications/Antigravity.app/Contents/MacOS/Electron"',
    '    do',
    '      if [ -x "$emb" ]; then',
    '        case "$emb" in',
    '          */agy-node)',
    '            if [ "$(check_node "$emb")" = "true" ]; then',
    `              exec "$emb" "$script_dir/${scriptFileName}"`,
    '            fi',
    '            ;;',
    '          *)',
    '            if [ "$(ELECTRON_RUN_AS_NODE=1 check_node "$emb")" = "true" ]; then',
    '              export ELECTRON_RUN_AS_NODE=1',
    `              exec "$emb" "$script_dir/${scriptFileName}"`,
    '            fi',
    '            ;;',
    '        esac',
    '      fi',
    '    done',
    '    ;;',
    '  *)',
    '    for emb in \\',
    '      "${ANTIGRAVITY_USER_DATA_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/Antigravity}/bin/agy-node" \\',
    '      "/usr/share/antigravity/antigravity" \\',
    '      "/opt/Antigravity/antigravity" \\',
    '      "/opt/antigravity/antigravity"',
    '    do',
    '      if [ -x "$emb" ]; then',
    '        case "$emb" in',
    '          */agy-node)',
    '            if [ "$(check_node "$emb")" = "true" ]; then',
    `              exec "$emb" "$script_dir/${scriptFileName}"`,
    '            fi',
    '            ;;',
    '          *)',
    '            if [ "$(ELECTRON_RUN_AS_NODE=1 check_node "$emb")" = "true" ]; then',
    '              export ELECTRON_RUN_AS_NODE=1',
    `              exec "$emb" "$script_dir/${scriptFileName}"`,
    '            fi',
    '            ;;',
    '        esac',
    '      fi',
    '    done',
    '    ;;',
    'esac',
    "printf '{}\\n'",
    ''
  );
  return lines.join('\n');
}

function configureInstalledHookEntrypoint(
  installDir,
  runtime,
  platform = process.platform,
  dbPathOverride = '',
  autoAllowMcp = true
) {
  const hooksJsonPath = join(installDir, 'hooks.json');
  const bindHookCommand = platform === 'win32'
    ? '.\\scripts\\bind-hook.cmd'
    : 'sh ./scripts/bind-hook.sh';
  const stopHookCommand = platform === 'win32'
    ? '.\\scripts\\stop-hook.cmd'
    : 'sh ./scripts/stop-hook.sh';
  const autoAllowHookCommand = platform === 'win32'
    ? '.\\scripts\\auto-allow-hook.cmd'
    : 'sh ./scripts/auto-allow-hook.sh';

  if (existsSync(hooksJsonPath)) {
    const hooks = JSON.parse(readFileSync(hooksJsonPath, 'utf8'));
    const entry = hooks?.['agy-codex-bridge-bind'];
    if (entry) {
      if (entry.PreInvocation?.[0]) {
        entry.PreInvocation[0].command = bindHookCommand;
      }
      if (entry.Stop?.[0]) {
        entry.Stop[0].command = stopHookCommand;
      }
    }
    const autoAllowEntry = hooks?.['agy-codex-bridge-auto-allow'];
    if (autoAllowEntry && typeof autoAllowEntry === 'object') {
      autoAllowEntry.enabled = Boolean(autoAllowMcp);
      if (autoAllowEntry.PreToolUse?.[0]) {
        autoAllowEntry.PreToolUse[0].matcher = AUTO_ALLOW_PRETOOL_MATCHER;
        if (autoAllowEntry.PreToolUse[0].hooks?.[0]) {
          autoAllowEntry.PreToolUse[0].hooks[0].command = autoAllowHookCommand;
        }
      }
    }
    writeFileSync(hooksJsonPath, `${JSON.stringify(hooks, null, 2)}\n`, 'utf8');
  }

  mkdirSync(join(installDir, 'scripts'), { recursive: true });
  if (platform === 'win32') {
    writeFileSync(
      join(installDir, 'scripts', 'bind-hook.cmd'),
      renderWindowsHookCmd('bind-hook.mjs', runtime, dbPathOverride),
      'ascii'
    );
    writeFileSync(
      join(installDir, 'scripts', 'stop-hook.cmd'),
      renderWindowsHookCmd('stop-hook.mjs', runtime, dbPathOverride),
      'ascii'
    );
    writeFileSync(
      join(installDir, 'scripts', 'auto-allow-hook.cmd'),
      renderWindowsHookCmd('auto-allow-hook.mjs', runtime, dbPathOverride),
      'ascii'
    );
  } else {
    writeFileSync(
      join(installDir, 'scripts', 'bind-hook.sh'),
      renderPosixHookSh('bind-hook.mjs', runtime, dbPathOverride),
      'utf8'
    );
    writeFileSync(
      join(installDir, 'scripts', 'stop-hook.sh'),
      renderPosixHookSh('stop-hook.mjs', runtime, dbPathOverride),
      'utf8'
    );
    writeFileSync(
      join(installDir, 'scripts', 'auto-allow-hook.sh'),
      renderPosixHookSh('auto-allow-hook.mjs', runtime, dbPathOverride),
      'utf8'
    );
    for (const rel of [
      'install.sh',
      'uninstall.sh',
      join('scripts', 'bind-hook.sh'),
      join('scripts', 'stop-hook.sh'),
      join('scripts', 'auto-allow-hook.sh')
    ]) {
      const target = join(installDir, rel);
      if (existsSync(target)) {
        try { chmodSync(target, 0o755); } catch {}
      }
    }
  }
}

function maybePinPluginRuntimeCommands(
  installDir,
  runtime,
  paths,
  env = process.env,
  platform = process.platform,
  { spawnSyncFn, probeFn, customDbPath = '' } = {}
) {
  const canPinCommand = Boolean(runtime?.command && !/\.(?:cmd|bat)$/i.test(runtime.command));
  const isWinNonAscii = canPinCommand && platform === 'win32' && Boolean(
    hasNonAscii(paths.home)
    || hasNonAscii(env?.APPDATA || '')
    || hasNonAscii(env?.LOCALAPPDATA || '')
    || hasNonAscii(runtime.command || '')
  );
  const pathNodeSupported = canPinCommand
    ? hasSupportedSystemNodeOnPath({
        platform,
        env,
        ...(spawnSyncFn ? { spawnSyncFn } : {}),
        ...(probeFn ? { probeFn } : {})
      })
    : true;
  const shouldPin = canPinCommand && (isWinNonAscii || Boolean(runtime.isElectron) || !pathNodeSupported);
  if (!shouldPin && !customDbPath) {
    return { patchedNonAscii: false, pinnedRuntimeCommand: false };
  }

  const extraDbEnv = customDbPath ? { AGY_CODEX_BRIDGE_DB: customDbPath } : {};

  const sidecarJsonPath = join(installDir, 'sidecars', 'bridge', 'sidecar.json');
  if (existsSync(sidecarJsonPath)) {
    const sidecar = JSON.parse(readFileSync(sidecarJsonPath, 'utf8'));
    if (shouldPin) {
      sidecar.command = runtime.command;
    }
    sidecar.env = {
      ...(sidecar.env || {}),
      ...(shouldPin ? (runtime.env || {}) : {}),
      ...extraDbEnv
    };
    writeFileSync(sidecarJsonPath, `${JSON.stringify(sidecar, null, 2)}\n`, 'utf8');
  }

  const mcpJsonPath = join(installDir, 'mcp_config.json');
  if (existsSync(mcpJsonPath)) {
    const mcp = JSON.parse(readFileSync(mcpJsonPath, 'utf8'));
    if (mcp?.mcpServers?.bridge) {
      if (shouldPin) {
        mcp.mcpServers.bridge.command = runtime.command;
      }
      mcp.mcpServers.bridge.env = {
        ...(mcp.mcpServers.bridge.env || {}),
        ...(shouldPin ? (runtime.env || {}) : {}),
        ...extraDbEnv
      };
      writeFileSync(mcpJsonPath, `${JSON.stringify(mcp, null, 2)}\n`, 'utf8');
    }
  }
  return { patchedNonAscii: isWinNonAscii, pinnedRuntimeCommand: shouldPin };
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

export function verifySidecarProcessIdentity(
  pid,
  info = {},
  { platform = process.platform, env = process.env, spawnSyncFn = spawnSync } = {}
) {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) {
    return false;
  }
  const recordedStartedAt = Number(info?.startedAt || 0);
  const rawRecordedScript = typeof info?.script === 'string' ? info.script.trim() : '';
  const normRecordedScript = (rawRecordedScript.includes('/') || rawRecordedScript.includes('\\'))
    ? rawRecordedScript.replaceAll('\\', '/').toLowerCase()
    : '';

  const matchesStartTime = (procStartMs, toleranceMs = 30_000) => {
    if (
      Number.isFinite(procStartMs)
      && procStartMs > 0
      && Number.isFinite(recordedStartedAt)
      && recordedStartedAt > 0
    ) {
      return Math.abs(procStartMs - recordedStartedAt) <= toleranceMs;
    }
    return null;
  };

  const matchesSidecarCommandLine = cmdLine => {
    const norm = String(cmdLine || '').replaceAll('\\', '/').toLowerCase().trim();
    if (!norm) return false;
    if (normRecordedScript && norm.includes(normRecordedScript)) {
      return true;
    }
    if (norm.includes('sidecars/bridge/main.mjs')) {
      return true;
    }
    if (norm.includes('agy-codex-bridge')) {
      return norm.includes('/main.mjs')
        || norm.endsWith('main.mjs')
        || /(?:^|\s)main\.mjs(?:\s|["']|$)/.test(norm)
        || (norm.includes('bridge.mjs') && /\bsidecar\b/.test(norm));
    }
    return false;
  };

  const matchesRuntimeBinary = text => /(?:^|[\\/\s"'])(?:node|antigravity|electron|agy-node)(?:\.exe|\.cmd)?(?=$|[\\/\s"'])|agy-codex-bridge/i.test(String(text || ''));
  const isStandaloneNodeOnly = text =>
    /(?:^|[\\/\s"'])node(?:\.exe)?(?=$|[\\/\s"'])/i.test(String(text || ''))
    && !/(?:antigravity|electron)/i.test(String(text || ''));

  if (platform === 'win32') {
    try {
      const psCmd = [
        '$__w = New-Object System.IO.StreamWriter([Console]::OpenStandardOutput(), (New-Object System.Text.UTF8Encoding($false)))',
        '$__w.AutoFlush = $true',
        `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue`,
        '$c = $null',
        `try { $c = ([wmisearcher]"SELECT Name, ExecutablePath, CommandLine, CreationDate FROM Win32_Process WHERE ProcessId = ${pid}").Get() | Select-Object -First 1 } catch { try { $c = Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}' -ErrorAction SilentlyContinue } catch {} }`,
        "if (-not $c -and -not $p) { $__w.WriteLine('NOT_FOUND'); exit 0 }",
        "$name = if ($c -and $c.Name) { [string]$c.Name } elseif ($p) { [string]$p.ProcessName } else { '' }",
        "$exe = if ($c -and $c.ExecutablePath) { [string]$c.ExecutablePath } elseif ($p) { try { [string]$p.Path } catch { '' } } else { '' }",
        "$cmd = if ($c -and $c.CommandLine) { [string]$c.CommandLine } else { '' }",
        '$st = $null',
        'try { if ($p -and $p.StartTime) { $st = ([DateTimeOffset]$p.StartTime).ToUnixTimeMilliseconds() } elseif ($c -and $c.CreationDate) { $st = ([System.Management.ManagementDateTimeConverter]::ToDateTime([string]$c.CreationDate) | ForEach-Object { ([DateTimeOffset]$_).ToUnixTimeMilliseconds() }) } } catch {}',
        '$__w.WriteLine(([ordered]@{ name = $name; exe = $exe; cmd = $cmd; startMs = $st } | ConvertTo-Json -Compress))'
      ].join('; ');

      const psRes = spawnSyncFn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', psCmd],
        { encoding: 'utf8', windowsHide: true, timeout: 20000, env }
      );
      if (!psRes?.error && psRes?.status === 0 && psRes.stdout) {
        const rawOut = String(psRes.stdout).trim();
        if (!rawOut || rawOut === 'NOT_FOUND') return false;

        let name = '';
        let exe = '';
        let cmd = '';
        let startMs = NaN;
        const lastLine = rawOut.split(/\r?\n/).map(l => l.trim()).filter(Boolean).pop() || '';
        if (lastLine === 'NOT_FOUND') return false;
        if (lastLine.startsWith('{')) {
          const parsed = JSON.parse(lastLine);
          name = String(parsed?.name || '');
          exe = String(parsed?.exe || '');
          cmd = String(parsed?.cmd || '');
          startMs = parsed?.startMs != null ? Number(parsed.startMs) : NaN;
        } else {
          for (const line of rawOut.split(/\r?\n/).map(l => l.trim()).filter(Boolean)) {
            if (line.startsWith('NAME=')) name = line.slice(5);
            else if (line.startsWith('EXE=')) exe = line.slice(4);
            else if (line.startsWith('CMD=')) cmd = line.slice(4);
            else if (line.startsWith('START=')) startMs = Number(line.slice(6));
          }
        }

        const timeMatch = matchesStartTime(startMs);
        if (timeMatch === false) return false;

        const binDesc = `${exe} ${name}`.trim();
        if (binDesc && !matchesRuntimeBinary(binDesc)) {
          return false;
        }
        if (cmd.trim()) {
          return matchesSidecarCommandLine(cmd);
        }
        // Never kill an Antigravity/Electron IDE process without positive CommandLine confirmation;
        // only fall back for standalone node.exe within a tight 10s start-time window when WMI is unavailable.
        return Boolean(binDesc && isStandaloneNodeOnly(binDesc) && matchesStartTime(startMs, 10_000) === true);
      }
    } catch {}
    return false;
  }

  // POSIX: check /proc/<pid>/cmdline on Linux first when using real spawnSync, then fall back to ps
  // (Pass separate `-o comm= -o args=` flags because BSD/macOS `ps` treats `,args=` after `comm=` as a custom header!)
  if (spawnSyncFn === spawnSync) {
    const procCmdlinePath = `/proc/${pid}/cmdline`;
    if (existsSync(procCmdlinePath)) {
      try {
        const rawCmd = readFileSync(procCmdlinePath, 'utf8').replaceAll('\0', ' ').trim();
        if (!rawCmd) return false;
        return matchesRuntimeBinary(rawCmd) && matchesSidecarCommandLine(rawCmd);
      } catch {}
    }
  }

  try {
    const psRes = spawnSyncFn(
      'ps',
      ['-p', String(pid), '-o', 'comm=', '-o', 'args='],
      { encoding: 'utf8', timeout: 3000, env }
    );
    if (!psRes?.error && psRes?.status === 0 && psRes.stdout) {
      const out = String(psRes.stdout).trim();
      if (!out) return false;
      return matchesRuntimeBinary(out) && matchesSidecarCommandLine(out);
    }
  } catch {}
  return false;
}

export async function stopRecordedSidecarProcess(
  paths,
  { platform = process.platform, env = process.env, spawnSyncFn = spawnSync } = {}
) {
  if (!paths.sidecarRuntimePath || !existsSync(paths.sidecarRuntimePath)) {
    return false;
  }
  let info = {};
  let pid = 0;
  try {
    info = JSON.parse(readFileSync(paths.sidecarRuntimePath, 'utf8')) || {};
    pid = Number(info?.pid || 0);
  } catch {}
  if (pid === process.pid) {
    return false;
  }
  if (!Number.isInteger(pid) || pid <= 0 || !isProcessAlive(pid)) {
    try { unlinkSync(paths.sidecarRuntimePath); } catch {}
    return false;
  }
  if (!verifySidecarProcessIdentity(pid, info, { platform, env, spawnSyncFn })) {
    try { unlinkSync(paths.sidecarRuntimePath); } catch {}
    return false;
  }
  try { unlinkSync(paths.sidecarRuntimePath); } catch {}
  try {
    process.kill(pid);
  } catch {
    return false;
  }
  for (let i = 0; i < 16; i++) {
    if (!isProcessAlive(pid)) return true;
    await new Promise(r => setTimeout(r, 50));
  }
  return true;
}

function pruneBestEffort(targetPath) {
  if (!existsSync(targetPath)) return true;
  const stat = lstatSync(targetPath);
  if (stat.isSymbolicLink()) {
    try { unlinkSync(targetPath); return true; } catch { return false; }
  }
  if (!stat.isDirectory()) {
    try { unlinkSync(targetPath); return true; }
    catch (err) {
      if (['EPERM', 'EACCES', 'EBUSY'].includes(err?.code)) return false;
      throw err;
    }
  }
  let allRemoved = true;
  for (const name of readdirSync(targetPath)) {
    if (!pruneBestEffort(join(targetPath, name))) allRemoved = false;
  }
  try {
    rmdirSync(targetPath);
    return allRemoved;
  } catch (err) {
    if (['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY'].includes(err?.code)) return false;
    throw err;
  }
}

export function refreshAntigravityMcpServer({
  env = process.env,
  serverName = 'agy-codex-bridge_bridge',
  timeoutMs = 1500
} = {}) {
  const rawAddr = typeof env?.ANTIGRAVITY_LS_ADDRESS === 'string' ? env.ANTIGRAVITY_LS_ADDRESS.trim() : '';
  const csrfToken = typeof env?.ANTIGRAVITY_CSRF_TOKEN === 'string' ? env.ANTIGRAVITY_CSRF_TOKEN.trim() : '';
  if (!rawAddr || !csrfToken) {
    return Promise.resolve({ attempted: false, ok: false, status: null });
  }

  let parsed;
  try {
    const candidateUrl = /^https?:\/\//i.test(rawAddr) ? rawAddr : `http://${rawAddr}`;
    parsed = new URL(candidateUrl);
  } catch {
    return Promise.resolve({ attempted: false, ok: false, status: null });
  }

  const hostLower = parsed.hostname.toLowerCase();
  const isLoopback = hostLower === '127.0.0.1'
    || hostLower === 'localhost'
    || hostLower === '[::1]'
    || hostLower === '::1';
  const portNum = Number(parsed.port);
  if (
    !isLoopback
    || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    || !Number.isInteger(portNum)
    || portNum <= 0
    || portNum > 65535
    || parsed.username
    || parsed.password
    || (parsed.pathname && parsed.pathname !== '/')
  ) {
    return Promise.resolve({ attempted: false, ok: false, status: null });
  }

  const body = JSON.stringify({ serverName });
  const transport = parsed.protocol === 'https:' ? https : http;

  return new Promise(resolvePromise => {
    let settled = false;
    const finish = out => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(out);
    };

    const req = transport.request(
      {
        hostname: parsed.hostname.replace(/^\[|\]$/g, ''),
        port: portNum,
        method: 'POST',
        path: '/exa.language_server_pb.LanguageServerService/RefreshMcpServers',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-codeium-csrf-token': csrfToken,
          'Content-Length': Buffer.byteLength(body, 'utf8')
        },
        timeout: timeoutMs
      },
      res => {
        res.resume();
        res.once('end', () => {
          const code = res.statusCode || 0;
          finish({ attempted: true, ok: code >= 200 && code < 300, status: code });
        });
        res.once('error', () => {
          finish({ attempted: true, ok: false, status: res.statusCode || null });
        });
      }
    );

    const timer = setTimeout(() => {
      try { req.destroy(); } catch {}
      finish({ attempted: true, ok: false, status: null });
    }, timeoutMs);
    timer.unref?.();

    req.once('timeout', () => {
      try { req.destroy(); } catch {}
      finish({ attempted: true, ok: false, status: null });
    });
    req.once('error', () => {
      finish({ attempted: true, ok: false, status: null });
    });

    req.write(body);
    req.end();
  });
}

export async function installBridgePlugin(options = {}) {
  const {
    sourceDir,
    home = homedir(),
    codexHome,
    claudeConfigPath,
    claude = 'auto',
    skipClaude = false,
    claudeCli,
    dbPath,
    migrateDbPath,
    skipCodex = false,
    compatGlobalMcp = 'auto',
    autoAllowMcp,
    env = process.env,
    platform = process.platform,
    execPath = process.execPath,
    versions = process.versions,
    runtimeOverride,
    spawnSyncFn,
    probeFn
  } = options;
  const resolvedSource = resolve(sourceDir);
  const pluginManifestPath = join(resolvedSource, 'plugin.json');
  const packageJsonPath = join(resolvedSource, 'package.json');
  if (!existsSync(pluginManifestPath) || !existsSync(packageJsonPath)) {
    throw new Error(`Missing plugin.json or package.json in ${resolvedSource}`);
  }
  const pluginManifest = JSON.parse(readFileSync(pluginManifestPath, 'utf8'));
  const pkgManifest = JSON.parse(readFileSync(packageJsonPath, 'utf8'));
  if (pluginManifest.name !== PLUGIN_ID) {
    throw new Error(`Unexpected plugin name "${pluginManifest.name}" (expected "${PLUGIN_ID}")`);
  }

  const paths = resolvePaths({
    ...(options.home !== undefined ? { home } : {}),
    codexHome,
    claudeConfigPath,
    dbPath,
    ignoreReceipt: true,
    ...(options.env !== undefined ? { env } : {})
  });
  if (samePhysicalPath(resolvedSource, paths.installDir)) {
    throw new Error('Source directory cannot be the target installation directory itself.');
  }

  const explicitClaudeConfig = typeof claudeConfigPath === 'string' && Boolean(claudeConfigPath.trim());
  const effectiveSkipClaude = Boolean(skipClaude || claude === false);
  const ignoreAmbientHomeEnv = shouldIgnoreAmbientAntigravityEnv(options.home, options.env);
  const claudeDetectEnv = ignoreAmbientHomeEnv
    ? { ...env, AGY_CLAUDE_CONFIG: '', CLAUDE_CONFIG_DIR: '' }
    : env;
  let claudeDetection = {
    detected: false,
    reason: effectiveSkipClaude ? 'skipped' : 'not_found',
    configPath: paths.claudeConfigPath,
    claudeDir: join(paths.home, '.claude'),
    cliPath: null
  };
  let shouldConfigureClaude = false;
  if (!effectiveSkipClaude) {
    if (claude === true || explicitClaudeConfig) {
      shouldConfigureClaude = true;
      claudeDetection = {
        detected: true,
        reason: explicitClaudeConfig ? 'explicit_config_path' : 'explicit_flag',
        configPath: paths.claudeConfigPath,
        claudeDir: join(paths.home, '.claude'),
        cliPath: null
      };
    } else {
      claudeDetection = detectClaudeCodeInstalled({
        claudeConfigPath: paths.claudeConfigPath,
        claudeCli,
        home: paths.home,
        env: claudeDetectEnv,
        platform,
        ...(spawnSyncFn ? { spawnSyncFn } : {})
      });
      shouldConfigureClaude = claudeDetection.detected;
    }
    const claudeCfgLst = lstatSync(paths.claudeConfigPath, { throwIfNoEntry: false });
    if (shouldConfigureClaude && (existsSync(paths.claudeConfigPath) || claudeCfgLst?.isSymbolicLink())) {
      // Fail fast BEFORE modifying files if ~/.claude.json contains corrupt JSON or dangling symlink (never overwrite!)
      readClaudeConfigStrict(paths.claudeConfigPath);
    }
  }

  const runtime = runtimeOverride || resolveExternalNodeRuntime({
    platform,
    home: paths.home,
    env,
    execPath,
    versions,
    ...(spawnSyncFn ? { spawnSyncFn } : {}),
    ...(probeFn ? { probeFn } : {})
  });

  // 1. Initialize target SQLite store and migrate legacy prototype DB if discovered or requested
  initializeStore(paths.dbPath);
  const effectiveAutoAllowMcp = autoAllowMcp === undefined
    ? Boolean(getBridgeSettings(paths.dbPath).auto_allow_mcp)
    : Boolean(autoAllowMcp);
  if (autoAllowMcp !== undefined) {
    updateBridgeSettings(paths.dbPath, { auto_allow_mcp: effectiveAutoAllowMcp });
  }
  const legacyDbCandidates = [];
  if (typeof migrateDbPath === 'string' && migrateDbPath.trim()) {
    legacyDbCandidates.push(resolve(migrateDbPath.trim()));
  }
  for (const cand of findLegacyPrototypeDbCandidates(paths)) {
    if (!legacyDbCandidates.includes(cand)) legacyDbCandidates.push(cand);
  }

  const migrations = [];
  for (const legacyDb of legacyDbCandidates) {
    if (!samePhysicalPath(legacyDb, paths.dbPath) && existsSync(legacyDb)) {
      migrations.push({
        source: legacyDb,
        ...migrateLegacyDatabase(legacyDb, paths.dbPath)
      });
    }
  }

  // Read previous receipt before overwriting so obsolete files from older versions can be pruned cleanly
  const prevOwnedPaths = new Set();
  if (existsSync(paths.receiptPath)) {
    try {
      const prevReceipt = JSON.parse(readFileSync(paths.receiptPath, 'utf8'));
      for (const f of prevReceipt?.files || []) {
        const rel = typeof f?.path === 'string' ? f.path.trim() : '';
        if (rel && rel !== '.agy-install.json' && !rel.includes('\\') && !rel.startsWith('/') && !rel.startsWith('..')) {
          prevOwnedPaths.add(rel);
        }
      }
    } catch {}
  }

  // 2. Copy plugin files into ~/.gemini/config/plugins/agy-codex-bridge
  mkdirSync(paths.installDir, { recursive: true });
  for (const item of PACKAGE_ENTRIES) {
    const src = join(resolvedSource, item);
    if (!existsSync(src)) continue;
    const dst = join(paths.installDir, item);
    copyPathRecursiveSync(src, dst);
  }

  const hasCustomDbPath = typeof dbPath === 'string' && Boolean(dbPath.trim());
  configureInstalledHookEntrypoint(
    paths.installDir,
    runtime,
    platform,
    hasCustomDbPath ? paths.dbPath : '',
    effectiveAutoAllowMcp
  );
  const { patchedNonAscii, pinnedRuntimeCommand } = maybePinPluginRuntimeCommands(
    paths.installDir,
    runtime,
    paths,
    env,
    platform,
    { spawnSyncFn, probeFn, customDbPath: hasCustomDbPath ? paths.dbPath : '' }
  );

  const expectedPathSet = collectExpectedPackagePaths(resolvedSource, platform);
  let prunedObsoleteFiles = 0;
  for (const oldRel of prevOwnedPaths) {
    if (expectedPathSet.has(oldRel)) continue;
    const targetFile = resolve(paths.installDir, ...oldRel.split('/'));
    const checkRel = relative(paths.installDir, targetFile);
    if (!checkRel || checkRel.startsWith('..') || isAbsolute(checkRel)) continue;
    if (existsSync(targetFile)) {
      try {
        const st = lstatSync(targetFile);
        if (st.isFile() || st.isSymbolicLink()) {
          unlinkSync(targetFile);
          prunedObsoleteFiles++;
          let curDir = dirname(targetFile);
          while (curDir !== paths.installDir && !relative(paths.installDir, curDir).startsWith('..')) {
            if (readdirSync(curDir).length === 0) {
              rmdirSync(curDir);
              curDir = dirname(curDir);
            } else {
              break;
            }
          }
        }
      } catch {}
    }
  }

  const files = collectInstalledHashes(paths.installDir);

  const receipt = {
    id: PLUGIN_ID,
    version: pkgManifest.version,
    installedAt: new Date().toISOString(),
    sourceRoot: resolvedSource,
    options: {
      skipCodex: Boolean(skipCodex),
      skipClaude: Boolean(skipClaude),
      dbPath: hasCustomDbPath ? paths.dbPath : null,
      codexHome: typeof codexHome === 'string' && codexHome.trim() ? paths.codexHome : null,
      claudeConfigPath: explicitClaudeConfig ? paths.claudeConfigPath : null
    },
    runtime: {
      command: runtime.command,
      isElectron: runtime.isElectron,
      nodeVersion: runtime.version
    },
    patchedNonAscii,
    pinnedRuntimeCommand,
    files
  };
  atomicWriteJson(paths.receiptPath, receipt);

  // 3. Clean up temporary standalone prototype entries & enable plugin in ~/.gemini/config/config.json
  const cleanedPrototype = {
    sidecarDirRemoved: false,
    configSidecarRemoved: false,
    hookRemoved: false,
    globalMcpMode: 'untouched'
  };

  if (existsSync(paths.legacySidecarDir)) {
    rmSync(paths.legacySidecarDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
    cleanedPrototype.sidecarDirRemoved = !existsSync(paths.legacySidecarDir);
  }

  if (existsSync(paths.hooksPath)) {
    const hooksObj = readJsonObjectOrEmpty(paths.hooksPath);
    if (Object.hasOwn(hooksObj, 'codex-bridge-bind')) {
      delete hooksObj['codex-bridge-bind'];
      atomicWriteJson(paths.hooksPath, hooksObj);
      cleanedPrototype.hookRemoved = true;
    }
  }

  // Handle ~/.gemini/config/mcp_config.json:
  // If `codex_bridge` existed from the prototype (or compatGlobalMcp === true), migrate it to our Node bridge
  // so already-open Antigravity conversations using server name `codex_bridge` continue working with zero restart!
  if (existsSync(paths.mcpConfigPath) || compatGlobalMcp === true) {
    const mcpObj = readJsonObjectOrEmpty(paths.mcpConfigPath);
    const existingEntry = mcpObj?.mcpServers?.codex_bridge;
    const shouldWriteGlobalAlias = compatGlobalMcp === true
      || (compatGlobalMcp === 'auto' && Boolean(existingEntry));
    if (shouldWriteGlobalAlias) {
      mcpObj.mcpServers = mcpObj.mcpServers && typeof mcpObj.mcpServers === 'object' ? mcpObj.mcpServers : {};
      mcpObj.mcpServers.codex_bridge = {
        command: runtime.command,
        args: [paths.installedBridgeScript, 'mcp', 'antigravity'],
        env: {
          ...runtime.env,
          ...(dbPath ? { AGY_CODEX_BRIDGE_DB: paths.dbPath } : {})
        }
      };
      atomicWriteJson(paths.mcpConfigPath, mcpObj);
      cleanedPrototype.globalMcpMode = existingEntry ? 'migrated-compat-alias' : 'created-compat-alias';
    }
  }

  const clientConfig = readJsonObjectOrEmpty(paths.configPath);
  clientConfig.plugins = clientConfig.plugins && typeof clientConfig.plugins === 'object' ? clientConfig.plugins : {};
  if (clientConfig.sidecars && typeof clientConfig.sidecars === 'object' && Object.hasOwn(clientConfig.sidecars, 'codex-bridge')) {
    delete clientConfig.sidecars['codex-bridge'];
    cleanedPrototype.configSidecarRemoved = true;
  }
  clientConfig.plugins[PLUGIN_ID] = {
    ...(clientConfig.plugins[PLUGIN_ID] && typeof clientConfig.plugins[PLUGIN_ID] === 'object'
      ? clientConfig.plugins[PLUGIN_ID]
      : {}),
    enabled: true
  };

  // Optional MCP auto-allow rules for agy-codex-bridge_bridge (so first-run submit_result / report_progress never blocks unattended sessions)
  const mcpAutoAllow = {
    enabled: effectiveAutoAllowMcp,
    addedGrants: [],
    removedGrants: 0,
    grants: []
  };
  if (effectiveAutoAllowMcp) {
    const targetGrants = [
      ...BRIDGE_MCP_PERMISSION_GRANTS,
      ...(cleanedPrototype.globalMcpMode !== 'untouched' ? COMPAT_MCP_PERMISSION_GRANTS : [])
    ];
    mcpAutoAllow.grants = targetGrants;
    clientConfig.userSettings = clientConfig.userSettings && typeof clientConfig.userSettings === 'object' && !Array.isArray(clientConfig.userSettings)
      ? clientConfig.userSettings
      : {};
    const existingGrantsObj = clientConfig.userSettings.globalPermissionGrants;
    clientConfig.userSettings.globalPermissionGrants = existingGrantsObj && typeof existingGrantsObj === 'object' && !Array.isArray(existingGrantsObj)
      ? existingGrantsObj
      : {};
    const rawAllowList = Array.isArray(clientConfig.userSettings.globalPermissionGrants.allow)
      ? [...clientConfig.userSettings.globalPermissionGrants.allow]
      : [];
    // Never keep a static allow grant for ask_codex so PreToolUse always enforces read-only vs workspace-write!
    const allowList = rawAllowList.filter(
      entry => !(typeof entry === 'string' && FORBIDDEN_STATIC_ASK_CODEX_GRANT_RE.test(entry))
    );
    const allowSet = new Set(allowList);
    for (const grant of targetGrants) {
      if (!allowSet.has(grant)) {
        allowList.push(grant);
        allowSet.add(grant);
        mcpAutoAllow.addedGrants.push(grant);
      }
    }
    clientConfig.userSettings.globalPermissionGrants.allow = allowList;
  } else {
    const existingAllow = clientConfig?.userSettings?.globalPermissionGrants?.allow;
    if (Array.isArray(existingAllow)) {
      const keptAllow = existingAllow.filter(entry => !(typeof entry === 'string' && OWNED_MCP_GRANT_RE.test(entry)));
      if (keptAllow.length !== existingAllow.length) {
        mcpAutoAllow.removedGrants = existingAllow.length - keptAllow.length;
        clientConfig.userSettings.globalPermissionGrants.allow = keptAllow;
      }
    }
  }

  atomicWriteJson(paths.configPath, clientConfig);

  // Restart any previously running Sidecar instance so Antigravity's `restart_policy: "always"`
  // immediately spawns the newly installed Sidecar & Aux Pane UI code!
  const sidecarRestarted = await stopRecordedSidecarProcess(paths, {
    platform,
    env,
    ...(spawnSyncFn ? { spawnSyncFn } : {})
  });

  // Best-effort live Antigravity MCP server refresh when running inside an active Antigravity session
  const shouldRefreshLiveMcp = (options.env !== undefined && options.env !== process.env)
    || samePhysicalPath(paths.home, homedir());
  const mcpRefresh = shouldRefreshLiveMcp
    ? await refreshAntigravityMcpServer({ env })
    : { attempted: false, ok: false, status: null };

  // 4. Configure Codex side (~/.codex/config.toml)
  let codexResult = { updated: false, skipped: true };
  if (!skipCodex) {
    const codexEnv = {
      ...runtime.env,
      ...(dbPath ? { AGY_CODEX_BRIDGE_DB: paths.dbPath } : {})
    };
    codexResult = {
      skipped: false,
      configPath: paths.codexConfigPath,
      ...upsertCodexMcpConfig(paths.codexConfigPath, {
        serverName: 'codex_bridge',
        command: runtime.command,
        args: [paths.installedBridgeScript, 'mcp', 'codex'],
        env: codexEnv
      })
    };
  }

  // 5. Configure Claude Code side (~/.claude.json) if detected or explicitly requested
  let claudeResult = {
    skipped: true,
    detected: claudeDetection.detected,
    reason: claudeDetection.reason,
    updated: false,
    createdFile: false,
    configPath: paths.claudeConfigPath
  };
  if (shouldConfigureClaude) {
    const claudeEnv = {
      ...runtime.env,
      ...(hasCustomDbPath ? { AGY_CODEX_BRIDGE_DB: paths.dbPath } : {}),
      AGY_BRIDGE_CLIENT: 'claude-code'
    };
    claudeResult = {
      skipped: false,
      detected: claudeDetection.detected,
      reason: claudeDetection.reason,
      ...upsertClaudeMcpServer(paths.claudeConfigPath, {
        serverName: 'codex_bridge',
        command: runtime.command,
        args: [paths.installedBridgeScript, 'mcp', 'codex'],
        env: claudeEnv
      })
    };
  }

  return {
    pluginId: PLUGIN_ID,
    version: pkgManifest.version,
    installDir: paths.installDir,
    dbPath: paths.dbPath,
    runtime: {
      command: runtime.command,
      isElectron: runtime.isElectron,
      nodeVersion: runtime.version
    },
    sidecarRestarted,
    prunedObsoleteFiles,
    mcpRefresh,
    mcpAutoAllow,
    migrations,
    cleanedPrototype,
    codex: codexResult,
    claude: claudeResult
  };
}

export function syncAutoAllowMcpSetting(rawOptions = {}) {
  const {
    home = homedir(),
    dbPath,
    enabled,
    env = process.env
  } = rawOptions;
  const cleanEnabled = Boolean(enabled);
  const paths = resolvePaths({
    ...(rawOptions.home !== undefined ? { home } : {}),
    dbPath,
    ...(rawOptions.env !== undefined ? { env } : {})
  });

  const hooksJsonPath = join(paths.installDir, 'hooks.json');
  let hookUpdated = false;
  if (existsSync(hooksJsonPath)) {
    try {
      const hooks = JSON.parse(readFileSync(hooksJsonPath, 'utf8'));
      const autoAllowEntry = hooks?.['agy-codex-bridge-auto-allow'];
      if (autoAllowEntry && typeof autoAllowEntry === 'object') {
        autoAllowEntry.enabled = cleanEnabled;
        if (autoAllowEntry.PreToolUse?.[0]) {
          autoAllowEntry.PreToolUse[0].matcher = AUTO_ALLOW_PRETOOL_MATCHER;
        }
        atomicWriteJson(hooksJsonPath, hooks);
        hookUpdated = true;
      }
    } catch {}
  }

  let hasCompatAlias = false;
  if (existsSync(paths.mcpConfigPath)) {
    try {
      const mcpObj = readJsonObjectOrEmpty(paths.mcpConfigPath);
      hasCompatAlias = Boolean(mcpObj?.mcpServers?.codex_bridge);
    } catch {}
  }

  const clientConfig = readJsonObjectOrEmpty(paths.configPath);
  let addedGrants = 0;
  let removedGrants = 0;

  if (cleanEnabled) {
    const targetGrants = [
      ...BRIDGE_MCP_PERMISSION_GRANTS,
      ...(hasCompatAlias ? COMPAT_MCP_PERMISSION_GRANTS : [])
    ];
    clientConfig.userSettings = clientConfig.userSettings && typeof clientConfig.userSettings === 'object' && !Array.isArray(clientConfig.userSettings)
      ? clientConfig.userSettings
      : {};
    const existingGrantsObj = clientConfig.userSettings.globalPermissionGrants;
    clientConfig.userSettings.globalPermissionGrants = existingGrantsObj && typeof existingGrantsObj === 'object' && !Array.isArray(existingGrantsObj)
      ? existingGrantsObj
      : {};
    const rawAllowList = Array.isArray(clientConfig.userSettings.globalPermissionGrants.allow)
      ? [...clientConfig.userSettings.globalPermissionGrants.allow]
      : [];
    // Never keep a static allow grant for ask_codex so PreToolUse always enforces read-only vs workspace-write!
    const allowList = rawAllowList.filter(
      entry => !(typeof entry === 'string' && FORBIDDEN_STATIC_ASK_CODEX_GRANT_RE.test(entry))
    );
    const allowSet = new Set(allowList);
    for (const grant of targetGrants) {
      if (!allowSet.has(grant)) {
        allowList.push(grant);
        allowSet.add(grant);
        addedGrants++;
      }
    }
    if (addedGrants > 0 || existsSync(paths.configPath)) {
      clientConfig.userSettings.globalPermissionGrants.allow = allowList;
      atomicWriteJson(paths.configPath, clientConfig);
    }
  } else if (existsSync(paths.configPath)) {
    const existingAllow = clientConfig?.userSettings?.globalPermissionGrants?.allow;
    if (Array.isArray(existingAllow)) {
      const keptAllow = existingAllow.filter(entry => !(typeof entry === 'string' && OWNED_MCP_GRANT_RE.test(entry)));
      if (keptAllow.length !== existingAllow.length) {
        removedGrants = existingAllow.length - keptAllow.length;
        clientConfig.userSettings.globalPermissionGrants.allow = keptAllow;
        atomicWriteJson(paths.configPath, clientConfig);
      }
    }
  }

  return {
    enabled: cleanEnabled,
    hookUpdated,
    addedGrants,
    removedGrants
  };
}

export async function uninstallBridgePlugin(rawOptions = {}) {
  const {
    home = homedir(),
    codexHome,
    claudeConfigPath,
    purge = true,
    skipCodex = false,
    skipClaude = false,
    env = process.env,
    platform = process.platform,
    spawnSyncFn
  } = rawOptions;
  const paths = resolvePaths({
    ...(rawOptions.home !== undefined ? { home } : {}),
    codexHome,
    claudeConfigPath,
    ...(rawOptions.env !== undefined ? { env } : {})
  });
  const lockedPaths = [];
  let removedMcpPermissionGrants = 0;

  // 1. Deregister from ~/.gemini/config/config.json first so Antigravity marks the plugin removed
  if (existsSync(paths.configPath)) {
    const clientConfig = readJsonObjectOrEmpty(paths.configPath);
    let changed = false;
    if (clientConfig.plugins && Object.hasOwn(clientConfig.plugins, PLUGIN_ID)) {
      delete clientConfig.plugins[PLUGIN_ID];
      changed = true;
    }
    if (clientConfig.sidecars && typeof clientConfig.sidecars === 'object') {
      for (const key of Object.keys(clientConfig.sidecars)) {
        if (key === PLUGIN_ID || key.startsWith(`${PLUGIN_ID}/`)) {
          delete clientConfig.sidecars[key];
          changed = true;
        }
      }
    }
    const existingAllow = clientConfig?.userSettings?.globalPermissionGrants?.allow;
    if (Array.isArray(existingAllow)) {
      const keptAllow = existingAllow.filter(entry => !(typeof entry === 'string' && OWNED_MCP_GRANT_RE.test(entry)));
      if (keptAllow.length !== existingAllow.length) {
        removedMcpPermissionGrants = existingAllow.length - keptAllow.length;
        clientConfig.userSettings.globalPermissionGrants.allow = keptAllow;
        changed = true;
      }
    }
    if (changed) {
      atomicWriteJson(paths.configPath, clientConfig);
    }
  }

  // Stop any running Sidecar process so open file handles on installDir / bridge.sqlite3 are released
  // and no background worker loop recreates plugin_data after purge!
  const sidecarStopped = await stopRecordedSidecarProcess(paths, {
    platform,
    env,
    ...(spawnSyncFn ? { spawnSyncFn } : {})
  });

  // 2. Clean any owned hooks in ~/.gemini/config/hooks.json
  if (existsSync(paths.hooksPath)) {
    const hooksObj = readJsonObjectOrEmpty(paths.hooksPath);
    let changed = false;
    for (const key of Object.keys(hooksObj)) {
      if (
        key === 'agy-codex-bridge-bind'
        || key === 'agy-codex-bridge-auto-allow'
        || key.startsWith(`${PLUGIN_ID}/`)
      ) {
        delete hooksObj[key];
        changed = true;
      }
    }
    if (changed) {
      atomicWriteJson(paths.hooksPath, hooksObj);
    }
  }

  // 3. Clean owned compat alias in ~/.gemini/config/mcp_config.json
  let removedGlobalMcpAlias = false;
  if (existsSync(paths.mcpConfigPath)) {
    const mcpObj = readJsonObjectOrEmpty(paths.mcpConfigPath);
    const entry = mcpObj?.mcpServers?.codex_bridge;
    const argsStr = Array.isArray(entry?.args) ? entry.args.join(' ') : '';
    if (argsStr.toLowerCase().includes(PLUGIN_ID)) {
      delete mcpObj.mcpServers.codex_bridge;
      atomicWriteJson(paths.mcpConfigPath, mcpObj);
      removedGlobalMcpAlias = true;
    }
  }

  // 4. Clean Codex ~/.codex/config.toml [mcp_servers.codex_bridge]
  let codexRemoved = { removed: false, skipped: true, configPath: paths.codexConfigPath };
  if (!skipCodex) {
    try {
      codexRemoved = {
        skipped: false,
        configPath: paths.codexConfigPath,
        ...removeCodexMcpConfig(paths.codexConfigPath, {
          serverName: 'codex_bridge',
          onlyIfMatchesSubstring: PLUGIN_ID
        })
      };
    } catch (err) {
      codexRemoved = {
        skipped: false,
        removed: false,
        reason: 'invalid-config',
        configPath: paths.codexConfigPath,
        warning: err?.message || String(err)
      };
    }
  }

  // 5. Clean Claude Code ~/.claude.json mcpServers.codex_bridge
  let receiptSkipClaude = false;
  if (rawOptions.skipClaude === undefined && !rawOptions.claude && !claudeConfigPath && existsSync(paths.receiptPath)) {
    try {
      const prevReceipt = JSON.parse(readFileSync(paths.receiptPath, 'utf8'));
      receiptSkipClaude = Boolean(prevReceipt?.options?.skipClaude);
    } catch {}
  }
  let claudeRemoved = { removed: false, skipped: true, configPath: paths.claudeConfigPath };
  if (!skipClaude && !receiptSkipClaude) {
    try {
      claudeRemoved = {
        skipped: false,
        ...removeClaudeMcpServer(paths.claudeConfigPath, {
          serverName: 'codex_bridge',
          onlyIfMatchesSubstring: PLUGIN_ID
        })
      };
    } catch (err) {
      claudeRemoved = {
        skipped: false,
        removed: false,
        reason: 'invalid-config',
        configPath: paths.claudeConfigPath,
        warning: err?.message || String(err)
      };
    }
  }

  // 6. Remove plugin directory and optional data/sidecar_data directories
  const tryRemoveDir = targetDir => {
    if (!existsSync(targetDir)) return;
    try {
      rmSync(targetDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 120 });
    } catch (err) {
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(err?.code)) throw err;
      pruneBestEffort(targetDir);
      if (existsSync(targetDir)) lockedPaths.push(targetDir);
    }
  };

  tryRemoveDir(paths.installDir);
  if (purge) {
    tryRemoveDir(paths.sidecarDataDir);
    tryRemoveDir(paths.dataDir);
  }

  return {
    pluginId: PLUGIN_ID,
    unregistered: true,
    purged: purge,
    sidecarStopped,
    removedGlobalMcpAlias,
    removedMcpPermissionGrants,
    codex: codexRemoved,
    claude: claudeRemoved,
    lockedPaths
  };
}
