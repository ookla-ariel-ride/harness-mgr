// Worker-thread runner + pure in-memory inventory diagnostics for Doctor (Issue #267).
// Zero runtime dependencies; uses Node stdlib only (node:worker_threads, node:path).

import path from 'node:path';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { IS_WIN, normalizeFsPath } from './platform.js';
import { getItemFixTier, summarizeFixTiers } from './doctor-fixers.js';
import { getDoctorKindRank } from './doctor-kinds.js';
import { applySkillOverridePins, loadSkillOverridePins } from './skill-drift.js';
import { isShellSafeSkillName, recordDoctorScanPath } from './doctor-tier3.js';
import { collectHookHealthItems } from './doctor/hook-health.js';

const DOCTOR_WORKER_URL = new URL('./doctor-worker.js', import.meta.url);
const DOCTOR_ENGINE_URL = new URL('./doctor.js', import.meta.url);
// Marks `workerData` of a worker that `runDoctorDiagnosticsAsync` spawned. Without it, this module
// was imported inside another application's worker and must not scan or post to its `parentPort`.
const DOCTOR_WORKER_SENTINEL = '__hmDoctorWorker';

let cachedRunDoctorDiagnostics = null;

async function loadRunDoctorDiagnostics() {
  if (typeof cachedRunDoctorDiagnostics === 'function') {
    return cachedRunDoctorDiagnostics;
  }
  const mod = await import(DOCTOR_ENGINE_URL.href);
  cachedRunDoctorDiagnostics = mod.runDoctorDiagnostics;
  return cachedRunDoctorDiagnostics;
}

