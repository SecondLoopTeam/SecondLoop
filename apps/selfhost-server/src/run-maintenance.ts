import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { and, count, eq, inArray, sql } from 'drizzle-orm';
import type {
  PruneResult,
  RetentionPolicy,
  RetentionPolicyPort,
  RetentionUsage,
  SetRetentionParams,
  StoragePort,
} from '@secondloop/core';
import type { RepositoryDb } from '@secondloop/db';
import { runRetentionSettings, runs } from '@secondloop/db/schema';
import { deleteRunCascade, deleteRunWorkdirs, directorySize } from './run-cleanup.js';

/**
 * Run retention + workdir reaping (Issue #52 milestone 1, stage A).
 *
 * This is the local implementation of the `RetentionPolicyPort` staged in WP-A0 plus the
 * background `prune` sweep (registered once at boot and hourly from `main.ts`, mirroring
 * `buildJobs.prune`). It must never call `db.transaction()`: every deletion is an ordered,
 * idempotent single statement (see `run-cleanup`).
 *
 * The policy resolves as: a per-workflow override (`run_retention_settings.graph_id = <id>`)
 * if present, else the workspace-global default (`graph_id = ''`), else the built-in default
 * below (keep the newest 50 runs or anything from the last 30 days). `favorite` and
 * `locked_at` runs are always kept. Workdirs are reaped separately on a shorter clock
 * (success 24h / failure 7d) because the durable artifacts and logs already live elsewhere.
 */

/** Built-in policy when neither a workflow nor a workspace default has been configured. */
const DEFAULT_KEEP_LAST_N = 50;
const DEFAULT_KEEP_DAYS = 30;
const DEFAULT_WORKDIR_SUCCESS_TTL_HOURS = 24;
const DEFAULT_WORKDIR_FAIL_TTL_HOURS = 168;

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

interface ResolvedPolicy {
  keepLastN: number | null;
  keepDays: number | null;
  permanent: boolean;
  autoPruneEnabled: boolean;
  workdirSuccessTtlHours: number;
  workdirFailTtlHours: number;
}

/**
 * The effective policy when nothing has been saved. Deliberately **non-destructive**: the
 * sweep is disabled (`autoPruneEnabled: false`) and the scope is pinned (`permanent: true`),
 * so a workspace that never configured retention keeps every run, artifact and workdir.
 */
const BUILT_IN_POLICY: ResolvedPolicy = {
  keepLastN: DEFAULT_KEEP_LAST_N,
  keepDays: DEFAULT_KEEP_DAYS,
  permanent: true,
  autoPruneEnabled: false,
  workdirSuccessTtlHours: DEFAULT_WORKDIR_SUCCESS_TTL_HOURS,
  workdirFailTtlHours: DEFAULT_WORKDIR_FAIL_TTL_HOURS,
};

type RetentionRow = typeof runRetentionSettings.$inferSelect;

function rowToPolicy(row: RetentionRow): RetentionPolicy {
  return {
    workspaceId: row.workspaceId,
    ...(row.graphId === '' ? {} : { graphId: row.graphId }),
    keepLastN: row.keepLastN ?? null,
    keepDays: row.keepDays ?? null,
    permanent: row.permanent,
    autoPruneEnabled: row.autoPruneEnabled,
    workdirSuccessTtlHours: row.workdirSuccessTtlHours,
    workdirFailTtlHours: row.workdirFailTtlHours,
    updatedAt: row.updatedAt,
  };
}

function rowToResolved(row: RetentionRow): ResolvedPolicy {
  return {
    keepLastN: row.keepLastN ?? null,
    keepDays: row.keepDays ?? null,
    permanent: row.permanent,
    autoPruneEnabled: row.autoPruneEnabled,
    workdirSuccessTtlHours: row.workdirSuccessTtlHours,
    workdirFailTtlHours: row.workdirFailTtlHours,
  };
}

/** The policy a workspace-global default row would answer with when none is configured. */
export function defaultRetentionPolicy(workspaceId: string): RetentionPolicy {
  return {
    workspaceId,
    keepLastN: BUILT_IN_POLICY.keepLastN,
    keepDays: BUILT_IN_POLICY.keepDays,
    permanent: BUILT_IN_POLICY.permanent,
    autoPruneEnabled: BUILT_IN_POLICY.autoPruneEnabled,
    workdirSuccessTtlHours: BUILT_IN_POLICY.workdirSuccessTtlHours,
    workdirFailTtlHours: BUILT_IN_POLICY.workdirFailTtlHours,
    updatedAt: new Date(0),
  };
}

