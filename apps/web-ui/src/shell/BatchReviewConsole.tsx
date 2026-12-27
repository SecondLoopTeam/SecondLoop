import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ArtifactPreviewResponse, MediaKind } from '@secondloop/core';
import type { NodeItemsResponse, ItemApprovalBody, RunNodeItem } from '../api.js';
import { getArtifactPreview } from '../api.js';
import { describeRunError } from '@secondloop/ui-canvas';
import { isTerminalRunStatus } from '../run-refresh.js';
import {
  ArtifactContentPanel,
  ReviewSurfaceShell,
} from './artifact-review/index.js';
import type { ArtifactContentModel } from './artifact-review/index.js';
import {
  BATCH_REVIEW_ESCAPE_SCOPE,
  isTopEscapeScope,
  pushEscapeScope,
} from './modal-escape-scope.js';

type PropsResponse = NodeItemsResponse | undefined;

/** Map a per-item preview `kind` (a loose server string) onto the shared `MediaKind`. */
function mediaOfKind(kind: string | undefined): MediaKind {
  switch (kind) {
    case 'image':
      return 'image';
    case 'video':
      return 'video';
    case 'audio':
      return 'audio';
    case 'json':
      return 'json';
    case 'markdown':
      return 'markdown';
    case 'bundle':
    case 'file':
      return 'bundle';
    default:
      return 'text';
  }
}
import {
  REVIEW_FILTERS,
  autoReleaseOf,
  failedItemKeys,
  filterLabel,
  filterReviewItems,
  isAwaitingApproval,
  itemDisplayState,
  itemMetaLine,
  itemPreviewText,
  itemStatusLabel,
  itemTitle,
  itemUiState,
  itemsOf,
  readyItemKeys,
  reviewAggregate,
  reviewFilterCounts,
} from '../lib/reviewItems.js';
import type { ReviewFilter } from '../lib/reviewItems.js';
import { Icon } from '../icons/Icon.js';

/**
 * The full-screen streaming batch review console & concurrency progress matrix (Issue #52
 * stage B, screen `5fbdf5b1553e4defa551ad8185aefb0a`).
 *
 * Left: item list with six filter states. Right: preview + light edit. Bottom: the streaming
 * action bar (adopt & release / reject & rerun / exclude / release all ready / auto-release).
 * The progress matrix slides in from the right for per-row status, duration, cost, preview,
 * single retry and one-click retry of only the failed items.
 *
 * Keyboard: ↑/↓ switch, Enter adopt & advance, R reject, Del exclude. Shortcuts stand down
 * while a text field has focus so typing never fires an approval.
 */

export interface BatchReviewConsoleProps {
  nodeId: string;
  nodeLabel: string;
  runId: string | null;
  response: NodeItemsResponse | undefined;
  /** The run id the response was fetched for; a mismatch means it is not the current run's list. */
  responseRunId?: string | null;
  loading?: boolean;
  error?: string | null;
  /** The selected run's status, so a retry that started a fresh child run reads as loading. */
  runStatus?: string | null;
  onClose(): void;
  onReload?(): void;
  onItemApproval(itemKey: string, body: ItemApprovalBody): Promise<void> | void;
  onBatchApproval(body: { action: 'adopt' | 'exclude'; itemKeys?: string[] }): Promise<void> | void;
  onSetAutoRelease(enabled: boolean): Promise<void> | void;
  onRetryFailed(itemKeys?: string[]): Promise<unknown> | void;
  onOpenAgent?(itemKey: string): void;
  /** Issue #159: historical run snapshots open the console read-only. */
  readOnly?: boolean;
  /** Whether the node is an approval point (controls whether auto-release is configurable). */
  approvalPoint?: boolean;
}

function stateToneClass(state: ReturnType<typeof itemUiState>): string {
  switch (state) {
    case 'approved':
      return 'bg-success-soft text-success-ink';
    case 'excluded':
      return 'bg-surface-sunken text-excluded-ink';
    case 'failed':
      return 'bg-danger-soft text-danger-ink';
    case 'takeover':
      return 'bg-warning-soft text-warning-ink';
    case 'running':
      return 'bg-accent-soft text-accent-ink';
    default:
      return 'bg-surface-sunken text-text-secondary';
  }
}

function StatePill(props: { item: RunNodeItem }) {
  const state = itemUiState(props.item);
  return (
    <span
      data-item-state={state}
      data-item-status={itemDisplayState(props.item)}
      className={`inline-flex items-center rounded-full px-1.5 py-0.5 font-label-sm text-label-sm ${stateToneClass(state)}`}
    >
      {itemStatusLabel(props.item)}
    </span>
  );
}

/** Extract a non-empty child run id from an `onRetryFailed` result (Issue #159 R1). */
function retryChildRunIdOf(result: unknown): string | null {
  if (typeof result !== 'object' || result === null) return null;
  const runId = (result as { runId?: unknown }).runId;
  return typeof runId === 'string' && runId.trim() !== '' ? runId.trim() : null;
}

function isInteractiveTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (
    target.closest(
      'button, a[href], input, textarea, select, [role="button"], [role="link"], [role="textbox"], [role="combobox"], [contenteditable="true"]',
    ) !== null
  ) {
    return true;
  }
  return target instanceof HTMLElement && target.isContentEditable;
}

