import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  Cardinality,
  DataTypeSpec,
  ExecutionTier,
  FieldKind,
  MediaKind,
  PortSpec,
  SkillRole,
} from '@secondloop/core';
import { SkillManifestError } from './skill-manifest-error.js';
import { ARTIFACT_TYPES } from './artifact-types.js';
import { parseFlowSequence, parseScalar, stripInlineComment } from './skill-manifest-scalars.js';

/**
 * SKILL.md frontmatter parsing.
 *
 * `@earendil-works/pi-agent-core` does not parse SKILL.md, so this layer is ours. The
 * frontmatter is a deliberately small YAML subset (plain/quoted scalars, flow sequences,
 * block sequences, one level of nested mappings, comments). Anything outside that subset
 * is rejected with a file/line diagnostic instead of degrading to an empty value: a Skill
 * whose `allowedTools` were silently dropped is a security-relevant misread, not a
 * formatting nit.
 *
 * The port and config declarations nest, so the block parser is a second, small grammar:
 * indentation decides nesting, a line either opens a mapping entry or a sequence item, and
 * the port/config readers validate their own key sets against it.
 */

export { SkillManifestError } from './skill-manifest-error.js';

export const SKILL_FILE_NAME = 'SKILL.md';

/** One declared config field of a Skill, with the default a step's config is merged onto. */
export interface ConfigSchemaField {
  key: string;
  label: string;
  /** JSON-schema-ish primitive; reused from core's FieldKind. */
  type: FieldKind;
  required: boolean;
  /** Default merged under the node's own config. */
  default?: unknown;
  description?: string;
}

export interface SkillFrontmatter {
  name: string;
  description: string;
  /** Public-step role; defaults to `business` when the key is absent. */
  role: SkillRole;
  /** Opt-in prefetch of upstream artifacts regardless of size. Defaults to false. */
  prefetchInputs: boolean;
  /** Declared tool allow-list. Empty when the key is absent. */
  allowedTools: string[];
  /** `fast` is one model turn with no sandbox; `agentic` is the sandboxed tool loop. */
  executionTier: ExecutionTier;
  inputs: PortSpec[];
  outputs: PortSpec[];
  configSchema: ConfigSchemaField[];
}

export interface SkillManifest {
  filePath: string;
  frontmatter: SkillFrontmatter;
  /** Everything after the closing `---`, headings intact. */
  body: string;
  /** 1-based line number the body starts on. */
  bodyStartLine: number;
}

interface SourceLine {
  readonly text: string;
  readonly line: number;
}

interface SequenceItem {
  readonly value: string;
  readonly line: number;
}

/**
 * One frontmatter entry. `sequence` is non-null for block sequences; otherwise `scalar`
 * holds the raw value text (possibly the empty string for `key:` with no value). `block`
 * keeps the raw indented lines so the nested readers (ports, config schema) can parse
 * their own grammar instead of forcing it through the scalar/sequence shape.
 */
interface FrontmatterEntry {
  readonly key: string;
  readonly line: number;
  readonly scalar: string | null;
  readonly sequence: readonly SequenceItem[] | null;
  readonly block: readonly SourceLine[];
}

/** One line of a nested block: its indentation width, and its content with it stripped. */
interface BlockLine {
  readonly indent: number;
  readonly text: string;
  readonly line: number;
}

/**
 * One node of a nested block. At most one of `scalar`, `mapping` and `sequence` is set; a
 * node with none of them is an empty value, i.e. `key:` with nothing beneath it.
 */
interface BlockValue {
  readonly scalar: string | null;
  readonly mapping: ReadonlyMap<string, BlockValue> | null;
  readonly sequence: readonly BlockValue[] | null;
  readonly line: number;
}

interface BlockCursor {
  readonly lines: readonly BlockLine[];
  index: number;
}

const DELIMITER = '---';
/**
 * Plain keys cover both top-level names and canonical field-path keys (`videos[].link`,
 * `videos[].link.host`, `videos.link`) so a port's `requiredFields` mapping round-trips the
 * canonical path spelling from `@secondloop/core`'s type contract.
 */
const KEY_PATTERN =
  /^([A-Za-z_][A-Za-z0-9_-]*(?:\[\])?(?:\.[A-Za-z_][A-Za-z0-9_-]*(?:\[\])?)*)\s*:(.*)$/u;
const SEQUENCE_ITEM_PATTERN = /^-(?:\s+(.*))?$/;

