#!/usr/bin/env node
/**
 * SecondLoop 打包产物启动烟测 / Packaged-artifact smoke test (macOS + Windows).
 *
 * 真实启动 electron-builder 产出的应用二进制，在全新隔离的 userData 目录下验证：
 * - 主进程按 smoke 契约写出报告并干净退出（退出码 0，且 report.pid 等于本次 child.pid）
 * - 报告固定读取 `<tmpUserData>/smoke-report.json`，仅通过 env 开关 `SECONDLOOP_SMOKE_TEST_REPORT=1` 启用
 * - 独立校验 secret.key 权限、PGlite 数据目录、迁移 journal、pglite wasm/data
 * - 用 `ELECTRON_RUN_AS_NODE=1 <appExe> -e ...` 打开真实 database，校验
 *   drizzle.__drizzle_migrations 行数与每条 SHA-256 均与 journal/SQL 文件逐条一致
 * - 用 `ELECTRON_RUN_AS_NODE=1 <appExe> -e ...` 验证 harness.js 可被真实加载
 * - 应用包目录在启动前后零写入（新增/删除/大小/mtime 变化均为 0）
 * - 仅按本次 child.pid 的子孙 PID 链校验/清理，退出后零残留进程
 * - 可选 `--installer <nsis.exe>`：静默安装 → 安装后烟测 → 静默卸载 → 隔离 userData 未被删除
 * - 可选 `--verify-default-appdata-preserved`（仅一次性 Windows CI runner 显式开启）：
 *   要求默认 `%APPDATA%\SecondLoop` 原本不存在，放入唯一标记，卸载后校验标记逐字节保留并清理
 *
 * Usage:
 *   node scripts/smoke-packaged.mjs [--app <app|zip|exe>] [--report <json>]
 *     [--timeout-ms <ms>] [--installer <nsis.exe>] [--verify-default-appdata-preserved] [--keep-tmp]
 */

import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const desktopDir = resolve(scriptDir, '..');
const repoRoot = resolve(desktopDir, '..', '..');
const releaseDir = join(desktopDir, 'release');
const DEFAULT_TIMEOUT_MS = 60000;
const MAX_CAPTURE = 512 * 1024;
const IS_MAC = process.platform === 'darwin';
const IS_WIN = process.platform === 'win32';

const READONLY_PATH_KEYS = new Set([
  'appPath',
  'resourcesPath',
  'migrationsDir',
  'webRoot',
  'runnerEntryPath',
  'serverBundlePath',
  'preloadPath',
]);
const WRITABLE_PATH_KEYS = new Set(['dataDir', 'userDataDir', 'prefsPath', 'logsDir']);

const checkResults = [];
const createdTempDirs = [];
const activeProcessTrees = [];

function log(message) {
  console.log(`[smoke] ${message}`);
}

function delay(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function tail(text, max = 4000) {
  const value = String(text ?? '');
  return value.length <= max ? value : `…${value.slice(-max)}`;
}

function recordCheck(scope, name, ok, detail = '') {
  checkResults.push({ scope, name, ok: Boolean(ok), detail: detail === '' ? undefined : String(detail) });
}

function requireCheck(scope, name, condition, detail = '') {
  recordCheck(scope, name, condition, detail);
  if (!condition) {
    throw new Error(`${name}${detail === '' ? '' : `: ${detail}`}`);
  }
}

function printUsage() {
  console.log(
    [
      'Usage: node apps/desktop/scripts/smoke-packaged.mjs [options]',
      '',
      'Options:',
      '  --app <path>       打包后的 .app / .zip / SecondLoop.exe / 含可执行文件的目录（缺省自动探测 release/）',
      '  --report <path>    将烟测摘要 JSON 复制到该路径（应用报告固定写入 <userData>/smoke-report.json）',
      '  --timeout-ms <n>   单次启动超时（默认 60000）',
      '  --installer <exe>  Windows NSIS 安装器（静默安装/卸载保留验证）',
      '  --verify-default-appdata-preserved  仅一次性 Windows CI runner：验证默认 %APPDATA%\\SecondLoop 卸载保留',
      '  --keep-tmp         保留临时 userData / 解压目录 / 安装目录',
      '  --help, -h         显示帮助',
    ].join('\n'),
  );
}

function parseArgs(argv) {
  const options = {
    app: undefined,
    report: undefined,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    installer: undefined,
    verifyDefaultAppdataPreserved: false,
    keepTmp: false,
  };
  const takeValue = (index, flag) => {
    const value = argv[index + 1];
    if (value === undefined || value === '' || value.startsWith('--')) {
      throw new Error(`参数缺少值 / Missing value for ${flag}`);
    }
    return value;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      printUsage();
      process.exit(0);
    } else if (arg === '--keep-tmp') {
      options.keepTmp = true;
    } else if (arg === '--verify-default-appdata-preserved') {
      options.verifyDefaultAppdataPreserved = true;
    } else if (arg === '--app') {
      options.app = takeValue(i, '--app');
      i += 1;
    } else if (arg.startsWith('--app=')) {
      options.app = arg.slice('--app='.length);
    } else if (arg === '--report') {
      options.report = takeValue(i, '--report');
      i += 1;
    } else if (arg.startsWith('--report=')) {
      options.report = arg.slice('--report='.length);
    } else if (arg === '--timeout-ms') {
      options.timeoutMs = Number(takeValue(i, '--timeout-ms'));
      i += 1;
    } else if (arg.startsWith('--timeout-ms=')) {
      options.timeoutMs = Number(arg.slice('--timeout-ms='.length));
    } else if (arg === '--installer') {
      options.installer = takeValue(i, '--installer');
      i += 1;
    } else if (arg.startsWith('--installer=')) {
      options.installer = arg.slice('--installer='.length);
    } else {
      throw new Error(`未知参数 / Unknown argument: ${arg}`);
    }
  }
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
    throw new Error(`--timeout-ms 必须为正数 / must be a positive number, got ${String(options.timeoutMs)}`);
  }
  options.timeoutMs = Math.floor(options.timeoutMs);
  if (options.app !== undefined && options.app.trim() === '') {
    throw new Error('--app 不能为空 / must not be empty');
  }
  if (options.report !== undefined && options.report.trim() === '') {
    throw new Error('--report 不能为空 / must not be empty');
  }
  if (options.installer !== undefined && options.installer.trim() === '') {
    throw new Error('--installer 不能为空 / must not be empty');
  }
  if (options.verifyDefaultAppdataPreserved && !IS_WIN) {
    throw new Error('--verify-default-appdata-preserved 仅支持 Windows / is supported on Windows only');
  }
  if (options.verifyDefaultAppdataPreserved && options.installer === undefined) {
    throw new Error('--verify-default-appdata-preserved 需要同时指定 --installer / requires --installer');
  }
  if (options.verifyDefaultAppdataPreserved && !isDisposableCiRunnerEnv()) {
    throw new Error(
      '--verify-default-appdata-preserved 仅允许在 CI/GitHub Actions 一次性 runner 上运行（需 CI=true 或 GITHUB_ACTIONS=true）/ refusing to touch default AppData outside CI',
    );
  }
  if (options.verifyDefaultAppdataPreserved) {
    // Fail closed as early as possible (before launching any app or installer) if the real
    // default %APPDATA%\SecondLoop directory already exists on this machine.
    resolveDefaultAppDataDirForVerify();
  }
  return options;
}

function isDisposableCiRunnerEnv() {
  return [process.env.CI, process.env.GITHUB_ACTIONS].some(
    (value) => typeof value === 'string' && value.trim().toLowerCase() === 'true',
  );
}

function resolveDefaultAppDataDirForVerify() {
  const appDataRoot = process.env.APPDATA;
  if (typeof appDataRoot !== 'string' || appDataRoot.trim() === '') {
    throw new Error('--verify-default-appdata-preserved 需要非空 APPDATA / requires non-empty APPDATA');
  }
  const defaultAppDataDir = resolve(appDataRoot.trim(), 'SecondLoop');
  if (pathExistsIncludingSymlink(defaultAppDataDir)) {
    throw new Error(
      `拒绝运行默认 AppData 保留测试：${defaultAppDataDir} 已存在 / refusing because default AppData directory already exists`,
    );
  }
  return defaultAppDataDir;
}

