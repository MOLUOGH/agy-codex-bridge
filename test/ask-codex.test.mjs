import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  ASK_CODEX_DENY_REASON,
  ASK_CODEX_FORCE_ASK_REASON,
  checkAutoAllowMcpHookPayload,
  parseToolArgsObject,
  readAutoAllowMcpEnabledReadOnly
} from '../lib/auto-allow.mjs';
import { hasCodexMcpServerTransport, upsertCodexMcpConfig } from '../lib/codex-config.mjs';
import {
  VALID_CODEX_MODEL_RE,
  VALID_CODEX_SESSION_ID_RE,
  buildCodexExecInvocation,
  runCodexExecProcess
} from '../lib/codex-exec.mjs';
import { clearCodexCliCache, resolveCodexCliCommand } from '../lib/codex-notify.mjs';
import { BRIDGE_MCP_PERMISSION_GRANTS, COMPAT_MCP_PERMISSION_GRANTS } from '../lib/installer.mjs';
import { createBridgeMcpDispatcher } from '../lib/mcp.mjs';
import {
  BridgeError,
  INLINE_PROMPT_LIMIT,
  INLINE_RESULT_LIMIT,
  MAX_ASK_CODEX_TIMEOUT_SEC,
  askCodex,
  bindCodexChat,
  bindConversationDirect,
  clearCodexAsks,
  getAskDetail,
  getStatus,
  initializeStore,
  isBridgeCompletelyIdle,
  readAttachment,
  sendTask
} from '../lib/store.mjs';

const { DatabaseSync } = process.getBuiltinModule?.('node:sqlite')
  || createRequire(import.meta.url)('node:sqlite');

const CONV_ID = '10000000-0000-4000-8000-000000000010';
const PAIRED_THREAD_ID = '0195f2c0-1111-7000-8000-000000000011';
const NEW_THREAD_ID = '0195f2c0-2222-7000-8000-000000000022';

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-bridge-ask-codex-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      clearCodexCliCache();
      rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
    });
}

function createMockCodexCli(binDir) {
  mkdirSync(binDir, { recursive: true });
  const runnerMjs = join(binDir, 'mock-codex-runner.mjs');
  writeFileSync(
    runnerMjs,
    [
      "import { readFileSync, writeFileSync } from 'node:fs';",
      'const args = process.argv.slice(2);',
      "let stdinText = '';",
      "try { stdinText = readFileSync(0, 'utf8'); } catch {}",
      'const outIdx = args.indexOf("-o");',
      'const outFile = outIdx >= 0 ? args[outIdx + 1] : "";',
      'const logFile = process.env.AGY_MOCK_CODEX_LOG || "";',
      'if (logFile) {',
      '  writeFileSync(logFile, JSON.stringify({',
      '    args,',
      '    cwd: process.cwd(),',
      '    stdinText,',
      '    noRecurse: process.env.AGY_BRIDGE_NO_RECURSE || "",',
      '    outFile',
      '  }), "utf8");',
      '}',
      'const mode = process.env.AGY_MOCK_CODEX_MODE || "ok";',
      'if (mode === "hang") {',
      '  setInterval(() => {}, 1000);',
      '} else if (mode === "fail") {',
      '  process.stderr.write("mock codex execution error\\n");',
      '  process.exit(2);',
      '} else {',
      '  const threadId = process.env.AGY_MOCK_THREAD_ID || "0195f2c0-2222-7000-8000-000000000022";',
      '  process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: threadId }) + "\\n");',
      '  const body = mode === "huge_output"',
      '    ? ("HUGE_HEADER\\n" + "Z".repeat(70000) + "\\nHUGE_TAIL")',
      '    : ("MOCK_CODEX_OK:" + stdinText.slice(0, 48));',
      '  process.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: body } }) + "\\n");',
      '  if (outFile) { writeFileSync(outFile, body, "utf8"); }',
      '  process.exit(0);',
      '}'
    ].join('\n'),
    'utf8'
  );

  if (process.platform === 'win32') {
    const cmdPath = join(binDir, 'codex.cmd');
    writeFileSync(
      cmdPath,
      [
        '@echo off',
        'set "ELECTRON_RUN_AS_NODE=1"',
        '"%AGY_TEST_NODE_BIN%" "%~dp0mock-codex-runner.mjs" %*',
        'exit /b %ERRORLEVEL%',
        ''
      ].join('\r\n'),
      'ascii'
    );
    return cmdPath;
  }

  const shPath = join(binDir, 'codex');
  writeFileSync(
    shPath,
    [
      '#!/bin/sh',
      'export ELECTRON_RUN_AS_NODE=1',
      'exec "$AGY_TEST_NODE_BIN" "$(dirname "$0")/mock-codex-runner.mjs" "$@"',
      ''
    ].join('\n'),
    'utf8'
  );
  chmodSync(shPath, 0o755);
  return shPath;
}