const MEDIA_KINDS: readonly MediaKind[] = ARTIFACT_TYPES;
const CARDINALITIES: readonly Cardinality[] = ['single', 'list'];
const FIELD_KINDS: readonly FieldKind[] = ['string', 'number', 'boolean', 'array', 'object'];
const EXECUTION_TIERS: readonly ExecutionTier[] = ['fast', 'agentic'];
const SKILL_ROLES: readonly SkillRole[] = ['business', 'base', 'meta'];

const PORT_KEYS = ['slot', 'label', 'required', 'dataType'] as const;
const DATA_TYPE_KEYS = [
  'media',
  'cardinality',
  'semanticTag',
  'requiredFields',
  'mediaConstraints',
] as const;
const MEDIA_CONSTRAINT_KEYS = ['aspectRatio', 'mimeTypes'] as const;
const CONFIG_FIELD_KEYS = ['key', 'label', 'type', 'required', 'default', 'description'] as const;

export function parseSkillManifest(raw: string, filePath: string): SkillManifest {
  const lines = raw.split(/\r?\n/);
  const first = lines[0];
  if (first === undefined || first.trim() !== DELIMITER) {
    throw new SkillManifestError(
      'missing YAML frontmatter: the file must start with a "---" line',
      filePath,
      1,
    );
  }

  let closingIndex = -1;
  for (let index = 1; index < lines.length; index += 1) {
    const text = lines[index];
    if (text !== undefined && text.trim() === DELIMITER) {
      closingIndex = index;
      break;
    }
  }
  if (closingIndex === -1) {
    throw new SkillManifestError(
      'unterminated YAML frontmatter: no closing "---" line',
      filePath,
      1,
    );
  }

  const frontmatterLines: SourceLine[] = [];
  for (let index = 1; index < closingIndex; index += 1) {
    frontmatterLines.push({ text: lines[index] ?? '', line: index + 1 });
  }

  return {
    filePath,
    frontmatter: buildFrontmatter(parseEntries(frontmatterLines, filePath), filePath),
    body: lines.slice(closingIndex + 1).join('\n'),
    bodyStartLine: closingIndex + 2,
  };
}

/** Read `<skillDir>/SKILL.md` and parse it. */
export async function loadSkillManifest(skillDir: string): Promise<SkillManifest> {
  const filePath = join(skillDir, SKILL_FILE_NAME);
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (error) {
    throw new SkillManifestError(`cannot read skill manifest: ${describeError(error)}`, filePath);
  }
  return parseSkillManifest(raw, filePath);
}

/** The SKILL.md body, ready to be injected as a system message. */
export function renderSystemMessage(manifest: SkillManifest): string {
  return manifest.body.trim();
}

/**
 * Merge a skill's declared config defaults under the node's own overrides.
 *
 * Overrides win, and an override for a key the skill never declared survives untouched:
 * dropping it would silently discard what the operator typed.
 */
export function mergeConfigDefaults(
  fields: readonly ConfigSchemaField[],
  overrides: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = {};
  for (const field of fields) {
    if (field.default !== undefined) merged[field.key] = field.default;
  }
  return { ...merged, ...overrides };
}

function parseEntries(lines: readonly SourceLine[], filePath: string): FrontmatterEntry[] {
  const entries: FrontmatterEntry[] = [];
  const seen = new Set<string>();
  let index = 0;

  while (index < lines.length) {
    const current = lines[index];
    if (current === undefined) break;
    const trimmed = current.text.trim();
    if (trimmed === '' || trimmed.startsWith('#')) {
      index += 1;
      continue;
    }

    const parsedKey = parseKeyLine(current.text, filePath, current.line);
    if (parsedKey === null) {
      throw new SkillManifestError(
        `invalid frontmatter line ${JSON.stringify(trimmed)}: expected "key: value"`,
        filePath,
        current.line,
      );
    }
    const key = parsedKey.key;
    if (seen.has(key)) {
      throw new SkillManifestError(
        `duplicate frontmatter key ${JSON.stringify(key)}`,
        filePath,
        current.line,
      );
    }
    seen.add(key);

    const rawValue = stripInlineComment(parsedKey.rawValue).trim();
    index += 1;

    const block: SourceLine[] = [];
    if (rawValue === '') {
      // Trailing blank and comment lines belong to the block only if an indented line
      // follows them; rewinding to `blockEnd` keeps them from being swallowed.
      let cursor = index;
      let blockEnd = index;
      while (cursor < lines.length) {
        const candidate = lines[cursor];
        if (candidate === undefined) break;
        const candidateText = candidate.text.trim();
        if (candidateText === '' || candidateText.startsWith('#')) {
          cursor += 1;
          continue;
        }
        if (!isBlockLine(candidate.text)) break;
        block.push(candidate);
        cursor += 1;
        blockEnd = cursor;
      }
      index = blockEnd;
    }

    if (rawValue !== '') {
      entries.push({
        key,
        line: current.line,
        scalar: parseScalar(rawValue, filePath, current.line),
        sequence: null,
        block: [],
      });
      continue;
    }

    const sequence: SequenceItem[] = [];
    for (const line of block) {
      const item = parseSequenceItem(line.text.trim());
      if (item === null) break;
      sequence.push({ value: parseScalar(item, filePath, line.line), line: line.line });
    }
    // A flat sequence is the only block shape the scalar readers understand; anything
    // nested stays in `block` so the port/config readers own their own grammar.
    const flatSequence = block.length > 0 && sequence.length === block.length;

    entries.push({
      key,
      line: current.line,
      scalar: block.length === 0 ? '' : null,
      sequence: flatSequence ? sequence : null,
      block,
    });
  }

  return entries;
}

