import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync, spawn } from 'node:child_process';
import { IS_WIN, IS_WSL, isHomebrewCellarPath, normalizeFsPath } from './platform.js';
import { isWslInteropDir } from './inventory-cache.js';
import {
  getWinPathExts,
  hasCacheWipeOccurred,
  isExecutableFile as isStandardExecutableFile,
  isPathInsideDir,
  readCacheWipeMarker,
  withCacheWipeLock,
} from './fs-safe.js';
import { captureSubprocess, captureSubprocessSync } from './subprocess.js';
import { detectNodeRuntimeSync } from './node-runtime.js';
import { getActiveRegistry, loadBundledRegistry, resolveRegistryInstallAction, validateInstallAction } from './registry.js';
import { formatWorksWith } from './discover.js';
import { readFileBoundedSingleFd } from './diff.js';
import {
  buildSafeCmdBatchArgs,
  resolveWindowsCmdExe,
  resolveWindowsCommand,
  resolveWindowsNpmNodeShim,
  resolveWindowsPowerShellExe,
} from './updater.js';
import {
  checkLatestVersions,
  compareSemver,
  getBinaryVersionSignature,
  getCachedBinaryVersion,
  getVersionCachePath,
  readVersionCache,
  recordBinaryVersionCache,
} from './versions.js';
import { getLocalCacheWipeGeneration, isOfflineMode } from './net.js';

const SAFE_NPM_PKG_RE = /^(?:@[a-z0-9][a-z0-9._-]{0,63}\/)?[a-z0-9][a-z0-9._-]{0,127}$/;

let cachedTrustedBundledCmds = null;
function getTrustedBundledUtilityCmds() {
  if (cachedTrustedBundledCmds) return cachedTrustedBundledCmds;
  const set = new Set();
  try {
    const bundled = loadBundledRegistry();
    for (const u of bundled?.utilities || []) {
      for (const raw of [u?.checkCmd, ...(Array.isArray(u?.altCmds) ? u.altCmds : [])]) {
        if (typeof raw === 'string' && raw.trim()) {
          set.add(IS_WIN ? raw.trim().toLowerCase() : raw.trim());
        }
      }
    }
  } catch {}
  cachedTrustedBundledCmds = set;
  return set;
}

const HOME = os.homedir();
const DEFAULT_VERSION_TIMEOUT_MS = 1500;
const DEFAULT_PROBE_CONCURRENCY = 6;
const MAX_PROBE_CONCURRENCY = 16;
const MAX_PROBE_BUFFER_BYTES = 256 * 1024;
const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/;
const ANSI_CSI_RE_G = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const SEMVER_EXTRACT_RE = /\bv?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/;
const TWO_PART_VER_RE = /(?:^|[\s:/-])v?(\d+\.\d+)(?=$|[\s,;)(\r\n])/;
const GITHUB_HOMEPAGE_RE = /^https?:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9._-]*)\/([A-Za-z0-9][A-Za-z0-9._-]*)(?:\/)?$/i;

/**
 * Filter definitions for the unified `[1] Installed` view across all 6 item types + status/WSL filters.
 */
export const INSTALLED_UNIFIED_FILTERS = Object.freeze([
  { id: 'all', label: 'All' },
  { id: 'cli', label: 'CLI/TUI' },
  { id: 'app', label: 'Apps' },
  { id: 'utility', label: 'Utils' },
  { id: 'mcp', label: 'MCP' },
  { id: 'skill', label: 'Skills' },
  { id: 'lsp', label: 'LSP' },
  { id: 'updates', label: 'Updates' },
  { id: 'issues', label: 'Issues' },
  { id: 'wsl', label: 'WSL' },
]);

/**
 * Return true if `dir` is a Windows/WSL UNC path (`\\server\...`, `\\wsl$\...`, `\\wsl.localhost\...`, `//server/...`).
 */
export function isUncPath(dir) {
  if (typeof dir !== 'string') return false;
  const trimmed = dir.trim();
  return /^(?:\\\\|\/\/|\\\\\?\\UNC\\)/i.test(trimmed);
}

function isWindowsMountInWsl(dir) {
  // Shared with the host harness scan: `/mnt/<drive>` interop dirs are never probed synchronously (#260).
  return isWslInteropDir(dir, { isWsl: IS_WSL });
}

function isSafeCmdName(name) {
  if (typeof name !== 'string') return false;
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > 64) return false;
  if (CTRL_CHAR_RE.test(trimmed)) return false;
  if (trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..')) return false;
  return true;
}

function getEnvCaseInsensitive(env, key) {
  if (!env || typeof env !== 'object') return undefined;
  if (env[key] !== undefined) return env[key];
  const upper = key.toUpperCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === upper && v !== undefined) return v;
  }
  return undefined;
}

