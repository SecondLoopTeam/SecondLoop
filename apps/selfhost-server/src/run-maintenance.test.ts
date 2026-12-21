import { afterEach, describe, expect, it } from 'vitest';
import type { PgDatabase } from 'drizzle-orm/pg-core';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Dependencies } from './deps.js';
import { createApiRoutes } from './routes.js';
import { createRunMaintenance, type RunMaintenance } from './run-maintenance.js';
import {
  bytes,
  cleanupFixtures,
  countRows,
  insertRun,
  makeFixture,
  withDb,
  type FixtureDirs,
  type SqlClient,
} from '../test/run-lifecycle-support.js';

/**
 * Run retention + storage usage (Issue #52).
 *
 * These cases pin the policy resolution (per-workflow override → workspace default → built-in
 * 50/30), the two exemptions (`favorite`/`locked_at`), the workdir TTL sweep, the usage
 * readout and the four storage routes — all against a real Postgres schema and a real
 * local storage/workdir fixture.
 */

const WORKSPACE = 'ws-1';

function maintenance(db: PgDatabase<any>, dirs: FixtureDirs): RunMaintenance {
  return createRunMaintenance({
    db,
    storage: dirs.storage,
    workdirRoot: dirs.workdirRoot,
    workspaceId: WORKSPACE,
  });
}

function deps(db: PgDatabase<any>, dirs: FixtureDirs, runMaintenance: RunMaintenance): Dependencies {
  return {
    config: {
      workspaceId: WORKSPACE,
      workdirRoot: dirs.workdirRoot,
      signingSecret: 'secret',
      llm: { baseUrl: '', apiKey: '', defaultModel: 'gpt-4o-mini' },
      imageModel: 'gpt-image-2',
    },
    db,
    storage: dirs.storage,
    runMaintenance,
    auth: { verifyRequest: async () => ({ actorId: 'operator' }) },
  } as unknown as Dependencies;
}

afterEach(async () => {
  await cleanupFixtures();
});

async function makeWorkdir(dirs: FixtureDirs, runId: string, text = 'x'): Promise<string> {
  const dir = join(dirs.workdirRoot, `${runId}-n1-1-abc`);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'output.txt'), text, 'utf8');
  return dir;
}

describe('retention policy get/set', () => {
  it('returns null when nothing is configured', async () => {
    await withDb(async (db) => {
      const dirs = await makeFixture();
      const m = maintenance(db, dirs);
      expect(await m.retention.getRetention(WORKSPACE)).toBeNull();
    });
  });

  it('upserts a workspace default and a per-workflow override', async () => {
    await withDb(async (db) => {
      const dirs = await makeFixture();
      const m = maintenance(db, dirs);

      const global = await m.retention.setRetention({
        workspaceId: WORKSPACE,
        keepLastN: 8,
        keepDays: 14,
        workdirSuccessTtlHours: 6,
        workdirFailTtlHours: 48,
      });
      expect(global.keepLastN).toBe(8);
      expect(global.keepDays).toBe(14);
      expect(global.workdirSuccessTtlHours).toBe(6);
      expect(global.graphId).toBeUndefined();

      await m.retention.setRetention({ workspaceId: WORKSPACE, graphId: 'graph-x', keepLastN: 2 });
      const override = await m.retention.getRetention(WORKSPACE, 'graph-x');
      expect(override?.keepLastN).toBe(2);
      expect(override?.graphId).toBe('graph-x');
      // A workflow with no override falls back to the workspace default.
      const fallback = await m.retention.getRetention(WORKSPACE, 'graph-none');
      expect(fallback?.keepLastN).toBe(8);
    });
  });

  it('leaves omitted fields as-is on update', async () => {
    await withDb(async (db) => {
      const dirs = await makeFixture();
      const m = maintenance(db, dirs);
      await m.retention.setRetention({ workspaceId: WORKSPACE, keepLastN: 5, keepDays: 9 });
      const updated = await m.retention.setRetention({ workspaceId: WORKSPACE, permanent: true });
      expect(updated.permanent).toBe(true);
      // keepLastN/keepDays survive because they were omitted from the second call.
      expect(updated.keepLastN).toBe(5);
      expect(updated.keepDays).toBe(9);
    });
  });

  it('a first-time autoPrune opt-in keeps the built-in window instead of nulling it', async () => {
    // P1-3: flipping only the switch on a fresh workspace must not blank the retention window
    // or turn off `permanent` — the insert branch falls back to `BUILT_IN_POLICY`.
    await withDb(async (db) => {
      const dirs = await makeFixture();
      const m = maintenance(db, dirs);
      const policy = await m.retention.setRetention({
        workspaceId: WORKSPACE,
        autoPruneEnabled: true,
      });
      expect(policy.keepLastN).toBe(50);
      expect(policy.keepDays).toBe(30);
      expect(policy.permanent).toBe(true);
      expect(policy.autoPruneEnabled).toBe(true);
    });
  });
});

