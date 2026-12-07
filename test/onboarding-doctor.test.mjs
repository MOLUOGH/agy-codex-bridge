import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  formatDoctorReportText,
  parseCodexMcpSectionDetails,
  runAsyncProbe,
  runBridgeDoctor,
  runBridgeDoctorAsync,
  runConnectivityPing
} from '../lib/doctor.mjs';
import { installBridgePlugin, refreshAntigravityMcpServer, uninstallBridgePlugin } from '../lib/installer.mjs';
import {
  clearWindowsAntigravityDiscoveryCache,
  discoverWindowsAntigravityPaths,
  hasNonAscii,
  parseWindowsProcessPathsOutput,
  parseWindowsUninstallRegistryOutput,
  resolveExternalNodeRuntime
} from '../lib/paths.mjs';
import {
  bindConversationDirect,
  claimNextQueuedTask,
  finalizeTaskDelivery,
  getStatus,
  recordSidecarHeartbeat,
  sendTask
} from '../lib/store.mjs';
import {
  collectReleaseBundle,
  encodeReleaseBundle,
  encodeReleaseZip,
  extractChangelogSection,
  sha256Hex,
  unpackBundleToDirectory
} from '../lib/updater.mjs';
import { resolveAgentApiCommand } from '../lib/worker.mjs';

const SOURCE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SAMPLE_CONV = '1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed';
const { DatabaseSync } = process.getBuiltinModule?.('node:sqlite')
  || createRequire(import.meta.url)('node:sqlite');

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-bridge-onboard-test-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      clearWindowsAntigravityDiscoveryCache();
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
      } catch {}
    });
}

function writeTempWindowsUninstallRegistry(keyPath, values) {
  const esc = s => String(s).replaceAll("'", "''");
  const lines = [`New-Item -Path 'Registry::${esc(keyPath)}' -Force | Out-Null`];
  for (const [name, val] of Object.entries(values)) {
    lines.push(`Set-ItemProperty -LiteralPath 'Registry::${esc(keyPath)}' -Name '${esc(name)}' -Value '${esc(val)}'`);
  }
  const encoded = Buffer.from(lines.join('; '), 'utf16le').toString('base64');
  const res = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
    { encoding: 'utf8', windowsHide: true, timeout: 8000 }
  );
  assert.equal(res.status, 0, `Failed to write temp Uninstall registry key: ${res.stderr || res.stdout}`);
}

function createRunnableMockAntigravityDir(targetDir) {
  if (process.versions.electron) {
    mkdirSync(dirname(targetDir), { recursive: true });
    symlinkSync(dirname(process.execPath), targetDir, 'junction');
    return () => {
      try { rmdirSync(targetDir); } catch {}
    };
  }
  mkdirSync(targetDir, { recursive: true });
  const targetExe = join(targetDir, 'Antigravity.exe');
  try {
    linkSync(process.execPath, targetExe);
  } catch {
    copyFileSync(process.execPath, targetExe);
  }
  return () => {
    try { rmSync(targetDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
  };
}

test('Windows custom drive discovery: parses NSIS/InnoSetup Registry Uninstall + running process paths in paths.mjs, worker.mjs, and install.ps1', () => withTempDir(async dir => {
  // 1. Parse NSIS Electron-Builder Registry output (empty InstallLocation, DisplayIcon with ,0, UninstallString with args)
  const nsisRegSample = [
    'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\121a0be4-63bd-531e-acf8-fc3924c7e984',
    '    DisplayName    REG_SZ    Antigravity 2.38.0',
    '    UninstallString    REG_SZ    "D:\\CustomApps\\Antigravity\\Uninstall Antigravity.exe" /currentuser',
    '    DisplayIcon    REG_SZ    D:\\CustomApps\\Antigravity\\Antigravity.exe,0',
    '',
    'HKEY_LOCAL_MACHINE\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Git_is1',
    '    DisplayName    REG_SZ    Git',
    '    InstallLocation    REG_SZ    C:\\Program Files\\Git\\',
    '',
    'HKEY_LOCAL_MACHINE\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\AgyCustom',
    '    DisplayName    REG_SZ    Antigravity IDE',
    '    InstallLocation    REG_SZ    "E:\\Program Files\\Antigravity IDE\\"',
    ''
  ].join('\r\n');

  const parsedReg = parseWindowsUninstallRegistryOutput(nsisRegSample);
  assert.deepEqual(parsedReg.installDirs, [
    'D:\\CustomApps\\Antigravity',
    'E:\\Program Files\\Antigravity IDE'
  ]);
  assert.deepEqual(parsedReg.antigravityExes, [
    'D:\\CustomApps\\Antigravity\\Antigravity.exe',
    'E:\\Program Files\\Antigravity IDE\\Antigravity.exe'
  ]);

  // 2. Parse running Antigravity.exe and language_server_windows_x64.exe process paths
  const procSample = [
    'D:\\Portable\\Antigravity\\Antigravity.exe',
    'F:\\CustomIDE\\antigravity\\resources\\bin\\language_server_windows_x64.exe'
  ].join('\r\n');
  const parsedProc = parseWindowsProcessPathsOutput(procSample);
  assert.deepEqual(parsedProc.installDirs, [
    'D:\\Portable\\Antigravity',
    'F:\\CustomIDE\\antigravity'
  ]);
  assert.deepEqual(parsedProc.languageServerExes, [
    'F:\\CustomIDE\\antigravity\\resources\\bin\\language_server_windows_x64.exe'
  ]);

  // 3. Verify resolveExternalNodeRuntime & resolveAgentApiCommand fall back to Registry / process when default %LOCALAPPDATA% is empty
  const fakeHome = join(dir, 'user-home');
  const emptyLocalAppData = join(fakeHome, 'AppData', 'Local');
  const emptyAppData = join(fakeHome, 'AppData', 'Roaming');
  const customRoot = join(dir, 'CustomDDrive', 'Antigravity');
  const customAgyExe = join(customRoot, 'Antigravity.exe');
  const customLsExe = join(customRoot, 'resources', 'bin', 'language_server_windows_x64.exe');
  mkdirSync(dirname(customLsExe), { recursive: true });
  writeFileSync(customAgyExe, 'mock-electron-bin', 'utf8');
  writeFileSync(customLsExe, 'mock-ls-bin', 'utf8');

  const mockSpawnSync = (cmd, args) => {
    if (cmd === 'where.exe') {
      return { status: 1, stdout: '', stderr: '' };
    }
    if (cmd === 'powershell.exe') {
      return { status: 0, stdout: `${customLsExe}\r\n`, stderr: '' };
    }
    if (cmd === 'reg.exe' && args?.[1]?.startsWith('HKCU\\')) {
      return {
        status: 0,
        stdout: [
          'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\AgyTest',
          '    DisplayName    REG_SZ    Antigravity 2.38.0',
          `    DisplayIcon    REG_SZ    ${customAgyExe},0`
        ].join('\r\n'),
        stderr: ''
      };
    }
    return { status: 0, stdout: '', stderr: '' };
  };

  const discovered = discoverWindowsAntigravityPaths({
    home: fakeHome,
    env: { LOCALAPPDATA: emptyLocalAppData, APPDATA: emptyAppData },
    execPath: '/usr/bin/python3',
    spawnSyncFn: mockSpawnSync,
    includeSlowProbes: true
  });
  assert.ok(discovered.antigravityExes.includes(customAgyExe));
  assert.ok(discovered.languageServerExes.includes(customLsExe));

  const extRuntime = resolveExternalNodeRuntime({
    platform: 'win32',
    home: fakeHome,
    env: { LOCALAPPDATA: emptyLocalAppData, APPDATA: emptyAppData },
    execPath: '',
    versions: {},
    spawnSyncFn: mockSpawnSync,
    probeFn: (cand, extraEnv) => {
      if (cand === customAgyExe && extraEnv?.ELECTRON_RUN_AS_NODE === '1') {
        return { version: '24.22.0', isElectron: true, execPath: customAgyExe };
      }
      return null;
    }
  });
  assert.equal(extRuntime.command, customAgyExe);
  assert.equal(extRuntime.isElectron, true);
  assert.equal(extRuntime.env.ELECTRON_RUN_AS_NODE, '1');

  const resolvedApi = resolveAgentApiCommand({
    platform: 'win32',
    home: fakeHome,
    env: { LOCALAPPDATA: emptyLocalAppData, APPDATA: emptyAppData },
    execPath: '',
    spawnSyncFn: mockSpawnSync
  });
  assert.equal(resolvedApi.file, customLsExe);
  assert.deepEqual(resolvedApi.prefixArgs, ['agentapi']);

  // 4. On Windows: run real install.ps1 with empty LOCALAPPDATA, empty APPDATA, and NO node on PATH!
  // Seed a temporary HKCU Uninstall Registry entry with a runnable Antigravity.exe so this test
  // exercises real Registry fallback discovery even on clean CI runners without Antigravity installed.
  if (process.platform === 'win32') {
    const winHome = join(dir, 'ps1-custom-home');
    const winCodexHome = join(winHome, '.codex');
    mkdirSync(winCodexHome, { recursive: true });
    const mockRegAppDir = join(dir, 'custom-drive-registry', 'Antigravity');
    const cleanupMockApp = createRunnableMockAntigravityDir(mockRegAppDir);
    const tempFallbackKey = `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\AgyBridgePs1Fallback_${process.pid}_${Date.now()}`;
    try {
      writeTempWindowsUninstallRegistry(tempFallbackKey, {
        DisplayName: 'Antigravity Custom Drive Fallback Test',
        InstallLocation: mockRegAppDir
      });
      const sysRoot = process.env.SystemRoot || 'C:\\Windows';
      const strippedEnv = {
        ...process.env,
        ANTIGRAVITY_APP_DATA_DIR: '',
        ANTIGRAVITY_SIDECAR_APP_DATA_DIR: '',
        ANTIGRAVITY_EXECUTABLE_DATA_DIR: '',
        ANTIGRAVITY_AGENTAPI_EXE: '',
        LOCALAPPDATA: join(dir, 'empty-localappdata'),
        APPDATA: join(dir, 'empty-appdata'),
        PATH: `${sysRoot}\\System32;${sysRoot};${sysRoot}\\System32\\Wbem;${sysRoot}\\System32\\WindowsPowerShell\\v1.0`
      };
      const psRes = spawnSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          join(SOURCE_DIR, 'install.ps1'),
          '--home',
          winHome,
          '--codex-home',
          winCodexHome
        ],
        { encoding: 'utf8', windowsHide: true, timeout: 25000, env: strippedEnv }
      );
      assert.equal(psRes.status, 0, `install.ps1 fallback discovery failed: ${psRes.stderr || psRes.stdout}`);
      assert.match(psRes.stdout, /快速上手（3 步一对一连通）/);
      assert.match(psRes.stdout, /首次安装插件后，请在 Codex 中新建一条对话（或重开 Codex）以加载刚写入 config\.toml 的 codex_bridge 工具/);
    } finally {
      spawnSync('reg.exe', ['delete', tempFallbackKey, '/f'], { windowsHide: true, timeout: 4000 });
      cleanupMockApp();
    }
  }
}));

