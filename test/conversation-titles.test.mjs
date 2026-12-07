import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  clearConversationTitleCache,
  parseAnnotationPbtxtTitle,
  parseWorkspaceUris,
  pickDisplayTitle,
  resolveAppDataDir,
  resolveConversationMetadata,
  resolveConversationTitle,
  resolveConversationTitles,
  resolveSidecarAppDataFromExecDir,
  unescapeProtoTextString
} from '../lib/conversation-titles.mjs';
import { resolvePaths } from '../lib/paths.mjs';
import { bindConversationDirect, getStatus, sendTask } from '../lib/store.mjs';

const { DatabaseSync } = process.getBuiltinModule?.('node:sqlite')
  || createRequire(import.meta.url)('node:sqlite');

const CONV_ZH = '10000000-0000-4000-8000-000000000001';
const CONV_SUM = '10000000-0000-4000-8000-000000000002';
const CONV_TRANSCRIPT = '10000000-0000-4000-8000-000000000003';
const CONV_EMPTY = '10000000-0000-4000-8000-000000000004';

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-bridge-titles-test-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      clearConversationTitleCache();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });
}

test('conversation-titles: unescapes raw UTF-8, octal UTF-8, hex, unicode, quoted pbtxt strings, and workspace URIs', () => {
  assert.equal(
    parseAnnotationPbtxtTitle('title:"订单结算幂等性审计与压测"  last_user_view_time:{seconds:1700000100}'),
    '订单结算幂等性审计与压测'
  );
  // Octal UTF-8 encoding of "订单结算幂等性审计与压测"
  const octalBytes = [...Buffer.from('订单结算幂等性审计与压测', 'utf8')]
    .map(b => `\\${b.toString(8).padStart(3, '0')}`)
    .join('');
  assert.equal(
    parseAnnotationPbtxtTitle(`sub_title:"ignore me"  title: "${octalBytes}"`),
    '订单结算幂等性审计与压测'
  );
  assert.equal(
    unescapeProtoTextString('"Fix \\"API\\" & \\\\path\\\\\\nLine 2"'),
    'Fix "API" & \\path\\ Line 2'
  );
  assert.equal(
    unescapeProtoTextString("'\\u4e2d\\u6587 \\x41\\x42'"),
    '中文 AB'
  );
  assert.equal(parseAnnotationPbtxtTitle('last_user_view_time:{seconds:1}'), '');

  // Cross-platform workspace URI decoding
  assert.deepEqual(
    parseWorkspaceUris('["file:///d%3A/%E5%B7%A5%E4%BD%9C%E5%8C%BA/payment-service"]'),
    { workspace_name: 'payment-service', workspace_path: 'D:\\工作区\\payment-service' }
  );
  assert.deepEqual(
    parseWorkspaceUris(['file:///Users/alice/projects/web-dashboard/']),
    { workspace_name: 'web-dashboard', workspace_path: '/Users/alice/projects/web-dashboard' }
  );
  assert.deepEqual(
    parseWorkspaceUris('["file:///d:/repo-a", "file:///d:/repo-b"]'),
    { workspace_name: 'repo-a +1', workspace_path: 'D:\\repo-a; D:\\repo-b' }
  );
  // Literal % in folder name does not throw URIError and drop the workspace
  assert.deepEqual(
    parseWorkspaceUris('["file:///d:/100%working/checkout-api"]'),
    { workspace_name: 'checkout-api', workspace_path: 'D:\\100%working\\checkout-api' }
  );
  assert.deepEqual(parseWorkspaceUris(''), { workspace_name: null, workspace_path: null });
  assert.deepEqual(parseWorkspaceUris('not-json['), { workspace_name: null, workspace_path: null });
});

