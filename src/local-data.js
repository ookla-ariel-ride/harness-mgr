import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { clearActivityLog } from './activity-log.js';
import { invalidateInventoryCache } from './inventory-cache.js';
import { getCacheWipeLockIdentity, withCacheWipeLock, writeCacheWipeMarker } from './fs-safe.js';
import { clearInMemoryRegistryCache } from './registry.js';
import { bumpLocalCacheWipeGeneration } from './net.js';
import { getCacheDir, getConfigDir, getLegacyCacheDir, getLegacyConfigDir, IS_WIN } from './platform.js';

const CACHE_FILES_TO_WIPE = ['version-cache.json', 'self-update-cache.json', 'wsl-cache.json', 'registry-cache.json', 'node-lts.json'];
const CACHE_DIRS_TO_WIPE = ['registry-cache'];

function resolveConfigRoot(explicitDir) {
  if (typeof explicitDir === 'string' && explicitDir.trim()) {
    return path.resolve(explicitDir.trim());
  }
  const envVal = process.env.HM_CONFIG_DIR;
  if (typeof envVal === 'string' && envVal.trim()) {
    return path.resolve(envVal.trim());
  }
  return path.resolve(getConfigDir());
}

function resolveCacheRoot(explicitCacheDir) {
  if (typeof explicitCacheDir === 'string' && explicitCacheDir.trim()) {
    return path.resolve(explicitCacheDir.trim());
  }
  return path.resolve(getCacheDir());
}

function resolveBackupRoot(configDir, explicitBackupDir) {
  if (typeof explicitBackupDir === 'string' && explicitBackupDir.trim()) {
    return path.resolve(explicitBackupDir.trim());
  }
  const envVal = process.env.HM_BACKUP_DIR;
  if (typeof envVal === 'string' && envVal.trim()) {
    return path.resolve(envVal.trim());
  }
  return path.join(configDir, 'backups');
}

function stripTrailingPathSeps(dirPath) {
  return IS_WIN ? dirPath.replace(/[\\/]+$/, '') : dirPath.replace(/\/+$/, '');
}

function normKey(dirPath) {
  const resolved = path.resolve(dirPath);
  return stripTrailingPathSeps(IS_WIN ? resolved.toLowerCase() : resolved);
}

function tryRealpathNorm(dirPath) {
  try {
    return normKey(fs.realpathSync(dirPath));
  } catch {
    return null;
  }
}

function tryStatIdentity(dirPath) {
  try {
    const st = fs.statSync(dirPath, { bigint: true });
    if (st && st.isDirectory()) {
      return { dev: st.dev, ino: st.ino };
    }
  } catch {}
  return null;
}

function tryFileIdentity(filePath) {
  try {
    const st = fs.statSync(filePath, { bigint: true });
    if (st && st.isFile()) {
      return { dev: st.dev, ino: st.ino };
    }
  } catch {}
  return null;
}

function isSameDirectoryPath(a, b) {
  if (normKey(a) === normKey(b)) return true;
  const realA = tryRealpathNorm(a);
  const realB = tryRealpathNorm(b);
  if (realA && realB && realA === realB) return true;
  const idA = tryStatIdentity(a);
  const idB = tryStatIdentity(b);
  return Boolean(idA && idB && idA.dev === idB.dev && idA.ino === idB.ino);
}

/**
 * Return true if `candidateDir` is equal to or an ancestor of `protectedPath`, checked:
 * 1. Lexically (`normKey`),
 * 2. Via resolved `realpathSync` when both exist, and
 * 3. By walking `protectedPath` and its ancestors and comparing `(dev, ino)` directory identities
 *    (catching case-insensitive macOS/Windows volumes where `realpathSync` preserves input spelling).
 */
