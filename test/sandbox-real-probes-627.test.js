// Confined real probes (#627): with `HM_SANDBOX_PROBES=1` next to `HM_SANDBOX_ROOT`, the binary,
// npm-global, language-server and doctor-fixer probes run for real, but only inside the root.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { getSandboxProbeGuard } from '../src/sandbox-probes.js';
import { rmTemp } from './helpers/rm-temp.js';

const IS_WIN = process.platform === 'win32';
const src = (rel) => JSON.stringify(new URL(`../src/${rel}`, import.meta.url).href);

// One child process runs the whole lifecycle, so module-level HOME and process.env.PATH are the
// sandbox's from the start.
const CHILD_SCRIPT = `
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
const { buildDiscoverCatalog, isCommandOnExecPath } = await import(${src('discover.js')});
const { scanLsps } = await import(${src('ecosystem/lsps.js')});
const { checkEcosystemHealth } = await import(${src('doctor/ecosystem-health.js')});
const { planDoctorFix, applyDoctorFix } = await import(${src('doctor-fixers.js')});
const fx = JSON.parse(process.argv.at(-1));
const installed = (id) => Boolean(buildDiscoverCatalog({}, {}).find((e) => e.id === id)?.alreadyInstalled);
const lsps = () => scanLsps({ homeDir: process.env.HOME, useVersionCache: false });
const lsp = (id) => lsps().find((l) => l.id === id) || null;
const offPath = () => checkEcosystemHealth({ lsps: lsps() }).items.filter((i) => i.kind === 'lsp-off-path');
const out = {};
out.detect = {
  rg: installed('util-ripgrep'),
  ccusage: installed('util-ccusage'),
  tokenade: installed('util-tokenade'),
  astGrep: installed('util-ast-grep'),
  repomix: installed('util-repomix'),
  ruff: lsp('lsp-ruff'),
  pyright: lsp('lsp-pyright'),
};
const run = spawnSync(fx.ruffBin, ['--version'], { shell: false, encoding: 'utf8', timeout: 10000 });
out.verify = { onExecPath: isCommandOnExecPath('ruff'), stdout: String(run.stdout || '').trim() };
// Move the binary off the sandbox PATH, into a directory the LSP scan still searches.
fs.mkdirSync(fx.offPathDir, { recursive: true });
fs.renameSync(fx.ruffBin, path.join(fx.offPathDir, 'ruff'));
const items = offPath();
out.diagnose = { onExecPath: isCommandOnExecPath('ruff'), items: items.map((i) => ({ key: i.key, addPathDir: i.addPathDir })) };
const ruffItem = items.find((i) => i.key === 'lsp-off-path:lsp-ruff');
const plan = ruffItem ? await planDoctorFix(ruffItem) : null;
const applied = plan ? await applyDoctorFix(plan) : null;
out.fix = {
  planStatus: plan?.status || null,
  status: applied?.status || null,
  error: applied?.error || null,
  onExecPath: isCommandOnExecPath('ruff'),
  ruffInPath: lsp('lsp-ruff')?.inPath ?? null,
  remaining: offPath().map((i) => i.key),
};
const direct = { kind: 'lsp-off-path', key: 'direct', status: 'planned', addPathDir: fx.offPathDir, targetPath: fx.offPathDir };
out.direct = await applyDoctorFix(direct);
out.escape = await applyDoctorFix({ ...direct, addPathDir: fx.outsideDir, targetPath: fx.outsideDir });
fs.rmSync(path.join(fx.offPathDir, 'ruff'));
out.cleanup = { onExecPath: isCommandOnExecPath('ruff'), ruff: lsp('lsp-ruff') };
process.stdout.write(JSON.stringify(out));
`;

// The PATH fixer refuses /tmp, /var/tmp and /dev/shm on POSIX, so a sandbox there (Linux CI's
// os.tmpdir()) cannot exercise it. Use the home directory off Windows, where tmpdir is user-owned.
function tempDir(t, prefix) {
  const base = IS_WIN ? os.tmpdir() : os.homedir();
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(base, `.${prefix}`)));
  t.after(() => rmTemp(dir));
  return dir;
}

function plantBin(dir, name, body = 'exit 0') {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o700 });
  return file;
}

function plantNpmPkg(base, name) {
  const dir = path.join(base, 'lib', 'node_modules', ...name.split('/'));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0' }), { mode: 0o600 });
}

/** Every file under `dir` with its size and mtime, to prove a run left it alone. */
function snapshotTree(dir) {
  const out = {};
  for (const ent of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) {
    const full = path.join(ent.parentPath ?? ent.path, ent.name);
    const st = fs.lstatSync(full);
    out[path.relative(dir, full)] = `${st.size}:${st.mtimeMs}`;
  }
  return out;
}

