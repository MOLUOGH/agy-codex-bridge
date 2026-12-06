import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  MAX_INLINE_CODEX_QUEUE_CHARS,
  MAX_WIN32_ESCAPED_QUEUE_CHARS,
  clearCodexCliCache,
  enqueueCodexNotificationViaCli,
  estimateWin32QuotedArgLength,
  formatNotificationForCodexQueue,
  isCodexThreadCurrentlyBusy,
  lookupCodexThreadMetadata,
  normalizeCandidateBinary,
  resolveCodexCliCommand,
  resolveLatestCodexSqliteFile,
  resolveNpmCodexWrapperToNodeArgs
} from '../lib/codex-notify.mjs';
import {
  BridgeError,
  MAX_EVIDENCE_PATHS,
  MAX_SUMMARY,
  ackNotification,
  authorizeConversation,
  bindCodexChat,
  bindConversationDirect,
  clearProcessedNotifications,
  getNotification,
  getNotifications,
  getStatus,
  initializeStore,
  notifyCodex,
  sendTask
} from '../lib/store.mjs';

const { DatabaseSync } = process.getBuiltinModule?.('node:sqlite')
  || createRequire(import.meta.url)('node:sqlite');

const SOURCE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CONV_A = '10000000-0000-4000-8000-000000000002';
const CONV_B = '10000000-0000-4000-8000-000000000001';
const CONV_UNAUTH = '10000000-0000-4000-8000-000000000003';
const THREAD_A = '0195f2c0-1000-7000-8000-000000000001';
const THREAD_B = '0195f2c0-2000-7000-8000-000000000002';
const THREAD_UNAUTH = '0195f2c0-9999-7999-8999-999999999999';

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-bridge-notify-test-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      clearCodexCliCache();
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 });
      } catch {}
    });
}

function initMockCodexSqliteDir(codexDir) {
  mkdirSync(codexDir, { recursive: true });

  const sdb = new DatabaseSync(join(codexDir, 'state_5.sqlite'));
  sdb.exec(`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      name TEXT,
      cwd TEXT NOT NULL,
      archived INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    );
  `);
  sdb.close();

  const qdb = new DatabaseSync(join(codexDir, 'queue_1.sqlite'));
  qdb.exec(`
    CREATE TABLE queued_items (
      id TEXT PRIMARY KEY NOT NULL,
      thread_id TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      queue_order INTEGER NOT NULL,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL
    );
  `);
  qdb.close();

  const hdb = new DatabaseSync(join(codexDir, 'thread_history_1.sqlite'));
  hdb.exec(`
    CREATE TABLE thread_turns (
      thread_id TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      rollout_ordinal INTEGER NOT NULL,
      status TEXT NOT NULL,
      started_at INTEGER,
      completed_at INTEGER,
      PRIMARY KEY (thread_id, turn_id)
    );
    CREATE TABLE thread_items (
      thread_id TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      item_id TEXT NOT NULL,
      rollout_ordinal INTEGER NOT NULL,
      created_at_ms INTEGER NOT NULL,
      item_json TEXT NOT NULL,
      item_type TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (thread_id, turn_id, item_id)
    );
    CREATE INDEX idx_thread_items_user_messages
      ON thread_items(thread_id, rollout_ordinal)
      WHERE item_type = 'userMessage';
  `);
  hdb.close();
}