describe('non-destructive default', () => {
  it('boot prune deletes zero runs and zero workdirs when nothing is configured', async () => {
    await withDb(async (db, sql: SqlClient) => {
      const dirs = await makeFixture();
      const m = maintenance(db, dirs);
      // Old runs well past any default window, plus workdirs, and no saved policy at all.
      await insertRun(sql, { id: 'ancient-1', ageMs: 400 * 24 * 60 * 60 * 1000, updatedAgeMs: 400 * 24 * 60 * 60 * 1000 });
      await insertRun(sql, { id: 'ancient-2', ageMs: 400 * 24 * 60 * 60 * 1000, updatedAgeMs: 400 * 24 * 60 * 60 * 1000 });
      await makeWorkdir(dirs, 'ancient-1');
      await makeWorkdir(dirs, 'ancient-2');

      const result = await m.prune(new Date());

      expect(result).toEqual({ runsDeleted: 0, objectsDeleted: 0, bytesFreed: 0 });
      expect(await countRows(sql, 'runs', 'ancient-1')).toBe(1);
      expect(await countRows(sql, 'runs', 'ancient-2')).toBe(1);
      const { stat } = await import('node:fs/promises');
      expect(await stat(join(dirs.workdirRoot, 'ancient-1-n1-1-abc')).then(() => true).catch(() => false)).toBe(true);
      expect(await stat(join(dirs.workdirRoot, 'ancient-2-n1-1-abc')).then(() => true).catch(() => false)).toBe(true);
    });
  });

  it('does nothing until a saved policy opts in with autoPruneEnabled', async () => {
    await withDb(async (db, sql: SqlClient) => {
      const dirs = await makeFixture();
      const m = maintenance(db, dirs);
      // A saved policy that has NOT opted into auto-prune still leaves the sweep inert.
      await m.retention.setRetention({ workspaceId: WORKSPACE, keepLastN: 1, keepDays: null });
      await insertRun(sql, { id: 'r-old', ageMs: 30 * 24 * 60 * 60 * 1000 });
      await insertRun(sql, { id: 'r-new', ageMs: 0 });

      const inert = await m.pruneExpiredRuns(new Date());
      expect(inert.runsDeleted).toBe(0);

      // Opting in turns the same policy on. `permanent` is cleared explicitly because the
      // insert default now mirrors `BUILT_IN_POLICY` (permanent=true); a real caller that
      // wants the sweep supplies the full form.
      await m.retention.setRetention({
        workspaceId: WORKSPACE,
        autoPruneEnabled: true,
        permanent: false,
      });
      const active = await m.pruneExpiredRuns(new Date());
      expect(active.runsDeleted).toBe(1);
      expect(await countRows(sql, 'runs', 'r-old')).toBe(0);
      expect(await countRows(sql, 'runs', 'r-new')).toBe(1);
    });
  });
});

