import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import tls from 'node:tls';
import { crc32, deflateRawSync, gunzipSync, gzipSync } from 'node:zlib';
import { inspectClaudeMcpConfig } from './claude-config.mjs';
import { installBridgePlugin } from './installer.mjs';
import { PLUGIN_ID, atomicWriteJson, resolvePaths } from './paths.mjs';
import { BridgeError } from './store.mjs';

export const GITHUB_REPO_URL = 'https://github.com/MOLUOGH/agy-codex-bridge';
export const DEFAULT_UPDATE_CHECK_TTL_MS = 12 * 60 * 60 * 1000;
export const MAX_RELEASE_BUNDLE_BYTES = 16 * 1024 * 1024;
export const MAX_UNPACKED_BUNDLE_BYTES = 32 * 1024 * 1024;

const BUNDLE_ITEMS = [
  'assets',
  'CHANGELOG.md',
  'docs/INSTALL_AGENT.md',
  'lib',
  'scripts',
  'sidecars',
  'skills',
  'hooks.json',
  'install.ps1',
  'install.sh',
  'LICENSE',
  'mcp_config.json',
  'package.json',
  'plugin.json',
  'README.md',
  'README_EN.md',
  'uninstall.ps1',
  'uninstall.sh'
];

const REQUIRED_BUNDLE_FILES = [
  'package.json',
  'plugin.json',
  'hooks.json',
  'mcp_config.json',
  'scripts/bridge.mjs',
  'sidecars/bridge/sidecar.json',
  'sidecars/bridge/main.mjs'
];

export function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function extractChangelogSection(changelogText, versionOrTag) {
  if (typeof changelogText !== 'string' || !changelogText.trim()) return '';
  const targetVer = String(versionOrTag || '').trim().replace(/^v/, '');
  if (!targetVer) return '';
  const escapedVer = targetVer.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const headingRe = new RegExp(`^##\\s+\\[${escapedVer}\\](?:\\s|$|[—–-])`);
  const lines = changelogText.replace(/\r\n/g, '\n').split('\n');
  let startIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (headingRe.test(lines[i].trim())) {
      startIdx = i + 1;
      break;
    }
  }
  if (startIdx < 0) return '';
  const bodyLines = [];
  for (let i = startIdx; i < lines.length; i++) {
    if (/^##\s+/.test(lines[i].trim())) {
      break;
    }
    bodyLines.push(lines[i]);
  }
  while (bodyLines.length > 0 && !bodyLines[0].trim()) {
    bodyLines.shift();
  }
  while (bodyLines.length > 0 && (!bodyLines[bodyLines.length - 1].trim() || bodyLines[bodyLines.length - 1].trim() === '---')) {
    bodyLines.pop();
  }
  return bodyLines.join('\n').trim();
}

export function normalizeUpdateChannel(channel) {
  return channel === 'beta' ? 'beta' : 'stable';
}

export function parseSemver(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const match = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(trimmed);
  if (!match) return null;
  if (match[4] && match[4].split('.').some(id => /^0\d+$/.test(id))) return null;
  return {
    major: match[1],
    minor: match[2],
    patch: match[3],
    prerelease: match[4] || '',
    clean: `${match[1]}.${match[2]}.${match[3]}${match[4] ? `-${match[4]}` : ''}`
  };
}

function compareNumericStrings(a, b) {
  if (a.length !== b.length) return a.length > b.length ? 1 : -1;
  return a === b ? 0 : (a > b ? 1 : -1);
}

export function compareSemver(a, b) {
  const x = parseSemver(a);
  const y = parseSemver(b);
  if (!x || !y) return null;
  for (const field of ['major', 'minor', 'patch']) {
    const diff = compareNumericStrings(x[field], y[field]);
    if (diff !== 0) return diff;
  }
  if (!x.prerelease && !y.prerelease) return 0;
  if (!x.prerelease) return 1;
  if (!y.prerelease) return -1;
  const left = x.prerelease.split('.');
  const right = y.prerelease.split('.');
  const len = Math.max(left.length, right.length);
  for (let i = 0; i < len; i++) {
    if (left[i] === undefined) return -1;
    if (right[i] === undefined) return 1;
    if (left[i] === right[i]) continue;
    const ln = /^\d+$/.test(left[i]);
    const rn = /^\d+$/.test(right[i]);
    if (ln && rn) return compareNumericStrings(left[i], right[i]);
    if (ln !== rn) return ln ? -1 : 1;
    return left[i] > right[i] ? 1 : -1;
  }
  return 0;
}

export function isSameMajorVersion(currentVer, nextVer) {
  const a = parseSemver(currentVer);
  const b = parseSemver(nextVer);
  return Boolean(a && b && a.major === b.major);
}

export function releaseBundleName(version) {
  const clean = String(version || '').trim().replace(/^v/i, '');
  return `${PLUGIN_ID}-v${clean}.bundle.gz`;
}

export function releaseZipName(version) {
  const clean = String(version || '').trim().replace(/^v/i, '');
  return `${PLUGIN_ID}-v${clean}.zip`;
}

export function parseGitHubRepoUrl(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:' || u.hostname !== 'github.com' || u.port || u.username || u.password) {
      return null;
    }
    const match = /^\/([\w.-]+)\/([\w.-]+?)\/?$/.exec(u.pathname);
    const repo = match?.[2]?.replace(/\.git$/i, '');
    if (!match || !repo) return null;
    return { owner: match[1], repo };
  } catch {
    return null;
  }
}

export function isSafeBundlePath(relPath) {
  if (typeof relPath !== 'string' || !relPath || relPath.length > 220) return false;
  if (relPath.includes('\\') || relPath.includes(':') || relPath.startsWith('/')) return false;
  const parts = relPath.split('/');
  if (!parts[0] || parts[0].startsWith('.')) return false;
  return parts.every(
    part =>
      part
      && part !== '.'
      && part !== '..'
      && !/[ .]$/.test(part)
      && !/[\x00-\x1f<>"|?*]/.test(part)
      && !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)
  );
}

function canonicalizeBundleFileBytes(relPath, rawBytes) {
  const lower = relPath.toLowerCase();
  const isCrlfText = lower.endsWith('.ps1') || lower.endsWith('.cmd') || lower.endsWith('.bat');
  const isLfText = lower === 'license'
    || lower.endsWith('.sh')
    || lower.endsWith('.mjs')
    || lower.endsWith('.js')
    || lower.endsWith('.json')
    || lower.endsWith('.md')
    || lower.endsWith('.svg')
    || lower.endsWith('.toml')
    || lower.endsWith('.yml')
    || lower.endsWith('.yaml')
    || lower.endsWith('.txt');
  if (!isCrlfText && !isLfText) return rawBytes;
  const decoded = rawBytes.toString('utf8');
  const withoutBom = decoded.charCodeAt(0) === 0xfeff ? decoded.slice(1) : decoded;
  const lfNormalized = withoutBom.replace(/\r\n/g, '\n');
  const outText = isCrlfText ? lfNormalized.replace(/\n/g, '\r\n') : lfNormalized;
  return Buffer.from(outText, 'utf8');
}

