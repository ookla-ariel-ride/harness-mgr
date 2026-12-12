import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ciYml = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8').replace(/\r\n/g, '\n');

/** Collapses all whitespace so that indentation and line-wrap changes do not break an assertion. */
const flat = (text) => text.replace(/\s+/g, ' ');

/** Returns the YAML block of one top-level job in a workflow (default ci.yml). */
function jobBlock(id, yml = ciYml) {
  const start = yml.indexOf(`\n  ${id}:\n`);
  assert.notEqual(start, -1, `workflow must define job ${id}`);
  const next = yml.slice(start + 1).search(/\n {2}[a-z0-9-]+:\n/);
  return next === -1 ? yml.slice(start) : yml.slice(start, start + 1 + next);
}

test('#424: PR matrix keeps the ubuntu coverage gate and macOS Node 22', () => {
  const block = jobBlock('test');
  assert.doesNotMatch(block, /\n {4}if:/, 'test must run on every event');
  const legs = flat(block);
  for (const leg of ["os: ubuntu-latest node-version: '20'", "os: ubuntu-latest node-version: '22'", "os: macos-latest node-version: '22'"]) {
    assert.ok(legs.includes(leg), `test matrix must keep ${leg}`);
  }
  assert.ok(block.includes('run: npm run test:coverage'));
  assert.ok(jobBlock('static-analysis').includes('runs-on: ubuntu-slim'));
});

test('#424: Windows Node 22 runs in 2 shards with WinGet validation on shard 1', () => {
  const block = jobBlock('test-windows');
  assert.ok(block.includes('runs-on: windows-latest'));
  assert.ok(block.includes('shard: [1, 2]'));
  assert.ok(block.includes('run: node --test --test-shard=${{ matrix.shard }}/2'));
  assert.ok(flat(block).includes('- name: Validate WinGet manifests (Windows) if: matrix.shard == 1 '));
});

test('#424: main keeps Node 20 on macOS and Windows', () => {
  const block = jobBlock('test-node20-compat');
  assert.ok(block.includes("if: github.event_name != 'pull_request'"));
  assert.ok(block.includes('os: [macos-latest, windows-latest]'));
  assert.ok(block.includes("node-version: ['20']"));
  assert.ok(block.includes('run: npm run test:coverage'));
});

test('#468, #502: main runs Node 24 and 26 LTS on Ubuntu, macOS and Windows', () => {
  const block = jobBlock('test-node-lts');
  assert.ok(block.includes("if: github.event_name != 'pull_request'"));
  assert.ok(block.includes('os: [ubuntu-latest, macos-latest, windows-latest]'));
  assert.ok(block.includes("node-version: ['24', '26']"));
  assert.ok(block.includes('run: npm run test:coverage'));
});

test('#424: CI Gate aggregates every job and permits a skip only for main-only jobs on pull_request', () => {
  const block = jobBlock('ci-gate');
  assert.ok(block.includes('name: CI Gate'));
  assert.ok(block.includes('if: always()'));
  assert.ok(block.includes('runs-on: ubuntu-slim'));
  assert.ok(block.includes('needs: [static-analysis, test, test-windows, test-node20-compat, test-node-lts, full-e2e, chaos-lifecycle, hostile-env]'));
  for (const id of ['static-analysis', 'test', 'test-windows', 'test-node20-compat', 'test-node-lts', 'full-e2e', 'chaos-lifecycle', 'hostile-env']) {
    assert.ok(block.includes(`\${{ needs.${id}.result }}`), `ci-gate must read needs.${id}.result`);
  }
  assert.ok(block.includes('check static-analysis "${RESULT_STATIC_ANALYSIS}" 0'));
  assert.ok(block.includes('check test "${RESULT_TEST}" 0'));
  assert.ok(block.includes('check test-windows "${RESULT_TEST_WINDOWS}" 0'));
  assert.ok(block.includes('check test-node20-compat "${RESULT_TEST_NODE20_COMPAT}" "${compat_skip}"'));
  assert.ok(block.includes('check test-node-lts "${RESULT_TEST_NODE_LTS}" "${compat_skip}"'));
  assert.ok(block.includes('check full-e2e "${RESULT_FULL_E2E}" "${compat_skip}"'));
  // #630: the pinned chaos seeds run on every event and are never skipped.
  assert.ok(block.includes('check chaos-lifecycle "${RESULT_CHAOS_LIFECYCLE}" 0'));
  assert.ok(block.includes('if [ "${EVENT_NAME}" = "pull_request" ] || [ "${EVENT_NAME}" = "merge_group" ]; then compat_skip=1; fi'));
  // No expression is interpolated into the gate script itself.
  const script = block.slice(block.indexOf('run: |'));
  assert.ok(!script.includes('${{'));
});

