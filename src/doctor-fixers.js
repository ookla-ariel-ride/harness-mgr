// Unified Doctor fixability tiers + Tier 1 (safe-auto) & Tier 2 (confirm-with-diff) fixers (#278, #279)
// Zero runtime dependencies; shell: false everywhere; CodeQL single-FD & atomic 0600 writes.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { IS_WIN, normalizeFsPath } from './platform.js';
import { writeFileAtomic, lstatSafe, realpathSafe, isPathInsideDir, isPidAlive } from './fs-safe.js';
import { getSandboxProbeGuard } from './sandbox-probes.js';
import { computeLineDiff, renderUnifiedDiff } from './diff.js';
import { asciiVerbatim, stripAnsi } from './text.js';
import { redactSecretsText } from './redaction.js';
import { HARNESS_CATALOG } from './catalog.js';
import {
  TIER3_STANDARDIZED_KINDS,
  TIER3_FILE_BACKED_PREVIEW_KINDS,
  redactDoctorHomePath,
  redactDoctorText,
  buildTier3RemediationSteps,
  getTier3RemediationContract,
  buildRedactedDoctorPreview,
  buildRedactedDoctorHandoffPrompt,
} from './doctor-tier3.js';
import {
  isDuplicateParagraphItem,
  planDuplicateParagraphFix,
  applyDuplicateParagraphFix,
} from './doctor-fix-dup-paragraph.js';
import {
  applyNodeUpgradeFix,
  isNodeUpgradeAutoFixable,
  NODE_DOCTOR_KINDS,
  planNodeUpgradeFix,
} from './doctor-fix-node.js';
import { planSkillDrift, applySkillDriftPlans, collectSkillBackupFiles, placeSkillLink } from './skill-drift.js';

export {
  TIER3_STANDARDIZED_KINDS,
  TIER3_FILE_BACKED_PREVIEW_KINDS,
  redactDoctorHomePath,
  redactDoctorText,
  buildTier3RemediationSteps,
  getTier3RemediationContract,
  buildRedactedDoctorPreview,
  buildRedactedDoctorHandoffPrompt,
};

const BACKUP_MOD_URL = new URL('./backup.js', import.meta.url);
const AUTO_BACKUP_MOD_URL = new URL('./auto-backup.js', import.meta.url);
const DOCTOR_MOD_URL = new URL('./doctor.js', import.meta.url);
const UPDATER_MOD_URL = new URL('./updater.js', import.meta.url);
const SESSIONS_MOD_URL = new URL('./sessions.js', import.meta.url);
const REGISTRY_MOD_URL = new URL('./registry.js', import.meta.url);
const UTILITIES_MOD_URL = new URL('./utilities.js', import.meta.url);
const CLI_DOCTOR_MOD_URL = new URL('./cli/doctor.js', import.meta.url);
const NET_MOD_URL = new URL('./net.js', import.meta.url);

/** @type {Record<string, any>} */
const lazyModCache = {};

async function loadLazyMod(key, url) {
  if (!lazyModCache[key]) {
    lazyModCache[key] = await import(url.href);
  }
  return lazyModCache[key];
}

function formatBytes(bytes) {
  const n = Number(bytes || 0);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

function isBinaryBufferLocal(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return false;
  const sampleLen = Math.min(buf.length, 8192);
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function isRemoteOrWslUncPathLocal(p) {
  if (typeof p !== 'string') return false;
  const t = p.trim();
  return t.startsWith('\\\\') || t.startsWith('//');
}

const PS_SMART_SINGLE_QUOTE_SPLIT_RE = /([\u2018\u2019\u201A\u201B])/;

function quotePosixSingle(str) {
  return `'${String(str ?? '').replace(/'/g, `'\\''`)}'`;
}

function quotePowerShellLiteral(str) {
  const s = String(str ?? '');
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

const MAX_BACKUP_FILE_BYTES = 2 * 1024 * 1024; // 2 MiB
const DEFAULT_CACHE_BLOAT_BYTES = 250 * 1024 * 1024; // 250 MB (matches doctor.js)
const DEFAULT_STATE_BLOAT_WARN_BYTES = 500 * 1024 * 1024; // 500 MB (matches doctor.js)
const MAX_CACHE_MEASURE_DEPTH = 6;
const MAX_CACHE_MEASURE_ENTRIES = 10000;
const MAX_FIX_TEXT_BYTES = 1024 * 1024; // 1 MiB
const MAX_LOCK_BYTES = 2 * 1024 * 1024;
const MAX_STATE_PRUNE_ENTRIES = 10000;
const MAX_STATE_PRUNE_DEPTH = 6;
const MAX_SKILL_TREE_FILES = 2000;
const MAX_SKILL_TREE_BYTES = 25 * 1024 * 1024;
const DEFAULT_STATE_RETENTION_DAYS = 30;
const DEFAULT_DEBUG_RETENTION_DAYS = 14;
const DEFAULT_STATE_MIN_KEEP = 5;
const GIT_UPDATE_REF_BATCH_SIZE = 200;

const WSL_UNC_RE = /^(?:\\\\|\/\/)(?:wsl\$|wsl\.localhost)(?:[\\/]|$)/i;
const LOCKFILE_NAME_RE = /\.(?:lock|pid)$/i;
const SAFE_CODEX_TURN_DIFF_REF_RE = /^refs\/codex\/turn-diffs\/[A-Za-z0-9._/-]+$/;
const DIRECT_GIT_OID_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;
const WIN_CMD_META_RE = /[&|<>^%!\r\n"]/;
const POSIX_SHARED_TMP_ROOT_RE = /^\/(?:private\/)?(?:tmp|var\/tmp|dev\/shm)(?:\/|$)/;
const SECRET_FIELD_KEY_RE =
  /(?:api[_-]?key|app[_-]?key|token|secret|password|passwd|credential|authorization|cookie|bearer|private[_-]?key)/i;
const PRUNABLE_STATE_BLOAT_IDS = new Set(['file-history', 'debug', 'tmp', 'turn-diffs']);
const BUILTIN_HARNESS_IDS = new Set(HARNESS_CATALOG.map((h) => h.id));

const GIT_ENV_OVERRIDES_UPPER = new Set([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
  'GIT_PREFIX',
]);

const SENSITIVE_CONTAINER_KEYS_RE = /^(?:env|environment|headers|httpHeaders|http_headers|secrets)$/i;
const BENIGN_MANIFEST_ONLY_REASONS = new Set(['binary', 'exceeds-size-cap', 'ephemeral-cache', 'excluded-dir', 'store-cap']);
const RETENTION_MANAGED_SEGMENT_PAIRS = Object.freeze([
  ['.claude', 'debug'],
  ['.claude', 'file-history'],
  ['.gemini', 'tmp'],
]);

const PROTECTED_AUTH_BASENAMES = new Set([
  '.credentials.json',
  'oauth_creds.json',
  'auth.json',
  'credentials.json',
]);

/**
 * Canonical 3-tier Doctor fixability classification.
 * @typedef {'safe-auto' | 'confirm-with-diff' | 'manual-guided'} FixTier
 */

export const FIX_TIERS = Object.freeze({
  SAFE_AUTO: /** @type {'safe-auto'} */ ('safe-auto'),
  CONFIRM_WITH_DIFF: /** @type {'confirm-with-diff'} */ ('confirm-with-diff'),
  MANUAL_GUIDED: /** @type {'manual-guided'} */ ('manual-guided'),
});

/**
 * Canonical fixability tier map covering EVERY Doctor diagnostic kind in `KIND_RANK`
 * plus TUI kind aliases (`not-in-path`, `arch-mismatch`).
 * @type {Readonly<Record<string, FixTier>>}
 */
export const FIX_TIER_BY_KIND = Object.freeze({
  // Tier 1: deterministic safe auto-fixes
  'auth-perms': 'safe-auto',
  'hook-crlf': 'safe-auto',
  'path-hygiene': 'safe-auto',
  'stale-lock': 'safe-auto',
  artifact: 'safe-auto',
  path: 'safe-auto',
  'not-in-path': 'safe-auto',
  'lsp-off-path': 'safe-auto',
  'cache-bloat': 'safe-auto',
  repair: 'safe-auto',

  // Tier 2: config / skill / state / install mutations requiring preview + confirmation
  'mcp-windows': 'confirm-with-diff',
  'skill-duplicate': 'confirm-with-diff',
  'skill-override': 'confirm-with-diff',
  'state-bloat': 'confirm-with-diff',
  'lsp-broken': 'confirm-with-diff',
  'lsp-unwired': 'confirm-with-diff',
  toolchain: 'confirm-with-diff',
  duplicate: 'confirm-with-diff',
  'hm-shadowed': 'confirm-with-diff',
  'npm-allow-scripts': 'confirm-with-diff',
  // Tier 2 when the owning manager can upgrade non-interactively, else manual-guided (getItemFixTier).
  'node-eol': 'confirm-with-diff',
  'node-outdated': 'confirm-with-diff',

  // Tier 3: manual-guided diagnostics (never blindly mutated)
  'config-syntax': 'manual-guided',
  'config-secret': 'manual-guided',
  'mcp-broken': 'manual-guided',
  'mcp-live-error': 'manual-guided',
  'mcp-live-timeout': 'manual-guided',
  'mcp-context-cost': 'manual-guided',
  'mcp-live-skipped': 'manual-guided',
  'hook-broken': 'manual-guided',
  'hook-hygiene': 'manual-guided',
  'hook-duplicate': 'manual-guided',
  'instruction-hygiene': 'manual-guided',
  'instruction-shadowing': 'manual-guided',
  'instruction-size': 'manual-guided',
  'project-manifest-invalid': 'manual-guided',
  'project-harness-missing': 'manual-guided',
  'project-harness-version': 'manual-guided',
  'project-mcp-missing': 'manual-guided',
  'project-instruction-missing': 'manual-guided',
  'host-check-skipped': 'manual-guided',
  'gitignore-leak': 'manual-guided',
  'workspace-approval': 'manual-guided',
  'live-auth-expired': 'manual-guided',
  'live-auth-conflict': 'manual-guided',
  'live-auth-status': 'manual-guided',
  arch: 'manual-guided',
  'arch-mismatch': 'manual-guided',
  'hm-cloud-git': 'manual-guided',
  'auth-conflict': 'manual-guided',
  'auth-override': 'manual-guided',
  auth: 'manual-guided',
  shim: 'manual-guided',
  'path-pending-restart': 'manual-guided',
});

export const KNOWN_DOCTOR_KINDS = Object.freeze(new Set(Object.keys(FIX_TIER_BY_KIND)));

export const FIXABLE_DOCTOR_KINDS = Object.freeze(
  Object.entries(FIX_TIER_BY_KIND)
    .filter(([, tier]) => tier === 'safe-auto' || tier === 'confirm-with-diff')
    .map(([kind]) => kind)
);

/**
 * Resolve the canonical fixability tier for a Doctor diagnostic kind.
 * @param {string | null | undefined} kind
 * @returns {FixTier}
 */
export function getFixTierForKind(kind) {
  if (typeof kind === 'string' && Object.prototype.hasOwnProperty.call(FIX_TIER_BY_KIND, kind)) {
    return FIX_TIER_BY_KIND[kind];
  }
  return 'manual-guided';
}

/**
 * Returns true if a diagnostic item is a Codex TOML unescaped-Windows-backslash config finding.
 * @param {any} item
 * @returns {boolean}
 */
export function isFixableWinTomlBackslashItem(item) {
  if (!item || typeof item !== 'object') return false;
  if (item.winTomlBackslash === true) return true;
  if (item.kind !== 'config-syntax') return false;
  const cfg = item.configResult;
  if (!cfg || cfg.format !== 'toml') return false;
  const msg = String(cfg.errorMessage || cfg.warnings?.[0]?.message || item.detail || '');
  return /unescaped windows backslash/i.test(msg);
}

/**
 * Item-aware fixability tier resolver used uniformly by diagnostics, summaries, planning, CLI, and TUI.
 * @param {any} item
 * @returns {FixTier}
 */
export function getItemFixTier(item) {
  if (!item || typeof item !== 'object') return FIX_TIERS.MANUAL_GUIDED;
  if (isFixableWinTomlBackslashItem(item)) return FIX_TIERS.CONFIRM_WITH_DIFF;
  if (isDuplicateParagraphItem(item)) return FIX_TIERS.CONFIRM_WITH_DIFF;
  if (NODE_DOCTOR_KINDS.has(item.kind)) {
    return isNodeUpgradeAutoFixable(item) ? FIX_TIERS.CONFIRM_WITH_DIFF : FIX_TIERS.MANUAL_GUIDED;
  }
  if (item.kind === 'path-hygiene' && item.hygieneKind === 'skipped-wsl') {
    return FIX_TIERS.MANUAL_GUIDED;
  }
  if (item.kind === 'cache-bloat') {
    if (item.pruneTarget && item.pruneTarget.canPrune === false) {
      return FIX_TIERS.MANUAL_GUIDED;
    }
    const thresholdBytes =
      Number(item.thresholdBytes || item.pruneTarget?.thresholdBytes || 0) || DEFAULT_CACHE_BLOAT_BYTES;
    const rawCacheBytes =
      item.pruneTarget?.cacheBytes !== undefined
        ? item.pruneTarget.cacheBytes
        : item.harness?.cacheBytes !== undefined
          ? item.harness.cacheBytes
          : item.cacheBytes !== undefined
            ? item.cacheBytes
            : item.sizeBytes;
    const measuredCacheBytes = rawCacheBytes === null || rawCacheBytes === undefined ? 0 : Number(rawCacheBytes);
    const isUnmeasuredOrBelowCacheThreshold = Boolean(
      item.footprintUnscanned ||
      item.pruneTarget?.footprintUnscanned ||
      !(Number.isFinite(measuredCacheBytes) && measuredCacheBytes > thresholdBytes)
    );
    if (isUnmeasuredOrBelowCacheThreshold) {
      return FIX_TIERS.MANUAL_GUIDED;
    }
    const cacheDirs = item.cacheDirs || item.pruneTarget?.cacheDirs || item.harness?.cacheDirs || [];
    if (cacheDirs.length > 0) {
      const analysis = analyzeCacheBloatItem(item);
      if (!analysis.canClearWarning) {
        return FIX_TIERS.MANUAL_GUIDED;
      }
    }
  }
  if (item.kind === 'state-bloat') {
    const sb = item.stateBloat || {};
    if (!PRUNABLE_STATE_BLOAT_IDS.has(String(sb.id || ''))) {
      return FIX_TIERS.MANUAL_GUIDED;
    }
    if (sb.id === 'turn-diffs' && sb.looseRefCount === 0) {
      return FIX_TIERS.MANUAL_GUIDED;
    }
  }
  return getFixTierForKind(item.kind);
}

/**
 * ASCII-safe concise tier badge for TUI & CLI rendering.
 * @param {string | null | undefined} tier
 * @returns {'[auto]' | '[diff]' | '[manual]'}
 */
export function getFixTierBadge(tier) {
  if (tier === 'safe-auto') return '[auto]';
  if (tier === 'confirm-with-diff') return '[diff]';
  return '[manual]';
}

/**
 * Human-readable label for a fixability tier.
 * @param {string | null | undefined} tier
 * @returns {string}
 */
export function getFixTierLabel(tier) {
  if (tier === 'safe-auto') return 'Safe auto-fix';
  if (tier === 'confirm-with-diff') return 'Confirm with diff';
  return 'Manual guided';
}

/**
 * Returns true if `kind` is a known Doctor diagnostic kind.
 * @param {string | null | undefined} kind
 * @returns {boolean}
 */
export function isValidDoctorKind(kind) {
  return typeof kind === 'string' && KNOWN_DOCTOR_KINDS.has(kind);
}

/**
 * Count Doctor items by fixability tier.
 * @param {Array<any>} items
 * @returns {{ 'safe-auto': number, 'confirm-with-diff': number, 'manual-guided': number }}
 */
export function summarizeFixTiers(items) {
  const byTier = {
    'safe-auto': 0,
    'confirm-with-diff': 0,
    'manual-guided': 0,
  };
  for (const it of items || []) {
    if (!it || typeof it !== 'object') continue;
    const tier =
      it.fixTier === 'safe-auto' || it.fixTier === 'confirm-with-diff' || it.fixTier === 'manual-guided'
        ? it.fixTier
        : getItemFixTier(it);
    byTier[tier]++;
  }
  return byTier;
}

/**
 * Returns true if a specific Doctor item has an automated Tier 1 or Tier 2 fixer available.
 * @param {any} item
 * @returns {boolean}
 */
export function isItemAutoFixable(item) {
  if (!item || typeof item !== 'object') return false;
  if (isFixableWinTomlBackslashItem(item)) return true;
  if (getItemFixTier(item) === FIX_TIERS.MANUAL_GUIDED) return false;
  switch (item.kind) {
    case 'auth-perms':
      return Boolean(item.path);
    case 'hook-crlf':
      return Boolean(item.path);
    case 'path-hygiene':
      return item.hygieneKind === 'dead' || item.hygieneKind === 'duplicates';
    case 'stale-lock':
      return Boolean(item.removeLockTarget?.path || item.path);
    case 'artifact':
      return Boolean(item.artifact || item.path);
    case 'path':
    case 'not-in-path':
      return Boolean(item.addPathDir || item.harness?.addToPathAction?.dir || item.harness?.activeDir);
    case 'lsp-off-path':
      return Boolean(item.addPathDir);
    case 'cache-bloat':
      return Boolean(item.pruneTarget?.canPrune && (item.cacheDirs?.length || item.pruneTarget?.cacheDirs?.length));
    case 'repair':
      return Boolean(item.harness?.repairAction?.cmd);
    case 'mcp-windows':
      return Boolean(item.path);
    case 'instruction-hygiene':
      return isDuplicateParagraphItem(item);
    case 'skill-duplicate':
      return Boolean(item.skill?.paths?.length >= 2);
    case 'skill-override':
      return Boolean(item.skill?.paths?.length >= 2 || item.skill?.copyHashes?.length >= 2);
    case 'state-bloat':
      return PRUNABLE_STATE_BLOAT_IDS.has(String(item.stateBloat?.id || ''));
    case 'lsp-broken':
    case 'toolchain':
      return true;
    case 'lsp-unwired':
      return Boolean(item.lsp?.id && Array.isArray(item.missingHarnesses) && item.missingHarnesses.length > 0);
    case 'node-eol':
    case 'node-outdated':
      return isNodeUpgradeAutoFixable(item);
    case 'duplicate':
      return Boolean(item.duplicate?.removeAction);
    case 'hm-shadowed': {
      const installs = extractRawHmShadowedInstalls(item);
      if (installs.length < 2) return false;
      return installs.some((inst) => {
        const t = String(inst?.installType || '');
        return t === 'release' || t === 'npm' || t === 'homebrew';
      });
    }
    case 'npm-allow-scripts':
      return Boolean(
        item.npmAllowScripts?.prefixDir &&
          item.npmAllowScripts?.pkgName &&
          item.npmAllowScripts?.canAutoFix !== false
      );
    default:
      return false;
  }
}

function isWslUncPathLocal(p) {
  return typeof p === 'string' && WSL_UNC_RE.test(p.trim());
}

/**
 * Single-FD bounded read (CodeQL-safe: never lstat + readFileSync).
 * Refuses symlinks via O_NOFOLLOW on POSIX AND lstat+opened-FD identity check when O_NOFOLLOW is unavailable (Windows).
 *
 * @param {string} targetPath
 * @param {number} [maxBytes]
 * @param {any} [fsOps]
 */
function readFileSingleFd(targetPath, maxBytes = MAX_FIX_TEXT_BYTES, fsOps = fs) {
  if (typeof targetPath !== 'string' || !targetPath.trim() || targetPath.includes('\0')) {
    return { ok: false, error: 'Invalid file path' };
  }
  if (isRemoteOrWslUncPathLocal(targetPath) || isWslUncPathLocal(targetPath)) {
    return { ok: false, error: 'Refusing to modify remote/UNC/WSL path' };
  }
  const resolved = path.resolve(targetPath.trim());
  const noFollow = typeof fsOps.constants?.O_NOFOLLOW === 'number' ? fsOps.constants.O_NOFOLLOW : 0;
  const nonBlock = typeof fsOps.constants?.O_NONBLOCK === 'number' ? fsOps.constants.O_NONBLOCK : 0;
  const flags = (fsOps.constants?.O_RDONLY ?? 0) | noFollow | nonBlock;

  // On platforms without O_NOFOLLOW (Windows), pre-check leaf symlink via lstatSync and verify identity against fstatSync
  let preLstat = null;
  if (noFollow === 0 && typeof fsOps.lstatSync === 'function') {
    try {
      preLstat = fsOps.lstatSync(resolved);
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
    if (preLstat.isSymbolicLink()) {
      return { ok: false, error: 'Refusing to modify symlink target' };
    }
    if (!preLstat.isFile()) {
      return { ok: false, error: 'Target is not a regular file' };
    }
  }

  let fd;
  try {
    fd = fsOps.openSync(resolved, flags);
    const st = fsOps.fstatSync(fd);
    if (typeof st.isSymbolicLink === 'function' && st.isSymbolicLink()) {
      return { ok: false, error: 'Refusing to modify symlink target' };
    }
    if (!st.isFile()) {
      return { ok: false, error: 'Target is not a regular file' };
    }
    if (preLstat) {
      const sameIdentity =
        (preLstat.ino === 0 || (st.ino === preLstat.ino && st.dev === preLstat.dev)) &&
        st.size === preLstat.size;
      if (!sameIdentity) {
        return { ok: false, error: 'Target changed concurrently while opening file' };
      }
    }
    if (st.size > maxBytes) {
      return { ok: false, error: `File exceeds ${formatBytes(maxBytes)} safety limit` };
    }
    const chunks = [];
    let total = 0;
    const chunkBuf = Buffer.allocUnsafe(16384);
    while (true) {
      const n = fsOps.readSync(fd, chunkBuf, 0, chunkBuf.length, null);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) {
        return { ok: false, error: `File exceeds ${formatBytes(maxBytes)} safety limit` };
      }
      chunks.push(Buffer.from(chunkBuf.subarray(0, n)));
    }
    const buf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
    return {
      ok: true,
      path: resolved,
      buf,
      mode: st.mode,
      stat: st,
      sha256: crypto.createHash('sha256').update(buf).digest('hex'),
    };
  } catch (err) {
    if (err?.code === 'ELOOP') {
      return { ok: false, error: 'Refusing to modify symlink target' };
    }
    return { ok: false, error: err?.message || String(err) };
  } finally {
    if (fd !== undefined) {
      try {
        fsOps.closeSync(fd);
      } catch {}
    }
  }
}

/**
 * Verify that neither `targetPath` nor any ancestor between `anchorDir` and `targetPath` is a symlink/junction,
 * and that the canonical realpath stays inside `anchorDir`.
 *
 * @param {string} anchorDir
 * @param {string} targetPath
 * @param {string} [label]
 * @param {string} [platform]
 * @feature config-writes
 * @boundary Verifies that a mutation target and all ancestors inside a trusted root contain no symlinks or junctions and stay within the root realpath.
 */
export function verifyNoSymlinkedAncestors(anchorDir, targetPath, label = 'target', platform = process.platform) {
  if (!anchorDir || !targetPath) {
    return { ok: false, error: `Invalid ${label} path` };
  }
  const absAnchor = path.resolve(anchorDir);
  const absTarget = path.resolve(targetPath);
  if (!isPathInsideDir(absTarget, absAnchor, platform)) {
    return { ok: false, error: `Refusing ${label} outside trusted root (${absAnchor})` };
  }
  const rel = path.relative(absAnchor, absTarget);
  const segs = rel ? rel.split(path.sep).filter(Boolean) : [];
  let cur = absAnchor;
  for (const seg of segs) {
    cur = path.join(cur, seg);
    const lst = lstatSafe(cur);
    if (!lst) {
      return { ok: false, error: `${label} path not found on disk (${cur})` };
    }
    if (lst.isSymbolicLink()) {
      return { ok: false, error: `Refusing symlinked ${label} or ancestor (${cur})` };
    }
  }
  const realAnchor = realpathSafe(absAnchor);
  const realTarget = realpathSafe(absTarget);
  if (!realAnchor || !realTarget || !isPathInsideDir(realTarget, realAnchor, platform)) {
    return { ok: false, error: `${label} realpath escapes trusted root` };
  }
  return { ok: true, realDir: realTarget, resolvedPath: absTarget };
}

/**
 * Structurally mask `env`, `headers`, and secret-like key values inside JSON/JSONC or TOML text
 * BEFORE computing unified diffs so unknown secret keys (e.g. `env.DD_APP_KEY`) never leak into previews.
 *
 * @param {string} rawText
 * @param {{ isToml?: boolean }} [opts]
 * @returns {string}
 * @feature secret-redaction
 * @boundary Structurally masks env, headers, and secret-like keys in JSON/JSONC/TOML configs before rendering unified diff previews.
 */
function redactStructuredConfigForDiff(rawText, opts = {}) {
  const src = String(rawText ?? '');
  if (!src) return '';

  if (opts.isToml) {
    const lines = src.split(/\r?\n/);
    let inSensitiveSection = false;
    let inSensitiveInlineTable = false;
    let inlineBraceDepth = 0;
    const out = lines.map((line) => {
      const trimmed = line.trim();
      if (inSensitiveInlineTable) {
        for (const ch of line) {
          if (ch === '{') inlineBraceDepth++;
          else if (ch === '}') inlineBraceDepth--;
        }
        if (inlineBraceDepth <= 0) {
          inSensitiveInlineTable = false;
          inlineBraceDepth = 0;
          return '  # [REDACTED] }';
        }
        return '  # [REDACTED]';
      }
      const secMatch = trimmed.match(/^\[([^\]]+)\]/);
      if (secMatch) {
        const sec = secMatch[1].toLowerCase();
        inSensitiveSection = /(?:^|\.)(?:env|environment|headers|http_headers|httpheaders|auth|secrets?)(?:\.|$)/.test(sec);
        return line;
      }
      if (!trimmed || trimmed.startsWith('#')) return line;
      const kvMatch = line.match(
        /^(\s*((?:"(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+)(?:\s*\.\s*(?:"(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+))*)\s*=\s*)(.+)$/
      );
      if (!kvMatch) return line;
      const [, prefix, rawKeyPath, rhs] = kvMatch;
      const keySegments = (rawKeyPath.match(/"(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+/g) || []).map((seg) => {
        if ((seg.startsWith('"') && seg.endsWith('"')) || (seg.startsWith("'") && seg.endsWith("'"))) {
          return seg.slice(1, -1);
        }
        return seg;
      });
      const isSensitiveKey =
        inSensitiveSection ||
        keySegments.some((seg) => SENSITIVE_CONTAINER_KEYS_RE.test(seg) || SECRET_FIELD_KEY_RE.test(seg));
      if (isSensitiveKey) {
        const trimmedRhs = rhs.trim();
        if (trimmedRhs.startsWith('{')) {
          let depth = 0;
          for (const ch of trimmedRhs) {
            if (ch === '{') depth++;
            else if (ch === '}') depth--;
          }
          if (depth > 0) {
            inSensitiveInlineTable = true;
            inlineBraceDepth = depth;
            return `${prefix}{ # [REDACTED]`;
          }
          return `${prefix}{ "[REDACTED]" = "[REDACTED]" }`;
        }
        return `${prefix}"[REDACTED]"`;
      }
      return line;
    });
    return redactSecretsText(out.join('\n'));
  }

  // Primary JSON/JSONC structural redaction using parsed AST spans (handles comments between key & colon, e.g. "env" /* note */ : { ... }, and `environment` alias!)
  try {
    const ast = parseJsoncWithSpans(src);
    /** @type {Array<{ start: number, end: number, text: string }>} */
    const maskEdits = [];
    const walk = (node, maskAll) => {
      if (!node) return;
      if (node.type === 'object') {
        for (const p of node.props) {
          const isSensContainer = SENSITIVE_CONTAINER_KEYS_RE.test(p.key);
          const isSensKey = SECRET_FIELD_KEY_RE.test(p.key);
          if (maskAll || isSensContainer || isSensKey) {
            if (p.valNode.type === 'object') {
              walk(p.valNode, true);
            } else if (p.valNode.type === 'array') {
              walk(p.valNode, true);
            } else if (p.valNode.type === 'string') {
              maskEdits.push({ start: p.valNode.start, end: p.valNode.end, text: '"[REDACTED]"' });
            }
          } else {
            walk(p.valNode, false);
          }
        }
      } else if (node.type === 'array') {
        for (const item of node.items) {
          if (maskAll && item.type === 'string') {
            maskEdits.push({ start: item.start, end: item.end, text: '"[REDACTED]"' });
          } else {
            walk(item, maskAll);
          }
        }
      }
    };
    walk(ast, false);
    if (maskEdits.length > 0) {
      maskEdits.sort((a, b) => b.start - a.start);
      let masked = src;
      for (const ed of maskEdits) {
        masked = masked.slice(0, ed.start) + ed.text + masked.slice(ed.end);
      }
      return redactSecretsText(masked);
    }
    return redactSecretsText(src);
  } catch {
    // Fallback to secret text redaction if JSONC cannot be parsed
    return redactSecretsText(src);
  }
}

/**
 * Build a redacted unified diff preview between `beforeText` and `afterText`.
 * Structurally masks sensitive config values AND redacts secrets BEFORE computing line diffs.
 *
 * @param {string} beforeText
 * @param {string} afterText
 * @param {{ filePath?: string, maxLines?: number, isToml?: boolean }} [opts]
 */
export function buildRedactedUnifiedDiff(beforeText, afterText, opts = {}) {
  const isToml = Boolean(opts.isToml || (opts.filePath && /\.toml$/i.test(opts.filePath)));
  const safeBefore = redactStructuredConfigForDiff(String(beforeText ?? ''), { isToml });
  const safeAfter = redactStructuredConfigForDiff(String(afterText ?? ''), { isToml });
  const diff = computeLineDiff(safeBefore, safeAfter);
  const maxLines = Number.isFinite(opts.maxLines) && opts.maxLines > 0 ? opts.maxLines : 80;
  const rendered = renderUnifiedDiff(diff, {
    changesOnly: true,
    contextLines: 2,
    leftLabel: opts.filePath ? `a/${path.basename(opts.filePath)}` : 'before',
    rightLabel: opts.filePath ? `b/${path.basename(opts.filePath)}` : 'after',
  });
  // `stripAnsi()` removes the verbatim markers that `renderUnifiedDiff()` set, so mark the plain
  // lines again: `--ascii` previews must show `a—b`, never `a--b` (#331).
  const plainLines = (Array.isArray(rendered) ? rendered : []).map((l) => asciiVerbatim(stripAnsi(String(l))));
  const truncated = plainLines.length > maxLines || Boolean(diff?.truncated);
  const diffLines = plainLines.slice(0, maxLines);
  if (plainLines.length > maxLines) {
    diffLines.push(`... (${plainLines.length - maxLines} more diff line(s) truncated)`);
  }
  return {
    diffLines,
    diffText: diffLines.join('\n'),
    truncated,
    stats: diff?.stats || { added: 0, removed: 0, unchanged: 0 },
  };
}

function isWorkspaceScopedItem(item) {
  if (!item || typeof item !== 'object') return false;
  const scopes = [item.scope, item.hook?.scope, item.configResult?.scope];
  return scopes.some((s) => typeof s === 'string' && /^(?:workspace|project)$/i.test(s.trim()));
}

function mergeExtraAllowedRoots(existing, ...anchors) {
  const out = [];
  const seen = new Set();
  for (const r of [...(Array.isArray(existing) ? existing : []), ...anchors]) {
    if (typeof r !== 'string' || !r.trim()) continue;
    const abs = path.resolve(r.trim());
    const key = normalizeFsPath(abs);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(abs);
    }
  }
  return out;
}

/**
 * Execute pre-mutation backup and strictly verify completeness before destructive changes.
 * Aborts if backup fails, lacks a snapshot ID, skips any unexpected target asset, or omits requested files.
 *
 * @param {string} actionName
 * @param {string[]} targetPaths
 * @param {any} [opts]
 */
async function invokeBackupStrict(actionName, targetPaths, opts = {}) {
  const usingCustomMock = typeof opts.createBackup === 'function';
  let fn = opts.createBackup;
  if (!usingCustomMock) {
    const backupMod = await loadLazyMod('backup', BACKUP_MOD_URL);
    // Async: waiting on the store lock must not block the TUI's own background backup.
    fn = backupMod.createPreMutationBackupAsync;
  }
  const stopAtStoreCap = opts.stopAtStoreCap === true;
  const extraAllowedRoots = mergeExtraAllowedRoots(opts.extraAllowedRoots);
  const backupCallOpts = {
    note: opts.note || `Before ${actionName}`,
    ...(opts.configDir ? { configDir: opts.configDir } : {}),
    ...(opts.backupDir ? { backupDir: opts.backupDir } : {}),
    ...(opts.homeDir ? { homeDir: opts.homeDir } : {}),
    ...(extraAllowedRoots.length > 0 ? { extraAllowedRoots } : {}),
    ...(Number.isFinite(Number(opts.maxStoreBytes)) && Number(opts.maxStoreBytes) > 0
      ? { maxStoreBytes: Math.floor(Number(opts.maxStoreBytes)) }
      : {}),
    ...(Number.isFinite(Number(opts.maxSnapshotCompressedBytes)) && Number(opts.maxSnapshotCompressedBytes) > 0
      ? { maxSnapshotCompressedBytes: Math.floor(Number(opts.maxSnapshotCompressedBytes)) }
      : {}),
    ...(stopAtStoreCap ? { stopAtStoreCap: true } : {}),
  };
  try {
    const res = await Promise.resolve(fn(actionName, targetPaths, backupCallOpts));
    if (!res?.ok) {
      return {
        ok: false,
        backupId: null,
        snapshot: null,
        storeCapExhausted: false,
        storeCapSkipped: [],
        error: res?.error || 'Pre-mutation backup failed to create a snapshot',
      };
    }

    if (stopAtStoreCap && !res.snapshot && res.storeCapExhausted) {
      const skippedAll = Array.isArray(res.skipped) ? res.skipped : [];
      const unexpectedSkipped = skippedAll.filter((s) => s?.reason !== 'store-cap');
      if (unexpectedSkipped.length > 0) {
        return {
          ok: false,
          backupId: null,
          snapshot: null,
          storeCapExhausted: true,
          storeCapSkipped: [],
          error: `Pre-mutation backup skipped ${unexpectedSkipped.length} asset(s) (incomplete backup)`,
        };
      }
      return {
        ok: true,
        backupId: null,
        snapshot: null,
        storeCapExhausted: true,
        storeCapSkipped: skippedAll,
        error: null,
      };
    }

    const backupId = res.snapshot?.id ? String(res.snapshot.id) : null;
    if (!backupId) {
      return {
        ok: false,
        backupId: null,
        snapshot: null,
        storeCapExhausted: false,
        storeCapSkipped: [],
        error: res?.error || 'Pre-mutation backup failed to create a snapshot',
      };
    }
    const skipped = Array.isArray(res.snapshot?.skipped) ? res.snapshot.skipped : [];
    const storeCapSkipped = stopAtStoreCap ? skipped.filter((s) => s?.reason === 'store-cap') : [];
    const unexpectedSkipped = stopAtStoreCap ? skipped.filter((s) => s?.reason !== 'store-cap') : skipped;
    if (unexpectedSkipped.length > 0) {
      return {
        ok: false,
        backupId,
        snapshot: res.snapshot || null,
        storeCapExhausted: Boolean(res.storeCapExhausted),
        storeCapSkipped,
        error: `Pre-mutation backup skipped ${unexpectedSkipped.length} asset(s) (incomplete backup)`,
      };
    }
    // For real backup store runs, verify every requested file/dir target is actually represented in entries (or store-cap skipped when stopAtStoreCap)
    if (!usingCustomMock && Array.isArray(res.snapshot?.entries)) {
      const capturedPaths = new Set(
        res.snapshot.entries
          .filter((e) => typeof e?.path === 'string')
          .map((e) => normalizeFsPath(path.resolve(e.path)))
      );
      const storeCapKeys = new Set(
        storeCapSkipped
          .filter((s) => typeof s?.path === 'string')
          .map((s) => normalizeFsPath(path.resolve(s.path)))
      );
      for (const tp of targetPaths) {
        const abs = path.resolve(tp);
        const norm = normalizeFsPath(abs);
        if (storeCapKeys.has(norm)) continue;
        const lst = lstatSafe(abs);
        if (lst?.isDirectory()) {
          const hasAnyUnder = [...capturedPaths].some((cp) => cp === norm || cp.startsWith(norm + path.sep));
          if (!hasAnyUnder) {
            return { ok: false, backupId, error: `Backup snapshot did not capture directory ${abs}` };
          }
        } else if (!capturedPaths.has(norm)) {
          return { ok: false, backupId, error: `Backup snapshot did not capture file ${abs}` };
        }
      }
    }
    return {
      ok: true,
      backupId,
      snapshot: res.snapshot || null,
      storeCapExhausted: Boolean(res.storeCapExhausted || storeCapSkipped.length > 0),
      storeCapSkipped,
      error: null,
    };
  } catch (err) {
    return {
      ok: false,
      backupId: null,
      snapshot: null,
      storeCapExhausted: false,
      storeCapSkipped: [],
      error: err?.message || String(err),
    };
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// Tier 1 Fixer 1: auth-perms (POSIX symlink-safe single-FD fchmod 0600)
// ═════════════════════════════════════════════════════════════════════════════

function planAuthPermsFix(item, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const fsOps = opts.fsOps || fs;
  const targetPath = typeof item?.path === 'string' ? item.path.trim() : '';
  const base = {
    kind: 'auth-perms',
    key: item?.key || `auth-perms:${targetPath}`,
    title: item?.title || 'Restrict credential permissions',
    fixTier: FIX_TIERS.SAFE_AUTO,
    targetPath,
    item,
  };

  if (!targetPath || targetPath.includes('\0')) {
    return { ...base, ok: false, status: 'failed', error: 'Missing credential file path' };
  }
  if (isRemoteOrWslUncPathLocal(targetPath) || isWslUncPathLocal(targetPath)) {
    return { ...base, ok: false, status: 'failed', error: 'Refusing remote/UNC/WSL path' };
  }
  if (platform === 'win32') {
    return {
      ...base,
      ok: true,
      status: 'skipped',
      reason: 'POSIX chmod 0600 is not applicable on Windows',
    };
  }

  const resolved = path.resolve(targetPath);
  const noFollow = typeof fsOps.constants?.O_NOFOLLOW === 'number' ? fsOps.constants.O_NOFOLLOW : 0;
  const nonBlock = typeof fsOps.constants?.O_NONBLOCK === 'number' ? fsOps.constants.O_NONBLOCK : 0;
  const flags = (fsOps.constants?.O_RDONLY ?? 0) | noFollow | nonBlock;
  let fd;
  try {
    fd = fsOps.openSync(resolved, flags);
    const st = fsOps.fstatSync(fd);
    if (typeof st.isSymbolicLink === 'function' && st.isSymbolicLink()) {
      return { ...base, ok: false, status: 'failed', error: 'Refusing to chmod symlinked credential file' };
    }
    if (!st.isFile()) {
      return { ...base, ok: false, status: 'failed', error: 'Refusing to chmod non-regular file or directory' };
    }
    const modeBits = Number(st.mode) & 0o777;
    const fromMode = modeBits.toString(8).padStart(3, '0');
    if ((modeBits & 0o077) === 0) {
      return {
        ...base,
        ok: true,
        status: 'noop',
        fromMode,
        toMode: '600',
        reason: `Permissions already owner-only (${fromMode})`,
      };
    }
    return {
      ...base,
      ok: true,
      status: 'planned',
      targetPath: resolved,
      fromMode,
      toMode: '600',
      summary: `chmod 0600 ${resolved} (currently ${fromMode})`,
      previewLines: [`File: ${resolved}`, `Mode: ${fromMode} -> 600 (owner read/write only)`],
    };
  } catch (err) {
    if (err?.code === 'ELOOP') {
      return { ...base, ok: false, status: 'failed', error: 'Refusing to chmod symlinked credential file (ELOOP)' };
    }
    return { ...base, ok: false, status: 'failed', error: err?.message || String(err) };
  } finally {
    if (fd !== undefined) {
      try {
        fsOps.closeSync(fd);
      } catch {}
    }
  }
}

function applyAuthPermsFix(plan, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const fsOps = opts.fsOps || fs;
  if (platform === 'win32') {
    return {
      ...plan,
      ok: true,
      status: 'skipped',
      message: 'POSIX chmod 0600 is not applicable on Windows',
    };
  }
  const resolved = path.resolve(plan.targetPath);
  const noFollow = typeof fsOps.constants?.O_NOFOLLOW === 'number' ? fsOps.constants.O_NOFOLLOW : 0;
  const nonBlock = typeof fsOps.constants?.O_NONBLOCK === 'number' ? fsOps.constants.O_NONBLOCK : 0;
  const flags = (fsOps.constants?.O_RDONLY ?? 0) | noFollow | nonBlock;
  let fd;
  try {
    fd = fsOps.openSync(resolved, flags);
    const st = fsOps.fstatSync(fd);
    if (typeof st.isSymbolicLink === 'function' && st.isSymbolicLink()) {
      return { ...plan, ok: false, status: 'failed', error: 'Refusing to chmod symlinked credential file' };
    }
    if (!st.isFile()) {
      return { ...plan, ok: false, status: 'failed', error: 'Refusing to chmod non-regular file or directory' };
    }
    const modeBits = Number(st.mode) & 0o777;
    if ((modeBits & 0o077) === 0) {
      return { ...plan, ok: true, status: 'noop', message: 'Permissions already owner-only' };
    }
    if (typeof fsOps.fchmodSync !== 'function') {
      return { ...plan, ok: false, status: 'failed', error: 'fchmodSync unavailable on this runtime' };
    }
    fsOps.fchmodSync(fd, 0o600);
    return {
      ...plan,
      ok: true,
      status: 'applied',
      message: `Restricted ${path.basename(resolved)} permissions from ${modeBits.toString(8).padStart(3, '0')} to 600`,
    };
  } catch (err) {
    if (err?.code === 'ELOOP') {
      return { ...plan, ok: false, status: 'failed', error: 'Refusing to chmod symlinked credential file (ELOOP)' };
    }
    return { ...plan, ok: false, status: 'failed', error: err?.message || String(err) };
  } finally {
    if (fd !== undefined) {
      try {
        fsOps.closeSync(fd);
      } catch {}
    }
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// Tier 1 Fixer 2: hook-crlf (lossless byte-level CRLF -> LF, preserving mode)
// ═════════════════════════════════════════════════════════════════════════════

/**
 * Replace `\r\n` (`0x0d 0x0a`) byte pairs with `\n` (`0x0a`) directly on a Buffer
 * without UTF-8 transcoding (preserves arbitrary non-UTF-8 bytes losslessly).
 *
 * @param {Buffer} buf
 * @returns {{ outBuf: Buffer, crlfCount: number }}
 */
export function stripCrlfBuffer(buf) {
  let crlfCount = 0;
  for (let i = 0; i < buf.length - 1; i++) {
    if (buf[i] === 0x0d && buf[i + 1] === 0x0a) crlfCount++;
  }
  if (crlfCount === 0) return { outBuf: buf, crlfCount: 0 };
  const outBuf = Buffer.allocUnsafe(buf.length - crlfCount);
  let dst = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x0d && i + 1 < buf.length && buf[i + 1] === 0x0a) {
      continue;
    }
    outBuf[dst++] = buf[i];
  }
  return { outBuf, crlfCount };
}

function planHookCrlfFix(item, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const targetPath = typeof item?.path === 'string' ? item.path.trim() : '';
  const base = {
    kind: 'hook-crlf',
    key: item?.key || `hook-crlf:${targetPath}`,
    title: item?.title || 'Normalize hook CRLF line endings',
    fixTier: FIX_TIERS.SAFE_AUTO,
    targetPath,
    item,
  };
  const isWorkspaceScoped = isWorkspaceScopedItem(item);
  let workspaceAnchor = null;
  if (isWorkspaceScoped) {
    workspaceAnchor = path.resolve(opts.cwd || process.cwd());
    const anc = verifyNoSymlinkedAncestors(workspaceAnchor, targetPath, 'workspace hook script', platform);
    if (!anc.ok) {
      return { ...base, ok: false, status: 'failed', error: anc.error };
    }
  } else if (opts.cwd && targetPath) {
    const candidateAnchor = path.resolve(opts.cwd);
    if (isPathInsideDir(path.resolve(targetPath), candidateAnchor, platform)) {
      const anc = verifyNoSymlinkedAncestors(candidateAnchor, targetPath, 'workspace hook script', platform);
      if (anc.ok) {
        workspaceAnchor = candidateAnchor;
      }
    }
  }

  const read = readFileSingleFd(targetPath, MAX_FIX_TEXT_BYTES, opts.fsOps || fs);
  if (!read.ok) {
    return { ...base, ok: false, status: 'failed', error: read.error };
  }
  if (isBinaryBufferLocal(read.buf)) {
    return { ...base, ok: false, status: 'failed', error: 'Refusing to modify binary file' };
  }
  const { crlfCount } = stripCrlfBuffer(read.buf);
  if (crlfCount === 0) {
    return { ...base, ok: true, status: 'noop', crlfCount: 0, reason: 'Hook script already uses LF line endings' };
  }
  const modeBits = (Number(read.mode) & 0o777) || 0o755;
  return {
    ...base,
    ok: true,
    status: 'planned',
    targetPath: read.path,
    ...(workspaceAnchor ? { workspaceAnchor } : {}),
    beforeSha256: read.sha256,
    crlfCount,
    preserveMode: modeBits,
    summary: `Convert ${crlfCount} CRLF line ending(s) to LF in ${read.path} (preserving mode ${modeBits.toString(8).padStart(3, '0')})`,
    previewLines: [
      `Script: ${read.path}`,
      `Change: Normalize ${crlfCount} CRLF (\\r\\n) line ending(s) to LF (\\n)`,
      `Mode:   Preserve ${modeBits.toString(8).padStart(3, '0')} + pre-mutation backup`,
    ],
  };
}

/**
 * @feature config-writes
 * @boundary Atomically rewrites a hook script with LF line endings.
 */
async function applyHookCrlfFix(plan, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const workspaceAnchor =
    plan.workspaceAnchor ||
    (isWorkspaceScopedItem(plan.item)
      ? path.resolve(opts.cwd || process.cwd())
      : opts.cwd && isPathInsideDir(path.resolve(plan.targetPath), path.resolve(opts.cwd), platform)
        ? path.resolve(opts.cwd)
        : null);
  if (workspaceAnchor) {
    const anc = verifyNoSymlinkedAncestors(workspaceAnchor, plan.targetPath, 'workspace hook script', platform);
    if (!anc.ok) {
      return { ...plan, ok: false, status: 'failed', error: `Aborted: ${anc.error}` };
    }
  }
  const read = readFileSingleFd(plan.targetPath, MAX_FIX_TEXT_BYTES, opts.fsOps || fs);
  if (!read.ok) {
    return { ...plan, ok: false, status: 'failed', error: read.error };
  }
  if (isBinaryBufferLocal(read.buf)) {
    return { ...plan, ok: false, status: 'failed', error: 'Refusing to modify binary file' };
  }
  if (plan.beforeSha256 && read.sha256 !== plan.beforeSha256) {
    return { ...plan, ok: false, status: 'failed', error: 'Aborted: hook script changed on disk since planning' };
  }
  const { outBuf, crlfCount } = stripCrlfBuffer(read.buf);
  if (crlfCount === 0) {
    return { ...plan, ok: true, status: 'noop', message: 'Hook script already uses LF line endings' };
  }
  const preserveMode = (Number(read.mode) & 0o777) || 0o755;

  const backup = await invokeBackupStrict('doctor-fix-hook-crlf', [read.path], {
    ...opts,
    ...(workspaceAnchor ? { extraAllowedRoots: mergeExtraAllowedRoots(opts.extraAllowedRoots, workspaceAnchor) } : {}),
    note: `Before normalizing CRLF line endings in ${path.basename(read.path)}`,
  });
  if (!backup.ok) {
    return { ...plan, ok: false, status: 'failed', error: `Aborted: ${backup.error}` };
  }

  // Re-verify workspace boundary and identity immediately before atomic write after backup completes
  if (workspaceAnchor) {
    const postAnc = verifyNoSymlinkedAncestors(workspaceAnchor, plan.targetPath, 'workspace hook script', platform);
    if (!postAnc.ok) {
      return { ...plan, ok: false, status: 'failed', error: `Aborted after backup: ${postAnc.error}` };
    }
  }
  const postRead = readFileSingleFd(plan.targetPath, MAX_FIX_TEXT_BYTES, opts.fsOps || fs);
  if (!postRead.ok || postRead.sha256 !== read.sha256) {
    return { ...plan, ok: false, status: 'failed', error: 'Aborted: hook script changed while backup ran' };
  }

  try {
    writeFileAtomic(read.path, outBuf, {
      mode: preserveMode,
      platform,
      tmpPrefix: '.hm-hook-lf',
    });
    return {
      ...plan,
      ok: true,
      status: 'applied',
      crlfCount,
      backupId: backup.backupId,
      message: `Normalized ${crlfCount} CRLF line ending(s) to LF in ${path.basename(read.path)} (backup: ${backup.backupId})`,
    };
  } catch (err) {
    return { ...plan, ok: false, status: 'failed', error: err?.message || String(err) };
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// Tier 1 Fixer 3: path-hygiene (dedupe + prune dead User PATH preserving REG_EXPAND_SZ)
// ═════════════════════════════════════════════════════════════════════════════

const WIN_READ_USER_PATH_PS = [
  `$ErrorActionPreference = 'Stop'`,
  `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)`,
  `$k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $false)`,
  `$machine = [Environment]::GetEnvironmentVariable('Path', 'Machine')`,
  `try {`,
  `  $val = if ($k) { $k.GetValue('Path', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames) }`,
  `  $kind = if ($null -eq $val) { 'ExpandString' } else { $k.GetValueKind('Path').ToString() }`,
  `  @{ value = [string]$val; kind = $kind; machine = [string]$machine } | ConvertTo-Json -Compress`,
  `} finally { if ($k) { $k.Close() } }`,
].join('\n');

const WIN_WRITE_USER_PATH_PS = [
  `$ErrorActionPreference = 'Stop'`,
  `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)`,
  `$newVal = $env:HM_NEW_USER_PATH`,
  `if ($null -eq $newVal) { Write-Error 'Missing HM_NEW_USER_PATH'; exit 1 }`,
  `if ($newVal -match '[\\x00-\\x1f\\x7f]') { Write-Error 'Invalid control character in HM_NEW_USER_PATH'; exit 1 }`,
  `$kindName = if ($env:HM_NEW_USER_PATH_KIND -eq 'String') { 'String' } else { 'ExpandString' }`,
  `$kind = [Microsoft.Win32.RegistryValueKind]::$kindName`,
  `$k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)`,
  `if (-not $k) { Write-Error 'Unable to open HKCU\\Environment'; exit 1 }`,
  `try {`,
  `  $k.SetValue('Path', $newVal, $kind)`,
  `  $verifyVal = [string]$k.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)`,
  `  $verifyKind = $k.GetValueKind('Path').ToString()`,
  `  if ($verifyVal -ne $newVal -or $verifyKind -ne $kindName) { throw 'Registry write verification mismatch' }`,
  `} catch {`,
  `  Write-Error $_.Exception.Message`,
  `  exit 1`,
  `} finally { $k.Close() }`,
  `Write-Output 'OK'`,
].join('\n');

/**
 * Quote-aware PATH splitter that preserves quoted Windows entries containing semicolons
 * (e.g. `"C:\dir;with;semi"`).
 *
 * @param {string} rawPath
 * @param {string} delimiter
 * @returns {Array<{ raw: string, unquoted: string }>}
 */
function splitPathQuoteAware(rawPath, delimiter) {
  const s = String(rawPath || '');
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
      cur += ch;
      continue;
    }
    if (ch === delimiter && !inQuotes) {
      const trimmed = cur.trim();
      if (trimmed) {
        const unquoted = trimmed.replace(/^"|"$/g, '').trim();
        if (unquoted) out.push({ raw: trimmed, unquoted });
      }
      cur = '';
      continue;
    }
    cur += ch;
  }
  const tail = cur.trim();
  if (tail) {
    const unquoted = tail.replace(/^"|"$/g, '').trim();
    if (unquoted) out.push({ raw: tail, unquoted });
  }
  return out;
}

function expandWindowsEnvVars(entry, envObj) {
  const upperMap = new Map();
  for (const [k, v] of Object.entries(envObj || {})) {
    if (typeof v === 'string') upperMap.set(k.toUpperCase(), v);
  }
  let hasUnresolved = false;
  const expanded = String(entry).replace(/%([^%]+)%/g, (match, varName) => {
    const val = upperMap.get(String(varName).toUpperCase());
    if (val === undefined) {
      hasUnresolved = true;
      return match;
    }
    return val;
  });
  return { expanded, hasUnresolved };
}

/**
 * Pure deterministic cleaner for Windows User PATH strings.
 * Preserves unexpanded `%VAR%` tokens, WSL/remote UNC entries, relative paths,
 * unresolved `%VAR%` entries, offline/unmounted drive entries (where the drive root cannot be stat'd),
 * and inaccessible/indeterminate directories (only prunes provably missing ENOENT/ENOTDIR local absolute dirs on online drives).
 *
 * @param {string} rawUserPath
 * @param {{ platform?: string, env?: Record<string, string | undefined>, statFn?: (p: string) => any, fsOps?: { statSync?: (p: string) => any }, fs?: { statSync?: (p: string) => any } }} [opts]
 */
export function computeCleanedUserPath(rawUserPath, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const isWin = platform === 'win32';
  const delimiter = isWin ? ';' : ':';
  const envObj = opts.env || process.env;
  const customStatFn = typeof opts.statFn === 'function' ? opts.statFn : null;
  const fsObj = opts.fsOps || opts.fs || fs;
  const statSyncFn = typeof fsObj?.statSync === 'function' ? fsObj.statSync.bind(fsObj) : fs.statSync;

  const entries = splitPathQuoteAware(rawUserPath, delimiter);

  const seen = new Set();
  const keptEntries = [];
  const keptIndeterminate = [];
  const removedDead = [];
  const removedDuplicates = [];
  const driveRootCache = new Map();

  const isWinDriveRootAccessible = (expandedPath) => {
    if (!isWin) return true;
    const driveRoot = path.win32.parse(expandedPath).root;
    if (!driveRoot) return false;
    const cacheKey = driveRoot.replace(/\//g, '\\').toLowerCase();
    if (driveRootCache.has(cacheKey)) return driveRootCache.get(cacheKey);
    let accessible = false;
    try {
      const rootStat = customStatFn ? customStatFn(driveRoot) : statSyncFn(driveRoot);
      accessible = Boolean(rootStat && (typeof rootStat.isDirectory !== 'function' || rootStat.isDirectory()));
    } catch {
      accessible = false;
    }
    driveRootCache.set(cacheKey, accessible);
    return accessible;
  };

  for (const { raw: rawEntry, unquoted: entry } of entries) {
    // Preserve remote/UNC/WSL paths untouched (dedupe exact normalized duplicates, never stat!)
    if (isWin && (isWslUncPathLocal(entry) || isRemoteOrWslUncPathLocal(entry))) {
      const normUnc = entry.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
      if (seen.has(normUnc)) {
        removedDuplicates.push(rawEntry);
        continue;
      }
      seen.add(normUnc);
      keptEntries.push(rawEntry);
      continue;
    }

    const { expanded, hasUnresolved } = isWin
      ? expandWindowsEnvVars(entry, envObj)
      : { expanded: entry, hasUnresolved: false };

    // Preserve relative paths untouched
    const isAbsolute = isWin ? /^[A-Za-z]:[\\/]/.test(expanded) : expanded.startsWith('/');
    if (!hasUnresolved && !isAbsolute) {
      const normRel = isWin ? entry.toLowerCase() : entry;
      if (seen.has(normRel)) {
        removedDuplicates.push(rawEntry);
        continue;
      }
      seen.add(normRel);
      keptEntries.push(rawEntry);
      continue;
    }

    const hasDynamicEnvVar = isWin && /%[^%]+%/.test(entry);
    let normKey;
    if (hasUnresolved || hasDynamicEnvVar) {
      // Preserve dynamic %VAR% entries as distinct from literal expanded paths (e.g. %JAVA_HOME%\bin vs C:\Java\bin)
      normKey = entry.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
    } else {
      try {
        normKey = isWin ? path.win32.resolve(expanded) : path.posix.resolve(expanded);
      } catch {
        normKey = expanded;
      }
      normKey = normKey.length > 1 ? normKey.replace(/[\\/]+$/, '') : normKey;
      if (isWin) normKey = normKey.toLowerCase();
    }

    if (seen.has(normKey)) {
      removedDuplicates.push(rawEntry);
      continue;
    }
    seen.add(normKey);

    if (hasUnresolved) {
      keptEntries.push(rawEntry);
      continue;
    }

    if (customStatFn) {
      try {
        const st = customStatFn(expanded);
        if (st && typeof st.isDirectory === 'function' && st.isDirectory()) {
          keptEntries.push(rawEntry);
        } else if (st && typeof st.isDirectory === 'function' && !st.isDirectory()) {
          removedDead.push(rawEntry);
        } else if (!isWin || isWinDriveRootAccessible(expanded)) {
          removedDead.push(rawEntry);
        } else {
          keptEntries.push(rawEntry);
          keptIndeterminate.push(rawEntry);
        }
      } catch (err) {
        if ((err?.code === 'ENOENT' || err?.code === 'ENOTDIR') && (!isWin || isWinDriveRootAccessible(expanded))) {
          removedDead.push(rawEntry);
        } else {
          keptEntries.push(rawEntry);
          keptIndeterminate.push(rawEntry);
        }
      }
      continue;
    }

    // Only prune provably absent local directories (ENOENT / ENOTDIR on an online drive whose root stats);
    // preserve inaccessible/indeterminate dirs (EACCES/EPERM/EBUSY) and entries on offline/unmounted drives (#340)
    try {
      const st = statSyncFn(expanded);
      if (st.isDirectory()) {
        keptEntries.push(rawEntry);
      } else {
        removedDead.push(rawEntry);
      }
    } catch (err) {
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
        if (!isWin || isWinDriveRootAccessible(expanded)) {
          removedDead.push(rawEntry);
        } else {
          keptEntries.push(rawEntry);
          keptIndeterminate.push(rawEntry);
        }
      } else {
        keptEntries.push(rawEntry);
        keptIndeterminate.push(rawEntry);
      }
    }
  }

  const cleanedPath = keptEntries.join(delimiter);
  const changed = removedDead.length > 0 || removedDuplicates.length > 0;
  return {
    changed,
    cleanedPath,
    keptEntries,
    keptIndeterminate,
    removedDead,
    removedDuplicates,
  };
}

/**
 * @feature subprocess
 * @boundary Runs PowerShell with shell: false to read the Windows user PATH.
 */
export function readWindowsUserPath(psExe) {
  const raw = execFileSync(psExe, ['-NoProfile', '-NonInteractive', '-Command', WIN_READ_USER_PATH_PS], {
    encoding: 'utf8',
    timeout: 10000,
    windowsHide: true,
    shell: false,
  });
  const parsed = JSON.parse(raw);
  if (typeof parsed.value !== 'string') throw new Error('Unable to read Windows User PATH');
  return { value: parsed.value, machine: parsed.machine, kind: parsed.kind === 'String' ? 'String' : 'ExpandString' };
}

export function windowsUserPathEntries(record, env) {
  // REG_EXPAND_SZ expands before Windows splits, so a variable can hold several entries.
  const value = record.kind === 'String' ? record.value : expandWindowsEnvVars(record.value, env).expanded;
  return splitPathQuoteAware(value, ';').map(({ unquoted }) => unquoted);
}

/**
 * @feature subprocess
 * @boundary Runs PowerShell with shell: false to read or write the Windows user PATH.
 */
function createDefaultWinUserPathAdapter() {
  return {
    async readUserPath() {
      const { resolveWindowsPowerShellExe } = await loadLazyMod('updater', UPDATER_MOD_URL);
      return readWindowsUserPath(resolveWindowsPowerShellExe());
    },
    async writeUserPath(newValue, kind = 'ExpandString') {
      const { resolveWindowsPowerShellExe } = await loadLazyMod('updater', UPDATER_MOD_URL);
      const psExe = resolveWindowsPowerShellExe();
      execFileSync(psExe, ['-NoProfile', '-NonInteractive', '-Command', WIN_WRITE_USER_PATH_PS], {
        encoding: 'utf8',
        timeout: 10000,
        windowsHide: true,
        shell: false,
        env: {
          ...process.env,
          HM_NEW_USER_PATH: String(newValue),
          HM_NEW_USER_PATH_KIND: kind === 'String' ? 'String' : 'ExpandString',
        },
      });
      return { ok: true };
    },
  };
}

async function planPathHygieneFix(item, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const base = {
    kind: 'path-hygiene',
    key: item?.key || 'path-hygiene',
    title: item?.title || 'Clean User PATH hygiene',
    fixTier: FIX_TIERS.SAFE_AUTO,
    targetPath: null,
    item,
  };

  if (item?.hygieneKind === 'skipped-wsl') {
    return {
      ...base,
      fixTier: FIX_TIERS.MANUAL_GUIDED,
      ok: true,
      status: 'skipped',
      reason: 'Unprobed WSL UNC PATH entries are intentionally preserved so stopped distros are not woken',
    };
  }

  if (platform !== 'win32') {
    const dirs = Array.isArray(item?.dirs) ? item.dirs : [];
    const sample = dirs.slice(0, 3).join(', ');
    return {
      ...base,
      ok: true,
      status: 'skipped',
      manualGuidance:
        dirs.length > 0
          ? `POSIX PATH entries are sourced from shell profiles (~/.zshrc, ~/.bashrc, ~/.profile, /etc/paths). Inspect references with: grep -nF -- ${quotePosixSingle(dirs[0])} ~/.bashrc ~/.zshrc ~/.profile`
          : 'Inspect your shell profile (~/.zshrc, ~/.bashrc, ~/.profile) to prune dead or duplicate PATH entries.',
      reason: `POSIX shell profiles are not auto-rewritten (inspect ${sample || 'shell rc files'})`,
    };
  }

  const adapter = opts.winUserPathAdapter || createDefaultWinUserPathAdapter();
  try {
    const cur = await adapter.readUserPath();
    const cleaned = computeCleanedUserPath(cur.value, {
      platform: 'win32',
      env: opts.env || process.env,
      statFn: opts.statFn,
      fsOps: opts.fsOps || opts.fs,
    });
    if (!cleaned.changed) {
      return {
        ...base,
        ok: true,
        status: 'noop',
        reason: 'Windows User PATH is already clean (remaining dead/duplicate entries may be in System PATH)',
      };
    }
    const previewLines = [
      `Registry: HKCU\\Environment\\Path (${cur.kind})`,
      ...(cleaned.removedDead.length > 0
        ? [`Remove ${cleaned.removedDead.length} dead dir(s): ${cleaned.removedDead.slice(0, 4).join(', ')}`]
        : []),
      ...(cleaned.removedDuplicates.length > 0
        ? [`Remove ${cleaned.removedDuplicates.length} duplicate(s): ${cleaned.removedDuplicates.slice(0, 4).join(', ')}`]
        : []),
      `Keep:     ${cleaned.keptEntries.length} valid/preserved entries`,
    ];
    return {
      ...base,
      ok: true,
      status: 'planned',
      beforePath: cur.value,
      afterPath: cleaned.cleanedPath,
      valueKind: cur.kind,
      removedDead: cleaned.removedDead,
      removedDuplicates: cleaned.removedDuplicates,
      keptEntries: cleaned.keptEntries,
      summary: `Prune ${cleaned.removedDead.length} dead and ${cleaned.removedDuplicates.length} duplicate User PATH entries (preserving ${cur.kind})`,
      previewLines,
    };
  } catch (err) {
    return { ...base, ok: false, status: 'failed', error: err?.message || String(err) };
  }
}

async function resolveValidatedBackupStoreDir(opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const { getBackupStoreDir } = await loadLazyMod('backup', BACKUP_MOD_URL);
  const backupDir = getBackupStoreDir(opts);
  if (isRemoteOrWslUncPathLocal(backupDir) || isWslUncPathLocal(backupDir)) {
    return { ok: false, error: `Refusing remote/UNC backup store directory (${backupDir})` };
  }
  const existingStat = lstatSafe(backupDir);
  if (existingStat) {
    if (existingStat.isSymbolicLink() || !existingStat.isDirectory()) {
      return { ok: false, error: `Refusing symlinked or non-directory backup store (${backupDir})` };
    }
  } else {
    const parentStat = lstatSafe(path.dirname(backupDir));
    if (parentStat && parentStat.isSymbolicLink()) {
      return { ok: false, error: `Refusing symlinked backup store parent (${path.dirname(backupDir)})` };
    }
  }
  const anchor = path.dirname(backupDir);
  if (lstatSafe(backupDir)) {
    const anc = verifyNoSymlinkedAncestors(anchor, backupDir, 'backup store', platform);
    if (!anc.ok) return anc;
  }
  return { ok: true, backupDir };
}

/**
 * @feature config-writes
 * @boundary Writes a 0600 backup of the user PATH before replacing it.
 */
async function applyPathHygieneFix(plan, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  if (platform !== 'win32') {
    return {
      ...plan,
      ok: true,
      status: 'skipped',
      message: plan.reason || 'POSIX PATH profiles are not auto-rewritten',
    };
  }
  const adapter = opts.winUserPathAdapter || createDefaultWinUserPathAdapter();
  try {
    const cur = await adapter.readUserPath();
    const cleaned = computeCleanedUserPath(cur.value, {
      platform: 'win32',
      env: opts.env || process.env,
      statFn: opts.statFn,
      fsOps: opts.fsOps || opts.fs,
    });
    if (!cleaned.changed) {
      return { ...plan, ok: true, status: 'noop', message: 'Windows User PATH is already clean' };
    }

    const storeRes = await resolveValidatedBackupStoreDir(opts);
    if (!storeRes.ok) {
      return { ...plan, ok: false, status: 'failed', error: `Aborted: ${storeRes.error}` };
    }
    const backupDir = storeRes.backupDir;
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const tok = crypto.randomBytes(4).toString('hex');
    const backupPath = path.join(backupDir, `path-hygiene-${ts}-${tok}.json`);
    const backupPayload = JSON.stringify(
      {
        action: 'doctor-fix-path-hygiene',
        timestamp: new Date().toISOString(),
        registryKey: 'HKCU\\Environment\\Path',
        valueKind: cur.kind,
        previousValue: cur.value,
        nextValue: cleaned.cleanedPath,
        removedDead: cleaned.removedDead,
        removedDuplicates: cleaned.removedDuplicates,
      },
      null,
      2
    ) + '\n';
    writeFileAtomic(backupPath, backupPayload, { mode: 0o600, platform, tmpPrefix: '.hm-path-bak' });

    const writeRes = await adapter.writeUserPath(cleaned.cleanedPath, cur.kind);
    if (writeRes && writeRes.ok === false) {
      return { ...plan, ok: false, status: 'failed', error: writeRes.error || 'Failed to write User PATH' };
    }
    return {
      ...plan,
      ok: true,
      status: 'applied',
      backupPath,
      valueKind: cur.kind,
      removedDead: cleaned.removedDead,
      removedDuplicates: cleaned.removedDuplicates,
      message: `Cleaned User PATH: removed ${cleaned.removedDead.length} dead, ${cleaned.removedDuplicates.length} duplicate entry(ies) (preserved ${cur.kind}; backup: ${path.basename(backupPath)})`,
    };
  } catch (err) {
    return { ...plan, ok: false, status: 'failed', error: err?.message || String(err) };
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// Tier 1 Existing Fixers (stale-lock, artifact, path/lsp-off-path, cache-bloat, repair)
// ═════════════════════════════════════════════════════════════════════════════

function fallbackIsTrustedStaleLockPath(harness, lockPath, opts = {}) {
  if (!harness || typeof harness !== 'object' || harness.custom) return false;
  const harnessId = typeof harness.id === 'string' ? harness.id.trim() : '';
  if (!harnessId || !BUILTIN_HARNESS_IDS.has(harnessId)) return false;
  if (typeof lockPath !== 'string' || !lockPath.trim() || lockPath.includes('\0')) return false;
  const resolved = path.resolve(lockPath.trim());
  const baseName = path.basename(resolved);
  if (!LOCKFILE_NAME_RE.test(baseName)) return false;
  if (PROTECTED_AUTH_BASENAMES.has(baseName.toLowerCase())) return false;
  const home = path.resolve(opts.homeDir || os.homedir());
  const localAppData = IS_WIN
    ? path.resolve(opts.localAppDataDir || process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'))
    : null;
  const lst = lstatSafe(resolved);
  if (!lst || lst.isSymbolicLink() || !lst.isFile()) return false;
  const realFile = realpathSafe(resolved);
  const realParent = realpathSafe(path.dirname(resolved));
  if (!realFile || !realParent) return false;
  if (normalizeFsPath(realFile) !== normalizeFsPath(path.join(realParent, baseName))) return false;
  const realHome = realpathSafe(home);
  const realLocal = localAppData ? realpathSafe(localAppData) : null;
  const underHome = Boolean(realHome && isPathInsideDir(realFile, realHome));
  const underLocal = Boolean(realLocal && isPathInsideDir(realFile, realLocal));
  return underHome || underLocal;
}

function extractPidFromLockBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0 || buf.length > 4096) return null;
  const text = buf.toString('utf8').trim();
  if (/^\d{1,7}$/.test(text)) {
    const pid = Number(text);
    return Number.isInteger(pid) && pid > 1 ? pid : null;
  }
  const m = text.match(/"pid"\s*:\s*(\d{1,7})\b/i);
  if (m) {
    const pid = Number(m[1]);
    return Number.isInteger(pid) && pid > 1 ? pid : null;
  }
  return null;
}

function readLockIdentitySingleFd(targetPath) {
  const read = readFileSingleFd(targetPath, MAX_LOCK_BYTES);
  if (!read.ok) return null;
  return {
    dev: read.stat.dev,
    ino: read.stat.ino,
    size: read.buf.length,
    mtimeMs: read.stat.mtimeMs,
    sha256: read.sha256,
    pid: extractPidFromLockBuffer(read.buf),
  };
}

function isSameLockIdentity(a, b) {
  return Boolean(
    a &&
      b &&
      a.sha256 === b.sha256 &&
      a.size === b.size &&
      a.mtimeMs === b.mtimeMs &&
      (a.ino === 0 || (b.ino === a.ino && b.dev === a.dev))
  );
}

function planStaleLockFix(item, opts = {}) {
  const lockPath = item?.removeLockTarget?.path || item?.path || '';
  const base = {
    kind: 'stale-lock',
    key: item?.key || `stale-lock:${lockPath}`,
    title: item?.title || 'Remove stale lockfile',
    fixTier: FIX_TIERS.SAFE_AUTO,
    targetPath: lockPath ? path.resolve(lockPath) : '',
    item,
  };
  if (!lockPath || typeof lockPath !== 'string') {
    return { ...base, ok: false, status: 'failed', error: 'Missing lockfile path' };
  }
  const resolved = path.resolve(lockPath.trim());
  const trustedFn =
    typeof opts.isTrustedStaleLockPath === 'function' ? opts.isTrustedStaleLockPath : fallbackIsTrustedStaleLockPath;
  if (!trustedFn(item?.harness, resolved, opts)) {
    return { ...base, ok: false, status: 'failed', error: 'Refusing to remove untrusted lockfile path' };
  }
  const id = readLockIdentitySingleFd(resolved);
  if (!id) {
    return { ...base, ok: false, status: 'failed', error: 'Lockfile is missing, symlinked, or unreadable' };
  }
  if (!id.pid && opts.allowPidlessLock !== true) {
    return {
      ...base,
      ok: true,
      status: 'skipped',
      reason: 'Lockfile has no readable owner PID; verify the harness is not running before removing manually',
    };
  }
  if (id.pid && (typeof opts.isPidAlive === 'function' ? opts.isPidAlive(id.pid) : id.pid > 1 && isPidAlive(id.pid))) {
    return {
      ...base,
      ok: true,
      status: 'skipped',
      reason: `Lockfile owner process (PID ${id.pid}) appears to still be running; refusing automatic removal`,
    };
  }
  return {
    ...base,
    ok: true,
    status: 'planned',
    targetPath: resolved,
    lockIdentity: id,
    estimatedBytes: id.size,
    summary: `Remove verified stale lockfile ${resolved} (${formatBytes(id.size)})`,
    previewLines: [`Lockfile: ${resolved}`, `Size:     ${formatBytes(id.size)}`, 'Backup:   Pre-mutation snapshot before unlink'],
  };
}

/**
 * @feature config-writes
 * @boundary Deletes a lockfile after re-checking that it is stale.
 */
async function applyStaleLockFix(plan, opts = {}) {
  const lockPath = plan.targetPath;
  const trustedFn =
    typeof opts.isTrustedStaleLockPath === 'function' ? opts.isTrustedStaleLockPath : fallbackIsTrustedStaleLockPath;
  if (!trustedFn(plan.item?.harness, lockPath, opts)) {
    return { ...plan, ok: false, status: 'failed', error: 'Refusing to remove untrusted lockfile path' };
  }
  const preId = readLockIdentitySingleFd(lockPath);
  if (!preId) {
    return { ...plan, ok: false, status: 'failed', error: 'Aborted: lockfile is unreadable or disappeared' };
  }
  if (plan.lockIdentity && !isSameLockIdentity(plan.lockIdentity, preId)) {
    return { ...plan, ok: false, status: 'failed', error: 'Aborted: lockfile changed on disk since planning' };
  }
  if (preId.pid && (typeof opts.isPidAlive === 'function' ? opts.isPidAlive(preId.pid) : preId.pid > 1 && isPidAlive(preId.pid))) {
    return { ...plan, ok: false, status: 'failed', error: `Aborted: lockfile owner PID ${preId.pid} is active` };
  }

  const backup = await invokeBackupStrict('remove-stale-lock', [lockPath], {
    ...opts,
    note: `Before removing stale lockfile ${path.basename(lockPath)}`,
  });
  if (!backup.ok) {
    return { ...plan, ok: false, status: 'failed', error: `Aborted: ${backup.error}` };
  }

  if (!trustedFn(plan.item?.harness, lockPath, opts)) {
    return { ...plan, ok: false, status: 'failed', error: 'Aborted: lockfile became untrusted during backup' };
  }
  const curId = readLockIdentitySingleFd(lockPath);
  if (!isSameLockIdentity(plan.lockIdentity || preId, curId)) {
    return { ...plan, ok: false, status: 'failed', error: 'Aborted: lockfile was modified or replaced while backup ran' };
  }
  try {
    fs.unlinkSync(lockPath);
    return {
      ...plan,
      ok: true,
      status: 'applied',
      freedBytes: preId.size,
      backupId: backup.backupId,
      message: `Removed stale lockfile ${path.basename(lockPath)} (backup: ${backup.backupId})`,
    };
  } catch (err) {
    return { ...plan, ok: false, status: 'failed', error: err?.message || String(err) };
  }
}

function normalizeArtifactRecord(item) {
  const rawArt =
    item?.artifact ||
    (item?.path ? { path: item.path, name: item.title, sizeBytes: item.sizeBytes || 0, type: 'old-binary' } : null);
  if (!rawArt || !rawArt.path) return null;
  return {
    ...rawArt,
    isDirectory: typeof rawArt.isDirectory === 'boolean' ? rawArt.isDirectory : rawArt.type === 'broken-dir',
  };
}

async function planArtifactFix(item, opts = {}) {
  const art = normalizeArtifactRecord(item);
  const base = {
    kind: 'artifact',
    key: item?.key || `art:${art?.path || ''}`,
    title: item?.title || 'Clean leftover artifact',
    fixTier: FIX_TIERS.SAFE_AUTO,
    targetPath: art?.path || null,
    artifacts: art ? [art] : [],
    item,
  };
  if (!art) {
    return { ...base, ok: false, status: 'failed', error: 'Missing artifact path' };
  }
  if (art.isDirectory && !opts.includeDirs) {
    return {
      ...base,
      ok: true,
      status: 'skipped',
      reason: 'Broken directory artifacts require explicit `hm clean --all` (never auto-purged under safe-auto)',
    };
  }
  const { planBackupCleanup } = await loadLazyMod('updater', UPDATER_MOD_URL);
  const allArts = Array.isArray(opts.allArtifacts) && opts.allArtifacts.length > 0
    ? opts.allArtifacts.map((a) => normalizeArtifactRecord({ artifact: a })).filter(Boolean)
    : [art];
  const cleanPlan = planBackupCleanup(allArts, {
    includeDirs: Boolean(opts.includeDirs),
    keepLatestOld: opts.purge === true ? false : opts.keepLatestOld !== false,
  });
  const targetNorm = normalizeFsPath(path.resolve(art.path));
  const targetRemovable = (cleanPlan.toRemove || []).filter(
    (r) => normalizeFsPath(path.resolve(r.path)) === targetNorm
  );
  if (targetRemovable.length === 0) {
    return { ...base, ok: true, status: 'noop', reason: 'Newest .old rollback binary retained (run `hm clean --purge` to remove)' };
  }
  return {
    ...base,
    ok: true,
    status: 'planned',
    artifacts: targetRemovable,
    includeDirs: Boolean(opts.includeDirs),
    estimatedBytes: Number(art.sizeBytes || 0),
    summary: `Delete leftover artifact ${art.path} (${formatBytes(art.sizeBytes || 0)})`,
    previewLines: [`Artifact: ${art.path}`, `Size:     ${formatBytes(art.sizeBytes || 0)}`],
  };
}

async function applyArtifactFix(plan, opts) {
  let clean = opts.cleanLeftoverArtifacts; // injected by tests; real runs use the guarded cleanup
  if (typeof clean !== 'function') {
    const updater = await loadLazyMod('updater', UPDATER_MOD_URL);
    const { createGuardedMutators } = await loadLazyMod('autoBackup', AUTO_BACKUP_MOD_URL);
    clean = createGuardedMutators(updater, null).cleanLeftoverArtifacts;
  }
  const list = Array.isArray(plan.artifacts) ? plan.artifacts : plan.artifact ? [plan.artifact] : [];
  const res = await clean(list, {
    includeDirs: Boolean(plan.includeDirs),
    keepLatestOld: false,
    signal: opts.signal,
  });
  const errors = Array.isArray(res.errors) ? res.errors : [];
  // A failed backup or a skipped item is worth knowing even when other items were removed.
  const warnings = res.backupWarning ? [res.backupWarning] : [];
  const counts = { removedCount: Number(res.removedCount || 0), freedBytes: Number(res.freedBytes || 0) };
  if (!errors.length && counts.removedCount === 0 && res.backupWarning && !res.cancelled) {
    return { ...plan, ok: false, status: 'failed', error: res.backupWarning };
  }
  const errorText = errors.map((e) => {
        const locked = e.code === 'EPERM' || e.code === 'EBUSY';
        if ((opts.platform || process.platform) === 'win32' && locked && e.type === 'old-binary') {
          const cause = e.error && !String(e.error).includes(e.code) ? `${e.code}: ${e.error}` : e.error || e.code;
          return `${e.path}: ${cause}. A running process may hold the file open; close the running harness and re-run hm doctor --fix`;
        }
        return e.error || e.path;
      }).join('; ');
  if (res.cancelled) {
    // A cancel keeps what already happened: the partial counts and every failure so far.
    const done = `removed ${counts.removedCount} leftover artifact(s), freed ${formatBytes(counts.freedBytes)}`;
    return {
      ...plan,
      ...counts,
      ok: false,
      status: 'cancelled',
      cancelled: true,
      warnings,
      error: `Cancelled after it ${done}${errorText ? `; failed: ${errorText}` : ''}`,
    };
  }
  if (errors.length) {
    return { ...plan, ...counts, ok: false, status: 'failed', warnings, error: errorText };
  }
  return {
    ...plan,
    ...counts,
    ok: true,
    status: 'applied',
    warnings,
    message: `Removed ${counts.removedCount} leftover artifact(s), freed ${formatBytes(counts.freedBytes)}`,
  };
}

function validateSafeUserPathDirTrust(dir, platform = process.platform, opts = {}) {
  const isWin = platform === 'win32';
  if (typeof dir !== 'string' || !dir.trim() || dir.includes('\0')) {
    return { ok: false, error: 'Missing directory path' };
  }
  const candidate = isWin ? dir.trim() : dir;
  if (isRemoteOrWslUncPathLocal(candidate) || isWslUncPathLocal(candidate)) {
    return { ok: false, error: 'Refusing remote/UNC/WSL directory for User PATH' };
  }
  const pathMod = isWin ? path.win32 : path.posix;
  if (!pathMod.isAbsolute(candidate)) {
    return { ok: false, error: 'Refusing relative directory for User PATH' };
  }
  const resolved = pathMod.resolve(candidate);
  if (resolved === pathMod.parse(resolved).root) {
    return { ok: false, error: 'Refusing filesystem root directory for User PATH' };
  }
  const customFs = opts.fsOps || opts.fs || null;
  const lstatDir = (p) => {
    if (customFs && typeof customFs.lstatSync === 'function') {
      try {
        return customFs.lstatSync(p);
      } catch {
        return null;
      }
    }
    return lstatSafe(p);
  };
  const realpathDir = (p) => {
    if (customFs && typeof customFs.realpathSync === 'function') {
      try {
        return customFs.realpathSync(p);
      } catch {
        return null;
      }
    }
    return realpathSafe(p);
  };

  const lst = lstatDir(resolved);
  if (!lst) {
    return { ok: false, error: `Directory does not exist on disk (${resolved})` };
  }
  if (lst.isSymbolicLink()) {
    return { ok: false, error: `Refusing symlinked directory for User PATH (${resolved})` };
  }
  if (!lst.isDirectory()) {
    return { ok: false, error: `Target is not a directory (${resolved})` };
  }
  const realDir = realpathDir(resolved);
  if (!realDir) {
    return { ok: false, error: `Unable to resolve canonical path (${resolved})` };
  }
  if (!isWin) {
    if (POSIX_SHARED_TMP_ROOT_RE.test(resolved) || POSIX_SHARED_TMP_ROOT_RE.test(realDir)) {
      return { ok: false, error: `Refusing shared temporary directory for User PATH (${realDir})` };
    }
    const currentUid =
      Number.isInteger(opts.currentUid)
        ? opts.currentUid
        : typeof process.getuid === 'function'
          ? process.getuid()
          : null;
    const checkPosixDirTrust = (dirPath, isLeaf) => {
      const st = lstatDir(dirPath);
      if (!st) return { ok: false, error: `Directory ancestor missing (${dirPath})` };
      if (currentUid !== null && st.uid !== currentUid && st.uid !== 0) {
        return { ok: false, error: `Refusing directory/ancestor owned by another user for User PATH (${dirPath})` };
      }
      if (!st.isSymbolicLink()) {
        const groupOrWorldWritable = (st.mode & 0o022) !== 0;
        const allowedStickyRootDir = !isLeaf && st.uid === 0 && (st.mode & 0o1000) !== 0;
        if (groupOrWorldWritable && !allowedStickyRootDir) {
          return { ok: false, error: `Refusing group/world-writable directory or ancestor for User PATH (${dirPath})` };
        }
      }
      return { ok: true };
    };
    const walkPosixChain = (targetPath) => {
      const parts = targetPath.split('/').filter(Boolean);
      let cur = '/';
      for (let i = 0; i < parts.length; i++) {
        cur = i === 0 ? `/${parts[0]}` : `${cur}/${parts[i]}`;
        const isLeaf = i === parts.length - 1;
        const chk = checkPosixDirTrust(cur, isLeaf);
        if (!chk.ok) return chk;
      }
      return { ok: true };
    };
    const lexCheck = walkPosixChain(resolved);
    if (!lexCheck.ok) return lexCheck;
    if (realDir !== resolved) {
      const realCheck = walkPosixChain(realDir);
      if (!realCheck.ok) return realCheck;
    }
  }
  // Return the diagnosed lexical directory (after validating both lexical & canonical chains)
  // so stable paths like /opt/homebrew/opt/llvm/bin are written instead of versioned Cellar realpaths (#342)
  return { ok: true, dir: resolved, realDir };
}

async function planAddToPathFix(item, opts = {}) {
  const dir = item?.addPathDir || item?.harness?.addToPathAction?.dir || item?.harness?.activeDir || '';
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const base = {
    kind: item?.kind || 'path',
    key: item?.key || `path:${dir}`,
    title: item?.title || 'Add directory to User PATH',
    fixTier: FIX_TIERS.SAFE_AUTO,
    targetPath: dir,
    addPathDir: dir,
    item,
  };
  const { validateUserPathDir } = await loadLazyMod('updater', UPDATER_MOD_URL);
  const checked = validateUserPathDir(dir, platform === 'win32' ? ';' : ':');
  if (!checked.ok) {
    return { ...base, ok: false, status: 'failed', error: checked.error };
  }
  const trust = validateSafeUserPathDirTrust(checked.dir, platform, opts);
  if (!trust.ok) {
    return { ...base, ok: false, status: 'failed', error: trust.error };
  }
  return {
    ...base,
    ok: true,
    status: 'planned',
    addPathDir: trust.dir,
    targetPath: trust.dir,
    summary: `Add ${trust.dir} to User PATH`,
    previewLines: [`Directory: ${trust.dir}`, platform === 'win32' ? 'Target:    Windows User PATH (HKCU)' : 'Target:    User shell profile'],
  };
}

async function applyAddToPathFix(plan, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const trust = validateSafeUserPathDirTrust(plan.addPathDir, platform, opts);
  if (!trust.ok) {
    return { ...plan, ok: false, status: 'failed', error: `Aborted: ${trust.error}` };
  }
  let fn = opts.addDirToUserPath;
  if (typeof fn !== 'function') {
    const updaterMod = await loadLazyMod('updater', UPDATER_MOD_URL);
    const { createGuardedMutators } = await loadLazyMod('autoBackup', AUTO_BACKUP_MOD_URL);
    // Snapshots the shell profile before the PATH line is appended.
    fn = createGuardedMutators(updaterMod, null).addDirToUserPath;
  }
  const lines = [];
  const res = await fn(
    trust.dir,
    (line) => {
      lines.push(line);
      if (typeof opts.onLine === 'function') opts.onLine(line, false);
    },
    // A fix-all run appends every PATH line to the same profile: one snapshot covers them all.
    { signal: opts.signal, ...(opts.batches?.path ? { mutationBatch: opts.batches.path } : {}) }
  );
  if (!res?.ok) {
    return { ...plan, ok: false, status: 'failed', error: res?.error || lines.join(' ') || 'Failed to add directory to PATH' };
  }
  return {
    ...plan,
    ok: true,
    status: 'applied',
    message: lines[lines.length - 1] || `Added ${trust.dir} to User PATH`,
  };
}

function getRetentionManagedStateDirs(homeDir) {
  const home = path.resolve(homeDir || os.homedir());
  return [
    path.join(home, '.claude', 'debug'),
    path.join(home, '.claude', 'file-history'),
    path.join(home, '.gemini', 'tmp'),
  ];
}

function isRetentionManagedStateDir(dirPath, homeDir = null, platform = process.platform) {
  if (typeof dirPath !== 'string' || !dirPath.trim()) return false;
  const resolved = path.resolve(dirPath.trim());
  const retentionDirs = getRetentionManagedStateDirs(homeDir || os.homedir());
  if (retentionDirs.some((rmd) => isPathInsideDir(resolved, rmd, platform))) {
    return true;
  }
  const segs = resolved
    .split(/[\\/]+/)
    .filter(Boolean)
    .map((s) => s.toLowerCase());
  for (let i = 0; i < segs.length - 1; i++) {
    for (const [parentSeg, childSeg] of RETENTION_MANAGED_SEGMENT_PAIRS) {
      if (segs[i] === parentSeg && segs[i + 1] === childSeg) {
        return true;
      }
    }
  }
  return false;
}

function measureDirBytesBounded(rootDir) {
  const lstRoot = lstatSafe(rootDir);
  if (!lstRoot || lstRoot.isSymbolicLink() || !lstRoot.isDirectory()) {
    return { exists: false, bytes: 0 };
  }
  let bytes = 0;
  let visited = 0;
  const stack = [{ dir: rootDir, depth: 0 }];
  while (stack.length > 0 && visited < MAX_CACHE_MEASURE_ENTRIES) {
    const { dir, depth } = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (visited >= MAX_CACHE_MEASURE_ENTRIES) break;
      visited++;
      const full = path.join(dir, ent.name);
      const lst = lstatSafe(full);
      if (!lst || lst.isSymbolicLink()) continue;
      if (lst.isDirectory()) {
        if (depth < MAX_CACHE_MEASURE_DEPTH) stack.push({ dir: full, depth: depth + 1 });
      } else if (lst.isFile()) {
        bytes += lst.size;
      }
    }
  }
  return { exists: true, bytes };
}

function analyzeCacheBloatItem(item, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const target = item?.harness || item?.pruneTarget?.harness || null;
  const cacheDirs = item?.cacheDirs || item?.pruneTarget?.cacheDirs || target?.cacheDirs || [];
  const hasExplicitFalse = item?.pruneTarget && item.pruneTarget.canPrune === false;
  const canPrune = !hasExplicitFalse && cacheDirs.length > 0;
  const homeDir = opts.homeDir ? path.resolve(opts.homeDir) : null;
  const thresholdBytes =
    Number.isFinite(Number(item?.thresholdBytes)) && Number(item.thresholdBytes) > 0
      ? Number(item.thresholdBytes)
      : Number.isFinite(Number(item?.pruneTarget?.thresholdBytes)) && Number(item.pruneTarget.thresholdBytes) > 0
        ? Number(item.pruneTarget.thresholdBytes)
        : Number.isFinite(Number(opts.cacheThresholdBytes)) && Number(opts.cacheThresholdBytes) > 0
          ? Number(opts.cacheThresholdBytes)
          : DEFAULT_CACHE_BLOAT_BYTES;
  const diagnosedTotalBytes = Number(item?.sizeBytes || target?.cacheBytes || 0);

  if (!canPrune) {
    return {
      prunableDirs: [],
      excludedRetentionDirs: [],
      prunableBytes: 0,
      excludedBytes: diagnosedTotalBytes,
      remainingBytes: diagnosedTotalBytes,
      thresholdBytes,
      canClearWarning: false,
    };
  }

  const prunableDirs = [];
  const excludedRetentionDirs = [];
  for (const dir of cacheDirs) {
    if (typeof dir !== 'string' || !dir.trim()) continue;
    const resolved = path.resolve(dir.trim());
    if (isRetentionManagedStateDir(resolved, homeDir, platform)) {
      excludedRetentionDirs.push(resolved);
    } else {
      prunableDirs.push(resolved);
    }
  }

  if (prunableDirs.length === 0) {
    let excludedBytes = 0;
    for (const d of excludedRetentionDirs) {
      excludedBytes += measureDirBytesBounded(d).bytes;
    }
    const remainingBytes = Math.max(excludedBytes, diagnosedTotalBytes);
    return {
      prunableDirs,
      excludedRetentionDirs,
      prunableBytes: 0,
      excludedBytes,
      remainingBytes,
      thresholdBytes,
      canClearWarning: false,
    };
  }

  if (excludedRetentionDirs.length === 0) {
    let prunableBytes = 0;
    if (opts.measureOnDisk) {
      for (const d of prunableDirs) {
        prunableBytes += measureDirBytesBounded(d).bytes;
      }
    } else {
      prunableBytes = diagnosedTotalBytes;
    }
    return {
      prunableDirs,
      excludedRetentionDirs,
      prunableBytes,
      excludedBytes: 0,
      remainingBytes: 0,
      thresholdBytes,
      canClearWarning: true,
    };
  }

  let prunableBytes = 0;
  for (const d of prunableDirs) {
    prunableBytes += measureDirBytesBounded(d).bytes;
  }
  let excludedBytes = 0;
  for (const d of excludedRetentionDirs) {
    excludedBytes += measureDirBytesBounded(d).bytes;
  }
  const remainingBytes = Math.max(excludedBytes, Math.max(0, diagnosedTotalBytes - prunableBytes));
  const canClearWarning = prunableBytes > 0 && remainingBytes <= thresholdBytes;
  return {
    prunableDirs,
    excludedRetentionDirs,
    prunableBytes,
    excludedBytes,
    remainingBytes,
    thresholdBytes,
    canClearWarning,
  };
}

function buildRetentionManagedCacheSkipReason(prunableCount, prunableBytes, remainingBytes, thresholdBytes) {
  const stateBloatHint =
    remainingBytes >= DEFAULT_STATE_BLOAT_WARN_BYTES
      ? 'use `hm doctor --fix state-bloat` for retention-safe pruning'
      : `below the ${formatBytes(DEFAULT_STATE_BLOAT_WARN_BYTES)} state-bloat threshold — inspect and prune retention-managed files manually`;
  if (prunableCount === 0) {
    return `Cache directory is retention-managed (${stateBloatHint})`;
  }
  return `Pruning ${prunableCount} non-retention cache director${prunableCount === 1 ? 'y' : 'ies'} (${formatBytes(prunableBytes)}) would leave ${formatBytes(remainingBytes)} in retention-managed directory(ies) above the ${formatBytes(thresholdBytes)} warning threshold (${stateBloatHint})`;
}

function planCacheBloatFix(item, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const target = item?.harness || item?.pruneTarget?.harness || null;
  const cacheDirs = item?.cacheDirs || item?.pruneTarget?.cacheDirs || target?.cacheDirs || [];
  const canPrune = Boolean(item?.pruneTarget?.canPrune && cacheDirs.length > 0);
  const base = {
    kind: 'cache-bloat',
    key: item?.key || `cache-bloat:${target?.id || 'unknown'}`,
    title: item?.title || 'Prune harness cache',
    fixTier: canPrune ? FIX_TIERS.SAFE_AUTO : FIX_TIERS.MANUAL_GUIDED,
    targetPath: cacheDirs[0] || item?.path || null,
    cacheDirs,
    item,
  };
  if (!canPrune || !target) {
    return {
      ...base,
      fixTier: FIX_TIERS.MANUAL_GUIDED,
      ok: true,
      status: 'skipped',
      estimatedBytes: 0,
      reason: 'Large data footprint is not auto-prunable; inspect manually before removing session/config data',
    };
  }
  const thresholdBytes =
    Number.isFinite(Number(item?.thresholdBytes)) && Number(item.thresholdBytes) > 0
      ? Number(item.thresholdBytes)
      : Number.isFinite(Number(item?.pruneTarget?.thresholdBytes)) && Number(item.pruneTarget.thresholdBytes) > 0
        ? Number(item.pruneTarget.thresholdBytes)
        : Number.isFinite(Number(opts.cacheThresholdBytes)) && Number(opts.cacheThresholdBytes) > 0
          ? Number(opts.cacheThresholdBytes)
          : DEFAULT_CACHE_BLOAT_BYTES;
  const rawCacheBytes =
    item?.pruneTarget?.cacheBytes !== undefined
      ? item.pruneTarget.cacheBytes
      : target?.cacheBytes !== undefined
        ? target.cacheBytes
        : item?.cacheBytes !== undefined
          ? item.cacheBytes
          : item?.sizeBytes;
  const measuredCacheBytes = rawCacheBytes === null || rawCacheBytes === undefined ? 0 : Number(rawCacheBytes);
  const isUnmeasuredOrBelowCacheThreshold = Boolean(
    item?.footprintUnscanned ||
    item?.pruneTarget?.footprintUnscanned ||
    !(Number.isFinite(measuredCacheBytes) && measuredCacheBytes > thresholdBytes)
  );
  const homeDir = path.resolve(opts.homeDir || os.homedir());
  const localAppData = process.env.LOCALAPPDATA ? path.resolve(process.env.LOCALAPPDATA) : null;
  const safeCacheDirs = [];
  const cacheDirChecks = [];
  const excludedRetentionDirs = [];

  for (const dir of cacheDirs) {
    const resolved = path.resolve(dir);
    // Exclude retention-managed state dirs (~/.claude/debug, ~/.claude/file-history, ~/.gemini/tmp)
    // so Tier 1 safe-auto never wipes recent logs/history that Tier 2 state-bloat retention promises to keep
    if (isRetentionManagedStateDir(resolved, homeDir, platform)) {
      excludedRetentionDirs.push(resolved);
      continue;
    }
    const anchor = localAppData && isPathInsideDir(resolved, localAppData, platform) ? localAppData : homeDir;
    const check = verifyNoSymlinkedAncestors(anchor, resolved, 'cache directory', platform);
    if (!check.ok) {
      return { ...base, ok: false, status: 'failed', error: check.error };
    }
    const lst = lstatSafe(resolved);
    if (!lst || lst.isSymbolicLink() || !lst.isDirectory()) {
      return { ...base, ok: false, status: 'failed', error: `Cache directory is not a regular directory (${resolved})` };
    }
    safeCacheDirs.push(resolved);
    cacheDirChecks.push({ dir: resolved, anchor, realDir: check.realDir, dev: lst.dev, ino: lst.ino });
  }

  const analysis = analyzeCacheBloatItem(item, {
    ...opts,
    platform,
    homeDir,
    measureOnDisk: true,
  });
  const prunableBytes = safeCacheDirs.reduce((sum, d) => sum + measureDirBytesBounded(d).bytes, 0);
  const diagnosedTotalBytes = Number(item?.sizeBytes || target.cacheBytes || 0);
  const excludedBytes = excludedRetentionDirs.reduce((sum, d) => sum + measureDirBytesBounded(d).bytes, 0);
  const remainingBytes =
    excludedRetentionDirs.length > 0
      ? Math.max(excludedBytes, Math.max(0, diagnosedTotalBytes - prunableBytes))
      : 0;

  if (safeCacheDirs.length === 0) {
    return {
      ...base,
      fixTier: FIX_TIERS.MANUAL_GUIDED,
      ok: true,
      status: 'skipped',
      cacheDirs: [],
      estimatedBytes: 0,
      excludedBytes: remainingBytes,
      reason:
        excludedRetentionDirs.length > 0
          ? buildRetentionManagedCacheSkipReason(0, 0, remainingBytes, analysis.thresholdBytes)
          : 'No eligible cache directories to prune',
    };
  }

  if (isUnmeasuredOrBelowCacheThreshold) {
    return {
      ...base,
      fixTier: FIX_TIERS.MANUAL_GUIDED,
      ok: true,
      status: 'skipped',
      cacheDirs: safeCacheDirs,
      estimatedBytes: 0,
      reason: 'Measured cache size does not exceed the bloat threshold (data size or capped footprint requires manual review); use the manual Clear Cache action if needed',
    };
  }

  if (excludedRetentionDirs.length > 0 && (prunableBytes === 0 || remainingBytes > analysis.thresholdBytes)) {
    return {
      ...base,
      fixTier: FIX_TIERS.MANUAL_GUIDED,
      ok: true,
      status: 'skipped',
      cacheDirs: safeCacheDirs,
      estimatedBytes: prunableBytes,
      excludedBytes: remainingBytes,
      reason: buildRetentionManagedCacheSkipReason(
        safeCacheDirs.length,
        prunableBytes,
        remainingBytes,
        analysis.thresholdBytes
      ),
    };
  }

  return {
    ...base,
    fixTier: FIX_TIERS.SAFE_AUTO,
    ok: true,
    status: 'planned',
    cacheDirs: safeCacheDirs,
    cacheDirChecks,
    estimatedBytes: prunableBytes,
    summary: `Prune ${safeCacheDirs.length} cache director${safeCacheDirs.length === 1 ? 'y' : 'ies'} (${formatBytes(prunableBytes)})`,
    previewLines: [
      `Harness: ${target.name || target.id}`,
      `Size:    ${formatBytes(prunableBytes)}`,
      ...safeCacheDirs.slice(0, 4).map((d) => `Dir:     ${d}`),
      ...(excludedRetentionDirs.length > 0
        ? [`Note:    Excluded ${excludedRetentionDirs.length} retention-managed dir(s) (${formatBytes(excludedBytes)} untouched)`]
        : []),
    ],
  };
}

async function applyCacheBloatFix(plan, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const target = plan.item?.harness || plan.item?.pruneTarget?.harness;
  const checks = Array.isArray(plan.cacheDirChecks) ? plan.cacheDirChecks : [];
  for (const rec of checks) {
    const anc = verifyNoSymlinkedAncestors(rec.anchor, rec.dir, 'cache directory', platform);
    if (!anc.ok) {
      return { ...plan, ok: false, status: 'failed', error: `Aborted: ${anc.error}` };
    }
    if (normalizeFsPath(anc.realDir) !== normalizeFsPath(rec.realDir)) {
      return { ...plan, ok: false, status: 'failed', error: `Aborted: cache directory realpath changed since planning (${rec.dir})` };
    }
    const lst = lstatSafe(rec.dir);
    if (!lst || lst.isSymbolicLink() || !lst.isDirectory()) {
      return { ...plan, ok: false, status: 'failed', error: `Aborted: cache directory replaced or removed (${rec.dir})` };
    }
    if (rec.ino !== 0 && (lst.ino !== rec.ino || lst.dev !== rec.dev)) {
      return { ...plan, ok: false, status: 'failed', error: `Aborted: cache directory identity changed since planning (${rec.dir})` };
    }
  }
  let pruneFn = opts.pruneHarnessCache;
  if (typeof pruneFn !== 'function') {
    const sessionsMod = await loadLazyMod('sessions', SESSIONS_MOD_URL);
    pruneFn = sessionsMod.pruneHarnessCache;
  }
  const res = pruneFn({ ...target, cacheDirs: plan.cacheDirs });
  if (res?.errors?.length) {
    return { ...plan, ok: false, status: 'failed', error: res.errors.map((e) => e.error || e.path).join('; ') };
  }
  return {
    ...plan,
    ok: true,
    status: 'applied',
    freedBytes: Number(res?.freedBytes || 0),
    message: `Cleared ${res?.removedCount || 0} cache item(s), freed ${formatBytes(res?.freedBytes || 0)}`,
  };
}

function planRepairFix(item) {
  const h = item?.harness;
  const base = {
    kind: 'repair',
    key: item?.key || `repair:${h?.id || 'unknown'}`,
    title: item?.title || 'Repair harness',
    fixTier: FIX_TIERS.SAFE_AUTO,
    targetPath: h?.activePath || item?.path || null,
    item,
  };
  if (!h?.repairAction?.cmd) {
    return { ...base, ok: true, status: 'skipped', reason: 'Harness has no automated repair command configured' };
  }
  return {
    ...base,
    ok: true,
    status: 'planned',
    commandLabel: h.repairAction.label || h.repairAction.cmd,
    summary: `Run ${h.repairAction.label || h.repairAction.cmd} for ${h.name || h.id}`,
    previewLines: [
      `Harness: ${h.name || h.id}`,
      `Command: ${h.repairAction.label || h.repairAction.cmd}`,
      ...(h.doctorAction ? [`Verify:  ${h.doctorAction.label}`] : []),
    ],
  };
}

async function applyRepairFix(plan, opts = {}) {
  let repairFn = opts.repairHostHarness;
  if (typeof repairFn !== 'function') {
    const updaterMod = await loadLazyMod('updater', UPDATER_MOD_URL);
    const { harnessBackupTargetsAsync, withPreMutationSnapshot } = await loadLazyMod('autoBackup', AUTO_BACKUP_MOD_URL);
    repairFn = withPreMutationSnapshot('repair', (h) => harnessBackupTargetsAsync([h?.id]), updaterMod.repairHostHarness, {
      onWarn: (message) => opts.onLine?.(message, true),
    });
  }
  const res = await repairFn(plan.item.harness, opts.onLine || (() => {}), {
    runDoctorAfter: true,
    signal: opts.signal,
    ...(opts.batches?.repair ? { mutationBatch: opts.batches.repair } : {}),
  });
  if (!res?.ok) {
    return { ...plan, ok: false, status: 'failed', error: res?.error || `Repair exited with code ${res?.code ?? 1}` };
  }
  return {
    ...plan,
    ok: true,
    status: 'applied',
    message: `Repaired ${plan.item.harness.name || plan.item.harness.id}`,
  };
}

// ═════════════════════════════════════════════════════════════════════════════
// Tier 2 Fixer 1: mcp-windows (JSON/JSONC bare npx + Codex TOML backslashes)
// ═════════════════════════════════════════════════════════════════════════════

const TOML_WIN_PATH_PREFIX_RE = /(?:[A-Za-z]:\\|%[A-Za-z0-9_]+%\\)/;

function isTomlStringTerminatorAt(src, quoteEndIdx) {
  let k = quoteEndIdx + 1;
  while (k < src.length && (src[k] === ' ' || src[k] === '\t')) k++;
  if (k >= src.length) return true;
  const nxt = src[k];
  return nxt === '\n' || nxt === '\r' || nxt === '#' || nxt === ',' || nxt === ']' || nxt === '}';
}

function hasUnescapedNonQuoteBackslash(content) {
  let k = 0;
  while (k < content.length) {
    if (content[k] !== '\\') {
      k++;
      continue;
    }
    if (k + 1 < content.length && (content[k + 1] === '\\' || content[k + 1] === '"')) {
      k += 2;
      continue;
    }
    return true;
  }
  return false;
}

/**
 * Escape unescaped Windows backslashes inside double-quoted TOML basic strings (`"..."` / `"""..."""`)
 * that actually contain a Windows drive/env path with at least one unescaped backslash (including paths
 * with an already-escaped prefix like `"C:\\Users\bad\path"`), without touching single-quoted literal strings,
 * comments, normal escape sequences in non-path strings, or already-escaped `\\`.
 *
 * @param {string} rawText
 * @returns {{ changed: boolean, text: string, replacements: number }}
 */
export function escapeUnescapedWindowsBackslashesInToml(rawText) {
  const src = String(rawText || '');
  let out = '';
  let i = 0;
  let replacements = 0;

  const escapePathBasicContent = (content) => {
    // Only touch strings that contain a Windows drive/env path AND an unescaped backslash
    if (!TOML_WIN_PATH_PREFIX_RE.test(content) || !hasUnescapedNonQuoteBackslash(content)) return content;
    let res = '';
    let k = 0;
    while (k < content.length) {
      if (content[k] !== '\\') {
        res += content[k++];
        continue;
      }
      if (k + 1 < content.length && content[k + 1] === '\\') {
        res += '\\\\';
        k += 2;
        continue;
      }
      if (k + 1 < content.length && content[k + 1] === '"') {
        res += '\\"';
        k += 2;
        continue;
      }
      res += '\\\\';
      replacements++;
      k++;
    }
    return res;
  };

  while (i < src.length) {
    const ch = src[i];

    if (ch === '#') {
      const nl = src.indexOf('\n', i);
      if (nl === -1) {
        out += src.slice(i);
        break;
      }
      out += src.slice(i, nl + 1);
      i = nl + 1;
      continue;
    }

    if (ch === "'") {
      if (src.startsWith("'''", i)) {
        const end = src.indexOf("'''", i + 3);
        if (end === -1) {
          out += src.slice(i);
          break;
        }
        out += src.slice(i, end + 3);
        i = end + 3;
      } else {
        const end = src.indexOf("'", i + 1);
        if (end === -1) {
          out += src.slice(i);
          break;
        }
        out += src.slice(i, end + 1);
        i = end + 1;
      }
      continue;
    }

    if (ch === '"') {
      if (src.startsWith('"""', i)) {
        let j = i + 3;
        while (j < src.length) {
          if (src[j] === '\\' && j + 1 < src.length) {
            if (
              src.startsWith('"""', j + 1) &&
              TOML_WIN_PATH_PREFIX_RE.test(src.slice(i + 3, j + 1)) &&
              isTomlStringTerminatorAt(src, j + 3)
            ) {
              j += 1;
              break;
            }
            j += 2;
            continue;
          }
          if (src.startsWith('"""', j)) break;
          j++;
        }
        if (j >= src.length) {
          out += src.slice(i);
          break;
        }
        const content = src.slice(i + 3, j);
        out += '"""' + escapePathBasicContent(content) + '"""';
        i = j + 3;
        continue;
      }

      let j = i + 1;
      while (j < src.length && src[j] !== '\n' && src[j] !== '\r') {
        if (src[j] === '\\' && j + 1 < src.length && src[j + 1] !== '\n' && src[j + 1] !== '\r') {
          if (src[j + 1] === '\\') {
            j += 2;
            continue;
          }
          if (src[j + 1] === '"') {
            // A trailing Windows path backslash before the closing quote (e.g. "C:\work\", "--flag")
            // terminates the string rather than escaping the quote when followed by TOML delimiters/EOL (#342).
            if (
              TOML_WIN_PATH_PREFIX_RE.test(src.slice(i + 1, j + 1)) &&
              isTomlStringTerminatorAt(src, j + 1)
            ) {
              j += 1;
              break;
            }
            j += 2;
            continue;
          }
        }
        if (src[j] === '"') break;
        j++;
      }
      if (j >= src.length || src[j] !== '"') {
        out += src.slice(i, j);
        i = j;
        continue;
      }
      const content = src.slice(i + 1, j);
      out += '"' + escapePathBasicContent(content) + '"';
      i = j + 1;
      continue;
    }

    out += ch;
    i++;
  }

  return { changed: replacements > 0 && out !== src, text: out, replacements };
}

function hasUnsafeWinCmdArgs(args) {
  if (!Array.isArray(args)) return false;
  for (const a of args) {
    if (typeof a !== 'string') return true;
    if (WIN_CMD_META_RE.test(a)) return true;
  }
  return false;
}

/**
 * Minimal token-aware JSON/JSONC AST parser recording exact source spans `{ start, end }`.
 * Handles `//` and `/* *\/` comments and trailing commas WITHOUT ever mutating quoted strings!
 *
 * @param {string} src
 */
function parseJsoncWithSpans(src) {
  const len = src.length;
  let i = len > 0 && src.charCodeAt(0) === 0xfeff ? 1 : 0;

  const skipWsAndComments = () => {
    while (i < len) {
      const ch = src[i];
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
        i++;
        continue;
      }
      if (ch === '/' && src[i + 1] === '/') {
        i += 2;
        while (i < len && src[i] !== '\n') i++;
        continue;
      }
      if (ch === '/' && src[i + 1] === '*') {
        i += 2;
        while (i < len && !(src[i] === '*' && src[i + 1] === '/')) i++;
        if (i >= len) throw new Error('Unterminated block comment');
        i += 2;
        continue;
      }
      break;
    }
  };

  const parseString = () => {
    const start = i;
    i++; // opening "
    while (i < len) {
      const ch = src[i];
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '"') {
        const end = i + 1;
        i = end;
        return { type: 'string', value: JSON.parse(src.slice(start, end)), start, end };
      }
      i++;
    }
    throw new Error('Unterminated string literal');
  };

  const parseValue = () => {
    skipWsAndComments();
    if (i >= len) throw new Error('Unexpected end of JSON/JSONC');
    const ch = src[i];
    if (ch === '{') return parseObject();
    if (ch === '[') return parseArray();
    if (ch === '"') return parseString();
    const start = i;
    if (src.startsWith('true', i)) {
      i += 4;
      return { type: 'boolean', value: true, start, end: i };
    }
    if (src.startsWith('false', i)) {
      i += 5;
      return { type: 'boolean', value: false, start, end: i };
    }
    if (src.startsWith('null', i)) {
      i += 4;
      return { type: 'null', value: null, start, end: i };
    }
    const numMatch = src.slice(i).match(/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/);
    if (numMatch) {
      i += numMatch[0].length;
      return { type: 'number', value: Number(numMatch[0]), start, end: i };
    }
    throw new Error(`Unexpected token "${ch}" at offset ${i}`);
  };

  const parseArray = () => {
    const start = i;
    i++; // [
    const items = [];
    skipWsAndComments();
    while (i < len && src[i] !== ']') {
      items.push(parseValue());
      skipWsAndComments();
      if (src[i] === ',') {
        i++;
        skipWsAndComments();
      } else {
        break;
      }
    }
    if (src[i] !== ']') throw new Error(`Expected ']' at offset ${i}`);
    const end = i + 1;
    i = end;
    return { type: 'array', items, start, end };
  };

  const parseObject = () => {
    const start = i;
    i++; // {
    const props = [];
    skipWsAndComments();
    while (i < len && src[i] !== '}') {
      if (src[i] !== '"') throw new Error(`Expected string key at offset ${i}`);
      const keyNode = parseString();
      skipWsAndComments();
      if (src[i] !== ':') throw new Error(`Expected ':' at offset ${i}`);
      i++;
      const valNode = parseValue();
      props.push({ key: keyNode.value, keyNode, valNode });
      skipWsAndComments();
      if (src[i] === ',') {
        i++;
        skipWsAndComments();
      } else {
        break;
      }
    }
    if (src[i] !== '}') throw new Error(`Expected '}' at offset ${i}`);
    const end = i + 1;
    i = end;
    return { type: 'object', props, start, end };
  };

  const root = parseValue();
  skipWsAndComments();
  if (i < len) throw new Error(`Trailing token at offset ${i}`);
  return root;
}

function astToPlain(node) {
  if (!node) return undefined;
  if (node.type === 'array') return node.items.map(astToPlain);
  if (node.type === 'object') {
    const o = {};
    for (const p of node.props) o[p.key] = astToPlain(p.valNode);
    return o;
  }
  return node.value;
}

function findProp(objNode, keyName) {
  if (!objNode || objNode.type !== 'object') return null;
  return objNode.props.find((p) => p.key === keyName) || null;
}

function getLineIndentAt(src, offset) {
  const nl = src.lastIndexOf('\n', Math.max(0, offset - 1));
  const lineStart = nl === -1 ? 0 : nl + 1;
  const m = src.slice(lineStart, offset).match(/^([ \t]*)/);
  return m ? m[1] : '';
}

/**
 * Rewrite bare Windows `npx` (or `uvx`) MCP commands in JSON / JSONC config text using
 * token-aware span patches that preserve ALL comments, untouched string literals, and sibling formatting.
 * Scopes strictly to the diagnosed container & server, skips disabled entries, and refuses args with cmd metacharacters.
 *
 * @param {string} rawText
 * @param {{ serverName?: string, projectPath?: string, runner?: string }} [opts]
 * @returns {{ changed: boolean, text: string, updatedServers: string[], skippedUnsafeArgs?: string[], error?: string }}
 */
export function rewriteBareWinMcpInJsonText(rawText, opts = {}) {
  const src = String(rawText || '');
  const targetName = typeof opts.serverName === 'string' && opts.serverName.trim() ? opts.serverName.trim() : null;
  const targetProject = typeof opts.projectPath === 'string' && opts.projectPath.trim() ? opts.projectPath.trim() : null;
  const runnerFilter =
    typeof opts.runner === 'string' && /^(?:npx|uvx)$/i.test(opts.runner.trim()) ? opts.runner.trim().toLowerCase() : null;
  const runnerRe = runnerFilter ? new RegExp(`^${runnerFilter}$`, 'i') : /^(?:npx|uvx)$/i;

  let root;
  try {
    root = parseJsoncWithSpans(src);
  } catch (err) {
    return { changed: false, text: src, updatedServers: [], error: `Unable to parse JSON/JSONC: ${err?.message || err}` };
  }
  if (!root || root.type !== 'object') {
    return { changed: false, text: src, updatedServers: [] };
  }

  /** @type {Array<{ start: number, end: number, text: string }>} */
  const edits = [];
  const updatedServers = [];
  const skippedUnsafeArgs = [];
  const duplicateKeyServers = [];
  const eol = src.includes('\r\n') ? '\r\n' : '\n';

  const processServerProp = (srvProp) => {
    const srvNode = srvProp.valNode;
    if (!srvNode || srvNode.type !== 'object') return;
    const disabledProp = findProp(srvNode, 'disabled');
    if (disabledProp?.valNode?.value === true) return;
    const enabledProp = findProp(srvNode, 'enabled');
    if (enabledProp?.valNode?.value === false) return;

    const cmdProps = srvNode.props.filter((p) => p.key === 'command');
    const argsProps = srvNode.props.filter((p) => p.key === 'args');
    if (cmdProps.length > 1 || argsProps.length > 1) {
      duplicateKeyServers.push(srvProp.key);
      return;
    }

    const cmdProp = cmdProps[0] || null;
    if (!cmdProp) return;

    // OpenCode array command: ["npx", "-y", "..."] — patch ONLY element[0] span so internal comments & trailing commas survive!
    if (cmdProp.valNode.type === 'array' && cmdProp.valNode.items.length > 0) {
      const first = cmdProp.valNode.items[0];
      if (first.type !== 'string' || !runnerRe.test(first.value.trim())) return;
      const runner = first.value.trim().toLowerCase();
      const rest = cmdProp.valNode.items.slice(1).map(astToPlain);
      if (hasUnsafeWinCmdArgs(rest)) {
        skippedUnsafeArgs.push(srvProp.key);
        return;
      }
      edits.push({
        start: first.start,
        end: first.end,
        text: `"cmd", "/c", ${JSON.stringify(runner)}`,
      });
      updatedServers.push(srvProp.key);
      return;
    }

    // Standard string command + optional args array — insert prefix at `[` offset so internal comments survive!
    if (cmdProp.valNode.type === 'string' && runnerRe.test(cmdProp.valNode.value.trim())) {
      const runner = cmdProp.valNode.value.trim().toLowerCase();
      const argsProp = findProp(srvNode, 'args');
      const prevArgs = argsProp?.valNode?.type === 'array' ? astToPlain(argsProp.valNode) : [];
      if (argsProp && argsProp.valNode.type !== 'array') return;
      if (hasUnsafeWinCmdArgs(prevArgs)) {
        skippedUnsafeArgs.push(srvProp.key);
        return;
      }

      edits.push({
        start: cmdProp.valNode.start,
        end: cmdProp.valNode.end,
        text: '"cmd"',
      });

      if (argsProp) {
        const arrNode = argsProp.valNode;
        const hasItems = arrNode.items.length > 0;
        const insertOffset = arrNode.start + 1;
        const prefixText = hasItems
          ? `"/c", ${JSON.stringify(runner)}, `
          : `"/c", ${JSON.stringify(runner)}`;
        edits.push({
          start: insertOffset,
          end: insertOffset,
          text: prefixText,
        });
      } else {
        const propIndent = getLineIndentAt(src, cmdProp.keyNode.start);
        edits.push({
          start: cmdProp.valNode.end,
          end: cmdProp.valNode.end,
          text: `,${eol}${propIndent}"args": ["/c", ${JSON.stringify(runner)}]`,
        });
      }
      updatedServers.push(srvProp.key);
    }
  };

  const visitContainerNode = (containerNode) => {
    if (!containerNode || containerNode.type !== 'object') return false;
    for (const srvProp of containerNode.props) {
      if (targetName && srvProp.key !== targetName) continue;
      processServerProp(srvProp);
    }
    return true;
  };

  // Match `extractMcpRecordsFromJsonObj` precedence: mcpServers -> mcp_servers -> mcp (first present container ONLY!)
  const pickFirstContainer = (parentObj) =>
    findProp(parentObj, 'mcpServers')?.valNode ||
    findProp(parentObj, 'mcp_servers')?.valNode ||
    findProp(parentObj, 'mcp')?.valNode ||
    null;

  if (targetProject) {
    const projectsProp = findProp(root, 'projects');
    if (projectsProp?.valNode?.type === 'object') {
      const normTargetProj = normalizeFsPath(targetProject);
      const matchedProj = projectsProp.valNode.props.find(
        (p) => p.key === targetProject || normalizeFsPath(p.key) === normTargetProj
      );
      if (matchedProj?.valNode?.type === 'object') {
        visitContainerNode(pickFirstContainer(matchedProj.valNode));
      }
    }
  } else {
    visitContainerNode(pickFirstContainer(root));
  }

  if (duplicateKeyServers.length > 0) {
    return {
      changed: false,
      text: src,
      updatedServers: [],
      error: `Duplicate command/args key detected in MCP server(s): ${duplicateKeyServers.join(', ')}`,
    };
  }

  if (edits.length === 0) {
    return {
      changed: false,
      text: src,
      updatedServers: [],
      ...(skippedUnsafeArgs.length > 0 ? { skippedUnsafeArgs } : {}),
    };
  }

  // Apply non-overlapping span edits from back to front so offsets stay exact
  edits.sort((a, b) => b.start - a.start);
  let nextText = src;
  for (const ed of edits) {
    nextText = nextText.slice(0, ed.start) + ed.text + nextText.slice(ed.end);
  }

  // Validate result parses cleanly as JSON/JSONC before returning
  try {
    parseJsoncWithSpans(nextText);
  } catch (err) {
    return { changed: false, text: src, updatedServers: [], error: `Rewritten JSON/JSONC failed validation: ${err?.message || err}` };
  }

  return {
    changed: nextText !== src,
    text: nextText,
    updatedServers,
    ...(skippedUnsafeArgs.length > 0 ? { skippedUnsafeArgs } : {}),
  };
}

/**
 * Rewrite bare `command = "npx"` inside `[mcp_servers.<name>]` in Codex TOML.
 * Handles `args` appearing BEFORE or AFTER `command` AND multiline `args = [...]` arrays,
 * never inserting duplicate `args` keys and refusing args containing Windows cmd metacharacters.
 *
 * @param {string} rawText
 * @param {{ serverName?: string, runner?: string }} [opts]
 * @returns {{ changed: boolean, text: string, skippedUnsafeArgs?: string[], error?: string }}
 */
/**
 * Decode a single TOML basic string (`"..."`) with full TOML escape semantics (`\uXXXX`, `\UXXXXXXXX`, `\b`, `\t`, `\n`, `\f`, `\r`, `\"`, `\\`).
 * Returns `null` on invalid escape sequence.
 */
function decodeTomlBasicString(inner) {
  let out = '';
  let i = 0;
  while (i < inner.length) {
    if (inner[i] !== '\\') {
      out += inner[i++];
      continue;
    }
    if (i + 1 >= inner.length) return null;
    const nxt = inner[i + 1];
    if (nxt === 'b') { out += '\b'; i += 2; continue; }
    if (nxt === 't') { out += '\t'; i += 2; continue; }
    if (nxt === 'n') { out += '\n'; i += 2; continue; }
    if (nxt === 'f') { out += '\f'; i += 2; continue; }
    if (nxt === 'r') { out += '\r'; i += 2; continue; }
    if (nxt === '"') { out += '"'; i += 2; continue; }
    if (nxt === '\\') { out += '\\'; i += 2; continue; }
    if (nxt === 'u') {
      const hex = inner.slice(i + 2, i + 6);
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
      out += String.fromCodePoint(parseInt(hex, 16));
      i += 6;
      continue;
    }
    if (nxt === 'U') {
      const hex = inner.slice(i + 2, i + 10);
      if (!/^[0-9a-fA-F]{8}$/.test(hex)) return null;
      const cp = parseInt(hex, 16);
      if (cp > 0x10ffff) return null;
      out += String.fromCodePoint(cp);
      i += 10;
      continue;
    }
    return null;
  }
  return out;
}

/**
 * Decode a TOML array of string literals (`"..."`, `'...'`), respecting comments and trailing commas.
 * Returns `{ ok: true, values: string[] }` or `{ ok: false }` if any element is non-string or invalid.
 */
function decodeTomlStringArray(innerRaw) {
  const values = [];
  let i = 0;
  const len = innerRaw.length;
  const skipWs = () => {
    while (i < len) {
      const ch = innerRaw[i];
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') { i++; continue; }
      if (ch === '#') {
        while (i < len && innerRaw[i] !== '\n') i++;
        continue;
      }
      break;
    }
  };
  skipWs();
  while (i < len) {
    const ch = innerRaw[i];
    if (ch === '"') {
      if (innerRaw.startsWith('"""', i)) return { ok: false };
      let j = i + 1;
      while (j < len) {
        if (innerRaw[j] === '\\') { j += 2; continue; }
        if (innerRaw[j] === '"') break;
        j++;
      }
      if (j >= len || innerRaw[j] !== '"') return { ok: false };
      const decoded = decodeTomlBasicString(innerRaw.slice(i + 1, j));
      if (decoded === null) return { ok: false };
      values.push(decoded);
      i = j + 1;
    } else if (ch === "'") {
      if (innerRaw.startsWith("'''", i)) return { ok: false };
      const j = innerRaw.indexOf("'", i + 1);
      if (j === -1) return { ok: false };
      values.push(innerRaw.slice(i + 1, j));
      i = j + 1;
    } else {
      return { ok: false };
    }
    skipWs();
    if (i < len) {
      if (innerRaw[i] === ',') {
        i++;
        skipWs();
      } else {
        return { ok: false };
      }
    }
  }
  return { ok: true, values };
}

function parseTomlHeaderMcpServer(headerStr) {
  const trimmed = headerStr.trim();
  if (!trimmed.startsWith('mcp_servers.')) return null;
  const rest = trimmed.slice('mcp_servers.'.length).trim();
  if (!rest) return null;
  // Quoted server name (may contain dots, e.g. [mcp_servers."my.srv"])
  if (rest.startsWith('"') && rest.endsWith('"') && rest.length >= 2) {
    const inner = rest.slice(1, -1);
    const decoded = decodeTomlBasicString(inner);
    return decoded && !inner.includes('"') ? decoded : null;
  }
  if (rest.startsWith("'") && rest.endsWith("'") && rest.length >= 2) {
    const inner = rest.slice(1, -1);
    return inner && !inner.includes("'") ? inner : null;
  }
  // Bare single segment (exclude sub-tables like mcp_servers.demo.env)
  if (/^[A-Za-z0-9_-]+$/.test(rest)) return rest;
  return null;
}

function decodeTomlKeyToken(rawKey) {
  const t = rawKey.trim();
  if (t.startsWith('"') && t.endsWith('"') && t.length >= 2) {
    return decodeTomlBasicString(t.slice(1, -1));
  }
  if (t.startsWith("'") && t.endsWith("'") && t.length >= 2) {
    return t.slice(1, -1);
  }
  return t;
}

function advanceTomlMultilineState(ln, curDelim) {
  let delim = curDelim;
  let c = 0;
  let inSingleLineStr = null;
  while (c < ln.length) {
    if (delim) {
      if (delim === '"""' && ln[c] === '\\') { c += 2; continue; }
      if (ln.startsWith(delim, c)) {
        delim = null;
        c += 3;
        continue;
      }
      c++;
      continue;
    }
    if (inSingleLineStr) {
      if (inSingleLineStr === '"' && ln[c] === '\\') { c += 2; continue; }
      if (ln[c] === inSingleLineStr) inSingleLineStr = null;
      c++;
      continue;
    }
    if (ln[c] === '#') break;
    if (ln.startsWith('"""', c)) { delim = '"""'; c += 3; continue; }
    if (ln.startsWith("'''", c)) { delim = "'''"; c += 3; continue; }
    if (ln[c] === '"' || ln[c] === "'") { inSingleLineStr = ln[c]; c++; continue; }
    c++;
  }
  return delim;
}

/**
 * Rewrite bare `command = "npx"` inside `[mcp_servers.<name>]` in Codex TOML.
 * - Tracks multiline string state (`"""`/`'''`) so headers inside strings are NEVER mistaken for tables
 * - Supports quoted server names containing dots (`[mcp_servers."my.srv"]`) and quoted keys (`"args"`, `'command'`)
 * - Decodes TOML string escapes before validating Windows cmd metacharacters
 * - Inserts `"/c", "<runner>"` immediately after `[` (correct order even for `args = ["-y",\n "pkg"]`)
 *
 * @param {string} rawText
 * @param {{ serverName?: string, runner?: string }} [opts]
 * @returns {{ changed: boolean, text: string, skippedUnsafeArgs?: string[], error?: string }}
 */
export function rewriteBareWinMcpInTomlText(rawText, opts = {}) {
  const src = String(rawText || '');
  const eol = src.includes('\r\n') ? '\r\n' : '\n';
  const lines = src.split(/\r?\n/);
  const targetName = typeof opts.serverName === 'string' && opts.serverName.trim() ? opts.serverName.trim() : null;
  const runnerFilter =
    typeof opts.runner === 'string' && /^(?:npx|uvx)$/i.test(opts.runner.trim()) ? opts.runner.trim().toLowerCase() : null;
  const runnerRe = runnerFilter ? new RegExp(`^${runnerFilter}$`, 'i') : /^(?:npx|uvx)$/i;

  // Partition into table sections while respecting multiline TOML string boundaries (""" / ''')
  const sections = [];
  let curStart = 0;
  let curServer = null;
  let multilineDelim = null;

  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    if (!multilineDelim) {
      const trimmed = ln.trim();
      // Array-of-tables headers [[...]] end any open [mcp_servers.<name>] section
      if (/^\[\[[^\]]+\]\]\s*(?:#.*)?$/.test(trimmed)) {
        if (curServer !== null) sections.push({ server: curServer, start: curStart, end: i });
        curServer = null;
        curStart = i + 1;
        continue;
      }
      const secMatch = trimmed.match(/^\[([^\]]+)\]\s*(?:#.*)?$/);
      if (secMatch) {
        if (curServer !== null) sections.push({ server: curServer, start: curStart, end: i });
        curServer = parseTomlHeaderMcpServer(secMatch[1]);
        curStart = i + 1;
        continue;
      }
    }
    multilineDelim = advanceTomlMultilineState(ln, multilineDelim);
  }
  if (curServer !== null) sections.push({ server: curServer, start: curStart, end: lines.length });

  let changed = false;
  const skippedUnsafeArgs = [];

  for (let s = sections.length - 1; s >= 0; s--) {
    const sec = sections[s];
    if (targetName && sec.server !== targetName) continue;

    let cmdLineIdx = -1;
    let cmdCount = 0;
    let cmdPrefix = '';
    let cmdSuffix = '';
    let foundRunner = null;
    let argsStartIdx = -1;
    let argsEndIdx = -1;
    let argsCount = 0;
    let argsOpenCol = -1;
    let secMultilineDelim = null;

    for (let idx = sec.start; idx < sec.end; idx++) {
      const line = lines[idx];
      if (secMultilineDelim) {
        secMultilineDelim = advanceTomlMultilineState(line, secMultilineDelim);
        continue;
      }
      const kv = line.match(/^(\s*(?:"(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+)\s*=\s*)(.*)$/);
      if (!kv) {
        secMultilineDelim = advanceTomlMultilineState(line, secMultilineDelim);
        continue;
      }
      const rawKeyMatch = kv[1].match(/^\s*("(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+)/);
      if (!rawKeyMatch) {
        secMultilineDelim = advanceTomlMultilineState(line, secMultilineDelim);
        continue;
      }
      const keyName = decodeTomlKeyToken(rawKeyMatch[1]);

      if (keyName === 'command') {
        cmdCount++;
        const valMatch = kv[2].match(/^("(?:[^"\\]|\\.)*"|'[^']*')(\s*(?:#.*)?)$/);
        if (valMatch && cmdLineIdx === -1) {
          const decodedCmd = decodeTomlKeyToken(valMatch[1]);
          if (decodedCmd && runnerRe.test(decodedCmd.trim())) {
            cmdLineIdx = idx;
            cmdPrefix = kv[1];
            cmdSuffix = valMatch[2];
            foundRunner = decodedCmd.trim().toLowerCase();
          }
        }
        secMultilineDelim = advanceTomlMultilineState(line, secMultilineDelim);
      } else if (keyName === 'args') {
        argsCount++;
        if (argsStartIdx === -1) {
          const rhsTrim = kv[2].trimStart();
          if (!rhsTrim.startsWith('[')) {
            return { changed: false, text: src, error: 'Unsupported non-array args value in TOML' };
          }
          const openCol = kv[1].length + (kv[2].length - rhsTrim.length);
          argsStartIdx = idx;
          argsOpenCol = openCol;
          let depth = 0;
          let inStr = null;
          let closeIdx = -1;
          for (let j = idx; j < sec.end; j++) {
            const ln = lines[j];
            for (let c = j === idx ? openCol : 0; c < ln.length; c++) {
              const ch = ln[c];
              if (inStr) {
                if (inStr === '"' && ch === '\\') { c++; continue; }
                if (ch === inStr) inStr = null;
                continue;
              }
              if (ch === '#') break;
              if (ch === '"' || ch === "'") { inStr = ch; continue; }
              if (ch === '[') depth++;
              else if (ch === ']') {
                depth--;
                if (depth === 0) {
                  closeIdx = j;
                  break;
                }
              }
            }
            if (closeIdx !== -1) break;
          }
          if (closeIdx !== -1) {
            argsEndIdx = closeIdx;
            idx = closeIdx; // Skip over multiline args body
          } else {
            return { changed: false, text: src, error: 'Malformed multiline args array in TOML' };
          }
        }
      } else {
        secMultilineDelim = advanceTomlMultilineState(line, secMultilineDelim);
      }
    }

    if (cmdCount > 1 || argsCount > 1) {
      return { changed: false, text: src, error: `Duplicate command/args key detected in [mcp_servers.${sec.server}]` };
    }
    if (cmdLineIdx === -1 || !foundRunner) continue;

    if (argsStartIdx !== -1) {
      const rawArrBlock = lines.slice(argsStartIdx, argsEndIdx + 1).join('\n');
      const arrStart = rawArrBlock.indexOf('[');
      const arrEnd = rawArrBlock.lastIndexOf(']');
      const innerRaw = rawArrBlock.slice(arrStart + 1, arrEnd);
      const decoded = decodeTomlStringArray(innerRaw);
      if (!decoded.ok || hasUnsafeWinCmdArgs(decoded.values)) {
        skippedUnsafeArgs.push(sec.server);
        continue;
      }

      lines[cmdLineIdx] = `${cmdPrefix}"cmd"${cmdSuffix}`;
      // Insert right after the opening `[` column so both `args = ["-y",\n "pkg"]` and `args = [\n "-y"\n]` preserve exact element order!
      const openLine = lines[argsStartIdx];
      const afterBracket = openLine.slice(argsOpenCol + 1);
      const hasElements = decoded.values.length > 0;
      const prefixInsert = hasElements ? `"/c", "${foundRunner}", ` : `"/c", "${foundRunner}"`;
      lines[argsStartIdx] = openLine.slice(0, argsOpenCol + 1) + prefixInsert + afterBracket;
      changed = true;
    } else {
      lines[cmdLineIdx] = `${cmdPrefix}"cmd"${cmdSuffix}`;
      lines.splice(cmdLineIdx + 1, 0, `args = ["/c", "${foundRunner}"]`);
      changed = true;
    }
  }

  return {
    changed,
    text: lines.join(eol),
    ...(skippedUnsafeArgs.length > 0 ? { skippedUnsafeArgs } : {}),
  };
}

/**
 * Plan a single or combined `mcp-windows` / Codex TOML backslash fix for one canonical config file.
 * @param {any | any[]} itemOrItems
 * @param {any} [opts]
 */
async function planMcpWindowsFix(itemOrItems, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const items = Array.isArray(itemOrItems) ? itemOrItems : [itemOrItems];
  const primary = items[0] || {};
  const targetPath = typeof primary?.path === 'string' ? primary.path.trim() : '';
  const base = {
    kind: 'mcp-windows',
    sourceKind: primary?.kind || 'mcp-windows',
    key: items.length > 1 ? `mcp-windows:file:${normalizeFsPath(targetPath)}` : primary?.key || `mcp-windows:${targetPath}`,
    title: items.length > 1 ? `Fix ${items.length} Windows MCP/TOML issue(s) in ${path.basename(targetPath)}` : primary?.title || 'Fix Windows MCP / TOML config',
    fixTier: FIX_TIERS.CONFIRM_WITH_DIFF,
    targetPath,
    item: primary,
    items,
  };

  // Gate automatic rewrites by supported config format (YAML configs like Hermes config.yaml are manual-guided)
  if (/\.(?:ya?ml)$/i.test(targetPath)) {
    return {
      ...base,
      fixTier: FIX_TIERS.MANUAL_GUIDED,
      ok: true,
      status: 'skipped',
      reason: `YAML MCP config (${path.basename(targetPath)}) is not auto-rewritten; update command/args manually`,
    };
  }

  const isWorkspaceScoped = items.some(
    (it) => isWorkspaceScopedItem(it) || /\b(?:project|workspace)\b/i.test(String(it?.mcp?.source || ''))
  );
  let workspaceAnchor = null;
  if (isWorkspaceScoped) {
    workspaceAnchor = path.resolve(opts.cwd || process.cwd());
    const anc = verifyNoSymlinkedAncestors(workspaceAnchor, targetPath, 'workspace MCP config', platform);
    if (!anc.ok) {
      return { ...base, ok: false, status: 'failed', error: anc.error };
    }
  } else if (opts.cwd && targetPath) {
    const candidateAnchor = path.resolve(opts.cwd);
    if (isPathInsideDir(path.resolve(targetPath), candidateAnchor, platform)) {
      const anc = verifyNoSymlinkedAncestors(candidateAnchor, targetPath, 'workspace MCP config', platform);
      if (anc.ok) {
        workspaceAnchor = candidateAnchor;
      }
    }
  }

  const read = readFileSingleFd(targetPath, MAX_FIX_TEXT_BYTES, opts.fsOps || fs);
  if (!read.ok) {
    return { ...base, ok: false, status: 'failed', error: read.error };
  }
  if (isBinaryBufferLocal(read.buf)) {
    return { ...base, ok: false, status: 'failed', error: 'Refusing to modify binary file' };
  }

  const beforeText = read.buf.toString('utf8');
  const isToml = /\.toml$/i.test(read.path) || items.some((it) => it?.configResult?.format === 'toml');
  let afterText = beforeText;
  const summaries = [];
  const unsafeArgServers = [];

  for (const it of items) {
    if (isToml) {
      // ONLY run TOML backslash escaper for diagnosed backslash findings (never blindly on bare-runner-only fixes)
      if (isFixableWinTomlBackslashItem(it)) {
        const escaped = escapeUnescapedWindowsBackslashesInToml(afterText);
        if (escaped.changed) {
          afterText = escaped.text;
          summaries.push(`Escape ${escaped.replacements} unescaped Windows backslash(es) in ${path.basename(read.path)}`);
        }
      }
      if (it?.winMcpIssue === 'bare-runner' || it?.kind === 'mcp-windows') {
        const mcpToml = rewriteBareWinMcpInTomlText(afterText, {
          serverName: it?.mcp?.name,
          runner: it?.runner,
        });
        if (mcpToml.error) {
          return { ...base, ok: false, status: 'failed', error: mcpToml.error };
        }
        if (mcpToml.skippedUnsafeArgs?.length) {
          unsafeArgServers.push(...mcpToml.skippedUnsafeArgs);
        }
        if (mcpToml.changed) {
          afterText = mcpToml.text;
          summaries.push(`Wrap bare ${it?.runner || 'npx'} with cmd /c for ${it?.mcp?.name || 'server'} in ${path.basename(read.path)}`);
        }
      }
    } else {
      const rewritten = rewriteBareWinMcpInJsonText(afterText, {
        serverName: it?.mcp?.name,
        projectPath: it?.mcp?.projectPath,
        runner: it?.runner || 'npx',
      });
      if (rewritten.error) {
        return { ...base, ok: false, status: 'failed', error: rewritten.error };
      }
      if (rewritten.skippedUnsafeArgs?.length) {
        unsafeArgServers.push(...rewritten.skippedUnsafeArgs);
      }
      if (rewritten.changed) {
        afterText = rewritten.text;
        summaries.push(`Wrap bare ${it?.runner || 'npx'} -> cmd /c for ${rewritten.updatedServers.join(', ')} in ${path.basename(read.path)}`);
      }
    }
  }

  if (afterText === beforeText) {
    if (unsafeArgServers.length > 0) {
      return {
        ...base,
        ok: true,
        status: 'skipped',
        reason: `Skipped ${unsafeArgServers.join(', ')}: args contain Windows cmd metacharacters (&, |, %, etc.) that cannot safely wrap with cmd /c — configure a direct executable path manually`,
      };
    }
    return { ...base, ok: true, status: 'noop', reason: 'Config file already fixed or no matching entry found' };
  }

  // Re-validate rewritten TOML before planning so unparseable/unresolved rewrites are refused (#342)
  if (isToml) {
    const { validateTomlSyntax } = await loadLazyMod('doctor', DOCTOR_MOD_URL);
    const tomlCheck = validateTomlSyntax(afterText);
    if (!tomlCheck?.valid) {
      return {
        ...base,
        ok: false,
        status: 'failed',
        error: `Rewritten TOML failed validation${tomlCheck?.errorLine ? ` (line ${tomlCheck.errorLine})` : ''}: ${tomlCheck?.errorMessage || 'invalid TOML syntax'}`,
      };
    }
    const hadBackslashItem = items.some((it) => isFixableWinTomlBackslashItem(it));
    const unresolvedBackslashWarn =
      hadBackslashItem &&
      Array.isArray(tomlCheck.warnings) &&
      tomlCheck.warnings.find((w) => /unescaped windows backslash/i.test(String(w?.message || '')));
    if (unresolvedBackslashWarn) {
      return {
        ...base,
        ok: false,
        status: 'failed',
        error: `Rewritten TOML still contains unescaped Windows backslash${unresolvedBackslashWarn.line ? ` (line ${unresolvedBackslashWarn.line})` : ''}`,
      };
    }
  }

  const summary = summaries.join('; ');
  const diff = buildRedactedUnifiedDiff(beforeText, afterText, { filePath: read.path, isToml });
  return {
    ...base,
    ok: true,
    status: 'planned',
    targetPath: read.path,
    ...(workspaceAnchor ? { workspaceAnchor } : {}),
    beforeSha256: read.sha256,
    beforeIno: read.stat.ino,
    beforeDev: read.stat.dev,
    afterText,
    diffLines: diff.diffLines,
    diffText: diff.diffText,
    summary,
    ...(unsafeArgServers.length > 0
      ? { warnings: [`Skipped unsafe cmd-metacharacter server(s): ${unsafeArgServers.join(', ')}`] }
      : {}),
    previewLines: [`File: ${read.path}`, `Fix:  ${summary}`, '', ...diff.diffLines.slice(0, 30)],
  };
}

/**
 * @feature config-writes
 * @boundary Atomically rewrites an MCP config file with the planned Windows command wrapper.
 */
async function applyMcpWindowsFix(plan, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const planItems = Array.isArray(plan.items) ? plan.items : plan.item ? [plan.item] : [];
  const isWorkspaceScoped = planItems.some(
    (it) => isWorkspaceScopedItem(it) || /\b(?:project|workspace)\b/i.test(String(it?.mcp?.source || ''))
  );
  const workspaceAnchor =
    plan.workspaceAnchor ||
    (isWorkspaceScoped
      ? path.resolve(opts.cwd || process.cwd())
      : opts.cwd && isPathInsideDir(path.resolve(plan.targetPath), path.resolve(opts.cwd), platform)
        ? path.resolve(opts.cwd)
        : null);
  if (workspaceAnchor) {
    const anc = verifyNoSymlinkedAncestors(workspaceAnchor, plan.targetPath, 'workspace MCP config', platform);
    if (!anc.ok) {
      return { ...plan, ok: false, status: 'failed', error: `Aborted: ${anc.error}` };
    }
  }

  const checkIdentity = () => {
    const read = readFileSingleFd(plan.targetPath, MAX_FIX_TEXT_BYTES, opts.fsOps || fs);
    if (!read.ok) return { ok: false, error: read.error };
    if (plan.beforeSha256 && read.sha256 !== plan.beforeSha256) {
      return { ok: false, error: 'Aborted: config file changed on disk since diff preview was generated' };
    }
    if (plan.beforeIno && (read.stat.ino !== plan.beforeIno || read.stat.dev !== plan.beforeDev)) {
      return { ok: false, error: 'Aborted: config file was replaced on disk since diff preview was generated' };
    }
    return { ok: true, read };
  };

  const pre = checkIdentity();
  if (!pre.ok) {
    return { ...plan, ok: false, status: 'failed', error: pre.error };
  }

  const backup = await invokeBackupStrict('doctor-fix-mcp-windows', [pre.read.path], {
    ...opts,
    ...(workspaceAnchor ? { extraAllowedRoots: mergeExtraAllowedRoots(opts.extraAllowedRoots, workspaceAnchor) } : {}),
    note: `Before Windows MCP/TOML fix on ${path.basename(pre.read.path)}`,
  });
  if (!backup.ok) {
    return { ...plan, ok: false, status: 'failed', error: `Aborted: ${backup.error}` };
  }

  // Revalidate workspace boundary & config identity AFTER backup finishes, immediately before atomic replacement
  if (workspaceAnchor) {
    const postAnc = verifyNoSymlinkedAncestors(workspaceAnchor, plan.targetPath, 'workspace MCP config', platform);
    if (!postAnc.ok) {
      return { ...plan, ok: false, status: 'failed', error: `Aborted after backup: ${postAnc.error}` };
    }
  }
  const post = checkIdentity();
  if (!post.ok) {
    return { ...plan, ok: false, status: 'failed', error: `${post.error} (re-run preview)` };
  }

  try {
    writeFileAtomic(post.read.path, plan.afterText, {
      mode: 0o600,
      platform,
      tmpPrefix: '.hm-mcp-fix',
    });
    return {
      ...plan,
      ok: true,
      status: 'applied',
      backupId: backup.backupId,
      message: `${plan.summary} (backup: ${backup.backupId})`,
    };
  } catch (err) {
    return { ...plan, ok: false, status: 'failed', error: err?.message || String(err) };
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// Tier 2 Fixer 2: skill-duplicate (symlink/junction conversion or safe removal)
// ═════════════════════════════════════════════════════════════════════════════

function getAllowedSkillRootSpecs(opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const isWin = platform === 'win32';
  const home = path.resolve(opts.homeDir || os.homedir());
  const specs = [
    { rootPath: path.join(home, '.agents', 'skills'), anchor: home },
    { rootPath: path.join(home, '.claude', 'skills'), anchor: home },
    { rootPath: path.join(home, '.codex', 'skills'), anchor: home },
    { rootPath: path.join(home, '.cursor', 'skills'), anchor: home },
    { rootPath: path.join(home, '.gemini', 'antigravity', 'skills'), anchor: home },
    { rootPath: path.join(home, '.hermes', 'skills'), anchor: home },
    { rootPath: path.join(home, '.config', 'opencode', 'skills'), anchor: home },
  ];
  if (isWin) {
    const localAppData = path.resolve(opts.localAppDataDir || process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'));
    const anchor = isPathInsideDir(localAppData, home, platform) ? home : localAppData;
    specs.push({ rootPath: path.join(localAppData, 'hermes', 'skills'), anchor });
  }
  if (Array.isArray(opts.allowedSkillRoots)) {
    for (const r of opts.allowedSkillRoots) {
      if (typeof r === 'string' && r.trim()) {
        const abs = path.resolve(r.trim());
        specs.push({ rootPath: abs, anchor: path.dirname(abs) });
      }
    }
  }
  return specs;
}

/**
 * Compute a deterministic content fingerprint across the ENTIRE skill directory tree
 * (every relative file path + SHA-256 of contents). Refuses internal symlinks and excessive trees.
 *
 * @param {string} dirPath
 */
function fingerprintSkillTree(dirPath) {
  const relEntries = [];
  let totalBytes = 0;
  let totalFiles = 0;
  const stack = [dirPath];

  while (stack.length > 0) {
    const cur = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch (err) {
      return { ok: false, error: `Unable to read skill directory ${cur}: ${err?.message || err}` };
    }
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      const lst = lstatSafe(full);
      if (!lst) return { ok: false, error: `Unable to stat ${full}` };
      if (lst.isSymbolicLink()) {
        return { ok: false, error: `Skill directory contains internal symlink (${full}); skipping automatic deduplication` };
      }
      const rel = path.relative(dirPath, full).replace(/\\/g, '/');
      if (lst.isDirectory()) {
        relEntries.push(`D:${rel}`);
        stack.push(full);
      } else if (lst.isFile()) {
        totalFiles++;
        totalBytes += lst.size;
        if (totalFiles > MAX_SKILL_TREE_FILES || totalBytes > MAX_SKILL_TREE_BYTES) {
          return { ok: false, error: 'Skill directory exceeds safety cap for tree comparison' };
        }
        const read = readFileSingleFd(full, MAX_BACKUP_FILE_BYTES);
        if (!read.ok) {
          return { ok: false, error: `Cannot compare companion file ${rel}: ${read.error}` };
        }
        const execBit = process.platform === 'win32' ? '0' : (lst.mode & 0o111) !== 0 ? '1' : '0';
        relEntries.push(`F:${rel}:${execBit}:${read.sha256}`);
      } else {
        return { ok: false, error: `Unsupported file type in skill directory (${rel})` };
      }
    }
  }

  relEntries.sort();
  const treeHash = crypto.createHash('sha256').update(relEntries.join('\n')).digest('hex');
  return { ok: true, treeHash, bytes: totalBytes, files: totalFiles };
}

function validateSkillDirInsideAllowedRoots(skillDir, rootSpecs, platform) {
  const absDir = path.resolve(skillDir);
  let matched = null;
  for (const spec of rootSpecs) {
    const rootAbs = path.resolve(spec.rootPath);
    if (isPathInsideDir(absDir, rootAbs, platform) && normalizeFsPath(absDir) !== normalizeFsPath(rootAbs)) {
      matched = spec;
      break;
    }
  }
  if (!matched) {
    return { ok: false, error: `Refusing skill directory outside known skill roots (${absDir})` };
  }
  const anc = verifyNoSymlinkedAncestors(matched.anchor, absDir, 'skill directory', platform);
  if (!anc.ok) return anc;
  const skillMd = path.join(absDir, 'SKILL.md');
  const mdStat = lstatSafe(skillMd);
  if (!mdStat || mdStat.isSymbolicLink() || !mdStat.isFile()) {
    return { ok: false, error: `Missing regular SKILL.md inside ${absDir}` };
  }
  return { ok: true, dir: absDir, realDir: anc.realDir, skillMd };
}

function collectSymlinkReferencedSkillRealDirs(sk) {
  const protectedRealDirs = new Set();
  const addProtectedDir = (p) => {
    if (typeof p !== 'string' || !p.trim()) return;
    const abs = path.resolve(p.trim());
    const dir = path.basename(abs).toLowerCase() === 'skill.md' ? path.dirname(abs) : abs;
    const real = realpathSafe(dir) || dir;
    protectedRealDirs.add(normalizeFsPath(real));
  };
  for (const rec of Array.isArray(sk?.copyHashes) ? sk.copyHashes : []) {
    if (!rec || typeof rec !== 'object') continue;
    if (rec.referencedBySymlink) {
      addProtectedDir(rec.realPath || rec.path);
    }
    if (rec.isSymlink && !rec.isDanglingSymlink && rec.realPath) {
      addProtectedDir(rec.realPath);
    }
  }
  for (const loc of Array.isArray(sk?.locations) ? sk.locations : []) {
    if (!loc || typeof loc !== 'object') continue;
    if (loc.referencedBySymlink) {
      addProtectedDir(loc.realPath || loc.path);
    }
    if (loc.isSymlink && !loc.isDanglingSymlink && loc.realPath) {
      addProtectedDir(loc.realPath);
    }
  }
  return protectedRealDirs;
}

function planSkillDuplicateFix(item, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const isWin = platform === 'win32';
  const mode = opts.skillMode === 'remove' || opts.mode === 'remove' ? 'remove' : 'symlink';
  const sk = item?.skill || {};
  const rawPaths = Array.isArray(sk.paths) ? sk.paths : item?.path ? [item.path] : [];
  const base = {
    kind: 'skill-duplicate',
    key: item?.key || `skill-dup:${sk.name || 'skill'}`,
    title: item?.title || `Deduplicate skill ${sk.name || ''}`.trim(),
    fixTier: FIX_TIERS.CONFIRM_WITH_DIFF,
    mode,
    targetPath: rawPaths[0] || null,
    item,
  };

  if (rawPaths.length < 2) {
    return { ...base, ok: true, status: 'noop', reason: 'Fewer than 2 skill locations found' };
  }

  const rootSpecs = getAllowedSkillRootSpecs(opts);
  const home = path.resolve(opts.homeDir || os.homedir());
  const sharedAgentsRoot = normalizeFsPath(path.join(home, '.agents', 'skills'));
  const symlinkReferencedRealDirs = collectSymlinkReferencedSkillRealDirs(sk);

  // Collect distinct physical non-symlink skill directories (also detect on-disk symlinks referencing any copy)
  const physicalByReal = new Map();
  for (const rawFile of rawPaths) {
    if (typeof rawFile !== 'string' || !rawFile.trim()) continue;
    const absFile = path.resolve(rawFile.trim());
    const skillDir = path.basename(absFile).toLowerCase() === 'skill.md' ? path.dirname(absFile) : absFile;
    const lst = lstatSafe(skillDir);
    if (!lst) continue;
    if (lst.isSymbolicLink()) {
      const targetReal = realpathSafe(skillDir);
      if (targetReal) symlinkReferencedRealDirs.add(normalizeFsPath(targetReal));
      continue;
    }
    if (!lst.isDirectory()) continue;
    const realDir = realpathSafe(skillDir);
    if (!realDir) continue;
    const normReal = normalizeFsPath(realDir);
    if (!physicalByReal.has(normReal)) {
      physicalByReal.set(normReal, { dir: skillDir, realDir, normReal, skillFile: absFile });
    }
  }

  const physicalList = [...physicalByReal.values()];
  if (physicalList.length < 2) {
    return {
      ...base,
      ok: true,
      status: 'noop',
      reason: 'Skill locations already share a single physical directory (symlinked)',
    };
  }

  // Pick canonical directory strictly from TRUSTED global skill roots (never link a global skill into a repo checkout!)
  const trustedPhysical = physicalList.filter((p) => validateSkillDirInsideAllowedRoots(p.dir, rootSpecs, platform).ok);
  if (trustedPhysical.length === 0) {
    return {
      ...base,
      ok: true,
      status: 'skipped',
      reason: 'No skill copy resides in a trusted global skill root; skipping automatic deduplication',
    };
  }

  let canonical = null;
  if (typeof opts.canonicalDir === 'string' && opts.canonicalDir.trim()) {
    const normCanon = normalizeFsPath(path.resolve(opts.canonicalDir.trim()));
    canonical = trustedPhysical.find((p) => normalizeFsPath(p.dir) === normCanon) || null;
  }
  if (!canonical) {
    canonical =
      trustedPhysical.find((p) => symlinkReferencedRealDirs.has(p.normReal)) ||
      trustedPhysical.find((p) => normalizeFsPath(p.dir).startsWith(sharedAgentsRoot + path.sep)) ||
      trustedPhysical[0];
  }

  const canonRootCheck = validateSkillDirInsideAllowedRoots(canonical.dir, rootSpecs, platform);
  if (!canonRootCheck.ok) {
    return { ...base, ok: false, status: 'failed', error: canonRootCheck.error };
  }

  // Fingerprint complete canonical tree (SKILL.md + all companion files!)
  const canonFp = fingerprintSkillTree(canonical.dir);
  if (!canonFp.ok) {
    return { ...base, ok: true, status: 'skipped', reason: canonFp.error };
  }

  const duplicateDirs = [];
  const skippedReasons = [];
  let totalBytes = 0;

  for (const cand of physicalList) {
    if (cand.normReal === canonical.normReal) continue;
    // NEVER remove or replace a physical copy that another symlink points to!
    if (symlinkReferencedRealDirs.has(cand.normReal)) {
      skippedReasons.push(`Preserved ${cand.dir} (referenced by existing symlink)`);
      continue;
    }
    const check = validateSkillDirInsideAllowedRoots(cand.dir, rootSpecs, platform);
    if (!check.ok) {
      skippedReasons.push(check.error);
      continue;
    }
    const dupFp = fingerprintSkillTree(check.dir);
    if (!dupFp.ok) {
      skippedReasons.push(`${check.dir}: ${dupFp.error}`);
      continue;
    }
    if (dupFp.treeHash !== canonFp.treeHash) {
      skippedReasons.push(`Companion files differ between ${canonical.dir} and ${check.dir}; review manually`);
      continue;
    }
    totalBytes += dupFp.bytes;
    duplicateDirs.push(check.dir);
  }

  if (duplicateDirs.length === 0) {
    return {
      ...base,
      ok: true,
      status: 'skipped',
      ...(skippedReasons.length > 0 ? { skippedReasons } : {}),
      reason: skippedReasons[0] || 'No identical removable physical duplicate skill directories found',
    };
  }

  const linkKind = isWin ? 'junction' : 'symlink';
  const summary =
    mode === 'symlink'
      ? `Convert ${duplicateDirs.length} identical duplicate copy(ies) of "${sk.name || path.basename(canonical.dir)}" to ${linkKind} -> ${canonical.dir}`
      : `Remove ${duplicateDirs.length} identical duplicate copy(ies) of "${sk.name || path.basename(canonical.dir)}" (${formatBytes(totalBytes)})`;

  return {
    ...base,
    ok: true,
    status: 'planned',
    skillName: sk.name || path.basename(canonical.dir),
    canonicalDir: canonical.dir,
    canonicalTreeHash: canonFp.treeHash,
    duplicateDirs,
    estimatedBytes: totalBytes,
    summary,
    ...(skippedReasons.length > 0 ? { warnings: skippedReasons, skippedReasons } : {}),
    previewLines: [
      `Skill:     ${sk.name || path.basename(canonical.dir)}`,
      `Canonical: ${canonical.dir} (${canonFp.files} file(s) verified identical)`,
      ...duplicateDirs.map((d) =>
        mode === 'symlink' ? `Replace:   ${d} -> ${linkKind} to canonical` : `Remove:    ${d}`
      ),
      `Reclaim:   ~${formatBytes(totalBytes)} (verified pre-mutation backup required)`,
    ],
  };
}

/**
 * @feature config-writes
 * @boundary Replaces a duplicate skill directory with a link to the canonical copy, or deletes it, with rollback.
 */
async function applySkillDuplicateFix(plan, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const isWin = platform === 'win32';
  const rootSpecs = getAllowedSkillRootSpecs(opts);

  const canonLst = lstatSafe(plan.canonicalDir);
  if (!canonLst || canonLst.isSymbolicLink() || !canonLst.isDirectory()) {
    return { ...plan, ok: false, status: 'failed', error: `Canonical skill directory disappeared or is invalid (${plan.canonicalDir})` };
  }
  const canonReal = realpathSafe(plan.canonicalDir);
  if (!canonReal) {
    return { ...plan, ok: false, status: 'failed', error: 'Unable to resolve canonical skill directory realpath' };
  }
  const canonFp = fingerprintSkillTree(plan.canonicalDir);
  if (!canonFp.ok || (plan.canonicalTreeHash && canonFp.treeHash !== plan.canonicalTreeHash)) {
    return { ...plan, ok: false, status: 'failed', error: 'Aborted: canonical skill directory changed since preview' };
  }

  for (const dupDir of plan.duplicateDirs) {
    const check = validateSkillDirInsideAllowedRoots(dupDir, rootSpecs, platform);
    if (!check.ok) {
      return { ...plan, ok: false, status: 'failed', error: check.error };
    }
    if (normalizeFsPath(check.realDir) === normalizeFsPath(canonReal)) {
      return { ...plan, ok: false, status: 'failed', error: 'Duplicate path resolves to canonical physical directory' };
    }
    const dupFp = fingerprintSkillTree(dupDir);
    if (!dupFp.ok || dupFp.treeHash !== canonFp.treeHash) {
      return { ...plan, ok: false, status: 'failed', error: `Aborted: duplicate copy ${dupDir} diverged from canonical tree` };
    }
  }

  const { classifyBackupTargetEligibility } = await loadLazyMod('backup', BACKUP_MOD_URL);
  const eligibleFiles = [];
  const ineligibleFiles = [];
  const classify = (file) =>
    classifyBackupTargetEligibility(file, { configDir: opts.configDir, backupDir: opts.backupDir, checkContent: true });
  const collectedFiles = { eligible: eligibleFiles, manifestOnly: ineligibleFiles };
  const collectSkillFiles = (rootDir) =>
    collectSkillBackupFiles(rootDir, classify, BENIGN_MANIFEST_ONLY_REASONS, collectedFiles);

  for (const dupDir of plan.duplicateDirs) {
    const collected = collectSkillFiles(dupDir);
    if (!collected.ok) {
      return { ...plan, ok: false, status: 'failed', error: `Aborted: ${collected.error}` };
    }
  }

  const actionName = plan.mode === 'remove' ? 'doctor-fix-skill-remove' : 'doctor-fix-skill-symlink';
  const skillExtraRoots = mergeExtraAllowedRoots(
    opts.extraAllowedRoots,
    ...(Array.isArray(opts.allowedSkillRoots) ? opts.allowedSkillRoots : [])
  );
  let backupId = null;
  if (eligibleFiles.length > 0) {
    const backup = await invokeBackupStrict(actionName, eligibleFiles, {
      ...opts,
      ...(skillExtraRoots.length > 0 ? { extraAllowedRoots: skillExtraRoots } : {}),
      note: `Before ${plan.mode === 'remove' ? 'removing' : 'symlinking'} duplicate skill ${plan.skillName}`,
    });
    if (!backup.ok) {
      return { ...plan, ok: false, status: 'failed', error: `Aborted: ${backup.error}` };
    }
    backupId = backup.backupId;
  }

  const warnings = [];
  let manifestPath = null;
  if (ineligibleFiles.length > 0) {
    const storeRes = await resolveValidatedBackupStoreDir(opts);
    if (!storeRes.ok) {
      return { ...plan, ok: false, status: 'failed', backupId, error: `Aborted: ${storeRes.error}` };
    }
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const tok = crypto.randomBytes(4).toString('hex');
    manifestPath = path.join(storeRes.backupDir, `skill-dedupe-manifest-${ts}-${tok}.json`);
    try {
      writeFileAtomic(
        manifestPath,
        JSON.stringify(
          {
            action: actionName,
            timestamp: new Date().toISOString(),
            skillName: plan.skillName,
            canonicalDir: plan.canonicalDir,
            duplicateDirs: plan.duplicateDirs,
            backupId,
            backedUpFileCount: eligibleFiles.length,
            manifestOnlyFiles: ineligibleFiles,
          },
          null,
          2
        ) + '\n',
        { mode: 0o600, platform, tmpPrefix: '.hm-skill-bak' }
      );
    } catch (err) {
      return {
        ...plan,
        ok: false,
        status: 'failed',
        backupId,
        error: `Failed to write skill dedupe manifest (no files modified): ${err?.message || String(err)}`,
      };
    }
    warnings.push(
      `${ineligibleFiles.length} binary/ineligible skill companion file(s) recorded manifest-only (${path.basename(manifestPath)})`
    );
  }

  let freedBytes = 0;
  for (const dupDir of plan.duplicateDirs) {
    // Recheck canonical skill directory identity & fingerprint AFTER backup before EVERY destructive op!
    const postCanonCheck = validateSkillDirInsideAllowedRoots(plan.canonicalDir, rootSpecs, platform);
    if (!postCanonCheck.ok || normalizeFsPath(postCanonCheck.realDir) !== normalizeFsPath(canonReal)) {
      return { ...plan, ok: false, status: 'failed', error: 'Aborted after backup: canonical skill directory changed or moved' };
    }
    const postCanonFp = fingerprintSkillTree(plan.canonicalDir);
    if (!postCanonFp.ok || postCanonFp.treeHash !== canonFp.treeHash) {
      return { ...plan, ok: false, status: 'failed', error: 'Aborted after backup: canonical skill tree was modified while backup ran' };
    }
    const recheck = validateSkillDirInsideAllowedRoots(dupDir, rootSpecs, platform);
    if (!recheck.ok) {
      return { ...plan, ok: false, status: 'failed', error: `Aborted after backup: ${recheck.error}` };
    }
    const postFp = fingerprintSkillTree(dupDir);
    if (!postFp.ok || postFp.treeHash !== canonFp.treeHash) {
      return { ...plan, ok: false, status: 'failed', error: `Aborted after backup: ${dupDir} changed while backup ran` };
    }

    if (plan.mode === 'remove') {
      try {
        fs.rmSync(dupDir, { recursive: true, force: false });
        freedBytes += postFp.bytes;
      } catch (err) {
        return { ...plan, ok: false, status: 'failed', error: err?.message || String(err) };
      }
      continue;
    }

    // Safe swap: link creation + realpath verification is the COMMIT POINT.
    const token = crypto.randomBytes(5).toString('hex');
    const stagingDir = path.join(path.dirname(dupDir), `.${path.basename(dupDir)}.hm-swap-${process.pid}-${token}`);
    let renamedToStaging = false;
    let linkCreated = false;
    try {
      fs.renameSync(dupDir, stagingDir);
      renamedToStaging = true;

      fs.symlinkSync(plan.canonicalDir, dupDir, isWin ? 'junction' : 'dir');
      linkCreated = true;

      const linkedReal = realpathSafe(dupDir);
      if (!linkedReal || normalizeFsPath(linkedReal) !== normalizeFsPath(canonReal)) {
        throw new Error('Created link does not resolve to canonical skill directory');
      }
    } catch (err) {
      let rollbackOk = true;
      if (linkCreated) {
        try {
          fs.unlinkSync(dupDir);
        } catch {
          rollbackOk = false;
        }
      }
      if (renamedToStaging && fs.existsSync(stagingDir) && !lstatSafe(dupDir)) {
        try {
          fs.renameSync(stagingDir, dupDir);
        } catch {
          rollbackOk = false;
        }
      }
      return {
        ...plan,
        ok: false,
        status: 'failed',
        error: rollbackOk
          ? `Failed to convert ${dupDir} to link (restored original directory): ${err?.message || String(err)}`
          : `Failed to convert ${dupDir} to link and rollback was incomplete (staging retained at ${stagingDir}): ${err?.message || String(err)}`,
      };
    }

    // Post-commit staging cleanup: NEVER delete the verified working link if staging cleanup hits a locked file!
    try {
      fs.rmSync(stagingDir, { recursive: true, force: false });
      freedBytes += postFp.bytes;
    } catch (cleanErr) {
      warnings.push(
        `Link created and verified at ${dupDir}, but leftover staging dir could not be removed (${stagingDir}): ${cleanErr?.message || cleanErr}`
      );
    }
  }

  return {
    ...plan,
    ok: true,
    status: 'applied',
    freedBytes,
    backupId,
    ...(manifestPath ? { manifestPath } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
    message: `${plan.summary}${backupId ? ` (backup: ${backupId})` : ''}${manifestPath ? ` (manifest: ${path.basename(manifestPath)})` : ''}`,
  };
}

// ═════════════════════════════════════════════════════════════════════════════
// Tier 2 Fixer 3: state-bloat (retention-based safe pruning keeping newest entries)
// ═════════════════════════════════════════════════════════════════════════════

function resolveExpectedStateBloatSpec(item, opts = {}) {
  const sb = item?.stateBloat || {};
  const id = String(sb.id || '');
  const harnessId = String(sb.harnessId || item?.harness || '');
  const homeDir = path.resolve(opts.homeDir || os.homedir());
  const cwd = opts.cwd ? path.resolve(opts.cwd) : process.cwd();

  if (harnessId === 'claude' && id === 'file-history') {
    return {
      id,
      harnessId,
      anchor: homeDir,
      expectedDir: path.join(homeDir, '.claude', 'file-history'),
      defaultRetentionDays: DEFAULT_STATE_RETENTION_DAYS,
      isCodexTurnDiffs: false,
    };
  }
  if (harnessId === 'claude' && id === 'debug') {
    return {
      id,
      harnessId,
      anchor: homeDir,
      expectedDir: path.join(homeDir, '.claude', 'debug'),
      defaultRetentionDays: DEFAULT_DEBUG_RETENTION_DAYS,
      isCodexTurnDiffs: false,
    };
  }
  if (harnessId === 'gemini' && id === 'tmp') {
    return {
      id,
      harnessId,
      anchor: homeDir,
      expectedDir: path.join(homeDir, '.gemini', 'tmp'),
      defaultRetentionDays: DEFAULT_STATE_RETENTION_DAYS,
      isCodexTurnDiffs: false,
      // Never prune resumable Gemini CLI conversation transcripts, checkpoints, logs, or shell history in ~/.gemini/tmp (#339)!
      excludeDirNames: new Set(['chats', 'checkpoints']),
      excludeFilePredicate: (fileName) => {
        const lower = String(fileName || '').toLowerCase();
        if (lower === 'logs.json' || lower === 'shell_history') return true;
        if (lower.startsWith('checkpoint-') && lower.endsWith('.json')) return true;
        return false;
      },
    };
  }
  if (harnessId === 'codex' && id === 'turn-diffs') {
    return {
      id,
      harnessId,
      anchor: cwd,
      expectedDir: path.join(cwd, '.git', 'refs', 'codex', 'turn-diffs'),
      defaultRetentionDays: DEFAULT_STATE_RETENTION_DAYS,
      isCodexTurnDiffs: true,
    };
  }
  return null;
}

function collectRegularFilesBounded(
  rootDir,
  {
    maxDepth = MAX_STATE_PRUNE_DEPTH,
    maxEntries = MAX_STATE_PRUNE_ENTRIES,
    excludeDirNames = null,
    excludeFilePredicate = null,
  } = {}
) {
  const files = [];
  let skippedSymlinks = 0;
  let visited = 0;
  const stack = [{ dir: rootDir, depth: 0 }];

  while (stack.length > 0 && visited < maxEntries) {
    const { dir, depth } = stack.pop();
    let dirEntries;
    try {
      dirEntries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of dirEntries) {
      if (visited >= maxEntries) break;
      visited++;
      const full = path.join(dir, ent.name);
      const lst = lstatSafe(full);
      if (!lst) continue;
      if (lst.isSymbolicLink()) {
        skippedSymlinks++;
        continue;
      }
      if (lst.isDirectory()) {
        if (excludeDirNames && excludeDirNames.has(ent.name.toLowerCase())) {
          continue;
        }
        if (depth < maxDepth) stack.push({ dir: full, depth: depth + 1 });
      } else if (lst.isFile()) {
        if (typeof excludeFilePredicate === 'function' && excludeFilePredicate(ent.name, full)) {
          continue;
        }
        files.push({
          path: full,
          relPath: path.relative(rootDir, full),
          sizeBytes: lst.size,
          mtimeMs: lst.mtimeMs,
          dev: lst.dev,
          ino: lst.ino,
        });
      }
    }
  }
  return { files, skippedSymlinks };
}

function resolveStateBloatBackupBudgetBytes(maxStoreBytesDefault, opts = {}) {
  const storeCap =
    Number.isFinite(Number(opts.maxStoreBytes)) && Number(opts.maxStoreBytes) > 0
      ? Math.floor(Number(opts.maxStoreBytes))
      : maxStoreBytesDefault;
  if (Number.isFinite(Number(opts.backupBudgetBytes)) && Number(opts.backupBudgetBytes) > 0) {
    return Math.min(storeCap, Math.floor(Number(opts.backupBudgetBytes)));
  }
  if (Number.isFinite(Number(opts.maxStoreBytes)) && Number(opts.maxStoreBytes) > 0) {
    return storeCap;
  }
  // Default: cap each state-bloat content backup at 50% of MAX_STORE_BYTES (25 MiB) so
  // large state directories (>500 MB) never abort with ESTORECAP or evict all user snapshots (#341)
  return Math.max(1024, Math.floor(storeCap * 0.5));
}

async function planStateBloatFix(item, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const sb = item?.stateBloat || {};
  const base = {
    kind: 'state-bloat',
    key: item?.key || `state-bloat:${sb.harnessId || 'harness'}:${sb.id || 'state'}`,
    title: item?.title || 'Prune bloated harness state',
    fixTier: FIX_TIERS.CONFIRM_WITH_DIFF,
    targetPath: item?.path || sb.path || null,
    item,
  };

  const spec = resolveExpectedStateBloatSpec(item, opts);
  if (!spec) {
    return {
      ...base,
      fixTier: FIX_TIERS.MANUAL_GUIDED,
      ok: true,
      status: 'skipped',
      reason: `State bloat target (${sb.id || 'unknown'}) requires manual review or sqlite VACUUM; never auto-pruned`,
    };
  }

  // Packed-only Codex turn-diff refs (no loose directory on disk) -> skip cleanly instead of failing!
  if (spec.isCodexTurnDiffs && (sb.looseRefCount === 0 || !lstatSafe(spec.expectedDir))) {
    return {
      ...base,
      fixTier: FIX_TIERS.MANUAL_GUIDED,
      ok: true,
      status: 'skipped',
      reason: 'Codex turn-diff refs are stored only in .git/packed-refs (no loose ref mtime available); inspect with `git for-each-ref refs/codex/turn-diffs` and delete reviewed refs manually',
    };
  }

  const check = verifyNoSymlinkedAncestors(spec.anchor, spec.expectedDir, 'harness state directory', platform);
  if (!check.ok) {
    return { ...base, ok: false, status: 'failed', error: check.error };
  }

  const retentionDays =
    Number.isFinite(opts.retentionDays) && opts.retentionDays > 0
      ? Number(opts.retentionDays)
      : spec.defaultRetentionDays;
  const minKeep =
    Number.isFinite(opts.minKeep) && opts.minKeep >= 0
      ? Math.floor(Number(opts.minKeep))
      : DEFAULT_STATE_MIN_KEEP;
  const nowMs = Number.isFinite(opts.nowMs) ? Number(opts.nowMs) : Date.now();
  const cutoffMs = nowMs - retentionDays * 86400 * 1000;

  const { files, skippedSymlinks } = collectRegularFilesBounded(check.realDir, {
    excludeDirNames: spec.excludeDirNames || null,
    excludeFilePredicate: spec.excludeFilePredicate || null,
  });
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const kept = [];
  const toPrune = [];
  let skippedSymbolicRefs = 0;

  const backupMod = !spec.isCodexTurnDiffs ? await loadLazyMod('backup', BACKUP_MOD_URL) : null;
  const classifyFn = backupMod?.classifyBackupTargetEligibility || null;

  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    if (i < minKeep || f.mtimeMs >= cutoffMs) {
      kept.push(f);
      continue;
    }
    if (spec.isCodexTurnDiffs) {
      const refName = `refs/codex/turn-diffs/${f.relPath.replace(/\\/g, '/')}`;
      if (!SAFE_CODEX_TURN_DIFF_REF_RE.test(refName) || refName.includes('..')) {
        skippedSymbolicRefs++;
        continue;
      }
      const refRead = readFileSingleFd(f.path, 256);
      const oid = refRead.ok ? refRead.buf.toString('utf8').trim() : '';
      // Reject symbolic refs (`ref: ...`) and malformed ref files!
      if (!DIRECT_GIT_OID_RE.test(oid)) {
        skippedSymbolicRefs++;
        continue;
      }
      toPrune.push({ ...f, refName, expectedOid: oid });
    } else {
      if (backupMod?.isProtectedBackupAuthPath?.(f.path)) {
        kept.push(f);
        continue;
      }
      let cls;
      if (f.sizeBytes > MAX_BACKUP_FILE_BYTES) {
        // Still run path-only classification first so protected auth files are kept, never pruned
        const pathCls = classifyFn
          ? classifyFn(f.path, {
              configDir: opts.configDir,
              backupDir: opts.backupDir,
              checkContent: false,
            })
          : { eligible: true, reason: null };
        cls =
          !pathCls.eligible && pathCls.reason === 'protected-auth'
            ? pathCls
            : { eligible: false, reason: 'exceeds-size-cap' };
      } else {
        cls = classifyFn
          ? classifyFn(f.path, {
              configDir: opts.configDir,
              backupDir: opts.backupDir,
              checkContent: true,
            })
          : { eligible: true, reason: null };
      }
      if (!cls.eligible && cls.reason === 'protected-auth') {
        kept.push(f);
        continue;
      }
      toPrune.push({
        ...f,
        backupEligible: Boolean(cls.eligible),
        backupSkipReason: cls.eligible ? null : cls.reason || 'ineligible',
      });
    }
  }

  const reclaimableBytes = toPrune.reduce((sum, f) => sum + f.sizeBytes, 0);
  if (toPrune.length === 0) {
    return {
      ...base,
      ok: true,
      status: 'noop',
      pruneCount: 0,
      keptCount: kept.length,
      reclaimableBytes: 0,
      retentionDays,
      reason: `No eligible files older than ${retentionDays} days (keeping newest ${Math.min(minKeep, kept.length)} entries)`,
    };
  }

  const backedUpCount = spec.isCodexTurnDiffs ? 0 : toPrune.filter((f) => f.backupEligible).length;
  const unbackedCount = spec.isCodexTurnDiffs ? toPrune.length : toPrune.length - backedUpCount;
  const eligibleBytes = spec.isCodexTurnDiffs
    ? 0
    : toPrune.filter((f) => f.backupEligible).reduce((sum, f) => sum + f.sizeBytes, 0);
  const maxSnapshotEntries = 2000;
  const estimatedBackupBudgetBytes =
    Number.isFinite(opts.backupBudgetBytes) && opts.backupBudgetBytes > 0
      ? Math.floor(opts.backupBudgetBytes)
      : 25 * 1024 * 1024;
  const mayOverflowBackupBudget =
    !spec.isCodexTurnDiffs && (backedUpCount > maxSnapshotEntries || eligibleBytes > estimatedBackupBudgetBytes);
  const planWarnings = [];
  if (spec.isCodexTurnDiffs) {
    planWarnings.push(
      `Codex turn-diff refs (${toPrune.length}) are recorded in the prune manifest with ref names and commit OIDs (manifest-only; no separate file content backup)`
    );
  } else {
    if (unbackedCount > 0) {
      planWarnings.push(
        `${unbackedCount} file(s) are excluded from content snapshot (> ${formatBytes(MAX_BACKUP_FILE_BYTES)}, binary, or .log/ephemeral) and will be recorded in the prune manifest only`
      );
    }
    if (mayOverflowBackupBudget) {
      planWarnings.push(
        `Eligible files (${backedUpCount} file(s), ${formatBytes(eligibleBytes)}) may exceed snapshot entry/store caps (${maxSnapshotEntries} files / ${formatBytes(estimatedBackupBudgetBytes)} budget); overflow files will be deleted with prune-manifest metadata only`
      );
    }
  }
  const summary = `Prune ${toPrune.length} aged entry(ies) (>${retentionDays}d old, keeping ${kept.length} newest) from ${spec.expectedDir} — reclaim ${formatBytes(reclaimableBytes)}`;
  const previewLines = [
    `Target:    ${spec.expectedDir}`,
    `Retention: >${retentionDays} days old (always keeps newest ${minKeep})`,
    `Prune:     ${toPrune.length} file(s) · reclaim ${formatBytes(reclaimableBytes)}`,
    `Keep:      ${kept.length} file(s)`,
    ...(spec.isCodexTurnDiffs
      ? ['Backup:    Manifest-only (records deleted ref names + commit OIDs; no file content snapshot)']
      : unbackedCount > 0
        ? [`Warning:   ${unbackedCount} file(s) are manifest-only (no content snapshot); ${backedUpCount} file(s) eligible for budgeted snapshot`]
        : ['Backup:    Budgeted content snapshot + prune manifest created before deletion']),
    ...(skippedSymlinks > 0 ? [`Skipped:   ${skippedSymlinks} symlink(s) (never deleted)`] : []),
    ...(skippedSymbolicRefs > 0 ? [`Skipped:   ${skippedSymbolicRefs} symbolic/non-direct ref(s)`] : []),
    ...toPrune.slice(0, 5).map((f) => `  - ${f.relPath} (${formatBytes(f.sizeBytes)})`),
    ...(toPrune.length > 5 ? [`  ... and ${toPrune.length - 5} more`] : []),
  ];

  return {
    ...base,
    ok: true,
    status: 'planned',
    targetPath: check.realDir,
    anchorDir: spec.anchor,
    isCodexTurnDiffs: spec.isCodexTurnDiffs,
    retentionDays,
    cutoffMs,
    minKeep,
    pruneCount: toPrune.length,
    keptCount: kept.length,
    reclaimableBytes,
    backupCoverage: { backedUpCount, manifestOnlyCount: unbackedCount },
    largeUnbackedCount: unbackedCount,
    ...(planWarnings.length > 0 ? { warnings: planWarnings } : {}),
    skippedSymlinks,
    toPrune,
    estimatedBytes: reclaimableBytes,
    summary,
    previewLines,
  };
}

/**
 * Remove ONLY parent directories that were actually emptied by deleted files during this prune
 * (never touching pre-existing empty directories elsewhere in the state tree).
 * @feature config-writes
 * @boundary Removes only parent directories that a prune left empty.
 */
function removeEmptiedParentDirs(rootDir, deletedFilePaths, platform = process.platform) {
  const realRoot = realpathSafe(rootDir) || path.resolve(rootDir);
  const normRoot = normalizeFsPath(realRoot);
  const candidateDirs = new Set();

  for (const fp of deletedFilePaths) {
    let cur = path.dirname(path.resolve(fp));
    let hops = 0;
    while (hops++ < MAX_STATE_PRUNE_DEPTH) {
      const normCur = normalizeFsPath(cur);
      if (normCur === normRoot || !isPathInsideDir(cur, realRoot, platform)) break;
      candidateDirs.add(cur);
      const next = path.dirname(cur);
      if (next === cur) break;
      cur = next;
    }
  }

  // Deepest directories first so newly emptied children allow emptying their parent
  const sorted = [...candidateDirs].sort((a, b) => b.length - a.length);
  for (const d of sorted) {
    const lst = lstatSafe(d);
    if (!lst || lst.isSymbolicLink() || !lst.isDirectory()) continue;
    try {
      const rem = fs.readdirSync(d);
      if (rem.length === 0) fs.rmdirSync(d);
    } catch {}
  }
}

/**
 * Submit batched `delete <ref> <oldOid>` transactions to `git --git-dir <dir> -c core.hooksPath=/dev/null update-ref --no-deref --stdin`
 * using a case-insensitively scrubbed Git environment, stdin EPIPE handler, and AbortSignal support.
 * @feature subprocess
 * @boundary Runs git update-ref --stdin with shell: false and hooks disabled to delete refs in a batch.
 */
async function runGitUpdateRefBatchDelete(gitExePath, gitRoot, gitDir, refEntries, opts = {}) {
  const scrubbedEnv = {};
  for (const [k, v] of Object.entries(opts.env || process.env)) {
    if (GIT_ENV_OVERRIDES_UPPER.has(k.toUpperCase())) continue;
    scrubbedEnv[k] = v;
  }
  const stdinPayload = refEntries.map((r) => `delete ${r.refName} ${r.expectedOid}\n`).join('');

  return new Promise((resolve) => {
    let settled = false;
    let stderr = '';
    let timer = null;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      resolve(res);
    };

    const child = spawn(
      gitExePath,
      ['--git-dir', gitDir, '-c', 'core.hooksPath=/dev/null', 'update-ref', '--no-deref', '--stdin'],
      {
        cwd: gitRoot,
        env: scrubbedEnv,
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'ignore', 'pipe'],
      }
    );

    const onAbort = () => {
      try {
        child.kill();
      } catch {}
      finish({ ok: false, aborted: true, error: 'Aborted by signal' });
    };
    if (opts.signal) {
      if (opts.signal.aborted) {
        onAbort();
        return;
      }
      opts.signal.addEventListener('abort', onAbort, { once: true });
    }

    timer = setTimeout(() => {
      try {
        child.kill();
      } catch {}
      finish({ ok: false, error: 'git update-ref timed out' });
    }, 30000);

    // Attach stdin error handler BEFORE writing so asynchronous EPIPE never crashes the process
    child.stdin?.on('error', (err) => {
      finish({ ok: false, error: err?.message || 'git update-ref stdin write failed' });
    });
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 4096) stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      finish({ ok: false, error: err?.message || String(err) });
    });
    child.on('close', (code) => {
      if (code === 0) finish({ ok: true });
      else finish({ ok: false, error: stderr.trim() || `git update-ref exited with code ${code}` });
    });

    try {
      child.stdin?.end(stdinPayload, 'utf8');
    } catch (err) {
      finish({ ok: false, error: err?.message || String(err) });
    }
  });
}

/**
 * @feature config-writes
 * @boundary Deletes planned stale state files and atomically writes the related records.
 */
async function applyStateBloatFix(plan, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const check = verifyNoSymlinkedAncestors(plan.anchorDir, plan.targetPath, 'harness state directory', platform);
  if (!check.ok) {
    return { ...plan, ok: false, status: 'failed', error: check.error };
  }

  // Revalidate EVERY candidate file's ancestor chain, identity, and retention eligibility before backup & deletion!
  const verifiedEntries = [];
  const skippedChanged = [];
  for (const entry of plan.toPrune) {
    const abs = path.resolve(entry.path);
    const anc = verifyNoSymlinkedAncestors(check.realDir, abs, 'state file', platform);
    if (!anc.ok) {
      skippedChanged.push(`${entry.relPath}: ${anc.error}`);
      continue;
    }
    const lst = lstatSafe(abs);
    if (!lst || lst.isSymbolicLink() || !lst.isFile()) {
      skippedChanged.push(`${entry.relPath}: no longer a regular file`);
      continue;
    }
    const unchanged =
      lst.mtimeMs === entry.mtimeMs &&
      lst.size === entry.sizeBytes &&
      (entry.ino === 0 || (lst.ino === entry.ino && lst.dev === entry.dev)) &&
      (plan.cutoffMs === undefined || lst.mtimeMs < plan.cutoffMs);
    if (!unchanged) {
      skippedChanged.push(`${entry.relPath}: modified since preview`);
      continue;
    }
    verifiedEntries.push({ ...entry, abs });
  }

  if (verifiedEntries.length === 0) {
    return {
      ...plan,
      ok: true,
      status: 'noop',
      warnings: skippedChanged,
      message: 'No eligible unchanged state files remained to prune',
    };
  }

  const warnings = [...skippedChanged];
  let backupId = null;
  const manifestReasonByPath = new Map();
  let backedUpCount = 0;
  let manifestOnlyCount = 0;

  // For non-git state files (file-history, debug, tmp), pre-classify with backup.js's own rules
  // and size content backup within the store budget, recording binary/oversized/overflow files manifest-only (#341)
  if (!plan.isCodexTurnDiffs) {
    const backupMod = await loadLazyMod('backup', BACKUP_MOD_URL);
    const classifyFn = backupMod.classifyBackupTargetEligibility;
    const backupable = [];
    const safeVerified = [];
    let preIneligibleCount = 0;

    for (const f of verifiedEntries) {
      if (backupMod.isProtectedBackupAuthPath?.(f.abs)) {
        warnings.push(`Skipped ${f.relPath}: protected auth file`);
        continue;
      }
      const cls = classifyFn(f.abs, {
        configDir: opts.configDir,
        backupDir: opts.backupDir,
        checkContent: true,
      });
      if (!cls.eligible && cls.reason === 'protected-auth') {
        warnings.push(`Skipped ${f.relPath}: protected auth file`);
        continue;
      }
      safeVerified.push(f);
      if (cls.eligible) {
        backupable.push(f);
      } else if (BENIGN_MANIFEST_ONLY_REASONS.has(cls.reason)) {
        preIneligibleCount++;
        manifestReasonByPath.set(normalizeFsPath(f.abs), cls.reason);
      } else {
        return {
          ...plan,
          ok: false,
          status: 'failed',
          error: `Aborted: state file ${f.relPath} is not backup-eligible (${cls.reason})`,
        };
      }
    }

    verifiedEntries.length = 0;
    verifiedEntries.push(...safeVerified);
    if (verifiedEntries.length === 0) {
      return {
        ...plan,
        ok: true,
        status: 'noop',
        warnings,
        message: 'No eligible unchanged state files remained to prune',
      };
    }

    if (preIneligibleCount > 0) {
      warnings.push(
        `Skipped full content backup for ${preIneligibleCount} manifest-only file(s) (binary, > ${formatBytes(MAX_BACKUP_FILE_BYTES)}, or .log/ephemeral); prune manifest recorded`
      );
    }

    if (backupable.length > 0 && opts.skipContentBackup !== true) {
      const contentBackupBudgetBytes = resolveStateBloatBackupBudgetBytes(backupMod.MAX_STORE_BYTES, opts);
      const backup = await invokeBackupStrict(
        'doctor-fix-state-bloat',
        backupable.map((f) => f.abs),
        {
          ...opts,
          maxSnapshotCompressedBytes: contentBackupBudgetBytes,
          stopAtStoreCap: true,
          note: `Before pruning ${backupable.length} aged state file(s) in ${path.basename(check.realDir)}`,
        }
      );
      if (!backup.ok) {
        return { ...plan, ok: false, status: 'failed', error: `Aborted: ${backup.error}` };
      }
      backupId = backup.backupId;
      const storeCapSkipped = Array.isArray(backup.storeCapSkipped) ? backup.storeCapSkipped : [];
      for (const sk of storeCapSkipped) {
        if (typeof sk?.path === 'string') {
          manifestReasonByPath.set(normalizeFsPath(path.resolve(sk.path)), 'store-cap');
        }
      }
      if (storeCapSkipped.length > 0) {
        warnings.push(
          `Content backup reached store budget (${formatBytes(contentBackupBudgetBytes)}); ${storeCapSkipped.length} additional aged file(s) recorded manifest-only`
        );
      }
      backedUpCount = Math.max(0, backupable.length - storeCapSkipped.length);
      manifestOnlyCount = verifiedEntries.length - backedUpCount;
    } else {
      for (const f of backupable) {
        manifestReasonByPath.set(normalizeFsPath(f.abs), 'skip-content-backup');
      }
      backedUpCount = 0;
      manifestOnlyCount = verifiedEntries.length;
    }
  } else {
    backedUpCount = 0;
    manifestOnlyCount = verifiedEntries.length;
  }

  // Validate backup store (honoring HM_BACKUP_DIR and rejecting symlinked backup dirs) and catch manifest write errors cleanly
  const storeRes = await resolveValidatedBackupStoreDir(opts);
  if (!storeRes.ok) {
    return { ...plan, ok: false, status: 'failed', backupId, error: `Aborted: ${storeRes.error}` };
  }
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const tok = crypto.randomBytes(4).toString('hex');
  const manifestPath = path.join(storeRes.backupDir, `state-bloat-prune-${ts}-${tok}.json`);

  try {
    writeFileAtomic(
      manifestPath,
      JSON.stringify(
        {
          action: 'doctor-fix-state-bloat',
          timestamp: new Date().toISOString(),
          targetDir: check.realDir,
          retentionDays: plan.retentionDays,
          keptCount: plan.keptCount,
          backupId,
          backupCoverage: { backedUpCount, manifestOnlyCount },
          plannedPruneCount: verifiedEntries.length,
          entries: verifiedEntries.map((f) => {
            const skipReason = plan.isCodexTurnDiffs ? 'git-ref' : manifestReasonByPath.get(normalizeFsPath(f.abs)) || null;
            return {
              relPath: f.relPath,
              sizeBytes: f.sizeBytes,
              mtimeMs: f.mtimeMs,
              backupCoverage: skipReason ? 'manifest-only' : 'snapshot',
              ...(skipReason ? { skipReason } : {}),
              ...(f.refName ? { refName: f.refName, expectedOid: f.expectedOid } : {}),
            };
          }),
        },
        null,
        2
      ) + '\n',
      { mode: 0o600, platform, tmpPrefix: '.hm-prune-bak' }
    );
  } catch (err) {
    return {
      ...plan,
      ok: false,
      status: 'failed',
      backupId,
      error: `Failed to write prune manifest (no files deleted): ${err?.message || String(err)}`,
    };
  }

  let prunedCount = 0;
  let freedBytes = 0;
  const errors = [];
  const deletedFiles = [];

  if (plan.isCodexTurnDiffs && opts.useGit !== false) {
    // NEVER fall back to raw unlinkSync for Codex turn-diff refs in real Git mode!
    const gitRoot = plan.anchorDir;
    const gitDirCheck = verifyNoSymlinkedAncestors(gitRoot, path.join(gitRoot, '.git'), 'git directory', platform);
    const gitHeadStat = gitDirCheck.ok ? lstatSafe(path.join(gitDirCheck.realDir, 'HEAD')) : null;
    if (!gitDirCheck.ok || !gitHeadStat || gitHeadStat.isSymbolicLink() || !gitHeadStat.isFile()) {
      return {
        ...plan,
        ok: false,
        status: 'failed',
        manifestPath,
        error: 'Aborted: verified .git repository directory/HEAD not found (refusing raw ref unlink)',
      };
    }

    const { resolveStandaloneInstallerCommand } = await loadLazyMod('utilities', UTILITIES_MOD_URL);
    const gitResolved = resolveStandaloneInstallerCommand('git', {
      platform,
      env: opts.env,
      homeDir: opts.homeDir,
      cwd: gitRoot,
      processCwd: process.cwd(),
    });
    if (!gitResolved.ok || !gitResolved.path) {
      return {
        ...plan,
        ok: false,
        status: 'failed',
        manifestPath,
        error: gitResolved.error || 'Trusted git executable not found to safely prune turn-diff refs',
      };
    }

    for (let offset = 0; offset < verifiedEntries.length; offset += GIT_UPDATE_REF_BATCH_SIZE) {
      const batch = verifiedEntries.slice(offset, offset + GIT_UPDATE_REF_BATCH_SIZE);
      const batchRes = await runGitUpdateRefBatchDelete(gitResolved.path, gitRoot, gitDirCheck.realDir, batch, {
        env: gitResolved.env,
        signal: opts.signal,
      });
      if (batchRes.ok) {
        prunedCount += batch.length;
        freedBytes += batch.reduce((s, e) => s + e.sizeBytes, 0);
      } else {
        errors.push(batchRes.error || 'git update-ref batch failed');
        if (batchRes.aborted) break;
      }
    }
  } else {
    for (const entry of verifiedEntries) {
      const anc = verifyNoSymlinkedAncestors(check.realDir, entry.abs, 'state file', platform);
      if (!anc.ok) {
        warnings.push(`Skipped ${entry.relPath}: ${anc.error}`);
        continue;
      }
      const lst = lstatSafe(entry.abs);
      if (
        !lst ||
        lst.isSymbolicLink() ||
        !lst.isFile() ||
        lst.mtimeMs !== entry.mtimeMs ||
        lst.size !== entry.sizeBytes ||
        (entry.ino !== 0 && (lst.ino !== entry.ino || lst.dev !== entry.dev))
      ) {
        warnings.push(`Skipped ${entry.relPath}: file changed before deletion`);
        continue;
      }
      try {
        fs.unlinkSync(entry.abs);
        prunedCount++;
        freedBytes += lst.size;
        deletedFiles.push(entry.abs);
      } catch (err) {
        errors.push(`${entry.relPath}: ${err?.message || String(err)}`);
      }
    }
    if (deletedFiles.length > 0) {
      removeEmptiedParentDirs(check.realDir, deletedFiles, platform);
    }
  }

  if (errors.length > 0 && prunedCount === 0) {
    return {
      ...plan,
      ok: false,
      status: 'failed',
      prunedCount: 0,
      freedBytes: 0,
      backupId,
      manifestPath,
      warnings: [...warnings, ...errors],
      error: `Failed to prune state entries: ${errors.slice(0, 3).join('; ')}`,
    };
  }

  const allWarnings = [...warnings, ...errors];
  return {
    ...plan,
    ok: errors.length === 0,
    status: errors.length === 0 ? 'applied' : 'failed',
    prunedCount,
    freedBytes,
    backupId,
    manifestPath,
    backupCoverage: { backedUpCount, manifestOnlyCount },
    ...(allWarnings.length > 0 ? { warnings: allWarnings } : {}),
    ...(errors.length > 0 ? { error: `Pruned ${prunedCount}, failed ${errors.length}: ${errors[0]}` } : {}),
    message: `Pruned ${prunedCount} aged entry(ies), freed ${formatBytes(freedBytes)}${backupId ? ` (backup: ${backupId})` : ''} (manifest: ${path.basename(manifestPath)})`,
  };
}

// ═════════════════════════════════════════════════════════════════════════════
// Tier 2 Fixer 4: lsp-broken & toolchain (catalog install command preview + exec)
// ═════════════════════════════════════════════════════════════════════════════

const TOOLCHAIN_TO_UTILITY_ID = Object.freeze({
  node: 'util-node',
  npm: 'util-node',
  npx: 'util-node',
  git: 'util-git',
  go: 'util-go',
  cargo: 'util-rustup',
  rustup: 'util-rustup',
  uv: 'util-uv',
  uvx: 'util-uv',
  gh: 'util-gh',
  skills: 'util-skills-cli',
});

const TOOLCHAIN_CANONICAL_NAME = Object.freeze({
  node: 'node',
  npm: 'node',
  npx: 'node',
  git: 'git',
  go: 'go',
  cargo: 'cargo',
  rustup: 'cargo',
  uv: 'uv',
  uvx: 'uv',
});

// Minimal defensive fallback used only when active registry omits core utility entries (e.g. empty/synthetic registry).
const CORE_TOOLCHAIN_INSTALL_FALLBACKS = Object.freeze({
  node: {
    win32: { label: 'winget install --id OpenJS.NodeJS.LTS -e', cmd: 'winget', args: ['install', '--id', 'OpenJS.NodeJS.LTS', '-e'] },
    darwin: { label: 'brew install node', cmd: 'brew', args: ['install', 'node'] },
    linux: { label: 'brew install node', cmd: 'brew', args: ['install', 'node'] },
  },
  git: {
    win32: { label: 'winget install --id Git.Git -e', cmd: 'winget', args: ['install', '--id', 'Git.Git', '-e'] },
    darwin: { label: 'brew install git', cmd: 'brew', args: ['install', 'git'] },
    linux: { label: 'brew install git', cmd: 'brew', args: ['install', 'git'] },
  },
  go: {
    win32: { label: 'winget install --id GoLang.Go -e', cmd: 'winget', args: ['install', '--id', 'GoLang.Go', '-e'] },
    darwin: { label: 'brew install go', cmd: 'brew', args: ['install', 'go'] },
    linux: { label: 'brew install go', cmd: 'brew', args: ['install', 'go'] },
  },
  cargo: {
    win32: { label: 'winget install --id Rustlang.Rustup -e', cmd: 'winget', args: ['install', '--id', 'Rustlang.Rustup', '-e'] },
    darwin: { label: 'brew install rustup', cmd: 'brew', args: ['install', 'rustup'] },
    linux: { label: 'brew install rustup', cmd: 'brew', args: ['install', 'rustup'] },
  },
  uv: {
    win32: { label: 'winget install --id astral-sh.uv -e', cmd: 'winget', args: ['install', '--id', 'astral-sh.uv', '-e'] },
    darwin: { label: 'brew install uv', cmd: 'brew', args: ['install', 'uv'] },
    linux: { label: 'brew install uv', cmd: 'brew', args: ['install', 'uv'] },
  },
});

function matchLspCatalogEntryExact(entries, lsp, discoverQuery) {
  const exactIds = [lsp.id, lsp.command, discoverQuery]
    .filter((x) => typeof x === 'string' && x.trim())
    .map((x) => x.trim().toLowerCase());
  const exactNames = [lsp.name]
    .filter((x) => typeof x === 'string' && x.trim())
    .map((x) => x.trim().toLowerCase());

  // Pass 1: exact match on id, checkCmd, or npmPkg across the whole catalog
  const pass1 = entries.filter((e) => {
    const keys = [e.id, e.checkCmd, e.npmPkg].filter((x) => typeof x === 'string').map((x) => x.trim().toLowerCase());
    return exactIds.some((n) => keys.includes(n));
  });
  if (pass1.length === 1) return pass1[0];
  if (pass1.length > 1) return null; // Ambiguous

  // Pass 2: exact match on command base name (e.g. `pyright-langserver` -> `pyright` when `checkCmd` starts with `pyright-langserver` or equals it)
  const strippedCmds = exactIds.map((c) => c.replace(/-langserver$|-language-server$|-lsp$/, ''));
  const pass2 = entries.filter((e) => {
    const keys = [e.id?.replace(/^lsp-/, ''), e.checkCmd, e.npmPkg]
      .filter((x) => typeof x === 'string')
      .map((x) => x.trim().toLowerCase());
    return strippedCmds.some((s) => s && keys.includes(s));
  });
  if (pass2.length === 1) return pass2[0];
  if (pass2.length > 1) return null;

  // Pass 3: exact normalized name match
  const pass3 = entries.filter((e) => typeof e.name === 'string' && exactNames.includes(e.name.trim().toLowerCase()));
  return pass3.length === 1 ? pass3[0] : null;
}

async function resolveCatalogInstallForItem(item, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  let registry = opts.registry;
  if (!registry) {
    const regMod = await loadLazyMod('registry', REGISTRY_MOD_URL);
    registry = regMod.getActiveRegistry();
  }
  const { resolveStandaloneUtilityInstallAction } = await loadLazyMod('utilities', UTILITIES_MOD_URL);

  if (item?.kind === 'lsp-broken') {
    const lsp = item.lsp || {};
    const entries = Array.isArray(registry?.lsps) ? registry.lsps : [];
    const matched = matchLspCatalogEntryExact(entries, lsp, item.discoverQuery);
    if (matched) {
      const act = resolveStandaloneUtilityInstallAction(matched, { platform });
      return {
        entry: matched,
        installAction: act,
        discoverFilter: 'lsp',
        discoverQuery: matched.checkCmd || matched.name || item.discoverQuery || '',
      };
    }
    return {
      entry: null,
      installAction: null,
      discoverFilter: 'lsp',
      discoverQuery: item.discoverQuery || lsp.command || lsp.name || '',
    };
  }

  if (item?.kind === 'toolchain') {
    const toolName = String(item?.toolchain?.name || '').trim().toLowerCase();
    const targetUtilId = Object.hasOwn(TOOLCHAIN_TO_UTILITY_ID, toolName) ? TOOLCHAIN_TO_UTILITY_ID[toolName] : null;
    const queryName = Object.hasOwn(TOOLCHAIN_CANONICAL_NAME, toolName) ? TOOLCHAIN_CANONICAL_NAME[toolName] : toolName;
    const utilities = Array.isArray(registry?.utilities) ? registry.utilities : [];
    const matched =
      (targetUtilId
        ? utilities.find((u) => typeof u?.id === 'string' && u.id.trim().toLowerCase() === targetUtilId)
        : null) ||
      utilities.find((u) => {
        const alt = Array.isArray(u?.altCmds) ? u.altCmds : [];
        const hay = [u?.id, u?.checkCmd, ...alt, u?.name]
          .filter((x) => typeof x === 'string')
          .map((x) => x.trim().toLowerCase());
        return hay.includes(toolName) || hay.includes(queryName) || hay.includes(`util-${queryName}`);
      }) ||
      null;
    if (matched) {
      const resolveOpts = {
        ...(typeof opts.platform === 'string' ? { platform: opts.platform } : {}),
        ...(opts.brewCmd !== undefined ? { brewCmd: opts.brewCmd } : {}),
        ...(opts.hasBrew !== undefined ? { hasBrew: opts.hasBrew } : {}),
      };
      const act = resolveStandaloneUtilityInstallAction(matched, resolveOpts);
      if (act) {
        return {
          entry: matched,
          installAction: act,
          discoverFilter: 'utility',
          discoverQuery: matched.checkCmd || queryName,
        };
      }
    }
    const fallbackGroup =
      !matched && Object.hasOwn(CORE_TOOLCHAIN_INSTALL_FALLBACKS, queryName)
        ? CORE_TOOLCHAIN_INSTALL_FALLBACKS[queryName]
        : null;
    let fallback =
      fallbackGroup && Object.hasOwn(fallbackGroup, platform) ? fallbackGroup[platform] : null;
    if (fallback?.cmd === 'brew' && (opts.hasBrew === false || opts.brewCmd === null)) {
      fallback = null;
    }
    return {
      entry: matched || null,
      installAction: fallback ? { ...fallback, args: [...fallback.args] } : null,
      discoverFilter: 'utility',
      discoverQuery: queryName,
    };
  }

  return { entry: null, installAction: null, discoverFilter: 'all', discoverQuery: '' };
}

async function planInstallFix(item, opts = {}) {
  const resolved = await resolveCatalogInstallForItem(item, opts);
  const base = {
    kind: item?.kind || 'toolchain',
    key: item?.key || `${item?.kind}:${resolved.discoverQuery}`,
    title: item?.title || 'Install missing component',
    fixTier: FIX_TIERS.CONFIRM_WITH_DIFF,
    targetPath: null,
    discoverFilter: resolved.discoverFilter,
    discoverQuery: resolved.discoverQuery,
    installAction: resolved.installAction,
    item,
  };

  if (!resolved.installAction?.cmd) {
    return {
      ...base,
      ok: true,
      status: 'skipped',
      reason: `No unambiguous automated installer available for ${resolved.discoverQuery || item?.title} on this platform (open Discover or install manually)`,
    };
  }

  const label = resolved.installAction.label || [resolved.installAction.cmd, ...(resolved.installAction.args || [])].join(' ');
  return {
    ...base,
    ok: true,
    status: 'planned',
    summary: `Install via \`${label}\``,
    previewLines: [
      `Target:  ${item?.title || resolved.discoverQuery}`,
      `Command: ${label}`,
      'Note:    Executes directly with shell: false after confirmation',
    ],
  };
}

/**
 * Run one installer step (`{ cmd, args, label }`) with shell: false: through `opts.runCommand` when
 * injected, else resolved outside the current checkout and streamed.
 * @returns {Promise<{ ok: boolean, error?: string }>}
 */
async function runInstallerStep(act, opts = {}) {
  const args = Array.isArray(act.args) ? act.args : [];
  if (typeof opts.runCommand === 'function') {
    const res = await opts.runCommand(act.cmd, args, { signal: opts.signal, onLine: opts.onLine });
    return res?.ok ? { ok: true } : { ok: false, error: res?.error || `Installer exited with code ${res?.code ?? 1}` };
  }
  const { resolveStandaloneInstallerCommand } = await loadLazyMod('utilities', UTILITIES_MOD_URL);
  const { runStreamingCommand } = await loadLazyMod('updater', UPDATER_MOD_URL);
  const resolvedCmd = resolveStandaloneInstallerCommand(act.cmd, {
    platform: opts.platform,
    env: opts.env,
    homeDir: opts.homeDir,
    cwd: opts.cwd,
    processCwd: process.cwd(),
  });
  if (!resolvedCmd.ok || !resolvedCmd.path) {
    return { ok: false, error: resolvedCmd.error || `Installer "${act.cmd}" not found on PATH` };
  }
  const res = await runStreamingCommand(resolvedCmd.path, args, {
    onLine: opts.onLine || (() => {}),
    signal: opts.signal,
    cwd: resolvedCmd.cwd || undefined,
    env: resolvedCmd.env || undefined,
  });
  return res?.ok ? { ok: true } : { ok: false, error: res?.error || `Installer exited with code ${res?.code ?? 1}` };
}

/**
 * @feature subprocess
 * @boundary Runs the planned install or repair commands through the injected command runner.
 */
async function applyInstallFix(plan, opts = {}) {
  const act = plan.installAction;
  if (!act?.cmd) {
    return { ...plan, ok: true, status: 'skipped', message: plan.reason || 'No automated installer available' };
  }
  const { isOfflineMode } = await loadLazyMod('net', NET_MOD_URL);
  if (isOfflineMode({ env: opts.env || process.env, offline: opts.offline })) {
    return {
      ...plan,
      ok: false,
      offline: true,
      status: 'failed',
      error: 'Offline mode is active (--offline / HM_OFFLINE=1 / offlineMode); package-manager install fixes are disabled.',
    };
  }
  const res = await runInstallerStep(act, opts);
  if (!res.ok) return { ...plan, ok: false, status: 'failed', error: res.error };
  return { ...plan, ok: true, status: 'applied', message: `Installed via \`${act.label || act.cmd}\`` };
}

/** Tier 2 Fixer 4c: manager-aware Node.js upgrade (#595, logic in doctor-fix-node.js). */
async function applyNodeUpgradeDoctorFix(plan, opts = {}) {
  const { isOfflineMode } = await loadLazyMod('net', NET_MOD_URL);
  return applyNodeUpgradeFix(plan, {
    offline: isOfflineMode({ env: opts.env || process.env, offline: opts.offline }),
    runStep: (step) => runInstallerStep(step, opts),
  });
}

// ═════════════════════════════════════════════════════════════════════════════
// Tier 2 Fixer 4b: lsp-unwired + lsp-broken repair (#631)
// ═════════════════════════════════════════════════════════════════════════════

const LSP_INSTALL_MOD_URL = new URL('./lsp-install.js', import.meta.url);
const LSPS_MOD_URL = new URL('./ecosystem/lsps.js', import.meta.url);
const LSP_WIRING_MOD_URL = new URL('./ecosystem/lsp-wiring.js', import.meta.url);

/** A snapshot callback for `applyLspInstallPlan` that uses the Doctor's strict backup (#259). */
function lspDoctorSnapshot(action, opts) {
  return async (paths) => {
    if (paths.length === 0) return null;
    const backup = await invokeBackupStrict(action, paths, opts);
    if (!backup.ok) throw new Error(`Aborted: ${backup.error}`);
    return backup.backupId;
  };
}

function lspUnwiredHarnessIds(item, lspInstall) {
  return (Array.isArray(item?.missingHarnesses) ? item.missingHarnesses : []).filter((id) => lspInstall.LSP_INSTALL_HARNESS_IDS.includes(id));
}

async function planLspUnwiredFix(item, opts = {}) {
  const lspInstall = await loadLazyMod('lspInstall', LSP_INSTALL_MOD_URL);
  const lsp = item?.lsp || {};
  const base = {
    kind: 'lsp-unwired',
    key: item?.key || `lsp-unwired:${lsp.id}`,
    title: item?.title || 'Wire LSP into harnesses',
    fixTier: FIX_TIERS.CONFIRM_WITH_DIFF,
    targetPath: null,
    item,
  };
  const harnessIds = lspUnwiredHarnessIds(item, lspInstall);
  if (harnessIds.length === 0) return { ...base, ok: true, status: 'skipped', reason: 'No LSP-capable harness to wire' };
  const plan = lspInstall.planLspInstall({ id: lsp.id, name: lsp.name }, { harnessIds, homeDir: opts.homeDir, env: opts.env, platform: opts.platform });
  if (!plan.ok) return { ...base, ok: true, status: 'skipped', reason: plan.error };
  const writes = plan.targets.filter((t) => t.status === 'add' || t.status === 'replace');
  const lines = plan.targets.map((t) => `${t.label}: ${t.status} ${t.path} (${t.reason})`);
  if (writes.length === 0) return { ...base, ok: true, status: 'skipped', reason: lines.join('; ') };
  return {
    ...base,
    ok: true,
    status: 'planned',
    summary: `Wire ${lsp.name || plan.serverName} into ${writes.map((t) => t.label).join(', ')}`,
    previewLines: [`Command: ${plan.command}`, ...lines, 'Note:    A backup of each changed file runs first'],
  };
}

/**
 * @feature config-writes
 * @boundary Adds a catalog language server to the OpenCode and Claude Code LSP configs after a strict pre-mutation backup; never replaces a different existing entry.
 */
async function applyLspUnwiredFix(plan, opts = {}) {
  const lspInstall = await loadLazyMod('lspInstall', LSP_INSTALL_MOD_URL);
  const { getCatalogLspWiring } = await loadLazyMod('lspWiring', LSP_WIRING_MOD_URL);
  const item = plan.item || {};
  const lsp = item.lsp || {};
  const harnessIds = lspUnwiredHarnessIds(item, lspInstall);
  // Plan again: the files may have changed since the preview.
  const fresh = lspInstall.planLspInstall({ id: lsp.id, name: lsp.name }, { harnessIds, homeDir: opts.homeDir, env: opts.env, platform: opts.platform });
  if (!fresh.ok) return { ...plan, ok: false, status: 'failed', error: fresh.error };
  let applied;
  try {
    applied = await lspInstall.applyLspInstallPlan(fresh, { signal: opts.signal, snapshot: lspDoctorSnapshot('doctor-fix-lsp-unwired', opts) });
  } catch (err) {
    if (opts.signal?.aborted || err?.name === 'AbortError') throw err;
    return { ...plan, ok: false, status: 'failed', error: String(err?.message || err) };
  }
  const failed = applied.targets.filter((t) => t.status === 'error' || t.status === 'conflict');
  if (failed.length > 0) {
    return { ...plan, ok: false, status: 'failed', backupId: applied.backupId, error: failed.map((t) => `${t.label}: ${t.reason}`).join('; ') };
  }
  const verified = await lspInstall.verifyLspInstall(getCatalogLspWiring(lsp.id)?.command || lsp.command, harnessIds, { homeDir: opts.homeDir, env: opts.env });
  const labels = verified.map((id) => lspInstall.LSP_HARNESS_LABELS[id]).join(', ') || 'no harness';
  return {
    ...plan,
    ok: verified.length > 0,
    status: verified.length > 0 ? 'applied' : 'failed',
    backupId: applied.backupId,
    ...(verified.length > 0 ? { message: `Wired ${lsp.name} into ${labels}${applied.backupId ? ` (backup: ${applied.backupId})` : ''}` } : { error: 'Rescan found the server in no harness config' }),
  };
}

/**
 * A project OpenCode config (not the global one, not OPENCODE_CONFIG) may be committed, so Doctor never
 * writes a machine-specific absolute path into it.
 */
function isProjectLspConfig(lsp, opts) {
  if (lsp?.configFormat !== 'opencode' || !lsp.configPath) return false;
  const home = path.resolve(opts.homeDir || os.homedir());
  const cfg = path.resolve(lsp.configPath);
  const custom = String((opts.env || process.env).OPENCODE_CONFIG || '').trim();
  return path.dirname(cfg) !== path.join(home, '.config', 'opencode') && !(custom && path.resolve(custom) === cfg);
}

/** `env` with the usual toolchain bin directories appended to PATH (installers add them only for new shells). */
async function envWithToolBinDirs(opts) {
  const { getLspExtraBinDirs } = await loadLazyMod('lsps', LSPS_MOD_URL);
  const base = { ...(opts.env || process.env) };
  const key = Object.keys(base).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
  const isWin = (opts.platform || process.platform) === 'win32';
  const extra = [
    ...getLspExtraBinDirs(path.resolve(opts.homeDir || os.homedir())),
    ...(isWin ? ['C:\\Program Files\\Go\\bin', 'C:\\Program Files\\nodejs'] : ['/usr/local/go/bin', '/opt/homebrew/bin', '/home/linuxbrew/.linuxbrew/bin']),
  ];
  base[key] = [String(base[key] || ''), ...extra].filter(Boolean).join(isWin ? ';' : ':');
  return base;
}

/** The config edit for a configured LSP whose command does not resolve, or null. */
function lspRewriteSpec(lsp, command) {
  if (!lsp?.configPath || !lsp.configKey || lsp.unparsedCommand) return null;
  if (lsp.configFormat !== 'opencode' && lsp.configFormat !== 'claude-plugin') return null;
  return { configPath: lsp.configPath, format: lsp.configFormat, key: lsp.configKey, command };
}

async function findLspReplacementBinary(lsp, opts) {
  const lspInstall = await loadLazyMod('lspInstall', LSP_INSTALL_MOD_URL);
  const { lspCommandBase } = await loadLazyMod('lspWiring', LSP_WIRING_MOD_URL);
  const base = lspCommandBase(lsp?.command);
  if (!base || base === '(unparsed command)') return null;
  const hit = lspInstall.resolveLspBinary({ command: base }, { homeDir: path.resolve(opts.homeDir || os.homedir()), env: opts.env, platform: opts.platform });
  return hit.ok ? hit : null;
}

async function planLspBrokenFix(item, opts = {}) {
  const lspInstall = await loadLazyMod('lspInstall', LSP_INSTALL_MOD_URL);
  const lsp = item?.lsp || {};
  const home = path.resolve(opts.homeDir || os.homedir());
  // 1. A configured command that points at a missing file, while the binary exists elsewhere: rewrite it.
  const configured = Boolean(lsp.configFormat && lsp.configPath && lsp.configKey) && !lsp.healthError;
  const replacement = configured && !lsp.unparsedCommand ? await findLspReplacementBinary(lsp, opts) : null;
  if (replacement && replacement.command !== lsp.command) {
    const projectCfg = isProjectLspConfig(lsp, opts);
    if (projectCfg && path.isAbsolute(replacement.command)) {
      return {
        kind: 'lsp-broken',
        key: item?.key,
        title: item?.title || 'Repair LSP command',
        fixTier: FIX_TIERS.CONFIRM_WITH_DIFF,
        targetPath: lsp.configPath,
        item,
        ok: true,
        status: 'skipped',
        reason: `${lspInstall.tildePath(lsp.configPath, home)} is a project file that may be committed; Doctor does not write a path from this machine into it`,
        remediationSteps: [
          `Put ${path.basename(replacement.path)} on PATH and set the command of lsp.${lsp.configKey} to its bare name, or set the path by hand.`,
        ],
      };
    }
    const spec = lspRewriteSpec(lsp, replacement.command);
    const rw = spec ? lspInstall.planLspCommandRewrite({ ...spec, homeDir: home }) : { ok: false, error: 'unsupported config format' };
    const base = { kind: 'lsp-broken', key: item?.key, title: item?.title || 'Repair LSP command', fixTier: FIX_TIERS.CONFIRM_WITH_DIFF, targetPath: lsp.configPath, item };
    if (!rw.ok) return { ...base, ok: true, status: 'skipped', reason: `Cannot rewrite the command: ${rw.error}` };
    return {
      ...base,
      ok: true,
      status: 'planned',
      fixMode: 'rewrite',
      rewriteSpec: spec,
      installAction: null,
      summary: `Point ${lsp.configKey} at ${rw.after}`,
      previewLines: [
        `Config:  ${rw.path}${projectCfg ? ' (project file)' : ''}`,
        `- command: ${rw.before}`,
        `+ command: ${rw.after}`,
        'Note:    A backup of the config runs first',
      ],
    };
  }
  // 2. Reinstall from the catalog, installing a missing prerequisite (go, uv, npm, cargo) first.
  const plan = /** @type {any} */ (await planInstallFix(item, opts));
  if (plan.status !== 'planned') {
    if (lsp.unparsedCommand) {
      return { ...plan, reason: 'The LSP command could not be parsed; edit it in the config by hand', remediationSteps: [`Open ${lspInstall.tildePath(lsp.configPath || '', home)} and fix the command of "${lsp.configKey}".`] };
    }
    // A custom (non-catalog) server: say how to fix it instead of failing.
    const where = lsp.configPath ? lspInstall.tildePath(lsp.configPath, home) : 'its config';
    const rootKey = lsp.configFormat === 'claude-plugin' ? 'lspServers' : 'lsp';
    return {
      ...plan,
      reason: `${lsp.command || lsp.name} is not in the hm catalog, so Doctor cannot install it`,
      remediationSteps: [
        `Install ${lsp.command || lsp.name} and make sure it is on PATH, then run Doctor again.`,
        ...(lsp.configKey ? [`Or turn this server off: set "disabled": true on ${rootKey}.${lsp.configKey} in ${where}.`] : []),
      ],
    };
  }
  const act = plan.installAction;
  const resolveInstaller =
    typeof opts.resolveInstallerCommand === 'function'
      ? opts.resolveInstallerCommand
      : (await loadLazyMod('utilities', UTILITIES_MOD_URL)).resolveStandaloneInstallerCommand;
  const installer = resolveInstaller(act.cmd, { platform: opts.platform, env: opts.env, homeDir: opts.homeDir, cwd: opts.cwd, processCwd: process.cwd() });
  let prereqAction = null;
  if (!installer.ok) {
    const prereq = await resolveCatalogInstallForItem({ kind: 'toolchain', toolchain: { name: act.cmd } }, opts);
    if (!prereq.installAction?.cmd) {
      return { ...plan, status: 'skipped', reason: `${act.cmd} is needed to run \`${act.label || act.cmd}\`, but it is not installed and hm has no installer for it here` };
    }
    prereqAction = prereq.installAction;
  }
  const rewriteSpec = configured ? lspRewriteSpec(lsp, null) : null;
  return {
    ...plan,
    fixMode: 'install',
    prereqAction,
    rewriteSpec,
    ...(prereqAction
      ? {
          summary: `Install ${act.cmd} via \`${prereqAction.label || prereqAction.cmd}\`, then \`${act.label || act.cmd}\``,
          previewLines: [`Prereq:  ${prereqAction.label || prereqAction.cmd} (${act.cmd} is missing)`, ...plan.previewLines],
        }
      : {}),
  };
}

async function writeLspRewrite(spec, opts) {
  const lspInstall = await loadLazyMod('lspInstall', LSP_INSTALL_MOD_URL);
  const home = path.resolve(opts.homeDir || os.homedir());
  const rw = lspInstall.planLspCommandRewrite({ ...spec, homeDir: home });
  if (!rw.ok) return { ok: false, error: rw.error };
  const backup = await invokeBackupStrict('doctor-fix-lsp-broken', [rw.file.absPath], opts);
  if (!backup.ok) return { ok: false, error: `Aborted: ${backup.error}` };
  const root = isPathInsideDir(rw.file.absPath, home) ? home : path.dirname(rw.file.absPath);
  const res = lspInstall.writeLspConfigFile(root, rw.file, opts.signal);
  if (!res.ok) return { ok: false, error: res.code === 'CONCURRENT_MODIFICATION' ? `${rw.path} changed during the fix; run Doctor again` : String(res.error || res.code) };
  return { ok: true, backupId: backup.backupId, after: rw.after, path: rw.path };
}

/** Scan LSPs again and report whether the repaired record is healthy now. */
async function rescanLspAfterFix(lsp, opts) {
  try {
    const { scanLsps } = await loadLazyMod('lsps', LSPS_MOD_URL);
    const recs = scanLsps({
      homeDir: opts.homeDir,
      ...(opts.env ? { env: opts.env, pathEnv: opts.env.PATH ?? opts.env.Path ?? '' } : {}),
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      useVersionCache: false,
      skipCacheWrite: true,
      probeVersions: Boolean(lsp.healthError),
    });
    try {
      const { invalidateInventoryCache } = await import('./inventory-cache.js');
      invalidateInventoryCache('ecosystem');
    } catch {
      // The TUI cache refreshes on its own.
    }
    const rec = recs.find((r) => r.id === lsp.id);
    if (!rec) return { found: false, healthy: false };
    return { found: true, healthy: !rec.broken, detail: rec.healthError || (rec.broken ? 'binary still not found' : null) };
  } catch (err) {
    return { found: false, healthy: false, detail: String(err?.message || err) };
  }
}

/**
 * @feature subprocess
 * @boundary Repairs a broken LSP: rewrites a configured command after a strict backup, or runs the planned prerequisite and catalog installers, then rescans.
 */
async function applyLspBrokenFix(plan, opts = {}) {
  const lsp = plan.item?.lsp || {};
  const messages = [];
  let backupId = null;
  if (plan.fixMode === 'rewrite') {
    const res = await writeLspRewrite(plan.rewriteSpec, opts);
    if (!res.ok) return { ...plan, ok: false, status: 'failed', error: res.error };
    backupId = res.backupId;
    messages.push(`Set ${plan.rewriteSpec.key} command to ${res.after} in ${res.path}`);
  } else {
    let installOpts = opts;
    if (plan.prereqAction?.cmd) {
      const pre = await applyInstallFix({ ...plan, installAction: plan.prereqAction }, opts);
      if (!pre.ok) return { ...plan, ok: false, status: 'failed', error: `Prerequisite install failed: ${pre.error}` };
      messages.push(pre.message);
      // The new tool may be in a directory that only new shells have on PATH.
      const env = await envWithToolBinDirs(opts);
      const resolveInstaller =
        typeof opts.resolveInstallerCommand === 'function'
          ? opts.resolveInstallerCommand
          : (await loadLazyMod('utilities', UTILITIES_MOD_URL)).resolveStandaloneInstallerCommand;
      const act = plan.installAction;
      if (!resolveInstaller(act.cmd, { platform: opts.platform, env, homeDir: opts.homeDir, cwd: opts.cwd, processCwd: process.cwd() })?.ok) {
        return {
          ...plan,
          ok: true,
          status: 'applied',
          needsRerun: true,
          message: `${pre.message}; ${act.cmd} is not on PATH yet, so open a new shell and run Doctor again to install ${lsp.name || 'the LSP'}`,
        };
      }
      installOpts = { ...opts, env };
    }
    const res = await applyInstallFix(plan, installOpts);
    if (!res.ok || res.status !== 'applied') return res;
    messages.push(res.message);
    if (plan.rewriteSpec) {
      const replacement = await findLspReplacementBinary(lsp, opts);
      if (replacement && replacement.command !== lsp.command && isProjectLspConfig(lsp, opts) && path.isAbsolute(replacement.command)) {
        messages.push(`left the project file ${plan.rewriteSpec.key} command unchanged; set it to ${path.basename(replacement.path)} with that binary on PATH`);
      } else if (replacement && replacement.command !== lsp.command) {
        const rw = await writeLspRewrite({ ...plan.rewriteSpec, command: replacement.command }, opts);
        if (!rw.ok) return { ...plan, ok: false, status: 'failed', error: `Installed, but the config was not updated: ${rw.error}` };
        backupId = rw.backupId;
        messages.push(`Set ${plan.rewriteSpec.key} command to ${rw.after} in ${rw.path}`);
      }
    }
  }
  const rescan = await rescanLspAfterFix(lsp, opts);
  if (rescan.found && !rescan.healthy) {
    return { ...plan, ok: false, status: 'failed', backupId, rescan, error: `${messages.join('; ')}; the rescan still reports ${lsp.name || 'the LSP'} as broken (${rescan.detail})` };
  }
  const tail = rescan.found ? 'rescan: healthy' : 'rescan did not find it; open a new shell if the installer changed PATH';
  return { ...plan, ok: true, status: 'applied', backupId, rescan, message: `${messages.join('; ')} (${tail})` };
}

// ═════════════════════════════════════════════════════════════════════════════
// Tier 2 Fixer 5: duplicate (duplicate harness installation — reuses unattended dedupe safety checks)
// ═════════════════════════════════════════════════════════════════════════════

async function checkDuplicateActiveCopySafety(harness, dup) {
  const { getDedupeActiveCopyUnsafeReason } = await loadLazyMod('cliDoctor', CLI_DOCTOR_MOD_URL);
  const activeCopy = {
    role: 'ACTIVE',
    source: harness?.source || '',
    path: harness?.activePath || '',
    version: harness?.installedVersion || '',
  };
  return getDedupeActiveCopyUnsafeReason(harness, activeCopy, [dup]);
}

async function planDuplicateHarnessFix(item) {
  const h = item?.harness;
  const dup = item?.duplicate;
  const base = {
    kind: 'duplicate',
    key: item?.key || `dup:${h?.id || 'harness'}:${dup?.path || ''}`,
    title: item?.title || 'Remove duplicate harness installation',
    fixTier: FIX_TIERS.CONFIRM_WITH_DIFF,
    targetPath: dup?.path || item?.path || null,
    item,
  };
  if (!h || !dup?.removeAction) {
    return { ...base, ok: true, status: 'skipped', reason: 'Duplicate install has no automated removal action' };
  }
  const unsafeReason = await checkDuplicateActiveCopySafety(h, dup);
  if (unsafeReason) {
    return {
      ...base,
      ok: true,
      status: 'skipped',
      reason: `Refusing automatic duplicate removal for ${h.name || h.id}: ${unsafeReason}`,
    };
  }
  return {
    ...base,
    ok: true,
    status: 'planned',
    estimatedBytes: Number(dup.sizeBytes || 0),
    summary: `Remove duplicate ${h.name || h.id} (${dup.source}) via ${dup.removeAction.label}`,
    previewLines: [
      `Kept:   ${h.source || 'active'} (${h.activePath || ''})`,
      `Remove: ${dup.source || 'duplicate'} (${dup.path || ''})`,
      `Action: ${dup.removeAction.label}`,
    ],
  };
}

/**
 * Run a duplicate removal only after its pre-mutation backup succeeded (#259).
 * @param {any} harness
 * @param {any} opts
 * @param {() => Promise<any>} remove
 */
export async function applyDuplicateWithBackup(harness, opts, remove) {
  const preBackup =
    opts.preBackup ||
    (async () => {
      const auto = await loadLazyMod('autoBackup', AUTO_BACKUP_MOD_URL);
      // A fix-all run shares one dedupe snapshot across its duplicate removals.
      if (opts.batches?.duplicate) return auto.snapshotForBatch(opts.batches.duplicate, 'dedupe', { signal: opts.signal });
      return auto.snapshotBeforeMutation('dedupe', await auto.harnessBackupTargetsAsync([harness?.id]), { signal: opts.signal });
    });
  const backup = await preBackup();
  if (opts.signal?.aborted) return { ok: false, cancelled: true, error: 'Cancelled' };
  if (!backup.ok && !opts.force) {
    return {
      ok: false,
      error: `Pre-mutation backup failed (${backup.error}); nothing was removed. Use \`hm dedupe ${harness?.id} --force\` to override.`,
    };
  }
  return remove();
}

async function applyDuplicateHarnessFix(plan, opts = {}) {
  const h = plan.item?.harness;
  const dup = plan.item?.duplicate;
  const unsafeReason = await checkDuplicateActiveCopySafety(h, dup);
  if (unsafeReason) {
    return { ...plan, ok: false, status: 'failed', error: `Aborted duplicate removal: ${unsafeReason}` };
  }
  const { runDedupeRemovalPlan, removeInstallAction } = await loadLazyMod('updater', UPDATER_MOD_URL);
  const remove = () =>
    runDedupeRemovalPlan([dup], {
      onLine: opts.onLine || (() => {}),
      signal: opts.signal,
      showHeaders: false,
      removeAction: opts.removeInstallAction || removeInstallAction,
    });
  const { watchKeptInstall } = await loadLazyMod('autoBackup', AUTO_BACKUP_MOD_URL);
  const checkKept = h?.activePath && fs.existsSync(h.activePath) ? watchKeptInstall(h.activePath) : null;
  const removeIfStillSafe = async () => {
    // The backup takes time: repeat the kept-copy and overlap checks right before removal.
    const reason = (await checkDuplicateActiveCopySafety(h, dup)) ?? (await checkKept?.([dup?.removeAction], opts.signal));
    return reason ? { ok: false, error: `Aborted duplicate removal: ${reason}` } : remove();
  };
  // An injected remover brings its own guard (tests, embedding callers).
  const res =
    opts.removeInstallAction && !opts.preBackup ? await remove() : await applyDuplicateWithBackup(h, opts, removeIfStillSafe);
  if (!res?.ok) {
    return { ...plan, ok: false, status: 'failed', error: res?.error || 'Duplicate removal failed' };
  }
  return {
    ...plan,
    ok: true,
    status: 'applied',
    freedBytes: Number(dup?.sizeBytes || 0),
    message: `Removed duplicate ${h?.name || ''} (${dup?.source || ''})`,
  };
}

// ═════════════════════════════════════════════════════════════════════════════
// Tier 2 Fixer 6: hm-shadowed (shadowed hm installs on PATH — #362)
// ═════════════════════════════════════════════════════════════════════════════

const HM_SHADOWED_CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const HM_SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const HM_INSTALL_TYPE_KEEP_RANK = Object.freeze({
  npm: 3,
  homebrew: 3,
  git: 2,
  manual: 1,
  release: 0,
});

function extractRawHmShadowedInstalls(item) {
  if (!item || typeof item !== 'object') return [];
  const rawList = [];
  if (item.activeInstall && typeof item.activeInstall === 'object') {
    rawList.push(item.activeInstall);
  }
  if (Array.isArray(item.shadowedInstalls)) {
    for (const sh of item.shadowedInstalls) {
      if (sh && typeof sh === 'object') rawList.push(sh);
    }
  }
  if (rawList.length === 0) {
    const fallback = Array.isArray(item.allInstalls)
      ? item.allInstalls
      : Array.isArray(item.installs)
        ? item.installs
        : [];
    for (const inst of fallback) {
      if (inst && typeof inst === 'object') rawList.push(inst);
    }
  }
  const seen = new Set();
  const deduped = [];
  for (const inst of rawList) {
    const key = [
      inst.execPath ? normalizeFsPath(path.resolve(inst.execPath)) : '',
      inst.installDir ? normalizeFsPath(path.resolve(inst.installDir)) : '',
      String(inst.installType || ''),
    ].join('|');
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    deduped.push(inst);
  }
  return deduped;
}

function parseHmSemver(raw) {
  if (typeof raw !== 'string') return null;
  const m = HM_SEMVER_RE.exec(raw.trim());
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split('.') : null,
  };
}

function compareHmSemver(aRaw, bRaw) {
  const a = parseHmSemver(aRaw);
  const b = parseHmSemver(bRaw);
  if (a && !b) return 1;
  if (!a && b) return -1;
  if (!a && !b) return 0;
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (!a.prerelease && b.prerelease) return 1;
  if (a.prerelease && !b.prerelease) return -1;
  if (!a.prerelease && !b.prerelease) return 0;
  const maxLen = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < maxLen; i++) {
    const sa = a.prerelease[i];
    const sb = b.prerelease[i];
    if (sa === undefined) return -1;
    if (sb === undefined) return 1;
    const na = /^\d+$/.test(sa) ? Number(sa) : null;
    const nb = /^\d+$/.test(sb) ? Number(sb) : null;
    if (na !== null && nb !== null) {
      if (na !== nb) return na - nb;
    } else if (na !== null && nb === null) {
      return -1;
    } else if (na === null && nb !== null) {
      return 1;
    } else if (sa !== sb) {
      return sa < sb ? -1 : 1;
    }
  }
  return 0;
}

function getHmInstallTypeKeepRank(installType) {
  const key = String(installType || 'manual').toLowerCase();
  if (Object.prototype.hasOwnProperty.call(HM_INSTALL_TYPE_KEEP_RANK, key)) {
    return HM_INSTALL_TYPE_KEEP_RANK[key];
  }
  return 1;
}

function compareHmKeepPreference(a, b, { includeActiveTiebreak = true } = {}) {
  const staleDiff = Number(Boolean(a.stale)) - Number(Boolean(b.stale));
  if (staleDiff !== 0) return staleDiff;
  const verDiff = compareHmSemver(b.version, a.version);
  if (verDiff !== 0) return verDiff;
  const typeDiff = getHmInstallTypeKeepRank(b.installType) - getHmInstallTypeKeepRank(a.installType);
  if (typeDiff !== 0) return typeDiff;
  if (includeActiveTiebreak) {
    const activeDiff = Number(Boolean(b.isActive)) - Number(Boolean(a.isActive));
    if (activeDiff !== 0) return activeDiff;
  }
  return 0;
}

function statSafeLocal(target) {
  try {
    return fs.statSync(target);
  } catch {
    return null;
  }
}

function resolveNearestExistingRealpathLocal(absPath) {
  let cur = path.resolve(absPath);
  const tail = [];
  for (let i = 0; i < 64; i++) {
    const real = realpathSafe(cur);
    if (real) {
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    }
    const parent = path.dirname(cur);
    if (!parent || parent === cur) break;
    tail.push(path.basename(cur));
    cur = parent;
  }
  return null;
}

function normalizeHmComparePath(rawPath, isWin) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
  const abs = path.resolve(rawPath.trim());
  const real = realpathSafe(abs) || abs;
  const norm = real.replace(/[\\/]+$/, '');
  return isWin || IS_WIN ? norm.toLowerCase() : norm;
}

function normalizeHmLinkPath(rawPath, isWin) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
  const abs = path.resolve(rawPath.trim());
  const parent = path.dirname(abs);
  const realParent = realpathSafe(parent) || parent;
  const joined = path.join(realParent, path.basename(abs)).replace(/[\\/]+$/, '');
  return isWin || IS_WIN ? joined.toLowerCase() : joined;
}

function collectHmPathVariants(rawPath, isWin) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return [];
  const abs = path.resolve(rawPath.trim());
  const out = [];
  const seen = new Set();
  const push = (p) => {
    if (!p) return;
    const trimmed = p.length > 3 ? p.replace(/[\\/]+$/, '') : p;
    const key = isWin || IS_WIN ? trimmed.toLowerCase() : trimmed;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ raw: trimmed, key });
  };
  push(abs);
  const real = realpathSafe(abs) || resolveNearestExistingRealpathLocal(abs);
  if (real) push(real);
  return out;
}

function doesResolvedTargetMatchPlanned(actualTargetPath, plannedTarget, isWin) {
  if (
    typeof actualTargetPath !== 'string' ||
    !actualTargetPath.trim() ||
    isRemoteOrWslUncPathLocal(actualTargetPath) ||
    isWslUncPathLocal(actualTargetPath)
  ) {
    return false;
  }
  if (!plannedTarget || (!plannedTarget.entryPath && !plannedTarget.installDir)) {
    return false;
  }
  const actualVariants = collectHmPathVariants(actualTargetPath, isWin);
  if (actualVariants.length === 0) return false;

  if (
    typeof plannedTarget.entryPath === 'string' &&
    plannedTarget.entryPath.trim() &&
    !isRemoteOrWslUncPathLocal(plannedTarget.entryPath) &&
    !isWslUncPathLocal(plannedTarget.entryPath)
  ) {
    const expectedEntryVariants = collectHmPathVariants(plannedTarget.entryPath, isWin);
    for (const av of actualVariants) {
      for (const ev of expectedEntryVariants) {
        if (av.key === ev.key) return true;
      }
    }
    return false;
  }

  if (
    typeof plannedTarget.installDir === 'string' &&
    plannedTarget.installDir.trim() &&
    !isRemoteOrWslUncPathLocal(plannedTarget.installDir) &&
    !isWslUncPathLocal(plannedTarget.installDir)
  ) {
    const expectedDirVariants = collectHmPathVariants(plannedTarget.installDir, isWin);
    for (const av of actualVariants) {
      for (const dv of expectedDirVariants) {
        if (isPathInsideDir(av.raw, dv.raw, process.platform)) return true;
      }
    }
  }

  return false;
}

function extractCellarKegRootLocal(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
  const slash = rawPath.trim().replace(/\\/g, '/');
  const m = /^(.*?\/Cellar\/harness-mgr\/[^/]+)(?:\/|$)/i.exec(slash);
  return m ? m[1] : null;
}

function extractBrewPrefixFromBin(brewBin) {
  if (typeof brewBin !== 'string' || !brewBin.trim()) return null;
  const slash = brewBin.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  const m = /^(\/.+)\/bin\/brew$/.exec(slash);
  return m ? m[1] : null;
}

function extractBrewPrefixFromKegPath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
  const slash = rawPath.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  const kegMatch = /^(\/.+?)\/(?:Cellar|opt)\/harness-mgr(?:\/|$)/i.exec(slash);
  if (kegMatch) return kegMatch[1];
  const binMatch = /^(\/.+?)\/bin\/(?:hm|harness-mgr)$/i.exec(slash);
  return binMatch ? binMatch[1] : null;
}

function getProtectedHmDataDirs(safetyCtx = {}, backupRoots = []) {
  const dirs = [];
  const seen = new Set();
  const isWin = (safetyCtx.platform || process.platform) === 'win32';
  const pushDir = (d, includeBackups = true) => {
    if (typeof d !== 'string' || !d.trim() || isRemoteOrWslUncPathLocal(d) || isWslUncPathLocal(d)) return;
    const abs = path.resolve(d.trim());
    const addOne = (candidate) => {
      if (!candidate) return;
      const key = IS_WIN ? candidate.toLowerCase() : candidate;
      if (seen.has(key)) return;
      seen.add(key);
      dirs.push(candidate);
    };
    addOne(abs);
    const real = realpathSafe(abs) || resolveNearestExistingRealpathLocal(abs);
    if (real) addOne(real);
    // config.json may itself be a symlink: protect the file it physically resolves to, so a removal root
    // that holds the real config data is refused even when the config directory lives elsewhere.
    for (const base of real && real !== abs ? [abs, real] : [abs]) {
      const cfgPath = path.join(base, 'config.json');
      if (!lstatSafe(cfgPath)) continue;
      const cfgReal = realpathSafe(cfgPath) || resolveNearestExistingRealpathLocal(cfgPath);
      if (cfgReal) addOne(cfgReal);
    }
    if (includeBackups) {
      const backupsAbs = path.join(abs, 'backups');
      addOne(backupsAbs);
      backupRoots.push(backupsAbs);
      const backupsReal = realpathSafe(backupsAbs) || resolveNearestExistingRealpathLocal(backupsAbs);
      if (backupsReal) {
        addOne(backupsReal);
        if (backupsReal !== backupsAbs) backupRoots.push(backupsReal);
      }
    }
  };

  const env = safetyCtx.env || {};
  if (typeof env.HM_CONFIG_DIR === 'string' && env.HM_CONFIG_DIR.trim()) {
    pushDir(env.HM_CONFIG_DIR);
  }
  if (typeof process.env.HM_CONFIG_DIR === 'string' && process.env.HM_CONFIG_DIR.trim()) {
    pushDir(process.env.HM_CONFIG_DIR);
  }

  if (isWin) {
    const base =
      (typeof safetyCtx.localAppDataDir === 'string' && safetyCtx.localAppDataDir.trim()) ||
      (typeof env.LOCALAPPDATA === 'string' && env.LOCALAPPDATA.trim()) ||
      (safetyCtx.homeDir ? path.join(safetyCtx.homeDir, 'AppData', 'Local') : null);
    if (base) {
      pushDir(path.join(base, 'harness-mgr'));
      pushDir(path.join(base, 'harness-manager'));
    }
  } else {
    const base =
      (typeof safetyCtx.xdgConfigHome === 'string' && safetyCtx.xdgConfigHome.trim()) ||
      (typeof env.XDG_CONFIG_HOME === 'string' && env.XDG_CONFIG_HOME.trim()) ||
      (safetyCtx.homeDir ? path.join(safetyCtx.homeDir, '.config') : null);
    if (base) {
      pushDir(path.join(base, 'harness-mgr'));
      pushDir(path.join(base, 'harness-manager'));
    }
  }

  const hostBase = IS_WIN
    ? process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
    : process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  if (hostBase) {
    pushDir(path.join(hostBase, 'harness-mgr'));
    pushDir(path.join(hostBase, 'harness-manager'));
  }

  return dirs;
}

function findProtectedDataInsideRemovalRoots(removalRoots, safetyCtx = {}) {
  /** @type {string[]} */
  const backupRoots = [];
  const protectedDirs = getProtectedHmDataDirs(safetyCtx, backupRoots);
  const hostPlatform = process.platform;
  for (const rawRoot of removalRoots || []) {
    if (typeof rawRoot !== 'string' || !rawRoot.trim()) continue;
    if (isRemoteOrWslUncPathLocal(rawRoot) || isWslUncPathLocal(rawRoot)) continue;
    const absRoot = path.resolve(rawRoot.trim());
    const rootVariants = [absRoot];
    const realRoot = realpathSafe(absRoot) || resolveNearestExistingRealpathLocal(absRoot);
    if (realRoot && realRoot !== absRoot) rootVariants.push(realRoot);

    for (const rv of rootVariants) {
      if (lstatSafe(path.join(rv, 'config.json'))) {
        return `Refusing automatic uninstall: config.json exists inside removal root (${rawRoot}).`;
      }
      if (lstatSafe(path.join(rv, 'backups'))) {
        return `Refusing automatic uninstall: backups directory exists inside removal root (${rawRoot}).`;
      }
      for (const pDir of protectedDirs) {
        if (isPathInsideDir(pDir, rv, hostPlatform)) {
          return `Refusing automatic uninstall: hm config/backups directory (${pDir}) resolves inside removal root (${rawRoot}).`;
        }
      }
      // Containment in the other direction: a removal root that lives INSIDE the backups root would delete
      // backup data. Only the backups root is checked this way, so a sibling `app/` next to `backups/`
      // inside the config directory stays removable.
      for (const backupRoot of backupRoots) {
        if (isPathInsideDir(rv, backupRoot, hostPlatform)) {
          return `Refusing automatic uninstall: removal root (${rawRoot}) resolves inside the hm backups directory (${backupRoot}).`;
        }
      }
    }
  }
  return null;
}

/**
 * Return the hm backups root that contains `filePath` (lexically or through a symlinked parent), or `null`.
 * `hm-shadowed` cleanup never unlinks anything inside `HM_CONFIG_DIR/backups`.
 */
function findHmBackupsRootContainingPath(filePath, safetyCtx = {}) {
  if (typeof filePath !== 'string' || !filePath.trim()) return null;
  /** @type {string[]} */
  const backupRoots = [];
  getProtectedHmDataDirs(safetyCtx, backupRoots);
  const abs = path.resolve(filePath);
  const variants = [abs];
  const parent = path.dirname(abs);
  const realParent = realpathSafe(parent) || resolveNearestExistingRealpathLocal(parent);
  if (realParent && realParent !== parent) variants.push(path.join(realParent, path.basename(abs)));
  for (const variant of variants) {
    for (const backupRoot of backupRoots) {
      if (isPathInsideDir(variant, backupRoot, process.platform)) return backupRoot;
    }
  }
  return null;
}

/**
 * Re-verify, immediately before removing a shadowed release, that the live directory is still the release
 * that was previewed (same install mode and version). Returns a refusal message, or `null` when unchanged.
 */
function detectReleaseIdentityDrift(target, absReleaseDir, doctorMod, isWin) {
  const describe = (mode, version) => `${mode || 'unknown'}${version ? ` v${version}` : ''}`;
  const previewed = describe('release', target?.version || null);
  // An absent directory has nothing left to protect: each shim is still verified against the planned target
  if (!lstatSafe(absReleaseDir)) return null;
  const live = doctorMod.detectInstallModeNonblocking(absReleaseDir, isWin);
  if (lstatSafe(path.join(absReleaseDir, '.git')) || live?.mode === 'git') {
    return `release directory ${absReleaseDir} is now a git checkout (previewed as ${previewed}).`;
  }
  const liveVersion = live?.pkgInfo?.version || null;
  if (live?.mode !== 'release' || (target?.version || null) !== liveVersion) {
    return `release directory ${absReleaseDir} changed since preview (was ${previewed}, now ${describe(live?.mode, liveVersion)}).`;
  }
  return null;
}

/**
 * Re-verify, immediately before `brew uninstall`, that the live Homebrew keg is still the previewed
 * installation (same keg path and version, and not a git checkout). Returns a refusal message, or `null` when unchanged.
 */
function detectBrewUninstallIdentityDrift(target, doctorMod, isWin, brewBin) {
  const describe = (mode, version) => `${mode || 'unknown'}${version ? ` v${version}` : ''}`;
  const previewed = describe('homebrew', target?.version || null);
  const rawDir = typeof target?.installDir === 'string' ? target.installDir.trim() : '';
  if (!rawDir || !lstatSafe(rawDir)) {
    return `Refusing brew uninstall: previewed keg ${rawDir || '(unknown)'} no longer exists (previewed as ${previewed}). Re-run \`hm doctor\` to refresh.`;
  }
  const live = doctorMod.detectInstallModeNonblocking(rawDir, isWin);
  const liveVersion = live?.pkgInfo?.version || null;
  if (live?.mode === 'git' || lstatSafe(path.join(rawDir, '.git')) || (target?.version || null) !== liveVersion) {
    return `Refusing brew uninstall: ${rawDir} changed since preview (was ${previewed}, now ${describe(live?.mode, liveVersion)}). Re-run \`hm doctor\` to refresh.`;
  }
  // `brew uninstall harness-mgr` removes the keg Homebrew currently selects, not a path: refuse when another
  // keg exists beside the previewed one, or when `opt/harness-mgr` links to a different keg.
  const kegRoot =
    extractCellarKegRootLocal(rawDir) ||
    extractCellarKegRootLocal(target?.entryPath || '') ||
    extractCellarKegRootLocal(target?.execPath || '');
  if (kegRoot) {
    const kegName = path.basename(kegRoot);
    let siblings = [];
    try {
      siblings = fs.readdirSync(path.dirname(kegRoot)).filter((name) => !name.startsWith('.') && name !== kegName);
    } catch {}
    if (siblings.length > 0) {
      return `Refusing brew uninstall: Homebrew now has other harness-mgr keg(s) (${siblings.join(', ')}) beside the previewed ${kegName}. Re-run \`hm doctor\` to refresh.`;
    }
    const brewPrefix = extractBrewPrefixFromBin(brewBin || '') || extractBrewPrefixFromKegPath(kegRoot);
    const optLink = brewPrefix ? path.join(brewPrefix, 'opt', 'harness-mgr') : null;
    if (optLink && lstatSafe(optLink)) {
      const optReal = realpathSafe(optLink);
      const kegReal = realpathSafe(kegRoot);
      if (!optReal || !kegReal || optReal !== kegReal) {
        return `Refusing brew uninstall: ${optLink} no longer links to the previewed keg ${kegRoot}. Re-run \`hm doctor\` to refresh.`;
      }
    }
  }
  return null;
}

function parsePosixShellTokenLocal(text, startIdx) {
  let i = startIdx;
  while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i++;
  if (i >= text.length) return null;
  let out = '';
  let inSingle = false;
  let inDouble = false;
  while (i < text.length) {
    const ch = text[i];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      else out += ch;
      i++;
      continue;
    }
    if (inDouble) {
      if (ch === '\\' && i + 1 < text.length) {
        out += text[i + 1];
        i += 2;
        continue;
      }
      if (ch === '"') inDouble = false;
      else out += ch;
      i++;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      i++;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      i++;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') break;
    if (ch === '\\' && i + 1 < text.length) {
      out += text[i + 1];
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  if (inSingle || inDouble || !out) return null;
  return { value: out, nextIdx: i };
}

function parsePosixWrapperEntryLocal(rawText) {
  if (typeof rawText !== 'string' || !rawText) return null;
  const lines = rawText.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const execMatch = /^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*exec\s+/i.exec(line);
    if (!execMatch) continue;
    const first = parsePosixShellTokenLocal(line, execMatch[0].length);
    if (!first) continue;
    const firstBase = path.basename(first.value).toLowerCase();
    if (firstBase === 'node' || firstBase === 'node.exe') {
      const second = parsePosixShellTokenLocal(line, first.nextIdx);
      if (second && second.value && !HM_SHADOWED_CONTROL_CHAR_RE.test(second.value)) {
        return second.value;
      }
    } else if (
      /\/Cellar\/harness-mgr\//i.test(first.value) ||
      /\/opt\/harness-mgr\//i.test(first.value) ||
      /bin[\\/]hm(?:\.m?js)?$/i.test(first.value)
    ) {
      if (!HM_SHADOWED_CONTROL_CHAR_RE.test(first.value)) {
        return first.value;
      }
    }
  }
  return null;
}

function resolveWinShimTargetPathLocal(binDir, rawEntry) {
  const trimmed = String(rawEntry || '').trim();
  if (!trimmed || HM_SHADOWED_CONTROL_CHAR_RE.test(trimmed)) return null;
  if (isRemoteOrWslUncPathLocal(trimmed) || isWslUncPathLocal(trimmed)) return null;
  if (/^[A-Za-z]:[\\/]/.test(trimmed)) {
    return path.resolve(trimmed);
  }
  return path.resolve(binDir, trimmed.replace(/\\/g, '/'));
}

function readOwnedHmShimJsonEntryLocal(binDir) {
  const shimJsonPath = path.join(binDir, 'hm-shim.json');
  const raw = readSmallTextFileSafe(shimJsonPath, 16384);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const owner = typeof parsed.managedBy === 'string' ? parsed.managedBy.trim() : '';
    if (owner !== 'harness-mgr-shim' && owner !== 'harness-manager-shim') return null;
    if (typeof parsed.entry !== 'string' || !parsed.entry.trim()) return null;
    return resolveWinShimTargetPathLocal(binDir, parsed.entry);
  } catch {
    return null;
  }
}

/**
 * Parse an npm/pnpm/yarn generated launcher shim (`.cmd`, `.ps1`, or POSIX sh)
 * and resolve its embedded entry script path relative to `binDir`.
 * Shared between `doctor.js` install hygiene scanning and `doctor-fixers.js` pre-removal verification.
 */
export function parseNpmShimEntry(rawText, binDir) {
  if (typeof rawText !== 'string' || !rawText || typeof binDir !== 'string' || !binDir) return null;
  const patterns = [
    /"%(?:~dp0|dp0%)([\\/][^"\r\n%<>|&^]+?\.(?:m?js|cjs))"/i,
    /"(?:\$basedir|\$PSScriptRoot)([\\/][^"\r\n]+?\.(?:m?js|cjs))"/i,
    /"\$\{basedir\}([\\/][^"\r\n]+?\.(?:m?js|cjs))"/i,
  ];
  for (const re of patterns) {
    const match = re.exec(rawText);
    if (match && match[1]) {
      const rel = match[1].replace(/^[\\/]+/, '').replace(/\\/g, '/');
      if (!rel || HM_SHADOWED_CONTROL_CHAR_RE.test(rel)) continue;
      return path.resolve(binDir, rel);
    }
  }
  return null;
}

function extractEmbeddedHmShimTarget(filePath, binDir, isWin) {
  if (typeof filePath !== 'string' || !filePath.trim()) return null;
  const absFile = path.resolve(filePath);
  const absBin = binDir ? path.resolve(binDir) : path.dirname(absFile);
  const lst = lstatSafe(absFile);
  if (!lst) return null;

  if (lst.isSymbolicLink()) {
    const realTarget = realpathSafe(absFile);
    if (realTarget) return realTarget;
    try {
      const linkVal = fs.readlinkSync(absFile);
      return path.resolve(path.dirname(absFile), linkVal);
    } catch {
      return null;
    }
  }

  if (!lst.isFile()) return null;
  const raw = readSmallTextFileSafe(absFile, 16384);
  if (!raw) return null;

  const lower = path.basename(absFile).toLowerCase();
  if (isWin) {
    if (lower === 'hm-shim.json') {
      try {
        const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
        const owner = typeof parsed.managedBy === 'string' ? parsed.managedBy.trim() : '';
        if (owner !== 'harness-mgr-shim' && owner !== 'harness-manager-shim') return null;
        return resolveWinShimTargetPathLocal(absBin, parsed.entry);
      } catch {
        return null;
      }
    }
    if (lower === 'hm.cmd' || lower === 'harness-mgr.cmd') {
      const directMatch =
        /^(?:"[^"]*node(?:\.exe)?"|node(?:\.exe)?)\s+"([^"]*harness-(?:mgr|manager)(?:[\\/]app)?[\\/]bin[\\/]hm\.js)"\s+%\*$/im.exec(
          raw
        );
      if (directMatch && directMatch[1]) {
        return resolveWinShimTargetPathLocal(absBin, directMatch[1]);
      }
      const npmEntry = parseNpmShimEntry(raw, absBin);
      if (npmEntry) return npmEntry;
      if (lower === 'hm.cmd') {
        const helperMatch = /%~dp0(hm-shim\.(?:mjs|ps1)|hm\.ps1)/i.exec(raw);
        if (helperMatch && helperMatch[1]) {
          const helperPath = path.join(absBin, helperMatch[1]);
          const helperStat = statSafeLocal(helperPath);
          if (!helperStat || !helperStat.isFile()) {
            return null;
          }
          return readOwnedHmShimJsonEntryLocal(absBin);
        }
        if (/^\s*::\s*harness-(?:mgr|manager)-shim\s*$/im.test(raw)) {
          return readOwnedHmShimJsonEntryLocal(absBin);
        }
      }
      return null;
    }
    if (lower === 'hm.ps1' || lower === 'harness-mgr.ps1') {
      const npmEntry = parseNpmShimEntry(raw, absBin);
      if (npmEntry) return npmEntry;
      if (lower === 'hm.ps1') {
        return readOwnedHmShimJsonEntryLocal(absBin);
      }
      return null;
    }
    if (lower === 'hm' || lower === 'harness-mgr') {
      return parseNpmShimEntry(raw, absBin);
    }
    if (lower === 'hm-shim.mjs' || lower === 'hm-shim.ps1') {
      return readOwnedHmShimJsonEntryLocal(absBin);
    }
    return null;
  }

  const npmPosixEntry = parseNpmShimEntry(raw, absBin);
  if (npmPosixEntry) return npmPosixEntry;
  const wrapperEntry = parsePosixWrapperEntryLocal(raw);
  if (wrapperEntry && (path.isAbsolute(wrapperEntry) || /^[A-Za-z]:[\\/]/.test(wrapperEntry))) {
    return path.resolve(wrapperEntry);
  }
  return null;
}

function isKeptInstallBrokenOnDisk(inst) {
  if (!inst || typeof inst !== 'object') return true;
  if (inst.stale) return true;
  if (inst.execPath && !isRemoteOrWslUncPathLocal(inst.execPath) && !isWslUncPathLocal(inst.execPath)) {
    const lst = lstatSafe(inst.execPath);
    if (lst) {
      if (lst.isSymbolicLink() && !statSafeLocal(inst.execPath)) return true;
      if (
        inst.entryPath &&
        !isRemoteOrWslUncPathLocal(inst.entryPath) &&
        !isWslUncPathLocal(inst.entryPath) &&
        !statSafeLocal(inst.entryPath)
      ) {
        return true;
      }
    }
  }
  return false;
}

function verifyKeptHmInstallBeforeRemoval(kept, isWin) {
  if (!kept || typeof kept !== 'object') {
    return { ok: false, error: 'Refusing removal without a verified kept hm installation.' };
  }
  if (kept.stale) {
    return {
      ok: false,
      error: `Refusing removal because kept hm installation is stale/broken (${kept.execPath || kept.installDir || 'unknown'}).`,
    };
  }
  const keptPathCheck = kept.execPath || kept.installDir;
  if (!keptPathCheck || !lstatSafe(keptPathCheck)) {
    return {
      ok: false,
      error: `Refusing removal because kept hm installation no longer exists on disk (${keptPathCheck || 'unknown'}).`,
    };
  }

  if (kept.execPath && !isRemoteOrWslUncPathLocal(kept.execPath) && !isWslUncPathLocal(kept.execPath)) {
    const execLst = lstatSafe(kept.execPath);
    if (!execLst) {
      return {
        ok: false,
        error: `Refusing removal because kept hm launcher no longer exists on disk (${kept.execPath}).`,
      };
    }
    if (execLst.isSymbolicLink()) {
      const execStat = statSafeLocal(kept.execPath);
      const execReal = realpathSafe(kept.execPath);
      if (!execStat || !execStat.isFile() || !execReal) {
        return {
          ok: false,
          error: `Refusing removal because kept hm launcher symlink is dangling or target vanished (${kept.execPath}).`,
        };
      }
      if (kept.entryPath || kept.installDir) {
        const directMatch = doesResolvedTargetMatchPlanned(execReal, kept, isWin);
        const embeddedFromReal = !directMatch
          ? extractEmbeddedHmShimTarget(execReal, path.dirname(execReal), isWin)
          : null;
        const embeddedMatch = embeddedFromReal ? doesResolvedTargetMatchPlanned(embeddedFromReal, kept, isWin) : false;
        if (!directMatch && !embeddedMatch) {
          return {
            ok: false,
            error: `Refusing removal because kept hm symlink target changed since preview (${kept.execPath} -> ${execReal}). Re-run for a fresh preview.`,
          };
        }
      }
    } else if (!execLst.isFile()) {
      return {
        ok: false,
        error: `Refusing removal because kept hm launcher is not a regular file (${kept.execPath}).`,
      };
    }
    if (!isWin) {
      try {
        fs.accessSync(kept.execPath, fs.constants.X_OK);
      } catch {
        return {
          ok: false,
          error: `Refusing removal because kept hm launcher is not executable (${kept.execPath}).`,
        };
      }
    }
    if (!execLst.isSymbolicLink() && (kept.entryPath || kept.installDir)) {
      const embedded = extractEmbeddedHmShimTarget(kept.execPath, path.dirname(path.resolve(kept.execPath)), isWin);
      // The scanner labels an ordinary POSIX launcher `wrapper`, and a launcher into a Homebrew keg
      // `homebrew`. A Homebrew entry whose launcher is not the entry file itself is a wrapper too.
      const keptExecReal = realpathSafe(kept.execPath) || path.resolve(kept.execPath);
      const keptEntryReal = kept.entryPath ? realpathSafe(kept.entryPath) || path.resolve(kept.entryPath) : null;
      const isHomebrewWrapper =
        kept.shimKind === 'homebrew' && Boolean(keptEntryReal) && normalizeFsPath(keptEntryReal) !== normalizeFsPath(keptExecReal);
      const requiresEmbeddedTarget =
        kept.shimKind === 'hm-installer-shim' ||
        kept.shimKind === 'hm-installer-wrapper' ||
        kept.shimKind === 'posix-wrapper' ||
        kept.shimKind === 'wrapper' ||
        isHomebrewWrapper ||
        kept.shimKind === 'npm' ||
        kept.shimKind === 'npm-cmd' ||
        kept.shimKind === 'npm-ps1';
      if (requiresEmbeddedTarget && !embedded) {
        return {
          ok: false,
          error: `Refusing removal because kept hm launcher (${kept.execPath}) lost its embedded target metadata. Re-run for a fresh preview.`,
        };
      }
      if (embedded && (!doesResolvedTargetMatchPlanned(embedded, kept, isWin) || !statSafeLocal(embedded)?.isFile())) {
        return {
          ok: false,
          error: `Refusing removal because kept hm launcher target changed or is missing (${kept.execPath} -> ${embedded}). Re-run for a fresh preview.`,
        };
      }
    }
  }

  let entryReal = null;
  if (kept.entryPath && !isRemoteOrWslUncPathLocal(kept.entryPath) && !isWslUncPathLocal(kept.entryPath)) {
    const entryStat = statSafeLocal(kept.entryPath);
    entryReal = realpathSafe(kept.entryPath);
    if (!entryStat || !entryStat.isFile() || !entryReal) {
      return {
        ok: false,
        error: `Refusing removal because kept hm entry point no longer exists on disk (${kept.entryPath}).`,
      };
    }
  }

  if (kept.installDir && !isRemoteOrWslUncPathLocal(kept.installDir) && !isWslUncPathLocal(kept.installDir)) {
    const dirStat = statSafeLocal(kept.installDir);
    const dirReal = realpathSafe(kept.installDir);
    if (!dirStat || !dirStat.isDirectory() || !dirReal) {
      return {
        ok: false,
        error: `Refusing removal because kept hm install directory no longer exists on disk (${kept.installDir}).`,
      };
    }
    if (
      entryReal &&
      !isPathInsideDir(entryReal, dirReal, process.platform) &&
      !isPathInsideDir(path.resolve(kept.entryPath), path.resolve(kept.installDir), process.platform)
    ) {
      return {
        ok: false,
        error: `Refusing removal because kept hm entry point (${kept.entryPath}) no longer resolves inside kept install directory (${kept.installDir}).`,
      };
    }
  }

  return { ok: true };
}

function isHmEntryMatchingCurrentProcess(entry, currentEntryPath, platform) {
  if (typeof currentEntryPath !== 'string' || !currentEntryPath.trim()) return false;
  if (isRemoteOrWslUncPathLocal(currentEntryPath)) return false;
  const absCur = path.resolve(currentEntryPath.trim());
  const realCur = realpathSafe(absCur) || absCur;
  const isWin = platform === 'win32';
  const curNorm = normalizeHmComparePath(realCur, isWin);
  if (!curNorm) return false;

  if (entry.entryPath && normalizeHmComparePath(entry.entryPath, isWin) === curNorm) {
    return true;
  }
  if (entry.execPath && normalizeHmComparePath(entry.execPath, isWin) === curNorm) {
    return true;
  }
  if (entry.installDir && !isRemoteOrWslUncPathLocal(entry.installDir)) {
    const absDir = path.resolve(entry.installDir);
    const realDir = realpathSafe(absDir) || absDir;
    if (isPathInsideDir(realCur, realDir, process.platform) || isPathInsideDir(absCur, absDir, process.platform)) {
      return true;
    }
  }
  return false;
}

function readSmallTextFileSafe(targetPath, maxBytes = 16384) {
  const res = readFileSingleFd(targetPath, maxBytes);
  return res.ok && res.buf ? res.buf.toString('utf8') : null;
}

function projectHmInstallSummary(inst) {
  if (!inst || typeof inst !== 'object') return null;
  return {
    index: inst.index ?? null,
    execPath: inst.execPath ?? null,
    binDir: inst.binDir ?? null,
    entryPath: inst.entryPath ?? null,
    installDir: inst.installDir ?? null,
    installType: inst.installType ?? 'manual',
    shimKind: inst.shimKind ?? null,
    version: inst.version ?? null,
    stale: Boolean(inst.stale),
    isActive: Boolean(inst.isActive),
    isCurrentProcess: Boolean(inst.isCurrentProcess),
    shims: Array.isArray(inst.shims) ? [...inst.shims] : [],
    removable: Boolean(inst.removable),
    ...(inst.unremovableReason ? { unremovableReason: inst.unremovableReason } : {}),
  };
}

function buildManualGuidanceForHmInstalls(targets) {
  const lines = [];
  for (const t of targets || []) {
    const label = `[${t.index}] ${t.installType}${t.version ? ` v${t.version}` : ''} (${t.execPath || t.installDir || 'unknown'})`;
    lines.push(`${label}: ${t.unremovableReason || 'Manual cleanup required'}`);
    for (const cmd of t.manualCommands || []) {
      if (cmd?.command) {
        lines.push(`  Command: ${cmd.command}`);
      }
      if (cmd?.note) {
        lines.push(`  Note:    ${cmd.note}`);
      }
    }
  }
  return lines.join('\n');
}

function formatHmInstallLabel(inst) {
  const ver = inst.version ? ` v${inst.version}` : '';
  const stale = inst.stale ? ', stale' : '';
  const role = inst.isActive ? 'active' : 'shadowed';
  return `[${inst.index}] ${inst.installType}${ver} (${role}${stale}) — ${inst.execPath || inst.installDir || 'unknown'}`;
}

function verifyHmShimFileInBinDir(filePath, binDir, isWin, doctorMod) {
  if (typeof filePath !== 'string' || !filePath.trim() || HM_SHADOWED_CONTROL_CHAR_RE.test(filePath)) return false;
  if (isRemoteOrWslUncPathLocal(filePath) || isWslUncPathLocal(filePath)) return false;
  const absFile = path.resolve(filePath);
  const absBin = binDir ? path.resolve(binDir) : path.dirname(absFile);
  if (!isPathInsideDir(absFile, absBin, process.platform)) return false;
  const lst = lstatSafe(absFile);
  if (!lst) return false;

  if (isWin) {
    if (lst.isSymbolicLink() || !lst.isFile()) return false;
    const anc = verifyNoSymlinkedAncestors(absBin, absFile, 'hm shim file', process.platform);
    if (!anc.ok) return false;
    return Boolean(doctorMod.isOwnedWindowsShimFile(path.basename(absFile), absFile));
  }

  if (lst.isSymbolicLink()) {
    const base = path.basename(absFile);
    if (base !== 'hm' && base !== 'harness-mgr') return false;
    const ancParent = verifyNoSymlinkedAncestors(absBin, path.dirname(absFile), 'hm bin dir', process.platform);
    return ancParent.ok;
  }

  if (!lst.isFile()) return false;
  const anc = verifyNoSymlinkedAncestors(absBin, absFile, 'hm wrapper file', process.platform);
  if (!anc.ok) return false;
  const raw = readSmallTextFileSafe(absFile, 16384);
  return Boolean(raw && doctorMod.isOwnedPosixWrapperContent(raw));
}

function verifyHmShimFileMatchesTarget(filePath, binDir, target, isWin, doctorMod) {
  if (!verifyHmShimFileInBinDir(filePath, binDir, isWin, doctorMod)) {
    return { ok: false, reason: 'failed shim ownership/location verification' };
  }
  const actualTarget = extractEmbeddedHmShimTarget(filePath, binDir, isWin);
  if (!actualTarget) {
    return { ok: false, reason: 'could not resolve current shim target' };
  }
  if (!doesResolvedTargetMatchPlanned(actualTarget, target, isWin)) {
    return {
      ok: false,
      reason: `current target (${actualTarget}) no longer matches planned removal installation`,
    };
  }
  return { ok: true, actualTarget };
}

function buildNpmRemovalRoots(entry, npmMeta, isWin) {
  const roots = [];
  if (entry?.installDir) roots.push(entry.installDir);
  if (npmMeta?.prefix && npmMeta?.packageName) {
    const primary = isWin
      ? path.join(npmMeta.prefix, 'node_modules', npmMeta.packageName)
      : path.join(npmMeta.prefix, 'lib', 'node_modules', npmMeta.packageName);
    roots.push(primary);
    roots.push(path.join(npmMeta.prefix, 'node_modules', npmMeta.packageName));
  }
  return roots;
}

/**
 * Re-verify, immediately before `npm uninstall -g`, that the live package directory is still the same
 * npm installation that was previewed. Returns a refusal message, or `null` when the identity is unchanged.
 */
function detectNpmUninstallIdentityDrift(target, removalRoots, act, doctorMod, isWin) {
  const describe = (mode, version) => `${mode || 'unknown'}${version ? ` v${version}` : ''}`;
  const previewed = describe(String(target?.installType || 'npm').toLowerCase(), target?.version || null);
  const seen = new Set();
  let checkedPrimary = false;
  for (const rawRoot of [target?.installDir, ...(removalRoots || [])]) {
    if (typeof rawRoot !== 'string' || !rawRoot.trim()) continue;
    const absRoot = path.resolve(rawRoot.trim());
    const key = normalizeHmComparePath(absRoot, isWin) || absRoot;
    if (seen.has(key)) continue;
    seen.add(key);
    const isPrimary = rawRoot === target?.installDir;
    if (!lstatSafe(absRoot)) {
      if (isPrimary) {
        return `Refusing npm uninstall: ${absRoot} no longer exists (previewed as ${previewed}). Re-run \`hm doctor\` to refresh.`;
      }
      continue;
    }
    const live = doctorMod.detectInstallModeNonblocking(absRoot, isWin);
    if (live?.mode === 'git' || lstatSafe(path.join(absRoot, '.git'))) {
      return `Refusing npm uninstall: ${absRoot} is now a git checkout (previewed as ${previewed}). Re-run \`hm doctor\` to refresh.`;
    }
    const liveVersion = live?.pkgInfo?.version || null;
    const liveName = live?.pkgInfo?.name || null;
    if (
      live?.mode !== 'npm' ||
      (target?.version || null) !== liveVersion ||
      (act?.packageName && liveName !== act.packageName)
    ) {
      return `Refusing npm uninstall: ${absRoot} changed since preview (was ${previewed}, now ${describe(live?.mode, liveVersion)}${liveName && act?.packageName && liveName !== act.packageName ? `, package ${liveName}` : ''}). Re-run \`hm doctor\` to refresh.`;
    }
    if (isPrimary) checkedPrimary = true;
  }
  return checkedPrimary
    ? null
    : `Refusing npm uninstall: could not re-verify the live package directory (previewed as ${previewed}). Re-run \`hm doctor\` to refresh.`;
}

function buildBrewRemovalRoots(entry, brewBin) {
  const roots = [];
  if (entry?.installDir) roots.push(entry.installDir);
  const kegRoot =
    extractCellarKegRootLocal(entry?.installDir || '') ||
    extractCellarKegRootLocal(entry?.entryPath || '') ||
    extractCellarKegRootLocal(entry?.execPath || '');
  if (kegRoot) roots.push(kegRoot);
  const brewPrefix = extractBrewPrefixFromBin(brewBin || '');
  if (brewPrefix) {
    roots.push(path.posix.join(brewPrefix, 'Cellar', 'harness-mgr'));
    roots.push(path.posix.join(brewPrefix, 'opt', 'harness-mgr'));
  }
  return roots;
}

function classifyHmInstallRemovability(entry, allRawInstalls, { isWin, safetyCtx, doctorMod, deriveBrewFn }) {
  const installType = String(entry.installType || 'manual').toLowerCase();
  const otherInstalls = allRawInstalls.filter((raw) => raw !== entry._raw);
  const entrySafetyCtx = { ...safetyCtx, otherInstalls };
  const role = entry.isActive ? 'active' : 'shadowed';
  const desiredBinDir = otherInstalls[0]?.binDir || null;
  const manualCommands = doctorMod.buildCleanupCommandsForInstall(entry._raw || entry, role, {
    isWin,
    desiredBinDir,
    safetyCtx: entrySafetyCtx,
  });

  if (installType === 'git') {
    return {
      removable: false,
      unremovableReason: 'Git checkout is never automatically deleted by hm — reorder PATH or remove its symlink manually.',
      actions: [],
      manualCommands,
    };
  }

  if (installType === 'release') {
    const candidateFiles = [];
    const seen = new Set();
    const pushCandidate = (p) => {
      if (typeof p !== 'string' || !p.trim()) return;
      const key = normalizeHmLinkPath(p, isWin) || p;
      if (seen.has(key)) return;
      seen.add(key);
      candidateFiles.push(p);
    };
    const hasOwnedFiles = Array.isArray(entry.ownedShimFiles) && entry.ownedShimFiles.length > 0;
    if (hasOwnedFiles) {
      for (const f of entry.ownedShimFiles) pushCandidate(f);
    } else if (
      isWin &&
      entry.execPath &&
      (entry.shimKind === 'hm-installer-shim' || entry.shimKind === 'hm-installer-wrapper')
    ) {
      pushCandidate(entry.execPath);
    }

    if (!isWin) {
      const posixCandidates = [];
      if (Array.isArray(entry.shims)) posixCandidates.push(...entry.shims);
      if (entry.execPath) posixCandidates.push(entry.execPath);
      for (const p of posixCandidates) {
        if (typeof p !== 'string' || !p.trim()) continue;
        const lst = lstatSafe(p);
        if (!lst) continue;
        if (lst.isSymbolicLink()) {
          pushCandidate(p);
        } else if (!hasOwnedFiles && entry.shimKind === 'hm-installer-wrapper' && lst.isFile()) {
          pushCandidate(p);
        }
      }
    }

    const verifiedShimFiles = candidateFiles.filter((f) => {
      const targetBinDir = path.dirname(path.resolve(f));
      return verifyHmShimFileMatchesTarget(f, targetBinDir, entry, isWin, doctorMod).ok;
    });

    let verifiedAppDir = null;
    if (
      entry.installDir &&
      !isRemoteOrWslUncPathLocal(entry.installDir) &&
      !isWslUncPathLocal(entry.installDir) &&
      !HM_SHADOWED_CONTROL_CHAR_RE.test(entry.installDir) &&
      !entry.hasUnownedLauncher &&
      !entry.stale
    ) {
      const absAppDir = path.resolve(entry.installDir);
      const appStat = lstatSafe(absAppDir);
      const isAppSubdir = path.basename(absAppDir).toLowerCase() === 'app';
      const hasMarker =
        Boolean(entry.hasVerifiedReleaseMarker) && Boolean(doctorMod.hasVerifiedReleaseMarkerNonblocking(absAppDir));
      const noBackupsInside = !lstatSafe(path.join(absAppDir, 'backups'));
      const noConfigInside = !lstatSafe(path.join(absAppDir, 'config.json'));
      const protectedAppOverlap = findProtectedDataInsideRemovalRoots([absAppDir], entrySafetyCtx);
      if (
        appStat &&
        !appStat.isSymbolicLink() &&
        appStat.isDirectory() &&
        isAppSubdir &&
        hasMarker &&
        noBackupsInside &&
        noConfigInside &&
        !protectedAppOverlap &&
        doctorMod.isReleaseDirSafeForRecursiveCleanup(absAppDir, entrySafetyCtx)
      ) {
        const parentDir = path.dirname(absAppDir);
        const anc = verifyNoSymlinkedAncestors(parentDir, absAppDir, 'release app directory', process.platform);
        if (anc.ok) {
          verifiedAppDir = absAppDir;
        }
      }
    }

    const actions = [];
    if (verifiedShimFiles.length > 0) {
      actions.push({
        kind: 'unlink-files',
        files: verifiedShimFiles,
        label: `Remove ${verifiedShimFiles.length} legacy hm shim file(s): ${verifiedShimFiles.map((f) => path.basename(f)).join(', ')}`,
      });
    }
    if (verifiedAppDir) {
      actions.push({
        kind: 'rmdir-release-app',
        dir: verifiedAppDir,
        label: `Remove legacy release app directory: ${verifiedAppDir}`,
      });
    }

    if (actions.length === 0) {
      return {
        removable: false,
        unremovableReason: 'No verified legacy hm-installer shim files or release app directory found on disk.',
        actions: [],
        manualCommands,
      };
    }

    return {
      removable: true,
      unremovableReason: null,
      actions,
      manualCommands,
    };
  }

  if (installType === 'npm') {
    if (entry.stale) {
      return {
        removable: false,
        unremovableReason: 'Stale npm shim target does not exist on disk — clean up npm prefix manually.',
        actions: [],
        manualCommands,
      };
    }
    const npmMeta = doctorMod.deriveNpmGlobalPackageAndPrefix(entry.installDir, isWin, entry.pkgInfo);
    if (
      !npmMeta ||
      !npmMeta.prefix ||
      !npmMeta.packageName ||
      isRemoteOrWslUncPathLocal(npmMeta.prefix) ||
      HM_SHADOWED_CONTROL_CHAR_RE.test(npmMeta.prefix)
    ) {
      return {
        removable: false,
        unremovableReason: 'Unable to derive a verified global npm prefix for this installation.',
        actions: [],
        manualCommands,
      };
    }
    const npmRoots = buildNpmRemovalRoots(entry, npmMeta, isWin);
    const protectedReason = findProtectedDataInsideRemovalRoots(npmRoots, entrySafetyCtx);
    if (protectedReason) {
      return {
        removable: false,
        unremovableReason: protectedReason,
        actions: [],
        manualCommands: [
          {
            command: null,
            note: `${protectedReason} Move HM_CONFIG_DIR / backups outside this directory before uninstalling.`,
          },
        ],
      };
    }
    const args = ['uninstall', '-g', '--prefix', npmMeta.prefix, npmMeta.packageName];
    return {
      removable: true,
      unremovableReason: null,
      actions: [
        {
          kind: 'npm-uninstall',
          cmd: 'npm',
          args,
          prefix: npmMeta.prefix,
          packageName: npmMeta.packageName,
          label: `npm uninstall -g --prefix ${npmMeta.prefix} ${npmMeta.packageName}`,
        },
      ],
      manualCommands,
    };
  }

  if (installType === 'homebrew') {
    const resolveBrew = typeof deriveBrewFn === 'function' ? deriveBrewFn : doctorMod.deriveVerifiedBrewBinary;
    const brewBin = resolveBrew(entry._raw || entry, isWin);
    if (!brewBin || HM_SHADOWED_CONTROL_CHAR_RE.test(brewBin)) {
      return {
        removable: false,
        unremovableReason: 'Unable to verify a trusted Homebrew binary for this Cellar keg.',
        actions: [],
        manualCommands,
      };
    }
    const brewRoots = buildBrewRemovalRoots(entry, brewBin);
    const protectedReason = findProtectedDataInsideRemovalRoots(brewRoots, entrySafetyCtx);
    if (protectedReason) {
      return {
        removable: false,
        unremovableReason: protectedReason,
        actions: [],
        manualCommands: [
          {
            command: null,
            note: `${protectedReason} Move HM_CONFIG_DIR / backups outside this directory before uninstalling.`,
          },
        ],
      };
    }
    return {
      removable: true,
      unremovableReason: null,
      actions: [
        {
          kind: 'brew-uninstall',
          cmd: brewBin,
          args: ['uninstall', 'harness-mgr'],
          brewBin,
          label: `${brewBin} uninstall harness-mgr`,
        },
      ],
      manualCommands,
    };
  }

  return {
    removable: false,
    unremovableReason: 'Unmanaged/manual installation is never automatically deleted by hm — clean up or reorder PATH manually.',
    actions: [],
    manualCommands,
  };
}

export function doesHmRemovalOverlapKeep(target, keep, isWin) {
  const rawKeepPaths = [
    keep.execPath,
    keep.entryPath,
    keep.installDir,
    ...(Array.isArray(keep.shims) ? keep.shims : []),
  ].filter((p) => typeof p === 'string' && p.trim() && !isRemoteOrWslUncPathLocal(p));
  const keepPaths = rawKeepPaths.map((p) => path.resolve(p));
  const keepNormSet = new Set(keepPaths.map((p) => normalizeHmComparePath(p, isWin)).filter(Boolean));
  const keepLinkNormSet = new Set(keepPaths.map((p) => normalizeHmLinkPath(p, isWin)).filter(Boolean));
  const keepDirAbs = keep.installDir && !isRemoteOrWslUncPathLocal(keep.installDir) ? path.resolve(keep.installDir) : null;

  for (const act of target.actions || []) {
    if (act.kind === 'unlink-files') {
      for (const f of act.files || []) {
        const fn = normalizeHmComparePath(f, isWin);
        const fl = normalizeHmLinkPath(f, isWin);
        if ((fn && keepNormSet.has(fn)) || (fl && keepLinkNormSet.has(fl))) {
          return `Shim file ${f} overlaps the kept installation`;
        }
      }
    } else if (act.kind === 'rmdir-release-app' && act.dir) {
      const absDir = path.resolve(act.dir);
      const realDir = realpathSafe(absDir) || absDir;
      for (const kp of keepPaths) {
        const realKp = realpathSafe(kp) || kp;
        if (isPathInsideDir(kp, absDir, process.platform) || isPathInsideDir(realKp, realDir, process.platform)) {
          return `Release app directory ${act.dir} overlaps the kept installation`;
        }
      }
    } else if (act.kind === 'npm-uninstall' && act.prefix) {
      const absPrefix = path.resolve(act.prefix);
      const realPrefix = realpathSafe(absPrefix) || absPrefix;
      if (keepDirAbs) {
        const realKeepDir = realpathSafe(keepDirAbs) || keepDirAbs;
        if (
          isPathInsideDir(keepDirAbs, absPrefix, process.platform) ||
          isPathInsideDir(realKeepDir, realPrefix, process.platform)
        ) {
          return `npm prefix ${act.prefix} owns the kept installation`;
        }
      }
      if (keep.execPath && !isRemoteOrWslUncPathLocal(keep.execPath)) {
        const absExec = path.resolve(keep.execPath);
        const realExec = realpathSafe(absExec) || absExec;
        if (
          isPathInsideDir(absExec, absPrefix, process.platform) ||
          isPathInsideDir(realExec, realPrefix, process.platform)
        ) {
          return `npm prefix ${act.prefix} overlaps the kept executable`;
        }
      }
    } else if (act.kind === 'brew-uninstall') {
      const candBrewPrefix = extractBrewPrefixFromBin(act.brewBin || act.cmd || '');
      if (!candBrewPrefix) {
        return 'Unable to verify Homebrew prefix for brew uninstall; refusing to risk removing the kept installation';
      }
      const candPrefixVariants = [candBrewPrefix];
      if (!IS_WIN) {
        const realCandPrefix = realpathSafe(candBrewPrefix);
        if (realCandPrefix && realCandPrefix !== candBrewPrefix) {
          candPrefixVariants.push(realCandPrefix.replace(/\\/g, '/'));
        }
      }

      if (keep.installType === 'homebrew') {
        const keepBrewPrefix =
          extractBrewPrefixFromKegPath(keep.installDir || '') ||
          extractBrewPrefixFromKegPath(keep.entryPath || '') ||
          extractBrewPrefixFromKegPath(keep.execPath || '') ||
          (Array.isArray(keep.shims) ? keep.shims.map((s) => extractBrewPrefixFromKegPath(s)).find(Boolean) : null);
        if (!keepBrewPrefix) {
          return 'Unable to verify kept Homebrew prefix; refusing brew uninstall harness-mgr';
        }
        const keepPrefixVariants = [keepBrewPrefix];
        if (!IS_WIN) {
          const realKeepPrefix = realpathSafe(keepBrewPrefix);
          if (realKeepPrefix && realKeepPrefix !== keepBrewPrefix) {
            keepPrefixVariants.push(realKeepPrefix.replace(/\\/g, '/'));
          }
        }
        for (const cpv of candPrefixVariants) {
          for (const kpv of keepPrefixVariants) {
            if (isPathInsideDir(kpv, cpv, 'linux')) {
              return `brew uninstall harness-mgr at ${candBrewPrefix} would remove the kept Homebrew installation`;
            }
          }
          for (const rawKp of rawKeepPaths) {
            const posixKp = rawKp.replace(/\\/g, '/');
            if (posixKp.startsWith('/') && isPathInsideDir(posixKp, cpv, 'linux')) {
              return `brew uninstall harness-mgr at ${candBrewPrefix} would remove the kept Homebrew installation`;
            }
          }
        }
      } else {
        for (const cpv of candPrefixVariants) {
          const cellarDir = path.posix.join(cpv, 'Cellar', 'harness-mgr');
          const optDir = path.posix.join(cpv, 'opt', 'harness-mgr');
          for (const rawKp of rawKeepPaths) {
            const posixKp = rawKp.replace(/\\/g, '/');
            if (
              posixKp.startsWith('/') &&
              (isPathInsideDir(posixKp, cellarDir, 'linux') || isPathInsideDir(posixKp, optDir, 'linux'))
            ) {
              return `brew uninstall harness-mgr at ${candBrewPrefix} overlaps the kept installation`;
            }
          }
        }
      }
    }
  }
  return null;
}

/**
 * Plan a safe, deterministic, confirm-gated fix for `hm-shadowed` diagnostics (#362).
 * Never mutates disk. Strictly preserves `config.json`, backups, and user data.
 *
 * @param {any} item
 * @param {any} [opts]
 * @returns {Promise<any>}
 */
export async function planHmShadowedFix(item, opts = {}) {
  const base = {
    kind: 'hm-shadowed',
    key: item?.key || 'hm-shadowed:path',
    title: item?.title || 'Resolve multiple hm installations on PATH',
    fixTier: FIX_TIERS.CONFIRM_WITH_DIFF,
    targetPath: item?.path || item?.activeInstall?.execPath || null,
    configPreserved: true,
    dryRun: Boolean(opts.dryRun),
    item,
  };

  const rawInstalls = extractRawHmShadowedInstalls(item);
  if (rawInstalls.length < 2) {
    return {
      ...base,
      ok: true,
      status: 'skipped',
      installs: [],
      kept: null,
      removed: [],
      skipped: [],
      unambiguousAutoSafe: false,
      autoYesUnsafeReason: 'Fewer than 2 hm installations detected; refusing to remove the sole installation.',
      reason: 'Fewer than 2 hm installations detected; refusing to remove the sole installation.',
    };
  }

  const doctorMod = await loadLazyMod('doctor', DOCTOR_MOD_URL);
  const platform = opts.platform || item?.platform || item?.hmSafetyContext?.platform || process.platform;
  const isWin = platform === 'win32';
  const currentEntryPath = opts.currentEntryPath !== undefined ? opts.currentEntryPath : process.argv[1];
  const envForSafety = opts.env || {
    ...(item?.hmSafetyContext?.hmConfigDir ? { HM_CONFIG_DIR: item.hmSafetyContext.hmConfigDir } : {}),
    ...(process.env.HM_CONFIG_DIR ? { HM_CONFIG_DIR: process.env.HM_CONFIG_DIR } : {}),
    ...(process.env.LOCALAPPDATA ? { LOCALAPPDATA: process.env.LOCALAPPDATA } : {}),
    ...(process.env.XDG_CONFIG_HOME ? { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME } : {}),
  };
  const safetyCtx = {
    env: envForSafety,
    platform,
    homeDir: opts.homeDir ?? item?.hmSafetyContext?.homeDir,
    localAppDataDir: opts.localAppDataDir ?? item?.hmSafetyContext?.localAppDataDir,
    xdgConfigHome: opts.xdgConfigHome ?? item?.hmSafetyContext?.xdgConfigHome,
  };
  const deriveBrewFn =
    typeof opts.deriveVerifiedBrewBinary === 'function' ? opts.deriveVerifiedBrewBinary : undefined;

  const installs = rawInstalls.map((raw, i) => {
    const isActive = item?.activeInstall ? raw === item.activeInstall : i === 0;
    const entry = {
      index: i + 1,
      execPath: raw.execPath || null,
      binDir: raw.binDir || (raw.execPath ? path.dirname(raw.execPath) : null),
      entryPath: raw.entryPath || null,
      installDir: raw.installDir || null,
      installType: raw.installType || 'manual',
      shimKind: raw.shimKind || null,
      version: raw.version || null,
      stale: Boolean(raw.stale),
      isSymlink: Boolean(raw.isSymlink),
      hasVerifiedReleaseMarker: Boolean(raw.hasVerifiedReleaseMarker),
      hasUnownedLauncher: Boolean(raw.hasUnownedLauncher),
      pkgInfo: raw.pkgInfo || null,
      commands: Array.isArray(raw.commands) ? [...raw.commands] : [],
      shims: Array.isArray(raw.shims) ? [...raw.shims] : raw.execPath ? [raw.execPath] : [],
      ownedShimFiles: Array.isArray(raw.ownedShimFiles) ? [...raw.ownedShimFiles] : [],
      isActive,
      isCurrentProcess: isHmEntryMatchingCurrentProcess(raw, currentEntryPath, platform),
      _raw: raw,
    };
    const rem = classifyHmInstallRemovability(entry, rawInstalls, { isWin, safetyCtx, doctorMod, deriveBrewFn });
    return {
      ...entry,
      removable: rem.removable,
      unremovableReason: rem.unremovableReason,
      actions: rem.actions,
      manualCommands: rem.manualCommands,
    };
  });

  // Compute smart recommended keep target:
  // non-stale > highest valid semver > npm/homebrew over legacy release > currently active > PATH order
  const ranked = [...installs].sort((a, b) => {
    const cmp = compareHmKeepPreference(a, b, { includeActiveTiebreak: true });
    return cmp !== 0 ? cmp : a.index - b.index;
  });
  const recommended = ranked[0];
  const runnerUp = ranked[1] || null;
  const isAmbiguousRecommendation =
    Boolean(runnerUp) &&
    compareHmKeepPreference(recommended, runnerUp, { includeActiveTiebreak: false }) === 0;

  // Resolve explicit keep selection if provided
  let keep = recommended;
  const hasExplicitKeep =
    opts.keepIndex !== undefined ||
    (typeof opts.keepPath === 'string' && opts.keepPath.trim().length > 0) ||
    (typeof opts.keepType === 'string' && opts.keepType.trim().length > 0);

  if (opts.keepIndex !== undefined && opts.keepIndex !== null) {
    const idx = Number(opts.keepIndex);
    if (!Number.isInteger(idx) || idx < 1 || idx > installs.length) {
      return {
        ...base,
        ok: false,
        status: 'failed',
        installs: installs.map(projectHmInstallSummary),
        recommendedKeepIndex: recommended.index,
        error: `Invalid keepIndex ${opts.keepIndex}; expected 1-${installs.length}`,
      };
    }
    keep = installs[idx - 1];
  } else if (typeof opts.keepPath === 'string' && opts.keepPath.trim()) {
    const targetNorm = normalizeHmComparePath(opts.keepPath, isWin);
    const targetLinkNorm = normalizeHmLinkPath(opts.keepPath, isWin);
    const matched = installs.find(
      (inst) =>
        (inst.execPath &&
          (normalizeHmComparePath(inst.execPath, isWin) === targetNorm ||
            normalizeHmLinkPath(inst.execPath, isWin) === targetLinkNorm)) ||
        (inst.installDir && normalizeHmComparePath(inst.installDir, isWin) === targetNorm)
    );
    if (!matched) {
      return {
        ...base,
        ok: false,
        status: 'failed',
        installs: installs.map(projectHmInstallSummary),
        recommendedKeepIndex: recommended.index,
        error: `No detected hm installation matches keepPath "${opts.keepPath}"`,
      };
    }
    keep = matched;
  } else if (typeof opts.keepType === 'string' && opts.keepType.trim()) {
    const wantType = opts.keepType.trim().toLowerCase();
    const matched = ranked.find((inst) => String(inst.installType || '').toLowerCase() === wantType);
    if (!matched) {
      return {
        ...base,
        ok: false,
        status: 'failed',
        installs: installs.map(projectHmInstallSummary),
        recommendedKeepIndex: recommended.index,
        error: `No detected hm installation matches keepType "${opts.keepType}"`,
      };
    }
    keep = matched;
  }

  // Never allow selecting a stale/broken installation as the kept target (default or explicit).
  if (isKeptInstallBrokenOnDisk(keep)) {
    const staleMsg = `Refusing to keep stale/broken hm installation (${keep.execPath || keep.installDir || 'unknown'}): target entry point does not exist on disk.`;
    return {
      ...base,
      ok: false,
      status: 'failed',
      installs: installs.map(projectHmInstallSummary),
      recommendedKeepIndex: recommended.index,
      kept: projectHmInstallSummary(keep),
      removed: [],
      skipped: [],
      unambiguousAutoSafe: false,
      autoYesUnsafeReason: staleMsg,
      error: staleMsg,
    };
  }

  // Partition other installs into removable vs unremovable (never allowing removal to overlap kept install)
  const candidates = installs.filter((inst) => inst.index !== keep.index);
  const removableTargets = [];
  const skippedTargets = [];
  const warnings = [];

  for (const cand of candidates) {
    if (!cand.removable) {
      skippedTargets.push(cand);
      continue;
    }
    const overlapReason = doesHmRemovalOverlapKeep(cand, keep, isWin);
    if (overlapReason) {
      skippedTargets.push({
        ...cand,
        removable: false,
        unremovableReason: overlapReason,
        manualCommands: [
          {
            command: null,
            note: `${overlapReason}. Adjust PATH order instead of uninstalling the shared package.`,
          },
        ],
      });
      continue;
    }
    if (cand.isCurrentProcess && isWin) {
      warnings.push(
        `[${cand.index}] ${cand.installType} (${cand.execPath}) is the currently running hm process; if Windows locks files (EBUSY/EPERM), re-run cleanup from the kept binary (${keep.execPath}).`
      );
    }
    removableTargets.push(cand);
  }

  if (removableTargets.some((rt) => rt.isActive)) {
    warnings.push(
      `Removing the active hm copy: ${isWin ? 'open a new terminal' : 'restart your shell (or run `hash -r`)'} so \`hm\` resolves to ${keep.execPath}.`
    );
  }

  const allManualTargets = skippedTargets.length > 0 ? skippedTargets : candidates;
  const manualGuidance = buildManualGuidanceForHmInstalls(allManualTargets);
  const deletePaths = [];
  let hasStreamingCommands = false;
  for (const rt of removableTargets) {
    for (const act of rt.actions) {
      if (act.kind === 'unlink-files') deletePaths.push(...act.files);
      else if (act.kind === 'rmdir-release-app') deletePaths.push(act.dir);
      else if (act.kind === 'npm-uninstall' || act.kind === 'brew-uninstall') hasStreamingCommands = true;
    }
  }

  // Non-interactive `--yes` safety gate:
  // Only allow unattended removal when the kept install is unambiguous & non-stale, preserves `hm` if any target provides it, and every other install is safely removable.
  const providesPrimaryHm = (inst) => {
    if (Array.isArray(inst?.commands) && inst.commands.length > 0) {
      return inst.commands.some((c) => String(c || '').toLowerCase() === 'hm');
    }
    const base = inst?.execPath ? path.basename(inst.execPath).toLowerCase().replace(/\.(?:cmd|ps1|exe|bat)$/, '') : '';
    return !base || base === 'hm';
  };
  const removedProvidesHm = removableTargets.some((rt) => providesPrimaryHm(rt));
  const keptProvidesHm = providesPrimaryHm(keep);
  // cmd.exe starts `hm` only through a PATHEXT launcher (.com/.exe/.bat/.cmd); `hm.ps1` alone is not enough.
  const providesCmdExeHm = (inst) =>
    [inst?.execPath, ...(Array.isArray(inst?.shims) ? inst.shims : []), ...(Array.isArray(inst?.ownedShimFiles) ? inst.ownedShimFiles : [])].some(
      (f) => typeof f === 'string' && /^hm\.(?:com|exe|bat|cmd)$/i.test(path.win32.basename(f))
    );
  const removesLastCmdExeHm = isWin && removableTargets.some((rt) => providesCmdExeHm(rt)) && !providesCmdExeHm(keep);

  let autoYesUnsafeReason = null;
  if (keep.stale) {
    autoYesUnsafeReason = `Recommended kept installation (${keep.execPath}) is stale; choose a healthy installation interactively.`;
  } else if (removedProvidesHm && !keptProvidesHm) {
    autoYesUnsafeReason = `Refusing unattended removal because kept installation (${keep.execPath}) does not provide the primary 'hm' command.`;
  } else if (removesLastCmdExeHm) {
    autoYesUnsafeReason = `Refusing unattended removal because kept installation (${keep.execPath}) has no cmd.exe-compatible 'hm' launcher (.cmd/.exe/.bat); cmd.exe could no longer run hm.`;
  } else if (!hasExplicitKeep && isAmbiguousRecommendation) {
    autoYesUnsafeReason =
      'Multiple hm installations have equal version and install type; re-run interactively to choose which installation to keep.';
  } else if (skippedTargets.length > 0) {
    const types = [...new Set(skippedTargets.map((s) => s.installType))].join(', ');
    autoYesUnsafeReason = `Refusing unattended removal because ${skippedTargets.length} shadowed installation(s) (${types}) cannot be automatically removed safely.`;
  } else if (removableTargets.length === 0) {
    autoYesUnsafeReason = 'No shadowed hm installations can be automatically removed safely.';
  }
  const unambiguousAutoSafe = autoYesUnsafeReason === null;

  const keptSummary = projectHmInstallSummary(keep);
  const removedSummaries = removableTargets.map((rt) => ({
    ...projectHmInstallSummary(rt),
    actions: rt.actions.map((a) => ({
      kind: a.kind,
      label: a.label,
      ...(a.files ? { files: [...a.files] } : {}),
      ...(a.dir ? { dir: a.dir } : {}),
      ...(a.cmd ? { cmd: a.cmd, args: [...(a.args || [])] } : {}),
    })),
  }));
  const skippedSummaries = skippedTargets.map((st) => ({
    ...projectHmInstallSummary(st),
    manualCommands: (st.manualCommands || []).map((c) => ({
      command: c.command ?? null,
      note: c.note ?? null,
    })),
  }));

  if (removableTargets.length === 0) {
    return {
      ...base,
      ok: true,
      status: 'skipped',
      installs: installs.map(projectHmInstallSummary),
      recommendedKeepIndex: recommended.index,
      kept: keptSummary,
      removed: [],
      skipped: skippedSummaries,
      unambiguousAutoSafe: false,
      autoYesUnsafeReason,
      warnings,
      manualGuidance,
      reason: 'No other hm installations can be automatically removed safely; see manual cleanup instructions.',
    };
  }

  const previewLines = [
    `KEEP:      ${formatHmInstallLabel(keep)}${keep.index === recommended.index ? ' (recommended)' : ''}`,
    ...removableTargets.flatMap((rt) => [
      `REMOVE:    ${formatHmInstallLabel(rt)}`,
      ...rt.actions.map((a) => `  - ${a.label}`),
    ]),
    ...skippedTargets.map(
      (st) => `SKIP:      ${formatHmInstallLabel(st)} — ${st.unremovableReason || 'manual cleanup required'}`
    ),
    'Preserved: config.json, backups, and user data will NOT be modified.',
    ...warnings.map((w) => `Warning:   ${w}`),
  ];

  return {
    ...base,
    ok: true,
    status: 'planned',
    deletesFiles: deletePaths.length > 0,
    deletePaths,
    hasStreamingCommands,
    installs: installs.map(projectHmInstallSummary),
    recommendedKeepIndex: recommended.index,
    kept: keptSummary,
    removed: removedSummaries,
    skipped: skippedSummaries,
    removableTargets,
    skippedTargets,
    safetyCtx,
    platform,
    unambiguousAutoSafe,
    autoYesUnsafeReason,
    warnings,
    manualGuidance,
    summary: `Keep ${keep.installType}${keep.version ? ` v${keep.version}` : ''} (${keep.execPath}); remove ${removableTargets.length} shadowed hm install(s) (config.json preserved)`,
    previewLines,
  };
}

/**
 * Execute a planned `hm-shadowed` fix safely (`shell: false`, re-validating every path & preserving `config.json`).
 *
 * @param {any} plan
 * @param {any} [opts]
 */
export async function executeHmShadowedFix(plan, opts = {}) {
  if (!plan || typeof plan !== 'object') {
    return { ok: false, status: 'failed', removed: [], configPreserved: true, dryRun: false, error: 'Invalid hm-shadowed fix plan' };
  }
  if (plan.status !== 'planned') {
    return {
      ...plan,
      ok: plan.status === 'skipped' || plan.status === 'noop',
      removed: [],
      dryRun: false,
      configPreserved: true,
      message: plan.reason || plan.error || 'Nothing to apply',
    };
  }
  if (!plan.kept || !Array.isArray(plan.removableTargets) || plan.removableTargets.length === 0) {
    return {
      ...plan,
      ok: false,
      status: 'failed',
      removed: [],
      dryRun: false,
      configPreserved: true,
      error: 'Refusing hm-shadowed fix without a verified kept installation and at least one removal target.',
    };
  }

  // Two cleanup sessions can each keep the install the other removes. One shared lock covers the keeper
  // check and every removal, so a second session waits, then fails its own keeper check or is refused.
  const lock = await acquireHmCleanupLock(opts.lockPath, opts.lockWaitMs);
  if ('error' in lock) {
    return { ...plan, ok: false, status: 'failed', removed: [], dryRun: false, configPreserved: true, error: lock.error };
  }
  try {
    return await executeHmShadowedFixLocked(plan, opts);
  } finally {
    lock.release();
  }
}

/**
 * One lock for every hm process of this user. The path comes from the account database (not `TMPDIR`,
 * `HOME`, or `XDG_CONFIG_HOME`), so two shells with different environments still share it.
 */
function defaultHmCleanupLockPath() {
  let home = '';
  try {
    home = os.userInfo().homedir || '';
  } catch {}
  if (!home) home = os.homedir();
  const dir = IS_WIN ? path.join(home, 'AppData', 'Local', 'harness-mgr') : path.join(home, '.config', 'harness-mgr');
  return path.join(dir, 'hm-shadowed-cleanup.lock');
}

/**
 * @param {string} [lockPathOpt]
 * @param {number} [waitMsOpt]
 * @returns {Promise<{ ok: true, release: () => void } | { ok: false, error: string }>}
 * @feature config-writes
 * @boundary Creates, reclaims, and removes the exclusive lockfile for shadowed hm install cleanup.
 */
async function acquireHmCleanupLock(lockPathOpt, waitMsOpt) {
  const lockPath = typeof lockPathOpt === 'string' && lockPathOpt.trim() ? lockPathOpt : defaultHmCleanupLockPath();
  const waitMs = Number.isFinite(waitMsOpt) ? Number(waitMsOpt) : 5000;
  const token = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2)}`;
  const deadline = Date.now() + waitMs;
  const refuse = (/** @type {string} */ why) => ({ ok: /** @type {const} */ (false), error: `Refused cleanup: ${why}` });
  try {
    fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  } catch (err) {
    return refuse(`could not create the cleanup lock directory (${path.dirname(lockPath)}): ${err?.message || err}`);
  }
  let holder = 'unknown';
  for (let attempt = 0; ; attempt++) {
    // The deadline and the delay apply to every retry, whatever its reason
    if (attempt > 0) {
      if (Date.now() >= deadline) {
        return refuse(
          `another hm cleanup is in progress (pid ${holder}, lock ${lockPath}). Wait for it to finish, then re-run \`hm doctor --fix\` for a fresh preview.`
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, token);
      } finally {
        fs.closeSync(fd);
      }
      return {
        ok: true,
        release: () => {
          try {
            if (fs.readFileSync(lockPath, 'utf8') === token) fs.unlinkSync(lockPath);
          } catch {}
        },
      };
    } catch (err) {
      if (err?.code !== 'EEXIST') return refuse(`could not create the cleanup lock (${lockPath}): ${err?.message || err}`);
    }
    let raw;
    try {
      raw = fs.readFileSync(lockPath, 'utf8');
    } catch (err) {
      if (err?.code === 'ENOENT') continue; // the owner released it: try again
      return refuse(`the cleanup lock (${lockPath}) exists but cannot be read: ${err?.message || err}`);
    }
    const pid = Number.parseInt(raw.split(':')[0], 10);
    if (!Number.isInteger(pid) || pid <= 0) {
      // Empty while its owner writes the token, or damaged: never reclaimed automatically
      continue;
    }
    holder = String(pid);
    let ownerExited = false;
    try {
      process.kill(pid, 0);
    } catch (killErr) {
      ownerExited = killErr?.code === 'ESRCH';
    }
    // A lock is reclaimed only after its owner exited, never by age: a paused owner keeps its lock
    if (!ownerExited) continue;
    // The rename is atomic, so one reclaimer wins. If the file taken is a replacement lock (not the
    // stale one that was read), it is put back.
    const taken = `${lockPath}.reclaim-${process.pid}-${Math.random().toString(36).slice(2)}`;
    try {
      fs.renameSync(lockPath, taken);
    } catch {
      continue;
    }
    try {
      if (fs.readFileSync(taken, 'utf8') !== raw) {
        try {
          fs.linkSync(taken, lockPath);
        } catch {}
      }
    } catch {}
    try {
      fs.unlinkSync(taken);
    } catch {}
  }
}

/**
 * @feature config-writes
 * @boundary Deletes shadowed hm install files and directories after confirmation-time safety checks.
 * @feature subprocess
 * @boundary Runs package-manager or elevated removal commands with shell: false for shadowed hm installs.
 */
async function executeHmShadowedFixLocked(plan, opts = {}) {
  const doctorMod = await loadLazyMod('doctor', DOCTOR_MOD_URL);
  const platform = plan.platform || opts.platform || process.platform;
  const isWin = platform === 'win32';

  // Safety rule: verify the kept launcher AND its target entry/installDir still exist and match the plan before removing anything!
  const keptCheck = verifyKeptHmInstallBeforeRemoval(plan.kept, isWin);
  if (!keptCheck.ok) {
    return {
      ...plan,
      ok: false,
      status: 'failed',
      removed: [],
      dryRun: false,
      configPreserved: true,
      error: keptCheck.error,
    };
  }

  const execSafetyCtx = {
    ...(plan.safetyCtx || { env: process.env, platform }),
    env: {
      ...plan.safetyCtx?.env,
      ...opts.env,
    },
  };
  const unlinkFile = typeof opts.unlinkFile === 'function' ? opts.unlinkFile : (p) => fs.unlinkSync(p);
  const removeDir =
    typeof opts.removeDir === 'function'
      ? opts.removeDir
      : (d) => fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });

  const removedResults = [];
  const runtimeSkipped = [];
  const warnings = [...(Array.isArray(plan.warnings) ? plan.warnings : [])];
  const errors = [];

  for (const target of plan.removableTargets) {
    if (opts.signal?.aborted) {
      errors.push('Cancelled by user');
      break;
    }
    const targetFilesRemoved = [];
    const targetDirsRemoved = [];
    const targetLeftoverDirs = [];
    const targetCommandsRun = [];
    let targetFailed = false;
    let abortedBeforeAppDir = false;

    for (const act of target.actions || []) {
      if (act.kind === 'unlink-files') {
        // Reclassify release directory before unlinking any shims: fail closed when it became a git checkout
        // or its version / install mode no longer matches the previewed plan
        if (target.installType === 'release' && target.installDir) {
          const absReleaseDir = path.resolve(target.installDir);
          const driftReason = detectReleaseIdentityDrift(target, absReleaseDir, doctorMod, isWin);
          if (driftReason) {
            const gitMsg = `Refused cleanup before unlinking shims: ${driftReason} Re-run \`hm doctor --fix\` for a fresh preview.`;
            warnings.push(gitMsg);
            errors.push(gitMsg);
            targetFailed = true;
            abortedBeforeAppDir = true;
            break;
          }
        }
        const rawFiles = Array.isArray(act.files) ? [...act.files] : [];
        // Pre-verify every existing shim file against the planned removal target BEFORE unlinking any file in the group
        let precheckFailed = false;
        for (const filePath of rawFiles) {
          const lst = lstatSafe(filePath);
          if (!lst) continue;
          const backupsRoot = findHmBackupsRootContainingPath(filePath, execSafetyCtx);
          if (backupsRoot) {
            const backupsMsg = `Refused shim file before deletion (${filePath}): path resolves inside the hm backups directory (${backupsRoot}). Backups are never modified.`;
            warnings.push(backupsMsg);
            errors.push(backupsMsg);
            targetFailed = true;
            abortedBeforeAppDir = true;
            precheckFailed = true;
            break;
          }
          const binDir = path.dirname(path.resolve(filePath));
          const check = verifyHmShimFileMatchesTarget(filePath, binDir, target, isWin, doctorMod);
          if (!check.ok) {
            errors.push(
              `Refused shim file before deletion (${filePath}): ${check.reason}. Re-run \`hm doctor --fix\` for a fresh preview.`
            );
            targetFailed = true;
            abortedBeforeAppDir = true;
            precheckFailed = true;
            break;
          }
        }
        if (precheckFailed) break;

        // Unlink hm-shim.json last so sibling Windows shim helpers remain verifiable right up to each unlink
        const orderedFiles = [...rawFiles].sort((a, b) => {
          const aIsJson = path.basename(a).toLowerCase() === 'hm-shim.json' ? 1 : 0;
          const bIsJson = path.basename(b).toLowerCase() === 'hm-shim.json' ? 1 : 0;
          return aIsJson - bIsJson;
        });

        for (const filePath of orderedFiles) {
          const lst = lstatSafe(filePath);
          if (!lst) continue;
          const backupsRoot = findHmBackupsRootContainingPath(filePath, execSafetyCtx);
          if (backupsRoot) {
            const backupsMsg = `Refused shim file before deletion (${filePath}): path resolves inside the hm backups directory (${backupsRoot}). Backups are never modified.`;
            warnings.push(backupsMsg);
            errors.push(backupsMsg);
            targetFailed = true;
            abortedBeforeAppDir = true;
            break;
          }
          const binDir = path.dirname(path.resolve(filePath));
          const check = verifyHmShimFileMatchesTarget(filePath, binDir, target, isWin, doctorMod);
          if (!check.ok) {
            errors.push(
              `Refused shim file before deletion (${filePath}): ${check.reason}. Re-run \`hm doctor --fix\` for a fresh preview.`
            );
            targetFailed = true;
            abortedBeforeAppDir = true;
            break;
          }
          try {
            unlinkFile(filePath);
            targetFilesRemoved.push(filePath);
          } catch (err) {
            const code = err?.code || '';
            if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') {
              const lockMsg =
                `Could not remove ${filePath} (${code} — file may be in use by the current hm process). ` +
                `Re-run cleanup using the kept hm binary (${plan.kept.execPath}).`;
              warnings.push(lockMsg);
              errors.push(lockMsg);
              targetFailed = true;
              abortedBeforeAppDir = true;
              break;
            }
            errors.push(`Failed to remove ${filePath}: ${err?.message || String(err)}`);
            targetFailed = true;
            abortedBeforeAppDir = true;
            break;
          }
        }
        if (abortedBeforeAppDir) break;
      } else if (act.kind === 'rmdir-release-app') {
        const absDir = path.resolve(act.dir);
        const lst = lstatSafe(absDir);
        if (!lst) continue;
        const protectedAppReason = findProtectedDataInsideRemovalRoots([absDir], execSafetyCtx);
        const liveReleaseMode = doctorMod.detectInstallModeNonblocking(absDir, isWin);
        const hasGitMarker = Boolean(lstatSafe(path.join(absDir, '.git')));
        const isSafeAppDir =
          !lst.isSymbolicLink() &&
          lst.isDirectory() &&
          path.basename(absDir).toLowerCase() === 'app' &&
          !hasGitMarker &&
          liveReleaseMode?.mode === 'release' &&
          Boolean(doctorMod.hasVerifiedReleaseMarkerNonblocking(absDir)) &&
          !lstatSafe(path.join(absDir, 'config.json')) &&
          !lstatSafe(path.join(absDir, 'backups')) &&
          !protectedAppReason &&
          doctorMod.isReleaseDirSafeForRecursiveCleanup(absDir, {
            ...execSafetyCtx,
            otherInstalls: [plan.kept],
          });
        // Recheck version / install mode right before the recursive delete (an updater may replace `app/`
        // after the shim checks above)
        const appDrift =
          target.installType === 'release' ? detectReleaseIdentityDrift(target, absDir, doctorMod, isWin) : null;
        if (appDrift) {
          const driftMsg = `Refused removing release directory: ${appDrift} Re-run \`hm doctor --fix\` for a fresh preview.`;
          warnings.push(driftMsg);
          errors.push(driftMsg);
          targetFailed = true;
          continue;
        }
        if (!isSafeAppDir) {
          const skipMsg = hasGitMarker || liveReleaseMode?.mode === 'git'
            ? `Refused removing release directory ${absDir}: directory is now a git checkout.`
            : protectedAppReason ||
              `Skipped removing release directory ${absDir}: failed pre-delete safety re-verification.`;
          warnings.push(skipMsg);
          errors.push(skipMsg);
          targetFailed = true;
          continue;
        }
        try {
          removeDir(absDir);
          targetDirsRemoved.push(absDir);
        } catch (err) {
          const code = err?.code || '';
          if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') {
            const manualCmd = isWin
              ? `Remove-Item -LiteralPath ${quotePowerShellLiteral(absDir)} -Recurse -Force`
              : `rm -rf ${quotePosixSingle(absDir)}`;
            const lockMsg =
              `Removed shims, but ${absDir} is locked by the running process (${code}). ` +
              `Close this terminal and remove it manually: ${manualCmd}`;
            warnings.push(lockMsg);
            targetLeftoverDirs.push({ path: absDir, code, recoveryCommand: manualCmd });
            if (targetFilesRemoved.length === 0) {
              errors.push(lockMsg);
              targetFailed = true;
            }
          } else {
            errors.push(`Failed to remove release app directory ${absDir}: ${err?.message || String(err)}`);
            targetFailed = true;
          }
        }
      } else if (act.kind === 'npm-uninstall' || act.kind === 'brew-uninstall') {
        const { isOfflineMode } = await loadLazyMod('net', NET_MOD_URL);
        if (isOfflineMode({ env: opts.env || process.env, offline: opts.offline })) {
          const offlineMsg = `Offline mode is active (--offline / HM_OFFLINE=1 / offlineMode); ${act.kind} is disabled.`;
          warnings.push(offlineMsg);
          errors.push(offlineMsg);
          targetFailed = true;
          break;
        }
        const removalRoots =
          act.kind === 'npm-uninstall'
            ? buildNpmRemovalRoots(target, { prefix: act.prefix, packageName: act.packageName }, isWin)
            : buildBrewRemovalRoots(target, act.brewBin || act.cmd);
        const protectedReason = findProtectedDataInsideRemovalRoots(removalRoots, execSafetyCtx);
        if (protectedReason) {
          errors.push(protectedReason);
          targetFailed = true;
          break;
        }
        // Recheck canonical package root overlap with kept install immediately before spawning npm/brew
        const keptRoots = [plan.kept?.installDir, plan.kept?.entryPath, plan.kept?.execPath]
          .filter((p) => typeof p === 'string' && p.trim())
          .map((p) => normalizeHmComparePath(p, isWin));
        const liveOverlap = removalRoots.some((root) => {
          const canonRoot = normalizeHmComparePath(root, isWin);
          return keptRoots.some(
            (kr) => kr === canonRoot || isPathInsideDir(canonRoot, kr, platform) || isPathInsideDir(kr, canonRoot, platform)
          );
        });
        const recheckOverlap = liveOverlap
          ? `Refusing ${act.kind}: removal root now resolves to the kept hm installation.`
          : doesHmRemovalOverlapKeep(target, plan.kept, isWin);
        if (recheckOverlap) {
          errors.push(recheckOverlap);
          targetFailed = true;
          break;
        }
        if (act.kind === 'npm-uninstall') {
          // Reclassify the live package directory right before `npm uninstall -g`: abort when its identity
          // (installation type + version) changed since the preview, or it became a Git checkout.
          const identityDrift = detectNpmUninstallIdentityDrift(target, removalRoots, act, doctorMod, isWin);
          if (identityDrift) {
            errors.push(identityDrift);
            targetFailed = true;
            break;
          }
        } else {
          const brewDrift = detectBrewUninstallIdentityDrift(target, doctorMod, isWin, act.brewBin || act.cmd);
          if (brewDrift) {
            errors.push(brewDrift);
            targetFailed = true;
            break;
          }
        }
        const cmd = act.cmd;
        const args = Array.isArray(act.args) ? act.args : [];
        // Keep Homebrew from autoremoving dependencies (e.g. the Node runtime the kept install uses)
        const brewEnv =
          act.kind === 'brew-uninstall' ? { ...(opts.env || process.env), HOMEBREW_NO_AUTOREMOVE: '1' } : null;
        let res;
        if (typeof opts.runCommand === 'function') {
          res = await opts.runCommand(cmd, args, {
            shell: false,
            signal: opts.signal,
            onLine: opts.onLine,
            env: brewEnv || opts.env,
          });
        } else {
          const { resolveStandaloneInstallerCommand } = await loadLazyMod('utilities', UTILITIES_MOD_URL);
          const { runStreamingCommand } = await loadLazyMod('updater', UPDATER_MOD_URL);
          let runBin = cmd;
          let runEnv = brewEnv || opts.env;
          if (act.kind === 'npm-uninstall') {
            const resolvedCmd = resolveStandaloneInstallerCommand('npm', {
              platform,
              env: opts.env,
              homeDir: opts.homeDir,
              cwd: opts.cwd,
              processCwd: process.cwd(),
            });
            if (!resolvedCmd.ok || !resolvedCmd.path) {
              errors.push(resolvedCmd.error || 'Safe npm executable not found outside checkout');
              targetFailed = true;
              break;
            }
            runBin = resolvedCmd.path;
            runEnv = resolvedCmd.env || opts.env;
          }
          res = await runStreamingCommand(runBin, args, {
            cwd: os.tmpdir(),
            onLine: opts.onLine || (() => {}),
            signal: opts.signal,
            env: runEnv,
          });
        }
        if (!res?.ok) {
          errors.push(res?.error || `Command "${act.label}" exited with code ${res?.code ?? 1}`);
          targetFailed = true;
          break;
        }
        targetCommandsRun.push({ cmd, args: [...args], label: act.label });
      }
    }

    if (!targetFailed) {
      removedResults.push({
        ...projectHmInstallSummary(target),
        // Shims are gone but the release directory survived (EACCES/EPERM/EBUSY): partial, not fully removed
        ...(targetLeftoverDirs.length > 0 ? { partial: true, leftoverDirs: targetLeftoverDirs } : {}),
        removedFiles: targetFilesRemoved,
        removedDirs: targetDirsRemoved,
        commandsRun: targetCommandsRun,
      });
    } else if (targetFilesRemoved.length > 0 || targetDirsRemoved.length > 0 || targetCommandsRun.length > 0) {
      removedResults.push({
        ...projectHmInstallSummary(target),
        partial: true,
        ...(targetLeftoverDirs.length > 0 ? { leftoverDirs: targetLeftoverDirs } : {}),
        removedFiles: targetFilesRemoved,
        removedDirs: targetDirsRemoved,
        commandsRun: targetCommandsRun,
      });
    } else {
      runtimeSkipped.push({
        ...projectHmInstallSummary(target),
        unremovableReason: errors[errors.length - 1] || 'Removal failed',
      });
    }
  }

  const ok = errors.length === 0;
  const skippedCombined = [...(Array.isArray(plan.skipped) ? plan.skipped : []), ...runtimeSkipped];
  const leftoverDirs = removedResults.flatMap((r) => (Array.isArray(r.leftoverDirs) ? r.leftoverDirs : []));
  const partialCount = removedResults.filter((r) => r.partial).length;
  const fullCount = removedResults.length - partialCount;
  const leftoverNote =
    leftoverDirs.length > 0
      ? `; ${partialCount} partially removed — directory left behind: ${leftoverDirs
          .map((l) => `${l.path} (${l.code}; remove manually: ${l.recoveryCommand})`)
          .join(', ')}`
      : '';
  return {
    ...plan,
    ok,
    status: ok ? 'applied' : 'failed',
    kept: plan.kept,
    removed: removedResults,
    skipped: skippedCombined,
    dryRun: false,
    configPreserved: true,
    warnings,
    ...(leftoverDirs.length > 0 ? { partial: true, leftoverDirs } : {}),
    message: ok
      ? `Kept ${plan.kept.installType}${plan.kept.version ? ` v${plan.kept.version}` : ''} (${plan.kept.execPath}) and removed ${fullCount} shadowed hm install(s) (config.json preserved)${leftoverNote}`
      : `hm-shadowed cleanup completed with errors (${fullCount} removed, ${errors.length} error(s))${leftoverNote}`,
    ...(errors.length > 0 ? { error: errors.join('; ') } : {}),
  };
}

// ═════════════════════════════════════════════════════════════════════════════
// Tier 2 Fixer 7: npm-allow-scripts (confirm-gated policy approval #363)
// ═════════════════════════════════════════════════════════════════════════════

async function planNpmAllowScriptsFix(item) {
  const info = item?.npmAllowScripts || {};
  const prefixDir = typeof info.prefixDir === 'string' ? info.prefixDir.trim() : '';
  const pkgName = typeof info.pkgName === 'string' ? info.pkgName.trim() : '';
  const installedVersion = typeof info.installedVersion === 'string' ? info.installedVersion.trim() : '';
  const reviewedSpec =
    typeof info.spec === 'string' && info.spec.trim()
      ? info.spec.trim()
      : installedVersion && pkgName
        ? `${pkgName}@${installedVersion}`
        : pkgName;
  const base = {
    kind: 'npm-allow-scripts',
    key: item?.key || `npm-allow-scripts:${prefixDir}:${reviewedSpec || pkgName}`,
    title: item?.title || `Approve npm allowScripts policy for ${reviewedSpec || 'package'}`,
    fixTier: FIX_TIERS.CONFIRM_WITH_DIFF,
    targetPath: info.packageJsonPath || (prefixDir ? path.join(prefixDir, 'package.json') : item?.path || null),
    prefixDir,
    pkgNames: pkgName ? [pkgName] : [],
    specs: reviewedSpec ? [reviewedSpec] : [],
    spec: reviewedSpec,
    stalePins: Array.isArray(info.stalePins) ? [...info.stalePins] : [],
    scriptsSummary: typeof info.scriptsSummary === 'string' ? info.scriptsSummary : '',
    requiresExplicitConsent: true,
    item,
  };

  if (info.canAutoFix === false) {
    return {
      ...base,
      ok: true,
      status: 'skipped',
      reason:
        info.withheldReason ||
        'Automatic allowScripts approval is withheld for this entry; review and approve manually with `npm install-scripts`.',
    };
  }

  if (!prefixDir || !pkgName) {
    return {
      ...base,
      ok: true,
      status: 'skipped',
      reason: 'Missing local prefix directory or package name for npm allowScripts fix',
    };
  }
  if (isRemoteOrWslUncPathLocal(prefixDir) || isWslUncPathLocal(prefixDir)) {
    return {
      ...base,
      ok: false,
      status: 'failed',
      error: 'Refusing to run npm install-scripts on a remote/UNC/WSL path',
    };
  }

  const { isSafeNpmPackageName, isSafeNpmPackageSpec, buildNpmAllowScriptsRemediation } = await loadLazyMod('updater', UPDATER_MOD_URL);
  if (!isSafeNpmPackageName(pkgName) || !isSafeNpmPackageSpec(reviewedSpec)) {
    return {
      ...base,
      ok: false,
      status: 'failed',
      error: `Refused unsafe npm package spec: ${reviewedSpec || pkgName}`,
    };
  }
  const remediation = buildNpmAllowScriptsRemediation(
    [{ pkgName, version: installedVersion || undefined, spec: reviewedSpec }],
    prefixDir
  );
  if (!remediation?.canRunInPrefix) {
    return {
      ...base,
      ok: true,
      status: 'skipped',
      reason: 'Cannot construct safe local-prefix npm allowScripts remediation commands',
    };
  }

  const previewLines = [
    `Prefix:  ${prefixDir}`,
    `Package: ${reviewedSpec}`,
    ...(base.stalePins.length > 0 ? [`Stale:   ${base.stalePins.join(', ')}`] : []),
    ...(base.scriptsSummary ? [`Scripts: ${base.scriptsSummary}`] : []),
    `Command: npm install-scripts approve --allow-scripts-pin=true ${reviewedSpec}`,
    'Note:    Records version-pinned allowScripts policy only (shell: false); run `npm rebuild` separately if a native/postinstall artifact needs rebuilding',
  ];

  return {
    ...base,
    ok: true,
    status: 'planned',
    commands: remediation.commands,
    summary: `Approve allowScripts policy for ${reviewedSpec} in ${prefixDir}`,
    previewLines,
  };
}

/**
 * @feature subprocess
 * @boundary Runs the planned npm configuration command to allow install scripts.
 */
async function applyNpmAllowScriptsFix(plan, opts = {}) {
  const updaterMod = await loadLazyMod('updater', UPDATER_MOD_URL);
  const { createGuardedMutators } = await loadLazyMod('autoBackup', AUTO_BACKUP_MOD_URL);
  // Snapshots the prefix's package.json policy before the approval rewrites it.
  const { approveAndRebuildNpmScripts } = createGuardedMutators(updaterMod, null);
  const specs = Array.isArray(plan.specs) && plan.specs.length > 0
    ? plan.specs
    : plan.spec
      ? [plan.spec]
      : [];
  const res = await approveAndRebuildNpmScripts({
    pkgNames: Array.isArray(plan.pkgNames) ? plan.pkgNames : [],
    specs,
    prefixDir: plan.prefixDir,
    rebuild: Boolean(opts.rebuild),
    onLine: opts.onLine || (() => {}),
    signal: opts.signal || null,
    ...(typeof opts.spawnFn === 'function' ? { spawnFn: opts.spawnFn } : {}),
    ...(typeof opts.runCommand === 'function' ? { runCommand: opts.runCommand } : {}),
  });
  if (!res?.ok) {
    return {
      ...plan,
      ok: false,
      status: 'failed',
      error: res?.error || `npm allowScripts fix failed at step "${res?.step || 'unknown'}"`,
    };
  }
  const label = (specs.length > 0 ? specs : plan.pkgNames || []).join(', ');
  return {
    ...plan,
    ok: true,
    status: 'applied',
    message: opts.rebuild
      ? `Approved install scripts and rebuilt ${label} in ${plan.prefixDir}`
      : `Approved allowScripts policy for ${label} in ${plan.prefixDir}`,
  };
}

// ═════════════════════════════════════════════════════════════════════════════
// Tier 2: duplicate instruction paragraphs (#459, logic in doctor-fix-dup-paragraph.js)
// ═════════════════════════════════════════════════════════════════════════════

const DUP_PARAGRAPH_IO = {
  readFileSingleFd,
  verifyNoSymlinkedAncestors,
  buildRedactedUnifiedDiff,
  invokeBackupStrict,
  mergeExtraAllowedRoots,
  maxBytes: MAX_FIX_TEXT_BYTES,
};

const SKILL_DRIFT_IO = {
  fixTier: FIX_TIERS.CONFIRM_WITH_DIFF,
  readFileSingleFd,
  getAllowedSkillRootSpecs,
  validateSkillDirInsideAllowedRoots,
  verifyNoSymlinkedAncestors,
  buildRedactedUnifiedDiff,
  invokeBackupStrict,
  mergeExtraAllowedRoots,
  resolveValidatedBackupStoreDir,
  loadBackupMod: () => loadLazyMod('backup', BACKUP_MOD_URL),
  benignManifestReasons: BENIGN_MANIFEST_ONLY_REASONS,
  maxFileBytes: MAX_BACKUP_FILE_BYTES,
  maxTreeFiles: MAX_SKILL_TREE_FILES,
  maxTreeBytes: MAX_SKILL_TREE_BYTES,
};

/**
 * Plan a skill-drift resolution (#583) for a `skill-override` item or `{ skill }`.
 * Options: `strategy`/`skillStrategy` (`link`|`copy`), `source`, `confirmAmbiguous`, `homeDir`.
 *
 * @param {any} item
 * @param {any} [opts]
 */
export function planSkillDriftResolution(item, opts = {}) {
  const strategy = opts.strategy || opts.skillStrategy;
  return planSkillDrift(item, { ...opts, ...(strategy ? { strategy } : {}) }, SKILL_DRIFT_IO);
}

/**
 * Apply planned skill-drift resolutions behind one pre-mutation snapshot (#583, #259).
 *
 * @param {any[]} plans
 * @param {any} [opts]
 * @feature config-writes
 * @boundary Replaces stale skill copies with a link to, or a copy of, the canonical skill after a verified backup.
 */
export function applySkillDriftResolutions(plans, opts = {}) {
  return applySkillDriftPlans(Array.isArray(plans) ? plans : [], opts, SKILL_DRIFT_IO);
}

/**
 * Create a link to (or a copy of) a canonical skill in a harness skill root where none exists (#617).
 *
 * @param {string} canonicalDir
 * @param {string} targetDir
 * @param {{ strategy?: 'link'|'copy', platform?: string, homeDir?: string }} [opts]
 * @feature config-writes
 * @boundary Creates a skill link or copy in a trusted harness skill root; never overwrites an existing entry.
 */
export function createSkillHarnessLink(canonicalDir, targetDir, opts = {}) {
  return placeSkillLink(canonicalDir, targetDir, opts, SKILL_DRIFT_IO);
}

// ═════════════════════════════════════════════════════════════════════════════
// Unified Plan & Apply Entrypoints
// ═════════════════════════════════════════════════════════════════════════════

/**
 * Compute a safe dry-run plan (including redacted diff or byte-reclaim previews for Tier 2)
 * for a single Doctor diagnostic item without mutating disk.
 *
 * @param {any} item
 * @param {any} [opts]
 * @returns {Promise<any>}
 */
export async function planDoctorFix(item, opts = {}) {
  if (!item || typeof item !== 'object') {
    return { ok: false, status: 'failed', fixTier: FIX_TIERS.MANUAL_GUIDED, error: 'Invalid diagnostic item' };
  }
  if (isFixableWinTomlBackslashItem(item)) {
    return planMcpWindowsFix(item, opts);
  }
  if (isDuplicateParagraphItem(item)) {
    return planDuplicateParagraphFix(opts.dupItems || item, opts, DUP_PARAGRAPH_IO);
  }
  switch (item.kind) {
    case 'auth-perms':
      return planAuthPermsFix(item, opts);
    case 'hook-crlf':
      return planHookCrlfFix(item, opts);
    case 'path-hygiene':
      return planPathHygieneFix(item, opts);
    case 'stale-lock':
      return planStaleLockFix(item, opts);
    case 'artifact':
      return planArtifactFix(item, opts);
    case 'path':
    case 'not-in-path':
    case 'lsp-off-path':
      return planAddToPathFix(item, opts);
    case 'cache-bloat':
      return planCacheBloatFix(item, opts);
    case 'repair':
      return planRepairFix(item);
    case 'mcp-windows':
      return planMcpWindowsFix(item, opts);
    case 'skill-duplicate':
      return planSkillDuplicateFix(item, opts);
    case 'skill-override':
      return planSkillDriftResolution(item, opts);
    case 'state-bloat':
      return planStateBloatFix(item, opts);
    case 'lsp-broken':
      return planLspBrokenFix(item, opts);
    case 'lsp-unwired':
      return planLspUnwiredFix(item, opts);
    case 'toolchain':
      return planInstallFix(item, opts);
    case 'duplicate':
      return planDuplicateHarnessFix(item);
    case 'hm-shadowed':
      return planHmShadowedFix(item, opts);
    case 'npm-allow-scripts':
      return planNpmAllowScriptsFix(item);
    case 'node-eol':
    case 'node-outdated':
      return planNodeUpgradeFix(item);
    default:
      return {
        ok: true,
        status: 'skipped',
        kind: item.kind,
        key: item.key,
        title: item.title,
        fixTier: getItemFixTier(item),
        reason: 'Manual-guided diagnostic (no automated fixer)',
        remediationSteps: buildTier3RemediationSteps(item, opts),
      };
  }
}

// Fixes that run an installer or edit the user PATH (the registry on Windows).
const HOST_REACHING_FIX_KINDS = new Set([
  'path', 'not-in-path', 'lsp-off-path', 'path-hygiene', 'toolchain', 'lsp-broken', 'repair', 'duplicate',
  'hm-shadowed', 'npm-allow-scripts', 'node-eol', 'node-outdated',
]);

// With confined real probes (#627) these may run: on POSIX a PATH fix only appends to the shell
// profile in HOME, so it stays inside the sandbox when every path it touches does.
const SANDBOX_CONFINED_FIX_KINDS = new Set(['path', 'not-in-path', 'lsp-off-path']);

/**
 * Why a host-reaching fix may not run in this sandbox session, or `null` when it may.
 * @param {any} plan
 * @param {any} opts
 * @returns {Promise<string | null>}
 */
async function sandboxFixRefusal(plan, opts) {
  const disabled = 'Disabled in a sandbox session.';
  const guard = getSandboxProbeGuard();
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  // The write step checks the host, not `opts.platform`, so both must say POSIX.
  if (!guard || !SANDBOX_CONFINED_FIX_KINDS.has(plan.kind) || IS_WIN || platform === 'win32') return disabled;
  const { resolveUserPathProfile } = await loadLazyMod('updater', UPDATER_MOD_URL);
  const { getBackupStoreDir, resolveBackupConfigDir } = await loadLazyMod('backup', BACKUP_MOD_URL);
  const profile = resolveUserPathProfile({ isWin: false });
  // The guarded mutator also writes its snapshot state under the config directory.
  const touched = [plan.addPathDir, os.homedir(), profile?.profilePath, getBackupStoreDir(), resolveBackupConfigDir()];
  if (profile?.legacyFishPath) touched.push(profile.legacyFishPath);
  return touched.every((p) => guard.contains(p)) ? null : `${disabled} A path it touches is outside the sandbox root.`;
}

/**
 * Shared pre-change snapshots for a fix-all run: every repair shares one snapshot, every
 * duplicate removal another, and every PATH edit a third, so a bulk run spends one retention
 * slot per kind.
 * Pass the result as `opts.batches` to each `applyDoctorFix` call.
 * @param {any[]} plans
 */
export function createDoctorFixBatches(plans = []) {
  const ids = (kind) => [...new Set(plans.filter((p) => p?.kind === kind).map((p) => p.item?.harness?.id).filter(Boolean))];
  return {
    repair: { harnessIds: ids('repair'), result: null },
    duplicate: { harnessIds: ids('duplicate'), result: null },
    // PATH fixes all append to one shell profile; the batch snapshots it once.
    path: { result: null },
  };
}

/**
 * Execute a previously planned Doctor fix.
 *
 * @param {any} plan
 * @param {any} [opts]
 * @feature config-writes
 * @boundary Executes planned Doctor remediations (config rewrites, chmod 0600 auth fixes, CRLF stripping, PATH cleanup, and lock removal) with pre-mutation backups.
 */
export async function applyDoctorFix(plan, opts = {}) {
  if (!plan || typeof plan !== 'object') {
    return { ok: false, status: 'failed', error: 'Invalid fix plan' };
  }
  if (plan.status !== 'planned') {
    return {
      ...plan,
      ok: plan.status === 'skipped' || plan.status === 'noop',
      message: plan.reason || plan.error || 'Nothing to apply',
    };
  }
  // A sandbox session (#443) has a temporary home, but these reach the real machine.
  if (process.env.HM_SANDBOX_ROOT && HOST_REACHING_FIX_KINDS.has(plan.kind)) {
    const refusal = await sandboxFixRefusal(plan, opts);
    if (refusal) return { ...plan, ok: false, status: 'failed', error: refusal };
  }
  switch (plan.kind) {
    case 'auth-perms':
      return applyAuthPermsFix(plan, opts);
    case 'hook-crlf':
      return applyHookCrlfFix(plan, opts);
    case 'path-hygiene':
      return applyPathHygieneFix(plan, opts);
    case 'stale-lock':
      return applyStaleLockFix(plan, opts);
    case 'artifact':
      return applyArtifactFix(plan, opts);
    case 'path':
    case 'not-in-path':
    case 'lsp-off-path':
      return applyAddToPathFix(plan, opts);
    case 'cache-bloat':
      return applyCacheBloatFix(plan, opts);
    case 'repair':
      return applyRepairFix(plan, opts);
    case 'mcp-windows':
      return applyMcpWindowsFix(plan, opts);
    case 'instruction-hygiene':
      return applyDuplicateParagraphFix(plan, opts, DUP_PARAGRAPH_IO);
    case 'skill-duplicate':
      return applySkillDuplicateFix(plan, opts);
    case 'skill-override': {
      const res = await applySkillDriftResolutions([plan], { ...opts, action: 'doctor-fix-skill-override' });
      return res.results[0] || { ...plan, ok: false, status: 'failed', error: 'Skill drift fix produced no result' };
    }
    case 'state-bloat':
      return applyStateBloatFix(plan, opts);
    case 'lsp-broken':
      return applyLspBrokenFix(plan, opts);
    case 'lsp-unwired':
      return applyLspUnwiredFix(plan, opts);
    case 'toolchain':
      return applyInstallFix(plan, opts);
    case 'duplicate':
      return applyDuplicateHarnessFix(plan, opts);
    case 'hm-shadowed':
      return executeHmShadowedFix(plan, opts);
    case 'npm-allow-scripts':
      return applyNpmAllowScriptsFix(plan, opts);
    case 'node-eol':
    case 'node-outdated':
      return applyNodeUpgradeDoctorFix(plan, opts);
    default:
      return { ...plan, ok: true, status: 'skipped', message: 'No automated fixer registered' };
  }
}

/**
 * Plan all fixable items from a `runDoctorDiagnostics()` payload.
 * - Consolidates `path-hygiene` (dead + duplicates clean HKCU User PATH once)
 * - Groups `mcp-windows` / Codex TOML backslash items per canonical file into ONE combined diff/backup
 * - Evaluates `artifact` items together with `keepLatestOld: true, includeDirs: false` (preserving rollback copy!)
 *
 * @param {{ items?: any[] } | null} diagnostics
 * @param {any} [opts]
 */
export async function planDoctorFixes(diagnostics, opts = {}) {
  const items = Array.isArray(diagnostics?.items) ? diagnostics.items : [];
  const kindFilter = typeof opts.kindFilter === 'string' && opts.kindFilter.trim() ? opts.kindFilter.trim().toLowerCase() : null;
  const safeOnly = Boolean(opts.safeOnly);

  const tier1 = [];
  const tier2 = [];
  const skipped = [];
  const failed = [];
  let plannedPathHygieneOnce = false;
  const seenHookCrlfPaths = new Set();
  /** @type {Map<string, any>} */
  const plannedInstallByCmdKey = new Map();
  const artifactItems = [];
  /** @type {Map<string, any[]>} */
  const mcpByFile = new Map();
  const dupParagraphItems = [];

  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const isWinToml = isFixableWinTomlBackslashItem(item);
    const effectiveKind = isWinToml ? 'mcp-windows' : item.kind;
    const effectiveTier = getItemFixTier(item);

    if (kindFilter) {
      const matchesKind =
        effectiveKind === kindFilter ||
        item.kind === kindFilter ||
        (kindFilter === 'path' && item.kind === 'not-in-path');
      if (!matchesKind) continue;
    }

    if (effectiveTier === FIX_TIERS.MANUAL_GUIDED) {
      skipped.push({
        ok: true,
        status: 'skipped',
        kind: item.kind,
        key: item.key,
        title: item.title,
        fixTier: effectiveTier,
        reason: item.kind === 'path-pending-restart' ? item.detail : 'Manual-guided diagnostic',
        remediationSteps: buildTier3RemediationSteps(item, opts),
      });
      continue;
    }

    if (safeOnly && effectiveTier !== FIX_TIERS.SAFE_AUTO) {
      skipped.push({
        ok: true,
        status: 'skipped',
        kind: effectiveKind,
        key: item.key,
        title: item.title,
        fixTier: effectiveTier,
        reason: 'Skipped Tier 2 fix because --safe-only is active',
      });
      continue;
    }

    if (item.kind === 'artifact') {
      artifactItems.push(item);
      continue;
    }

    if (isDuplicateParagraphItem(item)) {
      dupParagraphItems.push(item);
      continue;
    }

    if (effectiveKind === 'mcp-windows' && typeof item.path === 'string' && item.path.trim()) {
      const normFile = normalizeFsPath(path.resolve(item.path.trim()));
      const bucket = mcpByFile.get(normFile) || [];
      bucket.push(item);
      mcpByFile.set(normFile, bucket);
      continue;
    }

    if (item.kind === 'hook-crlf' && typeof item.path === 'string' && item.path.trim()) {
      const normHookPath = normalizeFsPath(path.resolve(item.path.trim()));
      if (seenHookCrlfPaths.has(normHookPath)) continue;
      seenHookCrlfPaths.add(normHookPath);
    }

    if (item.kind === 'path-hygiene' && (item.hygieneKind === 'dead' || item.hygieneKind === 'duplicates')) {
      if (plannedPathHygieneOnce) continue;
      plannedPathHygieneOnce = true;
    }

    /** @type {any} */
    const plan = await planDoctorFix(item, opts);
    if (plan.status === 'planned') {
      if (
        (plan.kind === 'toolchain' || plan.kind === 'lsp-broken') &&
        plan.installAction?.cmd
      ) {
        const installCmdKey = JSON.stringify([
          String(plan.installAction.cmd).toLowerCase(),
          ...(Array.isArray(plan.installAction.args) ? plan.installAction.args : []),
        ]);
        const existingInstall = plannedInstallByCmdKey.get(installCmdKey);
        if (existingInstall) {
          const extraTitle = item.title || plan.discoverQuery || '';
          if (extraTitle && !existingInstall.title.includes(extraTitle)) {
            existingInstall.title = `${existingInstall.title}, ${extraTitle}`;
            existingInstall.previewLines = [
              ...(existingInstall.previewLines || []),
              `Also fixes: ${extraTitle}`,
            ];
          }
          continue;
        }
        plannedInstallByCmdKey.set(installCmdKey, plan);
      }
      if (plan.fixTier === FIX_TIERS.SAFE_AUTO) tier1.push(plan);
      else tier2.push(plan);
    } else if (plan.status === 'skipped' || plan.status === 'noop') {
      skipped.push(plan);
    } else {
      failed.push(plan);
    }
  }

  // Batch artifact retention planning together (retains newest .old rollback copy, never purges .broken-* dirs!)
  if (artifactItems.length > 0) {
    const normalizedArts = artifactItems.map(normalizeArtifactRecord).filter(Boolean);
    const { planBackupCleanup } = await loadLazyMod('updater', UPDATER_MOD_URL);
    const batchClean = planBackupCleanup(normalizedArts, { includeDirs: false, keepLatestOld: true });
    if (batchClean.toRemove.length > 0) {
      tier1.push({
        ok: true,
        status: 'planned',
        kind: 'artifact',
        key: `artifact:batch:${batchClean.toRemove.length}`,
        title: `Clean ${batchClean.toRemove.length} older .old artifact(s)`,
        fixTier: FIX_TIERS.SAFE_AUTO,
        targetPath: batchClean.toRemove[0].path,
        artifacts: batchClean.toRemove,
        includeDirs: false,
        estimatedBytes: Number(batchClean.bytesToFree || 0),
        summary: `Delete ${batchClean.toRemove.length} older .old artifact(s) (${formatBytes(batchClean.bytesToFree || 0)}; keeping ${batchClean.kept.length} newest rollback copy(ies))`,
        previewLines: batchClean.toRemove.slice(0, 6).map((a) => `Delete: ${a.path} (${formatBytes(a.sizeBytes || 0)})`),
      });
    }
    for (const k of batchClean.kept) {
      skipped.push({
        ok: true,
        status: 'skipped',
        kind: 'artifact',
        key: `art:${k.path}`,
        title: k.name || path.basename(k.path),
        fixTier: FIX_TIERS.SAFE_AUTO,
        reason: 'Retained newest .old rollback binary (use `hm clean --purge` to remove)',
      });
    }
    for (const d of batchClean.skippedDirs) {
      skipped.push({
        ok: true,
        status: 'skipped',
        kind: 'artifact',
        key: `art:${d.path}`,
        title: d.name || path.basename(d.path),
        fixTier: FIX_TIERS.SAFE_AUTO,
        reason: 'Broken directory artifact skipped under safe-auto (use `hm clean --all`)',
      });
    }
  }

  // One combined plan: several duplicate paragraphs usually edit the same instruction file
  if (dupParagraphItems.length > 0) {
    const plan = planDuplicateParagraphFix(dupParagraphItems, opts, DUP_PARAGRAPH_IO);
    if (plan.status === 'planned') tier2.push(plan);
    else skipped.push(plan);
  }

  // Combined MCP/TOML plans per canonical config file
  for (const groupedItems of mcpByFile.values()) {
    const plan = await planMcpWindowsFix(groupedItems, opts);
    if (plan.status === 'planned') tier2.push(plan);
    else if (plan.status === 'skipped' || plan.status === 'noop') skipped.push(plan);
    else failed.push(plan);
  }

  return {
    tier1,
    tier2,
    planned: [...tier1, ...tier2],
    skipped,
    failed,
  };
}