test('installer live RefreshMcpServers: sends CSRF header & serverName on loopback, ignores offline/timeout errors, and blocks SSRF', () => withTempDir(async dir => {
  const requests = [];
  const server = createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      requests.push({
        method: req.method,
        url: req.url,
        csrf: req.headers['x-codeium-csrf-token'],
        body: body ? JSON.parse(body) : null
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
  });

  await new Promise(resolvePromise => server.listen(0, '127.0.0.1', resolvePromise));
  const port = server.address().port;

  try {
    const home = join(dir, 'home');
    const codexHome = join(home, '.codex');
    mkdirSync(codexHome, { recursive: true });

    const installRes = await installBridgePlugin({
      sourceDir: SOURCE_DIR,
      home,
      codexHome,
      env: {
        ...process.env,
        ANTIGRAVITY_APP_DATA_DIR: '',
        ANTIGRAVITY_SIDECAR_APP_DATA_DIR: '',
        ANTIGRAVITY_EXECUTABLE_DATA_DIR: '',
        ANTIGRAVITY_LS_ADDRESS: `localhost:${port}`,
        ANTIGRAVITY_CSRF_TOKEN: 'unit-test-csrf-token-42'
      }
    });

    assert.equal(installRes.mcpRefresh.attempted, true);
    assert.equal(installRes.mcpRefresh.ok, true);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].method, 'POST');
    assert.equal(requests[0].url, '/exa.language_server_pb.LanguageServerService/RefreshMcpServers');
    assert.equal(requests[0].csrf, 'unit-test-csrf-token-42');
    assert.deepEqual(requests[0].body, { serverName: 'agy-codex-bridge_bridge' });

    // Non-loopback host MUST be rejected without sending token over network
    const ssrfBlocked = await refreshAntigravityMcpServer({
      env: {
        ANTIGRAVITY_LS_ADDRESS: 'evil.example.com:8080',
        ANTIGRAVITY_CSRF_TOKEN: 'secret-token'
      },
      timeoutMs: 200
    });
    assert.deepEqual(ssrfBlocked, { attempted: false, ok: false, status: null });

    // Unreachable loopback port MUST silently resolve ok: false without throwing
    const offlineRes = await refreshAntigravityMcpServer({
      env: {
        ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:9',
        ANTIGRAVITY_CSRF_TOKEN: 'secret-token'
      },
      timeoutMs: 300
    });
    assert.equal(offlineRes.attempted, true);
    assert.equal(offlineRes.ok, false);
  } finally {
    await new Promise(resolvePromise => server.close(resolvePromise));
  }
}));

test('doctor CLI & runBridgeDoctor: reports pass/warn/fail accurately without mutating SQLite data', () => withTempDir(async dir => {
  const home = join(dir, 'home');
  const codexHome = join(home, '.codex');
  mkdirSync(codexHome, { recursive: true });

  const installRes = await installBridgePlugin({
    sourceDir: SOURCE_DIR,
    home,
    codexHome
  });

  // Seed mock agentapi & codex binaries + Sidecar heartbeat + 1 bound session & 1 queued task
  const mockAgentApi = join(dir, process.platform === 'win32' ? 'mock-agentapi.exe' : 'mock-agentapi');
  const mockCodex = join(dir, process.platform === 'win32' ? 'mock-codex.exe' : 'mock-codex');
  writeFileSync(mockAgentApi, '#!/bin/sh\nexit 0\n', 'utf8');
  writeFileSync(mockCodex, '#!/bin/sh\nexit 0\n', 'utf8');
  if (process.platform !== 'win32') {
    chmodSync(mockAgentApi, 0o755);
    chmodSync(mockCodex, 0o755);
  }

  recordSidecarHeartbeat(installRes.dbPath);
  bindConversationDirect(installRes.dbPath, SAMPLE_CONV);
  await sendTask(installRes.dbPath, { prompt: 'Verify doctor non-destructive check', title: 'DOC-1' });

  // 1. All 6 checks PASS
  const passReport = runBridgeDoctor({
    home,
    codexHome,
    dbPath: installRes.dbPath,
    agentapi: mockAgentApi,
    codexCli: mockCodex,
    version: '0.4.0'
  });
  assert.equal(passReport.ok, true);
  assert.equal(passReport.overall, 'pass');
  assert.deepEqual(passReport.summary, { pass: 6, warn: 0, fail: 0, total: 6 });
  assert.match(formatDoctorReportText(passReport), /全部检查项正常/);

  // Verify DB state was NOT mutated by doctor's write-lock test
  const afterStatus = getStatus(installRes.dbPath);
  assert.equal(afterStatus.conversation_id, SAMPLE_CONV);
  assert.equal(afterStatus.queue_counts.queued, 1);

  // 2. CLI `bridge.mjs doctor --json` and human output exit 0 when healthy
  const cliEnv = {
    ...process.env,
    ANTIGRAVITY_APP_DATA_DIR: '',
    ANTIGRAVITY_SIDECAR_APP_DATA_DIR: '',
    ANTIGRAVITY_EXECUTABLE_DATA_DIR: '',
    ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
    NODE_NO_WARNINGS: '1'
  };
  const bridgeMjs = join(installRes.installDir, 'scripts', 'bridge.mjs');
  const cliPass = spawnSync(
    process.execPath,
    [
      bridgeMjs,
      'doctor',
      '--home',
      home,
      '--codex-home',
      codexHome,
      '--agentapi',
      mockAgentApi,
      '--codex-cli',
      mockCodex,
      '--json'
    ],
    { encoding: 'utf8', windowsHide: true, timeout: 15000, env: cliEnv }
  );
  assert.equal(cliPass.status, 0, cliPass.stderr);
  const cliPassJson = JSON.parse(cliPass.stdout.trim());
  assert.equal(cliPassJson.overall, 'pass');

  // 3. Warn state when codex CLI is disabled/absent and no heartbeat exists on fresh DB
  const freshDb = join(dir, 'fresh.sqlite3');
  const warnReport = runBridgeDoctor({
    home,
    codexHome,
    dbPath: freshDb,
    agentapi: mockAgentApi,
    codexCli: 'none',
    version: '0.4.0'
  });
  assert.equal(warnReport.ok, true);
  assert.equal(warnReport.overall, 'warn');
  assert.equal(warnReport.checks.find(c => c.id === 'sidecar_heartbeat')?.status, 'warn');
  assert.equal(warnReport.checks.find(c => c.id === 'codex_cli')?.status, 'warn');

  // 4. Fail state (exit code 1) when [mcp_servers.codex_bridge] is removed from config.toml
  writeFileSync(join(codexHome, 'config.toml'), '# stripped mcp_servers\nmodel = "gpt-5.4"\n', 'utf8');
  const cliFail = spawnSync(
    process.execPath,
    [
      bridgeMjs,
      'doctor',
      '--home',
      home,
      '--codex-home',
      codexHome,
      '--agentapi',
      mockAgentApi,
      '--codex-cli',
      mockCodex,
      '--json'
    ],
    { encoding: 'utf8', windowsHide: true, timeout: 15000, env: cliEnv }
  );
  assert.equal(cliFail.status, 1);
  const cliFailJson = JSON.parse(cliFail.stdout.trim());
  assert.equal(cliFailJson.ok, false);
  assert.equal(cliFailJson.overall, 'fail');
  assert.equal(cliFailJson.checks.find(c => c.id === 'codex_config')?.status, 'fail');
}));

