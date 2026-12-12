import fs from 'node:fs';
import path from 'node:path';
import { asciiVerbatim, asciiVerbatimData, c, cErr, getIconMode, padRight, sanitizeText, visibleLength } from '../ansi.js';
import {
  resolveCliColumns,
  dividerLine,
  allocateColumnWidths,
  formatTableRow,
  wrapSegments,
  wrapIndentedText,
} from './layout.js';
import { loadConfig, loadConfigReadOnly } from '../config.js';
import { IS_WIN, getPlatformLabel } from '../platform.js';
import {
  getAppVersion,
  canPromptInteractively,
  isDryRun,
  promptLine,
  promptConfirm,
  cleanSingleLine,
  CliError,
  writePagedOutput,
  isAbortError,
  throwIfAborted,
  streamLineVerbatim,
  withCliActivity,
  throwMissingArgumentError,
  findCommandSpec,
} from './shared.js';
import { canConfirmBareRepair } from './safety.js';
import { createCliProgress } from './progress.js';
import { isQuietMode } from './plain.js';
import { runDedupeRemovalPlan } from '../updater.js';
import { isRemoteOrWslUncPath, resolveLocalPathSafe } from '../ecosystem/shared.js';
import { formatNodeRuntimeSummary } from '../node-runtime.js';
import {
  FIXABLE_DOCTOR_KINDS,
  FIX_TIERS,
  getFixTierBadge,
  getItemFixTier,
  isValidDoctorKind,
  planDoctorFix,
  planDoctorFixes,
  planHmShadowedFix,
  applyDoctorFix,
  createDoctorFixBatches,
  buildTier3RemediationSteps,
  redactDoctorText,
} from '../doctor-fixers.js';
import { JSON_SCHEMA_VERSION } from '../json-contracts.js';
import { guardHarnessMutation, guardPreMutation } from './pre-mutation.js';

const VALID_DOCTOR_FORMATS = new Set(['text', 'json', 'github']);

function resolveValidatedDirFlag(rawCwd) {
  if (typeof rawCwd !== 'string' || !rawCwd.trim()) {
    throw new CliError('Option `--cwd` requires an existing directory path.', {
      exitCode: 2,
      code: 'INVALID_OPTION',
      hint: 'Example: `hm doctor --project --cwd ./my-repo`.',
    });
  }
  const trimmed = rawCwd.trim();
  if (isRemoteOrWslUncPath(trimmed)) {
    throw new CliError(`Invalid \`--cwd\` path "${cleanSingleLine(rawCwd)}": remote/UNC/WSL paths are disallowed.`, {
      exitCode: 2,
      code: 'INVALID_OPTION',
      hint: 'Pass a local repository directory path to `--cwd`.',
    });
  }
  const localRes = resolveLocalPathSafe(trimmed, { rejectProtectedAuth: false });
  if (!localRes.ok || !localRes.path || !localRes.isDirectory) {
    throw new CliError(`Invalid \`--cwd\` path "${cleanSingleLine(rawCwd)}": directory does not exist.`, {
      exitCode: 2,
      code: 'INVALID_OPTION',
      hint: 'Pass an existing local directory path to `--cwd`.',
    });
  }
  return localRes.path;
}