/** The richer footprint the settings centre reads; `RetentionUsage` is the port's narrow view. */
export interface RunStorageUsage {
  /** Formal artifacts persisted under `artifacts/` + `ws/<ws>/artifacts/`. */
  artifactObjects: number;
  artifactBytes: number;
  /** Host temp workdirs (`workdirs/<jobId>`) still on disk. */
  tempWorkdirDirs: number;
  tempWorkdirBytes: number;
  /** Runs still in the history for this workspace. */
  historyRuns: number;
  /** Artifact + workdir + run-object + upload bytes together. */
  totalBytes: number;
}

export interface RunMaintenanceOptions {
  db: RepositoryDb;
  storage: StoragePort;
  /** Host directory holding one subdirectory per job. */
  workdirRoot: string;
  /** The single self-host workspace id, used for the port's default reads. */
  workspaceId: string;
}

export interface RunMaintenance {
  /** The `RetentionPolicyPort` implementation (also exposed on `deps.retention`). */
  retention: RetentionPolicyPort;
  /** Full sweep: expired runs + aged-out temp workdirs. Registered at boot and hourly. */
  prune(now: Date): Promise<PruneResult>;
  /** Delete runs beyond their workflow policy (keeps favorite/locked). */
  pruneExpiredRuns(now: Date): Promise<PruneResult>;
  /** Reap settled runs' temp workdirs older than the success/fail TTL. */
  pruneTempDirs(now: Date): Promise<PruneResult>;
  /** Storage footprint for the settings centre. */
  usage(workspaceId: string): Promise<RunStorageUsage>;
}

interface RunRow {
  id: string;
  workspaceId: string;
  graphId: string;
  createdAt: Date;
  favorite: boolean;
  lockedAt: Date | null;
}

function emptyResult(): PruneResult {
  return { runsDeleted: 0, objectsDeleted: 0, bytesFreed: 0 };
}

/**
 * Total count/bytes of every object under the given storage-key prefixes. Each prefix is
 * listed separately (a key cannot live under two prefixes), so summing is exact.
 */
async function sumPrefixes(
  storage: StoragePort,
  prefixes: readonly string[],
): Promise<{ count: number; bytes: number }> {
  let count = 0;
  let bytes = 0;
  for (const prefix of prefixes) {
    const objects = await storage.listObjects(prefix);
    for (const object of objects) {
      count += 1;
      bytes += object.size;
    }
  }
  return { count, bytes };
}

async function workdirUsage(root: string): Promise<{ dirs: number; bytes: number }> {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  let dirs = 0;
  let bytes = 0;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    dirs += 1;
    bytes += await directorySize(join(root, entry.name));
  }
  return { dirs, bytes };
}