/** A line that belongs to the block of the key above it: indented, or a sequence item. */
function isBlockLine(text: string): boolean {
  return /^\s/.test(text) || parseSequenceItem(text.trim()) !== null;
}

function isSequenceLine(text: string): boolean {
  return SEQUENCE_ITEM_PATTERN.test(text);
}

function parseSequenceItem(trimmed: string): string | null {
  const match = SEQUENCE_ITEM_PATTERN.exec(trimmed);
  return match === null ? null : (match[1] ?? '');
}

function buildFrontmatter(
  entries: readonly FrontmatterEntry[],
  filePath: string,
): SkillFrontmatter {
  return {
    name: readRequiredScalar(entries, 'name', filePath),
    description: readRequiredScalar(entries, 'description', filePath),
    role: readRole(entries, filePath),
    prefetchInputs: readOptionalBoolean(entries, 'prefetchInputs', filePath),
    allowedTools: readOptionalStringArray(entries, 'allowedTools', filePath),
    executionTier: readExecutionTier(entries, filePath),
    inputs: readPorts(entries, 'inputs', filePath),
    outputs: readPorts(entries, 'outputs', filePath),
    configSchema: readConfigSchema(entries, filePath),
  };
}

function findEntry(
  entries: readonly FrontmatterEntry[],
  key: string,
): FrontmatterEntry | undefined {
  return entries.find((candidate) => candidate.key === key);
}

function readRequiredScalar(
  entries: readonly FrontmatterEntry[],
  key: string,
  filePath: string,
): string {
  const entry = findEntry(entries, key);
  if (entry === undefined) {
    throw new SkillManifestError(
      `missing required frontmatter key ${JSON.stringify(key)}`,
      filePath,
      1,
    );
  }
  if (entry.sequence !== null) {
    throw new SkillManifestError(
      `frontmatter key ${JSON.stringify(key)} must be a scalar, not a sequence`,
      filePath,
      entry.line,
    );
  }
  const value = (entry.scalar ?? '').trim();
  if (value === '') {
    throw new SkillManifestError(
      `frontmatter key ${JSON.stringify(key)} must not be empty`,
      filePath,
      entry.line,
    );
  }
  return value;
}

function readOptionalBoolean(
  entries: readonly FrontmatterEntry[],
  key: string,
  filePath: string,
): boolean {
  const entry = findEntry(entries, key);
  if (entry === undefined) return false;
  if (entry.sequence !== null) {
    throw new SkillManifestError(
      `frontmatter key ${JSON.stringify(key)} must be "true" or "false", not a sequence`,
      filePath,
      entry.line,
    );
  }
  const value = (entry.scalar ?? '').trim();
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new SkillManifestError(
    `frontmatter key ${JSON.stringify(key)} must be "true" or "false", got ${JSON.stringify(value)}`,
    filePath,
    entry.line,
  );
}

function readOptionalStringArray(
  entries: readonly FrontmatterEntry[],
  key: string,
  filePath: string,
): string[] {
  const entry = findEntry(entries, key);
  if (entry === undefined) return [];

  if (entry.sequence !== null) {
    return entry.sequence.map((item) => {
      const value = item.value.trim();
      if (value === '') {
        throw new SkillManifestError(
          `frontmatter key ${JSON.stringify(key)} has an empty list item`,
          filePath,
          item.line,
        );
      }
      return value;
    });
  }

  if (entry.block.length > 0) {
    throw new SkillManifestError(
      `frontmatter key ${JSON.stringify(key)} must be a sequence of scalars, not nested content`,
      filePath,
      entry.block[0]?.line ?? entry.line,
    );
  }

  const value = (entry.scalar ?? '').trim();
  if (value === '') return [];
  if (value.startsWith('[')) return parseFlowSequence(value, filePath, entry.line);
  throw new SkillManifestError(
    `frontmatter key ${JSON.stringify(key)} must be a block sequence or flow sequence`,
    filePath,
    entry.line,
  );
}

