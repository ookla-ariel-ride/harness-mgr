// Standardized Tier 3 (manual-guided) Doctor remediation contract, redacted file previews,
// and strictly redacted Ask Agent handoff prompt builder (#280).
// Zero runtime dependencies; Node >=20.0 ESM; shell: false; fail-closed secret & home-path redaction.

import fs from 'node:fs';
import path from 'node:path';
import { redactSensitiveOutput, redactYamlSecretBlocks } from './redaction.js';
import { readFileBoundedSingleFd } from './diff.js';
import {
  MAX_ECO_READ_BYTES,
  isProtectedAuthFile,
  lstatSafe,
  resolveLocalPathSafe,
  stripJsoncComments,
} from './ecosystem/shared.js';
import { buildNodeUpgradeGuidance } from './doctor-fix-node.js';

/**
 * The 10 canonical Tier 3 (manual-guided) Doctor diagnostic kinds standardized in #280.
 */
export const TIER3_STANDARDIZED_KINDS = Object.freeze([
  'config-secret',
  'config-syntax',
  'auth-conflict',
  'auth-override',
  'workspace-approval',
  'instruction-shadowing',
  'instruction-size',
  'hook-broken',
  'hook-hygiene',
]);

/**
 * File-backed Tier 3 diagnostic kinds that expose a redacted file preview (`[v]`) and `open-config` (`[o]`).
 */
export const TIER3_FILE_BACKED_PREVIEW_KINDS = Object.freeze(
  new Set([
    'config-secret',
    'config-syntax',
    'workspace-approval',
    'instruction-shadowing',
    'instruction-size',
    'skill-override',
    'hook-broken',
    'hook-hygiene',
    'hook-duplicate',
    'instruction-hygiene',
    'gitignore-leak',
    'mcp-broken',
    'mcp-live-error',
    'mcp-live-timeout',
    'mcp-context-cost',
    'mcp-live-skipped',
  ])
);

const EXTRA_SECRET_TOKEN_RE =
  /\b(?:sk-(?:ant-|proj-|svcacct-|or-v1-|live-|test-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{16,}|AIza[A-Za-z0-9_-]{16,}|xai-[A-Za-z0-9_-]{12,}|npm_[A-Za-z0-9]{16,}|glpat-[A-Za-z0-9_-]{12,}|xox[baprs]-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16})\b/g;
const INLINE_ESCAPED_PEM_RE =
  /-----BEGIN [A-Z0-9 ]{0,48}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END [A-Z0-9 ]{0,48}PRIVATE KEY(?: BLOCK)?-----/g;
const TRUNCATED_PEM_RE =
  /-----BEGIN [A-Z0-9 ]{0,48}PRIVATE KEY(?: BLOCK)?-----[^\r\n]*/g;
