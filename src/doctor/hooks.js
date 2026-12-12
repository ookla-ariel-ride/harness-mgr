// Doctor submodule: hooks.js

import path from 'node:path';
import { normalizeFsPath } from '../platform.js';
import { lstatSafe } from '../fs-safe.js';
import { isProtectedAuthFile } from '../ecosystem.js';
import { resolveLocalPathSafe } from '../ecosystem/shared.js';
import { readFileBoundedSingleFd } from '../diff.js';
import { isRemoteOrWslUncPathLocal, resolveOptionalCwd, readJsonFileBoundedSafe } from './helpers.js';

const MAX_HOOK_SHEBANG_READ_BYTES = 4096;
const SYNC_LIFECYCLE_HOOK_EVENTS = new Set([
  'pretooluse',
  'posttooluse',
  'posttoolusefailure',
  'userpromptsubmit',
  'sessionstart',
  'permissionrequest',
  'stop',
  'subagentstop',
  'precompact',
  'beforetool',
  'aftertool',
  'beforeagent',
  'afteragent',
  'beforemodel',
  'aftermodel',
  'beforetoolselection',
  'sessionend',
  'precompress',
]);

const SHELL_INTERPRETER_NAMES = new Set(['sh', 'bash', 'bash.exe', 'dash', 'zsh', 'ksh']);
const HOOK_RUNNER_NAMES = new Set([
  'bash',
  'bash.exe',
  'sh',
  'dash',
  'zsh',
  'ksh',
  'node',
  'node.exe',
  'python',
  'python.exe',
  'python3',
  'python3.exe',
  'ruby',
  'perl',
  'bun',
  'bun.exe',
  'deno',
  'deno.exe',
  'tsx',
  'pwsh',
  'pwsh.exe',
  'powershell',
  'powershell.exe',
]);
const HOOK_SCRIPT_EXT_RE = /\.(?:sh|bash|zsh|py|js|mjs|cjs|ts|mts|cts|rb|pl|ps1|bat|cmd)$/i;
const NPX_VALUE_FLAGS = new Set(['-p', '--package', '-c', '--call', '--userconfig', '--cache', '--prefix']);
const UVX_VALUE_FLAGS = new Set([
  '--from',
  '--with',
  '--with-editable',
  '--with-requirements',
  '--python',
  '-p',
  '--index',
  '--default-index',
  '--index-url',
  '--extra-index-url',
  '--cache-dir',
  '--directory',
  '--project',
  '--config-file',
]);

function isHookInlineCodeFlag(runnerBase, arg) {
  if (typeof arg !== 'string' || !arg.startsWith('-')) return false;
  const lower = arg.toLowerCase();
  const flagName = lower.includes('=') ? lower.slice(0, lower.indexOf('=')) : lower;

  if (SHELL_INTERPRETER_NAMES.has(runnerBase)) {
    if (arg.startsWith('--')) return false;
    // Shell `-e` means errexit, NOT inline code; only `-c` (or short cluster containing `c` like `-lc`) is inline code
    return flagName === '-c' || (/^-[a-z]+$/i.test(arg) && arg.slice(1).includes('c'));
  }
  if (runnerBase.startsWith('python')) {
    return flagName === '-c' || flagName === '-m' || (/^-[a-z]+$/i.test(arg) && /[cm]/.test(arg.slice(1)));
  }
  if (runnerBase.startsWith('pwsh') || runnerBase.startsWith('powershell')) {
    return (
      flagName === '-c' ||
      flagName === '-command' ||
      flagName === '--command' ||
      flagName === '-encodedcommand' ||
      flagName === '-enc' ||
      flagName === '-ec'
    );
  }
  if (runnerBase === 'perl') {
    return flagName === '-e' || arg === '-E' || (/^-[a-zA-Z]+$/.test(arg) && /[eE]/.test(arg.slice(1)));
  }
  if (runnerBase === 'ruby') {
    return flagName === '-e' || (/^-[a-z]+$/i.test(arg) && arg.slice(1).includes('e'));
  }
  // node / bun / deno / tsx
  return (
    flagName === '-e' ||
    flagName === '--eval' ||
    flagName === '-p' ||
    flagName === '--print' ||
    (/^-[a-z]+$/i.test(arg) && /[ep]/.test(arg.slice(1)))
  );
}

