// Doctor submodule: diagnostics.js

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { IS_WIN, normalizeFsPath } from '../platform.js';
import { auditRulesBudget } from '../ecosystem/rules.js';
import { checkGitignoreLeaksSync, collectRepoMcpServersInChain } from '../project-audit.js';
import { discoverProjectManifest, evaluateProjectManifest } from '../project-manifest.js';
import { redactSensitiveOutput } from '../redaction.js';
import { formatBytes, resolveWindowsPowerShellExe } from '../updater.js';
import {
  getItemFixTier,
  summarizeFixTiers,
  readWindowsUserPath,
  windowsUserPathEntries,
} from '../doctor-fixers.js';
import { recordDoctorScanPath } from '../doctor-tier3.js';
import { KIND_RANK } from '../doctor-kinds.js';
import { readTextFileBoundedSafe, formatLimitBytes } from './helpers.js';
import { DEFAULT_CACHE_BLOAT_BYTES, MAX_CONFIG_VALIDATION_BYTES } from './constants.js';
import { checkNpmAllowScriptsHygiene } from './npm-scripts.js';
import { validateConfigSyntax } from './syntax.js';
import { checkConfigSecurity } from './security.js';
import { checkEcosystemHealth } from './ecosystem-health.js';
import { applySkillOverridePins, loadSkillOverridePins } from '../skill-drift.js';
import { checkInstructionAndRulesHygiene } from './instructions.js';
import { checkCacheAndLocks } from './locks-cache.js';
import { checkPathAndToolchains } from './toolchains.js';
import { checkHmInstallHygiene } from './installs.js';
import { checkAuthPresence } from './auth.js';
import { buildDuplicateParagraphFinding } from './duplicate-paragraph.js';
import { collectNodeRuntimeItems } from './node-runtime.js';

const SEVERITY_RANK = { error: 0, warn: 1, info: 2 };

/**
 * Return installed harnesses that declare a native `doctorAction` command (e.g. `claude doctor`, `goose info -v`).
 */
