import fs from 'node:fs';
import path from 'node:path';
import { setMaxListeners } from 'node:events';
import {
  c,
  cErr,
  statusBadge,
  icons,
  getIconMode,
  SYM,
  asciiVerbatim,
  visibleLength,
} from '../ansi.js';
import {
  resolveCliColumns,
  dividerLine,
  allocateColumnWidths,
  formatTableRow,
  wrapSegments,
  wrapIndentedText,
} from './layout.js';
import { loadConfig } from '../config.js';
import { IS_WIN, getPlatformLabel } from '../platform.js';
import {
  DEFAULT_REGISTRY_URL,
  getAppVersion,
  cleanSingleLine,
  redactUrlForLog,
  redactUrlsInText,
  linkUrl,
  sanitizeRegistryStatusForOutput,
  countHarnessUpdates,
  findCommandSpec,
  canPromptInteractively,
  isDryRun,
  promptConfirm,
  CliError,
  throwMissingArgumentError,
  writePagedOutput,
  isAbortError,
  throwIfAborted,
  raceWithAbort,
  withCliActivity,
} from './shared.js';
import { createCliProgress } from './progress.js';
import { isPlainMode, isQuietMode, writePlainRecords } from './plain.js';
import { JSON_SCHEMA_VERSION } from '../json-contracts.js';
import { toSkillStatusRecord } from '../ecosystem/skills.js';
import { resolveRefreshScope, runScopedRefresh, buildCachedHarnessRows, scanWslForRefresh } from './refresh.js';

/**
 * `hm refresh` (#266): smart refresh by default; `<id>`, `--local`, `--versions` and `--all` narrow or widen the scope.
 */
