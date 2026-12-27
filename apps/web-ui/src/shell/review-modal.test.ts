import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

function source(path: string): string {
  return readFileSync(new URL(path, import.meta.url), 'utf8');
}

/**
 * A preview failure inside the full-screen review used to retrigger its own loader: the
 * effect depended on the whole props object and ignored the recorded error, so every render
 * that cleared the error started another request. These guards pin the two fixes that make
 * the loop impossible: narrow dependencies and an explicit error stop.
 */
describe('review modal preview loading', () => {
  const modal = source('./ReviewModal.tsx');
  const textModal = source('./TextReviewModal.tsx');
  const app = source('../App.tsx');

  it('does not depend on the whole props object in either preview effect', () => {
    expect(modal).not.toContain('[node, nodeId, props]');
    expect(modal).not.toContain('[graph, node, nodeId, props]');
  });

  it('stops auto-loading once an error is recorded', () => {
    expect(modal).toContain('previewErrors');
    expect(modal).toContain('if (previewError !== undefined) return;');
    expect(app).toContain('previewErrors={previewErrors}');
  });

  it('shows the failure and a retry action inside the modal', () => {
    expect(textModal).toContain('onRetryPreview');
    expect(textModal).toContain('预览读取失败');
    expect(modal).toContain('onRetryPreview');
  });

  it('treats only a real runtime awaitingApproval as the approval state', () => {
    // Issue #167: the footer must key on the authoritative runtime flag, not the loose
    // `state === 'waiting_approval'` fallback that lit the buttons on non-approval rows.
    expect(modal).toContain('runtime?.awaitingApproval !== undefined');
    expect(modal).not.toContain("=== 'waiting_approval'");
  });

  // The upstream body travelling whole (no 240-character cut before the reference column)
  // is asserted through rendered DOM in `review-readability.test.tsx` rather than by
  // matching implementation source text here.
});

describe('review modal read-only snapshot (Issue #170)', () => {
  const modal = source('./ReviewModal.tsx');

  it('accepts an optional readOnly flag and threads it to all five sub-modals', () => {
    expect(modal).toContain('readOnly?: boolean;');
    const threaded = (modal.match(/readOnly=\{props\.readOnly === true\}/gu) ?? []).length;
    // Text / JSON / Image / Media / File — every branch forwards the flag.
    expect(threaded).toBe(5);
  });
});
