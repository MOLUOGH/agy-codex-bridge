import { tmpdir } from 'node:os';
import { parseArgs } from 'node:util';
import { uninstallBridgePlugin } from '../lib/installer.mjs';

async function main() {
  try { process.chdir(tmpdir()); } catch {}

  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      home: { type: 'string' },
      'codex-home': { type: 'string' },
      'keep-settings': { type: 'boolean', default: false },
      'skip-codex': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false }
    },
    strict: false
  });

  const result = await uninstallBridgePlugin({
    ...(typeof values.home === 'string' ? { home: values.home } : {}),
    ...(typeof values['codex-home'] === 'string' ? { codexHome: values['codex-home'] } : {}),
    purge: !values['keep-settings'],
    skipCodex: Boolean(values['skip-codex'])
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
