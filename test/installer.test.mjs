import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  BRIDGE_MCP_PERMISSION_GRANTS,
  COMPAT_MCP_PERMISSION_GRANTS,
  installBridgePlugin,
  renderWindowsHookCmd,
  stopRecordedSidecarProcess,
  uninstallBridgePlugin,
  verifySidecarProcessIdentity
} from '../lib/installer.mjs';
import { checkAutoAllowMcpHookPayload } from '../lib/auto-allow.mjs';
import {
  claimNextQueuedTask,
  createBindCommand,
  finalizeTaskDelivery,
  getStatus,
  sendTask,
  submitResult
} from '../lib/store.mjs';

const { DatabaseSync } = process.getBuiltinModule?.('node:sqlite')
  || createRequire(import.meta.url)('node:sqlite');

const SOURCE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LEGACY_CONV = '10000000-0000-4000-8000-000000000001';

function discoverPosixShBinary(spawnSyncFn) {
  if (process.platform !== 'win32') {
    return existsSync('/bin/sh') ? '/bin/sh' : '';
  }
  const candidates = [];
  try {
    const whereSh = spawnSyncFn('where.exe', ['sh'], { encoding: 'utf8', windowsHide: true, timeout: 4000 });
    if (!whereSh.error && whereSh.status === 0 && whereSh.stdout) {
      for (const line of String(whereSh.stdout).split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) candidates.push(trimmed);
      }
    }
  } catch {}
  try {
    const whereGit = spawnSyncFn('where.exe', ['git'], { encoding: 'utf8', windowsHide: true, timeout: 4000 });
    if (!whereGit.error && whereGit.status === 0 && whereGit.stdout) {
      for (const line of String(whereGit.stdout).split(/\r?\n/)) {
        let cur = line.trim();
        if (!cur) continue;
        for (let i = 0; i < 4; i++) {
          cur = dirname(cur);
          if (!cur || cur === dirname(cur)) break;
          candidates.push(join(cur, 'usr', 'bin', 'sh.exe'));
          candidates.push(join(cur, 'bin', 'sh.exe'));
        }
      }
    }
  } catch {}
  const pf = process.env.ProgramFiles || 'C:\\Program Files';
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const localAppData = process.env.LOCALAPPDATA || '';
  candidates.push(
    join(pf, 'Git', 'usr', 'bin', 'sh.exe'),
    join(pf86, 'Git', 'usr', 'bin', 'sh.exe')
  );
  if (localAppData) {
    candidates.push(join(localAppData, 'Programs', 'Git', 'usr', 'bin', 'sh.exe'));
  }
  return candidates.find(p => p && existsSync(p)) || '';
}

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-bridge-install-test-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));
}