function readExecutionTier(
  entries: readonly FrontmatterEntry[],
  filePath: string,
): ExecutionTier {
  const entry = findEntry(entries, 'executionTier');
  if (entry === undefined) return 'agentic';
  if (entry.sequence !== null || entry.block.length > 0) {
    throw new SkillManifestError(
      'frontmatter key "executionTier" must be a scalar, not a sequence or a nested block',
      filePath,
      entry.line,
    );
  }
  const value = (entry.scalar ?? '').trim();
  const tier = EXECUTION_TIERS.find((candidate) => candidate === value);
  if (tier === undefined) {
    throw new SkillManifestError(
      `frontmatter key "executionTier" must be one of ${EXECUTION_TIERS.join(', ')}, got ${JSON.stringify(value)}`,
      filePath,
      entry.line,
    );
  }
  return tier;
}

function readRole(entries: readonly FrontmatterEntry[], filePath: string): SkillRole {
  const entry = findEntry(entries, 'role');
  if (entry === undefined) return 'business';
  if (entry.sequence !== null || entry.block.length > 0) {
    throw new SkillManifestError(
      'frontmatter key "role" must be a scalar, not a sequence or a nested block',
      filePath,
      entry.line,
    );
  }
  const value = (entry.scalar ?? '').trim();
  const role = SKILL_ROLES.find((candidate) => candidate === value);
  if (role === undefined) {
    throw new SkillManifestError(
      `frontmatter key "role" must be one of ${SKILL_ROLES.join(', ')}, got ${JSON.stringify(value)}`,
      filePath,
      entry.line,
    );
  }
  return role;
}

function readPorts(
  entries: readonly FrontmatterEntry[],
  key: 'inputs' | 'outputs',
  filePath: string,
): PortSpec[] {
  const items = readSequenceEntry(entries, key, filePath);
  return items.map((item) => parsePort(item, key, filePath));
}

function readConfigSchema(
  entries: readonly FrontmatterEntry[],
  filePath: string,
): ConfigSchemaField[] {
  const items = readSequenceEntry(entries, 'configSchema', filePath);
  return items.map((item) => parseConfigField(item, filePath));
}

/**
 * The block sequence under one top-level key.
 *
 * `key: []` is an explicit empty list, which is the only inline form accepted: a
 * one-item flow sequence would make `inputs: [brief]` look like a port declaration.
 */
function readSequenceEntry(
  entries: readonly FrontmatterEntry[],
  key: string,
  filePath: string,
): readonly BlockValue[] {
  const entry = findEntry(entries, key);
  if (entry === undefined) return [];

  if (entry.block.length > 0) {
    const node = parseBlockValue(entry.block, filePath);
    if (node.sequence === null) {
      throw new SkillManifestError(
        `frontmatter key ${JSON.stringify(key)} must be a block sequence`,
        filePath,
        node.line,
      );
    }
    return node.sequence;
  }

  const value = (entry.scalar ?? '').trim();
  if (value === '' || value === '[]') return [];
  throw new SkillManifestError(
    `frontmatter key ${JSON.stringify(key)} must be a block sequence, got the inline value ${JSON.stringify(value)}`,
    filePath,
    entry.line,
  );
}

function parsePort(node: BlockValue, key: string, filePath: string): PortSpec {
  const where = `${key} entry`;
  const mapping = mappingOf(node, where, filePath);
  rejectUnknownKeys(mapping, PORT_KEYS, where, filePath);

  const slot = readRequiredString(mapping, 'slot', where, node.line, filePath);
  const label = readRequiredString(mapping, 'label', where, node.line, filePath);
  // Scoped by slot from here on: a manifest with six ports must say which one is broken,
  // and `inputs entry "required"` names a key, not a location.
  const scoped = `${key} entry ${JSON.stringify(slot)}`;
  const required = readRequiredBoolean(mapping, 'required', scoped, node.line, filePath);
  const dataTypeNode = mapping.get('dataType');
  if (dataTypeNode === undefined) {
    throw new SkillManifestError(
      `${scoped} is missing required key "dataType"`,
      filePath,
      node.line,
    );
  }

  return {
    slot,
    label,
    required,
    dataType: parseDataType(dataTypeNode, scoped, filePath),
  };
}