export async function cmdRefresh(ctx) {
  const { flags, debugLog, signal } = ctx;
  throwIfAborted(signal);
  const scopeInfo = resolveRefreshScope(flags, ctx.positional);
  if (scopeInfo.scope === 'item' || scopeInfo.scope === 'local') {
    await runScopedRefresh(ctx, scopeInfo);
    return;
  }
  const scope = scopeInfo.scope;
  const hostScan = scope !== 'versions';
  const bypassCaches = scope === 'all';
  const cfg = loadConfig();
  const registryUrl = cfg.registryUrl || DEFAULT_REGISTRY_URL;
  const safeRegistryUrl = redactUrlForLog(registryUrl);
  const isJson = flags.has('--json');
  const quiet = isQuietMode(ctx);
  debugLog('refresh:start', { scope, registryUrl: safeRegistryUrl });

  const progress = createCliProgress({
    flags,
    json: isJson,
    quiet,
    signal,
    configNoColor: cfg.noColor === true,
    reducedMotion: Boolean(cfg.reducedMotion),
    iconMode: ctx.cliIconOverride || undefined,
  });

  let compareSemver;
  let getRegistryStatus;
  let readCachedRemoteRegistry;
  let harnesses;
  let registryRes;
  let selfUpdateRes;
  let wslRes = { requested: false };
  let inventoryCacheCleared = false;

  progress.start(
    scope === 'versions'
      ? 'Refreshing upstream versions and catalog...'
      : bypassCaches
        ? 'Refreshing everything (bypassing caches)...'
        : 'Refreshing harnesses, catalog, and CLI status...'
  );
  try {
    const [
      { scanHostHarnesses },
      { checkLatestVersions, compareSemver: cmpSemver, getVersionCachePath, readVersionCache },
      {
        getRegistryStatus: getRegStatus,
        readCachedRemoteRegistry: readCachedReg,
        refreshRemoteRegistry,
      },
      { checkSelfUpdate },
      { readCacheWipeMarker },
    ] = await Promise.all([
      import('../scanner.js'),
      import('../versions.js'),
      import('../registry.js'),
      import('../self-update.js'),
      import('../fs-safe.js'),
    ]);
    compareSemver = cmpSemver;
    getRegistryStatus = getRegStatus;
    readCachedRemoteRegistry = readCachedReg;
    throwIfAborted(signal);

    if (bypassCaches) {
      // The TUI's stale-while-revalidate inventory snapshot is a cache too: drop it so the next start scans live.
      const { invalidateInventoryCache } = await import('../inventory-cache.js');
      inventoryCacheCleared = invalidateInventoryCache().ok === true;
    }

    [harnesses, registryRes, selfUpdateRes] = await raceWithAbort(
      Promise.all([
        (async () => {
          throwIfAborted(signal);
          const versionCacheDir =
            typeof getVersionCachePath === 'function' ? path.dirname(getVersionCachePath()) : null;
          const versionStartWipeMarker = versionCacheDir ? readCacheWipeMarker(versionCacheDir) : undefined;
          let scanned;
          if (hostScan) {
            ({ harnesses: scanned } = await raceWithAbort(
              scanHostHarnesses({ signal, discoveryRoots: ctx.discoveryRoots, bypassVersionCache: bypassCaches }),
              signal
            ));
          } else {
            // `--versions`: rows come from the catalog and version-cache.json; the host disk and PATH stay untouched.
            const { getEffectiveCatalog } = await import('../catalog.js');
            scanned = buildCachedHarnessRows(getEffectiveCatalog(cfg.customHarnesses), readVersionCache());
          }
          throwIfAborted(signal);
          await raceWithAbort(
            checkLatestVersions(scanned, {
              force: true,
              includeStars: false,
              signal,
              ...(versionStartWipeMarker !== undefined ? { expectedWipeMarker: versionStartWipeMarker } : {}),
            }),
            signal
          );
          return scanned;
        })(),
        refreshRemoteRegistry({ force: true, registryUrl, signal }).catch((err) => {
          if (signal?.aborted || isAbortError(err)) throw err;
          return {
            ok: false,
            error: err?.message || 'Registry refresh failed',
          };
        }),
        checkSelfUpdate({ force: true, signal }).catch((err) => {
          if (signal?.aborted || isAbortError(err)) throw err;
          return {
            currentVersion: getAppVersion(),
            latestVersion: null,
            updateAvailable: false,
            error: err?.message || 'Self-update check failed',
          };
        }),
      ]),
      signal
    );
    throwIfAborted(signal);
    if (scopeInfo.wsl) {
      wslRes = await raceWithAbort(scanWslForRefresh(signal), signal);
      throwIfAborted(signal);
    }
  } catch (err) {
    if (!(err instanceof CliError) && !isAbortError(err) && !signal?.aborted) {
      progress.fail(err?.message || 'Refresh failed');
    }
    throw err;
  } finally {
    progress.stop();
  }

  const installed = harnesses.filter((h) => h.installed);
  const { outdated, manualOutdated, skippedOutdated } = countHarnessUpdates(installed, compareSemver);
  const unverifiedInstalled = installed.filter((h) => h.updateStatus === 'unknown').length;
  const needsRepairInstalled = installed.filter((h) => h.health === 'needs-repair').length;
  const allVerifiedCurrent = installed.every(
    (h) => h.updateStatus === 'up-to-date' || h.updateStatus === 'ahead' || h.updateStatus === 'managed'
  );
  const onlineChecked = harnesses.filter((h) => h.latestSource && h.latestSource.type !== 'none');
  const freshVersionChecks = onlineChecked.filter((h) => h.latestCheckStatus === 'fresh').length;
  const offlineVersionChecks = onlineChecked.filter((h) => h.latestCheckStatus === 'offline').length;
  const cachedFallbackChecks = onlineChecked.filter(
    (h) => h.latestCheckFailed && h.latestCheckStatus === 'cached'
  ).length;
  const failedHarnesses = onlineChecked.filter(
    (h) => h.latestCheckStatus === 'failed' || h.latestCheckFailed
  ).map((h) => ({ id: h.id, installed: Boolean(h.installed), error: h.latestCheckError }));
  const failedVersionChecks = failedHarnesses.length;
  const installedCheckFailed =
    failedHarnesses.some((h) => h.installed) ||
    onlineChecked.some((h) => h.installed && h.latestCheckStatus === 'offline');
  const versionCachePersisted = harnesses.versionCachePersisted !== false;
  const versionChecksOk = !installedCheckFailed && offlineVersionChecks === 0 && versionCachePersisted;

  const regFetched = Boolean(registryRes?.ok);
  const rawStatus = registryRes?.status || getRegistryStatus({ registryUrl });
  const status = sanitizeRegistryStatusForOutput(rawStatus);
  const regPersisted = regFetched && (registryRes?.persisted === true || (registryRes?.persisted === undefined && Boolean(registryRes?.status?.cacheFile)));
  const regCachedAvailable = Boolean(regPersisted || readCachedRemoteRegistry(registryUrl)?.data);
  const regOk = regFetched && regPersisted;
  const regSource = status?.source || registryRes?.registry?.source || 'bundled';
  const regUpdatedAt = status?.updatedAt || registryRes?.registry?.updatedAt || null;
  let regError = null;
  if (!regFetched) {
    const rawRegErr = String(registryRes?.error || 'Registry refresh failed');
    const withoutConfiguredUrl =
      registryUrl && safeRegistryUrl ? rawRegErr.replaceAll(registryUrl, safeRegistryUrl) : rawRegErr;
    regError = redactUrlsInText(cleanSingleLine(withoutConfiguredUrl));
  } else if (!regPersisted) {
    const targetCache = status?.targetCacheFile ? ` (${status.targetCacheFile})` : '';
    regError = `Registry update fetched the catalog, but could not persist it to disk cache${targetCache}.`;
  }

  const currentVersion = selfUpdateRes?.currentVersion || getAppVersion();
  const latestVersion = selfUpdateRes?.latestVersion || null;
  const updateAvailable = Boolean(selfUpdateRes?.updateAvailable);
  const selfUpdateError = selfUpdateRes?.error
    ? redactUrlsInText(cleanSingleLine(selfUpdateRes.error))
    : null;
  const selfUpdateVerified = Boolean(!selfUpdateError && latestVersion);
  const selfUpdatePersisted = selfUpdateVerified && selfUpdateRes?.persisted !== false;

  const ok = Boolean(regOk && selfUpdateVerified && selfUpdatePersisted && versionChecksOk);
  const refreshedAt = new Date().toISOString();
  process.exitCode = ok ? 0 : 1;

  debugLog('refresh:done', {
    ok,
    scope,
    installed: installed.length,
    actionableUpdates: outdated.length,
    manualUpdates: manualOutdated.length,
    skippedUpdates: skippedOutdated.length,
    unverified: unverifiedInstalled,
    needsRepair: needsRepairInstalled,
    freshVersionChecks,
    offlineVersionChecks,
    cachedFallbackChecks,
    failedVersionChecks,
    versionCachePersisted,
    registryOk: regOk,
    registryPersisted: regPersisted,
    registryCachedAvailable: regCachedAvailable,
    selfUpdateVerified,
    selfUpdatePersisted,
    selfUpdateError,
  });

  if (isJson) {
    console.log(
      JSON.stringify(
        {
          ok,
          scope,
          refreshedAt,
          hostScan,
          ...(bypassCaches ? { caches: { bypassed: true, inventoryCacheCleared }, wsl: wslRes } : {}),
          harnesses: {
            installed: installed.length,
            actionableUpdates: outdated.length,
            manualUpdates: manualOutdated.length,
            skippedUpdates: skippedOutdated.length,
            unverified: unverifiedInstalled,
            needsRepair: needsRepairInstalled,
            freshChecks: freshVersionChecks,
            offlineChecks: offlineVersionChecks,
            cachedFallbacks: cachedFallbackChecks,
            failedChecks: failedVersionChecks,
            failedHarnesses,
            cachePersisted: versionCachePersisted,
          },
          registry: {
            ok: regOk,
            persisted: regPersisted,
            cachedAvailable: regCachedAvailable,
            source: regSource,
            updatedAt: regUpdatedAt,
            error: regError,
          },
          selfUpdate: {
            currentVersion,
            latestVersion,
            updateAvailable,
            verified: selfUpdateVerified,
            persisted: selfUpdatePersisted,
            error: selfUpdateError,
          },
        },
        null,
        2
      )
    );
    return;
  }

  if (quiet) {
    if (!ok) {
      const errParts = [];
      if (offlineVersionChecks > 0) errParts.push(`${offlineVersionChecks} version check(s) skipped (offline)`);
      if (failedVersionChecks > 0) errParts.push(`${failedVersionChecks} version check(s) failed`);
      if (!versionCachePersisted) errParts.push('version cache write failed');
      if (!regOk) errParts.push(`registry: ${regError || 'refresh failed'}`);
      if (selfUpdateError) errParts.push(`self-update: ${selfUpdateError}`);
      else if (!latestVersion) errParts.push('self-update: could not verify latest release');
      else if (!selfUpdatePersisted) errParts.push('self-update cache write failed');
      console.error(cErr.red(`Refresh failed: ${errParts.join('; ') || 'unknown error'}`));
    }
    return;
  }

  const scopeNote =
    scope === 'versions'
      ? ` ${c.gray('(upstream versions only, no host scan)')}`
      : bypassCaches
        ? ` ${c.gray('(everything, caches bypassed)')}`
        : '';
  console.log(`\n${c.bold(c.cyan('Harness Manager Refresh'))}${scopeNote}\n`);
  const summaryParts = [];
  if (outdated.length > 0) summaryParts.push(c.yellow(`${outdated.length} actionable update(s)`));
  if (manualOutdated.length > 0) summaryParts.push(c.yellow(`${manualOutdated.length} manual update(s)`));
  if (needsRepairInstalled > 0) summaryParts.push(c.red(`${needsRepairInstalled} needs repair`));
  if (offlineVersionChecks > 0) {
    summaryParts.push(c.yellow(`${offlineVersionChecks} offline (cached/unchecked)`));
  }
  if (failedVersionChecks > 0) {
    const cachedNote = cachedFallbackChecks > 0 ? ` (${cachedFallbackChecks} cached fallback)` : '';
    const ids = failedHarnesses.map((h) => h.id).join(', ');
    const message = `${failedVersionChecks} version check(s) failed (${ids})${cachedNote}`;
    summaryParts.push(installedCheckFailed ? c.red(message) : c.yellow(`Catalog warning: ${message}`));
  }
  if (!versionCachePersisted) {
    summaryParts.push(c.red('version cache write failed'));
  }
  if (unverifiedInstalled > 0) {
    summaryParts.push(c.gray(`${unverifiedInstalled} unverified`));
  }
  if (summaryParts.length === 0) {
    if (skippedOutdated.length > 0) {
      summaryParts.push(c.gray(`0 actionable updates (${skippedOutdated.length} ignored/pinned)`));
    } else if (allVerifiedCurrent && offlineVersionChecks === 0) {
      summaryParts.push(c.green('all up to date'));
    } else {
      summaryParts.push(c.gray('no actionable updates'));
    }
  } else if (skippedOutdated.length > 0) {
    summaryParts.push(c.gray(`${skippedOutdated.length} ignored/pinned`));
  }
  console.log(`  Harnesses:  ${c.bold(hostScan ? `${installed.length} installed` : `${installed.length} installed (cached)`)} · ${summaryParts.join(' · ')}`);

  if (regOk) {
    const updatedPart = regUpdatedAt ? c.gray(` · updatedAt ${regUpdatedAt}`) : '';
    const urlPart = safeRegistryUrl ? c.gray(` (${safeRegistryUrl})`) : '';
    console.log(`  Catalog:    ${c.green(regSource)}${updatedPart}${urlPart}`);
  } else {
    const urlPart = safeRegistryUrl ? c.gray(` (${safeRegistryUrl})`) : '';
    console.log(
      `  Catalog:    ${c.yellow(`fallback (${regSource})`)} · ${c.red(regError || 'refresh failed')}${urlPart}`
    );
  }

  if (selfUpdateError) {
    console.log(`  hm CLI:     v${currentVersion} · ${c.yellow(`check failed: ${selfUpdateError}`)}`);
  } else if (!latestVersion) {
    console.log(`  hm CLI:     v${currentVersion} · ${c.yellow('unverified (could not parse latest release version)')}`);
  } else if (!selfUpdatePersisted) {
    console.log(`  hm CLI:     v${currentVersion} -> v${latestVersion} · ${c.red('self-update cache write failed')}`);
  } else if (updateAvailable) {
    console.log(
      `  hm CLI:     ${c.yellow(`v${currentVersion} -> v${latestVersion} available`)} ${c.gray('(run `hm update`)')}`
    );
  } else {
    console.log(`  hm CLI:     ${c.green(`v${currentVersion} (up to date)`)}`);
  }
  if (bypassCaches) {
    if (!wslRes.requested) {
      if (IS_WIN) console.log(`  WSL:       ${c.gray('skipped (pass --wsl to scan distros; that can start stopped ones)')}`);
    } else if (!wslRes.available) {
      console.log(`  WSL:       ${c.gray('not available on this host')}`);
    } else {
      const scannedCount = wslRes.distros.filter((d) => d.scanned).length;
      console.log(`  WSL:       ${scannedCount} of ${wslRes.distros.length} distro(s) scanned`);
    }
  }
  console.log('');
}

