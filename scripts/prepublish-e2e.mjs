#!/usr/bin/env node
// Pre-publish E2E for the artifacts users install (#652): npm pack, install.sh, install.ps1, the
// Homebrew formula, and the Windows hm.exe launcher. Each check runs in a throwaway home with spaces
// and Unicode, and forwards metacharacter arguments. No network: the installers clone the checkout
// through a git `insteadOf` rewrite, and the formula installs the packed tarball from a file:// URL.
// Zero runtime dependencies; Node >=20 ESM; shell: false.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createHostileHome } from './lib/hostile-env.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TIMEOUT_MS = 5 * 60 * 1000;
// Arguments the shell or cmd.exe would act on if a layer forwarded them through a shell.
export const METACHAR_ARGS = Object.freeze(['a b', '$(echo pwned)', '&echo pwned', ';echo pwned', "it's", '%path%', '"q"']);
export const CHECKS = Object.freeze(['npm-pack', 'homebrew', 'install-sh', 'install-ps1', 'hm-exe']);
const GITHUB_URL = 'https://github.com/littledog-inds/harness-mgr.git';

/**
 * Run a command without a shell.
 *
 * @param {string} file
 * @param {string[]} args
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv, input?: string }} [options]
 */
export function run(file, args, { cwd = REPO_ROOT, env = process.env, input } = {}) {
  const res = spawnSync(file, args, { cwd, env, input, encoding: 'utf8', shell: false, timeout: TIMEOUT_MS, windowsHide: true });
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '', error: res.error };
}

function expectOk(res, label) {
  assert.equal(res.error, undefined, `${label}: ${res.error?.message}`);
  assert.equal(res.status, 0, `${label} exited ${res.status}\n${res.stdout}\n${res.stderr}`);
  return res.stdout;
}

/**
 * Assert that a launcher forwards every metacharacter argument as one literal argument.
 * `hm <arg>` is an unknown command, so the error text must echo the argument verbatim.
 *
 * @param {string} file Launcher executable under test.
 * @param {string[]} lead Arguments that come before the metacharacter argument.
 * @param {NodeJS.ProcessEnv} env
 * @param {string} label
 */
export function assertForwardsMetacharArgs(file, lead, env, label) {
  for (const arg of METACHAR_ARGS) {
    const res = run(file, [...lead, arg], { env });
    assert.equal(res.error, undefined, `${label} spawn: ${res.error?.message}`);
    assert.equal(res.status, 2, `${label} ${JSON.stringify(arg)} exited ${res.status}\n${res.stderr}`);
    assert.ok(res.stderr.includes(`Unknown command: ${arg}`), `${label} altered ${JSON.stringify(arg)}\n${res.stderr}`);
  }
}

function packedVersion() {
  return JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).version;
}

function npmPackTarball(destDir) {
  const out = expectOk(run('npm', ['pack', '--json', '--pack-destination', destDir], { env: process.env }), 'npm pack');
  const name = JSON.parse(out)[0].filename;
  return path.join(destDir, name);
}

/** Environment that points git at this checkout instead of GitHub. */
function gitRedirectEnv(base) {
  return {
    ...base,
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `url.${pathToFileURL(REPO_ROOT).href}.insteadOf`,
    GIT_CONFIG_VALUE_0: GITHUB_URL,
    GIT_TERMINAL_PROMPT: '0',
  };
}

function checkNpmPack({ work, env }) {
  const tarball = npmPackTarball(work);
  const prefix = path.join(work, 'npm prefix');
  fs.mkdirSync(prefix);
  expectOk(run('npm', ['install', '--prefix', prefix, '--ignore-scripts', '--no-audit', '--no-fund', tarball], { env }), 'npm install');
  const bin = path.join(prefix, 'node_modules', 'harness-mgr', 'bin', 'hm.js');
  const ver = expectOk(run(process.execPath, [bin, '--version'], { env }), 'packed hm --version').trim();
  assert.equal(ver, `hm v${packedVersion()}`);
  assertForwardsMetacharArgs(process.execPath, [bin], env, 'packed hm');
  return `${path.basename(tarball)} installs and reports ${ver}`;
}

