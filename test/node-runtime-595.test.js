// #595: Node.js manager classification, cached Active LTS lookup, Doctor node-eol / node-outdated
// findings, and the manager-aware upgrade fixer.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { rmTemp } from './helpers/rm-temp.js';
import {
  NODE_MANAGERS,
  NODE_MANAGER_UPGRADE_COMMANDS,
  buildNodeReinstallNotice,
  buildNodeRuntimeReport,
  buildNodeUpgradePlan,
  classifyNodeManager,
  evaluateNodeRuntimeStatus,
  formatNodeRuntimeSummary,
  getNodeLtsCachePath,
  getNodeLtsInfo,
  hostProbesAllowed,
  isProgramFilesNode,
  parseNodeDistIndex,
  probeWingetNodePackage,
  readNodeLtsCache,
  refineNodeRuntimeOwner,
  resolveNodeRuntime,
} from '../src/node-runtime.js';
import { collectNodeRuntimeItems } from '../src/doctor/node-runtime.js';
import { validateNodeUpgradeSteps } from '../src/doctor-fix-node.js';
import {
  FIX_TIER_BY_KIND,
  applyDoctorFix,
  getItemFixTier,
  isItemAutoFixable,
  isValidDoctorKind,
  planDoctorFix,
  planDoctorFixes,
} from '../src/doctor-fixers.js';
import { DOCTOR_KIND_META } from '../src/doctor-kinds.js';
import { buildDoctorReport, runDoctorDiagnostics } from '../src/doctor.js';

const IS_WIN = process.platform === 'win32';
const BIN = fileURLToPath(new URL('../bin/hm.js', import.meta.url));
const NOW = Date.parse('2026-12-11T12:00:00Z');
const LTS = { status: 'cached', fetchedAt: '2026-12-11T00:00:00.000Z', activeLts: { version: '26.15.0', major: 26, codename: 'Lithium', date: '2026-12-07' }, latestByMajor: { 22: '22.21.0', 24: '24.12.0', 26: '26.15.0' } };
const INDEX = [
  { version: 'v27.3.0', date: '2026-12-01', lts: false },
  { version: 'v26.15.0', date: '2026-12-07', lts: 'Lithium' },
  { version: 'v26.14.0', date: '2026-11-01', lts: 'Lithium' },
  { version: 'v24.12.0', date: '2026-11-20', lts: 'Krypton' },
  { version: 'v22.21.0', date: '2026-10-01', lts: 'Jod' },
  { version: 'v20.19.6', date: '2026-04-01', lts: 'Iron' },
  { version: 'not-a-version', lts: 'Bad' },
  null,
];

function tmp(t) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-595-')));
  t.after(() => rmTemp(dir));
  return dir;
}
const linux = (p, extra = {}) => classifyNodeManager(p, { platform: 'linux', env: {}, homedir: '/home/u', realpathSync: null, ...extra });
const win = (p, extra = {}) => classifyNodeManager(p, { platform: 'win32', env: {}, homedir: 'C:\\Users\\u', realpathSync: null, existsSync: () => false, ...extra });
const mac = (p, real = null) => classifyNodeManager(p, { platform: 'darwin', env: {}, homedir: '/Users/u', realpathSync: () => real || p });
const jsonResponse = (data) => new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } });
const report = (version, execPath, platform = 'linux', lts = LTS, extra = {}) =>
  buildNodeRuntimeReport({
    nodeVersion: version,
    execPath,
    manager: classifyNodeManager(execPath, { platform, env: {}, homedir: platform === 'win32' ? 'C:\\Users\\alice' : '/home/alice', realpathSync: null, existsSync: () => false, ...extra }),
    lts,
    now: NOW,
    platform,
  });

// ── Classification ─────────────────────────────────────────────────────────

test('#595: classifies version managers on Linux/macOS/WSL paths', () => {
  assert.equal(linux('/home/u/.nvm/versions/node/v20.19.0/bin/node').id, 'nvm');
  assert.equal(linux('/srv/nvm/versions/node/v22.1.0/bin/node', { env: { NVM_DIR: '/srv/nvm' } }).id, 'nvm');
  assert.equal(linux('/home/u/.local/share/fnm/node-versions/v22.11.0/installation/bin/node').id, 'fnm');
  assert.equal(
    linux('/run/user/1000/fnm_multishells/123_456/bin/node', {
      realpathSync: () => '/home/u/.local/share/fnm/node-versions/v24.1.0/installation/bin/node',
    }).id,
    'fnm'
  );
  assert.equal(linux('/home/u/.volta/tools/image/node/24.1.0/bin/node').id, 'volta');
  assert.equal(linux('/home/u/.local/share/mise/installs/node/24.1.0/bin/node').id, 'mise');
  assert.equal(linux('/data/mise/installs/node/24.1.0/bin/node', { env: { MISE_DATA_DIR: '/data/mise' } }).id, 'mise');
  assert.equal(linux('/home/u/.asdf/installs/nodejs/22.11.0/bin/node').id, 'asdf');
  const nvm = linux('/home/u/.nvm/versions/node/v20.19.0/bin/node');
  assert.equal(nvm.perVersionPrefix, true);
  assert.equal(nvm.kind, 'version-manager');
  assert.equal(linux('/home/u/.volta/tools/image/node/24.1.0/bin/node').perVersionPrefix, false);
});

test('#595: classifies Homebrew, MacPorts, snap, Nix, official and distro installs', () => {
  assert.deepEqual(
    [mac('/opt/homebrew/bin/node', '/opt/homebrew/Cellar/node/26.15.0/bin/node')].map((m) => [m.id, m.packageName]),
    [['brew', 'node']]
  );
  const keg = mac('/opt/homebrew/opt/node@22/bin/node', '/opt/homebrew/Cellar/node@22/22.21.0/bin/node');
  assert.deepEqual([keg.id, keg.packageName], ['brew', 'node@22']);
  assert.equal(mac('/usr/local/bin/node', '/usr/local/Cellar/node/26.15.0/bin/node').id, 'brew');
  assert.equal(mac('/usr/local/bin/node').id, 'official');
  assert.equal(mac('/opt/local/bin/node').id, 'port');
  assert.equal(linux('/home/linuxbrew/.linuxbrew/bin/node').id, 'brew');
  assert.equal(linux('/snap/bin/node').id, 'snap');
  assert.equal(linux('/nix/store/abc-nodejs-22.11.0/bin/node').id, 'nix');
  assert.equal(linux('/usr/local/bin/node').id, 'official');
  const apt = linux('/usr/bin/node', { osPkgResolver: { resolve: () => ({ manager: 'apt', packageName: 'nodejs' }) } });
  assert.deepEqual([apt.id, apt.packageName, apt.kind], ['apt', 'nodejs', 'distro']);
  assert.equal(linux('/usr/bin/node', { osPkgResolver: { resolve: () => ({ manager: 'apt', packageName: 'bad name;' }) } }).packageName, null);
  assert.equal(linux('/usr/bin/node').id, 'system');
  assert.equal(linux('/opt/tools/node').id, 'unknown');
});

