import { describe, expect, it, vi, beforeEach } from 'vitest';

/**
 * Issue #41 WP1: the create / continue / retry rule for `enableRename`.
 *
 * These mock the runner so the only thing under test is *which* action asks for an async name.
 * A fresh create names; a `continue` never does; a retry names only when the operator actually
 * changed the requirement text (and that also drops the stale explicit name).
 */

vi.mock('./build-runner.js', () => ({ runBuildJob: vi.fn(async () => undefined) }));

const { runBuildJob } = await import('./build-runner.js');
const { createBuildRoutes, retryInstructionChanged } = await import('./build-routes.js');

interface FakeJob {
  creationId: string;
  workspaceId: string;
  graphId: string;
  instruction: string;
  status: string;
  round: number;
  attachments: unknown[];
  roundLog: unknown[];
}

function makeRoutes() {
  const jobs = new Map<string, FakeJob>();
  const displayNames = new Map<string, string>();
  let seq = 0;

  const deps = {
    config: { workspaceId: 'ws-1', actorId: 'operator', signingSecret: 's' },
    auth: {
      verifyRequest: async (req: Request) =>
        req.headers.get('authorization') === 'Bearer test'
          ? { actorId: 'operator', workspaceId: 'ws-1', role: 'operator' }
          : null,
    },
    buildJobs: {
      create: async (params: { workspaceId: string; graphId: string; instruction: string; attachments?: unknown[] }) => {
        seq += 1;
        const job: FakeJob = {
          creationId: `job-${seq}`,
          workspaceId: params.workspaceId,
          graphId: params.graphId,
          instruction: params.instruction,
          status: 'queued',
          round: 0,
          attachments: params.attachments ?? [],
          roundLog: [],
        };
        jobs.set(job.creationId, job);
        return job;
      },
      get: async (id: string) => jobs.get(id) ?? null,
      listActive: async () => [...jobs.values()],
      setDisplayName: (id: string, name: string) => displayNames.set(id, name),
      getDisplayName: (id: string) => displayNames.get(id),
      clearDisplayName: (id: string) => displayNames.delete(id),
      requestAbort: async () => undefined,
      updateStatus: async (id: string, status: string) => {
        const job = jobs.get(id);
        if (job) job.status = status;
      },
      claimForContinue: async (id: string) => {
        const job = jobs.get(id);
        if (job === undefined || job.status !== 'paused_max_rounds') return null;
        return { ...job, status: 'running' };
      },
      claimForRetry: async (id: string, instruction: string | undefined) => {
        const job = jobs.get(id);
        if (job === undefined) return null;
        if (instruction !== undefined) job.instruction = instruction;
        job.status = 'running';
        job.round = 0;
        return { ...job };
      },
    },
  };

  const app = createBuildRoutes(deps as never);
  return { app, deps, jobs, displayNames };
}

function seedJob(
  jobs: Map<string, FakeJob>,
  overrides: Partial<FakeJob> = {},
): FakeJob {
  const job: FakeJob = {
    creationId: 'job-seed',
    workspaceId: 'ws-1',
    graphId: 'g-1',
    instruction: '原需求',
    status: 'failed',
    round: 0,
    attachments: [],
    roundLog: [],
    ...overrides,
  };
  jobs.set(job.creationId, job);
  return job;
}

function request(path: string, method: string, body?: unknown): Request {
  return new Request(`http://127.0.0.1${path}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: 'Bearer test' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

const runBuildJobMock = runBuildJob as unknown as ReturnType<typeof vi.fn>;

describe('retryInstructionChanged', () => {
  it('is true only for a present, different instruction', () => {
    expect(retryInstructionChanged('新需求', '原需求')).toBe(true);
    expect(retryInstructionChanged('原需求', '原需求')).toBe(false);
    expect(retryInstructionChanged(undefined, '原需求')).toBe(false);
  });
});

describe('build routes — enableRename wiring', () => {
  beforeEach(() => {
    runBuildJobMock.mockClear();
  });

  it('POST create asks the runner to name', async () => {
    const { app } = makeRoutes();
    const res = await app.request(request('/build-jobs', 'POST', { instruction: '写一条笔记' }));
    expect(res.status).toBe(202);
    const [, , opts] = runBuildJobMock.mock.calls.at(-1) as [unknown, string, { enableRename?: boolean }];
    expect(opts).toEqual({ enableRename: true });
  });

  it('continue never asks the runner to name', async () => {
    const { app, jobs } = makeRoutes();
    const job = seedJob(jobs, { status: 'paused_max_rounds' });
    const res = await app.request(request(`/build-jobs/${job.creationId}/continue`, 'POST'));
    expect(res.status).toBe(202);
    const [, , opts] = runBuildJobMock.mock.calls.at(-1) as [unknown, string, { enableRename?: boolean }];
    expect(opts.enableRename).toBeUndefined();
  });

  it('retry with a changed instruction renames and drops the stale explicit name', async () => {
    const { app, jobs, displayNames } = makeRoutes();
    const job = seedJob(jobs, { instruction: '原需求' });
    displayNames.set(job.creationId, '旧显式名');

    const res = await app.request(
      request(`/build-jobs/${job.creationId}/retry`, 'POST', { instruction: '修改后需求' }),
    );
    expect(res.status).toBe(202);
    const [, , opts] = runBuildJobMock.mock.calls.at(-1) as [unknown, string, { enableRename?: boolean }];
    expect(opts).toEqual({ enableRename: true });
    expect(displayNames.has(job.creationId)).toBe(false);
  });

  it('retry with a changed instruction uses the request name as the new placeholder', async () => {
    const { app, jobs, displayNames } = makeRoutes();
    const job = seedJob(jobs, { instruction: '原需求' });
    displayNames.set(job.creationId, '旧显式名');

    const res = await app.request(
      request(`/build-jobs/${job.creationId}/retry`, 'POST', {
        instruction: '修改后需求',
        name: '修改后需求',
      }),
    );
    expect(res.status).toBe(202);
    expect(displayNames.get(job.creationId)).toBe('修改后需求');
  });

  it('retry with the same instruction does not rename', async () => {
    const { app, jobs, displayNames } = makeRoutes();
    const job = seedJob(jobs, { instruction: '原需求' });
    displayNames.set(job.creationId, '旧显式名');

    const res = await app.request(
      request(`/build-jobs/${job.creationId}/retry`, 'POST', { instruction: '原需求' }),
    );
    expect(res.status).toBe(202);
    const [, , opts] = runBuildJobMock.mock.calls.at(-1) as [unknown, string, { enableRename?: boolean }];
    expect(opts.enableRename).toBeUndefined();
    // An unchanged retry keeps the operator's explicit name.
    expect(displayNames.get(job.creationId)).toBe('旧显式名');
  });

  it('retry without an instruction does not rename', async () => {
    const { app, jobs } = makeRoutes();
    const job = seedJob(jobs, { instruction: '原需求' });
    const res = await app.request(request(`/build-jobs/${job.creationId}/retry`, 'POST', {}));
    expect(res.status).toBe(202);
    const [, , opts] = runBuildJobMock.mock.calls.at(-1) as [unknown, string, { enableRename?: boolean }];
    expect(opts.enableRename).toBeUndefined();
  });
});
