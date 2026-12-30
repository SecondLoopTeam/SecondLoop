import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, resolve } from 'node:path';
import { assertBusinessEnvKey, type EnvironmentStorePort } from '@secondloop/core';
import { EnvironmentVersionConflictError } from './environment-store.js';

/**
 * Blind secret import for the local migration channel (Issue #204).
 *
 * The parser understands the two shapes an operator is likely to point at: a `.env` file
 * (quoted / multiline / `export` / CRLF / BOM) and a JSON object or array of key/value pairs.
 * Values are read only inside this module and written straight into the environment store's
 * vault; every return value and every error is value-free.
 *
 * Path handling is fail-closed: high-sensitivity locations (SecondLoop's own data directory,
 * `.secondloop/`, `~/.ssh`, `~/.aws`, `/etc`, Windows `System32`), symlinks and non-regular
 * files are rejected before any bytes are read. A single file is capped at 1 MiB and a single
 * secret value at 32 KiB, with NUL bytes forbidden.
 */

export const SECRET_BLIND_IMPORT_MAX_FILE_BYTES = 1024 * 1024;
export const SECRET_BLIND_IMPORT_MAX_VALUE_BYTES = 32 * 1024;
export const SECRET_BLIND_IMPORT_MAX_KEY_LENGTH = 128;

const KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u;

export type SecretBlindImportErrorCode =
  | 'invalid_request'
  | 'invalid_key'
  | 'invalid_value'
  | 'invalid_format'
  | 'value_too_large'
  | 'null_byte'
  | 'file_too_large'
  | 'file_not_found'
  | 'file_unreadable'
  | 'symlink_forbidden'
  | 'not_regular_file'
  | 'path_forbidden'
  | 'secret_already_filled'
  | 'version_conflict'
  | 'expected_version_required'
  | 'kind_conflict'
  | 'environment_unavailable'
  | 'clipboard_unavailable'
  | 'write_failed';

const STATUS_BY_CODE: Readonly<Record<SecretBlindImportErrorCode, number>> = {
  invalid_request: 400,
  invalid_key: 400,
  invalid_value: 400,
  invalid_format: 400,
  value_too_large: 413,
  null_byte: 400,
  file_too_large: 413,
  file_not_found: 404,
  file_unreadable: 400,
  symlink_forbidden: 400,
  not_regular_file: 400,
  path_forbidden: 403,
  secret_already_filled: 409,
  version_conflict: 409,
  expected_version_required: 400,
  kind_conflict: 409,
  environment_unavailable: 503,
  clipboard_unavailable: 503,
  write_failed: 500,
};

const MESSAGE_BY_CODE: Readonly<Record<SecretBlindImportErrorCode, string>> = {
  invalid_request: '盲导入请求参数不合法',
  invalid_key: '环境变量名不合法（需字母或下划线开头，仅包含字母、数字、下划线，最长 128 个字符）',
  invalid_value: '环境变量值不合法',
  invalid_format: '密钥文件格式不合法',
  value_too_large: `环境变量值超过 ${String(SECRET_BLIND_IMPORT_MAX_VALUE_BYTES)} 字节上限`,
  null_byte: '环境变量值不能包含 NUL 空字节',
  file_too_large: `密钥文件超过 ${String(SECRET_BLIND_IMPORT_MAX_FILE_BYTES)} 字节上限`,
  file_not_found: '密钥文件不存在',
  file_unreadable: '密钥文件无法读取',
  symlink_forbidden: '禁止通过符号链接导入密钥文件',
  not_regular_file: '只能导入普通文件',
  path_forbidden: '该路径属于高敏感路径，禁止通过迁移通道导入',
  secret_already_filled: '目标敏感变量已填写，默认拒绝覆盖；如需覆盖请显式允许并提供匹配的 expectedVersion',
  version_conflict: '环境变量版本不匹配，请刷新后重试',
  expected_version_required: '允许覆盖时必须提供 expectedVersion',
  kind_conflict: '目标环境变量已存在且类型不是敏感变量',
  environment_unavailable: '环境变量存储不可用',
  clipboard_unavailable: '无法读取系统剪贴板',
  write_failed: '写入环境变量失败',
};

/** Redacted structured error. Never carries the raw line text or the secret value. */
export class SecretBlindImportError extends Error {
  readonly code: SecretBlindImportErrorCode;
  readonly targetKey: string;
  readonly lineNumber?: number;
  readonly statusCode: number;
  readonly status: number;

  constructor(
    code: SecretBlindImportErrorCode,
    targetKey: string,
    lineNumber?: number,
    statusCode?: number,
  ) {
    const message =
      lineNumber === undefined
        ? `${MESSAGE_BY_CODE[code]}（${targetKey === '' ? '未知目标' : targetKey}）`
        : `${MESSAGE_BY_CODE[code]}（${targetKey === '' ? '未知目标' : targetKey}，第 ${String(lineNumber)} 行）`;
    super(message);
    this.name = 'SecretBlindImportError';
    this.code = code;
    this.targetKey = targetKey;
    if (lineNumber !== undefined) this.lineNumber = lineNumber;
    this.statusCode = statusCode ?? STATUS_BY_CODE[code];
    this.status = this.statusCode;
  }

