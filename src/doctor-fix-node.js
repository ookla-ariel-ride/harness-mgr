// Tier 2 `confirm-with-diff` fixer for `node-eol` / `node-outdated` Doctor findings (#595).
// Runs only the upgrade command of the manager that owns the active Node.js (shell: false);
// every other manager gets exact guided commands instead.

// A leaf module: the TUI handoff path loads it through doctor-tier3.js, so it must not pull in the
// network stack.

/**
 * The exact upgrade each auto-upgradable manager may run. A version-manager install is never
 * upgraded with a different manager, which would put a second Node.js on PATH, and a plan whose
 * arguments differ from these is refused.
 */
export const NODE_MANAGER_UPGRADE_COMMANDS = Object.freeze({
  winget: 'winget',
  scoop: 'scoop',
  brew: 'brew',
  volta: 'volta',
  fnm: 'fnm',
  mise: 'mise',
});
const EXACT_UPGRADE_ARGS = Object.freeze({
  winget: [['upgrade', '--id', 'OpenJS.NodeJS.LTS', '-e']],
  scoop: [['update', 'nodejs-lts']],
  volta: [['install', 'node@lts']],
  fnm: [['install', '--lts'], ['default', 'lts-latest']],
  mise: [['use', '-g', 'node@lts']],
});
/** `bin/brew` of the trusted Homebrew prefixes (kept in sync with `TRUSTED_BREW_PREFIXES` in node-runtime.js). */
const TRUSTED_BREW_BINS = Object.freeze(['/opt/homebrew/bin/brew', '/usr/local/bin/brew', '/home/linuxbrew/.linuxbrew/bin/brew']);

/** The command line a step runs, derived from its argv (never from a stored label). */
export function nodeUpgradeStepLabel(step) {
  return [step.cmd, ...step.args].join(' ');
}

export const NODE_DOCTOR_KINDS = Object.freeze(new Set(['node-eol', 'node-outdated']));

/** True when a Node.js Doctor item carries an upgrade hm may run itself. */
export function isNodeUpgradeAutoFixable(item) {
  const up = item?.nodeRuntime?.upgrade;
  return Boolean(
    item &&
      NODE_DOCTOR_KINDS.has(item.kind) &&
      up?.auto === true &&
      validateNodeUpgradeSteps(item.nodeRuntime?.manager?.id, up.steps).ok
  );
}

/**
 * Every step must be the exact supported upgrade of the owning manager, so a fix never installs a
 * second Node.js manager on top of nvm, fnm, Volta, or mise, and never runs other arguments.
 * @param {unknown} managerId
 * @param {unknown} steps
 */
export function validateNodeUpgradeSteps(managerId, steps) {
  const id = typeof managerId === 'string' ? managerId : '';
  if (!Object.hasOwn(NODE_MANAGER_UPGRADE_COMMANDS, id)) {
    return { ok: false, error: `No automated Node.js upgrade for manager "${id || 'unknown'}"` };
  }
  if (!Array.isArray(steps) || steps.length === 0) return { ok: false, error: 'Invalid upgrade steps' };
  const refuse = { ok: false, error: `Refusing a Node.js upgrade step that is not the supported \`${NODE_MANAGER_UPGRADE_COMMANDS[id]}\` upgrade` };
  const isArgv = (/** @type {any} */ st) => st && typeof st.cmd === 'string' && Array.isArray(st.args) && st.args.every((a) => typeof a === 'string');
  if (!steps.every(isArgv)) return refuse;
  if (id === 'brew') {
    const [st] = steps;
    const ok =
      steps.length === 1 &&
      TRUSTED_BREW_BINS.includes(st.cmd) &&
      st.args.length === 2 &&
      st.args[0] === 'upgrade' &&
      /^node@\d{1,3}$/.test(st.args[1]);
    return ok ? { ok: true, error: null } : refuse;
  }
  const expected = EXACT_UPGRADE_ARGS[id];
  const ok =
    steps.length === expected.length &&
    steps.every((st, i) => st.cmd === NODE_MANAGER_UPGRADE_COMMANDS[id] && st.args.length === expected[i].length && st.args.every((a, j) => a === expected[i][j]));
  return ok ? { ok: true, error: null } : refuse;
}