export function collectReleaseBundle(sourceDir) {
  const resolvedSource = resolve(sourceDir);
  const pkg = JSON.parse(readFileSync(join(resolvedSource, 'package.json'), 'utf8'));
  const files = [];

  function walk(targetPath) {
    const stat = lstatSync(targetPath);
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing symlink in release bundle: ${targetPath}`);
    }
    if (stat.isDirectory()) {
      for (const child of readdirSync(targetPath).sort()) {
        walk(join(targetPath, child));
      }
      return;
    }
    if (!stat.isFile()) return;
    const rel = relative(resolvedSource, targetPath).replaceAll('\\', '/');
    if (rel.startsWith('docs/images/')) return;
    if (!isSafeBundlePath(rel)) {
      throw new Error(`Unsafe bundle file path: ${rel}`);
    }
    const bytes = canonicalizeBundleFileBytes(rel, readFileSync(targetPath));
    files.push({
      path: rel,
      sha256: sha256Hex(bytes),
      data: bytes.toString('base64')
    });
  }

  for (const entry of BUNDLE_ITEMS) {
    const full = join(resolvedSource, entry);
    if (!existsSync(full)) continue;
    walk(full);
  }

  files.sort((a, b) => (a.path < b.path ? -1 : (a.path > b.path ? 1 : 0)));
  return validateReleaseBundle({
    format: 1,
    id: PLUGIN_ID,
    version: pkg.version,
    files
  });
}

export function validateReleaseBundle(bundle, expectedVersion) {
  if (
    !bundle
    || typeof bundle !== 'object'
    || bundle.format !== 1
    || bundle.id !== PLUGIN_ID
    || typeof bundle.version !== 'string'
    || bundle.version.includes('+')
    || !parseSemver(bundle.version)
    || (expectedVersion && bundle.version !== expectedVersion)
    || !Array.isArray(bundle.files)
    || bundle.files.length === 0
    || bundle.files.length > 500
  ) {
    throw new BridgeError('更新安装包元数据校验失败', 'INVALID_BUNDLE');
  }

  const seenNames = new Set();
  const seenDirs = new Set();
  let totalBytes = 0;

  for (const item of bundle.files) {
    if (
      !item
      || !isSafeBundlePath(item.path)
      || typeof item.data !== 'string'
      || !/^([A-Za-z0-9+/]{4})*([A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(item.data)
    ) {
      throw new BridgeError(`安装包内文件路径或编码无效: ${item?.path || ''}`, 'INVALID_BUNDLE');
    }
    const lower = item.path.normalize('NFC').toLowerCase();
    if (seenNames.has(lower) || seenDirs.has(lower)) {
      throw new BridgeError(`安装包路径冲突: ${item.path}`, 'INVALID_BUNDLE');
    }
    for (let idx = lower.indexOf('/'); idx !== -1; idx = lower.indexOf('/', idx + 1)) {
      const dirPrefix = lower.slice(0, idx);
      if (seenNames.has(dirPrefix)) {
        throw new BridgeError(`安装包目录冲突: ${item.path}`, 'INVALID_BUNDLE');
      }
      seenDirs.add(dirPrefix);
    }
    seenNames.add(lower);

    const bytes = Buffer.from(item.data, 'base64');
    totalBytes += bytes.length;
    if (totalBytes > MAX_UNPACKED_BUNDLE_BYTES || sha256Hex(bytes) !== String(item.sha256 || '').toLowerCase()) {
      throw new BridgeError(`安装包文件 SHA-256 校验失败: ${item.path}`, 'CHECKSUM_MISMATCH');
    }
  }

  for (const reqFile of REQUIRED_BUNDLE_FILES) {
    if (!seenNames.has(reqFile.toLowerCase())) {
      throw new BridgeError(`安装包缺少核心文件: ${reqFile}`, 'INVALID_BUNDLE');
    }
  }

  const readBundleJson = relPath => {
    const entry = bundle.files.find(f => f.path === relPath);
    return JSON.parse(Buffer.from(entry.data, 'base64').toString('utf8'));
  };

  const pkgJson = readBundleJson('package.json');
  const pluginJson = readBundleJson('plugin.json');
  if (pkgJson.name !== PLUGIN_ID || pkgJson.version !== bundle.version || pluginJson.name !== PLUGIN_ID || pluginJson.version !== bundle.version) {
    throw new BridgeError('安装包内部版本声明不一致', 'INVALID_BUNDLE');
  }

  return bundle;
}

export function encodeReleaseBundle(sourceOrBundle) {
  const bundle = typeof sourceOrBundle === 'string'
    ? collectReleaseBundle(sourceOrBundle)
    : validateReleaseBundle(sourceOrBundle);
  const gzipped = Buffer.from(gzipSync(Buffer.from(JSON.stringify(bundle), 'utf8'), { level: 9 }));
  // Pin RFC 1952 OS header byte to 255 (unknown) for byte-for-byte cross-platform determinism
  if (gzipped.length >= 10) {
    gzipped[9] = 0xff;
  }
  return {
    bundle,
    bytes: gzipped,
    sha256: sha256Hex(gzipped),
    fileName: releaseBundleName(bundle.version)
  };
}

export function encodeReleaseZip(sourceOrBundle) {
  const bundle = typeof sourceOrBundle === 'string'
    ? collectReleaseBundle(sourceOrBundle)
    : validateReleaseBundle(sourceOrBundle);

  const localParts = [];
  const centralParts = [];
  let localOffset = 0;
  const dosTime = 0x0000;
  const dosDate = 0x0021; // 1980-01-01 00:00:00 deterministic timestamp
  const utf8Flag = 0x0800;

  for (const item of bundle.files) {
    const entryPath = `${PLUGIN_ID}/${item.path}`;
    const nameBuf = Buffer.from(entryPath, 'utf8');
    const rawBuf = Buffer.from(item.data, 'base64');
    const crc = crc32(rawBuf) >>> 0;
    const deflated = deflateRawSync(rawBuf, { level: 9 });
    const useDeflate = rawBuf.length > 0 && deflated.length < rawBuf.length;
    const method = useDeflate ? 8 : 0;
    const compBuf = useDeflate ? deflated : rawBuf;
    const unixMode = item.path.endsWith('.sh') ? 0o100755 : 0o100644;
    const extAttr = (unixMode << 16) >>> 0;

    const localHdr = Buffer.alloc(30);
    localHdr.writeUInt32LE(0x04034b50, 0);
    localHdr.writeUInt16LE(20, 4);
    localHdr.writeUInt16LE(utf8Flag, 6);
    localHdr.writeUInt16LE(method, 8);
    localHdr.writeUInt16LE(dosTime, 10);
    localHdr.writeUInt16LE(dosDate, 12);
    localHdr.writeUInt32LE(crc, 14);
    localHdr.writeUInt32LE(compBuf.length, 18);
    localHdr.writeUInt32LE(rawBuf.length, 22);
    localHdr.writeUInt16LE(nameBuf.length, 26);
    localHdr.writeUInt16LE(0, 28);

    const centralHdr = Buffer.alloc(46);
    centralHdr.writeUInt32LE(0x02014b50, 0);
    centralHdr.writeUInt16LE(0x0314, 4); // Unix + PKZIP 2.0
    centralHdr.writeUInt16LE(20, 6);
    centralHdr.writeUInt16LE(utf8Flag, 8);
    centralHdr.writeUInt16LE(method, 10);
    centralHdr.writeUInt16LE(dosTime, 12);
    centralHdr.writeUInt16LE(dosDate, 14);
    centralHdr.writeUInt32LE(crc, 16);
    centralHdr.writeUInt32LE(compBuf.length, 20);
    centralHdr.writeUInt32LE(rawBuf.length, 24);
    centralHdr.writeUInt16LE(nameBuf.length, 28);
    centralHdr.writeUInt16LE(0, 30);
    centralHdr.writeUInt16LE(0, 32);
    centralHdr.writeUInt16LE(0, 34);
    centralHdr.writeUInt16LE(0, 36);
    centralHdr.writeUInt32LE(extAttr, 38);
    centralHdr.writeUInt32LE(localOffset, 42);

    localParts.push(localHdr, nameBuf, compBuf);
    centralParts.push(centralHdr, nameBuf);
    localOffset += localHdr.length + nameBuf.length + compBuf.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(bundle.files.length, 8);
  eocd.writeUInt16LE(bundle.files.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(localOffset, 16);
  eocd.writeUInt16LE(0, 20);

  const zipBytes = Buffer.concat([...localParts, centralBuf, eocd]);
  return {
    bundle,
    bytes: zipBytes,
    sha256: sha256Hex(zipBytes),
    fileName: releaseZipName(bundle.version)
  };
}

export function decodeReleaseBundle(gzippedBytes, expectedVersion) {
  let rawJson;
  try {
    rawJson = gunzipSync(gzippedBytes, { maxOutputLength: MAX_UNPACKED_BUNDLE_BYTES }).toString('utf8');
  } catch {
    throw new BridgeError('解压更新安装包失败', 'INVALID_BUNDLE');
  }
  let parsed;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new BridgeError('解析更新安装包 JSON 失败', 'INVALID_BUNDLE');
  }
  return validateReleaseBundle(parsed, expectedVersion);
}

export function unpackBundleToDirectory(bundle, destDir) {
  const root = resolve(destDir);
  mkdirSync(root, { recursive: true });
  for (const item of bundle.files) {
    const targetPath = resolve(root, ...item.path.split('/'));
    const rel = relative(root, targetPath);
    if (rel.startsWith('..') || isAbsolute(rel)) {
      throw new BridgeError('安装包路径越界', 'INVALID_BUNDLE');
    }
    mkdirSync(dirname(targetPath), { recursive: true });
    writeFileSync(targetPath, Buffer.from(item.data, 'base64'), {
      mode: item.path.endsWith('.sh') ? 0o755 : 0o644
    });
  }
}

function isAllowedGitHubUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:' || u.port || u.username || u.password) return false;
    return (
      u.hostname === 'api.github.com'
      || u.hostname === 'github.com'
      || (u.hostname.endsWith('.githubusercontent.com') && u.hostname.length > '.githubusercontent.com'.length)
    );
  } catch {
    return false;
  }
}

function detectSystemHttpProxyUrl({ env = process.env, platform = process.platform, spawnSyncFn = spawnSync } = {}) {
  for (const k of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']) {
    const val = typeof env?.[k] === 'string' ? env[k].trim() : '';
    if (val && /^https?:\/\//i.test(val)) return val;
  }
  if (platform !== 'win32') return '';
  try {
    const reg = spawnSyncFn(
      'reg.exe',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { encoding: 'utf8', windowsHide: true, timeout: 1200, env }
    );
    if (reg.error || reg.status !== 0 || !reg.stdout) return '';
    const enabledMatch = /ProxyEnable\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(reg.stdout);
    if (!enabledMatch || parseInt(enabledMatch[1], 16) === 0) return '';
    const serverMatch = /ProxyServer\s+REG_SZ\s+([^\r\n]+)/i.exec(reg.stdout);
    const rawServer = serverMatch?.[1]?.trim() || '';
    if (!rawServer) return '';
    if (/^https?:\/\//i.test(rawServer)) return rawServer;
    const httpsPart = rawServer.split(';').map(s => s.trim()).find(s => s.toLowerCase().startsWith('https='));
    const hostPort = httpsPart ? httpsPart.slice(6) : (rawServer.includes('=') ? '' : rawServer);
    return hostPort ? `http://${hostPort}` : '';
  } catch {
    return '';
  }
}

