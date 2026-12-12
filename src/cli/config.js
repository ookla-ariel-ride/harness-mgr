import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  asciiVerbatim,
  c,
  cErr,
  padRight,
  setTheme,
  getTheme,
  listThemes,
  renderThemeSwatches,
  resolveStreamColorPolicy,
  setColorPolicy,
  setOscProgressEnabled,
} from '../ansi.js';
import { getThemesDir, getCustomThemeWarnings } from '../themes.js';
import {
  DEFAULT_CONFIG,
  MIN_CONFIG_NETWORK_TIMEOUT_MS,
  MAX_CONFIG_NETWORK_TIMEOUT_MS,
  resolveUiConfigKey,
  loadConfig,
  loadConfigReadOnly,
  saveConfigSafe,
  resolveExistingConfigFile,
  replaceConfigSafe,
  getConfigPath,
  generateEnvironmentId,
  isValidEnvironmentId,
} from '../config.js';
import { resolveIconMode } from '../fonts.js';
import {
  parseTimeoutDurationMs,
  setConfigNetworkTimeoutMs,
  setConfigOfflineMode,
  getOfflineOverrideReason,
  setConfigUseGithubToken,
  getGithubAuthOverrideReason,
} from '../net.js';
import {
  IS_WIN,
  APP_DIR_NAME,
  LEGACY_APP_DIR_NAME,
  getConfigDir,
  getCacheDir,
  getDefaultCacheDir,
  getLegacyConfigDir,
  getLegacyCacheDir,
  normalizeFsPath,
} from '../platform.js';
import {
  DEFAULT_REGISTRY_URL,
  getAppVersion,
  canPromptInteractively,
  promptConfirm,
  cleanSingleLine,
  redactUrlForLog,
  linkUrl,
  CliError,
  throwMissingArgumentError,
} from './shared.js';
import { isQuietMode } from './plain.js';
import { JSON_SCHEMA_VERSION } from '../json-contracts.js';
import { ACTIVITY_LOG_FILENAME, appendActivity } from '../activity-log.js';

/** Resolved config file path for display: user data that `--ascii` prints exactly (#331). */
function configPathText() {
  return asciiVerbatim(cleanSingleLine(getConfigPath()));
}

export function reportConfigWriteFailure(_ctx, res, actionDesc, fallbackPath = getConfigPath()) {
  const safePath = cleanSingleLine(res?.path || fallbackPath);
  const safeErr = cleanSingleLine(res?.error || 'unknown error');
  throw new CliError(`Failed to ${actionDesc}: ${safeErr}`, {
    exitCode: 1,
    code: 'CONFIG_WRITE_FAILED',
    details: { path: safePath },
  });
}

export function reportConfigError(_ctx, msg, exitCode = 2, opts = {}) {
  throw new CliError(msg, {
    exitCode,
    code: exitCode === 2 ? 'INVALID_ARG' : 'CONFIG_ERROR',
    ...opts,
  });
}

function throwMissingConfigArg(usage, examples, message) {
  throwMissingArgumentError({ name: 'config', usage, examples }, message);
}

/**
 * Record one `hm config` mutation in the activity log (#255). Only config KEY names are recorded —
 * never values — and an append failure never affects the command.
 *
 * @param {'ok' | 'failed' | 'cancelled'} outcome
 * @param {string[]} keys
 * @param {string | null} [error]
 * @param {'set' | 'reset' | 'purge'} [verb]
 */
function recordConfigActivity(outcome, keys, error = null, verb = 'set') {
  const targets = Array.isArray(keys) ? keys.filter((k) => typeof k === 'string' && k) : [];
  appendActivity({
    source: 'cli',
    action: 'config',
    targets,
    outcome,
    summary: `hm config ${verb}`,
    ...(error ? { error } : {}),
  });
}

/** @type {typeof import('../auto-backup.js') | null} */
let autoBackup = null;

/**
 * @feature config-writes
 * @boundary Persists CLI config mutations via saveConfigSafe and reports structured write failures.
 */
export function persistConfigOrFail(ctx, patch, actionDesc) {
  const backup = autoBackup?.snapshotBeforeMutationSync('config', autoBackup.hmConfigTargets());
  if (backup && !backup.ok) {
    console.error(cErr.yellow(`Warning: pre-config backup failed: ${cleanSingleLine(backup.error)}`));
  }
  const res = saveConfigSafe(patch);
  recordConfigActivity(res.ok ? 'ok' : 'failed', Object.keys(patch || {}), res.ok ? null : res.error);
  if (!res.ok) {
    reportConfigWriteFailure(ctx, res, actionDesc);
    return null;
  }
  return res;
}

/**
 * @feature config-writes
 * @boundary Verifies that hm config purge targets only an owned harness-mgr directory and never a root, home, or symlinked path.
 */
export function isSafePurgeDir(dirPath) {
  if (typeof dirPath !== 'string' || !dirPath.trim()) return false;
  const resolved = path.resolve(dirPath);
  const root = path.parse(resolved).root;
  const home = path.resolve(os.homedir());
  const norm = (p) => (IS_WIN ? p.toLowerCase() : p).replace(/[\\/]+$/, '');
  if (!norm(resolved) || norm(resolved) === norm(root) || norm(resolved) === norm(home)) {
    return false;
  }
  const base = path.basename(resolved).toLowerCase();
  if (base !== APP_DIR_NAME && base !== LEGACY_APP_DIR_NAME) {
    return false;
  }
  try {
    const st = fs.lstatSync(resolved);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
  } catch (err) {
    if (err?.code === 'ENOENT') return true;
    return false;
  }
  return true;
}

function redactRegistryUrlForDisplay(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '<invalid-url>';
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return '<invalid-url>';
    }
    return redactUrlForLog(parsed.toString());
  } catch {
    return '<invalid-url>';
  }
}

function formatConfigTimeoutMs(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return 'auto (operation default)';
  return ms % 1000 === 0 ? `${ms / 1000}s (${ms}ms)` : `${ms}ms`;
}

function parseConfigTimeoutArg(rawVal) {
  const trimmed = String(rawVal ?? '').trim();
  const lower = trimmed.toLowerCase();
  if (lower === 'auto' || lower === 'off' || lower === 'default' || lower === 'none' || lower === 'reset' || lower === 'null') {
    return { ok: true, value: null };
  }
  if (/^\d+$/.test(trimmed)) {
    const ms = Number.parseInt(trimmed, 10);
    if (!Number.isSafeInteger(ms) || ms < MIN_CONFIG_NETWORK_TIMEOUT_MS || ms > MAX_CONFIG_NETWORK_TIMEOUT_MS) {
      return {
        ok: false,
        error: `Timeout ${trimmed}ms is out of range (valid range: ${MIN_CONFIG_NETWORK_TIMEOUT_MS}..${MAX_CONFIG_NETWORK_TIMEOUT_MS}ms / 1s..2m, or \`auto\`/\`off\`).`,
      };
    }
    return { ok: true, value: ms };
  }
  if (/[a-z]$/i.test(trimmed)) {
    const parsed = parseTimeoutDurationMs(trimmed);
    if (!parsed.ok) {
      return { ok: false, error: parsed.error };
    }
    if (parsed.ms < MIN_CONFIG_NETWORK_TIMEOUT_MS || parsed.ms > MAX_CONFIG_NETWORK_TIMEOUT_MS) {
      return {
        ok: false,
        error: `Timeout ${parsed.ms}ms is out of range (valid range: ${MIN_CONFIG_NETWORK_TIMEOUT_MS}..${MAX_CONFIG_NETWORK_TIMEOUT_MS}ms / 1s..2m, or \`auto\`/\`off\`).`,
      };
    }
    return { ok: true, value: parsed.ms };
  }
  return {
    ok: false,
    error: `Invalid timeout "${cleanSingleLine(trimmed)}". Expected milliseconds (${MIN_CONFIG_NETWORK_TIMEOUT_MS}..${MAX_CONFIG_NETWORK_TIMEOUT_MS}), a duration (e.g. 10s, 5000ms, 2m), or \`auto\`/\`off\`.`,
  };
}

