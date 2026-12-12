import { DEFAULT_CONFIG, getConfigPath, normalizeConfig, resolveEffectiveUi, generateEnvironmentId } from '../config.js';
import { DEFAULT_REGISTRY_URL } from '../registry.js';
import {
  c,
  theme,
  BOX,
  icons,
  getIconMode,
  padRight,
  truncateVisible,
  visibleLength,
  segmentGraphemes,
  paintSelectedRow,
  wrapText,
  renderBox,
  joinHorizontal,
  sanitizeText,
  getTheme,
  highlightMatchedText,
  findSubstringMatchPositions,
} from '../ansi.js';
import { isEnterKey, isUpKey, isDownKey, isLeftKey, isRightKey } from './input.js';
import { fuzzyScore } from './palette.js';

const ICON_MODES = ['auto', 'nerd', 'unicode', 'ascii'];
const DISCOVER_LIMIT_OPTIONS = [5, 10, 15, 20, 30, 0];
const NETWORK_TIMEOUT_OPTIONS = [null, 5000, 10000, 15000, 30000, 60000, 120000];
const VIEW_MODES = ['simple', 'full'];
const DENSITY_MODES = ['comfortable', 'compact'];
const INSPECTOR_MODES = [null, 'popup', 'split'];
const TRI_BOOL_MODES = [null, true, false];

export const SETTINGS_CATEGORIES = [
  {
    id: 'view',
    label: 'View & Chrome',
    shortLabel: 'View',
    hint: 'View preset, inspector layout, row density, and header status chips.',
  },
  {
    id: 'tabs',
    label: 'Tabs',
    shortLabel: 'Tabs',
    hint: 'Choose which tabs appear in the top bar (Installed is always visible).',
  },
  {
    id: 'appearance',
    label: 'Appearance',
    shortLabel: 'Look',
    hint: 'Color theme, No-Color Mode, icon set, reduced motion, mouse support, and taskbar progress (OSC 9;4).',
  },
  {
    id: 'updates',
    label: 'Updates & Harnesses',
    shortLabel: 'Updates',
    hint: 'Desktop app detection, .old backup retention, version pins, and ignored harnesses.',
  },
  {
    id: 'advanced',
    label: 'Catalog & Advanced',
    shortLabel: 'Adv',
    hint: 'Discover limits, custom registry URL, Welcome screen, config.json, and reset.',
  },
];

const CATEGORY_MAP = new Map(SETTINGS_CATEGORIES.map((cat) => [cat.id, cat]));
const MAX_URL_INPUT_LEN = 512;
const MAX_SEARCH_QUERY_LEN = 128;

function getGlyphs() {
  if (getIconMode() === 'ascii') {
    return {
      isAscii: true,
      left: '<',
      right: '>',
      arrowR: '>',
      dot: '*',
      sep: '|',
      cursor: '_',
      ellipsis: '...',
      arrowsUD: '^v',
      arrowsLR: '<>',
    };
  }
  return {
    isAscii: false,
    left: '◂',
    right: '▸',
    arrowR: '▸',
    dot: '•',
    sep: '·',
    cursor: '▌',
    ellipsis: '…',
    arrowsUD: '↑↓',
    arrowsLR: '←→',
  };
}

function clipText(str, maxWidth) {
  if (maxWidth <= 0) return '';
  const raw = String(str ?? '');
  const isAscii = getIconMode() === 'ascii';
  const normalized = isAscii ? raw.replaceAll('·', '|').replaceAll('…', '.') : raw;
  if (visibleLength(normalized) <= maxWidth) return normalized;
  const clipped = truncateVisible(normalized, maxWidth);
  return isAscii ? clipped.replaceAll('…', '.') : clipped;
}

function padCell(str, width) {
  return padRight(clipText(str, width), width);
}

function makeModalResult(payload) {
  Object.defineProperty(payload, Symbol.iterator, {
    value() {
      return this.lines[Symbol.iterator]();
    },
    enumerable: false,
    configurable: true,
  });
  return payload;
}

function formatIconMode(val) {
  if (val === 'nerd' || val === 'unicode' || val === 'ascii') return val;
  return 'auto';
}

function formatViewMode(val) {
  return val === 'full' ? 'Full' : 'Simple';
}

function formatDensity(val) {
  return val === 'compact' ? 'Compact' : 'Comfortable';
}

function normalizeIgnoredList(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const norm = entry.trim().toLowerCase();
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm);
  }
  return out;
}

function formatDiscoverLimit(val) {
  const n = typeof val === 'number' && Number.isFinite(val) ? val : DEFAULT_CONFIG.discoverLimitPerCategory;
  return n === 0 ? 'All (0)' : String(n);
}

export function formatNetworkTimeout(val) {
  if (typeof val !== 'number' || !Number.isFinite(val) || val <= 0) return 'Auto';
  return val % 1000 === 0 ? `${val / 1000}s` : `${Math.round(val)}ms`;
}

function formatTriBool(val, inheritedDefault) {
  if (val === true) return 'ON';
  if (val === false) return 'OFF';
  return `Auto (${inheritedDefault ? 'ON' : 'OFF'})`;
}

function formatTriInspector(val, inheritedDefault) {
  if (val === 'split') return 'Split';
  if (val === 'popup') return 'Popup';
  return `Auto (${inheritedDefault === 'split' ? 'Split' : 'Popup'})`;
}

function cloneUiSnapshot(rawUi) {
  const src = rawUi && typeof rawUi === 'object' && !Array.isArray(rawUi) ? rawUi : {};
  const tabs = src.tabs && typeof src.tabs === 'object' && !Array.isArray(src.tabs) ? src.tabs : {};
  return {
    showRamChip: src.showRamChip === true || src.showRamChip === false ? src.showRamChip : null,
    showDoctorChip: src.showDoctorChip === true || src.showDoctorChip === false ? src.showDoctorChip : null,
    showWslChip: src.showWslChip === true || src.showWslChip === false ? src.showWslChip : null,
    showThemeHint: src.showThemeHint === true || src.showThemeHint === false ? src.showThemeHint : null,
    inspectorMode: src.inspectorMode === 'split' || src.inspectorMode === 'popup' ? src.inspectorMode : null,
    tabs: {
      discover: tabs.discover === true || tabs.discover === false ? tabs.discover : null,
      doctor: tabs.doctor === true || tabs.doctor === false ? tabs.doctor : null,
      ecosystem: tabs.ecosystem === true || tabs.ecosystem === false ? tabs.ecosystem : null,
    },
  };
}

function cloneConfigSnapshot(config = {}) {
  const normalized = normalizeConfig(config);
  return {
    ...normalized,
    ui: cloneUiSnapshot(normalized.ui),
    pinnedVersions: { ...normalized.pinnedVersions },
    ignoredHarnesses: [...normalized.ignoredHarnesses],
    pinnedSkillOverrides: { ...normalized.pinnedSkillOverrides },
    updateOverrides: { ...normalized.updateOverrides },
    customHarnesses: [...normalized.customHarnesses],
  };
}

/**
 * Redact embedded credentials (userinfo, ?query, #hash) from a registry URL for display/notices.
 * Returns `https://origin/path` (or `<redacted-url>` if malformed).
 */
export function redactRegistryUrl(url) {
  if (typeof url !== 'string' || !url.trim()) return '';
  try {
    const u = new URL(url.trim());
    if (u.origin && u.origin !== 'null') {
      return sanitizeText(`${u.origin}${u.pathname}`);
    }
    return sanitizeText(`${u.protocol}//<redacted>`);
  } catch {
    return '<redacted-url>';
  }
}

function hasRedactedUrlParts(url) {
  if (typeof url !== 'string' || !url.trim()) return false;
  try {
    const u = new URL(url.trim());
    return Boolean(u.username || u.password || u.search || u.hash);
  } catch {
    return true;
  }
}

function formatRegistryUrlSummary(url) {
  if (typeof url !== 'string' || !url.trim()) return 'Default (GitHub)';
  return redactRegistryUrl(url);
}

/**
 * Validate a custom registry URL.
 * Empty input resets to null (built-in default). Non-empty input MUST be a strict https:// URL.
 *
 * @param {string} raw
 * @returns {{ ok: true, value: string | null } | { ok: false, error: string }}
 */
export function validateRegistryUrl(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) {
    return { ok: true, value: null };
  }
  if (/[\s\x00-\x1f\x7f]/.test(trimmed)) {
    return { ok: false, error: 'URL must not contain whitespace or control characters.' };
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Invalid URL format. Expected https://host/path/registry.json' };
  }
  if (parsed.protocol !== 'https:') {
    return {
      ok: false,
      error: `Only https:// URLs are allowed (${parsed.protocol} is rejected).`,
    };
  }
  if (!parsed.hostname) {
    return { ok: false, error: 'URL must include a valid hostname.' };
  }
  return { ok: true, value: parsed.toString() };
}

/**
 * Create initial state for the categorized [,] Preferences modal.
 * @param {any} config
 * @param {any[]} [harnesses]
 * @param {Record<string, any>} [opts]
 */
export function createSettingsModalState(config, harnesses = [], opts = {}) {
  const options = opts && typeof opts === 'object' && !Array.isArray(opts) ? opts : {};
  const sessionOverrides =
    options.sessionOverrides && typeof options.sessionOverrides === 'object' && !Array.isArray(options.sessionOverrides)
      ? { ...options.sessionOverrides }
      : {};
  const activeIconMode =
    typeof options.activeIconMode === 'string' && ['nerd', 'unicode', 'ascii'].includes(options.activeIconMode)
      ? options.activeIconMode
      : null;
  return {
    mode: 'main',
    categoryIdx: 0,
    focusPane: 'items', // 'categories' | 'items'
    searchMode: false,
    searchQuery: '',
    selected: 0,
    scrollStart: 0,
    subSelected: 0,
    subScrollStart: 0,
    confirmSelected: 1, // Safe default: Cancel (0 = Reset, 1 = Cancel)
    inputBuffer: '',
    inputError: null,
    configSnapshot: cloneConfigSnapshot(config),
    sessionOverrides,
    activeIconMode,
    harnesses: Array.isArray(harnesses) ? harnesses : [],
  };
}

/**
 * Refresh the live harness list backing Preferences sub-pickers (Pinned Versions & Ignored Harnesses)
 * when an async scan completes while Preferences is already open, preserving the currently highlighted
 * harness by ID even when new items sort ahead of it.
 */
export function syncSettingsModalHarnesses(sm, harnesses = []) {
  if (!sm || typeof sm !== 'object') return;
  const isPickerMode = sm.mode === 'pick-pin' || sm.mode === 'pick-ignore';
  let prevSelectedId = null;
  if (isPickerMode) {
    const prevItems = sm.mode === 'pick-pin' ? getPinPickerItems(sm) : getIgnorePickerItems(sm);
    const prevIdx = Math.max(0, Math.min(Number.isFinite(sm.subSelected) ? Math.floor(sm.subSelected) : 0, prevItems.length - 1));
    const prevItem = prevItems[prevIdx];
    if (prevItem?.id) {
      prevSelectedId = String(prevItem.id).trim().toLowerCase();
    }
  }
  sm.harnesses = Array.isArray(harnesses) ? harnesses : [];
  if (isPickerMode) {
    const nextItems = sm.mode === 'pick-pin' ? getPinPickerItems(sm) : getIgnorePickerItems(sm);
    const count = nextItems.length;
    if (count <= 0) {
      sm.subSelected = 0;
      sm.subScrollStart = 0;
      return;
    }
    const matchedIdx = prevSelectedId
      ? nextItems.findIndex((it) => it?.id && String(it.id).trim().toLowerCase() === prevSelectedId)
      : -1;
    sm.subSelected =
      matchedIdx >= 0
        ? matchedIdx
        : Math.max(0, Math.min(Number.isFinite(sm.subSelected) ? Math.floor(sm.subSelected) : 0, count - 1));
    sm.subScrollStart = Math.max(0, Math.min(Number.isFinite(sm.subScrollStart) ? Math.floor(sm.subScrollStart) : 0, count - 1));
  }
}

function getClampedCategoryIdx(sm) {
  const raw = Number.isFinite(sm?.categoryIdx) ? Math.floor(sm.categoryIdx) : 0;
  return Math.max(0, Math.min(raw, SETTINGS_CATEGORIES.length - 1));
}

/**
 * Build the ordered list of all Preferences rows across all 5 categories.
 * Every row is tagged with `categoryId`, `section`, `modified`, `defaultValue`, and `resetPatch`.
 */