// `persist-credentials: false` must sit inside the checkout step's own `with` block.
const CHECKOUT_WITHOUT_CREDENTIALS = /uses: actions\/checkout@[0-9a-f]{40} # v7\.\d+\.\d+\n {8}with:\n(?: {10}\S.*\n)*? {10}persist-credentials: false\n/;

const LIVE_SUITES = [
  'npm run test:cli:matrix',
  'npm run test:e2e:mcp',
  'npm run test:e2e:lifecycle',
  'npm run test:smoke:remote',
  'npm run test:e2e:live -- --sandbox --live-mutate',
];

test('#469: full-e2e runs the live suites on all 3 OSes for every non-PR event', () => {
  assert.match(ciYml, /\n {2}workflow_dispatch:\n/);
  const block = jobBlock('full-e2e');
  assert.ok(block.includes("if: github.event_name != 'pull_request'"));
  assert.ok(block.includes('os: [ubuntu-latest, macos-latest, windows-latest]'));
  assert.match(block, /node-version: '(?:22|24|26)'/);
  assert.match(block, CHECKOUT_WITHOUT_CREDENTIALS);
  const smokeOut = ' -- --out "${RUNNER_TEMP}/smoke-remote"';
  for (const cmd of LIVE_SUITES) {
    const line = cmd === 'npm run test:smoke:remote' ? cmd + smokeOut : cmd;
    assert.ok(block.includes(`run: ${line}\n`), `full-e2e must run ${line}`);
  }
});

test('#469: release depends on a credential-free job that runs the live suites', () => {
  const releaseYml = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'release.yml'), 'utf8').replace(/\r\n/g, '\n');
  const gate = jobBlock('live-e2e', releaseYml);
  for (const cmd of LIVE_SUITES) assert.ok(gate.includes(`run: ${cmd}\n`), `live-e2e must run ${cmd}`);
  assert.ok(flat(gate).includes('permissions: contents: read steps:'));
  assert.match(gate, CHECKOUT_WITHOUT_CREDENTIALS);
  assert.doesNotMatch(gate, /: write|secrets\.|continue-on-error|\n\s+if:/);
  const release = jobBlock('release', releaseYml);
  assert.match(flat(release), /needs: \[[^\]]*\blive-e2e\b[^\]]*\]/);
  assert.doesNotMatch(release, /\n {4}if:/, 'release must not override a failed dependency');
});

const readWorkflow = (name) => fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', name), 'utf8').replace(/\r\n/g, '\n');

test('#503: every workflow uses the Node 24 artifact actions', () => {
  const dir = path.join(REPO_ROOT, '.github', 'workflows');
  const seen = [];
  for (const name of fs.readdirSync(dir).filter((f) => /\.ya?ml$/.test(f))) {
    for (const [, action, ref] of readWorkflow(name).matchAll(/uses: actions\/(upload|download)-artifact@(.+)/g)) {
      assert.match(ref, action === 'upload' ? /^[0-9a-f]{40} # v7\.\d+\.\d+$/ : /^[0-9a-f]{40} # v8\.\d+\.\d+$/, `${name}: actions/${action}-artifact@${ref}`);
      seen.push(`${name}:${action}`);
    }
  }
  assert.ok(seen.includes('release.yml:upload'));
  assert.ok(seen.includes('release.yml:download'));
});

test('#503: distro matrix covers each package manager on a non-EOL image', () => {
  const pairs = [...readWorkflow('distro-pkg-matrix.yml').matchAll(/- image: (\S+)\n\s+expect: (\S+)/g)].map(([, image, expect]) => `${image} ${expect}`);
  // Renovate bumps the numbered tags (#499), so match their shape, not one version.
  const expected = [
    /^debian:bookworm-slim apt$/,
    /^fedora:\d+ dnf$/,
    /^rockylinux:\d+(\.\d+)? dnf$/,
    /^opensuse\/leap:\d+\.\d+ zypper$/,
    /^archlinux:latest pacman$/,
    /^alpine:3\.\d+ apk$/,
  ];
  assert.equal(pairs.length, expected.length);
  expected.forEach((pattern, i) => assert.match(pairs[i], pattern));

  // A bump may only move forward: never below the oldest versions known to be supported.
  const floors = { fedora: '44', rockylinux: '9', 'opensuse/leap': '16.0', alpine: '3.23' };
  for (const [name, floor] of Object.entries(floors)) {
    const version = pairs.find((p) => p.startsWith(`${name}:`)).slice(name.length + 1).split(' ')[0];
    assert.ok(version.localeCompare(floor, 'en', { numeric: true }) >= 0, `${name}:${version} is older than ${floor}`);
  }
});
