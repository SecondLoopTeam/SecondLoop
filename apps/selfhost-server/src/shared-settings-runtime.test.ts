import { describe, expect, it, vi } from 'vitest';
import type {
  ArtifactEnvelope,
  BlackboardSnapshot,
  NodeExecutionContext,
  StepNode,
} from '@secondloop/core';
import type { Dependencies } from './deps.js';
import { executeBuiltinTransform, executeFastStep } from './executors.js';

/**
 * Issue #33 WP3 fast-tier runtime: `buildMessages` must inject the shared-parameter/asset
 * context, interpolate `{{param:key}}`/`{{asset:name}}` in the prompt and config, and — the
 * zero-leak red line — never place a sensitive plaintext into the prompt unless the step
 * explicitly references it, and scrub it from anything persisted.
 */

function lightStep(prompt: string): StepNode {
  return {
    id: 's-light',
    nodeType: 'step',
    label: 'Write copy',
    kind: 'light',
    executionTier: 'fast',
    lightSpec: { mode: 'inline_prompt', prompt },
    inputs: [],
    outputs: [
      { slot: 'out', label: 'Out', required: true, dataType: { media: 'markdown', cardinality: 'single' } },
    ],
    config: {},
    budget: { maxTokens: 1024 },
  };
}

function context(
  blackboard: BlackboardSnapshot,
  opts: { prompt: string; effectiveConfig?: Record<string, unknown> },
): { ctx: NodeExecutionContext; events: Array<{ kind: string; payload: Record<string, unknown> }> } {
  const events: Array<{ kind: string; payload: Record<string, unknown> }> = [];
  const ctx: NodeExecutionContext = {
    runId: 'run-1',
    graph: { graphId: 'g', version: 1, nodes: [], edges: [], blackboardSchemaVersion: 2 },
    blackboard,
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
      node: lightStep(opts.prompt),
      disposition: 'run',
      inputHash: 'hash-step',
      upstreamBySlot: new Map(),
      upstreamArtifacts: [],
      loopIteration: 0,
      effectiveConfig: opts.effectiveConfig ?? {},
    },
  };
  return { ctx, events };
}

function harness(overrides: {
  outputText: string;
  vaultValues?: Record<string, string>;
  objects?: Record<string, Uint8Array>;
}) {
  const captured: { messages: unknown[]; status?: string; error?: string; objectBodies: string[] } = {
    messages: [],
    objectBodies: [],
  };
  const deps = {
    config: { actorId: 'operator', workspaceId: 'ws-1', signingSecret: 'secret', skillsRoot: '/none' },
    llmGateway: {
      invokeFastNode: vi.fn(async (params: { messages: unknown[] }) => {
        captured.messages = params.messages;
        return { outputText: overrides.outputText, usage: { promptTokens: 1, completionTokens: 1 } };
      }),
    },
    storage: {
      readObject: async (key: string) => overrides.objects?.[key] ?? new Uint8Array(),
      putObject: async (_key: string, body: ArrayBuffer) => {
        captured.objectBodies.push(Buffer.from(body).toString('utf8'));
        return 'sl://local/artifact';
      },
    },
    ...(overrides.vaultValues === undefined
      ? {}
      : {
          secretVault: {
            get: async (_ws: string, vaultId: string) => overrides.vaultValues?.[vaultId] ?? null,
          },
        }),
  } as unknown as Dependencies;
  return { deps, captured };
}

const BB_WITH_SECRET: BlackboardSnapshot = {
  version: 2,
  contentHash: 'hash',
  entries: { brand: 'ACME' },
  assetUris: {},
  params: [
    { key: 'brand', secret: false },
    { key: 'apiKey', secret: true },
  ],
  secretRefs: { apiKey: { vaultId: 'v-api', version: 1, filled: true } },
  assets: [],
};

