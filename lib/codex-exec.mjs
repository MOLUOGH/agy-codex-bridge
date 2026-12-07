import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { resolveCodexCliCommand } from './codex-notify.mjs';

export const DEFAULT_ASK_CODEX_TIMEOUT_SEC = 300;
export const MIN_ASK_CODEX_TIMEOUT_SEC = 15;
export const MAX_ASK_CODEX_TIMEOUT_SEC = 1800;

export const VALID_CODEX_SANDBOX_MODES = new Set(['read-only', 'workspace-write']);
export const VALID_CODEX_SESSION_MODES = new Set(['ephemeral', 'fork', 'new', 'resume']);

const MAX_STDERR_CAPTURE_CHARS = 16_384;
const MAX_RAW_STDOUT_FALLBACK_CHARS = 256_000;

export function buildCodexExecInvocation({
  resolvedCli = { file: 'codex', prefixArgs: [] },
  sessionMode = 'ephemeral',
  sandbox = 'read-only',
  cwd,
  codexSessionId = null,
  model = null,
  tempLastMsgFile,
  outputLastMessageFile,
  env = process.env,
  codexHome,
  codexSqliteHome
}) {
  if (!VALID_CODEX_SANDBOX_MODES.has(sandbox)) {
    throw new Error(`Invalid sandbox "${sandbox}" (danger-full-access is forbidden; only "read-only" and "workspace-write" are allowed)`);
  }
  if (!VALID_CODEX_SESSION_MODES.has(sessionMode)) {
    throw new Error(`Invalid session_mode "${sessionMode}"`);
  }
  const validatedCwd = validateExistingDirectory(cwd);
  if (!validatedCwd) {
    throw new Error(`Working directory does not exist on disk: ${cwd}`);
  }
  if ((sessionMode === 'fork' || sessionMode === 'resume') && (!codexSessionId || codexSessionId.startsWith('-'))) {
    throw new Error(`session_mode "${sessionMode}" requires a valid codex_session_id`);
  }
  if (model && (model.startsWith('-') || /[\r\n\0]/.test(model))) {
    throw new Error('Invalid model identifier');
  }

  const effectiveOutFile = tempLastMsgFile || outputLastMessageFile;
  if (typeof effectiveOutFile !== 'string' || !effectiveOutFile.trim()) {
    throw new Error('outputLastMessageFile is required');
  }

  const prefixArgs = Array.isArray(resolvedCli?.prefixArgs) ? resolvedCli.prefixArgs : [];
  const args = [...prefixArgs, 'exec'];

  if (sessionMode === 'fork') {
    // codex exec fork does NOT accept -s or -C; pass cwd via spawn({ cwd }) and sandbox via -c sandbox_mode=...
    args.push(
      'fork',
      '--ephemeral',
      '--skip-git-repo-check',
      '--json',
      '-o',
      effectiveOutFile,
      '-c',
      `sandbox_mode=${JSON.stringify(sandbox)}`,
      '-c',
      'mcp_servers.codex_bridge.enabled=false'
    );
    if (model) {
      args.push('-m', model);
    }
    args.push(codexSessionId, '-');
  } else if (sessionMode === 'resume') {
    // codex exec resume does NOT accept -s or -C; omit --ephemeral when persisting resume
    args.push(
      'resume',
      '--skip-git-repo-check',
      '--json',
      '-o',
      effectiveOutFile,
      '-c',
      `sandbox_mode=${JSON.stringify(sandbox)}`,
      '-c',
      'mcp_servers.codex_bridge.enabled=false'
    );
    if (model) {
      args.push('-m', model);
    }
    args.push(codexSessionId, '-');
  } else {
    // Independent run: 'ephemeral' (default) or 'new'
    args.push('-s', sandbox, '-C', validatedCwd);
    if (sessionMode === 'ephemeral') {
      args.push('--ephemeral');
    }
    args.push(
      '--skip-git-repo-check',
      '--json',
      '-o',
      effectiveOutFile,
      '-c',
      'mcp_servers.codex_bridge.enabled=false'
    );
    if (model) {
      args.push('-m', model);
    }
    args.push('-');
  }

  const childEnv = {
    ...env,
    ...(resolvedCli?.extraEnv || {}),
    ...(typeof codexHome === 'string' && codexHome.trim() ? { CODEX_HOME: codexHome.trim() } : {}),
    ...(typeof codexSqliteHome === 'string' && codexSqliteHome.trim() ? { CODEX_SQLITE_HOME: codexSqliteHome.trim() } : {}),
    NODE_NO_WARNINGS: '1',
    AGY_BRIDGE_NO_RECURSE: '1'
  };

  return {
    file: resolvedCli.file,
    args,
    cwd: validatedCwd,
    env: childEnv
  };
}

