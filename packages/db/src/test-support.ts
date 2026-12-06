import type { BlackboardSnapshot, GraphIR } from '@secondloop/core';
import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/postgres-js';
import type { PgDatabase } from 'drizzle-orm/pg-core';
import postgres from 'postgres';

/**
 * Test database bootstrap for the store suites.
 *
 * Each call gets a throwaway schema instead of `public`. The suites create their tables from
 * the DDL below rather than from the migration files, and vitest runs test files in
 * parallel: two files sharing `public` would drop each other's tables mid-run, and a table
 * left over from an earlier run would keep a pre-`0004` shape that no `IF NOT EXISTS` can
 * repair.
 */

const DDL = [
  `CREATE TABLE "workbench_drafts" (
    "workspace_id" text NOT NULL,
    "graph_id" text NOT NULL,
    "graph" jsonb NOT NULL,
    "blackboard" jsonb NOT NULL,
    "positions" jsonb DEFAULT '{}'::jsonb NOT NULL,
    "revision" integer DEFAULT 1 NOT NULL,
    "undo_seq" integer DEFAULT 0 NOT NULL,
    "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT "workbench_drafts_workspace_id_graph_id_pk" PRIMARY KEY("workspace_id","graph_id")
  )`,
  `CREATE TABLE "workbench_undo" (
    "workspace_id" text NOT NULL,
    "graph_id" text NOT NULL,
    "seq" integer NOT NULL,
    "graph" jsonb NOT NULL,
    "blackboard" jsonb NOT NULL,
    "positions" jsonb DEFAULT '{}'::jsonb NOT NULL,
    "revision" integer NOT NULL,
    "label" text NOT NULL,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT "workbench_undo_workspace_id_graph_id_seq_pk" PRIMARY KEY("workspace_id","graph_id","seq")
  )`,
  `CREATE TABLE "workflows" (
    "workspace_id" text NOT NULL,
    "graph_id" text NOT NULL,
    "name" text NOT NULL,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT "workflows_workspace_id_graph_id_pk" PRIMARY KEY("workspace_id","graph_id")
  )`,
  `CREATE INDEX "workflows_workspace_updated_idx" ON "workflows" USING btree ("workspace_id","updated_at")`,
];

export type TestDb = PgDatabase<any>;

export function testDatabaseUrl(): string {
  return (
    process.env.SECONDLOOP_TEST_DATABASE_URL ??
    'postgres://secondloop:secondloop@127.0.0.1:55432/secondloop'
  );
}

export async function withDb<T>(run: (db: TestDb) => Promise<T>): Promise<T> {
  const schema = `db_test_${randomUUID().replaceAll('-', '')}`;
  const client = postgres(testDatabaseUrl(), { max: 1 });
  try {
    await client.unsafe(`CREATE SCHEMA "${schema}"`);
    await client.unsafe(`SET search_path TO "${schema}"`);
    for (const statement of DDL) {
      await client.unsafe(statement);
    }
    return await run(drizzle(client) as unknown as TestDb);
  } finally {
    await client.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await client.end({ timeout: 5 });
  }
}

/** `version` is the marker a test reads back to tell one saved state from another. */
export function testGraph(version: number): GraphIR {
  return { graphId: 'graph-a', version, nodes: [], edges: [], blackboardSchemaVersion: 1 };
}

export function testBlackboard(): BlackboardSnapshot {
  return { version: 1, contentHash: 'h', entries: {}, assetUris: {} };
}
