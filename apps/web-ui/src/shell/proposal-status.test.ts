// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from 'vitest';
import {
  PROPOSAL_STATUS_LABEL,
  initialProposalStatusMap,
  isProposalActionable,
  loadProposalStatus,
  proposalStatusReducer,
  saveProposalStatus,
} from './proposal-status.js';
import { agentStorageKey } from './workflow-agent-shared.js';

beforeEach(() => {
  window.sessionStorage.clear();
});

describe('proposal status state machine', () => {
  it('maps every settled outcome to its read-only badge label', () => {
    expect(PROPOSAL_STATUS_LABEL).toEqual({
      applied: '已应用',
      dismissed: '已放弃',
      superseded: '已覆盖',
    });
  });

  it('treats an absent proposal as actionable and every recorded outcome as settled', () => {
    const empty = initialProposalStatusMap();
    expect(isProposalActionable(empty, 'p1')).toBe(true);

    const applied = proposalStatusReducer(empty, { type: 'applied', id: 'p1' });
    expect(applied['p1']).toBe('applied');
    expect(isProposalActionable(applied, 'p1')).toBe(false);

    const dismissed = proposalStatusReducer(empty, { type: 'dismissed', id: 'p2' });
    expect(isProposalActionable(dismissed, 'p2')).toBe(false);

    const superseded = proposalStatusReducer(empty, { type: 'superseded', ids: ['p3'] });
    expect(isProposalActionable(superseded, 'p3')).toBe(false);
  });

  it('never lets a later supersede or dismiss erase an applied outcome', () => {
    let state = proposalStatusReducer(initialProposalStatusMap(), { type: 'applied', id: 'p1' });
    state = proposalStatusReducer(state, { type: 'superseded', ids: ['p1', 'p2'] });
    state = proposalStatusReducer(state, { type: 'dismissed', id: 'p1' });
    expect(state['p1']).toBe('applied');
    expect(state['p2']).toBe('superseded');
  });

  it('only supersedes proposals that have no settled outcome yet', () => {
    let state = proposalStatusReducer(initialProposalStatusMap(), { type: 'dismissed', id: 'p1' });
    state = proposalStatusReducer(state, { type: 'applied', id: 'p2' });
    const next = proposalStatusReducer(state, { type: 'superseded', ids: ['p1', 'p2', 'p3'] });
    expect(next['p1']).toBe('dismissed');
    expect(next['p2']).toBe('applied');
    expect(next['p3']).toBe('superseded');
  });

  it('resets every outcome for a new conversation', () => {
    const state = proposalStatusReducer(initialProposalStatusMap(), {
      type: 'applied',
      id: 'p1',
    });
    expect(proposalStatusReducer(state, { type: 'reset' })).toEqual({});
  });
});

describe('proposal status persistence', () => {
  it('round-trips settled outcomes per graph and clears the key when empty', () => {
    saveProposalStatus('g1', { p1: 'applied', p2: 'superseded' });
    saveProposalStatus('g2', { p3: 'dismissed' });

    expect(loadProposalStatus('g1')).toEqual({ p1: 'applied', p2: 'superseded' });
    expect(loadProposalStatus('g2')).toEqual({ p3: 'dismissed' });
    expect(loadProposalStatus('g3')).toEqual({});

    saveProposalStatus('g1', {});
    expect(loadProposalStatus('g1')).toEqual({});
  });

  it('ignores corrupt or unknown stored values instead of resurrecting buttons', () => {
    window.sessionStorage.setItem(agentStorageKey('proposal-status', 'g1'), 'not-json');
    expect(loadProposalStatus('g1')).toEqual({});

    window.sessionStorage.setItem(
      agentStorageKey('proposal-status', 'g1'),
      JSON.stringify({ p1: 'applied', p2: 'weird', p3: true }),
    );
    expect(loadProposalStatus('g1')).toEqual({ p1: 'applied' });
  });

  it('migrates legacy agent-applied flags so applied proposals stay settled after refresh', () => {
    window.sessionStorage.setItem(
      agentStorageKey('applied', 'g1'),
      JSON.stringify({ p1: true, p2: false }),
    );
    expect(loadProposalStatus('g1')).toEqual({ p1: 'applied' });

    // Saving the merged state moves it to the shared prefix and drops the legacy slice.
    saveProposalStatus('g1', { p1: 'applied' });
    expect(window.sessionStorage.getItem(agentStorageKey('applied', 'g1'))).toBeNull();
    expect(window.sessionStorage.getItem(agentStorageKey('proposal-status', 'g1'))).toBe(
      JSON.stringify({ p1: 'applied' }),
    );
    expect(loadProposalStatus('g1')).toEqual({ p1: 'applied' });
  });

  it('keeps the new shared status authoritative when both keys exist', () => {
    window.sessionStorage.setItem(
      agentStorageKey('proposal-status', 'g1'),
      JSON.stringify({ p1: 'dismissed' }),
    );
    window.sessionStorage.setItem(
      agentStorageKey('applied', 'g1'),
      JSON.stringify({ p1: true, p2: true }),
    );
    expect(loadProposalStatus('g1')).toEqual({ p1: 'dismissed', p2: 'applied' });
  });
});
