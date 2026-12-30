import { randomUUID } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSelfhostAuditStore, type SelfhostAuditStore } from '../src/audit-store.js';
import {
  createSelfhostEnvironmentStore,
  type SelfhostEnvironmentStore,
} from '../src/environment-store.js';
import {
  SECRET_BLIND_IMPORT_MAX_FILE_BYTES,
  SECRET_BLIND_IMPORT_MAX_VALUE_BYTES,
  SecretBlindImportError,
  createSecretPlaceholders,
  importSecretFromClipboardText,
  importSecretValue,
  importSecretsFromFile,
  isForbiddenSecretImportPath,
  parseEnvContent,
  parseSecretJson,
  readSecretImportFile,
} from '../src/secret-blind-import.js';
import { createSelfhostSecretVault, type SelfhostSecretVault } from '../src/secret-vault.js';
import { createTestDatabase, type TestDatabase } from './support/db.js';

let database: TestDatabase;
let vault: SelfhostSecretVault;
let audit: SelfhostAuditStore;
let tempRoot: string;

beforeAll(async () => {
  database = await createTestDatabase();
  vault = createSelfhostSecretVault({ db: database.db, rootSecret: 'test-root-secret' });
  audit = createSelfhostAuditStore({ db: database.db });
  tempRoot = mkdtempSync(join(tmpdir(), 'blind-import-'));
});

afterAll(async () => {
  await database.close();
  rmSync(tempRoot, { recursive: true, force: true });
});

function storeFor(): SelfhostEnvironmentStore {
  return createSelfhostEnvironmentStore({
    db: database.db,
    workspaceId: `ws-blind-${randomUUID()}`,
    ownerActorId: 'operator',
    vault,
    audit,
  });
}

function writeTemp(name: string, content: string | Buffer): string {
  const dir = mkdtempSync(join(tempRoot, 'case-'));
  const filePath = join(dir, name);
  writeFileSync(filePath, content);
  return filePath;
}

function expectRedactedError(
  fn: () => unknown,
  expected: { code: string; targetKey?: string; lineNumber?: number },
  forbiddenRaw?: string,
): SecretBlindImportError {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(SecretBlindImportError);
  const error = caught as SecretBlindImportError;
  expect(error.code).toBe(expected.code);
  expect(error.statusCode).toBeGreaterThanOrEqual(400);
  if (expected.targetKey !== undefined) expect(error.targetKey).toBe(expected.targetKey);
  if (expected.lineNumber !== undefined) expect(error.lineNumber).toBe(expected.lineNumber);
  if (forbiddenRaw !== undefined) {
    expect(error.message).not.toContain(forbiddenRaw);
    expect(JSON.stringify(error)).not.toContain(forbiddenRaw);
    expect(JSON.stringify(error.toJSON())).not.toContain(forbiddenRaw);
  }
  return error;
}

