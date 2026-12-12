import fs from 'node:fs';
import path from 'node:path';
import { IS_WIN, normalizeFsPath } from '../platform.js';
import {
  formatSkillVersionTag,
  resolveSkillDuplicateStatus,
  buildEcosystemActionMenu,
} from './ecosystem.js';
import { c, theme, sanitizeText, wrapText, getIconMode } from '../ansi.js';
import { getBatchNativeDoctorTargets } from '../doctor.js';
import {
  TIER3_FILE_BACKED_PREVIEW_KINDS,
  isFixableWinTomlBackslashItem,
  isItemAutoFixable,
} from '../doctor-fixers.js';
import { formatDiskFootprint, hasPrunableHarnessCache } from '../sessions.js';
import { formatBytes, runDedupeRemovalPlan } from '../updater.js';
import { runArtifactCleanupModal } from './artifact-cleanup-modal.js';
import {
  checkBundledPathPrecedence,
  detectBundledUtilityHarness,
  resolveStandaloneInstallerCommand,
  resolveStandaloneUtilityInstallAction,
} from '../utilities.js';
import { getTabId, resolveRefreshTarget } from './state.js';
import { canOfferUninstall } from './actions/uninstall.js';
import {
  hasSkillDoctorDiagnostic,
  getDiscoverWslInstallCmd,
  getListForTab,
} from './lists.js';

function tryRealpathSafe(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
  try {
    return fs.realpathSync(rawPath.trim());
  } catch {
    return null;
  }
}

function getInstallManagerSourceKey(cmd) {
  if (typeof cmd !== 'string' || !cmd.trim()) return '';
  const base = path.basename(cmd.trim()).replace(/\.(?:exe|cmd|bat|com)$/i, '').toLowerCase();
  if (base === 'brew' || base === 'scoop' || base === 'winget' || base === 'cargo' || base === 'npm' || base === 'go' || base === 'uv' || base === 'bun') {
    return base;
  }
  return '';
}

function doesParentHarnessOwnBundledUtility(parentHarness, item) {
  if (!parentHarness || !parentHarness.installed || !item?.bundledByHarnessId) return false;
  if (parentHarness.id !== item.bundledByHarnessId) return false;

  if (
    typeof parentHarness.source === 'string' &&
    /^(?:npm|local npm|homebrew|brew|scoop|cargo|bun|vs code)/i.test(parentHarness.source.trim())
  ) {
    return false;
  }

  const hasDuplicates = Array.isArray(parentHarness.duplicates) && parentHarness.duplicates.length > 0;
  const parentPathRaw = typeof parentHarness.activePath === 'string' && parentHarness.activePath.trim() ? parentHarness.activePath.trim() : '';
  const parentDirRaw =
    (typeof parentHarness.activeDir === 'string' && parentHarness.activeDir.trim()) ||
    (parentPathRaw ? path.dirname(parentPathRaw) : '');
  const parentPkgDirRaw =
    typeof parentHarness.packageDir === 'string' && parentHarness.packageDir.trim()
      ? parentHarness.packageDir.trim()
      : '';
  const itemPathRaw = typeof item.activePath === 'string' && item.activePath.trim() ? item.activePath.trim() : '';

  const hasParentPathInfo = Boolean(parentDirRaw || parentPkgDirRaw || parentPathRaw);
  if (hasParentPathInfo) {
    // Resolve canonical paths so a shared public launcher directory (e.g. /usr/local/bin)
    // can never falsely equate an npm-installed parent with a harness-bundled symlink target.
    const itemRealPath = tryRealpathSafe(itemPathRaw);
    const itemManagedPath =
      itemRealPath && detectBundledUtilityHarness(itemRealPath)?.harnessId === item.bundledByHarnessId
        ? itemRealPath
        : itemPathRaw && detectBundledUtilityHarness(itemPathRaw)?.harnessId === item.bundledByHarnessId
          ? itemPathRaw
          : null;
    if (!itemManagedPath) return false;

    const itemManagedDir = path.dirname(itemManagedPath);
    const normItemManagedDir = normalizeFsPath(itemManagedDir);
    const normItemManagedPath = normalizeFsPath(itemManagedPath);

    const parentRealPath = tryRealpathSafe(parentPathRaw);
    const parentCanonicalDir = parentRealPath ? path.dirname(parentRealPath) : parentDirRaw;
    const parentPkgReal = tryRealpathSafe(parentPkgDirRaw) || parentPkgDirRaw;
    const normParentDir = parentCanonicalDir ? normalizeFsPath(parentCanonicalDir) : '';
    const normParentPkgDir = parentPkgReal ? normalizeFsPath(parentPkgReal) : '';

    if (normParentDir && normItemManagedDir && normParentDir === normItemManagedDir) return true;
    if (normParentDir && normItemManagedPath && normItemManagedPath.startsWith(`${normParentDir}${path.sep}`)) return true;
    if (
      normParentPkgDir &&
      ((normItemManagedDir &&
        (normItemManagedDir === normParentPkgDir || normItemManagedDir.startsWith(`${normParentPkgDir}${path.sep}`))) ||
        (normItemManagedPath && normItemManagedPath.startsWith(`${normParentPkgDir}${path.sep}`)))
    ) {
      return true;
    }
    const parentCheckPath = parentRealPath || parentPathRaw;
    if (!hasDuplicates && parentCheckPath) {
      const parentBundled = detectBundledUtilityHarness(parentCheckPath);
      if (parentBundled && parentBundled.harnessId === item.bundledByHarnessId) return true;
    }
    return false;
  }

  return !hasDuplicates;
}

function resolveParentHarnessActionWithActivePath(parentHarness, action) {
  if (!action || typeof action.cmd !== 'string' || !action.cmd.trim()) return action;
  const activePath = typeof parentHarness?.activePath === 'string' ? parentHarness.activePath.trim() : '';
  if (!activePath) return action;
  const rawCmd = action.cmd.trim();
  if (rawCmd.includes('/') || rawCmd.includes('\\')) return action;
  const stripExt = (s) => String(s || '').trim().replace(/\.(?:exe|cmd|bat|com)$/i, '').toLowerCase();
  const cmdKey = stripExt(rawCmd);
  if (!cmdKey) return action;
  const activeBase = activePath.split(/[\\/]/).filter(Boolean).pop() || '';
  const activeKey = stripExt(activeBase);
  const checkCmdKey = typeof parentHarness.checkCmd === 'string' ? stripExt(parentHarness.checkCmd) : '';
  if (cmdKey === activeKey || (checkCmdKey && cmdKey === checkCmdKey)) {
    return { ...action, cmd: activePath };
  }
  return action;
}

function cloneParentHarnessWithActivePath(parentHarness) {
  if (!parentHarness || typeof parentHarness.activePath !== 'string' || !parentHarness.activePath.trim()) {
    return parentHarness;
  }
  return {
    ...parentHarness,
    updateAction: resolveParentHarnessActionWithActivePath(parentHarness, parentHarness.updateAction),
    repairAction: resolveParentHarnessActionWithActivePath(parentHarness, parentHarness.repairAction),
    doctorAction: resolveParentHarnessActionWithActivePath(parentHarness, parentHarness.doctorAction),
    defaultInstall: resolveParentHarnessActionWithActivePath(parentHarness, parentHarness.defaultInstall),
  };
}

