/**
 * The meta-agent composer's logic, with no React and no DOM in it.
 *
 * The package has no DOM test environment (see package.json), so everything worth
 * asserting lives here as a pure function and the component stays a thin shell over it:
 * the transcript, the keystroke decision, and the local panel state are all values.
 */

export type MetaAgentRole = 'user' | 'assistant';

export interface MetaAgentMessage {
  /** Minted by the shell; the transcript is keyed by it rather than by index. */
  id: string;
  role: MetaAgentRole;
  text: string;
}

/**
 * Append one turn and keep every earlier turn in order.
 *
 * The shell owns the transcript — the composer never mutates it — but "append this turn
 * after the ones already on screen" is the operation it runs on every submit and every
 * reply, so it lives here with a test instead of being re-derived in each shell.
 */
export function appendMessage(
  messages: readonly MetaAgentMessage[],
  message: MetaAgentMessage,
): MetaAgentMessage[] {
  return [...messages, message];
}

/** What a keystroke in the composer textarea asks for. */
export type ComposerKeyIntent = 'send' | 'newline' | 'collapse' | 'ignore';

/**
 * Enter sends, Shift+Enter is a newline, Escape collapses.
 *
 * `newline` is reported separately from `ignore` because the browser already inserts the
 * newline: the component must let that default through, while it must cancel the default
 * for `send`. Folding the two together is how a Shift+Enter ends up submitting a
 * half-written message.
 */
export function keyIntent(key: string, shiftKey: boolean): ComposerKeyIntent {
  if (key === 'Enter') return shiftKey ? 'newline' : 'send';
  if (key === 'Escape') return 'collapse';
  return 'ignore';
}

/** The text to submit, or `null` when the draft is blank or only whitespace. */
export function sendableText(draft: string): string | null {
  const text = draft.trim();
  return text.length === 0 ? null : text;
}

/**
 * The one line a collapsed bar shows.
 *
 * It repeats the newest turn rather than just saying "chat": the bar is a thin strip at
 * the bottom of the canvas, and the reason to open it is almost always that the last
 * reply is unread, so the strip says which one.
 */
export function collapsedHint(messages: readonly MetaAgentMessage[]): string {
  const last = messages[messages.length - 1];
  if (last === undefined) return 'Ask the meta-agent…';
  const line = last.text.trim().split('\n')[0] ?? '';
  const prefix = last.role === 'user' ? 'You: ' : 'Meta-agent: ';
  return line.length > 0 ? `${prefix}${line}` : `${prefix}…`;
}

export interface ComposerPanelState {
  /** Local on purpose: whether the bar is folded away is a view preference, not shell state. */
  expanded: boolean;
  draft: string;
}

export type ComposerPanelAction =
  | { type: 'toggle' }
  | { type: 'expand' }
  | { type: 'collapse' }
  | { type: 'changeDraft'; draft: string }
  | { type: 'sent' };

export const INITIAL_COMPOSER_STATE: ComposerPanelState = { expanded: true, draft: '' };

export function composerPanelReducer(
  state: ComposerPanelState,
  action: ComposerPanelAction,
): ComposerPanelState {
  switch (action.type) {
    case 'toggle':
      return { ...state, expanded: !state.expanded };
    case 'expand':
      return { ...state, expanded: true };
    // The draft survives collapsing. Escape is also how an operator dismisses an IME
    // candidate list, and folding the bar must not throw away what they were typing.
    case 'collapse':
      return { ...state, expanded: false };
    case 'changeDraft':
      return { ...state, draft: action.draft };
    case 'sent':
      return { ...state, draft: '' };
  }
}

/**
 * The `slc-*` names the shell's stylesheet has to define.
 *
 * Exported because the markup and the rules that style it ship in different files: the
 * component is in this package, every `slc-*` rule is in apps/web-ui/src/styles.css. The
 * class names are therefore a contract between two files, and a contract written as a
 * value cannot drift the way two copies of a literal string can.
 */
export const META_AGENT_CLASSES = {
  root: 'slc-composer',
  collapsed: 'slc-composer--collapsed',
  head: 'slc-composer__head',
  title: 'slc-composer__title',
  status: 'slc-composer__status',
  collapse: 'slc-composer__collapse',
  expand: 'slc-composer__expand',
  hint: 'slc-composer__hint',
  transcript: 'slc-composer__transcript',
  list: 'slc-composer__list',
  message: 'slc-msg',
  messageUser: 'slc-msg--user',
  messageAssistant: 'slc-msg--assistant',
  messageRole: 'slc-msg__role',
  messageText: 'slc-msg__text',
  form: 'slc-composer__form',
  input: 'slc-composer__input',
  send: 'slc-composer__send',
  /** Already defined by the shell's panel rules; reused rather than duplicated. */
  empty: 'slc-empty',
} as const;
