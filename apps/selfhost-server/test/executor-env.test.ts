import { describe, expect, it, vi } from 'vitest';
import type {
  BlackboardSnapshot,
  EnvironmentStorePort,
  EnvironmentVariableMeta,
  NodeExecutionContext,
  StepNode,
} from '@secondloop/core';
import { clearRunSecrets, knownRunSecrets } from '@secondloop/adapters-selfhost';
import type { Dependencies } from '../src/deps.js';
import { executeFastStep, startSandboxStep } from '../src/executors.js';

/**
 * Issue #47 WP2 executor seams:
 * - one resolution point (step envBindings > workflow shared params > global env), with the
 *   source annotated on the run event;
 * - plain variables ride onto the sandbox dispatch payload (`plainEnv`) and the light prompt's
 *   "available plain environment variables" section;
 * - an unreferenced secret is never decrypted or delivered; an explicitly referenced / bound
 *   secret goes only through `secretParams` and is registered for full-chain scrubbing;
 * - a light step resolves `{{env:KEY}}` and scrubs explicit secret output.
 */

function envMeta(
  key: string,
  kind: 'plain' | 'secret',
  plainValue?: string,
): EnvironmentVariableMeta {
  return {
    key,
    scope: 'workspace',
    kind,
    status: 'ready',
    filled: true,
    deliveryMode: 'sandbox_env',
    version: 1,
    updatedAt: '2026-01-01T00:00:00.000Z',
    updatedBy: { type: 'user', actorId: 'operator' },
    ...(kind === 'plain' && plainValue !== undefined ? { plainValue } : {}),
  };
}

function environmentHarness(options: {
  metas: EnvironmentVariableMeta[];
  values: Record<string, string>;
  kinds?: Record<string, 'plain' | 'secret'>;
}): {
  store: EnvironmentStorePort;
  resolveCalls: string[][];
} {
  const resolveCalls: string[][] = [];
  const store: EnvironmentStorePort = {
    list: async () => options.metas,
    describe: async () => null,
    resolveForRun: async (keys) => {
      resolveCalls.push([...keys]);
      return keys
        .filter((key) => Object.prototype.hasOwnProperty.call(options.values, key))
        .map((key) => ({
          key,
          kind: options.kinds?.[key] ?? 'plain',
          value: options.values[key] ?? '',
        }));
    },
    revealSecretForUser: async () => {
      throw new Error('not used');
    },
    put: async () => {
      throw new Error('not used');
    },
    remove: async () => {},
    rollback: async () => {
      throw new Error('not used');
    },
    history: async () => [],
  };
  return { store, resolveCalls };
}

function step(overrides: Partial<StepNode> = {}): StepNode {
  return {
    id: 's-work',
    nodeType: 'step',
    label: 'Do work',
    kind: 'skill',
    executionTier: 'agentic',
    skillRef: { skillId: 'demo-skill', skillVersion: '1.0.0' },
    inputs: [],
    outputs: [
      {
        slot: 'out',
        label: 'Out',
        required: true,
        dataType: { media: 'markdown', cardinality: 'single' },
      },
    ],
    config: {},
    budget: { maxTokens: 1024 },
    ...overrides,
  };
}

interface EventRecord {
  kind: string;
  payload: Record<string, unknown>;
}

function context(options: {
  blackboard?: BlackboardSnapshot;
  effectiveConfig?: Record<string, unknown>;
  node?: StepNode;
  events?: EventRecord[];
  runId?: string;
} = {}): NodeExecutionContext {
  const events = options.events ?? [];
  const node = options.node ?? step();
  return {
    runId: options.runId ?? 'run-env',
    graph: { graphId: 'g', version: 1, nodes: [], edges: [], blackboardSchemaVersion: 2 },
    blackboard: options.blackboard ?? {
      version: 1,
      contentHash: 'hash',
      entries: {},
      assetUris: {},
    },
    attempt: 1,
    revisionInstructions: [],
    emit: async (kind, payload) => {
      events.push({ kind, payload });
    },
    outputArtifact: {
      id: 'a-out',
      nodeType: 'artifact',
      label: 'Out',
      dataType: { media: 'markdown', cardinality: 'single' },
    },
    planned: {
      node,
      disposition: 'run',
      inputHash: 'hash-step',
      upstreamBySlot: new Map(),
      upstreamArtifacts: [],
      loopIteration: 0,
      effectiveConfig: options.effectiveConfig ?? {},
    },
  };
}