describe('executeFastStep — shared settings + interpolation', () => {
  it('lists a secret key name + filled state by default, never its plaintext', async () => {
    const { ctx } = context(BB_WITH_SECRET, { prompt: '写一段品牌文案。' });
    const { deps, captured } = harness({
      outputText: '这是文案。',
      vaultValues: { 'v-api': 'MY_SUPER_SECRET' },
    });

    await executeFastStep(deps, ctx);

    const text = JSON.stringify(captured.messages);
    expect(text).toContain('apiKey');
    expect(text).toContain('已填值');
    expect(text).not.toContain('MY_SUPER_SECRET');
    expect(text).toContain('brand');
    expect(text).toContain('ACME');
  });

  it('resolves an explicitly referenced non-sensitive param into the prompt', async () => {
    const { ctx } = context(BB_WITH_SECRET, {
      prompt: '品牌是 {{param:brand}}，请写文案。',
    });
    const { deps, captured } = harness({ outputText: 'ok' });

    await executeFastStep(deps, ctx);

    const text = JSON.stringify(captured.messages);
    expect(text).toContain('品牌是 ACME');
    expect(text).not.toContain('{{param:brand}}');
  });

  it('decrypts an explicitly referenced secret into the prompt and scrubs it from output', async () => {
    const { ctx } = context(BB_WITH_SECRET, {
      prompt: '请用密钥 {{param:apiKey}} 调用接口。',
    });
    const { deps, captured } = harness({
      outputText: '调用成功，密钥是 MY_SUPER_SECRET',
      vaultValues: { 'v-api': 'MY_SUPER_SECRET' },
    });

    const outcome = await executeFastStep(deps, ctx);

    // The prompt legitimately carries the plaintext (explicit reference is the permission).
    expect(JSON.stringify(captured.messages)).toContain('MY_SUPER_SECRET');
    // But nothing persisted may contain it.
    expect(outcome.status).toBe('succeeded');
    expect(captured.objectBodies.join('\n')).not.toContain('MY_SUPER_SECRET');
    expect(captured.objectBodies.join('\n')).toContain('***');
  });

  it('keeps a missing token literal and emits a warning instead of throwing', async () => {
    const { ctx, events } = context(BB_WITH_SECRET, {
      prompt: '参考 {{param:ghost}}。',
    });
    const { deps, captured } = harness({ outputText: 'ok' });

    const outcome = await executeFastStep(deps, ctx);

    expect(outcome.status).toBe('succeeded');
    expect(JSON.stringify(captured.messages)).toContain('{{param:ghost}}');
    expect(events.some((event) => event.kind === 'tool_update' && event.payload['status'] === 'warning')).toBe(true);
  });

  it('inlines a small text shared asset and describes a binary one by metadata only', async () => {
    const blackboard: BlackboardSnapshot = {
      version: 2,
      contentHash: 'hash',
      entries: {},
      assetUris: {},
      params: [],
      secretRefs: {},
      assets: [
        {
          slotId: 'guide',
          name: 'guide.md',
          mimeType: 'text/markdown',
          sizeBytes: 11,
          purpose: '品牌手册',
          uploaded: true,
          uri: 'sl://local/shared/guide.md',
        },
        {
          slotId: 'logo',
          name: 'logo.png',
          mimeType: 'image/png',
          sizeBytes: 5000,
          uploaded: true,
          uri: 'sl://local/shared/logo.png',
        },
      ],
    };
    const { ctx } = context(blackboard, { prompt: '按手册写文案。' });
    const { deps, captured } = harness({
      outputText: 'ok',
      objects: { 'shared/guide.md': new TextEncoder().encode('手册内容ABC') },
    });

    await executeFastStep(deps, ctx);

    const text = JSON.stringify(captured.messages);
    expect(text).toContain('手册内容ABC');
    expect(text).toContain('logo.png');
    // A binary asset is metadata only: never its bytes, and never a fabricated sl:// path.
    expect(text).not.toContain('sl://local/shared/logo.png');
  });

  it('resolves {{asset:name}} to a description, never a fabricated local path', async () => {
    const blackboard: BlackboardSnapshot = {
      version: 2,
      contentHash: 'hash',
      entries: {},
      assetUris: {},
      params: [],
      secretRefs: {},
      assets: [
        {
          slotId: 'logo',
          name: 'Logo.png',
          mimeType: 'image/png',
          purpose: '品牌 Logo',
          uploaded: true,
          uri: 'sl://local/shared/Logo.png',
          sizeBytes: 100,
        },
      ],
    };
    const { ctx } = context(blackboard, { prompt: '参考 {{asset:Logo.png}}。' });
    const { deps, captured } = harness({ outputText: 'ok' });

    await executeFastStep(deps, ctx);
    const text = JSON.stringify(captured.messages);
    expect(text).toContain('Logo.png');
    expect(text).toContain('品牌 Logo');
    expect(text).not.toContain('sl://local/shared/Logo.png');
  });
});

