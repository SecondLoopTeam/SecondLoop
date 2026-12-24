import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { describe, expect, it } from 'vitest';
import type { InteractionCardV1 } from '@secondloop/core';
import {
  claimInteractionCardForSubmit,
  createPendingInteractionCard,
  findLiveInteractionCardForConversation,
  getInteractionCard,
  markInteractionCardApplied,
  revertInteractionCardToPending,
  settleInteractionCardAnswer,
  skipInteractionCard,
  supersedePendingForConversation,
  expireCardsForTask,
  pruneInteractionCards,
  listInteractionCards,
} from './interaction-cards.js';
import { agentInteractionCards } from './schema.js';
import { testDatabaseUrl } from './test-support.js';

/**
 * Issue #95 WP0 migration 0029: `agent_interaction_cards` + the `step_edit_tasks` failure-diagnosis
 * columns + the rebuilt `awaiting_input` active index.
 *
 * The static half pins the drizzle columns to their SQL names and registration in the journal (a
 * drift otherwise only fails when a query runs). The dynamic half proves the real schema: a genuine
 * fresh-database migration, the partial unique index really enforcing one live card per key,
 * CAS state transitions, supersede/expire/claim, and the `diagnosis_plan` column.
 */

const migrationSql = readFileSync(
  new URL('../migrations/0029_interaction_cards_and_failure_diagnosis.sql', import.meta.url),
  'utf8',
);

function columnNames(table: Record<string | symbol, unknown>): string[] {
  return Object.entries(table)
    .filter(([key, value]) => typeof key === 'string' && value !== null && typeof value === 'object')
    .map(([, value]) => (value as { name?: unknown }).name)
    .filter((name): name is string => typeof name === 'string');
}

const CONFIRM_CARD: InteractionCardV1 = {
  version: 1,
  kind: 'confirm',
  title: '确认继续？',
};