describe('pruneExpiredRuns', () => {
  it('keeps the newest N per workflow and exempts favorite/locked runs', async () => {
    await withDb(async (db, sql: SqlClient) => {
      const dirs = await makeFixture();
      const m = maintenance(db, dirs);
      await m.retention.setRetention({ workspaceId: WORKSPACE, keepLastN: 2, keepDays: null, permanent: false, autoPruneEnabled: true });

      // Five runs, oldest to newest by age; r-0 is oldest.
      for (let age = 4; age >= 0; age -= 1) {
        await insertRun(sql, { id: `r-${4 - age}`, ageMs: age * 24 * 60 * 60 * 1000 });
      }
      // Exempt an old one and another old one via locked.
      await sql`UPDATE runs SET favorite = true WHERE id = 'r-0'`;
      await sql`UPDATE runs SET locked_at = now() WHERE id = 'r-1'`;

      const result = await m.pruneExpiredRuns(new Date());

      // Newest two (r-3, r-4) kept by count; r-0 (favorite) and r-1 (locked) kept though old;
      // r-2 is the only one past the count and not exempt.
      expect(result.runsDeleted).toBe(1);
      expect(await countRows(sql, 'runs', 'r-2')).toBe(0);
      for (const kept of ['r-0', 'r-1', 'r-3', 'r-4']) {
        expect(await countRows(sql, 'runs', kept)).toBe(1);
      }
    });
  });

  it('deletes runs older than the day window', async () => {
    await withDb(async (db, sql: SqlClient) => {
      const dirs = await makeFixture();
      const m = maintenance(db, dirs);
      await m.retention.setRetention({ workspaceId: WORKSPACE, keepLastN: null, keepDays: 2, permanent: false, autoPruneEnabled: true });

      await insertRun(sql, { id: 'old', ageMs: 5 * 24 * 60 * 60 * 1000 });
      await insertRun(sql, { id: 'recent', ageMs: 1 * 24 * 60 * 60 * 1000 });

      const result = await m.pruneExpiredRuns(new Date());
      expect(result.runsDeleted).toBe(1);
      expect(await countRows(sql, 'runs', 'old')).toBe(0);
      expect(await countRows(sql, 'runs', 'recent')).toBe(1);
    });
  });

  it('keeps everything when the policy is permanent', async () => {
    await withDb(async (db, sql: SqlClient) => {
      const dirs = await makeFixture();
      const m = maintenance(db, dirs);
      await m.retention.setRetention({ workspaceId: WORKSPACE, keepLastN: 1, permanent: true, autoPruneEnabled: true });
      for (let i = 0; i < 4; i += 1) {
        await insertRun(sql, { id: `p-${i}`, ageMs: i * 24 * 60 * 60 * 1000 });
      }
      const result = await m.pruneExpiredRuns(new Date());
      expect(result.runsDeleted).toBe(0);
      expect(await countRows(sql, 'runs', 'p-3')).toBe(1);
    });
  });

  it('never deletes a run that has not reached a terminal state', async () => {
    // P0-2: only succeeded/failed/aborted runs are candidates. A running/waiting_approval
    // run past the window must survive — deleting it would kill a live workdir/container.
    await withDb(async (db, sql: SqlClient) => {
      const dirs = await makeFixture();
      const m = maintenance(db, dirs);
      await m.retention.setRetention({
        workspaceId: WORKSPACE,
        keepLastN: 0,
        keepDays: null,
        permanent: false,
        autoPruneEnabled: true,
      });
      const old = 5 * 24 * 60 * 60 * 1000;
      await insertRun(sql, { id: 'r-running', status: 'running', ageMs: old });
      await insertRun(sql, { id: 'r-waiting', status: 'waiting_approval', ageMs: old });
      await insertRun(sql, { id: 'r-queued', status: 'queued', ageMs: old });
      await insertRun(sql, { id: 'r-done', status: 'succeeded', ageMs: old });

      const result = await m.pruneExpiredRuns(new Date());
      expect(result.runsDeleted).toBe(1);
      expect(await countRows(sql, 'runs', 'r-done')).toBe(0);
      for (const kept of ['r-running', 'r-waiting', 'r-queued']) {
        expect(await countRows(sql, 'runs', kept)).toBe(1);
      }
    });
  });
});

describe('pruneTempDirs', () => {
  it('reaps aged-out workdirs on the success/fail clock but keeps fresh and locked ones', async () => {
    await withDb(async (db, sql: SqlClient) => {
      const dirs = await makeFixture();
      const m = maintenance(db, dirs);
      // Opt the workspace into the sweep with the default workdir TTLs (24h success / 168h fail).
      await m.retention.setRetention({ workspaceId: WORKSPACE, autoPruneEnabled: true });

      // Production run ids are UUIDs; the workdir prefix match is only trusted for those, so a
      // non-UUID demo id would (correctly) delete nothing here.
      const ids = {
        'ok-old': '11111111-1111-4111-8111-111111111111',
        'ok-fresh': '22222222-2222-4222-8222-222222222222',
        'fail-old': '33333333-3333-4333-8333-333333333333',
        'fail-fresh': '44444444-4444-4444-8444-444444444444',
        'locked-old': '55555555-5555-4555-8555-555555555555',
      } as const;

      const day = 24 * 60 * 60 * 1000;
      await insertRun(sql, { id: ids['ok-old'], status: 'succeeded', updatedAgeMs: 25 * 60 * 60 * 1000 });
      await insertRun(sql, { id: ids['ok-fresh'], status: 'succeeded', updatedAgeMs: 60 * 60 * 1000 });
      await insertRun(sql, { id: ids['fail-old'], status: 'failed', updatedAgeMs: 8 * day });
      await insertRun(sql, { id: ids['fail-fresh'], status: 'failed', updatedAgeMs: 1 * day });
      await insertRun(sql, { id: ids['locked-old'], status: 'succeeded', updatedAgeMs: 30 * day, locked: true });

      for (const id of Object.values(ids)) {
        await makeWorkdir(dirs, id);
      }

      const result = await m.pruneTempDirs(new Date());
      expect(result.bytesFreed).toBeGreaterThan(0);

      const exists = async (id: string): Promise<boolean> => {
        const { stat } = await import('node:fs/promises');
        return stat(join(dirs.workdirRoot, `${id}-n1-1-abc`))
          .then(() => true)
          .catch(() => false);
      };
      expect(await exists(ids['ok-old'])).toBe(false);
      expect(await exists(ids['fail-old'])).toBe(false);
      expect(await exists(ids['ok-fresh'])).toBe(true);
      expect(await exists(ids['fail-fresh'])).toBe(true);
      expect(await exists(ids['locked-old'])).toBe(true);
    });
  });
});

