#!/usr/bin/env node
/**
 * Makes sure this checkout has the dependencies `dev-local` is about to use.
 *
 * A linked worktree starts with no `node_modules` at all, and running `pnpm install`
 * there is the *fast* path, not the slow one: pnpm hard-links from the global content
 * store, so a fresh worktree materialises in about ten seconds with no network traffic.
 * Copying the main checkout's tree instead would be slower and would go stale the moment
 * either side's lockfile moved, so this deliberately does not do that.
 *
 * What it does instead is decide whether an install is needed at all. The fingerprint is
 * the lockfile digest, written next to the tree it describes; a worktree whose lockfile
 * matches the installed tree skips the install entirely, which is what makes repeated
 * `pixi run dev-local` cheap.
 *
 * An up-to-date tree can still be missing Electron's downloaded binary (an interrupted
 * `electron/install.js`, an install run with binary downloads skipped, or a partial
 * virtual-store package). `pnpm install` treats that tree as already satisfied and does
 * not re-run Electron's postinstall, so this script repairs only this checkout's
 * `apps/desktop/node_modules/electron`. Extraction happens in a clean sibling staging
 * directory, is fully validated (including `dist/version`), and only then replaces the
 * live `dist/` + `path.txt`; lockfiles, global state and the main checkout are untouched.
 */

import { createHash, randomBytes } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { constants as fsConstants, createWriteStream } from 'node:fs';
import {
  access,
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { isProcessAlive, resolveSpawn } from './dev-local-lib.mjs';

const run = promisify(execFile);

const LOCKFILES = ['pnpm-lock.yaml', 'pnpm-workspace.yaml', 'package.json'];
const STAMP_NAME = '.secondloop-lock';
const REPAIR_LOCK_NAME = '.secondloop-electron-repair.lock';
const STAGING_PREFIX = '.electron-repair-stage-';
const BACKUP_PREFIX = '.electron-repair-backup-';
export const ELECTRON_REPAIR_TIMEOUT_MS = 300_000;
const REPAIR_LOCK_POLL_MS = 200;
const MAX_SYMLINK_TARGET_BYTES = 64 * 1024;

function stampPath(root) {
  return join(root, 'node_modules', STAMP_NAME);
}

export function parseSetupArgs(argv) {
  let requireElectron = false;
  for (const arg of argv) {
    if (arg === '--') continue;
    if (arg === '--require-electron') requireElectron = true;
    else throw new Error(`unknown dev-deps argument: ${arg}`);
  }
  return { requireElectron };
}

export async function digest(root) {
  const hash = createHash('sha256');
  for (const name of LOCKFILES) {
    const text = await readFile(join(root, name), 'utf8').catch(() => '');
    hash.update(`${name}\n${text}\n`);
  }
  return hash.digest('hex');
}

async function exists(path) {
  return (await stat(path).catch(() => null)) !== null;
}

async function lstatOrNull(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error && typeof error === 'object' && error.code === 'ENOENT') return null;
    throw error;
  }
}

