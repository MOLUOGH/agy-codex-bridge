import { fileURLToPath } from 'node:url';
import {
  checkAutoAllowMcpHookPayload,
  readAutoAllowMcpEnabledReadOnly
} from '../lib/auto-allow.mjs';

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
  const raw = await readStdinText();
  if (!raw || !raw.trim()) {
    process.stdout.write('{}\n');
    return;
  }

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    process.stdout.write('{}\n');
    return;
  }

  const out = checkAutoAllowMcpHookPayload(payload);
  if (out?.decision === 'allow') {
    const { inferHomeFromInstalledScript, resolvePaths } = await import('../lib/paths.mjs');
    const inferredHome = inferHomeFromInstalledScript(fileURLToPath(import.meta.url));
    const { dbPath } = resolvePaths(inferredHome ? { home: inferredHome } : {});
    if (!(await readAutoAllowMcpEnabledReadOnly(dbPath))) {
      process.stdout.write('{}\n');
      return;
    }
  }
  process.stdout.write(`${JSON.stringify(out || {})}\n`);
}

main().catch(err => {
  process.stderr.write(`[agy-codex-bridge] auto-allow-hook warning: ${err?.message || err}\n`);
  process.stdout.write('{}\n');
});