test('release pipeline: deterministic .bundle.gz + .zip + SHA256SUMS.txt, real OS unzip, tag gate, and release.yml invariants', () => withTempDir(async dir => {
  const cliEnv = {
    ...process.env,
    ANTIGRAVITY_APP_DATA_DIR: '',
    ANTIGRAVITY_SIDECAR_APP_DATA_DIR: '',
    ANTIGRAVITY_EXECUTABLE_DATA_DIR: '',
    ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
    NODE_NO_WARNINGS: '1'
  };
  const buildScript = join(SOURCE_DIR, 'scripts', 'build-release.mjs');
  const pkgVer = JSON.parse(readFileSync(join(SOURCE_DIR, 'package.json'), 'utf8')).version;

  const dist1 = join(dir, 'dist-1');
  const dist2 = join(dir, 'dist-2');

  const r1 = spawnSync(
    process.execPath,
    [buildScript, '--out-dir', dist1, '--expect-tag', `v${pkgVer}`],
    { encoding: 'utf8', windowsHide: true, env: cliEnv }
  );
  assert.equal(r1.status, 0, r1.stderr);
  const m1 = JSON.parse(r1.stdout.trim());

  const r2 = spawnSync(
    process.execPath,
    [buildScript, '--out-dir', dist2, '--expect-tag', `v${pkgVer}`],
    { encoding: 'utf8', windowsHide: true, env: cliEnv }
  );
  assert.equal(r2.status, 0, r2.stderr);
  const m2 = JSON.parse(r2.stdout.trim());

  // 1. Byte-for-byte deterministic SHA-256 across separate builds
  assert.equal(m1.sha256, m2.sha256);
  assert.equal(m1.zipSha256, m2.zipSha256);
  assert.equal(existsSync(m1.bundlePath), true);
  assert.equal(existsSync(m1.checksumPath), true);
  assert.equal(existsSync(m1.zipPath), true);
  assert.equal(existsSync(m1.sha256SumsPath), true);
  assert.equal(sha256Hex(readFileSync(m1.zipPath)), m1.zipSha256);

  const sumsLines = readFileSync(m1.sha256SumsPath, 'utf8').trim().split('\n');
  assert.deepEqual(sumsLines, [
    `${m1.sha256}  ${m1.bundleName}`,
    `${m1.zipSha256}  ${m1.zipName}`
  ]);

  // 2. Real OS extraction test on generated .zip archive
  const unzipDest = join(dir, 'unzipped');
  mkdirSync(unzipDest, { recursive: true });
  if (process.platform === 'win32') {
    const ex = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory('${m1.zipPath.replaceAll("'", "''")}', '${unzipDest.replaceAll("'", "''")}')`
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 15000 }
    );
    assert.equal(ex.status, 0, `ZipFile ExtractToDirectory failed: ${ex.stderr || ex.stdout}`);
  } else {
    const py = spawnSync('python3', ['-m', 'zipfile', '-e', m1.zipPath, unzipDest], { encoding: 'utf8', timeout: 15000 });
    assert.equal(py.status, 0, `python3 zipfile extract failed: ${py.stderr}`);
  }
  const extractedPkg = JSON.parse(readFileSync(join(unzipDest, 'agy-codex-bridge', 'package.json'), 'utf8'));
  assert.equal(extractedPkg.name, 'agy-codex-bridge');
  assert.equal(extractedPkg.version, pkgVer);
  assert.equal(existsSync(join(unzipDest, 'agy-codex-bridge', 'scripts', 'bridge.mjs')), true);
  assert.equal(existsSync(join(unzipDest, 'agy-codex-bridge', 'install.ps1')), true);
  assert.equal(existsSync(join(unzipDest, 'agy-codex-bridge', 'install.sh')), true);
  assert.equal(existsSync(join(unzipDest, 'agy-codex-bridge', 'CHANGELOG.md')), true);

  // Verify bilingual CHANGELOG.md extraction for v0.5.0, v0.5.0-beta.1 & v0.4.0, and non-matching prefix boundary
  const changelogText = readFileSync(join(SOURCE_DIR, 'CHANGELOG.md'), 'utf8');
  const notes050 = extractChangelogSection(changelogText, 'v0.5.0');
  const notesBeta = extractChangelogSection(changelogText, 'v0.5.0-beta.1');
  const notes040 = extractChangelogSection(changelogText, '0.4.0');
  assert.match(notes050, /简体中文/);
  assert.match(notes050, /English/);
  assert.match(notes050, /ask_codex/);
  assert.match(notes050, /queue-idle/);
  assert.equal(notes050.includes('## [0.5.0-beta.2]'), false, 'Extracted v0.5.0 section must stop before next release header');
  assert.match(notesBeta, /简体中文/);
  assert.match(notesBeta, /English/);
  assert.match(notesBeta, /ask_codex/);
  assert.equal(notesBeta.includes('## [0.4.0]'), false, 'Extracted section must stop before next release header');
  assert.match(notes040, /notify_codex/);
  assert.equal(
    extractChangelogSection('## [0.6.0-beta.1]\n- Beta note\n', '0.6.0'),
    '',
    'Stable version must never false-match a prerelease header sharing the same numeric prefix'
  );
  assert.equal(extractChangelogSection(changelogText, 'v9.9.9'), '');

  // 3. Tag mismatch gate fails immediately
  const badTag = spawnSync(
    process.execPath,
    [buildScript, '--out-dir', join(dir, 'dist-bad'), '--expect-tag', 'v9.9.9'],
    { encoding: 'utf8', windowsHide: true, env: cliEnv }
  );
  assert.notEqual(badTag.status, 0);
  assert.match(badTag.stderr, /does not match package\.json/);

  const missingPrefix = spawnSync(
    process.execPath,
    [buildScript, '--out-dir', join(dir, 'dist-bad2'), '--expect-tag', pkgVer],
    { encoding: 'utf8', windowsHide: true, env: cliEnv }
  );
  assert.notEqual(missingPrefix.status, 0);
  assert.match(missingPrefix.stderr, /Invalid release tag/);

  const buildMetadataTag = spawnSync(
    process.execPath,
    [buildScript, '--out-dir', join(dir, 'dist-bad3'), '--expect-tag', `v${pkgVer}+build1`],
    { encoding: 'utf8', windowsHide: true, env: cliEnv }
  );
  assert.notEqual(buildMetadataTag.status, 0);
  assert.match(buildMetadataTag.stderr, /Invalid release tag/);

  // 4. Cross-platform CRLF vs LF source canonicalization produces byte-for-byte identical .bundle.gz and .zip
  const srcLf = join(dir, 'src-all-lf');
  const srcCrlf = join(dir, 'src-all-crlf');
  unpackBundleToDirectory(collectReleaseBundle(SOURCE_DIR), srcLf);
  unpackBundleToDirectory(collectReleaseBundle(SOURCE_DIR), srcCrlf);
  for (const rel of ['install.ps1', 'uninstall.ps1', 'scripts/bind-hook.cmd', 'install.sh', 'LICENSE', 'package.json', 'lib/paths.mjs']) {
    const lfText = readFileSync(join(srcLf, rel), 'utf8').replace(/\r\n/g, '\n');
    writeFileSync(join(srcLf, rel), lfText, 'utf8');
    writeFileSync(join(srcCrlf, rel), lfText.replace(/\n/g, '\r\n'), 'utf8');
  }
  const encLf = encodeReleaseBundle(srcLf);
  const encCrlf = encodeReleaseBundle(srcCrlf);
  assert.equal(encLf.sha256, encCrlf.sha256);
  assert.equal(encodeReleaseZip(srcLf).sha256, encodeReleaseZip(srcCrlf).sha256);
  const ps1InBundle = Buffer.from(encLf.bundle.files.find(f => f.path === 'install.ps1').data, 'base64').toString('utf8');
  const shInBundle = Buffer.from(encCrlf.bundle.files.find(f => f.path === 'install.sh').data, 'base64').toString('utf8');
  const licenseInBundle = Buffer.from(encCrlf.bundle.files.find(f => f.path === 'LICENSE').data, 'base64').toString('utf8');
  assert.equal(ps1InBundle.includes('\r\n'), true);
  assert.equal(shInBundle.includes('\r\n'), false);
  assert.equal(licenseInBundle.includes('\r\n'), false);
  // Pure-ASCII .ps1 guarantee prevents Windows PowerShell 5.1 CP936/CP932 quote-swallowing crashes without BOM
  assert.equal(hasNonAscii(ps1InBundle), false);
  assert.equal(hasNonAscii(readFileSync(join(SOURCE_DIR, 'install.ps1'), 'utf8')), false);
  assert.equal(hasNonAscii(readFileSync(join(SOURCE_DIR, 'uninstall.ps1'), 'utf8')), false);

  // 5. Verify .github/workflows/release.yml structure & anti-tamper invariants (including H5 + L3)
  const workflowYml = readFileSync(join(SOURCE_DIR, '.github', 'workflows', 'release.yml'), 'utf8');
  assert.match(workflowYml, /tags:\s*\n\s*-\s*'v\*'/);
  assert.match(workflowYml, /workflow_dispatch:/);
  assert.match(workflowYml, /os:\s*\[ubuntu-latest,\s*macos-latest,\s*windows-latest\]/);
  assert.match(workflowYml, /needs:\s*test/);
  assert.match(workflowYml, /ref:\s*\$\{\{\s*needs\.test\.outputs\.target_sha\s*\}\}/);
  assert.match(workflowYml, /contents:\s*write/);
  assert.match(workflowYml, /id-token:\s*write/);
  assert.match(workflowYml, /attestations:\s*write/);
  assert.match(workflowYml, /actions\/attest-build-provenance@v2/);
  assert.match(workflowYml, /gh api --paginate --slurp "repos\/\$\{GITHUB_REPOSITORY\}\/releases\?per_page=100"/);
  assert.match(workflowYml, /fs\.readFileSync\(0,\s*"utf8"\)/);
  assert.equal(workflowYml.includes('EXISTING_RELEASES_JSON='), false, 'Must pipe releases JSON via stdin, not env var');
  const idxSemverCheck = workflowYml.indexOf('if [[ ! "$RELEASE_TAG" =~ ^v(0|[1-9][0-9]*)');
  const idxLsRemote = workflowYml.indexOf('git ls-remote --exit-code --tags origin');
  assert.ok(idxSemverCheck > 0 && idxSemverCheck < idxLsRemote, 'Semver validation must precede git ls-remote');
  const idxCheckExisting = workflowYml.indexOf('id: check_existing');
  const idxAttest = workflowYml.indexOf('uses: actions/attest-build-provenance@v2');
  assert.ok(idxCheckExisting > 0 && idxCheckExisting < idxAttest, 'Existing release check must precede attestation');
  assert.match(workflowYml, /if \[\[ "\$RELEASE_TAG" == \*-\* \]\]; then/);
  assert.match(workflowYml, /RELEASE_VER="\$\{RELEASE_TAG#v\}"/);
  assert.match(workflowYml, /extractChangelogSection/);
  assert.match(workflowYml, /releases\/generate-notes/);
  assert.match(workflowYml, /CREATE_FLAGS\+=\(--notes-file "\$NOTES_FILE"\)/);
  assert.match(workflowYml, /else\s*\n\s*CREATE_FLAGS\+=\(--generate-notes\)/);
  assert.match(workflowYml, /CREATE_FLAGS\+=\(--prerelease\)/);
  assert.match(workflowYml, /CREATE_FLAGS\+=\(--draft\)/);
  assert.match(workflowYml, /refusing to overwrite published release assets or revert to draft/);
  assert.equal(workflowYml.includes('--draft="$IS_DRAFT"'), false);

  // 6. L3: build-release.mjs fails when sidecars/bridge/sidecar.json AGY_CODEX_BRIDGE_VERSION mismatches package.json
  const mismatchedSrc = join(dir, 'src-sidecar-ver-mismatch');
  unpackBundleToDirectory(collectReleaseBundle(SOURCE_DIR), mismatchedSrc);
  const badSidecarPath = join(mismatchedSrc, 'sidecars', 'bridge', 'sidecar.json');
  const badSidecarObj = JSON.parse(readFileSync(badSidecarPath, 'utf8'));
  badSidecarObj.env.AGY_CODEX_BRIDGE_VERSION = '9.9.9';
  writeFileSync(badSidecarPath, JSON.stringify(badSidecarObj, null, 2), 'utf8');
  const badSidecarBuild = spawnSync(
    process.execPath,
    [buildScript, '--source-dir', mismatchedSrc, '--out-dir', join(dir, 'dist-bad-sidecar')],
    { encoding: 'utf8', windowsHide: true, env: cliEnv }
  );
  assert.notEqual(badSidecarBuild.status, 0);
  assert.match(badSidecarBuild.stderr, /AGY_CODEX_BRIDGE_VERSION/);

  // 7. H5: Execute the exact inline Node release-check script from release.yml against real built dist/ artifacts
  const inlineScriptMatch = /gh api --paginate --slurp[^\n]*\n\s*\|[^\n]*node --input-type=module -e '([\s\S]*?)'\n/.exec(workflowYml);
  assert.ok(inlineScriptMatch, 'Expected stdin-piped Node check_existing script in release.yml');
  const inlineCheckScript = inlineScriptMatch[1];
  const workCwd = join(dir, 'workflow-sim');
  mkdirSync(join(workCwd, 'dist'), { recursive: true });
  for (const f of [m1.bundlePath, m1.checksumPath, m1.zipPath, m1.sha256SumsPath]) {
    writeFileSync(join(workCwd, 'dist', f.split(/[\\/]/).pop()), readFileSync(f));
  }
  const ghOutPush = join(workCwd, 'gh-out-push.txt');
  writeFileSync(ghOutPush, '', 'utf8');
  const matchingPublishedPages = [[
    {
      id: 101,
      tag_name: `v${pkgVer}`,
      draft: false,
      html_url: `https://github.com/example/repo/releases/tag/v${pkgVer}`,
      assets: [
        { name: m1.bundleName, state: 'uploaded', digest: `sha256:${m1.sha256}` },
        { name: `${m1.bundleName}.sha256`, state: 'uploaded' },
        { name: m1.zipName, state: 'uploaded', digest: `sha256:${m1.zipSha256}` },
        { name: 'SHA256SUMS.txt', state: 'uploaded' }
      ]
    }
  ]];

  // Tag push after publishing a Draft release -> exits 0 cleanly and sets skip_existing_published=true!
  const pushAfterDraft = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', inlineCheckScript],
    {
      cwd: workCwd,
      input: JSON.stringify(matchingPublishedPages),
      encoding: 'utf8',
      windowsHide: true,
      env: {
        ...cliEnv,
        RELEASE_TAG: `v${pkgVer}`,
        EVENT_NAME: 'push',
        FULL_REF: `refs/tags/v${pkgVer}`,
        GITHUB_OUTPUT: ghOutPush
      }
    }
  );
  assert.equal(pushAfterDraft.status, 0, pushAfterDraft.stderr);
  assert.match(readFileSync(ghOutPush, 'utf8'), /skip_existing_published=true/);

  // Manual workflow_dispatch against an already-published release -> still exits 1!
  const manualOverwrite = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', inlineCheckScript],
    {
      cwd: workCwd,
      input: JSON.stringify(matchingPublishedPages),
      encoding: 'utf8',
      windowsHide: true,
      env: {
        ...cliEnv,
        RELEASE_TAG: `v${pkgVer}`,
        EVENT_NAME: 'workflow_dispatch',
        FULL_REF: 'refs/heads/main',
        GITHUB_OUTPUT: join(workCwd, 'gh-out-manual.txt')
      }
    }
  );
  assert.equal(manualOverwrite.status, 1);
  assert.match(manualOverwrite.stderr, /refusing to overwrite published release assets/);

  // [LOW-3] Verify release.yml computes prior non-prerelease prev_stable_tag for stable releases and omits it for prereleases
  assert.match(workflowYml, /previous_tag_name="\$PREV_STABLE_TAG"/);
  assert.match(workflowYml, /--notes-start-tag "\$PREV_STABLE_TAG"/);

  const mixedReleasesPages = [[
    { id: 304, tag_name: 'v0.5.0-beta.2', draft: false, prerelease: true, assets: [] },
    { id: 303, tag_name: 'v0.5.0-beta.1', draft: false, prerelease: true, assets: [] },
    { id: 302, tag_name: 'v0.4.9', draft: true, prerelease: false, assets: [] },
    { id: 301, tag_name: 'v0.4.0', draft: false, prerelease: false, assets: [] },
    { id: 300, tag_name: 'v0.3.9', draft: false, prerelease: false, assets: [] }
  ]];
  const ghOutStable = join(workCwd, 'gh-out-stable.txt');
  writeFileSync(ghOutStable, '', 'utf8');
  const stablePrevCheck = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', inlineCheckScript],
    {
      cwd: workCwd,
      input: JSON.stringify(mixedReleasesPages),
      encoding: 'utf8',
      windowsHide: true,
      env: {
        ...cliEnv,
        RELEASE_TAG: 'v0.5.0',
        EVENT_NAME: 'push',
        FULL_REF: 'refs/tags/v0.5.0',
        GITHUB_OUTPUT: ghOutStable
      }
    }
  );
  assert.equal(stablePrevCheck.status, 0, stablePrevCheck.stderr);
  assert.match(readFileSync(ghOutStable, 'utf8'), /prev_stable_tag=v0\.4\.0\b/);

  const ghOutBeta = join(workCwd, 'gh-out-beta.txt');
  writeFileSync(ghOutBeta, '', 'utf8');
  const betaPrevCheck = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', inlineCheckScript],
    {
      cwd: workCwd,
      input: JSON.stringify(mixedReleasesPages),
      encoding: 'utf8',
      windowsHide: true,
      env: {
        ...cliEnv,
        RELEASE_TAG: 'v0.5.0-beta.3',
        EVENT_NAME: 'push',
        FULL_REF: 'refs/tags/v0.5.0-beta.3',
        GITHUB_OUTPUT: ghOutBeta
      }
    }
  );
  assert.equal(betaPrevCheck.status, 0, betaPrevCheck.stderr);
  assert.match(readFileSync(ghOutBeta, 'utf8'), /^prev_stable_tag=$/m);
}));

