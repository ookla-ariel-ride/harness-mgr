// Consolidated linear-time, single-pass secret redaction pipeline (Issue #268)
// Scrubs ANSI escapes, home directory paths, PEM private keys, JSON/YAML secret fields,
// URL userinfo/query/capability tokens, API keys, bearer/basic/cookie headers, CLI flags, and standalone JWTs.

import os from 'node:os';
import { stripAnsi, visibleLength } from './text.js';
import { sliceVisible } from './ansi.js';
import { IS_WIN } from './platform.js';

const ANSI_EXTRA_CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const ANSI_EXTRA_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_EXTRA_ESC_RE = /\x1b[@-Z\\-_]/g;
const C0_CONTROL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

const URL_CANDIDATE_RE = /[a-z][a-z0-9+.-]{1,23}:\/\/[^\s"<>]+/gi;
const SAFE_DIAGNOSTIC_QUERY_KEY_RE =
  /^(?:v|ver|version|tag|ref|branch|page|per_page|limit|offset|sort|order|q|query|search|format|lang|locale|arch|os|platform|channel|edition|type|kind|tab|view|mode|theme)$/i;
const SECRET_VALUE_RE =
  /^(?:sk-(?:ant-|proj-|svcacct-|or-v1-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|AIza[A-Za-z0-9_-]{20,}|xai-[A-Za-z0-9_-]{12,}|npm_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{12,}|AKIA[0-9A-Z]{16})$/;

// Linear-time token & header scrubbers (no nested quantifiers)
const SECRET_TOKEN_RE =
  /\b(?:sk-(?:ant-|proj-|svcacct-|or-v1-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|AIza[A-Za-z0-9_-]{20,}|xai-[A-Za-z0-9_-]{12,}|npm_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{12,}|AKIA[0-9A-Z]{16})\b/g;
const AUTH_BEARER_RE = /(\bBearer[ \t]+)[A-Za-z0-9._~+/=-]{8,}/gi;
const AUTH_BASIC_RE = /(\bBasic[ \t]+)[A-Za-z0-9+/=]{8,}/gi;
const AUTH_HEADER_RE =
  /(\b(?:Proxy-)?Authorization[ \t]*:[ \t]*)(?![ \t]*(?:Bearer|Basic)[ \t]+\[REDACTED\])[^\r\n]{4,}/gi;
const COOKIE_HEADER_RE = /(\b(?:Set-)?Cookie[ \t]*:[ \t]*)[^\r\n]+/gi;
const CLI_FLAG_SECRET_RE =
  /((?:^|[\s"'([])--?(?:api[-_]?key|access[-_]?token|refresh[-_]?token|auth[-_]?token|id[-_]?token|session[-_]?token|security[-_]?token|secret[-_]?key|client[-_]?secret|private[-_]?key|token|secret|password|passwd|pwd|bearer|auth|credential|proxy-user|cookie)\b(?:[ \t]*\\[ \t]*\n[ \t]*|[ \t]+|=))(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(?!--)[^\s"';}{)\]]+)/gi;
const CURL_USER_CRED_RE =
  /((?:^|[\s"'([])(?:--user|--proxy-user|--cookie|-[uUb])(?:[ \t]*\\[ \t]*\n[ \t]*|[ \t]+|=))(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(?!--)[^\s"';}{)\]]+)/gi;
const CURL_ATTACHED_USER_RE =
  /((?:^|[\s"'([])(?:-[uU](?![ \t=-])[^\s"';}{)\]]*:[^\s"';}{)\]]+|-b(?![ \t=-])[^\s"';}{)\]]*=[^\s"';}{)\]]+))/g;
const SERIALIZED_FLAG_ARG_RE =
  /(["']--?(?:api[-_]?key|access[-_]?token|refresh[-_]?token|auth[-_]?token|id[-_]?token|session[-_]?token|security[-_]?token|secret[-_]?key|client[-_]?secret|private[-_]?key|token|secret|password|passwd|pwd|bearer|auth|credential|proxy-user|cookie|user|u|U|b)["']\s*,\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/gi;
const PEM_MARKER_RE = /-----(BEGIN|END) [A-Z0-9 ]{0,48}PRIVATE KEY(?: BLOCK)?-----/g;
const YAML_SECRET_KEY_LINE_RE =
  /^([ \t]*(?:-[ \t]+)?["']?(?!has[_-]?auth(?:["']?[ \t]*:))[A-Za-z0-9_.-]{0,48}(?:api[_-]?keys?|access[_-]?tokens?|refresh[_-]?tokens?|auth[_-]?tokens?|id[_-]?tokens?|session[_-]?tokens?|security[_-]?tokens?|secret[_-]?access[_-]?keys?|access[_-]?keys?(?:[_-]?id)?|secret[_-]?keys?|client[_-]?secrets?|private[_-]?keys?|signing[_-]?keys?|signing[_-]?secrets?|webhook[_-]?secrets?|passwords?|passwd|pwd|tokens?|secrets?|credentials?|authorization|_?auth|set[_-]?cookie|cookies?)["']?[ \t]*:)(.*)$/i;
const JSON_SECRET_KEY_COLON_RE =
  /(["'](?!has[_-]?auth["'])[A-Za-z0-9_.-]{0,48}(?:api[_-]?keys?|access[_-]?tokens?|refresh[_-]?tokens?|auth[_-]?tokens?|id[_-]?tokens?|session[_-]?tokens?|security[_-]?tokens?|secret[_-]?access[_-]?keys?|access[_-]?keys?(?:[_-]?id)?|secret[_-]?keys?|client[_-]?secrets?|private[_-]?keys?|signing[_-]?keys?|signing[_-]?secrets?|webhook[_-]?secrets?|passwords?|passwd|pwd|tokens?|secrets?|credentials?|authorization|_?auth|set[_-]?cookie|cookies?)["']\s*:\s*)/gi;
const ENV_LINE_SECRET_ASSIGN_RE =
  /^([ \t]*(?:export[ \t]+|set[ \t]+)?[A-Za-z0-9_.-]{0,48}(?:API[_-]?KEY|ACCESS[_-]?TOKEN|REFRESH[_-]?TOKEN|AUTH[_-]?TOKEN|_?AUTH|ID[_-]?TOKEN|SESSION[_-]?TOKEN|SECURITY[_-]?TOKEN|SECRET[_-]?ACCESS[_-]?KEY|ACCESS[_-]?KEY(?:[_-]?ID)?|SECRET[_-]?KEY|CLIENT[_-]?SECRET|PRIVATE[_-]?KEY|SIGNING[_-]?KEY|SIGNING[_-]?SECRET|WEBHOOK[_-]?SECRET|PASSWORD|PASSWD|PWD|TOKEN|SECRET|CREDENTIAL)[ \t]*=[ \t]*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\r\n]+)/gim;
const INLINE_SECRET_ASSIGN_RE =
  /((?:^|[\s,;({[:'"])[A-Za-z0-9_.-]{0,48}(?:API[_-]?KEY|ACCESS[_-]?TOKEN|REFRESH[_-]?TOKEN|AUTH[_-]?TOKEN|_?AUTH|ID[_-]?TOKEN|SESSION[_-]?TOKEN|SECURITY[_-]?TOKEN|SECRET[_-]?ACCESS[_-]?KEY|ACCESS[_-]?KEY(?:[_-]?ID)?|SECRET[_-]?KEY|CLIENT[_-]?SECRET|PRIVATE[_-]?KEY|SIGNING[_-]?KEY|SIGNING[_-]?SECRET|WEBHOOK[_-]?SECRET|PASSWORD|PASSWD|PWD|TOKEN|SECRET|CREDENTIAL)[ \t]*[=:][ \t]*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s"',;}{)\]]+)/gi;
const QUERY_SECRET_ASSIGN_RE =
  /([?&][A-Za-z0-9_.-]{0,48}(?:API[_-]?KEY|ACCESS[_-]?TOKEN|REFRESH[_-]?TOKEN|AUTH[_-]?TOKEN|_?AUTH|ID[_-]?TOKEN|SESSION[_-]?TOKEN|SECURITY[_-]?TOKEN|SECRET[_-]?ACCESS[_-]?KEY|ACCESS[_-]?KEY(?:[_-]?ID)?|SECRET[_-]?KEY|CLIENT[_-]?SECRET|PRIVATE[_-]?KEY|SIGNING[_-]?KEY|SIGNING[_-]?SECRET|WEBHOOK[_-]?SECRET|PASSWORD|PASSWD|PWD|TOKEN|SECRET|CREDENTIAL)[ \t]*=[ \t]*)(?:[^\s"',;}{)\]#&]+)/gi;
const CAPABILITY_URL_HOST_RE =
  /(?:^|\.)(?:hooks\.slack\.com|discord(?:app)?\.com|webhook\.office\.com|logic\.azure\.com|api\.telegram\.org)$/i;
const CAPABILITY_URL_PATH_RE =
  /^(\/(?:services|workflows|triggers|api(?:\/v\d+)?\/webhooks|webhooks?|hooks?|webhookb2|bot\d+)(?:\/|$)).+$/i;
const MAX_REDACT_INPUT_CHARS = 256 * 1024;
const WIN_DRIVE_PREFIX_RE = /^[A-Za-z]:[\\/]/;

// Strictly O(n) single-pass standalone JWT scrubber (supports short `e30`, >512-char payloads,
// hyphen-prefixed tokens like `session-<JWT>.json`, and dotted suffixes without backtracking).
const STANDALONE_DOT_RUN_RE = /[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*/g;

const MULTI_URL_DELIM_RE = /([,;|])(?=[a-z][a-z0-9+.-]{1,23}:\/\/)/gi;
const SECOND_SCHEME_RE = /[a-z][a-z0-9+.-]{1,23}:\/\//i;

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripTrailingProsePunctuation(rawMatch) {
  let end = rawMatch.length;
  let openParen = 0;
  let closeParen = 0;
  let openBrack = 0;
  let closeBrack = 0;
  let openBrace = 0;
  let closeBrace = 0;
  for (let i = 0; i < rawMatch.length; i++) {
    const ch = rawMatch[i];
    if (ch === '(') openParen++;
    else if (ch === ')') closeParen++;
    else if (ch === '[') openBrack++;
    else if (ch === ']') closeBrack++;
    else if (ch === '{') openBrace++;
    else if (ch === '}') closeBrace++;
  }
  while (end > 0) {
    const last = rawMatch[end - 1];
    if (last === '.' || last === ',' || last === ';' || last === ':' || last === '!' || last === '?' || last === "'") {
      end--;
      continue;
    }
    if (last === ')' && closeParen > openParen) {
      closeParen--;
      end--;
      continue;
    }
    if (last === ']' && closeBrack > openBrack) {
      closeBrack--;
      end--;
      continue;
    }
    if (last === '}' && closeBrace > openBrace) {
      closeBrace--;
      end--;
      continue;
    }
    break;
  }
  return { trimmed: rawMatch.slice(0, end), suffix: rawMatch.slice(end) };
}

/**
 * Redact PEM / OpenPGP private key blocks (multiline or single-line).
 * Fails closed if head truncation cut off the BEGIN marker before an END marker.
 *
 * @param {string} text
 * @returns {string}
 * @feature secret-redaction
 * @boundary Redacts PEM and OpenPGP private key blocks fail-closed, including truncated streams missing a BEGIN marker.
 */
export function redactPemBlocks(text) {
  if (typeof text !== 'string' || !text.includes('PRIVATE KEY')) return String(text ?? '');
  const lines = text.split('\n');
  const out = [];
  let inPem = false;
  for (const line of lines) {
    const startedInPem = inPem;
    PEM_MARKER_RE.lastIndex = 0;
    let pos = 0;
    let lineOut = '';
    let match;
    while ((match = PEM_MARKER_RE.exec(line)) !== null) {
      const isBegin = match[1] === 'BEGIN';
      if (inPem) {
        if (!isBegin) {
          inPem = false;
        }
        pos = match.index + match[0].length;
        continue;
      }
      if (!isBegin) {
        // Fail closed if truncation (256 KiB cap or rolling modal buffer) cut off the BEGIN marker:
        // drop the retained prefix through the unmatched END marker, then keep scanning forward.
        out.length = 0;
        lineOut = '[REDACTED PRIVATE KEY]';
        pos = match.index + match[0].length;
        continue;
      }
      lineOut += line.slice(pos, match.index) + '[REDACTED PRIVATE KEY]';
      inPem = true;
      pos = match.index + match[0].length;
    }

    if (!inPem && pos < line.length) {
      lineOut += line.slice(pos);
    }

    if (startedInPem && !lineOut.trim()) {
      continue;
    }
    out.push(lineOut);
  }
  return out.join('\n');
}

/**
 * Redact JSON secret field values (strings, balanced arrays/objects, and scalar literals)
 * in linear time without backtracking.
 *
 * @param {string} text
 * @param {{ strictMultilineQuoted?: boolean }} [opts]
 * @returns {string}
 * @feature secret-redaction
 * @boundary Redacts JSON secret field values (strings, scalars, arrays, objects) in linear time without regex backtracking.
 */
export function redactJsonSecretValues(text, opts = {}) {
  if (typeof text !== 'string' || !text.includes(':')) return String(text ?? '');
  const strictMultilineQuoted = Boolean(opts?.strictMultilineQuoted);
  JSON_SECRET_KEY_COLON_RE.lastIndex = 0;
  let out = '';
  let cursor = 0;
  /** @type {Record<string, { scannedUpTo: number, nextPos: number }>} */
  const quoteCache = {
    '"': { scannedUpTo: -1, nextPos: -1 },
    "'": { scannedUpTo: -1, nextPos: -1 },
  };
  const findNextUnescapedQuote = (startIdx, quoteCh) => {
    const entry = quoteCache[quoteCh];
    if (entry.scannedUpTo >= startIdx) {
      if (entry.nextPos === -1 || entry.nextPos >= startIdx) {
        return entry.nextPos;
      }
    }
    let scan = startIdx;
    while (scan < text.length) {
      if (text[scan] === '\\' && scan + 1 < text.length) {
        scan += 2;
        continue;
      }
      if (text[scan] === quoteCh) {
        entry.scannedUpTo = scan;
        entry.nextPos = scan;
        return scan;
      }
      scan++;
    }
    entry.scannedUpTo = text.length;
    entry.nextPos = -1;
    return -1;
  };
  let match;
  while ((match = JSON_SECRET_KEY_COLON_RE.exec(text)) !== null) {
    if (match.index < cursor) continue;
    const prefixEnd = match.index + match[0].length;
    if (prefixEnd >= text.length) {
      out += text.slice(cursor);
      cursor = text.length;
      break;
    }
    const ch = text[prefixEnd];
    let valEnd = prefixEnd;
    let replacement = '"[REDACTED]"';
    if (ch === '"' || ch === "'") {
      // Scan quoted string through closing quote on same line; if unclosed at newline,
      // perform an amortized O(n) unbounded forward search for the closing quote so
      // long multiline quoted secrets redact fail-closed without swallowing subsequent log lines.
      valEnd = prefixEnd + 1;
      let closedOnSameLine = false;
      let firstNl = -1;
      while (valEnd < text.length) {
        if (text[valEnd] === '\n') {
          firstNl = valEnd;
          break;
        }
        if (text[valEnd] === '\\' && valEnd + 1 < text.length) {
          valEnd += 2;
          continue;
        }
        if (text[valEnd] === ch) {
          valEnd++;
          closedOnSameLine = true;
          break;
        }
        valEnd++;
      }
      if (!closedOnSameLine && firstNl !== -1) {
        const foundQuote = findNextUnescapedQuote(firstNl + 1, ch);
        if (foundQuote !== -1) {
          const nextCh = foundQuote + 1 < text.length ? text[foundQuote + 1] : '';
          if (strictMultilineQuoted || nextCh === '' || /[\s,}\]);:.!?]/.test(nextCh)) {
            valEnd = foundQuote + 1;
          } else {
            valEnd = firstNl;
          }
        } else {
          // No closing quote anywhere in remainder: fail closed through end of input
          valEnd = text.length;
        }
      }
      replacement = `${ch}[REDACTED]${ch}`;
    } else if (ch === '[' || ch === '{') {
      // Scan balanced container (array/object) or fail-closed through end-of-input if incomplete
      const openCh = ch;
      const closeCh = ch === '[' ? ']' : '}';
      let depth = 0;
      let inStr = null;
      valEnd = prefixEnd;
      while (valEnd < text.length) {
        const cur = text[valEnd];
        if (inStr) {
          if (cur === '\\' && valEnd + 1 < text.length) {
            valEnd += 2;
            continue;
          }
          if (cur === inStr) inStr = null;
        } else if (cur === '"' || cur === "'") {
          inStr = cur;
        } else if (cur === openCh) {
          depth++;
        } else if (cur === closeCh) {
          depth--;
          if (depth === 0) {
            valEnd++;
            break;
          }
        }
        valEnd++;
      }
      replacement = ch === '[' ? '["[REDACTED]"]' : '{"redacted":"[REDACTED]"}';
    } else if (!/[\s,;}\]\r\n]/.test(ch)) {
      // Fail closed on scalars and malformed bare values (e.g. `{"password": example}`)
      while (valEnd < text.length && !/[\s,;}\]\r\n]/.test(text[valEnd])) {
        valEnd++;
      }
      replacement = '"[REDACTED]"';
    } else {
      continue;
    }

    out += text.slice(cursor, prefixEnd) + replacement;
    cursor = valEnd;
    JSON_SECRET_KEY_COLON_RE.lastIndex = cursor;
  }
  if (cursor < text.length) out += text.slice(cursor);
  return out;
}

/**
 * Redact YAML secret key blocks (including indented multiline continuations).
 *
 * @param {string} text
 * @param {{ dropLeadingIndented?: boolean, preserveLines?: boolean }} [opts] `preserveLines` replaces dropped
 *   continuation lines with a `[REDACTED]` placeholder so line numbers stay aligned with the source.
 * @returns {string}
 * @feature secret-redaction
 * @boundary Redacts YAML secret key lines and indented multiline continuation blocks fail-closed.
 */
export function redactYamlSecretBlocks(text, { dropLeadingIndented = false, preserveLines = false } = {}) {
  if (typeof text !== 'string') return String(text ?? '');
  if (!dropLeadingIndented && !text.includes(':')) return text;
  const lines = text.split('\n');
  const out = [];
  let blockIndent = -1;
  let droppingHead = Boolean(dropLeadingIndented);
  for (const line of lines) {
    if (droppingHead) {
      if (line === '[... earlier output truncated ...]') {
        out.push(line);
        continue;
      }
      if (/^[ \t]*$/.test(line) || /^[ \t]+\S/.test(line)) {
        // Drop unclassifiable leading indented continuation lines after head truncation
        continue;
      }
      droppingHead = false;
    }
    if (blockIndent !== -1) {
      if (/^[ \t]*$/.test(line)) {
        if (preserveLines) out.push('');
        continue;
      }
      const curIndent = line.match(/^[ \t]*/)[0].length;
      if (curIndent > blockIndent) {
        if (preserveLines) out.push(`${line.match(/^[ \t]*/)[0]}[REDACTED]`);
        continue;
      }
      blockIndent = -1;
    }
    const trimmedStart = line.trimStart();
    if (trimmedStart.startsWith('{') || trimmedStart.startsWith('[')) {
      out.push(line);
      continue;
    }
    const m = line.match(YAML_SECRET_KEY_LINE_RE);
    if (m) {
      const rest = m[2];
      if (rest.startsWith('//')) {
        out.push(line);
        continue;
      }
      const restTrimmed = rest.trim();
      // Preserve Authorization: Bearer/Basic scheme handling in dedicated header matchers
      if (/\bauthorization[ \t]*:$/i.test(m[1].trim()) && /^(?:Bearer|Basic)[ \t]+/i.test(restTrimmed)) {
        out.push(line);
        continue;
      }
      blockIndent = line.match(/^[ \t]*/)[0].length;
      out.push(`${m[1]} [REDACTED]`);
      continue;
    }
    out.push(line);
  }
  return out.join('\n');
}

/**
 * Redact credentials, non-diagnostic query parameters, webhook capability paths, and fragments from a URL match.
 *
 * @param {string} rawMatch
 * @returns {string}
 * @feature secret-redaction
 * @boundary Redacts URL userinfo credentials, non-diagnostic query parameters, webhook capability paths, and URL fragments.
 */
export function redactUrlMatch(rawMatch) {
  const { trimmed, suffix } = stripTrailingProsePunctuation(rawMatch);
  if (!trimmed) return rawMatch;

  // Handle delimiter-separated URL lists (e.g. `https://a.test,https://u:pw@b.test`) individually
  const firstSchemeSep = trimmed.indexOf('://');
  if (firstSchemeSep !== -1 && SECOND_SCHEME_RE.test(trimmed.slice(firstSchemeSep + 3))) {
    const parts = trimmed.split(MULTI_URL_DELIM_RE);
    if (parts.length > 1) {
      let out = '';
      for (let i = 0; i < parts.length; i++) {
        out += i % 2 === 0 ? redactUrlMatch(parts[i]) : parts[i];
      }
      return out + suffix;
    }
    // Ambiguous concatenated multi-URL token without clean delimiter: fail closed
    return '[REDACTED_URL]' + suffix;
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    // Fail closed if URL cannot be parsed: replace the entire unparseable URL so unescaped '@'
    // passwords or malformed webhook capability paths can never leak.
    return '[REDACTED_URL]' + suffix;
  }

  let changed = false;
  const hasUserinfo = Boolean(parsed.username || parsed.password);
  if (hasUserinfo) {
    changed = true;
  }

  const rebuiltParams = [];
  for (const [k, v] of parsed.searchParams.entries()) {
    const isSafeKey = SAFE_DIAGNOSTIC_QUERY_KEY_RE.test(k);
    if (isSafeKey && !SECRET_VALUE_RE.test(v)) {
      rebuiltParams.push(`${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
    } else if (!v || !/^[A-Za-z0-9_.-]{1,32}$/.test(k) || SECRET_VALUE_RE.test(k)) {
      // Bare opaque query token (e.g. `?opaqueSecret`) or secret-like key: drop the token completely
      changed = true;
      rebuiltParams.push('[REDACTED]');
    } else {
      changed = true;
      rebuiltParams.push(`${encodeURIComponent(k)}=[REDACTED]`);
    }
  }

  let pathnameOut = parsed.pathname;
  let pathRedacted = false;
  if (CAPABILITY_URL_HOST_RE.test(parsed.hostname) && pathnameOut.length > 1) {
    if (parsed.hostname.toLowerCase() === 'api.telegram.org' && /^\/(?:file\/)?bot[^/]+/i.test(pathnameOut)) {
      pathnameOut = pathnameOut.replace(/^(\/(?:file\/)?)bot[^/]+/i, '$1bot[REDACTED]');
      changed = true;
      pathRedacted = true;
    } else if (CAPABILITY_URL_PATH_RE.test(pathnameOut)) {
      pathnameOut = pathnameOut.replace(CAPABILITY_URL_PATH_RE, '$1[REDACTED]');
      changed = true;
      pathRedacted = true;
    }
  }
  if (!pathRedacted && /\/(?:webhooks?|incoming-webhooks?)\/[^/\s]{8,}/i.test(pathnameOut)) {
    pathnameOut = pathnameOut.replace(/(\/(?:webhooks?|incoming-webhooks?)\/).+$/i, '$1[REDACTED]');
    changed = true;
  }

  let hashOut = parsed.hash || '';
  if (hashOut && hashOut.length > 1) {
    // Strip all URL fragments by default so capability/decryption keys in `#...` cannot leak
    changed = true;
    hashOut = '#[REDACTED]';
  }

  if (!changed) return rawMatch;

  const authPrefix = hasUserinfo ? '[REDACTED]@' : '';
  const queryOut = rebuiltParams.length > 0 ? `?${rebuiltParams.join('&')}` : '';
  return `${parsed.protocol}//${authPrefix}${parsed.host}${pathnameOut}${queryOut}${hashOut}${suffix}`;
}

/**
 * Redact standalone JWTs (`eyJ...` 3-part base64url runs) in strict O(n) time.
 *
 * @param {string} text
 * @returns {string}
 * @feature secret-redaction
 * @boundary Redacts standalone three-part base64url JWT tokens in linear time.
 */
export function redactStandaloneJwts(text) {
  if (typeof text !== 'string' || !text.includes('.')) return String(text ?? '');
  return text.replace(STANDALONE_DOT_RUN_RE, (run) => {
    if (!run.includes('.')) return run;
    const parts = run.split('.');
    if (parts.length < 3) return run;
    let changed = false;
    const out = [];
    for (let i = 0; i < parts.length; ) {
      const seg = parts[i];
      let hdrStart = -1;
      if (seg.startsWith('eyJ') && seg.length >= 11) {
        hdrStart = 0;
      } else {
        const dashIdx = seg.indexOf('-eyJ');
        if (dashIdx !== -1 && seg.length - (dashIdx + 1) >= 11) {
          hdrStart = dashIdx + 1;
        }
      }
      if (
        hdrStart !== -1 &&
        i + 2 < parts.length &&
        parts[i + 1].length >= 2 &&
        parts[i + 2].length >= 8
      ) {
        const prefix = hdrStart > 0 ? seg.slice(0, hdrStart) : '';
        out.push(`${prefix}[REDACTED]`);
        i += 3;
        changed = true;
      } else {
        out.push(seg);
        i += 1;
      }
    }
    return changed ? out.join('.') : run;
  });
}

const REDACTED_OR_PLACEHOLDER_ARG_RE =
  /^(?:\[REDACTED[^\]]*\]?|\$\{[A-Za-z_][A-Za-z0-9_]*\}|\$[A-Za-z_][A-Za-z0-9_]*|<[A-Z0-9_.-]{2,48}>|YOUR_[A-Z0-9_]+)$/;

/**
 * Idempotently redact CLI-argument credentials (`--token x`, `--password=x`, `--user a:b`, `-u a:b`,
 * `-b k=v`, and serialized `"--token", "x"` argv pairs) using the shared CLI flag patterns.
 * Values that are already `[REDACTED]` or `${ENV}`/`<PLACEHOLDER>` templates are left untouched.
 *
 * @param {unknown} text
 * @param {{ strictShortFlags?: boolean }} [opts] `strictShortFlags` redacts spaced `-u`/`-U`/`-b`
 *   values only when they look like credentials (`user:pass` / `name=value`), so prose such as
 *   `git push -u origin` survives in documentation.
 * @returns {string}
 * @feature secret-redaction
 * @boundary Redacts credential values that follow secret-bearing CLI flags without touching already-redacted or placeholder values.
 */
export function redactCliArgCredentials(text, opts = {}) {
  if (text === null || text === undefined) return '';
  const strictShortFlags = Boolean(opts.strictShortFlags);
  /** @param {string} raw */
  const isSafeValue = (raw) => {
    const bare = raw.replace(/^(["'])([\s\S]*)\1$/, '$2').trim();
    return REDACTED_OR_PLACEHOLDER_ARG_RE.test(bare);
  };
  /** @param {string} m @param {string} prefix */
  const keepOrRedact = (m, prefix) => {
    const value = m.slice(prefix.length);
    if (isSafeValue(value)) return m;
    return `${prefix}[REDACTED]`;
  };
  return String(text)
    .replace(SERIALIZED_FLAG_ARG_RE, (m, prefix) => {
      const value = m.slice(prefix.length);
      if (isSafeValue(value)) return m;
      if (strictShortFlags) {
        // `["-u", "origin"]`: a short flag value is a credential only in its credential shape.
        const short = /^["']-([uUb])["']/.exec(prefix);
        const bare = value.replace(/^(["'])([\s\S]*)\1$/, '$2');
        if (short && !(short[1] === 'b' ? bare.includes('=') : bare.includes(':'))) return m;
      }
      return `${prefix}"[REDACTED]"`;
    })
    .replace(CURL_USER_CRED_RE, (m, prefix) => {
      const value = m.slice(prefix.length);
      if (isSafeValue(value)) return m;
      if (strictShortFlags) {
        const short = /(?:^|[\s"'([])-([uUb])(?:[ \t]|\\|=)/.exec(prefix);
        const bare = value.replace(/^(["'])([\s\S]*)\1$/, '$2');
        if (short && !(short[1] === 'b' ? bare.includes('=') : bare.includes(':'))) return m;
      }
      return `${prefix}[REDACTED]`;
    })
    .replace(CURL_ATTACHED_USER_RE, (m) => {
      const flagIdx = m.search(/-[uUb]/);
      if (flagIdx >= 0 && isSafeValue(m.slice(flagIdx + 2))) return m;
      return flagIdx >= 0 ? `${m.slice(0, flagIdx + 2)}[REDACTED]` : '[REDACTED]';
    })
    .replace(CLI_FLAG_SECRET_RE, keepOrRedact);
}

/** Home directory spellings (both slash styles), longest first. */
function homeCandidates(homeDir) {
  const homes = new Set();
  for (const candidate of [homeDir, os.homedir(), process.env.USERPROFILE, process.env.HOME]) {
    if (typeof candidate === 'string' && candidate.trim().length > 1) {
      const clean = candidate.trim().replace(/[\\/]+$/, '');
      if (clean.length > 1) {
        homes.add(clean);
        homes.add(clean.replace(/\\/g, '/'));
        homes.add(clean.replace(/\//g, '\\'));
        // Fix hints single-quote paths for POSIX shells, which spells a `'` in the path as `'\''` (#652).
        if (clean.includes("'")) homes.add(clean.replace(/'/g, "'\\''"));
      }
    }
  }
  return [...homes].sort((a, b) => b.length - a.length);
}

const homeFlags = (home) => (IS_WIN || WIN_DRIVE_PREFIX_RE.test(home) ? 'gi' : 'g');

/** Replace every intact home directory path with `~`. */
function redactHomePaths(text, homeDir) {
  let out = text;
  for (const h of homeCandidates(homeDir)) {
    // A box-drawing character or an ellipsis ends a path too: panels print them right after it.
    const re = new RegExp(escapeRegExp(h) + '(?=[\\\\/\\s"\'`)|,;:\\u2026\\u2500-\\u257f]|\\.\\.\\.|$)', homeFlags(h));
    out = out.replace(re, '~');
  }
  return out;
}

/**
 * A TUI backdrop row with home paths shortened to `~` and its borders on their original columns.
 * Rows without a home path are returned untouched, colors included.
 *
 * @param {string} row
 * @returns {string}
 */
export function redactBackdropRow(row) {
  const plain = stripAnsi(row);
  const redacted = redactClippedHomePaths(redactHomePaths(plain));
  return redacted === plain ? row : realignRedactedRows(plain, redacted);
}

// Fewer leftover characters than this cannot be told apart from ordinary text.
const MIN_CLIPPED_NAME_CHARS = 3;

/**
 * Redact what is left of a home path in screen text that was already clipped: the tail of the path
 * right after an overlay's edge (its start is covered), or its head right before an ellipsis or edge
 * (truncation cut it inside the username). ASCII icon mode draws those as `.`, `+` and `#`.
 *
 * @param {string} text ANSI-free screen text
 * @returns {string}
 * @feature secret-redaction
 * @boundary Screen captures only; matches fragments of the current home directory next to a clip edge.
 */
export function redactClippedHomePaths(text) {
  let out = String(text ?? '');
  for (const h of homeCandidates()) {
    const nameStart = Math.max(h.lastIndexOf('/'), h.lastIndexOf('\\')) + 1;
    // A tail holding a separator is unmistakably a path; a bare piece of the username may be an
    // ordinary word, so it also needs a path separator or an ellipsis after it.
    const paths = [];
    const names = [];
    for (let cut = 1; cut <= h.length - MIN_CLIPPED_NAME_CHARS; cut += 1) {
      (cut < nameStart ? paths : names).push(escapeRegExp(h.slice(cut)));
    }
    const heads = [];
    for (let end = h.length; end > nameStart; end -= 1) heads.push(escapeRegExp(h.slice(0, end)));
    const flags = homeFlags(h);
    // A `.` is an ASCII ellipsis only when no name continues after it (`j.doe` is not a clip).
    const dot = '\\.(?![A-Za-z0-9_-])';
    const left = '([│┃║|+#] *|…|\\.\\.\\.)';
    if (paths.length) {
      out = out.replace(new RegExp(`${left}(?:${paths.join('|')})(?=[\\\\/\\s…+#│┃║|]|${dot}|$)`, flags), '$1~');
    }
    if (names.length) {
      out = out.replace(new RegExp(`${left}(?:${names.join('|')})(?=[\\\\/…]|${dot})`, flags), '$1~');
    }
    if (heads.length) {
      out = out.replace(new RegExp(`(?:${heads.join('|')})(?=[…+#]|${dot}| *[│┃║|])`, flags), '~');
    }
  }
  return out;
}

const BOX_VERTICAL_SPLIT_RE = /([│┃║|])/;

// ASCII only, so a marker's string length is its display width. Chained redactors can emit `[REDACTED]]`.
const REDACTION_MARKER_RE = /\[REDACTED[A-Z_ ]*\]+/g;

/** Shorten redaction markers (last first) by up to `overflow` columns; each keeps at least one column. */
function shrinkRedactionMarkers(text, overflow) {
  const markers = [...text.matchAll(REDACTION_MARKER_RE)];
  let out = text;
  let left = overflow;
  for (let i = markers.length - 1; i >= 0 && left > 0; i -= 1) {
    const marker = markers[i][0];
    const newLen = Math.max(1, marker.length - left);
    const short = newLen >= 3 ? `[${marker.slice(1, newLen - 1)}]` : '*'.repeat(newLen);
    out = out.slice(0, markers[i].index) + short + out.slice(markers[i].index + marker.length);
    left -= marker.length - newLen;
  }
  return out;
}

/**
 * Fit ANSI-free `text` to exactly `width` columns: pad with spaces, or drop trailing padding, then
 * shorten the redaction markers, and only then cut text.
 */
function fitPlainCell(text, width) {
  let out = text;
  let w = visibleLength(out);
  if (w < width) return out + ' '.repeat(width - w);
  while (w > width && out.endsWith(' ')) {
    out = out.slice(0, -1);
    w -= 1;
  }
  if (w > width) {
    out = shrinkRedactionMarkers(out, w - width);
    w = visibleLength(out);
  }
  return w > width ? sliceVisible(out, 0, width, { plain: true }) : out;
}

/**
 * Redaction runs after the TUI padded every row to `cols`, so shortening a home path (or widening a
 * secret to `[REDACTED]`) shifts every box border to its right (#364). Restore each changed cell to
 * its pre-redaction display width so borders stay on their original columns. Only spaces are added and
 * only already-redacted text is shortened or truncated, so nothing redacted can reappear.
 *
 * @param {string} originalPlain ANSI-free frame before redaction
 * @param {string} scrubbedPlain the same frame after redaction
 * @returns {string}
 */
export function realignRedactedRows(originalPlain, scrubbedPlain) {
  const scrubbed = String(scrubbedPlain ?? '');
  const origLines = String(originalPlain ?? '').split('\n');
  const outLines = scrubbed.split('\n');
  // A multiline redaction (e.g. a PEM block) changed the row count: rows no longer correspond.
  if (origLines.length !== outLines.length) return scrubbed;

  for (let i = 0; i < outLines.length; i += 1) {
    const orig = origLines[i];
    if (outLines[i] === orig) continue;
    const origCells = orig.split(BOX_VERTICAL_SPLIT_RE);
    const cells = outLines[i].split(BOX_VERTICAL_SPLIT_RE);
    if (cells.length === origCells.length) {
      // Even indexes are cell contents; odd indexes are the border characters themselves.
      for (let c = 0; c < cells.length; c += 2) {
        cells[c] = fitPlainCell(cells[c], visibleLength(origCells[c]));
      }
      outLines[i] = cells.join('');
      continue;
    }
    // Redaction consumed or introduced a border character: keep the final border on its column.
    const targetW = visibleLength(orig);
    const lastIsBorder = cells.length >= 3 && cells[cells.length - 1].trim() === '';
    if (lastIsBorder) {
      const tail = cells.slice(-2).join('');
      const head = cells.slice(0, -2).join('');
      outLines[i] = fitPlainCell(head, Math.max(0, targetW - visibleLength(tail))) + tail;
    } else {
      outLines[i] = fitPlainCell(outLines[i], targetW);
    }
  }
  return outLines.join('\n');
}

/**
 * Single-pass redaction pipeline: strips ANSI escape sequences & control characters,
 * replaces home directory prefixes with `~`, and redacts PEM private keys, JSON/YAML
 * secret fields, URL credentials/query tokens/webhooks, API keys, bearer/basic/cookie
 * headers, CLI secret flags, inline/env/query secrets, and standalone JWTs.
 *
 * @param {unknown} text
 * @param {string | { homeDir?: string, truncatedHead?: boolean }} [homeDirOrOpts]
 * @returns {string}
 * @feature secret-redaction
 * @boundary Runs the full single-pass redaction pipeline stripping ANSI/control chars, home paths, PEM keys, JSON/YAML secrets, URLs, API tokens, auth headers, CLI flags, and JWTs.
 */
export function redactSensitiveOutput(text, homeDirOrOpts = {}) {
  if (text === null || text === undefined) return '';
  const homeDir =
    typeof homeDirOrOpts === 'string'
      ? homeDirOrOpts
      : typeof homeDirOrOpts?.homeDir === 'string'
        ? homeDirOrOpts.homeDir
        : undefined;

  const truncatedHead = Boolean(typeof homeDirOrOpts === 'object' && homeDirOrOpts?.truncatedHead);
  let rawText = String(text);
  let wasHeadTruncated = truncatedHead;
  if (rawText.length > MAX_REDACT_INPUT_CHARS) {
    wasHeadTruncated = true;
    // Discard any partial first line at the truncation boundary so split credentials cannot survive without their key/header prefix
    const tail = rawText.slice(-MAX_REDACT_INPUT_CHARS);
    const firstNl = tail.indexOf('\n');
    rawText =
      firstNl !== -1
        ? '[... earlier output truncated ...]\n' + tail.slice(firstNl + 1)
        : '[... oversized single-line output truncated ...]';
  }

  let out = stripAnsi(rawText)
    .replace(ANSI_EXTRA_OSC_RE, '')
    .replace(ANSI_EXTRA_CSI_RE, '')
    .replace(ANSI_EXTRA_ESC_RE, '')
    .replace(/\r\n?/g, '\n')
    .replace(C0_CONTROL_RE, '');

  out = redactHomePaths(out, homeDir);

  out = redactPemBlocks(out);
  // Redact JSON sensitive fields (strings, scalars, arrays, objects, and incomplete values) BEFORE YAML pass
  out = redactJsonSecretValues(out);
  out = redactYamlSecretBlocks(out, { dropLeadingIndented: wasHeadTruncated });
  out = out.replace(URL_CANDIDATE_RE, redactUrlMatch);
  out = out
    .replace(SECRET_TOKEN_RE, '[REDACTED]')
    .replace(AUTH_BEARER_RE, '$1[REDACTED]')
    .replace(AUTH_BASIC_RE, '$1[REDACTED]')
    .replace(AUTH_HEADER_RE, '$1[REDACTED]')
    .replace(COOKIE_HEADER_RE, '$1[REDACTED]')
    .replace(ENV_LINE_SECRET_ASSIGN_RE, '$1[REDACTED]')
    .replace(SERIALIZED_FLAG_ARG_RE, '$1"[REDACTED]"')
    .replace(CURL_USER_CRED_RE, '$1[REDACTED]')
    .replace(CURL_ATTACHED_USER_RE, (m) => {
      const flagIdx = m.search(/-[uUb]/);
      return flagIdx >= 0 ? `${m.slice(0, flagIdx + 2)}[REDACTED]` : '[REDACTED]';
    })
    .replace(CLI_FLAG_SECRET_RE, '$1[REDACTED]')
    .replace(INLINE_SECRET_ASSIGN_RE, '$1[REDACTED]')
    .replace(QUERY_SECRET_ASSIGN_RE, '$1[REDACTED]');
  out = redactStandaloneJwts(out);

  return out;
}

/**
 * Single-pass string secret redaction helper (returns `''` for empty/non-string input).
 *
 * @param {string} text
 * @param {string | { homeDir?: string, truncatedHead?: boolean }} [opts]
 * @returns {string}
 * @feature secret-redaction
 * @boundary Applies single-pass secret redaction to arbitrary diagnostic or log text before display or export.
 */
export function redactSecretsText(text, opts = {}) {
  if (typeof text !== 'string' || !text) return '';
  return redactSensitiveOutput(text, opts);
}