test('#595: classifies Windows managers, with nvm-windows before the shared Program Files path', () => {
  const pf = 'C:\\Program Files\\nodejs\\node.exe';
  assert.equal(win(pf, { env: { NVM_SYMLINK: 'C:\\Program Files\\nodejs' } }).id, 'nvm-windows');
  assert.equal(win('C:\\Users\\u\\AppData\\Roaming\\nvm\\v22.11.0\\node.exe').id, 'nvm-windows');
  assert.equal(win('D:\\nvm\\v22.11.0\\node.exe', { env: { NVM_HOME: 'D:\\nvm' } }).id, 'nvm-windows');
  assert.equal(win('C:\\Users\\u\\AppData\\Local\\Volta\\tools\\image\\node\\24.1.0\\node.exe').id, 'volta');
  assert.equal(win('C:\\Users\\u\\AppData\\Roaming\\fnm\\node-versions\\v22.11.0\\installation\\node.exe').id, 'fnm');
  assert.equal(win('C:\\Users\\u\\AppData\\Local\\fnm_multishells\\1_2\\node.exe').id, 'fnm');
  assert.equal(win('C:\\Users\\u\\AppData\\Local\\mise\\installs\\node\\24.1.0\\node.exe').id, 'mise');
  const scoop = win('C:\\Users\\u\\scoop\\apps\\nodejs-lts\\current\\node.exe');
  assert.deepEqual([scoop.id, scoop.packageName], ['scoop', 'nodejs-lts']);
  assert.equal(win('C:\\Users\\u\\scoop\\apps\\nodejs\\current\\node.exe').packageName, 'nodejs');
  assert.notEqual(win('C:\\Users\\u\\scoop\\apps\\evil\\current\\node.exe').id, 'scoop');
  assert.equal(win('C:\\ProgramData\\chocolatey\\lib\\nodejs-lts\\tools\\node.exe').packageName, 'nodejs-lts');
  const portable = win('C:\\Users\\u\\AppData\\Local\\Microsoft\\WinGet\\Packages\\OpenJS.NodeJS.LTS_Microsoft.Winget.Source_8wekyb3d8bbwe\\node.exe');
  assert.deepEqual([portable.id, portable.packageName], ['winget', 'OpenJS.NodeJS.LTS']);
  assert.equal(win(pf).id, 'official');
  assert.deepEqual(
    [win(pf, { wingetPackageId: 'OpenJS.NodeJS.LTS' })].map((m) => [m.id, m.packageName]),
    [['winget', 'OpenJS.NodeJS.LTS']]
  );
  assert.equal(win(pf, { wingetPackageId: 'Evil.Package' }).id, 'official');
  const choco = win(pf, { existsSync: (p) => p.toLowerCase() === 'c:\\programdata\\chocolatey\\lib\\nodejs-lts' });
  assert.deepEqual([choco.id, choco.packageName], ['choco', 'nodejs-lts']);
  // POSIX-only prefixes never classify a Windows path.
  assert.equal(win('C:\\opt\\homebrew\\node.exe').id, 'unknown');
  assert.equal(isProgramFilesNode(pf, {}), true);
  assert.equal(isProgramFilesNode('C:\\Tools\\node.exe', {}), false);
});

test('#595: Scoop global scope and a Volta root outside VOLTA_HOME stay guided', () => {
  const g = win('C:\\ProgramData\\scoop\\apps\\nodejs-lts\\current\\node.exe');
  assert.deepEqual([g.id, g.scope], ['scoop', 'global']);
  const gp = buildNodeUpgradePlan(g, { ltsMajor: 26 });
  assert.deepEqual([gp.auto, gp.commands], [false, ['scoop update nodejs-lts --global']]);
  const viaEnv = win('D:\\sg\\apps\\nodejs-lts\\current\\node.exe', { env: { SCOOP_GLOBAL: 'D:\\sg' } });
  assert.equal(viaEnv.scope, 'global');
  assert.equal(buildNodeUpgradePlan(win('C:\\Users\\u\\scoop\\apps\\nodejs-lts\\current\\node.exe')).auto, true);
  const other = linux('/home/u/.volta/tools/image/node/24.1.0/bin/node', { env: { VOLTA_HOME: '/opt/volta' } });
  assert.deepEqual([other.id, other.rootMismatch], ['volta', true]);
  assert.equal(buildNodeUpgradePlan(other).auto, false);
  const own = linux('/opt/volta/tools/image/node/24.1.0/bin/node', { env: { VOLTA_HOME: '/opt/volta' } });
  assert.equal(buildNodeUpgradePlan(own).auto, true);
  assert.equal(buildNodeUpgradePlan(linux('/home/u/.volta/tools/image/node/24.1.0/bin/node')).auto, true);
  // No VOLTA_HOME: the image must sit in the current account's home, where `volta` installs by default.
  const otherAccount = linux('/home/other/.volta/tools/image/node/24.1.0/bin/node', { homedir: '/home/u' });
  assert.deepEqual([otherAccount.rootMismatch, buildNodeUpgradePlan(otherAccount).auto], [true, false]);
  assert.equal(linux('/home/u/.volta/tools/image/node/24.1.0/bin/node', { homedir: '/home/u' }).rootMismatch, undefined);
  // Under the home but not the default root: `volta install` would change ~/.volta, not this copy.
  assert.equal(linux('/home/u/archive/.volta/tools/image/node/24.1.0/bin/node').rootMismatch, true);
  // An unknown home leaves the default root unknown, so the upgrade stays manual.
  assert.equal(linux('/home/u/.volta/tools/image/node/24.1.0/bin/node', { homedir: null }).rootMismatch, true);
  assert.equal(win('C:\\Users\\u\\AppData\\Local\\Volta\\tools\\image\\node\\24.1.0\\node.exe').rootMismatch, undefined);
});

