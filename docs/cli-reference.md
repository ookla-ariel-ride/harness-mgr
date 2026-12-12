# CLI Reference

[README](../README.md) › CLI reference

Every `hm` command runs non-interactively in scripts and pipelines, uses exit codes consistently, and writes human output to `stdout` and diagnostics or prompts to `stderr`. On POSIX systems with the man page installed, run `man hm` for the offline manual generated from the same metadata (`man/hm.1`).

**Audience:** Anyone running `hm` from a shell or a script.

`hm --help` groups commands by workflow (Core, Maintenance, Ecosystem, Config & Tools). A mistyped command or flag exits `2` and suggests the closest match, for example ``Unknown command: staus. Did you mean `hm status`?``.

## Exit codes

| Code | Meaning |
|---|---|
| `0` | Success |
| `1` | Runtime error, command failure, target not found, or CI audit findings meeting failure threshold (`hm doctor --ci` / `hm doctor --project --ci` exits `1` on errors or on warnings with `--strict`; plain `hm doctor --json` exits `0` when the scan succeeds) |
| `2` | Invalid arguments, unknown flag, or missing `--yes` in non-interactive / `--no-input` mode |
| `129` | Hung up by `SIGHUP` (terminal closed or `kill -HUP`; macOS, Linux, and WSL) |
| `130` | Interrupted by `SIGINT` (`Ctrl+C`) |
| `143` | Terminated by `SIGTERM` |

The first `SIGINT`, `SIGTERM`, or `SIGHUP` cancels the running command so it can clean up. A second signal exits at once.

### Error codes

A failed command prints `Error: <message>`, an optional `Usage:` block and `Try:` hint, then a `Code:` line. The code is the same stable identifier that `--json` returns in the `"code"` field, so scripts can branch on it and bug reports can cite it.

```console
$ hm status bogus --plain
Error: Unexpected argument "bogus": `hm status` takes no positional arguments.

Usage:
  hm status [--fresh] [--desktop|--no-desktop] [--plain|--json]

Try: Run 'hm status --help' for details.
Code: UNEXPECTED_ARG
```

Usage errors (exit `2`):

| Code | Meaning |
|---|---|
| `UNKNOWN_COMMAND` | The subcommand does not exist (the message suggests the closest match) |
| `UNKNOWN_OPTION` | The flag does not exist or the subcommand does not accept it |
| `UNEXPECTED_ARG` | A positional argument was passed to a command that takes none (`status`, `check`, `clean`, `desktop`, `ps`, `ecosystem`, `mcp-server`, `lsp`, `hooks`, `self-update`, `update self`, `bug-report`, `version`), or more than one positional argument to a single-argument command (`completion`, `help`, `registry`, `changelog`, `repair`, `wsl`, `update <id>`) |
| `UNKNOWN_ARG` | `hm remote` got a subcommand it does not know |
| `MISSING_ARG` | A required argument or subcommand is missing |
| `INVALID_ARG` / `INVALID_ARGUMENT` | An argument has a value the command does not accept |
| `INVALID_OPTION` | A flag has an invalid value, such as `--limit nope` |
| `CONFLICTING_OPTIONS` | Two flags cannot be combined |
| `ROOT_UPDATE_WITH_COMMAND` | Root `--update` or `-U` was combined with a subcommand |
| `ROOT_ONLY_OPTION` | `-v`, `-V`, or `--version` was combined with a subcommand |
| `CONFIRMATION_REQUIRED` | The action needs an interactive confirmation that `--no-input` or a non-TTY stream rules out |
| `INTERACTION_DISABLED` | The command needs an interactive terminal and input is disabled |

Runtime errors (exit `1`):

| Code | Meaning |
|---|---|
| `NOT_FOUND` | The id matches no known item |
| `NOT_INSTALLED` / `HARNESS_NOT_INSTALLED` | The target is known and is not installed on this machine |
| `HARNESS_NOT_DETECTED` | `hm install <id> --harnesses <list>` names an MCP-capable or skill-capable harness that is not detected on this machine |
| `AMBIGUOUS_ID` / `AMBIGUOUS_SKILL` | The id or query matches more than one item |
| `UNSUPPORTED_PLATFORM` | The item is not available for this platform |
| `MISSING_PREREQUISITE` / `PREREQUISITE_INSTALL_FAILED` | A required tool is absent or could not be installed |
| `NO_REPAIR_ACTION` / `NO_DUPLICATES` / `NOTHING_TO_DIFF` | The command had nothing it could act on |
| `LAUNCH_FAILED` | `hm launch` could not start the agent |
| `SELF_UPDATE_CHECK_FAILED` / `REGISTRY_UPDATE_FAILED` | An update check or registry refresh failed |
| `DRIFT_CONFLICT` / `AMBIGUOUS_PULL` / `PULL_FAILED` | `hm rules sync` or `hm mcp sync` stopped on local drift (see `--on-drift`) |
| `SOURCE_NOT_FOUND` / `SOURCE_READ_ERROR` / `INVALID_SOURCE` | The sync source is missing, unreadable, or invalid |
| `NEEDS_SOURCE` / `SYNC_FAILED` | `hm skills sync` left a skill unsynced: its copies have equal versions and need `--source <scope>`, or the change failed |
| `UNINSTALL_REFUSED` / `MANUAL_UNINSTALL` / `UNINSTALL_FAILED` | `hm uninstall` refused the item (`hm` itself or a harness), found no package manager it can run for it, or could not read a config it must change |
| `PRE_BACKUP_FAILED` | The pre-mutation backup failed, so nothing was changed (`hm uninstall --force` continues without it) |
| `UNSAFE_PATH` / `UNSAFE_DEDUPE` | `hm` refused to act on a path or duplicate it could not prove safe |
| `CONFIG_WRITE_FAILED` / `CACHE_WRITE_FAILED` / `BASELINE_SAVE_FAILED` | A config, cache, or sync baseline file could not be written |
| `CORRUPT_STORE` | The backup store has unreadable snapshots |
| `GH_UNAVAILABLE` / `GH_INSTALL_FAILED` / `GH_SUBMIT_FAILED` | `hm bug-report --gh` could not use the GitHub CLI |
| `DISTRO_NOT_FOUND` | `hm wsl --stop <distro>` named a distro that does not exist |
| `PAGER_FAILED` | The configured pager failed |

Less common codes appear only in the commands that raise them; the `Code:` line always shows the exact value.

## Global options

