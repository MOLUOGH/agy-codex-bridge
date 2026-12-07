import { spawnSync } from 'node:child_process';
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  readFileSync,
  statSync
} from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { atomicWriteJson } from './paths.mjs';

export function resolveClaudeConfigPath({
  claudeConfigPath,
  home = homedir(),
  env = process.env
} = {}) {
  if (typeof claudeConfigPath === 'string' && claudeConfigPath.trim()) {
    return resolve(claudeConfigPath.trim());
  }
  if (typeof env?.AGY_CLAUDE_CONFIG === 'string' && env.AGY_CLAUDE_CONFIG.trim()) {
    return resolve(env.AGY_CLAUDE_CONFIG.trim());
  }
  if (typeof env?.CLAUDE_CONFIG_DIR === 'string' && env.CLAUDE_CONFIG_DIR.trim()) {
    return resolve(join(env.CLAUDE_CONFIG_DIR.trim(), '.claude.json'));
  }
  const resolvedHome = typeof home === 'string' && home.trim() ? resolve(home.trim()) : resolve(homedir());
  return join(resolvedHome, '.claude.json');
}

export function resolveClaudeDir({
  home = homedir(),
  env = process.env
} = {}) {
  if (typeof env?.CLAUDE_CONFIG_DIR === 'string' && env.CLAUDE_CONFIG_DIR.trim()) {
    return resolve(env.CLAUDE_CONFIG_DIR.trim());
  }
  const resolvedHome = typeof home === 'string' && home.trim() ? resolve(home.trim()) : resolve(homedir());
  return join(resolvedHome, '.claude');
}

