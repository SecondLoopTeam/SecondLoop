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

/** One field in the output-manifest contract (key, type, enum, required flag). */
export interface ManifestFieldContract {
  readonly key: string;
  readonly type: 'number' | 'string' | 'array';
  readonly required: boolean;
  readonly description: string;
  readonly const?: unknown;
  readonly enum?: readonly string[];
  readonly items?: Readonly<Record<string, ManifestFieldContract>>;
}

interface ManifestArrayFieldContract extends ManifestFieldContract {
  readonly type: 'array';
  readonly items: Readonly<Record<string, ManifestFieldContract>>;
}

export interface OutputManifestContract {
  readonly schemaVersion: ManifestFieldContract;
  readonly summary: ManifestFieldContract;
  readonly artifacts: ManifestArrayFieldContract;
}

/**
 * The single source of truth for `/workspace/output/manifest.json`'s shape.
 *
 * Key names, types, the artifact type enum and required flags live here once: the validator
 * rejects against it, and the retry prompt is generated from it, so a field the validator
 * rejects is always named in the correction turn the model sees.
 */
export const OUTPUT_MANIFEST_CONTRACT: OutputManifestContract = {
  schemaVersion: {
    key: 'schemaVersion',
    type: 'number',
    required: true,
    const: 1,
    description: '固定为数字 1',
  },
  summary: {
    key: 'summary',
    type: 'string',
    required: true,
    description: '纯文本，不要写对象',
  },
  artifacts: {
    key: 'artifacts',
    type: 'array',
    required: true,
    description: '产出文件列表',
    items: {
      relativePath: {
        key: 'relativePath',
        type: 'string',
        required: true,
        description: '相对 output/ 的文件路径',
      },
      type: {
        key: 'type',
        type: 'string',
        required: true,
        enum: ARTIFACT_TYPES,
        description: '产物类型',
      },
      mimeType: {
        key: 'mimeType',
        type: 'string',
        required: true,
        description: 'MIME 类型',
      },
    },
  },
};

/** Human-readable required shape generated from {@link OUTPUT_MANIFEST_CONTRACT}. */
export function describeManifestContract(): string {
  const lines: string[] = [];
  const contractFields = Object.values(OUTPUT_MANIFEST_CONTRACT) as ManifestFieldContract[];
  for (const field of contractFields) {
    if (field.type === 'array' && field.items !== undefined) {
      const itemFields = Object.values(field.items) as ManifestFieldContract[];
      const itemKeys = itemFields.map((item) => item.key).join(', ');
      const itemDetails = itemFields
        .map((item) => `${item.key}: ${item.type}${item.required ? ' required' : ''}`)
        .join('; ');
      lines.push(
        `- ${field.key}: ${field.type}${field.required ? ' (required)' : ''} of objects, each with keys ${itemKeys} (${itemDetails}) — ${field.description}`,
      );
      for (const item of itemFields) {
        if (item.enum !== undefined) {
          lines.push(`  - ${item.key} must be one of: ${item.enum.join(', ')}`);
        }
      }
      continue;
    }
    const value =
      field.const !== undefined
        ? `${field.key}: ${String(field.const)}`
        : `${field.key}: ${field.type}`;
    lines.push(
      `- ${value}${field.required ? ' (required)' : ''} — ${field.description}`,
    );
  }
  return lines.join('\n');
}

/** A complete, valid manifest example generated from {@link OUTPUT_MANIFEST_CONTRACT}. */
export function manifestExample(): string {
  const example: Record<string, unknown> = {};
  const contractFields = Object.values(OUTPUT_MANIFEST_CONTRACT) as ManifestFieldContract[];
  for (const field of contractFields) {
    example[field.key] = exampleValueFor(field);
  }
  return JSON.stringify(example, null, 2);
}

function exampleValueFor(field: ManifestFieldContract): unknown {
  if (field.const !== undefined) return field.const;
  if (field.type === 'array' && field.items !== undefined) {
    const item: Record<string, unknown> = {};
    const itemFields = Object.values(field.items) as ManifestFieldContract[];
    for (const itemField of itemFields) {
      item[itemField.key] = exampleValueFor(itemField);
    }
    return [item];
  }
  if (field.enum !== undefined && field.enum.length > 0) return field.enum[0];
  if (field.key === 'summary') return '一句话说明本次产出';
  if (field.key === 'relativePath') return 'report.md';
  if (field.key === 'mimeType') return 'text/markdown';
  if (field.type === 'number') return 0;
  if (field.type === 'array') return [];
  return '';
}

