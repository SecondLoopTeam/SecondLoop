import { mkdir, open, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, join, posix } from 'node:path';
import type { ArtifactEnvelope, ArtifactType, BlackboardSnapshot } from '@secondloop/core';
import {
  interpolate,
  normalizeBlackboard,
  secretFileName,
  secretParamEnvName,
  secretParamKeys,
  sharedAssetFileName,
} from '@secondloop/core';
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
/** Shared workflow assets are pulled to `input/shared/<file>` (Issue #33). */
export const SHARED_DIR_NAME = 'shared';
/** The control-plane-written index of uploaded shared assets + signed download URLs. */
export const SHARED_INDEX_FILE_NAME = 'shared-index.json';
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

/** One uploaded shared asset entry in `shared-index.json`. */
export interface SharedIndexEntry {
  slotId: string;
  name: string;
  mimeType?: string;
  sizeBytes?: number;
  purpose?: string;
  storageUri?: string;
  downloadUrl: string;
  downloadHeaders?: Record<string, string>;
}

/** Keyed by `slotId`. */
export type SharedIndex = Record<string, SharedIndexEntry>;

/** One shared asset pulled into `input/shared/`. */
export interface PrefetchedShared {
  slotId: string;
  name: string;
  /** Path relative to `/workspace/input`. */
  relativePath: string;
  sizeBytes: number;
}

export interface WorkspaceInputReport {
  blackboard: BlackboardSnapshot;
  index: InputIndex;
  prefetched: PrefetchedInput[];
  deferred: DeferredInput[];
  /** Uploaded shared assets pulled to `input/shared/` (Issue #33). Absent when none. */
  shared?: PrefetchedShared[];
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
  const sharedIndex = await readSharedIndex(join(inputDir, SHARED_INDEX_FILE_NAME));

  const prefetchAll = options.manifest.frontmatter.prefetchInputs;
  const prefetched: PrefetchedInput[] = [];
  const deferred: DeferredInput[] = [];
  const taken = new Set<string>();
  // Slots whose resolved text/JSON body changed length: their `sizeBytes` must be synced back
  // into `/workspace/input/index.json` so the container-visible metadata matches the disk file.
  const indexSizeUpdates = new Map<string, number>();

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
    // Issue #145: a textual upstream body may carry `{{param:key}}` references (e.g. account.txt).
    // Resolve the explicitly referenced non-sensitive ones in the file we just landed, so the
    // value reaches the executor instead of the literal placeholder. Binary inputs are untouched.
    let sizeBytes = written;
    if (TEXTUAL_INPUT_TYPES.has(entry.type)) {
      sizeBytes = await resolveDownloadedInputBody(targetPath, entry.type, blackboard);
      if (sizeBytes !== written) {
        // Keep the in-memory index (and, below, the on-disk `index.json`) honest about the bytes.
        entry.sizeBytes = sizeBytes;
        indexSizeUpdates.set(inputSlot, sizeBytes);
      }
    }

    prefetched.push({
      inputSlot,
      artifactId: entry.artifactId,
      relativePath: posix.join(UPSTREAM_DIR_NAME, inputSlot, fileName),
      sizeBytes,
    });
  }

  if (indexSizeUpdates.size > 0) {
    await writeInputIndexSizes(inputDir, indexSizeUpdates);
  }

  // Issue #33: pull each uploaded shared asset to `input/shared/<sanitised-name>` so a browser
  // file upload / image reference / document read has a real local file, not an `sl://` URI.
  const shared: PrefetchedShared[] = [];
  const sharedEntries = Object.values(sharedIndex);
  if (sharedEntries.length > 0) {
    const sharedDir = join(inputDir, SHARED_DIR_NAME);
    await mkdir(sharedDir, { recursive: true });
    const sharedTaken = new Set<string>();
    for (const entry of sharedEntries) {
      if (entry.downloadUrl === '') continue;
      const fileName = uniqueSharedFileName(entry.name, sharedTaken);
      await downloadSharedToFile(entry, join(sharedDir, fileName));
      shared.push({
        slotId: entry.slotId,
        name: entry.name,
        relativePath: posix.join(SHARED_DIR_NAME, fileName),
        sizeBytes: entry.sizeBytes ?? 0,
      });
    }
  }

  return { blackboard, index, prefetched, deferred, shared };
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
  // Normalise to V2 so the caller (renderInputContext) can read params/assets/secretRefs.
  // A V1 snapshot with only `entries`/`assetUris` still reads back complete, with no secrets.
  return normalizeBlackboard(record);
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

