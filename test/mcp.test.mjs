import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { createBridgeMcpDispatcher, serveMcpStdio } from '../lib/mcp.mjs';
import { authorizeConversation, bindConversationDirect, unbindConversation } from '../lib/store.mjs';

const CONV_ID = '10000000-0000-4000-8000-000000000002';
const CONV_PEER = '10000000-0000-4000-8000-000000000003';

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-bridge-mcp-test-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
}

test('mcp: role isolation, schema argument validation, report_progress, timeout_seconds, and end-to-end tool calls', () => withTempDir(async dir => {
  const dbPath = join(dir, 'bridge.sqlite3');
  bindConversationDirect(dbPath, CONV_ID);

  const codexMcp = createBridgeMcpDispatcher({ dbPath, role: 'codex', version: '0.3.0' });
  const agyMcp = createBridgeMcpDispatcher({ dbPath, role: 'antigravity', version: '0.3.0' });

  const initRes = await codexMcp.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-11-25' }
  });
  assert.equal(initRes.result.protocolVersion, '2025-11-25');
  assert.equal(initRes.result.serverInfo.name, 'codex_bridge');

  const codexToolList = (await codexMcp.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).result.tools;
  const codexTools = codexToolList.map(t => t.name);
  assert.match(
    codexToolList.find(t => t.name === 'send_task').inputSchema.properties.timeout_seconds.description,
    /Defaults to 1800 \(30 minutes\)/
  );
  assert.deepEqual(codexTools, [
    'send_task',
    'get_result',
    'bind_codex_chat',
    'get_notifications',
    'ack_notification',
    'get_notification',
    'get_status',
    'cancel_task',
    'read_attachment'
  ]);

  const agyTools = (await agyMcp.handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/list' }))
    .result.tools.map(t => t.name);
  assert.deepEqual(agyTools, [
    'submit_result',
    'report_progress',
    'notify_codex',
    'ask_codex',
    'read_attachment',
    'get_notification',
    'get_status'
  ]);

  const forbiddenAskOnCodex = await codexMcp.handleMessage({
    jsonrpc: '2.0',
    id: 39,
    method: 'tools/call',
    params: { name: 'ask_codex', arguments: { prompt: 'nope' } }
  });
  assert.equal(forbiddenAskOnCodex.result.isError, true);
  assert.match(forbiddenAskOnCodex.result.content[0].text, /unavailable in role/);

  const noRecurseCodexMcp = createBridgeMcpDispatcher({
    dbPath,
    role: 'codex',
    storeOptions: { env: { AGY_BRIDGE_NO_RECURSE: '1' } }
  });
  const recurseBlocked = await noRecurseCodexMcp.handleMessage({
    jsonrpc: '2.0',
    id: 40,
    method: 'tools/call',
    params: { name: 'send_task', arguments: { prompt: 'ping-pong loop' } }
  });
  assert.equal(recurseBlocked.result.isError, true);
  assert.match(recurseBlocked.result.content[0].text, /Recursive send_task inside ask_codex is blocked/);

  // Role isolation: codex cannot call submit_result, report_progress, or notify_codex; antigravity cannot call send_task, bind_codex_chat, or ack_notification
  const forbidden1 = await codexMcp.handleMessage({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'submit_result', arguments: { task_id: 'x', result: 'y' } }
  });
  assert.equal(forbidden1.result.isError, true);
  assert.match(forbidden1.result.content[0].text, /unavailable in role/);

  const forbiddenProg = await codexMcp.handleMessage({
    jsonrpc: '2.0',
    id: 41,
    method: 'tools/call',
    params: { name: 'report_progress', arguments: { task_id: 'x', message: 'step' } }
  });
  assert.equal(forbiddenProg.result.isError, true);

  const forbidden2 = await agyMcp.handleMessage({
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: { name: 'send_task', arguments: { prompt: 'hi' } }
  });
  assert.equal(forbidden2.result.isError, true);

  const forbiddenNotifyOnCodex = await codexMcp.handleMessage({
    jsonrpc: '2.0',
    id: 51,
    method: 'tools/call',
    params: { name: 'notify_codex', arguments: { summary: 'nope' } }
  });
  assert.equal(forbiddenNotifyOnCodex.result.isError, true);

  const forbiddenAckOnAgy = await agyMcp.handleMessage({
    jsonrpc: '2.0',
    id: 52,
    method: 'tools/call',
    params: { name: 'ack_notification', arguments: { message_id: 'x' } }
  });
  assert.equal(forbiddenAckOnAgy.result.isError, true);

  // Unknown argument typo caught immediately
  const badArg = await codexMcp.handleMessage({
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: { name: 'get_result', arguments: { taskId: 'typo' } }
  });
  assert.equal(badArg.result.isError, true);
  assert.match(badArg.result.content[0].text, /Unknown argument "taskId"/);

  // Queue 2 tasks via codex MCP (with custom timeout_seconds), report_progress on 1st, cancel 2nd, submit_result 1st
  const send1 = JSON.parse(
    (await codexMcp.handleMessage({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: {
        name: 'send_task',
        arguments: { prompt: 'Audit database connection pool', title: 'DB-Pool', timeout_seconds: 1800 }
      }
    })).result.content[0].text
  );
  const send2 = JSON.parse(
    (await codexMcp.handleMessage({
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'send_task', arguments: { prompt: 'Follow-up step' } }
    })).result.content[0].text
  );
  assert.equal(send1.queue_position, 1);
  assert.equal(send1.timeout_seconds, 1800);
  assert.equal(send2.queue_position, 2);
  assert.equal(send2.timeout_seconds, 1800);

  const progRes = JSON.parse(
    (await agyMcp.handleMessage({
      jsonrpc: '2.0',
      id: 85,
      method: 'tools/call',
      params: {
        name: 'report_progress',
        arguments: { task_id: send1.task_id, message: 'Step 1/2: Inspecting slow query trace logs', percent: 55 }
      }
    })).result.content[0].text
  );
  assert.equal(progRes.accepted, true);
  assert.equal(progRes.progress_percent, 55);

  const midResult = JSON.parse(
    (await codexMcp.handleMessage({
      jsonrpc: '2.0',
      id: 86,
      method: 'tools/call',
      params: { name: 'get_result', arguments: { task_id: send1.task_id } }
    })).result.content[0].text
  );
  assert.equal(midResult.progress, 'Step 1/2: Inspecting slow query trace logs');
  assert.equal(midResult.progress_percent, 55);
  assert.equal(midResult.timeout_seconds, 1800);

  const cancelled = JSON.parse(
    (await codexMcp.handleMessage({
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: { name: 'cancel_task', arguments: { task_id: send2.task_id } }
    })).result.content[0].text
  );
  assert.equal(cancelled.status, 'cancelled');

  const submit1 = JSON.parse(
    (await agyMcp.handleMessage({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'submit_result', arguments: { task_id: send1.task_id, result: 'All pool invariants nominal' } }
    })).result.content[0].text
  );
  assert.equal(submit1.status, 'done');

  // Explicit null optional arguments from LLM MCP clients succeed cleanly
  const nullArgsStatus = await codexMcp.handleMessage({
    jsonrpc: '2.0',
    id: 11,
    method: 'tools/call',
    params: { name: 'get_status', arguments: { limit: null, status_filter: null, conversation_id: null } }
  });
  assert.equal(Boolean(nullArgsStatus.result.isError), false);
  assert.equal(JSON.parse(nullArgsStatus.result.content[0].text).queue_counts.done, 1);

  // Standalone three-state notify_codex flow over MCP without any active task_id (poll_only host mode)
  const bindCodexRes = JSON.parse(
    (await codexMcp.handleMessage({
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: { name: 'bind_codex_chat', arguments: { delivery_mode: 'poll_only' } }
    })).result.content[0].text
  );
  assert.equal(bindCodexRes.bound_codex, true);
  assert.equal(bindCodexRes.delivery_mode, 'poll_only');

  const notifyRes = JSON.parse(
    (await agyMcp.handleMessage({
      jsonrpc: '2.0',
      id: 13,
      method: 'tools/call',
      params: {
        name: 'notify_codex',
        arguments: {
          title: 'Regression Check',
          summary: 'Completed standalone verification run',
          message: 'All 12 invariants held across 3 seeds.',
          evidence_paths: ['D:/tmp/artifacts/summary.json', 'D:/tmp/artifacts/trace.log']
        }
      }
    })).result.content[0].text
  );
  assert.ok(notifyRes.message_id);
  assert.equal(notifyRes.message_id, notifyRes.notification_id);
  assert.equal(notifyRes.status, 'saved');
  assert.equal(notifyRes.status_label, '已保存');
  assert.equal(notifyRes.delivery_mode, 'poll_only');

  // Peek with mark_delivered: false keeps status as 'saved'
  const peekRes = JSON.parse(
    (await codexMcp.handleMessage({
      jsonrpc: '2.0',
      id: 14,
      method: 'tools/call',
      params: { name: 'get_notifications', arguments: { mark_delivered: false } }
    })).result.content[0].text
  );
  assert.equal(peekRes.count, 1);
  assert.equal(peekRes.notifications[0].status, 'saved');

  // Polling with default mark_delivered: true advances to 'delivered_to_chat' (已送达聊天)
  const pollRes = JSON.parse(
    (await codexMcp.handleMessage({
      jsonrpc: '2.0',
      id: 15,
      method: 'tools/call',
      params: { name: 'get_notifications', arguments: {} }
    })).result.content[0].text
  );
  assert.equal(pollRes.notifications[0].status, 'delivered_to_chat');
  assert.equal(pollRes.notifications[0].status_label, '已送达聊天');

  const midCheck = JSON.parse(
    (await agyMcp.handleMessage({
      jsonrpc: '2.0',
      id: 16,
      method: 'tools/call',
      params: { name: 'get_notification', arguments: { message_id: notifyRes.message_id } }
    })).result.content[0].text
  );
  assert.equal(midCheck.status, 'delivered_to_chat');
  assert.equal(midCheck.status_label, '已送达聊天');

  // Calling ack_notification advances to 'processed_by_codex' (Codex 已处理)
  const ackRes = JSON.parse(
    (await codexMcp.handleMessage({
      jsonrpc: '2.0',
      id: 17,
      method: 'tools/call',
      params: { name: 'ack_notification', arguments: { message_id: notifyRes.message_id, note: 'Reviewed evidence artifacts' } }
    })).result.content[0].text
  );
  assert.equal(ackRes.status, 'processed_by_codex');
  assert.equal(ackRes.status_label, 'Codex 已处理');
  assert.equal(ackRes.ack_note, 'Reviewed evidence artifacts');

  // M4: Unscoped get_notifications({}) MUST NOT mutate another 1-to-1 session's saved row (with or without global default)!
  authorizeConversation(dbPath, CONV_PEER, { codex_delivery_mode: 'poll_only', makeDefault: false });
  const peerNotif = JSON.parse(
    (await agyMcp.handleMessage({
      jsonrpc: '2.0',
      id: 18,
      method: 'tools/call',
      params: {
        name: 'notify_codex',
        arguments: {
          conversation_id: CONV_PEER,
          summary: '1-to-1 peer notification'
        }
      }
    })).result.content[0].text
  );
  assert.equal(peerNotif.status, 'saved');

  // Unscoped get_notifications({}) while CONV_ID is global default scopes strictly to CONV_ID
  const unscopedWhileDefault = JSON.parse(
    (await codexMcp.handleMessage({
      jsonrpc: '2.0',
      id: 19,
      method: 'tools/call',
      params: { name: 'get_notifications', arguments: {} }
    })).result.content[0].text
  );
  assert.equal(unscopedWhileDefault.notifications.some(n => n.message_id === peerNotif.message_id), false);

  // Remove global default binding -> unscoped get_notifications({}) skips mark_delivered mutation!
  unbindConversation(dbPath, { conversationId: CONV_ID });
  const unscopedNoDefault = JSON.parse(
    (await codexMcp.handleMessage({
      jsonrpc: '2.0',
      id: 20,
      method: 'tools/call',
      params: { name: 'get_notifications', arguments: {} }
    })).result.content[0].text
  );
  assert.equal(unscopedNoDefault.notifications.find(n => n.message_id === peerNotif.message_id)?.status, 'saved');

  // Explicit conversation_id: CONV_PEER marks CONV_PEER's saved notification as delivered_to_chat
  const scopedPeerPoll = JSON.parse(
    (await codexMcp.handleMessage({
      jsonrpc: '2.0',
      id: 21,
      method: 'tools/call',
      params: { name: 'get_notifications', arguments: { conversation_id: CONV_PEER } }
    })).result.content[0].text
  );
  assert.equal(scopedPeerPoll.notifications[0].status, 'delivered_to_chat');
}));

