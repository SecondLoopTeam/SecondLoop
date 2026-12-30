import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  installElectronFromZip,
  publishStagedElectron,
  repairElectronBinary,
} from '../../../scripts/dev-deps.mjs';
import { isProcessAlive, resolveElectronBinary } from '../../../scripts/dev-local-lib.mjs';

const DEV_DEPS_SCRIPT = fileURLToPath(new URL('../../../scripts/dev-deps.mjs', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const STAMP_NAME = '.secondloop-lock';
const LOCK_NAME = '.secondloop-electron-repair.lock';
const SLOW_ZIP_ENTRIES = 1800;
const tempDirs = [];

function tempDir(prefix = 'sl-dev-deps-test-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function platformPath() {
  if (process.platform === 'darwin') return 'Electron.app/Contents/MacOS/Electron';
  if (process.platform === 'win32') return 'electron.exe';
  return 'electron';
}

function lockfileDigest(root) {
  const hash = createHash('sha256');
  for (const name of ['pnpm-lock.yaml', 'pnpm-workspace.yaml', 'package.json']) {
    const text = readFileSync(join(root, name), 'utf8');
    hash.update(`${name}\n${text}\n`);
  }
  return hash.digest('hex');
}

function fixtureArch() {
  let arch = process.arch;
  if (process.platform === 'darwin' && arch === 'x64') {
    try {
      if (execFileSync('sysctl', ['-in', 'sysctl.proc_translated'], { encoding: 'utf8' }).trim() === '1') {
        arch = 'arm64';
      }
    } catch {
      // not running under Rosetta
    }
  }
  return arch;
}

function linkFixtureElectronModules(electronDir) {
  const realElectronDir = realpathSync(
    join(REPO_ROOT, 'apps', 'desktop', 'node_modules', 'electron'),
  );
  symlinkSync(
    dirname(realElectronDir),
    join(electronDir, 'node_modules'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
}

function makeCheckout({
  pathTxt = true,
  distBinary = true,
  distVersion = true,
  versionContent = '39.8.10',
  stamp = 'match',
} = {}) {
  const root = tempDir();
  writeFileSync(join(root, 'package.json'), '{"name":"fixture","private":true}\n', 'utf8');
  writeFileSync(join(root, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n', 'utf8');
  writeFileSync(join(root, 'pnpm-workspace.yaml'), "packages:\n  - 'apps/*'\n", 'utf8');
  mkdirSync(join(root, 'node_modules'), { recursive: true });
  if (stamp === 'match') {
    writeFileSync(join(root, 'node_modules', STAMP_NAME), `${lockfileDigest(root)}\n`, 'utf8');
  } else if (typeof stamp === 'string') {
    writeFileSync(join(root, 'node_modules', STAMP_NAME), `${stamp}\n`, 'utf8');
  }
  const electronDir = join(root, 'apps', 'desktop', 'node_modules', 'electron');
  mkdirSync(electronDir, { recursive: true });
  writeFileSync(
    join(electronDir, 'package.json'),
    '{"name":"electron","version":"39.8.10","main":"index.js"}\n',
    'utf8',
  );
  writeFileSync(join(electronDir, 'checksums.json'), '{}\n', 'utf8');
  const installMarker = join(electronDir, 'install-js-ran.marker');
  writeFileSync(
    join(electronDir, 'install.js'),
    `require('node:fs').writeFileSync(${JSON.stringify(installMarker)}, 'ran');\n`,
    'utf8',
  );
  if (distBinary || distVersion) {
    mkdirSync(join(electronDir, 'dist'), { recursive: true });
  }
  if (distBinary) {
    const binary = join(electronDir, 'dist', platformPath());
    mkdirSync(dirname(binary), { recursive: true });
    writeFileSync(binary, '#!/bin/sh\n', 'utf8');
    if (process.platform !== 'win32') chmodSync(binary, 0o755);
  }
  if (distVersion) {
    writeFileSync(join(electronDir, 'dist', 'version'), versionContent, 'utf8');
  }
  if (pathTxt) {
    writeFileSync(join(electronDir, 'path.txt'), platformPath(), 'utf8');
  }
  linkFixtureElectronModules(electronDir);
  return {
    root,
    electronDir,
    installMarker,
    stampPath: join(root, 'node_modules', STAMP_NAME),
    lockPath: join(electronDir, LOCK_NAME),
  };
}

function stagingEntries(electronDir) {
  return readdirSync(electronDir).filter((name) => name.startsWith('.electron-repair-'));
}

function lockEntries(electronDir) {
  return readdirSync(electronDir).filter(
    (name) => name.includes('electron-repair.lock') || name.endsWith('.reclaim'),
  );
}

function runDevDeps(root, args = [], extraEnv = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [DEV_DEPS_SCRIPT, ...args], {
      cwd: root,
      env: {
        ...process.env,
        ...extraEnv,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

function baseRecoveryEnv(fixture, extra = {}) {
  return {
    ...process.env,
    electron_config_cache: fixture.cacheRoot,
    ELECTRON_SKIP_BINARY_DOWNLOAD: '',
    ELECTRON_OVERRIDE_DIST_PATH: '',
    ...extra,
  };
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForLockInfo(lockPath, { excludeToken, requireAlive = false } = {}, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const parsed = JSON.parse(readFileSync(lockPath, 'utf8'));
      if (
        parsed !== null &&
        typeof parsed === 'object' &&
        Number.isInteger(parsed.pid) &&
        parsed.pid > 0 &&
        typeof parsed.token === 'string' &&
        parsed.token !== '' &&
        parsed.token !== excludeToken &&
        (!requireAlive || isProcessAlive(parsed.pid))
      ) {
        return parsed;
      }
    } catch {
      // lock may be mid-write; keep polling
    }
    await wait(20);
  }
  throw new Error(`timed out waiting for a complete lock ${lockPath}`);
}

function makePnpmShim(root) {
  const binDir = join(root, 'fake-bin');
  mkdirSync(binDir, { recursive: true });
  const marker = join(root, 'pnpm-called.log');
  if (process.platform === 'win32') {
    writeFileSync(
      join(binDir, 'pnpm.cmd'),
      `@echo off\r\necho called>"%FAKE_PNPM_LOG%"\r\nexit /b 0\r\n`,
      'utf8',
    );
  } else {
    const shim = join(binDir, 'pnpm');
    writeFileSync(shim, `#!/bin/sh\nprintf 'called\\n' > "$FAKE_PNPM_LOG"\nexit 0\n`, 'utf8');
    chmodSync(shim, 0o755);
  }
  return {
    marker,
    env: {
      PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}`,
      FAKE_PNPM_LOG: marker,
      npm_execpath: '',
    },
  };
}

function startRejectingMirrorServer() {
  return new Promise((resolve) => {
    const server = createServer((_request, response) => {
      response.statusCode = 404;
      response.end('mirror rejected');
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, url: `http://127.0.0.1:${server.address().port}/` });
    });
  });
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function createZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const entry of entries) {
    const name = entry.name;
    const nameBuffer = Buffer.from(name, 'utf8');
    const isDir = entry.type === 'dir' || name.endsWith('/');
    const isSymlink = entry.type === 'symlink';
    const data = isSymlink
      ? Buffer.from(entry.target, 'utf8')
      : isDir
        ? Buffer.alloc(0)
        : Buffer.isBuffer(entry.data)
          ? entry.data
          : Buffer.from(entry.data ?? '', 'utf8');
    const mode = entry.mode ?? (isDir ? 0o040755 : isSymlink ? 0o120777 : 0o100644);
    const checksum = crc32(data);
    const flags = 0x800;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuffer.length, 26);
    local.writeUInt16LE(0, 28);
    const localHeader = Buffer.concat([local, nameBuffer, data]);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuffer.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE((((mode & 0xffff) << 16) >>> 0), 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(Buffer.concat([central, nameBuffer]));
    localParts.push(localHeader);
    offset += localHeader.length;
  }
  const centralBuffer = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuffer.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, centralBuffer, eocd]);
}

function baseZipEntries(version = '39.8.10') {
  const entries = [
    { name: 'version', data: version },
    { name: 'electron.d.ts', data: 'export {};\n' },
    {
      name: platformPath(),
      data: '#!/bin/sh\n',
      mode: 0o100755,
    },
  ];
  if (process.platform !== 'win32') {
    entries.push(
      {
        name: 'Electron.app/Contents/Frameworks/Test.framework/Versions/A/Test',
        data: 'framework',
        mode: 0o100755,
      },
      {
        name: 'Electron.app/Contents/Frameworks/Test.framework/Versions/Current',
        type: 'symlink',
        target: 'A',
      },
      {
        name: 'Electron.app/Contents/Frameworks/Test.framework/Test',
        type: 'symlink',
        target: 'Versions/Current/Test',
      },
    );
  }
  return entries;
}

function slowZipEntries(count = SLOW_ZIP_ENTRIES) {
  const entries = baseZipEntries();
  for (let index = 0; index < count; index += 1) {
    entries.push({
      name: `filler/file-${index}.txt`,
      data: `filler ${index}\n`,
    });
  }
  return entries;
}

function writeZip(root, entries) {
  const zipPath = join(root, 'electron.zip');
  writeFileSync(zipPath, createZip(entries));
  return zipPath;
}

async function createLocalCache(fixture, entries, { version = '39.8.10' } = {}) {
  const requireFromElectron = createRequire(
    realpathSync(join(REPO_ROOT, 'apps', 'desktop', 'node_modules', 'electron', 'package.json')),
  );
  const electronGetDir = dirname(requireFromElectron.resolve('@electron/get'));
  const artifactUtils = requireFromElectron(join(electronGetDir, 'artifact-utils.js'));
  const { Cache } = requireFromElectron(join(electronGetDir, 'Cache.js'));
  const platform = process.platform;
  const arch = fixtureArch();
  const normalizedVersion = artifactUtils.getArtifactVersion({ version });
  const details = {
    artifactName: 'electron',
    version: normalizedVersion,
    platform,
    arch,
  };
  const fileName = artifactUtils.getArtifactFileName(details);
  const url = await artifactUtils.getArtifactRemoteURL(details);
  const zipBuffer = createZip(entries);
  const cacheRoot = join(fixture.root, 'electron-cache');
  const cacheDir = join(cacheRoot, Cache.getCacheDirectory(url));
  mkdirSync(cacheDir, { recursive: true });
  const zipPath = join(cacheDir, fileName);
  writeFileSync(zipPath, zipBuffer);
  const checksum = createHash('sha256').update(zipBuffer).digest('hex');
  writeFileSync(
    join(fixture.electronDir, 'checksums.json'),
    JSON.stringify({ [fileName]: checksum }, null, 2),
    'utf8',
  );
  fixture.cacheRoot = cacheRoot;
  fixture.zipPath = zipPath;
  fixture.artifactFileName = fileName;
  return fixture;
}

function makeZipCheckout({ oldDist = false } = {}) {
  const fixture = makeCheckout({
    pathTxt: false,
    distBinary: false,
    distVersion: false,
    stamp: 'match',
  });
  if (oldDist) {
    mkdirSync(join(fixture.electronDir, 'dist'), { recursive: true });
    writeFileSync(join(fixture.electronDir, 'dist', 'old-marker.txt'), 'old', 'utf8');
    writeFileSync(join(fixture.electronDir, 'path.txt'), 'old-path', 'utf8');
  }
  return fixture;
}

function makeOldDistFixture() {
  const fixture = makeCheckout({
    pathTxt: false,
    distBinary: false,
    distVersion: false,
    stamp: 'match',
  });
  mkdirSync(join(fixture.electronDir, 'dist'), { recursive: true });
  writeFileSync(join(fixture.electronDir, 'dist', 'old-marker.txt'), 'old', 'utf8');
  writeFileSync(join(fixture.electronDir, 'path.txt'), 'old-path', 'utf8');
  return fixture;
}

describe('dev-deps Electron recovery (single controlled path)', () => {
  it('repairs a missing path.txt from the local Electron cache without running install.js', async () => {
    const fixture = makeCheckout({ pathTxt: false });
    await createLocalCache(fixture, baseZipEntries());
    const stampBefore = readFileSync(fixture.stampPath, 'utf8');

    const result = await runDevDeps(fixture.root, [], baseRecoveryEnv(fixture));

    expect(result.code).toBe(0);
    expect(result.stdout).toContain('attempting local repair inside this checkout');
    expect(result.stdout).toContain('Electron binary ready');
    expect(result.stdout).toContain('dependencies ready');
    expect(result.stdout).not.toContain('running pnpm install');
    expect(readFileSync(join(fixture.electronDir, 'path.txt'), 'utf8')).toBe(platformPath());
    expect(readFileSync(join(fixture.electronDir, 'dist', 'version'), 'utf8')).toBe('39.8.10');
    expect(readFileSync(join(fixture.electronDir, 'electron.d.ts'), 'utf8')).toBe('export {};\n');
    expect(readFileSync(fixture.stampPath, 'utf8')).toBe(stampBefore);
    expect(existsSync(fixture.installMarker)).toBe(false);
    expect(stagingEntries(fixture.electronDir)).toEqual([]);
    expect(lockEntries(fixture.electronDir)).toEqual([]);
  });

  it('repairs a missing dist executable when path.txt exists', async () => {
    const fixture = makeCheckout({ distBinary: false });
    await createLocalCache(fixture, baseZipEntries());
    const result = await runDevDeps(fixture.root, [], baseRecoveryEnv(fixture));

    expect(result.code).toBe(0);
    const binary = join(fixture.electronDir, 'dist', platformPath());
    expect(existsSync(binary)).toBe(true);
    if (process.platform !== 'win32') {
      expect(statSync(binary).mode & 0o111).toBeGreaterThan(0);
    }
    expect(existsSync(fixture.installMarker)).toBe(false);
    expect(stagingEntries(fixture.electronDir)).toEqual([]);
  });

  it('does not run recovery when Electron is already ready', async () => {
    const fixture = makeCheckout();
    const result = await runDevDeps(fixture.root);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain('dependencies are current');
    expect(result.stdout).not.toContain('attempting local repair');
    expect(existsSync(fixture.installMarker)).toBe(false);
    expect(stagingEntries(fixture.electronDir)).toEqual([]);
  });

  it('does not treat old path.txt + executable without dist/version as ready', async () => {
    const fixture = makeCheckout({ distVersion: false });
    await createLocalCache(fixture, baseZipEntries());
    const result = await runDevDeps(fixture.root, ['--require-electron'], baseRecoveryEnv(fixture));

    expect(result.code).toBe(0);
    expect(result.stdout).toContain('attempting local repair inside this checkout');
    expect(result.stdout).toContain('Electron binary ready');
    expect(readFileSync(join(fixture.electronDir, 'dist', 'version'), 'utf8')).toBe('39.8.10');
    expect(existsSync(fixture.installMarker)).toBe(false);
  });

  it('accepts a valid ELECTRON_OVERRIDE_DIST_PATH even when this checkout has no path.txt', async () => {
    const fixture = makeCheckout({ pathTxt: false, distBinary: false, distVersion: false });
    const overrideDir = tempDir('sl-electron-override-');
    writeFileSync(join(overrideDir, 'version'), '39.8.10', 'utf8');
    const overrideBinary = join(overrideDir, platformPath());
    mkdirSync(dirname(overrideBinary), { recursive: true });
    writeFileSync(overrideBinary, '#!/bin/sh\n', 'utf8');
    if (process.platform !== 'win32') chmodSync(overrideBinary, 0o755);

    const result = await runDevDeps(fixture.root, ['--require-electron'], {
      ...baseRecoveryEnv(fixture),
      ELECTRON_OVERRIDE_DIST_PATH: overrideDir,
    });

    expect(result.code).toBe(0);
    expect(result.stdout).toContain('dependencies are current');
    expect(result.stdout).not.toContain('attempting local repair');
    expect(existsSync(join(fixture.electronDir, 'path.txt'))).toBe(false);
    expect(existsSync(fixture.installMarker)).toBe(false);
    expect(stagingEntries(fixture.electronDir)).toEqual([]);
    expect(lockEntries(fixture.electronDir)).toEqual([]);
  });

  it('treats a non-standard path.txt as not ready and repairs it', async () => {
    const fixture = makeCheckout();
    writeFileSync(join(fixture.electronDir, 'path.txt'), 'custom-electron', 'utf8');
    const customBinary = join(fixture.electronDir, 'dist', 'custom-electron');
    writeFileSync(customBinary, '#!/bin/sh\n', 'utf8');
    if (process.platform !== 'win32') chmodSync(customBinary, 0o755);
    await createLocalCache(fixture, baseZipEntries());

    const result = await runDevDeps(fixture.root, ['--require-electron'], baseRecoveryEnv(fixture));

    expect(result.code).toBe(0);
    expect(result.stdout).toContain('attempting local repair inside this checkout');
    expect(readFileSync(join(fixture.electronDir, 'path.txt'), 'utf8')).toBe(platformPath());
    expect(readFileSync(join(fixture.electronDir, 'dist', 'version'), 'utf8')).toBe('39.8.10');
    expect(existsSync(fixture.installMarker)).toBe(false);
  });

  it('treats an escaping dist symlink as not ready and refuses unsafe repair', async () => {
    const fixture = makeCheckout({ pathTxt: true, distBinary: false, distVersion: false });
    const outside = tempDir('sl-electron-dist-outside-');
    writeFileSync(join(outside, 'version'), '39.8.10', 'utf8');
    writeFileSync(join(outside, 'keep.txt'), 'keep\n', 'utf8');
    symlinkSync(outside, join(fixture.electronDir, 'dist'), process.platform === 'win32' ? 'junction' : 'dir');
    await createLocalCache(fixture, baseZipEntries());

    const result = await runDevDeps(fixture.root, ['--require-electron'], baseRecoveryEnv(fixture));

    expect(result.code).toBe(1);
    expect(result.stdout).toContain('attempting local repair inside this checkout');
    expect(result.stderr).toContain('Electron 自动恢复失败');
    expect(result.stderr).toContain('软链');
    expect(existsSync(join(outside, 'keep.txt'))).toBe(true);
    expect(existsSync(fixture.installMarker)).toBe(false);
    expect(stagingEntries(fixture.electronDir)).toEqual([]);
  });

  it('fails non-zero with diagnostics when recovery fails and never fakes readiness', async () => {
    const fixture = makeOldDistFixture();
    await createLocalCache(
      fixture,
      baseZipEntries().filter((entry) => entry.name !== 'version'),
    );
    const stampBefore = readFileSync(fixture.stampPath, 'utf8');
    const result = await runDevDeps(fixture.root, ['--require-electron'], baseRecoveryEnv(fixture));

    expect(result.code).toBe(1);
    expect(result.stderr).toContain('Electron 自动恢复失败');
    expect(result.stderr).toContain('version');
    expect(result.stderr).toContain('修复步骤');
    expect(result.stdout).not.toContain('Electron binary ready');
    expect(readFileSync(join(fixture.electronDir, 'dist', 'old-marker.txt'), 'utf8')).toBe('old');
    expect(readFileSync(join(fixture.electronDir, 'path.txt'), 'utf8')).toBe('old-path');
    expect(readFileSync(fixture.stampPath, 'utf8')).toBe(stampBefore);
    expect(existsSync(fixture.installMarker)).toBe(false);
    expect(stagingEntries(fixture.electronDir)).toEqual([]);
    expect(lockEntries(fixture.electronDir)).toEqual([]);
  });

  it('keeps default setup non-fatal for dev-web when only Electron recovery fails', async () => {
    const fixture = makeCheckout({ pathTxt: false });
    await createLocalCache(
      fixture,
      baseZipEntries().filter((entry) => entry.name !== 'version'),
    );
    const result = await runDevDeps(fixture.root, [], baseRecoveryEnv(fixture));

    expect(result.code).toBe(0);
    expect(result.stderr).toContain('Electron 自动恢复失败');
    expect(result.stderr).toContain('dev-web 不依赖 Electron');
    expect(result.stdout).not.toContain('Electron binary ready');
    expect(existsSync(join(fixture.electronDir, 'path.txt'))).toBe(false);
    expect(lockEntries(fixture.electronDir)).toEqual([]);
  });

  it('times out mid-extraction, stops writes, cleans staging and releases the lock', async () => {
    const fixture = makeOldDistFixture();
    await createLocalCache(fixture, slowZipEntries());
    await expect(
      repairElectronBinary({
        root: fixture.root,
        timeoutMs: 60,
        env: baseRecoveryEnv(fixture),
      }),
    ).rejects.toThrow(/超时/u);
    expect(readFileSync(join(fixture.electronDir, 'dist', 'old-marker.txt'), 'utf8')).toBe('old');
    expect(readFileSync(join(fixture.electronDir, 'path.txt'), 'utf8')).toBe('old-path');
    expect(stagingEntries(fixture.electronDir)).toEqual([]);
    expect(lockEntries(fixture.electronDir)).toEqual([]);
    const entriesAtReject = readdirSync(fixture.electronDir).sort();
    await wait(250);
    expect(readdirSync(fixture.electronDir).sort()).toEqual(entriesAtReject);
    expect(stagingEntries(fixture.electronDir)).toEqual([]);
    expect(lockEntries(fixture.electronDir)).toEqual([]);
    expect(readFileSync(join(fixture.electronDir, 'dist', 'old-marker.txt'), 'utf8')).toBe('old');
  });

  it('refuses repair when ELECTRON_SKIP_BINARY_DOWNLOAD or ELECTRON_OVERRIDE_DIST_PATH is set', async () => {
    const fixture = makeCheckout({ pathTxt: false });
    await createLocalCache(fixture, baseZipEntries());
    await expect(
      repairElectronBinary({
        root: fixture.root,
        env: { ...baseRecoveryEnv(fixture), ELECTRON_SKIP_BINARY_DOWNLOAD: '1' },
      }),
    ).rejects.toThrow(/ELECTRON_SKIP_BINARY_DOWNLOAD/u);
    await expect(
      repairElectronBinary({
        root: fixture.root,
        env: {
          ...baseRecoveryEnv(fixture),
          ELECTRON_OVERRIDE_DIST_PATH: tempDir('sl-electron-override-'),
        },
      }),
    ).rejects.toThrow(/ELECTRON_OVERRIDE_DIST_PATH/u);
    expect(existsSync(fixture.installMarker)).toBe(false);
    expect(stagingEntries(fixture.electronDir)).toEqual([]);
  });

  it('serialises concurrent in-process repairs without clobbering staging or lock', async () => {
    const fixture = makeCheckout({ pathTxt: false });
    await createLocalCache(fixture, slowZipEntries(500));
    const env = baseRecoveryEnv(fixture);
    const results = await Promise.all([
      repairElectronBinary({ root: fixture.root, env }),
      repairElectronBinary({ root: fixture.root, env }),
    ]);
    expect(results.every((entry) => existsSync(entry.binary))).toBe(true);
    expect(readFileSync(join(fixture.electronDir, 'dist', 'version'), 'utf8')).toBe('39.8.10');
    expect(existsSync(fixture.installMarker)).toBe(false);
    expect(stagingEntries(fixture.electronDir)).toEqual([]);
    expect(lockEntries(fixture.electronDir)).toEqual([]);
  });

  it('serialises two separate processes without clobbering the result or lock', async () => {
    const fixture = makeCheckout({ pathTxt: false });
    await createLocalCache(fixture, slowZipEntries(600));
    const env = baseRecoveryEnv(fixture);
    const [first, second] = await Promise.all([
      runDevDeps(fixture.root, ['--require-electron'], env),
      runDevDeps(fixture.root, ['--require-electron'], env),
    ]);
    expect(first.code).toBe(0);
    expect(second.code).toBe(0);
    expect(readFileSync(join(fixture.electronDir, 'dist', 'version'), 'utf8')).toBe('39.8.10');
    expect(existsSync(fixture.installMarker)).toBe(false);
    expect(stagingEntries(fixture.electronDir)).toEqual([]);
    expect(lockEntries(fixture.electronDir)).toEqual([]);
  });

  it('cleans a stale lock whose PID is gone', async () => {
    const fixture = makeCheckout({ pathTxt: false });
    await createLocalCache(fixture, baseZipEntries());
    writeFileSync(
      fixture.lockPath,
      JSON.stringify({ pid: 2147483647, token: 'dead-owner', createdAt: new Date().toISOString() }),
      'utf8',
    );
    const recovered = await repairElectronBinary({
      root: fixture.root,
      env: baseRecoveryEnv(fixture),
    });
    expect(existsSync(recovered.binary)).toBe(true);
    expect(lockEntries(fixture.electronDir)).toEqual([]);
    expect(stagingEntries(fixture.electronDir)).toEqual([]);
  });

  it('times out a waiting repair without deleting the live owner lock', async () => {
    const fixture = makeCheckout({ pathTxt: false });
    await createLocalCache(fixture, slowZipEntries());
    const env = baseRecoveryEnv(fixture);
    const owner = repairElectronBinary({ root: fixture.root, env, timeoutMs: 15_000 });
    const ownerLock = await waitForLockInfo(fixture.lockPath);
    expect(ownerLock.pid).toBe(process.pid);
    await expect(
      repairElectronBinary({ root: fixture.root, env, timeoutMs: 100 }),
    ).rejects.toThrow(/等待其他 setup/u);
    expect(JSON.parse(readFileSync(fixture.lockPath, 'utf8')).token).toBe(ownerLock.token);
    await owner;
    expect(lockEntries(fixture.electronDir)).toEqual([]);
  });

  it('does not delete a lock file whose ownership token changed', async () => {
    const fixture = makeCheckout({ pathTxt: false });
    await createLocalCache(fixture, slowZipEntries());
    const env = baseRecoveryEnv(fixture);
    const owner = repairElectronBinary({ root: fixture.root, env, timeoutMs: 15_000 });
    await waitForLockInfo(fixture.lockPath);
    writeFileSync(
      fixture.lockPath,
      JSON.stringify({ pid: process.pid, token: 'foreign-token', createdAt: new Date().toISOString() }),
      'utf8',
    );
    await owner;
    expect(existsSync(fixture.lockPath)).toBe(true);
    expect(JSON.parse(readFileSync(fixture.lockPath, 'utf8')).token).toBe('foreign-token');
  });

  it('reports a stale reclaim gate whose owner PID is gone instead of stealing locks', async () => {
    const fixture = makeCheckout({ pathTxt: false });
    await createLocalCache(fixture, baseZipEntries());
    writeFileSync(
      fixture.lockPath,
      JSON.stringify({ pid: 2147483647, token: 'dead-owner', createdAt: new Date().toISOString() }),
      'utf8',
    );
    writeFileSync(
      `${fixture.lockPath}.reclaim`,
      JSON.stringify({ pid: 2147483647, token: 'dead-gate', createdAt: new Date().toISOString() }),
      'utf8',
    );
    await expect(
      repairElectronBinary({ root: fixture.root, env: baseRecoveryEnv(fixture), timeoutMs: 1000 }),
    ).rejects.toThrow(/陈旧的锁回收门闩/u);
    expect(JSON.parse(readFileSync(fixture.lockPath, 'utf8')).token).toBe('dead-owner');
    expect(existsSync(`${fixture.lockPath}.reclaim`)).toBe(true);
    expect(stagingEntries(fixture.electronDir)).toEqual([]);
  });

  it('serialises concurrent stale-lock reclaimers and never deletes the newly created live lock', async () => {
    const fixture = makeCheckout({ pathTxt: false });
    await createLocalCache(fixture, slowZipEntries());
    writeFileSync(
      fixture.lockPath,
      JSON.stringify({ pid: 2147483647, token: 'dead-owner', createdAt: new Date().toISOString() }),
      'utf8',
    );
    const env = baseRecoveryEnv(fixture);
    const firstPromise = runDevDeps(fixture.root, ['--require-electron'], env);
    const secondPromise = runDevDeps(fixture.root, ['--require-electron'], env);
    const liveLock = await waitForLockInfo(fixture.lockPath, {
      excludeToken: 'dead-owner',
      requireAlive: true,
    });
    expect(liveLock.token).not.toBe('dead-owner');
    expect(isProcessAlive(liveLock.pid)).toBe(true);
    await wait(50);
    expect(existsSync(fixture.lockPath)).toBe(true);
    expect(JSON.parse(readFileSync(fixture.lockPath, 'utf8')).token).toBe(liveLock.token);
    const [first, second] = await Promise.all([firstPromise, secondPromise]);
    expect(first.code).toBe(0);
    expect(second.code).toBe(0);
    expect(readFileSync(join(fixture.electronDir, 'dist', 'version'), 'utf8')).toBe('39.8.10');
    expect(lockEntries(fixture.electronDir)).toEqual([]);
    expect(stagingEntries(fixture.electronDir)).toEqual([]);
  });

  it('first install without stamp runs pnpm, recovers Electron and writes stamp only on success', async () => {
    const fixture = makeCheckout({
      pathTxt: false,
      distBinary: false,
      distVersion: false,
      stamp: null,
    });
    await createLocalCache(fixture, baseZipEntries());
    const shim = makePnpmShim(fixture.root);
    const result = await runDevDeps(fixture.root, [], {
      ...baseRecoveryEnv(fixture),
      ...shim.env,
    });
    expect(result.code).toBe(0);
    expect(existsSync(shim.marker)).toBe(true);
    expect(result.stdout).toContain('running pnpm install');
    expect(result.stdout).toContain('Electron binary ready');
    expect(readFileSync(fixture.stampPath, 'utf8').trim()).toBe(lockfileDigest(fixture.root));
    expect(readFileSync(join(fixture.electronDir, 'dist', 'version'), 'utf8')).toBe('39.8.10');
    expect(existsSync(join(fixture.electronDir, 'path.txt'))).toBe(true);
    expect(existsSync(fixture.installMarker)).toBe(false);
  });

  it('first install does not write stamp when Electron recovery fails', async () => {
    const fixture = makeCheckout({
      pathTxt: false,
      distBinary: false,
      distVersion: false,
      stamp: null,
    });
    await createLocalCache(
      fixture,
      baseZipEntries().filter((entry) => entry.name !== 'version'),
    );
    const shim = makePnpmShim(fixture.root);
    const result = await runDevDeps(fixture.root, ['--require-electron'], {
      ...baseRecoveryEnv(fixture),
      ...shim.env,
    });
    expect(result.code).toBe(1);
    expect(existsSync(shim.marker)).toBe(true);
    expect(existsSync(fixture.stampPath)).toBe(false);
    expect(existsSync(join(fixture.electronDir, 'path.txt'))).toBe(false);
    expect(stagingEntries(fixture.electronDir)).toEqual([]);
    expect(lockEntries(fixture.electronDir)).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')(
    'rejects Electron package symlinks escaping the checkout before running anything',
    async () => {
      const fixture = makeCheckout({ pathTxt: false });
      await createLocalCache(fixture, baseZipEntries());
      const outside = tempDir('sl-electron-outside-');
      const marker = join(outside, 'ran.txt');
      writeFileSync(
        join(outside, 'install.js'),
        `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran');\n`,
        'utf8',
      );
      rmSync(fixture.electronDir, { recursive: true, force: true });
      mkdirSync(dirname(fixture.electronDir), { recursive: true });
      symlinkSync(outside, fixture.electronDir, process.platform === 'win32' ? 'junction' : 'dir');

      await expect(
        repairElectronBinary({ root: fixture.root, env: baseRecoveryEnv(fixture) }),
      ).rejects.toThrow(/拒绝自动修复/u);
      expect(existsSync(marker)).toBe(false);
      expect(stagingEntries(fixture.electronDir)).toEqual([]);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'rejects symlinked path.txt instead of writing through it',
    async () => {
      const fixture = makeCheckout({ pathTxt: false });
      await createLocalCache(fixture, baseZipEntries());
      const outside = join(tempDir('sl-electron-path-outside-'), 'path.txt');
      writeFileSync(outside, 'do-not-overwrite\n', 'utf8');
      symlinkSync(outside, join(fixture.electronDir, 'path.txt'), 'file');

      await expect(
        repairElectronBinary({ root: fixture.root, env: baseRecoveryEnv(fixture) }),
      ).rejects.toThrow(/软链/u);
      expect(readFileSync(outside, 'utf8')).toBe('do-not-overwrite\n');
      expect(existsSync(fixture.installMarker)).toBe(false);
      expect(stagingEntries(fixture.electronDir)).toEqual([]);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'rejects symlinked dist instead of replacing it',
    async () => {
      const fixture = makeCheckout({ pathTxt: false, distBinary: false, distVersion: false });
      await createLocalCache(fixture, baseZipEntries());
      const outside = tempDir('sl-electron-dist-outside-');
      writeFileSync(join(outside, 'keep.txt'), 'keep\n', 'utf8');
      symlinkSync(outside, join(fixture.electronDir, 'dist'), process.platform === 'win32' ? 'junction' : 'dir');

      await expect(
        repairElectronBinary({ root: fixture.root, env: baseRecoveryEnv(fixture) }),
      ).rejects.toThrow(/软链/u);
      expect(existsSync(join(outside, 'keep.txt'))).toBe(true);
      expect(stagingEntries(fixture.electronDir)).toEqual([]);
    },
  );

  it('handles CRLF path.txt and skips POSIX executable-bit checks on Windows', () => {
    const root = tempDir();
    const electronDir = join(root, 'apps', 'desktop', 'node_modules', 'electron');
    const winBinary = join(electronDir, 'dist', 'electron.exe');
    mkdirSync(dirname(winBinary), { recursive: true });
    writeFileSync(winBinary, '', 'utf8');
    writeFileSync(join(electronDir, 'path.txt'), 'electron.exe\r\n', 'utf8');
    expect(resolveElectronBinary({ root, platform: 'win32', env: {} })).toBe(winBinary);

    const linuxBinary = join(electronDir, 'dist', 'electron');
    writeFileSync(linuxBinary, '#!/bin/sh\n', 'utf8');
    if (process.platform !== 'win32') chmodSync(linuxBinary, 0o755);
    writeFileSync(join(electronDir, 'path.txt'), 'electron\r\n', 'utf8');
    expect(resolveElectronBinary({ root, platform: 'linux', env: {} })).toBe(linuxBinary);
  });
});

describe('dev-deps ZIP extraction hardening', () => {
  it('installs a real ZIP with version, executable mode and deferred macOS-style symlinks', async () => {
    const fixture = makeZipCheckout();
    const zipPath = writeZip(fixture.root, baseZipEntries());
    const result = await installElectronFromZip({
      electronDir: fixture.electronDir,
      zipPath,
      platform: process.platform,
      env: process.env,
    });
    expect(existsSync(result.binary)).toBe(true);
    expect(readFileSync(join(fixture.electronDir, 'dist', 'version'), 'utf8')).toBe('39.8.10');
    expect(readFileSync(join(fixture.electronDir, 'path.txt'), 'utf8')).toBe(platformPath());
    expect(readFileSync(join(fixture.electronDir, 'electron.d.ts'), 'utf8')).toBe('export {};\n');
    if (process.platform !== 'win32') {
      expect(statSync(result.binary).mode & 0o111).toBeGreaterThan(0);
      const currentLink = join(
        fixture.electronDir,
        'dist',
        'Electron.app',
        'Contents',
        'Frameworks',
        'Test.framework',
        'Versions',
        'Current',
      );
      expect(lstatSync(currentLink).isSymbolicLink()).toBe(true);
      expect(readlinkSync(currentLink)).toBe('A');
      const frameworkLink = join(
        fixture.electronDir,
        'dist',
        'Electron.app',
        'Contents',
        'Frameworks',
        'Test.framework',
        'Test',
      );
      expect(lstatSync(frameworkLink).isSymbolicLink()).toBe(true);
      const frameworkReal = realpathSync(frameworkLink);
      const distReal = realpathSync(join(fixture.electronDir, 'dist'));
      expect(frameworkReal.startsWith(distReal)).toBe(true);
    }
    expect(stagingEntries(fixture.electronDir)).toEqual([]);
  });

  it('rejects ZIPs missing or mismatching dist/version and preserves old dist', async () => {
    const missing = makeZipCheckout({ oldDist: true });
    const missingZip = writeZip(
      missing.root,
      baseZipEntries().filter((entry) => entry.name !== 'version'),
    );
    await expect(
      installElectronFromZip({
        electronDir: missing.electronDir,
        zipPath: missingZip,
        platform: process.platform,
        env: process.env,
      }),
    ).rejects.toThrow(/version/u);
    expect(readFileSync(join(missing.electronDir, 'dist', 'old-marker.txt'), 'utf8')).toBe('old');
    expect(readFileSync(join(missing.electronDir, 'path.txt'), 'utf8')).toBe('old-path');
    expect(stagingEntries(missing.electronDir)).toEqual([]);

    const mismatch = makeZipCheckout({ oldDist: true });
    const mismatchZip = writeZip(mismatch.root, baseZipEntries('0.0.1'));
    await expect(
      installElectronFromZip({
        electronDir: mismatch.electronDir,
        zipPath: mismatchZip,
        platform: process.platform,
        env: process.env,
      }),
    ).rejects.toThrow(/不匹配/u);
    expect(readFileSync(join(mismatch.electronDir, 'dist', 'old-marker.txt'), 'utf8')).toBe('old');
    expect(readFileSync(join(mismatch.electronDir, 'path.txt'), 'utf8')).toBe('old-path');
    expect(stagingEntries(mismatch.electronDir)).toEqual([]);
  });

  it.each([
    ['absolute path', [{ name: '/evil.txt', data: 'evil' }], /绝对路径|absolute path/u],
    ['parent traversal', [{ name: '../evil.txt', data: 'evil' }], /越界|非法|invalid relative/u],
    ['backslash path', [{ name: 'a\\evil.txt', data: 'evil' }], /反斜杠|invalid characters|backslash/u],
    ['escaping symlink', [{ name: 'escape', type: 'symlink', target: '../outside' }], /逃逸/u],
    [
      'chained symlink escape',
      [
        { name: 'chain', type: 'symlink', target: 'b' },
        { name: 'b', type: 'symlink', target: '../outside' },
      ],
      /逃逸/u,
    ],
    [
      'write through earlier symlink path',
      [
        { name: 'subdir/', type: 'dir' },
        { name: 'dir', type: 'symlink', target: 'subdir' },
        { name: 'dir/evil.txt', data: 'evil' },
      ],
      /已存在|逃逸/u,
    ],
  ])('rejects malicious ZIP entry: %s and cleans staging', async (_label, malicious, pattern) => {
    const fixture = makeZipCheckout({ oldDist: true });
    const zipPath = writeZip(fixture.root, [...baseZipEntries(), ...malicious]);
    await expect(
      installElectronFromZip({
        electronDir: fixture.electronDir,
        zipPath,
        platform: process.platform,
        env: process.env,
      }),
    ).rejects.toThrow(pattern);
    expect(readFileSync(join(fixture.electronDir, 'dist', 'old-marker.txt'), 'utf8')).toBe('old');
    expect(readFileSync(join(fixture.electronDir, 'path.txt'), 'utf8')).toBe('old-path');
    expect(stagingEntries(fixture.electronDir)).toEqual([]);
  });

  it('cancels ZIP extraction via AbortSignal mid-write, stops writes and cleans staging', async () => {
    const fixture = makeZipCheckout({ oldDist: true });
    const zipPath = writeZip(fixture.root, slowZipEntries(1200));
    const controller = new AbortController();
    const pending = installElectronFromZip({
      electronDir: fixture.electronDir,
      zipPath,
      platform: process.platform,
      env: process.env,
      signal: controller.signal,
    });
    const stageDeadline = Date.now() + 5000;
    let stageDir;
    while (Date.now() < stageDeadline) {
      stageDir = readdirSync(fixture.electronDir).find((name) =>
        name.startsWith('.electron-repair-stage-'),
      );
      if (
        stageDir !== undefined &&
        existsSync(join(fixture.electronDir, stageDir, 'dist', 'filler', 'file-0.txt'))
      ) {
        break;
      }
      await wait(5);
    }
    expect(stageDir).toBeDefined();
    expect(
      existsSync(join(fixture.electronDir, stageDir, 'dist', 'filler', 'file-0.txt')),
    ).toBe(true);
    controller.abort();
    await expect(pending).rejects.toThrow(/取消|abort/u);
    expect(readFileSync(join(fixture.electronDir, 'dist', 'old-marker.txt'), 'utf8')).toBe('old');
    expect(readFileSync(join(fixture.electronDir, 'path.txt'), 'utf8')).toBe('old-path');
    expect(stagingEntries(fixture.electronDir)).toEqual([]);
    const entriesAtReject = readdirSync(fixture.electronDir).sort();
    await wait(150);
    expect(readdirSync(fixture.electronDir).sort()).toEqual(entriesAtReject);
    expect(stagingEntries(fixture.electronDir)).toEqual([]);
    expect(readFileSync(join(fixture.electronDir, 'dist', 'old-marker.txt'), 'utf8')).toBe('old');
  });

  it('rejects a tampered cached ZIP checksum and preserves old dist', async () => {
    const fixture = makeOldDistFixture();
    const { server, url } = await startRejectingMirrorServer();
    const previousMirror = process.env.ELECTRON_MIRROR;
    try {
      process.env.ELECTRON_MIRROR = url;
      await createLocalCache(fixture, baseZipEntries());
    } finally {
      if (previousMirror === undefined) delete process.env.ELECTRON_MIRROR;
      else process.env.ELECTRON_MIRROR = previousMirror;
    }
    writeFileSync(fixture.zipPath, Buffer.from('tampered zip bytes'));
    try {
      const result = await runDevDeps(fixture.root, ['--require-electron'], {
        ...baseRecoveryEnv(fixture),
        ELECTRON_MIRROR: url,
      });
      expect(result.code).toBe(1);
      expect(result.stderr).toContain('Electron 自动恢复失败');
      expect(result.stdout).not.toContain('Electron binary ready');
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolveClose) => server.close(() => resolveClose()));
    }
    expect(readFileSync(join(fixture.electronDir, 'dist', 'old-marker.txt'), 'utf8')).toBe('old');
    expect(readFileSync(join(fixture.electronDir, 'path.txt'), 'utf8')).toBe('old-path');
    expect(existsSync(fixture.installMarker)).toBe(false);
    expect(stagingEntries(fixture.electronDir)).toEqual([]);
    expect(lockEntries(fixture.electronDir)).toEqual([]);
  });

  it('keeps old dist intact when recovery fails', async () => {
    const fixture = makeOldDistFixture();
    await createLocalCache(
      fixture,
      baseZipEntries().filter((entry) => entry.name !== 'version'),
    );
    await expect(
      repairElectronBinary({ root: fixture.root, env: baseRecoveryEnv(fixture) }),
    ).rejects.toThrow(/version/u);
    expect(readFileSync(join(fixture.electronDir, 'dist', 'old-marker.txt'), 'utf8')).toBe('old');
    expect(readFileSync(join(fixture.electronDir, 'path.txt'), 'utf8')).toBe('old-path');
    expect(stagingEntries(fixture.electronDir)).toEqual([]);
    expect(lockEntries(fixture.electronDir)).toEqual([]);
  });
});

describe('dev-deps atomic publish and rollback boundaries', () => {
  function makeStage(stageRoot, { includePath = true, lockedDir = false } = {}) {
    mkdirSync(join(stageRoot, 'dist'), { recursive: true });
    writeFileSync(join(stageRoot, 'dist', 'version'), '39.8.10', 'utf8');
    if (lockedDir) {
      const locked = join(stageRoot, 'dist', 'locked');
      mkdirSync(locked, { recursive: true });
      writeFileSync(join(locked, 'new.txt'), 'new', 'utf8');
      chmodSync(locked, 0o555);
    }
    if (includePath) {
      writeFileSync(join(stageRoot, 'path.txt'), platformPath(), 'utf8');
    }
  }

  it.skipIf(process.platform === 'win32')(
    'keeps the newly committed dist when backup cleanup fails',
    async () => {
      const fixture = makeCheckout({ pathTxt: false, distBinary: false, distVersion: false });
      const oldLocked = join(fixture.electronDir, 'dist', 'locked');
      mkdirSync(oldLocked, { recursive: true });
      writeFileSync(join(oldLocked, 'old.txt'), 'old', 'utf8');
      chmodSync(oldLocked, 0o555);
      writeFileSync(join(fixture.electronDir, 'path.txt'), 'old-path', 'utf8');
      const stageRoot = join(tempDir('sl-stage-'), 'stage');
      makeStage(stageRoot);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        await publishStagedElectron({ stageRoot, electronDir: fixture.electronDir });
        const warnings = warn.mock.calls.map((call) => String(call[0])).join('\n');
        expect(warnings).toContain('.electron-repair-backup-');
        expect(readFileSync(join(fixture.electronDir, 'dist', 'version'), 'utf8')).toBe('39.8.10');
        expect(readFileSync(join(fixture.electronDir, 'path.txt'), 'utf8')).toBe(platformPath());
        const backups = readdirSync(fixture.electronDir).filter((name) =>
          name.startsWith('.electron-repair-backup-'),
        );
        expect(backups).toHaveLength(1);
        const backupLocked = join(fixture.electronDir, backups[0], 'dist', 'locked');
        expect(readFileSync(join(backupLocked, 'old.txt'), 'utf8')).toBe('old');
        chmodSync(backupLocked, 0o755);
        rmSync(join(fixture.electronDir, backups[0]), { recursive: true, force: true });
      } finally {
        if (existsSync(oldLocked)) chmodSync(oldLocked, 0o755);
        warn.mockRestore();
      }
    },
  );

  it('rolls back old dist/path when commit fails midway', async () => {
    const fixture = makeCheckout();
    writeFileSync(join(fixture.electronDir, 'dist', 'old-marker.txt'), 'old', 'utf8');
    const oldPath = readFileSync(join(fixture.electronDir, 'path.txt'), 'utf8');
    const stageRoot = join(tempDir('sl-stage-'), 'stage');
    makeStage(stageRoot, { includePath: false });

    await expect(
      publishStagedElectron({ stageRoot, electronDir: fixture.electronDir }),
    ).rejects.toThrow();
    expect(readFileSync(join(fixture.electronDir, 'dist', 'old-marker.txt'), 'utf8')).toBe('old');
    expect(readFileSync(join(fixture.electronDir, 'path.txt'), 'utf8')).toBe(oldPath);
    expect(
      readdirSync(fixture.electronDir).filter((name) =>
        name.startsWith('.electron-repair-backup-'),
      ),
    ).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')(
    'preserves unrecovered backup directory and reports its path when rollback also fails',
    async () => {
      const fixture = makeCheckout({ pathTxt: false, distBinary: false, distVersion: false });
      mkdirSync(join(fixture.electronDir, 'dist'), { recursive: true });
      writeFileSync(join(fixture.electronDir, 'dist', 'old-marker.txt'), 'old', 'utf8');
      writeFileSync(join(fixture.electronDir, 'path.txt'), 'old-path', 'utf8');
      const stageRoot = join(tempDir('sl-stage-'), 'stage');
      makeStage(stageRoot, { includePath: false, lockedDir: true });
      const newLocked = join(fixture.electronDir, 'dist', 'locked');
      try {
        let message = '';
        try {
          await publishStagedElectron({ stageRoot, electronDir: fixture.electronDir });
        } catch (error) {
          message = error instanceof Error ? error.message : String(error);
        }
        expect(message).toContain('备份保留在');
        expect(message).toContain('.electron-repair-backup-');
        const backupMatch = message.match(/\.electron-repair-backup-[A-Za-z0-9_-]+/u);
        expect(backupMatch).not.toBeNull();
        const backupDir = join(fixture.electronDir, backupMatch[0]);
        expect(existsSync(backupDir)).toBe(true);
        expect(readFileSync(join(backupDir, 'dist', 'old-marker.txt'), 'utf8')).toBe('old');
        expect(readFileSync(join(fixture.electronDir, 'path.txt'), 'utf8')).toBe('old-path');
      } finally {
        if (existsSync(newLocked)) chmodSync(newLocked, 0o755);
        for (const name of readdirSync(fixture.electronDir)) {
          if (!name.startsWith('.electron-repair-backup-')) continue;
          const backupLocked = join(fixture.electronDir, name, 'dist', 'locked');
          if (existsSync(backupLocked)) chmodSync(backupLocked, 0o755);
        }
      }
    },
  );
});
