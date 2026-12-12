// TUI action controller: doctor-fixes

import fs from 'node:fs';
import path from 'node:path';
import { IS_WIN } from '../../platform.js';
import { c, theme, sanitizeText, icons, getIconMode } from '../../ansi.js';
import { getAppVersion } from '../../app-version.js';
import {
  runDoctorDiagnostics,
  buildDoctorReport,
  getBatchNativeDoctorTargets,
  isTrustedStaleLockPath,
} from '../../doctor.js';
import { FIX_TIERS, planDoctorFix, applyDoctorFix, planDoctorFixes, createDoctorFixBatches } from '../../doctor-fixers.js';
import { POSIX_SHARED_TMP_ROOT_RE, resolveResolvablePathDir } from '../state.js';

function isTrustedPosixOwner(uid, myUid) {
  return uid === 0 || (myUid !== null && uid === myUid);
}

function isPosixPathSafeForUserPath(targetDir) {
  const myUid = typeof process.getuid === 'function' ? process.getuid() : null;
  const checkAncestorsAndTarget = (dirPath) => {
    let cur = path.normalize(dirPath);
    let isLeaf = true;
    while (true) {
      let lst;
      let st;
      try {
        lst = fs.lstatSync(cur);
        st = lst.isSymbolicLink() ? fs.statSync(cur) : lst;
      } catch {
        return false;
      }
      // For symlinks, check symlink ownership and target directory permissions (not symlink 0777 mode bits).
      if (lst.isSymbolicLink() && !isTrustedPosixOwner(lst.uid, myUid)) return false;
      if (!st.isDirectory()) return false;
      if (!isTrustedPosixOwner(st.uid, myUid)) return false;
      const otherWritable = (st.mode & 0o022) !== 0; // group- or world-writable
      const sticky = (st.mode & 0o1000) !== 0;
      if (isLeaf) {
        if (otherWritable) return false;
      } else if (otherWritable && !sticky) {
        // Non-sticky group/world-writable ancestor lets another user rename/replace our child directory.
        return false;
      }
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
      isLeaf = false;
    }
    return true;
  };

  let realDir;
  try {
    realDir = fs.realpathSync(targetDir);
  } catch {
    return false;
  }
  if (path.parse(realDir).root === realDir || POSIX_SHARED_TMP_ROOT_RE.test(realDir)) return false;
  return checkAncestorsAndTarget(targetDir) && checkAncestorsAndTarget(realDir);
}

const FILE_DELETING_DOCTOR_PLAN_KINDS = new Set([
  'cache-bloat',
  'artifact',
  'stale-lock',
  'state-bloat',
  'duplicate',
  'skill-duplicate',
  'hm-shadowed',
]);

/**
 * Returns true if a planned Doctor fix will delete files or directories on disk,
 * regardless of whether the plan is Tier 1 (`safe-auto`) or Tier 2 (`confirm-with-diff`).
 *
 * @param {any} plan
 * @returns {boolean}
 */
export function doesDoctorPlanDeleteFiles(plan) {
  if (!plan || typeof plan !== 'object') return false;
  if (plan.status && plan.status !== 'planned') return false;
  if (plan.deletesFiles === true || plan.destructive === true) return true;
  if (Array.isArray(plan.deletePaths) && plan.deletePaths.length > 0) return true;
  if (Array.isArray(plan.artifacts) && plan.artifacts.length > 0) return true;
  if (Array.isArray(plan.cacheDirs) && plan.cacheDirs.length > 0) return true;
  if (Array.isArray(plan.prunableEntries) && plan.prunableEntries.length > 0) return true;
  return typeof plan.kind === 'string' && FILE_DELETING_DOCTOR_PLAN_KINDS.has(plan.kind);
}

/**
 * Doctor remediation confirms: arch/PATH fixes, item fixes, batch native doctors, and the redacted report.
 * @param {{ state: any, runtime: any, services: any, core: any, actions: Record<string, any> }} ctx Shared TUI context; `actions` is the late-bound aggregate of every action controller.
 */
