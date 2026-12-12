import path from 'node:path';
import readline from 'node:readline';
import { setMaxListeners } from 'node:events';
import { PassThrough } from 'node:stream';
import { IS_WIN, copyToClipboardAsync, getConfigDir, openExternalTarget } from './platform.js';
import { hasCacheWipeOccurred, readCacheWipeMarker } from './fs-safe.js';
import { withDerivedFrame } from './tui/derived.js';
import { createRenderCoalescer } from './tui/coalesce.js';
import {
  BRACKETED_PASTE_ON,
  createInputDemuxer,
  createJobControlSuspender,
  isSuspendKey,
  installTerminalSafetyHooks,
} from './tui/input.js';
import { formatSkillVersionTag, resolveSkillDuplicateStatus } from './tui/ecosystem.js';
import {
  loadBundledWhatsNew,
  determineWelcomeMode,
  createWelcomeModalState,
} from './tui/welcome.js';
import { handleCommandPalettePaste, buildCommandPaletteItems, filterPaletteItems } from './tui/palette.js';
import { getPasteShortcutLabel, buildSafeHandoffEnv } from './tui/troubleshoot.js';
import {
  buildDiagnosticBundleFromState,
  resolveDiagnosticScope,
  nextDiagnosticScope,
  DIAGNOSTIC_SCOPE_LABELS,
} from './diagnostics.js';
import { loadInventoryCache, saveInventoryCache, invalidateInventoryCache } from './inventory-cache.js';
import { getEffectiveCatalog } from './catalog.js';
import { getAppVersion } from './app-version.js';
import { isDumbTerminal, DUMB_TERMINAL_FALLBACK_HINT } from './runtime-lifecycle.js';
import {
  SPINNER_CYCLE,
  getUiGlyphs,
  sanitizeText,
  setIconMode,
  setTheme,
  resolveThemeSelection,
  getTheme,
  listThemes,
  isCiEnv,
  shouldEmitTerminalOsc,
  shouldEmitOscProgress,
  getOscProgressOverrideReason,
  setOscProgressEnabled,
  clearOscProgress,
  resolveStreamColorPolicy,
  setColorPolicy,
  getColorPolicyOverrideReason,
  formatOscTitle,
  OSC_PROGRESS_CLEAR,
  OSC_TITLE_SAVE,
  stripAnsi,
} from './ansi.js';
import {
  setConfigNetworkTimeoutMs,
  getNetworkTimeoutOverrideReason,
  setConfigOfflineMode,
  getOfflineOverrideReason,
  isOfflineMode,
  setConfigUseGithubToken,
  getGithubAuthOverrideReason,
} from './net.js';
import { scanHostHarnesses, scanHostHarnessesFast } from './scanner.js';
import {
  buildDiscoverCatalog,
  detectMissingInstallPrerequisite,
  resolveCatalogUtilityInstallAction,
  resolveInstalledPrerequisiteTarget,
} from './discover.js';
import {
  scanInstalledUtilitiesAsync,
  checkUtilityLatestVersions,
  resolveInstallItemOutsideCheckout,
} from './utilities.js';
import { refreshRemoteRegistry } from './registry.js';
import { checkLatestVersions, fetchReleaseNotes, hydrateHarnessesFromVersionCache } from './versions.js';
import {
  listWslDistros,
  scanWslDistro,
  loadWslCache,
  terminateWslDistro,
  shutdownWsl,
} from './wsl.js';
import {
  configFileExists,
  loadConfig,
  saveConfig,
  saveConfigSafe,
  replaceConfigSafe,
  resolveEffectiveUi,
  ensureEnvironmentId,
} from './config.js';
import { assertRemoteControlEnabled, deleteRemoteEnv, isRemoteControlEnvOn, readRemoteControlConfig } from './remote/policy.js';
import { resolveIconMode, getIconEnvOverride } from './fonts.js';
import { scanDesktopApps, attachDesktopApps, launchDesktopApp } from './desktop.js';
import { scanRunningProcesses, attachProcessInfo } from './processes.js';
import {
  detectActiveMux,
  openSplitHandoff,
  launchInMux,
  listLiveMuxPanes,
  focusMuxPane,
  peekMuxPane,
  joinProcessesWithMuxPanes,
  shouldUseSplitHandoff,
} from './mux/index.js';
import { scanEcosystemAsync } from './ecosystem.js';
import {
  ALL_TABS,
  TABS,
  TAB_FILTERS,
  TAB_SORTS,
  getCanonicalTabIndex,
  getEffectiveUi,
  getVisibleTabs,
  getTabId,
  getSelectedSlot,
  createAsyncRequestTracker,
  createLatestSerialRunner,
  createInitialTuiState,
  itemKey,
  recordNoticeEntry,
  isBatchSelectableItem,
  toggleBatchSelectItem,
  clearBatchSelection,
  buildScopedUpdateAllConfirm,
  summarizeManualRefreshNotice,
  hydrateStateFromInventoryCache,
  harnessRowSignature,
  patchInventoryBucket,
  markInventoryBucketStreamed,
  markBucketFresh,
  oldestLatestCheckedAt,
  resolveRefreshTarget,
  verifyNoSymlinkedAncestors,
  getTopActiveModal,
  dismissActiveModal,
  isTerminalTooSmall,
  redactUrlsInNoticeText,
  applyConfigPinsAndIgnores,
  mergeSelfUpdate,
  MODAL_PRECEDENCE,
} from './tui/state.js';
import {
  getInstalledList,
  resolveSkillCopyVersionInfo,
  getInstalledUnifiedList,
  getDiscoverList,
  getDiscoverWslInstallCmd,
  getDoctorItems,
  getWslFlatRows,
  getDesktopList,
  getEcosystemRows,
  getSelectedBatchItems,
  getScopedUpdateTargets,
  toggleBatchSelectVisibleOutdated,
  getListForTab,
  syncSelectionForState,
} from './tui/lists.js';
import { createMutationGate, guardMutationServices, getInputSource, runWithInputSource } from './remote/capability.js';
import {
  appendLogModalLine,
  finalizeLogModalLines,
  normalizeModalVersion,
} from './tui/modals.js';
import {
  buildTerminalRestoreSequence,
  buildFrameDiffPayload,
  buildRedactedModalText,
  buildDetailPopupPlainText,
  buildTerminalTabTitle,
  buildTerminalProgressSequence,
  renderFrame,
} from './tui/render.js';
import { formatSafeAgentName, createTuiActions, inferTuiActivity, recordTuiActivity } from './tui/actions.js';
import { createActionMenuController } from './tui/action-menu.js';
import { createSkillUpdateWatcher } from './tui/skill-update-drift.js';
import { createMouseHandler } from './tui/mouse.js';
import { createKeypressHandler } from './tui/keypress.js';

let cachedAutoBackupModule = null;
let autoBackupModulePromise = null;
function loadAutoBackupModule() {
  if (!autoBackupModulePromise) {
    autoBackupModulePromise = import('./auto-backup.js').then((mod) => (cachedAutoBackupModule = mod));
  }
  return autoBackupModulePromise;
}
let guardedMutatorsPromise = null;
function loadGuardedMutators() {
  if (!guardedMutatorsPromise) {
    guardedMutatorsPromise = Promise.all([loadAutoBackupModule(), loadUpdaterModule(), loadSelfUpdateModule()]).then(
      ([auto, updater, selfUpdate]) => auto.createGuardedMutators(updater, selfUpdate)
    );
  }
  return guardedMutatorsPromise;
}
/** Aborted when a TUI session exits, so a mutation still waiting on its backup never runs. */
let mutationExit = new AbortController();
function cancelPendingMutations() {
  mutationExit.abort();
  mutationExit = new AbortController();
}
/** Call a guarded mutator with `opts` (argument `optsIndex`) also cancelled by TUI exit. */
function callGuarded(name, optsIndex, args) {
  const exit = mutationExit.signal; // read now: loading may outlast the session
  return loadGuardedMutators().then((m) => {
    const opts = args[optsIndex] || {};
    const signal = opts.signal ? anySignal(opts.signal, exit) : exit;
    if (signal.aborted) {
      return { ok: false, cancelled: true, code: 130, error: 'Cancelled', removedCount: 0, freedBytes: 0, errors: [] };
    }
    const next = [...args];
    next[optsIndex] = { ...opts, signal };
    return m[name](...next);
  });
}
function anySignal(a, b) {
  const both = new AbortController();
  for (const signal of [a, b]) {
    if (signal.aborted) both.abort(signal.reason);
    else signal.addEventListener('abort', () => both.abort(signal.reason), { once: true });
  }
  return both.signal;
}
let sessionSnapshot = null;
/**
 * Synchronous once the module is loaded, so it lands before the config write. Before that it returns
 * the load promise and the caller saves after it resolves.
 */
function snapshotSettingsSession(session) {
  if (!session) return null;
  if (!cachedAutoBackupModule) return loadAutoBackupModule();
  sessionSnapshot ||= cachedAutoBackupModule.createSessionSnapshot();
  return sessionSnapshot(session);
}
function injectsConfigIo(services) {
  return ['loadConfig', 'saveConfig', 'saveConfigSafe', 'replaceConfigSafe'].some((n) => typeof services[n] === 'function');
}
let cachedBackupModule = null;
let backupModulePromise = null;
function loadBackupModule() {
  if (!backupModulePromise) {
    backupModulePromise = import('./backup.js').then((mod) => {
      cachedBackupModule = mod;
      return mod;
    });
  }
  return backupModulePromise;
}

let cachedDoctorWorkerModule = null;
let doctorWorkerModulePromise = null;
function loadDoctorWorkerModule() {
  if (!doctorWorkerModulePromise) {
    doctorWorkerModulePromise = import('./doctor-worker.js').then((mod) => {
      cachedDoctorWorkerModule = mod;
      return mod;
    });
  }
  return doctorWorkerModulePromise;
}

let cachedHandoffModule = null;
let handoffModulePromise = null;
function loadHandoffModule() {
  if (!handoffModulePromise) {
    handoffModulePromise = import('./tui/handoff.js').then((mod) => {
      cachedHandoffModule = mod;
      return mod;
    });
  }
  return handoffModulePromise;
}

let cachedBugReportModule = null;
let bugReportModulePromise = null;
function loadBugReportModule() {
  if (!bugReportModulePromise) {
    bugReportModulePromise = import('./tui/bug-report.js').then((mod) => {
      cachedBugReportModule = mod;
      return mod;
    });
  }
  return bugReportModulePromise;
}

let cachedSettingsModule = null;
let settingsModulePromise = null;
function loadSettingsModule() {
  if (!settingsModulePromise) {
    settingsModulePromise = import('./tui/settings.js').then((mod) => {
      cachedSettingsModule = mod;
      return mod;
    });
  }
  return settingsModulePromise;
}

let sessionsModulePromise = null;
function loadSessionsModule() {
  if (!sessionsModulePromise) {
    sessionsModulePromise = import('./sessions.js');
  }
  return sessionsModulePromise;
}

let updaterModulePromise = null;
function loadUpdaterModule() {
  if (!updaterModulePromise) {
    updaterModulePromise = import('./updater.js');
  }
  return updaterModulePromise;
}

let selfUpdateModulePromise = null;
function loadSelfUpdateModule() {
  if (!selfUpdateModulePromise) {
    selfUpdateModulePromise = import('./self-update.js');
  }
  return selfUpdateModulePromise;
}

export {
  createInputDemuxer,
  formatSkillVersionTag,
  resolveSkillDuplicateStatus,
  ALL_TABS,
  TABS,
  TAB_FILTERS,
  TAB_SORTS,
  getVisibleTabs,
  createAsyncRequestTracker,
  createLatestSerialRunner,
  createInitialTuiState,
  getInstalledList,
  resolveSkillCopyVersionInfo,
  getInstalledUnifiedList,
  getDiscoverList,
  getDiscoverWslInstallCmd,
  getDoctorItems,
  getWslFlatRows,
  getDesktopList,
  getEcosystemRows,
  recordNoticeEntry,
  isBatchSelectableItem,
  toggleBatchSelectItem,
  getSelectedBatchItems,
  clearBatchSelection,
  getScopedUpdateTargets,
  buildScopedUpdateAllConfirm,
  summarizeManualRefreshNotice,
  toggleBatchSelectVisibleOutdated,
  verifyNoSymlinkedAncestors,
  getListForTab,
  syncSelectionForState,
  dismissActiveModal,
  buildTerminalRestoreSequence,
  buildFrameDiffPayload,
  buildRedactedModalText,
  buildDetailPopupPlainText,
  buildTerminalTabTitle,
  buildTerminalProgressSequence,
  renderFrame,
};

const DEFAULT_TUI_SERVICES = Object.freeze({
  configFileExists,
  loadConfig,
  saveConfig,
  saveConfigSafe,
  replaceConfigSafe,
  loadWslCache,
  resolveIconMode,
  attachDiskFootprints: (...args) => loadSessionsModule().then((m) => m.attachDiskFootprintsAsync(...args)),
  scanHostHarnessesFast,
  scanHostHarnesses,
  listWslDistros,
  scanWslDistro,
  scanDesktopApps,
  scanRunningProcesses,
  scanInstalledUtilitiesAsync,
  scanEcosystem: scanEcosystemAsync,
  runDoctorDiagnostics: (...args) => loadDoctorWorkerModule().then((m) => m.runDoctorDiagnosticsAsync(...args)),
  checkLatestVersions,
  checkUtilityLatestVersions,
  checkSelfUpdate: (...args) => loadSelfUpdateModule().then((m) => m.checkSelfUpdate(...args)),
  checkHmSelfInstalls: async (opts) => {
    const m = await import('./doctor/path-check.js');
    const found = await m.checkHmSelfInstalls(opts);
    return found && !m.isPathCheckSilenced(found.fingerprint, { configDir: opts?.env?.HM_CONFIG_DIR }) ? found : null;
  },
  silenceHmPathCheck: (fingerprint, opts) => import('./doctor/path-check.js').then((m) => m.silencePathCheck(fingerprint, opts)),
  refreshRemoteRegistry,
  fetchReleaseNotes,
  copyToClipboardAsync,
  openExternalTarget,
  checkGhCliAvailability: (...args) => loadBugReportModule().then((m) => m.checkGhCliAvailabilityAsync(...args)),
  submitBugReportViaGh: (...args) => loadBugReportModule().then((m) => m.submitBugReportViaGh(...args)),
  updateHostHarness: (...args) => callGuarded('updateHostHarness', 2, args),
  installDiscoverHarness: (...args) => callGuarded('installDiscoverHarness', 2, args),
  updateWslHarness: (...args) => loadUpdaterModule().then((m) => m.updateWslHarness(...args)),
  repairHostHarness: (...args) => callGuarded('repairHostHarness', 2, args),
  runNativeDoctor: (...args) => loadUpdaterModule().then((m) => m.runNativeDoctor(...args)),
  fixHarnessArch: (...args) => callGuarded('fixHarnessArch', 2, args),
  removeInstallAction: (...args) => callGuarded('removeInstallAction', 2, args),
  uninstallCatalogItem: (item, onLine, opts = {}) => {
    // Like callGuarded: quitting the TUI aborts a running uninstall.
    const exit = mutationExit.signal;
    const signal = opts.signal ? anySignal(opts.signal, exit) : exit;
    if (signal.aborted) return Promise.resolve({ ok: false, cancelled: true, code: 130, error: 'Cancelled' });
    return import('./uninstall.js').then((m) => m.runUninstall(item, onLine, { ...opts, signal }));
  },
  addDirToUserPath: (...args) => callGuarded('addDirToUserPath', 2, args),
  cleanLeftoverArtifacts: (...args) => callGuarded('cleanLeftoverArtifacts', 1, args),
  approveAndRebuildNpmScripts: (...args) => callGuarded('approveAndRebuildNpmScripts', 0, args),
  runStreamingCommand: (...args) => loadUpdaterModule().then((m) => m.runStreamingCommand(...args)),
  runSelfUpdate: (...args) => callGuarded('runSelfUpdate', 1, args),
  launchDesktopApp,
  pruneHarnessCache: (...args) => loadSessionsModule().then((m) => m.pruneHarnessCache(...args)),
  scanRecentSessions: (...args) => loadSessionsModule().then((m) => m.scanRecentSessions(...args)),
  openSessionInTerminal: (...args) => loadSessionsModule().then((m) => m.openSessionInTerminal(...args)),
  terminateWslDistro,
  shutdownWsl,
  listBackupSnapshots: (...args) => loadBackupModule().then((m) => m.listBackupSnapshotsAsync(...args)),
  getBackupSnapshot: (...args) => loadBackupModule().then((m) => m.getBackupSnapshotAsync(...args)),
  createBackupSnapshot: (...args) => loadBackupModule().then((m) => m.createBackupSnapshotAsync(...args)),
  createPreMutationBackup: (...args) =>
    cachedBackupModule
      ? cachedBackupModule.createPreMutationBackup(...args)
      : loadBackupModule().then((m) => m.createPreMutationBackup(...args)),
  createPreMutationBackupAsync: (...args) => loadBackupModule().then((m) => m.createPreMutationBackupAsync(...args)),
  // Never wait on the store lock: our own background snapshot could not release it while we block.
  setBackupSnapshotPinned: (id, pinned) =>
    loadBackupModule().then((m) => m.setBackupSnapshotPinned(id, pinned, { lockTimeoutMs: 0 })),
  runAutoBackup: (...args) => loadAutoBackupModule().then((m) => m.runAutoBackup(...args)),
  preloadAutoBackup: () => loadAutoBackupModule().catch(() => {}),
  currentBackupScope: () => cachedAutoBackupModule?.stateScope() ?? null,
  snapshotSettingsSession,
  diffBackupSnapshot: (...args) => loadBackupModule().then((m) => m.diffBackupSnapshotAsync(...args)),
  restoreBackupSnapshot: (...args) => loadBackupModule().then((m) => m.restoreBackupSnapshotAsync(...args)),
  shouldEmitTerminalOsc,
  shouldEmitOscProgress,
  capturePosixTermios: (...args) =>
    cachedHandoffModule ? cachedHandoffModule.capturePosixTermios(...args) : null,
  isPosixForegroundTty: (...args) =>
    cachedHandoffModule ? cachedHandoffModule.isPosixForegroundTty(...args) : true,
  restorePosixTermios: (...args) =>
    cachedHandoffModule ? cachedHandoffModule.restorePosixTermios(...args) : false,
  startInteractiveHandoff: (...args) =>
    cachedHandoffModule ? cachedHandoffModule.startInteractiveHandoff(...args) : null,
  detectActiveMux,
  openSplitHandoff,
  launchInMux,
  listLiveMuxPanes,
  focusMuxPane,
  peekMuxPane,
});

