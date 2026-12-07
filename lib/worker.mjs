import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, win32 as win32Path } from 'node:path';
import { estimateWin32QuotedArgLength } from './codex-notify.mjs';
import { discoverWindowsAntigravityPaths } from './paths.mjs';
import {
  DELIVERY_TIMEOUT_SEC,
  claimNextQueuedTask,
  finalizeTaskDelivery,
  initializeStore,
  pruneHistoryByRetention,
  recordSidecarHeartbeat
} from './store.mjs';

export const MAX_WIN32_CMDLINE_UTF16 = 28000;

function sliceWithoutSplittingSurrogatePair(str, maxLen) {
  if (maxLen <= 0) return '';
  if (str.length <= maxLen) return str;
  let end = maxLen;
  const prevCode = str.charCodeAt(end - 1);
  if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
    end--;
  }
  return str.slice(0, end);
}

export function estimateWin32CommandLineLength(file, args = []) {
  let total = estimateWin32QuotedArgLength(file);
  for (const arg of args) {
    total += 1 + estimateWin32QuotedArgLength(arg);
  }
  return total + 1;
}

export function formatIncomingBridgePrompt(
  job,
  {
    platform = process.platform,
    commandFile = 'C:\\Program Files\\Antigravity\\resources\\bin\\language_server_windows_x64.exe',
    prefixArgs = ['agentapi'],
    maxWin32CmdLineUtf16 = MAX_WIN32_CMDLINE_UTF16
  } = {}
) {
  const titleLine = job.title ? `Title: ${job.title}\n` : '';
  const headerPrefix =
    `Task from Codex. Task ID: ${job.id}\n`
    + titleLine
    + 'Complete the request below. For long multi-step work, you may optionally call `report_progress` '
    + '(on server `agy-codex-bridge_bridge` or `codex_bridge`) with `task_id` `' + job.id + '` and `message` to report live progress and auto-renew the timeout. '
    + 'When finished, you MUST send your final answer back using the `submit_result` MCP tool '
    + '(on server `agy-codex-bridge_bridge` or `codex_bridge`) with `task_id` set to `' + job.id + '` and your full answer in `result` '
    + '(or if MCP servers have not been refreshed in this window yet, pipe your answer to `bridge.mjs submit-result ' + job.id + ' --stdin` in `~/.gemini/config/plugins/agy-codex-bridge/scripts/bridge.mjs`), '
    + 'then show a short confirmation here.\n\n';
  const rawPrompt = String(job.prompt ?? '');
  const fullMessage = headerPrefix + rawPrompt;

  if (platform !== 'win32') {
    return fullMessage;
  }

  const convArg = String(job.conversation_id || '00000000-0000-4000-8000-000000000000');
  const calcCmdLen = msg => estimateWin32CommandLineLength(commandFile, [
    ...prefixArgs,
    'send-message',
    convArg,
    msg
  ]);

  if (calcCmdLen(fullMessage) <= maxWin32CmdLineUtf16) {
    return fullMessage;
  }

  const truncFooter =
    `\n\n[Inline task prompt truncated on Windows to stay below the 32,767 UTF-16 CreateProcessW command-line limit `
    + `(${rawPrompt.length} chars total; the complete untruncated prompt is preserved in SQLite). `
    + `Before proceeding, read the full untruncated prompt via \`bridge.mjs task-detail ${job.id}\` `
    + `(path: \`~/.gemini/config/plugins/agy-codex-bridge/scripts/bridge.mjs\`, using \`node\` or \`$env:APPDATA\\Antigravity\\bin\\agy-node.cmd\`) `
    + `or inspect bridge status via \`get_status\`.]`;

  let lo = 0;
  let hi = rawPrompt.length;
  let best = `${headerPrefix}${truncFooter}`;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const trial = `${headerPrefix}${sliceWithoutSplittingSurrogatePair(rawPrompt, mid)}${truncFooter}`;
    if (calcCmdLen(trial) <= maxWin32CmdLineUtf16) {
      best = trial;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

const WIN_LANGUAGE_SERVER_BINS = [
  'language_server.exe',
  'language_server_windows_x64.exe',
  'language_server_windows_arm64.exe'
];

export function resolveAgentApiCommand({
  agentapi,
  env = process.env,
  platform = process.platform,
  home = homedir(),
  execPath = process.execPath,
  spawnSyncFn,
  existsSyncFn = existsSync
} = {}) {
  if (typeof agentapi === 'string' && agentapi.trim()) {
    return { file: agentapi.trim(), prefixArgs: [] };
  }
  const embedded = typeof env?.ANTIGRAVITY_AGENTAPI_EXE === 'string' ? env.ANTIGRAVITY_AGENTAPI_EXE.trim() : '';
  if (embedded) {
    return { file: embedded, prefixArgs: ['agentapi'] };
  }
  if (platform === 'win32') {
    const joinForDir = dir => (String(dir).includes('\\') || /^[A-Za-z]:/.test(String(dir)) ? win32Path.join : join);
    const fast = discoverWindowsAntigravityPaths({
      home,
      env,
      execPath,
      ...(spawnSyncFn ? { spawnSyncFn } : {}),
      includeSlowProbes: false
    });
    for (const lsExe of fast.languageServerExes) {
      if (existsSyncFn(lsExe)) return { file: lsExe, prefixArgs: ['agentapi'] };
    }
    for (const dir of fast.installDirs) {
      const j = joinForDir(dir);
      for (const binName of WIN_LANGUAGE_SERVER_BINS) {
        const candidate = j(dir, 'resources', 'bin', binName);
        if (existsSyncFn(candidate)) {
          return { file: candidate, prefixArgs: ['agentapi'] };
        }
      }
    }

    const slow = discoverWindowsAntigravityPaths({
      home,
      env,
      execPath,
      ...(spawnSyncFn ? { spawnSyncFn } : {}),
      includeSlowProbes: true
    });
    for (const lsExe of slow.languageServerExes) {
      if (existsSyncFn(lsExe)) return { file: lsExe, prefixArgs: ['agentapi'] };
    }
    for (const dir of slow.installDirs) {
      const j = joinForDir(dir);
      for (const binName of WIN_LANGUAGE_SERVER_BINS) {
        const candidate = j(dir, 'resources', 'bin', binName);
        if (existsSyncFn(candidate)) {
          return { file: candidate, prefixArgs: ['agentapi'] };
        }
      }
    }
  } else if (platform === 'darwin') {
    const macRoots = [
      '/Applications/Antigravity.app/Contents/Resources/bin',
      join(home, 'Applications', 'Antigravity.app', 'Contents', 'Resources', 'bin')
    ];
    for (const binDir of macRoots) {
      for (const binName of ['language_server', 'language_server_macos_arm64', 'language_server_macos_x64']) {
        const candidate = join(binDir, binName);
        if (existsSyncFn(candidate)) {
          return { file: candidate, prefixArgs: ['agentapi'] };
        }
      }
    }
  } else {
    const linuxRoots = [
      '/usr/share/antigravity/resources/bin',
      '/opt/Antigravity/resources/bin',
      '/opt/antigravity/resources/bin'
    ];
    for (const binDir of linuxRoots) {
      for (const binName of ['language_server', 'language_server_linux_x64', 'language_server_linux_arm64']) {
        const candidate = join(binDir, binName);
        if (existsSyncFn(candidate)) {
          return { file: candidate, prefixArgs: ['agentapi'] };
        }
      }
    }
  }
  return { file: 'agentapi', prefixArgs: [] };
}

function defaultDeliverFn({
  conversationId,
  message,
  agentapi,
  resolvedCommand,
  env = process.env,
  timeoutMs = DELIVERY_TIMEOUT_SEC * 1000
}) {
  const { file, prefixArgs } = resolvedCommand || resolveAgentApiCommand({ agentapi, env });
  const args = [...prefixArgs, 'send-message', conversationId, message];

  return new Promise(resolvePromise => {
    let settled = false;
    const finish = out => {
      if (settled) return;
      settled = true;
      resolvePromise(out);
    };

    let child;
    try {
      child = execFile(
        file,
        args,
        {
          env,
          encoding: 'utf8',
          windowsHide: true,
          timeout: timeoutMs,
          maxBuffer: 2 * 1024 * 1024
        },
        (error, stdout, stderr) => {
          if (!error) {
            finish({ status: 'sent', error: null, stdout, stderr });
            return;
          }
          if (error.killed || error.signal === 'SIGTERM' || error.code === 'ETIMEDOUT') {
            finish({
              status: 'delivery_unknown',
              error: 'agentapi timed out while delivering message. Avoid automatic retries.'
            });
            return;
          }
          if (typeof error.code === 'string') {
            finish({
              status: 'send_failed',
              error: `Unable to execute agentapi (${error.code}: ${error.message}).`
            });
            return;
          }
          const exitCode = error.code ?? 1;
          const errSnippet = String(stderr || error.message || '').trim().slice(0, 180);
          finish({
            status: 'delivery_unknown',
            error: `agentapi exited with code ${exitCode}${errSnippet ? `: ${errSnippet}` : '.'}`
          });
        }
      );
    } catch (err) {
      finish({
        status: 'send_failed',
        error: `Unable to start agentapi (${err?.code || err?.message || String(err)}).`
      });
    }
    child?.unref?.();
  });
}

export async function deliverOneTask({
  dbPath,
  agentapi,
  env = process.env,
  deliverFn = defaultDeliverFn,
  storeOptions = {}
}) {
  const job = claimNextQueuedTask(dbPath, storeOptions);
  if (!job) return false;

  const resolvedCommand = deliverFn === defaultDeliverFn
    ? resolveAgentApiCommand({ agentapi, env })
    : null;
  const message = formatIncomingBridgePrompt(job, resolvedCommand ? {
    commandFile: resolvedCommand.file,
    prefixArgs: resolvedCommand.prefixArgs
  } : undefined);
  const outcome = await deliverFn({
    conversationId: job.conversation_id,
    message,
    job,
    agentapi,
    ...(resolvedCommand ? { resolvedCommand } : {}),
    env
  });

  finalizeTaskDelivery(
    dbPath,
    job.id,
    {
      status: outcome.status,
      error: outcome.error ?? null
    },
    storeOptions
  );
  return true;
}

export function startBridgeWorker({
  dbPath,
  agentapi,
  env = process.env,
  deliverFn = defaultDeliverFn,
  shouldRun = () => true,
  pollActiveMs = 300,
  pollIdleMs = 1200,
  heartbeatMs = 3000,
  storeOptions = {}
}) {
  if (shouldRun()) {
    initializeStore(dbPath);
  }
  let stopped = false;
  let wakeTimer = null;
  let wakeResolve = null;

  const triggerWake = () => {
    if (wakeTimer) {
      clearTimeout(wakeTimer);
      wakeTimer = null;
    }
    if (wakeResolve) {
      const fn = wakeResolve;
      wakeResolve = null;
      fn();
    }
  };

  const sleepInterruptible = ms => new Promise(resolvePromise => {
    if (stopped) {
      resolvePromise();
      return;
    }
    wakeResolve = resolvePromise;
    wakeTimer = setTimeout(() => {
      wakeTimer = null;
      wakeResolve = null;
      resolvePromise();
    }, ms);
  });

  // Periodic background heartbeat so sidecar_seen stays fresh even during a 30s agentapi call
  let heartbeatTicks = 0;
  const heartbeatInterval = setInterval(() => {
    if (stopped || !shouldRun()) return;
    try { recordSidecarHeartbeat(dbPath, storeOptions); } catch {}
    heartbeatTicks++;
    if (heartbeatTicks % 100 === 0) {
      try { pruneHistoryByRetention(dbPath, {}, storeOptions); } catch {}
    }
  }, heartbeatMs);
  heartbeatInterval.unref?.();

  const loopPromise = (async () => {
    while (!stopped) {
      try {
        if (!shouldRun()) {
          await sleepInterruptible(pollIdleMs);
          continue;
        }
        recordSidecarHeartbeat(dbPath, storeOptions);
        const delivered = await deliverOneTask({ dbPath, agentapi, env, deliverFn, storeOptions });
        if (stopped) break;
        await sleepInterruptible(delivered ? pollActiveMs : pollIdleMs);
      } catch (err) {
        process.stderr.write(`[agy-codex-bridge] worker error: ${err?.message || err}\n`);
        await sleepInterruptible(pollIdleMs);
      }
    }
  })();

  return {
    nudge() {
      triggerWake();
    },
    async stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(heartbeatInterval);
      triggerWake();
      await loopPromise;
    }
  };
}