function tokenizeHookCommand(cmd) {
  const tokens = [];
  if (typeof cmd !== 'string') return tokens;
  let i = 0;
  const len = cmd.length;
  while (i < len) {
    while (i < len && /\s/.test(cmd[i])) i++;
    if (i >= len) break;
    let tok = '';
    while (i < len && !/\s/.test(cmd[i])) {
      const ch = cmd[i];
      if (ch === '"' || ch === "'") {
        const quote = ch;
        i++;
        while (i < len && cmd[i] !== quote) {
          if (cmd[i] === '\\' && quote === '"' && i + 1 < len && (cmd[i + 1] === '"' || cmd[i + 1] === '\\')) {
            tok += cmd[i + 1];
            i += 2;
            continue;
          }
          tok += cmd[i++];
        }
        if (i < len && cmd[i] === quote) i++;
      } else {
        tok += cmd[i++];
      }
    }
    if (tok) tokens.push(tok);
  }
  return tokens;
}

function detectSlowUncachedRunner(rawCommand) {
  const tokens = tokenizeHookCommand(rawCommand);
  if (tokens.length === 0) return null;
  let idx = 0;
  while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) idx++;
  if (idx >= tokens.length) return null;

  let curTokens = tokens.slice(idx);
  const firstBase = path.win32.basename(curTokens[0]).toLowerCase();
  if ((firstBase === 'cmd' || firstBase === 'cmd.exe') && curTokens.length >= 3 && /^\/c$/i.test(curTokens[1])) {
    curTokens = curTokens.slice(2);
  } else if (
    (firstBase === 'bash' || firstBase === 'sh' || firstBase === 'zsh') &&
    curTokens.length >= 3 &&
    /^-[a-z]*c$/i.test(curTokens[1])
  ) {
    curTokens = tokenizeHookCommand(curTokens[2]);
    let innerIdx = 0;
    while (innerIdx < curTokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(curTokens[innerIdx])) innerIdx++;
    curTokens = curTokens.slice(innerIdx);
  }
  if (curTokens.length === 0) return null;

  const execBase = path.win32.basename(curTokens[0]).toLowerCase();
  let runner = null;
  let flagStartIdx = 1;
  let valueFlags = null;

  if (execBase === 'npx' || execBase === 'npx.cmd') {
    runner = 'npx';
    flagStartIdx = 1;
    valueFlags = NPX_VALUE_FLAGS;
  } else if (execBase === 'uvx' || execBase === 'uvx.exe') {
    runner = 'uvx';
    flagStartIdx = 1;
    valueFlags = UVX_VALUE_FLAGS;
  } else if ((execBase === 'npm' || execBase === 'npm.cmd') && curTokens[1]?.toLowerCase() === 'exec') {
    runner = 'npx';
    flagStartIdx = 2;
    valueFlags = NPX_VALUE_FLAGS;
  } else if (
    (execBase === 'uv' || execBase === 'uv.exe') &&
    curTokens[1]?.toLowerCase() === 'tool' &&
    curTokens[2]?.toLowerCase() === 'run'
  ) {
    runner = 'uvx';
    flagStartIdx = 3;
    valueFlags = UVX_VALUE_FLAGS;
  }
  if (!runner) return null;

  // Scan ONLY runner flags before the first positional package/command argument (or `--`)
  for (let k = flagStartIdx; k < curTokens.length; k++) {
    const tok = curTokens[k];
    if (!tok) continue;
    if (tok === '--' || !tok.startsWith('-')) break;
    const lower = tok.toLowerCase();
    if (lower === '--offline' || lower === '--no-install' || lower === '--no') {
      return null;
    }
    if (!lower.includes('=') && valueFlags && valueFlags.has(lower)) {
      k++;
    }
  }
  return runner;
}