function formatBytes(bytes) {
  const n = Number(bytes || 0);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

function getBatchNativeDoctorTargets(harnesses = []) {
  const targets = [];
  for (const h of harnesses || []) {
    if (!h || !h.installed || !h.doctorAction?.cmd) continue;
    const args = Array.isArray(h.doctorAction.args) ? h.doctorAction.args : [];
    const doctorAction = {
      label: h.doctorAction.label || [h.doctorAction.cmd, ...args].join(' '),
      cmd: h.doctorAction.cmd,
      args,
    };
    targets.push({
      id: h.id,
      name: h.name || h.id,
      doctorAction,
      harness: h,
    });
  }
  return targets;
}

const DOCTOR_ASYNC_CONTROL_KEYS = new Set([
  'signal',
  'timeoutMs',
  'workerFactory',
  'fallbackFn',
]);

const SEVERITY_RANK = Object.freeze({ error: 0, warn: 1, info: 2 });

/**
 * Diagnostic item kinds that are purely derived from in-memory harness, artifact, desktop,
 * and ecosystem inventory without walking the filesystem.
 */
export const IN_MEMORY_DOCTOR_KINDS = Object.freeze(
  new Set([
    'repair',
    'path',
    'duplicate',
    'arch',
    'shim',
    'artifact',
    'mcp-broken',
    'lsp-broken',
    'lsp-off-path',
    'hook-broken',
    'hook-duplicate',
    'skill-duplicate',
    'skill-override',
  ])
);

function createEmptyPathHygiene() {
  return {
    totalEntries: 0,
    validDirs: [],
    deadDirs: [],
    duplicates: [],
    unprobedDirs: [],
  };
}

function createEmptyAuthPresence() {
  return {
    harnesses: [],
    envVars: [],
    overrides: [],
    items: [],
  };
}

function createEmptyHmInstall() {
  return {
    active: null,
    shadowed: [],
    installs: [],
    isShadowed: false,
    cleanupCommands: [],
    cloudSync: null,
  };
}

function createEmptyDoctorResult() {
  return {
    items: [],
    summary: {
      total: 0,
      errors: 0,
      warnings: 0,
      info: 0,
      configsChecked: 0,
      configsInvalid: 0,
      configsSkipped: 0,
      toolchainsReady: 0,
      toolchainsTotal: 0,
      deadPathDirs: 0,
      duplicatePathDirs: 0,
      unprobedPathDirs: 0,
      shadowedHmInstalls: 0,
      cloudSyncedHmGit: false,
      nativeDoctorTargets: 0,
      byKind: {},
      byTier: { 'safe-auto': 0, 'confirm-with-diff': 0, 'manual-guided': 0 },
    },
    configSyntax: [],
    pathHygiene: createEmptyPathHygiene(),
    hmInstall: createEmptyHmInstall(),
    toolchains: [],
    authPresence: createEmptyAuthPresence(),
    nativeDoctorTargets: [],
  };
}

function sortDoctorItems(items) {
  items.sort((a, b) => {
    const sDiff = (SEVERITY_RANK[a?.severity] ?? 9) - (SEVERITY_RANK[b?.severity] ?? 9);
    if (sDiff !== 0) return sDiff;
    const kDiff = getDoctorKindRank(a?.kind) - getDoctorKindRank(b?.kind);
    if (kDiff !== 0) return kDiff;
    return String(a?.title || '').localeCompare(String(b?.title || ''));
  });
  return items;
}

function summarizeDoctorItems(items, nativeDoctorTargets, baseSummary = null) {
  /** @type {Record<string, number>} */
  const byKind = {};
  let errors = 0;
  let warnings = 0;
  let info = 0;
  for (const it of items) {
    if (!it || typeof it !== 'object') continue;
    if (!it.fixTier) {
      it.fixTier = getItemFixTier(it);
    }
    recordDoctorScanPath(it);
    if (it.severity === 'error') errors++;
    else if (it.severity === 'warn') warnings++;
    else info++;
    if (typeof it.kind === 'string' && it.kind) {
      byKind[it.kind] = (byKind[it.kind] || 0) + 1;
    }
  }
  const byTier = summarizeFixTiers(items);
  const preserved = baseSummary && typeof baseSummary === 'object' ? baseSummary : {};

  return {
    ...preserved,
    total: items.length,
    errors,
    warnings,
    info,
    configsChecked: Number(baseSummary?.configsChecked || 0),
    configsInvalid: Number(baseSummary?.configsInvalid || 0),
    configsSkipped: Number(baseSummary?.configsSkipped || 0),
    toolchainsReady: Number(baseSummary?.toolchainsReady || 0),
    toolchainsTotal: Number(baseSummary?.toolchainsTotal || 0),
    deadPathDirs: Number(baseSummary?.deadPathDirs || 0),
    duplicatePathDirs: Number(baseSummary?.duplicatePathDirs || 0),
    unprobedPathDirs: Number(baseSummary?.unprobedPathDirs || 0),
    shadowedHmInstalls: Number(baseSummary?.shadowedHmInstalls || 0),
    cloudSyncedHmGit: Boolean(baseSummary?.cloudSyncedHmGit),
    nativeDoctorTargets: Array.isArray(nativeDoctorTargets) ? nativeDoctorTargets.length : 0,
    byKind,
    byTier,
  };
}

/**
 * Pure in-memory inventory diagnostics (zero filesystem I/O).
 * Recomputes harness health, desktop app arch mismatch, leftover artifacts, and in-memory
 * ecosystem findings instantaneously whenever TUI state updates.
 *
 * @param {{
 *   harnesses?: any[],
 *   artifacts?: any[],
 *   ecosystem?: any,
 *   desktopInfo?: any,
 *   detectDesktopApps?: boolean,
 *   pinnedSkillOverrides?: Record<string, any>,
 * }} [opts]
 */
export function computeInMemoryDoctorDiagnostics({
  harnesses = [],
  artifacts = [],
  ecosystem = null,
  desktopInfo = null,
  detectDesktopApps = false,
  pinnedSkillOverrides,
} = {}) {
  let items = [];

  for (const h of harnesses || []) {
    if (!h || typeof h !== 'object') continue;
    if (h.health === 'needs-repair') {
      items.push({
        key: `repair:${h.id}`,
        kind: 'repair',
        severity: 'error',
        title: `${h.name || h.id} needs repair`,
        subtitle: h.repairAction?.label || 'manual',
        detail: h.healthNote || 'Run repair command',
        harness: h,
        path: h.activePath || null,
        sizeBytes: 0,
        actions: ['repair', ...(h.doctorAction ? ['native-doctor'] : [])],
      });
    }
    if (h.installed && !h.inPath && h.addToPathAction) {
      const addPathDir = h.activeDir || h.addToPathAction.dir || (h.activePath ? path.dirname(h.activePath) : null);
      items.push({
        key: `path:${h.id}`,
        kind: 'path',
        severity: 'warn',
        title: `${h.name || h.id} missing from PATH`,
        subtitle: 'off PATH',
        detail: addPathDir || h.activePath || 'Binary directory is missing from PATH',
        harness: h,
        path: h.activePath || addPathDir || null,
        addPathDir,
        sizeBytes: 0,
        actions: ['add-path'],
      });
    }
    if (h.installed && Array.isArray(h.duplicates) && h.duplicates.length > 0) {
      for (const d of h.duplicates) {
        items.push({
          key: `dup:${h.id}:${d.path}`,
          kind: 'duplicate',
          severity: 'warn',
          title: `${h.name || h.id} · ${d.source}`,
          subtitle: d.sizeBytes ? formatBytes(d.sizeBytes) : d.reason || 'duplicate',
          detail: `${d.reason || 'duplicate install'} — ${d.path}${d.version ? ` (v${d.version})` : ''}`,
          harness: h,
          duplicate: d,
          path: d.path || null,
          sizeBytes: Number(d.sizeBytes || 0),
          actions: ['dedupe', 'remove-dup'],
        });
      }
    }
    if (h.installed && h.archMismatch) {
      const isIncompatible = h.archStatus === 'incompatible';
      items.push({
        key: `arch:${h.id}`,
        kind: 'arch',
        severity: isIncompatible ? 'error' : 'warn',
        title: `${h.name || h.id} · ${h.arch} on ${h.hostArch}`,
        subtitle: isIncompatible
          ? 'incompatible'
          : h.fixArchAction?.available
            ? 'fixable'
            : 'emulated',
        detail:
          h.archNote ||
          (isIncompatible
            ? `Incompatible ${h.arch} binary cannot run on ${h.hostArch} host`
            : `Running ${h.arch} binary on ${h.hostArch} host`),
        harness: h,
        path: h.activePath || null,
        sizeBytes: 0,
        actions: h.fixArchAction?.cmd ? ['fix-arch'] : [],
      });
    }
    if (h.shimOnly) {
      items.push({
        key: `shim:${h.id}`,
        kind: 'shim',
        severity: 'info',
        title: `${h.name || h.id} (VS Code shim)`,
        subtitle: 'not installed',
        detail: h.activePath || 'Shim only',
        harness: h,
        path: h.activePath || null,
        sizeBytes: 0,
        actions: [],
      });
    }
  }

  if (detectDesktopApps) {
    for (const app of desktopInfo?.installed || []) {
      if (app?.archMismatch) {
        const isIncompatible = app.archStatus === 'incompatible';
        items.push({
          key: `arch-app:${app.id}`,
          kind: 'arch',
          severity: isIncompatible ? 'error' : 'warn',
          title: `${app.name} · ${app.arch} on ${app.hostArch}`,
          subtitle: isIncompatible ? 'incompatible' : 'emulated',
          detail: isIncompatible
            ? `Desktop app binary (${app.arch}) is incompatible with ${app.hostArch} host`
            : app.arm64Note || `Desktop app is ${app.arch} on ${app.hostArch} host`,
          harness: null,
          desktopApp: app,
          path: app.installPath || null,
          sizeBytes: 0,
          actions: [],
        });
      }
    }
  }

  for (const a of artifacts || []) {
    if (!a || typeof a !== 'object') continue;
    items.push({
      key: `art:${a.path}`,
      kind: 'artifact',
      severity: a.type === 'broken-dir' ? 'warn' : 'info',
      title: a.name || path.basename(a.path || 'artifact'),
      subtitle: formatBytes(a.sizeBytes || 0),
      detail: a.path || '',
      harness: null,
      artifact: a,
      path: a.path || null,
      sizeBytes: Number(a.sizeBytes || 0),
      actions: ['clean-artifact'],
    });
  }

  if (ecosystem && typeof ecosystem === 'object') {
    for (const s of ecosystem.mcpServers || []) {
      if (!s || typeof s !== 'object') continue;
      if (s.enabled === false || s.disabled === true || s.status === 'disabled') continue;
      const isBroken = Boolean(s.broken || s.commandMissing || s.urlMissing || s.status === 'broken');
      if (!isBroken) continue;

      const sourceLabel = s.source || s.harnessId || 'unknown';
      const reason = s.urlMissing
        ? `MCP server "${s.name}" is configured with a remote transport (${s.transport || 'http'}) but has no endpoint URL.`
        : s.malformedCommand
          ? `MCP server "${s.name}" has a malformed command entry in ${sourceLabel} config.`
          : `MCP server "${s.name}" command (${s.command || 'missing'}) was not found on PATH.`;

      items.push({
        key: `mcp-broken:${s.harnessId || sourceLabel}:${s.projectPath ? `${s.projectPath}:` : ''}${s.name}`,
        kind: 'mcp-broken',
        severity: 'error',
        title: `MCP ${s.name} (${sourceLabel})`,
        subtitle: s.urlMissing ? 'missing URL' : 'missing bin',
        detail: reason,
        harness: s.harnessId || sourceLabel,
        path: s.configPath || null,
        sizeBytes: 0,
        mcp: s,
        discoverQuery: s.name,
        actions: ['open-config', 'preview', 'discover'],
      });
    }

    for (const l of ecosystem.lsps || []) {
      if (!l || typeof l !== 'object') continue;
      const isBroken = Boolean(l.broken || l.status === 'broken');
      if (isBroken) {
        const discoverQuery = l.command && l.command !== '(unparsed command)' ? l.command : l.name;
        items.push({
          key: `lsp-broken:${l.id || l.name}`,
          kind: 'lsp-broken',
          severity: 'error',
          title: `LSP ${l.name}`,
          subtitle: l.healthError ? 'failed health check' : 'missing bin',
          detail: l.healthError
            ? `${l.command || l.name} is installed but its version check failed (${l.healthError}).`
            : `Configured LSP binary (${l.command || l.name}) is missing or not executable (${l.source || 'config'}).`,
          harness: Array.isArray(l.configuredIn) && l.configuredIn[0] ? l.configuredIn[0] : null,
          path: l.configPath || l.path || null,
          sizeBytes: 0,
          lsp: l,
          discoverQuery,
          actions: ['install-lsp', 'discover', 'open-config', 'preview'],
        });
      } else if (!l.inPath && !l.workspaceRelative && l.path) {
        const addPathDir = path.dirname(l.path);
        const discoverQuery = l.command || l.name;
        items.push({
          key: `lsp-off-path:${l.id || l.name}`,
          kind: 'lsp-off-path',
          severity: 'warn',
          title: `LSP ${l.name} off PATH`,
          subtitle: 'off PATH',
          detail: `Installed at ${l.path}, but ${addPathDir} is not in PATH.`,
          harness: Array.isArray(l.configuredIn) && l.configuredIn[0] ? l.configuredIn[0] : null,
          path: l.path,
          sizeBytes: 0,
          lsp: l,
          addPathDir,
          discoverQuery,
          actions: ['add-path', 'discover'],
        });
      }
    }

    items.push(...collectHookHealthItems(ecosystem.hooks).items);

    for (const sk of ecosystem.skills || []) {
      if (!sk || typeof sk !== 'object') continue;
      const paths = Array.isArray(sk.paths) ? sk.paths : [];
      const scopes = Array.isArray(sk.scopes) ? sk.scopes : [];
      if (paths.length < 2 && scopes.length < 2) continue;

      const distinctPhysical = new Set();
      if (Array.isArray(sk.copyHashes) && sk.copyHashes.length > 0) {
        for (const rec of sk.copyHashes) {
          const candidate = rec?.realPath || rec?.path || null;
          if (candidate) distinctPhysical.add(normalizeFsPath(candidate));
        }
      } else {
        for (const p of paths) {
          if (p) distinctPhysical.add(normalizeFsPath(p));
        }
      }
      const physicalCount =
        typeof sk.physicalCopyCount === 'number'
          ? sk.physicalCopyCount
          : distinctPhysical.size > 0
            ? distinctPhysical.size
            : Math.max(paths.length, scopes.length);
      if (physicalCount < 2) continue;

      const status = sk.duplicateStatus || (sk.isDuplicate ? 'identical' : null);
      if (status === 'identical') {
        items.push({
          key: `skill-dup:${sk.name}`,
          kind: 'skill-duplicate',
          severity: 'warn',
          title: `Skill ${sk.name} (identical duplicate)`,
          subtitle: 'identical',
          detail: `Matching SKILL.md across ${physicalCount} physical copies (${scopes.join(', ')}) — check companion files before deduplicating.`,
          harness: null,
          path: paths[0] || null,
          sizeBytes: 0,
          skill: sk,
          actions: paths[0] ? ['symlink-skill-dup', 'remove-skill-dup', 'preview'] : [],
        });
      } else if (status === 'override') {
        items.push({
          key: `skill-override:${sk.name}`,
          kind: 'skill-override',
          severity: 'info',
          title: `Skill ${sk.name} (customized override)`,
          subtitle: 'override (modified)',
          // Skill names are untrusted frontmatter: only a shell-safe name goes into a suggested command
          detail: isShellSafeSkillName(sk.name)
            ? `Customized local override across ${Math.max(paths.length, scopes.length)} scopes (${scopes.join(', ')}) — press [f] in Doctor or run \`hm skills sync ${sk.name}\` to resolve (\`hm skills --diff ${sk.name}\` compares the copies).`
            : `Customized local override across ${Math.max(paths.length, scopes.length)} scopes (${scopes.join(', ')}) — press [f] in Doctor to resolve, or [v] in Ecosystem to compare the copies.`,
          harness: null,
          path: paths[0] || null,
          sizeBytes: 0,
          skill: sk,
          actions: paths[0] ? ['preview', 'open-config'] : [],
        });
      }
    }
  }

  // Intentional skill overrides the user pinned (#583) stay quiet until the canonical major bumps.
  items = applySkillOverridePins(items, pinnedSkillOverrides ?? loadSkillOverridePins());
  sortDoctorItems(items);
  const nativeDoctorTargets = getBatchNativeDoctorTargets(harnesses);
  const summary = summarizeDoctorItems(items, nativeDoctorTargets);

  return {
    items,
    summary,
    configSyntax: [],
    pathHygiene: createEmptyPathHygiene(),
    hmInstall: createEmptyHmInstall(),
    toolchains: [],
    authPresence: createEmptyAuthPresence(),
    nativeDoctorTargets,
  };
}

function isReplacedByInMemoryPass(item) {
  if (!item || typeof item !== 'object') return false;
  if (!IN_MEMORY_DOCTOR_KINDS.has(item.kind)) return false;
  // `collectWindowsMcpIssues` emits filesystem/arg-derived `mcp-broken` items under `mcp-win-mangled:*`.
  // Only replace pure in-memory `mcp-broken:*` items so Windows MCP findings survive TUI merges.
  if (item.kind === 'mcp-broken') {
    return typeof item.key === 'string' && item.key.startsWith('mcp-broken:');
  }
  return true;
}

/**
 * Merge fresh pure in-memory inventory diagnostics with cached FS-bound Doctor results.
 * Preserves FS-bound findings (`config-syntax`, `config-secret`, `cache-bloat`, `state-bloat`,
 * `stale-lock`, `path-hygiene`, `toolchain`, `auth`, `instruction-*`, `mcp-windows`, `mcp-win-mangled:*`,
 * `hook-hygiene`, etc.) while replacing pure in-memory inventory items with live state.
 *
 * @param {any} inMemoryDiag
 * @param {any} [fsDiag]
 */
export function mergeDoctorDiagnostics(inMemoryDiag, fsDiag = null) {
  const mem = inMemoryDiag && typeof inMemoryDiag === 'object' ? inMemoryDiag : createEmptyDoctorResult();
  const fsRes = fsDiag && typeof fsDiag === 'object' ? fsDiag : null;

  const mergedItems = [];
  const seenKeys = new Set();

  // Keep the filesystem verdict only while the same binary directory is still off PATH.
  const pending = new Map();
  for (const item of Array.isArray(fsRes?.items) ? fsRes.items : []) {
    if (item?.kind === 'path-pending-restart' && item.addPathDir) pending.set(item.key, item);
  }
  for (const it of mem.items || []) {
    if (!it || typeof it !== 'object') continue;
    if (it.key) {
      if (seenKeys.has(it.key)) continue;
      seenKeys.add(it.key);
    }
    const saved = pending.get(it.key);
    mergedItems.push(saved && saved.addPathDir === it.addPathDir ? saved : it);
  }

  if (fsRes && Array.isArray(fsRes.items)) {
    for (const it of fsRes.items) {
      if (!it || typeof it !== 'object') continue;
      if (pending.has(it.key) || isReplacedByInMemoryPass(it)) continue;
      if (it.key && seenKeys.has(it.key)) continue;
      if (it.key) seenKeys.add(it.key);
      mergedItems.push(it);
    }
  }

  sortDoctorItems(mergedItems);
  const nativeDoctorTargets = Array.isArray(mem.nativeDoctorTargets)
    ? mem.nativeDoctorTargets
    : Array.isArray(fsRes?.nativeDoctorTargets)
      ? fsRes.nativeDoctorTargets
      : [];

  const hmInstall = fsRes?.hmInstall || mem.hmInstall || createEmptyHmInstall();
  const liveProbes = fsRes?.liveProbes ?? mem.liveProbes;
  const baseSummary = fsRes?.summary || mem.summary || null;
  const summary = summarizeDoctorItems(mergedItems, nativeDoctorTargets, {
    ...(baseSummary && typeof baseSummary === 'object' ? baseSummary : {}),
    shadowedHmInstalls:
      baseSummary && baseSummary.shadowedHmInstalls !== undefined
        ? Number(baseSummary.shadowedHmInstalls || 0)
        : Array.isArray(hmInstall?.shadowed)
          ? hmInstall.shadowed.length
          : 0,
    cloudSyncedHmGit:
      baseSummary && baseSummary.cloudSyncedHmGit !== undefined
        ? Boolean(baseSummary.cloudSyncedHmGit)
        : Boolean(hmInstall?.cloudSync),
  });

  return {
    items: mergedItems,
    summary,
    configSyntax: Array.isArray(fsRes?.configSyntax) ? fsRes.configSyntax : [],
    pathHygiene: fsRes?.pathHygiene || createEmptyPathHygiene(),
    hmInstall,
    ...(liveProbes !== undefined ? { liveProbes } : {}),
    toolchains: Array.isArray(fsRes?.toolchains) ? fsRes.toolchains : [],
    authPresence: fsRes?.authPresence || createEmptyAuthPresence(),
    nativeDoctorTargets,
    ...((fsRes?.nodeRuntime ?? mem.nodeRuntime) ? { nodeRuntime: fsRes?.nodeRuntime ?? mem.nodeRuntime } : {}),
  };
}

function isCloneableWorkerValue(val, seen) {
  if (val === null || val === undefined) return true;
  const t = typeof val;
  if (t === 'string' || t === 'number' || t === 'boolean' || t === 'bigint') return true;
  if (t === 'function' || t === 'symbol') return false;
  if (val instanceof Date || val instanceof RegExp || Buffer.isBuffer(val) || ArrayBuffer.isView(val)) {
    return true;
  }
  if (seen.has(val)) return true;
  seen.add(val);
  if (Array.isArray(val)) {
    for (let i = 0; i < val.length; i++) {
      if (!isCloneableWorkerValue(val[i], seen)) return false;
    }
    return true;
  }
  if (val instanceof Map) {
    for (const [k, v] of val.entries()) {
      if (!isCloneableWorkerValue(k, seen) || !isCloneableWorkerValue(v, seen)) return false;
    }
    return true;
  }
  if (val instanceof Set) {
    for (const v of val.values()) {
      if (!isCloneableWorkerValue(v, seen)) return false;
    }
    return true;
  }
  const proto = Object.getPrototypeOf(val);
  if (proto !== Object.prototype && proto !== null) return false;
  if (Object.getOwnPropertySymbols(val).length > 0) return false;
  for (const key of Object.getOwnPropertyNames(val)) {
    const desc = Object.getOwnPropertyDescriptor(val, key);
    if (!desc || !desc.enumerable || typeof desc.get === 'function' || typeof desc.set === 'function') {
      return false;
    }
    if (!isCloneableWorkerValue(desc.value, seen)) return false;
  }
  return true;
}

/**
 * Extract structured-cloneable options for the Doctor worker thread.
 * Returns `{ cloneable: false }` when non-cloneable hooks (e.g. `lstatSync`) are passed
 * so callers fall back cleanly to main-thread `setImmediate`.
 *
 * @param {any} rawOpts
 */
function extractCloneableDoctorWorkerOpts(rawOpts) {
  if (!rawOpts || typeof rawOpts !== 'object') {
    return { cloneable: true, workerOpts: {} };
  }
  const proto = Object.getPrototypeOf(rawOpts);
  if (proto !== Object.prototype && proto !== null) {
    return { cloneable: false, workerOpts: null };
  }
  if (Object.getOwnPropertySymbols(rawOpts).length > 0) {
    return { cloneable: false, workerOpts: null };
  }
  /** @type {Record<string, any>} */
  const workerOpts = {};
  const seen = new WeakSet();
  for (const key of Object.getOwnPropertyNames(rawOpts)) {
    if (DOCTOR_ASYNC_CONTROL_KEYS.has(key)) continue;
    const desc = Object.getOwnPropertyDescriptor(rawOpts, key);
    if (!desc || !desc.enumerable || typeof desc.get === 'function' || typeof desc.set === 'function') {
      return { cloneable: false, workerOpts: null };
    }
    if (!isCloneableWorkerValue(desc.value, seen)) {
      return { cloneable: false, workerOpts: null };
    }
    workerOpts[key] = desc.value;
  }
  return { cloneable: true, workerOpts };
}

function buildDoctorWorkerEnv() {
  /** @type {Record<string, string | undefined>} */
  const env = { ...process.env };
  if (IS_WIN) {
    // Worker process.env on Windows is case-sensitive; populate canonical uppercase aliases
    // for all inherited keys so lookups like PATH, PATHEXT, CODEX_HOME, APPDATA, and auth vars
    // match main-thread case-insensitive semantics.
    for (const [k, v] of Object.entries(process.env)) {
      if (v === undefined) continue;
      const upper = k.toUpperCase();
      if (env[upper] === undefined) {
        env[upper] = v;
      }
    }
  }
  return env;
}

function reconstructDoctorWorkerError(errData) {
  const message =
    errData && typeof errData.message === 'string' && errData.message
      ? errData.message
      : 'Doctor worker diagnostics failed';
  const err = new Error(message);
  if (errData && typeof errData.name === 'string' && errData.name) {
    err.name = errData.name;
  }
  if (errData && typeof errData.code === 'string' && errData.code) {
    err.code = errData.code;
  }
  return err;
}

function runDoctorFallback(rawOpts, signal, deadlineMs = 0, fallbackFn = null) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted || (deadlineMs > 0 && Date.now() >= deadlineMs)) {
      resolve(null);
      return;
    }

    let settled = false;
    let immediateHandle = null;
    let timeoutHandle = null;

    const cleanup = () => {
      if (immediateHandle !== null) {
        clearImmediate(immediateHandle);
        immediateHandle = null;
      }
      if (timeoutHandle !== null) {
        clearTimeout(timeoutHandle);
        timeoutHandle = null;
      }
      if (signal) {
        try {
          signal.removeEventListener?.('abort', onAbort);
        } catch {}
      }
    };

    const finishResolve = (value) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };

    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onAbort = () => {
      finishResolve(null);
    };

    if (signal) {
      signal.addEventListener?.('abort', onAbort, { once: true });
      if (signal.aborted) {
        onAbort();
        return;
      }
    }

    if (deadlineMs > 0) {
      const remainingMs = deadlineMs - Date.now();
      if (remainingMs <= 0) {
        onAbort();
        return;
      }
      timeoutHandle = setTimeout(() => {
        onAbort();
      }, remainingMs);
      timeoutHandle.unref?.();
    }

    immediateHandle = setImmediate(async () => {
      immediateHandle = null;
      if (settled || signal?.aborted || (deadlineMs > 0 && Date.now() >= deadlineMs)) {
        finishResolve(null);
        return;
      }
      try {
        const fn = typeof fallbackFn === 'function' ? fallbackFn : await loadRunDoctorDiagnostics();
        if (settled || signal?.aborted || (deadlineMs > 0 && Date.now() >= deadlineMs)) {
          finishResolve(null);
          return;
        }
        /** @type {Record<string, any>} */
        const callOpts = {};
        if (rawOpts && typeof rawOpts === 'object') {
          for (const key of Object.keys(rawOpts)) {
            if (DOCTOR_ASYNC_CONTROL_KEYS.has(key)) continue;
            callOpts[key] = rawOpts[key];
          }
        }
        const res = await Promise.resolve(fn(callOpts));
        if (settled || signal?.aborted || (deadlineMs > 0 && Date.now() >= deadlineMs)) {
          finishResolve(null);
          return;
        }
        finishResolve(res);
      } catch (err) {
        finishReject(err);
      }
    });
  });
}

