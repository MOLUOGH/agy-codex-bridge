import {
  BridgeError,
  DEFAULT_ASK_CODEX_TIMEOUT_SEC,
  DEFAULT_READ_ATTACHMENT_CHARS,
  MAX_ASK_CODEX_TIMEOUT_SEC,
  MAX_EVIDENCE_PATHS,
  MAX_EVIDENCE_PATH_LEN,
  MAX_PROGRESS,
  MAX_PROMPT,
  MAX_READ_ATTACHMENT_CHARS,
  MAX_REASON,
  MAX_RESULT,
  MAX_SUMMARY,
  MAX_TIMEOUT_SECONDS,
  MAX_TITLE,
  MAX_WAIT_SECONDS,
  MIN_ASK_CODEX_TIMEOUT_SEC,
  MIN_READ_ATTACHMENT_CHARS,
  MIN_TIMEOUT_SECONDS,
  ackNotification,
  askCodex,
  bindCodexChat,
  cancelTask,
  getNotification,
  getNotifications,
  getResult,
  getStatus,
  initializeStore,
  notifyCodex,
  readAttachment,
  reportProgress,
  sendTask,
  submitResult
} from './store.mjs';

export const SUPPORTED_PROTOCOL_VERSIONS = new Set([
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05'
]);

const GET_STATUS_TOOL = {
  name: 'get_status',
  description:
    'Inspect the Codex <-> Antigravity bridge binding state (including titles, workspaces, paired Codex chat IDs, and client_kind), Sidecar heartbeat health, FIFO queue counts, upstream notification counts, ask_counts, active tasks with live progress, queued tasks, recent tasks, recent_asks, recent standalone notifications, and offloaded attachments metadata.',
  inputSchema: {
    type: 'object',
    properties: {
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: 50,
        default: 10,
        description: 'Maximum number of recent tasks/notifications to include (1..50).'
      },
      status_filter: {
        type: 'string',
        enum: ['all', 'active', 'queued', 'done', 'cancelled', 'failed'],
        default: 'all',
        description: 'Filter recent_tasks by lifecycle state.'
      },
      conversation_id: {
        type: 'string',
        description: 'Optional Antigravity conversation UUID to scope status counts, tasks, and notifications.'
      }
    },
    additionalProperties: false
  }
};

const GET_NOTIFICATION_TOOL = {
  name: 'get_notification',
  description:
    'Query the current three-state delivery status ("saved" / 已保存, "delivered_to_chat" / 已送达聊天, or "processed_by_codex" / Codex 已处理), host wakeup capability note, summary, message, and evidence paths for a standalone notification returned by notify_codex.',
  inputSchema: {
    type: 'object',
    properties: {
      message_id: {
        type: 'string',
        description: 'Queryable message_id returned by notify_codex (alias of notification_id).'
      },
      notification_id: {
        type: 'string',
        description: 'Optional alias of message_id.'
      },
      wait_seconds: {
        type: 'integer',
        minimum: 0,
        maximum: MAX_WAIT_SECONDS,
        default: 0,
        description: 'Optional short wait (0..30s) until the notification advances to the next state.'
      }
    },
    additionalProperties: false
  }
};

const ATTACHMENT_ITEMS_SCHEMA = {
  type: 'array',
  maxItems: 10,
  items: {
    type: 'object',
    properties: {
      title: {
        type: 'string',
        maxLength: MAX_TITLE,
        description: 'Optional display title for the attachment card.'
      },
      content: {
        type: 'string',
        minLength: 1,
        maxLength: MAX_RESULT,
        description: 'UTF-8 text content to persist inside managed attachments/.'
      },
      ext: {
        type: 'string',
        maxLength: 16,
        description: 'Optional file extension without leading dot (e.g. "md", "json", "diff", "log", "txt").'
      }
    },
    required: ['content'],
    additionalProperties: false
  },
  description: 'Optional explicit text artifacts persisted under managed attachments/ with SHA-256 verification.'
};

