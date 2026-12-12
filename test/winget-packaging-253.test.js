import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  PE_MACHINE_BY_ARCH,
  SUPPORTED_WIN_ARCHES,
  assertValidLauncherPe,
  buildHmPs1Launcher,
  buildWindowsPortableZips,
  collectPortableRepoFiles,
  crc32,
  createDeterministicZip,
  getWinZipFilename,
  parseCliArgs as parseZipCliArgs,
  readPeMachine,
  readZipEntries,
} from '../scripts/build-windows-zip.mjs';
import {
  buildWindowsLaunchers,
  resolveRoslynCompiler,
} from '../scripts/build-windows-launcher.mjs';
import {
  DEFAULT_REPO_SLUG,
  MANIFEST_VERSION,
  PACKAGE_IDENTIFIER,
  SHA256_PLACEHOLDER,
  WINGET_MANIFEST_FILENAMES,
  buildInstallerUrl,
  parseChecksumsForWinZips,
  parseCliArgs as parseWingetCliArgs,
  renderWingetManifests,
  updateWingetManifests,
} from '../scripts/update-winget-manifests.mjs';
import { checkVersionSync, extractTopLevelYamlScalar } from '../scripts/check-release.mjs';
import { withoutV8Coverage } from '../scripts/lib/v8-coverage-env.mjs';
import { rmTemp } from './helpers/rm-temp.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const SAMPLE_SHA_X64 = 'a'.repeat(64);
const SAMPLE_SHA_ARM64 = 'b'.repeat(64);

function makeTempDir(prefix = 'hm-winget-253-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function safeRmDir(dir) {
  try {
    rmTemp(dir);
  } catch {
    // Ignore transient Windows AV locks on freshly compiled temporary .exe files
  }
}

function makeMinimalPe(machine) {
  const buf = Buffer.alloc(0x80, 0);
  buf[0] = 0x4d; // 'M'
  buf[1] = 0x5a; // 'Z'
  buf.writeUInt32LE(0x40, 0x3c); // e_lfanew -> 0x40
  buf[0x40] = 0x50; // 'P'
  buf[0x41] = 0x45; // 'E'
  buf[0x42] = 0x00;
  buf[0x43] = 0x00;
  buf.writeUInt16LE(machine, 0x44);
  return buf;
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

async function waitForCondition(predicate, timeoutMs = 8000, intervalMs = 50) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return predicate();
}