test('doctor TOML edge cases & Windows non-ASCII custom-drive discovery + hook wrapper + --doctor launcher', () => withTempDir(async dir => {
  // 1. parseCodexMcpSectionDetails handles brackets in paths, # comments inside args, subtables before main table, dotted keys, and inline tables
  const trickySection = [
    '# old config, command = "C:/bad/node.exe"',
    '[mcp_servers.codex_bridge.env]',
    'command = "wrong-env-var"',
    'args = ["wrong"]',
    '',
    '[mcp_servers.codex_bridge]',
    'command =',
    "  'D:\\Custom[1]\\Antigravity\\Antigravity.exe' # inline comment",
    'args = [',
    '  # "C:/commented/out/bridge.py",',
    '  "D:/Users/[Dev]/plugins/agy-codex-bridge/scripts/bridge.mjs", # path with ] inside!',
    '  "mcp",',
    '  "codex",',
    ']'
  ].join('\r\n');
  const parsedTricky = parseCodexMcpSectionDetails(trickySection);
  assert.equal(parsedTricky.command, 'D:\\Custom[1]\\Antigravity\\Antigravity.exe');
  assert.deepEqual(parsedTricky.args, [
    'D:/Users/[Dev]/plugins/agy-codex-bridge/scripts/bridge.mjs',
    'mcp',
    'codex'
  ]);

  const inlineDotted = [
    'mcp_servers.codex_bridge = {',
    '  command = "/usr/local/bin/node",',
    '  args = ["/opt/[agy]/bridge.mjs", "mcp", "codex"]',
    '}'
  ].join('\n');
  const parsedInline = parseCodexMcpSectionDetails(inlineDotted);
  assert.equal(parsedInline.command, '/usr/local/bin/node');
  assert.deepEqual(parsedInline.args, ['/opt/[agy]/bridge.mjs', 'mcp', 'codex']);

  // End-to-end runBridgeDoctor with bracketed path + inline comments in ~/.codex/config.toml
  const bracketHome = join(dir, 'home-[dev]');
  const bracketCodexHome = join(bracketHome, '.codex');
  mkdirSync(bracketCodexHome, { recursive: true });
  const inst = await installBridgePlugin({
    sourceDir: SOURCE_DIR,
    home: bracketHome,
    codexHome: bracketCodexHome
  });
  const escapedExec = JSON.stringify(inst.runtime.command);
  const escapedScript = JSON.stringify(join(inst.installDir, 'scripts', 'bridge.mjs'));
  writeFileSync(
    join(bracketCodexHome, 'config.toml'),
    [
      '[mcp_servers.codex_bridge.env]',
      'command = "decoy"',
      'ELECTRON_RUN_AS_NODE = "1"',
      '',
      '[mcp_servers.codex_bridge]',
      '# previous, command = "/nonexistent/node"',
      `command = ${escapedExec}`,
      'args = [',
      '  # "/nonexistent/old_bridge.py",',
      `  ${escapedScript}, # bracketed home path`,
      '  "mcp",',
      '  "codex",',
      ']'
    ].join('\n'),
    'utf8'
  );
  const docBracket = runBridgeDoctor({
    home: bracketHome,
    codexHome: bracketCodexHome,
    dbPath: inst.dbPath
  });
  assert.equal(docBracket.checks.find(c => c.id === 'codex_config')?.status, 'pass');

  // 2. REG_EXPAND_SZ %VAR% expansion in parseWindowsUninstallRegistryOutput
  const expandReg = [
    'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\AgyExpand',
    '    DisplayName    REG_SZ    Antigravity',
    '    InstallLocation    REG_EXPAND_SZ    %CUSTOM_AGY_DRIVE%\\软件测试\\Antigravity'
  ].join('\r\n');
  const parsedExpand = parseWindowsUninstallRegistryOutput(expandReg, { CUSTOM_AGY_DRIVE: 'D:' });
  assert.deepEqual(parsedExpand.installDirs, ['D:\\软件测试\\Antigravity']);
  assert.deepEqual(parsedExpand.antigravityExes, ['D:\\软件测试\\Antigravity\\Antigravity.exe']);

  // 3. Real Windows UTF-8 Registry multi-script Unicode path discovery + pure-ASCII %ANTIGRAVITY_AGENTAPI_EXE% hook fallback + install.ps1 --doctor
  // Mixing Simplified Chinese + Korean ensures characters outside EVERY legacy Windows OEM codepage (CP437/CP1252/CP936/CP949).
  if (process.platform === 'win32') {
    const cjkCustomDir = join(dir, '软件测试盘_한국어', 'Antigravity');
    const cjkLsBin = join(cjkCustomDir, 'resources', 'bin', 'language_server.exe');
    mkdirSync(dirname(cjkLsBin), { recursive: true });
    writeFileSync(cjkLsBin, 'stub', 'utf8');

    const mockDoctorAppDir = join(dir, 'doctor-fallback-app', 'Antigravity');
    const cleanupMockDoctorApp = createRunnableMockAntigravityDir(mockDoctorAppDir);
    const tempUninstallKey = `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\AgyBridgeTest_${process.pid}_${Date.now()}`;
    const tempDoctorFallbackKey = `HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\AgyBridgeDocRun_${process.pid}_${Date.now()}`;
    try {
      writeTempWindowsUninstallRegistry(tempUninstallKey, {
        DisplayName: 'Antigravity Test CJK',
        DisplayIcon: `${join(cjkCustomDir, 'Antigravity.exe')},0`
      });
      writeTempWindowsUninstallRegistry(tempDoctorFallbackKey, {
        DisplayName: 'Antigravity Doctor Fallback Test',
        InstallLocation: mockDoctorAppDir
      });
      clearWindowsAntigravityDiscoveryCache();
      const liveDiscovered = discoverWindowsAntigravityPaths({
        home: join(dir, 'empty-home'),
        env: {
          LOCALAPPDATA: join(dir, 'empty-local'),
          APPDATA: join(dir, 'empty-roaming')
        },
        execPath: '',
        includeSlowProbes: true
      });
      assert.ok(
        liveDiscovered.installDirs.some(d => d.toLowerCase() === cjkCustomDir.toLowerCase()),
        `Expected UTF-8 CJK Registry path ${cjkCustomDir} in ${JSON.stringify(liveDiscovered.installDirs)}`
      );

      // Verify install.ps1 --doctor --json works with stripped PATH (no standalone node)
      const sysRoot = process.env.SystemRoot || 'C:\\Windows';
      const docPs = spawnSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          join(SOURCE_DIR, 'install.ps1'),
          '--doctor',
          '--home',
          bracketHome,
          '--codex-home',
          bracketCodexHome,
          '--json'
        ],
        {
          encoding: 'utf8',
          windowsHide: true,
          timeout: 20000,
          env: {
            ...process.env,
            ANTIGRAVITY_APP_DATA_DIR: '',
            ANTIGRAVITY_SIDECAR_APP_DATA_DIR: '',
            ANTIGRAVITY_EXECUTABLE_DATA_DIR: '',
            ANTIGRAVITY_AGENTAPI_EXE: '',
            LOCALAPPDATA: join(dir, 'empty-local'),
            APPDATA: join(dir, 'empty-roaming'),
            PATH: `${sysRoot}\\System32;${sysRoot};${sysRoot}\\System32\\Wbem;${sysRoot}\\System32\\WindowsPowerShell\\v1.0`
          }
        }
      );
      assert.equal(docPs.status, 0, docPs.stderr || docPs.stdout);
      const docPsJson = JSON.parse(docPs.stdout.trim());
      assert.equal(docPsJson.checks.find(c => c.id === 'codex_config')?.status, 'pass');

      // Single-argument `install.ps1 --doctor` (PowerShell 1-element array unrolling regression guard)
      const cleanDocEnv = { ...process.env };
      delete cleanDocEnv.ANTIGRAVITY_APP_DATA_DIR;
      delete cleanDocEnv.ANTIGRAVITY_SIDECAR_APP_DATA_DIR;
      delete cleanDocEnv.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
      const singleArgDocPs = spawnSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          join(SOURCE_DIR, 'install.ps1'),
          '--doctor'
        ],
        {
          encoding: 'utf8',
          windowsHide: true,
          timeout: 20000,
          env: {
            ...cleanDocEnv,
            ANTIGRAVITY_AGENTAPI_EXE: '',
            LOCALAPPDATA: join(dir, 'empty-local'),
            APPDATA: join(dir, 'empty-roaming'),
            USERPROFILE: bracketHome,
            HOME: bracketHome,
            CODEX_HOME: bracketCodexHome,
            AGY_CODEX_BRIDGE_DB: inst.dbPath,
            PATH: `${sysRoot}\\System32;${sysRoot};${sysRoot}\\System32\\Wbem;${sysRoot}\\System32\\WindowsPowerShell\\v1.0`
          }
        }
      );
      assert.equal(singleArgDocPs.status, 0, singleArgDocPs.stderr || singleArgDocPs.stdout);
      assert.match(singleArgDocPs.stdout, /环境自检 \(Doctor\)/);
    } finally {
      spawnSync('reg.exe', ['delete', tempUninstallKey, '/f'], { windowsHide: true, timeout: 4000 });
      spawnSync('reg.exe', ['delete', tempDoctorFallbackKey, '/f'], { windowsHide: true, timeout: 4000 });
      cleanupMockDoctorApp();
      clearWindowsAntigravityDiscoveryCache();
    }
  } else {
    const docSh = spawnSync(
      'sh',
      [
        join(SOURCE_DIR, 'install.sh'),
        '--doctor',
        '--home',
        bracketHome,
        '--codex-home',
        bracketCodexHome,
        '--json'
      ],
      { encoding: 'utf8', timeout: 15000 }
    );
    assert.equal(docSh.status, 0, docSh.stderr || docSh.stdout);
    const docShJson = JSON.parse(docSh.stdout.trim());
    assert.equal(docShJson.checks.find(c => c.id === 'codex_config')?.status, 'pass');
  }
}));