function isInsideDirectory(parentReal, candidateReal) {
  const rel = relative(parentReal, candidateReal);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * Validate that repairing Electron can only touch this checkout's resolved electron package
 * directory: pnpm's `apps/desktop/node_modules/electron` symlink may point at the checkout's
 * own virtual store, but never outside the checkout, and neither `dist/` nor `path.txt` may
 * be symlinks that redirect extraction/writes elsewhere.
 */
export async function resolveElectronRepairTarget(root) {
  const rootReal = await realpath(root);
  const electronLink = join(root, 'apps', 'desktop', 'node_modules', 'electron');
  let electronDir;
  try {
    electronDir = await realpath(electronLink);
  } catch (error) {
    throw new Error(
      `Electron 依赖目录不可用：${electronLink}（${error instanceof Error ? error.message : String(error)}）；请先运行 pnpm install 安装依赖`,
    );
  }
  if (!isInsideDirectory(rootReal, electronDir)) {
    throw new Error(
      `拒绝自动修复：Electron 依赖目录解析到当前 checkout 之外：${electronDir}（checkout：${rootReal}）`,
    );
  }
  const electronStat = await stat(electronDir);
  if (!electronStat.isDirectory()) {
    throw new Error(`拒绝自动修复：Electron 依赖路径不是目录：${electronDir}`);
  }
  for (const name of ['package.json', 'checksums.json']) {
    const candidate = join(electronDir, name);
    const candidateStat = await lstatOrNull(candidate);
    if (candidateStat === null || candidateStat.isSymbolicLink() || !candidateStat.isFile()) {
      throw new Error(`拒绝自动修复：Electron 依赖文件缺失或不是普通文件：${candidate}`);
    }
    const candidateReal = await realpath(candidate);
    if (!isInsideDirectory(electronDir, candidateReal)) {
      throw new Error(`拒绝自动修复：${candidate} 解析到 Electron 依赖目录之外：${candidateReal}`);
    }
  }
  for (const name of ['dist', 'path.txt']) {
    const candidate = join(electronDir, name);
    const entry = await lstatOrNull(candidate);
    if (entry === null) continue;
    if (entry.isSymbolicLink()) {
      throw new Error(`拒绝自动修复：${candidate} 是软链，可能把文件写到当前 checkout 之外，请先手动移除该软链`);
    }
    const candidateReal = await realpath(candidate);
    if (!isInsideDirectory(electronDir, candidateReal)) {
      throw new Error(`拒绝自动修复：${candidate} 解析到 Electron 依赖目录之外：${candidateReal}`);
    }
    if (name === 'dist' && !entry.isDirectory()) {
      throw new Error(`拒绝自动修复：${candidate} 不是目录`);
    }
    if (name === 'path.txt' && !entry.isFile()) {
      throw new Error(`拒绝自动修复：${candidate} 不是普通文件`);
    }
  }
  return { electronDir };
}

async function readElectronPackageVersion(electronDir) {
  const raw = await readFile(join(electronDir, 'package.json'), 'utf8');
  const parsed = JSON.parse(raw);
  if (typeof parsed.version !== 'string' || parsed.version.trim() === '') {
    throw new Error(`Electron package.json 缺少有效 version：${join(electronDir, 'package.json')}`);
  }
  return parsed.version.trim();
}

async function readInstalledVersion(distDir) {
  const versionPath = join(distDir, 'version');
  const versionStat = await lstatOrNull(versionPath);
  if (versionStat === null || versionStat.isSymbolicLink() || !versionStat.isFile()) {
    throw new Error(`Electron dist/version 缺失或不是普通文件：${versionPath}`);
  }
  const distReal = await realpath(distDir);
  const versionReal = await realpath(versionPath);
  if (!isInsideDirectory(distReal, versionReal)) {
    throw new Error(`Electron dist/version 解析到 dist 之外：${versionReal}`);
  }
  return (await readFile(versionPath, 'utf8')).trim().replace(/^v/u, '');
}

async function verifyExpectedBinary({ distReal, expectedPath, effectivePlatform }) {
  const expectedSegments = expectedPath.split('/');
  let current = distReal;
  for (let index = 0; index < expectedSegments.length; index += 1) {
    current = join(current, expectedSegments[index]);
    const componentStat = await lstatOrNull(current);
    if (componentStat === null) {
      throw new Error(`Electron 可执行文件缺失：${current}`);
    }
    if (componentStat.isSymbolicLink()) {
      throw new Error(`Electron 可执行路径包含软链：${current}`);
    }
    if (index < expectedSegments.length - 1) {
      if (!componentStat.isDirectory()) {
        throw new Error(`Electron 可执行路径组件不是目录：${current}`);
      }
    } else if (!componentStat.isFile()) {
      throw new Error(`Electron 可执行文件不是普通文件：${current}`);
    }
  }
  const binaryReal = await realpath(current);
  if (!isInsideDirectory(distReal, binaryReal)) {
    throw new Error(`Electron 可执行文件解析到 dist 之外：${binaryReal}`);
  }
  if (effectivePlatform !== 'win32') {
    try {
      await access(current, fsConstants.X_OK);
    } catch {
      throw new Error(`Electron 可执行文件没有可执行权限：${current}`);
    }
  }
  return current;
}

async function electronReadiness(root, { platform, env }) {
  try {
    const rootReal = await realpath(root);
    const electronLink = join(root, 'apps', 'desktop', 'node_modules', 'electron');
    const electronDir = await realpath(electronLink);
    if (!isInsideDirectory(rootReal, electronDir)) {
      throw new Error(`Electron 依赖目录解析到当前 checkout 之外：${electronDir}`);
    }
    const expectedVersion = await readElectronPackageVersion(electronDir);
    const effectivePlatform = env.npm_config_platform || platform;
    const expectedPath = electronPlatformPath(effectivePlatform);
    const overrideRaw = env.ELECTRON_OVERRIDE_DIST_PATH;
    const hasOverride = typeof overrideRaw === 'string' && overrideRaw.trim() !== '';

    const pathTxt = join(electronDir, 'path.txt');
    const pathStat = await lstatOrNull(pathTxt);
    let recordedPath;
    if (pathStat !== null) {
      if (pathStat.isSymbolicLink() || !pathStat.isFile()) {
        throw new Error(`Electron path.txt 缺失、是软链或不是普通文件：${pathTxt}`);
      }
      const pathTxtReal = await realpath(pathTxt);
      if (!isInsideDirectory(electronDir, pathTxtReal)) {
        throw new Error(`Electron path.txt 解析到依赖目录之外：${pathTxtReal}`);
      }
      recordedPath = (await readFile(pathTxt, 'utf8')).trim();
      if (recordedPath !== expectedPath) {
        throw new Error(
          `Electron path.txt 不是平台标准路径：期望 ${expectedPath}，实际 ${recordedPath}`,
        );
      }
    } else if (!hasOverride) {
      throw new Error(`Electron path.txt 缺失、是软链或不是普通文件：${pathTxt}`);
    }

    const distDir = hasOverride ? resolve(overrideRaw.trim()) : join(electronDir, 'dist');
    const distStat = await lstatOrNull(distDir);
    if (distStat === null || distStat.isSymbolicLink() || !distStat.isDirectory()) {
      throw new Error(`Electron dist 缺失、是软链或不是目录：${distDir}`);
    }
    const distReal = await realpath(distDir);
    if (!hasOverride && !isInsideDirectory(electronDir, distReal)) {
      throw new Error(`Electron dist 解析到依赖目录之外：${distReal}`);
    }
    const installedVersion = await readInstalledVersion(distDir);
    if (installedVersion !== expectedVersion) {
      throw new Error(
        `Electron dist/version 与 package.json 不匹配：dist=${installedVersion}，package=${expectedVersion}`,
      );
    }
    if (hasOverride && recordedPath === undefined) {
      // electron/index.js prefers a valid override and falls back to the platform layout
      // (or the legacy bare "electron" name on macOS) when this checkout has no path.txt.
      const candidates =
        effectivePlatform === 'darwin' && expectedPath !== 'electron'
          ? [expectedPath, 'electron']
          : [expectedPath];
      let lastError;
      for (const candidate of candidates) {
        try {
          const binary = await verifyExpectedBinary({
            distReal,
            expectedPath: candidate,
            effectivePlatform,
          });
          return { ready: true, binary };
        } catch (error) {
          lastError = error;
        }
      }
      throw lastError;
    }
    const binary = await verifyExpectedBinary({ distReal, expectedPath, effectivePlatform });
    return { ready: true, binary };
  } catch (error) {
    return { ready: false, error };
  }
}

function delay(ms) {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    const error = new Error('Electron 解压已取消');
    error.name = 'AbortError';
    throw error;
  }
}