export function createActionMenuController({ state, services, core, actions }) {
  const {
    loadConfig,
    openExternalTarget,
    updateHostHarness,
    installDiscoverHarness,
    updateWslHarness,
    repairHostHarness,
    runNativeDoctor,
    removeInstallAction,
    cleanLeftoverArtifacts,
    launchDesktopApp,
  } = services;
  const {
    setNotice,
    copyTextToClipboard,
    persistConfig,
    getActiveSelectionIdx,
    render,
    refreshAll,
    runInModal,
  } = core;
  const {
    openDedupePicker,
    openReleaseNotesModal,
    openSessionsMenu,
    getMultiCopyEntries,
    buildInstalledEcoPreviewItem,
    openSkillInDoctor,
    openSkillDriftModal,
    previewEcosystemItem,
    previewDoctorItem,
    askAgentForDoctorItem,
    confirmFixArch,
    confirmAddDirToPath,
    confirmAddToPath,
    jumpToDiscoverForInstall,
    confirmRemoveSkillCopy,
    validateSafeStaleLockPath,
    confirmRemoveStaleLock,
    confirmPruneHarnessCache,
    confirmApplyDoctorItemFix,
    runBatchNativeDoctors,
    copyRedactedDoctorReport,
    confirmInstallDiscoverItem,
    confirmInstallDiscoverInWsl,
    toggleDesktopDetection,
    scanTargetWslDistro,
    confirmStopWsl,
    openBackupsModal,
    openBugReportModal,
    confirmUninstallItem,
  } = actions;

  /** Enter-menu twin of the `X` key (#690); `confirmUninstallItem` still refuses unsupported rows. */
  function buildUninstallAction(item) {
    if (typeof confirmUninstallItem !== 'function' || !canOfferUninstall(item)) return null;
    return { id: 'uninstall', label: 'Uninstall', hint: '[X] backup first', run: () => confirmUninstallItem(item) };
  }

  function openEcosystemItemTarget(item) {
    if (!item) return;
    if (item.kind === 'config') {
      const cfgFiles = Array.isArray(item.config?.configFiles) ? item.config.configFiles.filter((f) => f.exists) : [];
      const nonAuth = cfgFiles.find((f) => !f.isAuth);
      const target = nonAuth?.path || item.path;
      if (!target) {
        setNotice('warn', `No config file found on disk for ${item.name}`);
        render();
        return;
      }
      openExternalTarget(target, true);
      setNotice('info', `Opened ${path.basename(target)}`);
      render();
      return;
    }
    if (item.kind === 'mcp-group') {
      const firstPath = item.mcpGroup?.entries?.find((e) => e?.configPath)?.configPath || item.path;
      if (firstPath) {
        openExternalTarget(firstPath, true);
        setNotice('info', `Opened ${path.basename(firstPath)}`);
        render();
      }
      return;
    }
    if (item.kind === 'lsp') {
      const target = item.lsp?.configPath || item.lsp?.path || item.path;
      if (target) {
        openExternalTarget(target, true);
        setNotice('info', `Opened ${path.basename(target)}`);
        render();
      }
      return;
    }
    if (item.path) {
      openExternalTarget(item.path, true);
      setNotice('info', `Opened ${path.basename(item.path)}`);
      render();
    }
  }

  /** `Refresh <item>` (#266): the same targeted refresh as `[r]`, scoped to the row the menu was opened on. */
  function buildRefreshAction(item, tabId) {
    if (typeof core.refreshTarget !== 'function') return null;
    const target = resolveRefreshTarget(item, tabId);
    return {
      id: 'refresh-item',
      label: `Refresh ${target.name}`,
      hint: '[r]',
      run: () => core.refreshTarget(target),
    };
  }

  function openActionMenu() {
    const tabId = getTabId(state.tab, state);
    const list = getListForTab(state, tabId);
    const item = list[getActiveSelectionIdx(tabId)];
    if (!item) {
      if (tabId === 'installed' && !state.detectDesktopApps && state.tabFilter?.installed === 'app') {
        toggleDesktopDetection();
      } else if (tabId === 'doctor') {
        const docActions = [];
        if (getBatchNativeDoctorTargets(state.harnesses).length > 0) {
          docActions.push({
            label: 'Run all installed native doctors',
            hint: '[B]',
            run: () => runBatchNativeDoctors(),
          });
        }
        docActions.push({
          label: 'Copy redacted Doctor report',
          hint: '[c] Markdown',
          run: () => copyRedactedDoctorReport(),
        });
        if (typeof openBackupsModal === 'function') {
          docActions.push({
            label: 'Backups & Restore',
            hint: 'snapshots',
            run: () => openBackupsModal(),
          });
        }
        if (typeof openBugReportModal === 'function') {
          docActions.push({
            label: 'Report issue / Send diagnostics',
            hint: '[!] GitHub',
            run: () =>
              openBugReportModal({
                contextKind: 'doctor',
                doctorDiagnostics: state.doctorDiagnostics,
                includeDiagnostics: true,
              }),
          });
        }
        state.actionMenu = { title: 'Doctor Actions', subtitle: 'Global diagnostic actions', actions: docActions, selected: 0 };
        render();
      }
      return;
    }

    if (tabId === 'ecosystem') {
      const menu = buildEcosystemActionMenu(item, {
        onPreview: (target) => previewEcosystemItem(target),
        onOpen: (targetPath, openOpts) => {
          openExternalTarget(targetPath, Boolean(openOpts?.reveal ?? true));
          setNotice('info', `Opened ${path.basename(targetPath)}`);
          render();
        },
        onOpenFolder: (targetPath) => {
          openExternalTarget(targetPath, true);
          setNotice('info', `Revealed ${path.basename(targetPath)}`);
          render();
        },
        onCopyPath: (targetPath) => {
          copyTextToClipboard(targetPath, {
            onResult: (ok) => {
              setNotice(ok ? 'ok' : 'warn', ok ? `Copied ${targetPath}` : 'Clipboard unavailable');
            },
          });
        },
        onAddToPath: (dir, it) => confirmAddDirToPath(dir, it?.name || 'LSP'),
        onInstallInDiscover: ({ kind, query }) => jumpToDiscoverForInstall(kind, query),
        onRemoveSkillCopy: (skillFilePath, it) => confirmRemoveSkillCopy(skillFilePath, it),
        onResolveSkillDrift: typeof openSkillDriftModal === 'function' ? (it) => openSkillDriftModal(it) : undefined,
      });
      if (menu && menu.actions.length > 0) {
        const ecoUninstall = buildUninstallAction(item);
        if (ecoUninstall) menu.actions.push(ecoUninstall);
        const ecoRefresh = buildRefreshAction(item, tabId);
        if (ecoRefresh) menu.actions.push(ecoRefresh);
        if (typeof openBackupsModal === 'function') {
          menu.actions.push({
            id: 'backups',
            label: 'Backups & Restore',
            hint: 'snapshots',
            run: () => openBackupsModal(),
          });
        }
        if (typeof openBugReportModal === 'function') {
          menu.actions.push({
            id: 'report-bug',
            label: 'Report issue / Send diagnostics',
            hint: '[!] GitHub',
            run: () =>
              openBugReportModal({
                contextKind: 'item',
                item,
                tabId: 'ecosystem',
                includeDiagnostics: true,
              }),
          });
        }
        state.actionMenu = menu;
        render();
      }
      return;
    }

    const actions = [];
    let title = '';
    let subtitle = '';

    if (tabId === 'installed' && item.kind === 'distro') {
      title = item.distro.name;
      subtitle = `WSL${item.distro.version} · ${item.distro.state}`;
      actions.push({
        label: item.distro.state === 'Stopped' ? 'Wake & scan distro' : 'Rescan distro',
        hint: '[w] live Linux probe',
        run: () => scanTargetWslDistro(item.distro.name),
      });
      if (item.distro.state === 'Running') {
        actions.push({
          label: `Terminate ${item.distro.name}`,
          hint: '[S] free RAM',
          run: () => confirmStopWsl(item.distro),
        });
        actions.push({
          label: 'Shut down entire WSL2 VM',
          hint: 'wsl --shutdown',
          run: () => confirmStopWsl(null),
        });
      }
    } else if (tabId === 'installed' && item.kind === 'wsl-harness') {
      title = `${item.harness.name} (${item.distro.name})`;
      subtitle = `v${item.harness.installedVersion || '—'} · ${item.harness.activePath || '—'}`;
      actions.push({
        label: 'Update harness in WSL',
        hint: item.harness.updateLabel,
        run: () =>
          runInModal(
            `Updating ${item.harness.name} in WSL (${item.distro.name})`,
            (onLine, signal) => updateWslHarness(item.harness, onLine, { signal }),
            {
              actionLabel: `Updating ${item.harness.name} in WSL (${item.distro.name})`,
              commandLabel: item.harness.updateLabel || null,
              beforeVersion: item.harness.installedVersion || item.harness.version || null,
              versionTarget: { kind: 'wsl', distro: item.distro.name, id: item.harness.id, name: item.harness.name },
            }
          ),
      });
      actions.push({
        label: 'Rescan WSL distro',
        hint: `[w] ${item.distro.name}`,
        run: () => scanTargetWslDistro(item.distro.name),
      });
      if (item.harness.activePath) {
        actions.push({
          label: 'Copy WSL binary path',
          hint: 'clipboard',
          run: () => {
            copyTextToClipboard(item.harness.activePath, {
              onResult: (ok) => {
                setNotice(ok ? 'ok' : 'warn', ok ? `Copied ${item.harness.activePath}` : 'Clipboard unavailable');
              },
            });
          },
        });
      }
    } else if (tabId === 'installed' && item.kind === 'wsl-lsp') {
      const l = item.lsp || {};
      title = `${l.name || l.binary || 'LSP'} (${item.distro.name})`;
      const statusLabel = l.opencodeDisabled
        ? 'disabled'
        : l.workspaceRelative
          ? 'workspace-relative'
          : l.installed === false
            ? 'missing'
            : 'installed';
      subtitle = `${l.language || 'LSP'} · ${l.path || statusLabel}`;
      actions.push({
        label: `Rescan ${item.distro.name}`,
        hint: '[w] live probe',
        run: () => scanTargetWslDistro(item.distro.name),
      });
      if (l.path) {
        actions.push({
          label: 'Copy WSL LSP binary path',
          hint: 'clipboard',
          run: () => {
            copyTextToClipboard(l.path, {
              onResult: (ok) => {
                setNotice(ok ? 'ok' : 'warn', ok ? `Copied ${l.path}` : 'Clipboard unavailable');
              },
            });
          },
        });
      }
      if (!l.workspaceRelative && l.installed === false) {
        actions.push({
          label: `Find ${l.name || l.binary} in Discover`,
          hint: 'LSP catalog',
          run: () => jumpToDiscoverForInstall('lsp', l.binary || l.name || ''),
        });
      }
    } else if (tabId === 'installed' && item.itemKind === 'app') {
      title = item.name;
      subtitle = `Desktop App · ${item.vendor} · v${item.version || '?'}`;
      if (item.launchAction) {
        actions.push({
          label: `Launch ${item.name}`,
          hint: item.source,
          run: () => {
            const res = launchDesktopApp(item);
            if (res.ok) setNotice('ok', `Launched ${item.name}`);
            else setNotice('error', `Launch failed (${item.name}): ${res.error}`);
            render();
          },
        });
      }
      if (item.installPath) {
        actions.push({
          label: 'Copy install path',
          hint: 'clipboard',
          run: () => {
            copyTextToClipboard(item.installPath, {
              onResult: (ok) => {
                setNotice(ok ? 'ok' : 'warn', ok ? `Copied path for ${item.name}` : 'Clipboard unavailable');
              },
            });
          },
        });
        if (fs.existsSync(item.installPath)) {
          actions.push({
            label: IS_WIN ? 'Open folder in Explorer' : 'Open folder',
            hint: path.dirname(item.installPath),
            run: () => {
              if (openExternalTarget(item.installPath, true) !== false) setNotice('info', `Opened folder for ${item.name}`);
              else setNotice('warn', `Could not open folder for ${item.name}`);
              render();
            },
          });
        }
      }
      actions.push({
        label: 'Hide desktop apps (disable detection)',
        hint: 'toggle [a]',
        run: () => toggleDesktopDetection(),
      });
    } else if (tabId === 'installed' && (item.itemKind === 'utility' || item.itemKind === 'mcp' || item.itemKind === 'skill' || item.itemKind === 'lsp')) {
      title = item.name;
      const itemVerSuffix = item.installedVersion
        ? ` · ${formatSkillVersionTag(item.installedVersion)}`
        : '';
      const bundledSuffix =
        item.itemKind === 'utility' && item.bundledByHarnessName
          ? ` · Bundled with ${item.bundledByHarnessName}`
          : '';
      subtitle = `${item.itemKind.toUpperCase()}${itemVerSuffix}${bundledSuffix}`;
      if (item.itemKind === 'utility' && item.updateAction?.cmd) {
        actions.push({
          label: 'Update utility',
          hint: item.updateAction.label,
          run: () =>
            runInModal(`Updating ${item.name}`, (onLine, signal) => updateHostHarness(item, onLine, { signal }), {
              actionLabel: `Updating ${item.name}`,
              commandLabel: item.updateAction.label,
              beforeVersion: item.version || item.installedVersion || null,
              allowScriptsPrefix: item.updateAction?.cwd || item.packageDir || null,
              versionTarget: { kind: 'utility', id: item.id, name: item.name },
              invalidates: { bucket: 'utilities', ids: [item.id] },
            }),
        });
      } else if (item.itemKind === 'utility') {
        if (item.bundledByHarnessId) {
          const parentHarness = (state.harnesses || []).find(
            (h) => h && h.installed && h.id === item.bundledByHarnessId
          );
          if (parentHarness && doesParentHarnessOwnBundledUtility(parentHarness, item)) {
            const parentName = parentHarness.name || item.bundledByHarnessName || parentHarness.id;
            const parentUpdateAct = parentHarness.updateAction?.cmd ? parentHarness.updateAction : null;
            const parentDefaultAct = !parentUpdateAct && parentHarness.defaultInstall?.cmd ? parentHarness.defaultInstall : null;
            const needsParentRepair = parentHarness.health === 'needs-repair' || Boolean(parentUpdateAct?.isRepair);
            const parentTarget = cloneParentHarnessWithActivePath(parentHarness);
            if (needsParentRepair) {
              const repairAct = parentTarget.repairAction?.cmd
                ? parentTarget.repairAction
                : parentTarget.updateAction?.isRepair
                  ? parentTarget.updateAction
                  : null;
              if (repairAct) {
                const repairHint = repairAct.label || 'repair';
                actions.push({
                  label: `Repair & verify parent harness (${parentName})`,
                  hint: repairHint,
                  run: () =>
                    runInModal(
                      `Repairing ${parentName}`,
                      (onLine, signal) =>
                        repairHostHarness(parentTarget, onLine, { runDoctorAfter: true, signal }),
                      {
                        actionLabel: `Repairing ${parentName}`,
                        commandLabel: repairHint,
                        beforeVersion: parentHarness.installedVersion || null,
                        versionTarget: { kind: 'harness', id: parentHarness.id, name: parentName },
                      }
                    ),
                });
              }
            } else {
              const parentAction = parentUpdateAct || parentDefaultAct;
              if (parentAction) {
                const parentHint =
                  parentAction.label ||
                  `${parentAction.cmd} ${(Array.isArray(parentAction.args) ? parentAction.args : []).join(' ')}`.trim();
                actions.push({
                  label: `Update parent harness (${parentName})`,
                  hint: parentHint,
                  run: () =>
                    runInModal(
                      `Updating ${parentName}`,
                      (onLine, signal) =>
                        parentUpdateAct
                          ? updateHostHarness(parentTarget, onLine, { signal })
                          : installDiscoverHarness(parentTarget, onLine, { signal }),
                      {
                        actionLabel: `Updating ${parentName}`,
                        commandLabel: parentHint,
                        beforeVersion: parentHarness.installedVersion || null,
                        versionTarget: { kind: 'harness', id: parentHarness.id, name: parentName },
                      }
                    ),
                });
              }
            }
          }
        }
        // OS-/externally-managed utility (#422): the owning manager's upgrade command comes first.
        const updateGuidance =
          typeof item.updateGuidance === 'string' && item.updateGuidance.trim() ? item.updateGuidance.trim() : '';
        if (updateGuidance) {
          actions.push({
            label: 'Copy update command',
            hint: updateGuidance,
            run: () => {
              copyTextToClipboard(updateGuidance, {
                onResult: (ok) =>
                  setNotice(
                    ok ? 'ok' : 'warn',
                    ok ? `Copied update command for ${item.name}` : `Clipboard unavailable — run: ${updateGuidance}`
                  ),
              });
            },
          });
        }
        const resolveInstaller =
          typeof services.resolveStandaloneInstallerCommand === 'function'
            ? services.resolveStandaloneInstallerCommand
            : resolveStandaloneInstallerCommand;
        const rawStandaloneInstall = resolveStandaloneUtilityInstallAction(item);
        // Never offer an install through an installer (cargo, brew, npm, go, uv) that is not on this machine.
        const standaloneInstall =
          rawStandaloneInstall?.cmd && resolveInstaller(rawStandaloneInstall.cmd)?.ok ? rawStandaloneInstall : null;
        const standaloneMgrKey = standaloneInstall?.cmd ? getInstallManagerSourceKey(standaloneInstall.cmd) : '';
        const itemSourceKey = typeof item.source === 'string' ? item.source.trim().toLowerCase() : '';
        const matchesExistingManager = Boolean(standaloneMgrKey && itemSourceKey && standaloneMgrKey === itemSourceKey);
        const pathInfo =
          standaloneInstall && !matchesExistingManager
            ? checkBundledPathPrecedence(item.activeDir || null, standaloneInstall, {
                bundledByHarnessName: item.bundledByHarnessName || null,
              })
            : null;
        const isBundled = Boolean(
          item.bundledByHarnessId || item.bundledByHarnessName || itemSourceKey.startsWith('bundled')
        );
        // A second copy of an already-standalone utility would only sit shadowed on PATH (#458).
        if (pathInfo && (isBundled || pathInfo.overwritesActiveCopy)) {
          const replacesInPlace = Boolean(pathInfo.overwritesActiveCopy);
          actions.push({
            label: replacesInPlace ? 'Reinstall / replace existing copy' : 'Install standalone copy',
            hint: replacesInPlace
              ? `${standaloneInstall.label} (replaces existing)`
              : pathInfo.bundledPrecedesStandalone
                ? `${standaloneInstall.label} (PATH note)`
                : standaloneInstall.label,
            run: () => {
              const termCols =
                Number.isFinite(process.stdout?.columns) && process.stdout.columns > 0
                  ? process.stdout.columns
                  : 80;
              const confirmBoxW = Math.min(Math.max(54, termCols - 10), 78);
              const confirmWrapW = Math.max(24, confirmBoxW - 4);
              const noteStyle = pathInfo.bundledPrecedesStandalone || replacesInPlace ? theme.warn : theme.subtle;
              const wrappedNoteLines = wrapText(sanitizeText(pathInfo.note), confirmWrapW).map((line) => noteStyle(line));
              const confirmLines = [
                `Utility: ${c.bold(theme.text(sanitizeText(item.name)))}`,
                `Command: ${theme.accent2(sanitizeText(standaloneInstall.label))}`,
                ...wrappedNoteLines,
              ];
              state.confirm = {
                title: replacesInPlace
                  ? `Reinstall / replace ${sanitizeText(item.name)}`
                  : `Install standalone ${sanitizeText(item.name)}`,
                lines: confirmLines,
                onConfirm: () =>
                  runInModal(
                    replacesInPlace ? `Reinstalling ${item.name}` : `Installing ${item.name}`,
                    async (onLine, signal) => {
                      const resolved = resolveStandaloneInstallerCommand(standaloneInstall.cmd);
                      if (!resolved.ok) {
                        onLine(resolved.error, true);
                        return { ok: false, code: -1, error: resolved.error };
                      }
                      return installDiscoverHarness(
                        {
                          ...item,
                          defaultInstall: {
                            ...standaloneInstall,
                            cmd: resolved.path,
                          },
                        },
                        onLine,
                        // Overwriting the active copy can migrate its config: the guard snapshots it.
                        { signal, env: resolved.env, cwd: resolved.cwd, replacesInPlace }
                      );
                    },
                    {
                      actionLabel: replacesInPlace ? `Reinstalling ${item.name}` : `Installing ${item.name}`,
                      commandLabel: standaloneInstall.label,
                      beforeVersion:
                        pathInfo.bundledPrecedesStandalone || pathInfo.uncertainDestination
                          ? null
                          : item.version || item.installedVersion || null,
                      versionTarget:
                        pathInfo.bundledPrecedesStandalone || pathInfo.uncertainDestination
                          ? null
                          : { kind: 'utility', id: item.id, name: item.name },
                    }
                  ),
              };
              render();
            },
          });
        }
      }
      if (!item.inPath && item.addToPathAction) {
        actions.push({
          label: IS_WIN ? 'Add to Windows User PATH' : 'Add to PATH',
          hint: item.addToPathAction.dir,
          run: () => confirmAddToPath(item),
        });
      }
      if (item.itemKind === 'skill' || item.itemKind === 'mcp' || item.itemKind === 'lsp') {
        const ecoPreviewItem = buildInstalledEcoPreviewItem(item);
        const skDup = item.itemKind === 'skill' ? resolveSkillDuplicateStatus(item) : null;
        const hasMultiCopies = item.itemKind === 'skill' && getMultiCopyEntries(ecoPreviewItem).length >= 2;
        actions.push({
          label:
            item.itemKind === 'skill' && (skDup === 'override' || hasMultiCopies)
              ? 'View diff / preview'
              : 'Preview config / file',
          hint: '[v] redacted',
          run: () => previewEcosystemItem(ecoPreviewItem),
        });
        if (skDup === 'override' && ecoPreviewItem.skill && typeof openSkillDriftModal === 'function') {
          actions.push({
            label: 'Resolve skill drift (link, copy or keep)',
            hint: 'confirm',
            run: () => openSkillDriftModal(ecoPreviewItem),
          });
        }
        if (item.itemKind === 'skill' && hasSkillDoctorDiagnostic(state, item)) {
          actions.push({
            label: 'Inspect in Doctor',
            hint: '[d] diagnostics',
            run: () => openSkillInDoctor(item),
          });
        }
      }
      if (item.activePath) {
        actions.push({
          label: 'Copy path',
          hint: item.activePath,
          run: () => {
            copyTextToClipboard(item.activePath, {
              onResult: (ok) => setNotice(ok ? 'ok' : 'warn', ok ? `Copied path for ${item.name}` : 'Clipboard unavailable'),
            });
          },
        });
      }
      if (item.homepage) {
        actions.push({
          label: 'Open homepage',
          hint: item.homepage,
          run: () => {
            if (openExternalTarget(item.homepage) !== false) {
              setNotice('info', `Opened ${item.homepage}`);
            }
            render();
          },
        });
      }
    } else if (tabId === 'installed') {
      title = item.name;
      subtitle = `${item.source || 'installed'} · v${item.installedVersion || '?'}`;
      if (item.health === 'needs-repair') {
        actions.push({
          label: 'Repair & verify',
          hint: item.repairAction?.label || 'repair',
          run: () =>
            runInModal(
              `Repairing ${item.name}`,
              (onLine, signal) => repairHostHarness(item, onLine, { runDoctorAfter: true, signal }),
              {
                actionLabel: `Repairing ${item.name}`,
                commandLabel: item.repairAction?.label || null,
                beforeVersion: item.installedVersion || null,
                versionTarget: { kind: 'harness', id: item.id, name: item.name },
              }
            ),
        });
      } else if (item.updateAction?.cmd) {
        actions.push({
          label: 'Update harness',
          hint: item.updateAction.label,
          run: () =>
            runInModal(`Updating ${item.name}`, (onLine, signal) => updateHostHarness(item, onLine, { signal }), {
              actionLabel: `Updating ${item.name}`,
              commandLabel: item.updateAction.label,
              beforeVersion: item.installedVersion || null,
              allowScriptsPrefix: item.updateAction?.cwd || item.packageDir || null,
              versionTarget: { kind: 'harness', id: item.id, name: item.name },
            }),
        });
      }
      if (item.duplicates?.length) {
        actions.push({
          label: `Fix duplicates (${item.duplicates.length + 1} copies)`,
          hint: 'pick copy to keep',
          run: () => openDedupePicker(item),
        });
      }
      if (!item.inPath && item.addToPathAction) {
        actions.push({
          label: IS_WIN ? 'Add to Windows User PATH' : 'Add to PATH',
          hint: item.addToPathAction.dir,
          run: () => confirmAddToPath(item),
        });
      }
      if (item.archMismatch && item.fixArchAction?.cmd) {
        actions.push({
          label: item.fixArchAction.available
            ? `Reinstall native ${item.hostArch} build`
            : `Check upstream for native ${item.hostArch}`,
          hint: item.fixArchAction.label,
          run: () => confirmFixArch(item),
        });
      }
      if (item.doctorAction) {
        actions.push({
          label: 'Run native doctor',
          hint: item.doctorAction.label,
          run: () =>
            runInModal(`Running ${item.doctorAction.label}`, (onLine, signal) => runNativeDoctor(item, onLine, { signal }), {
              invalidates: false,
            }),
        });
      }
      actions.push({
        label: 'Preview release notes / changelog',
        hint: '[v]',
        run: () => openReleaseNotesModal(item),
      });
      actions.push({
        label: 'Browse recent sessions',
        hint: 'resume in new tab',
        run: () => openSessionsMenu(item),
      });
      if (hasPrunableHarnessCache(item)) {
        const ascii = getIconMode() === 'ascii';
        const isUnscanned = Boolean(item.diskFootprintUnscanned || item.cacheBytes === null);
        const cacheLabel = isUnscanned
          ? 'unscanned'
          : formatDiskFootprint(item.cacheBytes || 0, {
              capped: Boolean(item.diskFootprintCapped),
              ascii,
            });
        actions.push({
          label: `Clear cache (${cacheLabel})`,
          hint: `${item.cacheDirs.length} cache dir(s)`,
          run: () => confirmPruneHarnessCache(item),
        });
      }
      actions.push({
        label: item.pinnedVersion
          ? `Unpin version (currently v${item.pinnedVersion})`
          : `Pin current version (v${item.installedVersion || '?'})`,
        hint: 'config.json',
        run: async () => {
          const curCfg = loadConfig();
          const pins = { ...curCfg.pinnedVersions };
          let msg;
          if (item.pinnedVersion) {
            delete pins[item.id];
            msg = `Unpinned ${item.name}`;
          } else {
            pins[item.id] = item.installedVersion || 'current';
            msg = `Pinned ${item.name} at v${pins[item.id]}`;
          }
          const res = persistConfig({ pinnedVersions: pins });
          if (res?.ok) {
            state.statusMessage = msg;
            await refreshAll(false);
          } else {
            render();
          }
        },
      });
      if (state.detectDesktopApps && item.desktopApp?.launchAction) {
        actions.push({
          label: `Launch ${item.desktopApp.name}`,
          hint: `v${item.desktopApp.version || '?'}`,
          run: () => {
            const res = launchDesktopApp(item.desktopApp);
            state.statusMessage = res.ok ? `Launched ${item.desktopApp.name}` : `Launch failed: ${res.error}`;
            render();
          },
        });
      }
      if (item.activePath) {
        actions.push({
          label: 'Copy binary path',
          hint: 'clipboard',
          run: () => {
            copyTextToClipboard(item.activePath, {
              onResult: (ok) => {
                state.statusMessage = ok ? `Copied path for ${item.name}` : 'Clipboard unavailable';
              },
            });
          },
        });
        actions.push({
          label: IS_WIN ? 'Open folder in Explorer' : 'Open folder',
          hint: path.dirname(item.activePath),
          run: () => {
            if (openExternalTarget(item.activePath, true) !== false) setNotice('info', `Opened folder for ${item.name}`);
            else setNotice('warn', `Could not open folder for ${item.name}`);
            render();
          },
        });
      }
      if (!state.detectDesktopApps) {
        actions.push({
          label: 'Show companion desktop apps',
          hint: 'toggle [a]',
          run: () => toggleDesktopDetection(),
        });
      }
    } else if (tabId === 'discover') {
      title = item.name;
      subtitle = `${item.vendor} · ${item.category}`;
      if (item.defaultInstall?.cmd) {
        actions.push({
          label: 'Install harness',
          hint: item.defaultInstall.label,
          run: () => {
            if (typeof confirmInstallDiscoverItem === 'function') {
              confirmInstallDiscoverItem(item);
              return;
            }
            state.confirm = {
              title: `Install ${item.name}`,
              lines: [
                `Harness: ${c.bold(theme.text(item.name))} (${item.vendor})`,
                `Command: ${theme.accent2(item.defaultInstall.label)}`,
              ],
              onConfirm: () => {
                const discoverKind = item.discoverKind || item.itemKind || 'harness';
                const versionTarget =
                  discoverKind === 'utility'
                    ? { kind: 'utility', id: item.id, name: item.name }
                    : discoverKind === 'harness' || discoverKind === 'cli' || discoverKind === 'tui'
                      ? { kind: 'harness', id: item.id, name: item.name }
                      : null;
                return runInModal(
                  `Installing ${item.name}`,
                  (onLine, signal) => installDiscoverHarness(item, onLine, { signal }),
                  {
                    actionLabel: `Installing ${item.name}`,
                    commandLabel: item.defaultInstall?.label || null,
                    beforeVersion: versionTarget ? item.installedVersion || item.version || null : null,
                    versionTarget,
                  }
                );
              },
            };
            render();
          },
        });
      }
      const wslCmd = IS_WIN && state.wslInfo?.distros?.length > 0 ? getDiscoverWslInstallCmd(item) : null;
      if (wslCmd) {
        const distros = state.wslInfo.distros;
        const preferred = distros.find((d) => d.state === 'Running') || distros.find((d) => d.isDefault) || distros[0];
        const ordered = [preferred, ...distros.filter((d) => d !== preferred)].slice(0, 3);
        for (const d of ordered) {
          actions.push({
            label: `Install into WSL (${d.name})`,
            hint: wslCmd,
            run: () => confirmInstallDiscoverInWsl(item, d.name),
          });
        }
      }
      if (item.defaultInstall?.label) {
        actions.push({
          label: 'Copy install command',
          hint: 'clipboard',
          run: () => {
            copyTextToClipboard(item.defaultInstall.label, {
              onResult: (ok) => {
                state.statusMessage = ok ? `Copied install command for ${item.name}` : 'Clipboard unavailable';
              },
            });
          },
        });
      }
      if (item.homepage) {
        actions.push({
          label: 'Open homepage in browser',
          hint: item.homepage,
          run: () => {
            if (openExternalTarget(item.homepage) !== false) {
              state.statusMessage = `Opened ${item.homepage}`;
            }
            render();
          },
        });
      }
    } else if (tabId === 'doctor') {
      title = item.title;
      subtitle = item.detail || item.kind;
      if (item.kind === 'config-syntax' && item.path) {
        if (isFixableWinTomlBackslashItem(item)) {
          actions.push({
            label: 'Escape Windows backslashes in TOML (diff preview)',
            hint: '[f] confirm',
            run: () => confirmApplyDoctorItemFix(item),
          });
        }
        actions.push({
          label: 'Preview config summary (redacted)',
          hint: '[v]',
          run: () =>
            typeof previewDoctorItem === 'function'
              ? previewDoctorItem(item)
              : previewEcosystemItem({ kind: 'config', name: item.title, path: item.path }),
        });
        actions.push({
          label: 'Open config file location',
          hint: `[o] ${path.basename(item.path)}`,
          run: () => {
            openExternalTarget(item.path, true);
            setNotice('info', `Opened ${path.basename(item.path)}`);
            render();
          },
        });
      }
      if (item.kind === 'auth-perms' && item.path) {
        actions.push({
          label: 'Restrict permissions to 600 (chmod 0600)',
          hint: '[f] safe-auto',
          run: () => confirmApplyDoctorItemFix(item),
        });
      }
      if (item.kind === 'hook-crlf' && item.path) {
        actions.push({
          label: 'Normalize CRLF line endings to LF',
          hint: '[f] safe-auto',
          run: () => confirmApplyDoctorItemFix(item),
        });
      }
      if (item.kind === 'path-hygiene' && (item.hygieneKind === 'dead' || item.hygieneKind === 'duplicates')) {
        actions.push({
          label: 'Clean dead & duplicate User PATH entries',
          hint: '[f] safe-auto',
          run: () => confirmApplyDoctorItemFix(item),
        });
      }
      if (item.kind === 'mcp-windows' && item.path) {
        actions.push({
          label: 'Auto-fix Windows MCP command (diff preview)',
          hint: '[f] confirm',
          run: () => confirmApplyDoctorItemFix(item),
        });
        actions.push({
          label: 'Preview MCP config (redacted)',
          hint: '[v]',
          run: () => previewEcosystemItem({ kind: 'mcp', name: item.title, path: item.path, mcp: item.mcp }),
        });
        actions.push({
          label: 'Open MCP config location',
          hint: `[o] ${path.basename(item.path)}`,
          run: () => {
            openExternalTarget(item.path, true);
            setNotice('info', `Opened ${path.basename(item.path)}`);
            render();
          },
        });
      }
      if (item.duplicateParagraph) {
        const dp = item.duplicateParagraph;
        const names = dp.files.map((f) => path.basename(f));
        actions.push({
          label: 'Deduplicate paragraph (diff preview)',
          hint: '[f] confirm',
          run: () => confirmApplyDoctorItemFix(item),
        });
        if (dp.scopes.includes('global') && dp.scopes.some((s) => s !== 'global')) {
          actions.push({
            label: 'Deduplicate: strip the project copy, keep global',
            hint: 'confirm',
            run: () => confirmApplyDoctorItemFix(item, { dupStrip: 'project' }),
          });
        }
        if (dp.files.length > 1 && dp.scopes.every((s) => s === 'global')) {
          actions.push({
            label: 'Consolidate identical global files with a symlink',
            hint: 'confirm',
            run: () => confirmApplyDoctorItemFix(item, { dupMode: 'symlink' }),
          });
        }
        if (names.includes('CLAUDE.md') && names.includes('AGENTS.md')) {
          actions.push({
            label: 'Delete redundant CLAUDE.md (Claude reads AGENTS.md)',
            hint: 'confirm',
            run: () =>
              confirmApplyDoctorItemFix(item, {
                dupMode: 'delete-claude',
                claudeVersion: state.harnesses?.find((h) => h.id === 'claude')?.installedVersion || null,
              }),
          });
        }
        if (item.path) {
          actions.push({
            label: 'Preview instruction file',
            hint: '[v]',
            run: () => previewEcosystemItem({ kind: 'rules', name: item.title, path: item.path }),
          });
        }
      }
      if (item.kind === 'skill-override' && item.skill && typeof openSkillDriftModal === 'function') {
        actions.push({
          label: 'Resolve skill drift (link, copy or keep)',
          hint: '[f]',
          run: () => openSkillDriftModal(item),
        });
      }
      if (item.kind === 'skill-duplicate' && item.skill) {
        actions.push({
          label: 'Convert duplicate copy to symlink/junction (preserve multi-harness)',
          hint: '[f] confirm',
          run: () => confirmApplyDoctorItemFix(item, { skillMode: 'symlink' }),
        });
        actions.push({
          label: 'Remove duplicate skill copy (with backup)',
          hint: 'confirm',
          run: () => confirmApplyDoctorItemFix(item, { skillMode: 'remove' }),
        });
        if (item.path) {
          actions.push({
            label: 'Preview SKILL.md',
            hint: '[v]',
            run: () => previewEcosystemItem({ kind: 'skill', name: item.skill.name || item.title, path: item.path, skill: item.skill }),
          });
        }
      }
      if (item.kind === 'state-bloat') {
        if (isItemAutoFixable(item)) {
          actions.push({
            label: 'Prune aged files (retention preview + confirm)',
            hint: '[f] confirm',
            run: () => confirmApplyDoctorItemFix(item),
          });
        }
        if (item.path) {
          actions.push({
            label: IS_WIN ? 'Open state folder in Explorer' : 'Open state folder',
            hint: '[o]',
            run: () => {
              openExternalTarget(item.path, true);
              setNotice('info', `Opened ${path.basename(item.path)}`);
              render();
            },
          });
        }
      }
      if (item.kind === 'hm-shadowed') {
        actions.push({
          label: 'Choose hm install to keep & remove shadowed copies',
          hint: '[f] confirm',
          run: () => confirmApplyDoctorItemFix(item),
        });
        if (item.path) {
          actions.push({
            label: IS_WIN ? 'Open active hm folder in Explorer' : 'Open active hm folder',
            hint: '[o]',
            run: () => {
              openExternalTarget(item.path, true);
              setNotice('info', `Opened ${path.basename(item.path)}`);
              render();
            },
          });
        }
      }
      if (item.kind === 'npm-allow-scripts' && item.npmAllowScripts) {
        if (item.npmAllowScripts.canAutoFix !== false) {
          actions.push({
            label: 'Approve allowScripts policy (preview + confirm)',
            hint: '[f] confirm',
            run: () => confirmApplyDoctorItemFix(item),
          });
        }
        if (item.path) {
          actions.push({
            label: 'Open wrapper package.json',
            hint: `[o] ${path.basename(item.path)}`,
            run: () => {
              openExternalTarget(item.path, true);
              setNotice('info', `Opened ${path.basename(item.path)}`);
              render();
            },
          });
        }
      }
      if ((item.kind === 'node-eol' || item.kind === 'node-outdated') && item.nodeRuntime?.upgrade?.auto) {
        actions.push({
          label: `Upgrade Node.js with ${item.nodeRuntime.manager?.label || 'its manager'} (preview + confirm)`,
          hint: '[f] confirm',
          run: () => confirmApplyDoctorItemFix(item),
        });
      }
      if (item.kind === 'toolchain') {
        actions.push({
          label: `Install ${item.toolchain?.name || 'toolchain'} (preview + confirm)`,
          hint: '[f] confirm',
          run: () => confirmApplyDoctorItemFix(item),
        });
        actions.push({
          label: 'Find in Discover',
          hint: '[i]',
          run: () => jumpToDiscoverForInstall('utility', item.discoverQuery || item.toolchain?.name || ''),
        });
      }
      if (item.kind === 'mcp-broken') {
        if (item.path) {
          actions.push({
            label: 'Preview MCP config (redacted)',
            hint: '[v]',
            run: () => previewEcosystemItem({ kind: 'mcp', name: item.title, path: item.path, mcp: item.mcp }),
          });
          actions.push({
            label: 'Open MCP config location',
            hint: `[o] ${path.basename(item.path)}`,
            run: () => {
              openExternalTarget(item.path, true);
              setNotice('info', `Opened ${path.basename(item.path)}`);
              render();
            },
          });
        }
        actions.push({
          label: 'Find MCP server in Discover',
          hint: '[i]',
          run: () => jumpToDiscoverForInstall('mcp', item.discoverQuery || item.mcp?.name || ''),
        });
      }
      if (item.kind === 'lsp-broken') {
        actions.push({
          label: 'Install missing LSP (preview + confirm)',
          hint: '[f] confirm',
          run: () => confirmApplyDoctorItemFix(item),
        });
        actions.push({
          label: 'Install missing LSP in Discover',
          hint: '[i]',
          run: () => jumpToDiscoverForInstall('lsp', item.discoverQuery || item.lsp?.command || item.lsp?.name || ''),
        });
        const lspConfigPath = item.lsp?.configPath || item.configPath || null;
        if (lspConfigPath) {
          actions.push({
            label: 'Preview LSP config summary',
            hint: '[v]',
            run: () => previewEcosystemItem({ kind: 'lsp', name: item.title, path: lspConfigPath, lsp: item.lsp }),
          });
        }
        if (item.path) {
          actions.push({
            label: 'Open LSP config location',
            hint: `[o] ${path.basename(item.path)}`,
            run: () => {
              openExternalTarget(item.path, true);
              setNotice('info', `Opened ${path.basename(item.path)}`);
              render();
            },
          });
        }
      }
      if (item.kind === 'lsp-off-path') {
        if (item.addPathDir) {
          actions.push({
            label: 'Add LSP binary directory to User PATH',
            hint: `[p] ${item.addPathDir}`,
            run: () => confirmAddDirToPath(item.addPathDir, item.lsp?.name || item.title),
          });
        }
        actions.push({
          label: 'View in Discover (LSP)',
          hint: '[i]',
          run: () => jumpToDiscoverForInstall('lsp', item.discoverQuery || item.lsp?.command || item.lsp?.name || ''),
        });
      }
      if (item.kind === 'repair' && item.harness) {
        actions.push({
          label: 'Repair & verify',
          hint: item.harness.repairAction?.label || 'repair',
          run: () =>
            runInModal(
              `Repairing ${item.harness.name}`,
              (onLine, signal) => repairHostHarness(item.harness, onLine, { runDoctorAfter: true, signal }),
              {
                actionLabel: `Repairing ${item.harness.name}`,
                commandLabel: item.harness.repairAction?.label || null,
                beforeVersion: item.harness.installedVersion || null,
                versionTarget: { kind: 'harness', id: item.harness.id, name: item.harness.name },
              }
            ),
        });
      }
      if ((item.kind === 'path' || item.kind === 'not-in-path') && (item.harness || item.addPathDir)) {
        actions.push({
          label: 'Add directory to User PATH',
          hint: `[p] ${item.addPathDir || item.harness?.activeDir || ''}`,
          run: () =>
            item.harness?.addToPathAction
              ? confirmAddToPath(item.harness)
              : confirmAddDirToPath(item.addPathDir, item.title),
        });
      }
      if ((item.kind === 'arch' || item.kind === 'arch-mismatch') && item.harness?.fixArchAction?.cmd) {
        actions.push({
          label: item.harness.fixArchAction.available
            ? `Reinstall native ${item.harness.hostArch} build`
            : `Check upstream for native ${item.harness.hostArch}`,
          hint: item.harness.fixArchAction.label,
          run: () => confirmFixArch(item.harness),
        });
      }
      if (item.kind === 'cache-bloat' && item.harness && item.pruneTarget?.canPrune) {
        const ascii = getIconMode() === 'ascii';
        const isUnscanned = Boolean(item.footprintUnscanned || item.harness.diskFootprintUnscanned);
        const sizeLabel = isUnscanned
          ? 'unscanned'
          : formatDiskFootprint(item.sizeBytes || 0, {
              capped: Boolean(item.footprintCapped || item.harness.diskFootprintCapped),
              ascii,
            });
        actions.push({
          label: `Prune harness cache (${sizeLabel})`,
          hint: '[f] / [K]',
          run: () => confirmApplyDoctorItemFix(item),
        });
      } else if (item.kind === 'cache-bloat' && item.path) {
        actions.push({
          label: IS_WIN ? 'Open data folder in Explorer' : 'Open data folder',
          hint: '[o]',
          run: () => {
            openExternalTarget(item.path, true);
            setNotice('info', `Opened ${path.basename(item.path)}`);
            render();
          },
        });
      }
      if (
        item.kind === 'stale-lock' &&
        (item.removeLockTarget?.path || item.path) &&
        validateSafeStaleLockPath(item.removeLockTarget?.path || item.path, item.harness).ok
      ) {
        actions.push({
          label: 'Remove stale lockfile',
          hint: '[f] confirm',
          run: () => confirmRemoveStaleLock(item),
        });
      }
      if (item.kind === 'duplicate' && item.harness) {
        actions.push({
          label: 'Choose which copy to keep (Dedupe Picker)',
          hint: `${item.harness.duplicates.length + 1} copies`,
          run: () => openDedupePicker(item.harness),
        });
        if (item.duplicate?.removeAction) {
          actions.push({
            label: 'Remove this duplicate copy',
            hint: item.duplicate.removeAction.label,
            run: () => {
              const dup = item.duplicate;
              state.confirm = {
                title: `Remove duplicate ${item.harness.name}`,
                destructive: true,
                selected: 1,
                lines: [
                  `Kept:    ${theme.ok(item.harness.source)} (${item.harness.activePath})`,
                  `Remove:  ${theme.warn(dup.source)} (${dup.sizeBytes ? formatBytes(dup.sizeBytes) : dup.path})`,
                  `Action:  ${theme.accent2(dup.removeAction.label)}`,
                ],
                onConfirm: () =>
                  runInModal(`Removing duplicate ${item.harness.name}`, (onLine, signal) =>
                    runDedupeRemovalPlan([dup], {
                      onLine,
                      signal,
                      showHeaders: false,
                      removeAction: (a, log, o) => removeInstallAction(a, log, { ...o, harnessId: item.harness.id, keptPath: item.harness.activePath }),
                    })
                  ),
              };
              render();
            },
          });
        }
      }
      if (item.harness?.doctorAction) {
        actions.push({
          label: 'Run native doctor',
          hint: item.harness.doctorAction.label,
          run: () =>
            runInModal(`Running ${item.harness.doctorAction.label}`, (onLine, signal) =>
              runNativeDoctor(item.harness, onLine, { signal }),
              { invalidates: false }
            ),
        });
      }
      if (item.kind === 'artifact' && item.artifact) {
        actions.push({
          label: 'Delete this artifact',
          hint: formatBytes(item.artifact.sizeBytes),
          run: () => {
            const art = item.artifact;
            state.confirm = {
              title: `Clean ${art.name}`,
              destructive: true,
              selected: 1,
              lines: [`Path: ${theme.muted(art.path)}`, `Size: ${theme.warn(formatBytes(art.sizeBytes))}`],
              onConfirm: async () => {
                // A progress modal: input is blocked while it runs and Esc cancels (#544).
                await runArtifactCleanupModal(runInModal, cleanLeftoverArtifacts, `Deleting ${art.name}`, [art], {
                  includeDirs: true,
                });
              },
            };
            render();
          },
        });
      }
      if (
        item.path &&
        TIER3_FILE_BACKED_PREVIEW_KINDS.has(item.kind) &&
        item.kind !== 'config-syntax' &&
        item.kind !== 'mcp-broken'
      ) {
        actions.push({
          label: item.kind === 'skill-override' ? 'Preview / diff skill override (redacted)' : 'Preview file (redacted)',
          hint: '[v]',
          run: () =>
            typeof previewDoctorItem === 'function'
              ? previewDoctorItem(item)
              : previewEcosystemItem({ kind: 'config', name: item.title, path: item.path }),
        });
        actions.push({
          label: 'Open config file location',
          hint: `[o] ${path.basename(item.path)}`,
          run: () => {
            openExternalTarget(item.path, true);
            setNotice('info', `Opened ${path.basename(item.path)}`);
            render();
          },
        });
      }
      if (typeof askAgentForDoctorItem === 'function') {
        actions.push({
          label: 'Ask Agent (redacted troubleshooting handoff)',
          hint: '[a]',
          run: () => askAgentForDoctorItem(item),
        });
      }
      const copyTarget = item.path || item.duplicate?.path || item.artifact?.path || item.harness?.activePath;
      if (copyTarget) {
        actions.push({
          label: 'Copy path',
          hint: 'clipboard',
          run: () => {
            copyTextToClipboard(copyTarget, {
              onResult: (ok) => {
                state.statusMessage = ok ? 'Copied path to clipboard' : 'Clipboard unavailable';
              },
            });
          },
        });
      }
      if (getBatchNativeDoctorTargets(state.harnesses).length > 0) {
        actions.push({
          label: 'Run all installed native doctors',
          hint: '[B]',
          run: () => runBatchNativeDoctors(),
        });
      }
      actions.push({
        label: 'Copy redacted Doctor report',
        hint: '[c] Markdown',
        run: () => copyRedactedDoctorReport(),
      });
      if (typeof openBackupsModal === 'function') {
        actions.push({
          label: 'Backups & Restore',
          hint: 'snapshots',
          run: () => openBackupsModal(),
        });
      }
    }

    const uninstallAction = tabId === 'installed' || tabId === 'discover' ? buildUninstallAction(item) : null;
    if (uninstallAction) actions.push(uninstallAction);
    if (actions.length === 0) return;
    const refreshAction = buildRefreshAction(item, tabId);
    if (refreshAction) actions.push(refreshAction);
    if (typeof openBugReportModal === 'function') {
      actions.push({
        label: 'Report issue / Send diagnostics',
        hint: '[!] GitHub',
        run: () =>
          openBugReportModal(
            tabId === 'doctor'
              ? {
                  contextKind: 'doctor',
                  item,
                  doctorDiagnostics: state.doctorDiagnostics,
                  includeDiagnostics: true,
                }
              : {
                  contextKind: 'item',
                  item,
                  tabId,
                  includeDiagnostics: true,
                }
          ),
      });
    }
    state.actionMenu = { title, subtitle, actions, selected: 0 };
    render();
  }

  async function confirmDedupeSelection(pk) {
    const keep = pk.copies[pk.selected];
    if (pk?.kind === 'hm-shadowed') {
      state.picker = null;
      await confirmApplyDoctorItemFix(pk.item, { keepIndex: keep?.index ?? pk.selected + 1 });
      return;
    }
    const toRemove = pk.copies.filter((_, i) => i !== pk.selected);
    const hName = pk.harness.name;
    const harnessId = pk.harness.id;
    state.picker = null;
    state.confirm = {
      title: `Deduplicate ${hName}`,
      destructive: true,
      selected: 1,
      lines: [
        `KEEP:   ${theme.ok(keep.source)} (${keep.path})`,
        '',
        ...toRemove.map(
          (r) =>
            `REMOVE: ${theme.warn(r.source)} → ${theme.accent2(r.removeAction?.label || 'Manual')}`
        ),
      ],
      onConfirm: async () => {
        await runInModal(`Deduplicating ${hName}`, (onLine, signal) =>
          runDedupeRemovalPlan(toRemove, {
            onLine,
            signal,
            // One pre-change snapshot for every copy removed here.
            mutationBatch: { harnessIds: [harnessId], result: null },
            removeAction: (a, log, o) => removeInstallAction(a, log, { ...o, harnessId, keptPath: keep?.path }),
          })
        );
      },
    };
    render();
  }

  return {
    openEcosystemItemTarget,
    openActionMenu,
    confirmDedupeSelection,
  };
}