export function isSameOrAncestorPath(candidateDir, protectedPath) {
  const sep = IS_WIN ? '\\' : '/';
  const checkPair = (cand, prot) => {
    if (!cand || !prot) return false;
    return prot === cand || prot.startsWith(cand + sep);
  };
  if (checkPair(normKey(candidateDir), normKey(protectedPath))) return true;
  const realCand = tryRealpathNorm(candidateDir);
  const realProt = tryRealpathNorm(protectedPath);
  if (realCand && realProt && checkPair(realCand, realProt)) return true;

  const candId = tryStatIdentity(candidateDir);
  if (candId) {
    let cur = path.resolve(protectedPath);
    for (let depth = 0; depth < 64; depth++) {
      const curId = tryStatIdentity(cur);
      if (curId && curId.dev === candId.dev && curId.ino === candId.ino) {
        return true;
      }
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  return false;
}

/**
 * Verify a target wipe root directory is safe to operate inside BEFORE touching any files:
 * - Never filesystem root or user home directory.
 * - Must not be a symlink/junction itself, and must not traverse a symlinked ancestor
 *   below `os.tmpdir()` / `os.homedir()` (avoiding macOS `/var -> /private/var` false positives).
 *
 * @param {string} dirPath
 * @returns {{ safe: boolean, exists: boolean, reason?: string }}
 */
function verifySafeWipeRoot(dirPath) {
  const resolved = path.resolve(dirPath);
  const root = path.parse(resolved).root;
  const home = path.resolve(os.homedir());
  const tmp = path.resolve(os.tmpdir());
  const norm = (p) => stripTrailingPathSeps(IS_WIN ? p.toLowerCase() : p);

  if (!norm(resolved) || norm(resolved) === norm(root) || norm(resolved) === norm(home)) {
    return { safe: false, exists: true, reason: 'Refused unsafe root or home directory target' };
  }

  // Also compare filesystem directory identity (dev, ino) so differently-cased aliases of
  // home/root on case-insensitive macOS/Windows volumes are always rejected.
  const targetId = tryStatIdentity(resolved);
  if (targetId) {
    const homeId = tryStatIdentity(home);
    const rootId = tryStatIdentity(root);
    if (
      (homeId && targetId.dev === homeId.dev && targetId.ino === homeId.ino) ||
      (rootId && targetId.dev === rootId.dev && targetId.ino === rootId.ino)
    ) {
      return { safe: false, exists: true, reason: 'Refused unsafe root or home directory target' };
    }
  }

  // Choose a trusted base prefix (tmp or home if inside either; otherwise fs root) and verify
  // no intermediate segment below that base is a symlink or junction.
  let base = root;
  const resolvedNorm = norm(resolved);
  for (const candidate of [tmp, home]) {
    const candNorm = norm(candidate);
    if (resolvedNorm.startsWith(candNorm + (IS_WIN ? '\\' : '/'))) {
      base = candidate;
      break;
    }
  }

  const rel = path.relative(base, resolved);
  const segments = (IS_WIN ? rel.split(/[\\/]+/) : rel.split(path.sep)).filter(Boolean);
  let cursor = base;
  for (let i = 0; i < segments.length; i++) {
    cursor = path.join(cursor, segments[i]);
    let st;
    try {
      st = fs.lstatSync(cursor);
    } catch (err) {
      if (err?.code === 'ENOENT') {
        return { safe: true, exists: false };
      }
      return { safe: false, exists: false, reason: err?.message || 'Unable to inspect directory' };
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return { safe: false, exists: true, reason: 'Refused symlink or non-directory wipe root' };
    }
  }

  return { safe: true, exists: true };
}

function removeRegularFileNoFollow(filePath, removed, errors) {
  try {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink()) {
      errors.push({ path: filePath, error: 'Refused to remove symlinked cache file (unlink manually if intended)' });
      return;
    }
    if (!st.isFile()) return;
    fs.unlinkSync(filePath);
    removed.push(filePath);
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      errors.push({ path: filePath, error: err?.message || String(err) });
    }
  }
}

function removeRegularDirNoFollow(dirPath, removed, errors) {
  try {
    const st = fs.lstatSync(dirPath);
    if (st.isSymbolicLink()) {
      errors.push({ path: dirPath, error: 'Refused to remove symlinked cache directory (unlink manually if intended)' });
      return;
    }
    if (!st.isDirectory()) return;
    fs.rmSync(dirPath, { recursive: true, force: true });
    removed.push(dirPath);
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      errors.push({ path: dirPath, error: err?.message || String(err) });
    }
  }
}

