/**
 * Shared JSDoc `@typedef` contracts for core cross-module data shapes in Harness Manager (`hm`).
 *
 * Modules can import types in JSDoc comments with zero runtime overhead:
 *   `@param {import('./types.js').HarnessItem} item`
 *   `@returns {import('./types.js').ArchEval}`
 */

export const TYPE_CONTRACT_VERSION = 1;

export const CORE_TYPE_NAMES = Object.freeze([
  'CommandAction',
  'RemoveAction',
  'LatestSource',
  'PlatformTarget',
  'HarnessCatalogEntry',
  'ArchStatus',
  'ArchEval',
  'HarnessDuplicate',
  'HarnessItem',
  'ScanHarnessesResult',
  'DesktopLaunchAction',
  'DesktopApp',
  'DesktopScanResult',
  'HarnessConfigSummary',
  'McpServerRecord',
  'McpGroup',
  'SkillCopyRecord',
  'SkillRecord',
  'LspRecord',
  'RuleRecord',
  'HookRecord',
  'EcosystemResult',
  'DoctorSeverity',
  'DoctorDiagnostic',
  'DoctorSummary',
  'DoctorDiagnosticsResult',
  'HmUiConfig',
  'HmConfig',
  'EffectiveUi',
  'TuiTabDef',
  'TuiState',
  'CliCommandSpec',
  'ParsedCliArgs',
  'CliContext',
  'ApiCallOptions',
  'ApiErrorDetail',
  'ApiSuccessEnvelope',
  'ApiErrorEnvelope',
  'ApiResult',
  'CliJsonValidationResult',
]);

/**
 * Executable command specification used for install, update, repair, doctor, and removal actions.
 * @typedef {Object} CommandAction
 * @property {string} label - Human-readable command label for display in CLI/TUI.
 * @property {string | null} cmd - Executable name/path, or `null` when manual action is required.
 * @property {string[]} args - Explicit argument vector passed with `shell: false`.
 * @property {string} [cwd] - Optional working directory for the action.
 * @property {boolean} [isRepair] - True when an update action performs a repair workflow.
 * @property {boolean} [isCheckOnly] - True when an architecture fix only checks upstream availability.
 * @property {string} [note] - Optional user-facing note explaining the action or limitation.
 */

/**
 * Discriminated removal descriptor returned by `buildRemoveAction()` and consumed by `removeInstallAction()`.
 * @typedef {{ type: 'npm-global', pkg: string, prefix: string | null, label: string }
 *   | { type: 'local-npm-dir', dir: string, pkg: string | null, verifiedWrapper: boolean, binDir: string, label: string }
 *   | { type: 'npm-local', dir: string, pkg: string, label: string }
 *   | { type: 'file', filePath: string, label: string }} RemoveAction
 */

/**
 * Upstream version resolution source for a harness.
 * @typedef {{ type: 'npm', pkg: string }
 *   | { type: 'github', repo: string }
 *   | { type: 'pypi', pkg: string }
 *   | { type: 'none' }} LatestSource
 */

/**
 * Canonical runtime environment target used to scope Discover catalog entries.
 * @typedef {'win32' | 'darwin' | 'linux' | 'wsl'} PlatformTarget
 */

/**
 * Curated catalog entry describing a known AI coding harness.
 * @typedef {Object} HarnessCatalogEntry
 * @property {string} id
 * @property {1 | 2} tier - Support tier: `1` (deep config/MCP/instruction/doctor support) or `2` (best-effort detection).
 * @property {string} name
 * @property {string} vendor
 * @property {string} category
 * @property {string[]} commands
 * @property {string[]} npmPackages
 * @property {string} [pypiPackage]
 * @property {string} [brewFormula]
 * @property {string} [brewCask]
 * @property {string} [wingetId]
 * @property {string} [scoopPackage]
 * @property {string | null} githubRepo
 * @property {string} homepage
 * @property {string} description
 * @property {LatestSource} latestSource
 * @property {CommandAction} [doctorAction]
 * @property {CommandAction} [repairAction]
 * @property {CommandAction} defaultInstall
 * @property {number} popularRank
 * @property {string | null} wslInstall
 * @property {PlatformTarget[] | null} [platforms]
 */