function parseDataType(node: BlockValue, where: string, filePath: string): DataTypeSpec {
  const scoped = `${where} dataType`;
  const mapping = mappingOf(node, scoped, filePath);
  rejectUnknownKeys(mapping, DATA_TYPE_KEYS, scoped, filePath);

  const media = readRequiredEnum<MediaKind>(mapping, 'media', MEDIA_KINDS, scoped, node.line, filePath);
  const cardinality = readRequiredEnum<Cardinality>(
    mapping,
    'cardinality',
    CARDINALITIES,
    scoped,
    node.line,
    filePath,
  );
  const dataType: DataTypeSpec = { media, cardinality };

  const semanticTag = mapping.get('semanticTag');
  if (semanticTag !== undefined && !isEmptyNode(semanticTag)) {
    const value = scalarOf(semanticTag, `${scoped} semanticTag`, filePath).trim();
    if (value === '') {
      throw new SkillManifestError(`${scoped} semanticTag must not be empty`, filePath, semanticTag.line);
    }
    dataType.semanticTag = value;
  }

  const requiredFields = mapping.get('requiredFields');
  if (requiredFields !== undefined && !isEmptyNode(requiredFields)) {
    dataType.requiredFields = readRequiredFields(requiredFields, scoped, filePath);
  }

  const mediaConstraints = mapping.get('mediaConstraints');
  if (mediaConstraints !== undefined && !isEmptyNode(mediaConstraints)) {
    dataType.mediaConstraints = readMediaConstraints(mediaConstraints, scoped, filePath);
  }

  return dataType;
}

function normalizeRequiredFieldKey(raw: string): string {
  // Same canonicalization as `normalizeFieldPath` in core's `graph/data-type.ts`.
  return raw.trim().toLowerCase();
}

/**
 * Plain field paths are the parser's unquoted key grammar. Anything else (digit-leading,
 * spaces, colons, ...) is still a legal core path, so the renderers quote it and the parser
 * decodes it back byte-for-byte instead of silently rejecting a valid contract.
 */
const PLAIN_FIELD_KEY_PATTERN =
  /^[A-Za-z_][A-Za-z0-9_-]*(?:\[\])?(?:\.[A-Za-z_][A-Za-z0-9_-]*(?:\[\])?)*$/u;

/** Render one `requiredFields` key in a spelling `parseSkillManifest` reads back unchanged. */
export function formatSkillFieldKey(field: string): string {
  const trimmed = field.trim();
  if (trimmed === '') throw new Error('requiredFields key must not be empty');
  return PLAIN_FIELD_KEY_PATTERN.test(trimmed) ? trimmed : JSON.stringify(trimmed);
}

function readRequiredFields(
  node: BlockValue,
  where: string,
  filePath: string,
): Record<string, FieldKind> {
  const scoped = `${where} requiredFields`;
  const mapping = mappingOf(node, scoped, filePath);
  const fields: Record<string, FieldKind> = {};
  const seen = new Set<string>();
  for (const [field, fieldNode] of mapping) {
    const fieldKey = field.trim();
    const normalizedField = normalizeRequiredFieldKey(field);
    if (fieldKey === '') {
      throw new SkillManifestError(
        `${scoped} has an empty field key`,
        filePath,
        fieldNode.line,
      );
    }
    if (seen.has(normalizedField)) {
      throw new SkillManifestError(
        `${scoped} has duplicate field key ${JSON.stringify(fieldKey)}`,
        filePath,
        fieldNode.line,
      );
    }
    seen.add(normalizedField);
    const value = scalarOf(fieldNode, `${scoped} ${JSON.stringify(field)}`, filePath).trim();
    const kind = FIELD_KINDS.find((candidate) => candidate === value);
    if (kind === undefined) {
      throw new SkillManifestError(
        `${scoped} ${JSON.stringify(field)} must be one of ${FIELD_KINDS.join(', ')}, got ${JSON.stringify(value)}`,
        filePath,
        fieldNode.line,
      );
    }
    // Keep the operator's spelling so `videos[].likeCount` survives a publish/parse round-trip;
    // `normalizeRequiredFieldKey` above only governs duplicate detection (core compares paths
    // case-insensitively too, but it writes the original spelling back).
    fields[fieldKey] = kind;
  }
  return fields;
}