/**
 * Run `runDoctorDiagnostics()` off the main thread in a short-lived Node Worker thread.
 * Supports `AbortSignal` cancellation, optional `timeoutMs`, and clean `setImmediate` fallback
 * when worker threads are unavailable or non-cloneable options are passed.
 * Returns `null` when aborted or timed out.
 *
 * @param {Record<string, any>} [opts]
 * @returns {Promise<any | null>}
 */
export async function runDoctorDiagnosticsAsync(opts = {}) {
  const rawOpts = opts && typeof opts === 'object' ? opts : {};
  const signal = rawOpts.signal || null;
  if (signal?.aborted) {
    return null;
  }

  const timeoutMs =
    Number.isFinite(rawOpts.timeoutMs) && rawOpts.timeoutMs > 0
      ? Math.trunc(rawOpts.timeoutMs)
      : 0;
  const deadlineMs = timeoutMs > 0 ? Date.now() + timeoutMs : 0;
  const workerFactory = typeof rawOpts.workerFactory === 'function' ? rawOpts.workerFactory : null;
  const fallbackFn = typeof rawOpts.fallbackFn === 'function' ? rawOpts.fallbackFn : null;

  const { cloneable, workerOpts } = extractCloneableDoctorWorkerOpts(rawOpts);
  if (!cloneable) {
    return runDoctorFallback(rawOpts, signal, deadlineMs, fallbackFn);
  }

  let worker = null;
  let timer = null;
  let onAbort = null;
  let onWorkerError = null;
  let onWorkerExitOnce = null;
  let workerExited = false;
  let shouldFallback = false;

  const detachWorkerLifecycleListeners = (target) => {
    if (!target) return;
    if (onWorkerError) {
      target.off?.('error', onWorkerError);
      onWorkerError = null;
    }
    if (onWorkerExitOnce) {
      target.off?.('exit', onWorkerExitOnce);
      onWorkerExitOnce = null;
    }
  };

  const terminateWorkerSafely = async () => {
    if (!worker) return;
    const target = worker;
    worker = null;
    try {
      if (!workerExited) {
        await target.terminate?.();
      }
    } catch {
      // Ignore termination errors
    } finally {
      detachWorkerLifecycleListeners(target);
    }
  };

  try {
    try {
      const workerLaunchOpts = {
      workerData: { ...workerOpts, [DOCTOR_WORKER_SENTINEL]: true },
      env: buildDoctorWorkerEnv(),
    };
      worker = workerFactory
        ? workerFactory(DOCTOR_WORKER_URL, workerLaunchOpts)
        : new Worker(DOCTOR_WORKER_URL, workerLaunchOpts);
    } catch {
      shouldFallback = true;
    }

    if (shouldFallback || !worker || typeof worker.on !== 'function') {
      await terminateWorkerSafely();
      return await runDoctorFallback(rawOpts, signal, deadlineMs, fallbackFn);
    }

    const outcome = await new Promise((resolve) => {
      let settled = false;

      const finish = (status, payload) => {
        if (settled) return;
        settled = true;
        worker?.off?.('message', onMessage);
        worker?.off?.('messageerror', onMessageError);
        worker?.off?.('exit', onExit);
        resolve({ status, payload });
      };

      const onMessage = (msg) => {
        if (signal?.aborted) {
          finish('aborted', null);
          return;
        }
        if (msg && typeof msg === 'object' && msg.ok === true) {
          finish('ok', msg.result);
        } else if (msg && typeof msg === 'object' && msg.ok === false) {
          finish('doctor-error', reconstructDoctorWorkerError(msg.error));
        } else {
          finish('worker-error', new Error('Unexpected message from doctor worker'));
        }
      };

      const onMessageError = (err) => {
        finish('worker-error', err);
      };

      onWorkerError = (err) => {
        finish('worker-error', err);
      };

      const onExit = (code) => {
        workerExited = true;
        if (signal?.aborted) {
          finish('aborted', null);
          return;
        }
        if (code !== 0) {
          finish('worker-error', new Error(`Doctor worker exited with code ${code}`));
        } else {
          finish('worker-error', new Error('Doctor worker exited without sending a result'));
        }
      };

      onAbort = () => {
        finish('aborted', null);
      };

      onWorkerExitOnce = () => {
        workerExited = true;
      };

      worker.once?.('exit', onWorkerExitOnce);
      worker.on('message', onMessage);
      worker.on('messageerror', onMessageError);
      worker.on('error', onWorkerError);
      worker.on('exit', onExit);

      if (signal) {
        signal.addEventListener?.('abort', onAbort, { once: true });
        if (signal.aborted) {
          finish('aborted', null);
          return;
        }
      }

      if (deadlineMs > 0) {
        const remainingMs = deadlineMs - Date.now();
        if (remainingMs <= 0) {
          finish('timeout', null);
          return;
        }
        timer = setTimeout(() => {
          finish('timeout', null);
        }, remainingMs);
        timer.unref?.();
      }
    });

    if (outcome.status === 'aborted' || outcome.status === 'timeout') {
      await terminateWorkerSafely();
      return null;
    }

    if (outcome.status === 'ok') {
      await terminateWorkerSafely();
      return outcome.payload;
    }

    if (outcome.status === 'doctor-error') {
      await terminateWorkerSafely();
      throw outcome.payload;
    }

    await terminateWorkerSafely();
    if (signal?.aborted || (deadlineMs > 0 && Date.now() >= deadlineMs)) {
      return null;
    }
    return await runDoctorFallback(rawOpts, signal, deadlineMs, fallbackFn);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (signal && onAbort) {
      try {
        signal.removeEventListener?.('abort', onAbort);
      } catch {}
      onAbort = null;
    }
    await terminateWorkerSafely();
  }
}