test('notify_codex: enforces strict conversation/Codex authorization and validates boundary inputs', () => withTempDir(async dir => {
  const dbPath = join(dir, 'bridge.sqlite3');
  initializeStore(dbPath);

  // 1. Unbound bridge rejects notifyCodex and bindCodexChat
  await assert.rejects(
    () => notifyCodex(dbPath, { summary: 'No binding yet' }, { codexCli: null }),
    err => err instanceof BridgeError && err.code === 'UNBOUND'
  );
  assert.throws(
    () => bindCodexChat(dbPath, { codex_thread_id: THREAD_A }),
    err => err instanceof BridgeError && err.code === 'UNBOUND'
  );

  bindConversationDirect(dbPath, CONV_A, { codex_thread_id: THREAD_A });
  authorizeConversation(dbPath, CONV_B, { codex_thread_id: THREAD_B, makeDefault: false });

  // 2. Unauthorized conversation_id rejected on both notifyCodex and bindCodexChat
  await assert.rejects(
    () => notifyCodex(dbPath, { conversation_id: CONV_UNAUTH, summary: 'Unauthorized conv' }, { codexCli: null }),
    err => err instanceof BridgeError && err.code === 'UNAUTHORIZED_CONVERSATION'
  );
  assert.throws(
    () => bindCodexChat(dbPath, { conversation_id: CONV_UNAUTH, codex_thread_id: THREAD_A }),
    err => err instanceof BridgeError && err.code === 'UNAUTHORIZED_CONVERSATION'
  );

  // 3. Unauthorized codex_thread_id OR cross-wired (CONV_A -> THREAD_B) rejected strictly!
  await assert.rejects(
    () => notifyCodex(dbPath, { codex_thread_id: THREAD_UNAUTH, summary: 'Unapproved thread' }, { codexCli: null }),
    err => err instanceof BridgeError && err.code === 'UNAUTHORIZED_CODEX_CHAT'
  );
  await assert.rejects(
    () => notifyCodex(dbPath, { conversation_id: CONV_A, codex_thread_id: THREAD_B, summary: 'Cross-wired' }, { codexCli: null }),
    err => err instanceof BridgeError && err.code === 'UNAUTHORIZED_CODEX_CHAT'
  );

  // 4. Input boundary validation: summary, evidence_paths, delivery_mode, message_id/notification_id
  await assert.rejects(() => notifyCodex(dbPath, { summary: '   ' }, { codexCli: null }), /non-empty string/);
  await assert.rejects(() => notifyCodex(dbPath, { summary: 'bad\0byte' }, { codexCli: null }), /non-empty string/);
  await assert.rejects(() => notifyCodex(dbPath, { summary: 's'.repeat(MAX_SUMMARY + 1) }, { codexCli: null }), /up to/);
  await assert.rejects(
    () => notifyCodex(dbPath, { summary: 'ok', evidence_paths: 'not-an-array' }, { codexCli: null }),
    err => err instanceof BridgeError && err.code === 'INVALID_EVIDENCE_PATHS'
  );
  await assert.rejects(
    () => notifyCodex(dbPath, { summary: 'ok', evidence_paths: [''] }, { codexCli: null }),
    err => err instanceof BridgeError && err.code === 'INVALID_EVIDENCE_PATHS'
  );
  await assert.rejects(
    () => notifyCodex(dbPath, { summary: 'ok', evidence_paths: ['bad\nnewline.txt'] }, { codexCli: null }),
    err => err instanceof BridgeError && err.code === 'INVALID_EVIDENCE_PATHS'
  );
  await assert.rejects(
    () => notifyCodex(
      dbPath,
      { summary: 'ok', evidence_paths: Array.from({ length: MAX_EVIDENCE_PATHS + 1 }, (_, i) => `/p/${i}`) },
      { codexCli: null }
    ),
    err => err instanceof BridgeError && err.code === 'INVALID_EVIDENCE_PATHS'
  );

  assert.throws(
    () => bindCodexChat(dbPath, { conversation_id: CONV_A, delivery_mode: 'auto', codex_thread_id: null }),
    err => err instanceof BridgeError && err.code === 'MISSING_CODEX_THREAD'
  );
  await assert.rejects(
    () => getNotification(dbPath, { message_id: 'a', notification_id: 'b' }),
    err => err instanceof BridgeError && err.code === 'INVALID_ARGS'
  );
  await assert.rejects(
    () => getNotification(dbPath, {}),
    err => err instanceof BridgeError && err.code === 'MISSING_ARG'
  );
  await assert.rejects(
    () => getNotification(dbPath, { message_id: 'non-existent-id' }),
    err => err instanceof BridgeError && err.code === 'UNKNOWN_NOTIFICATION'
  );

  // 5. Large message (>32k Windows CreateProcessW limit) truncates inline CLI text safely while preserving full message in SQLite!
  const hugeBody = 'Detailed trace line. '.repeat(2600); // ~54,600 chars (< MAX_RESULT 64,000, > 32,767)
  let capturedCliText = '';
  const nHuge = await notifyCodex(
    dbPath,
    {
      conversation_id: CONV_B,
      title: 'Large Payload Test',
      summary: '54k message test',
      message: hugeBody,
      evidence_paths: ['D:/tmp/a.log', 'D:/tmp/a.log', 'D:/tmp/b.log'] // dedupes to 2!
    },
    {
      enqueueCodexFn: async ({ text }) => {
        capturedCliText = text;
        return {
          cliAvailable: true,
          queued: true,
          wakeAttempted: true,
          wakeSucceeded: false,
          codexQueueId: '0195f2c0-0000-7000-8000-000000000001',
          resolvedThreadId: THREAD_B
        };
      }
    }
  );
  assert.ok(capturedCliText.length <= MAX_INLINE_CODEX_QUEUE_CHARS);
  assert.match(capturedCliText, /Inline queue message truncated/);
  assert.deepEqual(nHuge.evidence_paths, ['D:/tmp/a.log', 'D:/tmp/b.log']);
  assert.equal(nHuge.message, hugeBody);
  assert.equal((await getNotification(dbPath, { message_id: nHuge.message_id })).message, hugeBody);
  assert.equal(formatNotificationForCodexQueue({
    notificationId: 'id-1',
    conversationId: CONV_A,
    summary: 'Short',
    evidencePaths: ['D:/tmp/x.txt']
  }).truncated, false);
}));