function shouldBypassProxy(hostname, env = process.env) {
  const host = String(hostname || '').trim().toLowerCase();
  if (!host || host === '127.0.0.1' || host === 'localhost' || host === '::1') return true;
  const rawNoProxy = typeof env?.NO_PROXY === 'string' && env.NO_PROXY.trim()
    ? env.NO_PROXY
    : (typeof env?.no_proxy === 'string' ? env.no_proxy : '');
  if (!rawNoProxy.trim()) return false;
  for (const token of rawNoProxy.split(',')) {
    const clean = token.trim().toLowerCase().replace(/:\d+$/, '');
    if (!clean) continue;
    if (clean === '*') return true;
    const bare = clean.startsWith('.') ? clean.slice(1) : clean;
    if (host === bare || host.endsWith(`.${bare}`)) return true;
  }
  return false;
}

function requestHttpsThroughHttpProxy(
  targetUrlStr,
  proxyUrlStr,
  { method = 'GET', headers = {}, timeoutMs = 12000, maxBytes = MAX_RELEASE_BUNDLE_BYTES, ca } = {}
) {
  const target = new URL(targetUrlStr);
  const proxy = new URL(proxyUrlStr);
  const proxyPort = Number(proxy.port) || (proxy.protocol === 'https:' ? 443 : 80);
  const connectTimeoutMs = Math.min(10000, Math.max(1000, timeoutMs));

  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    let activeSocket = null;
    let activeTlsSocket = null;
    const cleanupSockets = () => {
      try { activeTlsSocket?.destroy(); } catch {}
      try { activeSocket?.destroy(); } catch {}
    };
    const clearTimers = () => {
      clearTimeout(connectTimer);
      clearTimeout(timer);
    };
    const fail = err => {
      if (settled) return;
      settled = true;
      clearTimers();
      cleanupSockets();
      rejectPromise(err);
    };
    const connectTimer = setTimeout(() => {
      try { connectReq.destroy(); } catch {}
      fail(new Error('Proxy CONNECT timed out'));
    }, connectTimeoutMs);
    const timer = setTimeout(() => {
      try { connectReq.destroy(); } catch {}
      fail(new Error('Proxy request timed out'));
    }, timeoutMs);

    const connectHeaders = { Host: `${target.hostname}:443` };
    if (proxy.username || proxy.password) {
      const auth = Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64');
      connectHeaders['Proxy-Authorization'] = `Basic ${auth}`;
    }

    const connectReq = (proxy.protocol === 'https:' ? https : http).request({
      host: proxy.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: `${target.hostname}:443`,
      headers: connectHeaders,
      agent: false,
      timeout: connectTimeoutMs
    });

    connectReq.once('timeout', () => {
      try { connectReq.destroy(); } catch {}
      fail(new Error('Proxy CONNECT timed out'));
    });

    connectReq.once('error', err => {
      fail(err);
    });

    connectReq.once('connect', (connectRes, socket, head) => {
      clearTimeout(connectTimer);
      activeSocket = socket;
      socket.once('error', err => fail(err));
      socket.once('close', () => {
        if (!settled) fail(new Error('Proxy tunnel closed before response completed'));
      });
      if (connectRes.statusCode !== 200) {
        connectRes.resume?.();
        fail(new Error(`Proxy CONNECT returned ${connectRes.statusCode}`));
        return;
      }
      if (head && head.length > 0) {
        socket.unshift(head);
      }
      const tlsSocket = tls.connect({
        socket,
        servername: target.hostname,
        ...(ca ? { ca } : {})
      });
      activeTlsSocket = tlsSocket;
      tlsSocket.once('error', err => {
        fail(err);
      });
      tlsSocket.once('close', () => {
        if (!settled) fail(new Error('Proxy TLS tunnel closed before response completed'));
      });
      tlsSocket.once('secureConnect', () => {
        if (settled) return;
        const req = https.request({
          host: target.hostname,
          port: 443,
          method,
          path: `${target.pathname}${target.search}`,
          headers,
          createConnection: () => tlsSocket
        }, res => {
          const chunks = [];
          let total = 0;
          res.on('data', c => {
            const buf = Buffer.from(c);
            total += buf.length;
            if (total > maxBytes) {
              fail(new BridgeError('更新文件超出安全体积上限', 'UPDATE_TOO_LARGE'));
              return;
            }
            chunks.push(buf);
          });
          res.on('aborted', () => {
            fail(new Error('Proxy response aborted mid-stream'));
          });
          res.on('close', () => {
            if (!settled && !res.complete) {
              fail(new Error('Proxy response closed before completion'));
            }
          });
          res.on('end', () => {
            if (!res.complete) {
              fail(new Error('Proxy response truncated before completion'));
              return;
            }
            const bodyBuf = Buffer.concat(chunks);
            const rawContentLength = res.headers?.['content-length'];
            if (method !== 'HEAD' && rawContentLength !== undefined) {
              const declaredLength = Number(Array.isArray(rawContentLength) ? rawContentLength[0] : rawContentLength);
              if (Number.isFinite(declaredLength) && declaredLength >= 0 && bodyBuf.length !== declaredLength) {
                fail(new Error(`Proxy response truncated (${bodyBuf.length}/${declaredLength} bytes)`));
                return;
              }
            }
            clearTimers();
            if (settled) return;
            settled = true;
            const status = res.statusCode || 500;
            cleanupSockets();
            resolvePromise({
              ok: status >= 200 && status < 300,
              status,
              redirected: false,
              url: targetUrlStr,
              headers: res.headers,
              bytes: bodyBuf,
              text: async () => bodyBuf.toString('utf8'),
              arrayBuffer: async () => bodyBuf.buffer.slice(bodyBuf.byteOffset, bodyBuf.byteOffset + bodyBuf.byteLength)
            });
          });
          res.on('error', err => {
            fail(err);
          });
        });
        req.once('error', err => {
          fail(err);
        });
        req.end();
      });
    });

    connectReq.end();
  });
}