describe('usage', () => {
  it('reports artifact bytes, workdir bytes and the history run count', async () => {
    await withDb(async (db, sql: SqlClient) => {
      const dirs = await makeFixture();
      const m = maintenance(db, dirs);
      await dirs.storage.putObject(`artifacts/run-a/n/1/out.md`, bytes('hello'), 'text/markdown');
      await dirs.storage.putObject(`ws/${WORKSPACE}/runs/run-b/container.log`, bytes('abc'), 'text/plain');
      await insertRun(sql, { id: 'run-a' });
      await insertRun(sql, { id: 'run-b' });
      await makeWorkdir(dirs, 'run-a', 'zz');

      const usage = await m.usage(WORKSPACE);
      expect(usage.artifactObjects).toBe(1);
      expect(usage.artifactBytes).toBe(5);
      expect(usage.tempWorkdirDirs).toBe(1);
      expect(usage.tempWorkdirBytes).toBeGreaterThan(0);
      expect(usage.historyRuns).toBe(2);
      // total includes the workspace run object (3 bytes) too.
      expect(usage.totalBytes).toBe(5 + 3 + usage.tempWorkdirBytes);
    });
  });

  it('does not fold another tenant\'s legacy objects into this workspace footprint', async () => {
    // P2-1: the legacy `artifacts/` / `runs/` roots have no workspace segment. Objects that
    // belong to a run of a different workspace must not inflate this tenant's totals; they are
    // reported as legacy/unattributed instead.
    await withDb(async (db, sql: SqlClient) => {
      const dirs = await makeFixture();
      const m = maintenance(db, dirs);
      // Mine (ws-1) vs another tenant's run (ws-2), both written under the legacy root.
      await insertRun(sql, { id: 'mine-run' });
      await insertRun(sql, { id: 'other-run', workspaceId: 'ws-2' });
      await dirs.storage.putObject(`artifacts/mine-run/n/1/out.md`, bytes('hello'), 'text/markdown');
      await dirs.storage.putObject(`artifacts/other-run/n/1/out.md`, bytes('xyz'), 'text/markdown');
      // A legacy run object whose run no longer exists is also unattributable.
      await dirs.storage.putObject(`runs/ghost/container.log`, bytes('zz'), 'text/plain');

      const usage = await m.usage(WORKSPACE);
      expect(usage.artifactObjects).toBe(1);
      expect(usage.artifactBytes).toBe(5);
      // ws-2's artifact + the ghost run object are unattributed, not counted.
      expect(usage.legacyUnattributedObjects).toBe(2);
      expect(usage.legacyUnattributedBytes).toBe(3 + 2);
      expect(usage.totalBytes).toBe(5);
    });
  });
});

