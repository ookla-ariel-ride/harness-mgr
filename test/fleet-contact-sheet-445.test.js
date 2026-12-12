import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  FLEET_BUNDLE_SCHEMA,
  FLEET_JOURNEY,
  compareFleet,
  diffScreens,
  formatDiffMarkdown,
  formatFleetHelp,
  highlightedSvg,
  parseBaselineBundle,
  parseFleetArgs,
  redactAnsiFrame,
  redactState,
  renderContactSheet,
} from '../scripts/lib/fleet-core.mjs';
import { buildSandboxEnv, spawnOwnedHeadlessServer } from '../scripts/smoke-remote.mjs';
import { createSandboxFixture } from '../scripts/lib/smoke-remote-core.mjs';
import { callRemote, resolveRemoteTarget } from '../src/remote/client.js';
import { loadBaseline, main, reserveOutputDir, runFleet, publishPng, startDocker, startUrl, stopOwned, writeFleetOutput, assertWslExited, dirGuard, publishExclusive, readBounded, withoutTokenVars, makeDirPrivate } from '../scripts/fleet-contact-sheet.mjs';

const VIEWPORT = { cols: 80, rows: 24 };
const homePath = ['', 'Users', 'fixtureperson', 'secret-project'].join('/');

const screen = (ansi, state = {}) => ({ ansi, state: { activeTab: 'installed', ...state } });
const bundleOf = (targets, journey = [{ id: 'installed', title: 'Installed', keys: ['1'] }]) => ({
  schema: FLEET_BUNDLE_SCHEMA,
  appVersion: '1.0.0',
  createdAt: '2026-01-01T00:00:00.000Z',
  viewport: VIEWPORT,
  journey,
  targets: targets.map(([label, screens, error = null]) => ({ label, kind: 'local', os: 'test', error, screens })),
});
const kinds = (res) => new Set(res.diffs.map((d) => d.kind));
const tmpDir = (t) => {
  // Windows only writes the output inside the user profile, which a hostile CI profile keeps apart from the temp directory.
  const parent = process.platform === 'win32' ? os.homedir() : os.tmpdir();
  const dir = fs.mkdtempSync(path.join(parent, 'hm-fleet-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('parseFleetArgs accepts every target kind, repeated and combined', () => {
  const cli = parseFleetArgs([
    '--local',
    '--wsl', '--distro', 'Ubuntu',
    '--url', 'mac=https://host.example:4000/?a=b', '--token-env', 'MAC_TOKEN',
    '--url', 'http://127.0.0.1:4001',
    '--docker', 'linux=box.1', '--docker-hm', '/hm/bin/hm.js',
    '--docker', 'other',
    '--viewport', '100x30', '--baseline', 'old', '--out', 'new', '--png', '--fail-on-diff', '--json',
  ]);
  assert.equal(cli.error, null);
  assert.deepEqual(cli.targets.map((t) => t.label), ['local', 'wsl', 'mac', 'url-2', 'linux', 'docker-other']);
  assert.equal(cli.targets[1].distro, 'Ubuntu');
  assert.equal(cli.targets[2].url, 'https://host.example:4000/?a=b');
  assert.equal(cli.targets[2].tokenEnv, 'MAC_TOKEN');
  assert.equal(cli.targets[3].tokenEnv, 'HM_REMOTE_TOKEN');
  assert.equal(cli.targets[4].hmPath, '/hm/bin/hm.js');
  assert.equal(cli.targets[5].hmPath, 'hm');
  assert.deepEqual(cli.viewport, { cols: 100, rows: 30 });
  assert.deepEqual([cli.baseline, cli.outDir, cli.png, cli.failOnDiff, cli.json], ['old', 'new', true, true, true]);
  assert.deepEqual(parseFleetArgs([]).targets.map((t) => t.kind), ['local']);
});

test('parseFleetArgs rejects bad input', () => {
  for (const argv of [
    ['--nope'],
    ['--url'],
    ['--url', 'ftp://x'],
    ['--url', 'not a url'],
    ['--docker', '-rm'],
    ['--docker', 'a;b'],
    ['--docker', '../x=name'],
    ['--distro', 'Ubuntu'],
    ['--token-env', 'X'],
    ['--docker-hm', 'hm'],
    ['--local', '--local'],
    ['--viewport', '10x10'],
  ]) {
    assert.ok(parseFleetArgs(argv).error, argv.join(' '));
  }
});

test('journey is navigation-only and help text lists every target flag', () => {
  const allowed = new Set(['escape', '1', '2', '3', '4', '?', 'P', ':']);
  assert.ok(FLEET_JOURNEY.every((s) => s.keys.every((k) => allowed.has(k))));
  assert.equal(new Set(FLEET_JOURNEY.map((s) => s.id)).size, FLEET_JOURNEY.length);
  for (const flag of ['--local', '--wsl', '--url', '--docker', '--baseline']) assert.ok(formatFleetHelp().includes(flag));
});

test('redaction removes home paths, extra tokens, and machine identifiers', () => {
  const ansi = redactAnsiFrame(`\x1b[31mred\x1b[0m\npath ${homePath}\nhost my-build-box`, { extraTokens: ['my-build-box'] });
  assert.ok(ansi.startsWith('\x1b[31mred\x1b[0m'), 'clean lines keep their colors');
  assert.ok(!ansi.includes('fixtureperson') && !ansi.includes('my-build-box'));
  const state = redactState({ pid: 12, environmentId: 'guid', nested: [{ note: homePath }] });
  assert.equal(state.pid, undefined);
  assert.equal(state.environmentId, undefined);
  assert.ok(!JSON.stringify(state).includes('fixtureperson'));
});

test('diffScreens reports badge, action, item, truncation, and glyph drift', () => {
  const ref = screen('name ✓ ok\nlong description here\n[u] update  [q] quit', {
    visibleTabs: [{ id: 'installed' }, { id: 'doctor' }],
    visibleItems: [{ id: 'jq', health: 'managed' }, { id: 'gh', health: 'ok' }],
  });
  const other = screen('name ? ok\nlong descrip…\n[q] quit', {
    visibleTabs: [{ id: 'installed' }],
    visibleItems: [{ id: 'jq', health: 'outdated' }],
  });
  const res = diffScreens(ref, other, VIEWPORT);
  for (const kind of ['badge', 'action', 'items', 'truncation', 'glyph', 'text']) assert.ok(kinds(res).has(kind), kind);
  assert.deepEqual(res.rows, [0, 1, 2]);
  assert.ok(res.changedCells > 0);
});

test('diffScreens separates color-only drift and ignores volatile values', () => {
  assert.deepEqual([...kinds(diffScreens(screen('\x1b[31mx\x1b[0m'), screen('\x1b[32mx\x1b[0m')))], ['style']);
  assert.deepEqual(
    diffScreens(screen('scanned 10:01:02 · PID 41 ⠋'), screen('scanned 11:59:59 · PID 97 ⠙')).diffs,
    []
  );
});

test('compareFleet diffs across targets and against a baseline by label', () => {
  const now = bundleOf([
    ['a', { installed: screen('one') }],
    ['b', { installed: screen('two') }],
    ['c', {}, 'unreachable'],
  ]);
  const baseline = bundleOf([['a', { installed: screen('old') }]]);
  const report = compareFleet(now, baseline);
  assert.deepEqual(report.crossTarget.map((d) => [d.reference, d.target]), [['a', 'b']]);
  assert.deepEqual(report.baseline.map((d) => d.target), ['a']);
  assert.deepEqual(report.missingBaseline, [{ step: 'installed', target: 'b' }]);
  assert.equal(report.total, 2);
  assert.match(formatDiffMarkdown(now, report), /c \(local\): failed: ` unreachable `[\s\S]*Changes since baseline/);
  assert.equal(compareFleet(now).baseline.length, 0);
});

test('contact sheet is self-contained, escaped, side by side, and shows the baseline', () => {
  const now = bundleOf([
    ['a', { installed: screen('<script>alert(1)</script>') }],
    ['b', { installed: screen('plain') }],
    ['c', {}, '<img src=x>'],
  ]);
  const baseline = bundleOf([['a', { installed: screen('before') }]]);
  const html = renderContactSheet(now, compareFleet(now, baseline), baseline);
  assert.ok(!/<script|<img/i.test(html));
  assert.ok(!/(src|href)=["']https?:/i.test(html));
  assert.match(html, /default-src 'none'/);
  assert.equal(html.match(/<figure>/g).length, 3);
  assert.match(html, /Baseline v1\.0\.0/);
  assert.match(html, /Changed since baseline/);
  assert.match(html, /Differs from a/);
  assert.match(highlightedSvg('x\ny', VIEWPORT, [1]), /y="30"[^>]*fill="#f5a623"/);
});

test('baseline bundles are validated and re-redacted', (t) => {
  assert.throws(() => parseBaselineBundle('nope'), /not valid JSON/);
  assert.throws(() => parseBaselineBundle('{"targets":[]}'), /hm-fleet-bundle/);
  const dir = tmpDir(t);
  fs.writeFileSync(path.join(dir, 'bundle.json'), JSON.stringify(bundleOf([['a', { installed: screen(homePath) }]])));
  const loaded = loadBaseline(dir);
  assert.ok(!loaded.targets[0].screens.installed.ansi.includes('fixtureperson'));
});

function fakeStarter(log, { failOnKey = null } = {}) {
  let seq = 0;
  return async (spec) => ({
    secrets: ['hunter2-session-token'],
    call: async (method, params = {}) => {
      if (method === 'key') {
        if (spec.label === failOnKey) throw new Error(`boom at ${homePath}`);
        log.push(`${spec.label}:${params.key}`);
        seq++;
      }
      if (method === 'record') return { input: { generation: seq, inFlight: 0 }, frame: { textEntry: false } };
      if (method === 'never') {
      }
      if (method === 'info') return { appVersion: '9.9.9', environment: { osFamily: 'TestOS', arch: 'x64' } };
      if (method === 'wait') return { matched: true };
      if (method === 'state') return { activeTab: 'installed', pid: 4, ...VIEWPORT };
      if (method === 'screen') {
        if (spec.label === 'slow') await new Promise((r) => setTimeout(r, 30));
        log.push(`${spec.label}:captured`);
        return { text: `token hunter2-session-token`, ...VIEWPORT };
      }
      return {};
    },
    close: async () => log.push(`${spec.label}:closed`),
  });
}

test('runFleet sends the identical journey to all targets in lockstep and redacts captures', async () => {
  const log = [];
  const journey = [
    { id: 's1', title: 'one', keys: ['1'] },
    { id: 's2', title: 'two', keys: ['2'] },
  ];
  const bundle = await runFleet({
    targets: [{ kind: 'x', label: 'fast' }, { kind: 'x', label: 'slow' }],
    viewport: VIEWPORT,
    journey,
    starters: { x: fakeStarter(log) },
  });
  assert.ok(log.indexOf('slow:captured') < log.indexOf('fast:2'), 'step 2 waits for every capture of step 1');
  assert.deepEqual(log.slice(-2).sort(), ['fast:closed', 'slow:closed']);
  for (const target of bundle.targets) {
    assert.deepEqual(Object.keys(target.screens), ['s1', 's2']);
    assert.equal(target.os, 'TestOS x64');
  }
  assert.ok(!JSON.stringify(bundle).includes('hunter2'));
});

test('runFleet isolates a failing target and still closes it', async () => {
  const log = [];
  const bundle = await runFleet({
    targets: [{ kind: 'x', label: 'good' }, { kind: 'x', label: 'bad' }],
    viewport: VIEWPORT,
    journey: [{ id: 's1', title: 'one', keys: ['1'] }],
    starters: { x: fakeStarter(log, { failOnKey: 'bad' }) },
  });
  const [good, bad] = bundle.targets;
  assert.equal(good.error, null);
  assert.match(bad.error, /boom/);
  assert.ok(!bad.error.includes('fixtureperson'));
  assert.ok(log.includes('bad:closed'));
});

test('writeFleetOutput writes state, ansi, svg, and the sheet with private modes', async (t) => {
  const dir = path.join(tmpDir(t), 'out');
  const bundle = bundleOf([['a', { installed: screen('hi') }]]);
  await writeFleetOutput(dir, bundle, compareFleet(bundle));
  const files = ['index.html', 'bundle.json', 'diff-report.json', 'diff-report.md', 'a/installed.state.json', 'a/installed.ansi', 'a/installed.svg'];
  for (const file of files) {
    const stat = fs.statSync(path.join(dir, file));
    if (process.platform !== 'win32') assert.equal(stat.mode & 0o777, 0o600, file);
  }
  assert.equal(compareFleet(bundle, loadBaseline(dir)).total, 0, 'an output directory is a usable baseline');
});

test('docker target drives hm through docker exec and removes its sandbox', async () => {
  const calls = [];
  const exec = async (args, opts = {}) => {
    calls.push({ args, input: opts.input });
    const ok = (stdout) => ({ status: 0, stdout, stderr: '' });
    if (args.includes('mktemp')) return ok('/tmp/hm-fleet.Ab12Cd\n');
    if (args.includes('spawn')) return ok(JSON.stringify({ session: { pid: 77, token: 'tok' } }));
    if (args.includes('wait')) return { status: 1, stdout: '{"matched":false}', stderr: '' };
    if (args.includes('sh')) return ok('');
    return ok('{"ok":true}');
  };
  const session = await startDocker({ container: 'box', hmPath: '/hm/bin/hm.js' }, { viewport: VIEWPORT, exec });
  assert.deepEqual(await session.call('wait', { idle: true, timeoutMs: 1000 }), { matched: false });
  await session.call('key', { key: '?' });
  await session.call('screen', { ansi: true });
  await session.close();
  const flat = calls.map((c) => c.args.join(' '));
  assert.ok(flat.some((c) => c.includes('node /hm/bin/hm.js remote spawn --full --cols 80 --rows 24 --json')));
  assert.ok(flat.some((c) => c.includes('-e HOME=/tmp/hm-fleet.Ab12Cd')));
  assert.ok(flat.some((c) => c.includes('-e HM_REMOTE_URL= -e HM_REMOTE_TOKEN= ')));
  assert.ok(flat.some((c) => c.endsWith('remote --pid 77 key ? --json')));
  assert.ok(flat.some((c) => c.endsWith('remote --pid 77 screen --ansi --json')));
  assert.ok(flat.some((c) => c.endsWith('remote --pid 77 quit --json')));
  assert.equal(flat.at(-1), 'exec box rm -rf -- /tmp/hm-fleet.Ab12Cd');
});

test('docker target refuses an unexpected sandbox path and cleans up a failed spawn', async () => {
  const calls = [];
  const bad = async () => ({ status: 0, stdout: '/\n', stderr: '' });
  await assert.rejects(startDocker({ container: 'box', hmPath: 'hm' }, { viewport: VIEWPORT, exec: bad }), /sandbox directory/);
  const failing = async (args) => {
    calls.push(args.join(' '));
    if (args.includes('mktemp')) return { status: 0, stdout: '/tmp/hm-fleet.zz', stderr: '' };
    if (args.includes('spawn')) return { status: 127, stdout: '', stderr: 'hm: not found' };
    return { status: 0, stdout: '', stderr: '' };
  };
  await assert.rejects(startDocker({ container: 'box', hmPath: 'hm' }, { viewport: VIEWPORT, exec: failing }), /not found/);
  assert.equal(calls.at(-1), 'exec box rm -rf -- /tmp/hm-fleet.zz');
});

test('a multi-line private key is removed from a frame', () => {
  const marker = ['PRIVATE', 'KEY'].join(' ');
  const body = 'ZmFrZWtleWJvZHk'.repeat(4);
  const out = redactAnsiFrame(`top\n-----BEGIN ${marker}-----\n\x1b[31m${body}\x1b[0m\n-----END ${marker}-----\nend`);
  assert.ok(!out.includes(body));
});

test('plain http is refused off loopback unless opted in; device names are not labels', () => {
  assert.match(parseFleetArgs(['--url', 'http://192.0.2.7:4000']).error, /cleartext/);
  assert.equal(parseFleetArgs(['--url', 'http://192.0.2.7:4000', '--allow-insecure-http']).error, null);
  assert.equal(parseFleetArgs(['--url', 'http://localhost:4000']).error, null);
  for (const label of ['CON', 'lpt1']) assert.ok(parseFleetArgs(['--docker', `${label}=box`]).error, label);
});

test('style diff ignores redundant escapes; wide glyphs count terminal columns', () => {
  assert.deepEqual(diffScreens(screen('\x1b[31mword\x1b[0m'), screen('\x1b[31mwo\x1b[31mrd\x1b[0m')).diffs, []);
  assert.equal(diffScreens(screen('界x'), screen('ax')).changedCells, 3);
});

test('a malformed baseline state is rejected at load time', () => {
  for (const state of [{ visibleTabs: 'x' }, { visibleTabs: [null] }, { counts: 3 }]) {
    const raw = JSON.stringify(bundleOf([['a', { installed: { ansi: '', state } }]]));
    assert.throws(() => parseBaselineBundle(raw), /malformed/i);
  }
});

test('a step that lands elsewhere is reported, not captured under that name', async () => {
  const bundle = await runFleet({
    targets: [{ kind: 'x', label: 'a' }],
    viewport: VIEWPORT,
    journey: [{ id: 'doctor', title: 'Doctor', keys: ['3'], expect: { activeTab: 'doctor' } }],
    starters: { x: fakeStarter([]) },
  });
  assert.deepEqual(bundle.targets[0].screens, {});
  const report = compareFleet(bundle);
  assert.match(report.unreached[0].reason, /expected activeTab=doctor, got installed/);
  assert.equal(report.total, 1);
  assert.match(renderContactSheet(bundle, report), /expected activeTab=doctor/);
});

test('startup errors are redacted with secrets registered before the failure; cleanup failures surface', async () => {
  const bundle = await runFleet({
    targets: [{ kind: 'early', label: 'a' }, { kind: 'dirty', label: 'b' }],
    viewport: VIEWPORT,
    journey: [],
    starters: {
      early: async (_spec, { addSecrets }) => {
        addSecrets(['bare-token-value']);
        throw new Error('server said bare-token-value');
      },
      dirty: async (spec) => ({
        ...(await fakeStarter([])(spec)),
        close: async () => {
          throw new Error('resize refused');
        },
      }),
    },
  });
  assert.ok(!bundle.targets[0].error.includes('bare-token-value'));
  assert.match(bundle.targets[1].error, /cleanup failed: resize refused/);
});

test('a used output directory is refused and an aborted write stops', async (t) => {
  const dir = tmpDir(t);
  fs.writeFileSync(path.join(dir, 'old.png'), 'x');
  const bundle = bundleOf([['a', { installed: screen('hi') }]]);
  await assert.rejects(writeFleetOutput(dir, bundle, compareFleet(bundle)), /empty directory/);
  const aborted = AbortSignal.abort();
  await assert.rejects(writeFleetOutput(path.join(dir, 'new'), bundle, compareFleet(bundle), null, { signal: aborted }), { name: 'AbortError' });
});

test('docker: a wait error is a failure, and a stuck session keeps its sandbox without being killed', async () => {
  const calls = [];
  let scan = { status: 0, stdout: '41\n', stderr: '' };
  const exec = async (args) => {
    calls.push(args.join(' '));
    const ok = (stdout) => ({ status: 0, stdout, stderr: '' });
    if (args.includes('mktemp')) return ok('/tmp/hm-fleet.q1');
    if (args.includes('spawn')) return ok(JSON.stringify({ session: { pid: 5, token: 't' } }));
    if (args.includes('wait')) return { status: 1, stdout: '{"ok":false,"error":"gone"}', stderr: '' };
    if (args.some((a) => a.includes('/proc/'))) return scan;
    return ok('{}');
  };
  const session = await startDocker({ container: 'box', hmPath: 'hm' }, { viewport: VIEWPORT, exec, exitPolls: 1 });
  await assert.rejects(session.call('wait', { timeoutMs: 1000 }), /wait failed/);
  await assert.rejects(session.close(), /did not exit \(PID 41\)/);
  scan = { status: 3, stdout: '', stderr: '' };
  await assert.rejects(session.close(), /could not list processes/);
  assert.ok(!calls.some((c) => c.includes(' kill ') || c.includes(' rm -rf ')));
});

test('hidden escape payloads are dropped from captures', () => {
  const out = redactAnsiFrame('\x1b]8;;https://x.invalid/hidden-secret\x07link\x1b]8;;\x07 \x1b[31mred\x1b[0m\x1b[2J');
  assert.equal(out, 'link \x1b[31mred\x1b[0m');
});

test('redacting a row keeps its borders on the same columns', () => {
  const before = '│ host my-very-long-build-box-name │ ok │\n│ h abcd │ ok │';
  const out = redactAnsiFrame(before, { extraTokens: ['my-very-long-build-box-name', 'abcd'] });
  const columns = (text) => text.split('\n').map((l) => [...l].flatMap((ch, i) => (ch === '│' ? [i] : [])));
  assert.deepEqual(columns(out), columns(before));
  assert.ok(!out.includes('abcd') && !out.includes('build-box'));
});

test('style diff sees colors carried across rows and backgrounds on trailing cells', () => {
  assert.deepEqual(diffScreens(screen('\x1b[31ma\nb\x1b[0m'), screen('\x1b[31ma\x1b[0m\nb')).rows, [1]);
  assert.deepEqual(diffScreens(screen('a\x1b[41m   \x1b[0m'), screen('a')).rows, [0]);
});

test('a target with a malformed reply fails alone', async () => {
  const bad = (reply) => async (spec) => {
    const base = await fakeStarter([])(spec);
    return { ...base, call: async (m, p) => (m in reply ? reply[m] : base.call(m, p)) };
  };
  const bundle = await runFleet({
    targets: [{ kind: 'good', label: 'a' }, { kind: 'state', label: 'b' }, { kind: 'text', label: 'c' }],
    viewport: VIEWPORT,
    journey: [{ id: 's', title: 's', keys: [] }],
    starters: { good: fakeStarter([]), state: bad({ state: { visibleItems: 'x' } }), text: bad({ screen: {} }) },
  });
  assert.deepEqual(bundle.targets.map((t) => Boolean(t.error)), [false, true, true]);
});

test('the Markdown report cannot carry active links from a target', () => {
  const bundle = bundleOf([['a', {}, '![x](https://x.invalid/p) `tick`']]);
  assert.match(formatDiffMarkdown(bundle, compareFleet(bundle)), /failed: `` !\[x\]\(https:\/\/x\.invalid\/p\) `tick` ``/);
});

test('an attached session with an open modal or filter is refused before any key or resize', async (t) => {
  const { createServer } = await import('node:http');
  for (const state of [{ activeModal: 'bug-report' }, { filtering: true }, { filter: 'jq' }]) {
    const methods = [];
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        const method = body ? JSON.parse(body).method : req.url.split('/').pop();
        methods.push(method);
        const result = method === 'state' ? state : { cols: 80, rows: 24, headless: true, conditionalInput: true };
        res.end(JSON.stringify({ ok: true, result }));
      });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    t.after(() => server.close());
    const spec = { label: 'a', tokenEnv: 'T', url: `http://127.0.0.1:${server.address().port}` };
    await assert.rejects(startUrl(spec, { addSecrets: () => {}, env: { T: 'x' } }), /open modal or filter/);
    assert.ok(!methods.includes('key') && !methods.includes('resize'));
  }
});

test('two WSL distros get distinct labels', () => {
  const cli = parseFleetArgs(['--wsl', '--distro', 'Ubuntu-24.04', '--wsl', '--distro', 'Debian']);
  assert.deepEqual(cli.targets.map((x) => x.label), ['wsl-Ubuntu-24-04', 'wsl-Debian']);
});

test('eight-bit control strings are removed with their payload', () => {
  assert.equal(redactAnsiFrame('a\x9d0;hidden-title\x9cb\x9b2Jc'), 'abc');
});

test('redacting a row keeps the color state of the rows after it', () => {
  const out = redactAnsiFrame('\x1b[31mred\nhost abcd\x1b[0m\nplain', { extraTokens: ['abcd'] });
  assert.deepEqual(diffScreens(screen('\x1b[31mx\n\x1b[0my\nplain'), screen(`\x1b[31mx\n\x1b[0my\n${out.split('\n')[2]}`)).diffs, []);
  assert.ok(out.split('\n')[1].endsWith('\x1b[0m'));
});

test('a changing clock does not hide a color change on the same row', () => {
  const res = diffScreens(screen('10:01:02 \x1b[31mFAIL\x1b[0m'), screen('11:59:59 \x1b[32mFAIL\x1b[0m'));
  assert.deepEqual([...kinds(res)], ['style']);
});

test('a baseline taken at another size is refused before any session starts', async (t) => {
  const dir = tmpDir(t);
  fs.writeFileSync(path.join(dir, 'bundle.json'), JSON.stringify(bundleOf([])));
  let message = '';
  t.mock.method(console, 'error', (m) => (message += m));
  assert.equal(await main(['--baseline', dir]), 1);
  assert.match(message, /pass --viewport 80x24/);
});

test('docker: a lost spawn reply still quits the server and reports a survivor', async () => {
  const calls = [];
  const exec = async (args) => {
    calls.push(args.join(' '));
    if (args.includes('mktemp')) return { status: 0, stdout: '/tmp/hm-fleet.q2', stderr: '' };
    if (args.includes('spawn')) return { status: 1, stdout: '', stderr: 'reply lost' };
    if (args.some((a) => a.includes('/proc/'))) return { status: 0, stdout: '9\n', stderr: '' };
    return { status: 0, stdout: '', stderr: '' };
  };
  await assert.rejects(
    startDocker({ container: 'box', hmPath: 'hm' }, { viewport: VIEWPORT, exec, exitPolls: 0 }),
    /reply lost; cleanup failed: .*PID 9/
  );
  assert.ok(calls.some((c) => c.endsWith('hm remote quit --json')));
});

test('one session reached through two URLs is driven only once', async (t) => {
  const { createServer } = await import('node:http');
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const method = body ? JSON.parse(body).method : req.url.split('/').pop();
      res.end(JSON.stringify({ ok: true, result: method === 'info' ? { pid: 3, cols: 80, rows: 24, headless: true, conditionalInput: true } : {} }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const claimed = new Set();
  const claimSession = (id) => !claimed.has(id) && Boolean(claimed.add(id));
  const url = `http://127.0.0.1:${server.address().port}`;
  const attach = (u) => startUrl({ label: 'a', tokenEnv: 'T', url: u }, { addSecrets: () => {}, claimSession, env: { T: 'x' } });
  await attach(url);
  await assert.rejects(attach(url.replace('127.0.0.1', 'localhost')), /Same session/);
});

test('a capture taken at another size is not accepted', async () => {
  const bundle = await runFleet({
    targets: [{ kind: 'x', label: 'a' }],
    viewport: { cols: 100, rows: 30 },
    journey: [{ id: 's', title: 's', keys: [] }],
    starters: { x: fakeStarter([]) },
  });
  assert.deepEqual(bundle.targets[0].screens, {});
  assert.match(bundle.targets[0].unreached.s, /expected size 100x30, got 80x24/);
});

test('an output directory can be reserved by only one run', (t) => {
  const dir = path.join(tmpDir(t), 'out');
  const first = reserveOutputDir(dir);
  assert.throws(() => reserveOutputDir(dir), /empty directory/);
  first.release();
  reserveOutputDir(dir).release();
});

test('underlined spaces keep their color in the style diff', () => {
  assert.deepEqual([...kinds(diffScreens(screen('\x1b[4;31m \x1b[0m.'), screen('\x1b[4;32m \x1b[0m.')))], ['style']);
});

test('a configured token is removed from an old baseline', (t) => {
  const dir = tmpDir(t);
  fs.writeFileSync(path.join(dir, 'bundle.json'), JSON.stringify(bundleOf([['a', { installed: screen('see tok-from-env-123') }]])));
  assert.ok(!JSON.stringify(loadBaseline(dir, ['tok-from-env-123'])).includes('tok-from-env-123'));
});

test('a replaced output directory is neither written to nor unlocked', async (t) => {
  const base = tmpDir(t);
  const dir = path.join(base, 'out');
  const reservation = reserveOutputDir(dir);
  fs.renameSync(dir, path.join(base, 'moved'));
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, '.hm-fleet-lock'), 'theirs');
  const bundle = bundleOf([['a', { installed: screen('hi') }]]);
  await assert.rejects(writeFleetOutput(dir, bundle, compareFleet(bundle), null, { reservation }), /was replaced/);
  reservation.release();
  assert.deepEqual(fs.readdirSync(dir), ['.hm-fleet-lock']);
});

test('redaction keeps the text that follows a longer marker', () => {
  const a = redactAnsiFrame(['', 'home', 'abc', 'tool-A'].join('/'));
  const b = redactAnsiFrame(['', 'home', 'abc', 'tool-B'].join('/'));
  assert.ok(a.endsWith('/tool-A') && b.endsWith('/tool-B') && !a.includes('abc'));
});

test('a multi-line control string is removed through its terminator', () => {
  assert.equal(redactAnsiFrame('a\x1b]0;one\ntwo\x07b'), 'ab');
});

test('a baseline sharing no labels reports nothing compared and keeps target versions', () => {
  const now = bundleOf([['a', { installed: screen('x') }]]);
  assert.equal(compareFleet(now, bundleOf([['z', { installed: screen('x') }]])).baselineCompared, 0);
  const old = bundleOf([['a', { installed: screen('x') }]]);
  old.targets[0].appVersion = '0.5.0';
  const baseline = parseBaselineBundle(JSON.stringify(old));
  assert.match(renderContactSheet(now, compareFleet(now, baseline), baseline), /Baseline v0\.5\.0/);
});

test('a secret used as a state key is redacted', () => {
  const state = redactState({ counts: { 'secret-key-value': 1 } }, { extraTokens: ['secret-key-value'] });
  assert.ok(!JSON.stringify(state).includes('secret-key-value'));
});

test('default colors and their explicit values look the same', () => {
  assert.deepEqual(diffScreens(screen('hello'), screen('\x1b[38;2;222;226;234mhello\x1b[0m')).diffs, []);
});

test('a PNG is not published into a replaced directory or over an existing file', async (t) => {
  const dest = path.join(tmpDir(t), 'a.png');
  const render = async (tmp) => fs.writeFileSync(tmp, 'png');
  await assert.rejects(publishPng(dest, () => { throw new Error('was replaced'); }, render), /was replaced/);
  assert.ok(!fs.existsSync(dest));
  await publishPng(dest, () => {}, render);
  await assert.rejects(publishPng(dest, () => {}, render), { code: 'EEXIST' });
});

test('an attached session that someone starts using receives no further keys', async () => {
  const log = [];
  let filter = '';
  const base = fakeStarter(log);
  const bundle = await runFleet({
    targets: [{ kind: 'url', label: 'a' }],
    viewport: VIEWPORT,
    journey: [{ id: 's1', title: '1', keys: ['1'] }, { id: 's2', title: '2', keys: ['2'] }],
    starters: {
      url: async (spec) => {
        const session = await base(spec);
        return {
          ...session,
          call: async (m, p) => {
            if (m !== 'state') return session.call(m, p);
            const state = { ...(await session.call(m, p)), filter };
            if (log.includes('a:captured')) state.filter = 'typed by a person';
            return state;
          },
        };
      },
    },
  });
  assert.match(bundle.targets[0].error, /Someone else/);
  assert.ok(!log.includes('a:2'));
});

test('an owned server that survives a forced kill is reported', async () => {
  const server = { isExited: () => false, waitForExit: async () => false, forceKill: () => {} };
  await assert.rejects(stopOwned(server, async () => ({})), /did not exit/);
});

test('a modal this run did not open stops an attached target before any Escape', async () => {
  const log = [];
  const base = fakeStarter(log);
  const bundle = await runFleet({
    targets: [{ kind: 'url', label: 'a', tokenEnv: 'HM_FLEET_TEST_TOKEN' }],
    viewport: VIEWPORT,
    journey: [
      { id: 'help', title: 'help', keys: ['?'], expect: { activeModal: 'help' } },
      { id: 'closed', title: 'closed', keys: ['escape'], expect: { activeModal: null } },
    ],
    starters: {
      url: async (spec) => {
        const session = await base(spec);
        const call = async (m, p) => {
          if (m !== 'state') return session.call(m, p);
          return { ...(await session.call(m, p)), activeModal: log.includes('a:?') ? 'bug-report' : null };
        };
        return { ...session, call };
      },
    },
  });
  assert.match(bundle.targets[0].error, /Someone else/);
  assert.ok(!log.includes('a:escape'));
});

test('token variables are hidden from child processes during a run and restored after', async (t) => {
  process.env.HM_FLEET_TEST_TOKEN = 'abc';
  t.after(() => delete process.env.HM_FLEET_TEST_TOKEN);
  let during;
  let passed;
  await runFleet({
    targets: [{ kind: 'x', label: 'a', tokenEnv: 'HM_FLEET_TEST_TOKEN' }],
    viewport: VIEWPORT,
    journey: [],
    starters: {
      x: async (spec, { env }) => {
        during = process.env.HM_FLEET_TEST_TOKEN;
        passed = env.HM_FLEET_TEST_TOKEN;
        return fakeStarter([])(spec);
      },
    },
  });
  assert.deepEqual([during, passed, process.env.HM_FLEET_TEST_TOKEN], [undefined, 'abc', 'abc']);
});

test('a short hostname is redacted as a name without renaming state fields', () => {
  const state = redactState({ activeTab: 'a', visibleTabs: [{ label: 'Data on a' }] }, { hosts: ['a'] });
  assert.deepEqual(Object.keys(state), ['activeTab', 'visibleTabs']);
  assert.equal(state.visibleTabs[0].label, 'Data on <REDACTED>');
});

test('publication never replaces a file and refuses a swapped target directory', (t) => {
  const base = tmpDir(t);
  const dir = path.join(base, 'a');
  fs.mkdirSync(dir);
  const check = dirGuard(dir);
  publishExclusive(path.join(dir, 'f'), 'one', check);
  assert.throws(() => publishExclusive(path.join(dir, 'f'), 'two', check), { code: 'EEXIST' });
  assert.deepEqual(fs.readdirSync(dir), ['f']);
  fs.renameSync(dir, path.join(base, 'moved'));
  fs.mkdirSync(dir);
  assert.throws(() => publishExclusive(path.join(dir, 'g'), 'x', check), /was replaced/);
});

test('WSL cleanup requires proof that the Linux process is gone', async () => {
  const sh = (stdout, status = 0) => async () => ({ status, stdout });
  const server = { pid: 12, startTime: '500' };
  await assertWslExited(server, sh('gone\n'));
  await assertWslExited(server, sh('900\n'));
  for (const probe of [sh('500\n'), sh('', 1), sh('')]) await assert.rejects(assertWslExited(server, probe), /could not confirm/);
});

test('a baseline over the size limit is not read in full', (t) => {
  const file = path.join(tmpDir(t), 'big');
  fs.writeFileSync(file, 'x'.repeat(20));
  assert.throws(() => readBounded(file, 10), /larger than/);
  assert.equal(readBounded(file, 20).length, 20);
});

test('input from someone else on an attached session discards the capture', async () => {
  for (const tape of [
    (n) => ({ input: { generation: n + 1, inFlight: 0 }, frame: { textEntry: false } }),
    (n) => ({ input: { generation: n, inFlight: 0 }, frame: { textEntry: true } }),
    (n) => ({ input: { generation: n, inFlight: 1 }, frame: { textEntry: false } }),
    (n) => ({ input: { generation: n, inFlight: 0 } }),
  ]) {
    const log = [];
    const base = fakeStarter(log);
    const bundle = await runFleet({
      targets: [{ kind: 'url', label: 'a' }],
      viewport: VIEWPORT,
      journey: [{ id: 's1', title: '1', keys: ['1'] }],
      starters: {
        url: async (spec) => {
          const session = await base(spec);
          const call = async (m, p) => {
            if (m !== 'record' || !log.includes('a:captured')) return session.call(m, p);
            return tape((await session.call(m, p)).input.generation);
          };
          return { ...session, call };
        },
      },
    });
    assert.match(bundle.targets[0].error, /Someone else/);
    assert.deepEqual(bundle.targets[0].screens, {});
  }
});

test('token variables match case-insensitively on Windows and are restored under their own name', async (t) => {
  process.env.Hm_Fleet_Case_Token = 'v';
  t.after(() => delete process.env.Hm_Fleet_Case_Token);
  await withoutTokenVars([{ tokenEnv: 'HM_FLEET_CASE_TOKEN' }], async (env) => {
    assert.equal(env.HM_FLEET_CASE_TOKEN, 'v');
    assert.ok(!Object.keys(process.env).includes('Hm_Fleet_Case_Token'));
  }, 'win32');
  assert.equal(process.env.Hm_Fleet_Case_Token, 'v');
});

test('publication works without hard links and still refuses to replace', (t) => {
  const dest = path.join(tmpDir(t), 'f');
  const noLink = () => {
    throw Object.assign(new Error('unsupported'), { code: 'ENOTSUP' });
  };
  publishExclusive(dest, 'one', () => {}, noLink);
  assert.throws(() => publishExclusive(dest, 'two', () => {}, noLink), { code: 'EEXIST' });
  assert.equal(fs.readFileSync(dest, 'utf8'), 'one');
});

test('replacing one wide glyph with another changes both its columns', () => {
  assert.equal(diffScreens(screen('東'), screen('西')).changedCells, 2);
});

test('attaching requires a headless session that supports conditional input', async (t) => {
  const { createServer } = await import('node:http');
  let info = {};
  const methods = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      methods.push(body ? JSON.parse(body).method : req.url.split('/').pop());
      res.end(JSON.stringify({ ok: true, result: info }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const spec = { label: 'a', tokenEnv: 'T', url: `http://127.0.0.1:${server.address().port}` };
  for (info of [{ cols: 80, rows: 24 }, { cols: 80, rows: 24, conditionalInput: true }]) {
    await assert.rejects(startUrl(spec, { addSecrets: () => {}, env: { T: 'x' } }), /needs a headless session/);
  }
  assert.deepEqual([...new Set(methods)], ['info']);
});

test('state values the diff cannot print are rejected', () => {
  for (const state of [{ counts: { tools: { toString: null } } }, { activeTab: {} }, { visibleItems: [{ id: [] }] }]) {
    assert.throws(() => parseBaselineBundle(JSON.stringify(bundleOf([['a', { installed: { ansi: '', state } }]]))), /Malformed/);
  }
});

test('an unknown argument never echoes its value', () => {
  for (const arg of ['--token=very-secret-value', 'very-secret-value']) {
    const { error } = parseFleetArgs([arg]);
    assert.ok(error && !error.includes('very-secret-value'), error);
  }
});

test('restoring color after many changes stays short', () => {
  const noisy = `${'\x1b[31m\x1b[32m'.repeat(500)}x\nhost abcd\nz`;
  const out = redactAnsiFrame(noisy, { extraTokens: ['abcd'] });
  assert.ok(out.split('\n')[1].endsWith('\x1b[0m\x1b[32m'));
});

test('a target that opted out of system info reports no OS', async () => {
  const base = fakeStarter([]);
  const bundle = await runFleet({
    targets: [{ kind: 'x', label: 'a' }],
    viewport: VIEWPORT,
    journey: [],
    starters: {
      x: async (spec) => {
        const session = await base(spec);
        return { ...session, call: async (m, p) => (m === 'info' ? { systemInfoOptedOut: true, environment: { osFamily: 'Secret' } } : session.call(m, p)) };
      },
    },
  });
  assert.equal(bundle.targets[0].os, null);
});

test('end to end: attaching to a real session, with the server refusing a stale conditional key', { timeout: 180_000 }, async (t) => {
  const fixture = createSandboxFixture(os.tmpdir());
  t.after(() => fixture.cleanup());
  const server = await spawnOwnedHeadlessServer({ cols: 100, rows: 30, full: true, skipRefresh: true, env: buildSandboxEnv(fixture), cwd: fixture.workspaceDir });
  t.after(async () => {
    server.forceKill();
    await server.waitForExit(2000);
  });
  const target = resolveRemoteTarget({ url: server.session.httpUrl, token: server.session.token });
  await assert.rejects(callRemote(target, 'key', { key: '2', ifSeq: 99 }), /Key not sent/);
  assert.equal((await callRemote(target, 'state')).activeTab, 'installed');
  const kept = await callRemote(target, 'resize', { cols: 90, rows: 28, ifCols: 1, ifRows: 1 });
  assert.deepEqual([kept.resized, kept.cols, kept.rows], [false, 100, 30]);

  process.env.HM_FLEET_E2E_TOKEN = server.session.token;
  t.after(() => delete process.env.HM_FLEET_E2E_TOKEN);
  const bundle = await runFleet({
    targets: [{ kind: 'url', label: 'a', url: server.session.httpUrl, tokenEnv: 'HM_FLEET_E2E_TOKEN' }],
    viewport: VIEWPORT,
  });
  assert.equal(bundle.targets[0].error, null);
  assert.deepEqual(Object.keys(bundle.targets[0].screens), FLEET_JOURNEY.map((s) => s.id));
  const after = await callRemote(target, 'info');
  assert.deepEqual([after.cols, after.rows], [100, 30]);
});

test('frames larger than their terminal are rejected, live and from a baseline', async () => {
  for (const ansi of ['x\n'.repeat(100), 'x'.repeat(81)]) {
    assert.throws(() => parseBaselineBundle(JSON.stringify(bundleOf([['a', { installed: screen(ansi) }]]))), /does not fit 80x24/);
    const base = fakeStarter([]);
    const bundle = await runFleet({
      targets: [{ kind: 'x', label: 'a' }],
      viewport: VIEWPORT,
      journey: [{ id: 's', title: 's', keys: [] }],
      starters: {
        x: async (spec) => {
          const session = await base(spec);
          return { ...session, call: async (m, p) => (m === 'screen' ? { text: ansi, ...VIEWPORT } : session.call(m, p)) };
        },
      },
    });
    assert.match(bundle.targets[0].error, /does not fit/);
  }
});

test('a refused initial resize stops the target before any key', async () => {
  const log = [];
  const base = fakeStarter(log);
  const bundle = await runFleet({
    targets: [{ kind: 'x', label: 'a' }],
    viewport: VIEWPORT,
    journey: [{ id: 's', title: 's', keys: ['1'] }],
    starters: {
      x: async (spec) => {
        const session = await base(spec);
        return { ...session, size: { cols: 90, rows: 30 }, call: async (m, p) => (m === 'resize' ? { resized: false } : session.call(m, p)) };
      },
    },
  });
  assert.match(bundle.targets[0].error, /resized the attached session/);
  assert.ok(!log.includes('a:1'));
});

test('permissions are never changed through a symlink', { skip: process.platform === 'win32' }, (t) => {
  const base = tmpDir(t);
  const victim = path.join(base, 'victim');
  fs.mkdirSync(victim, { mode: 0o755 });
  fs.chmodSync(victim, 0o755);
  fs.symlinkSync(victim, path.join(base, 'link'));
  assert.throws(() => makeDirPrivate(path.join(base, 'link')));
  assert.equal(fs.statSync(victim).mode & 0o777, 0o755);
});

test('main: usage errors exit 2; a bad baseline fails before any session starts', async (t) => {
  t.mock.method(console, 'error', () => {});
  t.mock.method(console, 'log', () => {});
  assert.equal(await main(['--bogus']), 2);
  assert.equal(await main(['--help']), 0);
  assert.equal(await main(['--local', '--baseline', path.join(tmpDir(t), 'missing')]), 1);
});

test('end to end: a real sandboxed local run produces a contact sheet and a baseline diff', { timeout: 180_000 }, async (t) => {
  const out = path.join(tmpDir(t), 'run');
  let printed = '';
  t.mock.method(console, 'log', (msg) => {
    printed += `${msg}\n`;
  });
  const code = await main(['--local', '--skip-refresh', '--viewport', '100x30', '--out', out, '--json']);
  assert.equal(code, 0, printed);
  assert.equal(JSON.parse(printed).targets[0].screens, FLEET_JOURNEY.length);
  const bundle = JSON.parse(fs.readFileSync(path.join(out, 'bundle.json'), 'utf8'));
  const { screens } = bundle.targets[0];
  assert.equal(screens.discover.state.activeTab, 'discover');
  assert.equal(screens.help.state.activeModal, 'help');
  assert.equal(screens.closed.state.activeModal ?? null, null);
  assert.match(fs.readFileSync(path.join(out, 'index.html'), 'utf8'), /<svg/);

  // One known difference in the baseline must be reported and fail the strict gate.
  screens.help.state.listLength = 9999;
  fs.writeFileSync(path.join(out, 'bundle.json'), JSON.stringify(bundle));
  const next = path.join(path.dirname(out), 'next');
  assert.equal(await main(['--local', '--skip-refresh', '--viewport', '100x30', '--baseline', out, '--fail-on-diff', '--out', next]), 1);
  const report = JSON.parse(fs.readFileSync(path.join(next, 'diff-report.json'), 'utf8'));
  assert.ok(report.baseline.some((d) => d.step === 'help' && d.diffs.some((x) => x.detail.includes('9999'))));
});