/** Guided lines for a manual Node.js upgrade (also the Tier 3 remediation steps). */
export function buildNodeUpgradeGuidance(item) {
  const rt = item?.nodeRuntime || {};
  const up = rt.upgrade || {};
  const lines = [];
  for (const cmd of Array.isArray(up.commands) ? up.commands : []) lines.push(`Run \`${cmd}\`.`);
  for (const note of Array.isArray(up.notes) ? up.notes : []) lines.push(note);
  if (rt.reinstall?.notice) lines.push(rt.reinstall.notice);
  lines.push('Re-run `hm doctor` to confirm the Node.js finding is gone.');
  return lines;
}

/**
 * Plan a Node.js upgrade for one Doctor item. Non-auto managers are skipped with guided steps.
 * @param {any} item
 */
export function planNodeUpgradeFix(item) {
  const rt = item?.nodeRuntime || {};
  const up = rt.upgrade || {};
  const base = {
    kind: item?.kind,
    key: item?.key,
    title: item?.title || 'Upgrade Node.js',
    targetPath: null,
    item,
  };
  if (!isNodeUpgradeAutoFixable(item)) {
    return {
      ...base,
      ok: true,
      status: 'skipped',
      fixTier: 'manual-guided',
      reason: `Manual-guided: upgrade Node.js with ${rt.manager?.label || 'the tool that installed it'}.`,
      remediationSteps: buildNodeUpgradeGuidance(item),
    };
  }
  const target = rt.lts?.activeVersion ? `Active LTS v${rt.lts.activeVersion}` : 'the latest LTS';
  const previewLines = [
    `Node.js: v${rt.version} (${rt.manager.label})`,
    `Target:  ${target}`,
    ...up.steps.map((s) => `Command: ${nodeUpgradeStepLabel(s)}`),
    'Note:    Executes directly with shell: false after confirmation',
    ...(rt.reinstall?.notice ? [`Note:    ${rt.reinstall.notice}`] : []),
  ];
  return {
    ...base,
    ok: true,
    status: 'planned',
    fixTier: 'confirm-with-diff',
    upgradeSteps: up.steps.map((s) => ({ cmd: s.cmd, args: [...s.args], label: nodeUpgradeStepLabel(s) })),
    managerId: rt.manager.id,
    reinstallNotice: rt.reinstall?.notice || null,
    summary: `Upgrade Node.js via \`${up.steps.map(nodeUpgradeStepLabel).join(' && ')}\``,
    previewLines,
  };
}

/**
 * Run a planned Node.js upgrade. `runStep` executes one `{ cmd, args, label }` (shell: false) and
 * resolves `{ ok, error? }`. Offline mode refuses the fix: package managers need the network.
 *
 * @param {any} plan
 * @param {{ runStep: (step: { cmd: string, args: string[], label: string }) => Promise<{ ok: boolean, error?: string }>, offline?: boolean }} io
 * @feature subprocess
 * @boundary Runs the owning Node.js manager's exact allowlisted upgrade argv (winget, scoop, the keg owner's brew, volta, fnm, or mise) with shell: false after confirmation.
 */
export async function applyNodeUpgradeFix(plan, io) {
  const check = validateNodeUpgradeSteps(plan?.managerId, plan?.upgradeSteps);
  if (!check.ok) return { ...plan, ok: false, status: 'failed', error: check.error };
  if (io.offline) {
    return {
      ...plan,
      ok: false,
      offline: true,
      status: 'failed',
      error: 'Offline mode is active (--offline / HM_OFFLINE=1 / offlineMode); Node.js upgrades are disabled.',
    };
  }
  for (const s of plan.upgradeSteps) {
    const step = { cmd: s.cmd, args: [...s.args], label: nodeUpgradeStepLabel(s) };
    const res = await io.runStep(step);
    if (!res?.ok) {
      return { ...plan, ok: false, status: 'failed', error: `\`${step.label}\` failed: ${res?.error || 'non-zero exit'}` };
    }
  }
  const tail = plan.reinstallNotice ? ` ${plan.reinstallNotice}` : '';
  return {
    ...plan,
    ok: true,
    status: 'applied',
    needsRerun: true,
    message: `Upgraded Node.js via \`${plan.upgradeSteps.map(nodeUpgradeStepLabel).join(' && ')}\`. Open a new terminal and run \`hm doctor\`.${tail}`,
  };
}
