import { describe, expect, it } from 'vitest';
import {
  extractProposeToolIds,
  readableError,
} from './shell/workflow-agent-shared.js';

/**
 * Historical proposals must be recognised on load so a page refresh never re-opens their diff
 * preview (the "replay storm" the review reproduced), and a non-2xx JSON body must be unwrapped
 * so the banner shows the human message rather than raw JSON.
 */
describe('extractProposeToolIds', () => {
  it('collects the toolCallId of every proposal part', () => {
    const messages = [
      {
        id: 'u1',
        role: 'user',
        parts: [{ type: 'text', text: '帮我搭' }],
      },
      {
        id: 'a1',
        role: 'assistant',
        parts: [
          { type: 'tool-inspect_workflow', toolCallId: 'c0', state: 'output-available' },
          { type: 'tool-propose_workflow_changes', toolCallId: 'c1', state: 'output-available' },
          { type: 'text', text: '好了' },
        ],
      },
    ];
    expect(extractProposeToolIds(messages as never)).toEqual(['c1']);
  });

  it('ignores proposals without an id', () => {
    const messages = [
      {
        id: 'a1',
        role: 'assistant',
        parts: [{ type: 'tool-propose_workflow_changes', state: 'output-available' }],
      },
    ];
    expect(extractProposeToolIds(messages as never)).toEqual([]);
  });

  it('ignores proposals with an empty toolCallId', () => {
    const messages = [
      {
        id: 'a1',
        role: 'assistant',
        parts: [
          { type: 'tool-propose_workflow_changes', toolCallId: '', state: 'output-available' },
          { type: 'tool-propose_workflow_changes', toolCallId: '   ', state: 'output-available' },
        ],
      },
    ];
    expect(extractProposeToolIds(messages as never)).toEqual([]);
  });
});

describe('readableError', () => {
  it('unwraps the message field from a JSON response body', () => {
    const error = new Error(JSON.stringify({ error: 'invalid_messages', message: '结构不合法' }));
    expect(readableError(error)).toBe('结构不合法');
  });

  it('passes through a plain upstream error string', () => {
    expect(readableError(new Error('fetch failed'))).toBe('fetch failed');
  });

  it('is null when there is no error', () => {
    expect(readableError(undefined)).toBeNull();
  });
});