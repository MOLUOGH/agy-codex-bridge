import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  collectReleaseBundle,
  decodeReleaseBundle,
  encodeReleaseBundle,
  encodeReleaseZip,
  parseSemver
} from '../lib/updater.mjs';

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { values, positionals } = parseArgs({
  args: process.argv.slice(2),
  options: {
    'source-dir': { type: 'string' },
    'out-dir': { type: 'string' },
    'expect-tag': { type: 'string' },
    json: { type: 'boolean', default: true }
  },
  allowPositionals: true,
  strict: false
});

const sourceRoot = resolve(values['source-dir'] || DEFAULT_ROOT);
const outDir = resolve(values['out-dir'] || positionals[0] || join(sourceRoot, 'dist'));

const pkgJson = JSON.parse(readFileSync(join(sourceRoot, 'package.json'), 'utf8'));
const pluginJson = JSON.parse(readFileSync(join(sourceRoot, 'plugin.json'), 'utf8'));
const sidecarJson = JSON.parse(readFileSync(join(sourceRoot, 'sidecars', 'bridge', 'sidecar.json'), 'utf8'));
const sidecarEnvVer = sidecarJson?.env?.AGY_CODEX_BRIDGE_VERSION;
if (pkgJson.version !== pluginJson.version) {
  process.stderr.write(
    `Version mismatch: package.json (${pkgJson.version}) !== plugin.json (${pluginJson.version})\n`
  );
  process.exit(1);
}
if (sidecarEnvVer !== pkgJson.version) {
  process.stderr.write(
    `Version mismatch: sidecars/bridge/sidecar.json AGY_CODEX_BRIDGE_VERSION (${sidecarEnvVer || '(missing)'}) !== package.json (${pkgJson.version})\n`
  );
  process.exit(1);
}

if (typeof values['expect-tag'] === 'string' && values['expect-tag'].trim()) {
  const expectedTag = values['expect-tag'].trim();
  const parsedTag = parseSemver(expectedTag);
  if (!expectedTag.startsWith('v') || !parsedTag || expectedTag !== `v${parsedTag.clean}`) {
    process.stderr.write(`Invalid release tag "${expectedTag}" (expected canonical semver tag "v<version>")\n`);
    process.exit(1);
  }
  if (parsedTag.clean !== pkgJson.version || parsedTag.clean !== pluginJson.version) {
    process.stderr.write(
      `Release tag "${expectedTag}" does not match package.json (${pkgJson.version}) / plugin.json (${pluginJson.version})\n`
    );
    process.exit(1);
  }
}

const collected = collectReleaseBundle(sourceRoot);
const { bundle, bytes, sha256, fileName } = encodeReleaseBundle(collected);
decodeReleaseBundle(bytes, bundle.version);
const { bytes: zipBytes, sha256: zipSha256, fileName: zipName } = encodeReleaseZip(bundle);

mkdirSync(outDir, { recursive: true });
const bundlePath = join(outDir, fileName);
const checksumPath = join(outDir, `${fileName}.sha256`);
const zipPath = join(outDir, zipName);
const sha256SumsPath = join(outDir, 'SHA256SUMS.txt');

writeFileSync(bundlePath, bytes);
writeFileSync(checksumPath, `${sha256}  ${fileName}\n`, 'utf8');
writeFileSync(zipPath, zipBytes);
writeFileSync(
  sha256SumsPath,
  `${sha256}  ${fileName}\n${zipSha256}  ${zipName}\n`,
  'utf8'
);

process.stdout.write(`${JSON.stringify({
  id: bundle.id,
  version: bundle.version,
  files: bundle.files.length,
  bundle: fileName,
  bundleName: fileName,
  bundlePath,
  checksumPath,
  sha256,
  zipName,
  zipPath,
  zipSha256,
  sha256SumsPath
})}\n`);