function extractYamlRunBlocks(yamlSection) {
  const lines = String(yamlSection || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const blocks = [];

  for (let i = 0; i < lines.length; i++) {
    const m = /^([ \t]*)run:\s*(.*)$/.exec(lines[i]);
    if (!m) continue;
    const keyIndent = m[1].length;
    const rest = m[2].trim();

    if (/^[|>][+-]?$/.test(rest)) {
      const bodyLines = [];
      let blockIndent = null;
      for (let j = i + 1; j < lines.length; j++) {
        const line = lines[j];
        if (!line.trim()) {
          bodyLines.push('');
          continue;
        }
        const indent = line.length - line.trimStart().length;
        if (blockIndent === null) {
          if (indent <= keyIndent) break;
          blockIndent = indent;
        } else if (indent < blockIndent) {
          break;
        }
        bodyLines.push(line.slice(blockIndent));
        i = j;
      }
      blocks.push(bodyLines.join('\n'));
    } else if (rest) {
      blocks.push(rest);
    }
  }

  return blocks;
}

test('#253: createDeterministicZip produces readable, CRC-verified, order-independent deterministic ZIP archives', () => {
  const entriesA = [
    { name: 'b/second.txt', data: Buffer.from('hello world '.repeat(50), 'utf8') },
    { name: 'a/first.txt', data: Buffer.from('tiny', 'utf8') },
    { name: 'empty.txt', data: Buffer.alloc(0) },
  ];
  const entriesB = [entriesA[2], entriesA[0], entriesA[1]];

  const zipA = createDeterministicZip(entriesA);
  const zipB = createDeterministicZip(entriesB);
  assert.deepEqual(zipA, zipB, 'ZIP bytes must be deterministic regardless of input ordering');

  const shaA = crypto.createHash('sha256').update(zipA).digest('hex');
  const shaB = crypto.createHash('sha256').update(zipB).digest('hex');
  assert.equal(shaA, shaB);

  const parsed = readZipEntries(zipA);
  assert.deepEqual([...parsed.keys()], ['a/first.txt', 'b/second.txt', 'empty.txt']);
  assert.equal(parsed.get('a/first.txt').toString('utf8'), 'tiny');
  assert.equal(parsed.get('b/second.txt').toString('utf8'), 'hello world '.repeat(50));
  assert.equal(parsed.get('empty.txt').length, 0);

  // Known IEEE 802.3 CRC-32 test vector: "123456789" -> 0xcbf43926
  assert.equal(crc32(Buffer.from('123456789', 'ascii')), 0xcbf43926);

  // Rejects path traversal, backslashes, leading slashes, and duplicate entries
  for (const badName of ['', '../evil.txt', 'a/../b.txt', '/abs.txt', 'dir\\file.txt', 'dir/', 'a//b']) {
    assert.throws(
      () => createDeterministicZip([{ name: badName, data: Buffer.from('x') }]),
      /Unsafe ZIP entry|non-empty string/i,
      `Expected bad entry name ${JSON.stringify(badName)} to throw`
    );
  }
  assert.throws(
    () =>
      createDeterministicZip([
        { name: 'dup.txt', data: Buffer.from('1') },
        { name: 'dup.txt', data: Buffer.from('2') },
      ]),
    /Duplicate ZIP entry/i
  );
});

test('#253: buildWindowsPortableZips enforces version match, PE arch validation, CWD-safe hm.ps1 (no hm.cmd), and deterministic archives', () => {
  const tmpDir1 = makeTempDir('hm-zip-run1-');
  const tmpDir2 = makeTempDir('hm-zip-run2-');
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));

    // Reject --version mismatch against package.json before writing any files
    const mismatchDir = path.join(tmpDir1, 'mismatch-out');
    assert.throws(
      () => buildWindowsPortableZips({ repoRoot: REPO_ROOT, outDir: mismatchDir, version: '9.9.9' }),
      /Version mismatch/i
    );
    assert.equal(fs.existsSync(mismatchDir), false, 'Mismatch must fail before writing output');

    // PE header validation helpers
    const x64Pe = makeMinimalPe(PE_MACHINE_BY_ARCH.x64);
    const arm64Pe = makeMinimalPe(PE_MACHINE_BY_ARCH.arm64);
    assert.equal(readPeMachine(x64Pe), PE_MACHINE_BY_ARCH.x64);
    assert.equal(readPeMachine(arm64Pe), PE_MACHINE_BY_ARCH.arm64);
    assert.equal(readPeMachine(Buffer.from('not-a-pe')), null);
    assert.doesNotThrow(() => assertValidLauncherPe(x64Pe, 'x64'));
    assert.doesNotThrow(() => assertValidLauncherPe(arm64Pe, 'arm64'));
    assert.throws(() => assertValidLauncherPe(x64Pe, 'arm64'), /does not match target arch/i);
    assert.throws(() => assertValidLauncherPe(arm64Pe, 'x64'), /does not match target arch/i);
    assert.throws(() => assertValidLauncherPe(Buffer.from('MZ-invalid'), 'x64'), /not a valid Windows PE/i);

    const x64ExePath = path.join(tmpDir1, 'stub-x64.exe');
    const arm64ExePath = path.join(tmpDir1, 'stub-arm64.exe');
    const badPePath = path.join(tmpDir1, 'not-pe.exe');
    fs.writeFileSync(x64ExePath, x64Pe);
    fs.writeFileSync(arm64ExePath, arm64Pe);
    fs.writeFileSync(badPePath, Buffer.from('plain text'));

    // Reject --launcher-exe with --arch all, mismatched PE arch, or non-PE binary
    assert.throws(
      () =>
        buildWindowsPortableZips({
          repoRoot: REPO_ROOT,
          outDir: tmpDir1,
          arch: 'all',
          launcherExePath: x64ExePath,
        }),
      /--launcher-exe cannot be used with --arch all/i
    );
    assert.throws(
      () =>
        buildWindowsPortableZips({
          repoRoot: REPO_ROOT,
          outDir: tmpDir1,
          arch: 'all',
          launcherExeX64Path: arm64ExePath,
          launcherExeArm64Path: arm64ExePath,
        }),
      /does not match target arch/i
    );
    assert.throws(
      () =>
        buildWindowsPortableZips({
          repoRoot: REPO_ROOT,
          outDir: tmpDir1,
          arch: 'x64',
          launcherExePath: badPePath,
        }),
      /not a valid Windows PE/i
    );

    const checksumsOut = path.join(tmpDir1, 'SHA256SUMS.txt');
    const run1 = buildWindowsPortableZips({
      repoRoot: REPO_ROOT,
      outDir: tmpDir1,
      arch: 'all',
      launcherExeX64Path: x64ExePath,
      launcherExeArm64Path: arm64ExePath,
      writeChecksumsPath: checksumsOut,
    });
    const run2 = buildWindowsPortableZips({
      repoRoot: REPO_ROOT,
      outDir: tmpDir2,
      arch: 'all',
      launcherExeX64Path: x64ExePath,
      launcherExeArm64Path: arm64ExePath,
    });

    assert.equal(run1.version, pkg.version);
    assert.equal(run1.artifacts.length, SUPPORTED_WIN_ARCHES.length);
    assert.ok(fs.existsSync(checksumsOut), '--write-checksums must write SHA256SUMS.txt');

    const x64Run1 = run1.artifacts.find((a) => a.arch === 'x64');
    const arm64Run1 = run1.artifacts.find((a) => a.arch === 'arm64');
    const x64Run2 = run2.artifacts.find((a) => a.arch === 'x64');

    assert.ok(x64Run1 && arm64Run1 && x64Run2);
    assert.equal(x64Run1.hasNativeExe, true);
    assert.equal(arm64Run1.hasNativeExe, true);
    assert.equal(x64Run1.filename, getWinZipFilename(pkg.version, 'x64'));
    assert.equal(arm64Run1.filename, getWinZipFilename(pkg.version, 'arm64'));
    assert.equal(x64Run1.sha256, x64Run2.sha256, 'Repeated zip builds must yield identical SHA-256');
    assert.notEqual(
      x64Run1.sha256,
      arm64Run1.sha256,
      'x64 and arm64 archives must carry distinct arch metadata/launchers and distinct SHA-256 digests'
    );

    // Generated SHA256SUMS.txt feeds cleanly into parseChecksumsForWinZips
    const parsedSums = parseChecksumsForWinZips(fs.readFileSync(checksumsOut, 'utf8'), pkg.version);
    assert.equal(parsedSums.sha256X64, x64Run1.sha256Upper);
    assert.equal(parsedSums.sha256Arm64, arm64Run1.sha256Upper);

    const zipBuf = fs.readFileSync(x64Run1.outPath);
    const actualSha = crypto.createHash('sha256').update(zipBuf).digest('hex');
    assert.equal(actualSha, x64Run1.sha256);

    const entries = readZipEntries(zipBuf);
    assert.equal(entries.has('hm.cmd'), false, 'Portable zip must not ship hm.cmd (%* reparsing risk)');
    for (const required of [
      'hm.exe',
      'hm.ps1',
      'PORTABLE-META.json',
      'package.json',
      'bin/hm.js',
      'catalog/registry.json',
      'man/hm.1',
      'README.md',
      'LICENSE',
      'CHANGELOG.md',
    ]) {
      assert.ok(entries.has(required), `Windows portable zip missing required entry "${required}"`);
    }

    assert.equal(readPeMachine(entries.get('hm.exe')), PE_MACHINE_BY_ARCH.x64);
    const arm64Entries = readZipEntries(fs.readFileSync(arm64Run1.outPath));
    assert.equal(readPeMachine(arm64Entries.get('hm.exe')), PE_MACHINE_BY_ARCH.arm64);

    const x64Meta = JSON.parse(entries.get('PORTABLE-META.json').toString('utf8'));
    assert.deepEqual(x64Meta, {
      name: 'harness-mgr',
      version: pkg.version,
      platform: 'win32',
      arch: 'x64',
    });
    assert.equal(JSON.parse(arm64Entries.get('PORTABLE-META.json').toString('utf8')).arch, 'arm64');

    // Verify hardened CWD-safe hm.ps1 (explicit absolute PATH scan, File.Exists try/catch, ProcessStartInfo quoting)
    const ps1Text = entries.get('hm.ps1').toString('utf8');
    assert.equal(ps1Text, buildHmPs1Launcher().toString('utf8'));
    assert.ok(ps1Text.includes('\r\n'), 'hm.ps1 must use CRLF line endings');
    assert.ok(!ps1Text.includes('Get-Command'), 'hm.ps1 must not call Get-Command (CWD/relative PATH safety)');
    assert.ok(ps1Text.includes("$env:PATH -split ';'"));
    assert.ok(ps1Text.includes('[System.IO.File]::Exists($candidate)'));
    assert.ok(ps1Text.includes('System.Diagnostics.ProcessStartInfo'));
    assert.ok(ps1Text.includes("function Quote-WinArg"));

    // Verify zero disallowed files (test/, docs/, scripts/, .github/, packaging/, .env, etc.)
    const repoFiles = collectPortableRepoFiles(REPO_ROOT);
    assert.equal(entries.size, repoFiles.length + 3);
    for (const name of entries.keys()) {
      assert.ok(!name.startsWith('test/'), `Disallowed test file in zip: ${name}`);
      assert.ok(!name.startsWith('docs/'), `Disallowed docs file in zip: ${name}`);
      assert.ok(!name.startsWith('scripts/'), `Disallowed scripts file in zip: ${name}`);
      assert.ok(!name.startsWith('.github/'), `Disallowed .github file in zip: ${name}`);
      assert.ok(!name.startsWith('packaging/'), `Disallowed packaging file in zip: ${name}`);
    }
  } finally {
    safeRmDir(tmpDir1);
    safeRmDir(tmpDir2);
  }
});

