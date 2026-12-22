import { describe, expect, it, vi } from 'vitest';
import { createControlPoller } from './control-poll.js';

/**
 * The step-internal control channel (Issue #23 WP2).
 *
 * A soft correction is injected into the *running* agent, so its only failure mode is
 * silence: the operator sees "sent", the agent never reads it, and the next artifact comes
 * back unchanged with nothing to point at. What is pinned here: a command is delivered once
 * and only once, a transport failure does not eat the poll, and a stall report that does not
 * land throws so the harness can fall back to a local stop.
 */

describe('control poller — commands', () => {
  it('yields each command exactly once, even when the server resends it', async () => {
    let round = 0;
    const poller = createControlPoller({
      controlUrl: 'http://control.test/api/internal/control',
      token: 'job-token',
      fetchImpl: async () => {
        round += 1;
        return new Response(
          JSON.stringify({
            commands:
              round <= 2
                ? [{ id: 'cmd-1', kind: 'resume' }]
                : [],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });

    expect(await poller.pollCommands()).toEqual([{ id: 'cmd-1', kind: 'resume' }]);
    expect(await poller.pollCommands()).toEqual([]);
  });

  it('wraps legacy instructions as steer commands and preserves stop reason', async () => {
    const poller = createControlPoller({
      controlUrl: 'http://control.test/api/internal/control',
      token: 'job-token',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            instructions: ['make it warmer'],
            commands: [{ id: 'stop-1', kind: 'stop', reason: 'stalled_timeout' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    });

    const commands = await poller.pollCommands();
    expect(commands).toEqual([
      { id: 'stop-1', kind: 'stop', reason: 'stalled_timeout' },
      { id: expect.any(String), kind: 'steer', instruction: 'make it warmer' },
    ]);
  });

  it('returns nothing instead of throwing when the control plane is unreachable', async () => {
    const poller = createControlPoller({
      controlUrl: 'http://control.test/api/internal/control',
      token: 'job-token',
      fetchImpl: async () => {
        throw new Error('connection refused');
      },
    });
    await expect(poller.pollCommands()).resolves.toEqual([]);
  });

  it('treats a non-2xx answer as "nothing pending"', async () => {
    const poller = createControlPoller({
      controlUrl: 'http://control.test/api/internal/control',
      token: 'job-token',
      fetchImpl: async () => new Response('nope', { status: 401 }),
    });
    await expect(poller.pollCommands()).resolves.toEqual([]);
  });

  it('aborts a hung poll request after the configured timeout instead of stalling forever', async () => {
    let signal: AbortSignal | undefined;
    const poller = createControlPoller({
      controlUrl: 'http://control.test/api/internal/control',
      token: 'job-token',
      pollTimeoutMs: 20,
      fetchImpl: (_url, init) => {
        signal = init?.signal ?? undefined;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
            once: true,
          });
        });
      },
    });
    await expect(poller.pollCommands()).resolves.toEqual([]);
    expect(signal?.aborted).toBe(true);
  });
});

describe('control poller — stall report', () => {
  it('POSTs the report to the /internal/stall sibling with the job token', async () => {
    const seen: Array<{ url: string; init: RequestInit | undefined }> = [];
    const poller = createControlPoller({
      controlUrl: 'http://control.test/api/internal/control',
      token: 'token-1',
      fetchImpl: async (url, init) => {
        seen.push({ url: String(url), init });
        return new Response('{}', { status: 202 });
      },
    });

    await poller.reportStall({
      stallReason: '连续 8 次滚动没有变化',
      recentActions: ['browser_scroll', 'browser_scroll'],
      currentUrl: 'https://example.com/list',
    });

    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe('http://control.test/api/internal/stall');
    expect(seen[0]?.init?.method).toBe('POST');
    const headers = seen[0]?.init?.headers as Record<string, string>;
    expect(headers.authorization).toBe('Bearer token-1');
    expect(JSON.parse(String(seen[0]?.init?.body))).toMatchObject({
      stallReason: '连续 8 次滚动没有变化',
      recentActions: ['browser_scroll', 'browser_scroll'],
      currentUrl: 'https://example.com/list',
    });
  });

  it('POSTs a harness pause receipt to /internal/control/paused', async () => {
    const seen: Array<{ url: string; body: unknown }> = [];
    const poller = createControlPoller({
      controlUrl: 'http://control.test/api/internal/control',
      token: 'token-1',
      fetchImpl: async (url, init) => {
        seen.push({ url: String(url), body: JSON.parse(String(init?.body)) });
        return new Response(JSON.stringify({ mode: 'operator_takeover' }), { status: 200 });
      },
    });

    await expect(poller.reportPaused?.({ currentUrl: 'https://x/list' })).resolves.toEqual({
      mode: 'operator_takeover',
    });
    expect(seen).toEqual([
      {
        url: 'http://control.test/api/internal/control/paused',
        body: { currentUrl: 'https://x/list' },
      },
    ]);
  });

  it('throws when the report is rejected, so the harness can fall back', async () => {
    const poller = createControlPoller({
      controlUrl: 'http://control.test/api/internal/control',
      token: 'token-1',
      fetchImpl: async () => new Response('nope', { status: 500 }),
    });
    await expect(
      poller.reportStall({ stallReason: 'x', recentActions: [] }),
    ).rejects.toThrow(/stall report rejected/u);
  });
});