const SENSITIVE_FIELD_NAME_RE =
  /(?:api[_-]?key|app[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|secret[_-]?key|client[_-]?secret|private[_-]?key|token|secret|password|passwd|pwd|credential|authorization|cookie|bearer)/i;
const SENSITIVE_CONTAINER_KEY_RE =
  /^(?:env|environment|headers|httpHeaders|http_headers|secrets|auth|credentials)$/i;

// Generic personal user home directory prefixes across macOS, Linux, and Windows (raw & JSON-escaped)
const MAC_USER_HOME_RE = /\/Users\/(?!Shared(?:\/|$|[\s"'`),;:]))[^/\s"'`),;:\\]+/g;
const LINUX_USER_HOME_RE = /\/home\/[^/\s"'`),;:\\]+/g;
// The first name alternative masks a complete profile name that contains spaces (`Jane Smith`) when a path
// separator follows it; the second masks a trailing spaced name that a closing quote ends (`"C:\Users\Jane Smith"`);
// the third keeps the space-terminated match for an unquoted trailing profile name in free text.
const WIN_ESCAPED_USER_HOME_RE =
  /[A-Za-z]:\\\\Users\\\\(?!(?:Public|Default|Default User|All Users)(?:\\\\|$|[\s"'`),;:]))(?:[^\\/:*?"<>|\r\n]+(?=\\\\)|[^\\/:*?"'`<>|\r\n]+(?=["'`])|[^\\\s"'`),;:/]+)/gi;
const WIN_BSLASH_USER_HOME_RE =
  /[A-Za-z]:\\Users\\(?!(?:Public|Default|Default User|All Users)(?:\\|$|[\s"'`),;:]))(?:[^\\/:*?"<>|\r\n]+(?=\\)|[^\\/:*?"'`<>|\r\n]+(?=["'`])|[^\\\s"'`),;:/]+)/gi;
const WIN_FSLASH_USER_HOME_RE =
  /[A-Za-z]:\/Users\/(?!(?:Public|Default|Default User|All Users)(?:\/|$|[\s"'`),;:]))(?:[^\\/:*?"<>|\r\n]+(?=\/)|[^\\/:*?"'`<>|\r\n]+(?=["'`])|[^/\s"'`),;:\\]+)/gi;

// A whole string that is exactly one Windows profile directory (`C:\Users\Jane Smith`)
const WIN_WHOLE_PROFILE_RE = /^[A-Za-z]:(?:\\{1,2}|\/)Users(?:\\{1,2}|\/)([^\\/:*?"<>|\r\n]+?)(?:\\{1,2}|\/)?$/i;
const WIN_SHARED_PROFILE_RE = /^(?:Public|Default|Default User|All Users)$/i;

// A path field that starts with a POSIX profile directory; the name can contain spaces (`/home/Jane Smith/x`)
const POSIX_PATH_PROFILE_RE = /^\/(?:Users|home)\/([^/\r\n]+)(?=\/|$)/;
// `\\wsl.localhost\Ubuntu\home\jane` and `\\wsl$\Ubuntu\home\jane` (also with JSON-escaped backslashes)
const WSL_UNC_USER_HOME_RE =
  /\\{2,4}wsl(?:\.localhost|\$)\\{1,2}[^\\/\s"'`]+\\{1,2}home\\{1,2}[^\\/\s"'`),;:]+/gi;

const SHELL_SAFE_SKILL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SAFE_GITIGNORE_PATTERN_RE = /^[A-Za-z0-9._\-*?!/[\]]{1,120}$/;

/**
 * Returns true when a skill name is safe to interpolate into a suggested shell command.
 * Skill names come from untrusted SKILL.md frontmatter and can hold shell metacharacters.
 *
 * @param {unknown} name
 * @returns {boolean}
 */
export function isShellSafeSkillName(name) {
  return typeof name === 'string' && SHELL_SAFE_SKILL_NAME_RE.test(name);
}

/**
 * Harness-specific advice for replacing a hardcoded secret with an environment variable reference.
 *
 * @param {string | null | undefined} harness Harness id (`opencode`, `codex`, ...)
 * @param {string} envHint Environment variable name
 * @returns {string}
 */
export function formatSecretEnvAdvice(harness, envHint) {
  if (harness === 'opencode') {
    return `use OpenCode's environment variable syntax (e.g. \`{env:${envHint}}\`) instead`;
  }
  if (harness === 'codex') {
    return `pass credentials through environment variables (e.g. \`env_vars = ["${envHint}"]\` or \`bearer_token_env_var = "${envHint}"\`) instead`;
  }
  return `use environment variable interpolation (e.g. \`\${${envHint}}\`) or environment-level configuration instead`;
}

const PROSE_PREVIEW_EXTS = new Set(['.md', '.mdc', '.markdown', '.txt']);
const CONFIG_LIKE_EXTS = new Set([
  '.json', '.jsonc', '.json5', '.toml', '.yaml', '.yml', '.env', '.envrc', '.ini', '.cfg', '.conf', '.properties',
  '.plist', '.xml', '.sh', '.bash', '.zsh', '.ps1', '.cmd', '.bat', '.js', '.mjs', '.cjs', '.ts', '.py',
]);
const CONFIG_FORMAT_LABELS = Object.freeze({
  '.json': 'JSON', '.jsonc': 'JSONC', '.json5': 'JSON5', '.toml': 'TOML', '.yaml': 'YAML', '.yml': 'YAML',
  '.env': 'dotenv', '.ini': 'INI', '.xml': 'XML', '.plist': 'plist',
});
const INSTRUCTION_KIND_RE = /^instruction-/;
// Kinds whose file is prose by nature; an extensionless or unusual name (`.cursorrules`) still previews as text
const PROSE_PREVIEW_KINDS = new Set(['instruction-shadowing', 'instruction-size', 'instruction-hygiene', 'skill-override']);
const MAX_PREVIEW_LINES_DEFAULT = 48;

function scrubGenericUserHomePaths(text) {
  if (typeof text !== 'string' || !text) return '';
  let out = text
    .replace(WSL_UNC_USER_HOME_RE, '~')
    .replace(WIN_ESCAPED_USER_HOME_RE, '~')
    .replace(WIN_BSLASH_USER_HOME_RE, '~')
    .replace(WIN_FSLASH_USER_HOME_RE, '~')
    .replace(MAC_USER_HOME_RE, '~')
    .replace(LINUX_USER_HOME_RE, '~');
  // Normalize `~\...` or `~\\...` to `~/...` so home-redacted paths stay portable and consistent
  out = out.replace(/~(?:\\\\|\\)+/g, '~/');
  return out;
}

/**
 * Redact a filesystem path so personal home directories and usernames become `~/...`.
 *
 * @param {string | null | undefined} rawPath
 * @param {{ homeDir?: string }} [opts]
 * @returns {string}
 */
export function redactDoctorHomePath(rawPath, opts = {}) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return '';
  // The whole string is a path, so a profile name with spaces runs to the end of the string
  const whole = rawPath.trim().match(WIN_WHOLE_PROFILE_RE);
  if (whole && !WIN_SHARED_PROFILE_RE.test(whole[1].trim())) return '~';
  let pathText = rawPath.trim();
  const posix = pathText.match(POSIX_PATH_PROFILE_RE);
  if (posix && /\s/.test(posix[1]) && posix[1] !== 'Shared') pathText = `~${pathText.slice(posix[0].length)}`;
  let out = redactSensitiveOutput(pathText, { homeDir: opts?.homeDir });
  out = scrubGenericUserHomePaths(out);
  if (out.startsWith('~')) {
    out = out.replace(/\\+/g, '/');
  }
  return out.replace(/[\r\n\t]+/g, ' ').trim();
}

/**
 * Strictly redact arbitrary text for Tier 3 remediation steps, previews, and Ask Agent handoff prompts.
 * Removes raw secrets (API keys, Bearer/Basic tokens, JWTs, PEM private keys, JSON/YAML/env credentials)
 * AND personal home directory usernames (`/Users/<name>`, `/home/<name>`, `C:\Users\<name>`).
 *
 * @param {unknown} text
 * @param {{ homeDir?: string, tokenReplacement?: string }} [opts]
 * @returns {string}
 */
export function redactDoctorText(text, opts = {}) {
  if (text === null || text === undefined) return '';
  const replacement = typeof opts?.tokenReplacement === 'string' && opts.tokenReplacement ? opts.tokenReplacement : '[REDACTED]';
  let out = String(text);
  // Scrub multiline/single-line PEM blocks first (including JSON-escaped `\n` blocks)
  out = out.replace(INLINE_ESCAPED_PEM_RE, '[REDACTED PRIVATE KEY]');
  out = redactSensitiveOutput(out, { homeDir: opts?.homeDir });
  out = scrubGenericUserHomePaths(out);
  out = out
    .replace(INLINE_ESCAPED_PEM_RE, '[REDACTED PRIVATE KEY]')
    .replace(TRUNCATED_PEM_RE, '[REDACTED PRIVATE KEY]')
    .replace(EXTRA_SECRET_TOKEN_RE, '[REDACTED]');

  if (replacement !== '[REDACTED]') {
    out = out
      .replace(/\[REDACTED PRIVATE KEY\]/g, replacement)
      .replace(/\[REDACTED_URL\]/g, replacement)
      .replace(/\[REDACTED\]/g, replacement);
  }
  return out;
}

// The profile directory of the finding's own path (`/home/Jane Smith`) is replaced literally in free text,
// where a pattern cannot tell the end of a name that contains spaces.
function maskKnownProfileDirs(text, item) {
  const rawPath = resolveItemFilePath(item);
  const posix = rawPath.match(POSIX_PATH_PROFILE_RE);
  if (!posix || posix[1] === 'Shared' || !/\s/.test(posix[1])) return text;
  return String(text).split(posix[0]).join('~');
}

// A copy of the finding whose free-text fields have the known profile directory masked
function withKnownProfileMasked(item) {
  if (!item || typeof item !== 'object') return item;
  const out = { ...item };
  for (const field of ['title', 'subtitle', 'detail']) {
    if (typeof out[field] === 'string') out[field] = maskKnownProfileDirs(out[field], item);
  }
  return out;
}

function resolveHarnessDisplayName(item) {
  if (!item || typeof item !== 'object') return 'unknown harness';
  const raw =
    (typeof item.harness === 'object' && item.harness
      ? item.harness.name || item.harness.id
      : typeof item.harness === 'string'
        ? item.harness
        : null) ||
    item.secretFinding?.harness ||
    item.configResult?.harness ||
    item.hook?.harness ||
    item.mcp?.harnessId ||
    item.mcp?.source ||
    item.desktopApp?.name ||
    item.harnessId ||
    '';
  const clean = redactDoctorText(raw).replace(/\s+/g, ' ').trim();
  return clean || 'your harness';
}

function resolveItemFilePath(item) {
  if (!item || typeof item !== 'object') return '';
  const raw =
    item.path ||
    item.configResult?.filePath ||
    item.secretFinding?.filePath ||
    item.hook?.path ||
    item.mcp?.configPath ||
    item.lsp?.configPath ||
    (Array.isArray(item.skill?.paths) ? item.skill.paths[0] : null) ||
    '';
  return typeof raw === 'string' ? raw.trim() : '';
}

function resolveLineColumn(item) {
  if (!item || typeof item !== 'object') return { line: null, column: null };
  const cfg = item.configResult || {};
  const firstWarn = Array.isArray(cfg.warnings) && cfg.warnings.length > 0 ? cfg.warnings[0] : null;
  const sf = item.secretFinding || {};
  const rawLine =
    sf.line ??
    item.line ??
    cfg.errorLine ??
    firstWarn?.line ??
    item.hook?.line ??
    null;
  const rawCol =
    item.column ??
    cfg.errorColumn ??
    cfg.errorCol ??
    firstWarn?.column ??
    firstWarn?.col ??
    null;
  const line = Number.isInteger(Number(rawLine)) && Number(rawLine) > 0 ? Number(rawLine) : null;
  const column = Number.isInteger(Number(rawCol)) && Number(rawCol) > 0 ? Number(rawCol) : null;
  return { line, column };
}

function formatLocationPhrase(line, column) {
  if (line && column) return `line ${line}, column ${column}`;
  if (line) return `line ${line}`;
  return '';
}

function extractEnvVarName(item) {
  if (!item || typeof item !== 'object') return '';
  const direct = item.envVar || item.secretFinding?.envHint || '';
  if (typeof direct === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(direct.trim())) {
    return direct.trim();
  }
  const hay = `${item.title || ''} ${item.subtitle || ''} ${item.detail || ''}`;
  const m = hay.match(/\b([A-Z][A-Z0-9_]{2,}(?:_KEY|_TOKEN|_URL|_BASE_URL|_ENDPOINT|_BACKEND|_BEDROCK|_VERTEX|_FOUNDRY|_API_KEY))\b/);
  return m ? m[1] : '';
}

function formatCleanSingleLine(text, opts = {}) {
  return redactDoctorText(text, opts).replace(/\s+/g, ' ').trim();
}

/**
 * Build structured, kind-specific, strictly redacted remediation steps for any Tier 3 (`manual-guided`)
 * Doctor diagnostic item. Never includes raw secret values or raw personal usernames.
 *
 * @param {any} item
 * @param {{ homeDir?: string }} [opts]
 * @returns {string[]}
 */
export function buildTier3RemediationSteps(item, opts = {}) {
  const kind = typeof item?.kind === 'string' ? item.kind : 'unknown';
  const harnessName = resolveHarnessDisplayName(item);
  const rawPath = resolveItemFilePath(item);
  const safePath = rawPath ? redactDoctorHomePath(rawPath, opts) : '';
  const pathLabel = safePath || 'the affected config file';
  const { line, column } = resolveLineColumn(item);
  const locPhrase = formatLocationPhrase(line, column);
  const envVar = extractEnvVarName(item);

  /** @type {string[]} */
  let steps;

  switch (kind) {
    case 'config-secret': {
      const sf = item?.secretFinding || {};
      const secretType = formatCleanSingleLine(sf.secretType || 'hardcoded credential', opts);
      const keyHint = sf.keyHint ? formatCleanSingleLine(sf.keyHint, opts) : '';
      const envHint = envVar || 'YOUR_API_KEY';
      const locDetails = [keyHint ? `key "${keyHint}"` : '', locPhrase].filter(Boolean).join(', ');
      const scope = sf.scope === 'project' || /\(project\)/i.test(String(item?.title || '')) ? 'project' : 'global';
      const secretHarnessId = String(
        sf.harness || (typeof item?.harness === 'string' ? item.harness : item?.harness?.id) || ''
      ).toLowerCase();
      steps = [
        `Rotate or revoke the exposed ${secretType} in your provider dashboard immediately if ${pathLabel} was committed or shared.`,
        `Open ${pathLabel}${locDetails ? ` (${locDetails})` : ''} and remove the plaintext secret value — never print or paste the raw secret value.`,
        `Store the credential in your shell environment or secret manager as ${envHint}, then ${formatSecretEnvAdvice(secretHarnessId, envHint)} of hardcoding it.`,
        scope === 'project'
          ? 'Verify `.gitignore` excludes local config/secret files, check `git status` / history if tracked, then re-run `hm doctor` to confirm the finding is cleared.'
          : 'Re-run `hm doctor` after migrating to environment variables to confirm no plaintext secrets remain.',
      ];
      break;
    }

    case 'config-syntax': {
      const cfg = item?.configResult || {};
      const fmt = String(cfg.format || path.extname(rawPath).replace(/^\./, '') || 'config').toUpperCase();
      const status = cfg.status || null;
      const rawErr =
        (cfg.valid === true && Array.isArray(cfg.warnings) && cfg.warnings[0]?.message) ||
        cfg.errorMessage ||
        item?.detail ||
        '';
      const safeErr = formatCleanSingleLine(rawErr, opts);
      if (status === 'unreadable') {
        steps = [
          `Verify file permissions, ownership, and symlink target for ${pathLabel}.`,
          `Open ${pathLabel} and ensure your user account has read access (and no process holds an exclusive lock).`,
          `Re-run \`hm doctor\` once ${pathLabel} is readable to validate its ${fmt} syntax.`,
        ];
      } else if (status === 'skipped') {
        steps = [
          `Inspect ${pathLabel} — it exceeded the automatic ${fmt} validation size limit.`,
          `Trim obsolete entries or validate ${pathLabel} locally with a ${fmt} parser/linter.`,
          'Re-run `hm doctor` once the config file size is reduced.',
        ];
      } else {
        const syntaxHint =
          fmt === 'TOML'
            ? 'Fix the malformed TOML syntax (check table headers, unescaped Windows backslashes, or unclosed quotes).'
            : fmt === 'YAML' || fmt === 'YML'
              ? 'Fix the malformed YAML syntax (check indentation, tabs vs spaces, colons, and quoting).'
              : `Fix the malformed ${fmt} syntax (check missing commas, trailing commas, unclosed braces/brackets, or unescaped quotes).`;
        steps = [
          `Open ${pathLabel}${locPhrase ? ` at ${locPhrase}` : ''} to inspect the ${fmt} syntax error${safeErr ? `: ${safeErr}` : ''}.`,
          syntaxHint,
          `Save ${pathLabel} and re-run \`hm doctor\` to confirm clean ${fmt} validation.`,
        ];
      }
      break;
    }

    case 'auth-conflict':
    case 'live-auth-conflict': {
      const targetVar = envVar || 'the conflicting API key env var';
      steps = [
        `Decide whether ${harnessName} should authenticate with OAuth/subscription login or API-key billing (${targetVar}).`,
        envVar
          ? `To use OAuth/subscription login, unset ${targetVar} in your current shell: \`unset ${targetVar}\` (bash/zsh) or \`Remove-Item Env:${targetVar}\` (PowerShell).`
          : 'Unset the conflicting API key environment variable in your shell (`unset <VAR>` or `Remove-Item Env:<VAR>`).',
        envVar
          ? `Remove any persistent \`export ${targetVar}=...\` or OS environment variable entry from your shell profile (~/.zshrc, ~/.bashrc, PowerShell $PROFILE) so the conflict does not return.`
          : 'Remove any persistent export of the conflicting variable from your shell startup profile or OS environment settings.',
        'Re-run `hm doctor` to confirm the auth conflict is resolved.',
      ];
      break;
    }

    case 'auth-override': {
      const targetVar = envVar || 'the provider override env var';
      const targetVal = item?.overrideTarget ? formatCleanSingleLine(item.overrideTarget, opts) : '';
      steps = [
        `Verify whether routing ${harnessName} via ${targetVar}${targetVal ? ` (${targetVal})` : ''} is intentional for this session.`,
        envVar
          ? `To restore default provider routing, unset ${targetVar}: \`unset ${targetVar}\` (bash/zsh) or \`Remove-Item Env:${targetVar}\` (PowerShell).`
          : 'Unset the active provider override variable in your shell to restore default provider routing.',
        envVar
          ? `If ${targetVar} reappears in new terminals, remove it from your shell profile or OS environment configuration.`
          : 'Remove the override from your shell profile or OS environment configuration if it should not persist.',
        'Re-run `hm doctor` to verify default provider auth is active.',
      ];
      break;
    }

    case 'workspace-approval': {
      const setting = formatCleanSingleLine(item?.subtitle || item?.approvalKind || 'permissive auto-approval', opts);
      steps = [
        `Open ${pathLabel}${locPhrase ? ` (${locPhrase})` : ''} and review the permissive workspace approval setting (${setting}).`,
        `Replace wildcard/auto-approve rules (such as \`Bash(*)\`, \`danger-full-access\`, \`never\`, or \`bypassPermissions\`) with scoped command allowlists or interactive approval prompts.`,
        `Keep personal relaxed permissions out of shared repository configs and audit untrusted repos before running ${harnessName}.`,
        'Re-run `hm doctor` (or `hm doctor --project`) to confirm workspace approval hygiene.',
      ];
      break;
    }

    case 'instruction-shadowing': {
      steps = [
        `Preview ${pathLabel} ([v]) and compare it with sibling/ancestor instruction files (CLAUDE.md, AGENTS.md, GEMINI.md, or local overrides).`,
        'Consolidate shared rules into one canonical instruction file (such as AGENTS.md) and link it via `@AGENTS.md` import or a symlink so harnesses do not silently skip rules.',
        'Move harness-specific overrides to the filename that harness reads (e.g. `CLAUDE.local.md` for Claude Code or `AGENTS.override.md` for Codex CLI).',
        'Re-run `hm doctor` to confirm no instruction files are shadowed or diverged.',
      ];
      break;
    }

    case 'instruction-size': {
      const sizeHint = item?.subtitle ? formatCleanSingleLine(item.subtitle, opts) : '';
      steps = [
        `Preview or open ${pathLabel}${sizeHint ? ` (${sizeHint})` : ''} to locate bulky reference docs, logs, or duplicated sections loaded at startup.`,
        'Split detailed reference material into on-demand files, scoped `.claude/rules/*.md` files, or modular `@`-imported docs so core instructions stay within harness caps (<=200 lines for CLAUDE.md, <40,000 chars for sub-rules, or within `project_doc_max_bytes` for Codex).',
        'Run `hm rules --budget` to verify startup token usage, then re-run `hm doctor`.',
      ];
      break;
    }

    case 'skill-override': {
      // Skill names are untrusted frontmatter: only a shell-safe name goes into a suggested command.
      const rawSkillName = item?.skill?.name;
      steps = [
        isShellSafeSkillName(rawSkillName)
          ? `Compare the customized override copies for ${rawSkillName} using [v] preview/diff or \`hm skills --diff ${rawSkillName}\`.`
          : 'Compare the customized override copies using [v] preview/diff (the skill name has characters that are unsafe in a shell command, so no command is suggested).',
        `Open ${pathLabel} ([o]) and decide whether the local customization is intentional or drifted out of sync.`,
        isShellSafeSkillName(rawSkillName)
          ? `If unintended, run \`hm skills sync ${rawSkillName}\` (or press [f] in Doctor) to link or copy the canonical version over the stale copies; if intentional, press [K] in the Resolve Skill Drift modal to pin the override.`
          : 'If unintended, press [f] in Doctor to link or copy the canonical version over the stale copies; if intentional, press [K] in the Resolve Skill Drift modal to pin the override.',
      ];
      break;
    }

    case 'hook-broken': {
      const hookLabel = formatCleanSingleLine(item?.hook?.name || item?.hook?.event || 'hook', opts);
      steps = [
        `Open ${pathLabel} ([o]) or preview it ([v]) to inspect the broken ${hookLabel} configuration for ${harnessName}.`,
        'Check that the referenced hook command or script path exists on disk, then read its source before anything executes it. Treat a script from a repository you did not write as untrusted.',
        'Only if the user explicitly trusts the script: restore execute permission (`chmod +x <script>` on POSIX). Do not run an untrusted hook to test it; it runs with the full permissions of the user.',
        'Re-run `hm doctor` to check that the finding cleared.',
      ];
      break;
    }

    case 'hook-hygiene': {
      const hygieneKind = item?.hygieneKind || '';
      const eventName = formatCleanSingleLine(item?.hook?.event || 'lifecycle', opts);
      const runner = item?.runner ? formatCleanSingleLine(item.runner, opts) : '';
      if (hygieneKind === 'missing-timeout') {
        steps = [
          `Open ${pathLabel} ([o]) and locate the synchronous ${eventName} hook entry for ${harnessName}.`,
          'Add an explicit bounded `"timeout"` field (for example, 5 to 15 seconds) so a stalled command cannot hang turns indefinitely.',
          'Re-run `hm doctor` to confirm the hook hygiene warning is cleared.',
        ];
      } else if (hygieneKind === 'slow-runner') {
        steps = [
          `Open ${pathLabel} ([o]) and locate the ${eventName} hook invoking ${runner || 'an uncached runner'} on the hot path.`,
          `Replace the uncached ${runner || 'package runner'} call with a pre-installed local script/binary, or pass \`--offline\` with a short explicit \`"timeout"\`.`,
          'Re-run `hm doctor` to verify hook latency hygiene.',
        ];
      } else {
        steps = [
          `Open ${pathLabel} ([o]) to review the ${eventName} hook entry for ${harnessName}.`,
          'Set an explicit `"timeout"` and avoid slow uncached network runners on synchronous hook paths.',
          'Re-run `hm doctor` to confirm hook hygiene.',
        ];
      }
      break;
    }

    case 'hook-duplicate': {
      steps = [
        `Preview or open ${pathLabel} to inspect the duplicate hook definition for ${harnessName}.`,
        'Keep one canonical hook entry and remove the redundant copy so the hook does not execute twice.',
        'Re-run `hm doctor` to verify duplicate hooks are resolved.',
      ];
      break;
    }

    case 'instruction-hygiene': {
      steps = [
        `Open ${pathLabel} ([o]) or preview it ([v]) to inspect the instruction/rules hygiene issue.`,
        'Repair broken `@import` targets, remove binary/NUL corruption, migrate legacy `.cursorrules` to `.cursor/rules/*.mdc`, or deduplicate repeated paragraphs.',
        'Re-run `hm doctor` to confirm clean instruction hygiene.',
      ];
      break;
    }

    case 'gitignore-leak': {
      // `item.path` is the exposed file (for example `.claude/settings.local.json`), not the file to edit.
      const pattern =
        typeof item?.suggestedPattern === 'string' && SAFE_GITIGNORE_PATTERN_RE.test(item.suggestedPattern.trim())
          ? item.suggestedPattern.trim()
          : '';
      const exposed = safePath ? ` so Git ignores ${safePath}` : '';
      steps = [
        pattern
          ? `Add the ignore pattern \`${pattern}\` to the \`.gitignore\` that applies to this repository${exposed}. Do not edit the exposed file itself.`
          : `Add ignore rules for local AI tool state, credential files, or scratch artifacts to the \`.gitignore\` that applies to this repository${exposed}.`,
        item?.tracked === true
          ? 'Untrack the already-committed file with `git rm --cached -- <path>` and rotate credentials if any secrets were committed.'
          : 'If the file was ever committed, untrack it with `git rm --cached -- <path>` and rotate credentials if any secrets were committed.',
        'Re-run `hm doctor` (or `hm doctor --project`) to confirm `.gitignore` hygiene.',
      ];
      break;
    }

    case 'mcp-broken':
    case 'mcp-live-error':
    case 'mcp-live-timeout':
    case 'mcp-context-cost':
    case 'mcp-live-skipped': {
      const mcpName = formatCleanSingleLine(item?.mcp?.name || item?.title || 'MCP server', opts);
      steps = [
        `Preview ([v]) or open ${pathLabel} ([o]) to review the ${mcpName} MCP server entry.`,
        kind === 'mcp-context-cost'
          ? 'Disable unused MCP tools or split heavy servers into project-scoped configs to reduce startup token cost.'
          : kind === 'mcp-live-skipped'
            ? 'Review the workspace MCP server definition before re-running `hm doctor --live --allow-workspace-mcp` if you trust this repository.'
            : 'Verify the server binary/runtime is installed on PATH (or check the remote URL and auth env vars without printing raw tokens).',
        'Re-run `hm doctor` (or `hm doctor --live`) to confirm MCP health.',
      ];
      break;
    }

    case 'live-auth-expired':
    case 'live-auth-status':
    case 'auth': {
      steps = [
        `Re-authenticate ${harnessName} using its interactive login command or configure the expected API key env var in your shell.`,
        'Never paste raw tokens or credential file contents into configs, issue reports, or chat prompts.',
        'Re-run `hm doctor --live` to verify auth status.',
      ];
      break;
    }

    case 'arch':
    case 'arch-mismatch': {
      steps = [
        `Check the installed architecture vs host OS architecture for ${harnessName}${safePath ? ` (${safePath})` : ''}.`,
        'Reinstall the native host-architecture build from the official package manager or installer.',
        'Re-run `hm doctor` to confirm the binary matches your host architecture.',
      ];
      break;
    }

    case 'hm-shadowed': {
      steps = [
        'Inspect the active vs shadowed `hm` executable paths reported by Doctor.',
        'Uninstall or remove the unwanted shadowed `hm` installation so only one canonical install remains on PATH.',
        'Open a new terminal and run `hm doctor` to confirm PATH precedence is clean.',
      ];
      break;
    }

    case 'hm-cloud-git': {
      steps = [
        `Move the Git checkout out of the cloud-synced folder${safePath ? ` (${safePath})` : ''} to a local directory such as \`~/src/<repo>\`.`,
        'Update any global link or PATH shims pointing to the old cloud-synced checkout.',
        'Re-run `hm doctor` to verify the warning is cleared.',
      ];
      break;
    }

    case 'node-eol':
    case 'node-outdated': {
      steps = buildNodeUpgradeGuidance(item);
      break;
    }

    case 'shim': {
      steps = [
        `Install the standalone CLI for ${harnessName} if you want to invoke it outside the IDE shim${safePath ? ` (${safePath})` : ''}.`,
        'Otherwise, continue launching it through the companion editor extension.',
      ];
      break;
    }

    default: {
      steps = [
        safePath
          ? `Inspect ${pathLabel}${locPhrase ? ` (${locPhrase})` : ''} and review the diagnostic detail in Doctor.`
          : `Review the diagnostic details for ${harnessName} in Doctor.`,
        'Apply the recommended manual configuration change without exposing any secret values.',
        'Re-run `hm doctor` to verify the finding is resolved.',
      ];
      break;
    }
  }

  return steps
    .map((s) => formatCleanSingleLine(s, opts))
    .filter(Boolean);
}

/**
 * Return the standardized Tier 3 remediation metadata contract for a Doctor diagnostic item.
 *
 * @param {any} item
 * @param {{ homeDir?: string }} [opts]
 */
export function getTier3RemediationContract(item, opts = {}) {
  const kind = typeof item?.kind === 'string' ? item.kind : 'unknown';
  const rawPath = resolveItemFilePath(item);
  const redactedPath = rawPath ? redactDoctorHomePath(rawPath, opts) : null;
  const fileBacked = Boolean(rawPath);
  const actions = [];
  if (fileBacked) {
    actions.push('preview', 'open-config');
  }
  actions.push('ask-agent');
  return {
    kind,
    fixTier: 'manual-guided',
    badge: '[manual]',
    label: 'Manual guided',
    fileBacked,
    redactedPath,
    actions,
    steps: buildTier3RemediationSteps(item, opts),
  };
}

function isFlaggedJsonLeaf(value, flaggedSrc) {
  if (typeof flaggedSrc !== 'string' || typeof value !== 'string' || value.length < 4) return false;
  return flaggedSrc.includes(value) || flaggedSrc.includes(JSON.stringify(value).slice(1, -1));
}

// A CLI flag whose value is a credential: `--token`, `--api-key`, `-H` / `--header`, and similar
const SENSITIVE_ARG_FLAG_RE = /^-{1,2}(?:H|[A-Za-z0-9_.-]*(?:header|key|pat|auth|login|session|signature)[A-Za-z0-9_.-]*)$/;

function isSensitiveArgFlag(flag) {
  return typeof flag === 'string' && flag.startsWith('-') && (SENSITIVE_ARG_FLAG_RE.test(flag) || SENSITIVE_FIELD_NAME_RE.test(flag));
}

const MAX_JSON_PREVIEW_DEPTH = 32;
const JSON_COMMAND_KEY_RE = /^(?:command|cmd)$/i;
const SAFE_COMMAND_BASENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
const REDACTED_COMMAND = '[redacted command]';

// A command line can carry a positional credential that has no recognizable shape (`notify.sh <token>`).
// Only the basename of a single-word command stays visible; every argument is withheld.
function maskCommandWordForPreview(value) {
  if (typeof value !== 'string') return REDACTED_COMMAND;
  const word = value.trim();
  if (!word || /\s/.test(word)) return REDACTED_COMMAND;
  const base = word.split(/[\\/]/).pop() || '';
  return SAFE_COMMAND_BASENAME_RE.test(base) ? base : REDACTED_COMMAND;
}

const JSON_ARGS_KEY_RE = /^(?:args|argv|arguments)$/i;
const SAFE_ARG_FLAG_RE = /^(?:-[A-Za-z0-9]{1,2}|--[a-z0-9][a-z0-9-]{0,31})$/;
const SAFE_ARG_NUMBER_RE = /^\d{1,6}$/;
const SAFE_ARG_SCOPED_PACKAGE_RE = /^@[a-z0-9][a-z0-9._-]{0,63}\/[a-z0-9][a-z0-9._-]{0,63}(?:@[A-Za-z0-9._-]{1,32})?$/;

// A positional argument can be a credential with no recognizable shape. Only a plain flag name, a short
// number, and a scoped package name stay visible; every other argument is withheld.
function maskJsonArgsForPreview(list) {
  return list.map((v, i) => {
    if (typeof v === 'number' || typeof v === 'boolean' || v === null) return v;
    if (typeof v !== 'string') return '<REDACTED>';
    if (i > 0 && isSensitiveArgFlag(list[i - 1])) return '<REDACTED>';
    if (SAFE_ARG_NUMBER_RE.test(v) || SAFE_ARG_SCOPED_PACKAGE_RE.test(v)) return v;
    const eq = v.indexOf('=');
    const flag = eq > 0 ? v.slice(0, eq) : v;
    if (!SAFE_ARG_FLAG_RE.test(flag)) return '<REDACTED>';
    if (eq < 0) return v;
    return !isSensitiveArgFlag(flag) && SAFE_ARG_NUMBER_RE.test(v.slice(eq + 1)) ? v : `${flag}=<REDACTED>`;
  });
}

function maskJsonCommandForPreview(value) {
  if (Array.isArray(value)) {
    return value.map((v, i) => (i === 0 ? maskCommandWordForPreview(v) : '<REDACTED>'));
  }
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return value;
  return maskCommandWordForPreview(value);
}

// A JSON string value is shown only when its key is on this list AND the value is a short plain word.
// Every other string is withheld: an ordinary-looking string (a hook list entry, an endpoint path) can be a credential.
const SAFE_JSON_VALUE_KEY_RE = /^(?:type|transport|model|matcher|name|version|scope|mode|theme|event|shell|language|provider)$/i;
const SAFE_JSON_VALUE_RE = /^[A-Za-z0-9*][A-Za-z0-9._*|+-]{0,63}$/;
const JSON_URL_VALUE_RE = /^https?:\/\//i;

// An endpoint can authenticate through an opaque path, a query, or userinfo: only the origin stays visible
function maskJsonUrlForPreview(value) {
  try {
    const u = new URL(value);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '<REDACTED>';
    const hasMore = u.pathname.length > 1 || u.search !== '' || u.hash !== '' || u.username !== '' || u.password !== '';
    return hasMore ? `${u.protocol}//${u.host}/<REDACTED>` : `${u.protocol}//${u.host}`;
  } catch {
    return '<REDACTED>';
  }
}

function maskJsonStringLeafForPreview(value, leafKey) {
  if (value === '') return value;
  if (JSON_URL_VALUE_RE.test(value)) return maskJsonUrlForPreview(value);
  return SAFE_JSON_VALUE_KEY_RE.test(leafKey) && SAFE_JSON_VALUE_RE.test(value) ? value : '<REDACTED>';
}

function maskParsedJsonForPreview(value, ctx, force = false, depth = 0, leafKey = '') {
  // Deep nesting multiplies the pretty-printed indentation: withhold instead of rendering it
  if (depth > MAX_JSON_PREVIEW_DEPTH) throw new RangeError('JSON nesting too deep for preview');
  if (Array.isArray(value)) {
    return value.map((v, i) => {
      if (!force && typeof v === 'string') {
        // `["--token", "<value>"]`: the value follows its flag as a separate array element
        // (a base64url token can start with `-`, so the first character does not exempt it)
        if (i > 0 && isSensitiveArgFlag(value[i - 1])) return '<REDACTED>';
        // `["--token=<value>"]`
        const eq = v.indexOf('=');
        if (eq > 0 && isSensitiveArgFlag(v.slice(0, eq))) return `${v.slice(0, eq)}=<REDACTED>`;
      }
      // A string that is an array element has no key of its own (a string-form hook entry): never shown raw
      return maskParsedJsonForPreview(v, ctx, force, depth + 1, typeof v === 'string' ? '' : leafKey);
    });
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, child] of Object.entries(value)) {
      const childForce =
        force ||
        SENSITIVE_CONTAINER_KEY_RE.test(key) ||
        SENSITIVE_FIELD_NAME_RE.test(key) ||
        (ctx.keyHint !== '' && key === ctx.keyHint);
      const isCommand = !childForce && JSON_COMMAND_KEY_RE.test(key);
      if (isCommand && typeof child === 'string' && isFlaggedJsonLeaf(child, ctx.flaggedSrc)) ctx.flaggedHits++;
      // defineProperty keeps a literal `__proto__` key an own, rendered property
      Object.defineProperty(out, key, {
        value: isCommand
          ? maskJsonCommandForPreview(child)
          : !childForce && JSON_ARGS_KEY_RE.test(key) && Array.isArray(child)
            ? maskJsonArgsForPreview(child)
            : maskParsedJsonForPreview(child, ctx, childForce, depth + 1, key),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  }
  const flagged = isFlaggedJsonLeaf(value, ctx.flaggedSrc);
  if (flagged) ctx.flaggedHits++;
  if (force || flagged) return '<REDACTED>';
  if (typeof value !== 'string') return value;
  if (ctx.maskAllStrings && value.length >= 8) return '<REDACTED>';
  return maskJsonStringLeafForPreview(value, leafKey);
}

// The layout of one pretty-printed JSON line without its value: indent, key, and structural punctuation
function jsonLineShape(line) {
  const t = String(line).trim();
  const m = t.match(/^("(?:[^"\\]|\\.)*")\s*:\s*(.*)$/);
  const rest = m ? m[2] : t;
  const tail = /^[[{]$/.test(rest) || /^[\]}],?$/.test(rest) || /^(?:\[\]|\{\}),?$/.test(rest) ? rest.replace(/,$/, '') : 'v';
  return `${m ? m[1] : ''}:${tail}`;
}

/**
 * Structurally mask a JSON/JSONC document: parse it, replace every value under `headers`, `http_headers`,
 * `httpHeaders`, `env` (and the other sensitive containers / secret-named keys) with `<REDACTED>`, then
 * render the masked structure. Layout cannot hide a credential (compact single-line files included).
 * Returns null when the text does not parse, so the caller can fall back to a metadata-only preview.
 *
 * @param {string} rawText
 * @param {{ jsonc?: boolean, flaggedLine?: number | null, keyHint?: string, homeDir?: string }} [opts]
 * @returns {{ lines: string[], aligned: boolean } | null}
 */
function buildStructuralJsonPreviewLines(rawText, { jsonc = false, flaggedLine = null, keyHint = '', homeDir = undefined } = {}) {
  const text = String(rawText ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    if (!jsonc) return null;
    try {
      const stripped = stripJsoncComments(text);
      if (!stripped.ok) return null;
      parsed = JSON.parse(stripped.text);
    } catch {
      return null;
    }
  }
  if (parsed === null || typeof parsed !== 'object') return null;

  const srcLines = text.replace(/\n+$/, '').split('\n');
  const flaggedSrc = flaggedLine !== null ? (srcLines[flaggedLine - 1] ?? '') : null;
  const ctx = { keyHint, flaggedSrc, flaggedHits: 0, maskAllStrings: false };
  let masked;
  try {
    masked = maskParsedJsonForPreview(parsed, ctx);
    if (flaggedLine !== null && ctx.flaggedHits === 0) {
      // Fail closed: the flagged secret did not map to a parsed value, so mask every long string
      ctx.maskAllStrings = true;
      masked = maskParsedJsonForPreview(parsed, ctx);
    }
  } catch {
    // Nesting too deep to traverse: withhold the content instead of crashing the preview
    return null;
  }

  let rendered;
  try {
    rendered = JSON.stringify(masked, null, 2);
  } catch {
    return null;
  }
  const lines = rendered
    .split('\n')
    .map((l) => redactDoctorText(l, { homeDir, tokenReplacement: '<REDACTED>' }));
  // Source line numbers stay valid only when the file already has the normalized layout
  // (a subtree under `command` / `args` is replaced without a traversal, so the depth guard did not see it)
  // The masked tree passed the depth guard and has the same line layout as the source tree, except where a
  // `command` / `args` subtree was replaced; the original tree is never formatted (it has no depth bound).
  const normalizedSrc = rendered.split('\n');
  const aligned =
    normalizedSrc.length === srcLines.length &&
    normalizedSrc.every((l, i) => jsonLineShape(l) === jsonLineShape(srcLines[i]));
  return { lines, aligned };
}

/**
 * Record where a file-backed finding's path resolves at scan time (`item.scanRealPath`).
 * The preview compares against it, so a file or parent directory that is replaced by a symlink after the
 * scan cannot redirect the preview to another file.
 *
 * @param {any} item
 * @returns {void}
 */
export function recordDoctorScanPath(item) {
  if (!item || typeof item !== 'object' || typeof item.scanRealPath === 'string') return;
  if (typeof item.kind !== 'string' || !TIER3_FILE_BACKED_PREVIEW_KINDS.has(item.kind)) return;
  const rawPath = resolveItemFilePath(item);
  if (!rawPath) return;
  try {
    item.scanRealPath = fs.realpathSync.native(rawPath);
  } catch {
    // A missing file has no scan-time target; the preview reports it as unavailable
  }
}

/**
 * Line-count-preserving redaction for prose files (Markdown instruction files).
 * A multiline secret (PEM block, YAML-style `key: |` block) is masked line for line, so that the line
 * numbers and the `>` marker in the preview stay aligned with the file. `aligned` is false when a later
 * whole-buffer pass still changed the line count; the caller then drops the marker.
 *
 * @param {string} rawText
 * @param {{ homeDir?: string }} [opts]
 * @returns {{ lines: string[], aligned: boolean }}
 */
function redactProseLinesPreservingCount(rawText, { homeDir = undefined } = {}) {
  // One trailing newline is the end of the last line, not an extra empty line
  const text = String(rawText ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').replace(/\n$/, '');
  const srcLines = text.split('\n');
  const pemMasked = text.replace(INLINE_ESCAPED_PEM_RE, (m) =>
    m.split('\n').map(() => '<REDACTED>').join('\n')
  );
  const pre = redactYamlSecretBlocks(pemMasked, { preserveLines: true }).split('\n');
  if (pre.length !== srcLines.length) {
    return { lines: redactDoctorText(text, { homeDir, tokenReplacement: '<REDACTED>' }).split('\n'), aligned: false };
  }
  // A masked continuation line loses its indent: an indented placeholder is dropped by the whole-buffer pass
  const flat = pre.map((l, i) => {
    if (l === srcLines[i]) return l;
    return /^[ \t]+\[REDACTED\]$/.test(l) ? '<REDACTED>' : l.replace(/\[REDACTED\]/g, '<REDACTED>');
  });
  const whole = redactDoctorText(flat.join('\n'), { homeDir, tokenReplacement: '<REDACTED>' }).split('\n');
  return { lines: whole, aligned: whole.length === srcLines.length };
}

/**
 * Find the repository root that a `gitignore-leak` finding was audited against.
 * Order: explicit root, then the root implied by `item.relPath`. The root is never re-derived by a walk
 * up the tree at preview time: a `.git` reached through a symlinked parent belongs to a different tree.
 *
 * @param {any} item
 * @param {string} rawPath
 * @param {{ auditRoot?: string }} [opts]
 * @returns {string | null}
 */
function resolveGitignoreAuditRoot(item, rawPath, opts = {}) {
  const explicit = opts?.auditRoot || item?.auditRoot || item?.gitRoot;
  if (typeof explicit === 'string' && explicit.trim()) return path.resolve(explicit.trim());
  const abs = path.resolve(rawPath);
  const rel = typeof item?.relPath === 'string' ? path.normalize(item.relPath.trim()) : '';
  if (rel && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`) && abs.endsWith(`${path.sep}${rel}`)) {
    return abs.slice(0, abs.length - rel.length - 1) || null;
  }
  return null;
}

/**
 * Roots that the target of an instruction-file symlink (`CLAUDE.md -> ...`) can resolve into.
 * The link's own directory is resolved to its canonical form first, so a symlinked parent cannot move
 * the root. The root is the nearest canonical ancestor that holds `.git`, else the link's directory.
 *
 * @param {string} rawPath
 * @param {{ allowedRoots?: string[] }} [opts]
 * @returns {string[]}
 */
function resolveInstructionLinkRoots(rawPath, opts = {}) {
  const roots = Array.isArray(opts?.allowedRoots)
    ? opts.allowedRoots.filter((r) => typeof r === 'string' && r.trim()).map((r) => path.resolve(r.trim()))
    : [];
  let parentReal;
  try {
    parentReal = fs.realpathSync.native(path.dirname(path.resolve(rawPath)));
  } catch {
    return roots;
  }
  let dir = parentReal;
  for (let i = 0; i < 64; i++) {
    if (lstatSafe(path.join(dir, '.git'))) return [...roots, dir];
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return [...roots, parentReal];
}

function isPathInsideRoot(realTarget, root) {
  let realRoot;
  try {
    realRoot = fs.realpathSync.native(root);
  } catch {
    return false;
  }
  const rel = path.relative(realRoot, realTarget);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function formatPreviewBytesLocal(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Build a strictly redacted file/config preview for any file-backed Tier 3 Doctor diagnostic.
 * - JSON/JSONC is parsed and masked structurally (secret values and command lines replaced).
 * - TOML, YAML, and every other non-JSON config file show metadata only (format, size, line count, finding):
 *   no file line is shown, so no layout of the file can leak a credential.
 * - Prose (Markdown instruction files) shows redacted lines; line numbers stay aligned with the file.
 * - Never prints raw secret values, tokens, PEM private keys, or personal home usernames.
 * - Appends structured Tier 3 remediation steps.
 *
 * @param {any} rawItem
 * @param {{ homeDir?: string, maxLines?: number, contextLines?: number, fixTier?: string, auditRoot?: string, allowedRoots?: string[] }} [opts]
 *   `fixTier` is the item-aware tier (`getItemFixTier`); a Tier 2 finding then shows its `[diff]` action.
 *   `allowedRoots` adds directories that the target of an instruction-file symlink can resolve into.
 */
export function buildRedactedDoctorPreview(rawItem, opts = {}) {
  const item = withKnownProfileMasked(rawItem);
  const kind = typeof item?.kind === 'string' ? item.kind : 'diagnostic';
  const rawPath = resolveItemFilePath(item);
  const safePath = rawPath ? redactDoctorHomePath(rawPath, opts) : '';
  const safeTitle = formatCleanSingleLine(item?.title || kind, opts);
  const harnessName = resolveHarnessDisplayName(item);
  const { line: focusLine, column: focusCol } = resolveLineColumn(item);
  const locPhrase = formatLocationPhrase(focusLine, focusCol);
  const steps = buildTier3RemediationSteps(item, opts);
  const maxLines = Math.max(8, Math.min(200, Math.floor(Number(opts?.maxLines) || MAX_PREVIEW_LINES_DEFAULT)));
  const contextLines = Math.max(2, Math.min(20, Math.floor(Number(opts?.contextLines) || 5)));

  const fixTier = [opts?.fixTier, item?.fixTier].find(
    (t) => t === 'safe-auto' || t === 'confirm-with-diff' || t === 'manual-guided'
  ) || 'manual-guided';
  const badge = fixTier === 'safe-auto' ? '[auto]' : fixTier === 'confirm-with-diff' ? '[diff]' : '[manual]';

  const header = [
    `Kind:     ${kind} ${badge}`,
    ...(fixTier === 'confirm-with-diff'
      ? ['Fix:      Tier 2 (confirm-with-diff) — an automated fix is available; review its diff before you apply it.']
      : fixTier === 'safe-auto'
        ? ['Fix:      Tier 1 (safe-auto) — an automated fix is available.']
        : []),
    `Harness:  ${harnessName}`,
    ...(safePath ? [`File:     ${safePath}`] : []),
    ...(locPhrase ? [`Location: ${locPhrase}`] : []),
  ];

  if (kind === 'config-secret') {
    const sf = item?.secretFinding || {};
    if (sf.secretType) header.push(`Secret:   ${formatCleanSingleLine(sf.secretType, opts)}`);
    if (sf.keyHint) header.push(`Key:      ${formatCleanSingleLine(sf.keyHint, opts)}`);
  }

  const remediationSection = [
    '',
    `Remediation Steps (${badge}):`,
    ...steps.map((s, idx) => `  ${idx + 1}. ${s}`),
  ];

  const finalize = (bodyLines, subtitle) => {
    const allLines = [...header, '', ...bodyLines, ...remediationSection].map((l) =>
      redactDoctorText(maskKnownProfileDirs(l, item), { homeDir: opts?.homeDir, tokenReplacement: '<REDACTED>' })
    );
    return {
      ok: true,
      redacted: true,
      kind,
      path: safePath || null,
      title: `Preview · ${safeTitle}`,
      subtitle,
      lines: allLines,
      text: allLines.join('\n'),
    };
  };

  // A hook finding's detail carries the hook command line; a positional credential in it has no shape a
  // redactor can match, so a hook detail is never printed (the handoff prompt omits it for the same reason).
  const safeDetailLine =
    item?.detail && !kind.startsWith('hook-')
      ? redactDoctorText(item.detail, { homeDir: opts?.homeDir, tokenReplacement: '<REDACTED>' })
      : '';
  if (!rawPath) {
    const detailLine = safeDetailLine || 'No file is associated with this diagnostic item.';
    return finalize([detailLine], `${kind} · ${badge} redacted`);
  }

  // Project `gitignore-leak` findings point at repository content that can be attacker-controlled (a tracked
  // `*.local.md` symlink). Never read through a symlink, and never read a target outside the audited root.
  const isGitignoreLeak = kind === 'gitignore-leak';
  if (isGitignoreLeak) {
    const linkStat = lstatSafe(rawPath);
    if (linkStat && linkStat.isSymbolicLink()) {
      return finalize(
        [
          'Type:     Symbolic link',
          'Note:     Link target content is not shown; Doctor does not follow symlinks for exposed-file findings.',
        ],
        `${kind} · link metadata`
      );
    }
  }

  const resolved = resolveLocalPathSafe(rawPath, {
    rejectProtectedAuth: false,
    rejectStructuredConfig: false,
  });
  if (isGitignoreLeak && resolved.ok && resolved.path) {
    const auditRoot = resolveGitignoreAuditRoot(item, rawPath, opts);
    if (!auditRoot || !isPathInsideRoot(resolved.path, auditRoot)) {
      return finalize(
        [
          'Status:   Content withheld',
          'Note:     The path resolves outside the audited repository root, so only metadata is shown.',
        ],
        `${kind} · metadata (redacted)`
      );
    }
  }
  // The scan records where the path resolved (`scanRealPath`). A different target at preview time means that
  // the file, or a directory above it, was replaced after the scan: nothing of the new target is shown.
  const scanRealPath = typeof item?.scanRealPath === 'string' ? item.scanRealPath : '';
  let scanTargetUnchanged = false;
  if (scanRealPath && resolved.ok && resolved.path) {
    try {
      scanTargetUnchanged = fs.realpathSync.native(resolved.path) === scanRealPath;
    } catch {
      scanTargetUnchanged = false;
    }
    if (!scanTargetUnchanged) {
      return finalize(
        [
          'Status:   Content withheld',
          'Note:     The path resolves to a different file than at scan time, so only metadata is shown. Run `hm doctor` again.',
        ],
        `${kind} · metadata (redacted)`
      );
    }
  }
  const resolvedExt = resolved.ok && resolved.path ? path.extname(resolved.path).toLowerCase() : '';
  // Every link target must pass the containment check, whatever its extension. One exception: a JSON config
  // whose target is the one recorded at scan time (a link into a dotfiles tree); it is masked structurally.
  const linkNeedsContainment =
    !isGitignoreLeak &&
    !(scanTargetUnchanged && !INSTRUCTION_KIND_RE.test(kind) && (resolvedExt === '.json' || resolvedExt === '.jsonc'));
  if (linkNeedsContainment && resolved.ok && resolved.path) {
    // A file in a repository can be a symlink to any file the user can read (`CLAUDE.md -> ~/.ssh/config`).
    // The link target must stay inside the repository (or the directory) that holds the link.
    let lexicalReal = null;
    try {
      lexicalReal = path.join(fs.realpathSync.native(path.dirname(path.resolve(rawPath))), path.basename(rawPath));
    } catch {
      lexicalReal = null;
    }
    const leafStat = lstatSafe(rawPath);
    const isLink = !leafStat || leafStat.isSymbolicLink() || lexicalReal === null || lexicalReal !== resolved.path;
    if (isLink && !resolveInstructionLinkRoots(rawPath, opts).some((root) => isPathInsideRoot(resolved.path, root))) {
      return finalize(
        [
          'Type:     Symbolic link',
          'Status:   Content withheld',
          'Note:     The link target resolves outside the directory tree that holds this file, so only metadata is shown.',
        ],
        `${kind} · link metadata`
      );
    }
  }
  if (!resolved.ok || !resolved.path) {
    const detailLine = safeDetailLine || 'File is not readable on disk.';
    return finalize(
      [
        `Status:   Unavailable (${resolved.reason || 'unreadable'})`,
        detailLine,
      ],
      `${kind} · metadata (redacted)`
    );
  }

  const realPath = resolved.path;
  const st = lstatSafe(realPath);
  if (!st) {
    return finalize(['Status:   Unavailable (unable to stat file)'], `${kind} · metadata (redacted)`);
  }

  if (st.isDirectory()) {
    return finalize(
      [
        'Type:     Directory',
        'Note:     Directory content preview omitted; press [o] to open folder.',
      ],
      `${kind} · directory`
    );
  }

  // Protected credential/auth files: never dump raw contents
  if (resolved.sawProtectedAuth || isProtectedAuthFile(rawPath, false) || isProtectedAuthFile(realPath, false)) {
    // Size comes from the stat result only: the file is never opened or read (no unbounded sync read).
    const protLines = [
      `Size:     ${formatPreviewBytesLocal(Number(st.size))}`,
      'Note:     Protected credential file — contents are not read and are intentionally suppressed.',
    ];
    return finalize(protLines, 'protected · redacted');
  }

  const bounded = readFileBoundedSingleFd(
    realPath,
    MAX_ECO_READ_BYTES,
    resolved.identity ? { expectedIdentity: resolved.identity } : null
  );
  if (!bounded.ok) {
    return finalize(
      [
        `Status:   Unreadable (${formatCleanSingleLine(bounded.error || 'read failed', opts)})`,
      ],
      `${kind} · unreadable`
    );
  }
  if (bounded.text.includes('\0')) {
    return finalize(
      [
        `Size:     ${formatPreviewBytesLocal(bounded.sizeBytes)}`,
        'Note:     Binary file content intentionally omitted.',
      ],
      'binary · metadata'
    );
  }

  const ext = path.extname(realPath).toLowerCase() || path.extname(rawPath).toLowerCase();
  const baseName = path.basename(realPath).toLowerCase();
  const flaggedLine = kind === 'config-secret' ? focusLine : null;
  const isConfigKind = kind === 'config-secret' || kind === 'config-syntax';
  const isJsonExt = ext === '.json' || ext === '.jsonc';
  const isConfigLike = isConfigKind || CONFIG_LIKE_EXTS.has(ext) || baseName.startsWith('.env');
  // Raw (redacted) text lines are shown for prose only. Every other file is masked structurally (JSON) or
  // reduced to metadata: a line-based masker cannot see quoted TOML headers, YAML sequences, multiline strings.
  const isProse = !isConfigLike && (PROSE_PREVIEW_EXTS.has(ext) || PROSE_PREVIEW_KINDS.has(kind));
  const looksLikeJson = !isProse && (isJsonExt || /^\uFEFF?\s*[{[]/.test(bounded.text));

  const metadataOnly = (note) => {
    const fmtRaw = typeof item?.configResult?.format === 'string' ? item.configResult.format.trim() : '';
    const fmt =
      CONFIG_FORMAT_LABELS[ext] ||
      (/^[A-Za-z0-9 ._-]{1,16}$/.test(fmtRaw) ? fmtRaw.toUpperCase() : ext ? ext.slice(1).toUpperCase() : 'unknown');
    return finalize(
      [
        `Format:   ${fmt}`,
        `Size:     ${formatPreviewBytesLocal(bounded.sizeBytes)}`,
        ...(bounded.truncated ? [] : [`Lines:    ${bounded.text.replace(/\r?\n$/, '').split('\n').length}`]),
        `Finding:  ${safeTitle}${locPhrase ? ` (${locPhrase})` : ''}`,
        'Status:   Content withheld (metadata only)',
        `Note:     ${note} Close this preview, then press [o] to open the file.`,
      ],
      `${kind} · metadata (redacted)`
    );
  };

  let redactedLines = null;
  let lineAligned = true;
  if (looksLikeJson) {
    const structural = bounded.truncated
      ? null
      : buildStructuralJsonPreviewLines(bounded.text, {
          // Several harnesses (OpenCode) accept comments in `.json`; strict JSON is tried first
          jsonc: true,
          flaggedLine,
          keyHint: typeof item?.secretFinding?.keyHint === 'string' ? item.secretFinding.keyHint : '',
          homeDir: opts?.homeDir,
        });
    if (structural) {
      redactedLines = structural.lines;
      lineAligned = structural.aligned;
    } else {
      // Unparseable JSON cannot be masked structurally: show metadata only, never raw lines
      return metadataOnly(
        bounded.truncated
          ? 'The file is larger than the preview limit, so its content is withheld (secrets cannot be masked structurally in a partial file).'
          : isJsonExt
            ? 'The JSON does not parse or nests too deep, so its content is withheld (secrets cannot be masked structurally).'
            : 'No file lines are shown for this format, because line-based masking cannot guarantee that every credential form is hidden.'
      );
    }
  } else if (!isProse) {
    return metadataOnly(
      'No file lines are shown for this format, because line-based masking cannot guarantee that every credential form is hidden.'
    );
  } else {
    const prose = redactProseLinesPreservingCount(bounded.text, { homeDir: opts?.homeDir });
    redactedLines = prose.lines;
    lineAligned = prose.aligned;
  }
  const isJsonBody = looksLikeJson;

  let startIdx = 0;
  let endIdx = Math.min(redactedLines.length, maxLines);
  const markLine = lineAligned ? focusLine : null;
  if (markLine && markLine <= redactedLines.length) {
    startIdx = Math.max(0, focusLine - 1 - contextLines);
    endIdx = Math.min(redactedLines.length, Math.max(startIdx + maxLines, focusLine + contextLines));
    if (endIdx - startIdx > maxLines) {
      // Window smaller than the context: center it on the flagged line so the marker stays visible
      startIdx = Math.max(0, Math.min(focusLine - 1 - Math.floor(maxLines / 2), redactedLines.length - maxLines));
      endIdx = Math.min(redactedLines.length, startIdx + maxLines);
    }
  }

  const numW = Math.max(2, String(endIdx).length);
  const bodyLines = ['Redacted Preview (all secrets and personal paths masked):'];
  if (!lineAligned) {
    bodyLines.push(
      isJsonBody
        ? '  (normalized JSON layout; line numbers differ from the file)'
        : '  (multiline values were masked; line numbers differ from the file)'
    );
  }
  if (startIdx > 0) {
    bodyLines.push(`  ... (${startIdx} earlier line(s) omitted)`);
  }
  for (let i = startIdx; i < endIdx; i++) {
    const ln = i + 1;
    const marker = markLine && ln === markLine ? '>' : ' ';
    bodyLines.push(`${marker} ${String(ln).padStart(numW, ' ')} | ${redactedLines[i]}`);
  }
  if (endIdx < redactedLines.length) {
    bodyLines.push(`  ... (${redactedLines.length - endIdx} more line(s) omitted)`);
  }
  if (bounded.truncated) {
    bodyLines.push('  [preview truncated at 256 KiB cap]');
  }

  return finalize(bodyLines, `${kind} · redacted preview`);
}

/**
 * Build a strictly redacted troubleshooting prompt for one-key `[a]` Ask Agent handoff from Doctor.
 * Contains diagnostic kind, severity, `[manual]` (or canonical) remediation tier, harness name,
 * home-redacted file path (`~/...`), redacted symptom & structured next steps, and an explicit
 * instruction NEVER to print or copy raw secrets.
 *
 * @param {any} rawItem
 * @param {{
 *   homeDir?: string,
 *   fixTier?: string,
 *   badge?: string,
 *   appVersion?: string,
 *   platform?: string,
 *   arch?: string,
 *   nodeVersion?: string,
 * }} [opts]
 * @returns {string}
 */
export function buildRedactedDoctorHandoffPrompt(rawItem, opts = {}) {
  const item = withKnownProfileMasked(rawItem);
  const kind = formatCleanSingleLine(item?.kind || 'unknown', opts) || 'unknown';
  const severity = formatCleanSingleLine(item?.severity || 'warn', opts).toLowerCase() || 'warn';
  const fixTier =
    opts?.fixTier ||
    (item?.fixTier === 'safe-auto' || item?.fixTier === 'confirm-with-diff' || item?.fixTier === 'manual-guided'
      ? item.fixTier
      : 'manual-guided');
  const badge =
    opts?.badge ||
    (fixTier === 'safe-auto' ? '[auto]' : fixTier === 'confirm-with-diff' ? '[diff]' : '[manual]');
  const harnessName = resolveHarnessDisplayName(item);
  const rawPath = resolveItemFilePath(item);
  const safePath = rawPath ? redactDoctorHomePath(rawPath, opts) : '';
  const { line, column } = resolveLineColumn(item);
  const locPhrase = formatLocationPhrase(line, column);
  // An untrusted skill name with shell metacharacters must not reach the agent inside a title or a
  // command-bearing detail line; the agent gets the kind, the path, and the [v] preview step instead.
  const unsafeSkillName =
    Boolean(item?.skill && typeof item.skill === 'object') && !isShellSafeSkillName(item.skill.name);
  const safeTitle = unsafeSkillName
    ? `${kind} (skill name omitted: it has characters that are unsafe in a shell command)`
    : formatCleanSingleLine(item?.title || kind, opts);
  const safeSubtitle = item?.subtitle ? formatCleanSingleLine(item.subtitle, opts) : '';
  // A hook finding's detail carries the hook command line; a positional credential in it has no shape a
  // text redactor can recognize, so the handoff omits it (the event, the path and the steps remain).
  const isHookKind = typeof kind === 'string' && kind.startsWith('hook-');
  const safeDetail =
    item?.detail && !unsafeSkillName && !isHookKind ? formatCleanSingleLine(item.detail, opts) : '';
  const envVar = extractEnvVarName(item);
  const steps = buildTier3RemediationSteps(item, opts);

  const lines = [
    'Help me troubleshoot and resolve this Harness Manager (hm) Doctor diagnostic:',
    '',
    `- **Diagnostic Kind:** \`${kind}\``,
    `- **Severity:** ${severity}`,
    `- **Remediation Tier:** ${badge} (\`${fixTier}\`)`,
    `- **Harness:** ${harnessName}`,
  ];
  if (safePath) {
    lines.push(`- **File:** \`${safePath}\``);
  }
  if (locPhrase) {
    lines.push(`- **Location:** ${locPhrase}`);
  }
  if (envVar) {
    lines.push(`- **Environment Variable:** \`${envVar}\``);
  }
  if (opts?.appVersion || opts?.platform || opts?.nodeVersion) {
    const envBits = [
      opts?.appVersion ? `hm v${opts.appVersion}` : null,
      opts?.platform ? `${opts.platform}${opts?.arch ? ` (${opts.arch})` : ''}` : null,
      opts?.nodeVersion ? `Node ${opts.nodeVersion}` : null,
    ].filter(Boolean);
    if (envBits.length > 0) {
      lines.push(`- **Environment:** ${envBits.join(' | ')}`);
    }
  }

  lines.push('', '### Symptom');
  if (safeTitle) lines.push(`- **Summary:** ${safeTitle}`);
  if (safeSubtitle) lines.push(`- **Context:** ${safeSubtitle}`);
  if (safeDetail) lines.push(`- **Detail:** ${safeDetail}`);

  lines.push('', '### Recommended Next Steps');
  steps.forEach((step, idx) => {
    lines.push(`${idx + 1}. ${step}`);
  });

  lines.push(
    '',
    '### Safety Requirement',
    'IMPORTANT: Do NOT print, echo, copy, or ask me to paste raw secret values, API keys, Bearer tokens, JWTs, or private keys. Always use placeholder values or environment variable references (such as `${ENV_VAR}`).',
    '',
    'Please guide me through verifying and fixing this issue safely.'
  );

  // Final defense-in-depth redaction pass across the entire assembled prompt
  return redactDoctorText(maskKnownProfileDirs(lines.join('\n'), item), { homeDir: opts?.homeDir });
}