test('#253: Windows hm.exe and hm.ps1 resist CWD node.exe shadowing, preserve !/metachars, and terminate child node.exe on PID kill', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows-only live launcher, .NET ZipFile, and Job Object verification');
    return;
  }

  const tmpDir = makeTempDir('hm-win-live-253-');
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    const compiler = resolveRoslynCompiler();
    const hostArch = process.arch === 'arm64' ? 'arm64' : 'x64';

    let x64ExePath = null;
    let arm64ExePath = null;
    if (compiler.ok) {
      const launchers1 = buildWindowsLaunchers({ arch: 'all', outDir: path.join(tmpDir, 'l1') });
      const launchers2 = buildWindowsLaunchers({ arch: hostArch, outDir: path.join(tmpDir, 'l2') });
      const l1x64 = launchers1.artifacts.find((a) => a.arch === 'x64');
      const l1arm64 = launchers1.artifacts.find((a) => a.arch === 'arm64');
      const l1Host = launchers1.artifacts.find((a) => a.arch === hostArch);
      const l2Host = launchers2.artifacts[0];
      assert.equal(l1Host.sha256, l2Host.sha256, 'Compiled hm.exe must be deterministic across builds');
      assert.equal(l1x64.machine, PE_MACHINE_BY_ARCH.x64);
      assert.equal(l1arm64.machine, PE_MACHINE_BY_ARCH.arm64);
      x64ExePath = l1x64.outPath;
      arm64ExePath = l1arm64.outPath;
    }

    const zipRes = buildWindowsPortableZips({
      repoRoot: REPO_ROOT,
      outDir: path.join(tmpDir, 'dist'),
      arch: 'all',
      launcherExeX64Path: x64ExePath,
      launcherExeArm64Path: arm64ExePath,
    });

    const hostZip = zipRes.artifacts.find((a) => a.arch === hostArch);
    assert.ok(hostZip);

    // Extract into a path containing BOTH spaces AND '!' via native .NET ZipFile
    const extractDir = path.join(tmpDir, 'extract ! dir');
    const psExe = fs.existsSync('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
      ? 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
      : 'pwsh';
    const psCmd = [
      "$ErrorActionPreference = 'Stop'",
      'Add-Type -AssemblyName System.IO.Compression.FileSystem',
      `[System.IO.Compression.ZipFile]::ExtractToDirectory('${hostZip.outPath.replace(/'/g, "''")}', '${extractDir.replace(/'/g, "''")}')`,
    ].join('; ');
    const expandRes = spawnSync(psExe, ['-NoProfile', '-Command', psCmd], {
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: 20_000,
    });
    assert.equal(expandRes.status, 0, expandRes.stderr || expandRes.stdout);

    // Decoy CWD containing malicious/corrupt node.exe & where.exe, disconnected drive Q:\tools, and relative `.` in PATH
    const decoyCwd = path.join(tmpDir, 'decoy-cwd');
    fs.mkdirSync(decoyCwd, { recursive: true });
    fs.writeFileSync(path.join(decoyCwd, 'node.exe'), 'CORRUPT_DECOY_NODE', 'ascii');
    fs.writeFileSync(path.join(decoyCwd, 'where.exe'), 'CORRUPT_DECOY_WHERE', 'ascii');
    // #431: every child below is a packaged-launcher fixture, and some are force-killed (Job Object,
    // SIGKILL); none of them may write V8 coverage JSON.
    const hostileEnv = {
      ...withoutV8Coverage(),
      PATH: `.;.\\;Q:\\hm-disconnected-drive\\bin;${process.env.PATH || process.env.Path || ''}`,
    };

    // 1. hm.ps1 skips disconnected drives & decoy CWD and preserves empty, quoted, backslash, and metachar args under Windows PowerShell 5.1
    const psVer = spawnSync(
      psExe,
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(extractDir, 'hm.ps1'), '--version'],
      {
        cwd: decoyCwd,
        env: hostileEnv,
        encoding: 'utf8',
        shell: false,
        windowsHide: true,
        timeout: 15_000,
      }
    );
    assert.equal(psVer.status, 0, `hm.ps1 failed from decoy CWD:\n${psVer.stderr || psVer.stdout}`);
    assert.equal(psVer.stdout.trim(), `hm v${pkg.version}`);

    const echoDir = path.join(tmpDir, 'ps-echo-test');
    fs.mkdirSync(path.join(echoDir, 'bin'), { recursive: true });
    fs.copyFileSync(path.join(extractDir, 'hm.ps1'), path.join(echoDir, 'hm.ps1'));
    fs.writeFileSync(
      path.join(echoDir, 'bin', 'hm.js'),
      'process.stdout.write(JSON.stringify(process.argv.slice(2)));',
      'utf8'
    );
    const psEchoCmd = `& '${path.join(echoDir, 'hm.ps1').replace(/'/g, "''")}' '' 'a"b' 'a!b&c' 'C:\\dir\\'`;
    const psArgEcho = spawnSync(psExe, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psEchoCmd], {
      cwd: decoyCwd,
      env: hostileEnv,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: 15_000,
    });
    assert.equal(psArgEcho.status, 0, `hm.ps1 arg-echo failed:\n${psArgEcho.stderr || psArgEcho.stdout}`);
    assert.deepEqual(JSON.parse(psArgEcho.stdout), ['', 'a"b', 'a!b&c', 'C:\\dir\\']);

    if (compiler.ok) {
      // 2. Native hm.exe works from decoy CWD and preserves metacharacters verbatim
      const exeVer = spawnSync(path.join(extractDir, 'hm.exe'), ['--version'], {
        cwd: decoyCwd,
        env: hostileEnv,
        encoding: 'utf8',
        shell: false,
        windowsHide: true,
        timeout: 15_000,
      });
      assert.equal(exeVer.status, 0, `hm.exe failed from decoy CWD:\n${exeVer.stderr || exeVer.stdout}`);
      assert.equal(exeVer.stdout.trim(), `hm v${pkg.version}`);

      const exeMetaArg = spawnSync(path.join(extractDir, 'hm.exe'), ['help', 'a!b&c|d'], {
        cwd: decoyCwd,
        env: hostileEnv,
        encoding: 'utf8',
        shell: false,
        windowsHide: true,
        timeout: 15_000,
      });
      assert.equal(exeMetaArg.status, 2);
      assert.ok(
        (exeMetaArg.stderr + exeMetaArg.stdout).includes('a!b&c|d'),
        `Expected literal 'a!b&c|d' from hm.exe, got: ${exeMetaArg.stderr || exeMetaArg.stdout}`
      );

      // 3. Detached child survives normal hm.exe exit (KILL_ON_JOB_CLOSE cleared before job close)
      const detachDir = path.join(tmpDir, 'detach-survive-test');
      fs.mkdirSync(path.join(detachDir, 'bin'), { recursive: true });
      const detachExe = path.join(detachDir, 'hm.exe');
      fs.copyFileSync(path.join(extractDir, 'hm.exe'), detachExe);
      const detachedPidFile = path.join(detachDir, 'detached.pid');
      fs.writeFileSync(
        path.join(detachDir, 'bin', 'hm.js'),
        [
          "const fs = require('node:fs');",
          "const { spawn } = require('node:child_process');",
          "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { detached: true, stdio: 'ignore', windowsHide: true });",
          `fs.writeFileSync(${JSON.stringify(detachedPidFile)}, String(child.pid), 'utf8');`,
          'child.unref();',
          'process.exit(0);',
        ].join('\n'),
        'utf8'
      );

      let detachedPid = null;
      try {
        const detachRes = spawnSync(detachExe, [], {
          cwd: decoyCwd,
          env: hostileEnv,
          encoding: 'utf8',
          shell: false,
          windowsHide: true,
          timeout: 15_000,
        });
        assert.equal(detachRes.status, 0, detachRes.stderr || detachRes.stdout);
        detachedPid = Number.parseInt(fs.readFileSync(detachedPidFile, 'utf8').trim(), 10);
        assert.ok(Number.isInteger(detachedPid) && detachedPid > 0);
        // Wait briefly to confirm OS job close did NOT terminate the detached process
        await new Promise((resolve) => setTimeout(resolve, 400));
        assert.equal(
          isPidAlive(detachedPid),
          true,
          `Detached child (PID ${detachedPid}) should survive normal hm.exe exit`
        );
      } finally {
        if (detachedPid && isPidAlive(detachedPid)) {
          try {
            process.kill(detachedPid, 'SIGKILL');
          } catch {
            // Already exited
          }
        }
      }

      // 4. Job Object lifetime test: force-killing hm.exe by PID must terminate its foreground child node.exe
      const jobTestDir = path.join(tmpDir, 'job-kill-test');
      fs.mkdirSync(path.join(jobTestDir, 'bin'), { recursive: true });
      const copiedExe = path.join(jobTestDir, 'hm.exe');
      fs.copyFileSync(path.join(extractDir, 'hm.exe'), copiedExe);
      const pidFile = path.join(jobTestDir, 'child.pid');
      fs.writeFileSync(
        path.join(jobTestDir, 'bin', 'hm.js'),
        [
          "const fs = require('node:fs');",
          `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), 'utf8');`,
          'setInterval(() => {}, 1000);',
        ].join('\n'),
        'utf8'
      );

      const launcherProc = spawn(copiedExe, [], {
        cwd: decoyCwd,
        env: hostileEnv,
        stdio: 'ignore',
        shell: false,
        windowsHide: true,
      });

      let childPid = null;
      try {
        const pidWritten = await waitForCondition(() => {
          if (!fs.existsSync(pidFile)) return false;
          const raw = fs.readFileSync(pidFile, 'utf8').trim();
          const n = Number.parseInt(raw, 10);
          if (Number.isInteger(n) && n > 0) {
            childPid = n;
            return true;
          }
          return false;
        }, 10_000);
        assert.equal(pidWritten, true, 'Child node.exe did not report its PID in time');
        assert.ok(childPid && isPidAlive(childPid), 'Child node.exe must be alive before killing hm.exe');

        // Force-kill hm.exe by PID
        launcherProc.kill('SIGKILL');
        const childDied = await waitForCondition(() => !isPidAlive(childPid), 8_000);
        assert.equal(
          childDied,
          true,
          `Child node.exe (PID ${childPid}) remained alive after hm.exe was force-killed`
        );
      } finally {
        try {
          launcherProc.kill('SIGKILL');
        } catch {
          // Already exited
        }
        if (childPid && isPidAlive(childPid)) {
          try {
            process.kill(childPid, 'SIGKILL');
          } catch {
            // Already exited
          }
        }
      }
    }
  } finally {
    safeRmDir(tmpDir);
  }
});

