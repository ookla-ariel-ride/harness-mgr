<!-- Generated deterministically by scripts/generate-trust-index.mjs — do not edit manually. -->
<!-- Regenerate: npm run trust:generate | Verify: npm run trust:check -->

# Trust & Security-Boundary Code Index

[README](../README.md) › Trust index

This index maps every JSDoc-annotated security-boundary entrypoint across `bin/` and `src/` to its exact file and line number. CI verifies that this file stays synchronized with the codebase via `npm run trust:check`.

## Summary

- **Annotated entrypoints:** 217 across 68 source files and 8 active domains
- **Schema domains:** 9 (`network`, `subprocess`, `secret-redaction`, `backup-store`, `config-writes`, `wsl-probe`, `self-update`, `remote-control`, `telemetry`)
- **Verification command:** `npm run trust:check` (regenerate after boundary edits with `npm run trust:generate`)

| Domain | Entrypoints | Files | Scope |
| --- | ---: | ---: | --- |
| [`network`](#network) | 16 | 9 | Outbound HTTP(S) requests, proxy/NO_PROXY routing, remote registry fetches, and API metadata probes. |
| [`subprocess`](#subprocess) | 64 | 32 | Shell-free child process spawning, process-tree teardown, live streaming commands, and browser/CLI launchers. |
| [`secret-redaction`](#secret-redaction) | 17 | 8 | Single-pass scrubbing of credentials, PEM private keys, JWTs, URLs, auth headers, and config diff secrets. |
| [`backup-store`](#backup-store) | 7 | 3 | Content-addressable config snapshots, auth-file exclusions, atomic restores, deletion, and local exports. |
| [`config-writes`](#config-writes) | 81 | 33 | Atomic file persistence, config.json mutations, symlink-safe remediation writes, and controlled cleanup. |
| [`wsl-probe`](#wsl-probe) | 10 | 4 | Read-only WSL distro enumeration, batched Linux inventory probes, and explicit distro termination/shutdown. |
| [`self-update`](#self-update) | 3 | 1 | Install-mode classification, release version checks, and verified in-place upgrades for git, release, and npm installs. |
| [`remote-control`](#remote-control) | 19 | 13 | Opt-in local IPC and HTTP(S) TUI debug server, constant-time bearer auth, headless spawning, and client RPC. |
| `telemetry` | 0 | 0 | Reserved domain for future opt-in telemetry boundaries (zero runtime entrypoints in the current codebase). |

## How to Audit

1. Run `npm run trust:check` to confirm every symbol and line number below matches the current source tree.
2. Follow the relative links (`../src/...#L<line>`) to inspect each security-boundary entrypoint directly.
3. When adding or modifying code that touches outbound networking, subprocesses, secret redaction, backups, config/file writes, WSL probing, self-update, remote control, or telemetry, annotate the entrypoint with JSDoc `@feature <domain>` and `@boundary <what it reads, writes, executes, or sends>` tags and run `npm run trust:generate`.

<a id="network"></a>
## `network` — Network (16)

Outbound HTTP(S) requests, proxy/NO_PROXY routing, remote registry fetches, and API metadata probes.

| Symbol | Location | Boundary |
| --- | --- | --- |
| `submitBugReportViaGh` | [src/bug-report.js#L1539](../src/bug-report.js#L1539) | Submits a secret-redacted bug report to GitHub via gh issue create with shell: false and body piped over stdin. |
| `runScopedRefresh` | [src/cli/refresh.js#L322](../src/cli/refresh.js#L322) | `hm refresh <id>` fetches that one install's latest upstream version; `hm refresh --local` and `hm refresh <id> --local` open no socket. |
| `probeHttpMcpServer` | [src/live-probes.js#L3614](../src/live-probes.js#L3614) | Performs opt-in HTTP/SSE JSON-RPC MCP initialize and tools/list probes with timeout enforcement and redacted error reporting. |
| `resolveProxyUrl` | [src/net.js#L943](../src/net.js#L943) | Reads HTTP(S)_PROXY/ALL_PROXY/NO_PROXY environment variables and validates http(s) proxy URLs without leaking credentials. |
| `redactProxyUrl` | [src/net.js#L957](../src/net.js#L957) | Strips embedded username/password credentials from proxy URLs fail-closed before logging or error reporting. |
| `fetchWithNetPolicy` | [src/net.js#L2167](../src/net.js#L2167) | Executes outbound HTTP(S) requests with --offline/HM_OFFLINE/offlineMode kill-switch enforcement, --trace-net/HM_DEBUG_NET redacted stderr tracing, timeout linking, proxy/NO_PROXY routing, redirect header stripping, response size caps, and error credential redaction. |
| `getNodeLtsInfo` | [src/node-runtime.js#L462](../src/node-runtime.js#L462) | Fetches https://nodejs.org/dist/index.json via fetchWithNetPolicy (honors --offline and --timeout) at most once per 24 h and caches only the Active LTS summary. |
| `validateInstallAction` | [src/registry.js#L425](../src/registry.js#L425) | Validates remote registry install actions against an allowlisted package-manager grammar (npm, uv, cargo, winget, rustup, go, brew) and derives deterministic labels. |
| `validateRegistryPayload` | [src/registry.js#L667](../src/registry.js#L667) | Validates and sanitizes untrusted remote or bundled Discover registry JSON payloads, stripping ANSI/control sequences and rejecting unsafe URLs or install actions. |
| `refreshRemoteRegistry` | [src/registry.js#L1467](../src/registry.js#L1467) | Fetches remote Discover registry JSON over HTTPS-only with manual redirect checks, 512 KiB streaming byte cap, schema validation, and per-URL atomic caching. |
| `startRemoteControlServer` | [src/remote/server.js#L309](../src/remote/server.js#L309) | Starts the opt-in IPC and HTTP(S) TUI debug server (refused under the kill-switch) with 256-bit bearer auth, browser and foreign-Host blocking, TLS 1.2+ LAN binds (insecure LAN is read-only, private-source only, and expires), rate, connection, subscriber and wait caps, 64 KiB body caps, and secret-redacted outputs. |
| `checkSelfUpdate` | [src/self-update.js#L443](../src/self-update.js#L443) | Queries npm registry or GitHub Releases (with anonymous fallback and redirect probe) for newer hm versions and caches results locally. |
| `getGithubApiAuthHeaders` | [src/versions.js#L927](../src/versions.js#L927) | Attaches optional GITHUB_TOKEN/GH_TOKEN bearer auth strictly to https://api.github.com requests unless opted out via HM_NO_GITHUB_AUTH=1 or useGithubToken=false, and refuses all other hosts or credentialed URLs. |
| `resolveGithubLatestReleaseRedirect` | [src/versions.js#L990](../src/versions.js#L990) | Sends unauthenticated manual-redirect HEAD/GET probes to GitHub releases/latest and parses validated semver tags from the Location header. |
| `fetchJson` | [src/versions.js#L1125](../src/versions.js#L1125) | Fetches JSON metadata from npm, PyPI, or GitHub APIs via fetchWithNetPolicy with timeout linking and 401 anonymous fallback. |
| `fetchReleaseNotes` | [src/versions.js#L1705](../src/versions.js#L1705) | Fetches latest harness release notes from GitHub Releases, raw GitHub CHANGELOG.md, npm, or PyPI and caches sanitized non-error summaries in version-cache.json. |

<a id="subprocess"></a>
## `subprocess` — Subprocess Execution (64)

Shell-free child process spawning, process-tree teardown, live streaming commands, and browser/CLI launchers.

| Symbol | Location | Boundary |
| --- | --- | --- |
| `getHostArch` | [src/arch.js#L16](../src/arch.js#L16) | Runs a short host command to detect the true OS architecture under emulation. |
| `submitBugReportViaGh` | [src/bug-report.js#L1539](../src/bug-report.js#L1539) | Submits a secret-redacted bug report to GitHub via gh issue create with shell: false and body piped over stdin. |
| `openBugReportInBrowser` | [src/bug-report.js#L1628](../src/bug-report.js#L1628) | Opens a validated pre-filled GitHub issue URL in the system browser using a checkout-safe launcher. |
| `probeInstalledVersion` | [src/cli/install-verify.js#L149](../src/cli/install-verify.js#L149) | Runs the newly installed binary with a version flag through captureSubprocess with shell: false. |
| `runDirectInteractiveSpawn` | [src/cli/launch.js#L411](../src/cli/launch.js#L411) | Spawns the chosen agent CLI interactively with shell: false and forwards AbortSignal cancellation. |
| `killWindowsProcessTree` | [src/cli/shared.js#L3069](../src/cli/shared.js#L3069) | Runs System32 taskkill.exe with shell: false to terminate a pager process tree on Windows. |
| `writePagedOutput` | [src/cli/shared.js#L3101](../src/cli/shared.js#L3101) | Spawns the user pager (PAGER or a default) with shell: false and pipes human-readable output to it. |
| `cmdWorkspace` | [src/cli/workspace.js#L158](../src/cli/workspace.js#L158) | Repo-defined layouts need explicit confirmation (prompt or `--yes`) before any pane runs; panes start only through the shell-free mux adapters. |
| `probeWindowsDesktopMeta` | [src/desktop.js#L796](../src/desktop.js#L796) | Runs one batched PowerShell query for MSIX package and executable version metadata. |
| `isLinuxZedEditorBinary` | [src/desktop.js#L1396](../src/desktop.js#L1396) | Runs a candidate zed binary with shell: false to tell the editor apart from the ZFS Event Daemon. |
| `parseInfoPlist` | [src/desktop.js#L2130](../src/desktop.js#L2130) | Runs the system plist converter with shell: false when a macOS Info.plist cannot be parsed natively. |
| `launchDesktopApp` | [src/desktop.js#L2984](../src/desktop.js#L2984) | Spawns a detected desktop app detached from the terminal with shell: false. |
| `readWindowsRegistryPathDirs` | [src/discover.js#L717](../src/discover.js#L717) | Runs reg.exe query with shell: false to read the Windows registry Path values. |
| `applyNodeUpgradeFix` | [src/doctor-fix-node.js#L147](../src/doctor-fix-node.js#L147) | Runs the owning Node.js manager's exact allowlisted upgrade argv (winget, scoop, the keg owner's brew, volta, fnm, or mise) with shell: false after confirmation. |
| `readWindowsUserPath` | [src/doctor-fixers.js#L1481](../src/doctor-fixers.js#L1481) | Runs PowerShell with shell: false to read the Windows user PATH. |
| `createDefaultWinUserPathAdapter` | [src/doctor-fixers.js#L1503](../src/doctor-fixers.js#L1503) | Runs PowerShell with shell: false to read or write the Windows user PATH. |
| `runGitUpdateRefBatchDelete` | [src/doctor-fixers.js#L4592](../src/doctor-fixers.js#L4592) | Runs git update-ref --stdin with shell: false and hooks disabled to delete refs in a batch. |
| `applyInstallFix` | [src/doctor-fixers.js#L5231](../src/doctor-fixers.js#L5231) | Runs the planned install or repair commands through the injected command runner. |
| `applyLspBrokenFix` | [src/doctor-fixers.js#L5521](../src/doctor-fixers.js#L5521) | Repairs a broken LSP: rewrites a configured command after a strict backup, or runs the planned prerequisite and catalog installers, then rescans. |
| `executeHmShadowedFixLocked` | [src/doctor-fixers.js#L7543](../src/doctor-fixers.js#L7543) | Deletes shadowed hm install files and directories after confirmation-time safety checks.; Runs package-manager or elevated removal commands with shell: false for shadowed hm installs. |
| `applyNpmAllowScriptsFix` | [src/doctor-fixers.js#L8017](../src/doctor-fixers.js#L8017) | Runs the planned npm configuration command to allow install scripts. |
| `execWithStdin` | [src/dotfiles.js#L5111](../src/dotfiles.js#L5111) | Spawns a command with shell: false, streams input over stdin, and enforces output, timeout, and abort limits. |
| `probeLspBinarySync` | [src/ecosystem/lsps.js#L322](../src/ecosystem/lsps.js#L322) | Runs a detected language server binary with a version flag and a timeout. |
| `probeLspBinaryAsync` | [src/ecosystem/lsps.js#L380](../src/ecosystem/lsps.js#L380) | Asynchronously runs a detected language server binary with a version flag and a timeout. |
| `probeStdioMcpServer` | [src/live-probes.js#L2548](../src/live-probes.js#L2548) | Spawns opt-in local stdio MCP servers with sanitized child environment, shell: false, bounded JSON-RPC framing, and workspace trust checks. |
| `probeTier1AuthHealth` | [src/live-probes.js#L5169](../src/live-probes.js#L5169) | Probes Tier-1 harness CLI auth health via read-only subprocesses and inspects JWT expiry metadata without exposing token values. |
| `runMuxCommandTail` | [src/mux/detect.js#L768](../src/mux/detect.js#L768) | Spawns a terminal multiplexer capture command and retains a bounded tail of its stdout. |
| `probeWingetNodePackage` | [src/node-runtime.js#L312](../src/node-runtime.js#L312) | Runs read-only `winget list --id OpenJS.NodeJS[.LTS] -e --disable-interactivity` (no agreement acceptance) with shell: false and a bounded timeout to find the package that owns an MSI Node.js install. |
| `copyToClipboard` | [src/platform.js#L1391](../src/platform.js#L1391) | Pipes text to a platform clipboard command with shell: false. |
| `copyToClipboardAsync` | [src/platform.js#L1513](../src/platform.js#L1513) | Asynchronously pipes text to a platform clipboard command with a per-candidate timeout. |
| `openExternalTarget` | [src/platform.js#L1610](../src/platform.js#L1610) | Spawns the platform file manager or browser to open a URL, file, or folder. |
| `scanRunningProcesses` | [src/processes.js#L525](../src/processes.js#L525) | Reads local running process tables (Windows tasklist, Linux /proc, macOS ps) read-only to detect active AI harnesses and desktop apps. |
| `checkGitignoreLeaksAsync` | [src/project-audit.js#L1022](../src/project-audit.js#L1022) | Runs git, resolved outside the audited repository, with shell: false to list tracked and ignored local agent files. |
| `checkGitignoreLeaksSync` | [src/project-audit.js#L1096](../src/project-audit.js#L1096) | Runs git, resolved outside the audited repository, with shell: false to list tracked and ignored local agent files. |
| `validateInstallAction` | [src/registry.js#L425](../src/registry.js#L425) | Validates remote registry install actions against an allowlisted package-manager grammar (npm, uv, cargo, winget, rustup, go, brew) and derives deterministic labels. |
| `buildNativeLinuxPackageInstallAction` | [src/registry.js#L1859](../src/registry.js#L1859) | Builds the elevated (`sudo -n`) native package-manager install argv from fixed system paths and validated package names only. |
| `renderAnsiToPng` | [src/remote/ansi-render.js#L395](../src/remote/ansi-render.js#L395) | Launches a locally installed Edge/Chromium without a shell, on a private temporary profile, to rasterize an already home-path-redacted screen capture. |
| `spawnHeadlessRemoteProcess` | [src/remote/headless.js#L168](../src/remote/headless.js#L168) | Spawns a detached headless hm remote TUI child process with shell: false and waits for its private session descriptor. |
| `runSandboxForeground` | [src/remote/sandbox.js#L317](../src/remote/sandbox.js#L317) | Re-runs hm with shell: false and a sandbox-only environment, forwarding termination signals. |
| `execCapture` | [src/scanner.js#L387](../src/scanner.js#L387) | Runs a short probe command through captureSubprocess with a timeout and process-tree teardown. |
| `runSelfUpdate` | [src/self-update.js#L3920](../src/self-update.js#L3920) | Updates hm in place for verified git checkouts, release-installer archives, or global npm installs while refusing dirty trees, downgrades, and unmanaged directories. |
| `openSessionInTerminal` | [src/sessions.js#L1525](../src/sessions.js#L1525) | Spawns a terminal emulator with shell: false to resume a session in a new window or tab. |
| `terminateChildProcess` | [src/subprocess.js#L58](../src/subprocess.js#L58) | Terminates spawned child process trees using detached POSIX process-group SIGKILL or Windows taskkill /PID /T /F without PID-reuse hazards. |
| `killSurvivingProcessGroup` | [src/subprocess.js#L277](../src/subprocess.js#L277) | Sends SIGKILL to the surviving members of a detached POSIX process group. |
| `captureSubprocess` | [src/subprocess.js#L325](../src/subprocess.js#L325) | Spawns asynchronous child processes with shell: false, explicit argv, bounded stdout/stderr buffers, timeout/AbortSignal teardown, and signal-aware exit normalization. |
| `captureSubprocessSync` | [src/subprocess.js#L557](../src/subprocess.js#L557) | Spawns synchronous child processes with shell: false, explicit argv, bounded maxBuffer, timeout, and signal-aware exit normalization. |
| `isPosixForegroundTty` | [src/tui/handoff.js#L1086](../src/tui/handoff.js#L1086) | Runs ps with shell: false to check foreground terminal ownership. |
| `capturePosixTermios` | [src/tui/handoff.js#L1140](../src/tui/handoff.js#L1140) | Runs stty with shell: false to capture terminal settings. |
| `restorePosixTermios` | [src/tui/handoff.js#L1165](../src/tui/handoff.js#L1165) | Runs stty with shell: false to restore terminal settings. |
| `readPosixProcessTable` | [src/tui/handoff.js#L1188](../src/tui/handoff.js#L1188) | Reads the process table, running ps with shell: false when needed. |
| `startInteractiveHandoff` | [src/tui/handoff.js#L1436](../src/tui/handoff.js#L1436) | Spawns and supervises an interactive troubleshooting agent with shell: false.; Creates and removes a temporary status file for the supervised handoff. |
| `handleRunModalKeypress` | [src/tui/keypress/run-modal.js#L28](../src/tui/keypress/run-modal.js#L28) | Relaunches hm with the current Node executable and arguments, shell: false. |
| `applyUninstall` | [src/uninstall.js#L160](../src/uninstall.js#L160) | Runs the owning package manager's uninstall command (npm uninstall -g, uv tool uninstall, cargo uninstall, rustup component remove, brew uninstall, winget uninstall, scoop uninstall) resolved outside the current checkout with shell: false, after the harness config and skill removals that follow one pre-mutation backup. |
| `killProcessTree` | [src/updater.js#L60](../src/updater.js#L60) | Terminates active streaming child processes and their process trees cleanly via taskkill /T /F on Windows or process-group signals on POSIX. |
| `runStreamingCommand` | [src/updater.js#L2196](../src/updater.js#L2196) | Executes package-manager, repair, or update commands with shell: false, Windows CWD-shadow protection, bash pipefail enforcement, and live streaming output. |
| `updateHostHarness` | [src/updater.js#L2515](../src/updater.js#L2515) | Executes a harness's configured host update command via runStreamingCommand (refused when offline mode is active). |
| `installDiscoverHarness` | [src/updater.js#L2537](../src/updater.js#L2537) | Executes an allowlisted Discover catalog install command via runStreamingCommand (refused when offline mode is active). |
| `updateWslHarness` | [src/updater.js#L2561](../src/updater.js#L2561) | Executes a harness update inside a specified WSL distribution via wsl.exe with bash pipefail wrapping (refused when offline mode is active). |
| `removeInstallAction` | [src/updater.js#L2729](../src/updater.js#L2729) | Uninstalls duplicate npm or standalone harness installations and cleans associated user PATH entries. |
| `resolveNpmGlobalPrefix` | [src/updater.js#L3011](../src/updater.js#L3011) | Runs `npm prefix -g` (read-only) through the same command resolution as the removal it checks. |
| `createOsPackageOwnerResolver` | [src/utilities.js#L843](../src/utilities.js#L843) | Executes read-only OS package ownership queries (dpkg -S, rpm -qf, pacman -Qoq, apk info --who-owns, port provides). |
| `scanWslDistro` | [src/wsl.js#L822](../src/wsl.js#L822) | Executes the batched read-only bash probe inside a specified WSL distribution via wsl.exe and caches complete inventory results. |
| `terminateWslDistro` | [src/wsl.js#L1034](../src/wsl.js#L1034) | Terminates a single running WSL distribution via wsl.exe --terminate. |
| `shutdownWsl` | [src/wsl.js#L1055](../src/wsl.js#L1055) | Shuts down all running WSL2 distributions and the WSL2 lightweight VM via wsl.exe --shutdown. |

<a id="secret-redaction"></a>
## `secret-redaction` — Secret Redaction (17)

Single-pass scrubbing of credentials, PEM private keys, JWTs, URLs, auth headers, and config diff secrets.

| Symbol | Location | Boundary |
| --- | --- | --- |
| `redactActivityText` | [src/activity-log.js#L71](../src/activity-log.js#L71) | Redacts secrets, bearer tokens, API keys, URL credentials, environment assignments, and credential-file paths from every activity-log field before it is persisted or displayed. |
| `sanitizeActivityEntry` | [src/activity-log.js#L114](../src/activity-log.js#L114) | Allow-lists the activity-log schema and redacts summary, targets, error, and command fields so no unvetted key or raw value is written to or rendered from activity.jsonl. |
| `isProtectedBackupAuthPath` | [src/backup.js#L322](../src/backup.js#L322) | Identifies protected credential, auth, and private key paths excluded from backup snapshots and restores. |
| `redactStructuredConfigForDiff` | [src/doctor-fixers.js#L615](../src/doctor-fixers.js#L615) | Structurally masks env, headers, and secret-like keys in JSON/JSONC/TOML configs before rendering unified diff previews. |
| `sanitizeInventoryForCache` | [src/inventory-cache.js#L213](../src/inventory-cache.js#L213) | Projects inventory rows onto a fixed allowlist of primitive display fields, dropping command specs, env vars, nested config objects, and secret-looking strings before anything is persisted. |
| `redactProxyUrl` | [src/net.js#L957](../src/net.js#L957) | Strips embedded username/password credentials from proxy URLs fail-closed before logging or error reporting. |
| `redactPemBlocks` | [src/redaction.js#L118](../src/redaction.js#L118) | Redacts PEM and OpenPGP private key blocks fail-closed, including truncated streams missing a BEGIN marker. |
| `redactJsonSecretValues` | [src/redaction.js#L173](../src/redaction.js#L173) | Redacts JSON secret field values (strings, scalars, arrays, objects) in linear time without regex backtracking. |
| `redactYamlSecretBlocks` | [src/redaction.js#L315](../src/redaction.js#L315) | Redacts YAML secret key lines and indented multiline continuation blocks fail-closed. |
| `redactUrlMatch` | [src/redaction.js#L381](../src/redaction.js#L381) | Redacts URL userinfo credentials, non-diagnostic query parameters, webhook capability paths, and URL fragments. |
| `redactStandaloneJwts` | [src/redaction.js#L470](../src/redaction.js#L470) | Redacts standalone three-part base64url JWT tokens in linear time. |
| `redactCliArgCredentials` | [src/redaction.js#L524](../src/redaction.js#L524) | Redacts credential values that follow secret-bearing CLI flags without touching already-redacted or placeholder values. |
| `redactClippedHomePaths` | [src/redaction.js#L623](../src/redaction.js#L623) | Screen captures only; matches fragments of the current home directory next to a clip edge. |
| `redactSensitiveOutput` | [src/redaction.js#L748](../src/redaction.js#L748) | Runs the full single-pass redaction pipeline stripping ANSI/control chars, home paths, PEM keys, JSON/YAML secrets, URLs, API tokens, auth headers, CLI flags, and JWTs. |
| `redactSecretsText` | [src/redaction.js#L815](../src/redaction.js#L815) | Applies single-pass secret redaction to arbitrary diagnostic or log text before display or export. |
| `redactRecordedPayload` | [src/remote/recorder.js#L75](../src/remote/recorder.js#L75) | Redacts remote input on ingest: typed/pasted text is dropped, keys entered into text fields are masked, and action values are secret- and home-path-redacted. |
| `getGithubApiAuthHeaders` | [src/versions.js#L927](../src/versions.js#L927) | Attaches optional GITHUB_TOKEN/GH_TOKEN bearer auth strictly to https://api.github.com requests unless opted out via HM_NO_GITHUB_AUTH=1 or useGithubToken=false, and refuses all other hosts or credentialed URLs. |

<a id="backup-store"></a>
## `backup-store` — Backup Store (7)

Content-addressable config snapshots, auth-file exclusions, atomic restores, deletion, and local exports.

| Symbol | Location | Boundary |
| --- | --- | --- |
| `runAutoBackup` | [src/auto-backup.js#L293](../src/auto-backup.js#L293) | Takes change-detected background snapshots without blocking, writing nothing when watched files are unchanged. |
| `isProtectedBackupAuthPath` | [src/backup.js#L322](../src/backup.js#L322) | Identifies protected credential, auth, and private key paths excluded from backup snapshots and restores. |
| `createBackupSnapshot` | [src/backup.js#L3307](../src/backup.js#L3307) | Captures an atomic content-addressable snapshot of eligible local configs under a store lock while excluding protected auth/credential files. |
| `restoreBackupSnapshot` | [src/backup.js#L4773](../src/backup.js#L4773) | Restores snapshot files atomically with pre-restore safety backup, path-escape/symlink validation, and auth-file exclusion. |
| `deleteBackupSnapshot` | [src/backup.js#L5174](../src/backup.js#L5174) | Validates snapshot IDs, rejects symlink targets, deletes snapshot metadata under store lock, and garbage-collects unreferenced blobs. |
| `exportBackupSnapshot` | [src/backup.js#L5322](../src/backup.js#L5322) | Exports snapshot contents to a validated local directory while rejecting UNC/root/home/symlink-escape destinations. |
| `cmdBackup` | [src/cli/backup.js#L115](../src/cli/backup.js#L115) | Dispatches CLI backup create, list, diff, restore, delete, prune, and export operations with confirmation and dry-run guards. |

<a id="config-writes"></a>
## `config-writes` — Config & File Writes (81)

Atomic file persistence, config.json mutations, symlink-safe remediation writes, and controlled cleanup.

| Symbol | Location | Boundary |
| --- | --- | --- |
| `openActivityFd` | [src/activity-log.js#L201](../src/activity-log.js#L201) | Opens activity.jsonl with O_NOFOLLOW on a single descriptor and fstat-validates it (regular file, single link, owned by the current user, mode 0600) so symlinks, FIFOs, and hard links are refused without a check-then-use race. |
| `appendActivity` | [src/activity-log.js#L290](../src/activity-log.js#L290) | Appends one redacted JSON line to <configDir>/activity.jsonl through a single O_APPEND\|O_NOFOLLOW descriptor (0600), and while holding an O_EXCL writer lock atomically rewrites the file when it would exceed 500 entries or 512 KiB; writes nothing when activityLogEnabled is false. |
| `readActivityLog` | [src/activity-log.js#L357](../src/activity-log.js#L357) | Reads activity.jsonl through a single O_NOFOLLOW descriptor, refuses symlinks and non-regular files, and re-sanitizes every record before it is returned. |
| `clearActivityLog` | [src/activity-log.js#L410](../src/activity-log.js#L410) | Deletes <configDir>/activity.jsonl with unlink (never following a symlink to its target) for the explicit hm log --clear command, under the writer lock so an in-flight rotation cannot restore the deleted records. |
| `restoreBackupSnapshot` | [src/backup.js#L4773](../src/backup.js#L4773) | Restores snapshot files atomically with pre-restore safety backup, path-escape/symlink validation, and auth-file exclusion. |
| `resolveSafeSavePath` | [src/cli/bug-report.js#L39](../src/cli/bug-report.js#L39) | Validates local output paths for hm bug-report --save, rejecting UNC/WSL paths, directories, and symlinked files or parent directories. |
| `persistConfigOrFail` | [src/cli/config.js#L122](../src/cli/config.js#L122) | Persists CLI config mutations via saveConfigSafe and reports structured write failures. |
| `isSafePurgeDir` | [src/cli/config.js#L140](../src/cli/config.js#L140) | Verifies that hm config purge targets only an owned harness-mgr directory and never a root, home, or symlinked path. |
| `cmdLog` | [src/cli/log.js#L44](../src/cli/log.js#L44) | Implements hm log: prints the re-sanitized activity log (text or JSON) and deletes activity.jsonl only for --clear after an interactive confirmation or an explicit --yes. |
| `withCliActivity` | [src/cli/shared.js#L1761](../src/cli/shared.js#L1761) | Wraps mutating CLI commands so each appends one secret-redacted record to activity.jsonl; an append failure never changes the command result or exit code. |
| `loadConfig` | [src/config.js#L926](../src/config.js#L926) | Reads config.json and performs one-time legacy harness-manager directory migration when no explicit config directory override is provided. |
| `saveConfigSafe` | [src/config.js#L1358](../src/config.js#L1358) | Validates and atomically persists partial config.json updates with symlink traversal protection and structured error reporting. |
| `replaceConfigSafe` | [src/config.js#L1372](../src/config.js#L1372) | Atomically replaces config.json with a normalized full configuration object without preserving stale or unknown keys. |
| `applyDuplicateParagraphFix` | [src/doctor-fix-dup-paragraph.js#L453](../src/doctor-fix-dup-paragraph.js#L453) | Backs up, re-checks hashes, then atomically rewrites, deletes, or symlinks the planned instruction files. |
| `verifyNoSymlinkedAncestors` | [src/doctor-fixers.js#L575](../src/doctor-fixers.js#L575) | Verifies that a mutation target and all ancestors inside a trusted root contain no symlinks or junctions and stay within the root realpath. |
| `applyHookCrlfFix` | [src/doctor-fixers.js#L1152](../src/doctor-fixers.js#L1152) | Atomically rewrites a hook script with LF line endings. |
| `applyPathHygieneFix` | [src/doctor-fixers.js#L1639](../src/doctor-fixers.js#L1639) | Writes a 0600 backup of the user PATH before replacing it. |
| `applyStaleLockFix` | [src/doctor-fixers.js#L1829](../src/doctor-fixers.js#L1829) | Deletes a lockfile after re-checking that it is stale. |
| `applyMcpWindowsFix` | [src/doctor-fixers.js#L3628](../src/doctor-fixers.js#L3628) | Atomically rewrites an MCP config file with the planned Windows command wrapper. |
| `applySkillDuplicateFix` | [src/doctor-fixers.js#L4006](../src/doctor-fixers.js#L4006) | Replaces a duplicate skill directory with a link to the canonical copy, or deletes it, with rollback. |
| `removeEmptiedParentDirs` | [src/doctor-fixers.js#L4556](../src/doctor-fixers.js#L4556) | Removes only parent directories that a prune left empty. |
| `applyStateBloatFix` | [src/doctor-fixers.js#L4672](../src/doctor-fixers.js#L4672) | Deletes planned stale state files and atomically writes the related records. |
| `applyLspUnwiredFix` | [src/doctor-fixers.js#L5313](../src/doctor-fixers.js#L5313) | Adds a catalog language server to the OpenCode and Claude Code LSP configs after a strict pre-mutation backup; never replaces a different existing entry. |
| `acquireHmCleanupLock` | [src/doctor-fixers.js#L7455](../src/doctor-fixers.js#L7455) | Creates, reclaims, and removes the exclusive lockfile for shadowed hm install cleanup. |
| `executeHmShadowedFixLocked` | [src/doctor-fixers.js#L7543](../src/doctor-fixers.js#L7543) | Deletes shadowed hm install files and directories after confirmation-time safety checks.; Runs package-manager or elevated removal commands with shell: false for shadowed hm installs. |
| `applySkillDriftResolutions` | [src/doctor-fixers.js#L8106](../src/doctor-fixers.js#L8106) | Replaces stale skill copies with a link to, or a copy of, the canonical skill after a verified backup. |
| `createSkillHarnessLink` | [src/doctor-fixers.js#L8119](../src/doctor-fixers.js#L8119) | Creates a skill link or copy in a trusted harness skill root; never overwrites an existing entry. |
| `applyDoctorFix` | [src/doctor-fixers.js#L8257](../src/doctor-fixers.js#L8257) | Executes planned Doctor remediations (config rewrites, chmod 0600 auth fixes, CRLF stripping, PATH cleanup, and lock removal) with pre-mutation backups. |
| `silencePathCheck` | [src/doctor/path-check.js#L50](../src/doctor/path-check.js#L50) | Atomically writes silenced install-set fingerprints to <configDir>/path-check.json (mode 0600). |
| `withDotfilesLock` | [src/dotfiles.js#L744](../src/dotfiles.js#L744) | Creates and removes the exclusive <configDir>/dotfiles.lock file that serializes dotfiles mutations. |
| `saveDotfilesState` | [src/dotfiles.js#L976](../src/dotfiles.js#L976) | Atomically writes <configDir>/dotfiles-state.json with mode 0600. |
| `copyDirectorySafe` | [src/dotfiles.js#L3146](../src/dotfiles.js#L3146) | Creates directories and atomically writes each file of a validated tree into the target without following symlinks. |
| `removeExistingTarget` | [src/dotfiles.js#L3188](../src/dotfiles.js#L3188) | Deletes an existing file, symlink, junction, or directory at a link target before re-linking. |
| `writeFileExclusive` | [src/dotfiles.js#L3319](../src/dotfiles.js#L3319) | Creates a file with the wx flag so it never replaces an existing file, removing it again on a failed write. |
| `createLinkAt` | [src/dotfiles.js#L3351](../src/dotfiles.js#L3351) | Creates a symlink, junction, or exclusive copy at a dotfile target path. |
| `restoreAside` | [src/dotfiles.js#L3437](../src/dotfiles.js#L3437) | Moves a set-aside original back to its target path without overwriting a newer file. |
| `publishStagedExclusive` | [src/dotfiles.js#L3503](../src/dotfiles.js#L3503) | Moves a staged replacement into a target path only while that path is empty. |
| `applyCrossPlatformLink` | [src/dotfiles.js#L3564](../src/dotfiles.js#L3564) | Creates parent directories and replaces an allowlisted host target with a link or copy, setting the original aside first. |
| `exportDotfiles` | [src/dotfiles.js#L3983](../src/dotfiles.js#L3983) | Writes allowlisted, secret-redacted agent dotfiles into the chosen export directory. |
| `unlinkDotfilesUnlocked` | [src/dotfiles.js#L4513](../src/dotfiles.js#L4513) | Renames hm-managed link targets aside, removes them, and restores the originals. |
| `syncWslDotfiles` | [src/dotfiles.js#L5689](../src/dotfiles.js#L5689) | Writes allowlisted, redacted host dotfiles into WSL distros, backing up replaced files inside the distro; never mutates host files. |
| `acquireWriterLock` | [src/file-lock.js#L200](../src/file-lock.js#L200) | Creates, removes, and takes over stale lock files beside activity.jsonl and config.json with O_CREAT\|O_EXCL, deleting only a lock it owns or has verified as abandoned. |
| `writeFileAtomic` | [src/fs-safe.js#L68](../src/fs-safe.js#L68) | Atomically writes files via exclusive sibling temp files (O_CREAT\|O_EXCL), explicit POSIX mode 0600, fsync, and bounded Windows rename retries. |
| `tryCreateLockFile` | [src/fs-safe.js#L407](../src/fs-safe.js#L407) | Creates an exclusive 0600 PID lockfile and removes it again if the owner record cannot be written. |
| `releaseFileLock` | [src/fs-safe.js#L443](../src/fs-safe.js#L443) | Removes a PID lockfile only when its owner record matches this process and token. |
| `loadInventoryCache` | [src/inventory-cache.js#L363](../src/inventory-cache.js#L363) | Reads `<configDir>/inventory-cache.json` through a single O_NOFOLLOW file descriptor (fstat-checked regular file, owner match, 2 MB cap) and re-applies the display-field allowlist to the parsed content. |
| `saveInventoryCache` | [src/inventory-cache.js#L411](../src/inventory-cache.js#L411) | Writes allowlisted inventory display metadata to `<configDir>/inventory-cache.json` via an exclusive temp file, mode 0600, fsync, and atomic rename; refuses to write when any key or value looks sensitive. |
| `invalidateInventoryCache` | [src/inventory-cache.js#L453](../src/inventory-cache.js#L453) | Unlinks `<configDir>/inventory-cache.json`, or atomically rewrites it (mode 0600) without the invalidated buckets or item IDs. |
| `clearLocalCachesAndActivityLog` | [src/local-data.js#L239](../src/local-data.js#L239) | Validates config, cache, and protected backup roots before deleting hm-owned local cache files and activity.jsonl without following symlinks while preserving config.json, themes, and backups. |
| `writeLspConfigFile` | [src/lsp-install.js#L308](../src/lsp-install.js#L308) | Writes one planned OpenCode or Claude Code LSP config file inside `root` with an atomic, hash-checked 0600 replace; refuses symlinked targets. |
| `applyMcpInstallPlan` | [src/mcp-install.js#L241](../src/mcp-install.js#L241) | Writes MCP server entries into user-level harness configs (~/.claude.json, ~/.codex/config.toml, ~/.gemini/settings.json, ~/.cursor/mcp.json, ~/.config/opencode/opencode.json) with hash-guarded atomic 0600 writes after one pre-mutation backup; env values are written only as ${VAR} references. |
| `runMcpConfigure` | [src/mcp-install.js#L367](../src/mcp-install.js#L367) | Registers a catalog MCP server into the selected user-level harness configs after one #259 pre-mutation snapshot; never replaces an existing same-name entry without force and never writes env values. |
| `applyMcpUninstallPlan` | [src/mcp-install.js#L469](../src/mcp-install.js#L469) | Removes catalog MCP server entries from user-level harness configs (~/.claude.json, ~/.codex/config.toml, ~/.gemini/settings.json, ~/.cursor/mcp.json, ~/.config/opencode/opencode.json) with hash-guarded atomic 0600 writes after one pre-mutation backup; unrelated entries and settings are kept. |
| `writeNodeLtsCache` | [src/node-runtime.js#L426](../src/node-runtime.js#L426) | Atomically writes the sanitized node-lts.json Active LTS cache (mode 0600) under the hm cache directory. |
| `ensureSafeTargetDir` | [src/platform.js#L119](../src/platform.js#L119) | Creates a 0700 migration target directory. |
| `tryReclaimStaleBackupLockLocal` | [src/platform.js#L224](../src/platform.js#L224) | Writes a reclaim marker and deletes a stale backup migration lock. |
| `acquireExclusiveBackupMigrationLock` | [src/platform.js#L312](../src/platform.js#L312) | Creates the exclusive backup migration lockfile. |
| `copyFileSingleFdNoFollow` | [src/platform.js#L360](../src/platform.js#L360) | Copies one file into place without following symlinks. |
| `copyDirNoFollowSafe` | [src/platform.js#L516](../src/platform.js#L516) | Recursively copies a directory without following symlinks. |
| `migrateLegacyDirPair` | [src/platform.js#L589](../src/platform.js#L589) | Moves a legacy hm directory to its new location and removes the emptied source. |
| `writeCachedRemoteRegistry` | [src/registry.js#L1210](../src/registry.js#L1210) | Atomically writes schema-validated remote registry snapshots to per-URL SHA-256 cache files with mode 0600 and bounded cache pruning. |
| `writeSessionDescriptor` | [src/remote/protocol.js#L168](../src/remote/protocol.js#L168) | Writes local remote session descriptor files atomically with mode 0600 inside a private 0700/ACL-protected session directory. |
| `pruneHarnessCache` | [src/sessions.js#L1042](../src/sessions.js#L1042) | Deletes entries only inside the designated cache subdirectories of a harness. |
| `writeMacCommandLauncher` | [src/sessions.js#L1487](../src/sessions.js#L1487) | Writes a private, self-deleting launcher script to a temporary directory. |
| `applySkillDriftPlans` | [src/skill-drift.js#L769](../src/skill-drift.js#L769) | Replaces stale skill directories with a link to, or a copy of, the canonical skill after a verified backup. |
| `placeSkillLink` | [src/skill-drift.js#L940](../src/skill-drift.js#L940) | Creates a skill link or copy in a trusted harness skill root; never overwrites an existing entry. |
| `applySkillHarnessLinks` | [src/skill-install.js#L297](../src/skill-install.js#L297) | Links catalog skills into harness skill roots; replaced copies are backed up first. |
| `applySkillUninstallPlan` | [src/skill-uninstall.js#L256](../src/skill-uninstall.js#L256) | Deletes ~/.agents/skills/<name> trees and the harness skill links that point at them, and rewrites ~/.agents/.skill-lock.json atomically with mode 0600, after one pre-mutation backup; separate copies and foreign links are kept. |
| `recoverStaleBaselinesLock` | [src/sync/drift-store.js#L523](../src/sync/drift-store.js#L523) | Removes a stale sync baseline lock while holding an exclusive recovery marker. |
| `withBaselinesLock` | [src/sync/drift-store.js#L567](../src/sync/drift-store.js#L567) | Creates and removes the exclusive lockfile next to sync-baselines.json. |
| `updateSyncBaselines` | [src/sync/drift-store.js#L665](../src/sync/drift-store.js#L665) | Atomically merges baseline updates into sync-baselines.json under the lock. |
| `saveSyncBaselines` | [src/sync/drift-store.js#L720](../src/sync/drift-store.js#L720) | Atomically writes sync-baselines.json with mode 0600 and a size cap. |
| `createFileNoReplace` | [src/sync/drift-store.js#L935](../src/sync/drift-store.js#L935) | Creates a managed file without ever replacing an existing one. |
| `writeManagedFileAtomic` | [src/sync/drift-store.js#L1003](../src/sync/drift-store.js#L1003) | Atomically writes a managed file inside the project root and rejects symlink escapes. |
| `recordTuiActivity` | [src/tui/actions/activity.js#L43](../src/tui/actions/activity.js#L43) | Appends one secret-redacted TUI activity record to activity.jsonl (honoring activityLogEnabled) and never throws into the TUI event loop. |
| `createCleanupActions` | [src/tui/actions/cleanup.js#L60](../src/tui/actions/cleanup.js#L60) | Deletes duplicate skill directories and stale lockfiles after confirmation and safety re-checks. |
| `startInteractiveHandoff` | [src/tui/handoff.js#L1436](../src/tui/handoff.js#L1436) | Spawns and supervises an interactive troubleshooting agent with shell: false.; Creates and removes a temporary status file for the supervised handoff. |
| `runUninstall` | [src/uninstall.js#L260](../src/uninstall.js#L260) | Uninstalls one catalog MCP server, skill, utility or LSP after a required pre-mutation backup; refuses hm itself and harnesses. |
| `cleanLeftoverArtifacts` | [src/updater.js#L3214](../src/updater.js#L3214) | Deletes approved leftover .old/.broken backup binaries while retaining the newest rollback copy unless purged. |
| `writeVersionCache` | [src/versions.js#L427](../src/versions.js#L427) | Sanitizes and atomically writes version-cache.json with mode 0600. |
| `saveWslDistroCache` | [src/wsl.js#L295](../src/wsl.js#L295) | Atomically writes the WSL distro inventory cache file. |

<a id="wsl-probe"></a>
## `wsl-probe` — WSL Probing (10)

Read-only WSL distro enumeration, batched Linux inventory probes, and explicit distro termination/shutdown.

| Symbol | Location | Boundary |
| --- | --- | --- |
| `listWslDistrosResolved` | [src/dotfiles.js#L4817](../src/dotfiles.js#L4817) | Runs the resolved wsl.exe --list --verbose without starting stopped distros. |
| `probeWslDistroDotfiles` | [src/dotfiles.js#L5237](../src/dotfiles.js#L5237) | Runs a read-only dotfile probe inside one WSL distro through the resolved wsl.exe with shell: false. |
| `partitionWslPathDirs` | [src/inventory-cache.js#L636](../src/inventory-cache.js#L636) | Classifies PATH entries by string pattern only (`/mnt/<drive>`); performs no filesystem access. |
| `updateWslHarness` | [src/updater.js#L2561](../src/updater.js#L2561) | Executes a harness update inside a specified WSL distribution via wsl.exe with bash pipefail wrapping (refused when offline mode is active). |
| `listWslDistros` | [src/wsl.js#L349](../src/wsl.js#L349) | Runs wsl.exe --list --verbose read-only to enumerate WSL distributions and running states without waking stopped WSL2 VMs. |
| `buildWslProbeScript` | [src/wsl.js#L399](../src/wsl.js#L399) | Builds a bounded read-only bash inventory script from allowlisted catalog binary names for probing inside a WSL distro. |
| `scanWslDistro` | [src/wsl.js#L822](../src/wsl.js#L822) | Executes the batched read-only bash probe inside a specified WSL distribution via wsl.exe and caches complete inventory results. |
| `scanRunningWslDistros` | [src/wsl.js#L992](../src/wsl.js#L992) | Probes only already-running WSL distributions and returns cached results for stopped distros without starting stopped VMs. |
| `terminateWslDistro` | [src/wsl.js#L1034](../src/wsl.js#L1034) | Terminates a single running WSL distribution via wsl.exe --terminate. |
| `shutdownWsl` | [src/wsl.js#L1055](../src/wsl.js#L1055) | Shuts down all running WSL2 distributions and the WSL2 lightweight VM via wsl.exe --shutdown. |

<a id="self-update"></a>
## `self-update` — Self-Update (3)

Install-mode classification, release version checks, and verified in-place upgrades for git, release, and npm installs.

| Symbol | Location | Boundary |
| --- | --- | --- |
| `detectInstallMode` | [src/self-update.js#L288](../src/self-update.js#L288) | Classifies the active hm installation (git, homebrew, release, global npm, or manual) using checkout, Cellar, and release ownership markers. |
| `checkSelfUpdate` | [src/self-update.js#L443](../src/self-update.js#L443) | Queries npm registry or GitHub Releases (with anonymous fallback and redirect probe) for newer hm versions and caches results locally. |
| `runSelfUpdate` | [src/self-update.js#L3920](../src/self-update.js#L3920) | Updates hm in place for verified git checkouts, release-installer archives, or global npm installs while refusing dirty trees, downgrades, and unmanaged directories. |

<a id="remote-control"></a>
## `remote-control` — Remote Control (19)

Opt-in local IPC and HTTP(S) TUI debug server, constant-time bearer auth, headless spawning, and client RPC.

| Symbol | Location | Boundary |
| --- | --- | --- |
| `dispatchCommand` | [src/cli/dispatch.js#L334](../src/cli/dispatch.js#L334) | Parses CLI/TUI startup flags, forwards opt-in remote-control server options to runTui, and dispatches subcommands. |
| `cmdRemote` | [src/cli/remote.js#L303](../src/cli/remote.js#L303) | Dispatches hm remote client subcommands (refused under the kill-switch), sanitizes all server-returned text, withholds spawn tokens unless --show-token, and replays only confirmed navigation steps against headless sessions. |
| `renderAnsiToPng` | [src/remote/ansi-render.js#L395](../src/remote/ansi-render.js#L395) | Launches a locally installed Edge/Chromium without a shell, on a private temporary profile, to rasterize an already home-path-redacted screen capture. |
| `createMutationGate` | [src/remote/capability.js#L65](../src/remote/capability.js#L65) | Refuses every host-mutating TUI action that originates from remote input (config writes, installs, updates, uninstalls, Doctor fixers, backup changes, agent and shell launches, external opens, GitHub issue creation) with MUTATION_FORBIDDEN unless the session was started with --remote-allow-mutations, which audit-logs each one. |
| `callRemote` | [src/remote/client.js#L477](../src/remote/client.js#L477) | Sends authenticated JSON-RPC commands to a local IPC pipe/socket or remote HTTP(S) hm debug server. |
| `watchRemoteEvents` | [src/remote/client.js#L643](../src/remote/client.js#L643) | Subscribes to authenticated NDJSON event streams from a local IPC or remote HTTP(S) hm instance. |
| `runHeadlessRemoteTui` | [src/remote/headless.js#L50](../src/remote/headless.js#L50) | Runs an interactive hm TUI on virtual TTY streams with opt-in remote control attached. |
| `spawnHeadlessRemoteProcess` | [src/remote/headless.js#L168](../src/remote/headless.js#L168) | Spawns a detached headless hm remote TUI child process with shell: false and waits for its private session descriptor. |
| `getRemoteDisableReason` | [src/remote/policy.js#L27](../src/remote/policy.js#L27) | Hard kill-switch: HM_NO_REMOTE (non-overridable), remoteControlEnabled: false, or an unparseable config.json disables every remote server and client entry point. |
| `verifyTokenConstantTime` | [src/remote/protocol.js#L104](../src/remote/protocol.js#L104) | Performs constant-time SHA-256 bearer token verification via crypto.timingSafeEqual so token length and bytes never leak via timing. |
| `writeSessionDescriptor` | [src/remote/protocol.js#L168](../src/remote/protocol.js#L168) | Writes local remote session descriptor files atomically with mode 0600 inside a private 0700/ACL-protected session directory. |
| `readTrustedSessionDescriptor` | [src/remote/protocol.js#L291](../src/remote/protocol.js#L291) | Accepts an explicit session descriptor only as the current user's private regular file (POSIX O_NOFOLLOW + fstat) or from the remote session directory with a trusted owner chain (Windows). |
| `redactRecordedPayload` | [src/remote/recorder.js#L75](../src/remote/recorder.js#L75) | Redacts remote input on ingest: typed/pasted text is dropped, keys entered into text fields are masked, and action values are secret- and home-path-redacted. |
| `createSandbox` | [src/remote/sandbox.js#L79](../src/remote/sandbox.js#L79) | Creates a private temporary root for a sandbox session and removes only a root carrying its own owner marker. |
| `startRemoteControlServer` | [src/remote/server.js#L309](../src/remote/server.js#L309) | Starts the opt-in IPC and HTTP(S) TUI debug server (refused under the kill-switch) with 256-bit bearer auth, browser and foreign-Host blocking, TLS 1.2+ LAN binds (insecure LAN is read-only, private-source only, and expires), rate, connection, subscriber and wait caps, 64 KiB body caps, and secret-redacted outputs. |
| `startIsolatedSession` | [src/remote/soak-session.js#L89](../src/remote/soak-session.js#L89) | Spawns a headless hm session with a temporary home/config/cache; the soak run and the UX gallery sweep send it navigation, modal, and resize requests only. |
| `runTrustedPowerShell` | [src/remote/win-security.js#L73](../src/remote/win-security.js#L73) | Spawns `<kernel SystemRoot>\\System32\\WindowsPowerShell\\v1.0\\powershell.exe` (shell: false, -NoProfile, timeout) to read Windows owner SIDs and named-pipe server identity. |
| `assertWindowsPipeServerIdentity` | [src/remote/win-security.js#L232](../src/remote/win-security.js#L232) | Verifies a Windows named-pipe server's process ID and owning user SID against the session before the client sends its bearer token. |
| `verifyWindowsPipeServerIdentity` | [src/remote/win-security.js#L357](../src/remote/win-security.js#L357) | Verifies, through a long-lived trusted-root PowerShell helper, that a Windows named pipe's server is the session process and runs as the current user before the client sends its bearer token. |

## Reserved / Zero-Entrypoint Domains

- `telemetry`: 0 annotated entrypoints. Reserved domain for future opt-in telemetry boundaries (zero runtime entrypoints in the current codebase).
