import { readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { eq, sql } from 'drizzle-orm';
import type { StoragePort } from '@secondloop/core';
import type { RepositoryDb } from '@secondloop/db';
import {
  activeJobs,
  approvals,
  artifacts,
  browserSessions,
  canvasEvents,
  nodeExecutions,
  runs,
  sandboxResults,
  skillRunInsights,
} from '@secondloop/db/schema';

/**
 * The one run cascade (Issue #52).
 *
 * A run owns rows in seven tables plus a tree of storage objects and a host workdir. There is
 * no foreign key cascade in this schema (the tables never declared one, and `db.transaction()`
 * is unavailable on the neon-http path), so deletion is an ordered list of idempotent single
 * statements followed by the `runs` row itself. This module is the single implementation the
 * per-run DELETE, the workflow delete and the retention sweep all call, so they cannot drift.
 */

export interface RunCleanupOptions {
  db: RepositoryDb;
  storage: StoragePort;
  /** Host directory holding one subdirectory per job (`workdirs/<jobId>`). */
  workdirRoot: string;
}

export interface RunCleanupResult {
  /** Rows removed from `runs` (1 when the run existed, 0 when it was already gone). */
  runsDeleted: number;
  /** Storage objects removed across both the workspace and legacy prefixes. */
  objectsDeleted: number;
  /** Bytes reclaimed from storage objects + host workdirs. */
  bytesFreed: number;
  /** Host workdir directories removed. */
  workdirsDeleted: number;
}

/**
 * Delete a run's child rows in dependency order, then the run row.
 *
 * `node_executions` is included even though the issue's table list names only the event/result
 * tables: it is a per-run cache keyed by `(run_id, node_id)`, so leaving it behind would orphan
 * every retried node's cache row against a run that no longer exists. `run_items` is deleted
 * defensively — the table only exists after milestone B0, so on stage-A databases the statement
 * is skipped when Postgres reports the relation missing.
 */
async function deleteRunChildRows(db: RepositoryDb, runId: string): Promise<void> {
  await db.delete(canvasEvents).where(eq(canvasEvents.runId, runId));
  await db.delete(artifacts).where(eq(artifacts.runId, runId));
  await db.delete(sandboxResults).where(eq(sandboxResults.runId, runId));
  await db.delete(approvals).where(eq(approvals.runId, runId));
  await db.delete(activeJobs).where(eq(activeJobs.runId, runId));
  // Browser sessions keyed to a workflow step carry `run_id`; a finished step's session is
  // released but its row can linger, so it is removed here or it outlives the run forever.
  await db.delete(browserSessions).where(eq(browserSessions.runId, runId));
  await db.delete(skillRunInsights).where(eq(skillRunInsights.runId, runId));
  await db.delete(nodeExecutions).where(eq(nodeExecutions.runId, runId));
  await deleteRunItemsIfPresent(db, runId);
  await deleteRunEvolutionRowsIfPresent(db, runId);
}

/** Postgres `undefined_table` — a relation that does not exist yet (e.g. pre-B0 `run_items`). */
function isUndefinedTable(error: unknown): boolean {
  let current: unknown = error;
  // Drizzle wraps driver errors, so the Postgres code lives on `.cause` (possibly nested).
  for (let depth = 0; depth < 5 && current !== null && current !== undefined; depth += 1) {
    if (typeof current === 'object' && (current as { code?: unknown }).code === '42P01') {
      return true;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/** Delete `run_items` for a run when that (milestone-B0) table exists; a no-op otherwise. */
async function deleteRunItemsIfPresent(db: RepositoryDb, runId: string): Promise<void> {
  try {
    await db.execute(sql`DELETE FROM run_items WHERE run_id = ${runId}`);
  } catch (error) {
    if (isUndefinedTable(error)) return;
    throw error;
  }
}

/**
 * Delete a run's evolution-side rows: its runtime variant overrides, its single-writer claim
 * and its absorb queue (Issue #52 stage B, WP-B4).
 *
 * All three are keyed by `run_id` and hold nothing worth keeping once the run is gone — an
 * override for a pruned run would resurrect a variant into a later run's lookup, and a stale
 * claim holds a lease no one will release. Skipped when the tables do not exist yet (a
 * database migrated up to 0017), like `run_items` above.
 */
async function deleteRunEvolutionRowsIfPresent(db: RepositoryDb, runId: string): Promise<void> {
  for (const statement of [
    sql`DELETE FROM run_node_variant_overrides WHERE run_id = ${runId}`,
    sql`DELETE FROM skill_evolution_claims WHERE run_id = ${runId}`,
    sql`DELETE FROM skill_evolution_absorb_pool WHERE run_id = ${runId}`,
    // Issue #52 stage B review P2-2: the per-node auto-release toggle is run-owned too. Missing
    // it left rows behind for a pruned run id and made the cascade test's table list a lie.
    sql`DELETE FROM run_node_auto_release WHERE run_id = ${runId}`,
  ]) {
    try {
      await db.execute(statement);
    } catch (error) {
      // Each statement is independent: a database migrated up to an earlier milestone is
      // missing *some* of these tables, and bailing out on the first one would leave the run's
      // rows in the tables it does have.
      if (isUndefinedTable(error)) continue;
      throw error;
    }
  }
}

/** The storage-key prefixes a run's objects may live under: workspace-namespaced and legacy. */
export function runObjectPrefixes(workspaceId: string, runId: string): string[] {
  return [
    // The workspace-namespaced prefixes only make sense with a real id; an empty id would
    // produce a `ws//...` key the storage adapter (rightly) rejects, so it is omitted.
    ...(workspaceId === ''
      ? []
      : [`ws/${workspaceId}/runs/${runId}/`, `ws/${workspaceId}/artifacts/${runId}/`]),
    // Legacy layout: objects written before the workspace prefix (still read by the adapter).
    `runs/${runId}/`,
    `artifacts/${runId}/`,
  ];
}

async function deleteRunObjects(
  storage: StoragePort,
  workspaceId: string,
  runId: string,
): Promise<{ objectsDeleted: number; bytesFreed: number }> {
  let objectsDeleted = 0;
  let bytesFreed = 0;
  for (const prefix of runObjectPrefixes(workspaceId, runId)) {
    // List first so the byte total is the real footprint; `deleteObjects` only reports a count.
    const objects = await storage.listObjects(prefix);
    if (objects.length === 0) continue;
    bytesFreed += objects.reduce((sum, object) => sum + object.size, 0);
    objectsDeleted += await storage.deleteObjects({ prefix });
  }
  return { objectsDeleted, bytesFreed };
}

/** Recursive byte size of a directory (best-effort; 0 when it cannot be read). */
export async function directorySize(dir: string): Promise<number> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => null);
  if (entries === null) return 0;
  let total = 0;
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      total += await directorySize(path);
    } else if (entry.isFile()) {
      const info = await stat(path).catch(() => null);
      if (info !== null) total += info.size;
    }
  }
  return total;
}