/**
 * Architecture compatibility classification returned by `evaluateArchMatch()`.
 * @typedef {'native' | 'emulated' | 'incompatible' | 'noarch' | 'unknown'} ArchStatus
 */

/**
 * Result of comparing a detected binary/runtime architecture against the host architecture.
 * @typedef {Object} ArchEval
 * @property {string | null} arch
 * @property {string} hostArch
 * @property {ArchStatus} status
 * @property {boolean} mismatch
 * @property {string} label
 */

/**
 * Secondary/shadowed installation record attached to a scanned harness.
 * @typedef {Object} HarnessDuplicate
 * @property {string} command
 * @property {string} path
 * @property {string} source
 * @property {string | null} [npmPackage]
 * @property {string | null} [packageDir]
 * @property {string | null} [version]
 * @property {boolean} [offPath]
 * @property {number} [sizeBytes]
 * @property {string} [reason]
 * @property {RemoveAction | null} [removeAction]
 */

/**
 * Runtime host-scan record for an AI coding harness.
 * Note: uninstalled harness records omit live-probe fields (`hostArch`, `archStatus`, `sizeBytes`, etc.).
 * @typedef {HarnessCatalogEntry & {
 *   installed: boolean,
 *   ignored?: boolean,
 *   pinnedVersion?: string | null,
 *   inPath?: boolean,
 *   shimOnly?: boolean,
 *   activePath?: string | null,
 *   activeDir?: string | null,
 *   activeCommand?: string | null,
 *   installedVersion?: string | null,
 *   latestVersion?: string | null,
 *   updateStatus?: string | null,
 *   binaryMtimeMs?: number | null,
 *   binarySizeBytes?: number | null,
 *   fromVersionCache?: boolean,
 *   needsLiveProbe?: boolean,
 *   cachedCheckedAt?: number,
 *   source?: string | null,
 *   packageManager?: string | null,
 *   packageName?: string | null,
 *   brewKind?: 'formula' | 'cask' | null,
 *   brewPrefix?: string | null,
 *   scoopScope?: 'user' | 'global' | null,
 *   localPackageManager?: 'npm' | 'pnpm' | 'yarn' | 'bun' | 'ambiguous' | null,
 *   localRegistrySpecValid?: boolean | null,
 *   voltaRootMismatch?: boolean,
 *   managerRootMismatch?: boolean,
 *   managedByApp?: string | null,
 *   npmPackage?: string | null,
 *   npmPrefix?: string | null,
 *   packageDir?: string | null,
 *   arch?: string | null,
 *   hostArch?: string,
 *   archStatus?: ArchStatus,
 *   archMismatch?: boolean,
 *   archLabel?: string,
 *   archNote?: string | null,
 *   sizeBytes?: number,
 *   health?: string,
 *   healthNote?: string | null,
 *   healthDetail?: string | null,
 *   staleLockPath?: string | null,
 *   duplicates?: HarnessDuplicate[],
 *   npmInstalls?: Array<Record<string, any>>,
 *   removeAction?: RemoveAction | null,
 *   addToPathAction?: { dir: string, label: string } | null,
 *   repairAction?: CommandAction | null,
 *   doctorAction?: CommandAction | null,
 *   updateAction?: CommandAction | null,
 *   fixArchAction?: CommandAction | null,
 *   desktopApps?: DesktopApp[],
 * }} HarnessItem
 */

/**
 * Result returned by `scanHostHarnesses()` and `scanHostHarnessesFast()`.
 * @typedef {Object} ScanHarnessesResult
 * @property {HarnessItem[]} harnesses
 * @property {Array<Record<string, any>>} artifacts
 */

/**
 * Launch descriptor for a detected companion desktop application supported by `launchDesktopApp()`.
 * @typedef {{ type: 'msix', aumid: string, label: string }
 *   | { type: 'exe', exePath: string, label: string }
 *   | { type: 'cmd', cmd: string, args: string[], label: string }} DesktopLaunchAction
 */

