import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  inspectClaudeMcpConfig,
  readClaudeConfigStrict,
  removeClaudeMcpServer,
  upsertClaudeMcpServer
} from '../lib/claude-config.mjs';
import { removeCodexMcpConfig, upsertCodexMcpConfig } from '../lib/codex-config.mjs';
import { installBridgePlugin, uninstallBridgePlugin } from '../lib/installer.mjs';
import { createBridgeMcpDispatcher } from '../lib/mcp.mjs';
import {
  authorizeConversation,
  bindConversationDirect,
  buildClaudePairingPrompt,
  getBridgeSettings,
  getStatus
} from '../lib/store.mjs';
import {
  collectReleaseBundle,
  createPluginUpdateManager,
  encodeReleaseBundle,
  sha256Hex
} from '../lib/updater.mjs';

const SOURCE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CONV_CLAUDE = '10000000-0000-4000-8000-000000000031';

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-bridge-claude-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));
}

test('claude-config: preserves unrelated keys & other mcpServers, refuses corrupt JSON without overwriting, and removes cleanly', () => withTempDir(async dir => {
  const claudeJson = join(dir, '.claude.json');

  // 1. Seed existing ~/.claude.json with unrelated settings and another MCP server
  writeFileSync(
    claudeJson,
    JSON.stringify({
      numStartups: 42,
      oauthAccount: { accountUuid: '00000000-0000-4000-8000-000000000099' },
      projects: { '/workspace/demo': { allowedTools: ['Bash'] } },
      mcpServers: {
        filesystem: {
          type: 'stdio',
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-filesystem', '/workspace/demo']
        }
      }
    }, null, 2),
    'utf8'
  );

  const upserted = upsertClaudeMcpServer(claudeJson, {
    command: 'C:\\Program Files\\Antigravity\\Antigravity.exe',
    args: ['C:\\plugins\\agy-codex-bridge\\scripts\\bridge.mjs', 'mcp', 'codex'],
    env: { ELECTRON_RUN_AS_NODE: '1' }
  });
  assert.equal(upserted.updated, true);
  assert.equal(upserted.createdFile, false);

  const afterUpsert = JSON.parse(readFileSync(claudeJson, 'utf8'));
  assert.equal(afterUpsert.numStartups, 42);
  assert.deepEqual(afterUpsert.projects, { '/workspace/demo': { allowedTools: ['Bash'] } });
  assert.equal(afterUpsert.mcpServers.filesystem.command, 'npx');
  assert.deepEqual(afterUpsert.mcpServers.codex_bridge, {
    type: 'stdio',
    command: 'C:\\Program Files\\Antigravity\\Antigravity.exe',
    args: ['C:\\plugins\\agy-codex-bridge\\scripts\\bridge.mjs', 'mcp', 'codex'],
    env: {
      ELECTRON_RUN_AS_NODE: '1',
      NODE_NO_WARNINGS: '1',
      NODE_USE_ENV_PROXY: '0',
      AGY_BRIDGE_CLIENT: 'claude-code'
    }
  });

  // 2. Remove codex_bridge while keeping filesystem + top-level keys intact
  const removed = removeClaudeMcpServer(claudeJson);
  assert.equal(removed.removed, true);
  const afterRemove = JSON.parse(readFileSync(claudeJson, 'utf8'));
  assert.equal(afterRemove.numStartups, 42);
  assert.equal(Object.hasOwn(afterRemove.mcpServers, 'codex_bridge'), false);
  assert.equal(afterRemove.mcpServers.filesystem.command, 'npx');

  // If codex_bridge was the ONLY entry in mcpServers, empty mcpServers object is removed cleanly
  const soloJson = join(dir, 'solo-claude.json');
  writeFileSync(soloJson, JSON.stringify({ theme: 'dark' }, null, 2), 'utf8');
  upsertClaudeMcpServer(soloJson, { command: 'node', args: ['/abs/agy-codex-bridge/scripts/bridge.mjs', 'mcp', 'codex'] });
  assert.equal(inspectClaudeMcpConfig(soloJson).hasServer, true);
  removeClaudeMcpServer(soloJson);
  const soloAfter = JSON.parse(readFileSync(soloJson, 'utf8'));
  assert.deepEqual(soloAfter, { theme: 'dark' });

  // 3. Corrupt JSON MUST throw and NEVER overwrite the user's file!
  const corruptJson = join(dir, 'corrupt-claude.json');
  const rawCorruptContent = '{\n  "numStartups": 12,\n  "mcpServers": { trailing-comma-corruption }\n';
  writeFileSync(corruptJson, rawCorruptContent, 'utf8');

  assert.throws(
    () => readClaudeConfigStrict(corruptJson),
    /invalid JSON.*refusing to overwrite/i
  );
  assert.throws(
    () => upsertClaudeMcpServer(corruptJson, { command: 'node', args: ['bridge.mjs'] }),
    /invalid JSON.*refusing to overwrite/i
  );
  assert.equal(readFileSync(corruptJson, 'utf8'), rawCorruptContent, 'Corrupt ~/.claude.json must remain byte-for-byte untouched');
}));