export function createRunMaintenance(options: RunMaintenanceOptions): RunMaintenance {
  const { db, storage, workdirRoot, workspaceId: defaultWorkspaceId } = options;

  const cleanupOptions = { db, storage, workdirRoot };

  async function getRetention(
    workspaceId: string,
    graphId?: string,
  ): Promise<RetentionPolicy | null> {
    if (graphId !== undefined && graphId !== '') {
      const specific = await db
        .select()
        .from(runRetentionSettings)
        .where(
          and(
            eq(runRetentionSettings.workspaceId, workspaceId),
            eq(runRetentionSettings.graphId, graphId),
          ),
        )
        .limit(1);
      if (specific[0] !== undefined) return rowToPolicy(specific[0]);
    }
    const global = await db
      .select()
      .from(runRetentionSettings)
      .where(
        and(
          eq(runRetentionSettings.workspaceId, workspaceId),
          eq(runRetentionSettings.graphId, ''),
        ),
      )
      .limit(1);
    return global[0] === undefined ? null : rowToPolicy(global[0]);
  }

  async function setRetention(params: SetRetentionParams): Promise<RetentionPolicy> {
    const graphId = params.graphId ?? '';
    // Single-statement upsert: `INSERT ... ON CONFLICT (workspace_id, graph_id) DO UPDATE`.
    // Omitted fields are left as-is on the update branch (the set clause omits them); on a
    // fresh insert they take the schema defaults / null. Every branch is one statement, so
    // there is no read-modify-write and no transaction.
    const updateSet: Record<string, unknown> = { updatedAt: sql`now()` };
    if (params.keepLastN !== undefined) updateSet['keepLastN'] = params.keepLastN;
    if (params.keepDays !== undefined) updateSet['keepDays'] = params.keepDays;
    if (params.permanent !== undefined) updateSet['permanent'] = params.permanent;
    if (params.autoPruneEnabled !== undefined) {
      updateSet['autoPruneEnabled'] = params.autoPruneEnabled;
    }
    if (params.workdirSuccessTtlHours !== undefined) {
      updateSet['workdirSuccessTtlHours'] = params.workdirSuccessTtlHours;
    }
    if (params.workdirFailTtlHours !== undefined) {
      updateSet['workdirFailTtlHours'] = params.workdirFailTtlHours;
    }

    await db
      .insert(runRetentionSettings)
      .values({
        workspaceId: params.workspaceId,
        graphId,
        keepLastN: params.keepLastN ?? null,
        keepDays: params.keepDays ?? null,
        permanent: params.permanent ?? false,
        // Non-destructive by default: a saved policy does not enable the sweep unless the
        // caller explicitly opts in. A fresh row (e.g. a preset save that omits the flag) thus
        // leaves the boot/hourly prune a no-op.
        autoPruneEnabled: params.autoPruneEnabled ?? false,
        workdirSuccessTtlHours:
          params.workdirSuccessTtlHours ?? DEFAULT_WORKDIR_SUCCESS_TTL_HOURS,
        workdirFailTtlHours: params.workdirFailTtlHours ?? DEFAULT_WORKDIR_FAIL_TTL_HOURS,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: [runRetentionSettings.workspaceId, runRetentionSettings.graphId],
        set: updateSet,
      });

    const resolved = await getRetention(params.workspaceId, params.graphId);
    // `getRetention` just wrote or read this exact scope; a null here would mean the upsert
    // vanished, which is not a state to paper over.
    return resolved ?? defaultRetentionPolicy(params.workspaceId);
  }

  /** Build the effective policy lookup once per sweep, keyed by workspace+graph and workspace. */
  async function loadPolicyMaps(): Promise<{
    byGraph: Map<string, ResolvedPolicy>;
    byWorkspace: Map<string, ResolvedPolicy>;
  }> {
    const rows = await db.select().from(runRetentionSettings);
    const byGraph = new Map<string, ResolvedPolicy>();
    const byWorkspace = new Map<string, ResolvedPolicy>();
    for (const row of rows) {
      const resolved = rowToResolved(row);
      if (row.graphId === '') byWorkspace.set(row.workspaceId, resolved);
      else byGraph.set(`${row.workspaceId}\u0000${row.graphId}`, resolved);
    }
    return { byGraph, byWorkspace };
  }

  async function pruneExpiredRuns(now: Date): Promise<PruneResult> {
    const allRuns: RunRow[] = await db
      .select({
        id: runs.id,
        workspaceId: runs.workspaceId,
        graphId: runs.graphId,
        createdAt: runs.createdAt,
        favorite: runs.favorite,
        lockedAt: runs.lockedAt,
      })
      .from(runs);
    if (allRuns.length === 0) return emptyResult();

    const { byGraph, byWorkspace } = await loadPolicyMaps();

    // Group by workflow so "keep the newest N" is per workflow, not per workspace.
    const groups = new Map<string, RunRow[]>();
    for (const row of allRuns) {
      const key = `${row.workspaceId}\u0000${row.graphId}`;
      const list = groups.get(key);
      if (list === undefined) groups.set(key, [row]);
      else list.push(row);
    }

    const total = emptyResult();
    for (const [key, groupRuns] of groups) {
      const groupWorkspace = key.split('\u0000')[0] as string;
      const policy =
        byGraph.get(key) ?? byWorkspace.get(groupWorkspace) ?? BUILT_IN_POLICY;
      // Non-destructive default: without an explicit opt-in (a saved policy with
      // `auto_prune_enabled`), the sweep leaves this scope untouched. `permanent` is a second
      // pin. The built-in (no-row) policy has both set, so an unconfigured workspace is safe.
      if (!policy.autoPruneEnabled) continue;
      if (policy.permanent) continue;

      // Newest first; `id` descending ties a shared created_at deterministically.
      const sorted = [...groupRuns].sort((a, b) => {
        const diff = b.createdAt.getTime() - a.createdAt.getTime();
        return diff !== 0 ? diff : b.id.localeCompare(a.id);
      });
      // Favorite/locked runs never enter the deletable candidate set, so they neither consume
      // a keep-last-N slot nor get removed.
      const candidates = sorted.filter((row) => !row.favorite && row.lockedAt === null);

      // Neither dimension configured means "no limit" — keep everything in scope rather than
      // treating an unset window as "expire immediately".
      const noLimit = policy.keepLastN === null && policy.keepDays === null;
      if (noLimit) continue;

      for (let index = 0; index < candidates.length; index += 1) {
        const row = candidates[index]!;
        const withinLastN = policy.keepLastN === null ? false : index < policy.keepLastN;
        const withinDays =
          policy.keepDays === null
            ? false
            : now.getTime() - row.createdAt.getTime() <= policy.keepDays * DAY_MS;
        // Keep when either window still holds it ("newest N or last D days"); only a run past
        // *both* — i.e. beyond the count and older than the day window — is expired.
        if (withinLastN || withinDays) continue;
        const deleted = await deleteRunCascade(cleanupOptions, row.id);
        total.runsDeleted += deleted.runsDeleted;
        total.objectsDeleted += deleted.objectsDeleted;
        total.bytesFreed += deleted.bytesFreed;
      }
    }
    return total;
  }

  async function pruneTempDirs(now: Date): Promise<PruneResult> {
    const terminalRuns = await db
      .select({
        id: runs.id,
        workspaceId: runs.workspaceId,
        graphId: runs.graphId,
        status: runs.status,
        updatedAt: runs.updatedAt,
        lockedAt: runs.lockedAt,
      })
      .from(runs)
      .where(inArray(runs.status, ['succeeded', 'failed', 'aborted']));
    if (terminalRuns.length === 0) return emptyResult();

    const { byGraph, byWorkspace } = await loadPolicyMaps();
    const total = emptyResult();
    for (const row of terminalRuns) {
      // A locked run pins everything under it, including its workdir.
      if (row.lockedAt !== null) continue;
      const key = `${row.workspaceId}\u0000${row.graphId}`;
      const policy = byGraph.get(key) ?? byWorkspace.get(row.workspaceId) ?? BUILT_IN_POLICY;
      // Workdir auto-recycle is part of the same explicit opt-in: with no saved policy
      // (built-in has `autoPruneEnabled: false`), nothing is reaped.
      if (!policy.autoPruneEnabled) continue;
      const ttlHours =
        row.status === 'succeeded'
          ? policy.workdirSuccessTtlHours
          : policy.workdirFailTtlHours;
      if (now.getTime() - row.updatedAt.getTime() <= ttlHours * HOUR_MS) continue;
      const reaped = await deleteRunWorkdirs(workdirRoot, row.id);
      total.bytesFreed += reaped.bytesFreed;
    }
    return total;
  }

  async function prune(now: Date): Promise<PruneResult> {
    const expired = await pruneExpiredRuns(now);
    const temp = await pruneTempDirs(now);
    return {
      runsDeleted: expired.runsDeleted,
      objectsDeleted: expired.objectsDeleted,
      bytesFreed: expired.bytesFreed + temp.bytesFreed,
    };
  }

  async function usage(targetWorkspaceId: string): Promise<RunStorageUsage> {
    const artifactPrefixes = ['artifacts/', `ws/${targetWorkspaceId}/artifacts/`];
    const runPrefixes = ['runs/', `ws/${targetWorkspaceId}/runs/`];
    const uploadPrefixes = [`uploads/${targetWorkspaceId}/`, `ws/${targetWorkspaceId}/uploads/`];

    const artifacts = await sumPrefixes(storage, artifactPrefixes);
    const runObjects = await sumPrefixes(storage, runPrefixes);
    const uploads = await sumPrefixes(storage, uploadPrefixes);
    const workdirs = await workdirUsage(workdirRoot);

    const counted = await db
      .select({ total: count() })
      .from(runs)
      .where(eq(runs.workspaceId, targetWorkspaceId));
    const historyRuns = Number(counted[0]?.total ?? 0);

    return {
      artifactObjects: artifacts.count,
      artifactBytes: artifacts.bytes,
      tempWorkdirDirs: workdirs.dirs,
      tempWorkdirBytes: workdirs.bytes,
      historyRuns,
      totalBytes: artifacts.bytes + runObjects.bytes + uploads.bytes + workdirs.bytes,
    };
  }

  const retention: RetentionPolicyPort = {
    getRetention,
    setRetention,
    prune,
    async usage(target: string): Promise<RetentionUsage> {
      // The port's narrow view: every stored object + workdir bytes, for a simple readout.
      const detailed = await usage(target);
      const artifactPrefixes = ['artifacts/', `ws/${target}/artifacts/`];
      const runPrefixes = ['runs/', `ws/${target}/runs/`];
      const uploadPrefixes = [`uploads/${target}/`, `ws/${target}/uploads/`];
      const artifactObjects = await sumPrefixes(storage, artifactPrefixes);
      const runObjects = await sumPrefixes(storage, runPrefixes);
      const uploads = await sumPrefixes(storage, uploadPrefixes);
      return {
        objectCount:
          artifactObjects.count + runObjects.count + uploads.count,
        totalBytes: detailed.totalBytes,
      };
    },
  };

  // `defaultWorkspaceId` is kept as the port's implicit workspace when a caller omits one; the
  // public methods all take an explicit id, so here it only documents the single-workspace setup.
  void defaultWorkspaceId;

  return { retention, prune, pruneExpiredRuns, pruneTempDirs, usage };
}
