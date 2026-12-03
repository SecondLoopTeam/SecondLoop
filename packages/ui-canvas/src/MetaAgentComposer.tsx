import { useCallback, useReducer } from 'react';
import type { KeyboardEvent } from 'react';
import {
  INITIAL_COMPOSER_STATE,
  META_AGENT_CLASSES as C,
  collapsedHint,
  composerPanelReducer,
  keyIntent,
  sendableText,
} from './meta-agent-composer.js';
import type { MetaAgentMessage } from './meta-agent-composer.js';

/**
 * The meta-agent chat composer, pinned to the bottom of the canvas.
 *
 * It is controlled from outside: the shell owns the transcript and the transport, and
 * this component only turns keystrokes into `onSubmit(text)`. Keeping the fetch out of
 * here is the point — the canvas package has to stay usable with a different transport,
 * in a test, or on its own.
 *
 * What it does keep locally is whether the bar is folded away and what is in the box.
 * Neither is shell state: collapsing is a view preference, and re-deriving the textarea
 * from a shell round-trip would move the caret out from under the operator.
 */

export interface MetaAgentComposerProps {
  messages: readonly MetaAgentMessage[];
  /** Called with the trimmed draft; the shell owns sending it and appending the reply. */
  onSubmit(text: string): void;
  /** A reply is in flight: the send button shows it and the input is locked. */
  pending: boolean;
  /** The composer has nothing to send to (no run, no session, or an auth failure). */
  disabled: boolean;
}

export function MetaAgentComposer({ messages, onSubmit, pending, disabled }: MetaAgentComposerProps) {
  const [state, dispatch] = useReducer(composerPanelReducer, INITIAL_COMPOSER_STATE);

  const draftText = sendableText(state.draft);
  const locked = pending || disabled;
  const canSend = draftText !== null && !locked;

  const send = useCallback(() => {
    const text = sendableText(state.draft);
    if (text === null || locked) return;
    onSubmit(text);
    // The shell echoes the turn back through `messages`; clearing the box here is what
    // makes a second Enter send the next message rather than repeating this one.
    dispatch({ type: 'sent' });
  }, [state.draft, locked, onSubmit]);

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLTextAreaElement>) => {
      // Only Enter is intercepted. Shift+Enter and every other key keep the browser's
      // default, which is what inserts the newline.
      if (keyIntent(event.key, event.shiftKey) !== 'send') return;
      // Cancel the default so Enter cannot also insert a newline into the box.
      event.preventDefault();
      send();
    },
    [send],
  );

  // Escape lives on the bar rather than the textarea: the operator may have tabbed to the
  // Send button, and collapsing must not depend on where the focus happens to be.
  const handleBarKeyDown = useCallback((event: KeyboardEvent<HTMLElement>) => {
    if (keyIntent(event.key, event.shiftKey) !== 'collapse') return;
    dispatch({ type: 'collapse' });
  }, []);

  const hint = collapsedHint(messages);

  if (!state.expanded) {
    return (
      <section className={`${C.root} ${C.collapsed}`} aria-label="Meta-agent chat">
        <div className={C.head}>
          <span className={C.title}>Meta-agent</span>
          <p className={C.hint} title={hint}>
            {hint}
          </p>
          <button
            type="button"
            className={C.expand}
            aria-expanded={false}
            aria-label="Expand meta-agent composer"
            onClick={() => dispatch({ type: 'expand' })}
          >
            Open
          </button>
        </div>
      </section>
    );
  }

  return (
    <section className={C.root} aria-label="Meta-agent chat" onKeyDown={handleBarKeyDown}>
      <header className={C.head}>
        <span className={C.title}>Meta-agent</span>
        <span className={C.status}>
          {pending ? 'thinking…' : `${String(messages.length)} messages`}
        </span>
        <button
          type="button"
          className={C.collapse}
          aria-expanded
          aria-label="Collapse meta-agent composer"
          onClick={() => dispatch({ type: 'collapse' })}
        >
          Hide
        </button>
      </header>

      {/* `role="log"` rather than a bare list: a transcript is an append-only log, and
          that role is what makes assistive tech announce each turn as it lands. */}
      <div className={C.transcript} role="log" aria-label="Conversation">
        <ul className={C.list}>
          {messages.length === 0 ? (
            <li className={C.empty}>No messages yet. Ask the meta-agent about this graph.</li>
          ) : (
            messages.map((message) => (
              <li
                key={message.id}
                className={`${C.message} ${message.role === 'user' ? C.messageUser : C.messageAssistant}`}
              >
                <span className={C.messageRole}>
                  {message.role === 'user' ? 'You' : 'Meta-agent'}
                </span>
                <p className={C.messageText}>{message.text}</p>
              </li>
            ))
          )}
        </ul>
      </div>

      <form
        className={C.form}
        onSubmit={(event) => {
          event.preventDefault();
          send();
        }}
      >
        <textarea
          className={C.input}
          value={state.draft}
          rows={2}
          placeholder="Ask the meta-agent… (Enter sends, Shift+Enter adds a line)"
          aria-label="Message the meta-agent"
          disabled={locked}
          onChange={(event) => dispatch({ type: 'changeDraft', draft: event.target.value })}
          onKeyDown={handleKeyDown}
        />
        <button type="submit" className={C.send} disabled={!canSend} aria-busy={pending}>
          {pending ? 'Sending…' : 'Send'}
        </button>
      </form>
    </section>
  );
}
