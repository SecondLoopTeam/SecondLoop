import { describe, expect, it } from 'vitest';
import { createWorkbenchStore } from '@secondloop/db';
import type { GraphIR, PortSpec, SkillVariantOverride } from '@secondloop/core';
import { withDb } from '../../../packages/db/src/test-support.js';
import {
  appliedProposalForFingerprint,
  claimNextAbsorbEntry,
  countPendingAbsorbEntries,
  enqueueAbsorbEntry,
  evolutionClaimHeld,
  insightFingerprint,
  loadRunNodeVariantOverride,
  markAbsorbEntry,
  recordRunNodeVariantOverride,
  releaseEvolutionClaim,
  supersedePendingProposals,
  tryAcquireEvolutionClaim,
  createRunNodeVariantResolver,
} from './skill-evolve-runtime.js';
import { skillEvolutionProposals } from '@secondloop/db/schema';

/**
 * Issue #52 stage B (WP-B4): the runtime side of hot inheritance — the ordered variant
 * override, the per-`(run, node)` single-writer claim, the absorb queue and the evidence
 * fingerprint. Every write is a single statement, so these tests exercise the real SQL.
 */

const PORT = (slot: string): PortSpec => ({
  slot,
  label: slot,
  required: true,
  dataType: { media: 'markdown', cardinality: 'single' },
});

function variant(markdown: string): SkillVariantOverride {
  return {
    baseSkillId: 'writer',
    baseSkillVersion: '1.0.0',
    variantId: 's-1-variant',
    skillMarkdown: markdown,
    scripts: {},
    inputs: [PORT('topic')],
    outputs: [PORT('result')],
  };
}

function graphWith(markdown: string): GraphIR {
  return {
    graphId: 'g-1',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [
      {
        id: 's-1',
        nodeType: 'step',
        label: 'write',
        kind: 'skill',
        executionTier: 'fast',
        skillRef: {
          skillId: 'writer',
          skillVersion: '1.0.0',
          variant: variant(markdown),
        },
        inputs: [PORT('topic')],
        outputs: [PORT('result')],
        config: {},
      },
    ],
    edges: [],
  };
}

describe('run-node variant override', () => {
  it('records one row per (run, node) and only moves forward on applied revision', async () => {
    await withDb(async (db) => {
      await recordRunNodeVariantOverride(db, {
        runId: 'run-1',
        nodeId: 's-1',
        workspaceId: 'ws-1',
        graphId: 'g-1',
        proposalId: 'sep-2',
        variant: variant('v2'),
        appliedRevision: 5,
      });
      const first = await loadRunNodeVariantOverride(db, 'run-1', 's-1');
      expect(first?.variant.skillMarkdown).toBe('v2');
      expect(first?.appliedRevision).toBe(5);
      expect(first?.proposalId).toBe('sep-2');

      // A replayed write of the same revision is a no-op (idempotent), and a late delivery of
      // an older proposal can never move the row backwards.
      await recordRunNodeVariantOverride(db, {
        runId: 'run-1',
        nodeId: 's-1',
        workspaceId: 'ws-1',
        graphId: 'g-1',
        proposalId: 'sep-1',
        variant: variant('v1'),
        appliedRevision: 3,
      });
      const afterStale = await loadRunNodeVariantOverride(db, 'run-1', 's-1');
      expect(afterStale?.variant.skillMarkdown).toBe('v2');
      expect(afterStale?.proposalId).toBe('sep-2');

      await recordRunNodeVariantOverride(db, {
        runId: 'run-1',
        nodeId: 's-1',
        workspaceId: 'ws-1',
        graphId: 'g-1',
        proposalId: 'sep-3',
        variant: variant('v3'),
        appliedRevision: 7,
      });
      const advanced = await loadRunNodeVariantOverride(db, 'run-1', 's-1');
      expect(advanced?.variant.skillMarkdown).toBe('v3');
      expect(advanced?.appliedRevision).toBe(7);
    });
  });
});

