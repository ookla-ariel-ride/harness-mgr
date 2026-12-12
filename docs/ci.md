# CI and release pipeline

[README](../README.md) › CI and releases

How pull requests, `main`, and release tags are checked, and how to reproduce those checks locally. The workflow files in [`.github/workflows/`](../.github/workflows/) are the source of truth.

**Audience:** Contributors and maintainers who need to know why a check failed or how a release ships.

## Pipeline overview

```mermaid
flowchart TD
  PR[Pull request] --> SA[Static analysis<br/>Oxlint + Typecheck + trust index]
  PR --> U[ubuntu / Node 20, 22<br/>coverage]
  PR --> M[macOS / Node 22<br/>coverage]
  PR --> W[Windows / Node 22<br/>shards 1/2 and 2/2]
  SA --> G{CI Gate}
  PR --> COV[Coverage report on the PR head<br/>upload to Code Quality, not gated]
  U --> G
  M --> G
  W --> G

  MAIN[Push to main] --> FULL[All PR jobs<br/>+ macOS and Windows Node 20<br/>+ Node 24, 26 on all 3 OSes<br/>+ full E2E]
  FULL --> G2{CI Gate<br/>full matrix}

  TAG[Tag vX.Y.Z] --> ADV[Security advisory sign-off]
  ADV --> EXE[Build Windows hm.exe<br/>x64 + arm64]
  EXE --> REL[Validate, pack tarball + Windows zips,<br/>SLSA build provenance, GitHub Release,<br/>npm Trusted Publishing]
  REL --> VER[Install and upgrade verify<br/>ubuntu, macOS, Windows]
  VER --> WG[WinGet PR]
  VER --> HB[Homebrew tap bump]
```

On `main`, the matrix is ubuntu, macOS, and Windows, each on Node 20, 22, 24, and 26, plus the `full-e2e` live suites. Windows Node 22 is the one leg split into two shards. Windows shards run `node --test` without coverage; every other test leg runs `npm run test:coverage`.

## Workflows