/**
 * Generation-cancelling Doctor worker coordinator for interactive TUI sessions.
 * Starting a newer generation aborts and terminates any stale in-flight worker;
 * `dispose()` cleans up all active workers on TUI teardown.
 *
 * @param {{
 *   runDoctorDiagnosticsFn?: ((opts: any) => any) | null,
 *   workerFactory?: ((url: URL, opts: any) => any) | null,
 *   timeoutMs?: number,
 * }} [config]
 */
export function createDoctorWorkerRunner({
  runDoctorDiagnosticsFn = null,
  workerFactory = null,
  timeoutMs = 0,
} = {}) {
  let generation = 0;
  let disposed = false;
  let activeController = null;
  let activePromise = null;

  const cancel = () => {
    generation += 1;
    if (activeController) {
      const ctrl = activeController;
      activeController = null;
      try {
        ctrl.abort();
      } catch {}
    }
  };

  const dispose = async () => {
    disposed = true;
    cancel();
    const pending = activePromise;
    if (pending) {
      try {
        await pending;
      } catch {
        // Swallow cancellation errors during teardown
      }
    }
  };

  /**
   * @param {Record<string, any>} [opts]
   * @returns {Promise<{ stale: boolean, generation: number, diagnostics: any | null }>}
   */
  const run = async (opts = {}) => {
    if (disposed) {
      return { stale: true, generation, diagnostics: null };
    }
    cancel();
    const myGen = generation;
    const ctrl = new AbortController();
    activeController = ctrl;

    const callerSignal = opts?.signal || null;
    const forwardAbort = () => {
      try {
        ctrl.abort();
      } catch {}
    };
    if (callerSignal) {
      if (callerSignal.aborted) {
        forwardAbort();
      } else {
        callerSignal.addEventListener?.('abort', forwardAbort, { once: true });
      }
    }

    const taskPromise = (async () => {
      if (disposed || ctrl.signal.aborted || myGen !== generation) {
        return { stale: true, generation: myGen, diagnostics: null };
      }

      /** @type {Record<string, any>} */
      const callOpts = { ...(opts && typeof opts === 'object' ? opts : {}), signal: ctrl.signal };
      const diagnostics =
        typeof runDoctorDiagnosticsFn === 'function'
          ? await Promise.resolve(runDoctorDiagnosticsFn(callOpts))
          : await runDoctorDiagnosticsAsync({
              ...callOpts,
              ...(workerFactory ? { workerFactory } : {}),
              ...(timeoutMs > 0 && !callOpts.timeoutMs ? { timeoutMs } : {}),
            });

      if (disposed || ctrl.signal.aborted || myGen !== generation || !diagnostics) {
        return { stale: true, generation: myGen, diagnostics: null };
      }
      return { stale: false, generation: myGen, diagnostics };
    })().finally(() => {
      if (callerSignal) {
        try {
          callerSignal.removeEventListener?.('abort', forwardAbort);
        } catch {}
      }
      if (activeController === ctrl) {
        activeController = null;
      }
      if (activePromise === taskPromise) {
        activePromise = null;
      }
    });

    activePromise = taskPromise;
    return taskPromise;
  };

  return {
    run,
    cancel,
    dispose,
    getGeneration: () => generation,
    isRunning: () => activePromise !== null,
  };
}