/** Input media whose body is UTF-8 text we can safely resolve; binary types are never touched. */
const TEXTUAL_INPUT_TYPES: ReadonlySet<ArtifactType> = new Set<ArtifactType>([
  'text',
  'markdown',
  'json',
]);

/**
 * Resolve `{{param:key}}` tokens in a trusted text value against the run's frozen blackboard,
 * expanding only explicitly referenced non-sensitive shared parameters. A secret, missing or
 * empty value keeps its literal token so no sensitive plaintext is ever written to a file.
 *
 * Kept byte-identical to the copies in `sandbox.ts`, `routes.ts` and `harness.ts`: the File Write
 * Boundaries forbid adding a shared helper to `packages/core`, so every call site re-uses the
 * same core `interpolate` + `secretParamKeys` + `normalizeBlackboard` with this exact policy.
 */
function interpolateNonSecretParams(text: string, blackboard: BlackboardSnapshot): string {
  if (!text.includes('{{')) return text;
  const normalized = normalizeBlackboard(blackboard);
  const secretKeys = secretParamKeys(normalized);
  return interpolate(text, {
    resolveParam: (key) => {
      if (secretKeys.has(key)) return undefined;
      if (!Object.prototype.hasOwnProperty.call(normalized.entries, key)) return undefined;
      const value = normalized.entries[key];
      if (typeof value === 'string') return value;
      if (typeof value === 'number' || typeof value === 'boolean') return String(value);
      if (value === null || value === undefined) return undefined;
      return JSON.stringify(value);
    },
  }).text;
}

/**
 * Recursively resolve string leaves of a parsed JSON value. Arrays and **plain** objects keep
 * their shape; a non-plain object (e.g. `Date`, `Map`, class instance) and every non-string
 * primitive (number/boolean/null/undefined) keep their exact type. A `__proto__` key is written
 * as an own data property via `Object.defineProperty` (never the prototype setter) so it cannot
 * pollute the rebuilt object's prototype. Each original leaf is visited once, so a substituted
 * value that itself contains `{{param:...}}` is never re-scanned.
 */
function interpolateJsonValue(
  value: unknown,
  blackboard: BlackboardSnapshot,
  seen: WeakSet<object> = new WeakSet(),
): unknown {
  if (typeof value === 'string') return interpolateNonSecretParams(value, blackboard);
  if (Array.isArray(value)) {
    if (seen.has(value)) return value;
    seen.add(value);
    const out = value.map((item) => interpolateJsonValue(item, blackboard, seen));
    seen.delete(value);
    return out;
  }
  if (value !== null && typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    // Only plain objects are rebuilt; a Date or other non-plain object stays by reference.
    if (proto !== Object.prototype && proto !== null) return value;
    if (seen.has(value)) return value;
    seen.add(value);
    const out: Record<string, unknown> = proto === null ? Object.create(null) : {};
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      Object.defineProperty(out, key, {
        value: interpolateJsonValue(nested, blackboard, seen),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    seen.delete(value);
    return out;
  }
  return value;
}

/**
 * Resolve a downloaded textual input body. JSON is parsed and only its string leaves are
 * interpolated (structure/quotes/escapes stay valid); an unparsable JSON body falls back to plain
 * text. Returns the resolved text (unchanged when nothing matched).
 */
function resolveInputText(text: string, type: ArtifactType, blackboard: BlackboardSnapshot): string {
  if (!text.includes('{{')) return text;
  if (type === 'json') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      // Not valid JSON: treat it as ordinary text so a placeholder is still resolved safely.
      return interpolateNonSecretParams(text, blackboard);
    }
    return JSON.stringify(interpolateJsonValue(parsed, blackboard), null, 2);
  }
  return interpolateNonSecretParams(text, blackboard);
}

/** Resolve a landed textual upstream file in place and return its (possibly new) byte length. */
async function resolveDownloadedInputBody(
  targetPath: string,
  type: ArtifactType,
  blackboard: BlackboardSnapshot,
): Promise<number> {
  const raw = await readFile(targetPath, 'utf8');
  const resolved = resolveInputText(raw, type, blackboard);
  if (resolved === raw) return Buffer.byteLength(raw, 'utf8');
  const bytes = Buffer.from(resolved, 'utf8');
  await writeFile(targetPath, bytes);
  return bytes.byteLength;
}

