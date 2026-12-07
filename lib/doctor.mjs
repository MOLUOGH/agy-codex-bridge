import { spawn, spawnSync } from 'node:child_process';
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
import { delimiter, dirname, join, resolve, win32 as win32Path } from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  detectClaudeCodeInstalled,
  inspectClaudeMcpConfig
} from './claude-config.mjs';
import {
  parseCodexMcpSectionDetails,
  stripMcpServerFromToml
} from './codex-config.mjs';
import { killChildTree } from './codex-exec.mjs';
import {
  clearCodexCliCache,
  lookupCodexThreadMetadata,
  normalizeCandidateBinary,
  resolveCodexCliCommand,
  resolveCodexSqliteDir,
  resolveLatestCodexSqliteFile
} from './codex-notify.mjs';
import {
  UTF8_WIN_DISCOVERY_PS_COMMAND,
  buildWindowsCmdBatchInvocation,
  buildWindowsProbeEnv,
  isSupportedNodeVersion,
  parseWindowsProcessPathsOutput,
  parseWindowsUninstallRegistryOutput,
  resolveExternalNodeRuntime,
  resolvePaths,
  shouldIgnoreAmbientAntigravityEnv
} from './paths.mjs';
import { SIDECAR_HEALTHY_SEC } from './store.mjs';
import { resolveAgentApiCommand } from './worker.mjs';