test('claude-config installer, CLI flags, updater preservation, and client_kind attribution', () => withTempDir(async dir => {
  const fakeRuntime = {
    command: process.execPath,
    env: { ELECTRON_RUN_AS_NODE: '1', NODE_NO_WARNINGS: '1', NODE_USE_ENV_PROXY: '0' },
    isElectron: true,
    version: process.versions.node
  };

  // 1. Clean host (no ~/.claude.json, no ~/.claude, empty PATH) -> does NOT create ~/.claude.json!
  const cleanHome = join(dir, 'clean-home');
  mkdirSync(join(cleanHome, '.codex'), { recursive: true });
  const cleanInstall = await installBridgePlugin({
    sourceDir: SOURCE_DIR,
    home: cleanHome,
    codexHome: join(cleanHome, '.codex'),
    runtimeOverride: fakeRuntime,
    env: { PATH: '', Path: '' }
  });
  assert.equal(cleanInstall.claude.skipped, true);
  assert.equal(cleanInstall.claude.detected, false);
  assert.equal(existsSync(join(cleanHome, '.claude.json')), false);

  // 2. Auto-detection when ~/.claude directory exists (and --skip-claude overrides auto-detect)
  const autoHome = join(dir, 'auto-home');
  mkdirSync(join(autoHome, '.claude'), { recursive: true });
  mkdirSync(join(autoHome, '.codex'), { recursive: true });

  const skippedInstall = await installBridgePlugin({
    sourceDir: SOURCE_DIR,
    home: autoHome,
    codexHome: join(autoHome, '.codex'),
    skipClaude: true,
    runtimeOverride: fakeRuntime,
    env: { PATH: '', Path: '' }
  });
  assert.equal(skippedInstall.claude.skipped, true);
  assert.equal(existsSync(join(autoHome, '.claude.json')), false);

  const autoInstall = await installBridgePlugin({
    sourceDir: SOURCE_DIR,
    home: autoHome,
    codexHome: join(autoHome, '.codex'),
    runtimeOverride: fakeRuntime,
    env: { PATH: '', Path: '' }
  });
  assert.equal(autoInstall.claude.updated, true);
  assert.equal(existsSync(join(autoHome, '.claude.json')), true);
  const autoClaudeCfg = JSON.parse(readFileSync(join(autoHome, '.claude.json'), 'utf8'));
  assert.equal(autoClaudeCfg.mcpServers.codex_bridge.env.AGY_BRIDGE_CLIENT, 'claude-code');
  assert.equal(autoClaudeCfg.mcpServers.codex_bridge.env.ELECTRON_RUN_AS_NODE, '1');

  // 3. Auto-detection via `claude` binary on PATH
  const pathHome = join(dir, 'path-home');
  const fakeBin = join(dir, 'fake-claude-bin');
  mkdirSync(join(pathHome, '.codex'), { recursive: true });
  mkdirSync(fakeBin, { recursive: true });
  if (process.platform === 'win32') {
    writeFileSync(join(fakeBin, 'claude.cmd'), '@echo off\r\necho 1.0.0\r\n', 'ascii');
  } else {
    const shBin = join(fakeBin, 'claude');
    writeFileSync(shBin, '#!/bin/sh\necho 1.0.0\n', 'utf8');
    chmodSync(shBin, 0o755);
  }
  const pathInstall = await installBridgePlugin({
    sourceDir: SOURCE_DIR,
    home: pathHome,
    codexHome: join(pathHome, '.codex'),
    runtimeOverride: fakeRuntime,
    env: { PATH: fakeBin, Path: fakeBin }
  });
  assert.equal(pathInstall.claude.detected, true);
  assert.equal(pathInstall.claude.reason, 'cli_on_path');
  assert.equal(existsSync(join(pathHome, '.claude.json')), true);

  // 4. Corrupt ~/.claude.json causes installBridgePlugin to fail fast without overwriting it
  const corruptHome = join(dir, 'corrupt-home');
  mkdirSync(corruptHome, { recursive: true });
  const corruptPath = join(corruptHome, '.claude.json');
  writeFileSync(corruptPath, '{ broken json', 'utf8');
  await assert.rejects(
    () => installBridgePlugin({
      sourceDir: SOURCE_DIR,
      home: corruptHome,
      runtimeOverride: fakeRuntime,
      env: { PATH: '', Path: '' }
    }),
    /invalid JSON/i
  );
  assert.equal(readFileSync(corruptPath, 'utf8'), '{ broken json');

  // 5. CLI scripts/install.mjs --claude --claude-config <path> and scripts/uninstall.mjs --claude-config <path>
  const cliHome = join(dir, 'cli-home');
  const customClaudeCfg = join(dir, 'custom-claude', 'claude.json');
  const cliInstallRun = spawnSync(
    process.execPath,
    [
      join(SOURCE_DIR, 'scripts', 'install.mjs'),
      '--home', cliHome,
      '--codex-home', join(cliHome, '.codex'),
      '--claude',
      '--claude-config', customClaudeCfg,
      '--json'
    ],
    {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      encoding: 'utf8'
    }
  );
  assert.equal(cliInstallRun.status, 0, cliInstallRun.stderr);
  assert.equal(inspectClaudeMcpConfig(customClaudeCfg).hasServer, true);

  // Also verify top-level install.ps1 / install.sh and uninstall.ps1 / uninstall.sh forward --claude / --claude-config cleanly
  const wrapperHome = join(dir, 'wrapper-home');
  const wrapperClaudeCfg = join(dir, 'wrapper-claude', 'claude.json');
  const wrapperInstall = process.platform === 'win32'
    ? spawnSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-ExecutionPolicy', 'Bypass',
          '-File', join(SOURCE_DIR, 'install.ps1'),
          '--home', wrapperHome,
          '--codex-home', join(wrapperHome, '.codex'),
          '--claude',
          '--claude-config', wrapperClaudeCfg,
          '--json'
        ],
        { env: process.env, encoding: 'utf8', windowsHide: true }
      )
    : spawnSync(
        'sh',
        [
          join(SOURCE_DIR, 'install.sh'),
          '--home', wrapperHome,
          '--codex-home', join(wrapperHome, '.codex'),
          '--claude',
          '--claude-config', wrapperClaudeCfg,
          '--json'
        ],
        { env: process.env, encoding: 'utf8' }
      );
  assert.equal(wrapperInstall.status, 0, wrapperInstall.stderr);
  assert.equal(inspectClaudeMcpConfig(wrapperClaudeCfg).hasServer, true);

  const wrapperUninstall = process.platform === 'win32'
    ? spawnSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-ExecutionPolicy', 'Bypass',
          '-File', join(SOURCE_DIR, 'uninstall.ps1'),
          '--home', wrapperHome,
          '--codex-home', join(wrapperHome, '.codex'),
          '--claude-config', wrapperClaudeCfg,
          '--json'
        ],
        { env: process.env, encoding: 'utf8', windowsHide: true }
      )
    : spawnSync(
        'sh',
        [
          join(SOURCE_DIR, 'uninstall.sh'),
          '--home', wrapperHome,
          '--codex-home', join(wrapperHome, '.codex'),
          '--claude-config', wrapperClaudeCfg,
          '--json'
        ],
        { env: process.env, encoding: 'utf8' }
      );
  assert.equal(wrapperUninstall.status, 0, wrapperUninstall.stderr);
  assert.equal(inspectClaudeMcpConfig(wrapperClaudeCfg).hasServer, false);

  // 6. Updater hot-update preservation:
  //    a) cleanHome (no ~/.claude.json) -> hot-update NEVER creates ~/.claude.json even if claude appears on PATH!
  //    b) cliHome (customClaudeCfg has codex_bridge) -> hot-update updates customClaudeCfg cleanly!
  const baseBundle = collectReleaseBundle(SOURCE_DIR);
  const nextVer = '0.5.0-beta.2';
  const nextBundle = {
    ...baseBundle,
    version: nextVer,
    files: baseBundle.files.map(f => {
      if (f.path === 'package.json' || f.path === 'plugin.json') {
        const obj = JSON.parse(Buffer.from(f.data, 'base64').toString('utf8'));
        obj.version = nextVer;
        const buf = Buffer.from(`${JSON.stringify(obj, null, 2)}\n`, 'utf8');
        return { path: f.path, sha256: sha256Hex(buf), data: buf.toString('base64') };
      }
      return f;
    })
  };
  const { bytes: nextBytes, sha256: nextSha, fileName: nextName } = encodeReleaseBundle(nextBundle);
  const mockFetcher = async url => {
    if (url.includes('api.github.com')) {
      return {
        status: 200,
        ok: true,
        headers: {},
        text: async () => JSON.stringify([
          {
            tag_name: `v${nextVer}`,
            prerelease: true,
            draft: false,
            body: 'Beta 2',
            assets: [{ name: nextName }, { name: `${nextName}.sha256` }]
          }
        ])
      };
    }
    if (url.endsWith('.sha256')) {
      return { status: 200, ok: true, headers: {}, bytes: Buffer.from(`${nextSha}  ${nextName}\n`, 'utf8') };
    }
    return { status: 200, ok: true, headers: {}, bytes: nextBytes };
  };

  const cleanMgr = createPluginUpdateManager({
    dataDir: dirname(cleanInstall.dbPath),
    home: cleanHome,
    codexHome: join(cleanHome, '.codex'),
    getCurrentVersion: () => '0.5.0-beta.1',
    getSettings: () => ({ ...getBridgeSettings(cleanInstall.dbPath), update_channel: 'beta' }),
    fetcher: mockFetcher,
    env: { ...process.env, PATH: fakeBin, Path: fakeBin }
  });
  await cleanMgr.installUpdate({ expectedVersion: nextVer });
  assert.equal(existsSync(join(cleanHome, '.claude.json')), false, 'Hot-update must NOT unexpectedly create ~/.claude.json');
  const cleanReceiptAfterUpdate = JSON.parse(
    readFileSync(join(cleanHome, '.gemini', 'config', 'plugins', 'agy-codex-bridge', '.agy-install.json'), 'utf8')
  );
  assert.equal(cleanReceiptAfterUpdate.options.skipClaude, false, 'Hot-update must NOT mutate receipt options.skipClaude to true');

  const conflictUninstall = spawnSync(
    process.execPath,
    [join(SOURCE_DIR, 'scripts', 'uninstall.mjs'), '--claude', '--skip-claude'],
    { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8' }
  );
  assert.notEqual(conflictUninstall.status, 0);
  assert.match(conflictUninstall.stderr, /Cannot combine/i);

  const cliInstalledJson = JSON.parse(cliInstallRun.stdout.trim());
  const cliMgr = createPluginUpdateManager({
    dataDir: dirname(cliInstalledJson.dbPath),
    home: cliHome,
    codexHome: join(cliHome, '.codex'),
    getCurrentVersion: () => '0.5.0-beta.1',
    getSettings: () => ({ ...getBridgeSettings(cliInstalledJson.dbPath), update_channel: 'beta' }),
    fetcher: mockFetcher,
    env: process.env
  });
  await cliMgr.installUpdate({ expectedVersion: nextVer });
  assert.equal(inspectClaudeMcpConfig(customClaudeCfg).hasServer, true);

  // Uninstall removes codex_bridge from customClaudeCfg cleanly
  const uninstRes = await uninstallBridgePlugin({
    home: cliHome,
    codexHome: join(cliHome, '.codex'),
    claudeConfigPath: customClaudeCfg
  });
  assert.equal(uninstRes.claude.removed, true);
  assert.equal(inspectClaudeMcpConfig(customClaudeCfg).hasServer, false);

  // 7. Client attribution via AGY_BRIDGE_CLIENT="claude-code" + tailored Claude pairing prompt
  const attrDb = join(dir, 'attr', 'bridge.sqlite3');
  bindConversationDirect(attrDb, CONV_CLAUDE, { label: 'Claude Pair Session' });
  const claudeMcp = createBridgeMcpDispatcher({
    dbPath: attrDb,
    role: 'codex',
    storeOptions: { env: { AGY_BRIDGE_CLIENT: 'claude-code' } }
  });
  await claudeMcp.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'bind_codex_chat', arguments: { conversation_id: CONV_CLAUDE, delivery_mode: 'poll_only' } }
  });
  const sentResp = await claudeMcp.handleMessage({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'send_task', arguments: { conversation_id: CONV_CLAUDE, prompt: 'Hello from Claude Code' } }
  });
  const sentObj = JSON.parse(sentResp.result.content[0].text);
  assert.equal(sentObj.client_kind, 'claude-code');
  const st = getStatus(attrDb);
  assert.equal(st.queued_tasks[0].client_kind, 'claude-code');
  assert.equal(st.authorized_conversations[0].client_kind, 'claude-code');

  const authOut = authorizeConversation(attrDb, CONV_CLAUDE, { client: 'claude-code', makeDefault: false });
  assert.equal(authOut.claude_pairing_prompt.includes('CODEX_THREAD_ID'), false);
  assert.equal(authOut.claude_pairing_prompt_en.includes('CODEX_THREAD_ID'), false);
  assert.match(buildClaudePairingPrompt({ conversation_id: CONV_CLAUDE, lang: 'en' }), /Claude Code/);
}));