test('conversation-titles: resolves titles & workspaces from annotations pbtxt, conversation_summaries.db, and transcript.jsonl fallback', () => withTempDir(async dir => {
  const appDataDir = join(dir, '.gemini', 'antigravity');
  const annDir = join(appDataDir, 'annotations');
  const transcriptDir = join(appDataDir, 'brain', CONV_TRANSCRIPT, '.system_generated', 'logs');
  mkdirSync(annDir, { recursive: true });
  mkdirSync(transcriptDir, { recursive: true });

  // 1. Seed annotation pbtxt for CONV_ZH
  const zhPbtxt = join(annDir, `${CONV_ZH}.pbtxt`);
  writeFileSync(zhPbtxt, 'title:"订单结算幂等性审计与压测" last_user_view_time:{seconds:1700000100}\n', 'utf8');

  // 2. Seed conversation_summaries.db for CONV_ZH (workspace), CONV_SUM + nested Swarm/subagent conversations
  const CONV_SUB_L1 = '10000000-0000-4000-8000-000000000005';
  const CONV_SUB_L2 = '10000000-0000-4000-8000-000000000006';
  const sumDb = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
  sumDb.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      preview TEXT NOT NULL DEFAULT '',
      workspace_uris TEXT NOT NULL DEFAULT '',
      agent_name TEXT NOT NULL DEFAULT '',
      parent_conversation_id TEXT NOT NULL DEFAULT ''
    );
  `);
  sumDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)').run(
    CONV_ZH,
    'Summaries Stale Title',
    '',
    '["file:///d%3A/workspace/core-engine"]',
    '',
    ''
  );
  sumDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)').run(
    CONV_SUM,
    '前端工作台布局与无障碍调优',
    'fallback preview',
    '["file:///Users/dev/env-checker"]',
    '',
    ''
  );
  sumDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)').run(
    CONV_TRANSCRIPT,
    '',
    '',
    '',
    '',
    ''
  );
  sumDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)').run(
    CONV_SUB_L1,
    '',
    '',
    '',
    'api-reviewer',
    CONV_ZH
  );
  sumDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)').run(
    CONV_SUB_L2,
    '',
    '',
    '',
    'schema-check-worker',
    CONV_SUB_L1
  );
  sumDb.close();

  // 3. Seed transcript.jsonl for CONV_TRANSCRIPT (skipping SYSTEM_MESSAGE and bind command, extracting Active Workspaces)
  const transcriptLines = [
    JSON.stringify({
      step_index: 0,
      type: 'SYSTEM_MESSAGE',
      content: '<user_information>\nActive Workspaces:\n- d:\\workspace\\checkout-service\n</user_information>'
    }),
    JSON.stringify({ step_index: 1, type: 'USER_INPUT', content: '<USER_REQUEST>Codex bridge bind 0123456789abcdef01234567</USER_REQUEST>' }),
    JSON.stringify({ step_index: 2, type: 'USER_INPUT', content: '<USER_REQUEST># 接口幂等性与并发锁回归验证\n详细说明</USER_REQUEST>' })
  ].join('\n') + '\n';
  writeFileSync(join(transcriptDir, 'transcript.jsonl'), transcriptLines, 'utf8');

  const ids = [CONV_ZH.toUpperCase(), CONV_SUM, CONV_TRANSCRIPT, CONV_SUB_L1, CONV_SUB_L2, CONV_EMPTY, 'not-a-uuid', ''];
  const map = resolveConversationTitles(ids, { appDataDir });
  const metaMap = resolveConversationMetadata(ids, { appDataDir });

  assert.equal(map.get(CONV_ZH), '订单结算幂等性审计与压测');
  assert.equal(map.get(CONV_SUM), '前端工作台布局与无障碍调优');
  assert.equal(map.get(CONV_TRANSCRIPT), '接口幂等性与并发锁回归验证');
  assert.equal(map.get(CONV_SUB_L1), '订单结算幂等性审计与压测 · api-reviewer');
  assert.equal(map.get(CONV_SUB_L2), '订单结算幂等性审计与压测 · schema-check-worker');
  assert.equal(map.has(CONV_EMPTY), false);
  assert.equal(resolveSidecarAppDataFromExecDir(join(dir, 'unrelated-exec-dir')), '');

  // Verify workspace resolution across pbtxt+db, subagent lineage, and transcript fallback
  assert.equal(metaMap.get(CONV_ZH).workspace_name, 'core-engine');
  assert.equal(metaMap.get(CONV_ZH).workspace_path, 'D:\\workspace\\core-engine');
  assert.equal(metaMap.get(CONV_SUM).workspace_name, 'env-checker');
  assert.equal(metaMap.get(CONV_SUB_L2).workspace_name, 'core-engine');
  assert.equal(metaMap.get(CONV_TRANSCRIPT).workspace_name, 'checkout-service');
  assert.equal(metaMap.get(CONV_TRANSCRIPT).workspace_path, 'D:\\workspace\\checkout-service');

  // Renaming in annotations/*.pbtxt invalidates mtime cache immediately while preserving workspace
  writeFileSync(zhPbtxt, 'title:"重命名后的中文标题" last_user_view_time:{seconds:1700000200}\n', 'utf8');
  const bumped = new Date(Date.now() + 5000);
  utimesSync(zhPbtxt, bumped, bumped);
  assert.equal(resolveConversationTitle(CONV_ZH, { appDataDir }), '重命名后的中文标题');

  // Verify plugin_data dbPath auto-discovers parent appDataDir and enriches store.getStatus
  const dbPath = join(appDataDir, 'plugin_data', 'agy-codex-bridge', 'bridge.sqlite3');
  assert.equal(resolveAppDataDir({ dbPath, env: {} }), appDataDir);

  // M3: Verify ANTIGRAVITY_APP_DATA_DIR / ANTIGRAVITY_SIDECAR_APP_DATA_DIR / ANTIGRAVITY_EXECUTABLE_DATA_DIR
  // are honored by both resolvePaths and resolveAppDataDir before falling back to ~/.gemini/antigravity!
  const customEnvAppData = join(dir, 'custom-agy-appdata');
  const customSidecarExecDir = join(customEnvAppData, 'sidecar_data', 'agy-codex-bridge', 'bridge', 'data');
  assert.equal(
    resolvePaths({ home: dir, env: { ANTIGRAVITY_APP_DATA_DIR: customEnvAppData } }).appRoot,
    customEnvAppData
  );
  assert.equal(
    resolvePaths({ home: dir, env: { ANTIGRAVITY_SIDECAR_APP_DATA_DIR: customEnvAppData } }).appRoot,
    customEnvAppData
  );
  assert.equal(
    resolvePaths({ home: dir, env: { ANTIGRAVITY_EXECUTABLE_DATA_DIR: customSidecarExecDir } }).appRoot,
    customEnvAppData
  );
  assert.equal(
    resolveAppDataDir({ home: dir, env: { ANTIGRAVITY_EXECUTABLE_DATA_DIR: customSidecarExecDir } }),
    customEnvAppData
  );

  bindConversationDirect(dbPath, CONV_SUM, { label: 'Custom Alias', env: {} });
  bindConversationDirect(dbPath, CONV_ZH, { label: 'Migrated from prototype', env: {} });
  await sendTask(dbPath, { prompt: 'Audit API schema', title: 'API-025' }, { env: {} });

  const status = getStatus(dbPath, {}, { env: {} });
  assert.equal(status.conversation_title, '重命名后的中文标题');
  assert.equal(status.conversation_workspace, 'core-engine');
  const zhAuth = status.authorized_conversations.find(c => c.conversation_id === CONV_ZH);
  const sumAuth = status.authorized_conversations.find(c => c.conversation_id === CONV_SUM);
  assert.equal(zhAuth.title, '重命名后的中文标题');
  assert.equal(zhAuth.display_title, '重命名后的中文标题');
  assert.equal(zhAuth.workspace_name, 'core-engine');
  assert.match(zhAuth.pairing_prompt, /重命名后的中文标题/);
  assert.match(zhAuth.pairing_prompt, /core-engine/);
  assert.match(zhAuth.pairing_prompt, new RegExp(CONV_ZH));
  assert.equal(sumAuth.display_title, '前端工作台布局与无障碍调优');
  assert.equal(sumAuth.workspace_name, 'env-checker');
  assert.equal(status.recent_tasks[0].conversation_title, '重命名后的中文标题');
  assert.equal(status.recent_tasks[0].conversation_workspace, 'core-engine');

  // pickDisplayTitle ignores auto-migration placeholder label when native title is missing
  assert.equal(pickDisplayTitle({ title: null, label: 'Migrated from prototype' }), null);
  assert.equal(pickDisplayTitle({ title: null, label: 'My Custom Session' }), 'My Custom Session');
}));