function makeTemp(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  createdTempDirs.push(dir);
  return dir;
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function canonicalizePath(input) {
  const absolute = resolve(input);
  try {
    return realpathSync(absolute);
  } catch {
    // Path may live inside app.asar or not exist yet: canonicalize the nearest existing ancestor.
  }
  let current = absolute;
  const suffix = [];
  for (;;) {
    const parent = dirname(current);
    if (parent === current) return absolute;
    suffix.unshift(basename(current));
    current = parent;
    try {
      return join(realpathSync(current), ...suffix);
    } catch {
      // Keep walking up.
    }
  }
}

function normalizeForCompare(input) {
  const canonical = canonicalizePath(input);
  return IS_WIN ? canonical.toLowerCase() : canonical;
}

function isSamePath(a, b) {
  return normalizeForCompare(a) === normalizeForCompare(b);
}

function isWithin(parent, child) {
  const normalizedParent = normalizeForCompare(parent);
  const normalizedChild = normalizeForCompare(child);
  if (normalizedParent === normalizedChild) return true;
  const rel = relative(normalizedParent, normalizedChild);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function repoSourceTreeRoots() {
  return [
    join(repoRoot, 'apps', 'desktop', 'src'),
    join(repoRoot, 'apps', 'desktop', 'dist'),
    join(repoRoot, 'apps', 'desktop', '.staged-resources'),
    join(repoRoot, 'apps', 'selfhost-server'),
    join(repoRoot, 'apps', 'web-ui'),
    join(repoRoot, 'packages'),
    join(repoRoot, 'node_modules'),
  ].map((root) => normalizeForCompare(root));
}

function isInRepoSourceTree(path) {
  const normalized = normalizeForCompare(path);
  for (const root of repoSourceTreeRoots()) {
    if (normalized === root) return true;
    const rel = relative(root, normalized);
    if (rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) {
      return true;
    }
  }
  return false;
}

function expectedResourcesDir(appDir) {
  return IS_MAC ? join(appDir, 'Contents', 'Resources') : join(appDir, 'resources');
}

function findMacAppBundles(root, maxDepth = 4) {
  const results = [];
  const visit = (dir, depth) => {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const fullPath = join(dir, entry.name);
      if (entry.name.endsWith('.app')) {
        if (existsSync(join(fullPath, 'Contents', 'MacOS', 'SecondLoop'))) {
          results.push(fullPath);
          continue;
        }
      }
      visit(fullPath, depth + 1);
    }
  };
  visit(root, 0);
  return results.sort();
}

function findFilesRecursive(root, predicate, maxDepth = Number.POSITIVE_INFINITY) {
  const results = [];
  const visit = (dir, depth) => {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(fullPath, depth + 1);
      } else if (entry.isFile() && predicate(fullPath)) {
        results.push(fullPath);
      }
    }
  };
  visit(root, 0);
  return results.sort();
}

function extractMacZip(zipPath) {
  if (!IS_MAC) {
    throw new Error('--app *.zip 仅支持 macOS / zip input is only supported on macOS');
  }
  const extractDir = makeTemp('secondloop-smoke-zip-');
  log(`解压 zip / Extracting ${zipPath} -> ${extractDir}`);
  const ditto = spawnSync('ditto', ['-x', '-k', zipPath, extractDir], {
    encoding: 'utf8',
    timeout: 180000,
  });
  let extractError = '';
  if (ditto.error !== undefined || ditto.status !== 0) {
    extractError = `${ditto.error?.message ?? ''} ${ditto.stderr ?? ''}`.trim();
    const unzip = spawnSync('unzip', ['-q', '-o', zipPath, '-d', extractDir], {
      encoding: 'utf8',
      timeout: 180000,
    });
    if (unzip.error !== undefined || unzip.status !== 0) {
      throw new Error(
        `解压 zip 失败 / Failed to extract ${zipPath}: ditto=${extractError || String(ditto.status)} unzip=${unzip.error?.message ?? ''} ${unzip.stderr ?? ''}`,
      );
    }
  }
  const bundles = findMacAppBundles(extractDir, 4);
  if (bundles.length === 0) {
    throw new Error(`zip 中未找到 SecondLoop.app / No SecondLoop.app found inside ${zipPath}`);
  }
  return bundles[0];
}

function buildAppTarget(appDirInput, exeInput) {
  const appDir = realpathSync(resolve(appDirInput));
  let exePath;
  if (exeInput !== undefined) {
    exePath = resolve(exeInput);
  } else if (IS_MAC) {
    exePath = join(appDir, 'Contents', 'MacOS', 'SecondLoop');
  } else if (IS_WIN) {
    exePath = join(appDir, 'SecondLoop.exe');
  } else {
    exePath = join(appDir, 'SecondLoop');
  }
  if (!existsSync(exePath)) {
    throw new Error(`找不到应用可执行文件 / App executable not found: ${exePath}`);
  }
  const exeReal = realpathSync(exePath);
  if (!statSync(exeReal).isFile()) {
    throw new Error(`应用可执行文件不是普通文件 / App executable is not a file: ${exeReal}`);
  }
  return { appDir, exePath: exeReal };
}

function resolveDirectoryTarget(dirInput) {
  const dir = resolve(dirInput);
  if (IS_MAC) {
    if (existsSync(join(dir, 'Contents', 'MacOS', 'SecondLoop'))) {
      return buildAppTarget(dir);
    }
    const bundles = findMacAppBundles(dir, 2);
    if (bundles.length > 0) return buildAppTarget(bundles[0]);
  } else if (IS_WIN) {
    const directExe = join(dir, 'SecondLoop.exe');
    if (existsSync(directExe)) return buildAppTarget(dir, directExe);
    const nested = findFilesRecursive(dir, (file) => basename(file) === 'SecondLoop.exe', 2);
    if (nested.length > 0) return buildAppTarget(dirname(nested[0]), nested[0]);
  } else {
    const directExe = join(dir, 'SecondLoop');
    if (existsSync(directExe)) return buildAppTarget(dir, directExe);
  }
  throw new Error(`目录中找不到 SecondLoop 可执行文件 / No SecondLoop executable found under ${dir}`);
}

function resolveAppInput(appArg) {
  if (appArg !== undefined) {
    const absolute = resolve(appArg);
    if (!existsSync(absolute)) {
      throw new Error(`--app 路径不存在 / --app path does not exist: ${absolute}`);
    }
    const info = statSync(absolute);
    if (info.isDirectory()) {
      return resolveDirectoryTarget(absolute);
    }
    if (info.isFile()) {
      const lower = absolute.toLowerCase();
      if (lower.endsWith('.zip')) {
        return buildAppTarget(extractMacZip(absolute));
      }
      if (IS_WIN && lower.endsWith('.exe')) {
        return buildAppTarget(dirname(absolute), absolute);
      }
      throw new Error(
        `--app 文件必须是 macOS .zip 或 Windows .exe / --app file must be a macOS .zip or Windows .exe: ${absolute}`,
      );
    }
    throw new Error(`--app 路径类型不支持 / Unsupported --app path: ${absolute}`);
  }

  if (IS_MAC) {
    if (!existsSync(releaseDir)) {
      throw new Error(`未指定 --app 且找不到 release 目录 / --app omitted and release dir missing: ${releaseDir}`);
    }
    const bundles = findMacAppBundles(releaseDir, 4);
    if (bundles.length > 0) {
      log(`自动探测到 .app / Auto-detected app bundle: ${bundles[0]}`);
      return buildAppTarget(bundles[0]);
    }
    const zips = findFilesRecursive(
      releaseDir,
      (file) => file.toLowerCase().endsWith('.zip'),
      2,
    );
    if (zips.length > 0) {
      log(`自动探测到 zip / Auto-detected zip: ${zips[0]}`);
      return buildAppTarget(extractMacZip(zips[0]));
    }
    throw new Error(`release 目录中找不到 .app 或 .zip / No .app or .zip found under ${releaseDir}`);
  }

  if (IS_WIN) {
    const exePath = join(releaseDir, 'win-unpacked', 'SecondLoop.exe');
    if (existsSync(exePath)) {
      log(`自动探测到 win-unpacked / Auto-detected unpacked app: ${exePath}`);
      return buildAppTarget(dirname(exePath), exePath);
    }
    throw new Error(`找不到 win-unpacked/SecondLoop.exe / Missing ${exePath}`);
  }

  throw new Error('自动探测仅支持 macOS / Windows，请显式传入 --app / Auto-detect supports macOS/Windows only');
}

