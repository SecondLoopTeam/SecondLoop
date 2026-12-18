import { describe, expect, it } from 'vitest';
import type { PendingApproval } from '@secondloop/core';
import { approvalKey, nextApprovalTarget } from './approval-cycle.js';

function pending(
  runId: string,
  nodeId: string,
  extra: Partial<PendingApproval> = {},
): PendingApproval {
  return {
    runId,
    nodeId,
    attempt: 1,
    artifactNodeId: `artifact-${nodeId}`,
    ...extra,
  };
}

const first = pending('run-1', 'node-1');
const second = pending('run-1', 'node-2');
const third = pending('run-2', 'node-3');

describe('approvalKey', () => {
  it('combines run and node into a stable key', () => {
    expect(approvalKey(first)).toBe('run-1:node-1');
  });

  it('ignores attempt changes', () => {
    expect(approvalKey({ ...first, attempt: 4 })).toBe(approvalKey(first));
  });
});

describe('nextApprovalTarget', () => {
  it('returns null for an empty list', () => {
    expect(nextApprovalTarget([], null)).toBeNull();
    expect(nextApprovalTarget([], 'run-1:node-1')).toBeNull();
  });

  it('starts at the first item when there is no previous key', () => {
    expect(nextApprovalTarget([first, second, third], null)).toBe(first);
  });

  it('advances through the server order', () => {
    const list = [first, second, third];
    expect(nextApprovalTarget(list, approvalKey(first))).toBe(second);
    expect(nextApprovalTarget(list, approvalKey(second))).toBe(third);
  });

  it('wraps back to the first item after the last one', () => {
    expect(nextApprovalTarget([first, second, third], approvalKey(third))).toBe(first);
  });

  it('returns the first item when the previous key disappeared', () => {
    const refreshed = [second, third];
    expect(nextApprovalTarget(refreshed, approvalKey(first))).toBe(second);
  });

  it('keeps following the server order after the list is reordered', () => {
    const reordered = [third, first, second];
    expect(nextApprovalTarget(reordered, approvalKey(third))).toBe(first);
    expect(nextApprovalTarget(reordered, approvalKey(first))).toBe(second);
    expect(nextApprovalTarget(reordered, approvalKey(second))).toBe(third);
  });

  it('includes browser login checkpoints in the same cycle', () => {
    const login = pending('run-1', 'node-login', {
      checkpointKind: 'browser_login',
      browserSessionId: 'session-1',
    });
    const list = [first, login];
    expect(nextApprovalTarget(list, approvalKey(first))).toBe(login);
    expect(nextApprovalTarget(list, approvalKey(login))).toBe(first);
  });

  it('does not mutate the input list', () => {
    const list = [first, second];
    const snapshot = [...list];
    nextApprovalTarget(list, approvalKey(first));
    expect(list).toEqual(snapshot);
  });
});
