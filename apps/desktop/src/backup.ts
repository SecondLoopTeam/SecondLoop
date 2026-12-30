import { randomBytes } from 'node:crypto';
import { constants as fsConstants, createReadStream, type Stats } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  stat,
  unlink,
  type FileHandle,
} from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createDeflateRaw } from 'node:zlib';
import type { DesktopBackupResult } from '@secondloop/core';

export const BACKUP_README_ENTRY = 'README.txt';
export const BACKUP_PREFS_ENTRY = 'desktop-prefs.json';
export const BACKUP_SECRET_ENTRY = 'secret.key';

export const ZIP32_LIMIT = 0xffffffff;
export const ZIP32_MAX_ENTRIES = 0xffff;
export const ZIP32_MAX_NAME_BYTES = 0xffff;
export const BACKUP_ZIP_MODE = 0o600;

const FILE_ATTR_MODE = 0o100644;
const SECRET_ATTR_MODE = 0o100600;
const DIRECTORY_ATTR_MODE = 0o040755;
const UTF8_FLAG = 0x0800;
const DATA_DESCRIPTOR_FLAG = 0x0008;
const READ_CHUNK_SIZE = 64 * 1024;

export type ZipCompression = 'auto' | 'deflate' | 'store';

/** Optional (smaller) limits used by tests to verify ZIP32 overflow handling. */
export interface BackupLimits {
  maxEntries?: number;
  maxEntryBytes?: number;
  maxTotalInputBytes?: number;
  maxArchiveBytes?: number;
  maxNameBytes?: number;
}

interface ResolvedBackupLimits {
  maxEntries: number;
  maxEntryBytes: number;
  maxTotalInputBytes: number;
  maxArchiveBytes: number;
  maxNameBytes: number;
}

function resolveBackupLimits(limits: BackupLimits = {}): ResolvedBackupLimits {
  const cap = (value: number | undefined, hardMax: number): number => {
    const candidate = value ?? hardMax;
    if (!Number.isFinite(candidate) || candidate <= 0) {
      throw new Error('备份限制参数必须是正整数');
    }
    return Math.min(Math.floor(candidate), hardMax);
  };
  return {
    maxEntries: cap(limits.maxEntries, ZIP32_MAX_ENTRIES),
    maxEntryBytes: cap(limits.maxEntryBytes, ZIP32_LIMIT),
    maxTotalInputBytes: cap(limits.maxTotalInputBytes, ZIP32_LIMIT),
    maxArchiveBytes: cap(limits.maxArchiveBytes, ZIP32_LIMIT),
    maxNameBytes: cap(limits.maxNameBytes, ZIP32_MAX_NAME_BYTES),
  };
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) >>> 0 : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

/** Incremental CRC-32 state (start at `0xffffffff`, finalize with `crc32Final`). */
export function crc32Update(state: number, data: Uint8Array): number {
  let crc = state >>> 0;
  for (let i = 0; i < data.length; i += 1) {
    const byte = data[i] as number;
    crc = ((CRC32_TABLE[(crc ^ byte) & 0xff] as number) ^ (crc >>> 8)) >>> 0;
  }
  return crc;
}

export function crc32Final(state: number): number {
  return (state ^ 0xffffffff) >>> 0;
}

/** Standard IEEE CRC-32 used by ZIP. */
export function crc32(data: Uint8Array): number {
  return crc32Final(crc32Update(0xffffffff, data));
}

function dosDateTime(date: Date): { time: number; date: number } {
  const year = Math.min(Math.max(date.getFullYear(), 1980), 2107);
  const time =
    ((date.getHours() & 0x1f) << 11) |
    ((date.getMinutes() & 0x3f) << 5) |
    (Math.floor(date.getSeconds() / 2) & 0x1f);
  const dateBits =
    (((year - 1980) & 0x7f) << 9) | (((date.getMonth() + 1) & 0x0f) << 5) | (date.getDate() & 0x1f);
  return { time, date: dateBits };
}

function validateZipEntryName(
  rawName: string,
  limits: ResolvedBackupLimits,
): { name: string; nameBytes: Buffer; isDirectory: boolean } {
  const normalized = rawName.replace(/\\/gu, '/').replace(/^\.\/+/u, '');
  if (normalized === '' || normalized.includes('\0')) {
    throw new Error('备份条目名称为空或包含非法字符');
  }
  if (normalized.startsWith('/') || /^[A-Za-z]:\//u.test(normalized)) {
    throw new Error(`备份条目必须使用相对路径：${rawName}`);
  }
  const withoutTrailing = normalized.endsWith('/') ? normalized.slice(0, -1) : normalized;
  const segments = withoutTrailing.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new Error(`备份条目名称不合法：${rawName}`);
  }
  const nameBytes = Buffer.from(normalized, 'utf8');
  if (nameBytes.length > limits.maxNameBytes || nameBytes.length > ZIP32_MAX_NAME_BYTES) {
    throw new Error(
      `备份条目文件名过长，超出 ZIP32 上限（UTF-8 ${String(nameBytes.length)} 字节，最多 ${String(limits.maxNameBytes)} 字节）：${withoutTrailing.slice(0, 80)}`,
    );
  }
  return { name: normalized, nameBytes, isDirectory: normalized.endsWith('/') };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isErrnoCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === code
  );
}

function normalizePathForCompare(input: string): string {
  let value = resolve(input);
  if (process.platform === 'win32') {
    value = value.replace(/^\\\\\?\\/u, '');
    return value.toLowerCase();
  }
  return value;
}

function samePath(a: string, b: string): boolean {
  return normalizePathForCompare(a) === normalizePathForCompare(b);
}