function snapshotTree(root) {
  const entries = new Map();
  const visit = (dir) => {
    const items = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const item of items) {
      const fullPath = join(dir, item.name);
      const rel = relative(root, fullPath).split(sep).join('/');
      const info = lstatSync(fullPath);
      if (info.isSymbolicLink()) {
        entries.set(rel, {
          type: 'symlink',
          size: info.size,
          mtimeMs: info.mtimeMs,
          link: readlinkSync(fullPath),
        });
      } else if (info.isDirectory()) {
        entries.set(rel, { type: 'dir', size: info.size, mtimeMs: info.mtimeMs });
        visit(fullPath);
      } else if (info.isFile()) {
        entries.set(rel, { type: 'file', size: info.size, mtimeMs: info.mtimeMs });
      } else {
        entries.set(rel, { type: 'other', size: info.size, mtimeMs: info.mtimeMs });
      }
    }
  };
  visit(root);
  return entries;
}

function compareSnapshots(before, after) {
  const added = [];
  const removed = [];
  const changed = [];
  const keys = new Set([...before.keys(), ...after.keys()]);
  for (const key of [...keys].sort()) {
    const previous = before.get(key);
    const next = after.get(key);
    if (previous === undefined) {
      added.push(key);
      continue;
    }
    if (next === undefined) {
      removed.push(key);
      continue;
    }
    if (
      previous.type !== next.type ||
      previous.size !== next.size ||
      previous.mtimeMs !== next.mtimeMs ||
      previous.link !== next.link
    ) {
      changed.push(key);
    }
  }
  return { added, removed, changed, total: added.length + removed.length + changed.length };
}

function countEntriesRecursive(dir) {
  let count = 0;
  const visit = (current) => {
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      count += 1;
      if (entry.isDirectory()) visit(join(current, entry.name));
    }
  };
  visit(dir);
  return count;
}

function setEnvValue(env, key, value) {
  for (const existing of Object.keys(env)) {
    if (existing.toLowerCase() === key.toLowerCase()) delete env[existing];
  }
  env[key] = value;
}

function deleteEnvValue(env, key) {
  for (const existing of Object.keys(env)) {
    if (existing.toLowerCase() === key.toLowerCase()) delete env[existing];
  }
}

function createIsolatedEnv(userDataDir, enableSmokeTestReport = false) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (key.toLowerCase() === 'electron_run_as_node') continue;
    env[key] = value;
  }
  setEnvValue(env, 'SECONDLOOP_DESKTOP_USER_DATA_DIR', userDataDir);
  if (enableSmokeTestReport) {
    // Fixed-report contract: the app writes <userData>/smoke-report.json; the env var is only
    // an enable switch and never carries an arbitrary path.
    setEnvValue(env, 'SECONDLOOP_SMOKE_TEST_REPORT', '1');
  } else {
    deleteEnvValue(env, 'SECONDLOOP_SMOKE_TEST_REPORT');
  }
  return env;
}

function lstatIfExistsStrict(filePath) {
  try {
    return lstatSync(filePath);
  } catch (error) {
    const code = error && typeof error === 'object' ? error.code : undefined;
    if (code === 'ENOENT') return undefined;
    throw new Error(
      `无法安全检查路径是否存在（仅 ENOENT 视为不存在）/ Failed to lstat ${filePath}: ${errorMessage(error)}`,
      { cause: error },
    );
  }
}

function pathExistsIncludingSymlink(filePath) {
  return lstatIfExistsStrict(filePath) !== undefined;
}

function acquireDefaultAppDataTestDir(defaultAppDataDir) {
  try {
    // Non-recursive mkdir is atomic: EEXIST means another process created it, so never claim
    // ownership and never clean it up as ours.
    mkdirSync(defaultAppDataDir);
  } catch (error) {
    throw new Error(
      `无法独占创建默认 AppData 测试目录（非递归 mkdir）: ${defaultAppDataDir}: ${errorMessage(error)}`,
      { cause: error },
    );
  }
}

function writeExclusiveMarkerFile(markerPath, token, onCreated = () => {}) {
  let fd;
  try {
    fd = openSync(
      markerPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
      0o600,
    );
    onCreated();
    writeSync(fd, Buffer.from(token, 'utf8'));
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function cleanupDefaultAppDataTestDir({
  scope,
  defaultAppDataDir,
  defaultAppDataMarkerPath,
  defaultAppDataMarkerToken,
  defaultAppDataMarkerCreated,
}) {
  try {
    if (defaultAppDataMarkerCreated) {
      const markerInfo = lstatIfExistsStrict(defaultAppDataMarkerPath);
      if (markerInfo !== undefined) {
        if (!markerInfo.isFile()) {
          throw new Error(
            `拒绝清理默认 AppData 测试目录：marker 不是本次创建的普通文件，已保留现场 ${defaultAppDataDir} (${defaultAppDataMarkerPath})`,
          );
        }
        const actual = readFileSync(defaultAppDataMarkerPath);
        const expected = Buffer.from(defaultAppDataMarkerToken, 'utf8');
        if (Buffer.compare(actual, expected) !== 0) {
          throw new Error(
            `拒绝清理默认 AppData 测试目录：marker 内容与本次写入不一致，已保留现场 ${defaultAppDataDir} (${defaultAppDataMarkerPath})`,
          );
        }
        try {
          unlinkSync(defaultAppDataMarkerPath);
        } catch (error) {
          const code = error && typeof error === 'object' ? error.code : undefined;
          if (code !== 'ENOENT') {
            throw new Error(
              `无法删除本次创建的 marker，已保留现场 ${defaultAppDataMarkerPath}: ${errorMessage(error)}`,
              { cause: error },
            );
          }
        }
      }
    }
    try {
      // Non-recursive rmdir only removes an empty directory; unknown files/dirs must survive.
      rmdirSync(defaultAppDataDir);
    } catch (error) {
      const code = error && typeof error === 'object' ? error.code : undefined;
      if (code === 'ENOENT') {
        // Already gone.
      } else if (code === 'ENOTEMPTY' || code === 'EEXIST') {
        throw new Error(
          `默认 AppData 测试目录存在未知文件或子目录（${code}），已保留现场且绝不删除未知数据: ${defaultAppDataDir}`,
          { cause: error },
        );
      } else {
        throw new Error(
          `无法非递归删除默认 AppData 测试目录（${String(code ?? 'unknown')}），已保留现场: ${defaultAppDataDir}: ${errorMessage(error)}`,
          { cause: error },
        );
      }
    }
  } catch (error) {
    recordCheck(
      scope,
      'default %APPDATA%\\SecondLoop test directory cleaned up safely',
      false,
      errorMessage(error),
    );
    throw error;
  }
  recordCheck(
    scope,
    'default %APPDATA%\\SecondLoop test directory cleaned up safely',
    true,
    `path=${defaultAppDataDir}`,
  );
}

function expandProcessTree(rows, seedPids) {
  const childrenByParent = new Map();
  for (const row of rows) {
    const list = childrenByParent.get(row.ppid) ?? [];
    list.push(row.pid);
    childrenByParent.set(row.ppid, list);
  }
  const result = new Set();
  const queue = [];
  for (const seed of seedPids) {
    if (!Number.isInteger(seed) || seed <= 0 || result.has(seed)) continue;
    result.add(seed);
    queue.push(seed);
  }
  while (queue.length > 0) {
    const parent = queue.shift();
    for (const child of childrenByParent.get(parent) ?? []) {
      if (!result.has(child)) {
        result.add(child);
        queue.push(child);
      }
    }
  }
  return result;
}

function readPosixProcessTable() {
  const result = spawnSync('ps', ['-ww', '-eo', 'pid=,ppid=,command='], {
    encoding: 'utf8',
    timeout: 10000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0) {
    throw new Error(`ps failed (status=${String(result.status)}): ${result.stderr ?? ''}`);
  }
  const lines = String(result.stdout ?? '')
    .split(/\r?\n/u)
    .filter((line) => line.trim() !== '');
  if (lines.length === 0) {
    throw new Error('ps produced an empty process table');
  }
  const rows = [];
  for (const line of lines) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/u.exec(line);
    if (match === null) {
      throw new Error(`无法解析 ps 进程表行 / Cannot parse ps process table line: ${JSON.stringify(line)}`);
    }
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    if (!Number.isInteger(pid) || !Number.isInteger(ppid)) {
      throw new Error(`无法解析 ps 进程 PID/PPID / Cannot parse ps pid/ppid: ${JSON.stringify(line)}`);
    }
    rows.push({ pid, ppid, command: match[3].trimEnd() });
  }
  return rows;
}

function readWindowsProcessTable() {
  const script =
    "$ErrorActionPreference='Stop'; " +
    '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; ' +
    'Get-CimInstance Win32_Process | ' +
    'Select-Object ProcessId,ParentProcessId,ExecutablePath,CommandLine | ' +
    'ConvertTo-Json -Compress';
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    timeout: 20000,
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error !== undefined) throw result.error;
  if (result.status !== 0) {
    throw new Error(`PowerShell process query failed (status=${String(result.status)}): ${result.stderr ?? ''}`);
  }
  const text = String(result.stdout ?? '')
    .replace(/^\uFEFF/u, '')
    .trim();
  if (text === '') {
    throw new Error('PowerShell produced an empty process table');
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`无法解析 PowerShell 进程表 / Cannot parse PowerShell process list: ${errorMessage(error)}`);
  }
  const rawRows = Array.isArray(parsed) ? parsed : parsed === null ? [] : [parsed];
  if (rawRows.length === 0) {
    throw new Error('PowerShell produced zero processes');
  }
  const rows = [];
  for (const raw of rawRows) {
    if (!isPlainObject(raw)) {
      throw new Error(`PowerShell 进程表条目非法 / Invalid PowerShell process row: ${JSON.stringify(raw)}`);
    }
    const pid = Number(raw.ProcessId);
    const ppid = Number(raw.ParentProcessId);
    if (!Number.isInteger(pid) || !Number.isInteger(ppid)) {
      throw new Error(`无法解析 PowerShell 进程 PID/PPID / Cannot parse PowerShell pid/ppid: ${JSON.stringify(raw)}`);
    }
    rows.push({
      pid,
      ppid,
      executablePath: typeof raw.ExecutablePath === 'string' ? raw.ExecutablePath : undefined,
      command: typeof raw.CommandLine === 'string' ? raw.CommandLine : '',
    });
  }
  return rows;
}

