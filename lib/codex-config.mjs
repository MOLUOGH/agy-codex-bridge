import { existsSync, readFileSync } from 'node:fs';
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

export function removeCodexMcpConfig(
  configTomlPath,
  {
    serverName = 'codex_bridge',
    onlyIfMatchesSubstring = 'agy-codex-bridge'
  } = {}
) {
  if (!existsSync(configTomlPath)) {
    return { removed: false, reason: 'missing' };
  }
  const existing = readFileSync(configTomlPath, 'utf8');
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
