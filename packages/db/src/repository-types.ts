import type { ArtifactEnvelope, BlackboardSnapshot, GraphIR, RepositoryPort } from '@secondloop/core';

/**
 * Shared repository contract types.
 *
 * `RepositoryPort` deliberately covers CAS transitions and reads but no writers for run
 * rows, node executions or artifacts. The adapter contract suite (and any persisted adapter
 * test harness) therefore needs seeding/observation hooks; these pure type definitions live
 * here so production source does not depend on the test-contract package.
 */
export interface NodeExecutionRecord {
  state: string;
  attempt: number;
  patch: Record<string, unknown>;
}

export interface RepositorySeed {
  seedRun(params: {
    runId: string;
    graph?: GraphIR;
    blackboard?: BlackboardSnapshot;
    /** The nodes a partial re-run was seeded at; omitted means the whole graph. */
    startNodeIds?: string[];
  }): Promise<void>;
  seedNodeExecution(params: {
    runId: string;
    nodeId: string;
    state: string;
    attempt?: number;
    patch?: Record<string, unknown>;
  }): Promise<void>;
  seedArtifact(workspaceId: string, artifact: ArtifactEnvelope): Promise<void>;
  readNodeExecution(runId: string, nodeId: string): Promise<NodeExecutionRecord | null>;
  readRunSnapshot(
    runId: string,
  ): Promise<{
    graph: GraphIR;
    blackboard: BlackboardSnapshot;
    startNodeIds: string[] | null;
  } | null>;
}

export interface RepositoryPortFixture {
  repository: RepositoryPort;
  seed: RepositorySeed;
}