/**
 * Detected (or catalogued) companion AI desktop application.
 * @typedef {Object} DesktopApp
 * @property {string} id
 * @property {string} name
 * @property {string} vendor
 * @property {string} [category]
 * @property {string | null} [linkedHarness]
 * @property {string} [homepage]
 * @property {string} [description]
 * @property {boolean} installed
 * @property {string | null} version
 * @property {string | null} source
 * @property {string | null} installPath
 * @property {string | null} arch
 * @property {string} hostArch
 * @property {ArchStatus} archStatus
 * @property {boolean} archMismatch
 * @property {string} archLabel
 * @property {string | null} [archNote]
 * @property {DesktopLaunchAction | null} launchAction
 * @property {boolean} [headless] True when only a companion server binary is installed (no GUI app).
 * @property {DesktopCompanionBinary[]} [companions]
 */

/**
 * Companion daemon detected next to a desktop app (for example `rex-server` for Superlogical Rex).
 * @typedef {Object} DesktopCompanionBinary
 * @property {string} id
 * @property {string} name
 * @property {boolean} installed
 * @property {string | null} path
 * @property {string | null} version
 * @property {string | null} arch
 * @property {string} hostArch
 * @property {ArchStatus} archStatus
 * @property {boolean} archMismatch
 * @property {string} archLabel
 */

/**
 * Result returned by `scanDesktopApps()`.
 * @typedef {Object} DesktopScanResult
 * @property {DesktopApp[]} apps
 * @property {DesktopApp[]} installed
 * @property {boolean} appxAvailable
 */

/**
 * Redacted harness configuration and auth-presence summary entry produced by `scanHarnessConfigsAndMcps()`.
 * @typedef {Object} HarnessConfigSummary
 * @property {string} id
 * @property {string} name
 * @property {boolean} configured
 * @property {boolean} hasAuth
 * @property {boolean} hasConfig
 * @property {string[]} files
 * @property {string | null} primaryPath
 * @property {boolean} primaryIsAuth
 * @property {Array<{ path: string, label: string, isAuth: boolean, exists: boolean, sizeBytes: number }>} configFiles
 */

/**
 * Single MCP server entry discovered in a harness config file.
 * @typedef {Object} McpServerRecord
 * @property {string} name
 * @property {string} source
 * @property {string} [harnessId]
 * @property {string} transport
 * @property {string | null} [command]
 * @property {string | null} [url]
 * @property {string} [target]
 * @property {string | null} [resolvedPath]
 * @property {string | null} [configPath]
 * @property {number} [sharedCount]
 * @property {boolean} [enabled]
 * @property {boolean} [disabled]
 * @property {boolean} [broken]
 * @property {boolean} [commandMissing]
 * @property {boolean} [urlMissing]
 * @property {boolean} [malformedCommand]
 * @property {boolean} [unparsedCommand]
 * @property {string} [status]
 * @property {string | null} [scope]
 * @property {string | null} [projectPath]
 */

/**
 * Cross-harness grouped MCP sync matrix entry produced by `groupMcpServers()`.
 * @typedef {Object} McpGroup
 * @property {string} canonicalName
 * @property {string} displayName
 * @property {string} transport
 * @property {string[]} transports
 * @property {string[]} harnesses
 * @property {string[]} missingHarnesses
 * @property {McpServerRecord[]} entries
 * @property {number} brokenCount
 * @property {boolean} transportMismatch
 * @property {boolean} hasIssues
 * @property {'ok' | 'broken' | 'mismatch' | 'disabled'} status
 */

/**
 * Individual on-disk copy record for a discovered agent skill.
 * @typedef {Object} SkillCopyRecord
 * @property {string} path
 * @property {string} realPath
 * @property {string} scope
 * @property {string | null} hash
 * @property {string | null} version
 * @property {boolean} [truncated]
 * @property {string} [installedVersion]
 * @property {string} [lockSource]
 * @property {string} [commit] Full commit SHA from a skill lockfile.
 * @property {string} [skillFolderHash]
 * @property {string} [sourceType]
 * @property {string} [updatedAt]
 */

