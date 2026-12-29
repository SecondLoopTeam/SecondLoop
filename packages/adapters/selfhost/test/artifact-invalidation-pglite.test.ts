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

function artifactRow(over: {
  artifactId: string;
  runId: string;
  nodeId?: string;
  attempt?: number;
  inputHash: string;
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
    origin: 'run' as const,
  };
}

async function seedApproval(
  rt: Rt,
  params: {
    runId: string;
    nodeId: string;
    attempt: number;
    decision: string;
    selectedBranchNodeId?: string | null;
    artifactId?: string | null;
    idempotencyKey?: string;
  },
): Promise<void> {
  await rt.db.insert(approvals).values({
    runId: params.runId,
    nodeId: params.nodeId,
    itemKey: '',
    attempt: params.attempt,
    decision: params.decision,
    selectedBranchNodeId: params.selectedBranchNodeId ?? null,
    actorId: 'op',
    idempotencyKey: params.idempotencyKey ?? `k-${randomUUID()}`,
    artifactId: params.artifactId ?? null,
  });
}

async function artifactById(rt: Rt, id: string): Promise<{ invalidated: boolean } | undefined> {
  const rows = await rt.db
    .select({ invalidated: artifacts.invalidated })
    .from(artifacts)
    .where(eq(artifacts.id, id))
    .limit(1);
  return rows[0];
}

describe('Issue #191 S1/S2/S7: rejection invalidates exactly one artifact, keeps history', () => {
  it('scopes invalidation to workspace + exact id; recompute keeps the old id readable', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pglite-191-'));
    const rt = (await createPgliteDatabaseRuntime({ dataDir: dir })) as unknown as Rt;
    await rt.connect();
    await rt.migrate();
    try {
      const suffix = randomUUID().slice(0, 8);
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
      // A produced the artifact in ws1 and the operator approved it.
      await repo1.seed.seedArtifact(ws1, artifactRow({ artifactId: `artA-${suffix}`, runId: runA, inputHash: hashed }));
      await seedApproval(rt, { runId: runA, nodeId: 'a-out', attempt: 1, decision: 'approve', artifactId: `artA-${suffix}` });
      // An identically-named node in ANOTHER workspace (S1 negative) and a DIFFERENT hash in the
      // same workspace (negative) must never be touched by a ws1 reject of a-out@1.
      await repo2.seed.seedArtifact(ws2, artifactRow({ artifactId: `artW-${suffix}`, runId: runW, inputHash: `hW-${suffix}` }));
      await repo1.seed.seedArtifact(ws1, artifactRow({ artifactId: `artOther-${suffix}`, runId: runA, inputHash: `hOther-${suffix}` }));

      // B borrowed A's artifact: it published an artifact_ready event naming A's id, but owns no
      // artifacts row of its own for a-out.
      await rt.db.insert(canvasEvents).values({
        runId: runB,
        seq: 1,
        nodeId: 'a-out',
        attempt: 1,
        itemKey: null,
        ts: Date.now(),
        kind: 'artifact_ready',
        payload: { artifactId: `artA-${suffix}` },
      });

      const runner = createSelfhostDurableRunner({
        db: rt.db,
        eventSink: { send: async () => undefined },
      }).runner;

      // S2: B rejects (no opinion). The invalidation must land on EXACTLY artA (id-bound, ws1).
      await runner.sendHumanSignal(runB, 'a-out', 1, {
        decision: 'reject',
        actorId: 'op',
        idempotencyKey: `kB-${suffix}`,
      });

      expect((await artifactById(rt, `artA-${suffix}`))?.invalidated).toBe(true);
      // S1 negatives: other workspace and same-workspace-different-hash untouched.
      expect((await artifactById(rt, `artW-${suffix}`))?.invalidated).toBe(false);
      expect((await artifactById(rt, `artOther-${suffix}`))?.invalidated).toBe(false);
      // B (replay) and C must not reuse the rejected bytes.
      expect(await repo1.repository.findCachedArtifactByInputHash(ws1, hashed)).toBeNull();

      // S7: a fresh legitimate recompute of the same hash inserts a NEW valid row (new id) and
      // leaves the rejected row addressable by its old id (preview/download never 404).
      await repo1.seed.seedArtifact(ws1, artifactRow({ artifactId: `artA2-${suffix}`, runId: runC, inputHash: hashed }));
      const reused = await repo1.repository.findCachedArtifactByInputHash(ws1, hashed);
      expect(reused?.artifactId).toBe(`artA2-${suffix}`);
      expect((await artifactById(rt, `artA-${suffix}`))?.invalidated).toBe(true); // old row kept
      expect(await artifactById(rt, `artA2-${suffix}`)).toBeDefined();

      // A late reject still bound to the OLD id must not poison the new valid row.
      await rt.db.insert(canvasEvents).values({
        runId: runC,
        seq: 2,
        nodeId: 'a-out',
        attempt: 2,
        itemKey: null,
        ts: Date.now(),
        kind: 'artifact_ready',
        payload: { artifactId: `artA2-${suffix}` },
      });
      await runner.sendHumanSignal(runC, 'a-out', 2, {
        decision: 'reject',
        actorId: 'op',
        idempotencyKey: `kC-${suffix}`,
      });
      expect((await artifactById(rt, `artA2-${suffix}`))?.invalidated).toBe(true);

      // Re-playing the OLD write (same id) must never resurrect the rejected row.
      await repo1.seed.seedArtifact(ws1, artifactRow({ artifactId: `artA-${suffix}`, runId: runA, inputHash: hashed }));
      expect((await artifactById(rt, `artA-${suffix}`))?.invalidated).toBe(true);
    } finally {
      await rt.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 180_000);

  it('rolls the approval row back when a reject cannot bind to any artifact (fail-closed, atomic)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pglite-191-atomic-'));
    const rt = (await createPgliteDatabaseRuntime({ dataDir: dir })) as unknown as Rt;
    await rt.connect();
    await rt.migrate();
    try {
      const suffix = randomUUID().slice(0, 8);
      const ws = `ws-${suffix}`;
      const repo = createSelfhostRepository({ db: rt.db, workspaceId: ws });
      const runX = `runX-${suffix}`;
      await repo.seed.seedRun({ runId: runX });

      const runner = createSelfhostDurableRunner({
        db: rt.db,
        eventSink: { send: async () => undefined },
      }).runner;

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
    } finally {
      await rt.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 180_000);
});