  /** Exactly the structured, value-free shape callers serialize. */
  toJSON(): { code: SecretBlindImportErrorCode; targetKey: string; lineNumber?: number } {
    return {
      code: this.code,
      targetKey: this.targetKey,
      ...(this.lineNumber === undefined ? {} : { lineNumber: this.lineNumber }),
    };
  }
}

export interface ParsedBlindSecretEntry {
  key: string;
  value: string;
  lineNumber?: number;
}

export interface SecretImportPathGuardOptions {
  /** SecondLoop data directory (contains secret.key / database / logs / storage / backups). */
  dataDir?: string;
  /** Additional roots treated like dataDir. */
  forbiddenRoots?: readonly string[];
  /** Defaults to `process.platform`; overridable for cross-platform unit tests. */
  platform?: NodeJS.Platform;
}

function stripBom(content: string): string {
  return content.startsWith('\uFEFF') ? content.slice(1) : content;
}

function assertValidTargetKey(key: string, lineNumber?: number): void {
  if (typeof key !== 'string' || !KEY_PATTERN.test(key) || key.length > SECRET_BLIND_IMPORT_MAX_KEY_LENGTH) {
    throw new SecretBlindImportError('invalid_key', sanitizeTargetKey(key), lineNumber);
  }
  try {
    assertBusinessEnvKey(key);
  } catch {
    // Never reuse the guard's message directly — it is value-free but route errors go through
    // the structured shape above.
    throw new SecretBlindImportError('invalid_key', key, lineNumber);
  }
}

function sanitizeTargetKey(raw: string): string {
  // A malformed key candidate is only echoed back through the allow-list; anything weird is
  // collapsed so a hostile line cannot smuggle raw file text into `targetKey`.
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  return /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u.test(trimmed) ? trimmed : '';
}

function assertValidTargetValue(key: string, value: string, lineNumber?: number): void {
  if (typeof value !== 'string') {
    throw new SecretBlindImportError('invalid_value', key, lineNumber);
  }
  if (value.includes('\0')) {
    throw new SecretBlindImportError('null_byte', key, lineNumber);
  }
  if (value.length === 0) {
    throw new SecretBlindImportError('invalid_value', key, lineNumber);
  }
  if (Buffer.byteLength(value, 'utf8') > SECRET_BLIND_IMPORT_MAX_VALUE_BYTES) {
    throw new SecretBlindImportError('value_too_large', key, lineNumber);
  }
}

function validateEntry(key: string, value: string, lineNumber?: number): ParsedBlindSecretEntry {
  assertValidTargetKey(key, lineNumber);
  assertValidTargetValue(key, value, lineNumber);
  return {
    key,
    value,
    ...(lineNumber === undefined ? {} : { lineNumber }),
  };
}

const ESCAPE_MAP: Readonly<Record<string, string>> = {
  n: '\n',
  r: '\r',
  t: '\t',
  '\\': '\\',
  '"': '"',
  "'": "'",
};

/**
 * Parse a `.env` document into validated key/value entries.
 *
 * Supports UTF-8 BOM, CRLF, comments, `export ` prefixes, single/double quotes, `\n` (and
 * `\r`/`\t`/escaped quote) escapes, multiline quoted values and whitespace preservation inside
 * quotes. Errors carry only `{ code, targetKey, lineNumber }`.
 */
