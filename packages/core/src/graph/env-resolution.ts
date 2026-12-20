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
import type { EnvKind } from '../ports/environment.js';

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
