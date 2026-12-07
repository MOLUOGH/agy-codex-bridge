import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { posix as posixPath, resolve, win32 as win32Path } from 'node:path';
import { atomicWriteText } from './paths.mjs';

function escapeTomlBasicString(value) {
  return JSON.stringify(String(value));
}

function findUnquotedClosingBracket(str, startIdx, doubleBracket) {
  let i = startIdx;
  while (i < str.length) {
    const ch = str[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      while (i < str.length) {
        if (quote === '"' && str[i] === '\\') {
          i += 2;
          continue;
        }
        if (str[i] === quote) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (doubleBracket) {
      if (str.startsWith(']]', i)) return i;
    } else if (ch === ']') {
      return i;
    }
    i++;
  }
  return -1;
}

function splitDottedTomlKey(rawKey) {
  const parts = [];
  let i = 0;
  while (i < rawKey.length) {
    while (i < rawKey.length && /\s/.test(rawKey[i])) i++;
    if (i >= rawKey.length) break;
    if (rawKey[i] === '"' || rawKey[i] === "'") {
      const quote = rawKey[i++];
      let buf = '';
      while (i < rawKey.length) {
        const ch = rawKey[i++];
        if (quote === '"' && ch === '\\' && i < rawKey.length) {
          try {
            buf += JSON.parse(`"\\${rawKey[i]}"`);
            i++;
          } catch {
            buf += rawKey[i++];
          }
          continue;
        }
        if (ch === quote) break;
        buf += ch;
      }
      parts.push(buf);
    } else {
      let buf = '';
      while (i < rawKey.length && rawKey[i] !== '.' && !/\s/.test(rawKey[i])) {
        buf += rawKey[i++];
      }
      parts.push(buf);
    }
    while (i < rawKey.length && /\s/.test(rawKey[i])) i++;
    if (rawKey[i] === '.') i++;
  }
  return parts;
}

export function parseTomlSectionHeader(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('[')) return null;
  let isArrayTable = false;
  let inner = '';
  if (trimmed.startsWith('[[')) {
    const closeIdx = findUnquotedClosingBracket(trimmed, 2, true);
    if (closeIdx < 0) return null;
    const after = trimmed.slice(closeIdx + 2).trim();
    if (after && !after.startsWith('#')) return null;
    isArrayTable = true;
    inner = trimmed.slice(2, closeIdx).trim();
  } else {
    const closeIdx = findUnquotedClosingBracket(trimmed, 1, false);
    if (closeIdx < 0) return null;
    const after = trimmed.slice(closeIdx + 1).trim();
    if (after && !after.startsWith('#')) return null;
    inner = trimmed.slice(1, closeIdx).trim();
  }
  if (!inner) return null;

  const parts = splitDottedTomlKey(inner);
  return parts.length ? { isArrayTable, parts } : null;
}

function parseTopLevelAssignmentKeyParts(line) {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('[')) return null;
  let i = 0;
  while (i < trimmed.length) {
    const ch = trimmed[i];
    if (ch === '#') return null;
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      while (i < trimmed.length) {
        if (quote === '"' && trimmed[i] === '\\') {
          i += 2;
          continue;
        }
        if (trimmed[i] === quote) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === '=') {
      const lhs = trimmed.slice(0, i).trim();
      if (!lhs) return null;
      return splitDottedTomlKey(lhs);
    }
    i++;
  }
  return null;
}

/**
 * Advances lexer state across a single line so bracketed/braced values inside multiline arrays,
 * inline tables, or multiline strings are never mistaken for top-level [section] headers.
 */