/**
 * Persist rewritten byte lengths into `/workspace/input/index.json` so the metadata the container
 * reads agrees with the resolved text/JSON file now on disk. Only `sizeBytes` is patched; every
 * other field (including the already-resolved `summary`, and the provenance-only `inputHash`) is
 * left untouched. A missing/unparsable index is a no-op.
 */
async function writeInputIndexSizes(
  inputDir: string,
  sizes: ReadonlyMap<string, number>,
): Promise<void> {
  const filePath = join(inputDir, INPUT_INDEX_FILE_NAME);
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(filePath, 'utf8'));
  } catch {
    return;
  }
  if (!isRecord(parsed)) return;
  for (const [slot, size] of sizes) {
    const row = parsed[slot];
    if (isRecord(row)) row.sizeBytes = size;
  }
  await writeFile(filePath, JSON.stringify(parsed), 'utf8');
}

/**
 * Read `shared-index.json` if it exists.
 *
 * A missing file is not an error: an older control plane (or a step with no uploaded shared
 * asset) simply omits it. Each entry is validated defensively so one malformed row cannot
 * take down a whole step's input preparation.
 */
async function readSharedIndex(filePath: string): Promise<SharedIndex> {
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return {};
  }
  if (!isRecord(parsed)) return {};
  const index: SharedIndex = {};
  for (const [slotId, value] of Object.entries(parsed)) {
    if (!isRecord(value)) continue;
    const name = typeof value.name === 'string' && value.name !== '' ? value.name : slotId;
    const downloadUrl = typeof value.downloadUrl === 'string' ? value.downloadUrl : '';
    const entry: SharedIndexEntry = { slotId, name, downloadUrl };
    if (typeof value.mimeType === 'string' && value.mimeType !== '') entry.mimeType = value.mimeType;
    if (typeof value.sizeBytes === 'number' && Number.isFinite(value.sizeBytes)) {
      entry.sizeBytes = value.sizeBytes;
    }
    if (typeof value.purpose === 'string' && value.purpose !== '') entry.purpose = value.purpose;
    if (typeof value.storageUri === 'string' && value.storageUri !== '') {
      entry.storageUri = value.storageUri;
    }
    if (isRecord(value.downloadHeaders)) {
      entry.downloadHeaders = value.downloadHeaders as Record<string, string>;
    }
    index[slotId] = entry;
  }
  return index;
}

/** A path-safe, collision-free file name for one shared asset. */
function uniqueSharedFileName(name: string, taken: Set<string>): string {
  // The deterministic name is the single source of truth (shared with `sandbox.ts`, `deps.ts`
  // and `image-tool.ts`), so a Chinese asset keeps a stable, non-colliding path (Issue #33
  // P0-4). The taken-set suffix only guards the pathological duplicate-name case.
  const base = sharedAssetFileName(name);
  if (!taken.has(base)) {
    taken.add(base);
    return base;
  }
  for (let index = 2; ; index += 1) {
    const dot = base.lastIndexOf('.');
    const candidate =
      dot > 0 ? `${base.slice(0, dot)}-${String(index)}${base.slice(dot)}` : `${base}-${String(index)}`;
    if (!taken.has(candidate)) {
      taken.add(candidate);
      return candidate;
    }
  }
}

/**
 * Stream one shared asset to disk. Strict about the declared size when known (a truncated
 * shared reference file is a silent correctness bug), tolerant when it is absent.
 */
