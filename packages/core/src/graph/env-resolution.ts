/**
 * The single pure environment-reference resolver (Issue #47 §1 / §3).
 *
 * Every runtime / builder path that needs to know "where does `KEY` come from" calls this —
 * there is exactly one precedence rule and it must be byte-for-byte identical everywhere:
 *
 *     step explicit  >  workflow shared parameter (#33)  >  global environment variable
 *
 * It performs **no IO**: callers supply the already-loaded candidates for each layer and get
 * back which layer wins plus the `kind` / opaque `ref` to resolve the value from. Secret values
 * are never touched here — only the pointer that says where the value lives.
 *
 * Pure TypeScript only: no Node builtins, no database.
 */
import type { GraphIR, StepNode } from '../contracts/graph.js';
import type { EnvKind } from '../ports/environment.js';
import { normalizeBlackboard } from './blackboard.js';

/** The precedence layer a key resolved to. */
export type EnvironmentResolutionSource = 'step' | 'workflow' | 'global';

/**
 * One candidate definition for a key at a given layer.
 *
 * `ref` is opaque to this function: for a secret it is the vault pointer (`env.<uuid>`); for a
 * plain value it is the store key. The caller supplies it, so a step literal, a workflow
 * parameter and a global row can all be expressed with the same shape.
 */
export interface EnvironmentRefCandidate {
  kind: EnvKind;
  ref: string;
}

/**
 * The step-level layer.
 *
 * `config.envBindings[key]` present means the step explicitly pinned this variable, which is
 * the highest-precedence layer. A step with no binding for the key simply omits it.
 */
export interface EnvironmentStepConfig {
  envBindings?: Record<string, EnvironmentRefCandidate>;
}

/** Input to {@link resolveEnvironmentRef}. All layers are pre-loaded; no IO is performed. */
export interface ResolveEnvironmentRefParams {
  key: string;
  /** Step-level explicit bindings (`config.envBindings`). Highest precedence. */
  stepConfig?: EnvironmentStepConfig | null;
  /** Workflow shared-parameter (#33) definitions keyed by env key. Middle precedence. */
  workflowParams?: Readonly<Record<string, EnvironmentRefCandidate>> | null;
  /** Global environment variables keyed by env key. Lowest precedence. */
  globalMeta?: Readonly<Record<string, EnvironmentRefCandidate>> | null;
}

/** Which layer won, the key's kind, and the opaque ref to resolve the value from. */
export interface ResolveEnvironmentRefResult {
  source: EnvironmentResolutionSource;
  kind: EnvKind;
  ref: string;
}

function lookup(
  table: Readonly<Record<string, EnvironmentRefCandidate>> | null | undefined,
  key: string,
): EnvironmentRefCandidate | undefined {
  if (table === null || table === undefined) return undefined;
  // `Object.prototype.hasOwnProperty` avoids treating inherited members (e.g. `constructor`)
  // as a configured variable.
  return Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined;
}

/**
 * Resolve which layer supplies `key`, or `null` when no layer defines it.
 *
 * `null` is the fail-closed signal a caller turns into a "required variable missing" preflight
 * finding. The returned `kind` / `ref` identify the value to fetch from the winning layer.
 */
export function resolveEnvironmentRef(
  params: ResolveEnvironmentRefParams,
): ResolveEnvironmentRefResult | null {
  const { key, stepConfig, workflowParams, globalMeta } = params;
  if (key === '') return null;

  const stepBinding = stepConfig?.envBindings
    ? lookup(stepConfig.envBindings, key)
    : undefined;
  if (stepBinding !== undefined) {
    return { source: 'step', kind: stepBinding.kind, ref: stepBinding.ref };
  }

  const workflowBinding = lookup(workflowParams, key);
  if (workflowBinding !== undefined) {
    return { source: 'workflow', kind: workflowBinding.kind, ref: workflowBinding.ref };
  }

  const globalBinding = lookup(globalMeta, key);
  if (globalBinding !== undefined) {
    return { source: 'global', kind: globalBinding.kind, ref: globalBinding.ref };
  }

  return null;
}