test('notify_codex: SQLite three-state lifecycle (saved -> delivered_to_chat -> processed_by_codex), interrupted turn guard, queue drop grace, and monotonic polling', () => withTempDir(async dir => {
  const dbPath = join(dir, 'bridge.sqlite3');
  const codexDir = join(dir, 'codex_home');
  initMockCodexSqliteDir(codexDir);

  // Seed thread in state_5.sqlite with a custom session name to test name -> canonical UUID resolution
  const sdb = new DatabaseSync(join(codexDir, 'state_5.sqlite'));
  sdb.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, 0, ?)').run(
    THREAD_A,
    'Planner Session',
    'planner-main',
    dir,
    1_700_000_000
  );
  sdb.close();

  let clock = 1_700_005_000;
  const storeOpts = {
    now: () => clock,
    codexHome: codexDir,
    codexSqliteHome: codexDir,
    pollIntervalMs: 25
  };

  bindConversationDirect(dbPath, CONV_A, storeOpts);

  // Bind by Codex session name 'planner-main' -> resolves to canonical UUID THREAD_A!
  const boundCodex = bindCodexChat(dbPath, {
    conversation_id: CONV_A,
    codex_thread_id: 'planner-main'
  }, storeOpts);
  assert.equal(boundCodex.codex_thread_id, THREAD_A);
  assert.equal(boundCodex.codex_thread_title, 'planner-main');
  assert.equal(boundCodex.codex_cwd, dir);

  // Mock codex queue CLI writing into queue_1.sqlite (simulating Windows Desktop idle --resume warning)
  const qItemId1 = '0195f2c0-1111-7111-8111-111111111111';
  const clientId1 = '0195f2c0-2222-7222-8222-222222222222';
  const mockEnqueueIdle = async ({ threadId, text }) => {
    const qdb = new DatabaseSync(join(codexDir, 'queue_1.sqlite'));
    qdb.prepare('INSERT INTO queued_items VALUES (?, ?, ?, 0, ?, ?)').run(
      qItemId1,
      threadId,
      JSON.stringify({
        UserInput: {
          content: [{ type: 'text', text, text_elements: [] }],
          client_id: clientId1
        }
      }),
      clock * 1000,
      clock * 1000
    );
    qdb.close();
    return {
      cliAvailable: true,
      queued: true,
      wakeAttempted: true,
      wakeSucceeded: false,
      codexQueueId: qItemId1,
      resolvedThreadId: threadId,
      resumeWarning: 'Warning: message was queued, but could not resume thread: start a local daemon'
    };
  };

  // Stage 1: Idle Windows Desktop host queues message -> status MUST be 'saved' (已保存), wake_succeeded: false
  const sent1 = await notifyCodex(dbPath, {
    summary: 'Standalone metric check passed',
    evidence_paths: [join(dir, 'metrics.json')]
  }, { ...storeOpts, enqueueCodexFn: mockEnqueueIdle });

  assert.equal(sent1.status, 'saved');
  assert.equal(sent1.status_label, '已保存');
  assert.equal(sent1.transport_status, 'queued_in_codex');
  assert.equal(sent1.wake_attempted, true);
  assert.equal(sent1.wake_succeeded, false);
  assert.match(sent1.host_capability_note, /stdio/);

  // Stage 2: Async wait_seconds wakes up immediately when Codex pops item into an inProgress turn -> 'delivered_to_chat' (已送达聊天)!
  const waitDeliveredPromise = getNotification(
    dbPath,
    { message_id: sent1.message_id, wait_seconds: 5 },
    storeOpts
  );
  setTimeout(() => {
    clock += 1;
    const qdb = new DatabaseSync(join(codexDir, 'queue_1.sqlite'));
    qdb.prepare('DELETE FROM queued_items WHERE id = ?').run(qItemId1);
    qdb.close();

    const hdb = new DatabaseSync(join(codexDir, 'thread_history_1.sqlite'));
    hdb.prepare('INSERT INTO thread_turns VALUES (?, ?, 1, ?, ?, NULL)').run(
      THREAD_A,
      'turn-101',
      'inProgress',
      clock
    );
    hdb.prepare('INSERT INTO thread_items VALUES (?, ?, ?, 1, ?, ?, ?)').run(
      THREAD_A,
      'turn-101',
      'item-user-101',
      clock * 1000,
      JSON.stringify({
        type: 'userMessage',
        id: 'item-user-101',
        clientId: clientId1,
        content: [{ type: 'text', text: 'Standalone metric check passed', text_elements: [] }]
      }),
      'userMessage'
    );
    hdb.close();
  }, 60);

  const deliveredSnap = await waitDeliveredPromise;
  assert.equal(deliveredSnap.status, 'delivered_to_chat');
  assert.equal(deliveredSnap.status_label, '已送达聊天');
  assert.equal(deliveredSnap.transport_status, 'chat_turn_in_progress');
  assert.equal(deliveredSnap.codex_turn_id, 'turn-101');

  // Stage 2b: If turn ends as 'interrupted', it MUST stay 'delivered_to_chat' (NOT falsely 'processed_by_codex'!)
  clock += 2;
  {
    const hdb = new DatabaseSync(join(codexDir, 'thread_history_1.sqlite'));
    hdb.prepare(`UPDATE thread_turns SET status = 'interrupted', completed_at = ? WHERE turn_id = 'turn-101'`).run(clock);
    hdb.close();
  }
  const interruptedSnap = await getNotification(dbPath, { message_id: sent1.message_id }, storeOpts);
  assert.equal(interruptedSnap.status, 'delivered_to_chat');
  assert.equal(interruptedSnap.transport_status, 'chat_turn_incomplete');
  assert.equal(interruptedSnap.codex_turn_status, 'interrupted');

  // Stage 3: When turn completes cleanly ('completed'), status advances to 'processed_by_codex' (Codex 已处理)!
  clock += 2;
  {
    const hdb = new DatabaseSync(join(codexDir, 'thread_history_1.sqlite'));
    hdb.prepare(`UPDATE thread_turns SET status = 'completed', completed_at = ? WHERE turn_id = 'turn-101'`).run(clock);
    hdb.close();
  }
  const processedSnap = await getNotification(dbPath, { message_id: sent1.message_id }, storeOpts);
  assert.equal(processedSnap.status, 'processed_by_codex');
  assert.equal(processedSnap.status_label, 'Codex 已处理');
  assert.equal(processedSnap.transport_status, 'chat_turn_completed');

  // Test queue-drop grace window + monotonicity when MCP get_notifications already delivered
  const qItemId2 = '0195f2c0-3333-7333-8333-333333333333';
  const sent2 = await notifyCodex(dbPath, {
    summary: 'Queue drop test'
  }, {
    ...storeOpts,
    enqueueCodexFn: async ({ threadId, text }) => {
      const qdb = new DatabaseSync(join(codexDir, 'queue_1.sqlite'));
      qdb.prepare('INSERT INTO queued_items VALUES (?, ?, ?, 1, ?, ?)').run(
        qItemId2,
        threadId,
        JSON.stringify({ UserInput: { content: [{ type: 'text', text }], client_id: 'cid-2' } }),
        clock * 1000,
        clock * 1000
      );
      qdb.close();
      return {
        cliAvailable: true,
        queued: true,
        wakeAttempted: true,
        wakeSucceeded: false,
        codexQueueId: qItemId2,
        resolvedThreadId: threadId
      };
    }
  });

  // Delete from queued_items without inserting into thread_items:
  // within 1s (< 3s grace), stays queued_in_codex; after 4s (>= 3s grace), becomes queue_dropped while staying 'saved'!
  {
    const qdb = new DatabaseSync(join(codexDir, 'queue_1.sqlite'));
    qdb.prepare('DELETE FROM queued_items WHERE id = ?').run(qItemId2);
    qdb.close();
  }
  clock += 1;
  assert.equal((await getNotification(dbPath, { message_id: sent2.message_id }, storeOpts)).transport_status, 'queued_in_codex');
  clock += 4;
  const droppedSnap = await getNotification(dbPath, { message_id: sent2.message_id }, storeOpts);
  assert.equal(droppedSnap.status, 'saved');
  assert.equal(droppedSnap.status_label, '已保存');
  assert.equal(droppedSnap.transport_status, 'queue_dropped');

  // Even after queue_dropped, Codex can still fetch via getNotifications -> 'delivered_to_chat' -> never downgraded back to 'saved'!
  const pulled = getNotifications(dbPath, { conversation_id: CONV_A }, storeOpts);
  assert.equal(pulled.notifications.find(n => n.message_id === sent2.message_id).status, 'delivered_to_chat');
  clock += 5;
  assert.equal((await getNotification(dbPath, { message_id: sent2.message_id }, storeOpts)).status, 'delivered_to_chat');

  // Also test send_task with codex_thread_id auto-pairing + CLI failure fallback to 'saved'
  authorizeConversation(dbPath, CONV_B, { makeDefault: false, ...storeOpts });
  await sendTask(dbPath, {
    prompt: 'Pair via send_task',
    conversation_id: CONV_B,
    codex_thread_id: THREAD_B
  }, storeOpts);

  const fallbackNotif = await notifyCodex(dbPath, {
    conversation_id: CONV_B,
    summary: 'Fallback when codex queue errors'
  }, {
    ...storeOpts,
    enqueueCodexFn: async () => ({
      cliAvailable: true,
      queued: false,
      wakeAttempted: true,
      wakeSucceeded: false,
      error: 'codex queue failed: session log unavailable'
    })
  });
  assert.equal(fallbackNotif.status, 'saved');
  assert.equal(fallbackNotif.status_label, '已保存');
  assert.equal(fallbackNotif.delivery_mode, 'poll_only');
  assert.match(fallbackNotif.host_capability_note, /session log unavailable/);

  // Clear processed notifications deletes sent1 while preserving sent2 & fallbackNotif
  const cleared = clearProcessedNotifications(dbPath, {}, storeOpts);
  assert.equal(cleared.deleted_count, 1);
  assert.equal(getStatus(dbPath, {}, storeOpts).notification_counts.total, 2);

  // Regression A: Notification queued for 20s while Codex is busy MUST NOT be falsely marked 'queue_dropped'
  // in the brief projection window right when Codex pops it from queue_1.sqlite!
  const qItemIdBusyLong = '0195f2c0-4444-7444-8444-444444444444';
  const sentBusyLong = await notifyCodex(dbPath, {
    conversation_id: CONV_A,
    summary: 'Long 20s busy queue wait'
  }, {
    ...storeOpts,
    enqueueCodexFn: async ({ threadId, text }) => {
      const qdb = new DatabaseSync(join(codexDir, 'queue_1.sqlite'));
      qdb.prepare('INSERT INTO queued_items VALUES (?, ?, ?, 2, ?, ?)').run(
        qItemIdBusyLong,
        threadId,
        JSON.stringify({ UserInput: { content: [{ type: 'text', text }], client_id: 'cid-long' } }),
        clock * 1000,
        clock * 1000
      );
      qdb.close();
      return {
        cliAvailable: true,
        queued: true,
        wakeAttempted: true,
        wakeSucceeded: false,
        codexQueueId: qItemIdBusyLong,
        resolvedThreadId: threadId
      };
    }
  });
  clock += 20; // 20s later, Codex finishes Turn 1 and pops item from queue_1.sqlite
  {
    const qdb = new DatabaseSync(join(codexDir, 'queue_1.sqlite'));
    qdb.prepare('DELETE FROM queued_items WHERE id = ?').run(qItemIdBusyLong);
    qdb.close();
  }
  const justPoppedSnap = await getNotification(dbPath, { message_id: sentBusyLong.message_id }, storeOpts);
  assert.equal(justPoppedSnap.transport_status, 'queued_in_codex', 'Must grant full grace window starting from pop time, not enqueue time');

  // Regression B: getNotifications({ codex_thread_id: 'planner-main' }) resolves session name to canonical UUID THREAD_A!
  const byName = getNotifications(dbPath, { codex_thread_id: 'planner-main', status_filter: 'all', mark_delivered: false }, storeOpts);
  assert.ok(byName.notifications.some(n => n.message_id === sentBusyLong.message_id));

  // Regression C: Rebinding CONV_A to THREAD_B preserves historical notification's original codex_thread_title ('planner-main'),
  // and sendTask with codex_thread_id after poll_only restores delivery_mode = 'auto' without leaking stale title/cwd!
  bindCodexChat(dbPath, {
    conversation_id: CONV_A,
    codex_thread_id: THREAD_B,
    codex_title: 'New Backend Thread',
    codex_cwd: join(dir, 'backend')
  }, storeOpts);
  const oldSnapAfterRebind = await getNotification(dbPath, { message_id: sentBusyLong.message_id }, storeOpts);
  assert.equal(oldSnapAfterRebind.codex_thread_title, 'planner-main');

  bindCodexChat(dbPath, { conversation_id: CONV_A, delivery_mode: 'poll_only' }, storeOpts);
  await sendTask(dbPath, {
    prompt: 'Re-pair fresh thread via send_task',
    conversation_id: CONV_A,
    codex_thread_id: '0195f2c0-7777-7777-8777-777777777777'
  }, storeOpts);
  const stAfterSendPair = getStatus(dbPath, {}, storeOpts);
  assert.equal(stAfterSendPair.codex_delivery_mode, 'auto');
  assert.equal(stAfterSendPair.codex_thread_title, null);
  assert.equal(stAfterSendPair.authorized_conversations.find(c => c.conversation_id === CONV_A).codex_cwd, null);
}));

