import { spawn } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DESKTOP_FORCE_SHUTDOWN_MS,
  DESKTOP_GRACEFUL_SHUTDOWN_MS,
  DESKTOP_QUIT_ON_WINDOW_CLOSE_ENV,
  DESKTOP_USER_DATA_DIR_ENV,
  DEV_STOP_GRACE_MS,
  SIGNING_SECRET_ENV,
  buildDesktopLaunchEnv,
  buildServerEnv,
  classifyTaskkillResult,
  desktopServerBundlePath,
  devDesktopPaths,
  devPaths,
  devWebServerBundlePath,
  exitCodeForChildExit,
  exitCodeForSignal,
  isProcessAlive,
  isProcessGroupAlive,
  parseDevMode,
  parseEnvText,
  parsePort,
  resolveElectronBinary,
  resolveSafeDevDesktopPaths,
  resolveSpawn,
  signalProcessTree,
  taskkillInvocation,
  waitForProcessTreesExit,
} from '../../../scripts/dev-local-lib.mjs';

const DEV_LOCAL_SCRIPT = fileURLToPath(new URL('../../../scripts/dev-local.mjs', import.meta.url));
const tempDirs = [];

function tempDir(prefix = 'sl-dev-local-test-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForPidFile(path, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const text = readFileSync(path, 'utf8').trim();
      if (/^\d+$/u.test(text)) return Number(text);
    } catch {
      // not written yet
    }
    await wait(50);
  }
  throw new Error(`timed out waiting for pid file ${path}`);
}

function waitForExit(child, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve({ code: child.exitCode, signal: child.signalCode });
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // already gone
      }
      reject(new Error('timed out waiting for child exit'));
    }, timeoutMs);
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

function createFakeDesktopBuildRoot() {
  const root = tempDir('sl-dev-local-root-');
  const electronDir = join(root, 'apps', 'desktop', 'node_modules', 'electron');
  mkdirSync(join(electronDir, 'dist'), { recursive: true });
  const electronBinary = join(electronDir, 'dist', 'electron');
  writeFileSync(electronBinary, '#!/bin/sh\nexit 0\n', 'utf8');
  chmodSync(electronBinary, 0o755);
  writeFileSync(join(electronDir, 'path.txt'), 'electron', 'utf8');

  const fakeBin = join(root, 'fake-bin');
  mkdirSync(fakeBin, { recursive: true });
  const fakePnpmScript = join(root, 'fake-pnpm.cjs');
  writeFileSync(
    fakePnpmScript,
    `const { spawn } = require('node:child_process');
const fs = require('node:fs');
fs.writeFileSync(process.env.SL_FAKE_PNPM_PIDFILE, String(process.pid));
const child = spawn(process.env.SL_FAKE_NODE, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
fs.writeFileSync(process.env.SL_FAKE_PNPM_CHILD_PIDFILE, String(child.pid));
setInterval(() => {}, 1000);
`,
    'utf8',
  );
  const fakePnpm = join(fakeBin, 'pnpm');
  writeFileSync(
    fakePnpm,
    '#!/bin/sh\nexec "$SL_FAKE_NODE" "$SL_FAKE_PNPM_SCRIPT" "$@"\n',
    'utf8',
  );
  chmodSync(fakePnpm, 0o755);
  return { root, fakeBin, fakePnpmScript };
}

function createCustomDesktopRoot({ pnpmScript, electronScript = '#!/bin/sh\nexit 0\n' }) {
  const root = tempDir('sl-dev-local-root-');
  const electronDir = join(root, 'apps', 'desktop', 'node_modules', 'electron');
  mkdirSync(join(electronDir, 'dist'), { recursive: true });
  const electronBinary = join(electronDir, 'dist', 'electron');
  writeFileSync(electronBinary, electronScript, 'utf8');
  chmodSync(electronBinary, 0o755);
  writeFileSync(join(electronDir, 'path.txt'), 'electron', 'utf8');

  const fakeBin = join(root, 'fake-bin');
  mkdirSync(fakeBin, { recursive: true });
  const fakePnpmScript = join(root, 'pnpm.cjs');
  writeFileSync(fakePnpmScript, pnpmScript, 'utf8');
  const fakePnpm = join(fakeBin, 'pnpm');
  writeFileSync(
    fakePnpm,
    '#!/bin/sh\nexec "$SL_FAKE_NODE" "$SL_FAKE_PNPM_SCRIPT" "$@"\n',
    'utf8',
  );
  chmodSync(fakePnpm, 0o755);
  if (process.platform === 'win32') {
    writeFileSync(
      join(fakeBin, 'pnpm.cmd'),
      `@echo off\r\n"${process.execPath}" "${fakePnpmScript}" %*\r\n`,
      'utf8',
    );
  }
  return { root, fakeBin, fakePnpmScript, electronBinary };
}

function spawnDevLocal(
  root,
  fakeBin,
  fakePnpmScript,
  pidFile,
  childPidFile,
  extraEnv = {},
  nodeArgs = [],
) {
  const inheritedPath = process.env.PATH ?? '';
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    const lower = key.toLowerCase();
    if (lower === 'path' || lower === 'npm_execpath') delete env[key];
  }
  Object.assign(env, {
    PATH: `${fakeBin}${delimiter}${inheritedPath}`,
    SL_FAKE_NODE: process.execPath,
    SL_FAKE_PNPM_SCRIPT: fakePnpmScript,
    SL_FAKE_PNPM_PIDFILE: pidFile,
    SL_FAKE_PNPM_CHILD_PIDFILE: childPidFile,
    ...extraEnv,
  });
  const child = spawn(process.execPath, [...nodeArgs, DEV_LOCAL_SCRIPT], {
    cwd: root,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => {
    output += chunk;
  });
  child.stderr.on('data', (chunk) => {
    output += chunk;
  });
  return { child, output: () => output };
}