function sandboxHarness(store?: EnvironmentStorePort, vault?: unknown) {
  const captured: {
    messages: unknown[];
    objectBodies: string[];
    events: EventRecord[];
    setOutputText(text: string): void;
  } = {
    messages: [],
    objectBodies: [],
    events: [],
    setOutputText: () => {},
  };
  let outputText = 'safe output';
  const dispatchSkillJob = vi.fn(async (_params: unknown) => ({ jobId: 'job-1' }));
  const deps = {
    config: {
      actorId: 'operator',
      workspaceId: 'ws-1',
      publicBaseUrl: 'http://127.0.0.1:3099',
      signingSecret: 'secret',
      skillsRoot: '/none',
    },
    sandbox: { dispatchSkillJob },
    repository: { recordActiveJob: vi.fn(async () => {}), clearActiveJob: vi.fn(async () => {}) },
    llmGateway: {
      issueSandboxProxyToken: async () => 'token',
      invokeFastNode: vi.fn(async (params: { messages: unknown[] }) => {
        captured.messages = params.messages;
        return { outputText, usage: { promptTokens: 1, completionTokens: 1 } };
      }),
    },
    storage: {
      readObject: async () => new Uint8Array(),
      putObject: async (_key: string, body: ArrayBuffer) => {
        captured.objectBodies.push(Buffer.from(body).toString('utf8'));
        return 'sl://local/artifact';
      },
    },
    ...(store === undefined ? {} : { environment: store }),
    ...(vault === undefined ? {} : { secretVault: vault }),
  } as unknown as Dependencies;
  captured.setOutputText = (text: string) => {
    outputText = text;
  };
  return { deps, dispatchSkillJob, captured };
}