export function parseEnvContent(raw: string): ParsedBlindSecretEntry[] {
  if (typeof raw !== 'string') {
    throw new SecretBlindImportError('invalid_format', '');
  }
  const content = stripBom(raw).replace(/\r\n?/gu, '\n');
  const entries: ParsedBlindSecretEntry[] = [];
  const byKey = new Map<string, number>();
  let index = 0;
  let line = 1;

  const pushEntry = (entry: ParsedBlindSecretEntry): void => {
    const existing = byKey.get(entry.key);
    if (existing === undefined) {
      byKey.set(entry.key, entries.length);
      entries.push(entry);
    } else {
      // Last assignment wins, matching shell `source` semantics.
      entries[existing] = entry;
    }
  };

  while (index < content.length) {
    // Skip leading whitespace at line start.
    while (index < content.length && (content[index] === ' ' || content[index] === '\t')) {
      index += 1;
    }
    if (index >= content.length) break;
    const lineStart = index;
    const ch = content[index];
    if (ch === '\n') {
      line += 1;
      index += 1;
      continue;
    }
    if (ch === '#') {
      while (index < content.length && content[index] !== '\n') index += 1;
      continue;
    }

    // Optional `export ` prefix.
    const exportMatch = /^export[ \t]+/u.exec(content.slice(index));
    if (exportMatch !== null) {
      index += exportMatch[0].length;
    }

    const keyStart = index;
    while (
      index < content.length &&
      content[index] !== '=' &&
      content[index] !== '\n' &&
      content[index] !== ' ' &&
      content[index] !== '\t'
    ) {
      index += 1;
    }
    const keyCandidate = content.slice(keyStart, index);
    // Skip spaces between key and `=`.
    while (index < content.length && (content[index] === ' ' || content[index] === '\t')) {
      index += 1;
    }
    if (index >= content.length || content[index] !== '=') {
      // A bare word (or a line with spaces but no `=`) is malformed. Never echo its text.
      const safeKey = sanitizeTargetKey(keyCandidate);
      const nextLine = content.indexOf('\n', lineStart);
      if (nextLine === -1) index = content.length;
      else index = nextLine;
      throw new SecretBlindImportError('invalid_format', safeKey, line);
    }
    if (keyCandidate === '') {
      throw new SecretBlindImportError('invalid_key', '', line);
    }
    assertValidTargetKey(keyCandidate, line);
    const key = keyCandidate;
    const keyLine = line;
    index += 1; // '='

    // Skip spaces/tabs directly after '='.
    while (index < content.length && (content[index] === ' ' || content[index] === '\t')) {
      index += 1;
    }

    let value = '';
    const quote = content[index];
    if (quote === '"' || quote === "'") {
      index += 1;
      let closed = false;
      let buf = '';
      while (index < content.length) {
        const current = content[index]!;
        if (current === '\\' && index + 1 < content.length) {
          const next = content[index + 1]!;
          const mapped = ESCAPE_MAP[next];
          if (mapped !== undefined) {
            buf += mapped;
          } else {
            buf += `\\${next}`;
          }
          index += 2;
          continue;
        }
        if (current === quote) {
          index += 1;
          closed = true;
          break;
        }
        if (current === '\n') {
          buf += '\n';
          line += 1;
          index += 1;
          continue;
        }
        buf += current;
        index += 1;
      }
      if (!closed) {
        throw new SecretBlindImportError('invalid_format', key, keyLine);
      }
      value = buf;
      // Allow trailing spaces and an optional inline comment after the closing quote.
      while (index < content.length && (content[index] === ' ' || content[index] === '\t')) {
        index += 1;
      }
      if (index < content.length && content[index] !== '\n') {
        if (content[index] === '#') {
          while (index < content.length && content[index] !== '\n') index += 1;
        } else {
          throw new SecretBlindImportError('invalid_format', key, keyLine);
        }
      }
    } else {
      const valueStart = index;
      let end = index;
      let commentAt = -1;
      while (index < content.length && content[index] !== '\n') {
        if (
          content[index] === '#' &&
          index > valueStart &&
          (content[index - 1] === ' ' || content[index - 1] === '\t')
        ) {
          if (commentAt === -1) commentAt = index;
        }
        index += 1;
      }
      end = commentAt === -1 ? index : commentAt;
      value = content.slice(valueStart, end).replace(/[ \t]+$/u, '');
    }

    pushEntry(validateEntry(key, value, keyLine));
  }

  return entries;
}

/** Alias kept for callers that name the dotenv parser by file type. */
export const parseDotEnv = parseEnvContent;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Parse a JSON document containing one or many string secret values. */
export function parseSecretJson(raw: string): ParsedBlindSecretEntry[] {
  if (typeof raw !== 'string') {
    throw new SecretBlindImportError('invalid_format', '');
  }
  const text = stripBom(raw).trim();
  if (text === '') throw new SecretBlindImportError('invalid_format', '');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new SecretBlindImportError('invalid_format', '');
  }

  const entries: ParsedBlindSecretEntry[] = [];
  const seen = new Map<string, number>();
  const add = (keyRaw: unknown, valueRaw: unknown, lineNumber?: number): void => {
    if (typeof keyRaw !== 'string') {
      throw new SecretBlindImportError('invalid_key', '', lineNumber);
    }
    assertValidTargetKey(keyRaw, lineNumber);
    if (typeof valueRaw !== 'string') {
      throw new SecretBlindImportError('invalid_value', keyRaw, lineNumber);
    }
    const entry = validateEntry(keyRaw, valueRaw, lineNumber);
    const existing = seen.get(keyRaw);
    if (existing === undefined) {
      seen.set(keyRaw, entries.length);
      entries.push(entry);
    } else {
      entries[existing] = entry;
    }
  };

  const parseNode = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) {
        if (Array.isArray(item) && item.length >= 2) {
          add(item[0], item[1]);
          continue;
        }
        if (!isPlainRecord(item)) throw new SecretBlindImportError('invalid_format', '');
        const key = item['targetKey'] ?? item['key'];
        if (typeof key !== 'string' || typeof item['value'] !== 'string') {
          throw new SecretBlindImportError('invalid_format', typeof key === 'string' ? sanitizeTargetKey(key) : '');
        }
        add(key, item['value']);
      }
      return;
    }
    if (!isPlainRecord(node)) throw new SecretBlindImportError('invalid_format', '');

    // Single-entry object: `{ targetKey: "KEY", value: "..." }` (also accepts `key`).
    const singleKey = node['targetKey'] ?? node['key'];
    if (typeof singleKey === 'string' && typeof node['value'] === 'string') {
      const allowedKeys = new Set(['targetKey', 'key', 'value', 'description']);
      if (Object.keys(node).every((key) => allowedKeys.has(key))) {
        add(singleKey, node['value']);
        return;
      }
    }

    // Wrapped batch: `{ secrets: { KEY: "..." } }` / `{ values: ... }`.
    for (const wrapper of ['secrets', 'values', 'variables'] as const) {
      const nested = node[wrapper];
      if (isPlainRecord(nested) && Object.values(nested).every((value) => typeof value === 'string')) {
        for (const [key, value] of Object.entries(nested)) add(key, value);
        return;
      }
    }

    for (const [key, value] of Object.entries(node)) {
      if (typeof value === 'string') {
        add(key, value);
        continue;
      }
      if (isPlainRecord(value) && typeof value['value'] === 'string') {
        add(key, value['value']);
        continue;
      }
      throw new SecretBlindImportError('invalid_value', sanitizeTargetKey(key));
    }
  };

  parseNode(parsed);
  if (entries.length === 0) throw new SecretBlindImportError('invalid_format', '');
  return entries;
}