function readMediaConstraints(
  node: BlockValue,
  where: string,
  filePath: string,
): NonNullable<DataTypeSpec['mediaConstraints']> {
  const scoped = `${where} mediaConstraints`;
  const mapping = mappingOf(node, scoped, filePath);
  rejectUnknownKeys(mapping, MEDIA_CONSTRAINT_KEYS, scoped, filePath);
  const constraints: NonNullable<DataTypeSpec['mediaConstraints']> = {};

  const aspectRatio = mapping.get('aspectRatio');
  if (aspectRatio !== undefined) {
    const value = scalarOf(aspectRatio, `${scoped} aspectRatio`, filePath).trim();
    if (value === '') {
      throw new SkillManifestError(`${scoped} aspectRatio must not be empty`, filePath, aspectRatio.line);
    }
    constraints.aspectRatio = value;
  }

  const mimeTypes = mapping.get('mimeTypes');
  if (mimeTypes !== undefined) {
    constraints.mimeTypes = readStringList(mimeTypes, `${scoped} mimeTypes`, filePath);
  }

  return constraints;
}

function parseConfigField(node: BlockValue, filePath: string): ConfigSchemaField {
  const where = 'configSchema entry';
  const mapping = mappingOf(node, where, filePath);
  rejectUnknownKeys(mapping, CONFIG_FIELD_KEYS, where, filePath);

  const key = readRequiredString(mapping, 'key', where, node.line, filePath);
  const label = readRequiredString(mapping, 'label', where, node.line, filePath);
  const type = readRequiredEnum<FieldKind>(mapping, 'type', FIELD_KINDS, where, node.line, filePath);
  const scoped = `${where} ${JSON.stringify(key)}`;
  const required = readRequiredBoolean(mapping, 'required', scoped, node.line, filePath);

  const field: ConfigSchemaField = { key, label, type, required };

  const defaultNode = mapping.get('default');
  if (defaultNode !== undefined) {
    field.default = parseDefault(defaultNode, type, scoped, filePath);
  }

  const description = mapping.get('description');
  if (description !== undefined) {
    field.description = scalarOf(description, `${scoped} description`, filePath);
  }

  return field;
}

/** Parse a `default` by the field's declared `type`, never by guessing from the text. */
function parseDefault(node: BlockValue, type: FieldKind, where: string, filePath: string): unknown {
  const raw = scalarOf(node, `${where} default`, filePath).trim();

  switch (type) {
    case 'string':
      return raw;
    case 'number': {
      const value = Number(raw);
      if (raw === '' || !Number.isFinite(value)) {
        throw new SkillManifestError(
          `${where} default must be a finite number, got ${JSON.stringify(raw)}`,
          filePath,
          node.line,
        );
      }
      return value;
    }
    case 'boolean':
      if (raw === 'true') return true;
      if (raw === 'false') return false;
      throw new SkillManifestError(
        `${where} default must be "true" or "false", got ${JSON.stringify(raw)}`,
        filePath,
        node.line,
      );
    case 'array': {
      const parsed = parseJson(raw, `${where} default`, node.line, filePath);
      if (!Array.isArray(parsed)) {
        throw new SkillManifestError(
          `${where} default must be a JSON array, got ${JSON.stringify(raw)}`,
          filePath,
          node.line,
        );
      }
      return parsed;
    }
    case 'object': {
      const parsed = parseJson(raw, `${where} default`, node.line, filePath);
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new SkillManifestError(
          `${where} default must be a JSON object, got ${JSON.stringify(raw)}`,
          filePath,
          node.line,
        );
      }
      return parsed;
    }
  }
}

function parseJson(raw: string, where: string, line: number, filePath: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new SkillManifestError(`${where} is not valid JSON: ${JSON.stringify(raw)}`, filePath, line);
  }
}

function readStringList(node: BlockValue, where: string, filePath: string): string[] {
  if (node.sequence !== null) {
    return node.sequence.map((item) => {
      const value = scalarOf(item, where, filePath).trim();
      if (value === '') {
        throw new SkillManifestError(`${where} has an empty list item`, filePath, item.line);
      }
      return value;
    });
  }

  const raw = scalarOf(node, where, filePath).trim();
  if (raw === '') return [];
  if (raw.startsWith('[')) return parseFlowSequence(raw, where, node.line);
  throw new SkillManifestError(`${where} must be a block sequence or a flow sequence`, filePath, node.line);
}

function mappingOf(node: BlockValue, where: string, filePath: string): ReadonlyMap<string, BlockValue> {
  if (node.mapping === null) {
    throw new SkillManifestError(`${where} must be a mapping of keys to values`, filePath, node.line);
  }
  return node.mapping;
}

function scalarOf(node: BlockValue, where: string, filePath: string): string {
  if (node.scalar === null) {
    throw new SkillManifestError(`${where} must be a scalar value`, filePath, node.line);
  }
  return node.scalar;
}