export function createGitHubUpdateFetcher({
  env = process.env,
  platform = process.platform,
  fallbackFetch = fetch,
  spawnSyncFn = spawnSync,
  ca
} = {}) {
  return async function githubFetch(urlStr, { method = 'GET', headers = {}, timeoutMs = 12000, redirect = 'manual', maxBytes = MAX_RELEASE_BUNDLE_BYTES } = {}) {
    if (!isAllowedGitHubUrl(urlStr)) {
      throw new BridgeError('拒绝访问非 GitHub 官方 HTTPS 更新地址', 'INVALID_UPDATE_URL');
    }
    const parsedTarget = new URL(urlStr);
    const proxyUrl = shouldBypassProxy(parsedTarget.hostname, env)
      ? ''
      : detectSystemHttpProxyUrl({ env, platform, spawnSyncFn });
    let remainingTimeoutMs = timeoutMs;
    if (proxyUrl) {
      const startedAt = Date.now();
      try {
        return await requestHttpsThroughHttpProxy(urlStr, proxyUrl, {
          method,
          headers,
          timeoutMs,
          maxBytes,
          ...(ca ? { ca } : {})
        });
      } catch (err) {
        if (err?.code === 'UPDATE_TOO_LARGE') throw err;
        const elapsedMs = Math.max(0, Date.now() - startedAt);
        remainingTimeoutMs = timeoutMs - elapsedMs;
        if (remainingTimeoutMs < 500) {
          throw err;
        }
        // Fall through to direct HTTPS fetch if local proxy is unreachable
      }
    }
    return fallbackFetch(urlStr, {
      method,
      headers,
      redirect,
      signal: AbortSignal.timeout(remainingTimeoutMs)
    });
  };
}

function getHeader(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') return headers.get(name) || '';
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) {
      return Array.isArray(v) ? (v[0] || '') : String(v || '');
    }
  }
  return '';
}

async function fetchFollowingGitHubRedirects(doFetch, initialUrl, { method = 'GET', headers = {}, timeoutMs = 20000, maxBytes = MAX_RELEASE_BUNDLE_BYTES } = {}) {
  let currentUrl = initialUrl;
  for (let hop = 0; hop <= 4; hop++) {
    if (!isAllowedGitHubUrl(currentUrl)) {
      throw new BridgeError('更新下载重定向地址不受信任', 'INVALID_UPDATE_URL');
    }
    const res = await doFetch(currentUrl, { method, headers, timeoutMs, redirect: 'manual', maxBytes });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const loc = getHeader(res.headers, 'location');
      if (!loc) throw new BridgeError('更新重定向缺少目标地址', 'UPDATE_DOWNLOAD_FAILED');
      currentUrl = new URL(loc, currentUrl).toString();
      continue;
    }
    const isOk = res.ok !== undefined ? Boolean(res.ok) : (res.status >= 200 && res.status < 300);
    if (!isOk) {
      throw new BridgeError(`下载更新文件失败 (HTTP ${res.status})`, 'UPDATE_DOWNLOAD_FAILED');
    }
    if (method === 'HEAD') {
      return { status: res.status, bytes: Buffer.alloc(0) };
    }
    let buf;
    if (res.bytes !== undefined) {
      buf = Buffer.isBuffer(res.bytes) ? res.bytes : Buffer.from(res.bytes);
    } else if (res.body && typeof res.body[Symbol.asyncIterator] === 'function') {
      const chunks = [];
      let total = 0;
      for await (const chunk of res.body) {
        const part = Buffer.from(chunk);
        total += part.length;
        if (total > maxBytes) {
          throw new BridgeError('更新文件超出安全体积上限', 'UPDATE_TOO_LARGE');
        }
        chunks.push(part);
      }
      buf = Buffer.concat(chunks);
    } else if (typeof res.arrayBuffer === 'function') {
      buf = Buffer.from(await res.arrayBuffer());
    } else {
      buf = Buffer.from(await res.text(), 'utf8');
    }
    if (buf.length > maxBytes) {
      throw new BridgeError('更新文件超出安全体积上限', 'UPDATE_TOO_LARGE');
    }
    return { status: res.status, bytes: buf };
  }
  throw new BridgeError('更新下载重定向次数过多', 'UPDATE_DOWNLOAD_FAILED');
}

async function fetchApiResponseFollowingGitHubRedirects(
  doFetch,
  initialUrl,
  { method = 'GET', headers = {}, timeoutMs = 11000 } = {}
) {
  let currentUrl = initialUrl;
  let currentMethod = method;
  for (let hop = 0; hop <= 4; hop++) {
    if (!isAllowedGitHubUrl(currentUrl)) {
      throw new BridgeError('拒绝访问非 GitHub 官方 HTTPS 更新地址', 'INVALID_UPDATE_URL');
    }
    const res = await doFetch(currentUrl, {
      method: currentMethod,
      headers,
      timeoutMs,
      redirect: 'manual'
    });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const loc = getHeader(res.headers, 'location');
      if (!loc) {
        throw new BridgeError('GitHub 更新接口重定向缺少目标地址', 'UPDATE_CHECK_FAILED');
      }
      const nextUrl = new URL(loc, currentUrl).toString();
      if (!isAllowedGitHubUrl(nextUrl)) {
        throw new BridgeError('拒绝重定向至非 GitHub 官方 HTTPS 地址', 'INVALID_UPDATE_URL');
      }
      if (res.status === 303 && currentMethod !== 'HEAD') {
        currentMethod = 'GET';
      }
      currentUrl = nextUrl;
      continue;
    }
    return res;
  }
  throw new BridgeError('检查更新重定向次数过多', 'UPDATE_CHECK_FAILED');
}

