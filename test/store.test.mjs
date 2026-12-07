import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import {
  BIND_CODE_TTL_SEC,
  BIND_PREFIX,
  BridgeError,
  CURRENT_SCHEMA_VERSION,
  MAX_PROMPT,
  MAX_QUEUE_DEPTH,
  authorizeConversation,
  bindConversationDirect,
  bindFromHookPayload,
  cancelTask,
  checkStopHookPayload,
  claimNextQueuedTask,
  clearHistoryTasks,
  createBindCommand,
  finalizeTaskDelivery,
  getResult,
  getStatus,
  getTaskDetail,
  initializeStore,
  migrateLegacyDatabase,
  recordSidecarHeartbeat,
  reportProgress,
  sendTask,
  submitResult,
  unbindConversation
} from '../lib/store.mjs';
import {
  MAX_WIN32_CMDLINE_UTF16,
  deliverOneTask,
  estimateWin32CommandLineLength,
  formatIncomingBridgePrompt
} from '../lib/worker.mjs';

const { DatabaseSync } = process.getBuiltinModule?.('node:sqlite')
  || createRequire(import.meta.url)('node:sqlite');

const CONV_A = '10000000-0000-4000-8000-000000000002';
const CONV_B = '10000000-0000-4000-8000-000000000001';

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-bridge-store-test-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));
}

test('store: rejects unbound sendTask and invalid inputs', () => withTempDir(async dir => {
  const dbPath = join(dir, 'bridge.sqlite3');
  initializeStore(dbPath);

  await assert.rejects(() => sendTask(dbPath, { prompt: 'hello' }), err => err instanceof BridgeError && err.code === 'UNBOUND');

  bindConversationDirect(dbPath, CONV_A);
  await assert.rejects(() => sendTask(dbPath, { prompt: '   ' }), /non-empty string/);
  await assert.rejects(() => sendTask(dbPath, { prompt: 'bad\0null' }), /non-empty string/);
  await assert.rejects(() => sendTask(dbPath, { prompt: 'x'.repeat(MAX_PROMPT + 1) }), /up to/);
  await assert.rejects(() => sendTask(dbPath, { prompt: 'ok', wait_seconds: -1 }), /wait_seconds/);
  await assert.rejects(() => sendTask(dbPath, { prompt: 'ok', timeout_seconds: 5 }), /timeout_seconds/);
  await assert.rejects(() => sendTask(dbPath, { prompt: 'ok', timeout_seconds: 90000 }), /timeout_seconds/);
  await assert.rejects(() => sendTask(dbPath, { prompt: 'ok', conversation_id: 'not-a-uuid' }), /valid UUID/);
  await assert.rejects(() => sendTask(dbPath, { prompt: 'ok', conversation_id: CONV_B }), /not bound\/authorized/);
  await assert.rejects(
    () => sendTask(dbPath, { prompt: 'ok', expected_conversation_id: CONV_B }),
    err => err instanceof BridgeError && err.code === 'CONVERSATION_MISMATCH'
  );
}));

test('store: bind-code one-time verification, backtick tolerance, and TTL expiry', () => withTempDir(async dir => {
  const dbPath = join(dir, 'bridge.sqlite3');
  let clock = 1_700_000_000;
  const opts = { now: () => clock };

  initializeStore(dbPath);
  const created = createBindCommand(dbPath, opts);
  assert.ok(created.bind_command.startsWith(BIND_PREFIX));

  // Wrong code is ignored
  bindFromHookPayload(dbPath, {
    conversationId: CONV_A,
    lastUserInput: `${BIND_PREFIX}${'0'.repeat(24)}`
  }, opts);
  assert.equal(getStatus(dbPath, {}, opts).bound, false);

  // Backtick-wrapped exact code binds, consumes code, and injects confirmation systemMessage
  const hookRes = bindFromHookPayload(dbPath, {
    conversationId: CONV_A,
    lastUserInput: `  \`${created.bind_command}\` \n`
  }, opts);
  assert.ok(Array.isArray(hookRes.injectSteps));
  assert.match(hookRes.injectSteps[0].systemMessage.systemMessage, new RegExp(CONV_A));

  const st1 = getStatus(dbPath, {}, opts);
  assert.equal(st1.bound, true);
  assert.equal(st1.conversation_id, CONV_A);
  assert.equal(st1.bind_code_pending, false);

  // Replaying same bind command cannot hijack binding to CONV_B and returns empty object
  const replayRes = bindFromHookPayload(dbPath, {
    conversationId: CONV_B,
    lastUserInput: created.bind_command
  }, opts);
  assert.deepEqual(replayRes, {});
  assert.equal(getStatus(dbPath, {}, opts).conversation_id, CONV_A);

  // Expired bind code is rejected
  const expiredCmd = createBindCommand(dbPath, opts);
  clock += BIND_CODE_TTL_SEC + 5;
  bindFromHookPayload(dbPath, {
    conversationId: CONV_B,
    lastUserInput: expiredCmd.bind_command
  }, opts);
  assert.equal(getStatus(dbPath, {}, opts).conversation_id, CONV_A);
}));

