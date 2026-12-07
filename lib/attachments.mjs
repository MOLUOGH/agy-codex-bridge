import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { createRequire } from 'node:module';

const { DatabaseSync } = process.getBuiltinModule?.('node:sqlite')
  || createRequire(import.meta.url)('node:sqlite');

export const INLINE_PROMPT_LIMIT = 32_000;
export const INLINE_RESULT_LIMIT = 64_000;
export const PREVIEW_HEAD_CHARS = 4096;
export const PREVIEW_TAIL_CHARS = 2048;
export const DEFAULT_READ_ATTACHMENT_LINES = 200;
export const MAX_READ_ATTACHMENT_LINES = 2000;
export const DEFAULT_READ_ATTACHMENT_CHARS = 64_000;
export const MIN_READ_ATTACHMENT_CHARS = 256;
export const MAX_READ_ATTACHMENT_CHARS = 256_000;
export const ORPHAN_ATTACHMENT_GRACE_MS = 120_000;
export const STALE_ATTACHMENT_TMP_GRACE_MS = 900_000;
export const DEFAULT_API_ATTACHMENT_MAX_BYTES = 512 * 1024;
export const MAX_API_ATTACHMENT_MAX_BYTES = 8 * 1024 * 1024;
export const MAX_EXPLICIT_ATTACHMENTS = 10;

const ATTACHMENT_ID_RE = /^att_[0-9a-f]{16,48}$/i;

export function isValidAttachmentId(value) {
  return typeof value === 'string' && ATTACHMENT_ID_RE.test(value.trim());
}

export function getAttachmentsRootDir(dbPath) {
  return join(dirname(resolve(dbPath)), 'attachments');
}

export function sanitizeAttachmentExt(rawExt, fallback = 'txt') {
  if (typeof rawExt !== 'string' || !rawExt.trim()) return fallback;
  const cleaned = rawExt.trim().replace(/^\.+/, '').toLowerCase();
  return /^[a-z0-9]{1,10}$/.test(cleaned) ? cleaned : fallback;
}

export function inferTextExt(content, preferredExt) {
  if (typeof preferredExt === 'string' && preferredExt.trim()) {
    return sanitizeAttachmentExt(preferredExt, 'txt');
  }
  const sample = typeof content === 'string' ? content.trimStart().slice(0, 256) : '';
  if (sample.startsWith('{') || sample.startsWith('[')) {
    return 'json';
  }
  if (/^(?:#{1,6}\s|```|>\s|-\s|\*\s)/m.test(sample)) {
    return 'md';
  }
  return 'txt';
}

export function sliceHeadWithoutSplittingSurrogate(str, maxChars) {
  if (typeof str !== 'string' || maxChars <= 0) return '';
  if (str.length <= maxChars) return str;
  let end = maxChars;
  const prev = str.charCodeAt(end - 1);
  if (prev >= 0xd800 && prev <= 0xdbff) {
    end--;
  }
  return str.slice(0, end);
}

export function sliceTailWithoutSplittingSurrogate(str, maxChars) {
  if (typeof str !== 'string' || maxChars <= 0) return '';
  if (str.length <= maxChars) return str;
  let start = str.length - maxChars;
  const ch = str.charCodeAt(start);
  if (ch >= 0xdc00 && ch <= 0xdfff) {
    start++;
  }
  return str.slice(start);
}

export function countUtf8Lines(text) {
  if (typeof text !== 'string' || text.length === 0) return 0;
  let count = 1;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 10) {
      count++;
    } else if (ch === 13) {
      count++;
      if (i + 1 < text.length && text.charCodeAt(i + 1) === 10) {
        i++;
      }
    }
  }
  return count;
}

function formatMonthBucket(epochSec) {
  const ms = Number.isFinite(epochSec) && epochSec > 0 ? epochSec * 1000 : Date.now();
  const d = new Date(ms);
  const yyyy = String(d.getUTCFullYear()).padStart(4, '0');
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  return `${yyyy}-${mm}`;
}

function atomicWriteBuffer(filePath, buf) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tempPath = join(dir, `.agy-att-${randomUUID()}.tmp`);
  try {
    writeFileSync(tempPath, buf, { mode: 0o600 });
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        renameSync(tempPath, filePath);
        return;
      } catch (err) {
        if (!['EPERM', 'EACCES', 'EBUSY'].includes(err?.code)) throw err;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (attempt + 1));
      }
    }
    writeFileSync(filePath, buf, { mode: 0o600 });
  } finally {
    if (existsSync(tempPath)) {
      try { unlinkSync(tempPath); } catch {}
    }
  }
}