/** `--fix-path` is shorthand for `--fix hm-shadowed` (#519). */
function expandFixPathAlias(ctx) {
  const { flags, positional } = ctx;
  if (!flags.has('--fix-path')) return ctx;
  const conflicts = ['--fix', '--safe-only', '--project', '--report', '--bug-report', '--live', '--ci', '--strict'].filter((f) => flags.has(f));
  if (conflicts.length > 0 || positional.length > 0) {
    throw new CliError(`\`--fix-path\` cannot be combined with ${conflicts.length > 0 ? `\`${conflicts[0]}\`` : 'a positional argument'}.`, {
      exitCode: 2,
      code: 'CONFLICTING_OPTIONS',
      hint: "Run 'hm doctor --fix-path [--dry-run] [--yes]'.",
    });
  }
  if (String(ctx.cliFormat || '').trim().toLowerCase() === 'github') {
    throw new CliError('`--fix-path` does not support `--format github`.', {
      exitCode: 2,
      code: 'CONFLICTING_OPTIONS',
      hint: 'Use `--fix-path` with `--json` or omit `--format`.',
    });
  }
  return { ...ctx, flags: new Set([...flags, '--fix']), positional: ['hm-shadowed'] };
}

export async function cmdDoctor(rawCtx) {
  const ctx = expandFixPathAlias(rawCtx);
  const { flags, positional, signal, cliCwd, cliFormat } = ctx;
  const isProjectMode = flags.has('--project');
  const isCiMode = flags.has('--ci');
  const isStrictMode = flags.has('--strict');
  const quiet = isQuietMode(ctx);
  const rawFormat = typeof cliFormat === 'string' ? cliFormat.trim().toLowerCase() : null;

  if (flags.has('--format')) {
    if (!rawFormat || !VALID_DOCTOR_FORMATS.has(rawFormat)) {
      throw new CliError(
        `Invalid \`--format\` value "${cleanSingleLine(cliFormat || '')}". Expected one of: text, json, github.`,
        {
          exitCode: 2,
          code: 'INVALID_OPTION',
          hint: 'Example: `hm doctor --project --format github` or `hm doctor --project --format json`.',
        }
      );
    }
  }
  if (flags.has('--json') && rawFormat && rawFormat !== 'json') {
    throw new CliError(`Conflicting options \`--json\` and \`--format ${cleanSingleLine(rawFormat)}\` cannot be used together.`, {
      exitCode: 2,
      code: 'CONFLICTING_OPTIONS',
      hint: 'Use either `--json` or `--format <text|json|github>`.',
    });
  }
  const effectiveFormat = flags.has('--json') ? 'json' : rawFormat || 'text';
  if (flags.has('--report') && flags.has('--format') && effectiveFormat !== 'text') {
    throw new CliError(`\`--report\` outputs Markdown and cannot be combined with \`--format ${cleanSingleLine(effectiveFormat)}\`.`, {
      exitCode: 2,
      code: 'CONFLICTING_OPTIONS',
      hint: 'Remove `--format` when using `--report`, or omit `--report` to use `--format`.',
    });
  }
  if (flags.has('--fix') && flags.has('--format') && effectiveFormat !== 'text' && effectiveFormat !== 'json') {
    throw new CliError(`\`--fix\` does not support \`--format ${cleanSingleLine(effectiveFormat)}\`.`, {
      exitCode: 2,
      code: 'CONFLICTING_OPTIONS',
      hint: 'Use `--fix` with `--format json` / `--json` or omit `--format`.',
    });
  }
  const targetCwd = flags.has('--cwd') ? resolveValidatedDirFlag(cliCwd) : null;

  const isFixMode = flags.has('--fix');
  const isBugReportMode = flags.has('--bug-report');
  const isSafeOnly = flags.has('--safe-only');
  const hasDryRunFlag = isDryRun(flags);
  const hasYesFlag = flags.has('--yes') || flags.has('-y');

  if (
    !isBugReportMode &&
    (flags.has('--open') ||
      flags.has('--gh') ||
      flags.has('--save') ||
      flags.has('--output') ||
      flags.has('-o') ||
      flags.has('--title') ||
      flags.has('--description'))
  ) {
    throw new CliError(
      'Options `--open`, `--gh`, `--save`, `--output`, `-o`, `--title`, and `--description` on `hm doctor` require `--bug-report`.',
      {
        exitCode: 2,
        code: 'INVALID_OPTION',
        hint: "Run 'hm doctor --bug-report --open' or standalone 'hm bug-report --open'.",
      }
    );
  }
  if (isBugReportMode && (isFixMode || flags.has('--report') || isProjectMode)) {
    throw new CliError('Option `--bug-report` cannot be combined with `--fix`, `--report`, or `--project`.', {
      exitCode: 2,
      code: 'CONFLICTING_OPTIONS',
      hint: "Run 'hm doctor --bug-report [--open|--gh|--save <path>|--json]'.",
    });
  }
  if (isSafeOnly && !isFixMode) {
    throw new CliError('Option `--safe-only` requires `--fix`.', {
      exitCode: 2,
      code: 'INVALID_OPTION',
      hint: "Run 'hm doctor --fix --safe-only' to apply only Tier 1 safe-auto fixes.",
    });
  }
  if (hasDryRunFlag && !isFixMode) {
    throw new CliError('Option `--dry-run`/`-n` on `hm doctor` requires `--fix`.', {
      exitCode: 2,
      code: 'INVALID_OPTION',
      hint: "Run 'hm doctor --fix --dry-run' to preview fixable issues without modifying disk.",
    });
  }
  if (hasYesFlag && !isFixMode && !(isBugReportMode && flags.has('--gh'))) {
    throw new CliError('Option `--yes`/`-y` on `hm doctor` requires `--fix` or `--bug-report --gh`.', {
      exitCode: 2,
      code: 'INVALID_OPTION',
      hint: "Run 'hm doctor --fix --yes' or 'hm doctor --bug-report --gh --yes'.",
    });
  }

  // `hm doctor --project` -> fast, read-only, repo-only audit (ZERO home dir reads, ZERO WSL, ZERO network)
  if (isProjectMode) {
    if (flags.has('--fix') || flags.has('--report') || flags.has('--live') || flags.has('--allow-workspace-mcp') || positional.length > 0) {
      throw new CliError('`hm doctor --project` cannot be combined with `--fix`, `--report`, `--live`, `--allow-workspace-mcp`, or a harness `<id>`.', {
        exitCode: 2,
        code: 'CONFLICTING_OPTIONS',
        hint: 'Run `hm doctor --project [--ci] [--cwd <dir>] [--format <text|json|github>] [--strict]`.',
      });
    }
    const {
      runProjectDoctorAudit,
      formatProjectAuditGithub,
      formatProjectAuditJson,
      formatProjectAuditText,
    } = await import('../project-audit.js');
    const audit = await runProjectDoctorAudit({
      cwd: targetCwd || process.cwd(),
      format: /** @type {'text' | 'json' | 'github'} */ (effectiveFormat),
      ci: isCiMode,
      failOn: isStrictMode ? 'warn' : 'error',
      signal,
    });
    if (effectiveFormat === 'json') {
      console.log(formatProjectAuditJson(audit));
    } else if (effectiveFormat === 'github') {
      const ghOut = formatProjectAuditGithub(audit.items, { cwd: audit.cwd });
      if (ghOut) console.log(ghOut);
    } else if (quiet) {
      const failingItems = (audit.items || []).filter((it) =>
        isStrictMode ? it.severity === 'error' || it.severity === 'warn' : it.severity === 'error'
      );
      for (const it of failingItems) {
        console.error(
          cErr.red(`[${cleanSingleLine(it.kind || 'doctor')}] ${cleanSingleLine(it.title || it.detail || 'Issue detected')}`)
        );
      }
    } else {
      console.log(formatProjectAuditText(audit, { cols: resolveCliColumns() }));
    }
    if (isCiMode || isStrictMode) {
      process.exitCode = audit.exitCode;
    }
    return;
  }

  const cfg = isFixMode && hasDryRunFlag ? loadConfigReadOnly() : loadConfig();
  const detectDesktopApps = Boolean(cfg.detectDesktopApps);
  const targetId = positional[0]?.toLowerCase();
  const isLiveMode = flags.has('--live');
  const allowWorkspaceMcp = flags.has('--allow-workspace-mcp');
  const isNativeDoctorMode = !isFixMode && !isBugReportMode && !flags.has('--report') && effectiveFormat === 'text' && !isLiveMode && Boolean(targetId);

  if (isFixMode && flags.has('--report')) {
    throw new CliError('Option `--fix` cannot be combined with `--report`.', {
      exitCode: 2,
      code: 'CONFLICTING_OPTIONS',
      hint: "Run 'hm doctor --fix --dry-run' to preview fixes, or 'hm doctor --report' for Markdown output.",
    });
  }
  if (isFixMode && positional.length > 1) {
    throw new CliError('`hm doctor --fix` accepts at most one diagnostic `<kind>` filter.', {
      exitCode: 2,
      code: 'INVALID_OPTION',
      hint: `Example: \`hm doctor --fix auth-perms\`. Fixable kinds: ${FIXABLE_DOCTOR_KINDS.join(', ')}.`,
    });
  }
  if (isFixMode && positional.length === 1 && !isValidDoctorKind(targetId)) {
    throw new CliError(`Unknown Doctor diagnostic kind "${cleanSingleLine(positional[0] ?? '')}".`, {
      exitCode: 2,
      code: 'INVALID_OPTION',
      hint: `Fixable kinds: ${FIXABLE_DOCTOR_KINDS.join(', ')}.`,
    });
  }
  if (allowWorkspaceMcp && !isLiveMode) {
    throw new CliError('Option `--allow-workspace-mcp` requires `--live`.', {
      exitCode: 2,
      code: 'INVALID_OPTION',
      hint: "Run 'hm doctor --live --allow-workspace-mcp' to probe repository/workspace-scoped MCP servers.",
    });
  }
  if (isLiveMode && (isFixMode || Boolean(targetId))) {
    throw new CliError('Option `--live` cannot be combined with `--fix` or a native harness doctor target.', {
      exitCode: 2,
      code: 'CONFLICTING_OPTIONS',
      hint: "Run 'hm doctor --live' (optionally with '--json', '--report', or '--allow-workspace-mcp').",
    });
  }

  const progress = createCliProgress({
    flags,
    quiet,
    signal,
    configNoColor: cfg.noColor === true || isCiMode,
    reducedMotion: Boolean(cfg.reducedMotion) || isCiMode,
    iconMode: ctx.cliIconOverride || undefined,
  });

  let buildDoctorReport;
  let getBatchNativeDoctorTargets;
  let isTrustedStaleLockPath;
  let getHostArch;
  let runNativeDoctor;
  let formatBytes;
  let harnesses;
  let artifacts;
  let desktopInfo = null;
  let ecosystem = null;
  let diagnostics;

  // #595: the Node.js runtime report (cached Active LTS, else one bounded fetch) resolves alongside the scan.
  // `--fix --dry-run` stays zero-write, so it never refreshes the LTS cache.
  const nodeRuntimePromise = isNativeDoctorMode
    ? Promise.resolve(null)
    : import('../node-runtime.js')
        .then((m) => m.resolveNodeRuntime({ signal, skipCacheWrite: Boolean(isFixMode && hasDryRunFlag) }))
        .catch(() => null);

  progress.start('Scanning harnesses for doctor...');
  try {
    const [
      { scanHostHarnesses },
      { scanDesktopApps },
      { attachDiskFootprints },
      { scanEcosystem },
      {
        runDoctorDiagnostics,
        attachLiveProbeResults,
        buildDoctorReport: buildReport,
        getBatchNativeDoctorTargets: getNativeTargets,
        isTrustedStaleLockPath: trustedLockFn,
      },
      { getHostArch: hostArchFn },
      { runNativeDoctor: runNativeDoc, formatBytes: fmtBytes },
    ] = await Promise.all([
      import('../scanner.js'),
      import('../desktop.js'),
      import('../sessions.js'),
      import('../ecosystem.js'),
      import('../doctor.js'),
      import('../arch.js'),
      import('../updater.js'),
    ]);
    buildDoctorReport = buildReport;
    getBatchNativeDoctorTargets = getNativeTargets;
    isTrustedStaleLockPath = trustedLockFn;
    getHostArch = hostArchFn;
    runNativeDoctor = runNativeDoc;
    formatBytes = fmtBytes;

    ({ harnesses, artifacts } = await scanHostHarnesses({
      signal,
      ...(isFixMode && hasDryRunFlag ? { skipCacheWrite: true, config: cfg } : {}),
    }));
    throwIfAborted(signal);

    if (!isNativeDoctorMode) {
      progress.update('Running doctor diagnostics...');
      if (detectDesktopApps) {
        try {
          desktopInfo = await scanDesktopApps({ signal });
        } catch (err) {
          if (isAbortError(err) || signal?.aborted) throw err;
          desktopInfo = null;
        }
      }
      throwIfAborted(signal);
      attachDiskFootprints(harnesses);
      let dryRunRegistry = null;
      if (isFixMode && hasDryRunFlag) {
        const { getActiveRegistry } = await import('../registry.js');
        dryRunRegistry = getActiveRegistry({ registryUrl: cfg.registryUrl || '' });
      }
      ecosystem = scanEcosystem({
        installedHarnesses: harnesses,
        // #631: run trusted catalog LSP binaries' version flag so a broken one (a rustup proxy without
        // its component) is reported; bounded so a slow server cannot stall Doctor.
        probeLspVersions: true,
        probeDeadlineMs: Date.now() + 5000,
        ...(dryRunRegistry ? { registry: dryRunRegistry } : {}),
        ...(targetCwd ? { cwd: targetCwd } : {}),
      });
      throwIfAborted(signal);
      diagnostics = runDoctorDiagnostics({
        harnesses,
        artifacts,
        ecosystem,
        desktopInfo,
        detectDesktopApps,
        cwd: targetCwd || process.cwd(),
        nodeRuntime: await nodeRuntimePromise,
      });
      if (dryRunRegistry) {
        diagnostics._dryRunRegistry = dryRunRegistry;
      }
      if (isLiveMode) {
        throwIfAborted(signal);
        progress.update('Running live MCP and auth health probes...');
        const { runDoctorLiveProbes } = await import('../live-probes.js');
        const liveProbes = await runDoctorLiveProbes({
          harnesses,
          ecosystem,
          cwd: targetCwd || process.cwd(),
          allowWorkspaceMcp,
          signal,
          appVersion: ctx.appVersion,
          debugLog: ctx.debugLog,
        });
        throwIfAborted(signal);
        attachLiveProbeResults(diagnostics, liveProbes);
      }
    }
  } catch (err) {
    if (!(err instanceof CliError) && !isAbortError(err) && !signal?.aborted) {
      progress.fail(err?.message || 'Doctor diagnostics failed');
    }
    throw err;
  } finally {
    progress.stop();
  }

  // `hm doctor --fix [kind] [--safe-only] [--dry-run|-n] [--yes|-y] [--json]`
  if (isFixMode) {
    const runFix = () =>
      runDoctorFixCli(ctx, {
        diagnostics,
        effectiveFormat,
        targetCwd: targetCwd || process.cwd(),
        kindFilter: targetId || null,
        safeOnly: isSafeOnly,
        dryRun: hasDryRunFlag,
        assumeYes: hasYesFlag,
        signal,
        isTrustedStaleLockPath,
        formatBytes,
      });
    // `hm doctor --fix --dry-run` is contractually zero-write (it even skips config migration), so it is not recorded.
    if (hasDryRunFlag) {
      await runFix();
    } else {
      await withCliActivity(
        ctx,
        { action: 'repair', targets: targetId ? [targetId] : [], summary: 'hm doctor --fix' },
        runFix
      );
    }
    return;
  }

  // `hm doctor <id>` -> run that harness's native doctor command (e.g. `hermes doctor`, `claude doctor`)
  if (isNativeDoctorMode) {
    const target = harnesses.find((h) => h.installed && (h.id === targetId || h.commands.includes(targetId)));
    if (!target) {
      throw new CliError(`Harness "${cleanSingleLine(targetId)}" is not installed on ${getPlatformLabel()}.`, {
        exitCode: 1,
        code: 'NOT_INSTALLED',
        hint: "Run 'hm status' to see installed harnesses.",
      });
    }
    if (!target.doctorAction) {
      if (!quiet) {
        console.log(c.yellow(`${cleanSingleLine(target.name)} does not expose a native doctor command.`));
      }
      return;
    }
    if (!quiet) {
      if (target.health === 'needs-repair') {
        console.log(
          c.yellow(
            `Note: ${cleanSingleLine(target.name)} currently reports needing repair (${asciiVerbatim(cleanSingleLine(target.repairAction?.label || 'manual'))}).`
          )
        );
        console.log(c.gray(`Run \`hm repair ${cleanSingleLine(target.id)}\` first if native doctor fails.\n`));
      }
      console.log(c.bold(c.cyan(`Running ${asciiVerbatim(cleanSingleLine(target.doctorAction.label))}…\n`)));
    }
    let sawErr = false;
    const res = await runNativeDoctor(target, (line, isErr, meta) => {
      const text = streamLineVerbatim(line, meta);
      if (isErr) {
        sawErr = true;
        console.error(cErr.red(text));
      } else if (!quiet) {
        console.log(text);
      }
    });
    if (quiet && !res?.ok) {
      if (res?.skipped) {
        console.error(cErr.red(`${cleanSingleLine(target.name || target.id)}: no native doctor command configured`));
      } else if (!sawErr) {
        const exitCode = Number.isInteger(res?.code) ? res.code : 1;
        console.error(cErr.red(`${cleanSingleLine(target.name || target.id)}: doctor failed (exit ${exitCode})`));
      }
    }
    process.exitCode = res.ok ? 0 : 1;
    return;
  }

  const setCiExitCodeIfNeeded = () => {
    if (!isCiMode && !isStrictMode) return;
    const s = diagnostics?.summary || { errors: 0, warnings: 0 };
    const failed = isStrictMode ? s.errors > 0 || s.warnings > 0 : s.errors > 0;
    process.exitCode = failed ? 1 : 0;
  };

  // `hm doctor --bug-report` -> redacted Doctor GitHub bug report draft / preview / open / gh / save / json
  if (isBugReportMode) {
    const { runBugReportCli } = await import('./bug-report.js');
    await runBugReportCli(ctx, {
      contextKind: 'doctor',
      config: cfg,
      harnesses,
      artifacts,
      ecosystem,
      doctorDiagnostics: diagnostics,
      includeDiagnostics: true,
    });
    const prevCode = typeof process.exitCode === 'number' ? process.exitCode : 0;
    setCiExitCodeIfNeeded();
    if (prevCode !== 0) {
      process.exitCode = prevCode;
    }
    return;
  }

  // `hm doctor --report` -> print strictly redacted Markdown diagnostic report
  if (flags.has('--report')) {
    const report = buildDoctorReport({
      appVersion: getAppVersion(),
      platform: process.platform,
      arch: getHostArch(),
      nodeVersion: process.version,
      harnesses,
      diagnostics,
    });
    await writePagedOutput(report, ctx);
    setCiExitCodeIfNeeded();
    return;
  }

  // `hm doctor --format github` -> GitHub Actions annotations
  if (effectiveFormat === 'github') {
    const { formatProjectAuditGithub } = await import('../project-audit.js');
    const ghOut = formatProjectAuditGithub(diagnostics.items || [], { cwd: targetCwd || process.cwd() });
    if (ghOut) console.log(ghOut);
    setCiExitCodeIfNeeded();
    return;
  }

  // `hm doctor --json` (or `--format json`) -> output explicit projected diagnostic fields ONLY (never raw harness objects)
  if (effectiveFormat === 'json') {
    const items = (diagnostics.items || []).map((item) => {
      const harnessObj = item.harness && typeof item.harness === 'object' ? item.harness : null;
      const harnessStr = typeof item.harness === 'string' ? item.harness : null;
      return {
        key: item.key ?? null,
        kind: item.kind ?? null,
        fixTier: item.fixTier || getItemFixTier(item),
        fixTierBadge: getFixTierBadge(item.fixTier || getItemFixTier(item)),
        severity: item.severity ?? null,
        title: item.title ?? null,
        subtitle: item.subtitle ?? null,
        detail: item.detail ?? null,
        harnessId: harnessObj?.id || item.harnessId || harnessStr || null,
        harnessName: harnessObj?.name || null,
        path: item.path || null,
        sizeBytes: item.sizeBytes ?? null,
        ...(Array.isArray(item.cleanupCommands)
          ? {
              cleanupCommands: item.cleanupCommands.map((cmd) => ({
                role: cmd.role ?? null,
                installType: cmd.installType ?? null,
                path: cmd.path ?? null,
                command: cmd.command ?? null,
                note: cmd.note ?? null,
              })),
            }
          : {}),
        ...(item.cloudProvider ? { cloudProvider: item.cloudProvider } : {}),
        // JSON output is captured into diagnostics: it names lifecycle events only. Command bodies can
        // carry secrets, so they stay in the local approval preview.
        ...(item.npmAllowScripts ? { npmAllowScripts: projectNpmAllowScriptsForJson(item.npmAllowScripts) } : {}),
        ...(item.nodeRuntime
          ? {
              nodeUpgrade: {
                managerId: item.nodeRuntime.manager?.id ?? null,
                auto: Boolean(item.nodeRuntime.upgrade?.auto),
                commands: [...(item.nodeRuntime.upgrade?.commands || [])],
                reinstallCommand: item.nodeRuntime.reinstall?.command || null,
              },
            }
          : {}),
      };
    });
    const projectHmInstallEntry = (entry) =>
      entry
        ? {
            execPath: entry.execPath ?? null,
            binDir: entry.binDir ?? null,
            entryPath: entry.entryPath ?? null,
            installDir: entry.installDir ?? null,
            installType: entry.installType ?? 'manual',
            shimKind: entry.shimKind ?? null,
            version: entry.version ?? null,
            stale: Boolean(entry.stale),
            commands: Array.isArray(entry.commands) ? [...entry.commands] : [],
            shims: Array.isArray(entry.shims) ? [...entry.shims] : [],
          }
        : null;
    const hmInstall = {
      active: projectHmInstallEntry(diagnostics.hmInstall?.active),
      shadowed: (diagnostics.hmInstall?.shadowed || []).map(projectHmInstallEntry),
      isShadowed: Boolean(diagnostics.hmInstall?.isShadowed),
      cleanupCommands: (diagnostics.hmInstall?.cleanupCommands || []).map((cmd) => ({
        role: cmd.role ?? null,
        installType: cmd.installType ?? null,
        path: cmd.path ?? null,
        command: cmd.command ?? null,
        note: cmd.note ?? null,
      })),
      cloudSync: diagnostics.hmInstall?.cloudSync
        ? {
            provider: diagnostics.hmInstall.cloudSync.provider ?? null,
            matchedSegment: diagnostics.hmInstall.cloudSync.matchedSegment ?? null,
            path: diagnostics.hmInstall.cloudSync.path ?? null,
          }
        : null,
    };
    const authPresence = {
      harnesses: (diagnostics.authPresence?.harnesses || []).map((ah) => ({
        id: ah.id ?? null,
        name: ah.name ?? null,
        present: Boolean(ah.present),
        status: ah.status || (ah.present ? 'present' : 'missing'),
        hasAuthFile: Boolean(ah.hasAuthFile),
        hasEnvKey: Boolean(ah.hasEnvKey),
        expectedEnvVars: Array.isArray(ah.expectedEnvVars) ? [...ah.expectedEnvVars] : [],
        sources: Array.isArray(ah.sources) ? [...ah.sources] : [],
      })),
      envVars: (diagnostics.authPresence?.envVars || []).map((ev) => ({
        name: ev.name ?? null,
        harnessId: ev.harnessId ?? null,
        label: ev.label ?? null,
        present: Boolean(ev.present),
        status: ev.status || (ev.present ? 'present' : 'missing'),
      })),
      conflicts: (diagnostics.authPresence?.conflicts || []).map((cf) => ({
        harnessId: cf.harnessId ?? null,
        envVar: cf.envVar ?? null,
      })),
      overrides: (diagnostics.authPresence?.overrides || []).map((ov) => ({
        name: ov.name ?? null,
        kind: ov.kind ?? null,
        harnessId: ov.harnessId ?? null,
        label: ov.label ?? null,
        active: Boolean(ov.active),
        target: ov.target ?? null,
      })),
      items: (diagnostics.authPresence?.items || []).map((it) => ({
        harnessId: it.auth?.id || it.harness?.id || it.harnessId || null,
        harnessName: it.auth?.name || it.harness?.name || it.harnessName || null,
        hasAuthFile: Boolean(it.auth?.hasAuthFile ?? it.hasAuthFile),
        envVarsPresent: Array.isArray(it.auth?.sources)
          ? it.auth.sources.filter((s) => s !== 'auth file')
          : Array.isArray(it.envVarsPresent)
            ? [...it.envVarsPresent]
            : [],
        authenticated: Boolean(it.auth?.present ?? it.authenticated),
      })),
    };
    const nativeDoctorTargets = (diagnostics.nativeDoctorTargets || []).map((t) => ({
      id: t.id ?? null,
      name: t.name ?? null,
      command: t.doctorAction?.label || null,
    }));
    const liveProbes = diagnostics.liveProbes?.enabled
      ? {
          enabled: true,
          allowWorkspaceMcp: Boolean(diagnostics.liveProbes.allowWorkspaceMcp),
          mcpServers: (diagnostics.liveProbes.mcpServers || []).map((s) => ({
            name: s.name ?? null,
            source: s.source ?? null,
            harnessId: s.harnessId ?? null,
            transport: s.transport ?? null,
            scope: s.scope ?? 'global',
            workspaceScoped: Boolean(s.workspaceScoped),
            configPath: s.configPath ?? null,
            ...(s.url ? { url: s.url } : {}),
            status: s.status ?? null,
            severity: s.severity ?? null,
            toolCount: s.toolCount ?? null,
            contextTokens: s.contextTokens ?? null,
            contextCostLevel: s.contextCostLevel ?? 'none',
            latencyMs: Number(s.latencyMs || 0),
            ...(s.httpStatus ? { httpStatus: s.httpStatus } : {}),
            ...(s.serverInfo ? { serverInfo: s.serverInfo } : {}),
            ...(s.protocolVersion ? { protocolVersion: s.protocolVersion } : {}),
            ...(s.error ? { error: s.error } : {}),
            ...(s.note ? { note: s.note } : {}),
            ...(s.skippedReason ? { skippedReason: s.skippedReason } : {}),
          })),
          auth: (diagnostics.liveProbes.auth || []).map((a) => ({
            harnessId: a.harnessId ?? null,
            name: a.name ?? null,
            installed: Boolean(a.installed),
            authPath: a.authPath ?? null,
            tokenStatus: a.tokenStatus ?? 'missing',
            expiresAt: a.expiresAt ?? null,
            expiryAge: a.expiryAge ?? null,
            hasOAuth: Boolean(a.hasOAuth),
            conflicts: Array.isArray(a.conflicts)
              ? a.conflicts.map((cf) => ({ envVar: cf.envVar ?? null, message: cf.message ?? null }))
              : [],
            cliStatus: a.cliStatus ?? 'not-run',
            cliDetail: a.cliDetail ?? null,
            severity: a.severity ?? 'info',
          })),
          summary: diagnostics.liveProbes.summary || null,
        }
      : undefined;
    console.log(
      JSON.stringify(
        {
          schemaVersion: JSON_SCHEMA_VERSION,
          summary: diagnostics.summary,
          items,
          configSyntax: diagnostics.configSyntax,
          pathHygiene: diagnostics.pathHygiene,
          hmInstall,
          toolchains: diagnostics.toolchains,
          authPresence,
          nativeDoctorTargets,
          nodeRuntime: diagnostics.nodeRuntime ?? null,
          ...(diagnostics.projectManifest
            ? {
                projectManifest: {
                  found: Boolean(diagnostics.projectManifest.found),
                  valid: Boolean(diagnostics.projectManifest.valid),
                  status: diagnostics.projectManifest.status ?? null,
                  file: diagnostics.projectManifest.relPath ?? null,
                  checks: diagnostics.projectManifest.checks ?? null,
                  errors: Array.isArray(diagnostics.projectManifest.errors)
                    ? [...diagnostics.projectManifest.errors]
                    : [],
                },
              }
            : {}),
          ...(liveProbes ? { liveProbes } : {}),
        },
        null,
        2
      )
    );
    setCiExitCodeIfNeeded();
    return;
  }

  if (quiet) {
    const severeItems = (diagnostics.items || []).filter((it) =>
      isStrictMode ? it.severity === 'error' || it.severity === 'warn' : it.severity === 'error'
    );
    for (const it of severeItems) {
      console.error(
        cErr.red(`[${cleanSingleLine(it.kind || 'doctor')}] ${cleanSingleLine(it.title || it.detail || 'Issue detected')}`)
      );
    }
    setCiExitCodeIfNeeded();
    return;
  }

  const cols = resolveCliColumns();
  const detailIndent = cols < 72 ? 4 : 11;
  const subIndent = detailIndent + 2;
  const logWrapped = (text, opts = {}) => {
    for (const line of wrapIndentedText(text, cols, {
      indent: detailIndent,
      continuationIndent: subIndent,
      ...opts,
    })) {
      console.log(line);
    }
  };
  const logPath = (label, filePath, style = c.gray) => {
    if (!filePath) return;
    logWrapped(asciiVerbatim(cleanSingleLine(filePath)), {
      indent: subIndent,
      continuationIndent: subIndent + 2,
      prefix: label ? `${label} ` : '',
      style,
      preserveWhitespace: true,
    });
  };

  console.log(`\n${c.bold(c.cyan('Harness Doctor'))}`);
  console.log(`${c.gray(dividerLine(cols))}\n`);
  let issueCount = 0;
  const pendingPath = (diagnostics.items || []).filter((it) => it.kind === 'path-pending-restart');
  for (const item of pendingPath) {
    logWrapped(cleanSingleLine(item.detail), { prefix: `${c.cyan('[PATH]')} ${cleanSingleLine(item.title)}: ` });
  }

  for (const h of harnesses) {
    const safeName = cleanSingleLine(h.name || h.id);
    const safeActivePath = asciiVerbatim(cleanSingleLine(h.activePath || ''));
    if (h.health === 'needs-repair') {
      issueCount++;
      logWrapped(cleanSingleLine(h.healthNote || ''), {
        indent: 2,
        continuationIndent: detailIndent,
        prefix: `${c.bold(c.red('[REPAIR]'))} ${c.bold(safeName)}: `,
      });
      if (h.healthDetail) {
        logWrapped(cleanSingleLine(h.healthDetail), { prefix: 'Log hint: ', style: c.yellow });
      }
      if (h.staleLockPath) {
        logWrapped(asciiVerbatim(cleanSingleLine(h.staleLockPath)), { prefix: 'Lock:     ', style: c.gray, preserveWhitespace: true });
      }
      logWrapped(
        `Run hm repair ${cleanSingleLine(h.id)} (or hm doctor --fix, or press [f] in Doctor tab)`,
        { prefix: 'Fix:      ' }
      );
      console.log('');
    }
    if (h.installed && !h.inPath && h.addToPathAction && !pendingPath.some((it) => it.key === `path:${h.id}`)) {
      issueCount++;
      logWrapped('is installed on disk but missing from PATH:', {
        indent: 2,
        continuationIndent: detailIndent,
        prefix: `${c.bold(c.yellow('[PATH]'))}   ${c.bold(safeName)} `,
      });
      logWrapped(safeActivePath, { prefix: 'Binary: ', preserveWhitespace: true });
      logWrapped(
        `Press [p] in hm to add ${asciiVerbatim(cleanSingleLine(h.addToPathAction.dir || ''))} to User PATH`,
        { prefix: 'Fix:    ' }
      );
      console.log('');
    }
    if (h.installed && h.duplicates?.length) {
      issueCount += h.duplicates.length;
      const actSz = h.sizeBytes ? `, ${formatBytes(h.sizeBytes)}` : '';
      logWrapped(`has ${h.duplicates.length + 1} installs:`, {
        indent: 2,
        continuationIndent: detailIndent,
        prefix: `${c.bold(c.yellow('[DUPLICATE]'))} ${c.bold(safeName)} `,
      });
      logWrapped(
        `${safeActivePath} (${cleanSingleLine(h.source || '—')}, v${cleanSingleLine(h.installedVersion || '—')}${actSz})`,
        { prefix: 'Active:    ', preserveWhitespace: true }
      );
      for (const d of h.duplicates) {
        const dSz = d.sizeBytes ? `, ${formatBytes(d.sizeBytes)}` : '';
        logWrapped(
          `${asciiVerbatim(cleanSingleLine(d.path || ''))} (${cleanSingleLine(d.source || '—')}${d.version ? `, v${cleanSingleLine(d.version)}` : ''}${dSz}) — ${cleanSingleLine(d.reason || 'duplicate')}`,
          { prefix: 'Duplicate: ', preserveWhitespace: true }
        );
        if (d.removeAction) {
          logWrapped(asciiVerbatim(cleanSingleLine(d.removeAction.label || '')), {
            indent: subIndent,
            continuationIndent: subIndent + 2,
            prefix: 'Remove: ',
            style: c.cyan,
            preserveWhitespace: true,
          });
        }
      }
      logWrapped(`Run hm dedupe ${cleanSingleLine(h.id)} (or press [d] in Doctor tab)`, {
        prefix: 'Resolve:   ',
      });
      console.log('');
    }
    if (h.installed && h.archMismatch) {
      issueCount++;
      const isIncompatible = h.archStatus === 'incompatible';
      const archBadge = isIncompatible ? c.bold(c.red('[ARCH]')) : c.bold(c.yellow('[ARCH]'));
      const archVal = isIncompatible ? c.red(cleanSingleLine(h.arch || '')) : c.yellow(cleanSingleLine(h.arch || ''));
      const archSuffix = isIncompatible ? ' (incompatible)' : '';
      logWrapped(`on a ${cleanSingleLine(h.hostArch || '')} host${archSuffix}:`, {
        indent: 2,
        continuationIndent: detailIndent,
        prefix: `${archBadge}   ${c.bold(safeName)} is ${archVal} `,
      });
      logWrapped(safeActivePath, { prefix: 'Binary: ', preserveWhitespace: true });
      if (h.archNote) logWrapped(cleanSingleLine(h.archNote), { prefix: 'Note:   ', style: c.gray });
      if (h.fixArchAction) {
        const shortcut = h.fixArchAction.cmd ? ' (press [f] in Doctor tab)' : '';
        logWrapped(`${asciiVerbatim(cleanSingleLine(h.fixArchAction.label || ''))}${shortcut}`, {
          prefix: 'Action: ',
          style: c.cyan,
        });
      }
      console.log('');
    }
    if (h.shimOnly) {
      issueCount++;
      logWrapped(`${cleanSingleLine(h.healthNote || '')} (${safeActivePath})`, {
        indent: 2,
        continuationIndent: detailIndent,
        prefix: `${c.gray('[SHIM]')}   ${safeName}: `,
      });
      console.log('');
    }
  }

  const npmAllowScriptsItems = (diagnostics.items || []).filter((it) => it.kind === 'npm-allow-scripts');
  if (npmAllowScriptsItems.length > 0) {
    issueCount += npmAllowScriptsItems.length;
    console.log(
      `  ${c.bold(c.yellow('[SCRIPTS]'))} ${npmAllowScriptsItems.length} npm allowScripts warning(s):`
    );
    for (const it of npmAllowScriptsItems) {
      const info = it.npmAllowScripts || {};
      logWrapped(cleanSingleLine(it.title || 'Blocked npm install scripts'), {
        indent: detailIndent,
        continuationIndent: subIndent,
        style: c.bold,
      });
      if (info.scriptsSummary) {
        logWrapped(cleanSingleLine(info.scriptsSummary), {
          indent: subIndent,
          continuationIndent: subIndent + 2,
          prefix: 'Scripts: ',
          style: c.yellow,
        });
      }
      if (Array.isArray(info.stalePins) && info.stalePins.length > 0) {
        logWrapped(cleanSingleLine(info.stalePins.join(', ')), {
          indent: subIndent,
          continuationIndent: subIndent + 2,
          prefix: 'Stale:   ',
          style: c.gray,
        });
      }
      if (info.prefixDir) {
        logPath('Prefix:', info.prefixDir);
      }
      if (info.canAutoFix === false) {
        logWrapped(
          cleanSingleLine(
            info.withheldReason ||
              'Automatic approval is withheld; review and approve manually with `npm install-scripts`.'
          ),
          {
            indent: subIndent,
            continuationIndent: subIndent + 2,
            prefix: 'Fix:     ',
            style: c.yellow,
          }
        );
      } else {
        logWrapped(
          'Run `hm doctor --fix npm-allow-scripts` (or press [f] in Doctor tab) to approve allowScripts policy (run `npm rebuild` separately if a native/postinstall artifact needs rebuilding).',
          {
            indent: subIndent,
            continuationIndent: subIndent + 2,
            prefix: 'Fix:     ',
            style: c.cyan,
          }
        );
      }
    }
    console.log('');
  }

  const desktopArchItems = (diagnostics.items || []).filter((it) => it.kind === 'arch' && it.desktopApp);
  for (const it of desktopArchItems) {
    issueCount++;
    const app = it.desktopApp;
    const isIncompatible = app.archStatus === 'incompatible';
    const archBadge = isIncompatible ? c.bold(c.red('[ARCH]')) : c.bold(c.yellow('[ARCH]'));
    const archVal = isIncompatible ? c.red(cleanSingleLine(app.arch || '')) : c.yellow(cleanSingleLine(app.arch || ''));
    const archSuffix = isIncompatible ? ' (incompatible)' : '';
    logWrapped(`on a ${cleanSingleLine(app.hostArch || '')} host${archSuffix}:`, {
      indent: 2,
      continuationIndent: detailIndent,
      prefix: `${archBadge}   ${c.bold(cleanSingleLine(app.name || app.id))} (desktop app) is ${archVal} `,
    });
    if (it.path) logWrapped(asciiVerbatim(cleanSingleLine(it.path)), { prefix: 'App:    ', preserveWhitespace: true });
    if (it.detail) logWrapped(detailVerbatim(it), { prefix: 'Note:   ', style: c.gray });
    console.log('');
  }

  if (artifacts.length) {
    issueCount += artifacts.length;
    const total = artifacts.reduce((s, a) => s + (a.sizeBytes || 0), 0);
    logWrapped(`${artifacts.length} leftover backup artifact(s) (${formatBytes(total)}):`, {
      indent: 2,
      continuationIndent: detailIndent,
      prefix: `${c.bold(c.cyan('[LEFTOVERS]'))} `,
    });
    const artCols = allocateColumnWidths(
      cols,
      [
        { key: 'type', min: 8, max: 11, weight: 0.3 },
        { key: 'size', min: 7, max: 10, weight: 0.3 },
        { key: 'path', min: 12, flex: true, weight: 2.5 },
      ],
      detailIndent,
      1
    );
    for (const a of artifacts) {
      console.log(
        formatTableRow(
          [cleanSingleLine(a.type || ''), formatBytes(a.sizeBytes), asciiVerbatim(cleanSingleLine(a.path || ''))],
          artCols,
          detailIndent,
          1
        )
      );
    }
    console.log('');
    logWrapped('Run hm clean to remove .old binaries (or hm clean --all to also delete .broken-* dirs).');
    console.log('');
  }

  // Expanded diagnostics: config syntax errors, warnings & unreadable/skipped notices
  const configResults = diagnostics.configSyntax || [];
  const invalidConfigs = configResults.filter((cfg) => cfg.valid === false);
  const warningConfigs = configResults.filter(
    (cfg) => cfg.valid === true && Array.isArray(cfg.warnings) && cfg.warnings.length > 0
  );
  const unreadableConfigs = configResults.filter((cfg) => cfg.valid === null && cfg.status === 'unreadable');
  const skippedConfigs = configResults.filter((cfg) => cfg.valid === null && cfg.status !== 'unreadable');
  if (invalidConfigs.length > 0) {
    issueCount += invalidConfigs.length;
    console.log(`  ${c.bold(c.red('[CONFIG]'))} ${invalidConfigs.length} config syntax error(s):`);
    for (const cfg of invalidConfigs) {
      const lineInfo = cfg.errorLine ? ` (line ${cfg.errorLine})` : '';
      const fmt = cleanSingleLine(String(cfg.format || 'config').toUpperCase());
      const scopeTag = cfg.scope === 'project' ? ' · project' : '';
      const harnessLbl = cleanSingleLine(cfg.harness || 'unknown');
      const errMsg = cleanSingleLine(cfg.errorMessage || 'Syntax error');
      const tierBadge = getFixTierBadge(
        getItemFixTier({ kind: 'config-syntax', configResult: cfg, detail: errMsg })
      );
      logWrapped(`[${harnessLbl}${scopeTag}] ${errMsg}${lineInfo}`, {
        prefix: `${c.gray(tierBadge)} ${c.red(fmt)} `,
      });
      logPath('', cfg.filePath);
    }
    console.log('');
  }
  if (warningConfigs.length > 0) {
    issueCount += warningConfigs.length;
    console.log(`  ${c.bold(c.yellow('[CONFIG]'))} ${warningConfigs.length} config syntax warning(s):`);
    for (const cfg of warningConfigs) {
      const firstWarn = cfg.warnings[0];
      const lineInfo = firstWarn?.line ? ` (line ${firstWarn.line})` : '';
      const fmt = cleanSingleLine(String(cfg.format || 'config').toUpperCase());
      const scopeTag = cfg.scope === 'project' ? ' · project' : '';
      const harnessLbl = cleanSingleLine(cfg.harness || 'unknown');
      const warnMsg = cleanSingleLine(firstWarn?.message || 'Config warning');
      const tierBadge = getFixTierBadge(
        getItemFixTier({ kind: 'config-syntax', configResult: cfg, detail: warnMsg })
      );
      logWrapped(`[${harnessLbl}${scopeTag}] ${warnMsg}${lineInfo}`, {
        prefix: `${c.gray(tierBadge)} ${c.yellow(fmt)} `,
      });
      logPath('', cfg.filePath);
    }
    console.log('');
  }
  if (unreadableConfigs.length > 0) {
    issueCount += unreadableConfigs.length;
    console.log(`  ${c.bold(c.yellow('[CONFIG]'))} ${unreadableConfigs.length} unreadable config file(s):`);
    for (const cfg of unreadableConfigs) {
      const fmt = cleanSingleLine(String(cfg.format || 'config').toUpperCase());
      const scopeTag = cfg.scope === 'project' ? ' · project' : '';
      const harnessLbl = cleanSingleLine(cfg.harness || 'unknown');
      const errMsg = cleanSingleLine(cfg.errorMessage || 'Unable to read config file');
      logWrapped(`[${harnessLbl}${scopeTag}] ${errMsg}`, {
        prefix: `${c.gray(getFixTierBadge(FIX_TIERS.MANUAL_GUIDED))} ${c.yellow(fmt)} `,
      });
      logPath('', cfg.filePath);
    }
    console.log('');
  }
  if (skippedConfigs.length > 0) {
    console.log(`  ${c.bold(c.cyan('[CONFIG]'))} ${skippedConfigs.length} skipped config file(s):`);
    for (const cfg of skippedConfigs) {
      const fmt = cleanSingleLine(String(cfg.format || 'config').toUpperCase());
      const scopeTag = cfg.scope === 'project' ? ' · project' : '';
      const harnessLbl = cleanSingleLine(cfg.harness || 'unknown');
      const errMsg = cleanSingleLine(cfg.errorMessage || 'Skipped validation');
      logWrapped(`[${harnessLbl}${scopeTag}] ${errMsg}`, {
        prefix: `${c.gray(getFixTierBadge(FIX_TIERS.MANUAL_GUIDED))} ${c.gray(fmt)} `,
      });
      logPath('', cfg.filePath);
    }
    console.log('');
  }

  // Expanded diagnostics: plaintext secrets in config files (#158, zero-leak)
  const configSecretItems = (diagnostics.items || []).filter((it) => it.kind === 'config-secret');
  if (configSecretItems.length > 0) {
    issueCount += configSecretItems.length;
    logWrapped(`${configSecretItems.length} hardcoded plaintext secret(s) in config files:`, {
      indent: 2,
      continuationIndent: detailIndent,
      prefix: `${c.bold(c.red('[SECRET]'))} `,
    });
    for (const it of configSecretItems) {
      logWrapped(detailVerbatim(it), {
        prefix: `${c.gray(getFixTierBadge(getItemFixTier(it)))} ${c.bold(cleanSingleLine(it.title || 'Secret'))} — `,
      });
      logPath('File:', it.path);
    }
    console.log('');
  }

  // Expanded diagnostics: overly permissive workspace approvals (#158)
  const workspaceApprovalItems = (diagnostics.items || []).filter((it) => it.kind === 'workspace-approval');
  if (workspaceApprovalItems.length > 0) {
    issueCount += workspaceApprovalItems.length;
    logWrapped(`${workspaceApprovalItems.length} overly permissive workspace approval(s):`, {
      indent: 2,
      continuationIndent: detailIndent,
      prefix: `${c.bold(c.yellow('[SECURITY]'))} `,
    });
    for (const it of workspaceApprovalItems) {
      logWrapped(detailVerbatim(it), {
        prefix: `${c.gray(getFixTierBadge(getItemFixTier(it)))} ${c.bold(cleanSingleLine(it.title || 'Approval'))} — `,
      });
      logPath('File:', it.path);
    }
    console.log('');
  }

  // Expanded diagnostics: broken & Windows-hygiene MCP servers
  const brokenMcpItems = (diagnostics.items || []).filter((it) => it.kind === 'mcp-broken');
  if (brokenMcpItems.length > 0) {
    issueCount += brokenMcpItems.length;
    console.log(`  ${c.bold(c.red('[MCP]'))}    ${brokenMcpItems.length} broken MCP server(s):`);
    for (const it of brokenMcpItems) {
      logWrapped(detailVerbatim(it), {
        prefix: `${c.bold(cleanSingleLine(it.title || 'MCP'))} — `,
      });
      logPath('Config:', it.path);
    }
    console.log('');
  }
  const winMcpItems = (diagnostics.items || []).filter((it) => it.kind === 'mcp-windows');
  if (winMcpItems.length > 0) {
    issueCount += winMcpItems.length;
    console.log(`  ${c.bold(c.yellow('[MCP]'))}    ${winMcpItems.length} Windows MCP warning(s):`);
    for (const it of winMcpItems) {
      logWrapped(detailVerbatim(it), {
        prefix: `${c.bold(cleanSingleLine(it.title || 'MCP'))} — `,
      });
      logPath('Config:', it.path);
    }
    console.log('');
  }

  // Expanded diagnostics: broken & off-PATH LSPs
  const brokenLspItems = (diagnostics.items || []).filter((it) => it.kind === 'lsp-broken');
  if (brokenLspItems.length > 0) {
    issueCount += brokenLspItems.length;
    console.log(`  ${c.bold(c.red('[LSP]'))}    ${brokenLspItems.length} broken LSP configuration(s):`);
    for (const it of brokenLspItems) {
      logWrapped(detailVerbatim(it), {
        prefix: `${c.bold(cleanSingleLine(it.title || 'LSP'))} — `,
      });
      logPath('Config:', it.path);
    }
    console.log('');
  }

  const offPathLspItems = (diagnostics.items || []).filter((it) => it.kind === 'lsp-off-path');
  if (offPathLspItems.length > 0) {
    issueCount += offPathLspItems.length;
    console.log(`  ${c.bold(c.yellow('[LSP PATH]'))} ${offPathLspItems.length} installed LSP(s) off PATH:`);
    for (const it of offPathLspItems) {
      logWrapped(detailVerbatim(it), {
        prefix: `${c.bold(cleanSingleLine(it.title || 'LSP'))} — `,
      });
      if (it.addPathDir) {
        logPath('Dir:', it.addPathDir, c.cyan);
      }
    }
    console.log('');
  }

  const unwiredLspItems = (diagnostics.items || []).filter((it) => it.kind === 'lsp-unwired');
  if (unwiredLspItems.length > 0) {
    issueCount += unwiredLspItems.length;
    console.log(`  ${c.bold(c.yellow('[LSP WIRING]'))} ${unwiredLspItems.length} installed LSP(s) not wired into a harness:`);
    for (const it of unwiredLspItems) {
      logWrapped(detailVerbatim(it), {
        prefix: `${c.bold(cleanSingleLine(it.title || 'LSP'))} — `,
      });
    }
    console.log('');
  }

  // Expanded diagnostics: broken, CRLF, hygiene & duplicate hooks
  const hookDiagItems = (diagnostics.items || []).filter(
    (it) =>
      it.kind === 'hook-broken' ||
      it.kind === 'hook-crlf' ||
      it.kind === 'hook-hygiene' ||
      it.kind === 'hook-duplicate'
  );
  if (hookDiagItems.length > 0) {
    issueCount += hookDiagItems.length;
    const brokenHookCnt = hookDiagItems.filter((it) => it.kind === 'hook-broken').length;
    console.log(
      `  ${c.bold(brokenHookCnt > 0 ? c.red('[HOOKS]') : c.yellow('[HOOKS]'))}  ${hookDiagItems.length} hook issue(s):`
    );
    for (const it of hookDiagItems) {
      const tierBadge = getFixTierBadge(getItemFixTier(it));
      logWrapped(detailVerbatim(it), {
        prefix: `${c.gray(tierBadge)} ${c.bold(cleanSingleLine(it.title || 'Hook'))} — `,
      });
      logPath('Config:', it.path);
    }
    console.log('');
  }

  // Expanded diagnostics: duplicate & overridden skills
  const skillDiagItems = (diagnostics.items || []).filter((it) => it.kind === 'skill-duplicate' || it.kind === 'skill-override');
  if (skillDiagItems.length > 0) {
    const dupSkillCnt = skillDiagItems.filter((it) => it.kind === 'skill-duplicate').length;
    if (dupSkillCnt > 0) issueCount += dupSkillCnt;
    console.log(
      `  ${c.bold(dupSkillCnt > 0 ? c.yellow('[SKILLS]') : c.cyan('[SKILLS]'))} ${skillDiagItems.length} multi-location skill(s):`
    );
    for (const it of skillDiagItems) {
      const tierBadge = getFixTierBadge(getItemFixTier(it));
      logWrapped(detailVerbatim(it), {
        prefix: `${c.gray(tierBadge)} ${c.bold(cleanSingleLine(it.title || 'Skill'))} — `,
      });
      logPath('File:  ', it.path);
    }
    console.log('');
  }

  // Expanded diagnostics: instruction precedence, length/truncation caps, @imports & file integrity (#152)
  const ruleDiagItems = (diagnostics.items || []).filter(
    (it) =>
      it.kind === 'instruction-shadowing' ||
      it.kind === 'instruction-size' ||
      it.kind === 'instruction-hygiene'
  );
  if (ruleDiagItems.length > 0) {
    const actionableRuleCnt = ruleDiagItems.filter((it) => it.severity === 'warn' || it.severity === 'error').length;
    if (actionableRuleCnt > 0) issueCount += actionableRuleCnt;
    const hasRuleErr = ruleDiagItems.some((it) => it.severity === 'error');
    const ruleBadge = hasRuleErr ? c.red('[RULES]') : actionableRuleCnt > 0 ? c.yellow('[RULES]') : c.cyan('[RULES]');
    logWrapped(`${ruleDiagItems.length} instruction/rules hygiene finding(s):`, {
      indent: 2,
      continuationIndent: detailIndent,
      prefix: `${c.bold(ruleBadge)}  `,
    });
    for (const it of ruleDiagItems) {
      const sub = it.subtitle ? ` (${cleanSingleLine(it.subtitle)})` : '';
      const tierBadge = getFixTierBadge(getItemFixTier(it));
      logWrapped(detailVerbatim(it), {
        prefix: `${c.gray(tierBadge)} ${c.bold(cleanSingleLine(it.title || 'Rules'))}${sub} — `,
      });
      logPath('File:  ', it.path);
    }
    console.log('');
  }

  // Expanded diagnostics: Git .gitignore hygiene leaks (#288)
  const gitignoreItems = (diagnostics.items || []).filter((it) => it.kind === 'gitignore-leak');
  if (gitignoreItems.length > 0) {
    issueCount += gitignoreItems.length;
    const hasGitignoreErr = gitignoreItems.some((it) => it.severity === 'error');
    const gitBadge = hasGitignoreErr ? c.red('[GITIGNORE]') : c.yellow('[GITIGNORE]');
    logWrapped(`${gitignoreItems.length} Git .gitignore hygiene finding(s):`, {
      indent: 2,
      continuationIndent: detailIndent,
      prefix: `${c.bold(gitBadge)} `,
    });
    for (const it of gitignoreItems) {
      logWrapped(detailVerbatim(it), {
        prefix: `${c.bold(cleanSingleLine(it.title || '.gitignore'))} — `,
      });
      logPath('File:  ', it.path);
    }
    console.log('');
  }

  // Expanded diagnostics: optional project manifest (`hm.json`) findings (#298)
  const projectManifestItems = (diagnostics.items || []).filter(
    (it) =>
      it.kind === 'project-manifest-invalid' ||
      it.kind === 'project-harness-missing' ||
      it.kind === 'project-harness-version' ||
      it.kind === 'project-mcp-missing' ||
      it.kind === 'project-instruction-missing' ||
      it.kind === 'host-check-skipped'
  );
  if (projectManifestItems.length > 0) {
    issueCount += projectManifestItems.length;
    const hasPmErr = projectManifestItems.some((it) => it.severity === 'error');
    const pmBadge = hasPmErr ? c.red('[PROJECT]') : c.yellow('[PROJECT]');
    logWrapped(`${projectManifestItems.length} project manifest (hm.json) finding(s):`, {
      indent: 2,
      continuationIndent: detailIndent,
      prefix: `${c.bold(pmBadge)} `,
    });
    for (const it of projectManifestItems) {
      logWrapped(cleanSingleLine(it.detail || ''), {
        prefix: `${c.bold(cleanSingleLine(it.title || 'Project'))} — `,
      });
      logPath('File:  ', it.path);
    }
    console.log('');
  }

  // Expanded diagnostics: cache bloat (> 250 MB)
  const cacheBloatItems = (diagnostics.items || []).filter((it) => it.kind === 'cache-bloat');
  if (cacheBloatItems.length > 0) {
    issueCount += cacheBloatItems.length;
    logWrapped(`${cacheBloatItems.length} harness(es) exceed 250 MB cache/disk threshold:`, {
      indent: 2,
      continuationIndent: detailIndent,
      prefix: `${c.bold(c.yellow('[CACHE]'))}  `,
    });
    for (const it of cacheBloatItems) {
      logWrapped(detailVerbatim(it), {
        prefix: `${c.bold(cleanSingleLine(it.title || 'Cache'))} (${formatBytes(it.sizeBytes || 0)}): `,
      });
      logPath('Path:', it.path);
    }
    console.log('');
  }

  // Expanded diagnostics: multi-GB harness state bloat (#157)
  const stateBloatItems = (diagnostics.items || []).filter((it) => it.kind === 'state-bloat');
  if (stateBloatItems.length > 0) {
    const actionableStateCnt = stateBloatItems.filter((it) => it.severity === 'warn' || it.severity === 'error').length;
    if (actionableStateCnt > 0) issueCount += actionableStateCnt;
    const hasHighBloat = stateBloatItems.some((it) => it.severity === 'error');
    const stateBadge = hasHighBloat ? c.red('[STATE]') : actionableStateCnt > 0 ? c.yellow('[STATE]') : c.cyan('[STATE]');
    logWrapped(`${stateBloatItems.length} harness state bloat/cap finding(s):`, {
      indent: 2,
      continuationIndent: detailIndent,
      prefix: `${c.bold(stateBadge)}  `,
    });
    for (const it of stateBloatItems) {
      const metric = it.subtitle ? cleanSingleLine(it.subtitle) : formatBytes(it.sizeBytes || 0);
      logWrapped(detailVerbatim(it), {
        prefix: `${c.bold(cleanSingleLine(it.title || 'State'))} (${metric}): `,
      });
      logPath('Path:', it.path);
    }
    console.log('');
  }

  // Expanded diagnostics: stale lockfiles
  const staleLockItems = (diagnostics.items || []).filter((it) => it.kind === 'stale-lock');
  if (staleLockItems.length > 0) {
    issueCount += staleLockItems.length;
    console.log(`  ${c.bold(c.yellow('[LOCK]'))}   ${staleLockItems.length} stale lockfile(s) detected:`);
    for (const it of staleLockItems) {
      logWrapped(detailVerbatim(it), {
        prefix: `${c.bold(cleanSingleLine(it.title || 'Lockfile'))} (${formatBytes(it.sizeBytes || 0)}): `,
      });
      logPath('Path:', it.path);
    }
    console.log('');
  }

  // Expanded diagnostics: auth override conflicts & custom provider env overrides
  const authIssueItems = (diagnostics.items || []).filter(
    (it) => it.kind === 'auth-conflict' || it.kind === 'auth-override'
  );
  if (authIssueItems.length > 0) {
    const warnAuthCnt = authIssueItems.filter((it) => it.severity === 'warn' || it.severity === 'error').length;
    if (warnAuthCnt > 0) issueCount += warnAuthCnt;
    logWrapped(`${authIssueItems.length} auth conflict/override notice(s):`, {
      indent: 2,
      continuationIndent: detailIndent,
      prefix: `${c.bold(warnAuthCnt > 0 ? c.yellow('[AUTH]') : c.cyan('[AUTH]'))}   `,
    });
    for (const it of authIssueItems) {
      logWrapped(detailVerbatim(it), {
        prefix: `${c.gray(getFixTierBadge(getItemFixTier(it)))} ${c.bold(cleanSingleLine(it.title || 'Auth'))} — `,
      });
    }
    console.log('');
  }

  // Expanded diagnostics: overly open POSIX credential file permissions (#158)
  const authPermItems = (diagnostics.items || []).filter((it) => it.kind === 'auth-perms');
  if (authPermItems.length > 0) {
    issueCount += authPermItems.length;
    logWrapped(`${authPermItems.length} credential file(s) with overly open POSIX permissions:`, {
      indent: 2,
      continuationIndent: detailIndent,
      prefix: `${c.bold(c.yellow('[PERMS]'))}  `,
    });
    for (const it of authPermItems) {
      logWrapped(detailVerbatim(it), {
        prefix: `${c.bold(cleanSingleLine(it.title || 'Permissions'))} — `,
      });
      logPath('File:', it.path);
    }
    console.log('');
  }

  // Expanded diagnostics: shadowed hm installs on PATH & cloud-synced git checkouts (#256)
  const hmShadowedItems = (diagnostics.items || []).filter((it) => it.kind === 'hm-shadowed');
  if (hmShadowedItems.length > 0) {
    issueCount += hmShadowedItems.length;
    for (const it of hmShadowedItems) {
      const act = it.activeInstall || diagnostics.hmInstall?.active;
      const shList = Array.isArray(it.shadowedInstalls)
        ? it.shadowedInstalls
        : diagnostics.hmInstall?.shadowed || [];
      logWrapped(cleanSingleLine(it.title || 'Multiple hm installs detected on PATH'), {
        indent: 2,
        continuationIndent: detailIndent,
        prefix: `${c.bold(c.yellow('[HM PATH]'))} `,
      });
      if (act) {
        const ver = act.version ? `, v${cleanSingleLine(act.version)}` : '';
        const stale = act.stale ? ', stale' : '';
        logWrapped(`${asciiVerbatim(cleanSingleLine(act.execPath || ''))} (${cleanSingleLine(act.installType || 'manual')}${ver}${stale})`, {
          prefix: 'Active:   ',
          preserveWhitespace: true,
        });
      }
      for (const sh of shList) {
        const ver = sh.version ? `, v${cleanSingleLine(sh.version)}` : '';
        const stale = sh.stale ? ', stale' : '';
        logWrapped(`${asciiVerbatim(cleanSingleLine(sh.execPath || ''))} (${cleanSingleLine(sh.installType || 'manual')}${ver}${stale})`, {
          prefix: 'Shadowed: ',
          preserveWhitespace: true,
        });
      }
      if (it.shellPrecedenceNote) {
        logWrapped(cleanSingleLine(it.shellPrecedenceNote), {
          prefix: 'Shell:    ',
          style: c.yellow,
        });
      }
      const cmds = Array.isArray(it.cleanupCommands)
        ? it.cleanupCommands
        : diagnostics.hmInstall?.cleanupCommands || [];
      for (const cmd of cmds) {
        if (!cmd || (!cmd.command && !cmd.note)) continue;
        // Never rewrite an executable command during sanitization; withhold it if cleanSingleLine would alter it.
        const safeExecCmd = cmd.command && cleanSingleLine(cmd.command) === cmd.command ? cmd.command : null;
        if (safeExecCmd) {
          // A copyable removal command is user data: `--ascii` must not fold `tools—old` to `tools--old` (#331).
          const execCmdText = asciiVerbatim(safeExecCmd);
          const roleLabel = cmd.role === 'active' ? 'Remove active:   ' : 'Remove shadowed: ';
          // Keep executable cleanup commands on one physical line so copy-paste never splits quoted paths
          if (subIndent + roleLabel.length + visibleLength(safeExecCmd) > cols) {
            console.log(`${' '.repeat(subIndent)}${roleLabel.trimEnd()}`);
            console.log(`${' '.repeat(subIndent + 2)}${c.cyan(execCmdText)}`);
          } else {
            console.log(`${' '.repeat(subIndent)}${roleLabel}${c.cyan(execCmdText)}`);
          }
          if (cmd.note) {
            logWrapped(cleanSingleLine(cmd.note), {
              indent: subIndent + 2,
              continuationIndent: subIndent + 2,
              style: c.gray,
            });
          }
        } else if (cmd.note) {
          logWrapped(cleanSingleLine(cmd.note), {
            indent: subIndent,
            continuationIndent: subIndent + 2,
            prefix: 'Guidance:        ',
            style: c.gray,
          });
        }
      }
      logWrapped('Run hm doctor --fix hm-shadowed (or press [f] in Doctor tab)', {
        prefix: 'Resolve:  ',
      });
      console.log('');
    }
  }

  const hmCloudGitItems = (diagnostics.items || []).filter((it) => it.kind === 'hm-cloud-git');
  if (hmCloudGitItems.length > 0) {
    issueCount += hmCloudGitItems.length;
    for (const it of hmCloudGitItems) {
      logWrapped(cleanSingleLine(it.title || 'Active hm git checkout is inside a cloud-synced folder'), {
        indent: 2,
        continuationIndent: detailIndent,
        prefix: `${c.bold(c.yellow('[HM GIT]'))} `,
      });
      logWrapped(detailVerbatim(it), {
        prefix: 'Detail: ',
      });
      logPath('Checkout:', it.path);
      console.log('');
    }
  }

  // Node.js EOL / behind Active LTS with the owning manager's upgrade path (#595)
  for (const it of (diagnostics.items || []).filter((x) => x.kind === 'node-eol' || x.kind === 'node-outdated')) {
    if (it.severity !== 'info') issueCount++;
    const rt = it.nodeRuntime || {};
    logWrapped(cleanSingleLine(it.title), {
      indent: 2,
      continuationIndent: detailIndent,
      prefix: `${c.bold(it.severity === 'info' ? c.cyan('[NODE]') : c.yellow('[NODE]'))} `,
    });
    logWrapped(`${cleanSingleLine(rt.manager?.label || 'unknown')}${rt.lts?.activeVersion ? ` · Active LTS v${cleanSingleLine(rt.lts.activeVersion)}` : ''}`, { prefix: 'Manager: ' });
    for (const cmd of rt.upgrade?.commands || []) logWrapped(c.cyan(asciiVerbatim(cleanSingleLine(cmd))), { prefix: 'Upgrade: ' });
    for (const note of rt.upgrade?.notes || []) logWrapped(cleanSingleLine(note), { prefix: 'Note:    ', style: c.gray });
    if (rt.reinstall?.notice) logWrapped(asciiVerbatim(cleanSingleLine(rt.reinstall.notice)), { prefix: 'Globals: ', style: c.yellow });
    logPath('Binary:', it.path);
    logWrapped(
      rt.upgrade?.auto ? `Run hm doctor --fix ${it.kind} (or press [f] in Doctor tab)` : 'Run the upgrade commands above in your shell',
      { prefix: 'Resolve: ' }
    );
    console.log('');
  }

  // Opt-in live probes: [LIVE MCP] & [LIVE AUTH] (only rendered when --live was passed)
  if (diagnostics.liveProbes?.enabled) {
    const liveMcps = Array.isArray(diagnostics.liveProbes.mcpServers) ? diagnostics.liveProbes.mcpServers : [];
    const liveMcpSum = diagnostics.liveProbes.summary?.mcp || {};
    const mcpHasErr = liveMcps.some((s) => s.severity === 'error');
    const mcpHasWarn = liveMcps.some((s) => s.severity === 'warn');
    if (mcpHasErr || mcpHasWarn) {
      issueCount += liveMcps.filter((s) => s.severity === 'error' || s.severity === 'warn').length;
    }
    const liveMcpBadge = mcpHasErr
      ? c.red('[LIVE MCP]')
      : mcpHasWarn
        ? c.yellow('[LIVE MCP]')
        : c.green('[LIVE MCP]');
    const mcpHeaderSummary =
      liveMcps.length === 0
        ? 'No MCP servers discovered for live probing.'
        : `${Number(liveMcpSum.probed || 0)} probed (${Number(liveMcpSum.healthy || 0)} ok, ${Number(liveMcpSum.failed || 0)} failed, ${Number(liveMcpSum.timedOut || 0)} timeout, ${Number(liveMcpSum.skipped || 0)} skipped) · ${Number(liveMcpSum.totalTools || 0)} tools (~${Number(liveMcpSum.totalContextTokens || 0)} est. tokens)`;
    logWrapped(mcpHeaderSummary, {
      indent: 2,
      continuationIndent: detailIndent,
      prefix: `${c.bold(liveMcpBadge)} `,
    });
    for (const s of liveMcps) {
      const statusText = cleanSingleLine(s.status || 'unknown');
      const statusStyled =
        s.severity === 'error'
          ? c.red(statusText)
          : s.severity === 'warn'
            ? c.yellow(statusText)
            : s.status === 'skipped'
              ? c.gray(statusText)
              : c.green(statusText);
      const scopeTag = s.workspaceScoped ? ` [${cleanSingleLine(s.scope || 'workspace')}]` : '';
      const metrics =
        s.toolCount !== null && s.toolCount !== undefined
          ? ` — ${s.toolCount} tools, ~${Number(s.contextTokens || 0)} tokens (${Number(s.latencyMs || 0)}ms)`
          : s.latencyMs
            ? ` (${Number(s.latencyMs)}ms)`
            : '';
      const detailTail = s.error
        ? ` — ${cleanSingleLine(s.error)}`
        : s.note
          ? ` — ${cleanSingleLine(s.note)}`
          : '';
      logWrapped(`${statusStyled}${metrics}${detailTail}`, {
        prefix: `${c.bold(cleanSingleLine(s.name || 'mcp'))} (${cleanSingleLine(s.harnessId || s.source || 'mcp')}${scopeTag}): `,
      });
      if (s.configPath) {
        logPath('Config:', s.configPath);
      }
    }
    console.log('');

    const liveAuth = Array.isArray(diagnostics.liveProbes.auth) ? diagnostics.liveProbes.auth : [];
    const authHasErr = liveAuth.some((a) => a.severity === 'error');
    const authHasWarn = liveAuth.some((a) => a.severity === 'warn');
    if (authHasErr || authHasWarn) {
      issueCount += liveAuth.filter((a) => a.severity === 'error' || a.severity === 'warn').length;
    }
    const liveAuthBadge = authHasErr
      ? c.red('[LIVE AUTH]')
      : authHasWarn
        ? c.yellow('[LIVE AUTH]')
        : c.green('[LIVE AUTH]');
    const liveAuthSum = diagnostics.liveProbes.summary?.auth || {};
    logWrapped(
      `Tier-1 read-only auth health (${Number(liveAuthSum.checked || liveAuth.length)} checked, ${Number(liveAuthSum.expired || 0)} expired, ${Number(liveAuthSum.conflicts || 0)} conflict(s)):`,
      {
        indent: 2,
        continuationIndent: detailIndent,
        prefix: `${c.bold(liveAuthBadge)} `,
      }
    );
    for (const a of liveAuth) {
      if (!a.installed && a.tokenStatus === 'missing' && (!a.conflicts || a.conflicts.length === 0)) {
        continue;
      }
      const tokStatus = cleanSingleLine(a.tokenStatus || 'missing');
      const tokStyled =
        tokStatus === 'expired'
          ? c.red(tokStatus)
          : tokStatus === 'expiring-soon' || tokStatus === 'unreadable'
            ? c.yellow(tokStatus)
            : tokStatus === 'valid'
              ? c.green(tokStatus)
              : c.gray(tokStatus);
      const parts = [tokStyled];
      if (a.expiryAge) parts.push(cleanSingleLine(a.expiryAge));
      if (a.cliStatus && a.cliStatus !== 'not-run' && a.cliStatus !== 'unavailable') {
        parts.push(`cli:${cleanSingleLine(a.cliStatus)}`);
      }
      if (Array.isArray(a.conflicts) && a.conflicts.length > 0) {
        parts.push(c.yellow(`conflict:${a.conflicts.map((cf) => cleanSingleLine(cf.envVar)).join(',')}`));
      }
      logWrapped(parts.join(' · '), {
        prefix: `${c.bold(cleanSingleLine(a.name || a.harnessId || 'harness'))}: `,
      });
      if (a.authPath) {
        logPath('Auth:  ', a.authPath);
      }
      for (const cf of a.conflicts || []) {
        logWrapped(cleanSingleLine(cf.message || ''), {
          indent: subIndent,
          continuationIndent: subIndent + 2,
          prefix: 'Warn:  ',
          style: c.yellow,
        });
      }
      if (a.cliDetail && (a.cliStatus === 'unauthenticated' || a.cliStatus === 'timeout' || a.cliStatus === 'error')) {
        logWrapped(cleanSingleLine(a.cliDetail), {
          indent: subIndent,
          continuationIndent: subIndent + 2,
          prefix: 'CLI:   ',
          style: c.yellow,
        });
      }
    }
    console.log('');
  }

  // Environment & Readiness summary (Config Syntax, PATH Hygiene, Core Toolchains, Boolean Auth Presence)
  const cfgTotal = configResults.length;
  const cfgValid = configResults.filter((cfg) => cfg.valid === true).length;
  const cfgWarn = warningConfigs.length + unreadableConfigs.length + skippedConfigs.length;
  const ph = diagnostics.pathHygiene || { totalEntries: 0, validDirs: [], deadDirs: [], duplicates: [] };
  if (ph.deadDirs.length > 0 && !pendingPath.some((it) => it.hygieneKind === 'dead')) issueCount++;

  const cfgSummaryParts = [c.green(`${cfgValid} valid`)];
  if (invalidConfigs.length > 0) cfgSummaryParts.push(c.red(`${invalidConfigs.length} invalid`));
  if (warningConfigs.length > 0) cfgSummaryParts.push(c.yellow(`${warningConfigs.length} warn`));
  if (unreadableConfigs.length > 0) cfgSummaryParts.push(c.yellow(`${unreadableConfigs.length} unreadable`));
  if (skippedConfigs.length > 0) cfgSummaryParts.push(c.gray(`${skippedConfigs.length} skipped`));

  const envLabelW = cols < 72 ? 15 : 18;
  const envContIndent = cols < 72 ? detailIndent + 2 : detailIndent + envLabelW + 1;
  const logEnvRow = (label, segments, sep = '  ') => {
    for (const line of wrapSegments(segments, cols, {
      indent: detailIndent,
      continuationIndent: envContIndent,
      sep,
      prefix: `${padRight(c.bold(label), envLabelW)} `,
    })) {
      console.log(line);
    }
  };

  console.log(`  ${c.bold('Environment & Readiness:')}`);
  logEnvRow(
    'Config syntax:',
    cfgTotal === 0
      ? [c.gray('no harness config files found')]
      : invalidConfigs.length === 0 && cfgWarn === 0
        ? [c.green(`${cfgValid}/${cfgTotal} valid`)]
        : cfgSummaryParts,
    ' · '
  );
  logEnvRow(
    'User PATH:',
    [
      `${ph.totalEntries} entries`,
      c.green(`${ph.validDirs.length} valid`),
      ph.deadDirs.length > 0 ? c.yellow(`${ph.deadDirs.length} dead`) : c.gray('0 dead'),
      ph.duplicates.length > 0 ? c.yellow(`${ph.duplicates.length} duplicate`) : c.gray('0 duplicate'),
    ],
    ', '
  );
  if (ph.deadDirs.length > 0) {
    const sampleDead = ph.deadDirs
      .slice(0, 4)
      .map((d) => asciiVerbatim(cleanSingleLine(d)))
      .join(', ');
    const more = ph.deadDirs.length > 4 ? ` (+${ph.deadDirs.length - 4} more)` : '';
    logWrapped(`Dead: ${sampleDead}${more}`, {
      indent: envContIndent,
      continuationIndent: envContIndent,
      style: c.gray,
    });
  }
  if (ph.duplicates.length > 0) {
    const sampleDups = ph.duplicates
      .slice(0, 3)
      .map((d) => asciiVerbatim(cleanSingleLine(d)))
      .join(', ');
    const more = ph.duplicates.length > 3 ? ` (+${ph.duplicates.length - 3} more)` : '';
    logWrapped(`Dupes: ${sampleDups}${more}`, {
      indent: envContIndent,
      continuationIndent: envContIndent,
      style: c.gray,
    });
  }

  const toolchains = diagnostics.toolchains || [];
  const readyTools = toolchains.filter((t) => t.available).length;
  const toolBadges = toolchains.map((t) => {
    const safeTool = cleanSingleLine(t.name);
    return t.available ? c.green(`${safeTool}:ok`) : t.essential ? c.yellow(`${safeTool}:missing`) : c.gray(`${safeTool}:missing`);
  });
  logEnvRow('Toolchains:', [`${readyTools}/${toolchains.length} ready`, ...toolBadges], '  ');
  if (diagnostics.nodeRuntime) {
    logEnvRow('Node.js:', [cleanSingleLine(formatNodeRuntimeSummary(diagnostics.nodeRuntime))], '  ');
  }

  // Strictly boolean auth presence (NEVER print auth values!)
  const auth = diagnostics.authPresence || { envVars: [], harnesses: [] };
  const envAuthPills = (auth.envVars || []).map((ev) => {
    const safeVar = cleanSingleLine(ev.name);
    return ev.present ? c.green(`${safeVar}:present`) : c.gray(`${safeVar}:missing`);
  });
  logEnvRow('Auth env vars:', envAuthPills.length > 0 ? envAuthPills : [c.gray('none checked')], '  ');
  if ((auth.harnesses || []).length > 0) {
    const harnessAuthPills = auth.harnesses.map((ah) => {
      const safeH = cleanSingleLine(ah.id || ah.name);
      if (ah.status === 'present' || ah.present) return c.green(`${safeH}:present`);
      if (ah.status === 'n/a') return c.gray(`${safeH}:n/a`);
      return c.yellow(`${safeH}:missing`);
    });
    logEnvRow('Harness auth:', harnessAuthPills, '  ');
  }
  if ((auth.overrides || []).length > 0) {
    const overridePills = auth.overrides.map((ov) =>
      c.yellow(`${cleanSingleLine(ov.name)}=${asciiVerbatim(cleanSingleLine(ov.target || 'enabled'))}`)
    );
    logEnvRow('Auth overrides:', overridePills, '  ');
  }
  console.log('');

  // Native harness doctors available
  const nativeTargetMap = new Map();
  for (const t of getBatchNativeDoctorTargets(harnesses)) {
    nativeTargetMap.set(t.id, { id: t.id, label: t.doctorAction?.label || `${t.id} doctor` });
  }
  for (const h of harnesses) {
    if (h.installed && h.doctorAction && !nativeTargetMap.has(h.id)) {
      nativeTargetMap.set(h.id, { id: h.id, label: h.doctorAction.label });
    }
  }
  const nativeDocs = [...nativeTargetMap.values()];
  if (nativeDocs.length) {
    console.log(`  ${c.bold('Native harness doctors available:')}`);
    const nativeCols = allocateColumnWidths(
      cols,
      [
        { key: 'cmd', min: 14, max: 26, weight: 1 },
        { key: 'label', min: 12, flex: true, weight: 2 },
      ],
      detailIndent,
      2
    );
    for (const nd of nativeDocs) {
      console.log(
        formatTableRow(
          [c.cyan(`hm doctor ${cleanSingleLine(nd.id)}`), c.gray(`-> ${asciiVerbatim(cleanSingleLine(nd.label))}`)],
          nativeCols,
          detailIndent,
          2
        )
      );
    }
    console.log('');
  }

  const s = diagnostics.summary || { errors: 0, warnings: 0, info: 0 };
  if (issueCount === 0 && s.errors === 0 && s.warnings === 0) {
    for (const line of wrapIndentedText(
      'All clean! No duplicates, broken installs, config errors, or ecosystem issues found.',
      cols,
      { indent: 2, continuationIndent: 2, style: c.green }
    )) {
      console.log(line);
    }
  } else {
    for (const line of wrapSegments(
      [
        s.errors > 0 ? c.red(`${s.errors} error(s)`) : c.green('0 errors'),
        s.warnings > 0 ? c.yellow(`${s.warnings} warning(s)`) : c.gray('0 warnings'),
        c.gray(`${s.info} info`),
      ],
      cols,
      { indent: 2, continuationIndent: 4, sep: ' · ', prefix: `${c.bold('Summary:')} ` }
    )) {
      console.log(line);
    }
  }
  for (const line of wrapIndentedText(
    'Tip: Run hm doctor --report for a redacted Markdown report, hm doctor --project --ci for repo-only CI checks, or hm doctor --json for JSON.',
    cols,
    { indent: 2, continuationIndent: 2, style: c.gray }
  )) {
    console.log(line);
  }
  console.log('');
  setCiExitCodeIfNeeded();
}