function findCheckoutRoot(startDir) {
  let cur = path.resolve(startDir);
  for (let i = 0; i < 32; i++) {
    try {
      if (fs.existsSync(path.join(cur, '.git'))) return cur;
    } catch {}
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

function isInsideOrEqualDir(candidate, rootDir) {
  const normCand = normalizeFsPath(candidate);
  const normRoot = normalizeFsPath(rootDir);
  if (!normCand || !normRoot) return false;
  if (normCand === normRoot) return true;
  const sep = normRoot.endsWith(path.sep) ? '' : path.sep;
  return normCand.startsWith(normRoot + sep);
}

function computeExcludedCheckoutRoots({ cwd = process.cwd(), homeDir = HOME, allowCwdPath = false } = {}) {
  const excludedRoots = [];
  if (allowCwdPath || typeof cwd !== 'string' || !cwd.trim()) return excludedRoots;
  const normHome = homeDir ? normalizeFsPath(homeDir) : null;
  const normOsHome = HOME ? normalizeFsPath(HOME) : null;
  const absCwd = path.resolve(cwd);
  const isFsRoot = path.dirname(absCwd) === absCwd;
  const isHomeCwd = Boolean(
    (normHome && normalizeFsPath(absCwd) === normHome) ||
      (normOsHome && normalizeFsPath(absCwd) === normOsHome)
  );
  if (!isHomeCwd && !isFsRoot) {
    excludedRoots.push(absCwd);
    try {
      const realCwd = fs.realpathSync(absCwd);
      if (normalizeFsPath(realCwd) !== normalizeFsPath(absCwd)) excludedRoots.push(realCwd);
    } catch {}
  }
  const gitRoot = findCheckoutRoot(absCwd);
  const normGitRoot = gitRoot ? normalizeFsPath(gitRoot) : null;
  if (
    gitRoot &&
    path.dirname(gitRoot) !== gitRoot &&
    (!normHome || normGitRoot !== normHome) &&
    (!normOsHome || normGitRoot !== normOsHome)
  ) {
    excludedRoots.push(gitRoot);
    try {
      const realRoot = fs.realpathSync(gitRoot);
      if (normalizeFsPath(realRoot) !== normalizeFsPath(gitRoot)) excludedRoots.push(realRoot);
    } catch {}
  }
  return excludedRoots;
}

function isExecutableInsideExcludedRoots(activePath, excludedRoots) {
  if (!activePath || !Array.isArray(excludedRoots) || excludedRoots.length === 0) return false;
  const targets = [path.resolve(activePath)];
  try {
    const real = fs.realpathSync(activePath);
    if (real) targets.push(real);
  } catch {}
  if (IS_WIN && /\.(?:cmd|bat)$/i.test(activePath)) {
    const shimTarget = resolveWindowsNpmNodeShim(activePath);
    if (shimTarget) {
      targets.push(path.resolve(shimTarget));
      try {
        const realShim = fs.realpathSync(shimTarget);
        if (realShim) targets.push(realShim);
      } catch {}
    }
  }
  return targets.some((t) => excludedRoots.some((root) => isInsideOrEqualDir(t, root)));
}

function isDirSafeForProbe(dir, excludedRoots) {
  if (typeof dir !== 'string') return false;
  const cleaned = dir.trim();
  if (!cleaned || isUncPath(cleaned) || isWindowsMountInWsl(cleaned) || !path.isAbsolute(cleaned)) {
    return false;
  }
  const absDir = path.resolve(cleaned);
  let realDir = absDir;
  try {
    realDir = fs.realpathSync(absDir);
  } catch {}
  return !excludedRoots.some((root) => isInsideOrEqualDir(absDir, root) || isInsideOrEqualDir(realDir, root));
}

function parseSafePathDirs(pathEnv, { cwd = process.cwd(), homeDir = HOME, allowCwdPath = false, isWin = IS_WIN } = {}) {
  const sep = isWin ? ';' : ':';
  const dirs = [];
  const dirSet = new Set();
  const safeProbeDirs = [];
  const excludedRoots = computeExcludedCheckoutRoots({ cwd, homeDir, allowCwdPath });
  for (const part of String(pathEnv || '').split(sep)) {
    const cleaned = part.trim().replace(/^"|"$/g, '').trim();
    if (!cleaned || isUncPath(cleaned) || isWindowsMountInWsl(cleaned)) continue;
    // Reject relative PATH entries (e.g. ".", "./bin", "node_modules/.bin") so CWD cannot hijack probes
    if (!path.isAbsolute(cleaned)) continue;
    const absDir = path.resolve(cleaned);
    const norm = normalizeFsPath(absDir);
    if (!norm || dirSet.has(norm)) continue;
    dirSet.add(norm);
    dirs.push(absDir);
    // Keep excluded checkout directories visible in PATH inventory, but omit them from probe env PATH
    if (isDirSafeForProbe(absDir, excludedRoots)) {
      safeProbeDirs.push(absDir);
    }
  }
  return { dirs, dirSet, safeProbeDirs, excludedRoots };
}

function buildSafeProbeEnv(baseEnv, safePathDirs, isWin = IS_WIN) {
  const sep = isWin ? ';' : ':';
  const env = {};
  for (const [k, v] of Object.entries(baseEnv || {})) {
    if (isWin && k.toLowerCase() === 'path') continue;
    if (!isWin && k === 'PATH') continue;
    env[k] = v;
  }
  const safePathStr = Array.isArray(safePathDirs) ? safePathDirs.join(sep) : '';
  if (isWin) {
    env.Path = safePathStr;
    env.NoDefaultCurrentDirectoryInExePath = '1';
  } else {
    env.PATH = safePathStr;
  }
  return env;
}

function buildWellKnownUserBinDirs(homeDir, appDataDir) {
  const raw = [
    path.join(homeDir, '.local', 'bin'),
    path.join(homeDir, '.cargo', 'bin'),
    ...(appDataDir ? [path.join(appDataDir, 'npm')] : []),
    path.join(homeDir, '.npm-global', 'bin'),
    path.join(homeDir, 'go', 'bin'),
    path.join(homeDir, '.bun', 'bin'),
    ...(!IS_WIN ? ['/opt/homebrew/bin', '/usr/local/bin'] : []),
  ];
  const dirs = [];
  const seen = new Set();
  for (const d of raw) {
    if (!d || isUncPath(d) || isWindowsMountInWsl(d)) continue;
    const norm = normalizeFsPath(d);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    dirs.push(d);
  }
  return dirs;
}

function isWindowsAppsExePath(candidate, isWin = IS_WIN) {
  if (!isWin || typeof candidate !== 'string') return false;
  const norm = normalizeCrossPlatformPath(candidate, true);
  if (!norm || !norm.endsWith('.exe')) return false;
  const lastSlash = norm.lastIndexOf('/');
  if (lastSlash <= 0) return false;
  const dirPart = norm.slice(0, lastSlash);
  return dirPart.endsWith('/microsoft/windowsapps');
}

function isWindowsAppExecutionAlias(candidate, fsOps = fs, isWin = IS_WIN) {
  if (!isWindowsAppsExePath(candidate, isWin)) return false;
  try {
    if (typeof fsOps.lstatSync === 'function') {
      const lst = fsOps.lstatSync(candidate);
      if (lst && typeof lst.isDirectory === 'function' && lst.isDirectory()) return false;
      if (lst) return true;
    }
  } catch (err) {
    const code = /** @type {{ code?: string }} */ (err)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    if (code === 'EACCES') return true;
  }
  try {
    if (typeof fsOps.existsSync === 'function' && fsOps.existsSync(candidate)) {
      return true;
    }
  } catch {}
  return false;
}

function isExecutableFile(candidate, fsOps = fs, isWin = IS_WIN) {
  if (isStandardExecutableFile(candidate, { fsOps, isWin })) return true;
  if (!isWin || !isWindowsAppsExePath(candidate, isWin)) return false;
  try {
    const st = fsOps.statSync(candidate);
    if (!st.isFile() && isWindowsAppExecutionAlias(candidate, fsOps, isWin)) {
      return true;
    }
    return false;
  } catch (err) {
    const code = /** @type {{ code?: string }} */ (err)?.code;
    if (code === 'EACCES' || code === 'EPERM' || code === 'UNKNOWN') {
      if (isWindowsAppExecutionAlias(candidate, fsOps, isWin)) {
        return true;
      }
      if (typeof fsOps.lstatSync !== 'function' && code === 'EACCES') {
        return true;
      }
    }
    return false;
  }
}

function findCommandInDirs(cmdNames, dirs, winExts, { fsOps = fs, isWin = IS_WIN } = {}) {
  for (const dir of dirs) {
    if (!dir || isUncPath(dir)) continue;
    for (const cmdName of cmdNames) {
      const lowerCmd = cmdName.toLowerCase();
      const hasWinExt = isWin && winExts.some((ext) => lowerCmd.endsWith(ext));
      const exts = isWin ? (hasWinExt ? [''] : winExts) : [''];
      for (const ext of exts) {
        const cand = path.join(dir, cmdName + ext);
        if (isExecutableFile(cand, fsOps, isWin)) {
          return { command: cmdName, path: cand, dir, ext: path.extname(cand).toLowerCase() };
        }
      }
    }
  }
  return null;
}

function isUvManagedExecutable(activePath) {
  if (!activePath || typeof activePath !== 'string') return false;
  const norm = activePath.replace(/\\/g, '/').toLowerCase();
  if (norm.includes('/uv/tools/')) return true;
  try {
    const real = fs.realpathSync(activePath).replace(/\\/g, '/').toLowerCase();
    if (real.includes('/uv/tools/')) return true;
  } catch {}
  // Check POSIX wrapper shebang (e.g. `#!/home/user/.local/share/uv/tools/<pkg>/bin/python`)
  // or small launcher scripts referencing `/uv/tools/` without reading large binaries.
  try {
    const fd = fs.openSync(activePath, 'r');
    try {
      const buf = Buffer.alloc(512);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      if (n > 2 && buf[0] === 0x23 && buf[1] === 0x21) {
        const firstLine = buf.subarray(0, n).toString('utf8').split(/\r?\n/)[0] || '';
        if (firstLine.replace(/\\/g, '/').toLowerCase().includes('/uv/tools/')) {
          return true;
        }
      }
    } finally {
      try { fs.closeSync(fd); } catch {}
    }
  } catch {}
  return false;
}

function normalizeCrossPlatformPath(p, isWin = IS_WIN) {
  if (typeof p !== 'string') return '';
  const cleaned = p.replace(/^"|"$/g, '').trim();
  if (!cleaned || isUncPath(cleaned)) return '';
  const normalized = isWin
    ? path.win32.normalize(cleaned.replace(/\//g, '\\')).replace(/\\/g, '/')
    : path.posix.normalize(cleaned.replace(/\\/g, '/'));
  const stripped = normalized.length > 1 && !/^[A-Za-z]:\/$/.test(normalized)
    ? normalized.replace(/\/+$/, '')
    : normalized;
  return isWin ? stripped.toLowerCase() : stripped;
}

function hasExactDirSegmentSequence(normFilePath, seq, caseInsensitive = false) {
  const lastSlash = normFilePath.lastIndexOf('/');
  if (lastSlash <= 0) return false;
  const dirPart = normFilePath.slice(0, lastSlash);
  const segs = dirPart.split('/').filter(Boolean);
  if (segs.length < seq.length) return false;
  const target = caseInsensitive ? seq.map((s) => s.toLowerCase()) : seq;
  const haystack = caseInsensitive ? segs.map((s) => s.toLowerCase()) : segs;
  for (let i = 0; i <= haystack.length - target.length; i++) {
    let ok = true;
    for (let j = 0; j < target.length; j++) {
      if (haystack[i + j] !== target[j]) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

const HARNESS_BUNDLED_BIN_RULES = Object.freeze([
  Object.freeze({
    harnessId: 'pi',
    harnessName: 'Pi Coding Agent',
    source: 'bundled (Pi)',
    homeRelDirs: [
      ['.pi', 'agent', 'bin'],
      ['.pi', 'bin'],
    ],
    localAppDataRelDirs: [],
  }),
  Object.freeze({
    harnessId: 'hermes',
    harnessName: 'Hermes Agent',
    source: 'bundled (Hermes)',
    homeRelDirs: [['.hermes', 'bin']],
    localAppDataRelDirs: [['hermes', 'bin']],
  }),
  Object.freeze({
    harnessId: 'opencode',
    harnessName: 'OpenCode',
    source: 'bundled (OpenCode)',
    homeRelDirs: [['.opencode', 'bin']],
    localAppDataRelDirs: [],
  }),
  Object.freeze({
    harnessId: 'grok',
    harnessName: 'Grok Build',
    source: 'bundled (Grok)',
    homeRelDirs: [['.grok', 'bin']],
    localAppDataRelDirs: [],
  }),
  Object.freeze({
    harnessId: 'claude',
    harnessName: 'Claude Code',
    source: 'bundled (Claude)',
    homeRelDirs: [['.claude', 'bin']],
    localAppDataRelDirs: [],
  }),
  Object.freeze({
    harnessId: 'codex',
    harnessName: 'OpenAI Codex CLI',
    source: 'bundled (Codex)',
    homeRelDirs: [['.codex', 'bin']],
    localAppDataRelDirs: [['Programs', 'OpenAI', 'Codex', 'bin']],
  }),
  Object.freeze({
    harnessId: 'aider',
    harnessName: 'Aider',
    source: 'bundled (Aider)',
    homeRelDirs: [['.aider', 'bin']],
    localAppDataRelDirs: [],
  }),
  Object.freeze({
    harnessId: 'goose',
    harnessName: 'Goose',
    source: 'bundled (Goose)',
    homeRelDirs: [['.goose', 'bin']],
    localAppDataRelDirs: [['Programs', 'Goose', 'bin']],
  }),
  Object.freeze({
    harnessId: 'agy',
    harnessName: 'Antigravity CLI',
    source: 'bundled (Antigravity)',
    homeRelDirs: [['.agy', 'bin']],
    localAppDataRelDirs: [['agy', 'bin']],
  }),
  Object.freeze({
    harnessId: 'herdr',
    harnessName: 'Herdr TUI',
    source: 'bundled (Herdr)',
    homeRelDirs: [['.herdr', 'packages', 'standalone', 'current']],
    localAppDataRelDirs: [['Programs', 'Herdr', 'bin']],
  }),
]);

/**
 * Detect whether a utility executable path lives inside a known harness-managed bin directory
 * (e.g. `~/.pi/agent/bin`, `%LOCALAPPDATA%/hermes/bin`, `~/.hermes/bin`, `~/.opencode/bin`, `~/.grok/bin`).
 * Uses cross-platform normalization and strict separator/segment boundaries to prevent prefix collisions
 * with sibling directories such as `.pi-extra` or `hermes-extra`.
 */
export function detectBundledUtilityHarness(activePath, opts = {}) {
  if (!activePath || typeof activePath !== 'string') return null;
  const isWin = typeof opts.platform === 'string' ? opts.platform === 'win32' : IS_WIN;
  const joinPath = isWin ? path.win32.join : path.posix.join;
  const hasExplicitHome = typeof opts.homeDir === 'string' && Boolean(opts.homeDir.trim());
  const homeDir = hasExplicitHome
    ? opts.homeDir.trim()
    : typeof opts.platform !== 'string' || opts.platform === process.platform
      ? HOME
      : '';
  const hasExplicitLocalAppData = typeof opts.localAppDataDir === 'string' && Boolean(opts.localAppDataDir.trim());
  const envObj = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const canReadEnv =
    (opts.env && typeof opts.env === 'object') ||
    typeof opts.platform !== 'string' ||
    opts.platform === process.platform;
  const envLocalAppData = canReadEnv
    ? String(getEnvCaseInsensitive(envObj, 'LOCALAPPDATA') || '').trim()
    : '';
  const localAppDataDir = hasExplicitLocalAppData
    ? opts.localAppDataDir.trim()
    : isWin
      ? !hasExplicitHome && envLocalAppData
        ? envLocalAppData
        : homeDir
          ? joinPath(homeDir, 'AppData', 'Local')
          : envLocalAppData
      : '';

  const candidates = [activePath];
  const realpathFn =
    typeof opts.realpathSync === 'function'
      ? opts.realpathSync
      : typeof opts.platform !== 'string' || opts.platform === process.platform
        ? fs.realpathSync
        : null;
  if (realpathFn) {
    try {
      const real = realpathFn(activePath);
      if (typeof real === 'string' && real && real !== activePath) {
        candidates.push(real);
      }
    } catch {}
  }

  for (const cand of candidates) {
    const normCand = normalizeCrossPlatformPath(cand, isWin);
    if (!normCand) continue;

    for (const rule of HARNESS_BUNDLED_BIN_RULES) {
      if (homeDir) {
        for (const rel of rule.homeRelDirs) {
          const normDir = normalizeCrossPlatformPath(joinPath(homeDir, ...rel), isWin);
          if (normDir && normCand.startsWith(`${normDir}/`)) {
            return {
              harnessId: rule.harnessId,
              harnessName: rule.harnessName,
              source: rule.source,
            };
          }
        }
      }
      if (localAppDataDir) {
        for (const rel of rule.localAppDataRelDirs) {
          const normDir = normalizeCrossPlatformPath(joinPath(localAppDataDir, ...rel), isWin);
          if (normDir && normCand.startsWith(`${normDir}/`)) {
            return {
              harnessId: rule.harnessId,
              harnessName: rule.harnessName,
              source: rule.source,
            };
          }
        }
      }
    }

    // Fallback when homeDir is not explicitly anchored: match exact directory segment sequences only
    if (!hasExplicitHome) {
      for (const rule of HARNESS_BUNDLED_BIN_RULES) {
        for (const rel of rule.homeRelDirs) {
          if (hasExactDirSegmentSequence(normCand, rel, isWin)) {
            return {
              harnessId: rule.harnessId,
              harnessName: rule.harnessName,
              source: rule.source,
            };
          }
        }
      }
    }
    if (!hasExplicitLocalAppData && isWin) {
      for (const rule of HARNESS_BUNDLED_BIN_RULES) {
        for (const rel of rule.localAppDataRelDirs) {
          if (hasExactDirSegmentSequence(normCand, ['appdata', 'local', ...rel], true)) {
            return {
              harnessId: rule.harnessId,
              harnessName: rule.harnessName,
              source: rule.source,
            };
          }
        }
      }
    }
  }

  return null;
}

export function classifyUtilitySource(activePath, activeDir, inPath, npmBinDir, opts = {}) {
  if (!activePath) return null;
  const isWin = typeof opts.platform === 'string' ? opts.platform === 'win32' : IS_WIN;
  const realpathSyncFn = typeof opts.realpathSync === 'function' ? opts.realpathSync : fs.realpathSync;
  const norm = activePath.replace(/\\/g, '/').toLowerCase();
  const normDir = activeDir ? normalizeFsPath(activeDir) : '';
  const normNpmBin = npmBinDir ? normalizeFsPath(npmBinDir) : '';

  // Homebrew Cellar formulas (including Node-based formulas under Cellar/<formula>/<ver>/libexec/lib/node_modules/)
  // must be classified as brew before /node_modules/ checks, while keeping Homebrew-Node global npm installs
  // under /opt/homebrew/lib/node_modules, /usr/local/lib/node_modules, or Linuxbrew lib/node_modules as npm.
  if (isHomebrewCellarPath(activePath, isWin)) return 'brew';

  let real = null;
  let realSlash = null;
  if (!isWin) {
    try {
      const realRaw = realpathSyncFn(activePath);
      if (typeof realRaw === 'string' && realRaw) {
        if (isHomebrewCellarPath(realRaw, isWin)) return 'brew';
        realSlash = realRaw.replace(/\\/g, '/');
        real = realSlash.toLowerCase();
      }
    } catch {}
  }

  const bundled = detectBundledUtilityHarness(activePath, opts);
  if (bundled) return bundled.source;

  if (
    (normNpmBin && normDir === normNpmBin) ||
    norm.includes('/appdata/roaming/npm/') ||
    norm.includes('/.npm-global/') ||
    norm.includes('/node_modules/')
  ) {
    return 'npm';
  }

  if (real) {
    if (real.includes('/node_modules/')) return 'npm';
    if (
      real.includes('/opt/homebrew/') ||
      real.includes('/linuxbrew/') ||
      /\/Cellar\/[A-Za-z0-9][A-Za-z0-9@._+-]*\/(?:\d[A-Za-z0-9._+-]*|HEAD(?:-[A-Za-z0-9._+-]+)?)\/(?:bin|sbin)\//.test(realSlash)
    ) {
      return 'brew';
    }
  }

  if (norm.includes('/.cargo/bin/')) return 'cargo';
  if (norm.includes('/opt/homebrew/') || norm.includes('/linuxbrew/') || norm.includes('/usr/local/cellar/')) {
    return 'brew';
  }
  if (isUvManagedExecutable(activePath)) return 'uv';
  // Before the `~/.local/bin` rule: a symlink there to an OS package binary belongs to that package (#458).
  if (!isWin) {
    // An injected realpath means a virtual filesystem: never mix it with real readlink results.
    const readlinkSyncFn =
      typeof opts.readlinkSync === 'function' ? opts.readlinkSync : realpathSyncFn === fs.realpathSync ? fs.readlinkSync : null;
    const osTarget = resolveOsPackageTarget(activePath, { realpathSync: realpathSyncFn, readlinkSync: readlinkSyncFn });
    const osKind = osTarget ? detectOsPackagePrefix(osTarget) : null;
    if (osKind === 'snap' || osKind === 'nix' || osKind === 'port') return osKind;
    if (osKind === 'system') {
      const resolver = opts.osPkgResolver;
      const owner = resolver && typeof resolver.resolve === 'function' ? resolver.resolve(osTarget) : null;
      return owner?.manager || 'system';
    }
  }
  if (norm.includes('/.local/bin/')) return 'user-bin';
  if (norm.includes('/go/bin/')) return 'go';
  if (norm.includes('/.bun/bin/')) return 'bun';
  if (norm.includes('/scoop/shims/')) return 'scoop';
  if (norm.includes('/winget/links/') || norm.includes('/microsoft/winget/packages/')) return 'winget';
  if (norm.includes('/chocolatey/bin/')) return 'choco';
  return inPath ? 'PATH' : 'user-bin';
}

/** Utility sources owned by an OS package manager: hm never auto-updates these (sudo / system state). */
export const OS_MANAGED_UTILITY_SOURCES = Object.freeze([
  'apt',
  'dnf',
  'yum',
  'zypper',
  'rpm',
  'pacman',
  'apk',
  'snap',
  'nix',
  'port',
  'system',
]);
const OS_MANAGED_UTILITY_SOURCE_SET = new Set(OS_MANAGED_UTILITY_SOURCES);

export function isOsManagedUtilitySource(source) {
  return typeof source === 'string' && OS_MANAGED_UTILITY_SOURCE_SET.has(source);
}

const OS_PKG_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9.+_@-]{0,127}$/;
const OS_PKG_PROBE_TIMEOUT_MS = 1500;
const OS_PKG_PROBE_ENV = Object.freeze({ PATH: '/usr/sbin:/usr/bin:/sbin:/bin', LC_ALL: 'C', LANG: 'C' });
const OS_PKG_CACHE_TTL_MS = 10 * 60 * 1000;
// Total wall time one scan may spend in ownership queries before the rest fall back to `system`.
const OS_PKG_PROBE_BUDGET_MS = 3000;
const TRUSTED_BREW_PREFIXES = new Set(['/opt/homebrew', '/usr/local', '/home/linuxbrew/.linuxbrew']);
const OS_SYSTEM_BIN_PREFIXES = ['/usr/bin/', '/bin/', '/usr/sbin/', '/sbin/'];
const sharedOsPkgOwnerCache = new Map();

function isSafeOsPkgName(name) {
  return typeof name === 'string' && OS_PKG_NAME_RE.test(name);
}

function toPosixAbsPath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.startsWith('/') || CTRL_CHAR_RE.test(rawPath)) return null;
  return path.posix.normalize(rawPath);
}

/**
 * Classify a POSIX executable path by OS-package-manager prefix:
 * `snap` (/snap/), `nix` (/nix/store/, /run/current-system/), `port` (/opt/local/), `system` (/usr/bin etc.).
 */
function detectOsPackagePrefix(rawPath) {
  const p = toPosixAbsPath(rawPath);
  if (!p) return null;
  if (p.startsWith('/snap/')) return 'snap';
  if (p.startsWith('/nix/store/') || p.startsWith('/run/current-system/')) return 'nix';
  if (p.startsWith('/opt/local/bin/') || p.startsWith('/opt/local/sbin/')) return 'port';
  if (OS_SYSTEM_BIN_PREFIXES.some((prefix) => p.startsWith(prefix))) return 'system';
  return null;
}

const MAX_SYMLINK_HOPS = 8;

/**
 * Return the first OS-package-owned path in the symlink chain of `rawPath` (itself included), or null.
 * The first hop wins over the final realpath: Debian's `/usr/bin/fdfind` points into `/usr/lib/`, and
 * `/snap/bin/*` points at `/usr/bin/snap`, so the fully resolved path names the wrong owner or none.
 */
function resolveOsPackageTarget(rawPath, { realpathSync, readlinkSync }) {
  let cur = toPosixAbsPath(rawPath);
  for (let hop = 0; cur && hop < MAX_SYMLINK_HOPS; hop++) {
    if (detectOsPackagePrefix(cur)) return cur;
    if (!readlinkSync) break;
    try {
      cur = toPosixAbsPath(path.posix.resolve(path.posix.dirname(cur), String(readlinkSync(cur))));
    } catch {
      break;
    }
  }
  // Symlinked parent directories are invisible to readlink on the full path.
  try {
    const real = toPosixAbsPath(realpathSync(rawPath));
    if (real && detectOsPackagePrefix(real)) return real;
  } catch {}
  return null;
}

function firstOutputLine(stdout) {
  if (typeof stdout !== 'string') return '';
  for (const line of stdout.split(/\r?\n/)) {
    const t = line.trim();
    if (t) return t;
  }
  return '';
}

function parseDpkgOwner(stdout) {
  if (typeof stdout !== 'string') return null;
  for (const line of stdout.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('diversion ')) continue;
    const idx = t.indexOf(': /');
    if (idx <= 0) continue;
    // `pkg: /path`, `pkg:amd64: /path`, or `pkg-a, pkg-b: /path`
    const name = t.slice(0, idx).split(',')[0].trim().split(':')[0];
    if (isSafeOsPkgName(name)) return name;
  }
  return null;
}

function parseSingleNameOwner(stdout) {
  const name = firstOutputLine(stdout);
  return isSafeOsPkgName(name) ? name : null;
}

function parseApkOwner(stdout) {
  const m = firstOutputLine(stdout).match(/ is owned by (\S+)$/);
  if (!m) return null;
  // `ripgrep-14.1.1-r0` -> `ripgrep`
  const name = m[1].replace(/-\d[^-]*-r\d+$/, '');
  return isSafeOsPkgName(name) ? name : null;
}

function parsePortOwner(stdout) {
  const m = firstOutputLine(stdout).match(/ is provided by: (\S+)$/);
  return m && isSafeOsPkgName(m[1]) ? m[1] : null;
}

// Absolute, root-owned query tool locations only: never resolve a package-query tool through PATH.
const OS_PKG_QUERY_TOOLS = Object.freeze([
  { id: 'dpkg', bins: ['/usr/bin/dpkg'], args: (p) => ['-S', p], parse: parseDpkgOwner },
  { id: 'rpm', bins: ['/usr/bin/rpm', '/bin/rpm'], args: (p) => ['-qf', '--qf', '%{NAME}\n', p], parse: parseSingleNameOwner },
  { id: 'pacman', bins: ['/usr/bin/pacman'], args: (p) => ['-Qoq', p], parse: parseSingleNameOwner },
  { id: 'apk', bins: ['/sbin/apk', '/usr/sbin/apk', '/usr/bin/apk'], args: (p) => ['info', '--who-owns', p], parse: parseApkOwner },
]);
const PORT_QUERY_TOOL = Object.freeze({
  id: 'port',
  bins: ['/opt/local/bin/port'],
  args: (p) => ['provides', p],
  parse: parsePortOwner,
});
const RPM_FRONTENDS = Object.freeze([
  { manager: 'zypper', bins: ['/usr/bin/zypper'] },
  { manager: 'dnf', bins: ['/usr/bin/dnf', '/usr/bin/dnf5'] },
  { manager: 'yum', bins: ['/usr/bin/yum'] },
]);

function defaultOsPkgProbeRunner(cmd, args) {
  return spawnSync(cmd, args, {
    shell: false,
    encoding: 'utf8',
    timeout: OS_PKG_PROBE_TIMEOUT_MS,
    env: { ...OS_PKG_PROBE_ENV },
    maxBuffer: MAX_PROBE_BUFFER_BYTES,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
}

function parseNixStorePackage(posixPath) {
  const m = typeof posixPath === 'string' ? posixPath.match(/^\/nix\/store\/[a-z0-9]{32}-([^/]+)\//) : null;
  if (!m) return null;
  const name = m[1].replace(/-\d[A-Za-z0-9.+_]*(?:-(?:bin|out|dev|man))?$/, '');
  return isSafeOsPkgName(name) ? name : null;
}

/**
 * Create a per-scan resolver that maps an executable path to the OS package manager that owns it.
 *
 * Probes run with `shell: false`, a fixed minimal env, absolute query-tool paths, and a short timeout.
 * Results are cached per path; a missing query tool (ENOENT) is remembered so it is never spawned twice.
 * `opts.runner(cmd, args)` (spawnSync-shaped result) and `opts.existsSync` are injectable for tests.
 *
 * @feature subprocess
 * @boundary Executes read-only OS package ownership queries (dpkg -S, rpm -qf, pacman -Qoq, apk info --who-owns, port provides).
 * @returns {{ resolve: (activePath: string) => ({ manager: string, packageName: string | null } | null) }}
 */
export function createOsPackageOwnerResolver(opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const injectedRunner = typeof opts.runner === 'function' ? opts.runner : null;
  const runner = injectedRunner || defaultOsPkgProbeRunner;
  const existsSyncFn = typeof opts.existsSync === 'function' ? opts.existsSync : fs.existsSync;
  const realpathSyncFn = typeof opts.realpathSync === 'function' ? opts.realpathSync : fs.realpathSync;
  const probesEnabled = opts.probes !== false && platform !== 'win32';
  const useSharedCache = !injectedRunner && typeof opts.existsSync !== 'function' && platform === process.platform;
  const cache = useSharedCache ? sharedOsPkgOwnerCache : new Map();
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  const readlinkSyncFn = typeof opts.readlinkSync === 'function' ? opts.readlinkSync : fs.readlinkSync;
  const budgetMs = Number.isFinite(opts.budgetMs) && opts.budgetMs >= 0 ? opts.budgetMs : OS_PKG_PROBE_BUDGET_MS;
  const missingBins = new Set();
  let rpmFrontend;
  let preferredToolId = null;
  let spentMs = 0;
  // Every answer of this scan, inconclusive ones too: a path is never queried twice by one resolver.
  const scanLocal = new Map();
  // Set when a probe timed out, failed to spawn, or the scan budget ran out: that answer is not cached.
  let inconclusive = false;

  const runTool = (tool, targetPath) => {
    for (const bin of tool.bins) {
      if (missingBins.has(bin)) continue;
      if (spentMs >= budgetMs) {
        inconclusive = true;
        return { ran: false, name: null };
      }
      let res = null;
      const startedAt = now();
      try {
        res = runner(bin, tool.args(targetPath));
      } catch {
        res = null;
      }
      spentMs += Math.max(0, now() - startedAt);
      if (!res || res.error?.code === 'ENOENT') {
        missingBins.add(bin);
        continue;
      }
      if (res.error) {
        // Timeout or spawn failure: stop querying this path instead of trying more candidates.
        inconclusive = true;
        return { ran: false, name: null };
      }
      if (res.status !== 0) return { ran: true, name: null };
      return { ran: true, name: tool.parse(typeof res.stdout === 'string' ? res.stdout : String(res.stdout ?? '')) };
    }
    return { ran: false, name: null };
  };

  const resolveRpmFrontend = () => {
    if (rpmFrontend === undefined) {
      rpmFrontend = 'rpm';
      for (const fe of RPM_FRONTENDS) {
        let found = false;
        try {
          found = fe.bins.some((b) => Boolean(existsSyncFn(b)));
        } catch {
          found = false;
        }
        if (found) {
          rpmFrontend = fe.manager;
          break;
        }
      }
    }
    return rpmFrontend;
  };

  const candidatePaths = (posixPath) => {
    const out = [posixPath];
    const add = (p) => {
      if (p && !out.includes(p) && detectOsPackagePrefix(p) === 'system') out.push(p);
    };
    try {
      add(toPosixAbsPath(realpathSyncFn(posixPath)));
    } catch {}
    // Merged-/usr distros record a file under only one of /bin/x and /usr/bin/x.
    for (const p of out.slice()) {
      add(p.startsWith('/usr/') ? p.slice(4) : `/usr${p}`);
    }
    return out.slice(0, 4);
  };

  const querySystemOwner = (posixPath) => {
    if (!probesEnabled || platform !== 'linux') return { manager: 'system', packageName: null };
    const tools = [...OS_PKG_QUERY_TOOLS].sort(
      (a, b) => Number(b.id === preferredToolId) - Number(a.id === preferredToolId)
    );
    const candidates = candidatePaths(posixPath);
    for (const tool of tools) {
      for (const cand of candidates) {
        const res = runTool(tool, cand);
        if (inconclusive) return { manager: 'system', packageName: null };
        if (!res.ran) break;
        if (res.name) {
          preferredToolId = tool.id;
          const manager = tool.id === 'dpkg' ? 'apt' : tool.id === 'rpm' ? resolveRpmFrontend() : tool.id;
          return { manager, packageName: res.name };
        }
      }
    }
    return { manager: 'system', packageName: null };
  };

  const compute = (posixPath) => {
    const kind = detectOsPackagePrefix(posixPath);
    if (kind === 'snap') {
      // /snap/bin/<snap> and /snap/bin/<snap>.<app> link to the snap launcher; an alias (rg) links to
      // `<snap>.<app>` (ripgrep.rg). Anything else: no package name, so no guessed command.
      let name = null;
      try {
        const target = String(readlinkSyncFn(posixPath));
        const own = path.posix.basename(posixPath);
        name = (target.includes('/') ? (path.posix.basename(target) === 'snap' ? own : '') : target).split('.')[0];
      } catch {}
      return { manager: 'snap', packageName: isSafeOsPkgName(name) ? name : null };
    }
    if (kind === 'port') {
      const res = probesEnabled ? runTool(PORT_QUERY_TOOL, posixPath) : { name: null };
      return { manager: 'port', packageName: res.name };
    }
    if (kind === 'system') return querySystemOwner(posixPath);
    if (kind === 'nix') {
      let nixPath = posixPath;
      if (!nixPath.startsWith('/nix/store/')) {
        // /run/current-system/... resolves into the store, which carries the package name.
        try {
          const real = toPosixAbsPath(realpathSyncFn(posixPath));
          if (real && real.startsWith('/nix/store/')) nixPath = real;
        } catch {}
      }
      return { manager: 'nix', packageName: parseNixStorePackage(nixPath) };
    }
    // A symlink from elsewhere (/usr/local/bin, ~/.local/bin, ~/.nix-profile) into an OS package path.
    const target = resolveOsPackageTarget(posixPath, { realpathSync: realpathSyncFn, readlinkSync: readlinkSyncFn });
    return target ? compute(target) : null;
  };

  return {
    resolve(activePath) {
      if (platform === 'win32') return null;
      const posixPath = toPosixAbsPath(activePath);
      if (!posixPath) return null;
      if (scanLocal.has(posixPath)) return scanLocal.get(posixPath);
      const hit = cache.get(posixPath);
      if (hit && (!useSharedCache || now() - hit.at < OS_PKG_CACHE_TTL_MS)) return hit.value;
      inconclusive = false;
      const value = compute(posixPath);
      scanLocal.set(posixPath, value);
      // A probe-less (cache-only) or inconclusive answer must not mask a later real probe.
      const needsProbe = Boolean(value) && (value.manager === 'system' || value.manager === 'port');
      if (!inconclusive && (probesEnabled || !needsProbe)) cache.set(posixPath, { value, at: now() });
      return value;
    },
  };
}

/**
 * Build the exact copyable upgrade command for an OS-/externally-managed utility, or null when no
 * precise command exists (unknown package name, plain `rpm`, or generic `system`).
 */
export function buildUtilityUpdateGuidance(source, packageName, opts = {}) {
  const pkg = isSafeOsPkgName(packageName) ? packageName : null;
  if (source === 'nix') {
    // Only NixOS has one known command. A user profile may be nix-env, `nix profile`, or home-manager,
    // and nix-darwin uses darwin-rebuild: no command is better than a wrong one.
    return opts.nixSystemProfile ? 'sudo nixos-rebuild switch --upgrade' : null;
  }
  if (!pkg) return null;
  switch (source) {
    case 'apt':
      return `sudo apt update && sudo apt install --only-upgrade ${pkg}`;
    case 'dnf':
      return `sudo dnf upgrade ${pkg}`;
    case 'yum':
      return `sudo yum update ${pkg}`;
    case 'zypper':
      return `sudo zypper update ${pkg}`;
    case 'pacman':
      return `sudo pacman -Syu ${pkg}`;
    case 'apk':
      return `sudo apk upgrade ${pkg}`;
    case 'snap':
      return `sudo snap refresh ${pkg}`;
    case 'port':
      return `sudo port selfupdate && sudo port upgrade ${pkg}`;
    case 'brew':
      return `brew upgrade ${pkg}`;
    case 'scoop':
      return opts.scoopGlobal ? `scoop update ${pkg} --global` : `scoop update ${pkg}`;
    case 'choco':
      return `choco upgrade ${pkg} -y`;
    default:
      return null;
  }
}

const BREW_KEG_FORMULA_RE = /^(.*?)\/Cellar\/([A-Za-z0-9][A-Za-z0-9@._+-]*)\/[^/]+\//;

/**
 * Resolve the Homebrew keg that owns `activePath` (never a cask): `{ formula, prefix }`, where
 * `prefix` is the Homebrew prefix that holds the Cellar.
 */
function resolveBrewKeg(activePath, opts = {}) {
  const realpathSyncFn = typeof opts.realpathSync === 'function' ? opts.realpathSync : fs.realpathSync;
  const paths = [activePath];
  try {
    paths.push(realpathSyncFn(activePath));
  } catch {}
  for (const p of paths) {
    if (typeof p !== 'string') continue;
    const slash = p.replace(/\\/g, '/');
    if (slash.includes('/Caskroom/')) return null;
    const m = slash.match(BREW_KEG_FORMULA_RE);
    if (m && isSafeOsPkgName(m[2])) return { formula: m[2], prefix: m[1] };
  }
  // No keg evidence (e.g. a pip script dropped into the brew prefix): do not guess a formula.
  return null;
}

/** Resolve the Scoop app that owns a `scoop/shims/<cmd>` shim from its sibling `.shim` file. */
function resolveScoopApp(activePath, opts = {}) {
  if (typeof activePath !== 'string' || !activePath) return null;
  const readFileSyncFn = typeof opts.readFileSync === 'function' ? opts.readFileSync : fs.readFileSync;
  const shimFile = activePath.replace(/\.[A-Za-z0-9]+$/, '') + '.shim';
  let text = '';
  try {
    text = String(readFileSyncFn(shimFile, 'utf8')).slice(0, 4096);
  } catch {
    return null;
  }
  const m = text.replace(/\\/g, '/').match(/\/scoop\/apps\/([A-Za-z0-9][A-Za-z0-9.+_-]*)\//i);
  return m && isSafeOsPkgName(m[1]) ? m[1] : null;
}

function isGlobalScoopPath(activePath) {
  return typeof activePath === 'string' && /[\\/]programdata[\\/]/i.test(activePath);
}

/**
 * Describe who owns an installed utility and how to upgrade it by hand.
 * @returns {{ osPackageManager: string | null, osPackageName: string | null, updateGuidance: string | null }}
 */
export function describeUtilityPackageOwner(u, source, activePath, opts = {}) {
  const none = { osPackageManager: null, osPackageName: null, updateGuidance: null };
  if (!activePath || typeof source !== 'string') return none;
  if (isOsManagedUtilitySource(source)) {
    const owner = opts.osPkgResolver && typeof opts.osPkgResolver.resolve === 'function' ? opts.osPkgResolver.resolve(activePath) : null;
    const packageName = owner && owner.manager === source ? owner.packageName : null;
    const posixPath = toPosixAbsPath(activePath);
    return {
      osPackageManager: source,
      osPackageName: packageName,
      updateGuidance: buildUtilityUpdateGuidance(source, packageName, {
        nixSystemProfile:
          (typeof opts.platform === 'string' ? opts.platform : process.platform) === 'linux' &&
          Boolean(posixPath && posixPath.startsWith('/run/current-system/')),
      }),
    };
  }
  if (source === 'brew') {
    const formula = resolveBrewKeg(activePath, opts)?.formula || null;
    return { osPackageManager: 'brew', osPackageName: formula, updateGuidance: buildUtilityUpdateGuidance('brew', formula) };
  }
  if (source === 'scoop') {
    const app = resolveScoopApp(activePath, opts);
    return {
      osPackageManager: 'scoop',
      osPackageName: app,
      updateGuidance: buildUtilityUpdateGuidance('scoop', app, { scoopGlobal: isGlobalScoopPath(activePath) }),
    };
  }
  if (source === 'choco') {
    // A Chocolatey shim does not record its package, and `choco upgrade <id>` installs an id that is
    // absent: only an explicit catalog `chocoPkg` yields a command, never a guess from the command name.
    const guess = isSafeOsPkgName(u?.chocoPkg) ? u.chocoPkg : null;
    return { osPackageManager: 'choco', osPackageName: guess, updateGuidance: buildUtilityUpdateGuidance('choco', guess) };
  }
  return none;
}

/**
 * Extract a clean semver string (e.g. `1.2.3`, `1.2.3-beta.1`) from `--version` output.
 */
export function extractSemver(text) {
  if (typeof text !== 'string' || !text) return null;
  const clean = text.replace(ANSI_CSI_RE_G, '');
  const m = clean.match(SEMVER_EXTRACT_RE);
  if (m) return m[1];
  const twoPart = clean.match(TWO_PART_VER_RE);
  return twoPart ? `${twoPart[1]}.0` : null;
}

function extractGithubRepoFromHomepage(homepage) {
  if (typeof homepage !== 'string' || !homepage.trim()) return null;
  const m = homepage.trim().match(GITHUB_HOMEPAGE_RE);
  if (!m) return null;
  const owner = m[1];
  const repo = m[2].replace(/\.git$/i, '');
  if (!owner || !repo || owner.endsWith('.') || repo.endsWith('.') || owner.includes('..') || repo.includes('..')) {
    return null;
  }
  return `${owner}/${repo}`;
}

export function resolveUtilityProbeInvocation(activePath, { env = process.env, versionArgs = ['--version'] } = {}) {
  if (!activePath || typeof activePath !== 'string' || CTRL_CHAR_RE.test(activePath)) return null;
  const ext = IS_WIN ? path.extname(activePath).toLowerCase() : '';
  let runCmd = activePath;
  let runArgs = [...versionArgs];
  let windowsVerbatimArguments = false;

  if (IS_WIN && (ext === '.cmd' || ext === '.bat')) {
    const nodeShimScript = resolveWindowsNpmNodeShim(activePath);
    if (nodeShimScript) {
      runCmd = process.execPath;
      runArgs = [nodeShimScript, ...versionArgs];
    } else {
      const cmdExe = resolveWindowsCmdExe({ env });
      if (!cmdExe) return null;
      try {
        runCmd = cmdExe;
        runArgs = buildSafeCmdBatchArgs(activePath, versionArgs);
        windowsVerbatimArguments = true;
      } catch {
        return null;
      }
    }
  } else if (IS_WIN && ext === '.ps1') {
    const resolvedPwsh = resolveWindowsCommand('pwsh', { env });
    let psExe = null;
    if (
      resolvedPwsh &&
      !resolvedPwsh.blockedCwdShadow &&
      !resolvedPwsh.isBatch &&
      typeof resolvedPwsh.path === 'string' &&
      path.isAbsolute(resolvedPwsh.path)
    ) {
      psExe = resolvedPwsh.path;
    } else {
      psExe = resolveWindowsPowerShellExe({ env });
    }
    if (!psExe) return null;
    runCmd = psExe;
    runArgs = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', activePath, ...versionArgs];
  }
  return { runCmd, runArgs, windowsVerbatimArguments };
}

function getUtilityVersionArgs(activePath, explicitVersionArgs = null) {
  if (Array.isArray(explicitVersionArgs) && explicitVersionArgs.length > 0) return explicitVersionArgs;
  const base = path.basename(String(activePath || '')).toLowerCase().replace(/\.(?:exe|cmd|bat|ps1)$/, '');
  if (base === 'go') return ['version'];
  return ['--version'];
}

function extractUtilityProbeVersion(text, activePath) {
  const base = path.basename(String(activePath || '')).toLowerCase().replace(/\.(?:exe|cmd|bat|ps1)$/, '');
  if (base === 'go') {
    const goMatch = String(text || '').match(/\bgo(\d+\.\d+(?:\.\d+)?)\b/i);
    if (goMatch) return goMatch[1];
  }
  return extractSemver(text);
}

function buildOfflineSafeProbeEnv(env) {
  return {
    ...(env && typeof env === 'object' ? env : process.env),
    // Prevent read-only `--version` / `go version` / `cargo --version` probes from triggering automatic toolchain downloads.
    GOTOOLCHAIN: 'local',
    RUSTUP_AUTO_INSTALL: '0',
    COREPACK_ENABLE_DOWNLOAD_PROMPT: '0',
    COREPACK_ENABLE_AUTO_PIN: '0',
    MISE_AUTO_INSTALL: '0',
    ASDF_AUTO_INSTALL: '0',
    UV_OFFLINE: '1',
    PIP_NO_INDEX: '1',
    NPM_CONFIG_OFFLINE: 'true',
    PNPM_CONFIG_OFFLINE: 'true',
  };
}

function probeUtilityVersion(activePath, { timeoutMs = DEFAULT_VERSION_TIMEOUT_MS, env = process.env, spawnSyncFn = spawnSync } = {}) {
  const safeTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.trunc(timeoutMs) : DEFAULT_VERSION_TIMEOUT_MS;
  const probeEnv = buildOfflineSafeProbeEnv(env);
  const spec = resolveUtilityProbeInvocation(activePath, { env: probeEnv, versionArgs: getUtilityVersionArgs(activePath) });
  if (!spec) return null;

  const res = captureSubprocessSync(spec.runCmd, spec.runArgs, {
    timeoutMs: safeTimeout,
    cwd: os.tmpdir(),
    windowsVerbatimArguments: spec.windowsVerbatimArguments,
    maxBuffer: MAX_PROBE_BUFFER_BYTES,
    env: probeEnv,
    spawnSync: spawnSyncFn,
  });
  if (!res.ok) return null;
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
  return extractUtilityProbeVersion(combined, activePath);
}

function cloneInstallAction(act) {
  if (!act || typeof act !== 'object' || typeof act.cmd !== 'string' || !act.cmd.trim()) return null;
  const cmd = act.cmd.trim();
  const args = Array.isArray(act.args) ? act.args.map((a) => String(a)) : [];
  const label = typeof act.label === 'string' && act.label.trim() ? act.label.trim() : `${cmd} ${args.join(' ')}`.trim();
  return { cmd, args, label };
}

function deriveUvUpgradeAction(rawAct) {
  const validated = validateInstallAction(rawAct);
  if (
    !validated ||
    validated.cmd !== 'uv' ||
    validated.args.length !== 3 ||
    validated.args[0] !== 'tool' ||
    validated.args[1] !== 'install'
  ) {
    return null;
  }
  const pkg = validated.args[2];
  return {
    cmd: 'uv',
    args: ['tool', 'upgrade', pkg],
    label: `uv tool upgrade ${pkg}`,
  };
}

function pickValidatedActionByCmd(u, targetCmd, preferWin = false) {
  const candidates = preferWin
    ? [u?.installWin, u?.install, u?.installMac]
    : [u?.install, u?.installWin, u?.installMac];
  for (const cand of candidates) {
    const validated = validateInstallAction(cand);
    if (validated && validated.cmd === targetCmd) {
      return cloneInstallAction(validated);
    }
  }
  return null;
}

function pickValidatedUvUpgrade(u) {
  for (const cand of [u?.install, u?.installWin, u?.installMac]) {
    const upgraded = deriveUvUpgradeAction(cand);
    if (upgraded) return upgraded;
  }
  return null;
}

const PYTHON_MANAGED_PATH_RE =
  /(?:^|\/)(?:site-packages|dist-packages|pipx\/venvs|uv\/tools|\.venv|venv|virtualenv|conda|miniconda\d*|anaconda\d*|mambaforge|pyenv(?:-win)?|python\d+(?:\.\d+)*\/scripts)\//i;
const POSIX_SYSTEM_PREFIXES = [
  '/usr/bin/',
  '/bin/',
  '/usr/sbin/',
  '/sbin/',
  '/usr/local/bin/',
  '/usr/local/sbin/',
  '/opt/homebrew/',
  '/home/linuxbrew/',
  '/nix/store/',
  '/run/current-system/',
  '/snap/',
];

function classifyExternalManagedPath(rawPath, isWin = IS_WIN) {
  const norm = normalizeCrossPlatformPath(rawPath, isWin);
  if (!norm) return null;
  const lower = norm.toLowerCase();

  if (lower.includes('/scoop/shims/')) return { kind: 'scoop', dir: null };
  if (lower.includes('/winget/links/') || lower.includes('/microsoft/winget/packages/')) {
    return { kind: 'winget', dir: null };
  }
  if (lower.includes('/programdata/chocolatey/')) return { kind: 'chocolatey', dir: null };
  if (isDynamicVersionManagerShim(rawPath)) {
    return { kind: 'shim', dir: null };
  }
  if (PYTHON_MANAGED_PATH_RE.test(lower) || (isWin && /\/python[^/]*\/scripts\//i.test(lower))) {
    return { kind: 'python', dir: null };
  }
  if (isHomebrewCellarPath(rawPath, isWin) || lower.includes('/opt/homebrew/') || lower.includes('/linuxbrew/')) {
    return { kind: 'brew', dir: null };
  }
  if (lower.startsWith('/nix/store/') || lower.startsWith('/run/current-system/')) {
    return { kind: 'nix', dir: '/nix/store' };
  }
  if (lower.startsWith('/snap/')) {
    return { kind: 'snap', dir: '/snap/bin' };
  }
  if (!isWin) {
    for (const prefix of POSIX_SYSTEM_PREFIXES) {
      if (lower.startsWith(prefix)) {
        return { kind: 'system', dir: prefix.replace(/\/$/, '') };
      }
    }
  } else {
    if (/^[a-z]:\/windows\//.test(lower)) return { kind: 'system', dir: 'Windows' };
    if (/^[a-z]:\/program files(?: \(x86\))?\//.test(lower)) return { kind: 'system', dir: 'Program Files' };
  }
  return null;
}

function isPythonScriptShebang(activePath) {
  try {
    const fd = fs.openSync(activePath, 'r');
    try {
      const buf = Buffer.alloc(256);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      if (n > 2 && buf[0] === 0x23 && buf[1] === 0x21) {
        const firstLine = (buf.subarray(0, n).toString('utf8').split(/\r?\n/)[0] || '').toLowerCase();
        return /(?:python|pipx|venv|conda|\/uv\/tools\/)/.test(firstLine);
      }
    } finally {
      try { fs.closeSync(fd); } catch {}
    }
  } catch {}
  return false;
}

function isUvExecutableBasename(rawPath, isWin = IS_WIN) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return false;
  const base = (isWin ? path.win32.basename(rawPath) : path.posix.basename(rawPath.replace(/\\/g, '/'))).toLowerCase();
  return base === 'uv' || base === 'uv.exe';
}

function hasPyvenvCfgForExecutable(rawPath, { isWin = IS_WIN, existsSyncFn = null } = {}) {
  if (!rawPath || typeof rawPath !== 'string' || typeof existsSyncFn !== 'function') return false;
  const pathMod = isWin ? path.win32 : path.posix;
  const binDir = pathMod.dirname(rawPath);
  const envRoot = pathMod.dirname(binDir);
  if (!envRoot || envRoot === binDir) return false;
  try {
    return Boolean(existsSyncFn(pathMod.join(envRoot, 'pyvenv.cfg')));
  } catch {
    return false;
  }
}

function readSafeRegularJsonFile(filePath, opts = {}) {
  if (typeof opts.readFileSync === 'function') {
    try {
      const text = opts.readFileSync(filePath, 'utf8');
      if (typeof text !== 'string' || !text.trim() || text.length > 64 * 1024) return null;
      return JSON.parse(text);
    } catch {
      return null;
    }
  }
  try {
    const lst = fs.lstatSync(filePath);
    if (lst.isSymbolicLink() || !lst.isFile()) return null;
    const res = readFileBoundedSingleFd(filePath, 64 * 1024);
    if (!res.ok || res.truncated || !res.text) return null;
    return JSON.parse(res.text);
  } catch {
    return null;
  }
}

function getUvReceiptCandidatePaths(opts = {}) {
  const isWin = typeof opts.platform === 'string' ? opts.platform === 'win32' : IS_WIN;
  const joinPath = isWin ? path.win32.join : path.posix.join;
  const envObj = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const readEnv = (key) => {
    const raw = getEnvCaseInsensitive(envObj, key);
    return typeof raw === 'string' && raw.trim() ? raw.trim() : '';
  };
  const homeDir =
    typeof opts.homeDir === 'string' && opts.homeDir.trim()
      ? opts.homeDir.trim()
      : readEnv('HOME') || readEnv('USERPROFILE') || HOME;

  const rawPaths = [];
  if (isWin) {
    const localAppData =
      (typeof opts.localAppDataDir === 'string' && opts.localAppDataDir.trim()) ||
      readEnv('LOCALAPPDATA') ||
      (homeDir ? joinPath(homeDir, 'AppData', 'Local') : '');
    const appData =
      (typeof opts.appDataDir === 'string' && opts.appDataDir.trim()) ||
      readEnv('APPDATA') ||
      (homeDir ? joinPath(homeDir, 'AppData', 'Roaming') : '');
    if (localAppData) rawPaths.push(joinPath(localAppData, 'uv', 'uv-receipt.json'));
    if (appData) rawPaths.push(joinPath(appData, 'uv', 'uv-receipt.json'));
  } else {
    const xdgConfig = readEnv('XDG_CONFIG_HOME');
    if (xdgConfig) rawPaths.push(joinPath(xdgConfig, 'uv', 'uv-receipt.json'));
    if (homeDir) rawPaths.push(joinPath(homeDir, '.config', 'uv', 'uv-receipt.json'));
  }

  const out = [];
  const seen = new Set();
  for (const p of rawPaths) {
    const norm = normalizeCrossPlatformPath(p, isWin);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(p);
  }
  return out;
}

function doesUvReceiptMatchDirs(receipt, targetDirs, isWin) {
  if (!receipt || typeof receipt !== 'object') return false;
  if (typeof receipt.install_prefix !== 'string' || !receipt.install_prefix.trim()) return false;
  if (receipt.binaries !== undefined) {
    if (!Array.isArray(receipt.binaries)) return false;
    const hasUvBin = receipt.binaries.some(
      (b) => typeof b === 'string' && (b.trim().toLowerCase() === 'uv' || b.trim().toLowerCase() === 'uv.exe')
    );
    if (!hasUvBin) return false;
  }
  let layout = 'hierarchical';
  if (receipt.install_layout !== undefined && receipt.install_layout !== null) {
    if (typeof receipt.install_layout !== 'string') return false;
    const trimmedLayout = receipt.install_layout.trim().toLowerCase();
    if (trimmedLayout === 'flat') {
      layout = 'flat';
    } else if (trimmedLayout === 'hierarchical' || trimmedLayout === '') {
      layout = 'hierarchical';
    } else {
      return false;
    }
  }
  const joinPath = isWin ? path.win32.join : path.posix.join;
  const prefixRaw = receipt.install_prefix.trim();
  const expectedDir =
    layout === 'flat'
      ? normalizeCrossPlatformPath(prefixRaw, isWin)
      : normalizeCrossPlatformPath(joinPath(prefixRaw, 'bin'), isWin);
  if (!expectedDir) return false;
  for (const dir of targetDirs) {
    const normDir = normalizeCrossPlatformPath(dir, isWin);
    if (!normDir) continue;
    if (normDir === expectedDir) return true;
  }
  return false;
}

function hasMatchingStandaloneUvReceipt(activePath, realPath, opts = {}) {
  const isWin = typeof opts.platform === 'string' ? opts.platform === 'win32' : IS_WIN;
  const dirFn = isWin ? path.win32.dirname : (p) => path.posix.dirname(p.replace(/\\/g, '/'));
  const targetDirs = [];
  if (activePath) targetDirs.push(dirFn(activePath));
  if (realPath && realPath !== activePath) targetDirs.push(dirFn(realPath));
  if (targetDirs.length === 0) return false;

  if (Object.prototype.hasOwnProperty.call(opts, 'uvReceipt')) {
    return doesUvReceiptMatchDirs(opts.uvReceipt, targetDirs, isWin);
  }
  if (typeof opts.platform === 'string' && opts.platform !== process.platform && typeof opts.readFileSync !== 'function') {
    return false;
  }
  for (const receiptPath of getUvReceiptCandidatePaths(opts)) {
    const receipt = readSafeRegularJsonFile(receiptPath, opts);
    if (doesUvReceiptMatchDirs(receipt, targetDirs, isWin)) return true;
  }
  return false;
}

function isStandaloneUvExecutable(u, source, opts = {}) {
  const isUvUtility = typeof u?.checkCmd === 'string' && u.checkCmd.trim().toLowerCase() === 'uv';
  if (!isUvUtility) return false;
  if (source !== 'user-bin' && source !== 'PATH') return false;

  const isWin = typeof opts.platform === 'string' ? opts.platform === 'win32' : IS_WIN;
  const activePath = typeof opts.activePath === 'string' && opts.activePath.trim() ? opts.activePath.trim() : null;
  if (!activePath || CTRL_CHAR_RE.test(activePath)) return false;

  if (!isUvExecutableBasename(activePath, isWin)) return false;
  if (detectBundledUtilityHarness(activePath, opts)) return false;
  if (classifyExternalManagedPath(activePath, isWin)) return false;

  const existsSyncFn =
    typeof opts.existsSync === 'function'
      ? opts.existsSync
      : typeof opts.platform !== 'string' || opts.platform === process.platform
        ? fs.existsSync
        : null;
  if (hasPyvenvCfgForExecutable(activePath, { isWin, existsSyncFn })) return false;

  const norm = normalizeCrossPlatformPath(activePath, isWin).toLowerCase();
  if (
    norm.includes('/.cargo/bin/') ||
    norm.includes('/go/bin/') ||
    norm.includes('/.bun/bin/') ||
    norm.includes('/node_modules/')
  ) {
    return false;
  }

  let real = null;
  const realpathFn =
    typeof opts.realpathSync === 'function'
      ? opts.realpathSync
      : typeof opts.platform !== 'string' || opts.platform === process.platform
        ? fs.realpathSync
        : null;
  if (realpathFn) {
    try {
      const resolved = realpathFn(activePath);
      if (typeof resolved === 'string' && resolved) {
        real = resolved;
        if (!isUvExecutableBasename(real, isWin)) return false;
        if (real !== activePath) {
          if (detectBundledUtilityHarness(real, opts)) return false;
          if (classifyExternalManagedPath(real, isWin)) return false;
          if (hasPyvenvCfgForExecutable(real, { isWin, existsSyncFn })) return false;
          const normReal = normalizeCrossPlatformPath(real, isWin).toLowerCase();
          if (
            normReal.includes('/.cargo/bin/') ||
            normReal.includes('/go/bin/') ||
            normReal.includes('/.bun/bin/') ||
            normReal.includes('/node_modules/')
          ) {
            return false;
          }
        }
      }
    } catch {}
  }

  if (typeof opts.platform !== 'string' || opts.platform === process.platform) {
    if (isPythonScriptShebang(activePath)) return false;
  }

  return hasMatchingStandaloneUvReceipt(activePath, real, opts);
}

/**
 * Return a human-readable explanation when an installed utility's automatic `updateAction` is withheld (`null`).
 */
export function buildUtilityUpdateWithheldReason({
  source = null,
  activePath = null,
  bundledByHarnessName = null,
  inExcludedCheckout = false,
  platform = process.platform,
  existsSync = null,
  osPackageName = null,
  updateGuidance = null,
} = {}) {
  if (inExcludedCheckout) {
    return 'Binary lives inside the current project checkout — automatic update is withheld for safety.';
  }
  if (isOsManagedUtilitySource(source) && source !== 'system') {
    const pkgNote = osPackageName ? ` (package ${osPackageName})` : '';
    return updateGuidance
      ? `Managed by ${source}${pkgNote} — update with \`${updateGuidance}\`.`
      : `Managed by ${source}${pkgNote} — update it with ${source}.`;
  }
  if (source === 'choco') {
    return updateGuidance
      ? `Managed by Chocolatey — update with \`${updateGuidance}\` from an elevated shell.`
      : 'Managed by Chocolatey — run `choco upgrade` to update.';
  }
  const isWin = platform === 'win32';
  const bundledLabel =
    typeof bundledByHarnessName === 'string' && bundledByHarnessName.trim()
      ? bundledByHarnessName.trim()
      : typeof source === 'string' && source.startsWith('bundled (') && source.endsWith(')')
        ? source.slice('bundled ('.length, -1).trim()
        : null;
  if (bundledLabel) {
    return `Bundled with ${bundledLabel} — update ${bundledLabel} or install a standalone copy.`;
  }
  if (source === 'brew') {
    return 'Managed by Homebrew — upgrade this package via Homebrew (`brew upgrade <formula>`).';
  }
  if (source === 'scoop') {
    return 'Managed by Scoop — upgrade this package via Scoop (`scoop update <app>`).';
  }
  if (source === 'winget') {
    return 'Managed by WinGet — upgrade this package via WinGet (`winget upgrade <id>`).';
  }
  if (source === 'bun') {
    return 'Installed via Bun — update with `bun update -g`.';
  }
  if (source === 'cargo') {
    return 'Installed via Cargo — update with `cargo install` or check the project homepage.';
  }
  if (source === 'go') {
    return 'Installed via Go — update with `go install` or check the project homepage.';
  }
  if (source === 'npm') {
    return 'Installed via npm — update manually with `npm update -g`.';
  }
  if (source === 'uv') {
    return 'Managed by uv tool — run `uv tool upgrade` to update.';
  }
  const existsSyncFn =
    typeof existsSync === 'function'
      ? existsSync
      : platform === process.platform
        ? fs.existsSync
        : null;
  if (activePath && hasPyvenvCfgForExecutable(activePath, { isWin, existsSyncFn })) {
    return 'Managed by a Python virtualenv (pyvenv.cfg) — update via pip inside that environment.';
  }
  const extManaged = activePath ? classifyExternalManagedPath(activePath, isWin) : null;
  if (extManaged) {
    if (extManaged.kind === 'system') {
      return `Managed by system package manager (${extManaged.dir}) — update via your OS package manager.`;
    }
    if (extManaged.kind === 'nix') {
      return 'Managed by Nix — update via your Nix profile or flake.';
    }
    if (extManaged.kind === 'snap') {
      return 'Managed by Snap — run `snap refresh` to update.';
    }
    if (extManaged.kind === 'chocolatey') {
      return 'Managed by Chocolatey — run `choco upgrade` to update.';
    }
    if (extManaged.kind === 'python') {
      return 'Managed by a Python environment — update via pip, pipx, or conda.';
    }
    if (extManaged.kind === 'shim') {
      return 'Managed by a version manager shim — update through your version manager.';
    }
    if (extManaged.kind === 'brew') {
      return 'Managed by Homebrew — upgrade this package via Homebrew (`brew upgrade <formula>`).';
    }
    if (extManaged.kind === 'scoop') {
      return 'Managed by Scoop — upgrade this package via Scoop (`scoop update <app>`).';
    }
    if (extManaged.kind === 'winget') {
      return 'Managed by WinGet — upgrade this package via WinGet (`winget upgrade <id>`).';
    }
  }
  if (source === 'user-bin') {
    return 'Installed manually in user bin — update manually.';
  }
  return 'Managed externally on PATH — update via the tool that installed it.';
}

/**
 * Resolve a validated, platform-appropriate standalone install action for a utility catalog/item object.
 */
export function resolveStandaloneUtilityInstallAction(item, opts = {}) {
  if (!item || typeof item !== 'object') return null;
  const sanitizedEntry = {
    installWin: validateInstallAction(item.installWin),
    installMac: validateInstallAction(item.installMac),
    installUnix: validateInstallAction(item.installUnix),
    installLinux: validateInstallAction(item.installLinux),
    install: validateInstallAction(item.install),
  };
  const chosen = resolveRegistryInstallAction(sanitizedEntry, 'utility', opts);
  if (!chosen || !chosen.cmd) return null;
  return cloneInstallAction(chosen);
}

const RUNNABLE_WIN_INSTALLER_EXTS = new Set(['.exe', '.cmd', '.bat', '.com']);

function getSafeWinInstallerExts(pathExtRaw) {
  const out = [];
  const seen = new Set();
  for (const ext of getWinPathExts(pathExtRaw ?? '.EXE;.CMD;.BAT;.PS1')) {
    if (!RUNNABLE_WIN_INSTALLER_EXTS.has(ext) || seen.has(ext)) continue;
    seen.add(ext);
    out.push(ext);
  }
  for (const fallback of ['.exe', '.cmd', '.bat', '.com']) {
    if (!seen.has(fallback)) {
      seen.add(fallback);
      out.push(fallback);
    }
  }
  return out;
}

function chooseTrustedNonCheckoutCwd(homeDir, excludedRoots, { tmpDir = os.tmpdir(), fsOps = fs } = {}) {
  for (const cand of [homeDir, tmpDir]) {
    if (typeof cand !== 'string' || !cand.trim()) continue;
    try {
      const abs = path.resolve(cand.trim());
      if (!fsOps.statSync(abs).isDirectory()) continue;
      if (isDirSafeForProbe(abs, excludedRoots)) return abs;
    } catch {}
  }
  return null;
}

/**
 * Resolve an installer executable (e.g. `cargo`, `npm`, `winget`, `brew`, `go`, `uv`) strictly outside
 * the current working directory and git checkout root, and return both a checkout-filtered `env` and
 * a trusted non-checkout `cwd` so child shebangs (e.g. `#!/usr/bin/env node`) cannot be hijacked.
 */
export function resolveStandaloneInstallerCommand(cmd, opts = {}) {
  if (typeof cmd !== 'string' || !cmd.trim() || CTRL_CHAR_RE.test(cmd)) {
    return { ok: false, blockedCheckout: false, error: 'Invalid standalone installer command.' };
  }
  const trimmedCmd = cmd.trim();
  const isWin = typeof opts.platform === 'string' ? opts.platform === 'win32' : IS_WIN;
  const fsOps = opts.fs && typeof opts.fs === 'object' ? opts.fs : fs;
  const envObj = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const hasExplicitHome = typeof opts.homeDir === 'string' && Boolean(opts.homeDir.trim());
  const homeDir = hasExplicitHome
    ? opts.homeDir.trim()
    : String(getEnvCaseInsensitive(envObj, 'HOME') || getEnvCaseInsensitive(envObj, 'USERPROFILE') || HOME);
  const cwd = typeof opts.cwd === 'string' && opts.cwd.trim() ? opts.cwd.trim() : process.cwd();
  const excludedRoots = computeExcludedCheckoutRoots({ cwd, homeDir, allowCwdPath: false });
  if (typeof opts.processCwd === 'string' && opts.processCwd.trim() && opts.processCwd.trim() !== cwd) {
    for (const extraRoot of computeExcludedCheckoutRoots({ cwd: opts.processCwd.trim(), homeDir, allowCwdPath: false })) {
      excludedRoots.push(extraRoot);
    }
  }
  const rawPathEnv =
    opts.pathEnv !== undefined
      ? String(opts.pathEnv || '')
      : String(getEnvCaseInsensitive(envObj, 'PATH') || '');
  const { dirs: allPathDirs, safeProbeDirs } = parseSafePathDirs(rawPathEnv, {
    cwd,
    homeDir,
    allowCwdPath: false,
    isWin,
  });
  const tmpDir = typeof opts.tmpDir === 'string' && opts.tmpDir.trim() ? opts.tmpDir.trim() : os.tmpdir();
  const safeCwd = chooseTrustedNonCheckoutCwd(homeDir, excludedRoots, { tmpDir, fsOps });
  if (!safeCwd) {
    return {
      ok: false,
      blockedCheckout: true,
      error: 'Refused to run installer: no safe working directory outside the current checkout.',
    };
  }
  const buildExecEnv = (resolvedExePath) => {
    const exeDir = path.dirname(resolvedExePath);
    // `safeProbeDirs` is only filtered against `cwd`: re-filter against EVERY excluded root (including the
    // active checkout `processCwd`) so a child shebang (`#!/usr/bin/env node`) cannot pick up a checkout binary.
    const dirs = safeProbeDirs.filter((d) => isDirSafeForProbe(d, excludedRoots));
    const seen = new Set(dirs.map((d) => normalizeFsPath(d)));
    if (exeDir && isDirSafeForProbe(exeDir, excludedRoots)) {
      const normExeDir = normalizeFsPath(exeDir);
      if (normExeDir && !seen.has(normExeDir)) dirs.push(exeDir);
    }
    return buildSafeProbeEnv(envObj, dirs, isWin);
  };

  const isExplicitPath = trimmedCmd.includes('/') || trimmedCmd.includes('\\');
  if (isExplicitPath) {
    if (isUncPath(trimmedCmd) || isWindowsMountInWsl(trimmedCmd) || !path.isAbsolute(trimmedCmd)) {
      return { ok: false, blockedCheckout: false, error: `Refused to launch unsafe installer path: ${trimmedCmd}` };
    }
    if (isExecutableInsideExcludedRoots(trimmedCmd, excludedRoots)) {
      return {
        ok: false,
        blockedCheckout: true,
        error: `Refused to run "${trimmedCmd}" from inside the current project checkout.`,
      };
    }
    if (!isExecutableFile(trimmedCmd, fsOps, isWin)) {
      return { ok: false, blockedCheckout: false, error: `Installer executable not found: ${trimmedCmd}` };
    }
    return { ok: true, path: trimmedCmd, env: buildExecEnv(trimmedCmd), cwd: safeCwd };
  }

  if (!isSafeCmdName(trimmedCmd)) {
    return { ok: false, blockedCheckout: false, error: `Unsafe installer command name: ${trimmedCmd}` };
  }

  const rawPathExt =
    opts.pathExt !== undefined
      ? opts.pathExt
      : getEnvCaseInsensitive(envObj, 'PATHEXT');
  const winExts = isWin ? getSafeWinInstallerExts(rawPathExt) : null;

  const explicitEnvAppData = opts.env ? getEnvCaseInsensitive(opts.env, 'APPDATA') : undefined;
  const rawAppData =
    typeof opts.appDataDir === 'string' && opts.appDataDir.trim()
      ? opts.appDataDir.trim()
      : explicitEnvAppData
        ? String(explicitEnvAppData).trim()
        : hasExplicitHome
          ? isWin
            ? path.join(homeDir, 'AppData', 'Roaming')
            : null
          : getEnvCaseInsensitive(process.env, 'APPDATA') || (isWin ? path.join(homeDir, 'AppData', 'Roaming') : null);
  const explicitEnvLocalAppData = opts.env ? getEnvCaseInsensitive(opts.env, 'LOCALAPPDATA') : undefined;
  const rawLocalAppData =
    typeof opts.localAppDataDir === 'string' && opts.localAppDataDir.trim()
      ? opts.localAppDataDir.trim()
      : explicitEnvLocalAppData
        ? String(explicitEnvLocalAppData).trim()
        : hasExplicitHome
          ? isWin
            ? path.join(homeDir, 'AppData', 'Local')
            : null
          : getEnvCaseInsensitive(process.env, 'LOCALAPPDATA') || (isWin ? path.join(homeDir, 'AppData', 'Local') : null);

  const fallbackDirs = [
    ...buildWellKnownUserBinDirs(homeDir, rawAppData),
    ...(isWin && rawLocalAppData
      ? [
          path.join(rawLocalAppData, 'Microsoft', 'WinGet', 'Links'),
          path.join(rawLocalAppData, 'Microsoft', 'WindowsApps'),
        ]
      : []),
  ];
  const candidateSafeDirs = [];
  const seenDirs = new Set();
  for (const dir of [...safeProbeDirs, ...fallbackDirs]) {
    if (!dir || !isDirSafeForProbe(dir, excludedRoots)) continue;
    const norm = normalizeFsPath(dir);
    if (!norm || seenDirs.has(norm)) continue;
    seenDirs.add(norm);
    candidateSafeDirs.push(dir);
  }

  let blockedCheckout = false;
  // Check whether the command exists inside an excluded checkout dir on PATH or CWD so error messaging is actionable
  const excludedPathDirs = allPathDirs.filter((d) => !isDirSafeForProbe(d, excludedRoots));
  for (const dir of [...excludedPathDirs, cwd]) {
    if (!dir || isUncPath(dir)) continue;
    const hitInCheckout = findCommandInDirs([trimmedCmd], [dir], winExts, { fsOps, isWin });
    if (hitInCheckout && isExecutableInsideExcludedRoots(hitInCheckout.path, excludedRoots)) {
      blockedCheckout = true;
      break;
    }
  }

  for (const dir of candidateSafeDirs) {
    const hit = findCommandInDirs([trimmedCmd], [dir], winExts, { fsOps, isWin });
    if (!hit) continue;
    if (isExecutableInsideExcludedRoots(hit.path, excludedRoots)) {
      blockedCheckout = true;
      continue;
    }
    return { ok: true, path: hit.path, env: buildExecEnv(hit.path), cwd: safeCwd };
  }

  return {
    ok: false,
    blockedCheckout,
    error: blockedCheckout
      ? `Refused to run "${trimmedCmd}" from inside the current project checkout; no safe "${trimmedCmd}" binary was found outside it on PATH.`
      : `Could not locate "${trimmedCmd}" outside the current project checkout on PATH.`,
  };
}

/**
 * Resolve a Discover/prerequisite install item (e.g. `cargo`, `brew`, `winget`) for execution outside
 * the active checkout: returns a copy of the item whose `defaultInstall.cmd` is the resolved absolute
 * binary, plus the safe `cwd` and checkout-filtered child `env` to start it with.
 *
 * @param {any} item
 * @param {{ resolver?: Function, env?: Record<string, string | undefined>, platform?: string, homeDir?: string, cwd?: string, processCwd?: string }} [opts]
 * @returns {{ ok: true, item: any, env?: Record<string, string | undefined>, cwd?: string } | { ok: false, error: string, blockedCheckout: boolean }}
 */
export function resolveInstallItemOutsideCheckout(item, opts = {}) {
  const cmd = item?.defaultInstall?.cmd;
  if (typeof cmd !== 'string' || !cmd.trim()) return { ok: true, item };
  const resolver = typeof opts.resolver === 'function' ? opts.resolver : resolveStandaloneInstallerCommand;
  const activeCwd = typeof opts.processCwd === 'string' && opts.processCwd.trim() ? opts.processCwd.trim() : process.cwd();
  const resolved = resolver(cmd, {
    cwd: typeof opts.cwd === 'string' && opts.cwd.trim() ? opts.cwd.trim() : activeCwd,
    processCwd: activeCwd,
    ...(opts.env && typeof opts.env === 'object' ? { env: opts.env } : {}),
    ...(typeof opts.platform === 'string' ? { platform: opts.platform } : {}),
    ...(typeof opts.homeDir === 'string' && opts.homeDir.trim() ? { homeDir: opts.homeDir } : {}),
  });
  if (!resolved?.ok || !resolved?.path) {
    return {
      ok: false,
      blockedCheckout: Boolean(resolved?.blockedCheckout),
      error: resolved?.error || `Refused to run "${cmd}" from inside the current project checkout.`,
    };
  }
  // An install action may configure its own working directory (a local npm prefix, for example). Keep it:
  // substituting the resolver's safe cwd would make a local install write to a different project. A
  // configured directory that is relative or inside the active checkout is refused, never replaced.
  const configuredCwd =
    typeof item.defaultInstall.cwd === 'string' && item.defaultInstall.cwd.trim() ? item.defaultInstall.cwd.trim() : null;
  if (configuredCwd) {
    const excludedRoots = computeExcludedCheckoutRoots({
      cwd: activeCwd,
      ...(typeof opts.homeDir === 'string' && opts.homeDir.trim() ? { homeDir: opts.homeDir } : {}),
    });
    // isDirSafeForProbe also checks the physical path, so a symlink or junction into the checkout is refused
    let realConfigured = null;
    try {
      realConfigured = fs.realpathSync(path.resolve(configuredCwd));
    } catch {}
    const unsafe =
      !realConfigured ||
      !isDirSafeForProbe(configuredCwd, excludedRoots) ||
      !isDirSafeForProbe(realConfigured, excludedRoots);
    if (unsafe) {
      return {
        ok: false,
        blockedCheckout: true,
        error: `Refused to run "${cmd}" in its configured working directory (${configuredCwd}): it is missing, relative, or resolves inside the current project checkout.`,
      };
    }
    // The child starts in the checked physical directory, not in a link that can be retargeted
    return {
      ok: true,
      item: { ...item, defaultInstall: { ...item.defaultInstall, cmd: resolved.path, cwd: realConfigured } },
      ...(resolved.env ? { env: resolved.env } : {}),
      cwd: realConfigured,
    };
  }
  return {
    ok: true,
    item: { ...item, defaultInstall: { ...item.defaultInstall, cmd: resolved.path } },
    ...(resolved.env ? { env: resolved.env } : {}),
    ...(resolved.cwd ? { cwd: resolved.cwd } : {}),
  };
}

/**
 * Determine whether a utility's current (e.g. bundled) directory precedes the expected standalone
 * install directory on `PATH`, honoring package-manager env overrides and never recommending deletion
 * of managed/bundled binaries.
 */
export function checkBundledPathPrecedence(activeDir, installAction, opts = {}) {
  const isWin = typeof opts.platform === 'string' ? opts.platform === 'win32' : IS_WIN;
  const joinPath = isWin ? path.win32.join : path.posix.join;
  const delim = isWin ? ';' : ':';
  const envObj = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const readEnv = (key) => {
    const raw = getEnvCaseInsensitive(envObj, key);
    return typeof raw === 'string' && raw.trim() ? raw.trim() : '';
  };

  const homeDir =
    typeof opts.homeDir === 'string' && opts.homeDir.trim()
      ? opts.homeDir.trim()
      : readEnv('HOME') || readEnv('USERPROFILE') || HOME;
  const rawPathEnv =
    opts.pathEnv !== undefined
      ? String(opts.pathEnv || '')
      : readEnv('PATH');

  const cmdBase = typeof installAction?.cmd === 'string'
    ? path.basename(installAction.cmd).replace(/\.(?:exe|cmd|bat)$/i, '').toLowerCase()
    : '';
  let expectedDirs = [];
  let uncertainDestination = false;

  if (cmdBase === 'cargo') {
    const cargoInstallRoot = readEnv('CARGO_INSTALL_ROOT');
    const cargoHome = readEnv('CARGO_HOME');
    if (cargoInstallRoot) expectedDirs = [joinPath(cargoInstallRoot, 'bin')];
    else if (cargoHome) expectedDirs = [joinPath(cargoHome, 'bin')];
    else expectedDirs = [joinPath(homeDir, '.cargo', 'bin')];
  } else if (cmdBase === 'go') {
    const goBin = readEnv('GOBIN');
    const goPathRaw = readEnv('GOPATH');
    const firstGoPath = goPathRaw
      ? goPathRaw.split(delim).map((p) => p.trim()).find(Boolean) || ''
      : '';
    if (goBin) expectedDirs = [goBin];
    else if (firstGoPath) expectedDirs = [joinPath(firstGoPath, 'bin')];
    else expectedDirs = [joinPath(homeDir, 'go', 'bin')];
  } else if (cmdBase === 'npm') {
    const npmPrefix = readEnv('NPM_CONFIG_PREFIX');
    if (npmPrefix) {
      expectedDirs = isWin ? [npmPrefix] : [joinPath(npmPrefix, 'bin')];
    } else {
      // Without an explicit NPM_CONFIG_PREFIX, npm global bin varies across nvm/fnm/volta/Homebrew/.npmrc
      uncertainDestination = true;
    }
  } else if (cmdBase === 'brew') {
    const brewPrefix = readEnv('HOMEBREW_PREFIX');
    if (brewPrefix) {
      expectedDirs = [joinPath(brewPrefix, 'bin')];
    } else if (!isWin) {
      let resolvedBrew =
        typeof opts.brewPath === 'string' && opts.brewPath.trim()
          ? opts.brewPath.trim()
          : typeof opts.resolvedInstallerPath === 'string' && opts.resolvedInstallerPath.trim()
            ? opts.resolvedInstallerPath.trim()
            : typeof installAction?.cmd === 'string' &&
                (installAction.cmd.includes('/') || installAction.cmd.includes('\\'))
              ? installAction.cmd.trim()
              : '';
      if (!resolvedBrew && (typeof opts.platform !== 'string' || opts.platform === process.platform)) {
        const probe = resolveStandaloneInstallerCommand('brew', {
          env: envObj,
          pathEnv: rawPathEnv,
          homeDir,
          fs: opts.fs,
        });
        if (probe.ok && probe.path) resolvedBrew = probe.path;
      }
      const brewDir = resolvedBrew ? path.posix.dirname(resolvedBrew.replace(/\\/g, '/')) : '';
      if (brewDir && brewDir !== '.' && brewDir.startsWith('/')) {
        expectedDirs = [brewDir];
      } else {
        uncertainDestination = true;
      }
    } else {
      uncertainDestination = true;
    }
  } else if (cmdBase === 'uv') {
    const uvToolBin = readEnv('UV_TOOL_BIN_DIR');
    const xdgBin = readEnv('XDG_BIN_HOME');
    if (uvToolBin) expectedDirs = [uvToolBin];
    else if (xdgBin) expectedDirs = [xdgBin];
    else expectedDirs = [joinPath(homeDir, '.local', 'bin')];
  } else {
    // WinGet installers may write to WinGet\Links, Program Files, or AppData\Local\Programs;
    // unknown package managers likewise have no single guaranteed destination bin directory.
    uncertainDestination = true;
  }

  const pathEntries = rawPathEnv
    .split(delim)
    .map((p) => p.replace(/^"|"$/g, '').trim())
    .filter(Boolean);
  const normPathEntries = pathEntries.map((p) => normalizeCrossPlatformPath(p, isWin));
  const normActiveDir = activeDir ? normalizeCrossPlatformPath(activeDir, isWin) : '';
  const activeIdx = normActiveDir ? normPathEntries.indexOf(normActiveDir) : -1;

  const harnessLabel = typeof opts.bundledByHarnessName === 'string' && opts.bundledByHarnessName.trim()
    ? opts.bundledByHarnessName.trim()
    : null;

  if (uncertainDestination || expectedDirs.length === 0) {
    return {
      bundledPrecedesStandalone: false,
      overwritesActiveCopy: false,
      uncertainDestination: true,
      activeDir: activeDir || null,
      standaloneDir: null,
      note: activeIdx >= 0 && activeDir
        ? `Installs a standalone copy via ${installAction?.label || 'package manager'}. Because ${activeDir} is on PATH, if the ${harnessLabel ? 'bundled' : 'current'} copy still runs afterward, reorder PATH or invoke the standalone binary by its full path.`
        : harnessLabel
          ? `Installs a standalone copy managed independently of ${harnessLabel}.`
          : `Installs a standalone copy via ${installAction?.label || 'package manager'}.`,
    };
  }

  let standaloneIdx = -1;
  let matchedStandaloneDir = expectedDirs[0] || null;
  for (const cand of expectedDirs) {
    const normCand = normalizeCrossPlatformPath(cand, isWin);
    if (!normCand) continue;
    const idx = normPathEntries.indexOf(normCand);
    if (idx >= 0 && (standaloneIdx === -1 || idx < standaloneIdx)) {
      standaloneIdx = idx;
      matchedStandaloneDir = pathEntries[idx];
    }
  }

  const realpathFn =
    typeof opts.realpathSync === 'function'
      ? opts.realpathSync
      : typeof opts.platform !== 'string' || opts.platform === process.platform
        ? fs.realpathSync
        : null;
  const canonicalizeDir = (dir) => {
    if (!dir) return '';
    let resolved = dir;
    if (realpathFn) {
      try {
        const real = realpathFn(dir);
        if (typeof real === 'string' && real) resolved = real;
      } catch {}
    }
    return normalizeCrossPlatformPath(resolved, isWin);
  };
  const normStandaloneDir = matchedStandaloneDir ? normalizeCrossPlatformPath(matchedStandaloneDir, isWin) : '';
  const canonActiveDir = canonicalizeDir(activeDir);
  const canonStandaloneDir = canonicalizeDir(matchedStandaloneDir);
  const overwritesActiveCopy = Boolean(
    activeDir &&
      matchedStandaloneDir &&
      ((normActiveDir && normStandaloneDir && normActiveDir === normStandaloneDir) ||
        (canonActiveDir && canonStandaloneDir && canonActiveDir === canonStandaloneDir))
  );

  if (overwritesActiveCopy) {
    return {
      bundledPrecedesStandalone: false,
      overwritesActiveCopy: true,
      uncertainDestination: false,
      activeDir: activeDir || null,
      standaloneDir: matchedStandaloneDir,
      note: `Note: this installs into ${matchedStandaloneDir}, replacing your current copy in place.`,
    };
  }

  if (activeIdx >= 0 && standaloneIdx >= 0 && activeIdx < standaloneIdx) {
    return {
      bundledPrecedesStandalone: true,
      overwritesActiveCopy: false,
      uncertainDestination: false,
      activeDir: activeDir || null,
      standaloneDir: matchedStandaloneDir,
      note: `Note: ${activeDir} precedes ${matchedStandaloneDir} on PATH — reorder PATH or invoke the standalone binary by its full path so it runs first.`,
    };
  }
  if (activeIdx >= 0 && standaloneIdx === -1 && matchedStandaloneDir) {
    return {
      bundledPrecedesStandalone: true,
      overwritesActiveCopy: false,
      uncertainDestination: false,
      activeDir: activeDir || null,
      standaloneDir: matchedStandaloneDir,
      note: `Note: ${activeDir} is on PATH and ${matchedStandaloneDir} is not ahead of it — add ${matchedStandaloneDir} ahead on PATH or invoke the standalone binary by its full path after installing.`,
    };
  }
  return {
    bundledPrecedesStandalone: false,
    overwritesActiveCopy: false,
    uncertainDestination: false,
    activeDir: activeDir || null,
    standaloneDir: matchedStandaloneDir,
    note: harnessLabel
      ? `Installs a standalone copy managed independently of ${harnessLabel}.`
      : `Installs a standalone copy via ${installAction?.label || 'package manager'}.`,
  };
}

export function buildUtilityUpdateAction(u, source = null, opts = {}) {
  const isWin = typeof opts.platform === 'string' ? opts.platform === 'win32' : IS_WIN;
  const hasSafeNpm = typeof u?.npmPkg === 'string' && SAFE_NPM_PKG_RE.test(u.npmPkg.trim());
  const makeValidatedNpm = () => {
    if (!hasSafeNpm) return null;
    const pkg = u.npmPkg.trim();
    const candidate = {
      cmd: 'npm',
      args: ['install', '-g', `${pkg}@latest`],
      label: `npm install -g ${pkg}@latest`,
    };
    return validateInstallAction(candidate) ? candidate : null;
  };

  const toUpdateAction = (rawAct) => {
    const validated = validateInstallAction(rawAct);
    if (!validated) return null;
    if (validated.cmd === 'uv') {
      return deriveUvUpgradeAction(validated);
    }
    return cloneInstallAction(validated);
  };

  // For installed utilities (source !== null), only offer an automatic update command when
  // the detected package manager owns the active binary (never overwrite distro /usr/bin, brew, etc.).
  if (source !== null && source !== undefined) {
    if (typeof source === 'string' && source.startsWith('bundled (')) {
      return null;
    }
    if (source === 'npm') {
      return makeValidatedNpm() || pickValidatedActionByCmd(u, 'npm');
    }
    if (source === 'cargo') {
      // Select cargo action directly even on Windows where installWin (WinGet) is preferred for fresh installs.
      return pickValidatedActionByCmd(u, 'cargo');
    }
    if (source === 'go') {
      return pickValidatedActionByCmd(u, 'go');
    }
    if (source === 'winget') {
      return isWin ? pickValidatedActionByCmd(u, 'winget', true) : null;
    }
    if (source === 'uv') {
      return pickValidatedUvUpgrade(u);
    }
    if (source === 'brew' && !isWin && opts.activePath) {
      // `brew upgrade <formula>` needs no sudo and only touches the keg that owns the active binary.
      // Run the brew that owns the keg (an Intel and an ARM Homebrew can coexist); a custom prefix is
      // guidance only.
      const keg = resolveBrewKeg(opts.activePath, opts);
      if (!keg || !TRUSTED_BREW_PREFIXES.has(keg.prefix)) return null;
      return {
        cmd: path.posix.join(keg.prefix, 'bin', 'brew'),
        args: ['upgrade', keg.formula],
        label: `brew upgrade ${keg.formula}`,
      };
    }
    if (source === 'scoop' && isWin && opts.activePath && !isGlobalScoopPath(opts.activePath)) {
      // User-scope Scoop only: a global Scoop app needs an elevated shell.
      const app = resolveScoopApp(opts.activePath, opts);
      return app ? { cmd: 'scoop', args: ['update', app], label: `scoop update ${app}` } : null;
    }
    if (isStandaloneUvExecutable(u, source, opts)) {
      const cmd = typeof opts.activePath === 'string' && opts.activePath.trim() ? opts.activePath.trim() : 'uv';
      return {
        cmd,
        args: ['self', 'update'],
        label: 'uv self update',
      };
    }
    // OS package managers (apt/dnf/yum/zypper/pacman/apk/snap/nix/port/system), choco, generic PATH or
    // user-bin (e.g. pipx/manual ~/.local/bin), bun, or unknown ownership: no automatic update
    return null;
  }

  // Uninstalled catalog metadata fallback
  if (hasSafeNpm) {
    return makeValidatedNpm();
  }
  const resolved = resolveRegistryInstallAction(u, 'utility', opts);
  const resolvedUpd = toUpdateAction(resolved);
  if (resolvedUpd) return resolvedUpd;
  const primaryUpd = toUpdateAction(u?.install);
  if (primaryUpd) return primaryUpd;
  if (isWin) {
    const winFallback = toUpdateAction(u?.installWin);
    if (winFallback) return winFallback;
  }
  return null;
}

/**
 * The command that uninstalls a catalog utility, LSP or MCP package through the package manager that
 * owns its active binary (#614), or null when hm cannot do it safely (OS packages, `go install`,
 * bundled copies, unknown owners). Package names come only from validated catalog install actions.
 *
 * @param {any} u Catalog/Discover item.
 * @param {string | null} source `classifyUtilitySource` result for the active binary.
 * @param {{ platform?: string, activePath?: string, realpathSync?: Function, readFileSync?: Function }} [opts]
 * @returns {{ cmd: string, args: string[], label: string } | null}
 */
export function buildUtilityUninstallAction(u, source, opts = {}) {
  const isWin = typeof opts.platform === 'string' ? opts.platform === 'win32' : IS_WIN;
  if (typeof source !== 'string' || source.startsWith('bundled (')) return null;
  const pick = (cmd) => {
    for (const cand of [u?.install, u?.installWin, u?.installMac, u?.installUnix, u?.installLinux, u?.defaultInstall]) {
      const v = validateInstallAction(cand);
      if (v && v.cmd === cmd) return v;
    }
    return null;
  };
  const make = (cmd, args) => ({ cmd, args, label: `${path.basename(cmd)} ${args.join(' ')}` });
  if (source === 'npm') {
    // `pkg@latest` -> `pkg`; a scoped name keeps its leading `@`.
    const strip = (spec) => spec.replace(/(?!^)@[^/]*$/, '');
    const pkgs =
      typeof u?.npmPkg === 'string' && SAFE_NPM_PKG_RE.test(u.npmPkg.trim())
        ? [u.npmPkg.trim()]
        : (pick('npm')?.args.slice(2) || []).map(strip).filter((p) => SAFE_NPM_PKG_RE.test(p));
    return pkgs.length ? make('npm', ['uninstall', '-g', ...pkgs]) : null;
  }
  if (source === 'uv') {
    const pkg = pick('uv')?.args[2]?.split(/[[<>=!~;@ ]/)[0];
    return pkg ? make('uv', ['tool', 'uninstall', pkg]) : null;
  }
  if (source === 'cargo') {
    const comp = pick('rustup');
    if (comp) return make('rustup', ['component', 'remove', comp.args[2]]);
    const crate = pick('cargo')?.args[1];
    return crate ? make('cargo', ['uninstall', crate]) : null;
  }
  if (source === 'winget') {
    const id = isWin ? pick('winget')?.args[2] : null;
    return id ? make('winget', ['uninstall', '--id', id, '-e']) : null;
  }
  if (source === 'brew' && !isWin && opts.activePath) {
    const keg = resolveBrewKeg(opts.activePath, opts);
    if (!keg || !TRUSTED_BREW_PREFIXES.has(keg.prefix)) return null;
    // Only the formula the catalog installs (or one named after the command): a binary from a bigger
    // keg such as `llvm` must never take the whole toolchain with it.
    const brewInstall = pick('brew');
    const owned = new Set([brewInstall?.args.length === 2 ? brewInstall.args[1] : null, u?.brewFormula, u?.checkCmd].filter(Boolean));
    if (!owned.has(keg.formula)) return null;
    return make(path.posix.join(keg.prefix, 'bin', 'brew'), ['uninstall', keg.formula]);
  }
  if (source === 'scoop' && isWin && opts.activePath && !isGlobalScoopPath(opts.activePath)) {
    const app = resolveScoopApp(opts.activePath, opts);
    return app ? make('scoop', ['uninstall', app]) : null;
  }
  return null;
}

function formatWorksWithSafe(item, installedHarnesses) {
  try {
    if (typeof formatWorksWith === 'function') {
      const info = formatWorksWith(item, installedHarnesses);
      return {
        worksWith: Array.isArray(info?.tokens) && info.tokens.length > 0 ? info.tokens : null,
        worksWithLabel: typeof info?.label === 'string' ? info.label : '',
      };
    }
  } catch {}
  const raw = Array.isArray(item?.worksWith) ? item.worksWith.filter((t) => typeof t === 'string' && t.trim()) : [];
  return {
    worksWith: raw.length > 0 ? raw : null,
    worksWithLabel: raw.join(' · '),
  };
}

const DYNAMIC_SHIM_DIR_RE =
  /(?:^|\/)(?:\.(?:asdf|mise|rtx|pyenv|rbenv|nodenv|anyenv|volta|proto|shim)|asdf|mise|scoop|chocolatey|pyenv-win)\/(?:shims?|bin)\//i;

function isDynamicVersionManagerShim(activePath) {
  if (!activePath || typeof activePath !== 'string') return false;
  const norm = activePath.replace(/\\/g, '/');
  return DYNAMIC_SHIM_DIR_RE.test(norm);
}

function resolveUtilityBinarySignature(activePath) {
  if (!activePath || typeof activePath !== 'string') return null;
  if (isDynamicVersionManagerShim(activePath)) return null;
  if (IS_WIN && /\.(?:cmd|bat)$/i.test(activePath)) {
    const shimTarget = resolveWindowsNpmNodeShim(activePath);
    if (shimTarget) {
      if (isDynamicVersionManagerShim(shimTarget)) return null;
      const targetSig = getBinaryVersionSignature(shimTarget);
      if (!targetSig) return null;
      return { path: activePath, size: targetSig.size, mtimeMs: targetSig.mtimeMs };
    }
  }
  return getBinaryVersionSignature(activePath);
}

function resolveProbeDedupKey(activePath) {
  if (!activePath || typeof activePath !== 'string') return '';
  let resolved = path.resolve(activePath);
  try {
    resolved = fs.realpathSync(activePath);
  } catch {}
  const normReal = normalizeFsPath(resolved) || normalizeFsPath(activePath);
  // Include invoked command basename so multicall shims (e.g. mise/asdf/busybox) that share one
  // realpath across different tool names are never collapsed onto the first tool's version.
  const invokedBase = path.basename(activePath);
  const normBase = IS_WIN ? invokedBase.toLowerCase() : invokedBase;
  return normReal ? `${normReal}\0${normBase}` : '';
}

/**
 * Build the shared home, AppData, PATH, well-known bin, excluded checkout, and safe probe env
 * context used by both `scanInstalledUtilities` and `scanInstalledUtilitiesAsync`.
 */
// HM_DISABLE_HOST_DISCOVERY=1 lets sandboxed runs (the CLI matrix, #373) discover and probe no host
// binary: the scan adds well-known directories such as /opt/homebrew/bin on its own, whatever PATH says.
// A scan with an explicit fixture (`env`, `pathEnv` or `homeDir`) still runs.
function hostUtilityScanDisabledByEnv(opts = {}) {
  if (opts?.env || opts?.pathEnv !== undefined || opts?.homeDir) return false;
  return /^(?:1|true|yes)$/i.test(String(process.env.HM_DISABLE_HOST_DISCOVERY || '').trim());
}

/**
 * The scan for a run with host discovery disabled. A sandbox session (`HM_SANDBOX_ROOT`, #589) still
 * finds the fixtures inside its root: every directory outside the root is dropped, and nothing runs.
 */
function scanSandboxUtilities(opts = {}) {
  const root = String(process.env.HM_SANDBOX_ROOT || '').trim();
  if (!root) return [];
  const scanOpts = { ...opts, probeVersions: false, cacheOnly: true, osPkgResolver: undefined };
  const ctx = buildUtilityScanContext(scanOpts);
  const inRoot = (dir) => typeof dir === 'string' && isPathInsideDir(dir, root);
  const pathDirs = ctx.pathDirs.filter(inRoot);
  const safeProbeDirs = ctx.safeProbeDirs.filter(inRoot);
  const safeWellKnownDirs = ctx.safeWellKnownDirs.filter(inRoot);
  const scanCtx = {
    ...ctx,
    pathDirs,
    pathDirSet: new Set(pathDirs.map((d) => normalizeFsPath(d))),
    safeProbeDirs,
    wellKnownDirs: ctx.wellKnownDirs.filter(inRoot),
    safeWellKnownDirs,
    npmBinDir: inRoot(ctx.npmBinDir) ? ctx.npmBinDir : null,
    rawLocalAppData: inRoot(ctx.rawLocalAppData) ? ctx.rawLocalAppData : null,
    safeProbeEnv: buildSafeProbeEnv(ctx.envObj, [...safeProbeDirs, ...safeWellKnownDirs]),
  };
  return scanInstalledUtilitiesWithContext(scanOpts, scanCtx);
}

export function buildUtilityScanContext(opts = {}) {
  const envObj = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const homeDir =
    typeof opts.homeDir === 'string' && opts.homeDir.trim()
      ? opts.homeDir.trim()
      : opts.env
        ? String(getEnvCaseInsensitive(envObj, 'HOME') || getEnvCaseInsensitive(envObj, 'USERPROFILE') || HOME)
        : HOME;
  const explicitEnvAppData = opts.env ? getEnvCaseInsensitive(opts.env, 'APPDATA') : undefined;
  const rawAppData =
    typeof opts.appDataDir === 'string' && opts.appDataDir.trim()
      ? opts.appDataDir.trim()
      : explicitEnvAppData
        ? String(explicitEnvAppData).trim()
        : opts.homeDir
          ? path.join(homeDir, 'AppData', 'Roaming')
          : getEnvCaseInsensitive(process.env, 'APPDATA') || (IS_WIN ? path.join(homeDir, 'AppData', 'Roaming') : null);
  const explicitEnvLocalAppData = opts.env ? getEnvCaseInsensitive(opts.env, 'LOCALAPPDATA') : undefined;
  const rawLocalAppData =
    typeof opts.localAppDataDir === 'string' && opts.localAppDataDir.trim()
      ? opts.localAppDataDir.trim()
      : explicitEnvLocalAppData
        ? String(explicitEnvLocalAppData).trim()
        : opts.homeDir
          ? path.join(homeDir, 'AppData', 'Local')
          : getEnvCaseInsensitive(process.env, 'LOCALAPPDATA') || (IS_WIN ? path.join(homeDir, 'AppData', 'Local') : null);
  const npmBinDir = rawAppData ? path.join(rawAppData, 'npm') : null;

  const rawPathEnv =
    opts.pathEnv !== undefined
      ? opts.pathEnv
      : getEnvCaseInsensitive(envObj, 'PATH') ?? '';
  const rawPathExt =
    opts.pathExt !== undefined
      ? opts.pathExt
      : getEnvCaseInsensitive(envObj, 'PATHEXT');

  const { dirs: pathDirs, dirSet: pathDirSet, safeProbeDirs, excludedRoots } = parseSafePathDirs(rawPathEnv, {
    // `cwd: null` skips checkout discovery ONLY for a cache-only scan (nothing is executed). A live
    // scan always keeps the checkout exclusions, so a checkout-local binary is never probed.
    cwd: opts.cwd === null && opts.cacheOnly === true ? null : opts.cwd || process.cwd(),
    homeDir,
    allowCwdPath: Boolean(opts.allowCwdPath),
  });
  const wellKnownDirs = buildWellKnownUserBinDirs(homeDir, rawAppData).filter(
    (d) => !pathDirSet.has(normalizeFsPath(d))
  );
  const safeWellKnownDirs = wellKnownDirs.filter((d) => isDirSafeForProbe(d, excludedRoots));
  const safeProbeEnv = buildSafeProbeEnv(envObj, [...safeProbeDirs, ...safeWellKnownDirs]);
  const winExts = IS_WIN ? getWinPathExts(rawPathExt ?? '.EXE;.CMD;.BAT;.PS1') : null;

  return {
    envObj,
    homeDir,
    rawAppData,
    rawLocalAppData,
    npmBinDir,
    pathDirs,
    pathDirSet,
    safeProbeDirs,
    excludedRoots,
    wellKnownDirs,
    safeWellKnownDirs,
    safeProbeEnv,
    winExts,
  };
}

/**
 * #595: the PATH `node` row shows its owning manager, EOL date and the cached Active LTS
 * (cache-only: no network, no subprocess). Runs once the row's version is known.
 */
function attachNodeUtilityRuntime(row, osPkgResolver, env) {
  if (!row || row.id !== 'util-node' || !row.installed || !row.version || row.nodeRuntime) return;
  const rt = describeNodeUtilityRuntime(row.activePath, row.version, osPkgResolver, env);
  if (!rt) return;
  row.nodeRuntime = rt;
  if (rt.activeLts) {
    row.latestVersion = rt.activeLts;
    row.outdated = compareSemver(row.version, rt.activeLts) === -1;
  }
  if (!row.updateAction && !row.updateGuidance && rt.upgradeCommands.length) {
    row.updateGuidance = rt.upgradeCommands.join(IS_WIN ? '; ' : ' && ');
  }
}

/** Compact Node.js runtime facts for the `util-node` row (cache-only: no network, no subprocess). */
function describeNodeUtilityRuntime(activePath, version, osPkgResolver, env) {
  try {
    const rt = detectNodeRuntimeSync({ execPath: activePath, nodeVersion: version, osPkgResolver, env });
    if (!rt.version) return null;
    return {
      managerId: rt.manager.id,
      managerLabel: rt.manager.label,
      status: rt.status,
      eolDate: rt.eol.date,
      activeLts: rt.lts.activeVersion,
      upgradeCommands: [...rt.upgrade.commands],
    };
  } catch {
    return null;
  }
}

function scanInstalledUtilitiesWithContext(opts, scanCtx) {
  const registry = opts.registry || getActiveRegistry();
  // `onlyIds` (#266) narrows the scan to the listed utilities: no other binary is resolved or probed.
  const onlyIds = Array.isArray(opts.onlyIds) ? new Set(opts.onlyIds) : null;
  const allCatalogUtilities = Array.isArray(registry?.utilities) ? registry.utilities : [];
  const catalogUtilities = onlyIds ? allCatalogUtilities.filter((u) => onlyIds.has(u?.id)) : allCatalogUtilities;
  const { homeDir, rawLocalAppData, npmBinDir, pathDirs, excludedRoots, wellKnownDirs, safeProbeEnv, winExts } = scanCtx;

  const probeVersions = opts.probeVersions !== false;
  const allowUntrustedProbes = Boolean(opts.allowUntrustedProbes);
  const trustedCmds = allowUntrustedProbes ? null : getTrustedBundledUtilityCmds();
  const versionTimeoutMs =
    Number.isFinite(opts.versionTimeoutMs) && opts.versionTimeoutMs > 0
      ? opts.versionTimeoutMs
      : DEFAULT_VERSION_TIMEOUT_MS;
  const installedHarnesses = opts.installedHarnesses ?? [];
  const onlyInstalled = Boolean(opts.onlyInstalled);
  const spawnSyncFn = typeof opts.spawnSync === 'function' ? opts.spawnSync : spawnSync;
  const cacheOpts = opts.cacheDir ? { cacheDir: opts.cacheDir } : {};
  const versionCacheDir = path.dirname(getVersionCachePath(cacheOpts));
  const startWipeMarker = readCacheWipeMarker(versionCacheDir);
  const useVersionCache =
    opts.useVersionCache !== undefined
      ? Boolean(opts.useVersionCache)
      : Boolean(opts.cacheDir) || typeof opts.spawnSync !== 'function';
  const versionCache = probeVersions && useVersionCache ? readVersionCache(cacheOpts) : null;
  const newBinaryCacheEntries = [];

  const probeCache = new Map();
  const results = [];
  // One resolver per scan: each owned path is queried at most once, and never during a cache-only scan.
  const osPkgResolver =
    opts.osPkgResolver && typeof opts.osPkgResolver.resolve === 'function'
      ? opts.osPkgResolver
      : createOsPackageOwnerResolver({
          runner: opts.osPkgProbeRunner,
          probes: opts.osPkgProbes !== false && opts.cacheOnly !== true,
        });

  for (const u of catalogUtilities) {
    if (!u || typeof u !== 'object' || !u.id) continue;

    const rawCandidates = [u.checkCmd, ...(Array.isArray(u.altCmds) ? u.altCmds : [])];
    const cmdNames = [];
    const seenCmds = new Set();
    for (const raw of rawCandidates) {
      if (!isSafeCmdName(raw)) continue;
      const trimmed = raw.trim();
      const key = IS_WIN ? trimmed.toLowerCase() : trimmed;
      if (!seenCmds.has(key)) {
        seenCmds.add(key);
        cmdNames.push(trimmed);
      }
    }

    let hit = null;
    let inPath = false;
    if (cmdNames.length > 0) {
      const pathHit = findCommandInDirs(cmdNames, pathDirs, winExts);
      if (pathHit) {
        hit = pathHit;
        inPath = true;
      } else {
        const offPathHit = findCommandInDirs(cmdNames, wellKnownDirs, winExts);
        if (offPathHit) {
          hit = offPathHit;
          inPath = false;
        }
      }
    }

    const installed = Boolean(hit);
    if (onlyInstalled && !installed) continue;

    const activePath = hit ? hit.path : null;
    const activeDir = hit ? hit.dir : null;
    const classifyOpts = { homeDir, localAppDataDir: rawLocalAppData, osPkgResolver };
    const source = installed ? classifyUtilitySource(activePath, activeDir, inPath, npmBinDir, classifyOpts) : null;
    const pkgOwner = installed
      ? describeUtilityPackageOwner(u, source, activePath, { osPkgResolver })
      : { osPackageManager: null, osPackageName: null, updateGuidance: null };
    const bundledInfo =
      installed && typeof source === 'string' && source.startsWith('bundled (')
        ? detectBundledUtilityHarness(activePath, classifyOpts)
        : null;
    const matchedCmdKey = hit?.command ? (IS_WIN ? hit.command.toLowerCase() : hit.command) : null;
    const inExcludedCheckout =
      installed &&
      (!isDirSafeForProbe(activeDir, excludedRoots) || isExecutableInsideExcludedRoots(activePath, excludedRoots));
    const probeTrusted =
      (allowUntrustedProbes || Boolean(matchedCmdKey && trustedCmds?.has(matchedCmdKey))) && !inExcludedCheckout;
    let version = null;
    if (installed && probeVersions && probeTrusted) {
      const dedupKey = resolveProbeDedupKey(activePath);
      if (dedupKey && probeCache.has(dedupKey)) {
        version = probeCache.get(dedupKey);
      } else {
        // Check npm shim package.json directly (spawn-free & always reflects manifest updates) before binary-sig cache.
        const fastPkgVer = readNpmShimPackageVersion(activePath, u.npmPkg || null);
        if (fastPkgVer) {
          version = fastPkgVer;
        } else {
          const sig = useVersionCache ? resolveUtilityBinarySignature(activePath) : null;
          const cachedVer = sig && versionCache ? getCachedBinaryVersion(sig, versionCache) : null;
          if (cachedVer) {
            version = cachedVer;
          } else if (
            !isOfflineMode({
              env: opts.env || process.env,
              offline: opts.offline,
              configOffline: opts.configOffline,
            })
          ) {
            version = probeUtilityVersion(activePath, { timeoutMs: versionTimeoutMs, env: safeProbeEnv, spawnSyncFn });
            if (version && sig && useVersionCache && !opts.skipCacheWrite) {
              newBinaryCacheEntries.push({ ...sig, version });
            }
          }
        }
        if (dedupKey) probeCache.set(dedupKey, version);
      }
    }

    const ww = formatWorksWithSafe(u, installedHarnesses);
    const install = resolveRegistryInstallAction(u, 'utility') || cloneInstallAction(u.install) || null;
    const installWin = cloneInstallAction(validateInstallAction(u.installWin)) || null;
    const installMac = cloneInstallAction(validateInstallAction(u.installMac)) || null;
    const updateAction = inExcludedCheckout
      ? null
      : buildUtilityUpdateAction(u, source, {
          activePath,
          homeDir,
          appDataDir: scanCtx.rawAppData,
          localAppDataDir: rawLocalAppData,
          env: scanCtx.envObj,
        });
    const updateWithheldReason =
      installed && !updateAction
        ? buildUtilityUpdateWithheldReason({
            source,
            activePath,
            bundledByHarnessName: bundledInfo?.harnessName || null,
            inExcludedCheckout,
            osPackageName: pkgOwner.osPackageName,
            updateGuidance: pkgOwner.updateGuidance,
          })
        : null;
    const githubRepo =
      typeof u.githubRepo === 'string' && u.githubRepo.trim()
        ? u.githubRepo.trim()
        : extractGithubRepoFromHomepage(u.homepage);

    results.push({
      id: u.id,
      name: u.name || u.id,
      vendor: u.vendor || 'Community',
      category: u.category || 'Utility',
      kind: 'utility',
      type: 'UTIL',
      installed,
      version,
      latestVersion: null,
      outdated: false,
      activePath,
      activeDir,
      inPath,
      source,
      bundledByHarnessId: bundledInfo ? bundledInfo.harnessId : null,
      bundledByHarnessName: bundledInfo ? bundledInfo.harnessName : null,
      npmPkg: u.npmPkg || null,
      githubRepo: githubRepo || null,
      homepage: u.homepage || null,
      description: u.description || '',
      worksWith: ww.worksWith,
      worksWithLabel: ww.worksWithLabel,
      install,
      installWin,
      installMac,
      updateAction,
      updateWithheldReason,
      osPackageManager: pkgOwner.osPackageManager,
      osPackageName: pkgOwner.osPackageName,
      updateGuidance: updateAction ? null : pkgOwner.updateGuidance,
    });
    attachNodeUtilityRuntime(results[results.length - 1], osPkgResolver, scanCtx.envObj);
  }

  if (newBinaryCacheEntries.length > 0 && !opts.skipCacheWrite) {
    withCacheWipeLock(versionCacheDir, () => {
      if (hasCacheWipeOccurred(versionCacheDir, startWipeMarker)) return;
      recordBinaryVersionCache(newBinaryCacheEntries, cacheOpts);
    });
  }

  return results;
}

/**
 * Scan catalog utilities across PATH (skipping UNC paths) and well-known user bin directories,
 * optionally probing `--version` safely with `shell: false`.
 */
export function scanInstalledUtilities(opts = {}) {
  if (hostUtilityScanDisabledByEnv(opts)) return scanSandboxUtilities(opts);
  return scanInstalledUtilitiesWithContext(opts, buildUtilityScanContext(opts));
}

function readNpmShimPackageVersion(activePath, npmPkg = null) {
  try {
    // Only read package.json owned by a verified npm shim target or a symlink resolving inside node_modules/<npmPkg>/
    const candidates = [];
    if (IS_WIN && /\.(?:cmd|bat)$/i.test(activePath)) {
      const shimScript = resolveWindowsNpmNodeShim(activePath);
      if (shimScript) {
        let cur = path.dirname(shimScript);
        for (let depth = 0; depth < 4; depth++) {
          candidates.push(path.join(cur, 'package.json'));
          const parent = path.dirname(cur);
          if (parent === cur) break;
          cur = parent;
        }
      }
    } else {
      try {
        const real = fs.realpathSync(activePath);
        if (normalizeFsPath(real) !== normalizeFsPath(activePath) && /[\\/]node_modules[\\/]/i.test(real)) {
          let cur = path.dirname(real);
          for (let depth = 0; depth < 4; depth++) {
            candidates.push(path.join(cur, 'package.json'));
            const parent = path.dirname(cur);
            if (parent === cur) break;
            cur = parent;
          }
        }
      } catch {}
    }
    for (const pkgPath of candidates) {
      const readRes = readFileBoundedSingleFd(pkgPath, 64 * 1024);
      if (!readRes.ok || readRes.truncated) continue;
      try {
        const parsed = JSON.parse(readRes.text);
        if (npmPkg && parsed?.name && parsed.name !== npmPkg) continue;
        if (typeof parsed?.version === 'string' && extractSemver(parsed.version)) {
          return extractSemver(parsed.version);
        }
      } catch {}
    }
  } catch {}
  return null;
}

async function probeUtilityVersionAsync(
  activePath,
  {
    timeoutMs = DEFAULT_VERSION_TIMEOUT_MS,
    env = process.env,
    versionArgs = ['--version'],
    npmPkg = null,
    signal = null,
    spawnFn = spawn,
  } = {}
) {
  if (!activePath || typeof activePath !== 'string' || CTRL_CHAR_RE.test(activePath)) return null;
  if (signal?.aborted) return null;
  const fastPkgVer = readNpmShimPackageVersion(activePath, npmPkg);
  if (fastPkgVer) return fastPkgVer;
  const safeTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, 10_000) : DEFAULT_VERSION_TIMEOUT_MS;
  const probeEnv = buildOfflineSafeProbeEnv(env);
  const spec = resolveUtilityProbeInvocation(activePath, {
    env: probeEnv,
    versionArgs: getUtilityVersionArgs(activePath, versionArgs && versionArgs[0] !== '--version' ? versionArgs : null),
  });
  if (!spec) return null;

  const res = await captureSubprocess(spec.runCmd, spec.runArgs, {
    timeoutMs: safeTimeout,
    cwd: os.tmpdir(),
    windowsVerbatimArguments: spec.windowsVerbatimArguments,
    maxCombinedBytes: MAX_PROBE_BUFFER_BYTES,
    unrefTimer: true,
    env: probeEnv,
    signal,
    spawn: spawnFn,
  });
  if (!res.ok) return null;
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`.trim();
  return extractUtilityProbeVersion(combined, activePath);
}

/**
 * Convenience helper returning only installed utilities from `scanInstalledUtilities`.
 */
export function getInstalledUtilities(opts = {}) {
  return scanInstalledUtilities({ ...opts, onlyInstalled: true });
}

/**
 * Async parallel variant of `scanInstalledUtilities` that discovers binaries synchronously (~5ms)
 * and probes installed `--version` outputs concurrently via `spawn` (`shell: false`, deduplicated by
 * resolved executable path, bounded concurrency, and AbortSignal process-group cleanup).
 */
export async function scanInstalledUtilitiesAsync(opts = {}) {
  if (hostUtilityScanDisabledByEnv(opts)) return scanSandboxUtilities(opts);
  const startWipeGen = getLocalCacheWipeGeneration();
  const probeVersions = opts.probeVersions !== false;
  const signal = opts.signal || null;
  const allowUntrustedProbes = Boolean(opts.allowUntrustedProbes);
  const trustedCmds = allowUntrustedProbes ? null : getTrustedBundledUtilityCmds();
  const scanCtx = buildUtilityScanContext(opts);
  const list = scanInstalledUtilitiesWithContext({ ...opts, probeVersions: false }, scanCtx);
  if (!probeVersions || signal?.aborted) return list;

  const { excludedRoots, safeProbeEnv } = scanCtx;
  const versionTimeoutMs =
    Number.isFinite(opts.versionTimeoutMs) && opts.versionTimeoutMs > 0
      ? opts.versionTimeoutMs
      : DEFAULT_VERSION_TIMEOUT_MS;
  const rawConc = Number(opts.concurrency);
  const concurrency =
    Number.isFinite(rawConc) && rawConc >= 1
      ? Math.min(Math.trunc(rawConc), MAX_PROBE_CONCURRENCY)
      : DEFAULT_PROBE_CONCURRENCY;
  const spawnFn = typeof opts.spawn === 'function' ? opts.spawn : spawn;
  const cacheOpts = opts.cacheDir ? { cacheDir: opts.cacheDir } : {};
  const versionCacheDir = path.dirname(getVersionCachePath(cacheOpts));
  const startWipeMarker = readCacheWipeMarker(versionCacheDir);
  const useVersionCache =
    opts.useVersionCache !== undefined
      ? Boolean(opts.useVersionCache)
      : Boolean(opts.cacheDir) || typeof opts.spawn !== 'function';
  const versionCache = useVersionCache ? readVersionCache(cacheOpts) : null;

  // Group eligible utilities by canonical resolved executable path so duplicates only spawn once.
  const jobsByKey = new Map();
  for (const u of list) {
    if (!u.installed || !u.activePath) continue;
    if (!isDirSafeForProbe(u.activeDir, excludedRoots) || isExecutableInsideExcludedRoots(u.activePath, excludedRoots)) {
      continue;
    }
    if (!allowUntrustedProbes) {
      const base = path.basename(u.activePath, IS_WIN ? path.extname(u.activePath) : '');
      const key = IS_WIN ? base.toLowerCase() : base;
      if (!trustedCmds?.has(key)) continue;
    }
    const dedupKey = resolveProbeDedupKey(u.activePath) || u.activePath;
    let job = jobsByKey.get(dedupKey);
    if (!job) {
      job = { activePath: u.activePath, npmPkg: u.npmPkg || null, utilities: [], sig: null };
      jobsByKey.set(dedupKey, job);
    } else if (!job.npmPkg && u.npmPkg) {
      job.npmPkg = u.npmPkg;
    }
    job.utilities.push(u);
  }

  const jobs = [];
  for (const job of jobsByKey.values()) {
    // Prefer direct npm shim package.json read (zero spawn & always fresh on manifest version bumps).
    const fastPkgVer = readNpmShimPackageVersion(job.activePath, job.npmPkg);
    if (fastPkgVer) {
      for (const u of job.utilities) {
        u.version = fastPkgVer;
      }
      continue;
    }
    if (useVersionCache && versionCache) {
      const sig = resolveUtilityBinarySignature(job.activePath);
      job.sig = sig;
      const cachedVer = sig ? getCachedBinaryVersion(sig, versionCache) : null;
      if (cachedVer) {
        for (const u of job.utilities) {
          u.version = cachedVer;
        }
        continue;
      }
    }
    jobs.push(job);
  }
  // `cacheOnly` or active offline mode: never spawn utility binaries (e.g. go/cargo/uvx shims);
  // versions without a manifest or version-cache hit stay null.
  if (
    jobs.length === 0 ||
    opts.cacheOnly === true ||
    isOfflineMode({ env: opts.env || process.env, offline: opts.offline, configOffline: opts.configOffline })
  ) {
    // Cached and npm-shim versions are set above: attach the Node.js runtime facts before this early return.
    for (const row of list) attachNodeUtilityRuntime(row, null, opts.env || process.env);
    return list;
  }

  const newBinaryCacheEntries = [];
  let nextIdx = 0;
  const workerCount = Math.min(concurrency, jobs.length);
  const runWorker = async () => {
    while (nextIdx < jobs.length) {
      if (
        signal?.aborted ||
        isOfflineMode({ env: opts.env || process.env, offline: opts.offline, configOffline: opts.configOffline })
      ) {
        return;
      }
      const job = jobs[nextIdx++];
      const ver = await probeUtilityVersionAsync(job.activePath, {
        timeoutMs: versionTimeoutMs,
        env: safeProbeEnv,
        npmPkg: job.npmPkg,
        signal,
        spawnFn,
      });
      if (signal?.aborted) return;
      for (const u of job.utilities) {
        u.version = ver;
      }
      if (ver && job.sig && useVersionCache && !opts.skipCacheWrite) {
        newBinaryCacheEntries.push({ ...job.sig, version: ver });
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  for (const row of list) attachNodeUtilityRuntime(row, null, opts.env || process.env);
  if (!signal?.aborted && newBinaryCacheEntries.length > 0 && !opts.skipCacheWrite) {
    withCacheWipeLock(versionCacheDir, () => {
      if (
        getLocalCacheWipeGeneration() !== startWipeGen ||
        hasCacheWipeOccurred(versionCacheDir, startWipeMarker)
      ) {
        return;
      }
      recordBinaryVersionCache(newBinaryCacheEntries, cacheOpts);
    });
  }
  return list;
}

export async function getInstalledUtilitiesAsync(opts = {}) {
  return scanInstalledUtilitiesAsync({ ...opts, onlyInstalled: true });
}

function buildUtilityLatestSource(u) {
  if (typeof u?.npmPkg === 'string' && u.npmPkg.trim()) {
    return { type: 'npm', pkg: u.npmPkg.trim() };
  }
  if (typeof u?.githubRepo === 'string' && u.githubRepo.trim()) {
    return { type: 'github', repo: u.githubRepo.trim() };
  }
  return { type: 'none' };
}

function computeIsOutdated(version, latestVersion) {
  if (!version || !latestVersion) return false;
  const cmp = compareSemver(version, latestVersion);
  return cmp !== null && cmp < 0;
}

function computeUtilityUpdateStatus(version, latestVersion, inPath = true) {
  if (inPath === false) return 'not-in-path';
  if (!latestVersion) return 'managed';
  if (!version) return 'unknown';
  const cmp = compareSemver(version, latestVersion);
  if (cmp === null) return 'unknown';
  if (cmp < 0) return 'outdated';
  if (cmp > 0) return 'ahead';
  return 'up-to-date';
}

/**
 * Check latest available versions for installed utilities with `npmPkg` or `githubRepo`,
 * reusing `checkLatestVersions` and `version-cache.json` for fast cached startup and resilient offline handling.
 */
export async function checkUtilityLatestVersions(utilities, opts = {}) {
  if (!Array.isArray(utilities)) return [];

  const checkable = [];
  const adapterToUtil = new Map();
  let cachedVersionData = null;
  if (opts.cacheOnly === true) {
    try {
      cachedVersionData = readVersionCache(opts);
    } catch {
      cachedVersionData = null;
    }
  }

  for (const u of utilities) {
    if (!u || typeof u !== 'object') continue;
    if (!u.installed) {
      u.outdated = false;
      continue;
    }
    const latestSource = buildUtilityLatestSource(u);
    if (latestSource.type === 'none') {
      u.outdated = computeIsOutdated(u.version, u.latestVersion);
      u.updateStatus = computeUtilityUpdateStatus(u.version, u.latestVersion, u.inPath);
      continue;
    }

    if (opts.cacheOnly === true) {
      const sourceKey =
        latestSource.type === 'npm'
          ? `npm:${latestSource.pkg}`
          : `github:${latestSource.repo}`;
      const cachedSource =
        cachedVersionData && Object.hasOwn(cachedVersionData, sourceKey)
          ? cachedVersionData[sourceKey]
          : null;
      const cachedById =
        cachedVersionData?.installedById && Object.hasOwn(cachedVersionData.installedById, u.id)
          ? cachedVersionData.installedById[u.id]
          : null;
      const matchingById =
        cachedById && (!cachedById.latestSourceKey || cachedById.latestSourceKey === sourceKey)
          ? cachedById
          : null;
      const latest = cachedSource?.version || matchingById?.latestVersion || u.latestVersion || null;
      u.latestVersion = latest;
      u.outdated = computeIsOutdated(u.version, latest);
      u.updateStatus = computeUtilityUpdateStatus(u.version, latest, u.inPath);
      continue;
    }

    const adapter = {
      id: u.id,
      installed: true,
      installedVersion: u.version || null,
      latestVersion: u.latestVersion || null,
      githubRepo: u.githubRepo || null,
      latestSource,
    };
    checkable.push(adapter);
    adapterToUtil.set(adapter, u);
  }

  if (checkable.length > 0) {
    try {
      await checkLatestVersions(checkable, {
        ...opts,
        includeStars: opts.includeStars ?? false,
      });
      for (const adapter of checkable) {
        const u = adapterToUtil.get(adapter);
        if (!u) continue;
        u.latestVersion = adapter.latestVersion || null;
        if (adapter.latestCheckStatus !== undefined) u.latestCheckStatus = adapter.latestCheckStatus;
        if (adapter.latestCheckError !== undefined) u.latestCheckError = adapter.latestCheckError;
        if (adapter.latestCheckFailed !== undefined) u.latestCheckFailed = adapter.latestCheckFailed;
        u.outdated = computeIsOutdated(u.version, u.latestVersion);
        u.updateStatus = computeUtilityUpdateStatus(u.version, u.latestVersion, u.inPath);
      }
    } catch {
      for (const adapter of checkable) {
        const u = adapterToUtil.get(adapter);
        if (!u) continue;
        u.outdated = computeIsOutdated(u.version, u.latestVersion);
        u.updateStatus = computeUtilityUpdateStatus(u.version, u.latestVersion, u.inPath);
      }
    }
  }

  return utilities;
}

function makeUniqueKey(baseKey, usedKeys) {
  if (!usedKeys.has(baseKey)) {
    usedKeys.add(baseKey);
    return baseKey;
  }
  let idx = 2;
  while (usedKeys.has(`${baseKey}:${idx}`)) {
    idx += 1;
  }
  const unique = `${baseKey}:${idx}`;
  usedKeys.add(unique);
  return unique;
}

/**
 * Build the deterministic unified row model for `[1] Installed` across all 6 Discover/Installed types:
 * `cli`, `app`, `utility`, `mcp`, `skill`, `lsp`.
 */
export function buildUnifiedInstalledRows({
  harnesses = [],
  desktopInfo = null,
  utilities = [],
  ecosystem = null,
  includeAllTypes = true,
} = {}) {
  const rows = [];
  const usedKeys = new Set();

  // 1. CLI / Agent TUI Harnesses
  for (const h of Array.isArray(harnesses) ? harnesses : []) {
    if (!h || !h.installed) continue;
    const id = h.id || h.name || 'unknown';
    const version = h.installedVersion || h.version || null;
    const latestVersion = h.latestVersion || null;
    const outdated =
      typeof h.outdated === 'boolean'
        ? h.outdated
        : typeof h.updateStatus === 'string'
          ? h.updateStatus === 'outdated'
          : computeIsOutdated(version, latestVersion);
    const hasIssue = Boolean(
      h.hasIssue ||
        (h.health && h.health !== 'ok') ||
        h.inPath === false ||
        h.archMismatch ||
        (Array.isArray(h.duplicates) && h.duplicates.length > 0)
    );
    const ww = formatWorksWithSafe(h, harnesses);
    rows.push({
      key: makeUniqueKey(`cli:${id}`, usedKeys),
      id,
      kind: 'cli',
      typeBadge: h.type || (h.category === 'Agent TUI' ? 'TUI' : 'CLI'),
      name: h.name || id,
      version,
      latestVersion,
      outdated,
      hasIssue,
      inPath: h.inPath !== false,
      source: h.source || null,
      activePath: h.activePath || null,
      homepage: h.homepage || null,
      description: h.description || '',
      worksWith: ww.worksWith,
      worksWithLabel: h.worksWithLabel || ww.worksWithLabel,
      item: h,
    });
  }

  // 2. Companion Desktop Apps
  const installedApps = Array.isArray(desktopInfo?.installed)
    ? desktopInfo.installed
    : Array.isArray(desktopInfo)
      ? desktopInfo.filter((a) => a && a.installed !== false)
      : [];
  for (const app of installedApps) {
    if (!app) continue;
    const id = app.id || app.name || 'unknown-app';
    const version = app.version || app.installedVersion || null;
    const latestVersion = app.latestVersion || null;
    const outdated =
      typeof app.outdated === 'boolean'
        ? app.outdated
        : app.updateStatus === 'outdated' || computeIsOutdated(version, latestVersion);
    const hasIssue = Boolean(app.hasIssue || app.archMismatch || (app.health && app.health !== 'ok'));
    const rawWorksWith = Array.isArray(app.worksWith) ? app.worksWith : app.harnessId ? [app.harnessId] : null;
    const ww = formatWorksWithSafe({ worksWith: rawWorksWith }, harnesses);
    rows.push({
      key: makeUniqueKey(`app:${id}`, usedKeys),
      id,
      kind: 'app',
      typeBadge: 'APP',
      name: app.name || id,
      version,
      latestVersion,
      outdated,
      hasIssue,
      inPath: null,
      source: app.source || null,
      activePath: app.installPath || app.activePath || null,
      homepage: app.homepage || null,
      description: app.description || '',
      worksWith: ww.worksWith,
      worksWithLabel: app.worksWithLabel || ww.worksWithLabel,
      item: app,
    });
  }

  if (!includeAllTypes) {
    return rows;
  }

  // 3. Installed Utilities
  for (const u of Array.isArray(utilities) ? utilities : []) {
    if (!u || !u.installed) continue;
    const id = u.id || u.name || 'unknown-util';
    const version = u.version || u.installedVersion || null;
    const latestVersion = u.latestVersion || null;
    const outdated =
      typeof u.outdated === 'boolean'
        ? u.outdated
        : u.updateStatus === 'outdated' || computeIsOutdated(version, latestVersion);
    const hasIssue = Boolean(u.hasIssue || u.inPath === false || (u.health && u.health !== 'ok'));
    const ww = formatWorksWithSafe(u, harnesses);
    rows.push({
      key: makeUniqueKey(`utility:${id}`, usedKeys),
      id,
      kind: 'utility',
      typeBadge: 'UTIL',
      name: u.name || id,
      version,
      latestVersion,
      outdated,
      hasIssue,
      inPath: u.inPath !== false,
      source: u.source || null,
      activePath: u.activePath || null,
      homepage: u.homepage || null,
      description: u.description || '',
      worksWith: ww.worksWith,
      worksWithLabel: u.worksWithLabel || ww.worksWithLabel,
      item: u,
    });
  }

  // 4. Configured MCP Servers (prefer grouped view when present, else flat mcpServers)
  const mcpGroups = Array.isArray(ecosystem?.mcpGroups) ? ecosystem.mcpGroups : [];
  const mcpServers = Array.isArray(ecosystem?.mcpServers) ? ecosystem.mcpServers : [];
  if (mcpGroups.length > 0) {
    for (const g of mcpGroups) {
      if (!g) continue;
      const id = g.canonicalName || g.id || g.displayName || 'unknown-mcp';
      const harnessList = Array.isArray(g.harnesses) ? g.harnesses : [];
      const rawWorksWith = Array.isArray(g.worksWith) ? g.worksWith : harnessList.length > 0 ? harnessList : ['mcp-clients'];
      const ww = formatWorksWithSafe({ worksWith: rawWorksWith }, harnesses);
      const hasIssue = Boolean(
        g.hasIssue || g.hasIssues || g.brokenCount > 0 || g.status === 'broken' || g.status === 'mismatch' || g.broken
      );
      const count = harnessList.length || (Array.isArray(g.entries) ? g.entries.length : 0);
      rows.push({
        key: makeUniqueKey(`mcp:${id}`, usedKeys),
        id,
        kind: 'mcp',
        typeBadge: 'MCP',
        name: g.displayName || g.name || id,
        version: g.version || null,
        latestVersion: g.latestVersion || null,
        outdated: Boolean(g.outdated),
        hasIssue,
        inPath: null,
        source: harnessList.length > 0 ? harnessList.join(', ') : g.transport || 'MCP',
        activePath: g.entries?.[0]?.resolvedPath || g.entries?.[0]?.configPath || null,
        homepage: g.homepage || g.entries?.[0]?.url || null,
        description:
          g.description ||
          `${g.transport || 'stdio'} MCP${count > 0 ? ` · ${count} harness${count === 1 ? '' : 'es'}` : ''}`,
        worksWith: ww.worksWith,
        worksWithLabel: g.worksWithLabel || ww.worksWithLabel,
        item: g,
      });
    }
  } else {
    for (const s of mcpServers) {
      if (!s) continue;
      const id = s.id || s.name || 'unknown-mcp';
      const rawWorksWith = Array.isArray(s.worksWith) ? s.worksWith : s.harnessId ? [s.harnessId] : ['mcp-clients'];
      const ww = formatWorksWithSafe({ worksWith: rawWorksWith }, harnesses);
      const hasIssue = Boolean(s.hasIssue || s.broken || s.commandMissing || s.urlMissing || s.status === 'broken');
      rows.push({
        key: makeUniqueKey(`mcp:${id}`, usedKeys),
        id,
        kind: 'mcp',
        typeBadge: 'MCP',
        name: s.name || id,
        version: s.version || null,
        latestVersion: s.latestVersion || null,
        outdated: Boolean(s.outdated),
        hasIssue,
        inPath: null,
        source: s.source || s.harnessId || s.transport || null,
        activePath: s.resolvedPath || s.configPath || null,
        homepage: s.homepage || s.url || null,
        description: s.description || (s.target ? `${s.transport || 'stdio'} · ${s.target}` : ''),
        worksWith: ww.worksWith,
        worksWithLabel: s.worksWithLabel || ww.worksWithLabel,
        item: s,
      });
    }
  }

  // 5. Installed Skills
  for (const sk of Array.isArray(ecosystem?.skills) ? ecosystem.skills : []) {
    if (!sk) continue;
    const id = sk.id || sk.name || 'unknown-skill';
    const version = sk.installedVersion || sk.version || null;
    const latestVersion = sk.latestVersion || null;
    const outdated =
      typeof sk.outdated === 'boolean' ? sk.outdated : computeIsOutdated(version, latestVersion);
    const hasIssue = Boolean(sk.hasIssue || sk.broken || sk.isOverride || sk.duplicateStatus === 'override');
    const rawWorksWith = Array.isArray(sk.worksWith) && sk.worksWith.length > 0 ? sk.worksWith : ['skills-agents'];
    const ww = formatWorksWithSafe({ worksWith: rawWorksWith }, harnesses);
    const sourceStr =
      sk.source ||
      sk.lockSource ||
      (Array.isArray(sk.scopes) && sk.scopes.length > 0 ? sk.scopes.join(', ') : null);
    rows.push({
      key: makeUniqueKey(`skill:${id}`, usedKeys),
      id,
      kind: 'skill',
      typeBadge: 'SKL',
      name: sk.name || id,
      version,
      latestVersion,
      outdated,
      hasIssue,
      inPath: null,
      source: sourceStr,
      activePath: sk.path || sk.dir || null,
      homepage:
        sk.homepage ||
        (typeof sk.source === 'string' && /^https?:\/\//i.test(sk.source) ? sk.source : null),
      description: sk.description || '',
      worksWith: ww.worksWith,
      worksWithLabel: sk.worksWithLabel || ww.worksWithLabel,
      item: sk,
    });
  }

  // 6. Installed / Configured Language Servers (LSPs)
  for (const l of Array.isArray(ecosystem?.lsps) ? ecosystem.lsps : []) {
    if (!l) continue;
    const id = l.id || l.command || l.name || 'unknown-lsp';
    const version = l.version || null;
    const latestVersion = l.latestVersion || null;
    const outdated =
      typeof l.outdated === 'boolean' ? l.outdated : computeIsOutdated(version, latestVersion);
    const hasIssue = Boolean(
      l.hasIssue || l.broken || l.status === 'broken' || (l.inPath === false && !l.workspaceRelative)
    );
    const rawWorksWith = Array.isArray(l.worksWith) && l.worksWith.length > 0 ? l.worksWith : ['lsp-editors'];
    const ww = formatWorksWithSafe({ worksWith: rawWorksWith }, harnesses);
    rows.push({
      key: makeUniqueKey(`lsp:${id}`, usedKeys),
      id,
      kind: 'lsp',
      typeBadge: 'LSP',
      name: l.name || id,
      version,
      latestVersion,
      outdated,
      hasIssue,
      inPath: typeof l.inPath === 'boolean' ? l.inPath : null,
      source: l.source || null,
      activePath: l.path || l.configPath || null,
      homepage: l.homepage || null,
      description: l.description || (l.language ? `${l.language} language server` : ''),
      worksWith: ww.worksWith,
      worksWithLabel: l.worksWithLabel || ww.worksWithLabel,
      item: l,
    });
  }

  return rows;
}

/**
 * Filter unified installed rows by filter chip (`all`, `cli`, `app`, `utility`, `mcp`, `skill`, `lsp`,
 * `updates`, `issues`, `wsl`) and optional free-text search query.
 */
export function filterUnifiedInstalledRows(rows, filterId = 'all', searchQuery = '') {
  if (!Array.isArray(rows)) return [];
  const activeFilter = typeof filterId === 'string' && filterId.trim() ? filterId.trim().toLowerCase() : 'all';

  let filtered = rows;
  if (activeFilter !== 'all') {
    if (activeFilter === 'cli') {
      filtered = rows.filter((r) => r && (r.kind === 'cli' || r.kind === 'tui'));
    } else if (activeFilter === 'updates') {
      filtered = rows.filter((r) => r && Boolean(r.outdated) && !r.item?.ignored);
    } else if (activeFilter === 'issues') {
      filtered = rows.filter((r) => r && Boolean(r.hasIssue));
    } else if (activeFilter === 'wsl') {
      filtered = rows.filter(
        (r) =>
          r &&
          (r.kind === 'wsl' ||
            r.kind === 'wsl-harness' ||
            r.kind === 'wsl-lsp' ||
            r.kind === 'distro' ||
            r.item?.isWsl === true)
      );
    } else {
      filtered = rows.filter((r) => r && r.kind === activeFilter);
    }
  }

  const needle = typeof searchQuery === 'string' ? searchQuery.trim().toLowerCase() : '';
  if (!needle) return filtered;

  return filtered.filter((r) => {
    if (!r) return false;
    const hay = [
      r.name,
      r.id,
      r.kind,
      r.typeBadge,
      r.source,
      r.activePath,
      r.description,
      r.worksWithLabel,
      r.version,
      r.latestVersion,
      r.item?.vendor,
      r.item?.category,
      r.item?.language,
      r.item?.npmPkg,
      ...(Array.isArray(r.worksWith) ? r.worksWith : []),
    ];
    return hay.some((v) => v !== null && v !== undefined && String(v).toLowerCase().includes(needle));
  });
}
