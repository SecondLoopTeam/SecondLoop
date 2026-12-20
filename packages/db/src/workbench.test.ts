import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { workbenchUndo } from './schema.js';
import { testBlackboard, testGraph, withDb, type TestDb } from './test-support.js';
import { UNDO_DEPTH, createWorkbenchStore } from './workbench.js';

/**
 * The draft store's two non-obvious properties.
 *
 * `revision` is a compare-and-set token: two tabs both hold revision 3, the first save
 * wins and the second must be rejected rather than silently overwriting it. Invisible in
 * a single-tab manual test, destructive in the two-tab case.
 *
 * Undo and redo move a cursor over one undo table instead of deleting rows. The pointer is
 * the draft's own `undo_seq`, and the row at `seq = undo_seq` is the state on screen, so
 * `undo_seq - 1` is the undo target and `undo_seq + 1` the redo target. Getting that off by
 * one yields an undo that skips a state and a redo that replays the current one — both look
 * like "undo works" in a one-step manual test.
 */

async function undoRows(db: TestDb, workspaceId: string, graphId: string): Promise<number[]> {
  const rows = await db
    .select({ seq: workbenchUndo.seq })
    .from(workbenchUndo)
    .where(and(eq(workbenchUndo.workspaceId, workspaceId), eq(workbenchUndo.graphId, graphId)))
    .orderBy(workbenchUndo.seq);
  return rows.map((row) => row.seq);
}