test('#253: build-windows-zip CLI supports --json, --arch, --write-checksums, --help, and clean error exits', () => {
  const tmpDir = makeTempDir('hm-zip-cli-');
  try {
    const scriptPath = path.join(REPO_ROOT, 'scripts', 'build-windows-zip.mjs');
    const sumsPath = path.join(tmpDir, 'SHA256SUMS.txt');
    const res = spawnSync(
      process.execPath,
      [scriptPath, '--arch', 'x64', '--out-dir', tmpDir, '--write-checksums', sumsPath, '--json'],
      { cwd: REPO_ROOT, encoding: 'utf8', shell: false, windowsHide: true }
    );
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.artifacts.length, 1);
    assert.equal(parsed.artifacts[0].arch, 'x64');
    assert.ok(fs.existsSync(parsed.artifacts[0].outPath));
    assert.ok(fs.readFileSync(sumsPath, 'utf8').includes(parsed.artifacts[0].sha256));

    const helpRes = spawnSync(process.execPath, [scriptPath, '--help'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
    });
    assert.equal(helpRes.status, 0);
    assert.match(helpRes.stdout, /--out-dir/);
    assert.match(helpRes.stdout, /--launcher-exe-x64/);
    assert.match(helpRes.stdout, /--write-checksums/);

    assert.ok(parseZipCliArgs(['--unknown']).error);
    assert.ok(parseZipCliArgs(['--arch']).error);

    const badArch = spawnSync(process.execPath, [scriptPath, '--arch', 'mips'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
    });
    assert.equal(badArch.status, 1);
    assert.match(badArch.stderr, /Invalid arch/i);

    const badVersion = spawnSync(process.execPath, [scriptPath, '--version', '9.9.9', '--out-dir', tmpDir], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
    });
    assert.equal(badVersion.status, 1);
    assert.match(badVersion.stderr, /Version mismatch/i);
  } finally {
    safeRmDir(tmpDir);
  }
});