async function readLockInfo(lockPath) {
  let text;
  try {
    text = await readFile(lockPath, 'utf8');
  } catch {
    return null;
  }
  const trimmed = text.trim();
  if (/^\d+$/u.test(trimmed)) {
    return { pid: Number(trimmed), token: null };
  }
  try {
    const parsed = JSON.parse(trimmed);
    if (
      parsed !== null &&
      typeof parsed === 'object' &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 0 &&
      typeof parsed.token === 'string' &&
      parsed.token !== ''
    ) {
      return { pid: parsed.pid, token: parsed.token };
    }
  } catch {
    // unparseable lock: never steal it blindly
  }
  return null;
}

async function createExclusiveLock(lockPath, token) {
  const handle = await open(lockPath, 'wx', 0o600);
  try {
    await handle.writeFile(
      `${JSON.stringify({
        pid: process.pid,
        token,
        createdAt: new Date().toISOString(),
      })}\n`,
      'utf8',
    );
  } catch (error) {
    await handle.close().catch(() => undefined);
    await unlink(lockPath).catch(() => undefined);
    throw error;
  }
  return { lockPath, handle, token };
}

async function releaseExclusiveLock(lock) {
  await lock.handle.close().catch(() => undefined);
  const info = await readLockInfo(lock.lockPath);
  if (info !== null && info.pid === process.pid && info.token === lock.token) {
    await unlink(lock.lockPath).catch(() => undefined);
  }
}

async function reclaimStaleLock(lockPath) {
  const gatePath = `${lockPath}.reclaim`;
  const gateToken = randomBytes(16).toString('hex');
  let gate;
  try {
    gate = await createExclusiveLock(gatePath, gateToken);
  } catch (error) {
    if (!error || typeof error !== 'object' || error.code !== 'EEXIST') throw error;
    const gateInfo = await readLockInfo(gatePath);
    if (gateInfo !== null && !isProcessAlive(gateInfo.pid)) {
      throw new Error(
        `检测到陈旧的锁回收门闩：${gatePath}（PID ${gateInfo.pid} 已退出）；请确认无修复进程后手动删除该文件再重试`,
      );
    }
    return false;
  }
  try {
    const info = await readLockInfo(lockPath);
    if (info === null || isProcessAlive(info.pid)) return false;
    const confirmed = await readLockInfo(lockPath);
    if (
      confirmed === null ||
      confirmed.pid !== info.pid ||
      confirmed.token !== info.token
    ) {
      return false;
    }
    await unlink(lockPath).catch((error) => {
      if (!error || typeof error !== 'object' || error.code !== 'ENOENT') throw error;
    });
    return true;
  } finally {
    await releaseExclusiveLock(gate);
  }
}

async function acquireRepairLock(electronDir, { root, platform, env, timeoutMs }) {
  const lockPath = join(electronDir, REPAIR_LOCK_NAME);
  const token = randomBytes(16).toString('hex');
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return await createExclusiveLock(lockPath, token);
    } catch (error) {
      if (!error || typeof error !== 'object' || error.code !== 'EEXIST') throw error;
      const current = await electronReadiness(root, { platform, env });
      if (current.ready) return null;
      if (await reclaimStaleLock(lockPath)) continue;
      if (Date.now() >= deadline) {
        throw new Error(
          `等待其他 setup 完成 Electron 修复超时（${timeoutMs}ms，锁文件：${lockPath}）`,
        );
      }
      await delay(REPAIR_LOCK_POLL_MS);
    }
  }
}

function electronPlatformPath(platformName) {
  if (platformName === 'darwin' || platformName === 'mas') {
    return 'Electron.app/Contents/MacOS/Electron';
  }
  if (platformName === 'win32') return 'electron.exe';
  if (platformName === 'linux' || platformName === 'freebsd' || platformName === 'openbsd') {
    return 'electron';
  }
  throw new Error(`Electron builds are not available on platform: ${platformName}`);
}

