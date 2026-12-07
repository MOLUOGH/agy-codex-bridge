import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  DEFAULT_READ_ATTACHMENT_CHARS,
  countUtf8Lines,
  getAttachmentsRootDir,
  sweepOrphanedDiskAttachments,
  writeManagedAttachmentFile
} from '../lib/attachments.mjs';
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

test('attachments regressions [HIGH-4, MEDIUM-7]: TOCTOU-safe orphan sweep (2m grace + SQLite recheck + 15m tmp prune) and single-line >200KB read_attachment char_offset/max_chars pagination', () => withTempDir(async dir => {
  const dbPath = join(dir, 'plugin_data', 'bridge.sqlite3');
  initializeStore(dbPath);
  bindConversationDirect(dbPath, CONV_ID);

  // 1. [HIGH-4] Multi-process TOCTOU race protection in sweepOrphanedDiskAttachments
  const freshOrphan = writeManagedAttachmentFile({
    dbPath,
    content: 'fresh in-flight >32KB attachment not yet committed in SQLite',
    title: 'Fresh In-Flight'
  });
  const concurrentCommitted = writeManagedAttachmentFile({
    dbPath,
    content: 'committed by concurrent writer after snapshot was taken',
    title: 'Concurrent Committed'
  });
  const trueStaleOrphan = writeManagedAttachmentFile({
    dbPath,
    content: 'genuinely orphaned disk file older than 2 minutes',
    title: 'Stale Orphan'
  });

  const monthDir = dirname(trueStaleOrphan.file_path);
  const freshTmp = join(monthDir, '.agy-att-fresh.tmp');
  const staleTmp = join(monthDir, '.agy-att-stale.tmp');
  writeFileSync(freshTmp, 'fresh-tmp', 'utf8');
  writeFileSync(staleTmp, 'stale-tmp', 'utf8');

  const nowSecVal = Date.now() / 1000;
  // Backdate concurrentCommitted & trueStaleOrphan to 3 minutes ago (> 120_000ms grace), and staleTmp to 20 minutes ago (> 900_000ms)
  utimesSync(concurrentCommitted.file_path, nowSecVal - 180, nowSecVal - 180);
  utimesSync(trueStaleOrphan.file_path, nowSecVal - 180, nowSecVal - 180);
  utimesSync(freshTmp, nowSecVal - 60, nowSecVal - 60);
  utimesSync(staleTmp, nowSecVal - 1200, nowSecVal - 1200);

  // Simulate Process B committing concurrentCommitted into SQLite AFTER Process A took an empty validRelPathsSet snapshot!
  const writerDb = new DatabaseSync(dbPath);
  try {
    writerDb.prepare(`
      INSERT INTO attachments (
        id, source_kind, source_id, conversation_id, field_name, title, ext,
        rel_path, sha256, byte_size, char_count, line_count, preview_head, preview_tail, created
      ) VALUES (?, 'task_prompt', '00000000-0000-4000-8000-000000000099', ?, 'prompt', ?, ?, ?, ?, ?, ?, ?, '', '', ?)
    `).run(
      concurrentCommitted.id,
      CONV_ID,
      concurrentCommitted.title,
      concurrentCommitted.ext,
      concurrentCommitted.rel_path,
      concurrentCommitted.sha256,
      concurrentCommitted.byte_size,
      concurrentCommitted.char_count,
      concurrentCommitted.line_count,
      nowSecVal
    );
  } finally {
    writerDb.close();
  }

  const sweptCount = sweepOrphanedDiskAttachments(dbPath, new Set());
  assert.equal(sweptCount, 2, 'Expected only trueStaleOrphan + staleTmp to be swept');
  assert.equal(existsSync(freshOrphan.file_path), true, 'Fresh (<2m) file must survive orphan sweep');
  assert.equal(existsSync(concurrentCommitted.file_path), true, 'SQLite re-query before unlinkSync must preserve concurrently committed attachment');
  assert.equal(existsSync(freshTmp), true, 'Fresh (<15m) .agy-att-*.tmp file must survive');
  assert.equal(existsSync(trueStaleOrphan.file_path), false, 'Unreferenced file >2m old must be unlinked');
  assert.equal(existsSync(staleTmp), false, 'Stale .agy-att-*.tmp file >15m old must be pruned');
  assert.ok(getAttachmentsRootDir(dbPath));

  // 2. [MEDIUM-7] Single-line >200KB minified JSON with surrogate pair straddling the 64,000-char boundary!
  // Put '🚀' (\uD83D\uDE80, length 2) starting at index 63,999 (so index 63,999 is high surrogate and 64,000 is low surrogate!)
  const prefixBeforeEmoji = '{"payload":"' + 'x'.repeat(63_999 - 12);
  assert.equal(prefixBeforeEmoji.length, 63_999);
  const singleLineHugeJson = prefixBeforeEmoji + '🚀' + 'y'.repeat(140_000) + '"}';
  assert.equal(countUtf8Lines(singleLineHugeJson), 1);

  const taskSingle = await sendTask(dbPath, {
    prompt: 'Single-line JSON test',
    attachments: [{ title: 'Minified Bundle', content: singleLineHugeJson, ext: 'json' }]
  });
  const jsonAtt = taskSingle.attachments[0];
  const codexMcp = createBridgeMcpDispatcher({ dbPath, role: 'codex' });

  const chunks = [];
  let lineCursor = 1;
  let charCursor = 0;
  let callCount = 0;
  while (lineCursor !== null) {
    callCount++;
    const resp = await codexMcp.handleMessage({
      jsonrpc: '2.0',
      id: 500 + callCount,
      method: 'tools/call',
      params: {
        name: 'read_attachment',
        arguments: {
          attachment_id: jsonAtt.id,
          start_line: lineCursor,
          char_offset: charCursor
        }
      }
    });
    assert.equal(Boolean(resp.result.isError), false, JSON.stringify(resp));
    const page = JSON.parse(resp.result.content[0].text);
    assert.ok(page.content.length <= DEFAULT_READ_ATTACHMENT_CHARS);
    assert.equal(page.returned_chars, page.content.length);
    // Ensure zero lone surrogates in returned slice!
    assert.equal(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(page.content),
      false,
      `Page ${callCount} split a UTF-16 surrogate pair!`
    );
    if (callCount === 1) {
      assert.equal(page.content.length, 63_999, 'First page must back off 1 char to avoid splitting surrogate pair at 63999..64000');
      assert.equal(page.line_truncated, true);
      assert.equal(page.next_start_line, 1);
      assert.equal(page.next_char_offset, 63_999);
    }
    chunks.push(page.content);
    if (page.has_more) {
      lineCursor = page.next_start_line;
      charCursor = page.line_truncated ? page.next_char_offset : 0;
    } else {
      lineCursor = null;
    }
  }
  assert.equal(callCount, 4);
  assert.equal(chunks.join(''), singleLineHugeJson);

  // Verify boundary rejections and CLI --char-offset / --max-chars
  assert.throws(
    () => readAttachment(dbPath, { attachment_id: jsonAtt.id, max_chars: 100 }),
    err => err instanceof BridgeError && err.code === 'INVALID_ARGS'
  );
  assert.throws(
    () => readAttachment(dbPath, { attachment_id: jsonAtt.id, max_chars: 300_000 }),
    err => err instanceof BridgeError && err.code === 'INVALID_ARGS'
  );
  assert.throws(
    () => readAttachment(dbPath, { attachment_id: jsonAtt.id, char_offset: -1 }),
    err => err instanceof BridgeError && err.code === 'INVALID_ARGS'
  );

  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const cliSlice = spawnSync(
    process.execPath,
    [
      join(repoRoot, 'scripts', 'bridge.mjs'),
      'read-attachment',
      jsonAtt.id,
      '--db', dbPath,
      '--char-offset', '63999',
      '--max-chars', '512'
    ],
    {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      encoding: 'utf8',
      windowsHide: true
    }
  );
  assert.equal(cliSlice.status, 0, cliSlice.stderr);
  const cliParsed = JSON.parse(cliSlice.stdout.trim());
  assert.ok(cliParsed.content.startsWith('🚀'));
  assert.equal(cliParsed.returned_chars, 512);
  assert.equal(cliParsed.line_truncated, true);
}));
