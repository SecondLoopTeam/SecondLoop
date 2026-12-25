import type {
  GraphMutation,
  InteractionAnswerV1,
  InteractionCardV1,
  InteractionCardView,
} from '@secondloop/core';
import type { UIMessage } from 'ai';
import type { InteractionCardDisplayStatus } from './interaction-cards/types.js';
import type { ProposalStatusMap } from './proposal-status.js';

/**
 * Shared, dependency-light bits for the workflow agent panel.
 *
 * Kept out of `WorkflowAgentPanelBody` so the light outer component (and its tests) can use
 * the message/persistence helpers and the prop types without pulling the AI SDK, zod or the
 * Markdown renderer into the first-load chunk.
 */

/** A loose shape for the parts `useChat` produces, so rendering does not fight the union. */
export interface AnyPart {
  type: string;
  text?: string;
  state?: string;
  input?: unknown;
  output?: unknown;
  toolCallId?: string;
  toolName?: string;
  errorText?: string;
}

/** The `propose_workflow_changes` tool's success/failure payload. */
export interface ProposeOutput {
  ok: boolean;
  summary?: string;
  mutations?: GraphMutation[];
  addedNodes?: string[];
  removedNodes?: string[];
  updatedNodes?: string[];
  addedEdges?: string[];
  removedEdges?: string[];
  conflicts?: string[];
  diagnostics?: Array<{ message?: string }>;
  issues?: string[];
  baseRevision?: number;
  error?: string;
}

/** The result of trying to apply a proposal directly. */
export interface ApplyProposalResult {
  ok: boolean;
  message?: string;
}

export interface WorkflowAgentPanelProps {
  activeGraphId: string | null;
  open: boolean;
  onOpen(): void;
  onClose(): void;
  /** Whether an agent credential exists; when false the panel points the operator at settings. */
  settingsReady: boolean;
  onOpenSettings(): void;
  /** The shell's preview machine is busy (a preview/apply is in flight). */
  busyCanvas: boolean;
  /** Whether a diff preview is already open, so auto-preview does not overwrite it. */
  hasOpenPreview: boolean;
  /** Hide the collapsed agent capsule while the run-data panel is expanded (Issue #23 P2). */
  suppressed?: boolean;
  /**
   * The canvas bottom dock element the collapsed capsule is portaled into, so it shares one
   * centred row with the run-data capsule and is measured against the visible canvas.
   */
  triggerPortalTarget?: HTMLElement | null;
  /** Shared proposal outcome map owned by the shell; an absent id is still actionable. */
  proposalStatus: ProposalStatusMap;
  /** The proposal whose diff preview is currently open on the canvas, if any. */
  openPreviewProposalId?: string | null;
  /** A fresh valid proposal arrived; older pending proposals are superseded. */
  onProposalArrived(proposalId: string, supersededIds: readonly string[]): void;
  /** Clear proposal outcomes for this graph when starting a new conversation. */
  onResetProposals(): void;
  /** Open the diff preview for a validated proposal. */
  onPreviewProposal(
    proposalId: string,
    mutations: GraphMutation[],
    summary: string,
    conflicts?: string[],
  ): void;
  /** Apply a validated proposal directly; resolves with whether the draft was written. */
  onApplyProposal(
    proposalId: string,
    mutations: GraphMutation[],
    baseRevision: number,
  ): Promise<ApplyProposalResult>;
  /**
   * A one-shot instruction to pre-fill the composer, used by the edge warning's
   * "交给助手修复". It seeds the input; the operator still presses Send.
   */
  seedInstruction?: string;
  /** Changes whenever a new seed arrives, so the same text can be re-applied. */
  seedNonce?: number;
}

export const EXAMPLES = [
  '把这条流水线改成先人工拍板再出终稿。',
  '封面改成暖色调，并在正文前加一段开场白。',
  '在这条链路的最后加一步合规校对。',
];

export const TOOL_LABELS: Record<string, string> = {
  inspect_workflow: '查看当前工作流',
  list_skills: '查询可用技能',
  propose_workflow_changes: '提交工作流修改方案',
  request_interaction_card: '等待你的选择',
};

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** Whether a tool-call id is present and usable (empty/whitespace strings are missing ids). */
export function hasToolCallId(value: string | undefined): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

export function toProposeOutput(value: unknown): ProposeOutput | null {
  return isRecord(value) && typeof value.ok === 'boolean'
    ? (value as unknown as ProposeOutput)
    : null;
}

/**
 * A non-2xx reply reaches `useChat` as the raw response body (the AI SDK sets the error
 * message to `response.text()`). Our control plane answers structured JSON, so unwrap its
 * `message` for the banner instead of showing the caller a blob of JSON.
 */
