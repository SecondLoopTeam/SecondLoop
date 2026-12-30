import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import {
  BACKUP_CONSISTENCY_ERROR,
  BACKUP_README_ENTRY,
  type BackupSaveDialogOptions,
  buildBackupReadme,
  crc32,
  defaultBackupFileName,
  exportLocalBackup,
  shouldExcludeFromBackup,
} from './backup.js';

interface ParsedZipEntry {
  name: string;
  flags: number;
  method: number;
  crc: number;
  compressedSize: number;
  uncompressedSize: number;
  externalAttrs: number;
  data: Buffer;
  localHeaderOffset: number;
}

interface ParsedZip {
  entries: Map<string, ParsedZipEntry>;
  order: string[];
  centralDirectoryOffset: number;
  centralDirectorySize: number;
  eocdOffset: number;
}

function parseZip(buffer: Buffer): ParsedZip {
  let eocdOffset = -1;
  for (let i = buffer.length - 22; i >= 0; i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error('EOCD not found');
  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  const centralDirectorySize = buffer.readUInt32LE(eocdOffset + 12);
  const centralDirectoryOffset = buffer.readUInt32LE(eocdOffset + 16);
  const entries = new Map<string, ParsedZipEntry>();
  const order: string[] = [];
  let cursor = centralDirectoryOffset;
  for (let index = 0; index < totalEntries; index += 1) {
    if (buffer.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error(`central header signature missing at ${cursor}`);
    }
    const flags = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    const crc = buffer.readUInt32LE(cursor + 16);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const externalAttrs = buffer.readUInt32LE(cursor + 38);
    const localHeaderOffset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8');
    cursor += 46 + nameLength + extraLength + commentLength;

    if (buffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`local header signature missing for ${name}`);
    }
    const localFlags = buffer.readUInt16LE(localHeaderOffset + 6);
    const localMethod = buffer.readUInt16LE(localHeaderOffset + 8);
    const localCrc = buffer.readUInt32LE(localHeaderOffset + 14);
    const localCompressedSize = buffer.readUInt32LE(localHeaderOffset + 18);
    const localUncompressedSize = buffer.readUInt32LE(localHeaderOffset + 22);
    const localNameLength = buffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localHeaderOffset + 28);
    const localName = buffer
      .subarray(
        localHeaderOffset + 30,
        localHeaderOffset + 30 + localNameLength,
      )
      .toString('utf8');
    if (localName !== name || localFlags !== flags || localMethod !== method) {
      throw new Error(`central/local mismatch for ${name}`);
    }
    const dataStart = localHeaderOffset + 30 + localNameLength + localExtraLength;
    const compressed = buffer.subarray(dataStart, dataStart + compressedSize);
    if ((flags & 0x0008) !== 0) {
      // Streaming entries carry a data descriptor and zero sizes in the local header.
      if (localCrc !== 0 || localCompressedSize !== 0 || localUncompressedSize !== 0) {
        throw new Error(`expected zero local fields for descriptor entry ${name}`);
      }
      const descriptorOffset = dataStart + compressedSize;
      if (buffer.readUInt32LE(descriptorOffset) !== 0x08074b50) {
        throw new Error(`data descriptor signature missing for ${name}`);
      }
      if (buffer.readUInt32LE(descriptorOffset + 4) !== crc) {
        throw new Error(`data descriptor CRC mismatch for ${name}`);
      }
      if (buffer.readUInt32LE(descriptorOffset + 8) !== compressedSize) {
        throw new Error(`data descriptor compressed size mismatch for ${name}`);
      }
      if (buffer.readUInt32LE(descriptorOffset + 12) !== uncompressedSize) {
        throw new Error(`data descriptor uncompressed size mismatch for ${name}`);
      }
    } else if (
      localCrc !== crc ||
      localCompressedSize !== compressedSize ||
      localUncompressedSize !== uncompressedSize
    ) {
      throw new Error(`local/central metadata mismatch for ${name}`);
    }
    const data = method === 8 ? inflateRawSync(compressed) : Buffer.from(compressed);
    if (data.length !== uncompressedSize) {
      throw new Error(`size mismatch for ${name}`);
    }
    if (crc32(data) !== crc) {
      throw new Error(`CRC mismatch for ${name}`);
    }
    entries.set(name, {
      name,
      flags,
      method,
      crc,
      compressedSize,
      uncompressedSize,
      externalAttrs,
      data,
      localHeaderOffset,
    });
    order.push(name);
  }
  return {
    entries,
    order,
    centralDirectoryOffset,
    centralDirectorySize,
    eocdOffset,
  };
}