/** Canonical UUID (any version). Production run ids are UUIDs; test/demo ids are not. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Remove every host workdir a run left behind. A job id is
 * `<runId>-<nodeId>-<attempt>-<time>-<noise>` (see `sandbox.newJobId`), so a workdir is named
 * with the run id as a prefix — but that prefix is ambiguous when one run id is a strict
 * prefix of another (`run-1` vs `run-1-2`). A UUID's fixed length makes it impossible for a
 * different run id to extend it, so the prefix path is only trusted for a UUID run id.
 * Callers that only have a non-UUID id must pass the exact `jobIds` they own (from
 * `active_jobs`) so a sibling's workdir can never be caught by the prefix.
 *
 * A `rm` that fails reclaims nothing, so it is not counted in `workdirsDeleted`/`bytesFreed`;
 * otherwise a retry would report bytes it never freed.
 */
export async function deleteRunWorkdirs(
  workdirRoot: string,
  runId: string,
  jobIds: readonly string[] = [],
): Promise<{ workdirsDeleted: number; bytesFreed: number }> {
  const safeId = runId.trim();
  if (safeId === '' || safeId !== runId || /[\\/]/.test(safeId) || safeId.includes('..')) {
    return { workdirsDeleted: 0, bytesFreed: 0 };
  }
  const owned = new Set(jobIds);
  const prefix = `${safeId}-`;
  const prefixAllowed = UUID_RE.test(safeId);

  const entries = await readdir(workdirRoot, { withFileTypes: true }).catch(() => []);
  let workdirsDeleted = 0;
  let bytesFreed = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const belongs = owned.has(entry.name) || (prefixAllowed && entry.name.startsWith(prefix));
    if (!belongs) continue;
    const dir = join(workdirRoot, entry.name);
    const size = await directorySize(dir);
    try {
      await rm(dir, { recursive: true, force: true });
      workdirsDeleted += 1;
      bytesFreed += size;
    } catch {
      // Leave it for the next sweep rather than reporting bytes that are still on disk.
    }
  }
  return { workdirsDeleted, bytesFreed };
}

/**
 * Delete exactly one run: its storage objects and host workdirs first (idempotent under a
 * retry), then its child rows and finally the run row. Returns what was reclaimed. The caller
 * is responsible for any policy check (e.g. refusing a locked run) — this helper deletes.
 */
export async function deleteRunCascade(
  options: RunCleanupOptions,
  runId: string,
): Promise<RunCleanupResult> {
  const existing = await options.db
    .select({ workspaceId: runs.workspaceId })
    .from(runs)
    .where(eq(runs.id, runId))
    .limit(1);
  const workspaceId = existing[0]?.workspaceId;

  // Objects: a run whose row is already gone has no workspace id, but its legacy
  // `runs/<runId>/` and `artifacts/<runId>/` prefixes are still reachable by runId alone.
  const objects =
    workspaceId === undefined
      ? await deleteRunObjects(options.storage, '', runId)
      : await deleteRunObjects(options.storage, workspaceId, runId);
  // Exact job ids for the workdirs, so a non-UUID run id (demo/test) cannot prefix-match a
  // sibling (`run-1` vs `run-1-2`). UUID runs still fall back to the safe prefix in
  // `deleteRunWorkdirs` for completed jobs whose `active_jobs` row is already gone.
  const jobRows = await options.db
    .select({ jobId: activeJobs.jobId })
    .from(activeJobs)
    .where(eq(activeJobs.runId, runId));
  const workdirs = await deleteRunWorkdirs(
    options.workdirRoot,
    runId,
    jobRows.map((row) => row.jobId),
  );

  await deleteRunChildRows(options.db, runId);
  const deleted = await options.db
    .delete(runs)
    .where(eq(runs.id, runId))
    .returning({ id: runs.id });

  return {
    runsDeleted: deleted.length,
    objectsDeleted: objects.objectsDeleted,
    bytesFreed: objects.bytesFreed + workdirs.bytesFreed,
    workdirsDeleted: workdirs.workdirsDeleted,
  };
}
