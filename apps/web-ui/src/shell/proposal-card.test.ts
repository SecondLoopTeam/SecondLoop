import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * `ProposalCard` is not exported (it is internal to the panel body), and this package has no
 * DOM testing library, so these guards assert the two rendering contracts the review cared
 * about at the source level: a *failed* proposal must not look like a green success and must
 * not offer apply actions, and a user bubble must preserve newlines from Shift+Enter.
 */
function body(): string {
  return readFileSync(new URL('./WorkflowAgentPanelBody.tsx', import.meta.url), 'utf8');
}

describe('ProposalCard failure rendering', () => {
  it('shows an error dot, not the green success dot, when the proposal failed validation', () => {
    // Status is 'ok' (the tool call succeeded) while `output.ok === false` (the graph was
    // rejected), so the dot must key off `failed`, not the raw status.
    expect(body()).toContain("state={failed ? 'error' : status}");
  });

  it('does not render preview/apply actions for a failed proposal', () => {
    const source = body();
    // The action row is gated on success AND not-failed; a bare `status === 'ok'` gate would
    // re-show 「直接应用到画布」 on a rejected proposal.
    expect(source).toContain("status === 'ok' && !failed");
    expect(source).not.toContain("        {status === 'ok' ? (");
  });
});

describe('user message bubble', () => {
  it('preserves newlines from a multi-line (Shift+Enter) message', () => {
    expect(body()).toContain('whitespace-pre-wrap break-words');
  });
});

describe('assistant markdown goes through the shared renderer', () => {
  it('renders assistant text through MarkdownProse, not a direct react-markdown import', () => {
    const source = body();
    expect(source).not.toContain("from 'react-markdown'");
    expect(source).not.toContain("from 'remark-gfm'");
    // The text part hands off to the shared renderer so link safety/protocol rules come from it.
    expect(source).toContain('MarkdownProse');
    expect(source).toContain('<MarkdownProse content={part.text');
  });
});