export { parseCodexMcpSectionDetails };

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
  { platform = process.platform, env = process.env, spawnSyncFn = spawnSync, directExeOnly = false, timeoutMs = 2000 } = {}
) {
  if (typeof cmdName !== 'string' || !cmdName.trim() || /^[-/]/.test(cmdName.trim()) || /[\0\r\n]/.test(cmdName)) {
    return '';
  }
  try {
    if (platform === 'win32') {
      const res = spawnSyncFn('where.exe', [cmdName], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: timeoutMs,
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
    const res = spawnSyncFn('sh', ['-c', 'command -v "$1" 2>/dev/null || true', 'sh', cmdName], {
      encoding: 'utf8',
      timeout: timeoutMs,
      env
    });
    if (!res?.error && res?.status === 0 && res.stdout) {
      return String(res.stdout).trim().split(/\r?\n/)[0]?.trim() || '';
    }
  } catch {}
  return '';
}

function appendClaudeDoctorCheck({
  checks,
  paths,
  platform,
  claudeDetected,
  claudeInspect,
  claudeCmdExists
}) {
  if (!claudeDetected.detected && !claudeInspect.exists) {
    return;
  }

  let receiptSkipClaude = false;
  if (existsSync(paths.receiptPath)) {
    try {
      const parsedReceipt = JSON.parse(readFileSync(paths.receiptPath, 'utf8'));
      receiptSkipClaude = Boolean(parsedReceipt?.options?.skipClaude);
    } catch {}
  }

  if (!claudeInspect.validJson) {
    checks.push({
      id: 'claude_code',
      title: 'Claude Code MCP 配置 (~/.claude.json)',
      title_en: 'Claude Code MCP Config (~/.claude.json)',
      status: 'fail',
      summary: '~/.claude.json JSON 格式损坏或无法读取',
      summary_en: '~/.claude.json contains invalid JSON or cannot be read',
      detail: claudeInspect.error || paths.claudeConfigPath,
      detail_en: claudeInspect.error || paths.claudeConfigPath
    });
    return;
  }

  if (!claudeInspect.hasServer) {
    if (receiptSkipClaude) {
      checks.push({
        id: 'claude_code',
        title: 'Claude Code MCP 配置 (~/.claude.json)',
        title_en: 'Claude Code MCP Config (~/.claude.json)',
        status: 'pass',
        summary: '已按 --skip-claude 显式跳过 Claude Code 配置',
        summary_en: 'Claude Code opted out via --skip-claude',
        detail: `${paths.claudeConfigPath}（如需启用请运行 install --claude）`,
        detail_en: `${paths.claudeConfigPath} (run install --claude to enable)`
      });
    } else {
      checks.push({
        id: 'claude_code',
        title: 'Claude Code MCP 配置 (~/.claude.json)',
        title_en: 'Claude Code MCP Config (~/.claude.json)',
        status: 'warn',
        summary: '检测到 Claude Code，但尚未注册 mcpServers.codex_bridge',
        summary_en: 'Claude Code detected, but mcpServers.codex_bridge is not registered',
        detail: `可运行 install --claude 写入 ${paths.claudeConfigPath}`,
        detail_en: `Run install --claude to configure ${paths.claudeConfigPath}`
      });
    }
    return;
  }

  const entry = claudeInspect.entry || {};
  const claudeCmdFs = toFsPath(entry.command || '', platform);
  const claudeArgs = Array.isArray(entry.args) ? entry.args.map(String) : [];
  const claudeScriptArg = claudeArgs[0] ? toFsPath(claudeArgs[0], platform) : '';
  const hasClaudeRoleArgs = claudeArgs[1] === 'mcp' && claudeArgs[2] === 'codex';
  const claudeScriptExists = Boolean(claudeScriptArg && existsSync(claudeScriptArg));

  if (!claudeCmdFs || !claudeCmdExists) {
    checks.push({
      id: 'claude_code',
      title: 'Claude Code MCP 配置 (~/.claude.json)',
      title_en: 'Claude Code MCP Config (~/.claude.json)',
      status: 'fail',
      summary: '~/.claude.json 中的运行环境路径无效或已变更',
      summary_en: 'Runtime command path in ~/.claude.json is missing or invalid',
      detail: `command = ${entry.command || '(空)'} 不可用，请运行 install --claude 刷新配置。`,
      detail_en: `command = ${entry.command || '(empty)'} is unavailable; run install --claude to refresh.`
    });
    return;
  }

  if (!claudeScriptArg || !claudeScriptExists || !hasClaudeRoleArgs) {
    checks.push({
      id: 'claude_code',
      title: 'Claude Code MCP 配置 (~/.claude.json)',
      title_en: 'Claude Code MCP Config (~/.claude.json)',
      status: 'fail',
      summary: '~/.claude.json 中的桥接脚本参数不完整或文件缺失',
      summary_en: 'Bridge script arguments in ~/.claude.json are incomplete or missing',
      detail: `args = ${JSON.stringify(claudeArgs)}（期望指向存在的 bridge.mjs mcp codex）`,
      detail_en: `args = ${JSON.stringify(claudeArgs)} (expected existing bridge.mjs mcp codex)`
    });
    return;
  }

  if (
    existsSync(paths.installedBridgeScript)
    && normalizeComparablePath(claudeScriptArg, platform) !== normalizeComparablePath(paths.installedBridgeScript, platform)
  ) {
    checks.push({
      id: 'claude_code',
      title: 'Claude Code MCP 配置 (~/.claude.json)',
      title_en: 'Claude Code MCP Config (~/.claude.json)',
      status: 'warn',
      summary: '已注册但指向另一处桥接脚本副本',
      summary_en: 'Registered, but points to another bridge script copy',
      detail: `当前指向 ${claudeScriptArg}（标准插件路径为 ${paths.installedBridgeScript}）`,
      detail_en: `Currently points to ${claudeScriptArg} (standard plugin path: ${paths.installedBridgeScript})`
    });
    return;
  }

  checks.push({
    id: 'claude_code',
    title: 'Claude Code MCP 配置 (~/.claude.json)',
    title_en: 'Claude Code MCP Config (~/.claude.json)',
    status: 'pass',
    summary: 'mcpServers.codex_bridge 已就绪且路径匹配',
    summary_en: 'mcpServers.codex_bridge ready and path matches',
    detail: paths.claudeConfigPath,
    detail_en: paths.claudeConfigPath
  });
}

export function runBridgeDoctor(rawOptions = {}) {
  const {
    home = homedir(),
    codexHome,
    codexSqliteHome,
    claudeConfigPath,
    dbPath,
    agentapi,
    codexCli,
    claudeCli,
    version = '0.5.0-beta.1',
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
    claudeConfigPath,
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
      title_en: 'Node Runtime & node:sqlite',
      status: 'pass',
      summary: `Node v${versions.node} · node:sqlite 正常`,
      summary_en: `Node v${versions.node} · node:sqlite ready`,
      detail: `外部 MCP 运行环境: ${extLabel}`,
      detail_en: `External MCP runtime: ${extLabel}`
    });
  } else {
    const reasons = [];
    const reasonsEn = [];
    if (!currentNodeSupported) {
      reasons.push(`当前 Node 版本过低 (${versions?.node || 'unknown'} < 22.13)`);
      reasonsEn.push(`Node version too old (${versions?.node || 'unknown'} < 22.13)`);
    }
    if (!sqliteMemOk) {
      reasons.push('内置 node:sqlite 不可用');
      reasonsEn.push('Built-in node:sqlite unavailable');
    }
    if (!externalRuntime) {
      reasons.push(`未能定位外部运行环境: ${externalRuntimeErr}`);
      reasonsEn.push(`External Node runtime not found: ${externalRuntimeErr}`);
    }
    checks.push({
      id: 'node_runtime',
      title: 'Node 运行环境与 node:sqlite',
      title_en: 'Node Runtime & node:sqlite',
      status: 'fail',
      summary: '运行环境自检未通过',
      summary_en: 'Runtime self-check failed',
      detail: reasons.join('；'),
      detail_en: reasonsEn.join('; ')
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
      title_en: 'SQLite State Database',
      status: 'fail',
      summary: '无法加载 node:sqlite 驱动',
      summary_en: 'Unable to load node:sqlite driver',
      detail: paths.dbPath,
      detail_en: paths.dbPath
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
        title_en: 'SQLite State Database',
        status: 'warn',
        summary: '数据库文件尚未创建（只读自检未生成新文件，首次使用或安装时将自动初始化）',
        summary_en: 'Database file not initialized yet (read-only check did not create it)',
        detail: paths.dbPath,
        detail_en: paths.dbPath
      });
    } else {
      checks.push({
        id: 'sqlite_db',
        title: 'SQLite 状态数据库读写',
        title_en: 'SQLite State Database',
        status: 'fail',
        summary: '数据库父目录不可写或路径无效',
        summary_en: 'Database parent directory is not writable or invalid',
        detail: paths.dbPath,
        detail_en: paths.dbPath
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
          title_en: 'SQLite State Database',
          status: 'fail',
          summary: `数据库完整性检查异常 (${integrityVal})`,
          summary_en: `Database integrity check failed (${integrityVal})`,
          detail: paths.dbPath,
          detail_en: paths.dbPath
        });
      } else {
        dbHealthy = true;
        checks.push({
          id: 'sqlite_db',
          title: 'SQLite 状态数据库读写',
          title_en: 'SQLite State Database',
          status: 'pass',
          summary: `只读校验与权限正常 (${journalMode.toUpperCase() || 'WAL'} · 已授权 ${authCount} 个会话)`,
          summary_en: `Read/write & integrity healthy (${journalMode.toUpperCase() || 'WAL'} · ${authCount} authorized session(s))`,
          detail: paths.dbPath,
          detail_en: paths.dbPath
        });
      }
    } catch (err) {
      checks.push({
        id: 'sqlite_db',
        title: 'SQLite 状态数据库读写',
        title_en: 'SQLite State Database',
        status: 'fail',
        summary: '数据库只读校验或读写权限检查失败',
        summary_en: 'Database read-only check or permission check failed',
        detail: `${paths.dbPath} (${err?.message || err})`,
        detail_en: `${paths.dbPath} (${err?.message || err})`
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
    const agoEn = sidecarSeenAgo != null ? `${sidecarSeenAgo}s ago` : 'just now';
    checks.push({
      id: 'sidecar_heartbeat',
      title: 'Sidecar 后台服务心跳',
      title_en: 'Sidecar Background Heartbeat',
      status: 'pass',
      summary: `在线健康（最近心跳 ${ago}）`,
      summary_en: `Online & healthy (last heartbeat ${agoEn})`,
      detail: runtimePidAlive
        ? `Sidecar 进程运行中 (PID ${runtimePid})`
        : 'Sidecar 心跳活跃',
      detail_en: runtimePidAlive
        ? `Sidecar process running (PID ${runtimePid})`
        : 'Sidecar heartbeat active'
    });
  } else {
    const seenDesc = sidecarSeenAgo != null
      ? `上次心跳在 ${sidecarSeenAgo}s 前`
      : '尚无心跳记录';
    const seenDescEn = sidecarSeenAgo != null
      ? `last seen ${sidecarSeenAgo}s ago`
      : 'no heartbeat recorded yet';
    checks.push({
      id: 'sidecar_heartbeat',
      title: 'Sidecar 后台服务心跳',
      title_en: 'Sidecar Background Heartbeat',
      status: 'warn',
      summary: `当前未检测到活跃心跳（${seenDesc}）`,
      summary_en: `No active heartbeat detected (${seenDescEn})`,
      detail: '若当前仅在独立终端运行自检属正常现象；使用桥接时请保持 Antigravity 客户端开启并已启用本插件。',
      detail_en: 'Expected when running Doctor standalone; keep Antigravity open with this plugin enabled while using the bridge.'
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
        title_en: 'Antigravity Delivery Binary (language_server / agentapi)',
        status: 'pass',
        summary: '已定位本地投递可执行文件',
        summary_en: 'Local delivery executable resolved',
        detail: cmdDesc,
        detail_en: cmdDesc
      });
    } else {
      const missingOrNotLaunchable = existsSync(resolvedApi.file)
        ? '指定的投递文件不可由系统直接启动（Windows 下需为 .exe/.com 可执行文件）'
        : '指定的投递可执行文件不存在';
      const missingOrNotLaunchableEn = existsSync(resolvedApi.file)
        ? 'Configured delivery binary is not directly executable'
        : 'Configured delivery binary does not exist';
      checks.push({
        id: 'agentapi',
        title: 'Antigravity 投递通道 (language_server / agentapi)',
        title_en: 'Antigravity Delivery Binary (language_server / agentapi)',
        status: explicitAgentApi ? 'fail' : 'warn',
        summary: missingOrNotLaunchable,
        summary_en: missingOrNotLaunchableEn,
        detail: resolvedApi.file,
        detail_en: resolvedApi.file
      });
    }
  } else {
    const onPath = findCommandOnPath('agentapi', { platform, env, spawnSyncFn, directExeOnly: true });
    if (onPath && isDirectExecutableFile(onPath, platform)) {
      checks.push({
        id: 'agentapi',
        title: 'Antigravity 投递通道 (language_server / agentapi)',
        title_en: 'Antigravity Delivery Binary (language_server / agentapi)',
        status: 'pass',
        summary: '已在 PATH 中定位 agentapi',
        summary_en: 'Resolved agentapi on PATH',
        detail: onPath,
        detail_en: onPath
      });
    } else {
      checks.push({
        id: 'agentapi',
        title: 'Antigravity 投递通道 (language_server / agentapi)',
        title_en: 'Antigravity Delivery Binary (language_server / agentapi)',
        status: 'warn',
        summary: '外部环境暂未探测到 language_server',
        summary_en: 'language_server not detected outside Antigravity',
        detail: '未在默认目录、运行进程或注册表中找到 Antigravity 安装目录；Sidecar 在客户端内部运行时会自动注入 ANTIGRAVITY_AGENTAPI_EXE。',
        detail_en: 'Sidecar inside Antigravity automatically receives ANTIGRAVITY_AGENTAPI_EXE at runtime.'
      });
    }
  }

  // 5. ~/.codex/config.toml [mcp_servers.codex_bridge] registration match
  if (!existsSync(paths.codexConfigPath)) {
    checks.push({
      id: 'codex_config',
      title: 'Codex MCP 配置 (config.toml)',
      title_en: 'Codex MCP Config (config.toml)',
      status: 'fail',
      summary: '未找到 ~/.codex/config.toml',
      summary_en: '~/.codex/config.toml not found',
      detail: `缺失文件: ${paths.codexConfigPath}（请重新运行 install.ps1 / install.sh 同步配置）`,
      detail_en: `Missing file: ${paths.codexConfigPath} (re-run install.ps1 / install.sh)`
    });
  } else {
    try {
      const rawToml = readFileSync(paths.codexConfigPath, 'utf8');
      const stripped = stripMcpServerFromToml(rawToml, 'codex_bridge');
      if (!stripped.hadSection) {
        checks.push({
          id: 'codex_config',
          title: 'Codex MCP 配置 (config.toml)',
          title_en: 'Codex MCP Config (config.toml)',
          status: 'fail',
          summary: '尚未注册 [mcp_servers.codex_bridge]',
          summary_en: '[mcp_servers.codex_bridge] is not registered',
          detail: `${paths.codexConfigPath} 中未包含 codex_bridge 配置段，请重新运行安装器。`,
          detail_en: `No codex_bridge section found in ${paths.codexConfigPath}; re-run the installer.`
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
            title_en: 'Codex MCP Config (config.toml)',
            status: 'fail',
            summary: 'config.toml 中的运行环境路径无效或已变更',
            summary_en: 'Runtime command path in config.toml is missing or invalid',
            detail: `command = ${parsedMcp.command || '(空)'} 不可用，请重新运行安装器刷新路径。`,
            detail_en: `command = ${parsedMcp.command || '(empty)'} is unavailable; re-run the installer.`
          });
        } else if (!scriptArg || !scriptExists || !hasCodexRoleArgs) {
          checks.push({
            id: 'codex_config',
            title: 'Codex MCP 配置 (config.toml)',
            title_en: 'Codex MCP Config (config.toml)',
            status: 'fail',
            summary: 'config.toml 中的桥接脚本参数不完整或文件缺失',
            summary_en: 'Bridge script arguments in config.toml are incomplete or missing',
            detail: `args = ${JSON.stringify(parsedMcp.args)}（期望指向存在的 bridge.mjs mcp codex）`,
            detail_en: `args = ${JSON.stringify(parsedMcp.args)} (expected existing bridge.mjs mcp codex)`
          });
        } else if (
          existsSync(paths.installedBridgeScript)
          && normalizeComparablePath(scriptArg, platform) !== normalizeComparablePath(paths.installedBridgeScript, platform)
        ) {
          checks.push({
            id: 'codex_config',
            title: 'Codex MCP 配置 (config.toml)',
            title_en: 'Codex MCP Config (config.toml)',
            status: 'warn',
            summary: '已注册但指向另一处桥接脚本副本',
            summary_en: 'Registered, but points to another bridge script copy',
            detail: `当前指向 ${scriptArg}（标准插件路径为 ${paths.installedBridgeScript}）`,
            detail_en: `Currently points to ${scriptArg} (standard plugin path: ${paths.installedBridgeScript})`
          });
        } else {
          checks.push({
            id: 'codex_config',
            title: 'Codex MCP 配置 (config.toml)',
            title_en: 'Codex MCP Config (config.toml)',
            status: 'pass',
            summary: '[mcp_servers.codex_bridge] 已就绪且路径匹配',
            summary_en: '[mcp_servers.codex_bridge] ready and path matches',
            detail: `${paths.codexConfigPath}（首次安装后请在 Codex 新建一条对话以加载工具）`,
            detail_en: `${paths.codexConfigPath} (start a new Codex chat once after install to load tools)`
          });
        }
      }
    } catch (err) {
      checks.push({
        id: 'codex_config',
        title: 'Codex MCP 配置 (config.toml)',
        title_en: 'Codex MCP Config (config.toml)',
        status: 'fail',
        summary: '读取 config.toml 失败',
        summary_en: 'Failed to read config.toml',
        detail: `${paths.codexConfigPath} (${err?.message || err})`,
        detail_en: `${paths.codexConfigPath} (${err?.message || err})`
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
      title_en: 'Local Codex CLI / Desktop Binary',
      status: 'pass',
      summary: `已定位本地 codex 可执行文件${hasCodexStateDb ? '（含本地会话库）' : ''}`,
      summary_en: `Resolved local codex executable${hasCodexStateDb ? ' (with local state DB)' : ''}`,
      detail: dispBin,
      detail_en: dispBin
    });
  } else {
    checks.push({
      id: 'codex_cli',
      title: '本地 Codex CLI / Desktop 探测',
      title_en: 'Local Codex CLI / Desktop Binary',
      status: 'warn',
      summary: '未在 PATH 或应用商店目录探测到 codex 可执行文件',
      summary_en: 'codex executable not found on PATH or WindowsApps',
      detail: 'send_task / submit_result 任务派发不受影响；notify_codex 将自动回退为仅保存/MCP 轮询模式 (poll_only)。',
      detail_en: 'send_task / submit_result still work; notify_codex falls back to poll_only mode.'
    });
  }

  const ignoreAmbientHomeEnv = shouldIgnoreAmbientAntigravityEnv(rawOptions.home, rawOptions.env);
  const claudeDetectEnv = ignoreAmbientHomeEnv
    ? { ...env, AGY_CLAUDE_CONFIG: '', CLAUDE_CONFIG_DIR: '' }
    : env;
  const claudeDetected = detectClaudeCodeInstalled({
    claudeConfigPath: paths.claudeConfigPath,
    claudeCli,
    home: paths.home,
    env: claudeDetectEnv,
    platform,
    spawnSyncFn
  });
  const claudeInspect = inspectClaudeMcpConfig(paths.claudeConfigPath, { serverName: 'codex_bridge' });
  let claudeCmdExists = false;
  if (claudeInspect.validJson && claudeInspect.hasServer && claudeInspect.entry?.command) {
    const claudeCmdFs = toFsPath(claudeInspect.entry.command, platform);
    const looksLikePath = claudeCmdFs.includes('/') || claudeCmdFs.includes('\\');
    claudeCmdExists = looksLikePath
      ? isLaunchableMcpCommandFile(claudeCmdFs, platform)
      : Boolean(findCommandOnPath(claudeCmdFs, { platform, env: claudeDetectEnv, spawnSyncFn }));
  }
  appendClaudeDoctorCheck({
    checks,
    paths,
    platform,
    claudeDetected,
    claudeInspect,
    claudeCmdExists
  });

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
      codexConfigPath: paths.codexConfigPath,
      claudeConfigPath: paths.claudeConfigPath
    },
    claude: {
      detected: claudeDetected.detected,
      reason: claudeDetected.reason,
      configPath: paths.claudeConfigPath,
      validJson: claudeInspect.validJson,
      hasServer: claudeInspect.hasServer,
      cliPath: claudeDetected.cliPath
    },
    summary,
    checks
  };
}

