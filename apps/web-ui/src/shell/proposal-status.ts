import { agentStorageKey } from './workflow-agent-shared.js';

/**
 * Shared outcome state for agent workflow proposals.
 *
 * The sidebar proposal card and the canvas diff preview are two views of the same proposal,
 * so whether its actions are still available is decided once here, by the shell. A proposal
 * with no entry is still actionable; once it settles the entry records why, so neither a
 * refresh nor a workflow switch can resurrect its 「预览差异 / 直接应用到画布」 buttons.
 */
export type ProposalStatus = 'applied' | 'dismissed' | 'superseded';
export type ProposalStatusMap = Record<string, ProposalStatus>;

/** Short read-only labels shown on the sidebar proposal card for settled outcomes. */
export const PROPOSAL_STATUS_LABEL: Record<ProposalStatus, string> = {
  applied: '已应用',
  dismissed: '已放弃',
  superseded: '已覆盖',
};

export type ProposalStatusAction =
  | { type: 'applied'; id: string }
  | { type: 'dismissed'; id: string }
  | { type: 'superseded'; ids: readonly string[] }
  | { type: 'reset' };

export function initialProposalStatusMap(): ProposalStatusMap {
  return {};
}

export function isProposalActionable(statuses: ProposalStatusMap, id: string): boolean {
  return statuses[id] === undefined;
}

export function proposalStatusReducer(
  state: ProposalStatusMap,
  action: ProposalStatusAction,
): ProposalStatusMap {
  switch (action.type) {
    case 'reset':
      return {};
    case 'applied':
      if (state[action.id] === 'applied') return state;
      return { ...state, [action.id]: 'applied' };
    case 'dismissed':
      // A real apply always wins over a late dismiss/supersede notification; otherwise only
      // move a still-live proposal out of the actionable set.
      if (state[action.id] !== undefined) return state;
      return { ...state, [action.id]: 'dismissed' };
    case 'superseded': {
      let changed = false;
      const next = { ...state };
      for (const id of action.ids) {
        if (next[id] !== undefined) continue;
        next[id] = 'superseded';
        changed = true;
      }
      return changed ? next : state;
    }
  }
}

function statusKey(graphId: string | null): string {
  return agentStorageKey('proposal-status', graphId);
}

function legacyAppliedKey(graphId: string | null): string {
  return agentStorageKey('applied', graphId);
}

export function loadProposalStatus(graphId: string | null): ProposalStatusMap {
  const out: ProposalStatusMap = {};
  try {
    const raw = window.sessionStorage.getItem(statusKey(graphId));
    if (raw !== null) {
      const parsed = JSON.parse(raw) as unknown;
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
          if (value === 'applied' || value === 'dismissed' || value === 'superseded') {
            out[id] = value;
          }
        }
      }
    }
  } catch {
    // Corrupt new-format state is ignored; legacy migration below can still recover applied.
  }
  try {
    // Older builds stored applied proposal ids as `{ [id]: true }` under `agent-applied`.
    // Merge them into the shared map so an already-applied proposal never revives its
    // buttons after upgrading and refreshing.
    const rawLegacy = window.sessionStorage.getItem(legacyAppliedKey(graphId));
    if (rawLegacy !== null) {
      const parsedLegacy = JSON.parse(rawLegacy) as unknown;
      if (
        typeof parsedLegacy === 'object' &&
        parsedLegacy !== null &&
        !Array.isArray(parsedLegacy)
      ) {
        for (const [id, value] of Object.entries(parsedLegacy as Record<string, unknown>)) {
          if (value === true && out[id] === undefined) out[id] = 'applied';
        }
      }
    }
  } catch {
    // Legacy state is best-effort; a malformed value must not break the panel.
  }
  return out;
}

export function saveProposalStatus(graphId: string | null, statuses: ProposalStatusMap): void {
  let synced = false;
  try {
    if (Object.keys(statuses).length === 0) {
      window.sessionStorage.removeItem(statusKey(graphId));
    } else {
      window.sessionStorage.setItem(statusKey(graphId), JSON.stringify(statuses));
    }
    synced = true;
  } catch {
    // Best-effort persistence; never break the workbench over storage.
  }
  if (!synced) return;
  try {
    // The merged state now lives in the new key; drop the legacy slice so a later reset or
    // dismissal cannot be overridden by stale `true` flags.
    window.sessionStorage.removeItem(legacyAppliedKey(graphId));
  } catch {
    // Ignore storage failures.
  }
}
