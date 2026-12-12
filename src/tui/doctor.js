// Pure TUI renderers for [3] Doctor master & inspector panes (zero filesystem/network I/O)

import { memoDerived } from './derived.js';
import {
  c,
  theme,
  BOX,
  getSpinnerFrame,
  padRight,
  createTableRowFormatter,
  truncateVisible,
  visibleLength,
  paintSelectedRow,
  wrapText,
  renderBox,
  sanitizeText,
  icons,
  getIconMode,
  asciiVerbatim,
  getUiGlyphs,
} from '../ansi.js';
import { formatBytes } from '../updater.js';
import { getDoctorKindCategory, getDoctorKindRank } from '../doctor-kinds.js';
import { formatDiskFootprint } from '../sessions.js';
import { buildDetailPopupFooter } from './modals.js';
import {
  FIX_TIERS,
  TIER3_FILE_BACKED_PREVIEW_KINDS,
  getFixTierForKind,
  getItemFixTier,
  getFixTierBadge,
  getFixTierLabel,
  isFixableWinTomlBackslashItem,
  isItemAutoFixable,
  buildTier3RemediationSteps,
  redactDoctorText,
} from '../doctor-fixers.js';

export const DOCTOR_FILTERS = [
  { id: 'all', label: 'All' },
  { id: 'errors', label: 'Errors' },
  { id: 'config', label: 'Config' },
  { id: 'ecosystem', label: 'Ecosystem' },
  { id: 'installs', label: 'Installs' },
  { id: 'path-cache', label: 'Path/Cache' },
];

export const DOCTOR_SORTS = [
  { id: 'severity', label: 'Severity' },
  { id: 'size', label: 'Size ↓' },
  { id: 'kind', label: 'Type' },
  { id: 'name', label: 'Name' },
];

const SEVERITY_ORDER = {
  error: 0,
  ERROR: 0,
  warn: 1,
  WARN: 1,
  info: 2,
  INFO: 2,
  CLEAN: 2,
};

function normalizeSeverity(sev) {
  const s = String(sev || 'info').toLowerCase();
  if (s === 'error') return 'error';
  if (s === 'warn' || s === 'warning') return 'warn';
  return 'info';
}

function getFallbackDoctorItems(state) {
  const items = [];
  for (const h of state?.harnesses || []) {
    if (!h) continue;
    if (h.health === 'needs-repair') {
      items.push({
        key: `repair:${h.id}`,
        kind: 'repair',
        fixTier: getFixTierForKind('repair'),
        severity: 'error',
        title: `${h.name || h.id} needs repair`,
        subtitle: h.repairAction?.label || 'manual',
        detail: h.healthNote || 'Run repair command',
        harness: h,
        path: h.activePath || null,
        sizeBytes: 0,
      });
    }
    if (h.installed && !h.inPath && h.addToPathAction) {
      items.push({
        key: `path:${h.id}`,
        kind: 'path',
        fixTier: getFixTierForKind('path'),
        severity: 'warn',
        title: `${h.name || h.id} missing from PATH`,
        subtitle: 'off PATH',
        detail: h.activeDir || h.activePath || '',
        harness: h,
        path: h.activePath || h.activeDir || null,
        addPathDir: h.activeDir || h.addToPathAction.dir || null,
        sizeBytes: 0,
      });
    }
    if (h.installed && Array.isArray(h.duplicates)) {
      for (const d of h.duplicates) {
        items.push({
          key: `dup:${h.id}:${d.path}`,
          kind: 'duplicate',
          fixTier: getFixTierForKind('duplicate'),
          severity: 'warn',
          title: `${h.name || h.id} · ${d.source}`,
          subtitle: d.sizeBytes ? formatBytes(d.sizeBytes) : d.reason || 'duplicate',
          detail: `${d.reason || 'duplicate'} — ${d.path}${d.version ? ` (v${d.version})` : ''}`,
          harness: h,
          duplicate: d,
          path: d.path || null,
          sizeBytes: Number(d.sizeBytes || 0),
        });
      }
    }
    if (h.installed && h.archMismatch) {
      const isIncompatible = h.archStatus === 'incompatible';
      items.push({
        key: `arch:${h.id}`,
        kind: 'arch',
        fixTier: getFixTierForKind('arch'),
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
      });
    }
    if (h.shimOnly) {
      items.push({
        key: `shim:${h.id}`,
        kind: 'shim',
        fixTier: getFixTierForKind('shim'),
        severity: 'info',
        title: `${h.name || h.id} (VS Code shim)`,
        subtitle: 'not installed',
        detail: h.activePath || '',
        harness: h,
        path: h.activePath || null,
        sizeBytes: 0,
      });
    }
  }
  for (const a of state?.artifacts || []) {
    if (!a) continue;
    items.push({
      key: `art:${a.path}`,
      kind: 'artifact',
      fixTier: getFixTierForKind('artifact'),
      severity: a.type === 'broken-dir' ? 'warn' : 'info',
      title: a.name || a.path,
      subtitle: formatBytes(a.sizeBytes || 0),
      detail: a.path || '',
      artifact: a,
      path: a.path || null,
      sizeBytes: Number(a.sizeBytes || 0),
    });
  }
  return items;
}

function getRawDoctorItems(state) {
  if (Array.isArray(state?.doctorDiagnostics?.items)) {
    return state.doctorDiagnostics.items;
  }
  return getFallbackDoctorItems(state);
}

/**
 * Filter diagnostic items by one of the DOCTOR_FILTERS category IDs.
 */
export function filterDoctorItemsByCategory(items, filterId = 'all') {
  const list = Array.isArray(items) ? items : [];
  if (!filterId || filterId === 'all') return list;
  if (filterId === 'errors') {
    return list.filter((it) => normalizeSeverity(it.severity) === 'error');
  }
  if (
    filterId === 'config' ||
    filterId === 'ecosystem' ||
    filterId === 'installs' ||
    filterId === 'path-cache'
  ) {
    return list.filter((it) => getDoctorKindCategory(it?.kind) === filterId);
  }
  return list;
}

function itemSizeBytes(it) {
  return Number(it?.sizeBytes ?? it?.duplicate?.sizeBytes ?? it?.artifact?.sizeBytes ?? 0);
}

/**
 * Purely merges, category-filters, text-filters, and sorts `state.doctorDiagnostics?.items`.
 */
export function getDoctorDisplayItems(state) {
  const activeFilter = state?.tabFilter?.doctor || 'all';
  return memoDerived(
    'doctorDisplayItems',
    state,
    [typeof state?.filter === 'string' ? state.filter : '', activeFilter, state?.tabSort?.doctor || ''],
    () => computeDoctorDisplayItems(state, activeFilter)
  );
}

function computeDoctorDisplayItems(state, activeFilter) {
  const raw = getRawDoctorItems(state);
  let items = filterDoctorItemsByCategory(raw, activeFilter);

  const query = typeof state?.filter === 'string' ? state.filter.trim().toLowerCase() : '';
  if (query) {
    items = items.filter((it) => {
      const harnessName =
        typeof it.harness === 'string' ? it.harness : it.harness?.name || it.harness?.id || '';
      const hay = [it.title, it.subtitle, it.detail, it.kind, it.path, harnessName]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return hay.includes(query);
    });
  }

  const sortId = state?.tabSort?.doctor || 'severity';
  const sorted = [...items];
  sorted.sort((a, b) => {
    if (sortId === 'size') {
      const diff = itemSizeBytes(b) - itemSizeBytes(a);
      if (diff !== 0) return diff;
    } else if (sortId === 'kind') {
      const kDiff = getDoctorKindRank(a.kind) - getDoctorKindRank(b.kind);
      if (kDiff !== 0) return kDiff;
    } else if (sortId === 'name') {
      return String(a.title || '').localeCompare(String(b.title || ''));
    }
    const sDiff = (SEVERITY_ORDER[a.severity] ?? 9) - (SEVERITY_ORDER[b.severity] ?? 9);
    if (sDiff !== 0) return sDiff;
    const kDiff = getDoctorKindRank(a.kind) - getDoctorKindRank(b.kind);
    if (kDiff !== 0) return kDiff;
    return String(a.title || '').localeCompare(String(b.title || ''));
  });

  return sorted;
}

function resolveItemFixTier(item) {
  if (
    item?.fixTier === FIX_TIERS.SAFE_AUTO ||
    item?.fixTier === FIX_TIERS.CONFIRM_WITH_DIFF ||
    item?.fixTier === FIX_TIERS.MANUAL_GUIDED
  ) {
    return item.fixTier;
  }
  return getItemFixTier(item);
}