export async function runDoctorFixCli(
  ctx,
  {
    diagnostics,
    effectiveFormat,
    targetCwd,
    kindFilter,
    safeOnly,
    dryRun,
    assumeYes,
    signal,
    isTrustedStaleLockPath,
    formatBytes,
    runCommand,
    unlinkFile,
    removeDir,
  }
) {
  const isJson = effectiveFormat === 'json';
  const quiet = isQuietMode(ctx);
  const noInputFlag = Boolean(ctx?.noInput || ctx?.flags?.has?.('--no-input'));
  const isInteractive =
    typeof ctx?.isInteractive === 'function' ? Boolean(ctx.isInteractive(ctx)) : canPromptInteractively(ctx);
  const askLine =
    typeof ctx?.promptLine === 'function'
      ? ctx.promptLine
      : (q) =>
          promptLine(q, {
            input: ctx?.input || ctx?.stdin || process.stdin,
            output: ctx?.output || ctx?.stderr || process.stderr,
            signal,
          });
  const askConfirm =
    typeof ctx?.promptConfirm === 'function'
      ? ctx.promptConfirm
      : (q) =>
          promptConfirm(q, {
            input: ctx?.input || ctx?.stdin || process.stdin,
            output: ctx?.output || ctx?.stderr || process.stderr,
            signal,
          });

  const planBundle = await planDoctorFixes(diagnostics, {
    kindFilter,
    safeOnly,
    cwd: targetCwd,
    dryRun: Boolean(dryRun),
    isTrustedStaleLockPath,
    ...(diagnostics?._dryRunRegistry ? { registry: diagnostics._dryRunRegistry } : {}),
  });

  const projectPlanRecord = (p) => ({
    key: p.key ?? null,
    kind: p.kind ?? null,
    fixTier: p.fixTier ?? getItemFixTier(p),
    fixTierBadge: getFixTierBadge(p.fixTier ?? getItemFixTier(p)),
    title: p.title ?? null,
    status: p.status ?? null,
    targetPath: p.targetPath ?? null,
    summary: p.summary ?? null,
    ...(p.diffText ? { diff: p.diffText } : {}),
    ...(Number.isFinite(p.estimatedBytes) && p.estimatedBytes > 0 ? { estimatedBytes: p.estimatedBytes } : {}),
    ...(p.backupCoverage ? { backupCoverage: p.backupCoverage } : {}),
    ...(Array.isArray(p.warnings) && p.warnings.length > 0 ? { warnings: p.warnings } : {}),
    ...(Array.isArray(p.remediationSteps) && p.remediationSteps.length > 0
      ? { remediationSteps: p.remediationSteps }
      : {}),
    ...(p.reason ? { reason: p.reason } : {}),
    ...(p.error ? { error: p.error } : {}),
    ...(p.kind === 'hm-shadowed'
      ? {
          kept: p.kept ?? null,
          removed: Array.isArray(p.removed) ? p.removed : [],
          skipped: Array.isArray(p.skipped) ? p.skipped : [],
          dryRun: Boolean(dryRun),
          configPreserved: true,
          ...(Array.isArray(p.installs) ? { installs: p.installs } : {}),
          ...(p.recommendedKeepIndex != null ? { recommendedKeepIndex: p.recommendedKeepIndex } : {}),
          ...(typeof p.unambiguousAutoSafe === 'boolean' ? { unambiguousAutoSafe: p.unambiguousAutoSafe } : {}),
          ...(p.autoYesUnsafeReason ? { autoYesUnsafeReason: p.autoYesUnsafeReason } : {}),
          ...(p.manualGuidance ? { manualGuidance: p.manualGuidance } : {}),
        }
      : {}),
  });

  const projectNonExecutedPlanRecord = (p, extra = {}) => {
    const rec = projectPlanRecord(p);
    if (rec.kind === 'hm-shadowed') {
      const plannedRemovals = Array.isArray(p?.removed) ? p.removed : [];
      return {
        ...rec,
        removed: [],
        ...(plannedRemovals.length > 0 ? { plannedRemovals } : {}),
        dryRun: false,
        ...extra,
      };
    }
    return { ...rec, ...extra };
  };

  const projectOutcomeRecord = (r) => ({
    key: r.key ?? null,
    kind: r.kind ?? null,
    fixTier: r.fixTier ?? getItemFixTier(r),
    title: r.title ?? null,
    status: r.status ?? null,
    ok: Boolean(r.ok),
    ...(r.targetPath ? { targetPath: r.targetPath } : {}),
    ...(r.message ? { message: r.message } : {}),
    ...(r.backupId ? { backupId: r.backupId } : {}),
    ...(r.backupPath ? { backupPath: r.backupPath } : {}),
    ...(r.manifestPath ? { manifestPath: r.manifestPath } : {}),
    ...(Number.isFinite(r.freedBytes) && r.freedBytes > 0 ? { freedBytes: r.freedBytes } : {}),
    ...(Number.isFinite(r.removedCount) ? { removedCount: r.removedCount } : {}),
    ...(r.warnings?.length ? { warnings: r.warnings } : {}),
    ...(r.error ? { error: r.error } : {}),
    ...(r.kind === 'hm-shadowed'
      ? {
          kept: r.kept ?? null,
          removed:
            r.status === 'skipped' || r.status === 'noop'
              ? []
              : Array.isArray(r.removed)
                ? r.removed
                : [],
          skipped: Array.isArray(r.skipped) ? r.skipped : [],
          ...(r.partial && Array.isArray(r.leftoverDirs) && r.leftoverDirs.length > 0
            ? { partial: true, leftoverDirs: r.leftoverDirs }
            : {}),
          dryRun: false,
          configPreserved: true,
        }
      : {}),
  });

  const buildHmShadowedTopLevelFields = (records) => {
    if (kindFilter !== 'hm-shadowed') return {};
    const hmRec = (records || []).find((rec) => rec && rec.kind === 'hm-shadowed');
    if (!hmRec) return {};
    return {
      kept: hmRec.kept ?? null,
      removed: Array.isArray(hmRec.removed) ? hmRec.removed : [],
      configPreserved: true,
    };
  };

  if (dryRun) {
    if (kindFilter === 'hm-shadowed' && assumeYes && !safeOnly) {
      const hmPlan =
        planBundle.tier2.find((p) => p.kind === 'hm-shadowed') ||
        planBundle.skipped.find((p) => p.kind === 'hm-shadowed');
      if (hmPlan && !hmPlan.unambiguousAutoSafe) {
        throw new CliError(
          hmPlan.autoYesUnsafeReason ||
            hmPlan.reason ||
            'Refusing unattended hm-shadowed cleanup: cannot safely determine a single unambiguous removal plan.',
          {
            exitCode: 1,
            code: 'UNSAFE_HM_SHADOWED_FIX',
            hint:
              hmPlan.manualGuidance ||
              'Re-run `hm doctor --fix hm-shadowed` interactively to choose which install to keep.',
            details: {
              kept: hmPlan.kept ?? null,
              removed: [],
              skipped: Array.isArray(hmPlan.skipped) ? hmPlan.skipped : [],
              dryRun: true,
              configPreserved: true,
              ...(hmPlan.manualGuidance ? { manualGuidance: hmPlan.manualGuidance } : {}),
            },
          }
        );
      }
    }

    const projectedPlanned = planBundle.planned.map(projectPlanRecord);
    const projectedSkipped = planBundle.skipped.map(projectPlanRecord);
    const projectedFailed = planBundle.failed.map(projectPlanRecord);
    const hmTopFields = buildHmShadowedTopLevelFields([...projectedPlanned, ...projectedSkipped, ...projectedFailed]);
    const payload = {
      schemaVersion: JSON_SCHEMA_VERSION,
      ok: planBundle.failed.length === 0,
      dryRun: true,
      safeOnly: Boolean(safeOnly),
      kindFilter: kindFilter || null,
      ...hmTopFields,
      summary: {
        planned: planBundle.planned.length,
        tier1: planBundle.tier1.length,
        tier2: planBundle.tier2.length,
        skipped: planBundle.skipped.length,
        failed: planBundle.failed.length,
        estimatedReclaimBytes: planBundle.planned.reduce((sum, p) => sum + Number(p.estimatedBytes || 0), 0),
      },
      planned: projectedPlanned,
      applied: [],
      skipped: projectedSkipped,
      failed: projectedFailed,
    };
    if (isJson) {
      console.log(JSON.stringify(payload, null, 2));
      process.exitCode = payload.ok ? 0 : 1;
      return;
    }
    if (quiet) {
      for (const f of planBundle.failed) {
        console.error(cErr.red(`[${cleanSingleLine(f.kind)}] ${cleanSingleLine(f.error || f.title || 'Planning failed')}`));
      }
      process.exitCode = payload.ok ? 0 : 1;
      return;
    }

    const cols = resolveCliColumns();
    const errGlyph = getIconMode() === 'ascii' ? 'x' : '✗';
    const printWrapped = (text, opts = {}) => {
      for (const line of wrapIndentedText(text, cols, opts)) {
        console.log(line);
      }
    };
    const printWrappedErr = (text, opts = {}) => {
      for (const line of wrapIndentedText(text, cols, opts)) {
        console.error(line);
      }
    };
    console.log(`\n${c.bold(c.cyan('Harness Doctor — Fix Plan (Dry Run)'))}`);
    console.log(`${c.gray(dividerLine(cols))}\n`);
    const manualSkipped = planBundle.skipped.filter((s) => s.fixTier === FIX_TIERS.MANUAL_GUIDED);
    const otherSkipped = planBundle.skipped.filter((s) => s.fixTier !== FIX_TIERS.MANUAL_GUIDED);
    const dash = getIconMode() === 'ascii' ? '--' : '—';
    // Manual findings carry user-controlled names (e.g. a broken MCP server name holding a credential):
    // always run the strict Doctor redactor before the single-line cleaner.
    const cleanRedacted = (v) => cleanSingleLine(redactDoctorText(v));
    const printOtherSkipped = () => {
      if (otherSkipped.length === 0) return;
      const safeOnlySkipped = safeOnly ? otherSkipped.filter((s) => s.fixTier === FIX_TIERS.CONFIRM_WITH_DIFF) : [];
      const rest = otherSkipped.length - safeOnlySkipped.length;
      if (safeOnlySkipped.length > 0) {
        printWrapped(
          `${safeOnlySkipped.length} Tier 2 fix(es) skipped by --safe-only. Re-run without --safe-only to include them.`,
          { indent: 2, continuationIndent: 2, style: c.gray }
        );
      }
      if (rest > 0) {
        printWrapped(`${rest} item(s) skipped (no automated fix available).`, {
          indent: 2,
          continuationIndent: 2,
          style: c.gray,
        });
      }
    };
    const printManualGroup = () => {
      if (manualSkipped.length === 0) return;
      printWrapped(`Tier 3 ${dash} Manual Guided (${manualSkipped.length}):`, {
        indent: 2,
        continuationIndent: 2,
        style: c.bold,
      });
      for (const m of manualSkipped) {
        const badge = getFixTierBadge(m.fixTier);
        printWrapped(`${cleanRedacted(m.kind)} ${dash} ${cleanRedacted(m.title || m.reason || 'Manual remediation')}`, {
          indent: 4,
          continuationIndent: 6,
          prefix: `${c.gray(badge)} `,
        });
        const steps = Array.isArray(m.remediationSteps) && m.remediationSteps.length > 0
          ? m.remediationSteps
          : buildTier3RemediationSteps(m);
        for (const step of steps.slice(0, 2)) {
          printWrapped(cleanRedacted(step), { indent: 6, continuationIndent: 8, style: c.gray });
        }
      }
      printWrapped('Tip: Open hm TUI Doctor and press [a] on any finding to hand off a redacted prompt to your AI agent.', {
        indent: 4,
        continuationIndent: 6,
        style: c.gray,
      });
      console.log('');
    };

    if (planBundle.planned.length === 0 && planBundle.failed.length === 0) {
      const hmSkipped = planBundle.skipped.find((s) => s.kind === 'hm-shadowed');
      if (hmSkipped) {
        printWrapped(cleanSingleLine(hmSkipped.reason || 'No shadowed hm installs can be automatically removed.'), {
          indent: 2,
          continuationIndent: 2,
          style: c.yellow,
        });
        if (hmSkipped.manualGuidance) {
          for (const line of String(hmSkipped.manualGuidance).split('\n')) {
            printWrapped(cleanSingleLine(line), { indent: 4, continuationIndent: 6, style: c.gray });
          }
        }
      } else {
        printWrapped('No fixable issues matched.', { indent: 2, continuationIndent: 2, style: c.green });
      }
      if (manualSkipped.length > 0) {
        console.log('');
        printManualGroup();
      }
      printOtherSkipped();
      console.log('');
      process.exitCode = payload.ok ? 0 : 1;
      return;
    }

    const printPlanGroup = (heading, list) => {
      if (list.length === 0) return;
      printWrapped(`${heading} (${list.length}):`, { indent: 2, continuationIndent: 2, style: c.bold });
      for (const p of list) {
        const badge = getFixTierBadge(p.fixTier);
        const badgeStyled = p.fixTier === FIX_TIERS.SAFE_AUTO ? c.green(badge) : c.cyan(badge);
        printWrapped(`${cleanSingleLine(p.kind)} ${dash} ${planTextVerbatim(p.summary || p.title, p)}`, {
          indent: 4,
          continuationIndent: 6,
          prefix: `${badgeStyled} `,
        });
        if (p.fixTier === FIX_TIERS.CONFIRM_WITH_DIFF) {
          if (p.diffText) {
            for (const dl of String(p.diffText).split('\n').slice(0, 24)) {
              const safeDl = asciiVerbatim(sanitizeText(dl));
              const style = safeDl.startsWith('+') ? c.green : safeDl.startsWith('-') ? c.red : c.gray;
              printWrapped(safeDl, { indent: 6, continuationIndent: 8, style, preserveWhitespace: true });
            }
          } else if (Array.isArray(p.previewLines) && p.previewLines.length > 0) {
            for (const pl of p.previewLines.slice(0, 14)) {
              printWrapped(planTextVerbatim(pl, p), { indent: 6, continuationIndent: 8, style: c.gray });
            }
          }
        }
      }
      console.log('');
    };

    printPlanGroup(`Tier 1 ${dash} Safe Auto-Fix`, planBundle.tier1);
    printPlanGroup(`Tier 2 ${dash} Confirm With Diff / Preview`, planBundle.tier2);
    printManualGroup();
    if (otherSkipped.length > 0) {
      printOtherSkipped();
      console.log('');
    }
    if (planBundle.failed.length > 0) {
      printWrappedErr(`Planning Errors (${planBundle.failed.length}):`, {
        indent: 2,
        continuationIndent: 2,
        style: (s) => cErr.bold(cErr.red(s)),
      });
      for (const f of planBundle.failed) {
        printWrappedErr(`[${cleanSingleLine(f.kind)}] ${recordTextVerbatim(f.error || f.title || 'Planning failed', f)}`, {
          indent: 4,
          continuationIndent: 6,
          prefix: `${cErr.red(errGlyph)} `,
        });
      }
      console.error('');
    }
    printWrapped('Dry run — no files were modified. Re-run without --dry-run to apply.', {
      indent: 2,
      continuationIndent: 2,
      style: c.gray,
    });
    console.log('');
    process.exitCode = payload.ok ? 0 : 1;
    return;
  }

  // If targeting `hm-shadowed` specifically with `--yes` (and not `--safe-only`) and all other installs are unremovable, refuse cleanly with guidance
  if (kindFilter === 'hm-shadowed' && assumeYes && !safeOnly && planBundle.tier2.length === 0) {
    const hmSkipped = planBundle.skipped.find((s) => s.kind === 'hm-shadowed');
    if (hmSkipped) {
      throw new CliError(
        hmSkipped.autoYesUnsafeReason ||
          hmSkipped.reason ||
          'Refusing unattended hm-shadowed cleanup: no installs can be automatically removed safely.',
        {
          exitCode: 1,
          code: 'UNSAFE_HM_SHADOWED_FIX',
          hint:
            hmSkipped.manualGuidance ||
            'Clean up unmanaged or git-based hm installations manually.',
          details: {
            kept: hmSkipped.kept ?? null,
            removed: [],
            skipped: Array.isArray(hmSkipped.skipped) ? hmSkipped.skipped : [],
            dryRun: false,
            configPreserved: true,
            ...(hmSkipped.manualGuidance ? { manualGuidance: hmSkipped.manualGuidance } : {}),
          },
        }
      );
    }
  }

  // In interactive TTY mode, offer the hm-shadowed keep chooser even when the default-recommended
  // keep plan was skipped (e.g. default kept npm while shadowed copy was git — user may choose to keep git & remove npm).
  const canOfferInteractiveHmChooser = (p) =>
    Boolean(
      !safeOnly &&
      !assumeYes &&
      !isJson &&
      isInteractive &&
      p &&
      p.kind === 'hm-shadowed' &&
      p.item &&
      Array.isArray(p.installs) &&
      p.installs.length >= 2 &&
      p.installs.some((inst) => inst && inst.removable === true)
    );
  const interactiveHmFromSkipped = [];
  const remainingSkippedPlans = [];
  for (const sp of planBundle.skipped) {
    if (canOfferInteractiveHmChooser(sp)) interactiveHmFromSkipped.push(sp);
    else remainingSkippedPlans.push(sp);
  }
  const tier2Plans = [...planBundle.tier2, ...interactiveHmFromSkipped];

  const applied = [];
  const skipped = remainingSkippedPlans.map((p) => projectNonExecutedPlanRecord(p));
  const failed = planBundle.failed.map((p) => projectNonExecutedPlanRecord(p));
  const backupIds = [];
  let totalFreedBytes = 0;

  const onLine = (line, isErr) => {
    if (isJson) return;
    if (isErr) {
      console.error(cErr.red(line));
    } else if (!quiet) {
      console.log(line);
    }
  };

  // A bulk run shares one pre-change snapshot per kind (repair, duplicate), not one per harness.
  const batches = createDoctorFixBatches([...planBundle.tier1, ...tier2Plans]);
  let cancelled = false;
  const record = (res) => {
    const rec = projectOutcomeRecord(res);
    if (res.backupId) backupIds.push(res.backupId);
    if (Number.isFinite(res.freedBytes) && res.freedBytes > 0) totalFreedBytes += res.freedBytes;
    if (res.status === 'applied') applied.push(rec);
    else if (res.status === 'skipped' || res.status === 'noop') skipped.push(rec);
    else failed.push(rec);
    // A cancelled fix still reports what it did; the remaining fixes do not run.
    if (res.status === 'cancelled' || signal?.aborted) cancelled = true;
  };

  try {
    // 1. Apply Tier 1 (safe-auto) fixes cleanly without interactive prompts
    for (const plan of planBundle.tier1) {
      if (cancelled) break;
      throwIfAborted(signal);
      record(
        await applyDoctorFix(plan, {
          cwd: targetCwd,
          signal,
          onLine,
          isTrustedStaleLockPath,
          batches,
        })
      );
    }

    // 2. Apply Tier 2 (confirm-with-diff) fixes with preview + explicit Cancel-default confirmation
    for (let plan of tier2Plans) {
      if (cancelled) break;
      throwIfAborted(signal);

      // Global + project duplicates: the project copy is kept unless the user picks otherwise (#459)
      if (plan.kind === 'instruction-hygiene' && plan.stripChoice && !assumeYes && !isJson && isInteractive) {
        const choice = await askLine('Duplicated in global and project instructions. Strip which copy? [G]lobal (default) / [p]roject: ');
        throwIfAborted(signal);
        if (/^p/i.test(String(choice || '').trim())) {
          const replanned = await planDoctorFix(plan.item, { cwd: targetCwd, dupItems: plan.items, dupStrip: 'project' });
          if (replanned.status !== 'planned') {
            skipped.push(projectPlanRecord(replanned));
            continue;
          }
          plan = replanned;
        }
      }

      // Special interactive chooser + strict safety gate for `hm-shadowed` (#362)
      if (plan.kind === 'hm-shadowed') {
        let effectivePlan = plan;

        if (assumeYes) {
          if (!plan.unambiguousAutoSafe) {
            if (kindFilter === 'hm-shadowed') {
              throw new CliError(
                plan.autoYesUnsafeReason || 'Refusing unattended hm-shadowed removal.',
                {
                  exitCode: 1,
                  code: 'UNSAFE_HM_SHADOWED_FIX',
                  hint:
                    plan.manualGuidance ||
                    'Re-run `hm doctor --fix hm-shadowed` interactively to choose which install to keep.',
                  details: {
                    kept: plan.kept ?? null,
                    removed: [],
                    skipped: Array.isArray(plan.skipped) ? plan.skipped : [],
                    dryRun: false,
                    configPreserved: true,
                    ...(plan.manualGuidance ? { manualGuidance: plan.manualGuidance } : {}),
                  },
                }
              );
            }
            skipped.push(
              projectNonExecutedPlanRecord(plan, {
                status: 'skipped',
                reason: plan.autoYesUnsafeReason || 'Refusing unattended hm-shadowed removal',
              })
            );
            continue;
          }
        } else if (isJson || !isInteractive) {
          if (kindFilter === 'hm-shadowed') {
            throw new CliError(
              `${noInputFlag ? 'Interactive input disabled (`--no-input`).' : 'Non-interactive/CI terminal detected.'} Confirmation required to remove shadowed hm installations.`,
              {
                exitCode: 2,
                code: 'CONFIRMATION_REQUIRED',
                hint: 'Re-run interactively to choose which hm install to keep, pass --yes (-y) to apply the recommended choice, or pass --dry-run (-n) to preview.',
                details: {
                  kept: plan.kept ?? null,
                  removed: [],
                  skipped: Array.isArray(plan.skipped) ? plan.skipped : [],
                  dryRun: false,
                  configPreserved: true,
                },
              }
            );
          }
          skipped.push(
            projectNonExecutedPlanRecord(plan, {
              status: 'skipped',
              reason: 'Confirmation required for Tier 2 fix (re-run interactively or pass --yes)',
            })
          );
          continue;
        } else {
          // Interactive TTY: show numbered installs table, choose KEEP target, preview removals, then confirm
          const installs = Array.isArray(plan.installs) ? plan.installs : [];
          const recIdx = plan.recommendedKeepIndex || 1;
          console.log('');
          console.log(`  ${c.cyan('[diff]')} ${c.bold('Resolve Multiple hm Installations on PATH')}`);
          console.log('');
          for (const inst of installs) {
            const roleBadge = inst.isActive ? c.green('[ACTIVE]  ') : c.yellow('[SHADOWED]');
            const verStr = inst.version ? `v${cleanSingleLine(inst.version)}` : 'v—';
            const recTag = inst.index === recIdx ? c.green(' (recommended)') : '';
            const manTag = inst.removable === false ? c.gray(' [manual only]') : '';
            console.log(
              `    ${c.bold(`[${inst.index}]`)} ${roleBadge} ${c.bold(cleanSingleLine(inst.installType))}  ${verStr}${recTag}${manTag}`
            );
            console.log(`        Path: ${c.gray(cleanSingleLine(inst.execPath || inst.installDir || '—'))}`);
          }
          console.log('');

          const rawChoice = await askLine(
            `Which hm install do you want to KEEP? [1-${installs.length}, Enter=${recIdx}, or q to cancel]: `
          );
          throwIfAborted(signal);
          const choice = rawChoice === null ? '' : String(rawChoice).trim().toLowerCase();
          if (choice === 'q' || choice === 'quit' || choice === 'cancel') {
            skipped.push(
              projectNonExecutedPlanRecord(plan, {
                status: 'skipped',
                reason: 'Cancelled by user',
              })
            );
            continue;
          }
          const chosenIdx = choice === '' ? recIdx : Number(choice);
          if (!Number.isInteger(chosenIdx) || chosenIdx < 1 || chosenIdx > installs.length) {
            throw new CliError(`Invalid hm installation selection: "${cleanSingleLine(choice)}"`, {
              exitCode: 1,
              code: 'INVALID_SELECTION',
              hint: `Enter a number from 1 to ${installs.length}, or press Enter to keep [${recIdx}].`,
            });
          }

          effectivePlan = await planHmShadowedFix(plan.item, {
            cwd: targetCwd,
            keepIndex: chosenIdx,
            ...(plan.platform ? { platform: plan.platform } : {}),
          });
          if (effectivePlan.status !== 'planned') {
            console.log(c.yellow(`\n  ${cleanSingleLine(effectivePlan.reason || effectivePlan.error || 'Nothing can be automatically removed.')}`));
            if (effectivePlan.manualGuidance) {
              for (const gl of String(effectivePlan.manualGuidance).split('\n')) {
                console.log(`    ${c.gray(cleanSingleLine(gl))}`);
              }
            }
            if (effectivePlan.status === 'failed') {
              failed.push(
                projectNonExecutedPlanRecord(effectivePlan, {
                  status: 'failed',
                  ok: false,
                  error: effectivePlan.error || 'Selected hm installation cannot be kept safely',
                })
              );
            } else {
              skipped.push(
                projectNonExecutedPlanRecord(effectivePlan, {
                  status: 'skipped',
                  reason: effectivePlan.reason || effectivePlan.error || 'No removable hm installations selected',
                })
              );
            }
            continue;
          }

          console.log('');
          for (const pl of effectivePlan.previewLines || []) {
            const cleanPl = cleanSingleLine(pl);
            const styled = cleanPl.startsWith('KEEP:')
              ? c.green(cleanPl)
              : cleanPl.startsWith('REMOVE:')
                ? c.red(cleanPl)
                : cleanPl.startsWith('Preserved:')
                  ? c.cyan(cleanPl)
                  : cleanPl.startsWith('Warning:')
                    ? c.yellow(cleanPl)
                    : c.gray(cleanPl);
            console.log(`    ${styled}`);
          }
          console.log('');

          const confirmed = await askConfirm(
            `Proceed with removing ${effectivePlan.removed.length} shadowed hm install(s)? [y/N] `
          );
          throwIfAborted(signal);
          if (!confirmed) {
            skipped.push(
              projectNonExecutedPlanRecord(effectivePlan, {
                status: 'skipped',
                reason: 'Cancelled by user',
              })
            );
            continue;
          }
        }

        const res = await applyDoctorFix(effectivePlan, {
          cwd: targetCwd,
          signal,
          onLine,
          isTrustedStaleLockPath,
          ...(typeof runCommand === 'function' ? { runCommand } : {}),
          ...(typeof unlinkFile === 'function' ? { unlinkFile } : {}),
          ...(typeof removeDir === 'function' ? { removeDir } : {}),
        });
        record(res);
        continue;
      }

      // Security: NEVER auto-approve npm-allow-scripts under blanket unscoped `hm doctor --fix --yes`
      if (plan.kind === 'npm-allow-scripts' && assumeYes && kindFilter !== 'npm-allow-scripts') {
        skipped.push(
          projectNonExecutedPlanRecord(plan, {
            status: 'skipped',
            reason:
              'Skipped in blanket --yes fix: npm-allow-scripts requires reviewing scripts interactively or scoping explicitly via `hm doctor --fix npm-allow-scripts`.',
          })
        );
        continue;
      }

      let confirmed = Boolean(assumeYes);
      if (!confirmed) {
        if (!isJson && isInteractive) {
          console.log('');
          console.log(`  ${c.cyan('[diff]')} ${c.bold(cleanSingleLine(plan.title || plan.kind))}`);
          if (plan.summary) console.log(`  ${planTextVerbatim(plan.summary, plan)}`);
          if (plan.diffText) {
            for (const dl of String(plan.diffText).split('\n').slice(0, 30)) {
              const vdl = asciiVerbatim(dl);
              const styled = dl.startsWith('+') ? c.green(vdl) : dl.startsWith('-') ? c.red(vdl) : c.gray(vdl);
              console.log(`    ${styled}`);
            }
          } else if (Array.isArray(plan.previewLines)) {
            for (const pl of plan.previewLines.slice(0, 12)) {
              console.log(`    ${c.gray(planTextVerbatim(pl, plan))}`);
            }
          }
          confirmed = await askConfirm(`Apply Tier 2 fix (${plan.kind})? [y/N] `);
          throwIfAborted(signal);
        } else {
          skipped.push({
            ...projectPlanRecord(plan),
            status: 'skipped',
            reason: 'Confirmation required for Tier 2 fix (re-run interactively or pass --yes)',
          });
          continue;
        }
      }

      if (!confirmed) {
        skipped.push({
          ...projectPlanRecord(plan),
          status: 'skipped',
          reason: 'Cancelled by user',
        });
        continue;
      }

      record(
        await applyDoctorFix(plan, {
          cwd: targetCwd,
          signal,
          onLine,
          isTrustedStaleLockPath,
          batches,
        })
      );
    }
  } catch (err) {
    // Ctrl+C between fixes: report the fixes that already ran instead of dropping them.
    // Any other error stays an error, even after Ctrl+C.
    if (!isAbortError(err)) throw err;
    cancelled = true;
  }

  const ok = failed.length === 0 && !cancelled;
  const hmTopFields = buildHmShadowedTopLevelFields([...applied, ...skipped, ...failed]);
  const payload = {
    schemaVersion: JSON_SCHEMA_VERSION,
    ok,
    dryRun: false,
    safeOnly: Boolean(safeOnly),
    kindFilter: kindFilter || null,
    ...hmTopFields,
    ...(cancelled ? { cancelled: true } : {}),
    summary: {
      planned: planBundle.planned.length,
      applied: applied.length,
      skipped: skipped.length,
      failed: failed.length,
      freedBytes: totalFreedBytes,
      backupIds,
    },
    applied,
    skipped,
    failed,
  };
  const exitCode = cancelled ? 130 : ok ? 0 : 1;
  if (cancelled) ctx.activity?.set({ outcome: 'cancelled' });

  if (isJson) {
    console.log(JSON.stringify(payload, null, 2));
    process.exitCode = exitCode;
    return;
  }

  if (quiet) {
    for (const r of failed) {
      console.error(cErr.red(`[${cleanSingleLine(r.kind)}] ${cleanSingleLine(r.error || r.title || 'Failed')}`));
    }
    if (cancelled) console.error(cErr.yellow('Cancelled; the remaining fixes did not run.'));
    process.exitCode = exitCode;
    return;
  }

  const summaryCols = resolveCliColumns();
  const okGlyph = getIconMode() === 'ascii' ? '+' : '✓';
  const errGlyph = getIconMode() === 'ascii' ? 'x' : '✗';
  console.log('');
  if (applied.length === 0 && failed.length === 0) {
    const tier2Skipped = skipped.filter((s) => s.fixTier === FIX_TIERS.CONFIRM_WITH_DIFF && /Confirmation required/i.test(String(s.reason || '')));
    if (tier2Skipped.length > 0) {
      for (const line of wrapIndentedText(
        `Skipped ${tier2Skipped.length} Tier 2 fix(es) requiring confirmation. Re-run interactively or pass --yes (preview with --dry-run).`,
        summaryCols,
        { indent: 0, continuationIndent: 0, style: c.yellow }
      )) {
        console.log(line);
      }
    } else {
      console.log(c.green('No fixable issues needed changes.'));
    }
  } else {
    for (const r of applied) {
      for (const line of wrapIndentedText(`[${cleanSingleLine(r.kind)}] ${recordTextVerbatim(r.message || r.title || 'Applied', r)}`, summaryCols, {
        indent: 2,
        continuationIndent: 4,
        prefix: `${c.green(okGlyph)} `,
      })) {
        console.log(line);
      }
      if (Array.isArray(r.warnings)) {
        for (const w of r.warnings) {
          for (const line of wrapIndentedText(recordTextVerbatim(w, r), summaryCols, {
            indent: 4,
            continuationIndent: 6,
            prefix: `${c.yellow('!')} `,
          })) {
            console.log(line);
          }
        }
      }
    }
    for (const r of failed) {
      for (const line of wrapIndentedText(`[${cleanSingleLine(r.kind)}] ${recordTextVerbatim(r.error || r.title || 'Failed', r)}`, summaryCols, {
        indent: 2,
        continuationIndent: 4,
        prefix: `${cErr.red(errGlyph)} `,
      })) {
        console.error(line);
      }
      for (const w of Array.isArray(r.warnings) ? r.warnings : []) {
        for (const line of wrapIndentedText(recordTextVerbatim(w, r), summaryCols, {
          indent: 4,
          continuationIndent: 6,
          prefix: `${cErr.yellow('!')} `,
        })) {
          console.error(line);
        }
      }
    }
    const freedNote = totalFreedBytes > 0 ? `, freed ${formatBytes(totalFreedBytes)}` : '';
    const backupNote = backupIds.length > 0 ? `, ${backupIds.length} backup(s)` : '';
    console.log('');
    for (const line of wrapIndentedText(
      `${applied.length} applied, ${skipped.length} skipped, ${failed.length} failed${freedNote}${backupNote}`,
      summaryCols,
      { indent: 2, continuationIndent: 4, prefix: `${c.bold('Summary:')} ` }
    )) {
      console.log(line);
    }
  }
  if (cancelled) console.error(cErr.yellow('Cancelled; the remaining fixes did not run.'));
  console.log('');
  process.exitCode = exitCode;
}

