// Single canonical Doctor diagnostic kind metadata table (ordering rank + TUI category filter),
// shared across `doctor.js`, `doctor-worker.js`, and `tui/doctor.js` (#346).

/**
 * Single canonical Doctor diagnostic kind metadata table (ordering rank + TUI category filter),
 * shared across `doctor.js`, `doctor-worker.js`, and `tui/doctor.js`.
 * Includes legacy/TUI kind aliases (`not-in-path`, `arch-mismatch`).
 * @type {Readonly<Record<string, Readonly<{ rank: number, category: 'config' | 'ecosystem' | 'installs' | 'path-cache' }>>>}
 */
export const DOCTOR_KIND_META = Object.freeze({
  repair: Object.freeze({ rank: 0, category: 'installs' }),
  'config-syntax': Object.freeze({ rank: 1, category: 'config' }),
  'config-secret': Object.freeze({ rank: 2, category: 'config' }),
  'mcp-broken': Object.freeze({ rank: 3, category: 'ecosystem' }),
  'mcp-live-error': Object.freeze({ rank: 3, category: 'ecosystem' }),
  'mcp-live-timeout': Object.freeze({ rank: 4, category: 'ecosystem' }),
  'mcp-context-cost': Object.freeze({ rank: 4, category: 'ecosystem' }),
  'mcp-windows': Object.freeze({ rank: 4, category: 'ecosystem' }),
  'lsp-broken': Object.freeze({ rank: 5, category: 'ecosystem' }),
  'lsp-unwired': Object.freeze({ rank: 15, category: 'ecosystem' }),
  'hook-broken': Object.freeze({ rank: 6, category: 'ecosystem' }),
  'hook-crlf': Object.freeze({ rank: 7, category: 'ecosystem' }),
  'hook-hygiene': Object.freeze({ rank: 8, category: 'ecosystem' }),
  'instruction-hygiene': Object.freeze({ rank: 9, category: 'ecosystem' }),
  'instruction-shadowing': Object.freeze({ rank: 10, category: 'ecosystem' }),
  'instruction-size': Object.freeze({ rank: 11, category: 'ecosystem' }),
  'project-manifest-invalid': Object.freeze({ rank: 11, category: 'config' }),
  'project-harness-missing': Object.freeze({ rank: 11, category: 'installs' }),
  'project-harness-version': Object.freeze({ rank: 11, category: 'installs' }),
  'project-mcp-missing': Object.freeze({ rank: 11, category: 'ecosystem' }),
  'project-instruction-missing': Object.freeze({ rank: 11, category: 'ecosystem' }),
  'host-check-skipped': Object.freeze({ rank: 33, category: 'config' }),
  'gitignore-leak': Object.freeze({ rank: 12, category: 'config' }),
  'workspace-approval': Object.freeze({ rank: 12, category: 'config' }),
  'live-auth-expired': Object.freeze({ rank: 13, category: 'config' }),
  'auth-perms': Object.freeze({ rank: 13, category: 'config' }),
  'stale-lock': Object.freeze({ rank: 14, category: 'path-cache' }),
  'lsp-off-path': Object.freeze({ rank: 15, category: 'ecosystem' }),
  path: Object.freeze({ rank: 16, category: 'path-cache' }),
  'path-pending-restart': Object.freeze({ rank: 16, category: 'path-cache' }),
  'not-in-path': Object.freeze({ rank: 16, category: 'path-cache' }),
  'npm-allow-scripts': Object.freeze({ rank: 17, category: 'installs' }),
  duplicate: Object.freeze({ rank: 17, category: 'installs' }),
  'skill-duplicate': Object.freeze({ rank: 18, category: 'ecosystem' }),
  'hook-duplicate': Object.freeze({ rank: 19, category: 'ecosystem' }),
  arch: Object.freeze({ rank: 20, category: 'installs' }),
  'arch-mismatch': Object.freeze({ rank: 20, category: 'installs' }),
  'state-bloat': Object.freeze({ rank: 21, category: 'path-cache' }),
  'cache-bloat': Object.freeze({ rank: 22, category: 'path-cache' }),
  'hm-shadowed': Object.freeze({ rank: 23, category: 'installs' }),
  'hm-cloud-git': Object.freeze({ rank: 24, category: 'installs' }),
  'path-hygiene': Object.freeze({ rank: 25, category: 'path-cache' }),
  toolchain: Object.freeze({ rank: 26, category: 'path-cache' }),
  'node-eol': Object.freeze({ rank: 26, category: 'path-cache' }),
  'node-outdated': Object.freeze({ rank: 26, category: 'path-cache' }),
  'skill-override': Object.freeze({ rank: 27, category: 'ecosystem' }),
  'auth-conflict': Object.freeze({ rank: 28, category: 'config' }),
  'live-auth-conflict': Object.freeze({ rank: 28, category: 'config' }),
  'live-auth-status': Object.freeze({ rank: 29, category: 'config' }),
  'auth-override': Object.freeze({ rank: 29, category: 'config' }),
  auth: Object.freeze({ rank: 30, category: 'config' }),
  artifact: Object.freeze({ rank: 31, category: 'path-cache' }),
  shim: Object.freeze({ rank: 32, category: 'installs' }),
  'mcp-live-skipped': Object.freeze({ rank: 33, category: 'ecosystem' }),
});

export const KIND_RANK = Object.freeze(
  Object.fromEntries(Object.entries(DOCTOR_KIND_META).map(([kind, meta]) => [kind, meta.rank]))
);

/**
 * Resolve deterministic sort rank for a Doctor diagnostic kind.
 * @param {string | null | undefined} kind
 * @returns {number}
 */
export function getDoctorKindRank(kind) {
  return typeof kind === 'string' && Object.prototype.hasOwnProperty.call(DOCTOR_KIND_META, kind)
    ? DOCTOR_KIND_META[kind].rank
    : 99;
}

/**
 * Resolve TUI category filter ID (`config`, `ecosystem`, `installs`, `path-cache`) for a Doctor kind.
 * @param {string | null | undefined} kind
 * @returns {'config' | 'ecosystem' | 'installs' | 'path-cache' | null}
 */
export function getDoctorKindCategory(kind) {
  return typeof kind === 'string' && Object.prototype.hasOwnProperty.call(DOCTOR_KIND_META, kind)
    ? DOCTOR_KIND_META[kind].category
    : null;
}
