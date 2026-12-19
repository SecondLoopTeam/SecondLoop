import { mkdir, open, readFile, rm } from 'node:fs/promises';
import { basename, join, posix } from 'node:path';
import type { ArtifactEnvelope, ArtifactType, BlackboardSnapshot } from '@secondloop/core';
import { ARTIFACT_TYPES, artifactExtension } from './artifact-types.js';
import type { SkillManifest } from './skill-manifest.js';

/**
 * `/workspace/input/` preparation (Workspace Contract).
 *
 * The contract is identical across OrbStack / E2B / Modal, so this module owns it:
 * `blackboard.json` and `index.json` are read in place, and only upstream artifacts that
 * are small enough or explicitly opted into via `SKILL.md`'s `prefetchInputs` are pulled
 * to `upstream/<inputSlot>/`. Everything else keeps its short-lived download URL so the
 * Skill can fetch it on demand, which is what keeps cold-start bandwidth bounded.
 */

export const BLACKBOARD_FILE_NAME = 'blackboard.json';
export const INPUT_INDEX_FILE_NAME = 'index.json';
export const UPSTREAM_DIR_NAME = 'upstream';
export const DEFAULT_PREFETCH_THRESHOLD_BYTES = 10 * 1024 * 1024;

/** Short text/markdown inputs up to this size are inlined into the model's opening prompt. */
export const INPUT_INLINE_MAX_BYTES = 2 * 1024;

/**
 * One `index.json` entry: the upstream `ArtifactEnvelope` plus the short-lived read-only
 * download URL the control plane minted for this job.
 */
export interface InputIndexEntry extends ArtifactEnvelope {
  downloadUrl: string;
  downloadHeaders?: Record<string, string>;
}

/** Keyed by `edge.inputSlot`. */
export type InputIndex = Record<string, InputIndexEntry>;

export interface PrefetchedInput {
  inputSlot: string;
  artifactId: string;
  /** Path relative to `/workspace/input`. */
  relativePath: string;
  sizeBytes: number;
}

export interface DeferredInput {
  inputSlot: string;
  artifactId: string;
  sizeBytes: number;
  /** Kept for the Skill to pull on demand. */
  downloadUrl: string;
}

export interface WorkspaceInputReport {
  blackboard: BlackboardSnapshot;
  index: InputIndex;
  prefetched: PrefetchedInput[];
  deferred: DeferredInput[];
}

export interface PrepareWorkspaceInputOptions {
  /** The `/workspace/input` directory. Created when missing. */
  inputDir: string;
  manifest: Pick<SkillManifest, 'frontmatter'>;
  prefetchThresholdBytes?: number;
}

export class WorkspaceInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceInputError';
  }
}

export async function prepareWorkspaceInput(
  options: PrepareWorkspaceInputOptions,
): Promise<WorkspaceInputReport> {
  const { inputDir } = options;
  const threshold = options.prefetchThresholdBytes ?? DEFAULT_PREFETCH_THRESHOLD_BYTES;
  if (!Number.isInteger(threshold) || threshold < 0) {
    throw new WorkspaceInputError(
      `prefetchThresholdBytes must be a non-negative integer, got ${String(threshold)}`,
    );
  }

  const blackboard = await readBlackboard(join(inputDir, BLACKBOARD_FILE_NAME));
  const index = await readInputIndex(join(inputDir, INPUT_INDEX_FILE_NAME));

  const prefetchAll = options.manifest.frontmatter.prefetchInputs;
  const prefetched: PrefetchedInput[] = [];
  const deferred: DeferredInput[] = [];
  const taken = new Set<string>();

  for (const [inputSlot, entry] of Object.entries(index)) {
    assertSafeInputSlot(inputSlot);
    const shouldPrefetch = prefetchAll || entry.sizeBytes <= threshold;
    if (!shouldPrefetch) {
      deferred.push({
        inputSlot,
        artifactId: entry.artifactId,
        sizeBytes: entry.sizeBytes,
        downloadUrl: entry.downloadUrl,
      });
      continue;
    }

    // The index is keyed by inputSlot, so each slot owns its own directory and the file
    // name cannot collide with another slot's.
    const fileName = deriveFileName(entry, inputSlot, taken);
    const targetDir = join(inputDir, UPSTREAM_DIR_NAME, inputSlot);
    await mkdir(targetDir, { recursive: true });
    const targetPath = join(targetDir, fileName);

    taken.add(fileName);
    const written = await downloadToFile(entry, targetPath);

    prefetched.push({
      inputSlot,
      artifactId: entry.artifactId,
      relativePath: posix.join(UPSTREAM_DIR_NAME, inputSlot, fileName),
      sizeBytes: written,
    });
  }

  return { blackboard, index, prefetched, deferred };
}

