# Privacy & Network Transparency

`harness-mgr` (`hm`) runs locally on your machine with **zero telemetry, zero analytics, and zero background tracking**.

You can verify both claims directly:

- From a source checkout, run `npm run trust:check`, or inspect the published [docs/trust-index.md](https://github.com/littledog-inds/harness-mgr/blob/main/docs/trust-index.md) (`telemetry: 0 entrypoints`).
- Run any command with `--offline` or `HM_OFFLINE=1` (or `hm config offline on`), which blocks all outbound HTTP(S) sockets inside `src/net.js`.
- Run any command with `--trace-net` or `HM_DEBUG_NET=1` to print every secret-redacted outbound HTTP(S) request URL and purpose made by `hm` (`fetchWithNetPolicy` and `hm remote` HTTP clients) to `stderr` as it happens. External subprocesses spawned by explicit user actions (such as `npm`, `brew`, `pip`, `gh`, or opt-in stdio MCP servers) open their own connections outside `--trace-net` visibility; use `--offline` to block those actions.

---

## Outbound Network Connections

Metadata, version, release-note, Discover catalog, and self-update lookups flow through `fetchWithNetPolicy` in `src/net.js` and send a minimal `User-Agent: harness-mgr/<version>` header with no OS, CPU architecture, or Node.js fingerprint. Opt-in `hm doctor --live` HTTP/SSE MCP probes also flow through `fetchWithNetPolicy` (logging origin-only URLs under `--trace-net`), and opt-in `hm remote` HTTP(S) clients enforce the same `--offline` and origin-only `--trace-net` policies before opening sockets. Outbound package-manager and bug-report submission subprocesses (`hm update`, `hm install`, `hm bug-report --open`, `hm bug-report --gh`) are also refused when offline mode is active.

| Host | When contacted | Purpose |
| --- | --- | --- |
| `registry.npmjs.org` | `hm status`, `hm check`, `hm refresh`, `hm changelog`, `hm update` (global npm installs), TUI refresh | Read latest package versions and npm release metadata |
| `pypi.org` | `hm status`, `hm check`, `hm refresh`, `hm changelog`, TUI refresh | Read latest PyPI versions and release summaries for Python harnesses |
| `api.github.com` | `hm status`, `hm check`, `hm refresh`, `hm changelog`, `hm update`, TUI refresh | Read latest GitHub releases, release notes, and repository star counts |
| `github.com` | Fallback when `api.github.com` returns 403/429; or only on explicit user action (`hm bug-report --open` / `--gh`, `hm update --apply`) | Unauthenticated `HEAD`/`GET` redirect check on `/releases/latest`, or user-initiated issue/update actions |
| `nodejs.org` | `hm doctor`, `hm status`, TUI Doctor refresh when no successful lookup is cached from the last 24 h (`node-lts.json`); `hm check` and `hm status --fresh` always refresh it; skipped by `--offline` | Read the Node.js release index (`/dist/index.json`) to find the Active LTS version and report EOL or outdated Node.js |
| `raw.githubusercontent.com` | `hm registry update`, `hm refresh`, `hm discover --update`, TUI Discover refresh | Fetch the signed-off default Discover catalog (`catalog/registry.json`) |
| Custom `registryUrl` (optional) | Only if you set `hm config registry <https://...>` | Fetch your custom Discover catalog JSON (HTTPS-only, 512 KiB cap) |
| Configured HTTP/SSE MCP URLs (optional) | Only when you explicitly run `hm doctor --live` | Perform opt-in MCP `initialize` and `tools/list` health probes |

### Shell `GITHUB_TOKEN` / `GH_TOKEN` Handling

By default (`useGithubToken: true`), if `GITHUB_TOKEN` or `GH_TOKEN` is already set in your shell environment, `src/versions.js` attaches `Authorization: Bearer <token>` strictly to `https://api.github.com` requests so version and release lookups avoid GitHub's 60 req/hr unauthenticated rate limit. Credentials are never sent to any other host, HTTP URL, or cross-origin redirect.

To opt out completely:

```bash
export HM_NO_GITHUB_AUTH=1          # Session / environment override
hm config github-token off         # Persistent setting (or Preferences -> Use Shell GitHub Token)
```

### Hard Offline Kill-Switch & Live Network Trace

```bash
hm status --offline                # One-shot hard offline block (zero outbound sockets)
HM_OFFLINE=1 hm refresh --local    # Environment-level offline block
hm config offline on               # Persistent offline mode (or Preferences -> Offline Mode)
hm status --fresh --trace-net      # Print every redacted outbound URL + reason to stderr
HM_DEBUG_NET=1 hm check            # Same live network trace via environment variable
```

---

## Local Files Read

`hm` inspects installed AI coding CLI binaries on `PATH` and known package-manager directories, companion desktop app metadata, running process tables (read-only), and harness configuration/ecosystem files (for example under `~/.claude`, `~/.codex`, `~/.cursor`, `~/.config/opencode`, `~/.gemini`, and the active project directory).

- **Auth & credential files** (such as `auth.json`, `oauth_creds.json`, `.credentials.json`, and private key files): routine scans check only file existence and POSIX permissions (`0600`). During opt-in `hm doctor --live`, `probeTier1AuthHealth` locally parses supported credential JSON files to evaluate OAuth/API-key presence, refresh-token availability, provider identity, and token/JWT expiry timestamps. Raw secret values and tokens are never printed, logged, included in reports, or sent over the network, and known credential files are excluded from backup snapshots. Note that accepted non-credential config files (such as MCP configs) are backed up verbatim, so any API key or token embedded directly inside a config file will remain in its backup snapshot — treat local and exported backup snapshots as sensitive.
- **WSL2 on Windows:** routine discovery lists distributions via `wsl.exe --list --verbose` and may run read-only probes inside **already-running** distributions (for example during TUI refresh when no prior WSL cache exists). Stopped WSL2 distributions are **never** woken unless you explicitly run `hm wsl --scan`, `hm refresh --all --wsl`, or press `w`.

---

## Local Files Written

`hm`-owned JSON config, cache, and state files (`config.json`, `inventory-cache.json`, `version-cache.json`, `self-update-cache.json`, `wsl-cache.json`, `node-lts.json`, `registry-cache/`, `dotfiles-state.json`) are written atomically (`O_CREAT|O_EXCL` temp file + rename) with `0600` file permissions; missing parent directories inherit the process umask, while sensitive subdirectories such as `backups/` explicitly set `0700`. `activity.jsonl` appends directly with `0600` on normal writes and uses atomic temp-file replacement during log rotation:

- **Config directory** (`${XDG_CONFIG_HOME:-~/.config}/harness-mgr` on Linux, macOS, and WSL; `%LOCALAPPDATA%\harness-mgr` on Windows; overridden by `HM_CONFIG_DIR`):
  - `config.json` — saved preferences, pinned versions, ignored harnesses, and optional random Environment GUID
  - `activity.jsonl` — secret-redacted log of mutating `hm` actions (disable with `hm config activity-log off`)
  - `inventory-cache.json` — allowlisted display metadata for fast startup (drops commands, env vars, and secret-like strings)
  - `themes/` — user-created custom TUI themes
  - `backups/` (or `HM_BACKUP_DIR`) — local content-addressable config backups taken before destructive fixes (excludes known auth/credential files; accepted config files are stored verbatim)
  - `dotfiles-state.json` — link tracking for `hm dotfiles`
- **Cache directory** (`${XDG_CACHE_HOME:-~/.cache}/harness-mgr` on Linux, macOS, and WSL; `%LOCALAPPDATA%\harness-mgr` on Windows; `HM_CONFIG_DIR` redirects `version-cache.json` to the config override while keeping `self-update-cache.json`, `wsl-cache.json`, `node-lts.json`, and `registry-cache/` in the cache root):
  - `version-cache.json`, `self-update-cache.json`, `wsl-cache.json`, `registry-cache/`
  - `node-lts.json` — the Node.js Active LTS version and the newest release per major, read from `https://nodejs.org/dist/index.json`

---

## Environment GUID & Bug Reports

`hm` can store a random UUIDv4 (`environmentId`) in `config.json` to correlate redacted diagnostics and local remote-control sessions. It is **not** derived from hardware, MAC addresses, hostnames, or usernames, and is never sent automatically.

- Regenerate or clear anytime: `hm config env-id regenerate`, `hm config env-id clear`, or Preferences (`P`) → `Environment GUID` (`Enter` regenerates, `Backspace`/`r` clears).
- Exclude from diagnostics and bug reports: `hm config share-env-id off`, or press `[U]` inside the TUI Bug Report Preview to toggle `GUID: ON/OFF` per draft.
- Disable in-app bug submission completely: `hm config bug-report off`.

---

## How to Wipe Local `hm` Data

```bash
hm log --clear --yes               # Wipe only the local activity log (activity.jsonl)
hm config purge --yes              # Remove config.json, themes/, activity.jsonl, and caches (takes a pre-purge backup when possible; leaves backups/ and dotfiles-state.json intact)
hm backup list                     # List local backup snapshots
hm backup delete <id> --yes        # Delete specific backup snapshots (or remove <configDir>/backups)
```

In the TUI, open **Preferences (`P`) → Catalog & Advanced → Clear Local Caches & Activity Log** to wipe active `harness-mgr` caches and `activity.jsonl` while keeping `config.json` and backups intact. If you upgraded from the pre-rename `harness-manager` directories and retained legacy cache/log copies remain on disk, the TUI notice reports them and `hm config purge --yes` removes owned files from both `harness-mgr` and legacy `harness-manager` directories.