test('notify_codex CLI subcommands: bind-codex, notify-codex, notification, notifications, and ack-notification', () => withTempDir(async dir => {
  const dbPath = join(dir, 'bridge.sqlite3');
  const bridgeScript = join(SOURCE_DIR, 'scripts', 'bridge.mjs');
  const baseEnv = {
    ...process.env,
    ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
    AGY_CODEX_CLI: 'none'
  };
  const runCli = args => {
    const res = spawnSync(process.execPath, [bridgeScript, ...args, '--db', dbPath], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10000,
      env: baseEnv
    });
    assert.equal(res.status, 0, `CLI ${args[0]} failed: ${res.stderr}`);
    return JSON.parse(res.stdout.trim());
  };

  runCli(['bind', CONV_A]);
  const bc = runCli(['bind-codex', '--mode', 'poll_only']);
  assert.equal(bc.delivery_mode, 'poll_only');

  const seededTask = await sendTask(dbPath, { prompt: 'CLI related task seed', title: 'REL-1' });

  const n = runCli([
    'notify-codex',
    '--title',
    'CLI-NOTIFY',
    '--summary',
    'CLI standalone alert',
    '--message',
    'Body from CLI',
    '--related-task',
    seededTask.task_id,
    '--evidence',
    'D:/tmp/cli-1.txt',
    '--evidence',
    'D:/tmp/cli-2.txt'
  ]);
  assert.equal(n.status, 'saved');
  assert.equal(n.status_label, '已保存');
  assert.equal(n.related_task_id, seededTask.task_id);
  assert.deepEqual(n.evidence_paths, ['D:/tmp/cli-1.txt', 'D:/tmp/cli-2.txt']);

  const peek = runCli(['notifications', '--peek']);
  assert.equal(peek.notifications[0].status, 'saved');

  const consumed = runCli(['notifications']);
  assert.equal(consumed.notifications[0].status, 'delivered_to_chat');

  const acked = runCli(['ack-notification', n.message_id, '--note', 'CLI ack ok']);
  assert.equal(acked.status, 'processed_by_codex');
  assert.equal(acked.status_label, 'Codex 已处理');

  const queried = runCli(['notification', n.message_id]);
  assert.equal(queried.status, 'processed_by_codex');
  assert.equal(queried.ack_note, 'CLI ack ok');
}));

