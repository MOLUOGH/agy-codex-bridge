import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { countUtf8Lines } from '../lib/attachments.mjs';
import { createBridgeMcpDispatcher } from '../lib/mcp.mjs';
import { startBridgeWebUi } from '../lib/sidecar-ui.mjs';
import {
  BridgeError,
  INLINE_PROMPT_LIMIT,
  INLINE_RESULT_LIMIT,
  MAX_PROMPT,
  ackNotification,
  bindCodexChat,
  bindConversationDirect,
  clearHistory,
  clearProcessedNotifications,
  getAttachmentContent,
  getNotification,
  getResult,
  getTaskDetail,
  initializeStore,
  notifyCodex,
  pruneHistoryByRetention,
  readAttachment,
  sendTask,
  submitResult
} from '../lib/store.mjs';

const { DatabaseSync } = process.getBuiltinModule?.('node:sqlite')
  || createRequire(import.meta.url)('node:sqlite');

const CONV_ID = '10000000-0000-4000-8000-000000000021';
const UI_TOKEN = 'att-test-ui-token-123456';

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-bridge-attachments-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true, maxRetries: 12, retryDelay: 100 }));
}

test('attachments: >32KB prompt, >64KB submit_result, >64KB notify_codex, read_attachment pagination, SHA-256 tamper rejection, containment, and clearHistory cleanup', () => withTempDir(async dir => {
  const dbPath = join(dir, 'plugin_data', 'bridge.sqlite3');
  initializeStore(dbPath);
  bindConversationDirect(dbPath, CONV_ID);
  bindCodexChat(dbPath, { conversation_id: CONV_ID, delivery_mode: 'poll_only' });

  const codexMcp = createBridgeMcpDispatcher({ dbPath, role: 'codex' });
  const agyMcp = createBridgeMcpDispatcher({ dbPath, role: 'antigravity' });

  // 1. MAX_PROMPT + 1 still rejects cleanly, while >32KB prompt succeeds and auto-offloads!
  await assert.rejects(
    () => sendTask(dbPath, { prompt: 'x'.repeat(MAX_PROMPT + 1) }),
    /up to/i
  );

  const promptLines = [];
  for (let i = 1; i <= 900; i++) {
    promptLines.push(`Prompt line ${String(i).padStart(4, '0')}: ${'A'.repeat(40)}`);
  }
  const largePrompt = promptLines.join('\n');
  assert.ok(largePrompt.length > INLINE_PROMPT_LIMIT);

  const sent = await sendTask(dbPath, {
    prompt: largePrompt,
    title: 'Large Prompt Job',
    attachments: [
      { title: 'Architecture Diff', content: 'diff --git a/foo.js b/foo.js\n+const ok = true;\n', ext: 'diff' }
    ]
  });
  assert.equal(sent.attachments.length, 2);
  const promptAtt = sent.attachments.find(a => a.source_kind === 'task_prompt');
  const explicitAtt = sent.attachments.find(a => a.source_kind === 'task_attachment');
  assert.ok(promptAtt);
  assert.ok(explicitAtt);
  assert.equal(explicitAtt.ext, 'diff');
  assert.equal(existsSync(promptAtt.file_path), true);
  assert.ok(promptAtt.file_path.startsWith(join(dirname(dbPath), 'attachments')));

  const taskDetailBefore = getTaskDetail(dbPath, sent.task_id);
  assert.ok(taskDetailBefore.prompt.length < INLINE_PROMPT_LIMIT, 'DB prompt must be compact envelope');
  assert.match(taskDetailBefore.prompt, new RegExp(promptAtt.id));

  // 2. >64KB submit_result auto-offloads and reconstructs byte-for-byte via read_attachment pagination on both roles!
  const resultLines = [];
  for (let i = 1; i <= 1500; i++) {
    resultLines.push(`Result row ${String(i).padStart(4, '0')} — UTF-8 校验 🚀 ${'B'.repeat(42)}`);
  }
  const largeResult = resultLines.join('\n');
  assert.ok(largeResult.length > INLINE_RESULT_LIMIT);

  const sub = submitResult(dbPath, { task_id: sent.task_id, result: largeResult });
  assert.equal(sub.status, 'done');
  assert.equal(sub.attachments.length, 3);
  const resultAtt = sub.attachments.find(a => a.source_kind === 'task_result');
  assert.ok(resultAtt);

  const pollRes = await getResult(dbPath, { task_id: sent.task_id });
  assert.equal(pollRes.attachments.length, 3);
  assert.ok(pollRes.result.length < INLINE_RESULT_LIMIT);

  // Paginate resultAtt via codex MCP read_attachment (500 lines at a time) and verify exact lossless reconstruction
  const reconstructed = [];
  let cursor = 1;
  let pages = 0;
  while (cursor !== null) {
    pages++;
    const mcpPage = await codexMcp.handleMessage({
      jsonrpc: '2.0',
      id: 100 + pages,
      method: 'tools/call',
      params: {
        name: 'read_attachment',
        arguments: {
          attachment_id: resultAtt.id,
          start_line: cursor,
          max_lines: 500
        }
      }
    });
    assert.equal(Boolean(mcpPage.result.isError), false);
    const parsed = JSON.parse(mcpPage.result.content[0].text);
    assert.equal(parsed.sha256_verified, true);
    assert.equal(parsed.total_lines, 1500);
    reconstructed.push(parsed.content);
    cursor = parsed.has_more ? parsed.next_start_line : null;
  }
  assert.equal(pages, 3);
  assert.equal(reconstructed.join('\n'), largeResult);

  // Antigravity role also has read_attachment
  const agyRead = await agyMcp.handleMessage({
    jsonrpc: '2.0',
    id: 201,
    method: 'tools/call',
    params: {
      name: 'read_attachment',
      arguments: { attachment_id: promptAtt.id, start_line: 899, max_lines: 10 }
    }
  });
  assert.equal(Boolean(agyRead.result.isError), false);
  const agySlice = JSON.parse(agyRead.result.content[0].text);
  assert.equal(agySlice.returned_lines, 2);
  assert.equal(agySlice.has_more, false);
  assert.match(agySlice.content, /Prompt line 0900/);

  // 3. >64KB notify_codex message auto-offloads cleanly
  const largeNotifBody = 'NOTIF_START\n' + 'N'.repeat(INLINE_RESULT_LIMIT + 4000) + '\nNOTIF_END';
  const notif = await notifyCodex(dbPath, {
    conversation_id: CONV_ID,
    summary: 'Large diagnostics bundle ready',
    message: largeNotifBody
  }, { codexCli: null });
  assert.equal(notif.attachments.length, 1);
  const notifAtt = notif.attachments[0];
  assert.equal(existsSync(notifAtt.file_path), true);
  const notifDetail = await getNotification(dbPath, { message_id: notif.message_id });
  assert.ok(notifDetail.message.length < INLINE_RESULT_LIMIT);
  assert.equal(notifDetail.attachments[0].id, notifAtt.id);

  // 4. SHA-256 tamper detection on disk file
  const originalBytes = readFileSync(explicitAtt.file_path);
  writeFileSync(explicitAtt.file_path, Buffer.concat([originalBytes, Buffer.from('\ntampered')]));
  assert.throws(
    () => readAttachment(dbPath, { attachment_id: explicitAtt.id, verify_sha256: true }),
    err => err instanceof BridgeError && err.code === 'ATTACHMENT_INTEGRITY_ERROR'
  );
  assert.throws(
    () => getAttachmentContent(dbPath, { id: explicitAtt.id }),
    err => err instanceof BridgeError && err.code === 'ATTACHMENT_INTEGRITY_ERROR'
  );
  // Restore untampered bytes
  writeFileSync(explicitAtt.file_path, originalBytes);
  assert.equal(getAttachmentContent(dbPath, { id: explicitAtt.id }).sha256_verified, true);

  // 5. Security: path traversal & forged DB rel_path / symlink containment rejection on read_attachment and /api/attachment!
  assert.throws(
    () => readAttachment(dbPath, { attachment_id: '../bridge.sqlite3' }),
    err => err instanceof BridgeError && err.code === 'INVALID_ATTACHMENT_ID'
  );

  const outsideSecret = join(dir, 'outside-secret.txt');
  writeFileSync(outsideSecret, 'TOP_SECRET_HOST_FILE', 'utf8');

  const rawDb = new DatabaseSync(dbPath);
  let symlinkCreated = false;
  const symlinkRel = '2026-12/att_222222222222222222222222_000000000000.txt';
  const symlinkFull = join(dirname(dbPath), 'attachments', '2026-12', 'att_222222222222222222222222_000000000000.txt');
  try {
    rawDb.prepare(`
      INSERT INTO attachments (
        id, source_kind, source_id, conversation_id, field_name, title, ext,
        rel_path, sha256, byte_size, char_count, line_count, preview_head, preview_tail, created
      ) VALUES (?, 'task_attachment', ?, ?, 'attachment', 'Evil Traversal', 'txt', ?, ?, 20, 20, 1, 'x', 'x', 1800000000)
    `).run(
      'att_111111111111111111111111',
      sent.task_id,
      CONV_ID,
      '../../outside-secret.txt',
      '0'.repeat(64)
    );

    // Also test symlink inside attachments/ pointing outside if OS permits creating symlinks
    try {
      mkdirSync(dirname(symlinkFull), { recursive: true });
      symlinkSync(outsideSecret, symlinkFull);
      symlinkCreated = true;
      rawDb.prepare(`
        INSERT INTO attachments (
          id, source_kind, source_id, conversation_id, field_name, title, ext,
          rel_path, sha256, byte_size, char_count, line_count, preview_head, preview_tail, created
        ) VALUES (?, 'task_attachment', ?, ?, 'attachment', 'Evil Symlink', 'txt', ?, ?, 20, 20, 1, 'x', 'x', 1800000000)
      `).run(
        'att_222222222222222222222222',
        sent.task_id,
        CONV_ID,
        symlinkRel,
        '0'.repeat(64)
      );
    } catch {}
  } finally {
    rawDb.close();
  }

  assert.throws(
    () => readAttachment(dbPath, { attachment_id: 'att_111111111111111111111111', verify_sha256: false }),
    err => err instanceof BridgeError && err.code === 'ATTACHMENT_UNSAFE_PATH'
  );
  if (symlinkCreated) {
    assert.throws(
      () => readAttachment(dbPath, { attachment_id: 'att_222222222222222222222222', verify_sha256: false }),
      err => err instanceof BridgeError && err.code === 'ATTACHMENT_UNSAFE_PATH'
    );
    try { unlinkSync(symlinkFull); } catch {}
  }

  // Verify HTTP GET /api/attachment and POST /api/clear-history
  const ui = await startBridgeWebUi({
    dbPath,
    port: 0,
    token: UI_TOKEN,
    env: { AGY_CODEX_BRIDGE_TEST_EPHEMERAL_PORT: '1' }
  });
  try {
    const base = `http://127.0.0.1:${ui.port}`;
    const headers = { 'X-Sidecar-Token': UI_TOKEN, 'Content-Type': 'application/json' };

    const traversalRes = await fetch(`${base}/api/attachment?id=att_111111111111111111111111`, { headers });
    assert.equal(traversalRes.status, 400);

    const validAttRes = await fetch(`${base}/api/attachment?id=${resultAtt.id}&max_bytes=1024`, { headers });
    assert.equal(validAttRes.status, 200);
    const validAttJson = await validAttRes.json();
    assert.equal(validAttJson.truncated, true);
    assert.ok(validAttJson.returned_bytes <= 1024);

    // Clear history via POST /api/clear-history -> deletes terminal task's 3 attachment files while preserving active notification attachment!
    const clearRes = await fetch(`${base}/api/clear-history`, { method: 'POST', headers, body: '{}' });
    assert.equal(clearRes.status, 200);
    assert.equal(existsSync(promptAtt.file_path), false);
    assert.equal(existsSync(resultAtt.file_path), false);
    assert.equal(existsSync(explicitAtt.file_path), false);
    assert.equal(existsSync(notifAtt.file_path), true, 'Unprocessed notification attachment must remain intact');
  } finally {
    await ui.close();
  }

  // Acknowledge & clear processed notification -> deletes notifAtt from disk too!
  ackNotification(dbPath, { message_id: notif.message_id });
  clearProcessedNotifications(dbPath, {});
  assert.equal(existsSync(notifAtt.file_path), false);

  // Calling clearHistory on empty state succeeds cleanly
  const emptyClear = clearHistory(dbPath, {});
  assert.equal(emptyClear.deleted_count, 0);

  // 6. Verify countUtf8Lines matches readAttachment across \n, \r\n, and \r, and >512KB attachment fetches untruncated
  assert.equal(countUtf8Lines('a\r\nb\rc\nd'), 4);
  const over512Kb = 'BIG_620KB_START\n' + 'M'.repeat(640_000) + '\nBIG_620KB_END';
  const t1 = await sendTask(dbPath, { prompt: 'Old task 1', attachments: [{ title: 'Old Att', content: 'old-1' }] });
  submitResult(dbPath, { task_id: t1.task_id, result: 'done-1' });
  const t2 = await sendTask(dbPath, { prompt: 'Recent big task' });
  const sub2 = submitResult(dbPath, { task_id: t2.task_id, result: over512Kb });
  const big620Att = sub2.attachments.find(a => a.source_kind === 'task_result');
  assert.ok(big620Att.byte_size > 600_000);

  const fullFetched = getAttachmentContent(dbPath, {
    id: big620Att.id,
    max_bytes: big620Att.byte_size + 1024
  });
  assert.equal(fullFetched.truncated, false);
  assert.equal(fullFetched.content, over512Kb);

  // 7. Retention pruning deletes older terminal tasks + orphaned disk files while preserving newest retained items!
  const oldAttPath = t1.attachments[0].file_path;
  assert.equal(existsSync(oldAttPath), true);
  const pruned = pruneHistoryByRetention(dbPath, { maxTerminalTasks: 1 });
  assert.equal(pruned.pruned_tasks_count, 1);
  assert.equal(existsSync(oldAttPath), false, 'Retention pruning must remove orphaned attachment files on disk');
  assert.equal(existsSync(big620Att.file_path), true, 'Retained recent task attachment must remain on disk');
}));