export function getSettingsRows(sm, currentThemeName) {
  const cfg = sm?.configSnapshot ? cloneConfigSnapshot(sm.configSnapshot) : cloneConfigSnapshot(DEFAULT_CONFIG);
  const ov =
    sm?.sessionOverrides && typeof sm.sessionOverrides === 'object' && !Array.isArray(sm.sessionOverrides)
      ? sm.sessionOverrides
      : {};
  const effective = resolveEffectiveUi(cfg, ov);
  const isFullPreset = effective.viewMode === 'full';
  const ui = cfg.ui;
  const themeLabel = sanitizeText(currentThemeName || getTheme()?.name || cfg.theme || DEFAULT_CONFIG.theme);
  const pinnedEntries = Object.entries(cfg.pinnedVersions || {});
  const ignoredList = normalizeIgnoredList(cfg.ignoredHarnesses);
  const customList = Array.isArray(cfg.customHarnesses) ? cfg.customHarnesses : [];
  const overrideEntries = Object.entries(cfg.updateOverrides || {});
  const skillPinCount = Object.keys(cfg.pinnedSkillOverrides || {}).length;
  const discoverLimit =
    typeof cfg.discoverLimitPerCategory === 'number' && Number.isFinite(cfg.discoverLimitPerCategory)
      ? cfg.discoverLimitPerCategory
      : DEFAULT_CONFIG.discoverLimitPerCategory;
  const discoverCategoryBreakdown = cfg.discoverCategoryBreakdown !== false;
  const iconVal = formatIconMode(cfg.icons);

  const viewSource = typeof ov.viewModeSource === 'string' && ov.viewModeSource.trim() ? ov.viewModeSource.trim() : 'CLI flag';
  const viewDisplay = effective.isCliViewOverride
    ? `${formatViewMode(effective.viewMode)} (${viewSource})`
    : formatViewMode(cfg.viewMode);

  const hasThemeOverride = typeof ov.theme === 'string' && ov.theme.trim().length > 0;
  const themeSource =
    typeof ov.themeSource === 'string' && ov.themeSource.trim() ? ov.themeSource.trim() : 'session override';
  const effectiveThemeId = hasThemeOverride ? ov.theme.trim() : cfg.theme || DEFAULT_CONFIG.theme;
  const themeDisplay = hasThemeOverride ? `${themeLabel} (${themeSource})` : themeLabel;

  const hasNoColorOverride = typeof ov.noColor === 'boolean';
  const noColorSource =
    typeof ov.noColorSource === 'string' && ov.noColorSource.trim() ? ov.noColorSource.trim() : 'session override';
  const noColorLocked = hasNoColorOverride ? ov.noColorLocked !== false : false;
  const savedNoColor = Boolean(cfg.noColor);
  const effectiveNoColor = hasNoColorOverride ? ov.noColor : savedNoColor;
  const noColorDisplay = !hasNoColorOverride
    ? savedNoColor
      ? 'ON'
      : 'OFF'
    : effectiveNoColor === savedNoColor
      ? `${effectiveNoColor ? 'ON' : 'OFF'} (${noColorSource})`
      : `${effectiveNoColor ? 'ON' : 'OFF'} (${noColorSource}; saved: ${savedNoColor ? 'ON' : 'OFF'})`;

  const rawIconOverride = ov.icons || ov.iconOverride || null;
  const hasIconsOverride = typeof rawIconOverride === 'string' && ICON_MODES.includes(rawIconOverride);
  const iconsSource =
    typeof ov.iconsSource === 'string' && ov.iconsSource.trim() ? ov.iconsSource.trim() : 'CLI flag';
  const effectiveIcons = hasIconsOverride ? rawIconOverride : iconVal;
  const resolvedActiveIcon =
    typeof sm?.activeIconMode === 'string' && ['nerd', 'unicode', 'ascii'].includes(sm.activeIconMode)
      ? sm.activeIconMode
      : null;
  const iconsDisplay = hasIconsOverride
    ? `${effectiveIcons} (${iconsSource})`
    : iconVal === 'auto' && resolvedActiveIcon
      ? `auto (${resolvedActiveIcon})`
      : iconVal;

  const hasMouseOverride = typeof ov.mouse === 'boolean';
  const mouseSource =
    typeof ov.mouseSource === 'string' && ov.mouseSource.trim() ? ov.mouseSource.trim() : 'CLI flag';
  const savedMouse = Boolean(cfg.mouse);
  const effectiveMouse = hasMouseOverride ? ov.mouse : savedMouse;
  const mouseDisplay = hasMouseOverride
    ? `${effectiveMouse ? 'ON' : 'OFF'} (${mouseSource})`
    : savedMouse
      ? 'ON'
      : 'OFF';

  const hasOscOverride = typeof ov.oscProgress === 'boolean';
  const oscSource =
    typeof ov.oscProgressSource === 'string' && ov.oscProgressSource.trim()
      ? ov.oscProgressSource.trim()
      : 'session override';
  const oscLocked = hasOscOverride ? ov.oscProgressLocked !== false : false;
  const savedOsc = Boolean(cfg.oscProgress);
  const effectiveOsc = hasOscOverride ? ov.oscProgress : savedOsc;
  const oscDisplay = !hasOscOverride
    ? savedOsc
      ? 'ON'
      : 'OFF'
    : effectiveOsc === savedOsc
      ? `${effectiveOsc ? 'ON' : 'OFF'} (${oscSource})`
      : `${effectiveOsc ? 'ON' : 'OFF'} (${oscSource}; saved: ${savedOsc ? 'ON' : 'OFF'})`;

  const savedTimeout = typeof cfg.networkTimeout === 'number' ? cfg.networkTimeout : null;
  const hasTimeoutOverride = typeof ov.networkTimeout === 'number' && Number.isFinite(ov.networkTimeout);
  const timeoutSource =
    typeof ov.networkTimeoutSource === 'string' && ov.networkTimeoutSource.trim()
      ? ov.networkTimeoutSource.trim()
      : 'session override';
  const timeoutLocked = hasTimeoutOverride ? ov.networkTimeoutLocked !== false : false;
  const effectiveTimeout = hasTimeoutOverride ? ov.networkTimeout : savedTimeout;
  const timeoutDisplay = !hasTimeoutOverride
    ? formatNetworkTimeout(savedTimeout)
    : effectiveTimeout === savedTimeout
      ? `${formatNetworkTimeout(effectiveTimeout)} (${timeoutSource})`
      : `${formatNetworkTimeout(effectiveTimeout)} (${timeoutSource}; saved: ${formatNetworkTimeout(savedTimeout)})`;

  const savedOffline = Boolean(cfg.offlineMode);
  const hasOfflineOverride = typeof ov.offlineMode === 'boolean';
  const offlineSource =
    typeof ov.offlineModeSource === 'string' && ov.offlineModeSource.trim()
      ? ov.offlineModeSource.trim()
      : 'session override';
  const offlineLocked = hasOfflineOverride ? ov.offlineModeLocked !== false : false;
  const effectiveOffline = hasOfflineOverride ? ov.offlineMode : savedOffline;
  const offlineDisplay = !hasOfflineOverride
    ? savedOffline
      ? 'ON'
      : 'OFF'
    : effectiveOffline === savedOffline
      ? `${effectiveOffline ? 'ON' : 'OFF'} (${offlineSource})`
      : `${effectiveOffline ? 'ON' : 'OFF'} (${offlineSource}; saved: ${savedOffline ? 'ON' : 'OFF'})`;

  const savedGithubToken = cfg.useGithubToken !== false;
  const hasGithubTokenOverride = typeof ov.useGithubToken === 'boolean';
  const githubTokenSource =
    typeof ov.useGithubTokenSource === 'string' && ov.useGithubTokenSource.trim()
      ? ov.useGithubTokenSource.trim()
      : 'session override';
  const githubTokenLocked = hasGithubTokenOverride ? ov.useGithubTokenLocked !== false : false;
  const effectiveGithubToken = hasGithubTokenOverride ? ov.useGithubToken : savedGithubToken;
  const githubTokenDisplay = !hasGithubTokenOverride
    ? savedGithubToken
      ? 'ON'
      : 'OFF'
    : effectiveGithubToken === savedGithubToken
      ? `${effectiveGithubToken ? 'ON' : 'OFF'} (${githubTokenSource})`
      : `${effectiveGithubToken ? 'ON' : 'OFF'} (${githubTokenSource}; saved: ${savedGithubToken ? 'ON' : 'OFF'})`;

  return [
    // ── View & Chrome ──
    {
      key: 'viewMode',
      categoryId: 'view',
      section: 'View & Chrome',
      kind: 'enum',
      options: VIEW_MODES,
      label: 'View Mode',
      value: cfg.viewMode,
      effectiveValue: effective.viewMode,
      displayValue: viewDisplay,
      defaultValue: DEFAULT_CONFIG.viewMode,
      resetPatch: { viewMode: DEFAULT_CONFIG.viewMode },
      modified: cfg.viewMode !== DEFAULT_CONFIG.viewMode,
      isCliOverride: effective.isCliViewOverride,
      isSessionOverride: effective.isCliViewOverride,
      overrideSource: effective.isCliViewOverride ? viewSource : null,
      overrideLocked: false,
      keywords: ['view', 'mode', 'simple', 'full', 'preset', 'layout', 'cli', 'chrome'],
      hint: effective.isCliViewOverride
        ? 'Overridden for this session by --simple/--full CLI flag. Changing updates saved default.'
        : 'Simple keeps Installed + Discover + popup inspector; Full enables all tabs, chips, and split pane.',
    },
    {
      key: 'ui.inspectorMode',
      categoryId: 'view',
      section: 'View & Chrome',
      kind: 'tri-inspector',
      options: INSPECTOR_MODES,
      inheritedDefault: isFullPreset ? 'split' : 'popup',
      label: 'Inspector Layout',
      value: ui.inspectorMode,
      displayValue: formatTriInspector(ui.inspectorMode, isFullPreset ? 'split' : 'popup'),
      defaultValue: null,
      resetPatch: { ui: { inspectorMode: null } },
      modified: ui.inspectorMode !== null,
      keywords: ['inspector', 'popup', 'split', 'pane', 'detail', 'drawer', 'layout'],
      hint: 'Auto inherits from View Mode (Popup in Simple, Split in Full). Backspace resets to Auto.',
    },
    {
      key: 'density',
      categoryId: 'view',
      section: 'View & Chrome',
      kind: 'enum',
      options: DENSITY_MODES,
      label: 'Row Density',
      value: cfg.density,
      displayValue: formatDensity(cfg.density),
      defaultValue: DEFAULT_CONFIG.density,
      resetPatch: { density: DEFAULT_CONFIG.density },
      modified: cfg.density !== DEFAULT_CONFIG.density,
      keywords: ['density', 'comfortable', 'compact', 'rows', 'spacing'],
      hint: 'Comfortable uses relaxed spacing; Compact maximizes visible rows per screen.',
    },
    {
      key: 'ui.showRamChip',
      categoryId: 'view',
      section: 'View & Chrome',
      kind: 'tri-bool',
      uiField: 'showRamChip',
      options: TRI_BOOL_MODES,
      inheritedDefault: isFullPreset,
      label: 'Header: RAM Chip',
      value: ui.showRamChip,
      displayValue: formatTriBool(ui.showRamChip, isFullPreset),
      defaultValue: null,
      resetPatch: { ui: { showRamChip: null } },
      modified: ui.showRamChip !== null,
      keywords: ['ram', 'memory', 'chip', 'header', 'processes', 'status'],
      hint: 'Show live harness RAM usage chip in header. Auto follows View Mode; Backspace resets.',
    },
    {
      key: 'ui.showDoctorChip',
      categoryId: 'view',
      section: 'View & Chrome',
      kind: 'tri-bool',
      uiField: 'showDoctorChip',
      options: TRI_BOOL_MODES,
      inheritedDefault: isFullPreset,
      label: 'Header: Doctor Chip',
      value: ui.showDoctorChip,
      displayValue: formatTriBool(ui.showDoctorChip, isFullPreset),
      defaultValue: null,
      resetPatch: { ui: { showDoctorChip: null } },
      modified: ui.showDoctorChip !== null,
      keywords: ['doctor', 'health', 'chip', 'header', 'diagnostics', 'status'],
      hint: 'Show Doctor health status chip in header. Auto follows View Mode; Backspace resets.',
    },
    {
      key: 'ui.showWslChip',
      categoryId: 'view',
      section: 'View & Chrome',
      kind: 'tri-bool',
      uiField: 'showWslChip',
      options: TRI_BOOL_MODES,
      inheritedDefault: isFullPreset,
      label: 'Header: WSL Chip',
      value: ui.showWslChip,
      displayValue: formatTriBool(ui.showWslChip, isFullPreset),
      defaultValue: null,
      resetPatch: { ui: { showWslChip: null } },
      modified: ui.showWslChip !== null,
      keywords: ['wsl', 'linux', 'chip', 'header', 'windows', 'status'],
      hint: 'Show WSL2 distro chip in header on Windows. Auto follows View Mode; Backspace resets.',
    },
    {
      key: 'ui.showThemeHint',
      categoryId: 'view',
      section: 'View & Chrome',
      kind: 'tri-bool',
      uiField: 'showThemeHint',
      options: TRI_BOOL_MODES,
      inheritedDefault: isFullPreset,
      label: 'Header: Theme Hint',
      value: ui.showThemeHint,
      displayValue: formatTriBool(ui.showThemeHint, isFullPreset),
      defaultValue: null,
      resetPatch: { ui: { showThemeHint: null } },
      modified: ui.showThemeHint !== null,
      keywords: ['theme', 'hint', 'chip', 'header', 'chrome'],
      hint: 'Show current theme name pill in header. Auto follows View Mode; Backspace resets.',
    },

    // ── Tabs ──
    {
      key: 'ui.tabs.installed',
      categoryId: 'tabs',
      section: 'Tabs',
      kind: 'locked',
      label: 'Installed Tab',
      value: true,
      displayValue: 'ON (Always)',
      defaultValue: true,
      resetPatch: null,
      modified: false,
      keywords: ['installed', 'tab', 'primary', 'always', 'locked'],
      hint: 'Installed is the primary workspace tab and is always visible.',
    },
    {
      key: 'ui.tabs.discover',
      categoryId: 'tabs',
      section: 'Tabs',
      kind: 'tri-bool',
      uiTab: 'discover',
      options: TRI_BOOL_MODES,
      inheritedDefault: true,
      label: 'Discover Tab',
      value: ui.tabs.discover,
      displayValue: formatTriBool(ui.tabs.discover, true),
      defaultValue: null,
      resetPatch: { ui: { tabs: { discover: null } } },
      modified: ui.tabs.discover !== null,
      keywords: ['discover', 'catalog', 'tab', 'browse', 'install'],
      hint: 'Show Discover catalog tab in the top bar (Auto is ON in both Simple and Full).',
    },
    {
      key: 'ui.tabs.doctor',
      categoryId: 'tabs',
      section: 'Tabs',
      kind: 'tri-bool',
      uiTab: 'doctor',
      options: TRI_BOOL_MODES,
      inheritedDefault: isFullPreset,
      label: 'Doctor Tab',
      value: ui.tabs.doctor,
      displayValue: formatTriBool(ui.tabs.doctor, isFullPreset),
      defaultValue: null,
      resetPatch: { ui: { tabs: { doctor: null } } },
      modified: ui.tabs.doctor !== null,
      keywords: ['doctor', 'health', 'diagnostics', 'repair', 'tab'],
      hint: 'Show Doctor diagnostics tab in the top bar (always reachable via Command Palette).',
    },
    {
      key: 'ui.tabs.ecosystem',
      categoryId: 'tabs',
      section: 'Tabs',
      kind: 'tri-bool',
      uiTab: 'ecosystem',
      options: TRI_BOOL_MODES,
      inheritedDefault: isFullPreset,
      label: 'Ecosystem Tab',
      value: ui.tabs.ecosystem,
      displayValue: formatTriBool(ui.tabs.ecosystem, isFullPreset),
      defaultValue: null,
      resetPatch: { ui: { tabs: { ecosystem: null } } },
      modified: ui.tabs.ecosystem !== null,
      keywords: ['ecosystem', 'mcp', 'skills', 'lsp', 'configs', 'rules', 'tab'],
      hint: 'Show Ecosystem (MCP/Skills/LSP/Configs) tab in the top bar (always in Command Palette).',
    },

    // ── Appearance ──
    {
      key: 'theme',
      categoryId: 'appearance',
      section: 'Appearance',
      kind: 'theme',
      label: 'Color Theme',
      value: cfg.theme || DEFAULT_CONFIG.theme,
      effectiveValue: effectiveThemeId,
      displayValue: themeDisplay,
      defaultValue: DEFAULT_CONFIG.theme,
      resetPatch: { theme: DEFAULT_CONFIG.theme },
      modified: (cfg.theme || DEFAULT_CONFIG.theme) !== DEFAULT_CONFIG.theme,
      isSessionOverride: hasThemeOverride,
      overrideSource: hasThemeOverride ? themeSource : null,
      overrideLocked: false,
      keywords: ['theme', 'color', 'palette', 'skin', 'dark', 'light', 'appearance'],
      hint: hasThemeOverride
        ? `Overridden for this session by ${themeSource}. Open [t] Theme Selector or Backspace to save a new default.`
        : 'Open the live-preview [t] Theme Selector to preview and save a color theme.',
    },
    {
      key: 'noColor',
      categoryId: 'appearance',
      section: 'Appearance',
      kind: 'boolean',
      label: 'No-Color Mode',
      value: savedNoColor,
      effectiveValue: effectiveNoColor,
      displayValue: noColorDisplay,
      defaultValue: DEFAULT_CONFIG.noColor,
      resetPatch: { noColor: DEFAULT_CONFIG.noColor },
      modified: savedNoColor !== Boolean(DEFAULT_CONFIG.noColor),
      isSessionOverride: hasNoColorOverride,
      overrideSource: hasNoColorOverride ? noColorSource : null,
      overrideLocked: noColorLocked,
      keywords: ['no-color', 'color', 'monochrome', 'ansi', 'accessibility', 'plain'],
      hint: hasNoColorOverride
        ? `Overridden for this session by ${noColorSource} (saved default: ${savedNoColor ? 'ON' : 'OFF'}). Toggling updates saved config.`
        : 'Disable ANSI colors in CLI & TUI (overridden by --color, --no-color, NO_COLOR, HM_NO_COLOR, or FORCE_COLOR).',
    },
    {
      key: 'icons',
      categoryId: 'appearance',
      section: 'Appearance',
      kind: 'enum',
      options: ICON_MODES,
      label: 'Icon Set',
      value: iconVal,
      effectiveValue: effectiveIcons,
      displayValue: iconsDisplay,
      defaultValue: DEFAULT_CONFIG.icons,
      resetPatch: { icons: DEFAULT_CONFIG.icons },
      modified: iconVal !== DEFAULT_CONFIG.icons,
      isCliOverride: hasIconsOverride,
      isSessionOverride: hasIconsOverride,
      overrideSource: hasIconsOverride ? iconsSource : null,
      overrideLocked: false,
      keywords: ['icons', 'glyphs', 'nerd', 'unicode', 'ascii', 'font', 'borders'],
      hint: hasIconsOverride
        ? `Overridden for this session by ${iconsSource}. Changing applies live and updates saved default.`
        : 'Icon & border glyphs: auto (detect Nerd Font), nerd, unicode, or ascii (7-bit safe).',
    },
    {
      key: 'reducedMotion',
      categoryId: 'appearance',
      section: 'Appearance',
      kind: 'boolean',
      label: 'Reduced Motion',
      value: Boolean(cfg.reducedMotion),
      displayValue: cfg.reducedMotion ? 'ON' : 'OFF',
      defaultValue: DEFAULT_CONFIG.reducedMotion,
      resetPatch: { reducedMotion: DEFAULT_CONFIG.reducedMotion },
      modified: Boolean(cfg.reducedMotion) !== Boolean(DEFAULT_CONFIG.reducedMotion),
      keywords: ['motion', 'reduced', 'animation', 'spinner', 'accessibility', 'a11y'],
      hint: 'Replace animated spinners with calm static status indicators.',
    },
    {
      key: 'mouse',
      categoryId: 'appearance',
      section: 'Appearance',
      kind: 'boolean',
      label: 'Mouse Support',
      value: savedMouse,
      effectiveValue: effectiveMouse,
      displayValue: mouseDisplay,
      defaultValue: DEFAULT_CONFIG.mouse,
      resetPatch: { mouse: DEFAULT_CONFIG.mouse },
      modified: savedMouse !== Boolean(DEFAULT_CONFIG.mouse),
      isCliOverride: hasMouseOverride,
      isSessionOverride: hasMouseOverride,
      overrideSource: hasMouseOverride ? mouseSource : null,
      overrideLocked: false,
      keywords: ['mouse', 'click', 'scroll', 'wheel', 'selection'],
      hint: hasMouseOverride
        ? `Overridden for this session by ${mouseSource}. Toggling applies live and updates saved default.`
        : 'Enable mouse clicks and wheel scrolling in the TUI (disable for native text selection).',
    },
    {
      key: 'oscProgress',
      categoryId: 'appearance',
      section: 'Appearance',
      kind: 'boolean',
      label: 'Taskbar Progress (OSC 9;4)',
      value: savedOsc,
      effectiveValue: effectiveOsc,
      displayValue: oscDisplay,
      defaultValue: DEFAULT_CONFIG.oscProgress,
      resetPatch: { oscProgress: DEFAULT_CONFIG.oscProgress },
      modified: savedOsc !== Boolean(DEFAULT_CONFIG.oscProgress),
      isSessionOverride: hasOscOverride,
      overrideSource: hasOscOverride ? oscSource : null,
      overrideLocked: oscLocked,
      keywords: ['osc', 'taskbar', 'progress', 'terminal'],
      hint: hasOscOverride
        ? `Overridden for this session by ${oscSource} (saved default: ${savedOsc ? 'ON' : 'OFF'}). Toggling updates saved config.`
        : 'Emit OSC 9;4 terminal taskbar/tab progress during scans & updates (overridden by HM_OSC_PROGRESS=0|1).',
    },

    // ── Updates & Harnesses ──
    {
      key: 'detectDesktopApps',
      categoryId: 'updates',
      section: 'Updates & Harnesses',
      kind: 'boolean',
      label: 'Detect Desktop Apps',
      value: Boolean(cfg.detectDesktopApps),
      displayValue: cfg.detectDesktopApps ? 'ON' : 'OFF',
      defaultValue: DEFAULT_CONFIG.detectDesktopApps,
      resetPatch: { detectDesktopApps: DEFAULT_CONFIG.detectDesktopApps },
      modified: Boolean(cfg.detectDesktopApps) !== Boolean(DEFAULT_CONFIG.detectDesktopApps),
      keywords: ['desktop', 'apps', 'companion', 'gui', 'scan', 'detect'],
      hint: 'Scan companion desktop AI apps alongside CLI harnesses (Enter/Space to toggle).',
    },
    {
      key: 'keepLatestOldBackup',
      categoryId: 'updates',
      section: 'Updates & Harnesses',
      kind: 'boolean',
      label: 'Keep Latest .old Backup',
      value: Boolean(cfg.keepLatestOldBackup),
      displayValue: cfg.keepLatestOldBackup ? 'ON' : 'OFF',
      defaultValue: DEFAULT_CONFIG.keepLatestOldBackup,
      resetPatch: { keepLatestOldBackup: DEFAULT_CONFIG.keepLatestOldBackup },
      modified: Boolean(cfg.keepLatestOldBackup) !== Boolean(DEFAULT_CONFIG.keepLatestOldBackup),
      keywords: ['backup', 'old', 'rollback', 'cleanup', 'doctor', 'retention'],
      hint: 'Retain 1 newest .old binary per harness during Doctor cleanup for quick rollback.',
    },
    {
      key: 'pinnedVersions',
      categoryId: 'updates',
      section: 'Updates & Harnesses',
      kind: 'pin-picker',
      label: 'Pinned Versions',
      value: cfg.pinnedVersions || {},
      displayValue: pinnedEntries.length > 0 ? `${pinnedEntries.length} pinned` : 'None',
      defaultValue: {},
      resetPatch: { pinnedVersions: {} },
      modified: pinnedEntries.length > 0,
      keywords: ['pin', 'pinned', 'version', 'lock', 'skip', 'updates'],
      hint: 'Enter to pin installed harness versions (skips updates) or unpin existing pins.',
    },
    {
      key: 'ignoredHarnesses',
      categoryId: 'updates',
      section: 'Updates & Harnesses',
      kind: 'ignore-picker',
      label: 'Ignored Harnesses',
      value: ignoredList,
      displayValue: ignoredList.length > 0 ? `${ignoredList.length} ignored` : 'None',
      defaultValue: [],
      resetPatch: { ignoredHarnesses: [] },
      modified: ignoredList.length > 0,
      keywords: ['ignore', 'ignored', 'skip', 'bulk', 'updates', 'harnesses', 'mute'],
      hint: 'Enter to ignore or unignore specific harnesses during bulk updates.',
    },

    // ── Catalog & Advanced ──
    {
      key: 'discoverLimitPerCategory',
      categoryId: 'advanced',
      section: 'Catalog & Advanced',
      kind: 'enum',
      options: DISCOVER_LIMIT_OPTIONS,
      label: 'Discover Limit / Category',
      value: discoverLimit,
      displayValue: formatDiscoverLimit(discoverLimit),
      defaultValue: DEFAULT_CONFIG.discoverLimitPerCategory,
      resetPatch: { discoverLimitPerCategory: DEFAULT_CONFIG.discoverLimitPerCategory },
      modified: discoverLimit !== DEFAULT_CONFIG.discoverLimitPerCategory,
      keywords: ['discover', 'limit', 'category', 'cap', 'catalog', 'items'],
      hint: 'Max entries shown per category in Discover: 5, 10, 15, 20, 30, or All (0).',
    },
    {
      key: 'discoverCategoryBreakdown',
      categoryId: 'advanced',
      section: 'Catalog & Advanced',
      kind: 'boolean',
      label: 'Discover Category Breakdown',
      value: discoverCategoryBreakdown,
      displayValue: discoverCategoryBreakdown ? 'ON' : 'OFF',
      defaultValue: DEFAULT_CONFIG.discoverCategoryBreakdown,
      resetPatch: { discoverCategoryBreakdown: DEFAULT_CONFIG.discoverCategoryBreakdown },
      modified: discoverCategoryBreakdown !== DEFAULT_CONFIG.discoverCategoryBreakdown,
      keywords: ['discover', 'category', 'categories', 'subcategory', 'accordion', 'breakdown', 'groups'],
      hint: 'Show sub-category accordion/pills and group dividers across all Discover types.',
    },
    {
      key: 'registryUrl',
      categoryId: 'advanced',
      section: 'Catalog & Advanced',
      kind: 'url',
      label: 'Custom Registry URL',
      value: cfg.registryUrl || null,
      displayValue: formatRegistryUrlSummary(cfg.registryUrl),
      defaultValue: null,
      resetPatch: { registryUrl: null },
      modified: Boolean(typeof cfg.registryUrl === 'string' && cfg.registryUrl.trim()),
      keywords: ['registry', 'url', 'catalog', 'https', 'mirror', 'custom'],
      hint: 'Enter to edit custom https:// registry.json URL · Backspace/r to reset to default.',
    },
    {
      key: 'networkTimeout',
      categoryId: 'advanced',
      section: 'Catalog & Advanced',
      kind: 'enum',
      options: NETWORK_TIMEOUT_OPTIONS,
      label: 'Network Timeout',
      value: savedTimeout,
      effectiveValue: effectiveTimeout,
      displayValue: timeoutDisplay,
      defaultValue: DEFAULT_CONFIG.networkTimeout,
      resetPatch: { networkTimeout: DEFAULT_CONFIG.networkTimeout },
      modified: savedTimeout !== DEFAULT_CONFIG.networkTimeout,
      isSessionOverride: hasTimeoutOverride,
      overrideSource: hasTimeoutOverride ? timeoutSource : null,
      overrideLocked: timeoutLocked,
      keywords: ['network', 'timeout', 'http', 'fetch', 'ms', 'seconds', 'proxy'],
      hint: hasTimeoutOverride
        ? `Overridden for this session by ${timeoutSource} (saved default: ${formatNetworkTimeout(savedTimeout)}). Changing updates saved config.`
        : 'Default outbound network timeout: Auto (per-op), 5s, 10s, 15s, 30s, 60s, or 120s (below --timeout & HM_TIMEOUT).',
    },
    {
      key: 'offlineMode',
      categoryId: 'advanced',
      section: 'Catalog & Advanced',
      kind: 'boolean',
      label: 'Offline Mode',
      value: savedOffline,
      effectiveValue: effectiveOffline,
      displayValue: offlineDisplay,
      defaultValue: DEFAULT_CONFIG.offlineMode,
      resetPatch: { offlineMode: DEFAULT_CONFIG.offlineMode },
      modified: savedOffline !== Boolean(DEFAULT_CONFIG.offlineMode),
      isSessionOverride: hasOfflineOverride,
      overrideSource: hasOfflineOverride ? offlineSource : null,
      overrideLocked: offlineLocked,
      keywords: ['offline', 'network', 'privacy', 'airgap', 'kill-switch', 'socket', 'http'],
      hint: hasOfflineOverride
        ? `Overridden for this session by ${offlineSource} (saved default: ${savedOffline ? 'ON' : 'OFF'}). Toggling updates saved config.`
        : 'Block all outbound HTTP(S) network requests (overridden by --offline and HM_OFFLINE=0|1).',
    },
    {
      key: 'useGithubToken',
      categoryId: 'advanced',
      section: 'Catalog & Advanced',
      kind: 'boolean',
      label: 'Use Shell GitHub Token',
      value: savedGithubToken,
      effectiveValue: effectiveGithubToken,
      displayValue: githubTokenDisplay,
      defaultValue: DEFAULT_CONFIG.useGithubToken,
      resetPatch: { useGithubToken: DEFAULT_CONFIG.useGithubToken },
      modified: savedGithubToken !== Boolean(DEFAULT_CONFIG.useGithubToken),
      isSessionOverride: hasGithubTokenOverride,
      overrideSource: hasGithubTokenOverride ? githubTokenSource : null,
      overrideLocked: githubTokenLocked,
      keywords: ['github', 'token', 'gh_token', 'github_token', 'auth', 'privacy', 'rate-limit', 'api'],
      hint: hasGithubTokenOverride
        ? `Overridden for this session by ${githubTokenSource} (saved default: ${savedGithubToken ? 'ON' : 'OFF'}). Toggling updates saved config.`
        : 'Attach ambient GITHUB_TOKEN/GH_TOKEN strictly to api.github.com for higher rate limits (override with HM_NO_GITHUB_AUTH=1).',
    },
    {
      key: 'showWhatsNew',
      categoryId: 'advanced',
      section: 'Catalog & Advanced',
      kind: 'boolean',
      label: "Show What's New on Upgrade",
      value: Boolean(cfg.showWhatsNew),
      displayValue: cfg.showWhatsNew ? 'ON' : 'OFF',
      defaultValue: DEFAULT_CONFIG.showWhatsNew,
      resetPatch: { showWhatsNew: DEFAULT_CONFIG.showWhatsNew },
      modified: Boolean(cfg.showWhatsNew) !== Boolean(DEFAULT_CONFIG.showWhatsNew),
      keywords: ['whats', 'new', 'changelog', 'upgrade', 'release', 'welcome'],
      hint: "Show the brief What's New release summary once after upgrading harness-mgr.",
    },
    {
      key: 'bugReportEnabled',
      categoryId: 'advanced',
      section: 'Catalog & Advanced',
      kind: 'boolean',
      label: 'In-App Bug Reporting',
      value: Boolean(cfg.bugReportEnabled),
      displayValue: cfg.bugReportEnabled ? 'ON' : 'OFF',
      defaultValue: DEFAULT_CONFIG.bugReportEnabled,
      resetPatch: { bugReportEnabled: DEFAULT_CONFIG.bugReportEnabled },
      modified: Boolean(cfg.bugReportEnabled) !== Boolean(DEFAULT_CONFIG.bugReportEnabled),
      keywords: ['bug', 'report', 'github', 'issue', 'gh', 'privacy', 'outbound', 'feedback'],
      hint: 'Allow opening pre-filled GitHub issues or submitting via gh CLI from the bug report preview.',
    },
    {
      key: 'autoBackupEnabled',
      categoryId: 'advanced',
      section: 'Catalog & Advanced',
      kind: 'boolean',
      label: 'Automatic Backups',
      value: cfg.autoBackupEnabled !== false,
      displayValue: cfg.autoBackupEnabled !== false ? 'ON' : 'OFF',
      defaultValue: DEFAULT_CONFIG.autoBackupEnabled,
      resetPatch: { autoBackupEnabled: DEFAULT_CONFIG.autoBackupEnabled },
      modified: (cfg.autoBackupEnabled !== false) !== DEFAULT_CONFIG.autoBackupEnabled,
      keywords: ['auto', 'backup', 'snapshot', 'restore', 'safety'],
      hint: 'Snapshot changed configs in the background. Restore is always manual.',
    },
    {
      key: 'autoBackupIntervalHours',
      categoryId: 'advanced',
      section: 'Catalog & Advanced',
      kind: 'enum',
      options: [1, 6, 12, 24, 48, 168],
      label: 'Automatic Backup Interval',
      value: cfg.autoBackupIntervalHours ?? DEFAULT_CONFIG.autoBackupIntervalHours,
      displayValue: `${cfg.autoBackupIntervalHours ?? DEFAULT_CONFIG.autoBackupIntervalHours}h`,
      defaultValue: DEFAULT_CONFIG.autoBackupIntervalHours,
      resetPatch: { autoBackupIntervalHours: DEFAULT_CONFIG.autoBackupIntervalHours },
      modified:
        (cfg.autoBackupIntervalHours ?? DEFAULT_CONFIG.autoBackupIntervalHours) !== DEFAULT_CONFIG.autoBackupIntervalHours,
      keywords: ['auto', 'backup', 'interval', 'hours', 'cooldown', 'frequency'],
      hint: 'Minimum hours between automatic snapshots.',
    },
    {
      key: 'remoteControlEnabled',
      categoryId: 'advanced',
      section: 'Catalog & Advanced',
      kind: 'boolean',
      label: 'Remote Control',
      value: cfg.remoteControlEnabled !== false,
      displayValue: cfg.remoteControlEnabled !== false ? 'ON' : 'OFF',
      defaultValue: DEFAULT_CONFIG.remoteControlEnabled,
      resetPatch: { remoteControlEnabled: DEFAULT_CONFIG.remoteControlEnabled },
      modified: cfg.remoteControlEnabled === false,
      keywords: ['remote', 'control', 'kill', 'switch', 'disable', 'lan', 'server', 'security', 'privacy'],
      hint: 'Hard switch for `hm remote` and --remote-* flags. OFF closes a running server. HM_NO_REMOTE=1 always wins.',
    },
    {
      key: 'activityLogEnabled',
      categoryId: 'advanced',
      section: 'Catalog & Advanced',
      kind: 'boolean',
      label: 'Persistent Activity Log',
      value: Boolean(cfg.activityLogEnabled),
      displayValue: cfg.activityLogEnabled ? 'ON' : 'OFF',
      defaultValue: DEFAULT_CONFIG.activityLogEnabled,
      resetPatch: { activityLogEnabled: DEFAULT_CONFIG.activityLogEnabled },
      modified: Boolean(cfg.activityLogEnabled) !== Boolean(DEFAULT_CONFIG.activityLogEnabled),
      keywords: ['activity', 'log', 'history', 'audit', 'privacy', 'notices', 'jsonl'],
      hint: 'Record secret-redacted install/update/repair/backup/config history on disk for `hm log` and the Activity & Notices popup.',
    },
    {
      key: 'shareEnvironmentId',
      categoryId: 'advanced',
      section: 'Catalog & Advanced',
      kind: 'boolean',
      label: 'Share Environment GUID',
      value: cfg.shareEnvironmentId !== false,
      displayValue: cfg.shareEnvironmentId !== false ? 'ON' : 'OFF',
      defaultValue: DEFAULT_CONFIG.shareEnvironmentId,
      resetPatch: { shareEnvironmentId: DEFAULT_CONFIG.shareEnvironmentId },
      modified: Boolean(cfg.shareEnvironmentId !== false) !== Boolean(DEFAULT_CONFIG.shareEnvironmentId),
      keywords: ['guid', 'uuid', 'environment', 'id', 'diagnostics', 'privacy', 'opt-out', 'remote'],
      hint: 'Include this environment random UUID in redacted diagnostics, bug reports, and remote info (opt out anytime).',
    },
    {
      key: 'shareSystemInfo',
      categoryId: 'advanced',
      section: 'Catalog & Advanced',
      kind: 'boolean',
      label: 'Share OS & System Info',
      value: cfg.shareSystemInfo !== false,
      displayValue: cfg.shareSystemInfo !== false ? 'ON' : 'OFF',
      defaultValue: DEFAULT_CONFIG.shareSystemInfo,
      resetPatch: { shareSystemInfo: DEFAULT_CONFIG.shareSystemInfo },
      modified: Boolean(cfg.shareSystemInfo !== false) !== Boolean(DEFAULT_CONFIG.shareSystemInfo),
      keywords: ['os', 'system', 'node', 'platform', 'diagnostics', 'privacy', 'opt-out', 'hardware'],
      hint: 'Include transparent OS release, Node/V8 versions, CPU/RAM counts, and terminal info in bug reports & diagnostics.',
    },
    {
      key: 'environmentId',
      categoryId: 'advanced',
      section: 'Catalog & Advanced',
      kind: 'action',
      label: 'Environment GUID',
      value: cfg.environmentId || null,
      displayValue: cfg.environmentId
        ? `${String(cfg.environmentId).slice(0, 8)}... (Enter: regenerate)`
        : 'Not set (Enter: regenerate)',
      defaultValue: DEFAULT_CONFIG.environmentId,
      resetPatch: { environmentId: null },
      modified: Boolean(cfg.environmentId),
      keywords: ['guid', 'uuid', 'environment', 'id', 'regenerate', 'reset', 'system', 'remote'],
      hint: 'Random UUIDv4 for this hm environment (not hardware-derived). Press Enter to regenerate or Backspace/r to clear.',
    },
    {
      key: 'openWelcome',
      categoryId: 'advanced',
      section: 'Catalog & Advanced',
      kind: 'action',
      label: "Open Welcome / What's New",
      value: null,
      displayValue: 'Open',
      defaultValue: null,
      resetPatch: null,
      modified: false,
      keywords: ['welcome', 'setup', 'onboarding', 'whats new', 'changelog', 'wizard'],
      hint: "Reopen the Welcome setup and What's New modal anytime.",
    },
    {
      key: 'openAbout',
      categoryId: 'advanced',
      section: 'Catalog & Advanced',
      kind: 'action',
      label: 'About harness-mgr',
      value: null,
      displayValue: 'Open',
      defaultValue: null,
      resetPatch: null,
      modified: false,
      keywords: ['about', 'version', 'license', 'info', 'update', 'homepage'],
      hint: 'Version, update status, license, runtime, and redacted paths.',
    },
    {
      key: 'customHarnesses',
      categoryId: 'advanced',
      section: 'Catalog & Advanced',
      kind: 'config-file',
      label: 'Custom Harnesses',
      value: customList,
      displayValue: `${customList.length} ${customList.length === 1 ? 'entry' : 'entries'}`,
      defaultValue: [],
      resetPatch: null,
      modified: customList.length > 0,
      keywords: ['custom', 'harnesses', 'json', 'config', 'definitions', 'reveal'],
      hint: 'Press Enter or [o] to reveal config.json in your file manager to configure customHarnesses.',
    },
    {
      key: 'updateOverrides',
      categoryId: 'advanced',
      section: 'Catalog & Advanced',
      kind: 'config-file',
      label: 'Update Overrides',
      value: cfg.updateOverrides || {},
      displayValue: `${overrideEntries.length} ${overrideEntries.length === 1 ? 'override' : 'overrides'}`,
      defaultValue: {},
      resetPatch: null,
      modified: overrideEntries.length > 0,
      keywords: ['override', 'overrides', 'update', 'commands', 'config', 'json', 'reveal'],
      hint: 'Press Enter or [o] to reveal config.json in your file manager to configure updateOverrides.',
    },
    {
      key: 'autoSyncSkills',
      categoryId: 'advanced',
      section: 'Catalog & Advanced',
      kind: 'boolean',
      label: 'Auto-Sync Skills After Updates',
      value: Boolean(cfg.autoSyncSkills),
      displayValue: cfg.autoSyncSkills ? 'ON' : 'OFF',
      defaultValue: DEFAULT_CONFIG.autoSyncSkills,
      resetPatch: { autoSyncSkills: DEFAULT_CONFIG.autoSyncSkills },
      modified: Boolean(cfg.autoSyncSkills) !== Boolean(DEFAULT_CONFIG.autoSyncSkills),
      keywords: ['skill', 'skills', 'sync', 'auto', 'drift', 'update', 'relink'],
      hint: 'After a skill update, relink harness copies on a strictly older version (backup first). Equal or unversioned copies only get a hint.',
    },
    {
      key: 'pinnedSkillOverrides',
      categoryId: 'advanced',
      section: 'Catalog & Advanced',
      kind: 'config-file',
      label: 'Pinned Skill Overrides',
      value: cfg.pinnedSkillOverrides || {},
      displayValue: `${skillPinCount} ${skillPinCount === 1 ? 'pin' : 'pins'}`,
      defaultValue: {},
      resetPatch: { pinnedSkillOverrides: {} },
      modified: skillPinCount > 0,
      keywords: ['skill', 'skills', 'pin', 'pinned', 'override', 'drift', 'doctor', 'keep', 'separate'],
      hint: 'Skills kept separate from Doctor > Resolve Skill Drift [K]. Press Enter or [o] to reveal config.json; reset clears all pins.',
    },
    {
      key: 'clearLocalData',
      categoryId: 'advanced',
      section: 'Catalog & Advanced',
      kind: 'clear-local-data',
      label: 'Clear Local Caches & Activity Log',
      value: null,
      displayValue: 'Clear now',
      defaultValue: null,
      resetPatch: null,
      modified: false,
      keywords: ['clear', 'wipe', 'cache', 'caches', 'activity', 'log', 'history', 'privacy', 'local', 'data'],
      hint: 'Press Enter to confirm wiping local version/inventory/registry/WSL caches and activity.jsonl (keeps config.json & backups).',
    },
    {
      key: 'resetAll',
      categoryId: 'advanced',
      section: 'Catalog & Advanced',
      kind: 'reset',
      label: 'Reset All Settings',
      value: null,
      displayValue: 'Restore defaults',
      defaultValue: null,
      resetPatch: null,
      modified: false,
      keywords: ['reset', 'defaults', 'factory', 'clear', 'restore', 'danger'],
      hint: 'Press Enter or [R] to confirm resetting all preferences back to factory defaults.',
    },
  ];
}