/**
 * Collect the keys explicitly referenced via `{{env:KEY}}` in a piece of text.
 *
 * Mirrors the shared interpolation token scanner (including the `\{{` escape) so an escaped
 * token is never treated as a real reference (and therefore never authorises a secret read or
 * shows up as a missing variable).
 */
export function collectEnvReferences(text: string | null | undefined): Set<string> {
  const keys = new Set<string>();
  if (text === undefined || text === null || text === '') return keys;
  let index = 0;
  while (index < text.length) {
    if (text[index] === '\\' && text.startsWith('{{', index + 1)) {
      index += 3;
      continue;
    }
    if (text[index] === '{' && text[index + 1] === '{') {
      const close = text.indexOf('}}', index + 2);
      if (close !== -1) {
        const inner = text.slice(index + 2, close).trim();
        if (inner.startsWith('env:')) {
          const key = inner.slice('env:'.length).trim();
          if (key !== '') keys.add(key);
          index = close + 2;
          continue;
        }
      }
    }
    index += 1;
  }
  return keys;
}

/** Where a missing environment/secret binding was referenced from. */
export type MissingEnvBindingSource = 'envBindings' | 'envReference' | 'secretRefs';

/** One structured missing-variable gap returned by {@link evaluateMissingEnvBindings}. */
export interface MissingEnvBindingGap {
  key: string;
  kind: EnvKind;
  source: MissingEnvBindingSource;
  /** Present when the gap came from a specific step node's config / referenced text. */
  nodeId?: string;
  reason: string;
}

/**
 * The metadata shape this pure check needs from the workspace environment store. Structurally
 * satisfied by `EnvironmentVariableMeta` and its agent-facing summary, so callers can pass
 * either without a projection.
 */
export interface EnvironmentBindingAvailability {
  key: string;
  kind?: EnvKind;
  filled?: boolean;
  status?: string;
}

/** Inputs for {@link evaluateMissingEnvBindings}; all layers are pre-loaded, no IO is done. */
export interface EvaluateMissingEnvBindingsParams {
  graph: GraphIR;
  /** The draft's raw or normalized blackboard snapshot (shared entries / secretRefs). */
  blackboard?: unknown;
  /** Workspace env-variable metadata (from `EnvironmentStorePort.list()` or its summary). */
  environment?:
    | readonly EnvironmentBindingAvailability[]
    | Readonly<Record<string, EnvironmentBindingAvailability>>
    | null;
  /** Optional alias accepted for callers that already name the list `environmentVariables`. */
  environmentVariables?:
    | readonly EnvironmentBindingAvailability[]
    | Readonly<Record<string, EnvironmentBindingAvailability>>
    | null;
  /** Workflow shared-parameter candidates; a present key counts as available. */
  workflowParams?: Readonly<Record<string, EnvironmentRefCandidate>> | null;
  /** Global env candidates; a present key counts as available. */
  globalMeta?: Readonly<Record<string, EnvironmentRefCandidate>> | null;
  /** Explicit set/list of keys known to have a usable value. */
  filledKeys?: Iterable<string> | null;
}