function doctorFixTierBadge(item) {
  const tier = resolveItemFixTier(item);
  const badge = getFixTierBadge(tier);
  if (tier === FIX_TIERS.SAFE_AUTO) return theme.ok(badge);
  if (tier === FIX_TIERS.CONFIRM_WITH_DIFF) return theme.accent2(badge);
  return theme.muted(badge);
}

function doctorKindBadge(item) {
  const sev = normalizeSeverity(item?.severity);
  switch (item?.kind) {
    case 'repair':
      return theme.err(c.bold(`${icons.error} repair`));
    case 'config-syntax':
      if (sev === 'warn') return theme.warn(`${icons.warn} config`);
      if (sev === 'info') return theme.info(`${icons.avail} config`);
      return theme.err(c.bold(`${icons.error} config`));
    case 'config-secret':
      return theme.err(c.bold(`${icons.error} secret`));
    case 'workspace-approval':
      return theme.warn(`${icons.warn} policy`);
    case 'auth-perms':
      return theme.warn(`${icons.warn} perms`);
    case 'mcp-broken':
    case 'mcp-live-error':
      return theme.err(c.bold(`${icons.error} mcp`));
    case 'mcp-windows':
    case 'mcp-live-timeout':
    case 'mcp-context-cost':
      return sev === 'error' ? theme.err(c.bold(`${icons.error} mcp`)) : theme.warn(`${icons.warn} mcp`);
    case 'mcp-live-skipped':
      return theme.muted(`${icons.avail} mcp`);
    case 'gitignore-leak':
      return sev === 'error' ? theme.err(c.bold(`${icons.error} git`)) : theme.warn(`${icons.warn} git`);
    case 'hm-shadowed':
    case 'hm-cloud-git':
      return theme.warn(`${icons.warn} hm`);
    case 'live-auth-expired':
      return sev === 'warn' ? theme.warn(`${icons.warn} auth`) : theme.err(c.bold(`${icons.error} auth`));
    case 'live-auth-conflict':
    case 'live-auth-status':
      return sev === 'error' ? theme.err(c.bold(`${icons.error} auth`)) : sev === 'info' ? theme.info(`${icons.avail} auth`) : theme.warn(`${icons.warn} auth`);
    case 'lsp-broken':
      return theme.err(c.bold(`${icons.error} lsp`));
    case 'lsp-off-path':
      return theme.warn(`${icons.pathOff} lsp`);
    case 'lsp-unwired':
      return theme.warn(`${icons.warn} lsp`);
    case 'hook-broken':
      return theme.err(c.bold(`${icons.error} hook`));
    case 'hook-crlf':
    case 'hook-hygiene':
      return theme.warn(`${icons.warn} hook`);
    case 'hook-duplicate':
      return theme.warn(`${icons.dup} hook`);
    case 'instruction-shadowing':
      return theme.warn(`${icons.warn} shadow`);
    case 'instruction-size':
      if (sev === 'error') return theme.err(c.bold(`${icons.error} size`));
      if (sev === 'info') return theme.info(`${icons.avail} size`);
      return theme.warn(`${icons.warn} size`);
    case 'instruction-hygiene':
      if (sev === 'error') return theme.err(c.bold(`${icons.error} rules`));
      if (sev === 'info') return theme.info(`${icons.avail} rules`);
      return theme.warn(`${icons.warn} rules`);
    case 'skill-duplicate':
      return theme.warn(`${icons.dup} skill`);
    case 'skill-override':
      return theme.accent2(`${icons.auto} skill`);
    case 'path':
    case 'not-in-path':
      return theme.warn(`${icons.pathOff} path`);
    case 'duplicate':
      return theme.warn(`${icons.dup} dup`);
    case 'npm-allow-scripts':
      return theme.warn(`${icons.warn} script`);
    case 'arch':
    case 'arch-mismatch':
      return theme.warn(`${icons.warn} arch`);
    case 'state-bloat':
      if (sev === 'error') return theme.err(c.bold(`${icons.error} state`));
      if (sev === 'info') return theme.info(`${icons.avail} state`);
      return theme.warn(`${icons.warn} state`);
    case 'cache-bloat':
      return theme.warn(`${icons.warn} cache`);
    case 'stale-lock':
      return theme.warn(`${icons.warn} lock`);
    case 'path-hygiene':
      return sev === 'warn'
        ? theme.warn(`${icons.pathOff} PATH`)
        : theme.info(`${icons.avail} PATH`);
    case 'node-eol':
    case 'node-outdated':
      return sev === 'warn' ? theme.warn(`${icons.warn} node`) : theme.info(`${icons.avail} node`);
    case 'toolchain':
      return sev === 'warn'
        ? theme.warn(`${icons.warn} tool`)
        : theme.muted(`${icons.avail} tool`);
    case 'auth-conflict':
      return theme.warn(`${icons.warn} auth`);
    case 'auth-override':
      return sev === 'warn' ? theme.warn(`${icons.warn} auth`) : theme.info(`${icons.avail} auth`);
    case 'auth':
      return theme.info(`${icons.avail} auth`);
    case 'artifact':
      return sev === 'warn'
        ? theme.warn(`${icons.old} old`)
        : theme.accent2(`${icons.old} old`);
    case 'shim':
      return theme.muted(`${icons.shim} shim`);
    default:
      if (sev === 'error') return theme.err(c.bold(`${icons.error} err`));
      if (sev === 'warn') return theme.warn(`${icons.warn} warn`);
      return theme.muted(`${icons.avail} info`);
  }
}

function computeSummaryFromState(state, rawItems) {
  const diag = state?.doctorDiagnostics;
  if (diag?.summary) return diag.summary;
  let errors = 0;
  let warnings = 0;
  let info = 0;
  for (const it of rawItems) {
    const s = normalizeSeverity(it.severity);
    if (s === 'error') errors++;
    else if (s === 'warn') warnings++;
    else info++;
  }
  const toolchains = diag?.toolchains || [];
  return {
    total: rawItems.length,
    errors,
    warnings,
    info,
    configsChecked: (diag?.configSyntax || []).filter((cfg) => cfg.valid !== null).length,
    configsInvalid: (diag?.configSyntax || []).filter((cfg) => cfg.valid === false).length,
    configsSkipped: (diag?.configSyntax || []).filter(
      (cfg) => cfg.status === 'skipped' || cfg.status === 'unreadable'
    ).length,
    toolchainsReady: toolchains.filter((t) => t.available).length,
    toolchainsTotal: toolchains.length,
    deadPathDirs: diag?.pathHygiene?.deadDirs?.length || 0,
    duplicatePathDirs: diag?.pathHygiene?.duplicates?.length || 0,
    unprobedPathDirs: diag?.pathHygiene?.unprobedDirs?.length || 0,
    nativeDoctorTargets: diag?.nativeDoctorTargets?.length || 0,
  };
}

function getSelectedIndex(state, listLen) {
  const rawSel =
    typeof state?.selected === 'number'
      ? state.selected
      : Array.isArray(state?.selected) && typeof state?.tab === 'number'
        ? state.selected[state.tab] ?? 0
        : 0;
  if (listLen <= 0) return 0;
  return Math.max(0, Math.min(rawSel, listLen - 1));
}

function kvRow(label, value, innerW) {
  const lbl = padRight(theme.muted(label), 10);
  return ' ' + lbl + truncateVisible(value, Math.max(4, innerW - 12));
}

/**
 * Render the `[3] Doctor` master panel: filter pills, sort pill, summary header, severity-colored rows,
 * and clickable hitMap regions (`filterPills`, `sortPill`, `rows`).
 */