export async function runTui(opts = {}) {
  const stdin = opts.stdin || process.stdin;
  const stdout = opts.stdout || process.stdout;
  const env = opts.env || process.env;
  const signalTarget = opts.signalTarget || process;
  const hasCustomExitFn = typeof opts.exitFn === 'function';
  const exitFn = hasCustomExitFn ? opts.exitFn : (code) => process.exit(code);
  const escapeCodeTimeout =
    Number.isFinite(Number(opts.escapeCodeTimeout)) && Number(opts.escapeCodeTimeout) >= 0
      ? Number(opts.escapeCodeTimeout)
      : 100;
  const rawServices = opts.services && typeof opts.services === 'object' ? opts.services : {};
  // Read the remote settings once, then drop them so agents, installers, and nested `hm` runs never
  // inherit the bearer token.
  const passedRemoteOpts = opts.remoteControl && typeof opts.remoteControl === 'object' ? opts.remoteControl : null;
  const envRemoteEnabled = isRemoteControlEnvOn(env);
  const envRemoteToken = env.HM_REMOTE_TOKEN;
  const remoteEnvSnapshot = { HM_NO_REMOTE: env.HM_NO_REMOTE };
  deleteRemoteEnv(env);
  deleteRemoteEnv(process.env);
  const remoteRequested = Boolean(passedRemoteOpts?.enabled || envRemoteEnabled);
  if (remoteRequested) {
    assertRemoteControlEnabled({ env: remoteEnvSnapshot, config: rawServices.loadConfig?.() });
  }
  // One gate for every host-mutating action, checked when it executes (#496).
  const mutationGate = createMutationGate({
    allowMutations: passedRemoteOpts?.allowMutations === true,
    onDenied: (denial) => {
      setNotice('error', denial.error);
      // Callers often announce success unconditionally, so the refusal is restated after they return.
      queueMicrotask(() => {
        if (exited) return;
        if (state.notice?.text !== denial.error) setNotice('error', denial.error);
        render();
      });
    },
    onAllowed: (operation) =>
      recordTuiActivity(
        { action: 'remote', targets: [operation], outcome: 'ok', summary: `Remote input allowed to ${operation}` },
        { config: state.config }
      ),
  });
  const {
    configFileExists,
    loadConfig,
    saveConfig,
    saveConfigSafe,
    replaceConfigSafe,
    loadWslCache,
    resolveIconMode,
    attachDiskFootprints,
    scanHostHarnessesFast,
    scanHostHarnesses,
    listWslDistros,
    scanWslDistro,
    scanDesktopApps,
    scanRunningProcesses,
    scanInstalledUtilitiesAsync,
    scanEcosystem,
    runDoctorDiagnostics,
    checkLatestVersions,
    checkUtilityLatestVersions,
    checkSelfUpdate,
    checkHmSelfInstalls,
    silenceHmPathCheck,
    refreshRemoteRegistry,
    fetchReleaseNotes,
    copyToClipboardAsync,
    openExternalTarget: openExternalTargetService,
    checkGhCliAvailability,
    submitBugReportViaGh,
    updateHostHarness,
    installDiscoverHarness,
    updateWslHarness,
    repairHostHarness,
    runNativeDoctor,
    fixHarnessArch,
    removeInstallAction,
    uninstallCatalogItem,
    addDirToUserPath,
    cleanLeftoverArtifacts,
    approveAndRebuildNpmScripts,
    runStreamingCommand,
    runSelfUpdate,
    launchDesktopApp,
    pruneHarnessCache,
    scanRecentSessions,
    openSessionInTerminal,
    terminateWslDistro,
    shutdownWsl,
    listBackupSnapshots,
    getBackupSnapshot,
    createBackupSnapshot,
    createPreMutationBackup,
    createPreMutationBackupAsync: defaultCreatePreMutationBackupAsync,
    setBackupSnapshotPinned,
    preloadAutoBackup,
    snapshotSettingsSession: requestSettingsSnapshot,
    currentBackupScope,
    diffBackupSnapshot,
    restoreBackupSnapshot,
    shouldEmitTerminalOsc,
    shouldEmitOscProgress,
    capturePosixTermios,
    isPosixForegroundTty,
    restorePosixTermios,
    startInteractiveHandoff,
    detectActiveMux: detectActiveMuxService,
    openSplitHandoff: openSplitHandoffService,
    launchInMux: launchInMuxService,
    listLiveMuxPanes: listLiveMuxPanesService,
    focusMuxPane: focusMuxPaneService,
    peekMuxPane: peekMuxPaneService,
  } = guardMutationServices(
    {
      ...DEFAULT_TUI_SERVICES,
      // Injected config I/O must never snapshot (or prune) the process user's real store.
      // Nothing to preload then, so keys must not wait for the import.
      ...(injectsConfigIo(rawServices) ? { snapshotSettingsSession: () => null, preloadAutoBackup: () => null } : {}),
      ...rawServices,
    },
    mutationGate
  );
  // Most callers announce success unconditionally, so a refusal replaces that notice once they return.
  const openExternalTarget = (...args) => {
    const before = state.notice;
    const denials = mutationGate.getDenialCount();
    const opened = openExternalTargetService(...args);
    if (opened === false && mutationGate.getDenialCount() === denials) {
      queueMicrotask(() => {
        // A caller that checks the result has just raised its own, more specific notice.
        if (state.notice !== before && state.notice?.text.startsWith('Could not')) return;
        setNotice('warn', `Could not open ${args[0]}`);
        render();
      });
    }
    return opened;
  };
  const runEcosystemScan =
    typeof rawServices.scanEcosystem === 'function'
      ? rawServices.scanEcosystem
      : typeof rawServices.scanEcosystemAsync === 'function'
        ? rawServices.scanEcosystemAsync
        : scanEcosystem;
  const hasCustomDoctorService = typeof rawServices.runDoctorDiagnostics === 'function';
  // Inventory cache (#260). When a caller injects mock scanners, the real cache services are OFF unless
  // that caller also injects them, so fixture inventory can never land in a real config directory.
  const inventoryScansInjected = [
    'scanHostHarnesses',
    'scanHostHarnessesFast',
    'scanInstalledUtilitiesAsync',
    'scanDesktopApps',
    'scanEcosystem',
    'scanEcosystemAsync',
  ].some((name) => typeof rawServices[name] === 'function');
  const inventoryService = (name, real) =>
    typeof rawServices[name] === 'function' ? rawServices[name] : inventoryScansInjected ? () => null : real;
  const loadInventoryCacheSvc = inventoryService('loadInventoryCache', loadInventoryCache);
  const saveInventoryCacheSvc = inventoryService('saveInventoryCache', saveInventoryCache);
  const invalidateInventoryCacheSvc = inventoryService('invalidateInventoryCache', invalidateInventoryCache);
  // Local-only refresh (#266) reads upstream versions from version-cache.json. A caller that injects a mock
  // version checker gets a no-op unless it injects this too, so fixtures never read the real cache.
  const hydrateFromVersionCache =
    typeof rawServices.hydrateHarnessesFromVersionCache === 'function'
      ? rawServices.hydrateHarnessesFromVersionCache
      : typeof rawServices.checkLatestVersions === 'function'
        ? () => {}
        : hydrateHarnessesFromVersionCache;
  const freshLaunch = Boolean(opts.fresh || (opts.flags && typeof opts.flags.has === 'function' && opts.flags.has('--fresh')));
  const needsLazyHandoff =
    typeof rawServices.capturePosixTermios !== 'function' ||
    typeof rawServices.isPosixForegroundTty !== 'function' ||
    typeof rawServices.restorePosixTermios !== 'function' ||
    typeof rawServices.startInteractiveHandoff !== 'function';
  const effectiveCreatePreMutationBackupAsync =
    typeof rawServices.createPreMutationBackupAsync === 'function'
      ? defaultCreatePreMutationBackupAsync
      : typeof rawServices.createPreMutationBackup === 'function'
        ? createPreMutationBackup
        : defaultCreatePreMutationBackupAsync;

  const stderr = opts.stderr || process.stderr;
  if (isDumbTerminal(env, stdout)) {
    if (opts.stderr || (stdin === process.stdin && stdout === process.stdout)) {
      stderr.write(`${DUMB_TERMINAL_FALLBACK_HINT}\n`);
    }
    return null;
  }

  if (!stdin.isTTY || !stdout.isTTY) {
    if (stdin === process.stdin && stdout === process.stdout) {
      console.error('Interactive TUI requires a TTY terminal. Use `hm status` for non-interactive output.');
      process.exitCode = 1;
    }
    return null;
  }

  const configExisted = configFileExists();
  const rawCfg = loadConfig();
  const envIdEnsured = ensureEnvironmentId({
    config: rawCfg,
    persist: !rawServices.loadConfig && !rawServices.saveConfigSafe && configExisted,
  });
  const cfg =
    envIdEnsured.environmentId && !rawCfg.environmentId
      ? { ...rawCfg, environmentId: envIdEnsured.environmentId }
      : rawCfg;
  const cliViewOverride =
    opts.viewModeOverride === 'simple' || opts.viewModeOverride === 'full' ? opts.viewModeOverride : null;
  const viewModeSource = cliViewOverride
    ? opts.flags?.has?.('--simple')
      ? '--simple'
      : opts.flags?.has?.('--full')
        ? '--full'
        : 'CLI flag'
    : null;
  const envIconOverride = !opts.iconOverride ? getIconEnvOverride(env) : null;
  const initialIconOverride = opts.iconOverride || envIconOverride || null;
  const initialIconsSource = opts.iconOverride
    ? opts.flags?.has?.('--ascii')
      ? '--ascii'
      : opts.flags?.has?.('--nerd')
        ? '--nerd'
        : opts.flags?.has?.('--no-nerd')
          ? '--no-nerd'
          : opts.flags?.has?.('--unicode')
            ? '--unicode'
            : `--${opts.iconOverride}`
    : envIconOverride
      ? 'HM_ICONS'
      : null;
  const hasMouseOverride = typeof opts.mouseOverride === 'boolean';
  const initialMouseSource = hasMouseOverride ? (opts.mouseOverride ? '--mouse' : '--no-mouse') : null;
  const colorPolicyFlags =
    opts.flags ?? {
      noColor: Boolean(opts.noColorFlag),
      color: Boolean(opts.colorFlag),
    };
  const initialColorOverride = getColorPolicyOverrideReason({ flags: colorPolicyFlags, env });
  const initialOscOverride = getOscProgressOverrideReason({ env });
  const initialTimeoutOverride = getNetworkTimeoutOverrideReason({ env });
  const initialOfflineOverride = getOfflineOverrideReason({ env });
  const initialGithubTokenOverride = getGithubAuthOverrideReason({ env });
  const themeSelection = resolveThemeSelection({
    cliTheme: opts.themeOverride || null,
    envTheme: env.HM_THEME || null,
    configTheme: cfg.theme,
    themes: listThemes(),
  });
  const sessionUiOverrides = {
    ...(cliViewOverride ? { viewMode: cliViewOverride, viewModeSource } : {}),
    ...(initialIconOverride
      ? { icons: initialIconOverride, iconOverride: initialIconOverride, iconsSource: initialIconsSource }
      : {}),
    ...(hasMouseOverride ? { mouse: opts.mouseOverride, mouseSource: initialMouseSource } : {}),
    ...(themeSelection.source
      ? { theme: themeSelection.theme.id, themeSource: themeSelection.source }
      : {}),
    ...(initialColorOverride.locked
      ? {
          noColor: !initialColorOverride.enabled,
          noColorSource: initialColorOverride.source,
          noColorLocked: true,
        }
      : {}),
    ...(initialOscOverride.locked
      ? {
          oscProgress: initialOscOverride.enabled,
          oscProgressSource: initialOscOverride.source,
          oscProgressLocked: true,
        }
      : {}),
    ...(initialTimeoutOverride.locked
      ? {
          networkTimeout: initialTimeoutOverride.ms,
          networkTimeoutSource: initialTimeoutOverride.source,
          networkTimeoutLocked: true,
        }
      : {}),
    ...(initialOfflineOverride.locked
      ? {
          offlineMode: initialOfflineOverride.enabled,
          offlineModeSource: initialOfflineOverride.source,
          offlineModeLocked: true,
        }
      : {}),
    ...(initialGithubTokenOverride.locked
      ? {
          useGithubToken: initialGithubTokenOverride.enabled,
          useGithubTokenSource: initialGithubTokenOverride.source,
          useGithubTokenLocked: true,
        }
      : {}),
  };
  const effectiveUi = resolveEffectiveUi(cfg, sessionUiOverrides);
  function applyNoColorMode(configNoColor) {
    const policy = resolveStreamColorPolicy({
      flags: colorPolicyFlags,
      env,
      stdout,
      stderr,
      configNoColor: configNoColor === true,
    });
    setColorPolicy(policy);
    const override = getColorPolicyOverrideReason({ flags: colorPolicyFlags, env });
    return { policy, override };
  }
  function applyNetworkTimeoutConfig(configTimeoutMs) {
    setConfigNetworkTimeoutMs(configTimeoutMs ?? null);
    return getNetworkTimeoutOverrideReason({ env });
  }
  function applyOfflineModeConfig(configOffline) {
    setConfigOfflineMode(configOffline === true);
    return getOfflineOverrideReason({ env });
  }
  function applyUseGithubTokenConfig(configUseGh) {
    setConfigUseGithubToken(configUseGh !== false);
    return getGithubAuthOverrideReason({ env });
  }
  applyNoColorMode(cfg.noColor === true);
  setOscProgressEnabled(cfg.oscProgress !== false);
  applyNetworkTimeoutConfig(cfg.networkTimeout ?? null);
  applyOfflineModeConfig(cfg.offlineMode === true);
  applyUseGithubTokenConfig(cfg.useGithubToken !== false);
  const iconRes = resolveIconMode(cfg.icons, opts.iconOverride || null, { env, stdout });
  setIconMode(iconRes.mode);
  setTheme(themeSelection.theme.id);
  const wslScans = new Map();
  const cachedWsl = loadWslCache();
  for (const [name, entry] of Object.entries(cachedWsl)) {
    if (entry?.scanned) wslScans.set(name, { ...entry, cached: true });
  }

  const appVersion = getAppVersion();
  const whatsNew = loadBundledWhatsNew(appVersion);
  const isCi = isCiEnv(env);
  const envNoWelcomeRaw = String(env.HM_NO_WELCOME ?? '').trim().toLowerCase();
  const envNoWelcome = Boolean(envNoWelcomeRaw && envNoWelcomeRaw !== '0' && envNoWelcomeRaw !== 'false');
  const welcomeMode = determineWelcomeMode({
    config: cfg,
    configExisted,
    currentVersion: appVersion,
    isInteractive: Boolean(stdin.isTTY && stdout.isTTY),
    isCi,
    envNoWelcome,
    cliViewOverride,
  });
  const initialWelcomeModal = welcomeMode
    ? createWelcomeModalState({
        mode: welcomeMode,
        config: cfg,
        whatsNew,
        sessionOverrides: sessionUiOverrides,
        activeTheme: getTheme()?.id,
        activeIcons: iconRes.setting || cfg.icons,
      })
    : null;

  const state = createInitialTuiState({
    config: cfg,
    sessionUiOverrides,
    effectiveUi,
    whatsNew,
    welcomeModal: initialWelcomeModal,
    loading: true,
    statusMessage: 'Scanning installed harnesses…',
    wslScans,
    detectDesktopApps: Boolean(cfg.detectDesktopApps),
    discoverLimit: typeof cfg.discoverLimitPerCategory === 'number' ? cfg.discoverLimitPerCategory : 10,
    discoverCategoryBreakdown: cfg.discoverCategoryBreakdown !== false,
    iconInfo: iconRes,
    mouseEnabled: opts.mouseOverride ?? Boolean(cfg.mouse ?? true),
    appVersion,
  });
  if (opts.initialState && typeof opts.initialState === 'object') {
    Object.assign(state, opts.initialState);
  }

  let exited = false;
  let lastSkipTtyMutation = false;
  let exitCalled = false;
  let exitResolved = false;
  let resolveExitPromise = null;
  const exitPromise = new Promise((resolve) => {
    resolveExitPromise = resolve;
  });
  const settleExitPromise = (code = 0) => {
    if (!exitResolved) {
      exitResolved = true;
      resolveExitPromise?.(code);
    }
  };
  let spinTimer = null;
  let toastTimer = null;
  // Streaming log lines mutate the modal at once; their repaints coalesce on this timer (#270).
  const streamRepaint = createRenderCoalescer({ render: () => render({ reuseDerived: true }) });
  let keyStream = null;
  let routedKeyStream = null;
  let remoteInput = null;
  let uninstallSafetyHooks = null;
  let activeBusyOps = 0;
  let pendingReleaseNotesReqId = 0;
  const oscTitleEnabled =
    typeof opts.oscTitleEnabled === 'boolean'
      ? opts.oscTitleEnabled
      : shouldEmitTerminalOsc({ isTTY: Boolean(stdout.isTTY), env });
  function resolveCurrentOscProgressEnabled(configOscProgress) {
    if (typeof opts.oscProgressEnabled === 'boolean') return opts.oscProgressEnabled;
    return shouldEmitOscProgress({
      isTTY: Boolean(stdout.isTTY),
      env,
      oscProgress: configOscProgress !== false,
    });
  }
  let oscProgressEnabled = resolveCurrentOscProgressEnabled(cfg.oscProgress !== false);
  let lastOscProgress = '';
  let lastOscTitle = '';

  function applyOscProgressMode(configOscProgress) {
    const wantEnabled = configOscProgress !== false;
    setOscProgressEnabled(wantEnabled);
    const prevEnabled = oscProgressEnabled;
    const nextEnabled = resolveCurrentOscProgressEnabled(wantEnabled);
    oscProgressEnabled = nextEnabled;
    if (prevEnabled && !nextEnabled && !exited) {
      clearOscProgress(stdout);
      lastOscProgress = OSC_PROGRESS_CLEAR;
    } else if (!prevEnabled && nextEnabled && !exited) {
      lastOscProgress = '';
    }
    const envOverrideRaw = env?.HM_OSC_PROGRESS;
    const envOverride =
      envOverrideRaw !== undefined && String(envOverrideRaw).trim() !== ''
        ? String(envOverrideRaw).trim()
        : null;
    const override = getOscProgressOverrideReason({ env });
    return { enabled: nextEnabled, envOverride, override };
  }

  const isSmallTerminal = () => isTerminalTooSmall(stdout.columns || 110, stdout.rows || 30);

  const refreshTracker = createAsyncRequestTracker();
  const bgHydrationTracker = createAsyncRequestTracker();
  const releaseNotesTracker = createAsyncRequestTracker();
  const wslScanTracker = createAsyncRequestTracker();
  // Shared monotonic registry-fetch generation tracker between refreshAll() and refreshDiscoverCatalog()
  const catalogTracker = createAsyncRequestTracker();
  const desktopToggleTracker = createAsyncRequestTracker();
  const bugReportTracker = createAsyncRequestTracker();
  const clipboardRunner = createLatestSerialRunner((job, { signal: runnerSignal }) => {
    const text = typeof job === 'string' ? job : job?.text;
    const jobSignal = typeof job === 'object' && job ? job.signal : null;
    if (jobSignal?.aborted || runnerSignal?.aborted) return false;
    if (!jobSignal) {
      return copyToClipboardAsync(text, { signal: runnerSignal });
    }
    const combined = new AbortController();
    const forwardAbort = () => {
      try {
        combined.abort();
      } catch {}
    };
    jobSignal.addEventListener?.('abort', forwardAbort, { once: true });
    runnerSignal?.addEventListener?.('abort', forwardAbort, { once: true });
    return Promise.resolve(copyToClipboardAsync(text, { signal: combined.signal })).finally(() => {
      try {
        jobSignal.removeEventListener?.('abort', forwardAbort);
        runnerSignal?.removeEventListener?.('abort', forwardAbort);
      } catch {}
    });
  });
  let refreshAbortController = null;
  let bgHydrationController = null;
  let bugReportAbortController = null;
  let bugReportActionController = null;
  let bgHydrationPromise = Promise.resolve();
  let activeRefreshPromise = null;
  let prevFrameState = null;
  let cachedFsDoctor = null;
  let doctorFsReady = Boolean(opts.skipInitialRefresh);
  // Inventory cache bookkeeping (#260): `live` holds buckets that a live scan produced in this session,
  // `carry` holds still-valid buckets loaded from disk. Only these two sources are ever persisted.
  const inventoryLive = { harnesses: null, utilities: null, desktopApps: null, ecosystem: null };
  let inventoryCarry = {};
  // Bumped by every invalidation: a scan that started before it must not write its rows back to the cache.
  let inventoryGeneration = 0;

  // A live scan failed and last session's rows are still on screen: label them, never pass them off as live.
  function refreshInventoryStale() {
    state.inventoryStale = [...state.harnesses, ...state.utilities].some((row) => row?.fromInventoryCache);
  }

  function resolveInventoryCacheDir() {
    const envDir = env?.HM_CONFIG_DIR;
    if (typeof envDir === 'string' && envDir.trim()) return path.resolve(envDir.trim());
    return path.resolve(getConfigDir());
  }

  function readInventoryWipeMarker() {
    return readCacheWipeMarker(resolveInventoryCacheDir());
  }

  function persistInventoryCache(generation = inventoryGeneration, expectedWipeMarker = undefined) {
    if (exited || generation !== inventoryGeneration) return;
    if (expectedWipeMarker !== undefined && hasCacheWipeOccurred(resolveInventoryCacheDir(), expectedWipeMarker)) return;
    if (!Object.values(inventoryLive).some(Boolean)) return;
    const snapshot = {};
    for (const bucket of Object.keys(inventoryLive)) {
      const value = inventoryLive[bucket] ?? inventoryCarry[bucket];
      if (value) snapshot[bucket] = value;
    }
    try {
      if (expectedWipeMarker !== undefined) {
        saveInventoryCacheSvc(snapshot, { expectedWipeMarker });
      } else {
        saveInventoryCacheSvc(snapshot);
      }
    } catch {}
  }

  /**
   * Drop cache entries a mutating action is about to make stale, on disk and in memory, before the
   * action runs. `target` follows `invalidateInventoryCache` (undefined = everything).
   */
  function invalidateInventory(target, opts = {}) {
    inventoryGeneration += 1;
    const spec = typeof target === 'string' ? { bucket: target } : target;
    const names = spec ? [spec.bucket, ...(Array.isArray(spec.buckets) ? spec.buckets : [])].filter(Boolean) : null;
    for (const bucket of names || Object.keys(inventoryLive)) {
      if (Object.hasOwn(inventoryLive, bucket)) inventoryLive[bucket] = null;
      delete inventoryCarry[bucket];
    }
    if (!opts?.memoryOnly) {
      try {
        invalidateInventoryCacheSvc(target);
      } catch {}
    }
  }
  const activeBackupRestores = new Set();
  let drainingRestoreExit = false;
  let doctorRunner = null;
  async function ensureDoctorRunner() {
    if (doctorRunner) return doctorRunner;
    const mod = await loadDoctorWorkerModule();
    if (!doctorRunner) {
      doctorRunner = mod.createDoctorWorkerRunner({
        runDoctorDiagnosticsFn: hasCustomDoctorService ? runDoctorDiagnostics : null,
      });
    }
    return doctorRunner;
  }

  const isBackupRestoreActive = () => activeBackupRestores.size > 0;

  const trackActiveBackupRestore = (promise, controller = null) => {
    if (!promise || typeof promise.then !== 'function') return promise;
    const entry = { promise, controller };
    activeBackupRestores.add(entry);
    const cleanup = () => {
      activeBackupRestores.delete(entry);
    };
    promise.then(cleanup, cleanup);
    return promise;
  };

  const drainActiveBackupRestores = async (timeoutMs = 2000) => {
    const entries = [...activeBackupRestores];
    if (entries.length === 0) return { timedOut: false, outcomes: [] };
    for (const entry of entries) {
      try {
        entry.controller?.abort?.();
      } catch {}
    }
    let drainTimer = null;
    const timeoutSentinel = Symbol('drain-timeout');
    const timeoutPromise = new Promise((resolve) => {
      drainTimer = setTimeout(() => resolve(timeoutSentinel), timeoutMs);
    });
    try {
      const settled = await Promise.race([
        Promise.all(entries.map((entry) => entry.promise.catch(() => null))),
        timeoutPromise,
      ]);
      if (settled === timeoutSentinel) {
        return { timedOut: true, outcomes: [] };
      }
      return { timedOut: false, outcomes: Array.isArray(settled) ? settled : [] };
    } finally {
      if (drainTimer !== null) {
        clearTimeout(drainTimer);
        drainTimer = null;
      }
    }
  };

  const reportInterruptedRestores = (drainResult) => {
    if (!drainResult) return;
    if (drainResult.timedOut) {
      try {
        stderr.write(
          '[hm] Restore interrupted (shutdown drain timed out; inspect `hm backup list` for pre-restore recovery snapshot)\n'
        );
      } catch {}
      return;
    }
    for (const outcome of drainResult.outcomes || []) {
      if (outcome && !outcome.ok && outcome.preRestoreSnapshotId) {
        try {
          const restoredCount = Array.isArray(outcome.restored) ? outcome.restored.length : 0;
          stderr.write(
            `[hm] Restore interrupted (${restoredCount} file(s) restored; pre-restore backup: ${outcome.preRestoreSnapshotId})\n`
          );
        } catch {}
      }
    }
  };

  const resetFrameBuffer = () => {
    prevFrameState = null;
  };

  // In-flight targeted refreshes (#266). A full refresh or exit aborts them: its scan covers their rows.
  const targetRefreshControllers = new Set();
  const cancelRefreshAbort = () => {
    if (refreshAbortController) {
      try {
        refreshAbortController.abort();
      } catch {}
      refreshAbortController = null;
    }
    for (const ctrl of targetRefreshControllers) {
      try {
        ctrl.abort();
      } catch {}
    }
    targetRefreshControllers.clear();
  };

  const cancelBackgroundHydration = () => {
    bgHydrationTracker.invalidate();
    doctorRunner?.cancel();
    if (bgHydrationController) {
      try {
        bgHydrationController.abort();
      } catch {}
      bgHydrationController = null;
    }
  };

  const cancelBugReportProbe = () => {
    bugReportTracker.invalidate();
    if (bugReportAbortController) {
      try {
        bugReportAbortController.abort();
      } catch {}
      bugReportAbortController = null;
    }
  };

  const cancelBugReportAction = () => {
    if (bugReportActionController) {
      try {
        bugReportActionController.abort();
      } catch {}
      bugReportActionController = null;
    }
  };

  const yieldToEventLoop = (signal) =>
    new Promise((resolve) => {
      if (exited || signal?.aborted) {
        resolve();
        return;
      }
      const handle = setImmediate(() => {
        if (signal) {
          try {
            signal.removeEventListener?.('abort', onAbort);
          } catch {}
        }
        resolve();
      });
      const onAbort = () => {
        clearImmediate(handle);
        resolve();
      };
      signal?.addEventListener?.('abort', onAbort, { once: true });
    });

  let lastCols = stdout.columns || 110;
  let lastRows = stdout.rows || 30;
  let lastRenderedFrame = '';
  let lastRenderedModal = null;
  let remoteServer = null;
  let remoteConfigWatch = null;
  let lastHitMap = {
    tabs: [],
    topChips: [],
    selfUpdateBtn: null,
    filterPills: [],
    sortPill: null,
    rows: [],
    modalItems: [],
    helpBtn: null,
    prefsBtn: null,
    themeBtn: null,
    confirmBtns: null,
    confirmMaxScroll: 0,
    inspectorBounds: null,
    inspectorMaxScroll: 0,
    textModalMaxScroll: 0,
    bugReportMaxScroll: 0,
    bugReportEditBtn: null,
    diffModalMaxScroll: 0,
    diffModalHunkLines: [],
    helpMaxScroll: 0,
    helpBounds: null,
    detailPopupBounds: null,
    detailPopupMaxScroll: 0,
    welcomeMaxScroll: 0,
    psMaxScroll: 0,
    psBounds: null,
    noticesMaxScroll: 0,
    noticesBounds: null,
    settingsCategories: [],
    settingsBounds: null,
    settingsLeftPaneBounds: null,
    settingsConfirmBtns: null,
    backupBounds: null,
    backupMaxScroll: 0,
    discoverHideBtn: null,
    discoverLimitBtn: null,
    subCategoryPills: [],
    subCategoryArrows: [],
    skillCategoryPills: [],
    skillCategoryArrows: [],
    ecoGroupBtn: null,
    ecoHideBtn: null,
    ecoPivotBtn: null,
  };
  let lastClick = { tab: -1, idx: -1, ts: 0 };
  let tuiSuspended = false;
  let handoffPending = false;
  let handoffGen = 0;
  let handoffAbortController = null;
  // AbortControllers of in-flight async actions (e.g. `l` mux launch) that TUI exit must abort
  const exitAbortControllers = new Set();
  let activeHandoff = null;
  let savedHandoffTermios = null;

  const applyMouseMode = (enabled) => {
    stdout.write(enabled ? '\x1b[?1000h\x1b[?1006h' : '\x1b[?1000l\x1b[?1006l');
  };

  const enterAltScreen = () => {
    resetFrameBuffer();
    stdout.write(`\x1b[?1049h\x1b[?25l${BRACKETED_PASTE_ON}${oscTitleEnabled ? OSC_TITLE_SAVE : ''}`);
    if (state.mouseEnabled) applyMouseMode(true);
  };

  // Ctrl+Z / SIGTSTP job control (#437). `jobControl` is created once the lifecycle hooks exist.
  let jobControl = null;
  let jobSuspendOwnsScreen = false;
  const reenterTuiScreen = () => {
    lastOscTitle = '';
    lastOscProgress = '';
    // Raw mode first: resumed in the background, tcsetattr stops hm (SIGTTOU) before any screen write.
    try {
      if (stdin.isTTY && typeof stdin.setRawMode === 'function') stdin.setRawMode(true);
    } catch {}
    enterAltScreen();
    stdout.off?.('resize', onResize);
    stdout.on?.('resize', onResize);
    try {
      stdin.resume?.();
    } catch {}
    updateSpinnerLifecycle();
    onResize();
  };
  const leaveScreenForJobSuspend = () => {
    // During an agent handoff the child owns the terminal, so hm only stops and leaves the screen alone.
    jobSuspendOwnsScreen = !exited && !tuiSuspended;
    if (!jobSuspendOwnsScreen) return;
    tuiSuspended = true;
    clearToastTimer();
    streamRepaint.cancel();
    if (spinTimer) {
      clearInterval(spinTimer);
      spinTimer = null;
    }
    stdout.off?.('resize', onResize);
    resetFrameBuffer();
    try {
      if (stdin.isTTY && typeof stdin.setRawMode === 'function') stdin.setRawMode(false);
    } catch {}
    try {
      stdin.pause?.();
    } catch {}
    stdout.write(buildTerminalRestoreSequence({ oscTitleEnabled, oscProgressEnabled }));
  };
  const returnFromJobSuspend = () => {
    if (!jobSuspendOwnsScreen) return;
    jobSuspendOwnsScreen = false;
    if (exited) return;
    tuiSuspended = false;
    reenterTuiScreen();
  };
  const repaintAfterContinue = () => {
    if (exited || tuiSuspended) return;
    // After `kill -STOP` / `kill -CONT` the shell may have reset termios; Node skips a same-mode set.
    try {
      if (stdin.isTTY && typeof stdin.setRawMode === 'function') stdin.setRawMode(false);
    } catch {}
    reenterTuiScreen();
  };
  /** Ctrl+Z in the main TUI. Returns true when the key was consumed. */
  const requestJobSuspend = () => {
    if (!jobControl?.supported || !stdin.isTTY) return false;
    if (exited || tuiSuspended || handoffPending) return true;
    if (remoteServer) {
      setNotice('warn', 'Suspend (Ctrl+Z) is off while remote control is active.');
      render();
      return true;
    }
    jobControl.suspend();
    return true;
  };

  const clearToastTimer = () => {
    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
  };

  const restoreSavedPosixTermios = () => {
    if (IS_WIN || !stdin.isTTY) return;
    if (savedHandoffTermios === null) return;
    const mode = savedHandoffTermios || 'sane';
    savedHandoffTermios = null;
    restorePosixTermios(mode, { isTTY: Boolean(stdin.isTTY) });
  };

  const autoBackupAbort = new AbortController();
  let autoBackupTimer = null;
  /** @type {Promise<unknown> | null} */
  let autoBackupInFlight = null;

  const exitAltScreen = ({ skipTty = false } = {}) => {
    if (exited) return { skipTty: lastSkipTtyMutation };
    clearTimeout(autoBackupTimer);
    autoBackupAbort.abort();
    cancelPendingMutations();
    const wasTuiSuspended = tuiSuspended;
    exited = true;
    tuiSuspended = false;
    handoffPending = false;
    handoffGen += 1;
    if (handoffAbortController) {
      try {
        handoffAbortController.abort();
      } catch {}
      handoffAbortController = null;
    }
    for (const ctrl of exitAbortControllers) {
      try {
        ctrl.abort();
      } catch {}
    }
    exitAbortControllers.clear();
    resetFrameBuffer();
    if (state.modal?.running && state.modal.controller) {
      try {
        state.modal.controller.abort();
      } catch {}
    }
    if (state.modal?._probeController) {
      try {
        state.modal._probeController.abort();
      } catch {}
    }
    refreshTracker.invalidate();
    cancelRefreshAbort();
    cancelBackgroundHydration();
    doctorRunner?.dispose().catch(() => {});
    releaseNotesTracker.invalidate();
    wslScanTracker.invalidate();
    catalogTracker.invalidate();
    desktopToggleTracker.invalidate();
    cancelBugReportProbe();
    cancelBugReportAction();
    clearInterval(remoteConfigWatch);
    closeRemoteServer('session exit');
    pendingReleaseNotesReqId = 0;
    const handoffRelinquishedTty = Boolean(activeHandoff?.isTtyRelinquished?.());
    if (activeHandoff) {
      try {
        activeHandoff.terminate();
      } catch {}
    }
    activeHandoff = null;
    const skipTtyMutation =
      Boolean(skipTty) ||
      (!IS_WIN &&
        wasTuiSuspended &&
        Boolean(stdin.isTTY) &&
        (handoffRelinquishedTty ||
          !isPosixForegroundTty({
            isTTY: Boolean(stdin.isTTY),
            isProcessStdin: stdin === process.stdin,
            failClosed: true,
          })));
    lastSkipTtyMutation = skipTtyMutation;
    if (skipTtyMutation) {
      savedHandoffTermios = null;
    } else {
      restoreSavedPosixTermios();
    }
    clipboardRunner.cancel();
    if (pendingAsyncCopyFinish) {
      const prev = pendingAsyncCopyFinish;
      pendingAsyncCopyFinish = null;
      prev(false);
    }
    clearToastTimer();
    streamRepaint.cancel();
    if (spinTimer) {
      clearInterval(spinTimer);
      spinTimer = null;
    }
    stdout.off?.('resize', onResize);
    jobControl?.dispose();
    keyStream?.destroyDemuxer?.();
    remoteInput?.demuxer.destroyDemuxer();
    if (routedKeyStream) {
      routedKeyStream.removeAllListeners?.('keypress');
      try {
        routedKeyStream.end?.();
      } catch {}
      routedKeyStream = null;
    }
    uninstallSafetyHooks?.();
    if (!skipTtyMutation) {
      try {
        if (stdin.isTTY && typeof stdin.setRawMode === 'function') stdin.setRawMode(false);
      } catch {}
    }
    try {
      stdin.pause?.();
    } catch {}
    if (!skipTtyMutation) {
      stdout.write(buildTerminalRestoreSequence({ oscTitleEnabled, oscProgressEnabled }));
    }
    queueMicrotask(() => settleExitPromise(0));
    return { skipTty: skipTtyMutation };
  };

  const finalizeTriggerExit = (code = 0, exitOpts = {}, drainResult = null) => {
    const restoreMeta = exitAltScreen(exitOpts);
    reportInterruptedRestores(drainResult);
    if (!exitCalled) {
      exitCalled = true;
      settleExitPromise(code);
      if (restoreMeta?.skipTty && !hasCustomExitFn && signalTarget === process && !IS_WIN) {
        uninstallSafetyHooks?.();
        try {
          process.kill(process.pid, 'SIGTERM');
          if (typeof SharedArrayBuffer === 'function') {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
          }
        } catch {}
      }
      exitFn(code);
    }
  };

  const mutationBackupsPending = () => (cachedAutoBackupModule?.pendingMutationBackups() ?? 0) > 0;
  const backupsBusy = () => activeBackupRestores.size > 0 || autoBackupInFlight !== null || mutationBackupsPending();
  /** Wait (bounded) for restores, and for an aborted background snapshot to release the store lock. */
  const drainBackups = async () => {
    autoBackupAbort.abort();
    // Before the wait: a cleanup whose backup finishes now must not go on to delete.
    cancelPendingMutations();
    let timer = null;
    const writers = [
      autoBackupInFlight,
      mutationBackupsPending() ? cachedAutoBackupModule.settleMutationBackups() : null,
    ].filter(Boolean);
    const lockReleased =
      writers.length > 0
        ? Promise.race([Promise.all(writers), new Promise((r) => (timer = setTimeout(r, 2000)))])
        : null;
    try {
      const [drainResult] = await Promise.all([
        activeBackupRestores.size > 0 ? drainActiveBackupRestores(2000) : null,
        lockReleased,
      ]);
      return drainResult;
    } finally {
      clearTimeout(timer);
    }
  };

  const triggerExit = (code = 0, exitOpts = {}) => {
    if (backupsBusy()) {
      if (drainingRestoreExit) return;
      drainingRestoreExit = true;
      drainBackups()
        .then((drainResult) => finalizeTriggerExit(code, exitOpts, drainResult))
        .catch(() => finalizeTriggerExit(code, exitOpts, { timedOut: true, outcomes: [] }));
      return;
    }
    finalizeTriggerExit(code, exitOpts, null);
  };

  function recordNoticeHistoryOnly(level, text) {
    if (!text) return;
    const rawStr = String(text);
    if (!rawStr.trim()) return;
    const entry = recordNoticeEntry({ noticeHistory: [] }, level, rawStr);
    if (!entry) return;
    if (!Array.isArray(state.noticeHistory)) state.noticeHistory = [];
    state.noticeHistory.unshift(entry);
    if (state.noticeHistory.length > 50) state.noticeHistory.length = 50;
  }

  function setNotice(level, text) {
    clearToastTimer();
    if (!text) {
      state.notice = null;
      state.toast = null;
      return;
    }
    const entry = recordNoticeEntry(state, level, text);
    if (!entry) {
      state.notice = null;
      state.toast = null;
      return;
    }
    const isSevere = entry.level === 'warn' || entry.level === 'error';
    state.notice = isSevere ? { level: entry.level, text: entry.text } : null;
    const durationMs = isSevere ? 6000 : 4000;
    runWithInputSource('local', () => {
      toastTimer = setTimeout(() => {
      toastTimer = null;
      state.toast = null;
      if (!exited) render();
    }, durationMs);
    });
    toastTimer.unref?.();
  }

  let pendingAsyncCopyFinish = null;

  function copyTextToClipboard(text, { onResult, pendingMessage = 'Copying to clipboard…' } = {}) {
    if (exited) return;
    if (pendingAsyncCopyFinish) {
      const prev = pendingAsyncCopyFinish;
      pendingAsyncCopyFinish = null;
      prev(false);
    }
    if (pendingMessage) {
      state.statusMessage = pendingMessage;
      render();
    }
    clipboardRunner.enqueue(text, (ok) => {
      if (exited) return;
      if (pendingMessage && state.statusMessage === pendingMessage) {
        state.statusMessage = '';
      }
      onResult?.(Boolean(ok));
      render();
    });
  }

  function copyTextToClipboardAsync(text, { signal } = {}) {
    if (exited || signal?.aborted) return Promise.resolve(false);
    if (pendingAsyncCopyFinish) {
      const prev = pendingAsyncCopyFinish;
      pendingAsyncCopyFinish = null;
      prev(false);
    }
    return new Promise((resolve) => {
      let settled = false;
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        if (pendingAsyncCopyFinish === finish) {
          pendingAsyncCopyFinish = null;
        }
        if (signal) {
          try {
            signal.removeEventListener?.('abort', onAbort);
          } catch {}
        }
        resolve(Boolean(ok));
      };
      const onAbort = () => finish(false);
      pendingAsyncCopyFinish = finish;
      if (signal) {
        if (signal.aborted) {
          finish(false);
          return;
        }
        signal.addEventListener?.('abort', onAbort, { once: true });
      }
      const seq = clipboardRunner.enqueue({ text, signal }, (ok) => finish(ok));
      if (!seq) finish(false);
    });
  }

  function copyDetailPopupContent() {
    const text = buildDetailPopupPlainText(state);
    if (!text) {
      setNotice('info', 'Nothing to copy');
      render();
      return;
    }
    copyTextToClipboard(text, {
      onResult: (ok) => {
        setNotice(ok ? 'ok' : 'warn', ok ? 'Copied item details to clipboard (redacted)' : 'Clipboard unavailable');
      },
    });
  }

  // Record a user-driven config save in the persistent activity log (#255): key names only, never values.
  // Appearance toggles (view, density, theme, …) and internal bookkeeping keys are skipped so that routine
  // UI tweaks cannot push install/update/restore history out of the bounded log.
  const UNLOGGED_CONFIG_KEYS = new Set([
    'lastSeenVersion', 'welcomeSeenVersion', 'viewMode', 'density', 'theme', 'icons', 'mouse', 'noColor',
    'oscProgress', 'reducedMotion', 'showWhatsNew', 'discoverLimitPerCategory', 'ui',
  ]);
  function recordConfigActivity(keys, res, summary) {
    const targets = (Array.isArray(keys) ? keys : []).filter((k) => !UNLOGGED_CONFIG_KEYS.has(k));
    if (Array.isArray(keys) && keys.length > 0 && targets.length === 0) return;
    recordTuiActivity(
      {
        action: 'config',
        targets,
        outcome: res?.ok ? 'ok' : 'failed',
        summary,
        ...(res?.ok ? {} : { error: res?.error || 'write error' }),
      },
      { config: res?.ok && res.config ? res.config : state.config }
    );
  }

  /** Close the remote server at once. A headless session has no other way in, so it exits too. */
  function stopRemoteControl(message) {
    clearInterval(remoteConfigWatch);
    if (!remoteServer) return;
    closeRemoteServer(message);
    if (exited) return;
    if (passedRemoteOpts?.headless) {
      setImmediate(() => triggerExit(0));
      return;
    }
    setNotice('warn', message);
    render();
  }

  function closeRemoteServer(reason) {
    if (!remoteServer) return;
    try {
      remoteServer.close();
    } catch {}
    remoteServer = null;
    state.remoteControl = null;
    recordRemoteLifecycle(`Remote control server stopped: ${reason}`);
  }

  function recordRemoteLifecycle(summary) {
    recordTuiActivity({ action: 'remote', targets: [], outcome: 'ok', summary }, { config: state.config });
  }

  // A session that ever served remote input cannot switch the kill-switch back on: the keystrokes may be remote.
  const isReenableBlocked = () => remoteRequested && readRemoteControlConfig().remoteControlEnabled === false;

  // View switching is navigation: from remote input it applies to this session and is never saved.
  const SESSION_ONLY_REMOTE_KEYS = new Set(['viewMode', 'density']);

  // #584: hint (or auto-sync) stale harness skill copies after a skill update or lockfile refresh.
  const skillUpdateWatcher = createSkillUpdateWatcher({
    state,
    setNotice: (level, text) => setNotice(level, text),
    render: () => render(),
    refreshAfterMutation: (target) => refreshAfterMutation(target),
  });

  function persistConfig(patch) {
    const keys = Object.keys(patch || {});
    if (
      getInputSource() === 'remote' &&
      passedRemoteOpts?.allowMutations !== true &&
      keys.length > 0 &&
      keys.every((k) => SESSION_ONLY_REMOTE_KEYS.has(k))
    ) {
      state.config = { ...state.config, ...patch };
      return { ok: true, config: state.config, path: '', sessionOnly: true };
    }
    if (patch?.remoteControlEnabled === true && isReenableBlocked()) {
      const error = 'Remote control cannot be re-enabled from a remote session; run `hm config remote-control on` in a local shell.';
      setNotice('error', error);
      return { ok: false, code: 'REMOTE_SESSION', error, config: state.config, path: '' };
    }
    // Covers shortcuts too (view, density, icons); one snapshot per Preferences window or session.
    const backup = requestSettingsSnapshot?.(state.settingsModal || state);
    const res = saveConfig(patch, { keepRemoteDisabled: remoteRequested });
    if (res?.ok && res.config?.remoteControlEnabled === false) {
      stopRemoteControl('Remote control disabled');
    }
    recordConfigActivity(Object.keys(patch || {}), res, 'Preferences saved');
    if (!res?.ok) {
      const codePart = res?.code ? ` (${res.code})` : '';
      setNotice('error', `Failed to save config${codePart}: ${res?.error || 'write error'}`);
    } else {
      state.config = res.config || loadConfig();
      if (backup?.ok === false) {
        // After the caller's own success notice, which would otherwise hide this one.
        queueMicrotask(() => {
          if (exited) return;
          setNotice('warn', `Saved, but the settings backup failed: ${backup.error}`);
          render();
        });
      }
    }
    return res;
  }

  function replacePersistedConfig(nextConfig) {
    // "Reset all" restores defaults, which must not quietly turn remote control back on.
    const res = replaceConfigSafe(nextConfig, { keepRemoteDisabled: remoteRequested });
    if (res?.ok && res.config?.remoteControlEnabled === false) {
      stopRemoteControl('Remote control disabled');
    }
    recordConfigActivity([], res, 'Preferences reset');
    if (!res?.ok) {
      const codePart = res?.code ? ` (${res.code})` : '';
      setNotice('error', `Failed to reset config${codePart}: ${res?.error || 'write error'}`);
    } else {
      state.config = res.config || loadConfig();
    }
    return res;
  }

  function rebuildDiscoverCatalog() {
    state.discoverCatalog = buildDiscoverCatalog(state, {
      registry: state.latestRemoteRegistry || undefined,
      ...rawServices.discoverOptions,
    });
  }

  function beginBusy(message) {
    activeBusyOps += 1;
    state.busy = activeBusyOps > 0;
    if (message !== undefined) state.statusMessage = message;
  }

  function endBusy(clearMessage = false) {
    activeBusyOps = Math.max(0, activeBusyOps - 1);
    state.busy = activeBusyOps > 0;
    if (clearMessage && activeBusyOps === 0) state.statusMessage = '';
  }

  function syncSelection(tab = state.tab) {
    syncSelectionForState(state, tab);
  }

  function resetTabSelection(tabIdxOrId = state.tab) {
    const slot = getSelectedSlot(state, tabIdxOrId);
    state.selected[slot] = 0;
    state.selectedKey[slot] = null;
  }

  function getActiveSelectionIdx(tabIdxOrId = state.tab) {
    const slot = getSelectedSlot(state, tabIdxOrId);
    return state.selected[slot] ?? 0;
  }

  function getActiveItem(tabIdxOrId = state.tab) {
    const list = getListForTab(state, tabIdxOrId);
    return list[getActiveSelectionIdx(tabIdxOrId)];
  }

  function setSelection(tab, nextIdx, selOpts = null) {
    if (selOpts?.reuseDerived === true) {
      withDerivedFrame(state, { reuse: true, quiescent: isDataQuiescent() }, () => setSelection(tab, nextIdx));
      return;
    }
    const tid = getTabId(tab, state);
    const slot = getCanonicalTabIndex(tid);
    const list = getListForTab(state, tid);
    if (list.length === 0) {
      state.selected[slot] = 0;
      state.selectedKey[slot] = null;
      return;
    }
    const clamped = Math.max(0, Math.min(nextIdx, list.length - 1));
    if (state.selected[slot] !== clamped) state.inspectorScroll = 0;
    state.selected[slot] = clamped;
    state.selectedKey[slot] = itemKey(tid, list[clamped]);
  }

  function selectVisibleTab(nextIdx) {
    const visible = getVisibleTabs(state);
    if (visible.length === 0) return;
    const clamped = Math.max(0, Math.min(nextIdx, visible.length - 1));
    const target = visible[clamped];
    if (!target) return;
    if (state.tempRevealedTab && target.id !== state.tempRevealedTab) {
      state.tempRevealedTab = null;
      const updated = getVisibleTabs(state);
      const newIdx = updated.findIndex((t) => t.id === target.id);
      state.tab = newIdx >= 0 ? newIdx : 0;
    } else {
      state.tab = clamped;
    }
    state.inspectorScroll = 0;
    state.filtering = false;
  }

  function applyConfigState(
    nextConfig,
    {
      clearSessionViewOverride = false,
      clearSessionIconOverride = false,
      clearSessionMouseOverride = false,
      clearSessionThemeOverride = false,
      clearAllClearableOverrides = false,
    } = {}
  ) {
    const prevTabId = getTabId(state.tab, state);
    const nextOverrides = { ...state.sessionUiOverrides };
    let overridesChanged = false;
    if ((clearSessionViewOverride || clearAllClearableOverrides) && nextOverrides.viewMode) {
      nextOverrides.viewMode = null;
      nextOverrides.viewModeSource = null;
      overridesChanged = true;
    }
    if ((clearSessionIconOverride || clearAllClearableOverrides) && (nextOverrides.icons || nextOverrides.iconOverride || !nextOverrides.iconsCleared)) {
      if (nextOverrides.icons || nextOverrides.iconOverride || clearSessionIconOverride || clearAllClearableOverrides) {
        nextOverrides.icons = null;
        nextOverrides.iconOverride = null;
        nextOverrides.iconsSource = null;
        nextOverrides.iconsCleared = true;
        overridesChanged = true;
      }
    }
    if ((clearSessionMouseOverride || clearAllClearableOverrides) && typeof nextOverrides.mouse === 'boolean') {
      nextOverrides.mouse = null;
      nextOverrides.mouseSource = null;
      overridesChanged = true;
    }
    if ((clearSessionThemeOverride || clearAllClearableOverrides) && nextOverrides.theme) {
      nextOverrides.theme = null;
      nextOverrides.themeSource = null;
      overridesChanged = true;
    }
    if (overridesChanged) {
      state.sessionUiOverrides = nextOverrides;
    }
    state.config = nextConfig;
    state.effectiveUi = resolveEffectiveUi(state.config, state.sessionUiOverrides);

    if (state.tempRevealedTab && state.effectiveUi.visibleTabIds.includes(state.tempRevealedTab)) {
      state.tempRevealedTab = null;
    }

    const vis = getVisibleTabs(state);
    const nextIdx = vis.findIndex((t) => t.id === prevTabId);
    state.tab = nextIdx >= 0 ? nextIdx : 0;
    if (nextIdx < 0) {
      state.tempRevealedTab = null;
      state.detailPopup = null;
    }
    state.inspectorScroll = 0;

    if (state.settingsModal) {
      state.settingsModal.sessionOverrides = { ...state.sessionUiOverrides };
      state.settingsModal.activeIconMode = state.iconInfo?.mode || null;
    }
    updateSpinnerLifecycle();
  }

  function updateSpinnerLifecycle() {
    const reduced = Boolean(getEffectiveUi(state).reducedMotion);
    const needsSpin = !reduced && (state.loading || state.busy || Boolean(state.modal?.running));
    if (needsSpin && !spinTimer) {
      runWithInputSource('local', () => {
        spinTimer = setInterval(() => {
          state.spinIdx = (state.spinIdx + 1) % SPINNER_CYCLE;
          render({ reuseDerived: true });
        }, 120);
      });
    } else if (!needsSpin && spinTimer) {
      clearInterval(spinTimer);
      spinTimer = null;
    }
  }

  function syncTerminalOsc() {
    if ((!oscTitleEnabled && !oscProgressEnabled) || exited) return;
    let out = '';
    if (oscTitleEnabled) {
      const nextTitle = formatOscTitle(buildTerminalTabTitle(state));
      if (nextTitle !== lastOscTitle) {
        out += nextTitle;
        lastOscTitle = nextTitle;
      }
    }
    if (oscProgressEnabled) {
      const rawProg = buildTerminalProgressSequence(state);
      const nextProg =
        rawProg === ''
          ? lastOscProgress && lastOscProgress !== OSC_PROGRESS_CLEAR
            ? OSC_PROGRESS_CLEAR
            : lastOscProgress
          : rawProg;
      if (nextProg !== lastOscProgress) {
        out += nextProg;
        lastOscProgress = nextProg;
      }
    }
    if (out) {
      stdout.write(out);
    }
  }

  function render(renderOpts = {}) {
    if (exited || tuiSuspended) return;
    streamRepaint.notePainted();
    // One derived-view cache per frame; spinner ticks, coalesced stream repaints, and pure
    // selection moves keep the previous frame's lists while the state revision is unchanged (#270).
    const reuse = Boolean(renderOpts && typeof renderOpts === 'object' && renderOpts.reuseDerived === true);
    withDerivedFrame(state, { reuse, quiescent: isDataQuiescent() }, () => renderFrameNow(renderOpts));
  }

  // Scans, version checks, and background hydration write harness/WSL fields in place across
  // awaits. While any of them runs, every frame rebuilds its lists so the screen and the item a
  // handler acts on never disagree.
  function isDataQuiescent() {
    return !state.loading && !state.busy && activeBusyOps === 0 && bgHydrationController === null;
  }

  // Paint timing for `hm remote soak` (#446).
  let firstPaintMs = null;
  const paintProbes = new Set();

  function renderFrameNow(renderOpts) {
    for (const t of ALL_TABS) syncSelection(t.id);
    updateSpinnerLifecycle();
    const cols = stdout.columns || 110;
    const rows = stdout.rows || 30;
    lastCols = cols;
    lastRows = rows;
    trackRenderedModals();
    const nextHitMap = {};
    const frame = renderFrame(state, cols, rows, nextHitMap);
    lastRenderedFrame = frame;
    lastRenderedModal = getTopActiveModal(state);
    // QA tooling sees every paint, including ones the next paint replaces at once (#444).
    opts.onFrame?.(frame, cols, rows);
    lastHitMap = nextHitMap;
    const forceFullRedraw = Boolean(renderOpts && typeof renderOpts === 'object' && renderOpts.fullRedraw === true);
    const diffRes = buildFrameDiffPayload(prevFrameState, frame, cols, rows, { fullRedraw: forceFullRedraw });
    prevFrameState = diffRes.nextState;
    // Atomic synchronized output to eliminate flicker in Windows Terminal
    if (diffRes.output) {
      stdout.write(diffRes.output);
      firstPaintMs ??= process.uptime() * 1000;
      for (const probe of paintProbes) probe();
    }
    syncTerminalOsc();
    remoteServer?.notifyRender?.();
  }

  // Dialogs that remote input opened or touched. A local key acting on one is still gated, so remote
  // input cannot stage a change and leave the person at the keyboard to commit it.
  const remoteModals = new WeakSet();
  const renderedModals = new WeakSet();
  // Only a dialog's first paint tells who opened it: background work that remote input started
  // (a refresh) repaints later, over dialogs the person at the keyboard opened.
  function trackRenderedModals() {
    const remote = getInputSource() === 'remote';
    for (const [prop] of MODAL_PRECEDENCE) {
      const modal = state[prop];
      if (!modal || typeof modal !== 'object' || renderedModals.has(modal)) continue;
      renderedModals.add(modal);
      if (remote) remoteModals.add(modal);
    }
  }
  const getTopModalObject = () => {
    const entry = MODAL_PRECEDENCE.find(([prop]) => state[prop]);
    const value = entry ? state[entry[0]] : null;
    return value && typeof value === 'object' ? value : null;
  };
  function markRemoteModals() {
    for (const [prop] of MODAL_PRECEDENCE) {
      if (state[prop] && typeof state[prop] === 'object') remoteModals.add(state[prop]);
    }
  }
  function dispatchInput(source, fn) {
    const top = getTopModalObject();
    const effective = source === 'remote' || (top && remoteModals.has(top)) ? 'remote' : 'local';
    return runWithInputSource(effective, () => {
      if (effective === 'remote') markRemoteModals();
      return fn(effective);
    });
  }

  function onResize() {
    resetFrameBuffer();
    render({ fullRedraw: true });
  }

  function syncSettingsHarnessesSafe(sm, harnesses) {
    if (!sm) return;
    if (cachedSettingsModule) {
      cachedSettingsModule.syncSettingsModalHarnesses(sm, harnesses);
      return;
    }
    loadSettingsModule()
      .then((mod) => {
        if (!exited && state.settingsModal === sm) {
          mod.syncSettingsModalHarnesses(sm, state.harnesses);
          render();
        }
      })
      .catch(() => {});
  }

  function recomputeDoctorDiagnostics() {
    if (!cachedDoctorWorkerModule) {
      loadDoctorWorkerModule()
        .then(() => {
          if (!exited) {
            recomputeDoctorDiagnostics();
            render();
          }
        })
        .catch(() => {});
      return;
    }
    const inMem = cachedDoctorWorkerModule.computeInMemoryDoctorDiagnostics({
      harnesses: state.harnesses,
      artifacts: state.artifacts,
      ecosystem: state.ecosystem,
      desktopInfo: state.desktopInfo,
      detectDesktopApps: state.detectDesktopApps,
    });
    const merged = cachedDoctorWorkerModule.mergeDoctorDiagnostics(inMem, cachedFsDoctor);
    merged.pendingFsScan = !doctorFsReady;
    state.doctorDiagnostics = merged;
  }

  async function runOffThreadDoctorForRefresh(reqId, signal) {
    if (exited || signal?.aborted || !refreshTracker.isCurrent(reqId)) return;
    const runner = await ensureDoctorRunner();
    if (exited || signal?.aborted || !refreshTracker.isCurrent(reqId)) return;
    // #595: Node.js EOL / Active LTS findings (cached LTS metadata, else one bounded fetch). The
    // synchronous distro package-owner queries run in the Doctor worker, never on the render thread.
    const nodeRuntime = await import('./node-runtime.js')
      .then((m) => m.resolveNodeRuntime({ signal, env, osPkgResolver: null }))
      .catch(() => null);
    if (exited || signal?.aborted || !refreshTracker.isCurrent(reqId)) return;
    const { stale, diagnostics } = await runner.run({
      harnesses: state.harnesses,
      artifacts: state.artifacts,
      ecosystem: state.ecosystem,
      desktopInfo: state.desktopInfo,
      detectDesktopApps: state.detectDesktopApps,
      nodeRuntime,
      signal,
    });
    if (stale || !diagnostics || exited || signal?.aborted || !refreshTracker.isCurrent(reqId)) return;
    cachedFsDoctor = diagnostics;
    doctorFsReady = true;
    if (hasCustomDoctorService) {
      state.doctorDiagnostics = { ...diagnostics, pendingFsScan: false };
    } else {
      const doctorMod = await loadDoctorWorkerModule();
      const inMem = doctorMod.computeInMemoryDoctorDiagnostics({
        harnesses: state.harnesses,
        artifacts: state.artifacts,
        ecosystem: state.ecosystem,
        desktopInfo: state.desktopInfo,
        detectDesktopApps: state.detectDesktopApps,
      });
      const merged = doctorMod.mergeDoctorDiagnostics(inMem, cachedFsDoctor);
      merged.pendingFsScan = false;
      state.doctorDiagnostics = merged;
    }
    render();
  }

  function scheduleBackgroundHydration(
    reqId,
    hostReadyPromise = Promise.resolve(),
    startWipeMarker = readInventoryWipeMarker()
  ) {
    cancelBackgroundHydration();
    const bgReqId = bgHydrationTracker.next();
    const controller = new AbortController();
    bgHydrationController = controller;
    const { signal } = controller;
    const desktopGen = desktopToggleTracker.next();
    const inventoryGen = inventoryGeneration;
    const bgErrors = [];

    const isStillValid = () =>
      !exited && !signal.aborted && bgHydrationTracker.isCurrent(bgReqId) && refreshTracker.isCurrent(reqId);

    const recordBgError = (label, err) => {
      if (!isStillValid()) return;
      bgErrors.push(`${label}: ${err?.message || err}`);
    };

    const promise = (async () => {
      // Yield past Frame 1 so initial render and pending keypresses execute before heavy scans start.
      await yieldToEventLoop(signal);
      if (!isStillValid()) return { errors: bgErrors };

      const desktopTask = state.detectDesktopApps
        ? Promise.resolve()
            .then(() => scanDesktopApps({ signal }))
            .then((desktopInfo) => {
              if (!isStillValid() || !desktopToggleTracker.isCurrent(desktopGen) || !state.detectDesktopApps) return;
              if (desktopInfo) {
                const desktopPatch = patchInventoryBucket(state, 'desktopApps', state.desktopInfo?.apps, desktopInfo.apps);
                const installedIds = new Set((desktopInfo.installed || []).map((a) => a?.id));
                state.desktopInfo = {
                  ...desktopInfo,
                  apps: desktopPatch.items,
                  installed: desktopPatch.items.filter((a) => a && installedIds.has(a.id)),
                };
                if (inventoryGen === inventoryGeneration) inventoryLive.desktopApps = state.desktopInfo;
                attachDesktopApps(state.harnesses, state.desktopInfo);
                if (state.processInfo) {
                  attachProcessInfo(state.harnesses, state.desktopInfo, state.processInfo);
                }
                recomputeDoctorDiagnostics();
                rebuildDiscoverCatalog();
                render();
              }
            })
            .catch((err) => recordBgError('Desktop scan', err))
        : Promise.resolve().then(() => {
            if (!isStillValid() || !desktopToggleTracker.isCurrent(desktopGen)) return;
            state.desktopInfo = { apps: [], installed: [], appxAvailable: false };
            attachDesktopApps(state.harnesses, null);
          });

      const processTask = Promise.resolve()
        .then(() => scanRunningProcesses({ signal }))
        .then(async (processInfo) => {
          if (!isStillValid()) return;
          if (processInfo) {
            state.processInfo = processInfo;
            markInventoryBucketStreamed(state, 'processes');
            attachProcessInfo(state.harnesses, state.detectDesktopApps ? state.desktopInfo : null, state.processInfo);
            try {
              const shouldProbeMux =
                typeof rawServices.listLiveMuxPanes === 'function' ||
                typeof rawServices.scanRunningProcesses !== 'function';
              if (shouldProbeMux) {
                // Same generation counter as `refreshLiveMuxPanes` in `tui/actions.js`
                const muxGen = (state.muxRefreshGen = (Number(state.muxRefreshGen) || 0) + 1);
                const muxRes = await listLiveMuxPanesService({ env, signal });
                if (isStillValid() && muxGen === state.muxRefreshGen) {
                  const joined = joinProcessesWithMuxPanes(state.processInfo, muxRes?.panes || [], {
                    harnesses: state.harnesses,
                  });
                  state.muxPanes = joined.matchedPanes;
                }
              }
            } catch {}
            if (isStillValid()) render();
          }
        })
        .catch((err) => recordBgError('Process scan', err));

      // Offload ecosystem scan off the main event loop and wire AbortSignal so exit/superseding refreshes cancel cleanly.
      const ecosystemTask = Promise.resolve()
        .then(() => {
          if (!isStillValid()) return null;
          return runEcosystemScan({ signal });
        })
        .then((eco) => {
          if (!isStillValid() || !eco) return;
          state.ecosystem = eco;
          skillUpdateWatcher.onEcosystemRefreshed(eco);
          if (inventoryGen === inventoryGeneration) inventoryLive.ecosystem = eco;
          markInventoryBucketStreamed(state, 'ecosystem');
          recomputeDoctorDiagnostics();
          rebuildDiscoverCatalog();
          render();
        })
        .catch((err) => recordBgError('Ecosystem scan', err));

      // Run FS-bound Doctor diagnostics at most ONCE per refresh generation off the main thread,
      // once host harnesses + disk footprints + desktop + ecosystem have hydrated.
      const doctorTask = Promise.all([desktopTask, ecosystemTask, hostReadyPromise])
        .then(() => {
          if (!isStillValid()) return;
          return runOffThreadDoctorForRefresh(reqId, signal);
        })
        .catch((err) => recordBgError('Doctor scan', err));

      await Promise.all([desktopTask, processTask, ecosystemTask, doctorTask]);
      if (isStillValid()) persistInventoryCache(inventoryGen, startWipeMarker);
      if (bgErrors.length > 0 && isStillValid()) {
        setNotice('warn', `Background refresh partial error (${bgErrors.join('; ')})`);
        render();
      }
      return { errors: bgErrors };
    })()
      .catch((err) => {
        recordBgError('Background hydration', err);
        return { errors: bgErrors };
      })
      .finally(() => {
        if (bgHydrationController === controller) {
          bgHydrationController = null;
        }
      });

    bgHydrationPromise = promise;
    return promise;
  }

  async function refreshAll(forceOnline = false, refreshOpts = {}) {
    let runPromise;
    runPromise = (async () => {
    const deferBackgroundScans = Boolean(refreshOpts && typeof refreshOpts === 'object' && refreshOpts.deferBackgroundScans);
    const suppressRefreshNotice = Boolean(refreshOpts && typeof refreshOpts === 'object' && refreshOpts.suppressRefreshNotice);
    // Tiered scopes (#266): `scope: 'local'` never opens a socket; `bypassCaches` drops every cache first.
    const localOnly = !forceOnline && Boolean(refreshOpts && typeof refreshOpts === 'object' && refreshOpts.scope === 'local');
    const bypassCaches = forceOnline && Boolean(refreshOpts && typeof refreshOpts === 'object' && refreshOpts.bypassCaches);
    const reqId = refreshTracker.next();
    const catalogGen = catalogTracker.next();
    if (bypassCaches) invalidateInventory();
    const inventoryGen = inventoryGeneration;
    const startWipeMarker = readInventoryWipeMarker();
    doctorFsReady = false;
    cancelRefreshAbort();
    cancelBackgroundHydration();
    const refreshCtrl = new AbortController();
    try {
      setMaxListeners(0, refreshCtrl.signal);
    } catch {}
    refreshAbortController = refreshCtrl;
    const { signal } = refreshCtrl;
    let resolveHostReady = null;
    const hostReadyPromise = new Promise((resolve) => {
      resolveHostReady = resolve;
    });
    const markHostReady = () => {
      if (resolveHostReady) {
        const fn = resolveHostReady;
        resolveHostReady = null;
        fn();
      }
    };
    state.catalogGen = catalogGen;
    state.loading = state.harnesses.length === 0;
    beginBusy(
      bypassCaches
        ? 'Refreshing everything (bypassing caches)…'
        : forceOnline
          ? 'Refreshing online versions…'
          : localOnly
            ? 'Scanning local host…'
            : 'Scanning harnesses…'
    );
    render();

    try {
      if (!forceOnline && state.harnesses.length === 0) {
        const fast = await scanHostHarnessesFast().catch(() => null);
        if (exited || signal.aborted || !refreshTracker.isCurrent(reqId)) return;
        if (fast && Array.isArray(fast.harnesses)) {
          applyConfigPinsAndIgnores(fast.harnesses, loadConfig());
          state.harnesses = fast.harnesses;
          state.artifacts = Array.isArray(fast.artifacts) ? fast.artifacts : [];
          if (state.settingsModal) {
            syncSettingsHarnessesSafe(state.settingsModal, state.harnesses);
          }
          await loadDoctorWorkerModule();
          if (exited || signal.aborted || !refreshTracker.isCurrent(reqId)) return;
          state.loading = false;
          recomputeDoctorDiagnostics();
          rebuildDiscoverCatalog();
          state.statusMessage = 'Refreshing versions…';
          render();
        }
      }

      // Hydrate desktop apps, running processes, full ecosystem, and off-thread Doctor asynchronously
      // past Frame 1 so initial interactivity and keypress handling are never blocked.
      const bgPromise = scheduleBackgroundHydration(reqId, hostReadyPromise, startWipeMarker);

      // Stream each discovery bucket into the UI as it resolves (#260): no bucket waits for the slowest scanner.
      const isRefreshCurrent = () => !exited && !signal.aborted && refreshTracker.isCurrent(reqId);
      let harnesses = null;
      const harnessTask = Promise.resolve(
        bypassCaches ? scanHostHarnesses({ bypassVersionCache: true }) : scanHostHarnesses()
      ).then(async (res) => {
        if (!isRefreshCurrent()) return;
        if (!Array.isArray(res?.harnesses)) throw new Error('host scan returned no harness list');
        const scanned = res.harnesses;
        if (state.detectDesktopApps && state.desktopInfo) {
          attachDesktopApps(scanned, state.desktopInfo);
        } else {
          attachDesktopApps(scanned, null);
        }
        if (state.processInfo) {
          attachProcessInfo(scanned, state.detectDesktopApps ? state.desktopInfo : null, state.processInfo);
        }
        const latestRefreshCfg = loadConfig();
        applyConfigPinsAndIgnores(scanned, latestRefreshCfg);
        if (state.config && typeof state.config === 'object') {
          state.config = {
            ...state.config,
            pinnedVersions: latestRefreshCfg.pinnedVersions,
            ignoredHarnesses: latestRefreshCfg.ignoredHarnesses,
          };
        }
        // Harness rows carry attached desktop/process objects: compare the scan identity only and always take the live rows.
        harnesses = patchInventoryBucket(state, 'harnesses', state.harnesses, scanned, {
          signatureOf: harnessRowSignature,
          reuseUnchanged: false,
        }).items;
        state.harnesses = harnesses;
        markBucketFresh(state, 'local');
        refreshInventoryStale();
        if (inventoryGen === inventoryGeneration) inventoryLive.harnesses = harnesses;
        state.artifacts = Array.isArray(res?.artifacts) ? res.artifacts : [];
        if (state.settingsModal) {
          syncSettingsHarnessesSafe(state.settingsModal, state.harnesses);
        }
        await loadDoctorWorkerModule();
        if (!isRefreshCurrent()) return;
        recomputeDoctorDiagnostics();
        // Always rebuild Discover from (latestRemoteRegistry, latest host inventory) when a fresh host scan commits
        rebuildDiscoverCatalog();
        state.loading = false;
        render();
      });
      const wslListTask = Promise.resolve(listWslDistros({ signal })).then((wslInfo) => {
        if (!isRefreshCurrent()) return;
        state.wslInfo = wslInfo;
        markInventoryBucketStreamed(state, 'wsl');
        render();
      });
      const utilityTask = Promise.resolve(
        scanInstalledUtilitiesAsync({
          registry: state.latestRemoteRegistry || undefined,
          probeVersions: true,
          signal,
          ...(bypassCaches ? { useVersionCache: false } : {}),
        })
      ).then((utilities) => {
        if (!isRefreshCurrent()) return;
        if (!Array.isArray(utilities)) throw new Error('utility scan returned no list');
        state.utilities = patchInventoryBucket(state, 'utilities', state.utilities, utilities).items;
        if (inventoryGen === inventoryGeneration) inventoryLive.utilities = state.utilities;
        refreshInventoryStale();
        rebuildDiscoverCatalog();
        render();
      });
      await Promise.all([harnessTask, wslListTask, utilityTask]);
      if (!isRefreshCurrent() || !harnesses) return;

      if (!state.detectDesktopApps) {
        state.desktopInfo = { apps: [], installed: [], appxAvailable: false };
      }
      state.loading = false;
      state.statusMessage = localOnly ? 'Reading cached versions…' : 'Checking latest versions…';
      render();

      const footprintTask = Promise.resolve()
        .then(() => attachDiskFootprints(harnesses, { signal }))
        .then(() => {
          if (!exited && !signal.aborted && refreshTracker.isCurrent(reqId)) {
            render();
          }
        })
        .catch(() => {})
        .finally(() => {
          markHostReady();
        });

      const activeCfg = loadConfig();
      const shouldRefreshCatalog = !localOnly && catalogTracker.isCurrent(catalogGen);
      let regRes = null;
      let regError = null;
      if (localOnly) {
        // Zero network: upstream versions come from version-cache.json, the registry and self-update stay as they are.
        hydrateFromVersionCache(state.harnesses);
        await Promise.all([footprintTask, checkUtilityLatestVersions(state.utilities, { cacheOnly: true })]);
      }
      await Promise.all(localOnly ? [] : [
        footprintTask,
        checkLatestVersions(state.harnesses, { force: forceOnline, env }),
        checkUtilityLatestVersions(state.utilities, { force: forceOnline, env }),
        checkSelfUpdate({ force: forceOnline, env }).then((su) => {
          if (!exited && refreshTracker.isCurrent(reqId)) state.selfUpdate = mergeSelfUpdate(state.selfUpdate, su);
        }),
        shouldRefreshCatalog
          ? refreshRemoteRegistry({ force: forceOnline, registryUrl: activeCfg.registryUrl || undefined, env })
              .then((r) => {
                regRes = r;
              })
              .catch((err) => {
                regError = err;
              })
          : Promise.resolve(),
      ]);
      if (exited || signal.aborted || !refreshTracker.isCurrent(reqId)) return;
      if (!localOnly) {
        markInventoryBucketStreamed(state, 'versions');
        const hasFreshVersion = state.harnesses.some((h) => h?.latestCheckStatus === 'fresh');
        const hasOfflineVersion = state.harnesses.some((h) => h?.latestCheckStatus === 'offline');
        if (hasFreshVersion) {
          markBucketFresh(state, 'versions', forceOnline ? Date.now() : oldestLatestCheckedAt(state.harnesses));
        } else if (!hasOfflineVersion) {
          markBucketFresh(state, 'versions', oldestLatestCheckedAt(state.harnesses));
        }
      }
      const postCheckCfg = loadConfig();
      applyConfigPinsAndIgnores(state.harnesses, postCheckCfg);
      if (state.config && typeof state.config === 'object') {
        state.config = {
          ...state.config,
          pinnedVersions: postCheckCfg.pinnedVersions,
          ignoredHarnesses: postCheckCfg.ignoredHarnesses,
        };
      }
      if (state.settingsModal) {
        syncSettingsHarnessesSafe(state.settingsModal, state.harnesses);
      }
      if (shouldRefreshCatalog && catalogTracker.isCurrent(catalogGen)) {
        if (regRes?.registry) {
          state.latestRemoteRegistry = regRes.registry;
          if (regRes.ok && !regRes.cached) {
            const refreshedUtils = await scanInstalledUtilitiesAsync({
              registry: regRes.registry,
              installedHarnesses: state.harnesses,
              probeVersions: true,
              env,
              signal,
            });
            if (exited || signal.aborted || !refreshTracker.isCurrent(reqId) || !catalogTracker.isCurrent(catalogGen)) return;
            await checkUtilityLatestVersions(refreshedUtils, { force: forceOnline, env });
            if (exited || signal.aborted || !refreshTracker.isCurrent(reqId) || !catalogTracker.isCurrent(catalogGen)) return;
            state.utilities = patchInventoryBucket(state, 'utilities', state.utilities, refreshedUtils).items;
            if (inventoryGen === inventoryGeneration) inventoryLive.utilities = state.utilities;
          }
        }
        rebuildDiscoverCatalog();
      }
      persistInventoryCache(inventoryGen, startWipeMarker);

      // Auto-scan only WSL distros that are ALREADY running (never auto-wake stopped distros).
      // When forceOnline is true (e.g. manual [r] or after closing a WSL update modal), rescan running distros too.
      const wslProbeTargets = (state.wslInfo.distros || []).filter((d) => {
        const existing = state.wslScans.get(d.name);
        return d.state === 'Running' && (forceOnline || !existing || existing.cached);
      });
      if (wslProbeTargets.length > 0) {
        const WSL_PROBE_CONCURRENCY = 2;
        let nextIdx = 0;
        const workerCount = Math.min(WSL_PROBE_CONCURRENCY, wslProbeTargets.length);
        await Promise.all(
          Array.from({ length: workerCount }, async () => {
            while (nextIdx < wslProbeTargets.length) {
              if (exited || signal.aborted || !refreshTracker.isCurrent(reqId)) return;
              const d = wslProbeTargets[nextIdx++];
              const res = await scanWslDistro(d.name, { signal });
              if (exited || signal.aborted || !refreshTracker.isCurrent(reqId)) return;
              state.wslScans.set(d.name, res);
            }
          })
        );
        if (exited || signal.aborted || !refreshTracker.isCurrent(reqId)) return;
        markBucketFresh(state, 'wsl');
      }

      let bgRes = null;
      if (!deferBackgroundScans) {
        bgRes = await bgPromise;
        if (exited || signal.aborted || !refreshTracker.isCurrent(reqId)) return;
      }

      if (forceOnline && !exited && refreshTracker.isCurrent(reqId)) {
        const catalogCurrent = catalogTracker.isCurrent(catalogGen);
        const summary = summarizeManualRefreshNotice({
          regRes: catalogCurrent ? regRes : null,
          regError: catalogCurrent ? regError : null,
          catalogSuperseded: !catalogCurrent,
          harnesses: state.harnesses,
        });
        if (bgRes?.errors?.length) {
          const warnText = `${summary.text} (${bgRes.errors.join('; ')})`;
          if (suppressRefreshNotice) {
            recordNoticeHistoryOnly('warn', warnText);
          } else {
            setNotice('warn', warnText);
          }
        } else if (suppressRefreshNotice) {
          if (summary.level === 'warn' || summary.level === 'error') {
            recordNoticeHistoryOnly(summary.level, summary.text);
          }
        } else {
          setNotice(summary.level, summary.text);
        }
      } else if (localOnly && !suppressRefreshNotice && !exited && refreshTracker.isCurrent(reqId)) {
        if (bgRes?.errors?.length) {
          setNotice('warn', `Local host refreshed with errors (${bgRes.errors.join('; ')})`);
        } else {
          setNotice('ok', 'Local host refreshed (no network; upstream versions unchanged)');
        }
      }
    } catch (err) {
      if (!exited && refreshTracker.isCurrent(reqId)) {
        state.loading = false;
        setNotice('error', `Refresh failed: ${err?.message || err}`);
      }
    } finally {
      markHostReady();
      if (refreshAbortController === refreshCtrl) {
        refreshAbortController = null;
      }
      if (refreshTracker.isCurrent(reqId)) {
        state.loading = false;
      }
      if (refreshTracker.isCurrent(reqId)) refreshInventoryStale();
      if (state.inventoryRefreshing) {
        // The cached-inventory indicator clears once the deferred background buckets settle too.
        Promise.resolve(bgHydrationPromise)
          .catch(() => {})
          .then(() => {
            if (exited || !refreshTracker.isCurrent(reqId)) return;
            state.inventoryRefreshing = false;
            render();
          });
      }
      if (activeRefreshPromise === runPromise) {
        activeRefreshPromise = null;
      }
      endBusy(refreshTracker.isCurrent(reqId));
      render();
    }
    })();
    activeRefreshPromise = runPromise;
    return runPromise;
  }

  /** Wait for a running full refresh, so a narrower refresh never races its wholesale row replacement. */
  async function settleActiveRefresh() {
    if (activeRefreshPromise) await activeRefreshPromise.catch(() => {});
  }

  /** Scope `versions` (#266): upstream versions, registry and self-update only. No host disk or PATH scan. */
  async function refreshVersionsOnly() {
    await settleActiveRefresh();
    if (exited) return;
    const reqId = refreshTracker.current();
    const catalogGen = catalogTracker.next();
    const inventoryGen = inventoryGeneration;
    const startWipeMarker = readInventoryWipeMarker();
    state.catalogGen = catalogGen;
    // Registered with the targeted controllers, so a full refresh or exit cancels the in-flight checks.
    const controller = new AbortController();
    targetRefreshControllers.add(controller);
    const { signal } = controller;
    const stillCurrent = () => !exited && !signal.aborted && refreshTracker.current() === reqId;
    beginBusy('Refreshing upstream versions…');
    render();
    try {
      const activeCfg = loadConfig();
      let regRes = null;
      let regError = null;
      await Promise.all([
        checkLatestVersions(state.harnesses, { force: true, env, signal }),
        checkUtilityLatestVersions(state.utilities, { force: true, env, signal }),
        checkSelfUpdate({ force: true, env }).then((su) => {
          if (stillCurrent()) state.selfUpdate = mergeSelfUpdate(state.selfUpdate, su);
        }),
        refreshRemoteRegistry({ force: true, registryUrl: activeCfg.registryUrl || undefined, env })
          .then((r) => {
            regRes = r;
          })
          .catch((err) => {
            regError = err;
          }),
      ]);
      if (!stillCurrent()) return;
      applyConfigPinsAndIgnores(state.harnesses, loadConfig());
      markInventoryBucketStreamed(state, 'versions');
      if (state.harnesses.some((h) => h?.latestCheckStatus === 'fresh')) {
        markBucketFresh(state, 'versions');
      }
      const catalogCurrent = catalogTracker.isCurrent(catalogGen);
      if (catalogCurrent && regRes?.registry) state.latestRemoteRegistry = regRes.registry;
      await loadDoctorWorkerModule();
      if (!stillCurrent()) return;
      recomputeDoctorDiagnostics();
      rebuildDiscoverCatalog();
      persistInventoryCache(inventoryGen, startWipeMarker);
      const summary = summarizeManualRefreshNotice({
        regRes: catalogCurrent ? regRes : null,
        regError: catalogCurrent ? regError : null,
        catalogSuperseded: !catalogCurrent,
        harnesses: state.harnesses,
      });
      setNotice(summary.level, summary.text);
    } catch (err) {
      if (stillCurrent()) setNotice('error', `Version refresh failed: ${err?.message || err}`);
    } finally {
      const current = stillCurrent();
      targetRefreshControllers.delete(controller);
      endBusy(current);
      render();
    }
  }

  /**
   * Targeted refresh (#266): re-probe one harness, utility, WSL distro or bucket and patch it in place.
   * Nothing else is rescanned. Selection, scroll and filter stay where they are.
   * `target` comes from `resolveRefreshTarget`; `{ quiet: true }` keeps the status bar silent (post-mutation).
   */
  async function refreshTarget(target, targetOpts = {}) {
    const quiet = Boolean(targetOpts && targetOpts.quiet);
    if (!target || target.kind === 'local') {
      return refreshAll(false, { scope: 'local', suppressRefreshNotice: quiet });
    }
    if (target.kind === 'wsl' && !target.running) {
      // Never wake a stopped distro from a refresh: starting it stays an explicit action.
      if (!quiet) setNotice('info', `${target.name} is stopped. Press [w] to start and scan it.`);
      render();
      return undefined;
    }
    if (target.kind === 'bucket' && target.bucket === 'desktopApps' && !state.detectDesktopApps) {
      if (!quiet) setNotice('info', 'Desktop app detection is off. Press [a] to turn it on.');
      render();
      return undefined;
    }
    await settleActiveRefresh();
    if (exited) return undefined;
    const reqId = refreshTracker.current();
    const inventoryGen = inventoryGeneration;
    const startWipeMarker = readInventoryWipeMarker();
    const controller = new AbortController();
    targetRefreshControllers.add(controller);
    const { signal } = controller;
    const stillCurrent = () => !exited && !signal.aborted && refreshTracker.current() === reqId;
    const startedAt = Date.now();
    let fallbackToLocal = false;
    beginBusy(`Refreshing ${target.name}…`);
    render();
    try {
      if (target.kind === 'harness') {
        const res = await scanHostHarnesses({ onlyIds: [target.id], bypassVersionCache: true, signal });
        if (!stillCurrent()) return undefined;
        const row = Array.isArray(res?.harnesses) ? res.harnesses.find((h) => h?.id === target.id) : null;
        if (!row) {
          fallbackToLocal = true;
          return undefined;
        }
        const desktopInfo = state.detectDesktopApps ? state.desktopInfo : null;
        attachDesktopApps([row], desktopInfo || null);
        if (state.processInfo) attachProcessInfo([row], desktopInfo, state.processInfo);
        await Promise.all([
          checkLatestVersions([row], { force: true, env, signal }),
          Promise.resolve()
            .then(() => attachDiskFootprints([row], { signal }))
            .catch(() => {}),
        ]);
        await loadDoctorWorkerModule();
        if (!stillCurrent()) return undefined;
        const idx = state.harnesses.findIndex((h) => h?.id === target.id);
        state.harnesses = idx >= 0 ? state.harnesses.map((h, i) => (i === idx ? row : h)) : [...state.harnesses, row];
        if (inventoryGen === inventoryGeneration && !state.harnesses.some((h) => h?.fromInventoryCache)) {
          inventoryLive.harnesses = state.harnesses;
        }
      } else if (target.kind === 'utility') {
        const list = await scanInstalledUtilitiesAsync({
          registry: state.latestRemoteRegistry || undefined,
          installedHarnesses: state.harnesses,
          probeVersions: true,
          useVersionCache: false,
          onlyIds: [target.id],
          env,
          signal,
        });
        if (!stillCurrent()) return undefined;
        const row = Array.isArray(list) ? list.find((u) => u?.id === target.id) : null;
        if (!row) {
          fallbackToLocal = true;
          return undefined;
        }
        await checkUtilityLatestVersions([row], { force: true, env, signal });
        await loadDoctorWorkerModule();
        if (!stillCurrent()) return undefined;
        const idx = state.utilities.findIndex((u) => u?.id === target.id);
        state.utilities = idx >= 0 ? state.utilities.map((u, i) => (i === idx ? row : u)) : [...state.utilities, row];
        if (inventoryGen === inventoryGeneration && !state.utilities.some((u) => u?.fromInventoryCache)) {
          inventoryLive.utilities = state.utilities;
        }
      } else if (target.kind === 'wsl') {
        const res = await scanWslDistro(target.distro, { signal });
        if (!stillCurrent()) return undefined;
        state.wslScans.set(target.distro, res);
        markBucketFresh(state, 'wsl');
      } else if (target.kind === 'bucket' && target.bucket === 'desktopApps') {
        const desktopInfo = await scanDesktopApps({ signal });
        if (!stillCurrent() || !state.detectDesktopApps || !desktopInfo) return undefined;
        const desktopPatch = patchInventoryBucket(state, 'desktopApps', state.desktopInfo?.apps, desktopInfo.apps);
        const installedIds = new Set((desktopInfo.installed || []).map((a) => a?.id));
        state.desktopInfo = {
          ...desktopInfo,
          apps: desktopPatch.items,
          installed: desktopPatch.items.filter((a) => a && installedIds.has(a.id)),
        };
        if (inventoryGen === inventoryGeneration) inventoryLive.desktopApps = state.desktopInfo;
        attachDesktopApps(state.harnesses, state.desktopInfo);
        if (state.processInfo) attachProcessInfo(state.harnesses, state.desktopInfo, state.processInfo);
      } else if (target.kind === 'bucket' && target.bucket === 'ecosystem') {
        const eco = await runEcosystemScan({ signal });
        if (!stillCurrent() || !eco) return undefined;
        state.ecosystem = eco;
        skillUpdateWatcher.onEcosystemRefreshed(eco);
        if (inventoryGen === inventoryGeneration) inventoryLive.ecosystem = eco;
        markInventoryBucketStreamed(state, 'ecosystem');
      } else {
        fallbackToLocal = true;
        return undefined;
      }
      // Pins and ignores saved by another process apply to every row: it is one config read, no rescan (#305).
      const latestCfg = loadConfig();
      applyConfigPinsAndIgnores(state.harnesses, latestCfg);
      if (state.config && typeof state.config === 'object') {
        state.config = {
          ...state.config,
          pinnedVersions: latestCfg.pinnedVersions,
          ignoredHarnesses: latestCfg.ignoredHarnesses,
        };
      }
      if (state.settingsModal) syncSettingsHarnessesSafe(state.settingsModal, state.harnesses);
      refreshInventoryStale();
      recomputeDoctorDiagnostics();
      rebuildDiscoverCatalog();
      persistInventoryCache(inventoryGen, startWipeMarker);
      if (!quiet) setNotice('ok', `Refreshed ${target.name} (${Date.now() - startedAt}ms)`);
    } catch (err) {
      if (stillCurrent()) setNotice('error', `Refresh of ${target.name} failed: ${err?.message || err}`);
    } finally {
      targetRefreshControllers.delete(controller);
      endBusy(stillCurrent() && !fallbackToLocal);
      render();
    }
    if (fallbackToLocal && !exited) {
      // The row is not in the catalog any more (or the scan returned nothing): rescan the local host.
      return refreshAll(false, { scope: 'local', suppressRefreshNotice: quiet });
    }
    return undefined;
  }

  /** `r` (#266): refresh the selected item only, or the local host when nothing is selected. */
  function refreshSelected() {
    const tid = getTabId(state.tab, state);
    return refreshTarget(resolveRefreshTarget(getActiveItem(tid), tid));
  }

  /** `R` (#266): full hard refresh. Every cache is bypassed; stopped WSL distros still never wake. */
  function refreshEverything(everythingOpts = {}) {
    return refreshAll(true, { ...everythingOpts, bypassCaches: true });
  }

  /**
   * Post-mutation refresh (#266): re-probe only what the action touched. `target` is a modal `versionTarget`
   * (`harness`, `utility`, `wsl`, `self`) or a refresh target; without one the local host is rescanned, offline.
   */
  async function refreshAfterMutation(target = null) {
    if ((target?.kind === 'harness' || target?.kind === 'utility') && target.id) {
      return refreshTarget({ kind: target.kind, id: target.id, name: target.name || target.id }, { quiet: true });
    }
    if (target?.kind === 'wsl' && target.distro) {
      return refreshTarget(
        { kind: 'wsl', distro: target.distro, running: true, name: `WSL ${target.distro}` },
        { quiet: true }
      );
    }
    if (target?.kind === 'bucket') return refreshTarget(target, { quiet: true });
    if (target?.kind === 'self') {
      try {
        const su = await checkSelfUpdate({ force: true, env });
        if (!exited) state.selfUpdate = su;
      } catch {}
      render();
      return undefined;
    }
    return refreshAll(false, { scope: 'local', suppressRefreshNotice: true });
  }

  async function refreshDiscoverCatalog(force = true) {
    const catalogGen = catalogTracker.next();
    state.catalogGen = catalogGen;
    beginBusy('Refreshing Discover catalog…');
    render();
    try {
      const activeCfg = loadConfig();
      const regRes = await refreshRemoteRegistry({
        force,
        registryUrl: activeCfg.registryUrl || undefined,
        env,
      });
      if (!catalogTracker.isCurrent(catalogGen)) return;
      if (regRes?.registry) {
        state.latestRemoteRegistry = regRes.registry;
      }
      rebuildDiscoverCatalog();
      if (regRes?.source === 'remote' || regRes?.fetched) {
        setNotice('ok', 'Discover catalog refreshed from remote registry');
      } else if (regRes?.error) {
        setNotice('warn', `Discover refresh fell back to local catalog (${redactUrlsInNoticeText(regRes.error)})`);
      } else {
        setNotice('info', 'Discover catalog is up to date');
      }
    } catch (err) {
      if (catalogTracker.isCurrent(catalogGen)) {
        setNotice('error', `Discover catalog refresh failed: ${err?.message || err}`);
      }
    } finally {
      endBusy(catalogTracker.isCurrent(catalogGen));
      render();
    }
  }

  async function probeModalAfterVersion(target, signal) {
    if (!target || signal?.aborted) return null;
    if (target.kind === 'self') {
      return normalizeModalVersion(getAppVersion());
    }
    if (target.kind === 'harness') {
      const scanRes = await scanHostHarnesses({ signal });
      if (signal?.aborted) return null;
      const list = Array.isArray(scanRes?.harnesses) ? scanRes.harnesses : [];
      const match =
        list.find((h) => h && target.id && h.id === target.id) ||
        list.find((h) => h && target.name && h.name === target.name) ||
        null;
      if (match?.fromVersionCache) return null;
      return normalizeModalVersion(match?.installedVersion || match?.version);
    }
    if (target.kind === 'utility') {
      const list = await scanInstalledUtilitiesAsync({
        registry: state.latestRemoteRegistry,
        installedHarnesses: state.harnesses,
        probeVersions: true,
        signal,
      });
      if (signal?.aborted) return null;
      const arr = Array.isArray(list) ? list : [];
      const match =
        arr.find((u) => u && target.id && u.id === target.id) ||
        arr.find((u) => u && target.name && u.name === target.name) ||
        null;
      return normalizeModalVersion(match?.version || match?.installedVersion);
    }
    if (target.kind === 'wsl' && target.distro) {
      const scanRes = await scanWslDistro(target.distro, { signal });
      if (signal?.aborted) return null;
      const list = Array.isArray(scanRes?.harnesses) ? scanRes.harnesses : [];
      const match =
        list.find((h) => h && target.id && h.id === target.id) ||
        list.find((h) => h && target.name && h.name === target.name) ||
        null;
      if (match?.fromVersionCache) return null;
      return normalizeModalVersion(match?.installedVersion || match?.version);
    }
    return null;
  }

  async function runInModal(title, fn, modalOpts = {}) {
    const controller = new AbortController();
    const now = Date.now();
    const actionLabel = modalOpts.actionLabel || title;
    const beforeVersion = normalizeModalVersion(modalOpts.beforeVersion);
    const modal = {
      title,
      actionLabel,
      commandLabel: modalOpts.commandLabel || null,
      lines: [],
      running: true,
      done: false,
      ok: false,
      cancelled: false,
      exitCode: null,
      signal: null,
      elapsedMs: null,
      beforeVersion,
      afterVersion: null,
      allowRestart: Boolean(modalOpts.allowRestart),
      blockedInstallScripts: [],
      allowScriptsPrefix: typeof modalOpts.allowScriptsPrefix === 'string' && modalOpts.allowScriptsPrefix.trim()
        ? modalOpts.allowScriptsPrefix.trim()
        : null,
      allowScriptsRemediation: null,
      allowScriptsGroups: [],
      startedAt: now,
      lastOutputAt: now,
      finalElapsed: null,
      follow: true,
      scrollOffset: 0,
      controller,
      _streamLiveIdx: { stdout: -1, stderr: -1 },
      _hasCommandOutput: false,
      _probeController: null,
      _noticeEmitted: false,
      // What the command touched (#266): closing the modal re-probes only this, not every tool.
      refreshTarget: modalOpts.refreshTarget || modalOpts.versionTarget || null,
      onClose: typeof modalOpts.onClose === 'function' ? modalOpts.onClose : null,
      // Esc cancels while running (x always does). Opt-in: an update must not stop on a stray Esc.
      escCancels: Boolean(modalOpts.escCancels),
    };
    state.modal = modal;
    // Every command modal can change the host (install, update, repair, dedupe, clean, fix): invalidate the
    // affected inventory cache entries BEFORE the command runs. `modalOpts.invalidates` narrows the target;
    // `false` opts a read-only command out.
    if (modalOpts.invalidates !== false) {
      invalidateInventory(modalOpts.invalidates || { buckets: ['harnesses', 'utilities', 'desktopApps'] });
    }
    render();

    // Persist one redacted activity record per mutating Log Modal run (#255), even if the modal was dismissed early.
    const activity = modalOpts.activity === null ? null : modalOpts.activity || inferTuiActivity(actionLabel);
    const logModalActivity = (outcome, err = null) => {
      if (!activity) return;
      recordTuiActivity(
        {
          ...activity,
          outcome,
          durationMs: Date.now() - now,
          summary: actionLabel,
          ...(err ? { error: err?.message || String(err) } : {}),
        },
        { config: state.config }
      );
    };

    const onLine = (line, isErr, meta = {}) => {
      if (state.modal !== modal) return;
      appendLogModalLine(modal, line, isErr, meta);
      // Meta lines (command echo, cancel notices) paint at once; command output coalesces.
      if (meta?.stream === 'meta') render({ reuseDerived: true });
      else streamRepaint.request();
    };

    try {
      // updater.js loads lazily (#269): fetch it alongside the command so the npm blocked-script parsers are ready.
      const [res, updaterMod] = await Promise.all([fn(onLine, controller.signal), loadUpdaterModule()]);
      // Success wins: pressing cancel after the command already finished must not relabel a completed run.
      logModalActivity(res?.ok ? 'ok' : res?.cancelled || controller.signal.aborted ? 'cancelled' : 'failed');
      if (state.modal !== modal) return;
      const elapsedMs = Math.max(0, Date.now() - modal.startedAt);
      modal.running = false;
      modal.done = true;
      modal.cancelled = Boolean(res?.cancelled || controller.signal.aborted);
      modal.ok = Boolean(res?.ok) && !modal.cancelled;
      modal.signal = res?.signal || null;
      const rawExitCode = Number.isInteger(res?.code)
        ? res.code
        : Number.isInteger(res?.exitCode)
          ? res.exitCode
          : null;
      modal.exitCode = rawExitCode !== null && rawExitCode >= 0 ? rawExitCode : null;
      modal.elapsedMs = elapsedMs;
      modal.finalElapsed = (elapsedMs / 1000).toFixed(1);
      const directAfter = normalizeModalVersion(res?.afterVersion ?? res?.afterVer ?? modalOpts.afterVersion);
      if (directAfter) {
        modal.afterVersion = directAfter;
      }
      const rawBlocked = Array.isArray(res?.blockedInstallScripts)
        ? res.blockedInstallScripts
        : modal.ok && res?.blockedInstallScripts === undefined
          ? updaterMod.parseNpmBlockedInstallScripts(modal.lines.map((l) => stripAnsi(String(l ?? ''))).join('\n'))
          : [];
      modal.blockedInstallScripts = rawBlocked;
      if (rawBlocked.length > 0) {
        const prefixFromRes =
          typeof res?.allowScriptsRemediation?.prefixDir === 'string' && res.allowScriptsRemediation.prefixDir.trim()
            ? res.allowScriptsRemediation.prefixDir.trim()
            : null;
        modal.allowScriptsPrefix = prefixFromRes || modal.allowScriptsPrefix || null;
        modal.allowScriptsRemediation =
          res?.allowScriptsRemediation || updaterMod.buildNpmAllowScriptsRemediation(rawBlocked, modal.allowScriptsPrefix);
        if (modal.allowScriptsRemediation?.withheldReason) {
          appendLogModalLine(modal, modal.allowScriptsRemediation.withheldReason, true, {
            replace: false,
            stream: 'meta',
            final: true,
          });
        }
        if (Array.isArray(res?.allowScriptsGroups) && res.allowScriptsGroups.length > 0) {
          modal.allowScriptsGroups = res.allowScriptsGroups;
        } else if (modal.allowScriptsRemediation?.canRunInPrefix && modal.allowScriptsRemediation.pkgNames.length > 0) {
          modal.allowScriptsGroups = [
            {
              prefixDir: modal.allowScriptsRemediation.prefixDir,
              pkgNames: modal.allowScriptsRemediation.pkgNames,
              entries: rawBlocked,
              commands: modal.allowScriptsRemediation.commands,
            },
          ];
        }
      }
      finalizeLogModalLines(modal);
    } catch (err) {
      logModalActivity(controller.signal.aborted ? 'cancelled' : 'failed', err);
      if (state.modal === modal) {
        appendLogModalLine(modal, `Error: ${err?.message || err}`, true, {
          replace: false,
          stream: 'meta',
          final: true,
        });
        const elapsedMs = Math.max(0, Date.now() - modal.startedAt);
        modal.running = false;
        modal.done = true;
        modal.cancelled = Boolean(controller.signal.aborted);
        modal.ok = false;
        modal.signal = null;
        modal.exitCode = null;
        modal.elapsedMs = elapsedMs;
        modal.finalElapsed = (elapsedMs / 1000).toFixed(1);
        finalizeLogModalLines(modal);
      }
    }
    // Finish paints at once: this render also satisfies any pending coalesced repaint.
    streamRepaint.cancel();
    render();

    if (
      !exited &&
      state.modal === modal &&
      modal.ok &&
      !modal.cancelled &&
      !modal.afterVersion &&
      (typeof modalOpts.probeAfterVersion === 'function' || modalOpts.versionTarget)
    ) {
      const probeCtrl = new AbortController();
      modal._probeController = probeCtrl;
      const probeFn =
        typeof modalOpts.probeAfterVersion === 'function'
          ? () => modalOpts.probeAfterVersion(probeCtrl.signal)
          : () => probeModalAfterVersion(modalOpts.versionTarget, probeCtrl.signal);
      Promise.resolve()
        .then(probeFn)
        .then((probed) => {
          if (exited || probeCtrl.signal.aborted || state.modal !== modal) return;
          const nextVer = normalizeModalVersion(probed);
          if (nextVer) {
            modal.afterVersion = nextVer;
            render();
          }
        })
        .catch(() => {})
        .finally(() => {
          if (modal._probeController === probeCtrl) {
            modal._probeController = null;
          }
        });
    }
  }

  async function launchTroubleshootingAgent(agent, bundle, shortPrompt, { copied = false } = {}) {
    if (exited || tuiSuspended || handoffPending || !agent?.cmd) return;
    if (!mutationGate.authorize('launch an agent')) return;
    // Reserve handoff ownership BEFORE any async mux probe so overlapping triggers or TUI exit
    // during detection can never fall through into a post-exit full-screen spawn.
    handoffPending = true;
    const myHandoffGen = ++handoffGen;
    const probeCtrl = new AbortController();
    handoffAbortController = probeCtrl;

    const releasePending = () => {
      if (handoffAbortController === probeCtrl) {
        handoffAbortController = null;
      }
      if (handoffGen === myHandoffGen) {
        handoffPending = false;
      }
    };

    const safeAgentName = formatSafeAgentName(agent);
    const pasteKey = getPasteShortcutLabel(process.platform);
    const pasteAction =
      process.platform === 'darwin' || process.platform === 'win32' ? pasteKey : `${pasteKey} (or Ctrl+Shift+V)`;
    const args = typeof agent.argsBuilder === 'function' ? agent.argsBuilder(shortPrompt) : [];

    // Side-by-side Ask Agent split handoff when inside an active rex, tmux, or herdr session
    // (keeps Doctor findings visible beside the agent; falls back cleanly to full-screen handoff otherwise).
    const skipSplitForMockedFullscreen =
      typeof rawServices.startInteractiveHandoff === 'function' &&
      typeof rawServices.openSplitHandoff !== 'function' &&
      typeof rawServices.detectActiveMux !== 'function';
    if (!skipSplitForMockedFullscreen) {
      try {
        const mux = await detectActiveMuxService({ env, includeFallback: false, signal: probeCtrl.signal });
        if (exited || !handoffPending || handoffGen !== myHandoffGen || probeCtrl.signal.aborted) {
          releasePending();
          return;
        }
        // Split only with session-env evidence that the mux contains this `hm`, and never for a
        // cmd-batch agent (the full-screen handoff does its verbatim quoting).
        if (shouldUseSplitHandoff(mux, agent)) {
          const splitArgs = [...(Array.isArray(agent.prefixArgs) ? agent.prefixArgs : []), ...args];
          const splitRes = await openSplitHandoffService(agent.cmd, splitArgs, {
            env: buildSafeHandoffEnv(env),
            mux,
            cwd: process.cwd(),
            signal: probeCtrl.signal,
          });
          if (exited || !handoffPending || handoffGen !== myHandoffGen || probeCtrl.signal.aborted) {
            releasePending();
            return;
          }
          if (splitRes?.ok) {
            releasePending();
            setNotice(
              'ok',
              copied
                ? `Opened ${safeAgentName} in ${splitRes.backend} right split — press ${pasteAction} to paste redacted bundle`
                : `Opened ${safeAgentName} in ${splitRes.backend} right split`
            );
            render();
            return;
          }
        }
      } catch {}
    }

    if (needsLazyHandoff && !cachedHandoffModule) {
      try {
        await loadHandoffModule();
      } catch {
        releasePending();
        return;
      }
    }

    // Re-verify ownership after async probe before suspending TUI or starting full-screen handoff
    if (exited || !handoffPending || handoffGen !== myHandoffGen || probeCtrl.signal.aborted) {
      releasePending();
      return;
    }

    releasePending();
    tuiSuspended = true;
    clearToastTimer();
    streamRepaint.cancel();
    if (spinTimer) {
      clearInterval(spinTimer);
      spinTimer = null;
    }
    stdout.off?.('resize', onResize);
    resetFrameBuffer();
    try {
      if (stdin.isTTY && typeof stdin.setRawMode === 'function') stdin.setRawMode(false);
    } catch {}
    try {
      stdin.pause?.();
    } catch {}
    // Capture cooked POSIX termios before handoff as belt-and-suspenders alongside supervisor tcsetattr
    if (!IS_WIN && stdin.isTTY && stdin === process.stdin) {
      savedHandoffTermios = capturePosixTermios({ isTTY: true, isProcessStdin: true });
    }
    stdout.write(buildTerminalRestoreSequence({ oscTitleEnabled, oscProgressEnabled }));
    const { dash } = getUiGlyphs();
    stdout.write(
      `\n[hm] Launching ${safeAgentName} for troubleshooting...\n` +
        (copied
          ? `[hm] Redacted diagnostic bundle copied to clipboard ${dash} review and press ${pasteAction} inside ${safeAgentName} to paste it.\n` +
            `[hm] Exit ${safeAgentName} to return to hm.\n\n`
          : `[hm] Clipboard unavailable ${dash} short prompt passed directly. Exit ${safeAgentName} to return to hm.\n\n`)
    );

    let spawnRes = null;
    try {
      const handoff = startInteractiveHandoff(agent, args, {
        isTTY: Boolean(stdin.isTTY),
        isProcessStdin: stdin === process.stdin,
        env: buildSafeHandoffEnv(process.env),
      });
      activeHandoff = handoff;
      spawnRes = await handoff.promise;
    } catch (err) {
      spawnRes = { error: err, status: null, signal: null };
    } finally {
      const handoffRelinquishedTty = Boolean(activeHandoff?.isTtyRelinquished?.());
      if (activeHandoff?.isActive?.()) {
        try {
          activeHandoff.terminate();
        } catch {}
      }
      activeHandoff = null;
      const stillBackgrounded =
        !exited &&
        !IS_WIN &&
        Boolean(stdin.isTTY) &&
        (handoffRelinquishedTty ||
          !isPosixForegroundTty({
            isTTY: Boolean(stdin.isTTY),
            isProcessStdin: stdin === process.stdin,
            failClosed: true,
          }));
      if (stillBackgrounded) {
        savedHandoffTermios = null;
        triggerExit(1, { skipTty: true });
      } else {
        tuiSuspended = false;
        restoreSavedPosixTermios();
        if (!exited) {
          lastOscTitle = '';
          lastOscProgress = '';
          enterAltScreen();
          stdout.on?.('resize', onResize);
          try {
            if (stdin.isTTY && typeof stdin.setRawMode === 'function') stdin.setRawMode(true);
          } catch {}
          try {
            stdin.resume?.();
          } catch {}
          updateSpinnerLifecycle();
        }
      }
    }

    if (!exited) {
      if (spawnRes?.error) {
        setNotice('error', `Failed to launch ${safeAgentName}: ${spawnRes.error.message}`);
      } else if (spawnRes?.signal) {
        setNotice('warn', `${safeAgentName} terminated by signal ${spawnRes.signal}`);
      } else if (typeof spawnRes?.status === 'number' && spawnRes.status !== 0) {
        setNotice('warn', `${safeAgentName} exited with code ${spawnRes.status}`);
      } else {
        setNotice(
          'info',
          copied
            ? `Returned from ${safeAgentName} (redacted output remains on clipboard)`
            : `Returned from ${safeAgentName}`
        );
      }
      render({ fullRedraw: true });
    }
  }

  const runtime = {
    get exited() {
      return exited;
    },
    /** Abort `ctrl` when the TUI exits; returns a release function. */
    trackExitAbort(ctrl) {
      exitAbortControllers.add(ctrl);
      return () => exitAbortControllers.delete(ctrl);
    },
    get tuiSuspended() {
      return tuiSuspended;
    },
    get pendingReleaseNotesReqId() {
      return pendingReleaseNotesReqId;
    },
    set pendingReleaseNotesReqId(v) {
      pendingReleaseNotesReqId = v;
    },
    get lastCols() {
      return lastCols;
    },
    get lastRows() {
      return lastRows;
    },
    get lastHitMap() {
      return lastHitMap;
    },
    get lastClick() {
      return lastClick;
    },
    set lastClick(v) {
      lastClick = v;
    },
  };

  // Shared by the bug-report gh install flow and Discover prerequisite installs: resolves the installer
  // binary outside the active checkout and starts it with a safe cwd and checkout-filtered PATH.
  const shouldResolveOutsideCheckout =
    typeof rawServices.resolveStandaloneInstallerCommand === 'function' ||
    typeof rawServices.installDiscoverHarness !== 'function';
  const runStandaloneDiscoverInstall = (item, onLine, runOpts = {}) => {
    if (!shouldResolveOutsideCheckout || !item?.defaultInstall?.cmd) {
      return installDiscoverHarness(item, onLine, runOpts);
    }
    const safe = resolveInstallItemOutsideCheckout(item, {
      ...(typeof rawServices.resolveStandaloneInstallerCommand === 'function'
        ? { resolver: rawServices.resolveStandaloneInstallerCommand }
        : {}),
      env: runOpts.env || env,
      ...(typeof rawServices.platform === 'string' ? { platform: rawServices.platform } : {}),
      ...(typeof rawServices.homeDir === 'string' ? { homeDir: rawServices.homeDir } : {}),
    });
    if (!safe.ok) {
      onLine(safe.error, true);
      return Promise.resolve({ ok: false, code: 1, error: safe.error });
    }
    return installDiscoverHarness(safe.item, onLine, {
      ...runOpts,
      cwd: safe.cwd || runOpts.cwd,
      env: safe.env || runOpts.env,
    });
  };

  const guardedOpenExternalTarget = (target, selectFile = false, openOpts = {}) => {
    if (typeof target === 'string' && /^https?:\/\//i.test(target.trim()) && isOfflineMode({ env })) {
      setNotice('warn', `Offline mode is active — open manually: ${target.trim()}`);
      return false;
    }
    return openExternalTarget(target, selectFile, openOpts);
  };

  const services = {
    runStandaloneDiscoverInstall,
    configFileExists,
    loadConfig,
    saveConfig,
    saveConfigSafe,
    replaceConfigSafe,
    loadWslCache,
    resolveIconMode,
    attachDiskFootprints,
    scanHostHarnessesFast,
    scanHostHarnesses,
    listWslDistros,
    scanWslDistro,
    scanDesktopApps,
    scanRunningProcesses,
    scanInstalledUtilitiesAsync,
    scanEcosystem: runEcosystemScan,
    runDoctorDiagnostics,
    checkLatestVersions,
    checkUtilityLatestVersions,
    checkSelfUpdate,
    silenceHmPathCheck,
    refreshRemoteRegistry,
    fetchReleaseNotes,
    copyToClipboardAsync,
    openExternalTarget: guardedOpenExternalTarget,
    checkGhCliAvailability,
    submitBugReportViaGh,
    updateHostHarness,
    installDiscoverHarness,
    updateWslHarness,
    repairHostHarness,
    runNativeDoctor,
    fixHarnessArch,
    removeInstallAction,
    uninstallCatalogItem,
    addDirToUserPath,
    cleanLeftoverArtifacts,
    approveAndRebuildNpmScripts,
    runStreamingCommand,
    runSelfUpdate,
    launchDesktopApp,
    pruneHarnessCache,
    scanRecentSessions,
    openSessionInTerminal,
    terminateWslDistro,
    shutdownWsl,
    listBackupSnapshots,
    getBackupSnapshot,
    createBackupSnapshot,
    createPreMutationBackup,
    createPreMutationBackupAsync: effectiveCreatePreMutationBackupAsync,
    setBackupSnapshotPinned,
    preloadAutoBackup,
    snapshotSettingsSession: requestSettingsSnapshot,
    currentBackupScope,
    diffBackupSnapshot,
    restoreBackupSnapshot,
    shouldEmitTerminalOsc,
    shouldEmitOscProgress,
    capturePosixTermios,
    isPosixForegroundTty,
    restorePosixTermios,
    startInteractiveHandoff,
    detectActiveMux: detectActiveMuxService,
    openSplitHandoff: openSplitHandoffService,
    launchInMux: launchInMuxService,
    listLiveMuxPanes: listLiveMuxPanesService,
    focusMuxPane: focusMuxPaneService,
    peekMuxPane: peekMuxPaneService,
    authorizeMutation: mutationGate.authorize,
  };

  const core = {
    stdout,
    env,
    appVersion,
    iconOverride: opts.iconOverride || null,
    whatsNew,
    isSmallTerminal,
    releaseNotesTracker,
    wslScanTracker,
    desktopToggleTracker,
    applyMouseMode,
    applyNoColorMode,
    applyOscProgressMode,
    applyNetworkTimeoutConfig,
    applyOfflineModeConfig,
    applyUseGithubTokenConfig,
    resetFrameBuffer,
    clearToastTimer,
    exitAltScreen,
    triggerExit,
    invalidateInventory,
    setNotice,
    copyTextToClipboard,
    copyDetailPopupContent,
    persistConfig,
    replacePersistedConfig,
    rebuildDiscoverCatalog,
    invalidateCatalogTracker: () => catalogTracker.invalidate(),
    cancelActiveRefreshes: () => {
      refreshTracker.invalidate();
      catalogTracker.invalidate();
      cancelRefreshAbort();
      cancelBackgroundHydration();
      state.loading = false;
      state.inventoryRefreshing = false;
      state.busy = null;
      render();
    },
    beginBusy,
    endBusy,
    resetTabSelection,
    getActiveSelectionIdx,
    getActiveItem,
    setSelection,
    selectVisibleTab,
    applyConfigState,
    render,
    recomputeDoctorDiagnostics,
    refreshAll,
    refreshSelected,
    refreshEverything,
    refreshVersionsOnly,
    refreshTarget,
    refreshAfterMutation,
    refreshDiscoverCatalog,
    runInModal,
    launchTroubleshootingAgent,
    isBackupRestoreActive,
    trackActiveBackupRestore,
    onOpenSettingsModal: () => {
      loadSettingsModule().catch(() => {});
      loadBackupModule().catch(() => {});
    },
    waitForDoctorDiagnostics: async () => {
      for (let attempt = 0; attempt < 5; attempt++) {
        if (exited || !state.doctorDiagnostics?.pendingFsScan) break;
        const p = bgHydrationPromise;
        const r = activeRefreshPromise;
        if (!p && !r) break;
        if (p) await Promise.resolve(p);
        if (exited || !state.doctorDiagnostics?.pendingFsScan) break;
        if (bgHydrationPromise !== p) continue;
        if (r && activeRefreshPromise === r) {
          await Promise.resolve(r).catch(() => {});
          if (bgHydrationPromise !== p) continue;
        }
        break;
      }
      return state.doctorDiagnostics;
    },
  };

  function collectLiveDiagnostics(extraOpts = {}) {
    return buildDiagnosticBundleFromState({
      state,
      config: state.config,
      appVersion: state.appVersion || appVersion,
      wslInfo: state.wslInfo,
      harnesses: state.harnesses,
      ecosystem: state.ecosystem,
      doctorDiagnostics: state.doctorDiagnostics,
      noticeHistory: Array.isArray(state.noticeHistory) ? state.noticeHistory.slice(0, 15) : [],
      cols: lastCols,
      rows: lastRows,
      iconMode: state.iconInfo?.mode,
      ...extraOpts,
    });
  }

  function closeBugReportModal() {
    cancelBugReportProbe();
    cancelBugReportAction();
    state.bugReportModal = null;
    render();
  }

  function probeGhForBugReportWithMod(bugReportMod, bm) {
    if (!bm || !bugReportMod.canSubmitBugReportViaGh(bm) || typeof checkGhCliAvailability !== 'function') return;
    if (isOfflineMode({ env })) {
      cancelBugReportProbe();
      bm.ghStatus = 'offline';
      bm.ghCmd = null;
      bm.ghReason = 'Offline mode is active — press [C] to copy locally';
      render();
      return;
    }
    cancelBugReportProbe();
    const reqId = bugReportTracker.next();
    const controller = new AbortController();
    bugReportAbortController = controller;
    bm.ghStatus = 'checking';
    bm.ghReason = null;
    render();

    Promise.resolve()
      .then(() => checkGhCliAvailability({ signal: controller.signal, env }))
      .then((res) => {
        if (bugReportAbortController === controller) {
          bugReportAbortController = null;
        }
        if (exited || controller.signal.aborted || !bugReportTracker.isCurrent(reqId)) return;
        if (state.bugReportModal !== bm) return;
        if (res?.available && res?.authenticated) {
          bm.ghStatus = 'ready';
          bm.ghCmd = res.ghCmd || null;
          bm.ghReason = null;
          if (bm.statusKind === 'info' && /retrying/i.test(bm.statusMessage || '')) {
            bm.statusMessage = 'GitHub CLI ready — press [G] to create issue';
            bm.statusKind = 'ok';
          }
        } else if (res?.reason === 'timeout' || res?.timedOut) {
          bm.ghStatus = 'timeout';
          bm.ghCmd = res.ghCmd || null;
          bm.ghReason = res.message || 'GitHub CLI auth check timed out — press [G] to retry or [O] for browser.';
          bm.statusKind = 'warn';
          bm.statusMessage = bm.ghReason;
        } else if (res?.available) {
          bm.ghStatus = 'unauthenticated';
          bm.ghCmd = res.ghCmd || null;
          bm.ghReason = res.reason || 'gh CLI is not authenticated';
        } else {
          bm.ghStatus = 'unavailable';
          bm.ghCmd = null;
          bm.ghReason = res?.reason || 'gh CLI not found';
        }
        render();
      })
      .catch(() => {
        if (bugReportAbortController === controller) {
          bugReportAbortController = null;
        }
        if (exited || controller.signal.aborted || !bugReportTracker.isCurrent(reqId)) return;
        if (state.bugReportModal !== bm) return;
        bm.ghStatus = 'unavailable';
        bm.ghReason = 'gh CLI unavailable';
        render();
      });
  }

  function openBugReportModalWithMod(bugReportMod, bugOpts, modalId) {
    const enabled = bugReportMod.isBugReportEnabled(state);
    const diagnosticScope = resolveDiagnosticScope(bugOpts);
    const includeDiagnostics = diagnosticScope !== 'off';
    const diagBundle = includeDiagnostics
      ? collectLiveDiagnostics({ diagnosticScope, contextKind: bugOpts.contextKind, item: bugOpts.item })
      : null;
    const draftOpts = {
      ...bugOpts,
      includeDiagnostics,
      diagnosticScope,
      ...(diagBundle ? { diagnosticsBundle: diagBundle } : {}),
      config: state.config,
      doctorDiagnostics: bugOpts.doctorDiagnostics ?? state.doctorDiagnostics,
      state: {
        appVersion: state.appVersion || appVersion,
        config: state.config,
        wslInfo: state.wslInfo,
        harnesses: state.harnesses,
        ecosystem: state.ecosystem,
        doctorDiagnostics: state.doctorDiagnostics,
        tab: state.tab,
        tabFilter: state.tabFilter,
        tabSort: state.tabSort,
        filter: state.filter,
        loading: state.loading,
        busy: state.busy,
        iconInfo: state.iconInfo,
        remoteControl: state.remoteControl,
        noticeHistory: Array.isArray(state.noticeHistory) ? state.noticeHistory.slice(0, 15) : [],
      },
      appVersion: state.appVersion || appVersion,
    };
    const draft = bugReportMod.buildBugReportDraft(draftOpts);
    const offlineNow = isOfflineMode({ env });
    const allowGh = !offlineNow && enabled && bugReportMod.canSubmitBugReportViaGh({ ...draft, bugReportEnabled: enabled });
    const ghResolved = resolveCatalogUtilityInstallAction('util-gh', {
      registry: state.registry || undefined,
      ...(typeof rawServices.platform === 'string' ? { platform: rawServices.platform } : {}),
      ...(rawServices.hasBrew !== undefined ? { hasBrew: rawServices.hasBrew } : {}),
    });
    const ghInstallAction =
      bugOpts.ghInstallAction !== undefined ? bugOpts.ghInstallAction : ghResolved.installAction;
    const bm = {
      id: modalId,
      ...draft,
      _draftOpts: draftOpts,
      editingDescription: false,
      editBuffer: '',
      bugReportEnabled: enabled,
      scrollOffset: 0,
      ghStatus: !enabled ? 'unavailable' : offlineNow ? 'offline' : !allowGh ? 'browser-only' : 'checking',
      ghCmd: null,
      ghInstallAction: ghInstallAction || null,
      ghCatalogEntry: ghResolved.entry || null,
      ghReason: !enabled
        ? 'In-app bug reporting is disabled in Preferences'
        : offlineNow
          ? 'Offline mode is active — press [C] to copy locally'
          : !allowGh
            ? 'Open in browser [O], add details [E], or attach diagnostics [D]'
            : null,
      submitting: false,
      submittingAction: null,
      statusMessage: null,
      statusKind: null,
    };
    state.bugReportModal = bm;
    render();

    if (!allowGh) return;
    probeGhForBugReportWithMod(bugReportMod, bm);
  }

  function openBugReportModal(bugOpts = {}) {
    cancelBugReportProbe();
    cancelBugReportAction();
    const modalId = bugReportTracker.next();
    if (cachedBugReportModule) {
      openBugReportModalWithMod(cachedBugReportModule, bugOpts, modalId);
      return;
    }
    loadBugReportModule()
      .then((mod) => {
        if (!exited && bugReportTracker.isCurrent(modalId)) {
          openBugReportModalWithMod(mod, bugOpts, modalId);
        }
      })
      .catch(() => {});
  }

  function openBugReportForActiveContext(extraOpts = {}) {
    const tid = getTabId(state.tab, state);
    const list = getListForTab(state, tid);
    const slot = getSelectedSlot(state, tid);
    const activeItem = list[state.selected?.[slot] ?? 0] || null;
    if (tid === 'doctor') {
      openBugReportModal({
        contextKind: 'doctor',
        item: activeItem,
        doctorDiagnostics: state.doctorDiagnostics,
        includeDiagnostics: true,
        ...extraOpts,
      });
      return;
    }
    if (activeItem && extraOpts.forceGeneral !== true) {
      openBugReportModal({
        contextKind: 'item',
        item: activeItem,
        tabId: tid,
        includeDiagnostics: Boolean(extraOpts.includeDiagnostics),
        ...extraOpts,
      });
      return;
    }
    openBugReportModal({
      contextKind: 'general',
      includeDiagnostics: extraOpts.includeDiagnostics ?? true,
      ...extraOpts,
    });
  }

  function toggleBugReportDiagnosticsWithMod(bugReportMod, bm) {
    if (!bm || bm.submitting || state.bugReportModal !== bm) return;
    const scope = nextDiagnosticScope(resolveDiagnosticScope(bm));
    const includeGuid =
      typeof bm.includeEnvironmentId === 'boolean'
        ? bm.includeEnvironmentId
        : state.config?.shareEnvironmentId !== false;
    const bundle =
      scope === 'off'
        ? null
        : collectLiveDiagnostics({
            diagnosticScope: scope,
            contextKind: bm.contextKind,
            item: bm._draftOpts?.item,
            config: { ...state.config, shareEnvironmentId: includeGuid },
          });
    const rebuilt = bugReportMod.rebuildBugReportDraftWithDiagnostics(bm, scope, bundle);
    // A later description edit rebuilds from `_draftOpts`, so keep the bundle now on screen.
    if (bm._draftOpts && typeof bm._draftOpts === 'object') {
      bm._draftOpts = {
        ...bm._draftOpts,
        includeEnvironmentId: includeGuid,
        ...(bundle ? { diagnosticsBundle: bundle } : {}),
      };
      if (!bundle) delete bm._draftOpts.diagnosticsBundle;
    }
    bm.title = rebuilt.title;
    bm.body = rebuilt.body;
    bm.bodyTruncated = rebuilt.bodyTruncated;
    bm.githubUrl = rebuilt.githubUrl;
    bm.urlTruncated = rebuilt.urlTruncated;
    bm.includeDiagnostics = rebuilt.includeDiagnostics;
    bm.includeEnvironmentId = rebuilt.includeEnvironmentId;
    bm.diagnosticScope = rebuilt.diagnosticScope;
    bm.description = rebuilt.description;
    bm.autoDescription = rebuilt.autoDescription;
    bm.userDescription = rebuilt.userDescription;
    bm.scrollOffset = 0;
    bm.statusKind = 'ok';
    bm.statusMessage = `Diagnostics: ${DIAGNOSTIC_SCOPE_LABELS[scope]}`;
    if (
      !isOfflineMode({ env }) &&
      bm.bugReportEnabled !== false &&
      bugReportMod.canSubmitBugReportViaGh(bm) &&
      bm.ghStatus === 'browser-only'
    ) {
      probeGhForBugReportWithMod(bugReportMod, bm);
      return;
    }
    if (!isOfflineMode({ env }) && !bugReportMod.canSubmitBugReportViaGh(bm) && bm.bugReportEnabled !== false) {
      cancelBugReportProbe();
      bm.ghStatus = 'browser-only';
      bm.ghReason = 'Open in browser [O], add details [E], or attach diagnostics [D]';
    }
    render();
  }

  function toggleBugReportDiagnostics(bm) {
    if (!bm || bm.submitting || state.bugReportModal !== bm) return;
    if (cachedBugReportModule) {
      toggleBugReportDiagnosticsWithMod(cachedBugReportModule, bm);
      return;
    }
    loadBugReportModule()
      .then((mod) => {
        if (!exited) toggleBugReportDiagnosticsWithMod(mod, bm);
      })
      .catch(() => {});
  }

  function toggleBugReportGuidWithMod(bugReportMod, bm) {
    if (!bm || bm.submitting || state.bugReportModal !== bm) return;
    const nextIncludeGuid = bm.includeEnvironmentId === false;
    const bundle = bm.includeDiagnostics
      ? collectLiveDiagnostics({
          diagnosticScope: resolveDiagnosticScope(bm),
          contextKind: bm.contextKind,
          item: bm._draftOpts?.item,
          config: { ...state.config, shareEnvironmentId: nextIncludeGuid },
        })
      : null;
    const rebuilt = bugReportMod.rebuildBugReportDraftWithEnvironmentId(bm, nextIncludeGuid, bundle);
    if (bm._draftOpts && typeof bm._draftOpts === 'object') {
      bm._draftOpts = {
        ...bm._draftOpts,
        includeEnvironmentId: nextIncludeGuid,
        ...(bundle ? { diagnosticsBundle: bundle } : {}),
      };
      if (!bm.includeDiagnostics) {
        delete bm._draftOpts.diagnosticsBundle;
      }
    }
    bm.title = rebuilt.title;
    bm.body = rebuilt.body;
    bm.bodyTruncated = rebuilt.bodyTruncated;
    bm.githubUrl = rebuilt.githubUrl;
    bm.urlTruncated = rebuilt.urlTruncated;
    bm.includeDiagnostics = rebuilt.includeDiagnostics;
    bm.includeEnvironmentId = rebuilt.includeEnvironmentId;
    bm.description = rebuilt.description;
    bm.autoDescription = rebuilt.autoDescription;
    bm.userDescription = rebuilt.userDescription;
    bm.scrollOffset = 0;
    bm.statusKind = 'ok';
    bm.statusMessage = nextIncludeGuid
      ? 'Environment GUID included in draft'
      : 'Environment GUID omitted from draft';
    render();
  }

  function toggleBugReportGuid(bm) {
    if (!bm || bm.submitting || state.bugReportModal !== bm) return;
    if (cachedBugReportModule) {
      toggleBugReportGuidWithMod(cachedBugReportModule, bm);
      return;
    }
    loadBugReportModule()
      .then((mod) => {
        if (!exited) toggleBugReportGuidWithMod(mod, bm);
      })
      .catch(() => {});
  }

  function updateBugReportDescriptionWithMod(bugReportMod, bm, nextDescription) {
    if (!bm || state.bugReportModal !== bm) return;
    const rebuilt = bugReportMod.rebuildBugReportDraftWithDescription(bm, nextDescription);
    bm.title = rebuilt.title;
    bm.body = rebuilt.body;
    bm.bodyTruncated = rebuilt.bodyTruncated;
    bm.githubUrl = rebuilt.githubUrl;
    bm.urlTruncated = rebuilt.urlTruncated;
    bm.includeDiagnostics = rebuilt.includeDiagnostics;
    bm.diagnosticScope = rebuilt.diagnosticScope;
    bm.description = rebuilt.description;
    bm.autoDescription = rebuilt.autoDescription;
    bm.userDescription = rebuilt.userDescription;
    bm.editingDescription = false;
    bm.editBuffer = '';
    bm.scrollOffset = 0;
    bm._lastEditCommitAt = Date.now();
    bm.statusKind = 'ok';
    bm.statusMessage = rebuilt.userDescription
      ? 'Description updated (redacted)'
      : 'Description reset to auto-summary';
    if (bm.bugReportEnabled !== false && bugReportMod.canSubmitBugReportViaGh(bm) && bm.ghStatus === 'browser-only') {
      probeGhForBugReportWithMod(bugReportMod, bm);
      return;
    }
    if (!bugReportMod.canSubmitBugReportViaGh(bm) && bm.bugReportEnabled !== false) {
      cancelBugReportProbe();
      bm.ghStatus = 'browser-only';
      bm.ghReason = 'Open in browser [O], add details [E], or attach diagnostics [D]';
    }
    render();
  }

  function updateBugReportDescription(bm, nextDescription) {
    if (!bm || state.bugReportModal !== bm) return;
    if (cachedBugReportModule) {
      updateBugReportDescriptionWithMod(cachedBugReportModule, bm, nextDescription);
      return;
    }
    loadBugReportModule()
      .then((mod) => {
        if (!exited) updateBugReportDescriptionWithMod(mod, bm, nextDescription);
      })
      .catch(() => {});
  }

  async function submitBugReportBrowser(bm) {
    if (!bm || bm.submitting || state.bugReportModal !== bm) return;
    const bugReportMod = await loadBugReportModule();
    if (exited || bm.submitting || state.bugReportModal !== bm) return;
    const enabled = bugReportMod.isBugReportEnabled(state);
    bm.bugReportEnabled = enabled;
    if (!enabled) {
      const msg = 'In-app bug reporting is disabled in Preferences ([P]) — press [C] to copy';
      bm.statusKind = 'warn';
      bm.statusMessage = msg;
      setNotice('warn', msg);
      render();
      return;
    }
    if (isOfflineMode({ env })) {
      const msg = 'Offline mode is active — press [C] to copy the redacted bug report';
      bm.statusKind = 'warn';
      bm.statusMessage = msg;
      setNotice('warn', msg);
      render();
      return;
    }

    cancelBugReportAction();
    const controller = new AbortController();
    bugReportActionController = controller;
    bm.submitting = true;
    bm.submittingAction = 'browser';
    bm.statusMessage = null;
    bm.statusKind = null;
    render();

    const browserOpts = {
      bugReportEnabled: true,
      copyToClipboardAsync: copyTextToClipboardAsync,
      signal: controller.signal,
      env,
      shouldLaunch: () => !exited && !controller.signal.aborted && state.bugReportModal === bm,
      ...(typeof rawServices.openExternalTarget === 'function' ? { openExternalTarget } : {}),
    };

    let res;
    try {
      res = await bugReportMod.openBugReportInBrowser(bm, browserOpts);
    } catch (err) {
      res = { ok: false, error: err?.message || String(err), copiedFallback: false };
    } finally {
      if (bugReportActionController === controller) {
        bugReportActionController = null;
      }
      bm.submitting = false;
      bm.submittingAction = null;
    }

    if (exited || controller.signal.aborted || res?.aborted) return;
    const stillActive = state.bugReportModal === bm;
    if (res?.ok) {
      const msg = res.urlTruncated
        ? res.copiedFullBody
          ? 'Opened GitHub issue in browser (full redacted report copied to clipboard)'
          : 'Opened truncated GitHub issue in browser (clipboard unavailable — press [C] to copy)'
        : 'Opened pre-filled GitHub issue in browser';
      if (stillActive) {
        bm.statusKind = 'ok';
        bm.statusMessage = msg;
      }
      setNotice('ok', msg);
    } else {
      const msg = res?.copiedFallback
        ? 'Browser unavailable — copied full redacted bug report to clipboard'
        : `Could not open browser (${res?.error || 'unavailable'}) — press [C] to copy`;
      if (stillActive) {
        bm.statusKind = 'warn';
        bm.statusMessage = msg;
      }
      setNotice('warn', msg);
    }
    render();
  }

  async function submitBugReportGh(bm) {
    if (!bm || bm.submitting || state.bugReportModal !== bm) return;
    const bugReportMod = await loadBugReportModule();
    if (exited || bm.submitting || state.bugReportModal !== bm) return;
    const enabled = bugReportMod.isBugReportEnabled(state);
    bm.bugReportEnabled = enabled;
    if (!enabled) {
      const msg = 'In-app bug reporting is disabled in Preferences ([P]) — press [C] to copy';
      bm.statusKind = 'warn';
      bm.statusMessage = msg;
      setNotice('warn', msg);
      render();
      return;
    }
    if (isOfflineMode({ env })) {
      const msg = 'Offline mode is active — press [C] to copy the redacted bug report';
      bm.statusKind = 'warn';
      bm.statusMessage = msg;
      setNotice('warn', msg);
      render();
      return;
    }
    if (!bugReportMod.canSubmitBugReportViaGh(bm)) {
      const msg = 'Open in browser [O] to add details (or press [E] / [D] first to submit via gh)';
      bm.statusKind = 'info';
      bm.statusMessage = msg;
      setNotice('info', msg);
      render();
      return;
    }
    if (bm.ghStatus === 'timeout') {
      bm.statusKind = 'info';
      bm.statusMessage = 'Retrying GitHub CLI auth check…';
      probeGhForBugReportWithMod(bugReportMod, bm);
      return;
    }
    if (bm.ghStatus !== 'ready') {
      const reason = bm.ghReason || (bm.ghStatus === 'checking' ? 'Still checking gh CLI' : 'gh CLI unavailable');
      const msg = `${reason} — press [O] to open in browser or [C] to copy`;
      bm.statusKind = 'warn';
      bm.statusMessage = msg;
      setNotice('warn', msg);
      render();
      return;
    }

    cancelBugReportAction();
    const controller = new AbortController();
    bugReportActionController = controller;
    bm.submitting = true;
    bm.submittingAction = 'gh';
    bm.statusMessage = null;
    bm.statusKind = null;
    render();

    let res;
    try {
      res = await submitBugReportViaGh(bm, {
        bugReportEnabled: true,
        ghCmd: bm.ghCmd || undefined,
        env,
        signal: controller.signal,
      });
    } catch (err) {
      res = { ok: false, error: err?.message || String(err) };
    } finally {
      if (bugReportActionController === controller) {
        bugReportActionController = null;
      }
      bm.submitting = false;
      bm.submittingAction = null;
    }

    if (exited || controller.signal.aborted || res?.aborted) return;
    const stillActive = state.bugReportModal && state.bugReportModal.id === bm.id;
    if (res?.ok) {
      if (stillActive) {
        state.bugReportModal = null;
      }
      setNotice('ok', `Created GitHub issue: ${res.issueUrl}`);
    } else if (res?.timedOut) {
      const msg =
        res.error || 'Submission timed out — check existing GitHub issues before retrying to avoid duplicates';
      if (stillActive) {
        bm.statusKind = 'warn';
        bm.statusMessage = msg;
      }
      setNotice('warn', msg);
    } else {
      const msg = `gh issue create failed (${res?.error || 'error'}) — press [O] to open in browser or [C] to copy`;
      if (stillActive) {
        bm.statusKind = 'error';
        bm.statusMessage = msg;
      }
      setNotice('warn', msg);
    }
    render();
  }

  async function installGhFromBugReport(bm) {
    if (!bm || bm.submitting || state.bugReportModal !== bm) return;
    if (isOfflineMode({ env })) {
      const msg = 'Offline mode is active (--offline / HM_OFFLINE=1 / offlineMode); installing gh is disabled — press [C] to copy';
      bm.statusKind = 'warn';
      bm.statusMessage = msg;
      setNotice('warn', msg);
      render();
      return;
    }
    const bugReportMod = await loadBugReportModule();
    if (exited || bm.submitting || state.bugReportModal !== bm) return;
    const enabled = bugReportMod.isBugReportEnabled(state);
    bm.bugReportEnabled = enabled;
    if (!enabled) {
      const msg = 'In-app bug reporting is disabled in Preferences ([P]) — press [C] to copy';
      bm.statusKind = 'warn';
      bm.statusMessage = msg;
      setNotice('warn', msg);
      render();
      return;
    }
    if (bm.ghStatus !== 'unavailable') return;
    const ghResolved = bm.ghInstallAction?.cmd
      ? { entry: bm.ghCatalogEntry || null, installAction: bm.ghInstallAction }
      : resolveCatalogUtilityInstallAction('util-gh', {
          registry: state.registry || undefined,
          ...(typeof rawServices.platform === 'string' ? { platform: rawServices.platform } : {}),
          ...(rawServices.hasBrew !== undefined ? { hasBrew: rawServices.hasBrew } : {}),
        });
    const ghInstallAction = ghResolved.installAction;
    if (!ghInstallAction?.cmd) {
      const msg = 'No automated gh installer on this platform — run `hm install util-gh` or install from https://cli.github.com';
      bm.statusKind = 'warn';
      bm.statusMessage = msg;
      setNotice('warn', msg);
      render();
      return;
    }

    const prereq = detectMissingInstallPrerequisite(ghInstallAction, {
      registry: state.registry || undefined,
      targetId: 'util-gh',
      ...(typeof rawServices.isCommandAvailable === 'function'
        ? { isCommandAvailable: rawServices.isCommandAvailable }
        : {}),
      ...(typeof rawServices.platform === 'string' ? { platform: rawServices.platform } : {}),
      ...(rawServices.hasBrew !== undefined ? { hasBrew: rawServices.hasBrew } : {}),
    });
    if (prereq && (!prereq.canAutoInstall || !prereq.installAction?.cmd)) {
      const msg = `Installing gh requires ${prereq.tool} (${prereq.catalogId}) — install prerequisite first: hm install ${prereq.catalogId}`;
      bm.statusKind = 'warn';
      bm.statusMessage = msg;
      setNotice('warn', msg);
      render();
      return;
    }

    const ghItem = {
      ...(ghResolved.entry || { id: 'util-gh', name: 'GitHub CLI (gh)', vendor: 'GitHub', category: 'Git CLI' }),
      discoverKind: 'utility',
      defaultInstall: ghInstallAction,
    };

    cancelBugReportProbe();
    cancelBugReportAction();
    state.bugReportModal = null;
    render();

    await runInModal(
      prereq ? `Installing ${prereq.name} → GitHub CLI (gh)` : 'Installing GitHub CLI (gh)',
      async (onLine, signal) => {
        let step2Item = ghItem;
        let step2Env;
        if (prereq?.canAutoInstall && prereq.installAction?.cmd) {
          onLine(`=== Step 1/2: Installing prerequisite ${prereq.name} (${prereq.catalogId}) ===`, false);
          const prereqItem = {
            ...(prereq.entry || { id: prereq.catalogId, name: prereq.name }),
            discoverKind: 'utility',
            defaultInstall: prereq.installAction,
          };
          const prereqRes = await runStandaloneDiscoverInstall(prereqItem, onLine, { signal });
          if (!prereqRes?.ok || prereqRes?.cancelled || signal?.aborted) {
            return prereqRes;
          }
          const resolvePostPrereq =
            typeof rawServices.resolveInstalledPrerequisiteTarget === 'function'
              ? rawServices.resolveInstalledPrerequisiteTarget
              : resolveInstalledPrerequisiteTarget;
          const postResolve = resolvePostPrereq(ghItem, prereq, {
            env,
            ...(typeof rawServices.isWin === 'boolean' ? { isWin: rawServices.isWin } : {}),
            ...(rawServices.fs ? { fs: rawServices.fs } : {}),
            ...(rawServices.homeDir ? { homeDir: rawServices.homeDir } : {}),
            ...(Array.isArray(rawServices.searchDirs) ? { searchDirs: rawServices.searchDirs } : {}),
            ...(Array.isArray(rawServices.extraDirs) ? { extraDirs: rawServices.extraDirs } : {}),
            ...(typeof rawServices.resolvePrerequisiteExecutable === 'function'
              ? { resolveExecutable: rawServices.resolvePrerequisiteExecutable }
              : {}),
            ...(typeof rawServices.readWindowsRegistryPath === 'boolean'
              ? { readWindowsRegistryPath: rawServices.readWindowsRegistryPath }
              : {}),
          });
          if (!postResolve?.resolved) {
            const restartMsg =
              postResolve?.message ||
              `Installed prerequisite ${prereq.name}, but '${prereq.tool}' is not yet visible in this shell's PATH. Restart your terminal and run 'hm install util-gh'.`;
            onLine(`\n${restartMsg}`, true);
            setNotice('warn', restartMsg);
            return {
              ok: false,
              code: 1,
              restartRequired: true,
              installedPrerequisite: prereq.catalogId,
              error: restartMsg,
            };
          }
          step2Item = postResolve.target || ghItem;
          step2Env = postResolve.env;
          onLine('\n=== Step 2/2: Installing GitHub CLI (gh) ===', false);
        }
        return runStandaloneDiscoverInstall(step2Item, onLine, {
          signal,
          ...(step2Env ? { env: step2Env } : {}),
        });
      },
      {
        actionLabel: 'Installing GitHub CLI (gh)',
        commandLabel: ghInstallAction.label || null,
        versionTarget: { kind: 'utility', id: 'util-gh', name: 'GitHub CLI (gh)' },
        onClose: () => {
          if (exited) return;
          state.bugReportModal = bm;
          probeGhForBugReportWithMod(bugReportMod, bm);
        },
      }
    );

    if (!exited && !isOfflineMode({ env }) && state.modal?.ok && typeof checkGhCliAvailability === 'function') {
      try {
        const res = await Promise.resolve(checkGhCliAvailability({ env }));
        if (!exited) {
          if (res?.available && res?.authenticated) {
            bm.ghStatus = 'ready';
            bm.ghCmd = res.ghCmd || null;
            bm.ghReason = null;
            bm.statusKind = 'ok';
            bm.statusMessage = 'GitHub CLI ready — press [G] to create issue';
          } else if (res?.available) {
            bm.ghStatus = 'unauthenticated';
            bm.ghCmd = res.ghCmd || null;
            bm.ghReason = res.reason || 'gh CLI is not authenticated';
            bm.statusKind = 'info';
            bm.statusMessage = 'GitHub CLI installed — run `gh auth login` to enable [G] submission';
          }
        }
      } catch {
        // Re-probe will also run when the user closes the log modal.
      }
    }
  }

  const baseActions = createTuiActions({ state, runtime, services, core });
  function openRemoteInfoModal() {
    if (!remoteServer) {
      setNotice('info', 'Remote control is not active (launch with `hm --remote-control`)');
      render();
      return;
    }
    const info = remoteServer.getInfo();
    const lines = [
      `Mode:             ${info.mode}${info.readonly ? ' (read-only)' : ''}`,
      `Remote changes to this host: ${info.allowMutations ? 'allowed (--remote-allow-mutations)' : 'blocked'}`,
      `PID:              ${info.pid}`,
      `Environment GUID: ${info.environmentId || (info.environmentIdOptedOut ? '(opted out)' : '(not set)')}`,
      `OS / Runtime:     ${info.environment?.osFamily || info.environment?.platform || 'unknown'} · Node ${info.environment?.nodeVersion || process.version}`,
      ...(info.ipcEndpoint ? [`Local IPC:        ${info.ipcEndpoint}`] : []),
      ...(info.httpUrl ? [`Loopback URL:     ${info.httpUrl}`] : []),
      ...(Array.isArray(info.lanUrls) && info.lanUrls.length > 0
        ? [`LAN URL(s):       ${info.lanUrls.join(', ')}`]
        : []),
      '',
      'Connect locally:  hm remote info',
      ...(info.lanUrls?.length
        ? [`Connect over LAN: HM_REMOTE_TOKEN=<token> hm remote --url ${info.lanUrls[0]}${info.lanUrls[0].startsWith('http:') ? ' --allow-insecure-http' : ''} screen`]
        : info.httpUrl
          ? [`Connect via HTTP: HM_REMOTE_TOKEN=<token> hm remote --url ${info.httpUrl} screen`]
          : []),
      ...(remoteServer.sessionFile ? [`Session file:     ${remoteServer.sessionFile} (0600, contains token)`] : []),
    ];
    state.textModal = {
      title: 'Remote Control Connection Info',
      subtitle: info.isLan ? 'LAN HTTP(S) + Local IPC (authenticated)' : 'Local Debug Remote Control',
      lines,
      scrollOffset: 0,
    };
    render();
  }

  const actions = {
    ...baseActions,
    openBugReportModal,
    openBugReportForActiveContext,
    closeBugReportModal,
    toggleBugReportDiagnostics,
    toggleBugReportGuid,
    updateBugReportDescription,
    submitBugReportBrowser,
    submitBugReportGh,
    installGhFromBugReport,
    collectLiveDiagnostics,
    openRemoteInfoModal,
    getCommandPaletteActions: () => ({
      ...baseActions.getCommandPaletteActions(),
      openBugReport: () => openBugReportModal({ contextKind: 'general' }),
      sendFullDiagnostics: () => openBugReportForActiveContext({ includeDiagnostics: true, diagnosticScope: 'full' }),
      openRemoteInfo: () => openRemoteInfoModal(),
    }),
  };
  const actionMenu = createActionMenuController({ state, services, core, actions });
  const handleMouse = createMouseHandler({ state, runtime, services, core, actions, actionMenu });
  const handleKeypress = createKeypressHandler({ state, runtime, services, core, actions, actionMenu });

  // Lifecycle guards (ensure clean terminal restoration and cooperative restore drain on exit/signal/error)
  const finishSignalExit = (code, meta = {}, drainResult = null) => {
    reportInterruptedRestores(drainResult);
    if (!exitCalled) {
      exitCalled = true;
      settleExitPromise(code);
      if (meta?.skipTty && !hasCustomExitFn && signalTarget === process && !IS_WIN) {
        const sig = meta.signal || 'SIGTERM';
        try {
          process.kill(process.pid, sig);
          if (typeof SharedArrayBuffer === 'function') {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
          }
        } catch {}
      }
      exitFn(code);
    }
  };
  uninstallSafetyHooks = installTerminalSafetyHooks(exitAltScreen, {
    target: signalTarget,
    exitFn: (code, meta = {}) => {
      if (backupsBusy() && !drainingRestoreExit) {
        drainingRestoreExit = true;
        drainBackups()
          .then((drainResult) => finishSignalExit(code, meta, drainResult))
          .catch(() => finishSignalExit(code, meta, { timedOut: true, outcomes: [] }));
        return;
      }
      finishSignalExit(code, meta, null);
    },
    shouldIgnoreSignal: (signal) =>
      signal === 'SIGINT' && Boolean(stdin.isTTY) && tuiSuspended && Boolean(activeHandoff?.isActive?.()),
    onFatalError: (err, kind) => {
      console.error(`[hm] Fatal ${kind}:`, err);
    },
  });
  opts.onSafetyHooks?.();
  jobControl = createJobControlSuspender({
    target: signalTarget,
    platform: IS_WIN ? 'win32' : process.platform,
    killFn:
      typeof opts.suspendKillFn === 'function'
        ? opts.suspendKillFn
        : signalTarget === process
          ? (pid, sig) => process.kill(pid, sig)
          : null,
    onSuspend: leaveScreenForJobSuspend,
    onResume: returnFromJobSuspend,
    onContinue: repaintAfterContinue,
    // A suspended process keeps the store lock, blocking every other hm backup.
    canSuspend: () => {
      if (!autoBackupInFlight) return true;
      setNotice('warn', 'An automatic backup is running; try suspending again in a moment.');
      render();
      return false;
    },
  });
  enterAltScreen();
  /** Pending until the backup helper loads, so no edit can run ahead of its snapshot. */
  let backupHelperLoading = null;
  const handlePaste = (pastedText) => {
      if (exited || tuiSuspended || isSmallTerminal()) return;
      const topModal = getTopActiveModal(state);
      if (topModal) {
        if (topModal === 'settings') {
          if (cachedSettingsModule) {
            if (cachedSettingsModule.handleSettingsModalPaste(state.settingsModal, pastedText)) {
              render();
            }
          } else {
            const targetSm = state.settingsModal;
            loadSettingsModule()
              .then((mod) => {
                if (!exited && state.settingsModal === targetSm && mod.handleSettingsModalPaste(targetSm, pastedText)) {
                  render();
                }
              })
              .catch(() => {});
          }
          return;
        }
        if (topModal === 'palette') {
          if (handleCommandPalettePaste(state.paletteModal, pastedText)) {
            render();
          }
          return;
        }
        if (topModal === 'bugReport' && state.bugReportModal?.editingDescription) {
          if (cachedBugReportModule) {
            if (cachedBugReportModule.handleBugReportDescriptionPaste(state.bugReportModal, pastedText)) {
              render();
            }
          } else {
            const targetBm = state.bugReportModal;
            loadBugReportModule()
              .then((mod) => {
                if (!exited && state.bugReportModal === targetBm && targetBm.editingDescription && mod.handleBugReportDescriptionPaste(targetBm, pastedText)) {
                  render();
                }
              })
              .catch(() => {});
          }
          return;
        }
        return;
      }
      if (!state.filtering) return;
      const clean = sanitizeText(String(pastedText ?? '').replace(/[\r\n\t]+/g, ' '));
      if (!clean) return;
      state.filter += clean;
      syncSelection(state.tab);
      render();
    };
  const handleKeyChunk = (chunk, routed) => {
    if (exited || tuiSuspended) return;
    const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk ?? '');
    // Batch multi-character printable/multiline unbracketed pastes directly into the Bug Report
    // description editor BEFORE readline splits on \r/\n or emits per-character redraws.
    // A chunk with printable text followed by a single trailing CR (`x\r`, `word\r`) without LF
    // or earlier CRs comes from typed character(s) + Enter batched over SSH/tmux/terminal reads:
    // keep the printable prefix in editBuffer and forward the trailing CR to the keypress path so
    // Enter commits instead of storing a stray newline.
    if (
      !isSmallTerminal() &&
      getTopActiveModal(state) === 'bugReport' &&
      state.bugReportModal?.editingDescription &&
      text.length > 1 &&
      !text.startsWith('\x1b') &&
      !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text) &&
      text.replace(/[\r\n]+/g, '').length > 0
    ) {
      const hasLoneTrailingCr =
        text.endsWith('\r') && !text.includes('\n') && text.indexOf('\r') === text.length - 1;
      if (hasLoneTrailingCr) {
        const prefix = text.slice(0, -1);
        if (prefix.length > 0) {
          if (cachedBugReportModule) {
            cachedBugReportModule.handleBugReportDescriptionPaste(state.bugReportModal, prefix);
            routed.write('\r');
          } else {
            const targetBm = state.bugReportModal;
            loadBugReportModule()
              .then((mod) => {
                if (!exited && state.bugReportModal === targetBm && targetBm.editingDescription) {
                  mod.handleBugReportDescriptionPaste(targetBm, prefix);
                  routed.write('\r');
                }
              })
              .catch(() => {});
          }
        } else {
          routed.write('\r');
        }
        return;
      }
      if (cachedBugReportModule) {
        if (cachedBugReportModule.handleBugReportDescriptionPaste(state.bugReportModal, text)) {
          render();
        }
      } else {
        const targetBm = state.bugReportModal;
        loadBugReportModule()
          .then((mod) => {
            if (!exited && state.bugReportModal === targetBm && targetBm.editingDescription && mod.handleBugReportDescriptionPaste(targetBm, text)) {
              render();
            }
          })
          .catch(() => {});
      }
      return;
    }
    routed.write(chunk);
  };
  /** One demuxer and keypress stream per origin, so remote bytes can never complete a local sequence. */
  const createInputChannel = (source, input) => {
    const demuxer = createInputDemuxer(
      input,
      (ev) => {
        if (exited || tuiSuspended) return;
        const run = () => dispatchInput(source, (from) => handleMouse({ ...ev, source: from }));
        (backupHelperLoading ? backupHelperLoading.then(run) : run()).catch((err) => {
          setNotice('error', `Mouse error: ${err?.message || err}`);
          render();
        });
      },
      (pastedText) => dispatchInput(source, () => handlePaste(pastedText))
    );
    const routed = new PassThrough();
    demuxer.on('data', (chunk) => dispatchInput(source, () => handleKeyChunk(chunk, routed)));
    readline.emitKeypressEvents(routed, { escapeCodeTimeout });
    routed.on('keypress', async (str, key) => {
      try {
        if (backupHelperLoading) await backupHelperLoading;
        await dispatchInput(source, async (from) => {
          if (isSuspendKey(key, str) && requestJobSuspend()) return;
          await handleKeypress(str, key ? { ...key, source: from } : key);
        });
      } catch (err) {
        setNotice('error', err?.message || String(err));
        render();
      }
    });
    return { demuxer, routed };
  };
  ({ demuxer: keyStream, routed: routedKeyStream } = createInputChannel('local', stdin));
  if (typeof stdin.setRawMode === 'function') stdin.setRawMode(true);
  stdin.resume?.();

  stdout.on?.('resize', onResize);

  if (opts.initialState && typeof opts.initialState === 'object') {
    if (opts.initialState.harnesses && !opts.initialState.doctorDiagnostics) {
      await loadDoctorWorkerModule();
      recomputeDoctorDiagnostics();
    }
    if (
      (opts.initialState.harnesses || opts.initialState.ecosystem || opts.initialState.utilities) &&
      !opts.initialState.discoverCatalog
    ) {
      rebuildDiscoverCatalog();
    }
  }

  if (themeSelection.warning) {
    setNotice('warn', themeSelection.warning);
  }

  if (opts.skipInitialRefresh) {
    state.loading = false;
  } else if (!freshLaunch && opts.inventoryCache !== false && !opts.initialState?.harnesses) {
    // Frame-1 hydration (#260): one synchronous cache read, no host probes. `--fresh` skips the read.
    const hydrateStart = performance.now();
    let cachedInventory = null;
    try {
      cachedInventory = loadInventoryCacheSvc();
    } catch {}
    const hydration = hydrateStateFromInventoryCache(state, cachedInventory, {
      catalog: getEffectiveCatalog(cfg.customHarnesses),
    });
    if (hydration.hydrated) {
      // Cached rows are as old as the snapshot: the freshness line says so until the live scan lands.
      markBucketFresh(state, 'local', state.inventoryCacheInfo?.savedAt);
      inventoryCarry = { ...cachedInventory.buckets };
      if (hydration.buckets.includes('harnesses')) {
        applyConfigPinsAndIgnores(state.harnesses, cfg);
        attachDesktopApps(state.harnesses, state.detectDesktopApps ? state.desktopInfo : null);
        state.loading = false;
      }
      rebuildDiscoverCatalog();
      state.inventoryRefreshing = true;
      state.inventoryCacheInfo.hydrateMs = performance.now() - hydrateStart;
    }
  }
  render();

  // Self-PATH shadow check (#519): after frame 1, only in a real interactive session.
  const runPathCheck =
    typeof rawServices.checkHmSelfInstalls === 'function' ||
    (!injectsConfigIo(rawServices) && (opts.pathCheck === true || (stdin === process.stdin && stdout === process.stdout)));
  if (runPathCheck && stdin.isTTY && stdout.isTTY && !isCi && env.HM_NO_PATH_CHECK !== '1') {
    // The modal binds letter keys, so it waits until the user is not typing a filter or in another modal.
    const openWhenIdle = (found) => {
      if (exited) return;
      if (state.filtering || getTopActiveModal(state)) setTimeout(openWhenIdle, 500, found).unref?.();
      else actions.openPathShadowModal(found);
    };
    Promise.resolve()
      .then(() => checkHmSelfInstalls({ env }))
      .then((found) => {
        if (found) openWhenIdle(found);
      })
      .catch(() => {}); // advisory only
  }

  // Load the backup helper right after frame 1; keys wait for it, so every edit is snapshotted.
  const preloading = preloadAutoBackup?.();
  if (typeof preloading?.then === 'function') {
    backupHelperLoading = preloading.finally(() => {
      backupHelperLoading = null;
    });
  }

  // Change-detected backup (#259): after frame 1, off the startup path, only in a real session.
  const autoBackupSvc =
    typeof rawServices.runAutoBackup === 'function'
      ? rawServices.runAutoBackup
      : !injectsConfigIo(rawServices) &&
          (opts.autoBackup === true ||
            (stdin === process.stdin && stdout === process.stdout && !opts.skipInitialRefresh))
        ? DEFAULT_TUI_SERVICES.runAutoBackup
        : null;
  if (autoBackupSvc) {
    const reportFailure = (error) => {
      if (exited) return;
      setNotice('warn', error);
      recordTuiActivity(
        { action: 'backup', targets: [], outcome: 'failed', summary: 'Automatic backup', error },
        { config: state.config }
      );
      render();
    };
    let lastFailure = null;
    // Re-check for as long as the session runs; each attempt is a no-op during the cooldown.
    const scheduleAutoBackup = (delayMs) => {
      if (exited) return;
      autoBackupTimer = setTimeout(async () => {
        let error = null;
        try {
          const run = Promise.resolve(autoBackupSvc({ signal: autoBackupAbort.signal }));
          autoBackupInFlight = run.catch(() => {});
          const res = await run;
          error = res?.status === 'error' ? `Automatic backup failed: ${res.error}` : res?.warning || null;
        } catch (err) {
          error = `Automatic backup failed: ${err?.message || String(err)}`;
        } finally {
          autoBackupInFlight = null;
        }
        if (error && error !== lastFailure) reportFailure(error);
        lastFailure = error;
        scheduleAutoBackup(opts.autoBackupRecheckMs ?? 15 * 60_000);
      }, delayMs);
      autoBackupTimer.unref?.();
    };
    scheduleAutoBackup(opts.autoBackupDelayMs ?? 1500);
  }

  const remoteOpts = remoteRequested ? { ...passedRemoteOpts, enabled: true } : null;

  if (remoteOpts?.enabled) {
    const startRevocation = readRemoteControlConfig().remoteControlRevocation;
    try {
      const { startRemoteControlServer } = await import('./remote/server.js');
      remoteInput = createInputChannel('remote', new PassThrough());
      remoteServer = await startRemoteControlServer(
        {
          state,
          getLastFrame: () => lastRenderedFrame,
          getLastFrameModal: () => lastRenderedModal,
          getLastHitMap: () => lastHitMap,
          getDims: () => ({ cols: lastCols, rows: lastRows }),
          getFirstPaintMs: () => firstPaintMs,
          getPaletteLength: () =>
            filterPaletteItems(buildCommandPaletteItems(state, actions.getCommandPaletteActions()), state.paletteModal?.query).length,
          // Returns a reader for the delay until the first frame painted after this call (null: none yet).
          // With concurrent inputs one paint resolves every open probe; the soak sends one at a time.
          armPaintProbe: () => {
            const t0 = performance.now();
            let paintMs = null;
            const probe = () => {
              paintMs = Math.round((performance.now() - t0) * 100) / 100;
              paintProbes.delete(probe);
            };
            paintProbes.add(probe);
            return () => {
              paintProbes.delete(probe);
              return paintMs;
            };
          },
          injectInput: async (seq) => {
            if (exited || tuiSuspended) return;
            // A bare Esc reaches the keypress handler only after the demuxer and readline timeouts
            // chain, so wait for the keypress itself: a fixed sleep loses that race on a loaded host.
            const stream = remoteInput.routed;
            let onKey;
            let fallback;
            const escapeHandled =
              seq === '\x1b' && stream
                ? new Promise((resolve) => {
                    onKey = resolve;
                    stream.once('keypress', onKey);
                    fallback = setTimeout(resolve, escapeCodeTimeout + 2000);
                  })
                : null;
            remoteInput.demuxer.feedRaw(seq);
            if (escapeHandled) {
              await escapeHandled;
              clearTimeout(fallback);
              stream.off('keypress', onKey);
            }
            await new Promise((r) => setTimeout(r, 25));
          },
          resize: (cols, rows) => {
            stdout.columns = cols;
            stdout.rows = rows;
            // Same path as a real SIGWINCH: the stream's `resize` listeners reflow and repaint.
            if (typeof stdout.emit === 'function') stdout.emit('resize');
            else onResize();
          },
          render,
          refreshAll,
          collectLiveDiagnostics,
          selectItem: (idx) => {
            setSelection(state.tab, idx);
            render();
          },
          resetSelection: (tabId) => {
            resetTabSelection(tabId);
            render();
          },
          selectTab: (target) => {
            const visible = getVisibleTabs(state);
            const raw = String(target).trim().toLowerCase();
            let idx = visible.findIndex((t) => t.id === raw);
            if (idx < 0 && /^\d+$/.test(raw)) {
              const num = Number.parseInt(raw, 10) - 1;
              if (num >= 0 && num < visible.length) idx = num;
            }
            if (idx < 0) return false;
            state.tab = idx;
            state.inspectorScroll = 0;
            syncSelection(visible[idx].id);
            render();
            return true;
          },
          getDenialCount: mutationGate.getDenialCount,
          getLastDenial: mutationGate.getLastDenial,
          openModal: (modalName) => runWithInputSource('remote', () => {
            switch (modalName) {
              case 'help':
                state.showHelp = true;
                state.helpScroll = 0;
                render();
                return true;
              case 'settings':
                actions.openSettingsModal?.();
                return true;
              case 'theme':
                actions.openThemeSelector?.();
                return true;
              case 'palette':
                actions.openCommandPalette?.();
                return true;
              case 'notices':
                actions.openNoticesModal?.();
                return true;
              case 'ps':
                state.psModal = true;
                state.psModalGen = (Number(state.psModalGen) || 0) + 1;
                state.psScroll = 0;
                render();
                return true;
              case 'backup':
                actions.openBackupsModal?.();
                return true;
              case 'bug-report':
                openBugReportForActiveContext({ includeDiagnostics: true });
                return true;
              case 'remote-info':
                openRemoteInfoModal();
                return true;
              default:
                return false;
            }
          }),
          exit: triggerExit,
        },
        {
          ...remoteOpts,
          token: remoteOpts.token !== undefined && remoteOpts.token !== null ? remoteOpts.token : envRemoteToken,
          env: remoteEnvSnapshot,
          onShutdown: (reason) =>
            stopRemoteControl(
              reason === 'revoked' ? 'Remote control disabled' : `Remote control closed (${reason === 'idle' ? 'idle timeout' : 'token expired'})`
            ),
        }
      );
      state.remoteControl = {
        enabled: true,
        mode: remoteServer.mode,
        readonly: remoteServer.readonly,
        allowMutations: remoteServer.allowMutations,
        isLan: remoteServer.isLan,
        ipcEndpoint: remoteServer.ipcEndpoint,
        httpUrl: remoteServer.httpUrl,
        lanUrls: remoteServer.lanUrls,
      };
      recordRemoteLifecycle(
        `Remote control server started (${remoteServer.mode}, ${remoteServer.readonly ? 'read-only' : remoteServer.allowMutations ? 'mutations allowed' : 'mutations blocked'})`
      );
      // `hm config remote-control off` in another shell must also stop this server.
      remoteConfigWatch = setInterval(() => {
        const now = readRemoteControlConfig();
        if (now.remoteControlEnabled === false || now.remoteControlRevocation !== startRevocation) {
          stopRemoteControl('Remote control disabled');
        }
      }, 2000);
      remoteConfigWatch.unref();
      render();
    } catch (err) {
      exitAltScreen();
      throw err;
    }
  }

  if (!opts.skipInitialRefresh) {
    await refreshAll(false, { deferBackgroundScans: true });
  }

  return {
    state,
    render,
    exit: triggerExit,
    exitAltScreen,
    getLastHitMap: () => lastHitMap,
    refreshAll,
    collectLiveDiagnostics,
    persistConfig,
    replacePersistedConfig,
    remoteServer,
    waitForBackgroundHydration: () => bgHydrationPromise,
    waitForExit: () => exitPromise,
  };
}