export async function cmdRepair(ctx, preScanned = null, fixAll = false, deps = null) {
  return withCliActivity(ctx, { action: 'repair' }, () => runRepairCommand(ctx, preScanned, fixAll, deps));
}

async function runRepairCommand(ctx, preScanned, fixAll, deps) {
  const { flags, positional } = ctx;
  const dryRun = isDryRun(ctx);
  const autoYes = flags.has('--yes') || flags.has('-y');
  // Neither <id> nor --all: repairing everything needs an interactive confirmation (#522).
  const isBare = !fixAll && !flags.has('--all') && !positional[0];
  if (isBare && !dryRun && !canConfirmBareRepair(ctx, deps?.isInteractive)) {
    throwMissingArgumentError(findCommandSpec('repair'), 'Missing required harness <id> (or pass --all).');
  }
  const [{ scanHostHarnesses }, { repairHostHarness: defaultRepair }] = await Promise.all([
    import('../scanner.js'),
    import('../updater.js'),
  ]);
  const repairHostHarness = deps?.repairHostHarness || defaultRepair;
  const harnesses = preScanned || (await scanHostHarnesses()).harnesses;
  const installed = harnesses.filter((h) => h.installed);
  const targetId = fixAll ? null : positional[0]?.toLowerCase();
  const isJson = flags.has('--json');
  const quiet = isQuietMode(ctx);

  const onLine = (line, isErr, meta) => {
    if (isJson) return;
    const text = streamLineVerbatim(line, meta);
    if (isErr) {
      console.error(cErr.red(text));
    } else if (!quiet) {
      console.log(text);
    }
  };

  let targets = [];
  if (fixAll || flags.has('--all') || !targetId) {
    targets = installed.filter((h) => h.health === 'needs-repair' && h.repairAction?.cmd);
    if (targets.length === 0) {
      ctx.activity?.skip();
      if (isJson) {
        console.log(JSON.stringify({ ok: true, repaired: [], message: 'No broken harnesses currently need repair.' }, null, 2));
      } else if (!quiet) {
        console.log(c.green('No broken harnesses currently need repair.'));
      }
      return;
    }
  } else {
    const found = installed.find((h) => h.id === targetId || h.commands.includes(targetId));
    if (!found) {
      throw new CliError(`Harness "${cleanSingleLine(targetId)}" is not installed on ${getPlatformLabel()}.`, {
        exitCode: 1,
        code: 'NOT_INSTALLED',
        hint: "Run 'hm status' to see installed harnesses.",
        details: { repaired: [] },
      });
    }
    if (!found.repairAction?.cmd) {
      throw new CliError(`${cleanSingleLine(found.name)} has no automated repair command configured.`, {
        exitCode: 1,
        code: 'NO_REPAIR_ACTION',
        details: { repaired: [] },
      });
    }
    targets = [found];
  }

  if (dryRun) {
    const planned = targets.map((h) => ({ id: h.id, name: h.name, command: h.repairAction.label || h.repairAction.cmd }));
    if (isJson) {
      console.log(JSON.stringify({ ok: true, dryRun: true, planned, repaired: [] }, null, 2));
    } else if (!quiet) {
      console.log(c.bold('Dry-run preview (nothing will be repaired):'));
      for (const p of planned) {
        console.log(`  Would repair ${cleanSingleLine(p.name)}: ${c.cyan(asciiVerbatim(cleanSingleLine(p.command)))}`);
      }
    }
    return;
  }

  if (isBare && !autoYes) {
    const output = ctx.stderr || process.stderr;
    for (const h of targets) {
      output.write(`  ${cleanSingleLine(h.name)}: ${asciiVerbatim(cleanSingleLine(h.repairAction.label || h.repairAction.cmd))}\n`);
    }
    const confirmFn =
      deps?.promptConfirm || ((q) => promptConfirm(q, { input: ctx.stdin || process.stdin, output, signal: ctx.signal }));
    if (!(await confirmFn(`Repair ${targets.length} broken harness(es)? [y/N] `))) {
      ctx.activity?.set({ outcome: 'cancelled' });
      if (!quiet) console.log(c.gray('Cancelled.'));
      return;
    }
  }

  ctx.activity?.set({ targets: targets.map((h) => h.id) });
  let allOk = true;
  const repaired = [];
  // One snapshot for the whole batch, so `--all` spends one retention slot, not one per harness.
  await (deps?.preMutation || guardHarnessMutation)(ctx, 'repair', targets.map((h) => h.id));
  for (const h of targets) {
    const res = await repairHostHarness(h, onLine, { runDoctorAfter: true });
    if (!res.ok) allOk = false;
    repaired.push({
      id: h.id,
      name: h.name,
      ok: Boolean(res.ok),
      code: res.code ?? null,
      ...(res.error ? { error: res.error } : {}),
    });
  }
  if (isJson) {
    console.log(JSON.stringify({ ok: allOk, repaired }, null, 2));
  }
  process.exitCode = allOk ? 0 : 1;
}

