import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  checkAutoAllowMcpHookPayload,
  readAutoAllowMcpEnabledReadOnly
} from '../lib/auto-allow.mjs';
import {
  formatDoctorReportText,
  formatPingReportText,
  runBridgeDoctor,
  runConnectivityPing
} from '../lib/doctor.mjs';
import { serveMcpStdio } from '../lib/mcp.mjs';
import { inferHomeFromInstalledScript, resolvePaths } from '../lib/paths.mjs';
import {
  ackNotification,
  askCodex,
  authorizeConversation,
  bindCodexChat,
  bindConversationDirect,
  bindFromHookPayload,
  cancelTask,
  checkStopHookPayload,
      clearHistory,
      createBindCommand,
      getNotification,
  getNotifications,
  getStatus,
  getTaskDetail,
  initializeStore,
  notifyCodex,
  readAttachment,
  recordSidecarHeartbeat,
  reportProgress,
  submitResult,
  unbindConversation
} from '../lib/store.mjs';
import { deliverOneTask, startBridgeWorker } from '../lib/worker.mjs';

function readVersion() {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    if (typeof pkg?.version === 'string' && pkg.version.trim()) return pkg.version.trim();
  } catch {}
  return '0.5.0-beta.1';
}

function parseCliIntegerOption(rawVal, flagName) {
  if (rawVal === undefined) return undefined;
  if (typeof rawVal !== 'string' || !/^-?\d+$/.test(rawVal.trim())) {
    throw new Error(`${flagName} requires an integer value`);
  }
  return Number(rawVal.trim());
}
function printJson(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function readStdinText() {
  return new Promise(resolvePromise => {
    let raw = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => { raw += chunk; });
    process.stdin.on('end', () => resolvePromise(raw));
    process.stdin.on('error', () => resolvePromise(raw));
  });
}