export async function checkForPluginUpdates({
  currentVersion,
  channel: rawChannel = 'stable',
  repoUrl = GITHUB_REPO_URL,
  fetcher,
  env = process.env
} = {}) {
  const channel = normalizeUpdateChannel(rawChannel);
  const repo = parseGitHubRepoUrl(repoUrl);
  if (!repo) {
    throw new BridgeError('仓库地址配置无效', 'INVALID_REPO_URL');
  }
  const doFetch = fetcher || createGitHubUpdateFetcher({ env });
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': `${PLUGIN_ID}/${currentVersion || '0.5.0-beta.1'}`
  };
  const apiUrl = `https://api.github.com/repos/${repo.owner}/${repo.repo}/releases${channel === 'beta' ? '?per_page=10' : '/latest'}`;

  const res = await fetchApiResponseFollowingGitHubRedirects(doFetch, apiUrl, {
    method: 'GET',
    headers,
    timeoutMs: 11000
  });

  if (res.status === 404) {
    return {
      status: 'up_to_date',
      no_releases_published: true,
      channel,
      prerelease: false,
      current_version: currentVersion,
      latest_version: currentVersion,
      release_url: `${repoUrl}/releases`,
      notes: '',
      can_install: false,
      same_major: true,
      asset: null,
      message: '当前已是最新版本'
    };
  }

  if (res.status === 403 || res.status === 429) {
    // Fallback via GitHub web redirect on stable channel
    if (channel === 'stable') {
      try {
        const webLatest = `https://github.com/${repo.owner}/${repo.repo}/releases/latest`;
        const headRes = await doFetch(webLatest, { method: 'HEAD', headers: { 'User-Agent': headers['User-Agent'] }, timeoutMs: 8000, redirect: 'manual' });
        if (headRes.status === 404) {
          return {
            status: 'up_to_date',
            no_releases_published: true,
            channel,
            prerelease: false,
            current_version: currentVersion,
            latest_version: currentVersion,
            release_url: `${repoUrl}/releases`,
            notes: '',
            can_install: false,
            same_major: true,
            asset: null,
            message: '当前已是最新版本'
          };
        }
        const loc = [301, 302, 303, 307, 308].includes(headRes.status) ? getHeader(headRes.headers, 'location') : '';
        if (loc) {
          const target = new URL(loc, webLatest);
          const cleanPath = target.pathname.replace(/\/+$/, '');
          if (cleanPath.toLowerCase() === `/${repo.owner}/${repo.repo}/releases`.toLowerCase()) {
            return {
              status: 'up_to_date',
              no_releases_published: true,
              channel,
              prerelease: false,
              current_version: currentVersion,
              latest_version: currentVersion,
              release_url: `${repoUrl}/releases`,
              notes: '',
              can_install: false,
              same_major: true,
              asset: null,
              message: '当前已是最新版本'
            };
          }
          const tagMatch = /^\/[^/]+\/[^/]+\/releases\/tag\/([^/]+)$/.exec(cleanPath);
          if (tagMatch) {
            const tag = decodeURIComponent(tagMatch[1]);
            const cmp = compareSemver(tag, currentVersion);
            const parsedTag = parseSemver(tag);
            if (cmp !== null && parsedTag && !parsedTag.prerelease) {
              const ver = parsedTag.clean;
              const pkgName = releaseBundleName(ver);
              const dlBase = `https://github.com/${repo.owner}/${repo.repo}/releases/download/${encodeURIComponent(tag)}/`;
              if (cmp <= 0) {
                return {
                  status: 'up_to_date',
                  no_releases_published: false,
                  channel,
                  prerelease: false,
                  current_version: currentVersion,
                  latest_version: ver,
                  release_url: `https://github.com/${repo.owner}/${repo.repo}/releases/tag/${encodeURIComponent(tag)}`,
                  notes: '',
                  can_install: false,
                  same_major: true,
                  asset: null,
                  message: '当前已是最新版本'
                };
              }
              const checksumUrl = `${dlBase}${encodeURIComponent(`${pkgName}.sha256`)}`;
              let hasChecksumAsset = false;
              try {
                let probeUrl = checksumUrl;
                for (let hop = 0; hop <= 3; hop++) {
                  const shaHead = await doFetch(probeUrl, {
                    method: 'HEAD',
                    headers: { 'User-Agent': headers['User-Agent'] },
                    timeoutMs: 8000,
                    redirect: 'manual'
                  });
                  if (shaHead.status === 200) {
                    hasChecksumAsset = true;
                    break;
                  }
                  if (![301, 302, 303, 307, 308].includes(shaHead.status)) {
                    break;
                  }
                  const shaLoc = getHeader(shaHead.headers, 'location');
                  if (!shaLoc) break;
                  const nextAssetUrl = new URL(shaLoc, probeUrl).toString();
                  if (!isAllowedGitHubUrl(nextAssetUrl)) break;
                  const nextHost = new URL(nextAssetUrl).hostname.toLowerCase();
                  if (nextHost.endsWith('.githubusercontent.com')) {
                    hasChecksumAsset = true;
                    break;
                  }
                  probeUrl = nextAssetUrl;
                }
              } catch {}
              return {
                status: 'available',
                no_releases_published: false,
                channel,
                prerelease: false,
                current_version: currentVersion,
                latest_version: ver,
                release_url: `https://github.com/${repo.owner}/${repo.repo}/releases/tag/${encodeURIComponent(tag)}`,
                notes: '',
                can_install: hasChecksumAsset,
                same_major: isSameMajorVersion(currentVersion, ver),
                asset: hasChecksumAsset
                  ? {
                      name: pkgName,
                      url: `${dlBase}${encodeURIComponent(pkgName)}`,
                      sha256: null,
                      checksumUrl
                    }
                  : null,
                message: `发现新版本 v${ver}`
              };
            }
          }
        }
      } catch {}
    }
    return {
      status: 'rate_limited',
      no_releases_published: false,
      channel,
      prerelease: false,
      current_version: currentVersion,
      latest_version: currentVersion,
      release_url: `${repoUrl}/releases`,
      notes: '',
      can_install: false,
      same_major: true,
      asset: null,
      message: 'GitHub API 请求频率受限，请稍后再试'
    };
  }

  const isOk = res.ok !== undefined ? Boolean(res.ok) : (res.status >= 200 && res.status < 300);
  if (!isOk) {
    throw new BridgeError(`检查更新失败 (HTTP ${res.status})`, 'UPDATE_CHECK_FAILED');
  }

  const text = typeof res.text === 'function'
    ? await res.text()
    : Buffer.from(res.bytes || []).toString('utf8');
  if (Buffer.byteLength(text, 'utf8') > 1024 * 1024) {
    throw new BridgeError('更新响应超出限制', 'UPDATE_CHECK_FAILED');
  }
  const payload = JSON.parse(text);

  let release = payload;
  if (channel === 'beta') {
    if (!Array.isArray(payload)) {
      throw new BridgeError('GitHub Releases 列表格式无效', 'UPDATE_CHECK_FAILED');
    }
    release = null;
    for (const item of payload) {
      if (!item || item.draft || !parseSemver(item.tag_name)) continue;
      if (!release || compareSemver(item.tag_name, release.tag_name) > 0) {
        release = item;
      }
    }
    if (!release) {
      return {
        status: 'up_to_date',
        no_releases_published: true,
        channel,
        prerelease: false,
        current_version: currentVersion,
        latest_version: currentVersion,
        release_url: `${repoUrl}/releases`,
        notes: '',
        can_install: false,
        same_major: true,
        asset: null,
        message: '当前已是最新版本'
      };
    }
  }

  const parsedRel = parseSemver(release?.tag_name);
  if (!parsedRel || release?.draft || (channel === 'stable' && (release?.prerelease || parsedRel.prerelease))) {
    return {
      status: 'up_to_date',
      no_releases_published: false,
      channel,
      prerelease: false,
      current_version: currentVersion,
      latest_version: currentVersion,
      release_url: `${repoUrl}/releases`,
      notes: '',
      can_install: false,
      same_major: true,
      asset: null,
      message: '当前已是最新版本'
    };
  }

  const cmp = compareSemver(parsedRel.clean, currentVersion);
  const latestVer = parsedRel.clean;
  const releaseUrl = `https://github.com/${repo.owner}/${repo.repo}/releases/tag/${encodeURIComponent(release.tag_name)}`;
  const notes = typeof release.body === 'string' ? release.body.slice(0, 8000) : '';

  if (cmp === null || cmp <= 0) {
    return {
      status: 'up_to_date',
      no_releases_published: false,
      channel,
      prerelease: Boolean(release.prerelease || parsedRel.prerelease),
      current_version: currentVersion,
      latest_version: cmp < 0 ? currentVersion : latestVer,
      release_url: releaseUrl,
      notes: '',
      can_install: false,
      same_major: true,
      asset: null,
      message: '当前已是最新版本'
    };
  }

  const pkgName = releaseBundleName(latestVer);
  const assets = Array.isArray(release.assets) ? release.assets : [];
  const bundleAsset = assets.find(a => a?.name === pkgName && (!a.state || a.state === 'uploaded'));
  const checksumAsset = assets.find(a => a?.name === `${pkgName}.sha256` && (!a.state || a.state === 'uploaded'));
  const digestMatch = typeof bundleAsset?.digest === 'string'
    ? /^sha256:([a-f0-9]{64})$/i.exec(bundleAsset.digest.trim())
    : null;
  const inlineSha256 = digestMatch ? digestMatch[1].toLowerCase() : null;
  const dlBase = `https://github.com/${repo.owner}/${repo.repo}/releases/download/${encodeURIComponent(release.tag_name)}/`;
  const canInstall = Boolean(bundleAsset && (inlineSha256 || checksumAsset));

  return {
    status: 'available',
    no_releases_published: false,
    channel,
    prerelease: Boolean(release.prerelease || parsedRel.prerelease),
    current_version: currentVersion,
    latest_version: latestVer,
    release_url: releaseUrl,
    notes,
    can_install: canInstall,
    same_major: isSameMajorVersion(currentVersion, latestVer),
    asset: bundleAsset
      ? {
          name: pkgName,
          url: `${dlBase}${encodeURIComponent(pkgName)}`,
          sha256: inlineSha256,
          checksumUrl: checksumAsset ? `${dlBase}${encodeURIComponent(checksumAsset.name)}` : null
        }
      : null,
    message: `发现新版本 v${latestVer}`
  };
}