function checkHomebrew({ work, env }) {
  const tarball = npmPackTarball(work);
  const sha256 = crypto.createHash('sha256').update(fs.readFileSync(tarball)).digest('hex');
  const formula = path.join(work, 'harness-mgr.rb');
  expectOk(run(process.execPath, ['scripts/generate-homebrew-formula.mjs', '--version', packedVersion(), '--sha256', sha256, '--out', formula], { env }), 'generate formula');
  const ruby = run('ruby', ['-c', formula], { env });
  if (ruby.error) return 'skipped: ruby is not installed';
  expectOk(ruby, 'ruby -c formula');
  const brew = run('brew', ['--version'], { env });
  if (brew.error) return 'formula generated and syntax-checked; skipped brew (not installed)';
  // brew only installs a formula that lives in a tap, and it needs a file:// URL to stay offline.
  const local = fs.readFileSync(formula, 'utf8').replace(/^(\s*url\s+)".*"$/m, `$1"${pathToFileURL(tarball).href}"`);
  const tapDir = path.join(work, 'tap');
  fs.mkdirSync(path.join(tapDir, 'Formula'), { recursive: true });
  fs.writeFileSync(path.join(tapDir, 'Formula', 'harness-mgr.rb'), local);
  const tap = 'hm-local/prepublish';
  const tapRoot = expectOk(run('brew', ['--repository'], { env }), 'brew --repository').trim();
  const tapLink = path.join(tapRoot, 'Library', 'Taps', 'hm-local', 'homebrew-prepublish');
  fs.mkdirSync(path.dirname(tapLink), { recursive: true });
  fs.cpSync(tapDir, tapLink, { recursive: true });
  try {
    expectOk(run('brew', ['install', '--formula', `${tap}/harness-mgr`], { env }), 'brew install');
    expectOk(run('brew', ['test', `${tap}/harness-mgr`], { env }), 'brew test');
    expectOk(run('brew', ['audit', '--formula', `${tap}/harness-mgr`], { env }), 'brew audit');
  } finally {
    run('brew', ['uninstall', '--force', `${tap}/harness-mgr`], { env });
    fs.rmSync(path.dirname(tapLink), { recursive: true, force: true });
  }
  return 'formula passes brew install, test, and audit';
}

function checkInstallSh({ work, home, env }) {
  if (process.platform === 'win32') return 'skipped: POSIX only';
  const installDir = path.join(work, 'install dir');
  const run1 = run('bash', ['scripts/install.sh', '--git', '--yes', '--dir', installDir], { env: gitRedirectEnv(env) });
  expectOk(run1, 'install.sh --git');
  const wrapper = path.join(home, '.local', 'bin', 'hm');
  const ver = expectOk(run(wrapper, ['--version'], { env }), 'installed hm --version').trim();
  assert.equal(ver, `hm v${packedVersion()}`);
  assertForwardsMetacharArgs(wrapper, [], env, 'install.sh wrapper');
  return `install.sh --git installs and reports ${ver}`;
}

function checkInstallPs1({ work, home, env }) {
  if (process.platform !== 'win32') return 'skipped: Windows only';
  const installDir = path.join(work, 'install dir');
  expectOk(run('pwsh', ['-NoProfile', '-File', 'scripts/install.ps1', '-Git', '-Yes', '-InstallDir', installDir], { env: gitRedirectEnv(env) }), 'install.ps1 -Git');
  const shim = path.join(home, '.local', 'bin', 'hm.cmd');
  assert.ok(fs.existsSync(shim), 'install.ps1 wrote no hm.cmd shim');
  const ver = expectOk(run(process.execPath, [path.join(installDir, 'bin', 'hm.js'), '--version'], { env }), 'installed hm --version').trim();
  assert.equal(ver, `hm v${packedVersion()}`);
  assertForwardsMetacharArgs(process.execPath, [path.join(installDir, 'bin', 'hm.js')], env, 'install.ps1 install');
  return `install.ps1 -Git installs and reports ${ver}`;
}

