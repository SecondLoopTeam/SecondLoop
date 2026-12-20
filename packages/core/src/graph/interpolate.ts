/**
 * Runtime interpolation of the shared-settings reference syntax (Issue #33).
 *
 * Two namespaced tokens are recognised:
 *
 * - `{{param:key}}` — a shared parameter value.
 * - `{{asset:name}}` — a shared asset, resolving to a workspace-local path or a controlled
 *   reference (never an internal `sl://` path).
 *
 * `\{{` escapes an opening brace pair so a literal `{{` survives. Resolution is injected:
 * this module never reads a snapshot, a vault or the environment, which keeps it pure and
 * lets the executor decide which values are visible to a given step. A missing or empty value
 * is **not** an error — the resolver yields `undefined` and the original token is preserved,
 * with a warning describing why. The control plane turns those warnings into gentle operator
 * hints instead of failing the step.
 */

export interface InterpolateWarning {
  kind: 'param' | 'asset';
  /** The parameter key or asset name that could not be resolved. */
  key: string;
  reason: 'missing' | 'empty';
  /** The literal token that was left untouched, e.g. `{{param:brand}}`. */
  token: string;
}

export interface InterpolateResult {
  text: string;
  warnings: InterpolateWarning[];
}

/**
 * The value source injected by the caller. Either method may be omitted; an omitted resolver
 * behaves like "value not available" (missing), never a throw.
 */
export interface InterpolateResolver {
  resolveParam?(key: string): string | undefined | null;
  resolveAsset?(name: string): string | undefined | null;
}

interface ParsedToken {
  kind: 'param' | 'asset';
  key: string;
}

function parseToken(inner: string): ParsedToken | undefined {
  const trimmed = inner.trim();
  if (trimmed.startsWith('param:')) {
    const key = trimmed.slice('param:'.length).trim();
    if (key !== '') return { kind: 'param', key };
  } else if (trimmed.startsWith('asset:')) {
    const name = trimmed.slice('asset:'.length).trim();
    if (name !== '') return { kind: 'asset', key: name };
  }
  return undefined;
}

function resolveToken(
  parsed: ParsedToken,
  resolver: InterpolateResolver,
  token: string,
  warnings: InterpolateWarning[],
): string | undefined {
  const fn = parsed.kind === 'param' ? resolver.resolveParam : resolver.resolveAsset;
  const value = fn === undefined ? undefined : fn.call(resolver, parsed.key);
  if (value === undefined || value === null) {
    warnings.push({ kind: parsed.kind, key: parsed.key, reason: 'missing', token });
    return undefined;
  }
  if (value === '') {
    warnings.push({ kind: parsed.kind, key: parsed.key, reason: 'empty', token });
    return undefined;
  }
  return value;
}

/** Interpolate every `{{param:…}}` / `{{asset:…}}` token in `text`. */
export function interpolate(text: string, resolver: InterpolateResolver = {}): InterpolateResult {
  const warnings: InterpolateWarning[] = [];
  if (text === '') return { text, warnings };

  let out = '';
  let index = 0;
  while (index < text.length) {
    // `\{{` escapes the braces so the literal `{{` is emitted and the token is not resolved.
    if (text[index] === '\\' && text.startsWith('{{', index + 1)) {
      out += '{{';
      index += 3;
      continue;
    }
    if (text[index] === '{' && text[index + 1] === '{') {
      const close = text.indexOf('}}', index + 2);
      if (close !== -1) {
        const token = text.slice(index, close + 2);
        const parsed = parseToken(text.slice(index + 2, close));
        if (parsed !== undefined) {
          const resolved = resolveToken(parsed, resolver, token, warnings);
          out += resolved === undefined ? token : resolved;
          index = close + 2;
          continue;
        }
      }
    }
    out += text[index] ?? '';
    index += 1;
  }
  return { text: out, warnings };
}

export interface InterpolationReferences {
  /** Shared-parameter keys explicitly referenced. */
  params: Set<string>;
  /** Shared-asset names explicitly referenced. */
  assets: Set<string>;
}

/**
 * Collect the parameter keys and asset names a piece of text explicitly references.
 *
 * Used by the planner to compute a per-step referenced hash: a sensitive secret's version must
 * only invalidate the steps whose prompt/config actually names it. Escaped `\{{` tokens are
 * skipped, matching {@link interpolate}'s behaviour.
 */
export function collectInterpolationReferences(
  text: string | null | undefined,
): InterpolationReferences {
  const params = new Set<string>();
  const assets = new Set<string>();
  if (text === undefined || text === null || text === '') return { params, assets };

  let index = 0;
  while (index < text.length) {
    if (text[index] === '\\' && text.startsWith('{{', index + 1)) {
      index += 3;
      continue;
    }
    if (text[index] === '{' && text[index + 1] === '{') {
      const close = text.indexOf('}}', index + 2);
      if (close !== -1) {
        const parsed = parseToken(text.slice(index + 2, close));
        if (parsed !== undefined) {
          if (parsed.kind === 'param') params.add(parsed.key);
          else assets.add(parsed.key);
          index = close + 2;
          continue;
        }
      }
    }
    index += 1;
  }
  return { params, assets };
}