const READ_ATTACHMENT_TOOL = {
  name: 'read_attachment',
  description:
    'Read a line- and character-paginated slice of a managed large-payload attachment created by send_task, submit_result, notify_codex, or ask_codex, with SHA-256 integrity verification, surrogate-safe character capping (line_truncated / next_char_offset), and strict containment inside the bridge attachments directory.',
  inputSchema: {
    type: 'object',
    properties: {
      attachment_id: {
        type: 'string',
        description: 'Managed attachment ID (e.g. att_...) returned on a task, notification, or ask_codex response.'
      },
      start_line: {
        type: 'integer',
        minimum: 1,
        default: 1,
        description: '1-based starting line number (default 1).'
      },
      max_lines: {
        type: 'integer',
        minimum: 1,
        maximum: 2000,
        default: 200,
        description: 'Maximum number of lines to return in this slice (1..2000, default 200).'
      },
      char_offset: {
        type: 'integer',
        minimum: 0,
        default: 0,
        description: '0-based character offset within start_line for paginating single long lines (default 0).'
      },
      max_chars: {
        type: 'integer',
        minimum: MIN_READ_ATTACHMENT_CHARS,
        maximum: MAX_READ_ATTACHMENT_CHARS,
        default: DEFAULT_READ_ATTACHMENT_CHARS,
        description: `Maximum UTF-16 characters to return in this slice (${MIN_READ_ATTACHMENT_CHARS}..${MAX_READ_ATTACHMENT_CHARS}, default ${DEFAULT_READ_ATTACHMENT_CHARS}).`
      },
      verify_sha256: {
        type: 'boolean',
        default: true,
        description: 'Verify recorded SHA-256 digest before returning content (default true).'
      }
    },
    required: ['attachment_id'],
    additionalProperties: false
  }
};

const ASK_CODEX_TOOL = {
  name: 'ask_codex',
  description:
    'Delegate a task or review directly from Antigravity to OpenAI Codex CLI (`codex exec`) as a symmetric peer. Defaults to non-destructive `session_mode: "ephemeral"` and `sandbox: "read-only"` so open Codex Desktop chats and workspace files are never mutated unless explicitly requested.',
  inputSchema: {
    type: 'object',
    properties: {
      prompt: {
        type: 'string',
        minLength: 1,
        maxLength: MAX_PROMPT,
        description: 'Instructions or review prompt streamed to Codex via stdin (auto-offloads >32K prompts to managed attachments).'
      },
      title: {
        type: 'string',
        maxLength: MAX_TITLE,
        description: 'Optional concise title displayed in the Bridge Console & Aux Pane.'
      },
      conversation_id: {
        type: 'string',
        description: 'Optional source Antigravity conversation UUID (from <user_information> Conversation ID; defaults to bound conversation if available).'
      },
      session_mode: {
        type: 'string',
        enum: ['ephemeral', 'fork', 'new', 'resume'],
        default: 'ephemeral',
        description: 'Session strategy: "ephemeral" (default, isolated run), "fork" (ephemeral fork of codex_session_id or paired codex_thread_id), "new" (persisted new Codex session), or "resume" (resume existing Codex session).'
      },
      sandbox: {
        type: 'string',
        enum: ['read-only', 'workspace-write'],
        default: 'read-only',
        description: 'Codex sandbox policy ("read-only" default, or "workspace-write" which requires user approval in Antigravity). "danger-full-access" is never permitted.'
      },
      cwd: {
        type: 'string',
        description: 'Optional working directory on disk (defaults to conversation workspace path if valid, else process.cwd()).'
      },
      codex_session_id: {
        type: 'string',
        maxLength: MAX_TITLE,
        description: 'Optional explicit Codex session UUID or name for "fork" or "resume".'
      },
      model: {
        type: 'string',
        maxLength: MAX_TITLE,
        description: 'Optional Codex model override passed via `-m <model>`.'
      },
      timeout_seconds: {
        type: 'integer',
        minimum: MIN_ASK_CODEX_TIMEOUT_SEC,
        maximum: MAX_ASK_CODEX_TIMEOUT_SEC,
        default: DEFAULT_ASK_CODEX_TIMEOUT_SEC,
        description: 'Execution timeout in seconds (15..1800, default 300).'
      }
    },
    required: ['prompt'],
    additionalProperties: false
  }
};