function checkHmExe({ work, env }) {
  if (process.platform !== 'win32') return 'skipped: Windows only';
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  const launcherDir = path.join(work, 'launchers');
  const built = JSON.parse(expectOk(run(process.execPath, ['scripts/build-windows-launcher.mjs', '--arch', arch, '--out-dir', launcherDir, '--json'], { env }), 'build launcher'));
  const exeIn = built.artifacts.find((a) => a.arch === arch).outPath;
  const zipDir = path.join(work, 'zip');
  const zipArgs = ['scripts/build-windows-zip.mjs', '--arch', arch, '--out-dir', zipDir, `--launcher-exe-${arch}`, exeIn, '--json'];
  const zip = JSON.parse(expectOk(run(process.execPath, zipArgs, { env }), 'build zip'));
  const extractDir = path.join(work, 'portable');
  expectOk(run('pwsh', ['-NoProfile', '-Command', 'Expand-Archive -LiteralPath $args[0] -DestinationPath $args[1] -Force', zip.artifacts[0].outPath, extractDir], { env }), 'extract zip');
  const exe = path.join(extractDir, 'hm.exe');
  const ver = expectOk(run(exe, ['--version'], { env }), 'hm.exe --version').trim();
  assert.equal(ver, `hm v${packedVersion()}`);
  // Real command parity: the launcher must print exactly what `node bin/hm.js` prints for `--help`.
  const viaExe = expectOk(run(exe, ['--help'], { env }), 'hm.exe --help');
  const viaNode = expectOk(run(process.execPath, [path.join(extractDir, 'bin', 'hm.js'), '--help'], { env }), 'node hm.js --help');
  assert.equal(viaExe, viaNode, 'hm.exe --help differs from node bin/hm.js --help');
  JSON.parse(expectOk(run(exe, ['status', '--json'], { env }), 'hm.exe status --json'));
  assertForwardsMetacharArgs(exe, [], env, 'hm.exe');
  return `hm.exe forwards commands and ${METACHAR_ARGS.length} metacharacter arguments`;
}

const IMPLS = { 'npm-pack': checkNpmPack, homebrew: checkHomebrew, 'install-sh': checkInstallSh, 'install-ps1': checkInstallPs1, 'hm-exe': checkHmExe };

/**
 * @param {string[]} argv
 * @returns {{ checks: string[], help: boolean, error?: string }}
 */
export function parseArgs(argv) {
  const opts = { checks: [...CHECKS], help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') opts.help = true;
    else if (arg === '--check' || arg.startsWith('--check=')) {
      const value = arg === '--check' ? argv[++i] : arg.slice('--check='.length);
      if (!value || !CHECKS.includes(value)) return { ...opts, error: `Unknown check "${value ?? ''}". Expected one of: ${CHECKS.join(', ')}.` };
      opts.checks = opts.explicit ? [...new Set([...opts.checks, value])] : [value];
      opts.explicit = true;
    } else return { ...opts, error: `Unknown argument "${arg}".` };
  }
  return opts;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.error || opts.help) {
    process.stdout.write(`Usage: node scripts/prepublish-e2e.mjs [--check ${CHECKS.join('|')}]...\n`);
    if (opts.error) process.stderr.write(`${opts.error}\n`);
    return opts.error ? 2 : 0;
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-prepublish-'));
  let failed = 0;
  try {
    for (const name of opts.checks) {
      const work = path.join(root, name);
      fs.mkdirSync(work);
      const { home, env: overrides } = createHostileHome(work);
      const env = { ...process.env, ...overrides };
      try {
        process.stdout.write(`ok   ${name}: ${IMPLS[name]({ work, home, env })}\n`);
      } catch (err) {
        failed++;
        process.stderr.write(`FAIL ${name}: ${err instanceof Error ? err.message : String(err)}\n`);
      }
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
  return failed === 0 ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