test('notify_codex real codex.exe e2e: idle stdio wakeup warning vs busy-turn automatic next-input delivery & completion', async t => {
  clearCodexCliCache();
  const realCodex = resolveCodexCliCommand();
  if (!realCodex) {
    t.skip('Local codex CLI not installed on this runner');
    return;
  }

  await withTempDir(async dir => {
    const codexHome = join(dir, 'codex_home');
    const wsDir = join(dir, 'ws');
    const dbPath = join(dir, 'bridge.sqlite3');
    mkdirSync(codexHome, { recursive: true });
    mkdirSync(wsDir, { recursive: true });

    let nextTurnDelayMs = 40;
    let mockTurnCount = 0;

    const mockServer = createServer(async (req, res) => {
      for await (const _ of req) {}
      const delayMs = nextTurnDelayMs;
      if (delayMs > 0) await delay(delayMs);
      mockTurnCount++;
      const respId = `resp_${mockTurnCount}`;
      const msgId = `msg_${mockTurnCount}`;
      const text = `Mock Codex Reply #${mockTurnCount}`;

      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      const sendSse = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      const item = {
        id: msgId,
        type: 'message',
        status: 'completed',
        role: 'assistant',
        content: [{ type: 'output_text', text, annotations: [] }]
      };
      sendSse('response.created', { type: 'response.created', response: { id: respId, object: 'response', status: 'in_progress', output: [] } });
      sendSse('response.output_item.added', { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } });
      sendSse('response.output_text.delta', { type: 'response.output_text.delta', item_id: msgId, output_index: 0, content_index: 0, delta: text });
      sendSse('response.output_item.done', { type: 'response.output_item.done', output_index: 0, item });
      sendSse('response.completed', {
        type: 'response.completed',
        response: {
          id: respId,
          object: 'response',
          status: 'completed',
          output: [item],
          usage: { input_tokens: 8, output_tokens: 4, total_tokens: 12 }
        }
      });
      res.end();
    });

    await new Promise(r => mockServer.listen(0, '127.0.0.1', r));
    const mockPort = mockServer.address().port;

    writeFileSync(join(codexHome, 'config.toml'), [
      'model = "gpt-5.4"',
      'model_provider = "mock"',
      'approval_policy = "never"',
      'sandbox_mode = "read-only"',
      '',
      '[model_providers.mock]',
      'name = "Mock Provider"',
      `base_url = "http://127.0.0.1:${mockPort}/v1"`,
      'env_key = "MOCK_API_KEY"',
      'wire_api = "responses"',
      ''
    ].join('\n'), 'utf8');

    const childEnv = {
      ...process.env,
      ...(realCodex.extraEnv || {}),
      CODEX_HOME: codexHome,
      MOCK_API_KEY: 'sk-local-mock'
    };

    const appServer = spawn(realCodex.file, [...(realCodex.prefixArgs || []), 'app-server'], {
      env: childEnv,
      cwd: wsDir,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    });

    const pending = new Map();
    const events = [];
    let rpcId = 1;
    let outBuf = '';
    appServer.stdout.setEncoding('utf8');
    appServer.stdout.on('data', chunk => {
      outBuf += chunk;
      const lines = outBuf.split(/\r?\n/);
      outBuf = lines.pop() ?? '';
      for (const l of lines) {
        if (!l.trim()) continue;
        try {
          const msg = JSON.parse(l);
          if (msg.id !== undefined && pending.has(msg.id)) {
            pending.get(msg.id)(msg);
            pending.delete(msg.id);
          } else {
            events.push(msg);
          }
        } catch {}
      }
    });

    const rpc = (method, params) => new Promise((resolvePromise, rejectPromise) => {
      const id = rpcId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        rejectPromise(new Error(`app-server RPC timed out: ${method}`));
      }, 15000);
      pending.set(id, msg => {
        clearTimeout(timer);
        if (msg.error) rejectPromise(new Error(`${method} failed: ${JSON.stringify(msg.error)}`));
        else resolvePromise(msg.result);
      });
      appServer.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

    try {
      await rpc('initialize', {
        clientInfo: { name: 'bridge-e2e-test', version: '0.4.0' },
        capabilities: { experimentalApi: true }
      });
      appServer.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'initialized', params: {} })}\n`);

      // Case 1: Idle stdio app-server thread -> notifyCodex attempts --resume, honestly reports 'saved' (queued_in_codex)
      const t1Start = await rpc('thread/start', { cwd: wsDir, approvalPolicy: 'never', sandbox: 'read-only' });
      const idleThreadId = t1Start.thread.id;
      await rpc('turn/start', { threadId: idleThreadId, input: [{ type: 'text', text: 'Warmup turn' }] });
      for (let i = 0; i < 60 && !events.some(e => e.method === 'turn/completed' && e.params?.threadId === idleThreadId); i++) {
        await delay(50);
      }

      bindConversationDirect(dbPath, CONV_A, {
        codex_thread_id: idleThreadId,
        codexHome,
        codexSqliteHome: codexHome
      });

      const storeOpts = {
        codexCli: realCodex,
        codexHome,
        codexSqliteHome: codexHome,
        env: childEnv,
        pollIntervalMs: 60
      };

      const idleNotif = await notifyCodex(dbPath, {
        conversation_id: CONV_A,
        title: 'IDLE-CHECK',
        summary: 'Notification to idle desktop stdio thread',
        evidence_paths: [join(wsDir, 'report.txt')]
      }, storeOpts);

      assert.equal(idleNotif.status, 'saved');
      assert.equal(idleNotif.status_label, '已保存');
      assert.equal(idleNotif.transport_status, 'queued_in_codex');
      assert.equal(idleNotif.wake_attempted, true);
      assert.ok(idleNotif.codex_queue_id);

      // Case 2: Busy stdio app-server thread -> notifyCodex queues while working, and Codex automatically pops & completes it on turn end!
      const t2Start = await rpc('thread/start', { cwd: wsDir, approvalPolicy: 'never', sandbox: 'read-only' });
      const busyThreadId = t2Start.thread.id;
      authorizeConversation(dbPath, CONV_B, {
        codex_thread_id: busyThreadId,
        makeDefault: false,
        codexHome,
        codexSqliteHome: codexHome
      });

      nextTurnDelayMs = 1400;
      await rpc('turn/start', { threadId: busyThreadId, input: [{ type: 'text', text: 'Long running turn' }] });
      await delay(250);
      nextTurnDelayMs = 80;

      const busyNotif = await notifyCodex(dbPath, {
        conversation_id: CONV_B,
        title: 'BUSY-NEXT-TURN',
        summary: 'Notification queued while Codex is actively working',
        evidence_paths: [join(wsDir, 'evidence.json')]
      }, storeOpts);

      // Initially queued while busy
      assert.equal(busyNotif.status, 'saved');
      assert.equal(busyNotif.transport_status, 'queued_in_codex');

      // Wait for current turn + auto-popped notification turn to complete -> reaches 'processed_by_codex' (Codex 已处理)!
      let finalSnap = busyNotif;
      for (let i = 0; i < 40 && finalSnap.status !== 'processed_by_codex'; i++) {
        await delay(100);
        finalSnap = await getNotification(dbPath, { message_id: busyNotif.message_id }, storeOpts);
      }
      assert.equal(finalSnap.status, 'processed_by_codex');
      assert.equal(finalSnap.status_label, 'Codex 已处理');
      assert.equal(finalSnap.transport_status, 'chat_turn_completed');
      assert.ok(finalSnap.codex_turn_id);
    } finally {
      const exited = new Promise(r => {
        if (appServer.exitCode !== null) r();
        else appServer.once('exit', () => r());
      });
      try { appServer.stdin.end(); } catch {}
      try { appServer.kill(); } catch {}
      await Promise.race([exited, delay(2000)]);
      await new Promise(r => mockServer.close(() => r()));
      await delay(100);
    }
  });
});

test('codex-notify hardening (H1, H4, M8, M9): win32 extensionless script rejection, pnpm/Scoop .cmd parsing, Store .exe priority, Win32 escaped arg cap, ENOENT distinction, and dynamic SQLite version selection', () => withTempDir(async dir => {
  // 1. H1: Extensionless POSIX script on win32 rejected when alone; probes .exe then .cmd siblings
  const npmBin = join(dir, 'npm-bin');
  mkdirSync(npmBin, { recursive: true });
  const extlessCodex = join(npmBin, 'codex');
  writeFileSync(extlessCodex, '#!/bin/sh\nexec node "$basedir/node_modules/@openai/codex/bin/codex.js" "$@"\n', 'utf8');
  assert.equal(normalizeCandidateBinary(extlessCodex, 'win32'), null, 'Extensionless script alone must be rejected on win32');

  // pnpm-style .cmd wrapper referencing deep .pnpm target .js via %dp0%
  const pnpmTargetJs = join(npmBin, 'global', '5', '.pnpm', 'codex', 'bin', 'codex.js');
  mkdirSync(dirname(pnpmTargetJs), { recursive: true });
  writeFileSync(pnpmTargetJs, 'console.log("pnpm codex");\n', 'utf8');
  const pnpmCmd = join(npmBin, 'codex.cmd');
  writeFileSync(
    pnpmCmd,
    '@SETLOCAL\r\n@IF EXIST "%dp0%\\node.exe" (\r\n  "%dp0%\\node.exe"  "%dp0%\\global\\5\\.pnpm\\codex\\bin\\codex.js" %*\r\n) ELSE (\r\n  node  "%dp0%\\global\\5\\.pnpm\\codex\\bin\\codex.js" %*\r\n)\r\n',
    'utf8'
  );
  const parsedPnpm = resolveNpmCodexWrapperToNodeArgs(pnpmCmd);
  assert.ok(parsedPnpm, 'Should parse target .js from pnpm .cmd wrapper');
  assert.equal(parsedPnpm.file, process.execPath);
  assert.deepEqual(parsedPnpm.prefixArgs, [resolve(pnpmTargetJs)]);

  // Extensionless path now resolves via .cmd sibling -> node + pnpmTargetJs!
  const resolvedViaCmdSibling = normalizeCandidateBinary(extlessCodex, 'win32');
  assert.deepEqual(resolvedViaCmdSibling?.prefixArgs, [resolve(pnpmTargetJs)]);

  // npm/pnpm .cmd wrapper referencing an extensionless JS entrypoint with `#!/usr/bin/env node` shebang
  const extlessBinDir = join(dir, 'extless-node-bin');
  const extlessJsTarget = join(extlessBinDir, 'node_modules', 'custom-codex', 'bin', 'codex');
  mkdirSync(dirname(extlessJsTarget), { recursive: true });
  writeFileSync(extlessJsTarget, '#!/usr/bin/env node\nconsole.log("shebang node");\n', 'utf8');
  const extlessTargetCmd = join(extlessBinDir, 'codex.cmd');
  writeFileSync(extlessTargetCmd, '@"%dp0%\\node.exe"  "%dp0%\\node_modules\\custom-codex\\bin\\codex" %*\r\n', 'utf8');
  const parsedShebangCmd = resolveNpmCodexWrapperToNodeArgs(extlessTargetCmd);
  assert.deepEqual(parsedShebangCmd?.prefixArgs, [resolve(extlessJsTarget)]);

  // Scoop-style .cmd shim referencing a native .exe
  const scoopRoot = join(dir, 'scoop');
  const scoopShims = join(scoopRoot, 'shims');
  const scoopExe = join(scoopRoot, 'apps', 'codex', 'current', 'codex.exe');
  mkdirSync(scoopShims, { recursive: true });
  mkdirSync(dirname(scoopExe), { recursive: true });
  writeFileSync(scoopExe, 'MZ-mock', 'utf8');
  const scoopCmd = join(scoopShims, 'codex.cmd');
  writeFileSync(scoopCmd, '@rem Scoop shim\r\n@"%~dp0..\\apps\\codex\\current\\codex.exe" %*\r\n', 'utf8');
  const parsedScoop = resolveNpmCodexWrapperToNodeArgs(scoopCmd);
  assert.equal(parsedScoop?.file, resolve(scoopExe));
  assert.deepEqual(parsedScoop?.prefixArgs, []);

  // Windows Store native codex.exe MUST take priority ahead of npm/pnpm .cmd wrappers when where.exe returns extensionless + .cmd
  const storePkgRoot = join(dir, 'WindowsApps', 'OpenAI.Codex_2.4.0_x64__2p2nqsd0c76g0');
  const storeCodexExe = join(storePkgRoot, 'app', 'resources', 'codex.exe');
  mkdirSync(dirname(storeCodexExe), { recursive: true });
  writeFileSync(storeCodexExe, 'MZ-store', 'utf8');
  const mockWinSpawn = cmd => {
    if (cmd === 'where.exe') {
      return { status: 0, stdout: `${extlessCodex}\r\n${pnpmCmd}\r\n`, stderr: '' };
    }
    if (cmd === 'reg.exe') {
      return {
        status: 0,
        stdout: [
          'HKEY_CURRENT_USER\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages\\OpenAI.Codex_2.4.0_x64__2p2nqsd0c76g0',
          `    PackageRootFolder    REG_SZ    ${storePkgRoot}`
        ].join('\r\n'),
        stderr: ''
      };
    }
    return { status: 1, stdout: '', stderr: '' };
  };
  const prioritizedCli = resolveCodexCliCommand({
    platform: 'win32',
    home: dir,
    env: { PATH: npmBin, APPDATA: dir },
    spawnSyncFn: mockWinSpawn
  });
  assert.equal(prioritizedCli?.file, storeCodexExe, 'Native Store codex.exe must take precedence over .cmd wrapper');

  // 2. H4: Win32 escaped command-line length cap (<= 24,000) & ENOENT vs non-ENOENT cliAvailable distinction
  const quoteHeavyMessage = '\\"'.repeat(7000); // 14,000 raw chars (< 16,000), but > 28,000 escaped chars on Win32!
  const formattedWin = formatNotificationForCodexQueue({
    notificationId: 'notif-quote-test',
    conversationId: CONV_A,
    summary: 'Escaped length cap check',
    message: quoteHeavyMessage,
    platform: 'win32'
  });
  assert.equal(formattedWin.truncated, true);
  assert.ok(
    estimateWin32QuotedArgLength(formattedWin.text) <= MAX_WIN32_ESCAPED_QUEUE_CHARS,
    `Expected Win32 escaped length <= ${MAX_WIN32_ESCAPED_QUEUE_CHARS}, got ${estimateWin32QuotedArgLength(formattedWin.text)}`
  );

  // Missing executable -> ENOENT -> cliAvailable: false
  const missingCliRes = await enqueueCodexNotificationViaCli({
    threadId: THREAD_A,
    text: 'ping',
    codexCli: { file: join(dir, 'definitely-missing-codex-binary.exe'), prefixArgs: [], extraEnv: {} }
  });
  assert.equal(missingCliRes.cliAvailable, false);
  assert.equal(missingCliRes.wakeAttempted, false);

  // Non-ENOENT CLI error -> cliAvailable MUST remain true!
  const failingScript = join(dir, 'failing-codex-cli.mjs');
  writeFileSync(failingScript, 'process.stderr.write("bad flag or oversized arg\\n"); process.exit(2);\n', 'utf8');
  const nonEnoentRes = await enqueueCodexNotificationViaCli({
    threadId: THREAD_A,
    text: 'ping',
    codexCli: {
      file: process.execPath,
      prefixArgs: [failingScript],
      extraEnv: process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}
    }
  });
  assert.equal(nonEnoentRes.cliAvailable, true, 'Non-ENOENT failure must not mark codex CLI as unavailable');
  assert.equal(nonEnoentRes.queued, false);
  assert.match(nonEnoentRes.error, /bad flag or oversized arg/);

  // Direct oversized raw argument on win32 (> 32,767 CreateProcessW UTF-16 limit -> synchronous ENAMETOOLONG)
  // MUST keep cliAvailable: true rather than misreporting codex CLI as missing!
  if (process.platform === 'win32') {
    const enameTooLongRes = await enqueueCodexNotificationViaCli({
      threadId: THREAD_A,
      text: 'X'.repeat(35000),
      codexCli: {
        file: process.execPath,
        prefixArgs: [failingScript],
        extraEnv: process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}
      }
    });
    assert.equal(enameTooLongRes.cliAvailable, true, 'Win32 ENAMETOOLONG must keep cliAvailable: true');
    assert.equal(enameTooLongRes.queued, false);
    assert.match(enameTooLongRes.error, /ENAMETOOLONG/i);
  }

  // 3. M8 & M9: Dynamic highest-version <prefix>_<N>.sqlite selection (state_6, queue_2, thread_history_3)
  const dynDir = join(dir, 'codex-multi-ver');
  initMockCodexSqliteDir(dynDir); // creates state_5, queue_1, thread_history_1

  const sdb6 = new DatabaseSync(join(dynDir, 'state_6.sqlite'));
  sdb6.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT NOT NULL, name TEXT, cwd TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL);');
  sdb6.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, 0, ?)').run(THREAD_B, 'Upgraded State v6', 'v6-session', dynDir, 1_700_010_000);
  sdb6.close();

  const hdb3 = new DatabaseSync(join(dynDir, 'thread_history_3.sqlite'));
  hdb3.exec('CREATE TABLE thread_turns (thread_id TEXT NOT NULL, turn_id TEXT NOT NULL, rollout_ordinal INTEGER NOT NULL, status TEXT NOT NULL, started_at INTEGER, completed_at INTEGER, PRIMARY KEY (thread_id, turn_id));');
  hdb3.prepare('INSERT INTO thread_turns VALUES (?, ?, 1, ?, ?, NULL)').run(THREAD_B, 'turn-v3-active', 'inProgress', 1_700_010_005);
  hdb3.close();

  assert.equal(resolveLatestCodexSqliteFile(dynDir, 'state', 'state_5.sqlite'), join(dynDir, 'state_6.sqlite'));
  assert.equal(resolveLatestCodexSqliteFile(dynDir, 'thread_history', 'thread_history_1.sqlite'), join(dynDir, 'thread_history_3.sqlite'));

  const metaV6 = lookupCodexThreadMetadata('v6-session', { codexSqliteDir: dynDir });
  assert.equal(metaV6.found, true);
  assert.equal(metaV6.id, THREAD_B);

  const busyV3 = isCodexThreadCurrentlyBusy(THREAD_B, { codexSqliteDir: dynDir });
  assert.equal(busyV3.busy, true);
  assert.equal(busyV3.activeTurnId, 'turn-v3-active');
}));