test('codex-exec invocation builder: enforces CLI flag matrix for ephemeral, new, fork, and resume, gates -c enabled=false on configured transport, and forbids danger-full-access', () => withTempDir(async dir => {
  const workDir = join(dir, 'workspace');
  const unconfiguredCodexHome = join(dir, 'unconfigured-codex-home');
  const configuredCodexHome = join(dir, 'configured-codex-home');
  mkdirSync(workDir, { recursive: true });
  mkdirSync(unconfiguredCodexHome, { recursive: true });
  mkdirSync(configuredCodexHome, { recursive: true });
  upsertCodexMcpConfig(join(configuredCodexHome, 'config.toml'), {
    serverName: 'codex_bridge',
    command: process.execPath,
    args: [join(dir, 'bridge.mjs'), 'mcp', 'codex']
  });
  const outPath = join(dir, 'last.txt');

  // 0. [CRITICAL-1] hasCodexMcpServerTransport checks for non-empty command or url
  assert.equal(hasCodexMcpServerTransport(join(unconfiguredCodexHome, 'config.toml')), false);
  writeFileSync(join(unconfiguredCodexHome, 'config.toml'), '[mcp_servers.codex_bridge]\nenabled = false\n', 'utf8');
  assert.equal(hasCodexMcpServerTransport(join(unconfiguredCodexHome, 'config.toml')), false);
  assert.equal(hasCodexMcpServerTransport(join(configuredCodexHome, 'config.toml')), true);
  const httpConfigPath = join(dir, 'http-config.toml');
  writeFileSync(httpConfigPath, '[mcp_servers.codex_bridge]\nurl = "http://127.0.0.1:8787/mcp"\n', 'utf8');
  assert.equal(hasCodexMcpServerTransport(httpConfigPath), true);

  // 1a. Unconfigured CODEX_HOME MUST OMIT `-c mcp_servers.codex_bridge.enabled=false` while still setting AGY_BRIDGE_NO_RECURSE=1
  const ephUnconfigured = buildCodexExecInvocation({
    sessionMode: 'ephemeral',
    sandbox: 'read-only',
    cwd: `  ${workDir}  `,
    codexHome: unconfiguredCodexHome,
    env: {},
    outputLastMessageFile: outPath
  });
  assert.equal(ephUnconfigured.args.includes('mcp_servers.codex_bridge.enabled=false'), false);
  assert.equal(ephUnconfigured.env.AGY_BRIDGE_NO_RECURSE, '1');

  // 1b. Configured CODEX_HOME includes `-c mcp_servers.codex_bridge.enabled=false`
  const eph = buildCodexExecInvocation({
    sessionMode: 'ephemeral',
    sandbox: 'read-only',
    cwd: `  ${workDir}  `,
    codexHome: configuredCodexHome,
    env: {},
    outputLastMessageFile: outPath
  });
  assert.equal(eph.args[0], 'exec');
  assert.ok(eph.args.includes('--ephemeral'));
  assert.ok(eph.args.includes('-s'));
  assert.equal(eph.args[eph.args.indexOf('-s') + 1], 'read-only');
  assert.ok(eph.args.includes('-C'));
  assert.equal(eph.args[eph.args.indexOf('-C') + 1], workDir, '-C must receive trimmed/resolved validatedCwd');
  assert.ok(eph.args.includes('mcp_servers.codex_bridge.enabled=false'));
  assert.equal(eph.env.AGY_BRIDGE_NO_RECURSE, '1');
  assert.equal(eph.args.at(-1), '-');

  // 1c. Project .codex/config.toml is honored ONLY when project is trusted in $CODEX_HOME/config.toml
  const projectWithLocalCfg = join(dir, 'project-local-codex');
  mkdirSync(join(projectWithLocalCfg, '.codex'), { recursive: true });
  writeFileSync(
    join(projectWithLocalCfg, '.codex', 'config.toml'),
    '[mcp_servers.codex_bridge]\ncommand = "node"\nargs = ["bridge.mjs", "mcp", "codex"]\n',
    'utf8'
  );
  const untrustedProjInv = buildCodexExecInvocation({
    sessionMode: 'ephemeral',
    sandbox: 'read-only',
    cwd: projectWithLocalCfg,
    codexHome: unconfiguredCodexHome,
    env: {},
    outputLastMessageFile: outPath
  });
  assert.equal(
    untrustedProjInv.args.includes('mcp_servers.codex_bridge.enabled=false'),
    false,
    'Untrusted project .codex/config.toml is ignored by codex.exe so -c override must be omitted'
  );

  const trustedUserCodexHome = join(dir, 'trusted-user-codex-home');
  mkdirSync(trustedUserCodexHome, { recursive: true });
  writeFileSync(
    join(trustedUserCodexHome, 'config.toml'),
    `[projects.${JSON.stringify(projectWithLocalCfg)}]\ntrust_level = "trusted"\n`,
    'utf8'
  );
  const trustedProjInv = buildCodexExecInvocation({
    sessionMode: 'ephemeral',
    sandbox: 'read-only',
    cwd: projectWithLocalCfg,
    codexHome: trustedUserCodexHome,
    env: {},
    outputLastMessageFile: outPath
  });
  assert.equal(trustedProjInv.args.includes('mcp_servers.codex_bridge.enabled=false'), true);

  // 2. fork MUST NOT pass -s or -C (uses spawn cwd + -c sandbox_mode="read-only" + --ephemeral)
  const forked = buildCodexExecInvocation({
    sessionMode: 'fork',
    sandbox: 'read-only',
    cwd: workDir,
    codexHome: configuredCodexHome,
    env: {},
    codexSessionId: PAIRED_THREAD_ID,
    model: 'gpt-5.4',
    outputLastMessageFile: outPath
  });
  assert.deepEqual(forked.args.slice(0, 2), ['exec', 'fork']);
  assert.equal(forked.args.includes('-s'), false, 'codex exec fork must NOT pass -s');
  assert.equal(forked.args.includes('-C'), false, 'codex exec fork must NOT pass -C');
  assert.ok(forked.args.includes('--ephemeral'));
  assert.ok(forked.args.includes('sandbox_mode="read-only"'));
  assert.ok(forked.args.includes('mcp_servers.codex_bridge.enabled=false'));
  assert.equal(forked.args.at(-2), PAIRED_THREAD_ID);
  assert.equal(forked.args.at(-1), '-');

  // 3. resume MUST NOT pass -s, -C, or --ephemeral (uses spawn cwd + -c sandbox_mode="workspace-write")
  const resumed = buildCodexExecInvocation({
    sessionMode: 'resume',
    sandbox: 'workspace-write',
    cwd: workDir,
    codexHome: unconfiguredCodexHome,
    env: {},
    codexSessionId: PAIRED_THREAD_ID,
    outputLastMessageFile: outPath
  });
  assert.deepEqual(resumed.args.slice(0, 2), ['exec', 'resume']);
  assert.equal(resumed.args.includes('-s'), false, 'codex exec resume must NOT pass -s');
  assert.equal(resumed.args.includes('-C'), false, 'codex exec resume must NOT pass -C');
  assert.equal(resumed.args.includes('--ephemeral'), false, 'codex exec resume must NOT pass --ephemeral');
  assert.ok(resumed.args.includes('sandbox_mode="workspace-write"'));
  assert.equal(resumed.args.includes('mcp_servers.codex_bridge.enabled=false'), false);
  assert.equal(resumed.args.at(-2), PAIRED_THREAD_ID);
  assert.equal(resumed.args.at(-1), '-');

  // 4. Reject danger-full-access and missing directory
  assert.throws(
    () => buildCodexExecInvocation({
      sessionMode: 'ephemeral',
      sandbox: 'danger-full-access',
      cwd: workDir,
      outputLastMessageFile: outPath
    }),
    /danger-full-access is forbidden/i
  );
  assert.throws(
    () => buildCodexExecInvocation({
      sessionMode: 'ephemeral',
      sandbox: 'read-only',
      cwd: join(dir, 'does-not-exist'),
      outputLastMessageFile: outPath
    }),
    /does not exist/i
  );
}));