test('#595: fnm and mise upgrades stay manual when the Node.js is outside the root their CLI changes', () => {
  const fnmPath = '/home/u/.local/share/fnm/node-versions/v22.11.0/installation/bin/node';
  const fnmOther = linux(fnmPath, { env: { FNM_DIR: '/opt/fnm' } });
  const fnmPlan = buildNodeUpgradePlan(fnmOther);
  assert.deepEqual([fnmOther.id, fnmOther.rootMismatch, fnmPlan.auto], ['fnm', true, false]);
  assert.deepEqual(fnmPlan.commands, ['fnm install --lts', 'fnm default lts-latest']);
  assert.match(fnmPlan.notes[0], /FNM_DIR/);
  assert.equal(linux(fnmPath, { env: { FNM_DIR: '/home/u/.local/share/fnm' } }).rootMismatch, undefined);
  assert.equal(linux(fnmPath, { homedir: '/home/alice' }).rootMismatch, true);
  assert.equal(linux(fnmPath, { homedir: '/home/u' }).rootMismatch, undefined);
  assert.equal(linux('/xdg/fnm/node-versions/v22.11.0/installation/bin/node', { homedir: '/home/u', env: { XDG_DATA_HOME: '/xdg' } }).rootMismatch, undefined);
  const shell = linux('/run/user/1000/fnm_multishells/1_2/bin/node', { homedir: '/home/u', realpathSync: () => fnmPath });
  assert.equal(shell.rootMismatch, undefined);

  const misePath = '/home/u/.local/share/mise/installs/node/24.1.0/bin/node';
  const miseOther = linux(misePath, { env: { MISE_DATA_DIR: '/data/mise' } });
  assert.deepEqual([miseOther.rootMismatch, buildNodeUpgradePlan(miseOther).auto], [true, false]);
  assert.match(buildNodeUpgradePlan(miseOther).notes[0], /MISE_DATA_DIR/);
  assert.equal(buildNodeUpgradePlan(linux('/data/mise/installs/node/24.1.0/bin/node', { env: { MISE_DATA_DIR: '/data/mise' } })).auto, true);
  assert.equal(linux(misePath, { homedir: '/home/alice' }).rootMismatch, true);
  assert.equal(linux('/home/u/old/mise/installs/node/24.1.0/bin/node').rootMismatch, true);
  assert.equal(linux('/home/u/old/.fnm/node-versions/v22.11.0/installation/bin/node').rootMismatch, true);
  assert.equal(linux('/home/u/.fnm/node-versions/v22.11.0/installation/bin/node').rootMismatch, undefined);
  // fnm uses the first default root that exists: with the data dir present, a legacy ~/.fnm copy is another install.
  const legacy = linux('/home/u/.fnm/node-versions/v22.11.0/installation/bin/node', { existsSync: (p) => p === '/home/u/.local/share/fnm' });
  assert.equal(legacy.rootMismatch, true);
  assert.equal(win('C:\\Users\\u\\AppData\\Roaming\\fnm\\node-versions\\v22.11.0\\installation\\node.exe').rootMismatch, undefined);
  assert.equal(win('C:\\Users\\u\\AppData\\Local\\mise\\installs\\node\\24.1.0\\node.exe').rootMismatch, undefined);
});

test('#595: brew guided commands use the owning prefix, and rpm-only systems get no dnf command', () => {
  const m = mac('/opt/homebrew/bin/node', '/opt/homebrew/Cellar/node/26.15.0/bin/node');
  const plan = buildNodeUpgradePlan(m, { ltsMajor: 26 });
  assert.deepEqual(plan.commands, [
    '/opt/homebrew/bin/brew install node@26',
    '/opt/homebrew/bin/brew unlink node',
    '/opt/homebrew/bin/brew link --overwrite --force node@26',
  ]);
  assert.ok(plan.notes.some((n) => n.includes('/opt/homebrew/opt/node@26/bin')));
  const rpm = buildNodeUpgradePlan({ id: 'rpm', packageName: 'nodejs' });
  assert.deepEqual(rpm.commands, []);
  assert.ok(buildNodeUpgradePlan({ id: 'apt' }).notes.some((n) => /NodeSource .*keep it/.test(n)));
});

test('#595: sandbox sessions and disabled host discovery skip host probes', async (t) => {
  assert.equal(hostProbesAllowed({}), true);
  assert.equal(hostProbesAllowed({ HM_SANDBOX_ROOT: '/tmp/sb' }), false);
  assert.equal(hostProbesAllowed({ HM_DISABLE_HOST_DISCOVERY: '1' }), false);
  const rt = await resolveNodeRuntime({
    nodeVersion: '22.11.0',
    execPath: 'C:\\Program Files\\nodejs\\node.exe',
    platform: 'win32',
    env: { HM_SANDBOX_ROOT: tmp(t) },
    realpathSync: null,
    existsSync: () => false,
    cacheDir: tmp(t),
    offline: true,
    now: NOW,
  });
  assert.equal(rt.manager.id, 'official');
});

test('#595: invalid exec paths classify as unknown without throwing', () => {
  for (const bad of ['', '   ', null, undefined, 42, '/usr/bin/node\0x']) {
    assert.equal(classifyNodeManager(/** @type {any} */ (bad), { platform: 'linux', realpathSync: null }).id, 'unknown');
  }
  assert.equal(linux('/usr/bin/node', { realpathSync: () => { throw new Error('ENOENT'); } }).id, 'system');
});

test('#595: winget probe parses `winget list` output and never uses a shell', async () => {
  const calls = [];
  const runCapture = async (cmd, args, o) => {
    calls.push({ cmd, args, o });
    return { ok: args.includes('OpenJS.NodeJS'), stdout: 'Name     Id             Version\nNode.js  OpenJS.NodeJS  27.0.0\n' };
  };
  assert.equal(await probeWingetNodePackage({ runCapture }), 'OpenJS.NodeJS');
  assert.deepEqual(calls.map((c) => c.args[2]), ['OpenJS.NodeJS.LTS', 'OpenJS.NodeJS']);
  assert.ok(calls.every((c) => c.o.shell === undefined && c.args.includes('--disable-interactivity')));
  assert.ok(calls.every((c) => !c.args.some((a) => /accept/.test(a))), 'never accepts WinGet agreements');
  assert.equal(await probeWingetNodePackage({ runCapture: async () => ({ ok: true, stdout: 'No installed package found' }) }), null);
});

// ── Upgrade plans ──────────────────────────────────────────────────────────

test('#595: auto upgrade plans run only the owning manager', () => {
  const expected = {
    winget: ['winget upgrade --id OpenJS.NodeJS.LTS -e'],
    scoop: ['scoop update nodejs-lts'],
    brew: ['/opt/homebrew/bin/brew upgrade node@26'],
    volta: ['volta install node@lts'],
    fnm: ['fnm install --lts', 'fnm default lts-latest'],
    mise: ['mise use -g node@lts'],
  };
  const ltsPackages = { winget: 'OpenJS.NodeJS.LTS', scoop: 'nodejs-lts', brew: 'node@26' };
  for (const [id, cmds] of Object.entries(expected)) {
    const plan = buildNodeUpgradePlan({ id, packageName: ltsPackages[id] || null, brewPrefix: '/opt/homebrew' }, { ltsMajor: 26 });
    assert.equal(plan.auto, true, id);
    assert.deepEqual(plan.commands, cmds, id);
    if (id !== 'brew') assert.ok(plan.steps.every((s) => s.cmd === NODE_MANAGER_UPGRADE_COMMANDS[id]), id);
    assert.equal(validateNodeUpgradeSteps(id, plan.steps).ok, true, id);
  }
});