const dirs: string[] = [];
const canCheckUnixPermissions =
  process.platform !== 'win32' &&
  (typeof process.getuid !== 'function' || process.getuid() !== 0);

function tempDir(prefix = 'secondloop-backup-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function writeFile(root: string, relativePath: string, content: string | Buffer): void {
  const fullPath = join(root, relativePath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content);
}

function fixtureDataDir(): string {
  const dir = tempDir();
  writeFile(dir, 'database/pglite/data.bin', Buffer.from([0, 1, 2, 255, 254]));
  writeFile(dir, 'storage/uploads/hello.txt', 'hello storage');
  writeFile(dir, 'storage/large.bin', Buffer.alloc(150_000, 0x5a));
  writeFile(dir, 'storage/example.part', 'partial download');
  writeFile(dir, 'desktop-prefs.json', '{"autoCheckUpdates":true}\n');
  writeFile(dir, 'secret.key', '0000secretkey\n');
  // Everything below must never enter the backup (strict whitelist + exclusions).
  writeFile(dir, 'skills/demo/SKILL.md', '# demo');
  writeFile(dir, 'logs/desktop.log', 'log');
  writeFile(dir, 'Cache/data_0', 'chromium cache');
  writeFile(dir, 'Cookies', 'chromium cookies');
  writeFile(dir, 'GPUCache/data_1', 'chromium gpu');
  writeFile(dir, 'Local Storage/leveldb/000001.ldb', 'chromium storage');
  writeFile(dir, 'browser/chrome-for-testing/chrome.zip.part', 'downloading');
  writeFile(dir, 'browser/downloads/chrome.zip', 'downloaded');
  writeFile(dir, 'workdirs/job-1/scratch.txt', 'scratch');
  writeFile(dir, 'database/nested/browser/junk.txt', 'nested browser exclusion');
  writeFile(dir, 'storage/workdirs/nested.txt', 'nested workdirs exclusion');
  writeFile(dir, '.locks/session.lock', 'lock');
  writeFile(dir, 'storage/.locks/nested.lock', 'nested lock');
  writeFile(dir, 'database/pglite.lock', 'lock file');
  writeFile(dir, 'storage/upload.tmp', 'temp');
  writeFile(dir, 'nested/deep/.locks/x', 'nested locks dir');
  return dir;
}

