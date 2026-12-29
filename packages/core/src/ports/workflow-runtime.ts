/**
 * Workflow runtime port (Wave 1 seam for the durable scheduler).
 *
 * The self-hosted deployment runs on Inngest today; cloud adapters may swap the engine and
 * the desktop shell may run a local scheduler. This port freezes only the surface the control
 * plane already uses — `defineFunction`, `send`, `start`/`stop`, `registerServe`, and the
 * `step.run` / `step.waitForEvent` tools — without importing Inngest (or any external package)
 * into `packages/core`.
 *
 * Pure TypeScript only: relative type imports, no Node builtins.
 */

export type WorkflowRuntimeKind = 'inngest' | 'local' | (string & {});

/** An event delivered to the workflow engine. */
export interface WorkflowEvent<TData = unknown> {
  /** Event name, e.g. `secondloop/run.requested`. */
  name: string;
  /** JSON-serialisable payload. */
  data: TData;
  /** Optional stable idempotency id (Inngest event id). */
  id?: string;
  /** Optional producer timestamp (epoch ms or ISO string). */
  ts?: number | string;
}

/** One `step.run` failed and the runtime exhausted its retries. */
export interface WorkflowStepError {
  stepId: string;
  message: string;
  retriesExhausted?: boolean;
}

/**
 * Per-invocation durable tools. Mirrors the Inngest `step` surface the control plane uses:
 * memoized `run` and the bounded `waitForEvent` used by approvals/checkpoints.
 */
export interface WorkflowStepTools {
  /** Run a side effect once per `(run, stepId)` and memoize its JSON-normalised result. */
  run<T>(id: string, fn: () => Promise<T> | T): Promise<T>;
  /** Wait for an event matching `event` (and optional `match`/`if` expression). */
  waitForEvent<TData = unknown>(
    id: string,
    options: {
      event: string;
      /** Duration such as `15s`, `5m`, `1h` or an epoch/ms-compatible number. */
      timeout: string | number;
      /** Property path used to match the incoming event, e.g. `data.runId`. */
      match?: string;
      /** CEL-like expression evaluated by the runtime. */
      if?: string;
    },
  ): Promise<WorkflowEvent<TData> | null>;
  /** Optional durable sleep, aligned with Inngest `step.sleep`. */
  sleep?(id: string, duration: string | number): Promise<void>;
}

export interface WorkflowInvocationContext<TEventData = unknown, TOutput = unknown> {
  event: WorkflowEvent<TEventData>;
  step: WorkflowStepTools;
  /** 1-based attempt number when the runtime exposes it. */
  attempt?: number;
  /** Engine-assigned run id when available. */
  runId?: string;
  /** Opaque runtime-native client/function handle for adapters that need it. */
  native?: unknown;
  /** The original request/response bridge when an adapter needs raw access. */
  previous?: TOutput | null;
}

export type WorkflowFunctionHandler<TEventData = unknown, TOutput = unknown> = (
  context: WorkflowInvocationContext<TEventData, TOutput>,
) => Promise<TOutput> | TOutput;

/** Concurrency limits aligned with Inngest's `concurrency` option. */
export interface WorkflowConcurrencyLimit {
  limit: number;
  /** Key expression, e.g. `event.data.runId`. */
  key?: string;
  scope?: 'fn' | 'env' | 'account';
}

export type WorkflowConcurrency = number | WorkflowConcurrencyLimit | readonly WorkflowConcurrencyLimit[];

/** Cancellation rule aligned with Inngest's `cancelOn`. */
export interface WorkflowCancelOn {
  event: string;
  if?: string;
  match?: string;
  timeout?: string | number;
}

/** Trigger union: event, cron, or both (as `skill-trial-deadline` does). */
export interface WorkflowTrigger {
  event?: string;
  cron?: string;
  if?: string;
}

export interface WorkflowFunctionConfig {
  id: string;
  name?: string;
  description?: string;
  /** Concurrency ceiling (single limit or list, matching Inngest). */
  concurrency?: WorkflowConcurrency;
  /** Retry count (Inngest accepts 0..20). */
  retries?: number;
  /** Cancel the in-flight invocation when a matching event arrives. */
  cancelOn?: readonly WorkflowCancelOn[];
  /** Event/cron triggers. */
  triggers?: readonly WorkflowTrigger[];
  /** Convenience single cron expression when callers do not build `triggers` manually. */
  cron?: string;
  /** Optional priority expression. */
  priority?: { run?: string };
  /** Optional idempotency key expression. */
  idempotency?: string;
}

/** A function registered with the runtime. `backend` carries the engine-native handle. */
export interface WorkflowFunctionHandle<TEventData = unknown, TOutput = unknown> {
  readonly id: string;
  readonly config: WorkflowFunctionConfig;
  readonly handler: WorkflowFunctionHandler<TEventData, TOutput>;
  readonly backend?: unknown;
}

/**
 * Type-erased function handle accepted by `registerServe`.
 *
 * A typed `WorkflowFunctionHandle<TInput, TOutput>` is assignable to this contract, so callers
 * can pass results of `defineFunction<...>()` without casts. Keeping the erased shape separate
 * avoids the strict-function-types variance problem of `WorkflowFunctionHandle<unknown, unknown>`.
 */
export interface ErasedWorkflowFunctionHandle {
  readonly id: string;
  readonly config: WorkflowFunctionConfig;
  readonly handler: (context: WorkflowInvocationContext<never, never>) => unknown;
  readonly backend?: unknown;
}

/** Standard HTTP request/response handler used by `registerServe`. */
export type WorkflowHttpHandler = (request: Request) => Promise<Response> | Response;

export interface WorkflowServeRegistration {
  functions: readonly ErasedWorkflowFunctionHandle[];
  /**
   * Origin the workflow server should use to call this app back, e.g.
   * `http://127.0.0.1:3099`. Required by Inngest to avoid the container hostname drift.
   */
  serveOrigin?: string;
  /** Route path (defaults to `/inngest`). */
  path?: string;
}

export interface WorkflowSendResult {
  ids?: string[];
}

/**
 * Workflow runtime contract.
 *
 * `defineFunction` registers a durable function, `send` emits one or more events, and
 * `start`/`stop` control background workers where the engine needs an explicit lifecycle
 * (the Inngest HTTP-served runtime makes both no-ops). `registerServe` mounts the engine's
 * HTTP callback surface for the host framework.
 */
export interface WorkflowRuntime {
  readonly kind: WorkflowRuntimeKind;
  defineFunction<TEventData = unknown, TOutput = unknown>(
    config: WorkflowFunctionConfig,
    handler: WorkflowFunctionHandler<TEventData, TOutput>,
  ): WorkflowFunctionHandle<TEventData, TOutput>;
  send(
    events: WorkflowEvent | readonly WorkflowEvent[],
  ): Promise<WorkflowSendResult | void>;
  start(): Promise<void>;
  stop(): Promise<void>;
  registerServe(registration: WorkflowServeRegistration): WorkflowHttpHandler;
}