test('audit regressions [MEDIUM-1, MEDIUM-2, MEDIUM-3, MEDIUM-6]: v0.4.0->v0.5.0-beta.1 hot-update Claude registration, relative-path uninstall + CWD restore, symlink preservation, and corrupt config uninstall resilience', () => withTempDir(async dir => {
  const fakeRuntime = {
    command: process.execPath,
    env: { ELECTRON_RUN_AS_NODE: '1', NODE_NO_WARNINGS: '1', NODE_USE_ENV_PROXY: '0' },
    isElectron: true,
    version: process.versions.node
  };

  // 1. [MEDIUM-1] Hot-update from v0.4.0 receipt (no `options.skipClaude` key):
  //    a) Existing valid ~/.claude.json -> auto-registers mcpServers.codex_bridge!
  //    b) Corrupt ~/.claude.json -> hot-update still succeeds without overwriting corrupt file!
  const baseBundle = collectReleaseBundle(SOURCE_DIR);
  const targetVer = '0.5.0-beta.2';
  const targetBundle = {
    ...baseBundle,
    version: targetVer,
    files: baseBundle.files.map(f => {
      if (f.path === 'package.json' || f.path === 'plugin.json') {
        const obj = JSON.parse(Buffer.from(f.data, 'base64').toString('utf8'));
        obj.version = targetVer;
        const buf = Buffer.from(`${JSON.stringify(obj, null, 2)}\n`, 'utf8');
        return { path: f.path, sha256: sha256Hex(buf), data: buf.toString('base64') };
      }
      return f;
    })
  };
  const { bytes: bundleBytes, sha256: bundleSha, fileName: bundleFileName } = encodeReleaseBundle(targetBundle);
  const mockFetcher = async url => {
    if (url.includes('api.github.com')) {
      return {
        status: 200,
        ok: true,
        headers: {},
        text: async () => JSON.stringify([
          {
            tag_name: `v${targetVer}`,
            prerelease: true,
            draft: false,
            body: 'Hot update test',
            assets: [{ name: bundleFileName }, { name: `${bundleFileName}.sha256` }]
          }
        ])
      };
    }
    if (url.endsWith('.sha256')) {
      return { status: 200, ok: true, headers: {}, bytes: Buffer.from(`${bundleSha}  ${bundleFileName}\n`, 'utf8') };
    }
    return { status: 200, ok: true, headers: {}, bytes: bundleBytes };
  };

  const v040ValidHome = join(dir, 'v040-valid-claude');
  mkdirSync(join(v040ValidHome, '.codex'), { recursive: true });
  const v040Install = await installBridgePlugin({
    sourceDir: SOURCE_DIR,
    home: v040ValidHome,
    codexHome: join(v040ValidHome, '.codex'),
    skipClaude: true,
    runtimeOverride: fakeRuntime,
    env: { PATH: '', Path: '' }
  });
  // Rewrite receipt to match v0.4.0 format (no skipClaude field) and seed existing valid ~/.claude.json without codex_bridge
  const v040ReceiptPath = join(v040Install.installDir, '.agy-install.json');
  const v040ReceiptObj = JSON.parse(readFileSync(v040ReceiptPath, 'utf8'));
  delete v040ReceiptObj.options.skipClaude;
  delete v040ReceiptObj.options.claudeConfigPath;
  v040ReceiptObj.version = '0.4.0';
  writeFileSync(v040ReceiptPath, JSON.stringify(v040ReceiptObj, null, 2), 'utf8');
  writeFileSync(
    join(v040ValidHome, '.claude.json'),
    JSON.stringify({ numStartups: 7, mcpServers: { other: { command: 'npx', args: ['other'] } } }, null, 2),
    'utf8'
  );

  const v040Mgr = createPluginUpdateManager({
    dataDir: dirname(v040Install.dbPath),
    home: v040ValidHome,
    codexHome: join(v040ValidHome, '.codex'),
    getCurrentVersion: () => '0.4.0',
    getSettings: () => ({ ...getBridgeSettings(v040Install.dbPath), update_channel: 'beta' }),
    fetcher: mockFetcher,
    env: { PATH: '', Path: '' }
  });
  await v040Mgr.installUpdate({ expectedVersion: targetVer });
  const afterV040Claude = JSON.parse(readFileSync(join(v040ValidHome, '.claude.json'), 'utf8'));
  assert.equal(afterV040Claude.numStartups, 7);
  assert.equal(afterV040Claude.mcpServers.other.command, 'npx');
  assert.ok(afterV040Claude.mcpServers.codex_bridge, 'v0.4.0 -> v0.5.0-beta hot-update must auto-register existing valid ~/.claude.json');

  // Repeat with corrupt ~/.claude.json on v0.4.0 receipt -> hot-update must NOT brick and must NOT overwrite corrupt JSON!
  const v040CorruptHome = join(dir, 'v040-corrupt-claude');
  mkdirSync(join(v040CorruptHome, '.codex'), { recursive: true });
  const v040CorruptInst = await installBridgePlugin({
    sourceDir: SOURCE_DIR,
    home: v040CorruptHome,
    codexHome: join(v040CorruptHome, '.codex'),
    skipClaude: true,
    runtimeOverride: fakeRuntime,
    env: { PATH: '', Path: '' }
  });
  const corruptRecPath = join(v040CorruptInst.installDir, '.agy-install.json');
  const corruptRecObj = JSON.parse(readFileSync(corruptRecPath, 'utf8'));
  delete corruptRecObj.options.skipClaude;
  corruptRecObj.version = '0.4.0';
  writeFileSync(corruptRecPath, JSON.stringify(corruptRecObj, null, 2), 'utf8');
  const rawCorruptClaude = '{ "broken": true, trailing }';
  writeFileSync(join(v040CorruptHome, '.claude.json'), rawCorruptClaude, 'utf8');

  const v040CorruptMgr = createPluginUpdateManager({
    dataDir: dirname(v040CorruptInst.dbPath),
    home: v040CorruptHome,
    codexHome: join(v040CorruptHome, '.codex'),
    getCurrentVersion: () => '0.4.0',
    getSettings: () => ({ ...getBridgeSettings(v040CorruptInst.dbPath), update_channel: 'beta' }),
    fetcher: mockFetcher,
    env: { PATH: '', Path: '' }
  });
  const corruptUpdateRes = await v040CorruptMgr.installUpdate({ expectedVersion: targetVer });
  assert.equal(corruptUpdateRes.installed, true);
  assert.equal(readFileSync(join(v040CorruptHome, '.claude.json'), 'utf8'), rawCorruptClaude);

  // 2. [MEDIUM-2] Relative --home / --codex-home / --claude-config resolution before chdir & install.ps1 CWD restoration!
  const callerWorkDir = join(dir, 'caller-work-cwd');
  mkdirSync(callerWorkDir, { recursive: true });
  const absRelHome = join(callerWorkDir, 'rel-home');
  const absRelCodex = join(callerWorkDir, 'rel-codex');
  const absRelClaude = join(callerWorkDir, 'rel-claude.json');

  await installBridgePlugin({
    sourceDir: SOURCE_DIR,
    home: absRelHome,
    codexHome: absRelCodex,
    claudeConfigPath: absRelClaude,
    claude: true,
    runtimeOverride: fakeRuntime,
    env: { PATH: '', Path: '' }
  });
  assert.equal(inspectClaudeMcpConfig(absRelClaude).hasServer, true);

  if (process.platform === 'win32') {
    const psRelRun = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-ExecutionPolicy', 'Bypass',
        '-Command',
        [
          `Set-Location -LiteralPath '${callerWorkDir.replaceAll("'", "''")}'`,
          `& '${join(SOURCE_DIR, 'uninstall.ps1').replaceAll("'", "''")}' --home ./rel-home --codex-home ./rel-codex --claude-config ./rel-claude.json --json | Out-Null`,
          'if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }',
          'Write-Output ((Get-Location).ProviderPath)'
        ].join('; ')
      ],
      { env: process.env, encoding: 'utf8', windowsHide: true }
    );
    assert.equal(psRelRun.status, 0, psRelRun.stderr || psRelRun.stdout);
    const restoredCwd = psRelRun.stdout.trim().split(/\r?\n/).pop().trim();
    assert.equal(
      realpathSync.native(restoredCwd).toLowerCase(),
      realpathSync.native(callerWorkDir).toLowerCase(),
      'install.ps1 Uninstall must restore original caller CWD'
    );
  } else {
    const shRelRun = spawnSync(
      'sh',
      [
        join(SOURCE_DIR, 'uninstall.sh'),
        '--home', './rel-home',
        '--codex-home', './rel-codex',
        '--claude-config', './rel-claude.json',
        '--json'
      ],
      { cwd: callerWorkDir, env: process.env, encoding: 'utf8' }
    );
    assert.equal(shRelRun.status, 0, shRelRun.stderr || shRelRun.stdout);
  }
  assert.equal(existsSync(join(absRelHome, '.gemini', 'config', 'plugins', 'agy-codex-bridge')), false);
  assert.equal(inspectClaudeMcpConfig(absRelClaude).hasServer, false);

  // 3. [MEDIUM-3] Symlink target preservation in atomicWriteText (claude-config & codex-config) + dangling symlink rejection
  const dotfileStore = join(dir, 'dotfiles-repo');
  const linkHolder = join(dir, 'symlink-home');
  mkdirSync(dotfileStore, { recursive: true });
  mkdirSync(linkHolder, { recursive: true });
  const realClaudeDotfile = join(dotfileStore, 'claude.json');
  const realCodexDotfile = join(dotfileStore, 'config.toml');
  writeFileSync(realClaudeDotfile, JSON.stringify({ theme: 'dark' }, null, 2), { encoding: 'utf8', mode: 0o644 });
  writeFileSync(realCodexDotfile, 'model = "gpt-5.4"\n', { encoding: 'utf8', mode: 0o644 });
  if (process.platform !== 'win32') {
    chmodSync(realClaudeDotfile, 0o644);
    chmodSync(realCodexDotfile, 0o644);
  }

  const symlinkClaude = join(linkHolder, '.claude.json');
  const symlinkCodex = join(linkHolder, 'config.toml');
  const danglingLink = join(linkHolder, 'dangling-claude.json');
  let canCreateFileSymlink = false;
  try {
    symlinkSync(realClaudeDotfile, symlinkClaude, 'file');
    symlinkSync(realCodexDotfile, symlinkCodex, 'file');
    symlinkSync(join(dotfileStore, 'missing-target.json'), danglingLink, 'file');
    canCreateFileSymlink = true;
  } catch (err) {
    if (process.platform !== 'win32' || err?.code !== 'EPERM') throw err;
  }

  if (canCreateFileSymlink) {
    upsertClaudeMcpServer(symlinkClaude, {
      command: 'node',
      args: ['/opt/agy-codex-bridge/scripts/bridge.mjs', 'mcp', 'codex']
    });
    upsertCodexMcpConfig(symlinkCodex, {
      command: 'node',
      args: ['/opt/agy-codex-bridge/scripts/bridge.mjs', 'mcp', 'codex']
    });
    assert.equal(lstatSync(symlinkClaude).isSymbolicLink(), true, '~/.claude.json symlink must remain a symlink after upsert');
    assert.equal(lstatSync(symlinkCodex).isSymbolicLink(), true, 'config.toml symlink must remain a symlink after upsert');
    assert.equal(JSON.parse(readFileSync(realClaudeDotfile, 'utf8')).theme, 'dark');
    assert.ok(JSON.parse(readFileSync(realClaudeDotfile, 'utf8')).mcpServers.codex_bridge);
    assert.match(readFileSync(realCodexDotfile, 'utf8'), /\[mcp_servers\.codex_bridge\]/);
    if (process.platform !== 'win32') {
      assert.equal(statSync(realClaudeDotfile).mode & 0o777, 0o644);
      assert.equal(statSync(realCodexDotfile).mode & 0o777, 0o644);
    }

    removeClaudeMcpServer(symlinkClaude);
    removeCodexMcpConfig(symlinkCodex);
    assert.equal(lstatSync(symlinkClaude).isSymbolicLink(), true, '~/.claude.json symlink must remain a symlink after remove');
    assert.equal(lstatSync(symlinkCodex).isSymbolicLink(), true, 'config.toml symlink must remain a symlink after remove');

    assert.throws(
      () => upsertClaudeMcpServer(danglingLink, { command: 'node', args: ['bridge.mjs'] }),
      /dangling/i
    );
    assert.equal(lstatSync(danglingLink).isSymbolicLink(), true, 'Dangling symlink must never be replaced');
  }

  // 4. [MEDIUM-6] uninstallBridgePlugin resilience when BOTH ~/.claude.json and ~/.codex/config.toml are corrupt!
  const corruptUninstallHome = join(dir, 'corrupt-uninstall-home');
  mkdirSync(join(corruptUninstallHome, '.codex'), { recursive: true });
  const cuInst = await installBridgePlugin({
    sourceDir: SOURCE_DIR,
    home: corruptUninstallHome,
    codexHome: join(corruptUninstallHome, '.codex'),
    claude: true,
    runtimeOverride: fakeRuntime,
    env: { PATH: '', Path: '' }
  });
  const corruptClaudeRaw = '{\n  "mcpServers": { broken\n';
  const corruptTomlRaw = '[mcp_servers.codex_bridge\ncommand = "unterminated\n';
  writeFileSync(join(corruptUninstallHome, '.claude.json'), corruptClaudeRaw, 'utf8');
  writeFileSync(join(corruptUninstallHome, '.codex', 'config.toml'), corruptTomlRaw, 'utf8');

  const cuRes = await uninstallBridgePlugin({
    home: corruptUninstallHome,
    codexHome: join(corruptUninstallHome, '.codex')
  });
  assert.equal(cuRes.claude.removed, false);
  assert.equal(cuRes.claude.reason, 'invalid-config');
  assert.ok(cuRes.claude.warning);
  assert.equal(cuRes.codex.removed, false);
  assert.equal(cuRes.codex.reason, 'invalid-config');
  assert.ok(cuRes.codex.warning);
  assert.equal(readFileSync(join(corruptUninstallHome, '.claude.json'), 'utf8'), corruptClaudeRaw);
  assert.equal(readFileSync(join(corruptUninstallHome, '.codex', 'config.toml'), 'utf8'), corruptTomlRaw);
  assert.equal(existsSync(cuInst.installDir), false, 'installDir must still be removed even when user configs are corrupt');
  assert.equal(existsSync(dirname(cuInst.dbPath)), false, 'dataDir must still be removed even when user configs are corrupt');
}));