export type SecretImportFormat = 'env' | 'json';

export function inferSecretImportFormat(
  filePath: string | undefined,
  content: string,
): SecretImportFormat {
  if (filePath !== undefined) {
    const lower = filePath.toLowerCase();
    if (lower.endsWith('.json')) return 'json';
    if (lower.endsWith('.env') || lower.includes('.env.')) return 'env';
  }
  const trimmed = stripBom(content).trimStart();
  return trimmed.startsWith('{') || trimmed.startsWith('[') ? 'json' : 'env';
}

export function parseSecretImportContent(
  content: string,
  format: SecretImportFormat,
): ParsedBlindSecretEntry[] {
  return format === 'json' ? parseSecretJson(content) : parseEnvContent(content);
}

function normalizePathForMatch(pathValue: string): string {
  let normalized = pathValue.trim();
  if (normalized.startsWith('~')) {
    normalized = `${homedir()}${normalized.slice(1)}`;
  }
  // Convert Windows separators for matching and collapse duplicate separators. Lowercase so
  // case-insensitive filesystems (macOS/Windows) cannot bypass the blacklist with casing.
  normalized = normalized.replace(/\\/gu, '/').replace(/\/+/gu, '/');
  return normalized.toLowerCase();
}

function pathIsWithin(root: string, candidate: string): boolean {
  if (root === '' || root === '/' || candidate === '') return false;
  const cleanRoot = root.endsWith('/') ? root.slice(0, -1) : root;
  return candidate === cleanRoot || candidate.startsWith(`${cleanRoot}/`);
}

/**
 * Pure high-sensitivity path classifier. Exported so cross-platform blacklist cases (including
 * Windows `System32` paths on POSIX CI) can be asserted without touching the filesystem.
 */
export function isForbiddenSecretImportPath(
  inputPath: string,
  options: SecretImportPathGuardOptions = {},
): boolean {
  if (typeof inputPath !== 'string' || inputPath.trim() === '') return true;
  const candidates = new Set<string>();
  const lexical = normalizePathForMatch(inputPath);
  candidates.add(lexical);
  const resolvedLexical = normalizePathForMatch(
    isAbsolute(inputPath) ? resolve(inputPath) : resolve(inputPath),
  );
  candidates.add(resolvedLexical);
  // If the path exists, also check its canonical target so a symlinked parent directory cannot
  // route an otherwise innocent-looking path into a blacklisted location.
  try {
    candidates.add(normalizePathForMatch(realpathSync(inputPath)));
  } catch {
    // Path may not exist yet (or Windows path on POSIX CI); lexical checks still apply.
  }

  const home = normalizePathForMatch(homedir());
  const dataRoots: string[] = [];
  if (options.dataDir !== undefined && options.dataDir.trim() !== '') {
    dataRoots.push(normalizePathForMatch(options.dataDir));
    dataRoots.push(normalizePathForMatch(resolve(options.dataDir)));
    try {
      dataRoots.push(normalizePathForMatch(realpathSync(options.dataDir)));
    } catch {
      // ignore missing data dir
    }
  }
  for (const root of options.forbiddenRoots ?? []) {
    if (typeof root !== 'string' || root.trim() === '') continue;
    dataRoots.push(normalizePathForMatch(root));
    dataRoots.push(normalizePathForMatch(resolve(root)));
    try {
      dataRoots.push(normalizePathForMatch(realpathSync(root)));
    } catch {
      // ignore missing root
    }
  }

  for (const candidate of candidates) {
    if (candidate === '') continue;
    const segments = candidate.split('/').filter((segment) => segment !== '');
    if (segments.includes('.secondloop')) return true;
    if (segments.includes('secret.key')) return true;
    if (candidate === '/etc' || candidate.startsWith('/etc/')) return true;
    if (candidate === '/root/.ssh' || candidate.startsWith('/root/.ssh/')) return true;
    if (candidate.startsWith('/windows/system32') || candidate.includes('/windows/system32/')) {
      return true;
    }
    // Drive-qualified Windows system directories (`c:/windows/system32/...`).
    if (/^[a-z]:\/windows\/system32(?:\/|$)/u.test(candidate)) return true;
    if (candidate === `${home}/.ssh` || candidate.startsWith(`${home}/.ssh/`)) return true;
    if (candidate === `${home}/.aws` || candidate.startsWith(`${home}/.aws/`)) return true;
    for (const root of dataRoots) {
      if (pathIsWithin(root, candidate)) return true;
    }
  }
  return false;
}