function rejectUnknownKeys(
  mapping: ReadonlyMap<string, BlockValue>,
  allowed: readonly string[],
  where: string,
  filePath: string,
): void {
  for (const [key, node] of mapping) {
    if (allowed.includes(key)) continue;
    throw new SkillManifestError(
      `${where} has unknown key ${JSON.stringify(key)}; expected one of ${allowed.join(', ')}`,
      filePath,
      node.line,
    );
  }
}

function readRequiredString(
  mapping: ReadonlyMap<string, BlockValue>,
  key: string,
  where: string,
  mappingLine: number,
  filePath: string,
): string {
  const node = mapping.get(key);
  if (node === undefined) {
    throw new SkillManifestError(
      `${where} is missing required key ${JSON.stringify(key)}`,
      filePath,
      mappingLine,
    );
  }
  const value = scalarOf(node, `${where} ${JSON.stringify(key)}`, filePath).trim();
  if (value === '') {
    throw new SkillManifestError(
      `${where} ${JSON.stringify(key)} must not be empty`,
      filePath,
      node.line,
    );
  }
  return value;
}

function readRequiredBoolean(
  mapping: ReadonlyMap<string, BlockValue>,
  key: string,
  where: string,
  mappingLine: number,
  filePath: string,
): boolean {
  const node = mapping.get(key);
  if (node === undefined) {
    throw new SkillManifestError(
      `${where} is missing required key ${JSON.stringify(key)}`,
      filePath,
      mappingLine,
    );
  }
  const value = scalarOf(node, `${where} ${JSON.stringify(key)}`, filePath).trim();
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new SkillManifestError(
    `${where} ${JSON.stringify(key)} must be "true" or "false", got ${JSON.stringify(value)}`,
    filePath,
    node.line,
  );
}

function readRequiredEnum<T extends string>(
  mapping: ReadonlyMap<string, BlockValue>,
  key: string,
  allowed: readonly T[],
  where: string,
  mappingLine: number,
  filePath: string,
): T {
  const node = mapping.get(key);
  if (node === undefined) {
    throw new SkillManifestError(
      `${where} is missing required key ${JSON.stringify(key)}`,
      filePath,
      mappingLine,
    );
  }
  const value = scalarOf(node, `${where} ${JSON.stringify(key)}`, filePath).trim();
  const match = allowed.find((candidate) => candidate === value);
  if (match === undefined) {
    throw new SkillManifestError(
      `${where} ${JSON.stringify(key)} must be one of ${allowed.join(', ')}, got ${JSON.stringify(value)}`,
      filePath,
      node.line,
    );
  }
  return match;
}

function toBlockLines(lines: readonly SourceLine[]): BlockLine[] {
  return lines.map((line) => {
    const indent = line.text.length - line.text.trimStart().length;
    return { indent, text: line.text.slice(indent).trimEnd(), line: line.line };
  });
}

function parseBlockValue(lines: readonly SourceLine[], filePath: string): BlockValue {
  const cursor: BlockCursor = { lines: toBlockLines(lines), index: 0 };
  const value = parseNode(cursor, filePath);
  const leftover = cursor.lines[cursor.index];
  if (leftover !== undefined) {
    throw new SkillManifestError(
      `unexpected indentation at ${JSON.stringify(leftover.text)}`,
      filePath,
      leftover.line,
    );
  }
  return value;
}

function parseNode(cursor: BlockCursor, filePath: string): BlockValue {
  const first = cursor.lines[cursor.index];
  if (first === undefined) {
    throw new SkillManifestError('expected a nested block', filePath);
  }
  if (isSequenceLine(first.text)) return parseSequenceNode(cursor, filePath);
  if (parseKeyLine(first.text, filePath, first.line) !== null) {
    return parseMappingNode(cursor, first.indent, filePath);
  }

  cursor.index += 1;
  return {
    scalar: parseScalar(first.text, filePath, first.line),
    mapping: null,
    sequence: null,
    line: first.line,
  };
}

