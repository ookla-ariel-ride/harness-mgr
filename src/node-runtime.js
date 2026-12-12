// Node.js runtime visibility (#595): which manager owns the active `node`, cached Active LTS
// metadata from nodejs.org, EOL status, and the manager-specific upgrade path.
// Zero runtime dependencies. Every subprocess runs with shell: false and an explicit argv.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getCacheDir } from './platform.js';
import {
  hasCacheWipeOccurred,
  readCacheWipeMarker,
  readRegularFileNoFollowSafe,
  withCacheWipeLock,
  writeFileAtomic,
} from './fs-safe.js';
import { compareSemver, fetchJson } from './versions.js';
import { isOfflineMode } from './net.js';
import { getEnvCaseInsensitive } from './win-system-exe.js';
import { NEXT_MIN_NODE_MAJOR } from './cli/node-deprecation.js';
import { NODE_MANAGER_UPGRADE_COMMANDS } from './doctor-fix-node.js';

export { NEXT_MIN_NODE_MAJOR };

export const NODE_DIST_INDEX_URL = 'https://nodejs.org/dist/index.json';
export const NODE_LTS_CACHE_FILE = 'node-lts.json';
export const NODE_LTS_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const NODE_LTS_CACHE_MAX_BYTES = 64 * 1024;
const NODE_LTS_FETCH_DEFAULT_TIMEOUT_MS = 4000;
const WINGET_PROBE_TIMEOUT_MS = 8000;
const MAX_INDEX_ENTRIES = 5000;
/** Doctor warns this many days before a release line reaches end-of-life. */
export const NODE_APPROACHING_EOL_DAYS = 180;

/**
 * End-of-life dates of Node.js release lines (https://github.com/nodejs/Release).
 * A major below the table is treated as EOL; a major above it as not EOL.
 */
export const NODE_EOL_DATES = Object.freeze({
  16: '2023-09-11',
  17: '2022-06-01',
  18: '2025-04-30',
  19: '2023-06-01',
  20: '2026-04-30',
  21: '2024-06-01',
  22: '2027-04-30',
  23: '2025-06-01',
  24: '2028-04-30',
  25: '2026-06-01',
  26: '2029-04-30',
});
const EOL_TABLE_MIN_MAJOR = 16;

/**
 * Node.js managers hm recognizes. `perVersionPrefix` managers give each Node.js version its own
 * global npm prefix, so a major switch needs global packages reinstalled.
 * @type {Readonly<Record<string, Readonly<{ label: string, kind: 'version-manager' | 'package-manager' | 'distro' | 'installer' | 'unknown', perVersionPrefix: boolean }>>>}
 */
export const NODE_MANAGERS = Object.freeze({
  volta: Object.freeze({ label: 'Volta', kind: 'version-manager', perVersionPrefix: false }),
  fnm: Object.freeze({ label: 'fnm', kind: 'version-manager', perVersionPrefix: true }),
  nvm: Object.freeze({ label: 'nvm', kind: 'version-manager', perVersionPrefix: true }),
  'nvm-windows': Object.freeze({ label: 'nvm-windows', kind: 'version-manager', perVersionPrefix: true }),
  mise: Object.freeze({ label: 'mise', kind: 'version-manager', perVersionPrefix: true }),
  asdf: Object.freeze({ label: 'asdf', kind: 'version-manager', perVersionPrefix: true }),
  winget: Object.freeze({ label: 'WinGet', kind: 'package-manager', perVersionPrefix: false }),
  scoop: Object.freeze({ label: 'Scoop', kind: 'package-manager', perVersionPrefix: false }),
  choco: Object.freeze({ label: 'Chocolatey', kind: 'package-manager', perVersionPrefix: false }),
  brew: Object.freeze({ label: 'Homebrew', kind: 'package-manager', perVersionPrefix: false }),
  port: Object.freeze({ label: 'MacPorts', kind: 'package-manager', perVersionPrefix: false }),
  snap: Object.freeze({ label: 'snap', kind: 'package-manager', perVersionPrefix: false }),
  nix: Object.freeze({ label: 'Nix', kind: 'package-manager', perVersionPrefix: false }),
  apt: Object.freeze({ label: 'apt (distro package)', kind: 'distro', perVersionPrefix: false }),
  dnf: Object.freeze({ label: 'dnf (distro package)', kind: 'distro', perVersionPrefix: false }),
  yum: Object.freeze({ label: 'yum (distro package)', kind: 'distro', perVersionPrefix: false }),
  zypper: Object.freeze({ label: 'zypper (distro package)', kind: 'distro', perVersionPrefix: false }),
  rpm: Object.freeze({ label: 'rpm (distro package)', kind: 'distro', perVersionPrefix: false }),
  pacman: Object.freeze({ label: 'pacman (distro package)', kind: 'distro', perVersionPrefix: false }),
  apk: Object.freeze({ label: 'apk (distro package)', kind: 'distro', perVersionPrefix: false }),
  system: Object.freeze({ label: 'distro package', kind: 'distro', perVersionPrefix: false }),
  official: Object.freeze({ label: 'official installer', kind: 'installer', perVersionPrefix: false }),
  unknown: Object.freeze({ label: 'unknown', kind: 'unknown', perVersionPrefix: false }),
});

export { NODE_MANAGER_UPGRADE_COMMANDS };

const VERSION_RE = /^v?(\d{1,4})\.(\d{1,6})\.(\d{1,6})$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const CODENAME_RE = /^[A-Za-z][A-Za-z0-9 _-]{0,31}$/;
const SCOOP_APP_RE = /^nodejs[a-z0-9.-]{0,40}$/;
const BREW_FORMULA_RE = /^node(?:@\d{1,3})?$/;
const OS_PKG_RE = /^[A-Za-z0-9][A-Za-z0-9.+_@-]{0,127}$/;
const NPM_PKG_RE = /^(?:@[a-z0-9][a-z0-9._-]{0,100}\/)?[a-z0-9][a-z0-9._-]{0,100}$/;
const WINGET_IDS = Object.freeze(['OpenJS.NodeJS.LTS', 'OpenJS.NodeJS']);
const DISTRO_MANAGERS = new Set(['apt', 'dnf', 'yum', 'zypper', 'rpm', 'pacman', 'apk']);