describe('interaction card schema (Issue #95 WP0)', () => {
  it('defines agent_interaction_cards with the agreed columns', () => {
    const names = columnNames(agentInteractionCards as unknown as Record<string | symbol, unknown>);
    expect(names).toEqual(
      expect.arrayContaining([
        'id',
        'workspace_id',
        'graph_id',
        'scope',
        'kind',
        'version',
        'status',
        'conversation_key',
        'node_id',
        'task_id',
        'run_id',
        'tool_call_id',
        'payload',
        'response',
        'answer_summary',
        'proposal_id',
        'applied_revision',
        'rerun_id',
        'error_message',
        'submitting_at',
        'consumed_at',
        'created_at',
        'updated_at',
        'expires_at',
      ]),
    );
    for (const name of names) {
      expect(migrationSql).toContain(`"${name}"`);
    }
  });

  it('creates the partial unique live-key index over pending/submitting only', () => {
    expect(migrationSql).toContain(
      '"agent_interaction_cards_live_key_idx" ON "agent_interaction_cards" USING btree ("workspace_id","graph_id","scope","conversation_key",COALESCE("node_id", \'\')) WHERE "status" IN (\'pending\',\'submitting\')',
    );
  });

  it('registers 0029 in the drizzle journal with strictly increasing when', () => {
    const journal = JSON.parse(
      readFileSync(new URL('../migrations/meta/_journal.json', import.meta.url), 'utf8'),
    ) as { entries: Array<{ idx: number; tag: string; when: number }> };
    const entry = journal.entries.find((candidate) => candidate.tag === '0029_interaction_cards_and_failure_diagnosis');
    const prev = journal.entries.find((candidate) => candidate.tag === '0028_mcp_env_alias');
    expect(entry).toMatchObject({ idx: 29, tag: '0029_interaction_cards_and_failure_diagnosis' });
    expect(entry!.when).toBeGreaterThan(prev!.when);
    expect(journal.entries.map((candidate) => candidate.idx)).toEqual(
      journal.entries.map((_, index) => index),
    );
  });

  it('migrates a fresh database and enforces the live-card / awaiting_input constraints', async () => {
    const adminUrl = new URL(testDatabaseUrl());
    const dbName = `secondloop_cards_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const admin = postgres(adminUrl.toString(), { max: 1 });
    const target = new URL(adminUrl.toString());
    target.pathname = `/${dbName}`;
    const sql = postgres(target.toString(), { max: 1 });
    const db = drizzle(sql);
    let created = false;
    try {
      await admin.unsafe(`CREATE DATABASE "${dbName}"`);
      created = true;
      await migrate(db, { migrationsFolder: fileURLToPath(new URL('../migrations', import.meta.url)) });

      // (1) The live-key partial unique index rejects a second live card for the same key.
      const insertCard = (id: string, status: string) => sql`
        insert into agent_interaction_cards
          (id, workspace_id, graph_id, scope, kind, conversation_key, payload, status, created_at, updated_at)
        values (${id}, 'ws-1', 'graph-1', 'chat', 'confirm', 'graph-1', '{"version":1,"kind":"confirm","title":"?"}'::jsonb, ${status}, 1, 1)
      `;
      await insertCard('c1', 'pending');
      await expect(insertCard('c2', 'submitting')).rejects.toMatchObject({ code: '23505' });
      // A terminal card is outside the partial index, so it does not block a new live one.
      await sql`update agent_interaction_cards set status = 'answered' where id = 'c1'`;
      await insertCard('c3', 'pending');
      await sql`delete from agent_interaction_cards`;

      // (2) createPending supersedes the previous live card in the same key.
      const first = await createPendingInteractionCard(
        db,
        { workspaceId: 'ws-1', graphId: 'graph-1', scope: 'chat', conversationKey: 'graph-1', payload: CONFIRM_CARD },
        1000,
      );
      const second = await createPendingInteractionCard(
        db,
        { workspaceId: 'ws-1', graphId: 'graph-1', scope: 'chat', conversationKey: 'graph-1', payload: CONFIRM_CARD },
        2000,
      );
      expect((await getInteractionCard(db, 'ws-1', first.id))!.status).toBe('superseded');
      const live = await findLiveInteractionCardForConversation(db, 'ws-1', 'graph-1', 'chat', 'graph-1');
      expect(live?.id).toBe(second.id);

      // P1-1: the superseded card carries a terminal TTL and is removed by prune past that TTL.
      const prunedSuperseded = await pruneInteractionCards(db, 2000 + 24 * 60 * 60 * 1000 + 1);
      expect(prunedSuperseded).toBeGreaterThanOrEqual(1);
      expect(await getInteractionCard(db, 'ws-1', first.id)).toBeNull();

      // (3) CAS: pending → submitting → answered; a second claim from pending fails (null).
      const claimed = await claimInteractionCardForSubmit(db, second.id, 3000);
      expect(claimed?.status).toBe('submitting');
      expect(await claimInteractionCardForSubmit(db, second.id, 3001)).toBeNull();
      const settled = await settleInteractionCardAnswer(
        db,
        second.id,
        { response: { kind: 'confirm', action: 'confirm' }, answerSummary: '已确认' },
        4000,
      );
      expect(settled).toMatchObject({ status: 'answered', answerSummary: '已确认' });
      expect(settled?.response).toEqual({ kind: 'confirm', action: 'confirm' });

      // (4) applied from submitting writes the applied pointer fields.
      const third = await createPendingInteractionCard(
        db,
        { workspaceId: 'ws-1', graphId: 'graph-1', scope: 'chat', conversationKey: 'graph-1', payload: CONFIRM_CARD },
        5000,
      );
      await claimInteractionCardForSubmit(db, third.id, 5001);
      const applied = await markInteractionCardApplied(
        db,
        third.id,
        { proposalId: 'prop-1', appliedRevision: 7, rerunId: 'run-9' },
        5002,
      );
      expect(applied).toMatchObject({ status: 'applied', proposalId: 'prop-1', appliedRevision: 7, rerunId: 'run-9' });

      // (5) skip from pending, and revert submitting → pending.
      const fourth = await createPendingInteractionCard(
        db,
        { workspaceId: 'ws-1', graphId: 'graph-1', scope: 'chat', conversationKey: 'graph-1', payload: CONFIRM_CARD },
        6000,
      );
      expect((await skipInteractionCard(db, fourth.id, 6001))!.status).toBe('skipped');
      const fifth = await createPendingInteractionCard(
        db,
        { workspaceId: 'ws-1', graphId: 'graph-1', scope: 'chat', conversationKey: 'graph-1', payload: CONFIRM_CARD },
        7000,
      );
      await claimInteractionCardForSubmit(db, fifth.id, 7001);
      const reverted = await revertInteractionCardToPending(db, fifth.id, '上一次提交未完成，请重试', 7002);
      expect(reverted).toMatchObject({ status: 'pending', errorMessage: '上一次提交未完成，请重试' });

      // (6) supersedePendingForConversation + expireCardsForTask.
      const supersededCount = await supersedePendingForConversation(db, 'ws-1', 'graph-1', 'chat', 'graph-1', 8000);
      expect(supersededCount).toBeGreaterThan(0);

      const stepTaskId = 'task-x';
      const taskCard = await createPendingInteractionCard(
        db,
        { workspaceId: 'ws-1', graphId: 'graph-1', scope: 'step_edit', conversationKey: stepTaskId, taskId: stepTaskId, payload: CONFIRM_CARD },
        8100,
      );
      expect((await expireCardsForTask(db, stepTaskId, 8101))).toBe(1);
      expect((await getInteractionCard(db, 'ws-1', taskCard.id))!.status).toBe('expired');

      // (7) prune removes expired cards past their TTL.
      const pruned = await pruneInteractionCards(db, 8101 + 24 * 60 * 60 * 1000 + 1);
      expect(pruned).toBeGreaterThan(0);

      // (8) step_edit_tasks: the diagnosis_plan column round-trips JSON.
      await sql`
        insert into step_edit_tasks
          (id, workspace_id, graph_id, node_id, status, base_revision, instruction, trigger_kind, created_at, updated_at)
        values ('t1', 'ws-1', 'graph-1', 'node-1', 'running', 1, '诊断', 'failure_diagnosis', 1, 1)
      `;
      await sql`update step_edit_tasks set diagnosis_plan = '{"rootCause":"r","summary":"s","directions":[]}'::jsonb where id = 't1'`;
      const plan = await sql<{ diagnosis_plan: unknown; trigger_kind: string }[]>`
        select diagnosis_plan, trigger_kind from step_edit_tasks where id = 't1'
      `;
      expect(plan[0]).toEqual({
        diagnosis_plan: { rootCause: 'r', summary: 's', directions: [] },
        trigger_kind: 'failure_diagnosis',
      });

      // (9) awaiting_input holds the single-active-node slot like the other active statuses.
      await expect(
        sql`
          insert into step_edit_tasks
            (id, workspace_id, graph_id, node_id, status, base_revision, instruction, created_at, updated_at)
          values ('t2', 'ws-1', 'graph-1', 'node-1', 'awaiting_input', 1, '诊断', 1, 1)
        `,
      ).rejects.toMatchObject({ code: '23505' });

      // (10) workspace isolation + list filtering.
      const ws2Card = await createPendingInteractionCard(
        db,
        { workspaceId: 'ws-2', graphId: 'graph-1', scope: 'chat', conversationKey: 'graph-1', payload: CONFIRM_CARD },
        9000,
      );
      const ws1Card = await createPendingInteractionCard(
        db,
        { workspaceId: 'ws-1', graphId: 'graph-1', scope: 'chat', conversationKey: 'graph-1', payload: CONFIRM_CARD },
        9001,
      );
      expect(await getInteractionCard(db, 'ws-1', ws2Card.id)).toBeNull();
      const ws2List = await listInteractionCards(db, { workspaceId: 'ws-2' }, 9002);
      expect(ws2List.map((card) => card.id)).toEqual([ws2Card.id]);
      const ws1Pending = await listInteractionCards(db, { workspaceId: 'ws-1', status: 'pending' }, 9002);
      expect(ws1Pending.map((card) => card.id)).toEqual([ws1Card.id]);
      const ws1All = await listInteractionCards(db, { workspaceId: 'ws-1', status: 'all' }, 9002);
      expect(ws1All.length).toBeGreaterThanOrEqual(1);
    } finally {
      await sql.end({ timeout: 5 });
      if (created) await admin.unsafe(`DROP DATABASE IF EXISTS "${dbName}"`);
      await admin.end({ timeout: 5 });
    }
  }, 60_000);
});