export interface ReadSecretImportFileOptions extends SecretImportPathGuardOptions {
  filePath: string;
  format?: SecretImportFormat;
  /** Single-file target override (only valid when the file has exactly one entry). */
  targetKey?: string;
}

export interface ParsedSecretImportFile {
  format: SecretImportFormat;
  entries: ParsedBlindSecretEntry[];
}

function decodeUtf8Strict(bytes: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new SecretBlindImportError('invalid_format', '');
  }
}

/** Safely read a local file through a no-follow descriptor and parse its entries. */
export function readSecretImportFile(
  options: ReadSecretImportFileOptions,
): ParsedSecretImportFile {
  const filePath = options.filePath;
  if (typeof filePath !== 'string' || filePath.trim() === '') {
    throw new SecretBlindImportError('invalid_request', options.targetKey ?? '');
  }
  if (isForbiddenSecretImportPath(filePath, options)) {
    throw new SecretBlindImportError('path_forbidden', options.targetKey ?? '');
  }

  let stat;
  try {
    stat = lstatSync(filePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      throw new SecretBlindImportError('file_not_found', options.targetKey ?? '');
    }
    throw new SecretBlindImportError('file_unreadable', options.targetKey ?? '');
  }
  if (stat.isSymbolicLink()) {
    throw new SecretBlindImportError('symlink_forbidden', options.targetKey ?? '');
  }
  if (!stat.isFile()) {
    throw new SecretBlindImportError('not_regular_file', options.targetKey ?? '');
  }
  if (stat.size > SECRET_BLIND_IMPORT_MAX_FILE_BYTES) {
    throw new SecretBlindImportError('file_too_large', options.targetKey ?? '');
  }

  let canonical: string;
  try {
    canonical = realpathSync(filePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      throw new SecretBlindImportError('file_not_found', options.targetKey ?? '');
    }
    throw new SecretBlindImportError('file_unreadable', options.targetKey ?? '');
  }
  if (isForbiddenSecretImportPath(canonical, options)) {
    throw new SecretBlindImportError('path_forbidden', options.targetKey ?? '');
  }

  const noFollow =
    process.platform === 'win32'
      ? 0
      : ((constants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = openSync(filePath, constants.O_RDONLY | noFollow);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') throw new SecretBlindImportError('file_not_found', options.targetKey ?? '');
    if (code === 'ELOOP') throw new SecretBlindImportError('symlink_forbidden', options.targetKey ?? '');
    throw new SecretBlindImportError('file_unreadable', options.targetKey ?? '');
  }
  let bytes: Buffer;
  try {
    const fdStat = fstatSync(fd);
    if (!fdStat.isFile()) {
      throw new SecretBlindImportError('not_regular_file', options.targetKey ?? '');
    }
    if (fdStat.size > SECRET_BLIND_IMPORT_MAX_FILE_BYTES) {
      throw new SecretBlindImportError('file_too_large', options.targetKey ?? '');
    }
    // Bound the read to 1 MiB + 1 even if the file grows after fstat (or the store reports a
    // stale size): never pull an unbounded file into memory just to discover it is too large.
    const chunks: Buffer[] = [];
    let total = 0;
    const maxRead = SECRET_BLIND_IMPORT_MAX_FILE_BYTES + 1;
    while (true) {
      const want = Math.min(64 * 1024, maxRead - total);
      if (want <= 0) break;
      const chunk = Buffer.allocUnsafe(want);
      const read = readSync(fd, chunk, 0, want, null);
      if (read === 0) break;
      total += read;
      if (total > SECRET_BLIND_IMPORT_MAX_FILE_BYTES) {
        throw new SecretBlindImportError('file_too_large', options.targetKey ?? '');
      }
      chunks.push(Buffer.from(chunk.subarray(0, read)));
    }
    bytes = Buffer.concat(chunks, total);
  } catch (error) {
    if (error instanceof SecretBlindImportError) throw error;
    throw new SecretBlindImportError('file_unreadable', options.targetKey ?? '');
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Closing an already-closed descriptor is harmless for the purposes of this read.
    }
  }
  if (bytes.byteLength > SECRET_BLIND_IMPORT_MAX_FILE_BYTES) {
    throw new SecretBlindImportError('file_too_large', options.targetKey ?? '');
  }
  const content = decodeUtf8Strict(bytes);
  const format = options.format ?? inferSecretImportFormat(filePath, content);
  let entries = parseSecretImportContent(content, format);
  if (options.targetKey !== undefined) {
    assertValidTargetKey(options.targetKey);
    if (entries.length !== 1) {
      throw new SecretBlindImportError('invalid_request', options.targetKey);
    }
    const only = entries[0]!;
    entries = [validateEntry(options.targetKey, only.value, only.lineNumber)];
  }
  return { format, entries };
}