| Flag | Description |
|---|---|
| `-h`, `--help` | Show root help or scoped help for a subcommand (`hm <cmd> --help`). Help wins over malformed or conflicting flags and exits `0` |
| `-v`, `-V`, `--version` | Print installed `hm` version. Root only: with any subcommand except `version` it exits `2` (`ROOT_ONLY_OPTION`) |
| `--json` | Output machine-readable JSON on supported commands (`status`, `check`, `refresh`, `doctor`, `repair`, `dedupe`, `clean`, `install`, `uninstall`, `discover`, `desktop`, `ps`, `ecosystem`, `mcp`, `skills`, `lsp`, `rules`, `hooks`, `sessions`, `usage`, `changelog`, `config`, `backup`, `bug-report`, `remote`, `registry`, `self-update`, `wsl`); suppresses ANSI color and paging on `stdout` |
| `--plain` | Output stable, uncolored, untruncated tab-separated records, one per line, for `awk`, `cut`, and `grep` (`status`, `check`, `discover`, `desktop`, `ps`, `ecosystem`, `mcp`, `skills`, `lsp`, `rules`, `hooks`, `sessions`, `usage`); `--plain` with `--json` exits `2` |
| `-q`, `--quiet` | Suppress informational `stdout` and progress output; errors still go to `stderr`, and `--json`, `--plain`, and query output are unchanged |
| `--no-input` | Disable all prompts, paging, and TUI launch (bare `hm --no-input` runs `hm status`; sets `GIT_TERMINAL_PROMPT=0` and `GCM_INTERACTIVE=never`) |
| `--ci` | Run in non-interactive CI mode globally (disables prompts, paging, ANSI colors unless `--color` is passed, and OSC progress; deterministic exit codes `0`/`1`/`2`) |
| `--no-color`, `--color` | Disable or force ANSI color output (per-stream TTY aware) |
| `--no-pager` | Bypass automatic TTY paging for long outputs |
| `-d`, `--debug` | Emit timestamped diagnostic logs to `stderr` |
| `--timeout <duration>` | Override network request timeout (for example `10s`, `5000ms`, `2m`) |
| `--offline` | Block all outbound HTTP(S) network requests for this run (or set `HM_OFFLINE=1`) |
| `--trace-net` | Print every redacted outbound HTTP(S) request URL and purpose to `stderr` (or set `HM_DEBUG_NET=1`) |
| `--theme <id>` | Launch TUI with a specific built-in or custom theme for this run |
| `--simple`, `--full` | Launch TUI in Simple View or Full View for this session |
| `--nerd`, `--no-nerd`, `--unicode`, `--ascii` | Force icon set for this run (`--ascii` also uses ASCII table borders) |
| `--mouse`, `--no-mouse` | Enable or disable TUI mouse clicks and scroll wheel for this run |

## Core and status commands