/**
 * Discovered agent skill with deduplication, override, and provenance metadata.
 * @typedef {Object} SkillRecord
 * @property {string} id
 * @property {string} name
 * @property {string} description
 * @property {string | null} version
 * @property {string | null} installedVersion
 * @property {string | null} lockSource
 * @property {string | null} author
 * @property {string | null} source
 * @property {string} path
 * @property {string[]} paths
 * @property {string} dir
 * @property {string[]} scopes
 * @property {string | null} contentHash
 * @property {SkillCopyRecord[]} copyHashes
 * @property {'unique' | 'identical' | 'override' | 'unverified'} duplicateStatus
 * @property {boolean} isIdenticalDuplicate
 * @property {boolean} isOverride
 * @property {boolean} symlinkShared
 * @property {number} physicalCopyCount
 * @property {boolean} versionMismatch
 * @property {string[]} copyVersions
 * @property {boolean} [truncated]
 * @property {string} [commit] Full commit SHA from a skill lockfile.
 * @property {string} [skillFolderHash]
 * @property {string} [sourceType]
 * @property {string} [updatedAt]
 */

/**
 * Discovered Language Server Protocol (LSP) binary or harness configuration entry.
 * @typedef {Object} LspRecord
 * @property {string} id
 * @property {string} name
 * @property {string} command
 * @property {string} language
 * @property {string} source
 * @property {boolean} inPath
 * @property {string | null} path
 * @property {string | null} configPath
 * @property {string | null} configKey
 * @property {boolean} broken
 * @property {boolean} workspaceRelative
 * @property {boolean} [unparsedCommand]
 * @property {string} status
 * @property {string[]} configuredIn
 * @property {string | null} [version]
 * @property {string} [npmPkg]
 * @property {string[]} [versionArgs]
 */

/**
 * Global or workspace agent rules/instructions file entry.
 * @typedef {Object} RuleRecord
 * @property {string} id
 * @property {string} fileName
 * @property {string} path
 * @property {string} harness
 * @property {string} harnessId
 * @property {'global' | 'workspace'} scope
 * @property {number} [sizeBytes]
 * @property {number} [lineCount]
 */

/**
 * Redacted harness hook, plugin, custom command, or agent config entry.
 * @typedef {Object} HookRecord
 * @property {string} id
 * @property {string} kind
 * @property {string} type
 * @property {string} harness
 * @property {string} name
 * @property {string | null} [event]
 * @property {string | null} [matcher]
 * @property {string} scope
 * @property {string} path
 * @property {string | null} command
 * @property {boolean} enabled
 * @property {boolean} broken
 * @property {string | null} issue
 * @property {number} [timeout] Hook timeout when the config sets one (Hermes).
 * @property {string[]} [paths] Config files that hold a copy of this hook.
 * @property {Array<{ path: string, scope: string, hash: string | null, truncated?: boolean }>} [copyHashes]
 * @property {'identical' | 'override' | 'unverified'} [duplicateStatus]
 * @property {number} [sameFileDuplicates] Identical copies of this hook inside its own config file (#635).
 * @property {string} [sameFileSignature] Hash of the duplicated hook definition, shared by its same-file copies.
 * @property {boolean} [truncated]
 */

/**
 * Unified result returned by `scanEcosystem()` and `scanEcosystemAsync()`.
 * @typedef {Object} EcosystemResult
 * @property {HarnessConfigSummary[]} configs
 * @property {McpServerRecord[]} mcpServers
 * @property {McpGroup[]} mcpGroups
 * @property {SkillRecord[]} skills
 * @property {LspRecord[]} lsps
 * @property {RuleRecord[]} rules
 * @property {HookRecord[]} hooks
 */

/**
 * Severity level for a Doctor diagnostic item.
 * @typedef {'error' | 'warn' | 'info'} DoctorSeverity
 */

/**
 * Individual diagnostic item produced by `runDoctorDiagnostics()`.
 * @typedef {Object} DoctorDiagnostic
 * @property {string} key
 * @property {string} kind
 * @property {DoctorSeverity} severity
 * @property {string} title
 * @property {string} [subtitle]
 * @property {string} detail
 * @property {string | HarnessItem | null} [harness]
 * @property {string | null} [path]
 * @property {number} [sizeBytes]
 * @property {string[]} [actions]
 * @property {Record<string, any>} [configResult]
 * @property {Record<string, any>} [item]
 */

/**
 * Aggregate counts returned by `runDoctorDiagnostics()`.
 * @typedef {Object} DoctorSummary
 * @property {number} total
 * @property {number} errors
 * @property {number} warnings
 * @property {number} info
 * @property {number} configsChecked
 * @property {number} configsInvalid
 * @property {number} configsSkipped
 * @property {number} toolchainsReady
 * @property {number} toolchainsTotal
 * @property {number} deadPathDirs
 * @property {number} duplicatePathDirs
 * @property {number} unprobedPathDirs
 * @property {number} nativeDoctorTargets
 * @property {Record<string, number>} byKind
 */