describe('workbench draft store', () => {
  it('rejects a save whose baseRevision is stale instead of overwriting', async () => {
    await withDb(async (db) => {
      const store = createWorkbenchStore(db);
      const workspaceId = `ws-${crypto.randomUUID()}`;
      const created = await store.save({
        workspaceId,
        graphId: 'graph-a',
        graph: testGraph(0),
        blackboard: testBlackboard(),
        positions: {},
      });

      const won = await store.save({
        workspaceId,
        graphId: 'graph-a',
        graph: testGraph(1),
        blackboard: testBlackboard(),
        positions: {},
        baseRevision: created.revision,
      });
      expect(won.ok).toBe(true);

      const stale = await store.save({
        workspaceId,
        graphId: 'graph-a',
        graph: testGraph(2),
        blackboard: testBlackboard(),
        positions: {},
        baseRevision: created.revision,
      });
      expect(stale.ok).toBe(false);

      expect((await store.load(workspaceId, 'graph-a'))?.graph.version).toBe(1);
    });
  });

  it('returns null for a graph that has never been saved', async () => {
    await withDb(async (db) => {
      const store = createWorkbenchStore(db);
      expect(await store.load(`ws-${crypto.randomUUID()}`, 'graph-a')).toBeNull();
    });
  });

  it('creates the row on first save and bumps revision on later saves', async () => {
    await withDb(async (db) => {
      const store = createWorkbenchStore(db);
      const workspaceId = `ws-${crypto.randomUUID()}`;
      const first = await store.save({
        workspaceId,
        graphId: 'graph-a',
        graph: testGraph(0),
        blackboard: testBlackboard(),
        positions: { a: { x: 1, y: 2 } },
      });
      const second = await store.save({
        workspaceId,
        graphId: 'graph-a',
        graph: testGraph(1),
        blackboard: testBlackboard(),
        positions: { a: { x: 3, y: 4 } },
      });

      expect(second.revision).toBe(first.revision + 1);
      expect((await store.load(workspaceId, 'graph-a'))?.positions).toEqual({ a: { x: 3, y: 4 } });
    });
  });

  it('keeps the drafts and revision counters of two graphs apart', async () => {
    await withDb(async (db) => {
      const store = createWorkbenchStore(db);
      const workspaceId = `ws-${crypto.randomUUID()}`;

      await store.save({
        workspaceId,
        graphId: 'graph-a',
        graph: testGraph(0),
        blackboard: testBlackboard(),
        positions: {},
      });
      await store.save({
        workspaceId,
        graphId: 'graph-b',
        graph: testGraph(7),
        blackboard: testBlackboard(),
        positions: {},
      });

      expect((await store.load(workspaceId, 'graph-a'))?.graph.version).toBe(0);
      expect((await store.load(workspaceId, 'graph-b'))?.graph.version).toBe(7);

      // A save against graph-b's revision 1 must not conflict with graph-a's revision 1.
      const saved = await store.save({
        workspaceId,
        graphId: 'graph-b',
        graph: testGraph(8),
        blackboard: testBlackboard(),
        positions: {},
        baseRevision: 1,
      });
      expect(saved.ok).toBe(true);
      expect((await store.load(workspaceId, 'graph-a'))?.revision).toBe(1);
    });
  });

  it('undo walks back one state at a time and redo walks forward again', async () => {
    await withDb(async (db) => {
      const store = createWorkbenchStore(db);
      const workspaceId = `ws-${crypto.randomUUID()}`;
      const graphId = 'graph-a';

      const created = await store.save({
        workspaceId,
        graphId,
        graph: testGraph(0),
        blackboard: testBlackboard(),
        positions: {},
      });
      const editOne = await store.save({
        workspaceId,
        graphId,
        graph: testGraph(1),
        blackboard: testBlackboard(),
        positions: {},
        pushUndo: true,
      });
      const editTwo = await store.save({
        workspaceId,
        graphId,
        graph: testGraph(2),
        blackboard: testBlackboard(),
        positions: {},
        pushUndo: true,
      });
      expect(created.revision).toBe(1);
      expect(editOne.revision).toBe(2);
      expect(editTwo.revision).toBe(3);
      expect(await store.canUndo(workspaceId, graphId)).toBe(true);
      expect(await store.canRedo(workspaceId, graphId)).toBe(false);
      // The save result carries the cursor too: the client's button state comes from the
      // write it just made, not from a second round trip that could race the next edit.
      expect(created.ok && created.canRedo).toBe(false);
      expect(editTwo.ok && editTwo.canRedo).toBe(false);

      const backOne = await store.undo({ workspaceId, graphId, baseRevision: editTwo.revision });
      expect(backOne.ok && backOne.canRedo).toBe(true);
      expect(backOne.restored?.graph.version).toBe(1);
      // The restore is a new revision, not a rewind: a client holding the old revision must
      // not have its next save accepted against a graph it never loaded.
      expect(backOne.revision).toBe(4);
      expect((await store.load(workspaceId, graphId))?.graph.version).toBe(1);
      expect(await store.canRedo(workspaceId, graphId)).toBe(true);

      const backTwo = await store.undo({ workspaceId, graphId, baseRevision: 4 });
      expect(backTwo.restored?.graph.version).toBe(0);
      expect(backTwo.revision).toBe(5);
      // The state the draft was created with is the floor: nothing below it exists.
      expect(await store.canUndo(workspaceId, graphId)).toBe(false);
      expect(await store.undo({ workspaceId, graphId, baseRevision: 5 })).toMatchObject({
        ok: false,
      });
      expect((await store.load(workspaceId, graphId))?.graph.version).toBe(0);

      const forwardOne = await store.redo({ workspaceId, graphId, baseRevision: 5 });
      expect(forwardOne.restored?.graph.version).toBe(1);
      expect(forwardOne.revision).toBe(6);
      const forwardTwo = await store.redo({ workspaceId, graphId, baseRevision: 6 });
      expect(forwardTwo.restored?.graph.version).toBe(2);
      expect(await store.canRedo(workspaceId, graphId)).toBe(false);
      expect(await store.redo({ workspaceId, graphId, baseRevision: 7 })).toMatchObject({
        ok: false,
      });
      expect((await store.load(workspaceId, graphId))?.graph.version).toBe(2);
    });
  });

  it('does not stack an undo step for a plain save, and keeps the redo branch it did not touch', async () => {
    await withDb(async (db) => {
      const store = createWorkbenchStore(db);
      const workspaceId = `ws-${crypto.randomUUID()}`;
      const graphId = 'graph-a';

      await store.save({
        workspaceId,
        graphId,
        graph: testGraph(0),
        blackboard: testBlackboard(),
        positions: {},
      });
      const edit = await store.save({
        workspaceId,
        graphId,
        graph: testGraph(1),
        blackboard: testBlackboard(),
        positions: {},
        pushUndo: true,
      });
      expect(await undoRows(db, workspaceId, graphId)).toEqual([0, 1]);

      // Content that differs from the step it lands on, so a plain save that left the
      // pointer row stale would be caught by the redo assertion at the end.
      const plain = await store.save({
        workspaceId,
        graphId,
        graph: testGraph(5),
        blackboard: testBlackboard(),
        positions: {},
        baseRevision: edit.revision,
      });
      expect(plain.ok).toBe(true);
      // Still one undo step: the "save draft" button is not an edit.
      expect(await undoRows(db, workspaceId, graphId)).toEqual([0, 1]);

      const back = await store.undo({ workspaceId, graphId, baseRevision: plain.revision });
      expect(back.restored?.graph.version).toBe(0);
      expect(await store.canRedo(workspaceId, graphId)).toBe(true);

      // Saving what is on screen after an undo must not cost the operator that redo.
      const resave = await store.save({
        workspaceId,
        graphId,
        graph: testGraph(0),
        blackboard: testBlackboard(),
        positions: {},
        baseRevision: back.revision,
      });
      expect(resave.ok).toBe(true);
      expect(await store.canRedo(workspaceId, graphId)).toBe(true);

      const forward = await store.redo({ workspaceId, graphId, baseRevision: resave.revision });
      // The row above the pointer was rewritten by the plain save, so redo lands on the
      // canvas that save wrote — not on the version the last business edit wrote.
      expect(forward.restored?.graph.version).toBe(5);
    });
  });

  it('drops the redo branch when an edit lands after an undo', async () => {
    await withDb(async (db) => {
      const store = createWorkbenchStore(db);
      const workspaceId = `ws-${crypto.randomUUID()}`;
      const graphId = 'graph-a';

      await store.save({
        workspaceId,
        graphId,
        graph: testGraph(0),
        blackboard: testBlackboard(),
        positions: {},
      });
      await store.save({
        workspaceId,
        graphId,
        graph: testGraph(1),
        blackboard: testBlackboard(),
        positions: {},
        pushUndo: true,
      });
      await store.save({
        workspaceId,
        graphId,
        graph: testGraph(2),
        blackboard: testBlackboard(),
        positions: {},
        pushUndo: true,
      });
      const undone = await store.undo({ workspaceId, graphId, baseRevision: 3 });
      expect(undone.restored?.graph.version).toBe(1);
      expect(await store.canRedo(workspaceId, graphId)).toBe(true);

      // Two steps back, so the edit below lands on seq 1 and the stale seq 2 is a hole the
      // pointer can still reach if the abandoned branch is not deleted.
      const undoneTwice = await store.undo({ workspaceId, graphId, baseRevision: undone.revision });
      expect(undoneTwice.restored?.graph.version).toBe(0);

      const branched = await store.save({
        workspaceId,
        graphId,
        graph: testGraph(9),
        blackboard: testBlackboard(),
        positions: {},
        baseRevision: undoneTwice.revision,
        pushUndo: true,
      });
      expect(branched.ok).toBe(true);
      // The row that was reachable by redo described the abandoned edit.
      expect(await store.canRedo(workspaceId, graphId)).toBe(false);
      expect(
        await store.redo({ workspaceId, graphId, baseRevision: branched.revision }),
      ).toMatchObject({ ok: false });
      expect((await store.load(workspaceId, graphId))?.graph.version).toBe(9);

      const back = await store.undo({ workspaceId, graphId, baseRevision: branched.revision });
      expect(back.restored?.graph.version).toBe(0);
    });
  });

  it('keeps at most UNDO_DEPTH steps and undoes to the oldest surviving state', async () => {
    await withDb(async (db) => {
      const store = createWorkbenchStore(db);
      const workspaceId = `ws-${crypto.randomUUID()}`;
      const graphId = 'graph-a';
      const edits = UNDO_DEPTH + 10;

      let revision = (
        await store.save({
          workspaceId,
          graphId,
          graph: testGraph(0),
          blackboard: testBlackboard(),
          positions: {},
        })
      ).revision;
      for (let version = 1; version <= edits; version += 1) {
        const saved = await store.save({
          workspaceId,
          graphId,
          graph: testGraph(version),
          blackboard: testBlackboard(),
          positions: {},
          baseRevision: revision,
          pushUndo: true,
        });
        if (!saved.ok) throw new Error('unexpected conflict while stacking edits');
        revision = saved.revision;
      }

      // One row per reachable state, including the state on screen: 50 undo steps need 51.
      const seqs = await undoRows(db, workspaceId, graphId);
      expect(seqs.length).toBe(UNDO_DEPTH + 1);
      expect(seqs.at(-1)).toBe(edits);

      let steps = 0;
      let deepest = -1;
      for (;;) {
        const step = await store.undo({ workspaceId, graphId, baseRevision: revision });
        if (!step.ok || step.restored === undefined) break;
        revision = step.revision;
        deepest = step.restored.graph.version;
        steps += 1;
      }
      expect(steps).toBe(UNDO_DEPTH);
      // The pruned seqs are the oldest, and the pointer sits at the newest, so the walk
      // stops on a surviving row rather than on a hole.
      expect(deepest).toBe(edits - UNDO_DEPTH);
      expect(await store.canUndo(workspaceId, graphId)).toBe(false);
    });
  }, 30_000);
});