async function waitForNonEmptyFile(path, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const text = readFileSync(path, 'utf8');
      if (text.trim() !== '') return text;
    } catch {
      // not written yet
    }
    await wait(50);
  }
  throw new Error(`timed out waiting for file content ${path}`);
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const PATHS = {
  dataDir: '/repo/.secondloop/dev',
  workdirRoot: '/repo/.secondloop/dev/workdirs',
  storageRoot: '/repo/.secondloop/dev/storage',
  databaseUrl: 'pglite:/repo/.secondloop/dev/pglite',
  secretPath: '/repo/.secondloop/dev/signing-secret',
};

function build(fileEnv, processEnv) {
  return buildServerEnv({
    root: '/repo',
    apiPort: 3299,
    signingSecret: 'test-signing-key',
    paths: PATHS,
    fileEnv,
    processEnv,
  });
}

describe('dev-local-lib buildServerEnv', () => {
  it('merges optional model and .env passthrough keys with processEnv > fileEnv > default', () => {
    const env = build(
      {
        SECONDLOOP_LLM_BASE_URL: 'https://file.example/v1',
        SECONDLOOP_LLM_API_KEY: 'file-key',
        SECONDLOOP_LLM_MODEL: 'file-model',
        SECONDLOOP_IMAGE_MODEL: 'file-image',
        SECONDLOOP_CUSTOM_FILE_ONLY: 'from-file',
      },
      {
        SECONDLOOP_LLM_BASE_URL: 'https://shell.example/v1',
        SECONDLOOP_LLM_API_KEY: 'shell-key',
        SECONDLOOP_LLM_MODEL: 'custom-test-model',
        SECONDLOOP_IMAGE_MODEL: 'shell-image',
        SECONDLOOP_CUSTOM_FILE_ONLY: 'from-shell',
      },
    );
    expect(env.SECONDLOOP_LLM_BASE_URL).toBe('https://shell.example/v1');
    expect(env.SECONDLOOP_LLM_API_KEY).toBe('shell-key');
    expect(env.SECONDLOOP_LLM_MODEL).toBe('custom-test-model');
    expect(env.SECONDLOOP_IMAGE_MODEL).toBe('shell-image');
    expect(env.SECONDLOOP_CUSTOM_FILE_ONLY).toBe('from-shell');

    // Dev-managed settings still come from devPaths/args, never a stale shell or `.env`.
    expect(env.SECONDLOOP_DATABASE_URL).toBe(PATHS.databaseUrl);
    expect(env.SECONDLOOP_DATA_DIR).toBe(PATHS.dataDir);
    expect(env.SECONDLOOP_PORT).toBe('3299');
    expect(env[SIGNING_SECRET_ENV]).toBe('test-signing-key');
  });

  it('falls back to file values and then the built-in defaults', () => {
    const fromFile = build(
      {
        SECONDLOOP_LLM_BASE_URL: 'https://file.example/v1',
        SECONDLOOP_LLM_API_KEY: 'file-key',
        SECONDLOOP_LLM_MODEL: 'file-model',
        SECONDLOOP_OTHER: 'file-other',
      },
      {},
    );
    expect(fromFile.SECONDLOOP_LLM_BASE_URL).toBe('https://file.example/v1');
    expect(fromFile.SECONDLOOP_LLM_API_KEY).toBe('file-key');
    expect(fromFile.SECONDLOOP_LLM_MODEL).toBe('file-model');
    expect(fromFile.SECONDLOOP_OTHER).toBe('file-other');

    const defaults = build({}, {});
    expect(defaults.SECONDLOOP_LLM_BASE_URL).toBe('');
    expect(defaults.SECONDLOOP_LLM_API_KEY).toBe('');
    expect(defaults.SECONDLOOP_LLM_MODEL).toBe('group/deepseek-flash');
  });

  it('keeps optional shell keys even when the repo .env does not mention them', () => {
    const env = build(
      { SECONDLOOP_LLM_MODEL: 'file-model' },
      { SECONDLOOP_IMAGE_MODEL: 'shell-image' },
    );
    expect(env.SECONDLOOP_LLM_MODEL).toBe('file-model');
    expect(env.SECONDLOOP_IMAGE_MODEL).toBe('shell-image');
  });

  it('lets explicit empty processEnv values override file values and defaults', () => {
    const env = build(
      {
        SECONDLOOP_LLM_BASE_URL: 'https://file.example/v1',
        SECONDLOOP_LLM_API_KEY: 'file-key',
        SECONDLOOP_LLM_MODEL: 'file-model',
        SECONDLOOP_CUSTOM_FILE_ONLY: 'from-file',
      },
      {
        SECONDLOOP_LLM_BASE_URL: '',
        SECONDLOOP_LLM_API_KEY: '',
        SECONDLOOP_LLM_MODEL: '',
        SECONDLOOP_CUSTOM_FILE_ONLY: '',
      },
    );
    expect(env.SECONDLOOP_LLM_BASE_URL).toBe('');
    expect(env.SECONDLOOP_LLM_API_KEY).toBe('');
    expect(env.SECONDLOOP_LLM_MODEL).toBe('');
    expect(env.SECONDLOOP_CUSTOM_FILE_ONLY).toBe('');

    // Also beats the built-in model default when no file value exists.
    expect(build({}, { SECONDLOOP_LLM_MODEL: '' }).SECONDLOOP_LLM_MODEL).toBe('');
  });
});

