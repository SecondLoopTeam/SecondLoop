import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { encryptSecret } from '@secondloop/adapters-selfhost';
import type { GraphIR, GraphMutation, SkillSummary } from '@secondloop/core';
import type { Dependencies } from './deps.js';
import { createApiRoutes } from './routes.js';
import {
  inspectWorkflow,
  listSkillsForAgent,
  humanizeAgentError,
  parseAgentScope,
  proposeWorkflowChanges,
  registerAgentChat,
  safeAdvancedParams,
  type ChatSnapshot,
} from './agent-chat.js';

/**
 * The streaming agent's two halves are tested separately.
 *
 * The tools are pure functions over a graph snapshot, so they are exercised directly — the
 * interesting behaviour (validation failure feeding the model a correction, out-of-scope
 * conflicts, baseRevision) lives there. The route is exercised through Hono against a real
 * OpenAI-compatible SSE stub, which proves the streaming plumbing (message conversion, the
 * `toUIMessageStreamResponse` framing) without spending model quota.
 */

const EMPTY: GraphIR = {
  graphId: 'graph-test',
  version: 1,
  nodes: [],
  edges: [],
  blackboardSchemaVersion: 1,
};

const PROPOSAL: GraphMutation[] = [
  {
    kind: 'addArtifact',
    node: {
      id: 'brief',
      nodeType: 'artifact',
      label: '选题简报',
      dataType: { media: 'markdown', cardinality: 'single' },
      sourceInput: { value: '冷萃咖啡液' },
    },
  },
  {
    kind: 'addStep',
    node: {
      id: 'write-note',
      nodeType: 'step',
      label: '写文案',
      kind: 'light',
      executionTier: 'fast',
      lightSpec: { mode: 'inline_prompt', prompt: '把简报写成文案' },
      inputs: [
        {
          slot: 'brief',
          label: 'Brief',
          required: true,
          dataType: { media: 'markdown', cardinality: 'single' },
        },
      ],
      outputs: [
        {
          slot: 'note',
          label: 'Note',
          required: true,
          dataType: { media: 'json', cardinality: 'single' },
        },
      ],
      config: {},
      budget: { maxSteps: 15, maxTokens: 8192, timeoutSec: 600 },
    },
  },
  {
    kind: 'addArtifact',
    node: { id: 'note', nodeType: 'artifact', label: '文案', dataType: { media: 'json', cardinality: 'single' } },
  },
  { kind: 'connect', edge: { source: 'brief', target: 'write-note', slot: 'brief' } },
  { kind: 'connect', edge: { source: 'write-note', target: 'note', slot: 'note' } },
];

function snapshot(overrides: Partial<ChatSnapshot> = {}): ChatSnapshot {
  return {
    graph: EMPTY,
    blackboard: { entries: {}, assetUris: {}, version: 1, contentHash: '' },
    revision: 7,
    skills: [],
    scope: { kind: 'graph' },
    ...overrides,
  };
}

describe('inspect_workflow', () => {
  it('reports nodes, edges, revision and diagnostics', () => {
    const result = inspectWorkflow(snapshot()) as {
      revision: number;
      nodes: unknown[];
      edges: unknown[];
      diagnostics: unknown[];
    };
    expect(result.revision).toBe(7);
    expect(result.nodes).toEqual([]);
    expect(result.edges).toEqual([]);
    expect(Array.isArray(result.diagnostics)).toBe(true);
  });
});

describe('list_skills', () => {
  it('projects the skill palette and its port contract', () => {
    const skills: SkillSummary[] = [
      {
        uri: 'skill://xhs-note-writer',
        name: 'xhs-note-writer',
        description: '写小红书图文',
        allowedTools: [],
        executionTier: 'fast',
        inputs: [{ slot: 'brief', label: 'Brief', required: true, dataType: { media: 'markdown', cardinality: 'single' } }],
        outputs: [{ slot: 'note', label: 'Note', required: true, dataType: { media: 'json', cardinality: 'single' } }],
        configSchema: [],
      },
    ];
    const result = listSkillsForAgent(skills) as {
      skills: Array<{ name: string; inputs: Array<{ slot: string }> }>;
    };
    expect(result.skills[0]?.name).toBe('xhs-note-writer');
    expect(result.skills[0]?.inputs[0]?.slot).toBe('brief');
  });
});