// Worker-thread execution entrypoint
if (
  !isMainThread &&
  parentPort &&
  workerData !== null &&
  typeof workerData === 'object' &&
  workerData[DOCTOR_WORKER_SENTINEL] === true
) {
  (async () => {
    try {
      const runDoctorDiagnostics = await loadRunDoctorDiagnostics();
      const { [DOCTOR_WORKER_SENTINEL]: _sentinel, ...doctorOpts } = workerData;
      // #595: a distro Node.js needs its OS package owner; the queries are synchronous, so they run here.
      if (doctorOpts.nodeRuntime?.manager?.id === 'system' && process.platform !== 'win32') {
        try {
          const [{ refineNodeRuntimeOwner, hostProbesAllowed }, { createOsPackageOwnerResolver }] = await Promise.all([
            import('./node-runtime.js'),
            import('./utilities.js'),
          ]);
          // A sandbox session keeps its fixture-only contract: no dpkg/rpm/pacman/apk queries.
          if (hostProbesAllowed()) doctorOpts.nodeRuntime = refineNodeRuntimeOwner(doctorOpts.nodeRuntime, { osPkgResolver: createOsPackageOwnerResolver() });
        } catch {
          // Keep the unrefined `system` report: Doctor still shows guided distro steps.
        }
      }
      const result = runDoctorDiagnostics(doctorOpts);
      parentPort.postMessage({ ok: true, result });
    } catch (err) {
      parentPort.postMessage({
        ok: false,
        error: {
          name: typeof err?.name === 'string' ? err.name : 'Error',
          message: typeof err?.message === 'string' ? err.message : String(err),
          code: typeof err?.code === 'string' ? err.code : undefined,
        },
      });
    }
  })();
}
