import type { GraphMutation } from '@secondloop/core';
import type { UIMessage } from 'ai';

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
  /** Open the diff preview for a validated proposal. */
  onPreviewProposal(mutations: GraphMutation[], summary: string, conflicts?: string[]): void;
  /** Apply a validated proposal directly; resolves with whether the draft was written. */
  onApplyProposal(mutations: GraphMutation[], baseRevision: number): Promise<ApplyProposalResult>;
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
};

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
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
      if (part.type === 'tool-propose_workflow_changes' && typeof part.toolCallId === 'string') {
        ids.push(part.toolCallId);
      }
    }
  }
  return ids;
}

function chatKey(graphId: string | null): string {
  return `secondloop-agent-chat:${graphId ?? 'default'}`;
}

function appliedKey(graphId: string | null): string {
  return `secondloop-agent-applied:${graphId ?? 'default'}`;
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

export function loadApplied(graphId: string | null): Record<string, boolean> {
  try {
    const raw = window.sessionStorage.getItem(appliedKey(graphId));
    if (raw === null) return {};
    const parsed = JSON.parse(raw) as unknown;
    return isRecord(parsed) ? (parsed as Record<string, boolean>) : {};
  } catch {
    return {};
  }
}

export function saveApplied(graphId: string | null, applied: Record<string, boolean>): void {
  try {
    window.sessionStorage.setItem(appliedKey(graphId), JSON.stringify(applied));
  } catch {
    // Best-effort persistence; a full store must not break the panel.
  }
}
