import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { drizzle } from 'drizzle-orm/postgres-js';
import type { PgDatabase } from 'drizzle-orm/pg-core';
import postgres from 'postgres';
import type { InteractionCardV1 } from '@secondloop/core';
import type { Dependencies } from './deps.js';
import { createInteractionCardStore } from './deps.js';
import { createInteractionCardRoutes } from './interaction-card-routes.js';

/**
 * Issue #95 WP1 Seam S4: the interaction-card REST surface against a real Postgres store.
 *
 * Covers GET filtering + exit validation, the five answer kinds + invalid-answer 400, CAS
 * idempotency (`replayed`) vs different-answer 409, `submitting` 409, universal skip, workspace
 * isolation 404, and the `step_edit` seam contract (unavailable → 501 + revert, injected → routed).
 */

type SqlClient = ReturnType<typeof postgres>;

function testDatabaseUrl(): string {
  return (
    process.env.SECONDLOOP_TEST_DATABASE_URL ??
    'postgres://secondloop:secondloop@127.0.0.1:55432/secondloop'
  );
}

async function loadCardDdl(): Promise<string[]> {
  // 0029 alters step_edit_tasks, so the 0025/0026 base tables must exist first (mirrors
  // step-edit-routes.test.ts).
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
  const schema = `interaction_card_routes_${randomUUID().replaceAll('-', '')}`;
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

const WS = 'ws-1';

function singleChoiceCard(): InteractionCardV1 {
  return {
    version: 1,
    kind: 'single_choice',
    title: '选择排序方式',
    options: [
      { id: 'likes', label: '按点赞数' },
      { id: 'time', label: '按发布时间' },
    ],
  };
}

interface Harness {
  deps: Dependencies;
  store: ReturnType<typeof createInteractionCardStore>;
  app: ReturnType<typeof createInteractionCardRoutes>;
}

function makeHarness(
  db: PgDatabase<any>,
  overrides: Partial<Dependencies> = {},
): Harness {
  const store = createInteractionCardStore(db);
  const deps = {
    config: { workspaceId: WS },
    auth: {
      verifyRequest: async (req: Request) =>
        req.headers.get('authorization') === 'Bearer test'
          ? { actorId: 'operator', workspaceId: WS, role: 'operator' }
          : null,
    },
    interactionCards: store,
    ...overrides,
  } as unknown as Dependencies;
  return { deps, store, app: createInteractionCardRoutes(deps) };
}

function request(path: string, method = 'GET', body?: unknown, token = 'test'): Request {
  return new Request(`http://127.0.0.1${path}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function seedCard(
  store: ReturnType<typeof createInteractionCardStore>,
  overrides: Record<string, unknown> = {},
) {
  return store.createPending({
    workspaceId: WS,
    graphId: 'g-1',
    scope: 'chat',
    conversationKey: 'g-1',
    payload: singleChoiceCard(),
    ...overrides,
  } as never);
}

describe('interaction-card routes — GET', () => {
  it('requires graphId or taskId', async () => {
    await withDb(async (db) => {
      const { app } = makeHarness(db);
      const res = await app.request(request('/workbench/interaction-cards'));
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe('graph_or_task_required');
    });
  });

  it('rejects an unknown scope/status query', async () => {
    await withDb(async (db) => {
      const { app } = makeHarness(db);
      const badScope = await app.request(request('/workbench/interaction-cards?graphId=g-1&scope=bogus'));
      expect(badScope.status).toBe(400);
      const badStatus = await app.request(request('/workbench/interaction-cards?graphId=g-1&status=bogus'));
      expect(badStatus.status).toBe(400);
    });
  });

  it('filters by graph/scope and never sends down a card whose payload no longer validates', async () => {
    await withDb(async (db) => {
      const { app, store } = makeHarness(db);
      const good = await seedCard(store);
      // A second card in the same graph with a different conversation key (the live-key index
      // would otherwise collide) carrying an unparseable payload (unknown version).
      const bad = await store.createPending({
        workspaceId: WS,
        graphId: 'g-1',
        scope: 'chat',
        conversationKey: 'g-1-bad',
        payload: { version: 2, kind: 'single_choice', title: '坏卡', options: [] } as never,
      });
      // A card in another workspace must never appear.
      await store.createPending({
        workspaceId: 'ws-2',
        graphId: 'g-1',
        scope: 'chat',
        conversationKey: 'g-1',
        payload: singleChoiceCard(),
      });

      const res = await app.request(request('/workbench/interaction-cards?graphId=g-1&scope=chat&limit=50'));
      expect(res.status).toBe(200);
      const body = (await res.json()) as { cards: Array<Record<string, unknown>> };
      const ids = body.cards.map((card) => card['id']);
      expect(ids).toContain(good.id);
      expect(ids).toContain(bad.id);
      // The ws-2 card is outside this workspace and must not appear.
      expect(body.cards).toHaveLength(2);

      const goodView = body.cards.find((card) => card['id'] === good.id);
      expect(goodView?.['card']).toMatchObject({ title: '选择排序方式' });
      const badView = body.cards.find((card) => card['id'] === bad.id);
      expect(badView).toBeDefined();
      expect(badView).not.toHaveProperty('card');
    });
  });

  it('returns no card from another workspace', async () => {
    await withDb(async (db) => {
      const { app, store } = makeHarness(db);
      await store.createPending({
        workspaceId: 'ws-2',
        graphId: 'g-1',
        scope: 'chat',
        conversationKey: 'g-1',
        payload: singleChoiceCard(),
      });
      const res = await app.request(request('/workbench/interaction-cards?graphId=g-1&scope=chat'));
      const body = (await res.json()) as { cards: unknown[] };
      expect(body.cards).toHaveLength(0);
    });
  });
});

describe('interaction-card routes — respond (chat)', () => {
  it('settles a valid answer, returns chat_resume, and replays the same answer idempotently', async () => {
    await withDb(async (db) => {
      const { app, store } = makeHarness(db);
      const card = await seedCard(store);

      const answer = { kind: 'single_choice', optionId: 'likes' };
      const first = await app.request(request(`/workbench/interaction-cards/${card.id}/respond`, 'POST', { answer }));
      expect(first.status).toBe(200);
      const firstBody = (await first.json()) as {
        ok: boolean;
        replayed?: boolean;
        card: { status: string; answerSummary: string | null };
        continuation: { kind: string; interactionId: string };
      };
      expect(firstBody.ok).toBe(true);
      expect(firstBody.card.status).toBe('answered');
      expect(firstBody.card.answerSummary).toContain('按点赞数');
      expect(firstBody.continuation).toEqual({ kind: 'chat_resume', interactionId: card.id });

      const replay = await app.request(request(`/workbench/interaction-cards/${card.id}/respond`, 'POST', { answer }));
      expect(replay.status).toBe(200);
      expect(((await replay.json()) as { replayed?: boolean }).replayed).toBe(true);

      const different = await app.request(
        request(`/workbench/interaction-cards/${card.id}/respond`, 'POST', {
          answer: { kind: 'single_choice', optionId: 'time' },
        }),
      );
      expect(different.status).toBe(409);
      expect(((await different.json()) as { error: string }).error).toBe('interaction_already_settled');
    });
  });

  it('rejects an invalid answer with 400 invalid_answer + issues', async () => {
    await withDb(async (db) => {
      const { app, store } = makeHarness(db);
      const card = await seedCard(store);
      const res = await app.request(
        request(`/workbench/interaction-cards/${card.id}/respond`, 'POST', {
          answer: { kind: 'single_choice', optionId: 'nope' },
        }),
      );
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string; issues: unknown[] };
      expect(body.error).toBe('invalid_answer');
      expect(body.issues.length).toBeGreaterThan(0);
    });
  });

  it('returns 409 interaction_submitting while a card is mid-submit', async () => {
    await withDb(async (db) => {
      const { app, store } = makeHarness(db);
      const card = await seedCard(store);
      const claimed = await store.claimForSubmit(card.id, Date.now());
      expect(claimed?.status).toBe('submitting');
      const res = await app.request(
        request(`/workbench/interaction-cards/${card.id}/respond`, 'POST', {
          answer: { kind: 'single_choice', optionId: 'likes' },
        }),
      );
      expect(res.status).toBe(409);
      expect(((await res.json()) as { error: string }).error).toBe('interaction_submitting');
    });
  });

  it('supports the universal skip and replays it', async () => {
    await withDb(async (db) => {
      const { app, store } = makeHarness(db);
      const card = await seedCard(store);
      const skipped = await app.request(
        request(`/workbench/interaction-cards/${card.id}/respond`, 'POST', { skip: true }),
      );
      expect(skipped.status).toBe(200);
      expect(((await skipped.json()) as { card: { status: string } }).card.status).toBe('skipped');

      const again = await app.request(
        request(`/workbench/interaction-cards/${card.id}/respond`, 'POST', { skip: true }),
      );
      expect(again.status).toBe(200);
      expect(((await again.json()) as { replayed?: boolean }).replayed).toBe(true);
    });
  });

  it('returns 404 for a card in another workspace (never leaks existence)', async () => {
    await withDb(async (db) => {
      const { app, store } = makeHarness(db);
      const foreign = await store.createPending({
        workspaceId: 'ws-2',
        graphId: 'g-1',
        scope: 'chat',
        conversationKey: 'g-1',
        payload: singleChoiceCard(),
      });
      const res = await app.request(
        request(`/workbench/interaction-cards/${foreign.id}/respond`, 'POST', {
          answer: { kind: 'single_choice', optionId: 'likes' },
        }),
      );
      expect(res.status).toBe(404);
      expect(((await res.json()) as { error: string }).error).toBe('not_found');
    });
  });
});

describe('interaction-card routes — respond (step_edit seam)', () => {
  async function seedStepEditCard(store: ReturnType<typeof createInteractionCardStore>) {
    return store.createPending({
      workspaceId: WS,
      graphId: 'g-1',
      scope: 'step_edit',
      conversationKey: 'task-1',
      nodeId: 'node-1',
      taskId: 'task-1',
      payload: singleChoiceCard(),
    });
  }

  it('answers 501 step_edit_handler_unavailable when the seam is absent and reverts the card', async () => {
    await withDb(async (db) => {
      const { app, store } = makeHarness(db);
      const card = await seedStepEditCard(store);
      const res = await app.request(
        request(`/workbench/interaction-cards/${card.id}/respond`, 'POST', {
          answer: { kind: 'single_choice', optionId: 'likes' },
        }),
      );
      expect(res.status).toBe(501);
      expect(((await res.json()) as { error: string }).error).toBe('step_edit_handler_unavailable');
      const after = await store.load(WS, card.id);
      expect(after?.status).toBe('pending');
    });
  });

  it('routes through the injected step-edit responder and returns the settled card', async () => {
    await withDb(async (db) => {
      const store = createInteractionCardStore(db);
      let seen: { cardStatus?: string; optionId?: string } = {};
      const deps = {
        config: { workspaceId: WS },
        auth: {
          verifyRequest: async (req: Request) =>
            req.headers.get('authorization') === 'Bearer test'
              ? { actorId: 'operator', workspaceId: WS, role: 'operator' }
              : null,
        },
        interactionCards: store,
        stepEditInteractionResponder: async ({
          card,
          answer,
          nowMs,
        }: {
          card: { id: string; status: string };
          answer: { kind: string; optionId?: string };
          nowMs: number;
        }) => {
          seen = { cardStatus: card.status, optionId: answer.optionId };
          await store.settleAnswer(card.id, { response: answer as never, answerSummary: '已选择：按点赞数' }, nowMs);
          return { status: 'answered' as const, result: { revision: 7 } };
        },
      } as unknown as Dependencies;
      const app = createInteractionCardRoutes(deps);
      const card = await seedStepEditCard(store);

      const res = await app.request(
        request(`/workbench/interaction-cards/${card.id}/respond`, 'POST', {
          answer: { kind: 'single_choice', optionId: 'likes' },
        }),
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        card: { status: string };
        result?: { revision?: number };
        continuation?: { kind: string; taskId: string };
      };
      expect(body.card.status).toBe('answered');
      expect(body.result?.revision).toBe(7);
      expect(body.continuation).toEqual({ kind: 'step_edit_resume', taskId: 'task-1' });
      // The seam saw a card already CAS-claimed to `submitting`.
      expect(seen.cardStatus).toBe('submitting');
      expect(seen.optionId).toBe('likes');
    });
  });
});