/**
 * Full diagnostics payload returned by `runDoctorDiagnostics()`.
 * @typedef {Object} DoctorDiagnosticsResult
 * @property {DoctorDiagnostic[]} items
 * @property {DoctorSummary} summary
 * @property {Array<Record<string, any>>} configSyntax
 * @property {Record<string, any>} pathHygiene
 * @property {Array<Record<string, any>>} toolchains
 * @property {Record<string, any>} authPresence
 * @property {Array<Record<string, any>>} nativeDoctorTargets
 * @property {Record<string, any>} [nodeRuntime] - Node.js runtime report (manager, EOL, Active LTS) when the caller resolved one (#595).
 */

/**
 * One persisted, secret-redacted activity-log record (`<configDir>/activity.jsonl`).
 * @typedef {Object} ActivityEntry
 * @property {string} timestamp - ISO-8601 UTC timestamp.
 * @property {'cli' | 'tui'} source
 * @property {'install' | 'update' | 'self-update' | 'repair' | 'clean' | 'dedupe' | 'backup' | 'restore' | 'config' | 'wsl'} action
 * @property {string[]} targets - Redacted target ids (harness ids, config keys, snapshot ids).
 * @property {'ok' | 'failed' | 'cancelled' | 'dry-run'} outcome
 * @property {number} durationMs
 * @property {string} summary - Short redacted single-line summary.
 * @property {string} [error] - Redacted error summary for failed actions.
 * @property {string} [command] - Redacted command line, when one is known.
 */

/**
 * Start-to-finish recorder that appends exactly one activity-log record.
 * @typedef {Object} ActivityTracker
 * @property {(patch: Record<string, unknown>) => ActivityTracker} set - Merge fields into the pending record.
 * @property {() => ActivityTracker} skip - Mark the action as read-only so nothing is recorded.
 * @property {string | null} outcome - Explicit outcome set so far, if any.
 * @property {(defaults?: Record<string, unknown>) => { ok: boolean, written: boolean, reason?: string }} finish
 */

/**
 * Tri-state UI preference block stored inside `config.json`.
 * @typedef {Object} HmUiConfig
 * @property {boolean | null} showRamChip
 * @property {boolean | null} showDoctorChip
 * @property {boolean | null} showWslChip
 * @property {boolean | null} showThemeHint
 * @property {'split' | 'popup' | null} inspectorMode
 * @property {{ discover: boolean | null, doctor: boolean | null, ecosystem: boolean | null }} tabs
 */

/**
 * Normalized Harness Manager configuration object (`config.json`).
 * @typedef {Object} HmConfig
 * @property {boolean} detectDesktopApps
 * @property {'auto' | 'nerd' | 'unicode' | 'ascii'} icons
 * @property {string} theme
 * @property {boolean} noColor
 * @property {boolean} oscProgress
 * @property {number | null} networkTimeout
 * @property {boolean} offlineMode
 * @property {boolean} useGithubToken
 * @property {string | null} registryUrl
 * @property {number} discoverLimitPerCategory
 * @property {boolean} discoverCategoryBreakdown
 * @property {boolean} mouse
 * @property {boolean} keepLatestOldBackup
 * @property {Record<string, string>} pinnedVersions
 * @property {string[]} ignoredHarnesses
 * @property {Record<string, { scopes: string[], canonicalVersion: string | null, pinnedAt?: string }>} pinnedSkillOverrides
 * @property {Record<string, string>} updateOverrides
 * @property {Array<Record<string, any>>} customHarnesses
 * @property {'simple' | 'full'} viewMode
 * @property {'comfortable' | 'compact'} density
 * @property {boolean} reducedMotion
 * @property {boolean} showWhatsNew
 * @property {boolean} bugReportEnabled
 * @property {boolean} remoteControlEnabled
 * @property {boolean} activityLogEnabled
 * @property {boolean} autoSyncSkills
 * @property {boolean} autoBackupEnabled
 * @property {number} autoBackupIntervalHours
 * @property {string | null} environmentId
 * @property {boolean} shareEnvironmentId
 * @property {boolean} shareSystemInfo
 * @property {string | null} lastSeenVersion
 * @property {HmUiConfig} ui
 */

