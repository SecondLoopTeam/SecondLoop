import { afterEach, describe, expect, it, vi } from 'vitest';
import { retryBuildJob } from './api.js';

/** Issue #41: retry must carry the same placeholder name the create path uses. */
describe('retryBuildJob', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubFetch(): ReturnType<typeof vi.fn> {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(null, { status: 202 }),
    );
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  it('sends both instruction and name when a name is given', async () => {
    const fetchMock = stubFetch();
    await retryBuildJob('job-1', '修改后需求', '修改后需求');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/build-jobs/job-1/retry');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({
      instruction: '修改后需求',
      name: '修改后需求',
    });
  });

  it('keeps instruction-only and bare retry bodies unchanged', async () => {
    const fetchMock = stubFetch();
    await retryBuildJob('job-2', '修改后需求');
    await retryBuildJob('job-3');
    const first = JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body));
    const second = JSON.parse(String((fetchMock.mock.calls[1] as [string, RequestInit])[1].body));
    expect(first).toEqual({ instruction: '修改后需求' });
    expect(second).toEqual({});
  });
});
