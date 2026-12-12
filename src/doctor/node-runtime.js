// Doctor submodule: Node.js EOL / behind-Active-LTS findings with manager-aware upgrades (#595).

import { buildNodeReinstallNotice } from '../node-runtime.js';

/** npm package names of harnesses installed with npm (they live in the active Node.js global prefix). */
function collectNpmHarnessPackages(harnesses) {
  const out = [];
  for (const h of harnesses || []) {
    if (!h || typeof h !== 'object' || !h.installed || h.packageManager !== 'npm') continue;
    // A project-local npm install (`node_modules/.bin` on PATH) is not a global package.
    if (h.localPackageManager || String(h.source || '').startsWith('local npm')) continue;
    const name = typeof h.packageName === 'string' ? h.packageName : typeof h.npmPackage === 'string' ? h.npmPackage : '';
    if (name && !out.includes(name)) out.push(name);
  }
  return out;
}

/**
 * At most one `node-eol` (warn) or `node-outdated` (info) item for the Node.js running hm.
 * Returns nothing when no runtime report was passed (`runDoctorDiagnostics` stays network-free).
 *
 * @param {any} nodeRuntime Report from `resolveNodeRuntime()` / `detectNodeRuntimeSync()`.
 * @param {{ harnesses?: any[], hmInstallType?: string | null }} [opts]
 */
export function collectNodeRuntimeItems(nodeRuntime, opts = {}) {
  if (!nodeRuntime || typeof nodeRuntime !== 'object' || !nodeRuntime.version) return [];
  const { eol = {}, lts = {}, manager = {}, upgrade = {} } = nodeRuntime;
  const isEolKind = Boolean(eol.isEol || eol.approaching);
  if (!isEolKind && nodeRuntime.status !== 'outdated') return [];

  const reinstall = buildNodeReinstallNotice(manager, {
    npmPackages: collectNpmHarnessPackages(opts.harnesses),
    includeHarnessMgr: opts.hmInstallType == null || opts.hmInstallType === 'npm',
  });
  const target = lts.activeVersion ? `Active LTS v${lts.activeVersion}` : 'the current Node.js LTS release';
  const how = upgrade.commands?.length ? ` Upgrade with ${manager.label}: \`${upgrade.commands.join(' && ')}\`.` : '';
  let title;
  let reason;
  if (eol.isEol) {
    title = `Node.js v${nodeRuntime.version} is end-of-life`;
    reason = `Node.js ${nodeRuntime.major} reached end-of-life${eol.date ? ` on ${eol.date}` : ''} and gets no security fixes.`;
  } else if (eol.approaching) {
    title = `Node.js v${nodeRuntime.version} reaches end-of-life${eol.date ? ` on ${eol.date}` : ' soon'}`;
    reason = `Node.js ${nodeRuntime.major} reaches end-of-life${eol.date ? ` on ${eol.date}` : ' soon'}.`;
  } else {
    title = `Node.js v${nodeRuntime.version} is behind ${target}`;
    reason = 'A newer Node.js LTS release is available.';
  }
  const nextMin = eol.belowNextMin ? ` harness-mgr v3.0.0 will require Node.js >= ${eol.nextMinMajor}.0.0.` : '';
  const item = {
    key: isEolKind ? `node-eol:${nodeRuntime.major}` : 'node-outdated',
    kind: isEolKind ? 'node-eol' : 'node-outdated',
    severity: isEolKind ? 'warn' : 'info',
    title,
    subtitle: manager.label || 'unknown',
    detail: `${reason}${nextMin} Target: ${target}.${how}${reinstall ? ` ${reinstall.notice}` : ''}`,
    harness: null,
    path: nodeRuntime.execPath || null,
    sizeBytes: 0,
    nodeRuntime: { ...nodeRuntime, reinstall },
    actions: [],
  };
  return [item];
}
