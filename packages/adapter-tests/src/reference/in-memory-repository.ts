import type {
  ArtifactEnvelope,
  BlackboardSnapshot,
  GraphIR,
  RepositoryPort,
} from '@secondloop/core';
import { contentDigest } from '../fixtures.js';
import type {
  NodeExecutionRecord,
  RepositoryPortFixture,
  RepositorySeed,
} from '../repository.suite.js';
import { cloneJson, uniqueId } from '../support.js';

// ---------------------------------------------------------------- repository

function executionKey(runId: string, nodeId: string): string {
  return `${runId}::${nodeId}`;
}

function artifactKey(workspaceId: string, inputHash: string): string {
  return `${workspaceId}::${inputHash}`;
}

export function createInMemoryRepository(): RepositoryPortFixture {
  const executions = new Map<string, NodeExecutionRecord>();
  const runs = new Map<
    string,
    { graph: GraphIR; blackboard: BlackboardSnapshot; startNodeIds: string[] | null }
  >();
  const artifacts = new Map<string, ArtifactEnvelope>();
  const activeJobs = new Map<string, string>();

  const repository: RepositoryPort = {
    async transitionNodeStateCas(params): Promise<boolean> {
      const key = executionKey(params.runId, params.nodeId);
      const current = executions.get(key);
      if (current === undefined) return false;
      if (current.state !== params.expectedState) return false;

      // No await between the read above and the write below: that is what makes
      // this an atomic compare-and-swap on a single-threaded event loop.
      executions.set(key, {
        state: params.nextState,
        attempt: current.attempt + 1,
        patch: params.patch ?? {},
      });
      return true;
    },

    async saveRunSnapshot(runId, graph, blackboard): Promise<void> {
      // Deep clone on the way in: the caller keeps editing the live graph object,
      // and the frozen snapshot must not move with it. The start set survives a snapshot
      // rewrite: a mid-run save must not turn a partial re-run into a whole-graph one.
      const existing = runs.get(runId);
      runs.set(
        runId,
        cloneJson({ graph, blackboard, startNodeIds: existing?.startNodeIds ?? null }),
      );
    },

    async findCachedArtifactByInputHash(workspaceId, inputHash): Promise<ArtifactEnvelope | null> {
      const found = artifacts.get(artifactKey(workspaceId, inputHash));
      return found === undefined ? null : cloneJson(found);
    },

    async recordActiveJob(runId, nodeId, _attempt, jobId): Promise<void> {
      // Map.set overwrites in place: no unique-key violation is possible.
      activeJobs.set(executionKey(runId, nodeId), jobId);
    },

    async getActiveJobId(runId, nodeId): Promise<string | null> {
      return activeJobs.get(executionKey(runId, nodeId)) ?? null;
    },
  };

  const emptySnapshot = (): { graph: GraphIR; blackboard: BlackboardSnapshot } => ({
    graph: {
      graphId: 'seed',
      version: 0,
      nodes: [],
      edges: [],
      blackboardSchemaVersion: 1,
    },
    blackboard: { version: 0, contentHash: '', entries: {}, assetUris: {} },
  });

  const seed: RepositorySeed = {
    async seedRun({ runId, graph, blackboard, startNodeIds }): Promise<void> {
      const base = emptySnapshot();
      runs.set(runId, {
        graph: graph === undefined ? base.graph : cloneJson(graph),
        blackboard: blackboard === undefined ? base.blackboard : cloneJson(blackboard),
        startNodeIds: startNodeIds ?? null,
      });
    },

    async seedNodeExecution({ runId, nodeId, state, attempt, patch }): Promise<void> {
      executions.set(executionKey(runId, nodeId), {
        state,
        attempt: attempt ?? 0,
        patch: patch ?? {},
      });
    },

    async seedArtifact(workspaceId, artifact): Promise<void> {
      artifacts.set(artifactKey(workspaceId, artifact.inputHash), cloneJson(artifact));
    },

    async readNodeExecution(runId, nodeId): Promise<NodeExecutionRecord | null> {
      const found = executions.get(executionKey(runId, nodeId));
      return found === undefined ? null : cloneJson(found);
    },

    async readRunSnapshot(runId): Promise<{
      graph: GraphIR;
      blackboard: BlackboardSnapshot;
      startNodeIds: string[] | null;
    } | null> {
      const found = runs.get(runId);
      return found === undefined ? null : cloneJson(found);
    },
  };

  return { repository, seed };
}