test('#253: renderWingetManifests produces valid synchronized manifests with ARM64 MinimumOSVersion 10.0.22000.0, zero placeholders, and rejects malformed inputs', () => {
  const rendered = renderWingetManifests({
    version: '2.10.0',
    releaseDate: '2026-12-10',
    sha256X64: SAMPLE_SHA_X64,
    sha256Arm64: SAMPLE_SHA_ARM64,
    repoSlug: DEFAULT_REPO_SLUG,
  });

  assert.equal(PACKAGE_IDENTIFIER, 'LittleDogInds.HarnessManager');
  assert.deepEqual(Object.keys(rendered.files).sort(), [
    'LittleDogInds.HarnessManager.installer.yaml',
    'LittleDogInds.HarnessManager.locale.en-US.yaml',
    'LittleDogInds.HarnessManager.yaml',
  ]);

  // Zero placeholders and LF-only endings across all 3 manifests
  for (const [filename, content] of Object.entries(rendered.files)) {
    assert.ok(!content.includes(SHA256_PLACEHOLDER), `${filename} must not contain ${SHA256_PLACEHOLDER}`);
    assert.ok(!content.includes('\r'), `${filename} must use LF line endings`);
    assert.ok(content.endsWith('\n'), `${filename} must end with trailing newline`);
    assert.equal(extractTopLevelYamlScalar(content, 'PackageIdentifier').value, PACKAGE_IDENTIFIER);
    assert.equal(extractTopLevelYamlScalar(content, 'PackageVersion').value, '2.10.0');
    assert.equal(extractTopLevelYamlScalar(content, 'ManifestVersion').value, MANIFEST_VERSION);
  }

  assert.equal(extractTopLevelYamlScalar(rendered.versionYaml, 'ManifestType').value, 'version');
  assert.equal(extractTopLevelYamlScalar(rendered.localeYaml, 'ManifestType').value, 'defaultLocale');
  assert.equal(
    extractTopLevelYamlScalar(rendered.localeYaml, 'ReleaseNotesUrl').value,
    'https://github.com/littledog-inds/harness-mgr/releases/tag/v2.10.0'
  );
  assert.equal(extractTopLevelYamlScalar(rendered.installerYaml, 'ManifestType').value, 'installer');
  assert.equal(extractTopLevelYamlScalar(rendered.installerYaml, 'ReleaseDate').value, '2026-12-10');
  assert.equal(extractTopLevelYamlScalar(rendered.installerYaml, 'MinimumOSVersion').value, '10.0.17763.0');
  assert.equal(extractTopLevelYamlScalar(rendered.installerYaml, 'InstallerType').value, 'zip');
  assert.equal(extractTopLevelYamlScalar(rendered.installerYaml, 'NestedInstallerType').value, 'portable');
  assert.ok(rendered.installerYaml.includes('RelativeFilePath: hm.exe'));
  assert.ok(rendered.installerYaml.includes('PackageIdentifier: OpenJS.NodeJS.LTS'));
  assert.ok(rendered.installerYaml.includes('MinimumVersion: 20.0.0'));
  assert.ok(
    rendered.installerYaml.includes('  - Architecture: arm64\n    MinimumOSVersion: 10.0.22621.0\n'),
    'arm64 installer must declare Windows 11 22H2 MinimumOSVersion 10.0.22621.0'
  );
  assert.ok(
    rendered.installerYaml.includes(
      `InstallerUrl: ${buildInstallerUrl('2.10.0', 'x64', DEFAULT_REPO_SLUG)}`
    )
  );
  assert.ok(
    rendered.installerYaml.includes(
      `InstallerUrl: ${buildInstallerUrl('2.10.0', 'arm64', DEFAULT_REPO_SLUG)}`
    )
  );
  assert.ok(rendered.installerYaml.includes(`InstallerSha256: ${SAMPLE_SHA_X64.toUpperCase()}`));
  assert.ok(rendered.installerYaml.includes(`InstallerSha256: ${SAMPLE_SHA_ARM64.toUpperCase()}`));

  // Reject identical x64 and arm64 digests
  assert.throws(
    () =>
      renderWingetManifests({
        version: '2.10.0',
        releaseDate: '2026-12-10',
        sha256X64: SAMPLE_SHA_X64,
        sha256Arm64: SAMPLE_SHA_X64.toUpperCase(),
      }),
    /must be distinct digests/i
  );

  // Rejects invalid options, versions, dates, hashes, placeholders, repos, URLs, and YAML injection
  assert.throws(() => renderWingetManifests(null), /options object/i);

  for (const badVersion of ['', 'v2.9.1', '2.9', '02.9.1', '2.9.1\nEvil: true', '2.9.1 # comment']) {
    assert.throws(
      () =>
        renderWingetManifests({
          version: badVersion,
          releaseDate: '2026-12-08',
          sha256X64: SAMPLE_SHA_X64,
          sha256Arm64: SAMPLE_SHA_ARM64,
        }),
      /Invalid version/i
    );
  }

  for (const badDate of ['', '2026-02-30', '2026-13-01', '12-08-2026', '2026-12-08\nFoo: bar']) {
    assert.throws(
      () =>
        renderWingetManifests({
          version: '2.9.1',
          releaseDate: badDate,
          sha256X64: SAMPLE_SHA_X64,
          sha256Arm64: SAMPLE_SHA_ARM64,
        }),
      /Invalid releaseDate/i
    );
  }

  for (const badSha of [
    '',
    SHA256_PLACEHOLDER,
    'abc',
    'a'.repeat(63),
    'a'.repeat(65),
    'z'.repeat(64),
    `${'a'.repeat(64)}\nEvil: 1`,
  ]) {
    assert.throws(
      () =>
        renderWingetManifests({
          version: '2.9.1',
          releaseDate: '2026-12-08',
          sha256X64: badSha,
          sha256Arm64: SAMPLE_SHA_ARM64,
        }),
      /Invalid sha256X64/i
    );
    assert.throws(
      () =>
        renderWingetManifests({
          version: '2.9.1',
          releaseDate: '2026-12-08',
          sha256X64: SAMPLE_SHA_X64,
          sha256Arm64: badSha,
        }),
      /Invalid sha256Arm64/i
    );
  }

  for (const badUrl of [
    'http://github.com/littledog-inds/harness-mgr/releases/download/v2.9.1/harness-mgr-v2.9.1-win-x64.zip',
    'https://evil.example/littledog-inds/harness-mgr/releases/download/v2.9.1/harness-mgr-v2.9.1-win-x64.zip',
    'https://user:pass@github.com/littledog-inds/harness-mgr/releases/download/v2.9.1/harness-mgr-v2.9.1-win-x64.zip',
    'https://github.com/littledog-inds/harness-mgr/releases/download/v2.9.1/harness-mgr-v2.9.1-win-x64.zip?raw=1',
    'https://github.com/littledog-inds/harness-mgr/releases/download/v2.9.0/harness-mgr-v2.9.0-win-x64.zip',
    'https://github.com/littledog-inds/harness-mgr/releases/download/v2.9.1/harness-mgr-v2.9.1-win-arm64.zip',
  ]) {
    assert.throws(
      () =>
        renderWingetManifests({
          version: '2.9.1',
          releaseDate: '2026-12-08',
          sha256X64: SAMPLE_SHA_X64,
          sha256Arm64: SAMPLE_SHA_ARM64,
          x64Url: badUrl,
        }),
      /Invalid installerUrl/i
    );
  }
});