test('#595: Current-line packages get a guided switch to the LTS package, never an unattended upgrade', () => {
  const scoop = buildNodeUpgradePlan({ id: 'scoop', packageName: 'nodejs' }, { ltsMajor: 26 });
  assert.deepEqual([scoop.auto, scoop.commands], [false, ['scoop uninstall nodejs', 'scoop install nodejs-lts']]);
  const winget = buildNodeUpgradePlan({ id: 'winget', packageName: 'OpenJS.NodeJS' }, { ltsMajor: 26 });
  assert.deepEqual([winget.auto, winget.commands], [false, ['winget uninstall --id OpenJS.NodeJS -e', 'winget install --id OpenJS.NodeJS.LTS -e']]);
  const brew = buildNodeUpgradePlan({ id: 'brew', packageName: 'node' }, { ltsMajor: 26 });
  assert.deepEqual([brew.auto, brew.commands[0]], [false, 'brew install node@26']);
  assert.match(brew.notes[0], /tracks the Current release line/);
  // Unknown package names stay guided too.
  assert.equal(buildNodeUpgradePlan({ id: 'scoop', packageName: null }).auto, false);
  assert.equal(buildNodeUpgradePlan({ id: 'winget', packageName: null }).auto, false);
  // Without a known LTS target an EOL keg is never "upgraded" within its own major.
  const noTarget = buildNodeUpgradePlan({ id: 'brew', packageName: 'node@20' }, { ltsMajor: null });
  assert.deepEqual([noTarget.auto, noTarget.commands], [false, []]);
  const lowKeg = buildNodeUpgradePlan({ id: 'brew', packageName: 'node@24' }, { ltsMajor: 26 });
  assert.equal(lowKeg.auto, false);
  // A keg outside a trusted Homebrew prefix is never run through whichever `brew` PATH names.
  const untrusted = buildNodeUpgradePlan({ id: 'brew', packageName: 'node@26' }, { ltsMajor: 26 });
  assert.deepEqual([untrusted.auto, untrusted.commands], [false, ['brew upgrade node@26']]);
  const choco = buildNodeUpgradePlan({ id: 'choco', packageName: 'nodejs' });
  assert.deepEqual(choco.commands, ['choco uninstall nodejs -y', 'choco install nodejs-lts -y']);
  // Without a known LTS major no command carries a placeholder.
  for (const id of ['asdf', 'snap', 'port', 'nix', 'brew']) {
    const plan = buildNodeUpgradePlan({ id, packageName: null }, { ltsMajor: null });
    assert.ok(plan.commands.every((c) => !/[<>]/.test(c)), `${id}: ${plan.commands.join(' | ')}`);
  }
  assert.deepEqual(buildNodeUpgradePlan({ id: 'asdf' }, { ltsMajor: null }).commands, []);
});

test('#595: an unknown Active LTS is never replaced by the minimum supported major', () => {
  const keg = buildNodeRuntimeReport({
    nodeVersion: '22.11.0',
    execPath: '/opt/homebrew/opt/node@22/bin/node',
    manager: { ...mac('/opt/homebrew/opt/node@22/bin/node', '/opt/homebrew/Cellar/node@22/22.11.0/bin/node') },
    lts: null,
    now: NOW,
    platform: 'darwin',
  });
  assert.equal(keg.upgrade.auto, false);
  assert.deepEqual(keg.upgrade.commands, []);
  assert.equal(keg.manager.brewPrefix, '/opt/homebrew');
});

test('#595: version managers never get another manager\'s install command', () => {
  const others = /\b(?:brew|winget|scoop|choco|apt-get|dnf|pacman|snap)\b/;
  for (const id of Object.keys(NODE_MANAGERS).filter((k) => NODE_MANAGERS[k].kind === 'version-manager')) {
    for (const platform of ['linux', 'darwin', 'win32']) {
      const plan = buildNodeUpgradePlan({ id }, { ltsMajor: 26, ltsVersion: '26.15.0', platform });
      assert.ok(plan.commands.length > 0, `${id} has commands`);
      assert.ok(plan.commands.every((c) => !others.test(c)), `${id}/${platform}: ${plan.commands.join(' | ')}`);
    }
  }
});

test('#595: guided plans give exact commands (nvm, nvm-windows, asdf, choco, keg-only brew, distro)', () => {
  const nvm = buildNodeUpgradePlan({ id: 'nvm' }, { ltsMajor: 26 });
  assert.equal(nvm.auto, false);
  assert.deepEqual(nvm.commands, ['nvm install --lts --reinstall-packages-from=current', "nvm alias default 'lts/*'"]);
  assert.deepEqual(buildNodeUpgradePlan({ id: 'nvm-windows' }).commands, ['nvm install lts', 'nvm use lts']);
  // `asdf set` stores its argument verbatim, so both commands name the exact Active LTS release.
  assert.deepEqual(buildNodeUpgradePlan({ id: 'asdf' }, { ltsMajor: 26, ltsVersion: '26.15.0' }).commands, [
    'asdf install nodejs 26.15.0',
    'asdf set --home nodejs 26.15.0',
  ]);
  assert.deepEqual(buildNodeUpgradePlan({ id: 'asdf' }, { ltsMajor: 26 }).commands, []);
  assert.deepEqual(buildNodeUpgradePlan({ id: 'choco', packageName: 'nodejs-lts' }).commands, ['choco upgrade nodejs-lts -y']);
  const keg = buildNodeUpgradePlan({ id: 'brew', packageName: 'node@22' }, { ltsMajor: 26 });
  assert.equal(keg.auto, false);
  assert.equal(keg.commands[0], 'brew install node@26');
  assert.equal(buildNodeUpgradePlan({ id: 'brew', packageName: 'node@26' }, { ltsMajor: 26 }).commands[0], 'brew upgrade node@26');
  assert.deepEqual(buildNodeUpgradePlan({ id: 'apt', packageName: 'nodejs' }).commands, ['sudo apt-get install --only-upgrade nodejs']);
  assert.equal(buildNodeUpgradePlan({ id: 'official' }, { platform: 'darwin' }).auto, false);
  assert.equal(buildNodeUpgradePlan({ id: 'unknown' }).commands.length, 0);
});

