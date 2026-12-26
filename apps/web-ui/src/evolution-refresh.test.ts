import { describe, expect, it } from 'vitest';
import type { SkillEvolutionNodeState } from '@secondloop/core';
import { ApiRequestError } from '@secondloop/ui-canvas';
import {
  EVOLUTION_FOLLOW_WINDOW_MS,
  evolutionFollowAnchorMs,
  evolutionNodeActive,
  evolutionPollDelayMs,
  evolutionStateChanged,
  isEvolutionRevisionConflict,
} from './evolution-refresh.js';

describe('evolutionPollDelayMs (P1-5 / Issue #68 D6)', () => {
  it('uses the 2s/4s/8s/15s backoff and clamps at 15s', () => {
    expect(evolutionPollDelayMs(0, 0)).toBe(2_000);
    expect(evolutionPollDelayMs(2_000, 1)).toBe(4_000);
    expect(evolutionPollDelayMs(6_000, 2)).toBe(8_000);
    expect(evolutionPollDelayMs(14_000, 3)).toBe(15_000);
    expect(evolutionPollDelayMs(30_000, 4)).toBe(15_000);
    expect(evolutionPollDelayMs(30_000, 99)).toBe(15_000);
  });

  it('does not stop early at the old 90s bound — keeps tracking past 90s', () => {
    expect(evolutionPollDelayMs(90_001, 0)).toBe(2_000);
    expect(evolutionPollDelayMs(5 * 60_000, 3)).toBe(15_000);
  });

  it('stops once the 10-minute follow window has elapsed', () => {
    expect(evolutionPollDelayMs(EVOLUTION_FOLLOW_WINDOW_MS - 1, 0)).toBe(2_000);
    expect(evolutionPollDelayMs(EVOLUTION_FOLLOW_WINDOW_MS, 0)).toBeNull();
    expect(evolutionPollDelayMs(EVOLUTION_FOLLOW_WINDOW_MS + 1, 0)).toBeNull();
  });

  it('keeps polling while an attempt is still running, even past the window', () => {
    expect(
      evolutionPollDelayMs(EVOLUTION_FOLLOW_WINDOW_MS + 1, 4, { active: true }),
    ).toBe(15_000);
    expect(evolutionPollDelayMs(EVOLUTION_FOLLOW_WINDOW_MS + 1, 4, { active: false })).toBeNull();
  });

  it('has a 10 minute follow window', () => {
    expect(EVOLUTION_FOLLOW_WINDOW_MS).toBe(600_000);
  });
});

describe('evolutionFollowAnchorMs', () => {
  it('takes the later of run terminal and node finish times', () => {
    expect(evolutionFollowAnchorMs({ runTerminalAt: 1_000, nodeFinishedAts: [500, 2_000] })).toBe(
      2_000,
    );
    expect(evolutionFollowAnchorMs({ runTerminalAt: 3_000, nodeFinishedAts: [500, 2_000] })).toBe(
      3_000,
    );
    expect(evolutionFollowAnchorMs({ runTerminalAt: 1_000 })).toBe(1_000);
    expect(evolutionFollowAnchorMs({ nodeFinishedAts: [null, 2_500] })).toBe(2_500);
    expect(evolutionFollowAnchorMs({})).toBeNull();
  });
});

