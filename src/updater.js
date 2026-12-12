import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { IS_WIN, normalizeFsPath } from './platform.js';
import { writeFileAtomic } from './fs-safe.js';
import { sanitizeText, stripAnsi } from './text.js';
import { registerForceExitHook } from './runtime-lifecycle.js';
import { killSurvivingProcessGroup, terminateChildProcess } from './subprocess.js';
import {
  getEnvCaseInsensitive,
  collectNormalizedWinDirSet,
  isDirInExcludedSet,
  resolveTrustedWindowsSystemExecutable,
  resolveWindowsTaskkillExe,
} from './win-system-exe.js';

export { resolveWindowsTaskkillExe };

const activeStreamingChildren = new Set();

/**
 * Synchronously force-kill every active `runStreamingCommand` child process / detached process group.
 * Called on force-exit so live detached children trapping SIGTERM cannot survive and continue mutating state,
 * without ever signaling an already-reaped PID/PGID after leader exit.
 */
export function forceKillActiveStreamingProcesses() {
  let killed = 0;
  for (const entry of Array.from(activeStreamingChildren)) {
    const { child, detached } = entry;
    if (entry.killEscalationTimer) {
      clearTimeout(entry.killEscalationTimer);
      entry.killEscalationTimer = null;
    }
    activeStreamingChildren.delete(entry);
    if (!child || !child.pid) continue;
    const leaderExited =
      Boolean(entry.leaderExited) ||
      typeof child.exitCode === 'number' ||
      typeof child.signalCode === 'string';
    if (leaderExited) {
      try { child.stdout?.destroy(); } catch {}
      try { child.stderr?.destroy(); } catch {}
      continue;
    }
    killed += 1;
    terminateChildProcess(child, { isWin: IS_WIN, sync: true, detached });
  }
  return killed;
}

registerForceExitHook(forceKillActiveStreamingProcesses);

/**
 * Kill a child process and its entire process tree cleanly (Windows taskkill /T /F, Linux/macOS process group -pid).
 *
 * @feature subprocess
 * @boundary Terminates active streaming child processes and their process trees cleanly via taskkill /T /F on Windows or process-group signals on POSIX.
 */
export function killProcessTree(child) {
  terminateChildProcess(child, { isWin: IS_WIN, graceMs: 1500 });
}

const SHIM_REL_SCRIPT_PATTERN = '([\\\\/]?[^"\\r\\n%<>|&^]+\\.(?:cjs|mjs|js))';
// Standard modern npm/yarn/pnpm cmd-shim (complete file, no arbitrary env mutations or branching)
const MODERN_CMD_SHIM_RE = new RegExp(
  '^' +
    '(?:@?ECHO\\s+off\\n)?' +
    '(?:@?GOTO\\s+start\\n:find_dp0\\nSET\\s+"?dp0=%~dp0"?\\nEXIT\\s+/b\\n:start\\n)?' +
    '(?:@?SETLOCAL\\n)?' +
    '(?:CALL\\s+:find_dp0\\n|SET\\s+"?dp0=%~dp0"?\\n)?' +
    'IF\\s+EXIST\\s+"%dp0%[\\\\/]node\\.exe"\\s*\\(\\n' +
    'SET\\s+"?_prog=%dp0%[\\\\/]node\\.exe"?\\n' +
    '\\)\\s*ELSE\\s*\\(\\n' +
    'SET\\s+"?_prog=node"?\\n' +
    '(?:@?SET\\s+"?PATHEXT=%PATHEXT:;\\.JS;=;%"?\\n)?' +
    '\\)\\n' +
    '(?:endLocal\\s*&\\s*goto\\s+#_undefined_#\\s+2>NUL\\s*\\|\\|\\s*title\\s+%COMSPEC%\\s*&\\s*)?' +
    '"%_prog%"\\s+"%(~dp0|dp0%)' +
    SHIM_REL_SCRIPT_PATTERN +
    '"\\s+%\\*$',
  'i'
);
// Classic npm/yarn v1 cmd-shim (both branches must invoke the exact same script)
const CLASSIC_CMD_SHIM_RE = new RegExp(
  '^' +
    '(?:@?ECHO\\s+off\\n)?' +
    '@?IF\\s+EXIST\\s+"%~dp0[\\\\/]node\\.exe"\\s*\\(\\n' +
    '"%~dp0[\\\\/]node\\.exe"\\s+"%~dp0' +
    SHIM_REL_SCRIPT_PATTERN +
    '"\\s+%\\*\\n' +
    '\\)\\s*ELSE\\s*\\(\\n' +
    '(?:@?SETLOCAL\\n)?' +
    '(?:@?SET\\s+"?PATHEXT=%PATHEXT:;\\.JS;=;%"?\\n)?' +
    'node(?:\\.exe)?\\s+"%~dp0' +
    SHIM_REL_SCRIPT_PATTERN +
    '"\\s+%\\*\\n' +
    '\\)$',
  'i'
);
// Minimal direct 1-3 line Node shim (`@ECHO off` + `node "%~dp0\...\cli.js" %*`)
const DIRECT_NODE_SHIM_RE = new RegExp(
  '^(?:@?ECHO\\s+off\\n)?(?:@?SETLOCAL\\n)?(?:node(?:\\.exe)?|"%~dp0[\\\\/]node\\.exe")\\s+"%~dp0' +
    SHIM_REL_SCRIPT_PATTERN +
    '"\\s+%\\*$',
  'i'
);
const CMD_BATCH_UNSAFE_CONTROL_RE = /[\0\r\n]/;

function extractStandardNodeShimRelativeScript(content) {
  if (typeof content !== 'string') return null;
  const lines = content
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0 || lines.length > 24) return null;
  const normalized = lines.join('\n');

  const modernMatch = normalized.match(MODERN_CMD_SHIM_RE);
  if (modernMatch) {
    const dp0Token = modernMatch[1].toLowerCase();
    // Require `SET dp0=%~dp0` whenever `%dp0%` is referenced in the final invocation
    if (dp0Token === 'dp0%' && !/^SET\s+"?dp0=%~dp0"?$/im.test(normalized)) {
      return null;
    }
    return modernMatch[2];
  }

  const classicMatch = normalized.match(CLASSIC_CMD_SHIM_RE);
  if (classicMatch) {
    if (classicMatch[1].toLowerCase() !== classicMatch[2].toLowerCase()) return null;
    return classicMatch[1];
  }

  const directMatch = normalized.match(DIRECT_NODE_SHIM_RE);
  if (directMatch) {
    return directMatch[1];
  }

  return null;
}

/**
 * Inspect a Windows `.cmd`/`.bat` shim to see if the entire file matches a standard known
 * npm/pnpm/yarn Node shim template pointing at a `.js`/`.mjs`/`.cjs` script via `%~dp0`/`%dp0%`
 * (with no custom `SET` env mutations, branching, or extra commands). Returns the verified
 * script path on disk, or `null` for any unrecognized/customized wrapper.
 * Uses a single open file descriptor (`openSync` + `fstatSync` + `readSync`) to avoid TOCTOU races.
 */
export function resolveWindowsNpmNodeShim(batchPath, fsOps = fs, opts = {}) {
  if (!batchPath || typeof batchPath !== 'string') return null;
  let fd = null;
  try {
    let content;
    if (
      typeof fsOps.openSync === 'function' &&
      typeof fsOps.fstatSync === 'function' &&
      typeof fsOps.readSync === 'function' &&
      typeof fsOps.closeSync === 'function'
    ) {
      fd = fsOps.openSync(batchPath, 'r');
      const st = fsOps.fstatSync(fd);
      if (!st.isFile() || st.size > 16384) return null;
      const buf = Buffer.alloc(16385);
      const n = fsOps.readSync(fd, buf, 0, buf.length, 0);
      if (n > 16384) return null;
      content = buf.toString('utf8', 0, n);
    } else {
      content = fsOps.readFileSync(batchPath, 'utf8');
      if (typeof content !== 'string' || Buffer.byteLength(content, 'utf8') > 16384) return null;
    }
    const rawRel = extractStandardNodeShimRelativeScript(content);
    if (!rawRel || rawRel.includes('\0') || /^[A-Za-z]:/.test(rawRel) || /^[\\/]{2}/.test(rawRel)) {
      return null;
    }
    const pathMod = /^[A-Za-z]:[\\/]/.test(batchPath) || batchPath.includes('\\') ? path.win32 : path;
    const baseDir =
      typeof opts?.baseDir === 'string' && opts.baseDir.trim()
        ? opts.baseDir.trim()
        : pathMod.dirname(batchPath);
    const normalizedRel = rawRel.replace(/^[\\/]+/, '').replace(/[\\/]+/g, pathMod.sep);
    const scriptPath = pathMod.resolve(baseDir, normalizedRel);
    if (fsOps.statSync(scriptPath).isFile()) {
      return scriptPath;
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { fsOps.closeSync(fd); } catch {}
    }
  }
}