describe('per-node evolution claim', () => {
  it('lets exactly one writer hold a (run, node) and releases only for its own holder', async () => {
    await withDb(async (db) => {
      expect(
        await tryAcquireEvolutionClaim(db, { runId: 'run-1', nodeId: 's-1', token: 'a' }),
      ).toBe(true);
      expect(
        await tryAcquireEvolutionClaim(db, { runId: 'run-1', nodeId: 's-1', token: 'b' }),
      ).toBe(false);
      // A different node is a different slot: two nodes of one run may evolve in parallel.
      expect(
        await tryAcquireEvolutionClaim(db, { runId: 'run-1', nodeId: 's-2', token: 'b' }),
      ).toBe(true);
      expect(await evolutionClaimHeld(db, 'run-1', 's-1')).toBe(true);

      // Releasing with the wrong token must not free someone else's lease.
      await releaseEvolutionClaim(db, { runId: 'run-1', nodeId: 's-1', token: 'b' });
      expect(await evolutionClaimHeld(db, 'run-1', 's-1')).toBe(true);
      await releaseEvolutionClaim(db, { runId: 'run-1', nodeId: 's-1', token: 'a' });
      expect(await evolutionClaimHeld(db, 'run-1', 's-1')).toBe(false);
      expect(
        await tryAcquireEvolutionClaim(db, { runId: 'run-1', nodeId: 's-1', token: 'b' }),
      ).toBe(true);
    });
  });

  it('self-heals a claim whose lease expired', async () => {
    await withDb(async (db) => {
      expect(
        await tryAcquireEvolutionClaim(db, {
          runId: 'run-1',
          nodeId: 's-1',
          token: 'dead',
          leaseMs: -1_000,
        }),
      ).toBe(true);
      expect(await evolutionClaimHeld(db, 'run-1', 's-1')).toBe(false);
      expect(
        await tryAcquireEvolutionClaim(db, { runId: 'run-1', nodeId: 's-1', token: 'next' }),
      ).toBe(true);
    });
  });
});

describe('absorb pool', () => {
  it('enqueues idempotently and drains in arrival order', async () => {
    await withDb(async (db) => {
      await enqueueAbsorbEntry(db, {
        runId: 'run-1',
        nodeId: 's-1',
        attempt: 2,
        fingerprint: 'f-2',
      });
      await enqueueAbsorbEntry(db, {
        runId: 'run-1',
        nodeId: 's-1',
        attempt: 3,
        fingerprint: 'f-3',
      });
      // A replayed delivery of the same attempt cannot enqueue twice.
      await enqueueAbsorbEntry(db, {
        runId: 'run-1',
        nodeId: 's-1',
        attempt: 2,
        fingerprint: 'f-2',
      });
      expect(await countPendingAbsorbEntries(db, 'run-1', 's-1')).toBe(2);

      const first = await claimNextAbsorbEntry(db, { runId: 'run-1', nodeId: 's-1' });
      expect(first?.attempt).toBe(2);
      const second = await claimNextAbsorbEntry(db, { runId: 'run-1', nodeId: 's-1' });
      expect(second?.attempt).toBe(3);
      expect(await claimNextAbsorbEntry(db, { runId: 'run-1', nodeId: 's-1' })).toBeNull();

      await markAbsorbEntry(db, {
        runId: 'run-1',
        nodeId: 's-1',
        attempt: 2,
        status: 'deduped',
        reason: 'already answered by an applied proposal',
      });
      // A drained entry is not resurrected by a replayed request.
      await enqueueAbsorbEntry(db, {
        runId: 'run-1',
        nodeId: 's-1',
        attempt: 2,
        fingerprint: 'f-2',
      });
      expect(await countPendingAbsorbEntries(db, 'run-1', 's-1')).toBe(0);
    });
  });
});

