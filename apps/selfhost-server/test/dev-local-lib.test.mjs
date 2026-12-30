import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DESKTOP_QUIT_ON_WINDOW_CLOSE_ENV,
  DESKTOP_USER_DATA_DIR_ENV,
  SIGNING_SECRET_ENV,
  buildDesktopLaunchEnv,
  buildServerEnv,
  devDesktopPaths,
  devPaths,
  parseDevMode,
  parseEnvText,
  parsePort,
  resolveSpawn,
  taskkillInvocation,
} from '../../../scripts/dev-local-lib.mjs';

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
