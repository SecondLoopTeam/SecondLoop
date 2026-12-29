import { describe, expect, it } from 'vitest';
import type {
  WorkflowFunctionHandle,
  WorkflowFunctionHandler,
  WorkflowRuntime,
  WorkflowServeRegistration,
} from './workflow-runtime.js';

interface RunRequested {
  runId: string;
}

interface RunAccepted {
  accepted: boolean;
}

const typedHandler: WorkflowFunctionHandler<RunRequested, RunAccepted> = async ({ event }) => ({
  accepted: event.data.runId.length > 0,
});

const typedHandle: WorkflowFunctionHandle<RunRequested, RunAccepted> = {
  id: 'typed-run',
  config: { id: 'typed-run', triggers: [{ event: 'secondloop/run.requested' }] },
  handler: typedHandler,
};

describe('workflow runtime port', () => {
  it('accepts typed handles in registerServe registrations without casts', () => {
    const registration: WorkflowServeRegistration = {
      functions: [typedHandle],
      serveOrigin: 'http://127.0.0.1:3099',
    };
    expect(registration.functions).toHaveLength(1);

    // Compile-time gate: a concrete runtime must accept `defineFunction<TInput, TOutput>()`
    // results directly through `registerServe` under strictFunctionTypes, with no casts.
    const compileTypedRegistration = (runtime: WorkflowRuntime) => {
      const handle = runtime.defineFunction<RunRequested, RunAccepted>(
        { id: 'typed-run', triggers: [{ event: 'secondloop/run.requested' }] },
        typedHandler,
      );
      return runtime.registerServe({
        functions: [handle],
        serveOrigin: 'http://127.0.0.1:3099',
      });
    };
    expect(typeof compileTypedRegistration).toBe('function');
  });
});