test('#253: parseChecksumsForWinZips and update-winget-manifests CLI require separate x64/arm64 digests and pass live winget validate', () => {
  const checksums = [
    `${'c'.repeat(64)}  harness-mgr-2.10.0.tgz`,
    `${SAMPLE_SHA_X64}  harness-mgr-v2.10.0-win-x64.zip`,
    `${SAMPLE_SHA_ARM64} *dist/harness-mgr-v2.10.0-win-arm64.zip`,
  ].join('\n');

  const parsed = parseChecksumsForWinZips(checksums, '2.10.0');
  assert.equal(parsed.sha256X64, SAMPLE_SHA_X64.toUpperCase());
  assert.equal(parsed.sha256Arm64, SAMPLE_SHA_ARM64.toUpperCase());

  assert.throws(
    () => parseChecksumsForWinZips(`${SAMPLE_SHA_X64}  harness-mgr-v2.10.0-win-x64.zip`, '2.10.0'),
    /Missing SHA-256 entry/i
  );
  assert.throws(
    () =>
      parseChecksumsForWinZips(
        [
          `${SAMPLE_SHA_X64}  harness-mgr-v2.10.0-win-x64.zip`,
          `${SAMPLE_SHA_ARM64}  harness-mgr-v2.10.0-win-x64.zip`,
          `${SAMPLE_SHA_ARM64}  harness-mgr-v2.10.0-win-arm64.zip`,
        ].join('\n'),
        '2.10.0'
      ),
    /Conflicting SHA-256/i
  );

  // Single --sha256 flag and conflicting --checksums + --sha256-* must be rejected
  assert.ok(parseWingetCliArgs(['--sha256', SAMPLE_SHA_X64]).error);
  assert.match(
    parseWingetCliArgs(['--checksums', 'SHA256SUMS.txt', '--sha256-x64', SAMPLE_SHA_X64]).error || '',
    /Conflicting options/i
  );
  assert.match(
    parseWingetCliArgs(['--checksums', 'SHA256SUMS.txt', '--sha256-arm64', SAMPLE_SHA_ARM64]).error || '',
    /Conflicting options/i
  );

  const tmpDir = makeTempDir('hm-winget-cli-');
  try {
    const checksumsPath = path.join(tmpDir, 'SHA256SUMS.txt');
    const outDir = path.join(tmpDir, 'manifests');
    fs.writeFileSync(checksumsPath, `${checksums}\n`, 'utf8');

    const scriptPath = path.join(REPO_ROOT, 'scripts', 'update-winget-manifests.mjs');
    const writeRes = spawnSync(
      process.execPath,
      [
        scriptPath,
        '--version',
        '2.10.0',
        '--release-date',
        '2026-12-10',
        '--checksums',
        checksumsPath,
        '--out-dir',
        outDir,
      ],
      { cwd: REPO_ROOT, encoding: 'utf8', shell: false, windowsHide: true }
    );
    assert.equal(writeRes.status, 0, writeRes.stderr || writeRes.stdout);

    // Live winget validate on the rendered zero-placeholder manifests
    if (process.platform === 'win32') {
      const wingetCheck = spawnSync('where.exe', ['winget'], {
        encoding: 'utf8',
        shell: false,
        windowsHide: true,
      });
      if (wingetCheck.status === 0) {
        const validateRes = spawnSync('winget', ['validate', '--manifest', outDir], {
          encoding: 'utf8',
          shell: false,
          windowsHide: true,
          timeout: 20_000,
        });
        assert.equal(
          validateRes.status,
          0,
          `winget validate failed:\n${validateRes.stdout}\n${validateRes.stderr}`
        );
      }
    }

    // --check passes on freshly written manifests
    const checkOk = spawnSync(
      process.execPath,
      [
        scriptPath,
        '--version',
        '2.10.0',
        '--release-date',
        '2026-12-10',
        '--checksums',
        checksumsPath,
        '--out-dir',
        outDir,
        '--check',
      ],
      { cwd: REPO_ROOT, encoding: 'utf8', shell: false, windowsHide: true }
    );
    assert.equal(checkOk.status, 0, checkOk.stderr || checkOk.stdout);

    // Mutate installer manifest -> --check fails cleanly
    const installerPath = path.join(outDir, WINGET_MANIFEST_FILENAMES.installer);
    fs.writeFileSync(
      installerPath,
      fs.readFileSync(installerPath, 'utf8').replace(SAMPLE_SHA_X64.toUpperCase(), SHA256_PLACEHOLDER),
      'utf8'
    );
    const checkFail = updateWingetManifests({
      version: '2.10.0',
      releaseDate: '2026-12-10',
      sha256X64: SAMPLE_SHA_X64,
      sha256Arm64: SAMPLE_SHA_ARM64,
      outDir,
      check: true,
    });
    assert.equal(checkFail.ok, false);
    assert.ok(checkFail.mismatches.some((m) => m.includes(WINGET_MANIFEST_FILENAMES.installer)));

    // --help exits 0; missing one arch hash exits 2
    const helpRes = spawnSync(process.execPath, [scriptPath, '--help'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
    });
    assert.equal(helpRes.status, 0);
    assert.match(helpRes.stdout, /--checksums/);
    assert.ok(!helpRes.stdout.includes('--sha256 <'));

    assert.ok(parseWingetCliArgs(['--unknown']).error);
    const missingArm64 = spawnSync(
      process.execPath,
      [scriptPath, '--version', '2.10.0', '--sha256-x64', SAMPLE_SHA_X64],
      { cwd: REPO_ROOT, encoding: 'utf8', shell: false, windowsHide: true }
    );
    assert.equal(missingArm64.status, 2);
  } finally {
    safeRmDir(tmpDir);
  }
});