export function extractCodexJsonlEventInfo(rawLine) {
  const trimmed = typeof rawLine === 'string' ? rawLine.trim() : '';
  if (!trimmed || !trimmed.startsWith('{')) return null;
  let evt;
  try {
    evt = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!evt || typeof evt !== 'object' || Array.isArray(evt)) return null;

  let sessionId = null;
  for (const cand of [evt.thread_id, evt.session_id, evt.thread?.id, evt.session?.id]) {
    if (typeof cand === 'string' && cand.trim()) {
      sessionId = cand.trim();
      break;
    }
  }

  let assistantText = null;
  if (evt.item && typeof evt.item === 'object') {
    if (
      (evt.item.type === 'agent_message' || evt.item.type === 'assistant_message')
      && typeof evt.item.text === 'string'
      && evt.item.text
    ) {
      assistantText = evt.item.text;
    } else if (evt.item.role === 'assistant' && Array.isArray(evt.item.content)) {
      const parts = evt.item.content
        .filter(c => c && (c.type === 'output_text' || c.type === 'text') && typeof c.text === 'string')
        .map(c => c.text);
      if (parts.length > 0) {
        assistantText = parts.join('');
      }
    }
  } else if (typeof evt.last_agent_message === 'string' && evt.last_agent_message) {
    assistantText = evt.last_agent_message;
  }

  let errorMessage = null;
  if (evt.type === 'error' || evt.type === 'turn.failed') {
    if (typeof evt.message === 'string' && evt.message.trim()) {
      errorMessage = evt.message.trim();
    } else if (typeof evt.error?.message === 'string' && evt.error.message.trim()) {
      errorMessage = evt.error.message.trim();
    }
  }

  return {
    isJsonEvent: true,
    sessionId,
    assistantText,
    errorMessage
  };
}