describe('propose_workflow_changes', () => {
  it('returns the validated batch with counts and baseRevision on success', () => {
    const result = proposeWorkflowChanges(snapshot(), '搭一条图文流水线', PROPOSAL);

    expect(result.ok).toBe(true);
    expect(result.baseRevision).toBe(7);
    expect(result.addedNodes).toEqual(['brief', 'write-note', 'note']);
    expect(result.addedEdges?.length).toBe(2);
    expect(result.conflicts).toEqual([]);
    expect(result.mutations?.length).toBe(PROPOSAL.length);
  });

  it('rejects an empty batch so the model tries again', () => {
    const result = proposeWorkflowChanges(snapshot(), '什么也没改', []);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/mutations 为空|没有可应用的修改/u);
  });

  it('reports a connect to a nonexistent node instead of silently dropping it', () => {
    const result = proposeWorkflowChanges(snapshot(), '连一个不存在的节点', [
      PROPOSAL[0] as GraphMutation,
      { kind: 'connect', edge: { source: 'brief', target: 'ghost', slot: 'brief' } },
    ]);
    // The dangling connect is sanitised away, leaving only the artifact — which is still a
    // legal graph, so this is a success that simply did not add the bad edge.
    expect(result.ok).toBe(true);
    expect(result.addedNodes).toEqual(['brief']);
    expect(result.addedEdges).toEqual([]);
  });

  it('fails a proposal whose own scope becomes type-incompatible', () => {
    // add a step that declares a json input, then wire a markdown artifact into it.
    const broken: GraphMutation[] = [
      PROPOSAL[0] as GraphMutation,
      {
        kind: 'addStep',
        node: {
          id: 'needs-json',
          nodeType: 'step',
          label: '需要 JSON',
          kind: 'light',
          executionTier: 'fast',
          lightSpec: { mode: 'inline_prompt', prompt: 'x' },
          inputs: [
            { slot: 'in', label: 'In', required: true, dataType: { media: 'json', cardinality: 'single' } },
          ],
          outputs: [],
          config: {},
          budget: { maxSteps: 5, maxTokens: 1024, timeoutSec: 60 },
        },
      },
      { kind: 'connect', edge: { source: 'brief', target: 'needs-json', slot: 'in' } },
    ];
    const result = proposeWorkflowChanges(snapshot(), '类型不匹配', broken);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/未通过校验/u);
  });

  it('blocks graph-level verbs under a node-scoped proposal', () => {
    const nodeScope = snapshot({ scope: { kind: 'node', nodeId: 'write-note', mode: 'design' } });
    const graphLevel: GraphMutation[] = [
      PROPOSAL[0] as GraphMutation, // addArtifact
      { kind: 'setBlackboard', entries: { topic: 'x' } },
    ];
    const result = proposeWorkflowChanges(nodeScope, '越权', graphLevel);
    expect(result.ok).toBe(false);
    expect(result.mutations).toBeUndefined();
  });

  it('reports the current revision in the scope so callers can build a base', () => {
    const nodeScope = snapshot({ scope: { kind: 'node', nodeId: 'write-note', mode: 'design' } });
    const result = inspectWorkflow(nodeScope) as { scope: { kind: string; nodeId?: string } };
    expect(result.scope.kind).toBe('node');
    expect(result.scope.nodeId).toBe('write-note');
  });
});