describe('parseEnvContent parser edge cases', () => {
  it('handles BOM, CRLF, comments, export prefixes and quote styles', () => {
    const raw =
      '\uFEFF# leading comment\r\n' +
      'PLAIN_KEY=plain value  \r\n' +
      'export EXPORTED_KEY=exported-value\r\n' +
      "SINGLE_KEY='  keep inner spaces  '\r\n" +
      'DOUBLE_KEY="line1\\nline2\\ttabbed\\"quote"\r\n' +
      'MULTI_KEY="first line\r\nsecond line"\r\n' +
      'INLINE_COMMENT=value#notcomment # trailing comment\r\n';
    const entries = parseEnvContent(raw);
    const map = new Map(entries.map((entry) => [entry.key, entry.value]));
    expect(map.get('PLAIN_KEY')).toBe('plain value');
    expect(map.get('EXPORTED_KEY')).toBe('exported-value');
    expect(map.get('SINGLE_KEY')).toBe('  keep inner spaces  ');
    expect(map.get('DOUBLE_KEY')).toBe('line1\nline2\ttabbed"quote');
    expect(map.get('MULTI_KEY')).toBe('first line\nsecond line');
    expect(map.get('INLINE_COMMENT')).toBe('value#notcomment');
  });

  it('supports JSON objects, arrays and wrapped batches', () => {
    const objectEntries = parseSecretJson('\uFEFF{"API_KEY":"s1","OTHER_KEY":"s2"}');
    expect(objectEntries.map((entry) => [entry.key, entry.value])).toEqual([
      ['API_KEY', 's1'],
      ['OTHER_KEY', 's2'],
    ]);
    const arrayEntries = parseSecretJson(
      '[{"targetKey":"A_KEY","value":"a"},{"key":"B_KEY","value":"b"}]',
    );
    expect(arrayEntries.map((entry) => entry.key)).toEqual(['A_KEY', 'B_KEY']);
    const wrapped = parseSecretJson('{"secrets":{"C_KEY":"c","D_KEY":"d"}}');
    expect(wrapped.map((entry) => entry.key)).toEqual(['C_KEY', 'D_KEY']);
  });

  it('rejects malformed lines with redacted structured errors and line numbers', () => {
    const rawSecret = 'malformed-secret-value';
    const error = expectRedactedError(
      () => parseEnvContent(`GOOD_KEY=ok\nTHIS LINE IS NOT VALID ${rawSecret}\n`),
      { code: 'invalid_format', lineNumber: 2 },
      rawSecret,
    );
    expect(error.message).toContain('第 2 行');
    const unclosed = expectRedactedError(
      () => parseEnvContent(`BROKEN_KEY="unclosed ${rawSecret}`),
      { code: 'invalid_format', targetKey: 'BROKEN_KEY', lineNumber: 1 },
      rawSecret,
    );
    expect(unclosed.lineNumber).toBe(1);
  });

  it('rejects invalid keys, empty values and NUL bytes without echoing values', () => {
    expectRedactedError(() => parseEnvContent('1BAD=value'), {
      code: 'invalid_key',
      lineNumber: 1,
    });
    expectRedactedError(() => parseEnvContent('EMPTY_KEY='), {
      code: 'invalid_value',
      targetKey: 'EMPTY_KEY',
    });
    const raw = 'secret\0tail';
    const error = expectRedactedError(
      () => parseEnvContent(`NUL_KEY="${raw}"`),
      { code: 'null_byte', targetKey: 'NUL_KEY' },
      raw,
    );
    expect(JSON.stringify(error)).not.toContain('secret');
  });

  it('enforces the 32 KiB per-value limit', () => {
    const huge = 'x'.repeat(SECRET_BLIND_IMPORT_MAX_VALUE_BYTES + 1);
    const error = expectRedactedError(() => parseEnvContent(`HUGE_KEY=${huge}`), {
      code: 'value_too_large',
      targetKey: 'HUGE_KEY',
    });
    expect(error.message).not.toContain(huge);
  });
});

describe('path blacklist, symlink and file-size safety', () => {
  it('classifies high-sensitivity paths without touching the filesystem', () => {
    const dataDir = join(tempRoot, 'data');
    expect(isForbiddenSecretImportPath(join(dataDir, 'secret.key'), { dataDir })).toBe(true);
    expect(isForbiddenSecretImportPath(join(dataDir, 'database', 'x.json'), { dataDir })).toBe(true);
    expect(isForbiddenSecretImportPath(join(dataDir, 'logs', 'app.log'), { dataDir })).toBe(true);
    expect(isForbiddenSecretImportPath(join(dataDir, 'storage', 'blob'), { dataDir })).toBe(true);
    expect(isForbiddenSecretImportPath(join(dataDir, 'backup-2026.zip'), { dataDir })).toBe(true);
    expect(isForbiddenSecretImportPath('/repo/.secondloop/dev/secret.env')).toBe(true);
    expect(isForbiddenSecretImportPath(join(homedir(), '.ssh', 'id_rsa'))).toBe(true);
    expect(isForbiddenSecretImportPath(join(homedir(), '.aws', 'credentials'))).toBe(true);
    expect(isForbiddenSecretImportPath('/etc/passwd')).toBe(true);
    expect(isForbiddenSecretImportPath('C:\\Windows\\System32\\config\\SAM')).toBe(true);
    expect(isForbiddenSecretImportPath(join(tempRoot, 'allowed.env'), { dataDir })).toBe(false);
  });

  it('rejects symlinks and non-regular files before reading', () => {
    const target = writeTemp('real.env', 'SAFE_KEY=ok');
    const linkDir = mkdtempSync(join(tempRoot, 'links-'));
    const link = join(linkDir, 'link.env');
    symlinkSync(target, link);
    expectRedactedError(() => readSecretImportFile({ filePath: link }), {
      code: 'symlink_forbidden',
    });
    const directory = mkdtempSync(join(tempRoot, 'dir-'));
    expectRedactedError(() => readSecretImportFile({ filePath: directory }), {
      code: 'not_regular_file',
    });
  });

  it('rejects files over 1 MiB and missing files', () => {
    const big = writeTemp('big.env', 'A_KEY=' + 'x'.repeat(SECRET_BLIND_IMPORT_MAX_FILE_BYTES));
    expectRedactedError(() => readSecretImportFile({ filePath: big }), {
      code: 'file_too_large',
    });
    expectRedactedError(() => readSecretImportFile({ filePath: join(tempRoot, 'missing.env') }), {
      code: 'file_not_found',
    });
  });

  it('imports a valid .env file with mapping and never returns plaintext', async () => {
    const filePath = writeTemp('mapped.env', 'SOURCE_KEY=file-secret-value\nOTHER_KEY=other\n');
    const store = storeFor();
    const results = await importSecretsFromFile({
      environment: store,
      filePath,
      mapping: { SOURCE_KEY: 'TARGET_KEY' },
      actorType: 'agent',
      actorId: 'migration-channel',
    });
    expect(results).toEqual([{ targetKey: 'TARGET_KEY', kind: 'secret', status: 'ready', filled: true }]);
    expect(JSON.stringify(results)).not.toContain('file-secret-value');
    const meta = await store.describe('TARGET_KEY');
    expect(meta?.kind).toBe('secret');
    expect(meta?.filled).toBe(true);
    expect(JSON.stringify(meta)).not.toContain('file-secret-value');
  });
});