function extractHookLocalScriptPath(rawCommand, { homeDir, baseDir, workDir, scope = 'Workspace' }) {
  const tokens = tokenizeHookCommand(rawCommand);
  if (tokens.length === 0) return null;
  let idx = 0;
  while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) idx++;
  if (idx >= tokens.length) return null;

  const first = tokens[idx];
  const firstBase = path.win32.basename(first).toLowerCase();
  let candidate = null;
  let invokedDirectly = false;
  let interpreterIsShell = false;

  if (HOOK_RUNNER_NAMES.has(firstBase)) {
    interpreterIsShell = SHELL_INTERPRETER_NAMES.has(firstBase);
    for (let j = idx + 1; j < tokens.length; j++) {
      const arg = tokens[j];
      if (!arg) continue;
      const lower = arg.toLowerCase();
      if (isHookInlineCodeFlag(firstBase, arg)) {
        return null;
      }
      if (arg === '--') {
        if (j + 1 < tokens.length) candidate = tokens[j + 1];
        break;
      }
      if ((firstBase.startsWith('pwsh') || firstBase.startsWith('powershell')) && (lower === '-file' || lower === '-f')) {
        if (j + 1 < tokens.length) candidate = tokens[j + 1];
        break;
      }
      if (arg.startsWith('-')) continue;
      if (
        /^[A-Za-z]:[\\/]/.test(arg) ||
        arg.startsWith('/') ||
        /^~[\\/]/.test(arg) ||
        arg.includes('/') ||
        arg.includes('\\') ||
        HOOK_SCRIPT_EXT_RE.test(arg)
      ) {
        candidate = arg;
      }
      break;
    }
  } else if (
    /^[A-Za-z]:[\\/]/.test(first) ||
    first.startsWith('/') ||
    /^~[\\/]/.test(first) ||
    /^\.\.?[\\/]/.test(first) ||
    first.includes('/') ||
    first.includes('\\')
  ) {
    candidate = first;
    invokedDirectly = true;
  }

  if (!candidate) return null;
  let expanded = candidate.trim();
  // Decide what is unresolved from the command text alone. The home and project paths that replace
  // `~`, `$HOME` and `$CLAUDE_PROJECT_DIR` may hold `$`, `%` or quotes (#652), so they are never rescanned.
  let unresolvedScan = expanded;
  if (workDir) unresolvedScan = unresolvedScan.replace(/\$\{CLAUDE_PROJECT_DIR\}|\$CLAUDE_PROJECT_DIR\b/g, '');
  if (homeDir) unresolvedScan = unresolvedScan.replace(/\$\{HOME\}|\$HOME\b/g, '');
  if (/\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|%[A-Za-z_][A-Za-z0-9_]*%|\$\(/.test(unresolvedScan)) return null;
  // Function replacers: a string replacement would read `$&` or `$'` inside the path as a pattern.
  if (workDir) {
    expanded = expanded.replace(/\$\{CLAUDE_PROJECT_DIR\}|\$CLAUDE_PROJECT_DIR\b/g, () => workDir);
  }
  if (homeDir) {
    expanded = expanded.replace(/\$\{HOME\}|\$HOME\b/g, () => homeDir);
  }
  if (/^~[\\/]/.test(expanded) && homeDir) {
    expanded = path.join(homeDir, expanded.slice(2));
  }
  if (isRemoteOrWslUncPathLocal(expanded)) return null;

  const isAbs = path.isAbsolute(expanded) || /^[A-Za-z]:[\\/]/.test(expanded);
  let resolved = null;
  if (isAbs) {
    resolved = expanded;
  } else if (scope === 'Global') {
    const candidates = [];
    if (workDir) candidates.push(path.resolve(workDir, expanded));
    if (baseDir && (!workDir || normalizeFsPath(baseDir) !== normalizeFsPath(workDir))) {
      candidates.push(path.resolve(baseDir, expanded));
    }
    resolved =
      candidates.find((cand) => {
        if (isRemoteOrWslUncPathLocal(cand) || isProtectedAuthFile(cand)) return false;
        const parentRes = resolveLocalPathSafe(path.dirname(cand), { rejectProtectedAuth: false });
        if (!parentRes.ok || !parentRes.isDirectory) return false;
        const leafPath = path.join(parentRes.path, path.basename(cand));
        if (isProtectedAuthFile(leafPath)) return false;
        const lst = lstatSafe(leafPath);
        return Boolean(lst && !lst.isSymbolicLink() && lst.isFile());
      }) || null;
  } else {
    resolved = baseDir ? path.resolve(baseDir, expanded) : null;
  }
  if (!resolved || isRemoteOrWslUncPathLocal(resolved) || isProtectedAuthFile(resolved)) return null;
  return { scriptPath: resolved, invokedDirectly, interpreterIsShell };
}