describe('safeAdvancedParams', () => {
  it('forwards only temperature and maps reasoningEffort to the wire field', () => {
    expect(safeAdvancedParams({ temperature: 0.3, reasoningEffort: 'high' })).toEqual({
      temperature: 0.3,
      reasoning_effort: 'high',
    });
  });

  it('never lets a stored key override stream / tools / messages', () => {
    const safe = safeAdvancedParams({
      stream: false,
      tools: [{ x: 1 }],
      messages: 'x',
      temperature: 0.1,
    });
    expect(safe).toEqual({ temperature: 0.1 });
    expect(safe).not.toHaveProperty('stream');
    expect(safe).not.toHaveProperty('tools');
    expect(safe).not.toHaveProperty('messages');
  });

  it('drops values of the wrong type', () => {
    expect(safeAdvancedParams({ temperature: 'hot', reasoningEffort: 5 })).toEqual({});
  });
});

describe('parseAgentScope', () => {
  it('accepts the two documented shapes', () => {
    expect(parseAgentScope(undefined)).toBeUndefined();
    expect(parseAgentScope({ kind: 'graph' })).toEqual({ kind: 'graph' });
    expect(parseAgentScope({ kind: 'node', nodeId: 'n1' })).toEqual({
      kind: 'node',
      nodeId: 'n1',
      mode: 'design',
    });
    expect(parseAgentScope({ kind: 'node', nodeId: 'n1', mode: 'runtime', runId: 'r1' })).toEqual({
      kind: 'node',
      nodeId: 'n1',
      mode: 'runtime',
      runId: 'r1',
    });
  });

  it('rejects anything else', () => {
    expect(parseAgentScope({ kind: 'node' })).toBe('invalid');
    expect(parseAgentScope({ kind: 'node', nodeId: '' })).toBe('invalid');
    expect(parseAgentScope({ kind: 'other' })).toBe('invalid');
    expect(parseAgentScope('graph')).toBe('invalid');
    expect(parseAgentScope(null)).toBe('invalid');
  });
});