test('doctor hardening (M10, H1, L2): strictly read-only on disk/SQLite, win32 extensionless script rejection, and realpathSync junction normalization', () => withTempDir(async dir => {
  const home = join(dir, 'ro-home');
  const codexHome = join(home, '.codex');
  mkdirSync(codexHome, { recursive: true });

  const installed = await installBridgePlugin({
    sourceDir: SOURCE_DIR,
    home,
    codexHome
  });

  // 1. M10a: Seed an overdue 'sent' job in SQLite and verify runBridgeDoctor does NOT mutate its status to 'result_timeout'
  let clock = 1_700_000_000;
  bindConversationDirect(installed.dbPath, SAMPLE_CONV, { now: () => clock });
  const sentJob = await sendTask(installed.dbPath, { prompt: 'Overdue sent job', timeout_seconds: 30 }, { now: () => clock });
  claimNextQueuedTask(installed.dbPath, { now: () => clock });
  finalizeTaskDelivery(installed.dbPath, sentJob.task_id, { status: 'sent', error: null }, { now: () => clock });

  runBridgeDoctor({
    home,
    codexHome,
    dbPath: installed.dbPath
  });

  const rawDb = new DatabaseSync(installed.dbPath, { readOnly: true });
  const jobRow = rawDb.prepare('SELECT status FROM jobs WHERE id = ?').get(sentJob.task_id);
  rawDb.close();
  assert.equal(jobRow?.status, 'sent', 'runBridgeDoctor must never mutate overdue sent jobs during a read-only check');

  // 2. L2: Symlink / directory junction path in ~/.codex/config.toml normalizes via realpathSync to pass codex_config check
  const linkParent = join(dir, 'linked-plugin-alias');
  symlinkSync(installed.installDir, linkParent, process.platform === 'win32' ? 'junction' : 'dir');
  const aliasedBridgeMjs = join(linkParent, 'scripts', 'bridge.mjs');
  writeFileSync(
    join(codexHome, 'config.toml'),
    [
      '[mcp_servers.codex_bridge]',
      `command = ${JSON.stringify(installed.runtime.command)}`,
      `args = [${JSON.stringify(aliasedBridgeMjs)}, "mcp", "codex"]`,
      ''
    ].join('\n'),
    'utf8'
  );
  const junctionDoc = runBridgeDoctor({
    home,
    codexHome,
    dbPath: installed.dbPath
  });
  assert.equal(junctionDoc.checks.find(c => c.id === 'codex_config')?.status, 'pass');

  // 3. H1: On win32, extensionless #!/bin/sh scripts passed as --agentapi / --codex-cli are rejected (not falsely passed via existsSync)
  const extlessSh = join(dir, 'extensionless-posix-tool');
  writeFileSync(extlessSh, '#!/bin/sh\nexit 0\n', 'utf8');
  const winExecDoc = runBridgeDoctor({
    home,
    codexHome,
    dbPath: installed.dbPath,
    platform: 'win32',
    agentapi: extlessSh,
    codexCli: extlessSh
  });
  assert.equal(winExecDoc.checks.find(c => c.id === 'agentapi')?.status, 'fail');
  assert.equal(winExecDoc.checks.find(c => c.id === 'codex_cli')?.status, 'warn');

  // 4. M10b: After uninstall --purge, running runBridgeDoctor MUST NOT recreate plugin_data/agy-codex-bridge or bridge.sqlite3!
  await uninstallBridgePlugin({ home, codexHome, purge: true });
  assert.equal(existsSync(installed.dbPath), false);
  assert.equal(existsSync(dirname(installed.dbPath)), false);

  runBridgeDoctor({
    home,
    codexHome
  });
  assert.equal(existsSync(installed.dbPath), false, 'runBridgeDoctor must not recreate bridge.sqlite3 after uninstall --purge');
  assert.equal(existsSync(dirname(installed.dbPath)), false, 'runBridgeDoctor must not recreate plugin_data directory after uninstall --purge');
}));