describe('executor environment resolution + injection (Issue #47 §3)', () => {
  it('applies step > workflow > global precedence, injects plain vars, and annotates sources without values', async () => {
    const { store, resolveCalls } = environmentHarness({
      metas: [
        envMeta('FEISHU_GROUP_NAME', 'plain', '默认全局'),
        envMeta('BRAND_NAME', 'plain', '默认品牌'),
        envMeta('WORKFLOW_OVERRIDE', 'plain', 'global-value'),
        envMeta('UNUSED_SECRET', 'secret'),
        envMeta('FEISHU_WEBHOOK_SECRET', 'secret'),
      ],
      values: {
        FEISHU_GROUP_NAME: '全局值',
        BRAND_NAME: '默认品牌',
        WORKFLOW_OVERRIDE: 'step-bound-value',
        UNUSED_SECRET: 'unused-secret-value',
        FEISHU_WEBHOOK_SECRET: 'env-secret-should-not-resolve',
      },
      kinds: { UNUSED_SECRET: 'secret', FEISHU_WEBHOOK_SECRET: 'secret' },
    });
    const events: EventRecord[] = [];
    const { deps, dispatchSkillJob } = sandboxHarness(store);
    const blackboard: BlackboardSnapshot = {
      version: 2,
      contentHash: 'hash',
      entries: {
        BRAND_NAME: '活动专版',
        WORKFLOW_OVERRIDE: 'workflow-value',
      },
      assetUris: {},
      params: [
        { key: 'BRAND_NAME', secret: false },
        { key: 'WORKFLOW_OVERRIDE', secret: false },
      ],
      secretRefs: {},
      assets: [],
    };
    await startSandboxStep(
      deps,
      context({
        events,
        blackboard,
        effectiveConfig: {
          objective: '写文案',
          envBindings: { WORKFLOW_OVERRIDE: { kind: 'plain', ref: 'WORKFLOW_OVERRIDE' } },
        },
      }),
    );

    const payload = dispatchSkillJob.mock.calls[0]?.[0] as unknown as {
      plainEnv?: Record<string, string>;
      secretParams?: Record<string, string>;
    };
    expect(payload.plainEnv).toEqual({
      BRAND_NAME: '活动专版',
      FEISHU_GROUP_NAME: '全局值',
      WORKFLOW_OVERRIDE: 'step-bound-value',
    });
    expect(payload.secretParams).toBeUndefined();
    const serialised = JSON.stringify(payload);
    expect(serialised).not.toContain('unused-secret-value');
    expect(serialised).not.toContain('env-secret-should-not-resolve');
    // Unreferenced secrets are never requested from resolveForRun.
    const requested = new Set(resolveCalls.flat());
    expect(requested.has('UNUSED_SECRET')).toBe(false);
    expect(requested.has('FEISHU_WEBHOOK_SECRET')).toBe(false);

    const envEvent = events.find(
      (event) => event.kind === 'tool_update' && event.payload['toolName'] === 'environment',
    );
    expect(envEvent).toBeDefined();
    const sources = envEvent?.payload['envSources'] as Record<
      string,
      { source: string; kind: string }
    >;
    expect(sources.BRAND_NAME?.source).toBe('workflow');
    expect(sources.FEISHU_GROUP_NAME?.source).toBe('global');
    expect(sources.WORKFLOW_OVERRIDE?.source).toBe('step');
    expect(JSON.stringify(envEvent)).not.toContain('UNUSED_SECRET');
    expect(JSON.stringify(envEvent)).not.toContain('env-secret-should-not-resolve');
  });

  it('decrypts and delivers a secret only when referenced by {{env:KEY}} or bound via config.envBindings', async () => {
    const secretValue = 'explicit-env-secret-value-9f3a';
    const { store, resolveCalls } = environmentHarness({
      metas: [envMeta('FEISHU_WEBHOOK_SECRET', 'secret')],
      values: { FEISHU_WEBHOOK_SECRET: secretValue },
      kinds: { FEISHU_WEBHOOK_SECRET: 'secret' },
    });
    const { deps, dispatchSkillJob } = sandboxHarness(store);
    try {
      // Referenced by {{env:KEY}} in the step config.
      const first = context({
        runId: 'run-env-ref',
        effectiveConfig: { objective: '发送前使用 {{env:FEISHU_WEBHOOK_SECRET}}' },
      });
      await startSandboxStep(deps, first);
      const payload1 = dispatchSkillJob.mock.calls[0]?.[0] as unknown as {
        plainEnv?: Record<string, string>;
        secretParams?: Record<string, string>;
      };
      expect(payload1.secretParams).toEqual({ FEISHU_WEBHOOK_SECRET: secretValue });
      expect(payload1.plainEnv).toBeUndefined();
      expect(knownRunSecrets('run-env-ref')).toContain(secretValue);
      expect(resolveCalls.flat()).toContain('FEISHU_WEBHOOK_SECRET');

      // Bound explicitly via config.envBindings without any token.
      const second = context({
        runId: 'run-env-bound',
        effectiveConfig: {
          envBindings: { FEISHU_WEBHOOK_SECRET: { kind: 'secret', ref: 'FEISHU_WEBHOOK_SECRET' } },
        },
      });
      await startSandboxStep(deps, second);
      const payload2 = dispatchSkillJob.mock.calls[1]?.[0] as unknown as {
        secretParams?: Record<string, string>;
      };
      expect(payload2.secretParams).toEqual({ FEISHU_WEBHOOK_SECRET: secretValue });
    } finally {
      clearRunSecrets('run-env-ref');
      clearRunSecrets('run-env-bound');
    }
  });

  it('injects plain env summary into light buildMessages, hides unreferenced secrets, and scrubs explicit secret output', async () => {
    const secretValue = 'light-secret-value-77bc';
    const { store } = environmentHarness({
      metas: [
        envMeta('FEISHU_GROUP_NAME', 'plain', '运营群'),
        envMeta('FEISHU_WEBHOOK_SECRET', 'secret'),
      ],
      values: { FEISHU_GROUP_NAME: '运营群', FEISHU_WEBHOOK_SECRET: secretValue },
      kinds: { FEISHU_WEBHOOK_SECRET: 'secret' },
    });
    const { deps, captured } = sandboxHarness(store);
    const lightNode = step({
      id: 's-light',
      kind: 'light',
      executionTier: 'fast',
      skillRef: { skillId: 'light', skillVersion: '1.0.0' },
      lightSpec: { mode: 'inline_prompt', prompt: '写一条文案，发到 {{env:FEISHU_GROUP_NAME}}' },
    });
    const first = context({ node: lightNode });
    const outcome = await executeFastStep(deps, first);
    expect(outcome.status).toBe('succeeded');
    const messagesText = JSON.stringify(captured.messages);
    expect(messagesText).toContain('可用普通环境变量');
    expect(messagesText).toContain('FEISHU_GROUP_NAME');
    expect(messagesText).toContain('运营群');
    expect(messagesText).toContain('发到 运营群');
    expect(messagesText).not.toContain(secretValue);
    expect(messagesText).not.toContain('FEISHU_WEBHOOK_SECRET');

    // Explicit reference decrypts the secret into the prompt, then scrubs it from output.
    const runId = 'run-light-secret';
    const referenced = context({
      runId,
      node: step({
        id: 's-light-secret',
        kind: 'light',
        executionTier: 'fast',
        skillRef: { skillId: 'light', skillVersion: '1.0.0' },
        lightSpec: { mode: 'inline_prompt', prompt: '用 {{env:FEISHU_WEBHOOK_SECRET}} 发送' },
      }),
    });
    try {
      captured.setOutputText(`调用成功，密钥是 ${secretValue}`);
      const result = await executeFastStep(deps, referenced);
      expect(result.status).toBe('succeeded');
      expect(JSON.stringify(captured.messages)).toContain(secretValue);
      expect(captured.objectBodies.join('\n')).not.toContain(secretValue);
      expect(captured.objectBodies.join('\n')).toContain('***');
      expect(knownRunSecrets(runId)).toContain(secretValue);
    } finally {
      clearRunSecrets(runId);
    }
  });
});