export function getDedupeActiveCopyUnsafeReason(target, activeCopy, toRemove = []) {
  if (!activeCopy || activeCopy.role !== 'ACTIVE') {
    return 'active copy is not a healthy binary';
  }
  if (
    /shim/i.test(activeCopy.source || '') ||
    Boolean(target.shimOnly) ||
    Boolean(target.shimWarning) ||
    target.health === 'shim-only'
  ) {
    const detail = cleanSingleLine(activeCopy.source || target.healthNote || 'shim');
    return `active copy is a shim (${detail})`;
  }
  if (target.health === 'needs-repair' || Boolean(target.needsRepair)) {
    const detail = cleanSingleLine(target.healthNote || 'needs-repair');
    return `active copy needs repair (${detail})`;
  }
  if (target.health && target.health !== 'ok') {
    const note = target.healthNote ? ` — ${cleanSingleLine(target.healthNote)}` : '';
    return `active copy is not a healthy binary (health: ${cleanSingleLine(target.health)}${note})`;
  }
  if (!activeCopy.path || !fs.existsSync(activeCopy.path)) {
    return 'active executable path does not exist on disk';
  }
  if (target.needsLiveProbe === true) {
    return 'active executable health was not verified by a live probe (re-run online without --offline)';
  }
  if (
    target.probeFailed === true ||
    target.probeTimedOut === true ||
    !activeCopy.version ||
    activeCopy.version === 'unknown' ||
    /package\.json/i.test(String(target.versionSource || ''))
  ) {
    return 'active executable version could not be directly probed';
  }
  const norm = (p) => {
    try {
      const rp = fs.realpathSync(p);
      return (IS_WIN ? rp.toLowerCase() : rp).replace(/[\\/]+$/, '');
    } catch {
      const rp = path.resolve(p);
      return (IS_WIN ? rp.toLowerCase() : rp).replace(/[\\/]+$/, '');
    }
  };
  const keepNorm = norm(activeCopy.path);
  const keepDirNorm = norm(path.dirname(activeCopy.path));
  for (const dup of toRemove) {
    const act = dup?.removeAction;
    if (!act) continue;
    const candidates = [
      dup.path,
      act.path,
      act.targetPath,
      act.packageDir,
      act.prefix,
      ...(Array.isArray(act.paths) ? act.paths : []),
    ].filter((v) => typeof v === 'string' && v.trim());
    for (const cPath of candidates) {
      const cNorm = norm(cPath);
      if (
        cNorm === keepNorm ||
        keepNorm.startsWith(cNorm + path.sep) ||
        (act.prefix && norm(act.prefix) === keepDirNorm) ||
        (act.cmd && activeCopy.removeAction?.label && act.label === activeCopy.removeAction.label)
      ) {
        return `duplicate removal action (${cleanSingleLine(act.label || cPath)}) overlaps the kept installation`;
      }
    }
  }
  return null;
}