export function readableError(error: Error | undefined): string | null {
  if (error === undefined) return null;
  try {
    const parsed = JSON.parse(error.message) as unknown;
    if (isRecord(parsed) && typeof parsed.message === 'string') return parsed.message;
    if (isRecord(parsed) && typeof parsed.error === 'string') return parsed.error;
  } catch {
    // Not JSON — an upstream stream error string; show it as-is.
  }
  return error.message;
}

/** The tool-call ids of every past `propose_workflow_changes` call in a transcript. */
export function extractProposeToolIds(messages: readonly UIMessage[]): string[] {
  const ids: string[] = [];
  for (const message of messages) {
    const parts = message.parts as unknown as AnyPart[];
    for (const part of parts) {
      if (part.type === 'tool-propose_workflow_changes' && hasToolCallId(part.toolCallId)) {
        ids.push(part.toolCallId);
      }
    }
  }
  return ids;
}

/** The AI SDK part type for the `request_interaction_card` tool call. */
export const INTERACTION_CARD_TOOL_TYPE = 'tool-request_interaction_card';

/**
 * The tool output `request_interaction_card` produces (Spec §3.3).
 * Success: `{ ok:true, persisted:true, cardId, card, status:'pending' }`;
 * failure (weak model): `{ ok:false, ... }` — nothing to render as a card.
 */
export interface InteractionCardToolOutput {
  ok: boolean;
  persisted?: boolean;
  cardId?: string;
  card?: InteractionCardV1;
  status?: string;
  final?: boolean;
  message?: string;
}

export function toInteractionCardOutput(value: unknown): InteractionCardToolOutput | null {
  return isRecord(value) && typeof value.ok === 'boolean'
    ? (value as unknown as InteractionCardToolOutput)
    : null;
}

/**
 * Build the renderable `InteractionCardView` from a validated tool output.
 * The tool output only carries `card` + `cardId` (server fields are not model-produced);
 * the remaining view fields are filled with chat-scope defaults.
 */
export function interactionCardViewFromOutput(
  output: InteractionCardToolOutput,
  graphId: string | null,
): InteractionCardView | null {
  const card = output.card;
  // Only a validated, persisted card is renderable. A weak-model failure (`ok:false`) or a
  // non-persisted attempt (`persisted:false`) must not look like a real card.
  if (
    output.ok !== true ||
    output.persisted !== true ||
    card === undefined ||
    typeof output.cardId !== 'string'
  ) {
    return null;
  }
  return {
    id: output.cardId,
    graphId: graphId ?? '',
    scope: 'chat',
    kind: card.kind,
    version: card.version,
    status: 'pending',
    card,
    response: null,
    answerSummary: null,
    createdAt: 0,
    updatedAt: 0,
  };
}

export interface InteractionCardPartView {
  cardId: string;
  view: InteractionCardView;
}

/** Every renderable interaction card carried by the transcript's tool parts, in order. */
export function extractInteractionCardParts(
  messages: readonly UIMessage[],
  graphId: string | null,
): InteractionCardPartView[] {
  const out: InteractionCardPartView[] = [];
  for (const message of messages) {
    const parts = message.parts as unknown as AnyPart[];
    for (const part of parts) {
      if (part.type !== INTERACTION_CARD_TOOL_TYPE) continue;
      const output = toInteractionCardOutput(part.output);
      if (output === null) continue;
      const view = interactionCardViewFromOutput(output, graphId);
      if (view !== null) out.push({ cardId: view.id, view });
    }
  }
  return out;
}

/** The ids of every persisted interaction card in the transcript (dedupe restored cards). */
export function collectInteractionCardIds(messages: readonly UIMessage[]): Set<string> {
  const ids = new Set<string>();
  for (const message of messages) {
    const parts = message.parts as unknown as AnyPart[];
    for (const part of parts) {
      if (part.type !== INTERACTION_CARD_TOOL_TYPE) continue;
      const output = toInteractionCardOutput(part.output);
      if (output === null) continue;
      const view = interactionCardViewFromOutput(output, null);
      if (view !== null) ids.add(view.id);
    }
  }
  return ids;
}

/** The UI state we keep for a card across renders and (terminal states) across refreshes. */
export interface InteractionStateSnapshot {
  status: InteractionCardDisplayStatus;
  response?: InteractionAnswerV1 | null;
  answerSummary?: string | null;
}

const DISPLAY_STATUSES: readonly InteractionCardDisplayStatus[] = [
  'pending',
  'submitting',
  'answered',
  'applied',
  'skipped',
  'superseded',
  'expired',
];

export function toInteractionDisplayStatus(value: string): InteractionCardDisplayStatus {
  return DISPLAY_STATUSES.includes(value as InteractionCardDisplayStatus)
    ? (value as InteractionCardDisplayStatus)
    : 'pending';
}

function isLiveStatus(status: InteractionCardDisplayStatus): boolean {
  return status === 'pending' || status === 'submitting';
}

