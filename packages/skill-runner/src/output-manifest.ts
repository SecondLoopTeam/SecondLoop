import { readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, posix, resolve, sep } from 'node:path';
import type { ArtifactType, OutputManifest } from '@secondloop/core';
import { ARTIFACT_TYPES } from './artifact-types.js';

/**
 * `/workspace/output/manifest.json` validation and safe collection.
 *
 * This is the trust boundary between an untrusted Skill process and the control plane, so
 * every rejection here is deliberate: a Skill that can name `../../etc/passwd`, smuggle a
 * symlink out of its output directory, or declare one path twice must fail the whole node
 * rather than have a subset of its files uploaded.
 */

export const OUTPUT_MANIFEST_FILE_NAME = 'manifest.json';

/**
 * A manifest artifact as written by the Skill. `sizeBytes` is not part of
 * `OutputManifestArtifact`, but a Skill may declare it; when it does it must match the disk.
 */
export interface DeclaredArtifact {
  relativePath: string;
  type: ArtifactType;
  mimeType: string;
  sizeBytes?: number;
  previewMeta?: Record<string, unknown>;
}

/** One file the control plane may upload. */
export interface CollectableArtifact {
  relativePath: string;
  absolutePath: string;
  type: ArtifactType;
  mimeType: string;
  sizeBytes: number;
  previewMeta?: Record<string, unknown>;
}

export interface ValidatedOutput {
  manifest: OutputManifest;
  artifacts: CollectableArtifact[];
}

export class OutputManifestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OutputManifestError';
  }
}

export interface CollectOutputOptions {
  /** The `/workspace/output` directory. */
  outputDir: string;
  /**
   * Runtime metrics for the manifest.
   *
   * These are facts only the harness observes — how many steps the agent took and how
   * long it ran — so the Skill cannot supply them and must not be asked to invent them.
   * When passed they override whatever the manifest declared.
   */
  metrics?: OutputManifestMetrics;
}

export type OutputManifestMetrics = OutputManifest['metrics'];

/** Read and validate `<outputDir>/manifest.json`, returning only safely collectable files. */
export async function collectOutput(
  options: CollectOutputOptions,
): Promise<ValidatedOutput> {
  const manifestPath = join(options.outputDir, OUTPUT_MANIFEST_FILE_NAME);
  const raw = await readManifestText(manifestPath);
  return validateOutputManifest(raw, options.outputDir, manifestPath, options.metrics);
}