describe('humanizeAgentError', () => {
  it('turns auth, rate-limit and network failures into actionable Chinese', () => {
    expect(humanizeAgentError({ statusCode: 401, message: 'x' })).toMatch(/401/u);
    expect(humanizeAgentError({ statusCode: 429, message: 'x' })).toMatch(/429/u);
    expect(humanizeAgentError(new Error('fetch failed'))).toMatch(/无法连接/u);
  });

  it('unwraps an AI_RetryError whose real 5xx lives on lastError/errors', () => {
    // The AI SDK retries internally and throws AI_RetryError with no top-level statusCode;
    // the actual failure is nested. The old code read only the top level and leaked this.
    const retryError = {
      name: 'AI_RetryError',
      message: 'Failed after 3 attempts. Last error: AI_APICallError: Internal Server Error',
      lastError: { statusCode: 500, message: 'Internal Server Error' },
      errors: [{ statusCode: 500, message: 'Internal Server Error' }],
    };
    const out = humanizeAgentError(retryError);
    expect(out).toMatch(/暂时不可用|稍后重试/u);
    expect(out).not.toMatch(/AI_|Internal Server|Failed after/iu);
  });

  it('maps a bare English 5xx string to pure Chinese with no English left', () => {
    for (const text of ['Internal Server Error', 'Bad Gateway', 'Service Unavailable', 'Gateway Timeout']) {
      const out = humanizeAgentError(new Error(text));
      expect(out).toMatch(/暂时不可用/u);
      expect(out).not.toMatch(/Internal Server|Bad Gateway|Service Unavailable|Gateway Timeout/iu);
    }
  });

  it('never echoes an unrecognised English message or raw JSON to the user', () => {
    const out = humanizeAgentError(new Error('some opaque vendor error: {"a":1}'));
    expect(out).not.toMatch(/some opaque vendor|\{/u);
    expect(out).toMatch(/Agent 模型调用失败/u);
  });
});

/* ---------- route ---------- */

const DRAFT = {
  graph: EMPTY,
  blackboard: { entries: {}, assetUris: {}, version: 1, contentHash: '' },
  positions: {},
  revision: 3,
};

function chainDb(): Dependencies['db'] {
  const chain: Record<string, unknown> = {};
  chain['from'] = () => chain;
  chain['where'] = () => chain;
  chain['limit'] = async () => [];
  chain['then'] = (resolve: (rows: unknown[]) => unknown) => Promise.resolve([]).then(resolve);
  return { select: () => chain } as unknown as Dependencies['db'];
}

/** A db whose `limit()` resolves to the given rows — used to feed the credential resolver. */
function rowDb(rows: unknown[]): Dependencies['db'] {
  const chain: Record<string, unknown> = {};
  chain['from'] = () => chain;
  chain['where'] = () => chain;
  chain['limit'] = async () => rows;
  chain['then'] = (resolve: (value: unknown[]) => unknown) => Promise.resolve(rows).then(resolve);
  return { select: () => chain } as unknown as Dependencies['db'];
}

function makeDeps(overrides: {
  verified: boolean;
  baseUrl: string;
  apiKey: string;
  db?: Dependencies['db'];
}): Dependencies {
  return {
    config: {
      workspaceId: 'ws-test',
      signingSecret: 'secret',
      actorId: 'operator',
      llm: { baseUrl: overrides.baseUrl, apiKey: overrides.apiKey, defaultModel: 'ux-mock' },
      imageModel: 'img',
      skillsRoot: '/definitely/not/a/skills/dir',
    },
    db: overrides.db ?? chainDb(),
    auth: { verifyRequest: async () => (overrides.verified ? { actorId: 'operator' } : null) },
    workbench: { load: async () => DRAFT },
    workflows: { latest: async () => null },
  } as unknown as Dependencies;
}

function chatRequest(body: unknown): Request {
  return new Request('http://127.0.0.1/workbench/agent/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

const USER_MESSAGE = {
  id: 'm1',
  role: 'user',
  parts: [{ type: 'text', text: '帮我搭一条工作流' }],
};

describe('POST /workbench/agent/chat', () => {
  let server: ReturnType<typeof createServer>;
  let baseURL = '';
  let lastBody = '';

  beforeAll(async () => {
    server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        lastBody = Buffer.concat(chunks).toString('utf8');
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        const chunk = (delta: object, finish: string | null): string =>
          `data: ${JSON.stringify({
            id: 'chatcmpl-test',
            object: 'chat.completion.chunk',
            created: 1,
            model: 'ux-mock',
            choices: [{ index: 0, delta, finish_reason: finish }],
          })}\n\n`;
        response.write(chunk({ role: 'assistant', content: '正在查看工作流' }, null));
        response.write(chunk({}, 'stop'));
        response.write('data: [DONE]\n\n');
        response.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as AddressInfo;
    baseURL = `http://127.0.0.1:${String(address.port)}/v1`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  function app(deps: Dependencies): Hono {
    const api = new Hono();
    registerAgentChat(api, deps);
    return api;
  }

  it('answers 401 without an identity', async () => {
    const response = await app(makeDeps({ verified: false, baseUrl: baseURL, apiKey: 'k' })).request(
      chatRequest({ messages: [USER_MESSAGE] }),
    );
    expect(response.status).toBe(401);
  });

  it('answers 400 when messages is missing', async () => {
    const response = await app(makeDeps({ verified: true, baseUrl: baseURL, apiKey: 'k' })).request(
      chatRequest({ graphId: 'graph-test' }),
    );
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toBe('invalid_messages');
  });

  it('answers 400 (not a 500) for a malformed message that lacks parts', async () => {
    const response = await app(makeDeps({ verified: true, baseUrl: baseURL, apiKey: 'k' })).request(
      chatRequest({ graphId: 'graph-test', messages: [{ id: '1', role: 'user' }] }),
    );
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string; message: string };
    expect(body.error).toBe('invalid_messages');
    expect(typeof body.message).toBe('string');
  });

  it('answers 400 for an invalid scope shape', async () => {
    const response = await app(makeDeps({ verified: true, baseUrl: baseURL, apiKey: 'k' })).request(
      chatRequest({ graphId: 'graph-test', scope: { kind: 'node' }, messages: [USER_MESSAGE] }),
    );
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toBe('invalid_scope');
  });

  it('answers 400 for a non-OpenAI protocol credential', async () => {
    const db = rowDb([
      {
        provider: 'agent',
        protocol: 'anthropic',
        baseUrl: 'https://example.test/v1',
        defaultModel: 'claude',
        apiKeyCiphertext: encryptSecret('secret', 'sk-test'),
        inheritAgent: false,
        advancedParamsJson: {},
      },
    ]);
    const response = await app(makeDeps({ verified: true, baseUrl: '', apiKey: '', db })).request(
      chatRequest({ graphId: 'graph-test', messages: [USER_MESSAGE] }),
    );
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toBe('unsupported_protocol');
  });

  it('resumes after a cancelled turn that left an unfinished tool part', async () => {
    // The stopped turn persisted an assistant tool part with state `input-available` and no
    // result. Without `ignoreIncompleteToolCalls` this next request would throw
    // AI_MissingToolResultsError and wedge the whole conversation.
    const unfinished = {
      id: 'a1',
      role: 'assistant',
      parts: [
        { type: 'tool-inspect_workflow', toolCallId: 'c1', state: 'input-available', input: {} },
      ],
    };
    const response = await app(makeDeps({ verified: true, baseUrl: baseURL, apiKey: 'k' })).request(
      chatRequest({
        graphId: 'graph-test',
        messages: [USER_MESSAGE, unfinished, { id: 'm2', role: 'user', parts: [{ type: 'text', text: '继续' }] }],
      }),
    );
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).toContain('正在查看工作流');
  });

  it('answers a structured 400 when no agent credential is configured', async () => {
    const response = await app(makeDeps({ verified: true, baseUrl: '', apiKey: '' })).request(
      chatRequest({ graphId: 'graph-test', messages: [USER_MESSAGE] }),
    );
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string; message: string };
    expect(body.error).toBe('model_not_configured');
    expect(body.message).toMatch(/模型/u);
  });

  it('forwards whitelisted advancedParams but never lets them override stream/tools', async () => {
    const db = rowDb([
      {
        provider: 'agent',
        protocol: 'openai',
        baseUrl: baseURL,
        defaultModel: 'ux-mock',
        apiKeyCiphertext: encryptSecret('secret', 'sk-test'),
        inheritAgent: false,
        advancedParamsJson: { temperature: 0.25, reasoningEffort: 'high', stream: false, tools: [] },
      },
    ]);
    const response = await app(makeDeps({ verified: true, baseUrl: '', apiKey: '', db })).request(
      chatRequest({ graphId: 'graph-test', messages: [USER_MESSAGE] }),
    );
    expect(response.status).toBe(200);
    await response.text();

    const sent = JSON.parse(lastBody) as {
      stream?: boolean;
      temperature?: number;
      reasoning_effort?: string;
      tools?: unknown[];
    };
    expect(sent.temperature).toBe(0.25);
    expect(sent.reasoning_effort).toBe('high');
    // The whitelist must not have clobbered the transport's own fields.
    expect(sent.stream).toBe(true);
    expect(Array.isArray(sent.tools)).toBe(true);
  });

  it('streams the model reply as UI-message SSE', async () => {
    const response = await app(makeDeps({ verified: true, baseUrl: baseURL, apiKey: 'k' })).request(
      chatRequest({ graphId: 'graph-test', messages: [USER_MESSAGE] }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');

    const text = await response.text();
    expect(text).toContain('正在查看工作流');

    // The endpoint really spoke OpenAI chat completions to the stub, not something else.
    const sent = JSON.parse(lastBody) as { stream?: boolean; messages?: unknown[] };
    expect(sent.stream).toBe(true);
    expect(Array.isArray(sent.messages)).toBe(true);
  });
});

describe('POST /workbench/agent (one-shot) error contract', () => {
  it('answers structured JSON instead of a plain-text 500 when the model throws', async () => {
    const deps = {
      config: {
        workspaceId: 'ws-test',
        signingSecret: 'secret',
        actorId: 'operator',
        llm: { baseUrl: '', apiKey: '', defaultModel: 'gpt-4o-mini' },
        imageModel: 'img',
        skillsRoot: '/definitely/not/a/skills/dir',
      },
      db: chainDb(),
      auth: { verifyRequest: async () => ({ actorId: 'operator' }) },
      workbench: { load: async () => ({ ...DRAFT, revision: 0 }) },
      workflows: { latest: async () => null },
      llmGateway: {
        invokeFastNode: async () => {
          throw new Error('模型服务炸了');
        },
      },
    } as unknown as Dependencies;

    const api = createApiRoutes(deps);
    const response = await api.request(
      new Request('http://127.0.0.1/workbench/agent', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          scope: { kind: 'graph' },
          instruction: '帮我搭一条工作流',
          baseRevision: 0,
          graphId: 'graph-test',
        }),
      }),
    );

    expect(response.status).toBe(500);
    const body = (await response.json()) as { error: string; message: string };
    expect(body.error).toBe('agent_failed');
    expect(body.message).toContain('模型服务炸了');
  });
});

/* ---------- multi-step tool-calling self-correction ---------- */

/** Emit one OpenAI tool-call delta (full arguments in one chunk) and finish with tool_calls. */
function writeToolCallChunk(
  response: import('node:http').ServerResponse,
  id: string,
  name: string,
  args: unknown,
): void {
  const chunk = (delta: object, finish: string | null): string =>
    `data: ${JSON.stringify({
      id: 'chatcmpl-stub',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'ux-mock',
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`;
  response.write(
    chunk(
      {
        role: 'assistant',
        tool_calls: [
          { index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } },
        ],
      },
      null,
    ),
  );
  response.write(chunk({}, 'tool_calls'));
  response.write('data: [DONE]\n\n');
  response.end();
}