function isLaunchableClaudeFile(filePath, platform = process.platform) {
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

export function resolveClaudeCliCommand({
  claudeCli,
  home = homedir(),
  env = process.env,
  platform = process.platform,
  spawnSyncFn = spawnSync
} = {}) {
  if (claudeCli === null) return null;
  const rawOverride = typeof claudeCli === 'string' && claudeCli.trim()
    ? claudeCli.trim()
    : (typeof env?.AGY_CLAUDE_CLI === 'string' && env.AGY_CLAUDE_CLI.trim()
      ? env.AGY_CLAUDE_CLI.trim()
      : (typeof env?.AGY_CLAUDE_CLI_PATH === 'string' && env.AGY_CLAUDE_CLI_PATH.trim()
        ? env.AGY_CLAUDE_CLI_PATH.trim()
        : (typeof env?.CLAUDE_CLI_PATH === 'string' && env.CLAUDE_CLI_PATH.trim() ? env.CLAUDE_CLI_PATH.trim() : '')));

  if (rawOverride) {
    if (/^(?:none|disabled|false|off)$/i.test(rawOverride)) {
      return null;
    }
    const resolvedOverride = resolve(rawOverride);
    if (isLaunchableClaudeFile(resolvedOverride, platform)) {
      return { file: resolvedOverride };
    }
    if (platform === 'win32') {
      for (const ext of ['.exe', '.cmd', '.bat', '.com']) {
        const sib = `${resolvedOverride}${ext}`;
        if (isLaunchableClaudeFile(sib, platform)) {
          return { file: sib };
        }
      }
    }
    return null;
  }

  const resolvedHome = typeof home === 'string' && home.trim() ? resolve(home.trim()) : resolve(homedir());
  const rawPathEnv = typeof env?.PATH === 'string' && env.PATH
    ? env.PATH
    : (typeof env?.Path === 'string' ? env.Path : '');
  const pathDirs = rawPathEnv
    .split(platform === 'win32' ? ';' : (platform === 'darwin' || platform === 'linux' ? ':' : delimiter))
    .map(s => s.trim().replace(/^"+|"+$/g, ''))
    .filter(Boolean);

  if (platform === 'win32') {
    for (const dirEntry of pathDirs) {
      for (const ext of ['.exe', '.com', '.cmd', '.bat']) {
        const cand = join(dirEntry, `claude${ext}`);
        if (isLaunchableClaudeFile(cand, platform)) {
          return { file: cand };
        }
      }
    }
    if (spawnSyncFn !== spawnSync) {
      try {
        const res = spawnSyncFn('where.exe', ['claude'], {
          encoding: 'utf8',
          windowsHide: true,
          timeout: 2500,
          env
        });
        if (!res?.error && res?.status === 0 && res.stdout) {
          const lines = String(res.stdout).split(/\r?\n/).map(s => s.trim()).filter(Boolean);
          const hit = lines.find(l => isLaunchableClaudeFile(l, platform));
          if (hit) return { file: hit };
        }
      } catch {}
    }
    if (rawPathEnv || claudeCli !== undefined) {
      const localBinExe = join(resolvedHome, '.local', 'bin', 'claude.exe');
      if (isLaunchableClaudeFile(localBinExe, platform)) return { file: localBinExe };
    }
    return null;
  }

  for (const dirEntry of pathDirs) {
    const cand = join(dirEntry, 'claude');
    if (isLaunchableClaudeFile(cand, platform)) {
      return { file: cand };
    }
  }
  if (spawnSyncFn !== spawnSync) {
    try {
      const res = spawnSyncFn('sh', ['-c', 'command -v claude 2>/dev/null || true'], {
        encoding: 'utf8',
        timeout: 2500,
        env
      });
      if (!res?.error && res?.status === 0 && res.stdout) {
        const hit = String(res.stdout).trim().split(/\r?\n/)[0]?.trim() || '';
        if (hit && isLaunchableClaudeFile(hit, platform)) {
          return { file: hit };
        }
      }
    } catch {}
  }

  if (rawPathEnv || claudeCli !== undefined) {
    const localPosixBin = join(resolvedHome, '.local', 'bin', 'claude');
    if (isLaunchableClaudeFile(localPosixBin, platform)) return { file: localPosixBin };
  }
  return null;
}

export function detectClaudeCodeInstalled({
  claudeConfigPath,
  claudeCli,
  home = homedir(),
  env = process.env,
  platform = process.platform,
  spawnSyncFn = spawnSync
} = {}) {
  const configPath = resolveClaudeConfigPath({ claudeConfigPath, home, env });
  const claudeDir = resolveClaudeDir({ home, env });

  const configLst = lstatSync(configPath, { throwIfNoEntry: false });
  if (existsSync(configPath) || configLst?.isSymbolicLink()) {
    const cli = resolveClaudeCliCommand({ claudeCli, home, env, platform, spawnSyncFn });
    return {
      detected: true,
      reason: 'config_file',
      configPath,
      claudeDir,
      cliPath: cli?.file || null
    };
  }

  if (existsSync(claudeDir)) {
    const cli = resolveClaudeCliCommand({ claudeCli, home, env, platform, spawnSyncFn });
    return {
      detected: true,
      reason: 'claude_dir',
      configPath,
      claudeDir,
      cliPath: cli?.file || null
    };
  }

  const cli = resolveClaudeCliCommand({ claudeCli, home, env, platform, spawnSyncFn });
  if (cli?.file) {
    return {
      detected: true,
      reason: 'cli_on_path',
      configPath,
      claudeDir,
      cliPath: cli.file
    };
  }

  return {
    detected: false,
    reason: 'not_found',
    configPath,
    claudeDir,
    cliPath: null
  };
}

export function readClaudeConfigStrict(configPath) {
  const lst = lstatSync(configPath, { throwIfNoEntry: false });
  if (!lst) {
    return { exists: false, data: {} };
  }
  if (lst.isSymbolicLink() && !existsSync(configPath)) {
    throw new Error(
      `Claude configuration file "${configPath}" is a dangling symbolic link; refusing to overwrite it.`
    );
  }
  if (!existsSync(configPath)) {
    return { exists: false, data: {} };
  }
  const raw = readFileSync(configPath, 'utf8');
  const clean = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  if (!clean.trim()) {
    throw new Error(
      `Claude configuration file "${configPath}" is empty or corrupt JSON; refusing to overwrite it.`
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(clean);
  } catch (err) {
    throw new Error(
      `Claude configuration file "${configPath}" contains invalid JSON (${err?.message || err}); refusing to overwrite it.`
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(
      `Claude configuration file "${configPath}" must contain a top-level JSON object; refusing to overwrite it.`
    );
  }
  if (
    parsed.mcpServers !== undefined
    && (!parsed.mcpServers || typeof parsed.mcpServers !== 'object' || Array.isArray(parsed.mcpServers))
  ) {
    throw new Error(
      `Claude configuration file "${configPath}" has an invalid non-object "mcpServers" property; refusing to overwrite it.`
    );
  }
  return { exists: true, data: parsed };
}

export function upsertClaudeMcpServer(
  configPath,
  {
    serverName = 'codex_bridge',
    command,
    args = [],
    env = {}
  }
) {
  if (typeof command !== 'string' || !command.trim()) {
    throw new Error('upsertClaudeMcpServer requires a non-empty command string');
  }
  const { exists, data } = readClaudeConfigStrict(configPath);
  const existingMcpServers = data.mcpServers && typeof data.mcpServers === 'object' && !Array.isArray(data.mcpServers)
    ? { ...data.mcpServers }
    : {};
  const hadExistingEntry = Object.hasOwn(existingMcpServers, serverName);

  const cleanEnv = {};
  for (const [k, v] of Object.entries(env || {})) {
    if (v !== undefined && v !== null) {
      cleanEnv[k] = String(v);
    }
  }
  if (!Object.hasOwn(cleanEnv, 'NODE_NO_WARNINGS')) {
    cleanEnv.NODE_NO_WARNINGS = '1';
  }
  if (!Object.hasOwn(cleanEnv, 'NODE_USE_ENV_PROXY')) {
    cleanEnv.NODE_USE_ENV_PROXY = '0';
  }
  cleanEnv.AGY_BRIDGE_CLIENT = 'claude-code';

  existingMcpServers[serverName] = {
    type: 'stdio',
    command: command.trim(),
    args: args.map(a => String(a)),
    env: cleanEnv
  };

  const nextData = {
    ...data,
    mcpServers: existingMcpServers
  };

  atomicWriteJson(configPath, nextData);
  return {
    updated: true,
    createdFile: !exists,
    replacedExisting: hadExistingEntry,
    configPath
  };
}

export function removeClaudeMcpServer(
  configPath,
  {
    serverName = 'codex_bridge',
    onlyIfMatchesSubstring = 'agy-codex-bridge'
  } = {}
) {
  const lst = lstatSync(configPath, { throwIfNoEntry: false });
  if (!lst) {
    return { removed: false, reason: 'missing', configPath };
  }
  const { data } = readClaudeConfigStrict(configPath);
  if (!data.mcpServers || !Object.hasOwn(data.mcpServers, serverName)) {
    return { removed: false, reason: 'not-present', configPath };
  }
  const existingEntry = data.mcpServers[serverName];
  if (
    onlyIfMatchesSubstring
    && !JSON.stringify(existingEntry || {}).toLowerCase().includes(onlyIfMatchesSubstring.toLowerCase())
  ) {
    return { removed: false, reason: 'not-owned', configPath };
  }

  const nextMcpServers = { ...data.mcpServers };
  delete nextMcpServers[serverName];

  const nextData = { ...data };
  if (Object.keys(nextMcpServers).length === 0) {
    delete nextData.mcpServers;
  } else {
    nextData.mcpServers = nextMcpServers;
  }

  atomicWriteJson(configPath, nextData);
  return { removed: true, configPath };
}

export function inspectClaudeMcpConfig(
  configPath,
  { serverName = 'codex_bridge' } = {}
) {
  const lst = lstatSync(configPath, { throwIfNoEntry: false });
  if (!lst) {
    return { exists: false, validJson: true, hasServer: false, entry: null, error: null };
  }
  try {
    const { data } = readClaudeConfigStrict(configPath);
    const entry = data.mcpServers?.[serverName] || null;
    return {
      exists: true,
      validJson: true,
      hasServer: Boolean(entry && typeof entry === 'object' && !Array.isArray(entry)),
      entry: entry && typeof entry === 'object' && !Array.isArray(entry) ? entry : null,
      error: null
    };
  } catch (err) {
    return {
      exists: true,
      validJson: false,
      hasServer: false,
      entry: null,
      error: err?.message || String(err)
    };
  }
}
