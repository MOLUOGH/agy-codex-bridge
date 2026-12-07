import { existsSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PLUGIN_ID, inferHomeFromInstalledScript, resolvePaths } from '../../lib/paths.mjs';
import { startBridgeWebUi } from '../../lib/sidecar-ui.mjs';
import { getBridgeSettings, isBridgeCompletelyIdle } from '../../lib/store.mjs';
import { createPluginUpdateManager } from '../../lib/updater.mjs';
import { startBridgeWorker } from '../../lib/worker.mjs';

const THIS_FILE = fileURLToPath(import.meta.url);
const PLUGIN_ROOT = resolve(dirname(THIS_FILE), '..', '..');

function readVersion() {
  try {
    const pkg = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'package.json'), 'utf8'));
    if (typeof pkg?.version === 'string' && pkg.version.trim()) return pkg.version.trim();
  } catch {}
  return process.env.AGY_CODEX_BRIDGE_VERSION || '0.5.0-beta.1';
}

function samePath(a, b) {
  const norm = p => {
    let resolved = resolve(p);
    try { resolved = realpathSync(resolved); } catch {}
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return norm(a) === norm(b);
}

function isPluginActive(paths) {
  const runningInstalledCopy = samePath(PLUGIN_ROOT, paths.installDir);
  if (runningInstalledCopy && !existsSync(join(paths.installDir, 'plugin.json'))) {
    return false;
  }
  if (!existsSync(paths.configPath)) {
    return true;
  }
  try {
    const cfg = JSON.parse(readFileSync(paths.configPath, 'utf8'));
    const entry = cfg?.plugins?.[PLUGIN_ID];
    if (entry && typeof entry === 'object' && entry.enabled === false) {
      return false;
    }
    if (runningInstalledCopy && cfg?.plugins && typeof cfg.plugins === 'object' && !Object.hasOwn(cfg.plugins, PLUGIN_ID)) {
      return false;
    }
  } catch {}
  return true;
}

function writeRuntimeRecord(runtimePath) {
  try {
    mkdirSync(dirname(runtimePath), { recursive: true });
    writeFileSync(
      runtimePath,
      `${JSON.stringify({ pid: process.pid, startedAt: Date.now(), execPath: process.execPath, script: THIS_FILE })}\n`,
      { encoding: 'utf8', mode: 0o600 }
    );
  } catch {}
}

function removeRuntimeRecord(runtimePath) {
  try {
    if (!existsSync(runtimePath)) return;
    const cur = JSON.parse(readFileSync(runtimePath, 'utf8'));
    if (cur?.pid === process.pid) {
      unlinkSync(runtimePath);
    }
  } catch {}
}

const isDirectRun = process.argv[1] ? samePath(THIS_FILE, process.argv[1]) : false;

if (isDirectRun) {
  const inferredHome = inferHomeFromInstalledScript(PLUGIN_ROOT);
  const paths = resolvePaths(inferredHome ? { home: inferredHome } : {});
  const version = readVersion();

  if (!isPluginActive(paths)) {
    // Plugin was disabled or uninstalled while Sidecar supervisor still holds old state; idle quietly without recreating plugin_data.
    const idleTimer = setInterval(() => {}, 60_000);
    for (const sig of ['SIGINT', 'SIGTERM']) {
      process.once(sig, () => {
        clearInterval(idleTimer);
        process.exit(0);
      });
    }
  } else {
    writeRuntimeRecord(paths.sidecarRuntimePath);

    const storeOptions = {
      home: paths.home,
      env: process.env,
      codexHome: paths.codexHome,
      codexSqliteHome: paths.codexSqliteHome,
      claudeConfigPath: paths.claudeConfigPath
    };

    const worker = startBridgeWorker({
      dbPath: paths.dbPath,
      shouldRun: () => isPluginActive(paths),
      env: process.env,
      storeOptions
    });

    let shuttingDown = false;
    let reloadTimer = null;
    let autoUpdateLoop = { stop: () => {} };
    let webUi = { port: 0, close: async () => {} };

    const shutdown = async () => {
      if (shuttingDown) return;
      shuttingDown = true;
      if (reloadTimer) {
        clearTimeout(reloadTimer);
        reloadTimer = null;
      }
      autoUpdateLoop.stop();
      await Promise.allSettled([webUi.close(), worker.stop()]);
      removeRuntimeRecord(paths.sidecarRuntimePath);
      process.exit(0);
    };

    const scheduleIdleHotReload = () => {
      if (reloadTimer || shuttingDown) return;
      const pollIdleReload = () => {
        reloadTimer = null;
        if (shuttingDown) return;
        if (isBridgeCompletelyIdle(paths.dbPath, storeOptions)) {
          void shutdown();
          return;
        }
        reloadTimer = setTimeout(pollIdleReload, 1500);
        reloadTimer.unref?.();
      };
      reloadTimer = setTimeout(pollIdleReload, 350);
      reloadTimer.unref?.();
    };

    const updateManager = createPluginUpdateManager({
      dataDir: paths.dataDir,
      home: paths.home,
      codexHome: paths.codexHome,
      claudeConfigPath: paths.claudeConfigPath,
      dbPath: paths.dbPath,
      getCurrentVersion: () => version,
      getSettings: () => getBridgeSettings(paths.dbPath),
      isIdleFn: () => isBridgeCompletelyIdle(paths.dbPath, storeOptions),
      onScheduleHotReload: () => {
        scheduleIdleHotReload();
      },
      env: process.env
    });

    autoUpdateLoop = updateManager.startAutoUpdateLoop();

    webUi = await startBridgeWebUi({
      dbPath: paths.dbPath,
      version,
      home: paths.home,
      codexHome: paths.codexHome,
      claudeConfigPath: paths.claudeConfigPath,
      updateManager,
      onNudgeWorker: () => worker.nudge(),
      env: process.env,
      storeOptions
    }).catch(err => {
      process.stderr.write(`[agy-codex-bridge] Web UI failed to start: ${err?.message || err}\n`);
      return { port: 0, close: async () => {} };
    });

    if (webUi.port > 0) {
      process.stdout.write(`[agy-codex-bridge] Sidecar Web UI (Sidebar + Aux Pane) listening on 127.0.0.1:${webUi.port}\n`);
    }

    for (const sig of ['SIGINT', 'SIGTERM']) {
      process.on(sig, () => { void shutdown(); });
    }
  }
}