/**
 * Resolved UI layout and tab visibility settings produced by `resolveEffectiveUi()`.
 * @typedef {Object} EffectiveUi
 * @property {'simple' | 'full'} viewMode
 * @property {'comfortable' | 'compact'} density
 * @property {boolean} reducedMotion
 * @property {boolean} showRamChip
 * @property {boolean} showDoctorChip
 * @property {boolean} showWslChip
 * @property {boolean} showThemeHint
 * @property {'split' | 'popup'} inspectorMode
 * @property {{ installed: boolean, discover: boolean, doctor: boolean, ecosystem: boolean }} tabs
 * @property {string[]} visibleTabIds
 * @property {boolean} asciiMode
 * @property {boolean} isCliViewOverride
 */

/**
 * Top-level TUI tab definition.
 * @typedef {Object} TuiTabDef
 * @property {string} id
 * @property {string} label
 * @property {string} iconKey
 * @property {string} [num]
 * @property {boolean} [temp]
 */

/**
 * Mutable root state object for the interactive TUI (`createInitialTuiState()`).
 * @typedef {Object} TuiState
 * @property {number} tab
 * @property {number[]} selected
 * @property {Array<string | null>} selectedKey
 * @property {HmConfig} config
 * @property {Record<string, any>} sessionUiOverrides
 * @property {EffectiveUi} effectiveUi
 * @property {string | null} tempRevealedTab
 * @property {Record<string, any> | null} detailPopup
 * @property {Record<string, any> | null} welcomeModal
 * @property {Record<string, any> | null} whatsNew
 * @property {boolean} loading
 * @property {boolean} busy
 * @property {number} spinIdx
 * @property {string} statusMessage
 * @property {HarnessItem[]} harnesses
 * @property {Array<Record<string, any>>} utilities
 * @property {Array<Record<string, any>>} artifacts
 * @property {{ available: boolean, distros: Array<Record<string, any>> }} wslInfo
 * @property {Map<string, any>} wslScans
 * @property {boolean} detectDesktopApps
 * @property {DesktopScanResult} desktopInfo
 * @property {Record<string, any> | null} processInfo
 * @property {EcosystemResult} ecosystem
 * @property {boolean} ecosystemGroupedMcp
 * @property {boolean} ecosystemHideUnconfigured
 * @property {string} ecosystemHarnessPivot
 * @property {DoctorDiagnosticsResult | null} doctorDiagnostics
 * @property {Array<Record<string, any>>} discoverCatalog
 * @property {Record<string, any> | null} latestRemoteRegistry
 * @property {number} catalogGen
 * @property {number} discoverLimit
 * @property {boolean} discoverCategoryBreakdown
 * @property {boolean} discoverHideInstalled
 * @property {string} discoverSubCategory
 * @property {string} discoverSkillCategory
 * @property {{ installed: string, discover: string, doctor: string, ecosystem: string }} tabFilter
 * @property {{ installed: string, discover: string, doctor: string, ecosystem: string }} tabSort
 * @property {number} inspectorScroll
 * @property {Record<string, any> | null} notice
 * @property {Record<string, any> | null} toast
 * @property {Array<Record<string, any>>} noticeHistory
 * @property {Record<string, any> | null} noticesModal
 * @property {Set<string>} batchSelected
 * @property {{ mode: string, setting: string }} iconInfo
 * @property {boolean} mouseEnabled
 * @property {string} filter
 * @property {boolean} filtering
 * @property {Record<string, any> | null} modal
 * @property {Record<string, any> | null} textModal
 * @property {Record<string, any> | null} diffModal
 * @property {Record<string, any> | null} themeModal
 * @property {Record<string, any> | null} settingsModal
 * @property {Record<string, any> | null} paletteModal
 * @property {boolean} psModal
 * @property {string} appVersion
 * @property {Record<string, any> | null} selfUpdate
 * @property {Record<string, any> | null} confirm
 * @property {Record<string, any> | null} picker
 * @property {Record<string, any> | null} actionMenu
 * @property {boolean} showHelp
 */