function advanceLineState(line, state) {
  let i = 0;
  while (i < line.length) {
    if (state.multilineQuote) {
      const q = state.multilineQuote;
      if (q === '"""' && line[i] === '\\') {
        i += 2;
        continue;
      }
      if (line.startsWith(q, i)) {
        state.multilineQuote = '';
        i += 3;
        continue;
      }
      i++;
      continue;
    }

    const ch = line[i];
    if (ch === '#') break;

    if (line.startsWith('"""', i) || line.startsWith("'''", i)) {
      state.multilineQuote = line.slice(i, i + 3);
      i += 3;
      continue;
    }

    if (ch === '"' || ch === "'") {
      const q = ch;
      i++;
      while (i < line.length) {
        if (q === '"' && line[i] === '\\') {
          i += 2;
          continue;
        }
        if (line[i] === q) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }

    if (ch === '[') state.bracketDepth++;
    else if (ch === ']' && state.bracketDepth > 0) state.bracketDepth--;
    else if (ch === '{') state.braceDepth++;
    else if (ch === '}' && state.braceDepth > 0) state.braceDepth--;
    i++;
  }
}

function isTargetMcpSection(header, serverName) {
  if (!header || header.isArrayTable) return false;
  return header.parts.length >= 2
    && header.parts[0] === 'mcp_servers'
    && header.parts[1] === serverName;
}

function isTargetInlineKey(currentSectionParts, keyParts, serverName) {
  if (!keyParts || keyParts.length === 0) return false;
  const fullPath = [...currentSectionParts, ...keyParts];
  return fullPath.length >= 2
    && fullPath[0] === 'mcp_servers'
    && fullPath[1] === serverName;
}

export function stripMcpServerFromToml(rawToml, serverName = 'codex_bridge') {
  const eol = rawToml.includes('\r\n') ? '\r\n' : '\n';
  const cleanInput = rawToml.charCodeAt(0) === 0xfeff ? rawToml.slice(1) : rawToml;
  const lines = cleanInput.split(/\r?\n/);

  const kept = [];
  const removedLines = [];
  const lexState = { multilineQuote: '', bracketDepth: 0, braceDepth: 0 };
  let currentSectionParts = [];
  let skippingSection = false;
  let skippingInlineValue = false;

  for (const line of lines) {
    const atTopLevel = !lexState.multilineQuote && lexState.bracketDepth === 0 && lexState.braceDepth === 0;
    const header = atTopLevel ? parseTomlSectionHeader(line) : null;
    if (header) {
      currentSectionParts = header.isArrayTable ? [] : header.parts;
      skippingSection = isTargetMcpSection(header, serverName);
      skippingInlineValue = false;
    } else if (atTopLevel && !skippingSection) {
      const keyParts = parseTopLevelAssignmentKeyParts(line);
      skippingInlineValue = isTargetInlineKey(currentSectionParts, keyParts, serverName);
    }

    const shouldRemove = skippingSection || skippingInlineValue;
    if (shouldRemove) {
      removedLines.push(line);
    } else {
      kept.push(line);
    }

    advanceLineState(line, lexState);
    if (skippingInlineValue && !lexState.multilineQuote && lexState.bracketDepth === 0 && lexState.braceDepth === 0) {
      skippingInlineValue = false;
    }
  }

  // Trim excessive trailing blank lines while keeping a single trailing newline
  while (kept.length > 1 && kept[kept.length - 1] === '' && kept[kept.length - 2] === '') {
    kept.pop();
  }
  const output = kept.join(eol);
  return {
    content: output.endsWith(eol) || output === '' ? output : `${output}${eol}`,
    removedSectionText: removedLines.join('\n'),
    hadSection: removedLines.length > 0,
    eol
  };
}

export function renderMcpServerTomlBlock({
  serverName = 'codex_bridge',
  command,
  args = [],
  env = {},
  eol = '\n'
}) {
  const normalizedCommand = process.platform === 'win32' && /^[A-Za-z]:\\/.test(String(command))
    ? String(command).replaceAll('\\', '/')
    : String(command);
  const normalizedArgs = args.map(a =>
    process.platform === 'win32' && /^[A-Za-z]:\\/.test(String(a))
      ? String(a).replaceAll('\\', '/')
      : String(a)
  );

  const lines = [
    `[mcp_servers.${serverName}]`,
    `command = ${escapeTomlBasicString(normalizedCommand)}`,
    `args = [${normalizedArgs.map(escapeTomlBasicString).join(', ')}]`
  ];

  const envEntries = Object.entries(env || {}).filter(([, v]) => v !== undefined && v !== null);
  if (envEntries.length > 0) {
    lines.push('');
    lines.push(`[mcp_servers.${serverName}.env]`);
    for (const [key, value] of envEntries) {
      const safeKey = /^[A-Za-z0-9_-]+$/.test(key) ? key : escapeTomlBasicString(key);
      lines.push(`${safeKey} = ${escapeTomlBasicString(value)}`);
    }
  }

  return lines.join(eol);
}

export function upsertCodexMcpConfig(
  configTomlPath,
  {
    serverName = 'codex_bridge',
    command,
    args = [],
    env = {}
  }
) {
  const lst = lstatSync(configTomlPath, { throwIfNoEntry: false });
  if (lst?.isSymbolicLink() && !existsSync(configTomlPath)) {
    throw new Error(
      `Codex configuration file "${configTomlPath}" is a dangling symbolic link; refusing to overwrite it.`
    );
  }
  const existing = existsSync(configTomlPath) ? readFileSync(configTomlPath, 'utf8') : '';
  const stripped = stripMcpServerFromToml(existing, serverName);
  const eol = stripped.eol || (process.platform === 'win32' ? '\r\n' : '\n');
  const block = renderMcpServerTomlBlock({ serverName, command, args, env, eol });

  const trimmedBase = stripped.content.replace(/(?:\r?\n)+$/, '');
  const nextContent = trimmedBase
    ? `${trimmedBase}${eol}${eol}${block}${eol}`
    : `${block}${eol}`;

  atomicWriteText(configTomlPath, nextContent);
  return {
    updated: true,
    replacedExisting: stripped.hadSection,
    previousSectionText: stripped.removedSectionText
  };
}

function stripTomlLineCommentAndCheckQuotes(line, state) {
  let i = 0;
  let lastNonWsBeforeComment = '';
  while (i < line.length) {
    if (state.multilineQuote) {
      const q = state.multilineQuote;
      if (q === '"""' && line[i] === '\\') {
        i += 2;
        continue;
      }
      if (line.startsWith(q, i)) {
        state.multilineQuote = '';
        lastNonWsBeforeComment = q[2];
        i += 3;
        continue;
      }
      i++;
      continue;
    }

    const ch = line[i];
    if (ch === '#') break;

    if (line.startsWith('"""', i) || line.startsWith("'''", i)) {
      state.multilineQuote = line.slice(i, i + 3);
      lastNonWsBeforeComment = ch;
      i += 3;
      continue;
    }

    if (ch === '"' || ch === "'") {
      const q = ch;
      i++;
      let closed = false;
      while (i < line.length) {
        if (q === '"' && line[i] === '\\') {
          i += 2;
          continue;
        }
        if (line[i] === q) {
          closed = true;
          i++;
          break;
        }
        i++;
      }
      if (!closed) {
        throw new Error('unterminated string literal');
      }
      lastNonWsBeforeComment = q;
      continue;
    }

    if (ch === '[') {
      state.bracketDepth++;
    } else if (ch === ']') {
      if (state.bracketDepth <= 0) {
        throw new Error('unmatched closing bracket "]"');
      }
      state.bracketDepth--;
    } else if (ch === '{') {
      state.braceDepth++;
    } else if (ch === '}') {
      if (state.braceDepth <= 0) {
        throw new Error('unmatched closing brace "}"');
      }
      state.braceDepth--;
    }
    if (!/\s/.test(ch)) {
      lastNonWsBeforeComment = ch;
    }
    i++;
  }
  return lastNonWsBeforeComment;
}

export function assertValidTomlStructure(rawToml, configTomlPath = 'config.toml') {
  if (typeof rawToml !== 'string') {
    throw new Error(`Codex configuration file "${configTomlPath}" could not be decoded as text.`);
  }
  if (rawToml.includes('\0')) {
    throw new Error(`Codex configuration file "${configTomlPath}" contains NUL bytes; refusing to modify corrupt TOML.`);
  }
  const cleanInput = rawToml.charCodeAt(0) === 0xfeff ? rawToml.slice(1) : rawToml;
  if (/^(?:<{7}|={7}|>{7})(?:\s|$)/m.test(cleanInput)) {
    throw new Error(`Codex configuration file "${configTomlPath}" contains merge conflict markers; refusing to modify corrupt TOML.`);
  }

  const lines = cleanInput.split(/\r?\n/);
  const state = { multilineQuote: '', bracketDepth: 0, braceDepth: 0 };
  let awaitingRhs = false;

  for (let lineNo = 0; lineNo < lines.length; lineNo++) {
    const line = lines[lineNo];
    const trimmed = line.trim();
    const atTopLevel = !state.multilineQuote && state.bracketDepth === 0 && state.braceDepth === 0;

    if (atTopLevel && !awaitingRhs) {
      if (!trimmed || trimmed.startsWith('#')) {
        continue;
      }
      if (trimmed.startsWith('[')) {
        const header = parseTomlSectionHeader(line);
        if (!header) {
          throw new Error(
            `Codex configuration file "${configTomlPath}" contains invalid TOML section header at line ${lineNo + 1}; refusing to modify it.`
          );
        }
        continue;
      }
      const keyParts = parseTopLevelAssignmentKeyParts(line);
      if (!keyParts || keyParts.length === 0 || keyParts.some(p => !p)) {
        throw new Error(
          `Codex configuration file "${configTomlPath}" contains invalid TOML syntax at line ${lineNo + 1}; refusing to modify it.`
        );
      }
    }

    let lastNonWs = '';
    try {
      lastNonWs = stripTomlLineCommentAndCheckQuotes(line, state);
    } catch (err) {
      throw new Error(
        `Codex configuration file "${configTomlPath}" contains invalid TOML (${err?.message || err}) at line ${lineNo + 1}; refusing to modify it.`
      );
    }

    const afterTopLevel = !state.multilineQuote && state.bracketDepth === 0 && state.braceDepth === 0;
    if (afterTopLevel) {
      if (lastNonWs === '=') {
        awaitingRhs = true;
      } else if (lastNonWs !== '') {
        awaitingRhs = false;
      }
    } else {
      awaitingRhs = false;
    }
  }

  if (state.multilineQuote || state.bracketDepth !== 0 || state.braceDepth !== 0 || awaitingRhs) {
    throw new Error(
      `Codex configuration file "${configTomlPath}" contains unclosed TOML structure; refusing to modify it.`
    );
  }
}

export function removeCodexMcpConfig(
  configTomlPath,
  {
    serverName = 'codex_bridge',
    onlyIfMatchesSubstring = 'agy-codex-bridge'
  } = {}
) {
  const lst = lstatSync(configTomlPath, { throwIfNoEntry: false });
  if (!lst) {
    return { removed: false, reason: 'missing' };
  }
  if (lst.isSymbolicLink() && !existsSync(configTomlPath)) {
    throw new Error(
      `Codex configuration file "${configTomlPath}" is a dangling symbolic link; refusing to modify it.`
    );
  }
  if (!statSync(configTomlPath).isFile()) {
    throw new Error(
      `Codex configuration path "${configTomlPath}" is not a regular file; refusing to modify it.`
    );
  }
  const existing = readFileSync(configTomlPath, 'utf8');
  assertValidTomlStructure(existing, configTomlPath);
  const stripped = stripMcpServerFromToml(existing, serverName);
  if (!stripped.hadSection) {
    return { removed: false, reason: 'not-present' };
  }
  if (
    onlyIfMatchesSubstring
    && !stripped.removedSectionText.toLowerCase().includes(onlyIfMatchesSubstring.toLowerCase())
  ) {
    return { removed: false, reason: 'not-owned' };
  }
  atomicWriteText(configTomlPath, stripped.content);
  return { removed: true };
}

function unescapeTomlBasicStringBody(body, multiline = false) {
  let src = body;
  if (multiline && src.startsWith('\r\n')) src = src.slice(2);
  else if (multiline && src.startsWith('\n')) src = src.slice(1);

  let out = '';
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    const next = src[++i];
    if (next === undefined) break;
    if (multiline && (next === '\n' || next === '\r' || next === ' ' || next === '\t')) {
      while (i < src.length && /[ \t\r\n]/.test(src[i])) i++;
      i--;
      continue;
    }
    switch (next) {
      case 'b': out += '\b'; break;
      case 't': out += '\t'; break;
      case 'n': out += '\n'; break;
      case 'f': out += '\f'; break;
      case 'r': out += '\r'; break;
      case 'e': out += '\x1b'; break;
      case '"': out += '"'; break;
      case '\\': out += '\\'; break;
      case 'x': {
        const hex = src.slice(i + 1, i + 3);
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          out += String.fromCodePoint(parseInt(hex, 16));
          i += 2;
        } else {
          out += next;
        }
        break;
      }
      case 'u': {
        const hex = src.slice(i + 1, i + 5);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          out += String.fromCodePoint(parseInt(hex, 16));
          i += 4;
        } else {
          out += next;
        }
        break;
      }
      case 'U': {
        const hex = src.slice(i + 1, i + 9);
        if (/^[0-9a-fA-F]{8}$/.test(hex)) {
          const cp = parseInt(hex, 16);
          out += cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
          i += 8;
        } else {
          out += next;
        }
        break;
      }
      default:
        out += next;
        break;
    }
  }
  return out;
}

