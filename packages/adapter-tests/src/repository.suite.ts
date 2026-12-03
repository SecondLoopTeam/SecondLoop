import type { ArtifactEnvelope, BlackboardSnapshot, GraphIR, RepositoryPort } from '@secondloop/core';
import { describe, expect, it } from 'vitest';
import {
  contentDigest,
  makeArtifactEnvelope,
  makeBlackboardSnapshot,
  makeArtifactNode,
  makeGraphIR,
} from './fixtures.js';
import { cloneJson, uniqueId } from './support.js';

export interface NodeExecutionRecord {
  state: string;
  attempt: number;
  patch: Record<string, unknown>;
}

/**
 * `RepositoryPort` is a read/write facade over tables the port exposes no writer
 * for (node executions, artifacts, run rows). The contract suite therefore needs
 * a seeding/observation hook from the adapter's own test harness.
 */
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

export function describeRepositoryPortContract(
  name: string,
  factory: () => RepositoryPortFixture | Promise<RepositoryPortFixture>,
): void {
  describe(`RepositoryPort contract (${name})`, () => {
    it('transitionNodeStateCas returns true and increments attempt by exactly 1 on a state match', async () => {
      const { repository, seed } = await factory();
      const runId = uniqueId('run');
      const nodeId = 'node-a';
      await seed.seedRun({ runId });
      await seed.seedNodeExecution({ runId, nodeId, state: 'queued', attempt: 3 });

      const won = await repository.transitionNodeStateCas({
        runId,
        nodeId,
        expectedState: 'queued',
        nextState: 'running',
      });

      expect(won).toBe(true);
      const after = await seed.readNodeExecution(runId, nodeId);
      expect(after?.state).toBe('running');
      expect(after?.attempt).toBe(4);
    });

    it('transitionNodeStateCas returns false without throwing on a state mismatch', async () => {
      const { repository, seed } = await factory();
      const runId = uniqueId('run');
      const nodeId = 'node-a';
      await seed.seedRun({ runId });
      await seed.seedNodeExecution({ runId, nodeId, state: 'running', attempt: 2 });

      const won = await repository.transitionNodeStateCas({
        runId,
        nodeId,
        expectedState: 'queued',
        nextState: 'running',
      });

      expect(won).toBe(false);
      const after = await seed.readNodeExecution(runId, nodeId);
      expect(after?.state).toBe('running');
      expect(after?.attempt).toBe(2);
    });

    it('transitionNodeStateCas returns false for a node execution that does not exist', async () => {
      const { repository, seed } = await factory();
      const runId = uniqueId('run');
      await seed.seedRun({ runId });

      await expect(
        repository.transitionNodeStateCas({
          runId,
          nodeId: 'node-missing',
          expectedState: 'queued',
          nextState: 'running',
        }),
      ).resolves.toBe(false);
    });

    it('transitionNodeStateCas lets exactly one of two concurrent identical CAS calls win', async () => {
      const { repository, seed } = await factory();
      const runId = uniqueId('run');
      await seed.seedRun({ runId });

      // Several rounds, so a read-then-write implementation cannot slip through
      // on one lucky interleaving.
      for (let round = 0; round < 5; round += 1) {
        const nodeId = `node-${round}`;
        await seed.seedNodeExecution({ runId, nodeId, state: 'queued', attempt: 0 });

        const results = await Promise.all([
          repository.transitionNodeStateCas({
            runId,
            nodeId,
            expectedState: 'queued',
            nextState: 'running',
          }),
          repository.transitionNodeStateCas({
            runId,
            nodeId,
            expectedState: 'queued',
            nextState: 'running',
          }),
        ]);

        expect(results.filter((won) => won)).toHaveLength(1);
        const after = await seed.readNodeExecution(runId, nodeId);
        expect(after?.attempt).toBe(1);
      }
    });

    it('transitionNodeStateCas persists the patch', async () => {
      const { repository, seed } = await factory();
      const runId = uniqueId('run');
      const nodeId = 'node-a';
      await seed.seedRun({ runId });
      await seed.seedNodeExecution({ runId, nodeId, state: 'queued', attempt: 0 });
      const patch = { startedAt: 1767225600000, worker: 'worker-1', tags: ['a', 'b'] };

      const won = await repository.transitionNodeStateCas({
        runId,
        nodeId,
        expectedState: 'queued',
        nextState: 'running',
        patch,
      });

      expect(won).toBe(true);
      const after = await seed.readNodeExecution(runId, nodeId);
      expect(after?.patch).toEqual(patch);
    });

    it('findCachedArtifactByInputHash returns null (not undefined) on a miss', async () => {
      const { repository } = await factory();
      const found = await repository.findCachedArtifactByInputHash(
        uniqueId('workspace'),
        contentDigest('never-stored'),
      );
      expect(found).toBeNull();
      expect(found).not.toBeUndefined();
    });

    it('findCachedArtifactByInputHash returns the complete ArtifactEnvelope on a hit', async () => {
      const { repository, seed } = await factory();
      const workspaceId = uniqueId('workspace');
      const artifact = makeArtifactEnvelope({
        artifactId: uniqueId('artifact'),
        inputHash: contentDigest(uniqueId('hash')),
        type: 'json',
        summary: 'cached result',
        storageUri: 'artifacts/cached.json',
        sizeBytes: 2048,
        manifestUri: 'artifacts/cached.manifest.json',
        previewMeta: { width: 640 },
      });
      await seed.seedArtifact(workspaceId, artifact);

      const found = await repository.findCachedArtifactByInputHash(workspaceId, artifact.inputHash);

      expect(found).toEqual(artifact);
    });

    it('findCachedArtifactByInputHash isolates workspaces', async () => {
      const { repository, seed } = await factory();
      const workspaceA = uniqueId('workspace');
      const workspaceB = uniqueId('workspace');
      const artifact = makeArtifactEnvelope({
        artifactId: uniqueId('artifact'),
        inputHash: contentDigest(uniqueId('hash')),
      });
      await seed.seedArtifact(workspaceA, artifact);

      await expect(
        repository.findCachedArtifactByInputHash(workspaceA, artifact.inputHash),
      ).resolves.not.toBeNull();
      await expect(
        repository.findCachedArtifactByInputHash(workspaceB, artifact.inputHash),
      ).resolves.toBeNull();
    });

    it('recordActiveJob overwrites the same (runId, nodeId) without a unique violation', async () => {
      const { repository } = await factory();
      const runId = uniqueId('run');
      const nodeId = 'node-a';

      await repository.recordActiveJob(runId, nodeId, 1, 'job-1');
      await repository.recordActiveJob(runId, nodeId, 1, 'job-1');
      await repository.recordActiveJob(runId, nodeId, 2, 'job-2');

      expect(await repository.getActiveJobId(runId, nodeId)).toBe('job-2');
    });

    it('getActiveJobId returns null when no job was recorded', async () => {
      const { repository } = await factory();
      const found = await repository.getActiveJobId(uniqueId('run'), 'node-a');
      expect(found).toBeNull();
      expect(found).not.toBeUndefined();
    });

    it('saveRunSnapshot freezes the in-flight snapshot against later canvas edits', async () => {
      const { repository, seed } = await factory();
      const runId = uniqueId('run');
      const liveGraph = makeGraphIR({ graphId: uniqueId('graph'), version: 1 });
      const blackboard = makeBlackboardSnapshot({ contentHash: contentDigest(uniqueId('bb')) });
      await seed.seedRun({ runId, graph: liveGraph, blackboard });

      const frozenGraph = makeGraphIR({ graphId: uniqueId('graph'), version: 7 });
      await repository.saveRunSnapshot(runId, frozenGraph, blackboard);
      const expected = cloneJson({ graph: frozenGraph, blackboard });

      // The canvas keeps editing the in-flight graph object after the snapshot...
      liveGraph.version = 99;
      liveGraph.nodes.push(makeArtifactNode('artifact-c'));
      // ...and the caller must not be able to mutate the stored copy either.
      frozenGraph.version = 42;
      frozenGraph.nodes.push(makeArtifactNode('artifact-d'));

      const stored = await seed.readRunSnapshot(runId);
      expect(stored).not.toBeNull();
      expect(stored?.graph).toEqual(expected.graph);
      expect(stored?.blackboard).toEqual(expected.blackboard);
    });
  });
}