describe('dev-local-lib helpers', () => {
  it('parses dotenv text, derives isolated dev paths and validates ports', () => {
    expect(parseEnvText('# c\nexport A="1"\nB=2\n')).toEqual({ A: '1', B: '2' });
    const devDataDir = join('/repo', '.secondloop', 'dev');
    expect(devPaths('/repo')).toEqual({
      dataDir: devDataDir,
      workdirRoot: join(devDataDir, 'workdirs'),
      storageRoot: join(devDataDir, 'storage'),
      databaseUrl: `pglite:${join(devDataDir, 'pglite')}`,
      secretPath: join(devDataDir, 'signing-secret'),
    });
    expect(parsePort('X', undefined, 3099)).toBe(3099);
    expect(() => parsePort('X', '0', 3099)).toThrow(/X/u);
  });

  it('selects desktop by default, web with --web, and derives isolated desktop state', () => {
    expect(parseDevMode([])).toBe('desktop');
    expect(parseDevMode(['--desktop'])).toBe('desktop');
    expect(parseDevMode(['--web'])).toBe('web');
    expect(() => parseDevMode(['--bogus'])).toThrow(/unknown dev-local argument/u);

    expect(devDesktopPaths('/repo')).toEqual({
      userDataDir: join('/repo', '.secondloop', 'dev', 'desktop'),
    });
    expect(buildDesktopLaunchEnv({ userDataDir: '/repo/.secondloop/dev/desktop' })).toEqual({
      [DESKTOP_USER_DATA_DIR_ENV]: '/repo/.secondloop/dev/desktop',
      [DESKTOP_QUIT_ON_WINDOW_CLOSE_ENV]: '1',
    });
  });

  it('launches Windows pnpm directly through Node when npm_execpath is a JS entry', () => {
    for (const entry of ['pnpm.js', 'pnpm.cjs', 'pnpm.mjs']) {
      const spec = resolveSpawn('pnpm', ['--filter', 'pkg', 'run', 'build'], {
        platform: 'win32',
        comspec: 'C:\\Windows\\System32\\cmd.exe',
        processEnv: { npm_execpath: `C:\\Tools\\${entry}` },
        execPath: 'C:\\Program Files\\nodejs\\node.exe',
      });
      expect(spec).toEqual({
        command: 'C:\\Program Files\\nodejs\\node.exe',
        args: [`C:\\Tools\\${entry}`, '--filter', 'pkg', 'run', 'build'],
        windowsVerbatimArguments: false,
      });
    }
  });

  it('falls back to verbatim cmd.exe on Windows when npm_execpath is absent or not JS', () => {
    expect(resolveSpawn('pnpm', ['--filter', 'pkg', 'run', 'build'], { platform: 'linux' })).toEqual({
      command: 'pnpm',
      args: ['--filter', 'pkg', 'run', 'build'],
    });
    expect(resolveSpawn('node', ['x'], { platform: 'win32' })).toEqual({
      command: 'node',
      args: ['x'],
    });

    const banner =
      "--banner:js=import { createRequire as __secondloopCreateRequire } from 'node:module'; const require = __secondloopCreateRequire(import.meta.url);";
    const args = ['--filter', 'pkg', 'exec', 'esbuild', banner, '--watch=forever'];
    for (const processEnv of [
      {},
      { npm_execpath: 'C:\\Tools\\pnpm.cmd' },
      {
        npm_execpath:
          'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js',
      },
    ]) {
      const win = resolveSpawn('pnpm', args, {
        platform: 'win32',
        comspec: 'C:\\Windows\\System32\\cmd.exe',
        processEnv,
      });
      expect(win.command).toBe('C:\\Windows\\System32\\cmd.exe');
      expect(win.args.slice(0, 3)).toEqual(['/d', '/s', '/c']);
      expect(win.windowsVerbatimArguments).toBe(true);
      const commandLine = win.args[3];
      expect(commandLine.startsWith('"')).toBe(true);
      expect(commandLine.endsWith('"')).toBe(true);
      expect(commandLine).not.toContain('\\"');
      expect(commandLine).toContain('pnpm --filter pkg exec esbuild');
      expect(commandLine).toContain(`"${banner}"`);
      expect(commandLine).toContain('--watch=forever');
    }
  });

  it('rejects Windows cmd.exe arguments containing quotes, percent or line breaks', () => {
    for (const bad of ['a"b', '100%', 'line\rbreak', 'line\nbreak', 'nul\0byte']) {
      expect(() =>
        resolveSpawn('pnpm', [bad], {
          platform: 'win32',
          comspec: 'cmd.exe',
          processEnv: {},
        }),
      ).toThrow(/cannot be quoted safely/u);
    }
    expect(() =>
      resolveSpawn('pnpm', ['a&b', 'c|d', 'x>y'], {
        platform: 'win32',
        comspec: 'cmd.exe',
        processEnv: {},
      }),
    ).not.toThrow();
  });

  it('builds the Windows whole-tree taskkill invocation', () => {
    expect(taskkillInvocation(4242, { SystemRoot: 'C:\\Windows' })).toEqual({
      command: 'C:\\Windows\\System32\\taskkill.exe',
      args: ['/PID', '4242', '/T', '/F'],
    });
  });
});