test('#595: step validation refuses a different manager, shell metacharacters, and empty plans', () => {
  assert.equal(validateNodeUpgradeSteps('fnm', [{ cmd: 'brew', args: ['install', 'node'], label: 'x' }]).ok, false);
  assert.equal(validateNodeUpgradeSteps('fnm', [{ cmd: 'fnm', args: ['install', '--lts; rm -rf ~'], label: 'x' }]).ok, false);
  assert.equal(validateNodeUpgradeSteps('fnm', [{ cmd: 'fnm', args: ['install', '$(id)'], label: 'x' }]).ok, false);
  assert.equal(validateNodeUpgradeSteps('fnm', []).ok, false);
  assert.equal(validateNodeUpgradeSteps('nvm', [{ cmd: 'nvm', args: ['install'], label: 'x' }]).ok, false);
  assert.equal(validateNodeUpgradeSteps('__proto__', [{ cmd: 'x', args: [], label: 'x' }]).ok, false);
  // Same manager, different plain arguments: refused, whatever the label says.
  assert.equal(validateNodeUpgradeSteps('volta', [{ cmd: 'volta', args: ['install', 'node@18'], label: 'volta install node@lts' }]).ok, false);
  assert.equal(validateNodeUpgradeSteps('fnm', [{ cmd: 'fnm', args: ['uninstall', '--lts'] }, { cmd: 'fnm', args: ['default', 'lts-latest'] }]).ok, false);
  assert.equal(validateNodeUpgradeSteps('fnm', [{ cmd: 'fnm', args: ['install', '--lts'] }]).ok, false);
  assert.equal(validateNodeUpgradeSteps('brew', [{ cmd: 'brew', args: ['upgrade', 'node@26'] }]).ok, false);
  assert.equal(validateNodeUpgradeSteps('brew', [{ cmd: '/tmp/x/bin/brew', args: ['upgrade', 'node@26'] }]).ok, false);
  assert.equal(validateNodeUpgradeSteps('brew', [{ cmd: '/opt/homebrew/bin/brew', args: ['uninstall', 'node@26'] }]).ok, false);
  assert.equal(validateNodeUpgradeSteps('brew', [{ cmd: '/opt/homebrew/bin/brew', args: ['upgrade', 'node@26'] }]).ok, true);
});

test('#595: per-version prefix managers get a global-package reinstall notice', () => {
  const pkgs = ['@openai/codex', 'bad; rm -rf /', '@openai/codex', 'opencode-ai'];
  for (const id of ['nvm', 'nvm-windows', 'fnm', 'mise', 'asdf']) {
    const n = buildNodeReinstallNotice({ id }, { npmPackages: pkgs });
    assert.ok(n, id);
    assert.deepEqual(n.packages, ['harness-mgr', '@openai/codex', 'opencode-ai'], id);
    assert.equal(n.command, 'npm install -g harness-mgr @openai/codex opencode-ai');
    assert.match(n.notice, /reinstall harness-mgr and npm-installed harnesses/);
  }
  const volta = buildNodeReinstallNotice({ id: 'volta' }, { npmPackages: pkgs });
  assert.equal(volta.command, 'volta install harness-mgr @openai/codex opencode-ai');
  assert.match(volta.notice, /Volta pins each global tool/);
  assert.equal(buildNodeReinstallNotice({ id: 'volta' }, { includeHarnessMgr: false }), null);
  for (const id of ['brew', 'winget', 'scoop', 'official', 'unknown', 'nope']) {
    assert.equal(buildNodeReinstallNotice({ id }, { npmPackages: pkgs }), null, id);
  }
  assert.deepEqual(buildNodeReinstallNotice({ id: 'fnm' }, { includeHarnessMgr: false, npmPackages: ['@x/y'] }).packages, ['@x/y']);
  assert.equal(buildNodeReinstallNotice({ id: 'fnm' }, { includeHarnessMgr: false }).command, '');
});

// ── LTS metadata, cache, offline, timeout ──────────────────────────────────

test('#595: parses the release index into Active LTS + newest patch per major', () => {
  const parsed = parseNodeDistIndex(INDEX);
  assert.deepEqual(parsed.activeLts, { version: '26.15.0', major: 26, codename: 'Lithium', date: '2026-12-07' });
  assert.equal(parsed.latestByMajor['27'], '27.3.0');
  assert.equal(parsed.latestByMajor['26'], '26.15.0');
  assert.equal(parseNodeDistIndex({ not: 'array' }), null);
  assert.equal(parseNodeDistIndex([]), null);
  assert.equal(parseNodeDistIndex([{ version: 'v26.1.0', lts: '<script>' }]).activeLts.codename, null);
});

test('#595: LTS lookup fetches once, caches 0600 under the cache dir, then serves the cache', async (t) => {
  const dir = tmp(t);
  let calls = 0;
  const fetchFn = async (url) => {
    calls++;
    assert.equal(String(url), 'https://nodejs.org/dist/index.json');
    return jsonResponse(INDEX);
  };
  const first = await getNodeLtsInfo({ cacheDir: dir, fetchFn, offline: false, env: {}, now: NOW });
  assert.equal(first.status, 'fresh');
  assert.equal(first.activeLts.version, '26.15.0');
  const file = getNodeLtsCachePath(dir);
  assert.equal(file, path.join(dir, 'node-lts.json'));
  if (!IS_WIN) assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const second = await getNodeLtsInfo({ cacheDir: dir, fetchFn, offline: false, env: {}, now: NOW + 60_000 });
  assert.equal(second.status, 'cached');
  assert.equal(calls, 1);
  // Past the 24 h TTL it fetches again; `force` also bypasses the cache.
  await getNodeLtsInfo({ cacheDir: dir, fetchFn, offline: false, env: {}, now: NOW + 25 * 3600_000 });
  await getNodeLtsInfo({ cacheDir: dir, fetchFn, offline: false, env: {}, now: NOW + 25 * 3600_000, force: true });
  assert.equal(calls, 3);
});

test('#595: offline mode never fetches and falls back to the cache', async (t) => {
  const dir = tmp(t);
  const fetchFn = async () => {
    throw new Error('network must not be used offline');
  };
  const none = await getNodeLtsInfo({ cacheDir: dir, fetchFn, offline: true, now: NOW });
  assert.equal(none.status, 'unavailable');
  assert.equal(none.offline, true);
  const viaEnv = await getNodeLtsInfo({ cacheDir: dir, fetchFn, env: { HM_OFFLINE: '1' }, now: NOW });
  assert.equal(viaEnv.status, 'unavailable');
  await getNodeLtsInfo({ cacheDir: dir, fetchFn: async () => jsonResponse(INDEX), offline: false, env: {}, now: NOW });
  const stale = await getNodeLtsInfo({ cacheDir: dir, fetchFn, offline: true, now: NOW + 48 * 3600_000 });
  assert.equal(stale.status, 'offline');
  assert.equal(stale.activeLts.version, '26.15.0');
});