async function readBlackboard(filePath: string): Promise<BlackboardSnapshot> {
  const parsed = await readJson(filePath, 'blackboard');
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new WorkspaceInputError(`${filePath}: blackboard must be a JSON object`);
  }
  const record = parsed as Record<string, unknown>;
  const { version, contentHash, entries, assetUris } = record;
  if (typeof version !== 'number') {
    throw new WorkspaceInputError(`${filePath}: blackboard.version must be a number`);
  }
  if (typeof contentHash !== 'string' || contentHash === '') {
    throw new WorkspaceInputError(`${filePath}: blackboard.contentHash must be a non-empty string`);
  }
  if (!isRecord(entries)) {
    throw new WorkspaceInputError(`${filePath}: blackboard.entries must be a JSON object`);
  }
  if (!isRecord(assetUris)) {
    throw new WorkspaceInputError(`${filePath}: blackboard.assetUris must be a JSON object`);
  }
  return {
    version,
    contentHash,
    entries,
    assetUris: assetUris as Record<string, string>,
  };
}

async function readInputIndex(filePath: string): Promise<InputIndex> {
  const parsed = await readJson(filePath, 'input index');
  if (!isRecord(parsed)) {
    throw new WorkspaceInputError(`${filePath}: input index must be a JSON object`);
  }

  const index: InputIndex = {};
  for (const [inputSlot, value] of Object.entries(parsed)) {
    index[inputSlot] = validateIndexEntry(filePath, inputSlot, value);
  }
  return index;
}

function validateIndexEntry(filePath: string, inputSlot: string, value: unknown): InputIndexEntry {
  const where = `${filePath}: entry ${JSON.stringify(inputSlot)}`;
  if (!isRecord(value)) {
    throw new WorkspaceInputError(`${where} must be a JSON object`);
  }
  const { artifactId, runId, nodeId, attempt, inputHash, type, summary, storageUri, sizeBytes } =
    value;
  const { downloadUrl, downloadHeaders } = value;

  if (typeof artifactId !== 'string' || artifactId === '') {
    throw new WorkspaceInputError(`${where}: artifactId must be a non-empty string`);
  }
  if (typeof runId !== 'string' || runId === '') {
    throw new WorkspaceInputError(`${where}: runId must be a non-empty string`);
  }
  if (typeof nodeId !== 'string' || nodeId === '') {
    throw new WorkspaceInputError(`${where}: nodeId must be a non-empty string`);
  }
  if (typeof attempt !== 'number' || !Number.isInteger(attempt) || attempt < 0) {
    throw new WorkspaceInputError(`${where}: attempt must be a non-negative integer`);
  }
  if (typeof inputHash !== 'string' || inputHash === '') {
    throw new WorkspaceInputError(`${where}: inputHash must be a non-empty string`);
  }
  if (typeof type !== 'string' || !ARTIFACT_TYPES.includes(type as ArtifactType)) {
    throw new WorkspaceInputError(
      `${where}: type must be one of ${ARTIFACT_TYPES.join(', ')}, got ${JSON.stringify(type)}`,
    );
  }
  if (typeof summary !== 'string') {
    throw new WorkspaceInputError(`${where}: summary must be a string`);
  }
  if (typeof storageUri !== 'string' || storageUri === '') {
    throw new WorkspaceInputError(`${where}: storageUri must be a non-empty string`);
  }
  if (typeof sizeBytes !== 'number' || !Number.isInteger(sizeBytes) || sizeBytes < 0) {
    throw new WorkspaceInputError(`${where}: sizeBytes must be a non-negative integer`);
  }
  if (typeof downloadUrl !== 'string' || downloadUrl === '') {
    throw new WorkspaceInputError(`${where}: downloadUrl must be a non-empty string`);
  }
  if (downloadHeaders !== undefined && !isRecord(downloadHeaders)) {
    throw new WorkspaceInputError(`${where}: downloadHeaders must be a JSON object when present`);
  }

  const entry: InputIndexEntry = {
    artifactId,
    runId,
    nodeId,
    attempt,
    inputHash,
    type: type as ArtifactType,
    summary,
    storageUri,
    sizeBytes,
    downloadUrl,
  };
  if (downloadHeaders !== undefined) {
    entry.downloadHeaders = downloadHeaders as Record<string, string>;
  }
  return entry;
}