const MAX_ASYNC_PROBE_BYTES = 65536;

export function runAsyncProbe(
  command,
  args = [],
  {
    platform = process.platform,
    env = process.env,
    timeoutMs = 1500,
    windowsVerbatimArguments = false,
    spawnFn = spawn,
    spawnSyncFn = null
  } = {}
) {
  let effectiveCmd = command;
  let effectiveArgs = args;
  let effectiveEnv = env;
  let effectiveVerbatim = windowsVerbatimArguments;
  if (platform === 'win32' && /\.(?:cmd|bat)$/i.test(String(command || ''))) {
    try {
      const spec = buildWindowsCmdBatchInvocation(command, args, env);
      effectiveCmd = spec.comSpec;
      effectiveArgs = spec.cmdArgs;
      effectiveEnv = spec.env;
      effectiveVerbatim = true;
    } catch (err) {
      return Promise.resolve({ error: err, status: null, stdout: '', stderr: '' });
    }
  }

  if (typeof spawnSyncFn === 'function') {
    return Promise.resolve().then(() => {
      try {
        return spawnSyncFn(effectiveCmd, effectiveArgs, {
          encoding: 'utf8',
          windowsHide: true,
          windowsVerbatimArguments: effectiveVerbatim,
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: timeoutMs,
          env: effectiveEnv
        });
      } catch (err) {
        return { error: err, status: null, stdout: '', stderr: '' };
      }
    });
  }

  return new Promise(resolvePromise => {
    let settled = false;
    let timedOut = false;
    let outBytes = 0;
    let errBytes = 0;
    const outChunks = [];
    const errChunks = [];
    let timer = null;
    let child = null;
    let killTreePromise = null;

    const finish = result => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      const releaseAndResolve = () => {
        try { child?.stdout?.destroy?.(); } catch {}
        try { child?.stderr?.destroy?.(); } catch {}
        try { child?.unref?.(); } catch {}
        resolvePromise(result);
      };
      if (killTreePromise) {
        void killTreePromise.finally(releaseAndResolve);
      } else {
        releaseAndResolve();
      }
    };

    try {
      child = spawnFn(effectiveCmd, effectiveArgs, {
        windowsHide: true,
        windowsVerbatimArguments: effectiveVerbatim,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: effectiveEnv,
        ...(platform !== 'win32' ? { detached: true } : {})
      });
    } catch (err) {
      finish({ error: err, status: null, stdout: '', stderr: '' });
      return;
    }

    if (child?.stdout) {
      child.stdout.on('data', chunk => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
        if (outBytes < MAX_ASYNC_PROBE_BYTES) {
          const take = buf.subarray(0, MAX_ASYNC_PROBE_BYTES - outBytes);
          outChunks.push(take);
          outBytes += take.length;
        }
      });
    }
    if (child?.stderr) {
      child.stderr.on('data', chunk => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
        if (errBytes < MAX_ASYNC_PROBE_BYTES) {
          const take = buf.subarray(0, MAX_ASYNC_PROBE_BYTES - errBytes);
          errChunks.push(take);
          errBytes += take.length;
        }
      });
    }

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        killTreePromise = killChildTree(child, platform);
        void killTreePromise.finally(() => {
          finish({
            error: new Error(`Probe timed out after ${timeoutMs}ms`),
            status: null,
            stdout: Buffer.concat(outChunks).toString('utf8'),
            stderr: Buffer.concat(errChunks).toString('utf8')
          });
        });
      }, timeoutMs);
    }

    child.on('error', err => {
      finish({
        error: timedOut ? new Error(`Probe timed out after ${timeoutMs}ms`) : err,
        status: null,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8')
      });
    });

    child.on('close', code => {
      finish({
        error: timedOut ? new Error(`Probe timed out after ${timeoutMs}ms`) : null,
        status: timedOut ? null : code,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8')
      });
    });
  });
}