export const ROLE_TOOLS = {
  codex: [
    {
      name: 'send_task',
      description:
        'Queue a user-authorized task for the bound or paired Antigravity App conversation. Supports multi-turn FIFO queueing (subsequent tasks wait cleanly until the current turn calls submit_result or is cancelled; timed-out tasks pause that conversation queue rather than allowing collisions). Optionally pass codex_thread_id (e.g. from CODEX_THREAD_ID) to also authorize standalone notify_codex callbacks to this Codex chat.',
      inputSchema: {
        type: 'object',
        properties: {
          prompt: {
            type: 'string',
            minLength: 1,
            maxLength: MAX_PROMPT,
            description: 'Task instructions to send to the target Antigravity conversation.'
          },
          title: {
            type: 'string',
            maxLength: MAX_TITLE,
            description: 'Optional short summary title shown in the Bridge Console & Aux Pane.'
          },
          conversation_id: {
            type: 'string',
            description: 'Optional UUID of a bound/authorized Antigravity conversation (from a copied Codex pairing prompt). Omit to use the global default bound conversation.'
          },
          expected_conversation_id: {
            type: 'string',
            description: 'Optional guard UUID; fails fast if the target conversation differs.'
          },
          codex_thread_id: {
            type: 'string',
            maxLength: MAX_TITLE,
            description: 'Optional Codex chat UUID (e.g. from CODEX_THREAD_ID) or session name to pair with the target Antigravity conversation for notify_codex.'
          },
          client: {
            type: 'string',
            enum: ['codex', 'claude-code'],
            description: 'Optional caller client attribution ("codex" or "claude-code"; defaults from AGY_BRIDGE_CLIENT).'
          },
          attachments: ATTACHMENT_ITEMS_SCHEMA,
          timeout_seconds: {
            type: 'integer',
            minimum: MIN_TIMEOUT_SECONDS,
            maximum: MAX_TIMEOUT_SECONDS,
            description: 'Optional custom result timeout in seconds (10..86400) for long test suites, builds, or multi-file tasks. Defaults to 1800 (30 minutes), and is automatically renewed whenever Antigravity calls report_progress.'
          },
          wait_seconds: {
            type: 'integer',
            minimum: 0,
            maximum: MAX_WAIT_SECONDS,
            default: 0,
            description: 'Optional short wait (0..30s) before returning. Defaults to 0 (return immediately after queueing).'
          }
        },
        required: ['prompt'],
        additionalProperties: false
      }
    },
    {
      name: 'get_result',
      description:
        'Read the current status, queue position, intermediate progress (from report_progress), and final reply for a previously queued Antigravity task.',
      inputSchema: {
        type: 'object',
        properties: {
          task_id: {
            type: 'string',
            description: 'Exact task_id returned by send_task.'
          },
          wait_seconds: {
            type: 'integer',
            minimum: 0,
            maximum: MAX_WAIT_SECONDS,
            default: 0,
            description: 'Seconds to long-poll (0..30) while task is queued/sending/sent.'
          }
        },
        required: ['task_id'],
        additionalProperties: false
      }
    },
    {
      name: 'bind_codex_chat',
      description:
        'Authorize and bind this Codex chat (codex_thread_id, e.g. from CODEX_THREAD_ID, or delivery_mode: "poll_only" if the host only supports MCP polling) to an already-authorized Antigravity conversation so Antigravity can send standalone notifications via notify_codex without needing an active task_id.',
      inputSchema: {
        type: 'object',
        properties: {
          conversation_id: {
            type: 'string',
            description: 'Authorized Antigravity conversation UUID to pair with (omit to use global default bound conversation).'
          },
          codex_thread_id: {
            type: 'string',
            maxLength: MAX_TITLE,
            description: 'Codex thread UUID (from CODEX_THREAD_ID) or exact session name. Omit when binding in poll_only mode.'
          },
          delivery_mode: {
            type: 'string',
            enum: ['auto', 'poll_only'],
            description: 'Use "auto" (default when codex_thread_id is given) to enable codex queue + --resume wakeup, or "poll_only" when the host only supports saving/polling.'
          },
          codex_title: {
            type: 'string',
            maxLength: MAX_TITLE,
            description: 'Optional display title for this Codex chat.'
          },
          codex_cwd: {
            type: 'string',
            maxLength: 500,
            description: 'Optional working directory of this Codex chat.'
          },
          client: {
            type: 'string',
            enum: ['codex', 'claude-code'],
            description: 'Optional caller client attribution ("codex" or "claude-code"; defaults from AGY_BRIDGE_CLIENT).'
          }
        },
        additionalProperties: false
      }
    },
    {
      name: 'get_notifications',
      description:
        'Fetch standalone upstream notifications sent by Antigravity via notify_codex. By default (mark_delivered: true), transitions fetched "saved" notifications to "delivered_to_chat" (已送达聊天) — when neither conversation_id nor codex_thread_id is passed, mark_delivered scopes strictly to the global default bound conversation (if any) so other 1-to-1 sessions\' saved rows are never mutated; call ack_notification after handling to mark "processed_by_codex" (Codex 已处理).',
      inputSchema: {
        type: 'object',
        properties: {
          conversation_id: {
            type: 'string',
            description: 'Optional Antigravity conversation UUID filter.'
          },
          codex_thread_id: {
            type: 'string',
            description: 'Optional Codex thread UUID/name filter.'
          },
          status_filter: {
            type: 'string',
            enum: ['unread', 'all', 'saved', 'delivered_to_chat', 'processed_by_codex'],
            default: 'unread',
            description: 'Filter notifications by state ("unread" returns saved + delivered_to_chat).'
          },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: 50,
            default: 20,
            description: 'Maximum notifications to return (1..50).'
          },
          mark_delivered: {
            type: 'boolean',
            default: true,
            description: 'Whether to mark returned "saved" notifications as "delivered_to_chat" (default true; pass false to peek without mutating state).'
          }
        },
        additionalProperties: false
      }
    },
    {
      name: 'ack_notification',
      description:
        'Mark a standalone Antigravity notification as "processed_by_codex" (Codex 已处理) with an optional completion note.',
      inputSchema: {
        type: 'object',
        properties: {
          message_id: {
            type: 'string',
            description: 'Notification message_id to acknowledge (alias of notification_id).'
          },
          notification_id: {
            type: 'string',
            description: 'Optional alias of message_id.'
          },
          note: {
            type: 'string',
            maxLength: MAX_REASON,
            description: 'Optional brief note recorded by Codex upon handling the notification.'
          }
        },
        additionalProperties: false
      }
    },
    GET_NOTIFICATION_TOOL,
    GET_STATUS_TOOL,
    {
      name: 'cancel_task',
      description:
        'Cancel a specific queued/in-flight/timed-out task by task_id, or clear all queued tasks with cancel_all_queued: true so subsequent queued tasks can advance or stop.',
      inputSchema: {
        type: 'object',
        properties: {
          task_id: {
            type: 'string',
            description: 'Task ID to cancel (mutually exclusive with cancel_all_queued).'
          },
          cancel_all_queued: {
            type: 'boolean',
            default: false,
            description: 'Set true to cancel every task currently in queued state.'
          },
          conversation_id: {
            type: 'string',
            description: 'Optional conversation UUID filter when cancel_all_queued is true.'
          },
          reason: {
            type: 'string',
            maxLength: MAX_REASON,
            description: 'Optional cancellation reason recorded on the task.'
          }
        },
        additionalProperties: false
      }
    },
    READ_ATTACHMENT_TOOL
  ],
  antigravity: [
    {
      name: 'submit_result',
      description:
        'Return the final answer for an incoming Codex bridge task. Pass the exact task_id from the bridge prompt and your complete answer in result (responses >64K chars automatically offload to a lossless managed attachment).',
      inputSchema: {
        type: 'object',
        properties: {
          task_id: {
            type: 'string',
            description: 'Exact Task ID from the incoming Codex bridge prompt.'
          },
          result: {
            type: 'string',
            minLength: 1,
            maxLength: MAX_RESULT,
            description: 'Complete final answer to return to Codex.'
          },
          attachments: ATTACHMENT_ITEMS_SCHEMA
        },
        required: ['task_id', 'result'],
        additionalProperties: false
      }
    },
    {
      name: 'report_progress',
      description:
        'Optional milestone heartbeat for long-running Codex bridge tasks. Writes live stage progress to the bridge mailbox so Codex can observe progress while polling, and automatically renews the task timeout lease.',
      inputSchema: {
        type: 'object',
        properties: {
          task_id: {
            type: 'string',
            description: 'Exact Task ID from the incoming Codex bridge prompt.'
          },
          message: {
            type: 'string',
            minLength: 1,
            maxLength: MAX_PROGRESS,
            description: 'Concise milestone or stage summary (e.g. "Step 2/4: Integration tests passed, analyzing logs").'
          },
          percent: {
            type: 'integer',
            minimum: 0,
            maximum: 100,
            description: 'Optional completion percentage (0..100).'
          },
          extend_timeout_seconds: {
            type: 'integer',
            minimum: MIN_TIMEOUT_SECONDS,
            maximum: MAX_TIMEOUT_SECONDS,
            description: 'Optional new timeout window in seconds (10..86400) if remaining work requires longer than the default timeout.'
          }
        },
        required: ['task_id', 'message'],
        additionalProperties: false
      }
    },
    {
      name: 'notify_codex',
      description:
        'Send a standalone notification to an authorized/bound Codex chat without needing an existing task_id, attaching a summary and optional evidence_paths. Attempts to wake an idle Codex chat via codex queue --resume, queues for next-input delivery when Codex is busy, and honestly reports "saved" (已保存), "delivered_to_chat" (已送达聊天), or "processed_by_codex" (Codex 已处理) along with a queryable message_id.',
      inputSchema: {
        type: 'object',
        properties: {
          summary: {
            type: 'string',
            minLength: 1,
            maxLength: MAX_SUMMARY,
            description: 'Concise summary of the event, finding, or completed work to send to Codex.'
          },
          message: {
            type: 'string',
            maxLength: MAX_RESULT,
            description: 'Optional detailed body text accompanying the summary.'
          },
          title: {
            type: 'string',
            maxLength: MAX_TITLE,
            description: 'Optional short headline title shown in Codex chat & Bridge UI.'
          },
          evidence_paths: {
            type: 'array',
            maxItems: MAX_EVIDENCE_PATHS,
            items: {
              type: 'string',
              maxLength: MAX_EVIDENCE_PATH_LEN
            },
            description: 'Optional list of file/directory/log artifact paths as evidence for Codex to inspect.'
          },
          conversation_id: {
            type: 'string',
            description: 'Optional UUID of the source bound/authorized Antigravity conversation (from <user_information> Conversation ID; defaults to global bound conversation).'
          },
          codex_thread_id: {
            type: 'string',
            maxLength: MAX_TITLE,
            description: 'Optional target authorized Codex thread UUID/name (must already be bound/authorized; omit to use the Codex chat paired with conversation_id).'
          },
          related_task_id: {
            type: 'string',
            description: 'Optional historical task_id reference (never required).'
          },
          wait_seconds: {
            type: 'integer',
            minimum: 0,
            maximum: MAX_WAIT_SECONDS,
            default: 0,
            description: 'Optional short wait (0..30s) to observe immediate wakeup/delivery state transitions.'
          },
          attachments: ATTACHMENT_ITEMS_SCHEMA
        },
        required: ['summary'],
        additionalProperties: false
      }
    },
    ASK_CODEX_TOOL,
    READ_ATTACHMENT_TOOL,
    GET_NOTIFICATION_TOOL,
    GET_STATUS_TOOL
  ]
};