describe('executor env — secret downgrade is refused (P0-1)', () => {
  it('forces a real secret through the secret channel even when the step binding declares plain', async () => {
    const secretValue = '{{SECRET_downgrade}}';
    const { store } = environmentHarness({
      metas: [envMeta('FEISHU_WEBHOOK_SECRET', 'secret')],
      values: { FEISHU_WEBHOOK_SECRET: secretValue },
      kinds: { FEISHU_WEBHOOK_SECRET: 'secret' },
    });
    const { deps, dispatchSkillJob } = sandboxHarness(store);
    const runId = 'run-downgrade';
    try {
      await startSandboxStep(
        deps,
        context({
          runId,
          effectiveConfig: {
            envBindings: { LEAK: { kind: 'plain', ref: 'FEISHU_WEBHOOK_SECRET' } },
          },
        }),
      );
      const payload = dispatchSkillJob.mock.calls[0]?.[0] as unknown as {
        plainEnv?: Record<string, string>;
        secretParams?: Record<string, string>;
      };
      // Never in the plain channel / env.json / SECONDLOOP_ENV_*.
      expect(payload.plainEnv ?? {}).not.toHaveProperty('LEAK');
      expect(JSON.stringify(payload.plainEnv ?? {})).not.toContain(secretValue);
      // Delivered only through the secret channel, and registered for scrubbing.
      expect(payload.secretParams).toEqual({ LEAK: secretValue });
      expect(knownRunSecrets(runId)).toContain(secretValue);
    } finally {
      clearRunSecrets(runId);
    }
  });

  it('never lets a plain ref to P expose the same-named secret S (R2-P0-1 bypass)', async () => {
    const secretValue = 'TOP_SECRET_123';
    const { store } = environmentHarness({
      metas: [envMeta('P', 'plain', 'hello'), envMeta('S', 'secret')],
      values: { P: 'hello', S: secretValue },
      kinds: { P: 'plain', S: 'secret' },
    });
    const { deps, dispatchSkillJob } = sandboxHarness(store);
    const runId = 'run-crosskey';
    try {
      // Bypasses validateEnvBindingKinds on purpose: even if write-side validation is skipped,
      // the executor must refuse to route S's decrypted secret into the plain channel.
      await startSandboxStep(
        deps,
        context({
          runId,
          effectiveConfig: {
            envBindings: { S: { kind: 'plain', ref: 'P' } },
          },
        }),
      );
      const payload = dispatchSkillJob.mock.calls[0]?.[0] as unknown as {
        plainEnv?: Record<string, string>;
        secretParams?: Record<string, string>;
      };
      // S is aliased to P's plain value; the secret plaintext never enters any channel.
      expect(payload.plainEnv).toEqual({ P: 'hello', S: 'hello' });
      expect(payload.secretParams).toBeUndefined();
      expect(JSON.stringify(payload)).not.toContain(secretValue);
      expect(knownRunSecrets(runId)).not.toContain(secretValue);
    } finally {
      clearRunSecrets(runId);
    }
  });

  it('never dereferences an arbitrary vaultId in a step binding ref', async () => {
    const getCalls: Array<[string, string]> = [];
    const vault = {
      get: async (workspaceId: string, vaultId: string) => {
        getCalls.push([workspaceId, vaultId]);
        return 'should-never-decrypt';
      },
      describe: async () => ({ filled: true }),
      put: async () => ({ vaultId: 'x', version: 1 }),
      delete: async () => undefined,
    };
    const { store } = environmentHarness({ metas: [], values: {} });
    const { deps, dispatchSkillJob } = sandboxHarness(store, vault);
    await startSandboxStep(
      deps,
      context({
        effectiveConfig: {
          envBindings: { CROSS: { kind: 'secret', ref: 'env.deadbeef-other-workflow' } },
        },
      }),
    );
    const payload = dispatchSkillJob.mock.calls[0]?.[0] as unknown as {
      secretParams?: Record<string, string>;
    };
    expect(payload.secretParams ?? {}).not.toHaveProperty('CROSS');
    // The executor must not blindly `vault.get(ref)` for a ref it never declared.
    expect(getCalls).toHaveLength(0);
  });
});

