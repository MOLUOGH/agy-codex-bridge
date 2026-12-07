import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { uninstallBridgePlugin } from '../lib/installer.mjs';

async function main() {
  const origCwd = (typeof process.env.AGY_ORIG_CWD === 'string' && process.env.AGY_ORIG_CWD.trim())
    ? resolve(process.env.AGY_ORIG_CWD.trim())
    : process.cwd();

  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      home: { type: 'string' },
      'codex-home': { type: 'string' },
      'claude-config': { type: 'string' },
      claude: { type: 'boolean' },
      'with-claude': { type: 'boolean' },
      'skip-claude': { type: 'boolean', default: false },
      'keep-settings': { type: 'boolean', default: false },
      'skip-codex': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false }
    },
    strict: false
  });

  const resolveUserOptPath = rawVal => (
    typeof rawVal === 'string' && rawVal.trim()
      ? resolve(origCwd, rawVal.trim())
      : undefined
  );
  const resolvedHome = resolveUserOptPath(values.home);
  const resolvedCodexHome = resolveUserOptPath(values['codex-home']);
  const resolvedClaudeConfig = resolveUserOptPath(values['claude-config']);

  try { process.chdir(tmpdir()); } catch {}

  const forceClaude = Boolean(values.claude || values['with-claude']);
  const skipClaude = Boolean(values['skip-claude']);
  if (forceClaude && skipClaude) {
    throw new Error('Cannot combine --claude / --with-claude with --skip-claude');
  }

  const result = await uninstallBridgePlugin({
    ...(resolvedHome !== undefined ? { home: resolvedHome } : {}),
    ...(resolvedCodexHome !== undefined ? { codexHome: resolvedCodexHome } : {}),
    ...(resolvedClaudeConfig !== undefined ? { claudeConfigPath: resolvedClaudeConfig } : {}),
    ...(forceClaude ? { claude: true } : {}),
    purge: !values['keep-settings'],
    skipCodex: Boolean(values['skip-codex']),
    ...(values['skip-claude'] !== undefined && skipClaude ? { skipClaude: true } : {})
  });

  if (values.json) {
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }

  process.stdout.write(
    result.purged
      ? '已卸载 Agy Codex Bridge 并清理插件数据（原生聊天记录与其他配置均已保留）。\n'
      : '已卸载 Agy Codex Bridge（绑定会话与历史任务数据已保留）。\n'
  );
  if (result.codex?.removed) {
    process.stdout.write('- 已从 Codex config.toml 移除 [mcp_servers.codex_bridge]。\n');
  } else if (result.codex?.warning) {
    process.stdout.write(`- 注意：Codex 配置格式异常，已原样保留未改动 (${result.codex.configPath})\n`);
  }
  if (result.claude?.removed) {
    process.stdout.write(`- 已从 Claude Code 配置移除 mcpServers.codex_bridge: ${result.claude.configPath}\n`);
  } else if (result.claude?.warning) {
    process.stdout.write(`- 注意：Claude Code 配置格式异常，已原样保留未改动 (${result.claude.configPath})\n`);
  }
  if (Array.isArray(result.lockedPaths) && result.lockedPaths.length > 0) {
    process.stdout.write(
      `插件已取消注册，但以下目录正被进程占用（完全退出客户端后可手动删除）：\n- ${result.lockedPaths.join('\n- ')}\n`
    );
  }
}

main().catch(err => {
  process.stderr.write(`卸载失败：${err?.message || err}\n`);
  process.exitCode = 1;
});