export async function cmdStatus(ctx, force = false) {
  const { flags, signal } = ctx;
  throwIfAborted(signal);
  const plain = isPlainMode(ctx);
  if (plain && flags.has('--desktop')) {
    throw new CliError('Option `--desktop` cannot be combined with `--plain` on `hm status`.', {
      exitCode: 2,
      code: 'CONFLICTING_OPTIONS',
      hint: 'Run `hm desktop --plain` to list companion desktop apps in tab-separated format.',
    });
  }
  const cfg = loadConfig();
  const detectDesktop = plain
    ? false
    : flags.has('--desktop')
      ? true
      : flags.has('--no-desktop')
        ? false
        : Boolean(cfg.detectDesktopApps);

  const progress = createCliProgress({
    flags,
    plain: isPlainMode(ctx),
    quiet: isQuietMode(ctx),
    signal,
    configNoColor: cfg.noColor === true,
    reducedMotion: Boolean(cfg.reducedMotion),
    iconMode: ctx.cliIconOverride || undefined,
  });

  let scanController = null;
  let onParentAbort = null;
  let attachDesktopApps;
  let compareSemver;
  let getHostArch;
  let formatBytes;
  let hostRes;
  let desktopInfo;
  let installedUtilities;
  let ecosystem;
  let nodeRuntime = null;
  let nodeRuntimeSummary = '';

  progress.start(force ? 'Checking installed harnesses and latest versions...' : 'Scanning installed harnesses...');
  try {
    const [
      { scanHostHarnesses },
      { scanDesktopApps, attachDesktopApps: attachDesktop },
      { getInstalledUtilitiesAsync, checkUtilityLatestVersions },
      { scanEcosystemAsync },
      { checkLatestVersions, compareSemver: cmpSemver },
      { getHostArch: hostArchFn },
      { formatBytes: fmtBytes },
    ] = await Promise.all([
      import('../scanner.js'),
      import('../desktop.js'),
      import('../utilities.js'),
      import('../ecosystem.js'),
      import('../versions.js'),
      import('../arch.js'),
      import('../updater.js'),
    ]);
    attachDesktopApps = attachDesktop;
    compareSemver = cmpSemver;
    getHostArch = hostArchFn;
    formatBytes = fmtBytes;
    throwIfAborted(signal);

    // Offload ecosystem scan to worker thread and overlap desktop/utility scans with host
    // scanning + network version checks so filesystem traversal never blocks version checks (#177).
    scanController = new AbortController();
    try {
      setMaxListeners(0, scanController.signal);
    } catch {}
    onParentAbort = () => scanController.abort();
    if (signal) {
      if (signal.aborted) {
        scanController.abort();
        throwIfAborted(signal);
      }
      signal.addEventListener('abort', onParentAbort, { once: true });
    }

    const hostBranch = raceWithAbort(
      scanHostHarnesses({ signal: scanController.signal }).then(async (res) => {
        if (scanController.signal.aborted) return res;
        await raceWithAbort(
          checkLatestVersions(res.harnesses, {
            force,
            includeStars: false,
            signal: scanController.signal,
          }),
          scanController.signal
        );
        return res;
      }),
      scanController.signal
    );
    const desktopBranch = detectDesktop
      ? scanDesktopApps({ signal: scanController.signal })
      : Promise.resolve(null);
    const utilitiesBranch = getInstalledUtilitiesAsync({
      probeVersions: true,
      signal: scanController.signal,
    }).then(async (utils) => {
      if (scanController.signal.aborted) return utils;
      await raceWithAbort(
        checkUtilityLatestVersions(utils, {
          force,
          cacheOnly: !force,
          signal: scanController.signal,
        }),
        scanController.signal
      );
      return utils;
    });
    const ecosystemBranch = scanEcosystemAsync({ signal: scanController.signal });
    // #595: Node.js runtime manager + EOL / Active LTS status (cached, else one bounded fetch).
    const nodeRuntimeBranch = import('../node-runtime.js')
      .then(async (m) => {
        const report = await m.resolveNodeRuntime({ signal: scanController.signal, force: Boolean(force) });
        nodeRuntimeSummary = m.formatNodeRuntimeSummary(report);
        return report;
      })
      .catch(() => null);

    [hostRes, desktopInfo, installedUtilities, ecosystem, nodeRuntime] = await Promise.all([
      hostBranch,
      desktopBranch,
      utilitiesBranch,
      ecosystemBranch,
      nodeRuntimeBranch,
    ]);
    throwIfAborted(signal);
  } catch (err) {
    scanController?.abort();
    if (!(err instanceof CliError) && !isAbortError(err) && !signal?.aborted) {
      progress.fail(err?.message || (force ? 'Version check failed' : 'Status scan failed'));
    }
    throw err;
  } finally {
    progress.stop();
    if (onParentAbort) {
      signal?.removeEventListener('abort', onParentAbort);
    }
  }
  const { harnesses, artifacts } = hostRes;
  if (desktopInfo) attachDesktopApps(harnesses, desktopInfo);

  if (flags.has('--json')) {
    console.log(
      JSON.stringify(
        {
          schemaVersion: JSON_SCHEMA_VERSION,
          harnesses,
          artifacts,
          desktopApps: desktopInfo?.installed || [],
          utilities: installedUtilities,
          skills: (ecosystem.skills || []).map(toSkillStatusRecord),
          ecosystemSummary: {
            mcps: ecosystem.mcpGroups?.length || ecosystem.mcpServers?.length || 0,
            skills: ecosystem.skills?.length || 0,
            lsps: ecosystem.lsps?.length || 0,
            hooks: ecosystem.hooks?.length || 0,
          },
          nodeRuntime,
        },
        null,
        2
      )
    );
    return;
  }

  if (isPlainMode(ctx)) {
    const installed = harnesses.filter((h) => h.installed);
    writePlainRecords(
      installed.map((h) => [
        h.id || null,
        h.name || null,
        h.installedVersion || null,
        h.latestVersion || (h.updateStatus === 'managed' ? 'managed' : null),
        h.updateStatus || 'unknown',
        h.source || null,
        h.activePath || null,
      ])
    );
    return;
  }

  const cols = resolveCliColumns();
  const statusCols = allocateColumnWidths(
    cols,
    [
      { key: 'id', min: 7, max: 11, weight: 0.5 },
      { key: 'harness', min: 10, max: 18, weight: 1 },
      { key: 'installed', min: 8, max: 12, weight: 0.6 },
      { key: 'latest', min: 8, max: 12, weight: 0.6 },
      { key: 'status', min: 8, max: 10, weight: 0.4 },
      { key: 'source', min: 8, max: 24, weight: 1.5 },
      { key: 'notes', min: 6, flex: true, weight: 2 },
    ],
    2,
    1
  );
  const installed = harnesses.filter((h) => h.installed);
  console.log('');
  console.log(
    formatTableRow(
      [
        c.bold('ID'),
        c.bold('HARNESS'),
        c.bold('INSTALLED'),
        c.bold('LATEST'),
        c.bold('STATUS'),
        c.bold('SOURCE'),
        c.bold('NOTES'),
      ],
      statusCols,
      2,
      1
    )
  );
  console.log(c.gray(dividerLine(cols)));

  for (const h of installed) {
    const notes = [];
    if (h.ignored) notes.push(c.gray('ignored'));
    if (h.pinnedVersion) notes.push(c.cyan(`pinned:${cleanSingleLine(String(h.pinnedVersion))}`));
    if (!h.inPath) notes.push(c.yellow('off PATH'));
    if (h.archMismatch) {
      notes.push(
        h.archStatus === 'incompatible'
          ? c.red(`${h.arch} incompatible`)
          : c.yellow(`${h.arch}${SYM.neq}${h.hostArch}`)
      );
    }
    if (h.duplicates?.length) notes.push(c.yellow(`${h.duplicates.length} dup`));
    if (h.diskFootprintUnscanned) {
      notes.push(c.yellow('data: unscanned'));
    } else if (h.diskFootprintCapped) {
      notes.push(c.yellow(`data: ${SYM.gte} ${formatBytes(h.dataBytes || 0)}`));
    }
    if (detectDesktop && h.desktopApp) notes.push(c.cyan(`app:${h.desktopApp.version || 'yes'}`));
    if (h.healthNote && h.health !== 'not-in-path') notes.push(c.red(cleanSingleLine(h.healthNote)));
    const latestCol = h.latestVersion || (h.updateStatus === 'managed' ? c.gray('via app') : '—');
    console.log(
      formatTableRow(
        [
          c.cyan(h.id),
          h.name,
          h.installedVersion || '—',
          latestCol,
          statusBadge(h.updateStatus),
          h.source || '—',
          notes.join(' · '),
        ],
        statusCols,
        2,
        1
      )
    );
  }

  const { outdated, manualOutdated, skippedOutdated } = countHarnessUpdates(installed, compareSemver);
  const offlineSkippedChecks = installed.filter((h) => h.latestCheckStatus === 'offline').length;
  const dups = installed.reduce((n, h) => n + (h.duplicates?.length || 0), 0);
  const broken = installed.filter((h) => h.health === 'needs-repair').length;
  const incompatibleArch = installed.filter((h) => h.archMismatch && h.archStatus === 'incompatible').length;
  const emulated = installed.filter((h) => h.archMismatch && h.archStatus !== 'incompatible').length;
  const totalArtBytes = artifacts.reduce((n, a) => n + (a.sizeBytes || 0), 0);

  const statusUpdateParts = [];
  if (outdated.length) statusUpdateParts.push(c.yellow(`${outdated.length} update(s) available`));
  if (manualOutdated.length) statusUpdateParts.push(c.yellow(`${manualOutdated.length} manual update(s)`));
  if (offlineSkippedChecks > 0) {
    statusUpdateParts.push(c.yellow(`${offlineSkippedChecks} offline (cached/unchecked)`));
  }
  if (statusUpdateParts.length === 0) {
    statusUpdateParts.push(
      skippedOutdated.length
        ? c.gray(`no actionable updates (${skippedOutdated.length} ignored/pinned)`)
        : c.green('all checked up to date')
    );
  } else if (skippedOutdated.length) {
    statusUpdateParts.push(c.gray(`${skippedOutdated.length} ignored/pinned`));
  }

  const summarySegments = [
    `${c.bold(`${installed.length} installed`)} ${c.gray(`(${getPlatformLabel()} ${getHostArch()})`)}`,
    ...statusUpdateParts,
    ...(dups ? [c.yellow(`${dups} duplicate(s)`)] : []),
    ...(emulated ? [c.yellow(`${emulated} emulated`)] : []),
    ...(incompatibleArch ? [c.red(`${incompatibleArch} incompatible arch`)] : []),
    ...(broken ? [c.red(`${broken} needs repair`)] : []),
    ...(artifacts.length ? [c.cyan(`${artifacts.length} leftover artifact(s) (${formatBytes(totalArtBytes)})`)] : []),
  ];

  console.log('');
  for (const line of wrapSegments(summarySegments, cols, { indent: 2, continuationIndent: 4, sep: ' · ' })) {
    console.log(line);
  }
  if (desktopInfo && desktopInfo.installed.length > 0) {
    const appNames = desktopInfo.installed.map((a) => c.gray(a.name));
    appNames.push(`(${c.bold('hm desktop')} for details)`);
    for (const line of wrapSegments(appNames, cols, {
      indent: 2,
      continuationIndent: 4,
      sep: ', ',
      prefix: `${c.bold(`${desktopInfo.installed.length} desktop app(s):`)} `,
    })) {
      console.log(line);
    }
  }
  if (installedUtilities.length > 0) {
    const utilItems = installedUtilities
      .slice(0, 6)
      .map((u) => c.gray(u.version ? `${u.name} (v${u.version})` : u.name));
    if (installedUtilities.length > 6) {
      utilItems.push(c.gray(`+${installedUtilities.length - 6} more`));
    }
    for (const line of wrapSegments(utilItems, cols, {
      indent: 2,
      continuationIndent: 4,
      sep: ', ',
      prefix: `${c.bold(`${installedUtilities.length} utility(ies):`)} `,
    })) {
      console.log(line);
    }
  }
  if (nodeRuntime && nodeRuntimeSummary) {
    const nodeColor = nodeRuntime.eol?.isEol || nodeRuntime.eol?.approaching ? c.yellow : nodeRuntime.status === 'outdated' ? c.cyan : c.gray;
    for (const line of wrapSegments([nodeColor(cleanSingleLine(nodeRuntimeSummary))], cols, {
      indent: 2,
      continuationIndent: 4,
      sep: '  ',
      prefix: `${c.bold('Node.js:')} `,
    })) {
      console.log(line);
    }
  }
  const mcpCnt = ecosystem.mcpGroups?.length || ecosystem.mcpServers?.length || 0;
  const skillCnt = ecosystem.skills?.length || 0;
  const lspCnt = ecosystem.lsps?.length || 0;
  if (mcpCnt > 0 || skillCnt > 0 || lspCnt > 0) {
    for (const line of wrapSegments(
      [
        c.gray(`${mcpCnt} MCP · ${skillCnt} skill(s) · ${lspCnt} LSP`),
        `(${c.bold('hm ecosystem')} for details)`,
      ],
      cols,
      { indent: 2, continuationIndent: 4, sep: '  ', prefix: `${c.bold('Ecosystem:')} ` }
    )) {
      console.log(line);
    }
  }
  if (outdated.length) {
    for (const line of wrapIndentedText('Run hm update --all or open hm TUI to update.', cols, { indent: 2 })) {
      console.log(line);
    }
  }
  if (dups || broken || artifacts.length) {
    for (const line of wrapIndentedText('Run hm doctor for duplicate/cleanup details.', cols, { indent: 2 })) {
      console.log(line);
    }
  }
  console.log('');
}