describe('insight fingerprint', () => {
  const signals = {
    outcome: 'failed' as const,
    hasToolError: true,
    hasScriptErrorOrTimeout: false,
    hadStall: false,
    hadTakeoverOrHint: false,
    aborted: false,
    externalNoise: false,
    repeatedMechanicalOps: false,
    existingScriptCount: 0,
  };
  const summary = {
    version: 1,
    steps: [{ kind: 'tool', name: 'browser_extract', ok: false }],
  };

  it('is stable for the same failure shape and different for a new one', () => {
    const base = insightFingerprint({
      outcome: 'failed',
      triggerReason: 'tool_error',
      signals,
      summary,
    });
    expect(
      insightFingerprint({ outcome: 'failed', triggerReason: 'tool_error', signals, summary }),
    ).toBe(base);
    // A different failing tool shape is a new boundary, not the same problem.
    expect(
      insightFingerprint({
        outcome: 'failed',
        triggerReason: 'tool_error',
        signals,
        summary: { version: 1, steps: [{ kind: 'script', name: 'collect.mjs', ok: false }] },
      }),
    ).not.toBe(base);
    expect(
      insightFingerprint({
        outcome: 'failed',
        triggerReason: 'script_error',
        signals,
        summary,
      }),
    ).not.toBe(base);
  });
});

describe('single-pending rule and dedupe lookup', () => {
  it('rejects older pending proposals and finds an applied proposal by fingerprint', async () => {
    await withDb(async (db) => {
      const insert = async (id: string, status: 'pending' | 'applied', fingerprint: string) => {
        await db.insert(skillEvolutionProposals).values({
          id,
          workspaceId: 'ws-1',
          graphId: 'g-1',
          nodeId: 's-1',
          baseRevision: 1,
          preChangeRevision: 1,
          previousVariant: { skillMarkdown: 'v1', scripts: {} },
          proposedVariant: { skillMarkdown: 'v2', scripts: {} },
          summary: 'x',
          status,
          insightFingerprint: fingerprint,
        });
      };
      await insert('sep-old', 'pending', 'f-old');
      expect(
        await appliedProposalForFingerprint(db, {
          workspaceId: 'ws-1',
          graphId: 'g-1',
          nodeId: 's-1',
          fingerprint: 'f-old',
        }),
      ).toBe(false);

      await supersedePendingProposals(db, {
        workspaceId: 'ws-1',
        graphId: 'g-1',
        nodeId: 's-1',
      });
      await insert('sep-new', 'pending', 'f-new');
      const rows = await db.select().from(skillEvolutionProposals);
      expect(rows.find((row) => row.id === 'sep-old')?.status).toBe('rejected');
      expect(rows.find((row) => row.id === 'sep-new')?.status).toBe('pending');

      await insert('sep-applied', 'applied', 'f-fixed');
      expect(
        await appliedProposalForFingerprint(db, {
          workspaceId: 'ws-1',
          graphId: 'g-1',
          nodeId: 's-1',
          fingerprint: 'f-fixed',
        }),
      ).toBe(true);
    });
  });
});

describe('run-node variant resolver', () => {
  it('honours an override only while the draft still carries that variant', async () => {
    await withDb(async (db) => {
      const workbench = createWorkbenchStore(db);
      await workbench.save({
        workspaceId: 'ws-1',
        graphId: 'g-1',
        graph: graphWith('v1'),
        blackboard: { version: 1, contentHash: 'h', entries: {}, assetUris: {} },
        positions: {},
        pushUndo: false,
      });
      await recordRunNodeVariantOverride(db, {
        runId: 'run-1',
        nodeId: 's-1',
        workspaceId: 'ws-1',
        graphId: 'g-1',
        variant: variant('v1'),
        appliedRevision: 1,
      });
      const resolve = createRunNodeVariantResolver({ db, workbench });
      expect((await resolve('run-1', 's-1'))?.variant.skillMarkdown).toBe('v1');
      // No override for this run: a queued item keeps the frozen snapshot's variant.
      expect(await resolve('run-2', 's-1')).toBeNull();

      // An operator edit moves the draft off the recorded variant: the override is no longer
      // honoured, so a queued item cannot resurrect a version that was reverted.
      const draft = await workbench.load('ws-1', 'g-1');
      if (draft === null) throw new Error('draft missing');
      await workbench.save({
        workspaceId: 'ws-1',
        graphId: 'g-1',
        graph: graphWith('manual-edit'),
        blackboard: draft.blackboard,
        positions: {},
        pushUndo: false,
      });
      expect(await resolve('run-1', 's-1')).toBeNull();
    });
  });
});