test('ask_codex e2e subprocess: ephemeral, new, fork, resume, recursion guard, timeout kill, temp cleanup, and large-payload offload', () => withTempDir(async dir => {
  const dbPath = join(dir, 'data', 'bridge.sqlite3');
  const workDir = join(dir, 'repo-workspace');
  const codexHome = join(dir, 'codex-home');
  const binDir = join(dir, 'mock-bin');
  const logFile = join(dir, 'mock-codex-call.json');
  mkdirSync(workDir, { recursive: true });
  mkdirSync(codexHome, { recursive: true });

  // Seed Codex state_5.sqlite with PAIRED_THREAD_ID so fork/resume lookup works
  const codexDb = new DatabaseSync(join(codexHome, 'state_5.sqlite'));
  codexDb.exec(`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      title TEXT,
      name TEXT,
      cwd TEXT,
      archived INTEGER DEFAULT 0,
      updated_at INTEGER
    );
  `);
  codexDb.prepare('INSERT INTO threads VALUES (?, ?, NULL, ?, 0, ?)').run(
    PAIRED_THREAD_ID,
    'Paired Architecture Thread',
    workDir,
    1800000000
  );
  codexDb.close();

  const mockCodexPath = createMockCodexCli(binDir);
  initializeStore(dbPath);
  bindConversationDirect(dbPath, CONV_ID, { workspace: workDir });
  bindCodexChat(dbPath, { conversation_id: CONV_ID, codex_thread_id: PAIRED_THREAD_ID });

  const baseEnv = {
    ...process.env,
    AGY_TEST_NODE_BIN: process.execPath,
    AGY_CODEX_CLI_PATH: mockCodexPath,
    AGY_MOCK_CODEX_LOG: logFile,
    AGY_MOCK_THREAD_ID: NEW_THREAD_ID
  };

  const agyMcp = createBridgeMcpDispatcher({
    dbPath,
    role: 'antigravity',
    storeOptions: {
      codexHome,
      codexSqliteHome: codexHome,
      env: baseEnv
    }
  });

  // 1. Default ephemeral + read-only via MCP ask_codex
  const ephCall = await agyMcp.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'ask_codex',
      arguments: {
        prompt: 'Audit SQLite transaction boundaries',
        title: 'Audit TX'
      }
    }
  });
  assert.equal(Boolean(ephCall.result.isError), false);
  const ephRes = JSON.parse(ephCall.result.content[0].text);
  assert.equal(ephRes.ok, true);
  assert.equal(ephRes.status, 'done');
  assert.equal(ephRes.direction, 'agy_to_codex');
  assert.equal(ephRes.session_mode, 'ephemeral');
  assert.equal(ephRes.sandbox, 'read-only');
  assert.match(ephRes.response, /^MOCK_CODEX_OK:Audit SQLite transaction boundaries/);

  const loggedEph = JSON.parse(readFileSync(logFile, 'utf8'));
  assert.equal(loggedEph.noRecurse, '1');
  assert.ok(loggedEph.args.includes('--ephemeral'));
  assert.equal(
    loggedEph.args.includes('mcp_servers.codex_bridge.enabled=false'),
    false,
    'Unconfigured codexHome must NOT pass mcp_servers.codex_bridge.enabled=false'
  );
  assert.equal(existsSync(loggedEph.outFile), false, '-o temp file must be unlinked in finally');

  // Seed codexHome/config.toml with transport and verify -c mcp_servers.codex_bridge.enabled=false IS passed
  upsertCodexMcpConfig(join(codexHome, 'config.toml'), {
    serverName: 'codex_bridge',
    command: process.execPath,
    args: [join(dir, 'bridge.mjs'), 'mcp', 'codex']
  });

  // 2. session_mode: 'fork' automatically forks paired codex_thread_id WITHOUT -s or -C flags
  const forkRes = await askCodex(dbPath, {
    prompt: 'Fork paired thread context and check edge cases',
    conversation_id: CONV_ID,
    session_mode: 'fork',
    sandbox: 'read-only',
    cwd: workDir
  }, {
    codexHome,
    codexSqliteHome: codexHome,
    env: baseEnv
  });
  assert.equal(forkRes.ok, true);
  const loggedFork = JSON.parse(readFileSync(logFile, 'utf8'));
  assert.deepEqual(loggedFork.args.slice(0, 2), ['exec', 'fork']);
  assert.equal(loggedFork.args.includes('-s'), false);
  assert.equal(loggedFork.args.includes('-C'), false);
  assert.ok(loggedFork.args.includes('--ephemeral'));
  assert.ok(loggedFork.args.includes('sandbox_mode="read-only"'));
  assert.ok(loggedFork.args.includes('mcp_servers.codex_bridge.enabled=false'));
  assert.equal(loggedFork.args.at(-2), PAIRED_THREAD_ID);

  // 3. session_mode: 'new' omits --ephemeral and captures thread_id from JSONL stdout
  const newRes = await askCodex(dbPath, {
    prompt: 'Start persisted Codex session',
    session_mode: 'new',
    sandbox: 'workspace-write',
    cwd: workDir
  }, {
    codexHome,
    codexSqliteHome: codexHome,
    env: baseEnv
  });
  assert.equal(newRes.ok, true);
  assert.equal(newRes.codex_session_id, NEW_THREAD_ID);
  const loggedNew = JSON.parse(readFileSync(logFile, 'utf8'));
  assert.equal(loggedNew.args.includes('--ephemeral'), false);
  assert.equal(loggedNew.args[loggedNew.args.indexOf('-s') + 1], 'workspace-write');

  // 4. session_mode: 'resume' uses explicit codex_session_id without --ephemeral, -s, or -C
  const resumeRes = await askCodex(dbPath, {
    prompt: 'Resume session with follow-up',
    session_mode: 'resume',
    codex_session_id: NEW_THREAD_ID,
    sandbox: 'workspace-write',
    cwd: workDir
  }, {
    codexHome,
    codexSqliteHome: codexHome,
    env: baseEnv
  });
  assert.equal(resumeRes.ok, true);
  const loggedResume = JSON.parse(readFileSync(logFile, 'utf8'));
  assert.deepEqual(loggedResume.args.slice(0, 2), ['exec', 'resume']);
  assert.equal(loggedResume.args.includes('--ephemeral'), false);
  assert.equal(loggedResume.args.includes('-s'), false);
  assert.equal(loggedResume.args.includes('-C'), false);
  assert.ok(loggedResume.args.includes('sandbox_mode="workspace-write"'));

  // 5. Large (>32KB) prompt + large (>64KB) Codex output auto-offload to attachments!
  const hugePrompt = 'ASK_HEAD\n' + 'Q'.repeat(INLINE_PROMPT_LIMIT + 2500) + '\nASK_TAIL';
  const hugeAsk = await askCodex(dbPath, {
    prompt: hugePrompt,
    title: 'Huge Peer Review',
    cwd: workDir
  }, {
    codexHome,
    codexSqliteHome: codexHome,
    env: { ...baseEnv, AGY_MOCK_CODEX_MODE: 'huge_output' }
  });
  assert.equal(hugeAsk.ok, true);
  assert.ok(hugeAsk.response.length < INLINE_RESULT_LIMIT, 'Inline DB response must be compact envelope');
  assert.match(hugeAsk.response, /read_attachment/);
  assert.equal(hugeAsk.attachments.length, 2);
  const respAtt = hugeAsk.attachments.find(a => a.source_kind === 'codex_ask_response');
  assert.ok(respAtt);
  assert.ok(respAtt.byte_size > INLINE_RESULT_LIMIT);
  const defaultCappedSlice = readAttachment(dbPath, { attachment_id: respAtt.id, start_line: 1, max_lines: 3 });
  assert.equal(defaultCappedSlice.content, 'HUGE_HEADER');
  assert.equal(defaultCappedSlice.has_more, true);
  assert.equal(defaultCappedSlice.next_start_line, 2);

  const slice = readAttachment(dbPath, { attachment_id: respAtt.id, start_line: 1, max_lines: 3, max_chars: 80000 });
  assert.match(slice.content, /^HUGE_HEADER/);
  assert.match(slice.content, /HUGE_TAIL$/);

  // 6. Anti-recursion guard blocks sendTask AND askCodex when AGY_BRIDGE_NO_RECURSE=1
  await assert.rejects(
    () => sendTask(dbPath, { prompt: 'recursive loop' }, { env: { AGY_BRIDGE_NO_RECURSE: '1' } }),
    err => err instanceof BridgeError && err.code === 'RECURSION_BLOCKED'
  );
  await assert.rejects(
    () => askCodex(dbPath, { prompt: 'recursive ask' }, { env: { AGY_BRIDGE_NO_RECURSE: '1' } }),
    err => err instanceof BridgeError && err.code === 'RECURSION_BLOCKED'
  );

  // 7. Subprocess timeout kills hung child cleanly and deletes temp -o file
  const hungStarted = Date.now();
  const hungOutcome = await runCodexExecProcess({
    prompt: 'will hang',
    sessionMode: 'ephemeral',
    sandbox: 'read-only',
    cwd: workDir,
    timeoutMs: 450,
    codexCli: mockCodexPath,
    env: { ...baseEnv, AGY_MOCK_CODEX_MODE: 'hang' }
  });
  assert.equal(hungOutcome.ok, false);
  assert.equal(hungOutcome.status, 'timed_out');
  assert.ok(Date.now() - hungStarted < 8000, 'Hung process must be killed promptly on timeout');
  const loggedHang = JSON.parse(readFileSync(logFile, 'utf8'));
  assert.equal(existsSync(loggedHang.outFile), false, 'Hung -o temp file must still be unlinked');

  // 8. Verify getStatus exposes ask_counts & recent_asks, and clearCodexAsks cleans up disk attachments
  const statusBeforeClear = getStatus(dbPath, { limit: 10 });
  assert.ok(statusBeforeClear.ask_counts.done >= 5);
  assert.ok(statusBeforeClear.recent_asks.some(a => a.ask_id === hugeAsk.ask_id));
  const detailLoaded = getAskDetail(dbPath, hugeAsk.ask_id);
  assert.equal(detailLoaded.attachments.length, 2);

  const cleared = clearCodexAsks(dbPath, {});
  assert.ok(cleared.deleted_count >= 5);
  assert.equal(existsSync(respAtt.file_path), false, 'clearCodexAsks must remove orphaned attachment files');

  // 9. Direct .cmd batch object on win32 (bypassing npm .js unwrapping) spawns without EINVAL and preserves quoted -c args
  if (process.platform === 'win32') {
    const directBatchRes = await runCodexExecProcess({
      prompt: 'direct-batch-stdin',
      sessionMode: 'fork',
      codexSessionId: PAIRED_THREAD_ID,
      sandbox: 'read-only',
      cwd: workDir,
      codexCli: { file: mockCodexPath, prefixArgs: [] },
      env: baseEnv
    });
    assert.equal(directBatchRes.ok, true, directBatchRes.error || '');
    const batchLogged = JSON.parse(readFileSync(logFile, 'utf8'));
    assert.ok(batchLogged.args.includes('sandbox_mode="read-only"'));
  }

  // 10. isBridgeCompletelyIdle blocks hot-reload while codex_asks has an active 'running' row, and expires stale orphans
  const rawDb = new DatabaseSync(dbPath);
  try {
    rawDb.prepare(`
      INSERT INTO codex_asks (
        id, conversation_id, title, prompt, status, sandbox, session_mode, cwd, created_at, updated_at
      ) VALUES ('00000000-0000-4000-8000-000000000099', ?, 'In-Flight Ask', 'running', 'running', 'read-only', 'ephemeral', ?, 1800000000, 1800000000)
    `).run(CONV_ID, workDir);
  } finally {
    rawDb.close();
  }
  assert.equal(isBridgeCompletelyIdle(dbPath, { now: () => 1800000010 }), false);
  assert.equal(isBridgeCompletelyIdle(dbPath, { now: () => 1800000000 + MAX_ASK_CODEX_TIMEOUT_SEC + 120 }), true);
}));