test('doctor Connectivity Ping (runConnectivityPing & bridge.mjs ping): <3s read-only 4-hop check skips uninstalled Claude Code cleanly and verifies paired Codex thread', () => withTempDir(async dir => {
  const home = join(dir, 'home');
  const codexHome = join(home, '.codex');
  const binDir = join(dir, 'bin');
  mkdirSync(codexHome, { recursive: true });
  mkdirSync(binDir, { recursive: true });

  // Create fast mock agentapi and codex CLI binaries
  const mockAgentApi = process.platform === 'win32'
    ? join(binDir, 'agentapi.exe')
    : join(binDir, 'agentapi');
  if (process.platform === 'win32') {
    copyFileSync(process.execPath, mockAgentApi);
  } else {
    writeFileSync(mockAgentApi, '#!/bin/sh\nexit 0\n', 'utf8');
    chmodSync(mockAgentApi, 0o755);
  }

  const mockCodexCli = join(binDir, 'mock-codex.mjs');
  writeFileSync(mockCodexCli, 'console.log("codex-cli 0.174.0");\n', 'utf8');

  const inst = await installBridgePlugin({
    sourceDir: SOURCE_DIR,
    home,
    codexHome,
    skipClaude: true,
    env: { PATH: '', Path: '' }
  });
  recordSidecarHeartbeat(inst.dbPath);

  const convId = '10000000-0000-4000-8000-000000000044';
  const pairedThread = '0195f2c0-4444-7000-8000-000000000044';
  bindConversationDirect(inst.dbPath, convId, {
    codex_thread_id: pairedThread,
    codex_delivery_mode: 'auto'
  });

  // Seed Codex state_5.sqlite with pairedThread
  const { DatabaseSync } = process.getBuiltinModule?.('node:sqlite')
    || createRequire(import.meta.url)('node:sqlite');
  const cDb = new DatabaseSync(join(codexHome, 'state_5.sqlite'));
  cDb.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT, name TEXT, cwd TEXT, archived INTEGER DEFAULT 0, updated_at INTEGER);');
  cDb.prepare('INSERT INTO threads VALUES (?, ?, NULL, ?, 0, ?)').run(pairedThread, 'Ping Thread', dir, 1800000000);
  cDb.close();

  // 1. Codex-only host (Claude Code NOT installed): claude_code returns 'not_installed' (skipped: true) so overall is 'pass'!
  const t0 = performance.now();
  const pingCodexOnly = await runConnectivityPing({
    home,
    codexHome,
    codexSqliteHome: codexHome,
    dbPath: inst.dbPath,
    agentapi: mockAgentApi,
    codexCli: mockCodexCli,
    claudeCli: null,
    conversation_id: convId,
    env: { PATH: '', Path: '' }
  });
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 3000, `Expected ping < 3000ms, got ${elapsedMs}ms`);
  assert.equal(pingCodexOnly.ok, true);
  assert.equal(pingCodexOnly.overall, 'pass', JSON.stringify(pingCodexOnly.hops));
  assert.deepEqual(pingCodexOnly.hops.map(h => h.id), ['sidecar_db', 'agentapi', 'codex', 'claude_code']);
  assert.equal(pingCodexOnly.hops[2].paired_thread_found, true);
  assert.equal(pingCodexOnly.hops[3].status, 'not_installed');
  assert.equal(pingCodexOnly.hops[3].skipped, true);

  // Verify runConnectivityPing uses async spawn and NEVER blocks the Node event loop while waiting on CLI subprocess!
  const slowCodexCli = join(binDir, 'slow-codex.mjs');
  writeFileSync(slowCodexCli, 'setTimeout(() => console.log("codex-cli 0.174.0-async"), 180);\n', 'utf8');
  let timerTicksDuringPing = 0;
  const tickTimer = setInterval(() => { timerTicksDuringPing++; }, 25);
  try {
    const asyncPingRes = await runConnectivityPing({
      home,
      codexHome,
      codexSqliteHome: codexHome,
      dbPath: inst.dbPath,
      agentapi: mockAgentApi,
      codexCli: slowCodexCli,
      claudeCli: null,
      env: { PATH: '', Path: '' }
    });
    assert.equal(asyncPingRes.overall, 'pass');
    assert.match(asyncPingRes.hops[2].summary, /0\.174\.0-async/);
    assert.ok(timerTicksDuringPing >= 2, `Expected event loop to tick >= 2 times during async ping, got ${timerTicksDuringPing}`);
  } finally {
    clearInterval(tickTimer);
  }

  // 2. CLI `bridge.mjs ping --json` exits 0 and remains strictly read-only when DB does not exist
  const missingDb = join(dir, 'nonexistent-dir', 'bridge.sqlite3');
  const cliPing = spawnSync(
    process.execPath,
    [
      join(SOURCE_DIR, 'scripts', 'bridge.mjs'),
      'ping',
      '--home', home,
      '--codex-home', codexHome,
      '--db', missingDb,
      '--agentapi', mockAgentApi,
      '--codex-cli', mockCodexCli,
      '--claude-cli', 'none',
      '--json'
    ],
    {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', PATH: '', Path: '' },
      encoding: 'utf8'
    }
  );
  assert.equal(cliPing.status, 0, cliPing.stderr);
  assert.equal(existsSync(missingDb), false, 'Connectivity ping must never create missing DB files');

  // 3. Host with ~/.claude directory where user explicitly installed with --skip-claude -> claude_code returns 'skipped' (overall 'pass')!
  mkdirSync(join(home, '.claude'), { recursive: true });
  const pingSkipReceipt = await runConnectivityPing({
    home,
    codexHome,
    codexSqliteHome: codexHome,
    dbPath: inst.dbPath,
    agentapi: mockAgentApi,
    codexCli: mockCodexCli,
    claudeCli: null,
    env: { PATH: '', Path: '' }
  });
  assert.equal(pingSkipReceipt.overall, 'pass', JSON.stringify(pingSkipReceipt.hops));
  assert.equal(pingSkipReceipt.hops[3].status, 'skipped');
  assert.equal(pingSkipReceipt.hops[3].skipped, true);

  // 4. Broken mcpServers.codex_bridge command in ~/.claude.json -> claude_code returns 'fail' (overall 'fail')!
  writeFileSync(
    join(home, '.claude.json'),
    JSON.stringify({
      mcpServers: {
        codex_bridge: {
          type: 'stdio',
          command: join(dir, 'missing-node-binary.exe'),
          args: [join(dir, 'missing-bridge.mjs'), 'mcp', 'codex']
        }
      }
    }),
    'utf8'
  );
  const pingBrokenClaude = await runConnectivityPing({
    home,
    codexHome,
    codexSqliteHome: codexHome,
    dbPath: inst.dbPath,
    agentapi: mockAgentApi,
    codexCli: mockCodexCli,
    claudeCli: null,
    env: { PATH: '', Path: '' }
  });
  assert.equal(pingBrokenClaude.overall, 'fail');
  assert.equal(pingBrokenClaude.hops[3].status, 'fail');

  // 5. Non-ASCII Windows custom process/Registry discovery for agentapi + non-ASCII PATH codex.cmd discovery without codexCli override
  const cjkAgyBinDir = join(dir, '中文软件_自定义盘', 'Antigravity', 'resources', 'bin');
  mkdirSync(cjkAgyBinDir, { recursive: true });
  const cjkLsExe = join(cjkAgyBinDir, 'language_server_windows_x64.exe');
  writeFileSync(cjkLsExe, 'MZ', 'utf8');

  const cjkNpmDir = join(dir, '中文用户_npm');
  const cjkCodexPkgDir = join(cjkNpmDir, 'node_modules', '@openai', 'codex', 'bin');
  mkdirSync(cjkCodexPkgDir, { recursive: true });
  const mockWinNodeExe = join(cjkNpmDir, 'node.exe');
  writeFileSync(mockWinNodeExe, 'MZ', 'utf8');
  writeFileSync(join(cjkCodexPkgDir, 'codex.js'), 'console.log("codex-cli 0.175.0-cjk");\n', 'utf8');
  writeFileSync(
    join(cjkNpmDir, 'codex.cmd'),
    '@ECHO off\r\n"%~dp0\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n',
    'utf8'
  );
  const winSimCodexHome = join(dir, 'win-sim-codex');
  mkdirSync(winSimCodexHome, { recursive: true });
  writeFileSync(
    join(winSimCodexHome, 'config.toml'),
    `[mcp_servers.codex_bridge]\ncommand = ${JSON.stringify(mockWinNodeExe)}\nargs = [${JSON.stringify(join(inst.installDir, 'scripts', 'bridge.mjs'))}, "mcp", "codex"]\n`,
    'utf8'
  );

  const makeMockChild = (code, stdoutText = '') => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    setImmediate(() => {
      if (stdoutText) child.stdout.emit('data', Buffer.from(stdoutText, 'utf8'));
      child.emit('close', code);
    });
    return child;
  };
  const customWinSpawnFn = (cmd, args, opts) => {
    if (/powershell\.exe$/i.test(cmd)) {
      return makeMockChild(0, `${cjkLsExe}\r\n`);
    }
    if (/where\.exe$/i.test(cmd)) {
      // Simulate OEM/CP936 mojibake if where.exe were relied upon instead of UTF-16 PATH scan or fallback
      return makeMockChild(0, `${join(cjkNpmDir, 'codex.cmd')}\r\n`);
    }
    if (/reg\.exe$/i.test(cmd)) {
      return makeMockChild(1, '');
    }
    if (/node\.exe$/i.test(cmd)) {
      return spawn(process.execPath, args, {
        ...opts,
        env: { ...process.env, ...(opts?.env || {}), ELECTRON_RUN_AS_NODE: '1' }
      });
    }
    if (/cmd\.exe$/i.test(cmd)) {
      return spawn(process.execPath, [join(cjkCodexPkgDir, 'codex.js'), '--version'], {
        ...opts,
        env: { ...process.env, ...(opts?.env || {}), ELECTRON_RUN_AS_NODE: '1' }
      });
    }
    return spawn(cmd, args, opts);
  };

  const cjkPing = await runConnectivityPing({
    home: join(dir, 'isolated-win-home'),
    codexHome: winSimCodexHome,
    codexSqliteHome: winSimCodexHome,
    dbPath: inst.dbPath,
    claudeCli: null,
    platform: 'win32',
    execPath: mockWinNodeExe,
    spawnFn: customWinSpawnFn,
    env: {
      PATH: cjkNpmDir,
      Path: cjkNpmDir,
      LOCALAPPDATA: join(dir, 'empty-localappdata'),
      APPDATA: join(dir, 'empty-appdata')
    }
  });
  assert.equal(cjkPing.hops[1].id, 'agentapi');
  assert.equal(cjkPing.hops[1].status, 'pass', JSON.stringify(cjkPing.hops[1]));
  assert.match(cjkPing.hops[1].detail, /中文软件_自定义盘/);
  assert.equal(cjkPing.hops[2].id, 'codex');
  assert.equal(cjkPing.hops[2].status, 'pass', JSON.stringify(cjkPing.hops[2]));
  assert.match(cjkPing.hops[2].summary, /0\.175\.0-cjk/);

  // Also verify direct UTF-16 fs PATH scan on real spawn when codex.cmd lives in a non-ASCII Windows folder
  if (process.platform === 'win32') {
    const realWinCjkPing = await runConnectivityPing({
      home,
      codexHome,
      codexSqliteHome: codexHome,
      dbPath: inst.dbPath,
      agentapi: mockAgentApi,
      claudeCli: null,
      env: {
        PATH: cjkNpmDir,
        Path: cjkNpmDir,
        APPDATA: join(dir, 'empty-appdata')
      }
    });
    assert.equal(realWinCjkPing.hops[2].status, 'pass', JSON.stringify(realWinCjkPing.hops[2]));
    assert.match(realWinCjkPing.hops[2].summary, /0\.175\.0-cjk|codex/i);
  }
}));