test('store & worker: multi-turn FIFO queueing, sequential dispatch gate, and cancellation advancement', () => withTempDir(async dir => {
  const dbPath = join(dir, 'bridge.sqlite3');
  bindConversationDirect(dbPath, CONV_A);
  recordSidecarHeartbeat(dbPath);

  const t1 = await sendTask(dbPath, { prompt: 'Turn 1', title: 'First' });
  const t2 = await sendTask(dbPath, { prompt: 'Turn 2', title: 'Second' });
  const t3 = await sendTask(dbPath, { prompt: 'Turn 3', title: 'Third' });

  assert.equal(t1.queue_position, 1);
  assert.equal(t2.queue_position, 2);
  assert.equal(t3.queue_position, 3);

  const deliveredIds = [];
  const fakeDeliver = async ({ job }) => {
    deliveredIds.push(job.id);
    return { status: 'sent', error: null };
  };

  // First tick dispatches t1
  assert.equal(await deliverOneTask({ dbPath, deliverFn: fakeDeliver }), true);
  assert.deepEqual(deliveredIds, [t1.task_id]);

  // Second tick MUST NOT dispatch t2 while t1 is still 'sent'
  assert.equal(await deliverOneTask({ dbPath, deliverFn: fakeDeliver }), false);
  assert.deepEqual(deliveredIds, [t1.task_id]);

  // Queue positions for remaining queued tasks updated cleanly
  const r2WhileWaiting = await getResult(dbPath, { task_id: t2.task_id });
  const r3WhileWaiting = await getResult(dbPath, { task_id: t3.task_id });
  assert.equal(r2WhileWaiting.status, 'queued');
  assert.equal(r2WhileWaiting.queue_position, 1);
  assert.equal(r3WhileWaiting.queue_position, 2);

  // Completing t1 unlocks t2
  submitResult(dbPath, { task_id: t1.task_id, result: 'Answer 1' });
  assert.equal((await getResult(dbPath, { task_id: t1.task_id })).result, 'Answer 1');

  assert.equal(await deliverOneTask({ dbPath, deliverFn: fakeDeliver }), true);
  assert.deepEqual(deliveredIds, [t1.task_id, t2.task_id]);

  // Cancelling in-flight t2 unlocks t3!
  const cancelRes = cancelTask(dbPath, { task_id: t2.task_id, reason: 'User skipped Turn 2' });
  assert.equal(cancelRes.previous_status, 'sent');
  assert.equal(cancelRes.status, 'cancelled');

  // Late submitResult on cancelled t2 does NOT throw or overwrite cancelled status
  const lateSubmit = submitResult(dbPath, { task_id: t2.task_id, result: 'Late answer 2' });
  assert.equal(lateSubmit.status, 'cancelled');
  assert.equal(lateSubmit.accepted, false);

  // Next tick dispatches t3!
  assert.equal(await deliverOneTask({ dbPath, deliverFn: fakeDeliver }), true);
  assert.deepEqual(deliveredIds, [t1.task_id, t2.task_id, t3.task_id]);

  submitResult(dbPath, { task_id: t3.task_id, result: 'Answer 3' });
  const st = getStatus(dbPath);
  assert.equal(st.queue_counts.done, 2);
  assert.equal(st.queue_counts.cancelled, 1);
  assert.equal(st.queue_counts.queued, 0);

  // Terminal done task cannot be cancelled
  assert.throws(() => cancelTask(dbPath, { task_id: t3.task_id }), /terminal status done/);
}));