function formatWinCmdExecArg(arg) {
  const s = String(arg ?? '');
  if (!s) return '""';
  if (!/[\s"&|<>^()!%;,=]/.test(s)) return s;
  return `"${s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

function killChildTree(child, platform = process.platform) {
  if (!child) return;
  const pid = child.pid;
  if (platform === 'win32' && Number.isInteger(pid) && pid > 0) {
    try {
      const killer = spawn('taskkill.exe', ['/T', '/F', '/PID', String(pid)], {
        windowsHide: true,
        stdio: 'ignore'
      });
      killer.on('error', () => {});
      killer.unref?.();
    } catch {}
  }
  try {
    child.kill('SIGKILL');
  } catch {}
}

export function validateExistingDirectory(dirPath) {
  if (typeof dirPath !== 'string' || !dirPath.trim() || dirPath.includes('\0')) {
    return null;
  }
  const resolved = resolve(dirPath.trim());
  try {
    if (existsSync(resolved) && statSync(resolved).isDirectory()) {
      return resolved;
    }
  } catch {}
  return null;
}

export async function runCodexExecProcess({
  prompt,
  sessionMode = 'ephemeral',
  sandbox = 'read-only',
  cwd,
  codexSessionId = null,
  model = null,
  timeoutMs = DEFAULT_ASK_CODEX_TIMEOUT_SEC * 1000,
  codexCli,
  codexHome,
  codexSqliteHome,
  env = process.env,
  platform = process.platform,
  home = homedir(),
  signal,
  spawnFn = spawn
}) {
  const startedAt = performance.now();
  const resolvedCli = typeof codexCli === 'object' && codexCli?.file
    ? codexCli
    : resolveCodexCliCommand({ codexCli, env, platform, home });

  if (!resolvedCli) {
    return {
      ok: false,
      status: 'failed',
      response: null,
      codexSessionId: codexSessionId || null,
      exitCode: null,
      error: 'Codex CLI executable not found on this host.',
      durationMs: Math.max(0, Math.round(performance.now() - startedAt))
    };
  }

  const tempLastMsgFile = resolve(tmpdir(), `agy-codex-ask-${randomUUID()}.last.txt`);
  const invocation = buildCodexExecInvocation({
    resolvedCli,
    sessionMode,
    sandbox,
    cwd,
    codexSessionId,
    model,
    tempLastMsgFile,
    env,
    codexHome,
    codexSqliteHome
  });

  let timedOut = false;
  let aborted = false;
  let discoveredSessionId = null;
  let lastJsonlAssistantText = null;
  let lastJsonlError = null;
  let nonJsonStdout = '';
  let stderrTail = '';

  try {
    const exitOutcome = await new Promise(resolvePromise => {
      let settled = false;
      let timer = null;
      const onAbort = () => {
        aborted = true;
        killChildTree(child, platform);
      };

      const finish = res => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (signal) {
          try { signal.removeEventListener('abort', onAbort); } catch {}
        }
        resolvePromise(res);
      };

      let child;
      try {
        if (platform === 'win32' && /\.(?:cmd|bat)$/i.test(invocation.file)) {
          const sysRoot = invocation.env?.SystemRoot || process.env.SystemRoot || 'C:\\Windows';
          const comSpec = invocation.env?.ComSpec
            || invocation.env?.COMSPEC
            || process.env.ComSpec
            || `${sysRoot}\\System32\\cmd.exe`;
          const cmdLine = [invocation.file, ...invocation.args].map(formatWinCmdExecArg).join(' ');
          child = spawnFn(comSpec, ['/d', '/s', '/c', `"${cmdLine}"`], {
            cwd: invocation.cwd,
            env: invocation.env,
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true,
            windowsVerbatimArguments: true
          });
        } else {
          child = spawnFn(invocation.file, invocation.args, {
            cwd: invocation.cwd,
            env: invocation.env,
            stdio: ['pipe', 'pipe', 'pipe'],
            windowsHide: true
          });
        }
      } catch (err) {
        finish({ spawnError: err, code: null, procSignal: null });
        return;
      }

      if (signal) {
        if (signal.aborted) {
          onAbort();
        } else {
          signal.addEventListener('abort', onAbort, { once: true });
        }
      }

      timer = setTimeout(() => {
        timedOut = true;
        killChildTree(child, platform);
        // Safety net in case an inherited handle delays 'close' after SIGKILL
        const forceCloseTimer = setTimeout(() => {
          finish({ spawnError: null, code: null, procSignal: 'SIGKILL' });
        }, 1500);
        forceCloseTimer.unref?.();
      }, timeoutMs);
      timer.unref?.();

      let outBuf = '';
      const processStdoutLine = line => {
        if (!line.trim()) return;
        const parsed = extractCodexJsonlEventInfo(line);
        if (parsed) {
          if (parsed.sessionId) discoveredSessionId = parsed.sessionId;
          if (parsed.assistantText) lastJsonlAssistantText = parsed.assistantText;
          if (parsed.errorMessage) lastJsonlError = parsed.errorMessage;
        } else if (nonJsonStdout.length < MAX_RAW_STDOUT_FALLBACK_CHARS) {
          nonJsonStdout += `${line}\n`;
        }
      };

      child.stdout?.setEncoding?.('utf8');
      child.stdout?.on?.('data', chunk => {
        outBuf += chunk;
        const lines = outBuf.split(/\r?\n/);
        outBuf = lines.pop() ?? '';
        for (const l of lines) {
          processStdoutLine(l);
        }
      });

      child.stderr?.setEncoding?.('utf8');
      child.stderr?.on?.('data', chunk => {
        stderrTail += chunk;
        if (stderrTail.length > MAX_STDERR_CAPTURE_CHARS) {
          stderrTail = stderrTail.slice(-MAX_STDERR_CAPTURE_CHARS);
        }
      });

      child.stdin?.on?.('error', () => {});
      try {
        child.stdin?.write?.(String(prompt ?? ''), 'utf8');
        child.stdin?.end?.();
      } catch {}

      child.once('error', err => {
        finish({ spawnError: err, code: null, procSignal: null });
      });

      child.once('close', (code, procSignal) => {
        if (outBuf.trim()) {
          processStdoutLine(outBuf);
          outBuf = '';
        }
        finish({ spawnError: null, code, procSignal });
      });
    });

    const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
    let fileLastMessage = '';
    if (existsSync(tempLastMsgFile)) {
      try {
        fileLastMessage = readFileSync(tempLastMsgFile, 'utf8');
      } catch {}
    }

    const bestResponse = fileLastMessage.trim()
      ? fileLastMessage
      : (lastJsonlAssistantText || (exitOutcome.code === 0 && nonJsonStdout.trim() ? nonJsonStdout.trimEnd() : null));

    const effectiveSessionId = discoveredSessionId || codexSessionId || null;

    if (timedOut) {
      const timeoutSec = Math.round(timeoutMs / 1000);
      return {
        ok: false,
        status: 'timed_out',
        response: bestResponse || null,
        codexSessionId: effectiveSessionId,
        exitCode: exitOutcome.code,
        error: `codex exec timed out after ${timeoutSec}s and child process was terminated.`,
        durationMs
      };
    }

    if (aborted) {
      return {
        ok: false,
        status: 'failed',
        response: bestResponse || null,
        codexSessionId: effectiveSessionId,
        exitCode: exitOutcome.code,
        error: 'codex exec cancelled by caller.',
        durationMs
      };
    }

    if (exitOutcome.spawnError) {
      const errCode = exitOutcome.spawnError?.code;
      return {
        ok: false,
        status: 'failed',
        response: null,
        codexSessionId: effectiveSessionId,
        exitCode: null,
        error: errCode === 'ENOENT'
          ? 'Codex CLI executable not found on this host.'
          : `Unable to launch codex exec (${errCode || exitOutcome.spawnError?.message || exitOutcome.spawnError}).`,
        durationMs
      };
    }

    if (exitOutcome.code !== 0) {
      const errDetail = (lastJsonlError || stderrTail.trim() || nonJsonStdout.trim() || `exit code ${exitOutcome.code}`).slice(0, 600);
      return {
        ok: false,
        status: 'failed',
        response: bestResponse || null,
        codexSessionId: effectiveSessionId,
        exitCode: exitOutcome.code,
        error: `codex exec failed (${errDetail})`,
        durationMs
      };
    }

    return {
      ok: true,
      status: 'done',
      response: bestResponse ?? '',
      codexSessionId: effectiveSessionId,
      exitCode: 0,
      error: null,
      durationMs
    };
  } finally {
    if (existsSync(tempLastMsgFile)) {
      try { unlinkSync(tempLastMsgFile); } catch {}
    }
  }
}