interface AvailabilityInfo {
  kind?: EnvKind;
  filled: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function addAvailability(
  target: Map<string, AvailabilityInfo>,
  key: string,
  raw: unknown,
): void {
  if (key === '') return;
  if (typeof raw === 'boolean') {
    target.set(key, { filled: raw });
    return;
  }
  if (!isRecord(raw)) {
    // A bare key in a record-shaped input is treated as configured/available.
    target.set(key, { filled: true });
    return;
  }
  const kind = raw['kind'] === 'secret' || raw['kind'] === 'plain' ? raw['kind'] : undefined;
  const status = typeof raw['status'] === 'string' ? raw['status'] : undefined;
  const filled =
    raw['filled'] === true || (raw['filled'] === undefined && status !== 'pending');
  target.set(key, {
    ...(kind === undefined ? {} : { kind }),
    filled,
  });
}

function readEnvironmentMetadata(
  environment: EvaluateMissingEnvBindingsParams['environment'],
): Map<string, AvailabilityInfo> {
  const out = new Map<string, AvailabilityInfo>();
  if (environment === null || environment === undefined) return out;
  if (Array.isArray(environment)) {
    for (const entry of environment) {
      if (!isRecord(entry)) continue;
      const key = typeof entry['key'] === 'string' ? entry['key'] : '';
      addAvailability(out, key, entry);
    }
    return out;
  }
  if (isRecord(environment)) {
    for (const [key, entry] of Object.entries(environment)) {
      addAvailability(out, key, entry);
    }
  }
  return out;
}

function collectTextValues(value: unknown, out: string[], seen: WeakSet<object>): void {
  if (typeof value === 'string') {
    if (value !== '') out.push(value);
    return;
  }
  if (value === null || typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) collectTextValues(item, out, seen);
    return;
  }
  for (const item of Object.values(value as Record<string, unknown>)) {
    collectTextValues(item, out, seen);
  }
}

function stepTexts(node: StepNode): string[] {
  const out: string[] = [];
  const seen = new WeakSet<object>();
  collectTextValues(node.config, out, seen);
  collectTextValues(node.lightSpec, out, seen);
  const objective = (node as unknown as Record<string, unknown>)['objective'];
  collectTextValues(objective, out, seen);
  const variant = node.skillRef?.variant;
  if (variant !== undefined) {
    collectTextValues(variant.skillMarkdown, out, seen);
    collectTextValues(variant.scripts, out, seen);
  }
  return out;
}

/**
 * Pure pre-trial check for every environment variable / secret a workflow references.
 *
 * Aggregates three sources — step `config.envBindings`, `{{env:KEY}}` tokens in step texts
 * (escaped `\{{` ignored) and the blackboard's `secretRefs` — and returns one structured gap
 * per still-unfilled reference. Never reads or echoes a value.
 */
