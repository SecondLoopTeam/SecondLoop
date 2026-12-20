import type { BlackboardSnapshotV2, LightTransformOp } from '../contracts/graph.js';
import type { InterpolateResolver, InterpolateWarning } from './interpolate.js';
import { interpolate } from './interpolate.js';

/**
 * The three deterministic data actions a light step may perform.
 *
 * These exist so that the common glue work — pulling three fields out of a note,
 * concatenating two inputs, re-serialising something — does not require a skill directory,
 * a container and a model turn. They are deliberately a *closed* set: arbitrary scripts
 * and general control-flow operators are out of scope for this milestone, and a "run this
 * JS snippet" hole would make the canvas a code execution surface.
 *
 * Every function here is pure and total: same inputs, same output, no I/O, no throws on
 * shape mismatch that could have been reported instead.
 */

export interface TransformInput {
  /** Which input slot this value arrived on. */
  slot: string;
  /** The artifact's parsed content: text, or already-parsed JSON, or a bundle descriptor. */
  value: unknown;
}

export interface TransformContext {
  /** Step-level config, already merged with the step's own overrides. */
  config: Record<string, unknown>;
  /** Global blackboard entries, so a format action can interpolate an operator value. */
  blackboard: Record<string, unknown>;
  /**
   * The normalised V2 blackboard (Issue #33). Optional so existing callers that only pass
   * `entries` keep compiling; when present, `merge_inputs` / `format_transform` interpolate
   * `{{param:key}}` / `{{asset:name}}` against it via {@link TransformContext.resolver}.
   */
  sharedBlackboard?: BlackboardSnapshotV2;
  /**
   * Resolves `{{param:key}}` / `{{asset:name}}` for the text branches. Injected by the
   * executor so only explicitly referenced (and permitted) values resolve; omitted means the
   * transforms leave every token untouched.
   */
  resolver?: InterpolateResolver;
}

export interface TransformResult {
  value: unknown;
  /** Media kind the result should be stored as, so the port contract can be honoured. */
  media: 'markdown' | 'text' | 'json';
  /** Interpolation warnings (missing/empty tokens left literal) for the caller to surface. */
  warnings?: InterpolateWarning[];
}

/**
 * Interpolate a string through the injected resolver, collecting any warnings.
 *
 * Returns the original text unchanged when no resolver is wired, so a context built the old
 * way (only `config` + `blackboard`) behaves exactly as before.
 */
function interpolateText(
  text: string,
  context: TransformContext,
  warnings: InterpolateWarning[],
): string {
  if (context.resolver === undefined || text === '') return text;
  const result = interpolate(text, context.resolver);
  warnings.push(...result.warnings);
  return result.text;
}

export class TransformError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TransformError';
  }
}

/**
 * Run one built-in transform.
 *
 * `merge_inputs` and `format_transform` are defined here; `extract_fields` needs a
 * projection spec, which is passed through `config`.
 */
export function runBuiltinTransform(
  op: LightTransformOp,
  inputs: readonly TransformInput[],
  context: TransformContext,
): TransformResult {
  switch (op) {
    case 'extract_fields':
      return extractFields(inputs, context);
    case 'merge_inputs':
      return mergeInputs(inputs, context);
    case 'format_transform':
      return formatTransform(inputs, context);
  }
}

/**
 * Project named fields out of a structured input into a new object.
 *
 * `config.fields` is either an array of keys (keep the same names) or an object mapping
 * output name to input key, which is the shape that lets a step rename `coverPrompt` to
 * `prompt` for the node below it.
 */