function readProcessTable() {
  return IS_WIN ? readWindowsProcessTable() : readPosixProcessTable();
}

function findResidualInTree(rows, rootPid, trackedPids = []) {
  const seeds = new Set();
  if (Number.isInteger(rootPid) && rootPid > 0) seeds.add(rootPid);
  for (const pid of trackedPids) {
    if (Number.isInteger(pid) && pid > 0) seeds.add(pid);
  }
  if (seeds.size === 0) return [];
  const tree = expandProcessTree(rows, seeds);
  return rows.filter((row) => tree.has(row.pid));
}

/**
 * Kill only processes in the tree rooted at the launched child PID (plus descendants observed
 * during its lifetime). Never match or kill by executable path, so unrelated running instances
 * of the same packaged app are untouched.
 */
async function killProcessTree(rootPid, knownPids = []) {
  const seeds = new Set();
  if (Number.isInteger(rootPid) && rootPid > 0) seeds.add(rootPid);
  for (const pid of knownPids) {
    if (Number.isInteger(pid) && pid > 0) seeds.add(pid);
  }
  if (seeds.size === 0) return;

  if (IS_WIN) {
    for (const pid of seeds) {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        encoding: 'utf8',
        timeout: 15000,
        windowsHide: true,
      });
    }
    return;
  }

  let targets = new Set(seeds);
  try {
    targets = expandProcessTree(readPosixProcessTable(), seeds);
  } catch {
    // Fall back to the known launched PIDs only; verification fails closed separately.
  }
  const targetList = [...targets]
    .filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid)
    .sort((a, b) => b - a);
  for (const pid of targetList) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // already gone
    }
  }
  await delay(250);
  for (const pid of targetList) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // exited after SIGTERM
    }
  }
}

async function waitForNoResidualProcesses({ rootPid, trackedPids = [], timeoutMs = 10000 }) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const rows = readProcessTable();
    const residual = findResidualInTree(rows, rootPid, trackedPids);
    if (residual.length === 0) return [];
    if (Date.now() >= deadline) return residual;
    await delay(300);
  }
}

function runCapture(exe, args, options = {}) {
  const {
    env = process.env,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    cwd,
    trackProcessTree = false,
    windowsVerbatimArguments = false,
  } = options;
  return new Promise((resolvePromise) => {
    let child;
    try {
      child = spawn(exe, args, {
        env,
        ...(cwd === undefined ? {} : { cwd }),
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: IS_WIN,
        windowsVerbatimArguments,
      });
    } catch (error) {
      resolvePromise({
        code: null,
        signal: null,
        timedOut: false,
        error,
        stdout: '',
        stderr: '',
        pid: undefined,
        trackedPids: [],
        trackingError: undefined,
        processTree: undefined,
      });
      return;
    }

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let exitCode = null;
    let exitSignal = null;
    let spawnError;
    let timeoutTimer;
    let exitTimer;
    let trackerTimer;
    let trackerKickoffTimer;
    let trackingError;
    let processTree;

    const append = (current, chunk) => {
      if (current.length >= MAX_CAPTURE) return current;
      return (current + chunk.toString('utf8')).slice(-MAX_CAPTURE);
    };

    const trackOnce = () => {
      if (settled || processTree === undefined) return;
      try {
        const rows = readProcessTable();
        const tree = expandProcessTree(rows, processTree.trackedPids);
        for (const pid of tree) processTree.trackedPids.add(pid);
      } catch (error) {
        if (trackingError === undefined) trackingError = error;
      }
    };

    const finish = (fallbackCode, fallbackSignal) => {
      if (settled) return;
      settled = true;
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
      if (exitTimer !== undefined) clearTimeout(exitTimer);
      if (trackerTimer !== undefined) clearInterval(trackerTimer);
      if (trackerKickoffTimer !== undefined) clearTimeout(trackerKickoffTimer);
      resolvePromise({
        code: exitCode ?? fallbackCode ?? null,
        signal: exitSignal ?? fallbackSignal ?? null,
        timedOut,
        error: spawnError,
        stdout,
        stderr,
        pid: child.pid,
        trackedPids: processTree === undefined ? [] : [...processTree.trackedPids],
        trackingError,
        processTree,
      });
    };

    child.stdout?.on('data', (chunk) => {
      stdout = append(stdout, chunk);
    });
    child.stderr?.on('data', (chunk) => {
      stderr = append(stderr, chunk);
    });
    child.on('error', (error) => {
      spawnError = error;
      exitTimer = setTimeout(() => finish(null, null), 100);
    });

    if (trackProcessTree && child.pid !== undefined) {
      processTree = {
        rootPid: child.pid,
        trackedPids: new Set([child.pid]),
        active: true,
      };
      activeProcessTrees.push(processTree);
      if (!IS_WIN) {
        // POSIX reparents orphaned helpers to init, so sample the tree while the app runs.
        // Windows keeps the original ParentProcessId, so the post-exit tree query still sees
        // them without polling PowerShell during launch.
        trackerKickoffTimer = setTimeout(trackOnce, 50);
        trackerTimer = setInterval(trackOnce, 150);
      }
    }

    timeoutTimer = setTimeout(() => {
      timedOut = true;
      void killProcessTree(
        child.pid,
        processTree === undefined ? [] : [...processTree.trackedPids],
      ).finally(() => {
        if (settled) return;
        exitTimer = setTimeout(() => finish(null, null), 3000);
      });
    }, timeoutMs);

    child.on('exit', (code, signal) => {
      exitCode = code;
      exitSignal = signal;
      // Normally 'close' fires immediately; don't let an inherited pipe hang the smoke forever.
      exitTimer = setTimeout(() => finish(code, signal), 1500);
    });
    child.on('close', (code, signal) => {
      finish(code, signal);
    });
  });
}