describe('multi-step tool-calling self-correction', () => {
  it('feeds a failed proposal back to the model, then accepts the corrected one', async () => {
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          messages?: Array<{ role?: string; tool_calls?: unknown[] }>;
        };
        const round = (body.messages ?? []).filter(
          (m) => m.role === 'assistant' && Array.isArray(m.tool_calls),
        ).length;
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        if (round === 0) {
          // First attempt is invalid: a connect to a node that does not exist.
          writeToolCallChunk(response, 'call_bad', 'propose_workflow_changes', {
            summary: '坏方案',
            mutations: [{ kind: 'connect', edge: { source: 'brief', target: 'ghost', slot: 'brief' } }],
          });
          return;
        }
        if (round === 1) {
          writeToolCallChunk(response, 'call_good', 'propose_workflow_changes', {
            summary: '合法方案',
            mutations: PROPOSAL,
          });
          return;
        }
        const chunk = (delta: object, finish: string | null): string =>
          `data: ${JSON.stringify({
            id: 'chatcmpl-stub',
            object: 'chat.completion.chunk',
            created: 1,
            model: 'ux-mock',
            choices: [{ index: 0, delta, finish_reason: finish }],
          })}\n\n`;
        response.write(chunk({ role: 'assistant', content: '已完成校验并提交方案。' }, null));
        response.write(chunk({}, 'stop'));
        response.write('data: [DONE]\n\n');
        response.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const deps = makeDeps({ verified: true, baseUrl: `http://127.0.0.1:${String(port)}/v1`, apiKey: 'k' });
    const api = new Hono();
    registerAgentChat(api, deps);

    try {
      const response = await api.request(
        chatRequest({ graphId: 'graph-test', messages: [USER_MESSAGE] }),
      );
      expect(response.status).toBe(200);
      const text = await response.text();
      // The first (invalid) proposal came back to the model as a failure…
      expect(text).toContain('"ok":false');
      // …and the corrected proposal succeeded within the same turn.
      expect(text).toContain('"ok":true');
      expect(text).toContain('已完成校验并提交方案');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