test('#595: a failed or slow fetch keeps the stale cache and honors the timeout', async (t) => {
  const dir = tmp(t);
  await getNodeLtsInfo({ cacheDir: dir, fetchFn: async () => jsonResponse(INDEX), offline: false, env: {}, now: NOW });
  const failed = await getNodeLtsInfo({
    cacheDir: dir,
    fetchFn: async () => new Response('nope', { status: 503 }),
    offline: false,
    env: {},
    now: NOW + 48 * 3600_000,
  });
  assert.equal(failed.status, 'stale');
  assert.equal(failed.activeLts.version, '26.15.0');
  const hang = (_url, init) =>
    new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))));
  const started = Date.now();
  const slow = await getNodeLtsInfo({ cacheDir: tmp(t), fetchFn: hang, offline: false, env: {}, timeoutMs: 150, now: NOW });
  assert.equal(slow.status, 'unavailable');
  assert.ok(Date.now() - started < 5000, 'timeout bounds the request');
});

test('#595: cache honors HM_CACHE_DIR, skipCacheWrite, and rejects corrupt or symlinked files', async (t) => {
  const dir = tmp(t);
  const prev = process.env.HM_CACHE_DIR;
  process.env.HM_CACHE_DIR = dir;
  t.after(() => {
    if (prev === undefined) delete process.env.HM_CACHE_DIR;
    else process.env.HM_CACHE_DIR = prev;
  });
  assert.equal(getNodeLtsCachePath(), path.join(dir, 'node-lts.json'));
  await getNodeLtsInfo({ fetchFn: async () => jsonResponse(INDEX), offline: false, env: {}, now: NOW, skipCacheWrite: true });
  assert.equal(fs.existsSync(path.join(dir, 'node-lts.json')), false);
  fs.writeFileSync(path.join(dir, 'node-lts.json'), '{not json');
  assert.equal(readNodeLtsCache(), null);
  fs.writeFileSync(path.join(dir, 'node-lts.json'), JSON.stringify({ schemaVersion: 1, fetchedAt: 'x' }));
  assert.equal(readNodeLtsCache(), null);
  if (!IS_WIN) {
    const target = path.join(dir, 'real.json');
    fs.writeFileSync(target, JSON.stringify({ schemaVersion: 1, fetchedAt: new Date(NOW).toISOString(), activeLts: { version: '26.15.0' } }));
    fs.rmSync(path.join(dir, 'node-lts.json'));
    fs.symlinkSync(target, path.join(dir, 'node-lts.json'));
    assert.equal(readNodeLtsCache(), null);
  }
});

// ── Status evaluation ──────────────────────────────────────────────────────

test('#595: EOL, approaching-EOL, outdated and current status', () => {
  const s = (v, now = NOW) => evaluateNodeRuntimeStatus({ nodeVersion: v, lts: LTS, now });
  assert.equal(s('20.19.0').status, 'eol');
  assert.equal(s('14.21.3').status, 'eol');
  const v22 = s('22.11.0');
  assert.deepEqual([v22.status, v22.belowNextMin, v22.eolDate], ['approaching-eol', true, '2027-04-30']);
  assert.equal(s('24.1.0').status, 'outdated');
  assert.equal(s('26.14.0').status, 'outdated');
  assert.equal(s('26.15.0').status, 'current');
  assert.equal(s('27.3.0').status, 'current');
  assert.equal(s('24.12.0', Date.parse('2028-01-15T00:00:00Z')).status, 'approaching-eol');
  assert.equal(evaluateNodeRuntimeStatus({ nodeVersion: '26.15.0', lts: null, now: NOW }).status, 'unknown');
  assert.equal(evaluateNodeRuntimeStatus({ nodeVersion: 'garbage' }).status, 'unknown');
  assert.match(formatNodeRuntimeSummary(report('22.11.0', '/home/u/.nvm/versions/node/v22.11.0/bin/node')), /^v22\.11\.0 · nvm · EOL 2027-04-30 · Active LTS v26\.15\.0$/);
  assert.equal(formatNodeRuntimeSummary(null), 'unknown');
});

// ── Doctor findings and fixer ──────────────────────────────────────────────

function diagnose(nodeRuntime, harnesses = []) {
  return runDoctorDiagnostics({
    harnesses,
    configFiles: [],
    pathEnv: '',
    pathExt: '',
    env: {},
    platform: 'linux',
    homeDir: '/home/alice',
    cwd: null,
    nodeRuntime,
    pinnedSkillOverrides: [],
  });
}
const NPM_CODEX = { id: 'codex', name: 'Codex', installed: true, packageManager: 'npm', packageName: '@openai/codex' };

test('#595: Doctor kinds are registered with ranks, categories and tiers', () => {
  for (const kind of ['node-eol', 'node-outdated']) {
    assert.ok(DOCTOR_KIND_META[kind], kind);
    assert.equal(FIX_TIER_BY_KIND[kind], 'confirm-with-diff');
    assert.equal(isValidDoctorKind(kind), true);
  }
});

test('#595: no runtime report means no Node.js findings (network-free default)', () => {
  const diag = diagnose(null);
  assert.equal(diag.items.some((i) => String(i.kind).startsWith('node-')), false);
  assert.equal('nodeRuntime' in diag, false);
});

test('#595: nvm on EOL Node 20 is a guided node-eol warning with a reinstall notice', async () => {
  const diag = diagnose(report('20.19.0', '/home/alice/.nvm/versions/node/v20.19.0/bin/node'), [NPM_CODEX]);
  const it = diag.items.find((i) => i.kind === 'node-eol');
  assert.ok(it);
  assert.equal(it.severity, 'warn');
  assert.equal(it.fixTier, 'manual-guided');
  assert.equal(isItemAutoFixable(it), false);
  assert.match(it.detail, /reached end-of-life on 2026-04-30/);
  assert.match(it.detail, /harness-mgr v3\.0\.0 will require Node\.js >= 24\.0\.0/);
  assert.match(it.detail, /npm install -g harness-mgr @openai\/codex/);
  assert.equal(diag.nodeRuntime.manager.id, 'nvm');
  const plan = await planDoctorFix(it);
  assert.equal(plan.status, 'skipped');
  assert.ok(plan.remediationSteps.includes('Run `nvm install --lts --reinstall-packages-from=current`.'));
  assert.ok(plan.remediationSteps.some((s) => s.includes('npm install -g harness-mgr @openai/codex')));
  const all = await planDoctorFixes(diag);
  const skipped = all.skipped.find((p) => p.kind === 'node-eol');
  assert.ok(skipped.remediationSteps.some((s) => s.includes('nvm alias default')));
  assert.equal(all.planned.some((p) => p.kind === 'node-eol'), false);
});