describe('secret write rules — overwrite CAS, placeholders and zero echo', () => {
  it('writes one value with zero plaintext and refuses overwrite unless explicitly allowed with expectedVersion', async () => {
    const store = storeFor();
    const secret = `sk-blind-${randomUUID()}`;
    const result = await importSecretValue({
      environment: store,
      targetKey: 'BLIND_API_KEY',
      value: secret,
    });
    expect(result).toEqual({
      targetKey: 'BLIND_API_KEY',
      kind: 'secret',
      status: 'ready',
      filled: true,
    });
    expect(JSON.stringify(result)).not.toContain(secret);

    const first = await store.describe('BLIND_API_KEY');
    expect(first?.version).toBe(1);

    await expect(
      importSecretValue({
        environment: store,
        targetKey: 'BLIND_API_KEY',
        value: 'new-secret',
      }),
    ).rejects.toMatchObject({ code: 'secret_already_filled', statusCode: 409 });

    await expect(
      importSecretValue({
        environment: store,
        targetKey: 'BLIND_API_KEY',
        value: 'new-secret',
        allowOverwrite: true,
      }),
    ).rejects.toMatchObject({ code: 'expected_version_required' });

    await expect(
      importSecretValue({
        environment: store,
        targetKey: 'BLIND_API_KEY',
        value: 'new-secret',
        allowOverwrite: true,
        expectedVersion: 99,
      }),
    ).rejects.toMatchObject({ code: 'version_conflict', statusCode: 409 });

    const updated = await importSecretValue({
      environment: store,
      targetKey: 'BLIND_API_KEY',
      value: 'new-secret',
      allowOverwrite: true,
      expectedVersion: 1,
    });
    expect(updated.filled).toBe(true);
    const second = await store.describe('BLIND_API_KEY');
    expect(second?.version).toBe(2);
    // The new value is stored and never returned by describe/import.
    expect(JSON.stringify(second)).not.toContain('new-secret');
  });

  it('creates pending placeholders without overwriting existing variables and allows filling them', async () => {
    const store = storeFor();
    const created = await createSecretPlaceholders({
      environment: store,
      keys: ['PLACEHOLDER_KEY', 'OTHER_PLACEHOLDER'],
    });
    expect(created).toEqual([
      { targetKey: 'PLACEHOLDER_KEY', kind: 'secret', status: 'pending', filled: false },
      { targetKey: 'OTHER_PLACEHOLDER', kind: 'secret', status: 'pending', filled: false },
    ]);
    const filled = await importSecretValue({
      environment: store,
      targetKey: 'PLACEHOLDER_KEY',
      value: 'fill-value',
    });
    expect(filled.filled).toBe(true);
    const again = await createSecretPlaceholders({
      environment: store,
      keys: ['PLACEHOLDER_KEY'],
    });
    expect(again[0]).toMatchObject({ status: 'ready', filled: true });
    // Plain existing variable conflicts.
    await store.put({
      key: 'PLAIN_EXISTING',
      kind: 'plain',
      value: 'plain',
      source: { type: 'user', actorId: 'operator' },
    });
    await expect(
      importSecretValue({
        environment: store,
        targetKey: 'PLAIN_EXISTING',
        value: 'secret',
      }),
    ).rejects.toMatchObject({ code: 'kind_conflict' });
  });

  it('provides a clipboard helper with the same zero-echo rules and clipboard flag', async () => {
    const store = storeFor();
    const secret = `clip-secret-${randomUUID()}`;
    const result = await importSecretFromClipboardText({
      environment: store,
      targetKey: 'CLIP_KEY',
      value: secret,
    });
    expect(result).toEqual({
      targetKey: 'CLIP_KEY',
      kind: 'secret',
      status: 'ready',
      filled: true,
      clipboardStillContainsSecret: true,
    });
    expect(JSON.stringify(result)).not.toContain(secret);
    await expect(
      importSecretFromClipboardText({
        environment: store,
        targetKey: 'CLIP_KEY',
        value: 'another',
      }),
    ).rejects.toMatchObject({ code: 'secret_already_filled' });
  });
});