/**
 * Parse `v22.11.0` / `22.11.0` into numeric parts.
 * @param {unknown} raw
 * @returns {{ version: string, major: number, minor: number, patch: number } | null}
 */
export function parseNodeVersion(raw) {
  const m = VERSION_RE.exec(String(raw ?? '').trim());
  if (!m) return null;
  const [major, minor, patch] = [Number(m[1]), Number(m[2]), Number(m[3])];
  return { version: `${major}.${minor}.${patch}`, major, minor, patch };
}

/** @param {number} major */
export function getNodeEolDate(major) {
  return Number.isInteger(major) && Object.hasOwn(NODE_EOL_DATES, String(major)) ? NODE_EOL_DATES[major] : null;
}

/** Homebrew prefixes whose `bin/brew` hm trusts to upgrade a keg it owns. */
/** Kept in sync with `TRUSTED_BREW_BINS` in doctor-fix-node.js. */
export const TRUSTED_BREW_PREFIXES = Object.freeze(['/opt/homebrew', '/usr/local', '/home/linuxbrew/.linuxbrew']);

function makeManager(id, extra = {}) {
  const meta = Object.hasOwn(NODE_MANAGERS, id) ? NODE_MANAGERS[id] : NODE_MANAGERS.unknown;
  return {
    id: Object.hasOwn(NODE_MANAGERS, id) ? id : 'unknown',
    label: meta.label,
    kind: meta.kind,
    perVersionPrefix: meta.perVersionPrefix,
    packageName: typeof extra.packageName === 'string' && extra.packageName ? extra.packageName : null,
    ...(typeof extra.brewPrefix === 'string' ? { brewPrefix: extra.brewPrefix } : {}),
    ...(extra.scope === 'global' ? { scope: 'global' } : {}),
    ...(extra.rootMismatch ? { rootMismatch: true } : {}),
  };
}

/**
 * Classify the manager that owns a `node` executable from its path (and its resolved target).
 * Pure apart from an optional realpath/existence check; inject them for cross-platform tests.
 *
 * @param {string} execPath Absolute path of the `node` binary (usually `process.execPath`).
 * @param {{
 *   platform?: string,
 *   env?: Record<string, string | undefined>,
 *   realpathSync?: ((p: string) => string) | null,
 *   existsSync?: (p: string) => boolean,
 *   osPkgResolver?: { resolve: (p: string) => { manager?: string, packageName?: string } | null } | null,
 *   wingetPackageId?: string | null,
 *   homedir?: string | null,
 * }} [opts]
 */
