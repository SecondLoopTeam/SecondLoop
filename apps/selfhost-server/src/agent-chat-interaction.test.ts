import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Hono } from 'hono';
import { drizzle } from 'drizzle-orm/postgres-js';
import type { PgDatabase } from 'drizzle-orm/pg-core';
import postgres from 'postgres';
import { createEnvModelCatalog, type SelfhostModelCatalog } from '@secondloop/adapters-selfhost';
import type { InteractionCardStore } from '@secondloop/core';
import type { GraphIR, InteractionCardV1 } from '@secondloop/core';
import type { Dependencies } from './deps.js';
import { createInteractionCardStore } from './deps.js';
import { registerAgentChat, createWorkflowAgentTools } from './agent-chat.js';

/**
 * Issue #95 WP1 Seam S5: the chat turn's interaction-card behaviour against a real card store and
 * a scripted OpenAI-compatible model.
 *
 * Proves: a persisted card ends the turn without a second model call; a malformed card is repaired
 * once and then persists; two malformed cards fall back to plain text with nothing stored; a plain
 * free-text message supersedes a lingering card; and `interactionId` continuation injects the
 * authoritative DB answer, marks it consumed, and rejects a replay.
 */

type SqlClient = ReturnType<typeof postgres>;

function testDatabaseUrl(): string {
  return (
    process.env.SECONDLOOP_TEST_DATABASE_URL ??
    'postgres://secondloop:secondloop@127.0.0.1:55432/secondloop'
  );
}

async function loadCardDdl(): Promise<string[]> {
  const files = ['0025_step_edit_tasks.sql', '0026_step_edit_linkage.sql', '0029_interaction_cards_and_failure_diagnosis.sql'];
  const chunks = await Promise.all(
    files.map((file) =>
      readFile(new URL(`../../../packages/db/migrations/${file}`, import.meta.url), 'utf8'),
    ),
  );
  return chunks
    .join('\n--> statement-breakpoint\n')
    .split(/\n\s*-->\s*statement-breakpoint\s*\n/u)
    .map((statement) => statement.trim())
    .filter((statement) => statement !== '');
}

async function withDb<T>(run: (db: PgDatabase<any>) => Promise<T>): Promise<T> {
  const schema = `agent_chat_interaction_${randomUUID().replaceAll('-', '')}`;
  const client = postgres(testDatabaseUrl(), { max: 1 });
  try {
    await client.unsafe(`CREATE SCHEMA "${schema}"`);
    await client.unsafe(`SET search_path TO "${schema}"`);
    for (const statement of await loadCardDdl()) await client.unsafe(statement);
    return await run(drizzle(client) as unknown as PgDatabase<any>);
  } finally {
    await client.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await client.end({ timeout: 5 });
  }
}

const WS = 'ws-test';
const GRAPH_ID = 'graph-test';

const DRAFT = {
  graph: {
    graphId: GRAPH_ID,
    version: 1,
    nodes: [],
    edges: [],
    blackboardSchemaVersion: 1,
  } satisfies GraphIR,
  blackboard: { entries: {}, assetUris: {}, version: 1, contentHash: '' },
  positions: {},
  revision: 3,
};

const USER_MESSAGE = {
  id: 'm1',
  role: 'user',
  parts: [{ type: 'text', text: '帮我搭一条工作流' }],
};

const VALID_CARD: InteractionCardV1 = {
  version: 1,
  kind: 'single_choice',
  title: '选择排序方式',
  options: [
    { id: 'likes', label: '按点赞数' },
    { id: 'time', label: '按发布时间' },
  ],
};

const INVALID_CARD = {
  version: 1,
  kind: 'single_choice',
  title: '坏卡',
  options: [{ id: 'only', label: '只有一个' }],
};

function chatRequest(body: unknown): Request {
  return new Request('http://127.0.0.1/workbench/agent/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function makeDeps(args: {
  baseUrl: string;
  apiKey: string;
  interactionCards: ReturnType<typeof createInteractionCardStore>;
  db: PgDatabase<any>;
  catalog?: SelfhostModelCatalog;
}): Dependencies {
  return {
    config: {
      workspaceId: WS,
      signingSecret: 'secret',
      actorId: 'operator',
      llm: { baseUrl: args.baseUrl, apiKey: args.apiKey, defaultModel: 'ux-mock' },
      imageModel: 'img',
      skillsRoot: '/definitely/not/a/skills/dir',
    },
    db: args.db,
    catalog:
      args.catalog ??
      createEnvModelCatalog({ baseUrl: args.baseUrl, apiKey: args.apiKey, model: 'ux-mock', imageModel: 'img' }),
    auth: { verifyRequest: async () => ({ actorId: 'operator', workspaceId: WS }) },
    workbench: { load: async () => DRAFT },
    workflows: { latest: async () => null },
    interactionCards: args.interactionCards,
  } as unknown as Dependencies;
}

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
        tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
      },
      null,
    ),
  );
  response.write(chunk({}, 'tool_calls'));
  response.write('data: [DONE]\n\n');
  response.end();
}