export function BatchReviewConsole(props: BatchReviewConsoleProps) {
  const readOnly = props.readOnly === true;
  const responseMatchesRun =
    props.responseRunId === undefined ||
    props.responseRunId === null ||
    props.responseRunId === props.runId;
  const boundResponse = responseMatchesRun ? props.response : undefined;
  const [items, setItems] = useState<RunNodeItem[]>(() => itemsOf(boundResponse));
  const [autoRelease, setAutoRelease] = useState<boolean>(() => autoReleaseOf(boundResponse));
  const [filter, setFilter] = useState<ReviewFilter>('all');
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [editedContent, setEditedContent] = useState('');
  // Issue #167/#170: the full artifact preview (text + real media + metadata) fetched for the
  // selected item and cached by `itemKey + artifactId`, so switching back and forth does not
  // refetch. Its `text` is the完整正文 used by the truncated-locking guard; its `media` is the
  // authoritative kind, because the per-item preview collapses JSON/Markdown to `text`.
  const [previewByKey, setPreviewByKey] = useState<Record<string, ArtifactPreviewResponse>>({});
  // loading/error are tagged with the identity that produced them, so a late response for a
  // previously selected item can never leak a spinner or an error into the current item.
  const [fullTextStatus, setFullTextStatus] = useState<{
    identity: string;
    loading: boolean;
    error: string | null;
  }>({ identity: '', loading: false, error: null });
  const [fullTextRetryNonce, setFullTextRetryNonce] = useState(0);
  const fullTextRequestRef = useRef<{ identity: string; seq: number } | null>(null);
  const fullTextSeqRef = useRef(0);
  // In-flight fetches keyed by `itemKey + artifactId`, so a fast A → B → A switch reuses the
  // pending A request instead of firing a duplicate (Issue #167 P2). They resolve to the full
  // artifact preview so one request serves both the完整正文 and the media/metadata.
  const fullTextInFlightRef = useRef<Map<string, Promise<ArtifactPreviewResponse>>>(new Map());
  const [rejectOpen, setRejectOpen] = useState(false);
  const [instruction, setInstruction] = useState('');
  const [matrixOpen, setMatrixOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [pendingRetryKeys, setPendingRetryKeys] = useState<ReadonlySet<string>>(() => new Set());
  const hasPendingRetry = pendingRetryKeys.size > 0;
  const [actionError, setActionError] = useState<string | null>(null);
  /*
   * 「一键仅重试失败项」starts a fresh child run and the shell follows it, so for a moment the
   * selected run's item list is legitimately empty. Calling that 「还没有产出条目」 is wrong —
   * the work is queued — and it was the false-empty state the audit caught. The flag keeps
   * the loading copy up until the child run either writes items or settles.
   */
  const [retrying, setRetrying] = useState(false);
  const [retryChildRunId, setRetryChildRunId] = useState<string | null>(null);
  /** The response the retry was started against, so its own list cannot clear the state. */
  const retryResponseRef = useRef<PropsResponse>(undefined);
  const rejectInputRef = useRef<HTMLTextAreaElement | null>(null);
  const staleParentResponse =
    boundResponse !== undefined && boundResponse === retryResponseRef.current;
  // Once the shell follows the retry child run, the parent response object left in props is
  // not the child's data: hide it until the child's own response arrives (Issue #159 R2 P2-5).
  // A response bound to another run id is never displayed for the current run (Issue #159 R3 P2-4).
  const responseForDisplay =
    retryChildRunId !== null && props.runId === retryChildRunId && staleParentResponse
      ? undefined
      : boundResponse;

  // Sync from the server response whenever it changes; optimistic local updates are
  // overwritten by the fresh read after each action, which is the truth.
  useEffect(() => {
    setItems(itemsOf(responseForDisplay));
    setAutoRelease(autoReleaseOf(responseForDisplay));
  }, [responseForDisplay]);

  useEffect(() => {
    const release = pushEscapeScope(BATCH_REVIEW_ESCAPE_SCOPE);
    return release;
  }, []);

  useEffect(() => {
    if (!readOnly) return;
    setRejectOpen(false);
    setInstruction('');
  }, [readOnly]);

  const childResponse =
    retryChildRunId !== null &&
    props.runId === retryChildRunId &&
    !staleParentResponse
      ? boundResponse
      : undefined;
  const childItemCount = childResponse?.items.length ?? 0;
  useEffect(() => {
    if (!retrying) return;
    // Wait for the shell to follow the validated child run id; an unrelated refresh of the
    // old list must not clear the spinner (Issue #159 R1).
    if (retryChildRunId === null) return;
    if (props.runId !== retryChildRunId) return;
    // A response object captured before the retry belongs to the parent run. Even after the
    // selected run id flips to the child, that stale object must not be read as the child's
    // result (Issue #159 R2 P2-5).
    if (staleParentResponse) return;
    if (childItemCount > 0 || (props.error !== null && props.error !== undefined)) {
      setRetrying(false);
      return;
    }
    // Only an explicit terminal child status ends the spinner for an empty list. `null` means
    // the shell has not read the child run view yet and is not evidence of completion.
    if (props.loading !== true && isTerminalRunStatus(props.runStatus)) setRetrying(false);
  }, [
    retrying,
    retryChildRunId,
    props.runId,
    props.response,
    boundResponse,
    staleParentResponse,
    childItemCount,
    props.loading,
    props.error,
    props.runStatus,
  ]);

  const counts = useMemo(() => reviewFilterCounts(items), [items]);
  const visible = useMemo(() => filterReviewItems(items, filter), [items, filter]);
  const selected = useMemo(
    () => visible.find((item) => item.itemKey === selectedKey) ?? visible[0],
    [visible, selectedKey],
  );
  const selectedIndex = selected === undefined ? -1 : items.indexOf(selected);
  const aggregate = useMemo(
    () => reviewAggregate(items, responseForDisplay?.plannedTotal),
    [items, responseForDisplay?.plannedTotal],
  );
  const readyCount = useMemo(() => readyItemKeys(items).length, [items]);
  const failedCount = useMemo(() => failedItemKeys(items).length, [items]);
  const selectedApprovable = selected !== undefined && isAwaitingApproval(selected);

  // Issue #167: a truncated inline preview means the console must fetch the full body before
  // it can show or submit a complete original. Identity guards every late response.
  const selectedArtifactId = selected?.artifactId;
  const truncatedPreview = selected?.preview?.truncated === true;
  const artifactIdPresent =
    typeof selectedArtifactId === 'string' && selectedArtifactId !== '';
  // A truncated item with no artifact id can never be completed — fail closed.
  const missingArtifactId = truncatedPreview && !artifactIdPresent;
  const selectedTruncated = truncatedPreview && artifactIdPresent;
  const selectedFullKey =
    selected === undefined || !artifactIdPresent
      ? null
      : `${selected.itemKey}\u0000${selectedArtifactId}`;
  const selectedIdentity =
    selected === undefined
      ? null
      : `${props.runId ?? ''}\u0000${props.nodeId}\u0000${selected.itemKey}\u0000${String(selected.attempt)}\u0000${selectedArtifactId ?? ''}`;
  const selectedPreview = selectedFullKey === null ? undefined : previewByKey[selectedFullKey];
  const fullText = selectedPreview?.text;
  // loading/error only apply while the *current* identity matches the one that set them, so a
  // late response from a previously selected item can never paint over this one (Issue #170 P1-4).
  const fullTextStateMatches = fullTextStatus.identity === selectedIdentity;
  const fullTextError = fullTextStateMatches ? fullTextStatus.error : null;
  // Any empty fetched body for a truncated item is a failed fetch (truncation implies the real
  // body is longer than the preview), so it is always rejected — never treated as the whole.
  const fullTextEmpty =
    selectedTruncated && fullText !== undefined && fullText === '';
  const contentBlocked =
    truncatedPreview && (!artifactIdPresent || fullText === undefined || fullTextEmpty);
  const fullTextFailed =
    contentBlocked && !missingArtifactId && (fullTextError !== null || fullTextEmpty);
  const baselineText = truncatedPreview
    ? artifactIdPresent
      ? (fullText ?? '')
      : ''
    : (selected?.preview?.text ?? '');

  // The shared viewer is 100% of the right-hand body. The real media/kind comes from the full
  // artifact preview when we have it, because the per-item preview reports every text-like
  // artifact (JSON / Markdown / plain) as `text`. We also carry the metadata the shared bodies
  // need (URL album, file name / MIME / size for the PDF-vs-download decision).
  const contentMedia: MediaKind = selectedPreview?.media ?? mediaOfKind(selected?.preview?.kind);
  const contentIsTextLike =
    contentMedia === 'text' || contentMedia === 'markdown' || contentMedia === 'json';
  const contentText = contentIsTextLike
    ? truncatedPreview
      ? (artifactIdPresent ? (selectedPreview?.text ?? '') : '')
      : (selectedPreview?.text ?? selected?.preview?.text ?? '')
    : undefined;
  const contentUrl = selectedPreview?.url !== undefined && selectedPreview.url !== ''
    ? selectedPreview.url
    : selected?.preview?.url;
  const primaryMediaItem = selectedPreview?.items?.[0];
  const contentModel: ArtifactContentModel = {
    media: contentMedia,
    aiOriginal: null,
    ...(contentText === undefined ? {} : { text: contentText }),
    ...(contentMedia !== 'json' || selectedPreview?.json === undefined
      ? {}
      : { json: selectedPreview.json }),
    ...(contentUrl === undefined || contentUrl === '' ? {} : { url: contentUrl }),
    ...(selectedPreview?.mediaUrls === undefined ? {} : { mediaUrls: selectedPreview.mediaUrls }),
    ...(selectedPreview?.items === undefined ? {} : { items: selectedPreview.items }),
    ...(selectedPreview?.sizeBytes === undefined ? {} : { sizeBytes: selectedPreview.sizeBytes }),
    ...(primaryMediaItem?.name === undefined ? {} : { fileName: primaryMediaItem.name }),
    ...(primaryMediaItem?.mimeType === undefined ? {} : { mimeType: primaryMediaItem.mimeType }),
  };

  // Issue #167: any truncated item whose full body is not already loaded must never be
  // released in bulk — that would adopt a clipped snippet as if it were the whole original.
  const batchBlockedKeys = useMemo(() => {
    const blocked = new Set<string>();
    for (const item of items) {
      if (item.preview?.truncated !== true) continue;
      const key = item.artifactId ? `${item.itemKey}\u0000${item.artifactId}` : null;
      const loaded = key === null ? undefined : previewByKey[key]?.text;
      if (loaded === undefined || loaded === '') blocked.add(item.itemKey);
      else if (selected?.itemKey === item.itemKey && contentBlocked) blocked.add(item.itemKey);
    }
    return blocked;
  }, [items, previewByKey, selected?.itemKey, contentBlocked]);
  const releasableReadyCount = useMemo(
    () => readyItemKeys(items).filter((key) => !batchBlockedKeys.has(key)).length,
    [items, batchBlockedKeys],
  );

  // Fetch the full artifact preview (body + real media + metadata) for the selected item,
  // caching by itemKey + artifactId. A late response from a previous selection is dropped via
  // the identity/seq guard, and every identity switch — including switching to a non-truncated
  // or already-cached item — invalidates the old request first, so its error/loading can never
  // leak into the new selection (Issue #167 / #170 P1-4). In-flight requests are shared by key
  // so a fast A → B → A switch does not refetch A, and one request serves body + metadata.
  useEffect(() => {
    if (selected === undefined || selectedFullKey === null || !artifactIdPresent) {
      // No fetchable artifact: drop any stale request and clear this identity's status.
      fullTextRequestRef.current = null;
      setFullTextStatus({ identity: selectedIdentity ?? '', loading: false, error: null });
      return;
    }
    const key = selectedFullKey;
    const identity = selectedIdentity ?? '';
    const cached = previewByKey[key];
    if (cached !== undefined) {
      // Already loaded: invalidate any older in-flight request and settle the status.
      fullTextRequestRef.current = null;
      setFullTextStatus({
        identity,
        loading: false,
        error:
          truncatedPreview && (cached.text === undefined || cached.text === '')
            ? '返回的完整正文为空'
            : null,
      });
      return;
    }
    // Invalidate the previous request *before* switching: a late A response can no longer match
    // this new identity, which is the fix for the non-truncated / cached early-return leak.
    const seq = (fullTextSeqRef.current += 1);
    fullTextRequestRef.current = { identity, seq };
    const activeMatches = (): boolean => {
      const active = fullTextRequestRef.current;
      return active !== null && active.seq === seq && active.identity === identity;
    };
    // Only a truncated item gates the editor / submit while its完整正文 is in flight.
    if (truncatedPreview) setFullTextStatus({ identity, loading: true, error: null });
    let promise = fullTextInFlightRef.current.get(key);
    if (promise === undefined) {
      const created = getArtifactPreview(selectedArtifactId as string);
      fullTextInFlightRef.current.set(key, created);
      void created
        .catch(() => undefined)
        .finally(() => {
          if (fullTextInFlightRef.current.get(key) === created) {
            fullTextInFlightRef.current.delete(key);
          }
        });
      promise = created;
    }
    void promise
      .then((preview) => {
        // R2 P1-1: never cache an empty/missing body for a truncated item. If we did, the retry
        // would hit the bad cache (the cached branch returns early) and never refetch, so
        // 「重试加载全文」 would be permanently dead. Only cache once we know the body is valid.
        const invalidTruncatedBody =
          truncatedPreview && (preview.text === undefined || preview.text === '');
        setPreviewByKey((current) => {
          if (!invalidTruncatedBody) {
            return current[key] === undefined ? { ...current, [key]: preview } : current;
          }
          if (current[key] === undefined) return current;
          const next = { ...current };
          delete next[key];
          return next;
        });
        if (!activeMatches()) return;
        if (invalidTruncatedBody) {
          // A truncated item's real body is by definition non-empty; reject an empty fetch and
          // stay blocked so a clipped snippet is never submitted as the whole original.
          setFullTextStatus({ identity, loading: false, error: '返回的完整正文为空' });
          return;
        }
        setFullTextStatus({ identity, loading: false, error: null });
      })
      .catch((cause) => {
        if (!activeMatches()) return;
        // A non-truncated item still has its inline preview text, so a metadata-only failure
        // never blocks it; only a truncated body's integrity depends on this request.
        if (truncatedPreview) {
          setFullTextStatus({
            identity,
            loading: false,
            error: cause instanceof Error ? cause.message : String(cause),
          });
        }
      });
    // fullTextRetryNonce forces a refetch from the retry button.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    selectedIdentity,
    selectedArtifactId,
    artifactIdPresent,
    truncatedPreview,
    selectedFullKey,
    fullTextRetryNonce,
  ]);

  const retryFullText = useCallback(() => {
    const key = selectedFullKey;
    if (key !== null) {
      // R2 P1-1: evict any invalid/old cache for this key and its in-flight promise so the
      // retry genuinely calls getArtifactPreview again instead of returning the bad cache.
      setPreviewByKey((current) => {
        if (current[key] === undefined) return current;
        const next = { ...current };
        delete next[key];
        return next;
      });
      fullTextInFlightRef.current.delete(key);
    }
    setFullTextStatus((current) => ({ ...current, error: null }));
    setFullTextRetryNonce((value) => value + 1);
  }, [selectedFullKey]);

  // Reset the per-item reject box and instruction whenever the selected item changes.
  useEffect(() => {
    setRejectOpen(false);
    setInstruction('');
  }, [selectedIdentity]);
  // R2 P1-2: seed the edit baseline only on identity change, or when a *blocked* truncated item's
  // full body first lands. A late metadata arrival for a non-truncated item must never overwrite
  // the operator's draft — otherwise the panel keeps the dirty draft while `editedContent` is
  // reset to the inline original, and adopt would silently send `adopt` and drop the edit.
  const editSeedRef = useRef<{ identity: string | null; seeded: boolean }>({
    identity: null,
    seeded: false,
  });
  useEffect(() => {
    if (selected === undefined) {
      editSeedRef.current = { identity: null, seeded: false };
      setEditedContent('');
      return;
    }
    const identity = selectedIdentity ?? '';
    // A truncated item is only ready to seed once its full body has landed (or it has no artifact
    // id, where an empty editor is the intended fail-closed baseline).
    const ready = !truncatedPreview || !artifactIdPresent || fullText !== undefined;
    const initial = truncatedPreview
      ? artifactIdPresent
        ? (fullText ?? '')
        : ''
      : (selected.preview?.text ?? '');
    const previous = editSeedRef.current;
    if (previous.identity !== identity) {
      editSeedRef.current = { identity, seeded: ready };
      setEditedContent(ready ? initial : '');
      return;
    }
    // Same identity: seed exactly once, when a previously-blocked truncated body first lands.
    if (ready && !previous.seeded) {
      editSeedRef.current = { identity, seeded: true };
      setEditedContent(initial);
    }
  }, [selectedIdentity, truncatedPreview, artifactIdPresent, fullText]);

  const patchItem = useCallback((itemKey: string, patch: Partial<RunNodeItem>) => {
    setItems((current) =>
      current.map((item) => (item.itemKey === itemKey ? { ...item, ...patch } : item)),
    );
  }, []);

  const advanceFrom = useCallback(
    (itemKey: string) => {
      const list = filterReviewItems(items, filter);
      const index = list.findIndex((item) => item.itemKey === itemKey);
      const next = list[index + 1] ?? list[index - 1] ?? list.find((item) => item.itemKey !== itemKey);
      setSelectedKey(next?.itemKey ?? null);
    },
    [items, filter],
  );

  const report = useCallback((cause: unknown) => {
    const raw = cause instanceof Error ? cause.message : String(cause);
    setActionError(describeRunError(raw));
  }, []);

  const adoptCurrent = useCallback(async () => {
    if (
      readOnly ||
      selected === undefined ||
      !isAwaitingApproval(selected) ||
      busy ||
      hasPendingRetry ||
      contentBlocked
    ) {
      return;
    }
    const original = baselineText;
    const edited = editedContent !== original && editedContent.trim() !== '';
    const body: ItemApprovalBody = edited
      ? { action: 'adjust', editedContent }
      : { action: 'adopt' };
    patchItem(selected.itemKey, { state: 'approved' });
    const key = selected.itemKey;
    setBusy(true);
    setActionError(null);
    try {
      await props.onItemApproval(key, body);
      advanceFrom(key);
    } catch (cause) {
      patchItem(key, { state: selected.state });
      report(cause);
    } finally {
      setBusy(false);
    }
  }, [
    readOnly,
    selected,
    editedContent,
    baselineText,
    contentBlocked,
    busy,
    hasPendingRetry,
    patchItem,
    props,
    advanceFrom,
    report,
  ]);

  const excludeCurrent = useCallback(async () => {
    if (readOnly || selected === undefined || !isAwaitingApproval(selected) || busy || hasPendingRetry) return;
    const key = selected.itemKey;
    const previous = selected.state;
    patchItem(key, { state: 'excluded' });
    setBusy(true);
    setActionError(null);
    try {
      await props.onItemApproval(key, { action: 'exclude' });
      advanceFrom(key);
    } catch (cause) {
      patchItem(key, { state: previous });
      report(cause);
    } finally {
      setBusy(false);
    }
  }, [readOnly, selected, busy, hasPendingRetry, patchItem, props, advanceFrom, report]);

  const submitReject = useCallback(async () => {
    if (readOnly || selected === undefined || !isAwaitingApproval(selected) || busy || hasPendingRetry) return;
    const key = selected.itemKey;
    const previous = selected.state;
    // The server persists a rejected item as `rejected` (shown as 已跳过), never `failed`.
    // Marking it failed optimistically would make it look retryable while the approval request
    // is still in flight (Issue #159 R2 P1-3).
    setBusy(true);
    setActionError(null);
    patchItem(key, { state: 'rejected' });
    try {
      await props.onItemApproval(key, {
        action: 'reject',
        ...(instruction.trim() === '' ? {} : { instruction: instruction.trim() }),
      });
      setRejectOpen(false);
      setInstruction('');
      advanceFrom(key);
    } catch (cause) {
      patchItem(key, { state: previous });
      report(cause);
    } finally {
      setBusy(false);
    }
  }, [readOnly, selected, busy, hasPendingRetry, patchItem, instruction, props, advanceFrom, report]);

  const openReject = useCallback(() => {
    if (readOnly || selected === undefined || !isAwaitingApproval(selected) || busy || hasPendingRetry) return;
    setRejectOpen(true);
    // Focus after the textarea mounts.
    setTimeout(() => rejectInputRef.current?.focus(), 0);
  }, [readOnly, selected, busy, hasPendingRetry]);

  const retryOne = useCallback(
    async (itemKey: string) => {
      const target = items.find((item) => item.itemKey === itemKey);
      if (
        readOnly ||
        busy ||
        retrying ||
        pendingRetryKeys.has(itemKey) ||
        target === undefined ||
        itemUiState(target) !== 'failed'
      ) {
        return;
      }
      const previous = target.state;
      // Lock this row while its retry request is in flight (double-click protection) without
      // blocking a different failed row — Issue #133 relies on two rows retrying concurrently.
      setPendingRetryKeys((current) => new Set(current).add(itemKey));
      patchItem(itemKey, { state: 'running' });
      setActionError(null);
      try {
        const result = await props.onRetryFailed([itemKey]);
        // A null result (e.g. read-only guard raced) must not leave the row optimistically
        // stuck on 运行中; roll it back to its previous state (Issue #159 R1).
        if (retryChildRunIdOf(result) === null) patchItem(itemKey, { state: previous });
      } catch (cause) {
        patchItem(itemKey, { state: previous });
        report(cause);
      } finally {
        setPendingRetryKeys((current) => {
          const next = new Set(current);
          next.delete(itemKey);
          return next;
        });
      }
    },
    [readOnly, busy, retrying, pendingRetryKeys, items, patchItem, props, report],
  );

  const retryFailed = useCallback(async () => {
    const keys = failedItemKeys(items);
    if (readOnly || busy || hasPendingRetry || retrying || keys.length === 0) return;
    setActionError(null);
    retryResponseRef.current = boundResponse;
    setRetryChildRunId(null);
    setRetrying(true);
    try {
      const result = await props.onRetryFailed(keys);
      const childRunId = retryChildRunIdOf(result);
      if (childRunId === null) {
        setRetrying(false);
        setRetryChildRunId(null);
        return;
      }
      setRetryChildRunId(childRunId);
    } catch (cause) {
      setRetrying(false);
      setRetryChildRunId(null);
      report(cause);
    }
  }, [readOnly, busy, hasPendingRetry, retrying, items, props, report, boundResponse]);

  const releaseAllReady = useCallback(async () => {
    if (readOnly || busy || hasPendingRetry) return;
    // Never bulk-adopt a truncated item whose full body is not loaded (Issue #167): skip it so a
    // clipped snippet is never released as the whole original.
    const keys = readyItemKeys(items).filter((key) => !batchBlockedKeys.has(key));
    if (keys.length === 0) return;
    setItems((current) =>
      current.map((item) => (keys.includes(item.itemKey) ? { ...item, state: 'approved' } : item)),
    );
    setActionError(null);
    try {
      await props.onBatchApproval({ action: 'adopt', itemKeys: keys });
    } catch (cause) {
      report(cause);
    }
  }, [readOnly, busy, hasPendingRetry, items, batchBlockedKeys, props, report]);

  const toggleAutoRelease = useCallback(
    async (enabled: boolean) => {
      if (readOnly || busy || hasPendingRetry) return;
      setAutoRelease(enabled);
      setActionError(null);
      try {
        await props.onSetAutoRelease(enabled);
      } catch (cause) {
        setAutoRelease(!enabled);
        report(cause);
      }
    },
    [readOnly, busy, hasPendingRetry, props, report],
  );

  const moveSelection = useCallback(
    (delta: number) => {
      if (visible.length === 0) return;
      const current = selected === undefined ? 0 : visible.indexOf(selected);
      const nextIndex = Math.min(visible.length - 1, Math.max(0, current + delta));
      const next = visible[nextIndex];
      if (next !== undefined) setSelectedKey(next.itemKey);
    },
    [visible, selected],
  );

  // Issue #170 P1-3 / R2 P1-4: a backdrop (mask) click closes the console — but never silently
  // discards an inner layer. The matrix drawer / reject box close first; an in-flight save is
  // ignored; and a focused inline editor is left alone so a stray mask click cannot lose a draft.
  // `preBlurActiveElement` is captured by ReviewSurfaceShell at pointerdown/mousedown, before a
  // real mouse press blurs the editor, so this guard works for genuine clicks too (not only
  // synthetic click-only events where the editor is still focused).
  const handleBackdropClick = useCallback(
    (preBlurActiveElement: Element | null) => {
      if (busy) return;
      if (rejectOpen) {
        setRejectOpen(false);
        return;
      }
      if (matrixOpen) {
        setMatrixOpen(false);
        return;
      }
      const active =
        preBlurActiveElement ?? (typeof document === 'undefined' ? null : document.activeElement);
      if (
        active instanceof HTMLElement &&
        (active.tagName === 'TEXTAREA' || active.tagName === 'INPUT' || active.isContentEditable)
      ) {
        return;
      }
      props.onClose();
    },
    [busy, rejectOpen, matrixOpen, props],
  );

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      // Escape is the topmost modal affordance: it must close the reject box even while the
      // correction textarea has focus, and only the top scope may close the console.
      if (event.key === 'Escape') {
        if (!isTopEscapeScope(BATCH_REVIEW_ESCAPE_SCOPE)) return;
        event.preventDefault();
        if (rejectOpen) {
          setRejectOpen(false);
          return;
        }
        if (matrixOpen) {
          setMatrixOpen(false);
          return;
        }
        // Inline editing owns Escape before the console can close: blur the focused field so an
        // Escape mid-rewrite exits the inner editor instead of tearing the whole surface down.
        const target = event.target;
        if (
          target instanceof HTMLElement &&
          (target.tagName === 'TEXTAREA' || target.tagName === 'INPUT' || target.isContentEditable)
        ) {
          target.blur();
          return;
        }
        props.onClose();
        return;
      }
      if (event.defaultPrevented) return;
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
      if (!isTopEscapeScope(BATCH_REVIEW_ESCAPE_SCOPE)) return;
      if (isInteractiveTarget(event.target)) return;
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        moveSelection(1);
      } else if (event.key === 'ArrowUp') {
        event.preventDefault();
        moveSelection(-1);
      } else if (!readOnly && !contentBlocked && event.key === 'Enter') {
        event.preventDefault();
        void adoptCurrent();
      } else if (!readOnly && (event.key === 'r' || event.key === 'R')) {
        event.preventDefault();
        openReject();
      } else if (!readOnly && event.key === 'Delete') {
        event.preventDefault();
        void excludeCurrent();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [readOnly, contentBlocked, moveSelection, adoptCurrent, openReject, excludeCurrent, matrixOpen, rejectOpen, props]);

  return (
    <ReviewSurfaceShell
      icon="fact_check"
      title={`${props.nodeLabel} · 批量审校`}
      badges={
        <span
          data-review-aggregate="true"
          className="truncate font-label-sm text-label-sm text-text-secondary"
        >
          {aggregate.text}
        </span>
      }
      headerActions={
        <div className="flex flex-wrap items-center justify-end gap-1.5">
          <button
            type="button"
            data-open-agent="true"
            disabled={selected === undefined || props.onOpenAgent === undefined}
            onClick={() => {
              if (selected !== undefined) props.onOpenAgent?.(selected.itemKey);
            }}
            className="flex h-7 items-center gap-1 rounded-lg border border-border bg-surface px-2.5 font-label-sm text-label-sm text-text-primary hover:bg-surface-sunken disabled:opacity-50"
          >
            <Icon name="smart_toy" size={14} />
            查看此条 Agent 实时过程 / 网页接管
          </button>
          {failedCount > 0 ? (
            <button
              type="button"
              data-retry-failed="true"
              onClick={() => void retryFailed()}
              disabled={readOnly || retrying || busy || hasPendingRetry}
              className="flex h-7 items-center gap-1 rounded-lg border border-border bg-surface px-2.5 font-label-sm text-label-sm text-text-primary hover:bg-surface-sunken disabled:opacity-50"
            >
              <Icon name="refresh" size={14} />
              {retrying ? '正在重试失败项…' : `一键仅重试失败的 ${String(failedCount)} 条`}
            </button>
          ) : null}
          <button
            type="button"
            data-toggle-matrix="true"
            aria-pressed={matrixOpen}
            onClick={() => setMatrixOpen((open) => !open)}
            className="flex h-7 items-center gap-1 rounded-lg border border-border bg-surface px-2.5 font-label-sm text-label-sm text-text-primary hover:bg-surface-sunken"
          >
            <Icon name="view_agenda" size={14} />
            进度矩阵
          </button>
        </div>
      }
      dirty={false}
      onRequestClose={props.onClose}
      onBackdropClick={handleBackdropClick}
      variant="wide-centered"
      ariaLabel="批量审校台"
      footer={
        <footer className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border bg-surface px-space-lg py-2">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-release-all-ready="true"
              disabled={readOnly || releasableReadyCount === 0 || busy || hasPendingRetry}
              onClick={() => void releaseAllReady()}
              className="flex h-7 items-center gap-1 rounded-lg border border-border bg-surface px-2.5 font-label-sm text-label-sm text-text-primary hover:bg-surface-sunken disabled:cursor-not-allowed disabled:opacity-50"
            >
              放行当前全部已就绪项（{releasableReadyCount} 条）
            </button>
            {readyCount - releasableReadyCount > 0 ? (
              <span
                data-batch-blocked-note="true"
                className="font-label-sm text-label-sm text-warning-ink"
              >
                {readyCount - releasableReadyCount} 条截断正文未加载，已跳过批量放行
              </span>
            ) : null}
            {(props.approvalPoint ?? !autoRelease) ? (
              <label
                className={`inline-flex select-none items-center gap-1.5 font-label-sm text-label-sm text-text-secondary ${
                  readOnly ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'
                }`}
              >
                <input
                  type="checkbox"
                  data-auto-release-toggle="true"
                  aria-label="本节点后续新产出自动放行"
                  checked={autoRelease}
                  disabled={readOnly || busy || hasPendingRetry}
                  onChange={(event) => {
                    if (readOnly || busy || hasPendingRetry) return;
                    void toggleAutoRelease(event.target.checked);
                  }}
                  className="h-3.5 w-3.5"
                />
                <span>本节点后续新产出自动放行</span>
              </label>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="hidden font-label-sm text-label-sm text-text-muted lg:inline">
              {readOnly ? '只读查看' : '↑/↓ 切换 · Enter 放行并切下一条'}
            </span>
            <button
              type="button"
              data-exclude-item="true"
              disabled={readOnly || !selectedApprovable || busy || hasPendingRetry}
              onClick={() => void excludeCurrent()}
              className="flex h-7 items-center gap-1 rounded-lg border border-border bg-surface px-2.5 font-label-sm text-label-sm text-danger-ink hover:bg-danger-soft/40 disabled:opacity-50"
            >
              剔除此条 (Del)
            </button>
            <button
              type="button"
              data-reject-item="true"
              disabled={readOnly || !selectedApprovable || busy || hasPendingRetry}
              onClick={openReject}
              className="flex h-7 items-center gap-1 rounded-lg border border-border bg-surface px-2.5 font-label-sm text-label-sm text-text-primary hover:bg-surface-sunken disabled:opacity-50"
            >
              驳回重跑此条 (R)
            </button>
            <button
              type="button"
              data-adjust-release="true"
              disabled={
                readOnly ||
                !selectedApprovable ||
                busy ||
                hasPendingRetry ||
                contentBlocked ||
                editedContent === baselineText
              }
              onClick={() => void adoptCurrent()}
              className="flex h-7 items-center gap-1 rounded-lg border border-border bg-surface px-2.5 font-label-sm text-label-sm text-text-primary hover:bg-surface-sunken disabled:cursor-not-allowed disabled:opacity-50"
            >
              单条微调放行
            </button>
            <button
              type="button"
              data-adopt-item="true"
              disabled={readOnly || !selectedApprovable || busy || hasPendingRetry || contentBlocked}
              onClick={() => void adoptCurrent()}
              className="flex h-7 items-center gap-1 rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white hover:bg-accent-solid-hover disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Icon name="check" size={14} />
              采纳并放行 (Enter)
            </button>
          </div>
        </footer>
      }
    >
      <div
        data-batch-review-console="true"
        data-node-id={props.nodeId}
        data-review-readonly={readOnly ? 'true' : 'false'}
        className="flex min-h-0 w-full flex-1 flex-col bg-surface text-text-primary"
      >
        {props.error !== null && props.error !== undefined ? (
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-danger/30 bg-danger-soft/40 px-space-lg py-1.5 font-body-sm text-body-sm text-danger-ink">
            <span className="min-w-0 break-words">条目读取失败：{describeRunError(props.error)}</span>
            <button type="button" onClick={() => props.onReload?.()} className="shrink-0 underline">
              重试
            </button>
          </div>
        ) : null}
        {actionError === null ? null : (
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-danger/30 bg-danger-soft/40 px-space-lg py-1.5 font-body-sm text-body-sm text-danger-ink">
            <span className="min-w-0 break-words">操作失败：{actionError}</span>
            <button type="button" onClick={() => setActionError(null)} className="shrink-0 underline">
              关闭
            </button>
          </div>
        )}

        <div className="flex min-h-0 flex-1">
          {/* Left: item list + filters */}
          <aside className="flex w-[300px] shrink-0 flex-col border-r border-border bg-surface-sunken/40">
            <div
              data-review-filters="true"
              className="flex shrink-0 flex-wrap items-center gap-1 border-b border-border px-2 py-1.5"
            >
              {REVIEW_FILTERS.map((def) => {
                const active = filter === def.id;
                return (
                  <button
                    key={def.id}
                    type="button"
                    data-review-filter={def.id}
                    aria-pressed={active}
                    onClick={() => setFilter(def.id)}
                    className={`h-6 rounded-full px-1.5 font-label-sm text-label-sm transition-colors ${
                      active
                        ? 'bg-selected-bg font-semibold text-selected-ink'
                        : 'text-text-secondary hover:text-text-primary'
                    }`}
                  >
                    {filterLabel(def, counts[def.id])}
                  </button>
                );
              })}
            </div>
            <ul className="min-h-0 flex-1 overflow-y-auto p-1.5" data-review-item-list="true">
              {props.loading === true && items.length === 0 ? (
                <li className="px-2 py-3 font-body-sm text-body-sm text-text-muted">
                  正在读取条目清单…
                </li>
              ) : retrying && items.length === 0 ? (
                <li
                  data-review-retrying="true"
                  className="flex items-center gap-1.5 px-2 py-3 font-body-sm text-body-sm text-accent-ink"
                >
                  <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-accent" />
                  正在重试失败项…
                </li>
              ) : visible.length === 0 ? (
                <li
                  data-review-empty="true"
                  className="px-2 py-3 font-body-sm text-body-sm text-text-muted"
                >
                  {items.length === 0 ? '这个节点还没有产出条目。' : '这个筛选下没有条目。'}
                </li>
              ) : (
                visible.map((item) => {
                  const state = itemUiState(item);
                  const index = items.indexOf(item);
                  const active = selected?.itemKey === item.itemKey;
                  const meta = itemMetaLine(item);
                  return (
                    <li key={item.itemKey}>
                      {/*
                       * A row is a selectable surface, not a button: it contains its own retry
                       * button, and a <button> inside a <button> is invalid HTML that React
                       * reports as a hydration error on every open. `role="button"` with the
                       * two keys a button answers keeps the row fully keyboard-operable.
                       */}
                      <div
                        role="button"
                        tabIndex={0}
                        data-review-row={item.itemKey}
                        data-row-state={state}
                        aria-current={active ? 'true' : undefined}
                        onClick={() => setSelectedKey(item.itemKey)}
                        onKeyDown={(event) => {
                          if (event.target !== event.currentTarget) return;
                          if (event.key !== 'Enter' && event.key !== ' ') return;
                          event.preventDefault();
                          setSelectedKey(item.itemKey);
                        }}
                        className={`flex w-full cursor-pointer items-start gap-2 rounded-lg px-2 py-1.5 text-left transition-colors ${
                          active ? 'bg-selected-bg' : 'hover:bg-surface-sunken'
                        }`}
                      >
                        <span
                          className={`mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full font-mono-sm text-mono-sm ${
                            active ? 'bg-surface text-selected-ink' : 'bg-surface text-text-secondary'
                          }`}
                        >
                          {index + 1}
                        </span>
                        <span className="min-w-0 flex-1">
                          <span
                            className={`block truncate font-label-md text-label-md ${
                              state === 'excluded'
                                ? 'text-excluded-ink line-through'
                                : 'text-text-primary'
                            }`}
                            title={itemTitle(item, index)}
                          >
                            {itemTitle(item, index)}
                          </span>
                          <span className="mt-0.5 flex items-center gap-1.5">
                            {meta === '' ? null : (
                              <span className="font-mono-sm text-[10px] leading-tight text-text-secondary">
                                {meta}
                              </span>
                            )}
                            {state === 'failed' ? (
                              <button
                                type="button"
                                data-row-retry={item.itemKey}
                                title="单条重试"
                                disabled={
                                  readOnly ||
                                  busy ||
                                  retrying ||
                                  pendingRetryKeys.has(item.itemKey)
                                }
                                onClick={(event) => {
                                  event.stopPropagation();
                                  if (
                                    readOnly ||
                                    busy ||
                                    retrying ||
                                    pendingRetryKeys.has(item.itemKey)
                                  ) {
                                    return;
                                  }
                                  void retryOne(item.itemKey);
                                }}
                                className="inline-flex h-4 w-4 items-center justify-center rounded text-danger-ink hover:bg-danger-soft disabled:opacity-40"
                              >
                                <Icon name="refresh" size={11} />
                              </button>
                            ) : null}
                          </span>
                        </span>
                        <StatePill item={item} />
                      </div>
                    </li>
                  );
                })
              )}
            </ul>
          </aside>

          {/* Right: the shared artifact body + light edit */}
          <section className="flex min-w-0 flex-1 flex-col bg-surface">
            {selected === undefined ? (
              <div className="flex flex-1 items-center justify-center px-space-xl text-center font-body-sm text-body-sm text-text-muted">
                选择左侧任意条目查看预览
              </div>
            ) : (
              <>
                <div className="flex shrink-0 items-center gap-2 border-b border-border px-space-lg py-2">
                  <span className="min-w-0 truncate font-title-md text-title-md text-text-primary">
                    #{selectedIndex >= 0 ? selectedIndex + 1 : 1} {itemTitle(selected, selectedIndex)}
                  </span>
                  <StatePill item={selected} />
                  {selected.preview?.url === undefined || selected.preview.url === '' ? null : (
                    <a
                      href={selected.preview.url}
                      target="_blank"
                      rel="noreferrer"
                      className="min-w-0 truncate font-mono-sm text-mono-sm text-accent-ink hover:underline"
                    >
                      {selected.preview.url}
                    </a>
                  )}
                  <span className="ml-auto flex shrink-0 items-center gap-2 font-label-sm text-label-sm text-text-secondary">
                    {selected.durationMs === undefined ? null : (
                      <span>耗时 {(selected.durationMs / 1000).toFixed(1)}s</span>
                    )}
                  </span>
                </div>

                <div className="flex min-h-0 flex-1 flex-col gap-space-sm px-space-lg py-space-md">
                  {contentBlocked ? (
                    missingArtifactId ? (
                      <div
                        data-review-fulltext-blocked="true"
                        className="shrink-0 rounded-lg border border-warning/40 bg-warning-soft/40 px-2.5 py-2 font-body-sm text-body-sm text-warning-ink"
                      >
                        无法加载完整原文（缺少产物 ID），已锁定编辑与放行以防残缺覆盖
                      </div>
                    ) : fullTextFailed ? (
                      <div
                        data-review-fulltext-error="true"
                        className="flex shrink-0 items-center justify-between gap-2 rounded-lg border border-danger/30 bg-danger-soft/40 px-2.5 py-2 font-body-sm text-body-sm text-danger-ink"
                      >
                        <span className="min-w-0 break-words">
                          完整正文加载失败：{describeRunError(fullTextError ?? '返回的完整正文为空')}
                        </span>
                        <button
                          type="button"
                          data-review-fulltext-retry="true"
                          onClick={retryFullText}
                          className="shrink-0 underline"
                        >
                          重试加载全文
                        </button>
                      </div>
                    ) : (
                      <p
                        data-review-fulltext-loading="true"
                        className="flex shrink-0 items-center gap-1.5 rounded-lg border border-accent/30 bg-accent-soft/40 px-2.5 py-2 font-body-sm text-body-sm text-accent-ink"
                      >
                        <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-accent" />
                        正在加载完整正文…
                      </p>
                    )
                  ) : (
                    // P2-1: while a truncated body loads / fails we render only the banner, so
                    // the shared panel never shows an empty body or a spurious JSON parse error;
                    // on failure there is exactly one clear error + retry, never a parent/panel
                    // double render.
                    <div className="flex min-h-0 flex-1 flex-col">
                      <ArtifactContentPanel
                        model={contentModel}
                        readOnly={readOnly}
                        onChange={(next) => setEditedContent(next)}
                        resetKey={selectedIdentity ?? ''}
                      />
                    </div>
                  )}

                  {selected.error === undefined || selected.error === '' ? null : (
                    <p className="shrink-0 rounded-lg border border-danger/30 bg-danger-soft/40 px-2.5 py-1.5 font-body-sm text-body-sm text-danger-ink">
                      失败原因：{describeRunError(selected.error)}
                    </p>
                  )}

                  <details className="shrink-0 rounded-lg border border-border bg-surface-sunken/50">
                    <summary className="flex cursor-pointer list-none items-center justify-between px-2.5 py-1.5 font-label-md text-label-md text-text-secondary hover:text-text-primary">
                      <span>上游条目信息</span>
                      <Icon name="chevron_right" size={14} />
                    </summary>
                    <div className="border-t border-border/60 px-2.5 py-2 font-body-sm text-body-sm text-text-secondary">
                      {selected.elementId === undefined
                        ? '这一条没有可追溯的上游条目。'
                        : '这一条来自上游列表，可在流程画布中查看来源。'}
                    </div>
                  </details>
                </div>
              </>
            )}

            {rejectOpen && !readOnly ? (
              <div
                data-reject-panel="true"
                className="shrink-0 space-y-1.5 border-t border-border bg-warning-soft/30 px-space-lg py-2"
              >
                <label className="block font-label-md text-label-md text-text-primary">
                  驳回重跑此条（带纠偏指令）
                </label>
                <textarea
                  ref={rejectInputRef}
                  rows={2}
                  aria-label="纠偏指令"
                  data-reject-instruction="true"
                  value={instruction}
                  onChange={(event) => setInstruction(event.target.value)}
                  placeholder="告诉这一步这一条要怎么改，例如：忽略广告评论，只保留真实体验…"
                  className="w-full rounded-lg border border-border bg-surface px-2.5 py-1.5 font-body-sm text-body-sm text-text-primary outline-none focus:border-accent"
                />
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    data-confirm-reject="true"
                    disabled={busy}
                    onClick={() => void submitReject()}
                    className="flex h-7 items-center rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white hover:bg-accent-solid-hover disabled:opacity-50"
                  >
                    确认驳回重跑
                  </button>
                  <button
                    type="button"
                    onClick={() => setRejectOpen(false)}
                    className="flex h-7 items-center rounded-lg border border-border bg-surface px-2.5 font-label-md text-label-md text-text-primary hover:bg-surface-sunken"
                  >
                    取消
                  </button>
                </div>
              </div>
            ) : null}
          </section>

          {/* Progress matrix drawer */}
          {matrixOpen ? (
            <aside
              data-progress-matrix="true"
              aria-label="并发进度矩阵"
              className="flex w-[400px] shrink-0 flex-col border-l border-border bg-surface"
            >
              <header className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-space-lg py-2">
                <span className="font-title-md text-title-md text-text-primary">并发进度矩阵</span>
                <div className="flex items-center gap-1.5">
                  {failedCount > 0 ? (
                    <button
                      type="button"
                      data-matrix-retry-failed="true"
                      disabled={readOnly || retrying || busy || hasPendingRetry}
                      onClick={() => void retryFailed()}
                      className="flex h-6 items-center gap-1 rounded-lg border border-border bg-surface px-2 font-label-sm text-label-sm text-text-primary hover:bg-surface-sunken"
                    >
                      <Icon name="refresh" size={12} />
                      {retrying ? '正在重试失败项…' : '一键仅重试失败项'}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    aria-label="关闭进度矩阵"
                    onClick={() => setMatrixOpen(false)}
                    className="flex h-6 w-6 items-center justify-center rounded text-text-secondary hover:bg-surface-sunken"
                  >
                    <Icon name="close" size={15} />
                  </button>
                </div>
              </header>
              <div className="min-h-0 flex-1 overflow-y-auto p-2">
                <table className="w-full border-collapse text-left">
                  <thead>
                    <tr className="font-label-sm text-label-sm text-text-secondary">
                      <th className="px-1.5 py-1">#</th>
                      <th className="px-1.5 py-1">状态</th>
                      <th className="px-1.5 py-1">耗时</th>
                      <th className="px-1.5 py-1">费用/tokens</th>
                      <th className="px-1.5 py-1">操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {items.map((item, index) => {
                      const state = itemUiState(item);
                      return (
                        <tr
                          key={item.itemKey}
                          data-matrix-row={item.itemKey}
                          data-row-state={state}
                          className="border-t border-border/60 align-top"
                        >
                          <td className="px-1.5 py-1.5 font-mono-sm text-mono-sm text-text-secondary">
                            {index + 1}
                          </td>
                          <td className="px-1.5 py-1.5">
                            <div className="flex flex-col gap-0.5">
                              <StatePill item={item} />
                              <button
                                type="button"
                                onClick={() => {
                                  setSelectedKey(item.itemKey);
                                  setMatrixOpen(false);
                                }}
                                className="max-w-[120px] truncate text-left font-label-sm text-label-sm text-text-primary hover:underline"
                                title={itemTitle(item, index)}
                              >
                                {itemTitle(item, index)}
                              </button>
                              <span className="max-w-[120px] truncate font-label-sm text-label-sm text-text-muted">
                                {itemPreviewText(item) || '（无预览）'}
                              </span>
                            </div>
                          </td>
                          <td className="px-1.5 py-1.5 font-mono-sm text-mono-sm text-text-secondary">
                            {item.durationMs === undefined
                              ? '—'
                              : `${(item.durationMs / 1000).toFixed(1)}s`}
                          </td>
                          <td className="px-1.5 py-1.5 font-mono-sm text-mono-sm text-text-secondary">
                            {item.tokens === undefined ? '—' : `${item.tokens.toLocaleString()} tok`}
                          </td>
                          <td className="px-1.5 py-1.5">
                            {state === 'failed' ? (
                              <button
                                type="button"
                                data-matrix-retry={item.itemKey}
                                title="单条重试"
                                disabled={
                                  readOnly ||
                                  busy ||
                                  retrying ||
                                  pendingRetryKeys.has(item.itemKey)
                                }
                                onClick={() => void retryOne(item.itemKey)}
                                className="inline-flex h-6 items-center gap-1 rounded border border-border bg-surface px-1.5 font-label-sm text-label-sm text-text-primary hover:bg-surface-sunken disabled:opacity-40"
                              >
                                <Icon name="refresh" size={12} />
                                重试
                              </button>
                            ) : null}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
                {items.length === 0 ? (
                  <p
                    {...(retrying ? { 'data-review-retrying': 'true' } : {})}
                    className={`px-2 py-3 font-body-sm text-body-sm ${retrying ? 'text-accent-ink' : 'text-text-muted'}`}
                  >
                    {retrying ? '正在重试失败项…' : '还没有可展示的进度条目。'}
                  </p>
                ) : null}
              </div>
            </aside>
          ) : null}
        </div>
      </div>
    </ReviewSurfaceShell>
  );
}