export function writeManagedAttachmentFile({
  dbPath,
  content,
  ext,
  title = null,
  nowSec
}) {
  const str = String(content ?? '');
  const buf = Buffer.from(str, 'utf8');
  const sha256 = createHash('sha256').update(buf).digest('hex');
  const attId = `att_${randomBytes(12).toString('hex')}`;
  const cleanExt = inferTextExt(str, ext);
  const monthDir = formatMonthBucket(nowSec);
  const fileName = `${attId}_${sha256.slice(0, 12)}.${cleanExt}`;
  const relPath = `${monthDir}/${fileName}`;
  const rootDir = getAttachmentsRootDir(dbPath);
  const fullPath = resolve(rootDir, monthDir, fileName);

  atomicWriteBuffer(fullPath, buf);

  const lineCount = countUtf8Lines(str);
  const previewHead = sliceHeadWithoutSplittingSurrogate(str, PREVIEW_HEAD_CHARS);
  const previewTail = str.length > PREVIEW_HEAD_CHARS
    ? sliceTailWithoutSplittingSurrogate(str, PREVIEW_TAIL_CHARS)
    : '';

  return {
    id: attId,
    title: typeof title === 'string' && title.trim()
      ? sliceHeadWithoutSplittingSurrogate(title.trim(), 120)
      : null,
    ext: cleanExt,
    rel_path: relPath,
    file_path: fullPath,
    sha256,
    byte_size: buf.byteLength,
    char_count: str.length,
    line_count: lineCount,
    preview_head: previewHead,
    preview_tail: previewTail
  };
}

export function buildOffloadedInlineEnvelope(fullText, att) {
  const head = att.preview_head ?? sliceHeadWithoutSplittingSurrogate(fullText, PREVIEW_HEAD_CHARS);
  const tail = att.preview_tail ?? sliceTailWithoutSplittingSurrogate(fullText, PREVIEW_TAIL_CHARS);
  const omittedChars = Math.max(0, fullText.length - head.length - tail.length);
  const parts = [head];
  if (omittedChars > 0) {
    parts.push(`... [${omittedChars} chars omitted inline] ...`);
  }
  if (tail) {
    parts.push(tail);
  }
  parts.push(
    `[Full content saved as attachment ${att.id} (sha256: ${att.sha256}, ${att.byte_size} bytes, ${att.line_count} lines) at ${att.file_path} — call read_attachment(attachment_id="${att.id}") to inspect slices]`
  );
  return parts.join('\n\n');
}

function isContainedPath(parentDir, childPath, platform = process.platform) {
  const a = platform === 'win32' ? resolve(parentDir).toLowerCase() : resolve(parentDir);
  const b = platform === 'win32' ? resolve(childPath).toLowerCase() : resolve(childPath);
  const rel = relative(a, b);
  return Boolean(rel && !rel.startsWith('..') && !isAbsolute(rel));
}

export function resolveContainedAttachmentPath(dbPath, relPath, ErrorClass = Error) {
  if (
    typeof relPath !== 'string'
    || !relPath.trim()
    || relPath.includes('\\')
    || relPath.startsWith('/')
    || /[\0\r\n]/.test(relPath)
  ) {
    throw new ErrorClass('Invalid attachment relative path', 'ATTACHMENT_UNSAFE_PATH');
  }
  const parts = relPath.split('/');
  if (parts.some(p => !p || p === '.' || p === '..')) {
    throw new ErrorClass('Attachment path traversal is forbidden', 'ATTACHMENT_UNSAFE_PATH');
  }

  const rootDir = getAttachmentsRootDir(dbPath);
  const targetPath = resolve(rootDir, ...parts);
  if (!isContainedPath(rootDir, targetPath)) {
    throw new ErrorClass('Attachment path escapes managed attachments directory', 'ATTACHMENT_UNSAFE_PATH');
  }

  if (existsSync(targetPath)) {
    const lst = lstatSync(targetPath);
    if (lst.isSymbolicLink()) {
      throw new ErrorClass('Refusing symbolic link inside managed attachments directory', 'ATTACHMENT_UNSAFE_PATH');
    }
    const realRoot = existsSync(rootDir) ? realpathSync(rootDir) : rootDir;
    const realTarget = realpathSync(targetPath);
    if (!isContainedPath(realRoot, realTarget)) {
      throw new ErrorClass('Attachment realpath escapes managed attachments directory', 'ATTACHMENT_UNSAFE_PATH');
    }
  }

  return targetPath;
}

export function formatAttachmentMetadata(dbPath, row) {
  let filePath = '';
  try {
    filePath = resolveContainedAttachmentPath(dbPath, row.rel_path);
  } catch {
    filePath = join(getAttachmentsRootDir(dbPath), String(row.rel_path || '').replaceAll('..', ''));
  }
  return {
    id: row.id,
    attachment_id: row.id,
    source_kind: row.source_kind,
    source_id: row.source_id,
    conversation_id: row.conversation_id ?? null,
    field_name: row.field_name ?? null,
    title: row.title ?? null,
    ext: row.ext || 'txt',
    byte_size: Number(row.byte_size || 0),
    char_count: Number(row.char_count || 0),
    line_count: Number(row.line_count || 0),
    sha256: row.sha256,
    file_path: filePath,
    preview_head: row.preview_head ?? '',
    preview_tail: row.preview_tail ?? '',
    created_at: row.created ?? null
  };
}