function validateAppReport(report, { scope, appDir, tmpUserData, expectedPid }) {
  const failures = [];
  const check = (name, ok, detail = '') => {
    recordCheck(scope, name, ok, detail);
    if (!ok) failures.push(`${name}${detail === '' ? '' : ` (${detail})`}`);
  };

  if (!isPlainObject(report)) {
    throw new Error('smoke-report.json 不是 JSON 对象 / is not a JSON object');
  }

  check('report.ok === true', report.ok === true, `got ${JSON.stringify(report.ok)}`);
  check('report.isPackaged === true', report.isPackaged === true, `got ${JSON.stringify(report.isPackaged)}`);
  check('report.healthzStatus === 200', report.healthzStatus === 200, `got ${JSON.stringify(report.healthzStatus)}`);
  check('report.webRootStatus === 200', report.webRootStatus === 200, `got ${JSON.stringify(report.webRootStatus)}`);
  check(
    'report.webRootHasToken === true',
    report.webRootHasToken === true,
    `got ${JSON.stringify(report.webRootHasToken)}`,
  );
  check(
    'report.secretKeyExists === true',
    report.secretKeyExists === true,
    `got ${JSON.stringify(report.secretKeyExists)}`,
  );
  check(
    'report.databaseDirExists === true',
    report.databaseDirExists === true,
    `got ${JSON.stringify(report.databaseDirExists)}`,
  );
  check(
    'report.harnessExists === true',
    report.harnessExists === true,
    `got ${JSON.stringify(report.harnessExists)}`,
  );
  const controlPlaneUrl = typeof report.controlPlaneUrl === 'string' ? report.controlPlaneUrl : '';
  check(
    'report.controlPlaneUrl matches ^http://127.0.0.1:\\d+$',
    /^http:\/\/127\.0\.0\.1:\d+$/u.test(controlPlaneUrl),
    `got ${JSON.stringify(report.controlPlaneUrl)}`,
  );

  const realUserData = canonicalizePath(tmpUserData);
  const reportDataDir = typeof report.dataDir === 'string' ? report.dataDir : '';
  check(
    'report.dataDir equals isolated userData (realpath)',
    reportDataDir !== '' && isSamePath(reportDataDir, realUserData),
    `report=${reportDataDir || '<missing>'} expected=${realUserData}`,
  );

  const reportPid = report.pid;
  check(
    'report.pid is positive integer',
    Number.isInteger(reportPid) && reportPid > 0,
    `got ${JSON.stringify(reportPid)}`,
  );
  check(
    'report.pid equals launched child pid (no existing instance reuse)',
    Number.isInteger(expectedPid) && reportPid === expectedPid,
    `report=${JSON.stringify(reportPid)} launched=${JSON.stringify(expectedPid)}`,
  );

  const expectedResources = expectedResourcesDir(appDir);
  let resourcesPath = expectedResources;
  if (typeof report.resourcesPath === 'string' && report.resourcesPath.trim() !== '') {
    resourcesPath = resolve(report.resourcesPath.trim());
    const canonicalResources = canonicalizePath(resourcesPath);
    check(
      'report.resourcesPath inside packaged appDir',
      isWithin(appDir, canonicalResources) && !isInRepoSourceTree(canonicalResources),
      `path=${resourcesPath}`,
    );
    check(
      'report.resourcesPath exists as directory',
      existsSync(resourcesPath) && statSync(resourcesPath).isDirectory(),
      `path=${resourcesPath}`,
    );
  } else {
    check(
      'derived resourcesPath exists as directory',
      existsSync(expectedResources) && statSync(expectedResources).isDirectory(),
      `path=${expectedResources}`,
    );
  }

  if (!isPlainObject(report.paths)) {
    check('report.paths is object', false, `got ${JSON.stringify(report.paths)}`);
  } else {
    const entries = Object.entries(report.paths);
    check('report.paths is non-empty', entries.length > 0, `keys=${String(entries.length)}`);
    for (const [key, value] of entries) {
      if (typeof value !== 'string' || value.trim() === '') {
        check(`paths.${key} is path string`, false, `got ${JSON.stringify(value)}`);
        continue;
      }
      const canonical = canonicalizePath(value);
      const inApp = isWithin(appDir, canonical);
      const inUserData = isWithin(realUserData, canonical);
      const inSourceTree = isInRepoSourceTree(canonical);
      if (READONLY_PATH_KEYS.has(key)) {
        check(
          `paths.${key} inside packaged appDir (not repo source)`,
          inApp && !inSourceTree,
          `path=${value} inApp=${String(inApp)} inSourceTree=${String(inSourceTree)}`,
        );
      } else if (WRITABLE_PATH_KEYS.has(key)) {
        check(
          `paths.${key} inside isolated userData (not repo source)`,
          inUserData && !inSourceTree,
          `path=${value} inUserData=${String(inUserData)} inSourceTree=${String(inSourceTree)}`,
        );
      } else if (isAbsolute(value)) {
        check(
          `paths.${key} within packaged appDir or isolated userData (not repo source)`,
          (inApp || inUserData) && !inSourceTree,
          `path=${value} inApp=${String(inApp)} inUserData=${String(inUserData)} inSourceTree=${String(inSourceTree)}`,
        );
      } else {
        check(`paths.${key} is absolute path`, false, `path=${value}`);
      }
    }
  }

  if (failures.length > 0) {
    throw new Error(`报告校验失败 / Report validation failed:\n- ${failures.join('\n- ')}`);
  }

  return { resourcesPath };
}

async function verifyMigrationLedger({
  scope,
  exePath,
  tmpUserData,
  resourcesPath,
  journalEntries,
  timeoutMs,
}) {
  const migrationsDir = join(resourcesPath, 'migrations');
  const expectedMigrations = [];
  let expectedError = '';
  if (!Array.isArray(journalEntries) || journalEntries.length === 0) {
    expectedError = 'journal entries missing';
  } else {
    for (const entry of journalEntries) {
      const tag = typeof entry?.tag === 'string' ? entry.tag : '';
      if (tag === '') {
        expectedError = 'journal entry missing tag';
        break;
      }
      try {
        const sql = readFileSync(join(migrationsDir, `${tag}.sql`), 'utf8');
        expectedMigrations.push({
          idx: Number(entry.idx),
          tag,
          when: Number(entry.when),
          hash: createHash('sha256').update(sql).digest('hex'),
        });
      } catch (error) {
        expectedError = `cannot read ${tag}.sql: ${errorMessage(error)}`;
        break;
      }
    }
  }

  const pgliteIndex = join(
    resourcesPath,
    'node_modules',
    '@electric-sql',
    'pglite',
    'dist',
    'index.js',
  );
  const databaseDir = join(tmpUserData, 'database');
  const pgliteIndexReady = existsSync(pgliteIndex) && statSync(pgliteIndex).isFile();
  const databaseReady = existsSync(databaseDir) && statSync(databaseDir).isDirectory();
  requireCheck(
    scope,
    'PGlite migration ledger verification prerequisites available',
    expectedError === '' && pgliteIndexReady && databaseReady,
    `pgliteIndex=${pgliteIndex} exists=${String(pgliteIndexReady)} database=${databaseDir} exists=${String(databaseReady)}${expectedError === '' ? '' : ` expectedError=${expectedError}`}`,
  );

  const migrationEnv = createIsolatedEnv(tmpUserData);
  setEnvValue(migrationEnv, 'ELECTRON_RUN_AS_NODE', '1');
  setEnvValue(migrationEnv, 'SECONDLOOP_SMOKE_PGLITE_INDEX', pgliteIndex);
  setEnvValue(migrationEnv, 'SECONDLOOP_SMOKE_DATABASE_DIR', databaseDir);
  const migrationScript = [
    "const { pathToFileURL } = require('node:url');",
    '(async () => {',
    '  const mod = await import(pathToFileURL(process.env.SECONDLOOP_SMOKE_PGLITE_INDEX).href);',
    '  const db = await mod.PGlite.create({ dataDir: process.env.SECONDLOOP_SMOKE_DATABASE_DIR });',
    '  try {',
    "    const result = await db.query('SELECT id, hash, created_at FROM drizzle.__drizzle_migrations ORDER BY created_at, id');",
    '    const rows = (result && Array.isArray(result.rows) ? result.rows : []).map((row) => ({',
    '      id: row.id === null || row.id === undefined ? null : Number(row.id),',
    "      hash: row.hash === null || row.hash === undefined ? null : String(row.hash),",
    "      created_at: row.created_at === null || row.created_at === undefined ? null : String(row.created_at),",
    '    }));',
    "    process.stdout.write('SECONDLOOP_MIGRATIONS_JSON=' + JSON.stringify(rows) + '\\n');",
    '  } finally {',
    '    await db.close();',
    '  }',
    '})().catch((error) => {',
    '  console.error(error && error.stack ? error.stack : String(error));',
    '  process.exit(1);',
    '});',
  ].join('\n');
  const migrationRun = await runCapture(exePath, ['-e', migrationScript], {
    env: migrationEnv,
    timeoutMs: Math.min(timeoutMs, 60000),
  });
  const marker = 'SECONDLOOP_MIGRATIONS_JSON=';
  const markerLine = migrationRun.stdout
    .split(/\r?\n/u)
    .find((line) => line.startsWith(marker));
  let ledger;
  let parseError = '';
  if (markerLine !== undefined) {
    try {
      ledger = JSON.parse(markerLine.slice(marker.length));
    } catch (error) {
      parseError = errorMessage(error);
    }
  }
  const migrationScriptOk =
    !migrationRun.timedOut &&
    migrationRun.error === undefined &&
    migrationRun.code === 0 &&
    Array.isArray(ledger);
  requireCheck(
    scope,
    'ELECTRON_RUN_AS_NODE=1 appExe -e queries drizzle.__drizzle_migrations (exit 0)',
    migrationScriptOk,
    `timedOut=${String(migrationRun.timedOut)} code=${String(migrationRun.code)} signal=${String(migrationRun.signal)} error=${migrationRun.error === undefined ? 'none' : errorMessage(migrationRun.error)} parseError=${parseError || 'none'} stdoutTail=${JSON.stringify(tail(migrationRun.stdout, 500))} stderrTail=${JSON.stringify(tail(migrationRun.stderr, 1000))}`,
  );
  requireCheck(
    scope,
    'drizzle.__drizzle_migrations row count === journal entries (36)',
    ledger.length === expectedMigrations.length && expectedMigrations.length === 36,
    `ledgerRows=${String(ledger.length)} journalEntries=${String(expectedMigrations.length)}`,
  );
  const mismatches = [];
  for (let i = 0; i < expectedMigrations.length; i += 1) {
    const row = ledger[i] ?? {};
    const expected = expectedMigrations[i];
    const rowHash = typeof row.hash === 'string' ? row.hash : String(row.hash ?? '');
    if (rowHash !== expected.hash) {
      mismatches.push(
        `row[${String(i)}] ${expected.tag} hash ledger=${rowHash || '<missing>'} expected=${expected.hash}`,
      );
    }
    const rowCreatedAt =
      row.created_at === null || row.created_at === undefined ? '' : String(row.created_at);
    if (rowCreatedAt !== String(expected.when)) {
      mismatches.push(
        `row[${String(i)}] ${expected.tag} created_at ledger=${rowCreatedAt || '<missing>'} expected=${String(expected.when)}`,
      );
    }
  }
  requireCheck(
    scope,
    'drizzle.__drizzle_migrations hashes match journal SQL SHA-256 in order',
    mismatches.length === 0,
    mismatches.length === 0
      ? `migrations=${String(expectedMigrations.length)}`
      : mismatches.slice(0, 10).join('; '),
  );
}

