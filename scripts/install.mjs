import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { installBridgePlugin } from '../lib/installer.mjs';
import { isSupportedNodeVersion } from '../lib/paths.mjs';

async function main() {
  if (!isSupportedNodeVersion(process.versions.node)) {
    throw new Error(`Node.js >= 22.13 is required (current: ${process.versions.node})`);
  }

  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      home: { type: 'string' },
      'codex-home': { type: 'string' },
      db: { type: 'string' },
      'migrate-db': { type: 'string' },
      'skip-codex': { type: 'boolean', default: false },
      'compat-global-mcp': { type: 'boolean', default: false },
      'auto-allow-mcp': { type: 'boolean' },
      'no-auto-allow-mcp': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false }
    },
    strict: false
  });

  const autoAllowMcp = values['no-auto-allow-mcp']
    ? false
    : (values['auto-allow-mcp'] !== undefined ? Boolean(values['auto-allow-mcp']) : undefined);

  const sourceDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const result = await installBridgePlugin({
    sourceDir,
    ...(typeof values.home === 'string' ? { home: values.home } : {}),
    ...(typeof values['codex-home'] === 'string' ? { codexHome: values['codex-home'] } : {}),
    ...(typeof values.db === 'string' ? { dbPath: values.db } : {}),
    ...(typeof values['migrate-db'] === 'string' ? { migrateDbPath: values['migrate-db'] } : {}),
    skipCodex: Boolean(values['skip-codex']),
    compatGlobalMcp: values['compat-global-mcp'] ? true : 'auto',
    ...(autoAllowMcp !== undefined ? { autoAllowMcp } : {})
  });

  if (values.json) {
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }

  process.stdout.write(`已安装 Agy Codex Bridge v${result.version}\n`);
  process.stdout.write(`- 插件目录: ${result.installDir}\n`);
  process.stdout.write(`- 数据存储: ${result.dbPath}\n`);
  process.stdout.write(`- 运行环境: ${result.runtime.command} (Node ${result.runtime.nodeVersion}${result.runtime.isElectron ? ', Electron-as-Node' : ''})\n`);
  if (result.mcpAutoAllow?.enabled) {
    process.stdout.write(`- 本地 MCP 免确认规则已就绪: agy-codex-bridge_bridge (新增 ${result.mcpAutoAllow.addedGrants.length} 条规则)\n`);
  } else {
    process.stdout.write('- 已跳过本地 MCP 免确认规则预写 (--no-auto-allow-mcp)\n');
  }
  if (result.mcpRefresh?.ok) {
    process.stdout.write('- 已在线刷新当前 Antigravity 窗口的 agy-codex-bridge_bridge MCP 服务\n');
  }
  if (!result.codex.skipped) {
    process.stdout.write(`- Codex MCP 配置已同步: ${result.codex.configPath}\n`);
  }
  for (const mig of result.migrations) {
    if (mig.migrated) {
      process.stdout.write(`- 已从旧版原型数据库迁移 ${mig.jobsImported} 条历史任务${mig.conversationId ? `（保留绑定会话 ${mig.conversationId}）` : ''}\n`);
    }
  }
  process.stdout.write('\n快速上手（3 步一对一连通）：\n');
  process.stdout.write('  1. 在目标 Antigravity 对话右上角点击「+ -> Codex Bridge」打开右侧栏（或打开左侧栏 Codex Bridge 全局控制台）；\n');
  process.stdout.write('  2. 点击蓝色主按钮「复制指令发给 Codex」（自动开启本会话收信白名单并复制一对一配对指令）；\n');
  process.stdout.write('  3. 首次安装插件后，请在 Codex 中新建一条对话（或重开 Codex）以加载刚写入 config.toml 的 codex_bridge 工具，粘贴发送指令即可连通！\n');
  process.stdout.write('\n提示：安装过程未关闭当前 Antigravity 客户端；如右侧「+」菜单暂未显示 Codex Bridge 面板，可在当前对话结束后重新打开客户端。\n');
}

main().catch(err => {
  process.stderr.write(`安装失败：${err?.message || err}\n`);
  process.exitCode = 1;
});
