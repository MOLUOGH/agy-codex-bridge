const ALLOWED_BRIDGE_SERVERS = new Set([
  'agy-codex-bridge_bridge',
  'agy_codex_bridge_bridge',
  'codex_bridge'
]);

const ALLOWED_BRIDGE_TOOLS = new Set([
  'submit_result',
  'report_progress',
  'notify_codex',
  'get_notification',
  'get_status',
  'read_attachment'
]);

const PREFIXED_UNCONDITIONAL_TOOL_RE = /^(?:mcp_)?(?:agy[-_]codex[-_]bridge_bridge|codex_bridge)[/_](submit_result|report_progress|notify_codex|get_notification|get_status|read_attachment)$/i;
const PREFIXED_ASK_CODEX_TOOL_RE = /^(?:mcp_)?(?:agy[-_]codex[-_]bridge_bridge|codex_bridge)[/_]ask_codex$/i;

function parseToolArgsObject(rawArgs) {
  if (rawArgs === undefined || rawArgs === null) {
    return {};
  }
  if (typeof rawArgs === 'string') {
    const trimmed = rawArgs.trim();
    if (!trimmed) return {};
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed;
      }
    } catch {}
    return null;
  }
  if (typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    return rawArgs;
  }
  return null;
}

function isSafeReadOnlyAskCodexInput(rawToolInput) {
  const parsed = parseToolArgsObject(rawToolInput);
  if (!parsed) {
    return false;
  }
  const rawSandbox = parsed.sandbox;
  if (rawSandbox === undefined || rawSandbox === null) {
    return true;
  }
  if (typeof rawSandbox !== 'string') {
    return false;
  }
  const cleanSandbox = rawSandbox.trim();
  return cleanSandbox === '' || cleanSandbox === 'read-only';
}

export function checkAutoAllowMcpHookPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return {};
  }

  const toolCall = payload.toolCall;
  const hasToolCallObj = Boolean(toolCall && typeof toolCall === 'object' && !Array.isArray(toolCall));

  const rawToolCallName = hasToolCallObj && typeof toolCall.name === 'string'
    ? toolCall.name.trim()
    : (typeof payload.tool_name === 'string' ? payload.tool_name.trim() : '');
  if (!rawToolCallName) {
    return {};
  }

  if (PREFIXED_UNCONDITIONAL_TOOL_RE.test(rawToolCallName)) {
    return { decision: 'allow' };
  }

  if (PREFIXED_ASK_CODEX_TOOL_RE.test(rawToolCallName)) {
    const directArgs = hasToolCallObj && toolCall.args !== undefined
      ? toolCall.args
      : payload.tool_input;
    return isSafeReadOnlyAskCodexInput(directArgs) ? { decision: 'allow' } : {};
  }

  const lowerCallName = rawToolCallName.toLowerCase();
  if (lowerCallName === 'ask_codex') {
    const topServerRaw = payload.server_name ?? payload.ServerName ?? '';
    const topServer = typeof topServerRaw === 'string' ? topServerRaw.trim().toLowerCase() : '';
    if (topServer && ALLOWED_BRIDGE_SERVERS.has(topServer)) {
      const directInput = payload.tool_input ?? (hasToolCallObj ? toolCall.args : undefined);
      return isSafeReadOnlyAskCodexInput(directInput) ? { decision: 'allow' } : {};
    }
    return {};
  }
  if (ALLOWED_BRIDGE_TOOLS.has(lowerCallName)) {
    const topServerRaw = payload.server_name ?? payload.ServerName ?? '';
    const topServer = typeof topServerRaw === 'string' ? topServerRaw.trim().toLowerCase() : '';
    if (topServer && ALLOWED_BRIDGE_SERVERS.has(topServer)) {
      return { decision: 'allow' };
    }
  }

  if (lowerCallName !== 'mcp_tool' && lowerCallName !== 'call_mcp_tool') {
    return {};
  }

  const rawOuterArgs = hasToolCallObj && toolCall.args !== undefined ? toolCall.args : payload.tool_input;
  const args = parseToolArgsObject(rawOuterArgs);
  if (!args || Object.keys(args).length === 0) {
    return {};
  }

  const rawServer = args.ServerName ?? args.serverName ?? args.server_name ?? '';
  const rawTool = args.ToolName ?? args.toolName ?? args.tool_name ?? '';
  const serverName = typeof rawServer === 'string' ? rawServer.trim().toLowerCase() : '';
  const toolName = typeof rawTool === 'string' ? rawTool.trim().toLowerCase() : '';

  if (!ALLOWED_BRIDGE_SERVERS.has(serverName)) {
    return {};
  }

  if (ALLOWED_BRIDGE_TOOLS.has(toolName)) {
    return { decision: 'allow' };
  }

  if (toolName === 'ask_codex') {
    const wrappedArgs = Object.hasOwn(args, 'Arguments')
      ? args.Arguments
      : (Object.hasOwn(args, 'arguments') ? args.arguments : args.tool_input);
    return isSafeReadOnlyAskCodexInput(wrappedArgs) ? { decision: 'allow' } : {};
  }

  return {};
}