test('store: race safety when submitResult or cancelTask happens during sending, plus queue cap & clear', () => withTempDir(async dir => {
  const dbPath = join(dir, 'bridge.sqlite3');
  bindConversationDirect(dbPath, CONV_A);

  // Race 1: submitResult arrives before finalizeTaskDelivery
  const fastTask = await sendTask(dbPath, { prompt: 'Super fast' });
  const claimed1 = claimNextQueuedTask(dbPath);
  assert.equal(claimed1.id, fastTask.task_id);
  submitResult(dbPath, { task_id: fastTask.task_id, result: 'Instant reply' });
  const finalized1 = finalizeTaskDelivery(dbPath, fastTask.task_id, { status: 'sent', error: null });
  assert.equal(finalized1, false);
  assert.equal((await getResult(dbPath, { task_id: fastTask.task_id })).status, 'done');

  // Race 2: cancelTask arrives before finalizeTaskDelivery
  const cancelledDuringSend = await sendTask(dbPath, { prompt: 'Cancel mid-send' });
  const claimed2 = claimNextQueuedTask(dbPath);
  assert.equal(claimed2.id, cancelledDuringSend.task_id);
  cancelTask(dbPath, { task_id: cancelledDuringSend.task_id, reason: 'Aborted' });
  const finalized2 = finalizeTaskDelivery(dbPath, cancelledDuringSend.task_id, { status: 'sent', error: null });
  assert.equal(finalized2, false);
  assert.equal((await getResult(dbPath, { task_id: cancelledDuringSend.task_id })).status, 'cancelled');

  // Queue cap enforcement & cancel_all_queued
  for (let i = 0; i < MAX_QUEUE_DEPTH; i++) {
    await sendTask(dbPath, { prompt: `Batch ${i}` });
  }
  await assert.rejects(
    () => sendTask(dbPath, { prompt: 'Overflow' }),
    err => err instanceof BridgeError && err.code === 'QUEUE_FULL'
  );

  const cleared = cancelTask(dbPath, { task_id: null, cancel_all_queued: true });
  assert.equal(cleared.cancelled_count, MAX_QUEUE_DEPTH);
  assert.equal(getStatus(dbPath, { limit: null, status_filter: null }).queue_counts.queued, 0);

  assert.throws(() => cancelTask(dbPath, { cancel_all_queued: 'true' }), /must be a boolean/);
  assert.throws(() => cancelTask(dbPath, { task_id: 12345 }), /must be a string/);

  // Plain unbind without clearAuthorized still revokes the unbound default conversation
  const unbound = unbindConversation(dbPath);
  assert.equal(unbound.bound, false);
  await assert.rejects(
    () => sendTask(dbPath, { prompt: 'After unbind', conversation_id: CONV_A }),
    err => err instanceof BridgeError && err.code === 'UNAUTHORIZED_CONVERSATION'
  );
  await assert.rejects(
    () => sendTask(dbPath, { prompt: 'After unbind default' }),
    err => err instanceof BridgeError && err.code === 'UNBOUND'
  );
}));

test('store: multi-conversation getStatus reflects active and queued tasks on non-default authorized conversations', () => withTempDir(async dir => {
  const dbPath = join(dir, 'bridge.sqlite3');
  bindConversationDirect(dbPath, CONV_B);
  bindConversationDirect(dbPath, CONV_A); // CONV_A is default, CONV_B remains authorized

  const bActive = await sendTask(dbPath, { prompt: 'Task on B1', conversation_id: CONV_B });
  const bQueued = await sendTask(dbPath, { prompt: 'Task on B2', conversation_id: CONV_B });
  claimNextQueuedTask(dbPath);
  finalizeTaskDelivery(dbPath, bActive.task_id, { status: 'sent', error: null });

  const globalStatus = getStatus(dbPath);
  assert.equal(globalStatus.conversation_id, CONV_A);
  assert.equal(globalStatus.queue_counts.sent, 1);
  assert.equal(globalStatus.queue_counts.queued, 1);
  assert.equal(globalStatus.active_task?.task_id, bActive.task_id);
  assert.equal(globalStatus.queued_tasks.length, 1);
  assert.equal(globalStatus.queued_tasks[0].task_id, bQueued.task_id);
  assert.equal(globalStatus.queued_tasks[0].queue_position, 1);
}));

test('store: timeout expiry and legacy prototype database migration', () => withTempDir(async dir => {
  const legacyPath = join(dir, 'legacy.sqlite3');
  const legacyDb = new DatabaseSync(legacyPath);
  legacyDb.exec(`
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE jobs (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      prompt TEXT NOT NULL,
      status TEXT NOT NULL,
      result TEXT,
      error TEXT,
      updated REAL NOT NULL
    );
  `);
  legacyDb.prepare('INSERT INTO settings VALUES (?, ?)').run('conversation_id', CONV_B);
  legacyDb.prepare('INSERT INTO jobs VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    '11111111-2222-3333-4444-555555555555',
    CONV_B,
    'Legacy task prompt',
    'done',
    'Legacy answer',
    null,
    1700000100
  );
  legacyDb.close();

  const targetPath = join(dir, 'target.sqlite3');
  const mig = migrateLegacyDatabase(legacyPath, targetPath);
  assert.equal(mig.migrated, true);
  assert.equal(mig.jobsImported, 1);
  assert.equal(mig.conversationId, CONV_B);

  const st = getStatus(targetPath);
  assert.equal(st.conversation_id, CONV_B);
  assert.equal(st.recent_tasks.length, 1);
  assert.equal(st.recent_tasks[0].task_id, '11111111-2222-3333-4444-555555555555');

  // Verify timeout transition + late submitResult recovery
  let clock = 1_800_000_000;
  const opts = { now: () => clock, resultTimeoutSec: 60 };
  const t = await sendTask(targetPath, { prompt: 'Long task' }, opts);
  claimNextQueuedTask(targetPath, opts);
  finalizeTaskDelivery(targetPath, t.task_id, { status: 'sent', error: null }, opts);

  clock += 120;
  const timedOut = await getResult(targetPath, { task_id: t.task_id }, opts);
  assert.equal(timedOut.status, 'result_timeout');

  // Late callback still succeeds!
  submitResult(targetPath, { task_id: t.task_id, result: 'Recovered late result' }, opts);
  const recovered = await getResult(targetPath, { task_id: t.task_id }, opts);
  assert.equal(recovered.status, 'done');
  assert.equal(recovered.result, 'Recovered late result');
}));