export async function cmdDesktop(ctx) {
  const { flags, signal } = ctx;
  throwIfAborted(signal);
  const [{ scanHostHarnesses }, { scanDesktopApps }] = await Promise.all([
    import('../scanner.js'),
    import('../desktop.js'),
  ]);
  throwIfAborted(signal);
  const cfg = loadConfig();
  const [{ harnesses }, desktopInfo] = await raceWithAbort(
    Promise.all([
      scanHostHarnesses({ signal }),
      scanDesktopApps({ signal }),
    ]),
    signal
  );
  throwIfAborted(signal);

  if (flags.has('--json')) {
    console.log(JSON.stringify({ enabled: cfg.detectDesktopApps, ...desktopInfo }, null, 2));
    return;
  }

  if (isPlainMode(ctx)) {
    writePlainRecords(
      (desktopInfo.installed || []).map((app) => [
        app.id || null,
        app.name || null,
        app.version || null,
        app.arch || null,
        app.source || null,
        app.installPath || null,
      ])
    );
    return;
  }

  console.log(`\n${c.bold(c.cyan('Companion AI Desktop Apps'))}\n`);
  if (desktopInfo.installed.length === 0) {
    console.log(`  ${c.gray('No companion AI desktop apps detected.')}\n`);
    return;
  }

  const cols = resolveCliColumns();
  const desktopCols = allocateColumnWidths(
    cols,
    [
      { key: 'app', min: 10, max: 20, weight: 1 },
      { key: 'version', min: 8, max: 17, weight: 0.6 },
      { key: 'arch', min: 6, max: 9, weight: 0.3 },
      { key: 'source', min: 7, max: 14, weight: 0.6 },
      { key: 'cli', min: 10, max: 18, weight: 1 },
      { key: 'path', min: 10, flex: true, weight: 2.5 },
    ],
    2,
    1
  );
  console.log(
    formatTableRow(
      [
        c.bold('APP'),
        c.bold('VERSION'),
        c.bold('ARCH'),
        c.bold('SOURCE'),
        c.bold('LINKED CLI'),
        c.bold('PATH'),
      ],
      desktopCols,
      2,
      1
    )
  );
  console.log(c.gray(dividerLine(cols)));

  for (const app of desktopInfo.installed) {
    const linked = app.harnessId ? harnesses.find((h) => h.id === app.harnessId) : null;
    const archCol = app.archMismatch
      ? app.archStatus === 'incompatible'
        ? c.red(`${icons.error} ${app.arch}`)
        : c.yellow(`${icons.warn} ${app.arch}`)
      : app.arch
        ? c.green(app.arch)
        : c.gray('—');
    const cliCol = linked
      ? linked.installed
        ? c.green(`${icons.cli} ${linked.id} ${linked.installedVersion || ''}`.trim())
        : c.gray(`${icons.avail} ${linked.id} (off)`)
      : c.gray('—');
    console.log(
      formatTableRow(
        [
          c.bold(app.name),
          app.version || '—',
          archCol,
          app.source || '—',
          cliCol,
          c.gray(app.installPath || '—'),
        ],
        desktopCols,
        2,
        1
      )
    );
  }

  console.log('');
  for (const line of wrapSegments(
    [
      c.bold(`${desktopInfo.installed.length} detected`),
      `Auto-detect in TUI/status: ${cfg.detectDesktopApps ? c.green('ON') : c.yellow('OFF')}`,
      c.gray(`(toggle via \`hm config desktop ${cfg.detectDesktopApps ? 'off' : 'on'}\` or [a] in Installed tab)`),
    ],
    cols,
    { indent: 2, continuationIndent: 4, sep: ' · ' }
  )) {
    console.log(line);
  }
  if (!desktopInfo.appxAvailable) {
    for (const line of wrapIndentedText(
      'MSIX Store package query was unavailable in this shell (showing direct .exe installs only).',
      cols,
      { indent: 2, continuationIndent: 4, prefix: `${c.yellow('Note:')} ` }
    )) {
      console.log(line);
    }
  }
  console.log('');
}