async function findCommandOnPathAsync(
  cmdName,
  {
    platform = process.platform,
    env = process.env,
    spawnFn = spawn,
    spawnSyncFn = null,
    directExeOnly = false,
    timeoutMs = 800
  } = {}
) {
  if (typeof cmdName !== 'string' || !cmdName.trim() || /^[-/]/.test(cmdName.trim()) || /[\0\r\n]/.test(cmdName)) {
    return '';
  }
  const rawPathEnv = typeof env?.PATH === 'string' && env.PATH
    ? env.PATH
    : (typeof env?.Path === 'string' ? env.Path : '');
  if (rawPathEnv && !spawnSyncFn && spawnFn === spawn) {
    const sep = platform === 'win32' ? ';' : (platform === 'darwin' || platform === 'linux' ? ':' : delimiter);
    const pathDirs = rawPathEnv.split(sep).map(s => s.trim().replace(/^"+|"+$/g, '')).filter(Boolean);
    if (platform === 'win32') {
      const hasExt = /\.[A-Za-z0-9]+$/.test(cmdName);
      const exts = directExeOnly ? ['.exe', '.com'] : ['.exe', '.com', '.cmd', '.bat'];
      for (const dirEntry of pathDirs) {
        if (hasExt) {
          const cand = join(dirEntry, cmdName);
          if (directExeOnly ? isDirectExecutableFile(cand, platform) : isLaunchableMcpCommandFile(cand, platform)) {
            return cand;
          }
        } else {
          for (const ext of exts) {
            const cand = join(dirEntry, `${cmdName}${ext}`);
            if (directExeOnly ? isDirectExecutableFile(cand, platform) : isLaunchableMcpCommandFile(cand, platform)) {
              return cand;
            }
          }
        }
      }
    } else {
      for (const dirEntry of pathDirs) {
        const cand = join(dirEntry, cmdName);
        if (isDirectExecutableFile(cand, platform)) {
          return cand;
        }
      }
    }
  }

  try {
    if (platform === 'win32') {
      const res = await runAsyncProbe('where.exe', [cmdName], { platform, env, timeoutMs, spawnFn, spawnSyncFn });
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
    const res = await runAsyncProbe('sh', ['-c', 'command -v "$1" 2>/dev/null || true', 'sh', cmdName], {
      platform,
      env,
      timeoutMs,
      spawnFn,
      spawnSyncFn
    });
    if (!res?.error && res?.status === 0 && res.stdout) {
      return String(res.stdout).trim().split(/\r?\n/)[0]?.trim() || '';
    }
  } catch {}
  return '';
}

async function probeCliVersionQuickAsync(
  resolvedCmd,
  {
    platform = process.platform,
    env = process.env,
    spawnFn = spawn,
    spawnSyncFn = null,
    timeoutMs = 1500
  } = {}
) {
  if (!resolvedCmd?.file) {
    return { ok: false, versionLine: '', error: 'CLI binary not found' };
  }
  const file = String(resolvedCmd.file);
  const prefixArgs = Array.isArray(resolvedCmd.prefixArgs) ? resolvedCmd.prefixArgs : [];
  const mergedEnv = {
    ...(platform === 'win32' && process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    ...(platform === 'win32' && process.env.WINDIR ? { WINDIR: process.env.WINDIR } : {}),
    ...env,
    ...(resolvedCmd.extraEnv || {})
  };
  try {
    const res = await runAsyncProbe(file, [...prefixArgs, '--version'], {
      platform,
      timeoutMs,
      env: mergedEnv,
      spawnFn,
      spawnSyncFn
    });
    if (res?.error) {
      return { ok: false, versionLine: '', error: res.error.message || String(res.error) };
    }
    const combined = `${res?.stdout || ''}\n${res?.stderr || ''}`
      .split(/\r?\n/)
      .map(s => s.trim())
      .filter(Boolean)[0] || '';
    if (res?.status === 0) {
      return { ok: true, versionLine: combined || 'ok', error: null };
    }
    return {
      ok: false,
      versionLine: combined,
      error: combined || `exit code ${res?.status ?? 'unknown'}`
    };
  } catch (err) {
    return { ok: false, versionLine: '', error: err?.message || String(err) };
  }
}

async function resolveAgentApiCommandAsync({
  agentapi,
  env = process.env,
  platform = process.platform,
  home = homedir(),
  execPath = process.execPath,
  spawnFn = spawn,
  spawnSyncFn = null
} = {}) {
  const fastResolved = resolveAgentApiCommand({
    agentapi,
    env,
    platform,
    home,
    execPath,
    spawnSyncFn: spawnSyncFn || (() => ({ status: 1, stdout: '', stderr: '' }))
  });
  if (fastResolved.file !== 'agentapi' || platform !== 'win32' || spawnSyncFn) {
    return fastResolved;
  }

  const probeEnv = spawnFn === spawn ? buildWindowsProbeEnv(env) : env;
  const sysRoot = probeEnv?.SystemRoot || process.env.SystemRoot || 'C:\\Windows';
  const defaultPsExe = join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const psCmd = (spawnFn === spawn && existsSync(defaultPsExe)) ? defaultPsExe : 'powershell.exe';
  const matchFromParsed = parsed => {
    for (const lsExe of parsed.languageServerExes || []) {
      if (existsSync(lsExe)) return { file: lsExe, prefixArgs: ['agentapi'] };
    }
    for (const dir of parsed.installDirs || []) {
      const j = String(dir).includes('\\') || /^[A-Za-z]:/.test(String(dir)) ? win32Path.join : join;
      for (const binName of ['language_server.exe', 'language_server_windows_x64.exe', 'language_server_windows_arm64.exe']) {
        const cand = j(dir, 'resources', 'bin', binName);
        if (existsSync(cand)) return { file: cand, prefixArgs: ['agentapi'] };
      }
    }
    return null;
  };

  const psRes = await runAsyncProbe(
    psCmd,
    ['-NoProfile', '-NonInteractive', '-Command', UTF8_WIN_DISCOVERY_PS_COMMAND],
    { platform, env: probeEnv, timeoutMs: 1200, spawnFn }
  );
  const psProbedOk = !psRes?.error && psRes?.status === 0;
  if (psProbedOk && psRes.stdout) {
    const foundViaPs = matchFromParsed(parseWindowsProcessPathsOutput(psRes.stdout, env));
    if (foundViaPs) return foundViaPs;
  }

  if (!psProbedOk || spawnFn !== spawn) {
    const regHives = [
      'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
      'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
      'HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall'
    ];
    for (const hive of regHives) {
      const res = await runAsyncProbe('reg.exe', ['query', hive, '/s'], {
        platform,
        env: probeEnv,
        timeoutMs: 600,
        spawnFn
      });
      if (!res?.error && res?.status === 0 && res.stdout) {
        const foundViaReg = matchFromParsed(parseWindowsUninstallRegistryOutput(res.stdout, env));
        if (foundViaReg) return foundViaReg;
      }
    }
  }
  return fastResolved;
}

function parseCodexStoreVersionDesc(a, b) {
  const parseNums = text => {
    const m = /OpenAI\.Codex_(\d+(?:\.\d+)*)_/i.exec(String(text || ''));
    return m ? m[1].split('.').map(n => Number(n) || 0) : [0];
  };
  const va = parseNums(a);
  const vb = parseNums(b);
  const len = Math.max(va.length, vb.length);
  for (let i = 0; i < len; i++) {
    const diff = (vb[i] || 0) - (va[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

async function resolveCodexCliCommandAsync({
  codexCli,
  env = process.env,
  platform = process.platform,
  home = homedir(),
  spawnFn = spawn,
  spawnSyncFn = null,
  timeoutMs = 800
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
    if (/^(?:none|disabled|false|off)$/i.test(rawOverride)) return null;
    return normalizeCandidateBinary(rawOverride, platform, env);
  }

  const rawPathEnv = typeof env?.PATH === 'string' && env.PATH
    ? env.PATH
    : (typeof env?.Path === 'string' ? env.Path : '');
  const pathSep = platform === 'win32' ? ';' : (platform === 'darwin' || platform === 'linux' ? ':' : delimiter);
  const pathDirs = rawPathEnv
    ? rawPathEnv.split(pathSep).map(s => s.trim().replace(/^"+|"+$/g, '')).filter(Boolean)
    : [];

  if (platform === 'win32') {
    const fsNativeCandidates = [];
    const fsWrapperCandidates = [];
    if (!spawnSyncFn && spawnFn === spawn) {
      for (const dirEntry of pathDirs) {
        fsNativeCandidates.push(join(dirEntry, 'codex.exe'), join(dirEntry, 'codex.com'));
        fsWrapperCandidates.push(join(dirEntry, 'codex.cmd'), join(dirEntry, 'codex.bat'));
      }
      for (const cand of fsNativeCandidates) {
        const norm = normalizeCandidateBinary(cand, platform, env);
        if (norm) return norm;
      }
    }

    const whereLines = [];
    if (spawnSyncFn || spawnFn !== spawn || pathDirs.length === 0) {
      const whereRes = await runAsyncProbe('where.exe', ['codex'], { platform, env, timeoutMs, spawnFn, spawnSyncFn });
      if (!whereRes?.error && whereRes?.status === 0 && whereRes.stdout) {
        for (const s of String(whereRes.stdout).split(/\r?\n/)) {
          const trimmed = s.trim();
          if (trimmed) whereLines.push(trimmed);
        }
      }
    }
    const nativeCandidates = [];
    const wrapperCandidates = [...fsWrapperCandidates];
    for (const line of whereLines) {
      if (/\.(?:exe|com)$/i.test(line)) nativeCandidates.push(line);
      else if (/\.(?:cmd|bat)$/i.test(line)) wrapperCandidates.push(line);
      else {
        nativeCandidates.push(`${line}.exe`, `${line}.com`);
        wrapperCandidates.push(line);
      }
    }
    for (const cand of nativeCandidates) {
      const norm = normalizeCandidateBinary(cand, platform, env);
      if (norm) return norm;
    }

    const probeEnv = (!spawnSyncFn && spawnFn === spawn) ? buildWindowsProbeEnv(env) : env;
    const regRes = await runAsyncProbe(
      'reg.exe',
      [
        'query',
        'HKCU\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages',
        '/s',
        '/v',
        'PackageRootFolder'
      ],
      { platform, env: probeEnv, timeoutMs, spawnFn, spawnSyncFn }
    );
    if (!regRes?.error && regRes?.status === 0 && regRes.stdout) {
      const storeMatches = [];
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
            storeMatches.push({ exePath, key: currentKey });
          }
        }
      }
      if (storeMatches.length > 0) {
        storeMatches.sort((a, b) => parseCodexStoreVersionDesc(a.key, b.key));
        const normStore = normalizeCandidateBinary(storeMatches[0].exePath, platform, env);
        if (normStore) return normStore;
      }
    }

    const appData = env?.APPDATA || join(home, 'AppData', 'Roaming');
    wrapperCandidates.push(join(appData, 'npm', 'codex.cmd'));
    for (const cand of wrapperCandidates) {
      const norm = normalizeCandidateBinary(cand, platform, env);
      if (norm) return norm;
    }
    return null;
  }

  const candidates = [];
  if (!spawnSyncFn && spawnFn === spawn) {
    for (const dirEntry of pathDirs) {
      candidates.push(join(dirEntry, 'codex'));
    }
  }
  if (spawnSyncFn || spawnFn !== spawn || pathDirs.length === 0) {
    const shRes = await runAsyncProbe('sh', ['-c', 'command -v codex 2>/dev/null || true'], {
      platform,
      env,
      timeoutMs,
      spawnFn,
      spawnSyncFn
    });
    if (!shRes?.error && shRes?.status === 0 && shRes.stdout) {
      const found = String(shRes.stdout).trim();
      if (found) candidates.push(found);
    }
  }
  candidates.push(
    '/Applications/Codex.app/Contents/Resources/codex',
    join(home, 'Applications', 'Codex.app', 'Contents', 'Resources', 'codex'),
    '/opt/homebrew/bin/codex',
    '/usr/local/bin/codex',
    '/usr/bin/codex'
  );
  for (const cand of candidates) {
    const norm = normalizeCandidateBinary(cand, platform, env);
    if (norm) return norm;
  }
  return null;
}

async function probeNodeCandidateAsync(
  command,
  extraEnv = {},
  {
    platform = process.platform,
    env = process.env,
    spawnFn = spawn,
    spawnSyncFn = null,
    timeoutMs = 3000
  } = {}
) {
  if (typeof command !== 'string' || !command.trim() || /[\r\n\0]/.test(command)) {
    return null;
  }
  const mergedEnv = { ...env, ...extraEnv, NODE_NO_WARNINGS: '1', NODE_USE_ENV_PROXY: '0' };
  const probeArgs = ['-p', 'JSON.stringify({v:process.versions.node,e:Boolean(process.versions.electron),p:process.execPath})'];
  const res = await runAsyncProbe(command, probeArgs, {
    platform,
    env: mergedEnv,
    timeoutMs,
    spawnFn,
    spawnSyncFn
  });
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

async function resolveExternalNodeRuntimeAsync({
  platform = process.platform,
  home = homedir(),
  env = process.env,
  execPath = process.execPath,
  versions = process.versions,
  spawnFn = spawn,
  spawnSyncFn = null
} = {}) {
  if (execPath && !versions?.electron && isSupportedNodeVersion(versions?.node)) {
    return {
      command: execPath,
      env: { NODE_NO_WARNINGS: '1', NODE_USE_ENV_PROXY: '0' },
      isElectron: false,
      version: versions.node
    };
  }

  const sysNodeCands = [];
  const onPathNode = await findCommandOnPathAsync('node', {
    platform,
    env,
    spawnFn,
    spawnSyncFn,
    directExeOnly: true,
    timeoutMs: 1200
  });
  if (onPathNode) sysNodeCands.push(onPathNode);
  if (platform === 'win32') {
    const pf = env?.ProgramFiles || 'C:\\Program Files';
    sysNodeCands.push(join(pf, 'nodejs', 'node.exe'));
  } else {
    for (const std of ['/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node', '/bin/node']) {
      sysNodeCands.push(std);
    }
  }
  for (const cand of [...new Set(sysNodeCands)]) {
    if (!existsSync(cand)) continue;
    const probed = await probeNodeCandidateAsync(cand, {}, { platform, env, spawnFn, spawnSyncFn });
    if (probed && !probed.isElectron) {
      return {
        command: probed.execPath,
        env: { NODE_NO_WARNINGS: '1', NODE_USE_ENV_PROXY: '0' },
        isElectron: false,
        version: probed.version
      };
    }
  }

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

  const embeddedCands = [];
  if (platform === 'win32') {
    const localAppData = env?.LOCALAPPDATA || join(home, 'AppData', 'Local');
    const appData = env?.APPDATA || join(home, 'AppData', 'Roaming');
    embeddedCands.push({
      command: join(localAppData, 'Programs', 'antigravity', 'Antigravity.exe'),
      extraEnv: { ELECTRON_RUN_AS_NODE: '1' }
    });
    embeddedCands.push({
      command: join(appData, 'Antigravity', 'bin', 'agy-node.cmd'),
      extraEnv: {}
    });
  } else if (platform === 'darwin') {
    const userData = env?.ANTIGRAVITY_USER_DATA_DIR || join(home, 'Library', 'Application Support', 'Antigravity');
    embeddedCands.push({ command: join(userData, 'bin', 'agy-node'), extraEnv: {} });
    embeddedCands.push({ command: '/Applications/Antigravity.app/Contents/MacOS/Electron', extraEnv: { ELECTRON_RUN_AS_NODE: '1' } });
    embeddedCands.push({ command: '/Applications/Antigravity.app/Contents/MacOS/Antigravity', extraEnv: { ELECTRON_RUN_AS_NODE: '1' } });
  } else {
    const configBase = env?.XDG_CONFIG_HOME || join(home, '.config');
    const userData = env?.ANTIGRAVITY_USER_DATA_DIR || join(configBase, 'Antigravity');
    embeddedCands.push({ command: join(userData, 'bin', 'agy-node'), extraEnv: {} });
    embeddedCands.push({ command: '/usr/share/antigravity/antigravity', extraEnv: { ELECTRON_RUN_AS_NODE: '1' } });
    embeddedCands.push({ command: '/opt/Antigravity/antigravity', extraEnv: { ELECTRON_RUN_AS_NODE: '1' } });
    embeddedCands.push({ command: '/opt/antigravity/antigravity', extraEnv: { ELECTRON_RUN_AS_NODE: '1' } });
  }

  for (const cand of embeddedCands) {
    if (!existsSync(cand.command)) continue;
    const probed = await probeNodeCandidateAsync(cand.command, cand.extraEnv, { platform, env, spawnFn, spawnSyncFn });
    if (probed) {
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

export async function runBridgeDoctorAsync(rawOptions = {}) {
  const {
    home = homedir(),
    codexHome,
    codexSqliteHome,
    claudeConfigPath,
    dbPath,
    agentapi,
    codexCli,
    claudeCli,
    version = '0.5.0-beta.1',
    env = process.env,
    platform = process.platform,
    execPath = process.execPath,
    versions = process.versions,
    spawnFn = spawn
  } = rawOptions;
  const customSpawnSyncFn = typeof rawOptions.spawnSyncFn === 'function' ? rawOptions.spawnSyncFn : null;

  const paths = resolvePaths({
    ...(rawOptions.home !== undefined ? { home } : {}),
    codexHome,
    codexSqliteHome,
    claudeConfigPath,
    dbPath,
    ...(rawOptions.env !== undefined ? { env } : {})
  });

  const checks = [];

  // 1. Node runtime & built-in node:sqlite (async runtime probe: never blocks Sidecar event loop)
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
    externalRuntime = await resolveExternalNodeRuntimeAsync({
      platform,
      home: paths.home,
      env,
      execPath,
      versions,
      spawnFn,
      spawnSyncFn: customSpawnSyncFn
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
      title_en: 'Node Runtime & node:sqlite',
      status: 'pass',
      summary: `Node v${versions.node} · node:sqlite 正常`,
      summary_en: `Node v${versions.node} · node:sqlite ready`,
      detail: `外部 MCP 运行环境: ${extLabel}`,
      detail_en: `External MCP runtime: ${extLabel}`
    });
  } else {
    const reasons = [];
    const reasonsEn = [];
    if (!currentNodeSupported) {
      reasons.push(`当前 Node 版本过低 (${versions?.node || 'unknown'} < 22.13)`);
      reasonsEn.push(`Node version too old (${versions?.node || 'unknown'} < 22.13)`);
    }
    if (!sqliteMemOk) {
      reasons.push('内置 node:sqlite 不可用');
      reasonsEn.push('Built-in node:sqlite unavailable');
    }
    if (!externalRuntime) {
      reasons.push(`未能定位外部运行环境: ${externalRuntimeErr}`);
      reasonsEn.push(`External Node runtime not found: ${externalRuntimeErr}`);
    }
    checks.push({
      id: 'node_runtime',
      title: 'Node 运行环境与 node:sqlite',
      title_en: 'Node Runtime & node:sqlite',
      status: 'fail',
      summary: '运行环境自检未通过',
      summary_en: 'Runtime self-check failed',
      detail: reasons.join('；'),
      detail_en: reasonsEn.join('; ')
    });
  }

  // 2. SQLite DB health (strictly read-only)
  let dbHealthy = false;
  let sidecarHealthy = false;
  let sidecarSeenAgo = null;
  if (!sqliteClass) {
    checks.push({
      id: 'sqlite_db',
      title: 'SQLite 状态数据库读写',
      title_en: 'SQLite State Database',
      status: 'fail',
      summary: '无法加载 node:sqlite 驱动',
      summary_en: 'Unable to load node:sqlite driver',
      detail: paths.dbPath,
      detail_en: paths.dbPath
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
        title_en: 'SQLite State Database',
        status: 'warn',
        summary: '数据库文件尚未创建（只读自检未生成新文件，首次使用或安装时将自动初始化）',
        summary_en: 'Database file not initialized yet (read-only check did not create it)',
        detail: paths.dbPath,
        detail_en: paths.dbPath
      });
    } else {
      checks.push({
        id: 'sqlite_db',
        title: 'SQLite 状态数据库读写',
        title_en: 'SQLite State Database',
        status: 'fail',
        summary: '数据库父目录不可写或路径无效',
        summary_en: 'Database parent directory is not writable or invalid',
        detail: paths.dbPath,
        detail_en: paths.dbPath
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
          title_en: 'SQLite State Database',
          status: 'fail',
          summary: `数据库完整性检查异常 (${integrityVal})`,
          summary_en: `Database integrity check failed (${integrityVal})`,
          detail: paths.dbPath,
          detail_en: paths.dbPath
        });
      } else {
        dbHealthy = true;
        checks.push({
          id: 'sqlite_db',
          title: 'SQLite 状态数据库读写',
          title_en: 'SQLite State Database',
          status: 'pass',
          summary: `只读校验与权限正常 (${journalMode.toUpperCase() || 'WAL'} · 已授权 ${authCount} 个会话)`,
          summary_en: `Read/write & integrity healthy (${journalMode.toUpperCase() || 'WAL'} · ${authCount} authorized session(s))`,
          detail: paths.dbPath,
          detail_en: paths.dbPath
        });
      }
    } catch (err) {
      checks.push({
        id: 'sqlite_db',
        title: 'SQLite 状态数据库读写',
        title_en: 'SQLite State Database',
        status: 'fail',
        summary: '数据库只读校验或读写权限检查失败',
        summary_en: 'Database read-only check or permission check failed',
        detail: `${paths.dbPath} (${err?.message || err})`,
        detail_en: `${paths.dbPath} (${err?.message || err})`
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
    const ago = sidecarSeenAgo != null ? `${sidecarSeenAgo}s 前` : '刚刚';
    const agoEn = sidecarSeenAgo != null ? `${sidecarSeenAgo}s ago` : 'just now';
    checks.push({
      id: 'sidecar_heartbeat',
      title: 'Sidecar 后台服务心跳',
      title_en: 'Sidecar Background Heartbeat',
      status: 'pass',
      summary: `在线健康（最近心跳 ${ago}）`,
      summary_en: `Online & healthy (last heartbeat ${agoEn})`,
      detail: runtimePidAlive
        ? `Sidecar 进程运行中 (PID ${runtimePid})`
        : 'Sidecar 心跳活跃',
      detail_en: runtimePidAlive
        ? `Sidecar process running (PID ${runtimePid})`
        : 'Sidecar heartbeat active'
    });
  } else {
    const seenDesc = sidecarSeenAgo != null ? `上次心跳在 ${sidecarSeenAgo}s 前` : '尚无心跳记录';
    const seenDescEn = sidecarSeenAgo != null ? `last seen ${sidecarSeenAgo}s ago` : 'no heartbeat recorded yet';
    checks.push({
      id: 'sidecar_heartbeat',
      title: 'Sidecar 后台服务心跳',
      title_en: 'Sidecar Background Heartbeat',
      status: 'warn',
      summary: `当前未检测到活跃心跳（${seenDesc}）`,
      summary_en: `No active heartbeat detected (${seenDescEn})`,
      detail: '若当前仅在独立终端运行自检属正常现象；使用桥接时请保持 Antigravity 客户端开启并已启用本插件。',
      detail_en: 'Expected when running Doctor standalone; keep Antigravity open with this plugin enabled while using the bridge.'
    });
  }

  // 4. Antigravity language_server / agentapi resolution (async)
  const explicitAgentApi = (typeof agentapi === 'string' && agentapi.trim())
    || (typeof env?.ANTIGRAVITY_AGENTAPI_EXE === 'string' && env.ANTIGRAVITY_AGENTAPI_EXE.trim())
    || '';
  const resolvedApi = await resolveAgentApiCommandAsync({
    agentapi,
    env,
    platform,
    home: paths.home,
    execPath,
    spawnFn,
    spawnSyncFn: customSpawnSyncFn
  });

  if (resolvedApi.file !== 'agentapi') {
    if (isDirectExecutableFile(resolvedApi.file, platform)) {
      const cmdDesc = resolvedApi.prefixArgs.length > 0
        ? `${resolvedApi.file} ${resolvedApi.prefixArgs.join(' ')}`
        : resolvedApi.file;
      checks.push({
        id: 'agentapi',
        title: 'Antigravity 投递通道 (language_server / agentapi)',
        title_en: 'Antigravity Delivery Binary (language_server / agentapi)',
        status: 'pass',
        summary: '已定位本地投递可执行文件',
        summary_en: 'Local delivery executable resolved',
        detail: cmdDesc,
        detail_en: cmdDesc
      });
    } else {
      const missingOrNotLaunchable = existsSync(resolvedApi.file)
        ? '指定的投递文件不可由系统直接启动（Windows 下需为 .exe/.com 可执行文件）'
        : '指定的投递可执行文件不存在';
      const missingOrNotLaunchableEn = existsSync(resolvedApi.file)
        ? 'Configured delivery binary is not directly executable'
        : 'Configured delivery binary does not exist';
      checks.push({
        id: 'agentapi',
        title: 'Antigravity 投递通道 (language_server / agentapi)',
        title_en: 'Antigravity Delivery Binary (language_server / agentapi)',
        status: explicitAgentApi ? 'fail' : 'warn',
        summary: missingOrNotLaunchable,
        summary_en: missingOrNotLaunchableEn,
        detail: resolvedApi.file,
        detail_en: resolvedApi.file
      });
    }
  } else {
    const onPath = await findCommandOnPathAsync('agentapi', {
      platform,
      env,
      spawnFn,
      spawnSyncFn: customSpawnSyncFn,
      directExeOnly: true
    });
    if (onPath && isDirectExecutableFile(onPath, platform)) {
      checks.push({
        id: 'agentapi',
        title: 'Antigravity 投递通道 (language_server / agentapi)',
        title_en: 'Antigravity Delivery Binary (language_server / agentapi)',
        status: 'pass',
        summary: '已在 PATH 中定位 agentapi',
        summary_en: 'Resolved agentapi on PATH',
        detail: onPath,
        detail_en: onPath
      });
    } else {
      checks.push({
        id: 'agentapi',
        title: 'Antigravity 投递通道 (language_server / agentapi)',
        title_en: 'Antigravity Delivery Binary (language_server / agentapi)',
        status: 'warn',
        summary: '外部环境暂未探测到 language_server',
        summary_en: 'language_server not detected outside Antigravity',
        detail: '未在默认目录、运行进程或注册表中找到 Antigravity 安装目录；Sidecar 在客户端内部运行时会自动注入 ANTIGRAVITY_AGENTAPI_EXE。',
        detail_en: 'Sidecar inside Antigravity automatically receives ANTIGRAVITY_AGENTAPI_EXE at runtime.'
      });
    }
  }

  // 5. ~/.codex/config.toml [mcp_servers.codex_bridge] registration match (async PATH lookup)
  if (!existsSync(paths.codexConfigPath)) {
    checks.push({
      id: 'codex_config',
      title: 'Codex MCP 配置 (config.toml)',
      title_en: 'Codex MCP Config (config.toml)',
      status: 'fail',
      summary: '未找到 ~/.codex/config.toml',
      summary_en: '~/.codex/config.toml not found',
      detail: `缺失文件: ${paths.codexConfigPath}（请重新运行 install.ps1 / install.sh 同步配置）`,
      detail_en: `Missing file: ${paths.codexConfigPath} (re-run install.ps1 / install.sh)`
    });
  } else {
    try {
      const rawToml = readFileSync(paths.codexConfigPath, 'utf8');
      const stripped = stripMcpServerFromToml(rawToml, 'codex_bridge');
      if (!stripped.hadSection) {
        checks.push({
          id: 'codex_config',
          title: 'Codex MCP 配置 (config.toml)',
          title_en: 'Codex MCP Config (config.toml)',
          status: 'fail',
          summary: '尚未注册 [mcp_servers.codex_bridge]',
          summary_en: '[mcp_servers.codex_bridge] is not registered',
          detail: `${paths.codexConfigPath} 中未包含 codex_bridge 配置段，请重新运行安装器。`,
          detail_en: `No codex_bridge section found in ${paths.codexConfigPath}; re-run the installer.`
        });
      } else {
        const parsedMcp = parseCodexMcpSectionDetails(stripped.removedSectionText);
        const cmdFs = toFsPath(parsedMcp.command, platform);
        const cmdLooksLikePath = cmdFs.includes('/') || cmdFs.includes('\\');
        const cmdExists = cmdFs
          ? (cmdLooksLikePath
            ? isLaunchableMcpCommandFile(cmdFs, platform)
            : Boolean(await findCommandOnPathAsync(cmdFs, {
                platform,
                env,
                spawnFn,
                spawnSyncFn: customSpawnSyncFn
              })))
          : false;
        const scriptArg = parsedMcp.args[0] ? toFsPath(parsedMcp.args[0], platform) : '';
        const hasCodexRoleArgs = parsedMcp.args[1] === 'mcp' && parsedMcp.args[2] === 'codex';
        const scriptExists = Boolean(scriptArg && existsSync(scriptArg));

        if (!parsedMcp.command || !cmdExists) {
          checks.push({
            id: 'codex_config',
            title: 'Codex MCP 配置 (config.toml)',
            title_en: 'Codex MCP Config (config.toml)',
            status: 'fail',
            summary: 'config.toml 中的运行环境路径无效或已变更',
            summary_en: 'Runtime command path in config.toml is missing or invalid',
            detail: `command = ${parsedMcp.command || '(空)'} 不可用，请重新运行安装器刷新路径。`,
            detail_en: `command = ${parsedMcp.command || '(empty)'} is unavailable; re-run the installer.`
          });
        } else if (!scriptArg || !scriptExists || !hasCodexRoleArgs) {
          checks.push({
            id: 'codex_config',
            title: 'Codex MCP 配置 (config.toml)',
            title_en: 'Codex MCP Config (config.toml)',
            status: 'fail',
            summary: 'config.toml 中的桥接脚本参数不完整或文件缺失',
            summary_en: 'Bridge script arguments in config.toml are incomplete or missing',
            detail: `args = ${JSON.stringify(parsedMcp.args)}（期望指向存在的 bridge.mjs mcp codex）`,
            detail_en: `args = ${JSON.stringify(parsedMcp.args)} (expected existing bridge.mjs mcp codex)`
          });
        } else if (
          existsSync(paths.installedBridgeScript)
          && normalizeComparablePath(scriptArg, platform) !== normalizeComparablePath(paths.installedBridgeScript, platform)
        ) {
          checks.push({
            id: 'codex_config',
            title: 'Codex MCP 配置 (config.toml)',
            title_en: 'Codex MCP Config (config.toml)',
            status: 'warn',
            summary: '已注册但指向另一处桥接脚本副本',
            summary_en: 'Registered, but points to another bridge script copy',
            detail: `当前指向 ${scriptArg}（标准插件路径为 ${paths.installedBridgeScript}）`,
            detail_en: `Currently points to ${scriptArg} (standard plugin path: ${paths.installedBridgeScript})`
          });
        } else {
          checks.push({
            id: 'codex_config',
            title: 'Codex MCP 配置 (config.toml)',
            title_en: 'Codex MCP Config (config.toml)',
            status: 'pass',
            summary: '[mcp_servers.codex_bridge] 已就绪且路径匹配',
            summary_en: '[mcp_servers.codex_bridge] ready and path matches',
            detail: `${paths.codexConfigPath}（首次安装后请在 Codex 新建一条对话以加载工具）`,
            detail_en: `${paths.codexConfigPath} (start a new Codex chat once after install to load tools)`
          });
        }
      }
    } catch (err) {
      checks.push({
        id: 'codex_config',
        title: 'Codex MCP 配置 (config.toml)',
        title_en: 'Codex MCP Config (config.toml)',
        status: 'fail',
        summary: '读取 config.toml 失败',
        summary_en: 'Failed to read config.toml',
        detail: `${paths.codexConfigPath} (${err?.message || err})`,
        detail_en: `${paths.codexConfigPath} (${err?.message || err})`
      });
    }
  }

  // 6. Local codex CLI / Desktop binary discovery (async)
  const resolvedCodex = await resolveCodexCliCommandAsync({
    codexCli,
    env,
    platform,
    home: paths.home,
    spawnFn,
    spawnSyncFn: customSpawnSyncFn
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
      title_en: 'Local Codex CLI / Desktop Binary',
      status: 'pass',
      summary: `已定位本地 codex 可执行文件${hasCodexStateDb ? '（含本地会话库）' : ''}`,
      summary_en: `Resolved local codex executable${hasCodexStateDb ? ' (with local state DB)' : ''}`,
      detail: dispBin,
      detail_en: dispBin
    });
  } else {
    checks.push({
      id: 'codex_cli',
      title: '本地 Codex CLI / Desktop 探测',
      title_en: 'Local Codex CLI / Desktop Binary',
      status: 'warn',
      summary: '未在 PATH 或应用商店目录探测到 codex 可执行文件',
      summary_en: 'codex executable not found on PATH or WindowsApps',
      detail: 'send_task / submit_result 任务派发不受影响；notify_codex 将自动回退为仅保存/MCP 轮询模式 (poll_only)。',
      detail_en: 'send_task / submit_result still work; notify_codex falls back to poll_only mode.'
    });
  }

  const ignoreAmbientHomeEnv = shouldIgnoreAmbientAntigravityEnv(rawOptions.home, rawOptions.env);
  const claudeDetectEnv = ignoreAmbientHomeEnv
    ? { ...env, AGY_CLAUDE_CONFIG: '', CLAUDE_CONFIG_DIR: '' }
    : env;
  const claudeDetected = detectClaudeCodeInstalled({
    claudeConfigPath: paths.claudeConfigPath,
    claudeCli,
    home: paths.home,
    env: claudeDetectEnv,
    platform,
    ...(customSpawnSyncFn ? { spawnSyncFn: customSpawnSyncFn } : {})
  });
  const claudeInspect = inspectClaudeMcpConfig(paths.claudeConfigPath, { serverName: 'codex_bridge' });
  let claudeCmdExists = false;
  if (claudeInspect.validJson && claudeInspect.hasServer && claudeInspect.entry?.command) {
    const claudeCmdFs = toFsPath(claudeInspect.entry.command, platform);
    const looksLikePath = claudeCmdFs.includes('/') || claudeCmdFs.includes('\\');
    claudeCmdExists = looksLikePath
      ? isLaunchableMcpCommandFile(claudeCmdFs, platform)
      : Boolean(await findCommandOnPathAsync(claudeCmdFs, {
          platform,
          env: claudeDetectEnv,
          spawnFn,
          spawnSyncFn: customSpawnSyncFn
        }));
  }
  appendClaudeDoctorCheck({
    checks,
    paths,
    platform,
    claudeDetected,
    claudeInspect,
    claudeCmdExists
  });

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
      codexConfigPath: paths.codexConfigPath,
      claudeConfigPath: paths.claudeConfigPath
    },
    claude: {
      detected: claudeDetected.detected,
      reason: claudeDetected.reason,
      configPath: paths.claudeConfigPath,
      validJson: claudeInspect.validJson,
      hasServer: claudeInspect.hasServer,
      cliPath: claudeDetected.cliPath
    },
    summary,
    checks
  };
}

export async function runConnectivityPing(rawOptions = {}) {
  const startedTotal = performance.now();
  const {
    home = homedir(),
    codexHome,
    codexSqliteHome,
    claudeConfigPath,
    dbPath,
    agentapi,
    codexCli,
    claudeCli,
    conversation_id,
    inSidecarProcess = false,
    env = process.env,
    platform = process.platform,
    execPath = process.execPath,
    spawnFn = spawn
  } = rawOptions;
  const customSpawnSyncFn = typeof rawOptions.spawnSyncFn === 'function' ? rawOptions.spawnSyncFn : null;

  const paths = resolvePaths({
    ...(rawOptions.home !== undefined ? { home } : {}),
    codexHome,
    codexSqliteHome,
    claudeConfigPath,
    dbPath,
    ...(rawOptions.env !== undefined ? { env } : {})
  });

  const cleanConvId = typeof conversation_id === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(conversation_id.trim())
    ? conversation_id.trim().toLowerCase()
    : null;

  const hops = [];
  const elapsedMs = t0 => Math.max(0, Number((performance.now() - t0).toFixed(1)));

  // Hop 1: sidecar_db (Sidecar HTTP <-> SQLite WAL round-trip + heartbeat freshness)
  let pairedCodexThreadId = null;
  {
    const t0 = performance.now();
    let sqliteClass = null;
    try {
      const mod = process.getBuiltinModule?.('node:sqlite')
        || createRequire(import.meta.url)('node:sqlite');
      sqliteClass = mod?.DatabaseSync || null;
    } catch {}

    if (!sqliteClass) {
      hops.push({
        id: 'sidecar_db',
        title: 'Sidecar <-> SQLite 状态库',
        title_en: 'Sidecar <-> SQLite WAL',
        status: 'fail',
        skipped: false,
        latency_ms: elapsedMs(t0),
        summary: '无法加载内置 node:sqlite',
        summary_en: 'Built-in node:sqlite unavailable',
        detail: paths.dbPath,
        detail_en: paths.dbPath
      });
    } else if (!existsSync(paths.dbPath)) {
      hops.push({
        id: 'sidecar_db',
        title: 'Sidecar <-> SQLite 状态库',
        title_en: 'Sidecar <-> SQLite WAL',
        status: 'warn',
        skipped: false,
        latency_ms: elapsedMs(t0),
        summary: '数据库文件尚未创建（只读探测未写入）',
        summary_en: 'Database file not initialized yet (read-only ping)',
        detail: paths.dbPath,
        detail_en: paths.dbPath
      });
    } else {
      let conn = null;
      try {
        conn = new sqliteClass(paths.dbPath, { readOnly: true, timeout: 1500 });
        const pingRow = conn.prepare('SELECT 1 AS ok').get();
        const journalRow = conn.prepare('PRAGMA journal_mode').get();
        const journalMode = String(journalRow?.journal_mode || 'wal').toUpperCase();
        let seenAgo = null;
        let heartbeatFresh = Boolean(inSidecarProcess);
        try {
          const seenRow = conn.prepare("SELECT value FROM settings WHERE key = 'sidecar_seen'").get();
          if (seenRow && seenRow.value != null && Number.isFinite(Number(seenRow.value))) {
            const nowSecVal = typeof rawOptions.now === 'function' ? rawOptions.now() : (Date.now() / 1000);
            seenAgo = Math.max(0, Number((nowSecVal - Number(seenRow.value)).toFixed(1)));
            heartbeatFresh = seenAgo <= SIDECAR_HEALTHY_SEC || Boolean(inSidecarProcess);
          }
        } catch {}
        if (cleanConvId) {
          try {
            const authRow = conn.prepare(
              'SELECT codex_thread_id FROM authorized_conversations WHERE lower(conversation_id) = ?'
            ).get(cleanConvId);
            if (authRow?.codex_thread_id) {
              pairedCodexThreadId = String(authRow.codex_thread_id).trim();
            }
          } catch {}
        }
        conn.close();
        conn = null;

        if (pingRow?.ok !== 1) {
          throw new Error('SQLite round-trip SELECT 1 failed');
        }
        if (heartbeatFresh) {
          const beatZh = seenAgo != null ? `心跳 ${seenAgo}s 前` : '当前 Sidecar 在线';
          const beatEn = seenAgo != null ? `heartbeat ${seenAgo}s ago` : 'Sidecar HTTP active';
          hops.push({
            id: 'sidecar_db',
            title: 'Sidecar <-> SQLite 状态库',
            title_en: 'Sidecar <-> SQLite WAL',
            status: 'pass',
            skipped: false,
            latency_ms: elapsedMs(t0),
            summary: `${journalMode} 读写往返正常（${beatZh}）`,
            summary_en: `${journalMode} round-trip OK (${beatEn})`,
            detail: paths.dbPath,
            detail_en: paths.dbPath
          });
        } else {
          const beatZh = seenAgo != null ? `上次心跳 ${seenAgo}s 前` : '尚无心跳记录';
          const beatEn = seenAgo != null ? `last heartbeat ${seenAgo}s ago` : 'no heartbeat yet';
          hops.push({
            id: 'sidecar_db',
            title: 'Sidecar <-> SQLite 状态库',
            title_en: 'Sidecar <-> SQLite WAL',
            status: 'warn',
            skipped: false,
            latency_ms: elapsedMs(t0),
            summary: `${journalMode} 可读，但 Sidecar 心跳未活跃（${beatZh}）`,
            summary_en: `${journalMode} readable, but Sidecar heartbeat inactive (${beatEn})`,
            detail: paths.dbPath,
            detail_en: paths.dbPath
          });
        }
      } catch (err) {
        hops.push({
          id: 'sidecar_db',
          title: 'Sidecar <-> SQLite 状态库',
          title_en: 'Sidecar <-> SQLite WAL',
          status: 'fail',
          skipped: false,
          latency_ms: elapsedMs(t0),
          summary: 'SQLite 只读往返检测失败',
          summary_en: 'SQLite read-only round-trip failed',
          detail: `${paths.dbPath} (${err?.message || err})`,
          detail_en: `${paths.dbPath} (${err?.message || err})`
        });
      } finally {
        try { conn?.close(); } catch {}
      }
    }
  }

  // Hop 2: agentapi (Antigravity language_server / agentapi binary resolution & executability)
  {
    const t0 = performance.now();
    const explicitAgentApi = (typeof agentapi === 'string' && agentapi.trim())
      || (typeof env?.ANTIGRAVITY_AGENTAPI_EXE === 'string' && env.ANTIGRAVITY_AGENTAPI_EXE.trim())
      || '';
    const resolvedApi = await resolveAgentApiCommandAsync({
      agentapi,
      env,
      platform,
      home: paths.home,
      execPath,
      spawnFn,
      spawnSyncFn: customSpawnSyncFn
    });

    if (resolvedApi.file !== 'agentapi') {
      if (isDirectExecutableFile(resolvedApi.file, platform)) {
        const cmdDesc = resolvedApi.prefixArgs.length > 0
          ? `${resolvedApi.file} ${resolvedApi.prefixArgs.join(' ')}`
          : resolvedApi.file;
        hops.push({
          id: 'agentapi',
          title: 'Antigravity 投递通道 (agentapi)',
          title_en: 'Antigravity Delivery (agentapi)',
          status: 'pass',
          skipped: false,
          latency_ms: elapsedMs(t0),
          summary: '投递可执行文件已就绪',
          summary_en: 'Delivery binary verified & executable',
          detail: cmdDesc,
          detail_en: cmdDesc
        });
      } else {
        hops.push({
          id: 'agentapi',
          title: 'Antigravity 投递通道 (agentapi)',
          title_en: 'Antigravity Delivery (agentapi)',
          status: explicitAgentApi ? 'fail' : 'warn',
          skipped: false,
          latency_ms: elapsedMs(t0),
          summary: existsSync(resolvedApi.file) ? '投递文件不可直接执行' : '投递可执行文件不存在',
          summary_en: existsSync(resolvedApi.file) ? 'Delivery binary is not executable' : 'Delivery binary not found',
          detail: resolvedApi.file,
          detail_en: resolvedApi.file
        });
      }
    } else {
      const onPath = await findCommandOnPathAsync('agentapi', {
        platform,
        env,
        spawnFn,
        spawnSyncFn: customSpawnSyncFn,
        directExeOnly: true,
        timeoutMs: 500
      });
      if (onPath && isDirectExecutableFile(onPath, platform)) {
        hops.push({
          id: 'agentapi',
          title: 'Antigravity 投递通道 (agentapi)',
          title_en: 'Antigravity Delivery (agentapi)',
          status: 'pass',
          skipped: false,
          latency_ms: elapsedMs(t0),
          summary: 'PATH 中已定位 agentapi',
          summary_en: 'agentapi resolved on PATH',
          detail: onPath,
          detail_en: onPath
        });
      } else {
        hops.push({
          id: 'agentapi',
          title: 'Antigravity 投递通道 (agentapi)',
          title_en: 'Antigravity Delivery (agentapi)',
          status: 'warn',
          skipped: false,
          latency_ms: elapsedMs(t0),
          summary: '外部环境暂未探测到 language_server',
          summary_en: 'language_server not detected outside Antigravity',
          detail: '在 Antigravity 客户端内运行时将自动注入 ANTIGRAVITY_AGENTAPI_EXE。',
          detail_en: 'ANTIGRAVITY_AGENTAPI_EXE is injected automatically inside Antigravity.'
        });
      }
    }
  }

  const ignoreAmbientHomeEnv = shouldIgnoreAmbientAntigravityEnv(rawOptions.home, rawOptions.env);
  const claudeDetectEnv = ignoreAmbientHomeEnv
    ? { ...env, AGY_CLAUDE_CONFIG: '', CLAUDE_CONFIG_DIR: '' }
    : env;
  const preDetectedClaude = detectClaudeCodeInstalled({
    claudeConfigPath: paths.claudeConfigPath,
    claudeCli,
    home: paths.home,
    env: claudeDetectEnv,
    platform,
    ...(customSpawnSyncFn ? { spawnSyncFn: customSpawnSyncFn } : {})
  });

  // Hop 3: codex ([mcp_servers.codex_bridge] in config.toml + codex --version + optional paired thread check)
  {
    const t0 = performance.now();
    let configOk = false;
    let configErrZh = '';
    let configErrEn = '';

    if (!existsSync(paths.codexConfigPath)) {
      configErrZh = `未找到 ${paths.codexConfigPath}`;
      configErrEn = `Missing ${paths.codexConfigPath}`;
    } else {
      try {
        const rawToml = readFileSync(paths.codexConfigPath, 'utf8');
        const stripped = stripMcpServerFromToml(rawToml, 'codex_bridge');
        if (!stripped.hadSection) {
          configErrZh = 'config.toml 未注册 [mcp_servers.codex_bridge]';
          configErrEn = '[mcp_servers.codex_bridge] missing in config.toml';
        } else {
          const parsedMcp = parseCodexMcpSectionDetails(stripped.removedSectionText);
          const cmdFs = toFsPath(parsedMcp.command, platform);
          const cmdLooksLikePath = cmdFs.includes('/') || cmdFs.includes('\\');
          const cmdExists = cmdFs
            ? (cmdLooksLikePath
              ? isLaunchableMcpCommandFile(cmdFs, platform)
              : Boolean(await findCommandOnPathAsync(cmdFs, {
                  platform,
                  env,
                  spawnFn,
                  spawnSyncFn: customSpawnSyncFn,
                  timeoutMs: 500
                })))
            : false;
          const scriptArg = parsedMcp.args[0] ? toFsPath(parsedMcp.args[0], platform) : '';
          const hasCodexRoleArgs = parsedMcp.args[1] === 'mcp' && parsedMcp.args[2] === 'codex';
          const scriptExists = Boolean(scriptArg && existsSync(scriptArg));
          if (!parsedMcp.command || !cmdExists) {
            configErrZh = `config.toml 运行命令不可用 (${parsedMcp.command || 'empty'})`;
            configErrEn = `config.toml command unavailable (${parsedMcp.command || 'empty'})`;
          } else if (!scriptArg || !scriptExists || !hasCodexRoleArgs) {
            configErrZh = 'config.toml 桥接脚本参数缺失或无效';
            configErrEn = 'config.toml bridge script args missing or invalid';
          } else {
            configOk = true;
          }
        }
      } catch (err) {
        configErrZh = `读取 config.toml 失败: ${err?.message || err}`;
        configErrEn = `Failed reading config.toml: ${err?.message || err}`;
      }
    }

    const resolvedCodex = await resolveCodexCliCommandAsync({
      codexCli,
      env,
      platform,
      home: paths.home,
      spawnFn,
      spawnSyncFn: customSpawnSyncFn,
      timeoutMs: 800
    });
    const remainingBeforeCodexMs = Math.floor(2650 - (performance.now() - startedTotal));
    const maxCodexProbeMs = preDetectedClaude.cliPath ? 1500 : 2200;
    const cliProbe = !resolvedCodex
      ? { ok: false, versionLine: '', error: 'codex CLI not found' }
      : (remainingBeforeCodexMs <= 100
        ? { ok: false, versionLine: '', error: 'ping time budget exhausted' }
        : await probeCliVersionQuickAsync(resolvedCodex, {
            platform,
            env,
            spawnFn,
            spawnSyncFn: customSpawnSyncFn,
            timeoutMs: Math.max(150, Math.min(maxCodexProbeMs, remainingBeforeCodexMs))
          }));

    const codexSqliteDir = resolveCodexSqliteDir({
      codexSqliteHome: paths.codexSqliteHome,
      codexHome: paths.codexHome,
      home: paths.home,
      env
    });
    const stateDbPath = resolveLatestCodexSqliteFile(codexSqliteDir, 'state', 'state_5.sqlite');
    const hasCodexStateDb = Boolean(stateDbPath && existsSync(stateDbPath));

    let pairedThreadFound = null;
    let pairedThreadTitle = null;
    if (pairedCodexThreadId) {
      const meta = lookupCodexThreadMetadata(pairedCodexThreadId, { codexSqliteDir });
      pairedThreadFound = Boolean(meta.found);
      pairedThreadTitle = meta.title || null;
    }

    if (!configOk) {
      hops.push({
        id: 'codex',
        title: 'OpenAI Codex 连通性',
        title_en: 'OpenAI Codex Connectivity',
        status: 'fail',
        skipped: false,
        latency_ms: elapsedMs(t0),
        paired_codex_thread_id: pairedCodexThreadId,
        paired_thread_found: pairedThreadFound,
        summary: configErrZh,
        summary_en: configErrEn,
        detail: paths.codexConfigPath,
        detail_en: paths.codexConfigPath
      });
    } else if (!cliProbe.ok) {
      hops.push({
        id: 'codex',
        title: 'OpenAI Codex 连通性',
        title_en: 'OpenAI Codex Connectivity',
        status: 'warn',
        skipped: false,
        latency_ms: elapsedMs(t0),
        paired_codex_thread_id: pairedCodexThreadId,
        paired_thread_found: pairedThreadFound,
        summary: 'MCP 配置正常，但未探测到可用 codex CLI',
        summary_en: 'MCP config ready, but codex CLI probe was unavailable',
        detail: `${paths.codexConfigPath} (${cliProbe.error || 'codex --version unavailable'})`,
        detail_en: `${paths.codexConfigPath} (${cliProbe.error || 'codex --version unavailable'})`
      });
    } else if (pairedCodexThreadId && hasCodexStateDb && pairedThreadFound === false) {
      hops.push({
        id: 'codex',
        title: 'OpenAI Codex 连通性',
        title_en: 'OpenAI Codex Connectivity',
        status: 'warn',
        skipped: false,
        latency_ms: elapsedMs(t0),
        paired_codex_thread_id: pairedCodexThreadId,
        paired_thread_found: false,
        summary: `Codex CLI 就绪 (${cliProbe.versionLine})，但配对线程未在本地库中找到`,
        summary_en: `Codex CLI ready (${cliProbe.versionLine}), but paired thread was not found in local SQLite`,
        detail: `配对线程: ${pairedCodexThreadId}`,
        detail_en: `Paired thread: ${pairedCodexThreadId}`
      });
    } else {
      const threadNoteZh = pairedCodexThreadId
        ? (pairedThreadFound
          ? ` · 配对线程已验证 (${pairedThreadTitle || pairedCodexThreadId.slice(0, 8)})`
          : ` · 已记录配对线程 ${pairedCodexThreadId.slice(0, 8)}`)
        : '';
      const threadNoteEn = pairedCodexThreadId
        ? (pairedThreadFound
          ? ` · paired thread verified (${pairedThreadTitle || pairedCodexThreadId.slice(0, 8)})`
          : ` · paired thread ${pairedCodexThreadId.slice(0, 8)}`)
        : '';
      hops.push({
        id: 'codex',
        title: 'OpenAI Codex 连通性',
        title_en: 'OpenAI Codex Connectivity',
        status: 'pass',
        skipped: false,
        latency_ms: elapsedMs(t0),
        paired_codex_thread_id: pairedCodexThreadId,
        paired_thread_found: pairedThreadFound,
        summary: `MCP 配置与 CLI 正常 (${cliProbe.versionLine})${threadNoteZh}`,
        summary_en: `MCP config & CLI ready (${cliProbe.versionLine})${threadNoteEn}`,
        detail: resolvedCodex.file,
        detail_en: resolvedCodex.file
      });
    }
  }

  // Hop 4: claude_code (mcpServers.codex_bridge in ~/.claude.json + claude CLI probe; skipped when not installed!)
  {
    const t0 = performance.now();
    const detected = preDetectedClaude;

    if (!detected.detected) {
      hops.push({
        id: 'claude_code',
        title: 'Claude Code 兼容层',
        title_en: 'Claude Code Compatibility',
        status: 'not_installed',
        skipped: true,
        installed: false,
        latency_ms: elapsedMs(t0),
        summary: '未安装 Claude Code（已跳过）',
        summary_en: 'Claude Code not installed (skipped)',
        detail: '可选客户端；仅使用 Codex 时不影响整体连通状态。',
        detail_en: 'Optional peer client; skipped cleanly on Codex-only hosts.'
      });
    } else {
      let receiptSkipClaude = false;
      if (existsSync(paths.receiptPath)) {
        try {
          const parsedReceipt = JSON.parse(readFileSync(paths.receiptPath, 'utf8'));
          receiptSkipClaude = Boolean(parsedReceipt?.options?.skipClaude);
        } catch {}
      }
      const cfgInspect = inspectClaudeMcpConfig(paths.claudeConfigPath, { serverName: 'codex_bridge' });

      if (cfgInspect.validJson && !cfgInspect.hasServer && receiptSkipClaude) {
        hops.push({
          id: 'claude_code',
          title: 'Claude Code 兼容层',
          title_en: 'Claude Code Compatibility',
          status: 'skipped',
          skipped: true,
          installed: true,
          latency_ms: elapsedMs(t0),
          summary: '已按 --skip-claude 跳过配置（已跳过）',
          summary_en: 'Claude Code opted out via --skip-claude (skipped)',
          detail: '安装时已显式跳过 Claude Code 配置；如需启用请运行 install --claude。',
          detail_en: 'Skipped per --skip-claude install receipt; run install --claude to enable.'
        });
      } else {
        let serverEntryErrZh = '';
        let serverEntryErrEn = '';
        if (cfgInspect.validJson && cfgInspect.hasServer && cfgInspect.entry) {
          const claudeCmdFs = toFsPath(cfgInspect.entry.command || '', platform);
          const claudeCmdLooksLikePath = claudeCmdFs.includes('/') || claudeCmdFs.includes('\\');
          const claudeCmdExists = claudeCmdFs
            ? (claudeCmdLooksLikePath
              ? isLaunchableMcpCommandFile(claudeCmdFs, platform)
              : Boolean(await findCommandOnPathAsync(claudeCmdFs, {
                  platform,
                  env: claudeDetectEnv,
                  spawnFn,
                  spawnSyncFn: customSpawnSyncFn,
                  timeoutMs: 350
                })))
            : false;
          const claudeArgs = Array.isArray(cfgInspect.entry.args) ? cfgInspect.entry.args.map(String) : [];
          const claudeScriptArg = claudeArgs[0] ? toFsPath(claudeArgs[0], platform) : '';
          const hasClaudeRoleArgs = claudeArgs[1] === 'mcp' && claudeArgs[2] === 'codex';
          const claudeScriptExists = Boolean(claudeScriptArg && existsSync(claudeScriptArg));

          if (!claudeCmdFs || !claudeCmdExists) {
            serverEntryErrZh = `~/.claude.json 运行命令不可用 (${cfgInspect.entry.command || 'empty'})`;
            serverEntryErrEn = `~/.claude.json command unavailable (${cfgInspect.entry.command || 'empty'})`;
          } else if (!claudeScriptArg || !claudeScriptExists || !hasClaudeRoleArgs) {
            serverEntryErrZh = '~/.claude.json 桥接脚本参数缺失或无效';
            serverEntryErrEn = '~/.claude.json bridge script args missing or invalid';
          }
        }

        const remainingBeforeClaudeMs = Math.floor(2750 - (performance.now() - startedTotal));
        const cliProbe = !detected.cliPath
          ? { ok: false, versionLine: '', error: 'claude CLI not on PATH' }
          : (remainingBeforeClaudeMs <= 100
            ? { ok: false, versionLine: '', error: 'ping time budget exhausted' }
            : await probeCliVersionQuickAsync(
                { file: detected.cliPath },
                {
                  platform,
                  env: claudeDetectEnv,
                  spawnFn,
                  spawnSyncFn: customSpawnSyncFn,
                  timeoutMs: Math.max(150, Math.min(900, remainingBeforeClaudeMs))
                }
              ));

        if (!cfgInspect.validJson) {
          hops.push({
            id: 'claude_code',
            title: 'Claude Code 兼容层',
            title_en: 'Claude Code Compatibility',
            status: 'fail',
            skipped: false,
            installed: true,
            latency_ms: elapsedMs(t0),
            summary: '~/.claude.json JSON 格式损坏',
            summary_en: '~/.claude.json contains invalid JSON',
            detail: cfgInspect.error || paths.claudeConfigPath,
            detail_en: cfgInspect.error || paths.claudeConfigPath
          });
        } else if (!cfgInspect.hasServer) {
          hops.push({
            id: 'claude_code',
            title: 'Claude Code 兼容层',
            title_en: 'Claude Code Compatibility',
            status: 'warn',
            skipped: false,
            installed: true,
            latency_ms: elapsedMs(t0),
            summary: '检测到 Claude Code，但尚未写入 mcpServers.codex_bridge',
            summary_en: 'Claude Code detected, but mcpServers.codex_bridge is not registered',
            detail: `可运行 install --claude 写入 ${paths.claudeConfigPath}`,
            detail_en: `Run install --claude to configure ${paths.claudeConfigPath}`
          });
        } else if (serverEntryErrZh) {
          hops.push({
            id: 'claude_code',
            title: 'Claude Code 兼容层',
            title_en: 'Claude Code Compatibility',
            status: 'fail',
            skipped: false,
            installed: true,
            latency_ms: elapsedMs(t0),
            summary: serverEntryErrZh,
            summary_en: serverEntryErrEn,
            detail: paths.claudeConfigPath,
            detail_en: paths.claudeConfigPath
          });
        } else if (detected.cliPath && !cliProbe.ok) {
          hops.push({
            id: 'claude_code',
            title: 'Claude Code 兼容层',
            title_en: 'Claude Code Compatibility',
            status: 'warn',
            skipped: false,
            installed: true,
            latency_ms: elapsedMs(t0),
            summary: 'mcpServers.codex_bridge 已配置，但 claude CLI 探测返回异常',
            summary_en: 'mcpServers.codex_bridge configured, but claude CLI probe failed',
            detail: `${detected.cliPath} (${cliProbe.error || 'probe failed'})`,
            detail_en: `${detected.cliPath} (${cliProbe.error || 'probe failed'})`
          });
        } else {
          const verSuffix = cliProbe.ok && cliProbe.versionLine ? ` (${cliProbe.versionLine})` : '';
          hops.push({
            id: 'claude_code',
            title: 'Claude Code 兼容层',
            title_en: 'Claude Code Compatibility',
            status: 'pass',
            skipped: false,
            installed: true,
            latency_ms: elapsedMs(t0),
            summary: `mcpServers.codex_bridge 已就绪${verSuffix}`,
            summary_en: `mcpServers.codex_bridge ready${verSuffix}`,
            detail: detected.cliPath || paths.claudeConfigPath,
            detail_en: detected.cliPath || paths.claudeConfigPath
          });
        }
      }
    }
  }

  const passCount = hops.filter(h => h.status === 'pass').length;
  const warnCount = hops.filter(h => h.status === 'warn').length;
  const failCount = hops.filter(h => h.status === 'fail').length;
  const skippedCount = hops.filter(h => h.skipped || h.status === 'not_installed' || h.status === 'skipped').length;
  const overall = failCount > 0 ? 'fail' : (warnCount > 0 ? 'warn' : 'pass');
  const totalLatencyMs = elapsedMs(startedTotal);

  return {
    ok: failCount === 0,
    overall,
    conversation_id: cleanConvId,
    total_latency_ms: totalLatencyMs,
    checked_at: Math.floor(Date.now() / 1000),
    summary: {
      pass: passCount,
      warn: warnCount,
      fail: failCount,
      skipped: skippedCount,
      total: hops.length
    },
    hops
  };
}

export function formatPingReportText(report) {
  const badgeFor = st => {
    if (st === 'pass') return '[PASS]';
    if (st === 'warn') return '[WARN]';
    if (st === 'fail') return '[FAIL]';
    return '[SKIP]';
  };
  const lines = [
    `Connectivity Ping — ${report.overall.toUpperCase()} (${report.total_latency_ms}ms)`,
    ''
  ];
  for (const hop of report.hops || []) {
    lines.push(`${badgeFor(hop.status)} ${hop.title} (${hop.latency_ms}ms): ${hop.summary}`);
    if (hop.detail) {
      lines.push(`       ${hop.detail}`);
    }
  }
  return `${lines.join('\n')}\n`;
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