test('store: custom timeout_seconds, anti-collision queue pause on timeout, and reportProgress lease renewal', () => withTempDir(async dir => {
  const dbPath = join(dir, 'bridge.sqlite3');
  let clock = 1_900_000_000;
  const opts = { now: () => clock, resultTimeoutSec: 60 };

  bindConversationDirect(dbPath, CONV_A, opts);
  authorizeConversation(dbPath, CONV_B, {
    label: 'Secondary Bench',
    workspace: 'file:///d:/workspace/bench-runner',
    makeDefault: false,
    ...opts
  });
  // Global default remains CONV_A!
  assert.equal(getStatus(dbPath, {}, opts).conversation_id, CONV_A);

  // 1. Custom per-task timeout (300s) outlives default (60s)
  const longSuite = await sendTask(
    dbPath,
    { prompt: 'Run 4-minute integration suite', title: 'JOB-LONG', timeout_seconds: 300 },
    opts
  );
  const followupQueued = await sendTask(
    dbPath,
    { prompt: 'Summarize test suite metrics', title: 'JOB-NEXT' },
    opts
  );
  assert.equal(longSuite.timeout_seconds, 300);

  const delivered = [];
  const fakeDeliver = async ({ job }) => {
    delivered.push(job.id);
    return { status: 'sent', error: null };
  };

  assert.equal(await deliverOneTask({ dbPath, deliverFn: fakeDeliver, storeOptions: opts }), true);
  assert.deepEqual(delivered, [longSuite.task_id]);

  // At +120s (> default 60s, < custom 300s), longSuite is STILL 'sent'!
  clock += 120;
  assert.equal((await getResult(dbPath, { task_id: longSuite.task_id }, opts)).status, 'sent');

  // Calling reportProgress at +250s renews the 300s lease to clock + 300s!
  clock += 130; // total +250s
  const stepProgA = reportProgress(
    dbPath,
    { task_id: longSuite.task_id, message: 'Step 2/4: Completed 500 test cases', percent: 50 },
    opts
  );
  assert.equal(stepProgA.accepted, true);
  assert.equal(stepProgA.progress_percent, 50);
  assert.equal(stepProgA.progress_count, 1);

  // At +450s (200s after reportProgress < 300s), STILL 'sent' and exposes progress to Codex!
  clock += 200;
  const midSnap = await getResult(dbPath, { task_id: longSuite.task_id }, opts);
  assert.equal(midSnap.status, 'sent');
  assert.equal(midSnap.progress, 'Step 2/4: Completed 500 test cases');
  assert.equal(midSnap.progress_percent, 50);

  // Advance +150s more (350s since last reportProgress > 300s) -> transitions to result_timeout
  clock += 150;
  const expiredSnap = await getResult(dbPath, { task_id: longSuite.task_id }, opts);
  assert.equal(expiredSnap.status, 'result_timeout');

  // CRITICAL: followupQueued on CONV_A MUST NOT barge in while longSuite is in result_timeout!
  const bTask = await sendTask(dbPath, { prompt: 'Parallel task on B', conversation_id: CONV_B }, opts);
  assert.equal(await deliverOneTask({ dbPath, deliverFn: fakeDeliver, storeOptions: opts }), true);
  assert.deepEqual(delivered, [longSuite.task_id, bTask.task_id]); // bTask delivered, followupQueued held!
  assert.equal(await deliverOneTask({ dbPath, deliverFn: fakeDeliver, storeOptions: opts }), false);

  const blockedQueuedSnap = await getResult(dbPath, { task_id: followupQueued.task_id }, opts);
  assert.equal(blockedQueuedSnap.status, 'queued');
  assert.equal(blockedQueuedSnap.queue_blocked_by_task_id, longSuite.task_id);

  // Late reportProgress recovers longSuite from result_timeout back to 'sent' and extends timeout to 600s!
  const stepProgB = reportProgress(
    dbPath,
    {
      task_id: longSuite.task_id,
      message: 'Step 4/4: Writing final report',
      percent: 90,
      extend_timeout_seconds: 600
    },
    opts
  );
  assert.equal(stepProgB.status, 'sent');
  assert.equal(stepProgB.timeout_seconds, 600);
  assert.equal((await getResult(dbPath, { task_id: longSuite.task_id }, opts)).error, null);

  // Invalid percent rejected
  assert.throws(() => reportProgress(dbPath, { task_id: longSuite.task_id, message: 'bad', percent: 120 }, opts), /percent/);

  // Completing longSuite unlocks followupQueued!
  submitResult(dbPath, { task_id: longSuite.task_id, result: 'Integration suite complete: 0 regressions' }, opts);
  assert.equal(await deliverOneTask({ dbPath, deliverFn: fakeDeliver, storeOptions: opts }), true);
  assert.deepEqual(delivered, [longSuite.task_id, bTask.task_id, followupQueued.task_id]);

  // Progress on already-done or cancelled task returns accepted: false cleanly
  assert.equal(reportProgress(dbPath, { task_id: longSuite.task_id, message: 'after done' }, opts).accepted, false);
  cancelTask(dbPath, { task_id: bTask.task_id }, opts);
  assert.equal(reportProgress(dbPath, { task_id: bTask.task_id, message: 'after cancel' }, opts).accepted, false);

  // Regression: extend_timeout_seconds < default (1800s) when send_task omitted timeout_seconds MUST NOT shrink timeout!
  const defaultTimeoutOpts = { now: () => clock };
  const defaultTask = await sendTask(dbPath, { prompt: 'Default 1800s timeout task' }, defaultTimeoutOpts);
  assert.equal(defaultTask.timeout_seconds, 1800);
  const nonShrinkingProg = reportProgress(
    dbPath,
    { task_id: defaultTask.task_id, message: 'Step 1/3', extend_timeout_seconds: 300 },
    defaultTimeoutOpts
  );
  assert.equal(nonShrinkingProg.timeout_seconds, 1800);
  assert.equal((await getResult(dbPath, { task_id: defaultTask.task_id }, defaultTimeoutOpts)).timeout_seconds, 1800);
}));