export function tokenizeTomlSnippet(src) {
  const tokens = [];
  let i = src.charCodeAt(0) === 0xfeff ? 1 : 0;
  let atLineStart = true;

  while (i < src.length) {
    const ch = src[i];
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      i++;
      continue;
    }
    if (ch === '\n') {
      tokens.push({ type: 'nl' });
      atLineStart = true;
      i++;
      continue;
    }
    if (ch === '#') {
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    if (atLineStart && ch === '[') {
      const lineEnd = src.indexOf('\n', i);
      const rawLine = lineEnd === -1 ? src.slice(i) : src.slice(i, lineEnd);
      const header = parseTomlSectionHeader(rawLine);
      if (header) {
        tokens.push({ type: 'header', parts: header.parts, isArrayTable: header.isArrayTable });
        i = lineEnd === -1 ? src.length : lineEnd;
        atLineStart = false;
        continue;
      }
    }
    atLineStart = false;

    if (src.startsWith('"""', i)) {
      i += 3;
      let body = '';
      while (i < src.length) {
        if (src[i] === '\\') {
          body += src.slice(i, i + 2);
          i += 2;
          continue;
        }
        if (src.startsWith('"""', i)) {
          let quotes = 3;
          while (src[i + quotes] === '"' && quotes < 5) quotes++;
          body += '"'.repeat(quotes - 3);
          i += quotes;
          break;
        }
        body += src[i++];
      }
      tokens.push({ type: 'string', value: unescapeTomlBasicStringBody(body, true) });
      continue;
    }

    if (src.startsWith("'''", i)) {
      i += 3;
      const closeIdx = src.indexOf("'''", i);
      let body = closeIdx === -1 ? src.slice(i) : src.slice(i, closeIdx);
      i = closeIdx === -1 ? src.length : closeIdx + 3;
      if (body.startsWith('\r\n')) body = body.slice(2);
      else if (body.startsWith('\n')) body = body.slice(1);
      tokens.push({ type: 'string', value: body });
      continue;
    }

    if (ch === '"') {
      i++;
      let body = '';
      while (i < src.length && src[i] !== '\n') {
        if (src[i] === '\\') {
          body += src.slice(i, i + 2);
          i += 2;
          continue;
        }
        if (src[i] === '"') {
          i++;
          break;
        }
        body += src[i++];
      }
      tokens.push({ type: 'string', value: unescapeTomlBasicStringBody(body, false) });
      continue;
    }

    if (ch === "'") {
      i++;
      let body = '';
      while (i < src.length && src[i] !== '\n' && src[i] !== "'") {
        body += src[i++];
      }
      if (src[i] === "'") i++;
      tokens.push({ type: 'string', value: body });
      continue;
    }

    if ('[]{}=,.'.includes(ch)) {
      tokens.push({ type: ch });
      i++;
      continue;
    }

    let bare = '';
    while (i < src.length && !/[ \t\r\n#[\]{}=,.'"]/.test(src[i])) {
      bare += src[i++];
    }
    if (bare) tokens.push({ type: 'bare', value: bare });
    else i++;
  }

  return tokens;
}

function resolveTargetCodexBridgeField(fullKeyParts, serverName = 'codex_bridge') {
  if (fullKeyParts.length === 1) return fullKeyParts[0];
  if (fullKeyParts.length === 2 && fullKeyParts[0] === serverName) return fullKeyParts[1];
  if (
    fullKeyParts.length === 3
    && fullKeyParts[0] === 'mcp_servers'
    && fullKeyParts[1] === serverName
  ) {
    return fullKeyParts[2];
  }
  return '';
}

export function parseCodexMcpSectionDetails(sectionText, serverName = 'codex_bridge') {
  const tokens = tokenizeTomlSnippet(String(sectionText || ''));
  let command = '';
  let url = '';
  let args = [];
  let currentSection = [];
  let idx = 0;

  const skipNewlines = () => {
    while (idx < tokens.length && tokens[idx].type === 'nl') idx++;
  };

  const readDottedKey = () => {
    const parts = [];
    while (idx < tokens.length) {
      const t = tokens[idx];
      if (t.type === 'bare' || t.type === 'string') {
        parts.push(t.value);
        idx++;
        if (idx < tokens.length && tokens[idx].type === '.') {
          idx++;
          continue;
        }
      }
      break;
    }
    return parts;
  };

  const skipValue = () => {
    skipNewlines();
    if (idx >= tokens.length) return;
    const t = tokens[idx];
    if (t.type === '[') {
      let depth = 1;
      idx++;
      while (idx < tokens.length && depth > 0) {
        if (tokens[idx].type === '[') depth++;
        else if (tokens[idx].type === ']') depth--;
        idx++;
      }
      return;
    }
    if (t.type === '{') {
      let depth = 1;
      idx++;
      while (idx < tokens.length && depth > 0) {
        if (tokens[idx].type === '{') depth++;
        else if (tokens[idx].type === '}') depth--;
        idx++;
      }
      return;
    }
    idx++;
  };

  const readStringArray = () => {
    const list = [];
    if (idx >= tokens.length || tokens[idx].type !== '[') {
      skipValue();
      return list;
    }
    idx++; // consume '['
    while (idx < tokens.length) {
      const t = tokens[idx];
      if (t.type === 'nl' || t.type === ',') {
        idx++;
        continue;
      }
      if (t.type === ']') {
        idx++;
        break;
      }
      if (t.type === 'string') {
        list.push(t.value);
        idx++;
        continue;
      }
      skipValue();
    }
    return list;
  };

  const parseAssignments = (prefixParts, stopAtBrace) => {
    while (idx < tokens.length) {
      const t = tokens[idx];
      if (t.type === 'nl' || t.type === ',') {
        idx++;
        continue;
      }
      if (stopAtBrace && t.type === '}') {
        idx++;
        return;
      }
      if (!stopAtBrace && t.type === 'header') {
        currentSection = t.isArrayTable ? ['__ignored_array_table__'] : t.parts;
        idx++;
        continue;
      }
      const keyParts = readDottedKey();
      if (keyParts.length === 0) {
        idx++;
        continue;
      }
      if (idx >= tokens.length || tokens[idx].type !== '=') {
        continue;
      }
      idx++; // consume '='
      skipNewlines();
      const effectivePrefix = stopAtBrace ? prefixParts : currentSection;
      const fullKey = [...effectivePrefix, ...keyParts];

      if (idx < tokens.length && tokens[idx].type === '{') {
        idx++; // consume '{'
        parseAssignments(fullKey, true);
        continue;
      }

      const field = resolveTargetCodexBridgeField(fullKey, serverName);
      if (field === 'command') {
        if (idx < tokens.length && tokens[idx].type === 'string') {
          command = tokens[idx].value.trim();
          idx++;
        } else {
          skipValue();
        }
      } else if (field === 'url') {
        if (idx < tokens.length && tokens[idx].type === 'string') {
          url = tokens[idx].value.trim();
          idx++;
        } else {
          skipValue();
        }
      } else if (field === 'args') {
        args = readStringArray();
      } else {
        skipValue();
      }
    }
  };

  parseAssignments([], false);
  return { command, url, args };
}

export function hasCodexMcpServerTransport(tomlPath, serverName = 'codex_bridge') {
  if (typeof tomlPath !== 'string' || !tomlPath.trim()) {
    return false;
  }
  try {
    if (!existsSync(tomlPath) || !statSync(tomlPath).isFile()) {
      return false;
    }
    const rawToml = readFileSync(tomlPath, 'utf8');
    const stripped = stripMcpServerFromToml(rawToml, serverName);
    if (!stripped.hadSection) {
      return false;
    }
    const parsed = parseCodexMcpSectionDetails(stripped.removedSectionText, serverName);
    return Boolean(
      (typeof parsed.command === 'string' && parsed.command.trim().length > 0)
      || (typeof parsed.url === 'string' && parsed.url.trim().length > 0)
    );
  } catch {
    return false;
  }
}

function normalizeProjectMatchPath(rawPath, platform = process.platform) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return '';
  let candidate = rawPath.trim();
  if (platform === 'win32' && /^[A-Za-z]:\//.test(candidate)) {
    candidate = candidate.replaceAll('/', '\\');
  }
  let resolved = resolve(candidate);
  try {
    if (existsSync(resolved)) {
      resolved = realpathSync(resolved);
    }
  } catch {}
  if (platform === 'win32' || /^[A-Za-z]:[\\/]/.test(resolved)) {
    const clean = resolved.replaceAll('/', '\\').replace(/\\+$/, '').toLowerCase();
    return /^[a-z]:$/.test(clean) ? `${clean}\\` : clean;
  }
  const cleanPosix = resolved.replace(/\/+$/, '');
  return cleanPosix || '/';
}

