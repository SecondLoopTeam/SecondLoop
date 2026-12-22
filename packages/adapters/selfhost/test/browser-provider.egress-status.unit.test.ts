import { describe, expect, it } from 'vitest';
import {
  EGRESS_CONTAINER_UNVERIFIED_MESSAGE,
  verifyContainerEgressStatus,
} from '../src/browser-provider.js';

/**
 * Issue #57 M6 final validation: the `/egress-status` probe must tolerate a slow container
 * start (3 attempts x 3s, 500ms apart) but never relax `enabled === true`. A retry is not a
 * license to accept `{enabled:false}` from an old image: that would silently browse direct.
 */
type FetchOnce = () => Promise<unknown>;

function fakeFetch(responses: FetchOnce[]) {
  let calls = 0;
  const impl = (async () => {
    const next = responses[Math.min(calls, responses.length - 1)];
    if (next === undefined) throw new Error('fakeFetch has no response');
    calls += 1;
    return next();
  }) as unknown as typeof fetch;
  return { impl, calls: () => calls };
}

const ok = (payload: unknown) => async () => ({ ok: true, status: 200, json: async () => payload });
const status = (code: number) => async () => ({ ok: false, status: code });
const timeout = (message = 'The operation was aborted due to timeout') => async () => {
  throw new DOMException(message, 'TimeoutError');
};

const fast = { timeoutMs: 20, retryDelayMs: 1 } as const;

describe('verifyContainerEgressStatus bounded retry (M6 robustness)', () => {
  it('passes on the third attempt after two 5xx/timeouts, and logs each failure', async () => {
    const fetchMock = fakeFetch([status(503), timeout(), ok({ enabled: true, port: 1080 })]);
    const logs: string[] = [];
    await expect(
      verifyContainerEgressStatus(45001, 'secret-token', {
        ...fast,
        fetchImpl: fetchMock.impl,
        log: (message) => logs.push(message),
      }),
    ).resolves.toBeUndefined();
    expect(fetchMock.calls()).toBe(3);
    expect(logs).toHaveLength(2);
    expect(logs[0]).toMatch(/attempt 1\/3 failed: HTTP 503/u);
    expect(logs[1]).toMatch(/attempt 2\/3 failed/u);
  });

  it('throws the fixed Chinese error after all three attempts fail (and redacts the token)', async () => {
    const fetchMock = fakeFetch([timeout('boom secret-token'), status(500), status(502)]);
    const logs: string[] = [];
    await expect(
      verifyContainerEgressStatus(45002, 'secret-token', {
        ...fast,
        fetchImpl: fetchMock.impl,
        log: (message) => logs.push(message),
      }),
    ).rejects.toThrow(EGRESS_CONTAINER_UNVERIFIED_MESSAGE);
    expect(fetchMock.calls()).toBe(3);
    expect(logs).toHaveLength(3);
    expect(logs.join('\n')).not.toContain('secret-token');
    expect(logs[0]).toContain('[redacted]');
  });

  it('treats three {enabled:false} answers as fail-closed, never letting retry accept an old image', async () => {
    const fetchMock = fakeFetch([
      ok({ enabled: false, port: 0 }),
      ok({ enabled: false, port: 0 }),
      ok({ enabled: false, port: 0 }),
    ]);
    const logs: string[] = [];
    await expect(
      verifyContainerEgressStatus(45003, 'token', {
        ...fast,
        fetchImpl: fetchMock.impl,
        log: (message) => logs.push(message),
      }),
    ).rejects.toThrow(EGRESS_CONTAINER_UNVERIFIED_MESSAGE);
    expect(fetchMock.calls()).toBe(3);
    expect(logs).toHaveLength(3);
    expect(logs[0]).toContain('enabled=false');
  });
});