test('store: Stop Hook gatekeeper reminds at most once when idle without submit_result, and getTaskDetail/clearHistoryTasks preserve active tasks', () => withTempDir(async dir => {
  const dbPath = join(dir, 'bridge.sqlite3');
  let clock = 1_950_000_000;
  const opts = { now: () => clock, resultTimeoutSec: 60 };

  bindConversationDirect(dbPath, CONV_A, opts);
  const longPrompt = 'Instruction line\n' + 'P'.repeat(600);
  const longAnswer = 'Result header\n' + 'R'.repeat(800);

  const task = await sendTask(dbPath, { prompt: longPrompt, title: 'STOP-TEST' }, opts);
  claimNextQueuedTask(dbPath, opts);
  finalizeTaskDelivery(dbPath, task.task_id, { status: 'sent', error: null }, opts);

  const baseStopPayload = {
    conversationId: CONV_A,
    lastUserInput: `Task from Codex. Task ID: ${task.task_id}\nComplete the request below.`,
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: true,
    continuationActive: false
  };

  // 1. Background tasks still running (fullyIdle: false) -> MUST allow stop so reactive wakeup works
  assert.deepEqual(checkStopHookPayload(dbPath, { ...baseStopPayload, fullyIdle: false }, opts), {});
  // 2. Non-normal stop reason (USER_CANCELED / ERROR) -> MUST allow stop
  assert.deepEqual(checkStopHookPayload(dbPath, { ...baseStopPayload, terminationReason: 'USER_CANCELED' }, opts), {});
  assert.deepEqual(checkStopHookPayload(dbPath, { ...baseStopPayload, error: 'model failure' }, opts), {});
  // 3. Unbound conversation -> MUST allow stop
  assert.deepEqual(checkStopHookPayload(dbPath, { ...baseStopPayload, conversationId: CONV_B }, opts), {});

  // 4. Active task forgot submit_result while fullyIdle -> returns decision: "continue" once even if another Stop hook set continuationActive: true!
  const intercept1 = checkStopHookPayload(dbPath, { ...baseStopPayload, continuationActive: true }, opts);
  assert.equal(intercept1.decision, 'continue');
  assert.match(intercept1.reason, new RegExp(task.task_id));

  // 5. Second stop attempt on same task (even if continuationActive were false) -> returns {} (never loops!)
  assert.deepEqual(checkStopHookPayload(dbPath, baseStopPayload, opts), {});

  // 5b. Long background task that crossed timeout_sec before waking up (with non-Task lastUserInput) STILL reminds once!
  const bgWakeTask = await sendTask(dbPath, { prompt: '20-min build', title: 'BG-BUILD', conversation_id: CONV_A }, opts);
  // Complete task first so bgWakeTask can be claimed
  submitResult(dbPath, { task_id: task.task_id, result: longAnswer }, opts);
  claimNextQueuedTask(dbPath, opts);
  finalizeTaskDelivery(dbPath, bgWakeTask.task_id, { status: 'sent', error: null }, opts);
  clock += 120; // > 60s resultTimeoutSec -> expireStaleJobs marks bgWakeTask as result_timeout
  const wakeIntercept = checkStopHookPayload(dbPath, {
    conversationId: CONV_A,
    lastUserInput: '',
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: true,
    continuationActive: false
  }, opts);
  assert.equal(wakeIntercept.decision, 'continue');
  assert.match(wakeIntercept.reason, new RegExp(bgWakeTask.task_id));
  assert.deepEqual(checkStopHookPayload(dbPath, {
    conversationId: CONV_A,
    lastUserInput: '',
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: true
  }, opts), {});
  submitResult(dbPath, { task_id: bgWakeTask.task_id, result: 'BG done' }, opts);

  // 6. Verify getTaskDetail returns untruncated text while getStatus truncates preview
  const detail = getTaskDetail(dbPath, task.task_id, opts);
  assert.equal(detail.prompt, longPrompt);
  assert.equal(detail.result, longAnswer);
  assert.ok(getStatus(dbPath, {}, opts).recent_tasks.find(t => t.task_id === task.task_id).prompt_preview.length < longPrompt.length);

  // 7. Queue a new active task + a cancelled task, then clearHistoryTasks -> deletes done+cancelled, keeps queued/sent!
  const cancelledTask = await sendTask(dbPath, { prompt: 'To cancel' }, opts);
  cancelTask(dbPath, { task_id: cancelledTask.task_id }, opts);
  const liveQueuedTask = await sendTask(dbPath, { prompt: 'Keep me queued' }, opts);

  const cleared = clearHistoryTasks(dbPath, {}, opts);
  assert.equal(cleared.deleted_count, 3);
  const afterClear = getStatus(dbPath, {}, opts);
  assert.equal(afterClear.queue_counts.done, 0);
  assert.equal(afterClear.queue_counts.cancelled, 0);
  assert.equal(afterClear.queue_counts.queued, 1);
  assert.equal(afterClear.queued_tasks[0].task_id, liveQueuedTask.task_id);
}));