export function isCodexProjectTrusted(userConfigTomlPath, projectDir, platform = process.platform) {
  if (
    typeof userConfigTomlPath !== 'string'
    || !userConfigTomlPath.trim()
    || typeof projectDir !== 'string'
    || !projectDir.trim()
  ) {
    return false;
  }
  try {
    if (!existsSync(userConfigTomlPath) || !statSync(userConfigTomlPath).isFile()) {
      return false;
    }
    const rawToml = readFileSync(userConfigTomlPath, 'utf8');
    const tokens = tokenizeTomlSnippet(rawToml);
    const trustEntries = [];
    let currentSection = [];
    let idx = 0;

    const skipNewlines = () => {
      while (idx < tokens.length && tokens[idx].type === 'nl') idx++;
    };
    const readDottedKey = () => {
      const parts = [];
      while (idx < tokens.length) {
        const t = tokens[idx];
        if (t.type === 'bare' || t.type === 'string') {
          parts.push(t.value);
          idx++;
          if (idx < tokens.length && tokens[idx].type === '.') {
            idx++;
            continue;
          }
        }
        break;
      }
      return parts;
    };
    const skipValue = () => {
      skipNewlines();
      if (idx >= tokens.length) return;
      const t = tokens[idx];
      if (t.type === '[' || t.type === '{') {
        const open = t.type;
        const close = open === '[' ? ']' : '}';
        let depth = 1;
        idx++;
        while (idx < tokens.length && depth > 0) {
          if (tokens[idx].type === open) depth++;
          else if (tokens[idx].type === close) depth--;
          idx++;
        }
        return;
      }
      idx++;
    };
    const walkAssignments = (prefixParts, stopAtBrace) => {
      while (idx < tokens.length) {
        const t = tokens[idx];
        if (t.type === 'nl' || t.type === ',') {
          idx++;
          continue;
        }
        if (stopAtBrace && t.type === '}') {
          idx++;
          return;
        }
        if (!stopAtBrace && t.type === 'header') {
          currentSection = t.isArrayTable ? ['__ignored_array_table__'] : t.parts;
          idx++;
          continue;
        }
        const keyParts = readDottedKey();
        if (keyParts.length === 0) {
          idx++;
          continue;
        }
        if (idx >= tokens.length || tokens[idx].type !== '=') {
          continue;
        }
        idx++;
        skipNewlines();
        const effectivePrefix = stopAtBrace ? prefixParts : currentSection;
        const fullKey = [...effectivePrefix, ...keyParts];
        if (idx < tokens.length && tokens[idx].type === '{') {
          idx++;
          walkAssignments(fullKey, true);
          continue;
        }
        if (
          fullKey.length === 3
          && fullKey[0] === 'projects'
          && fullKey[2] === 'trust_level'
          && idx < tokens.length
          && tokens[idx].type === 'string'
        ) {
          trustEntries.push({
            path: normalizeProjectMatchPath(fullKey[1], platform),
            level: tokens[idx].value.trim().toLowerCase()
          });
          idx++;
        } else {
          skipValue();
        }
      }
    };
    walkAssignments([], false);

    if (trustEntries.length === 0) return false;
    const normTarget = normalizeProjectMatchPath(projectDir, platform);
    if (!normTarget) return false;

    const pMod = platform === 'win32' ? win32Path : posixPath;
    let bestMatchLen = -1;
    let bestTrusted = false;
    for (const entry of trustEntries) {
      if (!entry.path) continue;
      let matches = entry.path === normTarget;
      if (!matches) {
        const rel = pMod.relative(entry.path, normTarget);
        matches = Boolean(rel && !rel.startsWith('..') && !pMod.isAbsolute(rel));
      }
      if (matches && entry.path.length >= bestMatchLen) {
        bestMatchLen = entry.path.length;
        bestTrusted = entry.level === 'trusted';
      }
    }
    return bestTrusted;
  } catch {
    return false;
  }
}
