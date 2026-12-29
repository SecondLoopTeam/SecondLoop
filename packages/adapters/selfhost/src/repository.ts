import type {
  ArtifactEnvelope,
  BlackboardSnapshot,
  GraphIR,
  RepositoryPort,
} from '@secondloop/core';
import { and, eq } from 'drizzle-orm';
import { artifacts, nodeExecutions, runs } from '@secondloop/db/schema';
// `@secondloop/db`'s package.json exports only "." and "./schema", and "." points at a
// src/index.ts that does not exist yet, so the CAS implementation is reached relatively.
// Replacing this with '@secondloop/db/repository' needs one export entry in that package.
import {
  createCasRepository,
  type NodeExecutionRecord,
  type RepositoryDb,
  type RepositoryPortFixture,
  type RepositorySeed,
} from '@secondloop/db';

/**
 * `RepositoryPort` over the shared Drizzle CAS repository, plus the seeding hooks the
 * contract suite needs.
 *
 * The port is deliberately narrow: it exposes CAS transitions and reads, but no writer for
 * run rows, node executions or artifacts. The control plane writes those elsewhere, so the
 * suite's fixture has to be able to seed them — the contract types live in
 * `@secondloop/db` (`repository-types.ts`), re-exported by the adapter-tests suite.
 */

export interface SelfhostRepositoryOptions {
  db: RepositoryDb;
  /** Owner of rows the seed creates when the caller does not name a workspace. */
  workspaceId: string;
}

export interface SelfhostRepository extends RepositoryPortFixture {
  repository: RepositoryPort;
  seed: RepositorySeed;
}

export function createSelfhostRepository(
  options: SelfhostRepositoryOptions,
): SelfhostRepository {
  const { db } = options;
  const cas = createCasRepository(db);

  const repository: RepositoryPort = {
    transitionNodeStateCas: (params) => cas.transitionNodeStateCas(params),
    saveRunSnapshot: (runId, graph, blackboard) =>
      cas.saveRunSnapshot(runId, graph, blackboard),
    findCachedArtifactByInputHash: (workspaceId, inputHash) =>
      cas.findCachedArtifactByInputHash(workspaceId, inputHash),
    recordActiveJob: (runId, nodeId, attempt, jobId, itemKey) =>
      cas.recordActiveJob(runId, nodeId, attempt, jobId, itemKey),
    getActiveJobId: (runId, nodeId, itemKey) => cas.getActiveJobId(runId, nodeId, itemKey),
    clearActiveJob: (runId, nodeId, itemKey) => cas.clearActiveJob(runId, nodeId, itemKey),
    recordRunItem: (params) => cas.recordRunItem(params),
    listRunItems: (runId, nodeId) => cas.listRunItems(runId, nodeId),
  };

  const seed: RepositorySeed = {
    async seedRun({ runId, graph, blackboard, startNodeIds }): Promise<void> {
      const snapshotGraph = graph ?? emptyGraph();
      const snapshotBlackboard = blackboard ?? emptyBlackboard();
      await db
        .insert(runs)
        .values({
          id: runId,
          workspaceId: options.workspaceId,
          graphId: snapshotGraph.graphId,
          graphVersion: snapshotGraph.version,
          graphSnapshot: snapshotGraph,
          blackboardSnapshot: snapshotBlackboard,
          startNodeIds: startNodeIds ?? null,
          status: 'queued',
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: runs.id,
          set: {
            graphId: snapshotGraph.graphId,
            graphVersion: snapshotGraph.version,
            graphSnapshot: snapshotGraph,
            blackboardSnapshot: snapshotBlackboard,
            startNodeIds: startNodeIds ?? null,
            updatedAt: new Date(),
          },
        });
    },

    async seedNodeExecution({ runId, nodeId, state, attempt, patch }): Promise<void> {
      await db
        .insert(nodeExecutions)
        .values({ runId, nodeId, state, attempt: attempt ?? 0, patch: patch ?? {} })
        .onConflictDoUpdate({
          target: [nodeExecutions.runId, nodeExecutions.nodeId],
          set: { state, attempt: attempt ?? 0, patch: patch ?? {}, updatedAt: new Date() },
        });
    },

    async seedArtifact(workspaceId, artifact): Promise<void> {
      // Issue #191 [P0] S2/S7: artifacts are immutable per id. `ON CONFLICT (id) DO NOTHING`
      // guarantees:
      //  - a same-hash recompute never overwrites another run's / another id's row (each
      //    historical identity stays readable; neither reject nor recompute destroys the other);
      //  - `invalidated` is monotonic: replaying an old write whose id was rejected hits the
      //    existing invalidated row and never resurrects it;
      //  - concurrent duplicate seeds of the same id are idempotent (no 23505 primary-key race).
      const values = {
        id: artifact.artifactId,
        workspaceId,
        runId: artifact.runId,
        nodeId: artifact.nodeId,
        attempt: artifact.attempt,
        inputHash: artifact.inputHash,
        type: artifact.type,
        summary: artifact.summary,
        storageUri: artifact.storageUri,
        sizeBytes: artifact.sizeBytes,
        manifestUri: artifact.manifestUri ?? null,
        previewMeta: artifact.previewMeta ?? null,
        origin: artifact.origin ?? 'run',
        itemKey: artifact.itemKey ?? '',
        items: artifact.items ?? null,
        partial: artifact.partial === true,
        invalidated: false,
      };
      await db.insert(artifacts).values(values).onConflictDoNothing();
    },

    async readNodeExecution(runId, nodeId): Promise<NodeExecutionRecord | null> {
      const rows = await db
        .select({
          state: nodeExecutions.state,
          attempt: nodeExecutions.attempt,
          patch: nodeExecutions.patch,
        })
        .from(nodeExecutions)
        .where(and(eq(nodeExecutions.runId, runId), eq(nodeExecutions.nodeId, nodeId)))
        .limit(1);
      const row = rows[0];
      if (row === undefined) return null;
      return {
        state: row.state,
        attempt: row.attempt,
        patch: (row.patch ?? {}) as Record<string, unknown>,
      };
    },

    async readRunSnapshot(runId): Promise<{
      graph: GraphIR;
      blackboard: BlackboardSnapshot;
      startNodeIds: string[] | null;
    } | null> {
      const rows = await db
        .select({
          graph: runs.graphSnapshot,
          blackboard: runs.blackboardSnapshot,
          startNodeIds: runs.startNodeIds,
        })
        .from(runs)
        .where(eq(runs.id, runId))
        .limit(1);
      const row = rows[0];
      if (row === undefined) return null;
      // The driver returns jsonb as plain JSON, so this is already a detached copy.
      return {
        graph: row.graph as GraphIR,
        startNodeIds: row.startNodeIds ?? null,
        blackboard: row.blackboard as BlackboardSnapshot,
      };
    },
  };

  return { repository, seed };
}

function emptyGraph(): GraphIR {
  return {
    graphId: 'seed',
    version: 0,
    nodes: [],
    edges: [],
    blackboardSchemaVersion: 1,
  };
}

function emptyBlackboard(): BlackboardSnapshot {
  return { version: 0, contentHash: '', entries: {}, assetUris: {} };
}