async function main() {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    options: {
      db: { type: 'string' },
      home: { type: 'string' },
      'codex-home': { type: 'string' },
      'claude-config': { type: 'string' },
      agentapi: { type: 'string' },
      'codex-cli': { type: 'string' },
      'claude-cli': { type: 'string' },
      json: { type: 'boolean', default: false },
      once: { type: 'boolean', default: false },
      stdin: { type: 'boolean', default: false },
      prompt: { type: 'string' },
      result: { type: 'string' },
      summary: { type: 'string' },
      message: { type: 'string' },
      title: { type: 'string' },
      evidence: { type: 'string', multiple: true },
      'related-task': { type: 'string' },
      conversation: { type: 'string' },
      'codex-thread': { type: 'string' },
      'codex-session': { type: 'string' },
      'session-mode': { type: 'string' },
      sandbox: { type: 'string' },
      cwd: { type: 'string' },
      model: { type: 'string' },
      timeout: { type: 'string' },
      client: { type: 'string' },
      'start-line': { type: 'string' },
      'max-lines': { type: 'string' },
      'char-offset': { type: 'string' },
      'max-chars': { type: 'string' },
      'no-verify-sha256': { type: 'boolean', default: false },
      mode: { type: 'string' },
      wait: { type: 'string' },
      note: { type: 'string' },
      peek: { type: 'boolean', default: false },
      percent: { type: 'string' },
      'extend-timeout': { type: 'string' },
      label: { type: 'string' },
      workspace: { type: 'string' },
      limit: { type: 'string' },
      filter: { type: 'string' },
      reason: { type: 'string' },
      'only-done': { type: 'boolean', default: false },
      'all-queued': { type: 'boolean', default: false },
      all: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false }
    },
    allowPositionals: true,
    strict: false
  });

  const command = positionals[0];
  if (values.help || !command) {
    process.stdout.write(
      'Usage: node scripts/bridge.mjs <command> [options]\n\n'
      + 'Commands:\n'
      + '  mcp <codex|antigravity>         Run MCP JSON-RPC server over stdio\n'
      + '  sidecar [--once]                Run background task dispatcher\n'
      + '  bind-code                       Generate one-time chat binding command\n'
      + '  bind <conversation_uuid>        Bind a conversation UUID as default target\n'
      + '  authorize <conversation_uuid>   Authorize a conversation & print Codex pairing info\n'
      + '  bind-codex [codex_thread_id]    Bind a Codex chat ID (or --mode poll_only) to an authorized conversation\n'
      + '  unbind [uuid] [--all]           Unbind a conversation or clear bindings\n'
      + '  bind-hook                       Antigravity PreInvocation hook entrypoint\n'
      + '  stop-hook                       Antigravity Stop hook gatekeeper entrypoint\n'
      + '  auto-allow-hook                 Antigravity PreToolUse MCP auto-allow hook entrypoint\n'
      + '  status                          Print JSON bridge & queue status\n'
      + '  doctor [--json]                 Run one-click dual-end environment self-check\n'
      + '  ping [--json]                   Run fast (<3s) read-only 4-hop connectivity ping\n'
      + '  ask-codex [<prompt>|--stdin]    Delegate a prompt/review to Codex CLI (`codex exec`)\n'
      + '  read-attachment <id>            Read a line-paginated slice of a managed attachment\n'
      + '  task-detail <id>                Print full untruncated prompt & result for a task\n'
      + '  notify-codex --summary <text>   Send standalone notification to bound Codex chat (--related-task <id>)\n'
      + '  notification <message_id>       Query three-state notification delivery status\n'
      + '  notifications                   Fetch pending/recent notifications (--peek to avoid mutating)\n'
      + '  ack-notification <message_id>   Mark a notification as processed_by_codex\n'
      + '  report-progress <id> [message]  Report intermediate progress & renew timeout\n'
      + '  submit-result <id> [text]       Submit final task result (--stdin or --result <text>)\n'
      + '  cancel <id|--all-queued>        Cancel a task or clear queued tasks\n'
      + '  clear-history [uuid]            Delete completed/cancelled terminal task history\n'
    );
    return;
  }

  const inferredHome = inferHomeFromInstalledScript(fileURLToPath(import.meta.url));
  const explicitHomePassed = typeof values.home === 'string' && Boolean(values.home.trim());
  const paths = resolvePaths({
    ...(explicitHomePassed ? { home: values.home } : (inferredHome ? { home: inferredHome } : {})),
    ...(typeof values['codex-home'] === 'string' ? { codexHome: values['codex-home'] } : {}),
    ...(typeof values['claude-config'] === 'string' ? { claudeConfigPath: values['claude-config'] } : {}),
    ...(typeof values.db === 'string' ? { dbPath: values.db } : {}),
    ...(!explicitHomePassed ? { env: process.env } : {})
  });
  const dbPath = paths.dbPath;
  const version = readVersion();
  const baseStoreOptions = {
    home: paths.home,
    ...(!explicitHomePassed ? { env: process.env } : {}),
    codexHome: paths.codexHome,
    codexSqliteHome: paths.codexSqliteHome
  };

  if (command === 'bind-hook') {
    try {
      const raw = await readStdinText();
      const payload = raw.trim() ? JSON.parse(raw) : {};
      printJson(bindFromHookPayload(dbPath, payload, baseStoreOptions));
    } catch (err) {
      process.stderr.write(`[agy-codex-bridge] bind-hook warning: ${err?.message || err}\n`);
      printJson({});
    }
    return;
  }

  if (command === 'stop-hook') {
    try {
      const raw = await readStdinText();
      const payload = raw.trim() ? JSON.parse(raw) : {};
      printJson(checkStopHookPayload(dbPath, payload, baseStoreOptions));
    } catch (err) {
      process.stderr.write(`[agy-codex-bridge] stop-hook warning: ${err?.message || err}\n`);
      printJson({});
    }
    return;
  }

  if (command === 'auto-allow-hook') {
    try {
      const raw = await readStdinText();
      const payload = raw.trim() ? JSON.parse(raw) : {};
      const out = checkAutoAllowMcpHookPayload(payload);
      if (out?.decision === 'allow' && !(await readAutoAllowMcpEnabledReadOnly(dbPath))) {
        printJson({});
        return;
      }
      printJson(out);
    } catch (err) {
      process.stderr.write(`[agy-codex-bridge] auto-allow-hook warning: ${err?.message || err}\n`);
      printJson({});
    }
    return;
  }

  if (command === 'doctor') {
    const report = runBridgeDoctor({
      ...(explicitHomePassed ? { home: paths.home } : (inferredHome ? { home: paths.home } : {})),
      codexHome: paths.codexHome,
      codexSqliteHome: paths.codexSqliteHome,
      claudeConfigPath: paths.claudeConfigPath,
      dbPath,
      ...(typeof values.agentapi === 'string' ? { agentapi: values.agentapi } : {}),
      ...(typeof values['codex-cli'] === 'string' ? { codexCli: values['codex-cli'] } : {}),
      ...(typeof values['claude-cli'] === 'string' ? { claudeCli: values['claude-cli'] } : {}),
      version,
      ...(!explicitHomePassed ? { env: process.env } : {}),
      storeOptions: baseStoreOptions
    });
    if (values.json) {
      printJson(report);
    } else {
      process.stdout.write(formatDoctorReportText(report));
    }
    if (!report.ok) {
      process.exitCode = 1;
    }
    return;
  }

  if (command === 'ping') {
    const report = await runConnectivityPing({
      ...(explicitHomePassed ? { home: paths.home } : (inferredHome ? { home: paths.home } : {})),
      codexHome: paths.codexHome,
      codexSqliteHome: paths.codexSqliteHome,
      claudeConfigPath: paths.claudeConfigPath,
      dbPath,
      ...(typeof values.agentapi === 'string' ? { agentapi: values.agentapi } : {}),
      ...(typeof values['codex-cli'] === 'string' ? { codexCli: values['codex-cli'] } : {}),
      ...(typeof values['claude-cli'] === 'string' ? { claudeCli: values['claude-cli'] } : {}),
      ...(typeof values.conversation === 'string' ? { conversation_id: values.conversation } : {}),
      ...(!explicitHomePassed ? { env: process.env } : {})
    });
    if (values.json) {
      printJson(report);
    } else {
      process.stdout.write(formatPingReportText(report));
    }
    if (!report.ok) {
      process.exitCode = 1;
    }
    return;
  }

  initializeStore(dbPath);

  if (command === 'mcp') {
    const role = positionals[1];
    if (role !== 'codex' && role !== 'antigravity') {
      throw new Error('Usage: bridge.mjs mcp <codex|antigravity>');
    }
    await serveMcpStdio({ dbPath, role, version, storeOptions: baseStoreOptions });
    return;
  }

  if (command === 'sidecar') {
    const agentapi = typeof values.agentapi === 'string' ? values.agentapi : undefined;
    if (values.once) {
      recordSidecarHeartbeat(dbPath, baseStoreOptions);
      await deliverOneTask({ dbPath, agentapi, env: process.env, storeOptions: baseStoreOptions });
      return;
    }
    const worker = startBridgeWorker({ dbPath, agentapi, env: process.env, storeOptions: baseStoreOptions });
    for (const sig of ['SIGINT', 'SIGTERM']) {
      process.once(sig, () => {
        void worker.stop().then(() => process.exit(0));
      });
    }
    return;
  }

  if (command === 'bind-code') {
    const created = createBindCommand(dbPath, baseStoreOptions);
    process.stdout.write(`${created.bind_command}\n`);
    return;
  }

  if (command === 'bind') {
    const convId = positionals[1];
    if (!convId) throw new Error('Usage: bridge.mjs bind <conversation_uuid>');
    printJson(bindConversationDirect(dbPath, convId, {
      label: typeof values.label === 'string' ? values.label : undefined,
      workspace: typeof values.workspace === 'string' ? values.workspace : undefined,
      ...(typeof values['codex-thread'] === 'string' ? { codex_thread_id: values['codex-thread'] } : {}),
      ...(typeof values.mode === 'string' ? { codex_delivery_mode: values.mode } : {}),
      ...(typeof values.client === 'string' ? { client: values.client } : {}),
      ...baseStoreOptions
    }));
    return;
  }

  if (command === 'authorize') {
    const convId = positionals[1];
    if (!convId) throw new Error('Usage: bridge.mjs authorize <conversation_uuid>');
    printJson(authorizeConversation(dbPath, convId, {
      label: typeof values.label === 'string' ? values.label : undefined,
      workspace: typeof values.workspace === 'string' ? values.workspace : undefined,
      ...(typeof values['codex-thread'] === 'string' ? { codex_thread_id: values['codex-thread'] } : {}),
      ...(typeof values.mode === 'string' ? { codex_delivery_mode: values.mode } : {}),
      ...(typeof values.client === 'string' ? { client: values.client } : {}),
      makeDefault: false,
      ...baseStoreOptions
    }));
    return;
  }

  if (command === 'bind-codex') {
    const threadArg = typeof values['codex-thread'] === 'string'
      ? values['codex-thread']
      : positionals[1];
    printJson(bindCodexChat(dbPath, {
      ...(typeof values.conversation === 'string' ? { conversation_id: values.conversation } : {}),
      ...(threadArg !== undefined ? { codex_thread_id: threadArg } : {}),
      ...(typeof values.mode === 'string' ? { codex_delivery_mode: undefined, delivery_mode: values.mode } : {}),
      ...(typeof values.title === 'string' ? { codex_title: values.title } : {}),
      ...(typeof values.workspace === 'string' ? { codex_cwd: values.workspace } : {}),
      ...(typeof values.client === 'string' ? { client: values.client } : {})
    }, baseStoreOptions));
    return;
  }

  if (command === 'unbind') {
    const convId = positionals[1];
    printJson(unbindConversation(dbPath, {
      conversationId: convId || undefined,
      clearAuthorized: Boolean(values.all)
    }, baseStoreOptions));
    return;
  }

  if (command === 'status') {
    const limit = values.limit !== undefined ? parseCliIntegerOption(values.limit, '--limit') : 10;
    const statusFilter = typeof values.filter === 'string' ? values.filter : 'all';
    printJson(getStatus(dbPath, {
      limit,
      status_filter: statusFilter,
      ...(typeof values.conversation === 'string' ? { conversation_id: values.conversation } : {})
    }, baseStoreOptions));
    return;
  }

  if (command === 'task-detail') {
    const taskId = positionals[1];
    if (!taskId) throw new Error('Usage: bridge.mjs task-detail <task_id>');
    printJson(getTaskDetail(dbPath, taskId, baseStoreOptions));
    return;
  }

  if (command === 'ask-codex') {
    const promptText = values.stdin
      ? await readStdinText()
      : (typeof values.prompt === 'string' ? values.prompt : positionals.slice(1).join(' '));
    const timeoutSec = values.timeout !== undefined ? parseCliIntegerOption(values.timeout, '--timeout') : undefined;
    const res = await askCodex(dbPath, {
      prompt: promptText,
      ...(typeof values.title === 'string' ? { title: values.title } : {}),
      ...(typeof values.conversation === 'string' ? { conversation_id: values.conversation } : {}),
      ...(typeof values['session-mode'] === 'string' ? { session_mode: values['session-mode'] } : {}),
      ...(typeof values.sandbox === 'string' ? { sandbox: values.sandbox } : {}),
      ...(typeof values.cwd === 'string' ? { cwd: values.cwd } : {}),
      ...(typeof values['codex-session'] === 'string' ? { codex_session_id: values['codex-session'] } : {}),
      ...(typeof values.model === 'string' ? { model: values.model } : {}),
      ...(timeoutSec !== undefined ? { timeout_seconds: timeoutSec } : {})
    }, {
      ...baseStoreOptions,
      ...(typeof values['codex-cli'] === 'string' ? { codexCli: values['codex-cli'] } : {})
    });
    printJson(res);
    if (!res.ok) {
      process.exitCode = 1;
    }
    return;
  }

  if (command === 'read-attachment') {
    const attId = positionals[1];
    if (!attId) {
      throw new Error('Usage: bridge.mjs read-attachment <attachment_id> [--start-line N] [--max-lines N] [--char-offset N] [--max-chars N]');
    }
    const startLine = values['start-line'] !== undefined
      ? parseCliIntegerOption(values['start-line'], '--start-line')
      : undefined;
    const maxLines = values['max-lines'] !== undefined
      ? parseCliIntegerOption(values['max-lines'], '--max-lines')
      : undefined;
    const charOffset = values['char-offset'] !== undefined
      ? parseCliIntegerOption(values['char-offset'], '--char-offset')
      : undefined;
    const maxChars = values['max-chars'] !== undefined
      ? parseCliIntegerOption(values['max-chars'], '--max-chars')
      : undefined;
    printJson(readAttachment(dbPath, {
      attachment_id: attId,
      ...(startLine !== undefined ? { start_line: startLine } : {}),
      ...(maxLines !== undefined ? { max_lines: maxLines } : {}),
      ...(charOffset !== undefined ? { char_offset: charOffset } : {}),
      ...(maxChars !== undefined ? { max_chars: maxChars } : {}),
      verify_sha256: !values['no-verify-sha256']
    }));
    return;
  }

  if (command === 'notify-codex') {
    const summaryText = typeof values.summary === 'string'
      ? values.summary
      : positionals.slice(1).join(' ');
    const messageText = values.stdin
      ? await readStdinText()
      : (typeof values.message === 'string' ? values.message : undefined);
    const waitSec = values.wait !== undefined ? parseCliIntegerOption(values.wait, '--wait') : 0;
    const evidenceList = Array.isArray(values.evidence) ? values.evidence : [];
    printJson(await notifyCodex(dbPath, {
      summary: summaryText,
      ...(messageText !== undefined ? { message: messageText } : {}),
      ...(typeof values.title === 'string' ? { title: values.title } : {}),
      ...(evidenceList.length > 0 ? { evidence_paths: evidenceList } : {}),
      ...(typeof values.conversation === 'string' ? { conversation_id: values.conversation } : {}),
      ...(typeof values['codex-thread'] === 'string' ? { codex_thread_id: values['codex-thread'] } : {}),
      ...(typeof values['related-task'] === 'string' ? { related_task_id: values['related-task'] } : {}),
      ...(waitSec > 0 ? { wait_seconds: waitSec } : {})
    }, baseStoreOptions));
    return;
  }

  if (command === 'notification') {
    const msgId = positionals[1];
    if (!msgId) throw new Error('Usage: bridge.mjs notification <message_id>');
    const waitSec = values.wait !== undefined ? parseCliIntegerOption(values.wait, '--wait') : 0;
    printJson(await getNotification(dbPath, {
      message_id: msgId,
      ...(waitSec > 0 ? { wait_seconds: waitSec } : {})
    }, baseStoreOptions));
    return;
  }

  if (command === 'notifications') {
    const limit = values.limit !== undefined ? parseCliIntegerOption(values.limit, '--limit') : 20;
    const statusFilter = typeof values.filter === 'string' ? values.filter : 'unread';
    printJson(getNotifications(dbPath, {
      limit,
      status_filter: statusFilter,
      mark_delivered: !values.peek,
      ...(typeof values.conversation === 'string' ? { conversation_id: values.conversation } : {}),
      ...(typeof values['codex-thread'] === 'string' ? { codex_thread_id: values['codex-thread'] } : {})
    }, baseStoreOptions));
    return;
  }

  if (command === 'ack-notification') {
    const msgId = positionals[1];
    if (!msgId) throw new Error('Usage: bridge.mjs ack-notification <message_id> [--note <text>]');
    printJson(ackNotification(dbPath, {
      message_id: msgId,
      ...(typeof values.note === 'string' ? { note: values.note } : {})
    }, baseStoreOptions));
    return;
  }

  if (command === 'report-progress') {
    const taskId = positionals[1];
    if (!taskId) throw new Error('Usage: bridge.mjs report-progress <task_id> [<message> | --stdin]');
    const message = values.stdin
      ? await readStdinText()
      : (typeof values.message === 'string' ? values.message : positionals.slice(2).join(' '));
    const percent = values.percent !== undefined ? parseCliIntegerOption(values.percent, '--percent') : undefined;
    const extendTimeout = values['extend-timeout'] !== undefined
      ? parseCliIntegerOption(values['extend-timeout'], '--extend-timeout')
      : undefined;
    printJson(reportProgress(dbPath, {
      task_id: taskId,
      message,
      ...(percent !== undefined ? { percent } : {}),
      ...(extendTimeout !== undefined ? { extend_timeout_seconds: extendTimeout } : {})
    }, baseStoreOptions));
    return;
  }

  if (command === 'submit-result') {
    const taskId = positionals[1];
    if (!taskId) throw new Error('Usage: bridge.mjs submit-result <task_id> [<result> | --stdin]');
    const text = values.stdin
      ? await readStdinText()
      : (typeof values.result === 'string' ? values.result : positionals.slice(2).join(' '));
    printJson(submitResult(dbPath, { task_id: taskId, result: text }, baseStoreOptions));
    return;
  }

  if (command === 'cancel') {
    const taskId = positionals[1];
    printJson(
      cancelTask(dbPath, {
        task_id: taskId,
        cancel_all_queued: Boolean(values['all-queued']),
        reason: typeof values.reason === 'string' ? values.reason : undefined
      }, baseStoreOptions)
    );
    return;
  }

  if (command === 'clear-history') {
    const convId = positionals[1];
    printJson(
      clearHistory(dbPath, {
        conversation_id: convId || undefined,
        only_done: Boolean(values['only-done'])
      }, baseStoreOptions)
    );
    return;
  }

  throw new Error(`Unknown command: ${command}`);
}

main().catch(err => {
  process.stderr.write(`Error: ${err?.message || err}\n`);
  process.exitCode = 1;
});