function scoreSettingsRow(row, query) {
  const labelScore = row.label ? fuzzyScore(query, row.label) : null;
  const secondary = [
    { text: row.key, weight: 0.9 },
    { text: row.section, weight: 0.72 },
    { text: row.displayValue, weight: 0.65 },
    { text: row.hint, weight: 0.6 },
  ];
  for (const kw of row.keywords || []) {
    secondary.push({ text: kw, weight: 0.8 });
  }

  let bestSecondary = null;
  for (const field of secondary) {
    if (!field.text) continue;
    const s = fuzzyScore(query, field.text);
    if (s !== null) {
      const weighted = s * field.weight;
      if (bestSecondary === null || weighted > bestSecondary) bestSecondary = weighted;
    }
  }

  let best = null;
  if (labelScore !== null) {
    best = labelScore * 1.15 + 160 + (bestSecondary !== null ? bestSecondary * 0.05 : 0);
  } else if (bestSecondary !== null) {
    best = bestSecondary;
  }

  const tokens = query.split(/\s+/).filter(Boolean);
  if (tokens.length > 1) {
    const allFields = [
      { text: row.label, weight: 1.15, bonus: 100 },
      ...secondary.map((f) => ({ text: f.text, weight: f.weight, bonus: 0 })),
    ];
    let sum = 0;
    let allOk = true;
    for (const tok of tokens) {
      let tokBest = null;
      for (const f of allFields) {
        if (!f.text) continue;
        const s = fuzzyScore(tok, f.text);
        if (s !== null) {
          const w = s * f.weight + f.bonus;
          if (tokBest === null || w > tokBest) tokBest = w;
        }
      }
      if (tokBest === null) {
        allOk = false;
        break;
      }
      sum += tokBest;
    }
    if (allOk) {
      const multiScore = (sum / tokens.length) * 0.92;
      if (best === null || multiScore > best) best = multiScore;
    }
  }

  return best;
}