export function classifyNodeManager(execPath, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const isWin = platform === 'win32';
  const sameHost = platform === process.platform;
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  if (typeof execPath !== 'string' || !execPath.trim() || execPath.includes('\0')) return makeManager('unknown');
  const raw = execPath.trim();
  const realpathFn = opts.realpathSync === undefined ? (sameHost ? fs.realpathSync : null) : opts.realpathSync;
  const existsFn = typeof opts.existsSync === 'function' ? opts.existsSync : sameHost ? fs.existsSync : () => false;
  let real = null;
  try {
    real = typeof realpathFn === 'function' ? realpathFn(raw) : null;
  } catch {}

  const norm = (/** @type {string} */ p) => {
    let s = String(p).replace(/\\/g, '/');
    if (isWin) s = s.toLowerCase();
    return s.replace(/\/+$/, '');
  };
  const cands = [...new Set([raw, real].filter((p) => typeof p === 'string' && p).map(norm))];
  const envGet = (/** @type {string} */ key) => String(getEnvCaseInsensitive(env, key) || '').trim();
  const under = (/** @type {string} */ dir) => {
    if (!dir) return false;
    const d = norm(dir);
    return Boolean(d) && cands.some((c) => c.startsWith(`${d}/`));
  };
  const match = (/** @type {RegExp} */ re) => {
    for (const c of cands) {
      const m = re.exec(c);
      if (m) return m;
    }
    return null;
  };

  let home = opts.homedir === undefined ? (sameHost ? safeHomedir() : envGet(isWin ? 'USERPROFILE' : 'HOME')) : opts.homedir;
  home = typeof home === 'string' ? home.trim() : '';
  const inHome = (/** @type {string} */ rel) => (home ? `${home}/${rel}` : '');
  const xdgData = envGet('XDG_DATA_HOME') || inHome('.local/share');
  const winLocal = envGet('LOCALAPPDATA') || inHome('AppData/Local');
  const winRoaming = envGet('APPDATA') || inHome('AppData/Roaming');
  // Each manager CLI changes one root: the one its env var names, else its platform default (the first
  // default that exists, in the manager's own order). A Node.js outside that root belongs to another
  // install, and an unknown home leaves the root unknown: both keep the upgrade manual (`rootMismatch`).
  const ownedRoot = (/** @type {string} */ envRoot, /** @type {string[]} */ defaults) => {
    if (envRoot) return under(envRoot);
    const known = defaults.filter(Boolean);
    const root = known.find((d) => existsFn(d));
    return root ? under(root) : known.some((d) => under(d));
  };
  const voltaDefault = isWin ? (winLocal ? `${winLocal}/Volta` : '') : inHome('.volta');
  // fnm prefers its data dir, then the legacy ~/.fnm, then (macOS) the old Application Support dir.
  const fnmDefaults = [
    isWin ? (winRoaming ? `${winRoaming}/fnm` : '') : xdgData ? `${xdgData}/fnm` : '',
    inHome('.fnm'),
    platform === 'darwin' ? inHome('Library/Application Support/fnm') : '',
  ];
  const miseDefault = isWin ? (winLocal ? `${winLocal}/mise` : '') : xdgData ? `${xdgData}/mise` : '';

  // Version managers first: their binaries can sit under a package manager's prefix.
  if (isWin) {
    const nvmSymlink = envGet('NVM_SYMLINK');
    if (nvmSymlink && cands.some((c) => path.posix.dirname(c) === norm(nvmSymlink))) return makeManager('nvm-windows');
    if (under(envGet('NVM_HOME')) || match(/\/appdata\/roaming\/nvm\/v\d/)) return makeManager('nvm-windows');
  }
  const voltaHome = envGet('VOLTA_HOME');
  if (under(voltaHome) || match(/\/\.?volta\/tools\/image\/node\//)) return makeManager('volta', { rootMismatch: !ownedRoot(voltaHome, [voltaDefault]) });
  const fnmDir = envGet('FNM_DIR');
  if (under(fnmDir) || match(/\/\.?fnm\/node-versions\//) || match(/\/fnm_multishells\//)) {
    return makeManager('fnm', { rootMismatch: !ownedRoot(fnmDir, fnmDefaults) });
  }
  if (!isWin && (under(envGet('NVM_DIR')) || match(/\/\.nvm\/versions\/node\//))) return makeManager('nvm');
  const miseData = envGet('MISE_DATA_DIR');
  const miseInstalls = miseData ? path.join(miseData, 'installs') : '';
  if (under(miseInstalls) || match(/\/mise\/installs\/node(?:js)?\//)) return makeManager('mise', { rootMismatch: !ownedRoot(miseInstalls, [miseDefault ? `${miseDefault}/installs` : '']) });
  const asdfData = envGet('ASDF_DATA_DIR');
  if ((asdfData && under(path.join(asdfData, 'installs'))) || match(/\/\.asdf\/installs\/nodejs\//)) return makeManager('asdf');

  // Scoop apps live in `<root>/apps/<app>/`: the default `scoop` roots, or custom `SCOOP` / `SCOOP_GLOBAL` roots.
  const scoopGlobalRoot = envGet('SCOOP_GLOBAL');
  const appUnder = (/** @type {string} */ root) => {
    if (!root) return null;
    const prefix = `${norm(root)}/apps/`;
    const hit = cands.find((c) => c.startsWith(prefix));
    return hit ? hit.slice(prefix.length).split('/')[0] : null;
  };
  const scoopApp = match(/\/scoop\/apps\/([^/]+)\//)?.[1] || appUnder(scoopGlobalRoot) || appUnder(envGet('SCOOP'));
  if (scoopApp && SCOOP_APP_RE.test(scoopApp)) {
    const globalScoop = Boolean(appUnder(scoopGlobalRoot)) || Boolean(match(/^[a-z]:\/programdata\/scoop\/apps\//));
    return makeManager('scoop', { packageName: scoopApp, scope: globalScoop ? 'global' : 'user' });
  }
  if (match(/\/scoop\/shims\/node(?:\.exe)?$/)) return makeManager('scoop');
  const chocoLib = match(/\/chocolatey\/lib\/(nodejs[^/]*)\//);
  if (chocoLib) return makeManager('choco', { packageName: chocoLib[1].replace(/\.install$/, '') });
  if (match(/\/chocolatey\/bin\/node(?:\.exe)?$/)) return makeManager('choco');
  const wingetPkg = match(/\/microsoft\/winget\/packages\/(openjs\.nodejs(?:\.lts)?)_/i);
  if (wingetPkg) {
    return makeManager('winget', { packageName: /\.lts$/i.test(wingetPkg[1]) ? 'OpenJS.NodeJS.LTS' : 'OpenJS.NodeJS' });
  }
  if (match(/\/winget\/links\/node(?:\.exe)?$/)) return makeManager('winget');

  if (!isWin) {
    const cellar = match(/^(.*)\/Cellar\/(node(?:@\d{1,3})?)\/[^/]+\/bin\/node$/);
    if (cellar) {
      const brewPrefix = TRUSTED_BREW_PREFIXES.includes(cellar[1]) ? cellar[1] : null;
      return makeManager('brew', { packageName: cellar[2], ...(brewPrefix ? { brewPrefix } : {}) });
    }
    if (match(/^\/opt\/homebrew\//) || match(/^\/home\/linuxbrew\/\.linuxbrew\//)) return makeManager('brew');
    if (match(/^\/opt\/local\//)) return makeManager('port');
    if (match(/^\/snap\//)) return makeManager('snap', { packageName: 'node' });
    if (match(/^\/nix\/store\//) || match(/\/\.nix-profile\//)) return makeManager('nix');
  }

  if (isWin) {
    const programFiles = [envGet('ProgramFiles'), envGet('ProgramW6432'), 'C:\\Program Files'].filter(Boolean);
    if (programFiles.some((dir) => under(path.win32.join(dir, 'nodejs')))) {
      const chocoRoot = envGet('ChocolateyInstall') || 'C:\\ProgramData\\chocolatey';
      for (const name of ['nodejs-lts', 'nodejs']) {
        if (existsFn(path.win32.join(chocoRoot, 'lib', name))) return makeManager('choco', { packageName: name });
      }
      const wingetId = typeof opts.wingetPackageId === 'string' ? opts.wingetPackageId : null;
      if (wingetId && WINGET_IDS.includes(wingetId)) return makeManager('winget', { packageName: wingetId });
      return makeManager('official');
    }
    return makeManager('unknown');
  }

  if (match(/^\/usr\/local\/(?:bin|lib\/nodejs)\//) || match(/^\/opt\/node[^/]*\/bin\/node$/)) return makeManager('official');
  if (match(/^\/(?:usr\/)?bin\/node(?:js)?$/) || match(/^\/usr\/lib\/node/)) {
    const resolver = opts.osPkgResolver;
    const owner = resolver && typeof resolver.resolve === 'function' ? resolver.resolve(real || raw) : null;
    if (owner?.manager && DISTRO_MANAGERS.has(owner.manager)) {
      const pkg = typeof owner.packageName === 'string' && OS_PKG_RE.test(owner.packageName) ? owner.packageName : null;
      return makeManager(owner.manager, { packageName: pkg });
    }
    return makeManager('system');
  }
  return makeManager('unknown');
}

function safeHomedir() {
  try {
    return os.homedir();
  } catch {
    return '';
  }
}

/** True when a Windows `node.exe` lives in `%ProgramFiles%\nodejs` (MSI install: WinGet, Chocolatey or nodejs.org). */
export function isProgramFilesNode(execPath, env = process.env) {
  if (typeof execPath !== 'string' || !execPath) return false;
  const p = execPath.replace(/\\/g, '/').toLowerCase();
  const dirs = [getEnvCaseInsensitive(env, 'ProgramFiles'), getEnvCaseInsensitive(env, 'ProgramW6432'), 'C:\\Program Files']
    .filter(Boolean)
    .map((d) => `${String(d).replace(/\\/g, '/').toLowerCase().replace(/\/+$/, '')}/nodejs/`);
  return dirs.some((d) => p.startsWith(d));
}

/**
 * Ask WinGet whether it can upgrade the MSI Node.js install (read-only `winget list`).
 * Returns the matching package id, or `null`. It never accepts source agreements: when WinGet needs
 * consent, the probe finds nothing and ownership stays `official`.
 *
 * @param {{ signal?: AbortSignal | null, env?: Record<string, string | undefined>, timeoutMs?: number, runCapture?: (cmd: string, args: string[], o: any) => Promise<{ ok: boolean, stdout: string }> }} [opts]
 * @feature subprocess
 * @boundary Runs read-only `winget list --id OpenJS.NodeJS[.LTS] -e --disable-interactivity` (no agreement acceptance) with shell: false and a bounded timeout to find the package that owns an MSI Node.js install.
 */
export async function probeWingetNodePackage(opts = {}) {
  let run = opts.runCapture;
  let cmdPath = 'winget';
  let runOpts = {};
  if (typeof run !== 'function') {
    const [{ resolveStandaloneInstallerCommand }, { captureSubprocess }] = await Promise.all([
      import('./utilities.js'),
      import('./subprocess.js'),
    ]);
    const resolved = resolveStandaloneInstallerCommand('winget', { env: opts.env });
    if (!resolved.ok || !resolved.path) return null;
    cmdPath = resolved.path;
    runOpts = { env: resolved.env, cwd: resolved.cwd };
    run = captureSubprocess;
  }
  for (const id of WINGET_IDS) {
    if (opts.signal?.aborted) return null;
    const res = await run(cmdPath, ['list', '--id', id, '-e', '--disable-interactivity'], {
      ...runOpts,
      timeoutMs: opts.timeoutMs || WINGET_PROBE_TIMEOUT_MS,
      signal: opts.signal || undefined,
      maxStdoutBytes: 64 * 1024,
    });
    const escaped = id.replace(/\./g, '\\.');
    if (res?.ok && new RegExp(`(?:^|\\s)${escaped}(?:\\s|$)`, 'm').test(String(res.stdout || ''))) return id;
  }
  return null;
}

/**
 * Reduce `https://nodejs.org/dist/index.json` to the Active LTS release and the newest patch per major.
 * @param {unknown} data
 * @returns {{ activeLts: { version: string, major: number, codename: string | null, date: string | null } | null, latestByMajor: Record<string, string> } | null}
 */
export function parseNodeDistIndex(data) {
  if (!Array.isArray(data)) return null;
  /** @type {Record<string, string>} */
  const latestByMajor = {};
  let activeLts = null;
  for (const entry of data.slice(0, MAX_INDEX_ENTRIES)) {
    if (!entry || typeof entry !== 'object') continue;
    const v = parseNodeVersion(entry.version);
    if (!v || v.major < EOL_TABLE_MIN_MAJOR - 2) continue;
    const key = String(v.major);
    if (!Object.hasOwn(latestByMajor, key) || compareSemver(v.version, latestByMajor[key]) === 1) {
      latestByMajor[key] = v.version;
    }
    if (typeof entry.lts === 'string' && entry.lts && (!activeLts || compareSemver(v.version, activeLts.version) === 1)) {
      activeLts = {
        version: v.version,
        major: v.major,
        codename: CODENAME_RE.test(entry.lts) ? entry.lts : null,
        date: typeof entry.date === 'string' && DATE_RE.test(entry.date) ? entry.date : null,
      };
    }
  }
  if (!activeLts && Object.keys(latestByMajor).length === 0) return null;
  return { activeLts, latestByMajor };
}

function sanitizeLtsCache(raw) {
  if (!raw || typeof raw !== 'object' || raw.schemaVersion !== 1) return null;
  const fetchedMs = Date.parse(String(raw.fetchedAt || ''));
  if (!Number.isFinite(fetchedMs)) return null;
  const lts = raw.activeLts;
  const v = lts && typeof lts === 'object' ? parseNodeVersion(lts.version) : null;
  /** @type {Record<string, string>} */
  const latestByMajor = {};
  if (raw.latestByMajor && typeof raw.latestByMajor === 'object') {
    for (const [k, val] of Object.entries(raw.latestByMajor).slice(0, 64)) {
      const pv = parseNodeVersion(val);
      if (/^\d{1,4}$/.test(k) && pv && String(pv.major) === k) latestByMajor[k] = pv.version;
    }
  }
  return {
    schemaVersion: 1,
    fetchedAt: new Date(fetchedMs).toISOString(),
    activeLts: v
      ? {
          version: v.version,
          major: v.major,
          codename: typeof lts.codename === 'string' && CODENAME_RE.test(lts.codename) ? lts.codename : null,
          date: typeof lts.date === 'string' && DATE_RE.test(lts.date) ? lts.date : null,
        }
      : null,
    latestByMajor,
  };
}

/** Path of the Node.js LTS cache file (`HM_CACHE_DIR` aware). */
export function getNodeLtsCachePath(cacheDir = null) {
  const dir = typeof cacheDir === 'string' && cacheDir.trim() ? path.resolve(cacheDir.trim()) : getCacheDir();
  return path.join(dir, NODE_LTS_CACHE_FILE);
}

/**
 * Read the cached Active LTS metadata without following a symlinked cache file.
 * @param {{ cacheDir?: string | null }} [opts]
 */
export function readNodeLtsCache(opts = {}) {
  const res = readRegularFileNoFollowSafe(getNodeLtsCachePath(opts.cacheDir), { maxBytes: NODE_LTS_CACHE_MAX_BYTES });
  if (res.status !== 'ok' || res.truncated || !res.raw.trim()) return null;
  try {
    return sanitizeLtsCache(JSON.parse(res.raw));
  } catch {
    return null;
  }
}

/**
 * Persist Active LTS metadata atomically with mode 0600.
 * @feature config-writes
 * @boundary Atomically writes the sanitized node-lts.json Active LTS cache (mode 0600) under the hm cache directory.
 */
export function writeNodeLtsCache(payload, opts = {}) {
  const clean = sanitizeLtsCache(payload);
  if (!clean) return false;
  const dest = getNodeLtsCachePath(opts.cacheDir);
  const dir = path.dirname(dest);
  try {
    return withCacheWipeLock(dir, () => {
      if (opts.startWipeMarker !== undefined && hasCacheWipeOccurred(dir, opts.startWipeMarker)) return false;
      writeFileAtomic(dest, `${JSON.stringify(clean, null, 2)}\n`, { mode: 0o600, tmpPrefix: '.node-lts' });
      return true;
    });
  } catch {
    return false;
  }
}

function ltsView(cache, status, extra = {}) {
  return {
    status,
    fetchedAt: cache?.fetchedAt ?? null,
    activeLts: cache?.activeLts ?? null,
    latestByMajor: cache?.latestByMajor ?? {},
    ...extra,
  };
}

/**
 * Active LTS metadata: the cache when fresh, else one bounded fetch of the Node.js release index.
 * Offline mode (`--offline`, `HM_OFFLINE`, `offlineMode`) never fetches; a failed fetch falls back
 * to a stale cache. `status` is `fresh`, `cached`, `stale`, `offline` or `unavailable`.
 *
 * @param {{ cacheDir?: string | null, force?: boolean, offline?: boolean, env?: Record<string, string | undefined>,
 *   timeoutMs?: number, signal?: AbortSignal | null, fetchFn?: typeof fetch, now?: number, skipCacheWrite?: boolean }} [opts]
 * @feature network
 * @boundary Fetches https://nodejs.org/dist/index.json via fetchWithNetPolicy (honors --offline and --timeout) at most once per 24 h and caches only the Active LTS summary.
 */
export async function getNodeLtsInfo(opts = {}) {
  const now = Number.isFinite(opts.now) ? Number(opts.now) : Date.now();
  const env = opts.env || process.env;
  const cache = readNodeLtsCache(opts);
  const age = cache ? now - Date.parse(cache.fetchedAt) : Infinity;
  if (cache && !opts.force && age >= 0 && age < NODE_LTS_CACHE_TTL_MS) return ltsView(cache, 'cached');
  if (isOfflineMode({ env, offline: opts.offline })) {
    return ltsView(cache, cache ? 'offline' : 'unavailable', { offline: true });
  }
  const cacheDir = path.dirname(getNodeLtsCachePath(opts.cacheDir));
  const startWipeMarker = readCacheWipeMarker(cacheDir);
  const data = await fetchJson(NODE_DIST_INDEX_URL, opts.timeoutMs, {
    env,
    signal: opts.signal || null,
    defaultTimeoutMs: NODE_LTS_FETCH_DEFAULT_TIMEOUT_MS,
    ...(typeof opts.offline === 'boolean' ? { offline: opts.offline } : {}),
    ...(typeof opts.fetchFn === 'function' ? { fetchFn: opts.fetchFn } : {}),
    purpose: 'Node.js release index',
  }).catch(() => null);
  const parsed = parseNodeDistIndex(data);
  if (!parsed) return ltsView(cache, cache ? 'stale' : 'unavailable', { error: 'Node.js release index unavailable' });
  const fresh = { schemaVersion: 1, fetchedAt: new Date(now).toISOString(), ...parsed };
  if (!opts.skipCacheWrite) writeNodeLtsCache(fresh, { cacheDir: opts.cacheDir, startWipeMarker });
  return ltsView(sanitizeLtsCache(fresh), 'fresh');
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * EOL / Active LTS status of a Node.js version.
 * @param {{ nodeVersion: string, lts?: { activeLts?: { version: string, major: number } | null, latestByMajor?: Record<string, string> } | null, now?: number }} input
 */
export function evaluateNodeRuntimeStatus({ nodeVersion, lts = null, now = Date.now() }) {
  const v = parseNodeVersion(nodeVersion);
  if (!v) return { version: null, major: null, eolDate: null, isEol: false, approachingEol: false, daysToEol: null, belowNextMin: false, activeLtsVersion: null, latestInMajor: null, outdated: false, status: 'unknown' };
  const eolDate = getNodeEolDate(v.major);
  const eolMs = eolDate ? Date.parse(`${eolDate}T00:00:00Z`) : NaN;
  const isEol = Number.isFinite(eolMs) ? now >= eolMs : v.major < EOL_TABLE_MIN_MAJOR;
  const daysToEol = Number.isFinite(eolMs) ? Math.ceil((eolMs - now) / DAY_MS) : null;
  const belowNextMin = v.major < NEXT_MIN_NODE_MAJOR;
  const approachingEol = !isEol && (belowNextMin || (daysToEol !== null && daysToEol <= NODE_APPROACHING_EOL_DAYS));
  const activeLts = lts?.activeLts && parseNodeVersion(lts.activeLts.version) ? lts.activeLts : null;
  const latestInMajor =
    lts?.latestByMajor && Object.hasOwn(lts.latestByMajor, String(v.major)) ? lts.latestByMajor[String(v.major)] : null;
  const outdated = Boolean(activeLts && v.major <= activeLts.major && compareSemver(v.version, activeLts.version) === -1);
  let status = 'current';
  if (isEol) status = 'eol';
  else if (approachingEol) status = 'approaching-eol';
  else if (outdated) status = 'outdated';
  else if (!activeLts) status = 'unknown';
  return {
    version: v.version,
    major: v.major,
    eolDate,
    isEol,
    approachingEol,
    daysToEol,
    belowNextMin,
    activeLtsVersion: activeLts?.version ?? null,
    latestInMajor,
    outdated,
    status,
  };
}

const step = (cmd, args) => ({ cmd, args, label: [cmd, ...args].join(' ') });

/**
 * The manager-specific upgrade to the Active LTS line. `auto` plans run their `steps` (shell: false)
 * after confirmation; the rest are `guided` with exact commands to run by hand.
 *
 * @param {{ id: string, packageName?: string | null, brewPrefix?: string, scope?: string, rootMismatch?: boolean }} manager
 * @param {{ ltsMajor?: number | null, ltsVersion?: string | null, platform?: string }} [opts]
 * @returns {{ managerId: string, auto: boolean, steps: { cmd: string, args: string[], label: string }[], commands: string[], notes: string[] }}
 */
export function buildNodeUpgradePlan(manager, opts = {}) {
  const id = manager && Object.hasOwn(NODE_MANAGERS, manager.id) ? manager.id : 'unknown';
  const pkg = manager?.packageName || null;
  const lts = Number.isInteger(opts.ltsMajor) && opts.ltsMajor > 0 ? opts.ltsMajor : null;
  const ltsVersion = parseNodeVersion(opts.ltsVersion)?.version ?? null;
  const otherRoot = (/** @type {string} */ envVar) =>
    `The Node.js running hm is outside the root that ${envVar} (or its default) names, so the command would change a different install. Run these with ${envVar} set to the root that owns this Node.js.`;
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const auto = (/** @type {{ cmd: string, args: string[], label: string }[]} */ steps, notes = []) => ({
    managerId: id,
    auto: true,
    steps,
    commands: steps.map((s) => s.label),
    notes,
  });
  const guided = (/** @type {string[]} */ commands, notes = []) => ({ managerId: id, auto: false, steps: [], commands, notes });
  const newShell = 'Open a new terminal afterwards so PATH picks up the new version.';
  const download = 'Download the LTS installer from https://nodejs.org/en/download and run it; it upgrades the existing install in place.';
  const noTarget = 'The Node.js release index is unavailable, so hm does not know the LTS major. Run `hm doctor` online to get the exact commands.';

  switch (id) {
    // Only packages that track the LTS line upgrade unattended; a Current-channel package would move
    // to a newer non-LTS major, so it gets a guided channel switch instead.
    case 'winget':
      if (pkg === 'OpenJS.NodeJS.LTS') return auto([step('winget', ['upgrade', '--id', 'OpenJS.NodeJS.LTS', '-e'])], [newShell]);
      if (pkg === 'OpenJS.NodeJS') {
        return guided(['winget uninstall --id OpenJS.NodeJS -e', 'winget install --id OpenJS.NodeJS.LTS -e'], [
          'OpenJS.NodeJS tracks the Current release line; switch to the LTS package.',
          newShell,
        ]);
      }
      return guided(['winget upgrade --id OpenJS.NodeJS.LTS -e'], ['Check the package id with `winget list node` first.', newShell]);
    case 'scoop':
      if (pkg === 'nodejs-lts' && manager?.scope === 'global') {
        return guided(['scoop update nodejs-lts --global'], ['This is a global Scoop install; run it from an elevated (administrator) terminal.', newShell]);
      }
      if (pkg === 'nodejs-lts') return auto([step('scoop', ['update', 'nodejs-lts'])], [newShell]);
      if (pkg && SCOOP_APP_RE.test(pkg)) {
        const g = manager?.scope === 'global' ? ' --global' : '';
        return guided([`scoop uninstall ${pkg}${g}`, `scoop install nodejs-lts${g}`], [
          `The Scoop app ${pkg} does not track the LTS line; switch to nodejs-lts.`,
          newShell,
        ]);
      }
      return guided(['scoop update nodejs-lts'], ['Check the app name with `scoop list node` first.', newShell]);
    case 'brew': {
      const formula = pkg && BREW_FORMULA_RE.test(pkg) ? pkg : 'node';
      const kegMajor = /^node@(\d+)$/.exec(formula);
      const brewBin = manager?.brewPrefix && TRUSTED_BREW_PREFIXES.includes(manager.brewPrefix) ? `${manager.brewPrefix}/bin/brew` : null;
      if (kegMajor && lts && Number(kegMajor[1]) >= lts) {
        // Run the `brew` of the prefix that owns this keg: with Intel and ARM Homebrew side by side, PATH may name the other one.
        if (brewBin) return auto([step(brewBin, ['upgrade', formula])], [newShell]);
        return guided([`brew upgrade ${formula}`], [newShell]);
      }
      if (!lts) return guided([], [noTarget]);
      const brewCmd = brewBin || 'brew';
      const optDir = manager?.brewPrefix ? `${manager.brewPrefix}/opt` : '<brew prefix>/opt';
      return guided([`${brewCmd} install node@${lts}`, `${brewCmd} unlink ${formula}`, `${brewCmd} link --overwrite --force node@${lts}`], [
        formula === 'node'
          ? 'The Homebrew `node` formula tracks the Current release line, so `brew upgrade node` may skip LTS. These commands switch to the LTS formula.'
          : `${formula} is a versioned formula; move to node@${lts} rather than installing a second Node.js.`,
        `If your PATH lists ${optDir}/${formula}/bin, replace it with ${optDir}/node@${lts}/bin.`,
        newShell,
      ]);
    }
    case 'volta': {
      const pinned = 'Volta pins each global tool to the Node.js it was installed with; reinstall them with `volta install` so they move to the new version.';
      if (manager?.rootMismatch) {
        return guided(['volta install node@lts'], [otherRoot('VOLTA_HOME'), pinned]);
      }
      return auto([step('volta', ['install', 'node@lts'])], [pinned]);
    }
    case 'fnm': {
      const steps = [step('fnm', ['install', '--lts']), step('fnm', ['default', 'lts-latest'])];
      if (manager?.rootMismatch) return guided(steps.map((s) => s.label), [otherRoot('FNM_DIR'), newShell]);
      return auto(steps, [newShell]);
    }
    case 'mise': {
      const steps = [step('mise', ['use', '-g', 'node@lts'])];
      if (manager?.rootMismatch) return guided(steps.map((s) => s.label), [otherRoot('MISE_DATA_DIR'), newShell]);
      return auto(steps, [newShell]);
    }
    case 'nvm':
      return guided(["nvm install --lts --reinstall-packages-from=current", "nvm alias default 'lts/*'"], [
        'nvm is a shell function, so hm cannot run it for you. Run these in your shell.',
        newShell,
      ]);
    case 'nvm-windows':
      return guided(['nvm install lts', 'nvm use lts'], ['Run these in a terminal; `nvm use` may ask for administrator approval.', newShell]);
    case 'asdf':
      // `asdf set` writes its argument to .tool-versions verbatim, so both commands name the exact release.
      if (!ltsVersion) return guided([], [noTarget]);
      return guided([`asdf install nodejs ${ltsVersion}`, `asdf set --home nodejs ${ltsVersion}`], [
        'asdf before 0.16 uses `asdf global nodejs <version>` instead of `asdf set --home`.',
        newShell,
      ]);
    case 'choco': {
      const elevated = 'Run these from an elevated (administrator) terminal.';
      if (pkg === 'nodejs') {
        return guided(['choco uninstall nodejs -y', 'choco install nodejs-lts -y'], [
          'The Chocolatey nodejs package tracks the Current release line; switch to nodejs-lts.',
          elevated,
          newShell,
        ]);
      }
      return guided(['choco upgrade nodejs-lts -y'], [...(pkg === 'nodejs-lts' ? [] : ['Check the package name with `choco list nodejs` first.']), elevated, newShell]);
    }
    case 'snap':
      if (!lts) return guided([], [noTarget]);
      return guided([`sudo snap refresh node --channel=${lts}/stable`], [newShell]);
    case 'port':
      if (!lts) return guided([], [noTarget]);
      return guided([`sudo port install nodejs${lts}`, `sudo port select --set nodejs nodejs${lts}`], [newShell]);
    case 'nix':
      if (!lts) return guided([], [noTarget]);
      return guided([`nix profile install nixpkgs#nodejs_${lts}`], ['Or update the nixpkgs input that provides Node.js in your configuration.', newShell]);
    case 'apt':
    case 'dnf':
    case 'yum':
    case 'zypper':
    case 'rpm':
    case 'pacman':
    case 'apk':
    case 'system': {
      const name = pkg && OS_PKG_RE.test(pkg) ? pkg : 'nodejs';
      const byPm = {
        apt: `sudo apt-get install --only-upgrade ${name}`,
        dnf: `sudo dnf upgrade ${name}`,
        yum: `sudo yum update ${name}`,
        zypper: `sudo zypper update ${name}`,
        pacman: `sudo pacman -Syu ${name}`,
        apk: `sudo apk upgrade ${name}`,
      };
      return guided(Object.hasOwn(byPm, id) ? [byPm[id]] : [], [
        ...(id === 'rpm' ? ['rpm owns this Node.js but hm found no dnf, yum, or zypper; upgrade the package with your distribution tools.'] : []),
        'Distro repositories often lag the Node.js LTS line. If the packaged version stays old, either add the NodeSource repository (its nodejs package replaces the distro one; keep it), or install Node.js with one version manager and then remove the distro nodejs package so only one Node.js stays on PATH.',
      ]);
    }
    case 'official':
      if (platform === 'win32') {
        return guided(['winget upgrade --id OpenJS.NodeJS.LTS -e'], ['If WinGet does not list Node.js:', download]);
      }
      return guided([], [download, newShell]);
    default:
      return guided([], [
        'hm could not tell which tool installed this Node.js. Upgrade it with the same tool you used to install it.',
        'Do not add a second Node.js manager on top of an existing one; two installs on PATH shadow each other.',
      ]);
  }
}

/**
 * Global-package migration notice for per-version prefix managers (`nvm`, `nvm-windows`, `fnm`, `mise`, `asdf`).
 * @param {{ id: string, label?: string, perVersionPrefix?: boolean }} manager
 * @param {{ npmPackages?: string[], includeHarnessMgr?: boolean }} [opts]
 * @returns {{ packages: string[], command: string, notice: string } | null}
 */
export function buildNodeReinstallNotice(manager, opts = {}) {
  const isVolta = manager?.id === 'volta';
  if (!manager || !Object.hasOwn(NODE_MANAGERS, manager.id) || (!NODE_MANAGERS[manager.id].perVersionPrefix && !isVolta)) return null;
  const packages = [];
  if (opts.includeHarnessMgr !== false) packages.push('harness-mgr');
  for (const p of Array.isArray(opts.npmPackages) ? opts.npmPackages : []) {
    if (typeof p === 'string' && NPM_PKG_RE.test(p) && !packages.includes(p)) packages.push(p);
  }
  const label = NODE_MANAGERS[manager.id].label;
  if (isVolta) {
    if (opts.includeHarnessMgr === false) return null;
    const command = `volta install ${packages.join(' ')}`;
    return {
      packages,
      command,
      notice: `Volta pins each global tool to the Node.js it was installed with. If Volta installed hm, run \`${command}\` after the upgrade so hm runs on the new version.`,
    };
  }
  if (packages.length === 0) {
    return {
      packages,
      command: '',
      notice: `${label} keeps global npm packages per Node.js version. After switching majors, reinstall your global npm tools under the new version.`,
    };
  }
  const command = `npm install -g ${packages.join(' ')}`;
  return {
    packages,
    command,
    notice: `${label} keeps global npm packages per Node.js version. After switching majors, reinstall harness-mgr and npm-installed harnesses under the new version: \`${command}\``,
  };
}

/**
 * Plain, JSON-safe runtime report for Doctor, Status and Utilities.
 * @param {{ nodeVersion: string, execPath: string, manager: ReturnType<typeof classifyNodeManager>, lts?: any, now?: number, platform?: string }} input
 */
export function buildNodeRuntimeReport({ nodeVersion, execPath, manager, lts = null, now = Date.now(), platform = process.platform }) {
  const status = evaluateNodeRuntimeStatus({ nodeVersion, lts, now });
  const ltsMajor = lts?.activeLts?.major ?? null;
  return {
    version: status.version,
    major: status.major,
    execPath: typeof execPath === 'string' ? execPath : null,
    manager,
    lts: {
      status: typeof lts?.status === 'string' ? lts.status : 'unavailable',
      fetchedAt: lts?.fetchedAt ?? null,
      activeVersion: lts?.activeLts?.version ?? null,
      activeMajor: ltsMajor,
      codename: lts?.activeLts?.codename ?? null,
      latestInMajor: status.latestInMajor,
    },
    eol: {
      date: status.eolDate,
      isEol: status.isEol,
      approaching: status.approachingEol,
      daysLeft: status.daysToEol,
      belowNextMin: status.belowNextMin,
      nextMinMajor: NEXT_MIN_NODE_MAJOR,
    },
    status: status.status,
    upgrade: buildNodeUpgradePlan(manager, { ltsMajor, ltsVersion: lts?.activeLts?.version ?? null, platform }),
  };
}

/**
 * Cache-only runtime report: no network and no subprocess (Utilities rows, sync callers).
 * @param {{ nodeVersion?: string, execPath?: string, platform?: string, env?: Record<string, string | undefined>, cacheDir?: string | null, now?: number, osPkgResolver?: any, realpathSync?: any, existsSync?: any }} [opts]
 */
export function detectNodeRuntimeSync(opts = {}) {
  const now = Number.isFinite(opts.now) ? Number(opts.now) : Date.now();
  const cache = readNodeLtsCache(opts);
  const age = cache ? now - Date.parse(cache.fetchedAt) : Infinity;
  const lts = ltsView(cache, cache ? (age >= 0 && age < NODE_LTS_CACHE_TTL_MS ? 'cached' : 'stale') : 'unavailable');
  const execPath = opts.execPath ?? process.execPath;
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  return buildNodeRuntimeReport({
    nodeVersion: opts.nodeVersion ?? process.versions.node,
    execPath,
    manager: classifyNodeManager(execPath, opts),
    lts,
    now,
    platform,
  });
}

/** False in a sandbox session or with host discovery disabled: no package-owner or WinGet probes. */
export function hostProbesAllowed(env = process.env) {
  if (String(env.HM_SANDBOX_ROOT || '').trim()) return false;
  return !/^(?:1|true|yes)$/i.test(String(env.HM_DISABLE_HOST_DISCOVERY || '').trim());
}

/**
 * Runtime report for the `node` running hm: manager, EOL status and Active LTS (cached, else one
 * bounded fetch). On Windows an MSI install in `%ProgramFiles%\nodejs` is matched to WinGet with a
 * read-only `winget list` probe.
 *
 * @param {Parameters<typeof getNodeLtsInfo>[0] & { nodeVersion?: string, execPath?: string, platform?: string, probeWinget?: boolean, runCapture?: any, osPkgResolver?: any, realpathSync?: any, existsSync?: any }} [opts]
 */
export async function resolveNodeRuntime(opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const env = opts.env || process.env;
  const execPath = opts.execPath ?? process.execPath;
  const now = Number.isFinite(opts.now) ? Number(opts.now) : Date.now();
  // A sandbox session (HM_SANDBOX_ROOT) or HM_DISABLE_HOST_DISCOVERY never runs host probes.
  const hostProbes = hostProbesAllowed() && hostProbesAllowed(env);
  // A distro `node` (`/usr/bin/node`) needs the OS package owner (dpkg/rpm/pacman/apk, read-only and bounded).
  // Pass `osPkgResolver: null` to skip the queries (the TUI refines ownership in its worker thread).
  let osPkgResolver = opts.osPkgResolver;
  if (osPkgResolver === undefined && hostProbes && platform !== 'win32' && platform === process.platform) {
    osPkgResolver = await import('./utilities.js')
      .then((m) => m.createOsPackageOwnerResolver({ platform }))
      .catch(() => null);
  }
  const classifyOpts = { ...opts, env, platform, osPkgResolver };
  let manager = classifyNodeManager(execPath, classifyOpts);
  // Only an MSI install that nothing else claims (nvm-windows, Chocolatey) needs the WinGet probe.
  const wantsWinget =
    platform === 'win32' &&
    manager.id === 'official' &&
    opts.probeWinget !== false &&
    (hostProbes || typeof opts.runCapture === 'function') &&
    isProgramFilesNode(execPath, env) &&
    !isOfflineMode({ env, offline: opts.offline });
  const [lts, wingetPackageId] = await Promise.all([
    getNodeLtsInfo({ ...opts, env, now }),
    wantsWinget
      ? probeWingetNodePackage({ signal: opts.signal, env, runCapture: opts.runCapture }).catch(() => null)
      : Promise.resolve(null),
  ]);
  if (wingetPackageId) manager = classifyNodeManager(execPath, { ...classifyOpts, wingetPackageId });
  return buildNodeRuntimeReport({
    nodeVersion: opts.nodeVersion ?? process.versions.node,
    execPath,
    manager,
    lts,
    now,
    platform,
  });
}

/**
 * Re-classify a `system` (distro) Node.js with the OS package owner and rebuild its upgrade plan.
 * The TUI runs this inside the Doctor worker thread, because the owner queries are synchronous.
 * @param {ReturnType<typeof buildNodeRuntimeReport>} report
 * @param {{ osPkgResolver?: any, platform?: string }} [opts]
 */
export function refineNodeRuntimeOwner(report, opts = {}) {
  if (!report || report.manager?.id !== 'system' || !report.execPath || !opts.osPkgResolver) return report;
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const manager = classifyNodeManager(report.execPath, { platform, osPkgResolver: opts.osPkgResolver });
  if (manager.id === report.manager.id) return report;
  return { ...report, manager, upgrade: buildNodeUpgradePlan(manager, { ltsMajor: report.lts?.activeMajor ?? null, ltsVersion: report.lts?.activeVersion ?? null, platform }) };
}

/**
 * One-line summary such as `v22.11.0 · nvm · EOL 2027-04-30 (approaching) · Active LTS v24.12.0`.
 * @param {ReturnType<typeof buildNodeRuntimeReport> | null | undefined} report
 */
export function formatNodeRuntimeSummary(report) {
  if (!report || !report.version) return 'unknown';
  const parts = [`v${report.version}`, report.manager?.label || 'unknown'];
  if (report.eol?.isEol) parts.push(`EOL since ${report.eol.date || 'unknown date'}`);
  else if (report.eol?.approaching && report.eol.date) parts.push(`EOL ${report.eol.date}`);
  if (report.lts?.activeVersion) {
    parts.push(`Active LTS v${report.lts.activeVersion}${report.version === report.lts.activeVersion ? ' (current)' : ''}`);
  } else {
    parts.push(report.lts?.status === 'offline' ? 'LTS unknown (offline)' : 'LTS unknown');
  }
  return parts.join(' · ');
}