| Workflow | Trigger | Purpose | Local equivalent |
| --- | --- | --- | --- |
| [`ci.yml`](../.github/workflows/ci.yml) | Every pull request, merge group, push to `main` | Static analysis, test matrix, coverage upload to GitHub Code Quality (PRs and `main`), WinGet manifest validation, `CI Gate` | `npm run lint`, `npm run typecheck`, `npm run trust:check`, `npm run test:coverage` |
| [`secrets.yml`](../.github/workflows/secrets.yml) | `pull_request_target` (opened, synchronize, reopened, base change), push to `main` | Gitleaks scan of the commit range, including raw and UTF-16 blobs, using the default branch's policy on pull requests. Never runs PR code | `npm run lint` (runs Gitleaks when installed) |
| [`dependency-review.yml`](../.github/workflows/dependency-review.yml) | Pull request, merge group | Fails on moderate or higher advisories (on pull requests) and on any runtime, peer, optional, or bundled dependency (on pull requests and merge groups) | `npm run lint` checks `package.json`; the advisory review runs only on GitHub pull requests |
| [`distro-pkg-matrix.yml`](../.github/workflows/distro-pkg-matrix.yml) | Pull requests that touch its listed paths, Mondays 05:23 UTC, manual | Checks that `hm` attributes tools to apt, dnf, zypper, pacman, and apk in real distro containers | `node scripts/verify-distro-pkg-manager.mjs --expect <manager>` inside the distro |
| [`e2e-upgrades.yml`](../.github/workflows/e2e-upgrades.yml) | Manual | Pre-release real upgrades of harnesses and utilities on ubuntu, macOS, and Windows | `node scripts/e2e-upgrade-smoke.mjs --dry-run` |
| [`release.yml`](../.github/workflows/release.yml) | Tag `v*.*.*`, manual run on a tag | Publishes a release (see [Release pipeline](#release-pipeline)) | `npm run release:check -- --check-alerts` |
| [`nightly-qa.yml`](../.github/workflows/nightly-qa.yml) | Daily 05:17 UTC, manual | Runs the UX gallery, fleet contact sheet, and remote soak on 3 OSes, Windows coverage with module floors, and a 5-run flake detector | `npm run ux:gallery`, `npm run qa:fleet`, `npm run test:soak:remote`, `npm run test:coverage`, `npm run test:flake` |
| [`refresh-registry.yml`](../.github/workflows/refresh-registry.yml) | Mondays 06:00 UTC, manual | Refreshes catalog star counts and radar history, then opens a PR | `node scripts/discover-radar.mjs --refresh-stars --discover-candidates` (writes to `catalog/`) |
| [`pr-milestone-sync.yml`](../.github/workflows/pr-milestone-sync.yml) | `pull_request_target` (opened, edited, reopened) | Copies the milestone from a linked same-repo `Closes #N` / `Fixes #N` / `Resolves #N` issue onto PRs without a milestone; never overwrites a manual milestone or checks out PR code | None |
| [`security-alerts-monitor.yml`](../.github/workflows/security-alerts-monitor.yml) | Mondays 06:37 UTC, manual (`main` only) | Keeps one tracking issue while security alerts are open (see [Security alerts monitor](#security-alerts-monitor)) | None. Run it on GitHub with `gh workflow run security-alerts-monitor.yml --ref main`; a local run would create issues under your own account, which later runs ignore |
| [`triage.yml`](../.github/workflows/triage.yml) | Issue events, daily 06:17 UTC, manual | Shared issue triage workflow | None |
| [`issue-hygiene.yml`](../.github/workflows/issue-hygiene.yml) | Issue and issue comment events | Shared issue hygiene and spam defense workflow | None |
| [`ai-triage.yml`](../.github/workflows/ai-triage.yml) | Issue opened by the owner, or an owner's `/triage` comment | Shared AI triage workflow using GitHub Models | None |
| [`scorecard.yml`](../.github/workflows/scorecard.yml) | Push to `main`, Mondays 05:17 UTC | OpenSSF Scorecard supply-chain audit, uploaded to Code Scanning | None |
| [`zizmor.yml`](../.github/workflows/zizmor.yml) | Pull requests and pushes to `main` that touch `.github/workflows/**` | Security analysis of the workflows; uploads to Code Scanning and fails on findings | `uvx zizmor@1.33.1 .` |
| [`actionlint.yml`](../.github/workflows/actionlint.yml) | Pull requests and pushes to `main` that touch `.github/workflows/**` or `.github/actionlint.yaml` | Lints workflow YAML, expressions, and `run:` scripts (shellcheck) | `actionlint` (1.7.12, with `shellcheck` on `PATH`) |
| [`chaos-nightly.yml`](../.github/workflows/chaos-nightly.yml) | Daily 07:23 UTC, manual | 200 seeds of the chaos lifecycle runner on ubuntu, macOS, and Windows; uploads failing replay tapes (see [Chaos lifecycle QA](#chaos-lifecycle-qa)) | `npm run test:chaos:lifecycle -- --seed-range 0:199` |
| [`link-check.yml`](../.github/workflows/link-check.yml) | Mondays 06:47 UTC, manual | Checks links in `README.md`, `docs/**/*.md`, and `catalog/registry.json` (see [Link check](#link-check)) | `lychee --config .lychee.toml README.md 'docs/**/*.md' catalog/registry.json` |

CodeQL has no workflow file. It runs through GitHub's code scanning default setup, with the `extended` query suite and the `remote` threat model, and reports the `Analyze (...)` and `CodeQL` checks.

Before you push, run:

```sh
npm run lint
npm run typecheck
npm run man:check
npm run trust:check
npm run test:coverage
npm run test:e2e:mcp
npm run test:e2e:lifecycle
```

Pushes to `main`, manual CI runs, and the release pipeline (before publish) also run `npm run test:e2e:mcp`: it drives the real `hm mcp-server` over stdio in a sandbox HOME, read-only and with `--allow-write`. It fails when a tool, `inputSchema` property, enum value, boolean branch, or integer bound from the live `tools/list` has no successful call, unless `COVERAGE_SKIPS` in `scripts/e2e-mcp-smoke.mjs` gives a reason. It also sends invalid arguments and unsafe paths to check the error codes.

The same events also run `npm run test:e2e:lifecycle` (`scripts/e2e-lifecycle-smoke.mjs`): `full-e2e` on ubuntu, macOS, and Windows, and the release `live-e2e` gate on ubuntu. It runs `hm install`, then `hm uninstall`, for the catalog entries `mcp-context7`, `skill-find-skills`, and `util-ccusage` in a throwaway sandbox (`HM_SANDBOX_ROOT` with `HM_SANDBOX_PROBES=1`, its own `HOME`, hm config, backup, npm prefix, and npm cache). A loopback npm registry serves fixture packages under those names, so the run is offline. The suite checks:

- MCP server: the package is in the sandbox prefix, the Claude, Codex, and Gemini configs register the server (mode `0600`, seeded entries kept), and `hm mcp --json` and `hm discover mcp --json` report it. The suite starts the exact command and args from each config and needs a JSON-RPC `initialize` and `tools/list` reply. After `hm uninstall`, the entries and the package are gone, and `hm backup restore` of the pre-uninstall backup brings the configs back byte for byte. On Windows, `hm` must report each harness `unsupported` (npm `.cmd` shim) and leave the configs unchanged; the suite starts the installed server with Node instead.
- Skill: the canonical `~/.agents/skills` copy, its `.skill-lock.json` entry, a symlink (a junction on Windows) in each Claude, Codex, and Antigravity skill root, and the version and lock provenance in `hm skills --json`. After `hm uninstall`, no copy, link, lock entry, or dangling link is left.
- Utility: `hm install` verifies the executable and its version, the executable runs with `--version`, and `hm discover utils --json` reports it installed, then removed.
- Every run: a backup was listed, npm fetched only the fixture packages, no host harness config, skill, or npm file changed, and no output names the real home directory, user name, hostname, or the planted secret.

`npm run test:e2e:lifecycle -- --live-network --sandbox` installs the real upstream packages instead (npm registry and GitHub), still inside the sandbox. Without `--sandbox` or `--live-mutate`, `--live-network` exits `2`. Use it on a test host before a release.

Every pull request also runs `npm run test:hostile` on Linux, macOS, and Windows, plus a Windows long-path leg (`npm run test:hostile -- --long-path`). It runs the full unit suite, the CLI matrix, and the MCP E2E with a `HOME` that has spaces, non-ASCII characters, and shell metacharacters, `LANG=tr_TR.UTF-8`, and `TZ=Pacific/Chatham`. The long-path leg turns on `LongPathsEnabled` and puts `APPDATA` and `LOCALAPPDATA` past the 260-character `MAX_PATH` limit. The home and `TEMP` stay short, as on a real Windows profile.

The release pipeline runs `npm run test:prepublish` on all three OSes before publish. It packs the release candidate and checks each way users install it, in a hostile home: `npm install` of the tarball, `install.sh --git` (POSIX), `install.ps1 -Git` (Windows), the Homebrew formula (`brew install`, `test`, `audit`, when `brew` is present), and the Windows `hm.exe` launcher. The installers clone this checkout through a git `insteadOf` rewrite, so the check needs no network and no published tag. The npm wrapper, the `install.sh` wrapper, and `hm.exe` must forward metacharacter arguments such as `$(echo pwned)` and `&echo pwned` unchanged. The `install.ps1` check runs the installed `bin/hm.js`; it does not run the `hm.cmd` shim. Run one check with `npm run test:prepublish -- --check npm-pack`.

## Chaos lifecycle QA

`npm run test:chaos:lifecycle` (`scripts/chaos-lifecycle-qa.mjs`) runs a seeded random walk of `hm install`, `hm mcp sync`, verify, fault injection, `hm doctor`, `hm doctor --fix`, `hm update`, `hm skills sync`, `hm uninstall`, `hm backup create`, and `hm backup restore` in a throwaway sandbox. It never changes the host and never uses the network.

One seed fixes the whole plan:

- **Environment**: one row of a pairwise covering array over `NO_COLOR`, `TERM=dumb`, `LANG=C`, spaces or Unicode in the sandbox path, a custom npm prefix, a custom `CODEX_HOME`, custom XDG dirs, `HM_OFFLINE=1`, slow package managers, and the targeted harnesses. 20 consecutive seeds cover every pair of values.
- **Items**: a stratified sample of harnesses, MCP servers, skills, LSPs, utilities, and desktop apps. Consecutive seeds step through each catalog list, so 32 consecutive seeds cover every catalog entry.
- **Walk**: the actions and their faults, drawn from separate random streams (`scripts/lib/rng.mjs`), so a new dimension never changes an existing seed's plan.

The runner writes the plan to `plan.json` with its hash before the first step. The same seed always gives the same hash. `npm`, `npx`, `uv`, `pipx`, `cargo`, `go`, `brew`, `winget`, `rustup`, `curl`, and `bash -c` are shims on the sandbox `PATH`. They install working fixture programs: a `--version` CLI, a stdio JSON-RPC MCP server, or an LSP server that answers `initialize`. A seeded fault changes an install: exit 0 without installing, install off `PATH`, exit 1, a partial write, or a slow install. Items whose install would need a real `brew` or `winget` run only as a dry run (`--dry-run`).

After every step, the runner checks:

- Every `hm` exit code is 0, 1, or 2, every `--json` output parses, and no output has a stack trace.
- The host manifest is unchanged: content hash and mtime of the real `~/.claude`, `~/.codex`, `~/.gemini`, and `~/.agents` files, and the real npm global prefix.
- No output names the real home directory, user name, or hostname, or the planted canary token.
- The step matched the model. An install that should work is verified and on `PATH`. A faulted or offline install is not reported as a success. An uninstall removes the command. `hm discover` and the MCP `hm_discover` tool agree with each other and with `PATH`. Installed MCP servers and LSP servers answer their handshakes. Two `hm doctor --json` runs agree. After `hm doctor --fix`, no Tier 1 or 2 finding is left, and a second fix applies nothing. `hm backup restore` brings back the harness configs byte for byte.

`FAULT_ORACLE` (`scripts/lib/chaos-oracle.mjs`) injects config damage: truncated JSON, a trailing comma, a BOM, CRLF line endings, an invalid TOML backslash escape, a read-only config, a deleted or off-`PATH` binary, a dangling skill link, a duplicate hook, and a stale backup-store lock. A failing walk is shrunk with delta debugging to the shortest walk that still fails, and written as `tape.json`. Replay it with `--replay <tape.json>`. `KNOWN_GAPS` lists hm gaps that have a tracking issue; the runner reports them as `gap` lines and does not fail on them.

The `chaos-lifecycle` job in `ci.yml` runs seeds 1, 2, and 3 on every pull request, merge group, and push to `main`, and `CI Gate` needs it to pass. It also runs one seed equal to the PR number (the run number outside pull requests) that reports without blocking. [`chaos-nightly.yml`](../.github/workflows/chaos-nightly.yml) runs a new window of 200 seeds every night on ubuntu, macOS, and Windows.

```sh
npm run test:chaos:lifecycle -- --seed 7 --steps 20
npm run test:chaos:lifecycle -- --seed-range 0:49 --out /tmp/chaos
npm run test:chaos:lifecycle -- --replay /tmp/chaos/seed-7/tape.json
npm run test:chaos:lifecycle -- --seed 7 --plan-only --json
```

`npm run lint` and `npm run typecheck` skip Oxlint or `tsc` checks when those tools are not installed. CI requires them; set `HM_REQUIRE_OXLINT=1` and `HM_REQUIRE_TSC=1` to do the same locally.

## Code coverage upload
The `coverage-report` job (ubuntu, Node 26) runs `npm run test:coverage -- --cobertura coverage/cobertura.xml`. `scripts/check-coverage.mjs` converts Node's LCOV output to Cobertura XML with no dependencies. The `coverage-upload` job sends that file to GitHub Code Quality with [`actions/upload-code-coverage`](https://github.com/actions/upload-code-coverage), pinned to a commit SHA, with `language: JavaScript` and `label: code-coverage/node-test`.

- Only `coverage-upload` has `code-quality: write`, and it runs no repository code.
- On a pull request, `coverage-report` checks out the PR head commit, not the merge commit, because the action reports coverage against the head SHA and line numbers must match it. The `test` matrix still tests the merge commit.
- Fork pull requests skip both jobs because their token is read-only.
- Publishing is best-effort: neither job is part of `CI Gate`, so it never blocks a merge. The `test` matrix enforces tests and coverage thresholds. A threshold failure still publishes the report.
- A PR head that predates `--cobertura` publishes nothing.
- `coverage/` is git-ignored.
- Prerequisite: [GitHub Code Quality must be enabled](https://docs.github.com/en/code-security/how-tos/maintain-quality-code/enable-code-quality) in **Settings > Code quality** (under **Security**). It is a [paid product](https://docs.github.com/en/billing/concepts/product-billing/github-code-quality), billed per active committer, plus Actions minutes and AI credits. Until it is enabled, the upload gets HTTP 403 `Code quality is not enabled for this repository`.
- A green `coverage-upload` job does not prove that the upload worked, because of `fail-on-error: false`. Check the job's annotations. `gh api repos/littledog-inds/harness-mgr/code-quality/setup --jq .state` prints `not-configured` while the feature is off.

## Workflow security and lint
- Pin every action to a full commit SHA with the version in a comment, for example `uses: actions/checkout@<40-hex SHA> # v7.0.1`. `test/ci-supply-chain-497.test.js` enforces this. Renovate updates both parts (see [Dependency updates](#dependency-updates)).
- Every `actions/checkout` step sets `persist-credentials: false`.
- Fix a zizmor finding when you can. To accept one, add `# zizmor: ignore[rule] reason` on the line zizmor reports. For a finding inside a `run: |` script, put the comment on the `run: |` line.
- actionlint ignores live in `.github/actionlint.yaml`. They cover only permission scopes that actionlint does not know yet.
- Scorecard results stay in the repository's **Security** tab (`publish_results: false`), so there is no public score or badge.
- zizmor and actionlint run only when their paths change, so do not make them required checks: a pull request that skips them would wait forever.

## Dependency updates
[Mend Renovate](https://github.com/apps/renovate), installed on the `littledog-inds` organization, opens all version update pull requests. [`renovate.json`](../renovate.json) extends the shared preset in [`littledog-inds/.github`](https://github.com/littledog-inds/.github/blob/main/default.json), which sets the Monday schedule, pull request limits, grouping, SHA pinning, and the container image tags in `distro-pkg-matrix.yml`.

This repository adds these rules:

| Update | Handling |
| --- | --- |
| Minor or patch release of `actions/checkout`, `actions/setup-node`, or `actions/dependency-review-action` | Proposed 7 days after release; auto-merges |
| Any other action release, including every major | Proposed 7 days after release; review and merge by hand |
| New commit without a new version, including `littledog-inds/.github` reusable workflows | Separate pull request; review by hand |
| zizmor version | No 7-day wait, because `ghcr.io` gives no release dates; review and merge by hand |
| Node.js major | Opened only after you tick it in the Dependency Dashboard issue |
| Container image tag | Review and merge by hand |

Only the actions that the required checks run can auto-merge. The others run on releases, schedules, issue events, or non-required checks, so a green pull request does not test them.

Auto-merge uses GitHub's own auto-merge, so each pull request passes the required checks and goes through the merge queue under the `Protect main` ruleset. Renovate rebases a pull request only when it conflicts.

Dependabot no longer opens version updates. Dependabot security alerts and security update pull requests stay on in the repository settings, and `vulnerabilityAlerts` is off in `renovate.json` so that each fix gets one pull request. Merge those by hand. GitHub does not create alerts for SHA-pinned actions, so an action security fix normally arrives as a weekly Renovate update. Dependency Review still runs on every pull request.

Renovate does not track these, so update them by hand: the Node.js lists in the `ci.yml` matrix, the `debian:bookworm-slim` and `archlinux:latest` images, and the Gitleaks, actionlint, Oxlint, TypeScript, and Codex CLI versions pinned in workflow `env:` values and `run:` scripts.

After you change `renovate.json`, check it with `npx --yes --package renovate renovate-config-validator --strict`. This needs a Node.js version that the current Renovate release supports.

## Link check

`link-check.yml` runs [lychee](https://github.com/lycheeverse/lychee) to find dead links and removed repositories. It does not run on pull requests, so another site's outage never blocks a merge. It does not report a repository that is archived but still online, or one that moved and redirects.

- A broken link fails the run. The run's job summary lists each one.
- Fix or remove the link. For a false positive, add a regex to `exclude` in [`.lychee.toml`](../.lychee.toml) with a comment that gives the reason.
- `.lychee.toml` also sets timeouts and retries, and accepts `429` so that rate limiting does not fail the run.
- Run it before a release: `gh workflow run link-check.yml --ref main`.

## Security alerts monitor
`scripts/security-alerts-monitor.mjs` counts open code scanning alerts on `main` and open Dependabot alerts (medium severity or higher), and all open secret scanning alerts.

- If any count is above 0, it creates or updates one issue marked `<!-- security-alerts-monitor -->`, labeled `type: chore`, `priority: P1`, and `area: cli`, assigned to the repository owner, and tries to pin it. Only an issue created by `github-actions[bot]` counts.
- When every count is 0, it closes that issue with a comment.
- The issue lists counts and Security tab links only, because the repository is public.
- `GITHUB_TOKEN` cannot read secret scanning alerts, so without an extra token that source shows as "not checked". To include it:
  1. In **Settings > Environments**, open `security-monitor` and limit its deployment branches to `main`.
  2. Create a fine-grained token with read access to **Secret scanning alerts**. Save it as `SECURITY_ALERTS_TOKEN` in that environment. Do not save it at repository level, where the workflows of every branch can read it.
- A source that returns 403 or 404 is skipped. If it had open alerts at the last successful check, the issue stays open. Rate limits, other errors, and a run that can read no source fail the workflow without changing issues.

## Branch protection

The `Protect main` ruleset requires a pull request, routes merges through GitHub Merge Queue (`HEADGREEN`, squash merge, up to 5 entries per batch), blocks force pushes and deletion, and enforces native `code_scanning` (CodeQL) and `code_quality` rules alongside these required status checks:

| Required check | Source |
| --- | --- |
| `CI Gate` | `ci.yml` (`pull_request` and `merge_group`) |
| `Dependency Review & Zero-Dep Guard` | `dependency-review.yml` (`pull_request` and `merge_group`) |

Matrix jobs are not required individually. Their check names change whenever the matrix changes, and some do not run on pull requests. `CI Gate` always runs, needs `static-analysis`, `test`, `test-windows`, `test-node20-compat`, `test-node-lts`, `hostile-env`, and `full-e2e`, and fails unless each succeeded. The only skips it accepts are `test-node20-compat`, `test-node-lts`, and `full-e2e` on a pull request or merge group. Add any new `ci.yml` job to the gate's `needs` list and result checks, except the publishing jobs `coverage-report` and `coverage-upload`.

Known gap: `refresh-registry.yml` still expects the six per-matrix check names before it enables auto-merge. The ruleset no longer requires them, so the registry refresh PR is merged by hand.

## Node.js support

`package.json` declares `engines.node >=20.0.0`.

- Pull requests test Node 20, the minimum supported version, and Node 22. Node 20 runs on ubuntu only, which keeps PR runs short.
- `main` adds Node 20 on macOS and Windows, and Node 24 and 26 LTS on ubuntu, macOS, and Windows (`test-node-lts`).
- The release job publishes with Node 26, because npm Trusted Publishing needs npm 11.5.1 or newer.

harness-mgr v3.0.0 will raise the floor to Node 24 ([#300](https://github.com/littledog-inds/harness-mgr/issues/300)). Until then, code must run on Node 20. On Node older than 24, `hm` prints a one-line deprecation notice to `stderr`; set `HM_NO_DEPRECATION=1` to hide it.

## Release pipeline

`release.yml` runs these jobs in order:

1. **Advisory sign-off.** The repository variable `RELEASE_ACK_ADVISORIES_VERSION` must equal the tag's version. Run `npm run release:check -- --check-advisories --check-alerts` first, then `gh variable set RELEASE_ACK_ADVISORIES_VERSION --body "<version>"`.
2. **Windows launchers.** Builds `hm.exe` for x64 and arm64 and smoke-tests the x64 build.
3. **Release.** Checks that the tag matches the commit and `package.json`, runs lint, typecheck, `npm run release:check -- --check-alerts` (with `security-events: read`), and coverage, packs the npm tarball and Windows portable ZIPs with `SHA256SUMS.txt`, smoke-tests the tarball, attests SLSA build provenance, creates the GitHub Release, publishes to npm with `--provenance`, and closes the matching milestone if it has no open issues.
4. **Post-release verify.** Fresh install and upgrade from the previous tag on ubuntu, macOS, and Windows, plus a Windows portable ZIP and WinGet manifest check.
5. **WinGet and Homebrew.** For non-prerelease tags, submits the WinGet manifest PR and updates `littledog-inds/homebrew-tap`. Each is skipped when its token (`WINGET_GITHUB_TOKEN`, `HOMEBREW_TAP_TOKEN`) is not set.

### Release security-alerts gate

`npm run release:check -- --check-alerts` queries three GitHub Security REST endpoints before a release can ship:

- **Code Scanning** (`refs/heads/main`): `medium`, `high`, and `critical` open alerts fail the gate unless acknowledged for the exact release version.
- **Dependabot**: `moderate` (`medium`), `high`, and `critical` open alerts fail the gate unless acknowledged for the exact release version.
- **Secret Scanning**: any open alert (`> 0`) is a hard failure and cannot be bypassed.

Low-only Code Scanning or Dependabot alerts emit a warning without blocking the release. To acknowledge reviewed `medium+` Code Scanning or Dependabot alerts for one specific release version, pass `--allow-alerts-for-version <version>` (or set `RELEASE_ACK_ALERTS_VERSION=<version>` in your local shell) during local preflight, and set the repository variable `RELEASE_ACK_ALERTS_VERSION` (`gh variable set RELEASE_ACK_ALERTS_VERSION --body "<version>"`) for CI; setting the repository variable does not populate your local shell, and the local CLI flag does not apply in CI, so use both when acknowledging the same alert locally and in CI. Because GitHub Actions' `GITHUB_TOKEN` with `security-events: read` can read Code Scanning alerts but receives HTTP 403 (`Resource not accessible by integration`) for Dependabot and Secret Scanning alerts, `release.yml` enforces Code Scanning alerts directly in CI and accepts the CI `GITHUB_TOKEN` 403 warning for Dependabot and Secret Scanning only when the separate version-specific repository variable `RELEASE_VERIFIED_ALERTS_VERSION` matches the release version (`gh variable set RELEASE_VERIFIED_ALERTS_VERSION --body "<version>"`) after running `npm run release:check -- --check-alerts` locally with `gh` authentication.

npm publishing is skipped unless the `NPM_TRUSTED_PUBLISHER` variable is `true` or the `NPM_TOKEN` secret is set.

## Troubleshooting

### Windows coverage fails with "Unexpected end of JSON input"

Node can truncate a V8 coverage JSON file on Windows. `scripts/check-coverage.mjs` retries once, only on Windows, and only when the test summary shows no failed or cancelled tests ([#431](https://github.com/littledog-inds/harness-mgr/issues/431)). If the retry also fails, rerun the job.

### The PTY SIGWINCH smoke test fails

The POSIX test in `test/smoke.test.js` resizes a real pseudo-terminal and waits 3 seconds for the TUI to redraw, so a loaded runner can miss the window. Reproduce with `npm run test:smoke`. If it passes locally, rerun the failed job. If it fails again, treat it as a resize bug.

### CodeQL fails

Open the alert from the PR's **Checks** tab or the repository's **Security** tab. Fix the finding, or dismiss it there with a reason. There is no local npm script for CodeQL.

### Gitleaks fails

- Remove the secret from every commit in the branch, not only the latest one, because the scan covers the whole commit range. Rotate any real credential.
- The scan reads `.gitleaks.toml` and `.gitleaksignore` from the base branch, so an allowlist change takes effect only after it is merged.

### npm publish or install fails around a release

- A publish authentication error with Trusted Publishing: check that the trusted publisher on npmjs.com names this repository and `release.yml`, and that `NPM_TRUSTED_PUBLISHER` is `true`.
- `npm view harness-mgr version` still shows the old version right after a publish: the registry can take a few minutes to propagate. The GitHub Release tarball is available meanwhile.
- Rerunning the release job is safe. It skips assets and npm versions that already match, and fails if they differ.