/**
 * Return the rows currently visible in the Preferences controls pane:
 * - When `sm.searchQuery` is non-empty, fuzzy-filters across ALL categories via `fuzzyScore`.
 * - Otherwise returns the rows belonging to `SETTINGS_CATEGORIES[sm.categoryIdx]`.
 */
export function getVisibleSettingsRows(sm, currentThemeName, prebuiltRows = null) {
  const allRows = Array.isArray(prebuiltRows) ? prebuiltRows : getSettingsRows(sm, currentThemeName);
  const query = typeof sm?.searchQuery === 'string' ? sm.searchQuery.trim() : '';
  if (query) {
    const scored = [];
    for (let i = 0; i < allRows.length; i++) {
      const s = scoreSettingsRow(allRows[i], query);
      if (s !== null) scored.push({ row: allRows[i], score: s, idx: i });
    }
    scored.sort((a, b) => b.score - a.score || a.idx - b.idx);
    return scored.map((entry) => entry.row);
  }
  const activeCat = SETTINGS_CATEGORIES[getClampedCategoryIdx(sm)] || SETTINGS_CATEGORIES[0];
  return allRows.filter((row) => row.categoryId === activeCat.id);
}

function getPinPickerItems(sm) {
  const pinnedMap = sm?.configSnapshot?.pinnedVersions || {};
  const byId = new Map();

  for (const h of sm?.harnesses || []) {
    if (!h || !h.id) continue;
    const isPinned = Boolean(pinnedMap[h.id]);
    const isInstalled = h.installed !== undefined ? Boolean(h.installed) : Boolean(h.installedVersion);
    if (!isInstalled && !isPinned) continue;
    byId.set(h.id, {
      id: h.id,
      name: sanitizeText(h.name || h.id),
      installed: isInstalled,
      installedVersion: h.installedVersion ? sanitizeText(h.installedVersion) : null,
      pinnedVersion: pinnedMap[h.id] ? sanitizeText(pinnedMap[h.id]) : null,
    });
  }

  for (const [id, ver] of Object.entries(pinnedMap)) {
    if (!byId.has(id)) {
      byId.set(id, {
        id,
        name: sanitizeText(id),
        installed: false,
        installedVersion: null,
        pinnedVersion: sanitizeText(ver),
      });
    }
  }

  return Array.from(byId.values()).sort((a, b) => {
    if (a.installed !== b.installed) return a.installed ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

function getIgnorePickerItems(sm) {
  const ignoredSet = new Set(normalizeIgnoredList(sm?.configSnapshot?.ignoredHarnesses));
  const byId = new Map();

  for (const h of sm?.harnesses || []) {
    if (!h || !h.id) continue;
    const normId = String(h.id).trim().toLowerCase();
    if (!normId || byId.has(normId)) continue;
    byId.set(normId, {
      id: h.id,
      name: sanitizeText(h.name || h.id),
      installed: h.installed !== undefined ? Boolean(h.installed) : Boolean(h.installedVersion),
      installedVersion: h.installedVersion ? sanitizeText(h.installedVersion) : null,
      ignored: ignoredSet.has(normId),
    });
  }

  for (const normId of ignoredSet) {
    if (!byId.has(normId)) {
      byId.set(normId, {
        id: normId,
        name: sanitizeText(normId),
        installed: false,
        installedVersion: null,
        ignored: true,
      });
    }
  }

  return Array.from(byId.values()).sort((a, b) => {
    if (a.installed !== b.installed) return a.installed ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

function computeScrollWindow(selected, totalItems, maxVisible, prevScrollStart = 0) {
  if (totalItems <= 0 || maxVisible <= 0) {
    return { selected: 0, scrollStart: 0, visibleCount: 0 };
  }
  const sel = Math.max(0, Math.min(selected || 0, totalItems - 1));
  const cap = Math.max(1, Math.min(totalItems, maxVisible));
  let start = Math.max(0, Math.min(prevScrollStart || 0, Math.max(0, totalItems - cap)));
  if (sel < start) start = sel;
  if (sel >= start + cap) start = sel - cap + 1;
  start = Math.max(0, Math.min(start, Math.max(0, totalItems - cap)));
  return { selected: sel, scrollStart: start, visibleCount: Math.min(cap, totalItems - start) };
}

function getBoxDimensions(totalW, totalH, isMain = false) {
  const safeW = Math.max(6, Number.isFinite(totalW) ? Math.floor(totalW) : 80);
  const safeH = Math.max(5, Number.isFinite(totalH) ? Math.floor(totalH) : 24);
  const preferredW = isMain
    ? safeW >= 76
      ? Math.min(98, Math.max(76, safeW - 4))
      : Math.min(safeW, Math.max(40, safeW - 2))
    : Math.min(86, Math.max(64, safeW - 6));
  const boxW = Math.max(6, Math.min(safeW, preferredW));
  const innerW = Math.max(4, boxW - 2);
  const maxInnerH = Math.max(3, safeH - 2);
  return { safeW, safeH, boxW, innerW, maxBoxH: safeH, maxInnerH };
}

export function getMainBodyLayout(dims, visibleCount) {
  const isTwoPane = dims.safeW >= 76 && dims.boxW >= 76;
  const showHintLine = dims.maxInnerH >= (isTwoPane ? 9 : 10);
  const fixedLines = (isTwoPane ? 4 : 5) + (showHintLine ? 1 : 0);
  const maxBodyH = Math.max(1, dims.maxInnerH - fixedLines);
  const desiredBodyH = isTwoPane
    ? Math.max(SETTINGS_CATEGORIES.length, Math.min(Math.max(visibleCount, 1), maxBodyH))
    : Math.max(1, visibleCount);
  const bodyH = Math.max(1, Math.min(maxBodyH, desiredBodyH));
  return { isTwoPane, showHintLine, fixedLines, maxBodyH, bodyH };
}

function getMainBodyHeight(dims, visibleCount) {
  return getMainBodyLayout(dims, visibleCount).bodyH;
}

export function getPickerVisibleHeight(dims, itemCount) {
  const fixedLines = 4; // header + rule + rule + footer
  return Math.max(1, Math.min(Math.max(1, itemCount), dims.maxInnerH - fixedLines));
}

function syncMainScroll(sm, count, opts = {}) {
  if (count <= 0) {
    sm.selected = 0;
    sm.scrollStart = 0;
    return;
  }
  const dims = getBoxDimensions(opts?.totalW, opts?.totalH, true);
  const cap = Number.isFinite(opts?.maxVisible)
    ? Math.max(1, Math.floor(opts.maxVisible))
    : getMainBodyHeight(dims, count);
  const win = computeScrollWindow(sm.selected, count, cap, sm.scrollStart);
  sm.selected = win.selected;
  sm.scrollStart = win.scrollStart;
}

function syncSubScroll(sm, count, opts = {}) {
  if (count <= 0) {
    sm.subSelected = 0;
    sm.subScrollStart = 0;
    return;
  }
  const dims = getBoxDimensions(opts?.totalW, opts?.totalH, false);
  const cap = Number.isFinite(opts?.maxVisible)
    ? Math.max(1, Math.floor(opts.maxVisible))
    : getPickerVisibleHeight(dims, count);
  const win = computeScrollWindow(sm.subSelected, count, cap, sm.subScrollStart);
  sm.subSelected = win.selected;
  sm.subScrollStart = win.scrollStart;
}

function ruleLine(innerW) {
  return ' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2)));
}

function formatMainValue(row, valMaxW, g) {
  switch (row.kind) {
    case 'boolean':
      if (row.isSessionOverride) {
        const effOn = typeof row.effectiveValue === 'boolean' ? row.effectiveValue : Boolean(row.value);
        const icon = effOn ? icons.ok : icons.avail;
        return theme.warn(`${icon} ${clipText(row.displayValue, Math.max(6, valMaxW - 2))}`);
      }
      return row.value
        ? theme.ok(c.bold(`${icons.ok} ON`))
        : theme.muted(`${icons.avail} OFF`);
    case 'tri-bool':
      if (row.value === true) return theme.ok(c.bold(`${g.left} ON ${g.right}`));
      if (row.value === false) return theme.warn(`${g.left} OFF ${g.right}`);
      return theme.subtle(`${g.left} ${clipText(row.displayValue, Math.max(6, valMaxW - 4))} ${g.right}`);
    case 'tri-inspector':
      if (row.value === 'split' || row.value === 'popup') {
        return theme.accent2(c.bold(`${g.left} ${row.displayValue} ${g.right}`));
      }
      return theme.subtle(`${g.left} ${clipText(row.displayValue, Math.max(6, valMaxW - 4))} ${g.right}`);
    case 'locked':
      return theme.muted(`${icons.ok} ${clipText(row.displayValue, Math.max(6, valMaxW - 2))}`);
    case 'enum':
      return row.isCliOverride || row.isSessionOverride
        ? theme.warn(`${g.left} ${clipText(row.displayValue, Math.max(6, valMaxW - 4))} ${g.right}`)
        : theme.accent2(`${g.left} ${clipText(row.displayValue, Math.max(6, valMaxW - 4))} ${g.right}`);
    case 'theme':
      return `${(row.isSessionOverride ? theme.warn : theme.accent)(clipText(row.displayValue, Math.max(8, valMaxW - 5)))} ${theme.muted('[t]')}`;
    case 'url':
      return row.value
        ? theme.accent2(clipText(row.displayValue, Math.max(8, valMaxW)))
        : theme.muted('Default (GitHub)');
    case 'pin-picker':
      return Object.keys(row.value || {}).length > 0
        ? `${theme.accent2(row.displayValue)} ${theme.muted(g.arrowR)}`
        : `${theme.muted('None')} ${theme.muted(g.arrowR)}`;
    case 'ignore-picker':
      return Array.isArray(row.value) && row.value.length > 0
        ? `${theme.warn(row.displayValue)} ${theme.muted(g.arrowR)}`
        : `${theme.muted('None')} ${theme.muted(g.arrowR)}`;
    case 'action':
      return `${theme.accent2(row.displayValue)} ${theme.muted(g.arrowR)}`;
    case 'config-file': {
      const count = Array.isArray(row.value) ? row.value.length : Object.keys(row.value || {}).length;
      const badge = count > 0 ? theme.accent2(row.displayValue) : theme.muted(row.displayValue);
      return `${badge} ${theme.muted(`${g.sep} [o] reveal`)}`;
    }
    case 'clear-local-data':
      return `${theme.warn(`${icons.warn} ${row.displayValue}`)}`;
    case 'reset':
      return `${theme.err(`${icons.warn} ${row.displayValue}`)} ${theme.muted('[R]')}`;
    default:
      return theme.subtle(clipText(String(row.displayValue || ''), valMaxW));
  }
}

function formatSearchHeader(sm, innerW, matchCount, cfgPath, g) {
  const rawQuery = sanitizeText(sm.searchQuery || '');
  const prompt = ` ${theme.accent('/')} `;
  if (sm.searchMode) {
    const suffix = theme.muted(`  (Esc clear ${g.sep} Enter items)`);
    const suffixW = innerW >= 54 ? visibleLength(suffix) : 0;
    const avail = Math.max(6, innerW - visibleLength(prompt) - visibleLength(g.cursor) - suffixW - 1);
    let shown = rawQuery;
    if (visibleLength(shown) > avail) {
      const graphemes = Array.from(segmentGraphemes(shown));
      let tail = '';
      for (let i = graphemes.length - 1; i >= 0; i--) {
        const next = graphemes[i] + tail;
        if (visibleLength(g.ellipsis + next) > avail) break;
        tail = next;
      }
      shown = g.ellipsis + tail;
    }
    const left = shown
      ? `${prompt}${c.bold(theme.text(shown))}${theme.accent(g.cursor)}`
      : `${prompt}${theme.accent(g.cursor)}${theme.muted(' Type to search all settings...')}`;
    return clipText(suffixW > 0 ? padCell(left, innerW - suffixW) + suffix : left, innerW);
  }
  if (rawQuery.trim()) {
    const badge = matchCount === 1 ? '1 match' : `${matchCount} matches`;
    const line = `${prompt}${c.bold(theme.text(rawQuery))}  ${theme.accent2(badge)} ${theme.muted(`${g.sep} Esc clear`)}`;
    return clipText(line, innerW);
  }
  const rightMeta =
    innerW >= 68
      ? `${theme.subtle(`Instant save ${g.sep}`)} ${theme.muted(cfgPath)}`
      : theme.subtle('Instant save');
  const leftHint = `${prompt}${theme.muted('Search preferences (press /)')}`;
  const leftW = visibleLength(leftHint);
  const rightW = visibleLength(rightMeta);
  if (leftW + rightW + 2 <= innerW) {
    return leftHint + ' '.repeat(innerW - leftW - rightW - 1) + rightMeta + ' ';
  }
  return clipText(leftHint, innerW);
}

function formatPaneHeaderRule(label, width, active) {
  const w = Math.max(4, width);
  const ruleCol = active ? theme.borderFocus : theme.border;
  const text = clipText(label, Math.max(1, w - 4));
  const styled = active ? c.bold(theme.accent(text)) : theme.muted(text);
  const textW = visibleLength(styled);
  const lead = ruleCol(BOX.h);
  const trailW = Math.max(0, w - 1 - 1 - textW - 1);
  const trail = trailW > 0 ? ruleCol(BOX.h.repeat(trailW)) : '';
  return padCell(`${lead} ${styled} ${trail}`, w);
}

function formatControlRow(row, isSel, isItemsFocused, paneW, showCatTag, g, searchQuery = '') {
  const prefix = isSel && isItemsFocused ? theme.accent(` ${icons.pointer} `) : '   ';
  const modMark = row.modified ? `${theme.accent(g.dot)} ` : '  ';
  const prefixW = visibleLength(prefix) + visibleLength(modMark);
  const catShort = showCatTag ? CATEGORY_MAP.get(row.categoryId)?.shortLabel || '' : '';
  const catTag = catShort ? theme.muted(`[${catShort}] `) : '';
  const catTagW = visibleLength(catTag);

  const usableW = Math.max(10, paneW - prefixW);
  const labelW = Math.min(28, Math.max(12, Math.floor(usableW * 0.54)));
  const valMaxW = Math.max(8, usableW - labelW);

  const labelBudget = Math.max(6, labelW - catTagW - 1);
  const rawLabel = clipText(row.label, labelBudget);
  const baseStyle =
    row.kind === 'reset'
      ? isSel && isItemsFocused
        ? (s) => c.bold(theme.err(s))
        : theme.err
      : row.kind === 'clear-local-data'
        ? isSel && isItemsFocused
          ? (s) => c.bold(theme.warn(s))
          : theme.warn
        : row.kind === 'locked'
        ? theme.muted
        : isSel && isItemsFocused
          ? (s) => c.bold(theme.text(s))
          : theme.text;
  const trimmedQuery = typeof searchQuery === 'string' ? searchQuery.trim() : '';
  const matchPositions = trimmedQuery ? findSubstringMatchPositions(rawLabel, trimmedQuery) : [];
  const labelStyled =
    matchPositions.length > 0
      ? highlightMatchedText(rawLabel, matchPositions, { baseStyle })
      : baseStyle(rawLabel);

  const valStyled = formatMainValue(row, valMaxW, g);
  const line = clipText(prefix + modMark + padCell(catTag + labelStyled, labelW) + valStyled, paneW);
  return isSel && isItemsFocused ? paintSelectedRow(line, paneW) : padCell(line, paneW);
}

function buildFooterLine(innerW, sm, g) {
  if (sm.searchMode) {
    return clipText(
      ` ${theme.keyCap(g.arrowsUD)} ${theme.subtle('Move')} ${theme.muted(g.sep)} ` +
        `${theme.keyCap('Enter')} ${theme.ok('Select')} ${theme.muted(g.sep)} ` +
        `${theme.keyCap('Ctrl+U')} ${theme.subtle('Clear')} ${theme.muted(g.sep)} ` +
        `${theme.keyCap('Esc')} ${theme.subtle('Exit search')}`,
      innerW
    );
  }
  if (innerW >= 82) {
    return clipText(
      ` ${theme.keyCap(g.arrowsUD)} ${theme.subtle('Move')} ${theme.muted(g.sep)} ` +
        `${theme.keyCap(`${g.arrowsLR}/Enter`)} ${theme.ok('Change')} ${theme.muted(g.sep)} ` +
        `${theme.keyCap('/')} ${theme.subtle('Search')} ${theme.muted(g.sep)} ` +
        `${theme.keyCap('Backspace')} ${theme.warn('Reset')} ${theme.muted(g.sep)} ` +
        `${theme.keyCap('Tab')} ${theme.subtle('Pane')} ${theme.muted(g.sep)} ` +
        `${theme.keyCap('Esc')} ${theme.subtle('Close')}`,
      innerW
    );
  }
  if (innerW >= 62) {
    return clipText(
      ` ${theme.keyCap(g.arrowsLR)}/${theme.keyCap('Enter')} ${theme.ok('Edit')} ${theme.muted(g.sep)} ` +
        `${theme.keyCap('/')} ${theme.subtle('Search')} ${theme.muted(g.sep)} ` +
        `${theme.keyCap('Bksp')} ${theme.warn('Reset')} ${theme.muted(g.sep)} ` +
        `${theme.keyCap('[/]')} ${theme.subtle('Cat')} ${theme.muted(g.sep)} ` +
        `${theme.keyCap('Esc')} ${theme.subtle('Close')}`,
      innerW
    );
  }
  return clipText(
    ` ${theme.keyCap('Enter')} ${theme.ok('Edit')} ${theme.muted(g.sep)} ` +
      `${theme.keyCap('/')} ${theme.subtle('Find')} ${theme.muted(g.sep)} ` +
      `${theme.keyCap('[/]')} ${theme.subtle('Cat')} ${theme.muted(g.sep)} ` +
      `${theme.keyCap('Esc')} ${theme.subtle('Close')}`,
    innerW
  );
}

function buildMainView(sm, dims, currentThemeName) {
  const { boxW, innerW, maxBoxH, maxInnerH } = dims;
  const g = getGlyphs();
  const allRows = getSettingsRows(sm, currentThemeName);
  const visibleRows = getVisibleSettingsRows(sm, currentThemeName, allRows);
  const cfgPath = sanitizeText(getConfigPath());
  const activeCatIdx = getClampedCategoryIdx(sm);
  const activeCat = SETTINGS_CATEGORIES[activeCatIdx] || SETTINGS_CATEGORIES[0];
  const isSearching = Boolean(typeof sm.searchQuery === 'string' && sm.searchQuery.trim());
  const { isTwoPane, showHintLine, bodyH } = getMainBodyLayout(dims, visibleRows.length);
  const isItemsFocused = !isTwoPane || isSearching || sm.focusPane !== 'categories';

  const modifiedByCat = new Map();
  let totalModified = 0;
  for (const r of allRows) {
    if (r.modified) {
      totalModified++;
      modifiedByCat.set(r.categoryId, (modifiedByCat.get(r.categoryId) || 0) + 1);
    }
  }

  const win = computeScrollWindow(sm.selected, visibleRows.length, bodyH, sm.scrollStart);
  const slice = visibleRows.slice(win.scrollStart, win.scrollStart + win.visibleCount);
  const activeRow = visibleRows[win.selected] || null;

  const content = [formatSearchHeader(sm, innerW, visibleRows.length, cfgPath, g)];
  const narrowCategoryPills = [];

  if (!isTwoPane) {
    // Collapsed compact category bar for narrow viewports (W < 76)
    if (isSearching) {
      content.push(
        clipText(
          ` ${theme.accent2(`Search: "${sanitizeText(sm.searchQuery.trim())}"`)} ${theme.muted(`${g.sep} ${visibleRows.length} match${visibleRows.length === 1 ? '' : 'es'}`)}`,
          innerW
        )
      );
    } else {
      let curOff = 1; // leading space in `' ' + pills`
      const renderedPills = [];
      for (let idx = 0; idx < SETTINGS_CATEGORIES.length; idx++) {
        const cat = SETTINGS_CATEGORIES[idx];
        const modDot = modifiedByCat.get(cat.id) ? g.dot : '';
        const txt = `${cat.shortLabel}${modDot}`;
        const pill = idx === activeCatIdx ? theme.tabActive(` ${txt} `) : theme.muted(` ${txt} `);
        const pw = visibleLength(pill);
        if (curOff < innerW) {
          narrowCategoryPills.push({
            idx,
            rowOffset: 2, // 0=top border, 1=search bar, 2=pills row
            start: 1 + curOff,
            end: Math.min(innerW, 1 + curOff + pw - 1),
          });
        }
        renderedPills.push(pill);
        curOff += pw + 1;
      }
      content.push(clipText(' ' + renderedPills.join(' '), innerW));
    }
  }

  const searchQuery = isSearching ? sm.searchQuery.trim() : '';

  if (isTwoPane) {
    const catW = settingsCategoryWidth(innerW);
    const rightW = Math.max(20, innerW - catW - 1);
    const isCatFocused = !isItemsFocused;
    const teeDown = g.isAscii ? '+' : '┬';
    const divider = isCatFocused ? theme.accent(BOX.v) : theme.border(BOX.v);
    const leftHeader = formatPaneHeaderRule('Categories', catW, isCatFocused);
    const rightHeaderLabel = isSearching ? 'Search Results' : activeCat.label;
    const rightHeader = formatPaneHeaderRule(rightHeaderLabel, rightW, isItemsFocused);
    const junction = isCatFocused ? theme.accent(teeDown) : theme.border(teeDown);
    content.push(clipText(leftHeader + junction + rightHeader, innerW));

    const leftLines = [];
    for (let i = 0; i < bodyH; i++) {
      const cat = SETTINGS_CATEGORIES[i];
      if (!cat) {
        leftLines.push(' '.repeat(catW) + divider);
        continue;
      }
      const isCatActive = !isSearching && i === activeCatIdx;
      const catFocused = isCatActive && isCatFocused;
      const catMod = modifiedByCat.get(cat.id) ? theme.accent(` ${g.dot}`) : '';
      const prefix = isCatActive ? theme.accent(` ${icons.pointer} `) : '   ';
      const labelMax = Math.max(6, catW - 3 - (catMod ? 2 : 0) - 1);
      const rawName = clipText(cat.label, labelMax);
      const styledName = isSearching
        ? theme.muted(rawName)
        : isCatActive
          ? c.bold(theme.accent(rawName))
          : isCatFocused
            ? theme.text(rawName)
            : theme.subtle(rawName);
      const cell = clipText(prefix + styledName + catMod, catW);
      const rendered = catFocused ? paintSelectedRow(cell, catW) : padCell(cell, catW);
      leftLines.push(rendered + divider);
    }

    const rightLines = [];
    if (visibleRows.length === 0) {
      const safeQ = sanitizeText(sm.searchQuery || '');
      rightLines.push(
        padCell(
          clipText(`   ${theme.muted(`No preferences matching "${safeQ}".`)}`, rightW),
          rightW
        )
      );
      if (bodyH >= 2) {
        rightLines.push(
          padCell(clipText(`   ${theme.subtle('Press Esc or Ctrl+U to clear search.')}`, rightW), rightW)
        );
      }
      while (rightLines.length < bodyH) rightLines.push(' '.repeat(rightW));
    } else {
      for (let i = 0; i < slice.length; i++) {
        const idx = win.scrollStart + i;
        const row = slice[i];
        rightLines.push(formatControlRow(row, idx === win.selected, isItemsFocused, rightW, isSearching, g, searchQuery));
      }
      while (rightLines.length < bodyH) rightLines.push(' '.repeat(rightW));
    }

    const merged = joinHorizontal(leftLines, rightLines, 0);
    for (const line of merged) {
      content.push(clipText(line, innerW));
    }
  } else {
    content.push(ruleLine(innerW));
    if (visibleRows.length === 0) {
      const safeQ = sanitizeText(sm.searchQuery || '');
      content.push(clipText(`   ${theme.muted(`No preferences matching "${safeQ}".`)}`, innerW));
    } else {
      for (let i = 0; i < slice.length; i++) {
        const idx = win.scrollStart + i;
        const row = slice[i];
        content.push(formatControlRow(row, idx === win.selected, true, innerW, isSearching, g, searchQuery));
      }
    }
  }

  content.push(ruleLine(innerW));
  if (showHintLine) {
    const hintText = !isItemsFocused && !isSearching
      ? `${activeCat.label}: ${activeCat.hint}`
      : activeRow
        ? isSearching
          ? `[${activeRow.section}] ${activeRow.hint}`
          : activeRow.hint
        : 'Type to search across all categories, or Esc to clear.';
    content.push(' ' + clipText(theme.subtle(hintText), Math.max(1, innerW - 2)));
  }
  content.push(buildFooterLine(innerW, sm, g));

  const clipped = content.slice(0, maxInnerH);
  const posText = visibleRows.length > 0 ? `${win.selected + 1}/${visibleRows.length}` : '0/0';
  const modText = totalModified > 0 ? `${totalModified} modified ${g.sep} ` : '';
  const rightTitle = theme.muted(`${modText}${posText}`);

  const scrollbar =
    visibleRows.length > bodyH
      ? { offset: win.scrollStart, visible: bodyH, total: visibleRows.length }
      : null;

  return makeModalResult({
    lines: renderBox({
      title: c.bold(theme.accent('Preferences')),
      rightTitle,
      width: boxW,
      height: Math.min(maxBoxH, clipped.length + 2),
      content: clipped,
      focused: true,
      scrollbar,
    }),
    scrollStart: win.scrollStart,
    visibleCount: win.visibleCount,
    firstItemOffset: isTwoPane ? 3 : 4,
    narrowCategoryPills,
  });
}

/**
 * Return the item count for the active scrollable list in the Preferences modal.
 */
export function getSettingsModalListLength(sm) {
  if (!sm) return 0;
  if (sm.mode === 'pick-pin') return getPinPickerItems(sm).length;
  if (sm.mode === 'pick-ignore') return getIgnorePickerItems(sm).length;
  if (!sm.mode || sm.mode === 'main') {
    const isSearching = Boolean(typeof sm.searchQuery === 'string' && sm.searchQuery.trim());
    if (!isSearching && sm.focusPane === 'categories') {
      return SETTINGS_CATEGORIES.length;
    }
    return getVisibleSettingsRows(sm).length;
  }
  return 0;
}

/**
 * Clamp and move the active list selection/scroll state for mouse wheel scrolling
 * across categories, items, and picker sub-modals.
 * Returns true if the current mode is a scrollable list.
 */
export function scrollSettingsModal(sm, delta = 0, opts = {}) {
  if (!sm) return false;
  const step = Number.isFinite(delta) ? Math.trunc(delta) : 0;
  const mode = sm.mode || 'main';
  if (mode === 'main') {
    const isSearching = Boolean(typeof sm.searchQuery === 'string' && sm.searchQuery.trim());
    if (!isSearching && (opts?.pane === 'categories' || sm.focusPane === 'categories')) {
      const catCount = SETTINGS_CATEGORIES.length;
      const curCat = getClampedCategoryIdx(sm);
      const nextCat = Math.max(0, Math.min(curCat + step, catCount - 1));
      sm.categoryIdx = nextCat;
      if (nextCat !== curCat) {
        sm.selected = 0;
        sm.scrollStart = 0;
      }
      return true;
    }
    const count = getVisibleSettingsRows(sm).length;
    if (count <= 0) {
      sm.selected = 0;
      sm.scrollStart = 0;
      return true;
    }
    const cur = Math.max(0, Math.min(Number.isFinite(sm.selected) ? Math.floor(sm.selected) : 0, count - 1));
    sm.selected = Math.max(0, Math.min(cur + step, count - 1));
    if (Number.isFinite(opts?.maxVisible) || Number.isFinite(opts?.totalH)) {
      syncMainScroll(sm, count, opts);
    } else {
      sm.scrollStart = Math.max(0, Math.min(Number.isFinite(sm.scrollStart) ? Math.floor(sm.scrollStart) : 0, count - 1));
    }
    return true;
  }
  if (mode === 'pick-pin' || mode === 'pick-ignore') {
    const count = mode === 'pick-pin' ? getPinPickerItems(sm).length : getIgnorePickerItems(sm).length;
    if (count <= 0) {
      sm.subSelected = 0;
      sm.subScrollStart = 0;
      return true;
    }
    const cur = Math.max(0, Math.min(Number.isFinite(sm.subSelected) ? Math.floor(sm.subSelected) : 0, count - 1));
    sm.subSelected = Math.max(0, Math.min(cur + step, count - 1));
    if (Number.isFinite(opts?.maxVisible) || Number.isFinite(opts?.totalH)) {
      syncSubScroll(sm, count, opts);
    } else {
      sm.subScrollStart = Math.max(0, Math.min(Number.isFinite(sm.subScrollStart) ? Math.floor(sm.subScrollStart) : 0, count - 1));
    }
    return true;
  }
  return false;
}

export function maskUrlInput(value) {
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.exec(value)?.[0] || '';
  return scheme + '*'.repeat(value.length - scheme.length);
}

function buildEditUrlView(sm, dims) {
  const { boxW, innerW, maxBoxH, maxInnerH } = dims;
  const g = getGlyphs();
  // While remote control can read the screen, a half-typed URL may hold credentials no redactor recognizes yet.
  const typed = sanitizeText(sm.inputBuffer || '');
  const rawBuf = sm.maskSensitiveInput ? maskUrlInput(typed) : typed;
  const fieldW = Math.max(8, innerW - 6);
  let displayBuf = rawBuf;
  if (visibleLength(displayBuf) > fieldW - 1) {
    // Keep the trailing end of the URL visible alongside the cursor
    const chars = Array.from(displayBuf);
    const ellW = visibleLength(g.ellipsis);
    let tail = '';
    let w = ellW;
    for (let i = chars.length - 1; i >= 0; i--) {
      const cw = visibleLength(chars[i]);
      if (w + cw > fieldW - 1) break;
      tail = chars[i] + tail;
      w += cw;
    }
    displayBuf = g.ellipsis + tail;
  }

  const savedUrl =
    typeof sm?.configSnapshot?.registryUrl === 'string' && sm.configSnapshot.registryUrl.trim()
      ? sm.configSnapshot.registryUrl.trim()
      : '';
  const currentMasked = savedUrl
    ? `${redactRegistryUrl(savedUrl)}${hasRedactedUrlParts(savedUrl) ? ' (masked)' : ''}`
    : 'Default (GitHub)';

  const cursor = theme.accent(g.cursor);
  const inputLine = ` ${theme.accent(icons.pointer)} ${c.bold(theme.text(displayBuf))}${cursor}`;

  const content = [
    clipText(` ${theme.subtle('Enter a replacement https:// URL (blank or Esc keeps current unchanged).')}`, innerW),
    ruleLine(innerW),
    clipText(
      ` ${theme.muted('Current:')} ${savedUrl ? theme.accent2(currentMasked) : theme.subtle(currentMasked)}`,
      innerW
    ),
    clipText(` ${theme.muted('Default:')} ${theme.subtle(DEFAULT_REGISTRY_URL)}`, innerW),
    clipText(` ${theme.muted('New Registry URL (blank keeps current):')}`, innerW),
    paintSelectedRow(clipText(inputLine, innerW), innerW),
  ];

  if (sm.inputError) {
    const errLines = wrapText(sm.inputError, Math.max(10, innerW - 4)).slice(0, 2);
    for (let i = 0; i < errLines.length; i++) {
      const prefix = i === 0 ? `${icons.error} ` : '  ';
      content.push(clipText(` ${theme.err(c.bold(prefix + errLines[i]))}`, innerW));
    }
  } else {
    content.push(
      clipText(
        ` ${theme.muted(`Paste supported ${g.sep} Blank/Esc keeps current ${g.sep} Backspace/r in list resets default.`)}`,
        innerW
      )
    );
  }

  content.push(ruleLine(innerW));
  content.push(
    clipText(
      ` ${theme.keyCap('Enter')} ${c.bold(theme.ok('Save / Keep'))}   ${theme.keyCap('Ctrl+U')} ${theme.subtle('Clear')}   ${theme.keyCap('Esc')} ${theme.subtle('Cancel')}`,
      innerW
    )
  );

  // If viewport is extremely short, always preserve header + input + error + footer
  let clipped = content;
  if (clipped.length > maxInnerH) {
    const essential = [
      content[0],
      paintSelectedRow(clipText(inputLine, innerW), innerW),
      sm.inputError ? clipText(` ${theme.err(c.bold(`${icons.error} ${sanitizeText(sm.inputError)}`))}`, innerW) : null,
      content[content.length - 1],
    ].filter(Boolean);
    clipped = essential.slice(0, maxInnerH);
  }

  return makeModalResult({
    lines: renderBox({
      title: c.bold(theme.accent(`Preferences ${g.sep} Custom Registry URL`)),
      rightTitle: theme.muted('https:// only'),
      width: boxW,
      height: Math.min(maxBoxH, clipped.length + 2),
      content: clipped,
      focused: true,
    }),
    scrollStart: 0,
    visibleCount: 0,
    firstItemOffset: 0,
  });
}

function buildPinPickerView(sm, dims) {
  const { boxW, innerW, maxBoxH, maxInnerH } = dims;
  const g = getGlyphs();
  const items = getPinPickerItems(sm);
  const pinnedCount = Object.keys(sm?.configSnapshot?.pinnedVersions || {}).length;
  const maxVisible = getPickerVisibleHeight(dims, items.length);
  const win = computeScrollWindow(sm.subSelected, items.length, maxVisible, sm.subScrollStart);
  const visible = items.slice(win.scrollStart, win.scrollStart + win.visibleCount);

  const content = [
    clipText(` ${theme.subtle('Pin an installed version to skip updates. Enter/Space toggles pin.')}`, innerW),
    ruleLine(innerW),
  ];

  if (items.length === 0) {
    content.push(clipText(`   ${theme.muted('No installed or pinned harnesses detected.')}`, innerW));
  } else {
    const badgeW = 7;
    const nameW = Math.min(24, Math.max(12, Math.floor((innerW - 12) * 0.45)));
    for (let i = 0; i < visible.length; i++) {
      const idx = win.scrollStart + i;
      const item = visible[i];
      const isSel = idx === win.selected;
      const prefix = isSel ? theme.accent(` ${icons.pointer} `) : '   ';
      const badge = item.pinnedVersion ? theme.accent2(c.bold('[PIN]')) : theme.muted('[ - ]');
      const nameTxt = isSel
        ? c.bold(theme.text(clipText(item.name, nameW - 1)))
        : theme.text(clipText(item.name, nameW - 1));
      let detail;
      if (item.pinnedVersion) {
        const diff =
          item.installedVersion && item.installedVersion !== item.pinnedVersion
            ? theme.muted(` (installed v${item.installedVersion})`)
            : '';
        detail = theme.accent2(`pinned v${item.pinnedVersion}`) + diff;
      } else if (item.installedVersion) {
        detail = theme.subtle(`installed v${item.installedVersion}`);
      } else {
        detail = theme.muted('version unknown');
      }
      const line = clipText(prefix + padCell(badge, badgeW) + padCell(nameTxt, nameW) + detail, innerW);
      content.push(isSel ? paintSelectedRow(line, innerW) : line);
    }
  }

  content.push(ruleLine(innerW));
  content.push(
    clipText(
      ` ${theme.keyCap(g.arrowsUD)} ${theme.subtle('select')}   ${theme.keyCap('Enter')}/${theme.keyCap('Space')} ${c.bold(theme.ok('pin / unpin'))}   ${theme.keyCap('Esc')} ${theme.subtle('back')}`,
      innerW
    )
  );

  const clipped = content.slice(0, maxInnerH);
  const scrollbar =
    items.length > maxVisible
      ? { offset: win.scrollStart, visible: maxVisible, total: items.length }
      : null;
  return makeModalResult({
    lines: renderBox({
      title: c.bold(theme.accent(`Preferences ${g.sep} Pinned Versions`)),
      rightTitle: theme.muted(
        items.length > 0 ? `${pinnedCount} pinned ${g.sep} ${win.selected + 1}/${items.length}` : '0 items'
      ),
      width: boxW,
      height: Math.min(maxBoxH, clipped.length + 2),
      content: clipped,
      focused: true,
      scrollbar,
    }),
    scrollStart: win.scrollStart,
    visibleCount: win.visibleCount,
    firstItemOffset: 3,
  });
}

function buildIgnorePickerView(sm, dims) {
  const { boxW, innerW, maxBoxH, maxInnerH } = dims;
  const g = getGlyphs();
  const items = getIgnorePickerItems(sm);
  const ignoredCount = normalizeIgnoredList(sm?.configSnapshot?.ignoredHarnesses).length;
  const maxVisible = getPickerVisibleHeight(dims, items.length);
  const win = computeScrollWindow(sm.subSelected, items.length, maxVisible, sm.subScrollStart);
  const visible = items.slice(win.scrollStart, win.scrollStart + win.visibleCount);

  const content = [
    clipText(` ${theme.subtle('Exclude harnesses from bulk updates (remains visible in Installed). Enter/Space toggles.')}`, innerW),
    ruleLine(innerW),
  ];

  if (items.length === 0) {
    content.push(clipText(`   ${theme.muted('No harnesses available to configure.')}`, innerW));
  } else {
    const checkW = 5;
    const nameW = Math.min(24, Math.max(12, Math.floor((innerW - 12) * 0.45)));
    const stateW = 10;
    for (let i = 0; i < visible.length; i++) {
      const idx = win.scrollStart + i;
      const item = visible[i];
      const isSel = idx === win.selected;
      const prefix = isSel ? theme.accent(` ${icons.pointer} `) : '   ';
      const box = item.ignored ? theme.warn(c.bold('[x]')) : theme.muted('[ ]');
      const nameTxt = isSel
        ? c.bold(theme.text(clipText(item.name, nameW - 1)))
        : theme.text(clipText(item.name, nameW - 1));
      const stateTxt = item.ignored ? theme.warn('ignored') : theme.ok('active');
      const verTxt = item.installedVersion
        ? theme.subtle(`v${item.installedVersion}`)
        : item.installed
          ? theme.subtle('installed')
          : theme.muted('not installed');
      const line = clipText(prefix + padCell(box, checkW) + padCell(nameTxt, nameW) + padCell(stateTxt, stateW) + verTxt, innerW);
      content.push(isSel ? paintSelectedRow(line, innerW) : line);
    }
  }

  content.push(ruleLine(innerW));
  content.push(
    clipText(
      ` ${theme.keyCap(g.arrowsUD)} ${theme.subtle('select')}   ${theme.keyCap('Enter')}/${theme.keyCap('Space')} ${c.bold(theme.ok('ignore / unignore'))}   ${theme.keyCap('Esc')} ${theme.subtle('back')}`,
      innerW
    )
  );

  const clipped = content.slice(0, maxInnerH);
  const scrollbar =
    items.length > maxVisible
      ? { offset: win.scrollStart, visible: maxVisible, total: items.length }
      : null;
  return makeModalResult({
    lines: renderBox({
      title: c.bold(theme.accent(`Preferences ${g.sep} Ignored Harnesses`)),
      rightTitle: theme.muted(
        items.length > 0 ? `${ignoredCount} ignored ${g.sep} ${win.selected + 1}/${items.length}` : '0 items'
      ),
      width: boxW,
      height: Math.min(maxBoxH, clipped.length + 2),
      content: clipped,
      focused: true,
      scrollbar,
    }),
    scrollStart: win.scrollStart,
    visibleCount: win.visibleCount,
    firstItemOffset: 3,
  });
}

function buildConfirmResetView(sm, dims) {
  const { boxW, innerW, maxBoxH, maxInnerH } = dims;
  const g = getGlyphs();
  const cfg = sm?.configSnapshot || DEFAULT_CONFIG;
  const sel = sm.confirmSelected === 0 ? 0 : 1; // 0 = Reset, 1 = Cancel

  const pinnedCount = Object.keys(cfg.pinnedVersions || {}).length;
  const ignoredCount = normalizeIgnoredList(cfg.ignoredHarnesses).length;
  const customCount = Array.isArray(cfg.customHarnesses) ? cfg.customHarnesses.length : 0;
  const overrideCount = Object.keys(cfg.updateOverrides || {}).length;
  const cfgPath = sanitizeText(getConfigPath());

  const impactParts = [];
  if (cfg.registryUrl) impactParts.push('custom registry URL');
  if (pinnedCount > 0) impactParts.push(`${pinnedCount} pinned version(s)`);
  if (ignoredCount > 0) impactParts.push(`${ignoredCount} ignored harness(es)`);
  if (customCount > 0) impactParts.push(`${customCount} custom harness(es)`);
  if (overrideCount > 0) impactParts.push(`${overrideCount} update override(s)`);
  const impactText =
    impactParts.length > 0
      ? `Clears: ${impactParts.join(', ')}, and restores all view, tab, theme, and detection defaults.`
      : 'Restores all preferences (view mode, tabs, chips, theme, icons, mouse, detection, backup) to factory defaults.';

  const content = [
    '',
    clipText(` ${theme.warn(c.bold(`${icons.warn} Reset all preferences in config.json to defaults?`))}`, innerW),
    clipText(` ${theme.muted('Target:')} ${theme.subtle(cfgPath)}`, innerW),
    '',
  ];

  for (const wrapped of wrapText(impactText, Math.max(12, innerW - 2)).slice(0, 3)) {
    content.push(' ' + clipText(theme.subtle(wrapped), Math.max(1, innerW - 1)));
  }

  content.push('');
  content.push(ruleLine(innerW));

  const yesBtn =
    sel === 0
      ? theme.tabActive(` ${icons.pointer} [y] Reset to Defaults `)
      : ` ${theme.keyCap('y')} ${theme.err('Reset to Defaults')} `;
  const noBtn =
    sel === 1
      ? theme.tabActive(` ${icons.pointer} [n] Cancel `)
      : ` ${theme.keyCap('n')} ${theme.subtle('Cancel')} `;
  const lead = ' ';
  const gap = '   ';
  const yesStartOff = visibleLength(lead);
  const yesW = visibleLength(yesBtn);
  const noStartOff = yesStartOff + yesW + visibleLength(gap);
  const noW = visibleLength(noBtn);
  const btnContentIdx = content.length;
  content.push(clipText(`${lead}${yesBtn}${gap}${noBtn}`, innerW));
  content.push(
    clipText(
      ` ${theme.keyCap(g.arrowsLR)} ${theme.subtle('choose')}   ${theme.keyCap('Enter')} ${theme.ok('confirm')}   ${theme.keyCap('Esc')} ${theme.subtle('back')}`,
      innerW
    )
  );

  let clipped = content;
  let finalBtnIdx = btnContentIdx;
  if (clipped.length > maxInnerH) {
    clipped = [
      content[1],
      content[content.length - 3],
      content[content.length - 2],
      content[content.length - 1],
    ].slice(0, maxInnerH);
    finalBtnIdx = clipped.length >= 3 ? 2 : -1;
  }

  const confirmBtns =
    finalBtnIdx >= 0 && finalBtnIdx < clipped.length
      ? {
          rowOffset: 1 + finalBtnIdx,
          yesStart: 1 + yesStartOff,
          yesEnd: Math.min(innerW, 1 + yesStartOff + yesW - 1),
          noStart: 1 + noStartOff,
          noEnd: Math.min(innerW, 1 + noStartOff + noW - 1),
        }
      : null;

  return makeModalResult({
    lines: renderBox({
      title: c.bold(theme.warn(`Confirm ${g.sep} Reset All Preferences`)),
      rightTitle: theme.muted('config.json'),
      width: boxW,
      height: Math.min(maxBoxH, clipped.length + 2),
      content: clipped,
      focused: true,
    }),
    scrollStart: 0,
    visibleCount: 0,
    firstItemOffset: 0,
    confirmBtns,
  });
}

function buildConfirmClearDataView(sm, dims) {
  const { boxW, innerW, maxBoxH, maxInnerH } = dims;
  const g = getGlyphs();
  const sel = sm.confirmSelected === 0 ? 0 : 1; // 0 = Clear, 1 = Cancel

  const impactText =
    'Deletes local caches (version-cache, inventory-cache, registry-cache, self-update-cache, wsl-cache, node-lts) and activity.jsonl. Keeps config.json, custom themes, and backups.';

  const content = [
    '',
    clipText(` ${theme.warn(c.bold(`${icons.warn} Clear local caches and activity log?`))}`, innerW),
    '',
  ];

  for (const wrapped of wrapText(impactText, Math.max(12, innerW - 2)).slice(0, 3)) {
    content.push(' ' + clipText(theme.subtle(wrapped), Math.max(1, innerW - 1)));
  }

  content.push('');
  content.push(ruleLine(innerW));

  const yesBtn =
    sel === 0
      ? theme.tabActive(` ${icons.pointer} [y] Clear Local Data `)
      : ` ${theme.keyCap('y')} ${theme.warn('Clear Local Data')} `;
  const noBtn =
    sel === 1
      ? theme.tabActive(` ${icons.pointer} [n] Cancel `)
      : ` ${theme.keyCap('n')} ${theme.subtle('Cancel')} `;
  const lead = ' ';
  const gap = '   ';
  const yesStartOff = visibleLength(lead);
  const yesW = visibleLength(yesBtn);
  const noStartOff = yesStartOff + yesW + visibleLength(gap);
  const noW = visibleLength(noBtn);
  const btnContentIdx = content.length;
  content.push(clipText(`${lead}${yesBtn}${gap}${noBtn}`, innerW));
  content.push(
    clipText(
      ` ${theme.keyCap(g.arrowsLR)} ${theme.subtle('choose')}   ${theme.keyCap('Enter')} ${theme.ok('confirm')}   ${theme.keyCap('Esc')} ${theme.subtle('back')}`,
      innerW
    )
  );

  let clipped = content;
  let finalBtnIdx = btnContentIdx;
  if (clipped.length > maxInnerH) {
    clipped = [
      content[1],
      content[content.length - 3],
      content[content.length - 2],
      content[content.length - 1],
    ].slice(0, maxInnerH);
    finalBtnIdx = clipped.length >= 3 ? 2 : -1;
  }

  const confirmBtns =
    finalBtnIdx >= 0 && finalBtnIdx < clipped.length
      ? {
          rowOffset: 1 + finalBtnIdx,
          yesStart: 1 + yesStartOff,
          yesEnd: Math.min(innerW, 1 + yesStartOff + yesW - 1),
          noStart: 1 + noStartOff,
          noEnd: Math.min(innerW, 1 + noStartOff + noW - 1),
        }
      : null;

  return makeModalResult({
    lines: renderBox({
      title: c.bold(theme.warn(`Confirm ${g.sep} Clear Local Caches & Activity Log`)),
      rightTitle: theme.muted('local data'),
      width: boxW,
      height: Math.min(maxBoxH, clipped.length + 2),
      content: clipped,
      focused: true,
    }),
    scrollStart: 0,
    visibleCount: 0,
    firstItemOffset: 0,
    confirmBtns,
  });
}

/** Left category rail width. Wide modals (#508) fit the longest label plus its modified dot. */
export function settingsCategoryWidth(innerW) {
  if (innerW >= 80) return 28;
  return Math.min(24, Math.max(20, Math.floor(innerW * 0.27)));
}

/**
 * Pure renderer for the categorized [,] Preferences modal across all modes.
 * Strictly bounded to totalW x totalH, NO_COLOR-safe, and ASCII-safe.
 */
export function buildSettingsModal(sm, totalW, totalH, currentThemeName) {
  const state = sm || createSettingsModalState(DEFAULT_CONFIG, []);
  const isMain = !state.mode || state.mode === 'main';
  const dims = getBoxDimensions(totalW, totalH, isMain);

  switch (state.mode) {
    case 'edit-url':
      return buildEditUrlView(state, dims);
    case 'pick-pin':
      return buildPinPickerView(state, dims);
    case 'pick-ignore':
      return buildIgnorePickerView(state, dims);
    case 'confirm-reset':
      return buildConfirmResetView(state, dims);
    case 'confirm-clear-data':
      return buildConfirmClearDataView(state, dims);
    case 'main':
    default:
      return buildMainView(state, dims, currentThemeName);
  }
}

function cycleEnumValue(options, currentValue, delta) {
  const idx = options.indexOf(currentValue);
  if (idx >= 0) {
    return options[(idx + delta + options.length) % options.length];
  }
  // If a numeric config has a custom value outside the preset steps, snap smoothly
  if (typeof currentValue === 'number' && options.every((v) => v === null || typeof v === 'number')) {
    const positive = options.filter((v) => typeof v === 'number' && v > 0).sort((a, b) => a - b);
    // "Off the end" is the list's own sentinel (null or 0); lists without one wrap around.
    const sentinel = options.includes(null) ? null : options.includes(0) ? 0 : undefined;
    if (delta > 0) {
      const next = positive.find((v) => v > currentValue);
      return next !== undefined ? next : sentinel !== undefined ? sentinel : positive[0];
    }
    const prev = [...positive].reverse().find((v) => v < currentValue);
    return prev !== undefined ? prev : sentinel !== undefined ? sentinel : positive[positive.length - 1];
  }
  return options[0];
}

function sanitizeEditableText(text) {
  return sanitizeText(text)
    .replace(/[\r\n\t]/g, '')
    .replace(/[\x00-\x1f\x7f]/g, '');
}

function sanitizeSearchPaste(text) {
  return sanitizeText(String(text ?? '').replace(/[\r\n\t]+/g, ' '))
    .replace(/[\x00-\x1f\x7f]/g, '');
}

/**
 * Handle bracketed paste events while the Preferences modal is active.
 * Edits `inputBuffer` in `edit-url` mode or `searchQuery` when `searchMode` is active;
 * safely ignored in all other modes so pasted text or newlines never trigger shortcuts.
 */
export function handleSettingsModalPaste(sm, text) {
  if (!sm || typeof text !== 'string') return false;
  if (sm.mode === 'edit-url') {
    const cleaned = sanitizeEditableText(text);
    if (!cleaned) return true;
    const current = String(sm.inputBuffer || '');
    const remaining = Math.max(0, MAX_URL_INPUT_LEN - current.length);
    if (remaining > 0) {
      sm.inputBuffer = current + cleaned.slice(0, remaining);
    }
    sm.inputError = null;
    return true;
  }
  if ((!sm.mode || sm.mode === 'main') && sm.searchMode) {
    const cleaned = sanitizeSearchPaste(text);
    if (!cleaned) return true;
    const current = String(sm.searchQuery || '');
    const remaining = Math.max(0, MAX_SEARCH_QUERY_LEN - current.length);
    if (remaining > 0) {
      sm.searchQuery = current + cleaned.slice(0, remaining);
    }
    sm.selected = 0;
    sm.scrollStart = 0;
    return true;
  }
  return false;
}

function isEscapeKey(key, str) {
  return key?.name === 'escape' || str === '\x1b';
}

function isSpaceKey(key, str) {
  return key?.name === 'space' || str === ' ';
}

function isBackspaceKey(key, str) {
  return key?.name === 'backspace' || str === '\x7f' || str === '\b';
}

function isPrintableInput(str, key) {
  if (typeof str !== 'string' || str.length === 0) return false;
  if (key?.ctrl || key?.meta) return false;
  if (str.startsWith('\x1b')) return false;
  const code = str.charCodeAt(0);
  if (code < 0x20 || code === 0x7f) return false;
  return true;
}

function ensureUiSnapshot(sm) {
  if (!sm.configSnapshot || typeof sm.configSnapshot !== 'object') {
    sm.configSnapshot = cloneConfigSnapshot(DEFAULT_CONFIG);
  }
  if (!sm.configSnapshot.ui || typeof sm.configSnapshot.ui !== 'object') {
    sm.configSnapshot.ui = cloneUiSnapshot(null);
  }
  if (!sm.configSnapshot.ui.tabs || typeof sm.configSnapshot.ui.tabs !== 'object') {
    sm.configSnapshot.ui.tabs = { discover: null, doctor: null, ecosystem: null };
  }
  return sm.configSnapshot.ui;
}

function resetSingleSetting(sm, row, callbacks) {
  if (!row || !row.resetPatch) {
    if (row?.kind === 'locked') {
      callbacks?.onNotice?.('info', 'Installed tab is always visible');
    }
    return true;
  }
  const hasClearableOverride = Boolean((row.isCliOverride || row.isSessionOverride) && !row.overrideLocked);
  if (!row.modified && !hasClearableOverride) {
    callbacks?.onNotice?.('info', `${row.label} is already at default`);
    return true;
  }

  if (row.kind === 'tri-bool') {
    const ui = ensureUiSnapshot(sm);
    if (row.uiTab) {
      ui.tabs[row.uiTab] = null;
      callbacks?.onSavePatch?.({ ui: { tabs: { [row.uiTab]: null } } });
    } else if (row.uiField) {
      ui[row.uiField] = null;
      callbacks?.onSavePatch?.({ ui: { [row.uiField]: null } });
    }
    callbacks?.onNotice?.('ok', `Reset ${row.label} to Auto`);
    return true;
  }

  if (row.kind === 'tri-inspector') {
    const ui = ensureUiSnapshot(sm);
    ui.inspectorMode = null;
    callbacks?.onSavePatch?.({ ui: { inspectorMode: null } });
    callbacks?.onNotice?.('ok', `Reset ${row.label} to Auto`);
    return true;
  }

  if (row.kind === 'pin-picker') {
    sm.configSnapshot.pinnedVersions = {};
    callbacks?.onSavePatch?.({ pinnedVersions: {} });
    callbacks?.onNotice?.('ok', 'Cleared all pinned versions');
    return true;
  }

  if (row.kind === 'ignore-picker') {
    sm.configSnapshot.ignoredHarnesses = [];
    callbacks?.onSavePatch?.({ ignoredHarnesses: [] });
    callbacks?.onNotice?.('ok', 'Cleared all ignored harnesses');
    return true;
  }

  if (row.kind === 'url') {
    sm.configSnapshot.registryUrl = null;
    callbacks?.onSavePatch?.({ registryUrl: null });
    callbacks?.onNotice?.('ok', 'Registry URL reset to default');
    return true;
  }

  sm.configSnapshot[row.key] = row.defaultValue;
  if (row.key === 'viewMode' && sm.sessionOverrides?.viewMode) {
    sm.sessionOverrides = { ...sm.sessionOverrides, viewMode: null, viewModeSource: null };
  }
  if (row.key === 'icons' && (sm.sessionOverrides?.icons || sm.sessionOverrides?.iconOverride)) {
    sm.sessionOverrides = { ...sm.sessionOverrides, icons: null, iconOverride: null, iconsSource: null, iconsCleared: true };
  }
  if (row.key === 'mouse' && typeof sm.sessionOverrides?.mouse === 'boolean') {
    sm.sessionOverrides = { ...sm.sessionOverrides, mouse: null, mouseSource: null };
  }
  if (row.key === 'theme' && sm.sessionOverrides?.theme) {
    sm.sessionOverrides = { ...sm.sessionOverrides, theme: null, themeSource: null };
  }
  callbacks?.onSavePatch?.({ ...row.resetPatch });
  callbacks?.onNotice?.('ok', `Reset ${row.label} to default`);
  return true;
}

function handleEditUrlKey(sm, str, key, callbacks) {
  if (isEscapeKey(key, str)) {
    sm.mode = 'main';
    sm.inputBuffer = '';
    sm.inputError = null;
    return true;
  }

  if (isEnterKey(key, str)) {
    const trimmed = String(sm.inputBuffer ?? '').trim();
    if (!trimmed) {
      sm.inputBuffer = '';
      sm.inputError = null;
      sm.mode = 'main';
      callbacks?.onNotice?.('info', 'Registry URL unchanged');
      return true;
    }
    const res = /** @type {any} */ (validateRegistryUrl(trimmed));
    if (!res.ok) {
      sm.inputError = res.error;
      return true;
    }
    sm.configSnapshot.registryUrl = res.value;
    sm.inputBuffer = '';
    sm.inputError = null;
    sm.mode = 'main';
    const safeUrl = res.value ? redactRegistryUrl(res.value) : null;
    callbacks?.onSavePatch?.({ registryUrl: res.value });
    callbacks?.onNotice?.(
      'ok',
      safeUrl ? `Saved custom registry URL (${safeUrl})` : 'Reset registry URL to default'
    );
    return true;
  }

  if (key?.ctrl && key?.name === 'u') {
    sm.inputBuffer = '';
    sm.inputError = null;
    return true;
  }

  if (key?.ctrl && key?.name === 'w') {
    const cur = String(sm.inputBuffer || '');
    sm.inputBuffer = cur.replace(/[^\s/]+[/\s]*$/, '');
    sm.inputError = null;
    return true;
  }

  if (isBackspaceKey(key, str)) {
    const chars = Array.from(String(sm.inputBuffer || ''));
    chars.pop();
    sm.inputBuffer = chars.join('');
    sm.inputError = null;
    return true;
  }

  // Strictly route ALL printable characters (including q, j, k, /, r, R, o) into inputBuffer
  if (isPrintableInput(str, key)) {
    const cleaned = sanitizeEditableText(str);
    if (cleaned) {
      const current = String(sm.inputBuffer || '');
      const remaining = Math.max(0, MAX_URL_INPUT_LEN - current.length);
      if (remaining > 0) {
        sm.inputBuffer = current + cleaned.slice(0, remaining);
      }
      sm.inputError = null;
    }
    return true;
  }

  return true;
}

function handlePinPickerKey(sm, str, key, callbacks, opts = {}) {
  const items = getPinPickerItems(sm);

  if (isEscapeKey(key, str) || isLeftKey(key) || str === 'q') {
    sm.mode = 'main';
    return true;
  }

  if (items.length === 0) return true;

  if (isUpKey(key) || str === 'k') {
    sm.subSelected = Math.max(0, (sm.subSelected || 0) - 1);
    syncSubScroll(sm, items.length, opts);
    return true;
  }
  if (isDownKey(key) || str === 'j') {
    sm.subSelected = Math.min(items.length - 1, (sm.subSelected || 0) + 1);
    syncSubScroll(sm, items.length, opts);
    return true;
  }
  if (key?.name === 'pageup') {
    sm.subSelected = Math.max(0, (sm.subSelected || 0) - 6);
    syncSubScroll(sm, items.length, opts);
    return true;
  }
  if (key?.name === 'pagedown') {
    sm.subSelected = Math.min(items.length - 1, (sm.subSelected || 0) + 6);
    syncSubScroll(sm, items.length, opts);
    return true;
  }
  if (key?.name === 'home') {
    sm.subSelected = 0;
    syncSubScroll(sm, items.length, opts);
    return true;
  }
  if (key?.name === 'end') {
    sm.subSelected = items.length - 1;
    syncSubScroll(sm, items.length, opts);
    return true;
  }

  const selIdx = Math.max(0, Math.min(sm.subSelected || 0, items.length - 1));
  const item = items[selIdx];

  if (isEnterKey(key, str) || isSpaceKey(key, str)) {
    const nextPinned = { ...sm.configSnapshot.pinnedVersions };
    if (nextPinned[item.id]) {
      delete nextPinned[item.id];
      sm.configSnapshot.pinnedVersions = nextPinned;
      callbacks?.onSavePatch?.({ pinnedVersions: nextPinned });
      callbacks?.onNotice?.('ok', `Unpinned ${item.name}`);
    } else if (item.installedVersion && item.installedVersion !== 'unknown' && item.installedVersion !== '—') {
      nextPinned[item.id] = item.installedVersion;
      sm.configSnapshot.pinnedVersions = nextPinned;
      callbacks?.onSavePatch?.({ pinnedVersions: nextPinned });
      callbacks?.onNotice?.('ok', `Pinned ${item.name} at v${item.installedVersion}`);
    } else {
      callbacks?.onNotice?.('warn', `${item.name} has no detected installed version to pin`);
    }
    return true;
  }

  return true;
}

function handleIgnorePickerKey(sm, str, key, callbacks, opts = {}) {
  const items = getIgnorePickerItems(sm);

  if (isEscapeKey(key, str) || isLeftKey(key) || str === 'q') {
    sm.mode = 'main';
    return true;
  }

  if (items.length === 0) return true;

  if (isUpKey(key) || str === 'k') {
    sm.subSelected = Math.max(0, (sm.subSelected || 0) - 1);
    syncSubScroll(sm, items.length, opts);
    return true;
  }
  if (isDownKey(key) || str === 'j') {
    sm.subSelected = Math.min(items.length - 1, (sm.subSelected || 0) + 1);
    syncSubScroll(sm, items.length, opts);
    return true;
  }
  if (key?.name === 'pageup') {
    sm.subSelected = Math.max(0, (sm.subSelected || 0) - 6);
    syncSubScroll(sm, items.length, opts);
    return true;
  }
  if (key?.name === 'pagedown') {
    sm.subSelected = Math.min(items.length - 1, (sm.subSelected || 0) + 6);
    syncSubScroll(sm, items.length, opts);
    return true;
  }
  if (key?.name === 'home') {
    sm.subSelected = 0;
    syncSubScroll(sm, items.length, opts);
    return true;
  }
  if (key?.name === 'end') {
    sm.subSelected = items.length - 1;
    syncSubScroll(sm, items.length, opts);
    return true;
  }

  const selIdx = Math.max(0, Math.min(sm.subSelected || 0, items.length - 1));
  const item = items[selIdx];

  if (isEnterKey(key, str) || isSpaceKey(key, str)) {
    const normalizedCurrent = normalizeIgnoredList(sm.configSnapshot.ignoredHarnesses);
    const targetNorm = String(item.id || '').trim().toLowerCase();
    const exists = normalizedCurrent.includes(targetNorm);
    const nextIgnored = exists
      ? normalizedCurrent.filter((id) => id !== targetNorm)
      : targetNorm
        ? [...normalizedCurrent, targetNorm]
        : normalizedCurrent;
    sm.configSnapshot.ignoredHarnesses = nextIgnored;
    callbacks?.onSavePatch?.({ ignoredHarnesses: nextIgnored });
    callbacks?.onNotice?.('ok', exists ? `Unignored ${item.name}` : `Ignored ${item.name}`);
    return true;
  }

  return true;
}

function handleConfirmResetKey(sm, str, key, callbacks) {
  if (typeof sm.confirmSelected !== 'number') sm.confirmSelected = 1;

  if (isLeftKey(key) || isUpKey(key) || str === 'h' || str === 'k') {
    sm.confirmSelected = 0;
    return true;
  }
  if (isRightKey(key) || isDownKey(key) || str === 'l' || str === 'j') {
    sm.confirmSelected = 1;
    return true;
  }
  if (key?.name === 'tab' || str === '\t') {
    sm.confirmSelected = sm.confirmSelected === 0 ? 1 : 0;
    return true;
  }

  const confirmed =
    str === 'y' || str === 'Y' || ((isEnterKey(key, str) || isSpaceKey(key, str)) && sm.confirmSelected === 0);
  if (confirmed) {
    const fresh = cloneConfigSnapshot(DEFAULT_CONFIG);
    sm.configSnapshot = fresh;
    if (sm.sessionOverrides && typeof sm.sessionOverrides === 'object') {
      const nextOverrides = { ...sm.sessionOverrides };
      if (nextOverrides.viewMode) {
        nextOverrides.viewMode = null;
        nextOverrides.viewModeSource = null;
      }
      if (nextOverrides.icons || nextOverrides.iconOverride) {
        nextOverrides.icons = null;
        nextOverrides.iconOverride = null;
        nextOverrides.iconsSource = null;
        nextOverrides.iconsCleared = true;
      }
      if (typeof nextOverrides.mouse === 'boolean') {
        nextOverrides.mouse = null;
        nextOverrides.mouseSource = null;
      }
      if (nextOverrides.theme) {
        nextOverrides.theme = null;
        nextOverrides.themeSource = null;
      }
      sm.sessionOverrides = nextOverrides;
    }
    sm.mode = 'main';
    sm.confirmSelected = 1;
    sm.searchQuery = '';
    sm.searchMode = false;
    sm.selected = 0;
    sm.scrollStart = 0;
    if (typeof callbacks?.onResetAll === 'function') {
      callbacks.onResetAll();
    } else {
      callbacks?.onSavePatch?.(cloneConfigSnapshot(DEFAULT_CONFIG));
    }
    callbacks?.onNotice?.('ok', 'Reset all settings to defaults');
    return true;
  }

  const cancelled =
    str === 'n' ||
    str === 'N' ||
    str === 'q' ||
    isEscapeKey(key, str) ||
    ((isEnterKey(key, str) || isSpaceKey(key, str)) && sm.confirmSelected === 1);
  if (cancelled) {
    sm.mode = 'main';
    sm.confirmSelected = 1;
    return true;
  }

  return true;
}

function handleConfirmClearDataKey(sm, str, key, callbacks) {
  if (typeof sm.confirmSelected !== 'number') sm.confirmSelected = 1;

  if (isLeftKey(key) || isUpKey(key) || str === 'h' || str === 'k') {
    sm.confirmSelected = 0;
    return true;
  }
  if (isRightKey(key) || isDownKey(key) || str === 'l' || str === 'j') {
    sm.confirmSelected = 1;
    return true;
  }
  if (key?.name === 'tab' || str === '\t') {
    sm.confirmSelected = sm.confirmSelected === 0 ? 1 : 0;
    return true;
  }

  const confirmed =
    str === 'y' || str === 'Y' || ((isEnterKey(key, str) || isSpaceKey(key, str)) && sm.confirmSelected === 0);
  if (confirmed) {
    sm.mode = 'main';
    sm.confirmSelected = 1;
    if (typeof callbacks?.onClearLocalData === 'function') {
      callbacks.onClearLocalData();
    } else {
      callbacks?.onNotice?.('ok', 'Cleared local caches and activity log');
    }
    return true;
  }

  const cancelled =
    str === 'n' ||
    str === 'N' ||
    str === 'q' ||
    isEscapeKey(key, str) ||
    ((isEnterKey(key, str) || isSpaceKey(key, str)) && sm.confirmSelected === 1);
  if (cancelled) {
    sm.mode = 'main';
    sm.confirmSelected = 1;
    return true;
  }

  return true;
}

function handleSearchModeKey(sm, str, key, opts = {}) {
  const rows = getVisibleSettingsRows(sm);

  // First Esc exits search mode and clears query without closing Preferences
  if (isEscapeKey(key, str)) {
    sm.searchQuery = '';
    sm.searchMode = false;
    sm.selected = 0;
    sm.scrollStart = 0;
    return true;
  }

  // Enter exits search input typing mode and moves focus to filtered items
  if (isEnterKey(key, str)) {
    sm.searchMode = false;
    sm.focusPane = 'items';
    if (rows.length > 0) {
      sm.selected = Math.max(0, Math.min(sm.selected || 0, rows.length - 1));
      syncMainScroll(sm, rows.length, opts);
    } else {
      sm.selected = 0;
      sm.scrollStart = 0;
    }
    return true;
  }

  if (isUpKey(key) || (key?.ctrl && key?.name === 'p')) {
    if (rows.length > 0) {
      sm.selected = Math.max(0, (sm.selected || 0) - 1);
      syncMainScroll(sm, rows.length, opts);
    }
    return true;
  }
  if (isDownKey(key) || (key?.ctrl && key?.name === 'n')) {
    if (rows.length > 0) {
      sm.selected = Math.min(rows.length - 1, (sm.selected || 0) + 1);
      syncMainScroll(sm, rows.length, opts);
    }
    return true;
  }
  if (key?.name === 'pageup') {
    if (rows.length > 0) {
      sm.selected = Math.max(0, (sm.selected || 0) - 5);
      syncMainScroll(sm, rows.length, opts);
    }
    return true;
  }
  if (key?.name === 'pagedown') {
    if (rows.length > 0) {
      sm.selected = Math.min(rows.length - 1, (sm.selected || 0) + 5);
      syncMainScroll(sm, rows.length, opts);
    }
    return true;
  }

  if (key?.ctrl && key?.name === 'u') {
    sm.searchQuery = '';
    sm.selected = 0;
    sm.scrollStart = 0;
    return true;
  }

  if (key?.ctrl && key?.name === 'w') {
    const cur = String(sm.searchQuery || '');
    sm.searchQuery = cur.replace(/\S+\s*$/, '');
    sm.selected = 0;
    sm.scrollStart = 0;
    return true;
  }

  if (isBackspaceKey(key, str)) {
    const chars = Array.from(segmentGraphemes(String(sm.searchQuery || '')));
    chars.pop();
    sm.searchQuery = chars.join('');
    sm.selected = 0;
    sm.scrollStart = 0;
    return true;
  }

  // Strictly consume ALL printable input (including q, V, Space, /, ,, R, o, t, j, k, [, ])
  if (isPrintableInput(str, key)) {
    const cleaned = sanitizeSearchPaste(str);
    if (cleaned) {
      const current = String(sm.searchQuery || '');
      const remaining = Math.max(0, MAX_SEARCH_QUERY_LEN - current.length);
      if (remaining > 0) {
        sm.searchQuery = current + cleaned.slice(0, remaining);
      }
      sm.selected = 0;
      sm.scrollStart = 0;
    }
    return true;
  }

  return true;
}

function handleMainKey(sm, str, key, callbacks, opts = {}) {
  if (sm.searchMode) {
    return handleSearchModeKey(sm, str, key, opts);
  }

  const isTwoPane = opts?.isTwoPane !== undefined ? Boolean(opts.isTwoPane) : true;
  const hasSearchQuery = Boolean(typeof sm.searchQuery === 'string' && sm.searchQuery.trim());
  if (!isTwoPane || hasSearchQuery) {
    sm.focusPane = 'items';
  }

  if (isEscapeKey(key, str)) {
    if (hasSearchQuery) {
      sm.searchQuery = '';
      sm.selected = 0;
      sm.scrollStart = 0;
      return true;
    }
    callbacks?.onClose?.();
    return true;
  }

  if (str === 'q' || str === ',') {
    callbacks?.onClose?.();
    return true;
  }

  if (str === '/') {
    sm.searchMode = true;
    sm.focusPane = 'items';
    sm.selected = 0;
    sm.scrollStart = 0;
    return true;
  }

  if (key?.name === 'tab' || str === '\t') {
    if (!isTwoPane || hasSearchQuery) {
      sm.focusPane = 'items';
      return true;
    }
    sm.focusPane = sm.focusPane === 'categories' ? 'items' : 'categories';
    return true;
  }

  if (str === '[' || str === ']') {
    const delta = str === '[' ? -1 : 1;
    const len = SETTINGS_CATEGORIES.length;
    sm.categoryIdx = (getClampedCategoryIdx(sm) + delta + len) % len;
    sm.searchQuery = '';
    sm.selected = 0;
    sm.scrollStart = 0;
    return true;
  }

  if (str === 'o') {
    callbacks?.onOpenConfigFile?.();
    return true;
  }
  if (str === 'R') {
    sm.mode = 'confirm-reset';
    sm.confirmSelected = 1;
    return true;
  }
  if (str === 't') {
    callbacks?.onOpenThemeSelector?.();
    return true;
  }

  // Category rail navigation when left pane is focused (and two-pane layout is active without search results)
  if (isTwoPane && !hasSearchQuery && sm.focusPane === 'categories') {
    const catCount = SETTINGS_CATEGORIES.length;
    const curCat = getClampedCategoryIdx(sm);
    if (isUpKey(key) || str === 'k') {
      sm.categoryIdx = Math.max(0, curCat - 1);
      sm.selected = 0;
      sm.scrollStart = 0;
      return true;
    }
    if (isDownKey(key) || str === 'j') {
      sm.categoryIdx = Math.min(catCount - 1, curCat + 1);
      sm.selected = 0;
      sm.scrollStart = 0;
      return true;
    }
    if (key?.name === 'home') {
      sm.categoryIdx = 0;
      sm.selected = 0;
      sm.scrollStart = 0;
      return true;
    }
    if (key?.name === 'end') {
      sm.categoryIdx = catCount - 1;
      sm.selected = 0;
      sm.scrollStart = 0;
      return true;
    }
    if (isEnterKey(key, str) || isSpaceKey(key, str) || isRightKey(key) || str === 'l') {
      sm.focusPane = 'items';
      return true;
    }
    return true;
  }

  const rows = getVisibleSettingsRows(sm);
  if (rows.length === 0) return true;

  if (isUpKey(key) || str === 'k') {
    sm.selected = Math.max(0, (sm.selected || 0) - 1);
    syncMainScroll(sm, rows.length, opts);
    return true;
  }
  if (isDownKey(key) || str === 'j') {
    sm.selected = Math.min(rows.length - 1, (sm.selected || 0) + 1);
    syncMainScroll(sm, rows.length, opts);
    return true;
  }
  if (key?.name === 'pageup') {
    sm.selected = Math.max(0, (sm.selected || 0) - 5);
    syncMainScroll(sm, rows.length, opts);
    return true;
  }
  if (key?.name === 'pagedown') {
    sm.selected = Math.min(rows.length - 1, (sm.selected || 0) + 5);
    syncMainScroll(sm, rows.length, opts);
    return true;
  }
  if (key?.name === 'home') {
    sm.selected = 0;
    syncMainScroll(sm, rows.length, opts);
    return true;
  }
  if (key?.name === 'end') {
    sm.selected = rows.length - 1;
    syncMainScroll(sm, rows.length, opts);
    return true;
  }

  const selIdx = Math.max(0, Math.min(sm.selected || 0, rows.length - 1));
  const row = rows[selIdx];
  if (!row) return true;

  // Per-item Backspace reset to default
  if (isBackspaceKey(key, str)) {
    return resetSingleSetting(sm, row, callbacks);
  }

  if (row.kind === 'locked') {
    if (isEnterKey(key, str) || isSpaceKey(key, str) || isLeftKey(key) || isRightKey(key)) {
      callbacks?.onNotice?.('info', 'Installed tab is always visible');
    }
    return true;
  }

  if (row.kind === 'boolean') {
    if (isEnterKey(key, str) || isSpaceKey(key, str) || isLeftKey(key) || isRightKey(key)) {
      const useEffective = Boolean(
        row.isSessionOverride && !row.overrideLocked && typeof row.effectiveValue === 'boolean'
      );
      const baseVal = useEffective ? row.effectiveValue : Boolean(sm.configSnapshot[row.key]);
      const nextVal = !baseVal;
      sm.configSnapshot[row.key] = nextVal;
      if (row.key === 'mouse' && typeof sm.sessionOverrides?.mouse === 'boolean') {
        sm.sessionOverrides = { ...sm.sessionOverrides, mouse: null, mouseSource: null };
      }
      callbacks?.onSavePatch?.({ [row.key]: nextVal });
      callbacks?.onNotice?.('ok', `${row.label}: ${nextVal ? 'ON' : 'OFF'}`);
    }
    return true;
  }

  if (row.kind === 'tri-bool') {
    const forward = isEnterKey(key, str) || isSpaceKey(key, str) || isRightKey(key);
    const backward = isLeftKey(key);
    if (forward || backward) {
      const nextVal = cycleEnumValue(row.options, row.value, forward ? 1 : -1);
      const ui = ensureUiSnapshot(sm);
      if (row.uiTab) {
        ui.tabs[row.uiTab] = nextVal;
        callbacks?.onSavePatch?.({ ui: { tabs: { [row.uiTab]: nextVal } } });
      } else if (row.uiField) {
        ui[row.uiField] = nextVal;
        callbacks?.onSavePatch?.({ ui: { [row.uiField]: nextVal } });
      }
      callbacks?.onNotice?.('ok', `${row.label}: ${formatTriBool(nextVal, row.inheritedDefault)}`);
    }
    return true;
  }

  if (row.kind === 'tri-inspector') {
    const forward = isEnterKey(key, str) || isSpaceKey(key, str) || isRightKey(key);
    const backward = isLeftKey(key);
    if (forward || backward) {
      const nextVal = cycleEnumValue(row.options, row.value, forward ? 1 : -1);
      const ui = ensureUiSnapshot(sm);
      ui.inspectorMode = nextVal;
      callbacks?.onSavePatch?.({ ui: { inspectorMode: nextVal } });
      callbacks?.onNotice?.('ok', `${row.label}: ${formatTriInspector(nextVal, row.inheritedDefault)}`);
    }
    return true;
  }

  if (row.kind === 'enum') {
    const forward = isEnterKey(key, str) || isSpaceKey(key, str) || isRightKey(key);
    const backward = isLeftKey(key);
    if (forward || backward) {
      const useEffective = Boolean(
        (row.isCliOverride || row.isSessionOverride) && !row.overrideLocked && row.effectiveValue !== undefined
      );
      const currentVal = useEffective ? row.effectiveValue : row.value;
      const nextVal = cycleEnumValue(row.options, currentVal, forward ? 1 : -1);
      sm.configSnapshot[row.key] = nextVal;
      if (row.key === 'viewMode' && sm.sessionOverrides?.viewMode) {
        sm.sessionOverrides = { ...sm.sessionOverrides, viewMode: null, viewModeSource: null };
      }
      if (row.key === 'icons' && (sm.sessionOverrides?.icons || sm.sessionOverrides?.iconOverride)) {
        sm.sessionOverrides = { ...sm.sessionOverrides, icons: null, iconOverride: null, iconsSource: null, iconsCleared: true };
      }
      callbacks?.onSavePatch?.({ [row.key]: nextVal });
      const labelVal =
        row.key === 'discoverLimitPerCategory'
          ? formatDiscoverLimit(nextVal)
          : row.key === 'networkTimeout'
            ? formatNetworkTimeout(nextVal)
            : row.key === 'viewMode'
              ? formatViewMode(nextVal)
              : row.key === 'density'
                ? formatDensity(nextVal)
                : String(nextVal);
      callbacks?.onNotice?.('ok', `${row.label}: ${labelVal}`);
    }
    return true;
  }

  if (row.kind === 'theme') {
    if (isEnterKey(key, str) || isSpaceKey(key, str) || isRightKey(key)) {
      callbacks?.onOpenThemeSelector?.();
    }
    return true;
  }

  if (row.kind === 'url') {
    if (isEnterKey(key, str) || isSpaceKey(key, str)) {
      sm.mode = 'edit-url';
      // Never prefill with the raw saved URL so embedded userinfo/query credentials remain masked
      sm.inputBuffer = '';
      sm.inputError = null;
      return true;
    }
    if (str === 'r') {
      return resetSingleSetting(sm, row, callbacks);
    }
    return true;
  }

  if (row.kind === 'pin-picker') {
    if (isEnterKey(key, str) || isSpaceKey(key, str) || isRightKey(key)) {
      sm.mode = 'pick-pin';
      sm.subSelected = 0;
      sm.subScrollStart = 0;
    }
    return true;
  }

  if (row.kind === 'ignore-picker') {
    if (isEnterKey(key, str) || isSpaceKey(key, str) || isRightKey(key)) {
      sm.mode = 'pick-ignore';
      sm.subSelected = 0;
      sm.subScrollStart = 0;
    }
    return true;
  }

  if (row.kind === 'action') {
    if (row.key === 'environmentId' && str === 'r') {
      return resetSingleSetting(sm, row, callbacks);
    }
    if (isEnterKey(key, str) || isSpaceKey(key, str) || isRightKey(key)) {
      if (row.key === 'openWelcome') {
        callbacks?.onOpenWelcome?.();
      } else if (row.key === 'openAbout') {
        callbacks?.onOpenAbout?.();
      } else if (row.key === 'environmentId') {
        const nextId = generateEnvironmentId();
        sm.configSnapshot = { ...sm.configSnapshot, environmentId: nextId };
        callbacks?.onSavePatch?.({ environmentId: nextId });
        callbacks?.onNotice?.('ok', 'Regenerated Environment GUID');
      }
    }
    return true;
  }

  if (row.kind === 'clear-local-data') {
    if (isEnterKey(key, str) || isSpaceKey(key, str)) {
      sm.mode = 'confirm-clear-data';
      sm.confirmSelected = 1;
    }
    return true;
  }

  if (row.kind === 'config-file') {
    if (isEnterKey(key, str) || isSpaceKey(key, str)) {
      callbacks?.onOpenConfigFile?.();
    }
    return true;
  }

  if (row.kind === 'reset') {
    if (isEnterKey(key, str) || isSpaceKey(key, str)) {
      sm.mode = 'confirm-reset';
      sm.confirmSelected = 1;
    }
    return true;
  }

  return true;
}

/**
 * Pure/clean keyboard dispatcher for the Preferences modal across all 5 modes.
 *
 * @param {ReturnType<typeof createSettingsModalState>} sm
 * @param {string | undefined} str
 * @param {import('node:readline').Key | undefined} key
 * @param {{
 *   onSavePatch?: (patch: Record<string, unknown>) => void,
 *   onOpenThemeSelector?: () => void,
 *   onOpenConfigFile?: () => void,
 *   onOpenWelcome?: () => void,
 *   onClearLocalData?: () => void,
 *   onOpenAbout?: () => void,
 *   onResetAll?: () => void,
 *   onClose?: () => void,
 *   onNotice?: (level: string, text: string) => void,
 * }} [callbacks]
 */
export function handleSettingsModalKey(sm, str, key, callbacks = {}, opts = {}) {
  if (!sm) return false;
  switch (sm.mode) {
    case 'edit-url':
      return handleEditUrlKey(sm, str, key, callbacks);
    case 'pick-pin':
      return handlePinPickerKey(sm, str, key, callbacks, opts);
    case 'pick-ignore':
      return handleIgnorePickerKey(sm, str, key, callbacks, opts);
    case 'confirm-reset':
      return handleConfirmResetKey(sm, str, key, callbacks);
    case 'confirm-clear-data':
      return handleConfirmClearDataKey(sm, str, key, callbacks);
    case 'main':
    default:
      return handleMainKey(sm, str, key, callbacks, opts);
  }
}