/** Validate manifest text against `outputDir` without reading the file from disk. */
export async function validateOutputManifest(
  raw: string,
  outputDir: string,
  manifestPath: string,
  measuredMetrics?: OutputManifestMetrics,
): Promise<ValidatedOutput> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (error) {
    throw new OutputManifestError(
      `${manifestPath}: invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const record = validateManifestEnvelope(parsed, manifestPath);
  const declaredArtifacts = validateArtifactList(record, manifestPath);
  const manifest: OutputManifest = {
    schemaVersion: 1,
    summary: record.summary as string,
    artifacts: declaredArtifacts.map((artifact) => ({
      relativePath: artifact.relativePath,
      type: artifact.type,
      mimeType: artifact.mimeType,
      ...(artifact.previewMeta === undefined ? {} : { previewMeta: artifact.previewMeta }),
    })),
    metrics: measuredMetrics ?? validateMetrics(record.metrics, manifestPath),
  };
  const realOutputDir = await resolveRealOutputDir(outputDir, manifestPath);

  const artifacts: CollectableArtifact[] = [];
  const seen = new Set<string>();

  for (const [index, declared] of declaredArtifacts.entries()) {
    const where = `${manifestPath}: artifacts[${index}]`;
    const relativePath = declared.relativePath;
    assertSafeRelativePath(relativePath, where);

    const dedupeKey = posix.normalize(relativePath);
    if (seen.has(dedupeKey)) {
      throw new OutputManifestError(
        `${where}: duplicate relativePath ${JSON.stringify(relativePath)}`,
      );
    }
    seen.add(dedupeKey);

    const absolutePath = await resolveContainedFile(
      realOutputDir,
      relativePath,
      where,
    );
    const info = await stat(absolutePath);
    if (!info.isFile()) {
      throw new OutputManifestError(
        `${where}: ${JSON.stringify(relativePath)} is not a regular file`,
      );
    }
    if (declared.sizeBytes !== undefined && declared.sizeBytes !== info.size) {
      throw new OutputManifestError(
        `${where}: ${JSON.stringify(relativePath)} declares sizeBytes=${declared.sizeBytes} but is ${info.size} bytes on disk`,
      );
    }

    const collectable: CollectableArtifact = {
      relativePath,
      absolutePath,
      type: declared.type,
      mimeType: declared.mimeType,
      sizeBytes: info.size,
    };
    if (declared.previewMeta !== undefined) {
      collectable.previewMeta = declared.previewMeta;
    }
    artifacts.push(collectable);
  }

  return { manifest, artifacts };
}

async function readManifestText(manifestPath: string): Promise<string> {
  try {
    return await readFile(manifestPath, 'utf8');
  } catch (error) {
    throw new OutputManifestError(
      `${manifestPath}: cannot read output manifest: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function validateManifestEnvelope(
  parsed: unknown,
  manifestPath: string,
): Record<string, unknown> {
  if (!isRecord(parsed)) {
    throw new OutputManifestError(`${manifestPath}: manifest must be a JSON object`);
  }
  if (parsed.schemaVersion !== 1) {
    throw new OutputManifestError(
      `${manifestPath}: schemaVersion must be 1, got ${JSON.stringify(parsed.schemaVersion)}`,
    );
  }
  if (typeof parsed.summary !== 'string') {
    throw new OutputManifestError(`${manifestPath}: summary must be a string`);
  }
  return parsed;
}

/** Validate each declared artifact, in order, with an index-qualified diagnostic. */
function validateArtifactList(
  parsed: Record<string, unknown>,
  manifestPath: string,
): DeclaredArtifact[] {
  const raw = parsed.artifacts;
  if (!Array.isArray(raw)) {
    throw new OutputManifestError(`${manifestPath}: artifacts must be an array`);
  }
  return raw.map((value, index) =>
    validateDeclaredArtifact(value, `${manifestPath}: artifacts[${index}]`),
  );
}

/**
 * Deterministically map a common, security-neutral semantic alias onto a canonical media kind.
 *
 * Skills repeatedly wrote `data` for a JSON file and `report` for a Markdown report; those
 * names carry no security meaning, so normalising them keeps the whole run from failing on
 * naming alone. Path traversal, symlink containment, duplicate paths and size checks below are
 * deliberately untouched.
 */
function normalizeArtifactType(
  rawType: string,
  mimeType: unknown,
  relativePath: string,
): string {
  const normalized = rawType.trim().toLowerCase();
  if (ARTIFACT_TYPES.includes(normalized as ArtifactType)) return normalized;
  if (normalized === 'data') {
    const dot = relativePath.lastIndexOf('.');
    const extension = dot < 0 ? '' : relativePath.slice(dot).toLowerCase();
    const mime = typeof mimeType === 'string' ? mimeType.toLowerCase() : '';
    if (
      extension === '.csv' ||
      extension === '.tsv' ||
      extension === '.txt' ||
      mime === 'text/csv' ||
      mime.startsWith('text/plain')
    ) {
      return 'text';
    }
    return 'json';
  }
  if (normalized === 'report' || normalized === 'md') return 'markdown';
  if (normalized === 'txt') return 'text';
  return rawType;
}

function validateDeclaredArtifact(value: unknown, where: string): DeclaredArtifact {
  if (!isRecord(value)) {
    throw new OutputManifestError(`${where}: artifact must be a JSON object`);
  }
  const { relativePath, type, mimeType, sizeBytes, previewMeta } = value;

  if (typeof relativePath !== 'string' || relativePath === '') {
    throw new OutputManifestError(`${where}: relativePath must be a non-empty string`);
  }
  const normalizedType =
    typeof type === 'string' ? normalizeArtifactType(type, mimeType, relativePath) : type;
  if (typeof normalizedType !== 'string' || !ARTIFACT_TYPES.includes(normalizedType as ArtifactType)) {
    throw new OutputManifestError(
      `${where}: type must be one of ${ARTIFACT_TYPES.join(', ')}, got ${JSON.stringify(type)}`,
    );
  }
  if (typeof mimeType !== 'string' || mimeType.trim() === '') {
    throw new OutputManifestError(`${where}: mimeType must be a non-empty string`);
  }
  if (
    sizeBytes !== undefined &&
    (typeof sizeBytes !== 'number' || !Number.isInteger(sizeBytes) || sizeBytes < 0)
  ) {
    throw new OutputManifestError(`${where}: sizeBytes must be a non-negative integer`);
  }
  if (previewMeta !== undefined && !isRecord(previewMeta)) {
    throw new OutputManifestError(`${where}: previewMeta must be a JSON object when present`);
  }

  const artifact: DeclaredArtifact = {
    relativePath,
    type: normalizedType as ArtifactType,
    mimeType,
  };
  if (typeof sizeBytes === 'number') artifact.sizeBytes = sizeBytes;
  if (previewMeta !== undefined) artifact.previewMeta = previewMeta;
  return artifact;
}

function validateMetrics(value: unknown, manifestPath: string): OutputManifest['metrics'] {
  if (!isRecord(value)) {
    throw new OutputManifestError(`${manifestPath}: metrics must be a JSON object`);
  }
  const required = [
    'promptTokens',
    'completionTokens',
    'sandboxSeconds',
    'modelCalls',
    'stepsUsed',
    'durationMs',
  ] as const;

  for (const key of required) {
    const metric = value[key];
    if (typeof metric !== 'number' || !Number.isInteger(metric) || metric < 0) {
      throw new OutputManifestError(
        `${manifestPath}: metrics.${key} must be a non-negative integer, got ${JSON.stringify(metric)}`,
      );
    }
  }

  const estimatedCostUsdMicros = value.estimatedCostUsdMicros;
  if (
    estimatedCostUsdMicros !== undefined &&
    (typeof estimatedCostUsdMicros !== 'number' ||
      !Number.isInteger(estimatedCostUsdMicros) ||
      estimatedCostUsdMicros < 0)
  ) {
    throw new OutputManifestError(
      `${manifestPath}: metrics.estimatedCostUsdMicros must be a non-negative integer when present`,
    );
  }

  const metrics: OutputManifest['metrics'] = {
    promptTokens: value.promptTokens as number,
    completionTokens: value.completionTokens as number,
    sandboxSeconds: value.sandboxSeconds as number,
    modelCalls: value.modelCalls as number,
    stepsUsed: value.stepsUsed as number,
    durationMs: value.durationMs as number,
  };
  if (typeof estimatedCostUsdMicros === 'number') {
    metrics.estimatedCostUsdMicros = estimatedCostUsdMicros;
  }
  return metrics;
}

/**
 * Reject anything that is not a plain relative path inside the output directory, before
 * touching the filesystem: absolute paths, `..` segments, drive letters, NUL bytes, and
 * backslashes (the sandbox contract is POSIX; a backslash would be a traversal on Windows).
 */
function assertSafeRelativePath(relativePath: string, where: string): void {
  const label = JSON.stringify(relativePath);
  if (relativePath.includes('\0')) {
    throw new OutputManifestError(`${where}: ${label} contains a NUL byte`);
  }
  if (/^[A-Za-z]:/.test(relativePath)) {
    throw new OutputManifestError(`${where}: ${label} must not carry a drive letter`);
  }
  if (relativePath.includes('\\')) {
    throw new OutputManifestError(`${where}: ${label} must use POSIX separators, not backslashes`);
  }
  if (isAbsolute(relativePath) || relativePath.startsWith('/')) {
    throw new OutputManifestError(`${where}: ${label} must be relative, not absolute`);
  }
  for (const segment of relativePath.split('/')) {
    if (segment === '..') {
      throw new OutputManifestError(`${where}: ${label} must not contain ".." path segments`);
    }
    if (segment === '') {
      throw new OutputManifestError(`${where}: ${label} must not contain empty path segments`);
    }
  }
}

async function resolveRealOutputDir(outputDir: string, manifestPath: string): Promise<string> {
  try {
    return await realpath(outputDir);
  } catch (error) {
    throw new OutputManifestError(
      `${manifestPath}: cannot resolve output directory ${outputDir}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Resolve the declared path and confirm the *real* file still sits under the *real* output
 * directory. The prefix comparison happens after `realpath`, so a symlinked file or a
 * symlinked parent directory that escapes the workspace is rejected.
 */
async function resolveContainedFile(
  realOutputDir: string,
  relativePath: string,
  where: string,
): Promise<string> {
  const candidate = resolve(realOutputDir, relativePath);
  let realCandidate: string;
  try {
    realCandidate = await realpath(candidate);
  } catch (error) {
    throw new OutputManifestError(
      `${where}: ${JSON.stringify(relativePath)} does not exist or cannot be resolved: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const prefix = realOutputDir.endsWith(sep) ? realOutputDir : realOutputDir + sep;
  if (realCandidate !== realOutputDir && !realCandidate.startsWith(prefix)) {
    throw new OutputManifestError(
      `${where}: ${JSON.stringify(relativePath)} resolves outside the output directory (${realCandidate})`,
    );
  }
  return realCandidate;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