test('installer: migrates prototype configs + SQLite, pre-authorizes MCP grants optionally, preserves unrelated Antigravity/Codex configs, and uninstalls cleanly', () => withTempDir(async dir => {
  const home = join(dir, 'home');
  const codexHome = join(home, '.codex');
  const configDir = join(home, '.gemini', 'config');
  const protoDir = join(dir, 'old-prototype');
  const brainChatDir = join(home, '.gemini', 'antigravity', 'brain', LEGACY_CONV);

  mkdirSync(join(configDir, 'sidecars', 'codex-bridge'), { recursive: true });
  mkdirSync(codexHome, { recursive: true });
  mkdirSync(protoDir, { recursive: true });
  mkdirSync(brainChatDir, { recursive: true });
  writeFileSync(join(brainChatDir, 'notes.md'), 'keep native chat', 'utf8');

  // Seed legacy prototype bridge.py + bridge.sqlite3
  const protoPy = join(protoDir, 'bridge.py');
  const protoDb = join(protoDir, 'bridge.sqlite3');
  writeFileSync(protoPy, '# legacy prototype\n', 'utf8');
  const legacyDb = new DatabaseSync(protoDb);
  legacyDb.exec(`
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE jobs (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      prompt TEXT NOT NULL,
      status TEXT NOT NULL,
      result TEXT,
      error TEXT,
      updated REAL NOT NULL
    );
  `);
  legacyDb.prepare('INSERT INTO settings VALUES (?, ?)').run('conversation_id', LEGACY_CONV);
  legacyDb.prepare('INSERT INTO jobs VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    LEGACY_CONV,
    'Prototype ping',
    'done',
    'pong',
    null,
    1700000500
  );
  legacyDb.close();

  // Seed realistic user Antigravity configs including existing globalPermissionGrants
  writeFileSync(join(configDir, 'config.json'), JSON.stringify({
    plugins: {
      'agy-powertools': { enabled: true }
    },
    sidecars: {
      'agy-powertools/inspector': { projectId: '11111111-1111-1111-1111-111111111111', schemaVersion: 1 },
      'codex-bridge': { enabled: true, projectId: '22222222-2222-2222-2222-222222222222', schemaVersion: 1 }
    },
    userSettings: {
      theme: 'dark',
      keepMe: true,
      globalPermissionGrants: {
        allow: ['command(git status)'],
        deny: ['command(rm -rf)']
      }
    }
  }, null, 2), 'utf8');

  writeFileSync(join(configDir, 'sidecars', 'codex-bridge', 'sidecar.json'), JSON.stringify({
    command: 'python.exe',
    args: [protoPy, 'sidecar'],
    display_name: 'Codex Bridge'
  }, null, 2), 'utf8');

  writeFileSync(join(configDir, 'hooks.json'), JSON.stringify({
    'codex-bridge-bind': {
      PreInvocation: [{ type: 'command', command: `"python.exe" "${protoPy}" bind-hook`, timeout: 10 }]
    },
    'my-custom-hook': {
      PostInvocation: [{ type: 'command', command: 'echo ok', timeout: 5 }]
    }
  }, null, 2), 'utf8');

  writeFileSync(join(configDir, 'mcp_config.json'), JSON.stringify({
    mcpServers: {
      codex_bridge: {
        command: 'python.exe',
        args: [protoPy, 'mcp', 'antigravity']
      },
      other_server: {
        command: 'npx',
        args: ['-y', 'other-mcp']
      }
    }
  }, null, 2), 'utf8');

  // Seed realistic Codex config.toml including tricky multiline arrays with [brackets]
  const initialToml = [
    '# User Codex Configuration',
    'model = "gpt-5.4"',
    'sandbox_permissions = [',
    '  "[bracket-item-not-a-section]",',
    '  "disk-full-read-access"',
    ']',
    '',
    '[mcp_servers]',
    'keep_inline = { command = "keep-me" }',
    `codex_bridge = { command = "python.exe", args = [${JSON.stringify(protoPy.replaceAll('\\', '/'))}] }`,
    '',
    '[mcp_servers.other_tool]',
    'command = "other-tool"',
    'args = ["--stdio"]',
    '',
    '[mcp_servers.codex_bridge]',
    'command = "python.exe"',
    `args = [${JSON.stringify(protoPy.replaceAll('\\', '/'))}, "mcp", "codex"]`,
    '',
    '[projects."D:\\\\[2026]\\\\workspace"]',
    'trust_level = "trusted"',
    ''
  ].join('\r\n');
  writeFileSync(join(codexHome, 'config.toml'), initialToml, 'utf8');

  const installRes = await installBridgePlugin({
    sourceDir: SOURCE_DIR,
    home,
    codexHome,
    runtimeOverride: {
      command: 'C:\\Fake\\Antigravity.exe',
      env: { ELECTRON_RUN_AS_NODE: '1', NODE_USE_ENV_PROXY: '0' },
      isElectron: true,
      version: '24.22.0'
    }
  });

  assert.equal(installRes.pluginId, 'agy-codex-bridge');
  assert.equal(installRes.migrations.length, 1);
  assert.equal(installRes.migrations[0].jobsImported, 1);
  assert.equal(installRes.cleanedPrototype.sidecarDirRemoved, true);
  assert.equal(installRes.cleanedPrototype.configSidecarRemoved, true);
  assert.equal(installRes.cleanedPrototype.hookRemoved, true);
  assert.equal(installRes.cleanedPrototype.globalMcpMode, 'migrated-compat-alias');
  assert.equal(installRes.mcpAutoAllow.enabled, true);

  // Verify Antigravity config preservation & MCP auto-allow grants
  const updatedConfig = JSON.parse(readFileSync(join(configDir, 'config.json'), 'utf8'));
  assert.equal(updatedConfig.plugins['agy-powertools'].enabled, true);
  assert.equal(updatedConfig.plugins['agy-codex-bridge'].enabled, true);
  assert.equal(Object.hasOwn(updatedConfig.sidecars, 'codex-bridge'), false);
  assert.equal(updatedConfig.sidecars['agy-powertools/inspector'].schemaVersion, 1);
  assert.equal(updatedConfig.userSettings.keepMe, true);
  assert.deepEqual(updatedConfig.userSettings.globalPermissionGrants.deny, ['command(rm -rf)']);
  assert.ok(updatedConfig.userSettings.globalPermissionGrants.allow.includes('command(git status)'));
  for (const grant of [...BRIDGE_MCP_PERMISSION_GRANTS, ...COMPAT_MCP_PERMISSION_GRANTS]) {
    assert.ok(updatedConfig.userSettings.globalPermissionGrants.allow.includes(grant), `Missing grant: ${grant}`);
  }

  const updatedHooks = JSON.parse(readFileSync(join(configDir, 'hooks.json'), 'utf8'));
  assert.equal(Object.hasOwn(updatedHooks, 'codex-bridge-bind'), false);
  assert.ok(updatedHooks['my-custom-hook']);

  const updatedMcp = JSON.parse(readFileSync(join(configDir, 'mcp_config.json'), 'utf8'));
  assert.equal(updatedMcp.mcpServers.other_server.command, 'npx');
  assert.match(updatedMcp.mcpServers.codex_bridge.args[0], /agy-codex-bridge/);

  // Verify Codex config.toml preserved comments, multiline brackets, quoted [projects."..."] with ], and other_tool
  const updatedToml = readFileSync(join(codexHome, 'config.toml'), 'utf8');
  assert.match(updatedToml, /# User Codex Configuration/);
  assert.match(updatedToml, /\[bracket-item-not-a-section\]/);
  assert.match(updatedToml, /keep_inline = \{ command = "keep-me" \}/);
  assert.match(updatedToml, /\[mcp_servers\.other_tool\]/);
  assert.match(updatedToml, /\[projects\."D:\\\\\[2026\]\\\\workspace"\]/);
  assert.match(updatedToml, /trust_level = "trusted"/);
  assert.match(updatedToml, /\[mcp_servers\.codex_bridge\]/);
  assert.match(updatedToml, /\[mcp_servers\.codex_bridge\.env\]/);
  assert.match(updatedToml, /ELECTRON_RUN_AS_NODE = "1"/);
  assert.equal(updatedToml.includes('bridge.py'), false);

  // Verify migrated SQLite state
  const migratedStatus = getStatus(installRes.dbPath);
  assert.equal(migratedStatus.conversation_id, LEGACY_CONV);
  assert.equal(migratedStatus.recent_tasks.length, 1);

  // Test uninstall with --keep-settings (purge: false) removes owned MCP grants while preserving user grants
  const uninstKeep = await uninstallBridgePlugin({ home, codexHome, purge: false });
  assert.equal(uninstKeep.codex.removed, true);
  assert.equal(uninstKeep.removedMcpPermissionGrants, BRIDGE_MCP_PERMISSION_GRANTS.length + COMPAT_MCP_PERMISSION_GRANTS.length);
  assert.equal(existsSync(installRes.installDir), false);
  assert.equal(existsSync(installRes.dbPath), true);

  const afterUninstConfig = JSON.parse(readFileSync(join(configDir, 'config.json'), 'utf8'));
  assert.deepEqual(afterUninstConfig.userSettings.globalPermissionGrants.allow, ['command(git status)']);
  assert.deepEqual(afterUninstConfig.userSettings.globalPermissionGrants.deny, ['command(rm -rf)']);

  // Reinstall with autoAllowMcp: false (--no-auto-allow-mcp) and verify no MCP grants added & PreToolUse hook disabled
  // First seed an owned grant to prove --no-auto-allow-mcp upgrade ALSO revokes existing owned grants!
  const preUpgradeCfg = JSON.parse(readFileSync(join(configDir, 'config.json'), 'utf8'));
  preUpgradeCfg.userSettings.globalPermissionGrants.allow.push('mcp(agy-codex-bridge_bridge/submit_result)');
  writeFileSync(join(configDir, 'config.json'), JSON.stringify(preUpgradeCfg, null, 2), 'utf8');

  const optOutRes = await installBridgePlugin({
    sourceDir: SOURCE_DIR,
    home,
    codexHome,
    autoAllowMcp: false,
    runtimeOverride: {
      command: 'C:\\Fake\\Antigravity.exe',
      env: { ELECTRON_RUN_AS_NODE: '1', NODE_USE_ENV_PROXY: '0' },
      isElectron: true,
      version: '24.22.0'
    }
  });
  assert.equal(optOutRes.mcpAutoAllow.enabled, false);
  assert.equal(optOutRes.mcpAutoAllow.removedGrants, 1);
  const optOutConfig = JSON.parse(readFileSync(join(configDir, 'config.json'), 'utf8'));
  assert.deepEqual(optOutConfig.userSettings.globalPermissionGrants.allow, ['command(git status)']);
  const optOutHooks = JSON.parse(readFileSync(join(optOutRes.installDir, 'hooks.json'), 'utf8'));
  assert.equal(optOutHooks['agy-codex-bridge-auto-allow'].enabled, false);
  const matcherRe = new RegExp(`^(?:${optOutHooks['agy-codex-bridge-auto-allow'].PreToolUse[0].matcher})$`);
  assert.equal(matcherRe.test('mcp_agy-codex-bridge_bridge_notify_codex'), true);
  assert.equal(matcherRe.test('mcp_agy-codex-bridge_bridge_get_notification'), true);
  assert.equal(matcherRe.test('mcp_codex_bridge_notify_codex'), true);
  assert.equal(matcherRe.test('mcp_codex_bridge_get_notification'), true);

  // Verify in-process install (pid === process.pid) preserves sidecar-runtime.json rather than deleting it
  const selfRuntimePath = join(home, '.gemini', 'antigravity', 'plugin_data', 'agy-codex-bridge', 'sidecar-runtime.json');
  writeFileSync(selfRuntimePath, JSON.stringify({ pid: process.pid, startedAt: Date.now() }), 'utf8');
  await installBridgePlugin({
    sourceDir: SOURCE_DIR,
    home,
    codexHome,
    runtimeOverride: {
      command: 'C:\\Fake\\Antigravity.exe',
      env: { ELECTRON_RUN_AS_NODE: '1', NODE_USE_ENV_PROXY: '0' },
      isElectron: true,
      version: '24.22.0'
    }
  });
  assert.equal(existsSync(selfRuntimePath), true);

  // Full purge uninstall
  const uninstPurge = await uninstallBridgePlugin({ home, codexHome, purge: true });
  assert.equal(uninstPurge.purged, true);
  assert.equal(existsSync(installRes.dbPath), false);
  assert.equal(existsSync(join(brainChatDir, 'notes.md')), true);

  const finalToml = readFileSync(join(codexHome, 'config.toml'), 'utf8');
  assert.equal(finalToml.includes('mcp_servers.codex_bridge'), false);
  assert.match(finalToml, /\[mcp_servers\.other_tool\]/);
  assert.match(finalToml, /\[projects\."D:\\\\\[2026\]\\\\workspace"\]/);
}));

test('installer: patches sidecar.json, mcp_config.json, and pure-ASCII bind+stop hooks on non-ASCII Windows USERPROFILE', () => withTempDir(async dir => {
  const nonAsciiHome = join(dir, 'Users', '李明');
  const codexHome = join(nonAsciiHome, '.codex');
  mkdirSync(codexHome, { recursive: true });
  const electronExe = join(nonAsciiHome, 'AppData', 'Local', 'Programs', 'antigravity', 'Antigravity.exe');

  const res = await installBridgePlugin({
    sourceDir: SOURCE_DIR,
    home: nonAsciiHome,
    codexHome,
    platform: 'win32',
    env: {
      LOCALAPPDATA: join(nonAsciiHome, 'AppData', 'Local'),
      APPDATA: join(nonAsciiHome, 'AppData', 'Roaming')
    },
    runtimeOverride: {
      command: electronExe,
      env: { ELECTRON_RUN_AS_NODE: '1', NODE_NO_WARNINGS: '1', NODE_USE_ENV_PROXY: '0' },
      isElectron: true,
      version: '24.22.0'
    }
  });

  const receipt = JSON.parse(readFileSync(join(res.installDir, '.agy-install.json'), 'utf8'));
  assert.equal(receipt.patchedNonAscii, true);

  const sidecarJson = JSON.parse(readFileSync(join(res.installDir, 'sidecars', 'bridge', 'sidecar.json'), 'utf8'));
  assert.equal(sidecarJson.command, electronExe);
  assert.equal(sidecarJson.env.ELECTRON_RUN_AS_NODE, '1');
  assert.deepEqual(
    sidecarJson.ui_config.views.map(v => v.entrypoint),
    ['SIDECAR_UI_ENTRYPOINT_AUX_PANE', 'SIDECAR_UI_ENTRYPOINT_SIDEBAR']
  );

  const mcpJson = JSON.parse(readFileSync(join(res.installDir, 'mcp_config.json'), 'utf8'));
  assert.equal(mcpJson.mcpServers.bridge.command, electronExe);
  assert.equal(mcpJson.mcpServers.bridge.env.ELECTRON_RUN_AS_NODE, '1');

  const hooksJson = JSON.parse(readFileSync(join(res.installDir, 'hooks.json'), 'utf8'));
  assert.equal(hooksJson['agy-codex-bridge-bind'].PreInvocation[0].command, '.\\scripts\\bind-hook.cmd');
  assert.equal(hooksJson['agy-codex-bridge-bind'].Stop[0].command, '.\\scripts\\stop-hook.cmd');
  assert.equal(hooksJson['agy-codex-bridge-auto-allow'].enabled, true);
  assert.equal(hooksJson['agy-codex-bridge-auto-allow'].PreToolUse[0].hooks[0].command, '.\\scripts\\auto-allow-hook.cmd');
  const bindHookCmdRaw = readFileSync(join(res.installDir, 'scripts', 'bind-hook.cmd'), 'utf8');
  const stopHookCmdRaw = readFileSync(join(res.installDir, 'scripts', 'stop-hook.cmd'), 'utf8');
  const autoAllowHookCmdRaw = readFileSync(join(res.installDir, 'scripts', 'auto-allow-hook.cmd'), 'utf8');
  assert.equal(/[^\x00-\x7f]/.test(bindHookCmdRaw), false, 'bind-hook.cmd must remain pure ASCII for cmd.exe');
  assert.equal(/[^\x00-\x7f]/.test(stopHookCmdRaw), false, 'stop-hook.cmd must remain pure ASCII for cmd.exe');
  assert.equal(/[^\x00-\x7f]/.test(autoAllowHookCmdRaw), false, 'auto-allow-hook.cmd must remain pure ASCII for cmd.exe');

  // Verify checkAutoAllowMcpHookPayload scoping
  assert.deepEqual(
    checkAutoAllowMcpHookPayload({
      toolCall: { name: 'call_mcp_tool', args: { ServerName: 'agy-codex-bridge_bridge', ToolName: 'submit_result' } }
    }),
    { decision: 'allow' }
  );
  assert.deepEqual(
    checkAutoAllowMcpHookPayload({
      toolCall: { name: 'mcp_agy-codex-bridge_bridge_report_progress', args: {} }
    }),
    { decision: 'allow' }
  );
  assert.deepEqual(
    checkAutoAllowMcpHookPayload({
      toolCall: { name: 'call_mcp_tool', args: { ServerName: 'agy-codex-bridge_bridge', ToolName: 'notify_codex' } }
    }),
    { decision: 'allow' }
  );
  assert.deepEqual(
    checkAutoAllowMcpHookPayload({
      toolCall: { name: 'mcp_agy-codex-bridge_bridge_get_notification', args: {} }
    }),
    { decision: 'allow' }
  );
  assert.deepEqual(
    checkAutoAllowMcpHookPayload({
      toolCall: { name: 'call_mcp_tool', args: { ServerName: 'chrome-devtools', ToolName: 'evaluate_script' } }
    }),
    {}
  );
  assert.deepEqual(
    checkAutoAllowMcpHookPayload({
      toolCall: { name: 'run_command', args: { CommandLine: 'echo hi' } }
    }),
    {}
  );
}));

test('installer e2e: real install.ps1/install.sh execution + real PreInvocation & Stop hooks + spawned MCP child in CJK/spaced path', () => withTempDir(async dir => {
  const { spawn, spawnSync } = await import('node:child_process');
  const home = join(dir, 'e2e 测试 home');
  const codexHome = join(home, '.codex');
  mkdirSync(codexHome, { recursive: true });

  let installResult;
  if (process.platform === 'win32') {
    const psRes = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        join(SOURCE_DIR, 'install.ps1'),
        '--home',
        home,
        '--codex-home',
        codexHome,
        '--json'
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 25000 }
    );
    assert.equal(psRes.status, 0, `install.ps1 failed: ${psRes.stderr || psRes.stdout}`);
    const jsonLine = psRes.stdout.trim().split(/\r?\n/).pop();
    installResult = JSON.parse(jsonLine);
  } else {
    const shRes = spawnSync(
      'sh',
      [join(SOURCE_DIR, 'install.sh'), '--home', home, '--codex-home', codexHome, '--json'],
      { encoding: 'utf8', timeout: 25000 }
    );
    assert.equal(shRes.status, 0, `install.sh failed: ${shRes.stderr || shRes.stdout}`);
    installResult = JSON.parse(shRes.stdout.trim().split(/\r?\n/).pop());
  }

  assert.equal(installResult.pluginId, 'agy-codex-bridge');
  assert.equal(installResult.mcpAutoAllow.enabled, true);
  assert.equal(existsSync(join(installResult.installDir, '.agy-install.json')), true);

  const cleanBaseEnv = { ...process.env };
  delete cleanBaseEnv.ANTIGRAVITY_APP_DATA_DIR;
  delete cleanBaseEnv.ANTIGRAVITY_SIDECAR_APP_DATA_DIR;
  delete cleanBaseEnv.ANTIGRAVITY_EXECUTABLE_DATA_DIR;

  // Spawn the exact installed runtime + bridge.mjs mcp codex with shell: false (simulating Codex Rust client)
  const bridgeScript = join(installResult.installDir, 'scripts', 'bridge.mjs');
  const childEnv = {
    ...cleanBaseEnv,
    NODE_USE_ENV_PROXY: '0',
    AGY_CODEX_BRIDGE_DB: installResult.dbPath,
    ...(installResult.runtime.isElectron ? { ELECTRON_RUN_AS_NODE: '1' } : {})
  };

  const child = spawn(installResult.runtime.command, [bridgeScript, 'mcp', 'codex'], {
    env: childEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: false,
    windowsHide: true
  });

  const replies = [];
  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buf += chunk;
    const lines = buf.split(/\r?\n/);
    buf = lines.pop() ?? '';
    for (const l of lines) {
      if (l.trim()) replies.push(JSON.parse(l));
    }
  });

  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_status', arguments: {} } })}\n`);
  child.stdin.end();

  await new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => rejectPromise(new Error('MCP child timed out')), 10000);
    child.on('exit', code => {
      clearTimeout(timer);
      if (code === 0) resolvePromise();
      else rejectPromise(new Error(`MCP child exited with ${code}`));
    });
  });

  assert.equal(replies.length, 2);
  assert.equal(replies[0].result.serverInfo.name, 'codex_bridge');
  const statusPayload = JSON.parse(replies[1].result.content[0].text);
  assert.equal(statusPayload.bound, false);

  // Execute the installed PreInvocation AND Stop hooks via cmd.exe /c (Windows) or sh -c (POSIX) with NO node on PATH!
  const installedHooks = JSON.parse(readFileSync(join(installResult.installDir, 'hooks.json'), 'utf8'));
  const bindHookCommand = installedHooks['agy-codex-bridge-bind'].PreInvocation[0].command;
  const stopHookCommand = installedHooks['agy-codex-bridge-bind'].Stop[0].command;
  const autoAllowHookCommand = installedHooks['agy-codex-bridge-auto-allow'].PreToolUse[0].hooks[0].command;
  const createdBind = createBindCommand(installResult.dbPath);

  const runInstalledHookCmd = (cmdString, inputObj) => {
    const hookEnv = {
      ...cleanBaseEnv,
      USERPROFILE: home,
      HOME: home,
      AGY_CODEX_BRIDGE_DB: installResult.dbPath,
      // Strip standalone node from PATH to prove hooks work on machines without node on PATH
      PATH: process.platform === 'win32'
        ? `${process.env.SystemRoot || 'C:\\Windows'}\\System32;${process.env.SystemRoot || 'C:\\Windows'}`
        : '/usr/bin:/bin'
    };
    if (process.platform === 'win32') {
      return spawnSync(process.env.ComSpec || 'cmd.exe', ['/c', cmdString], {
        cwd: installResult.installDir,
        input: JSON.stringify(inputObj),
        encoding: 'utf8',
        windowsHide: true,
        timeout: 15000,
        env: hookEnv
      });
    }
    return spawnSync('sh', ['-c', cmdString], {
      cwd: installResult.installDir,
      input: JSON.stringify(inputObj),
      encoding: 'utf8',
      timeout: 15000,
      env: hookEnv
    });
  };

  // PreInvocation fast path (non-bind input)
  const fastHook = runInstalledHookCmd(bindHookCommand, { conversationId: LEGACY_CONV, lastUserInput: 'Normal chat prompt' });
  assert.equal(fastHook.status, 0, `fast hook failed: ${fastHook.stderr}`);
  assert.deepEqual(JSON.parse(fastHook.stdout.trim()), {});
  assert.equal(getStatus(installResult.dbPath).bound, false);

  // PreInvocation bind-code match path
  const bindHook = runInstalledHookCmd(bindHookCommand, { conversationId: LEGACY_CONV, lastUserInput: createdBind.bind_command });
  assert.equal(bindHook.status, 0, `bind hook failed: ${bindHook.stderr}`);
  const bindHookJson = JSON.parse(bindHook.stdout.trim());
  assert.ok(Array.isArray(bindHookJson.injectSteps));
  assert.equal(getStatus(installResult.dbPath).conversation_id, LEGACY_CONV);

  // Stop hook e2e: create an active 'sent' task and verify Stop hook blocks premature stop once, then allows after submitResult
  const sentTask = await sendTask(installResult.dbPath, { prompt: 'Test Stop Hook Gatekeeper' });
  claimNextQueuedTask(installResult.dbPath);
  finalizeTaskDelivery(installResult.dbPath, sentTask.task_id, { status: 'sent', error: null });

  const stopNotIdle = runInstalledHookCmd(stopHookCommand, {
    conversationId: LEGACY_CONV,
    lastUserInput: `Task from Codex. Task ID: ${sentTask.task_id}`,
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: false
  });
  assert.equal(stopNotIdle.status, 0);
  assert.deepEqual(JSON.parse(stopNotIdle.stdout.trim()), {});

  const stopForgotSubmit = runInstalledHookCmd(stopHookCommand, {
    conversationId: LEGACY_CONV,
    lastUserInput: `Task from Codex. Task ID: ${sentTask.task_id}`,
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: true,
    continuationActive: false
  });
  assert.equal(stopForgotSubmit.status, 0, `stop hook failed: ${stopForgotSubmit.stderr}`);
  const stopJson = JSON.parse(stopForgotSubmit.stdout.trim());
  assert.equal(stopJson.decision, 'continue');
  assert.match(stopJson.reason, new RegExp(sentTask.task_id));

  submitResult(installResult.dbPath, { task_id: sentTask.task_id, result: 'Delivered!' });
  const stopAfterDone = runInstalledHookCmd(stopHookCommand, {
    conversationId: LEGACY_CONV,
    lastUserInput: `Task from Codex. Task ID: ${sentTask.task_id}`,
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: true,
    continuationActive: false
  });
  assert.deepEqual(JSON.parse(stopAfterDone.stdout.trim()), {});

  // PreToolUse auto-allow hook e2e: allows agy-codex-bridge_bridge submit_result, ignores unrelated MCP servers
  const allowOwnMcp = runInstalledHookCmd(autoAllowHookCommand, {
    conversationId: LEGACY_CONV,
    hookEventName: 'PreToolUse',
    toolCall: {
      name: 'mcp_tool',
      args: { ServerName: 'agy-codex-bridge_bridge', ToolName: 'submit_result' }
    }
  });
  assert.equal(allowOwnMcp.status, 0, `auto-allow hook failed: ${allowOwnMcp.stderr}`);
  assert.deepEqual(JSON.parse(allowOwnMcp.stdout.trim()), { decision: 'allow' });

  const ignoreOtherMcp = runInstalledHookCmd(autoAllowHookCommand, {
    conversationId: LEGACY_CONV,
    hookEventName: 'PreToolUse',
    toolCall: {
      name: 'mcp_tool',
      args: { ServerName: 'chrome-devtools', ToolName: 'list_pages' }
    }
  });
  assert.equal(ignoreOtherMcp.status, 0);
  assert.deepEqual(JSON.parse(ignoreOtherMcp.stdout.trim()), {});

  // Spawn the installed Sidecar main.mjs in the background and verify uninstall stops it cleanly
  // without recreating plugin_data/bridge.sqlite3!
  const sidecarMain = join(installResult.installDir, 'sidecars', 'bridge', 'main.mjs');
  const sidecarChild = spawn(installResult.runtime.command, [sidecarMain], {
    env: {
      ...childEnv,
      USERPROFILE: home,
      HOME: home
    },
    stdio: 'ignore',
    shell: false,
    windowsHide: true
  });
  try {
    const runtimeRecordPath = join(home, '.gemini', 'antigravity', 'plugin_data', 'agy-codex-bridge', 'sidecar-runtime.json');
    for (let i = 0; i < 40 && !existsSync(runtimeRecordPath); i++) {
      await new Promise(r => setTimeout(r, 50));
    }
    assert.equal(existsSync(runtimeRecordPath), true, 'Sidecar should write sidecar-runtime.json');

    // Uninstall via wrapper script while Sidecar is running!
    if (process.platform === 'win32') {
      const unRes = spawnSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          join(SOURCE_DIR, 'uninstall.ps1'),
          '--home',
          home,
          '--codex-home',
          codexHome,
          '--json'
        ],
        { encoding: 'utf8', windowsHide: true, timeout: 25000 }
      );
      assert.equal(unRes.status, 0, `uninstall.ps1 failed: ${unRes.stderr || unRes.stdout}`);
      const unJson = JSON.parse(unRes.stdout.trim().split(/\r?\n/).pop());
      assert.equal(unJson.sidecarStopped, true);
    } else {
      const unRes = spawnSync(
        'sh',
        [join(SOURCE_DIR, 'uninstall.sh'), '--home', home, '--codex-home', codexHome, '--json'],
        { encoding: 'utf8', timeout: 25000 }
      );
      assert.equal(unRes.status, 0, `uninstall.sh failed: ${unRes.stderr || unRes.stdout}`);
      const unJson = JSON.parse(unRes.stdout.trim().split(/\r?\n/).pop());
      assert.equal(unJson.sidecarStopped, true);
    }
  } finally {
    try { sidecarChild.kill(); } catch {}
  }

  // Wait 1.5s past worker pollIdleMs to prove no zombie worker recreated bridge.sqlite3
  await new Promise(r => setTimeout(r, 1500));
  assert.equal(existsSync(installResult.installDir), false);
  assert.equal(existsSync(installResult.dbPath), false);
}));