export function createDoctorFixActions(ctx) {
  const { state, runtime, services, core, actions } = ctx;
  const { runNativeDoctor, fixHarnessArch, addDirToUserPath } = services;
  const {
    setNotice,
    copyTextToClipboard,
    render,
    refreshAll,
    runInModal,
    waitForDoctorDiagnostics,
    invalidateInventory = () => {},
  } = core;
  // Post-mutation (#266): rescan the local host only; a Doctor fix never changes upstream versions.
  const refreshAfterMutation = core.refreshAfterMutation || (() => refreshAll(false));

  function confirmFixArch(harness) {
    const act = harness?.fixArchAction;
    if (!act?.cmd) {
      state.statusMessage = act?.note || 'No automated architecture fix available';
      render();
      return;
    }
    state.confirm = {
      title: act.available ? `Fix arch · ${harness.name} (${harness.hostArch})` : `Check update · ${harness.name}`,
      lines: [
        `Installed: ${theme.warn(harness.arch)} on ${theme.ok(harness.hostArch)} host`,
        act.note ? `Note:      ${theme.subtle(act.note)}` : '',
        `Command:   ${theme.accent2(act.label)}`,
      ].filter(Boolean),
      onConfirm: async () => {
        await runInModal(
          `Fixing arch · ${harness.name}`,
          (onLine, signal) => fixHarnessArch(harness, onLine, { signal }),
          {
            actionLabel: `Fixing arch · ${harness.name}`,
            commandLabel: act.label || null,
            beforeVersion: harness.installedVersion || null,
            versionTarget: { kind: 'harness', id: harness.id, name: harness.name },
          }
        );
      },
    };
    render();
  }

  function confirmAddDirToPath(dir, label = 'Tool') {
    const cleanDir = resolveResolvablePathDir(dir, true);
    if (!cleanDir) {
      setNotice('warn', `Cannot add directory to PATH for ${label}: path is missing, relative, shared temp, UNC, or a filesystem root`);
      render();
      return;
    }
    let targetDir = cleanDir;
    if (!IS_WIN) {
      if (!isPosixPathSafeForUserPath(cleanDir)) {
        setNotice('warn', `Refused to add shared or world-writable directory to PATH for ${label}`);
        render();
        return;
      }
      try {
        targetDir = fs.realpathSync(cleanDir);
      } catch {
        setNotice('warn', `Cannot resolve directory to add to PATH for ${label}`);
        render();
        return;
      }
    }
    state.confirm = {
      title: `Add ${label} to User PATH`,
      lines: [
        `Target:    ${c.bold(theme.text(sanitizeText(label)))}`,
        `Directory: ${theme.accent2(sanitizeText(targetDir))}`,
        IS_WIN
          ? 'Note:      Updates Windows User PATH (open a new terminal to apply everywhere).'
          : 'Note:      Appends directory to your shell profile PATH (open a new terminal to apply).',
      ],
      onConfirm: async () => {
        if (!IS_WIN && !isPosixPathSafeForUserPath(targetDir)) {
          setNotice('warn', `Refused to add shared or world-writable directory to PATH for ${label}`);
          render();
          return;
        }
        await runInModal(`Adding ${label} to User PATH`, (onLine, signal) =>
          addDirToUserPath(targetDir, onLine, { signal })
        );
      },
    };
    render();
  }

  function confirmAddToPath(item) {
    if (!item) {
      state.statusMessage = '';
      render();
      return;
    }
    if (item.addToPathAction?.dir) {
      confirmAddDirToPath(item.addToPathAction.dir, item.name);
      return;
    }
    if (item.itemKind === 'lsp') {
      const l = item.lsp || {};
      const isBroken = Boolean(l.broken || l.status === 'broken' || l.status === 'missing');
      const isWsRel = Boolean(l.workspaceRelative || l.status === 'workspace-relative');
      const addDir = !isBroken && !isWsRel && !l.inPath ? resolveResolvablePathDir(l.path, false) : null;
      if (addDir) {
        confirmAddDirToPath(addDir, l.name || item.name);
        return;
      }
      if (isWsRel) {
        state.statusMessage = `${item.name} is workspace-relative (not managed via global PATH)`;
      } else if (isBroken) {
        state.statusMessage = `${item.name} binary is missing or broken (no folder to add to PATH)`;
      } else if (!l.inPath) {
        state.statusMessage = `${item.name} is off PATH, but its binary folder could not be resolved`;
      } else {
        state.statusMessage = `${item.name} is already on PATH`;
      }
      render();
      return;
    }
    if (item.itemKind === 'mcp' || item.itemKind === 'skill') {
      state.statusMessage = `${item.name} (${item.itemKind.toUpperCase()}) is not managed via PATH`;
      render();
      return;
    }
    if (item.inPath === false) {
      state.statusMessage = `${item.name} is off PATH, but no eligible folder is available to add to PATH`;
      render();
      return;
    }
    state.statusMessage = `${item.name} is already on PATH`;
    render();
  }

  async function confirmApplyDoctorItemFix(item, opts = {}) {
    if (!item || typeof item !== 'object') return;
    if (
      item.kind === 'hm-shadowed' &&
      opts.keepIndex === undefined &&
      opts.keepPath === undefined &&
      opts.keepType === undefined &&
      opts.skipPicker !== true
    ) {
      await actions.openHmShadowedPicker(item, opts);
      return;
    }
    const plan = await planDoctorFix(item, {
      cwd: process.cwd(),
      isTrustedStaleLockPath,
      ...opts,
    });
    if (plan.status === 'skipped' || plan.status === 'noop') {
      if (plan.manualGuidance) {
        state.textModal = {
          title: `Manual Guidance · ${item.title || item.kind}`,
          subtitle: item.kind === 'hm-shadowed' ? 'Manual cleanup instructions' : 'Non-destructive POSIX guidance',
          lines: [plan.reason || '', '', ...String(plan.manualGuidance).split('\n')].filter(
            (l, idx, arr) => l !== '' || (idx > 0 && arr[idx - 1] !== '')
          ),
          scrollOffset: 0,
        };
      } else {
        setNotice('info', plan.reason || 'Nothing to fix for selected item');
      }
      render();
      return;
    }
    if (!plan.ok || plan.status !== 'planned') {
      setNotice('warn', plan.error || 'Unable to plan fix for selected item');
      render();
      return;
    }

    const isTier2 = plan.fixTier === FIX_TIERS.CONFIRM_WITH_DIFF;
    const deletesFiles = doesDoctorPlanDeleteFiles(plan);
    const isDestructive = isTier2 || deletesFiles;
    const lines = [];
    if (plan.summary) lines.push(c.bold(theme.text(sanitizeText(plan.summary))));
    if (plan.diffText) {
      lines.push('');
      for (const dl of String(plan.diffText).split('\n').slice(0, 40)) {
        const clean = sanitizeText(dl);
        if (clean.startsWith('+') && !clean.startsWith('+++')) lines.push(theme.ok(clean));
        else if (clean.startsWith('-') && !clean.startsWith('---')) lines.push(theme.err(clean));
        else lines.push(theme.muted(clean));
      }
    } else if (Array.isArray(plan.previewLines) && plan.previewLines.length > 0) {
      lines.push('');
      for (const pl of plan.previewLines) {
        const clean = sanitizeText(pl);
        if (clean.startsWith('KEEP:')) lines.push(theme.ok(clean));
        else if (clean.startsWith('REMOVE:')) lines.push(theme.warn(clean));
        else if (clean.startsWith('Preserved:')) lines.push(theme.accent2(clean));
        else if (clean.startsWith('Warning:')) lines.push(theme.err(clean));
        else lines.push(theme.subtle(clean));
      }
    }

    const isStreamingCmd =
      plan.kind === 'lsp-broken' ||
      plan.kind === 'toolchain' ||
      plan.kind === 'node-eol' ||
      plan.kind === 'node-outdated' ||
      plan.kind === 'repair' ||
      (plan.kind === 'hm-shadowed' && Boolean(plan.hasStreamingCommands)) ||
      plan.kind === 'npm-allow-scripts' ||
      // Artifact cleanup runs in a progress modal that blocks input; Esc cancels it (#544).
      plan.kind === 'artifact';
    state.confirm = {
      title: `${isTier2 ? 'Confirm Fix (Tier 2)' : deletesFiles ? 'Confirm Destructive Fix (Tier 1)' : 'Apply Safe Fix (Tier 1)'} · ${sanitizeText(item.kind || 'doctor')}`,
      destructive: isDestructive,
      selected: isDestructive ? 1 : 0, // Safe Cancel default for all file-deleting or Tier 2 mutations
      lines,
      onConfirm: async () => {
        if (services.authorizeMutation?.('apply a Doctor fix') === false) return;
        invalidateInventory({ buckets: ['ecosystem'] }); // a doctor fix can rewrite MCP and config files
        if (isStreamingCmd) {
          await runInModal(`Fixing ${item.title || item.kind}`, async (onLine, signal) => {
            const r = await applyDoctorFix(plan, {
              cwd: process.cwd(),
              signal,
              onLine,
              isTrustedStaleLockPath,
              ...opts,
            });
            for (const left of Array.isArray(r.leftoverDirs) ? r.leftoverDirs : []) {
              onLine(
                `Partially removed: ${left.path} is still on disk (${left.code}). Remove it manually: ${left.recoveryCommand}`,
                true
              );
            }
            if (plan.kind === 'artifact') {
              // The log keeps the outcome, partial counts included, and any backup warning.
              onLine(r.ok ? r.message || 'Done' : r.error || 'Fix failed', !r.ok);
              for (const w of Array.isArray(r.warnings) ? r.warnings : []) onLine(`Warning: ${w}`, true);
            }
            return { ok: Boolean(r.ok), error: r.error, cancelled: r.status === 'cancelled' };
          }, plan.kind === 'artifact' ? { escCancels: true } : {});
          await refreshAfterMutation();
          return;
        }
        const res = await applyDoctorFix(plan, {
          cwd: process.cwd(),
          isTrustedStaleLockPath,
          ...opts,
        });
        const warnings = Array.isArray(res.warnings) ? res.warnings : [];
        if (!res.ok) {
          actions.showErrorDetails(`Doctor Fix · ${item.kind}`, [
            { path: plan.targetPath || item.kind, error: res.error || 'Fix failed' },
            ...warnings.map((w) => ({ path: 'backup', error: w })),
          ]);
        } else if (res.status === 'skipped' || res.status === 'noop') {
          setNotice('info', res.message || 'No changes needed');
        } else if (res.partial) {
          setNotice('warn', res.message || `Partially applied fix for ${item.kind}`);
        } else if (warnings.length > 0) {
          // The fix removed files, but the backup before it was incomplete: say both.
          setNotice('warn', `${res.message || `Applied fix for ${item.kind}`}. ${warnings.join('; ')}`);
        } else {
          setNotice('ok', res.message || `Applied fix for ${item.kind}`);
        }
        await refreshAfterMutation();
      },
    };
    render();
  }

  async function confirmFixAllSafeAutoDoctorItems() {
    const bundle = await planDoctorFixes(state.doctorDiagnostics, {
      safeOnly: true,
      cwd: process.cwd(),
      isTrustedStaleLockPath,
    });
    if (bundle.tier1.length === 0) {
      state.statusMessage = 'No Tier 1 safe-auto fixes available';
      render();
      return;
    }
    const bullet = getIconMode() === 'ascii' ? '-' : '•';
    const okMark = getIconMode() === 'ascii' ? '+' : icons.check;
    const errMark = getIconMode() === 'ascii' ? 'x' : icons.error;
    const deletesFiles = bundle.tier1.some((p) => doesDoctorPlanDeleteFiles(p));
    state.confirm = {
      title: `Apply ${bundle.tier1.length} Tier 1 Safe-Auto Fix(es)`,
      destructive: deletesFiles,
      selected: deletesFiles ? 1 : 0,
      lines: [
        deletesFiles
          ? 'Includes file/cache deletions — review carefully (Cancel preselected):'
          : 'Safe deterministic fixes (backups created before file edits):',
        '',
        ...bundle.tier1.slice(0, 12).map((p) => `${bullet} [${p.kind}] ${sanitizeText(p.summary || p.title || '')}`),
        ...(bundle.tier1.length > 12 ? [theme.muted(`... and ${bundle.tier1.length - 12} more`)] : []),
      ],
      onConfirm: async () => {
        if (services.authorizeMutation?.('apply Doctor fixes') === false) return;
        invalidateInventory({ buckets: ['ecosystem'] }); // safe-auto fixes can rewrite MCP and config files
        await runInModal(`Applying ${bundle.tier1.length} safe-auto fix(es)`, async (onLine, signal) => {
          let allOk = true;
          let appliedCount = 0;
          // One pre-change snapshot per bulk kind (repair, duplicate), not one per harness.
          const batches = createDoctorFixBatches(bundle.tier1);
          const cancelledAt = () => {
            onLine(`\nCancelled after ${appliedCount}/${bundle.tier1.length} applied.`, true);
            return { ok: false, cancelled: true };
          };
          for (const plan of bundle.tier1) {
            if (signal.aborted) return cancelledAt();
            onLine(`[${plan.kind}] ${plan.summary || plan.title}`, false);
            const r = await applyDoctorFix(plan, {
              cwd: process.cwd(),
              signal,
              onLine,
              isTrustedStaleLockPath,
              batches,
            });
            if (r.ok && r.status === 'applied') {
              appliedCount++;
              if (r.message) onLine(`  ${okMark} ${r.message}`, false);
            } else if (!r.ok) {
              allOk = false;
              onLine(`  ${errMark} ${r.error || 'Failed'}`, true);
            }
            // A backup warning matters even when the fix removed something.
            for (const w of Array.isArray(r.warnings) ? r.warnings : []) onLine(`  ! ${w}`, true);
            if (r.status === 'cancelled') return cancelledAt();
          }
          onLine(`\nCompleted: ${appliedCount}/${bundle.tier1.length} applied.`, !allOk);
          return { ok: allOk };
        });
        await refreshAfterMutation();
      },
    };
    render();
  }

  async function runBatchNativeDoctors() {
    const targets = getBatchNativeDoctorTargets(state.harnesses);
    if (targets.length === 0) {
      setNotice('info', 'No installed harnesses with native doctor commands found.');
      render();
      return;
    }
    await runInModal(`Running ${targets.length} native doctor(s)`, async (onLine, signal) => {
      let allOk = true;
      let passed = 0;
      for (let i = 0; i < targets.length; i++) {
        if (signal.aborted) return { ok: false, cancelled: true };
        const t = targets[i];
        onLine(`\n=== [${i + 1}/${targets.length}] ${t.doctorAction.label} (${t.name}) ===`, false);
        const r = await runNativeDoctor({ ...t.harness, doctorAction: t.doctorAction }, onLine, { signal });
        if (r.cancelled) return { ok: false, cancelled: true };
        if (r.ok) passed += 1;
        else allOk = false;
      }
      onLine(`\n=== Summary: ${passed}/${targets.length} native doctor(s) passed ===`, !allOk);
      return { ok: allOk };
    }, { invalidates: false });
  }

  function emitRedactedDoctorReport(diag, { incompleteFsScan = false } = {}) {
    const rawReport = buildDoctorReport({
      appVersion: state.appVersion || getAppVersion(),
      harnesses: state.harnesses,
      diagnostics: diag,
    });
    const report = incompleteFsScan
      ? `> [!WARNING]\n> Filesystem Doctor checks did not complete before this report was generated; config syntax, PATH hygiene, hm-install, and disk/cache findings may be missing.\n\n${rawReport}`
      : rawReport;
    copyTextToClipboard(report, {
      pendingMessage: 'Copying redacted Doctor report…',
      onResult: (copied) => {
        if (copied) {
          if (incompleteFsScan) {
            setNotice(
              'warn',
              `Copied partial Doctor report (${report.split('\n').length} lines) — filesystem checks were incomplete`
            );
          } else {
            setNotice('ok', `Copied redacted Doctor report to clipboard (${report.split('\n').length} lines)`);
          }
        } else {
          setNotice(
            'warn',
            incompleteFsScan
              ? 'Clipboard unavailable — displaying partial Doctor report (filesystem checks were incomplete)'
              : 'Clipboard unavailable — displaying redacted Doctor report'
          );
          state.textModal = {
            title: incompleteFsScan ? 'Redacted Doctor Report (Partial)' : 'Redacted Doctor Report',
            subtitle: incompleteFsScan
              ? 'Warning: filesystem Doctor checks were incomplete'
              : 'Markdown (secrets & home redacted)',
            url: null,
            scrollOffset: 0,
            lines: report.split(/\r?\n/),
          };
        }
      },
    });
  }

  function copyRedactedDoctorReport() {
    if (state.doctorDiagnostics?.pendingFsScan && typeof waitForDoctorDiagnostics === 'function') {
      state.statusMessage = 'Waiting for Doctor checks to complete…';
      render();
      (async () => {
        try {
          let prevPromise = null;
          for (let attempt = 0; attempt < 5; attempt++) {
            if (runtime.exited) return;
            if (!state.doctorDiagnostics?.pendingFsScan) break;
            const nextPromise = waitForDoctorDiagnostics();
            if (!nextPromise || nextPromise === prevPromise) break;
            prevPromise = nextPromise;
            await Promise.resolve(nextPromise);
          }
          if (runtime.exited) return;
          const readyDiag =
            state.doctorDiagnostics ||
            runDoctorDiagnostics({
              harnesses: state.harnesses,
              artifacts: state.artifacts,
              ecosystem: state.ecosystem,
              desktopInfo: state.desktopInfo,
              detectDesktopApps: state.detectDesktopApps,
            });
          emitRedactedDoctorReport(readyDiag, {
            incompleteFsScan: Boolean(readyDiag?.pendingFsScan),
          });
        } catch {
          if (runtime.exited) return;
          setNotice('warn', 'Doctor checks did not finish — retry copying report shortly');
          render();
        }
      })();
      return;
    }
    const diag =
      state.doctorDiagnostics ||
      runDoctorDiagnostics({
        harnesses: state.harnesses,
        artifacts: state.artifacts,
        ecosystem: state.ecosystem,
        desktopInfo: state.desktopInfo,
        detectDesktopApps: state.detectDesktopApps,
      });
    emitRedactedDoctorReport(diag, {
      incompleteFsScan: Boolean(diag?.pendingFsScan),
    });
  }

  return {
    confirmFixArch,
    confirmAddDirToPath,
    confirmAddToPath,
    confirmApplyDoctorItemFix,
    confirmFixAllSafeAutoDoctorItems,
    runBatchNativeDoctors,
    emitRedactedDoctorReport,
    copyRedactedDoctorReport,
  };
}