function hasCrlfShebangOnDisk(scriptPath) {
  if (!scriptPath || isProtectedAuthFile(scriptPath) || isRemoteOrWslUncPathLocal(scriptPath)) return false;
  // Walk ancestors component-by-component BEFORE touching leaf so parent symlinks/junctions to remote shares are rejected
  const parentRes = resolveLocalPathSafe(path.dirname(scriptPath), { rejectProtectedAuth: false });
  if (!parentRes.ok || !parentRes.isDirectory) return false;
  const leafPath = path.join(parentRes.path, path.basename(scriptPath));
  if (isProtectedAuthFile(leafPath) || isRemoteOrWslUncPathLocal(leafPath)) return false;

  // Reject leaf symlinks strictly before opening
  const lst = lstatSafe(leafPath);
  if (!lst || lst.isSymbolicLink() || !lst.isFile()) return false;

  // Verify canonical leaf identity & Windows 8.3 names, then single-FD bounded read (4 KiB max)
  const leafRes = resolveLocalPathSafe(leafPath, { rejectProtectedAuth: true });
  if (!leafRes.ok || !leafRes.isFile) return false;

  const readRes = readFileBoundedSingleFd(
    leafRes.path,
    MAX_HOOK_SHEBANG_READ_BYTES,
    leafRes.identity ? { expectedIdentity: leafRes.identity } : null
  );
  if (!readRes.ok || !readRes.text) return false;
  const firstNl = readRes.text.indexOf('\n');
  if (firstNl === -1) return false;
  const firstLine = readRes.text.slice(0, firstNl);
  return /^(?:\uFEFF)?#!/.test(firstLine) && firstLine.endsWith('\r');
}

function hasExplicitHookTimeout(entry, parentEntry = null) {
  for (const obj of [entry, parentEntry]) {
    if (!obj || typeof obj !== 'object') continue;
    for (const key of ['timeout', 'timeoutMs', 'timeoutSeconds', 'timeout_ms']) {
      if (typeof obj[key] === 'number' && Number.isFinite(obj[key]) && obj[key] > 0) {
        return true;
      }
    }
  }
  return false;
}