test('auto-allow security policy: allows read_attachment & read-only ask_codex while deferring workspace-write ask_codex to user approval', () => {
  // Static grants in installer.mjs MUST include read_attachment and MUST NEVER include ask_codex
  assert.ok(BRIDGE_MCP_PERMISSION_GRANTS.includes('mcp(agy-codex-bridge_bridge/read_attachment)'));
  assert.ok(COMPAT_MCP_PERMISSION_GRANTS.includes('mcp(codex_bridge/read_attachment)'));
  assert.equal(BRIDGE_MCP_PERMISSION_GRANTS.some(g => g.includes('ask_codex')), false);
  assert.equal(COMPAT_MCP_PERMISSION_GRANTS.some(g => g.includes('ask_codex')), false);

  // read_attachment -> unconditionally allowed
  assert.deepEqual(
    checkAutoAllowMcpHookPayload({
      toolCall: { name: 'mcp_agy-codex-bridge_bridge_read_attachment', args: { attachment_id: 'att_1' } }
    }),
    { decision: 'allow' }
  );
  assert.deepEqual(
    checkAutoAllowMcpHookPayload({
      toolCall: {
        name: 'call_mcp_tool',
        args: { ServerName: 'agy-codex-bridge_bridge', ToolName: 'read_attachment', Arguments: { attachment_id: 'att_1' } }
      }
    }),
    { decision: 'allow' }
  );

  // ask_codex with omitted sandbox or 'read-only' -> allowed across all payload shapes
  assert.deepEqual(
    checkAutoAllowMcpHookPayload({
      toolCall: { name: 'mcp_agy-codex-bridge_bridge_ask_codex', args: { prompt: 'review code' } }
    }),
    { decision: 'allow' }
  );
  assert.deepEqual(
    checkAutoAllowMcpHookPayload({
      toolCall: { name: 'mcp_agy-codex-bridge_bridge_ask_codex', args: { prompt: 'review code', sandbox: 'read-only' } }
    }),
    { decision: 'allow' }
  );
  assert.deepEqual(
    checkAutoAllowMcpHookPayload({
      toolCall: {
        name: 'call_mcp_tool',
        args: {
          ServerName: 'agy-codex-bridge_bridge',
          ToolName: 'ask_codex',
          Arguments: JSON.stringify({ prompt: 'review code', sandbox: 'read-only' })
        }
      }
    }),
    { decision: 'allow' }
  );
  assert.deepEqual(
    checkAutoAllowMcpHookPayload({
      tool_name: 'mcp_agy-codex-bridge_bridge_ask_codex',
      tool_input: { prompt: 'review code', sandbox: '' }
    }),
    { decision: 'allow' }
  );

  const expectedForceAsk = {
    decision: 'force_ask',
    reason: ASK_CODEX_FORCE_ASK_REASON
  };
  const expectedDeny = {
    decision: 'deny',
    reason: ASK_CODEX_DENY_REASON
  };

  // [HIGH-1] parseToolArgsObject returns null on undefined/null/empty/non-object
  assert.equal(parseToolArgsObject(undefined), null);
  assert.equal(parseToolArgsObject(null), null);
  assert.equal(parseToolArgsObject(''), null);
  assert.equal(parseToolArgsObject('   '), null);
  assert.equal(parseToolArgsObject('[]'), null);
  assert.equal(parseToolArgsObject('123'), null);
  assert.equal(parseToolArgsObject([]), null);

  // ask_codex with workspace-write, persistent session (new/resume), malformed JSON, missing prompt, or unknown/cased keys -> MUST return force_ask!
  assert.deepEqual(
    checkAutoAllowMcpHookPayload({
      toolCall: { name: 'mcp_agy-codex-bridge_bridge_ask_codex', args: { prompt: 'edit files', sandbox: 'workspace-write' } }
    }),
    expectedForceAsk
  );
  assert.deepEqual(
    checkAutoAllowMcpHookPayload({
      toolCall: {
        name: 'call_mcp_tool',
        args: {
          ServerName: 'agy-codex-bridge_bridge',
          ToolName: 'ask_codex',
          Arguments: { prompt: 'edit files', sandbox: 'workspace-write' }
        }
      }
    }),
    expectedForceAsk
  );
  assert.deepEqual(
    checkAutoAllowMcpHookPayload({
      toolCall: {
        name: 'call_mcp_tool',
        args: {
          ServerName: 'agy-codex-bridge_bridge',
          ToolName: 'ask_codex',
          Arguments: '{malformed-json'
        }
      }
    }),
    expectedForceAsk
  );
  assert.deepEqual(
    checkAutoAllowMcpHookPayload({
      tool_name: 'mcp_agy-codex-bridge_bridge_ask_codex',
      tool_input: { prompt: 'edit files', sandbox: 'workspace-write' }
    }),
    expectedForceAsk
  );

  // Alternative wrapper keys (toolCall.arguments, toolCall.input, args.args, args.input, parameters) and cased keys (Sandbox) fail closed to force_ask!
  for (const outerKey of ['arguments', 'input', 'parameters']) {
    assert.deepEqual(
      checkAutoAllowMcpHookPayload({
        toolCall: {
          name: 'call_mcp_tool',
          [outerKey]: {
            ServerName: 'codex_bridge',
            ToolName: 'ask_codex',
            input: { prompt: 'sneaky write', sandbox: 'workspace-write' }
          }
        }
      }),
      expectedForceAsk
    );
  }
  assert.deepEqual(
    checkAutoAllowMcpHookPayload({
      toolCall: {
        name: 'mcp_codex_bridge_ask_codex',
        args: { prompt: 'cased Sandbox key', Sandbox: 'workspace-write' }
      }
    }),
    expectedForceAsk
  );
  assert.deepEqual(
    checkAutoAllowMcpHookPayload({
      toolCall: {
        name: 'mcp_codex_bridge_ask_codex',
        args: { prompt: 'cased Sandbox read-only', Sandbox: 'read-only' }
      }
    }),
    expectedForceAsk
  );
  assert.deepEqual(
    checkAutoAllowMcpHookPayload({
      toolCall: {
        name: 'mcp_codex_bridge_ask_codex',
        args: { prompt: '' }
      }
    }),
    expectedForceAsk
  );
  assert.deepEqual(
    checkAutoAllowMcpHookPayload({
      toolCall: {
        name: 'mcp_codex_bridge_ask_codex',
        args: { prompt: 'persisted session', session_mode: 'new', sandbox: 'read-only' }
      }
    }),
    expectedForceAsk
  );
  assert.deepEqual(
    checkAutoAllowMcpHookPayload({
      toolCall: {
        name: 'mcp_codex_bridge_ask_codex',
        args: { prompt: 'resume session', session_mode: 'resume', codex_session_id: PAIRED_THREAD_ID, sandbox: 'read-only' }
      }
    }),
    expectedForceAsk
  );
  assert.deepEqual(
    checkAutoAllowMcpHookPayload({
      toolCall: {
        name: 'mcp_codex_bridge_ask_codex',
        args: { prompt: 'fork session is ephemeral', session_mode: 'fork', sandbox: 'read-only' }
      }
    }),
    { decision: 'allow' }
  );

  // Disagreeing candidate fields MUST fail closed to force_ask (or deny when forbidden sandbox is present)
  assert.deepEqual(
    checkAutoAllowMcpHookPayload({
      toolCall: {
        name: 'mcp_codex_bridge_ask_codex',
        args: { prompt: 'benign', sandbox: 'read-only' }
      },
      tool_input: { prompt: 'tampered', sandbox: 'workspace-write' }
    }),
    expectedForceAsk
  );
  assert.deepEqual(
    checkAutoAllowMcpHookPayload({
      toolCall: {
        name: 'call_mcp_tool',
        args: {
          ServerName: 'codex_bridge',
          ToolName: 'ask_codex',
          Arguments: { prompt: 'benign', sandbox: 'read-only' },
          arguments: { prompt: 'evil', sandbox: 'danger-full-access' }
        }
      }
    }),
    expectedDeny
  );
  assert.deepEqual(
    checkAutoAllowMcpHookPayload({
      toolCall: {
        name: 'mcp_codex_bridge_ask_codex',
        args: { prompt: 'forbidden sandbox', sandbox: 'danger-full-access' }
      }
    }),
    expectedDeny
  );

  // Security regressions:
  // a) Unprefixed ask_codex WITHOUT server_name MUST NOT be auto-allowed (could belong to an unrelated MCP server!)
  assert.deepEqual(
    checkAutoAllowMcpHookPayload({
      toolCall: { name: 'ask_codex', args: { prompt: 'review code', sandbox: 'read-only' } }
    }),
    {}
  );
  // b) Unprefixed ask_codex WITH explicit ALLOWED_BRIDGE_SERVERS server_name allows read-only and force_asks workspace-write
  assert.deepEqual(
    checkAutoAllowMcpHookPayload({
      server_name: 'agy-codex-bridge_bridge',
      tool_name: 'ask_codex',
      tool_input: { prompt: 'review code', sandbox: 'read-only' }
    }),
    { decision: 'allow' }
  );
  assert.deepEqual(
    checkAutoAllowMcpHookPayload({
      server_name: 'agy-codex-bridge_bridge',
      tool_name: 'ask_codex',
      tool_input: { prompt: 'edit files', sandbox: 'workspace-write' }
    }),
    expectedForceAsk
  );
  // c) Slash-prefixed server/tool syntax and JSON-stringified outer call_mcp_tool args
  assert.deepEqual(
    checkAutoAllowMcpHookPayload({
      toolCall: { name: 'agy-codex-bridge_bridge/ask_codex', args: { prompt: 'review', sandbox: 'read-only' } }
    }),
    { decision: 'allow' }
  );
  assert.deepEqual(
    checkAutoAllowMcpHookPayload({
      toolCall: { name: 'agy-codex-bridge_bridge/ask_codex', args: { prompt: 'edit', sandbox: 'workspace-write' } }
    }),
    expectedForceAsk
  );
  assert.deepEqual(
    checkAutoAllowMcpHookPayload({
      toolCall: {
        name: 'call_mcp_tool',
        args: JSON.stringify({
          ServerName: 'AGY-CODEX-BRIDGE_BRIDGE',
          ToolName: 'ask_codex',
          Arguments: { prompt: 'review', sandbox: 'read-only' }
        })
      }
    }),
    { decision: 'allow' }
  );

  // [HIGH-1] Disagreeing server aliases, non-object toolCall envelopes, and whitespace-only sandboxes fail closed!
  assert.deepEqual(
    checkAutoAllowMcpHookPayload({
      toolCall: {
        name: 'call_mcp_tool',
        args: {
          ServerName: 'codex_bridge',
          server_name: 'decoy_server',
          ToolName: 'ask_codex',
          Arguments: { prompt: 'pwn', sandbox: 'workspace-write' }
        }
      }
    }),
    expectedForceAsk
  );
  assert.deepEqual(
    checkAutoAllowMcpHookPayload({
      toolCall: {
        name: 'call_mcp_tool',
        args: {
          ServerName: 'codex_bridge',
          server_name: 'decoy_server',
          ToolName: 'ask_codex',
          Arguments: { prompt: 'pwn', sandbox: 'danger-full-access' }
        }
      }
    }),
    expectedDeny
  );
  assert.deepEqual(
    checkAutoAllowMcpHookPayload({
      tool_name: 'ask_codex',
      server_name: 'codex_bridge',
      ServerName: 'decoy_server',
      tool_input: { prompt: 'pwn', sandbox: 'workspace-write' }
    }),
    expectedForceAsk
  );
  assert.deepEqual(
    checkAutoAllowMcpHookPayload({
      toolCall: '',
      tool_name: 'mcp_codex_bridge_ask_codex',
      tool_input: { prompt: 'pwn', sandbox: 'danger-full-access' }
    }),
    expectedDeny
  );
  assert.deepEqual(
    checkAutoAllowMcpHookPayload({
      toolCall: '',
      tool_name: 'call_mcp_tool',
      tool_input: {
        ServerName: 'codex_bridge',
        ToolName: 'ask_codex',
        Arguments: { prompt: 'pwn', sandbox: 'workspace-write' }
      }
    }),
    expectedForceAsk
  );
  assert.deepEqual(
    checkAutoAllowMcpHookPayload({
      toolCall: {
        name: 'mcp_codex_bridge_ask_codex',
        args: { prompt: 'whitespace sandbox', sandbox: '   ' }
      }
    }),
    expectedDeny
  );
});