test('mcp stdio: non-blocking async wait_seconds allows concurrent ping/status and wakes on completion', () => withTempDir(async dir => {
  const dbPath = join(dir, 'bridge.sqlite3');
  bindConversationDirect(dbPath, CONV_ID);

  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const responses = new Map();
  const parseErrors = [];

  let outBuf = '';
  stdout.setEncoding('utf8');
  stdout.on('data', chunk => {
    outBuf += chunk;
    const lines = outBuf.split('\n');
    outBuf = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (msg.id === null) parseErrors.push(msg);
      else responses.set(msg.id, msg);
    }
  });

  const serverDone = serveMcpStdio({
    dbPath,
    role: 'codex',
    stdin,
    stdout,
    storeOptions: { pollIntervalMs: 30 }
  });
  const agyDispatcher = createBridgeMcpDispatcher({ dbPath, role: 'antigravity' });

  // Malformed JSON should produce -32700 without killing server
  stdin.write('not-valid-json\n');
  stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'send-1', method: 'tools/call', params: { name: 'send_task', arguments: { prompt: 'Async test' } } })}\n`);

  while (!responses.has('send-1')) {
    await new Promise(r => setTimeout(r, 15));
  }
  assert.equal(parseErrors.length, 1);
  assert.equal(parseErrors[0].error.code, -32700);

  const taskId = JSON.parse(responses.get('send-1').result.content[0].text).task_id;

  // Start a 10-second get_result wait on stdio...
  const tStart = performance.now();
  stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'wait-1', method: 'tools/call', params: { name: 'get_result', arguments: { task_id: taskId, wait_seconds: 10 } } })}\n`);
  // ...and immediately send a ping on the same stdio stream!
  stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'ping-1', method: 'ping' })}\n`);

  while (!responses.has('ping-1')) {
    await new Promise(r => setTimeout(r, 15));
  }
  // Ping returned immediately (< 300ms) while wait-1 is still polling!
  assert.ok(performance.now() - tStart < 500);
  assert.equal(responses.has('wait-1'), false);

  // Now Antigravity submits result -> wait-1 wakes up quickly instead of waiting 10s!
  await agyDispatcher.handleMessage({
    jsonrpc: '2.0',
    id: 'agy-1',
    method: 'tools/call',
    params: { name: 'submit_result', arguments: { task_id: taskId, result: 'Fast wake!' } }
  });

  while (!responses.has('wait-1')) {
    await new Promise(r => setTimeout(r, 15));
  }
  assert.ok(performance.now() - tStart < 1500);
  const finalResult = JSON.parse(responses.get('wait-1').result.content[0].text);
  assert.equal(finalResult.status, 'done');
  assert.equal(finalResult.result, 'Fast wake!');

  stdin.end();
  await serverDone;

  // [MEDIUM-8 & C4] Verify SIGINT/SIGTERM listeners do not leak across serveMcpStdio runs,
  // signal termination immediately aborts in-flight calls without executing buffered tail,
  // and GET_STATUS_TOOL.description documents ask_counts, recent_asks, attachments, and client_kind!
  const listToolsResp = await agyDispatcher.handleMessage({
    jsonrpc: '2.0',
    id: 'list-check',
    method: 'tools/list',
    params: {}
  });
  const getStatusDef = listToolsResp.result.tools.find(t => t.name === 'get_status');
  for (const fieldName of ['ask_counts', 'recent_asks', 'attachments', 'client_kind']) {
    assert.ok(
      getStatusDef.description.includes(fieldName),
      `Expected get_status description to mention ${fieldName}`
    );
  }

  const baseSigInt = process.listenerCount('SIGINT');
  const baseSigTerm = process.listenerCount('SIGTERM');

  const stdinClean = new PassThrough();
  const stdoutClean = new PassThrough();
  const cleanDone = serveMcpStdio({
    dbPath,
    role: 'codex',
    stdin: stdinClean,
    stdout: stdoutClean,
    exitOnSignal: false
  });
  assert.equal(process.listenerCount('SIGINT'), baseSigInt + 1);
  assert.equal(process.listenerCount('SIGTERM'), baseSigTerm + 1);
  stdinClean.end();
  await cleanDone;
  assert.equal(process.listenerCount('SIGINT'), baseSigInt, 'SIGINT listener must be removed when serveMcpStdio finishes');
  assert.equal(process.listenerCount('SIGTERM'), baseSigTerm, 'SIGTERM listener must be removed when serveMcpStdio finishes');

  // Verify signal termination immediately calls dispatcher.abortAll() and skips buffered tail!
  const stdinSig = new PassThrough();
  const stdoutSig = new PassThrough();
  let sigOut = '';
  stdoutSig.setEncoding('utf8');
  stdoutSig.on('data', chunk => { sigOut += chunk; });

  const sigDone = serveMcpStdio({
    dbPath,
    role: 'codex',
    stdin: stdinSig,
    stdout: stdoutSig,
    storeOptions: { pollIntervalMs: 30 },
    exitOnSignal: false
  });
  stdinSig.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'sig-task', method: 'tools/call', params: { name: 'send_task', arguments: { prompt: 'Wait then abort on signal' } } })}\n`);
  while (!sigOut.includes('"sig-task"')) {
    await new Promise(r => setTimeout(r, 15));
  }
  const sigTaskLine = sigOut.trim().split('\n').find(l => l.includes('"sig-task"'));
  const sigTaskId = JSON.parse(JSON.parse(sigTaskLine).result.content[0].text).task_id;

  // Start a 25s in-flight wait AND leave an unterminated trailing line (no newline) in buffer
  stdinSig.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'sig-wait', method: 'tools/call', params: { name: 'get_result', arguments: { task_id: sigTaskId, wait_seconds: 25 } } })}\n`);
  stdinSig.write(JSON.stringify({ jsonrpc: '2.0', id: 'unflushed-tail-wait', method: 'tools/call', params: { name: 'get_result', arguments: { task_id: sigTaskId, wait_seconds: 25 } } }));
  await new Promise(r => setTimeout(r, 40));

  const sigStart = performance.now();
  process.emit('SIGTERM');
  await sigDone;
  const sigElapsed = performance.now() - sigStart;
  assert.ok(sigElapsed < 1000, `Expected immediate abort on SIGTERM without waiting 25s tail, took ${sigElapsed}ms`);
  assert.equal(sigOut.includes('unflushed-tail-wait'), false, 'Signal termination must abort immediately without running buffered tail');
  assert.equal(process.listenerCount('SIGINT'), baseSigInt);
  assert.equal(process.listenerCount('SIGTERM'), baseSigTerm);
}));
