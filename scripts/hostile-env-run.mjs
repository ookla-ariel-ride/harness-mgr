#!/usr/bin/env node
// Hostile paths and locales CI leg (#652). Runs the unit tests, the CLI matrix, and the live MCP E2E
// with a HOME that has spaces, Unicode and shell metacharacters, LANG=tr_TR.UTF-8,
// TZ=Pacific/Chatham, and (with --long-path) APPDATA and LOCALAPPDATA past the Windows MAX_PATH limit.
// Zero runtime dependencies; Node >=20 ESM; shell: false.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createHostileHome, hostileChildEnv, hostileRootParent, WINDOWS_MAX_PATH } from './lib/hostile-env.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SUITE_TIMEOUT_MS = 20 * 60 * 1000;

// `hostileTmp: false` keeps the default temp directory. The unit tests build their own fixtures in
// it and some assert 7-bit ASCII output, which no path with non-ASCII characters can satisfy. The
// matrix and the MCP E2E sandbox themselves under the temp directory, so they run in the hostile one.
export const SUITES = Object.freeze({
  unit: { args: ['--test'], hostileTmp: false },
  matrix: { args: ['scripts/cli-matrix.mjs'], hostileTmp: true },
  mcp: { args: ['scripts/e2e-mcp-smoke.mjs'], hostileTmp: true },
});

const HELP = [
  'Usage: node scripts/hostile-env-run.mjs [--suite unit|matrix|mcp|all] [--long-path]',
  '',
  '  --suite <name>  Suite to run (default: all)',
  '  --long-path     Put APPDATA and LOCALAPPDATA past the Windows MAX_PATH limit (Windows only)',
  '  -h, --help      Show this help',
].join('\n');

/**
 * @param {string[]} argv
 * @returns {{ suites: string[], longPath: boolean, help: boolean, error?: string }}
 */
export function parseArgs(argv) {
  const opts = { suites: Object.keys(SUITES), longPath: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') opts.help = true;
    else if (arg === '--long-path') opts.longPath = true;
    else if (arg === '--suite' || arg.startsWith('--suite=')) {
      const value = arg === '--suite' ? argv[++i] : arg.slice('--suite='.length);
      if (value === 'all') opts.suites = Object.keys(SUITES);
      else if (value && Object.hasOwn(SUITES, value)) opts.suites = [value];
      else return { ...opts, error: `Unknown suite "${value ?? ''}". Expected unit, matrix, mcp, or all.` };
    } else return { ...opts, error: `Unknown argument "${arg}".` };
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.error) {
    process.stderr.write(`${opts.error}\n${HELP}\n`);
    return 2;
  }
  if (opts.help) {
    process.stdout.write(`${HELP}\n`);
    return 0;
  }
  if (opts.longPath && process.platform !== 'win32') {
    process.stderr.write('--long-path applies to Windows only.\n');
    return 2;
  }

  // Canonical path: several checks compare real paths.
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(hostileRootParent(), '.hm-hostile-')));
  let status = 0;
  /** @type {import('node:child_process').ChildProcess | null} */
  let child = null;
  /** @type {NodeJS.Signals | null} */
  let interrupted = null;
  // Ctrl-C or SIGTERM: pass the signal to the running suite, start no other suite, and still remove the root.
  const onSignal = (/** @type {NodeJS.Signals} */ signal) => {
    interrupted = signal;
    child?.kill(signal);
  };
  process.on('SIGINT', onSignal).on('SIGTERM', onSignal);
  try {
    for (const name of opts.suites) {
      if (interrupted) break;
      const suite = SUITES[name];
      const { home, base, env } = createHostileHome(path.join(root, name), { longPath: opts.longPath, hostileTmp: suite.hostileTmp });
      if (opts.longPath && base.length <= WINDOWS_MAX_PATH) {
        process.stderr.write(`Long-path base is only ${base.length} characters.\n`);
        status = 1;
        break;
      }
      process.stdout.write(`\n== hostile suite: ${name} (home ${home.length} characters, base ${base.length}, LANG=${env.LANG}, TZ=${env.TZ}) ==\n`);
      const proc = spawn(process.execPath, suite.args, { cwd: REPO_ROOT, env: hostileChildEnv(process.env, env), stdio: 'inherit', shell: false });
      child = proc;
      const timer = setTimeout(() => proc.kill('SIGKILL'), SUITE_TIMEOUT_MS);
      const res = await new Promise((resolve) => {
        proc.once('error', (error) => resolve({ error, code: null, signal: null }));
        proc.once('close', (code, signal) => resolve({ error: null, code, signal }));
      });
      clearTimeout(timer);
      child = null;
      if (res.error || res.code !== 0 || interrupted) {
        const why = res.error?.message ?? (res.signal ? `signal ${res.signal}` : interrupted ? `interrupted by ${interrupted}` : `exit ${res.code}`);
        process.stderr.write(`hostile suite "${name}" failed (${why}).\n`);
        status = 1;
        break;
      }
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    process.off('SIGINT', onSignal).off('SIGTERM', onSignal);
  }
  return status;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