function extractSettingsHookRecords(obj, { harness, settingsPath, scope, disableAllHooks }) {
  const records = [];
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return records;
  if (disableAllHooks || !obj.hooks || typeof obj.hooks !== 'object' || Array.isArray(obj.hooks)) return records;

  const normSettingsPath = normalizeFsPath(settingsPath || '');
  for (const [event, rawEntries] of Object.entries(obj.hooks)) {
    const list = Array.isArray(rawEntries) ? rawEntries : [rawEntries];
    let idx = 0;
    for (const entry of list) {
      if (!entry) continue;
      if (typeof entry === 'string') {
        records.push({
          id: `hook:${harness}:${scope}:${normSettingsPath}:${event}:${++idx}`,
          harness,
          event,
          name: event,
          scope,
          path: settingsPath,
          command: entry,
          hasTimeout: false,
          timeoutKnown: true,
          isAsync: false,
          enabled: true,
        });
        continue;
      }
      if (typeof entry !== 'object') continue;
      const matcher = typeof entry.matcher === 'string' && entry.matcher.trim() ? entry.matcher.trim() : null;
      const nested = Array.isArray(entry.hooks) ? entry.hooks : [entry];
      for (const h of nested) {
        if (!h) continue;
        const enabled =
          entry.enabled !== false &&
          entry.disabled !== true &&
          (typeof h !== 'object' || (h.enabled !== false && h.disabled !== true));
        if (!enabled) continue;

        const explicitType =
          typeof h === 'object' && typeof h.type === 'string' && h.type.trim() ? h.type.trim().toLowerCase() : null;
        if (explicitType === 'prompt' || explicitType === 'agent' || explicitType === 'http') continue;
        if (typeof h === 'object' && !h.command && (h.prompt || h.url)) continue;

        const rawCmd = typeof h === 'string' ? h : typeof h.command === 'string' ? h.command.trim() : null;
        if (!rawCmd) continue;

        const isAsync = Boolean(
          (typeof h === 'object' && (h.async === true || h.background === true)) ||
            entry.async === true ||
            entry.background === true
        );
        records.push({
          id: `hook:${harness}:${scope}:${normSettingsPath}:${event}:${matcher || 'any'}:${++idx}`,
          harness,
          event,
          name: matcher ? `${event} (${matcher})` : event,
          scope,
          path: settingsPath,
          command: rawCmd,
          hasTimeout: hasExplicitHookTimeout(h, entry),
          timeoutKnown: true,
          isAsync,
          enabled: true,
        });
      }
    }
  }
  return records;
}