function validateZipEntryPath(fileName) {
  if (typeof fileName !== 'string' || fileName === '') {
    throw new Error(`拒绝解压：ZIP 条目名为空`);
  }
  if (fileName.includes('\0')) {
    throw new Error(`拒绝解压：ZIP 条目名包含空字节：${JSON.stringify(fileName)}`);
  }
  if (fileName.includes('\\')) {
    throw new Error(`拒绝解压：ZIP 条目名包含反斜杠：${fileName}`);
  }
  if (fileName.startsWith('/') || /^[A-Za-z]:/u.test(fileName)) {
    throw new Error(`拒绝解压：ZIP 条目名为绝对路径或盘符路径：${fileName}`);
  }
  const isDir = fileName.endsWith('/');
  const trimmed = isDir ? fileName.slice(0, -1) : fileName;
  if (trimmed === '') {
    throw new Error(`拒绝解压：ZIP 条目名无效：${fileName}`);
  }
  const segments = trimmed.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new Error(`拒绝解压：ZIP 条目路径越界或含非法段：${fileName}`);
    }
  }
  return { segments, isDir };
}

function pathFromSegments(rootReal, segments) {
  const candidate = resolve(rootReal, ...segments);
  const rel = relative(rootReal, candidate);
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`拒绝解压：路径解析越界：${segments.join('/')}`);
  }
  return candidate;
}

async function assertNoSymlinkAncestors(rootReal, segments, signal) {
  let current = rootReal;
  for (const segment of segments) {
    throwIfAborted(signal);
    current = join(current, segment);
    const entry = await lstatOrNull(current);
    if (entry === null) break;
    if (entry.isSymbolicLink()) {
      throw new Error(`拒绝解压：父级路径是软链：${current}`);
    }
    if (!entry.isDirectory()) {
      throw new Error(`拒绝解压：父级路径不是目录：${current}`);
    }
    const currentReal = await realpath(current);
    if (!isInsideDirectory(rootReal, currentReal)) {
      throw new Error(`拒绝解压：父级路径解析到暂存目录之外：${currentReal}`);
    }
  }
}

async function ensureParentDirectory(rootReal, parentSegments, signal) {
  throwIfAborted(signal);
  await assertNoSymlinkAncestors(rootReal, parentSegments, signal);
  if (parentSegments.length === 0) return rootReal;
  const parent = pathFromSegments(rootReal, parentSegments);
  await mkdir(parent, { recursive: true, mode: 0o755 });
  const parentReal = await realpath(parent);
  if (!isInsideDirectory(rootReal, parentReal)) {
    throw new Error(`拒绝解压：父目录解析到暂存目录之外：${parentReal}`);
  }
  throwIfAborted(signal);
  return parentReal;
}

async function ensureDirectory(rootReal, segments, mode, signal) {
  throwIfAborted(signal);
  await assertNoSymlinkAncestors(rootReal, segments, signal);
  const dest = pathFromSegments(rootReal, segments);
  const existing = await lstatOrNull(dest);
  if (existing !== null) {
    if (existing.isSymbolicLink()) {
      throw new Error(`拒绝解压：目录目标已是软链：${dest}`);
    }
    if (!existing.isDirectory()) {
      throw new Error(`拒绝解压：目录目标不是目录：${dest}`);
    }
  } else {
    await mkdir(dest, { recursive: true, mode });
  }
  const destReal = await realpath(dest);
  if (!isInsideDirectory(rootReal, destReal)) {
    throw new Error(`拒绝解压：目录解析到暂存目录之外：${destReal}`);
  }
  throwIfAborted(signal);
}

function openZipStream(zipfile, entry, signal) {
  throwIfAborted(signal);
  return new Promise((resolveStream, rejectStream) => {
    zipfile.openReadStream(entry, (streamError, readStream) => {
      if (streamError) {
        rejectStream(streamError);
        return;
      }
      if (signal?.aborted) {
        readStream.destroy();
        rejectStream(Object.assign(new Error('Electron 解压已取消'), { name: 'AbortError' }));
        return;
      }
      resolveStream(readStream);
    });
  });
}

