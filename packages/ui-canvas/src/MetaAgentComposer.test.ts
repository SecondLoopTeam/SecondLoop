import { describe, expect, it } from 'vitest';
import {
  INITIAL_COMPOSER_STATE,
  appendMessage,
  collapsedHint,
  composerPanelReducer,
  keyIntent,
  sendableText,
} from './meta-agent-composer.js';
import type { ComposerPanelState, MetaAgentMessage } from './meta-agent-composer.js';

/**
 * These run under Node, with no DOM.
 *
 * The package has no DOM environment and adding one would mean a new dependency
 * (jsdom/happy-dom), so the component's behaviour is tested through the pure functions
 * it delegates to rather than by mounting it.
 */

function message(id: string, role: MetaAgentMessage['role'], text: string): MetaAgentMessage {
  return { id, role, text };
}

describe('appendMessage', () => {
  it('keeps turns in the order they were appended', () => {
    const first = appendMessage([], message('m1', 'user', 'what failed?'));
    const second = appendMessage(first, message('m2', 'assistant', 'node-a failed'));
    const third = appendMessage(second, message('m3', 'user', 'why?'));

    expect(third.map((entry) => entry.id)).toEqual(['m1', 'm2', 'm3']);
    expect(third.map((entry) => entry.role)).toEqual(['user', 'assistant', 'user']);
  });

  it('does not mutate the transcript it was given', () => {
    const before: readonly MetaAgentMessage[] = [message('m1', 'user', 'hello')];
    const after = appendMessage(before, message('m2', 'assistant', 'hi'));

    expect(before).toHaveLength(1);
    expect(after).toHaveLength(2);
    expect(after).not.toBe(before);
  });
});

describe('keyIntent', () => {
  it('sends on a bare Enter', () => {
    expect(keyIntent('Enter', false)).toBe('send');
  });

  it('inserts a newline on Shift+Enter instead of sending', () => {
    expect(keyIntent('Enter', true)).toBe('newline');
  });

  it('collapses on Escape', () => {
    expect(keyIntent('Escape', false)).toBe('collapse');
    expect(keyIntent('Escape', true)).toBe('collapse');
  });

  it('leaves ordinary typing to the browser', () => {
    expect(keyIntent('a', false)).toBe('ignore');
    expect(keyIntent('a', true)).toBe('ignore');
  });
});

describe('sendableText', () => {
  it('trims the draft before it is sent', () => {
    expect(sendableText('  rerun node-a\n')).toBe('rerun node-a');
  });

  it('refuses a blank or whitespace-only draft', () => {
    expect(sendableText('')).toBeNull();
    expect(sendableText('   \n\t ')).toBeNull();
  });
});

describe('composerPanelReducer', () => {
  it('starts expanded with an empty draft', () => {
    expect(INITIAL_COMPOSER_STATE).toEqual({ expanded: true, draft: '' });
  });

  it('collapses on Escape and expands again', () => {
    const collapsed = composerPanelReducer(INITIAL_COMPOSER_STATE, { type: 'collapse' });
    expect(collapsed.expanded).toBe(false);

    const expanded = composerPanelReducer(collapsed, { type: 'expand' });
    expect(expanded.expanded).toBe(true);
  });

  it('toggles between the two states', () => {
    const collapsed = composerPanelReducer(INITIAL_COMPOSER_STATE, { type: 'toggle' });
    expect(collapsed.expanded).toBe(false);
    expect(composerPanelReducer(collapsed, { type: 'toggle' }).expanded).toBe(true);
  });

  it('keeps the draft when the bar is collapsed, so a dismiss is not a discard', () => {
    const typed = composerPanelReducer(INITIAL_COMPOSER_STATE, {
      type: 'changeDraft',
      draft: 'half a question',
    });
    const collapsed = composerPanelReducer(typed, { type: 'collapse' });
    expect(collapsed.draft).toBe('half a question');
  });

  it('clears the draft once a turn is sent, but leaves the bar open', () => {
    const typed: ComposerPanelState = { expanded: true, draft: 'hello' };
    const sent = composerPanelReducer(typed, { type: 'sent' });
    expect(sent).toEqual({ expanded: true, draft: '' });
  });
});

describe('collapsedHint', () => {
  it('prompts when there is nothing to show yet', () => {
    expect(collapsedHint([])).toBe('Ask the meta-agent…');
  });

  it('shows the newest turn, attributed, on a single line', () => {
    const messages = [
      message('m1', 'user', 'what failed?'),
      message('m2', 'assistant', 'node-a failed\nsecond line'),
    ];
    expect(collapsedHint(messages)).toBe('Meta-agent: node-a failed');
    expect(collapsedHint([message('m3', 'user', 'why?')])).toBe('You: why?');
  });
});