function makeFixture(t) {
  const root = tempDir(t, 'hm-627-root-');
  const outside = tempDir(t, 'hm-627-outside-');
  const home = path.join(root, 'home');
  const bin = path.join(root, 'bin');
  const ruffBin = plantBin(bin, 'ruff', 'echo fake-ruff 0.0.1');
  plantBin(bin, 'rg');
  plantNpmPkg(path.join(home, '.npm-global'), 'ccusage');
  // Decoys outside the root: on PATH, as a global prefix, and behind links planted inside it.
  plantBin(outside, 'ruff', 'echo host-ruff');
  plantBin(outside, 'ast-grep');
  plantBin(outside, 'repomix');
  plantBin(outside, 'pyright-langserver');
  plantNpmPkg(outside, '@tokenade/cli');
  fs.symlinkSync(path.join(outside, 'repomix'), path.join(bin, 'repomix'));
  fs.mkdirSync(path.join(home, '.cargo', 'bin'), { recursive: true });
  fs.symlinkSync(path.join(outside, 'pyright-langserver'), path.join(home, '.cargo', 'bin', 'pyright-langserver'));
  const env = {
    HM_SANDBOX_ROOT: root,
    HM_SANDBOX_PROBES: '1',
    HOME: home,
    SHELL: '/bin/bash',
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    HM_CONFIG_DIR: path.join(home, '.config', 'harness-mgr'),
    HM_CACHE_DIR: path.join(home, '.cache', 'harness-mgr'),
    HM_BACKUP_DIR: path.join(home, '.config', 'harness-mgr', 'backups'),
    HM_NO_WELCOME: '1',
    npm_config_prefix: outside,
    // The outside directory comes first, so its binaries would win if the probes searched it.
    PATH: [outside, bin].join(':'),
  };
  return { root, outside, home, bin, ruffBin, env };
}

function runChild(env, fx) {
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', CHILD_SCRIPT, '--', JSON.stringify(fx)], {
    env,
    cwd: env.HOME,
    shell: false,
    timeout: 60_000,
    encoding: 'utf8',
  });
  assert.equal(res.error, undefined, `child failed to run: ${res.error?.message}`);
  assert.equal(res.status, 0, `child exited ${res.status} (${res.signal}): ${res.stderr}`);
  return JSON.parse(res.stdout);
}