export function evaluateMissingEnvBindings(
  params: EvaluateMissingEnvBindingsParams,
): MissingEnvBindingGap[] {
  const metadata = readEnvironmentMetadata(
    params.environment ?? params.environmentVariables ?? null,
  );
  const normalized = normalizeBlackboard(params.blackboard);
  const workflowParams = params.workflowParams ?? null;
  const globalMeta = params.globalMeta ?? null;
  const filledKeys = new Set<string>();
  if (params.filledKeys !== null && params.filledKeys !== undefined) {
    for (const key of params.filledKeys) {
      if (typeof key === 'string' && key !== '') filledKeys.add(key);
    }
  }

  const secretParamKeys = new Set(
    normalized.params.filter((param) => param.secret).map((param) => param.key),
  );
  const workflowSecretVaultFilled = new Map<string, boolean>();
  for (const ref of Object.values(normalized.secretRefs)) {
    if (typeof ref.vaultId === 'string' && ref.vaultId !== '') {
      workflowSecretVaultFilled.set(
        ref.vaultId,
        (workflowSecretVaultFilled.get(ref.vaultId) ?? false) || ref.filled === true,
      );
    }
  }

  const usablePlainEntry = (value: unknown): boolean =>
    value !== undefined && value !== null && value !== '';

  /**
   * Store / global layer availability (environment metadata, global candidates and the
   * explicit filled-key override). Mirrors `resolveStepEnvironment`'s `resolvedValues` /
   * `resolveForRun` layer: a filled row here is usable by both plain and secret channels.
   */
  const storeAvailable = (key: string): boolean => {
    if (filledKeys.has(key)) return true;
    const meta = metadata.get(key);
    if (meta !== undefined) return meta.filled;
    if (globalMeta !== null && Object.prototype.hasOwnProperty.call(globalMeta, key)) {
      const candidate = globalMeta[key] as { filled?: unknown } | undefined;
      return candidate !== undefined && candidate.filled !== false;
    }
    return false;
  };

  const workflowLayerPresent = (key: string): boolean => {
    if (Object.prototype.hasOwnProperty.call(normalized.entries, key)) return true;
    if (Object.prototype.hasOwnProperty.call(normalized.secretRefs, key)) return true;
    if (secretParamKeys.has(key)) return true;
    return workflowParams !== null && Object.prototype.hasOwnProperty.call(workflowParams, key);
  };

  const workflowAvailable = (key: string): boolean => {
    // The workflow shared layer shadows globals once the key exists there (resolveEnvironmentRef).
    const secretRef = normalized.secretRefs[key];
    if (secretRef !== undefined) return secretRef.filled === true;
    if (secretParamKeys.has(key)) return false;
    if (Object.prototype.hasOwnProperty.call(normalized.entries, key)) {
      return usablePlainEntry(normalized.entries[key]);
    }
    if (workflowParams !== null && Object.prototype.hasOwnProperty.call(workflowParams, key)) {
      const candidate = workflowParams[key] as { kind?: EnvKind; filled?: unknown } | undefined;
      return candidate !== undefined && candidate.filled !== false;
    }
    return false;
  };

  /**
   * Availability of a step explicit binding target, aligned with `resolveStepEnvironment`:
   * the bound `ref` is authoritative and takes priority over the local alias `key`.
   *
   * - For `plain` bindings the runtime accepts store plain values, workflow shared `entries[ref]`
   *   and a same-named store/global plain fallback for `key`, but never `entries[key]` when the
   *   ref names a different target.
   * - For `secret` bindings the runtime first matches `ref` against a workflow secretRef
   *   vaultId and adopts that pointer's `filled` state; otherwise it only consults the
   *   environment store for `ref` / same-named `key`. A same-named shared secret key or
   *   `workflowParams` entry is never treated as filled for an explicit binding.
   */
  const bindingTargetAvailable = (
    localKey: string,
    ref: string,
    kind: EnvKind,
  ): boolean => {
    if (kind === 'secret') {
      if (workflowSecretVaultFilled.has(ref)) {
        return workflowSecretVaultFilled.get(ref) === true;
      }
      return storeAvailable(ref) || (ref !== localKey && storeAvailable(localKey));
    }
    // The runtime promotes a bound value to its authoritative store kind; a filled store
    // row satisfies the binding either way.
    if (storeAvailable(ref)) return true;
    if (
      Object.prototype.hasOwnProperty.call(normalized.entries, ref) &&
      usablePlainEntry(normalized.entries[ref])
    ) {
      return true;
    }
    if (workflowParams !== null && Object.prototype.hasOwnProperty.call(workflowParams, ref)) {
      const candidate = workflowParams[ref] as { kind?: EnvKind; filled?: unknown } | undefined;
      if (
        candidate !== undefined &&
        candidate.kind === 'plain' &&
        candidate.filled !== false
      ) {
        return true;
      }
    }
    return ref !== localKey && storeAvailable(localKey);
  };

  const bindingInfo = (
    bindings: Record<string, unknown>,
    localKey: string,
  ): { ref: string; kind: EnvKind } | null => {
    if (!Object.prototype.hasOwnProperty.call(bindings, localKey)) return null;
    const rawBinding = bindings[localKey];
    if (!isRecord(rawBinding)) return null;
    const kind: EnvKind = rawBinding['kind'] === 'plain' ? 'plain' : 'secret';
    const refRaw = rawBinding['ref'];
    const ref =
      typeof refRaw === 'string' && refRaw.trim() !== '' ? refRaw.trim() : localKey;
    return { ref: ref !== '' ? ref : localKey, kind };
  };

  const explicitBindingFor = (
    bindings: Record<string, unknown> | undefined,
    key: string,
  ): { ref: string; kind: EnvKind } | null =>
    bindings === undefined ? null : bindingInfo(bindings, key);

  const envKeyAvailable = (
    key: string,
    bindings: Record<string, unknown> | undefined,
  ): boolean => {
    const binding = explicitBindingFor(bindings, key);
    if (binding !== null) {
      return bindingTargetAvailable(key, binding.ref, binding.kind);
    }
    if (workflowLayerPresent(key)) return workflowAvailable(key);
    return storeAvailable(key);
  };

  const kindOfMissingKey = (
    key: string,
    binding: { kind: EnvKind } | null = null,
  ): EnvKind => {
    if (binding !== null) return binding.kind;
    const meta = metadata.get(key);
    if (meta?.kind !== undefined) return meta.kind;
    const param = normalized.params.find((entry) => entry.key === key);
    if (param !== undefined) return param.secret ? 'secret' : 'plain';
    if (workflowParams !== null && Object.prototype.hasOwnProperty.call(workflowParams, key)) {
      const candidate = workflowParams[key] as { kind?: EnvKind } | undefined;
      if (candidate?.kind === 'plain' || candidate?.kind === 'secret') return candidate.kind;
    }
    if (globalMeta !== null && Object.prototype.hasOwnProperty.call(globalMeta, key)) {
      const candidate = globalMeta[key] as { kind?: EnvKind } | undefined;
      if (candidate?.kind === 'plain' || candidate?.kind === 'secret') return candidate.kind;
    }
    return 'secret';
  };

  const gaps: MissingEnvBindingGap[] = [];
  const seenGaps = new Set<string>();
  const pushGap = (gap: MissingEnvBindingGap): void => {
    const dedupeKey = `${gap.source}\u0000${gap.nodeId ?? ''}\u0000${gap.key}`;
    if (seenGaps.has(dedupeKey)) return;
    seenGaps.add(dedupeKey);
    gaps.push(gap);
  };

  for (const node of params.graph.nodes) {
    if (node.nodeType !== 'step') continue;
    const config = (node.config ?? {}) as Record<string, unknown>;
    const bindingsRaw = config['envBindings'];
    const bindings = isRecord(bindingsRaw) ? bindingsRaw : undefined;

    if (bindings !== undefined) {
      for (const localKey of Object.keys(bindings)) {
        const binding = bindingInfo(bindings, localKey);
        if (binding === null) continue;
        if (bindingTargetAvailable(localKey, binding.ref, binding.kind)) continue;
        pushGap({
          key: binding.ref,
          kind: binding.kind,
          source: 'envBindings',
          nodeId: node.id,
          reason: `步骤「${node.label || node.id}」绑定的${binding.kind === 'secret' ? '敏感环境变量' : '环境变量'}「${binding.ref}」尚未配置或未填写`,
        });
      }
    }

    const referencedKeys = new Set<string>();
    for (const text of stepTexts(node)) {
      for (const key of collectEnvReferences(text)) referencedKeys.add(key);
    }
    for (const key of referencedKeys) {
      if (envKeyAvailable(key, bindings)) continue;
      const binding = explicitBindingFor(bindings, key);
      const kind = kindOfMissingKey(key, binding);
      pushGap({
        key,
        kind,
        source: 'envReference',
        nodeId: node.id,
        reason: `步骤「${node.label || node.id}」引用了未填写的${kind === 'secret' ? '敏感环境变量' : '环境变量'} {{env:${key}}}`,
      });
    }
  }

  for (const [key, ref] of Object.entries(normalized.secretRefs)) {
    if (ref.filled === true) continue;
    pushGap({
      key,
      kind: 'secret',
      source: 'secretRefs',
      reason: `共享敏感参数「${key}」尚未填写`,
    });
  }
  for (const param of normalized.params) {
    if (!param.secret) continue;
    if (Object.prototype.hasOwnProperty.call(normalized.secretRefs, param.key)) continue;
    pushGap({
      key: param.key,
      kind: 'secret',
      source: 'secretRefs',
      reason: `共享敏感参数「${param.key}」尚未填写`,
    });
  }

  return gaps;
}
