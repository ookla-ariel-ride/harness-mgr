// Hostile-environment builder for the CI leg in #652. Pure helpers, no I/O beyond mkdir.
// Zero runtime dependencies; Node >=20 ESM; shell: false.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const HOSTILE_LANG = 'tr_TR.UTF-8';
// UTC+12:45 (+13:45 in summer): a non-whole-hour offset.
export const HOSTILE_TZ = 'Pacific/Chatham';
// Windows rejects `"<>|:*?` and trailing dots or spaces, so this set is legal on every platform.
export const HOSTILE_DIR_NAME = "hm hostile Ünïcödé 日本語 $HOME & ; ( ) ' ! #";
/**
 * Hostile directory name for `platform`. Windows drops `;`: a Windows account name cannot contain it,
 * so no profile path does, and `;` is the PATH separator, so an unquoted PATH entry with it splits in two.
 *
 * @param {NodeJS.Platform} [platform]
 * @returns {string}
 */
export function hostileDirName(platform = process.platform) {
  return platform === 'win32' ? HOSTILE_DIR_NAME.replace(/ ?;/g, '') : HOSTILE_DIR_NAME;
}

// Matches the classic MAX_PATH limit that long-path support lifts.
export const WINDOWS_MAX_PATH = 260;

/**
 * Nested directory segments that push `root` past `minLength` characters.
 *
 * @param {string} root
 * @param {number} [minLength]
 * @returns {string[]}
 */
export function longPathSegments(root, minLength = WINDOWS_MAX_PATH + 20) {
  const segments = [];
  let length = root.length;
  while (length < minLength) {
    const segment = `long-segment-${String(segments.length).padStart(2, '0')}-${'x'.repeat(40)}`;
    segments.push(segment);
    length += segment.length + 1;
  }
  return segments;
}

/**
 * Directory that holds the hostile root. On POSIX it is the user home: a real home never sits in a
 * shared temporary directory such as `/tmp`, and hm refuses to add a PATH entry there. The Windows
 * temp directory is already per user, and it keeps the profile path short.
 *
 * @param {NodeJS.Platform} [platform]
 * @param {{ homedir?: string, tmpdir?: string }} [dirs]
 * @returns {string}
 */
export function hostileRootParent(platform = process.platform, { homedir = os.homedir(), tmpdir = os.tmpdir() } = {}) {
  return platform === 'win32' ? tmpdir : homedir;
}

/**
 * Create the hostile home under `root` and return the environment overrides for a child process.
 *
 * @param {string} root Existing directory that holds the hostile home.
 * @param {{ platform?: NodeJS.Platform, longPath?: boolean, hostileTmp?: boolean }} [options]
 * @returns {{ home: string, base: string, env: Record<string, string> }}
 */
export function createHostileHome(root, { platform = process.platform, longPath = false, hostileTmp = true } = {}) {
  const home = path.join(root, hostileDirName(platform));
  // The home itself stays short: `os.homedir()` throws ENOBUFS on Windows when the profile path is long.
  // The long segments sit below it, where the config, data, and cache directories live. The temp
  // directory stays under the home: Node's `fs.mkdtemp` does not add the `\\?\` long-path prefix on
  // Windows, and a real Windows TEMP sits under the short profile path.
  const base = longPath ? path.join(home, ...longPathSegments(home)) : home;
  const dirs = {
    config: path.join(base, '.config'),
    data: path.join(base, '.local', 'share'),
    cache: path.join(base, '.cache'),
    tmp: path.join(home, 'tmp'),
    appData: path.join(base, 'AppData', 'Roaming'),
    localAppData: path.join(base, 'AppData', 'Local'),
  };
  for (const dir of Object.values(dirs)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  const env = {
    HOME: home,
    LANG: HOSTILE_LANG,
    LC_ALL: HOSTILE_LANG,
    TZ: HOSTILE_TZ,
    NO_COLOR: '1',
  };
  if (platform === 'win32') {
    // No XDG variables: Windows apps use APPDATA and LOCALAPPDATA, and Git for Windows reads
    // $XDG_CONFIG_HOME/git/config before it applies core.longpaths, so a long one fails every git call.
    Object.assign(env, { USERPROFILE: home, APPDATA: dirs.appData, LOCALAPPDATA: dirs.localAppData });
    if (hostileTmp) Object.assign(env, { TEMP: dirs.tmp, TMP: dirs.tmp });
  } else {
    Object.assign(env, { XDG_CONFIG_HOME: dirs.config, XDG_DATA_HOME: dirs.data, XDG_CACHE_HOME: dirs.cache });
    if (hostileTmp) env.TMPDIR = dirs.tmp;
  }
  return { home, base, env };
}

/**
 * Child environment: the parent environment with the hostile overrides on top. On Windows the parent's
 * XDG variables are removed, so a Git Bash or MSYS shell cannot point git at the real user's config.
 *
 * @param {NodeJS.ProcessEnv} parentEnv
 * @param {Record<string, string>} overrides
 * @param {NodeJS.Platform} [platform]
 * @returns {NodeJS.ProcessEnv}
 */
export function hostileChildEnv(parentEnv, overrides, platform = process.platform) {
  const env = { ...parentEnv };
  if (platform === 'win32') for (const key of Object.keys(env)) if (/^XDG_/i.test(key)) delete env[key];
  return Object.assign(env, overrides);
}