test('#253: tracked packaging/winget/manifests stay honest templates for pre-ZIP v2.9.1 and pass checkVersionSync', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const changelogText = fs.readFileSync(path.join(REPO_ROOT, 'CHANGELOG.md'), 'utf8');
  const manifestsDir = path.join(REPO_ROOT, 'packaging', 'winget', 'manifests');

  const manifestEntries = Object.values(WINGET_MANIFEST_FILENAMES).map((name) => {
    const filePath = path.join(manifestsDir, name);
    const content = fs.readFileSync(filePath, 'utf8');
    assert.ok(!content.includes('\r'), `${name} must use LF line endings`);
    return { file: `packaging/winget/manifests/${name}`, content };
  });

  const installerContent = manifestEntries.find((m) => m.file.endsWith('.installer.yaml')).content;
  assert.ok(installerContent.includes('PackageIdentifier: OpenJS.NodeJS.LTS'));
  assert.ok(
    installerContent.includes('  - Architecture: arm64\n    MinimumOSVersion: 10.0.22621.0\n'),
    'Tracked installer manifest must set arm64 MinimumOSVersion: 10.0.22621.0'
  );
  if (pkg.version === '2.9.1') {
    assert.ok(
      installerContent.includes(SHA256_PLACEHOLDER),
      'v2.9.1 predates Windows ZIP release assets and must remain a clearly marked template'
    );
  }

  const syncRes = checkVersionSync({
    pkgVersion: pkg.version,
    changelogText,
    wingetManifests: manifestEntries,
  });
  assert.equal(syncRes.ok, true, syncRes.errors.join('\n'));
});