test('#595: fnm on Node 22 plans the fnm upgrade (Tier 2) and applies it with shell-free steps', async () => {
  const diag = diagnose(report('22.11.0', '/home/alice/.local/share/fnm/node-versions/v22.11.0/installation/bin/node'), [NPM_CODEX]);
  const it = diag.items.find((i) => i.kind === 'node-eol');
  assert.equal(it.fixTier, 'confirm-with-diff');
  assert.equal(it.title, 'Node.js v22.11.0 reaches end-of-life on 2027-04-30');
  const plan = await planDoctorFix(it);
  assert.equal(plan.status, 'planned');
  assert.ok(plan.previewLines.includes('Command: fnm install --lts'));
  assert.ok(plan.previewLines.some((l) => l.includes('npm install -g harness-mgr @openai/codex')));
  const ran = [];
  const res = await applyDoctorFix(plan, { offline: false, runCommand: async (cmd, args) => (ran.push([cmd, ...args]), { ok: true }) });
  assert.equal(res.status, 'applied');
  assert.equal(res.needsRerun, true);
  assert.deepEqual(ran, [['fnm', 'install', '--lts'], ['fnm', 'default', 'lts-latest']]);
  assert.match(res.message, /npm install -g harness-mgr @openai\/codex/);

  const stopped = await applyDoctorFix(plan, { offline: false, runCommand: async () => ({ ok: false, code: 3 }) });
  assert.equal(stopped.status, 'failed');
  assert.match(stopped.error, /fnm install --lts/);
});

test('#595: the Node.js fix refuses offline mode, tampered steps and sandbox sessions', async (t) => {
  const it = collectNodeRuntimeItems(report('24.1.0', '/home/alice/.volta/tools/image/node/24.1.0/bin/node'))[0];
  assert.equal(it.kind, 'node-outdated');
  assert.equal(it.severity, 'info');
  assert.equal(getItemFixTier(it), 'confirm-with-diff');
  const plan = await planDoctorFix(it);
  let ran = 0;
  const runCommand = async () => (ran++, { ok: true });
  const offline = await applyDoctorFix(plan, { offline: true, runCommand });
  assert.equal(offline.status, 'failed');
  assert.equal(offline.offline, true);
  const tampered = await applyDoctorFix({ ...plan, upgradeSteps: [{ cmd: 'brew', args: ['install', 'node'], label: 'brew install node' }] }, { offline: false, runCommand });
  assert.equal(tampered.status, 'failed');
  const prev = process.env.HM_SANDBOX_ROOT;
  process.env.HM_SANDBOX_ROOT = tmp(t);
  try {
    const sandboxed = await applyDoctorFix(plan, { offline: false, runCommand });
    assert.equal(sandboxed.status, 'failed');
    assert.match(sandboxed.error, /sandbox/i);
  } finally {
    if (prev === undefined) delete process.env.HM_SANDBOX_ROOT;
    else process.env.HM_SANDBOX_ROOT = prev;
  }
  assert.equal(ran, 0);
});

test('#595: current Node.js yields no item; harness-mgr is left out when hm is not an npm install', () => {
  assert.deepEqual(collectNodeRuntimeItems(report('26.15.0', '/home/alice/.nvm/versions/node/v26.15.0/bin/node')), []);
  assert.deepEqual(collectNodeRuntimeItems(null), []);
  const [it] = collectNodeRuntimeItems(report('22.11.0', '/home/alice/.nvm/versions/node/v22.11.0/bin/node'), {
    harnesses: [NPM_CODEX],
    hmInstallType: 'release',
  });
  assert.deepEqual(it.nodeRuntime.reinstall.packages, ['@openai/codex']);
  assert.match(it.detail, /npm install -g @openai\/codex/);
  const local = { id: 'pi', installed: true, packageManager: 'npm', packageName: '@x/pi', source: 'local npm (@x/pi)', localPackageManager: 'npm' };
  const [it2] = collectNodeRuntimeItems(report('22.11.0', '/home/alice/.nvm/versions/node/v22.11.0/bin/node'), { harnesses: [NPM_CODEX, local] });
  assert.deepEqual(it2.nodeRuntime.reinstall.packages, ['harness-mgr', '@openai/codex']);
});

test('#595: refineNodeRuntimeOwner upgrades a `system` report with the distro owner', () => {
  const base = report('20.19.0', '/usr/bin/node');
  assert.equal(base.manager.id, 'system');
  const refined = refineNodeRuntimeOwner(base, { platform: 'linux', osPkgResolver: { resolve: () => ({ manager: 'dnf', packageName: 'nodejs' }) } });
  assert.deepEqual([refined.manager.id, refined.upgrade.commands], ['dnf', ['sudo dnf upgrade nodejs']]);
  assert.equal(refineNodeRuntimeOwner(base, {}), base);
  const nvm = report('20.19.0', '/home/alice/.nvm/versions/node/v20.19.0/bin/node');
  assert.equal(refineNodeRuntimeOwner(nvm, { osPkgResolver: { resolve: () => ({ manager: 'apt' }) } }), nvm);
});

test('#595: redacted report and Tier 3 steps never leak the home directory owner', async () => {
  const diag = diagnose(report('20.19.0', '/home/alice/.nvm/versions/node/v20.19.0/bin/node'), [NPM_CODEX]);
  const md = buildDoctorReport({ homeDir: '/home/alice', diagnostics: diag, harnesses: [] });
  assert.match(md, /Node\.js v20\.19\.0 is end-of-life/);
  assert.equal(md.includes('alice'), false);
  const plan = await planDoctorFix(diag.items.find((i) => i.kind === 'node-eol'), { homeDir: '/home/alice' });
  assert.equal(plan.remediationSteps.join('\n').includes('alice'), false);
});

test('#595: resolveNodeRuntime combines classification, EOL status and cached LTS', async (t) => {
  const dir = tmp(t);
  const rt = await resolveNodeRuntime({
    nodeVersion: '22.11.0',
    execPath: 'C:\\Program Files\\nodejs\\node.exe',
    platform: 'win32',
    env: {},
    realpathSync: null,
    existsSync: () => false,
    cacheDir: dir,
    offline: false,
    fetchFn: async () => jsonResponse(INDEX),
    runCapture: async (_cmd, args) => ({ ok: true, stdout: args.includes('OpenJS.NodeJS.LTS') ? 'Node.js OpenJS.NodeJS.LTS 22.11.0' : '' }),
    now: NOW,
  });
  assert.equal(rt.manager.id, 'winget');
  assert.equal(rt.status, 'approaching-eol');
  assert.equal(rt.lts.activeVersion, '26.15.0');
  assert.deepEqual(rt.upgrade.commands, ['winget upgrade --id OpenJS.NodeJS.LTS -e']);
  // Offline: no winget probe, no fetch.
  const off = await resolveNodeRuntime({
    nodeVersion: '22.11.0',
    execPath: 'C:\\Program Files\\nodejs\\node.exe',
    platform: 'win32',
    env: {},
    realpathSync: null,
    existsSync: () => false,
    cacheDir: tmp(t),
    offline: true,
    runCapture: async () => {
      throw new Error('probe must not run offline');
    },
    now: NOW,
  });
  assert.equal(off.manager.id, 'official');
  assert.equal(off.lts.status, 'unavailable');
  const nvmWin = await resolveNodeRuntime({
    nodeVersion: '22.11.0',
    execPath: 'C:\\Program Files\\nodejs\\node.exe',
    platform: 'win32',
    env: { NVM_SYMLINK: 'C:\\Program Files\\nodejs' },
    realpathSync: null,
    existsSync: () => false,
    cacheDir: tmp(t),
    offline: false,
    fetchFn: async () => jsonResponse(INDEX),
    runCapture: async () => {
      throw new Error('a known owner needs no WinGet probe');
    },
    now: NOW,
  });
  assert.equal(nvmWin.manager.id, 'nvm-windows');
});