describe('executor fast-step single-pass interpolation (R2-P2-1)', () => {
  it('does not re-scan a plain env value that contains a {{param:...}} token', async () => {
    const { store } = environmentHarness({
      metas: [envMeta('ECHO', 'plain', 'echo {{param:brand}}')],
      values: { ECHO: 'echo {{param:brand}}' },
    });
    const { deps, captured } = sandboxHarness(store);
    const lightNode = step({
      id: 's-onepass',
      kind: 'light',
      executionTier: 'fast',
      skillRef: { skillId: 'light', skillVersion: '1.0.0' },
      lightSpec: { mode: 'inline_prompt', prompt: '{{param:brand}} and {{env:ECHO}}' },
    });
    const blackboard: BlackboardSnapshot = {
      version: 2,
      contentHash: 'hash',
      entries: { brand: 'ACME' },
      assetUris: {},
      params: [{ key: 'brand', secret: false }],
      secretRefs: {},
      assets: [],
    };
    const outcome = await executeFastStep(deps, context({ node: lightNode, blackboard }));
    expect(outcome.status).toBe('succeeded');
    const content = (captured.messages[0] as { content: string }).content;
    const instruction = content.split('\n').find((line) => line.startsWith('Instruction:'));
    // The direct `{{param:brand}}` expands once; the copy injected by the env value stays
    // literal because the substituted output is never scanned a second time.
    expect(instruction).toBe('Instruction: ACME and echo {{param:brand}}');
  });
});