/**
 * A Doctor item's detail prose with its data kept verbatim under `--ascii`: `code spans`
 * (commands to copy) and the item's own path (#331).
 * @param {{ detail?: unknown, path?: unknown } | null | undefined} it
 * @returns {string}
 */
function detailVerbatim(it) {
  return asciiVerbatimData(cleanSingleLine(it?.detail || ''), [cleanSingleLine(it?.path || '')]);
}

/**
 * A fix result or planning-error line with the record's own paths kept verbatim under `--ascii`
 * (#331).
 * @param {unknown} text
 * @param {any} record
 * @returns {string}
 */
function recordTextVerbatim(text, record) {
  return asciiVerbatimData(
    cleanSingleLine(text),
    [record?.targetPath, record?.backupPath, record?.manifestPath, record?.path].map((v) =>
      typeof v === 'string' ? cleanSingleLine(v) : ''
    )
  );
}

/**
 * A fix-plan summary or preview line with the plan's paths and removal command kept verbatim
 * under `--ascii`: the confirmation must name the real target (#331).
 * @param {unknown} text
 * @param {any} plan
 * @returns {string}
 */
function planTextVerbatim(text, plan) {
  const item = plan?.item;
  return asciiVerbatimData(
    cleanSingleLine(text),
    [
      plan?.targetPath,
      plan?.filePath,
      item?.path,
      item?.harness?.activePath,
      item?.duplicate?.path,
      item?.duplicate?.removeAction?.label,
    ].map((v) => (typeof v === 'string' ? cleanSingleLine(v) : ''))
  );
}