async function exportTo(
  dataDir: string,
  target: string,
  extra: Partial<Parameters<typeof exportLocalBackup>[0]> = {},
) {
  const dialogSpy = vi.fn(async (_options: BackupSaveDialogOptions) => ({
    canceled: false,
    filePath: target,
  }));
  const result = await exportLocalBackup({
    dataDir,
    showSaveDialog: dialogSpy,
    ...extra,
  });
  return { result, dialogSpy };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('ZIP helpers and exclusions', () => {
  it('computes standard IEEE CRC-32', () => {
    expect(crc32(Buffer.from('123456789'))).toBe(0xcbf43926);
  });

  it('formats the default filename with local timestamp', () => {
    const name = defaultBackupFileName(new Date(2025, 0, 2, 3, 4, 5));
    expect(name).toMatch(/^[A-Za-z0-9_-]+backup-20250102-030405\.zip$/u);
  });

  it('matches the strict exclusion rules including nested and .part entries', () => {
    expect(shouldExcludeFromBackup('browser', true)).toBe(true);
    expect(shouldExcludeFromBackup('browser/downloads/chrome.zip.part')).toBe(true);
    expect(shouldExcludeFromBackup('workdirs/job/file.txt')).toBe(true);
    expect(shouldExcludeFromBackup('storage/workdirs/nested.txt')).toBe(true);
    expect(shouldExcludeFromBackup('storage/browser/nested.txt')).toBe(true);
    expect(shouldExcludeFromBackup('.locks/session.lock')).toBe(true);
    expect(shouldExcludeFromBackup('storage/.locks/x')).toBe(true);
    expect(shouldExcludeFromBackup('database/pglite.lock')).toBe(true);
    expect(shouldExcludeFromBackup('storage/upload.tmp')).toBe(true);
    expect(shouldExcludeFromBackup('storage/example.part')).toBe(true);
    expect(shouldExcludeFromBackup('database/pglite/data.bin')).toBe(false);
    expect(shouldExcludeFromBackup('storage/uploads/hello.txt')).toBe(false);
    expect(shouldExcludeFromBackup('desktop-prefs.json')).toBe(false);
    expect(shouldExcludeFromBackup('secret.key')).toBe(false);
  });

  it('writes a plain-language README warning about secret.key and .part exclusions', () => {
    const readme = buildBackupReadme(new Date('2025-06-07T08:09:10.000Z'));
    expect(readme).toContain('secret.key');
    expect(readme).toContain('妥善保管');
    expect(readme).toContain('不要上传到公开网盘');
    expect(readme).toContain('如何恢复');
    expect(readme).toContain('*.part');
    expect(readme).toContain('SECONDLOOP_DESKTOP_USER_DATA_DIR');
    expect(readme).toContain('目录一致性快照');
    expect(readme).toContain('退出正在运行的 SecondLoop');
    expect(readme).toContain('绝对静态备份');
  });
});

describe('local backup export', () => {
  it('returns cancelled without writing when the save dialog is dismissed', async () => {
    const dataDir = fixtureDataDir();
    const target = join(tempDir(), 'should-not-exist.zip');
    const dialogSpy = vi.fn(async () => ({ canceled: true }));
    const result = await exportLocalBackup({ dataDir, showSaveDialog: dialogSpy });
    expect(result).toEqual({ ok: false, cancelled: true });
    expect(dialogSpy).toHaveBeenCalledTimes(1);
    expect(existsSync(target)).toBe(false);
  });

  it('streams a real whitelist-only ZIP with atomic replace, secret.key 0600 attrs and 0600 file mode', async () => {
    const dataDir = fixtureDataDir();
    const outputDir = tempDir();
    const target = join(outputDir, 'manual-backup.zip');
    writeFileSync(target, 'old backup content');

    const { result, dialogSpy } = await exportTo(dataDir, target, {
      defaultPath: target,
      now: new Date('2025-07-08T09:10:11.000Z'),
    });

    expect(dialogSpy).toHaveBeenCalledTimes(1);
    const dialogOptions = dialogSpy.mock.calls[0]?.[0];
    expect(dialogOptions?.filters[0]?.extensions).toEqual(['zip']);
    expect(result.ok).toBe(true);
    expect(result.filePath).toBe(target);
    expect(result.cancelled).toBeUndefined();
    expect(result.bytes).toBeGreaterThan(0);
    expect(result.includedEntries).toContain('database/pglite/data.bin');
    expect(result.includedEntries).toContain('storage/uploads/hello.txt');
    expect(result.includedEntries).toContain('desktop-prefs.json');
    expect(result.includedEntries).toContain('secret.key');
    expect(result.includedEntries).toContain(BACKUP_README_ENTRY);

    const onDisk = readFileSync(target);
    expect(onDisk.length).toBe(result.bytes);
    const parsed = parseZip(onDisk);
    const names = [...parsed.entries.keys()];

    for (const expected of [
      'database/',
      'database/pglite/data.bin',
      'storage/',
      'storage/uploads/hello.txt',
      'storage/large.bin',
      'desktop-prefs.json',
      'secret.key',
      BACKUP_README_ENTRY,
    ]) {
      expect(names).toContain(expected);
      expect(result.includedEntries).toContain(expected);
    }
    expect(parsed.entries.get('database/pglite/data.bin')?.data).toEqual(
      Buffer.from([0, 1, 2, 255, 254]),
    );
    expect(parsed.entries.get('storage/uploads/hello.txt')?.data.toString('utf8')).toBe(
      'hello storage',
    );
    expect(parsed.entries.get('storage/large.bin')?.data.length).toBe(150_000);
    expect(parsed.entries.get('storage/large.bin')?.data.every((byte) => byte === 0x5a)).toBe(true);
    expect(parsed.entries.get('desktop-prefs.json')?.data.toString('utf8')).toBe(
      '{"autoCheckUpdates":true}\n',
    );
    expect(parsed.entries.get('secret.key')?.data.toString('utf8')).toBe('0000secretkey\n');

    const allNames = names.join('\n');
    for (const excluded of [
      'storage/example.part',
      'browser/',
      'workdirs/',
      'skills/',
      'logs/',
      'Cache/',
      'Cookies',
      'GPUCache/',
      'Local Storage/',
      '.locks',
      '.lock',
      '.tmp',
      'nested/browser',
      'storage/workdirs',
    ]) {
      expect(allNames, `excluded: ${excluded}`).not.toContain(excluded);
    }
    for (const name of names.filter((entry) => !entry.endsWith('/'))) {
      expect(
        name === 'secret.key' ||
          name === 'desktop-prefs.json' ||
          name === BACKUP_README_ENTRY ||
          name.startsWith('database/') ||
          name.startsWith('storage/'),
        name,
      ).toBe(true);
    }

    expect((parsed.entries.get('secret.key')?.externalAttrs ?? 0) >>> 16).toBe(0o100600);
    expect((parsed.entries.get('storage/uploads/hello.txt')?.externalAttrs ?? 0) >>> 16).toBe(
      0o100644,
    );
    expect((parsed.entries.get('database/')?.externalAttrs ?? 0) >>> 16).toBe(0o040755);
    if (canCheckUnixPermissions) {
      expect(statSync(target).mode & 0o777).toBe(0o600);
    }
    // No temp files left behind.
    expect(readdirSync(outputDir)).toEqual([basename(target)]);
    // The README is stored uncompressed at root and carries the security warning.
    const readme = parsed.entries.get(BACKUP_README_ENTRY)?.data.toString('utf8') ?? '';
    expect(readme).toContain('妥善保管');
    expect(readme).toContain('如何恢复');
  });

  it('rejects missing required secret.key and preserves an existing target untouched', async () => {
    const dataDir = fixtureDataDir();
    rmSync(join(dataDir, 'secret.key'));
    const outputDir = tempDir();
    const target = join(outputDir, 'existing.zip');
    writeFileSync(target, 'old backup must survive');

    const { result } = await exportTo(dataDir, target);

    expect(result.ok).toBe(false);
    expect(result.error).toContain('secret.key');
    expect(readFileSync(target, 'utf8')).toBe('old backup must survive');
    expect(readdirSync(outputDir)).toEqual(['existing.zip']);
  });

  it('rejects missing required database directory and preserves an existing target', async () => {
    const dataDir = fixtureDataDir();
    rmSync(join(dataDir, 'database'), { recursive: true, force: true });
    const outputDir = tempDir();
    const target = join(outputDir, 'existing.zip');
    writeFileSync(target, 'old backup must survive');

    const { result } = await exportTo(dataDir, target);

    expect(result.ok).toBe(false);
    expect(result.error).toContain('database');
    expect(readFileSync(target, 'utf8')).toBe('old backup must survive');
    expect(readdirSync(outputDir)).toEqual(['existing.zip']);
  });

  it('fails instead of silently skipping unreadable existing files and preserves old target', async (ctx) => {
    if (process.platform === 'win32' || (typeof process.getuid === 'function' && process.getuid() === 0)) {
      ctx.skip();
      return;
    }
    const dataDir = fixtureDataDir();
    chmodSync(join(dataDir, 'storage/uploads/hello.txt'), 0o000);
    const outputDir = tempDir();
    const target = join(outputDir, 'existing.zip');
    writeFileSync(target, 'old backup must survive');

    try {
      const { result } = await exportTo(dataDir, target);
      expect(result.ok).toBe(false);
      expect(result.error).toMatch(/读取备份文件失败|storage\/uploads\/hello\.txt/u);
      expect(readFileSync(target, 'utf8')).toBe('old backup must survive');
      expect(readdirSync(outputDir)).toEqual(['existing.zip']);
    } finally {
      chmodSync(join(dataDir, 'storage/uploads/hello.txt'), 0o644);
    }
  });

  it('rejects target paths overlapping the active data directory without creating parents', async () => {
    const dataDir = fixtureDataDir();
    const target = join(dataDir, 'backup.zip');

    const { result } = await exportTo(dataDir, target);

    expect(result.ok).toBe(false);
    expect(result.error).toContain('活动数据目录');
    expect(existsSync(target)).toBe(false);
    expect(
      readFileSync(join(dataDir, 'secret.key'), 'utf8'),
    ).toBe('0000secretkey\n');

    const nestedTarget = join(dataDir, 'not-created', 'backup.zip');
    const nested = await exportTo(dataDir, nestedTarget);
    expect(nested.result.ok).toBe(false);
    expect(nested.result.error).toContain('活动数据目录');
    expect(existsSync(join(dataDir, 'not-created'))).toBe(false);
  });

  it('rejects symlink targets without following or modifying the link target', async (ctx) => {
    if (process.platform === 'win32') {
      ctx.skip();
      return;
    }
    const dataDir = fixtureDataDir();
    const outputDir = tempDir();
    const victim = join(outputDir, 'victim.txt');
    writeFileSync(victim, 'victim unchanged');
    const target = join(outputDir, 'link.zip');
    symlinkSync(victim, target);

    const { result } = await exportTo(dataDir, target);

    expect(result.ok).toBe(false);
    expect(result.error).toContain('符号链接');
    expect(readFileSync(victim, 'utf8')).toBe('victim unchanged');
    expect(lstatSync(target).isSymbolicLink()).toBe(true);
    expect(readdirSync(outputDir).sort()).toEqual(['link.zip', 'victim.txt']);
  });

  it('rejects parent and child symlinks inside the data directory without leaking contents', async (ctx) => {
    if (process.platform === 'win32') {
      ctx.skip();
      return;
    }
    const externalDir = tempDir();
    writeFileSync(join(externalDir, 'outside.txt'), 'outside secret');
    const parentLinkDataDir = tempDir();
    symlinkSync(externalDir, join(parentLinkDataDir, 'database'));
    writeFileSync(join(parentLinkDataDir, 'secret.key'), 'key');
    const outputDir = tempDir();
    const parentTarget = join(outputDir, 'parent.zip');
    const parentResult = await exportLocalBackup({
      dataDir: parentLinkDataDir,
      showSaveDialog: async () => ({ canceled: false, filePath: parentTarget }),
    });
    expect(parentResult.ok).toBe(false);
    expect(parentResult.error).toMatch(/符号链接|链接跳转/u);
    expect(existsSync(parentTarget)).toBe(false);

    const childLinkDataDir = tempDir();
    writeFile(childLinkDataDir, 'database/x', 'db');
    writeFile(childLinkDataDir, 'secret.key', 'key');
    mkdirSync(join(childLinkDataDir, 'storage'), { recursive: true });
    symlinkSync(join(externalDir, 'outside.txt'), join(childLinkDataDir, 'storage/leak.txt'));
    const childTarget = join(outputDir, 'child.zip');
    const childResult = await exportLocalBackup({
      dataDir: childLinkDataDir,
      showSaveDialog: async () => ({ canceled: false, filePath: childTarget }),
    });
    expect(childResult.ok).toBe(false);
    expect(childResult.error).toMatch(/符号链接|链接跳转/u);
    expect(existsSync(childTarget)).toBe(false);
  });

  it('rejects ZIP32 limit overflow with clear Chinese error and cleans temp files', async () => {
    const dataDir = fixtureDataDir();
    const outputDir = tempDir();
    const target = join(outputDir, 'limited.zip');
    writeFileSync(target, 'old backup must survive');

    const preflight = await exportTo(dataDir, target, {
      limits: { maxEntryBytes: 4 },
    });
    expect(preflight.result.ok).toBe(false);
    expect(preflight.result.error).toContain('ZIP32');
    expect(preflight.result.error).toContain('单文件');
    expect(readFileSync(target, 'utf8')).toBe('old backup must survive');
    expect(readdirSync(outputDir)).toEqual(['limited.zip']);

    // Fails after the private temp file has been created and partially written.
    const midWrite = await exportTo(dataDir, target, {
      limits: { maxArchiveBytes: 100 },
    });
    expect(midWrite.result.ok).toBe(false);
    expect(midWrite.result.error).toContain('ZIP32');
    expect(readFileSync(target, 'utf8')).toBe('old backup must survive');
    expect(readdirSync(outputDir)).toEqual(['limited.zip']);
  });

  it('rejects files added after the snapshot scan and preserves the existing backup', async () => {
    for (const relativePath of ['database/new-db/article.db', 'storage/new-upload/photo.bin']) {
      const dataDir = fixtureDataDir();
      const outputDir = tempDir();
      const target = join(outputDir, 'existing.zip');
      writeFileSync(target, 'old backup must survive');

      const { result } = await exportTo(dataDir, target, {
        afterScan: () => {
          writeFile(dataDir, relativePath, 'new data after snapshot');
        },
      });

      expect(result).toEqual({ ok: false, error: BACKUP_CONSISTENCY_ERROR });
      expect(readFileSync(target, 'utf8')).toBe('old backup must survive');
      expect(readdirSync(outputDir)).toEqual(['existing.zip']);
    }
  });

  it('rejects removed files after the snapshot scan and preserves the existing backup', async () => {
    const dataDir = fixtureDataDir();
    const outputDir = tempDir();
    const target = join(outputDir, 'existing.zip');
    writeFileSync(target, 'old backup must survive');

    const { result } = await exportTo(dataDir, target, {
      afterScan: () => {
        rmSync(join(dataDir, 'database/pglite/data.bin'));
      },
    });

    expect(result).toEqual({ ok: false, error: BACKUP_CONSISTENCY_ERROR });
    expect(readFileSync(target, 'utf8')).toBe('old backup must survive');
    expect(readdirSync(outputDir)).toEqual(['existing.zip']);
  });

  it('rejects oversized entry names and entry counts at scan time', async () => {
    const dataDir = fixtureDataDir();
    const outputDir = tempDir();
    const target = join(outputDir, 'limited.zip');

    const tooLong = await exportTo(dataDir, target, {
      limits: { maxNameBytes: 5 },
    });
    expect(tooLong.result.ok).toBe(false);
    expect(tooLong.result.error).toContain('ZIP32');
    expect(tooLong.result.error).toContain('文件名过长');

    const tooMany = await exportTo(dataDir, target, {
      limits: { maxEntries: 3 },
    });
    expect(tooMany.result.ok).toBe(false);
    expect(tooMany.result.error).toContain('ZIP32');
    expect(tooMany.result.error).toContain('条目数');
    expect(existsSync(target)).toBe(false);
  });
});
