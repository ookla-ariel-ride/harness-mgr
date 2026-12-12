import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { collectHookHygieneIssues } from '../src/doctor/hooks.js';
import { redactSensitiveOutput } from '../src/redaction.js';
import {
  createHostileHome,
  hostileChildEnv,
  hostileRootParent,
  HOSTILE_DIR_NAME,
  hostileDirName,
  HOSTILE_LANG,
  HOSTILE_TZ,
  longPathSegments,
  WINDOWS_MAX_PATH,
} from '../scripts/lib/hostile-env.mjs';
import { parseArgs as parseHostileArgs, SUITES } from '../scripts/hostile-env-run.mjs';
import { CHECKS, METACHAR_ARGS, parseArgs as parsePrepublishArgs } from '../scripts/prepublish-e2e.mjs';
import { rmTemp } from './helpers/rm-temp.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (...parts) => fs.readFileSync(path.join(REPO_ROOT, ...parts), 'utf8');

function withTemp(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-test-652-'));
  try {
    return fn(root);
  } finally {
    rmTemp(root);
  }
}

test('#652: the hostile home name has spaces, non-ASCII, and shell metacharacters but no Windows-illegal characters', () => {
  assert.match(HOSTILE_DIR_NAME, / /);
  assert.match(HOSTILE_DIR_NAME, /[^\x00-\x7f]/);
  for (const ch of ['$', '&', ';', '(', ')', "'"]) assert.ok(HOSTILE_DIR_NAME.includes(ch), ch);
  assert.doesNotMatch(HOSTILE_DIR_NAME, /["<>|:*?\\/]/);
  assert.doesNotMatch(HOSTILE_DIR_NAME, /[. ]$/);
});

test('#652: the Windows hostile name has no PATH separator, the POSIX one keeps every metacharacter', () => {
  assert.equal(hostileDirName('linux'), HOSTILE_DIR_NAME);
  const win = hostileDirName('win32');
  // A Windows account name cannot contain `;`, and an unquoted `;` splits a PATH entry in two.
  assert.ok(!win.includes(';'));
  for (const ch of ['$', '&', '(', ')', "'", ' ', '日']) assert.ok(win.includes(ch), ch);
});

test('#652: createHostileHome sets the locale and timezone and keeps every directory inside the hostile home', () => {
  withTemp((root) => {
    const posix = createHostileHome(root, { platform: 'linux' });
    assert.equal(posix.env.LANG, HOSTILE_LANG);
    assert.equal(posix.env.LC_ALL, HOSTILE_LANG);
    assert.equal(posix.env.TZ, HOSTILE_TZ);
    assert.equal(posix.env.HOME, posix.home);
    assert.equal(posix.env.USERPROFILE, undefined);
    for (const key of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'TMPDIR']) {
      assert.ok(posix.env[key].startsWith(posix.home + path.sep), key);
      assert.ok(fs.statSync(posix.env[key]).isDirectory(), key);
    }
    const win = createHostileHome(path.join(root, 'w'), { platform: 'win32' }).env;
    for (const key of ['USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP']) assert.ok(win[key].includes(hostileDirName('win32')), key);
    // Git for Windows reads $XDG_CONFIG_HOME/git/config before it applies core.longpaths, so a long one breaks every git call.
    for (const key of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME']) assert.equal(win[key], undefined, key);
  });
});

test('#652: the long-path variant pushes the config and data directories past the Windows MAX_PATH limit', () => {
  const segments = longPathSegments('C:\\r');
  assert.ok(segments.join('/').length + 4 > WINDOWS_MAX_PATH);
  withTemp((root) => {
    // POSIX allows 4096 characters in a path, so the nested home is creatable on any CI host.
    const { home, base, env } = createHostileHome(root, { longPath: true, platform: 'win32' });
    assert.ok(base.length > WINDOWS_MAX_PATH, String(base.length));
    assert.ok(home.length < WINDOWS_MAX_PATH, 'the home stays short so os.homedir() works on Windows');
    for (const key of ['APPDATA', 'LOCALAPPDATA']) assert.ok(env[key].startsWith(base + path.sep), key);
    // Node's fs.mkdtemp does not add the \\?\\ long-path prefix, and a real Windows TEMP sits under the short profile.
    for (const key of ['TEMP', 'TMP']) assert.equal(env[key], path.join(home, 'tmp'), key);
  });
});

test('#652: a Windows child never inherits XDG variables from the parent; POSIX children get the hostile ones', () => {
  const parent = { PATH: 'p', XDG_CONFIG_HOME: 'C:\\real', xdg_cache_home: 'C:\\real-cache' };
  assert.deepEqual(hostileChildEnv(parent, { HOME: 'h' }, 'win32'), { PATH: 'p', HOME: 'h' });
  assert.deepEqual(hostileChildEnv(parent, { XDG_CONFIG_HOME: '/h/.config' }, 'linux'), { ...parent, XDG_CONFIG_HOME: '/h/.config' });
  assert.equal(parent.XDG_CONFIG_HOME, 'C:\\real', 'the parent environment is not changed');
});

test('#652: the hostile root sits under the user home on POSIX, never in a shared temporary directory', () => {
  const dirs = { homedir: '/home/runner', tmpdir: '/tmp' };
  assert.equal(hostileRootParent('linux', dirs), '/home/runner');
  assert.equal(hostileRootParent('darwin', dirs), '/home/runner');
  // The Windows temp directory is per user, and the profile path must stay short.
  assert.equal(hostileRootParent('win32', { homedir: 'C:\\Users\\r', tmpdir: 'C:\\Users\\r\\AppData\\Local\\Temp' }), 'C:\\Users\\r\\AppData\\Local\\Temp');
});

test('#652: hostile-env-run parses suites and rejects unknown input', () => {
  assert.deepEqual(parseHostileArgs([]).suites, Object.keys(SUITES));
  assert.deepEqual(parseHostileArgs(['--suite', 'mcp']).suites, ['mcp']);
  assert.deepEqual(parseHostileArgs(['--suite=matrix', '--long-path']).longPath, true);
  assert.match(parseHostileArgs(['--suite', 'nope']).error, /Unknown suite/);
  assert.match(parseHostileArgs(['--bogus']).error, /Unknown argument/);
});

test('#652: prepublish-e2e covers every channel and rejects unknown checks', () => {
  assert.deepEqual([...CHECKS], ['npm-pack', 'homebrew', 'install-sh', 'install-ps1', 'hm-exe']);
  assert.deepEqual(parsePrepublishArgs(['--check', 'hm-exe', '--check=npm-pack']).checks, ['hm-exe', 'npm-pack']);
  assert.match(parsePrepublishArgs(['--check', 'nope']).error, /Unknown check/);
  assert.ok(METACHAR_ARGS.includes('$(echo pwned)') && METACHAR_ARGS.includes('&echo pwned'));
});

test('#652: hostile-env CI leg and pre-publish E2E are declared, gated, and documented', () => {
  const scripts = JSON.parse(read('package.json')).scripts;
  assert.equal(scripts['test:hostile'], 'node ./scripts/hostile-env-run.mjs');
  assert.equal(scripts['test:prepublish'], 'node ./scripts/prepublish-e2e.mjs');
  const ci = read('.github', 'workflows', 'ci.yml');
  assert.match(ci, /\n {2}hostile-env:\n/);
  assert.ok(ci.includes("args: '--long-path'"));
  assert.match(ci, /needs: \[[^\]]*hostile-env[^\]]*\]/);
  assert.ok(ci.includes('check hostile-env "${RESULT_HOSTILE_ENV}" 0'));
  const release = read('.github', 'workflows', 'release.yml');
  assert.ok(release.includes('run: npm run test:prepublish\n'));
  assert.match(release, /needs: \[advisory-gate, build-windows-launchers, live-e2e, prepublish-e2e\]/);
  const docs = read('docs', 'ci.md');
  assert.ok(docs.includes('npm run test:hostile') && docs.includes('npm run test:prepublish'));
});

test('#652: a hook under a home with $, quotes, and spaces still gets its CRLF shebang check', () => {
  withTemp((root) => {
    const home = path.join(root, "it's $HOME & ' $& x");
    const script = path.join(home, '.claude', 'hooks', 'e2e.sh');
    fs.mkdirSync(path.dirname(script), { recursive: true });
    fs.writeFileSync(script, '#!/bin/sh\r\nexit 0\r\n');
    fs.writeFileSync(
      path.join(home, '.claude', 'settings.json'),
      JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'bash ~/.claude/hooks/e2e.sh' }] }] } })
    );
    const { issues } = collectHookHygieneIssues({}, { homeDir: home, cwd: home });
    assert.ok(issues.some((i) => i.kind === 'hook-crlf'), JSON.stringify(issues).slice(0, 300));
  });
});

test("#652: a home path with a single quote is redacted inside a POSIX single-quoted fix hint", () => {
  const home = "/tmp/it's a home/user";
  const hint = `Fix: run \`chmod 600 '/tmp/it'\\''s a home/user/.claude/.credentials.json'\`.`;
  const out = redactSensitiveOutput(hint, home);
  assert.ok(!out.includes('a home'), out);
  assert.ok(out.includes("'~/.claude/.credentials.json'"), out);
});