/**
 * "Out of steps" is not "someone else edited first".
 *
 * Both used to answer `revision_conflict`, so a client holding the correct revision was
 * still told it was stale and could only offer "reload" — which changes nothing when the
 * cursor is simply at the end. The distinction has to come from the store, because it is
 * the only place that can see the cursor.
 */
describe('undo cursor exhaustion', () => {
  it('names the direction when there is nothing left to undo', async () => {
    await withDb(async (db) => {
      const store = createWorkbenchStore(db);
      const workspaceId = `ws-${crypto.randomUUID()}`;
      const graphId = 'graph-a';

      const created = await store.save({
        workspaceId,
        graphId,
        graph: testGraph(0),
        blackboard: testBlackboard(),
        positions: {},
      });
      expect(created.ok).toBe(true);
      if (!created.ok) return;

      // A fresh draft's baseline is the bottom of its stack, so the very first undo is out.
      const undone = await store.undo({ workspaceId, graphId, baseRevision: created.revision });

      expect(undone.ok).toBe(false);
      // Direction, not a bare "exhausted": the UI has to know which button did nothing.
      expect(undone.ok ? null : undone.reason).toBe('nothing_to_undo');
    });
  });

  it('names the direction when the cursor is already at the top and a redo is asked for', async () => {
    await withDb(async (db) => {
      const store = createWorkbenchStore(db);
      const workspaceId = `ws-${crypto.randomUUID()}`;
      const graphId = 'graph-a';

      const created = await store.save({
        workspaceId,
        graphId,
        graph: testGraph(0),
        blackboard: testBlackboard(),
        positions: {},
      });
      expect(created.ok).toBe(true);
      if (!created.ok) return;

      const redone = await store.redo({ workspaceId, graphId, baseRevision: created.revision });

      expect(redone.ok).toBe(false);
      expect(redone.ok ? null : redone.reason).toBe('nothing_to_redo');
    });
  });

  it('still reports a real conflict when the revision is stale', async () => {
    await withDb(async (db) => {
      const store = createWorkbenchStore(db);
      const workspaceId = `ws-${crypto.randomUUID()}`;
      const graphId = 'graph-a';

      await store.save({
        workspaceId,
        graphId,
        graph: testGraph(0),
        blackboard: testBlackboard(),
        positions: {},
      });

      // Revision 999 never existed: this is a race, not an exhausted cursor.
      const undone = await store.undo({ workspaceId, graphId, baseRevision: 999 });

      expect(undone.ok).toBe(false);
      expect(undone.ok ? null : undone.reason).toBe('revision_conflict');
    });
  });
});
