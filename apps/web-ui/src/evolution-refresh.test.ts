import { describe, expect, it } from 'vitest';
import type { SkillEvolutionNodeState } from '@secondloop/core';
import { ApiRequestError } from '@secondloop/ui-canvas';
import {
  EVOLUTION_POLL_WINDOW_MS,
  evolutionPollDelayMs,
  evolutionStateChanged,
  isEvolutionRevisionConflict,
} from './evolution-refresh.js';

describe('evolutionPollDelayMs (P1-5)', () => {
  it('uses the 2s/4s/8s/15s backoff and clamps at 15s', () => {
    expect(evolutionPollDelayMs(0, 0)).toBe(2_000);
    expect(evolutionPollDelayMs(2_000, 1)).toBe(4_000);
    expect(evolutionPollDelayMs(6_000, 2)).toBe(8_000);
    expect(evolutionPollDelayMs(14_000, 3)).toBe(15_000);
    expect(evolutionPollDelayMs(30_000, 4)).toBe(15_000);
    expect(evolutionPollDelayMs(30_000, 99)).toBe(15_000);
  });

  it('stops once the bounded window has elapsed', () => {
    expect(evolutionPollDelayMs(EVOLUTION_POLL_WINDOW_MS - 1, 0)).toBe(2_000);
    expect(evolutionPollDelayMs(EVOLUTION_POLL_WINDOW_MS, 0)).toBeNull();
    expect(evolutionPollDelayMs(EVOLUTION_POLL_WINDOW_MS + 1, 0)).toBeNull();
  });
});

describe('evolutionStateChanged (P1-5)', () => {
  const base: Record<string, SkillEvolutionNodeState> = {
    's-1': {
      pending: {
        id: 'prop-1',
        workspaceId: 'ws',
        graphId: 'g',
        nodeId: 's-1',
        baseRevision: 1,
        preChangeRevision: 1,
        previousVariant: { skillMarkdown: '# a', scripts: {} },
        proposedVariant: { skillMarkdown: '# b', scripts: {} },
        skillPackageDiff: {
          skillMarkdownChanged: true,
          scripts: { added: [], updated: [], removed: [] },
        },
        summary: '补充规范',
        status: 'pending',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    },
  };

  it('is false when the server state is unchanged', () => {
    expect(evolutionStateChanged(base, structuredClone(base))).toBe(false);
  });

  it('detects a new pending proposal, an applied proposal and a removed proposal', () => {
    expect(evolutionStateChanged({}, base)).toBe(true);
    expect(evolutionStateChanged(base, {})).toBe(true);

    const applied: Record<string, SkillEvolutionNodeState> = {
      's-1': {
        applied: {
          proposalId: 'prop-0',
          variantId: 's-1-variant',
          summary: '已自动优化',
          previousVariant: { skillMarkdown: '# old', scripts: {} },
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      },
    };
    expect(evolutionStateChanged({}, applied)).toBe(true);
    expect(evolutionStateChanged(base, applied)).toBe(true);
  });
});

describe('isEvolutionRevisionConflict (P1-5)', () => {
  it('matches only 409 revision_conflict', () => {
    expect(
      isEvolutionRevisionConflict(new ApiRequestError(409, { error: 'revision_conflict' })),
    ).toBe(true);
    expect(
      isEvolutionRevisionConflict(new ApiRequestError(409, { error: 'nothing_to_undo' })),
    ).toBe(false);
    expect(
      isEvolutionRevisionConflict(new ApiRequestError(409, { error: 'proposal_not_pending' })),
    ).toBe(false);
    expect(isEvolutionRevisionConflict(new Error('revision_conflict'))).toBe(false);
  });
});