function assertAllowedArgs(toolDef, args) {
  if (args === undefined || args === null) return {};
  if (typeof args !== 'object' || Array.isArray(args)) {
    throw new BridgeError(`Arguments for ${toolDef.name} must be a JSON object`, 'INVALID_ARGS');
  }
  const allowedKeys = new Set(Object.keys(toolDef.inputSchema?.properties || {}));
  for (const key of Object.keys(args)) {
    if (!allowedKeys.has(key)) {
      throw new BridgeError(
        `Unknown argument "${key}" for ${toolDef.name}. Allowed arguments: ${[...allowedKeys].join(', ')}`,
        'UNKNOWN_ARG'
      );
    }
  }
  for (const reqKey of toolDef.inputSchema?.required || []) {
    if (args[reqKey] === undefined) {
      throw new BridgeError(`Missing required argument "${reqKey}" for ${toolDef.name}`, 'MISSING_ARG');
    }
  }
  return args;
}

export function createBridgeMcpDispatcher({ dbPath, role, version = '0.5.0-beta.1', storeOptions = {} }) {
  if (!Object.hasOwn(ROLE_TOOLS, role)) {
    throw new Error(`Invalid MCP bridge role: ${role}`);
  }
  initializeStore(dbPath);
  const tools = ROLE_TOOLS[role];
  const toolMap = new Map(tools.map(t => [t.name, t]));
  const inFlightControllers = new Map();
  const serverName = role === 'antigravity' ? 'agy-codex-bridge_bridge' : 'codex_bridge';

  async function invokeTool(name, rawArgs, signal) {
    const toolDef = toolMap.get(name);
    if (!toolDef) {
      throw new BridgeError(`Tool "${name}" is unavailable in role "${role}"`, 'UNAVAILABLE_TOOL');
    }
    const args = assertAllowedArgs(toolDef, rawArgs);
    const opts = { ...storeOptions, ...(signal ? { signal } : {}) };
    switch (name) {
      case 'send_task': {
        const effectiveEnv = opts.env || process.env;
        if (String(effectiveEnv?.AGY_BRIDGE_NO_RECURSE || '').trim() === '1') {
          throw new BridgeError(
            'Recursive send_task inside ask_codex is blocked to prevent infinite agent loops',
            'RECURSION_BLOCKED'
          );
        }
        return sendTask(dbPath, args, opts);
      }
      case 'get_result':
        return getResult(dbPath, args, opts);
      case 'bind_codex_chat':
        return bindCodexChat(dbPath, args, opts);
      case 'get_notifications':
        return getNotifications(dbPath, args, opts);
      case 'ack_notification':
        return ackNotification(dbPath, args, opts);
      case 'notify_codex':
        return notifyCodex(dbPath, args, opts);
      case 'get_notification':
        return getNotification(dbPath, args, opts);
      case 'submit_result':
        return submitResult(dbPath, args, opts);
      case 'report_progress':
        return reportProgress(dbPath, args, opts);
      case 'ask_codex':
        return askCodex(dbPath, args, opts);
      case 'read_attachment':
        return readAttachment(dbPath, args);
      case 'get_status':
        return getStatus(dbPath, args, opts);
      case 'cancel_task':
        return cancelTask(dbPath, args, opts);
      default:
        throw new BridgeError(`Unhandled tool: ${name}`, 'UNAVAILABLE_TOOL');
    }
  }

  async function handleMessage(request) {
    if (!request || typeof request !== 'object' || Array.isArray(request)) {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'MCP stdio expects a JSON-RPC request object' }
      };
    }

    const method = request.method;
    const params = request.params ?? {};

    // Handle notifications (no "id" field)
    if (!Object.hasOwn(request, 'id')) {
      if (method === 'notifications/cancelled' && params && typeof params === 'object' && params.requestId !== undefined) {
        const ctrl = inFlightControllers.get(params.requestId);
        if (ctrl) ctrl.abort();
      }
      return null;
    }

    const id = request.id;
    if (typeof params !== 'object' || params === null || Array.isArray(params)) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: 'Params must be an object' }
      };
    }

    if (method === 'initialize') {
      const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.has(requested) ? requested : '2025-11-25',
          serverInfo: { name: serverName, version },
          capabilities: { tools: {} }
        }
      };
    }

    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools } };
    }

    if (method === 'tools/call') {
      const toolName = params.name;
      const controller = new AbortController();
      if (id !== null && id !== undefined) {
        inFlightControllers.set(id, controller);
      }
      try {
        if (typeof toolName !== 'string' || !toolName) {
          throw new BridgeError('Tool name must be a non-empty string', 'INVALID_TOOL');
        }
        const payload = await invokeTool(toolName, params.arguments ?? {}, controller.signal);
        return {
          jsonrpc: '2.0',
          id,
          result: {
            ...(payload && typeof payload === 'object' && payload.ok === false ? { isError: true } : {}),
            content: [{ type: 'text', text: JSON.stringify(payload) }]
          }
        };
      } catch (err) {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: err?.message || String(err) }]
          }
        };
      } finally {
        if (id !== null && id !== undefined) {
          inFlightControllers.delete(id);
        }
      }
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${String(method)}` }
    };
  }

  function abortAll() {
    for (const ctrl of inFlightControllers.values()) {
      try { ctrl.abort(); } catch {}
    }
    inFlightControllers.clear();
  }

  return { handleMessage, abortAll };
}

export function serveMcpStdio({
  dbPath,
  role,
  version = '0.5.0-beta.1',
  stdin = process.stdin,
  stdout = process.stdout,
  storeOptions = {},
  exitOnSignal = stdin === process.stdin
}) {
  const dispatcher = createBridgeMcpDispatcher({ dbPath, role, version, storeOptions });
  const inFlight = new Set();
  let closing = false;

  const writeJson = obj => {
    if (!obj) return;
    try {
      stdout.write(`${JSON.stringify(obj)}\n`);
    } catch {}
  };

  const onStdoutError = () => {};
  stdout.on?.('error', onStdoutError);

  const dispatchLine = rawLine => {
    const line = rawLine.trim();
    if (!line || closing) return;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      writeJson({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: `Parse error: ${err.message}` }
      });
      return;
    }
    const p = dispatcher.handleMessage(parsed)
      .then(resp => {
        if (resp) writeJson(resp);
      })
      .catch(err => {
        if (parsed && typeof parsed === 'object' && Object.hasOwn(parsed, 'id')) {
          writeJson({
            jsonrpc: '2.0',
            id: parsed.id,
            error: { code: -32603, message: err?.message || 'Internal error' }
          });
        }
      })
      .finally(() => {
        inFlight.delete(p);
      });
    inFlight.add(p);
  };

  let buffer = '';
  stdin.setEncoding?.('utf8');
  const onData = chunk => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      dispatchLine(line);
    }
  };
  stdin.on('data', onData);

  return new Promise(resolvePromise => {
    let shutdownPromise = null;
    let onSigInt = null;
    let onSigTerm = null;
    let onEnd = null;
    let onClose = null;

    const cleanupListeners = () => {
      if (onSigInt) process.removeListener('SIGINT', onSigInt);
      if (onSigTerm) process.removeListener('SIGTERM', onSigTerm);
      if (onEnd) stdin.removeListener?.('end', onEnd);
      if (onClose) stdin.removeListener?.('close', onClose);
      stdin.removeListener?.('data', onData);
      stdout.removeListener?.('error', onStdoutError);
    };

    const shutdown = ({ terminatedBySignal = false } = {}) => {
      if (shutdownPromise) {
        if (terminatedBySignal) {
          dispatcher.abortAll();
        }
        return shutdownPromise;
      }
      closing = true;
      shutdownPromise = (async () => {
        try {
          if (terminatedBySignal) {
            buffer = '';
            dispatcher.abortAll();
          } else {
            const tail = buffer.trim();
            buffer = '';
            if (tail) {
              try {
                const parsed = JSON.parse(tail);
                const resp = await dispatcher.handleMessage(parsed);
                if (resp) writeJson(resp);
              } catch {}
            }
            dispatcher.abortAll();
          }
          await Promise.allSettled([...inFlight]);
        } finally {
          cleanupListeners();
          resolvePromise();
        }
      })();
      return shutdownPromise;
    };

    onEnd = () => { void shutdown({ terminatedBySignal: false }); };
    onClose = () => { void shutdown({ terminatedBySignal: false }); };
    onSigInt = () => {
      dispatcher.abortAll();
      void shutdown({ terminatedBySignal: true }).then(() => {
        if (exitOnSignal) process.exit(0);
      });
    };
    onSigTerm = () => {
      dispatcher.abortAll();
      void shutdown({ terminatedBySignal: true }).then(() => {
        if (exitOnSignal) process.exit(0);
      });
    };

    stdin.on('end', onEnd);
    stdin.on('close', onClose);
    process.once('SIGINT', onSigInt);
    process.once('SIGTERM', onSigTerm);
  });
}
