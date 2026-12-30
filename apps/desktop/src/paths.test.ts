import { describe, expect, it } from 'vitest';
import { join, resolve, sep } from 'node:path';
import {
  DESKTOP_QUIT_ON_WINDOW_CLOSE_ENV,
  DESKTOP_USER_DATA_DIR_ENV,
  FALLBACK_DESKTOP_APP_VERSION,
  formatOsLabel,
  resolveDesktopAppVersion,
  resolveDesktopRuntimePaths,
  shouldQuitOnWindowClose,
} from './paths.js';

describe('desktop runtime paths', () => {
  it('resolves development paths from the repository root', () => {
    const repoRoot = resolve('/repo');
    const appPath = join(repoRoot, 'apps', 'desktop');
    const resourcesPath = join(repoRoot, 'node_modules', 'electron', 'dist', 'resources');
    const userDataDir = resolve('C:/Users/alice/Library/Application Support/SecondLoop');

    const paths = resolveDesktopRuntimePaths({
      isPackaged: false,
      appPath,
      resourcesPath,
      userDataDir,
      env: {},
    });

    expect(paths.isPackaged).toBe(false);
    expect(paths.repoRoot).toBe(repoRoot);
    expect(paths.dataDir).toBe(userDataDir);
    expect(paths.prefsPath).toBe(join(userDataDir, 'desktop-prefs.json'));
    expect(paths.logsDir).toBe(join(userDataDir, 'logs'));
    expect(paths.migrationsDir).toBe(join(repoRoot, 'packages', 'db', 'migrations'));
    expect(paths.webRoot).toBe(join(repoRoot, 'apps', 'web-ui', 'dist'));
    expect(paths.runnerEntryPath).toBe(
      join(repoRoot, 'packages', 'skill-runner', 'dist', 'harness.js'),
    );
    expect(paths.serverBundlePath).toBe(
      join(repoRoot, 'apps', 'selfhost-server', 'dist', 'server.js'),
    );
    expect(paths.preloadPath).toBe(join(repoRoot, 'apps', 'desktop', 'dist', 'preload.cjs'));
  });

  it('derives the repo root even when appPath points at apps/desktop/dist', () => {
    const repoRoot = resolve('/repo');
    const paths = resolveDesktopRuntimePaths({
      isPackaged: false,
      appPath: join(repoRoot, 'apps', 'desktop', 'dist'),
      resourcesPath: join(repoRoot, 'resources'),
      userDataDir: join('/tmp', 'secondloop-dev'),
      env: {},
    });
    expect(paths.repoRoot).toBe(repoRoot);
    expect(paths.migrationsDir).toBe(join(repoRoot, 'packages', 'db', 'migrations'));
  });

  it('applies SECONDLOOP_DESKTOP_USER_DATA_DIR for development and E2E isolation', () => {
    const override = resolve('/tmp', 'secondloop-e2e-data');
    const paths = resolveDesktopRuntimePaths({
      isPackaged: false,
      appPath: resolve('/repo/apps/desktop'),
      resourcesPath: resolve('/electron/resources'),
      userDataDir: resolve('/Users/alice/Library/Application Support/SecondLoop'),
      env: { [DESKTOP_USER_DATA_DIR_ENV]: `  ${override}  ` },
    });
    expect(paths.userDataDir).toBe(
      resolve('/Users/alice/Library/Application Support/SecondLoop'),
    );
    expect(paths.dataDir).toBe(override);
    expect(paths.prefsPath).toBe(join(override, 'desktop-prefs.json'));
    expect(paths.logsDir).toBe(join(override, 'logs'));

    const blank = resolveDesktopRuntimePaths({
      isPackaged: false,
      appPath: resolve('/repo/apps/desktop'),
      resourcesPath: resolve('/electron/resources'),
      userDataDir: resolve('/Users/alice/Library/Application Support/SecondLoop'),
      env: { [DESKTOP_USER_DATA_DIR_ENV]: '   ' },
    });
    expect(blank.dataDir).toBe(resolve('/Users/alice/Library/Application Support/SecondLoop'));
  });

  it('resolves packaged paths from process.resourcesPath and appPath', () => {
    const resourcesPath = resolve('/opt/SecondLoop/resources');
    const appPath = join(resourcesPath, 'app.asar');
    const userDataDir = resolve('C:/Users/Alice/AppData/Roaming/SecondLoop');

    const paths = resolveDesktopRuntimePaths({
      isPackaged: true,
      appPath,
      resourcesPath,
      userDataDir,
      env: {},
    });

    expect(paths.isPackaged).toBe(true);
    expect(paths.repoRoot).toBeUndefined();
    expect(paths.dataDir).toBe(userDataDir);
    expect(paths.migrationsDir).toBe(join(resourcesPath, 'migrations'));
    expect(paths.webRoot).toBe(join(resourcesPath, 'web'));
    expect(paths.runnerEntryPath).toBe(join(resourcesPath, 'skill-runner', 'harness.js'));
    expect(paths.serverBundlePath).toBe(join(resourcesPath, 'server.js'));
    expect(paths.preloadPath).toBe(join(appPath, 'dist', 'preload.cjs'));

    // Every packaged resource stays under resourcesPath/appPath and never under dataDir.
    for (const resourcePath of [
      paths.migrationsDir,
      paths.webRoot,
      paths.runnerEntryPath,
      paths.serverBundlePath,
    ]) {
      expect(resourcePath.startsWith(`${resourcesPath}${sep}`)).toBe(true);
      expect(resourcePath.startsWith(`${userDataDir}${sep}`)).toBe(false);
    }
    expect(paths.preloadPath.startsWith(`${appPath}${sep}`)).toBe(true);
    expect(paths.preloadPath.startsWith(`${userDataDir}${sep}`)).toBe(false);
  });

  it('keeps packaged read-only resources on resourcesPath/appPath when dataDir is overridden', () => {
    const resourcesPath = resolve('/opt/SecondLoop/resources');
    const appPath = join(resourcesPath, 'app.asar');
    const baseUserDataDir = resolve('/Users/alice/Library/Application Support/SecondLoop');
    const override = resolve('/tmp', 'secondloop-packaged-isolated');

    const paths = resolveDesktopRuntimePaths({
      isPackaged: true,
      appPath,
      resourcesPath,
      userDataDir: baseUserDataDir,
      env: { [DESKTOP_USER_DATA_DIR_ENV]: override },
    });

    expect(paths.dataDir).toBe(override);
    expect(paths.prefsPath).toBe(join(override, 'desktop-prefs.json'));
    expect(paths.logsDir).toBe(join(override, 'logs'));
    expect(paths.userDataDir).toBe(baseUserDataDir);

    expect(paths.migrationsDir).toBe(join(resourcesPath, 'migrations'));
    expect(paths.webRoot).toBe(join(resourcesPath, 'web'));
    expect(paths.runnerEntryPath).toBe(join(resourcesPath, 'skill-runner', 'harness.js'));
    expect(paths.serverBundlePath).toBe(join(resourcesPath, 'server.js'));
    expect(paths.preloadPath).toBe(join(appPath, 'dist', 'preload.cjs'));
    for (const resourcePath of [
      paths.migrationsDir,
      paths.webRoot,
      paths.runnerEntryPath,
      paths.serverBundlePath,
      paths.preloadPath,
    ]) {
      expect(resourcePath.startsWith(`${override}${sep}`)).toBe(false);
    }
  });
});