export async function cmdPs(ctx, deps = null) {
  const { flags, signal } = ctx;
  throwIfAborted(signal);
  const [{ scanRunningProcesses }, { formatBytes }, { listLiveMuxPanes, joinProcessesWithMuxPanes }] = await Promise.all([
    import('../processes.js'),
    import('../updater.js'),
    import('../mux/index.js'),
  ]);
  throwIfAborted(signal);
  const scanProcFn = typeof deps?.scanRunningProcesses === 'function' ? deps.scanRunningProcesses : scanRunningProcesses;
  const listMuxFn = typeof deps?.listLiveMuxPanes === 'function' ? deps.listLiveMuxPanes : listLiveMuxPanes;
  const [procInfo, muxRes] = await Promise.all([
    scanProcFn({ signal }),
    listMuxFn({ signal }).catch(() => ({ ok: false, backend: null, backends: [], panes: [], error: null })),
  ]);
  throwIfAborted(signal);

  const joined = joinProcessesWithMuxPanes(procInfo, muxRes?.panes || []);
  const enrichedProcesses = (procInfo.activeProcesses || []).map((p) => {
    const key = String(p?.name || '').toLowerCase();
    const stem = key.endsWith('.exe') ? key.slice(0, -4) : key;
    const panes = joined.panesByProcessName.get(key) || joined.panesByProcessName.get(stem) || [];
    return panes.length > 0 ? { ...p, muxPanes: panes } : p;
  });

  if (flags.has('--json')) {
    console.log(JSON.stringify({
      schemaVersion: JSON_SCHEMA_VERSION,
      available: procInfo.available,
      wslVm: procInfo.wslVm,
      totalAiRamBytes: procInfo.totalAiRamBytes,
      activeProcesses: enrichedProcesses,
      mux: {
        backend: muxRes?.backend || null,
        backends: Array.isArray(muxRes?.backends) ? muxRes.backends : [],
        panes: joined.matchedPanes,
      },
    }, null, 2));
    return;
  }

  if (isPlainMode(ctx)) {
    const records = [];
    if (procInfo.wslVm?.running) {
      records.push(['wsl', 'vmmemWSL', procInfo.wslVm.pidCount || 1, procInfo.wslVm.ramBytes || 0]);
    }
    for (const p of procInfo.activeProcesses || []) {
      records.push(['process', p.name || null, p.pidCount ?? 0, p.ramBytes ?? 0]);
    }
    writePlainRecords(records);
    return;
  }

  console.log(`\n${c.bold(c.cyan('Live AI Processes & RAM'))}\n`);
  if (procInfo.wslVm.running) {
    console.log(`  ${c.bold('WSL2 VM (vmmemWSL):')} ${c.yellow(formatBytes(procInfo.wslVm.ramBytes))}\n`);
  } else if (IS_WIN) {
    console.log(`  ${c.gray('WSL2 VM (vmmemWSL): stopped (0 B)')}\n`);
  }

  if (enrichedProcesses.length === 0) {
    console.log(`  ${c.gray('No tracked AI harnesses or companion apps detected in process list.')}\n`);
    return;
  }

  const hasMuxPanes = joined.matchedPanes.length > 0;
  const cols = resolveCliColumns();
  const psCols = allocateColumnWidths(
    cols,
    hasMuxPanes
      ? [
          { key: 'process', min: 14, max: 28, flex: true, weight: 1.6 },
          { key: 'count', min: 6, max: 8 },
          { key: 'ram', min: 8, max: 14, weight: 0.5 },
          { key: 'mux', min: 14, max: 36, flex: true, weight: 1.4 },
        ]
      : [
          { key: 'process', min: 14, max: 32, flex: true, weight: 2 },
          { key: 'count', min: 6, max: 8 },
          { key: 'ram', min: 8, max: 16, weight: 0.5 },
        ],
    2,
    2
  );
  console.log(
    formatTableRow(
      hasMuxPanes
        ? [c.bold('PROCESS'), c.bold('COUNT'), c.bold('RAM'), c.bold('MUX PANE')]
        : [c.bold('PROCESS'), c.bold('COUNT'), c.bold('RAM')],
      psCols,
      2,
      2
    )
  );
  console.log(c.gray(dividerLine(cols)));
  for (const p of enrichedProcesses) {
    const row = [c.cyan(p.name), String(p.pidCount), c.bold(formatBytes(p.ramBytes))];
    if (hasMuxPanes) {
      const labels = Array.isArray(p.muxPanes)
        ? p.muxPanes.map((mp) => cleanSingleLine(mp.displayLabel || `${mp.backend} ${mp.label}`)).join(', ')
        : '—';
      row.push(Array.isArray(p.muxPanes) && p.muxPanes.length > 0 ? c.magenta(labels) : c.gray('—'));
    }
    console.log(formatTableRow(row, psCols, 2, 2));
  }
  if (hasMuxPanes) {
    console.log(`\n  ${c.bold('Live Agent Panes:')}`);
    for (const pane of joined.matchedPanes) {
      const pidLabel = pane.pid ? ` pid ${pane.pid}` : '';
      const cmdLabel = pane.harnessId || pane.processName || pane.command || '';
      console.log(
        `    ${c.magenta(`[${cleanSingleLine(pane.backend)}]`)} ${c.bold(cleanSingleLine(pane.label))}${c.gray(`${pidLabel}${cmdLabel ? ` · ${cleanSingleLine(cmdLabel)}` : ''}`)}`
      );
    }
  }
  console.log(`\n  ${c.bold('Total tracked AI RAM:')} ${c.cyan(formatBytes(procInfo.totalAiRamBytes))}\n`);
}

export async function cmdSessions(ctx) {
  const { flags, positional } = ctx;
  const [{ scanRecentSessions }, { formatRelativeAge }] = await Promise.all([
    import('../sessions.js'),
    import('../wsl.js'),
  ]);
  const filterId = positional[0]?.toLowerCase() || null;
  const sessions = scanRecentSessions(20, filterId);
  if (flags.has('--json')) {
    console.log(JSON.stringify(sessions, null, 2));
    return;
  }
  if (isPlainMode(ctx)) {
    writePlainRecords(
      (sessions || []).map((s) => [
        s.harnessId || null,
        s.harnessName || null,
        Number.isFinite(s.mtimeMs) ? new Date(s.mtimeMs).toISOString() : null,
        s.title || null,
        s.resumeLabel || null,
      ])
    );
    return;
  }
  console.log(`\n${c.bold(c.cyan('Recent AI Coding Sessions'))}\n`);
  if (sessions.length === 0) {
    console.log(`  ${c.gray('No recent local sessions found.')}\n`);
    return;
  }
  const cols = resolveCliColumns();
  const sessionCols = allocateColumnWidths(
    cols,
    [
      { key: 'harness', min: 10, max: 16, weight: 0.6 },
      { key: 'age', min: 6, max: 9, weight: 0.2 },
      { key: 'title', min: 14, max: 42, flex: true, weight: 1.5 },
      { key: 'resume', min: 14, flex: true, weight: 1.5 },
    ],
    2,
    2
  );
  console.log(
    formatTableRow(
      [c.bold('HARNESS'), c.bold('AGE'), c.bold('TITLE / PROJECT'), c.bold('RESUME COMMAND')],
      sessionCols,
      2,
      2
    )
  );
  console.log(c.gray(dividerLine(cols)));
  for (const s of sessions) {
    // A shell-quoted command is copied into a shell: folding `’` to `'` inside the quotes would
    // close them early, so `--ascii` prints it character for character (#331).
    const resumeText = asciiVerbatim(cleanSingleLine(s.resumeLabel || ''));
    const resumeFits = visibleLength(resumeText) <= (sessionCols[3] || 0);
    console.log(
      formatTableRow(
        [
          c.cyan(s.harnessName),
          c.gray(formatRelativeAge(s.mtimeMs)),
          s.title,
          resumeFits ? c.gray(resumeText) : c.gray('(below)'),
        ],
        sessionCols,
        2,
        2
      )
    );
    if (!resumeFits && resumeText) {
      // Print full copyable resume command intact on its own line rather than truncating UUIDs.
      console.log(`    ${c.gray(resumeText)}`);
    }
  }
  console.log('');
}

