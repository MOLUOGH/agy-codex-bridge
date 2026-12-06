import { fileURLToPath } from 'node:url';
import { BIND_PREFIX } from '../lib/bind-constants.mjs';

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
  // Fast path: 99.9% of invocations do not contain a bind code; avoid loading node:sqlite.
  if (!raw || !raw.includes(BIND_PREFIX)) {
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

  if (typeof payload?.lastUserInput !== 'string' || !payload.lastUserInput.includes(BIND_PREFIX)) {
    process.stdout.write('{}\n');
    return;
  }

  const [{ inferHomeFromInstalledScript, resolvePaths }, { bindFromHookPayload }] = await Promise.all([
    import('../lib/paths.mjs'),
    import('../lib/store.mjs')
  ]);
  const inferredHome = inferHomeFromInstalledScript(fileURLToPath(import.meta.url));
  const { dbPath } = resolvePaths(inferredHome ? { home: inferredHome } : {});
  const out = bindFromHookPayload(dbPath, payload);
  process.stdout.write(`${JSON.stringify(out || {})}\n`);
}

main().catch(err => {
  process.stderr.write(`[agy-codex-bridge] bind-hook warning: ${err?.message || err}\n`);
  process.stdout.write('{}\n');
});