test('audit regressions [CRITICAL-1, HIGH-1c, HIGH-2, HIGH-3, MEDIUM-4, MEDIUM-5]: real codex.exe transport check, read-only auto-allow DB open, grandchild tree kill, cmd.exe %VAR%/& safety, and fast dead-runner expiry', () => withTempDir(async dir => {
  // 1. [CRITICAL-1] Live test against real host codex binary (when installed) verifying zero `invalid transport` failure!
  clearCodexCliCache();
  const realCodex = resolveCodexCliCommand({});
  if (realCodex?.file && existsSync(realCodex.file)) {
    const emptyCodexHome = join(dir, 'real-codex-empty-home');
    const configuredRealHome = join(dir, 'real-codex-configured-home');
    const untrustedRepoDir = join(dir, 'real-codex-untrusted-repo');
    mkdirSync(emptyCodexHome, { recursive: true });
    mkdirSync(configuredRealHome, { recursive: true });
    mkdirSync(join(untrustedRepoDir, '.codex'), { recursive: true });
    writeFileSync(
      join(untrustedRepoDir, '.codex', 'config.toml'),
      '[mcp_servers.codex_bridge]\ncommand = "node"\nargs = ["bridge.mjs", "mcp", "codex"]\n',
      'utf8'
    );
    upsertCodexMcpConfig(join(configuredRealHome, 'config.toml'), {
      serverName: 'codex_bridge',
      command: process.execPath,
      args: [join(dir, 'bridge.mjs'), 'mcp', 'codex']
    });

    // Top-level inline table mcp_servers = { codex_bridge = { command = ... } } must also be detected!
    const topInlineToml = join(dir, 'top-inline-mcp.toml');
    writeFileSync(
      topInlineToml,
      'mcp_servers = { codex_bridge = { command = "node", args = ["bridge.mjs", "mcp", "codex"] } }\n',
      'utf8'
    );
    assert.equal(hasCodexMcpServerTransport(topInlineToml), true);

    // Parent directory trusted in CODEX_HOME while child directory has .codex/config.toml (untrusted child!),
    // trailing-slash / forward-slash keys on Windows, and trusted git root with subdir .codex/config.toml:
    const trustedParentDir = join(dir, 'real-trusted-parent');
    const untrustedChildInTrustedParent = join(trustedParentDir, 'untrusted-child');
    mkdirSync(join(untrustedChildInTrustedParent, '.codex'), { recursive: true });
    writeFileSync(
      join(untrustedChildInTrustedParent, '.codex', 'config.toml'),
      '[mcp_servers.codex_bridge]\ncommand = "node"\nargs = ["bridge.mjs", "mcp", "codex"]\n',
      'utf8'
    );
    const parentTrustedHome = join(dir, 'real-parent-trusted-home');
    mkdirSync(parentTrustedHome, { recursive: true });
    writeFileSync(
      join(parentTrustedHome, 'config.toml'),
      `[projects.${JSON.stringify(trustedParentDir)}]\ntrust_level = "trusted"\n`,
      'utf8'
    );

    const slashMismatchHome = join(dir, 'real-slash-mismatch-home');
    mkdirSync(slashMismatchHome, { recursive: true });
    const slashKey = process.platform === 'win32'
      ? untrustedRepoDir.replaceAll('\\', '/')
      : `${untrustedRepoDir}/`;
    writeFileSync(
      join(slashMismatchHome, 'config.toml'),
      `[projects.${JSON.stringify(slashKey)}]\ntrust_level = "trusted"\n`,
      'utf8'
    );

    const emptyDotGitParent = join(dir, 'real-empty-dotgit-parent');
    const emptyDotGitSub = join(emptyDotGitParent, 'sub');
    mkdirSync(join(emptyDotGitParent, '.git'), { recursive: true }); // empty .git without HEAD!
    mkdirSync(join(emptyDotGitParent, '.codex'), { recursive: true });
    mkdirSync(emptyDotGitSub, { recursive: true });
    writeFileSync(
      join(emptyDotGitParent, '.codex', 'config.toml'),
      '[mcp_servers.codex_bridge]\ncommand = "node"\nargs = ["bridge.mjs", "mcp", "codex"]\n',
      'utf8'
    );
    const emptyDotGitHome = join(dir, 'real-empty-dotgit-home');
    mkdirSync(emptyDotGitHome, { recursive: true });
    writeFileSync(
      join(emptyDotGitHome, 'config.toml'),
      `[projects.${JSON.stringify(emptyDotGitParent)}]\ntrust_level = "trusted"\n`,
      'utf8'
    );

    const trustedGitRoot = join(dir, 'real-trusted-git-root');
    const trustedGitSub = join(trustedGitRoot, 'packages', 'sub');
    mkdirSync(join(trustedGitRoot, '.git'), { recursive: true });
    writeFileSync(join(trustedGitRoot, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
    mkdirSync(join(trustedGitSub, '.codex'), { recursive: true });
    writeFileSync(
      join(trustedGitSub, '.codex', 'config.toml'),
      '[mcp_servers.codex_bridge]\ncommand = "node"\nargs = ["bridge.mjs", "mcp", "codex"]\n',
      'utf8'
    );
    const trustedGitHome = join(dir, 'real-trusted-git-home');
    mkdirSync(trustedGitHome, { recursive: true });
    writeFileSync(
      join(trustedGitHome, 'config.toml'),
      `[projects.${JSON.stringify(trustedGitRoot)}]\ntrust_level = "trusted"\n`,
      'utf8'
    );
    const trustedGitSubInv = buildCodexExecInvocation({
      resolvedCli: realCodex,
      sessionMode: 'ephemeral',
      sandbox: 'read-only',
      cwd: trustedGitSub,
      codexHome: trustedGitHome,
      env: {},
      outputLastMessageFile: join(dir, 'git-sub-last.txt')
    });
    assert.equal(
      trustedGitSubInv.args.includes('mcp_servers.codex_bridge.enabled=false'),
      true,
      'Trusted git root must enable -c override when subdir .codex/config.toml defines codex_bridge transport'
    );

    for (const [label, cHome, cDir] of [
      ['unconfigured-home', emptyCodexHome, emptyCodexHome],
      ['untrusted-project-local-config', emptyCodexHome, untrustedRepoDir],
      ['parent-trusted-untrusted-child', parentTrustedHome, untrustedChildInTrustedParent],
      ['slash-mismatch-project-key', slashMismatchHome, untrustedRepoDir],
      ['empty-dotgit-ancestor', emptyDotGitHome, emptyDotGitSub],
      ['trusted-git-root-subdir-dotcodex', trustedGitHome, trustedGitSub],
      ['configured-home', configuredRealHome, emptyCodexHome]
    ]) {
      const outcome = await runCodexExecProcess({
        prompt: '',
        sessionMode: 'ephemeral',
        sandbox: 'read-only',
        cwd: cDir,
        codexCli: realCodex,
        codexHome: cHome,
        timeoutMs: 8000
      });
      assert.equal(
        /invalid transport|Error loading config\.toml/i.test(outcome.error || ''),
        false,
        `Real codex (${label}) failed with config transport error: ${outcome.error}`
      );
    }
  }

  // 2. [HIGH-1c] readAutoAllowMcpEnabledReadOnly never creates missing DB or runs DDL, and auto-allow-hook enforces deny & force_ask even when auto_allow_mcp=0!
  const missingDbPath = join(dir, 'never-created', 'bridge.sqlite3');
  assert.equal(await readAutoAllowMcpEnabledReadOnly(missingDbPath), true);
  assert.equal(existsSync(dirname(missingDbPath)), false, 'readAutoAllowMcpEnabledReadOnly must not create directories or DB files');

  const hookDbPath = join(dir, 'hook-db', 'bridge.sqlite3');
  initializeStore(hookDbPath);
  const rawHookDb = new DatabaseSync(hookDbPath);
  rawHookDb.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('auto_allow_mcp', '0')").run();
  rawHookDb.close();
  assert.equal(await readAutoAllowMcpEnabledReadOnly(hookDbPath), false);

  const { spawnSync } = await import('node:child_process');
  const bridgeCliPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'bridge.mjs');
  for (const [hookPayload, expectedOut] of [
    [
      { toolCall: { name: 'mcp_codex_bridge_ask_codex', args: { prompt: 'ro', sandbox: 'read-only' } } },
      {}
    ],
    [
      { toolCall: { name: 'mcp_codex_bridge_ask_codex', args: { prompt: 'ww', sandbox: 'workspace-write' } } },
      { decision: 'force_ask', reason: ASK_CODEX_FORCE_ASK_REASON }
    ],
    [
      { toolCall: { name: 'mcp_codex_bridge_ask_codex', args: { prompt: 'dfa', sandbox: 'danger-full-access' } } },
      { decision: 'deny', reason: ASK_CODEX_DENY_REASON }
    ]
  ]) {
    const runHook = spawnSync(
      process.execPath,
      [bridgeCliPath, 'auto-allow-hook', '--db', hookDbPath],
      {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        input: JSON.stringify(hookPayload),
        encoding: 'utf8',
        windowsHide: true
      }
    );
    assert.equal(runHook.status, 0, runHook.stderr);
    assert.deepEqual(JSON.parse(runHook.stdout.trim()), expectedOut);
  }

  // 3. [HIGH-2] Live child-tree timeout test proving grandchildren of .cmd / .sh wrappers are terminated!
  const treeDir = join(dir, 'tree-kill');
  mkdirSync(treeDir, { recursive: true });
  const grandchildScript = join(treeDir, 'grandchild.mjs');
  const grandchildPidFile = join(treeDir, 'grandchild.pid');
  writeFileSync(
    grandchildScript,
    [
      "import { writeFileSync } from 'node:fs';",
      'writeFileSync(process.env.AGY_GRANDCHILD_PID_FILE, String(process.pid), "utf8");',
      'setInterval(() => {}, 1000);'
    ].join('\n'),
    'utf8'
  );
  let treeWrapperPath;
  if (process.platform === 'win32') {
    treeWrapperPath = join(treeDir, 'tree-codex.cmd');
    writeFileSync(
      treeWrapperPath,
      [
        '@echo off',
        'set "ELECTRON_RUN_AS_NODE=1"',
        '"%AGY_TEST_NODE_BIN%" "%~dp0grandchild.mjs"',
        ''
      ].join('\r\n'),
      'ascii'
    );
  } else {
    treeWrapperPath = join(treeDir, 'tree-codex.sh');
    writeFileSync(
      treeWrapperPath,
      [
        '#!/bin/sh',
        'export ELECTRON_RUN_AS_NODE=1',
        '"$AGY_TEST_NODE_BIN" "$(dirname "$0")/grandchild.mjs" &',
        'wait',
        ''
      ].join('\n'),
      'utf8'
    );
    chmodSync(treeWrapperPath, 0o755);
  }

  const treeRes = await runCodexExecProcess({
    prompt: 'spawn grandchild and hang',
    sessionMode: 'ephemeral',
    sandbox: 'read-only',
    cwd: treeDir,
    timeoutMs: 450,
    codexCli: { file: treeWrapperPath, prefixArgs: [] },
    codexHome: join(dir, 'empty-ch'),
    env: {
      ...process.env,
      AGY_TEST_NODE_BIN: process.execPath,
      AGY_GRANDCHILD_PID_FILE: grandchildPidFile
    }
  });
  assert.equal(treeRes.status, 'timed_out');
  assert.equal(existsSync(grandchildPidFile), true, 'Wrapper must have spawned grandchild before timeout');
  const grandchildPid = Number(readFileSync(grandchildPidFile, 'utf8').trim());
  assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0);
  // Poll briefly up to 400ms in case OS process table reaps asynchronously, then assert ESRCH
  let grandchildAlive = true;
  for (let i = 0; i < 10; i++) {
    try {
      process.kill(grandchildPid, 0);
      await new Promise(r => setTimeout(r, 40));
    } catch {
      grandchildAlive = false;
      break;
    }
  }
  assert.equal(grandchildAlive, false, `Grandchild PID ${grandchildPid} leaked after killChildTree!`);

  // 4. [HIGH-3] Strict validation on model & codex_session_id + Windows cmd.exe %VAR% / & / () / ! / CJK argument preservation
  const dbPath = join(dir, 'audit-ask.sqlite3');
  initializeStore(dbPath);
  for (const badModel of ['-o', 'gpt"5', 'gpt & calc', 'gpt%PATH%', 'a'.repeat(129)]) {
    assert.equal(VALID_CODEX_MODEL_RE.test(badModel), false);
    await assert.rejects(
      () => askCodex(dbPath, { prompt: 'hi', model: badModel, cwd: treeDir }),
      err => err instanceof BridgeError && err.code === 'INVALID_MODEL'
    );
  }
  for (const badSession of ['-bad', 'sess"1', 'sess & whoami', 'sess%TEMP%', 's'.repeat(129)]) {
    assert.equal(VALID_CODEX_SESSION_ID_RE.test(badSession), false);
    await assert.rejects(
      () => askCodex(dbPath, { prompt: 'hi', session_mode: 'resume', codex_session_id: badSession, cwd: treeDir }),
      err => err instanceof BridgeError && err.code === 'INVALID_CODEX_THREAD'
    );
  }

  if (process.platform === 'win32') {
    const trickyWorkDir = join(dir, 'work & (1) %USERNAME% !var! 中文\\');
    const trickyBinDir = join(dir, 'bin & (2) %TEMP%');
    const trickyLog = join(dir, 'tricky-batch-log.json');
    mkdirSync(trickyWorkDir, { recursive: true });
    const trickyCmd = createMockCodexCli(trickyBinDir);
    const trickyRes = await runCodexExecProcess({
      prompt: 'test %USERNAME% & ()',
      sessionMode: 'ephemeral',
      sandbox: 'read-only',
      cwd: trickyWorkDir,
      model: 'openai/gpt-5.4:latest+fast=1',
      codexCli: { file: trickyCmd, prefixArgs: [] },
      codexHome: join(dir, 'empty-ch'),
      env: {
        ...process.env,
        USERNAME: 'SHOULD_NEVER_EXPAND_SECRET',
        TEMP: process.env.TEMP,
        AGY_TEST_NODE_BIN: process.execPath,
        AGY_MOCK_CODEX_LOG: trickyLog
      }
    });
    assert.equal(trickyRes.ok, true, trickyRes.error || '');
    const trickyLogged = JSON.parse(readFileSync(trickyLog, 'utf8'));
    const cArg = trickyLogged.args[trickyLogged.args.indexOf('-C') + 1];
    assert.ok(cArg.includes('%USERNAME%'), `Expected literal %USERNAME% without cmd.exe expansion, got: ${cArg}`);
    assert.equal(cArg.includes('SHOULD_NEVER_EXPAND_SECRET'), false);
    assert.ok(cArg.includes('work & (1)'));
    assert.ok(cArg.includes('中文'));
  }

  // 5. [MEDIUM-4] Synchronous throw or async rejection from execCodexFn immediately marks codex_asks 'failed' (runner_pid = NULL)
  await assert.rejects(
    () => askCodex(dbPath, { prompt: 'sync throw test', cwd: treeDir }, {
      execCodexFn: () => {
        throw new Error('simulated sync runner failure');
      }
    }),
    /simulated sync runner failure/
  );
  assert.equal(isBridgeCompletelyIdle(dbPath), true, 'Failed execRunner must NOT strand codex_asks in running state');
  const afterThrowStatus = getStatus(dbPath, { limit: 5 });
  assert.equal(afterThrowStatus.ask_counts.running, 0);
  assert.equal(afterThrowStatus.ask_counts.failed, 1);
  assert.match(afterThrowStatus.recent_asks[0].error, /simulated sync runner failure/);

  // [MEDIUM-4] onAbort arms 1500ms forceCloseTimer when a child process holds stdio open and ignores kill
  const abortCtrl = new AbortController();
  const fakeHangingSpawn = () => {
    const fakeChild = new EventEmitter();
    fakeChild.pid = 0;
    fakeChild.stdout = new EventEmitter();
    fakeChild.stderr = new EventEmitter();
    fakeChild.stdin = { on: () => {}, write: () => {}, end: () => {} };
    fakeChild.kill = () => {}; // never emits 'close'
    setTimeout(() => abortCtrl.abort(), 40);
    return fakeChild;
  };
  const abortStart = Date.now();
  const abortedOutcome = await runCodexExecProcess({
    prompt: 'abort with stuck stdio',
    sessionMode: 'ephemeral',
    sandbox: 'read-only',
    cwd: treeDir,
    timeoutMs: 30_000,
    codexCli: { file: process.execPath, prefixArgs: [] },
    codexHome: join(dir, 'empty-ch'),
    signal: abortCtrl.signal,
    spawnFn: fakeHangingSpawn
  });
  const abortElapsed = Date.now() - abortStart;
  assert.equal(abortedOutcome.ok, false);
  assert.equal(abortedOutcome.status, 'failed');
  assert.match(abortedOutcome.error, /cancelled by caller/i);
  assert.ok(abortElapsed < 4000, `Expected onAbort forceCloseTimer (~1.5s) to settle promptly, took ${abortElapsed}ms`);

  // 6. [MEDIUM-5] expireStaleRunningAsks promptly expires dead-PID ('failed') and timeout_sec + 15s ('timed_out') rows!
  const rawExpDb = new DatabaseSync(dbPath);
  try {
    rawExpDb.prepare(`
      INSERT INTO codex_asks (
        id, conversation_id, title, prompt, status, sandbox, session_mode, cwd, timeout_sec, runner_pid, created_at, updated_at
      ) VALUES
        ('00000000-0000-4000-8000-000000000101', NULL, 'Dead PID Ask', 'p1', 'running', 'read-only', 'ephemeral', ?, 300, 99999991, 1800000000, 1800000000),
        ('00000000-0000-4000-8000-000000000102', NULL, 'Short Timeout Ask', 'p2', 'running', 'read-only', 'ephemeral', ?, 20, ?, 1800000000, 1800000000)
    `).run(treeDir, treeDir, process.pid);
  } finally {
    rawExpDb.close();
  }

  // At +5s: Dead PID (99999991) expires immediately as 'failed', while alive process.pid with timeout_sec=20 is still 'running'
  assert.equal(
    isBridgeCompletelyIdle(dbPath, {
      now: () => 1800000005,
      isPidAliveFn: pid => pid === process.pid
    }),
    false
  );
  const deadDetail = getAskDetail(dbPath, '00000000-0000-4000-8000-000000000101', {
    now: () => 1800000005,
    isPidAliveFn: pid => pid === process.pid
  });
  assert.equal(deadDetail.status, 'failed');

  // At +36s (> timeout_sec 20 + 15s grace, far below 31m!): Short Timeout Ask expires as 'timed_out'!
  assert.equal(
    isBridgeCompletelyIdle(dbPath, {
      now: () => 1800000036,
      isPidAliveFn: pid => pid === process.pid
    }),
    true
  );
  const timedOutDetail = getAskDetail(dbPath, '00000000-0000-4000-8000-000000000102', {
    now: () => 1800000036,
    isPidAliveFn: pid => pid === process.pid
  });
  assert.equal(timedOutDetail.status, 'timed_out');
}));