describe('evolutionStateChanged (P1-5 / Issue #68 D6)', () => {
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
        origin: 'auto_evolution',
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

  it('detects unreadCount changes and read acknowledgements', () => {
    const unread: Record<string, SkillEvolutionNodeState> = {
      's-1': { ...base['s-1']!, unreadCount: 1 },
    };
    expect(evolutionStateChanged(base, unread)).toBe(true);

    const acknowledged: Record<string, SkillEvolutionNodeState> = {
      's-1': {
        pending: { ...base['s-1']!.pending!, acknowledgedAt: '2026-01-02T00:00:00.000Z' },
      },
    };
    expect(evolutionStateChanged(base, acknowledged)).toBe(true);
  });

  it('detects a new or changed running attempt and the latest attempt status', () => {
    const running: Record<string, SkillEvolutionNodeState> = {
      's-1': {
        ...base['s-1']!,
        running: { attemptId: 'att-1', startedAt: '2026-01-01T00:00:00.000Z' },
      },
    };
    expect(evolutionStateChanged(base, running)).toBe(true);
    expect(evolutionStateChanged(running, structuredClone(running))).toBe(false);

    const changedAttempt: Record<string, SkillEvolutionNodeState> = {
      's-1': {
        ...base['s-1']!,
        running: { attemptId: 'att-2', startedAt: '2026-01-01T00:00:01.000Z' },
      },
    };
    expect(evolutionStateChanged(running, changedAttempt)).toBe(true);

    const attempt = (status: 'running' | 'failed') => ({
      id: 'sea:run-1:s-1::1',
      nodeId: 's-1',
      runId: 'run-1',
      attempt: 1,
      status,
      createdAt: '2026-01-01T00:00:00.000Z',
      ...(status === 'failed' ? { finishedAt: '2026-01-01T00:01:00.000Z' } : {}),
    });
    const attemptRunning: Record<string, SkillEvolutionNodeState> = {
      's-1': { ...base['s-1']!, latestAttempt: attempt('running'), unreadCount: 0 },
    };
    const attemptFailed: Record<string, SkillEvolutionNodeState> = {
      's-1': { ...base['s-1']!, latestAttempt: attempt('failed'), unreadCount: 1 },
    };
    expect(evolutionStateChanged(attemptRunning, attemptFailed)).toBe(true);
    expect(evolutionStateChanged(attemptFailed, structuredClone(attemptFailed))).toBe(false);
  });

  it('detects a new first record id in the records list', () => {
    const before = [{ id: 'rec-1' }];
    const after = [{ id: 'rec-2' }, { id: 'rec-1' }];
    expect(evolutionStateChanged(base, structuredClone(base), before, after)).toBe(true);
    expect(evolutionStateChanged(base, structuredClone(base), before, before)).toBe(false);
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

describe('evolutionNodeActive (P2-7 ③)', () => {
  it('treats only a running claim without lastInterrupted as active', () => {
    expect(evolutionNodeActive(undefined)).toBe(false);
    expect(evolutionNodeActive({})).toBe(false);
    expect(
      evolutionNodeActive({
        running: { attemptId: 'att-1', startedAt: '2026-01-01T00:00:00.000Z' },
      }),
    ).toBe(true);
    expect(
      evolutionNodeActive({
        running: {
          attemptId: 'att-1',
          startedAt: '2026-01-01T00:00:00.000Z',
          lastInterrupted: {
            acquiredAt: '2026-01-01T00:00:00.000Z',
            expiredAt: '2026-01-01T00:10:00.000Z',
          },
        },
      }),
    ).toBe(false);
    expect(
      evolutionNodeActive({
        running: { attemptId: 'att-1', startedAt: '2026-01-01T00:00:00.000Z' },
        latestAttempt: {
          id: 'sea:run-1:s-1::1',
          nodeId: 's-1',
          runId: 'run-1',
          attempt: 1,
          status: 'failed',
          reasonCode: 'interrupted',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      }),
    ).toBe(false);
  });
});


describe('evolutionStateChanged version lifecycle (Issue 110)', () => {
  const baseState: Record<string, SkillEvolutionNodeState> = {
    's-1': {
      activeVersion: {
        id: 'skv-1',
        workspaceId: 'ws',
        graphId: 'g',
        nodeId: 's-1',
        contentHash: 'h1',
        status: 'active',
        origin: 'auto_evolution',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
      versions: [
        {
          id: 'skv-2',
          workspaceId: 'ws',
          graphId: 'g',
          nodeId: 's-1',
          contentHash: 'h2',
          status: 'candidate',
          origin: 'auto_evolution',
          createdAt: '2026-01-01T00:01:00.000Z',
        },
      ],
      trial: {
        id: 'tr-1',
        workspaceId: 'ws',
        graphId: 'g',
        nodeId: 's-1',
        candidateVersionId: 'skv-2',
        baselineVersionId: 'skv-1',
        mode: 'shadow',
        status: 'running',
        targetSamples: 3,
        completedSamples: 1,
        runIds: [],
        createdAt: '2026-01-01T00:02:00.000Z',
      },
    },
  };

  it('is false for an unchanged version/trial snapshot and true for each meaningful change', () => {
    expect(evolutionStateChanged(baseState, structuredClone(baseState))).toBe(false);

    const activeChanged = structuredClone(baseState);
    activeChanged['s-1']!.activeVersion = {
      ...activeChanged['s-1']!.activeVersion!,
      id: 'skv-3',
    };
    expect(evolutionStateChanged(baseState, activeChanged)).toBe(true);

    const versionsChanged = structuredClone(baseState);
    versionsChanged['s-1']!.versions = [
      ...(versionsChanged['s-1']!.versions ?? []),
      { ...versionsChanged['s-1']!.versions![0]!, id: 'skv-4' },
    ];
    expect(evolutionStateChanged(baseState, versionsChanged)).toBe(true);

    const trialChanged = structuredClone(baseState);
    trialChanged['s-1']!.trial = {
      ...trialChanged['s-1']!.trial!,
      completedSamples: 2,
    };
    expect(evolutionStateChanged(baseState, trialChanged)).toBe(true);

    const rollbackChanged = structuredClone(baseState);
    rollbackChanged['s-1']!.lastRollback = {
      id: 'evt-1',
      workspaceId: 'ws',
      graphId: 'g',
      nodeId: 's-1',
      kind: 'rolled_back',
      actor: 'auto',
      createdAt: '2026-01-01T00:05:00.000Z',
    };
    expect(evolutionStateChanged(baseState, rollbackChanged)).toBe(true);
  });
});