const posixQuote = (s) => `'${s.replace(/'/g, `'\\''`)}'`;

test(
  '#627: a fake binary in the sandbox is detected, verified, diagnosed off PATH, fixed and cleaned up',
  { skip: IS_WIN && 'PATH fixes edit the Windows registry, which no sandbox confines', timeout: 90_000 },
  (t) => {
    const { root, outside, home, bin, ruffBin, env } = makeFixture(t);
    const outsideBefore = snapshotTree(outside);
    const offPathDir = path.join(home, '.local', 'bin');
    const out = runChild(env, { ruffBin, offPathDir, outsideDir: outside });

    assert.deepEqual(
      { rg: out.detect.rg, ccusage: out.detect.ccusage },
      { rg: true, ccusage: true },
      'the binary and the npm package inside the root are found'
    );
    assert.deepEqual(
      { tokenade: out.detect.tokenade, astGrep: out.detect.astGrep, repomix: out.detect.repomix, pyright: out.detect.pyright },
      { tokenade: false, astGrep: false, repomix: false, pyright: null },
      'nothing outside the root is found: PATH entry, npm prefix, or a link out of the root'
    );
    assert.equal(out.detect.ruff?.path, ruffBin);
    assert.equal(out.detect.ruff?.inPath, true);

    assert.deepEqual(out.verify, { onExecPath: true, stdout: 'fake-ruff 0.0.1' });

    assert.equal(out.diagnose.onExecPath, false);
    assert.deepEqual(out.diagnose.items, [{ key: 'lsp-off-path:lsp-ruff', addPathDir: offPathDir }]);

    assert.equal(out.fix.planStatus, 'planned');
    assert.equal(out.fix.status, 'applied', `fix failed: ${out.fix.error}`);
    assert.equal(out.fix.onExecPath, true);
    assert.equal(out.fix.ruffInPath, true);
    assert.deepEqual(out.fix.remaining, []);
    const profile = fs.readFileSync(path.join(home, '.bashrc'), 'utf8');
    assert.match(profile, new RegExp(`export PATH=${posixQuote(offPathDir).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:"\\$PATH"`));
    assert.equal(profile.split(posixQuote(offPathDir)).length - 1, 1, 'the second PATH fix did not append the directory again');

    assert.equal(out.direct.status, 'applied', 'a second PATH fix for the same directory is a no-op');
    assert.equal(out.escape.status, 'failed');
    assert.match(out.escape.error, /outside the sandbox root/);
    assert.doesNotMatch(profile, new RegExp(outside.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

    assert.deepEqual(out.cleanup, { onExecPath: false, ruff: null });
    assert.deepEqual(snapshotTree(outside), outsideBefore, 'the outside directory was not touched');
    assert.ok(fs.existsSync(bin) && fs.existsSync(root));
  }
);

test('#627: without HM_SANDBOX_PROBES a sandbox keeps host probes and host-reaching fixes off', { skip: IS_WIN, timeout: 60_000 }, (t) => {
  const { home, ruffBin, outside, env } = makeFixture(t);
  delete env.HM_SANDBOX_PROBES;
  const out = runChild(env, { ruffBin, offPathDir: path.join(home, '.local', 'bin'), outsideDir: outside });
  assert.equal(out.detect.rg, false);
  assert.equal(out.detect.ccusage, false);
  assert.equal(out.fix.status, 'failed');
  assert.equal(out.fix.error, 'Disabled in a sandbox session.');
  assert.equal(out.direct.error, 'Disabled in a sandbox session.');
  assert.equal(fs.existsSync(path.join(home, '.bashrc')), false);
});

test('#627: a PATH fix is refused when HOME is outside the sandbox root', { skip: IS_WIN, timeout: 60_000 }, (t) => {
  const { home, ruffBin, outside, env } = makeFixture(t);
  const hostHome = tempDir(t, 'hm-627-host-home-');
  // The LSP scan still searches the sandbox home; only the fixer's HOME leaves the root.
  const out = runChild({ ...env, HOME: hostHome }, { ruffBin, offPathDir: path.join(home, '.local', 'bin'), outsideDir: outside });
  assert.equal(out.fix.status, null, 'no off-PATH item: the scan only searched the outside HOME');
  assert.equal(out.direct.status, 'failed');
  assert.match(out.direct.error, /outside the sandbox root/);
  assert.deepEqual(fs.readdirSync(hostHome).filter((n) => n !== '.config' && n !== '.cache'), []);
  assert.equal(fs.existsSync(path.join(hostHome, '.bashrc')), false);
});

test('#627: a PATH fix is refused when the config directory is outside the sandbox root', { skip: IS_WIN, timeout: 60_000 }, (t) => {
  const { home, ruffBin, outside, env } = makeFixture(t);
  const hostConfig = tempDir(t, 'hm-627-host-config-');
  const out = runChild({ ...env, HM_CONFIG_DIR: hostConfig }, { ruffBin, offPathDir: path.join(home, '.local', 'bin'), outsideDir: outside });
  assert.equal(out.fix.status, 'failed');
  assert.match(out.fix.error, /outside the sandbox root/);
  assert.equal(fs.existsSync(path.join(home, '.bashrc')), false);
  assert.deepEqual(fs.readdirSync(hostConfig), []);
});

test('#627: getSandboxProbeGuard needs both variables and an absolute, existing root', (t) => {
  const root = tempDir(t, 'hm-627-guard-');
  assert.equal(getSandboxProbeGuard({ HM_SANDBOX_ROOT: root }), null);
  assert.equal(getSandboxProbeGuard({ HM_SANDBOX_PROBES: '1' }), null);
  assert.equal(getSandboxProbeGuard({ HM_SANDBOX_ROOT: 'relative/dir', HM_SANDBOX_PROBES: '1' }), null);
  assert.equal(getSandboxProbeGuard({ HM_SANDBOX_ROOT: path.join(root, 'missing'), HM_SANDBOX_PROBES: '1' }), null);
  assert.equal(getSandboxProbeGuard({ HM_SANDBOX_ROOT: path.parse(root).root, HM_SANDBOX_PROBES: '1' }), null);
  assert.ok(getSandboxProbeGuard({ HM_SANDBOX_ROOT: root, HM_SANDBOX_PROBES: '1' }));
});

test('#627: the guard confines paths by real location, including paths that do not exist yet', (t) => {
  const root = tempDir(t, 'hm-627-contain-');
  const outside = tempDir(t, 'hm-627-contain-out-');
  const guard = getSandboxProbeGuard({ HM_SANDBOX_ROOT: root, HM_SANDBOX_PROBES: '1' });
  fs.mkdirSync(path.join(root, 'bin'));
  assert.equal(guard.contains(root), true);
  assert.equal(guard.contains(path.join(root, 'bin')), true);
  assert.equal(guard.contains(path.join(root, 'not', 'yet', 'here')), true);
  assert.equal(guard.contains(outside), false);
  assert.equal(guard.contains(path.join(root, '..', path.basename(outside))), false);
  assert.equal(guard.contains('relative/bin'), false);
  assert.equal(guard.contains(''), false);
  assert.equal(guard.contains(null), false);
  assert.equal(guard.contains(`${root}${path.sep}a\0b`), false);
  if (IS_WIN) return;
  fs.symlinkSync(outside, path.join(root, 'escape'));
  assert.equal(guard.contains(path.join(root, 'escape')), false, 'a link out of the root');
  assert.equal(guard.contains(path.join(root, 'escape', 'later.txt')), false, 'a new file behind a link out of the root');
  fs.symlinkSync(path.join(root, 'bin'), path.join(outside, 'in'));
  assert.equal(guard.contains(path.join(outside, 'in')), false, 'a path written outside the root');
});