async function readSymlinkTarget(readStream, signal) {
  const chunks = [];
  let total = 0;
  try {
    for await (const chunk of readStream) {
      throwIfAborted(signal);
      total += chunk.length;
      if (total > MAX_SYMLINK_TARGET_BYTES) {
        throw new Error('拒绝解压：软链目标过长');
      }
      chunks.push(chunk);
    }
    throwIfAborted(signal);
  } catch (error) {
    readStream.destroy();
    throw error;
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function writeZipEntry(entry, zipfile, distReal, platform, symlinks, signal) {
  if (entry.fileName.startsWith('__MACOSX/')) return;
  throwIfAborted(signal);
  const { segments, isDir: nameIsDir } = validateZipEntryPath(entry.fileName);
  const modeBits = (entry.externalFileAttributes >>> 16) & 0xffff;
  const IFMT = 0o170000;
  const IFDIR = 0o040000;
  const IFLNK = 0o120000;
  const symlinkEntry = (modeBits & IFMT) === IFLNK;
  let isDir = (modeBits & IFMT) === IFDIR || nameIsDir;
  if (!isDir && entry.versionMadeBy >>> 8 === 0 && entry.externalFileAttributes === 16) {
    isDir = true;
  }
  const procMode = (modeBits & 0o777) || (isDir ? 0o755 : 0o644);
  if (symlinkEntry) {
    const readStream = await openZipStream(zipfile, entry, signal);
    const target = await readSymlinkTarget(readStream, signal);
    symlinks.push({ segments, target });
    return;
  }
  if (isDir) {
    await ensureDirectory(distReal, segments, procMode, signal);
    return;
  }
  const parentSegments = segments.slice(0, -1);
  await ensureParentDirectory(distReal, parentSegments, signal);
  const dest = pathFromSegments(distReal, segments);
  const existing = await lstatOrNull(dest);
  if (existing !== null) {
    throw new Error(`拒绝解压：目标路径已存在（可能是软链或重复条目）：${dest}`);
  }
  const readStream = await openZipStream(zipfile, entry, signal);
  const writeStream = createWriteStream(dest, { flags: 'wx', mode: procMode });
  try {
    if (signal === undefined) await pipeline(readStream, writeStream);
    else await pipeline(readStream, writeStream, { signal });
  } catch (error) {
    writeStream.destroy();
    await rm(dest, { force: true }).catch(() => undefined);
    throw error;
  }
  if (platform !== 'win32') await chmod(dest, procMode);
  throwIfAborted(signal);
}

function resolveSymlinkTargetSegments(linkSegments, target) {
  if (typeof target !== 'string' || target === '' || target.includes('\0')) {
    throw new Error(`拒绝解压：软链目标无效（${linkSegments.join('/')} -> ${JSON.stringify(target)}）`);
  }
  if (target.includes('\\')) {
    throw new Error(`拒绝解压：软链目标包含反斜杠：${target}`);
  }
  if (target.startsWith('/') || /^[A-Za-z]:/u.test(target)) {
    throw new Error(`拒绝解压：软链目标为绝对路径或盘符路径：${target}`);
  }
  const resolved = linkSegments.slice(0, -1);
  for (const segment of target.split('/')) {
    if (segment === '') {
      throw new Error(`拒绝解压：软链目标包含空路径段：${target}`);
    }
    if (segment === '.') continue;
    if (segment === '..') {
      if (resolved.length === 0) {
        throw new Error(
          `拒绝解压：软链目标逃逸暂存目录（${linkSegments.join('/')} -> ${target}）`,
        );
      }
      resolved.pop();
      continue;
    }
    resolved.push(segment);
  }
  if (resolved.length === 0) {
    throw new Error(`拒绝解压：软链目标指向暂存根目录（${linkSegments.join('/')} -> ${target}）`);
  }
  return resolved;
}

function validateSymlinkPlan(symlinks) {
  const byPath = new Map();
  for (const entry of symlinks) {
    const key = entry.segments.join('/');
    if (byPath.has(key)) {
      throw new Error(`拒绝解压：重复软链条目：${key}`);
    }
    byPath.set(key, entry.target);
  }
  for (const entry of symlinks) {
    let current = entry.segments;
    const visited = new Set();
    for (let depth = 0; depth < 40; depth += 1) {
      const key = current.join('/');
      if (!byPath.has(key)) break;
      if (visited.has(key)) {
        throw new Error(`拒绝解压：软链循环：${entry.segments.join('/')}`);
      }
      visited.add(key);
      current = resolveSymlinkTargetSegments(current, byPath.get(key));
    }
  }
}

async function createSymlinks(distReal, symlinks, signal) {
  validateSymlinkPlan(symlinks);
  for (const entry of symlinks) {
    throwIfAborted(signal);
    const parentSegments = entry.segments.slice(0, -1);
    await ensureParentDirectory(distReal, parentSegments, signal);
    const dest = pathFromSegments(distReal, entry.segments);
    const existing = await lstatOrNull(dest);
    if (existing !== null) {
      throw new Error(`拒绝解压：软链目标路径已存在：${dest}`);
    }
    // Re-validate right before creation so the chain plan cannot be bypassed.
    const expected = resolveSymlinkTargetSegments(entry.segments, entry.target);
    if (expected.length === 0) {
      throw new Error(`拒绝解压：软链目标逃逸暂存目录：${entry.target}`);
    }
    await symlink(entry.target, dest);
    throwIfAborted(signal);
  }
}

async function verifyTreeContained(rootReal, currentDir) {
  const entries = await readdir(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(currentDir, entry.name);
    const entryStat = await lstat(full);
    if (entryStat.isSymbolicLink()) {
      const targetReal = await realpath(full);
      if (!isInsideDirectory(rootReal, targetReal)) {
        throw new Error(`拒绝解压：发现越界软链：${full} -> ${targetReal}`);
      }
      continue;
    }
    if (entryStat.isDirectory()) {
      const dirReal = await realpath(full);
      if (!isInsideDirectory(rootReal, dirReal)) {
        throw new Error(`拒绝解压：目录解析到暂存目录之外：${dirReal}`);
      }
      await verifyTreeContained(rootReal, full);
    }
  }
}

async function loadElectronModules(electronDir) {
  const requireFromElectron = createRequire(join(electronDir, 'package.json'));
  // Only borrow extract-zip's declared yauzl dependency to locate the package; its
  // extraction code is never executed (we do all extraction ourselves).
  const requireFromExtractZip = createRequire(requireFromElectron.resolve('extract-zip'));
  return {
    downloadArtifact: requireFromElectron('@electron/get').downloadArtifact,
    yauzl: requireFromExtractZip('yauzl'),
  };
}

async function extractZipEntries({ zipPath, distDir, yauzl, platform, signal }) {
  throwIfAborted(signal);
  const zipBuffer = signal === undefined ? await readFile(zipPath) : await readFile(zipPath, { signal });
  throwIfAborted(signal);
  const distReal = await realpath(distDir);
  const symlinks = [];
  await new Promise((resolveZip, rejectZip) => {
    yauzl.fromBuffer(zipBuffer, { lazyEntries: true, strictFileNames: true }, (openError, zipfile) => {
      if (openError) {
        rejectZip(openError);
        return;
      }
      let settled = false;
      const fail = (error) => {
        if (settled) return;
        settled = true;
        try {
          zipfile.close();
        } catch {
          // already closed
        }
        rejectZip(error);
      };
      zipfile.on('error', fail);
      zipfile.on('end', () => {
        if (settled) return;
        if (signal?.aborted) {
          fail(Object.assign(new Error('Electron 解压已取消'), { name: 'AbortError' }));
          return;
        }
        settled = true;
        resolveZip();
      });
      zipfile.on('entry', (entry) => {
        if (settled) return;
        void (async () => {
          try {
            throwIfAborted(signal);
            await writeZipEntry(entry, zipfile, distReal, platform, symlinks, signal);
            if (!settled) zipfile.readEntry();
          } catch (error) {
            fail(error);
          }
        })();
      });
      zipfile.readEntry();
    });
  });
  throwIfAborted(signal);
  await createSymlinks(distReal, symlinks, signal);
  throwIfAborted(signal);
  await verifyTreeContained(distReal, distReal);
}

async function validateStagedElectron({ stageRoot, electronDir, platform, env, signal }) {
  throwIfAborted(signal);
  const stageRootReal = await realpath(stageRoot);
  const stageDist = join(stageRoot, 'dist');
  const distStat = await lstatOrNull(stageDist);
  if (distStat === null || distStat.isSymbolicLink() || !distStat.isDirectory()) {
    throw new Error(`Electron 暂存 dist 缺失或不是目录：${stageDist}`);
  }
  const stageDistReal = await realpath(stageDist);
  if (!isInsideDirectory(stageRootReal, stageDistReal)) {
    throw new Error(`Electron 暂存 dist 解析到暂存目录之外：${stageDistReal}`);
  }
  await verifyTreeContained(stageDistReal, stageDistReal);
  const expectedVersion = await readElectronPackageVersion(electronDir);
  const installedVersion = await readInstalledVersion(stageDist);
  if (installedVersion !== expectedVersion) {
    throw new Error(
      `Electron 暂存 dist/version 与 package.json 不匹配：dist=${installedVersion}，package=${expectedVersion}`,
    );
  }
  const effectivePlatform = env.npm_config_platform || platform;
  const expectedPath = electronPlatformPath(effectivePlatform);
  const pathTxt = join(stageRoot, 'path.txt');
  const pathStat = await lstatOrNull(pathTxt);
  if (pathStat === null || pathStat.isSymbolicLink() || !pathStat.isFile()) {
    throw new Error(`Electron 暂存 path.txt 缺失或不是普通文件：${pathTxt}`);
  }
  const pathTxtReal = await realpath(pathTxt);
  if (!isInsideDirectory(stageRootReal, pathTxtReal)) {
    throw new Error(`Electron 暂存 path.txt 解析到暂存目录之外：${pathTxtReal}`);
  }
  const recordedPath = (await readFile(pathTxt, 'utf8')).trim();
  if (recordedPath !== expectedPath) {
    throw new Error(
      `Electron 暂存 path.txt 不匹配：期望 ${expectedPath}，实际 ${recordedPath}`,
    );
  }
  await verifyExpectedBinary({ distReal: stageDistReal, expectedPath, effectivePlatform });
  throwIfAborted(signal);
  return {
    binary: join(electronDir, 'dist', ...expectedPath.split('/')),
    expectedPath,
  };
}

export async function publishStagedElectron({ stageRoot, electronDir }) {
  const stageDist = join(stageRoot, 'dist');
  const stagePathTxt = join(stageRoot, 'path.txt');
  const stageTypeDef = join(stageRoot, 'electron.d.ts');
  const distTarget = join(electronDir, 'dist');
  const pathTarget = join(electronDir, 'path.txt');
  const typeDefTarget = join(electronDir, 'electron.d.ts');
  const hasStageTypeDef = (await lstatOrNull(stageTypeDef)) !== null;
  const backupRoot = await mkdtemp(join(electronDir, BACKUP_PREFIX));
  const backedUp = [];
  const placed = [];
  const backupExisting = async (name, target) => {
    if ((await lstatOrNull(target)) === null) return;
    const backupPath = join(backupRoot, name);
    await rename(target, backupPath);
    backedUp.push({ name, target, backupPath });
  };
  try {
    await backupExisting('dist', distTarget);
    await backupExisting('path.txt', pathTarget);
    if (hasStageTypeDef) await backupExisting('electron.d.ts', typeDefTarget);
    await rename(stageDist, distTarget);
    placed.push({ target: distTarget });
    await rename(stagePathTxt, pathTarget);
    placed.push({ target: pathTarget });
    if (hasStageTypeDef) {
      await rename(stageTypeDef, typeDefTarget);
      placed.push({ target: typeDefTarget });
    }
  } catch (commitError) {
    const problems = [];
    for (const entry of [...placed].reverse()) {
      try {
        await rm(entry.target, { recursive: true, force: true });
      } catch (error) {
        problems.push(`移除新 ${entry.target} 失败：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    for (const entry of [...backedUp].reverse()) {
      try {
        await rename(entry.backupPath, entry.target);
      } catch (error) {
        problems.push(
          `恢复 ${entry.target} 失败（备份在 ${entry.backupPath}）：${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    if (problems.length === 0) {
      try {
        await rm(backupRoot, { recursive: true, force: true });
      } catch (error) {
        console.warn(
          `[setup] Electron 回滚后清理备份失败：${backupRoot}（${error instanceof Error ? error.message : String(error)}）`,
        );
      }
      throw commitError;
    }
    throw new Error(
      `Electron 提交失败（${commitError instanceof Error ? commitError.message : String(commitError)}）；回滚未完全恢复：${problems.join('；')}；未恢复的备份保留在 ${backupRoot}，请人工恢复后清理`,
    );
  }
  // Commit succeeded. Backup cleanup is deliberately outside the rollback boundary:
  // a cleanup failure must only warn and keep the newly committed dist/ intact.
  try {
    await rm(backupRoot, { recursive: true, force: true });
  } catch (cleanupError) {
    console.warn(
      `[setup] Electron 旧备份清理失败（已提交的新 dist 保留）：${backupRoot}（${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}）`,
    );
  }
}

/**
 * Extract a local Electron ZIP into a clean sibling staging directory, validate the full
 * layout (including `dist/version`) and atomically publish `dist/` + `path.txt`.
 */
export async function installElectronFromZip({
  electronDir,
  zipPath,
  platform = process.platform,
  env = process.env,
  signal,
} = {}) {
  const { yauzl } = await loadElectronModules(electronDir);
  const stageRoot = await mkdtemp(join(electronDir, STAGING_PREFIX));
  try {
    const stageDist = join(stageRoot, 'dist');
    await mkdir(stageDist, { recursive: true, mode: 0o755 });
    await extractZipEntries({
      zipPath,
      distDir: stageDist,
      yauzl,
      platform,
      signal,
    });
    throwIfAborted(signal);
    const typeDefSource = join(stageDist, 'electron.d.ts');
    if ((await lstatOrNull(typeDefSource)) !== null) {
      await rename(typeDefSource, join(stageRoot, 'electron.d.ts'));
    }
    const effectivePlatform = env.npm_config_platform || platform;
    await writeFile(join(stageRoot, 'path.txt'), electronPlatformPath(effectivePlatform), {
      encoding: 'utf8',
      flag: 'wx',
    });
    const validation = await validateStagedElectron({
      stageRoot,
      electronDir,
      platform,
      env,
      signal,
    });
    throwIfAborted(signal);
    await publishStagedElectron({ stageRoot, electronDir });
    return { binary: validation.binary };
  } finally {
    await rm(stageRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function recoverElectronFromCache({ electronDir, env, platform, timeoutMs }) {
  const { downloadArtifact } = await loadElectronModules(electronDir);
  const packageJson = JSON.parse(await readFile(join(electronDir, 'package.json'), 'utf8'));
  const checksums = JSON.parse(await readFile(join(electronDir, 'checksums.json'), 'utf8'));
  const effectivePlatform = env.npm_config_platform || platform;
  let arch = env.npm_config_arch || process.arch;
  if (
    effectivePlatform === 'darwin' &&
    process.platform === 'darwin' &&
    arch === 'x64' &&
    env.npm_config_arch === undefined
  ) {
    try {
      if (execFileSync('sysctl', ['-in', 'sysctl.proc_translated'], { encoding: 'utf8' }).trim() === '1') {
        arch = 'arm64';
      }
    } catch {
      // not running under Rosetta
    }
  }
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    const zipPath = await downloadArtifact({
      version: packageJson.version,
      artifactName: 'electron',
      force: env.force_no_cache === 'true',
      cacheRoot: env.electron_config_cache,
      checksums:
        env.electron_use_remote_checksums || env.npm_config_electron_use_remote_checksums
          ? undefined
          : checksums,
      platform: effectivePlatform,
      arch,
      downloadOptions: {
        timeout: { request: timeoutMs, response: timeoutMs },
        retry: 0,
      },
    });
    if (timedOut) {
      throw new Error(`Electron 恢复超时（超过 ${timeoutMs}ms）`);
    }
    throwIfAborted(controller.signal);
    await installElectronFromZip({
      electronDir,
      zipPath,
      platform,
      env,
      signal: controller.signal,
    });
  } catch (error) {
    if (timedOut) {
      throw new Error(`Electron 恢复超时（超过 ${timeoutMs}ms）`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Repair Electron inside this checkout via one controlled path: @electron/get resolves and
 * SHA-256-verifies the archive from cache/mirror/proxy, then our own staged yauzl extraction
 * validates the complete layout and atomically publishes `dist/` + `path.txt`. Electron's
 * own `install.js`/`extract-zip` is intentionally not executed (it is not safe on Node 26).
 */
export async function repairElectronBinary({
  root,
  platform = process.platform,
  env = process.env,
  timeoutMs = ELECTRON_REPAIR_TIMEOUT_MS,
} = {}) {
  if (typeof env.ELECTRON_OVERRIDE_DIST_PATH === 'string' && env.ELECTRON_OVERRIDE_DIST_PATH.trim() !== '') {
    throw new Error(
      `ELECTRON_OVERRIDE_DIST_PATH 已设置为 ${env.ELECTRON_OVERRIDE_DIST_PATH}，不会自动改写 checkout 外的路径；请修正或取消该环境变量后重试`,
    );
  }
  if (env.ELECTRON_SKIP_BINARY_DOWNLOAD) {
    throw new Error(
      'ELECTRON_SKIP_BINARY_DOWNLOAD 已设置，会跳过 Electron 二进制恢复；请取消该环境变量后重试',
    );
  }
  const { electronDir } = await resolveElectronRepairTarget(root);
  const lock = await acquireRepairLock(electronDir, { root, platform, env, timeoutMs });
  if (lock === null) {
    const current = await electronReadiness(root, { platform, env });
    if (current.ready) return { binary: current.binary, electronDir };
    throw new Error('另一个 Electron 修复进程已结束，但二进制仍不可用');
  }
  try {
    const before = await electronReadiness(root, { platform, env });
    if (before.ready) return { binary: before.binary, electronDir };
    await recoverElectronFromCache({ electronDir, env, platform, timeoutMs });
    const current = await electronReadiness(root, { platform, env });
    if (!current.ready) {
      throw new Error(
        `Electron 恢复后二进制仍不可用：${current.error instanceof Error ? current.error.message : String(current.error)}`,
      );
    }
    return { binary: current.binary, electronDir };
  } finally {
    await releaseExclusiveLock(lock);
  }
}

export function repairInstructions() {
  return [
    '[setup] 修复步骤：先确认网络可访问 Electron 下载源，或本地已有缓存（~/Library/Caches/electron、~/.cache/electron、%LOCALAPPDATA%\\electron\\Cache 或 electron_config_cache 指定的目录），然后重试 `pixi run dev-local`。',
    '[setup] 也可在本 checkout 运行 `node scripts/dev-deps.mjs --require-electron`（或 `pnpm --filter @secondloop/desktop rebuild electron`）恢复 `node_modules/electron/path.txt` 与 `dist/`；不会改写 pnpm-lock.yaml 或全局环境。',
  ].join('\n');
}

async function installDependencies(root, { platform = process.platform, env = process.env } = {}) {
  console.log('[setup] running pnpm install (hard-links from the global store)…');
  try {
    // `--prefer-offline` keeps a warm store from waiting on the network; it still falls
    // back to the registry when something is genuinely missing.
    const spec = resolveSpawn(
      'pnpm',
      ['install', '--frozen-lockfile', '--prefer-offline'],
      { platform, processEnv: env },
    );
    await run(spec.command, spec.args, {
      cwd: root,
      env,
      stdio: 'inherit',
      windowsVerbatimArguments: spec.windowsVerbatimArguments ?? false,
    });
  } catch (error) {
    console.error(`[setup] pnpm install failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}

export async function main(argv = process.argv.slice(2)) {
  const { requireElectron } = parseSetupArgs(argv);
  const ROOT = process.cwd();
  const STAMP = stampPath(ROOT);
  const wanted = await digest(ROOT);

  let depsAlreadyCurrent = false;
  if (await exists(join(ROOT, 'node_modules'))) {
    const recorded = await readFile(STAMP, 'utf8').catch(() => '');
    if (recorded.trim() === wanted) {
      depsAlreadyCurrent = true;
    } else {
      console.log('[setup] lockfile changed since the last install');
    }
  } else {
    console.log('[setup] no node_modules in this checkout');
  }

  if (!depsAlreadyCurrent) {
    await installDependencies(ROOT);
  }

  const electron = await electronReadiness(ROOT, {
    platform: process.platform,
    env: process.env,
  });
  if (electron.ready) {
    if (!depsAlreadyCurrent) await writeFile(STAMP, `${wanted}\n`, 'utf8');
    console.log(depsAlreadyCurrent ? '[setup] dependencies are current' : '[setup] dependencies ready');
    return;
  }

  console.log(
    depsAlreadyCurrent
      ? '[setup] dependencies are current, but the Electron binary is missing; attempting local repair inside this checkout…'
      : '[setup] Electron binary is missing; attempting local repair inside this checkout…',
  );
  try {
    const { binary } = await repairElectronBinary({ root: ROOT });
    if (!depsAlreadyCurrent) await writeFile(STAMP, `${wanted}\n`, 'utf8');
    console.log(`[setup] Electron binary ready: ${binary}`);
    console.log('[setup] dependencies ready');
  } catch (error) {
    console.error(
      `[setup] Electron 自动恢复失败：${error instanceof Error ? error.message : String(error)}`,
    );
    console.error(repairInstructions());
    if (requireElectron) {
      process.exit(1);
    }
    console.warn(
      '[setup] dev-web 不依赖 Electron，可继续运行 `pixi run dev-web`；dev-local 会强制要求 Electron 就绪并拒绝启动。',
    );
  }
}

const ENTRY = process.argv[1] === undefined ? '' : resolve(process.argv[1]);
if (ENTRY !== '' && resolve(fileURLToPath(import.meta.url)) === ENTRY) {
  await main();
}