export async function cmdChangelog(ctx) {
  const { flags, positional, signal } = ctx;
  throwIfAborted(signal);
  const targetId = positional[0]?.toLowerCase();
  if (!targetId) {
    throwMissingArgumentError(findCommandSpec('changelog'), 'Missing required harness <id>.');
  }
  const [{ scanHostHarnesses }, { fetchReleaseNotes }] = await Promise.all([
    import('../scanner.js'),
    import('../versions.js'),
  ]);
  throwIfAborted(signal);
  const { harnesses } = await raceWithAbort(scanHostHarnesses({ signal }), signal);
  throwIfAborted(signal);
  const target = harnesses.find((h) => h.id === targetId || h.commands.includes(targetId));
  if (!target) {
    throw new CliError(`Unknown harness "${cleanSingleLine(targetId)}".`, {
      exitCode: 1,
      code: 'NOT_FOUND',
      hint: "Run 'hm status' to see known harnesses.",
    });
  }
  const ascii = flags.has('--ascii') || getIconMode() === 'ascii';
  const notes = await raceWithAbort(
    fetchReleaseNotes(target, { force: flags.has('--fresh'), signal, ascii }),
    signal
  );
  throwIfAborted(signal);
  if (flags.has('--json')) {
    console.log(JSON.stringify(notes, null, 2));
    return;
  }
  const dash = ascii ? '--' : SYM.dash;
  const dot = ascii ? '|' : SYM.dot;
  const outLines = [
    `\n${c.bold(c.cyan(`${target.name} ${dash} Release Notes (${notes.version})`))}`,
    `  ${c.gray(`Source: ${notes.source}${notes.publishedAt ? ` ${dot} ${notes.publishedAt}` : ''}`)}`,
  ];
  if (notes.url) outLines.push(`  ${c.gray(`URL:    ${linkUrl(notes.url)}`)}`);
  outLines.push('');
  outLines.push(String(notes.body ?? ''));
  outLines.push('');
  await writePagedOutput(`${outLines.join('\n')}\n`, ctx);
}

export async function cmdWsl(ctx, deps = null) {
  const isShutdown = ctx.flags.has('--shutdown');
  if (!isShutdown && !ctx.flags.has('--stop')) return runWslCommand(ctx, deps);
  const distro = isShutdown ? null : String(ctx.positional?.[0] ?? '').trim() || null;
  return withCliActivity(
    ctx,
    {
      action: 'wsl',
      targets: distro ? [distro] : [],
      summary: isShutdown ? 'hm wsl --shutdown' : 'hm wsl --stop',
    },
    () => runWslCommand(ctx, deps)
  );
}