function parseSequenceNode(cursor: BlockCursor, filePath: string): BlockValue {
  const first = cursor.lines[cursor.index];
  if (first === undefined) {
    throw new SkillManifestError('expected a nested block', filePath);
  }
  const indent = first.indent;
  const items: BlockValue[] = [];

  while (cursor.index < cursor.lines.length) {
    const line = cursor.lines[cursor.index];
    if (line === undefined || line.indent !== indent || !isSequenceLine(line.text)) break;

    const match = SEQUENCE_ITEM_PATTERN.exec(line.text);
    const rest = (match?.[1] ?? '').trimEnd();
    // Column where the item's content starts, so `- key: value` lines up with the
    // item's other keys on the following lines.
    const contentIndent = line.indent + (line.text.length - rest.length);
    cursor.index += 1;

    if (rest === '') {
      const next = cursor.lines[cursor.index];
      items.push(
        next === undefined || next.indent <= line.indent
          ? emptyNode(line.line)
          : parseNode(cursor, filePath),
      );
      continue;
    }

    if (parseKeyLine(rest, filePath, line.line) !== null) {
      items.push(
        parseMappingNode(cursor, contentIndent, filePath, { text: rest, line: line.line }),
      );
      continue;
    }

    items.push({
      scalar: parseScalar(rest, filePath, line.line),
      mapping: null,
      sequence: null,
      line: line.line,
    });
  }

  return { scalar: null, mapping: null, sequence: items, line: first.line };
}

function parseMappingNode(
  cursor: BlockCursor,
  indent: number,
  filePath: string,
  inlineFirst?: { readonly text: string; readonly line: number },
): BlockValue {
  const mapping = new Map<string, BlockValue>();
  const firstLine = inlineFirst?.line ?? cursor.lines[cursor.index]?.line ?? 1;

  const readEntry = (text: string, entryLine: number): void => {
    const parsedKey = parseKeyLine(text, filePath, entryLine);
    if (parsedKey === null) {
      throw new SkillManifestError(
        `invalid frontmatter line ${JSON.stringify(text)}: expected "key: value"`,
        filePath,
        entryLine,
      );
    }
    const key = parsedKey.key;
    if (mapping.has(key)) {
      throw new SkillManifestError(
        `duplicate frontmatter key ${JSON.stringify(key)}`,
        filePath,
        entryLine,
      );
    }

    const raw = stripInlineComment(parsedKey.rawValue).trim();
    if (raw !== '') {
      mapping.set(key, {
        scalar: parseScalar(raw, filePath, entryLine),
        mapping: null,
        sequence: null,
        line: entryLine,
      });
      return;
    }

    const next = cursor.lines[cursor.index];
    if (next === undefined) {
      mapping.set(key, emptyNode(entryLine));
      return;
    }
    if (next.indent > indent) {
      mapping.set(key, parseNode(cursor, filePath));
      return;
    }
    if (next.indent === indent && isSequenceLine(next.text)) {
      mapping.set(key, parseSequenceNode(cursor, filePath));
      return;
    }
    mapping.set(key, emptyNode(entryLine));
  };

  if (inlineFirst !== undefined) readEntry(inlineFirst.text, inlineFirst.line);

  while (cursor.index < cursor.lines.length) {
    const current = cursor.lines[cursor.index];
    if (current === undefined || current.indent !== indent || isSequenceLine(current.text)) break;
    cursor.index += 1;
    readEntry(current.text, current.line);
  }

  return { scalar: null, mapping, sequence: null, line: firstLine };
}

interface ParsedKeyLine {
  readonly key: string;
  readonly rawValue: string;
}

/**
 * Split one `key: value` line into its key and raw value. Plain keys may be canonical field
 * paths; keys wrapped in `"…"` or `'…'` are decoded with the same scalar grammar as values so
 * a serializer can quote a path that would otherwise be ambiguous.
 */
function parseKeyLine(text: string, filePath: string, line: number): ParsedKeyLine | null {
  const first = text[0];
  if (first === '"' || first === "'") {
    let end = 1;
    let closed = false;
    for (; end < text.length; end += 1) {
      const char = text[end] ?? '';
      if (first === '"' && char === '\\') {
        end += 1;
        continue;
      }
      if (char === first) {
        if (first === "'" && text[end + 1] === "'") {
          end += 1;
          continue;
        }
        closed = true;
        break;
      }
    }
    if (!closed) return null;
    const after = text.slice(end + 1).trimStart();
    if (!after.startsWith(':')) return null;
    const key = parseScalar(text.slice(0, end + 1), filePath, line);
    if (key.trim() === '') return null;
    return { key, rawValue: after.slice(1) };
  }
  const match = KEY_PATTERN.exec(text);
  if (match === null) return null;
  return { key: match[1] ?? '', rawValue: match[2] ?? '' };
}

function emptyNode(line: number): BlockValue {
  return { scalar: '', mapping: null, sequence: null, line };
}

function isEmptyNode(node: BlockValue): boolean {
  return node.mapping === null && node.sequence === null && (node.scalar ?? '') === '';
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