test('store H2 & worker H4: unbindConversation cancels pending jobs without promoting 1-to-1 sessions, revoked authorization blocks claim/stop-hook, and Win32 prompt command-line cap prevents ENAMETOOLONG', () => withTempDir(async dir => {
  const dbPath = join(dir, 'bridge.sqlite3');
  const CONV_REVOKED = '10000000-0000-4000-8000-000000000005';

  // 1. H2: Unbinding global default deletes conversation_id + bound_at (NEVER promotes 1-to-1 CONV_B to ★!)
  //    and cancels all CANCELLABLE_STATUSES jobs on CONV_A while preserving CONV_B's jobs.
  bindConversationDirect(dbPath, CONV_A);
  authorizeConversation(dbPath, CONV_B, { label: '1-to-1 Peer', makeDefault: false });

  const aActive = await sendTask(dbPath, { prompt: 'Active on default A', conversation_id: CONV_A });
  const aQueued = await sendTask(dbPath, { prompt: 'Queued on default A', conversation_id: CONV_A });
  const bQueued = await sendTask(dbPath, { prompt: 'Queued on 1-to-1 B', conversation_id: CONV_B });
  claimNextQueuedTask(dbPath);
  finalizeTaskDelivery(dbPath, aActive.task_id, { status: 'sent', error: null });

  const unbindDefaultRes = unbindConversation(dbPath, { conversationId: CONV_A });
  assert.equal(unbindDefaultRes.bound, false);
  assert.equal(unbindDefaultRes.conversation_id, null);
  assert.equal(unbindDefaultRes.cancelled_count, 2);

  const stAfterUnbind = getStatus(dbPath);
  assert.equal(stAfterUnbind.bound, false);
  assert.equal(stAfterUnbind.conversation_id, null);
  assert.equal(stAfterUnbind.bound_at, null);
  assert.equal(stAfterUnbind.authorized_conversations.length, 1);
  assert.equal(stAfterUnbind.authorized_conversations[0].conversation_id, CONV_B);
  assert.equal(stAfterUnbind.authorized_conversations[0].is_default, false);
  assert.equal((await getResult(dbPath, { task_id: aActive.task_id })).status, 'cancelled');
  assert.equal((await getResult(dbPath, { task_id: aQueued.task_id })).status, 'cancelled');
  assert.equal((await getResult(dbPath, { task_id: bQueued.task_id })).status, 'queued');

  // 2. H2: Direct SQLite row for a non-authorized/revoked conversation is NEVER claimed or Stop-hook reminded!
  const rawDb = new DatabaseSync(dbPath);
  rawDb.prepare(`
    INSERT INTO jobs (id, conversation_id, title, prompt, status, created, updated)
    VALUES ('deadbeef-0000-4000-8000-000000000001', ?, 'ORPHAN-Q', 'Should not claim', 'queued', 1700000000, 1700000000)
  `).run(CONV_REVOKED);
  rawDb.prepare(`
    INSERT INTO jobs (id, conversation_id, title, prompt, status, created, updated)
    VALUES ('deadbeef-0000-4000-8000-000000000002', ?, 'ORPHAN-SENT', 'Should not remind', 'sent', 1700000000, 1700000000)
  `).run(CONV_REVOKED);
  rawDb.close();

  const claimedNext = claimNextQueuedTask(dbPath);
  assert.equal(claimedNext?.id, bQueued.task_id, 'Must skip unauthorized CONV_REVOKED and claim authorized CONV_B');
  assert.equal(claimNextQueuedTask(dbPath), null, 'Unauthorized queued job must never be claimed');

  assert.deepEqual(
    checkStopHookPayload(dbPath, {
      conversationId: CONV_REVOKED,
      lastUserInput: 'Task from Codex. Task ID: deadbeef-0000-4000-8000-000000000002',
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true
    }),
    {}
  );

  // 3. H4: Win32 command-line length cap in formatIncomingBridgePrompt (both 32,000-char prompt and quote-heavy prompt)
  const hugeQuotesPrompt = '"quoted-segment"\\ '.repeat(1700); // ~30,600 chars, > 44,000 Win32 escaped UTF-16 code units!
  const bigJob = await sendTask(dbPath, {
    conversation_id: CONV_B,
    title: 'WIN32-CMDLINE-CAP',
    prompt: hugeQuotesPrompt
  });
  const cmdFile = 'C:\\Users\\dev\\AppData\\Local\\Programs\\antigravity\\resources\\bin\\language_server_windows_x64.exe';
  const formattedWin = formatIncomingBridgePrompt(
    { id: bigJob.task_id, conversation_id: CONV_B, title: 'WIN32-CMDLINE-CAP', prompt: hugeQuotesPrompt },
    { platform: 'win32', commandFile: cmdFile, prefixArgs: ['agentapi'] }
  );
  const escapedCmdLen = estimateWin32CommandLineLength(cmdFile, ['agentapi', 'send-message', CONV_B, formattedWin]);
  assert.ok(escapedCmdLen <= MAX_WIN32_CMDLINE_UTF16, `Expected Win32 cmdline <= ${MAX_WIN32_CMDLINE_UTF16}, got ${escapedCmdLen}`);
  assert.match(formattedWin, /task-detail/);
  assert.match(formattedWin, new RegExp(bigJob.task_id));
  // Full untruncated prompt remains intact in SQLite!
  assert.equal(getTaskDetail(dbPath, bigJob.task_id).prompt, hugeQuotesPrompt);
}));