async function runWslCommand(ctx, deps = null) {
  const { flags, positional, signal } = ctx;
  throwIfAborted(signal);
  const isJson = flags.has('--json');
  const quiet = isQuietMode(ctx);
  const isWin = deps && typeof deps.isWin === 'boolean' ? deps.isWin : IS_WIN;
  const dryRun = isDryRun(ctx);
  const autoYes = flags.has('--yes') || flags.has('-y');
  const noInputFlag = Boolean(ctx.noInput || flags.has('--no-input'));
  const isShutdownMode = flags.has('--shutdown');
  const isStopMode = flags.has('--stop');

  if (dryRun && !isShutdownMode && !isStopMode) {
    throw new CliError('Option `--dry-run`/`-n` on `hm wsl` is only supported with `--shutdown` or `--stop`.', {
      exitCode: 2,
      code: 'INVALID_OPTION',
      hint: 'Example: `hm wsl --shutdown --dry-run` or `hm wsl --stop Ubuntu -n`.',
    });
  }
  const hasStopTarget = isStopMode && positional.length > 0;
  const stopTargetDistro = hasStopTarget ? String(positional[0] ?? '').trim() : null;
  if (hasStopTarget && !stopTargetDistro) {
    throw new CliError('Target [distro] for `hm wsl --stop [distro]` cannot be empty or whitespace.', {
      exitCode: 2,
      code: 'INVALID_ARG',
      hint: 'Pass a WSL distro name (e.g. `hm wsl --stop Ubuntu`), or omit the argument to shut down WSL2.',
    });
  }

  const isInteractive =
    typeof deps?.isInteractive === 'function'
      ? Boolean(deps.isInteractive(ctx))
      : canPromptInteractively(ctx);
  const confirmFn =
    typeof deps?.promptConfirm === 'function'
      ? deps.promptConfirm
      : (q) =>
          promptConfirm(q, {
            input: ctx?.stdin || process.stdin,
            output: ctx?.stderr || process.stderr,
            signal,
          });

  if (!isWin) {
    const errMsg = `Running natively on ${getPlatformLabel()}`;
    if (dryRun && (isShutdownMode || isStopMode)) {
      process.exitCode = 1;
      if (isShutdownMode || !hasStopTarget) {
        if (isJson) {
          console.log(
            JSON.stringify(
              {
                schemaVersion: JSON_SCHEMA_VERSION,
                ok: false,
                dryRun: true,
                action: 'shutdown',
                available: false,
                error: errMsg,
                runningDistros: null,
                wouldTerminateCount: null,
              },
              null,
              2
            )
          );
          return;
        }
        console.log(c.bold('Dry-run preview (WSL2 will not be shut down):'));
        console.log(c.yellow(`  Unable to enumerate running WSL distros (${errMsg}); affected distro count is unknown.`));
        return;
      }
      if (isJson) {
        console.log(
          JSON.stringify(
            {
              schemaVersion: JSON_SCHEMA_VERSION,
              ok: false,
              dryRun: true,
              action: 'stop',
              distro: stopTargetDistro,
              available: false,
              error: errMsg,
            },
            null,
            2
          )
        );
        return;
      }
      console.log(c.bold('Dry-run preview (WSL distro will not be stopped):'));
      console.log(
        c.yellow(`  Unable to enumerate WSL distros (${errMsg}); target "${asciiVerbatim(cleanSingleLine(stopTargetDistro))}" could not be verified.`)
      );
      return;
    }
    if (isShutdownMode || isStopMode) {
      // An action that cannot run fails with the versioned action shape, never the inventory shape.
      process.exitCode = 1;
      if (isJson) {
        const action = isShutdownMode || !hasStopTarget ? 'shutdown' : 'stop';
        console.log(
          JSON.stringify(
            {
              schemaVersion: JSON_SCHEMA_VERSION,
              ok: false,
              action,
              ...(action === 'stop' ? { distro: stopTargetDistro } : {}),
              error: errMsg,
            },
            null,
            2
          )
        );
        return;
      }
    }
    if (isJson) {
      console.log(
        JSON.stringify(
          { schemaVersion: JSON_SCHEMA_VERSION, available: false, error: errMsg, distros: [] },
          null,
          2
        )
      );
      return;
    }
    console.log(
      c.gray(`${errMsg} — use \`hm status\` or \`hm\` directly to manage native Linux harnesses.`)
    );
    return;
  }
  const { listWslDistros, scanWslDistro, loadWslCache, formatRelativeAge, terminateWslDistro, shutdownWsl } =
    deps?.wsl || (await import('../wsl.js'));
  throwIfAborted(signal);

  const resolveTrustedWslExe = () => {
    if (typeof deps?.resolveWslExe === 'function') {
      return deps.resolveWslExe();
    }
    const sysRoot = String(process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows').trim();
    if (!sysRoot || !path.win32.isAbsolute(sysRoot)) return null;
    const candidates = [
      path.win32.join(sysRoot, 'System32', 'wsl.exe'),
      path.win32.join(sysRoot, 'Sysnative', 'wsl.exe'),
    ];
    for (const cand of candidates) {
      try {
        const st = fs.statSync(cand);
        if (st.isFile()) return cand;
      } catch {}
    }
    return null;
  };

  const queryDistrosForPreview = async (trustedWslExe) => {
    if (deps?.wsl && typeof deps.wsl.listWslDistros === 'function') {
      return await raceWithAbort(deps.wsl.listWslDistros({ signal }), signal);
    }
    if (!trustedWslExe) {
      return { available: false, error: 'Trusted wsl.exe not found in System32', distros: [] };
    }
    const execCaptureFn =
      typeof deps?.execCapture === 'function'
        ? deps.execCapture
        : (await import('../scanner.js')).execCapture;
    const res = await raceWithAbort(
      execCaptureFn(trustedWslExe, ['--list', '--verbose'], {
        timeoutMs: 4000,
        encoding: 'utf16le',
        signal,
      }),
      signal
    );
    throwIfAborted(signal);
    if (res?.aborted) {
      throwIfAborted(signal);
      return { available: false, aborted: true, error: 'WSL list aborted', distros: [] };
    }
    if (!res || res.code !== 0) {
      const errText = cleanSingleLine(
        String(res?.stderr || res?.stdout || res?.error || 'Failed to enumerate WSL distros').replace(/\0/g, '')
      );
      return { available: false, error: errText || 'Failed to enumerate WSL distros', distros: [] };
    }
    const raw = String(res.stdout || '').replace(/\0/g, '').replace(/^\uFEFF/, '');
    const lines = raw.split(/\r?\n/).map((l) => l.trimEnd()).filter((l) => l.trim());
    const distros = [];
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      const isDefault = line.startsWith('*');
      const cleaned = isDefault ? line.slice(1).trim() : line;
      const m = cleaned.match(/^(.+?)\s{2,}(.+?)\s{2,}(\d+)\s*$/);
      if (m) {
        distros.push({
          name: m[1].trim(),
          state: m[2].trim(),
          version: m[3].trim(),
          isDefault,
        });
      }
    }
    return { available: true, error: null, distros };
  };

  const queryRunningDistroNames = async (trustedWslExe) => {
    if (typeof deps?.listRunningWslDistros === 'function') {
      return await raceWithAbort(deps.listRunningWslDistros({ signal }), signal);
    }
    if (!trustedWslExe) {
      return { ok: false, error: 'Trusted wsl.exe not found in System32', names: null };
    }
    const execCaptureFn =
      typeof deps?.execCapture === 'function'
        ? deps.execCapture
        : (await import('../scanner.js')).execCapture;
    const res = await raceWithAbort(
      execCaptureFn(trustedWslExe, ['--list', '--running', '--quiet'], {
        timeoutMs: 4000,
        encoding: 'utf16le',
        signal,
      }),
      signal
    );
    throwIfAborted(signal);
    if (res?.aborted) {
      throwIfAborted(signal);
      return { ok: false, error: 'WSL running-distro query aborted', names: null };
    }
    if (!res || res.code !== 0) {
      const errText = cleanSingleLine(String(res?.stderr || res?.stdout || res?.error || 'Failed to query running WSL distros').replace(/\0/g, ''));
      return { ok: false, error: errText || 'Failed to query running WSL distros', names: null };
    }
    const raw = String(res.stdout || '').replace(/\0/g, '').replace(/^\uFEFF/, '');
    const names = raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    return { ok: true, error: null, names };
  };

  const runShutdownWithGuard = async (commandLabel) => {
    if (dryRun) {
      const trustedWslExe = resolveTrustedWslExe();
      const [info, runningRes] = await Promise.all([
        queryDistrosForPreview(trustedWslExe),
        queryRunningDistroNames(trustedWslExe),
      ]);
      throwIfAborted(signal);
      if (!info?.available || !runningRes?.ok) {
        const errMsg = cleanSingleLine(
          (!info?.available ? info?.error : null) || runningRes?.error || 'Unable to enumerate running WSL distros'
        );
        process.exitCode = 1;
        if (isJson) {
          console.log(
            JSON.stringify(
              {
                schemaVersion: JSON_SCHEMA_VERSION,
                ok: false,
                dryRun: true,
                action: 'shutdown',
                available: Boolean(info?.available),
                error: errMsg,
                runningDistros: null,
                wouldTerminateCount: null,
              },
              null,
              2
            )
          );
          return;
        }
        console.log(c.bold('Dry-run preview (WSL2 will not be shut down):'));
        console.log(c.yellow(`  Unable to enumerate running WSL distros (${errMsg}); affected distro count is unknown.`));
        return;
      }

      const allDistros = Array.isArray(info.distros) ? info.distros : [];
      const distroByLower = new Map(allDistros.map((d) => [String(d.name || '').toLowerCase(), d]));
      const runningNames = Array.isArray(runningRes.names) ? runningRes.names : [];
      const seen = new Set();
      const runningDistros = [];
      for (const rawName of runningNames) {
        const key = String(rawName || '').toLowerCase();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        const matched = distroByLower.get(key);
        runningDistros.push({
          name: matched?.name || rawName,
          version: matched?.version ?? null,
          state: matched?.state || 'Running',
        });
      }

      if (isJson) {
        console.log(
          JSON.stringify(
            {
              schemaVersion: JSON_SCHEMA_VERSION,
              ok: true,
              dryRun: true,
              action: 'shutdown',
              available: true,
              runningDistros,
              wouldTerminateCount: runningDistros.length,
            },
            null,
            2
          )
        );
        return;
      }
      console.log(c.bold('Dry-run preview (WSL2 will not be shut down):'));
      if (runningDistros.length === 0) {
        console.log(c.gray('  No running WSL distros detected; `wsl.exe --shutdown` would stop the WSL2 VM if active.'));
        return;
      }
      console.log(`  Would terminate ${runningDistros.length} running WSL distro(s) and shut down WSL2:`);
      for (const d of runningDistros) {
        const verTag = d.version ? ` (WSL${cleanSingleLine(String(d.version))})` : '';
        console.log(`    - ${c.cyan(asciiVerbatim(cleanSingleLine(d.name)))}${verTag}`);
      }
      return;
    }

    if (!autoYes) {
      if (isJson || !isInteractive) {
        throw new CliError(`Refusing to run \`${commandLabel}\` non-interactively without confirmation.`, {
          exitCode: 2,
          code: noInputFlag ? 'INTERACTION_DISABLED' : 'CONFIRMATION_REQUIRED',
          hint: 'Pass --yes (-y) to confirm, or --dry-run (-n) to preview.',
        });
      }
      const confirmed = await confirmFn('Shut down WSL2 (terminates all running Linux distros)? [y/N] ');
      if (!confirmed) {
        ctx.activity?.set({ outcome: 'cancelled' });
        if (!quiet) console.log(c.gray('Cancelled.'));
        return;
      }
    }

    const res = await raceWithAbort(shutdownWsl({ signal }), signal);
    throwIfAborted(signal);
    if (isJson) {
      console.log(JSON.stringify({ schemaVersion: JSON_SCHEMA_VERSION, ...res, action: 'shutdown' }, null, 2));
    } else if (!res.ok) {
      console.error(cErr.red(`Failed: ${res.error}`));
    } else if (!quiet) {
      console.log(c.green('WSL2 shut down — RAM freed.'));
    }
    process.exitCode = res.ok ? 0 : 1;
  };

  if (isShutdownMode) {
    await runShutdownWithGuard('hm wsl --shutdown');
    return;
  }
  if (isStopMode) {
    if (!hasStopTarget) {
      await runShutdownWithGuard('hm wsl --stop');
      return;
    }
    const targetDistro = stopTargetDistro;
    if (dryRun) {
      const trustedWslExe = resolveTrustedWslExe();
      const [info, runningRes] = await Promise.all([
        queryDistrosForPreview(trustedWslExe),
        queryRunningDistroNames(trustedWslExe),
      ]);
      throwIfAborted(signal);
      if (!info?.available) {
        const errMsg = cleanSingleLine(info?.error || 'Unable to enumerate WSL distros');
        process.exitCode = 1;
        if (isJson) {
          console.log(
            JSON.stringify(
              {
                schemaVersion: JSON_SCHEMA_VERSION,
                ok: false,
                dryRun: true,
                action: 'stop',
                distro: targetDistro,
                available: false,
                error: errMsg,
              },
              null,
              2
            )
          );
          return;
        }
        console.log(c.bold('Dry-run preview (WSL distro will not be stopped):'));
        console.log(c.yellow(`  Unable to enumerate WSL distros (${errMsg}); target "${asciiVerbatim(cleanSingleLine(targetDistro))}" could not be verified.`));
        return;
      }
      const allDistros = Array.isArray(info.distros) ? info.distros : [];
      const matched = allDistros.find(
        (d) => String(d.name || '').toLowerCase() === targetDistro.toLowerCase()
      );
      if (!matched) {
        const availableList = allDistros.map((d) => asciiVerbatim(cleanSingleLine(d.name))).filter(Boolean);
        throw new CliError(`WSL distro "${asciiVerbatim(cleanSingleLine(targetDistro))}" not found.`, {
          exitCode: 1,
          code: 'DISTRO_NOT_FOUND',
          hint:
            availableList.length > 0
              ? `Available distros: ${availableList.join(', ')}.`
              : "Run 'hm wsl' to inspect installed WSL distros.",
          details: {
            dryRun: true,
            action: 'stop',
            distro: targetDistro,
            available: true,
          },
        });
      }
      const runningSet = runningRes?.ok
        ? new Set((runningRes.names || []).map((n) => String(n || '').toLowerCase()))
        : null;
      const isRunning = runningSet ? runningSet.has(String(matched.name || '').toLowerCase()) : null;
      if (isJson) {
        console.log(
          JSON.stringify(
            {
              schemaVersion: JSON_SCHEMA_VERSION,
              ok: true,
              dryRun: true,
              action: 'stop',
              distro: matched.name,
              available: true,
              state: matched.state,
              running: isRunning,
            },
            null,
            2
          )
        );
        return;
      }
      console.log(c.bold('Dry-run preview (WSL distro will not be stopped):'));
      const stateSuffix =
        isRunning === true
          ? ' (running)'
          : isRunning === false
            ? ' (already stopped)'
            : matched.state
              ? ` (${cleanSingleLine(matched.state)})`
              : '';
      console.log(`  Would terminate WSL distro "${asciiVerbatim(cleanSingleLine(matched.name))}"${stateSuffix}.`);
      return;
    }
    const res = await raceWithAbort(terminateWslDistro(targetDistro, { signal }), signal);
    throwIfAborted(signal);
    if (isJson) {
      console.log(JSON.stringify({ schemaVersion: JSON_SCHEMA_VERSION, ...res, action: 'stop', distro: targetDistro }, null, 2));
    } else if (!res.ok) {
      console.error(cErr.red(`Failed: ${res.error}`));
    } else if (!quiet) {
      console.log(c.green(`Stopped WSL distro "${asciiVerbatim(cleanSingleLine(targetDistro))}".`));
    }
    process.exitCode = res.ok ? 0 : 1;
    return;
  }

  const cfg = loadConfig();
  const forceScan = flags.has('--scan');
  const progress = createCliProgress({
    flags,
    json: isJson,
    signal,
    configNoColor: cfg.noColor === true,
    reducedMotion: Boolean(cfg.reducedMotion),
    iconMode: ctx.cliIconOverride || undefined,
  });

  let info;
  let results = [];

  progress.start(forceScan ? 'Scanning WSL distributions...' : 'Inspecting WSL distributions...');
  try {
    info = await raceWithAbort(listWslDistros({ signal }), signal);
    throwIfAborted(signal);
    if (info.available) {
      const cache = loadWslCache();
      const distros = Array.isArray(info.distros) ? info.distros : [];
      results = Array.from({ length: distros.length });
      const probeQueue = [];
      for (let i = 0; i < distros.length; i++) {
        const d = distros[i];
        // Preserve RAM-safe WSL2 invariant: NEVER wake stopped distros unless --scan is explicitly passed.
        if (d.state === 'Running' || forceScan) {
          probeQueue.push({ idx: i, distro: d });
        } else if (cache[d.name]?.scanned) {
          const cached = cache[d.name];
          results[i] = {
            ...d,
            scanned: true,
            cached: true,
            scannedAt: cached.scannedAt || null,
            error: null,
            harnesses: Array.isArray(cached.harnesses) ? cached.harnesses : [],
            lsps: Array.isArray(cached.lsps) ? cached.lsps : [],
            lspsScanned: cached.lspsScanned !== false,
          };
        } else {
          results[i] = {
            ...d,
            scanned: false,
            cached: false,
            scannedAt: null,
            error: null,
            harnesses: [],
            lsps: [],
            lspsScanned: false,
          };
        }
      }

      if (probeQueue.length > 0) {
        const WSL_PROBE_CONCURRENCY = 2;
        let nextIdx = 0;
        const workerCount = Math.min(WSL_PROBE_CONCURRENCY, probeQueue.length);
        await Promise.all(
          Array.from({ length: workerCount }, async () => {
            while (nextIdx < probeQueue.length) {
              throwIfAborted(signal);
              const { idx, distro } = probeQueue[nextIdx++];
              progress.update(`Scanning WSL distro ${distro.name}...`);
              const scan = await raceWithAbort(scanWslDistro(distro.name, { signal }), signal);
              throwIfAborted(signal);
              results[idx] = {
                ...distro,
                scanned: Boolean(scan.scanned),
                cached: false,
                scannedAt: scan.scannedAt || null,
                error: scan.error || null,
                harnesses: Array.isArray(scan.harnesses) ? scan.harnesses : [],
                lsps: Array.isArray(scan.lsps) ? scan.lsps : [],
                lspsScanned: Boolean(scan.scanned) && scan.lspsScanned !== false,
              };
            }
          })
        );
        throwIfAborted(signal);
      }
    }
  } catch (err) {
    if (!(err instanceof CliError) && !isAbortError(err) && !signal?.aborted) {
      progress.fail(err?.message || 'WSL scan failed');
    }
    throw err;
  } finally {
    progress.stop();
  }

  if (!info.available) {
    if (isJson) {
      console.log(JSON.stringify({ schemaVersion: JSON_SCHEMA_VERSION, available: false, error: info.error, distros: [] }, null, 2));
      return;
    }
    console.log(c.gray(`WSL unavailable: ${info.error}`));
    return;
  }

  if (isJson) {
    console.log(JSON.stringify({ schemaVersion: JSON_SCHEMA_VERSION, available: true, error: null, distros: results }, null, 2));
    return;
  }

  console.log(`\n${c.bold(c.cyan('WSL Distributions'))}\n`);
  for (const entry of results) {
    const st = entry.state === 'Running' ? c.green('Running') : c.gray('Stopped');
    console.log(`  ${c.bold(entry.name)} (${st}, WSL${entry.version})`);
    if (entry.error) {
      console.log(`    ${c.red(entry.error)}`);
      continue;
    }
    if (!entry.scanned) {
      console.log(`    ${c.gray('Skipped (stopped to save RAM). Run `hm wsl --scan` to wake & inspect.')}`);
      continue;
    }
    if (entry.cached) {
      const age = entry.scannedAt ? formatRelativeAge(entry.scannedAt) : '';
      console.log(`    ${c.gray(`Cached (${age || 'saved'}, distro stopped to save RAM):`)}`);
    }
    const wslCols = resolveCliColumns();
    const wslHarnessCols = allocateColumnWidths(
      wslCols,
      [
        { key: 'name', min: 12, max: 21, weight: 1 },
        { key: 'ver', min: 8, max: 12, weight: 0.4 },
        { key: 'path', min: 12, flex: true, weight: 2.5 },
      ],
      4,
      1
    );
    const branchGlyph = getIconMode() === 'ascii' ? '+-' : '└─';
    if (entry.harnesses.length > 0) {
      for (const h of entry.harnesses) {
        console.log(
          formatTableRow(
            [`${branchGlyph} ${h.name}`, h.installedVersion || '—', c.gray(h.activePath || '—')],
            wslHarnessCols,
            4,
            1
          )
        );
      }
    } else {
      console.log(
        `    ${c.gray(entry.cached ? 'No native Linux harnesses found in last scan.' : 'No native Linux harnesses found.')}`
      );
    }

    const lsps = entry.lsps || [];
    if (lsps.length > 0) {
      const wslLspCols = allocateColumnWidths(
        wslCols,
        [
          { key: 'name', min: 12, max: 28, weight: 1.2 },
          { key: 'lang', min: 8, max: 14, weight: 0.6 },
          { key: 'status', min: 10, max: 18, weight: 0.8 },
          { key: 'loc', min: 10, flex: true, weight: 2 },
        ],
        4,
        1
      );
      console.log(`    ${c.bold(c.cyan(`LSPs (${lsps.length}):`))}`);
      for (const l of lsps) {
        const pathStatus = l.workspaceRelative
          ? l.opencodeDisabled
            ? c.gray('workspace-relative')
            : c.cyan('workspace-relative')
          : l.installed === false
            ? l.opencodeDisabled
              ? c.gray('not installed')
              : c.red('missing bin')
            : l.onPath
              ? c.green('on PATH')
              : c.yellow('off PATH');
        const ocTag = l.opencodeConfigured
          ? l.opencodeDisabled
            ? c.gray('[OpenCode (disabled)]')
            : c.cyan('[OpenCode]')
          : l.opencodeDisabled
            ? c.gray('(disabled)')
            : '';
        const safeName = cleanSingleLine(l.name || 'LSP');
        const safeLang = cleanSingleLine(l.language || 'LSP');
        const safePath = l.path ? cleanSingleLine(l.path) : '';
        const detail = [ocTag, safePath ? c.gray(safePath) : ''].filter(Boolean).join(' ');
        console.log(
          formatTableRow(
            [`${branchGlyph} ${safeName}`, c.cyan(safeLang), pathStatus, detail],
            wslLspCols,
            4,
            1
          )
        );
      }
    } else if (entry.lspsScanned === false) {
      console.log(`    ${c.gray('LSPs: not scanned yet (run hm wsl --scan)')}`);
    } else {
      console.log(`    ${c.gray('LSPs: none detected.')}`);
    }
  }
  console.log('');
}
