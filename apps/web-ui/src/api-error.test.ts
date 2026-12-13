import { describe, expect, it } from 'vitest';
import { parseFailure } from './api.js';

/**
 * The control plane now returns `{ error, message }` for failures (e.g. the agent endpoint's
 * 500), but the UI must keep showing the stable `error` code when no readable `message` is
 * present — the undo/redo 409s branch on `nothing_to_undo` / `nothing_to_redo`.
 */
describe('parseFailure', () => {
  it('prefers the human-readable message of a 500 body', async () => {
    const response = new Response(
      JSON.stringify({ error: 'agent_failed', message: '模型没有返回任何内容，请重试。' }),
      { status: 500 },
    );
    const error = await parseFailure(response);
    expect(error.status).toBe(500);
    expect(error.message).toBe('模型没有返回任何内容，请重试。');
  });

  it('keeps the stable error code when the body has no message', async () => {
    const response = new Response(JSON.stringify({ error: 'nothing_to_undo' }), { status: 409 });
    expect((await parseFailure(response)).message).toBe('nothing_to_undo');
  });

  it('falls back to status text for a non-JSON body', async () => {
    const response = new Response('boom', { status: 502, statusText: 'Bad Gateway' });
    expect((await parseFailure(response)).message).toBe('Bad Gateway');
  });
});