export function getBatchNativeDoctorTargets(harnesses = []) {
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

// Read literal PATH settings without executing startup files. Only marked lines
// establish that hm's fix is saved. Other literal prepends still count as duplicates.
function readShellPathSettings(home, shell) {
  const saved = { managed: [], other: [], complete: false };
  if (!home) return saved;
  const name = path.basename(shell || '');
  if (name === 'fish') {
    // fish_add_path skips entries already present, so only hm's own conf.d files matter.
    for (const conf of ['harness-mgr.fish', 'harness-manager.fish']) {
      const text = readTextFileBoundedSafe(path.join(home, '.config', 'fish', 'conf.d', conf));
      for (const line of (text || '').split(/\r?\n/)) {
        const added = /^fish_add_path '((?:[^'\\]|\\[\\'])+)'$/.exec(line);
        if (added) saved.managed.push(added[1].replace(/\\([\\'])/g, '$1'));
      }
    }
    return saved;
  }
  const profilesByShell = { bash: ['.bashrc'], zsh: ['.zshrc'], sh: ['.profile'], dash: ['.profile'] };
  const profiles = Object.hasOwn(profilesByShell, name) ? [...profilesByShell[name]] : [];
  if (!name) profiles.push('.profile', '.bashrc', '.zshrc');
  if (name === 'bash') {
    // A Bash login shell reads only the first of these; ~/.profile is active when
    // neither exists or when the one that exists sources it.
    const login = ['.bash_profile', '.bash_login'].find((file) => fs.existsSync(path.join(home, file)));
    const loginText = login ? readTextFileBoundedSafe(path.join(home, login)) || '' : null;
    const sourcesProfile = /^\s*(?:[^#\n]*[\s;&|])?(?:\.|source)\s+["']?(?:~|\$HOME|\$\{HOME\})\/\.profile\b/m;
    if (loginText === null || sourcesProfile.test(loginText)) profiles.unshift('.profile');
  }
  for (const profile of profiles) {
    const text = readTextFileBoundedSafe(path.join(home, profile));
    if (!text) continue;
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!/^(?:export\s+)?PATH=/.test(line)) continue;
      const marked = /^# (?:Added by harness-mgr \(hm\)|harness-mgr)$/.test(lines[i - 1]?.trim() || '');
      const prepend = /^export PATH='((?:[^']|'\\'')+)':"\$PATH"$/.exec(line);
      const quoted = /^export PATH="(\/[^":$`\\]*):\$PATH"$/.exec(line);
      if (prepend || quoted) {
        const dir = prepend ? prepend[1].replaceAll("'\\''", "'") : quoted[1];
        (marked ? saved.managed : saved.other).push(dir);
        continue;
      }
      saved.complete = false;
      if (/\$PATH\b|\$\{PATH\}/.test(line)) continue;
      saved.managed = [];
      saved.other = [];
      const literal = /^export PATH=(?:'([^']*)'|"([^"$`\\]*)")$/.exec(line);
      if (marked && literal) {
        saved.managed = (literal[1] ?? literal[2]).split(':');
        saved.complete = true;
      }
    }
  }
  return saved;
}

function markPersistedPathFixes(items, { platform, env, homeDir, readUserPath }) {
  const findings = items.filter((it) => it.kind === 'path' || it.kind === 'lsp-off-path' ||
    (it.kind === 'path-hygiene' && ['dead', 'duplicates'].includes(it.hygieneKind)));
  if (!findings.length) return;
  const win = platform === 'win32';
  const key = (dir) => win
    ? path.win32.normalize(dir).replace(/\\$/, '').toLowerCase()
    : path.posix.normalize(dir).replace(/\/$/, '');
  let userDirs;
  let otherDirs;
  let complete;
  if (win) {
    try {
      if (!readUserPath) return;
      const record = readUserPath();
      if (typeof record?.value !== 'string') return;
      userDirs = windowsUserPathEntries(record, env);
      complete = true;
      otherDirs = windowsUserPathEntries({ value: record.machine || '', kind: 'ExpandString' }, env);
    } catch {
      return; // An unavailable registry is not evidence of an applied fix.
    }
  } else {
    const saved = readShellPathSettings(homeDir, env.SHELL);
    userDirs = saved.managed;
    otherDirs = saved.other;
    complete = saved.complete;
    if (!userDirs.length && !complete) return;
  }

  const userKeys = new Set(userDirs.map(key));
  const counts = new Map();
  for (const dir of [...userDirs, ...otherDirs]) {
    const k = key(dir);
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  // New Windows processes get Machine PATH plus User PATH, so either one puts a binary on PATH.
  const allKeys = win ? new Set(counts.keys()) : userKeys;
  for (const item of findings) {
    if (item.kind === 'path-hygiene') {
      const fixed = item.dirs.every((dir) => {
        const count = counts.get(key(dir)) || 0;
        // A POSIX managed export prepends to inherited PATH (/etc/profile and other
        // startup files), so a partial parse cannot show that a finding is gone.
        if (!complete) return false;
        return item.hygieneKind === 'duplicates' ? count <= 1 : count === 0;
      });
      if (!fixed) continue;
    } else if (!item.addPathDir || !allKeys.has(key(item.addPathDir))) {
      continue;
    }
    item.kind = 'path-pending-restart';
    item.severity = 'info';
    item.subtitle = 'pending shell restart';
    item.title += ' (pending shell restart)';
    item.detail += ' Open a new terminal to load the saved PATH.';
    item.actions = [];
  }
}

/**
 * Unified Diagnostics Collector combining harness install health, config syntax,
 * ecosystem MCP/LSP health, cache bloat, stale lockfiles, PATH hygiene, toolchains, and auth presence.
 * @param {Record<string, any>} [opts]
 */
export function runDoctorDiagnostics({
  harnesses = [],
  artifacts = [],
  ecosystem = null,
  desktopInfo = null,
  detectDesktopApps = false,
  homeDir,
  cwd,
  appDataDir,
  localAppDataDir,
  xdgDataHome,
  xdgConfigHome,
  pathEnv,
  pathExt,
  env,
  platform,
  hmInstallDir,
  readUserPath,
  cacheThresholdBytes = DEFAULT_CACHE_BLOAT_BYTES,
  stateBloatThresholdBytes,
  stateBloatErrorBytes,
  codexTurnDiffRefThreshold,
  stateProbeMaxDepth,
  stateProbeMaxEntries,
  lstatSync,
  configFiles,
  pinnedSkillOverrides,
  nodeRuntime = null,
} = {}) {
  const items = [];
  const isDefaultHomeDir = homeDir === undefined;
  const effectiveHomeDir =
    homeDir === undefined
      ? Array.isArray(configFiles)
        ? null
        : os.homedir()
      : typeof homeDir === 'string' && homeDir.trim()
        ? homeDir.trim()
        : null;
  const effectiveCwd =
    cwd === undefined
      ? Array.isArray(configFiles)
        ? null
        : process.cwd()
      : typeof cwd === 'string' && cwd.trim()
        ? cwd
        : null;

  // 1. Existing harness health checks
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

  // 1b. Zero-spawn npm 11.20+ allowScripts stale-pin / blocked-postinstall hygiene (#363)
  const npmAllowScripts = checkNpmAllowScriptsHygiene(harnesses);
  items.push(...npmAllowScripts.items);

  // 2. Config syntax validation (global + project-scoped workspace configs)
  const configSyntax = validateConfigSyntax({
    homeDir: effectiveHomeDir,
    _isDefaultHomeDir: isDefaultHomeDir,
    localAppDataDir,
    xdgConfigHome,
    env,
    platform,
    cwd: effectiveCwd,
    files: configFiles,
  });
  for (const cfg of configSyntax) {
    const baseName = path.basename(cfg.filePath);
    const scopeSuffix = cfg.scope === 'project' ? ' · project' : '';
    if (cfg.valid === true) {
      if (Array.isArray(cfg.warnings) && cfg.warnings.length > 0) {
        const firstWarn = cfg.warnings[0];
        const isWinTomlBackslash =
          cfg.format === 'toml' && /unescaped windows backslash/i.test(String(firstWarn?.message || ''));
        items.push({
          key: `config-syntax-warn:${cfg.harness}:${cfg.filePath}`,
          kind: 'config-syntax',
          severity: 'warn',
          title: `${cfg.format.toUpperCase()} warning: ${baseName} (${cfg.harness}${scopeSuffix})`,
          subtitle: firstWarn.line ? `line ${firstWarn.line}` : cfg.format.toUpperCase(),
          detail: `${firstWarn.message}${firstWarn.line ? ` (line ${firstWarn.line})` : ''}`,
          harness: cfg.harness,
          path: cfg.filePath,
          sizeBytes: 0,
          configResult: cfg,
          ...(isWinTomlBackslash ? { winTomlBackslash: true } : {}),
          actions: isWinTomlBackslash ? ['fix-mcp-windows', 'preview', 'open-config'] : ['preview', 'open-config'],
        });
      }
      continue;
    }
    if (cfg.status === 'skipped') {
      const limitLabel = formatLimitBytes(cfg.maxBytes ?? MAX_CONFIG_VALIDATION_BYTES);
      items.push({
        key: `config-syntax:${cfg.harness}:${cfg.filePath}`,
        kind: 'config-syntax',
        severity: 'info',
        title: `Skipped (>${limitLabel}): ${baseName} (${cfg.harness}${scopeSuffix})`,
        subtitle: `>${limitLabel}`,
        detail: cfg.errorMessage || `Skipped (>${limitLabel} validation limit)`,
        harness: cfg.harness,
        path: cfg.filePath,
        sizeBytes: Number(cfg.sizeBytes || 0),
        configResult: cfg,
        actions: ['preview', 'open-config'],
      });
      continue;
    }
    if (cfg.status === 'unreadable') {
      items.push({
        key: `config-syntax:${cfg.harness}:${cfg.filePath}`,
        kind: 'config-syntax',
        severity: 'warn',
        title: `Unreadable ${cfg.format.toUpperCase()}: ${baseName} (${cfg.harness}${scopeSuffix})`,
        subtitle: 'unreadable',
        detail: cfg.errorMessage || 'Unable to read config file',
        harness: cfg.harness,
        path: cfg.filePath,
        sizeBytes: 0,
        configResult: cfg,
        actions: ['preview', 'open-config'],
      });
      continue;
    }
    const isWinTomlBackslash =
      cfg.format === 'toml' && /unescaped windows backslash/i.test(String(cfg.errorMessage || ''));
    items.push({
      key: `config-syntax:${cfg.harness}:${cfg.filePath}`,
      kind: 'config-syntax',
      severity: 'error',
      title: `Invalid ${cfg.format.toUpperCase()}: ${baseName} (${cfg.harness}${scopeSuffix})`,
      subtitle: cfg.errorLine ? `line ${cfg.errorLine}` : cfg.format.toUpperCase(),
      detail: `${cfg.errorMessage || 'Syntax error'}${cfg.errorLine ? ` (line ${cfg.errorLine})` : ''}`,
      harness: cfg.harness,
      path: cfg.filePath,
      sizeBytes: 0,
      configResult: cfg,
      ...(isWinTomlBackslash ? { winTomlBackslash: true } : {}),
      actions: isWinTomlBackslash ? ['fix-mcp-windows', 'preview', 'open-config'] : ['preview', 'open-config'],
    });
  }

  // 2b. Config security: plaintext secrets, risky workspace approvals & POSIX auth file permissions (#158)
  const configSecurity = checkConfigSecurity({
    homeDir: effectiveHomeDir,
    _isDefaultHomeDir: isDefaultHomeDir,
    cwd: effectiveCwd,
    appDataDir,
    localAppDataDir,
    xdgDataHome,
    xdgConfigHome,
    env,
    platform,
    files: configFiles,
    lstatSync,
  });
  items.push(...configSecurity.items);

  // 3. Ecosystem health (MCP, Windows MCP hygiene, LSP, Hooks & Skills)
  const ecosystemHealth = checkEcosystemHealth(ecosystem || {}, {
    installedHarnessIds: (harnesses || []).filter((h) => h?.installed).map((h) => h.id),
    platform,
    homeDir: effectiveHomeDir,
    cwd: effectiveCwd,
    appDataDir,
  });
  items.push(...ecosystemHealth.items);

  // 3b. Cross-harness instruction precedence, length/truncation caps, @imports & file integrity (#152)
  const instructionHygiene = checkInstructionAndRulesHygiene({
    harnesses,
    ecosystem,
    homeDir: effectiveHomeDir,
    _isDefaultHomeDir: isDefaultHomeDir,
    cwd: effectiveCwd,
    xdgConfigHome,
    env,
    platform,
  });
  const existingDanglingKeys = new Set(
    items
      .filter((it) => typeof it?.key === 'string' && it.key.startsWith('instruction-hygiene:dangling-symlink:'))
      .map((it) => it.key)
  );
  for (const it of instructionHygiene.items) {
    if (typeof it?.key === 'string' && existingDanglingKeys.has(it.key)) continue;
    items.push(it);
  }

  // 3c. Startup rules budget, deprecated .cursorrules, duplicate paragraphs & Git .gitignore leaks (#288)
  if (effectiveCwd) {
    const existingKeys = new Set(items.map((it) => it?.key).filter(Boolean));
    const rulesBudget = auditRulesBudget({
      homeDir: effectiveHomeDir,
      cwd: effectiveCwd,
      includeGlobal: Boolean(effectiveHomeDir),
    });
    for (const dep of rulesBudget.deprecatedRules) {
      const k = `instruction-hygiene:deprecated-cursorrules:${normalizeFsPath(dep.path)}`;
      if (existingKeys.has(k)) continue;
      existingKeys.add(k);
      items.push({
        key: k,
        kind: 'instruction-hygiene',
        severity: 'warn',
        title: `Deprecated legacy ${dep.fileName}`,
        subtitle: 'deprecated',
        detail: `${dep.path} uses the deprecated legacy .cursorrules format. Migrate to .cursor/rules/*.mdc with YAML frontmatter (description, globs, alwaysApply).`,
        harness: 'cursor',
        path: dep.path,
        sizeBytes: 0,
        actions: ['preview', 'open-config'],
      });
    }
    for (const h of rulesBudget.harnesses) {
      if (h.status === 'ok') continue;
      const primary = h.files[0];
      const k = `instruction-size:startup-budget:${h.harnessId}`;
      if (existingKeys.has(k)) continue;
      existingKeys.add(k);
      items.push({
        key: k,
        kind: 'instruction-size',
        severity: h.status === 'error' ? 'error' : 'warn',
        title: `Startup instruction budget high for ${h.harness} (~${h.estimatedTokens} tokens)`,
        subtitle: `${h.totalFiles} file(s) · ~${h.estimatedTokens} tok`,
        detail: `${h.harness} loads ${h.totalFiles} startup instruction file(s) totaling ${h.totalLines} lines (${formatBytes(h.totalBytes)}, ~${h.estimatedTokens} tokens). Run \`hm rules --budget\` to inspect.`,
        harness: h.harnessId,
        path: primary?.path || null,
        sizeBytes: h.totalBytes,
        actions: primary?.path ? ['preview', 'open-config'] : [],
      });
    }
    for (const dup of rulesBudget.duplicateParagraphs.slice(0, 5)) {
      const k = `instruction-hygiene:duplicate-paragraph:${dup.hash}`;
      if (existingKeys.has(k)) continue;
      existingKeys.add(k);
      items.push({
        ...buildDuplicateParagraphFinding(dup),
        key: k,
        kind: 'instruction-hygiene',
        harness: null,
        path: dup.files[0] || null,
        sizeBytes: dup.charLength,
        actions: dup.files[0] ? ['preview', 'open-config'] : [],
      });
    }
    const gitignoreLeaks = checkGitignoreLeaksSync(effectiveCwd);
    for (const it of gitignoreLeaks.items) {
      if (existingKeys.has(it.key)) continue;
      existingKeys.add(it.key);
      items.push(it);
    }
  }

  // 3d. Optional project manifest (`hm.json`) validation (#298)
  let projectManifest = null;
  if (effectiveCwd) {
    const manifestDiscovery = discoverProjectManifest(effectiveCwd, { platform });
    if (manifestDiscovery.found) {
      const existingKeys = new Set(items.map((it) => it?.key).filter(Boolean));
      const repoMcps = collectRepoMcpServersInChain(effectiveCwd, {
        topDir: manifestDiscovery.gitRoot || manifestDiscovery.projectRoot,
        projectRoot: manifestDiscovery.projectRoot,
      });
      // No ecosystem inventory is NOT a completed empty scan: user-scope MCP requirements are skipped, not missing.
      const hasEcosystemInventory = Array.isArray(ecosystem?.mcpServers);
      const manifestEval = evaluateProjectManifest({
        manifestResult: manifestDiscovery,
        cwd: effectiveCwd,
        harnesses,
        repoMcpServers: repoMcps,
        ecosystemMcpServers: hasEcosystemInventory ? ecosystem.mcpServers : [],
        skipUserMcpCheck: !hasEcosystemInventory,
        platform,
      });
      for (const it of manifestEval.items) {
        if (it?.key && existingKeys.has(it.key)) continue;
        if (it?.key) existingKeys.add(it.key);
        // Manifest-derived text is untrusted repo content: redact every display field before it is returned.
        for (const field of ['title', 'subtitle', 'detail', 'remediation', 'relPath', 'harness']) {
          if (typeof it[field] === 'string') it[field] = redactSensitiveOutput(it[field], effectiveHomeDir);
        }
        // `path` stays absolute like every other Doctor finding: secrets are redacted, the home prefix is kept.
        if (typeof it.path === 'string') it.path = redactSensitiveOutput(it.path);
        items.push(it);
      }
      projectManifest = {
        found: manifestEval.found,
        valid: manifestEval.valid,
        status: manifestEval.status,
        // The manifest directory name is repo-controlled: a credential-shaped name must not reach `--json`.
        path: typeof manifestEval.path === 'string' ? redactSensitiveOutput(manifestEval.path) : null,
        relPath:
          typeof manifestEval.relPath === 'string' ? redactSensitiveOutput(manifestEval.relPath, effectiveHomeDir) : null,
        hostChecksSkipped: Boolean(manifestEval.hostChecksSkipped),
        checks: manifestEval.checks,
        errors: (manifestDiscovery.errors || []).map((e) => redactSensitiveOutput(String(e ?? ''), effectiveHomeDir)),
      };
    }
  }

  // 4. Cache bloat, multi-GB harness state bloat & stale lockfiles (#157)
  const cacheAndLocks = checkCacheAndLocks(harnesses, {
    thresholdBytes: cacheThresholdBytes,
    stateBloatThresholdBytes,
    stateBloatErrorBytes,
    codexTurnDiffRefThreshold,
    stateProbeMaxDepth,
    stateProbeMaxEntries,
    homeDir: effectiveHomeDir,
    _isDefaultHomeDir: isDefaultHomeDir,
    cwd: effectiveCwd,
    appDataDir,
    localAppDataDir,
    xdgDataHome,
    xdgConfigHome,
    env,
  });
  items.push(...cacheAndLocks.items);

  // 5. PATH hygiene & toolchain readiness
  const pathAndTools = checkPathAndToolchains({ pathEnv, pathExt, env, platform });
  items.push(...pathAndTools.items);
  markPersistedPathFixes(items, {
    platform: platform || process.platform,
    env: env || process.env,
    homeDir: effectiveHomeDir,
    readUserPath: readUserPath ?? (IS_WIN && pathEnv === undefined && env === undefined && !process.env.HM_SANDBOX_ROOT
      ? () => readWindowsUserPath(resolveWindowsPowerShellExe())
      : null),
  });

  // 5b. Harness Manager (hm) PATH shadowing & cloud-synced git checkout hygiene (#256)
  // Pass raw pathEnv + cwd directly (NOT pre-filtered validDirs) so empty POSIX PATH entries (meaning $PWD)
  // and relative PATH entries are resolved accurately to absolute paths.
  const hmInstall = checkHmInstallHygiene({
    pathEnv,
    pathExt,
    env,
    platform,
    cwd: effectiveCwd,
    homeDir: effectiveHomeDir,
    localAppDataDir,
    xdgConfigHome,
    hmInstallDir,
    allowRepoRootFallback: pathEnv === undefined && env === undefined,
  });
  items.push(...hmInstall.items);

  // 5c. Node.js EOL / behind Active LTS with a manager-aware upgrade (#595). The caller resolves the
  // runtime report (cached LTS metadata, optional fetch), so this stays network-free.
  items.push(...collectNodeRuntimeItems(nodeRuntime, { harnesses, hmInstallType: hmInstall.active?.installType ?? null }));

  // 6. Zero-leak auth presence, override conflicts & provider env overrides
  const authPresence = checkAuthPresence(harnesses, ecosystem, { env, homeDir: effectiveHomeDir });
  items.push(...authPresence.items);

  // Sort deterministically by severity, kind rank, then title
  // Intentional skill overrides the user pinned (#583) stay quiet until the canonical major bumps.
  const unpinned = applySkillOverridePins(items, pinnedSkillOverrides ?? loadSkillOverridePins());
  if (unpinned !== items) items.splice(0, items.length, ...unpinned);
  items.sort((a, b) => {
    const sDiff = (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9);
    if (sDiff !== 0) return sDiff;
    const kDiff = (KIND_RANK[a.kind] ?? 99) - (KIND_RANK[b.kind] ?? 99);
    if (kDiff !== 0) return kDiff;
    return String(a.title || '').localeCompare(String(b.title || ''));
  });

  const byKind = {};
  let errors = 0;
  let warnings = 0;
  let info = 0;
  for (const it of items) {
    if (!it.fixTier) {
      it.fixTier = getItemFixTier(it);
    }
    recordDoctorScanPath(it);
    if (it.severity === 'error') errors++;
    else if (it.severity === 'warn') warnings++;
    else info++;
    byKind[it.kind] = (byKind[it.kind] || 0) + 1;
  }
  const byTier = summarizeFixTiers(items);

  const nativeDoctorTargets = getBatchNativeDoctorTargets(harnesses);
  const summary = {
    total: items.length,
    errors,
    warnings,
    info,
    configsChecked: configSyntax.filter((c) => c.valid !== null).length,
    configsInvalid: configSyntax.filter((c) => c.valid === false).length,
    configsSkipped: configSyntax.filter((c) => c.status === 'skipped' || c.status === 'unreadable').length,
    toolchainsReady: pathAndTools.toolchains.filter((t) => t.available).length,
    toolchainsTotal: pathAndTools.toolchains.length,
    deadPathDirs: pathAndTools.pathHygiene.deadDirs.length,
    duplicatePathDirs: pathAndTools.pathHygiene.duplicates.length,
    unprobedPathDirs: pathAndTools.pathHygiene.unprobedDirs.length,
    shadowedHmInstalls: hmInstall.shadowed.length,
    cloudSyncedHmGit: Boolean(hmInstall.cloudSync),
    nativeDoctorTargets: nativeDoctorTargets.length,
    byKind,
    byTier,
  };

  return {
    items,
    summary,
    configSyntax,
    pathHygiene: pathAndTools.pathHygiene,
    hmInstall: {
      active: hmInstall.active,
      shadowed: hmInstall.shadowed,
      installs: hmInstall.installs,
      isShadowed: hmInstall.isShadowed,
      cleanupCommands: hmInstall.cleanupCommands,
      cloudSync: hmInstall.cloudSync,
    },
    toolchains: pathAndTools.toolchains,
    authPresence,
    nativeDoctorTargets,
    ...(nodeRuntime && typeof nodeRuntime === 'object' ? { nodeRuntime } : {}),
    ...(projectManifest ? { projectManifest } : {}),
  };
}

/**
 * Minimally attach opt-in `--live` probe results (MCP handshakes, context-token estimates,
 * and Tier-1 auth health) onto an existing `runDoctorDiagnostics()` payload.
 * Never runs unless invoked explicitly under `hm doctor --live`.
 */
export function attachLiveProbeResults(diagnostics, liveProbes) {
  if (!diagnostics || typeof diagnostics !== 'object' || !liveProbes || !liveProbes.enabled) {
    return diagnostics;
  }

  const existingItems = Array.isArray(diagnostics.items) ? [...diagnostics.items] : [];
  const existingKeys = new Set(existingItems.map((it) => it?.key).filter(Boolean));
  const existingAuthConflicts = new Set(
    existingItems
      .filter((it) => it?.kind === 'auth-conflict')
      .map((it) => {
        const hId = typeof it.harness === 'object' && it.harness ? it.harness.id : it.harnessId || it.harness || '';
        return `${String(hId).toLowerCase()}:${String(it.envVar || '').toUpperCase()}`;
      })
  );

  for (const item of Array.isArray(liveProbes.items) ? liveProbes.items : []) {
    if (!item || typeof item !== 'object') continue;
    if (item.key && existingKeys.has(item.key)) continue;
    if (item.kind === 'live-auth-conflict') {
      const hId = typeof item.harness === 'object' && item.harness ? item.harness.id : item.harnessId || item.harness || '';
      const conflictSig = `${String(hId).toLowerCase()}:${String(item.envVar || '').toUpperCase()}`;
      if (existingAuthConflicts.has(conflictSig)) continue;
    }
    if (item.key) existingKeys.add(item.key);
    existingItems.push(item);
  }

  existingItems.sort((a, b) => {
    const sDiff = (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9);
    if (sDiff !== 0) return sDiff;
    const kDiff = (KIND_RANK[a.kind] ?? 99) - (KIND_RANK[b.kind] ?? 99);
    if (kDiff !== 0) return kDiff;
    return String(a.title || '').localeCompare(String(b.title || ''));
  });

  const byKind = {};
  let errors = 0;
  let warnings = 0;
  let info = 0;
  for (const it of existingItems) {
    if (!it.fixTier) {
      it.fixTier = getItemFixTier(it);
    }
    recordDoctorScanPath(it);
    if (it.severity === 'error') errors++;
    else if (it.severity === 'warn') warnings++;
    else info++;
    byKind[it.kind] = (byKind[it.kind] || 0) + 1;
  }
  const byTier = summarizeFixTiers(existingItems);

  const mcpSum = liveProbes.summary?.mcp || {};
  const authSum = liveProbes.summary?.auth || {};
  diagnostics.items = existingItems;
  diagnostics.liveProbes = liveProbes;
  diagnostics.summary = {
    ...diagnostics.summary,
    total: existingItems.length,
    errors,
    warnings,
    info,
    byKind,
    byTier,
    liveProbesEnabled: true,
    liveMcpProbed: Number(mcpSum.probed || 0),
    liveMcpHealthy: Number(mcpSum.healthy || 0),
    liveMcpFailed: Number(mcpSum.failed || 0),
    liveMcpTimedOut: Number(mcpSum.timedOut || 0),
    liveMcpSkipped: Number(mcpSum.skipped || 0),
    liveMcpTotalTools: Number(mcpSum.totalTools || 0),
    liveMcpTotalContextTokens: Number(mcpSum.totalContextTokens || 0),
    liveAuthExpired: Number(authSum.expired || 0),
    liveAuthConflicts: Number(authSum.conflicts || 0),
  };
  return diagnostics;
}