test('store regressions [HIGH-5, LOW-1]: concurrent multi-process v0.4.0 schema migration race safety and surrogate-safe truncatePreview', () => withTempDir(async dir => {
  // 1. [HIGH-5] Seed a genuine v0.4.0 SQLite DB (PRAGMA user_version = 0, without client_kind / timeout_sec / runner_pid)
  const v040DbPath = join(dir, 'v040-concurrent.sqlite3');
  const seedDb = new DatabaseSync(v040DbPath);
  try {
    seedDb.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA user_version = 0;
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE authorized_conversations (
        conversation_id TEXT PRIMARY KEY,
        label TEXT,
        workspace TEXT,
        codex_thread_id TEXT,
        codex_thread_title TEXT,
        codex_cwd TEXT,
        codex_delivery_mode TEXT,
        codex_bound_at REAL,
        bound_at REAL NOT NULL,
        last_used_at REAL NOT NULL
      );
      CREATE TABLE jobs (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        conversation_id TEXT NOT NULL,
        title TEXT,
        prompt TEXT NOT NULL,
        status TEXT NOT NULL,
        result TEXT,
        error TEXT,
        timeout_sec INTEGER,
        progress TEXT,
        progress_percent INTEGER,
        progress_at REAL,
        progress_count INTEGER NOT NULL DEFAULT 0,
        stop_reminded INTEGER NOT NULL DEFAULT 0,
        created REAL NOT NULL,
        updated REAL NOT NULL
      );
      CREATE TABLE notifications (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        conversation_id TEXT NOT NULL,
        codex_thread_id TEXT,
        codex_thread_title TEXT,
        title TEXT,
        summary TEXT NOT NULL,
        message TEXT,
        evidence_paths TEXT,
        related_task_id TEXT,
        status TEXT NOT NULL,
        transport_status TEXT NOT NULL,
        delivery_mode TEXT NOT NULL,
        codex_queue_id TEXT,
        codex_client_id TEXT,
        codex_queue_popped_at REAL,
        codex_turn_id TEXT,
        codex_turn_status TEXT,
        wake_attempted INTEGER NOT NULL DEFAULT 0,
        wake_succeeded INTEGER NOT NULL DEFAULT 0,
        host_capability_note TEXT,
        ack_note TEXT,
        delivered_at REAL,
        processed_at REAL,
        created REAL NOT NULL,
        updated REAL NOT NULL
      );
    `);
  } finally {
    seedDb.close();
  }

  const storeModuleUrl = pathToFileURL(resolve(dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'store.mjs')).href;
  const workerScript = join(dir, 'concurrent-migrator.mjs');
  writeFileSync(
    workerScript,
    [
      `import { bindConversationDirect, getStatus, sendTask } from ${JSON.stringify(storeModuleUrl)};`,
      'const [dbPath, idx] = process.argv.slice(2);',
      'const conv = `10000000-0000-4000-8000-${String(idx).padStart(12, "0")}`;',
      'bindConversationDirect(dbPath, conv, { client: Number(idx) % 2 === 0 ? "claude-code" : "codex" });',
      'await sendTask(dbPath, { conversation_id: conv, prompt: `Worker ${idx} task` });',
      'const st = getStatus(dbPath, { limit: 20 });',
      'process.stdout.write(JSON.stringify({ ok: true, total: st.authorized_conversations.length }) + "\\n");'
    ].join('\n'),
    'utf8'
  );

  const runOneWorker = idx => new Promise((resolveWorker, rejectWorker) => {
    const child = spawn(process.execPath, [workerScript, v040DbPath, String(idx)], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', NODE_NO_WARNINGS: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });
    let out = '';
    let err = '';
    child.stdout.on('data', d => { out += d.toString('utf8'); });
    child.stderr.on('data', d => { err += d.toString('utf8'); });
    child.on('error', rejectWorker);
    child.on('close', code => resolveWorker({ code, out, err }));
  });

  const workerResults = await Promise.all(Array.from({ length: 8 }, (_, i) => runOneWorker(i + 1)));
  for (const [i, res] of workerResults.entries()) {
    assert.equal(res.code, 0, `Worker ${i + 1} failed with schema migration error: ${res.err || res.out}`);
    assert.equal(JSON.parse(res.out.trim()).ok, true);
  }

  const verifyDb = new DatabaseSync(v040DbPath, { readOnly: true });
  try {
    const uv = verifyDb.prepare('PRAGMA user_version').get();
    assert.equal(Number(uv.user_version), CURRENT_SCHEMA_VERSION);
    const askCols = new Set(verifyDb.prepare('PRAGMA table_info(codex_asks)').all().map(c => c.name));
    assert.equal(askCols.has('timeout_sec'), true);
    assert.equal(askCols.has('runner_pid'), true);
  } finally {
    verifyDb.close();
  }

  // 2. [LOW-1] truncatePreview uses sliceHeadWithoutSplittingSurrogate (never splits surrogate pairs at 160-char boundary)
  const emojiBoundaryPrompt = 'x'.repeat(159) + '🚀' + ' tail';
  const emojiTask = await sendTask(v040DbPath, {
    conversation_id: '10000000-0000-4000-8000-000000000001',
    prompt: emojiBoundaryPrompt
  });
  submitResult(v040DbPath, { task_id: emojiTask.task_id, result: 'y'.repeat(159) + '🔥' + ' result-tail' });
  const previewStatus = getStatus(v040DbPath, {
    limit: 5,
    conversation_id: '10000000-0000-4000-8000-000000000001'
  });
  const recentEmoji = previewStatus.recent_tasks.find(t => t.task_id === emojiTask.task_id);
  assert.ok(recentEmoji);
  assert.equal(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(recentEmoji.prompt_preview),
    false,
    'prompt_preview must not contain a split surrogate'
  );
  assert.equal(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(recentEmoji.result_preview),
    false,
    'result_preview must not contain a split surrogate'
  );
  assert.equal(recentEmoji.prompt_preview, `${'x'.repeat(159)}…`);
}));