/**
 * Wipe hm-owned local caches (`version-cache.json`, `self-update-cache.json`, `wsl-cache.json`,
 * `registry-cache.json`, `registry-cache/`, `inventory-cache.json`) and the persistent activity log
 * (`activity.jsonl`) without touching `config.json`, custom themes, or local backups.
 * Validates both config and cache roots (refusing root, home, and symlinked dirs/ancestors)
 * before touching any file, and always targets the actual cache root (`getCacheDir()`) for
 * registry/self-update/WSL caches even when `HM_CONFIG_DIR` overrides the config root.
 *
 * @param {{ configDir?: string | null, cacheDir?: string | null, backupDir?: string | null }} [opts]
 * @returns {{ ok: boolean, removed: string[], activityCleared: boolean, errors: Array<{ path: string, error: string }>, legacyRemaining?: string[] }}
 * @feature config-writes
 * @boundary Validates config, cache, and protected backup roots before deleting hm-owned local cache files and activity.jsonl without following symlinks while preserving config.json, themes, and backups.
 */
export function clearLocalCachesAndActivityLog(opts = {}) {
  const configDir = resolveConfigRoot(opts?.configDir);
  const cacheDir = resolveCacheRoot(opts?.cacheDir);
  const backupDir = resolveBackupRoot(configDir, opts?.backupDir);

  /** @type {string[]} */
  const removed = [];
  /** @type {Array<{ path: string, error: string }>} */
  const errors = [];
  let activityCleared = false;

  const cfgCheck = verifySafeWipeRoot(configDir);
  if (!cfgCheck.safe) {
    errors.push({ path: configDir, error: cfgCheck.reason || 'Unsafe config directory' });
  }

  // Distinguish real filesystem directory identity (`sameRoot`) from coordination lock identity
  // (`sameLock`): on case-sensitive APFS, two paths differing only by case are distinct directories
  // that must BOTH have their files wiped, while `sameLock` prevents acquiring the same lock twice.
  const sameRoot = isSameDirectoryPath(configDir, cacheDir);
  const cacheLockId = getCacheWipeLockIdentity(cacheDir);
  const configLockId = getCacheWipeLockIdentity(configDir);
  const sameLock =
    sameRoot || Boolean(cacheLockId && configLockId && cacheLockId === configLockId);
  const cacheCheck = verifySafeWipeRoot(cacheDir);
  if (!cacheCheck.safe && !sameRoot) {
    errors.push({ path: cacheDir, error: cacheCheck.reason || 'Unsafe cache directory' });
  }

  // Protect active config.json (including EVERY intermediate symlink in its resolution chain and
  // hardlinked/final targets) from BOTH recursive cache-subdir deletions AND individual file
  // deletions before touching anything.
  /** @type {string[]} */
  const configChainPaths = [];
  /** @type {string[]} */
  const configChainDirs = [];
  let configFileId = null;
  try {
    const cfgFilePath = path.join(configDir, 'config.json');
    const seenChain = new Set();
    let cur = path.resolve(cfgFilePath);
    for (let hop = 0; hop < 32; hop++) {
      const key = normKey(cur);
      if (seenChain.has(key)) break;
      seenChain.add(key);
      let st;
      try {
        st = fs.lstatSync(cur);
      } catch {
        break;
      }
      configChainPaths.push(cur);
      configChainDirs.push(path.dirname(cur));
      if (!st.isSymbolicLink()) break;
      const rawTarget = fs.readlinkSync(cur);
      cur = path.resolve(path.dirname(cur), rawTarget);
    }
    const finalReal = tryRealpathNorm(cfgFilePath);
    if (finalReal) {
      configChainPaths.push(finalReal);
      configChainDirs.push(path.dirname(finalReal));
    }
    configFileId = tryFileIdentity(cfgFilePath);
  } catch {}

  const matchesProtectedConfigFile = (candidateFile) => {
    if (configChainPaths.length === 0 && !configFileId) return false;
    const candNorm = normKey(candidateFile);
    const realCand = tryRealpathNorm(candidateFile);
    for (const protectedPath of configChainPaths) {
      const protNorm = normKey(protectedPath);
      if (candNorm === protNorm || (realCand && realCand === protNorm)) return true;
      const realProt = tryRealpathNorm(protectedPath);
      if (realProt && (candNorm === realProt || (realCand && realCand === realProt))) return true;
    }
    if (configFileId) {
      const candId = tryFileIdentity(candidateFile);
      if (candId && candId.dev === configFileId.dev && candId.ino === configFileId.ino) {
        return true;
      }
    }
    return false;
  };

  const plannedFiles = [
    path.join(configDir, 'activity.jsonl'),
    path.join(configDir, 'activity.jsonl.lock'),
    path.join(configDir, 'inventory-cache.json'),
    ...(!sameRoot ? [path.join(configDir, 'version-cache.json')] : []),
    ...CACHE_FILES_TO_WIPE.map((fileName) => path.join(cacheDir, fileName)),
  ];
  for (const candidateFile of plannedFiles) {
    if (matchesProtectedConfigFile(candidateFile)) {
      errors.push({
        path: candidateFile,
        error: 'Refused cache deletion targeting active config.json',
      });
    }
  }

  for (const subDir of CACHE_DIRS_TO_WIPE) {
    const candidateDir = path.join(cacheDir, subDir);
    if (isSameOrAncestorPath(candidateDir, configDir)) {
      errors.push({
        path: candidateDir,
        error: 'Refused recursive cache removal overlapping active config directory',
      });
    } else if (configChainDirs.some((dir) => isSameOrAncestorPath(candidateDir, dir))) {
      errors.push({
        path: candidateDir,
        error: 'Refused recursive cache removal overlapping resolved config.json symlink chain',
      });
    } else if (isSameOrAncestorPath(candidateDir, backupDir)) {
      errors.push({
        path: candidateDir,
        error: 'Refused recursive cache removal overlapping protected backup directory',
      });
    }
  }

  // Abort completely without deleting anything if ANY target root or overlap check failed.
  if (errors.length > 0) {
    return {
      ok: false,
      removed,
      activityCleared,
      errors,
    };
  }

  // Invalidate in-flight cache writers before removing files on disk so pending async
  // version/self-update/registry refreshes cannot repopulate caches after a wipe.
  clearInMemoryRegistryCache(cacheDir);
  bumpLocalCacheWipeGeneration();

  const publishMarker = (rootDir) => {
    try {
      const marker = writeCacheWipeMarker(rootDir);
      if (!marker) {
        errors.push({ path: rootDir, error: 'Failed to publish cache wipe epoch marker' });
      }
    } catch (err) {
      errors.push({ path: rootDir, error: err?.message || 'Failed to publish cache wipe epoch marker' });
    }
  };

  const runWipeBody = () => {
    // Always inspect and remove files under the lock regardless of preflight `exists`
    // because another process may have created cache files before we acquired the lock.
    const actRes = clearActivityLog({ configDir });
    activityCleared = Boolean(actRes?.ok && actRes.removed);
    if (actRes?.ok && actRes.removed && actRes.path) {
      removed.push(actRes.path);
    } else if (actRes && !actRes.ok) {
      errors.push({
        path: actRes.path || path.join(configDir, 'activity.jsonl'),
        error: actRes.error || 'Failed to clear activity log',
      });
    }

    const invPath = path.join(configDir, 'inventory-cache.json');
    try {
      const st = fs.lstatSync(invPath);
      if (st.isSymbolicLink()) {
        errors.push({ path: invPath, error: 'Refused to remove symlinked cache file (unlink manually if intended)' });
      } else if (st.isFile()) {
        const invRes = invalidateInventoryCache('all', { configDir });
        if (invRes?.ok && invRes.removed === 'all') {
          removed.push(invPath);
        } else if (invRes && !invRes.ok) {
          errors.push({
            path: invPath,
            error: String(invRes.error || invRes.reason || 'Failed to remove inventory cache'),
          });
        }
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        errors.push({ path: invPath, error: err?.message || String(err) });
      }
    }

    // When HM_CONFIG_DIR / configDir differs from getCacheDir(), only version-cache.json is
    // redirected into configDir; registry/self-update/WSL caches remain in cacheDir.
    if (!sameRoot) {
      removeRegularFileNoFollow(path.join(configDir, 'version-cache.json'), removed, errors);
      publishMarker(configDir);
    }

    for (const fileName of CACHE_FILES_TO_WIPE) {
      removeRegularFileNoFollow(path.join(cacheDir, fileName), removed, errors);
    }
    for (const subDir of CACHE_DIRS_TO_WIPE) {
      removeRegularDirNoFollow(path.join(cacheDir, subDir), removed, errors);
    }
    // Always publish a cross-process wipe epoch marker so an in-flight refresh in another
    // hm process observes the wipe and skips committing.
    publishMarker(cacheDir);
    clearInMemoryRegistryCache(cacheDir);
  };

  const onLockUnavailable = (dirPath, reason) => {
    errors.push({
      path: dirPath,
      error: reason || 'Cache directory is locked by another hm process; retry wipe',
    });
  };
  if (!sameLock) {
    withCacheWipeLock(
      cacheDir,
      () =>
        withCacheWipeLock(configDir, runWipeBody, {
          onBusy: (reason) => onLockUnavailable(configDir, reason),
          onError: (reason) => onLockUnavailable(configDir, reason),
        }),
      {
        onBusy: (reason) => onLockUnavailable(cacheDir, reason),
        onError: (reason) => onLockUnavailable(cacheDir, reason),
      }
    );
  } else {
    withCacheWipeLock(cacheDir, runWipeBody, {
      onBusy: (reason) => onLockUnavailable(cacheDir, reason),
      onError: (reason) => onLockUnavailable(cacheDir, reason),
    });
  }

  // Report any retained pre-rename legacy `harness-manager` cache/activity copies when using
  // default roots so upgraded users know those files still exist and can be removed via
  // `hm config purge --yes`.
  /** @type {string[]} */
  const legacyRemaining = [];
  if (!opts?.configDir && !opts?.cacheDir) {
    const legacyCfg = path.resolve(getLegacyConfigDir());
    const legacyCache = path.resolve(getLegacyCacheDir());
    const checkLegacy = (p) => {
      try {
        fs.lstatSync(p);
        if (!legacyRemaining.includes(p)) legacyRemaining.push(p);
      } catch {}
    };
    if (!isSameDirectoryPath(legacyCfg, configDir)) {
      checkLegacy(path.join(legacyCfg, 'activity.jsonl'));
      checkLegacy(path.join(legacyCfg, 'inventory-cache.json'));
    }
    if (!isSameDirectoryPath(legacyCache, cacheDir)) {
      for (const fileName of CACHE_FILES_TO_WIPE) checkLegacy(path.join(legacyCache, fileName));
      for (const subDir of CACHE_DIRS_TO_WIPE) checkLegacy(path.join(legacyCache, subDir));
    }
  }

  return {
    ok: errors.length === 0,
    removed,
    activityCleared,
    errors,
    ...(legacyRemaining.length > 0 ? { legacyRemaining } : {}),
  };
}

/**
 * Status-line notice for a finished `clearLocalCachesAndActivityLog()` run.
 *
 * @param {{ ok: boolean, removed: string[], errors?: Array<{ error?: string }>, legacyRemaining?: string[] }} res
 * @returns {{ level: 'ok' | 'info' | 'warn', text: string }}
 */
export function formatClearLocalDataNotice(res) {
  const legacyNote =
    Array.isArray(res.legacyRemaining) && res.legacyRemaining.length > 0
      ? `; ${res.legacyRemaining.length} legacy harness-manager file(s) remain — run 'hm config purge --yes' to remove`
      : '';
  if (!res.ok) {
    const firstErr = res.errors?.[0]?.error || 'some files could not be removed';
    return { level: 'warn', text: `Cleared ${res.removed.length} local item(s) with error: ${firstErr}${legacyNote}` };
  }
  if (res.removed.length === 0) {
    return { level: legacyNote ? 'warn' : 'info', text: `Local caches and activity log are already empty${legacyNote}` };
  }
  return {
    level: 'ok',
    text: `Cleared ${res.removed.length} local cache/log item${res.removed.length === 1 ? '' : 's'} (config.json & backups kept${legacyNote})`,
  };
}
