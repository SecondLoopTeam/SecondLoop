import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PgDatabase } from 'drizzle-orm/pg-core';
import { sql as drizzleSql, type SQL } from 'drizzle-orm';
import { createLocalStorage, createPgliteDatabaseRuntime } from '@secondloop/adapters-selfhost';

/**
 * Shared embedded PGlite + storage fixture for the run-lifecycle suites.
 *
 * Each `withDb` call gets its own throwaway in-memory PGlite database migrated from the real
 * `packages/db/migrations` journal, plus tests create their own temporary storage/workdir
 * roots via `makeFixture()`. This is support code, not a test: it lives under `test/` so
 * vitest does not try to run it.
 */

const MIGRATIONS_DIR = fileURLToPath(new URL('../../../packages/db/migrations', import.meta.url));

export interface SqlClient {
  <Row = Record<string, unknown>[]>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<Row>;
  unsafe<Row = Record<string, unknown>[]>(text: string): Promise<Row>;
}

function buildSqlTag(db: PgDatabase<any>): SqlClient {
  const execute = async (query: SQL): Promise<Record<string, unknown>[]> => {
    const result = await (
      db as unknown as { execute(query: SQL): Promise<unknown> }
    ).execute(query);
    if (Array.isArray(result)) return result as Record<string, unknown>[];
    const wrapped = result as { rows?: Record<string, unknown>[] };
    return wrapped.rows ?? [];
  };
  const tag = (<Row = Record<string, unknown>[]>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<Row> =>
    execute(drizzleSql(strings, ...values)) as unknown as Promise<Row>) as SqlClient;
  tag.unsafe = <Row = Record<string, unknown>[]>(text: string): Promise<Row> =>
    execute(drizzleSql.raw(text)) as unknown as Promise<Row>;
  return tag;
}

export async function withDb<T>(
  run: (db: PgDatabase<any>, sqlClient: SqlClient) => Promise<T>,
): Promise<T> {
  const runtime = await createPgliteDatabaseRuntime({
    dataDir: 'memory://',
    migrationsDir: MIGRATIONS_DIR,
  });
  await runtime.migrate();
  try {
    const db = runtime.db as unknown as PgDatabase<any>;
    return await run(db, buildSqlTag(db));
  } finally {
    await runtime.close();
  }
}

export interface InsertRunInput {
  id: string;
  workspaceId?: string;
  graphId?: string;
  status?: string;
  favorite?: boolean;
  locked?: boolean;
  /** Created-at age, in milliseconds before `now`, for retention ordering. */
  ageMs?: number;
  /** Explicit created_at/updated_at age for the *settle* timestamp used by workdir TTL. */
  updatedAgeMs?: number;
}

const emptyGraph = { graphId: 'graph-1', version: 1, blackboardSchemaVersion: 1, nodes: [], edges: [] };
const emptyBlackboard = { version: 1, contentHash: 'h', entries: {}, assetUris: {} };

export async function insertRun(sqlClient: SqlClient, input: InsertRunInput): Promise<void> {
  const graphId = input.graphId ?? 'graph-1';
  const createdAt = new Date(Date.now() - (input.ageMs ?? 0));
  const updatedAt =
    input.updatedAgeMs === undefined ? createdAt : new Date(Date.now() - input.updatedAgeMs);
  await sqlClient`
    INSERT INTO runs (id, workspace_id, graph_id, graph_version, graph_snapshot, blackboard_snapshot,
      status, favorite, locked_at, created_at, updated_at)
    VALUES (${input.id}, ${input.workspaceId ?? 'ws-1'}, ${graphId}, 1,
      ${JSON.stringify({ ...emptyGraph, graphId })}::jsonb, ${JSON.stringify(emptyBlackboard)}::jsonb,
      ${input.status ?? 'succeeded'}, ${input.favorite ?? false},
      CASE WHEN ${input.locked === true} THEN now() ELSE NULL END,
      ${createdAt.toISOString()}::timestamptz, ${updatedAt.toISOString()}::timestamptz)
  `;
}

export async function countRows(
  sqlClient: SqlClient,
  table: string,
  runId: string,
): Promise<number> {
  const column = table === 'runs' ? 'id' : 'run_id';
  const rows = await sqlClient.unsafe(
    `SELECT count(*)::int AS n FROM "${table}" WHERE ${column} = '${runId}'`,
  );
  return Number((rows[0] as unknown as { n: number }).n);
}

export interface FixtureDirs {
  base: string;
  storageRoot: string;
  workdirRoot: string;
  storage: ReturnType<typeof createLocalStorage>;
}

const openFixtures: string[] = [];

export async function makeFixture(): Promise<FixtureDirs> {
  const base = await mkdtemp(join(tmpdir(), 'sl-run-'));
  openFixtures.push(base);
  const storageRoot = join(base, 'storage');
  const workdirRoot = join(base, 'workdirs');
  await mkdir(storageRoot, { recursive: true });
  await mkdir(workdirRoot, { recursive: true });
  const storage = createLocalStorage({
    storageRoot,
    publicBaseUrl: 'http://127.0.0.1',
    signingSecret: 'secret',
    defaultTtlSec: 60,
  });
  return { base, storageRoot, workdirRoot, storage };
}

export async function cleanupFixtures(): Promise<void> {
  for (const dir of openFixtures.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Bytes helper for storage `putObject`, which takes an ArrayBuffer (not a Uint8Array). */
export function bytes(text: string): ArrayBuffer {
  return new TextEncoder().encode(text).buffer as ArrayBuffer;
}