test('#253: release.yml, ci.yml, and packaging/winget/README.md wire native hm.exe launchers, Windows zips, SHA256SUMS, provenance, winget validate, and gated winget-publish safely', () => {
  const releaseYml = fs.readFileSync(
    path.join(REPO_ROOT, '.github', 'workflows', 'release.yml'),
    'utf8'
  );
  const ciYml = fs.readFileSync(
    path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml'),
    'utf8'
  );
  const wingetReadme = fs.readFileSync(
    path.join(REPO_ROOT, 'packaging', 'winget', 'README.md'),
    'utf8'
  );

  // Native launcher build job precedes release, keeps 30-day artifact retention, and passes verified SHA-256 outputs
  const launcherJobIdx = releaseYml.indexOf('\n  build-windows-launchers:\n');
  const releaseJobIdx = releaseYml.indexOf('\n  release:\n');
  assert.notEqual(launcherJobIdx, -1, 'release.yml must define build-windows-launchers job');
  assert.ok(launcherJobIdx < releaseJobIdx, 'build-windows-launchers must appear before release');
  const nextJob = releaseYml.slice(launcherJobIdx + 1).search(/\r?\n {2}[a-z0-9-]+:\r?\n/);
  const launcherJobBlock = releaseYml.slice(launcherJobIdx, launcherJobIdx + 1 + nextJob);
  assert.ok(launcherJobBlock.includes('needs: [advisory-gate]'));
  assert.ok(launcherJobBlock.includes('runs-on: windows-latest'));
  assert.ok(launcherJobBlock.includes('persist-credentials: false'));
  assert.ok(launcherJobBlock.includes('scripts/build-windows-launcher.mjs --arch all'));
  assert.match(launcherJobBlock, /uses: actions\/upload-artifact@[0-9a-f]{40} # v7\./);
  assert.ok(launcherJobBlock.includes('retention-days: 30'));

  // Release job depends on build-windows-launchers, verifies launcher hashes, and bundles hm.exe into both zips
  assert.ok(releaseYml.includes('needs: [advisory-gate, build-windows-launchers, live-e2e, prepublish-e2e]'));
  assert.match(releaseYml, /uses: actions\/download-artifact@[0-9a-f]{40} # v8\./);
  assert.ok(releaseYml.includes('--launcher-exe-x64 "$LAUNCHER_X64"'));
  assert.ok(releaseYml.includes('--launcher-exe-arm64 "$LAUNCHER_ARM64"'));
  assert.ok(releaseYml.includes('win_x64_zip_name: ${{ steps.pack.outputs.win_x64_zip_name }}'));
  assert.ok(releaseYml.includes('win_x64_zip_sha256: ${{ steps.pack.outputs.win_x64_zip_sha256 }}'));
  assert.ok(releaseYml.includes('win_arm64_zip_name: ${{ steps.pack.outputs.win_arm64_zip_name }}'));
  assert.ok(releaseYml.includes('win_arm64_zip_sha256: ${{ steps.pack.outputs.win_arm64_zip_sha256 }}'));
  assert.ok(releaseYml.includes('WIN_X64_ZIP_NAME="harness-mgr-v${PKG_VERSION}-win-x64.zip"'));
  assert.ok(releaseYml.includes('WIN_ARM64_ZIP_NAME="harness-mgr-v${PKG_VERSION}-win-arm64.zip"'));
  assert.ok(releaseYml.includes('sha256sum "$TARBALL_NAME" "$WIN_X64_ZIP_NAME" "$WIN_ARM64_ZIP_NAME" > SHA256SUMS.txt'));

  // Build provenance attestation includes both Windows zips and SHA256SUMS.txt
  const attestIdx = releaseYml.indexOf('uses: actions/attest-build-provenance@');
  assert.notEqual(attestIdx, -1);
  const attestBlock = releaseYml.slice(attestIdx, attestIdx + 400);
  assert.ok(attestBlock.includes('${{ steps.pack.outputs.tarball_path }}'));
  assert.ok(attestBlock.includes('${{ steps.pack.outputs.win_x64_zip_path }}'));
  assert.ok(attestBlock.includes('${{ steps.pack.outputs.win_arm64_zip_path }}'));
  assert.ok(attestBlock.includes('dist/SHA256SUMS.txt'));

  // Release upload includes both Windows zips in both create and recovery paths
  assert.ok(
    releaseYml.includes(
      'for local_file in "$TARBALL_PATH" "$WIN_X64_ZIP_PATH" "$WIN_ARM64_ZIP_PATH" "dist/SHA256SUMS.txt"; do'
    )
  );
  assert.ok(
    releaseYml.includes(
      'args=(release create "$RELEASE_TAG" "$TARBALL_PATH" "$WIN_X64_ZIP_PATH" "$WIN_ARM64_ZIP_PATH" dist/SHA256SUMS.txt'
    )
  );

  // Post-release Windows verification checks hm.exe and hm.ps1 (no hm.cmd) and runs winget validate
  const verifyStepIdx = releaseYml.indexOf('- name: Verify Windows portable zip and validate WinGet manifests');
  assert.notEqual(verifyStepIdx, -1);
  const wingetJobIdx = releaseYml.indexOf('\n  winget-publish:\n');
  assert.notEqual(wingetJobIdx, -1, 'release.yml must define winget-publish job');
  const homebrewJobIdx = releaseYml.indexOf('\n  homebrew-bump:\n');
  assert.notEqual(homebrewJobIdx, -1);
  assert.ok(wingetJobIdx < homebrewJobIdx, 'winget-publish must appear before homebrew-bump');

  const verifyStepBlock = releaseYml.slice(verifyStepIdx, wingetJobIdx);
  assert.ok(verifyStepBlock.includes("Join-Path $extractDir 'hm.exe'"));
  assert.ok(verifyStepBlock.includes("Join-Path $extractDir 'hm.ps1'"));
  assert.ok(!verifyStepBlock.includes('hm.cmd'));
  assert.ok(verifyStepBlock.includes('node scripts/update-winget-manifests.mjs'));
  assert.ok(verifyStepBlock.includes('validate --manifest $manifestDir'));
  assert.ok(verifyStepBlock.includes('Get-Command winget -ErrorAction SilentlyContinue'));

  // winget-publish job is guarded, runs on windows-latest, validates, and submits via wingetcreate
  const wingetJobBlock = releaseYml.slice(wingetJobIdx, homebrewJobIdx);
  assert.ok(wingetJobBlock.includes('needs: [release, post-release-verify]'));
  assert.ok(wingetJobBlock.includes("if: needs.release.outputs.prerelease != 'true'"));
  assert.ok(wingetJobBlock.includes('runs-on: windows-latest'));
  assert.ok(wingetJobBlock.includes('contents: read'));
  assert.ok(wingetJobBlock.includes('persist-credentials: false'));
  assert.ok(wingetJobBlock.includes("HAS_WINGET_TOKEN: ${{ secrets.WINGET_GITHUB_TOKEN != '' }}"));
  assert.ok(wingetJobBlock.includes('WINGET_GITHUB_TOKEN: ${{ secrets.WINGET_GITHUB_TOKEN }}'));
  assert.ok(wingetJobBlock.includes('::notice::Skipping WinGet manifest submission:'));
  assert.ok(wingetJobBlock.includes('node scripts/update-winget-manifests.mjs'));
  assert.ok(wingetJobBlock.includes('validate --manifest $manifestDir'));
  assert.ok(wingetJobBlock.includes('Microsoft.WingetCreate'));
  assert.ok(wingetJobBlock.includes('submit `'));

  // CodeQL safety: zero `${{` interpolations inside any `run:` block in launcherJobBlock, verifyStepBlock, or winget-publish
  for (const scriptBody of [
    ...extractYamlRunBlocks(launcherJobBlock),
    ...extractYamlRunBlocks(verifyStepBlock),
    ...extractYamlRunBlocks(wingetJobBlock),
  ]) {
    assert.ok(
      !scriptBody.includes('${{'),
      `WinGet workflow run: block must never interpolate \${{ ... }} directly:\n${scriptBody}`
    );
  }

  // CI validates the actual tracked WinGet manifests on Windows (substituting only placeholders when present)
  assert.ok(ciYml.includes('- name: Validate WinGet manifests (Windows)'));
  assert.ok(ciYml.includes("Copy-Item -LiteralPath (Get-ChildItem -Path .\\packaging\\winget\\manifests -Filter '*.yaml'"));
  assert.ok(ciYml.includes('validate --manifest'));

  // README documents downloading published release SHA256SUMS.txt for submission and local verification separately
  const pkgVersion = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).version;
  const dlIdx = wingetReadme.indexOf('gh release download');
  const submitRenderIdx = wingetReadme.indexOf(`update-winget-manifests.mjs --version ${pkgVersion} --checksums`);
  assert.ok(dlIdx !== -1 && submitRenderIdx !== -1 && dlIdx < submitRenderIdx);
  assert.ok(wingetReadme.includes('--write-checksums dist/SHA256SUMS.txt'));
  assert.ok(wingetReadme.includes('scripts/build-windows-launcher.mjs'));
});