test('doctor & installer audit regressions [HIGH-2, HIGH-3, MEDIUM-8, LOW-3, LOW-4, C4]: runAsyncProbe child-tree kill, cmd.exe %VAR%/& safety across paths/doctor/install.ps1, runBridgeDoctorAsync Claude check matrix, and copy polish', () => withTempDir(async dir => {
  // 1. [HIGH-2] runAsyncProbe timeout kills grandchild of .cmd / .sh wrapper!
  const probeTreeDir = join(dir, 'probe-tree');
  mkdirSync(probeTreeDir, { recursive: true });
  const pidFile = join(probeTreeDir, 'probe-grandchild.pid');
  const gcScript = join(probeTreeDir, 'gc.mjs');
  writeFileSync(
    gcScript,
    [
      "import { writeFileSync } from 'node:fs';",
      'writeFileSync(process.env.AGY_PROBE_GC_PID, String(process.pid), "utf8");',
      'setInterval(() => {}, 1000);'
    ].join('\n'),
    'utf8'
  );
  let wrapperCmd;
  if (process.platform === 'win32') {
    wrapperCmd = join(probeTreeDir, 'slow-probe.cmd');
    writeFileSync(
      wrapperCmd,
      [
        '@echo off',
        'set "ELECTRON_RUN_AS_NODE=1"',
        '"%AGY_TEST_NODE_BIN%" "%~dp0gc.mjs"',
        ''
      ].join('\r\n'),
      'ascii'
    );
  } else {
    wrapperCmd = join(probeTreeDir, 'slow-probe.sh');
    writeFileSync(
      wrapperCmd,
      [
        '#!/bin/sh',
        'export ELECTRON_RUN_AS_NODE=1',
        '"$AGY_TEST_NODE_BIN" "$(dirname "$0")/gc.mjs" &',
        'wait',
        ''
      ].join('\n'),
      'utf8'
    );
    chmodSync(wrapperCmd, 0o755);
  }

  const probeRes = await runAsyncProbe(wrapperCmd, ['--version'], {
    timeoutMs: 400,
    env: {
      ...process.env,
      AGY_TEST_NODE_BIN: process.execPath,
      AGY_PROBE_GC_PID: pidFile
    }
  });
  assert.ok(probeRes.error);
  assert.equal(existsSync(pidFile), true, 'Wrapper must have spawned grandchild before timeout');
  const gcPid = Number(readFileSync(pidFile, 'utf8').trim());
  let gcAlive = true;
  for (let i = 0; i < 10; i++) {
    try {
      process.kill(gcPid, 0);
      await new Promise(r => setTimeout(r, 40));
    } catch {
      gcAlive = false;
      break;
    }
  }
  assert.equal(gcAlive, false, `runAsyncProbe leaked grandchild PID ${gcPid}!`);

  // 2. [HIGH-3] Windows .cmd execution with %USERNAME%, &, (), !, spaces, and CJK in runAsyncProbe, paths.mjs, and install.ps1!
  if (process.platform === 'win32') {
    const trickyBinDir = join(dir, 'bin & (1) %USERNAME% 中文');
    mkdirSync(trickyBinDir, { recursive: true });
    const echoScript = join(trickyBinDir, 'echo-arg.mjs');
    writeFileSync(echoScript, 'process.stdout.write(JSON.stringify(process.argv.slice(2)) + "\\n");\n', 'utf8');
    const echoCmd = join(trickyBinDir, 'echo-probe.cmd');
    writeFileSync(
      echoCmd,
      [
        '@echo off',
        'set "ELECTRON_RUN_AS_NODE=1"',
        '"%AGY_TEST_NODE_BIN%" "%~dp0echo-arg.mjs" %*',
        ''
      ].join('\r\n'),
      'ascii'
    );
    const argWithVars = 'C:\\Dir & (2)\\%USERNAME%\\!BANG!\\中文\\';
    const batchProbe = await runAsyncProbe(echoCmd, [argWithVars], {
      timeoutMs: 5000,
      env: {
        ...process.env,
        USERNAME: 'LEAKED_USER_SECRET',
        AGY_TEST_NODE_BIN: process.execPath
      }
    });
    assert.equal(batchProbe.status, 0, batchProbe.stderr);
    const echoedArgs = JSON.parse(batchProbe.stdout.trim());
    assert.equal(echoedArgs[0], argWithVars, 'cmd.exe must not expand %USERNAME% or strip trailing backslash');

    // Verify paths.mjs probeNodeCandidate via agy-node.cmd in a path containing & (1) %USERNAME% 中文
    const trickyRoam = join(dir, 'roam & (1) %USERNAME% 中文');
    const agyBinDir = join(trickyRoam, 'Antigravity', 'bin');
    mkdirSync(agyBinDir, { recursive: true });
    writeFileSync(
      join(agyBinDir, 'agy-node.cmd'),
      [
        '@echo off',
        'set "ELECTRON_RUN_AS_NODE=1"',
        `"${process.execPath}" %*`,
        ''
      ].join('\r\n'),
      'utf8'
    );
    const extRt = resolveExternalNodeRuntime({
      platform: 'win32',
      home: join(dir, 'no-default-agy'),
      env: {
        ...process.env,
        PATH: '',
        Path: '',
        ProgramFiles: join(dir, 'no-pf'),
        LOCALAPPDATA: join(dir, 'no-local'),
        APPDATA: trickyRoam,
        USERNAME: 'LEAKED_USER_SECRET'
      },
      execPath: '',
      versions: { node: '20.0.0' },
      spawnSyncFn: (cmd, args, opts) => {
        if (/powershell\.exe|reg\.exe|where\.exe/i.test(cmd)) {
          return { status: 1, stdout: '', stderr: '' };
        }
        return spawnSync(cmd, args, opts);
      }
    });
    assert.ok(extRt?.version);

    // Verify install.ps1 with a .cmd node candidate on PATH in `trickyBinDir` and `--home` containing `%USERNAME% & (1) 中文`!
    const nodeCmdShim = join(trickyBinDir, 'node.cmd');
    writeFileSync(
      nodeCmdShim,
      [
        '@echo off',
        'set "ELECTRON_RUN_AS_NODE=1"',
        `"${process.execPath}" %*`,
        ''
      ].join('\r\n'),
      'utf8'
    );
    const literalHomeArg = join(dir, 'home & (1) %USERNAME% 中文');
    mkdirSync(join(literalHomeArg, '.codex'), { recursive: true });
    const sysRoot = process.env.SystemRoot || 'C:\\Windows';
    const psBatchInstall = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-ExecutionPolicy', 'Bypass',
        '-File', join(SOURCE_DIR, 'install.ps1'),
        '--home', literalHomeArg,
        '--codex-home', join(literalHomeArg, '.codex'),
        '--skip-claude',
        '--json'
      ],
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 25000,
        env: {
          ...process.env,
          USERNAME: 'SHOULD_NOT_EXPAND_IN_CMD',
          LOCALAPPDATA: join(dir, 'empty-la'),
          APPDATA: join(dir, 'empty-ra'),
          ANTIGRAVITY_AGENTAPI_EXE: '',
          PATH: `${trickyBinDir};${sysRoot}\\System32;${sysRoot};${sysRoot}\\System32\\WindowsPowerShell\\v1.0`
        }
      }
    );
    assert.equal(psBatchInstall.status, 0, psBatchInstall.stderr || psBatchInstall.stdout);
    const psBatchJson = JSON.parse(psBatchInstall.stdout.trim());
    assert.ok(psBatchJson.installDir.includes('%USERNAME%'), `Expected literal %USERNAME% in installDir, got ${psBatchJson.installDir}`);
    assert.equal(psBatchJson.installDir.includes('SHOULD_NOT_EXPAND_IN_CMD'), false);
  }

  // 3. [MEDIUM-8 & LOW-4] runBridgeDoctor / runBridgeDoctorAsync Claude Code check matrix + non-blocking async execution
  const docHome = join(dir, 'doc-matrix-home');
  const docCodexHome = join(docHome, '.codex');
  mkdirSync(docCodexHome, { recursive: true });
  const mockApi = join(dir, process.platform === 'win32' ? 'mock-api.exe' : 'mock-api');
  const mockCdx = join(dir, process.platform === 'win32' ? 'mock-cdx.exe' : 'mock-cdx');
  writeFileSync(mockApi, '#!/bin/sh\nexit 0\n', 'utf8');
  writeFileSync(mockCdx, '#!/bin/sh\nexit 0\n', 'utf8');
  if (process.platform !== 'win32') {
    chmodSync(mockApi, 0o755);
    chmodSync(mockCdx, 0o755);
  }

  const docInst = await installBridgePlugin({
    sourceDir: SOURCE_DIR,
    home: docHome,
    codexHome: docCodexHome,
    skipClaude: true,
    env: { PATH: '', Path: '' }
  });
  recordSidecarHeartbeat(docInst.dbPath);

  // a) Codex-only host (no ~/.claude, no ~/.claude.json, no claude CLI) -> 6 checks, 0 warn, 0 fail!
  let asyncTicks = 0;
  const tickHandle = setInterval(() => { asyncTicks++; }, 10);
  let codexOnlyAsync;
  try {
    codexOnlyAsync = await runBridgeDoctorAsync({
      home: docHome,
      codexHome: docCodexHome,
      dbPath: docInst.dbPath,
      agentapi: mockApi,
      codexCli: mockCdx,
      claudeCli: null,
      env: { PATH: '', Path: '' }
    });
  } finally {
    clearInterval(tickHandle);
  }
  assert.equal(codexOnlyAsync.overall, 'pass');
  assert.deepEqual(codexOnlyAsync.summary, { pass: 6, warn: 0, fail: 0, total: 6 });
  assert.equal(codexOnlyAsync.checks.some(c => c.id === 'claude_code'), false);

  // b) ~/.claude dir present + --skip-claude receipt -> claude_code check surfaces as 'pass'
  mkdirSync(join(docHome, '.claude'), { recursive: true });
  const optedOutDoc = await runBridgeDoctorAsync({
    home: docHome,
    codexHome: docCodexHome,
    dbPath: docInst.dbPath,
    agentapi: mockApi,
    codexCli: mockCdx,
    claudeCli: null,
    env: { PATH: '', Path: '' }
  });
  assert.equal(optedOutDoc.checks.find(c => c.id === 'claude_code')?.status, 'pass');

  // c) Clear skipClaude in receipt while ~/.claude exists without mcpServers.codex_bridge -> surfaces as 'warn'
  const recPath = join(docInst.installDir, '.agy-install.json');
  const recData = JSON.parse(readFileSync(recPath, 'utf8'));
  recData.options.skipClaude = false;
  writeFileSync(recPath, JSON.stringify(recData, null, 2), 'utf8');
  const unconfiguredClaudeDoc = runBridgeDoctor({
    home: docHome,
    codexHome: docCodexHome,
    dbPath: docInst.dbPath,
    agentapi: mockApi,
    codexCli: mockCdx,
    claudeCli: null,
    env: { PATH: '', Path: '' }
  });
  assert.equal(unconfiguredClaudeDoc.checks.find(c => c.id === 'claude_code')?.status, 'warn');

  // d) Configure Claude Code via scripts/install.mjs --claude (also verifying [C4] post-install copy!) -> surfaces as 'pass'
  const cliClaudeInstall = spawnSync(
    process.execPath,
    [
      join(SOURCE_DIR, 'scripts', 'install.mjs'),
      '--home', docHome,
      '--codex-home', docCodexHome,
      '--claude'
    ],
    {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', PATH: '', Path: '' },
      encoding: 'utf8',
      windowsHide: true
    }
  );
  assert.equal(cliClaudeInstall.status, 0, cliClaudeInstall.stderr);
  assert.match(cliClaudeInstall.stdout, /「复制指令 · Codex」（或「Claude」）/);
  assert.match(cliClaudeInstall.stdout, /~\/\.claude\.json/);

  recordSidecarHeartbeat(docInst.dbPath);
  const configuredClaudeDoc = await runBridgeDoctorAsync({
    home: docHome,
    codexHome: docCodexHome,
    dbPath: docInst.dbPath,
    agentapi: mockApi,
    codexCli: mockCdx,
    claudeCli: null,
    env: { PATH: '', Path: '' }
  });
  assert.equal(configuredClaudeDoc.checks.find(c => c.id === 'claude_code')?.status, 'pass');
  assert.deepEqual(configuredClaudeDoc.summary, { pass: 7, warn: 0, fail: 0, total: 7 });

  // e) Corrupt ~/.claude.json -> surfaces as 'fail' (ok: false) in both runBridgeDoctor and runBridgeDoctorAsync
  writeFileSync(join(docHome, '.claude.json'), '{ corrupt json', 'utf8');
  const corruptSyncDoc = runBridgeDoctor({
    home: docHome,
    codexHome: docCodexHome,
    dbPath: docInst.dbPath,
    agentapi: mockApi,
    codexCli: mockCdx,
    claudeCli: null,
    env: { PATH: '', Path: '' }
  });
  const corruptAsyncDoc = await runBridgeDoctorAsync({
    home: docHome,
    codexHome: docCodexHome,
    dbPath: docInst.dbPath,
    agentapi: mockApi,
    codexCli: mockCdx,
    claudeCli: null,
    env: { PATH: '', Path: '' }
  });
  assert.equal(corruptSyncDoc.ok, false);
  assert.equal(corruptSyncDoc.checks.find(c => c.id === 'claude_code')?.status, 'fail');
  assert.equal(corruptAsyncDoc.ok, false);
  assert.equal(corruptAsyncDoc.checks.find(c => c.id === 'claude_code')?.status, 'fail');

  // 4. [C4] Verify CHANGELOG.md English bullets & docs/INSTALL_AGENT.md uninstall flags mention --claude / --skip-claude / --claude-config
  const changelogRaw = readFileSync(join(SOURCE_DIR, 'CHANGELOG.md'), 'utf8');
  const enSplit = changelogRaw.split('### English')[1] || '';
  for (const flag of ['--claude', '--skip-claude', '--claude-config']) {
    assert.ok(enSplit.includes(flag), `Expected CHANGELOG.md English section to mention ${flag}`);
  }
  const installAgentDoc = readFileSync(join(SOURCE_DIR, 'docs', 'INSTALL_AGENT.md'), 'utf8');
  const uninstallSection = installAgentDoc.split('## 卸载')[1] || '';
  for (const flag of ['--claude', '--skip-claude', '--claude-config']) {
    assert.ok(uninstallSection.includes(flag), `Expected docs/INSTALL_AGENT.md uninstall section to mention ${flag}`);
  }
}));