export type SecretImportMapping =
  | Readonly<Record<string, string>>
  | ReadonlyArray<{
      sourceKey?: string;
      from?: string;
      key?: string;
      targetKey?: string;
      to?: string;
      name?: string;
    }>;

/** Apply an optional source→target rename mapping to parsed entries. */
export function applySecretImportMapping(
  entries: readonly ParsedBlindSecretEntry[],
  mapping: SecretImportMapping | undefined,
): ParsedBlindSecretEntry[] {
  if (mapping === undefined) return [...entries];
  const remaining = new Map(entries.map((entry) => [entry.key, entry] as const));
  const mapped: ParsedBlindSecretEntry[] = [];

  const addMapped = (sourceKey: string, targetKey: string): void => {
    const source = remaining.get(sourceKey);
    if (source === undefined) {
      throw new SecretBlindImportError('invalid_request', sanitizeTargetKey(targetKey));
    }
    assertValidTargetKey(targetKey, source.lineNumber);
    mapped.push({ ...source, key: targetKey });
    remaining.delete(sourceKey);
  };

  if (Array.isArray(mapping)) {
    for (const item of mapping) {
      const sourceKey = item.sourceKey ?? item.from ?? item.key;
      const targetKey = item.targetKey ?? item.to ?? item.name;
      if (typeof sourceKey !== 'string' || typeof targetKey !== 'string') {
        throw new SecretBlindImportError('invalid_request', '');
      }
      addMapped(sourceKey, targetKey);
    }
    return mapped;
  }

  for (const [left, right] of Object.entries(mapping)) {
    if (typeof right !== 'string') {
      throw new SecretBlindImportError('invalid_request', sanitizeTargetKey(left));
    }
    if (remaining.has(left)) {
      addMapped(left, right);
    } else if (remaining.has(right)) {
      // Support the reverse orientation `targetKey → sourceKey` when the right side is the
      // key actually present in the file.
      addMapped(right, left);
    } else {
      throw new SecretBlindImportError('invalid_request', sanitizeTargetKey(left));
    }
  }
  return mapped;
}

export interface BlindSecretImportResult {
  targetKey: string;
  kind: 'secret';
  status: 'ready';
  filled: true;
}

export interface BlindSecretPlaceholderResult {
  targetKey: string;
  kind: 'secret' | 'plain';
  status: 'pending' | 'ready';
  filled: boolean;
}

export interface BlindImportWriteOptions {
  environment: EnvironmentStorePort;
  actorId?: string;
  actorType?: 'user' | 'agent';
  graphId?: string;
  description?: string;
  /** Optional liveness fence called after each read wait and before every new write. */
  assertActive?: () => void;
}

export interface ImportSecretValueParams extends BlindImportWriteOptions {
  targetKey: string;
  value: string;
  allowOverwrite?: boolean;
  expectedVersion?: number;
}

export interface ImportSecretsFromFileParams
  extends BlindImportWriteOptions,
    SecretImportPathGuardOptions {
  filePath: string;
  targetKey?: string;
  mapping?: SecretImportMapping;
  format?: SecretImportFormat;
  allowOverwrite?: boolean;
  expectedVersion?: number;
  expectedVersions?: Readonly<Record<string, number>>;
}

export interface CreateSecretPlaceholdersParams extends BlindImportWriteOptions {
  keys: readonly string[];
  kind?: 'secret' | 'plain';
}

function sourceFor(
  options: BlindImportWriteOptions,
  workflowId?: string,
): { type: 'user' | 'agent'; actorId: string; workflowId?: string } {
  const type = options.actorType ?? 'agent';
  const actorId =
    options.actorId === undefined || options.actorId.trim() === ''
      ? 'migration-channel'
      : options.actorId;
  const resolvedWorkflowId = workflowId ?? options.graphId;
  return {
    type,
    actorId,
    ...(resolvedWorkflowId === undefined || resolvedWorkflowId === ''
      ? {}
      : { workflowId: resolvedWorkflowId }),
  };
}

function ensureEnvironment(environment: EnvironmentStorePort | undefined): EnvironmentStorePort {
  if (environment === undefined) {
    throw new SecretBlindImportError('environment_unavailable', '');
  }
  return environment;
}