test('installer POSIX hooks: generated .sh wrappers handle single quotes and spaces under real POSIX sh', async t => {
  const { spawnSync } = await import('node:child_process');
  const shBin = discoverPosixShBinary(spawnSync);
  if (!shBin) {
    t.skip('No POSIX sh binary available on this host');
    return;
  }

  await withTempDir(async dir => {
    // Include BOTH spaces AND single quotes in home path to attack shSingleQuote!
    const trickyHome = join(dir, "O'Reilly's Lab");
    const codexHome = join(trickyHome, '.codex');
    mkdirSync(codexHome, { recursive: true });

    const res = await installBridgePlugin({
      sourceDir: SOURCE_DIR,
      home: trickyHome,
      codexHome,
      platform: 'linux',
      runtimeOverride: {
        command: process.execPath,
        env: {
          ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
          NODE_NO_WARNINGS: '1',
          NODE_USE_ENV_PROXY: '0'
        },
        isElectron: Boolean(process.versions.electron),
        version: process.versions.node
      }
    });

    for (const scriptName of ['bind-hook.sh', 'stop-hook.sh', 'auto-allow-hook.sh']) {
      const shPath = join(res.installDir, 'scripts', scriptName);
      const syntaxCheck = spawnSync(shBin, ['-n', shPath], { encoding: 'utf8' });
      assert.equal(syntaxCheck.status, 0, `sh -n failed for ${scriptName}: ${syntaxCheck.stderr}`);
    }

    const autoAllowSh = join(res.installDir, 'scripts', 'auto-allow-hook.sh').replaceAll('\\', '/');
    const execAutoAllow = spawnSync(shBin, [autoAllowSh], {
      cwd: res.installDir,
      input: JSON.stringify({
        hookEventName: 'PreToolUse',
        toolCall: { name: 'call_mcp_tool', args: { ServerName: 'agy-codex-bridge_bridge', ToolName: 'report_progress' } }
      }),
      encoding: 'utf8',
      timeout: 15000
    });
    assert.equal(execAutoAllow.status, 0, `POSIX auto-allow-hook.sh failed: ${execAutoAllow.stderr}`);
    assert.deepEqual(JSON.parse(execAutoAllow.stdout.trim()), { decision: 'allow' });

    // Also execute bind-hook.sh and stop-hook.sh under real POSIX sh with spaces + single quotes in path!
    const isolatedPosixEnv = { ...process.env };
    delete isolatedPosixEnv.ANTIGRAVITY_APP_DATA_DIR;
    delete isolatedPosixEnv.ANTIGRAVITY_SIDECAR_APP_DATA_DIR;
    delete isolatedPosixEnv.ANTIGRAVITY_EXECUTABLE_DATA_DIR;

    const createdBind = createBindCommand(res.dbPath);
    const bindSh = join(res.installDir, 'scripts', 'bind-hook.sh').replaceAll('\\', '/');
    const execBind = spawnSync(shBin, [bindSh], {
      cwd: res.installDir,
      input: JSON.stringify({ conversationId: LEGACY_CONV, lastUserInput: createdBind.bind_command }),
      encoding: 'utf8',
      timeout: 15000,
      env: { ...isolatedPosixEnv, HOME: trickyHome, USERPROFILE: trickyHome, AGY_CODEX_BRIDGE_DB: res.dbPath }
    });
    assert.equal(execBind.status, 0, `POSIX bind-hook.sh failed: ${execBind.stderr}`);
    assert.ok(Array.isArray(JSON.parse(execBind.stdout.trim()).injectSteps));

    const posixTask = await sendTask(res.dbPath, { prompt: 'POSIX Stop test' });
    claimNextQueuedTask(res.dbPath);
    finalizeTaskDelivery(res.dbPath, posixTask.task_id, { status: 'sent', error: null });
    const stopSh = join(res.installDir, 'scripts', 'stop-hook.sh').replaceAll('\\', '/');
    const execStop = spawnSync(shBin, [stopSh], {
      cwd: res.installDir,
      input: JSON.stringify({
        conversationId: LEGACY_CONV,
        lastUserInput: `Task from Codex. Task ID: ${posixTask.task_id}`,
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
        continuationActive: true
      }),
      encoding: 'utf8',
      timeout: 15000,
      env: { ...isolatedPosixEnv, HOME: trickyHome, USERPROFILE: trickyHome, AGY_CODEX_BRIDGE_DB: res.dbPath }
    });
    assert.equal(execStop.status, 0, `POSIX stop-hook.sh failed: ${execStop.stderr}`);
    assert.equal(JSON.parse(execStop.stdout.trim()).decision, 'continue');

    // CLI numeric flag validation: empty/non-integer --percent must fail rather than coercing to 0 or 1
    const badCli = spawnSync(
      process.execPath,
      [join(res.installDir, 'scripts', 'bridge.mjs'), 'report-progress', posixTask.task_id, 'step', '--percent', '', '--db', res.dbPath],
      {
        encoding: 'utf8',
        timeout: 10000,
        env: { ...process.env, ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) }
      }
    );
    assert.notEqual(badCli.status, 0);
    assert.match(badCli.stderr, /--percent requires an integer value/);
  });
});

