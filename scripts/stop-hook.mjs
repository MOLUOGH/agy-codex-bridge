import { fileURLToPath } from 'node:url';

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
  // Fast path: skip loading node:sqlite unless stopping on NO_TOOL_CALL while fullyIdle.
  if (!raw || !raw.includes('NO_TOOL_CALL')) {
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

  if (
    !payload
    || typeof payload !== 'object'
    || Array.isArray(payload)
    || payload.fullyIdle !== true
    || (typeof payload.error === 'string' && payload.error.trim())
  ) {
    process.stdout.write('{}\n');
    return;
  }

  const termReason = typeof payload.terminationReason === 'string' ? payload.terminationReason.trim() : '';
  if (termReason !== 'NO_TOOL_CALL' && termReason !== 'EXECUTOR_TERMINATION_REASON_NO_TOOL_CALL') {
    process.stdout.write('{}\n');
    return;
  }

  const [{ inferHomeFromInstalledScript, resolvePaths }, { checkStopHookPayload }] = await Promise.all([
    import('../lib/paths.mjs'),
    import('../lib/store.mjs')
  ]);
  const inferredHome = inferHomeFromInstalledScript(fileURLToPath(import.meta.url));
  const { dbPath } = resolvePaths(inferredHome ? { home: inferredHome } : {});
  const out = checkStopHookPayload(dbPath, payload);
  process.stdout.write(`${JSON.stringify(out || {})}\n`);
}

main().catch(err => {
  process.stderr.write(`[agy-codex-bridge] stop-hook warning: ${err?.message || err}\n`);
  process.stdout.write('{}\n');
});
