import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import {
  BRIDGE_MCP_PERMISSION_GRANTS,
  installBridgePlugin,
  syncAutoAllowMcpSetting
} from '../lib/installer.mjs';
import {
  BridgeError,
  bindConversationDirect,
  checkStopHookPayload,
  claimNextQueuedTask,
  finalizeTaskDelivery,
  getBridgeSettings,
  initializeStore,
  isBridgeCompletelyIdle,
  sendTask,
  submitResult,
  updateBridgeSettings
} from '../lib/store.mjs';
import {
  checkForPluginUpdates,
  collectReleaseBundle,
  compareSemver,
  createGitHubUpdateFetcher,
  createPluginUpdateManager,
  decodeReleaseBundle,
  encodeReleaseBundle,
  isSafeBundlePath,
  isSameMajorVersion,
  releaseBundleName,
  sha256Hex
} from '../lib/updater.mjs';

const SOURCE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CONV_A = '10000000-0000-4000-8000-000000000001';

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-bridge-updater-test-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 });
      } catch {}
    });
}

function jsonResp(status, obj) {
  return {
    status,
    headers: { 'content-type': 'application/json' },
    bytes: Buffer.from(JSON.stringify(obj), 'utf8')
  };
}

test('updater: semver ordering, 404 no-release handling, Beta/Stable channel rules, and rate-limit HTML fallback', async () => {
  assert.equal(compareSemver('0.4.0', '0.4.0'), 0);
  assert.equal(compareSemver('0.4.1', '0.4.0'), 1);
  assert.equal(compareSemver('0.4.0', '0.4.0-beta.1'), 1);
  assert.equal(compareSemver('0.4.0-beta.10', '0.4.0-beta.2'), 1);
  assert.equal(compareSemver('not-semver', '0.4.0'), null);
  assert.equal(isSameMajorVersion('0.4.0', '0.9.2'), true);
  assert.equal(isSameMajorVersion('0.4.0', '1.0.0'), false);

  // 1. Repo with 0 published GitHub Releases (HTTP 404) -> clean up_to_date
  const zeroRel = await checkForPluginUpdates({
    currentVersion: '0.4.0',
    channel: 'stable',
    fetcher: async () => jsonResp(404, { message: 'Not Found' })
  });
  assert.equal(zeroRel.status, 'up_to_date');
  assert.equal(zeroRel.no_releases_published, true);
  assert.equal(zeroRel.message, '当前已是最新版本');

  // 2. Beta channel discovers prerelease, while switching back to Stable never downgrades
  const mockReleases = [
    {
      tag_name: 'v0.5.0-beta.1',
      prerelease: true,
      draft: false,
      html_url: 'https://github.com/MOLUOGH/agy-codex-bridge/releases/tag/v0.5.0-beta.1',
      body: 'Beta preview notes',
      assets: [
        {
          name: releaseBundleName('0.5.0-beta.1'),
          digest: 'sha256:' + 'a'.repeat(64)
        }
      ]
    },
    {
      tag_name: 'v0.4.0',
      prerelease: false,
      draft: false,
      html_url: 'https://github.com/MOLUOGH/agy-codex-bridge/releases/tag/v0.4.0',
      body: 'Stable release',
      assets: [
        {
          name: releaseBundleName('0.4.0'),
          digest: 'sha256:' + 'b'.repeat(64)
        }
      ]
    }
  ];

  const betaRes = await checkForPluginUpdates({
    currentVersion: '0.4.0',
    channel: 'beta',
    fetcher: async url => {
      if (url.includes('/releases?')) return jsonResp(200, mockReleases);
      return jsonResp(200, mockReleases[1]);
    }
  });
  assert.equal(betaRes.status, 'available');
  assert.equal(betaRes.latest_version, '0.5.0-beta.1');
  assert.equal(betaRes.prerelease, true);
  assert.equal(betaRes.can_install, true);

  // Already on 0.5.0-beta.1, switching channel back to Stable (latest stable 0.4.0) MUST NOT downgrade!
  const noDowngrade = await checkForPluginUpdates({
    currentVersion: '0.5.0-beta.1',
    channel: 'stable',
    fetcher: async () => jsonResp(200, mockReleases[1])
  });
  assert.equal(noDowngrade.status, 'up_to_date');
  assert.equal(noDowngrade.can_install, false);

  // 3. GitHub API 403 rate limit falls back to /releases/latest 302 redirect + .sha256 probe
  const fallbackRes = await checkForPluginUpdates({
    currentVersion: '0.4.0',
    channel: 'stable',
    fetcher: async (url, opts) => {
      if (url.includes('api.github.com')) {
        return jsonResp(403, { message: 'API rate limit exceeded' });
      }
      if (url.endsWith('/releases/latest')) {
        return {
          status: 302,
          headers: { location: 'https://github.com/MOLUOGH/agy-codex-bridge/releases/tag/v0.4.2' },
          bytes: Buffer.alloc(0)
        };
      }
      if (opts?.method === 'HEAD' && url.endsWith(`${releaseBundleName('0.4.2')}.sha256`)) {
        return {
          status: 302,
          headers: { location: 'https://objects.githubusercontent.com/mock-sha256' },
          bytes: Buffer.alloc(0)
        };
      }
      return jsonResp(404, {});
    }
  });
  assert.equal(fallbackRes.status, 'available');
  assert.equal(fallbackRes.latest_version, '0.4.2');
  assert.equal(fallbackRes.can_install, true);

  // 3b. GitHub API 403 rate limit when tag exists WITHOUT .sha256/.bundle.gz asset -> can_install MUST be false!
  const tagOnlyFallback = await checkForPluginUpdates({
    currentVersion: '0.4.0',
    channel: 'stable',
    fetcher: async url => {
      if (url.includes('api.github.com')) return jsonResp(403, { message: 'API rate limit exceeded' });
      if (url.endsWith('/releases/latest')) {
        return {
          status: 302,
          headers: { location: 'https://github.com/MOLUOGH/agy-codex-bridge/releases/tag/v0.4.2' },
          bytes: Buffer.alloc(0)
        };
      }
      return jsonResp(404, {});
    }
  });
  assert.equal(tagOnlyFallback.status, 'available');
  assert.equal(tagOnlyFallback.can_install, false);
  assert.equal(tagOnlyFallback.asset, null);

  // 4. Concurrent channel switch (in-flight stable check + immediate beta check) MUST NOT hijack beta check!
  const chanTmp = mkdtempSync(join(tmpdir(), 'agy-bridge-chan-race-'));
  try {
    let activeChannel = 'stable';
    const raceMgr = createPluginUpdateManager({
      dataDir: chanTmp,
      getCurrentVersion: () => '0.4.0',
      getSettings: () => ({ update_channel: activeChannel, auto_allow_mcp: true }),
      fetcher: async url => {
        await new Promise(r => setTimeout(r, 40));
        if (url.includes('/releases?')) return jsonResp(200, mockReleases);
        return jsonResp(404, { message: 'Not Found' });
      }
    });
    const pStable = raceMgr.checkNow({ channel: 'stable', force: true });
    activeChannel = 'beta';
    const betaConcurrent = await raceMgr.checkNow({ channel: 'beta', force: true });
    const stableConcurrent = await pStable;
    assert.equal(betaConcurrent.status, 'available');
    assert.equal(betaConcurrent.latest_version, '0.5.0-beta.1');
    assert.equal(stableConcurrent.status, 'up_to_date');
  } finally {
    rmSync(chanTmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }

  // 5. M5: checkForPluginUpdates follows allowlisted GitHub HTTPS 301/302/307/308 redirects and blocks untrusted redirects
  const redirectedRel = await checkForPluginUpdates({
    currentVersion: '0.4.0',
    channel: 'stable',
    fetcher: async url => {
      if (url.includes('/repos/') && url.endsWith('/releases/latest')) {
        return {
          status: 307,
          headers: { location: 'https://api.github.com/repositories/123456/releases/latest' },
          bytes: Buffer.alloc(0)
        };
      }
      if (url === 'https://api.github.com/repositories/123456/releases/latest') {
        return jsonResp(200, {
          ...mockReleases[1],
          tag_name: 'v0.4.3',
          assets: [{ name: releaseBundleName('0.4.3'), digest: 'sha256:' + 'c'.repeat(64) }]
        });
      }
      return jsonResp(404, {});
    }
  });
  assert.equal(redirectedRel.status, 'available');
  assert.equal(redirectedRel.latest_version, '0.4.3');

  await assert.rejects(
    () => checkForPluginUpdates({
      currentVersion: '0.4.0',
      channel: 'stable',
      fetcher: async () => ({
        status: 302,
        headers: { location: 'https://evil.example.com/releases.json' },
        bytes: Buffer.alloc(0)
      })
    }),
    err => err instanceof BridgeError && err.code === 'INVALID_UPDATE_URL'
  );
});

test('updater: release bundle pack/unpack, build-release CLI, and tamper/path-traversal rejection', () => withTempDir(async dir => {
  assert.equal(isSafeBundlePath('lib/store.mjs'), true);
  assert.equal(isSafeBundlePath('../outside.mjs'), false);
  assert.equal(isSafeBundlePath('/abs/path.mjs'), false);
  assert.equal(isSafeBundlePath('lib\\win.mjs'), false);
  assert.equal(isSafeBundlePath('CON.mjs'), false);
  assert.equal(isSafeBundlePath('scripts/trailing.'), false);

  const repoPkgVer = JSON.parse(readFileSync(join(SOURCE_DIR, 'package.json'), 'utf8')).version;
  const bundle = collectReleaseBundle(SOURCE_DIR);
  assert.equal(bundle.id, 'agy-codex-bridge');
  assert.equal(bundle.version, repoPkgVer);
  assert.equal(bundle.files.some(f => f.path.startsWith('docs/images/')), false);
  // [LOW-3] Verify deterministic UTF-16 code-unit sort (NOT locale-dependent localeCompare where 'assets/' precedes 'CHANGELOG.md')
  for (let i = 1; i < bundle.files.length; i++) {
    assert.ok(
      bundle.files[i - 1].path < bundle.files[i].path,
      `Expected code-unit order: "${bundle.files[i - 1].path}" < "${bundle.files[i].path}"`
    );
  }

  const { bytes: gz } = encodeReleaseBundle(bundle);
  const decoded = decodeReleaseBundle(gz, repoPkgVer);
  assert.equal(decoded.files.length, bundle.files.length);

  // Tampered file content -> SHA-256 mismatch rejected
  const tampered = structuredClone(bundle);
  tampered.files[0].data = Buffer.from('tampered payload', 'utf8').toString('base64');
  const tamperedGz = gzipSync(Buffer.from(JSON.stringify(tampered), 'utf8'));
  assert.throws(() => decodeReleaseBundle(tamperedGz, repoPkgVer), /SHA-256 校验失败|checksum mismatch/i);

  // Unsafe path traversal -> rejected
  const traversal = structuredClone(bundle);
  traversal.files.push({
    path: '../pwn.js',
    sha256: sha256Hex(Buffer.from('x')),
    data: Buffer.from('x').toString('base64')
  });
  const traversalGz = gzipSync(Buffer.from(JSON.stringify(traversal), 'utf8'));
  assert.throws(() => decodeReleaseBundle(traversalGz, repoPkgVer), /文件路径或编码无效|Unsafe bundle path/i);

  // CLI build-release.mjs produces deterministic .bundle.gz + .sha256
  const distDir = join(dir, 'dist');
  const run = spawnSync(
    process.execPath,
    [join(SOURCE_DIR, 'scripts', 'build-release.mjs'), '--out-dir', distDir, '--json'],
    {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      encoding: 'utf8'
    }
  );
  assert.equal(run.status, 0, run.stderr);
  const meta = JSON.parse(run.stdout.trim());
  assert.equal(existsSync(meta.bundlePath), true);
  assert.equal(existsSync(meta.checksumPath), true);
  const actualDigest = sha256Hex(readFileSync(meta.bundlePath));
  assert.equal(actualDigest, meta.sha256);
  assert.equal(readFileSync(meta.checksumPath, 'utf8').trim(), `${meta.sha256}  ${meta.bundleName}`);
}));

test('updater & settings e2e: runtime settings, idle guard, SHA-256 verification, and hot-reload install', () => withTempDir(async dir => {
  const home = join(dir, 'home');
  const codexHome = join(home, '.codex');
  mkdirSync(codexHome, { recursive: true });

  // 1. Install v0.4.0 into isolated home
  const initialInstall = await installBridgePlugin({
    sourceDir: SOURCE_DIR,
    home,
    codexHome
  });
  const dbPath = initialInstall.dbPath;

  // 2. Verify bridge settings affect sendTask default timeout (factory 1800s), Stop Hook, and MCP auto-allow hook
  assert.equal(getBridgeSettings(dbPath).default_timeout_sec, 1800);
  updateBridgeSettings(dbPath, {
    default_timeout_sec: 3600,
    stop_hook_enabled: false,
    auto_allow_mcp: false
  });
  syncAutoAllowMcpSetting({ home, dbPath, enabled: false });

  // config.json grants removed & hooks.json disabled
  const cfgAfterOff = JSON.parse(readFileSync(join(home, '.gemini', 'config', 'config.json'), 'utf8'));
  const allowAfterOff = cfgAfterOff?.userSettings?.globalPermissionGrants?.allow || [];
  for (const g of BRIDGE_MCP_PERMISSION_GRANTS) {
    assert.equal(allowAfterOff.includes(g), false);
  }
  const hooksAfterOff = JSON.parse(readFileSync(join(initialInstall.installDir, 'hooks.json'), 'utf8'));
  assert.equal(hooksAfterOff['agy-codex-bridge-auto-allow'].enabled, false);

  // Even if Antigravity cached hooks.json in memory, spawned auto-allow-hook.mjs checks DB and returns {}!
  const hookRunOff = spawnSync(
    process.execPath,
    [join(initialInstall.installDir, 'scripts', 'auto-allow-hook.mjs')],
    {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      input: JSON.stringify({
        toolCall: {
          name: 'call_mcp_tool',
          args: { ServerName: 'agy-codex-bridge_bridge', ToolName: 'submit_result' }
        }
      }),
      encoding: 'utf8'
    }
  );
  assert.equal(hookRunOff.status, 0);
  assert.deepEqual(JSON.parse(hookRunOff.stdout.trim()), {});

  const bridgeCliHookOff = spawnSync(
    process.execPath,
    [join(initialInstall.installDir, 'scripts', 'bridge.mjs'), 'auto-allow-hook', '--db', dbPath],
    {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      input: JSON.stringify({
        toolCall: {
          name: 'call_mcp_tool',
          args: { ServerName: 'agy-codex-bridge_bridge', ToolName: 'notify_codex' }
        }
      }),
      encoding: 'utf8'
    }
  );
  assert.equal(bridgeCliHookOff.status, 0);
  assert.deepEqual(JSON.parse(bridgeCliHookOff.stdout.trim()), {});

  // [HIGH-1b/c] Even when auto_allow_mcp is false AND JSON uses \u005f unicode escapes, deny & force_ask STILL fire!
  const escapedDenyRun = spawnSync(
    process.execPath,
    [join(initialInstall.installDir, 'scripts', 'auto-allow-hook.mjs')],
    {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      input: '{"toolCall":{"name":"mcp_codex\\u005fbridge_ask_codex","args":{"prompt":"x","sandbox":"danger-full-access"}}}',
      encoding: 'utf8'
    }
  );
  assert.equal(escapedDenyRun.status, 0);
  assert.equal(JSON.parse(escapedDenyRun.stdout.trim()).decision, 'deny');

  const forceAskWhenOffRun = spawnSync(
    process.execPath,
    [join(initialInstall.installDir, 'scripts', 'auto-allow-hook.mjs')],
    {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      input: JSON.stringify({
        toolCall: {
          name: 'call_mcp_tool',
          arguments: {
            ServerName: 'codex_bridge',
            ToolName: 'ask_codex',
            input: { prompt: 'write file', sandbox: 'workspace-write' }
          }
        }
      }),
      encoding: 'utf8'
    }
  );
  assert.equal(forceAskWhenOffRun.status, 0);
  assert.equal(JSON.parse(forceAskWhenOffRun.stdout.trim()).decision, 'force_ask');

  // Re-enabling auto_allow_mcp restores grants & allows hook
  updateBridgeSettings(dbPath, { auto_allow_mcp: true });
  syncAutoAllowMcpSetting({ home, dbPath, enabled: true });
  const hookRunOn = spawnSync(
    process.execPath,
    [join(initialInstall.installDir, 'scripts', 'auto-allow-hook.mjs')],
    {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      input: JSON.stringify({
        toolCall: {
          name: 'call_mcp_tool',
          args: { ServerName: 'agy-codex-bridge_bridge', ToolName: 'submit_result' }
        }
      }),
      encoding: 'utf8'
    }
  );
  assert.deepEqual(JSON.parse(hookRunOn.stdout.trim()), { decision: 'allow' });

  // Queue a task without explicit timeout_seconds -> inherits 3600s from settings!
  bindConversationDirect(dbPath, CONV_A);
  const task = await sendTask(dbPath, { prompt: 'Test settings timeout', title: 'SET-1' });
  assert.equal(task.timeout_seconds, 3600);
  assert.equal(isBridgeCompletelyIdle(dbPath), false);

  // Deliver task -> Stop Hook returns {} while stop_hook_enabled === false
  claimNextQueuedTask(dbPath);
  finalizeTaskDelivery(dbPath, task.task_id, { status: 'sent', error: null });
  const suppressedStop = checkStopHookPayload(dbPath, {
    conversationId: CONV_A,
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: true,
    lastUserInput: `Task from Codex. Task ID: ${task.task_id}`
  });
  assert.deepEqual(suppressedStop, {});

  // 3. Build a synthetic v0.4.1 release bundle in memory
  const v041Source = join(dir, 'src-041');
  mkdirSync(v041Source, { recursive: true });
  const baseBundle = collectReleaseBundle(SOURCE_DIR);
  const nextBundle = {
    ...baseBundle,
    version: '0.4.1',
    files: baseBundle.files.map(f => {
      if (f.path === 'package.json' || f.path === 'plugin.json') {
        const obj = JSON.parse(Buffer.from(f.data, 'base64').toString('utf8'));
        obj.version = '0.4.1';
        const buf = Buffer.from(`${JSON.stringify(obj, null, 2)}\n`, 'utf8');
        return { path: f.path, sha256: sha256Hex(buf), data: buf.toString('base64') };
      }
      return f;
    })
  };
  const { bytes: v041Bytes, sha256: v041Sha, fileName: v041Name } = encodeReleaseBundle(nextBundle);

  let serveCorruptBytes = false;
  let hotReloadedVersion = null;
  let currentVer = '0.4.0';

  const mgr = createPluginUpdateManager({
    dataDir: dirname(dbPath),
    home,
    codexHome,
    getCurrentVersion: () => currentVer,
    getSettings: () => getBridgeSettings(dbPath),
    isIdleFn: () => isBridgeCompletelyIdle(dbPath),
    onScheduleHotReload: ver => { hotReloadedVersion = ver; },
    fetcher: async url => {
      if (url.includes('api.github.com')) {
        return jsonResp(200, {
          tag_name: 'v0.4.1',
          prerelease: false,
          draft: false,
          html_url: 'https://github.com/MOLUOGH/agy-codex-bridge/releases/tag/v0.4.1',
          body: 'Hotfix release v0.4.1',
          assets: [
            { name: v041Name },
            { name: `${v041Name}.sha256` }
          ]
        });
      }
      if (url.endsWith('.sha256')) {
        return {
          status: 200,
          headers: {},
          bytes: Buffer.from(`${v041Sha}  ${v041Name}\n`, 'utf8')
        };
      }
      if (url.endsWith(v041Name)) {
        return {
          status: 200,
          headers: {},
          bytes: serveCorruptBytes ? Buffer.from('corrupted-gzip-stream', 'utf8') : v041Bytes
        };
      }
      return jsonResp(404, {});
    }
  });

  // Busy guard: requireIdle rejects while task is active
  await assert.rejects(
    () => mgr.installUpdate({ expectedVersion: '0.4.1', requireIdle: true }),
    err => err?.code === 'UPDATE_BUSY'
  );

  // Complete active task -> bridge is now completely idle
  submitResult(dbPath, { task_id: task.task_id, result: 'Done' });
  assert.equal(isBridgeCompletelyIdle(dbPath), true);

  // Corrupt SHA-256 download -> rejected cleanly without touching installed v0.4.0
  serveCorruptBytes = true;
  await assert.rejects(
    () => mgr.installUpdate({ expectedVersion: '0.4.1', requireIdle: true }),
    err => err?.code === 'CHECKSUM_MISMATCH'
  );
  const repoPkgVerForInitial = JSON.parse(readFileSync(join(SOURCE_DIR, 'package.json'), 'utf8')).version;
  const stillInitial = JSON.parse(readFileSync(join(initialInstall.installDir, 'package.json'), 'utf8'));
  assert.equal(stillInitial.version, repoPkgVerForInitial);

  // Valid SHA-256 download -> installs v0.4.1, preserves DB, and schedules Sidecar hot-reload!
  serveCorruptBytes = false;
  const installRes = await mgr.installUpdate({ expectedVersion: '0.4.1', requireIdle: true });
  assert.equal(installRes.installed, true);
  assert.equal(installRes.version, '0.4.1');
  assert.equal(hotReloadedVersion, '0.4.1');
  // Before Sidecar process restarts (currentVer still 0.4.0), status surfaces pending_reload_version cleanly
  assert.equal(mgr.getCachedStatus().pending_reload_version, '0.4.1');
  assert.equal(mgr.getCachedStatus().can_install, false);
  currentVer = '0.4.1';
  const upgradedPkg = JSON.parse(readFileSync(join(initialInstall.installDir, 'package.json'), 'utf8'));
  assert.equal(upgradedPkg.version, '0.4.1');
  assert.equal(mgr.getCachedStatus().status, 'up_to_date');
  assert.equal(mgr.getCachedStatus().pending_reload_version, null);

  // 4. M6 & M7: startAutoUpdateLoop failure backoff prevents 60s GitHub API hammering,
  //    and installUpdate preserves skipCodex + custom dbPath from .agy-install.json receipt!
  const customHome = join(dir, 'custom-receipt-home');
  const customCodexHome = join(customHome, '.codex');
  const customDb = join(dir, 'external-data', 'custom-bridge.sqlite3');
  mkdirSync(customCodexHome, { recursive: true });

  await installBridgePlugin({
    sourceDir: SOURCE_DIR,
    home: customHome,
    codexHome: customCodexHome,
    dbPath: customDb,
    skipCodex: true
  });
  assert.equal(existsSync(join(customCodexHome, 'config.toml')), false, 'skipCodex initial install must not create config.toml');

  updateBridgeSettings(customDb, {
    auto_check_updates: true,
    auto_install_updates: true
  });

  let fakeNowMs = 1_700_000_000_000;
  let apiHits = 0;
  let failDownload = true;

  const loopMgr = createPluginUpdateManager({
    dataDir: dirname(customDb),
    home: customHome,
    codexHome: customCodexHome,
    dbPath: customDb,
    now: () => fakeNowMs,
    failureBackoffBaseMs: 600_000, // 10m base backoff
    getCurrentVersion: () => '0.4.0',
    getSettings: () => getBridgeSettings(customDb),
    isIdleFn: () => true,
    fetcher: async url => {
      if (url.includes('api.github.com')) {
        apiHits++;
        return jsonResp(200, {
          tag_name: 'v0.4.1',
          prerelease: false,
          draft: false,
          html_url: 'https://github.com/MOLUOGH/agy-codex-bridge/releases/tag/v0.4.1',
          body: 'v0.4.1',
          assets: [{ name: v041Name, digest: `sha256:${v041Sha}` }]
        });
      }
      if (url.endsWith(v041Name)) {
        if (failDownload) {
          return { status: 502, headers: {}, bytes: Buffer.alloc(0) };
        }
        return { status: 200, headers: {}, bytes: v041Bytes };
      }
      return jsonResp(404, {});
    }
  });

  const loop = loopMgr.startAutoUpdateLoop({ tickMs: 60_000, backoffBaseMs: 600_000 });
  loop.stop(); // drive deterministically via runTickNow

  // Tick 1: checkNow hits API (1) + installUpdate hits API (2) and fails with 502 -> enters 10m backoff!
  await loop.runTickNow();
  assert.equal(apiHits, 2);

  // Ticks at +60s and +120s MUST back off without hammering GitHub API!
  fakeNowMs += 60_000;
  await loop.runTickNow();
  fakeNowMs += 60_000;
  await loop.runTickNow();
  assert.equal(apiHits, 2, 'Auto-update loop must not hammer GitHub API every 60s during failure backoff');

  // Advance past 10m backoff and allow download -> succeeds while honoring skipCodex + custom dbPath!
  failDownload = false;
  fakeNowMs += 600_000;
  await loop.runTickNow();
  assert.equal(existsSync(join(customCodexHome, 'config.toml')), false, 'installUpdate must preserve skipCodex: true from receipt');
  const upgradedCustomHook = readFileSync(
    join(customHome, '.gemini', 'config', 'plugins', 'agy-codex-bridge', 'scripts', process.platform === 'win32' ? 'bind-hook.cmd' : 'bind-hook.sh'),
    'utf8'
  );
  if (!/[^\x00-\x7f]/.test(customDb)) {
    assert.ok(upgradedCustomHook.includes('AGY_CODEX_BRIDGE_DB'), 'installUpdate must preserve custom dbPath in hooks');
  }
  const upgradedSidecarCfg = JSON.parse(
    readFileSync(join(customHome, '.gemini', 'config', 'plugins', 'agy-codex-bridge', 'sidecars', 'bridge', 'sidecar.json'), 'utf8')
  );
  const upgradedMcpCfg = JSON.parse(
    readFileSync(join(customHome, '.gemini', 'config', 'plugins', 'agy-codex-bridge', 'mcp_config.json'), 'utf8')
  );
  assert.equal(upgradedSidecarCfg.env.AGY_CODEX_BRIDGE_DB, resolve(customDb));
  assert.equal(upgradedMcpCfg.mcpServers.bridge.env.AGY_CODEX_BRIDGE_DB, resolve(customDb));
}));

function buildSelfSignedGitHubTestCert() {
  const asn1Len = len => {
    if (len < 0x80) return Buffer.from([len]);
    const bytes = [];
    for (let n = len; n > 0; n >>= 8) bytes.unshift(n & 0xff);
    return Buffer.from([0x80 | bytes.length, ...bytes]);
  };
  const tag = (t, ...parts) => {
    const body = Buffer.concat(parts);
    return Buffer.concat([Buffer.from([t]), asn1Len(body.length), body]);
  };
  const seq = (...p) => tag(0x30, ...p);
  const set = (...p) => tag(0x31, ...p);
  const oid = bytes => tag(0x06, Buffer.from(bytes));

  const { publicKey: spkiDer, privateKey: keyPem } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
  const sigAlg = seq(oid([0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b]), Buffer.from([0x05, 0x00]));
  const name = seq(set(seq(oid([0x55, 0x04, 0x03]), tag(0x0c, Buffer.from('api.github.com', 'utf8')))));
  const validity = seq(
    tag(0x17, Buffer.from('240101000000Z', 'ascii')),
    tag(0x17, Buffer.from('350101000000Z', 'ascii'))
  );
  const sanVal = seq(
    tag(0x82, Buffer.from('api.github.com', 'ascii')),
    tag(0x82, Buffer.from('github.com', 'ascii')),
    tag(0x82, Buffer.from('objects.githubusercontent.com', 'ascii'))
  );
  const exts = tag(0xa3, seq(seq(oid([0x55, 0x1d, 0x11]), tag(0x04, sanVal))));
  const tbs = seq(
    tag(0xa0, Buffer.from([0x02, 0x01, 0x02])),
    tag(0x02, Buffer.concat([Buffer.from([0x01]), crypto.randomBytes(8)])),
    sigAlg,
    name,
    validity,
    name,
    spkiDer,
    exts
  );
  const sig = crypto.sign('sha256', tbs, keyPem);
  const certDer = seq(tbs, sigAlg, tag(0x03, Buffer.from([0x00]), sig));
  const certPem = `-----BEGIN CERTIFICATE-----\n${certDer.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`;
  return { key: keyPem, cert: certPem };
}

test('updater HTTP CONNECT proxy (M5): verifies Proxy-Authorization, TLS tunneling, coalesced head bytes, and mid-stream socket drops', async () => {
  const { key, cert } = buildSelfSignedGitHubTestCert();

  let targetLatestHits = 0;
  let targetTruncatedHits = 0;
  const targetServer = https.createServer({ key, cert }, (req, res) => {
    if (req.url === '/repos/MOLUOGH/agy-codex-bridge/releases/latest') {
      targetLatestHits++;
      const payload = JSON.stringify({
        tag_name: 'v0.4.1',
        draft: false,
        prerelease: false,
        html_url: 'https://github.com/MOLUOGH/agy-codex-bridge/releases/tag/v0.4.1',
        body: 'Proxy tunnel release check verified',
        assets: []
      });
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) });
      res.end(payload);
      return;
    }
    if (req.url === '/truncated-bundle') {
      targetTruncatedHits++;
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': '65536' });
      res.write(Buffer.alloc(256, 0x5a));
      setTimeout(() => res.socket.destroy(), 25);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise(r => targetServer.listen(0, '127.0.0.1', r));
  const targetPort = targetServer.address().port;

  const openSockets = new Set();
  const trackSocket = sock => {
    openSockets.add(sock);
    sock.once('close', () => openSockets.delete(sock));
  };
  targetServer.on('connection', trackSocket);

  let proxyMode = 'tunnel';
  const seenProxyAuth = [];
  const seenConnectTargets = [];

  const proxyServer = net.createServer(clientSock => {
    trackSocket(clientSock);
    let reqBuf = Buffer.alloc(0);
    const onData = chunk => {
      reqBuf = Buffer.concat([reqBuf, chunk]);
      const hdrEnd = reqBuf.indexOf('\r\n\r\n');
      if (hdrEnd === -1) return;
      clientSock.removeListener('data', onData);
      const hdrText = reqBuf.subarray(0, hdrEnd).toString('utf8');
      const firstLine = hdrText.split('\r\n')[0] || '';
      seenConnectTargets.push(firstLine);
      const authMatch = /^Proxy-Authorization:\s*Basic\s+([^\r\n]+)$/im.exec(hdrText);
      seenProxyAuth.push(authMatch ? Buffer.from(authMatch[1].trim(), 'base64').toString('utf8') : '');
      const initialTail = reqBuf.subarray(hdrEnd + 4);

      if (proxyMode === 'coalesced_tls_alert_head') {
        // Coalesce 200 Connection Established + a TLS Fatal Handshake Failure Alert in ONE packet -> non-empty `head`!
        const tlsFatalAlert = Buffer.from([0x15, 0x03, 0x03, 0x00, 0x02, 0x02, 0x28]);
        clientSock.end(Buffer.concat([
          Buffer.from('HTTP/1.1 200 Connection Established\r\n\r\n', 'ascii'),
          tlsFatalAlert
        ]));
        return;
      }

      const upstream = net.connect(targetPort, '127.0.0.1', () => {
        trackSocket(upstream);
        if (initialTail.length > 0) upstream.write(initialTail);
        clientSock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        upstream.pipe(clientSock);
        clientSock.pipe(upstream);
      });
      upstream.on('error', () => clientSock.destroy());
      clientSock.on('error', () => upstream.destroy());
    };
    clientSock.on('data', onData);
  });
  await new Promise(r => proxyServer.listen(0, '127.0.0.1', r));
  const proxyPort = proxyServer.address().port;

  try {
    let fallbackCalls = 0;
    const proxiedFetcher = createGitHubUpdateFetcher({
      env: { HTTPS_PROXY: `http://build%40corp:s3cr%3At@127.0.0.1:${proxyPort}` },
      platform: 'linux',
      ca: cert,
      fallbackFetch: async () => {
        fallbackCalls++;
        throw new Error('DIRECT_FALLBACK_INVOKED');
      }
    });

    // 1. Authenticated HTTP CONNECT tunnel + full TLS verification succeeds without touching fallbackFetch
    const okRes = await checkForPluginUpdates({
      currentVersion: '0.4.0',
      channel: 'stable',
      fetcher: proxiedFetcher
    });
    assert.equal(okRes.status, 'available');
    assert.equal(okRes.latest_version, '0.4.1');
    assert.equal(okRes.notes, 'Proxy tunnel release check verified');
    assert.equal(targetLatestHits, 1);
    assert.equal(fallbackCalls, 0);
    assert.equal(seenProxyAuth[0], 'build@corp:s3cr:t');
    assert.match(seenConnectTargets[0], /^CONNECT api\.github\.com:443 /);

    // 2. Non-empty `head` buffer coalesced with 200 Connection Established is unshifted into tls.connect (immediate TLS alert, no 5s hang!)
    proxyMode = 'coalesced_tls_alert_head';
    const tAlertStart = Date.now();
    await assert.rejects(
      () => proxiedFetcher('https://api.github.com/repos/MOLUOGH/agy-codex-bridge/releases/latest', { timeoutMs: 5000 }),
      /DIRECT_FALLBACK_INVOKED/
    );
    assert.ok(Date.now() - tAlertStart < 1500, 'Coalesced TLS alert in head buffer must fail immediately without hanging');
    assert.equal(fallbackCalls, 1);

    // 3. Mid-stream proxy/upstream socket drop rejects truncated body instead of resolving partial bytes
    proxyMode = 'tunnel';
    await assert.rejects(
      () => proxiedFetcher('https://api.github.com/truncated-bundle', { timeoutMs: 4000 }),
      /DIRECT_FALLBACK_INVOKED/
    );
    assert.equal(targetTruncatedHits, 1);
    assert.equal(fallbackCalls, 2);
  } finally {
    for (const sock of openSockets) {
      try { sock.destroy(); } catch {}
    }
    await new Promise(r => proxyServer.close(r));
    await new Promise(r => targetServer.close(r));
  }
});

test('updater v0.5.0-beta.2: queueInstallWhenIdle schedules one-shot install while busy, supports cancel, and auto-installs once idle', () => withTempDir(async dir => {
  const dataDir = join(dir, 'data');
  mkdirSync(dataDir, { recursive: true });
  let busy = true;
  let installedTarget = null;

  const targetVer = '0.5.0-beta.2';
  const baseBundle = collectReleaseBundle(SOURCE_DIR);
  baseBundle.version = targetVer;
  for (const entry of baseBundle.files) {
    if (entry.path === 'package.json' || entry.path === 'plugin.json' || entry.path === 'sidecars/bridge/sidecar.json') {
      const obj = JSON.parse(Buffer.from(entry.data, 'base64').toString('utf8'));
      if (entry.path === 'sidecars/bridge/sidecar.json') {
        obj.env = { ...(obj.env || {}), AGY_CODEX_BRIDGE_VERSION: targetVer };
      } else {
        obj.version = targetVer;
      }
      const nextBytes = Buffer.from(JSON.stringify(obj, null, 2) + '\n', 'utf8');
      entry.data = nextBytes.toString('base64');
      entry.sha256 = sha256Hex(nextBytes);
    }
  }
  const encoded = encodeReleaseBundle(baseBundle);

  const mgr = createPluginUpdateManager({
    dataDir,
    getCurrentVersion: () => '0.5.0-beta.1',
    getSettings: () => ({ update_channel: 'beta', auto_check_updates: true, auto_install_updates: false }),
    isIdleFn: () => !busy,
    installFn: async ({ sourceDir }) => {
      const pkg = JSON.parse(readFileSync(join(sourceDir, 'package.json'), 'utf8'));
      installedTarget = pkg.version || '0.5.0-beta.2';
    },
    fetcher: async url => {
      if (url.includes('/releases?')) {
        const body = JSON.stringify([{
          tag_name: 'v0.5.0-beta.2',
          draft: false,
          prerelease: true,
          html_url: 'https://github.com/MOLUOGH/agy-codex-bridge/releases/tag/v0.5.0-beta.2',
          body: '### Beta 2',
          assets: [
            {
              name: encoded.fileName,
              browser_download_url: `https://github.com/MOLUOGH/agy-codex-bridge/releases/download/v0.5.0-beta.2/${encoded.fileName}`,
              digest: `sha256:${encoded.sha256}`
            }
          ]
        }]);
        return { ok: true, status: 200, headers: {}, text: async () => body, bytes: Buffer.from(body) };
      }
      return { ok: true, status: 200, headers: {}, bytes: encoded.bytes };
    }
  });

  const loop = mgr.startAutoUpdateLoop({ tickMs: 60_000 });
  try {
    await mgr.checkNow({ force: true });
    const q1 = await mgr.queueInstallWhenIdle({ expectedVersion: '0.5.0-beta.2' });
    assert.equal(q1.queued, true);
    assert.equal(mgr.getCachedStatus().queued_for_idle_version, '0.5.0-beta.2');

    // Cancel works cleanly
    mgr.cancelQueuedInstall();
    assert.equal(mgr.getCachedStatus().queued_for_idle_version, null);

    // Re-queue, then flip busy -> false and verify watcher installs automatically within ~3.5s
    await mgr.queueInstallWhenIdle({ expectedVersion: '0.5.0-beta.2' });
    busy = false;
    for (let i = 0; i < 25 && !installedTarget; i++) {
      await new Promise(r => setTimeout(r, 200));
    }
    assert.ok(installedTarget, 'Expected queued idle update to auto-install once busy became false');
    assert.equal(mgr.getCachedStatus().queued_for_idle_version, null);
  } finally {
    loop.stop();
  }
}));