export function collectHookHygieneIssues(ecosystem, opts = {}) {
  const items = [];
  const issues = [];
  const homeDir = typeof opts.homeDir === 'string' && opts.homeDir.trim() ? opts.homeDir.trim() : null;
  const cwd = resolveOptionalCwd(opts);
  const hasDistinctWorkspace = Boolean(cwd && (!homeDir || normalizeFsPath(cwd) !== normalizeFsPath(homeDir)));

  const parsedSettingsPaths = new Set();
  const hookRecords = [];

  // 1. Read Claude Code settings layers on disk (respecting disableAllHooks precedence)
  if (homeDir || cwd) {
    const claudeLayers = [
      ...(homeDir
        ? [
            { path: path.join(homeDir, '.claude', 'settings.json'), scope: 'Global' },
            { path: path.join(homeDir, '.claude', 'settings.local.json'), scope: 'Global' },
          ]
        : []),
      ...(hasDistinctWorkspace
        ? [
            { path: path.join(cwd, '.claude', 'settings.json'), scope: 'Workspace' },
            { path: path.join(cwd, '.claude', 'settings.local.json'), scope: 'Workspace' },
          ]
        : []),
    ].map((layer) => ({ ...layer, obj: readJsonFileBoundedSafe(layer.path, false) }));

    let claudeDisableAll = false;
    for (const layer of claudeLayers) {
      if (layer.obj) {
        parsedSettingsPaths.add(normalizeFsPath(layer.path));
        if (typeof layer.obj.disableAllHooks === 'boolean') {
          claudeDisableAll = layer.obj.disableAllHooks;
        }
      }
    }
    for (const layer of claudeLayers) {
      if (!layer.obj) continue;
      hookRecords.push(
        ...extractSettingsHookRecords(layer.obj, {
          harness: 'claude',
          settingsPath: layer.path,
          scope: layer.scope,
          disableAllHooks: claudeDisableAll,
        })
      );
    }

    // 2. Read Gemini CLI settings on disk
    const geminiLayers = [
      ...(homeDir ? [{ path: path.join(homeDir, '.gemini', 'settings.json'), scope: 'Global' }] : []),
      ...(hasDistinctWorkspace ? [{ path: path.join(cwd, '.gemini', 'settings.json'), scope: 'Workspace' }] : []),
    ].map((layer) => ({ ...layer, obj: readJsonFileBoundedSafe(layer.path, false) }));

    let geminiDisableAll = false;
    for (const layer of geminiLayers) {
      if (layer.obj) {
        parsedSettingsPaths.add(normalizeFsPath(layer.path));
        if (typeof layer.obj.disableAllHooks === 'boolean') {
          geminiDisableAll = layer.obj.disableAllHooks;
        }
      }
    }
    for (const layer of geminiLayers) {
      if (!layer.obj) continue;
      hookRecords.push(
        ...extractSettingsHookRecords(layer.obj, {
          harness: 'gemini',
          settingsPath: layer.path,
          scope: layer.scope,
          disableAllHooks: geminiDisableAll,
        })
      );
    }
  }

  // 3. Also inspect enabled hooks provided directly in ecosystem.hooks (skipping any already parsed from settings on disk)
  for (const h of ecosystem?.hooks || []) {
    if (!h || typeof h !== 'object') continue;
    if (h.kind && h.kind !== 'hook') continue;
    if (h.enabled === false || h.disabled === true || h.status === 'disabled') continue;
    if (h.broken || h.status === 'broken') continue;
    if (typeof h.command !== 'string' || !h.command.trim()) continue;
    if (typeof h.path === 'string' && h.path && parsedSettingsPaths.has(normalizeFsPath(h.path))) continue;

    const harness = h.harness || h.harnessId || 'unknown';
    const hasTimeoutMetadata =
      Object.hasOwn(h, 'timeout') ||
      Object.hasOwn(h, 'timeoutMs') ||
      Object.hasOwn(h, 'timeoutSeconds') ||
      Object.hasOwn(h, 'timeout_ms');
    hookRecords.push({
      id: h.id || `hook:${harness}:${h.scope || 'Global'}:${normalizeFsPath(h.path || '')}:${h.event || h.name || 'hook'}`,
      harness,
      event: h.event || h.name || '',
      name: h.name || h.event || 'unnamed',
      scope: h.scope || 'Global',
      path: h.path || null,
      command: h.command.trim(),
      hasTimeout: hasExplicitHookTimeout(h),
      timeoutKnown: hasTimeoutMetadata,
      isAsync: Boolean(h.async === true || h.background === true),
      enabled: true,
    });
  }

  const seenCrlfKeys = new Set();
  const seenTimeoutKeys = new Set();
  const seenRunnerKeys = new Set();

  for (const h of hookRecords) {
    const baseDir =
      h.scope === 'Workspace' && cwd
        ? cwd
        : h.path
          ? (() => {
              const parent = path.dirname(h.path);
              const parentName = path.basename(parent).toLowerCase();
              return parentName === '.claude' || parentName === '.gemini' ? path.dirname(parent) : parent;
            })()
          : cwd || homeDir;

    // Never attach raw unredacted hook command strings to diagnostic item metadata
    const safeHookMeta = {
      id: h.id,
      harness: h.harness,
      event: h.event,
      name: h.name,
      scope: h.scope,
      path: h.path,
      hasTimeout: h.hasTimeout,
      isAsync: h.isAsync,
      enabled: h.enabled,
    };

    // A. Local script CRLF shebang detection (direct execution OR shell interpreters only; python/node accept CRLF natively)
    const scriptInfo = extractHookLocalScriptPath(h.command, {
      homeDir,
      baseDir,
      workDir: cwd || baseDir,
      scope: h.scope || 'Workspace',
    });
    if (scriptInfo && (scriptInfo.invokedDirectly || scriptInfo.interpreterIsShell) && hasCrlfShebangOnDisk(scriptInfo.scriptPath)) {
      const { scriptPath, invokedDirectly } = scriptInfo;
      const crlfKey = `hook-crlf:${h.harness}:${h.event}:${normalizeFsPath(scriptPath)}`;
      if (!seenCrlfKeys.has(crlfKey)) {
        seenCrlfKeys.add(crlfKey);
        issues.push({ kind: 'hook-crlf', harness: h.harness, event: h.event, scriptPath, invokedDirectly });
        const detail = invokedDirectly
          ? `Hook script (${scriptPath}) is invoked directly and has CRLF (\\r\\n) line endings on its #! shebang line, causing "bad interpreter: No such file or directory" failures on Linux/macOS/WSL. Fix: convert the file to LF line endings (e.g. dos2unix or .gitattributes "*.sh text eol=lf").`
          : `Hook script (${scriptPath}) has CRLF (\\r\\n) line endings on its #! shebang line. On Linux/macOS/WSL, CRLF breaks shell scripts with "$'\\r': command not found" / syntax errors and causes "bad interpreter" if executed directly. Fix: convert the file to LF line endings (e.g. dos2unix or .gitattributes "*.sh text eol=lf").`;
        items.push({
          key: crlfKey,
          kind: 'hook-crlf',
          severity: 'warn',
          title: `Hook ${h.name || h.event || 'unnamed'} (${h.harness}) — CRLF shebang`,
          subtitle: 'CRLF shebang',
          detail,
          harness: h.harness,
          path: scriptPath,
          configPath: h.path || null,
          sizeBytes: 0,
          hook: safeHookMeta,
          actions: h.path ? ['fix-hook-crlf', 'open-config', 'preview'] : ['fix-hook-crlf', 'preview'],
        });
      }
    }

    // B. Synchronous lifecycle hook timeout & slow uncached runner checks
    const eventLower = String(h.event || '').trim().toLowerCase();
    const isSyncLifecycle = !h.isAsync && SYNC_LIFECYCLE_HOOK_EVENTS.has(eventLower);
    if (!isSyncLifecycle) continue;

    if (h.timeoutKnown && !h.hasTimeout) {
      const timeoutKey = `hook-timeout:${h.id}`;
      if (!seenTimeoutKeys.has(timeoutKey)) {
        seenTimeoutKeys.add(timeoutKey);
        issues.push({ kind: 'hook-hygiene', hygieneKind: 'missing-timeout', harness: h.harness, event: h.event });
        items.push({
          key: timeoutKey,
          kind: 'hook-hygiene',
          hygieneKind: 'missing-timeout',
          severity: 'warn',
          title: `Hook ${h.name || h.event || 'unnamed'} (${h.harness}) — no timeout`,
          subtitle: 'no timeout',
          detail: `Synchronous ${h.event} hook omits an explicit "timeout" field and falls back to the harness's default command-hook timeout, which can stall turns if the command hangs. Fix: set a shorter explicit "timeout" value on this hook entry.`,
          harness: h.harness,
          path: h.path || null,
          sizeBytes: 0,
          hook: safeHookMeta,
          actions: h.path ? ['open-config', 'preview'] : [],
        });
      }
    }

    const slowRunner = detectSlowUncachedRunner(h.command);
    if (slowRunner) {
      const runnerKey = `hook-runner:${h.id}`;
      if (!seenRunnerKeys.has(runnerKey)) {
        seenRunnerKeys.add(runnerKey);
        issues.push({ kind: 'hook-hygiene', hygieneKind: 'slow-runner', harness: h.harness, event: h.event, runner: slowRunner });
        items.push({
          key: runnerKey,
          kind: 'hook-hygiene',
          hygieneKind: 'slow-runner',
          runner: slowRunner,
          severity: 'warn',
          title: `Hook ${h.name || h.event || 'unnamed'} (${h.harness}) — slow ${slowRunner} on hot path`,
          subtitle: `slow ${slowRunner}`,
          detail: `Synchronous ${h.event} hook invokes uncached "${slowRunner}" on a hot lifecycle path, adding startup/network latency and timeout risk on every trigger. Fix: invoke a pre-installed local binary/script directly or pass --offline with an explicit timeout.`,
          harness: h.harness,
          path: h.path || null,
          sizeBytes: 0,
          hook: safeHookMeta,
          actions: h.path ? ['open-config', 'preview'] : [],
        });
      }
    }
  }

  return { items, issues };
}