async function precheckSecretWrite(params: {
  environment: EnvironmentStorePort;
  targetKey: string;
  allowOverwrite: boolean;
  expectedVersion?: number;
}): Promise<{ currentVersion: number; existingFilled: boolean }> {
  const { environment, targetKey, allowOverwrite, expectedVersion } = params;
  const existing = await environment.describe(targetKey).catch(() => {
    throw new SecretBlindImportError('write_failed', targetKey);
  });
  if (existing !== null && existing.kind !== 'secret') {
    throw new SecretBlindImportError('kind_conflict', targetKey);
  }
  const existingFilled = existing !== null && existing.kind === 'secret' && existing.filled === true;
  if (existingFilled && !allowOverwrite) {
    throw new SecretBlindImportError('secret_already_filled', targetKey);
  }
  if (allowOverwrite && expectedVersion === undefined) {
    throw new SecretBlindImportError('expected_version_required', targetKey);
  }
  const currentVersion = existing?.version ?? 0;
  if (expectedVersion !== undefined && expectedVersion !== currentVersion) {
    throw new SecretBlindImportError('version_conflict', targetKey);
  }
  return { currentVersion, existingFilled };
}

async function mapWriteConflict(
  environment: EnvironmentStorePort,
  key: string,
  expectedKind: 'secret' | 'plain',
): Promise<SecretBlindImportError> {
  try {
    const current = await environment.describe(key);
    if (current === null) return new SecretBlindImportError('version_conflict', key);
    if (current.kind !== expectedKind) return new SecretBlindImportError('kind_conflict', key);
    if (current.kind === 'secret' && current.filled === true) {
      return new SecretBlindImportError('secret_already_filled', key);
    }
    return new SecretBlindImportError('version_conflict', key);
  } catch {
    return new SecretBlindImportError('version_conflict', key);
  }
}

async function writeValidatedSecret(params: {
  environment: EnvironmentStorePort;
  key: string;
  value: string;
  lineNumber?: number;
  allowOverwrite: boolean;
  expectedVersion?: number;
  writeOptions: BlindImportWriteOptions;
}): Promise<BlindSecretImportResult> {
  const { environment, key, value, allowOverwrite, expectedVersion, writeOptions } = params;
  const precheck = await precheckSecretWrite({
    environment,
    targetKey: key,
    allowOverwrite,
    ...(expectedVersion === undefined ? {} : { expectedVersion }),
  });
  writeOptions.assertActive?.();
  // Always pass a CAS version. For a brand-new key that is `expectedVersion: 0`, so a
  // concurrent creator between `describe` and `put` cannot be overwritten (or have a filled
  // secret downgraded to pending). Filling an existing pending row uses its current version;
  // an explicit overwrite uses the caller's already-validated expectedVersion.
  const casVersion =
    expectedVersion !== undefined ? expectedVersion : precheck.currentVersion;
  try {
    await environment.put({
      key,
      kind: 'secret',
      value,
      status: 'ready',
      expectedVersion: casVersion,
      ...(writeOptions.description === undefined ? {} : { description: writeOptions.description }),
      source: sourceFor(writeOptions),
    });
  } catch (error) {
    if (error instanceof EnvironmentVersionConflictError) {
      if (allowOverwrite) {
        throw new SecretBlindImportError('version_conflict', key);
      }
      throw await mapWriteConflict(environment, key, 'secret');
    }
    // Never echo an adapter error message: it may contain caller-controlled key text or a
    // transformed value in a custom store implementation.
    throw new SecretBlindImportError('write_failed', key);
  }
  return { targetKey: key, kind: 'secret', status: 'ready', filled: true };
}

/** Blind-import one secret value (path B / clipboard helper). Response is value-free. */
export async function importSecretValue(
  params: ImportSecretValueParams,
): Promise<BlindSecretImportResult> {
  const environment = ensureEnvironment(params.environment);
  const targetKey = typeof params.targetKey === 'string' ? params.targetKey.trim() : '';
  assertValidTargetKey(targetKey);
  if (typeof params.value !== 'string') {
    throw new SecretBlindImportError('invalid_value', targetKey);
  }
  assertValidTargetValue(targetKey, params.value);
  if (params.expectedVersion !== undefined) {
    if (
      typeof params.expectedVersion !== 'number' ||
      !Number.isInteger(params.expectedVersion) ||
      params.expectedVersion < 0
    ) {
      throw new SecretBlindImportError('invalid_request', targetKey);
    }
  }
  return writeValidatedSecret({
    environment,
    key: targetKey,
    value: params.value,
    allowOverwrite: params.allowOverwrite === true,
    ...(params.expectedVersion === undefined ? {} : { expectedVersion: params.expectedVersion }),
    writeOptions: params,
  });
}