function isPathInsideOrEqual(root: string, candidate: string): boolean {
  const rootNorm = normalizePathForCompare(root);
  const candidateNorm = normalizePathForCompare(candidate);
  if (rootNorm === candidateNorm) return true;
  const rel = relative(rootNorm, candidateNorm);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

async function resolveDataRoot(dataDir: string): Promise<{ absolute: string; real: string }> {
  const absolute = resolve(dataDir);
  let rootStat: Stats;
  try {
    rootStat = await lstat(absolute);
  } catch (error: unknown) {
    throw new Error(`数据目录不存在或无法访问：${absolute}（${errorMessage(error)}）`);
  }
  if (rootStat.isSymbolicLink()) {
    throw new Error('数据目录不能是符号链接');
  }
  if (!rootStat.isDirectory()) {
    throw new Error('数据目录不是文件夹');
  }
  const real = await realpath(absolute);
  return { absolute, real };
}

/**
 * White-list exclusion rules applied at every depth inside the whitelisted roots:
 * `browser/`, `workdirs/`, `.locks/`, and files ending in `.part`, `.lock` or `.tmp`.
 */
export function shouldExcludeFromBackup(relativePath: string, _isDirectory = false): boolean {
  const normalized = relativePath.replace(/\\/gu, '/').replace(/^\/+/u, '').replace(/\/+$/u, '');
  if (normalized === '') return false;
  const segments = normalized.split('/');
  if (segments.some((segment) => segment === 'browser' || segment === 'workdirs' || segment === '.locks')) {
    return true;
  }
  const baseName = segments[segments.length - 1] ?? '';
  return baseName.endsWith('.part') || baseName.endsWith('.lock') || baseName.endsWith('.tmp');
}

function formatLocalTimestamp(date: Date): string {
  const pad = (value: number, width = 2): string => String(value).padStart(width, '0');
  return (
    `${String(date.getFullYear())}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

/** `secondloop-backup-YYYYMMDD-HHmmss.zip` in local time. */
export function defaultBackupFileName(now: Date = new Date()): string {
  return `secondloop-backup-${formatLocalTimestamp(now)}.zip`;
}

/** Plain-language README placed at the root of every local backup archive. */
export function buildBackupReadme(now: Date = new Date()): string {
  return [
    'SecondLoop 本地备份说明',
    '========================',
    '',
    `备份生成时间：${now.toISOString()}`,
    '',
    '这个压缩包只包含以下本地数据：',
    '  - database/：本机工作流运行数据库（PGlite）',
    '  - storage/：你上传和生成的文件',
    '  - desktop-prefs.json：桌面端本地设置',
    '  - secret.key：本机加密密钥',
    '  - README.txt：本说明文件',
    '',
    '⚠️ 重要安全提醒：',
    '  secret.key 是本地加密密钥，和 database/ 一起使用可以解密你在 SecondLoop 中保存的凭据。',
    '  请把备份包当作敏感文件妥善保管：不要上传到公开网盘，不要发给不可信的人，',
    '  也不要提交到 Git 仓库。如果怀疑密钥或备份泄露，请尽快在应用内更换相关凭据。',
    '',
    '如何恢复：',
    '  1. 先完全退出 SecondLoop 桌面应用（从托盘/菜单选择「安全退出」）。',
    '  2. 解压这个备份包。',
    '  3. 把解压出来的全部文件复制到 SecondLoop 的用户数据目录，覆盖原有同名文件：',
    '       - macOS：~/Library/Application Support/SecondLoop',
    '       - Windows：%APPDATA%\\SecondLoop',
    '       - 开发/隔离环境：环境变量 SECONDLOOP_DESKTOP_USER_DATA_DIR 指定的目录',
    '  4. 重新启动 SecondLoop，数据会自动恢复。',
    '',
    '只想恢复部分数据时，至少需要同时保留 database/ 和 secret.key；',
    '如果还要恢复上传的文件，请一并保留 storage/。',
    '',
    '备份包不会包含所有未下载完成的 *.part 文件、临时文件（*.tmp）、锁文件',
    '（*.lock、.locks/）、浏览器下载缓存（browser/）、沙箱工作目录（workdirs/）、',
    'Chromium 缓存/Cookies/GPUCache，',
    '也不会包含 skills/ 与 logs/，这些内容会在下次使用时自动重建。',
    '',
    '在线导出会基于目录一致性快照校验 database/、storage/ 等目录在备份过程中是否发生变化',
    '（目录或文件的新增、删除、替换或修改）；检测到变化时会中止并保留原有备份。',
    '建议恢复前先完全退出正在运行的 SecondLoop；如需绝对静态备份，可先关闭应用后直接复制数据目录。',
    '',
  ].join('\n');
}

export interface CollectBackupEntriesOptions {
  dataDir: string;
  /** Defaults to `<dataDir>/desktop-prefs.json`. */
  prefsPath?: string;
  now?: Date;
  limits?: BackupLimits;
}

export interface BackupScanDirectoryEntry {
  type: 'directory';
  name: string;
  mtime: Date;
}

export interface BackupScanFileEntry {
  type: 'file';
  name: string;
  absolutePath: string;
  size: number;
  dev: number;
  ino: number;
  mtime: Date;
  mtimeMs: number;
  attrMode: number;
  compress: ZipCompression;
}

export type BackupScanEntry = BackupScanDirectoryEntry | BackupScanFileEntry;

export const BACKUP_CONSISTENCY_ERROR =
  '备份过程中本地数据发生变化，已保留原有备份，请暂停运行中的任务后重试';

export interface BackupTreeSnapshotEntry {
  kind: 'file' | 'directory';
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
}

export type BackupTreeSnapshot = Map<string, BackupTreeSnapshotEntry>;

export interface ScannedBackupEntries {
  dataDir: string;
  rootReal: string;
  entries: BackupScanEntry[];
  limits: ResolvedBackupLimits;
  /** Complete identity snapshot of every entry under the allowed roots (including excluded entries). */
  snapshot: BackupTreeSnapshot;
}

interface ExpectedFileIdentity {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
}

async function openVerifiedRegularFile(
  absolutePath: string,
  rootReal: string,
  relativeName: string,
  expected?: ExpectedFileIdentity,
): Promise<{ handle: FileHandle; stat: Stats }> {
  let lst: Stats;
  try {
    lst = await lstat(absolutePath);
  } catch (error: unknown) {
    throw new Error(`读取备份文件失败：${relativeName}（${errorMessage(error)}）`);
  }
  if (lst.isSymbolicLink()) {
    throw new Error(`备份拒绝跟随符号链接：${relativeName}`);
  }
  if (!lst.isFile()) {
    throw new Error(`备份条目不是普通文件：${relativeName}`);
  }
  let real: string;
  try {
    real = await realpath(absolutePath);
  } catch (error: unknown) {
    throw new Error(`读取备份文件路径失败：${relativeName}（${errorMessage(error)}）`);
  }
  const expectedReal = join(rootReal, ...relativeName.split('/'));
  if (!samePath(real, expectedReal) || !isPathInsideOrEqual(rootReal, real)) {
    throw new Error(`备份路径越出数据目录或经由链接跳转：${relativeName}`);
  }
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let handle: FileHandle;
  try {
    handle = await open(absolutePath, flags);
  } catch (error: unknown) {
    throw new Error(`读取备份文件失败：${relativeName}（${errorMessage(error)}）`);
  }
  try {
    const fst = await handle.stat();
    if (!fst.isFile()) {
      throw new Error(`备份条目不是普通文件：${relativeName}`);
    }
    const hasIdentity = lst.dev !== 0 || fst.dev !== 0 || lst.ino !== 0 || fst.ino !== 0;
    if (hasIdentity && (lst.dev !== fst.dev || lst.ino !== fst.ino)) {
      throw new Error(`备份文件在读取前被替换：${relativeName}`);
    }
    if (expected !== undefined) {
      if (
        expected.dev !== fst.dev ||
        expected.ino !== fst.ino ||
        expected.size !== fst.size ||
        expected.mtimeMs !== fst.mtimeMs
      ) {
        throw new Error(`备份期间文件发生变化：${relativeName}，请暂停正在运行的任务后重试`);
      }
    }
    return { handle, stat: fst };
  } catch (error: unknown) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

async function resolveVerifiedRealPath(
  absolutePath: string,
  rootReal: string,
  relativeName: string,
): Promise<string> {
  let real: string;
  try {
    real = await realpath(absolutePath);
  } catch (error: unknown) {
    throw new Error(`读取备份路径失败：${relativeName}（${errorMessage(error)}）`);
  }
  const expectedReal = join(rootReal, ...relativeName.split('/'));
  if (!samePath(real, expectedReal) || !isPathInsideOrEqual(rootReal, real)) {
    throw new Error(`备份路径越出数据目录或经由链接跳转：${relativeName}`);
  }
  return real;
}

/**
 * Collect the whitelisted backup source entries without reading file contents:
 * only `database/`, `storage/`, `desktop-prefs.json` and `secret.key` (README is added by the
 * writer). Symlinks, junctions, read failures and missing required items abort with an error.
 */
export async function scanBackupEntries(
  options: CollectBackupEntriesOptions,
): Promise<ScannedBackupEntries> {
  const limits = resolveBackupLimits(options.limits);
  const { real: rootReal } = await resolveDataRoot(options.dataDir);
  const dataDir = resolve(options.dataDir);
  const entries: BackupScanEntry[] = [];
  const snapshot: BackupTreeSnapshot = new Map();
  let totalInputBytes = 0;

  const recordSnapshot = (relativeName: string, lst: Stats): void => {
    snapshot.set(relativeName, {
      kind: lst.isDirectory() ? 'directory' : 'file',
      dev: lst.dev,
      ino: lst.ino,
      size: lst.size,
      mtimeMs: lst.mtimeMs,
    });
  };

  const reserveEntry = (name: string, isDirectory: boolean): void => {
    validateZipEntryName(isDirectory ? `${name}/` : name, limits);
    // Reserve one slot for the README that is appended last.
    if (entries.length + 2 > limits.maxEntries) {
      throw new Error(
        `备份条目数超过 ZIP32 上限（最多 ${String(limits.maxEntries)} 项），已中止`,
      );
    }
  };

  const addFileEntry = async (absolutePath: string, relativeName: string): Promise<void> => {
    let lst: Stats;
    try {
      lst = await lstat(absolutePath);
    } catch (error: unknown) {
      throw new Error(`读取备份文件失败：${relativeName}（${errorMessage(error)}）`);
    }
    if (lst.isSymbolicLink()) {
      throw new Error(`备份拒绝跟随符号链接：${relativeName}`);
    }
    if (!lst.isFile()) {
      throw new Error(`备份条目不是普通文件：${relativeName}`);
    }
    await resolveVerifiedRealPath(absolutePath, rootReal, relativeName);
    // Preflight-open with the exact same verified-open path used for streaming, so unreadable
    // files fail before any destination temp file is created.
    const opened = await openVerifiedRegularFile(absolutePath, rootReal, relativeName);
    let fst: Stats;
    try {
      fst = opened.stat;
    } finally {
      await opened.handle.close().catch(() => undefined);
    }
    if (fst.size >= limits.maxEntryBytes) {
      throw new Error(
        `备份文件超过 ZIP32 单文件大小上限（${String(limits.maxEntryBytes)} 字节）：${relativeName}`,
      );
    }
    totalInputBytes += fst.size;
    if (totalInputBytes >= limits.maxTotalInputBytes) {
      throw new Error(
        `备份总大小超过 ZIP32 上限（${String(limits.maxTotalInputBytes)} 字节），已中止`,
      );
    }
    reserveEntry(relativeName, false);
    entries.push({
      type: 'file',
      name: relativeName,
      absolutePath,
      size: fst.size,
      dev: fst.dev,
      ino: fst.ino,
      mtime: fst.mtime,
      mtimeMs: fst.mtimeMs,
      attrMode: relativeName === BACKUP_SECRET_ENTRY ? SECRET_ATTR_MODE : FILE_ATTR_MODE,
      compress: 'auto',
    });
  };

  const addDirectoryEntry = async (absolutePath: string, relativeName: string): Promise<void> => {
    let lst: Stats;
    try {
      lst = await lstat(absolutePath);
    } catch (error: unknown) {
      throw new Error(`读取备份目录失败：${relativeName}（${errorMessage(error)}）`);
    }
    if (lst.isSymbolicLink()) {
      throw new Error(`备份拒绝跟随符号链接：${relativeName}`);
    }
    if (!lst.isDirectory()) {
      throw new Error(`备份条目不是文件夹：${relativeName}`);
    }
    await resolveVerifiedRealPath(absolutePath, rootReal, relativeName);
    reserveEntry(relativeName, true);
    entries.push({
      type: 'directory',
      name: `${relativeName}/`,
      mtime: lst.mtime,
    });
  };

  const walkDirectory = async (
    absoluteDir: string,
    relativeDir: string,
    includeInArchive: boolean,
  ): Promise<void> => {
    let dirents;
    try {
      dirents = await readdir(absoluteDir, { withFileTypes: true });
    } catch (error: unknown) {
      throw new Error(`读取备份目录失败：${relativeDir}（${errorMessage(error)}）`);
    }
    dirents.sort((a, b) => a.name.localeCompare(b.name));
    for (const dirent of dirents) {
      const relativeName = `${relativeDir}/${dirent.name}`;
      const absolutePath = join(absoluteDir, dirent.name);
      let lst: Stats;
      try {
        lst = await lstat(absolutePath);
      } catch (error: unknown) {
        throw new Error(`读取备份文件失败：${relativeName}（${errorMessage(error)}）`);
      }
      if (lst.isSymbolicLink()) {
        throw new Error(`备份拒绝跟随符号链接：${relativeName}`);
      }
      const isDirectory = lst.isDirectory();
      const isFile = lst.isFile();
      if (!isDirectory && !isFile) {
        throw new Error(`不支持的备份条目类型：${relativeName}`);
      }
      const excluded = shouldExcludeFromBackup(relativeName, isDirectory);
      if (excluded || !includeInArchive) {
        await resolveVerifiedRealPath(absolutePath, rootReal, relativeName);
      }
      recordSnapshot(relativeName, lst);
      if (isDirectory) {
        if (!excluded && includeInArchive) {
          await addDirectoryEntry(absolutePath, relativeName);
        }
        await walkDirectory(absolutePath, relativeName, includeInArchive && !excluded);
        continue;
      }
      if (!excluded && includeInArchive) {
        await addFileEntry(absolutePath, relativeName);
      }
    }
  };

  // Required: database/ directory.
  const databasePath = join(dataDir, 'database');
  let databaseStat: Stats;
  try {
    databaseStat = await lstat(databasePath);
  } catch (error: unknown) {
    if (isErrnoCode(error, 'ENOENT')) {
      throw new Error('缺少必需备份内容：database/ 目录不存在');
    }
    throw new Error(`读取必需备份内容 database/ 失败：${errorMessage(error)}`);
  }
  if (databaseStat.isSymbolicLink()) {
    throw new Error('备份拒绝跟随符号链接：database');
  }
  if (!databaseStat.isDirectory()) {
    throw new Error('必需备份内容 database/ 不是文件夹');
  }
  await addDirectoryEntry(databasePath, 'database');
  recordSnapshot('database', databaseStat);
  await walkDirectory(databasePath, 'database', true);

  // Optional: storage/ directory (must be a real directory if present).
  const storagePath = join(dataDir, 'storage');
  try {
    const storageStat = await lstat(storagePath);
    if (storageStat.isSymbolicLink()) {
      throw new Error('备份拒绝跟随符号链接：storage');
    }
    if (!storageStat.isDirectory()) {
      throw new Error('备份内容 storage/ 不是文件夹');
    }
    await addDirectoryEntry(storagePath, 'storage');
    recordSnapshot('storage', storageStat);
    await walkDirectory(storagePath, 'storage', true);
  } catch (error: unknown) {
    if (!isErrnoCode(error, 'ENOENT')) throw error;
  }

  // Required: secret.key regular file.
  const secretPath = join(dataDir, BACKUP_SECRET_ENTRY);
  try {
    const secretStat = await lstat(secretPath);
    if (secretStat.isSymbolicLink()) {
      throw new Error(`备份拒绝跟随符号链接：${BACKUP_SECRET_ENTRY}`);
    }
    if (!secretStat.isFile()) {
      throw new Error(`必需备份文件 ${BACKUP_SECRET_ENTRY} 不是普通文件`);
    }
  } catch (error: unknown) {
    if (isErrnoCode(error, 'ENOENT')) {
      throw new Error(`缺少必需备份文件：${BACKUP_SECRET_ENTRY}`);
    }
    throw error;
  }
  await addFileEntry(secretPath, BACKUP_SECRET_ENTRY);
  recordSnapshot(BACKUP_SECRET_ENTRY, await lstat(secretPath));

  // Optional: desktop-prefs.json (must remain inside the data directory if supplied).
  const prefsPath = resolve(options.prefsPath ?? join(dataDir, BACKUP_PREFS_ENTRY));
  const prefsRelative = relative(dataDir, prefsPath).split(sep).join('/');
  if (prefsRelative !== BACKUP_PREFS_ENTRY) {
    throw new Error(`备份偏好文件路径必须是数据目录下的 ${BACKUP_PREFS_ENTRY}`);
  }
  try {
    const prefsStat = await lstat(prefsPath);
    if (prefsStat.isSymbolicLink()) {
      throw new Error(`备份拒绝跟随符号链接：${BACKUP_PREFS_ENTRY}`);
    }
    if (!prefsStat.isFile()) {
      throw new Error(`备份条目不是普通文件：${BACKUP_PREFS_ENTRY}`);
    }
    await addFileEntry(prefsPath, BACKUP_PREFS_ENTRY);
    recordSnapshot(BACKUP_PREFS_ENTRY, await lstat(prefsPath));
  } catch (error: unknown) {
    if (!isErrnoCode(error, 'ENOENT')) throw error;
  }

  return { dataDir, rootReal, entries, limits, snapshot };
}

class FileHandleZipSink {
  private offset = 0;

  constructor(
    private readonly handle: FileHandle,
    private readonly maxBytes: number,
  ) {}

  get bytesWritten(): number {
    return this.offset;
  }

  async write(chunk: Uint8Array): Promise<void> {
    if (chunk.length === 0) return;
    if (this.offset + chunk.length >= this.maxBytes) {
      throw new Error(
        `备份超出 ZIP32 大小上限（最多 ${String(this.maxBytes)} 字节），已中止并清理临时文件`,
      );
    }
    const buffer = Buffer.isBuffer(chunk)
      ? chunk
      : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    let written = 0;
    while (written < buffer.length) {
      const result = await this.handle.write(buffer, written, buffer.length - written, null);
      if (result.bytesWritten <= 0) {
        throw new Error('写入备份文件失败：未写入任何字节');
      }
      written += result.bytesWritten;
    }
    this.offset += buffer.length;
  }
}

interface CentralRecord {
  name: string;
  nameBytes: Buffer;
  flags: number;
  method: number;
  dosTime: number;
  dosDate: number;
  crc: number;
  compressedSize: number;
  uncompressedSize: number;
  localOffset: number;
  externalAttrs: number;
}

class StreamingZipWriter {
  private readonly records: CentralRecord[] = [];
  private readonly seenNames = new Set<string>();
  private finalized = false;

  constructor(
    private readonly sink: FileHandleZipSink,
    private readonly rootReal: string,
    private readonly limits: ResolvedBackupLimits,
  ) {}

  get entryNames(): string[] {
    return this.records.map((record) => record.name);
  }

  get bytesWritten(): number {
    return this.sink.bytesWritten;
  }

  private reserveName(rawName: string): { name: string; nameBytes: Buffer; isDirectory: boolean } {
    if (this.finalized) throw new Error('备份归档已经结束，不能继续添加条目');
    const validated = validateZipEntryName(rawName, this.limits);
    if (this.seenNames.has(validated.name)) {
      throw new Error(`备份条目名称重复：${validated.name}`);
    }
    if (this.records.length >= this.limits.maxEntries) {
      throw new Error(
        `备份条目数超过 ZIP32 上限（最多 ${String(this.limits.maxEntries)} 项），已中止`,
      );
    }
    this.seenNames.add(validated.name);
    return validated;
  }

  private localHeader(
    name: string,
    nameBytes: Buffer,
    flags: number,
    method: number,
    dosTime: number,
    dosDate: number,
    crc: number,
    compressedSize: number,
    uncompressedSize: number,
  ): Buffer {
    if (nameBytes.length > ZIP32_MAX_NAME_BYTES) {
      throw new Error(`备份条目文件名过长，超出 ZIP32 上限：${name}`);
    }
    if (
      crc > ZIP32_LIMIT ||
      compressedSize >= this.limits.maxEntryBytes ||
      uncompressedSize >= this.limits.maxEntryBytes ||
      compressedSize > ZIP32_LIMIT ||
      uncompressedSize > ZIP32_LIMIT
    ) {
      throw new Error(`备份条目超过 ZIP32 单文件大小上限：${name}`);
    }
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(flags, 6);
    header.writeUInt16LE(method, 8);
    header.writeUInt16LE(dosTime, 10);
    header.writeUInt16LE(dosDate, 12);
    header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(compressedSize, 18);
    header.writeUInt32LE(uncompressedSize, 22);
    header.writeUInt16LE(nameBytes.length, 26);
    header.writeUInt16LE(0, 28);
    return header;
  }

  async addDirectory(name: string, mtime: Date): Promise<void> {
    await this.addBuffer(name.endsWith('/') ? name : `${name}/`, Buffer.alloc(0), {
      mtime,
      compress: 'store',
      attrMode: DIRECTORY_ATTR_MODE,
    });
  }

  async addBuffer(
    rawName: string,
    data: Buffer | string,
    options: { mtime: Date; compress: ZipCompression; attrMode: number },
  ): Promise<void> {
    const validated = this.reserveName(rawName);
    const raw = validated.isDirectory
      ? Buffer.alloc(0)
      : Buffer.isBuffer(data)
        ? data
        : Buffer.from(data, 'utf8');
    if (raw.length >= this.limits.maxEntryBytes) {
      throw new Error(`备份条目超过 ZIP32 单文件大小上限：${validated.name}`);
    }
    // In-memory entries here are directories or the small README; streamed source files are
    // deflated through zlib streams in addFileEntry.
    const method = 0;
    const payload = raw;
    const checksum = crc32(raw);
    const { time, date } = dosDateTime(options.mtime);
    const localOffset = this.sink.bytesWritten;
    if (localOffset >= this.limits.maxArchiveBytes) {
      throw new Error('备份超出 ZIP32 偏移上限，已中止并清理临时文件');
    }
    const header = this.localHeader(
      validated.name,
      validated.nameBytes,
      UTF8_FLAG,
      method,
      time,
      date,
      checksum,
      payload.length,
      raw.length,
    );
    await this.sink.write(header);
    await this.sink.write(validated.nameBytes);
    await this.sink.write(payload);
    this.records.push({
      name: validated.name,
      nameBytes: validated.nameBytes,
      flags: UTF8_FLAG,
      method,
      dosTime: time,
      dosDate: date,
      crc: checksum,
      compressedSize: payload.length,
      uncompressedSize: raw.length,
      localOffset,
      externalAttrs: ((options.attrMode << 16) | (validated.isDirectory ? 0x10 : 0)) >>> 0,
    });
  }

  async addFileEntry(entry: BackupScanFileEntry): Promise<void> {
    if (entry.size === 0) {
      await this.addBuffer(entry.name, Buffer.alloc(0), {
        mtime: entry.mtime,
        compress: 'store',
        attrMode: entry.attrMode,
      });
      return;
    }
    const validated = this.reserveName(entry.name);
    if (validated.isDirectory) throw new Error(`文件条目不能以 / 结尾：${entry.name}`);
    if (entry.size >= this.limits.maxEntryBytes) {
      throw new Error(`备份文件超过 ZIP32 单文件大小上限：${entry.name}`);
    }
    const localOffset = this.sink.bytesWritten;
    if (localOffset >= this.limits.maxArchiveBytes) {
      throw new Error('备份超出 ZIP32 偏移上限，已中止并清理临时文件');
    }
    const opened = await openVerifiedRegularFile(entry.absolutePath, this.rootReal, entry.name, {
      dev: entry.dev,
      ino: entry.ino,
      size: entry.size,
      mtimeMs: entry.mtimeMs,
    });
    const handle = opened.handle;
    const method = entry.compress === 'store' ? 0 : 8;
    const flags = UTF8_FLAG | DATA_DESCRIPTOR_FLAG;
    const { time, date } = dosDateTime(entry.mtime);
    const state = { crc: 0xffffffff, bytes: 0 };
    const compressedCounter = { bytes: 0 };
    try {
      const header = this.localHeader(
        validated.name,
        validated.nameBytes,
        flags,
        method,
        time,
        date,
        0,
        0,
        0,
      );
      await this.sink.write(header);
      await this.sink.write(validated.nameBytes);

      const readStream = createReadStream(entry.absolutePath, {
        fd: handle.fd,
        autoClose: false,
        start: 0,
        end: entry.size - 1,
        highWaterMark: READ_CHUNK_SIZE,
      });
      const crcTransform = new Transform({
        transform: (chunk: Buffer, _encoding, callback) => {
          try {
            state.bytes += chunk.length;
            if (state.bytes >= this.limits.maxEntryBytes) {
              callback(new Error(`备份文件超过 ZIP32 单文件大小上限：${entry.name}`));
              return;
            }
            state.crc = crc32Update(state.crc, chunk);
            callback(null, chunk);
          } catch (error: unknown) {
            callback(error instanceof Error ? error : new Error(String(error)));
          }
        },
      });
      const entrySink = new Writable({
        write: (chunk: Buffer, _encoding, callback) => {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          compressedCounter.bytes += buffer.length;
          if (compressedCounter.bytes >= this.limits.maxEntryBytes) {
            callback(new Error(`备份文件压缩后超过 ZIP32 单文件大小上限：${entry.name}`));
            return;
          }
          this.sink.write(buffer).then(
            () => callback(),
            (error: unknown) => callback(error instanceof Error ? error : new Error(String(error))),
          );
        },
      });

      if (method === 8) {
        await pipeline(readStream, crcTransform, createDeflateRaw({ level: 6 }), entrySink);
      } else {
        await pipeline(readStream, crcTransform, entrySink);
      }

      if (state.bytes !== entry.size) {
        throw new Error(`读取备份文件不完整：${entry.name}`);
      }
      const afterStat = await handle.stat();
      if (afterStat.size !== entry.size || afterStat.mtimeMs !== entry.mtimeMs) {
        throw new Error(`备份期间文件发生变化：${entry.name}，请暂停正在运行的任务后重试`);
      }
      const checksum = crc32Final(state.crc);
      const descriptor = Buffer.alloc(16);
      descriptor.writeUInt32LE(0x08074b50, 0);
      descriptor.writeUInt32LE(checksum, 4);
      descriptor.writeUInt32LE(compressedCounter.bytes, 8);
      descriptor.writeUInt32LE(state.bytes, 12);
      await this.sink.write(descriptor);
      this.records.push({
        name: validated.name,
        nameBytes: validated.nameBytes,
        flags,
        method,
        dosTime: time,
        dosDate: date,
        crc: checksum,
        compressedSize: compressedCounter.bytes,
        uncompressedSize: state.bytes,
        localOffset,
        externalAttrs: ((entry.attrMode << 16) | 0) >>> 0,
      });
    } catch (error: unknown) {
      if (error instanceof Error && /ZIP32|备份期间|读取备份/u.test(error.message)) throw error;
      throw new Error(`读取备份文件失败：${entry.name}（${errorMessage(error)}）`);
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  async finalize(): Promise<{ bytesWritten: number; entryNames: string[] }> {
    if (this.finalized) throw new Error('备份归档已经结束');
    this.finalized = true;
    if (this.records.length > this.limits.maxEntries || this.records.length > ZIP32_MAX_ENTRIES) {
      throw new Error(
        `备份条目数超过 ZIP32 上限（最多 ${String(this.limits.maxEntries)} 项）`,
      );
    }
    const centralOffset = this.sink.bytesWritten;
    if (centralOffset >= this.limits.maxArchiveBytes || centralOffset >= ZIP32_LIMIT) {
      throw new Error('备份中央目录偏移超出 ZIP32 上限，已中止并清理临时文件');
    }
    for (const record of this.records) {
      const central = Buffer.alloc(46);
      central.writeUInt32LE(0x02014b50, 0);
      central.writeUInt16LE(0x0314, 4);
      central.writeUInt16LE(20, 6);
      central.writeUInt16LE(record.flags, 8);
      central.writeUInt16LE(record.method, 10);
      central.writeUInt16LE(record.dosTime, 12);
      central.writeUInt16LE(record.dosDate, 14);
      central.writeUInt32LE(record.crc, 16);
      central.writeUInt32LE(record.compressedSize, 20);
      central.writeUInt32LE(record.uncompressedSize, 24);
      central.writeUInt16LE(record.nameBytes.length, 28);
      central.writeUInt16LE(0, 30);
      central.writeUInt16LE(0, 32);
      central.writeUInt16LE(0, 34);
      central.writeUInt16LE(0, 36);
      central.writeUInt32LE(record.externalAttrs >>> 0, 38);
      central.writeUInt32LE(record.localOffset, 42);
      await this.sink.write(central);
      await this.sink.write(record.nameBytes);
    }
    const centralSize = this.sink.bytesWritten - centralOffset;
    if (centralSize >= this.limits.maxArchiveBytes || centralSize >= ZIP32_LIMIT) {
      throw new Error('备份中央目录大小超出 ZIP32 上限，已中止并清理临时文件');
    }
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(this.records.length, 8);
    eocd.writeUInt16LE(this.records.length, 10);
    eocd.writeUInt32LE(centralSize, 12);
    eocd.writeUInt32LE(centralOffset, 16);
    eocd.writeUInt16LE(0, 20);
    await this.sink.write(eocd);
    return { bytesWritten: this.sink.bytesWritten, entryNames: this.entryNames };
  }
}

export interface BackupSaveDialogOptions {
  title: string;
  defaultPath: string;
  buttonLabel?: string;
  filters: Array<{ name: string; extensions: string[] }>;
}

export interface ExportLocalBackupOptions extends CollectBackupEntriesOptions {
  /** Default path shown in the save dialog; defaults to the generated filename. */
  defaultPath?: string;
  showSaveDialog: (
    options: BackupSaveDialogOptions,
  ) => Promise<{ canceled: boolean; filePath?: string }>;
  /** Test/integration hook invoked after the initial snapshot scan and before streaming. */
  afterScan?: () => void | Promise<void>;
}

async function ensureDirectoryExists(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true });
}

/** Resolve an existing path or synthesize the canonical path of a not-yet-created one. */
async function canonicalizePotentialPath(inputPath: string): Promise<string> {
  const absolute = resolve(inputPath);
  const missingSegments: string[] = [];
  let current = absolute;
  for (;;) {
    try {
      const real = await realpath(current);
      return join(real, ...missingSegments.reverse());
    } catch (error: unknown) {
      if (!isErrnoCode(error, 'ENOENT') && !isErrnoCode(error, 'ENOTDIR')) {
        throw error;
      }
      const parent = dirname(current);
      if (parent === current) return absolute;
      missingSegments.push(basename(current));
      current = parent;
    }
  }
}

function snapshotsEqual(a: BackupTreeSnapshot, b: BackupTreeSnapshot): boolean {
  if (a.size !== b.size) return false;
  for (const [key, left] of a) {
    const right = b.get(key);
    if (right === undefined) return false;
    if (
      left.kind !== right.kind ||
      left.dev !== right.dev ||
      left.ino !== right.ino ||
      left.size !== right.size ||
      left.mtimeMs !== right.mtimeMs
    ) {
      return false;
    }
  }
  return true;
}

async function assertBackupSnapshotUnchanged(
  scanned: ScannedBackupEntries,
  options: CollectBackupEntriesOptions,
): Promise<void> {
  let rescanned: ScannedBackupEntries;
  try {
    rescanned = await scanBackupEntries({
      dataDir: options.dataDir,
      ...(options.prefsPath === undefined ? {} : { prefsPath: options.prefsPath }),
      ...(options.limits === undefined ? {} : { limits: options.limits }),
    });
  } catch {
    throw new Error(BACKUP_CONSISTENCY_ERROR);
  }
  if (!snapshotsEqual(scanned.snapshot, rescanned.snapshot)) {
    throw new Error(BACKUP_CONSISTENCY_ERROR);
  }
}

async function fsyncDirectoryBestEffort(directory: string): Promise<void> {
  if (process.platform === 'win32') return;
  let handle: FileHandle | undefined;
  try {
    handle = await open(directory, fsConstants.O_RDONLY);
    await handle.sync();
  } catch {
    // Directory metadata sync is best-effort; data file was already fsynced.
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function openExclusiveTempFile(
  directory: string,
  targetBaseName: string,
): Promise<{ handle: FileHandle; path: string }> {
  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    (fsConstants.O_NOFOLLOW ?? 0);
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const candidate = join(
      directory,
      `.${targetBaseName}.${String(process.pid)}.${randomBytes(8).toString('hex')}.tmp`,
    );
    let handle: FileHandle | undefined;
    try {
      handle = await open(candidate, flags, BACKUP_ZIP_MODE);
      if (process.platform !== 'win32') {
        await handle.chmod(BACKUP_ZIP_MODE);
      }
      return { handle, path: candidate };
    } catch (error: unknown) {
      await handle?.close().catch(() => undefined);
      if (handle !== undefined) await unlink(candidate).catch(() => undefined);
      if (isErrnoCode(error, 'EEXIST') && attempt < 5) continue;
      throw new Error(`创建备份临时文件失败：${errorMessage(error)}`);
    }
  }
  throw new Error('创建备份临时文件失败：重试次数耗尽');
}

/** Prompt for a destination, stream the archive to a private temp file, then atomically replace. */
export async function exportLocalBackup(
  options: ExportLocalBackupOptions,
): Promise<DesktopBackupResult> {
  const now = options.now ?? new Date();
  const defaultPath = options.defaultPath ?? defaultBackupFileName(now);
  let destination;
  try {
    destination = await options.showSaveDialog({
      title: '导出本地备份',
      defaultPath,
      buttonLabel: '保存备份',
      filters: [{ name: 'ZIP 压缩包', extensions: ['zip'] }],
    });
  } catch (error: unknown) {
    return { ok: false, error: `打开保存对话框失败：${errorMessage(error)}` };
  }
  if (destination.canceled || destination.filePath === undefined || destination.filePath === '') {
    return { ok: false, cancelled: true };
  }

  let tempPath: string | undefined;
  let tempHandle: FileHandle | undefined;
  try {
    const dataDir = resolve(options.dataDir);
    const { real: rootReal } = await resolveDataRoot(dataDir);
    const targetPath = resolve(destination.filePath);
    const parentDir = dirname(targetPath);
    const targetBaseName = basename(targetPath);

    // Check overlap and existing symlinks BEFORE creating any missing parent directories.
    try {
      const existingTarget = await lstat(targetPath);
      if (existingTarget.isSymbolicLink()) {
        return { ok: false, error: '拒绝覆盖：备份目标路径是符号链接，请选择普通文件位置' };
      }
      if (!existingTarget.isFile()) {
        return { ok: false, error: '拒绝覆盖：备份目标路径不是普通文件' };
      }
    } catch (error: unknown) {
      if (!isErrnoCode(error, 'ENOENT') && !isErrnoCode(error, 'ENOTDIR')) {
        throw error;
      }
    }
    const canonicalBeforeCreate = await canonicalizePotentialPath(targetPath);
    if (
      isPathInsideOrEqual(rootReal, targetPath) ||
      isPathInsideOrEqual(rootReal, canonicalBeforeCreate) ||
      isPathInsideOrEqual(dataDir, targetPath) ||
      isPathInsideOrEqual(dataDir, canonicalBeforeCreate)
    ) {
      return {
        ok: false,
        error: '拒绝覆盖：备份目标路径不能位于 SecondLoop 活动数据目录内，请选择其他位置',
      };
    }
    await ensureDirectoryExists(parentDir);
    const parentReal = await realpath(parentDir);
    const canonicalTarget = join(parentReal, targetBaseName);
    if (isPathInsideOrEqual(rootReal, canonicalTarget)) {
      return {
        ok: false,
        error: '拒绝覆盖：备份目标路径不能位于 SecondLoop 活动数据目录内，请选择其他位置',
      };
    }
    try {
      const existing = await lstat(canonicalTarget);
      if (existing.isSymbolicLink()) {
        return { ok: false, error: '拒绝覆盖：备份目标路径是符号链接，请选择普通文件位置' };
      }
      if (!existing.isFile()) {
        return { ok: false, error: '拒绝覆盖：备份目标路径不是普通文件' };
      }
    } catch (error: unknown) {
      if (!isErrnoCode(error, 'ENOENT')) {
        throw error;
      }
    }

    const scanOptions: CollectBackupEntriesOptions = {
      dataDir,
      ...(options.prefsPath === undefined ? {} : { prefsPath: options.prefsPath }),
      now,
      ...(options.limits === undefined ? {} : { limits: options.limits }),
    };
    const scanned = await scanBackupEntries(scanOptions);
    await options.afterScan?.();

    const created = await openExclusiveTempFile(parentReal, targetBaseName);
    tempPath = created.path;
    tempHandle = created.handle;
    const sink = new FileHandleZipSink(tempHandle, scanned.limits.maxArchiveBytes);
    const writer = new StreamingZipWriter(sink, scanned.rootReal, scanned.limits);
    for (const entry of scanned.entries) {
      if (entry.type === 'directory') {
        await writer.addDirectory(entry.name, entry.mtime);
      } else {
        try {
          await writer.addFileEntry(entry);
        } catch (error: unknown) {
          // A source file deleted/changed between scan and streaming is a consistency failure,
          // not a generic read error; report the caller-actionable retry message.
          try {
            await assertBackupSnapshotUnchanged(scanned, scanOptions);
          } catch {
            throw new Error(BACKUP_CONSISTENCY_ERROR);
          }
          throw error;
        }
      }
    }
    await writer.addBuffer(BACKUP_README_ENTRY, Buffer.from(buildBackupReadme(now), 'utf8'), {
      mtime: now,
      compress: 'auto',
      attrMode: FILE_ATTR_MODE,
    });
    const finished = await writer.finalize();
    await tempHandle.sync();
    const tempStat = await tempHandle.stat();
    if (tempStat.size !== finished.bytesWritten) {
      throw new Error(
        `备份文件写入校验失败：预期 ${String(finished.bytesWritten)} 字节，实际 ${String(tempStat.size)} 字节`,
      );
    }
    await tempHandle.close();
    tempHandle = undefined;
    await assertBackupSnapshotUnchanged(scanned, scanOptions);

    try {
      const preRenameStat = await lstat(canonicalTarget);
      if (preRenameStat.isSymbolicLink()) {
        throw new Error('拒绝覆盖：备份目标路径在写入期间被替换为符号链接');
      }
      if (!preRenameStat.isFile()) {
        throw new Error('拒绝覆盖：备份目标路径在写入期间被替换为非普通文件');
      }
    } catch (error: unknown) {
      if (!isErrnoCode(error, 'ENOENT')) throw error;
    }

    await rename(tempPath, canonicalTarget);
    tempPath = undefined;
    // The temp file was already fsynced and chmod-ed to 0600 before the atomic rename. Anything
    // after this point is best-effort metadata flushing so a completed rename is never reported
    // as a failed export.
    if (process.platform !== 'win32') {
      await chmod(canonicalTarget, BACKUP_ZIP_MODE).catch(() => undefined);
    }
    await fsyncDirectoryBestEffort(parentReal);
    let finalBytes = finished.bytesWritten;
    try {
      finalBytes = (await stat(canonicalTarget)).size;
    } catch {
      // fall back to the verified written size
    }
    return {
      ok: true,
      filePath: destination.filePath,
      bytes: finalBytes,
      includedEntries: finished.entryNames,
    };
  } catch (error: unknown) {
    return { ok: false, error: errorMessage(error) };
  } finally {
    if (tempHandle !== undefined) {
      await tempHandle.close().catch(() => undefined);
    }
    if (tempPath !== undefined) {
      await unlink(tempPath).catch(() => undefined);
    }
  }
}

