#!/usr/bin/env node
/**
 * Stages the packaged desktop runtime resources under `apps/desktop/.staged-resources/`.
 *
 * The staged tree is consumed by electron-builder's `extraResources`, so it must be a
 * self-contained, symlink-free copy of:
 *   - the bundled control-plane `server.js`
 *   - the built SPA (`web/`, without source maps)
 *   - database migrations
 *   - the sandbox skill-runner harness
 *   - the exact runtime node_modules dependency closure for the target platform/arch
 */

import {
  closeSync,
  cpSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const desktopDir = resolve(scriptDir, '..');
const repoRoot = resolve(desktopDir, '..', '..');
const selfhostDir = join(repoRoot, 'apps', 'selfhost-server');
const stagedDir = join(desktopDir, '.staged-resources');

const ROOT_PACKAGES = [
  'hono',
  '@hono/node-server',
  '@electric-sql/pglite',
  'drizzle-orm',
  'playwright-core',
  'ws',
  '@napi-rs/canvas',
];

const CANVAS_NATIVE_PACKAGES = {
  'darwin-arm64': '@napi-rs/canvas-darwin-arm64',
  'darwin-x64': '@napi-rs/canvas-darwin-x64',
  'win32-x64': '@napi-rs/canvas-win32-x64-msvc',
  'win32-arm64': '@napi-rs/canvas-win32-arm64-msvc',
};

function fail(message) {
  console.error(`[stage-resources] 错误 / Error: ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  let platform = process.platform;
  let arch = process.arch;
  let checkNative;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') {
      continue;
    } else if (arg === '--platform') {
      platform = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--platform=')) {
      platform = arg.slice('--platform='.length);
    } else if (arg === '--arch') {
      arch = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--arch=')) {
      arch = arg.slice('--arch='.length);
    } else if (arg === '--check-native') {
      checkNative = argv[i + 1];
      if (checkNative === undefined || checkNative.startsWith('--')) {
        fail('--check-native 缺少文件路径 / --check-native requires a file path');
      }
      i += 1;
    } else if (arg.startsWith('--check-native=')) {
      checkNative = arg.slice('--check-native='.length);
      if (checkNative === '') {
        fail('--check-native 缺少文件路径 / --check-native requires a file path');
      }
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/stage-resources.mjs [--platform darwin|win32] [--arch arm64|x64]\n' +
          '       node scripts/stage-resources.mjs [--platform ...] [--arch ...] --check-native <file>',
      );
      process.exit(0);
    } else {
      fail(`未知参数 / Unknown argument: ${arg}`);
    }
  }
  if (platform !== 'darwin' && platform !== 'win32') {
    fail(`不支持的平台 / Unsupported platform: ${platform} (expected darwin or win32)`);
  }
  if (arch !== 'arm64' && arch !== 'x64') {
    fail(`不支持的架构 / Unsupported arch: ${arch} (expected arm64 or x64)`);
  }
  return { platform, arch, checkNative };
}

function requireFile(path, label) {
  if (!existsSync(path) || !statSync(path).isFile()) {
    fail(`缺少构建产物 / Missing required build artifact: ${label} (${path})`);
  }
}

function resolvePackageFrom(fromDir, packageName) {
  let dir = fromDir;
  for (;;) {
    const candidate = join(dir, 'node_modules', packageName);
    if (existsSync(candidate)) {
      try {
        const real = realpathSync(candidate);
        if (statSync(real).isDirectory()) return real;
      } catch {
        // broken symlink: keep walking up
      }
    }
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

function readPackageJson(packageDir) {
  const manifestPath = join(packageDir, 'package.json');
  if (!existsSync(manifestPath)) {
    fail(`包缺少 package.json / Package has no package.json: ${packageDir}`);
  }
  try {
    return JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (error) {
    fail(`无法解析 package.json / Cannot parse package.json at ${manifestPath}: ${error.message}`);
  }
}

function platformMatches(manifest, platform, arch) {
  const osList = Array.isArray(manifest.os) ? manifest.os : undefined;
  const cpuList = Array.isArray(manifest.cpu) ? manifest.cpu : undefined;
  if (osList !== undefined && !osList.includes(platform)) return false;
  if (cpuList !== undefined && !cpuList.includes(arch)) return false;
  return true;
}

function findNativeBinaries(dir) {
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules') continue;
      results.push(...findNativeBinaries(path));
    } else if (entry.isFile() && entry.name.endsWith('.node')) {
      results.push(path);
    }
  }
  return results;
}

const MACHO_CPU_TYPES = {
  arm64: 0x0100000c,
  x64: 0x01000007,
};
const PE_MACHINE_TYPES = {
  x64: 0x8664,
  arm64: 0xaa64,
};

function readFileRange(filePath, offset, length) {
  const fd = openSync(filePath, 'r');
  try {
    const info = fstatSync(fd);
    if (offset < 0 || offset >= info.size || length <= 0) return Buffer.alloc(0);
    const actual = Math.min(length, info.size - offset);
    const buffer = Buffer.alloc(actual);
    const bytesRead = readSync(fd, buffer, 0, actual, offset);
    return bytesRead === actual ? buffer : buffer.subarray(0, bytesRead);
  } finally {
    closeSync(fd);
  }
}

/**
 * Pure-Node native binary validation: parses Mach-O magic/cputype for macOS and PE MZ/Machine
 * for Windows, without shelling out to `file`.
 */
function validateNativeBinary(filePath, platform, arch) {
  if (!existsSync(filePath) || !statSync(filePath).isFile()) {
    fail(`原生二进制不存在 / Native binary missing: ${filePath}`);
  }
  const size = statSync(filePath).size;
  if (size <= 0) {
    fail(`原生二进制为空 / Native binary is empty: ${filePath}`);
  }

  if (platform === 'darwin') {
    const expectedCpu = MACHO_CPU_TYPES[arch];
    if (expectedCpu === undefined) {
      fail(`不支持的 Mach-O 架构 / Unsupported Mach-O arch: ${arch}`);
    }
    const head = readFileRange(filePath, 0, 32);
    if (head.length < 8) {
      fail(`原生二进制头部过短 / Native binary header too short: ${filePath} (${String(size)} bytes)`);
    }
    const magicLE = head.readUInt32LE(0);
    const magicBE = head.readUInt32BE(0);
    if (magicLE === 0xfeedfacf) {
      const cputype = head.readUInt32LE(4);
      if (cputype !== expectedCpu) {
        fail(
          `Mach-O 架构不匹配 / Mach-O arch mismatch for ${filePath}: expected ${arch} (0x${expectedCpu.toString(16)}), got 0x${cputype.toString(16)}`,
        );
      }
      return { format: 'mach-o-64-le', detail: `magic=0xfeedfacf cputype=0x${cputype.toString(16)}` };
    }
    if (magicBE === 0xfeedfacf) {
      const cputype = head.readUInt32BE(4);
      if (cputype !== expectedCpu) {
        fail(
          `Mach-O 架构不匹配 / Mach-O arch mismatch for ${filePath}: expected ${arch} (0x${expectedCpu.toString(16)}), got 0x${cputype.toString(16)}`,
        );
      }
      return { format: 'mach-o-64-be', detail: `magic=0xfeedfacf cputype=0x${cputype.toString(16)}` };
    }
    if (magicBE === 0xcafebabe || magicBE === 0xcafebabf) {
      const fat64 = magicBE === 0xcafebabf;
      const entrySize = fat64 ? 32 : 20;
      const nfat = head.readUInt32BE(4);
      if (nfat <= 0 || nfat > 32) {
        fail(`Mach-O fat 头部非法 / Invalid Mach-O fat header in ${filePath}: nfat=${String(nfat)}`);
      }
      const table = readFileRange(filePath, 8, nfat * entrySize);
      if (table.length < nfat * entrySize) {
        fail(`Mach-O fat 头部截断 / Truncated Mach-O fat header in ${filePath}`);
      }
      const cputypes = [];
      for (let i = 0; i < nfat; i += 1) {
        cputypes.push(table.readUInt32BE(i * entrySize));
      }
      if (!cputypes.includes(expectedCpu)) {
        fail(
          `Mach-O fat 架构不匹配 / Mach-O fat binary ${filePath} lacks ${arch} (0x${expectedCpu.toString(16)}): found [${cputypes
            .map((value) => `0x${value.toString(16)}`)
            .join(', ')}]`,
        );
      }
      return {
        format: fat64 ? 'mach-o-fat64' : 'mach-o-fat',
        detail: `magic=0x${magicBE.toString(16)} cputypes=[${cputypes
          .map((value) => `0x${value.toString(16)}`)
          .join(', ')}]`,
      };
    }
    fail(
      `不是受支持的 Mach-O 原生二进制 / Not a supported Mach-O binary: ${filePath} (magicLE=0x${magicLE.toString(16)}, magicBE=0x${magicBE.toString(16)})`,
    );
  }

  if (platform === 'win32') {
    const expectedMachine = PE_MACHINE_TYPES[arch];
    if (expectedMachine === undefined) {
      fail(`不支持的 PE 架构 / Unsupported PE arch: ${arch}`);
    }
    const dos = readFileRange(filePath, 0, 64);
    if (dos.length < 64 || dos[0] !== 0x4d || dos[1] !== 0x5a) {
      fail(`不是 PE 原生二进制（缺少 MZ 头）/ Not a PE binary (missing MZ header): ${filePath}`);
    }
    const peOffset = dos.readUInt32LE(0x3c);
    const pe = readFileRange(filePath, peOffset, 6);
    if (pe.length < 6 || pe.toString('ascii', 0, 4) !== 'PE\0\0') {
      fail(`PE 签名缺失或截断 / Missing or truncated PE signature: ${filePath}`);
    }
    const machine = pe.readUInt16LE(4);
    if (machine !== expectedMachine) {
      fail(
        `PE 架构不匹配 / PE machine mismatch for ${filePath}: expected ${arch} (0x${expectedMachine.toString(16)}), got 0x${machine.toString(16)}`,
      );
    }
    return { format: 'pe', detail: `magic=MZ machine=0x${machine.toString(16)}` };
  }

  fail(`不支持的原生二进制平台 / Unsupported native binary platform: ${platform}`);
}

function validateNativePackage(packageDir, platform, arch, label) {
  const manifest = readPackageJson(packageDir);
  if (!platformMatches(manifest, platform, arch)) {
    fail(
      `${label} 的 package.json os/cpu 不匹配目标平台架构 / ${label} manifest os/cpu does not match ${platform}-${arch}: ` +
        `os=${JSON.stringify(manifest.os ?? null)} cpu=${JSON.stringify(manifest.cpu ?? null)}`,
    );
  }
  const binaries = findNativeBinaries(packageDir);
  if (binaries.length === 0) {
    fail(`${label} 不含 .node 文件 / ${label} has no .node binary: ${packageDir}`);
  }
  return binaries.map((binary) => ({
    path: binary,
    ...validateNativeBinary(binary, platform, arch),
  }));
}

function copyPackageTree(sourceDir, destDir) {
  mkdirSync(dirname(destDir), { recursive: true });
  cpSync(sourceDir, destDir, {
    recursive: true,
    dereference: true,
    filter: (source) => {
      const rel = relative(sourceDir, source);
      if (rel === '') return true;
      const parts = rel.split(sep);
      return !parts.includes('node_modules') && !parts.includes('.git');
    },
  });
}

function walkStaged(dir) {
  const files = [];
  const symlinks = [];
  const dirs = [];
  const visit = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      const info = lstatSync(path);
      if (info.isSymbolicLink()) {
        symlinks.push(path);
      } else if (info.isDirectory()) {
        dirs.push(path);
        visit(path);
      } else if (info.isFile()) {
        files.push({ path, size: info.size });
      }
    }
  };
  visit(dir);
  return { files, symlinks, dirs };
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${String(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function summarizeDir(dir) {
  const info = statSync(dir);
  if (info.isFile()) return { count: 1, bytes: info.size };
  const { files } = walkStaged(dir);
  const bytes = files.reduce((sum, file) => sum + file.size, 0);
  return { count: files.length, bytes };
}

const { platform, arch, checkNative } = parseArgs(process.argv.slice(2));
const targetKey = `${platform}-${arch}`;
const targetNativeCanvas = CANVAS_NATIVE_PACKAGES[targetKey];
if (targetNativeCanvas === undefined) {
  fail(`没有 @napi-rs/canvas 目标平台映射 / No @napi-rs/canvas native mapping for ${targetKey}`);
}

if (checkNative !== undefined) {
  const binaryPath = resolve(checkNative);
  const verified = validateNativeBinary(binaryPath, platform, arch);
  console.log(
    `[stage-resources] 原生二进制校验通过 / native binary verified: ${binaryPath} (target=${targetKey}, ${verified.format}, ${verified.detail})`,
  );
  process.exit(0);
}

console.log(`[stage-resources] 目标 / target: ${targetKey}`);

// 1. Rebuild the staging directory from scratch.
rmSync(stagedDir, { recursive: true, force: true });
mkdirSync(stagedDir, { recursive: true });

// 2. Copy fixed runtime assets.
const serverSource = join(selfhostDir, 'dist', 'server.js');
requireFile(serverSource, 'apps/selfhost-server/dist/server.js');
cpSync(serverSource, join(stagedDir, 'server.js'));

const webSource = join(repoRoot, 'apps', 'web-ui', 'dist');
if (!existsSync(webSource) || !statSync(webSource).isDirectory()) {
  fail(`缺少前端构建目录 / Missing web build directory: ${webSource} (run pnpm --filter @secondloop/web-ui run build)`);
}
cpSync(webSource, join(stagedDir, 'web'), {
  recursive: true,
  filter: (source) => !source.endsWith('.map'),
});
const webIndex = join(stagedDir, 'web', 'index.html');
requireFile(webIndex, 'web/index.html');

const migrationsSource = join(repoRoot, 'packages', 'db', 'migrations');
if (!existsSync(migrationsSource) || !statSync(migrationsSource).isDirectory()) {
  fail(`缺少数据库迁移目录 / Missing migrations directory: ${migrationsSource}`);
}
cpSync(migrationsSource, join(stagedDir, 'migrations'), { recursive: true });
const journalPath = join(stagedDir, 'migrations', 'meta', '_journal.json');
requireFile(journalPath, 'migrations/meta/_journal.json');
let journal;
try {
  journal = JSON.parse(readFileSync(journalPath, 'utf8'));
} catch (error) {
  fail(`无法解析迁移 journal / Cannot parse migrations journal: ${error.message}`);
}
if (!Array.isArray(journal.entries) || journal.entries.length < 36) {
  fail(
    `迁移 journal 条目不足 / migrations/meta/_journal.json has ${String(journal.entries?.length ?? 0)} entries, expected at least 36`,
  );
}

const harnessSource = join(repoRoot, 'packages', 'skill-runner', 'dist', 'harness.js');
requireFile(harnessSource, 'packages/skill-runner/dist/harness.js');
mkdirSync(join(stagedDir, 'skill-runner'), { recursive: true });
cpSync(harnessSource, join(stagedDir, 'skill-runner', 'harness.js'));

// 3. Build the exact node_modules dependency closure for the target platform/arch.
const stagedNodeModules = join(stagedDir, 'node_modules');
mkdirSync(stagedNodeModules, { recursive: true });

/** Top-level staged slots: packageName -> { realDir, version, dest } */
const rootSlots = new Map();
/** Dests already copied/processed: destPath -> { realDir, version } */
const processedDests = new Map();
const activeRealPaths = new Set();

function placePackage({ realDir, destDir, packageName, manifest, parentLabel }) {
  const version = String(manifest.version ?? '0.0.0');
  const existing = processedDests.get(destDir);
  if (existing !== undefined) {
    if (existing.realDir !== realDir) {
      fail(
        `目标目录上下文冲突 / Destination context conflict at ${destDir}: ${existing.realDir} (v${existing.version}) vs ${realDir} (v${version}) (${parentLabel})`,
      );
    }
    return;
  }
  if (existsSync(destDir)) {
    fail(
      `目标目录已存在但未登记 / Destination already exists without processing record: ${destDir} (${parentLabel})`,
    );
  }
  copyPackageTree(realDir, destDir);
  processedDests.set(destDir, { realDir, version });
  resolveDependencies({ parentRealDir: realDir, parentDestDir: destDir, manifest, parentLabel: packageName });
}

function placeDependency({ parentRealDir, parentDestDir, parentManifest, packageName, optional }) {
  const realDir = resolvePackageFrom(parentRealDir, packageName);
  if (realDir === undefined) {
    if (optional) return;
    fail(
      `缺少运行时依赖 / Missing runtime dependency "${packageName}" required by ${parentManifest.name ?? 'unknown'} (searched from ${parentRealDir})`,
    );
  }
  const manifest = readPackageJson(realDir);
  if (optional && !platformMatches(manifest, platform, arch)) return;

  const version = String(manifest.version ?? '0.0.0');
  const rootSlot = rootSlots.get(packageName);
  let destDir;
  if (rootSlot === undefined) {
    destDir = join(stagedNodeModules, packageName);
    rootSlots.set(packageName, { realDir, version, dest: destDir });
  } else if (rootSlot.realDir === realDir) {
    destDir = rootSlot.dest;
  } else {
    // Same package name but a different resolved source (different version or peer context):
    // nest under the requiring package so Node's lookup from this parent finds the right copy.
    destDir = join(parentDestDir, 'node_modules', packageName);
  }

  if (activeRealPaths.has(realDir)) return;
  activeRealPaths.add(realDir);
  try {
    placePackage({
      realDir,
      destDir,
      packageName,
      manifest,
      parentLabel: parentManifest.name ?? 'unknown',
    });
  } finally {
    activeRealPaths.delete(realDir);
  }
}

function resolveDependencies({ parentRealDir, parentDestDir, manifest, parentLabel }) {
  const dependencies = manifest.dependencies ?? {};
  const peerDependencies = manifest.peerDependencies ?? {};
  const peerDependenciesMeta = manifest.peerDependenciesMeta ?? {};
  const optionalDependencies = manifest.optionalDependencies ?? {};

  for (const packageName of Object.keys(dependencies)) {
    placeDependency({
      parentRealDir,
      parentDestDir,
      parentManifest: manifest,
      packageName,
      optional: false,
    });
  }

  for (const packageName of Object.keys(peerDependencies)) {
    if (peerDependenciesMeta[packageName]?.optional === true) continue;
    placeDependency({
      parentRealDir,
      parentDestDir,
      parentManifest: manifest,
      packageName,
      optional: false,
    });
  }

  if (manifest.name === '@napi-rs/canvas') {
    // Only the target platform native binary may enter the staged tree; fail closed if the
    // local install does not have it (e.g. cross-staging win32-x64 on macOS arm64).
    const nativeRealDir = resolvePackageFrom(parentRealDir, targetNativeCanvas);
    if (nativeRealDir === undefined) {
      fail(
        `目标平台原生包缺失 / Missing target native package "${targetNativeCanvas}" for ${targetKey} (required by ${parentLabel}). ` +
          '请在与目标平台/架构匹配的环境安装依赖后再执行 stage；拒绝静默漏拷或混入异平台 .node。 / Refusing to stage without the matching native .node binary.',
      );
    }
    validateNativePackage(nativeRealDir, platform, arch, `源目标原生包 / source ${targetNativeCanvas}`);
    placeDependency({
      parentRealDir,
      parentDestDir,
      parentManifest: manifest,
      packageName: targetNativeCanvas,
      optional: false,
    });
    return;
  }

  for (const packageName of Object.keys(optionalDependencies)) {
    placeDependency({
      parentRealDir,
      parentDestDir,
      parentManifest: manifest,
      packageName,
      optional: true,
    });
  }
}

for (const packageName of ROOT_PACKAGES) {
  const realDir = resolvePackageFrom(selfhostDir, packageName);
  if (realDir === undefined) {
    fail(
      `缺少根运行时依赖 / Missing root runtime package "${packageName}" from apps/selfhost-server/node_modules`,
    );
  }
  const manifest = readPackageJson(realDir);
  const version = String(manifest.version ?? '0.0.0');
  const destDir = join(stagedNodeModules, packageName);
  rootSlots.set(packageName, { realDir, version, dest: destDir });
  if (activeRealPaths.has(realDir)) continue;
  activeRealPaths.add(realDir);
  try {
    placePackage({
      realDir,
      destDir,
      packageName,
      manifest,
      parentLabel: 'root',
    });
  } finally {
    activeRealPaths.delete(realDir);
  }
}

// 4. Final fail-closed assertions.
const stagedScan = walkStaged(stagedDir);
if (stagedScan.symlinks.length > 0) {
  fail(
    `暂存目录残留符号链接 / Staged tree contains symlinks: ${stagedScan.symlinks
      .slice(0, 10)
      .join(', ')}${stagedScan.symlinks.length > 10 ? ' …' : ''}`,
  );
}

const canvasNativeDirs = [];
for (const dir of stagedScan.dirs) {
  const parent = dirname(dir);
  const grandParent = dirname(parent);
  if (parent.endsWith(`${sep}@napi-rs`) && grandParent.endsWith(`${sep}node_modules`)) {
    const base = dir.slice(parent.length + 1);
    if (base.startsWith('canvas-')) {
      canvasNativeDirs.push({ name: `@napi-rs/${base}`, path: dir });
    }
  }
}

const wrongCanvasNatives = canvasNativeDirs.filter((entry) => entry.name !== targetNativeCanvas);
if (wrongCanvasNatives.length > 0) {
  fail(
    `混入异平台 @napi-rs/canvas 原生包 / Wrong-platform @napi-rs/canvas packages staged for ${targetKey}: ${wrongCanvasNatives
      .map((entry) => entry.name)
      .join(', ')}`,
  );
}
const expectedCanvasNative = canvasNativeDirs.find((entry) => entry.name === targetNativeCanvas);
if (expectedCanvasNative === undefined) {
  fail(`缺少目标 @napi-rs/canvas 原生包 / Missing staged native package ${targetNativeCanvas} for ${targetKey}`);
}
const stagedNativeBinaries = validateNativePackage(
  expectedCanvasNative.path,
  platform,
  arch,
  `暂存目标原生包 / staged ${targetNativeCanvas}`,
);
for (const binary of stagedNativeBinaries) {
  console.log(
    `[stage-resources] 原生二进制校验通过 / native binary verified: ${relative(stagedDir, binary.path)} ` +
      `(target=${targetKey}, ${binary.format}, ${binary.detail})`,
  );
}

const pgliteDir = join(stagedNodeModules, '@electric-sql', 'pglite');
const pgliteWasm = join(pgliteDir, 'dist', 'pglite.wasm');
const pgliteData = join(pgliteDir, 'dist', 'pglite.data');
requireFile(pgliteWasm, 'node_modules/@electric-sql/pglite/dist/pglite.wasm');
requireFile(pgliteData, 'node_modules/@electric-sql/pglite/dist/pglite.data');

for (const [label, path] of [
  ['server.js', join(stagedDir, 'server.js')],
  ['web/index.html', webIndex],
  ['migrations/meta/_journal.json', journalPath],
  ['skill-runner/harness.js', join(stagedDir, 'skill-runner', 'harness.js')],
]) {
  requireFile(path, label);
}

// 5. Summary.
const summaryRows = [];
const pushSummary = (label, path) => {
  const { count, bytes } = summarizeDir(path);
  summaryRows.push({ label, count, bytes });
};
pushSummary('server.js', join(stagedDir, 'server.js'));
pushSummary('web', join(stagedDir, 'web'));
pushSummary('migrations', join(stagedDir, 'migrations'));
pushSummary('skill-runner', join(stagedDir, 'skill-runner'));
pushSummary('node_modules', stagedNodeModules);
pushSummary('.staged-resources (total)', stagedDir);

const stagedPackages = [];
const collectPackages = (nodeModulesDir, prefix = '') => {
  for (const entry of readdirSync(nodeModulesDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === '.bin') continue;
    if (entry.name.startsWith('@')) {
      for (const scoped of readdirSync(join(nodeModulesDir, entry.name), { withFileTypes: true })) {
        if (scoped.isDirectory()) {
          stagedPackages.push(`${prefix}${entry.name}/${scoped.name}`);
        }
      }
    } else {
      stagedPackages.push(`${prefix}${entry.name}`);
    }
  }
};
collectPackages(stagedNodeModules);

const pgliteStats = summarizeDir(pgliteDir);
const pgliteDistFiles = readdirSync(join(pgliteDir, 'dist')).filter((name) => !name.endsWith('.map'));
const pgliteTarGzCount = pgliteDistFiles.filter((name) => name.endsWith('.tar.gz')).length;

console.log(`[stage-resources] 目标原生包 / target native package: ${targetNativeCanvas}`);
console.log(
  `[stage-resources] 目标 .node / target binaries: ${stagedNativeBinaries
    .map((binary) => relative(stagedDir, binary.path))
    .join(', ')}`,
);
console.log(
  `[stage-resources] @electric-sql/pglite: ${formatBytes(pgliteStats.bytes)} (${String(pgliteStats.count)} files), ` +
    `pglite.wasm=${formatBytes(statSync(pgliteWasm).size)}, pglite.data=${formatBytes(statSync(pgliteData).size)}, ` +
    `${String(pgliteTarGzCount)} *.tar.gz in dist/`,
);
for (const row of summaryRows) {
  console.log(
    `[stage-resources] ${row.label}: ${String(row.count)} file(s), ${formatBytes(row.bytes)}`,
  );
}
console.log(`[stage-resources] 暂存包 / staged packages (${String(stagedPackages.length)}): ${stagedPackages.sort().join(', ')}`);
console.log(`[stage-resources] 完成 / staged resources ready at ${stagedDir}`);