async function downloadSharedToFile(entry: SharedIndexEntry, targetPath: string): Promise<number> {
  const expected = entry.sizeBytes;
  const response = await fetch(entry.downloadUrl, {
    ...(entry.downloadHeaders === undefined ? {} : { headers: entry.downloadHeaders }),
  });
  if (!response.ok) {
    throw new WorkspaceInputError(
      `failed to fetch shared asset ${JSON.stringify(entry.name)} (${entry.downloadUrl}): HTTP ${response.status}`,
    );
  }
  if (response.body === null) {
    throw new WorkspaceInputError(
      `failed to fetch shared asset ${JSON.stringify(entry.name)} (${entry.downloadUrl}): empty body`,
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
      if (expected !== undefined && written > expected) {
        await reader.cancel();
        throw new WorkspaceInputError(
          `shared asset ${JSON.stringify(entry.name)} exceeded its declared ${expected}-byte size`,
        );
      }
      await handle.write(value);
    }
    if (expected !== undefined && written !== expected) {
      throw new WorkspaceInputError(
        `shared asset ${JSON.stringify(entry.name)} declared ${expected} bytes but delivered ${written}`,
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
/** Rendered summary of a workflow's shared parameters (Issue #33); '' when none. */
function renderSharedParams(blackboard: BlackboardSnapshot): string {
  const normalized = normalizeBlackboard(blackboard);
  if (normalized.params.length === 0) return '';
  const lines: string[] = ['## 共享参数（Shared parameters）'];
  for (const param of normalized.params) {
    if (param.secret) {
      const filled = normalized.secretRefs[param.key]?.filled === true;
      const envName = secretParamEnvName(param.key);
      const fileName = secretFileName(param.key);
      lines.push(
        `- ${param.key}: ${filled ? '已填值' : '待填写'}（敏感，值受控）；如需使用请读取环境变量 ${envName} 或文件 /workspace/input/secrets/${fileName}（仅本步骤显式引用时投递）`,
      );
    } else {
      const value = normalized.entries[param.key];
      const rendered =
        value === undefined
          ? '（待填写）'
          : typeof value === 'string'
            ? value
            : JSON.stringify(value);
      lines.push(`- ${param.key}: ${rendered}`);
    }
  }
  return lines.join('\n');
}

/** Rendered list of shared assets with their real local paths (Issue #33); '' when none. */
function renderSharedAssets(input: WorkspaceInputReport): string {
  const shared = input.shared ?? [];
  const normalized = normalizeBlackboard(input.blackboard);
  if (normalized.assets.length === 0 && shared.length === 0) return '';
  const bySlot = new Map(shared.map((entry) => [entry.slotId, entry]));
  const lines: string[] = ['## 共享素材（真实本地路径，可直接读取 / 上传 / 生图参考）'];
  for (const asset of normalized.assets) {
    const prefetched = bySlot.get(asset.slotId);
    const meta: string[] = [];
    if (asset.mimeType !== undefined) meta.push(asset.mimeType);
    if (asset.sizeBytes !== undefined) meta.push(`${asset.sizeBytes} bytes`);
    if (asset.purpose !== undefined) meta.push(`用途：${asset.purpose}`);
    const descriptor = meta.length > 0 ? `（${meta.join('，')}）` : '';
    if (prefetched !== undefined) {
      lines.push(`- ${asset.name}${descriptor}：\`/workspace/input/${prefetched.relativePath}\``);
    } else if (asset.uploaded) {
      lines.push(`- ${asset.name}${descriptor}（已上传；本地文件不可用，仅提供元信息）`);
    } else {
      lines.push(`- ${asset.name}${descriptor}（待上传）`);
    }
  }
  for (const entry of shared) {
    if (!normalized.assets.some((asset) => asset.slotId === entry.slotId)) {
      lines.push(`- ${entry.name}：\`/workspace/input/${entry.relativePath}\``);
    }
  }
  return lines.join('\n');
}

export async function renderInputContext(
  input: WorkspaceInputReport,
  options: RenderInputContextOptions,
): Promise<string> {
  const entries = Object.entries(input.index);
  const maxInline = options.maxInlineBytes ?? INPUT_INLINE_MAX_BYTES;
  const blocks: string[] = [];

  if (entries.length > 0) {
    const prefetchedBySlot = new Map(input.prefetched.map((entry) => [entry.inputSlot, entry]));
    const lines: string[] = [
      '## 本次运行的上游输入（真实结构与路径，禁止猜测文件名）',
      '请只读取下面列出的真实路径；不要猜 `input/config.json`、`input/data.json` 等不存在的文件。',
      '需要机器可读的完整清单时，读取 `/workspace/input/index.json`。',
      '脚本内请优先使用相对路径或 `process.env.SECONDLOOP_WORKSPACE_DIR` 拼接路径；工具层仍会自动把 `/workspace` 映射到真实工作区。',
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
    blocks.push(lines.join('\n'));
  }

  const paramsBlock = renderSharedParams(input.blackboard);
  if (paramsBlock !== '') blocks.push(paramsBlock);
  const sharedBlock = renderSharedAssets(input);
  if (sharedBlock !== '') blocks.push(sharedBlock);

  return blocks.join('\n\n');
}