describe('dev-local isolation and Windows kill helpers', () => {
  it.skipIf(process.platform === 'win32')(
    'rejects symlink aliases at every desktop path level even inside the checkout',
    () => {
      const root1 = tempDir();
      const root1Real = realpathSync(root1);
      mkdirSync(join(root1Real, '.secondloop', 'dev'), { recursive: true });
      symlinkSync(
        root1Real,
        join(root1Real, '.secondloop', 'dev', 'desktop'),
        'dir',
      );
      expect(() => resolveSafeDevDesktopPaths(root1)).toThrow(/软链/u);

      const root2 = tempDir();
      const root2Real = realpathSync(root2);
      mkdirSync(join(root2Real, '.secondloop', 'dev'), { recursive: true });
      symlinkSync(
        join(root2Real, '.secondloop', 'dev'),
        join(root2Real, '.secondloop', 'dev', 'desktop'),
        'dir',
      );
      expect(() => resolveSafeDevDesktopPaths(root2)).toThrow(/软链/u);

      const root3 = tempDir();
      const root3Real = realpathSync(root3);
      mkdirSync(join(root3Real, '.secondloop'), { recursive: true });
      symlinkSync(
        join(root3Real, '.secondloop'),
        join(root3Real, '.secondloop', 'dev'),
        'dir',
      );
      expect(() => resolveSafeDevDesktopPaths(root3)).toThrow(/软链/u);

      const root4 = tempDir();
      const root4Real = realpathSync(root4);
      mkdirSync(join(root4Real, 'internal'), { recursive: true });
      symlinkSync(join(root4Real, 'internal'), join(root4Real, '.secondloop'), 'dir');
      expect(() => resolveSafeDevDesktopPaths(root4)).toThrow(/软链/u);
    },
  );

  it('finds platform-specific Electron binaries in a custom dist when path.txt is absent', () => {
    const overrideMac = tempDir('sl-electron-mac-');
    const macBundleBinary = join(
      overrideMac,
      'Electron.app',
      'Contents',
      'MacOS',
      'Electron',
    );
    mkdirSync(dirname(macBundleBinary), { recursive: true });
    writeFileSync(macBundleBinary, '#!/bin/sh\n', 'utf8');
    chmodSync(macBundleBinary, 0o755);
    expect(
      resolveElectronBinary({
        root: tempDir(),
        platform: 'darwin',
        env: { ELECTRON_OVERRIDE_DIST_PATH: overrideMac },
      }),
    ).toBe(macBundleBinary);

    const overrideMacFallback = tempDir('sl-electron-mac-fallback-');
    const macPlainBinary = join(overrideMacFallback, 'electron');
    writeFileSync(macPlainBinary, '#!/bin/sh\n', 'utf8');
    chmodSync(macPlainBinary, 0o755);
    expect(
      resolveElectronBinary({
        root: tempDir(),
        platform: 'darwin',
        env: { ELECTRON_OVERRIDE_DIST_PATH: overrideMacFallback },
      }),
    ).toBe(macPlainBinary);

    const overrideWin = tempDir('sl-electron-win-');
    const winBinary = join(overrideWin, 'electron.exe');
    writeFileSync(winBinary, '', 'utf8');
    expect(
      resolveElectronBinary({
        root: tempDir(),
        platform: 'win32',
        env: { ELECTRON_OVERRIDE_DIST_PATH: overrideWin },
      }),
    ).toBe(winBinary);

    const overrideLinux = tempDir('sl-electron-linux-');
    const linuxBinary = join(overrideLinux, 'electron');
    writeFileSync(linuxBinary, '#!/bin/sh\n', 'utf8');
    chmodSync(linuxBinary, 0o755);
    expect(
      resolveElectronBinary({
        root: tempDir(),
        platform: 'linux',
        env: { ELECTRON_OVERRIDE_DIST_PATH: overrideLinux },
      }),
    ).toBe(linuxBinary);
  });

  it('signals only the POSIX process group and never falls back to a bare PID', () => {
    const calls = [];
    const okKill = (pid, signal) => {
      calls.push([pid, signal]);
    };
    expect(signalProcessTree(4321, 'SIGTERM', { platform: 'linux', kill: okKill })).toBe(true);
    expect(calls).toEqual([[-4321, 'SIGTERM']]);

    calls.length = 0;
    const esrchKill = (pid, signal) => {
      calls.push([pid, signal]);
      const error = new Error('no such process');
      error.code = 'ESRCH';
      throw error;
    };
    expect(signalProcessTree(4321, 'SIGTERM', { platform: 'linux', kill: esrchKill })).toBe(false);
    expect(calls).toEqual([[-4321, 'SIGTERM']]);

    calls.length = 0;
    const epermKill = (pid, signal) => {
      calls.push([pid, signal]);
      const error = new Error('operation not permitted');
      error.code = 'EPERM';
      throw error;
    };
    expect(() =>
      signalProcessTree(4321, 'SIGKILL', { platform: 'linux', kill: epermKill }),
    ).toThrow(/operation not permitted/u);
    expect(calls).toEqual([[-4321, 'SIGKILL']]);
  });

  it('classifies Windows taskkill outcomes without treating failures as clean exits', () => {
    expect(classifyTaskkillResult({ pid: 42, exitCode: 0 })).toMatchObject({
      ok: true,
      alreadyGone: false,
      message: null,
    });
    expect(
      classifyTaskkillResult({
        pid: 42,
        exitCode: 128,
        stderr: 'ERROR: The process "42" not found.',
      }),
    ).toMatchObject({ ok: true, alreadyGone: true, message: null });
    expect(
      classifyTaskkillResult({
        pid: 42,
        exitCode: 1,
        stderr: 'ERROR: The process "42" not found.',
      }),
    ).toMatchObject({ ok: true, alreadyGone: true, message: null });

    const denied = classifyTaskkillResult({
      pid: 42,
      exitCode: 128,
      stderr: 'ERROR: The process with PID 42 could not be terminated. Access is denied.',
    });
    expect(denied).toMatchObject({ ok: false, alreadyGone: false });
    expect(denied.message).toContain('PID 42');
    expect(denied.message).toContain('exit code 128');
    expect(denied.message).toContain('Access is denied');

    const empty128 = classifyTaskkillResult({ pid: 42, exitCode: 128, stderr: '' });
    expect(empty128).toMatchObject({ ok: false, alreadyGone: false });
    expect(empty128.message).toContain('PID 42');
    expect(empty128.message).toContain('exit code 128');

    const localized = classifyTaskkillResult({
      pid: 42,
      exitCode: 128,
      stderr: '错误: 没有找到进程 "42"。',
    });
    expect(localized).toMatchObject({ ok: false, alreadyGone: false });
    expect(localized.message).toContain('PID 42');
    expect(localized.message).toContain('exit code 128');
    expect(localized.message).toContain('没有找到进程');

    const garbled = classifyTaskkillResult({
      pid: 42,
      exitCode: 128,
      stderr: '\uFFFD\uFFFD ERROR: The process "42" not found.',
    });
    expect(garbled).toMatchObject({ ok: false, alreadyGone: false });
    expect(garbled.message).toContain('PID 42');

    const wrongPid = classifyTaskkillResult({
      pid: 42,
      exitCode: 128,
      stderr: 'ERROR: The process "99" not found.',
    });
    expect(wrongPid).toMatchObject({ ok: false, alreadyGone: false });
    expect(wrongPid.message).toContain('PID 42');
    expect(wrongPid.message).toContain('"99" not found');

    const mixedPid = classifyTaskkillResult({
      pid: 42,
      exitCode: 128,
      stderr:
        'ERROR: The process "99" not found.\nERROR: The process with PID 42 could not be terminated. Access is denied.',
    });
    expect(mixedPid).toMatchObject({ ok: false, alreadyGone: false });
    expect(mixedPid.message).toContain('PID 42');
    expect(mixedPid.message).toContain('exit code 128');
    expect(mixedPid.message).toContain('"99" not found');

    const mixedSameLine = classifyTaskkillResult({
      pid: 42,
      exitCode: 128,
      stderr: 'ERROR: The process "42" not found. ERROR: Access is denied.',
    });
    expect(mixedSameLine).toMatchObject({ ok: false, alreadyGone: false });
    expect(mixedSameLine.message).toContain('PID 42');
    expect(mixedSameLine.message).toContain('Access is denied');

    const failed = classifyTaskkillResult({
      pid: 42,
      exitCode: 1,
      stderr: 'ERROR: unexpected taskkill failure',
    });
    expect(failed).toMatchObject({ ok: false, alreadyGone: false });
    expect(failed.message).toContain('PID 42');
    expect(failed.message).toContain('exit code 1');
    expect(failed.message).toContain('unexpected taskkill failure');

    const spawnFailed = classifyTaskkillResult({
      pid: 42,
      exitCode: null,
      spawnErrorCode: 'ENOENT',
      spawnErrorMessage: 'spawn taskkill.exe ENOENT',
    });
    expect(spawnFailed).toMatchObject({ ok: false, alreadyGone: false });
    expect(spawnFailed.message).toContain('PID 42');
    expect(spawnFailed.message).toContain('ENOENT');
    expect(spawnFailed.message).toContain('spawn taskkill.exe ENOENT');
  });
});