export function buildDoctorMasterPanel(state, width, height, hitMap = null, opts = {}) {
  const colOffset = opts.colOffset || 0;
  const baseRow = opts.baseRow ?? 4; // Row 1 chrome, Row 2 tabs, Row 3 top box border, Row 4 first inner row
  const innerW = Math.max(10, width - 2);
  const innerH = Math.max(4, height - 2);

  const rawAll = getRawDoctorItems(state);
  const list = getDoctorDisplayItems(state);
  const sel = getSelectedIndex(state, list.length);
  const summary = computeSummaryFromState(state, rawAll);

  const filterBadge = state?.filtering
    ? ` ${theme.accent2(`/${asciiVerbatim(sanitizeText(state.filter || ''))}${getUiGlyphs().cursor}`)}`
    : state?.filter
      ? ` ${theme.accent2(`/${asciiVerbatim(sanitizeText(state.filter))}`)}`
      : '';
  const title = c.bold(theme.accent('Doctor')) + filterBadge;
  const rightTitle = list.length > 0 ? theme.muted(`${sel + 1}/${list.length}`) : theme.muted('0');

  const content = [];

  if (state?.loading) {
    content.push('');
    const spinIdx = Number(state.spinIdx || 0);
    const sp = theme.accent(
      typeof opts.spinGlyph === 'string' && opts.spinGlyph.length > 0
        ? opts.spinGlyph
        : getSpinnerFrame(spinIdx)
    );
    content.push(`  ${sp} ${theme.subtle(sanitizeText(state.statusMessage || 'Running diagnostics…'))}`);
    return renderBox({ title, rightTitle, width, height, content, focused: opts.focused ?? true });
  }

  // Row 0 (screen row `baseRow`): Filter pills + Sort pill
  const activeFilter = state?.tabFilter?.doctor || 'all';
  const activeSortId = state?.tabSort?.doctor || DOCTOR_SORTS[0].id;
  const activeSort = DOCTOR_SORTS.find((s) => s.id === activeSortId) || DOCTOR_SORTS[0];
  const sortPillStr = theme.chip(`${getIconMode() === 'ascii' ? '^v' : '↕'} ${activeSort.label} [s]`, theme.accent2);
  const sortPillW = visibleLength(sortPillStr);

  const maxPillsW = Math.max(8, innerW - sortPillW - 3);
  const pillParts = [];
  let pillCol = colOffset + 3;
  if (hitMap) {
    hitMap.filterPills = [];
    hitMap.sortPill = null;
    if (!Array.isArray(hitMap.rows)) hitMap.rows = [];
  }

  for (const f of DOCTOR_FILTERS) {
    const cnt = filterDoctorItemsByCategory(rawAll, f.id).length;
    const labelText = `${f.label} ${cnt}`;
    const rendered = f.id === activeFilter ? theme.tabActive(` ${labelText} `) : theme.chip(labelText, theme.subtle);
    const pw = visibleLength(rendered);
    if (pillCol - (colOffset + 3) + pw > maxPillsW && pillParts.length > 0) break;
    if (hitMap) {
      hitMap.filterPills.push({
        tabId: 'doctor',
        filterId: f.id,
        row: baseRow,
        startCol: pillCol,
        endCol: pillCol + pw - 1,
      });
    }
    pillParts.push(rendered);
    pillCol += pw + 1;
  }

  const leftPills = ' ' + pillParts.join(' ');
  const toolGap = Math.max(1, innerW - visibleLength(leftPills) - sortPillW - 1);
  content.push(truncateVisible(leftPills, Math.max(4, innerW - sortPillW - 2)) + ' '.repeat(toolGap) + sortPillStr + ' ');

  if (hitMap) {
    hitMap.sortPill = {
      tabId: 'doctor',
      row: baseRow,
      startCol: colOffset + Math.max(2, width - sortPillW - 1),
      endCol: colOffset + width - 1,
    };
  }

  // Row 1 (screen row `baseRow + 1`): Compact summary strip
  const errChip =
    summary.errors > 0
      ? theme.err(c.bold(`${icons.error} ${summary.errors} err`))
      : theme.ok(`${icons.check} 0 err`);
  const warnChip =
    summary.warnings > 0
      ? theme.warn(`${icons.warn} ${summary.warnings} warn`)
      : theme.muted(`0 warn`);
  const toolPart =
    summary.toolchainsTotal > 0
      ? `  ${(summary.toolchainsReady === summary.toolchainsTotal ? theme.ok : theme.subtle)(`(${summary.toolchainsReady}/${summary.toolchainsTotal} tools)`)}`
      : '';
  const rightActions =
    innerW >= 62
      ? `${theme.keyCap('B')} ${theme.muted('doctors')} ${theme.keyCap('c')} ${theme.muted('report')}`
      : '';
  // #595: the Node.js runtime shows even when it is healthy (no finding).
  const rt = state?.doctorDiagnostics?.nodeRuntime;
  const nodeTone = rt?.eol?.isEol || rt?.eol?.approaching ? theme.warn : rt?.status === 'outdated' ? theme.info : theme.subtle;
  const nodePart = rt?.version ? `  ${nodeTone(`node v${sanitizeText(rt.version)} · ${sanitizeText(rt.manager?.label || 'unknown')}`)}` : '';
  const sumLeft = ` ${errChip}  ${warnChip}${toolPart}${nodePart}`;
  if (rightActions && visibleLength(sumLeft) + visibleLength(rightActions) + 2 <= innerW) {
    const gap = Math.max(1, innerW - visibleLength(sumLeft) - visibleLength(rightActions) - 1);
    content.push(sumLeft + ' '.repeat(gap) + rightActions + ' ');
  } else {
    content.push(truncateVisible(sumLeft, innerW));
  }

  // Row 2 & 3: Column headers + hairline
  const sevW = 10;
  const showTierCol = innerW >= 58;
  const tierW = showTierCol ? 9 : 0;
  const subW = innerW >= 54 ? 13 : 10;
  const titleW = Math.max(12, innerW - 3 - sevW - tierW - subW);

  const formatRow = createTableRowFormatter(innerW - 2, [sevW, titleW, tierW, subW]);
  content.push('  ' + theme.muted(formatRow('TYPE', 'ISSUE / CHECK', 'FIX', 'INFO / SIZE')));
  content.push(' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2))));

  // Data rows start at `baseRow + 4`
  const rowCap = Math.max(1, innerH - 4);
  const scrollStart = Math.max(0, Math.min(sel - Math.floor(rowCap / 2), Math.max(0, list.length - rowCap)));
  const visible = list.slice(scrollStart, scrollStart + rowCap);

  if (hitMap && visible.length > 0) {
    const firstDataRow = baseRow + 4;
    for (let i = 0; i < visible.length; i++) {
      hitMap.rows.push({
        idx: scrollStart + i,
        row: firstDataRow + i,
        startCol: colOffset + 2,
        endCol: colOffset + width - 1,
      });
    }
  }

  if (list.length === 0) {
    content.push('');
    if (state?.filter || activeFilter !== 'all') {
      content.push(`  ${theme.muted('No diagnostic items match the active filter.')}`);
    } else {
      content.push(
        `  ${theme.ok(`${icons.check} All clean — no install, config, MCP/LSP, PATH, or cache issues found.`)}`
      );
      content.push('');
      content.push(
        `  ${theme.keyCap('B')} ${theme.subtle('batch native doctors')}   ${theme.keyCap('c')} ${theme.subtle('copy redacted report')}`
      );
    }
  } else {
    for (let i = 0; i < visible.length; i++) {
      const idx = scrollStart + i;
      const it = visible[i];
      const isSel = idx === sel;
      const badge = doctorKindBadge(it);
      const prefix = isSel ? theme.accent(`${icons.pointer} `) : '  ';
      const cleanTitle = sanitizeText(it.title || it.kind || '');
      const cleanSub = sanitizeText(it.subtitle || '');
      const titleStyled = isSel ? c.bold(theme.text(cleanTitle)) : theme.text(cleanTitle);
      const line = prefix + formatRow(badge, titleStyled, showTierCol ? doctorFixTierBadge(it) : '', theme.muted(cleanSub));
      content.push(isSel ? paintSelectedRow(line, innerW) : truncateVisible(line, innerW));
    }
  }

  const scrollbar =
    list.length > rowCap
      ? { offset: scrollStart, visible: rowCap, total: list.length }
      : null;

  return renderBox({ title, rightTitle, width, height, content, focused: opts.focused ?? true, scrollbar });
}

/** @type {(...args: any[]) => void} */
function pushWrapped(content, text, innerW, colorFn = theme.subtle) {
  for (const l of wrapText(sanitizeText(text), Math.max(8, innerW - 2))) {
    content.push(' ' + colorFn(l));
  }
}

/**
 * Render the `[3] Doctor` inspector panel with rich contextual details and one-key action hints.
 */
export function buildDoctorInspectorPanel(state, selectedItem, width, height, hitMap = null, opts = {}) {
  const isPopup = Boolean(opts?.isPopup);
  const innerW = Math.max(16, width - 2);
  const innerH = Math.max(4, height - 2);
  const content = [];
  const sep = ' ' + theme.border(BOX.h.repeat(Math.max(1, innerW - 2)));
  const popupFooterLine = buildDetailPopupFooter(innerW);
  const boxTitle = isPopup ? c.bold(theme.accent('Item Details')) : theme.subtle('Inspector');

  if (!selectedItem) {
    const rawAll = getRawDoctorItems(state);
    const summary = computeSummaryFromState(state, rawAll);
    const diag = state?.doctorDiagnostics || null;

    content.push(` ${c.bold(theme.ok(`${icons.check} System Health`))}`);
    content.push(sep);
    content.push(kvRow('Errors', summary.errors > 0 ? theme.err(String(summary.errors)) : theme.ok('0'), innerW));
    content.push(kvRow('Warnings', summary.warnings > 0 ? theme.warn(String(summary.warnings)) : theme.ok('0'), innerW));
    const skippedPart = summary.configsSkipped > 0 ? `, ${summary.configsSkipped} skipped` : '';
    content.push(
      kvRow(
        'Configs',
        theme.subtle(`${summary.configsChecked} checked (${summary.configsInvalid} invalid${skippedPart})`),
        innerW
      )
    );
    if (summary.toolchainsTotal > 0) {
      content.push(kvRow('Toolchains', theme.subtle(`${summary.toolchainsReady}/${summary.toolchainsTotal} ready`), innerW));
    }
    if (diag?.pathHygiene) {
      content.push(
        kvRow(
          'PATH',
          theme.subtle(`${diag.pathHygiene.deadDirs.length} dead, ${diag.pathHygiene.duplicates.length} dupes`),
          innerW
        )
      );
    }
    if (diag?.authPresence?.envVars) {
      const envPresent = diag.authPresence.envVars.filter((v) => v.present).length;
      content.push(
        kvRow('Auth Env', theme.subtle(`${envPresent}/${diag.authPresence.envVars.length} keys set`), innerW)
      );
    }
    if (isPopup) {
      const bodyCap = Math.max(1, innerH - 2);
      const maxScroll = Math.max(0, content.length - bodyCap);
      const scrollOff = Math.max(0, Math.min(Math.floor(Number(state?.inspectorScroll) || 0), maxScroll));
      const sliced = content.slice(scrollOff, scrollOff + bodyCap);
      while (sliced.length < bodyCap) sliced.push('');
      sliced.push(sep, popupFooterLine);
      const rightTitle =
        maxScroll > 0
          ? theme.muted(`${scrollOff + 1}-${Math.min(content.length, scrollOff + bodyCap)}/${content.length}`)
          : '';
      if (hitMap) hitMap.inspectorMaxScroll = maxScroll;
      const scrollbar =
        maxScroll > 0
          ? { offset: scrollOff, visible: bodyCap, total: content.length }
          : null;
      return renderBox({
        title: boxTitle,
        rightTitle,
        width,
        height,
        content: sliced.slice(0, innerH),
        focused: true,
        dimInactive: false,
        scrollbar,
      });
    }
    content.push('');
    content.push(sep);
    content.push(truncateVisible(` ${theme.keyCap('B')} ${theme.text('batch doctors')}`, innerW));
    content.push(truncateVisible(` ${theme.keyCap('c')} ${theme.text('copy redacted report')}`, innerW));
    const maxScroll = Math.max(0, content.length - innerH);
    const scrollOff = Math.max(0, Math.min(Math.floor(Number(state?.inspectorScroll) || 0), maxScroll));
    const sliced = content.slice(scrollOff, scrollOff + innerH);
    const rightTitle =
      maxScroll > 0
        ? theme.muted(`${scrollOff + 1}-${Math.min(content.length, scrollOff + innerH)}/${content.length} [ ]`)
        : '';
    if (hitMap) hitMap.inspectorMaxScroll = maxScroll;
    const scrollbar =
      maxScroll > 0
        ? { offset: scrollOff, visible: innerH, total: content.length }
        : null;
    return renderBox({
      title: boxTitle,
      rightTitle,
      width,
      height,
      content: sliced,
      focused: false,
      dimInactive: true,
      scrollbar,
    });
  }

  const item = selectedItem;
  const kind = item.kind;
  const itemTier = resolveItemFixTier(item);
  const tierSummaryValue = `${doctorFixTierBadge(item)} ${theme.subtle(getFixTierLabel(itemTier))}`;
  const actionRows = [];

  if (kind === 'config-syntax') {
    const cfg = item.configResult || {};
    const fmt = String(cfg.format || 'config').toUpperCase();
    const isSkipped = cfg.status === 'skipped';
    const isUnreadable = cfg.status === 'unreadable';
    const isWarning = cfg.valid === true && Array.isArray(cfg.warnings) && cfg.warnings.length > 0;
    const headerColor = isSkipped ? theme.info : isUnreadable || isWarning ? theme.warn : theme.err;
    const headerSuffix = isSkipped
      ? `· ${fmt} skipped`
      : isUnreadable
        ? `· ${fmt} unreadable`
        : isWarning
          ? `· ${fmt} warning`
          : `· ${fmt} syntax`;
    content.push(` ${c.bold(headerColor(sanitizeText(cfg.harness || item.harness || 'Config')))} ${theme.muted(headerSuffix)}`);
    content.push(sep);
    content.push(kvRow('Format', theme.accent2(fmt), innerW));
    if (cfg.scope === 'project') {
      content.push(kvRow('Scope', theme.warn('project'), innerW));
    }
    if (isSkipped) {
      const limitLabel = formatBytes(cfg.maxBytes || 512 * 1024).replace(/\.0(?=\s)/, '');
      content.push(kvRow('Status', theme.info(`Skipped (>${limitLabel})`), innerW));
      if (cfg.sizeBytes || item.sizeBytes) {
        content.push(kvRow('Size', theme.subtle(formatBytes(cfg.sizeBytes || item.sizeBytes)), innerW));
      }
    } else if (isUnreadable) {
      content.push(kvRow('Status', theme.warn('Unreadable'), innerW));
    } else if (isWarning) {
      if (cfg.warnings[0]?.line) content.push(kvRow('Line', theme.warn(String(cfg.warnings[0].line)), innerW));
    } else if (cfg.errorLine) {
      content.push(kvRow('Line', theme.err(String(cfg.errorLine)), innerW));
    }
    if (item.path) content.push(kvRow('File', theme.muted(sanitizeText(item.path)), innerW));
    content.push('');
    const fallbackMsg = isSkipped
      ? 'Skipped (>512 KB validation limit)'
      : isUnreadable
        ? 'Unable to read config file'
        : isWarning
          ? cfg.warnings[0]?.message || 'Config warning'
          : 'Syntax error detected';
    pushWrapped(
      content,
      isWarning ? cfg.warnings[0]?.message || item.detail || fallbackMsg : cfg.errorMessage || item.detail || fallbackMsg,
      innerW,
      isSkipped ? theme.subtle : theme.warn
    );
    if (isFixableWinTomlBackslashItem(item)) {
      actionRows.push(
        `${theme.keyCap('f')} ${theme.accent2('escape TOML (diff)')}  ${theme.keyCap('v')} ${theme.text('preview')}  ${theme.keyCap('o')} ${theme.text('open')}`
      );
    } else {
      actionRows.push(
        `${theme.keyCap('v')} ${theme.text('preview')}  ${theme.keyCap('o')} ${theme.text('open')}  ${theme.keyCap('a')} ${theme.accent2('ask agent')}`
      );
    }
  } else if (kind === 'config-secret') {
    const sf = item.secretFinding || {};
    content.push(
      ` ${c.bold(theme.err(sanitizeText(sf.secretType || 'Plaintext Secret')))} ${theme.muted('· config secret')}`
    );
    content.push(sep);
    if (sf.harness || item.harness) {
      content.push(kvRow('Harness', theme.accent2(sanitizeText(String(sf.harness || item.harness))), innerW));
    }
    if (sf.scope) content.push(kvRow('Scope', sf.scope === 'project' ? theme.warn('project') : theme.subtle('global'), innerW));
    if (sf.keyHint) content.push(kvRow('Key', theme.warn(sanitizeText(sf.keyHint)), innerW));
    if (sf.line) content.push(kvRow('Line', theme.err(String(sf.line)), innerW));
    if (item.path) content.push(kvRow('File', theme.muted(sanitizeText(item.path)), innerW));
    content.push('');
    pushWrapped(
      content,
      item.detail || 'Move hardcoded secrets out of config files and use ${ENV_VAR} interpolation instead.',
      innerW,
      theme.subtle
    );
    if (item.path) {
      actionRows.push(
        `${theme.keyCap('v')} ${theme.text('preview')}  ${theme.keyCap('o')} ${theme.text('open')}  ${theme.keyCap('a')} ${theme.accent2('ask agent')}`
      );
    } else {
      actionRows.push(`${theme.keyCap('a')} ${theme.accent2('ask agent')}`);
    }
  } else if (kind === 'workspace-approval') {
    content.push(
      ` ${c.bold(theme.warn(sanitizeText(item.title || 'Workspace Approval')))} ${theme.muted('· repo policy')}`
    );
    content.push(sep);
    if (item.harness) content.push(kvRow('Harness', theme.accent2(sanitizeText(String(item.harness))), innerW));
    if (item.subtitle) content.push(kvRow('Setting', theme.warn(sanitizeText(item.subtitle)), innerW));
    if (item.path) content.push(kvRow('File', theme.muted(sanitizeText(item.path)), innerW));
    content.push('');
    pushWrapped(
      content,
      item.detail || 'Overly permissive workspace approval setting detected in repository config.',
      innerW,
      theme.subtle
    );
    if (item.path) {
      actionRows.push(
        `${theme.keyCap('v')} ${theme.text('preview')}  ${theme.keyCap('o')} ${theme.text('open')}  ${theme.keyCap('a')} ${theme.accent2('ask agent')}`
      );
    } else {
      actionRows.push(`${theme.keyCap('a')} ${theme.accent2('ask agent')}`);
    }
  } else if (kind === 'auth-perms') {
    content.push(
      ` ${c.bold(theme.warn(sanitizeText(item.title || 'Credential Permissions')))} ${theme.muted('· POSIX mode')}`
    );
    content.push(sep);
    if (item.harness) content.push(kvRow('Harness', theme.accent2(sanitizeText(String(item.harness))), innerW));
    if (item.modeOctal) content.push(kvRow('Mode', theme.warn(sanitizeText(item.modeOctal)), innerW));
    content.push(kvRow('Expected', theme.ok('600 (owner-only)'), innerW));
    if (item.path) content.push(kvRow('File', theme.muted(sanitizeText(item.path)), innerW));
    content.push('');
    pushWrapped(
      content,
      item.detail || 'Restrict credential file permissions with chmod 600.',
      innerW,
      theme.subtle
    );
    actionRows.push(`${theme.keyCap('f')} ${theme.ok('chmod 600')}`);
  } else if (kind === 'mcp-broken' || kind === 'mcp-windows') {
    const mcp = item.mcp || {};
    const isWinWarn = kind === 'mcp-windows';
    content.push(
      ` ${c.bold((isWinWarn ? theme.warn : theme.err)(sanitizeText(mcp.name || item.title)))} ${theme.muted(isWinWarn ? '· Windows MCP' : '· broken MCP')}`
    );
    content.push(sep);
    if (mcp.source) content.push(kvRow('Source', theme.subtle(sanitizeText(mcp.source)), innerW));
    if (mcp.transport) content.push(kvRow('Transport', theme.accent2(sanitizeText(mcp.transport)), innerW));
    if (mcp.target) content.push(kvRow('Target', theme.warn(sanitizeText(mcp.target)), innerW));
    if (item.path) content.push(kvRow('Config', theme.muted(sanitizeText(item.path)), innerW));
    content.push('');
    pushWrapped(content, item.detail, innerW, theme.subtle);
    actionRows.push(
      isWinWarn
        ? `${theme.keyCap('f')} ${theme.accent2('auto-fix (diff)')}  ${theme.keyCap('v')} ${theme.text('preview')}  ${theme.keyCap('o')} ${theme.text('open')}`
        : `${theme.keyCap('v')} ${theme.text('preview')}  ${theme.keyCap('o')} ${theme.text('open')}  ${theme.keyCap('i')} ${theme.accent2('discover')}`
    );
  } else if (kind === 'hook-broken' || kind === 'hook-crlf' || kind === 'hook-hygiene') {
    const isBrokenHook = kind === 'hook-broken';
    const hookTag = isBrokenHook
      ? '· broken hook'
      : kind === 'hook-crlf'
        ? '· CRLF shebang'
        : '· hook hygiene';
    content.push(
      ` ${c.bold((isBrokenHook ? theme.err : theme.warn)(sanitizeText(item.title || 'Hook')))} ${theme.muted(hookTag)}`
    );
    content.push(sep);
    if (item.harness) content.push(kvRow('Harness', theme.accent2(sanitizeText(String(item.harness))), innerW));
    if (item.hook?.event) content.push(kvRow('Event', theme.subtle(sanitizeText(String(item.hook.event))), innerW));
    if (item.path) content.push(kvRow('Path', theme.muted(sanitizeText(item.path)), innerW));
    content.push('');
    pushWrapped(content, item.detail, innerW, theme.subtle);
    if (item.path) {
      actionRows.push(
        kind === 'hook-crlf'
          ? `${theme.keyCap('f')} ${theme.ok('normalize LF')}  ${theme.keyCap('v')} ${theme.text('preview')}  ${theme.keyCap('o')} ${theme.text('open')}`
          : `${theme.keyCap('v')} ${theme.text('preview')}  ${theme.keyCap('o')} ${theme.text('open')}  ${theme.keyCap('a')} ${theme.accent2('ask agent')}`
      );
    } else {
      actionRows.push(`${theme.keyCap('a')} ${theme.accent2('ask agent')}`);
    }
  } else if (
    kind === 'instruction-shadowing' ||
    kind === 'instruction-size' ||
    kind === 'instruction-hygiene'
  ) {
    const sev = normalizeSeverity(item.severity);
    const headerColor = sev === 'error' ? theme.err : sev === 'info' ? theme.info : theme.warn;
    const tag =
      kind === 'instruction-shadowing'
        ? '· instruction shadowing'
        : kind === 'instruction-size'
          ? '· instruction size cap'
          : '· rules hygiene';
    content.push(` ${c.bold(headerColor(sanitizeText(item.title || 'Rules')))} ${theme.muted(tag)}`);
    content.push(sep);
    if (item.harness) {
      const hLabel = typeof item.harness === 'string' ? item.harness : item.harness?.name || item.harness?.id;
      if (hLabel) content.push(kvRow('Harness', theme.accent2(sanitizeText(String(hLabel))), innerW));
    }
    if (item.subtitle) content.push(kvRow('Status', headerColor(sanitizeText(item.subtitle)), innerW));
    if (item.sizeBytes > 0) content.push(kvRow('Size', theme.subtle(formatBytes(item.sizeBytes)), innerW));
    const dup = item.duplicateParagraph;
    if (dup) {
      content.push(kvRow('Class', headerColor(sanitizeText(dup.classification)), innerW));
      content.push(kvRow('Loaded by', theme.accent2(sanitizeText(dup.consumers.join(', ') || '—')), innerW));
      for (const occ of dup.occurrences.slice(0, 5)) {
        const at = `${redactDoctorText(occ.path)}:${occ.lineStart}`;
        content.push(kvRow('At', theme.muted(sanitizeText(at)), innerW));
      }
      if (dup.occurrences.length > 5) content.push(' ' + theme.muted(`… and ${dup.occurrences.length - 5} more`));
      content.push('');
      pushWrapped(content, `“${dup.preview}”`, innerW, theme.text);
    } else if (item.path) {
      content.push(kvRow('File', theme.muted(sanitizeText(item.path)), innerW));
    }
    content.push('');
    pushWrapped(content, item.detail || 'Instruction / rules hygiene issue detected.', innerW, theme.subtle);
    if (dup) {
      actionRows.push(
        `${theme.keyCap('f')} ${theme.accent2('dedupe (diff)')}  ${theme.keyCap('v')} ${theme.text('preview')}  ${theme.keyCap('o')} ${theme.text('open')}`
      );
    } else if (item.path) {
      actionRows.push(
        `${theme.keyCap('v')} ${theme.text('preview')}  ${theme.keyCap('o')} ${theme.text('open')}  ${theme.keyCap('a')} ${theme.accent2('ask agent')}`
      );
    } else {
      actionRows.push(`${theme.keyCap('a')} ${theme.accent2('ask agent')}`);
    }
  } else if (kind === 'lsp-broken') {
    const lsp = item.lsp || {};
    content.push(` ${c.bold(theme.err(sanitizeText(lsp.name || item.title)))} ${theme.muted('· missing LSP')}`);
    content.push(sep);
    if (lsp.language) content.push(kvRow('Language', theme.accent2(sanitizeText(lsp.language)), innerW));
    if (lsp.command) content.push(kvRow('Command', theme.warn(sanitizeText(lsp.command)), innerW));
    if (lsp.source) content.push(kvRow('Source', theme.subtle(sanitizeText(lsp.source)), innerW));
    if (item.path) content.push(kvRow('Config', theme.muted(sanitizeText(item.path)), innerW));
    content.push('');
    pushWrapped(content, item.detail, innerW, theme.subtle);
    actionRows.push(
      `${theme.keyCap('f')} ${theme.accent2('install')}  ${theme.keyCap('i')} ${theme.accent2('discover')}  ${theme.keyCap('o')} ${theme.text('open')}  ${theme.keyCap('v')} ${theme.text('preview')}`
    );
  } else if (kind === 'lsp-off-path') {
    const lsp = item.lsp || {};
    content.push(` ${c.bold(theme.warn(sanitizeText(lsp.name || item.title)))} ${theme.muted('· LSP off PATH')}`);
    content.push(sep);
    if (lsp.language) content.push(kvRow('Language', theme.accent2(sanitizeText(lsp.language)), innerW));
    if (item.path) content.push(kvRow('Binary', theme.subtle(sanitizeText(item.path)), innerW));
    if (item.addPathDir) content.push(kvRow('Dir', theme.warn(sanitizeText(item.addPathDir)), innerW));
    content.push('');
    pushWrapped(content, 'Language server binary exists on disk, but its directory is not on your PATH.', innerW, theme.subtle);
    actionRows.push(`${theme.keyCap('p')} ${theme.text('add to PATH')}  ${theme.keyCap('i')} ${theme.accent2('discover')}`);
  } else if (kind === 'repair') {
    const h = item.harness || {};
    content.push(` ${c.bold(theme.err(sanitizeText(h.name || item.title)))} ${theme.muted('· repair needed')}`);
    content.push(sep);
    pushWrapped(content, item.detail, innerW, theme.text);
    if (h.healthDetail) {
      content.push('');
      content.push(' ' + theme.muted('Last update.log error:'));
      pushWrapped(content, h.healthDetail, innerW, theme.warn);
    }
    content.push('');
    content.push(kvRow('Repair', theme.accent2(sanitizeText(h.repairAction?.label || 'manual')), innerW));
    if (h.doctorAction) content.push(kvRow('Doctor', theme.accent2(sanitizeText(h.doctorAction.label)), innerW));
    const repairActs = [`${theme.keyCap('f')} ${theme.text('repair + verify')}`];
    if (h.doctorAction) {
      repairActs.push(`${theme.keyCap('o')} ${theme.text('native doctor')}`);
    } else if (item.path) {
      repairActs.push(`${theme.keyCap('o')} ${theme.text('open folder')}`);
    }
    actionRows.push(repairActs.join('  '));
  } else if (kind === 'path' || kind === 'not-in-path') {
    const h = item.harness || {};
    const dir = item.addPathDir || h.activeDir || '';
    content.push(` ${c.bold(theme.warn(sanitizeText(h.name || item.title)))} ${theme.muted('· missing from PATH')}`);
    content.push(sep);
    if (h.activePath || item.path) content.push(kvRow('Binary', theme.subtle(sanitizeText(h.activePath || item.path)), innerW));
    if (dir) content.push(kvRow('Dir', theme.accent2(sanitizeText(dir)), innerW));
    content.push('');
    pushWrapped(content, 'Found on disk, but its directory is not in your User PATH.', innerW, theme.subtle);
    actionRows.push(`${theme.keyCap('p')} ${theme.text('add to User PATH')}`);
  } else if (kind === 'npm-allow-scripts') {
    const info = item.npmAllowScripts || {};
    const h = item.harness || {};
    content.push(
      ` ${c.bold(theme.warn(sanitizeText(h.name || info.pkgName || item.title)))} ${theme.muted('· allowScripts')}`
    );
    content.push(sep);
    if (info.spec) content.push(kvRow('Package', theme.accent2(sanitizeText(info.spec)), innerW));
    if (Array.isArray(info.stalePins) && info.stalePins.length > 0) {
      content.push(kvRow('Stale Pin', theme.warn(sanitizeText(info.stalePins.join(', '))), innerW));
    }
    if (info.scriptsSummary) content.push(kvRow('Scripts', theme.warn(sanitizeText(info.scriptsSummary)), innerW));
    if (info.prefixDir) content.push(kvRow('Prefix', theme.muted(sanitizeText(info.prefixDir)), innerW));
    content.push('');
    pushWrapped(
      content,
      item.detail || 'npm 11.20+ allowScripts skipped lifecycle install scripts for this package.',
      innerW,
      theme.subtle,
      4
    );
    const scriptActs = info.canAutoFix === false ? [] : [`${theme.keyCap('f')} ${theme.accent2('approve policy')}`];
    if (item.path) scriptActs.push(`${theme.keyCap('o')} ${theme.text('open package.json')}`);
    actionRows.push(scriptActs.join('  '));
  } else if (kind === 'duplicate') {
    const h = item.harness || {};
    const dup = item.duplicate || {};
    content.push(` ${c.bold(theme.warn(sanitizeText(h.name || item.title)))} ${theme.muted('· duplicate')}`);
    content.push(sep);
    content.push(kvRow('Kept', theme.ok(sanitizeText(h.source || '—')), innerW));
    content.push(kvRow('Dup', theme.warn(sanitizeText(dup.source || '—')), innerW));
    content.push(kvRow('Version', theme.subtle(sanitizeText(dup.version || '—')), innerW));
    if (dup.sizeBytes) content.push(kvRow('Disk', theme.subtle(formatBytes(dup.sizeBytes)), innerW));
    content.push(kvRow('Reason', theme.muted(sanitizeText(dup.reason || '—')), innerW));
    content.push(kvRow('Path', theme.muted(sanitizeText(dup.path || item.path || '—')), innerW));
    content.push(kvRow('Action', theme.accent2(sanitizeText(dup.removeAction?.label || 'Manual')), innerW));
    actionRows.push(`${theme.keyCap('x')} ${theme.warn('choose kept')}  ${theme.keyCap('d')} ${theme.text('remove')}  ${theme.keyCap('D')} ${theme.text('all')}`);
  } else if (kind === 'arch' || kind === 'arch-mismatch') {
    const target = item.harness || item.desktopApp || {};
    content.push(` ${c.bold(theme.warn(sanitizeText(target.name || item.title)))} ${theme.muted('· arch mismatch')}`);
    content.push(sep);
    content.push(kvRow('Installed', theme.warn(`${icons.warn} ${sanitizeText(target.arch || '—')}`), innerW));
    content.push(kvRow('Host OS', theme.ok(sanitizeText(target.hostArch || '—')), innerW));
    content.push(kvRow('Path', theme.muted(sanitizeText(target.activePath || target.installPath || item.path || '—')), innerW));
    content.push('');
    pushWrapped(content, item.detail, innerW, theme.subtle);
    if (item.harness?.fixArchAction) {
      content.push(kvRow('Action', theme.accent2(sanitizeText(item.harness.fixArchAction.label)), innerW));
      if (item.harness.fixArchAction.cmd) {
        actionRows.push(
          `${theme.keyCap('f')} ${theme.text(item.harness.fixArchAction.available ? `reinstall ${target.hostArch}` : 'check update')}`
        );
      }
    }
  } else if (kind === 'state-bloat') {
    const sb = item.stateBloat || {};
    const sev = normalizeSeverity(item.severity);
    const isErr = sev === 'error';
    const isInfo = sev === 'info';
    const headerColor = isErr ? theme.err : isInfo ? theme.info : theme.warn;
    const isIncomplete = Boolean(sb.truncated || sb.incomplete || sb.readErrors > 0);
    const headerTag =
      isIncomplete && sb.exceededThreshold === false
        ? sb.readErrors > 0 && !sb.truncated
          ? '· scan incomplete'
          : '· scan capped'
        : '· state bloat';
    content.push(
      ` ${c.bold(headerColor(sanitizeText(sb.label || item.title || 'State Bloat')))} ${theme.muted(headerTag)}`
    );
    content.push(sep);
    if (item.harness || sb.harnessId) {
      content.push(kvRow('Harness', theme.accent2(sanitizeText(String(item.harness || sb.harnessId))), innerW));
    }
    if (sb.refCount != null) {
      content.push(kvRow('Refs', (isErr ? theme.err : isInfo ? theme.info : theme.warn)(`${sb.refCount}${isIncomplete ? '+' : ''}`), innerW));
    }
    if (item.sizeBytes > 0) {
      content.push(
        kvRow('Footprint', (isErr ? theme.err : isInfo ? theme.info : theme.warn)(`${formatBytes(item.sizeBytes)}${isIncomplete ? '+' : ''}`), innerW)
      );
    }
    if (sb.walBytes > 0) {
      content.push(kvRow('WAL', theme.subtle(formatBytes(sb.walBytes)), innerW));
    }
    if (item.path) content.push(kvRow('Path', theme.muted(sanitizeText(item.path)), innerW));
    content.push('');
    pushWrapped(content, item.detail || 'Harness state directory exceeds bloat threshold.', innerW, theme.subtle);
    if (isItemAutoFixable(item)) {
      actionRows.push(`${theme.keyCap('f')} ${theme.accent2('prune old')}  ${theme.keyCap('o')} ${theme.text('open folder')}`);
    } else if (item.path) {
      actionRows.push(`${theme.keyCap('o')} ${theme.text('open folder')}`);
    }
  } else if (kind === 'cache-bloat') {
    const h = item.harness || {};
    const cacheDirs = item.cacheDirs || item.pruneTarget?.cacheDirs || [];
    const canPrune = Boolean(item.pruneTarget?.canPrune && cacheDirs.length > 0);
    const ascii = getIconMode() === 'ascii';
    const isCapped = Boolean(item.footprintCapped || h.diskFootprintCapped);
    const isUnscanned = Boolean(item.footprintUnscanned || h.diskFootprintUnscanned);
    const footprintVal = formatDiskFootprint(isUnscanned ? null : item.sizeBytes || 0, {
      capped: isCapped,
      unscanned: isUnscanned,
      ascii,
    });
    content.push(` ${c.bold(theme.warn(sanitizeText(h.name || item.title)))} ${theme.muted(canPrune ? '· cache bloat' : '· data footprint')}`);
    content.push(sep);
    content.push(kvRow('Footprint', theme.warn(footprintVal), innerW));
    if (canPrune) {
      content.push(kvRow('Caches', theme.subtle(`${cacheDirs.length} dir${cacheDirs.length === 1 ? '' : 's'}`), innerW));
      for (const dir of cacheDirs.slice(0, 3)) {
        content.push(kvRow('Dir', theme.muted(sanitizeText(dir)), innerW));
      }
    } else if (item.path) {
      content.push(kvRow('Data Dir', theme.muted(sanitizeText(item.path)), innerW));
    }
    content.push('');
    pushWrapped(content, item.detail, innerW, theme.subtle);
    if (canPrune) {
      actionRows.push(`${theme.keyCap('K')} ${theme.text('prune harness cache')}`);
    } else if (item.path) {
      actionRows.push(`${theme.keyCap('o')} ${theme.text('open folder')}`);
    }
  } else if (kind === 'stale-lock') {
    const h = item.harness || {};
    content.push(` ${c.bold(theme.warn(sanitizeText(h.name || item.title)))} ${theme.muted('· stale lock')}`);
    content.push(sep);
    content.push(kvRow('Size', theme.subtle(formatBytes(item.sizeBytes || 0)), innerW));
    if (item.path) content.push(kvRow('Lockfile', theme.muted(sanitizeText(item.path)), innerW));
    content.push('');
    pushWrapped(content, item.detail, innerW, theme.subtle);
    actionRows.push(`${theme.keyCap('f')} ${theme.text('remove stale lockfile')}`);
  } else if (kind === 'path-hygiene') {
    const dirs = Array.isArray(item.dirs) ? item.dirs : [];
    const label =
      item.hygieneKind === 'dead'
        ? 'dead PATH dirs'
        : item.hygieneKind === 'skipped-wsl'
          ? 'unprobed WSL UNC entries'
          : 'duplicate PATH entries';
    const headerColor = item.hygieneKind === 'dead' ? theme.warn : theme.info;
    content.push(` ${c.bold(headerColor('PATH Hygiene'))} ${theme.muted(`· ${label}`)}`);
    content.push(sep);
    content.push(kvRow('Count', theme.warn(String(dirs.length)), innerW));
    const maxList = Math.max(2, innerH - 10);
    for (const d of dirs.slice(0, maxList)) {
      content.push(' ' + truncateVisible(theme.muted(`• ${sanitizeText(d)}`), innerW - 2));
    }
    if (dirs.length > maxList) {
      content.push(' ' + theme.muted(`… and ${dirs.length - maxList} more`));
    }
    if (item.hygieneKind === 'dead' || item.hygieneKind === 'duplicates') {
      actionRows.push(`${theme.keyCap('f')} ${theme.ok('clean User PATH')}`);
    }
  } else if (kind === 'node-eol' || kind === 'node-outdated') {
    const rt = item.nodeRuntime || {};
    const color = item.severity === 'info' ? theme.info : theme.warn;
    const what = rt.eol?.isEol ? 'end-of-life' : kind === 'node-eol' ? 'approaching end-of-life' : 'behind Active LTS';
    content.push(` ${c.bold(color(`Node.js v${sanitizeText(rt.version || '?')}`))} ${theme.muted(`· ${what}`)}`);
    content.push(sep);
    content.push(kvRow('Manager', theme.accent2(sanitizeText(rt.manager?.label || 'unknown')), innerW));
    if (rt.lts?.activeVersion) content.push(kvRow('Active LTS', theme.ok(`v${sanitizeText(rt.lts.activeVersion)}`), innerW));
    if (rt.eol?.date) content.push(kvRow('EOL', theme.subtle(sanitizeText(rt.eol.date)), innerW));
    for (const cmd of rt.upgrade?.commands || []) content.push(kvRow('Upgrade', theme.accent2(sanitizeText(cmd)), innerW));
    content.push('');
    pushWrapped(content, item.detail, innerW, theme.subtle);
    if (rt.upgrade?.auto) actionRows.push(`${theme.keyCap('f')} ${theme.accent2('upgrade')}`);
  } else if (kind === 'toolchain') {
    const tool = item.toolchain || {};
    content.push(` ${c.bold(theme.warn(sanitizeText(tool.name || item.title)))} ${theme.muted('· missing runtime')}`);
    content.push(sep);
    content.push(kvRow('Runtime', theme.accent2(sanitizeText(tool.name || '—')), innerW));
    content.push(kvRow('Priority', tool.essential ? theme.warn('core') : theme.muted('optional'), innerW));
    content.push('');
    pushWrapped(content, item.detail || 'Executable not found on PATH.', innerW, theme.subtle);
    const allTools = state?.doctorDiagnostics?.toolchains || [];
    if (allTools.length > 0) {
      const ready = allTools.filter((t) => t.available).map((t) => t.name).join(', ') || 'none';
      content.push('');
      content.push(kvRow('Ready', theme.ok(sanitizeText(ready)), innerW));
    }
    actionRows.push(`${theme.keyCap('f')} ${theme.accent2('install')}  ${theme.keyCap('i')} ${theme.accent2('discover')}`);
  } else if (kind === 'skill-duplicate') {
    const sk = item.skill || {};
    content.push(` ${c.bold(theme.warn(sanitizeText(sk.name || item.title || 'Duplicate Skill')))} ${theme.muted('· duplicate skill')}`);
    content.push(sep);
    if (Array.isArray(sk.scopes) && sk.scopes.length > 0) {
      content.push(kvRow('Scopes', theme.subtle(sanitizeText(redactDoctorText(sk.scopes.join(', ')))), innerW));
    }
    if (Array.isArray(sk.paths)) {
      for (const sp of sk.paths.slice(0, 3)) {
        content.push(kvRow('Copy', theme.muted(sanitizeText(sp)), innerW));
      }
    }
    content.push('');
    pushWrapped(content, item.detail || 'Identical skill copies detected across harnesses.', innerW, theme.subtle);
    actionRows.push(`${theme.keyCap('f')} ${theme.accent2('symlink/dedupe')}  ${theme.keyCap('v')} ${theme.text('preview')}`);
  } else if (kind === 'skill-override') {
    const sk = item.skill || {};
    content.push(` ${c.bold(theme.accent2(sanitizeText(sk.name || item.title || 'Skill Override')))} ${theme.muted('· skill override')}`);
    content.push(sep);
    if (Array.isArray(sk.scopes) && sk.scopes.length > 0) {
      content.push(kvRow('Scopes', theme.subtle(sanitizeText(redactDoctorText(sk.scopes.join(', ')))), innerW));
    }
    if (Array.isArray(sk.paths) && sk.paths.length > 0) {
      for (const sp of sk.paths.slice(0, 3)) {
        content.push(kvRow('Copy', theme.muted(sanitizeText(sp)), innerW));
      }
    } else if (item.path) {
      content.push(kvRow('File', theme.muted(sanitizeText(item.path)), innerW));
    }
    content.push('');
    pushWrapped(content, item.detail || 'Customized local skill override across harness locations.', innerW, theme.subtle);
    if (item.path) {
      actionRows.push(
        `${theme.keyCap('f')} ${theme.accent2('resolve')}  ${theme.keyCap('v')} ${theme.text('preview/diff')}  ${theme.keyCap('o')} ${theme.text('open')}`
      );
      actionRows.push(`${theme.keyCap('a')} ${theme.accent2('ask agent')}`);
    } else {
      actionRows.push(`${theme.keyCap('f')} ${theme.accent2('resolve')}  ${theme.keyCap('a')} ${theme.accent2('ask agent')}`);
    }
  } else if (kind === 'auth-conflict' || kind === 'auth-override') {
    const isWarn = normalizeSeverity(item.severity) === 'warn';
    content.push(
      ` ${c.bold((isWarn ? theme.warn : theme.info)(sanitizeText(item.title || 'Auth')))} ${theme.muted(kind === 'auth-conflict' ? '· auth conflict' : '· auth override')}`
    );
    content.push(sep);
    if (item.envVar) content.push(kvRow('Env Var', theme.accent2(sanitizeText(item.envVar)), innerW));
    if (item.overrideTarget) content.push(kvRow('Target', theme.subtle(sanitizeText(item.overrideTarget)), innerW));
    content.push('');
    pushWrapped(content, item.detail || 'Auth configuration notice.', innerW, theme.subtle);
    actionRows.push(`${theme.keyCap('a')} ${theme.accent2('ask agent')}`);
  } else if (kind === 'auth') {
    const auth = item.auth || {};
    content.push(` ${c.bold(theme.info(sanitizeText(auth.name || item.title)))} ${theme.muted('· auth presence')}`);
    content.push(sep);
    content.push(kvRow('Status', auth.present ? theme.ok('present') : theme.warn('missing'), innerW));
    content.push(kvRow('Auth File', auth.hasAuthFile ? theme.ok('present') : theme.muted('missing'), innerW));
    content.push(kvRow('Env Key', auth.hasEnvKey ? theme.ok('present') : theme.muted('missing'), innerW));
    if (auth.expectedEnvVars?.length) {
      content.push(kvRow('Env Vars', theme.subtle(sanitizeText(auth.expectedEnvVars.join(', '))), innerW));
    }
    content.push('');
    pushWrapped(content, 'Presence check only — secret values are never read or displayed.', innerW, theme.muted);
  } else if (kind === 'hm-shadowed') {
    const active = item.activeInstall || null;
    const shadowed = Array.isArray(item.shadowedInstalls) ? item.shadowedInstalls : [];
    const totalCount = (active ? 1 : 0) + shadowed.length;
    content.push(` ${c.bold(theme.warn('Multiple hm Installs'))} ${theme.muted(`· ${totalCount || 2} on PATH`)}`);
    content.push(sep);
    if (active) {
      const ver = active.version ? ` v${sanitizeText(active.version)}` : '';
      content.push(kvRow('Active', theme.ok(`${sanitizeText(active.installType || 'manual')}${ver}`), innerW));
      if (active.execPath) content.push(kvRow('Path', theme.muted(sanitizeText(active.execPath)), innerW));
    }
    for (const sh of shadowed.slice(0, 3)) {
      const ver = sh.version ? ` v${sanitizeText(sh.version)}` : '';
      content.push(kvRow('Shadowed', theme.warn(`${sanitizeText(sh.installType || 'manual')}${ver}`), innerW));
      if (sh.execPath) content.push(kvRow('Path', theme.muted(sanitizeText(sh.execPath)), innerW));
    }
    if (shadowed.length > 3) {
      content.push(' ' + theme.muted(`… and ${shadowed.length - 3} more shadowed`));
    }
    content.push('');
    pushWrapped(
      content,
      'Choose which hm installation to keep and safely remove shadowed copies (config.json & backups are preserved).',
      innerW,
      theme.subtle
    );
    actionRows.push(
      isItemAutoFixable(item)
        ? `${theme.keyCap('f')} ${theme.accent2('choose kept & fix')}${item.path ? `  ${theme.keyCap('o')} ${theme.text('open folder')}` : ''}`
        : `${theme.keyCap('f')} ${theme.text('manual guidance')}${item.path ? `  ${theme.keyCap('o')} ${theme.text('open folder')}` : ''}`
    );
  } else if (kind === 'artifact') {
    const art = item.artifact || {};
    content.push(` ${c.bold(theme.accent2(sanitizeText(art.name || item.title)))}`);
    content.push(sep);
    content.push(kvRow('Type', theme.subtle(sanitizeText(art.type || 'artifact')), innerW));
    content.push(kvRow('Size', theme.warn(formatBytes(art.sizeBytes ?? item.sizeBytes ?? 0)), innerW));
    content.push(kvRow('Path', theme.muted(sanitizeText(art.path || item.path || '—')), innerW));
    actionRows.push(`${theme.keyCap('O')} ${theme.text('clean .old')}  ${theme.keyCap('C')} ${theme.text('clean all')}`);
  } else {
    content.push(` ${c.bold(theme.text(sanitizeText(item.title || 'Diagnostic')))}`);
    content.push(sep);
    if (item.path) {
      content.push(kvRow('Path', theme.muted(sanitizeText(item.path)), innerW));
    }
    if (item.detail) {
      content.push('');
      pushWrapped(content, item.detail, innerW, theme.subtle);
    }
    if (itemTier === FIX_TIERS.MANUAL_GUIDED) {
      if (item.path && TIER3_FILE_BACKED_PREVIEW_KINDS.has(kind)) {
        actionRows.push(
          `${theme.keyCap('v')} ${theme.text('preview')}  ${theme.keyCap('o')} ${theme.text('open')}  ${theme.keyCap('a')} ${theme.accent2('ask agent')}`
        );
      } else {
        actionRows.push(`${theme.keyCap('a')} ${theme.accent2('ask agent')}`);
      }
    }
  }

  // Surface canonical Fix Tier row on every inspected Doctor item
  if (content.length >= 2) {
    content.splice(2, 0, kvRow('Fix Tier', tierSummaryValue, innerW));
  } else {
    content.push(kvRow('Fix Tier', tierSummaryValue, innerW));
  }

  // Surface concise redacted next steps for Tier 3 (manual-guided) diagnostics
  if (itemTier === FIX_TIERS.MANUAL_GUIDED) {
    const nextSteps = buildTier3RemediationSteps(item);
    if (nextSteps.length > 0) {
      content.push('');
      content.push(' ' + theme.muted('Next Steps:'));
      for (let i = 0; i < Math.min(3, nextSteps.length); i++) {
        pushWrapped(content, `${i + 1}. ${nextSteps[i]}`, innerW, theme.subtle, 2);
      }
    }
  }

  if (actionRows.length === 0) {
    actionRows.push(`${theme.keyCap('a')} ${theme.accent2('ask agent')}`);
  }

  // Reserve room for action footer at bottom of Inspector / Popup
  // Repeat [a] ask agent here only when no action row shows it.
  const askHint = actionRows.some((r) => r.includes('ask agent')) ? '' : `${theme.keyCap('a')} ${theme.accent2('ask agent')}  `;
  const globalRow = `${askHint}${theme.keyCap('B')} ${theme.subtle('batch doctors')}  ${theme.keyCap('c')} ${theme.subtle('copy report')}`;
  const footerLines = isPopup
    ? [sep, popupFooterLine]
    : [sep, ...actionRows.map((r) => ' ' + truncateVisible(r, innerW - 1)), ' ' + truncateVisible(globalRow, innerW - 1)];
  const bodyCap = Math.max(1, innerH - footerLines.length);
  const maxScroll = Math.max(0, content.length - bodyCap);
  const scrollOff = Math.max(0, Math.min(Math.floor(Number(state?.inspectorScroll) || 0), maxScroll));
  const visibleBody = content.slice(scrollOff, scrollOff + bodyCap);
  if (isPopup) {
    while (visibleBody.length < bodyCap) visibleBody.push('');
  }
  const rightTitle =
    maxScroll > 0
      ? theme.muted(`${scrollOff + 1}-${Math.min(content.length, scrollOff + bodyCap)}/${content.length}${isPopup ? '' : ' [ ]'}`)
      : '';
  if (hitMap) hitMap.inspectorMaxScroll = maxScroll;
  const finalContent = [...visibleBody, ...footerLines].slice(0, innerH);
  const scrollbar =
    maxScroll > 0
      ? { offset: scrollOff, visible: bodyCap, total: content.length }
      : null;

  return renderBox({
    title: boxTitle,
    rightTitle,
    width,
    height,
    content: finalContent,
    focused: isPopup,
    dimInactive: !isPopup,
    scrollbar,
  });
}