/** Blind-import every secret in a `.env` / JSON file (path A). Never returns plaintext. */
export async function importSecretsFromFile(
  params: ImportSecretsFromFileParams,
): Promise<BlindSecretImportResult[]> {
  const environment = ensureEnvironment(params.environment);
  const parsed = readSecretImportFile({
    filePath: params.filePath,
    ...(params.format === undefined ? {} : { format: params.format }),
    ...(params.targetKey === undefined ? {} : { targetKey: params.targetKey }),
    ...(params.dataDir === undefined ? {} : { dataDir: params.dataDir }),
    ...(params.forbiddenRoots === undefined ? {} : { forbiddenRoots: params.forbiddenRoots }),
    ...(params.platform === undefined ? {} : { platform: params.platform }),
  });
  const entries = applySecretImportMapping(parsed.entries, params.mapping);
  if (entries.length === 0) {
    throw new SecretBlindImportError('invalid_format', params.targetKey ?? '');
  }

  const allowOverwrite = params.allowOverwrite === true;
  // Validate every target and conflict before writing anything so a batch either lands cleanly
  // or fails with the same redacted error without leaving half the keys behind.
  const prepared: Array<{
    key: string;
    value: string;
    lineNumber?: number;
    expectedVersion?: number;
  }> = [];
  const seenKeys = new Set<string>();
  for (const entry of entries) {
    if (seenKeys.has(entry.key)) {
      throw new SecretBlindImportError('invalid_request', entry.key, entry.lineNumber);
    }
    seenKeys.add(entry.key);
    const expectedVersion =
      params.expectedVersions !== undefined &&
      Object.prototype.hasOwnProperty.call(params.expectedVersions, entry.key)
        ? params.expectedVersions[entry.key]
        : params.expectedVersion;
    await precheckSecretWrite({
      environment,
      targetKey: entry.key,
      allowOverwrite,
      ...(expectedVersion === undefined ? {} : { expectedVersion }),
    }).catch((error: unknown) => {
      if (error instanceof SecretBlindImportError && error.lineNumber === undefined && entry.lineNumber !== undefined) {
        throw new SecretBlindImportError(error.code, error.targetKey, entry.lineNumber, error.statusCode);
      }
      throw error;
    });
    params.assertActive?.();
    prepared.push({
      key: entry.key,
      value: entry.value,
      ...(entry.lineNumber === undefined ? {} : { lineNumber: entry.lineNumber }),
      ...(expectedVersion === undefined ? {} : { expectedVersion }),
    });
  }

  const results: BlindSecretImportResult[] = [];
  for (const item of prepared) {
    params.assertActive?.();
    results.push(
      await writeValidatedSecret({
        environment,
        key: item.key,
        value: item.value,
        ...(item.lineNumber === undefined ? {} : { lineNumber: item.lineNumber }),
        allowOverwrite,
        ...(item.expectedVersion === undefined ? {} : { expectedVersion: item.expectedVersion }),
        writeOptions: params,
      }),
    );
  }
  return results;
}

/** Create `pending` empty placeholders for missing keys without overwriting existing values. */
export async function createSecretPlaceholders(
  params: CreateSecretPlaceholdersParams,
): Promise<BlindSecretPlaceholderResult[]> {
  const environment = ensureEnvironment(params.environment);
  const kind = params.kind ?? 'secret';
  if (kind !== 'secret' && kind !== 'plain') {
    throw new SecretBlindImportError('invalid_request', '');
  }
  if (!Array.isArray(params.keys) || params.keys.length === 0) {
    throw new SecretBlindImportError('invalid_request', '');
  }
  const uniqueKeys: string[] = [];
  const seen = new Set<string>();
  for (const raw of params.keys) {
    if (typeof raw !== 'string') throw new SecretBlindImportError('invalid_key', '');
    const key = raw.trim();
    assertValidTargetKey(key);
    if (!seen.has(key)) {
      seen.add(key);
      uniqueKeys.push(key);
    }
  }

  const results: BlindSecretPlaceholderResult[] = [];
  for (const key of uniqueKeys) {
    params.assertActive?.();
    const existing = await environment.describe(key).catch(() => {
      throw new SecretBlindImportError('write_failed', key);
    });
    params.assertActive?.();
    if (existing !== null) {
      if (existing.kind !== kind) {
        throw new SecretBlindImportError('kind_conflict', key);
      }
      results.push({
        targetKey: key,
        kind: existing.kind,
        status: existing.status,
        filled: existing.filled,
      });
      continue;
    }
    try {
      const created = await environment.put({
        key,
        kind,
        status: 'pending',
        expectedVersion: 0,
        source: sourceFor(params),
      });
      results.push({
        targetKey: key,
        kind: created.kind,
        status: created.status,
        filled: created.filled,
      });
    } catch (error) {
      if (error instanceof EnvironmentVersionConflictError) {
        throw await mapWriteConflict(environment, key, kind);
      }
      throw new SecretBlindImportError('write_failed', key);
    }
  }
  return results;
}

/** Clipboard blind import helper: same write rules, zero plaintext, plus clipboard flag. */
export async function importSecretFromClipboardText(
  params: ImportSecretValueParams,
): Promise<BlindSecretImportResult & { clipboardStillContainsSecret: true }> {
  const result = await importSecretValue(params);
  return { ...result, clipboardStillContainsSecret: true };
}

/** True for the basename the root key store uses; exported for callers building diagnostics. */
export function isSecretKeyFileName(filePath: string): boolean {
  return basename(filePath).toLowerCase() === 'secret.key';
}