export function createPluginUpdateManager(rawOptions = {}) {
  const {
    dataDir,
    home = homedir(),
    codexHome,
    claudeConfigPath,
    dbPath,
    repoUrl = GITHUB_REPO_URL,
    getCurrentVersion,
    getSettings,
    isIdleFn = () => true,
    fetcher,
    installFn = installBridgePlugin,
    onScheduleHotReload,
    env = process.env,
    now = () => Date.now(),
    ttlMs = DEFAULT_UPDATE_CHECK_TTL_MS,
    failureBackoffBaseMs = 15 * 60 * 1000
  } = rawOptions;
  const checkCachePath = join(dataDir, 'update-check.json');
  const installStatePath = join(dataDir, 'update-state.json');
  const checkInFlightByChannel = new Map();
  let installingNow = false;
  let queuedIdleVersion = null;
  let idleWatchTimer = null;

  function stopIdleWatcher() {
    if (idleWatchTimer) {
      clearInterval(idleWatchTimer);
      idleWatchTimer = null;
    }
  }

  function readPreviousInstallReceipt() {
    try {
      const targetPaths = resolvePaths({
        ...(rawOptions.home !== undefined ? { home } : {}),
        ...(codexHome ? { codexHome } : {}),
        ...(rawOptions.env !== undefined ? { env } : {})
      });
      if (!existsSync(targetPaths.receiptPath)) return null;
      return JSON.parse(readFileSync(targetPaths.receiptPath, 'utf8'));
    } catch {
      return null;
    }
  }

  function readCheckCache(expectedChannel) {
    try {
      if (!existsSync(checkCachePath)) return null;
      const parsed = JSON.parse(readFileSync(checkCachePath, 'utf8'));
      if (normalizeUpdateChannel(parsed?.channel) !== expectedChannel) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  function writeCheckCache(record) {
    try {
      atomicWriteJson(checkCachePath, record, { mode: 0o600 });
    } catch {}
  }

  function readInstallState(currentVer) {
    try {
      if (!existsSync(installStatePath)) return { state: 'idle' };
      const parsed = JSON.parse(readFileSync(installStatePath, 'utf8'));
      if (parsed?.state === 'installed' && parsed.version && compareSemver(currentVer, parsed.version) >= 0) {
        return { state: 'idle', recently_installed_version: parsed.version };
      }
      return parsed || { state: 'idle' };
    } catch {
      return { state: 'idle' };
    }
  }

  function writeInstallState(stateObj) {
    try {
      atomicWriteJson(installStatePath, { ...stateObj, updated_at_ms: now() }, { mode: 0o600 });
    } catch {}
  }

  function getCachedStatus(channelOverride) {
    const settings = getSettings();
    const channel = normalizeUpdateChannel(channelOverride ?? settings.update_channel);
    const currentVersion = getCurrentVersion();
    const cached = readCheckCache(channel);
    const installState = readInstallState(currentVersion);
    const pendingReloadVersion = (
      installState.state === 'installed'
      && installState.version
      && compareSemver(currentVersion, installState.version) < 0
    )
      ? installState.version
      : null;

    let latest = cached?.result || null;
    if (latest?.status === 'available' && latest.latest_version) {
      const effectiveFloor = pendingReloadVersion || currentVersion;
      if (compareSemver(effectiveFloor, latest.latest_version) >= 0) {
        latest = {
          ...latest,
          status: 'up_to_date',
          can_install: false,
          message: pendingReloadVersion
            ? `已安装 v${pendingReloadVersion}，待空闲后自动热重载`
            : '当前已是最新版本'
        };
      }
    }

    return {
      status: latest?.status || (pendingReloadVersion ? 'up_to_date' : 'idle'),
      channel,
      current_version: currentVersion,
      latest_version: latest?.latest_version || pendingReloadVersion || currentVersion,
      pending_reload_version: pendingReloadVersion,
      prerelease: Boolean(latest?.prerelease),
      no_releases_published: Boolean(latest?.no_releases_published),
      release_url: latest?.release_url || `${repoUrl}/releases`,
      notes: latest?.notes || '',
      can_install: Boolean(latest?.can_install && latest?.status === 'available' && !pendingReloadVersion),
      same_major: latest?.same_major ?? true,
      message: pendingReloadVersion
        ? `已安装 v${pendingReloadVersion}，待空闲后自动热重载`
        : (latest?.message || ''),
      checked_at_ms: cached?.checked_at_ms || 0,
      install_state: installingNow ? (installState.state || 'installing') : installState.state,
      install_error: installState.error || null,
      installed_version: installState.version || null,
      queued_for_idle_version: queuedIdleVersion
    };
  }

  async function checkNow({ channel: overrideChannel, force = true } = {}) {
    const settings = getSettings();
    const channel = normalizeUpdateChannel(overrideChannel ?? settings.update_channel);
    const currentVersion = getCurrentVersion();

    if (!force) {
      const cached = readCheckCache(channel);
      if (cached && cached.checked_at_ms && (now() - cached.checked_at_ms) < ttlMs) {
        return getCachedStatus(channel);
      }
    }

    const existingFlight = checkInFlightByChannel.get(channel);
    if (existingFlight) return existingFlight;

    const flightPromise = (async () => {
      try {
        const result = await checkForPluginUpdates({
          currentVersion,
          channel,
          repoUrl,
          fetcher,
          env
        });
        if (result.status === 'available' || result.status === 'up_to_date') {
          writeCheckCache({
            channel,
            checked_at_ms: now(),
            result
          });
        }
        if (result.status === 'rate_limited') {
          return {
            ...getCachedStatus(channel),
            status: 'rate_limited',
            message: result.message
          };
        }
        return getCachedStatus(channel);
      } finally {
        if (checkInFlightByChannel.get(channel) === flightPromise) {
          checkInFlightByChannel.delete(channel);
        }
      }
    })();

    checkInFlightByChannel.set(channel, flightPromise);
    return flightPromise;
  }

  async function installUpdate({ expectedVersion, requireSameMajor = false, requireIdle = false } = {}) {
    if (installingNow) {
      throw new BridgeError('更新正在安装中，请稍候', 'UPDATE_IN_PROGRESS');
    }
    if (requireIdle && !isIdleFn()) {
      throw new BridgeError('当前仍有排队或执行中的桥接任务，请待空闲后再更新', 'UPDATE_BUSY');
    }

    installingNow = true;
    const settings = getSettings();
    const channel = normalizeUpdateChannel(settings.update_channel);
    const currentVersion = getCurrentVersion();
    const doFetch = fetcher || createGitHubUpdateFetcher({ env });
    let stagingDir = '';

    try {
      writeInstallState({ state: 'checking', version: expectedVersion || '' });
      const release = await checkForPluginUpdates({
        currentVersion,
        channel,
        repoUrl,
        fetcher: doFetch,
        env
      });

      if (release.status !== 'available') {
        throw new BridgeError('当前已是最新版本，无需更新', 'ALREADY_UP_TO_DATE');
      }
      if (expectedVersion && release.latest_version !== String(expectedVersion).replace(/^v/i, '')) {
        throw new BridgeError(`最新版本已变更为 v${release.latest_version}，请重新确认更新`, 'VERSION_CHANGED');
      }
      if (requireSameMajor && !release.same_major) {
        throw new BridgeError('跨主版本更新需手动确认安装', 'MAJOR_VERSION_SKIPPED');
      }
      if (!release.can_install || !release.asset?.url) {
        throw new BridgeError('该版本未附带可校验的自动更新包，请前往 GitHub Release 下载', 'NO_INSTALLABLE_ASSET');
      }
      if (requireIdle && !isIdleFn()) {
        throw new BridgeError('会话已进入忙碌状态，推迟自动安装', 'UPDATE_BUSY');
      }

      const targetVer = release.latest_version;
      writeInstallState({ state: 'downloading', version: targetVer });

      let expectedSha256 = release.asset.sha256;
      if (!expectedSha256 && release.asset.checksumUrl) {
        const sumRes = await fetchFollowingGitHubRedirects(doFetch, release.asset.checksumUrl, {
          headers: { 'User-Agent': `${PLUGIN_ID}/${currentVersion}` },
          timeoutMs: 15000,
          maxBytes: 4096
        });
        const sumText = sumRes.bytes.toString('utf8').trim();
        const match = /^([a-f0-9]{64})\s+\*?([^\r\n]+)$/i.exec(sumText);
        if (!match || match[2].trim() !== release.asset.name) {
          throw new BridgeError('Release SHA-256 校验清单格式不匹配', 'CHECKSUM_MISMATCH');
        }
        expectedSha256 = match[1].toLowerCase();
      }
      if (!/^[a-f0-9]{64}$/.test(expectedSha256 || '')) {
        throw new BridgeError('缺少有效的 SHA-256 校验摘要', 'CHECKSUM_MISMATCH');
      }

      const bundleRes = await fetchFollowingGitHubRedirects(doFetch, release.asset.url, {
        headers: { 'User-Agent': `${PLUGIN_ID}/${currentVersion}` },
        timeoutMs: 60000,
        maxBytes: MAX_RELEASE_BUNDLE_BYTES
      });

      writeInstallState({ state: 'verifying', version: targetVer });
      const actualSha256 = sha256Hex(bundleRes.bytes);
      if (actualSha256 !== expectedSha256) {
        throw new BridgeError('更新包 SHA-256 校验不通过，已拒绝安装', 'CHECKSUM_MISMATCH');
      }

      const decodedBundle = decodeReleaseBundle(bundleRes.bytes, targetVer);
      stagingDir = join(dataDir, `update-staging-${randomUUID()}`);
      unpackBundleToDirectory(decodedBundle, stagingDir);

      writeInstallState({ state: 'installing', version: targetVer });
      const prevReceipt = readPreviousInstallReceipt();
      const preservedSkipCodex = Boolean(prevReceipt?.options?.skipCodex);
      const preservedSkipClaude = Boolean(prevReceipt?.options?.skipClaude);
      const receiptDbPath = typeof prevReceipt?.options?.dbPath === 'string' && prevReceipt.options.dbPath.trim()
        ? prevReceipt.options.dbPath.trim()
        : '';
      const receiptCodexHome = typeof prevReceipt?.options?.codexHome === 'string' && prevReceipt.options.codexHome.trim()
        ? prevReceipt.options.codexHome.trim()
        : '';
      const receiptClaudeConfigPath = typeof prevReceipt?.options?.claudeConfigPath === 'string' && prevReceipt.options.claudeConfigPath.trim()
        ? prevReceipt.options.claudeConfigPath.trim()
        : '';
      const resolvedUpdatePaths = resolvePaths({
        ...(rawOptions.home !== undefined ? { home } : {}),
        ...(receiptClaudeConfigPath
          ? { claudeConfigPath: receiptClaudeConfigPath }
          : (typeof claudeConfigPath === 'string' && claudeConfigPath.trim() ? { claudeConfigPath: claudeConfigPath.trim() } : {})),
        ...(rawOptions.env !== undefined ? { env } : {})
      });
      const defaultResolvedDbPath = resolvedUpdatePaths.dbPath;
      const explicitCustomDbPath = (
        typeof dbPath === 'string'
        && dbPath.trim()
        && resolve(dbPath.trim()).toLowerCase() !== resolve(defaultResolvedDbPath).toLowerCase()
      )
        ? resolve(dbPath.trim())
        : '';
      const explicitCustomClaudeConfigPath = (
        typeof claudeConfigPath === 'string'
        && claudeConfigPath.trim()
        && resolve(claudeConfigPath.trim()).toLowerCase() !== resolve(join(resolvedUpdatePaths.home, '.claude.json')).toLowerCase()
      )
        ? resolve(claudeConfigPath.trim())
        : '';
      const effectiveCustomDbPath = receiptDbPath || explicitCustomDbPath;
      const effectiveCodexHome = codexHome || receiptCodexHome || undefined;
      const effectiveCustomClaudeConfig = receiptClaudeConfigPath || explicitCustomClaudeConfigPath;
      const targetClaudeConfigPath = effectiveCustomClaudeConfig || resolvedUpdatePaths.claudeConfigPath;
      const claudeInspect = inspectClaudeMcpConfig(targetClaudeConfigPath, { serverName: 'codex_bridge' });
      const isPreClaudeReceipt = Boolean(prevReceipt && !Object.hasOwn(prevReceipt?.options || {}, 'skipClaude'));
      const shouldUpdateClaudeMcp = !preservedSkipClaude
        && claudeInspect.exists
        && claudeInspect.validJson
        && (claudeInspect.hasServer || isPreClaudeReceipt);

      await installFn({
        sourceDir: stagingDir,
        ...(rawOptions.home !== undefined ? { home } : {}),
        ...(effectiveCodexHome ? { codexHome: effectiveCodexHome } : {}),
        ...(effectiveCustomClaudeConfig ? { claudeConfigPath: effectiveCustomClaudeConfig } : {}),
        ...(effectiveCustomDbPath ? { dbPath: effectiveCustomDbPath } : {}),
        skipCodex: preservedSkipCodex,
        ...(shouldUpdateClaudeMcp ? { claude: true, skipClaude: false } : { claude: false, skipClaude: preservedSkipClaude }),
        autoAllowMcp: Boolean(settings.auto_allow_mcp),
        ...(rawOptions.env !== undefined ? { env } : {})
      });

      writeCheckCache({
        channel,
        checked_at_ms: now(),
        result: {
          ...release,
          status: 'up_to_date',
          current_version: targetVer,
          can_install: false,
          message: `已更新至 v${targetVer}`
        }
      });
      writeInstallState({ state: 'installed', version: targetVer, error: null });
      if (queuedIdleVersion) {
        queuedIdleVersion = null;
        stopIdleWatcher();
      }
      onScheduleHotReload?.(targetVer);

      return {
        installed: true,
        previous_version: currentVersion,
        version: targetVer,
        hot_reload_scheduled: Boolean(onScheduleHotReload)
      };
    } catch (err) {
      writeInstallState({
        state: 'failed',
        version: expectedVersion || null,
        error: String(err?.message || err).slice(0, 240)
      });
      throw err;
    } finally {
      installingNow = false;
      if (stagingDir && existsSync(stagingDir)) {
        try {
          rmSync(stagingDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
        } catch {}
      }
    }
  }

  function startAutoUpdateLoop({ tickMs = 60_000, backoffBaseMs = failureBackoffBaseMs } = {}) {
    let stopped = false;
    let consecutiveCheckFailures = 0;
    let nextCheckAllowedAtMs = 0;
    let consecutiveInstallFailures = 0;
    let nextInstallAllowedAtMs = 0;

    const runTick = async ({ fromTimer = false } = {}) => {
      if ((fromTimer && stopped) || installingNow) return;
      try {
        const settings = getSettings();
        if (!settings.auto_check_updates) return;
        const curMs = now();
        if (curMs < nextCheckAllowedAtMs) return;

        let status;
        try {
          status = await checkNow({ force: false });
        } catch {
          consecutiveCheckFailures++;
          const waitMs = Math.min(2 * 60 * 60 * 1000, backoffBaseMs * (2 ** (consecutiveCheckFailures - 1)));
          nextCheckAllowedAtMs = now() + waitMs;
          return;
        }
        if (status.status === 'rate_limited') {
          consecutiveCheckFailures++;
          const waitMs = Math.min(2 * 60 * 60 * 1000, backoffBaseMs * (2 ** (consecutiveCheckFailures - 1)));
          nextCheckAllowedAtMs = now() + waitMs;
          return;
        }
        consecutiveCheckFailures = 0;
        nextCheckAllowedAtMs = 0;

        if (
          settings.auto_install_updates
          && status.status === 'available'
          && status.can_install
          && status.same_major
          && now() >= nextInstallAllowedAtMs
          && isIdleFn()
        ) {
          try {
            await installUpdate({
              expectedVersion: status.latest_version,
              requireSameMajor: true,
              requireIdle: true
            });
            consecutiveInstallFailures = 0;
            nextInstallAllowedAtMs = 0;
          } catch (err) {
            if (err?.code === 'UPDATE_BUSY') {
              nextInstallAllowedAtMs = now() + Math.min(2 * 60 * 1000, backoffBaseMs);
            } else {
              consecutiveInstallFailures++;
              const waitMs = Math.min(6 * 60 * 60 * 1000, backoffBaseMs * (2 ** (consecutiveInstallFailures - 1)));
              nextInstallAllowedAtMs = now() + waitMs;
            }
          }
        }
      } catch {
        // Silent background check failure; user-initiated check surfaces full error
      }
    };

    const initialTimer = setTimeout(() => { void runTick({ fromTimer: true }); }, 8000);
    initialTimer.unref?.();
    const interval = setInterval(() => { void runTick({ fromTimer: true }); }, tickMs);
    interval.unref?.();

    return {
      stop() {
        stopped = true;
        stopIdleWatcher();
        clearTimeout(initialTimer);
        clearInterval(interval);
      },
      runTickNow: () => runTick({ fromTimer: false })
    };
  }

  async function queueInstallWhenIdle({ expectedVersion } = {}) {
    const status = getCachedStatus();
    const targetVer = String(expectedVersion || status.latest_version || '').replace(/^v/i, '').trim();
    if (!targetVer || status.status !== 'available' || !status.can_install) {
      throw new BridgeError('当前没有可预约安装的更新版本', 'ALREADY_UP_TO_DATE');
    }
    if (isIdleFn()) {
      return installUpdate({ expectedVersion: targetVer, requireIdle: true });
    }
    queuedIdleVersion = targetVer;
    if (!idleWatchTimer) {
      idleWatchTimer = setInterval(async () => {
        if (!queuedIdleVersion || installingNow || !isIdleFn()) return;
        const verToInstall = queuedIdleVersion;
        try {
          await installUpdate({ expectedVersion: verToInstall, requireIdle: true });
        } catch (err) {
          if (err?.code !== 'UPDATE_BUSY' && err?.code !== 'UPDATE_IN_PROGRESS') {
            queuedIdleVersion = null;
            stopIdleWatcher();
          }
        }
      }, 3000);
      idleWatchTimer.unref?.();
    }
    return {
      installed: false,
      queued: true,
      queued_for_idle_version: queuedIdleVersion
    };
  }

  function cancelQueuedInstall() {
    queuedIdleVersion = null;
    stopIdleWatcher();
    return { queued: false, queued_for_idle_version: null };
  }

  return {
    getCachedStatus,
    checkNow,
    installUpdate,
    queueInstallWhenIdle,
    cancelQueuedInstall,
    startAutoUpdateLoop
  };
}