function extractFields(
  inputs: readonly TransformInput[],
  context: TransformContext,
): TransformResult {
  const source = inputs[0];
  if (source === undefined) {
    throw new TransformError('extract_fields needs one input to read fields from');
  }
  const record = asRecord(source.value, 'extract_fields input');

  const spec = context.config['fields'];
  if (spec === undefined) {
    throw new TransformError('extract_fields needs config.fields naming what to keep');
  }

  const projection: Record<string, string> = {};
  if (Array.isArray(spec)) {
    for (const key of spec) {
      if (typeof key !== 'string' || key === '') {
        throw new TransformError('config.fields entries must be non-empty strings');
      }
      projection[key] = key;
    }
  } else if (typeof spec === 'object' && spec !== null) {
    for (const [target, source_key] of Object.entries(spec as Record<string, unknown>)) {
      if (typeof source_key !== 'string' || source_key === '') {
        throw new TransformError(`config.fields["${target}"] must name a source field`);
      }
      projection[target] = source_key;
    }
  } else {
    throw new TransformError('config.fields must be an array of keys or an object of renames');
  }

  const result: Record<string, unknown> = {};
  const missing: string[] = [];
  for (const [target, from] of Object.entries(projection)) {
    if (record[from] === undefined) {
      missing.push(from);
      continue;
    }
    result[target] = record[from];
  }
  // A projection that silently drops a field produces a downstream artifact that looks
  // complete and is not, so a missing field is reported rather than skipped.
  if (missing.length > 0) {
    throw new TransformError(`extract_fields could not find ${missing.join(', ')} in the input`);
  }
  return { value: result, media: 'json' };
}

/**
 * Concatenate several inputs into one document, in slot order.
 *
 * Text and JSON inputs are both accepted: JSON is rendered as pretty-printed text rather
 * than `[object Object]`, because the usual reason to merge a note and a brief is to hand
 * both to a model as prose.
 */
function mergeInputs(
  inputs: readonly TransformInput[],
  context: TransformContext,
): TransformResult {
  if (inputs.length === 0) throw new TransformError('merge_inputs needs at least one input');

  const warnings: InterpolateWarning[] = [];
  const separator = interpolateText(readSeparator(context.config['separator']), context, warnings);
  const sorted = [...inputs].sort((left, right) => left.slot.localeCompare(right.slot));

  const parts = sorted.map((input) => renderForMerge(input.value));
  const header = context.config['header'];
  const body = parts.join(separator);
  const rawText =
    typeof header === 'string' && header !== '' ? `${header}${separator}${body}` : body;
  const text = interpolateText(rawText, context, warnings);

  return { value: text, media: 'markdown', ...(warnings.length === 0 ? {} : { warnings }) };
}

/**
 * Re-serialise one input into the configured media kind.
 *
 * This is the "make the shape match the port" action: a JSON artifact becomes markdown for
 * a prose port, or markdown becomes a JSON string field for a structured port.
 */
function formatTransform(
  inputs: readonly TransformInput[],
  context: TransformContext,
): TransformResult {
  const source = inputs[0];
  if (source === undefined) throw new TransformError('format_transform needs one input');

  const target = context.config['as'];
  if (target !== 'markdown' && target !== 'text' && target !== 'json') {
    throw new TransformError(
      'format_transform needs config.as to be one of "markdown", "text" or "json"',
    );
  }

  if (target === 'json') {
    const field = context.config['field'];
    if (typeof field === 'string' && field !== '') {
      // Wrapping under a named field is what makes a plain-text input usable by a
      // structured consumer: the consumer needs a key, not a bare string.
      return { value: { [field]: source.value }, media: 'json' };
    }
    if (typeof source.value === 'string') {
      return { value: { text: source.value }, media: 'json' };
    }
    asRecord(source.value, 'format_transform input');
    return { value: source.value, media: 'json' };
  }

  const warnings: InterpolateWarning[] = [];
  const rawText =
    typeof source.value === 'string'
      ? source.value
      : typeof source.value === 'object' && source.value !== null
        ? JSON.stringify(source.value, null, 2)
        : String(source.value);
  // Only the text branches interpolate; a `json` target keeps its structured shape so a
  // `{{...}}` inside data is never silently rewritten.
  const text = interpolateText(rawText, context, warnings);
  return { value: text, media: target, ...(warnings.length === 0 ? {} : { warnings }) };
}

function readSeparator(raw: unknown): string {
  if (raw === undefined) return '\n\n';
  if (typeof raw !== 'string') throw new TransformError('config.separator must be a string');
  return raw;
}

function renderForMerge(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'object' && value !== null) return JSON.stringify(value, null, 2);
  return String(value);
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TransformError(`${label} must be a JSON object`);
  }
  return value as Record<string, unknown>;
}

/** The config keys each op reads, so the step drawer can render a real form. */
export const TRANSFORM_CONFIG_KEYS: Record<LightTransformOp, readonly string[]> = {
  extract_fields: ['fields'],
  merge_inputs: ['separator', 'header'],
  format_transform: ['as', 'field'],
};