const MANIFEST_ERROR_MESSAGES: ReadonlyArray<{
  readonly match: string;
  readonly message: string;
}> = [
  {
    match: `${OUTPUT_MANIFEST_CONTRACT.summary.key} must be a ${OUTPUT_MANIFEST_CONTRACT.summary.type}`,
    message: '结果清单的 summary 必须是纯文本字符串，当前写成了对象',
  },
  {
    match: `${OUTPUT_MANIFEST_CONTRACT.schemaVersion.key} must be ${String(OUTPUT_MANIFEST_CONTRACT.schemaVersion.const)}`,
    message: '结果清单的 schemaVersion 必须是 1',
  },
  {
    match: `${OUTPUT_MANIFEST_CONTRACT.artifacts.key} must be an ${OUTPUT_MANIFEST_CONTRACT.artifacts.type}`,
    message: '结果清单的 artifacts 必须是数组',
  },
  {
    match: 'cannot read output manifest',
    message: '没有找到 /workspace/output/manifest.json，本次步骤没有产出结果清单',
  },
];

/**
 * Translate a manifest validation/read failure into the Chinese operator-facing main
 * sentence. Unknown messages fall through unchanged; the raw English text is kept in the
 * failure payload's `details` for diagnosis.
 */
export function humanizeManifestError(message: string): string {
  for (const entry of MANIFEST_ERROR_MESSAGES) {
    if (message.includes(entry.match)) return entry.message;
  }
  return message;
}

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
  for (const field of Object.values(OUTPUT_MANIFEST_CONTRACT)) {
    const value = parsed[field.key];
    if (value === undefined && !field.required) continue;
    if (field.type === 'number') {
      if (typeof value !== 'number' || (field.const !== undefined && value !== field.const)) {
        throw new OutputManifestError(
          `${manifestPath}: ${field.key} must be ${String(field.const ?? field.type)}, got ${JSON.stringify(value)}`,
        );
      }
    } else if (field.type === 'string') {
      if (typeof value !== 'string') {
        throw new OutputManifestError(`${manifestPath}: ${field.key} must be a string`);
      }
    } else if (field.type === 'array') {
      if (!Array.isArray(value)) {
        throw new OutputManifestError(`${manifestPath}: ${field.key} must be an array`);
      }
    }
  }
  return parsed;
}

/** Validate each declared artifact, in order, with an index-qualified diagnostic. */
function validateArtifactList(
  parsed: Record<string, unknown>,
  manifestPath: string,
): DeclaredArtifact[] {
  const artifactsField = OUTPUT_MANIFEST_CONTRACT.artifacts;
  const raw = parsed[artifactsField.key];
  if (!Array.isArray(raw)) {
    throw new OutputManifestError(`${manifestPath}: ${artifactsField.key} must be an array`);
  }
  return raw.map((value, index) =>
    validateDeclaredArtifact(value, `${manifestPath}: ${artifactsField.key}[${index}]`),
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
  const itemFields = OUTPUT_MANIFEST_CONTRACT.artifacts.items;
  const relativePathField = itemFields['relativePath'];
  const typeField = itemFields['type'];
  const mimeTypeField = itemFields['mimeType'];
  if (relativePathField === undefined || typeField === undefined || mimeTypeField === undefined) {
    throw new OutputManifestError(`${where}: manifest contract is missing artifact fields`);
  }
  const relativePath = value[relativePathField.key];
  const type = value[typeField.key];
  const mimeType = value[mimeTypeField.key];
  const sizeBytes = value['sizeBytes'];
  const previewMeta = value['previewMeta'];

  if (
    relativePathField.type !== 'string' ||
    typeof relativePath !== 'string' ||
    relativePath === ''
  ) {
    throw new OutputManifestError(
      `${where}: ${relativePathField.key} must be a non-empty ${relativePathField.type}`,
    );
  }
  const allowedTypes = typeField.enum ?? [];
  if (typeField.type !== 'string' || typeof type !== 'string') {
    throw new OutputManifestError(
      `${where}: ${typeField.key} must be one of ${allowedTypes.join(', ')}, got ${JSON.stringify(type)}`,
    );
  }
  const normalizedType = normalizeArtifactType(type, value['mimeType'], relativePath);
  if (!allowedTypes.includes(normalizedType as ArtifactType)) {
    throw new OutputManifestError(
      `${where}: ${typeField.key} must be one of ${allowedTypes.join(', ')}, got ${JSON.stringify(type)}`,
    );
  }
  if (
    mimeTypeField.type !== 'string' ||
    typeof mimeType !== 'string' ||
    mimeType.trim() === ''
  ) {
    throw new OutputManifestError(
      `${where}: ${mimeTypeField.key} must be a non-empty ${mimeTypeField.type}`,
    );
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
