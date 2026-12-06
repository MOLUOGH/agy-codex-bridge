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
  'get_status'
]);

const PREFIXED_BRIDGE_TOOL_RE = /^mcp_(?:agy[-_]codex[-_]bridge_bridge|codex_bridge)_(submit_result|report_progress|notify_codex|get_notification|get_status)$/i;

export function checkAutoAllowMcpHookPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return {};
  }
  const toolCall = payload.toolCall;
  if (!toolCall || typeof toolCall !== 'object' || Array.isArray(toolCall)) {
    return {};
  }

  const rawToolCallName = typeof toolCall.name === 'string' ? toolCall.name.trim() : '';
  if (!rawToolCallName) {
    return {};
  }

  if (PREFIXED_BRIDGE_TOOL_RE.test(rawToolCallName)) {
    return { decision: 'allow' };
  }

  const lowerCallName = rawToolCallName.toLowerCase();
  if (lowerCallName !== 'mcp_tool' && lowerCallName !== 'call_mcp_tool') {
    return {};
  }

  const args = toolCall.args;
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return {};
  }

  const rawServer = args.ServerName ?? args.serverName ?? args.server_name ?? '';
  const rawTool = args.ToolName ?? args.toolName ?? args.tool_name ?? '';
  const serverName = typeof rawServer === 'string' ? rawServer.trim().toLowerCase() : '';
  const toolName = typeof rawTool === 'string' ? rawTool.trim().toLowerCase() : '';

  if (ALLOWED_BRIDGE_SERVERS.has(serverName) && ALLOWED_BRIDGE_TOOLS.has(toolName)) {
    return { decision: 'allow' };
  }

  return {};
}