const WIN_DRIVE_ABS_RE = /^[A-Za-z]:[\\/]/;
const WIN_UNC_ABS_RE = /^(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+/;

function isAbsolutePathDir(dir) {
  return WIN_DRIVE_ABS_RE.test(dir) || WIN_UNC_ABS_RE.test(dir);
}

function joinWinDir(dir, file) {
  return path.win32.join(dir, file);
}

export function resolveWindowsCmdExe(opts = {}) {
  return resolveTrustedWindowsSystemExecutable('System32\\cmd.exe', opts);
}

/**
 * Resolve a trusted absolute path to Windows PowerShell 5.1 (`System32\WindowsPowerShell\v1.0\powershell.exe`),
 * using the same validated `<Drive>:\Windows` root and CWD exclusion checks as `resolveWindowsCmdExe`.
 */
export function resolveWindowsPowerShellExe(opts = {}) {
  return resolveTrustedWindowsSystemExecutable('System32\\WindowsPowerShell\\v1.0\\powershell.exe', opts);
}

/**
 * Resolve a command on Windows PATH to its exact matched absolute executable (.exe/.com)
 * or batch shim (.cmd/.bat), explicitly excluding CWD (including forward-slash and NTFS
 * junction/realpath aliases) so CreateProcess cannot pick a malicious executable in CWD.
 */
export function resolveWindowsCommand(cmd, opts = {}) {
  const isWin = opts.platform ? opts.platform === 'win32' : IS_WIN;
  if (!isWin || !cmd) return { path: cmd, isBatch: false };
  const fsOps = opts.fs || fs;
  const env = opts.env || process.env;
  const cwdDirs = [opts.processCwd ?? process.cwd(), opts.cwd].filter(Boolean);
  const excludedDirs = collectNormalizedWinDirSet(cwdDirs, fsOps);
  const lower = cmd.toLowerCase();

  // Explicit path with directory separator
  if (cmd.includes('\\') || cmd.includes('/')) {
    if (lower.endsWith('.cmd') || lower.endsWith('.bat')) return { path: cmd, isBatch: true };
    if (lower.endsWith('.exe') || lower.endsWith('.com')) return { path: cmd, isBatch: false };
    try {
      if (fsOps.statSync(cmd).isFile()) return { path: cmd, isBatch: false };
    } catch {}
    for (const ext of ['.exe', '.com', '.cmd', '.bat']) {
      const cand = cmd + ext;
      try {
        if (fsOps.statSync(cand).isFile()) {
          return { path: cand, isBatch: ext === '.cmd' || ext === '.bat' };
        }
      } catch {}
    }
    return { path: cmd, isBatch: false };
  }

  // Bare command name: walk absolute PATH directories excluding CWD and return the exact matched path.
  const hasExplicitExt =
    lower.endsWith('.exe') || lower.endsWith('.com') || lower.endsWith('.cmd') || lower.endsWith('.bat');
  const exts = hasExplicitExt ? [''] : ['.exe', '.com', '.cmd', '.bat'];
  const pathEnv = String(getEnvCaseInsensitive(env, 'PATH') || '');
  const dirs = pathEnv.split(';').filter(Boolean);

  for (const rawDir of dirs) {
    const dir = rawDir.trim().replace(/^"|"$/g, '');
    if (!dir || !isAbsolutePathDir(dir)) continue;
    if (isDirInExcludedSet(dir, excludedDirs, fsOps)) continue;
    for (const ext of exts) {
      const cand = joinWinDir(dir, cmd + ext);
      try {
        if (fsOps.statSync(cand).isFile()) {
          const isBatch = hasExplicitExt
            ? lower.endsWith('.cmd') || lower.endsWith('.bat')
            : ext === '.cmd' || ext === '.bat';
          return { path: cand, isBatch };
        }
      } catch {}
    }
  }

  // Never fall back to a bare command name if a same-named binary exists in CWD.
  for (const cwdDir of cwdDirs) {
    for (const ext of exts) {
      const shadowed = joinWinDir(cwdDir, cmd + ext);
      try {
        if (fsOps.statSync(shadowed).isFile()) {
          return { path: null, isBatch: false, blockedCwdShadow: true };
        }
      } catch {}
    }
  }

  return {
    path: cmd,
    isBatch: lower.endsWith('.cmd') || lower.endsWith('.bat'),
  };
}

/**
 * Safely quote a Windows cmd.exe batch invocation so metacharacters (&, |, %, ^, spaces)
 * cannot split commands. Used ONLY when spawning an actual .cmd/.bat shim.
 */
export function buildSafeCmdBatchArgs(batchPath, args = []) {
  const quoteArg = (a) => {
    const s = String(a);
    if (CMD_BATCH_UNSAFE_CONTROL_RE.test(s)) {
      throw new Error('Refused to pass NUL or newline characters to a Windows batch invocation');
    }
    // Double-quote every argument and escape embedded double quotes and % expansion
    const safe = s.replace(/"/g, '""').replace(/%/g, '%%');
    return `"${safe}"`;
  };
  const cmdLine = [quoteArg(batchPath), ...args.map(quoteArg)].join(' ');
  return ['/d', '/s', '/c', `"${cmdLine}"`];
}

const PIPEFAIL_PREFIX_RE = /^\s*set\s+(?:-[a-zA-Z]*o\s+pipefail|-o\s+pipefail)\b/;

/**
 * Prefix a Bash script with `set -o pipefail;` (idempotent) so failing upstream commands
 * in pipelines like `curl -fsSL ... | bash` never report exit 0 on empty stdin.
 */
export function wrapBashPipefail(script) {
  if (typeof script !== 'string' || !script.trim()) return script;
  if (PIPEFAIL_PREFIX_RE.test(script)) return script;
  return `set -o pipefail; ${script}`;
}

/**
 * Parse only Bash's leading option flags starting at `startIdx`, stopping at `--`, `-`,
 * or the first non-option operand (script file or `-c` command string).
 * Returns the index of the `-c` command string if `-c` was seen in leading options, else -1.
 */
function findBashCommandStringIndex(args, startIdx = 0) {
  let sawC = false;
  let i = startIdx;
  while (i < args.length) {
    const tok = String(args[i]);
    if (tok === '--' || tok === '-') {
      i++;
      return sawC && i < args.length ? i : -1;
    }
    if (tok.startsWith('--')) {
      if (tok === '--rcfile' || tok === '--init-file') {
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }
    if (/^[-+][a-zA-Z]+$/.test(tok)) {
      const flags = tok.slice(1);
      if (tok[0] === '-' && flags.includes('c')) {
        sawC = true;
      }
      const takesArgCount = (flags.match(/[oO]/g) || []).length;
      i += 1 + takesArgCount;
      continue;
    }
    // First non-option operand: if `-c` was seen, this is the command string;
    // otherwise it's a script file path (stop parsing options here).
    return sawC ? i : -1;
  }
  return -1;
}

/**
 * Enforce `set -o pipefail;` on outer Bash `-c`/`-lc` invocations (both direct `bash`
 * commands and `wsl.exe ... -- bash -lc ...` commands).
 */
export function enforceBashPipefail(cmd, args = []) {
  if (!cmd || !Array.isArray(args) || args.length === 0) {
    return { cmd, args };
  }
  const base = path.basename(String(cmd)).toLowerCase();
  const nextArgs = [...args];

  if (base === 'bash' || base === 'bash.exe') {
    const scriptIdx = findBashCommandStringIndex(nextArgs, 0);
    if (scriptIdx !== -1) {
      nextArgs[scriptIdx] = wrapBashPipefail(nextArgs[scriptIdx]);
    }
    return { cmd, args: nextArgs };
  }

  if (base === 'wsl' || base === 'wsl.exe') {
    const optsWithValue = new Set(['-d', '--distribution', '-u', '--user', '--cd', '--shell-type']);
    let cmdIdx = -1;
    for (let i = 0; i < nextArgs.length; i++) {
      const tok = String(nextArgs[i]);
      if (tok === '--') {
        cmdIdx = i + 1;
        break;
      }
      if (optsWithValue.has(tok)) {
        i++;
        continue;
      }
      if (tok === '-e' || tok === '--exec') {
        cmdIdx = i + 1;
        break;
      }
      if (tok.startsWith('-')) continue;
      cmdIdx = i;
      break;
    }
    if (cmdIdx !== -1 && cmdIdx < nextArgs.length - 1) {
      const innerBase = path.basename(String(nextArgs[cmdIdx])).toLowerCase();
      if (innerBase === 'bash') {
        const scriptIdx = findBashCommandStringIndex(nextArgs, cmdIdx + 1);
        if (scriptIdx !== -1) {
          nextArgs[scriptIdx] = wrapBashPipefail(nextArgs[scriptIdx]);
        }
      }
    }
    return { cmd, args: nextArgs };
  }

  return { cmd, args };
}

const SENSITIVE_ARG_FLAG_RE =
  /^--?(?:api[-_]?key|access[-_]?token|refresh[-_]?token|auth[-_]?token|id[-_]?token|session[-_]?token|security[-_]?token|secret[-_]?key|client[-_]?secret|private[-_]?key|token|secret|password|passwd|pwd|bearer|auth|credential|proxy-user|cookie|user|u|U|b)$/;
const SENSITIVE_ARG_KV_RE =
  /^(--?(?:api[-_]?key|access[-_]?token|refresh[-_]?token|auth[-_]?token|id[-_]?token|session[-_]?token|security[-_]?token|secret[-_]?key|client[-_]?secret|private[-_]?key|token|secret|password|passwd|pwd|bearer|auth|credential|proxy-user|cookie|user|u|U|b)=).+$/;
const SENSITIVE_ATTACHED_USER_ARG_RE = /^(?:(-[uU])[^=\s].*:.*|(-b)[^=\s].*=.*)$/;
const SENSITIVE_HEADER_ARG_RE =
  /^((?:(?:proxy-)?authorization|(?:set-)?cookie|[a-z0-9_.-]*(?:api[_-]?key|token|secret|auth|password))\s*:\s*).+$/i;

export function formatRedactedCommandForLog(cmd, args = []) {
  const safeArgs = [];
  let redactNext = false;
  let headerNext = false;
  for (const raw of Array.isArray(args) ? args : []) {
    const arg = String(raw ?? '');
    if (redactNext) {
      safeArgs.push('[REDACTED]');
      redactNext = false;
      continue;
    }
    if (headerNext) {
      headerNext = false;
      safeArgs.push(
        SENSITIVE_HEADER_ARG_RE.test(arg) ? arg.replace(SENSITIVE_HEADER_ARG_RE, '$1[REDACTED]') : arg
      );
      continue;
    }
    if (SENSITIVE_ARG_FLAG_RE.test(arg)) {
      safeArgs.push(arg);
      redactNext = true;
      continue;
    }
    if (arg === '-H' || arg === '--header') {
      safeArgs.push(arg);
      headerNext = true;
      continue;
    }
    if (/^--header=/i.test(arg)) {
      const val = arg.slice(9);
      safeArgs.push(
        SENSITIVE_HEADER_ARG_RE.test(val)
          ? `--header=${val.replace(SENSITIVE_HEADER_ARG_RE, '$1[REDACTED]')}`
          : arg
      );
      continue;
    }
    if (arg.startsWith('-H') && arg.length > 2) {
      const val = arg.slice(2);
      safeArgs.push(
        SENSITIVE_HEADER_ARG_RE.test(val)
          ? `-H${val.replace(SENSITIVE_HEADER_ARG_RE, '$1[REDACTED]')}`
          : arg
      );
      continue;
    }
    if (SENSITIVE_ARG_KV_RE.test(arg)) {
      safeArgs.push(arg.replace(SENSITIVE_ARG_KV_RE, '$1[REDACTED]'));
      continue;
    }
    if (SENSITIVE_ATTACHED_USER_ARG_RE.test(arg)) {
      safeArgs.push(arg.replace(SENSITIVE_ATTACHED_USER_ARG_RE, (_, f1, f2) => `${f1 || f2}[REDACTED]`));
      continue;
    }
    safeArgs.push(arg);
  }
  return safeArgs.length > 0 ? `$ ${cmd} ${safeArgs.join(' ')}` : `$ ${cmd}`;
}

const INCOMPLETE_ANSI_TAIL_RE = /\x1b(?:\[[0-9;?]*[ -/]*|\][^\x07\x1b]*)?$/;

function stripIncompleteAnsiTail(str) {
  return str.replace(INCOMPLETE_ANSI_TAIL_RE, '');
}

function hasVisibleStreamText(str) {
  return sanitizeText(str).trim().length > 0;
}

/** Max chars retained per unterminated stream line (#270). */
export const MAX_STREAM_LINE_CHARS = 64 * 1024;
const STREAM_LINE_TRUNCATED_SUFFIX = ' … [line truncated]';

/**
 * Create a per-stream (`stdout` / `stderr`) chunk parser for streaming child process output.
 * Handles `\r` progress overwrites and split CRLF across chunks while ignoring empty/whitespace
 * or ANSI-clear-only `replace: true` overwrites so visible text is never erased.
 */
export function createStreamLineParser(onLine, parserOpts = {}) {
  const emit = typeof onLine === 'function' ? onLine : () => {};
  const maxLineChars =
    Number.isFinite(parserOpts?.maxLineChars) && parserOpts.maxLineChars > 0
      ? Math.floor(parserOpts.maxLineChars)
      : MAX_STREAM_LINE_CHARS;
  // Retained text per unterminated line is capped (#270): `pending` never grows past the cap, and a
  // line that overflowed is emitted with a marker so the cut is visible instead of silent.
  const marked = (st, text) => {
    if (!st.truncated) return text;
    // The cap counts raw chars, so the cut can land inside an ANSI sequence or a surrogate pair.
    let cut = stripIncompleteAnsiTail(text);
    const last = cut.charCodeAt(cut.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
    return cut + STREAM_LINE_TRUNCATED_SUFFIX;
  };
  const streamState = {
    stdout: { pending: '', hasLive: false, liveHasVisible: false, endedWithCr: false, liveText: '', truncated: false },
    stderr: { pending: '', hasLive: false, liveHasVisible: false, endedWithCr: false, liveText: '', truncated: false },
  };

  return function handleChunk(buf, isErr = false) {
    const text = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf ?? '');
    if (!text) return;
    const stream = isErr ? 'stderr' : 'stdout';
    const st = streamState[stream];
    let i = 0;

    if (st.endedWithCr) {
      st.endedWithCr = false;
      if (text[0] === '\n') {
        i = 1;
        if (st.hasLive) {
          // The `\r` of this CRLF ended the previous chunk, so the line went out only as a live preview:
          // send it once more as final, or a consumer that keeps final lines only loses the whole line.
          emit(st.liveText, isErr, { replace: true, stream, final: true });
          st.hasLive = false;
          st.liveHasVisible = false;
        } else {
          emit('', isErr, { replace: false, stream, final: true });
        }
      }
    }

    for (; i < text.length; i++) {
      const ch = text[i];
      if (ch === '\n' || (ch === '\r' && text[i + 1] === '\n')) {
        if (ch === '\r') i++;
        const visible = hasVisibleStreamText(st.pending);
        if (st.hasLive) {
          if (visible || !st.liveHasVisible) {
            emit(marked(st, st.pending), isErr, { replace: true, stream, final: true });
          }
          st.hasLive = false;
          st.liveHasVisible = false;
        } else {
          emit(marked(st, st.pending), isErr, { replace: false, stream, final: true });
        }
        st.pending = '';
        st.truncated = false;
      } else if (ch === '\r') {
        if (st.pending.length > 0 && hasVisibleStreamText(st.pending)) {
          emit(marked(st, st.pending), isErr, { replace: st.hasLive, stream, final: false });
          st.hasLive = true;
          st.liveHasVisible = true;
          st.liveText = marked(st, st.pending);
        }
        st.pending = '';
        st.truncated = false;
        if (i === text.length - 1) {
          st.endedWithCr = true;
        }
      } else {
        if (st.pending.length < maxLineChars) st.pending += ch;
        else st.truncated = true;
      }
    }

    // Emit partial mid-line output immediately when it contains visible characters;
    // hold any incomplete trailing ANSI escape sequence until the next chunk so split
    // sequences like `\x1b[` + `2K\n` never appear as visible `[` or overwrite real text.
    if (st.pending.length > 0) {
      const preview = stripIncompleteAnsiTail(st.pending);
      const live = marked(st, preview);
      // A capped line that keeps growing would re-emit the same preview on every chunk.
      const unchangedCapped = st.truncated && st.hasLive && st.liveText === live;
      if (!unchangedCapped && preview.length > 0 && hasVisibleStreamText(preview)) {
        emit(live, isErr, { replace: st.hasLive, stream, final: false });
        st.hasLive = true;
        st.liveHasVisible = true;
        st.liveText = live;
      }
    }
  };
}

const SAFE_NPM_PKG_RE = /^(?:@[a-z0-9][a-z0-9._-]{0,99}\/)?[a-z0-9][a-z0-9._-]{0,213}$/i;
const SAFE_NPM_VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,127}$/;
const NPM_INSTALL_SCRIPTS_WARN_LINE_RE = /^\s*npm\s+warn\s+install-scripts[ \t]+(.+?)\s*$/i;
const NPM_BLOCKED_SCRIPT_ENTRY_RE = /^([^\s()]+)\s+\((.+)\)$/;
const UNSAFE_PREFIX_CONTROL_RE = /[\x00-\x1f\x7f]/;

/**
 * Strictly validate an npm package name (scoped `@scope/name` or unscoped `name`).
 * Rejects leading dashes (CLI flag injection), `..` path traversal, whitespace, and shell metacharacters.
 *
 * @param {unknown} pkgName
 * @returns {boolean}
 */
export function isSafeNpmPackageName(pkgName) {
  if (typeof pkgName !== 'string') return false;
  if (pkgName.length === 0 || pkgName.length > 214) return false;
  if (pkgName.startsWith('-') || pkgName.includes('..') || pkgName.includes('\\')) return false;
  return SAFE_NPM_PKG_RE.test(pkgName);
}

const NPM_BLOCKED_SCRIPT_ENTRY_OPEN_RE = /^([^\s()]+)\s+\((.*)$/;
const MAX_NPM_WARN_CONTINUATION_LINES = 20;

/**
 * Parse npm 11.20+ `npm warn install-scripts` blocks from updater stdout/stderr, including
 * lifecycle-script lists that wrap across continuation lines. Returns the validated entries plus
 * an `incomplete` flag when a warning entry started but its script list never terminated
 * (the entry is still reported, marked `incomplete: true`, so it is never silently dropped).
 *
 * @param {string} outputText
 * @returns {{ entries: Array<{ spec: string, pkgName: string, version: string, scripts: string, incomplete?: boolean }>, incomplete: boolean }}
 */
export function parseNpmBlockedInstallScriptsDetailed(outputText) {
  const entries = [];
  let incomplete = false;
  if (typeof outputText !== 'string' || !outputText) return { entries, incomplete };
  const seenSpecs = new Set();
  const lines = outputText.split(/\r?\n/);

  const payloadOf = (rawLine) => {
    const cleanLine = stripAnsi(rawLine || '');
    const warnMatch = cleanLine.match(NPM_INSTALL_SCRIPTS_WARN_LINE_RE);
    return warnMatch ? { warn: true, payload: warnMatch[1].trim() } : { warn: false, payload: cleanLine.trim() };
  };
  const startsNewEntry = (payload) => {
    const m = payload.match(NPM_BLOCKED_SCRIPT_ENTRY_OPEN_RE);
    return Boolean(m && m[1].lastIndexOf('@') > 0 && isSafeNpmPackageSpec(m[1]));
  };
  const pushEntry = (rawSpec, rawScripts, isIncomplete) => {
    const spec = rawSpec.trim();
    const scripts = sanitizeText(rawScripts).trim();
    if (!spec || !scripts) return;
    const lastAt = spec.lastIndexOf('@');
    if (lastAt <= 0 || lastAt >= spec.length - 1) return;
    const pkgName = spec.slice(0, lastAt);
    const version = spec.slice(lastAt + 1);
    if (!isSafeNpmPackageName(pkgName)) return;
    if (!SAFE_NPM_VERSION_RE.test(version)) return;
    if (seenSpecs.has(spec)) return;
    seenSpecs.add(spec);
    entries.push({ spec, pkgName, version, scripts, ...(isIncomplete ? { incomplete: true } : {}) });
  };

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    if (!rawLine || !/install-scripts/i.test(rawLine)) continue;
    const { warn, payload } = payloadOf(rawLine);
    if (!warn) continue;
    const entryMatch = payload.match(NPM_BLOCKED_SCRIPT_ENTRY_RE);
    if (entryMatch) {
      pushEntry(entryMatch[1], entryMatch[2], false);
      continue;
    }
    const openMatch = payload.match(NPM_BLOCKED_SCRIPT_ENTRY_OPEN_RE);
    if (!openMatch) continue;

    // Multiline entry: `<spec> (<scripts...` continues on following lines until the closing `)`
    let acc = openMatch[2].trim();
    let closed = false;
    let j = i + 1;
    for (; j < lines.length && j - i <= MAX_NPM_WARN_CONTINUATION_LINES; j++) {
      const next = payloadOf(lines[j]);
      if (!next.payload) continue;
      if (next.warn ? startsNewEntry(next.payload) : /^npm\s/i.test(next.payload)) break;
      acc = acc ? `${acc} ${next.payload}` : next.payload;
      if (next.payload.endsWith(')')) {
        closed = true;
        j++;
        break;
      }
    }
    if (closed) {
      pushEntry(openMatch[1], acc.slice(0, -1), false);
    } else {
      incomplete = true;
      pushEntry(openMatch[1], `${acc} …`.trim(), true);
    }
    i = j - 1;
  }

  return { entries, incomplete };
}

/**
 * Parse npm 11.20+ `npm warn install-scripts` blocks from updater stdout/stderr.
 * Extracts validated `{ spec, pkgName, version, scripts }` entries while rejecting
 * malformed specs, flag injection (`--...`), path traversal (`..`), and metacharacters.
 * Entries whose multiline script list never terminated carry `incomplete: true`.
 *
 * @param {string} outputText
 * @returns {Array<{ spec: string, pkgName: string, version: string, scripts: string, incomplete?: boolean }>}
 */
export function parseNpmBlockedInstallScripts(outputText) {
  return parseNpmBlockedInstallScriptsDetailed(outputText).entries;
}

export function isSafeNpmPackageSpec(spec) {
  if (typeof spec !== 'string') return false;
  const trimmed = spec.trim();
  if (!trimmed || trimmed.length > 343) return false;
  const lastAt = trimmed.lastIndexOf('@');
  if (lastAt <= 0) return isSafeNpmPackageName(trimmed);
  if (lastAt >= trimmed.length - 1) return false;
  const pkgName = trimmed.slice(0, lastAt);
  const version = trimmed.slice(lastAt + 1);
  return isSafeNpmPackageName(pkgName) && SAFE_NPM_VERSION_RE.test(version);
}

function parseNpmPackageSpecParts(rawSpec) {
  const trimmed = String(rawSpec ?? '').trim();
  const lastAt = trimmed.lastIndexOf('@');
  if (lastAt <= 0 || lastAt >= trimmed.length - 1) {
    return { spec: trimmed, pkgName: trimmed, version: null };
  }
  return {
    spec: trimmed,
    pkgName: trimmed.slice(0, lastAt),
    version: trimmed.slice(lastAt + 1),
  };
}

const PS_SMART_SINGLE_QUOTE_SPLIT_RE = /([\u2018\u2019\u201A\u201B])/;

/**
 * Quote a local prefix path safely for copy-paste in the target shell (PowerShell on Windows, POSIX single quotes elsewhere).
 * PowerShell treats typographic single quotes (\u2018, \u2019, \u201A, \u201B) as string delimiters, so emit them via `[char]0x...`.
 */
function quotePrefixForDisplay(prefixDir, platform = process.platform) {
  const s = String(prefixDir ?? '');
  if (!s) return '';
  if (platform === 'win32') {
    if (PS_SMART_SINGLE_QUOTE_SPLIT_RE.test(s)) {
      const parts = s
        .split(PS_SMART_SINGLE_QUOTE_SPLIT_RE)
        .filter(Boolean)
        .map((part) => {
          if (part === '\u2018') return '[char]0x2018';
          if (part === '\u2019') return '[char]0x2019';
          if (part === '\u201A') return '[char]0x201A';
          if (part === '\u201B') return '[char]0x201B';
          return `'${part.replace(/'/g, "''")}'`;
        });
      if (parts.length > 0 && parts[0].startsWith('[char]')) {
        parts.unshift("''");
      }
      return `(${parts.join(' + ')})`;
    }
    return `'${s.replace(/'/g, "''")}'`;
  }
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function isNpmGlobalArgs(args) {
  if (!Array.isArray(args)) return false;
  for (const raw of args) {
    const tok = String(raw ?? '');
    if (tok === '--') break;
    if (tok === '-g' || tok === '--global' || /^--global=(?:true|1)$/i.test(tok)) {
      return true;
    }
  }
  return false;
}

function isNpmCommandInvocation(cmd, args = []) {
  if (typeof cmd !== 'string') return false;
  const cleaned = cmd.trim().replace(/^["']|["']$/g, '');
  if (!cleaned) return false;
  const base = cleaned.split(/[\\/]/).pop()?.toLowerCase() || '';
  if (/^npm(?:\.(?:cmd|exe|bat|ps1))?$/.test(base)) return true;
  if (/^node(?:\.exe)?$/.test(base) && Array.isArray(args) && args.length > 0) {
    const first = String(args[0] ?? '').trim().replace(/^["']|["']$/g, '');
    const firstBase = first.split(/[\\/]/).pop()?.toLowerCase() || '';
    if (firstBase === 'npm-cli.js' || firstBase === 'npm.js') return true;
  }
  return false;
}

/**
 * Resolve a local npm prefix directory from an `npm` command invocation's args or cwd.
 * Requires npm invocation provenance (returns `null` for non-npm wrapper commands)
 * and returns `null` for global (`-g`/`--global`) npm invocations since `npm install-scripts`
 * throws `EGLOBAL` on global installs.
 *
 * @param {string} cmd
 * @param {string[]} [args]
 * @param {string | null | undefined} [cwd]
 * @returns {string | null}
 */
export function resolveLocalNpmPrefixFromInvocation(cmd, args = [], cwd = null) {
  if (!isNpmCommandInvocation(cmd, args)) return null;
  if (isNpmGlobalArgs(args)) return null;
  // Resolve the caller's original working directory ONCE so a relative `--prefix <dir>` (or relative cwd)
  // always yields one absolute path that later approval/remediation steps can reuse from any cwd.
  const baseCwd =
    typeof cwd === 'string' && cwd.trim() && !UNSAFE_PREFIX_CONTROL_RE.test(cwd)
      ? path.resolve(cwd.trim())
      : null;
  const resolvePrefixValue = (val) => {
    if (!val || UNSAFE_PREFIX_CONTROL_RE.test(val)) return null;
    if (path.isAbsolute(val)) return val;
    const callerCwd = baseCwd || process.cwd();
    if (!callerCwd || UNSAFE_PREFIX_CONTROL_RE.test(callerCwd)) return null;
    return path.resolve(callerCwd, val);
  };
  if (Array.isArray(args)) {
    // npm uses the LAST `--prefix`. Several different (or unusable) prefixes make the target ambiguous, so
    // no local prefix is reported and no approval is written to a project npm would not use.
    /** @type {(string | null)[]} */
    const prefixes = [];
    for (let i = 0; i < args.length; i++) {
      const tok = String(args[i] ?? '');
      if (tok === '--') break;
      if (tok === '--prefix') {
        prefixes.push(i + 1 < args.length ? resolvePrefixValue(String(args[i + 1] ?? '').trim()) : null);
        i++;
      } else if (tok.startsWith('--prefix=')) {
        prefixes.push(resolvePrefixValue(tok.slice('--prefix='.length).trim()));
      }
    }
    if (prefixes.length > 0) {
      const effective = prefixes[prefixes.length - 1];
      return effective && prefixes.every((p) => p === effective) ? effective : null;
    }
  }
  // A cwd that is the shared OS temp dir is only a neutral exec location (the installer resolver's
  // fallback), never an npm project: do not read or approve a `package.json` that anyone could plant there.
  if (baseCwd && !isSharedOsTempDir(baseCwd)) {
    return baseCwd;
  }
  return null;
}

/** @param {string} dir */
function isSharedOsTempDir(dir) {
  /** @param {string} p */
  const canon = (p) => {
    let out = path.resolve(p);
    try {
      out = fs.realpathSync.native(out);
    } catch {}
    return IS_WIN ? out.toLowerCase() : out;
  };
  return canon(dir) === canon(os.tmpdir());
}

/**
 * Build structured, safe remediation commands for npm 11.20+ `allowScripts` notices.
 * - For local prefix installs: emits version-pinned `npm --prefix <literal-quoted> install-scripts approve <pkg@ver>`
 *   (advisory policy review — never automatically adds `npm rebuild` unless `includeRebuild: true`).
 * - For global (`-g`) installs: never emits local `npm install-scripts approve`; emits global `npm config set allow-scripts` guidance.
 *
 * @param {Array<{ spec?: string, pkgName?: string, version?: string }>} blockedInstallScripts
 * @param {string | null | undefined} [prefixDir]
 * @param {{ isGlobal?: boolean, includeRebuild?: boolean, platform?: string, rootPkg?: any, lockfile?: any }} [opts]
 */
export function buildNpmAllowScriptsRemediation(blockedInstallScripts, prefixDir = null, opts = {}) {
  const pkgNames = [];
  const specs = [];
  const seenNames = new Set();
  const seenSpecs = new Set();
  for (const entry of Array.isArray(blockedInstallScripts) ? blockedInstallScripts : []) {
    const name = entry?.pkgName;
    if (!isSafeNpmPackageName(name)) continue;
    if (!seenNames.has(name)) {
      seenNames.add(name);
      pkgNames.push(name);
    }
    const rawVer = typeof entry?.version === 'string' && SAFE_NPM_VERSION_RE.test(entry.version.trim())
      ? entry.version.trim()
      : null;
    const rawSpec = typeof entry?.spec === 'string' && isSafeNpmPackageSpec(entry.spec)
      ? entry.spec.trim()
      : rawVer
        ? `${name}@${rawVer}`
        : name;
    if (!seenSpecs.has(rawSpec)) {
      seenSpecs.add(rawSpec);
      specs.push(rawSpec);
    }
  }
  if (pkgNames.length === 0) return null;

  const isGlobal = Boolean(opts?.isGlobal);
  const includeRebuild = Boolean(opts?.includeRebuild);
  const platform = typeof opts?.platform === 'string' && opts.platform ? opts.platform : process.platform;
  const safePrefix =
    !isGlobal && typeof prefixDir === 'string' && prefixDir.trim() && !UNSAFE_PREFIX_CONTROL_RE.test(prefixDir)
      ? prefixDir.trim()
      : null;

  const baseTargets = specs.length > 0 ? specs : pkgNames;
  const approveTargets = [...baseTargets];
  let hasUnpinnableLiveSibling = false;
  let withheldReason = null;
  let cachedLockfile = opts?.lockfile;
  const getLockfile = () => {
    if (cachedLockfile === undefined) cachedLockfile = readPrefixLockfileBounded(safePrefix);
    return cachedLockfile;
  };

  // Withhold direct approve commands when a REQUESTED spec cannot be version-pinned: npm would refuse
  // the pin or record an unpinned approval, so a copyable command would be misleading.
  if (safePrefix) {
    const unpinnable = [];
    for (const target of baseTargets) {
      const parsed = parseNpmPackageSpecParts(target);
      if (!parsed.version) continue;
      const reqCheck = inspectInstalledAndLockfileSpec(safePrefix, getLockfile(), parsed.pkgName, parsed.version);
      if (
        !reqCheck.ok &&
        (reqCheck.status === 'unpinnable' ||
          reqCheck.status === 'missing-lockfile-entry' ||
          reqCheck.status === 'missing-lockfile')
      ) {
        unpinnable.push({ spec: parsed.spec, status: reqCheck.status });
      }
    }
    if (unpinnable.length > 0) {
      const why = unpinnable.some((u) => u.status === 'unpinnable')
        ? 'the lockfile entry lacks a pinnable registry `resolved` URL (e.g. omit-lockfile-registry-resolved or a local link)'
        : unpinnable.some((u) => u.status === 'missing-lockfile-entry')
          ? 'the lockfile has no matching entry for the installed package'
          : 'no readable package-lock.json or npm-shrinkwrap.json exists in the prefix';
      withheldReason = `No approve command is offered for ${unpinnable.map((u) => u.spec).join(', ')}: ${why}, so a version-pinned approval cannot be verified. Reinstall with a lockfile that records registry \`resolved\` URLs, then review again.`;
    }
  }

  // Preserve verified live sibling version pins in copyable manual approval commands
  if (safePrefix && !withheldReason) {
    const pkgJson =
      opts?.rootPkg && typeof opts.rootPkg === 'object' && !Array.isArray(opts.rootPkg)
        ? opts.rootPkg
        : readJsonRegularBounded(path.join(safePrefix, 'package.json'), undefined, safePrefix).json || null;
    const existingAllowScripts =
      pkgJson?.allowScripts &&
      typeof pkgJson.allowScripts === 'object' &&
      !Array.isArray(pkgJson.allowScripts)
        ? pkgJson.allowScripts
        : null;
    if (existingAllowScripts && Object.keys(existingAllowScripts).length > 0) {
      const targetSet = new Set(approveTargets);
      const lockfile = getLockfile();
      for (const name of pkgNames) {
        for (const existingVer of extractApprovedPinnedVersions(existingAllowScripts, name)) {
          const siblingSpec = `${name}@${existingVer}`;
          if (targetSet.has(siblingSpec)) continue;
          const sibCheck = inspectInstalledAndLockfileSpec(safePrefix, lockfile, name, existingVer);
          if (sibCheck.ok) {
            targetSet.add(siblingSpec);
            approveTargets.push(siblingSpec);
          } else if (
            sibCheck.status === 'unpinnable' ||
            sibCheck.status === 'missing-lockfile-entry' ||
            sibCheck.status === 'missing-lockfile'
          ) {
            hasUnpinnableLiveSibling = true;
          }
        }
      }
    }
  }

  const joinedTargets = approveTargets.join(' ');
  const joinedRebuildTargets = baseTargets.join(' ');
  const allowScriptsCsv = baseTargets.join(',');
  const commands = withheldReason
    ? []
    : safePrefix
    ? hasUnpinnableLiveSibling
      ? [
          `hm doctor --fix npm-allow-scripts  # inspect existing live sibling pins in ${quotePrefixForDisplay(path.join(safePrefix, 'package.json'), platform)} before approving`,
        ]
      : [
          `npm --prefix ${quotePrefixForDisplay(safePrefix, platform)} install-scripts approve --allow-scripts-pin=true ${joinedTargets}`,
          ...(includeRebuild
            ? [`npm --prefix ${quotePrefixForDisplay(safePrefix, platform)} rebuild ${joinedRebuildTargets}`]
            : []),
        ]
    : isGlobal
      ? [
          `npm config get allow-scripts --location=user  # inspect existing user approvals before merging ${allowScriptsCsv}`,
          `npm install -g ${quotePrefixForDisplay(`--allow-scripts=${allowScriptsCsv}`, platform)} <package>  # one-install override without clobbering user config`,
        ]
      : [];

  return {
    prefixDir: safePrefix,
    isGlobal,
    canRunInPrefix: Boolean(safePrefix) && !withheldReason,
    ...(withheldReason ? { withheldReason } : {}),
    pkgNames,
    specs: baseTargets,
    approveArgs: ['install-scripts', 'approve', '--allow-scripts-pin=true', ...approveTargets],
    rebuildArgs: ['rebuild', ...baseTargets],
    includeRebuild,
    commands,
  };
}

/**
 * Derive the canonical npm package name from a lockfile v2/v3 `packages` key
 * (e.g. `"node_modules/@scope/pkg"` -> `"@scope/pkg"`, `"node_modules/a/node_modules/b"` -> `"b"`).
 *
 * @param {string} relKey
 * @returns {string | null}
 */
export function deriveNpmPackageNameFromLockfilePath(relKey) {
  if (typeof relKey !== 'string' || !relKey) return null;
  const norm = relKey.replace(/\\/g, '/').replace(/\/+$/, '');
  const marker = 'node_modules/';
  const idx = norm.lastIndexOf(marker);
  if (idx < 0) return null;
  const suffix = norm.slice(idx + marker.length);
  if (!suffix || !isSafeNpmPackageName(suffix)) return null;
  return suffix;
}

/**
 * Evaluate npm 11.20+ `allowScripts` policy keys for `(pkgName, installedVersion)` with
 * wildcard (`pkg@*`), exact disjunction (`pkg@1.0.0 || 2.0.0`), and deny (`false`) precedence.
 *
 * @param {Record<string, any> | null | undefined} allowScripts
 * @param {string} pkgName
 * @param {string} installedVersion
 * @returns {'allowed' | 'denied' | 'unreviewed'}
 */
export function evaluateNpmAllowScriptsPolicy(allowScripts, pkgName, installedVersion) {
  let matchedAllow = false;
  let matchedDeny = false;
  const prefix = `${pkgName}@`;

  for (const [key, rawVal] of Object.entries(allowScripts || {})) {
    if (rawVal !== true && rawVal !== false) continue;
    let matches = false;
    if (key === pkgName) {
      matches = true;
    } else if (key.startsWith(prefix)) {
      const expr = key.slice(prefix.length).trim();
      const parts = expr.split('||').map((p) => p.trim()).filter(Boolean);
      for (const part of parts) {
        if (part === '*' || part === installedVersion) {
          matches = true;
          break;
        }
      }
    }
    if (!matches) continue;
    if (rawVal === false) matchedDeny = true;
    else if (rawVal === true) matchedAllow = true;
  }

  if (matchedDeny) return 'denied';
  if (matchedAllow) return 'allowed';
  return 'unreviewed';
}

function hasPinnedAllowScriptsEntry(allowScripts, pkgName, installedVersion) {
  const prefix = `${pkgName}@`;
  for (const [key, rawVal] of Object.entries(allowScripts || {})) {
    if (rawVal !== true) continue;
    if (!key.startsWith(prefix)) continue;
    const expr = key.slice(prefix.length).trim();
    const parts = expr.split('||').map((p) => p.trim()).filter(Boolean);
    if (parts.includes(installedVersion)) return true;
  }
  return false;
}

function extractApprovedPinnedVersions(allowScripts, pkgName) {
  const versions = new Set();
  const prefix = `${pkgName}@`;
  for (const [key, rawVal] of Object.entries(allowScripts || {})) {
    if (rawVal !== true) continue;
    if (!key.startsWith(prefix)) continue;
    const expr = key.slice(prefix.length).trim();
    const parts = expr.split('||').map((p) => p.trim()).filter(Boolean);
    for (const part of parts) {
      if (part !== '*' && SAFE_NPM_VERSION_RE.test(part)) {
        versions.add(part);
      }
    }
  }
  return [...versions];
}

function runSpawnFnCommand(spawnFn, cmd, args, { cwd, env, onLine, signal }) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      onLine('Cancelled before start.', true, { replace: false, stream: 'meta', final: true });
      resolve({ ok: false, cancelled: true, code: -1 });
      return;
    }
    onLine(formatRedactedCommandForLog(cmd, args), false, {
      replace: false,
      stream: 'meta',
      final: true,
      isCommandEcho: true,
    });
    let spawned;
    try {
      spawned = spawnFn(cmd, args, {
        cwd,
        ...(env ? { env } : {}),
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      const msg = err?.message || String(err);
      onLine(`Error starting command: ${msg}`, true, { replace: false, stream: 'meta', final: true });
      resolve({ ok: false, cancelled: false, code: -1, error: msg });
      return;
    }

    if (spawned && typeof spawned.then === 'function') {
      spawned.then(
        (res) => resolve(res && typeof res === 'object' ? res : { ok: Boolean(res), cancelled: false, code: res ? 0 : 1 }),
        (err) => {
          const msg = err?.message || String(err);
          onLine(`Error starting command: ${msg}`, true, { replace: false, stream: 'meta', final: true });
          resolve({ ok: false, cancelled: false, code: -1, error: msg });
        }
      );
      return;
    }

    if (!spawned || typeof spawned.on !== 'function') {
      resolve(
        spawned && typeof spawned === 'object'
          ? spawned
          : { ok: false, cancelled: false, code: -1, error: 'Invalid spawn result' }
      );
      return;
    }

    let settled = false;
    let cancelled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };
    const onAbort = () => {
      if (settled) return;
      cancelled = true;
      try { spawned.kill?.('SIGTERM'); } catch {}
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const handleChunk = createStreamLineParser(onLine);
    spawned.stdout?.on('data', (d) => handleChunk(d, false));
    spawned.stderr?.on('data', (d) => handleChunk(d, true));
    spawned.on('error', (err) => {
      const msg = err?.message || String(err);
      onLine(`Error starting command: ${msg}`, true, { replace: false, stream: 'meta', final: true });
      finish({ ok: false, cancelled, code: -1, error: msg });
    });
    spawned.on('close', (code, exitSignal) => {
      if (cancelled) {
        finish({ ok: false, cancelled: true, code: typeof code === 'number' ? code : null, signal: exitSignal || null });
      } else {
        finish({
          ok: code === 0 && !exitSignal,
          cancelled: false,
          code: typeof code === 'number' ? code : null,
          signal: exitSignal || null,
        });
      }
    });
  });
}

const UTILITIES_MOD_URL = new URL('./utilities.js', import.meta.url);
const MAX_NPM_VERIFY_MANIFEST_BYTES = 256 * 1024;
const MAX_NPM_LOCKFILE_BYTES = 8 * 1024 * 1024;
const MAX_NPMRC_BYTES = 64 * 1024;
const MAX_NPM_VERIFY_DEPTH = 6;
const MAX_NPM_VERIFY_DIRS = 250;
const NPM_NOTHING_TO_APPROVE_RE = /\bnothing to approve\b|\ballowScripts unchanged\b/i;

/**
 * True when any path component strictly below `prefixDir` (down to and including `filePath`) is a symlink,
 * or when `filePath` is not lexically inside `prefixDir`. The prefix itself may be a symlink.
 */
function hasSymlinkBelowPrefix(filePath, prefixDir) {
  const absPrefix = path.resolve(prefixDir);
  const rel = path.relative(absPrefix, path.resolve(filePath));
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return true;
  let cur = absPrefix;
  for (const seg of rel.split(path.sep)) {
    cur = path.join(cur, seg);
    if (fs.lstatSync(cur).isSymbolicLink()) return true;
  }
  return false;
}

/**
 * Read a bounded JSON object from a regular file without following symlinks (`lstat` + `O_NOFOLLOW`).
 * With `prefixDir`, also rejects a symlinked parent directory below that prefix, so a manifest that
 * resolves outside the npm prefix is never trusted.
 *
 * @param {string} filePath
 * @param {number} [maxBytes]
 * @param {string} [prefixDir]
 */
function readJsonRegularBounded(filePath, maxBytes = MAX_NPM_VERIFY_MANIFEST_BYTES, prefixDir) {
  let fd = null;
  try {
    if (prefixDir ? hasSymlinkBelowPrefix(filePath, prefixDir) : fs.lstatSync(filePath).isSymbolicLink()) {
      return { ok: false, reason: 'symlink' };
    }
    const flags =
      fs.constants.O_RDONLY |
      (typeof fs.constants.O_NONBLOCK === 'number' ? fs.constants.O_NONBLOCK : 0) |
      (typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0);
    // Read-only open: the mode is unused (no O_CREAT) and only states that nothing here may create a shared file
    fd = fs.openSync(filePath, flags, 0o600);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) return { ok: false, reason: 'non-regular-or-oversized' };
    const buf = Buffer.allocUnsafe(st.size + 1);
    let total = 0;
    while (total < buf.length) {
      const n = fs.readSync(fd, buf, total, buf.length - total, null);
      if (n <= 0) break;
      total += n;
    }
    if (total > maxBytes) return { ok: false, reason: 'oversized' };
    const rawBuf = Buffer.from(buf.subarray(0, total));
    const parsed = JSON.parse(rawBuf.toString('utf8').replace(/^\uFEFF/, ''));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? { ok: true, json: parsed, rawBuf, mtimeMs: st.mtimeMs, mode: st.mode }
      : { ok: false, reason: 'invalid-json' };
  } catch (err) {
    return { ok: false, reason: err?.code === 'ENOENT' ? 'missing' : err?.code === 'ELOOP' ? 'symlink' : 'unreadable' };
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function readTextRegularBounded(filePath, maxBytes = MAX_NPMRC_BYTES) {
  let fd = null;
  try {
    const flags = fs.constants.O_RDONLY | (typeof fs.constants.O_NONBLOCK === 'number' ? fs.constants.O_NONBLOCK : 0);
    fd = fs.openSync(filePath, flags);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) return { ok: false, reason: 'non-regular-or-oversized' };
    const buf = Buffer.allocUnsafe(st.size + 1);
    let total = 0;
    while (total < buf.length) {
      const n = fs.readSync(fd, buf, total, buf.length - total, null);
      if (n <= 0) break;
      total += n;
    }
    if (total > maxBytes) return { ok: false, reason: 'oversized' };
    return { ok: true, text: buf.subarray(0, total).toString('utf8') };
  } catch (err) {
    return { ok: false, reason: err?.code === 'ENOENT' || err?.code === 'ENOTDIR' ? 'missing' : 'unreadable' };
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function parseNpmrcAllowScriptsSetting(rawText) {
  if (typeof rawText !== 'string' || !rawText) return null;
  let lastVal = null;
  const arrayVals = [];
  for (const rawLine of rawText.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) continue;
    // Scalar (`allow-scripts=a,b`) and ini array (`allow-scripts[]=a`) forms, with optionally quoted keys
    const match = /^["']?allow-scripts["']?\s*(\[\])?\s*=\s*(.*)$/i.exec(trimmed);
    if (!match) continue;
    const val = match[2].trim().replace(/^["']|["']$/g, '').trim();
    if (match[1]) {
      if (val && val.toLowerCase() !== 'false') arrayVals.push(val);
    } else {
      lastVal = val;
    }
  }
  const scalar = lastVal && lastVal.toLowerCase() !== 'false' ? lastVal : null;
  const merged = [...(scalar ? [scalar] : []), ...arrayVals];
  return merged.length > 0 ? merged.join(',') : null;
}

function getEnvInsensitive(envObj, key) {
  if (!envObj || typeof envObj !== 'object') return undefined;
  if (envObj[key] !== undefined) return envObj[key];
  const lower = key.toLowerCase();
  for (const [k, v] of Object.entries(envObj)) {
    if (k.toLowerCase() === lower && v !== undefined) return v;
  }
  return undefined;
}

function findExistingNpmrcAllowScripts(prefixDir, { env = process.env, homeDir = undefined } = {}) {
  const candidates = [];
  if (prefixDir) {
    candidates.push(path.join(prefixDir, '.npmrc'));
  }
  const explicitUserConfig = getEnvInsensitive(env, 'NPM_CONFIG_USERCONFIG');
  if (typeof explicitUserConfig === 'string' && explicitUserConfig.trim()) {
    candidates.push(explicitUserConfig.trim());
  } else {
    const effectiveHome =
      (typeof homeDir === 'string' && homeDir.trim()) ||
      String(getEnvInsensitive(env, 'HOME') || getEnvInsensitive(env, 'USERPROFILE') || os.homedir() || '').trim();
    if (effectiveHome) {
      candidates.push(path.join(effectiveHome, '.npmrc'));
    }
  }
  const explicitGlobalConfig = getEnvInsensitive(env, 'NPM_CONFIG_GLOBALCONFIG');
  if (typeof explicitGlobalConfig === 'string' && explicitGlobalConfig.trim()) {
    candidates.push(explicitGlobalConfig.trim());
  }

  const seen = new Set();
  for (const cand of candidates) {
    const abs = path.resolve(cand);
    const key = IS_WIN ? abs.toLowerCase() : abs;
    if (seen.has(key)) continue;
    seen.add(key);
    const res = readTextRegularBounded(abs, MAX_NPMRC_BYTES);
    if (!res.ok) {
      // Fail closed: an existing but unreadable/oversized/non-regular .npmrc may define allow-scripts
      if (res.reason !== 'missing') return { source: abs, value: null, unreadable: true, reason: res.reason };
      continue;
    }
    const val = parseNpmrcAllowScriptsSetting(res.text);
    if (val) {
      return { source: abs, value: val };
    }
  }

  const envAllow = getEnvInsensitive(env, 'NPM_CONFIG_ALLOW_SCRIPTS');
  if (typeof envAllow === 'string') {
    const cleaned = envAllow.trim();
    if (cleaned && cleaned.toLowerCase() !== 'false') {
      return { source: 'NPM_CONFIG_ALLOW_SCRIPTS', value: cleaned };
    }
  }
  return null;
}

function stripAllowScriptsField(pkgObj) {
  if (!pkgObj || typeof pkgObj !== 'object' || Array.isArray(pkgObj)) return {};
  const clone = { ...pkgObj };
  delete clone.allowScripts;
  return clone;
}

function doesAllowScriptsKeyMatchPkg(key, pkgName) {
  return key === pkgName || key.startsWith(`${pkgName}@`);
}

function isAllowedPolicyKeyForReviewedSpecs(key, rawVal, beforeAllowScripts, allowedVersionsByPkg) {
  if (Object.prototype.hasOwnProperty.call(beforeAllowScripts, key) && beforeAllowScripts[key] === rawVal) {
    return true;
  }
  if (rawVal !== true) return false;
  const parsed = parseNpmPackageSpecParts(key);
  if (!parsed.version || !allowedVersionsByPkg.has(parsed.pkgName)) return false;
  const allowedVersions = allowedVersionsByPkg.get(parsed.pkgName);
  const parts = parsed.version.split('||').map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) return false;
  return parts.every((part) => part !== '*' && allowedVersions.has(part));
}

function restorePriorPackageJsonPolicy(pkgJsonPath, beforePkgRes, afterPkgRes, revertPkgNames = [], extraRevertKeys = []) {
  if (!beforePkgRes?.ok || !beforePkgRes.rawBuf) {
    return { restored: false, reason: 'no-snapshot' };
  }
  const mode = (Number(beforePkgRes.mode ?? 0o644) & 0o777) || 0o644;
  const beforeAllow =
    beforePkgRes.json?.allowScripts &&
    typeof beforePkgRes.json.allowScripts === 'object' &&
    !Array.isArray(beforePkgRes.json.allowScripts)
      ? beforePkgRes.json.allowScripts
      : {};
  const afterAllow =
    afterPkgRes?.ok &&
    afterPkgRes.json?.allowScripts &&
    typeof afterPkgRes.json.allowScripts === 'object' &&
    !Array.isArray(afterPkgRes.json.allowScripts)
      ? afterPkgRes.json.allowScripts
      : null;
  const extraSet = new Set(extraRevertKeys);
  const isRevertTargetKey = (k) =>
    extraSet.has(k) || revertPkgNames.some((pkgName) => doesAllowScriptsKeyMatchPkg(k, pkgName));

  try {
    const beforeRest = JSON.stringify(stripAllowScriptsField(beforePkgRes.json));
    const afterRest = afterPkgRes?.ok ? JSON.stringify(stripAllowScriptsField(afterPkgRes.json)) : null;

    let hasUnrelatedAllowScriptsEdit = false;
    if (afterAllow) {
      const allKeys = new Set([...Object.keys(beforeAllow), ...Object.keys(afterAllow)]);
      for (const k of allKeys) {
        if (isRevertTargetKey(k)) continue;
        const hadBefore = Object.prototype.hasOwnProperty.call(beforeAllow, k);
        const hadAfter = Object.prototype.hasOwnProperty.call(afterAllow, k);
        if (hadBefore !== hadAfter || beforeAllow[k] !== afterAllow[k]) {
          hasUnrelatedAllowScriptsEdit = true;
          break;
        }
      }
    }

    if (afterRest !== null && beforeRest === afterRest && !hasUnrelatedAllowScriptsEdit) {
      writeFileAtomic(pkgJsonPath, beforePkgRes.rawBuf, { mode, mkdir: false });
      return { restored: true, mode: 'exact' };
    }
    if (afterPkgRes?.ok && afterPkgRes.json && typeof afterPkgRes.json === 'object') {
      const merged = { ...afterPkgRes.json };
      const nextAllow = afterAllow ? { ...afterAllow } : {};
      for (const k of Object.keys(nextAllow)) {
        if (!isRevertTargetKey(k)) continue;
        if (Object.prototype.hasOwnProperty.call(beforeAllow, k)) {
          nextAllow[k] = beforeAllow[k];
        } else {
          delete nextAllow[k];
        }
      }
      for (const [k, v] of Object.entries(beforeAllow)) {
        if (isRevertTargetKey(k)) {
          nextAllow[k] = v;
        }
      }
      if (!Object.prototype.hasOwnProperty.call(beforePkgRes.json, 'allowScripts') && Object.keys(nextAllow).length === 0) {
        delete merged.allowScripts;
      } else {
        merged.allowScripts = nextAllow;
      }
      writeFileAtomic(pkgJsonPath, `${JSON.stringify(merged, null, 2)}\n`, { mode, mkdir: false });
      return { restored: true, mode: 'selective-policy' };
    }
    return { restored: false, reason: 'concurrent-unreadable' };
  } catch (err) {
    return { restored: false, reason: err?.message || String(err) };
  }
}

function isSafeLockfileNodeModulesRelPath(relKey) {
  if (typeof relKey !== 'string' || !relKey.startsWith('node_modules/')) return false;
  if (relKey.includes('\\') || UNSAFE_PREFIX_CONTROL_RE.test(relKey)) return false;
  const parts = relKey.split('/');
  return parts.length >= 2 && parts.every((seg) => seg.length > 0 && seg !== '.' && seg !== '..');
}

/**
 * Verify that a lockfile `resolved` URL is a pinnable HTTP(S) registry tarball URL
 * whose full package path matches `/[@scope/]<pkg>/-/<pkg>-<expectedVersion>.tgz`.
 *
 * @param {unknown} resolved
 * @param {string} pkgName
 * @param {string} expectedVersion
 * @returns {boolean}
 */
export function isPinnableNpmTarballUrl(resolved, pkgName, expectedVersion) {
  if (typeof resolved !== 'string' || !pkgName || !expectedVersion) return false;
  const trimmed = resolved.trim();
  if (!trimmed) return false;
  let parsedUrl;
  try {
    parsedUrl = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') return false;
  let pathname;
  try {
    pathname = decodeURIComponent(parsedUrl.pathname);
  } catch {
    return false;
  }
  const slashIdx = pkgName.indexOf('/');
  const scope = slashIdx > 0 ? pkgName.slice(0, slashIdx) : null;
  const unscopedBase = slashIdx > 0 ? pkgName.slice(slashIdx + 1) : pkgName;
  if (!unscopedBase || (scope && !scope.startsWith('@'))) return false;
  // Verify the full registry package path (`[@scope/]pkg/-/pkg-<version>.tgz`), not only the tarball
  // basename, so `@alpha/widgets` can never be satisfied by an `@beta/widgets` (or unscoped) tarball.
  const segs = pathname.split('/').filter(Boolean);
  const n = segs.length;
  if (n < 3) return false;
  if (segs[n - 1] !== `${unscopedBase}-${expectedVersion}.tgz` || segs[n - 2] !== '-' || segs[n - 3] !== unscopedBase) {
    return false;
  }
  const ownerSeg = n >= 4 ? segs[n - 4] : '';
  return scope ? ownerSeg === scope : !ownerSeg.startsWith('@');
}

function readPrefixLockfileBounded(prefixDir) {
  for (const fileName of ['npm-shrinkwrap.json', 'package-lock.json']) {
    const lockPath = path.join(prefixDir, fileName);
    const res = readJsonRegularBounded(lockPath, MAX_NPM_LOCKFILE_BYTES, prefixDir);
    if (!res.ok) {
      // npm prefers npm-shrinkwrap.json whenever it exists: only fall through when it is truly absent,
      // never from an existing-but-unreadable/oversized/invalid shrinkwrap to package-lock.json.
      if (res.reason === 'missing') continue;
      return { ok: false, reason: `unreadable-lockfile (${res.reason})`, fileName };
    }
    const packages = res.json?.packages;
    if (packages && typeof packages === 'object' && !Array.isArray(packages)) {
      return { ok: true, fileName, lockPath, packages };
    }
    return { ok: false, reason: 'missing-packages-map', fileName };
  }
  return { ok: false, reason: 'missing-lockfile' };
}

function findInstalledNpmSpecInPrefix(prefixDir, pkgName, expectedVersion) {
  const topPkgPath = path.join(prefixDir, 'node_modules', ...pkgName.split('/'), 'package.json');
  const seenVersions = new Set();
  let foundAnyManifest = false;

  const checkManifest = (pkgPath) => {
    const res = readJsonRegularBounded(pkgPath, undefined, prefixDir);
    if (!res.ok) return false;
    const manifestName = typeof res.json?.name === 'string' ? res.json.name.trim() : '';
    if (manifestName && manifestName !== pkgName) return false;
    foundAnyManifest = true;
    const ver = typeof res.json?.version === 'string' ? res.json.version.trim() : '';
    if (ver) seenVersions.add(ver);
    return ver === expectedVersion;
  };

  if (checkManifest(topPkgPath)) {
    return { matched: true, foundAnyManifest: true, seenVersions: [...seenVersions] };
  }

  // Bounded BFS over nested node_modules for transitive dependencies
  const rootNm = path.join(prefixDir, 'node_modules');
  const queue = [{ dir: rootNm, depth: 0 }];
  let visitedDirs = 0;
  while (queue.length > 0 && visitedDirs < MAX_NPM_VERIFY_DIRS) {
    const { dir, depth } = queue.shift();
    if (depth > MAX_NPM_VERIFY_DEPTH) continue;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    visitedDirs++;
    for (const e of entries) {
      if (!e.isDirectory() || e.name === '.bin' || e.name.startsWith('.')) continue;
      if (e.name.startsWith('@')) {
        queue.push({ dir: path.join(dir, e.name), depth: depth + 1 });
        continue;
      }
      const nestedNm = path.join(dir, e.name, 'node_modules');
      const cand = path.join(nestedNm, ...pkgName.split('/'), 'package.json');
      if (checkManifest(cand)) {
        return { matched: true, foundAnyManifest: true, seenVersions: [...seenVersions] };
      }
      if (depth + 1 < MAX_NPM_VERIFY_DEPTH && fs.existsSync(nestedNm)) {
        queue.push({ dir: nestedNm, depth: depth + 1 });
      }
    }
  }

  return { matched: false, foundAnyManifest, seenVersions: [...seenVersions] };
}

function inspectInstalledAndLockfileSpec(prefixDir, lockfile, pkgName, expectedVersion) {
  const lockfileVersions = new Set();
  let foundUnpinnable = false;
  let matchedPinnableRelPath = null;

  if (lockfile?.ok && lockfile.packages) {
    for (const [relKey, entry] of Object.entries(lockfile.packages)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      if (entry.inBundle === true) continue;
      if (!isSafeLockfileNodeModulesRelPath(relKey)) continue;
      const canonicalName =
        typeof entry.name === 'string' && entry.name.trim()
          ? entry.name.trim()
          : deriveNpmPackageNameFromLockfilePath(relKey);
      if (canonicalName !== pkgName) continue;
      const entryVer = typeof entry.version === 'string' ? entry.version.trim() : '';
      if (entryVer) lockfileVersions.add(entryVer);
      if (entryVer !== expectedVersion) continue;

      // Every matching copy in the lockfile MUST be pinnable (never return early on first match)
      if (entry.link === true || !isPinnableNpmTarballUrl(entry.resolved, pkgName, expectedVersion)) {
        foundUnpinnable = true;
        continue;
      }

      const manifestPath = path.join(prefixDir, ...relKey.split('/'), 'package.json');
      const manifestRes = readJsonRegularBounded(manifestPath, undefined, prefixDir);
      if (!manifestRes.ok) continue;
      const installedName = typeof manifestRes.json?.name === 'string' ? manifestRes.json.name.trim() : '';
      const installedVer = typeof manifestRes.json?.version === 'string' ? manifestRes.json.version.trim() : '';
      if (installedName !== pkgName || installedVer !== expectedVersion) continue;

      if (!matchedPinnableRelPath) {
        matchedPinnableRelPath = relKey;
      }
    }
  }

  if (foundUnpinnable) {
    return { ok: false, status: 'unpinnable', seenVersions: [expectedVersion] };
  }
  if (matchedPinnableRelPath) {
    return { ok: true, status: 'pinnable', relPath: matchedPinnableRelPath };
  }

  const diskFound = findInstalledNpmSpecInPrefix(prefixDir, pkgName, expectedVersion);
  if (diskFound.matched) {
    return {
      ok: false,
      status: lockfile?.ok ? 'missing-lockfile-entry' : 'missing-lockfile',
      seenVersions: diskFound.seenVersions,
    };
  }
  if (diskFound.foundAnyManifest || lockfileVersions.size > 0) {
    const merged = [...new Set([...diskFound.seenVersions, ...lockfileVersions])];
    return { ok: false, status: 'version-drift', seenVersions: merged };
  }
  return { ok: false, status: 'missing-package', seenVersions: [] };
}

/**
 * Safely approve reviewed npm 11.20+ install scripts (version-pinned)
 * in a local prefix directory (`shell: false`, never `-g`).
 * Requires a trusted, pinnable lockfile entry (`package-lock.json` or `npm-shrinkwrap.json`
 * with matching version and registry `resolved` URL), resolves a trusted standalone `npm`
 * executable outside the checkout, preserves live approved sibling versions, and verifies
 * that `<prefix>/package.json` recorded the pinned approval before reporting success.
 * Only runs `npm rebuild` when `rebuild: true` is explicitly requested (default `false` so
 * advisory `npm warn install-scripts` updates policy without double-running already-executed scripts).
 * MUST only be called after explicit user confirmation.
 *
 * @param {{
 *   pkgNames?: string[],
 *   specs?: string[],
 *   prefixDir?: string,
 *   rebuild?: boolean,
 *   spawnFn?: ((cmd: string, args: string[], opts: any) => any) | null,
 *   runCommand?: ((cmd: string, args: string[], opts: any) => Promise<any>) | null,
 *   resolveNpmCommand?: ((cmd: string, opts: any) => any) | null,
 *   env?: Record<string, string | undefined> | null,
 *   platform?: string,
 *   homeDir?: string,
 *   onLine?: (line: string, isErr?: boolean, meta?: any) => void,
 *   signal?: AbortSignal | null,
 * }} [params]
 */
export async function approveAndRebuildNpmScripts(params = {}) {
  // Serialize approvals per prefix: two overlapping runs would both snapshot the same initial policy and
  // each would treat the other's new approval as an unexpected key.
  const raw = typeof params?.prefixDir === 'string' ? params.prefixDir.trim() : '';
  if (!raw) return approveAndRebuildNpmScriptsUnlocked(params);
  const key = normalizeFsPath(path.resolve(raw));
  const prior = npmApprovalQueues.get(key) || Promise.resolve();
  const run = prior.then(() => approveAndRebuildNpmScriptsUnlocked(params));
  const tail = run.then(
    () => {},
    () => {}
  );
  npmApprovalQueues.set(key, tail);
  tail.then(() => {
    if (npmApprovalQueues.get(key) === tail) npmApprovalQueues.delete(key);
  });
  return run;
}

/** @type {Map<string, Promise<void>>} */
const npmApprovalQueues = new Map();

/** @param {Parameters<typeof approveAndRebuildNpmScripts>[0]} [params] */
async function approveAndRebuildNpmScriptsUnlocked({
  pkgNames = [],
  specs = [],
  prefixDir,
  rebuild = false,
  spawnFn = null,
  runCommand = null,
  resolveNpmCommand = null,
  env = null,
  platform = process.platform,
  homeDir = undefined,
  onLine = () => {},
  signal = null,
} = {}) {
  const emit = typeof onLine === 'function' ? onLine : () => {};

  if (typeof prefixDir !== 'string' || !prefixDir.trim() || UNSAFE_PREFIX_CONTROL_RE.test(prefixDir)) {
    const error = 'Refused to approve npm install scripts: missing or invalid local prefix directory.';
    emit(error, true, { replace: false, stream: 'meta', final: true });
    return { ok: false, cancelled: false, code: 1, step: 'validate', error, approveResult: null, rebuildResult: null };
  }
  const safePrefixDir = prefixDir.trim();

  const rawTargets = Array.isArray(specs) && specs.length > 0 ? specs : pkgNames;
  if (!Array.isArray(rawTargets) || rawTargets.length === 0) {
    const error = 'Refused to approve npm install scripts: no package names provided.';
    emit(error, true, { replace: false, stream: 'meta', final: true });
    return { ok: false, cancelled: false, code: 1, step: 'validate', error, approveResult: null, rebuildResult: null };
  }

  const safeSpecs = [];
  const safePkgNames = [];
  const seenSpecs = new Set();
  const seenNames = new Set();
  for (const rawTarget of rawTargets) {
    if (!isSafeNpmPackageSpec(rawTarget)) {
      const error = `Refused unsafe npm package name: ${sanitizeText(String(rawTarget ?? ''))}`;
      emit(error, true, { replace: false, stream: 'meta', final: true });
      return { ok: false, cancelled: false, code: 1, step: 'validate', error, approveResult: null, rebuildResult: null };
    }
    const parsed = parseNpmPackageSpecParts(rawTarget);
    if (!parsed.version) {
      const error = `Refused unpinned npm package spec "${parsed.spec}": a reviewed version pin (<pkg>@<version>) is required. Review and approve manually.`;
      emit(error, true, { replace: false, stream: 'meta', final: true });
      return { ok: false, cancelled: false, code: 1, step: 'validate', error, approveResult: null, rebuildResult: null };
    }
    if (!seenSpecs.has(parsed.spec)) {
      seenSpecs.add(parsed.spec);
      safeSpecs.push(parsed.spec);
    }
    if (!seenNames.has(parsed.pkgName)) {
      seenNames.add(parsed.pkgName);
      safePkgNames.push(parsed.pkgName);
    }
  }

  const usingCustomRunner = typeof runCommand === 'function' || typeof spawnFn === 'function';
  if (!usingCustomRunner) {
    try {
      if (!fs.statSync(safePrefixDir).isDirectory()) {
        const error = `Local npm prefix directory does not exist: ${safePrefixDir}`;
        emit(error, true, { replace: false, stream: 'meta', final: true });
        return { ok: false, cancelled: false, code: 1, step: 'validate', error, approveResult: null, rebuildResult: null };
      }
    } catch {
      const error = `Local npm prefix directory does not exist: ${safePrefixDir}`;
      emit(error, true, { replace: false, stream: 'meta', final: true });
      return { ok: false, cancelled: false, code: 1, step: 'validate', error, approveResult: null, rebuildResult: null };
    }
  }

  const makeVerifyFailure = (error, step = 'verify', approveResult = null) => {
    emit(error, true, { replace: false, stream: 'meta', final: true });
    return {
      ok: false,
      cancelled: false,
      code: 1,
      step,
      error,
      pkgNames: safePkgNames,
      specs: safeSpecs,
      prefixDir: safePrefixDir,
      approveResult,
      rebuildResult: null,
    };
  };

  const rootNmExists = fs.existsSync(path.join(safePrefixDir, 'node_modules'));
  const pkgJsonPath = path.join(safePrefixDir, 'package.json');
  const beforePkgRes = readJsonRegularBounded(pkgJsonPath, undefined, safePrefixDir);
  const shouldVerifyDisk = !usingCustomRunner || rootNmExists;

  // Fail closed when package.json cannot be read cleanly (e.g. >256 KiB cap, unreadable, or invalid JSON)
  if (shouldVerifyDisk && !beforePkgRes.ok) {
    if (beforePkgRes.reason !== 'missing' || !usingCustomRunner) {
      return makeVerifyFailure(
        beforePkgRes.reason === 'missing'
          ? `Refused approval: ${pkgJsonPath} does not exist. Review and configure allowScripts manually.`
          : `Refused approval: could not read ${pkgJsonPath} safely (${beforePkgRes.reason}); cannot verify existing allowScripts policy before running npm. Review and approve manually.`,
        'verify'
      );
    }
  }

  const hadAllowScriptsObj = Boolean(
    beforePkgRes.ok &&
      Object.prototype.hasOwnProperty.call(beforePkgRes.json, 'allowScripts') &&
      beforePkgRes.json.allowScripts &&
      typeof beforePkgRes.json.allowScripts === 'object' &&
      !Array.isArray(beforePkgRes.json.allowScripts)
  );
  const beforeAllowScripts = hadAllowScriptsObj ? { ...beforePkgRes.json.allowScripts } : {};
  const hasActiveAllowScriptsPolicy = Object.keys(beforeAllowScripts).length > 0;

  // Refuse activating package.json#allowScripts when project/user/global .npmrc already defines allow-scripts=...
  // because adding entries to package.json#allowScripts (including from empty `{}`) shadows .npmrc approvals.
  if (shouldVerifyDisk && !hasActiveAllowScriptsPolicy) {
    const existingNpmrc = findExistingNpmrcAllowScripts(safePrefixDir, {
      env: env || process.env,
      homeDir,
    });
    if (existingNpmrc?.unreadable) {
      return makeVerifyFailure(
        `Refused approval: could not read npm config ${existingNpmrc.source} safely (${existingNpmrc.reason}), so existing allow-scripts approvals cannot be ruled out while ${pkgJsonPath} has no active allowScripts entries. Recording package.json#allowScripts could shadow them; fix the file or review and approve manually.`,
        'verify'
      );
    }
    if (existingNpmrc) {
      return makeVerifyFailure(
        `Refused approval: ${existingNpmrc.source} defines allow-scripts (${existingNpmrc.value}) while ${pkgJsonPath} has no active allowScripts entries yet. Recording package.json#allowScripts would shadow those approvals; migrate/merge them into package.json manually first.`,
        'verify'
      );
    }
  }

  const lockfile = shouldVerifyDisk ? readPrefixLockfileBounded(safePrefixDir) : null;

  // Re-verify reviewed version specs against installed node_modules AND trusted pinnable lockfile entries
  if (shouldVerifyDisk) {
    for (const rawSpec of safeSpecs) {
      const parsed = parseNpmPackageSpecParts(rawSpec);
      const check = inspectInstalledAndLockfileSpec(safePrefixDir, lockfile, parsed.pkgName, parsed.version);
      if (!check.ok) {
        let error;
        if (check.status === 'version-drift') {
          const seenStr = check.seenVersions.length > 0 ? check.seenVersions.join(', ') : 'missing';
          error = `Refused approval: installed version of ${parsed.pkgName} (${seenStr}) no longer matches reviewed version ${parsed.version}. Refresh and review again.`;
        } else if (check.status === 'missing-lockfile') {
          error = `Refused approval: cannot verify version-pinned identity for ${parsed.spec} because ${safePrefixDir} has no readable package-lock.json or npm-shrinkwrap.json. Review and approve manually with \`npm install-scripts\`.`;
        } else if (check.status === 'unpinnable') {
          error = `Refused approval: lockfile entry for ${parsed.spec} lacks a pinnable registry resolved URL (e.g. omit-lockfile-registry-resolved or local link); npm could record an unpinned approval. Review and approve manually.`;
        } else if (check.status === 'missing-lockfile-entry') {
          error = `Refused approval: installed ${parsed.spec} is missing a matching lockfile entry in ${lockfile?.fileName || 'package-lock.json'}; cannot guarantee a version-pinned approval. Review and approve manually.`;
        } else {
          error = `Refused approval: reviewed package ${parsed.spec} is no longer installed in ${safePrefixDir}.`;
        }
        return makeVerifyFailure(error, 'verify');
      }
    }
  }

  // Preserve approvals for other currently-installed versions of the same package(s)
  const effectiveApproveSpecs = [...safeSpecs];
  const effectiveSeen = new Set(effectiveApproveSpecs);
  if (shouldVerifyDisk && Object.keys(beforeAllowScripts).length > 0) {
    for (const pkgName of safePkgNames) {
      const existingApprovedVersions = extractApprovedPinnedVersions(beforeAllowScripts, pkgName);
      for (const existingVer of existingApprovedVersions) {
        const siblingSpec = `${pkgName}@${existingVer}`;
        if (effectiveSeen.has(siblingSpec)) continue;
        const siblingCheck = inspectInstalledAndLockfileSpec(safePrefixDir, lockfile, pkgName, existingVer);
        if (siblingCheck.ok) {
          effectiveSeen.add(siblingSpec);
          effectiveApproveSpecs.push(siblingSpec);
        } else if (
          siblingCheck.status === 'unpinnable' ||
          siblingCheck.status === 'missing-lockfile-entry' ||
          siblingCheck.status === 'missing-lockfile'
        ) {
          return makeVerifyFailure(
            `Refused approval: another installed version ${siblingSpec} is already approved in allowScripts but lacks a pinnable lockfile entry, so approving ${pkgName} could drop or unpin it. Review ${pkgJsonPath} manually.`,
            'verify'
          );
        }
      }
    }
  }

  // Resolve a trusted standalone npm binary and sanitized env outside the checkout
  let npmCmd = 'npm';
  let execEnv = env || undefined;
  let execCwd = safePrefixDir;
  if (typeof resolveNpmCommand === 'function' || !usingCustomRunner) {
    let resolver = resolveNpmCommand;
    if (typeof resolver !== 'function') {
      const utilitiesMod = await import(UTILITIES_MOD_URL.href);
      resolver = utilitiesMod.resolveStandaloneInstallerCommand;
    }
    const resolvedNpm = resolver('npm', {
      cwd: safePrefixDir,
      processCwd: process.cwd(),
      ...(env ? { env } : {}),
      platform,
      ...(homeDir ? { homeDir } : {}),
    });
    if (!resolvedNpm?.ok || !resolvedNpm?.path) {
      return makeVerifyFailure(
        resolvedNpm?.error ||
          'Refused approval: could not locate a trusted standalone npm executable outside the current checkout.',
        'resolve-npm'
      );
    }
    npmCmd = resolvedNpm.path;
    execEnv = resolvedNpm.env || execEnv;
    execCwd = resolvedNpm.cwd || os.tmpdir();
  }

  const execStep = async (args, stepOnLine = emit) => {
    if (typeof runCommand === 'function') {
      return runCommand(npmCmd, args, {
        cwd: execCwd,
        ...(execEnv ? { env: execEnv } : {}),
        shell: false,
        onLine: stepOnLine,
        signal,
      });
    }
    if (typeof spawnFn === 'function') {
      return runSpawnFnCommand(spawnFn, npmCmd, args, {
        cwd: execCwd,
        env: execEnv,
        onLine: stepOnLine,
        signal,
      });
    }
    return runStreamingCommand(npmCmd, args, {
      cwd: execCwd,
      ...(execEnv ? { env: execEnv } : {}),
      onLine: stepOnLine,
      signal,
    });
  };

  const approveArgs = ['--prefix', safePrefixDir, 'install-scripts', 'approve', '--allow-scripts-pin=true', ...effectiveApproveSpecs];
  emit(`=== Approving npm install scripts policy (${effectiveApproveSpecs.join(', ')}) ===`, false, {
    replace: false,
    stream: 'meta',
    final: true,
  });
  const approveOutputLines = [];
  const captureApproveLine = (line, isErr, meta) => {
    if (typeof line === 'string' && approveOutputLines.length < 200) {
      approveOutputLines.push(stripAnsi(line));
    }
    emit(line, isErr, meta);
  };
  const approveResult = await execStep(approveArgs, captureApproveLine);

  // Keys attributable to THIS reviewed approval: approvals (`true`) that appeared during the npm run, plus
  // previously-approved keys of the reviewed packages that npm rewrote away. Deny rules (`false`) and any
  // other concurrent edits are never attributable and are never touched by an automatic rollback.
  const reviewedPkgNames = [...new Set(effectiveApproveSpecs.map((sp) => parseNpmPackageSpecParts(sp).pkgName))];
  const isReviewedPkgKey = (key) => reviewedPkgNames.some((name) => doesAllowScriptsKeyMatchPkg(key, name));
  const collectAttributableApprovalKeys = (afterAllow, { reviewedOnly = true } = {}) => {
    const keys = [];
    for (const [key, val] of Object.entries(afterAllow || {})) {
      if (val !== true || beforeAllowScripts[key] === true) continue;
      if (reviewedOnly && !isReviewedPkgKey(key)) continue;
      keys.push(key);
    }
    for (const [key, val] of Object.entries(beforeAllowScripts)) {
      if (val !== true || !isReviewedPkgKey(key)) continue;
      if (!Object.prototype.hasOwnProperty.call(afterAllow || {}, key)) keys.push(key);
    }
    return keys;
  };

  if (!approveResult?.ok || approveResult?.cancelled || signal?.aborted) {
    const cancelled = Boolean(approveResult?.cancelled || signal?.aborted);
    // npm may have written package.json before failing or being cancelled: inspect the resulting policy
    // after npm exited, and revert approvals attributable to the reviewed scope instead of leaving them live.
    let policyNote = '';
    let revertedApprovalKeys = [];
    let unrevertedApprovalKeys = [];
    if (beforePkgRes.ok) {
      const afterFailPkgRes = readJsonRegularBounded(pkgJsonPath, undefined, safePrefixDir);
      const afterFailAllow =
        afterFailPkgRes.ok &&
        afterFailPkgRes.json?.allowScripts &&
        typeof afterFailPkgRes.json.allowScripts === 'object' &&
        !Array.isArray(afterFailPkgRes.json.allowScripts)
          ? afterFailPkgRes.json.allowScripts
          : null;
      if (!afterFailPkgRes.ok) {
        policyNote = ` Could not re-read ${pkgJsonPath} (${afterFailPkgRes.reason}) to check for partially recorded approvals; inspect it manually.`;
      } else {
        const attributable = collectAttributableApprovalKeys(afterFailAllow || {});
        if (attributable.length > 0) {
          const restoreRes = restorePriorPackageJsonPolicy(pkgJsonPath, beforePkgRes, afterFailPkgRes, [], attributable);
          if (restoreRes.restored) {
            revertedApprovalKeys = attributable;
            policyNote = ` npm had already changed allowScripts (${attributable.join(', ')}) before it exited; restored the prior policy for those keys in ${pkgJsonPath}.`;
          } else {
            unrevertedApprovalKeys = attributable;
            policyNote = ` npm had already changed allowScripts (${attributable.join(', ')}) before it exited and ${pkgJsonPath} could not be restored automatically (${restoreRes.reason || 'unknown'}); inspect it manually.`;
          }
        }
      }
      if (policyNote) emit(policyNote.trim(), true, { replace: false, stream: 'meta', final: true });
    }
    return {
      ok: false,
      cancelled,
      code: typeof approveResult?.code === 'number' ? approveResult.code : 1,
      step: 'approve',
      error:
        (approveResult?.error || (cancelled ? 'Cancelled during npm install-scripts approve' : 'npm install-scripts approve failed')) +
        policyNote,
      ...(revertedApprovalKeys.length > 0 ? { revertedApprovalKeys } : {}),
      ...(unrevertedApprovalKeys.length > 0 ? { unrevertedApprovalKeys } : {}),
      pkgNames: safePkgNames,
      specs: safeSpecs,
      prefixDir: safePrefixDir,
      approveResult,
      rebuildResult: null,
    };
  }

  // Verify resulting allowScripts policy diff (and evaluate `Nothing to approve` against resulting policy)
  const sawNothingToApprove = approveOutputLines.some((line) => NPM_NOTHING_TO_APPROVE_RE.test(line));
  if (beforePkgRes.ok || !usingCustomRunner) {
    const afterPkgRes = readJsonRegularBounded(pkgJsonPath, undefined, safePrefixDir);
    const afterAllowScripts =
      afterPkgRes.ok &&
      afterPkgRes.json?.allowScripts &&
      typeof afterPkgRes.json.allowScripts === 'object' &&
      !Array.isArray(afterPkgRes.json.allowScripts)
        ? afterPkgRes.json.allowScripts
        : null;
    if (!afterAllowScripts) {
      return makeVerifyFailure(
        sawNothingToApprove
          ? `Refused: npm reported nothing to approve and allowScripts was not recorded in ${pkgJsonPath}.`
          : `Refused: allowScripts was not recorded in ${pkgJsonPath} after npm install-scripts approve.`,
        'approve',
        approveResult
      );
    }

    // 1. Detect newly written unpinned/wildcard entries for reviewed packages first (preserving unrelated concurrent edits on rollback)
    for (const targetSpec of effectiveApproveSpecs) {
      const parsed = parseNpmPackageSpecParts(targetSpec);
      const newlyUnpinned =
        afterAllowScripts[parsed.pkgName] === true && beforeAllowScripts[parsed.pkgName] !== true;
      const newlyWildcard =
        afterAllowScripts[`${parsed.pkgName}@*`] === true && beforeAllowScripts[`${parsed.pkgName}@*`] !== true;
      if (newlyUnpinned || newlyWildcard) {
        const restoreRes = restorePriorPackageJsonPolicy(
          pkgJsonPath,
          beforePkgRes,
          afterPkgRes,
          [],
          collectAttributableApprovalKeys(afterAllowScripts)
        );
        const restoreNote = restoreRes.restored
          ? ' Restored prior package.json policy.'
          : ` Could not automatically restore ${pkgJsonPath} (${restoreRes.reason || 'unknown'}); inspect it manually.`;
        return makeVerifyFailure(
          `Refused: npm wrote an unpinned allowScripts entry for ${parsed.pkgName} instead of pinning ${targetSpec}.${restoreNote}`,
          'approve',
          approveResult
        );
      }
    }

    // 2. Verify policy diff contains ONLY reviewed/expected keys (reject & roll back any unexpected additions)
    const allowedVersionsByPkg = new Map();
    for (const targetSpec of effectiveApproveSpecs) {
      const parsed = parseNpmPackageSpecParts(targetSpec);
      if (!allowedVersionsByPkg.has(parsed.pkgName)) {
        allowedVersionsByPkg.set(
          parsed.pkgName,
          new Set(extractApprovedPinnedVersions(beforeAllowScripts, parsed.pkgName))
        );
      }
      allowedVersionsByPkg.get(parsed.pkgName).add(parsed.version);
    }
    const unexpectedAddedKeys = [];
    for (const [key, val] of Object.entries(afterAllowScripts)) {
      // A deny rule (`false`) is never an approval: a concurrent process may add one while npm runs, and it
      // must survive. Step 3 still refuses when such a rule denies a reviewed spec.
      if (val === false) continue;
      if (!isAllowedPolicyKeyForReviewedSpecs(key, val, beforeAllowScripts, allowedVersionsByPkg)) {
        unexpectedAddedKeys.push(key);
      }
    }
    if (unexpectedAddedKeys.length > 0) {
      // Roll back only keys this run can have written: npm received the reviewed specs alone, so only keys
      // for the reviewed packages are attributable. A key for any other package has an unknown writer
      // (another process approving concurrently); it is reported and left in place, never removed.
      const revertKeys = [
        ...new Set([
          ...collectAttributableApprovalKeys(afterAllowScripts),
          ...unexpectedAddedKeys.filter((k) => isReviewedPkgKey(k)),
        ]),
      ];
      const unrelatedKeys = unexpectedAddedKeys.filter((k) => !isReviewedPkgKey(k));
      const unrelatedNote =
        unrelatedKeys.length > 0
          ? ` Left ${unrelatedKeys.join(', ')} in place because another process may have written it; review ${pkgJsonPath}.`
          : '';
      const restoreRes = restorePriorPackageJsonPolicy(pkgJsonPath, beforePkgRes, afterPkgRes, [], revertKeys);
      const restoreNote = restoreRes.restored
        ? ' Restored prior package.json policy.'
        : ` Could not automatically restore ${pkgJsonPath} (${restoreRes.reason || 'unknown'}); inspect it manually.`;
      return makeVerifyFailure(
        `Refused: unexpected unreviewed allowScripts key(s) appeared while npm ran (${unexpectedAddedKeys.join(', ')}).${restoreNote}${unrelatedNote}`,
        'approve',
        approveResult
      );
    }

    // 3. Verify every reviewed/preserved spec is explicitly recorded as pinned & allowed (satisfies `Nothing to approve` if already recorded!)
    for (const targetSpec of effectiveApproveSpecs) {
      const parsed = parseNpmPackageSpecParts(targetSpec);
      const decision = evaluateNpmAllowScriptsPolicy(afterAllowScripts, parsed.pkgName, parsed.version);
      const isPinned =
        hasPinnedAllowScriptsEntry(afterAllowScripts, parsed.pkgName, parsed.version) ||
        beforeAllowScripts[parsed.pkgName] === true;
      if (decision !== 'allowed' || !isPinned) {
        return makeVerifyFailure(
          decision === 'denied'
            ? `Refused: ${targetSpec} remains denied by an existing allowScripts rule in ${pkgJsonPath}${sawNothingToApprove ? ' (npm reported nothing to approve)' : ''}.`
            : `Refused: ${targetSpec} was not recorded as a pinned approval in ${pkgJsonPath} allowScripts${sawNothingToApprove ? ' (npm reported nothing to approve)' : ''}.`,
          'approve',
          approveResult
        );
      }
    }
  } else if (sawNothingToApprove) {
    return makeVerifyFailure(
      `Refused: npm reported nothing to approve (allowScripts unchanged for ${safeSpecs.join(', ')} — an existing deny rule or policy may block approval).`,
      'approve',
      approveResult
    );
  }

  if (!rebuild) {
    return {
      ok: true,
      cancelled: false,
      code: typeof approveResult?.code === 'number' ? approveResult.code : 0,
      step: 'done',
      pkgNames: safePkgNames,
      specs: safeSpecs,
      prefixDir: safePrefixDir,
      approveResult,
      rebuildResult: null,
    };
  }

  const rebuildArgs = ['--prefix', safePrefixDir, 'rebuild', ...safeSpecs];
  emit(`\n=== Rebuilding ${safeSpecs.join(', ')} to execute approved install scripts ===`, false, {
    replace: false,
    stream: 'meta',
    final: true,
  });
  const rebuildResult = await execStep(rebuildArgs);
  const cancelled = Boolean(rebuildResult?.cancelled || signal?.aborted);
  const ok = Boolean(rebuildResult?.ok) && !cancelled;

  return {
    ok,
    cancelled,
    code: typeof rebuildResult?.code === 'number' ? rebuildResult.code : ok ? 0 : 1,
    step: ok ? 'done' : 'rebuild',
    ...(ok
      ? {}
      : {
          error:
            rebuildResult?.error ||
            (cancelled ? 'Cancelled during npm rebuild' : 'npm rebuild failed'),
        }),
    pkgNames: safePkgNames,
    specs: safeSpecs,
    prefixDir: safePrefixDir,
    approveResult,
    rebuildResult,
  };
}

/**
 * Spawn a command and stream stdout/stderr in real time to onLine(text, isError, meta).
 * Sets PYTHONUNBUFFERED=1 for immediate Python/Hermes output, handles \r progress updates,
 * and supports cancellation via opts.signal (AbortSignal).
 *
 * @feature subprocess
 * @boundary Executes package-manager, repair, or update commands with shell: false, Windows CWD-shadow protection, bash pipefail enforcement, and live streaming output.
 */
export function runStreamingCommand(cmd, args = [], opts = {}) {
  const onLine = opts.onLine || (() => {});
  const signal = opts.signal || null;

  return new Promise((resolve) => {
    if (signal?.aborted) {
      onLine('Cancelled before start.', true);
      resolve({ ok: false, cancelled: true, code: -1 });
      return;
    }

    const hardened = enforceBashPipefail(cmd, args);
    const effectiveCmd = hardened.cmd;
    const effectiveArgs = hardened.args;
    const resolved = IS_WIN
      ? resolveWindowsCommand(effectiveCmd, { cwd: opts.cwd, env: opts.env })
      : { path: effectiveCmd, isBatch: false };

    if (resolved.blockedCwdShadow || !resolved.path) {
      const errMsg = `Refused to launch ${effectiveCmd} from current working directory`;
      onLine(`Error starting command: ${errMsg}`, true, { replace: false });
      resolve({ ok: false, cancelled: false, code: -1, error: errMsg });
      return;
    }

    let spawnCmd = resolved.path;
    let spawnArgs = effectiveArgs;
    let useCmdBatch = false;

    if (resolved.isBatch) {
      const nodeShimScript = resolveWindowsNpmNodeShim(resolved.path);
      if (nodeShimScript) {
        // Bypass cmd.exe completely for standard npm Node shims.
        spawnCmd = process.execPath;
        spawnArgs = [nodeShimScript, ...effectiveArgs];
      } else {
        const cmdExePath = resolveWindowsCmdExe({ cwd: opts.cwd, env: opts.env });
        if (!cmdExePath) {
          const errMsg = 'Could not locate a trusted Windows cmd.exe interpreter';
          onLine(`Error starting command: ${errMsg}`, true, { replace: false });
          resolve({ ok: false, cancelled: false, code: -1, error: errMsg });
          return;
        }
        try {
          spawnCmd = cmdExePath;
          spawnArgs = buildSafeCmdBatchArgs(resolved.path, effectiveArgs);
          useCmdBatch = true;
        } catch (err) {
          onLine(`Error starting command: ${err.message}`, true, { replace: false });
          resolve({ ok: false, cancelled: false, code: -1, error: err.message });
          return;
        }
      }
    }

    onLine(formatRedactedCommandForLog(effectiveCmd, effectiveArgs), false, {
      replace: false,
      stream: 'meta',
      final: true,
      isCommandEcho: true,
    });

    const env = {
      ...(opts.env || process.env),
      PYTHONUNBUFFERED: '1',
      PYTHONIOENCODING: 'utf-8',
      PIP_PROGRESS_BAR: 'off',
    };

    const nonInterruptible = Boolean(opts.nonInterruptible);
    const useDetachedGroup = !IS_WIN && Boolean(signal) && !nonInterruptible;
    const child = spawn(spawnCmd, spawnArgs, {
      cwd: opts.cwd,
      env,
      shell: false,
      detached: useDetachedGroup,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: useCmdBatch,
    });
    const activeEntry =
      !nonInterruptible && Boolean(signal)
        ? {
            child,
            detached: useDetachedGroup,
            leaderExited: false,
            aborted: false,
            killEscalationTimer: null,
          }
        : null;
    if (activeEntry) {
      activeStreamingChildren.add(activeEntry);
    }

    let settled = false;
    let cancelled = false;

    const clearEscalationTimer = () => {
      if (activeEntry?.killEscalationTimer) {
        clearTimeout(activeEntry.killEscalationTimer);
        activeEntry.killEscalationTimer = null;
      }
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearEscalationTimer();
      if (activeEntry) {
        activeStreamingChildren.delete(activeEntry);
      }
      signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };

    child.once('exit', () => {
      if (activeEntry) {
        activeEntry.leaderExited = true;
        clearEscalationTimer();
        // Immediately sweep surviving detached POSIX descendants on leader exit after abort,
        // before returning control so PID/PGID reuse cannot occur later.
        if (!IS_WIN && useDetachedGroup && activeEntry.aborted && child.pid) {
          killSurvivingProcessGroup(child.pid);
        }
      }
    });

    const onAbort = () => {
      if (settled) return;
      cancelled = true;
      if (activeEntry) {
        activeEntry.aborted = true;
      }
      onLine('\n⊘ Cancelling process tree…', true, { replace: false, stream: 'meta', final: true });
      if (IS_WIN || !useDetachedGroup) {
        killProcessTree(child);
        return;
      }
      if (!child.pid || activeEntry?.leaderExited) return;
      clearEscalationTimer();
      const timer = terminateChildProcess(child, { isWin: false, graceMs: 1500 });
      if (activeEntry) activeEntry.killEscalationTimer = timer;
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const installScriptWarnLines = [];
    let warnContinuationBudget = 0;
    const lastWarnIdx = { stdout: -1, stderr: -1 };
    // A continuation line still being assembled across stderr chunks, and the budget left after it
    let liveContinuationIdx = -1;
    let budgetAfterContinuation = 0;
    let blankLiveContinuation = false;
    const captureOnLine = (line, isErr, meta) => {
      const streamKey = meta?.stream === 'stderr' || (meta?.stream !== 'stdout' && isErr) ? 'stderr' : 'stdout';
      const text = typeof line === 'string' ? line : '';
      // npm writes its install-scripts warnings to stderr only. Lines from stdout (or meta) never enter the
      // warning stream, so stdout output cannot inject or extend entries in the script approval preview.
      const isWarnStream = streamKey === 'stderr' && meta?.stream !== 'meta';
      const isInstallScripts = isWarnStream && /install-scripts/i.test(text);
      if (!isWarnStream) {
        if (meta?.final === true) lastWarnIdx[streamKey] = -1;
      } else if (meta?.replace === true && lastWarnIdx[streamKey] >= 0) {
        if (liveContinuationIdx === lastWarnIdx[streamKey]) {
          installScriptWarnLines[liveContinuationIdx] = text;
          warnContinuationBudget = stripAnsi(text).trim().endsWith(')') ? 0 : budgetAfterContinuation;
        } else if (isInstallScripts) {
          installScriptWarnLines[lastWarnIdx[streamKey]] = text;
          warnContinuationBudget = /\([^)]*$/.test(stripAnsi(text).trim()) ? MAX_NPM_WARN_CONTINUATION_LINES : 0;
        }
        if (meta?.final === true) {
          lastWarnIdx[streamKey] = -1;
          liveContinuationIdx = -1;
        }
      } else if (isInstallScripts && installScriptWarnLines.length < 200) {
        const idx = installScriptWarnLines.length;
        installScriptWarnLines.push(text);
        lastWarnIdx[streamKey] = meta?.final === true ? -1 : idx;
        liveContinuationIdx = -1;
        // An entry whose `(scripts…` list is still open may continue on lines without the npm warn prefix
        const cleanText = stripAnsi(text).trim();
        warnContinuationBudget = /\([^)]*$/.test(cleanText) ? MAX_NPM_WARN_CONTINUATION_LINES : 0;
      } else if (
        warnContinuationBudget > 0 &&
        text.trim() &&
        (meta?.replace !== true || blankLiveContinuation) &&
        installScriptWarnLines.length < 200
      ) {
        blankLiveContinuation = false;
        const idx = installScriptWarnLines.length;
        installScriptWarnLines.push(text);
        budgetAfterContinuation = warnContinuationBudget - 1;
        warnContinuationBudget = stripAnsi(text).trim().endsWith(')') ? 0 : budgetAfterContinuation;
        liveContinuationIdx = meta?.final === true ? -1 : idx;
        lastWarnIdx[streamKey] = meta?.final === true ? -1 : idx;
      } else {
        // A continuation whose first chunk is only indentation is captured once its text arrives
        blankLiveContinuation = warnContinuationBudget > 0 && !text.trim() && meta?.final !== true;
        if (meta?.final === true) lastWarnIdx[streamKey] = -1;
      }
      onLine(line, isErr, meta);
    };

    const handleChunk = createStreamLineParser(captureOnLine);

    child.stdout?.on('data', (d) => handleChunk(d, false));
    child.stderr?.on('data', (d) => handleChunk(d, true));

    child.on('error', (err) => {
      onLine(`Error starting command: ${err.message}`, true, { replace: false, stream: 'meta', final: true });
      finish({
        ok: false,
        cancelled,
        code: -1,
        error: err.message,
        blockedInstallScripts: [],
        hasBlockedInstallScripts: false,
      });
    });

    child.on('close', (code, exitSignal) => {
      const parsedWarn = parseNpmBlockedInstallScriptsDetailed(installScriptWarnLines.join('\n'));
      const blockedInstallScripts = parsedWarn.entries;
      const hasBlockedInstallScripts = blockedInstallScripts.length > 0;
      const incompleteWarn = parsedWarn.incomplete ? { blockedInstallScriptsIncomplete: true } : {};
      if (parsedWarn.incomplete) {
        onLine(
          '⚠ npm printed an install-scripts warning that hm could not parse completely; review the npm output above for the full script list.',
          true,
          { replace: false, stream: 'meta', final: true }
        );
      }
      const isGlobalNpm = isNpmGlobalArgs(effectiveArgs);
      const explicitVerifiedPrefix =
        !isGlobalNpm &&
        typeof opts.npmPrefixDir === 'string' &&
        opts.npmPrefixDir.trim() &&
        !UNSAFE_PREFIX_CONTROL_RE.test(opts.npmPrefixDir)
          ? opts.npmPrefixDir.trim()
          : null;
      const effectivePrefix = hasBlockedInstallScripts
        ? explicitVerifiedPrefix || resolveLocalNpmPrefixFromInvocation(effectiveCmd, effectiveArgs, opts.cwd)
        : null;
      const allowScriptsRemediation = hasBlockedInstallScripts
        ? buildNpmAllowScriptsRemediation(blockedInstallScripts, effectivePrefix, { isGlobal: isGlobalNpm })
        : null;
      if (cancelled) {
        onLine('⊘ Command cancelled by user.', true, { replace: false, stream: 'meta', final: true });
        finish({
          ok: false,
          cancelled: true,
          code: typeof code === 'number' ? code : null,
          signal: exitSignal || null,
          blockedInstallScripts,
          hasBlockedInstallScripts,
          ...incompleteWarn,
          ...(allowScriptsRemediation ? { allowScriptsRemediation } : {}),
        });
      } else {
        finish({
          ok: code === 0 && !exitSignal,
          cancelled: false,
          code: typeof code === 'number' ? code : null,
          signal: exitSignal || null,
          blockedInstallScripts,
          hasBlockedInstallScripts,
          ...incompleteWarn,
          ...(allowScriptsRemediation ? { allowScriptsRemediation } : {}),
        });
      }
    });
  });
}

function attachHarnessAllowScriptsFallback(res, action, harness) {
  if (
    !res?.hasBlockedInstallScripts ||
    res.allowScriptsRemediation?.canRunInPrefix ||
    res.allowScriptsRemediation?.withheldReason
  ) {
    return res;
  }
  const args = Array.isArray(action?.args) ? action.args : [];
  if (isNpmGlobalArgs(args)) return res;
  const hasNpmProvenance =
    isNpmCommandInvocation(action?.cmd, args) ||
    String(harness?.localPackageManager || '').trim().toLowerCase() === 'npm';
  if (!hasNpmProvenance) return res;
  // The fallback directory applies only when the invocation named NO prefix. A `--prefix` that was
  // supplied but rejected (conflicting or unusable values) stays ineligible for approval.
  for (const raw of args) {
    const tok = String(raw ?? '');
    if (tok === '--') break;
    if (tok === '--prefix' || tok.startsWith('--prefix=')) return res;
  }
  const fallbackDir =
    (typeof action?.cwd === 'string' && action.cwd.trim()) ||
    (typeof harness?.packageDir === 'string' && harness.packageDir.trim()) ||
    null;
  if (!fallbackDir) return res;
  const remediation = buildNpmAllowScriptsRemediation(res.blockedInstallScripts, fallbackDir);
  return remediation ? { ...res, allowScriptsRemediation: remediation } : res;
}

async function checkOfflinePackageAction(label, onLine, opts = {}) {
  const { isOfflineMode } = await import('./net.js');
  if (!isOfflineMode({ env: opts.env || process.env, offline: opts.offline })) return null;
  const msg = 'Offline mode is active (--offline / HM_OFFLINE=1 / offlineMode); package-manager actions are disabled.';
  if (typeof onLine === 'function') {
    onLine(`[${label || 'harness'}] ${msg}`, true);
  }
  return { ok: false, offline: true, skipped: true, code: 1, error: msg };
}

/**
 * Update or repair an installed host harness.
 *
 * @feature subprocess
 * @boundary Executes a harness's configured host update command via runStreamingCommand (refused when offline mode is active).
 */
export async function updateHostHarness(harness, onLine, opts = {}) {
  const offlineRes = await checkOfflinePackageAction(harness?.name, onLine, opts);
  if (offlineRes) return offlineRes;
  const action = harness.updateAction;
  if (!action || !action.cmd) {
    onLine(`[${harness.name}] ${action?.label || 'No automated update command available.'}`, false);
    return { ok: false, skipped: true };
  }
  const res = await runStreamingCommand(action.cmd, action.args, {
    cwd: action.cwd,
    onLine,
    signal: opts.signal,
  });
  return attachHarnessAllowScriptsFallback(res, action, harness);
}

/**
 * Install a popular harness from the Discover catalog.
 *
 * @feature subprocess
 * @boundary Executes an allowlisted Discover catalog install command via runStreamingCommand (refused when offline mode is active).
 */
export async function installDiscoverHarness(harness, onLine, opts = {}) {
  const offlineRes = await checkOfflinePackageAction(harness?.name, onLine, opts);
  if (offlineRes) return offlineRes;
  const inst = harness.defaultInstall;
  if (!inst || !inst.cmd) {
    onLine(`[${harness.name}] ${inst?.label || 'No automated install command available.'}`, false);
    return { ok: false, skipped: true };
  }
  const res = await runStreamingCommand(inst.cmd, inst.args, {
    cwd: opts.cwd ?? inst.cwd,
    env: opts.env,
    onLine,
    signal: opts.signal,
  });
  return attachHarnessAllowScriptsFallback(res, inst, harness);
}

/**
 * Update a harness inside a specific WSL distribution.
 *
 * @feature subprocess
 * @feature wsl-probe
 * @boundary Executes a harness update inside a specified WSL distribution via wsl.exe with bash pipefail wrapping (refused when offline mode is active).
 */
export async function updateWslHarness(wslHarness, onLine, opts = {}) {
  const offlineRes = await checkOfflinePackageAction(
    wslHarness?.distro ? `WSL:${wslHarness.distro}` : wslHarness?.name,
    onLine,
    opts
  );
  if (offlineRes) return offlineRes;
  const cmdStr = wslHarness.updateLabel;
  if (!cmdStr) {
    onLine(`[WSL:${wslHarness.distro}] No update command configured for ${wslHarness.name}.`, false);
    return { ok: false, skipped: true };
  }
  return runStreamingCommand('wsl.exe', ['-d', wslHarness.distro, '--', 'bash', '-lc', wrapBashPipefail(cmdStr)], {
    onLine,
    signal: opts.signal,
  });
}

/**
 * Run a harness's repair command (e.g., `hermes pm repair`), optionally running native doctor after.
 *
 * @param {import('./types.js').HarnessItem} harness
 * @param {(line: string, isErr?: boolean) => void} [onLine]
 * @param {Record<string, any>} [opts]
 */
export async function repairHostHarness(harness, onLine = () => {}, opts = {}) {
  const offlineRes = await checkOfflinePackageAction(harness?.name, onLine, opts);
  if (offlineRes) return offlineRes;
  const action = harness.repairAction || (harness.updateAction?.isRepair ? harness.updateAction : null);
  if (!action || !action.cmd) {
    onLine(`[${harness.name}] No automated repair command configured.`, true);
    return { ok: false, skipped: true };
  }

  onLine(`=== Repairing ${harness.name} ===`, false);
  const rawRes = await runStreamingCommand(action.cmd, action.args, {
    cwd: action.cwd,
    onLine,
    signal: opts.signal,
  });
  const res = attachHarnessAllowScriptsFallback(rawRes, action, harness);

  if (res.ok && !res.cancelled && opts.runDoctorAfter && harness.doctorAction?.cmd) {
    onLine(`\n=== Verifying with ${harness.doctorAction.label} ===`, false);
    const docRes = await runStreamingCommand(harness.doctorAction.cmd, harness.doctorAction.args, {
      onLine,
      signal: opts.signal,
    });
    return {
      ok: res.ok && docRes.ok,
      cancelled: docRes.cancelled,
      code: docRes.code,
      blockedInstallScripts: Array.isArray(res.blockedInstallScripts) ? res.blockedInstallScripts : [],
      hasBlockedInstallScripts: Boolean(res.hasBlockedInstallScripts),
      ...(res.allowScriptsRemediation ? { allowScriptsRemediation: res.allowScriptsRemediation } : {}),
    };
  }

  return res;
}

/**
 * Run a harness's native doctor / diagnostic command (e.g., `hermes doctor`, `claude doctor`).
 *
 * @param {import('./types.js').HarnessItem} harness
 * @param {(line: string, isErr?: boolean) => void} [onLine]
 * @param {Record<string, any>} [opts]
 */
export async function runNativeDoctor(harness, onLine = () => {}, opts = {}) {
  const offlineRes = await checkOfflinePackageAction(harness?.name || 'doctor', onLine, opts);
  if (offlineRes) return offlineRes;
  const doc = harness.doctorAction;
  if (!doc || !doc.cmd) {
    onLine(`[${harness.name}] No native doctor command configured.`, false);
    return { ok: false, skipped: true };
  }
  return runStreamingCommand(doc.cmd, doc.args, { onLine, signal: opts.signal });
}

/**
 * Reinstall a harness for the native host architecture (or check upstream update if native build isn't out yet).
 *
 * @param {import('./types.js').HarnessItem} harness
 * @param {(line: string, isErr?: boolean) => void} [onLine]
 * @param {Record<string, any>} [opts]
 */
export async function fixHarnessArch(harness, onLine = () => {}, opts = {}) {
  const offlineRes = await checkOfflinePackageAction(harness?.name, onLine, opts);
  if (offlineRes) return offlineRes;
  const act = harness?.fixArchAction;
  if (!act || !act.cmd) {
    onLine(`[${harness?.name || 'harness'}] ${act?.note || act?.label || 'No automated architecture fix available.'}`, false);
    return { ok: false, skipped: true };
  }
  onLine(`=== ${act.isCheckOnly ? 'Checking upstream update' : `Reinstalling native ${harness.hostArch}`} for ${harness.name} ===`, false);
  return runStreamingCommand(act.cmd, act.args || [], {
    cwd: act.cwd,
    onLine,
    signal: opts.signal,
  });
}

const USER_PATH_CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

/**
 * Validate a single directory path entry before mutating User PATH / shell profiles so
 * a single argument can never inject multiple PATH entries or control/newline characters.
 */
export function validateUserPathDir(dir, delimiter = path.delimiter) {
  if (typeof dir !== 'string') {
    return { ok: false, error: 'No directory specified for User PATH.' };
  }
  if (USER_PATH_CONTROL_CHAR_RE.test(dir)) {
    return {
      ok: false,
      error: 'Refused to modify User PATH: directory contains NUL, newline, or control characters.',
    };
  }
  if (!dir.trim()) {
    return { ok: false, error: 'No directory specified for User PATH.' };
  }
  if (dir.includes(delimiter)) {
    return {
      ok: false,
      error: `Refused to modify User PATH: directory must not contain PATH delimiter (${delimiter}).`,
    };
  }
  // Preserve leading/trailing spaces verbatim on POSIX (valid filename characters);
  // trim only on Windows where Win32 paths strip trailing whitespace.
  return { ok: true, dir: delimiter === ';' ? dir.trim() : dir };
}

const WIN_REMOVE_USER_PATH_PS_SCRIPT = [
  `$rawTarget = $env:HM_REMOVE_PATH_DIR`,
  `if (-not $rawTarget) { Write-Error 'Missing HM_REMOVE_PATH_DIR'; exit 1 }`,
  `if ($rawTarget -match '[;\\x00-\\x1f\\x7f]') { Write-Error 'Invalid HM_REMOVE_PATH_DIR'; exit 1 }`,
  `$target = $rawTarget.Trim().TrimEnd('\\').ToLower()`,
  `$cur = [Environment]::GetEnvironmentVariable('Path', 'User')`,
  `if ($cur) {`,
  `  $parts = $cur -split ';' | Where-Object { $_ -and $_.Trim().TrimEnd('\\').ToLower() -ne $target }`,
  `  [Environment]::SetEnvironmentVariable('Path', ($parts -join ';'), 'User')`,
  `  Write-Output 'Updated User PATH cleanly (open a new terminal to refresh PATH).'`,
  `}`,
].join('\n');

const WIN_ADD_USER_PATH_PS_SCRIPT = [
  `$rawDir = $env:HM_ADD_PATH_DIR`,
  `if (-not $rawDir) { Write-Error 'Missing HM_ADD_PATH_DIR'; exit 1 }`,
  `if ($rawDir -match '[;\\x00-\\x1f\\x7f]') { Write-Error 'Invalid HM_ADD_PATH_DIR'; exit 1 }`,
  `$dir = $rawDir.Trim().TrimEnd('\\')`,
  `$cur = [Environment]::GetEnvironmentVariable('Path', 'User')`,
  `$parts = @()`,
  `if ($cur) { $parts = $cur -split ';' | Where-Object { $_ -and $_.Trim() } }`,
  `$exists = $parts | Where-Object { $_.Trim().TrimEnd('\\').ToLower() -eq $dir.ToLower() }`,
  `if ($exists) { Write-Output 'Directory is already present in User PATH.' }`,
  `else { [Environment]::SetEnvironmentVariable('Path', (($parts + $dir) -join ';'), 'User'); Write-Output ('Added ' + $dir + ' to User PATH (open a new terminal to apply).') }`,
].join('\n');

/**
 * Remove a duplicate or replaced harness installation cleanly.
 * Supports global npm uninstall, local npm wrapper directory + User PATH cleanup, or standalone shim deletion.
 *
 * @param {import('./types.js').RemoveAction | null} removeAction
 * @param {(line: string, isErr?: boolean) => void} [onLine]
 * @param {Record<string, any>} [opts]
 * @feature subprocess
 * @boundary Uninstalls duplicate npm or standalone harness installations and cleans associated user PATH entries.
 */
export async function removeInstallAction(removeAction, onLine = () => {}, opts = {}) {
  if (!removeAction) {
    onLine('No automated removal action available for this installation.', true);
    return { ok: false, skipped: true };
  }

  if (removeAction.type === 'npm-global') {
    const offlineRes = await checkOfflinePackageAction(removeAction.pkg || 'npm', onLine, opts);
    if (offlineRes) return offlineRes;
    const npmArgs = ['uninstall', '-g'];
    if (removeAction.prefix) npmArgs.push('--prefix', removeAction.prefix);
    npmArgs.push(removeAction.pkg);
    return runStreamingCommand('npm', npmArgs, { onLine, signal: opts.signal });
  }

  if (removeAction.type === 'npm-local') {
    const offlineRes = await checkOfflinePackageAction(removeAction.pkg || 'npm', onLine, opts);
    if (offlineRes) return offlineRes;
    if (!removeAction.pkg || !removeAction.dir) {
      onLine('Cannot safely uninstall local npm copy: missing package name or directory.', true);
      return { ok: false, code: 1 };
    }
    return runStreamingCommand('npm', ['uninstall', removeAction.pkg], {
      cwd: removeAction.dir,
      onLine,
      signal: opts.signal,
    });
  }

  if (removeAction.type === 'local-npm-dir') {
    // Safety guard: never recursively delete a user project or git repository!
    const hasGit = fs.existsSync(path.join(removeAction.dir, '.git'));
    if (!removeAction.verifiedWrapper || hasGit) {
      if (removeAction.pkg) {
        const offlineRes = await checkOfflinePackageAction(removeAction.pkg || 'npm', onLine, opts);
        if (offlineRes) return { ...offlineRes, deletedDir: false };
        onLine(`Detected project directory (${removeAction.dir}) — running safe \`npm uninstall ${removeAction.pkg}\` instead of deleting directory.`, false);
        const uninstallRes = await runStreamingCommand('npm', ['uninstall', removeAction.pkg], {
          cwd: removeAction.dir,
          onLine,
          signal: opts.signal,
        });
        return { ...uninstallRes, deletedDir: false };
      }
      onLine(`Refusing to recursively delete non-wrapper directory: ${removeAction.dir}`, true);
      return { ok: false, code: 1, deletedDir: false };
    }
    let ok = true;
    let deletedDir = false;
    let cancelled = false;
    onLine(`Removing wrapper directory: ${removeAction.dir}`, false);
    try {
      fs.rmSync(removeAction.dir, { recursive: true, force: true });
      deletedDir = true;
      onLine(`Removed ${removeAction.dir}`, false);
    } catch (err) {
      onLine(`Failed to remove directory: ${err.message}`, true);
      ok = false;
    }

    if (removeAction.binDir && process.platform === 'win32') {
      const checkedBinDir = validateUserPathDir(String(removeAction.binDir), ';');
      const resolvedBinDir = checkedBinDir.ok ? path.resolve(checkedBinDir.dir) : '';
      const checkedResolved = checkedBinDir.ok ? validateUserPathDir(resolvedBinDir, ';') : checkedBinDir;
      if (!checkedResolved.ok) {
        onLine(checkedResolved.error, true);
        ok = false;
      } else {
        onLine(`Removing ${resolvedBinDir} from Windows User PATH…`, false);
        const res = await runStreamingCommand('pwsh', ['-NoProfile', '-Command', WIN_REMOVE_USER_PATH_PS_SCRIPT], {
          onLine,
          signal: opts.signal,
          env: { ...process.env, HM_REMOVE_PATH_DIR: resolvedBinDir },
        });
        if (res.cancelled || opts.signal?.aborted) {
          cancelled = true;
          ok = false;
        } else if (!res.ok) {
          ok = false;
        }
      }
    }
    return {
      ok,
      code: ok ? 0 : cancelled ? -1 : 1,
      ...(cancelled ? { cancelled: true } : {}),
      deletedDir,
    };
  }

  if (removeAction.type === 'file') {
    try {
      fs.rmSync(removeAction.filePath, { force: true });
      onLine(`Deleted ${removeAction.filePath}`, false);
      return { ok: true, code: 0 };
    } catch (err) {
      onLine(`Failed to delete ${removeAction.filePath}: ${err.message}`, true);
      return { ok: false, code: 1 };
    }
  }

  onLine(`Unsupported removal action type: ${/** @type {{ type?: string }} */ (removeAction).type}`, true);
  return { ok: false, code: 1 };
}

function normalizePathEntryForCompare(rawDir, isWin) {
  if (typeof rawDir !== 'string' || !rawDir) return '';
  if (isWin) {
    let trimmed = rawDir.trim();
    if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
      trimmed = trimmed.slice(1, -1).trim();
    }
    if (!trimmed) return '';
    let cleaned = trimmed.replace(/\//g, '\\');
    if (cleaned.length > 3 || !/^[A-Za-z]:\\?$/.test(cleaned)) {
      cleaned = cleaned.replace(/\\+$/, '');
    }
    return cleaned.toLowerCase();
  }
  return rawDir.length > 1 ? rawDir.replace(/\/+$/, '') : rawDir;
}

/**
 * Remove a directory entry from an environment's `PATH` (and Windows `Path` alias)
 * using the platform's `path.delimiter` and case-sensitivity semantics.
 *
 * @param {string} binDir
 * @param {Record<string, string | undefined>} [env]
 * @param {{ isWin?: boolean, delimiter?: string }} [opts]
 * @returns {{ changed: boolean, path: string }}
 */
export function removeDirFromEnvPath(binDir, env = process.env, opts = {}) {
  if (!env || typeof env !== 'object') return { changed: false, path: '' };
  const isWin = typeof opts.isWin === 'boolean' ? opts.isWin : IS_WIN;
  const delimiter =
    typeof opts.delimiter === 'string' && opts.delimiter.length > 0
      ? opts.delimiter
      : typeof opts.isWin === 'boolean'
        ? isWin
          ? ';'
          : ':'
        : path.delimiter;
  const targetNorm = normalizePathEntryForCompare(binDir, isWin);
  const rawPath = String(isWin ? (env.PATH ?? env.Path ?? '') : (env.PATH ?? ''));
  if (!targetNorm || !rawPath) {
    return { changed: false, path: rawPath };
  }
  const parts = rawPath.split(delimiter);
  const filtered = [];
  let changed = false;
  for (const part of parts) {
    if (isWin && !part) continue;
    if (part && normalizePathEntryForCompare(part, isWin) === targetNorm) {
      changed = true;
      continue;
    }
    filtered.push(part);
  }
  const nextPath = filtered.join(delimiter);
  if (changed) {
    env.PATH = nextPath;
    if (isWin && Object.hasOwn(env, 'Path')) {
      env.Path = nextPath;
    }
  }
  return { changed, path: nextPath };
}

/**
 * Execute a deduplication removal plan sequentially, honoring cancellation signals
 * and applying `path.delimiter`-safe `PATH` cleanup after successful `local-npm-dir` removals.
 *
 * @param {Array<{ source?: string, index?: number, removeAction?: import('./types.js').RemoveAction | null }>} [items]
 * @param {{
 *   onLine?: (line: string, isErr?: boolean) => void,
 *   onItemStart?: ((item: any, idx: number) => void) | null,
 *   showHeaders?: boolean,
 *   signal?: AbortSignal | null,
 *   removeAction?: typeof removeInstallAction,
 *   env?: Record<string, string | undefined>,
 *   isWin?: boolean,
 *   delimiter?: string,
 *   mutationBatch?: any,
 * }} [opts]
 */
export async function runDedupeRemovalPlan(items = [], opts = {}) {
  const list = Array.isArray(items) ? items : [];
  const onLine = typeof opts.onLine === 'function' ? opts.onLine : () => {};
  const onItemStart = typeof opts.onItemStart === 'function' ? opts.onItemStart : null;
  const signal = opts.signal || null;
  const removeFn = typeof opts.removeAction === 'function' ? opts.removeAction : removeInstallAction;
  const env = opts.env || process.env;
  const pathOpts = {
    ...(typeof opts.isWin === 'boolean' ? { isWin: opts.isWin } : {}),
    ...(typeof opts.delimiter === 'string' ? { delimiter: opts.delimiter } : {}),
  };

  let allOk = true;
  const results = [];
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (signal?.aborted) {
      return { ok: false, cancelled: true, results };
    }
    if (onItemStart) {
      onItemStart(item, i);
    } else if (opts.showHeaders !== false && item?.source) {
      onLine(`\n=== Removing ${item.source} ===`, false);
    }
    const action = item?.removeAction ?? null;
    // A shared `mutationBatch` lets a guarded remover take one snapshot for the whole plan.
    const res = await removeFn(action, onLine, { signal, ...(opts.mutationBatch ? { mutationBatch: opts.mutationBatch } : {}) });
    results.push({ item, res });
    if (
      action?.type === 'local-npm-dir' &&
      action.binDir &&
      (res?.deletedDir === true || (res?.ok && res.deletedDir !== false))
    ) {
      removeDirFromEnvPath(action.binDir, env, pathOpts);
    }
    if (res?.cancelled || signal?.aborted) {
      return {
        ok: false,
        cancelled: true,
        ...(list.length === 1 && results.length === 1
          ? {
              ...(res?.code !== undefined ? { code: res.code } : {}),
              ...(res?.signal !== undefined ? { signal: res.signal } : {}),
            }
          : {}),
        results,
      };
    }
    if (!res?.ok) {
      allOk = false;
      continue;
    }
  }
  const singleRes = list.length === 1 && results.length === 1 ? results[0]?.res : null;
  return {
    ok: allOk,
    cancelled: false,
    ...(singleRes && typeof singleRes === 'object'
      ? {
          ...(singleRes.code !== undefined ? { code: singleRes.code } : {}),
          ...(singleRes.signal !== undefined ? { signal: singleRes.signal } : {}),
          ...(singleRes.error !== undefined ? { error: singleRes.error } : {}),
          ...(singleRes.skipped !== undefined ? { skipped: singleRes.skipped } : {}),
        }
      : {}),
    results,
  };
}

/**
 * The shell profile `addDirToUserPath` appends to on POSIX, chosen from `$SHELL`. Null on Windows,
 * where the user PATH lives in the registry.
 * @param {{ env?: Record<string, string | undefined>, homeDir?: string, isWin?: boolean }} [opts]
 * @returns {{ profilePath: string, legacyFishPath: string | null, shellName: string } | null}
 */
export function resolveUserPathProfile(opts = {}) {
  if (opts.isWin ?? IS_WIN) return null;
  const home = opts.homeDir || os.homedir();
  const shellName = path.basename((opts.env || process.env).SHELL || 'bash').toLowerCase();
  if (shellName === 'fish') {
    return {
      shellName,
      profilePath: path.join(home, '.config', 'fish', 'conf.d', 'harness-mgr.fish'),
      legacyFishPath: path.join(home, '.config', 'fish', 'conf.d', 'harness-manager.fish'),
    };
  }
  return { shellName, profilePath: path.join(home, shellName === 'zsh' ? '.zshrc' : '.bashrc'), legacyFishPath: null };
}

/**
 * The global prefix of the `npm` that a prefixless `npm uninstall -g` runs, or null.
 *
 * @feature subprocess
 * @boundary Runs `npm prefix -g` (read-only) through the same command resolution as the removal it checks.
 * @param {{ signal?: AbortSignal | null, env?: Record<string, string | undefined>, timeoutMs?: number }} [opts]
 * @returns {Promise<string | null>}
 */
export async function resolveNpmGlobalPrefix(opts = {}) {
  const out = [];
  // A hung npm must not hold the removal forever: no answer in time means no prefix (refused).
  const limit = new AbortController();
  const timer = setTimeout(() => limit.abort(), opts.timeoutMs ?? 15_000);
  const onAbort = () => limit.abort();
  opts.signal?.addEventListener('abort', onAbort, { once: true });
  if (opts.signal?.aborted) limit.abort();
  try {
    const res = await runStreamingCommand('npm', ['prefix', '-g'], {
      onLine: (line, isErr) => {
        if (!isErr) out.push(String(line ?? '').trim());
      },
      signal: limit.signal,
      ...(opts.env ? { env: opts.env } : {}),
    });
    const prefix = out.filter(Boolean).pop();
    return res?.ok && prefix && path.isAbsolute(prefix) ? prefix : null;
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onAbort);
  }
}

/**
 * Append a directory to Windows User PATH (idempotent) so an off-PATH harness works in terminals.
 *
 * @param {string} dir
 * @param {(line: string, isErr?: boolean) => void} [onLine]
 * @param {Record<string, any>} [opts]
 */
export async function addDirToUserPath(dir, onLine = () => {}, opts = {}) {
  const checked = validateUserPathDir(dir, IS_WIN ? ';' : ':');
  if (!checked.ok) {
    onLine(checked.error, true);
    return { ok: false, code: 1, error: checked.error };
  }
  const safeDir = checked.dir;

  if (!IS_WIN) {
    const posixSingleQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
    const fishSingleQuote = (s) => `'${String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
    const { profilePath, legacyFishPath, shellName } = /** @type {NonNullable<ReturnType<typeof resolveUserPathProfile>>} */ (
      resolveUserPathProfile({ isWin: false })
    );
    const exportLine =
      shellName === 'fish' ? `fish_add_path ${fishSingleQuote(safeDir)}` : `export PATH=${posixSingleQuote(safeDir)}:"$PATH"`;
    if (legacyFishPath) {
      let legFd = null;
      try {
        const noFollow = typeof fs.constants?.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
        const nonBlock = typeof fs.constants?.O_NONBLOCK === 'number' ? fs.constants.O_NONBLOCK : 0;
        legFd = fs.openSync(legacyFishPath, (fs.constants?.O_RDONLY ?? 0) | noFollow | nonBlock);
        const legSt = fs.fstatSync(legFd);
        if (legSt.isFile() && legSt.size > 0 && legSt.size <= 1024 * 1024) {
          const legText = fs.readFileSync(legFd, 'utf8');
          if (legText.includes(safeDir) || legText.includes(exportLine)) {
            onLine(`Directory is already referenced in ${legacyFishPath}.`, false);
            const curEnv = process.env.PATH || '';
            if (!curEnv.split(':').includes(safeDir)) {
              process.env.PATH = `${safeDir}:${curEnv}`;
            }
            return { ok: true, code: 0 };
          }
        }
      } catch {
        // Legacy fish conf absent or unreadable — proceed to canonical harness-mgr.fish
      } finally {
        if (legFd !== null) {
          try { fs.closeSync(legFd); } catch {}
        }
      }
    }
    let fd = null;
    try {
      fs.mkdirSync(path.dirname(profilePath), { recursive: true });
      // Open once with 'a+' so read and append operate on the same file descriptor (no TOCTOU race).
      fd = fs.openSync(profilePath, 'a+');
      const st = fs.fstatSync(fd);
      let existing = '';
      if (st.size > 0) {
        const buf = Buffer.alloc(st.size);
        let offset = 0;
        while (offset < st.size) {
          const n = fs.readSync(fd, buf, offset, st.size - offset, offset);
          if (n <= 0) break;
          offset += n;
        }
        existing = buf.toString('utf8', 0, offset);
      }
      if (existing.includes(safeDir) || existing.includes(exportLine)) {
        onLine(`Directory is already referenced in ${profilePath}.`, false);
      } else {
        const prefix = existing && !existing.endsWith('\n') ? '\n' : '';
        fs.writeSync(fd, `${prefix}\n# Added by harness-mgr (hm)\n${exportLine}\n`, null, 'utf8');
        onLine(`Added ${safeDir} to ${profilePath} (run \`source ${profilePath}\` or open a new shell).`, false);
      }
      const curEnv = process.env.PATH || '';
      if (!curEnv.split(':').includes(safeDir)) {
        process.env.PATH = `${safeDir}:${curEnv}`;
      }
      return { ok: true, code: 0 };
    } catch (err) {
      onLine(`Failed to update ${profilePath}: ${err.message}`, true);
      return { ok: false, code: 1 };
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch {}
      }
    }
  }

  const resolvedDir = path.resolve(safeDir);
  const checkedResolved = validateUserPathDir(resolvedDir, ';');
  if (!checkedResolved.ok) {
    onLine(checkedResolved.error, true);
    return { ok: false, code: 1, error: checkedResolved.error };
  }
  onLine(`Adding ${resolvedDir} to Windows User PATH…`, false);
  const res = await runStreamingCommand('pwsh', ['-NoProfile', '-Command', WIN_ADD_USER_PATH_PS_SCRIPT], {
    onLine,
    signal: opts.signal,
    env: { ...process.env, HM_ADD_PATH_DIR: resolvedDir },
  });
  if (res.ok) {
    // Also update current process PATH so immediate re-scan sees it right away
    const curEnv = process.env.PATH || process.env.Path || '';
    const normTarget = resolvedDir.replace(/[\\/]+$/, '').toLowerCase();
    const hasEntry = curEnv
      .split(';')
      .some((p) => p.trim().replace(/^"|"$/g, '').replace(/[\\/]+$/, '').toLowerCase() === normTarget);
    if (!hasEntry) {
      process.env.PATH = `${resolvedDir};${curEnv}`;
    }
  }
  return res;
}

function getOldBinaryBaseKey(artifact) {
  const rawName = artifact?.name || path.basename(artifact?.path || '');
  const norm = (s) => (IS_WIN ? s.toLowerCase() : s);
  const base = norm(rawName.replace(/(?:\.\d+)?\.old(?:\.[0-9.]+)?$/i, '').replace(/\.exe\.old\..*$/i, '.exe'));
  const dir = norm(path.dirname(artifact?.path || ''));
  return `${dir}::${base}`;
}

/**
 * Plan which leftover backup artifacts will be deleted, kept for rollback, or skipped as directories.
 * Shared by both `hm clean --dry-run` and `cleanLeftoverArtifacts` so previews and deletions cannot disagree.
 */
export function planBackupCleanup(artifacts, opts = {}) {
  const list = Array.isArray(artifacts) ? artifacts : [];
  const includeDirs = Boolean(opts.includeDirs);
  const keepLatestOld = Boolean(opts.keepLatestOld) && !includeDirs;

  const keepSet = new Set();
  if (keepLatestOld) {
    const groups = new Map();
    for (const item of list) {
      if (item.isDirectory || item.type !== 'old-binary') continue;
      const key = getOldBinaryBaseKey(item);
      if (!groups.has(key)) groups.set(key, []);
      let mtime = item.mtimeMs || 0;
      if (!mtime) {
        try { mtime = fs.statSync(item.path).mtimeMs; } catch {}
      }
      groups.get(key).push({ item, mtime });
    }
    for (const entries of groups.values()) {
      entries.sort((a, b) => b.mtime - a.mtime);
      keepSet.add(entries[0].item.path);
    }
  }

  const toRemove = [];
  const kept = [];
  const skippedDirs = [];
  let bytesToFree = 0;

  for (const item of list) {
    if (item.isDirectory && !includeDirs) {
      skippedDirs.push(item);
      continue;
    }
    if (keepSet.has(item.path)) {
      kept.push(item);
      continue;
    }
    toRemove.push(item);
    bytesToFree += item.sizeBytes || 0;
  }

  return { toRemove, kept, skippedDirs, bytesToFree };
}

/**
 * Safely delete leftover .old / .old.* backup binaries (skips directories unless includeDirs=true).
 * When keepLatestOld is true (default when not purging), retains the 1 newest .old binary per executable
 * for quick rollback while cleaning older backups.
 *
 * @feature config-writes
 * @boundary Deletes approved leftover .old/.broken backup binaries while retaining the newest rollback copy unless purged.
 */
export function cleanLeftoverArtifacts(artifacts, opts = {}) {
  const plan = planBackupCleanup(artifacts, opts);
  let removedCount = 0;
  let freedBytes = 0;
  const errors = [];

  for (const item of plan.toRemove) {
    try {
      fs.rmSync(item.path, { recursive: item.isDirectory, force: true });
      removedCount++;
      freedBytes += item.sizeBytes || 0;
    } catch (err) {
      errors.push({ path: item.path, error: err.message, code: err.code, type: item.type });
    }
  }

  return { removedCount, keptCount: plan.kept.length, freedBytes, errors };
}

export function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val.toFixed(idx === 0 ? 0 : 1)} ${units[idx]}`;
}
