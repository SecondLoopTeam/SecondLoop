import { describe, expect, it } from 'vitest';
import { createControlPoller } from './control-poll.js';

/**
 * Soft-steer delivery.
 *
 * A soft correction is injected into the *running* agent, so its only failure mode is
 * silence: the operator sees "sent", the agent never reads it, and the next artifact comes
 * back unchanged with nothing to point at. What is pinned here is that an instruction is
 * delivered once and only once, and that a transport failure does not eat it.
 */

describe('control poller', () => {
  it('yields each instruction exactly once, even when the server resends it', async () => {
    let round = 0;
    const poller = createControlPoller({
      controlUrl: 'http://control.test/api/internal/control',
      token: 'job-token',
      fetchImpl: async () => {
        round += 1;
        // The server keeps returning the same pending instruction until it is acked; a
        // poller that trusted the server would inject it on every turn.
        return new Response(
          JSON.stringify({ instructions: round <= 2 ? ['make it warmer'] : [] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });

    expect(await poller.poll()).toEqual(['make it warmer']);
    expect(await poller.poll()).toEqual([]);
  });

  it('returns nothing instead of throwing when the control plane is unreachable', async () => {
    const poller = createControlPoller({
      controlUrl: 'http://control.test/api/internal/control',
      token: 'job-token',
      fetchImpl: async () => {
        throw new Error('connection refused');
      },
    });

    // A steering channel that can kill the run is worse than one that misses a steer: the
    // operator can always hard-abort, which is an explicit decision.
    await expect(poller.poll()).resolves.toEqual([]);
  });

  it('treats a non-2xx answer as "nothing pending"', async () => {
    const poller = createControlPoller({
      controlUrl: 'http://control.test/api/internal/control',
      token: 'job-token',
      fetchImpl: async () => new Response('nope', { status: 401 }),
    });

    await expect(poller.poll()).resolves.toEqual([]);
  });
});