/** Map a server `InteractionCardView` to the local UI state snapshot. */
export function interactionStateFromCard(card: InteractionCardView): InteractionStateSnapshot {
  return {
    status: toInteractionDisplayStatus(card.status),
    ...(card.response !== undefined && card.response !== null ? { response: card.response } : {}),
    ...(typeof card.answerSummary === 'string' && card.answerSummary.trim() !== ''
      ? { answerSummary: card.answerSummary }
      : {}),
  };
}

/**
 * Merge freshly fetched DB card states into the local state map.
 *
 * A settled remote state always wins; a still-live remote state does not overwrite a local
 * terminal state (e.g. an optimistic `superseded` right after the operator sends free text).
 */
export function mergeRemoteInteractionStates(
  local: Record<string, InteractionStateSnapshot>,
  cards: readonly InteractionCardView[],
): Record<string, InteractionStateSnapshot> {
  if (cards.length === 0) return local;
  const next = { ...local };
  for (const card of cards) {
    const remote = interactionStateFromCard(card);
    const existing = next[card.id];
    if (isLiveStatus(remote.status) && existing !== undefined && !isLiveStatus(existing.status)) {
      continue;
    }
    next[card.id] = remote;
  }
  return next;
}

/** Overlay the local UI state onto the view rebuilt from tool output (DB/status consistency). */
export function applyInteractionState(
  view: InteractionCardView,
  state: InteractionStateSnapshot | null | undefined,
): InteractionCardView {
  if (state === null || state === undefined) return view;
  return {
    ...view,
    status: state.status,
    response: state.response ?? view.response ?? null,
    answerSummary: state.answerSummary ?? view.answerSummary ?? null,
  };
}

export type AgentStorageKind = 'chat' | 'interactions' | 'applied' | 'proposal-status';

/** One storage-key prefix for every agent-panel slice, so a graph switch and refresh agree. */
export function agentStorageKey(kind: AgentStorageKind, graphId: string | null): string {
  return `secondloop-agent-${kind}:${graphId ?? 'default'}`;
}

function chatKey(graphId: string | null): string {
  return agentStorageKey('chat', graphId);
}

function interactionsKey(graphId: string | null): string {
  return agentStorageKey('interactions', graphId);
}

/**
 * Load the persisted interaction-card UI states for a graph. Only settled states
 * (`answered`/`applied`/`skipped`/`superseded`/`expired`) are written; a refresh restores the
 * archived/skipped cards from the transcript instead of showing them as pending again.
 */
export function loadInteractionStates(
  graphId: string | null,
): Record<string, InteractionStateSnapshot> {
  try {
    const raw = window.sessionStorage.getItem(interactionsKey(graphId));
    if (raw === null) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!isRecord(parsed)) return {};
    const out: Record<string, InteractionStateSnapshot> = {};
    for (const [id, value] of Object.entries(parsed)) {
      if (!isRecord(value) || typeof value['status'] !== 'string') continue;
      const status = toInteractionDisplayStatus(value['status']);
      const response = value['response'];
      const answerSummary = value['answerSummary'];
      out[id] = {
        status,
        ...(typeof response === 'string' || isRecord(response) ? { response: response as InteractionAnswerV1 } : {}),
        ...(typeof answerSummary === 'string' ? { answerSummary } : {}),
      };
    }
    return out;
  } catch {
    return {};
  }
}

export function saveInteractionStates(
  graphId: string | null,
  states: Record<string, InteractionStateSnapshot>,
): void {
  try {
    // Live states (`pending`/`submitting`) are not persisted: a refresh should re-ask the
    // server, not resurrect a stale spinner; only settled outcomes carry forward.
    const persisted: Record<string, InteractionStateSnapshot> = {};
    for (const [id, state] of Object.entries(states)) {
      if (isLiveStatus(state.status)) continue;
      persisted[id] = {
        status: state.status,
        ...(state.response !== undefined && state.response !== null
          ? { response: state.response }
          : {}),
        ...(typeof state.answerSummary === 'string' && state.answerSummary.trim() !== ''
          ? { answerSummary: state.answerSummary }
          : {}),
      };
    }
    if (Object.keys(persisted).length === 0) {
      window.sessionStorage.removeItem(interactionsKey(graphId));
    } else {
      window.sessionStorage.setItem(interactionsKey(graphId), JSON.stringify(persisted));
    }
  } catch {
    // Best-effort persistence; never break the chat over storage.
  }
}

export function loadSession(graphId: string | null): UIMessage[] {
  try {
    const raw = window.sessionStorage.getItem(chatKey(graphId));
    if (raw === null) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as UIMessage[]) : [];
  } catch {
    return [];
  }
}

export function saveSession(graphId: string | null, messages: UIMessage[]): void {
  try {
    window.sessionStorage.setItem(chatKey(graphId), JSON.stringify(messages));
  } catch {
    // Storage can be full or disabled; losing persistence is not worth breaking the chat.
  }
}