describe('executeFastStep — persisted artifact identity', () => {
  it('still records the media kind declared by the output port', async () => {
    const { ctx } = context(BB_WITH_SECRET, { prompt: 'plain' });
    const { deps } = harness({ outputText: 'ok' });
    const outcome = await executeFastStep(deps, ctx);
    expect(outcome.status).toBe('succeeded');
    if (outcome.status === 'succeeded') {
      expect((outcome.artifact as ArtifactEnvelope).type).toBe('markdown');
    }
  });
});

describe('executeBuiltinTransform — shared settings interpolation', () => {
  it('interpolates {{param:key}} from entries and from the input body', async () => {
    const note: ArtifactEnvelope = {
      artifactId: 'a-note',
      runId: 'run-1',
      nodeId: 'a-note',
      attempt: 1,
      inputHash: 'h',
      type: 'text',
      summary: 'note',
      storageUri: 'sl://local/artifact/note.txt',
      sizeBytes: 10,
    };
    const events: Array<{ kind: string; payload: Record<string, unknown> }> = [];
    const ctx: NodeExecutionContext = {
      runId: 'run-1',
      graph: { graphId: 'g', version: 1, nodes: [], edges: [], blackboardSchemaVersion: 2 },
      blackboard: {
        version: 2,
        contentHash: 'h',
        entries: { brand: 'ACME', name: '张三' },
        assetUris: {},
        params: [],
        secretRefs: {},
        assets: [],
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
        node: {
          id: 's-t',
          nodeType: 'step',
          label: 'Merge',
          kind: 'light',
          executionTier: 'fast',
          lightSpec: {
            mode: 'builtin_transform',
            transformOp: 'merge_inputs',
            transformConfig: { header: '品牌：{{param:brand}}' },
          },
          inputs: [],
          outputs: [
            { slot: 'out', label: 'Out', required: true, dataType: { media: 'markdown', cardinality: 'single' } },
          ],
          config: {},
          budget: { maxTokens: 100 },
        },
        disposition: 'run',
        inputHash: 'hash-step',
        upstreamBySlot: new Map([['note', [note]]]),
        upstreamArtifacts: [note],
        loopIteration: 0,
        effectiveConfig: {},
      },
    };
    const bodies: string[] = [];
    const deps = {
      config: { actorId: 'operator', workspaceId: 'ws-1', signingSecret: 'secret', skillsRoot: '/none' },
      storage: {
        readObject: async () => new TextEncoder().encode('你好 {{param:name}}'),
        putObject: async (_key: string, body: ArrayBuffer) => {
          bodies.push(Buffer.from(body).toString('utf8'));
          return 'sl://local/artifact';
        },
      },
    } as unknown as Dependencies;

    const outcome = await executeBuiltinTransform(deps, ctx);
    expect(outcome.status).toBe('succeeded');
    expect(bodies.join('\n')).toContain('品牌：ACME');
    expect(bodies.join('\n')).toContain('你好 张三');
  });
});
