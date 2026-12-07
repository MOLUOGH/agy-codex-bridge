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
import test from 'node:test';
import { checkAutoAllowMcpHookPayload } from '../lib/auto-allow.mjs';
import { buildCodexExecInvocation, runCodexExecProcess } from '../lib/codex-exec.mjs';
import { clearCodexCliCache } from '../lib/codex-notify.mjs';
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

test('codex-exec invocation builder: enforces CLI flag matrix for ephemeral, new, fork, and resume and forbids danger-full-access', () => withTempDir(async dir => {
  const workDir = join(dir, 'workspace');
  mkdirSync(workDir, { recursive: true });
  const outPath = join(dir, 'last.txt');

  // 1. Default ephemeral + read-only uses -s read-only -C <cwd> --ephemeral
  const eph = buildCodexExecInvocation({
    sessionMode: 'ephemeral',
    sandbox: 'read-only',
    cwd: `  ${workDir}  `,
    outputLastMessageFile: outPath
  });
  assert.equal(eph.args[0], 'exec');
  assert.ok(eph.args.includes('--ephemeral'));
  assert.ok(eph.args.includes('-s'));
  assert.equal(eph.args[eph.args.indexOf('-s') + 1], 'read-only');
  assert.ok(eph.args.includes('-C'));
  assert.equal(eph.args[eph.args.indexOf('-C') + 1], workDir, '-C must receive trimmed/resolved validatedCwd');
  assert.ok(eph.args.includes('mcp_servers.codex_bridge.enabled=false'));
  assert.equal(eph.args.at(-1), '-');

  // 2. fork MUST NOT pass -s or -C (uses spawn cwd + -c sandbox_mode="read-only" + --ephemeral)
  const forked = buildCodexExecInvocation({
    sessionMode: 'fork',
    sandbox: 'read-only',
    cwd: workDir,
    codexSessionId: PAIRED_THREAD_ID,
    model: 'gpt-5.4',
    outputLastMessageFile: outPath
  });
  assert.deepEqual(forked.args.slice(0, 2), ['exec', 'fork']);
  assert.equal(forked.args.includes('-s'), false, 'codex exec fork must NOT pass -s');
  assert.equal(forked.args.includes('-C'), false, 'codex exec fork must NOT pass -C');
  assert.ok(forked.args.includes('--ephemeral'));
  assert.ok(forked.args.includes('sandbox_mode="read-only"'));
  assert.equal(forked.args.at(-2), PAIRED_THREAD_ID);
  assert.equal(forked.args.at(-1), '-');

  // 3. resume MUST NOT pass -s, -C, or --ephemeral (uses spawn cwd + -c sandbox_mode="workspace-write")
  const resumed = buildCodexExecInvocation({
    sessionMode: 'resume',
    sandbox: 'workspace-write',
    cwd: workDir,
    codexSessionId: PAIRED_THREAD_ID,
    outputLastMessageFile: outPath
  });
  assert.deepEqual(resumed.args.slice(0, 2), ['exec', 'resume']);
  assert.equal(resumed.args.includes('-s'), false, 'codex exec resume must NOT pass -s');
  assert.equal(resumed.args.includes('-C'), false, 'codex exec resume must NOT pass -C');
  assert.equal(resumed.args.includes('--ephemeral'), false, 'codex exec resume must NOT pass --ephemeral');
  assert.ok(resumed.args.includes('sandbox_mode="workspace-write"'));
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
  assert.ok(loggedEph.args.includes('mcp_servers.codex_bridge.enabled=false'));
  assert.equal(existsSync(loggedEph.outFile), false, '-o temp file must be unlinked in finally');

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
  const slice = readAttachment(dbPath, { attachment_id: respAtt.id, start_line: 1, max_lines: 3 });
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

  // ask_codex with sandbox: 'workspace-write' (or invalid/tampered sandbox) -> MUST return {} to prompt user!
  assert.deepEqual(
    checkAutoAllowMcpHookPayload({
      toolCall: { name: 'mcp_agy-codex-bridge_bridge_ask_codex', args: { prompt: 'edit files', sandbox: 'workspace-write' } }
    }),
    {}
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
    {}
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
    {}
  );
  assert.deepEqual(
    checkAutoAllowMcpHookPayload({
      tool_name: 'mcp_agy-codex-bridge_bridge_ask_codex',
      tool_input: { prompt: 'edit files', sandbox: 'workspace-write' }
    }),
    {}
  );

  // Security regressions:
  // a) Unprefixed ask_codex WITHOUT server_name MUST NOT be auto-allowed (could belong to an unrelated MCP server!)
  assert.deepEqual(
    checkAutoAllowMcpHookPayload({
      toolCall: { name: 'ask_codex', args: { prompt: 'review code', sandbox: 'read-only' } }
    }),
    {}
  );
  // b) Unprefixed ask_codex WITH explicit ALLOWED_BRIDGE_SERVERS server_name allows read-only and blocks workspace-write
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
    {}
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
    {}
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
});
