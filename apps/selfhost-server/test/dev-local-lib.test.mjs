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
import { join } from 'node:path';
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

function spawnDevLocal(root, fakeBin, fakePnpmScript, pidFile, childPidFile) {
  const child = spawn(process.execPath, [DEV_LOCAL_SCRIPT], {
    cwd: root,
    env: {
      ...process.env,
      PATH: `${fakeBin}:${process.env.PATH ?? ''}`,
      SL_FAKE_NODE: process.execPath,
      SL_FAKE_PNPM_SCRIPT: fakePnpmScript,
      SL_FAKE_PNPM_PIDFILE: pidFile,
      SL_FAKE_PNPM_CHILD_PIDFILE: childPidFile,
    },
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
});