/**
 * CLI command specification entry in `COMMAND_SPECS`.
 * @typedef {Object} CliCommandSpec
 * @property {string} name
 * @property {string[]} aliases
 * @property {'Core' | 'Maintenance' | 'Ecosystem' | 'Config & Tools'} [group]
 * @property {string} summary
 * @property {string} usage
 * @property {string[]} allowedFlags
 * @property {string[]} [subactions]
 * @property {number} [maxPositionals] Reject positional arguments beyond this count with exit 2 (`UNEXPECTED_ARG`).
 * @property {string[]} examples
 */

/**
 * Result returned by `parseCliArgs()`.
 * @typedef {Object} ParsedCliArgs
 * @property {string[]} rawArgs
 * @property {Set<string>} flags
 * @property {string[]} nonFlags
 * @property {string | null} cmd
 * @property {string[]} positional
 * @property {string | null} cliThemeOverride
 * @property {string | null} cliLimitOverride
 * @property {string | null} cliDiffTarget
 * @property {string | null} cliCategoryOverride
 * @property {string | null} [cliSourceDir]
 * @property {'simple' | 'full' | null} cliViewModeOverride
 * @property {'ascii' | 'nerd' | 'unicode' | null} cliIconOverride
 * @property {boolean | null} cliMouseOverride
 * @property {string | null} cliArgError
 */

/**
 * Execution context passed to CLI subcommand handlers (`createCliContext()`).
 * @typedef {Object} CliContext
 * @property {string[]} rawArgs
 * @property {Set<string>} flags
 * @property {string | null} cmd
 * @property {string[]} positional
 * @property {boolean} jsonMode
 * @property {boolean} [plainMode]
 * @property {boolean} [quietMode]
 * @property {boolean} debugMode
 * @property {boolean} noPager
 * @property {boolean} noColor
 * @property {boolean} forceColor
 * @property {boolean} asciiMode
 * @property {boolean} simpleMode
 * @property {boolean} fullMode
 * @property {string | null} cliThemeOverride
 * @property {string | null} cliLimitOverride
 * @property {string | null} cliDiffTarget
 * @property {string | null} cliCategoryOverride
 * @property {string | null} [cliNote]
 * @property {string | null} [cliSourceDir]
 * @property {'simple' | 'full' | null} cliViewModeOverride
 * @property {'ascii' | 'nerd' | 'unicode' | null} cliIconOverride
 * @property {boolean | null} cliMouseOverride
 * @property {AbortSignal | null} [signal]
 * @property {string} appVersion
 * @property {(message: string, details?: unknown) => void} debugLog
 * @property {Record<string, any>} c
 */

/**
 * Base options accepted by every async programmatic ESM API function.
 * @typedef {Object} ApiCallOptions
 * @property {AbortSignal | null} [signal] - Optional AbortSignal to cancel the operation.
 * @property {number} [timeoutMs] - Optional positive timeout in milliseconds.
 */

/**
 * Structured error payload returned inside programmatic API error envelopes.
 * @typedef {Object} ApiErrorDetail
 * @property {string} code - Stable machine-readable error code (e.g. `'ABORTED'`, `'TIMEOUT'`, `'INVALID_ARGUMENT'`).
 * @property {string} message - Human-readable error message.
 * @property {Record<string, any>} [details] - Optional structured recovery details (e.g. a partial restore's `restored`, `failedPath`, `preRestoreSnapshotId`).
 */

/**
 * Success envelope returned by programmatic ESM API calls.
 * @template T
 * @typedef {Object} ApiSuccessEnvelope
 * @property {true} ok
 * @property {number} schemaVersion
 * @property {T} data
 */

/**
 * Error envelope returned by programmatic ESM API calls.
 * @typedef {Object} ApiErrorEnvelope
 * @property {false} ok
 * @property {number} schemaVersion
 * @property {ApiErrorDetail} error
 */

/**
 * Uniform discriminated result envelope returned by programmatic ESM API functions.
 * @template T
 * @typedef {ApiSuccessEnvelope<T> | ApiErrorEnvelope} ApiResult
 */

/**
 * Validation result returned by `validateCliJsonPayload()`.
 * @typedef {Object} CliJsonValidationResult
 * @property {boolean} ok
 * @property {string} command
 * @property {number} schemaVersion
 * @property {string[]} errors
 */