async function verifyIndependentArtifacts({
  scope,
  appDir,
  exePath,
  tmpUserData,
  resourcesPath,
  timeoutMs,
}) {
  const secretKeyPath = join(tmpUserData, 'secret.key');
  let secretInfo;
  try {
    secretInfo = lstatSync(secretKeyPath);
  } catch {
    secretInfo = undefined;
  }
  const secretIsFile = secretInfo?.isFile() === true;
  const secretSize = secretInfo?.size ?? 0;
  requireCheck(
    scope,
    'secret.key exists & size reasonable',
    secretIsFile && secretSize >= 16 && secretSize <= 4096,
    `path=${secretKeyPath} isFile=${String(secretIsFile)} size=${String(secretSize)}`,
  );
  if (!IS_WIN) {
    const mode = secretInfo.mode & 0o777;
    requireCheck(
      scope,
      'secret.key POSIX permissions have no group/other bits',
      (mode & 0o077) === 0,
      `mode=${mode.toString(8)}`,
    );
  }

  const databaseDir = join(tmpUserData, 'database');
  let databaseExists = false;
  let databaseEntries = 0;
  if (existsSync(databaseDir)) {
    databaseExists = statSync(databaseDir).isDirectory();
    if (databaseExists) databaseEntries = countEntriesRecursive(databaseDir);
  }
  requireCheck(
    scope,
    'database/ directory exists & non-empty',
    databaseExists && databaseEntries > 0,
    `path=${databaseDir} exists=${String(databaseExists)} entries=${String(databaseEntries)}`,
  );

  const journalPath = join(resourcesPath, 'migrations', 'meta', '_journal.json');
  let maxMigrationIdx = null;
  let journalEntries = [];
  let journalError = '';
  if (existsSync(journalPath)) {
    try {
      const journal = JSON.parse(readFileSync(journalPath, 'utf8'));
      if (Array.isArray(journal.entries)) {
        journalEntries = journal.entries;
        const idxs = journal.entries
          .map((entry) => Number(entry?.idx))
          .filter((idx) => Number.isFinite(idx));
        if (idxs.length > 0) maxMigrationIdx = Math.max(...idxs);
      }
    } catch (error) {
      journalError = errorMessage(error);
    }
  }
  requireCheck(
    scope,
    'migrations/meta/_journal.json exists & max idx === 35',
    maxMigrationIdx === 35,
    `path=${journalPath} entries=${String(journalEntries.length)} maxIdx=${String(maxMigrationIdx)}${journalError === '' ? '' : ` error=${journalError}`}`,
  );

  const pgliteDir = join(resourcesPath, 'node_modules', '@electric-sql', 'pglite');
  let pgliteExists = false;
  let wasmCount = 0;
  let dataCount = 0;
  if (existsSync(pgliteDir)) {
    pgliteExists = statSync(pgliteDir).isDirectory();
    if (pgliteExists) {
      for (const file of findFilesRecursive(pgliteDir, (candidate) => {
        const lower = candidate.toLowerCase();
        return lower.endsWith('.wasm') || lower.endsWith('.data');
      })) {
        const size = statSync(file).size;
        if (size <= 0) continue;
        if (file.toLowerCase().endsWith('.wasm')) wasmCount += 1;
        if (file.toLowerCase().endsWith('.data')) dataCount += 1;
      }
    }
  }
  requireCheck(
    scope,
    'pglite package contains .wasm and .data',
    pgliteExists && wasmCount > 0 && dataCount > 0,
    `path=${pgliteDir} exists=${String(pgliteExists)} wasm=${String(wasmCount)} data=${String(dataCount)}`,
  );

  await verifyMigrationLedger({
    scope,
    exePath,
    tmpUserData,
    resourcesPath,
    journalEntries,
    timeoutMs,
  });

  const harnessPath = join(resourcesPath, 'skill-runner', 'harness.js');
  requireCheck(
    scope,
    'skill-runner/harness.js exists',
    existsSync(harnessPath) && statSync(harnessPath).isFile(),
    `path=${harnessPath}`,
  );

  const harnessEnv = createIsolatedEnv(tmpUserData);
  setEnvValue(harnessEnv, 'ELECTRON_RUN_AS_NODE', '1');
  setEnvValue(harnessEnv, 'SECONDLOOP_SMOKE_HARNESS', harnessPath);
  const harnessScript = [
    "const { pathToFileURL } = require('node:url');",
    'import(pathToFileURL(process.env.SECONDLOOP_SMOKE_HARNESS).href)',
    '  .then((mod) => {',
    "    if (typeof mod.isEntrypoint !== 'function') throw new Error('harness exports missing isEntrypoint');",
    "    process.stdout.write('SECONDLOOP_HARNESS_IMPORT_OK\\n');",
    '  })',
    '  .catch((error) => {',
    '    console.error(error && error.stack ? error.stack : String(error));',
    '    process.exit(1);',
    '  });',
  ].join('\n');
  const harnessRun = await runCapture(exePath, ['-e', harnessScript], {
    env: harnessEnv,
    timeoutMs: Math.min(timeoutMs, 30000),
  });
  requireCheck(
    scope,
    'ELECTRON_RUN_AS_NODE=1 appExe -e imports harness.js (exit 0)',
    !harnessRun.timedOut &&
      harnessRun.error === undefined &&
      harnessRun.code === 0 &&
      harnessRun.stdout.includes('SECONDLOOP_HARNESS_IMPORT_OK'),
    `timedOut=${String(harnessRun.timedOut)} code=${String(harnessRun.code)} signal=${String(harnessRun.signal)} error=${harnessRun.error === undefined ? 'none' : errorMessage(harnessRun.error)} stdoutTail=${JSON.stringify(tail(harnessRun.stdout, 500))} stderrTail=${JSON.stringify(tail(harnessRun.stderr, 1000))}`,
  );
}