describe('storage routes', () => {
  function app(db: PgDatabase<any>, dirs: FixtureDirs, m: RunMaintenance) {
    return createApiRoutes(deps(db, dirs, m));
  }

  it('GET /storage/usage returns the footprint', async () => {
    await withDb(async (db, sql: SqlClient) => {
      const dirs = await makeFixture();
      const m = maintenance(db, dirs);
      await insertRun(sql, { id: 'r1' });
      const response = await app(db, dirs, m).request(new Request('http://127.0.0.1/storage/usage'));
      expect(response.status).toBe(200);
      const body = (await response.json()) as { historyRuns: number };
      expect(body.historyRuns).toBe(1);
    });
  });

  it('GET /storage/retention returns the built-in default when unset', async () => {
    await withDb(async (db) => {
      const dirs = await makeFixture();
      const m = maintenance(db, dirs);
      const response = await app(db, dirs, m).request(new Request('http://127.0.0.1/storage/retention'));
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        keepLastN: number;
        keepDays: number;
        permanent: boolean;
        autoPruneEnabled: boolean;
      };
      expect(body.keepLastN).toBe(50);
      expect(body.keepDays).toBe(30);
      // Default is non-destructive: no auto-prune, effectively pinned.
      expect(body.autoPruneEnabled).toBe(false);
      expect(body.permanent).toBe(true);
    });
  });

  it('PUT /storage/retention persists and returns the policy', async () => {
    await withDb(async (db) => {
      const dirs = await makeFixture();
      const m = maintenance(db, dirs);
      const response = await app(db, dirs, m).request(
        new Request('http://127.0.0.1/storage/retention', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ keepLastN: 3, keepDays: 7, autoPruneEnabled: true }),
        }),
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        keepLastN: number;
        keepDays: number;
        autoPruneEnabled: boolean;
      };
      expect(body.keepLastN).toBe(3);
      expect(body.keepDays).toBe(7);
      expect(body.autoPruneEnabled).toBe(true);
    });
  });

  it('PUT /storage/retention rejects negative/decimal/non-numeric integers with 400', async () => {
    await withDb(async (db) => {
      const dirs = await makeFixture();
      const m = maintenance(db, dirs);
      const route = app(db, dirs, m);
      const put = (body: Record<string, unknown>) =>
        route.request(
          new Request('http://127.0.0.1/storage/retention', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          }),
        );
      for (const body of [
        { keepLastN: -1 },
        { keepDays: 1.5 },
        { keepLastN: 'ten' },
        { workdirSuccessTtlHours: -2 },
      ]) {
        const response = await put(body);
        expect(response.status).toBe(400);
        const json = (await response.json()) as { code?: string };
        expect(json.code).toBe('invalid_retention_value');
      }
    });
  });

  it('PUT /storage/retention refuses the wipes-everything 0/null combination when autoPrune is on', async () => {
    await withDb(async (db) => {
      const dirs = await makeFixture();
      const m = maintenance(db, dirs);
      const route = app(db, dirs, m);
      const put = (body: Record<string, unknown>) =>
        route.request(
          new Request('http://127.0.0.1/storage/retention', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          }),
        );

      // Both windows 0 while the sweep is on = clear all history.
      const zeros = await put({ keepLastN: 0, keepDays: 0, autoPruneEnabled: true });
      expect(zeros.status).toBe(400);
      expect(((await zeros.json()) as { code?: string }).code).toBe('retention_wipes_all');

      // Both explicitly cleared while turning the sweep on.
      const nulls = await put({ keepLastN: null, keepDays: null, autoPruneEnabled: true });
      expect(nulls.status).toBe(400);

      // A single dimension kept is safe.
      const ok = await put({ keepLastN: 5, keepDays: null, autoPruneEnabled: true });
      expect(ok.status).toBe(200);
    });
  });

  it('PUT /storage/retention keeps the built-in window when only autoPrune is flipped on', async () => {
    await withDb(async (db) => {
      const dirs = await makeFixture();
      const m = maintenance(db, dirs);
      const response = await app(db, dirs, m).request(
        new Request('http://127.0.0.1/storage/retention', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ autoPruneEnabled: true }),
        }),
      );
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        keepLastN: number;
        keepDays: number;
      };
      expect(body.keepLastN).toBe(50);
      expect(body.keepDays).toBe(30);
    });
  });

  it('POST /storage/cleanup dispatches to the requested mode and validates it', async () => {
    await withDb(async (db, sql: SqlClient) => {
      const dirs = await makeFixture();
      const m = maintenance(db, dirs);
      await m.retention.setRetention({ workspaceId: WORKSPACE, autoPruneEnabled: true });
      const runId = '66666666-6666-4666-8666-666666666666';
      await insertRun(sql, { id: runId, status: 'succeeded', updatedAgeMs: 48 * 60 * 60 * 1000 });
      await makeWorkdir(dirs, runId);
      const route = app(db, dirs, m);

      const bad = await route.request(
        new Request('http://127.0.0.1/storage/cleanup', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ mode: 'nope' }),
        }),
      );
      expect(bad.status).toBe(400);

      const ok = await route.request(
        new Request('http://127.0.0.1/storage/cleanup', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ mode: 'temp_dirs' }),
        }),
      );
      expect(ok.status).toBe(200);
      const body = (await ok.json()) as { bytesFreed: number };
      expect(body.bytesFreed).toBeGreaterThan(0);
    });
  });
});