export async function cmdDedupe(ctx, deps = null) {
  const targetId = ctx.positional?.[0]?.toLowerCase();
  return withCliActivity(ctx, { action: 'dedupe', targets: targetId ? [targetId] : [] }, () => runDedupeCommand(ctx, deps));
}

async function runDedupeCommand(ctx, deps = null) {
  const { flags, positional, signal } = ctx;
  const [{ scanHostHarnesses }, { removeInstallAction, formatBytes }] =
    deps?.scanner && deps?.updater
      ? [deps.scanner, deps.updater]
      : await Promise.all([import('../scanner.js'), import('../updater.js')]);
  const { harnesses } = await scanHostHarnesses();
  const withDups = harnesses.filter((h) => h.installed && h.duplicates?.length > 0);
  const dryRun = isDryRun(ctx);
  const autoYes = flags.has('--yes') || flags.has('-y');
  const isJson = Boolean(ctx.jsonMode || flags.has('--json'));
  const quiet = isQuietMode(ctx);
  const noInputFlag = Boolean(ctx.noInput || flags.has('--no-input'));
  const isInteractive =
    typeof deps?.isInteractive === 'function'
      ? Boolean(deps.isInteractive(ctx))
      : canPromptInteractively(ctx);

  if (withDups.length === 0) {
    ctx.activity?.skip();
    if (isJson) {
      console.log(JSON.stringify({ ok: true, dryRun, duplicatesFound: false, targets: [], removed: [] }, null, 2));
      return;
    }
    if (!quiet) {
      console.log(c.green('No duplicate harness installations detected.'));
    }
    return;
  }

  const targetId = positional[0]?.toLowerCase();
  let target = null;
  if (targetId) {
    target = withDups.find((h) => h.id === targetId || h.commands.includes(targetId));
    if (!target) {
      throw new CliError(
        `No duplicates found for "${cleanSingleLine(targetId)}". Harnesses with duplicates: ${withDups.map((h) => h.id).join(', ')}`,
        { exitCode: 1, code: 'NO_DUPLICATES' }
      );
    }
  } else if (withDups.length === 1) {
    target = withDups[0];
  } else {
    ctx.activity?.skip();
    if (isJson) {
      if (!dryRun) process.exitCode = 2;
      console.log(
        JSON.stringify(
          {
            ok: dryRun,
            dryRun,
            duplicatesFound: true,
            requiresTargetSelection: true,
            harnesses: withDups.map((h) => ({ id: h.id, name: h.name, copies: h.duplicates.length + 1 })),
          },
          null,
          2
        )
      );
      return;
    }
    console.log(`\n${c.bold(c.cyan('Harnesses with duplicate installations:'))}\n`);
    for (const h of withDups) {
      console.log(`  ${padRight(c.cyan(h.id), 12)} ${h.name} (${h.duplicates.length + 1} copies)`);
    }
    console.log(`\nRun ${c.bold('hm dedupe <id>')} to choose which copy to keep.\n`);
    return;
  }

  const copies = [
    {
      index: 1,
      role: 'ACTIVE',
      source: target.source,
      version: target.installedVersion,
      path: target.activePath,
      sizeBytes: target.sizeBytes,
      removeAction: target.removeAction,
    },
    ...target.duplicates.map((d, i) => ({
      index: i + 2,
      role: 'DUPLICATE',
      source: d.source,
      version: d.version || 'unknown',
      path: d.path,
      sizeBytes: d.sizeBytes,
      removeAction: d.removeAction,
    })),
  ];

  const willPromptInteractively = !dryRun && !autoYes && !isJson && isInteractive;
  const promptOut = ctx?.stderr || process.stderr;
  const writePromptLine = (line) => {
    if (quiet) {
      promptOut.write(`${line}\n`);
    } else {
      console.log(line);
    }
  };

  if (!isJson && (!quiet || willPromptInteractively)) {
    const pal = quiet ? cErr : c;
    writePromptLine(`\n${pal.bold(pal.cyan(`Deduplicate ${target.name}`))} (${copies.length} installs found)\n`);
    for (const cp of copies) {
      const badge = cp.role === 'ACTIVE' ? pal.green('[ACTIVE]   ') : pal.yellow('[DUPLICATE]');
      const sz = cp.sizeBytes ? ` (${formatBytes(cp.sizeBytes)})` : '';
      writePromptLine(`  ${pal.bold(`[${cp.index}]`)} ${badge} ${pal.bold(cp.source)}  v${cp.version}${sz}`);
      writePromptLine(`      Path:   ${pal.gray(asciiVerbatim(cp.path))}`);
      writePromptLine(`      Remove: ${pal.gray(asciiVerbatim(cp.removeAction?.label || 'Manual removal'))}`);
    }
    writePromptLine('');
  }

  const serializeCopy = (cp) => ({
    index: cp.index,
    role: cp.role,
    source: cp.source,
    version: cp.version,
    path: cp.path,
    sizeBytes: cp.sizeBytes ?? null,
    command: cp.removeAction?.label || null,
  });

  if (dryRun) {
    const defaultRemove = copies.slice(1);
    if (isJson) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            dryRun: true,
            duplicatesFound: true,
            target: target.id,
            name: target.name,
            keep: serializeCopy(copies[0]),
            wouldRemove: defaultRemove.map(serializeCopy),
          },
          null,
          2
        )
      );
      return;
    }
    if (!quiet) {
      console.log(c.bold('Dry-run preview (if keeping [1] Active):'));
      for (const r of defaultRemove) {
        console.log(`  Would run: ${c.cyan(asciiVerbatim(r.removeAction?.label || 'Manual'))}`);
      }
      console.log('');
    }
    return;
  }

  const executeRemoval = async (keep, toRemove, { printPlan = true } = {}) => {
    if (printPlan && !quiet && !isJson) {
      console.log(`\n  ${c.green('KEEP:')}   [${keep.index}] ${keep.source} (${asciiVerbatim(keep.path)})`);
      for (const r of toRemove) {
        console.log(`  ${c.red('REMOVE:')} [${r.index}] ${r.source} -> ${c.cyan(asciiVerbatim(r.removeAction?.label || 'Manual'))}`);
      }
    }
    /** @type {Map<any, string[]>} */
    const itemErrLines = new Map();
    let activeItem = null;
    const onLine = (line, isErr, meta) => {
      if (isJson) {
        if (isErr && activeItem) {
          const list = itemErrLines.get(activeItem) || [];
          if (list.length < 20) list.push(cleanSingleLine(String(line ?? '')));
          itemErrLines.set(activeItem, list);
        }
        return;
      }
      const text = streamLineVerbatim(line, meta);
      if (isErr) {
        console.error(cErr.red(text));
      } else if (!quiet) {
        console.log(text);
      }
    };
    if (!deps || deps.preMutation) {
      const { watchKeptInstall } = await import('../auto-backup.js');
      const checkKept = watchKeptInstall(keep.path);
      await (deps?.preMutation || guardHarnessMutation)(ctx, 'dedupe', [target.id], { destructive: true });
      // The backup takes time: the copy being kept must still be the same file and survive the removal.
      const stale =
        (await checkKept(toRemove.map((r) => r.removeAction), ctx.signal)) ??
        (autoYes ? getDedupeActiveCopyUnsafeReason(target, keep, toRemove) : null);
      if (stale) {
        throw new CliError(`Aborting deduplication for ${target.name}: ${stale}.`, { exitCode: 1, code: 'UNSAFE_DEDUPE' });
      }
    }
    const planRes = await runDedupeRemovalPlan(toRemove, {
      onLine,
      signal,
      removeAction: removeInstallAction,
      onItemStart: (r) => {
        activeItem = r;
        if (!quiet && !isJson) {
          console.log(c.bold(c.cyan(`\n=== Removing [${r.index}] ${r.source} ===`)));
        }
      },
    });
    const planEntries = Array.isArray(planRes.results) ? planRes.results : [];
    const removedList = planEntries.filter((entry) => entry?.res?.ok).map((entry) => serializeCopy(entry.item));
    const failedList = planEntries
      .filter((entry) => !entry?.res?.ok)
      .map((entry) => ({
        ...serializeCopy(entry.item),
        code: entry?.res?.code ?? null,
        error:
          cleanSingleLine(entry?.res?.error || (itemErrLines.get(entry.item) || []).join(' | ') || 'Removal failed'),
      }));
    if (planRes.cancelled) {
      ctx.activity?.set({ outcome: 'cancelled' });
      if (isJson) {
        console.log(
          JSON.stringify(
            {
              ok: false,
              cancelled: true,
              dryRun: false,
              target: target.id,
              name: target.name,
              kept: serializeCopy(keep),
              removed: removedList,
              failed: failedList,
            },
            null,
            2
          )
        );
      } else if (!quiet) {
        console.log(c.gray('\nCancelled.'));
      }
      process.exitCode = 130;
      return;
    }
    if (isJson) {
      console.log(
        JSON.stringify(
          {
            ok: Boolean(planRes.ok),
            dryRun: false,
            target: target.id,
            name: target.name,
            kept: serializeCopy(keep),
            removed: removedList,
            failed: failedList,
          },
          null,
          2
        )
      );
    } else if (!quiet) {
      console.log(planRes.ok ? c.green(`\nDone! ${target.name} is now deduplicated.`) : c.yellow('\nFinished with some warnings/errors above.'));
    }
    process.exitCode = planRes.ok ? 0 : 1;
  };

  if (autoYes) {
    const unsafeReason = getDedupeActiveCopyUnsafeReason(target, copies[0], copies.slice(1));
    if (unsafeReason) {
      throw new CliError(`Refusing unattended deduplication for ${target.name} with --yes: ${unsafeReason}.`, {
        exitCode: 1,
        code: 'UNSAFE_DEDUPE',
        hint: `Run 'hm dedupe ${target.id}' interactively to choose which copy to keep.`,
      });
    }
    await executeRemoval(copies[0], copies.slice(1));
    return;
  }

  if (flags.has('--json') || !isInteractive) {
    throw new CliError(
      `${noInputFlag ? 'Interactive input disabled (`--no-input`).' : 'Non-interactive/CI terminal detected.'} Refusing to run \`hm dedupe\` without confirmation.`,
      {
        exitCode: 2,
        code: noInputFlag ? 'INTERACTION_DISABLED' : 'CONFIRMATION_REQUIRED',
        hint: 'Pass --yes (-y) to confirm non-interactively, or --dry-run (-n) to preview.',
      }
    );
  }

  const promptOpts = {
    input: ctx?.stdin || process.stdin,
    output: ctx?.stderr || process.stderr,
    signal,
  };
  const rawChoice = await promptLine(`Which copy do you want to KEEP? [1-${copies.length}, or q to cancel]: `, promptOpts);
  const choice = rawChoice === null ? '' : rawChoice.trim().toLowerCase();
  if (!choice || choice === 'q') {
    ctx.activity?.set({ outcome: 'cancelled' });
    if (!quiet) console.log(c.gray('Cancelled.'));
    return;
  }
  const keepIdx = Number(choice);
  if (!Number.isInteger(keepIdx) || keepIdx < 1 || keepIdx > copies.length) {
    throw new CliError(`Invalid selection: ${cleanSingleLine(choice)}`, {
      exitCode: 1,
      code: 'INVALID_SELECTION',
    });
  }

  const keep = copies[keepIdx - 1];
  const toRemove = copies.filter((_, idx) => idx !== keepIdx - 1);

  const pal = quiet ? cErr : c;
  writePromptLine(`\n  ${pal.green('KEEP:')}   [${keep.index}] ${keep.source} (${asciiVerbatim(keep.path)})`);
  for (const r of toRemove) {
    writePromptLine(`  ${pal.red('REMOVE:')} [${r.index}] ${r.source} -> ${pal.cyan(asciiVerbatim(r.removeAction?.label || 'Manual'))}`);
  }

  const confirmed = await promptConfirm(`\nProceed with removing ${toRemove.length} copy/copies? [y/N]: `, promptOpts);
  if (!confirmed) {
    ctx.activity?.set({ outcome: 'cancelled' });
    if (!quiet) console.log(c.gray('Cancelled.'));
    return;
  }

  await executeRemoval(keep, toRemove, { printPlan: false });
}

