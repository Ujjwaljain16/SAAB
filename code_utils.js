// code_utils.js — pure helpers for cleaning/validating LLM output (no I/O, unit-tested)

export function stripMarkdownFences(text) {
  const raw = (text || '').trim();
  if (!raw) return '';

  const fenced = raw.match(/^```[\w-]*\n([\s\S]*)```\s*$/m);
  if (fenced && fenced[1]) {
    return fenced[1].trim();
  }

  return raw
    .replace(/^```[\w-]*\n?/, '')
    .replace(/\n?```$/, '')
    .trim();
}

/**
 * Robust JSON extractor that finds the first bracket-balanced { ... } block.
 */
export function extractJsonBlock(text) {
  const raw = stripMarkdownFences(text);
  try {
    return JSON.parse(raw);
  } catch (e) {
    // Find the first balanced { ... } block respecting string literals & escapes
    const start = raw.indexOf('{');
    if (start !== -1) {
      let depth = 0;
      let inString = false;
      let escape = false;

      for (let i = start; i < raw.length; i++) {
        const ch = raw[i];
        if (escape) {
          escape = false;
          continue;
        }
        if (ch === '\\' && inString) {
          escape = true;
          continue;
        }
        if (ch === '"') {
          inString = !inString;
          continue;
        }
        if (!inString) {
          if (ch === '{') depth++;
          else if (ch === '}') {
            depth--;
            if (depth === 0) {
              const slice = raw.slice(start, i + 1);
              try {
                return JSON.parse(slice);
              } catch (e2) {
                // Clean any stray control characters
                const cleaned = slice
                  // eslint-disable-next-line no-control-regex
                  .replace(/[\u0000-\u001F\u007F-\u009F]/g, (c) => (c === '\n' || c === '\r' || c === '\t' ? ' ' : ''))
                  .trim();
                try {
                  return JSON.parse(cleaned);
                } catch {
                  break;
                }
              }
            }
          }
        }
      }
    }

    // Fallback: try lastIndexOf('}') if balanced search didn't parse
    const lastStart = raw.indexOf('{');
    const lastEnd = raw.lastIndexOf('}');
    if (lastStart !== -1 && lastEnd > lastStart) {
      const slice = raw.slice(lastStart, lastEnd + 1);
      try {
        return JSON.parse(slice);
      } catch {}
    }

    throw e;
  }
}

export function hasBalancedBrackets(code) {
  const pairs = { '{': '}', '(': ')', '[': ']' };
  const closing = new Set(Object.values(pairs));
  const stack = [];

  for (const ch of code) {
    if (pairs[ch]) {
      stack.push(pairs[ch]);
      continue;
    }

    if (closing.has(ch)) {
      if (stack.pop() !== ch) return false;
    }
  }

  return stack.length === 0;
}

export function looksTruncated(code, language = '') {
  const trimmed = (code || '').trim();
  if (!trimmed) return true;

  const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const lastLine = lines.length ? lines[lines.length - 1] : '';
  const lang = (language || '').toLowerCase();

  if (/\b(sql|mysql|postgres|sqlite)\b/.test(lang)) {
    if (!/\b(select|with|insert|update|delete|create|alter|show)\b/i.test(trimmed)) return true;
    if (/[,(+=*-]\s*$/.test(lastLine)) return true;
    if (/\b(select|from|where|and|or|join|on|group|order|having|by|as|into|values|set)\s*$/i.test(lastLine)) return true;
    return false;
  }

  if (/\bpython\b/.test(lang)) {
    if (/[,([\\+\-*/=:]\s*$/.test(lastLine) && !/^def\b|^class\b|^if\b|^else\b|^elif\b|^for\b|^while\b/.test(lastLine)) {
      return false;
    }
    if (/\b(return|def|class|if|for|while|import|from)\s*$/.test(lastLine)) return true;
    if (/\.[A-Za-z_][A-Za-z0-9_]*$/.test(lastLine)) return true;
    return false;
  }

  if (!/[;})\]]$/.test(trimmed)) return true;
  if (/\.[A-Za-z_][A-Za-z0-9_]*$/.test(lastLine)) return true;
  if (/\b(return|if|for|while|switch|case|class|public|private|protected)\s*$/.test(lastLine)) return true;

  return false;
}

export function extractLikelyCode(rawText, language = '') {
  // Strip DeepSeek <think> blocks first
  const noThink = (rawText || '').replace(/<think>[\s\S]*?<\/think>/gi, '');
  const cleaned = stripMarkdownFences(noThink);
  if (!cleaned) return '';

  if (/\b(sql|mysql|postgres|sqlite)\b/i.test(language || '')) {
    const sqlStart = cleaned.search(/^\s*(?:with|select|insert|update|delete|create)\b/im);
    if (sqlStart > 0) {
      return cleaned.slice(sqlStart).trim();
    }
    return cleaned;
  }

  // If model prepends explanations, trim from first code-looking token.
  const markers = [
    'module.exports',
    'class ',
    'public class',
    'function ',
    'const ',
    'let ',
    'var '
  ];

  const lower = cleaned.toLowerCase();
  let first = -1;
  for (const marker of markers) {
    const idx = lower.indexOf(marker.toLowerCase());
    if (idx !== -1 && (first === -1 || idx < first)) {
      first = idx;
    }
  }

  if (first > 0) {
    return cleaned.slice(first).trim();
  }

  return cleaned;
}

export function stripCodeComments(code, language) {
  if (!/java/i.test(language || '')) return code || '';
  const src = code || '';
  let out = '';
  let i = 0;
  let inLine = false;
  let inBlock = false;
  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;

  while (i < src.length) {
    const ch = src[i];
    const next = i + 1 < src.length ? src[i + 1] : '';

    if (inLine) {
      if (ch === '\n') {
        inLine = false;
        out += ch;
      }
      i += 1;
      continue;
    }

    if (inBlock) {
      if (ch === '*' && next === '/') {
        inBlock = false;
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }

    if (!inSingle && !inDouble && !inBacktick) {
      if (ch === '/' && next === '/') {
        inLine = true;
        i += 2;
        continue;
      }
      if (ch === '/' && next === '*') {
        inBlock = true;
        i += 2;
        continue;
      }
    }

    if (ch === '\\' && (inSingle || inDouble || inBacktick)) {
      out += ch;
      if (next) {
        out += next;
        i += 2;
        continue;
      }
    }

    if (!inDouble && !inBacktick && ch === "'") {
      inSingle = !inSingle;
    } else if (!inSingle && !inBacktick && ch === '"') {
      inDouble = !inDouble;
    } else if (!inSingle && !inDouble && ch === '`') {
      inBacktick = !inBacktick;
    }

    out += ch;
    i += 1;
  }

  return out
    .split(/\r?\n/)
    .map((line) => line.replace(/[\t ]+$/g, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

