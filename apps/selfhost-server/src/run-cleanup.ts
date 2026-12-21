import { readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { eq, sql } from 'drizzle-orm';
import type { StoragePort } from '@secondloop/core';
import type { RepositoryDb } from '@secondloop/db';
import {
  activeJobs,
  approvals,
  artifacts,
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
  await db.delete(skillRunInsights).where(eq(skillRunInsights.runId, runId));
  await db.delete(nodeExecutions).where(eq(nodeExecutions.runId, runId));
  await deleteRunItemsIfPresent(db, runId);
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

/**
 * Remove every host workdir a run left behind. A job id is
 * `<runId>-<nodeId>-<attempt>-<time>-<noise>` (see `sandbox.newJobId`), so its workdir is
 * always named with the run id as a prefix — the "existing convention" the issue points at.
 */
export async function deleteRunWorkdirs(
  workdirRoot: string,
  runId: string,
): Promise<{ workdirsDeleted: number; bytesFreed: number }> {
  const entries = await readdir(workdirRoot, { withFileTypes: true }).catch(() => []);
  let workdirsDeleted = 0;
  let bytesFreed = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (!entry.name.startsWith(`${runId}-`)) continue;
    const dir = join(workdirRoot, entry.name);
    bytesFreed += await directorySize(dir);
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    workdirsDeleted += 1;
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
  const workdirs = await deleteRunWorkdirs(options.workdirRoot, runId);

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