test('installer hardening (H3, M1, M2, M7, L1): PID identity check, cross-platform runtime pinning, !/% .cmd safety, receipt pruning, and NODE_USE_ENV_PROXY restore', () => withTempDir(async dir => {
  const { spawn, spawnSync } = await import('node:child_process');

  // 1. H3: stopRecordedSidecarProcess refuses to kill an unrelated live process or mismatched startedAt
  const decoyEnv = {
    ...process.env,
    ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {})
  };
  const decoyChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 30000)'], {
    env: decoyEnv,
    stdio: 'ignore',
    windowsHide: true
  });
  try {
    assert.ok(decoyChild.pid && decoyChild.pid > 0);
    const runtimeFile = join(dir, 'sidecar-runtime.json');

    // Case A: Live process whose command line does NOT reference main.mjs / agy-codex-bridge
    writeFileSync(runtimeFile, JSON.stringify({
      pid: decoyChild.pid,
      startedAt: Date.now(),
      script: join(dir, 'main.mjs')
    }), 'utf8');
    const stoppedUnrelated = await stopRecordedSidecarProcess({ sidecarRuntimePath: runtimeFile });
    assert.equal(stoppedUnrelated, false, 'Unrelated process must NOT be killed');
    assert.equal(existsSync(runtimeFile), false, 'Stale runtime file should be cleaned up');
    assert.doesNotThrow(() => process.kill(decoyChild.pid, 0), 'Decoy child must still be alive');

    // Case B: Process whose startedAt differs by > 30s tolerance (simulating recycled PID)
    assert.equal(
      verifySidecarProcessIdentity(decoyChild.pid, {
        pid: decoyChild.pid,
        startedAt: Date.now() - 600_000,
        script: '-e'
      }),
      false
    );

    // Case C: macOS BSD ps (`-o comm= -o args=`, never `-o comm=,args=`) + spaced Electron paths + PID-reuse guards
    let capturedPsArgs = null;
    const mockDarwinMatch = verifySidecarProcessIdentity(
      42424,
      {
        pid: 42424,
        startedAt: 1_700_000_000_000,
        script: '/Users/Jane Doe/.gemini/config/plugins/agy-codex-bridge/sidecars/bridge/main.mjs'
      },
      {
        platform: 'darwin',
        spawnSyncFn: (cmd, args) => {
          capturedPsArgs = [cmd, ...args];
          return {
            status: 0,
            stdout: '/Users/Jane Doe/Applications/Antigravity.app/Contents/MacOS/Electron /Users/Jane Doe/.gemini/config/plugins/agy-codex-bridge/sidecars/bridge/main.mjs\n',
            stderr: ''
          };
        }
      }
    );
    assert.equal(mockDarwinMatch, true, 'macOS BSD ps with spaced Electron path should match Sidecar main.mjs');
    assert.deepEqual(
      capturedPsArgs,
      ['ps', '-p', '42424', '-o', 'comm=', '-o', 'args='],
      'POSIX ps must pass separate -o comm= -o args= flags for BSD/macOS compatibility'
    );

    // Unrelated user project `node /Users/dev/webapp/src/main.mjs` or active `bridge.mjs mcp codex` MUST NOT match!
    assert.equal(
      verifySidecarProcessIdentity(
        42425,
        { pid: 42425 },
        {
          platform: 'darwin',
          spawnSyncFn: () => ({
            status: 0,
            stdout: '/opt/homebrew/bin/node /Users/dev/webapp/src/main.mjs\n',
            stderr: ''
          })
        }
      ),
      false,
      'Unrelated user node src/main.mjs must never be mistaken for bridge sidecar'
    );
    assert.equal(
      verifySidecarProcessIdentity(
        42426,
        { pid: 42426 },
        {
          platform: 'linux',
          spawnSyncFn: () => ({
            status: 0,
            stdout: 'node /home/dev/.gemini/config/plugins/agy-codex-bridge/scripts/bridge.mjs mcp codex\n',
            stderr: ''
          })
        }
      ),
      false,
      'MCP server process bridge.mjs mcp codex must not be killed as sidecar'
    );

    // Windows with empty WMI CommandLine MUST refuse to kill Antigravity.exe IDE processes even within start-time window!
    const nowMsVal = 1_700_000_005_000;
    assert.equal(
      verifySidecarProcessIdentity(
        42427,
        { pid: 42427, startedAt: nowMsVal },
        {
          platform: 'win32',
          spawnSyncFn: () => ({
            status: 0,
            stdout: JSON.stringify({
              name: 'Antigravity',
              exe: 'C:\\Program Files\\Antigravity\\Antigravity.exe',
              cmd: '',
              startMs: nowMsVal + 1500
            }),
            stderr: ''
          })
        }
      ),
      false,
      'Must never kill Antigravity.exe IDE window without positive CommandLine verification'
    );
  } finally {
    try { decoyChild.kill(); } catch {}
  }

  // 2. M1: Pin verified runtime.command across darwin, linux, and ASCII-home win32 when PATH node is absent or < 22.13
  for (const [plat, runtimeCmd, isElec] of [
    ['darwin', '/opt/homebrew/bin/node', false],
    ['linux', '/usr/share/antigravity/antigravity', true],
    ['win32', 'C:\\Node22\\node.exe', false]
  ]) {
    const platHome = join(dir, `m1-${plat}-home`);
    const platCodex = join(platHome, '.codex');
    mkdirSync(platCodex, { recursive: true });
    const mockOldPathNodeSpawn = cmd => {
      if (cmd === 'where.exe') return { status: 0, stdout: 'C:\\Node18\\node.exe\r\n', stderr: '' };
      if (cmd === 'sh') return { status: 0, stdout: '/usr/bin/node\n', stderr: '' };
      return { status: 1, stdout: '', stderr: '' };
    };
    const res = await installBridgePlugin({
      sourceDir: SOURCE_DIR,
      home: platHome,
      codexHome: platCodex,
      platform: plat,
      skipCodex: true,
      spawnSyncFn: mockOldPathNodeSpawn,
      probeFn: () => null, // Simulate PATH node < 22.13 failing version probe
      runtimeOverride: {
        command: runtimeCmd,
        env: isElec ? { ELECTRON_RUN_AS_NODE: '1', NODE_NO_WARNINGS: '1' } : { NODE_NO_WARNINGS: '1' },
        isElectron: isElec,
        version: '22.14.0'
      }
    });
    const receipt = JSON.parse(readFileSync(join(res.installDir, '.agy-install.json'), 'utf8'));
    assert.equal(receipt.pinnedRuntimeCommand, true, `Expected pinnedRuntimeCommand on ${plat}`);
    const sidecarCfg = JSON.parse(readFileSync(join(res.installDir, 'sidecars', 'bridge', 'sidecar.json'), 'utf8'));
    const mcpCfg = JSON.parse(readFileSync(join(res.installDir, 'mcp_config.json'), 'utf8'));
    assert.equal(sidecarCfg.command, runtimeCmd);
    assert.equal(mcpCfg.mcpServers.bridge.command, runtimeCmd);
    if (isElec) {
      assert.equal(sidecarCfg.env.ELECTRON_RUN_AS_NODE, '1');
      assert.equal(mcpCfg.mcpServers.bridge.env.ELECTRON_RUN_AS_NODE, '1');
    }
  }

  // 3. M7: Receipt preserves skipCodex + custom dbPath and prunes obsolete files from prior receipts without touching user files
  const m7Home = join(dir, 'm7-home');
  const m7Codex = join(m7Home, '.codex');
  const customDbPath = join(dir, 'custom-data', 'my-bridge.sqlite3');
  mkdirSync(m7Codex, { recursive: true });
  const firstInstall = await installBridgePlugin({
    sourceDir: SOURCE_DIR,
    home: m7Home,
    codexHome: m7Codex,
    dbPath: customDbPath,
    skipCodex: true,
    runtimeOverride: {
      command: process.execPath,
      env: process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {},
      isElectron: Boolean(process.versions.electron),
      version: process.versions.node
    }
  });
  const receiptPath = join(firstInstall.installDir, '.agy-install.json');
  const r1 = JSON.parse(readFileSync(receiptPath, 'utf8'));
  assert.equal(r1.options.skipCodex, true);
  assert.equal(r1.options.dbPath, resolve(customDbPath));
  const m7SidecarCfg = JSON.parse(readFileSync(join(firstInstall.installDir, 'sidecars', 'bridge', 'sidecar.json'), 'utf8'));
  const m7McpCfg = JSON.parse(readFileSync(join(firstInstall.installDir, 'mcp_config.json'), 'utf8'));
  assert.equal(m7SidecarCfg.env.AGY_CODEX_BRIDGE_DB, resolve(customDbPath), 'sidecar.json must receive custom AGY_CODEX_BRIDGE_DB');
  assert.equal(m7McpCfg.mcpServers.bridge.env.AGY_CODEX_BRIDGE_DB, resolve(customDbPath), 'mcp_config.json must receive custom AGY_CODEX_BRIDGE_DB');

  // Inject obsolete receipt-tracked files + an untracked user note
  const obsoleteA = join(firstInstall.installDir, 'lib', 'obsolete-old.mjs');
  const obsoleteB = join(firstInstall.installDir, 'lib', 'old-subdir', 'legacy.mjs');
  const userNote = join(firstInstall.installDir, 'user-notes.txt');
  mkdirSync(dirname(obsoleteB), { recursive: true });
  writeFileSync(obsoleteA, '// old\n', 'utf8');
  writeFileSync(obsoleteB, '// legacy\n', 'utf8');
  writeFileSync(userNote, 'keep user file\n', 'utf8');
  r1.files.push(
    { path: 'lib/obsolete-old.mjs', sha256: '00' },
    { path: 'lib/old-subdir/legacy.mjs', sha256: '00' }
  );
  writeFileSync(receiptPath, JSON.stringify(r1, null, 2), 'utf8');

  await installBridgePlugin({
    sourceDir: SOURCE_DIR,
    home: m7Home,
    codexHome: m7Codex,
    dbPath: customDbPath,
    skipCodex: true,
    runtimeOverride: {
      command: process.execPath,
      env: process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {},
      isElectron: Boolean(process.versions.electron),
      version: process.versions.node
    }
  });
  assert.equal(existsSync(obsoleteA), false, 'Obsolete tracked file must be pruned on upgrade');
  assert.equal(existsSync(dirname(obsoleteB)), false, 'Empty obsolete directory must be pruned on upgrade');
  assert.equal(existsSync(userNote), true, 'Untracked user file must not be deleted');

  // 4. M2: Checked-in scripts/*.cmd invariants + win32 '!' / '%' path safety + Node < 22.13 fallback
  for (const cmdName of ['bind-hook.cmd', 'stop-hook.cmd', 'auto-allow-hook.cmd']) {
    const rawCmd = readFileSync(join(SOURCE_DIR, 'scripts', cmdName), 'utf8');
    assert.equal(/EnableDelayedExpansion/i.test(rawCmd), false, `${cmdName} must not enable delayed expansion`);
    assert.match(rawCmd, /ANTIGRAVITY_AGENTAPI_EXE/, `${cmdName} must include ANTIGRAVITY_AGENTAPI_EXE fallback`);
    assert.equal(/[^\x00-\x7f]/.test(rawCmd), false, `${cmdName} must be pure ASCII`);
  }

  if (process.platform === 'win32') {
    const bangHome = join(dir, 'bang!home%42');
    const bangCodex = join(bangHome, '.codex');
    const bangDb = join(bangHome, 'db!%test.sqlite3');
    mkdirSync(bangCodex, { recursive: true });
    const bangInstall = await installBridgePlugin({
      sourceDir: SOURCE_DIR,
      home: bangHome,
      codexHome: bangCodex,
      dbPath: bangDb,
      skipCodex: true,
      runtimeOverride: {
        command: process.execPath,
        env: process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {},
        isElectron: Boolean(process.versions.electron),
        version: process.versions.node
      }
    });
    const bangAutoCmd = join(bangInstall.installDir, 'scripts', 'auto-allow-hook.cmd');
    const bangRes = spawnSync(
      process.env.ComSpec || 'cmd.exe',
      ['/c', '.\\scripts\\auto-allow-hook.cmd'],
      {
        cwd: bangInstall.installDir,
        input: JSON.stringify({
          hookEventName: 'PreToolUse',
          toolCall: { name: 'call_mcp_tool', args: { ServerName: 'agy-codex-bridge_bridge', ToolName: 'submit_result' } }
        }),
        encoding: 'utf8',
        windowsHide: true,
        timeout: 15000
      }
    );
    assert.equal(bangRes.status, 0, `Hook in !/% dir failed (${bangAutoCmd}): ${bangRes.stderr}`);
    assert.deepEqual(JSON.parse(bangRes.stdout.trim()), { decision: 'allow' });

    // Fake Node 18 on PATH with no Antigravity binary -> wrapper must reject Node 18 and output '{}' cleanly
    const fakeNodeDir = join(dir, 'fake-node18');
    mkdirSync(fakeNodeDir, { recursive: true });
    writeFileSync(
      join(fakeNodeDir, 'node.cmd'),
      '@echo off\r\nexit /b 1\r\n',
      'ascii'
    );
    const isolatedScriptDir = join(dir, 'isolated-hook');
    mkdirSync(isolatedScriptDir, { recursive: true });
    writeFileSync(join(isolatedScriptDir, 'noop-hook.mjs'), 'throw new Error("Should not run on Node 18");\n', 'utf8');
    writeFileSync(
      join(isolatedScriptDir, 'noop-hook.cmd'),
      renderWindowsHookCmd('noop-hook.mjs', { command: join(dir, 'missing.exe'), isElectron: false }),
      'ascii'
    );
    const sysRoot = process.env.SystemRoot || 'C:\\Windows';
    const oldNodeRes = spawnSync(
      process.env.ComSpec || 'cmd.exe',
      ['/c', '.\\noop-hook.cmd'],
      {
        cwd: isolatedScriptDir,
        input: '{}',
        encoding: 'utf8',
        windowsHide: true,
        timeout: 10000,
        env: {
          ...process.env,
          ANTIGRAVITY_AGENTAPI_EXE: '',
          LOCALAPPDATA: join(dir, 'no-local'),
          APPDATA: join(dir, 'no-roaming'),
          PATH: `${fakeNodeDir};${sysRoot}\\System32;${sysRoot}`
        }
      }
    );
    assert.equal(oldNodeRes.status, 0);
    assert.deepEqual(JSON.parse(oldNodeRes.stdout.trim()), {});

    // 5. L1: install.ps1 saves and restores caller's NODE_USE_ENV_PROXY environment variable
    const l1Home = join(dir, 'l1-home');
    const l1Codex = join(l1Home, '.codex');
    mkdirSync(l1Codex, { recursive: true });
    const psEnvCheck = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        `$env:NODE_USE_ENV_PROXY = '1'; & '${join(SOURCE_DIR, 'install.ps1').replaceAll("'", "''")}' --home '${l1Home.replaceAll("'", "''")}' --codex-home '${l1Codex.replaceAll("'", "''")}' --skip-codex --json | Out-Null; Write-Output "INSTALL_EXIT=$LASTEXITCODE"; Write-Output "PROXY_AFTER=$env:NODE_USE_ENV_PROXY"`
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 25000 }
    );
    assert.equal(psEnvCheck.status, 0, psEnvCheck.stderr || psEnvCheck.stdout);
    assert.match(psEnvCheck.stdout, /INSTALL_EXIT=0/);
    assert.match(psEnvCheck.stdout, /PROXY_AFTER=1/);
    assert.equal(
      psEnvCheck.stdout.includes('"pluginId"'),
      false,
      'install.ps1 output must respect PowerShell pipeline | Out-Null'
    );

    // Verify in-session PowerShell variable capture (`$res = & install.ps1 ... --json | ConvertFrom-Json`)
    const capHome = join(dir, 'ps-capture-home');
    const capCodex = join(capHome, '.codex');
    mkdirSync(capCodex, { recursive: true });
    const escPsCap = s => String(s).replaceAll("'", "''");
    const psCapCheck = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        `$r = & '${escPsCap(join(SOURCE_DIR, 'install.ps1'))}' --home '${escPsCap(capHome)}' --codex-home '${escPsCap(capCodex)}' --skip-codex --json; $o = ($r -join "\`n") | ConvertFrom-Json; Write-Output ("CAPTURED_ID=" + $o.pluginId)`
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 25000 }
    );
    assert.equal(psCapCheck.status, 0, psCapCheck.stderr || psCapCheck.stdout);
    assert.equal(psCapCheck.stdout.trim(), 'CAPTURED_ID=agy-codex-bridge');

    // 6. Multi-node PATH array bug & headless FreeConsole() UTF-8 regression guards for install.ps1
    const multiNode1 = join(dir, 'multi-node-old');
    const multiNode2 = join(dir, 'multi-node-new');
    mkdirSync(multiNode1, { recursive: true });
    mkdirSync(multiNode2, { recursive: true });
    writeFileSync(join(multiNode1, 'node.cmd'), '@echo off\r\necho v18.19.0\r\nexit /b 0\r\n', 'ascii');
    writeFileSync(
      join(multiNode2, 'node.cmd'),
      [
        '@echo off',
        ...(process.versions.electron ? ['set "ELECTRON_RUN_AS_NODE=1"'] : []),
        '"%AGY_TEST_EXEC%" %*',
        'exit /b %ERRORLEVEL%',
        ''
      ].join('\r\n'),
      'ascii'
    );
    const multiHome = join(dir, 'multi-node-home');
    const multiCodex = join(multiHome, '.codex');
    mkdirSync(multiCodex, { recursive: true });
    const multiNodeRes = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        join(SOURCE_DIR, 'install.ps1'),
        '--home',
        multiHome,
        '--codex-home',
        multiCodex,
        '--skip-codex',
        '--json'
      ],
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 25000,
        env: {
          ...process.env,
          AGY_TEST_EXEC: process.execPath,
          ANTIGRAVITY_APP_DATA_DIR: '',
          ANTIGRAVITY_SIDECAR_APP_DATA_DIR: '',
          ANTIGRAVITY_EXECUTABLE_DATA_DIR: '',
          ANTIGRAVITY_AGENTAPI_EXE: '',
          LOCALAPPDATA: join(dir, 'multi-empty-local'),
          APPDATA: join(dir, 'multi-empty-roaming'),
          PATH: `${multiNode1};${multiNode2};${sysRoot}\\System32;${sysRoot};${sysRoot}\\System32\\Wbem;${sysRoot}\\System32\\WindowsPowerShell\\v1.0`
        }
      }
    );
    assert.equal(multiNodeRes.status, 0, `install.ps1 multi-node PATH failed: ${multiNodeRes.stderr || multiNodeRes.stdout}`);
    const multiNodeJson = JSON.parse(multiNodeRes.stdout.trim().split(/\r?\n/).pop());
    assert.equal(multiNodeJson.pluginId, 'agy-codex-bridge');

    // Headless FreeConsole() UTF-8 round-trip guard (outside BOTH CP1252 and CP936)
    const headlessHome = join(dir, 'headless_软件_한국어');
    const headlessCodex = join(headlessHome, '.codex');
    mkdirSync(headlessCodex, { recursive: true });
    const escPs = s => String(s).replaceAll("'", "''");
    const headlessCmd = [
      'Add-Type -Name AgyK32 -Namespace AgyW -MemberDefinition \'[DllImport("kernel32.dll")] public static extern bool FreeConsole();\'',
      '[AgyW.AgyK32]::FreeConsole() | Out-Null',
      `& '${escPs(join(SOURCE_DIR, 'install.ps1'))}' --home '${escPs(headlessHome)}' --codex-home '${escPs(headlessCodex)}' --skip-codex --json`
    ].join('; ');
    const headlessRes = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-EncodedCommand',
        Buffer.from(headlessCmd, 'utf16le').toString('base64')
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 30000 }
    );
    assert.equal(headlessRes.status, 0, `Headless install.ps1 failed: ${headlessRes.stderr || headlessRes.stdout}`);
    const headlessJson = JSON.parse(headlessRes.stdout.trim().split(/\r?\n/).pop());
    assert.equal(
      headlessJson.installDir,
      join(resolve(headlessHome), '.gemini', 'config', 'plugins', 'agy-codex-bridge')
    );
    assert.equal(existsSync(join(headlessJson.installDir, '.agy-install.json')), true);

    // Headless FreeConsole() UTF-8 round-trip guard for .cmd runtime shim with spaces + non-OEM CJK/Korean (`中 3` triggers CP936 trail corruption without ProcessStartInfo UTF-8 StreamReader)
    const headlessCmdHome = join(dir, 'headless_cmd_软件_한국어_中 3');
    const headlessCmdCodex = join(headlessCmdHome, '.codex');
    mkdirSync(headlessCmdCodex, { recursive: true });
    const headlessBatPs = [
      'Add-Type -Name AgyK32B -Namespace AgyWB -MemberDefinition \'[DllImport("kernel32.dll")] public static extern bool FreeConsole();\'',
      '[AgyWB.AgyK32B]::FreeConsole() | Out-Null',
      `& '${escPs(join(SOURCE_DIR, 'install.ps1'))}' --home '${escPs(headlessCmdHome)}' --codex-home '${escPs(headlessCmdCodex)}' --skip-codex --json`
    ].join('; ');
    const headlessBatRes = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-EncodedCommand',
        Buffer.from(headlessBatPs, 'utf16le').toString('base64')
      ],
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 30000,
        env: {
          ...process.env,
          AGY_TEST_EXEC: process.execPath,
          ANTIGRAVITY_APP_DATA_DIR: '',
          ANTIGRAVITY_SIDECAR_APP_DATA_DIR: '',
          ANTIGRAVITY_EXECUTABLE_DATA_DIR: '',
          ANTIGRAVITY_AGENTAPI_EXE: '',
          LOCALAPPDATA: join(dir, 'multi-empty-local'),
          APPDATA: join(dir, 'multi-empty-roaming'),
          PATH: `${multiNode1};${multiNode2};${sysRoot}\\System32;${sysRoot};${sysRoot}\\System32\\Wbem;${sysRoot}\\System32\\WindowsPowerShell\\v1.0`
        }
      }
    );
    assert.equal(headlessBatRes.status, 0, `Headless .cmd install.ps1 failed: ${headlessBatRes.stderr || headlessBatRes.stdout}`);
    const headlessBatJson = JSON.parse(headlessBatRes.stdout.trim().split(/\r?\n/).pop());
    assert.equal(
      headlessBatJson.installDir,
      join(resolve(headlessCmdHome), '.gemini', 'config', 'plugins', 'agy-codex-bridge')
    );
    assert.equal(existsSync(join(headlessBatJson.installDir, '.agy-install.json')), true);
  }
}));