async function runPackagedSmoke({ appDir, exePath, timeoutMs, scope }) {
  log(`[${scope}] 应用目录 / appDir: ${appDir}`);
  log(`[${scope}] 可执行文件 / appExe: ${exePath}`);

  const tmpUserData = makeTemp('secondloop-smoke-');
  const tmpDir = makeTemp('secondloop-smoke-run-');
  const appReportPath = join(tmpUserData, 'smoke-report.json');
  log(`[${scope}] 隔离 userData: ${tmpUserData}`);
  log(`[${scope}] smoke 报告 / report (fixed path): ${appReportPath}`);

  const beforeSnapshot = snapshotTree(appDir);
  const env = createIsolatedEnv(tmpUserData, true);
  const launchArgs = [];
  if (process.platform === 'win32' || process.platform === 'linux') {
    launchArgs.push('--disable-gpu');
  }

  log(`[${scope}] 启动真实打包二进制 / Launching packaged binary (timeout=${String(timeoutMs)}ms) ...`);
  const run = await runCapture(exePath, launchArgs, { env, timeoutMs, trackProcessTree: true });
  try {
    writeFileSync(
      join(tmpDir, 'app.log'),
      `--- stdout ---\n${run.stdout}\n--- stderr ---\n${run.stderr}\n`,
      'utf8',
    );
  } catch {
    // Diagnostic log is best-effort.
  }

  if (run.timedOut) {
    recordCheck(scope, 'app process exited before timeout', false, `timeout=${String(timeoutMs)}ms`);
    throw new Error(
      `[${scope}] 应用启动超时，已强制终止进程树 / App launch timed out after ${String(timeoutMs)}ms (process tree killed)\nstdout tail:\n${tail(run.stdout)}\nstderr tail:\n${tail(run.stderr)}`,
    );
  }
  if (run.error !== undefined) {
    recordCheck(scope, 'app process spawned', false, errorMessage(run.error));
    throw new Error(`[${scope}] 无法启动应用 / Failed to spawn app: ${errorMessage(run.error)}`);
  }
  if (run.trackingError !== undefined) {
    recordCheck(scope, 'process table query during app launch', false, errorMessage(run.trackingError));
    throw new Error(
      `[${scope}] 无法查询进程表 / Failed to query process table during app launch: ${errorMessage(run.trackingError)}`,
    );
  }
  requireCheck(
    scope,
    'app process exit code === 0',
    run.code === 0 && run.signal === null,
    `code=${String(run.code)} signal=${String(run.signal)}`,
  );

  if (!existsSync(appReportPath)) {
    recordCheck(scope, 'smoke-report.json exists', false, appReportPath);
    throw new Error(
      `[${scope}] 未生成 smoke-report.json / Missing ${appReportPath}\nstdout tail:\n${tail(run.stdout)}\nstderr tail:\n${tail(run.stderr)}`,
    );
  }
  let report;
  try {
    report = JSON.parse(readFileSync(appReportPath, 'utf8'));
  } catch (error) {
    recordCheck(scope, 'smoke-report.json parsed', false, errorMessage(error));
    throw new Error(`[${scope}] 无法解析 smoke-report.json: ${errorMessage(error)}`);
  }
  recordCheck(scope, 'smoke-report.json parsed', true, appReportPath);

  const { resourcesPath } = validateAppReport(report, {
    scope,
    appDir,
    tmpUserData,
    expectedPid: run.pid,
  });
  await verifyIndependentArtifacts({
    scope,
    appDir,
    exePath,
    tmpUserData,
    resourcesPath,
    timeoutMs,
  });

  const afterSnapshot = snapshotTree(appDir);
  const diff = compareSnapshots(beforeSnapshot, afterSnapshot);
  const changedDetail = [
    `added=${String(diff.added.length)}`,
    `removed=${String(diff.removed.length)}`,
    `changed=${String(diff.changed.length)}`,
    ...(diff.added.length > 0 ? [`addedFiles=${diff.added.slice(0, 10).join(', ')}`] : []),
    ...(diff.removed.length > 0 ? [`removedFiles=${diff.removed.slice(0, 10).join(', ')}`] : []),
    ...(diff.changed.length > 0 ? [`changedFiles=${diff.changed.slice(0, 10).join(', ')}`] : []),
  ].join(' ');
  requireCheck(scope, 'appDir zero writes (added/removed/size/mtime unchanged)', diff.total === 0, changedDetail);

  let residual;
  try {
    residual = await waitForNoResidualProcesses({
      rootPid: run.pid,
      trackedPids: run.trackedPids,
      timeoutMs: 10000,
    });
  } catch (error) {
    recordCheck(scope, 'process table query for residual processes', false, errorMessage(error));
    throw new Error(
      `[${scope}] 无法查询进程表 / Failed to query process table for residual check: ${errorMessage(error)}`,
    );
  }
  if (run.processTree !== undefined) {
    for (const row of residual) run.processTree.trackedPids.add(row.pid);
  }
  requireCheck(
    scope,
    'no residual processes after app exit',
    residual.length === 0,
    residual.length === 0
      ? `residual=0 launchedPid=${String(run.pid)}`
      : `residual=${String(residual.length)} pids=${residual
          .slice(0, 10)
          .map((row) => row.pid)
          .join(',')}`,
  );
  if (run.processTree !== undefined) run.processTree.active = false;

  return { tmpUserData, tmpDir, report, resourcesPath };
}

async function waitForCondition(predicate, timeoutMs, intervalMs = 500) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return true;
    if (Date.now() >= deadline) return predicate();
    await delay(intervalMs);
  }
}

