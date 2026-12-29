import type { GraphIR } from '@secondloop/core';
import { describe, expect, it } from 'vitest';
import { eq, and } from 'drizzle-orm';
import { runRetentionSettings, workflows as workflowsTable } from './schema.js';
import { testBlackboard, testGraph, withDb } from './test-support.js';
import { createWorkbenchStore } from './workbench.js';
import { createWorkflowStore } from './workflows.js';

/**
 * The workflow index's one load-bearing property is its ordering: `latest` backs the
 * "no graphId in the URL, fall back to the one you were last editing" path, so it has to
 * sort by `updated_at` and not by insertion order or name. A list that happens to be
 * insertion-ordered passes on a fresh database and returns the wrong workflow the moment
 * an older workflow is touched.
 */

/** Explicit seed timestamps far in the past keep ordering deterministic (PGlite `now()`
 *  can land two consecutive writes in the same millisecond, and that must never decide an
 *  assertion). */
const OLD_MS = Date.UTC(2020, 0, 1);

function oldDate(offsetMs = 0): Date {
  return new Date(OLD_MS + offsetMs);
}

describe('workflow store', () => {
  it('lists workflows of one workspace newest-updated first', async () => {
    await withDb(async (db) => {
      const store = createWorkflowStore(db);
      const workspaceId = `ws-${crypto.randomUUID()}`;

      // Seed explicit timestamps: newer is newer than older, but inserted second, so the
      // initial sort cannot pass by insertion order.
      await db.insert(workflowsTable).values([
        { workspaceId, graphId: 'older', name: 'Older', createdAt: oldDate(), updatedAt: oldDate() },
        {
          workspaceId,
          graphId: 'newer',
          name: 'Newer',
          createdAt: oldDate(1000),
          updatedAt: oldDate(1000),
        },
      ]);
      expect((await store.list(workspaceId)).map((row) => row.graphId)).toEqual([
        'newer',
        'older',
      ]);
      expect((await store.latest(workspaceId))?.graphId).toBe('newer');

      // `touch` writes the real clock, far newer than the 2020 seed timestamps.
      await store.touch(workspaceId, 'older');
      expect((await store.list(workspaceId)).map((row) => row.graphId)).toEqual([
        'older',
        'newer',
      ]);
      expect((await store.latest(workspaceId))?.graphId).toBe('older');

      // Reset older back to a fixed old timestamp so the reverse touch is also deterministic
      // instead of racing two same-millisecond `now()` calls.
      await db
        .update(workflowsTable)
        .set({ updatedAt: oldDate() })
        .where(and(eq(workflowsTable.workspaceId, workspaceId), eq(workflowsTable.graphId, 'older')));
      await store.touch(workspaceId, 'newer');
      expect((await store.list(workspaceId)).map((row) => row.graphId)).toEqual([
        'newer',
        'older',
      ]);
      expect((await store.latest(workspaceId))?.graphId).toBe('newer');
    });
  });

  it('scopes the list to one workspace', async () => {
    await withDb(async (db) => {
      const store = createWorkflowStore(db);
      const mine = `ws-${crypto.randomUUID()}`;
      const other = `ws-${crypto.randomUUID()}`;

      await store.create({ workspaceId: mine, graphId: 'g1', name: 'Mine' });
      await store.create({ workspaceId: other, graphId: 'g2', name: 'Other' });

      expect((await store.list(mine)).map((row) => row.name)).toEqual(['Mine']);
      expect(await store.get(mine, 'g2')).toBeNull();
      expect(await store.latest(other)).toMatchObject({ graphId: 'g2', name: 'Other' });
    });
  });

  it('derives nodeCount from the draft, and 0 when there is no draft', async () => {
    await withDb(async (db) => {
      const workflows = createWorkflowStore(db);
      const workbench = createWorkbenchStore(db);
      const workspaceId = `ws-${crypto.randomUUID()}`;
      const graph: GraphIR = {
        ...testGraph(1),
        nodes: [
          { id: 'n1', nodeType: 'artifact', label: 'A', dataType: { media: 'text', cardinality: 'single' } },
          { id: 'n2', nodeType: 'artifact', label: 'B', dataType: { media: 'text', cardinality: 'single' } },
        ],
      };

      await db.insert(workflowsTable).values([
        {
          workspaceId,
          graphId: 'with-draft',
          name: 'With draft',
          createdAt: oldDate(),
          updatedAt: oldDate(),
        },
        {
          workspaceId,
          graphId: 'no-draft',
          name: 'No draft',
          createdAt: oldDate(1000),
          updatedAt: oldDate(1000),
        },
      ]);
      await workbench.save({
        workspaceId,
        graphId: 'with-draft',
        graph,
        blackboard: testBlackboard(),
        positions: {},
      });

      const listed = await workflows.list(workspaceId);
      const withDraft = listed.find((row) => row.graphId === 'with-draft');
      const noDraft = listed.find((row) => row.graphId === 'no-draft');
      expect(withDraft?.nodeCount).toBe(2);
      expect(typeof withDraft?.nodeCount).toBe('number');
      expect(noDraft?.nodeCount).toBe(0);
      expect((await workflows.get(workspaceId, 'with-draft'))?.nodeCount).toBe(2);
      expect((await workflows.get(workspaceId, 'no-draft'))?.nodeCount).toBe(0);

      await workflows.touch(workspaceId, 'with-draft');
      expect((await workflows.latest(workspaceId))?.nodeCount).toBe(2);
    });
  });

  it('returns null when a workspace has no workflow at all', async () => {
    await withDb(async (db) => {
      const store = createWorkflowStore(db);
      const workspaceId = `ws-${crypto.randomUUID()}`;
      expect(await store.list(workspaceId)).toEqual([]);
      expect(await store.latest(workspaceId)).toBeNull();
    });
  });

  it('renames without changing which workflow is latest', async () => {
    await withDb(async (db) => {
      const store = createWorkflowStore(db);
      const workspaceId = `ws-${crypto.randomUUID()}`;

      await db.insert(workflowsTable).values([
        {
          workspaceId,
          graphId: 'first',
          name: 'First',
          createdAt: oldDate(),
          updatedAt: oldDate(2000),
        },
        {
          workspaceId,
          graphId: 'second',
          name: 'Second',
          createdAt: oldDate(),
          updatedAt: oldDate(),
        },
      ]);
      // Touch writes the real clock, deterministically newer than the 2020 seed timestamps.
      await store.touch(workspaceId, 'second');
      expect((await store.latest(workspaceId))?.graphId).toBe('second');

      await store.rename(workspaceId, 'first', 'Renamed');
      expect(await store.get(workspaceId, 'first')).toMatchObject({ name: 'Renamed' });
      expect((await store.latest(workspaceId))?.graphId).toBe('second');
    });
  });

  it('renameIfCurrent updates only when the stored name still equals the expected name', async () => {
    await withDb(async (db) => {
      const store = createWorkflowStore(db);
      const workspaceId = `ws-${crypto.randomUUID()}`;
      await store.create({ workspaceId, graphId: 'g', name: '占位名' });

      const hit = await store.renameIfCurrent(workspaceId, 'g', '占位名', 'AI 名');
      expect(hit).toBe(true);
      expect((await store.get(workspaceId, 'g'))?.name).toBe('AI 名');
    });
  });

  it('renameIfCurrent is a no-op (0 rows, false) when the name was already changed', async () => {
    await withDb(async (db) => {
      const store = createWorkflowStore(db);
      const workspaceId = `ws-${crypto.randomUUID()}`;
      await store.create({ workspaceId, graphId: 'g', name: '用户手改名' });

      const hit = await store.renameIfCurrent(workspaceId, 'g', '占位名', 'AI 名');
      expect(hit).toBe(false);
      // The operator's manual rename must survive a late naming write.
      expect((await store.get(workspaceId, 'g'))?.name).toBe('用户手改名');
    });
  });

  it('renameIfCurrent does not change updated_at', async () => {
    await withDb(async (db) => {
      const store = createWorkflowStore(db);
      const workspaceId = `ws-${crypto.randomUUID()}`;
      await db.insert(workflowsTable).values({
        workspaceId,
        graphId: 'g',
        name: '占位名',
        createdAt: oldDate(),
        updatedAt: oldDate(),
      });
      const before = await store.get(workspaceId, 'g');
      expect(before).not.toBeNull();

      // A naive `set({ name, updatedAt: now() })` would visibly move the 2020 timestamp.
      const hit = await store.renameIfCurrent(workspaceId, 'g', '占位名', 'AI 名');
      expect(hit).toBe(true);

      const after = await store.get(workspaceId, 'g');
      expect(after?.name).toBe('AI 名');
      expect(after?.updatedAt.getTime()).toBe(before?.updatedAt.getTime());
    });
  });

  it('removes the workflow together with its draft and undo rows', async () => {
    // A leftover draft would resurrect the workflow on the next fallback-to-latest, and a
    // leftover undo row would be restored into a draft that no longer exists.
    await withDb(async (db) => {
      const workflows = createWorkflowStore(db);
      const workbench = createWorkbenchStore(db);
      const workspaceId = `ws-${crypto.randomUUID()}`;
      const graphId = 'graph-a';

      await workflows.create({ workspaceId, graphId, name: 'Doomed' });
      await workflows.create({ workspaceId, graphId: 'keeper', name: 'Keeper' });
      await workbench.save({
        workspaceId,
        graphId,
        graph: testGraph(0),
        blackboard: testBlackboard(),
        positions: {},
      });
      await workbench.save({
        workspaceId,
        graphId,
        graph: testGraph(1),
        blackboard: testBlackboard(),
        positions: {},
        pushUndo: true,
      });
      expect(await workbench.canUndo(workspaceId, graphId)).toBe(true);

      await workflows.remove(workspaceId, graphId);

      expect(await workflows.get(workspaceId, graphId)).toBeNull();
      expect(await workbench.load(workspaceId, graphId)).toBeNull();
      expect(await workbench.canUndo(workspaceId, graphId)).toBe(false);
      // The other workflow is untouched.
      expect((await workflows.latest(workspaceId))?.graphId).toBe('keeper');
    });
  });

  it('removes the workflow\'s retention override but keeps the workspace default', async () => {
    // P1-5: `run_retention_settings` keyed by a concrete graphId is orphaned on delete; the
    // workspace-global row (`graph_id = ''`) and every other workflow's override must survive.
    await withDb(async (db) => {
      const workflows = createWorkflowStore(db);
      const workspaceId = `ws-${crypto.randomUUID()}`;
      await workflows.create({ workspaceId, graphId: 'doomed', name: 'Doomed' });
      await workflows.create({ workspaceId, graphId: 'keeper', name: 'Keeper' });
      await db.insert(runRetentionSettings).values([
        { workspaceId, graphId: '', keepLastN: 50, keepDays: 30, permanent: true },
        { workspaceId, graphId: 'doomed', keepLastN: 3, keepDays: 7 },
        { workspaceId, graphId: 'keeper', keepLastN: 9, keepDays: 9 },
      ]);

      await workflows.remove(workspaceId, 'doomed');

      const rows = await db
        .select({ graphId: runRetentionSettings.graphId })
        .from(runRetentionSettings)
        .where(eq(runRetentionSettings.workspaceId, workspaceId));
      expect(rows.map((row) => row.graphId).sort()).toEqual(['', 'keeper']);
      const globalRow = await db
        .select()
        .from(runRetentionSettings)
        .where(
          and(
            eq(runRetentionSettings.workspaceId, workspaceId),
            eq(runRetentionSettings.graphId, ''),
          ),
        );
      expect(globalRow).toHaveLength(1);
    });
  });
});