| Command | Aliases | Description |
|---|---|---|
| `hm` | | Launch interactive TUI (falls back to `hm status` when `TERM=dumb`, `--no-input`, or `--json`) |
| `hm status [--fresh] [--desktop\|--no-desktop] [--plain\|--json]` | `ls`, `list` | List installed AI coding CLIs, versions, sources, and architecture/app notes (`--json` includes catalog `tier: 1 \| 2` and package-manager classification) |
| `hm check` | | Force an online version check for all detected CLIs |
| `hm refresh [--json]` | `sync` | Refresh local scans, online versions, Discover registry, and `hm` self-update cache |
| `hm refresh <id> [--local] [--json]` | | Re-probe one harness or utility, bypassing its caches; `--local` skips its upstream check |
| `hm refresh --local [--json]` | | Rescan the local host only, with no network |
| `hm refresh --versions [--json]` | | Fetch upstream versions and the Discover registry only, with no host scan |
| `hm refresh --all [--wsl] [--json]` | `--fresh` | Bypass every cache; `--wsl` also scans WSL distros and can start stopped ones |
| `hm desktop` | `desktops`, `apps` | List detected companion desktop apps, versions, architectures, and linked CLIs |
| `hm ps` | `ram` | Show running AI CLIs, companion desktop apps, live agent panes in `rex`, `tmux`, or `herdr`, and WSL2 memory usage |
| `hm launch <agent> [--cwd <dir>] [--split\|--window\|--new-session\|--session] [-n\|--dry-run] [--json]` | | Check an installed CLI, then open it in the active multiplexer or directly (see [Launching agents](#launching-agents)) |
| `hm workspace <list\|up [name]> [--cwd <dir>] [-n\|--dry-run] [-y\|--yes] [--json]` | | Open a pane layout in rex, tmux, or herdr (see [Workspace layouts](#workspace-layouts)) |
| `hm sessions [id]` | | List recent local coding sessions with resume commands |
| `hm usage [id] [--days <N>] [--plain\|--json]` | `hm sessions --usage` | Summarize daily (last 7 days, or `--days <N>` up to 90) and weekly (last 4 weeks) token counts and estimated USD cost per harness and model, read offline from local session logs (Claude Code, Codex, Gemini CLI, OpenCode) |
| `hm changelog <id>` | `notes` | Preview latest release notes for a harness (paged on TTY) |
| `hm help [subcommand]` | | Print root help or scoped subcommand help |
| `hm version` | | Print installed `hm` version |

## Diagnostics and maintenance commands

| Command | Aliases | Description |
|---|---|---|
| `hm doctor` / `hm doctor <id>` / `hm doctor --fix [kind] [--safe-only] [-n\|--dry-run] [-y\|--yes]` / `hm doctor --fix-path [-n\|--dry-run] [-y\|--yes]` / `hm doctor --report` / `hm doctor --live [--allow-workspace-mcp]` / `hm doctor --project [--ci] [--cwd <dir>] [--format <text\|json\|github>] [--strict]` / `hm doctor --json` | | Run config, MCP, instruction, `.gitignore`, secret, arch, and duplicate checks tagged by fixability tier (`safe-auto`, `confirm-with-diff`, `manual-guided`); pass `--live` for opt-in MCP server JSON-RPC handshakes, context-token estimates, and read-only Tier-1 auth health probes (workspace-scoped MCP servers require `--allow-workspace-mcp`); `--project` runs a fast, read-only, repo-only audit (never scans `~`, WSL, or network) with `--ci` exit codes (`0`/`1`/`2`), `--cwd`, `--format github` annotations, and `--strict` warning failures; pass `<id>` alone to run that tool's native doctor; `--fix` runs Tier 1 safe-auto fixes (`auth-perms`, `hook-crlf`, `path-hygiene`, `stale-lock`, `artifact`, `path`, `lsp-off-path`, `cache-bloat`, `repair`) and confirmed Tier 2 fixes (`mcp-windows`, `skill-duplicate`, `skill-override`, `state-bloat`, `lsp-broken`, `lsp-unwired`, `toolchain`, `duplicate`, `hm-shadowed`, `node-eol`, `node-outdated`) with redacted diff/reclaim previews and pre-mutation backups (`--safe-only` limits to Tier 1; `--dry-run`/`-n` previews without writing; `--yes`/`-y` confirms Tier 2 non-interactively); `--fix-path` is shorthand for `--fix hm-shadowed`; when several `hm` installs shadow each other on `PATH`, the TUI prompts at startup, interactive commands warn on `stderr`, and `hm update` (hm itself) offers the fix (disable with `HM_NO_PATH_CHECK=1`); `--report` prints redacted Markdown; a repository's optional [`hm.json`](./configuration.md#project-manifest-hmjson) adds project requirement checks |
| `hm repair [id\|--all] [--dry-run\|-n] [--yes\|-y] [--json]` | `fix` (deprecated) | Repair one broken tool environment (`hm repair hermes`) or all eligible ones (`--all`), then verify. Bare `hm repair` asks for confirmation on a terminal (`-y` skips it) and exits 2 with `MISSING_ARG` under `--no-input`, `--ci`, or without a TTY |
| `hm update [self\|hm] [--check\|--apply] [--force\|-f] [-y\|--yes] [--json]` | `upgrade`, `hm --update`, `hm -U` | Update `hm` itself: check GitHub Releases or npm and upgrade in place (`--check` and `--json` stay read-only unless `--apply` is passed) |
| `hm update <id\|--all>` | `upgrade` | Update one CLI or all outdated CLIs using package-manager-first routing (Scoop, Homebrew, WinGet, npm, pnpm, Volta, Bun, or native self-updaters; `--all` skips `pinnedVersions` and `ignoredHarnesses`; explicit `hm update <id>` still updates the named tool) |
| `hm dedupe [id] [-n\|--dry-run] [-y\|--yes] [--force\|-f] [--json]` | | Inspect duplicate installs of a CLI and remove extras safely (stops if the pre-removal backup fails unless you pass `--force`/`-f`) |
| `hm clean [-n\|--dry-run] [--all\|--purge] [-y\|--yes] [--json]` | | Remove leftover `.old` backup binaries (keeps 1 newest unless `--purge` or `--all`) |
| `hm self-update [--check\|--apply] [--force\|-f] [--json]` | `selfupdate` | Deprecated alias for `hm update`, removed in v3.0.0. Prints a one-line notice to stderr unless `--json`, `-q`, `--quiet`, or `HM_NO_DEPRECATION=1` is set |
| `hm wsl [--scan] [--stop [distro]] [--shutdown] [-n\|--dry-run] [-y\|--yes]` | | Inspect WSL distros without waking stopped instances; `--scan` wakes and probes; `--stop` / `--shutdown` frees WSL2 RAM |
| `hm bug-report [--title <text>] [--description <text>] [--no-diagnostics] [--scope focused\|full] [--open\|--gh [-y\|--yes]] [--save\|--output\|-o <path>] [--json]` | `bug`, `diagnostics` | Preview, save (or write to stdout with `-o -` / `--output -` / `--save -`), or submit a secret-redacted diagnostic bundle with transparent Environment GUID and OS/Node metadata (read-only by default; also available via `hm doctor --bug-report`). Submitting with `--open` (browser) or `--gh` (`gh auth login`) requires a GitHub account; anonymous/relay issue submission is not supported. `--scope full` (default for general reports) lists every installed harness and the Doctor summary; `--scope focused` (default for single-item and single-finding reports) includes only what matches the selected item |
| `hm remote <sessions\|spawn\|info\|ping\|screen\|screenshot\|resize\|record\|replay\|animate\|soak\|state\|diagnostics\|bug-report\|key\|keys\|type\|paste\|mouse\|action\|wait\|watch\|quit>` | `ctl` | Inspect or drive an opt-in remote-controlled `hm` TUI locally (IPC via `--pid` or `--session-file`/`--session`), headlessly (`hm remote spawn`), or over a private network (`--url https://<host>:<port>` + `HM_REMOTE_TOKEN` or `--token-file <path>`; LAN binds require `--remote-tls-cert`/`--remote-tls-key` unless `--remote-allow-insecure-lan` is explicitly passed, which forces read-only mode, an explicit interface IP, and an 8-hour token; `--remote-ttl <duration>` sets the expiry; `-o`/`--output` aliases `--out`/`--save`, and `-` writes text outputs to stdout). A non-loopback `http://` URL needs `--allow-insecure-http`. `spawn` hides the token unless `--show-token` is passed. All subcommands exit `2` after `hm config remote-control off` or under `HM_NO_REMOTE=1`. `resize <cols> <rows>` (40..300 × 12..120) reflows a live session; `screen --geometry [--json]` audits box borders, overflows, and truncations; `screenshot --out <file.svg\|file.png>` saves a home-path-redacted capture (PNG needs a local Edge/Chrome/Chromium, or `HM_BROWSER_PATH`); `record --out <tape.json>` saves the last 40 redacted inputs; `replay <tape.json> --yes` sends the navigation inputs again to a headless session (other inputs are skipped) and exits `1` on divergence; `animate <tape.json> --out <replay.svg>` turns a tape into a looping animated SVG without a live session (no frame is captured while a text field is open, and capture stops for the session once any text is entered); `soak [--actions <n>] [--thresholds <limits.json>] [--out <report.json\|report.md>]` starts an isolated headless session, sends 500 navigation keys and resizes, reports time-to-first-frame, p50/p95 keystroke-to-paint latency, resize latency, and RSS delta as Markdown (or JSON with `--json`), and exits `1` when a limit is exceeded (see [Soak thresholds](#soak-thresholds)) |

### Destructive command guards

Destructive commands (`hm dedupe`, `hm uninstall`, `hm clean --purge`/`--all`, `hm wsl --shutdown`/`--stop`, `hm config reset`/`purge`, and `hm backup restore`/`delete`) follow one rule:

- Pass `-n` or `--dry-run` on preview-capable operations (`dedupe`, `uninstall`, `clean`, `backup restore`, and `wsl --shutdown`/`--stop`) to preview changes without mutating anything. (`backup delete` and `backup prune` do not accept `--dry-run`/`-n`.)
- In an interactive TTY, `hm` prompts `[y/N]` on `stderr` (default is No).
- In non-interactive shells or under `--no-input` (and under `--json` on JSON-capable destructive commands `config`, `backup`, `uninstall`, and `wsl`), `hm` fails fast with exit code `2` unless you pass `-y` or `--yes`. For unattended `dedupe` or `clean`, pass `--no-input --yes`.

`--dry-run` previews and usage errors never migrate legacy `harness-manager` directories, and previews are not recorded in the activity log. `hm update <id> --all`, `hm repair <id> --all`, and `hm wsl --stop --shutdown` exit `2` (`CONFLICTING_OPTIONS`); extra operands exit `2` (`UNEXPECTED_ARG`).

## Ecosystem and package commands

| Command | Aliases | Description |
|---|---|---|
| `hm ecosystem [--json]` | `eco` | Unified summary of MCP servers, skills, hooks/plugins, LSPs, configs/auth, and rules |
| `hm mcp [--grouped] [--plain\|--json]` | | List configured MCP servers or cross-tool sync matrix (`--grouped`) |
| `hm mcp sync [--cwd <dir>] [--source <path>] [--targets <list>] [--on-drift <keep-local\|pull\|overwrite>] [-n\|--dry-run] [-y\|--yes] [--json]` | | Copy MCP server definitions from a canonical file to each CLI's project config (see [Syncing rules and MCP servers](#syncing-rules-and-mcp-servers)) |
| `hm mcp-server [--allow-write]` | | Start a secret-redacted stdio MCP server; read-only unless `--allow-write` is passed (see [MCP server](#mcp-server)) |
| `hm skills [--diff <name>] [--json]` | | List installed agent skills (version and override status) or diff duplicate copies |
| `hm skills sync <name\|--all> [--strategy <link\|copy>] [--source <scope>] [-n\|--dry-run] [-y\|--yes] [--json]` | | Replace drifted copies of a skill with a link to, or a copy of, one canonical copy (see [Resolving skill drift](#resolving-skill-drift)) |
| `hm lsp [--json]` | `lsps` | List installed and configured Language Servers with detected versions |
| `hm rules [--budget\|--effective] [--cwd <dir>] [--plain\|--json]` | | List global and workspace instruction files (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `.cursor/rules/*.mdc`, legacy `.cursorrules`, `.github/copilot-instructions.md`, `.windsurfrules`, `.clinerules`, `*.local.md`, `.claude/settings.local.json`, `SOUL.md`), run `--budget` to audit per-harness startup lines/bytes/token budgets and duplicate paragraphs, or run `--effective` to see which file each Tier 1 CLI and GitHub Copilot loads and which files are shadowed |
| `hm rules sync [--cwd <dir>] [--source <path>] [--targets <list>] [--on-drift <keep-local\|pull\|overwrite>] [-n\|--dry-run] [-y\|--yes] [--json]` | | Write a canonical `AGENTS.md` into each CLI's instruction file (see [Syncing rules and MCP servers](#syncing-rules-and-mcp-servers)) |
| `hm hooks [--json]` | `plugins` | List hooks, plugins, custom commands, and agent configs for Claude Code, Codex, Cursor, Gemini CLI, Hermes, Antigravity, and OpenCode. Flags broken hooks: missing scripts, commands not on `PATH`, and unset variables |
| `hm discover [kind] [--category <slug>] [--new] [--trending] [--limit <N\|all>] [--fresh] [--update] [--plain\|--json]` | | Browse the Discover catalog (`new`, `cli`, `apps`, `utils`, `mcp`, `skills`, `lsp`), filtered to your active platform/WSL runtime |
| `hm registry <status\|update> [--json]` | | Inspect cached Discover registry metadata or force-refresh from remote |
| `hm install <id> [-n\|--dry-run] [-y\|--yes] [-f\|--force] [--json] [--desktop\|--no-desktop] [--harnesses <list>\|--all-harnesses\|--no-configure\|--no-link] [--strategy <link\|copy>]` | | Install a platform-compatible CLI, utility, MCP server, skill pack, or LSP from the allowlisted catalog (`-n`/`--dry-run` previews the command without executing; exits `1` with a `"not supported on"` diagnostic on `stderr` for incompatible platforms). After a harness, utility, or LSP install, hm checks that the executable exists, probes its version, and checks `PATH`: an exit-0 install that leaves no executable exits `1`, and an off-`PATH` install prints the bin directory and the `PATH` fix. `--json` adds `verified`, `binaryPath`, `version`, and `onPath`. On Linux and WSL without Homebrew, a core utility (for example `util-gh`, `util-go`, `util-git`, `util-jq`, `util-ripgrep`) installs through the system package manager (`apt-get`, `dnf`, `pacman`, or `apk`) before any `go install` or `cargo install` source build. hm runs it as root or through `sudo -n`; when sudo needs a password, the install fails and hm prints the `sudo` command to run yourself. An item that is already installed is skipped; `-f`/`--force` reinstalls it |. For an MCP server, it also registers the server in harness MCP configs (see [Installing MCP servers into harnesses](#installing-mcp-servers-into-harnesses)); `--force` also replaces an existing MCP entry. For an LSP, it also wires the server into OpenCode and Claude Code (see [Wiring language servers into harnesses](#wiring-language-servers-into-harnesses)), also when the server was already installed |
| `hm uninstall <id> [-n\|--dry-run] [-y\|--yes] [-f\|--force] [--json] [--harnesses <list>] [--keep-package]` | `remove` | Uninstall a catalog MCP server, skill pack or skill, utility, or LSP after a pre-mutation backup (see [Uninstalling MCP servers, skills, utilities, and LSPs](#uninstalling-mcp-servers-skills-utilities-and-lsps)) |

### Installing missing prerequisites in order

When an item installs with a toolchain that is not on `PATH` (`uv`/`uvx`, `cargo`/`rustup`, `go`, or `git`), `hm install <id>` resolves the whole chain of missing HM Core prerequisites first, deepest first, and asks once:

```text
Install plan (3 steps):
  1. [prereq] Rustup (cargo) (util-rustup)  via brew install rustup
  2. [prereq] uv (util-uv)                  via cargo install uv
  3. [target] Ruff (util-ruff)              via uv tool install ruff
Install all in order? [Y/n]
```

- `Enter`, `y`, or `-y`/`--yes` runs every step in order. Prerequisites that are already installed are not in the plan.
- After each prerequisite, `hm` checks that its executable exists and puts its bin directory on the `PATH` of every later step, so the next step works without a shell restart. When that directory is not yet on your shell's `PATH`, `hm` prints the fix after the install.
- A failed step, or a step that leaves no executable, stops the plan before the next step starts (exit `1`, `PREREQUISITE_INSTALL_FAILED` or `PREREQUISITE_RESTART_REQUIRED`).
- A prerequisite with no automated installer on this platform stops before anything runs (`MISSING_PREREQUISITE`) and names `hm install <prereq-id>`.
- `--json` without `--yes` installs nothing and returns `installPlan`; with `--yes` the result adds `installedPrerequisites` and `pathPendingRestart`. `-n`/`--dry-run` prints the same plan.

### Installing MCP servers into harnesses

`hm install <mcp-id>` installs the server package, then adds the server to the MCP config of each MCP-capable harness you pick:

| Harness | Config file |
|---|---|
| `claude` | `~/.claude.json` |
| `codex` | `~/.codex/config.toml` |
| `gemini` | `~/.gemini/settings.json` |
| `cursor` | `~/.cursor/mcp.json` |
| `opencode` | `~/.config/opencode/opencode.json` |

- On a terminal, `hm` lists the detected harnesses and asks which ones to configure (default: all). With `--yes`, `--json`, `--dry-run`, or no TTY, it configures every detected harness.
- `--harnesses claude,codex` picks harnesses explicitly (it exits `1` with `HARNESS_NOT_DETECTED` for a harness that is not installed). `--all-harnesses` picks every detected harness. `--no-configure` installs the package only. The three flags cannot be combined, and they apply only to MCP, skill, and LSP items (otherwise `hm` exits `2`).
- `hm` takes one pre-mutation backup of the config files it will change, then writes each file atomically with mode `0600`. If the backup fails, `hm` changes no config file (`--force` does not skip this backup) and `--json` reports `mcp.code: "PRE_BACKUP_FAILED"`.
- On native Windows, a harness starts a stdio server without a shell, so it cannot run an npm `.cmd` shim. `hm` configures only servers that have a `.exe` on `PATH` and reports the others as `unsupported` (see [the `.cmd` shim note](./mcp-server.md#windows-cmd-shim)).
- An existing entry with the same name is never replaced silently. On a terminal, `hm` shows the existing and the new command and asks before it replaces the entry. Otherwise the entry is kept and reported as `conflict`; pass `--force` to replace it. A server already configured under another catalog name is reported as `present`.
- `hm` never writes a secret. A required variable such as `GITHUB_PERSONAL_ACCESS_TOKEN` is written as a reference (`${GITHUB_PERSONAL_ACCESS_TOKEN}`, or the harness's own syntax), and `hm` tells you to set it in your environment.
- After the writes, `hm` re-reads the configs. `--json` output has an `mcp` block with `serverName`, `backupId`, `envVars` (name, `required`, and whether it is `set`; never the value), and one `harnesses` entry per target with `status` (`added`, `replaced`, `unchanged`, `present`, `conflict`, `unsupported`, or `error`) and `configured`. `hm mcp --json` and `hm discover mcp --json` (field `configuredHarnesses`) show the server at once.

In the TUI, press `i` on an MCP item in Discover. The confirm dialog lists the detected harnesses as checkboxes: press `1`-`9` to toggle one, `a` to toggle all.

### Installing skills into harnesses

`hm install <skill-id>` runs `skills add`, which puts each skill in the canonical store `~/.agents/skills/<name>`. Then `hm` links each installed skill into the skill directory of each skill-capable harness you pick:

| Harness | Skill directory |
|---|---|
| `claude` | `~/.claude/skills` |
| `codex` | `~/.codex/skills` |
| `antigravity` | `~/.gemini/antigravity/skills` |
| `cursor` | `~/.cursor/skills` |
| `opencode` | `~/.config/opencode/skills` |
| `hermes` | `~/.hermes/skills` (`%LOCALAPPDATA%\hermes\skills` on Windows) |

- Harness selection works as for MCP servers: a prompt on a terminal, every detected harness with `--yes`, `--json`, `--dry-run`, or no TTY, `--harnesses <list>` or `--all-harnesses` to pick, and `--no-configure` (alias `--no-link`) to install the skills only.
- `--strategy link` (the default) adds a directory junction on Windows or a symlink elsewhere, so every harness reads the canonical copy and the versions cannot drift. `--strategy copy` adds a full copy instead.
- A harness entry that already resolves to the canonical copy is reported as `present`. A plain copy that is identical or has a strictly older version is replaced. `hm` takes one pre-mutation backup of every replaced copy first, and replaces nothing if the backup fails.
- A copy with local edits, a newer or unversioned version, or a link to a different directory is never replaced silently. On a terminal, `hm` asks before it replaces it; otherwise it is kept and reported as `conflict`. `--force` replaces it (after the backup).
- After the links, `hm` re-scans. `--json` output has a `skillLinks` block with `strategy`, `backupId`, and one `skills` entry per skill: `canonical` (path, version, lockfile version), `versionDrift`, and one `harnesses` entry per target with `status` (`linked`, `present`, `replaced`, `conflict`, `blocked`, or `error`), `configured`, and `linkType` (`junction`, `symlink`, `copy`, or `shared-root`). `hm skills --json` and `hm discover skills --json` (`configuredHarnesses`) show the same links.

In the TUI, press `i` on a skill item in Discover. The confirm dialog lists the detected skill-capable harnesses as checkboxes, as for MCP items.

### Uninstalling MCP servers, skills, utilities, and LSPs

`hm uninstall <id>` (alias `hm remove <id>`) reverses `hm install <id>` for catalog MCP servers, skill packs, utilities, and LSPs. It also takes the name of an installed skill directory (`hm uninstall brainstorming`); an exact catalog id wins over a skill directory, and a skill directory wins over a short catalog alias. It never removes `hm` itself or a harness (exit `1`, `UNINSTALL_REFUSED`).

| Kind | What `hm uninstall` removes |
|---|---|
| MCP server | Every entry registered under the catalog server name or its aliases in the user-level harness configs listed above, then the package (see below) |
| Skill pack or skill | `~/.agents/skills/<name>`, every harness skill link (symlink or Windows junction) that points at it, and its `~/.agents/.skill-lock.json` entry. For a pack, the names are the lock entries whose source is the pack's repository plus its listed `skillIds`. Separate copies and links to other places are kept and listed |
| Utility or LSP | The package, through the package manager that owns the active binary: `npm uninstall -g`, `uv tool uninstall`, `cargo uninstall`, `rustup component remove`, `brew uninstall` (the Homebrew that owns the keg, and only the formula the catalog installs, so a binary from a bigger keg such as `llvm` is a manual uninstall), `winget uninstall`, or `scoop uninstall` (user scope). OS packages, `go install` binaries, bundled copies, and unknown owners exit `1` with `MANUAL_UNINSTALL` and the path to remove by hand |

- `-n`/`--dry-run` prints the plan (`--json` adds `mcp.harnesses`, `skills`, and `package` blocks) and changes nothing. An item with nothing to remove exits `1` with `NOT_INSTALLED`.
- Without `--yes`, `hm` shows the plan and asks `[y/N]` on a terminal. Under `--json`, `--no-input`, `--ci`, or without a TTY it exits `2` (`CONFIRMATION_REQUIRED` or `INTERACTION_DISABLED`).
- Before it changes a harness config, a skill directory, a skill link, or a lock file, `hm` takes one pre-mutation backup (`hm backup list`). If the backup fails, nothing changes and `hm` exits `1` with `PRE_BACKUP_FAILED`; `--force` continues without the backup. Config and lock files are written atomically with mode `0600`. A skill tree that changes between the backup and the removal is kept.
- `--harnesses <list>` removes an MCP server from the listed harnesses only. `--keep-package` removes the config entries and keeps the package. When other harnesses still register the server, or a harness config cannot be updated, the package is kept automatically. Both flags apply only to MCP items (otherwise `hm` exits `2`).
- A harness config that cannot be rewritten (JSONC comments, a Codex inline table) is reported as `error` and keeps its package installed. Package managers run with `shell: false`, resolved outside the current checkout.

In the TUI, press `X` on an MCP server, skill, utility, or LSP in the Installed, Discover, or Ecosystem tab. The confirmation dialog opens with Cancel selected and lists every change; for an MCP server registered in several harnesses (or with a package), checkboxes pick what to remove. The package is removed only when every harness is checked.

### Wiring language servers into harnesses

`hm install <lsp-id>` installs the language server, then adds it to each LSP-capable harness you pick (the same `--harnesses`, `--all-harnesses`, `--no-configure`, `--yes`, and `--force` rules as for MCP servers):

| Harness | What `hm` writes |
|---|---|
| `opencode` | `lsp.<name>` in `~/.config/opencode/opencode.json` (or an existing `opencode.jsonc` without comments) |
| `claude` | `lspServers.<name>` in a local plugin, `~/.claude/hm-lsp/plugins/hm-lsp/.claude-plugin/plugin.json`, listed by the local marketplace `~/.claude/hm-lsp` and enabled as `hm-lsp@hm-local` in `~/.claude/settings.json`. Claude Code loads it when its next session starts |

- The command is the bare server name when the binary is on `PATH`, else its absolute path (for example `~/go/bin/gopls`). The server name matches OpenCode's built-in id where one exists (`typescript`, `gopls`, `rust`, ...), so the entry replaces the built-in server instead of adding a second one.
- The server command and arguments come from code that ships with `hm`, never from the remote catalog.
- `hm` backs up every existing file it will change, then writes each file atomically with mode `0600`. A different existing entry is kept as `conflict` unless you confirm the replacement or pass `--force`. A config with `"lsp": false` is reported as `unsupported`.
- On native Windows, an npm `.cmd` shim is reported as `unsupported`, because harnesses start language servers without a shell.
- `--json` output has an `lsp` block with `serverName`, `command`, `backupId`, and one `harnesses` entry per target with `status` and `configured`.

`hm doctor` reports an installed catalog LSP that a detected harness does not use as `lsp-unwired`; its Tier 2 fix writes the same entries after a backup. Use this from the TUI Doctor tab after a TUI install. `hm doctor` also runs each trusted catalog LSP binary with its version flag (5 seconds in total), so a binary that exits with an error, such as a `rustup` proxy whose component is not installed, is reported as `lsp-broken`. The `lsp-broken` fix points a configured command at the binary when it exists elsewhere, installs a missing prerequisite (`go`, `uv`, Node.js, or `rustup`) before the catalog installer, explains how to fix a server that is not in the catalog, and scans again to show whether the server works. LSP detection reads the global OpenCode `opencode.json` and `opencode.jsonc`, the file in `OPENCODE_CONFIG`, and project `opencode.json[c]` files.

### Node.js runtime checks

`hm doctor`, `hm status`, and the TUI Doctor tab show the Node.js that runs `hm`: its version, the tool that installed it, and its EOL and Active LTS status. `hm` reads the Active LTS version from `https://nodejs.org/dist/index.json` and caches a successful lookup for 24 hours in `node-lts.json` in the cache directory (`HM_CACHE_DIR`). `hm check` and `hm status --fresh` refresh it; a failed lookup is retried on the next run. `--offline` uses only the cache, and `--timeout` limits the request. The Utilities row for Node.js uses the cache only.

- `node-eol` (warning): the Node.js line is past its end-of-life date, reaches it within 180 days, or is older than Node.js 24, which `hm` v3.0.0 requires.
- `node-outdated` (info): a newer Active LTS release is available.

The fix runs only the upgrade command of the tool that installed Node.js, after confirmation, and only when that package tracks the LTS line: `winget upgrade --id OpenJS.NodeJS.LTS -e`, `scoop update nodejs-lts`, `brew upgrade node@<LTS major>`, `volta install node@lts`, `fnm install --lts` then `fnm default lts-latest`, or `mise use -g node@lts`. It never installs a second Node.js manager. A Current-line package (Homebrew `node`, Scoop `nodejs`, WinGet `OpenJS.NodeJS`) gets the exact commands that switch it to the LTS package. So do nvm, nvm-windows, asdf, Chocolatey, snap, distro packages, and the official installer. nvm, nvm-windows, fnm, mise, and asdf keep global npm packages per Node.js version, so Doctor also lists the `npm install -g` command that reinstalls `harness-mgr` and your npm-installed harnesses under the new version.

### Launching agents

`hm launch <agent>` takes a catalog ID such as `claude`, `codex`, or `gemini`. It checks that the binary resolves on `PATH`, then starts the CLI:

- Inside `rex`, `tmux`, or `herdr`, or when a `rex` or `herdr` server is running, the agent opens in that multiplexer. Pass `--split` for a split pane, `--window` for a new window or tab, or `--session` for a new session. Pass at most one of the three.
- In Windows Terminal with no multiplexer, `hm` uses `wt` as a fallback.
- Otherwise the agent starts directly in the current terminal.

`--cwd <dir>` sets the working directory. `-n`/`--dry-run` prints the launch plan without starting anything, and `--json` reports the result. `--json` cannot start an interactive CLI directly, so it needs an active multiplexer or `--dry-run`.

```bash
hm launch claude
hm launch claude --cwd ./my-repo --split
hm launch gemini --session --dry-run --json
```

### Syncing rules and MCP servers

`hm rules sync` reads a canonical instruction file (`AGENTS.md` by default, or `--source <path>`) and writes it to these targets in the project:

| Target ID | File | Form |
|---|---|---|
| `claude` | `CLAUDE.md` | `@AGENTS.md` import |
| `gemini` | `GEMINI.md` | Managed copy |
| `codex`, `opencode` | `AGENTS.md` | Managed copy (only when `--source` is another file) |
| `copilot` | `.github/copilot-instructions.md` | Managed copy |
| `cursor` | `.cursor/rules/agents.mdc` | `.mdc` with `alwaysApply: true` |

`hm mcp sync` reads MCP server definitions from `hm.mcp.json` or `.mcp.json` (or `--source <path>`) and writes them to `.mcp.json` (`claude`), `.gemini/settings.json` (`gemini`), `opencode.json` (`opencode`), `.cursor/mcp.json` (`cursor`), and `.codex/config.toml` (`codex`), translating between JSON and TOML and between each CLI's environment-variable reference syntax. It refuses to copy a server definition that holds a plaintext secret. Use an `${ENV_VAR}` reference instead.

Both commands share these rules:

- `--targets <list>` limits the sync to a comma-separated list of target IDs.
- `-n`/`--dry-run` shows a redacted diff and writes nothing.
- `hm` backs up each file before it changes it and records a SHA-256 baseline in `<configDir>/sync-baselines.json`.
- When a managed target no longer matches its baseline, you edited it by hand. In a terminal `hm` shows the diff and asks what to do. In scripts, or with `--yes`, the sync stops unless you pass `--on-drift keep-local` (leave the target alone), `--on-drift pull` (merge the target's edits back into the source), or `--on-drift overwrite` (replace the target).

```bash
hm rules sync --dry-run
hm rules sync --targets claude,gemini,cursor
hm mcp sync --targets gemini,codex,cursor --on-drift keep-local
```

### Resolving skill drift

A skill whose copies in `~/.agents/skills`, `~/.claude/skills`, Antigravity, or Hermes differ shows as `override` in `hm skills` and as a `skill-override` finding in `hm doctor`. `hm skills sync <name>` resolves one skill. `hm skills sync --all` resolves every drifted skill.

- **Winner.** `hm` ranks the copies in this order: lock provenance (an entry in a `skills.sh` lock file) first, then the higher semver, then the newer `SKILL.md` modification time. `--source <scope>` picks the winner instead. The scope is `agents`, `claude`, `antigravity`, or `hermes`, or a skill directory path. With `--all`, `--source` applies to every skill. A skill with no copy in that scope fails, and its JSON record has the code `SOURCE_NOT_FOUND`.
- **Strategy.** `--strategy link` (the default) replaces each stale copy with a symlink to the canonical copy. On Windows it uses a directory junction. `--strategy copy` overwrites each stale copy with the canonical files, companion files included. Copied files are owner-only (`0600`, or `0700` when executable).
- **Equal versions.** When a copy that would be replaced has an equal, unknown, or newer version than the winner, `hm` does not pick a winner silently. In a terminal it shows the diff and asks for each skill, also with `--yes`. In scripts, with `--json`, or under `--no-input`, the skill gets the status `needs-source` and the command exits `1` (`NEEDS_SOURCE`). `--yes` alone never overwrites such a copy. Re-run with `--source <scope>`.
- **Confirmation.** Other changes need `--yes` or one `[y/N]` answer in a terminal. Without either, a non-interactive run exits `2` (`CONFIRMATION_REQUIRED`).
- **Backup.** `hm` takes one pre-mutation backup snapshot for the whole run and prints `Backup snapshot: <id>`. Restore it with `hm backup restore <id>`. The snapshot only lists binary files and `.git` or `node_modules` content, so a stale copy that holds such files is left alone (status `failed`) unless the winner has the same bytes.
- **Pins.** `--all` skips the skills in `pinnedSkillOverrides` (status `pinned`). The TUI **Keep separate** action (`K` in the Resolve Skill Drift modal) adds a pin, and `hm config pinned-skill-overrides` lists, removes, or clears them. A sync by name ignores the pin.
- `-n`/`--dry-run` prints each plan with a redacted diff and changes nothing. `--json` reports `{ schemaVersion, ok, dryRun, strategy, backupId, skills: [{ name, status, canonical, targets, copies, reason?, error?, hint?, diffText? }] }`. The status is one of `planned`, `applied`, `noop`, `pinned`, `skipped`, `needs-source`, `partial`, or `failed`.
- The command exits `0` when every requested skill is synced, already matches, or is pinned. It exits `1` when a skill is `failed`, `partial`, or `needs-source` (`SYNC_FAILED` or `NEEDS_SOURCE`).

```bash
hm skills sync --all --dry-run
hm skills sync superpowers --yes
hm skills sync superpowers --source claude --strategy copy --yes
```

### MCP server

`hm mcp-server` speaks JSON-RPC 2.0 over stdio (MCP protocol versions `2025-03-26` and `2024-11-05`) and has no runtime dependencies. Its 12 default tools are read-only and redact secrets from their results: `hm_status`, `hm_doctor`, `hm_ecosystem`, `hm_discover`, `hm_ps`, `hm_backups_list`, `hm_skills`, `hm_mcp_list`, `hm_lsp_list`, `hm_hooks`, `hm_backup_diff`, and `hm_wsl_status`. Messages are capped at 1 MiB.

`hm mcp-server --allow-write` adds two write tools: `hm_backup_create`, and `hm_doctor_fix`, which applies Tier 1 `safe-auto` Doctor fixes, or relinks strictly-older skill copies with `kind: "skill-override"`, after a mandatory backup snapshot. Without the flag, a call to either tool returns JSON-RPC error `-32010`.

The [MCP server guide](./mcp-server.md) has configuration snippets for Claude Code, Codex, OpenCode, and Cursor, the tool reference, and the security model.

Register it in any MCP client that takes a command, for example in `.mcp.json`:

```json
{
  "mcpServers": {
    "hm": { "command": "hm", "args": ["mcp-server"] }
  }
}
```


## Workspace layouts

`hm workspace up [name]` opens a set of panes in a new window (tab in herdr) of the `rex`, `tmux`, or `herdr` session you are in. `hm` creates the panes and then exits; it does not supervise what runs in them.

```bash
hm workspace list            # built-in and repo layouts
hm workspace up --dry-run    # preview every multiplexer command
hm workspace up pair         # Claude Code left, Codex right, hm below
```

Built-in layouts are `pair` and `solo` (Claude Code left, a shell right). A repository can define its own in `.hm-workspace.json`, looked up from the working directory to the repository root:

```json
{
  "version": 1,
  "default": "dev",
  "layouts": {
    "dev": {
      "description": "Claude left, tests right, hm below",
      "panes": [
        { "position": "main", "harness": "claude" },
        { "position": "right", "command": "test-watch" },
        { "position": "bottom", "command": "hm" }
      ]
    }
  }
}
```

- `position` is `main` (required), `right`, or `bottom`, each used at most once.
- Each pane has exactly one of `harness` (a catalog ID, as in `hm launch`) or `command`.
- `command` is `hm` (the dashboard), `shell` (your `$SHELL`, `cmd.exe` on Windows), or `test-watch` (`node --test --watch`, which runs the repository's test code).
- Any other key or value is rejected. A layout cannot set a command line, arguments, environment variables, or a directory.
- A repository layout starts its panes in the directory that holds `.hm-workspace.json`. A built-in layout starts them in the working directory (or `--cwd`).
- On Windows, herdr accepts only paths without spaces or shell characters, so a layout that runs Node from `C:\Program Files` (including `pair`) is refused before any pane opens. Use rex there.
- A repository layout hides a built-in layout with the same name. With no name, `hm` uses `default`, then the only repository layout. A repository with several layouts and no `default` needs a name. With no repository layouts, `hm` uses `pair`.

Repository layouts need confirmation: `hm` lists each command and asks `[y/N]`. Without a prompt (`--json`, `--no-input`, or no TTY), pass `-y`/`--yes`. Every harness must be installed before any pane opens. If a split fails, `hm` reports it and leaves the open panes in place.

## Configuration, backups, and shell completions

| Command | Aliases | Description |
|---|---|---|
| `hm config` | | Show active config path, settings, and detected Nerd Fonts |
| `hm config <key> <value>` | | Update a setting (`view`, `density`, `theme`, `no-color`, `color`, `osc-progress`, `desktop`, `icons`, `mouse`, `reduced-motion`, `whats-new`, `bug-report`, `activity-log`, `auto-sync-skills`, `env-id`, `share-env-id`, `system-info`, `keep-backup`, `discover-limit`, `timeout`, `registry`, `ui.inspectorMode`, `ui.showRamChip`, `ui.showDoctorChip`, `ui.showWslChip`, `ui.showThemeHint`, `ui.tabs.<discover\|doctor\|ecosystem>`) |
| `hm config pin <id> <version\|off>` | | Pin a harness version (or unpin with `off`) for `hm update --all` |
| `hm config ignore <id> <on\|off>` | | Exclude or re-include a harness in `hm update --all` |
| `hm config reset [-y\|--yes]` | | Reset `config.json` to defaults (sets `lastSeenVersion` to the current `hm` version after a pre-reset backup; if the backup fails the reset stops unless you pass `--force`) |
| `hm config purge [-y\|--yes]` | | Remove `hm` config and cache files cleanly after a pre-purge backup; if the backup is incomplete the purge stops unless you pass `--force` |
| `hm backup <create\|list\|show\|diff\|restore\|export\|delete\|prune>` | `backups` | Manage local content-addressable snapshots (`--json`; `-n`/`--dry-run` on `restore`; `-y`/`--yes` on `restore` and `delete`; `--include-manual` on `prune`) |
| `hm dotfiles <status\|export\|link\|unlink> [--source\|--repo <dir>] [--json]` | `dots` | Inspect, export, link, or unlink portable secret-safe agent dotfiles across OS and WSL (`--wsl [--scan]` on `status`/`link`; `-n`/`--dry-run` and `-y`/`--yes` on `export`/`link`/`unlink`; `link` backs up existing targets) |
| `hm log [--limit <N\|all>] [--action <type>] [--json] [--clear [-y\|--yes]]` | `activity` | Show the persistent secret-redacted activity log of past mutations (newest first, 20 by default), filter by action type, or delete it with `--clear` (`activityLogEnabled` / `hm config activity-log <on\|off>` controls recording) |
| `hm completion <pwsh\|bash\|zsh\|fish>` | | Print opt-in shell completion script for PowerShell (`powershell` is an alias for `pwsh`), Bash, Zsh, or Fish |

### Installing shell completions

PowerShell (add to `$PROFILE`):

```powershell
hm completion pwsh | Out-String | Invoke-Expression
```

Bash (add to `~/.bashrc`):

```bash
eval "$(hm completion bash)"
```

Zsh (add to `~/.zshrc`, after `compinit`):

```zsh
autoload -Uz compinit && compinit
eval "$(hm completion zsh)"
```
Fish (add to `~/.config/fish/config.fish`, or save the output as `~/.config/fish/completions/hm.fish`):

```sh
hm completion fish | source
```

## Support tiers

Catalog harnesses are grouped into two explicit tiers (exposed as `tier: 1` or `tier: 2` on every harness object in `hm status --json`):

- **Tier 1 (deep support):** `claude` (Claude Code), `codex` (OpenAI Codex CLI), `cursor` (Cursor CLI), `opencode` (OpenCode), and `gemini` (Gemini CLI). These receive config syntax checks (JSON, JSONC, and lightweight TOML), MCP discovery, instruction and rules hygiene, auth presence checks, and automated contract tests.
- **Tier 2 (best-effort detection):** All remaining built-in catalog CLIs (`agy`, `hermes`, `pi`, `copilot`, `aider`, `goose`, `grok`, `amp`, `cline`, `crush`, `kilocode`, `droid`, `herdr`) plus user-defined `customHarnesses` by default. These receive binary, version, `PATH`, and architecture discovery and native doctor handoff where supported.

## Streams, tables, paging, and networking

Tables in `status`, `doctor`, `discover`, `ecosystem`, `mcp`, `skills`, `lsp`, `rules`, `hooks`, and `desktop` adapt column widths to `COLUMNS` or the current TTY width without breaking Unicode grapheme clusters.

Long-running commands (`status`, `doctor`, `discover`, `refresh`, `ecosystem`) draw a progress spinner on `stderr` only when `stderr` is a TTY. The spinner turns off automatically under `--json`, `--no-color`, `TERM=dumb`, or piped streams.

Long text views (`changelog`, `skills --diff`, `doctor --report`, `discover`) pipe through `$PAGER` (`less -FIRX` by default on POSIX) when `stdout` is an interactive TTY. Set `PAGER=""`, pass `--no-pager`, or pass `--no-input` to print directly.

Color policy evaluates `stdout` and `stderr` independently. Passing `--json` disables ANSI on `stdout` even when `FORCE_COLOR=1` is set, and off-TTY streams or `TERM=dumb` automatically fall back to plain ASCII icons.

Network requests honor `--timeout` > `HM_TIMEOUT` > `config.networkTimeout` > per-operation default, and standard `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, and `NO_PROXY` environment variables, including HTTPS `CONNECT` tunnels.

### Remote capability model

A writable remote session can navigate and inspect: tabs, filters, sorting, search, dialogs, scrolling, Simple/Full View and row density (applied to the session, not saved), refresh, and quit. It cannot change the host. Keys, mouse clicks, `type`, `paste`, `action`, and tape replay all pass the same check, made when the action runs.

| Session | Navigate and inspect | Change the host |
| --- | --- | --- |
| `--remote-readonly` | Read only (`screen`, `state`, `info`) | No |
| Default | Yes | No (`MUTATION_FORBIDDEN`) |
| `--remote-allow-mutations` | Yes | Yes, audit-logged |

Blocked by default: writing `config.json` (including `registryUrl`); install, reinstall, update, update all, uninstall, dedupe, and self-update; Doctor fixes; creating, pinning, or restoring backups; deleting files; launching agents, terminals, or desktop apps; opening URLs or files; and creating a GitHub issue with `gh`.

A refused action shows a `MUTATION_FORBIDDEN` notice, and the RPC result includes `blocked: { code, operation, error }`. The local keyboard is not restricted. A dialog that remote input opened or typed into stays restricted, so close and reopen it before you confirm it locally.

Pass `--remote-allow-mutations` to `hm` or `hm remote spawn` only for sandboxed or automated testing: anyone with the token can then do whatever the TUI can. `activity.jsonl` records server start and stop and each privileged action from remote input (`hm log --action remote`).

On Windows, `hm` refuses a remote session directory or session file when it, or any directory above it, is owned by a user other than you, LocalSystem, Administrators, or TrustedInstaller. Before a local client sends the token down a named pipe, it checks that the pipe's server is the session's own process and runs as you, so a pipe that another user created gets nothing. These checks run `icacls.exe` and Windows PowerShell 5.1 from the system root that the kernel reports (not from `%SystemRoot%`). If PowerShell cannot run, for example under Constrained Language Mode, or a directory above the cache is owned by another account (some redirected or roaming profiles), local remote control fails closed. Set `HM_CACHE_DIR` to a directory under your own profile, or connect with `--url`.

## Sandbox scenarios
`hm remote spawn --sandbox` starts a session on a temporary home, config, cache, and working directory. It shows fixture inventory, makes no network requests, and refuses installs, updates, and other host commands. The temporary directory is removed when the session exits. Stop a `--foreground` session with Ctrl+C. A force-killed session (`kill -9`, or `Stop-Process` on Windows) leaves its `hm-sandbox-*` directory in the system temp folder. On Windows, `Stop-Process` is the only way to stop a detached `--readonly` session. A sandbox always creates its own remote token and ignores `HM_REMOTE_TOKEN`.

Add `--scenario <name>` to reproduce a hostile environment:

| Scenario | What it simulates |
| --- | --- |
| `bundled-utils` | `fd` bundled with Pi and `uv` bundled with Hermes, with updates withheld |
| `shadowed-path` | `/usr/local/bin/bat` ahead of `~/.cargo/bin`, and tools whose installers (`cargo`, `brew`, `winget`) are missing |
| `offline` | Every network request fails |
| `slow-net` | Every network request stalls until it times out |
| `http-429` | Every network request is rate limited |
| `corrupt-cache` | Wrong-typed `config.json` values, malformed `inventory-cache.json` and `activity.jsonl`, plus symlink traps |
| `dense-200` | 200 installed utilities |

```bash
hm remote spawn --sandbox --scenario offline   # prints the PID
hm remote --pid <pid> screen
hm remote --pid <pid> quit
```

## Soak thresholds

`hm remote soak` (or `npm run test:soak:remote` in a source checkout) fails when a measurement is above its limit. Pass `--thresholds <file>` with any of these keys; keys you leave out keep the default.

```json
{ "ttffMs": 5000, "keyP50Ms": 150, "keyP95Ms": 500, "resizeP95Ms": 500, "rssDeltaMb": 250 }
```