async function runInstallerSmoke({ installerPath, timeoutMs, scope, verifyDefaultAppdataPreserved }) {
  if (!IS_WIN) {
    throw new Error('--installer 仅支持 Windows / --installer is supported on Windows only');
  }
  const installer = resolve(installerPath);
  if (!existsSync(installer) || !statSync(installer).isFile()) {
    throw new Error(`安装器不存在 / Installer not found: ${installer}`);
  }

  // By default this smoke installs into a temporary directory and runs the app with
  // SECONDLOOP_DESKTOP_USER_DATA_DIR pointing at an isolated temporary userData directory.
  // With --verify-default-appdata-preserved (explicit opt-in for disposable Windows CI
  // runners only), it also requires the real default %APPDATA%\SecondLoop to be absent
  // beforehand, plants a unique marker file there, and verifies the NSIS uninstaller preserves
  // that marker byte-for-byte. Never enable that flag on a machine with existing user data.
  const installRoot = makeTemp('secondloop-smoke-install-');
  const installDir = join(installRoot, 'SecondLoop');
  const appExe = join(installDir, 'SecondLoop.exe');
  const uninstaller = join(installDir, 'Uninstall SecondLoop.exe');

  let defaultAppDataDir;
  let defaultAppDataMarkerPath;
  let defaultAppDataMarkerToken;
  let defaultAppDataCreated = false;
  let defaultAppDataMarkerCreated = false;

  try {
    if (verifyDefaultAppdataPreserved) {
      const appDataRoot = process.env.APPDATA;
      requireCheck(
        scope,
        'default AppData root available for marker test',
        typeof appDataRoot === 'string' && appDataRoot.trim() !== '',
        `APPDATA=${JSON.stringify(appDataRoot ?? null)}`,
      );
      defaultAppDataDir = resolve(appDataRoot.trim(), 'SecondLoop');
      const preexisting = pathExistsIncludingSymlink(defaultAppDataDir);
      requireCheck(
        scope,
        'default %APPDATA%\\SecondLoop absent before marker test',
        !preexisting,
        `path=${defaultAppDataDir} preexisting=${String(preexisting)}`,
      );
      defaultAppDataMarkerPath = join(defaultAppDataDir, '.smoke-uninstall-preserve-marker');
      defaultAppDataMarkerToken = randomBytes(32).toString('hex');
      acquireDefaultAppDataTestDir(defaultAppDataDir);
      defaultAppDataCreated = true;
      writeExclusiveMarkerFile(defaultAppDataMarkerPath, defaultAppDataMarkerToken, () => {
        defaultAppDataMarkerCreated = true;
      });
      recordCheck(
        scope,
        'default %APPDATA%\\SecondLoop marker created exclusively',
        lstatIfExistsStrict(defaultAppDataMarkerPath)?.isFile() === true,
        `path=${defaultAppDataMarkerPath}`,
      );
    }

    log(`[${scope}] 静默安装 / Silent install: ${installer} -> ${installDir}`);
    // NSIS requires `/D=<dir>` to be the last bare argument without quotes, even when the path
    // contains spaces; windowsVerbatimArguments keeps Node from quoting/escaping it.
    const installRun = await runCapture(installer, ['/S', `/D=${installDir}`], {
      timeoutMs: Math.max(timeoutMs, 120000),
      windowsVerbatimArguments: true,
    });
    requireCheck(
      scope,
      'NSIS silent install exited 0',
      !installRun.timedOut && installRun.error === undefined && installRun.code === 0,
      `timedOut=${String(installRun.timedOut)} code=${String(installRun.code)} signal=${String(installRun.signal)} stderrTail=${JSON.stringify(tail(installRun.stderr, 1000))}`,
    );

    await waitForCondition(() => existsSync(appExe) && existsSync(uninstaller), 30000);
    requireCheck(scope, 'installed SecondLoop.exe exists', existsSync(appExe), appExe);
    requireCheck(scope, 'installed Uninstall SecondLoop.exe exists', existsSync(uninstaller), uninstaller);

    const installed = await runPackagedSmoke({
      appDir: installDir,
      exePath: appExe,
      timeoutMs,
      scope: 'installed',
    });

    log(`[${scope}] 静默卸载 / Silent uninstall: ${uninstaller}`);
    const uninstallRun = await runCapture(uninstaller, ['/S'], {
      timeoutMs: Math.max(timeoutMs, 120000),
      windowsVerbatimArguments: true,
    });
    requireCheck(
      scope,
      'NSIS silent uninstall exited 0',
      !uninstallRun.timedOut && uninstallRun.error === undefined && uninstallRun.code === 0,
      `timedOut=${String(uninstallRun.timedOut)} code=${String(uninstallRun.code)} signal=${String(uninstallRun.signal)} stderrTail=${JSON.stringify(tail(uninstallRun.stderr, 1000))}`,
    );

    const removed = await waitForCondition(() => !existsSync(appExe), 30000);
    requireCheck(scope, 'uninstall removed installed SecondLoop.exe', removed, appExe);

    const userDataPreserved = existsSync(installed.tmpUserData);
    const secretPreserved = existsSync(join(installed.tmpUserData, 'secret.key'));
    const databasePreserved = existsSync(join(installed.tmpUserData, 'database'));
    requireCheck(
      scope,
      'isolated userData preserved after uninstall (not deleted)',
      userDataPreserved && secretPreserved && databasePreserved,
      `userData=${installed.tmpUserData} exists=${String(userDataPreserved)} secretExists=${String(secretPreserved)} databaseExists=${String(databasePreserved)} ` +
        'isolated temp userData only; default %APPDATA%\\SecondLoop protection relies on electron-builder.yml deleteAppDataOnUninstall=false',
    );

    if (verifyDefaultAppdataPreserved) {
      const markerInfo = lstatIfExistsStrict(defaultAppDataMarkerPath);
      const markerExists = markerInfo?.isFile() === true;
      let markerBytesMatch = false;
      let actualBytes = 0;
      if (markerExists) {
        const actual = readFileSync(defaultAppDataMarkerPath);
        const expected = Buffer.from(defaultAppDataMarkerToken, 'utf8');
        actualBytes = actual.length;
        markerBytesMatch = Buffer.compare(actual, expected) === 0;
      }
      requireCheck(
        scope,
        'default %APPDATA%\\SecondLoop marker preserved byte-for-byte after uninstall',
        markerExists && markerBytesMatch,
        `path=${defaultAppDataMarkerPath} exists=${String(markerExists)} bytesMatch=${String(markerBytesMatch)} actualBytes=${String(actualBytes)} expectedBytes=${String(Buffer.byteLength(defaultAppDataMarkerToken, 'utf8'))}`,
      );
    }

    return {
      installer,
      installDir,
      installedUserData: installed.tmpUserData,
      installedReport: installed.report,
      defaultAppDataVerified: verifyDefaultAppdataPreserved,
    };
  } finally {
    if (defaultAppDataCreated) {
      cleanupDefaultAppDataTestDir({
        scope,
        defaultAppDataDir,
        defaultAppDataMarkerPath,
        defaultAppDataMarkerToken,
        defaultAppDataMarkerCreated,
      });
    }
  }
}

function printSummary(summary) {
  console.log('\n==== SecondLoop 打包产物启动烟测摘要 / Packaged Smoke Summary ====');
  console.log(`平台 / Platform: ${summary.platform}-${summary.arch}`);
  if (summary.appDir !== undefined) console.log(`应用目录 / App dir: ${summary.appDir}`);
  if (summary.exePath !== undefined) console.log(`可执行文件 / Executable: ${summary.exePath}`);
  console.log('检查项 / Checks:');
  for (const item of checkResults) {
    console.log(
      `  [${item.ok ? 'PASS' : 'FAIL'}] (${item.scope}) ${item.name}${item.detail === undefined ? '' : ` — ${item.detail}`}`,
    );
  }
  if (summary.error !== undefined) {
    console.log(`错误 / Error: ${summary.error}`);
  }
  console.log(`结果 / Result: ${summary.ok ? 'PASS' : 'FAIL'}`);
  console.log('==================================================================');
}

function writeReportFile(reportPath, summary) {
  const absolute = resolve(reportPath);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
  log(`烟测摘要已写入 / Smoke summary written: ${absolute}`);
}

function cleanupTempDirs(keepTmp) {
  if (keepTmp) {
    if (createdTempDirs.length > 0) {
      log(`保留临时目录 / Keeping temp dirs:\n${createdTempDirs.map((dir) => `  ${dir}`).join('\n')}`);
    }
    return;
  }
  for (const dir of [...createdTempDirs].reverse()) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (error) {
      console.warn(`[smoke] 清理临时目录失败 / Failed to remove temp dir ${dir}: ${errorMessage(error)}`);
    }
  }
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`[smoke] 错误 / Error: ${errorMessage(error)}`);
    printUsage();
    process.exit(2);
  }

  let fatalError;
  let target;
  let mainResult;
  let installerResult;
  const startedAt = Date.now();

  try {
    target = resolveAppInput(options.app);
    log(`[main] 启动真实打包产物烟测 / Running packaged smoke for ${target.exePath}`);
    mainResult = await runPackagedSmoke({
      appDir: target.appDir,
      exePath: target.exePath,
      timeoutMs: options.timeoutMs,
      scope: 'main',
    });
    if (options.installer !== undefined) {
      installerResult = await runInstallerSmoke({
        installerPath: options.installer,
        timeoutMs: options.timeoutMs,
        scope: 'installer',
        verifyDefaultAppdataPreserved: options.verifyDefaultAppdataPreserved,
      });
    }
  } catch (error) {
    fatalError = error;
    for (const tree of activeProcessTrees) {
      if (!tree.active) continue;
      await killProcessTree(tree.rootPid, [...tree.trackedPids]).catch(() => undefined);
    }
  }

  const ok = fatalError === undefined && checkResults.every((item) => item.ok);
  const summary = {
    ok,
    generatedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAt,
    platform: process.platform,
    arch: process.arch,
    appInput: options.app ?? 'auto-detected',
    appDir: target?.appDir,
    exePath: target?.exePath,
    appReport: mainResult?.report,
    resourcesPath: mainResult?.resourcesPath,
    isolatedUserData: mainResult?.tmpUserData,
    installer: installerResult,
    checks: checkResults,
    error: fatalError === undefined ? undefined : errorMessage(fatalError),
  };

  printSummary(summary);
  if (options.report !== undefined) {
    try {
      writeReportFile(options.report, summary);
    } catch (error) {
      console.error(`[smoke] 写入 --report 失败 / Failed to write --report: ${errorMessage(error)}`);
      process.exitCode = 1;
    }
  }
  cleanupTempDirs(options.keepTmp);
  if (!ok) process.exitCode = 1;
}

await main();