export async function cmdConfig(ctx) {
  const { flags, positional, cliIconOverride } = ctx;
  const quiet = isQuietMode(ctx);
  const logWrite = (...args) => {
    if (!quiet) console.log(...args);
  };
  const key = positional[0]?.toLowerCase();
  const val = positional[1]?.toLowerCase();
  // Writes always carry a value; reads stay off the backup engine (#259).
  if (positional.length > 1) autoBackup = await import('../auto-backup.js');

  if (!key || key === 'show') {
    const cfg = loadConfig();
    const redactedConfig =
      cfg.registryUrl !== null && cfg.registryUrl !== undefined
        ? {
            ...cfg,
            registryUrl:
              typeof cfg.registryUrl === 'string' && !cfg.registryUrl.trim()
                ? null
                : redactRegistryUrlForDisplay(cfg.registryUrl),
          }
        : cfg;
    if (flags.has('--json')) {
      console.log(JSON.stringify({ schemaVersion: JSON_SCHEMA_VERSION, path: getConfigPath(), config: redactedConfig }, null, 2));
      return;
    }
    const iconState = resolveIconMode(cfg.icons, cliIconOverride);
    const hasCustomRegUrl =
      cfg.registryUrl !== null &&
      cfg.registryUrl !== undefined &&
      !(typeof cfg.registryUrl === 'string' && !cfg.registryUrl.trim());
    const safeRegUrl = hasCustomRegUrl
      ? redactRegistryUrlForDisplay(cfg.registryUrl)
      : redactUrlForLog(DEFAULT_REGISTRY_URL);
    console.log(`\n${c.bold(c.cyan('Harness Manager Config'))}`);
    console.log(`  File:              ${c.gray(configPathText())}`);
    console.log(`  detectDesktopApps: ${cfg.detectDesktopApps ? c.green('on') : c.yellow('off')}`);
    const activeTheme = getTheme();
    console.log(
      `  theme:             ${c.cyan(activeTheme.id)} ${c.gray(`(${activeTheme.name})`)}${activeTheme.custom ? ` ${c.yellow('[custom]')}` : ''}`
    );
    console.log(`  themesDir:         ${c.gray(asciiVerbatim(cleanSingleLine(getThemesDir())))}`);
    console.log(`  noColor:           ${cfg.noColor ? c.green('on') : c.yellow('off')} ${c.gray('(No-Color Mode)')}`);
    console.log(`  oscProgress:       ${(cfg.oscProgress ?? true) ? c.green('on') : c.yellow('off')} ${c.gray('(Taskbar Progress (OSC 9;4))')}`);
    console.log(
      `  networkTimeout:    ${typeof cfg.networkTimeout === 'number' ? c.cyan(formatConfigTimeoutMs(cfg.networkTimeout)) : c.gray('auto (operation default)')}`
    );
    console.log(`  offlineMode:       ${cfg.offlineMode ? c.green('on') : c.yellow('off')} ${c.gray('(Block all outbound HTTP(S) network requests)')}`);
    console.log(`  useGithubToken:    ${(cfg.useGithubToken ?? true) ? c.green('on') : c.yellow('off')} ${c.gray('(Attach GITHUB_TOKEN/GH_TOKEN to api.github.com)')}`);
    console.log(`  mouse:             ${(cfg.mouse ?? true) ? c.green('on') : c.yellow('off')}`);
    console.log(`  keepLatestOld:     ${(cfg.keepLatestOldBackup ?? true) ? c.green('on') : c.yellow('off')}`);
    const lim = typeof cfg.discoverLimitPerCategory === 'number' ? cfg.discoverLimitPerCategory : 10;
    console.log(`  discoverLimit:     ${c.cyan(lim > 0 ? `${lim} per category` : 'all (unlimited)')}`);
    console.log(
      `  discoverCategoryBreakdown: ${(cfg.discoverCategoryBreakdown ?? true) ? c.green('on') : c.yellow('off')} ${c.gray('(Sub-category accordion/pills & group dividers)')}`
    );
    console.log(`  registryUrl:       ${c.gray(linkUrl(safeRegUrl))}`);
    console.log(
      `  icons:             ${c.cyan(cfg.icons || 'auto')} ${c.gray(`(active: ${iconState.mode} · ${iconState.detection.reason})`)}`
    );
    console.log(`  viewMode:          ${c.cyan(cfg.viewMode || 'simple')}`);
    console.log(`  density:           ${c.cyan(cfg.density || 'comfortable')}`);
    console.log(`  reducedMotion:     ${cfg.reducedMotion ? c.green('on') : c.yellow('off')}`);
    console.log(`  showWhatsNew:      ${(cfg.showWhatsNew ?? true) ? c.green('on') : c.yellow('off')}`);
    console.log(`  bugReportEnabled:  ${(cfg.bugReportEnabled ?? true) ? c.green('on') : c.yellow('off')}`);
    console.log(`  autoBackupEnabled: ${(cfg.autoBackupEnabled ?? true) ? c.green('on') : c.yellow('off')} ${c.gray(`(Automatic backups, at most every ${cfg.autoBackupIntervalHours ?? 24}h)`)}`);
    console.log(`  remoteControlEnabled: ${(cfg.remoteControlEnabled ?? true) ? c.green('on') : c.yellow('off')}`);
    console.log(`  activityLogEnabled:${(cfg.activityLogEnabled ?? true) ? c.green(' on') : c.yellow(' off')} ${c.gray('(Persist redacted activity log for `hm log`)')}`);
    console.log(`  autoSyncSkills: ${cfg.autoSyncSkills ? c.green('on') : c.yellow('off')} ${c.gray('(Relink strictly-older skill copies after a skill update)')}`);
    console.log(
      `  environmentId:     ${cfg.environmentId ? c.cyan(cfg.environmentId) : c.gray('not generated (run `hm config env-id regenerate`)')}`
    );
    console.log(`  shareEnvironmentId:${(cfg.shareEnvironmentId ?? true) ? c.green(' on') : c.yellow(' off')} ${c.gray('(Include Environment GUID in diagnostics & remote info)')}`);
    console.log(`  shareSystemInfo:   ${(cfg.shareSystemInfo ?? true) ? c.green('on') : c.yellow('off')} ${c.gray('(Include OS/Node/hardware/terminal info in diagnostics)')}`);
    console.log(`  lastSeenVersion:   ${cfg.lastSeenVersion ? c.cyan(cfg.lastSeenVersion) : c.gray('none')}`);
    const uiOverrides = [];
    if (cfg.ui?.inspectorMode) uiOverrides.push(`inspector=${cfg.ui.inspectorMode}`);
    if (typeof cfg.ui?.showRamChip === 'boolean') uiOverrides.push(`ramChip=${cfg.ui.showRamChip ? 'on' : 'off'}`);
    if (typeof cfg.ui?.showDoctorChip === 'boolean') uiOverrides.push(`doctorChip=${cfg.ui.showDoctorChip ? 'on' : 'off'}`);
    if (typeof cfg.ui?.showWslChip === 'boolean') uiOverrides.push(`wslChip=${cfg.ui.showWslChip ? 'on' : 'off'}`);
    if (typeof cfg.ui?.showThemeHint === 'boolean') uiOverrides.push(`themeHint=${cfg.ui.showThemeHint ? 'on' : 'off'}`);
    for (const tabId of ['discover', 'doctor', 'ecosystem']) {
      if (typeof cfg.ui?.tabs?.[tabId] === 'boolean') {
        uiOverrides.push(`tab.${tabId}=${cfg.ui.tabs[tabId] ? 'on' : 'off'}`);
      }
    }
    console.log(
      `  ui:                ${uiOverrides.length > 0 ? c.cyan(uiOverrides.join(', ')) : c.gray('preset defaults (no overrides)')}`
    );
    const pins = Object.entries(cfg.pinnedVersions || {});
    if (pins.length > 0) {
      console.log(`  pinnedVersions:    ${c.cyan(pins.map(([k, v]) => `${k}=${v}`).join(', '))}`);
    }
    const ignored = Array.isArray(cfg.ignoredHarnesses) ? cfg.ignoredHarnesses : [];
    if (ignored.length > 0) {
      console.log(`  ignoredHarnesses:  ${c.yellow(ignored.join(', '))}`);
    }
    const skillPins = Object.keys(cfg.pinnedSkillOverrides || {});
    console.log(
      `  pinnedSkillOverrides: ${skillPins.length > 0 ? c.cyan(skillPins.map((n) => cleanSingleLine(n)).join(', ')) : c.gray('(none)')}`
    );
    const overrideCount = Object.keys(cfg.updateOverrides || {}).length;
    if (overrideCount > 0) {
      console.log(`  updateOverrides:   ${c.cyan(`${overrideCount} configured`)}`);
    }
    if ((cfg.customHarnesses || []).length > 0) {
      console.log(`  customHarnesses:   ${c.cyan(cfg.customHarnesses.map((h) => h.id).join(', '))}`);
    }
    if (iconState.detection.installedFonts.length > 0) {
      console.log(`  nerdFontsFound:    ${c.gray(iconState.detection.installedFonts.join(', '))}`);
    }
    console.log(
      `\n  Examples: ${c.bold('hm config theme list')}  ·  ${c.bold('hm config ignore copilot on')}  ·  ${c.bold('hm config reset --yes')}  ·  ${c.bold('hm config purge --yes')}\n`
    );
    return;
  }

  if (key === 'theme' || key === 'themes') {
    const all = listThemes();
    const themesDir = getThemesDir();
    const warnings = getCustomThemeWarnings();
    if (!val || val === 'list') {
      const activeId = getTheme().id;
      if (flags.has('--json')) {
        console.log(
          JSON.stringify(
            {
              schemaVersion: JSON_SCHEMA_VERSION,
              activeTheme: activeId,
              themesDir,
              themes: all.map((t) => ({
                id: t.id,
                name: t.name,
                mode: t.mode,
                description: t.description,
                custom: Boolean(t.custom),
                ...(t.filePath ? { filePath: t.filePath } : {}),
              })),
              warnings,
            },
            null,
            2
          )
        );
        return;
      }
      const customCount = all.filter((t) => t.custom).length;
      const builtInCount = all.length - customCount;
      const countSummary =
        customCount > 0 ? `${all.length}: ${builtInCount} built-in, ${customCount} custom` : `${all.length}`;
      console.log(`\n${c.bold(c.cyan(`Available TUI Themes (${countSummary})`))}\n`);
      for (const t of all) {
        const mark = t.id === activeId ? c.green('●') : ' ';
        const customTag = t.custom ? ` ${c.yellow('[custom]')}` : '';
        console.log(
          `  ${mark} ${renderThemeSwatches(t)}  ${padRight(c.cyan(t.id), 22)} ${padRight(t.name, 22)} ${padRight(c.gray(t.mode), 6)} ${c.gray(t.description)}${customTag}`
        );
      }
      console.log(`\n  Custom themes dir: ${c.gray(asciiVerbatim(cleanSingleLine(themesDir)))}`);
      if (warnings.length > 0) {
        console.log(`\n  ${c.bold(c.yellow(`Custom theme warning(s) (${warnings.length}):`))}`);
        for (const w of warnings) {
          console.log(`    ${c.yellow('!')} ${c.gray(cleanSingleLine(w.file))}: ${cleanSingleLine(w.message)}`);
        }
      }
      console.log(`\n  Apply via ${c.bold('hm config theme <id>')} or press ${c.bold('[t]')} inside ${c.bold('hm')} for live preview.\n`);
      return;
    }
    const matched = all.find((t) => t.id === val.toLowerCase());
    if (!matched) {
      const safeVal = cleanSingleLine(val);
      reportConfigError(ctx, `Unknown theme "${safeVal}". Run \`hm config theme list\` to see all ${all.length} themes.`, 1);
      return;
    }
    const saved = persistConfigOrFail(ctx, { theme: matched.id }, `save theme "${matched.id}"`);
    if (!saved) return;
    setTheme(matched.id);
    if (flags.has('--json')) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            key: 'theme',
            value: matched.id,
            theme: { id: matched.id, name: matched.name, custom: Boolean(matched.custom) },
            path: saved.path || getConfigPath(),
          },
          null,
          2
        )
      );
      return;
    }
    const customTag = matched.custom ? ` ${c.yellow('[custom]')}` : '';
    logWrite(`Theme set to ${c.green(matched.name)} (${c.cyan(matched.id)})${customTag} ${renderThemeSwatches(matched)}`);
    return;
  }

  if (key === 'desktop' || key === 'detectdesktopapps') {
    if (!val) {
      throwMissingConfigArg('hm config desktop <on|off>', ['hm config desktop on', 'hm config desktop off'], 'Missing required value <on|off> for `hm config desktop`.');
    }
    if (val !== 'on' && val !== 'off' && val !== 'true' && val !== 'false') {
      reportConfigError(ctx, `Invalid desktop setting "${cleanSingleLine(val)}". Expected \`on\` or \`off\`.`, 2, {
        usage: 'hm config desktop <on|off>',
        examples: ['hm config desktop on', 'hm config desktop off'],
        hint: "Run 'hm config --help' for details.",
      });
    }
    const enabled = val === 'on' || val === 'true';
    const saved = persistConfigOrFail(ctx, { detectDesktopApps: enabled }, 'save desktop detection setting');
    if (!saved) return;
    if (flags.has('--json')) {
      console.log(JSON.stringify({ ok: true, key: 'detectDesktopApps', value: enabled, path: saved.path || getConfigPath() }, null, 2));
      return;
    }
    logWrite(
      `Desktop app detection is now ${enabled ? c.green('ON') : c.yellow('OFF')} (${c.gray(configPathText())}).`
    );
    return;
  }

  if (key === 'view' || key === 'viewmode') {
    if (!val) {
      throwMissingConfigArg('hm config view <simple|full>', ['hm config view simple', 'hm config view full'], 'Missing required value <simple|full> for `hm config view`.');
    }
    if (val !== 'simple' && val !== 'full') {
      reportConfigError(ctx, `Invalid view mode "${cleanSingleLine(val)}". Expected \`simple\` or \`full\`.`, 2, {
        usage: 'hm config view <simple|full>',
        examples: ['hm config view simple', 'hm config view full'],
        hint: "Run 'hm config --help' for details.",
      });
    }
    const saved = persistConfigOrFail(ctx, { viewMode: val }, 'save view mode');
    if (!saved) return;
    if (flags.has('--json')) {
      console.log(JSON.stringify({ ok: true, key: 'viewMode', value: val, path: saved.path || getConfigPath() }, null, 2));
      return;
    }
    logWrite(`TUI view mode set to ${c.cyan(val)} (${c.gray(configPathText())}).`);
    return;
  }

  if (key === 'density') {
    if (!val) {
      throwMissingConfigArg('hm config density <comfortable|compact>', ['hm config density comfortable', 'hm config density compact'], 'Missing required value <comfortable|compact> for `hm config density`.');
    }
    if (val !== 'comfortable' && val !== 'compact') {
      reportConfigError(ctx, `Invalid density "${cleanSingleLine(val)}". Expected \`comfortable\` or \`compact\`.`, 2, {
        usage: 'hm config density <comfortable|compact>',
        examples: ['hm config density comfortable', 'hm config density compact'],
        hint: "Run 'hm config --help' for details.",
      });
    }
    const saved = persistConfigOrFail(ctx, { density: val }, 'save density setting');
    if (!saved) return;
    if (flags.has('--json')) {
      console.log(JSON.stringify({ ok: true, key: 'density', value: val, path: saved.path || getConfigPath() }, null, 2));
      return;
    }
    logWrite(`Row density set to ${c.cyan(val)} (${c.gray(configPathText())}).`);
    return;
  }

  if (key === 'icons' || key === 'nerd' || key === 'nerdfont') {
    if (!val) {
      throwMissingConfigArg('hm config icons <auto|nerd|unicode|ascii>', ['hm config icons auto', 'hm config icons ascii'], 'Missing required value <auto|nerd|unicode|ascii> for `hm config icons`.');
    }
    const normalized = val === 'on' || val === 'true' ? 'nerd' : val === 'off' || val === 'false' ? 'unicode' : val;
    if (normalized !== 'auto' && normalized !== 'nerd' && normalized !== 'unicode' && normalized !== 'ascii') {
      reportConfigError(ctx, `Invalid icon mode "${cleanSingleLine(val)}". Expected \`auto\`, \`nerd\`, \`unicode\`, or \`ascii\`.`, 2, {
        usage: 'hm config icons <auto|nerd|unicode|ascii>',
        examples: ['hm config icons auto', 'hm config icons ascii'],
        hint: "Run 'hm config --help' for details.",
      });
    }
    const saved = persistConfigOrFail(ctx, { icons: normalized }, 'save icon mode');
    if (!saved) return;
    const resolved = resolveIconMode(normalized, null);
    if (flags.has('--json')) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            key: 'icons',
            value: normalized,
            active: resolved.mode,
            path: saved.path || getConfigPath(),
          },
          null,
          2
        )
      );
      return;
    }
    logWrite(
      `Icon mode set to ${c.cyan(normalized)} (active: ${c.green(resolved.mode)} — ${resolved.detection.reason}).`
    );
    return;
  }

  if (key === 'no-color' || key === 'nocolor') {
    if (!val) {
      throwMissingConfigArg(
        'hm config no-color <on|off>',
        ['hm config no-color on', 'hm config no-color off'],
        'Missing required value <on|off> for `hm config no-color`.'
      );
    }
    if (val !== 'on' && val !== 'off' && val !== 'true' && val !== 'false') {
      reportConfigError(ctx, `Invalid no-color setting "${cleanSingleLine(val)}". Expected \`on\` or \`off\`.`, 2, {
        usage: 'hm config no-color <on|off>',
        examples: ['hm config no-color on', 'hm config no-color off'],
        hint: "Run 'hm config --help' for details.",
      });
    }
    const enabled = val === 'on' || val === 'true';
    const saved = persistConfigOrFail(ctx, { noColor: enabled }, 'save no-color setting');
    if (!saved) return;
    setColorPolicy(
      resolveStreamColorPolicy({
        flags,
        env: process.env,
        stdout: process.stdout,
        stderr: process.stderr,
        configNoColor: enabled,
      })
    );
    if (flags.has('--json')) {
      console.log(JSON.stringify({ ok: true, key: 'noColor', value: enabled, path: saved.path || getConfigPath() }, null, 2));
      return;
    }
    logWrite(`No-Color Mode is now ${enabled ? c.green('ON') : c.yellow('OFF')} (${c.gray(configPathText())}).`);
    return;
  }

  if (key === 'color') {
    if (!val) {
      throwMissingConfigArg(
        'hm config color <auto|off>',
        ['hm config color auto', 'hm config color off'],
        'Missing required value <auto|off> for `hm config color`.'
      );
    }
    if (val !== 'auto' && val !== 'off') {
      reportConfigError(ctx, `Invalid color setting "${cleanSingleLine(val)}". Expected \`auto\` or \`off\`.`, 2, {
        usage: 'hm config color <auto|off>',
        examples: ['hm config color auto', 'hm config color off'],
        hint: "Run 'hm config --help' for details.",
      });
    }
    const noColor = val === 'off';
    const saved = persistConfigOrFail(ctx, { noColor }, 'save color setting');
    if (!saved) return;
    setColorPolicy(
      resolveStreamColorPolicy({
        flags,
        env: process.env,
        stdout: process.stdout,
        stderr: process.stderr,
        configNoColor: noColor,
      })
    );
    if (flags.has('--json')) {
      console.log(
        JSON.stringify({ ok: true, key: 'noColor', value: noColor, color: val, path: saved.path || getConfigPath() }, null, 2)
      );
      return;
    }
    logWrite(
      `Color output set to ${c.cyan(val)} (No-Color Mode: ${noColor ? c.green('ON') : c.yellow('OFF')}) (${c.gray(configPathText())}).`
    );
    return;
  }

  if (key === 'offline' || key === 'offlinemode' || key === 'offline-mode') {
    if (!val) {
      throwMissingConfigArg(
        'hm config offline <on|off>',
        ['hm config offline on', 'hm config offline off'],
        'Missing required value <on|off> for `hm config offline`.'
      );
    }
    if (val !== 'on' && val !== 'off' && val !== 'true' && val !== 'false') {
      reportConfigError(ctx, `Invalid offline setting "${cleanSingleLine(val)}". Expected \`on\` or \`off\`.`, 2, {
        usage: 'hm config offline <on|off>',
        examples: ['hm config offline on', 'hm config offline off'],
        hint: "Run 'hm config --help' for details.",
      });
    }
    const enabled = val === 'on' || val === 'true';
    const saved = persistConfigOrFail(ctx, { offlineMode: enabled }, 'save offline mode setting');
    if (!saved) return;
    setConfigOfflineMode(enabled);
    const offlineOv = getOfflineOverrideReason();
    if (flags.has('--json')) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            key: 'offlineMode',
            value: enabled,
            effective: offlineOv.locked ? offlineOv.enabled : enabled,
            ...(offlineOv.locked ? { overriddenBy: offlineOv.source } : {}),
            path: saved.path || getConfigPath(),
          },
          null,
          2
        )
      );
      return;
    }
    if (offlineOv.locked && offlineOv.enabled !== enabled) {
      logWrite(
        `Offline mode saved as ${enabled ? c.green('ON') : c.yellow('OFF')} (active this session: ${offlineOv.enabled ? c.green('ON') : c.yellow('OFF')} via ${c.cyan(offlineOv.source)}) (${c.gray(configPathText())}).`
      );
      return;
    }
    logWrite(`Offline mode is now ${enabled ? c.green('ON') : c.yellow('OFF')} (${c.gray(configPathText())}).`);
    return;
  }

  if (key === 'github-token' || key === 'usegithubtoken' || key === 'use-github-token' || key === 'githubtoken') {
    if (!val) {
      throwMissingConfigArg(
        'hm config github-token <on|off>',
        ['hm config github-token on', 'hm config github-token off'],
        'Missing required value <on|off> for `hm config github-token`.'
      );
    }
    if (val !== 'on' && val !== 'off' && val !== 'true' && val !== 'false') {
      reportConfigError(ctx, `Invalid github-token setting "${cleanSingleLine(val)}". Expected \`on\` or \`off\`.`, 2, {
        usage: 'hm config github-token <on|off>',
        examples: ['hm config github-token on', 'hm config github-token off'],
        hint: "Run 'hm config --help' for details.",
      });
    }
    const enabled = val === 'on' || val === 'true';
    const saved = persistConfigOrFail(ctx, { useGithubToken: enabled }, 'save GitHub token auth setting');
    if (!saved) return;
    setConfigUseGithubToken(enabled);
    const ghOv = getGithubAuthOverrideReason();
    if (flags.has('--json')) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            key: 'useGithubToken',
            value: enabled,
            effective: ghOv.locked ? ghOv.enabled : enabled,
            ...(ghOv.locked ? { overriddenBy: ghOv.source } : {}),
            path: saved.path || getConfigPath(),
          },
          null,
          2
        )
      );
      return;
    }
    if (ghOv.locked && ghOv.enabled !== enabled) {
      logWrite(
        `Sending ambient GITHUB_TOKEN/GH_TOKEN to api.github.com saved as ${enabled ? c.green('ON') : c.yellow('OFF')} (active this session: ${ghOv.enabled ? c.green('ON') : c.yellow('OFF')} via ${c.cyan(ghOv.source)}) (${c.gray(configPathText())}).`
      );
      return;
    }
    logWrite(
      `Sending ambient GITHUB_TOKEN/GH_TOKEN to api.github.com is now ${enabled ? c.green('ON') : c.yellow('OFF')} (${c.gray(configPathText())}).`
    );
    return;
  }

  if (key === 'osc-progress' || key === 'oscprogress') {
    if (!val) {
      throwMissingConfigArg(
        'hm config osc-progress <on|off>',
        ['hm config osc-progress on', 'hm config osc-progress off'],
        'Missing required value <on|off> for `hm config osc-progress`.'
      );
    }
    if (val !== 'on' && val !== 'off' && val !== 'true' && val !== 'false') {
      reportConfigError(ctx, `Invalid osc-progress setting "${cleanSingleLine(val)}". Expected \`on\` or \`off\`.`, 2, {
        usage: 'hm config osc-progress <on|off>',
        examples: ['hm config osc-progress on', 'hm config osc-progress off'],
        hint: "Run 'hm config --help' for details.",
      });
    }
    const enabled = val === 'on' || val === 'true';
    const saved = persistConfigOrFail(ctx, { oscProgress: enabled }, 'save osc-progress setting');
    if (!saved) return;
    setOscProgressEnabled(enabled);
    if (flags.has('--json')) {
      console.log(JSON.stringify({ ok: true, key: 'oscProgress', value: enabled, path: saved.path || getConfigPath() }, null, 2));
      return;
    }
    logWrite(`Taskbar Progress (OSC 9;4) is now ${enabled ? c.green('ON') : c.yellow('OFF')} (${c.gray(configPathText())}).`);
    return;
  }

  if (key === 'reduced-motion' || key === 'reducedmotion') {
    if (!val) {
      throwMissingConfigArg('hm config reduced-motion <on|off>', ['hm config reduced-motion on', 'hm config reduced-motion off'], 'Missing required value <on|off> for `hm config reduced-motion`.');
    }
    if (val !== 'on' && val !== 'off' && val !== 'true' && val !== 'false') {
      reportConfigError(ctx, `Invalid reduced-motion setting "${cleanSingleLine(val)}". Expected \`on\` or \`off\`.`, 2, {
        usage: 'hm config reduced-motion <on|off>',
        examples: ['hm config reduced-motion on', 'hm config reduced-motion off'],
        hint: "Run 'hm config --help' for details.",
      });
    }
    const enabled = val === 'on' || val === 'true';
    const saved = persistConfigOrFail(ctx, { reducedMotion: enabled }, 'save reduced motion setting');
    if (!saved) return;
    if (flags.has('--json')) {
      console.log(JSON.stringify({ ok: true, key: 'reducedMotion', value: enabled, path: saved.path || getConfigPath() }, null, 2));
      return;
    }
    logWrite(`Reduced motion is now ${enabled ? c.green('ON') : c.yellow('OFF')} (${c.gray(configPathText())}).`);
    return;
  }

  if (key === 'whats-new' || key === 'showwhatsnew') {
    if (!val) {
      throwMissingConfigArg('hm config whats-new <on|off>', ['hm config whats-new on', 'hm config whats-new off'], 'Missing required value <on|off> for `hm config whats-new`.');
    }
    if (val !== 'on' && val !== 'off' && val !== 'true' && val !== 'false') {
      reportConfigError(ctx, `Invalid whats-new setting "${cleanSingleLine(val)}". Expected \`on\` or \`off\`.`, 2, {
        usage: 'hm config whats-new <on|off>',
        examples: ['hm config whats-new on', 'hm config whats-new off'],
        hint: "Run 'hm config --help' for details.",
      });
    }
    const enabled = val === 'on' || val === 'true';
    const saved = persistConfigOrFail(ctx, { showWhatsNew: enabled }, 'save whats-new setting');
    if (!saved) return;
    if (flags.has('--json')) {
      console.log(JSON.stringify({ ok: true, key: 'showWhatsNew', value: enabled, path: saved.path || getConfigPath() }, null, 2));
      return;
    }
    logWrite(`What's New card on upgrades is now ${enabled ? c.green('ON') : c.yellow('OFF')} (${c.gray(configPathText())}).`);
    return;
  }

  if (key === 'bug-report' || key === 'bugreport' || key === 'bugreportenabled') {
    if (!val) {
      throwMissingConfigArg(
        'hm config bug-report <on|off>',
        ['hm config bug-report on', 'hm config bug-report off'],
        'Missing required value <on|off> for `hm config bug-report`.'
      );
    }
    if (val !== 'on' && val !== 'off' && val !== 'true' && val !== 'false') {
      reportConfigError(ctx, `Invalid bug-report setting "${cleanSingleLine(val)}". Expected \`on\` or \`off\`.`, 2, {
        usage: 'hm config bug-report <on|off>',
        examples: ['hm config bug-report on', 'hm config bug-report off'],
        hint: "Run 'hm config --help' for details.",
      });
    }
    const enabled = val === 'on' || val === 'true';
    const saved = persistConfigOrFail(ctx, { bugReportEnabled: enabled }, 'save bug-report setting');
    if (!saved) return;
    if (flags.has('--json')) {
      console.log(
        JSON.stringify({ ok: true, key: 'bugReportEnabled', value: enabled, path: saved.path || getConfigPath() }, null, 2)
      );
      return;
    }
    logWrite(
      `In-app bug reporting is now ${enabled ? c.green('ON') : c.yellow('OFF')} (${c.gray(configPathText())}).`
    );
    return;
  }

  if (key === 'auto-backup' || key === 'autobackup' || key === 'autobackupenabled') {
    const usage = 'hm config auto-backup <on|off|hours>';
    const examples = ['hm config auto-backup on', 'hm config auto-backup off', 'hm config auto-backup 12'];
    if (!val) {
      throwMissingConfigArg(usage, examples, 'Missing required value <on|off|hours> for `hm config auto-backup`.');
    }
    const hours = /^\d+$/.test(val) ? Number(val) : null;
    if (hours !== null && hours >= 1 && hours <= 8760) {
      const saved = persistConfigOrFail(ctx, { autoBackupIntervalHours: hours }, 'save auto-backup interval');
      if (!saved) return;
      if (flags.has('--json')) {
        console.log(
          JSON.stringify({ ok: true, key: 'autoBackupIntervalHours', value: hours, path: saved.path || getConfigPath() }, null, 2)
        );
        return;
      }
      logWrite(`Automatic backups now run at most every ${hours}h.`);
      return;
    }
    if (val !== 'on' && val !== 'off' && val !== 'true' && val !== 'false') {
      reportConfigError(ctx, `Invalid auto-backup setting "${cleanSingleLine(val)}". Expected \`on\`, \`off\`, or hours (1-8760).`, 2, {
        usage,
        examples,
        hint: "Run 'hm config --help' for details.",
      });
    }
    const enabled = val === 'on' || val === 'true';
    const saved = persistConfigOrFail(ctx, { autoBackupEnabled: enabled }, 'save auto-backup setting');
    if (!saved) return;
    if (flags.has('--json')) {
      console.log(
        JSON.stringify({ ok: true, key: 'autoBackupEnabled', value: enabled, path: saved.path || getConfigPath() }, null, 2)
      );
      return;
    }
    logWrite(
      `Automatic backups are now ${enabled ? c.green('ON') : c.yellow('OFF')} (${c.gray(cleanSingleLine(getConfigPath()))}).`
    );
    return;
  }

  if (key === 'remote-control' || key === 'remotecontrol' || key === 'remotecontrolenabled') {
    if (!val) {
      throwMissingConfigArg(
        'hm config remote-control <on|off>',
        ['hm config remote-control off', 'hm config remote-control on'],
        'Missing required value <on|off> for `hm config remote-control`.'
      );
    }
    if (val !== 'on' && val !== 'off' && val !== 'true' && val !== 'false') {
      reportConfigError(ctx, `Invalid remote-control setting "${cleanSingleLine(val)}". Expected \`on\` or \`off\`.`, 2, {
        usage: 'hm config remote-control <on|off>',
        examples: ['hm config remote-control off', 'hm config remote-control on'],
        hint: "Run 'hm config --help' for details.",
      });
    }
    const enabled = val === 'on' || val === 'true';
    const saved = persistConfigOrFail(ctx, { remoteControlEnabled: enabled }, 'save remote-control setting');
    if (!saved) return;
    if (flags.has('--json')) {
      console.log(
        JSON.stringify({ ok: true, key: 'remoteControlEnabled', value: enabled, path: saved.path || getConfigPath() }, null, 2)
      );
      return;
    }
    logWrite(`Remote control is now ${enabled ? c.green('ON') : c.yellow('OFF')} (${c.gray(configPathText())}).`);
    return;
  }

  if (key === 'auto-sync-skills' || key === 'autosyncskills') {
    if (!val) {
      throwMissingConfigArg(
        'hm config auto-sync-skills <on|off>',
        ['hm config auto-sync-skills on', 'hm config auto-sync-skills off'],
        'Missing required value <on|off> for `hm config auto-sync-skills`.'
      );
    }
    if (val !== 'on' && val !== 'off' && val !== 'true' && val !== 'false') {
      reportConfigError(ctx, `Invalid auto-sync-skills setting "${cleanSingleLine(val)}". Expected \`on\` or \`off\`.`, 2, {
        usage: 'hm config auto-sync-skills <on|off>',
        examples: ['hm config auto-sync-skills on', 'hm config auto-sync-skills off'],
        hint: "Run 'hm config --help' for details.",
      });
    }
    const enabled = val === 'on' || val === 'true';
    const saved = persistConfigOrFail(ctx, { autoSyncSkills: enabled }, 'save auto-sync-skills setting');
    if (!saved) return;
    if (flags.has('--json')) {
      console.log(
        JSON.stringify({ ok: true, key: 'autoSyncSkills', value: enabled, path: saved.path || getConfigPath() }, null, 2)
      );
      return;
    }
    console.log(
      `Skill auto-sync after updates is now ${enabled ? c.green('ON') : c.yellow('OFF')} (${c.gray(cleanSingleLine(getConfigPath()))}).`
    );
    return;
  }

  if (key === 'activity-log' || key === 'activitylog' || key === 'activitylogenabled') {
    if (!val) {
      throwMissingConfigArg(
        'hm config activity-log <on|off>',
        ['hm config activity-log on', 'hm config activity-log off'],
        'Missing required value <on|off> for `hm config activity-log`.'
      );
    }
    if (val !== 'on' && val !== 'off' && val !== 'true' && val !== 'false') {
      reportConfigError(ctx, `Invalid activity-log setting "${cleanSingleLine(val)}". Expected \`on\` or \`off\`.`, 2, {
        usage: 'hm config activity-log <on|off>',
        examples: ['hm config activity-log on', 'hm config activity-log off'],
        hint: "Run 'hm config --help' for details.",
      });
    }
    const enabled = val === 'on' || val === 'true';
    const saved = persistConfigOrFail(ctx, { activityLogEnabled: enabled }, 'save activity-log setting');
    if (!saved) return;
    if (flags.has('--json')) {
      console.log(
        JSON.stringify({ ok: true, key: 'activityLogEnabled', value: enabled, path: saved.path || getConfigPath() }, null, 2)
      );
      return;
    }
    console.log(
      `Persistent activity log is now ${enabled ? c.green('ON') : c.yellow('OFF')} (${c.gray(cleanSingleLine(getConfigPath()))}).`
    );
    if (!enabled) {
      console.log(c.gray('Existing entries are kept. Run `hm log --clear` to delete them.'));
    }
    return;
  }

  if (key === 'env-id' || key === 'envid' || key === 'environment-id' || key === 'environmentid') {
    const rawArg = positional[1] ? String(positional[1]).trim() : '';
    const lowerArg = rawArg.toLowerCase();
    if (!rawArg || lowerArg === 'show') {
      const curCfg = loadConfigReadOnly();
      const curId = curCfg.environmentId || null;
      if (flags.has('--json')) {
        console.log(JSON.stringify({ ok: true, key: 'environmentId', value: curId, path: getConfigPath() }, null, 2));
        return;
      }
      console.log(
        curId
          ? `Environment GUID: ${c.cyan(curId)} (${c.gray(configPathText())})`
          : `Environment GUID: ${c.gray('not yet generated')} (run ${c.cyan('hm config env-id regenerate')} to create one).`
      );
      return;
    }
    let nextId;
    if (lowerArg === 'regenerate' || lowerArg === 'reset' || lowerArg === 'new') {
      nextId = generateEnvironmentId();
    } else if (lowerArg === 'clear' || lowerArg === 'off' || lowerArg === 'none') {
      nextId = null;
    } else if (isValidEnvironmentId(rawArg)) {
      nextId = lowerArg;
    } else {
      reportConfigError(
        ctx,
        `Invalid env-id value "${cleanSingleLine(rawArg)}". Expected \`regenerate\`, \`clear\`, or a valid UUID.`,
        2,
        {
          usage: 'hm config env-id <show|regenerate|clear|uuid>',
          examples: ['hm config env-id show', 'hm config env-id regenerate', 'hm config env-id clear'],
          hint: "Run 'hm config --help' for details.",
        }
      );
    }
    const saved = persistConfigOrFail(ctx, { environmentId: nextId }, 'save environmentId setting');
    if (!saved) return;
    if (flags.has('--json')) {
      console.log(
        JSON.stringify({ ok: true, key: 'environmentId', value: nextId, path: saved.path || getConfigPath() }, null, 2)
      );
      return;
    }
    logWrite(
      nextId
        ? `Environment GUID set to ${c.cyan(nextId)} (${c.gray(configPathText())}).`
        : `Environment GUID cleared (${c.gray(configPathText())}).`
    );
    return;
  }

  if (key === 'share-env-id' || key === 'shareenvid' || key === 'share-environment-id' || key === 'shareenvironmentid') {
    if (!val) {
      throwMissingConfigArg(
        'hm config share-env-id <on|off>',
        ['hm config share-env-id on', 'hm config share-env-id off'],
        'Missing required value <on|off> for `hm config share-env-id`.'
      );
    }
    if (val !== 'on' && val !== 'off' && val !== 'true' && val !== 'false') {
      reportConfigError(ctx, `Invalid share-env-id setting "${cleanSingleLine(val)}". Expected \`on\` or \`off\`.`, 2, {
        usage: 'hm config share-env-id <on|off>',
        examples: ['hm config share-env-id on', 'hm config share-env-id off'],
        hint: "Run 'hm config --help' for details.",
      });
    }
    const enabled = val === 'on' || val === 'true';
    const saved = persistConfigOrFail(ctx, { shareEnvironmentId: enabled }, 'save shareEnvironmentId setting');
    if (!saved) return;
    if (flags.has('--json')) {
      console.log(
        JSON.stringify({ ok: true, key: 'shareEnvironmentId', value: enabled, path: saved.path || getConfigPath() }, null, 2)
      );
      return;
    }
    logWrite(
      `Sharing Environment GUID in diagnostics & remote info is now ${enabled ? c.green('ON') : c.yellow('OFF')} (${c.gray(configPathText())}).`
    );
    return;
  }

  if (key === 'system-info' || key === 'systeminfo' || key === 'share-system-info' || key === 'sharesysteminfo') {
    if (!val) {
      throwMissingConfigArg(
        'hm config system-info <on|off>',
        ['hm config system-info on', 'hm config system-info off'],
        'Missing required value <on|off> for `hm config system-info`.'
      );
    }
    if (val !== 'on' && val !== 'off' && val !== 'true' && val !== 'false') {
      reportConfigError(ctx, `Invalid system-info setting "${cleanSingleLine(val)}". Expected \`on\` or \`off\`.`, 2, {
        usage: 'hm config system-info <on|off>',
        examples: ['hm config system-info on', 'hm config system-info off'],
        hint: "Run 'hm config --help' for details.",
      });
    }
    const enabled = val === 'on' || val === 'true';
    const saved = persistConfigOrFail(ctx, { shareSystemInfo: enabled }, 'save shareSystemInfo setting');
    if (!saved) return;
    if (flags.has('--json')) {
      console.log(
        JSON.stringify({ ok: true, key: 'shareSystemInfo', value: enabled, path: saved.path || getConfigPath() }, null, 2)
      );
      return;
    }
    logWrite(
      `Extended OS/Node/system info in diagnostics is now ${enabled ? c.green('ON') : c.yellow('OFF')} (${c.gray(configPathText())}).`
    );
    return;
  }

  if (key === 'timeout' || key === 'network-timeout' || key === 'networktimeout') {
    const rawTimeoutArg = positional[1];
    if (!rawTimeoutArg || !rawTimeoutArg.trim()) {
      throwMissingConfigArg(
        'hm config timeout <ms|duration|auto|off>',
        ['hm config timeout 15000', 'hm config timeout 15s', 'hm config timeout auto'],
        'Missing required value <ms|duration|auto|off> for `hm config timeout`.'
      );
    }
    const parsedTimeout = parseConfigTimeoutArg(rawTimeoutArg);
    if (!parsedTimeout.ok) {
      reportConfigError(ctx, parsedTimeout.error, 2, {
        usage: 'hm config timeout <ms|duration|auto|off>',
        examples: ['hm config timeout 15000', 'hm config timeout 15s', 'hm config timeout auto'],
        hint: "Run 'hm config --help' for details.",
      });
    }
    const nextTimeout = parsedTimeout.value;
    const saved = persistConfigOrFail(ctx, { networkTimeout: nextTimeout }, 'save network timeout setting');
    if (!saved) return;
    setConfigNetworkTimeoutMs(nextTimeout);
    if (flags.has('--json')) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            key: 'networkTimeout',
            value: nextTimeout,
            path: saved.path || getConfigPath(),
          },
          null,
          2
        )
      );
      return;
    }
    logWrite(
      nextTimeout === null
        ? `Network timeout reset to ${c.cyan('auto (operation default)')} (${c.gray(configPathText())}).`
        : `Network timeout set to ${c.cyan(formatConfigTimeoutMs(nextTimeout))} (${c.gray(configPathText())}).`
    );
    return;
  }

  if (key === 'mouse') {
    if (!val) {
      throwMissingConfigArg('hm config mouse <on|off>', ['hm config mouse on', 'hm config mouse off'], 'Missing required value <on|off> for `hm config mouse`.');
    }
    if (val !== 'on' && val !== 'off' && val !== 'true' && val !== 'false') {
      reportConfigError(ctx, `Invalid mouse setting "${cleanSingleLine(val)}". Expected \`on\` or \`off\`.`, 2, {
        usage: 'hm config mouse <on|off>',
        examples: ['hm config mouse on', 'hm config mouse off'],
        hint: "Run 'hm config --help' for details.",
      });
    }
    const enabled = val === 'on' || val === 'true';
    const saved = persistConfigOrFail(ctx, { mouse: enabled }, 'save mouse setting');
    if (!saved) return;
    if (flags.has('--json')) {
      console.log(JSON.stringify({ ok: true, key: 'mouse', value: enabled, path: saved.path || getConfigPath() }, null, 2));
      return;
    }
    logWrite(
      `TUI mouse clicks & wheel scrolling are now ${enabled ? c.green('ON') : c.yellow('OFF')} (${c.gray(configPathText())}).`
    );
    return;
  }

  if (key === 'keep-backup' || key === 'keeplatestold' || key === 'keeplatestoldbackup') {
    if (!val) {
      throwMissingConfigArg('hm config keep-backup <on|off>', ['hm config keep-backup on', 'hm config keep-backup off'], 'Missing required value <on|off> for `hm config keep-backup`.');
    }
    if (val !== 'on' && val !== 'off' && val !== 'true' && val !== 'false') {
      reportConfigError(ctx, `Invalid keep-backup setting "${cleanSingleLine(val)}". Expected \`on\` or \`off\`.`, 2, {
        usage: 'hm config keep-backup <on|off>',
        examples: ['hm config keep-backup on', 'hm config keep-backup off'],
        hint: "Run 'hm config --help' for details.",
      });
    }
    const enabled = val === 'on' || val === 'true';
    const saved = persistConfigOrFail(ctx, { keepLatestOldBackup: enabled }, 'save backup retention setting');
    if (!saved) return;
    if (flags.has('--json')) {
      console.log(JSON.stringify({ ok: true, key: 'keepLatestOldBackup', value: enabled, path: saved.path || getConfigPath() }, null, 2));
      return;
    }
    logWrite(`Smart .old backup retention is now ${enabled ? c.green('ON') : c.yellow('OFF')}.`);
    return;
  }

  if (key === 'pin') {
    const rawId = typeof positional[1] === 'string' ? positional[1].trim() : '';
    const rawVer = typeof positional[2] === 'string' ? positional[2].trim() : '';
    if (!rawId || !rawVer) {
      throwMissingConfigArg(
        'hm config pin <harness-id> <version|off>',
        ['hm config pin claude 1.0.0', 'hm config pin claude off'],
        !rawId
          ? 'Missing required <harness-id> <version|off> for `hm config pin`.'
          : `Missing required <version|off> for \`hm config pin ${cleanSingleLine(rawId)}\`. Pass \`off\` to unpin.`
      );
    }
    if (/[\x00-\x1f\x7f]/.test(rawId) || /[\x00-\x1f\x7f]/.test(rawVer)) {
      reportConfigError(ctx, 'Pin harness ID and version must not contain control characters.', 2, {
        usage: 'hm config pin <harness-id> <version|off>',
        examples: ['hm config pin claude 1.0.0', 'hm config pin claude off'],
        hint: "Run 'hm config --help' for details.",
      });
    }
    const id = rawId.toLowerCase();
    if (id === '__proto__' || id === 'constructor' || id === 'prototype') {
      reportConfigError(ctx, `Invalid harness ID "${cleanSingleLine(id)}".`, 2, {
        usage: 'hm config pin <harness-id> <version|off>',
        examples: ['hm config pin claude 1.0.0', 'hm config pin claude off'],
        hint: "Run 'hm config --help' for details.",
      });
    }
    const ver = rawVer;
    const cfg = loadConfig();
    const pins = { ...cfg.pinnedVersions };
    if (ver.toLowerCase() === 'off' || ver.toLowerCase() === 'none') {
      delete pins[id];
      const saved = persistConfigOrFail(ctx, { pinnedVersions: pins }, `unpin "${cleanSingleLine(id)}"`);
      if (!saved) return;
      if (flags.has('--json')) {
        console.log(
          JSON.stringify(
            {
              ok: true,
              key: 'pinnedVersions',
              harnessId: id,
              value: null,
              pinnedVersions: saved.config?.pinnedVersions ?? pins,
              path: saved.path || getConfigPath(),
            },
            null,
            2
          )
        );
        return;
      }
      logWrite(`Unpinned ${c.cyan(cleanSingleLine(id))}.`);
    } else {
      pins[id] = ver;
      const saved = persistConfigOrFail(ctx, { pinnedVersions: pins }, `pin "${cleanSingleLine(id)}"`);
      if (!saved) return;
      const savedPins = saved.config?.pinnedVersions;
      const persistedVer =
        savedPins && typeof savedPins === 'object' && Object.hasOwn(savedPins, id) ? savedPins[id] : ver;
      if (flags.has('--json')) {
        console.log(
          JSON.stringify(
            {
              ok: true,
              key: 'pinnedVersions',
              harnessId: id,
              value: persistedVer,
              pinnedVersions: saved.config?.pinnedVersions ?? pins,
              path: saved.path || getConfigPath(),
            },
            null,
            2
          )
        );
        return;
      }
      logWrite(`Pinned ${c.cyan(cleanSingleLine(id))} to ${c.green(cleanSingleLine(persistedVer))} (will be skipped in \`hm update --all\`).`);
    }
    return;
  }

  if (key === 'ignore' || key === 'ignored') {
    const id = cleanSingleLine(val || '').toLowerCase();
    const mode = positional[2]?.toLowerCase();
    if (!id || !mode) {
      throwMissingConfigArg(
        'hm config ignore <harness-id> <on|off>',
        ['hm config ignore copilot on', 'hm config ignore copilot off'],
        'Missing required arguments <harness-id> <on|off> for `hm config ignore`.'
      );
    }
    if (mode !== 'on' && mode !== 'off' && mode !== 'true' && mode !== 'false') {
      reportConfigError(ctx, `Invalid ignore mode "${cleanSingleLine(mode)}". Expected \`on\` or \`off\`.`, 2, {
        usage: 'hm config ignore <harness-id> <on|off>',
        examples: ['hm config ignore copilot on', 'hm config ignore copilot off'],
        hint: "Run 'hm config --help' for details.",
      });
    }
    const cfg = loadConfig();
    const existing = Array.isArray(cfg.ignoredHarnesses)
      ? cfg.ignoredHarnesses
          .filter((x) => typeof x === 'string')
          .map((x) => x.trim().toLowerCase())
          .filter(Boolean)
      : [];
    const enable = mode === 'on' || mode === 'true';
    const next = enable
      ? [...new Set([...existing, id])]
      : existing.filter((x) => x !== id);
    const saved = persistConfigOrFail(ctx, { ignoredHarnesses: next }, `update ignoredHarnesses for "${id}"`);
    if (!saved) return;
    if (flags.has('--json')) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            key: 'ignoredHarnesses',
            harnessId: id,
            ignored: enable,
            ignoredHarnesses: next,
            path: saved.path || getConfigPath(),
          },
          null,
          2
        )
      );
      return;
    }
    logWrite(
      enable
        ? `Ignored ${c.cyan(id)} (will be skipped in \`hm update --all\`).`
        : `Removed ${c.cyan(id)} from ignored harnesses.`
    );
    return;
  }

  if (key === 'pinned-skill-overrides' || key === 'skill-pins') {
    const usage = 'hm config pinned-skill-overrides [clear|remove <skill>]';
    const examples = ['hm config pinned-skill-overrides', 'hm config pinned-skill-overrides remove pdf', 'hm config skill-pins clear'];
    const cfg = loadConfig();
    const current = cfg.pinnedSkillOverrides || {};
    if (!val) {
      if (flags.has('--json')) {
        console.log(JSON.stringify({ ok: true, key: 'pinnedSkillOverrides', pinnedSkillOverrides: current, path: getConfigPath() }, null, 2));
        return;
      }
      const entries = Object.entries(current);
      if (entries.length === 0) {
        console.log(`No pinned skill overrides. ${c.gray('(Pin one from TUI Doctor > Resolve Skill Drift > [K] Keep separate.)')}`);
        return;
      }
      for (const [name, pin] of entries) {
        const scopes = pin.scopes.length > 0 ? pin.scopes.join(', ') : 'all scopes';
        const ver = pin.canonicalVersion ? `canonical ${pin.canonicalVersion}` : 'canonical version unknown';
        console.log(`  ${c.cyan(cleanSingleLine(name))}  ${cleanSingleLine(scopes)}  ${c.gray(cleanSingleLine(ver))}`);
      }
      return;
    }
    let next;
    let skill = null;
    if (val === 'clear') {
      next = {};
    } else if (val === 'remove') {
      skill = cleanSingleLine(positional[2] || '').trim().toLowerCase();
      if (!skill) {
        throwMissingConfigArg(usage, examples, 'Missing required <skill> for `hm config pinned-skill-overrides remove`.');
      }
      if (!Object.hasOwn(current, skill)) {
        throw new CliError(`No pinned skill override for "${skill}".`, {
          exitCode: 1,
          code: 'NOT_FOUND',
          hint: "Run 'hm config pinned-skill-overrides' to list pins.",
        });
      }
      next = Object.fromEntries(Object.entries(current).filter(([name]) => name !== skill));
    } else {
      reportConfigError(ctx, `Invalid pinned-skill-overrides action "${cleanSingleLine(val)}". Expected \`clear\` or \`remove <skill>\`.`, 2, {
        usage,
        examples,
        hint: "Run 'hm config --help' for details.",
      });
    }
    const saved = persistConfigOrFail(ctx, { pinnedSkillOverrides: next }, 'update pinnedSkillOverrides');
    if (!saved) return;
    if (flags.has('--json')) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            key: 'pinnedSkillOverrides',
            action: skill ? 'remove' : 'clear',
            ...(skill ? { skill } : {}),
            pinnedSkillOverrides: saved.config?.pinnedSkillOverrides ?? next,
            path: saved.path || getConfigPath(),
          },
          null,
          2
        )
      );
      return;
    }
    logWrite(skill ? `Removed pinned skill override for ${c.cyan(skill)}.` : 'Cleared all pinned skill overrides.');
    return;
  }

  if (key === 'registry' || key === 'registryurl') {
    if (!val) {
      throwMissingConfigArg(
        'hm config registry <https://...|default|off>',
        ['hm config registry https://example.com/registry.json', 'hm config registry default'],
        'Missing required <https://...|default|off> for `hm config registry`. Pass `default` or `off` to reset.'
      );
    }
    if (val === 'default' || val === 'reset' || val === 'off') {
      const saved = persistConfigOrFail(ctx, { registryUrl: null }, 'reset registry URL');
      if (!saved) return;
      if (flags.has('--json')) {
        console.log(
          JSON.stringify(
            {
              ok: true,
              key: 'registryUrl',
              value: null,
              defaultUrl: DEFAULT_REGISTRY_URL,
              path: saved.path || getConfigPath(),
            },
            null,
            2
          )
        );
        return;
      }
      logWrite(`Discover registry URL reset to default (${c.gray(linkUrl(DEFAULT_REGISTRY_URL))}).`);
      return;
    }
    let parsedUrl;
    try {
      parsedUrl = new URL(positional[1]);
      if (parsedUrl.protocol !== 'https:') throw new Error('must use https://');
    } catch {
      reportConfigError(ctx, 'Usage: hm config registry <https://...|default>', 2);
    }
    const saved = persistConfigOrFail(ctx, { registryUrl: parsedUrl.toString() }, 'save registry URL');
    if (!saved) return;
    const safeRegUrl = redactUrlForLog(parsedUrl.toString());
    if (flags.has('--json')) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            key: 'registryUrl',
            value: safeRegUrl,
            path: saved.path || getConfigPath(),
          },
          null,
          2
        )
      );
      return;
    }
    logWrite(`Discover registry URL set to ${c.cyan(linkUrl(safeRegUrl))}.`);
    return;
  }

  if (key === 'discover-limit' || key === 'discoverlimit' || key === 'discoverlimitpercategory' || key === 'limit') {
    if (!val) {
      throwMissingConfigArg(
        'hm config discover-limit <1..100|all>',
        ['hm config discover-limit 10', 'hm config discover-limit all'],
        'Missing required limit <1..100|all> for `hm config discover-limit`.'
      );
    }
    if (val === 'all' || val === '0' || val === 'off' || val === 'none') {
      const saved = persistConfigOrFail(ctx, { discoverLimitPerCategory: 0 }, 'save discover limit');
      if (!saved) return;
      if (flags.has('--json')) {
        console.log(
          JSON.stringify(
            {
              ok: true,
              key: 'discoverLimitPerCategory',
              value: 0,
              path: saved.path || getConfigPath(),
            },
            null,
            2
          )
        );
        return;
      }
      logWrite(`Discover per-category limit set to ${c.cyan('all (unlimited)')}.`);
      return;
    }
    const n = Number(val);
    if (!Number.isInteger(n) || n < 1 || n > 100) {
      reportConfigError(ctx, 'Usage: hm config discover-limit <1..100|all>', 2);
      return;
    }
    const saved = persistConfigOrFail(ctx, { discoverLimitPerCategory: n }, 'save discover limit');
    if (!saved) return;
    if (flags.has('--json')) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            key: 'discoverLimitPerCategory',
            value: n,
            path: saved.path || getConfigPath(),
          },
          null,
          2
        )
      );
      return;
    }
    logWrite(`Discover per-category limit set to ${c.cyan(`${n} per category`)}.`);
    return;
  }

  if (
    key === 'discover-categories' ||
    key === 'discovercategories' ||
    key === 'discover-category-breakdown' ||
    key === 'discovercategorybreakdown'
  ) {
    if (!val) {
      throwMissingConfigArg(
        'hm config discover-categories <on|off>',
        ['hm config discover-categories on', 'hm config discover-categories off'],
        'Missing required value <on|off> for `hm config discover-categories`.'
      );
    }
    if (val !== 'on' && val !== 'off' && val !== 'true' && val !== 'false') {
      reportConfigError(ctx, `Invalid discover-categories setting "${cleanSingleLine(val)}". Expected \`on\` or \`off\`.`, 2, {
        usage: 'hm config discover-categories <on|off>',
        examples: ['hm config discover-categories on', 'hm config discover-categories off'],
        hint: "Run 'hm config --help' for details.",
      });
    }
    const enabled = val === 'on' || val === 'true';
    const saved = persistConfigOrFail(ctx, { discoverCategoryBreakdown: enabled }, 'save discover category breakdown setting');
    if (!saved) return;
    if (flags.has('--json')) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            key: 'discoverCategoryBreakdown',
            value: enabled,
            path: saved.path || getConfigPath(),
          },
          null,
          2
        )
      );
      return;
    }
    console.log(`Discover sub-category breakdown is now ${enabled ? c.green('ON') : c.yellow('OFF')}.`);
    return;
  }

  if (key === 'reset') {
    const autoYes = flags.has('--yes') || flags.has('-y');
    const noInputFlag = Boolean(ctx.noInput || flags.has('--no-input'));
    const cfgPath = getConfigPath();
    if (!autoYes) {
      if (flags.has('--json') || !canPromptInteractively(ctx)) {
        throw new CliError(
          `${noInputFlag ? 'Interactive input disabled (`--no-input`).' : 'Non-interactive/CI terminal detected.'} Refusing to run \`hm config reset\` without confirmation.`,
          {
            exitCode: 2,
            code: noInputFlag ? 'INTERACTION_DISABLED' : 'CONFIRMATION_REQUIRED',
            hint: "Pass --yes (-y) to confirm non-interactively (e.g. 'hm config reset --yes').",
          }
        );
      }
      const confirmed = await promptConfirm(`Reset configuration (${asciiVerbatim(cleanSingleLine(cfgPath))}) to defaults? [y/N]: `, {
        input: ctx?.stdin || process.stdin,
        output: ctx?.stderr || process.stderr,
        signal: ctx?.signal || null,
      });
      if (!confirmed) {
        recordConfigActivity('cancelled', [], null, 'reset');
        logWrite(c.gray('Cancelled.'));
        return;
      }
    }
    let backupId = null;
    const resetBackupTarget = resolveExistingConfigFile(cfgPath);
    if (resetBackupTarget) {
      const { createPreMutationBackup } = await import('../backup.js');
      const snap = createPreMutationBackup('config-reset', [resetBackupTarget], {
        note: 'Automatic backup before hm config reset',
        // Fail before publishing (or pruning for) a snapshot that lacks the file being reset.
        requiredPaths: [resetBackupTarget],
        fileTargets: [resetBackupTarget],
      });
      if (snap?.ok && snap.snapshot?.entries?.some((e) => e.kind === 'file')) {
        backupId = snap.snapshot.id;
      } else if (!flags.has('--force') && !flags.has('-f')) {
        recordConfigActivity('failed', [], 'pre-mutation backup failed', 'reset');
        const reason = cleanSingleLine(snap?.error || 'config.json was not captured');
        throw new CliError(`Aborting config reset: pre-mutation backup failed (${reason}).`, {
          exitCode: 1,
          code: 'PRE_BACKUP_FAILED',
          hint: 'Fix the backup store, or pass --force (-f) to continue without a backup.',
        });
      }
    }
    const res = replaceConfigSafe({ ...DEFAULT_CONFIG, lastSeenVersion: getAppVersion() });
    recordConfigActivity(res.ok ? 'ok' : 'failed', [], res.ok ? null : res.error, 'reset');
    if (!res.ok) {
      reportConfigWriteFailure(ctx, res, 'reset configuration', cfgPath);
      return;
    }
    setColorPolicy(
      resolveStreamColorPolicy({
        flags,
        env: process.env,
        stdout: process.stdout,
        stderr: process.stderr,
        configNoColor: DEFAULT_CONFIG.noColor === true,
      })
    );
    setOscProgressEnabled(DEFAULT_CONFIG.oscProgress !== false);
    setConfigNetworkTimeoutMs(DEFAULT_CONFIG.networkTimeout ?? null);
    setConfigOfflineMode(Boolean(DEFAULT_CONFIG.offlineMode));
    setConfigUseGithubToken(DEFAULT_CONFIG.useGithubToken !== false);
    const writtenPath = res.path || cfgPath;
    if (flags.has('--json')) {
      console.log(JSON.stringify({ schemaVersion: JSON_SCHEMA_VERSION, ok: true, path: writtenPath, config: res.config, ...(backupId ? { backupId } : {}) }, null, 2));
      return;
    }
    if (backupId && !quiet) {
      console.error(cErr.gray(`Backup saved: ${backupId}`));
    }
    logWrite(c.green(`Configuration reset to defaults (${c.gray(writtenPath)}).`));
    return;
  }

  if (key === 'purge') {
    const CONFIG_OWNED_FILES = ['config.json', 'inventory-cache.json', ACTIVITY_LOG_FILENAME, `${ACTIVITY_LOG_FILENAME}.lock`];
    const CONFIG_OWNED_DIRS = ['themes'];
    const CACHE_OWNED_FILES = ['version-cache.json', 'self-update-cache.json', 'wsl-cache.json', 'registry-cache.json', 'node-lts.json'];
    const CACHE_OWNED_DIRS = ['registry-cache'];

    const planByKey = new Map();
    const addPurgeOwner = (rawDir, files, dirs) => {
      if (!rawDir) return;
      const resolved = path.resolve(rawDir);
      const normKey = (IS_WIN ? resolved.toLowerCase() : resolved).replace(/[\\/]+$/, '');
      if (!planByKey.has(normKey)) {
        planByKey.set(normKey, { dir: resolved, files: new Set(), dirs: new Set() });
      }
      const entry = planByKey.get(normKey);
      for (const f of files) entry.files.add(f);
      for (const d of dirs) entry.dirs.add(d);
    };
    const addExistingLegacyPurgeOwner = (rawDir, files, dirs) => {
      if (!rawDir) return;
      try {
        const st = fs.lstatSync(rawDir);
        if (!st.isSymbolicLink() && st.isDirectory()) {
          addPurgeOwner(rawDir, files, dirs);
        }
      } catch {}
    };
    addPurgeOwner(getConfigDir(), CONFIG_OWNED_FILES, CONFIG_OWNED_DIRS);
    if (process.env.HM_CONFIG_DIR && process.env.HM_CONFIG_DIR.trim()) {
      addPurgeOwner(path.dirname(getConfigPath()), [...CONFIG_OWNED_FILES, 'version-cache.json'], CONFIG_OWNED_DIRS);
    }
    const cacheDir = getCacheDir();
    const skipped = [];
    // An HM_CACHE_DIR that is not an hm-owned directory is left alone; it must not block the rest of the purge.
    if (process.env.HM_CACHE_DIR?.trim() && !isSafePurgeDir(cacheDir)) {
      const reason = `not an hm-owned directory (must be a non-symlink directory named "${APP_DIR_NAME}" or "${LEGACY_APP_DIR_NAME}", never home/root)`;
      skipped.push({ path: cacheDir, reason });
      console.error(`Skipping HM_CACHE_DIR "${asciiVerbatim(cleanSingleLine(cacheDir))}": ${reason}.`);
    } else {
      addPurgeOwner(cacheDir, CACHE_OWNED_FILES, CACHE_OWNED_DIRS);
    }
    // With HM_CACHE_DIR set, caches written before the override still sit in the default directory.
    addExistingLegacyPurgeOwner(getDefaultCacheDir(), CACHE_OWNED_FILES, CACHE_OWNED_DIRS);
    addExistingLegacyPurgeOwner(getLegacyConfigDir(), CONFIG_OWNED_FILES, CONFIG_OWNED_DIRS);
    addExistingLegacyPurgeOwner(getLegacyCacheDir(), CACHE_OWNED_FILES, CACHE_OWNED_DIRS);
    const purgePlans = Array.from(planByKey.values());
    const targetDirs = purgePlans.map((p) => p.dir);

    for (const dir of targetDirs) {
      if (!isSafePurgeDir(dir)) {
        throw new CliError(
          `Refusing to purge unsafe directory "${asciiVerbatim(cleanSingleLine(dir))}" (must be a non-symlink directory ending in "${APP_DIR_NAME}" or "${LEGACY_APP_DIR_NAME}" and never home/root).`,
          { exitCode: 1, code: 'UNSAFE_PATH' }
        );
      }
    }

    const { isSameOrAncestorPath } = await import('../local-data.js');
    const protectedBackupDir =
      process.env.HM_BACKUP_DIR && process.env.HM_BACKUP_DIR.trim()
        ? path.resolve(process.env.HM_BACKUP_DIR.trim())
        : path.join(path.dirname(getConfigPath()), 'backups');
    for (const plan of purgePlans) {
      for (const subDir of plan.dirs) {
        const candidateDir = path.join(plan.dir, subDir);
        if (isSameOrAncestorPath(candidateDir, protectedBackupDir)) {
          throw new CliError(
            `Refusing to purge "${asciiVerbatim(cleanSingleLine(candidateDir))}" because it overlaps protected backup directory "${asciiVerbatim(cleanSingleLine(protectedBackupDir))}".`,
            { exitCode: 1, code: 'UNSAFE_PATH' }
          );
        }
      }
    }

    const autoYes = flags.has('--yes') || flags.has('-y');
    const noInputFlag = Boolean(ctx.noInput || flags.has('--no-input'));
    if (!autoYes) {
      if (flags.has('--json') || !canPromptInteractively(ctx)) {
        throw new CliError(
          `${noInputFlag ? 'Interactive input disabled (`--no-input`).' : 'Non-interactive/CI terminal detected.'} Refusing to run \`hm config purge\` without confirmation.`,
          {
            exitCode: 2,
            code: noInputFlag ? 'INTERACTION_DISABLED' : 'CONFIRMATION_REQUIRED',
            hint: "Pass --yes (-y) to confirm non-interactively (e.g. 'hm config purge --yes').",
          }
        );
      }
      console.error(`\n${cErr.bold(cErr.yellow('Config & cache directories to purge (hm-owned files only):'))}`);
      for (const dir of targetDirs) {
        // Resolved targets (XDG_CONFIG_HOME, LOCALAPPDATA, legacy dirs) are user data: show the exact
        // directory before confirmation, also in `--ascii` mode (#331).
        console.error(`  ${cErr.gray(asciiVerbatim(cleanSingleLine(dir)))}${fs.existsSync(dir) ? '' : cErr.gray(' (not present)')}`);
      }
      console.error('');
      const confirmed = await promptConfirm(
        'Permanently delete hm-owned config & cache files inside these directories? [y/N]: ',
        {
          input: ctx?.stdin || process.stdin,
          output: ctx?.stderr || process.stderr,
          signal: ctx?.signal || null,
        }
      );
      if (!confirmed) {
        recordConfigActivity('cancelled', [], null, 'purge');
        logWrite(c.gray('Cancelled.'));
        return;
      }
    }

    // Snapshot hm-owned non-cache config files & custom themes before purging.
    // Store in canonical getConfigDir() (or active HM_CONFIG_DIR when identical) so separate
    // HM_CONFIG_DIR directories still empty cleanly while backups/ survives safely, and report
    // the exact backup store location when HM_CONFIG_DIR differs (Finding #17).
    let backupId = null;
    let backupStoreDir = null;
    let backupConfigDir = null;
    let usedSeparateBackupStore = false;
    const prePurgeTargets = [];
    // `lstat`, not `exists`: a dangling link is still removed, so it still needs a record.
    const isPresent = (p) => {
      try {
        fs.lstatSync(p);
        return true;
      } catch (err) {
        return err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR';
      }
    };
    for (const plan of purgePlans) {
      if (plan.files.has('config.json')) {
        const cfgFile = path.join(plan.dir, 'config.json');
        if (isPresent(cfgFile)) prePurgeTargets.push(cfgFile);
      }
      if (plan.dirs.has('themes')) {
        const themesPath = path.join(plan.dir, 'themes');
        if (isPresent(themesPath)) prePurgeTargets.push(themesPath);
      }
    }
    // A symlink is backed up as a link. When its target is purged too, capture the target's bytes.
    const { purgeLinkTargets } = await import('../auto-backup.js');
    const forcePurge = flags.has('--force') || flags.has('-f');
    const linked = purgeLinkTargets(purgePlans, prePurgeTargets);
    if (linked.error && !forcePurge) {
      throw new CliError(`Aborting purge: ${cleanSingleLine(linked.error)}`, {
        exitCode: 1,
        code: 'PRE_BACKUP_FAILED',
        hint: 'Remove the link, or pass --force (-f) to purge without backing it up.',
      });
    }
    // First, because capture keeps one entry per physical file and the bytes matter more.
    prePurgeTargets.unshift(...linked.targets);
    if (prePurgeTargets.length > 0) {
      const { createPreMutationBackup, getBackupStoreDir } = await import('../backup.js');
      const canonicalCfgDir = path.resolve(getConfigDir());
      const customCfgDir =
        process.env.HM_CONFIG_DIR && process.env.HM_CONFIG_DIR.trim()
          ? path.resolve(process.env.HM_CONFIG_DIR.trim())
          : null;
      const envBackupDir =
        process.env.HM_BACKUP_DIR && process.env.HM_BACKUP_DIR.trim()
          ? path.resolve(process.env.HM_BACKUP_DIR.trim())
          : null;
      const isInsidePurgeTarget = (candidatePath) => {
        const candNorm = normalizeFsPath(candidatePath);
        return targetDirs.some((d) => {
          const dNorm = normalizeFsPath(d);
          return candNorm === dNorm || candNorm.startsWith(dNorm + path.sep);
        });
      };
      const defaultStoreDir = path.resolve(getBackupStoreDir());
      // Honor HM_BACKUP_DIR when it lies outside purge targets; otherwise fall back to canonical config store (Round 3 M8)
      const honorEnvBackupDir = Boolean(envBackupDir && !isInsidePurgeTarget(envBackupDir));
      const snapOpts = honorEnvBackupDir
        ? {
            backupDir: envBackupDir,
            extraAllowedRoots: targetDirs,
            note: 'Automatic backup before hm config purge',
          }
        : {
            configDir: canonicalCfgDir,
            extraAllowedRoots: targetDirs,
            note: 'Automatic backup before hm config purge',
          };
      const snap = createPreMutationBackup('config-purge', prePurgeTargets, {
        ...snapOpts,
        requireComplete: !forcePurge,
        // A linked config.json is a dotfiles setup: purge reports the unlink and leaves its target.
        droppableLinks: purgePlans
          .map((plan) => path.resolve(plan.dir, 'config.json'))
          .filter((p) => fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()),
      });
      if ((!snap?.ok || !snap.snapshot) && !forcePurge) {
        const lockMsg = cleanSingleLine(snap?.error || 'Backup store is locked; refusing to purge without a safety backup.');
        throw new CliError(`Aborting purge: ${lockMsg}`, {
          exitCode: 1,
          code: snap?.code === 'ELOCKED' ? 'ELOCKED' : 'PRE_BACKUP_FAILED',
          hint: 'Fix the backup store, or pass --force to purge without a backup.',
          details: {
            removed: [],
            unlinkedSymlinks: [],
            missing: [],
            errors: [{ path: canonicalCfgDir, error: lockMsg }],
            ...(skipped.length ? { skipped } : {}),
          },
        });
      }
      if (snap?.ok && snap.snapshot?.entries?.length > 0) {
        backupId = snap.snapshot.id;
        backupStoreDir = snap.storeDir ? path.resolve(snap.storeDir) : null;
        backupConfigDir = honorEnvBackupDir ? null : canonicalCfgDir;
        usedSeparateBackupStore = Boolean(
          (backupStoreDir && normalizeFsPath(backupStoreDir) !== normalizeFsPath(defaultStoreDir)) ||
            (!honorEnvBackupDir && customCfgDir && normalizeFsPath(customCfgDir) !== normalizeFsPath(canonicalCfgDir))
        );
      }
    }

    const { withCacheWipeLock, writeCacheWipeMarker } = await import('../fs-safe.js');
    const removed = [];
    const unlinkedSymlinks = [];
    const missing = [];
    const errors = [];
    for (const plan of purgePlans) {
      const dir = plan.dir;
      // Serialize purge against concurrent cache writers using external per-directory locking
      // and wipe-epoch storage. Check target existence AFTER acquiring the lock so a concurrent
      // first refresh that creates `dir` before lock acquisition still gets purged cleanly.
      withCacheWipeLock(
        dir,
        () => {
          let dirStat;
          try {
            dirStat = fs.lstatSync(dir);
          } catch (err) {
            if (err?.code === 'ENOENT') {
              missing.push(dir);
              if (!writeCacheWipeMarker(dir)) {
                errors.push({ path: dir, error: 'Failed to publish cache wipe epoch marker after purge' });
              }
              return;
            }
            errors.push({ path: dir, error: err?.message || String(err) });
            return;
          }
          if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
            errors.push({ path: dir, error: 'Refused non-directory or symlink purge target' });
            return;
          }

          for (const fileName of plan.files) {
            const entryPath = path.join(dir, fileName);
            try {
              const st = fs.lstatSync(entryPath);
              if ((fileName === 'config.json' || fileName === 'inventory-cache.json') && st.isSymbolicLink()) {
                // Unlink only the symlink entry itself; never follow or delete the symlink target.
                fs.unlinkSync(entryPath);
                unlinkedSymlinks.push({ path: entryPath, targetUntouched: true });
              } else if (!st.isSymbolicLink() && st.isFile()) {
                fs.unlinkSync(entryPath);
                removed.push(entryPath);
              }
            } catch (err) {
              if (err?.code !== 'ENOENT') {
                errors.push({ path: entryPath, error: err?.message || String(err) });
              }
            }
          }

          for (const subDirName of plan.dirs) {
            const subPath = path.join(dir, subDirName);
            try {
              const st = fs.lstatSync(subPath);
              if (!st.isSymbolicLink() && st.isDirectory()) {
                fs.rmSync(subPath, { recursive: true, force: true });
                removed.push(subPath);
              }
            } catch (err) {
              if (err?.code !== 'ENOENT') {
                errors.push({ path: subPath, error: err?.message || String(err) });
              }
            }
          }

          // Advance the external wipe epoch marker before releasing the lock so any concurrent
          // in-flight refresh (even one that started before `dir` existed) skips recreating caches.
          if (!writeCacheWipeMarker(dir)) {
            errors.push({ path: dir, error: 'Failed to publish cache wipe epoch marker after purge' });
          }

          // Only remove the parent harness-mgr / harness-manager directory if it is completely empty
          // (atomic non-recursive rmdirSync; any unrelated or newly-added file prevents removal).
          try {
            fs.rmdirSync(dir);
            removed.push(dir);
          } catch (err) {
            if (err?.code !== 'ENOENT' && err?.code !== 'ENOTEMPTY' && err?.code !== 'EEXIST') {
              errors.push({ path: dir, error: err?.message || String(err) });
            }
          }
        },
        {
          onBusy: (reason) => {
            errors.push({
              path: dir,
              error: reason || 'Directory is locked by another hm process; retry purge',
            });
          },
          onError: (reason) => {
            errors.push({
              path: dir,
              error: reason || 'Unable to lock purge directory safely',
            });
          },
        }
      );
    }

    if (flags.has('--json')) {
      console.log(
        JSON.stringify(
          {
            schemaVersion: JSON_SCHEMA_VERSION,
            ok: errors.length === 0,
            removed,
            unlinkedSymlinks,
            missing,
            errors,
            ...(skipped.length ? { skipped } : {}),
            ...(backupId
              ? {
                  backupId,
                  ...(backupStoreDir ? { backupStoreDir } : {}),
                  ...(usedSeparateBackupStore && backupConfigDir ? { backupConfigDir } : {}),
                }
              : {}),
          },
          null,
          2
        )
      );
      process.exitCode = errors.length === 0 ? 0 : 1;
      return;
    }

    if (backupId) {
      if (usedSeparateBackupStore && backupStoreDir) {
        console.error(
          cErr.gray(
            `Backup saved: ${backupId} (store: ${asciiVerbatim(cleanSingleLine(backupStoreDir))}; inspect or restore with HM_BACKUP_DIR="${asciiVerbatim(cleanSingleLine(backupStoreDir))}")`
          )
        );
      } else if (usedSeparateBackupStore && backupConfigDir) {
        const fallbackStore = path.join(backupConfigDir, 'backups');
        console.error(
          cErr.gray(
            `Backup saved: ${backupId} (store: ${asciiVerbatim(cleanSingleLine(fallbackStore))}; inspect or restore with HM_BACKUP_DIR="${asciiVerbatim(cleanSingleLine(fallbackStore))}")`
          )
        );
      } else {
        console.error(cErr.gray(`Backup saved: ${backupId}`));
      }
    }
    for (const item of removed) {
      logWrite(c.green(`Removed ${asciiVerbatim(cleanSingleLine(item))}`));
    }
    for (const link of unlinkedSymlinks) {
      logWrite(
        c.yellow(`Unlinked config.json symlink ${asciiVerbatim(cleanSingleLine(link.path))} (target untouched)`)
      );
    }
    if (removed.length === 0 && unlinkedSymlinks.length === 0 && errors.length === 0) {
      logWrite(c.gray('No harness-mgr config or cache files were present.'));
    }
    for (const e of errors) {
      console.error(cErr.red(`Failed to remove ${asciiVerbatim(cleanSingleLine(e.path))}: ${cleanSingleLine(e.error)}`));
    }
    process.exitCode = errors.length === 0 ? 0 : 1;
    return;
  }

  const uiSpec = resolveUiConfigKey(key);
  if (uiSpec) {
    if (!val) {
      throwMissingConfigArg(
        uiSpec.usage,
        [...uiSpec.examples],
        `Missing required value for \`hm config ${uiSpec.cliName}\`.`
      );
    }
    /** @type {boolean | 'split' | 'popup' | null} */
    let nextVal = null;
    if (uiSpec.kind === 'tri-inspector') {
      if (val === 'auto' || val === 'default' || val === 'reset') {
        nextVal = null;
      } else if (val === 'split' || val === 'popup') {
        nextVal = val;
      } else {
        reportConfigError(
          ctx,
          `Invalid value "${cleanSingleLine(val)}" for \`${uiSpec.cliName}\`. Expected \`auto\`, \`split\`, or \`popup\`.`,
          2,
          {
            usage: uiSpec.usage,
            examples: [...uiSpec.examples],
            hint: "Run 'hm config --help' for details.",
          }
        );
      }
    } else {
      if (val === 'auto' || val === 'default' || val === 'reset') {
        nextVal = null;
      } else if (val === 'on' || val === 'true') {
        nextVal = true;
      } else if (val === 'off' || val === 'false') {
        nextVal = false;
      } else {
        reportConfigError(
          ctx,
          `Invalid value "${cleanSingleLine(val)}" for \`${uiSpec.cliName}\`. Expected \`auto\`, \`on\`, or \`off\`.`,
          2,
          {
            usage: uiSpec.usage,
            examples: [...uiSpec.examples],
            hint: "Run 'hm config --help' for details.",
          }
        );
      }
    }
    const patch = uiSpec.tab
      ? { ui: { tabs: { [uiSpec.tab]: nextVal } } }
      : { ui: { [uiSpec.field]: nextVal } };
    const saved = persistConfigOrFail(ctx, patch, `save ${uiSpec.id}`);
    if (!saved) return;
    if (flags.has('--json')) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            key: uiSpec.id,
            value: nextVal,
            path: saved.path || getConfigPath(),
          },
          null,
          2
        )
      );
      return;
    }
    const displayVal =
      nextVal === null
        ? c.cyan('auto (follows viewMode)')
        : typeof nextVal === 'boolean'
          ? nextVal
            ? c.green('ON')
            : c.yellow('OFF')
          : c.cyan(nextVal);
    logWrite(`UI setting ${c.bold(uiSpec.id)} set to ${displayVal} (${c.gray(configPathText())}).`);
    return;
  }

  reportConfigError(
    ctx,
    `Unknown config key: ${cleanSingleLine(key)}. Supported: view, density, theme, no-color, color, osc-progress, desktop, icons, mouse, reduced-motion, whats-new, bug-report, auto-backup, activity-log, auto-sync-skills, env-id, share-env-id, system-info, keep-backup, discover-limit, discover-categories, timeout, offline, github-token, registry, pin, ignore, pinned-skill-overrides, ui.<key>, ui.tabs.<tab>, reset, purge`,
    2
  );
}