export async function cmdClean(ctx, deps = null) {
  return withCliActivity(ctx, { action: 'clean' }, () => runCleanCommand(ctx, deps));
}

async function runCleanCommand(ctx, deps = null) {
  const { flags, signal } = ctx;
  const [{ scanLeftoverArtifacts }, { cleanLeftoverArtifacts, planBackupCleanup, formatBytes }] =
    deps?.scanner && deps?.updater
      ? [deps.scanner, deps.updater]
      : await Promise.all([import('../scanner.js'), import('../updater.js')]);
  const artifacts = scanLeftoverArtifacts();
  const includeDirs = flags.has('--all');
  const purge = flags.has('--purge') || includeDirs;
  const dryRun = isDryRun(ctx);
  const autoYes = flags.has('--yes') || flags.has('-y');
  const isJson = Boolean(ctx.jsonMode || flags.has('--json'));
  const quiet = isQuietMode(ctx);
  const noInputFlag = Boolean(ctx.noInput || flags.has('--no-input'));
  const keepLatestCfg =
    deps && typeof deps.keepLatestOldBackup === 'boolean'
      ? deps.keepLatestOldBackup
      : Boolean((dryRun ? loadConfigReadOnly() : loadConfig()).keepLatestOldBackup);
  const keepLatestOld = !purge && keepLatestCfg;

  if (artifacts.length === 0) {
    ctx.activity?.skip();
    if (isJson) {
      console.log(
        JSON.stringify(
          { ok: true, dryRun, removedCount: 0, freedBytes: 0, keptCount: 0, skippedDirsCount: 0, toRemove: [], errors: [] },
          null,
          2
        )
      );
      return;
    }
    if (!quiet) {
      console.log(c.green('No leftover backup artifacts to clean.'));
    }
    return;
  }
  const plan = planBackupCleanup(artifacts, { includeDirs, keepLatestOld });
  if (dryRun) {
    if (isJson) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            dryRun: true,
            wouldRemoveCount: plan.toRemove.length,
            bytesToFree: plan.bytesToFree,
            toRemove: plan.toRemove.map((item) => ({
              path: item.path,
              sizeBytes: item.sizeBytes || 0,
              isDirectory: Boolean(item.isDirectory),
            })),
            keptCount: plan.kept.length,
            skippedDirsCount: plan.skippedDirs.length,
          },
          null,
          2
        )
      );
      return;
    }
    if (!quiet) {
      console.log(c.bold('Dry-run preview (no files will be deleted):'));
      if (plan.toRemove.length === 0) {
        console.log(c.gray('  Would remove 0 artifact(s).'));
      } else {
        for (const item of plan.toRemove) {
          console.log(`  Would remove: ${c.cyan(asciiVerbatim(cleanSingleLine(item.path || '')))} (${formatBytes(item.sizeBytes || 0)})`);
        }
        console.log(c.green(`Would remove ${plan.toRemove.length} artifact(s), freeing ${formatBytes(plan.bytesToFree)}.`));
      }
      if (plan.kept.length > 0) {
        console.log(c.gray(`Would keep ${plan.kept.length} newest .old binary for rollback (pass --purge or --all to include).`));
      }
      if (plan.skippedDirs.length > 0) {
        console.log(c.gray(`Would skip ${plan.skippedDirs.length} .broken-* director(ies) (pass --all to include).`));
      }
    }
    return;
  }
  const snapshotArtifactIdentity = (itemPath) => {
    if (!itemPath || typeof itemPath !== 'string') return null;
    try {
      const st = fs.lstatSync(itemPath, { bigint: true });
      return {
        dev: st.dev,
        ino: st.ino,
        isDir: st.isDirectory(),
        isFile: st.isFile(),
        isSymlink: st.isSymbolicLink(),
        size: st.size,
        mtimeNs: st.mtimeNs,
        birthtimeNs: st.birthtimeNs,
      };
    } catch {
      return null;
    }
  };
  const identitiesMatch = (before, after) => {
    if (!before || !after) return false;
    if (before.isSymlink || after.isSymlink) return false;
    if (before.isDir !== after.isDir || before.isFile !== after.isFile) return false;
    if (before.dev !== after.dev || before.ino !== after.ino) return false;
    if (!before.isDir && (before.size !== after.size || before.mtimeNs !== after.mtimeNs)) return false;
    if (before.isDir && before.birthtimeNs !== after.birthtimeNs) return false;
    return true;
  };

  let effectiveArtifacts = artifacts;
  const skippedChanged = [];
  if (purge && !autoYes && plan.toRemove.length > 0) {
    const isInteractive =
      typeof deps?.isInteractive === 'function'
        ? Boolean(deps.isInteractive(ctx))
        : canPromptInteractively(ctx);
    if (flags.has('--json') || !isInteractive) {
      const modeFlag = flags.has('--purge') ? '--purge' : '--all';
      throw new CliError(`Refusing to run \`hm clean ${modeFlag}\` non-interactively without confirmation.`, {
        exitCode: 2,
        code: noInputFlag ? 'INTERACTION_DISABLED' : 'CONFIRMATION_REQUIRED',
        hint: 'Pass --yes (-y) to confirm purge, or --dry-run (-n) to preview.',
      });
    }
    const prePromptIdentities = new Map(
      plan.toRemove.map((item) => [item.path, snapshotArtifactIdentity(item.path)])
    );
    const confirmFn =
      typeof deps?.promptConfirm === 'function'
        ? deps.promptConfirm
        : (q) =>
            promptConfirm(q, {
              input: ctx?.stdin || process.stdin,
              output: ctx?.stderr || process.stderr,
              signal,
            });
    const confirmed = await confirmFn(`Purge ${plan.toRemove.length} backup/artifact item(s) permanently? [y/N] `);
    if (!confirmed) {
      ctx.activity?.set({ outcome: 'cancelled' });
      if (!quiet) console.log(c.gray('Cancelled.'));
      return;
    }
    // Revalidate each planned target after interactive confirmation to avoid TOCTOU deletion of replaced paths
    const blockedPaths = new Set();
    for (const [targetPath, beforeId] of prePromptIdentities.entries()) {
      const afterId = snapshotArtifactIdentity(targetPath);
      if (beforeId === null && afterId === null) continue;
      if (beforeId === null || !identitiesMatch(beforeId, afterId)) {
        blockedPaths.add(targetPath);
        skippedChanged.push(targetPath);
      }
    }
    if (blockedPaths.size > 0) {
      effectiveArtifacts = artifacts.filter((item) => !blockedPaths.has(item.path));
    }
  }
  let checkedPlan = null;
  let cancelled = false;
  if (!deps || deps.preMutation) {
    const cleanupPlan = planBackupCleanup(effectiveArtifacts, { includeDirs, keepLatestOld });
    const doomed = cleanupPlan.toRemove.map((item) => item.path);
    const { treeIdentity } = await import('../auto-backup.js');
    const beforeBackup = new Map();
    for (const p of doomed) beforeBackup.set(p, await treeIdentity(p));
    try {
      await (deps?.preMutation || guardPreMutation)(ctx, 'clean', doomed, { allowSkipped: true });
    } catch (err) {
      // Ctrl+C during the backup: nothing was removed, and the report below says so.
      if (!ctx.signal?.aborted) throw err;
      cancelled = true;
    }
    // The backup takes time: revalidate again immediately before deletion.
    // A null identity (unreadable or too large) proves nothing, so those are kept too.
    checkedPlan = { items: cleanupPlan.toRemove, before: beforeBackup, kept: cleanupPlan.kept.length };
  }
  let res;
  if (cancelled) {
    res = { removedCount: 0, freedBytes: 0, errors: [], keptCount: checkedPlan?.kept ?? 0 };
  } else if (checkedPlan) {
    // The backup takes time: each item is rechecked immediately before its own deletion.
    const { removeCheckedArtifacts } = await import('../auto-backup.js');
    const { changed, ...removal } = await removeCheckedArtifacts(checkedPlan.items, checkedPlan.before, (list) =>
      cleanLeftoverArtifacts(list, { includeDirs: true, keepLatestOld: false }),
      ctx.signal
    );
    skippedChanged.push(...changed);
    res = { ...removal, keptCount: checkedPlan.kept };
  } else {
    res = cleanLeftoverArtifacts(effectiveArtifacts, { includeDirs, keepLatestOld });
  }
  // A cancel still reports the partial counts and every failure, then exits 130.
  if (checkedPlan && ctx.signal?.aborted) cancelled = true;
  if (cancelled) ctx.activity?.set({ outcome: 'cancelled' });
  const hasProblems = res.errors.length > 0 || skippedChanged.length > 0;
  const exitCode = cancelled ? 130 : hasProblems ? 1 : 0;
  if (isJson) {
    console.log(
      JSON.stringify(
        {
          ok: !hasProblems && !cancelled,
          ...(cancelled ? { cancelled: true } : {}),
          dryRun: false,
          removedCount: res.removedCount,
          freedBytes: res.freedBytes,
          keptCount: res.keptCount,
          skippedDirsCount: !includeDirs ? artifacts.filter((a) => a.isDirectory).length : 0,
          skippedChanged,
          errors: res.errors.map((e) => ({ path: e.path, error: cleanSingleLine(e.error) })),
        },
        null,
        2
      )
    );
    if (exitCode) process.exitCode = exitCode;
    return;
  }
  if (cancelled) {
    console.error(cErr.yellow(`Cancelled after removing ${res.removedCount} artifact(s), freed ${formatBytes(res.freedBytes)}.`));
  } else if (!quiet) {
    console.log(c.green(`Removed ${res.removedCount} artifact(s), freed ${formatBytes(res.freedBytes)}.`));
    if (res.keptCount > 0) {
      console.log(c.gray(`Kept ${res.keptCount} newest .old binary for rollback (pass --purge or --all to delete everything).`));
    }
    if (!includeDirs && artifacts.some((a) => a.isDirectory)) {
      console.log(c.gray('Skipped .broken-* directories (pass --all to remove them too).'));
    }
  }
  for (const changedPath of skippedChanged) {
    console.error(
      cErr.yellow(`Skipped "${asciiVerbatim(cleanSingleLine(changedPath))}": target changed while awaiting confirmation, or could not be checked (re-run to confirm).`)
    );
  }
  for (const e of res.errors) {
    console.error(cErr.red(`Failed to remove ${asciiVerbatim(cleanSingleLine(e.path))}: ${asciiVerbatimData(cleanSingleLine(e.error), [cleanSingleLine(e.path)])}`));
  }
  if (exitCode) process.exitCode = exitCode;
}

/**
 * Project an npm allowScripts finding for `hm doctor --json`: package, version, and lifecycle event
 * names only. `scripts[].command` and `scriptsSummary` hold literal dependency commands and are omitted.
 * @param {any} finding
 */
export function projectNpmAllowScriptsForJson(finding) {
  const { scripts, scriptsSummary: _omitted, ...rest } = finding || {};
  return {
    ...rest,
    scripts: (Array.isArray(scripts) ? scripts : []).map((s) => ({ event: s?.event ?? null })),
  };
}