describe('dev-local lifecycle hardening', () => {
  it('preserves non-zero signal exit codes and aligns stop grace with desktop lifecycle', () => {
    expect(exitCodeForSignal('SIGHUP')).toBe(129);
    expect(exitCodeForSignal('SIGINT')).toBe(130);
    expect(exitCodeForSignal('SIGTERM')).toBe(143);
    expect(exitCodeForSignal('UNKNOWN')).toBe(1);
    expect(exitCodeForChildExit(null, 'SIGKILL')).toBe(137);
    expect(exitCodeForChildExit(null, 'SIGTERM')).toBe(143);
    expect(exitCodeForChildExit(null, null)).toBe(1);
    expect(exitCodeForChildExit(0, null)).toBe(0);
    expect(exitCodeForChildExit(2, null)).toBe(2);
    expect(DEV_STOP_GRACE_MS).toBeGreaterThanOrEqual(
      DESKTOP_GRACEFUL_SHUTDOWN_MS + DESKTOP_FORCE_SHUTDOWN_MS,
    );
    expect(DEV_STOP_GRACE_MS).toBeGreaterThanOrEqual(13000);
  });

  it('keeps dev-web bundle output separate from the production/desktop dist/server.js', () => {
    expect(desktopServerBundlePath('/repo')).toBe(
      join('/repo', 'apps', 'selfhost-server', 'dist', 'server.js'),
    );
    expect(devWebServerBundlePath('/repo')).toBe(
      join('/repo', 'apps', 'selfhost-server', 'dist', 'dev-web-server.js'),
    );
    expect(devWebServerBundlePath('/repo')).not.toBe(desktopServerBundlePath('/repo'));
  });

  it('resolves the Electron binary directly and reports missing binaries with repair steps', () => {
    const root = tempDir();
    expect(() => resolveElectronBinary({ root, platform: process.platform, env: {} })).toThrow(
      /Electron 二进制/u,
    );
    expect(() => resolveElectronBinary({ root, platform: process.platform, env: {} })).toThrow(
      /pnpm install/u,
    );

    const electronDir = join(root, 'apps', 'desktop', 'node_modules', 'electron');
    mkdirSync(join(electronDir, 'dist'), { recursive: true });
    const binary = join(electronDir, 'dist', 'electron');
    writeFileSync(binary, '#!/bin/sh\n', 'utf8');
    chmodSync(binary, 0o755);
    writeFileSync(join(electronDir, 'path.txt'), 'electron', 'utf8');
    expect(resolveElectronBinary({ root, platform: process.platform, env: {} })).toBe(binary);

    if (process.platform !== 'win32') {
      chmodSync(binary, 0o644);
      expect(() => resolveElectronBinary({ root, platform: 'darwin', env: {} })).toThrow(
        /不可执行/u,
      );
    }
  });

  it('resolves isolated desktop paths only when the existing chain stays inside the checkout', () => {
    const root = tempDir();
    const rootReal = realpathSync(root);
    expect(resolveSafeDevDesktopPaths(root)).toEqual({
      userDataDir: join(rootReal, '.secondloop', 'dev', 'desktop'),
    });
    mkdirSync(join(rootReal, '.secondloop', 'dev', 'desktop'), { recursive: true });
    expect(resolveSafeDevDesktopPaths(root)).toEqual({
      userDataDir: join(rootReal, '.secondloop', 'dev', 'desktop'),
    });
  });

  it.skipIf(process.platform === 'win32')(
    'rejects symlinked desktop data directories that escape the checkout',
    () => {
      const root = tempDir();
      const rootReal = realpathSync(root);
      const outside = tempDir('sl-dev-local-outside-');
      symlinkSync(outside, join(rootReal, '.secondloop'), 'dir');
      expect(() => resolveSafeDevDesktopPaths(root)).toThrow(/越界/u);

      const root2 = tempDir();
      const root2Real = realpathSync(root2);
      const outside2 = tempDir('sl-dev-local-outside2-');
      mkdirSync(join(root2Real, '.secondloop', 'dev'), { recursive: true });
      symlinkSync(outside2, join(root2Real, '.secondloop', 'dev', 'desktop'), 'dir');
      expect(() => resolveSafeDevDesktopPaths(root2)).toThrow(/越界/u);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'detects and cleans a process tree after its wrapper is SIGKILLed',
    async () => {
      const dir = tempDir();
      const pidFile = join(dir, 'grandchild.pid');
      const child = spawn(
        process.execPath,
        [
          '-e',
          `const { spawn } = require('node:child_process');
const fs = require('node:fs');
const grand = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
fs.writeFileSync(process.argv[1], String(grand.pid));
setInterval(() => {}, 1000);`,
          pidFile,
        ],
        { detached: true, stdio: 'ignore' },
      );
      let grandPid;
      try {
        grandPid = await waitForPidFile(pidFile);
        expect(isProcessGroupAlive(child.pid)).toBe(true);
        const exitPromise = waitForExit(child, 3000);
        process.kill(child.pid, 'SIGKILL');
        await exitPromise;
        expect(isProcessGroupAlive(child.pid)).toBe(true);
        expect(isProcessAlive(grandPid)).toBe(true);
        expect(signalProcessTree(child.pid, 'SIGTERM')).toBe(true);
        expect(await waitForProcessTreesExit([child.pid], 3000, { intervalMs: 25 })).toBe(true);
        expect(isProcessAlive(grandPid)).toBe(false);
      } finally {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          // already gone
        }
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'waits out the graceful window before escalating a stubborn tree to SIGKILL',
    async () => {
      const dir = tempDir();
      const readyFile = join(dir, 'ready.pid');
      const child = spawn(
        process.execPath,
        [
          '-e',
          `const fs = require('node:fs');
process.on('SIGTERM', () => {});
fs.writeFileSync(process.argv[1], String(process.pid));
setInterval(() => {}, 1000);`,
          readyFile,
        ],
        { detached: true, stdio: 'ignore' },
      );
      try {
        await waitForPidFile(readyFile);
        expect(signalProcessTree(child.pid, 'SIGTERM')).toBe(true);
        const startedAt = Date.now();
        expect(await waitForProcessTreesExit([child.pid], 250, { intervalMs: 25 })).toBe(false);
        expect(Date.now() - startedAt).toBeGreaterThanOrEqual(200);
        expect(signalProcessTree(child.pid, 'SIGKILL')).toBe(true);
        expect(await waitForProcessTreesExit([child.pid], 2000, { intervalMs: 25 })).toBe(true);
      } finally {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          // already gone
        }
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'build-stage SIGTERM cleans the whole build tree and exits non-zero',
    async () => {
      const { root, fakeBin, fakePnpmScript } = createFakeDesktopBuildRoot();
      const pidFile = join(root, 'pnpm.pid');
      const childPidFile = join(root, 'build-child.pid');
      const { child, output } = spawnDevLocal(root, fakeBin, fakePnpmScript, pidFile, childPidFile);
      let pnpmPid;
      try {
        pnpmPid = await waitForPidFile(pidFile);
        const grandPid = await waitForPidFile(childPidFile);
        expect(isProcessGroupAlive(pnpmPid)).toBe(true);
        const exitPromise = waitForExit(child, 10000);
        child.kill('SIGTERM');
        const { code, signal } = await exitPromise;
        expect({ code, signal, output: output() }).toMatchObject({ code: 143, signal: null });
        expect(await waitForProcessTreesExit([pnpmPid], 3000, { intervalMs: 25 })).toBe(true);
        expect(isProcessAlive(grandPid)).toBe(false);
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        if (pnpmPid !== undefined) {
          try {
            process.kill(-pnpmPid, 'SIGKILL');
          } catch {
            // already gone
          }
        }
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'wrapper SIGKILL preserves a non-zero exit code and cleans orphaned build children',
    async () => {
      const { root, fakeBin, fakePnpmScript } = createFakeDesktopBuildRoot();
      const pidFile = join(root, 'pnpm.pid');
      const childPidFile = join(root, 'build-child.pid');
      const { child, output } = spawnDevLocal(root, fakeBin, fakePnpmScript, pidFile, childPidFile);
      let pnpmPid;
      try {
        pnpmPid = await waitForPidFile(pidFile);
        const grandPid = await waitForPidFile(childPidFile);
        const exitPromise = waitForExit(child, 10000);
        process.kill(pnpmPid, 'SIGKILL');
        const { code, signal } = await exitPromise;
        expect({ code, signal, output: output() }).toMatchObject({ code: 137, signal: null });
        expect(await waitForProcessTreesExit([pnpmPid], 3000, { intervalMs: 25 })).toBe(true);
        expect(isProcessAlive(grandPid)).toBe(false);
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        if (pnpmPid !== undefined) {
          try {
            process.kill(-pnpmPid, 'SIGKILL');
          } catch {
            // already gone
          }
        }
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'refuses to spawn a new child once shutdown has started even when an in-flight build exits 0',
    async () => {
      const { root, fakeBin, fakePnpmScript } = createCustomDesktopRoot({
        pnpmScript: `const fs = require('node:fs');
process.on('SIGTERM', () => {});
fs.appendFileSync(process.env.SL_BUILD_INVOCATIONS, String(process.pid) + '\\n');
setTimeout(() => process.exit(0), 700);
`,
      });
      const invocations = join(root, 'invocations.log');
      const { child, output } = spawnDevLocal(
        root,
        fakeBin,
        fakePnpmScript,
        join(root, 'unused.pid'),
        join(root, 'unused-child.pid'),
        { SL_BUILD_INVOCATIONS: invocations },
      );
      let buildPid;
      try {
        const first = await waitForNonEmptyFile(invocations, 5000);
        buildPid = Number(first.trim().split('\n')[0]);
        const exitPromise = waitForExit(child, 10000);
        child.kill('SIGTERM');
        const { code, signal } = await exitPromise;
        expect({ code, signal, output: output() }).toMatchObject({ code: 143, signal: null });
        const lines = readFileSync(invocations, 'utf8')
          .trim()
          .split('\n')
          .filter((line) => line !== '');
        expect(lines).toHaveLength(1);
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        if (buildPid !== undefined) {
          try {
            process.kill(-buildPid, 'SIGKILL');
          } catch {
            // already gone
          }
        }
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'unregisters an empty POSIX build PGID immediately on exit instead of keeping it for shutdown',
    async () => {
      const scratch = tempDir('sl-dev-local-pgid-');
      const buildPids = join(scratch, 'build.pids');
      const desktopStarted = join(scratch, 'desktop-started');
      const killLog = join(scratch, 'kill.log');
      const preload = join(scratch, 'preload.cjs');
      writeFileSync(
        preload,
        `const fs = require('node:fs');
const originalKill = process.kill.bind(process);
process.kill = function (pid, signal) {
  try {
    fs.appendFileSync(process.env.SL_KILL_LOG, JSON.stringify({
      pid,
      signal: signal === undefined ? null : signal,
      afterDesktopStart: fs.existsSync(process.env.SL_DESKTOP_STARTED),
    }) + '\\n');
  } catch {}
  return originalKill(pid, signal);
};
`,
        'utf8',
      );
      const { root, fakeBin, fakePnpmScript } = createCustomDesktopRoot({
        pnpmScript: `const fs = require('node:fs');
fs.appendFileSync(process.env.SL_BUILD_PIDS, String(process.pid) + '\\n');
process.exit(0);
`,
        electronScript: `#!/bin/sh
: > "$SL_DESKTOP_STARTED"
sleep 0.3
exit 0
`,
      });
      const { child, output } = spawnDevLocal(
        root,
        fakeBin,
        fakePnpmScript,
        join(root, 'unused.pid'),
        join(root, 'unused-child.pid'),
        {
          NODE_OPTIONS: `--require ${preload}`,
          SL_BUILD_PIDS: buildPids,
          SL_DESKTOP_STARTED: desktopStarted,
          SL_KILL_LOG: killLog,
        },
      );
      try {
        const { code, signal } = await waitForExit(child, 15000);
        expect({ code, signal, output: output() }).toMatchObject({ code: 0, signal: null });
        const firstBuildPid = Number(
          readFileSync(buildPids, 'utf8').trim().split('\n')[0],
        );
        const entries = readFileSync(killLog, 'utf8')
          .trim()
          .split('\n')
          .filter((line) => line !== '')
          .map((line) => JSON.parse(line));
        const buildProbes = entries.filter(
          (entry) => entry.pid === -firstBuildPid && entry.signal === 0,
        );
        expect(buildProbes.some((entry) => entry.afterDesktopStart === false)).toBe(true);
        expect(buildProbes.some((entry) => entry.afterDesktopStart === true)).toBe(false);
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }
    },
  );

  it('logs Windows taskkill failures, keeps a non-zero exit and never silently falls back to root-only kill', async () => {
    const scratch = tempDir('sl-dev-local-taskkill-');
    const preload = join(scratch, 'preload.cjs');
    writeFileSync(
      preload,
      `const fs = require('node:fs');
if (process.platform !== 'win32') {
  Object.defineProperty(process, 'platform', { value: 'win32' });
}
const triggerFile = process.env.SL_TRIGGER_SIGTERM;
const missingSystemRoot = process.env.SL_MISSING_SYSTEM_ROOT;
if (triggerFile) {
  const timer = setInterval(() => {
    if (fs.existsSync(triggerFile)) {
      clearInterval(timer);
      if (missingSystemRoot) process.env.SystemRoot = missingSystemRoot;
      process.emit('SIGTERM');
    }
  }, 25);
  timer.unref();
}
`,
      'utf8',
    );
    const pidFile = join(scratch, 'pnpm.pid');
    const childPidFile = join(scratch, 'child.pid');
    const triggerFile = join(scratch, 'trigger-sigterm');
    const { root, fakeBin, fakePnpmScript } = createCustomDesktopRoot({
      pnpmScript: `const { spawn } = require('node:child_process');
const fs = require('node:fs');
fs.writeFileSync(process.env.SL_WIN_PIDFILE, String(process.pid));
const child = spawn(process.env.SL_WIN_NODE, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
fs.writeFileSync(process.env.SL_WIN_CHILD_PIDFILE, String(child.pid));
setInterval(() => {}, 1000);
`,
    });
    const { child, output } = spawnDevLocal(
      root,
      fakeBin,
      fakePnpmScript,
      pidFile,
      childPidFile,
      {
        npm_execpath: fakePnpmScript,
        SL_FAKE_NODE: process.execPath,
        SL_WIN_NODE: process.execPath,
        SL_WIN_PIDFILE: pidFile,
        SL_WIN_CHILD_PIDFILE: childPidFile,
        SL_TRIGGER_SIGTERM: triggerFile,
        SL_MISSING_SYSTEM_ROOT: join(scratch, 'missing-windows-root'),
      },
      ['--require', preload],
    );
    let pnpmPid;
    let grandPid;
    try {
      try {
        pnpmPid = await waitForPidFile(pidFile, 5000);
        grandPid = await waitForPidFile(childPidFile, 5000);
      } catch (error) {
        throw new Error(
          `${error instanceof Error ? error.message : String(error)}; child exit=${String(child.exitCode)} signal=${String(child.signalCode)} output=${output()}`,
        );
      }
      const exitPromise = waitForExit(child, 12000);
      writeFileSync(triggerFile, '1', 'utf8');
      const { code, signal } = await exitPromise;
      expect({ code, signal }).toMatchObject({ code: 143, signal: null });
      expect(output()).toContain(`taskkill failed to start for PID ${String(pnpmPid)}`);
      expect(output()).toContain('spawn error ENOENT');
      expect(output()).toContain(`Windows process tree still alive after taskkill: build PID ${String(pnpmPid)}`);
      // The warning above is emitted only after waitForProcessTreesExit observed the fake pnpm
      // root still alive for the full DEV_KILL_WAIT_MS after taskkill failed, so no silent
      // root-only fallback happened. On real Windows, libuv assigns every non-detached child to
      // a job object with KILL_ON_JOB_CLOSE, so the OS kills the fake pnpm tree once dev-local
      // exits; post-exit liveness therefore only distinguishes the POSIX spoofed-win32 path,
      // where no job object exists and the fake tree must survive.
      if (process.platform !== 'win32') {
        expect(isProcessAlive(pnpmPid)).toBe(true);
        expect(isProcessAlive(grandPid)).toBe(true);
      }
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      for (const pid of [grandPid, pnpmPid]) {
        if (pid === undefined) continue;
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // already gone
        }
      }
      const deadline = Date.now() + 3000;
      while (
        Date.now() < deadline &&
        ((pnpmPid !== undefined && isProcessAlive(pnpmPid)) ||
          (grandPid !== undefined && isProcessAlive(grandPid)))
      ) {
        await wait(25);
      }
    }
  });

  it.skipIf(process.platform === 'win32')(
    'keeps probing a POSIX group after its leader exits and auto-unregisters once descendants exit',
    async () => {
      const scratch = tempDir('sl-dev-local-probe-');
      const invocations = join(scratch, 'invocations.log');
      const descendantPidFile = join(scratch, 'descendant.pid');
      const secondPidFile = join(scratch, 'second.pid');
      const stopMarker = join(scratch, 'stop-marker');
      const killLog = join(scratch, 'kill.log');
      const preload = join(scratch, 'preload.cjs');
      writeFileSync(
        preload,
        `const fs = require('node:fs');
const originalKill = process.kill.bind(process);
process.kill = function (pid, signal) {
  try {
    let descendantAlive = null;
    if (process.env.SL_DESCENDANT_PID_FILE) {
      try {
        const raw = fs.readFileSync(process.env.SL_DESCENDANT_PID_FILE, 'utf8').trim();
        const descendantPid = Number(raw);
        if (Number.isInteger(descendantPid) && descendantPid > 0) {
          originalKill(descendantPid, 0);
          descendantAlive = true;
        }
      } catch {
        descendantAlive = false;
      }
    }
    fs.appendFileSync(process.env.SL_KILL_LOG, JSON.stringify({
      pid,
      signal: signal === undefined ? null : signal,
      descendantAlive,
      afterStopMarker: fs.existsSync(process.env.SL_STOP_MARKER),
    }) + '\\n');
  } catch {}
  return originalKill(pid, signal);
};
`,
        'utf8',
      );
      const { root, fakeBin, fakePnpmScript } = createCustomDesktopRoot({
        pnpmScript: `const { spawn } = require('node:child_process');
const fs = require('node:fs');
const logPath = process.env.SL_INVOCATIONS;
const count = fs.existsSync(logPath)
  ? fs.readFileSync(logPath, 'utf8').trim().split('\\n').filter(Boolean).length
  : 0;
fs.appendFileSync(logPath, String(process.pid) + '\\n');
if (count === 0) {
  const child = spawn(process.env.SL_NODE, ['-e', 'setTimeout(() => process.exit(0), 250);'], { stdio: 'ignore' });
  fs.writeFileSync(process.env.SL_DESCENDANT_PID_FILE, String(child.pid));
  process.exit(0);
}
fs.writeFileSync(process.env.SL_SECOND_PID_FILE, String(process.pid));
setInterval(() => {}, 1000);
`,
      });
      const { child, output } = spawnDevLocal(
        root,
        fakeBin,
        fakePnpmScript,
        join(root, 'unused.pid'),
        join(root, 'unused-child.pid'),
        {
          NODE_OPTIONS: `--require ${preload}`,
          SL_NODE: process.execPath,
          SL_INVOCATIONS: invocations,
          SL_DESCENDANT_PID_FILE: descendantPidFile,
          SL_SECOND_PID_FILE: secondPidFile,
          SL_STOP_MARKER: stopMarker,
          SL_KILL_LOG: killLog,
        },
      );
      let secondPid;
      try {
        await waitForPidFile(descendantPidFile, 5000);
        const leaderPid = Number(
          readFileSync(invocations, 'utf8').trim().split('\n')[0],
        );
        const descendantPid = Number(
          readFileSync(descendantPidFile, 'utf8').trim(),
        );
        secondPid = await waitForPidFile(secondPidFile, 5000);
        const goneDeadline = Date.now() + 3000;
        while (Date.now() < goneDeadline && isProcessAlive(descendantPid)) await wait(25);
        expect(isProcessAlive(descendantPid)).toBe(false);

        const readEntries = () => {
          try {
            const text = readFileSync(killLog, 'utf8').trim();
            if (text === '') return [];
            return text
              .split('\n')
              .filter((line) => line !== '')
              .map((line) => JSON.parse(line));
          } catch {
            return [];
          }
        };
        const probeDeadline = Date.now() + 3000;
        let autoProbeFound = false;
        while (Date.now() < probeDeadline) {
          if (
            readEntries().some(
              (entry) =>
                entry.pid === -leaderPid &&
                entry.signal === 0 &&
                entry.descendantAlive === false &&
                entry.afterStopMarker === false,
            )
          ) {
            autoProbeFound = true;
            break;
          }
          await wait(25);
        }
        expect(autoProbeFound).toBe(true);
        const countAfterProbe = readEntries().filter(
          (entry) => entry.pid === -leaderPid,
        ).length;
        await wait(400);
        const countAfterWait = readEntries().filter(
          (entry) => entry.pid === -leaderPid,
        ).length;
        expect(countAfterWait).toBe(countAfterProbe);

        writeFileSync(stopMarker, '1', 'utf8');
        const exitPromise = waitForExit(child, 10000);
        child.kill('SIGTERM');
        const { code, signal } = await exitPromise;
        expect({ code, signal, output: output() }).toMatchObject({ code: 143, signal: null });
        const entriesAfterStop = readEntries();
        expect(
          entriesAfterStop.some(
            (entry) => entry.pid === -leaderPid && entry.afterStopMarker === true,
          ),
        ).toBe(false);
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        if (secondPid !== undefined) {
          try {
            process.kill(-secondPid, 'SIGKILL');
          } catch {
            // already gone
          }
        }
      }
    },
  );
});