/**
 * `inputSlot` comes from user-authored `GraphIR` edges and becomes a directory name, so it
 * is validated as a single safe path segment rather than trusted.
 */
function assertSafeInputSlot(inputSlot: string): void {
  if (inputSlot === '' || inputSlot === '.' || inputSlot === '..') {
    throw new WorkspaceInputError(`inputSlot ${JSON.stringify(inputSlot)} is not a usable path segment`);
  }
  if (/[/\\]/.test(inputSlot) || inputSlot.includes('\0')) {
    throw new WorkspaceInputError(
      `inputSlot ${JSON.stringify(inputSlot)} must not contain path separators`,
    );
  }
}

/**
 * Name the prefetched copy after its input slot, not after the storage key.
 *
 * The storage key is `<artifactId>-<inputHash>.json` — unique, but not something a Skill can
 * know: a model asked to read `upstream/note/` has to guess, and a real run failed doing
 * exactly that (`note-9e6098c6306c.json` next to the real
 * `xhs-note-writer-note-9e6098c6306c.json`). Naming the file `<slot>.<ext>` makes the path
 * in the Workspace Contract literally true and keeps two artifacts in one slot apart with a
 * numeric suffix.
 */
function deriveFileName(entry: InputIndexEntry, inputSlot: string, taken: Set<string>): string {
  const extension = extensionOf(entry);
  const base = `${inputSlot}${extension}`;
  if (!taken.has(base)) return base;
  for (let index = 2; ; index += 1) {
    const candidate = `${inputSlot}-${index}${extension}`;
    if (!taken.has(candidate)) return candidate;
  }
}

function extensionOf(entry: InputIndexEntry): string {
  const fromUri = safeBaseName(entry.storageUri);
  if (fromUri !== null) {
    const dot = fromUri.lastIndexOf('.');
    if (dot > 0) {
      const extension = fromUri.slice(dot).replace(/[^A-Za-z0-9.]/g, '');
      if (extension.length > 1) return extension;
    }
  }
  return artifactExtension(entry.type);
}

function safeBaseName(value: string): string | null {
  const withoutQuery = value.split(/[?#]/)[0] ?? '';
  const candidate = basename(withoutQuery.replace(/\\/g, '/'));
  if (candidate === '' || candidate === '.' || candidate === '..') return null;
  if (candidate.includes('\0')) return null;
  // Keep the name inert on disk: no separators, no leading dot tricks.
  const sanitized = candidate.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '');
  return sanitized === '' ? null : sanitized;
}

/**
 * Stream one artifact to disk, holding it to the size the index declared.
 *
 * `entry.sizeBytes` is what the prefetch decision was made on, so a body that exceeds it
 * must abort rather than fill the sandbox disk, and a body that falls short means the
 * Skill would read a truncated artifact as if it were complete.
 */
async function downloadToFile(entry: InputIndexEntry, targetPath: string): Promise<number> {
  const expected = entry.sizeBytes;
  const response = await fetch(entry.downloadUrl, {
    headers: entry.downloadHeaders,
  });
  if (!response.ok) {
    throw new WorkspaceInputError(
      `failed to fetch artifact ${JSON.stringify(entry.artifactId)} (${entry.downloadUrl}): HTTP ${response.status}`,
    );
  }
  if (response.body === null) {
    throw new WorkspaceInputError(
      `failed to fetch artifact ${JSON.stringify(entry.artifactId)} (${entry.downloadUrl}): empty body`,
    );
  }

  const handle = await open(targetPath, 'w');
  let written = 0;
  try {
    const reader = response.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      written += value.byteLength;
      if (written > expected) {
        await reader.cancel();
        throw new WorkspaceInputError(
          `artifact ${JSON.stringify(entry.artifactId)} exceeded its declared ${expected}-byte size`,
        );
      }
      await handle.write(value);
    }
    if (written !== expected) {
      throw new WorkspaceInputError(
        `artifact ${JSON.stringify(entry.artifactId)} declared ${expected} bytes but delivered ${written}`,
      );
    }
  } catch (error) {
    await handle.close();
    await rm(targetPath, { force: true });
    throw error;
  }
  await handle.close();
  return written;
}