describe('resolveDesktopAppVersion', () => {
  it('uses the desktop package.json version in dev when app.getVersion returns Electron version', () => {
    const version = resolveDesktopAppVersion({
      isPackaged: false,
      runtimeAppVersion: '39.8.10',
      electronVersion: '39.8.10',
      appPath: resolve('/repo/apps/desktop'),
    });
    expect(version).toBe('0.1.0');
    expect(version).not.toBe('39.8.10');
  });

  it('uses app.getVersion in packaged builds when it differs from the Electron version', () => {
    const version = resolveDesktopAppVersion({
      isPackaged: true,
      runtimeAppVersion: '1.2.3',
      electronVersion: '39.8.10',
      appPath: resolve('/Applications/SecondLoop.app/Contents/Resources/app.asar'),
    });
    expect(version).toBe('1.2.3');
  });

  it('never falls back to the Electron version when no package manifest is readable', () => {
    const version = resolveDesktopAppVersion({
      isPackaged: false,
      runtimeAppVersion: '39.8.10',
      electronVersion: '39.8.10',
      packageJsonPaths: [resolve('/definitely-missing/package.json')],
    });
    expect(version).toBe(FALLBACK_DESKTOP_APP_VERSION);
    expect(version).not.toBe('39.8.10');
  });

  it('uses the bundled package.json version in packaged builds when app.getVersion equals Electron', () => {
    const version = resolveDesktopAppVersion({
      isPackaged: true,
      runtimeAppVersion: '39.8.10',
      electronVersion: '39.8.10',
      appPath: resolve('/Applications/SecondLoop.app/Contents/Resources/app.asar'),
    });
    expect(version).toBe('0.1.0');
    expect(version).not.toBe('39.8.10');
  });
});

describe('shouldQuitOnWindowClose', () => {
  it('quits on non-macOS platforms regardless of packaging or the dev env flag', () => {
    expect(shouldQuitOnWindowClose({ platform: 'win32', isPackaged: false, env: {} })).toBe(true);
    expect(shouldQuitOnWindowClose({ platform: 'win32', isPackaged: true, env: {} })).toBe(true);
    expect(shouldQuitOnWindowClose({ platform: 'linux', isPackaged: true, env: {} })).toBe(true);
  });

  it('honors the dev flag on macOS only for unpackaged builds', () => {
    expect(
      shouldQuitOnWindowClose({
        platform: 'darwin',
        isPackaged: false,
        env: { [DESKTOP_QUIT_ON_WINDOW_CLOSE_ENV]: '1' },
      }),
    ).toBe(true);
    expect(
      shouldQuitOnWindowClose({
        platform: 'darwin',
        isPackaged: false,
        env: {},
      }),
    ).toBe(false);
    expect(
      shouldQuitOnWindowClose({
        platform: 'darwin',
        isPackaged: true,
        env: { [DESKTOP_QUIT_ON_WINDOW_CLOSE_ENV]: '1' },
      }),
    ).toBe(false);
  });
});

describe('formatOsLabel', () => {
  it('formats macOS architectures', () => {
    expect(formatOsLabel('darwin', 'arm64')).toBe('macOS Apple Silicon');
    expect(formatOsLabel('darwin', 'x64')).toBe('macOS Intel');
    expect(formatOsLabel('darwin', 'ia32')).toBe('macOS ia32');
  });

  it('formats Windows and Linux architectures', () => {
    expect(formatOsLabel('win32', 'x64')).toBe('Windows x64');
    expect(formatOsLabel('win32', 'arm64')).toBe('Windows arm64');
    expect(formatOsLabel('win32', 'ia32')).toBe('Windows x86');
    expect(formatOsLabel('linux', 'x64')).toBe('Linux x64');
    expect(formatOsLabel('freebsd', 'arm64')).toBe('Freebsd arm64');
  });
});