export function readVerifiedAttachmentBuffer(dbPath, row, { verifySha256 = true, ErrorClass = Error } = {}) {
  const fullPath = resolveContainedAttachmentPath(dbPath, row.rel_path, ErrorClass);
  if (!existsSync(fullPath)) {
    throw new ErrorClass(`Attachment file is missing on disk: ${row.id}`, 'ATTACHMENT_MISSING');
  }
  const st = statSync(fullPath);
  if (!st.isFile()) {
    throw new ErrorClass(`Attachment target is not a regular file: ${row.id}`, 'ATTACHMENT_MISSING');
  }
  const bytes = readFileSync(fullPath);
  if (verifySha256 !== false) {
    const actualSha256 = createHash('sha256').update(bytes).digest('hex');
    const expectedSha256 = String(row.sha256 || '').trim().toLowerCase();
    if (actualSha256 !== expectedSha256) {
      throw new ErrorClass(
        `Attachment SHA-256 integrity verification failed for ${row.id} (expected ${expectedSha256}, actual ${actualSha256})`,
        'ATTACHMENT_INTEGRITY_ERROR'
      );
    }
  }
  return {
    bytes,
    fullPath,
    sha256Verified: verifySha256 !== false
  };
}

export function removeManagedAttachmentFiles(dbPath, relPaths = []) {
  const rootDir = getAttachmentsRootDir(dbPath);
  if (!existsSync(rootDir)) return 0;
  let removed = 0;
  const touchedParentDirs = new Set();

  for (const rel of relPaths) {
    try {
      const target = resolveContainedAttachmentPath(dbPath, rel);
      if (existsSync(target)) {
        unlinkSync(target);
        removed++;
        touchedParentDirs.add(dirname(target));
      }
    } catch {}
  }

  for (const dir of touchedParentDirs) {
    try {
      if (dir !== rootDir && isContainedPath(rootDir, dir) && existsSync(dir) && readdirSync(dir).length === 0) {
        rmdirSync(dir);
      }
    } catch {}
  }
  return removed;
}

export function sweepOrphanedDiskAttachments(dbPath, validRelPathsSet = new Set(), options = {}) {
  const rootDir = getAttachmentsRootDir(dbPath);
  if (!existsSync(rootDir)) return 0;
  const graceMs = Number.isFinite(options?.graceMs) && options.graceMs >= 0
    ? options.graceMs
    : ORPHAN_ATTACHMENT_GRACE_MS;
  const tmpGraceMs = Number.isFinite(options?.tmpGraceMs) && options.tmpGraceMs >= 0
    ? options.tmpGraceMs
    : STALE_ATTACHMENT_TMP_GRACE_MS;
  const nowMs = Number.isFinite(options?.nowMs) ? options.nowMs : Date.now();
  let swept = 0;

  let monthEntries = [];
  try {
    monthEntries = readdirSync(rootDir);
  } catch {
    return 0;
  }

  let roDb = null;
  let checkStmt = null;
  const isReferencedInLiveDb = rel => {
    if (!dbPath || !existsSync(dbPath)) return false;
    try {
      if (!roDb) {
        roDb = new DatabaseSync(dbPath, { readOnly: true, timeout: 1500 });
        checkStmt = roDb.prepare('SELECT 1 FROM attachments WHERE rel_path = ? LIMIT 1');
      }
      return Boolean(checkStmt.get(rel));
    } catch {
      // Fail closed (keep file) if concurrent writer holds lock or DB cannot be queried right now
      return true;
    }
  };

  try {
    for (const monthName of monthEntries) {
      const monthFull = join(rootDir, monthName);
      let st;
      try {
        st = lstatSync(monthFull);
      } catch {
        continue;
      }
      if (
        monthName.startsWith('.agy-att-')
        && monthName.endsWith('.tmp')
        && (st.isFile() || st.isSymbolicLink())
      ) {
        if (nowMs - st.mtimeMs >= tmpGraceMs) {
          try {
            unlinkSync(monthFull);
            swept++;
          } catch {}
        }
        continue;
      }
      if (st.isSymbolicLink() || !st.isDirectory()) continue;
      let children = [];
      try {
        children = readdirSync(monthFull);
      } catch {
        continue;
      }
      for (const fileName of children) {
        const target = join(monthFull, fileName);
        if (fileName.startsWith('.agy-att-')) {
          if (!fileName.endsWith('.tmp')) continue;
          try {
            const tmpSt = lstatSync(target);
            if ((tmpSt.isFile() || tmpSt.isSymbolicLink()) && (nowMs - tmpSt.mtimeMs >= tmpGraceMs)) {
              unlinkSync(target);
              swept++;
            }
          } catch {}
          continue;
        }
        const rel = `${monthName}/${fileName}`;
        if (validRelPathsSet?.has?.(rel)) continue;
        try {
          const fst = lstatSync(target);
          if (!fst.isFile() && !fst.isSymbolicLink()) continue;
          if (nowMs - fst.mtimeMs < graceMs) continue;
          if (isReferencedInLiveDb(rel)) continue;
          unlinkSync(target);
          swept++;
        } catch {}
      }
      try {
        if (readdirSync(monthFull).length === 0) {
          rmdirSync(monthFull);
        }
      } catch {}
    }
  } finally {
    try {
      roDb?.close();
    } catch {}
  }
  return swept;
}