async function readJson(filePath: string, label: string): Promise<unknown> {
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (error) {
    throw new WorkspaceInputError(
      `cannot read ${label} at ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch (error) {
    throw new WorkspaceInputError(
      `invalid JSON in ${label} at ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface RenderInputContextOptions {
  /** The absolute `/workspace/input` directory, used to read a short input's content inline. */
  inputDir: string;
  /** Inline a text/markdown input's content up to this size. Defaults to {@link INPUT_INLINE_MAX_BYTES}. */
  maxInlineBytes?: number;
}

/**
 * Render the prepared `/workspace/input` structure into a prompt block for the model.
 *
 * The browser agent used to *guess* filenames — `input/config.json`, `input/data.json` — because
 * nothing told it the real slots/paths, so it burned its first seven calls on failing reads and
 * then opened a bare homepage. This block names every upstream slot, its media type and the
 * exact readable path (`input/upstream/target/target.txt`), and inlines the content of a short
 * text/markdown input so a target URL or note is right there in the opening prompt. A
 * too-large input points the model at `index.json` for its download URL instead of a bogus path.
 *
 * Returns an empty string when there are no inputs, so a skill without upstreams keeps its
 * prompt byte-for-byte unchanged.
 */
export async function renderInputContext(
  input: WorkspaceInputReport,
  options: RenderInputContextOptions,
): Promise<string> {
  const entries = Object.entries(input.index);
  if (entries.length === 0) return '';
  const maxInline = options.maxInlineBytes ?? INPUT_INLINE_MAX_BYTES;
  const prefetchedBySlot = new Map(input.prefetched.map((entry) => [entry.inputSlot, entry]));
  const lines: string[] = [
    '## 本次运行的上游输入（真实结构与路径，禁止猜测文件名）',
    '请只读取下面列出的真实路径；不要猜 `input/config.json`、`input/data.json` 等不存在的文件。',
    '需要机器可读的完整清单时，读取 `/workspace/input/index.json`。',
    '',
  ];
  for (const [slot, entry] of entries) {
    const prefetched = prefetchedBySlot.get(slot);
    lines.push(`- 槽位 \`${slot}\`（类型 ${entry.type}）`);
    if (prefetched !== undefined) {
      const readablePath = `input/${prefetched.relativePath}`;
      lines.push(`  - 文件：\`${readablePath}\``);
      const isShortText =
        (entry.type === 'text' || entry.type === 'markdown') && entry.sizeBytes <= maxInline;
      if (isShortText) {
        const content = await readFile(join(options.inputDir, prefetched.relativePath), 'utf8').catch(
          () => undefined,
        );
        if (content !== undefined && content.trim() !== '') {
          lines.push('  - 内容：');
          lines.push('    ```');
          for (const contentLine of content.trim().split('\n')) lines.push(`    ${contentLine}`);
          lines.push('    ```');
        }
      }
    } else {
      lines.push(
        `  - 文件较大未预取（${entry.sizeBytes} 字节）；其可下载地址见 \`/workspace/input/index.json\` 中槽位 \`${slot}\` 的 downloadUrl。`,
      );
    }
  }
  return lines.join('\n');
}
