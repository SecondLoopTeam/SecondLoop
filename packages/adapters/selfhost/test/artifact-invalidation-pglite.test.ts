import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { and, eq, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createPgliteDatabaseRuntime } from '../src/db-runtime.js';
import { createSelfhostRepository } from '../src/repository.js';
import { createSelfhostDurableRunner } from '../src/durable/runner.js';
import { approvals, artifacts, canvasEvents } from '@secondloop/db/schema';

/**
 * Issue #191 [P0] S1/S2/S7 — real boundary (PGlite) coverage of the rejection/invalidation
 * data model. Drives the *real* durable runner (`sendHumanSignal`), the *real* self-host
 * repository (`seedArtifact` + `findCachedArtifactByInputHash`) and a *real* migrated database,
 * so the old broad `UPDATE ... WHERE node_id=? AND item_key=? AND attempt=?` and the old
 * single-unique `(workspace,input_hash)` overwrite would both fail here.
 */
interface Rt {
  connect(): Promise<void>;
  migrate(): Promise<unknown>;
  close(): Promise<void>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db: any;
}

async function withRuntime(
  label: string,
  fn: (rt: Rt, suffix: string) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), `pglite-191-${label}-`));
  const rt = (await createPgliteDatabaseRuntime({ dataDir: dir })) as unknown as Rt;
  await rt.connect();
  await rt.migrate();
  try {
    await fn(rt, randomUUID().slice(0, 8));
  } finally {
    await rt.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function artifactRow(over: {
  artifactId: string;
  runId: string;
  nodeId?: string;
  attempt?: number;
  inputHash: string;
  origin?: 'run' | 'manual';
  itemKey?: string;
}) {
  return {
    artifactId: over.artifactId,
    runId: over.runId,
    nodeId: over.nodeId ?? 'a-out',
    attempt: over.attempt ?? 1,
    inputHash: over.inputHash,
    type: 'markdown' as const,
    summary: `bytes of ${over.artifactId}`,
    storageUri: `sl://local/${over.artifactId}.md`,
    sizeBytes: 7,
    origin: over.origin ?? ('run' as const),
    ...(over.itemKey === undefined ? {} : { itemKey: over.itemKey }),
  };
}

async function seedApproval(
  rt: Rt,
  params: {
    runId: string;
    nodeId: string;
    attempt: number;
    decision: string;
    itemKey?: string;
    selectedBranchNodeId?: string | null;
    artifactId?: string | null;
    idempotencyKey?: string;
  },
): Promise<void> {
  await rt.db.insert(approvals).values({
    runId: params.runId,
    nodeId: params.nodeId,
    itemKey: params.itemKey ?? '',
    attempt: params.attempt,
    decision: params.decision,
    selectedBranchNodeId: params.selectedBranchNodeId ?? null,
    actorId: 'op',
    idempotencyKey: params.idempotencyKey ?? `k-${randomUUID()}`,
    artifactId: params.artifactId ?? null,
  });
}

async function artifactById(
  rt: Rt,
  id: string,
): Promise<{ invalidated: boolean; runId: string } | undefined> {
  const rows = await rt.db
    .select({ invalidated: artifacts.invalidated, runId: artifacts.runId })
    .from(artifacts)
    .where(eq(artifacts.id, id))
    .limit(1);
  return rows[0];
}

async function insertEvent(
  rt: Rt,
  params: {
    runId: string;
    seq: number;
    nodeId?: string;
    attempt: number;
    itemKey?: string | null;
    kind?: 'artifact_ready' | 'checkpoint_waiting';
    artifactId: string;
  },
): Promise<void> {
  await rt.db.insert(canvasEvents).values({
    runId: params.runId,
    seq: params.seq,
    nodeId: params.nodeId ?? 'a-out',
    attempt: params.attempt,
    itemKey: params.itemKey === undefined ? null : params.itemKey,
    ts: Date.now(),
    kind: params.kind ?? 'artifact_ready',
    payload: { artifactId: params.artifactId },
  });
}

function makeRunner(rt: Rt) {
  return createSelfhostDurableRunner({
    db: rt.db,
    eventSink: { send: async () => undefined },
  }).runner;
}

describe('Issue #191 S1/S2/S7: rejection invalidates exactly the bound artifact, keeps history', () => {
  it('scopes invalidation to workspace + exact id; recompute keeps old valid identity readable', async () => {
    await withRuntime('scope', async (rt, suffix) => {
      const ws1 = `ws1-${suffix}`;
      const ws2 = `ws2-${suffix}`;
      const repo1 = createSelfhostRepository({ db: rt.db, workspaceId: ws1 });
      const repo2 = createSelfhostRepository({ db: rt.db, workspaceId: ws2 });

      const runA = `runA-${suffix}`;
      const runB = `runB-${suffix}`;
      const runC = `runC-${suffix}`;
      const runW = `runW-${suffix}`;
      for (const [r, repo] of [
        [runA, repo1],
        [runB, repo1],
        [runC, repo1],
        [runW, repo2],
      ] as const) {
        await repo.seed.seedRun({ runId: r });
      }

      const hashed = `h-${suffix}`;
      // A produced art-1 for hash H and it is still unapproved/valid.
      await repo1.seed.seedArtifact(
        ws1,
        artifactRow({ artifactId: `art-1-${suffix}`, runId: runA, inputHash: hashed }),
      );
      // Cross-workspace and same-workspace-different-hash negatives.
      await repo2.seed.seedArtifact(
        ws2,
        artifactRow({ artifactId: `artW-${suffix}`, runId: runW, inputHash: `hW-${suffix}` }),
      );
      await repo1.seed.seedArtifact(
        ws1,
        artifactRow({
          artifactId: `artOther-${suffix}`,
          runId: runA,
          nodeId: 'a-other',
          inputHash: `hOther-${suffix}`,
        }),
      );

      // R2-P0-3: B recomputes the SAME hash while art-1 is still valid. It must NOT overwrite
      // art-1's id/run_id: both identities stay readable and cache lookup deterministically
      // returns the newest valid row.
      await repo1.seed.seedArtifact(
        ws1,
        artifactRow({ artifactId: `art-2-${suffix}`, runId: runB, inputHash: hashed }),
      );
      expect(await artifactById(rt, `art-1-${suffix}`)).toMatchObject({
        invalidated: false,
        runId: runA,
      });
      expect(await artifactById(rt, `art-2-${suffix}`)).toMatchObject({
        invalidated: false,
        runId: runB,
      });
      expect((await repo1.repository.findCachedArtifactByInputHash(ws1, hashed))?.artifactId).toBe(
        `art-2-${suffix}`,
      );

      // B borrowed A's artifact only conceptually; here A rejects its own a-out attempt 1.
      const runner = makeRunner(rt);
      await runner.sendHumanSignal(runA, 'a-out', 1, {
        decision: 'reject',
        actorId: 'op',
        idempotencyKey: `kA-${suffix}`,
      });

      // Only art-1 (A's exact row) is invalidated; art-2 (B's recompute) is untouched.
      expect((await artifactById(rt, `art-1-${suffix}`))?.invalidated).toBe(true);
      expect((await artifactById(rt, `art-2-${suffix}`))?.invalidated).toBe(false);
      expect((await artifactById(rt, `artW-${suffix}`))?.invalidated).toBe(false);
      expect((await artifactById(rt, `artOther-${suffix}`))?.invalidated).toBe(false);
      expect((await repo1.repository.findCachedArtifactByInputHash(ws1, hashed))?.artifactId).toBe(
        `art-2-${suffix}`,
      );
      // A's old rejected id is STILL readable (preview/download never 404).
      expect(await artifactById(rt, `art-1-${suffix}`)).toBeDefined();
      // The approval row records the exact bound artifact.
      const approval = (
        await rt.db
          .select({ artifactId: approvals.artifactId })
          .from(approvals)
          .where(and(eq(approvals.runId, runA), eq(approvals.attempt, 1)))
      )[0];
      expect(approval?.artifactId).toBe(`art-1-${suffix}`);

      // Replaying the OLD write (same id) must never resurrect the rejected row.
      await repo1.seed.seedArtifact(
        ws1,
        artifactRow({ artifactId: `art-1-${suffix}`, runId: runA, inputHash: hashed }),
      );
      expect((await artifactById(rt, `art-1-${suffix}`))?.invalidated).toBe(true);
      // A further legitimate recompute inserts a third valid row; lookup picks the newest.
      await repo1.seed.seedArtifact(
        ws1,
        artifactRow({ artifactId: `art-3-${suffix}`, runId: runC, inputHash: hashed }),
      );
      expect((await repo1.repository.findCachedArtifactByInputHash(ws1, hashed))?.artifactId).toBe(
        `art-3-${suffix}`,
      );
      expect((await artifactById(rt, `art-2-${suffix}`))?.invalidated).toBe(false);
    });
  }, 180_000);

  it('late reject for an OLD attempt does not poison a newer valid attempt artifact', async () => {
    await withRuntime('late-attempt', async (rt, suffix) => {
      const ws = `ws-${suffix}`;
      const repo = createSelfhostRepository({ db: rt.db, workspaceId: ws });
      const runA = `runA-${suffix}`;
      const runB = `runB-${suffix}`;
      await repo.seed.seedRun({ runId: runA });
      await repo.seed.seedRun({ runId: runB });
      // A1 and A2 are two versions A produced at attempts 1 and 2.
      await repo.seed.seedArtifact(
        ws,
        artifactRow({ artifactId: `artA1-${suffix}`, runId: runA, attempt: 1, inputHash: `h1-${suffix}` }),
      );
      await repo.seed.seedArtifact(
        ws,
        artifactRow({ artifactId: `artA2-${suffix}`, runId: runA, attempt: 2, inputHash: `h2-${suffix}` }),
      );
      // B borrowed A1 at its attempt 1 and A2 at its attempt 2.
      await insertEvent(rt, { runId: runB, seq: 1, attempt: 1, artifactId: `artA1-${suffix}` });
      await insertEvent(rt, { runId: runB, seq: 2, attempt: 2, artifactId: `artA2-${suffix}` });

      // Late reject for the OLD attempt 1 must bind artA1 (exact attempt), not seq-newest artA2.
      const runner = makeRunner(rt);
      await runner.sendHumanSignal(runB, 'a-out', 1, {
        decision: 'reject',
        actorId: 'op',
        idempotencyKey: `kB-${suffix}`,
      });
      expect((await artifactById(rt, `artA1-${suffix}`))?.invalidated).toBe(true);
      expect((await artifactById(rt, `artA2-${suffix}`))?.invalidated).toBe(false);
      const row = (
        await rt.db
          .select({ artifactId: approvals.artifactId })
          .from(approvals)
          .where(and(eq(approvals.runId, runB), eq(approvals.attempt, 1)))
      )[0];
      expect(row?.artifactId).toBe(`artA1-${suffix}`);
    });
  }, 180_000);

  it('A1/B2 and A2/B1 cross-attempt borrows bind the event of the rejected attempt', async () => {
    await withRuntime('borrow-matrix', async (rt, suffix) => {
      const ws = `ws-${suffix}`;
      const repo = createSelfhostRepository({ db: rt.db, workspaceId: ws });
      const runA = `runA-${suffix}`;
      const runB = `runB-${suffix}`;
      await repo.seed.seedRun({ runId: runA });
      await repo.seed.seedRun({ runId: runB });
      await repo.seed.seedArtifact(
        ws,
        artifactRow({ artifactId: `artA1-${suffix}`, runId: runA, attempt: 1, inputHash: `h1-${suffix}` }),
      );
      await repo.seed.seedArtifact(
        ws,
        artifactRow({ artifactId: `artA2-${suffix}`, runId: runA, attempt: 2, inputHash: `h2-${suffix}` }),
      );
      const runner = makeRunner(rt);

      // A1/B2: B's attempt 2 event names A's attempt-1 artifact. Reject attempt 2 → artA1.
      await insertEvent(rt, { runId: runB, seq: 1, nodeId: 'a-one', attempt: 2, artifactId: `artA1-${suffix}` });
      await runner.sendHumanSignal(runB, 'a-one', 2, {
        decision: 'reject',
        actorId: 'op',
        idempotencyKey: `kB1-${suffix}`,
      });
      expect((await artifactById(rt, `artA1-${suffix}`))?.invalidated).toBe(true);

      // A2/B1: B's attempt 1 event names A's attempt-2 artifact. Reject attempt 1 → artA2.
      await insertEvent(rt, { runId: runB, seq: 2, nodeId: 'a-two', attempt: 1, artifactId: `artA2-${suffix}` });
      await runner.sendHumanSignal(runB, 'a-two', 1, {
        decision: 'reject',
        actorId: 'op',
        idempotencyKey: `kB2-${suffix}`,
      });
      expect((await artifactById(rt, `artA2-${suffix}`))?.invalidated).toBe(true);
    });
  }, 180_000);

  it('a whole-step reject never invalidates a per-item (itemKey=e1) artifact', async () => {
    await withRuntime('item-scope', async (rt, suffix) => {
      const ws = `ws-${suffix}`;
      const repo = createSelfhostRepository({ db: rt.db, workspaceId: ws });
      const runA = `runA-${suffix}`;
      const runB = `runB-${suffix}`;
      await repo.seed.seedRun({ runId: runA });
      await repo.seed.seedRun({ runId: runB });
      await repo.seed.seedArtifact(
        ws,
        artifactRow({ artifactId: `art-whole-${suffix}`, runId: runA, inputHash: `hW-${suffix}` }),
      );
      await repo.seed.seedArtifact(
        ws,
        artifactRow({
          artifactId: `art-item-${suffix}`,
          runId: runA,
          inputHash: `hI-${suffix}`,
          itemKey: 'e1',
        }),
      );
      // B only ever published a per-item event (no whole-step `item_key IS NULL` event).
      await insertEvent(rt, {
        runId: runB,
        seq: 1,
        attempt: 1,
        itemKey: 'e1',
        artifactId: `art-item-${suffix}`,
      });
      const runner = makeRunner(rt);

      // Rejecting A's whole-step row invalidates only A's whole artifact.
      await runner.sendHumanSignal(runA, 'a-out', 1, {
        decision: 'reject',
        actorId: 'op',
        idempotencyKey: `kA-${suffix}`,
      });
      expect((await artifactById(rt, `art-whole-${suffix}`))?.invalidated).toBe(true);
      expect((await artifactById(rt, `art-item-${suffix}`))?.invalidated).toBe(false);

      // A whole-step reject on B (which has no whole-step artifact/event) must NOT match the
      // itemKey='e1' event: it fails closed and leaves the item artifact untouched.
      await expect(
        runner.sendHumanSignal(runB, 'a-out', 1, {
          decision: 'reject',
          actorId: 'op',
          idempotencyKey: `kB-${suffix}`,
        }),
      ).rejects.toThrow(/cannot bind reject/i);
      expect((await artifactById(rt, `art-item-${suffix}`))?.invalidated).toBe(false);
    });
  }, 180_000);

  it('invalidates BOTH manual and AI rows at the same attempt and binds the primary AI row', async () => {
    await withRuntime('manual-ai', async (rt, suffix) => {
      const ws = `ws-${suffix}`;
      const repo = createSelfhostRepository({ db: rt.db, workspaceId: ws });
      const runA = `runA-${suffix}`;
      await repo.seed.seedRun({ runId: runA });
      await repo.seed.seedArtifact(
        ws,
        artifactRow({ artifactId: `art-ai-${suffix}`, runId: runA, inputHash: `h-ai-${suffix}` }),
      );
      await repo.seed.seedArtifact(
        ws,
        artifactRow({
          artifactId: `art-manual-${suffix}`,
          runId: runA,
          inputHash: `h-manual-${suffix}`,
          origin: 'manual',
        }),
      );
      const runner = makeRunner(rt);
      await runner.sendHumanSignal(runA, 'a-out', 1, {
        decision: 'reject',
        actorId: 'op',
        idempotencyKey: `kM-${suffix}`,
      });
      expect((await artifactById(rt, `art-ai-${suffix}`))?.invalidated).toBe(true);
      expect((await artifactById(rt, `art-manual-${suffix}`))?.invalidated).toBe(true);
      const row = (
        await rt.db
          .select({ artifactId: approvals.artifactId })
          .from(approvals)
          .where(eq(approvals.runId, runA))
      )[0];
      // Primary/display row prefers the canonical AI output over the manual edit.
      expect(row?.artifactId).toBe(`art-ai-${suffix}`);
    });
  }, 180_000);

  it('approvals idempotent replay heals a pre-atomic reject and refuses cross-workspace targets', async () => {
    await withRuntime('idempotent', async (rt, suffix) => {
      const ws1 = `ws1-${suffix}`;
      const ws2 = `ws2-${suffix}`;
      const repo1 = createSelfhostRepository({ db: rt.db, workspaceId: ws1 });
      const repo2 = createSelfhostRepository({ db: rt.db, workspaceId: ws2 });
      const runA = `runA-${suffix}`;
      const runW = `runW-${suffix}`;
      await repo1.seed.seedRun({ runId: runA });
      await repo2.seed.seedRun({ runId: runW });
      await repo1.seed.seedArtifact(
        ws1,
        artifactRow({ artifactId: `art-ok-${suffix}`, runId: runA, inputHash: `h-ok-${suffix}` }),
      );
      // A valid local row so resolve succeeds for a-cross and the conflict/recovery path runs.
      await repo1.seed.seedArtifact(
        ws1,
        artifactRow({
          artifactId: `art-cross-${suffix}`,
          runId: runA,
          nodeId: 'a-cross',
          inputHash: `h-cross-${suffix}`,
        }),
      );
      await repo2.seed.seedArtifact(
        ws2,
        artifactRow({ artifactId: `art-w-${suffix}`, runId: runW, inputHash: `h-w-${suffix}` }),
      );

      // Simulate a legacy/pre-atomic approval row: reject stored with artifact_id but without
      // invalidating the artifact yet. Replaying sendHumanSignal must heal it in-workspace.
      await seedApproval(rt, {
        runId: runA,
        nodeId: 'a-out',
        attempt: 1,
        decision: 'reject',
        artifactId: `art-ok-${suffix}`,
        idempotencyKey: `k-heal-${suffix}`,
      });
      const runner = makeRunner(rt);
      await runner.sendHumanSignal(runA, 'a-out', 1, {
        decision: 'reject',
        actorId: 'op',
        idempotencyKey: `k-heal-${suffix}`,
      });
      expect((await artifactById(rt, `art-ok-${suffix}`))?.invalidated).toBe(true);

      // Replaying again is idempotent (artifact already invalidated still matches the row).
      await runner.sendHumanSignal(runA, 'a-out', 1, {
        decision: 'reject',
        actorId: 'op',
        idempotencyKey: `k-heal-${suffix}`,
      });
      // A pre-atomic row pointing at ANOTHER workspace's id must fail closed.
      await seedApproval(rt, {
        runId: runA,
        nodeId: 'a-cross',
        attempt: 1,
        decision: 'reject',
        artifactId: `art-w-${suffix}`,
        idempotencyKey: `k-cross-${suffix}`,
      });
      await expect(
        runner.sendHumanSignal(runA, 'a-cross', 1, {
          decision: 'reject',
          actorId: 'op',
          idempotencyKey: `k-cross-${suffix}`,
        }),
      ).rejects.toThrow(/cannot heal reject/i);
      expect((await artifactById(rt, `art-w-${suffix}`))?.invalidated).toBe(false);

      // A borrowed event naming another workspace's artifact must also fail closed.
      await insertEvent(rt, {
        runId: runA,
        seq: 1,
        nodeId: 'a-borrow',
        attempt: 1,
        artifactId: `art-w-${suffix}`,
      });
      await expect(
        runner.sendHumanSignal(runA, 'a-borrow', 1, {
          decision: 'reject',
          actorId: 'op',
          idempotencyKey: `k-borrow-${suffix}`,
        }),
      ).rejects.toThrow(/cannot bind reject/i);
      expect((await artifactById(rt, `art-w-${suffix}`))?.invalidated).toBe(false);
    });
  }, 180_000);

  it('concurrent duplicate seedArtifact of the same id is idempotent (no 23505)', async () => {
    await withRuntime('seed-race', async (rt, suffix) => {
      const ws = `ws-${suffix}`;
      const repo = createSelfhostRepository({ db: rt.db, workspaceId: ws });
      const row = artifactRow({
        artifactId: `art-race-${suffix}`,
        runId: `runA-${suffix}`,
        inputHash: `h-race-${suffix}`,
      });
      await Promise.all([
        repo.seed.seedArtifact(ws, row),
        repo.seed.seedArtifact(ws, row),
        repo.seed.seedArtifact(ws, row),
      ]);
      const rows = await rt.db
        .select({ n: sql<number>`count(*)::int` })
        .from(artifacts)
        .where(eq(artifacts.id, row.artifactId));
      expect(Number(rows[0]?.n)).toBe(1);
      expect((await artifactById(rt, row.artifactId))?.invalidated).toBe(false);
    });
  }, 180_000);

  it('rolls the approval row back when a reject cannot bind to any artifact (fail-closed, atomic)', async () => {
    await withRuntime('atomic', async (rt, suffix) => {
      const ws = `ws-${suffix}`;
      const repo = createSelfhostRepository({ db: rt.db, workspaceId: ws });
      const runX = `runX-${suffix}`;
      await repo.seed.seedRun({ runId: runX });
      const runner = makeRunner(rt);

      // No artifact row and no artifact_ready event → cannot bind → must throw and roll back.
      await expect(
        runner.sendHumanSignal(runX, 'a-ghost', 1, {
          decision: 'reject',
          actorId: 'op',
          idempotencyKey: `kX-${suffix}`,
        }),
      ).rejects.toThrow(/cannot bind reject/i);

      const rows = await rt.db
        .select({ n: sql<number>`count(*)::int` })
        .from(approvals)
        .where(and(eq(approvals.runId, runX), eq(approvals.nodeId, 'a-ghost')));
      expect(Number(rows[0]?.n)).toBe(0); // approval rolled back with the invalidation
    });
  }, 180_000);
});