function writeTextChunk(response: import('node:http').ServerResponse, text: string): void {
  const chunk = (delta: object, finish: string | null): string =>
    `data: ${JSON.stringify({
      id: 'chatcmpl-stub',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'ux-mock',
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`;
  response.write(chunk({ role: 'assistant', content: text }, null));
  response.write(chunk({}, 'stop'));
  response.write('data: [DONE]\n\n');
  response.end();
}

interface StubState {
  requests: number;
  bodies: string[];
}

function startModelServer(
  respond: (
    round: number,
    body: { messages?: Array<{ role?: string; content?: unknown; tool_calls?: unknown[] }> },
    response: import('node:http').ServerResponse,
    state: StubState,
  ) => void,
): Promise<{ baseUrl: string; state: StubState; close: () => Promise<void> }> {
  const state: StubState = { requests: 0, bodies: [] };
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      state.requests += 1;
      state.bodies.push(raw);
      const body = JSON.parse(raw) as {
        messages?: Array<{ role?: string; content?: unknown; tool_calls?: unknown[] }>;
      };
      const round = (body.messages ?? []).filter(
        (m) => m.role === 'assistant' && Array.isArray(m.tool_calls),
      ).length;
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      respond(round, body, response, state);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      resolve({
        baseUrl: `http://127.0.0.1:${String(port)}/v1`,
        state,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

async function readChat(app: Hono, body: unknown): Promise<Response> {
  const response = await app.request(chatRequest(body));
  // Consume the whole stream so background tool work settles before assertions.
  await response.text();
  return response;
}

describe('agent chat — request_interaction_card tool', () => {
  it('persists a valid card and ends the turn without a second model call', async () => {
    await withDb(async (db) => {
      const store = createInteractionCardStore(db);
      const server = await startModelServer((round, _body, response) => {
        if (round === 0) writeToolCallChunk(response, 'call_card', 'request_interaction_card', VALID_CARD);
        else writeTextChunk(response, '已就绪');
      });
      try {
        const deps = makeDeps({ baseUrl: server.baseUrl, apiKey: 'k', interactionCards: store, db });
        const app = new Hono();
        registerAgentChat(app, deps);
        const response = await readChat(app, { graphId: GRAPH_ID, messages: [USER_MESSAGE] });
        expect(response.status).toBe(200);
        // stopWhen ends the loop the moment the card is persisted.
        expect(server.state.requests).toBe(1);
        const cards = await store.list({ workspaceId: WS, graphId: GRAPH_ID, scope: 'chat' });
        expect(cards).toHaveLength(1);
        expect(cards[0]?.status).toBe('pending');
        expect(cards[0]?.payload.title).toBe('选择排序方式');
      } finally {
        await server.close();
      }
    });
  }, 30_000);

  it('feeds an invalid card back once, then accepts the repaired card', async () => {
    await withDb(async (db) => {
      const store = createInteractionCardStore(db);
      const server = await startModelServer((round, _body, response) => {
        if (round === 0) writeToolCallChunk(response, 'call_bad', 'request_interaction_card', INVALID_CARD);
        else if (round === 1) writeToolCallChunk(response, 'call_good', 'request_interaction_card', VALID_CARD);
        else writeTextChunk(response, '已就绪');
      });
      try {
        const deps = makeDeps({ baseUrl: server.baseUrl, apiKey: 'k', interactionCards: store, db });
        const app = new Hono();
        registerAgentChat(app, deps);
        const response = await readChat(app, { graphId: GRAPH_ID, messages: [USER_MESSAGE] });
        expect(response.status).toBe(200);
        expect(server.state.requests).toBe(2);
        const cards = await store.list({ workspaceId: WS, graphId: GRAPH_ID, scope: 'chat' });
        expect(cards).toHaveLength(1);
        expect(cards[0]?.payload.title).toBe('选择排序方式');
      } finally {
        await server.close();
      }
    });
  }, 30_000);

  it('falls back to plain text after two malformed cards and never persists a card', async () => {
    await withDb(async (db) => {
      const store = createInteractionCardStore(db);
      const server = await startModelServer((round, _body, response) => {
        if (round < 2) writeToolCallChunk(response, `call_bad_${String(round)}`, 'request_interaction_card', INVALID_CARD);
        else writeTextChunk(response, '请直接告诉我你的偏好');
      });
      try {
        const deps = makeDeps({ baseUrl: server.baseUrl, apiKey: 'k', interactionCards: store, db });
        const app = new Hono();
        registerAgentChat(app, deps);
        const response = await readChat(app, { graphId: GRAPH_ID, messages: [USER_MESSAGE] });
        expect(response.status).toBe(200);
        const cards = await store.list({ workspaceId: WS, graphId: GRAPH_ID, scope: 'chat' });
        expect(cards).toHaveLength(0);
      } finally {
        await server.close();
      }
    });
  }, 30_000);

  it('supersedes a lingering pending card when the next turn is plain free text', async () => {
    await withDb(async (db) => {
      const store = createInteractionCardStore(db);
      const seeded = await store.createPending({
        workspaceId: WS,
        graphId: GRAPH_ID,
        scope: 'chat',
        conversationKey: GRAPH_ID,
        payload: VALID_CARD,
      });
      const server = await startModelServer((_round, _body, response) => writeTextChunk(response, '好的'));
      try {
        const deps = makeDeps({ baseUrl: server.baseUrl, apiKey: 'k', interactionCards: store, db });
        const app = new Hono();
        registerAgentChat(app, deps);
        const response = await readChat(app, { graphId: GRAPH_ID, messages: [USER_MESSAGE] });
        expect(response.status).toBe(200);
        const after = await store.load(WS, seeded.id);
        expect(after?.status).toBe('superseded');
      } finally {
        await server.close();
      }
    });
  }, 30_000);

  it('injects the authoritative DB answer on interactionId continuation, consumes it, and rejects replay', async () => {
    await withDb(async (db) => {
      const store = createInteractionCardStore(db);
      const seeded = await store.createPending({
        workspaceId: WS,
        graphId: GRAPH_ID,
        scope: 'chat',
        conversationKey: GRAPH_ID,
        payload: VALID_CARD,
      });
      const claimed = await store.claimForSubmit(seeded.id, Date.now());
      expect(claimed?.status).toBe('submitting');
      await store.settleAnswer(
        seeded.id,
        { response: { kind: 'single_choice', optionId: 'likes' }, answerSummary: '已选择：按点赞数' },
        Date.now(),
      );

      const server = await startModelServer((_round, _body, response) => writeTextChunk(response, '好的，继续'));
      try {
        const deps = makeDeps({ baseUrl: server.baseUrl, apiKey: 'k', interactionCards: store, db });
        const app = new Hono();
        registerAgentChat(app, deps);

        const response = await readChat(app, {
          graphId: GRAPH_ID,
          interactionId: seeded.id,
          messages: [
            { id: 'm2', role: 'user', parts: [{ type: 'text', text: '已选择：按点赞数' }] },
          ],
        });
        expect(response.status).toBe(200);
        // The server-side authoritative answer made it into the model request…
        const payload = server.state.bodies.join('\n');
        expect(payload).toContain('选择排序方式');
        expect(payload).toContain('已选择：按点赞数');
        // …and the card is marked consumed.
        const consumed = await store.load(WS, seeded.id);
        expect(typeof consumed?.consumedAt).toBe('number');

        // A replay of the same interactionId is rejected without another model call.
        const before = server.state.requests;
        const replay = await app.request(
          chatRequest({
            graphId: GRAPH_ID,
            interactionId: seeded.id,
            messages: [{ id: 'm3', role: 'user', parts: [{ type: 'text', text: '再来一次' }] }],
          }),
        );
        expect(replay.status).toBe(409);
        expect(((await replay.json()) as { error: string }).error).toBe('interaction_already_consumed');
        expect(server.state.requests).toBe(before);
      } finally {
        await server.close();
      }
    });
  }, 30_000);
});

function chatSnapshot() {
  return {
    graph: DRAFT.graph,
    blackboard: DRAFT.blackboard,
    revision: DRAFT.revision,
    skills: [],
    scope: { kind: 'graph' as const },
  };
}

type ExecutableTool = {
  execute?: (input: unknown, options?: { toolCallId?: string }) => Promise<unknown>;
};

describe('agent chat — request_interaction_card tool unit', () => {
  it('returns interaction_unavailable when the store is not wired', async () => {
    const tools = createWorkflowAgentTools(chatSnapshot(), { workspaceId: WS, workflowId: GRAPH_ID });
    const tool = tools['request_interaction_card'] as unknown as ExecutableTool;
    const out = await tool.execute!(VALID_CARD, { toolCallId: 'c1' });
    expect(out).toMatchObject({ ok: false, code: 'interaction_unavailable' });
  });

  it('treats version/kind type errors as recoverable invalid_card in execute (not an SDK error)', async () => {
    const created: InteractionCardV1[] = [];
    const fakeStore = {
      createPending: async (params: { payload: InteractionCardV1 }) => {
        created.push(params.payload);
        return { id: 'card-1', payload: params.payload, status: 'pending' };
      },
    } as unknown as InteractionCardStore;
    const tools = createWorkflowAgentTools(chatSnapshot(), {
      workspaceId: WS,
      workflowId: GRAPH_ID,
      interactionCards: fakeStore,
      interactionConversationKey: GRAPH_ID,
    });
    const tool = tools['request_interaction_card'] as unknown as ExecutableTool;

    const wrongVersion = await tool.execute!(
      { version: '1', kind: 'single_choice', title: 'x', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] },
      { toolCallId: 'c1' },
    );
    expect(wrongVersion).toMatchObject({ ok: false, code: 'invalid_card', attempt: 1 });
    expect(created).toHaveLength(0);

    const good = await tool.execute!(
      { version: 1, kind: 'confirm', title: '确认继续？' },
      { toolCallId: 'c2' },
    );
    expect(good).toMatchObject({ ok: true, persisted: true });
    expect(created).toHaveLength(1);
  });

  it('invokes execute on a non-conforming version in the real stream (schema is pure passthrough)', async () => {
    await withDb(async (db) => {
      const store = createInteractionCardStore(db);
      const server = await startModelServer((round, _body, response) => {
        if (round === 0) {
          writeToolCallChunk(response, 'call_bad_version', 'request_interaction_card', { ...VALID_CARD, version: '1' });
        } else if (round === 1) {
          writeToolCallChunk(response, 'call_good', 'request_interaction_card', VALID_CARD);
        } else {
          writeTextChunk(response, '已就绪');
        }
      });
      try {
        const deps = makeDeps({ baseUrl: server.baseUrl, apiKey: 'k', interactionCards: store, db });
        const app = new Hono();
        registerAgentChat(app, deps);
        const response = await app.request(chatRequest({ graphId: GRAPH_ID, messages: [USER_MESSAGE] }));
        const text = await response.text();
        // If the AI SDK had rejected the wrong type we would see an SDK tool-input error, not our
        // own `invalid_card` repair payload — proving execute ran and self-repair stayed in play.
        expect(text).toContain('invalid_card');
        expect(server.state.requests).toBe(2);
        const cards = await store.list({ workspaceId: WS, graphId: GRAPH_ID, scope: 'chat' });
        expect(cards).toHaveLength(1);
      } finally {
        await server.close();
      }
    });
  }, 30_000);

  it('does not stop a normal multi-step tool turn (non-card tools keep looping)', async () => {
    await withDb(async (db) => {
      const store = createInteractionCardStore(db);
      const server = await startModelServer((round, _body, response) => {
        if (round < 2) writeToolCallChunk(response, `call_inspect_${String(round)}`, 'inspect_workflow', {});
        else writeTextChunk(response, '已整理好方案');
      });
      try {
        const deps = makeDeps({ baseUrl: server.baseUrl, apiKey: 'k', interactionCards: store, db });
        const app = new Hono();
        registerAgentChat(app, deps);
        const response = await readChat(app, { graphId: GRAPH_ID, messages: [USER_MESSAGE] });
        expect(response.status).toBe(200);
        expect(server.state.requests).toBe(3);
        const cards = await store.list({ workspaceId: WS, graphId: GRAPH_ID, scope: 'chat' });
        expect(cards).toHaveLength(0);
      } finally {
        await server.close();
      }
    });
  }, 30_000);
});