test('#595: resolveNodeRuntime passes the OS package owner through for a distro node', async (t) => {
  const rt = await resolveNodeRuntime({
    nodeVersion: '20.19.0',
    execPath: '/usr/bin/node',
    platform: 'linux',
    env: {},
    realpathSync: null,
    cacheDir: tmp(t),
    offline: true,
    osPkgResolver: { resolve: () => ({ manager: 'apt', packageName: 'nodejs' }) },
    now: NOW,
  });
  assert.deepEqual([rt.manager.id, rt.upgrade.commands], ['apt', ['sudo apt-get install --only-upgrade nodejs']]);
});

// ── CLI integration ────────────────────────────────────────────────────────

function cliEnv(t) {
  const root = tmp(t);
  const cacheDir = path.join(root, 'cache');
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(
    path.join(cacheDir, 'node-lts.json'),
    JSON.stringify({ schemaVersion: 1, fetchedAt: new Date().toISOString(), activeLts: LTS.activeLts, latestByMajor: LTS.latestByMajor })
  );
  return {
    ...process.env,
    HOME: root,
    USERPROFILE: root,
    HM_CONFIG_DIR: path.join(root, 'config'),
    HM_CACHE_DIR: cacheDir,
    XDG_CONFIG_HOME: path.join(root, '.config'),
    XDG_CACHE_HOME: path.join(root, '.cache'),
    HM_OFFLINE: '1',
    NO_COLOR: '1',
    HM_NO_DEPRECATION: '1',
  };
}

test('#595: `hm doctor --json` reports the Node.js runtime from the offline cache', (t) => {
  const env = cliEnv(t);
  const res = spawnSync(process.execPath, [BIN, 'doctor', '--json'], { env, encoding: 'utf8', timeout: 120_000 });
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  assert.equal(out.nodeRuntime.version, process.versions.node);
  assert.equal(out.nodeRuntime.lts.activeVersion, '26.15.0');
  assert.equal(out.nodeRuntime.lts.status, 'cached');
  assert.ok(typeof out.nodeRuntime.manager.id === 'string');
  const nodeItems = out.items.filter((i) => i.kind === 'node-eol' || i.kind === 'node-outdated');
  assert.ok(nodeItems.length <= 1);
  for (const i of nodeItems) assert.ok(Array.isArray(i.nodeUpgrade.commands));
});

/** A stale cache plus a preload that serves a newer release index through `globalThis.fetch` (no real network). */
function staleCacheEnv(t) {
  const env = cliEnv(t);
  const root = path.dirname(env.HM_CACHE_DIR);
  const cacheFile = path.join(env.HM_CACHE_DIR, 'node-lts.json');
  fs.writeFileSync(
    cacheFile,
    JSON.stringify({ schemaVersion: 1, fetchedAt: '2020-01-01T00:00:00.000Z', activeLts: LTS.activeLts, latestByMajor: LTS.latestByMajor })
  );
  const preload = path.join(root, 'fetch-stub.mjs');
  const index = [{ version: 'v99.1.0', date: '2026-12-10', lts: 'Future' }, ...INDEX];
  fs.writeFileSync(
    preload,
    `const body = ${JSON.stringify(JSON.stringify(index))};\n` +
      "globalThis.fetch = async (url) => {\n" +
      "  if (String(url) === 'https://nodejs.org/dist/index.json') return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });\n" +
      "  throw new Error('network disabled in test');\n" +
      '};\n'
  );
  const clean = { ...env, NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` };
  for (const k of ['HM_OFFLINE', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) delete clean[k];
  return { env: clean, cacheFile };
}

test('#595: `hm doctor --fix node-eol --dry-run` reads a fresh release index but never rewrites the cache', (t) => {
  const { env, cacheFile } = staleCacheEnv(t);
  const before = fs.readFileSync(cacheFile, 'utf8');
  const res = spawnSync(process.execPath, [BIN, 'doctor', '--fix', 'node-eol', '--dry-run', '--json'], { env, encoding: 'utf8', timeout: 120_000 });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(fs.readFileSync(cacheFile, 'utf8'), before, 'dry run must not refresh node-lts.json');
  assert.match(res.stdout, /node-eol|node-outdated/, 'the fetched v99 LTS makes every running Node.js behind');
  const live = spawnSync(process.execPath, [BIN, 'doctor', '--json'], { env, encoding: 'utf8', timeout: 120_000 });
  assert.equal(live.status, 0, live.stderr);
  assert.equal(JSON.parse(live.stdout).nodeRuntime.lts.activeVersion, '99.1.0');
  assert.match(fs.readFileSync(cacheFile, 'utf8'), /"99\.1\.0"/, 'a normal run refreshes the stale cache');
});

test('#595: `hm status --json` includes the Node.js runtime report', (t) => {
  const env = cliEnv(t);
  const res = spawnSync(process.execPath, [BIN, 'status', '--json', '--no-desktop'], { env, encoding: 'utf8', timeout: 120_000 });
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  assert.equal(out.nodeRuntime.version, process.versions.node);
  assert.equal(out.nodeRuntime.lts.activeVersion, '26.15.0');
  const util = out.utilities.find((u) => u.id === 'util-node');
  if (util?.version) {
    assert.ok(util.nodeRuntime, 'the async utility scan attaches Node.js runtime facts');
    assert.equal(util.latestVersion, '26.15.0');
  }
});

test('#595: the TUI merge keeps the Node.js runtime report', async () => {
  const { mergeDoctorDiagnostics } = await import('../src/doctor-worker.js');
  const rt = report('26.15.0', '/home/u/.nvm/versions/node/v26.15.0/bin/node');
  const merged = mergeDoctorDiagnostics({ items: [] }, { items: [], nodeRuntime: rt });
  assert.equal(merged.nodeRuntime, rt);
  assert.equal('nodeRuntime' in mergeDoctorDiagnostics({ items: [] }, { items: [] }), false);
});
