import { constants as fsConstants, existsSync } from 'node:fs';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmod, lstat, mkdir, open, readFile, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

/**
 * Cross-platform process-tree lifecycle primitives for the local process sandbox
 * (Issue #182).
 *
 * The Docker sandbox kills a container, which by construction cannot leak child
 * processes onto the host. A local process sandbox has the opposite problem: a Skill
 * script spawns grandchildren, and a plain `child.kill()` reaps only the direct child —
 * the grandchildren keep the pipes open and can outlive the control plane. This module
 * therefore always kills the whole tree (POSIX process group / Windows `taskkill /T`),
 * retries Windows directory deletes that race a just-exited process, and records live
 * PIDs so a crashed control plane's orphans can be cleaned on the next start — while
 * never killing a stranger whose PID was merely reused.
 */

const DEFAULT_KILL_GRACE_MS = 5_000;
const WINDOWS_TASKKILL_TIMEOUT_MS = 5_000;
const WINDOWS_PROCESS_QUERY_TIMEOUT_MS = 15_000;
const POLL_INTERVAL_MS = 25;

/**
 * The independent argv flag that carries a job's random nonce.
 *
 * The nonce is generated fresh for every spawn and passed as its own command-line
 * argument (`<entry> <nonceArg>`), so `reconcileOrphans` can prove a live PID belongs to
 * *this* job by matching this exact token — never by a loose `harness.js`/`jobId`
 * substring, which a PID-reused unrelated process could accidentally contain.
 */
export const LOCAL_NONCE_ARG = '--secondloop-nonce=';

/** Compose the full `--nonce=<nonce>` argument for a spawn. */
export function nonceArg(nonce: string): string {
  return `${LOCAL_NONCE_ARG}${nonce}`;
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolvePromise) => setTimeout(resolvePromise, ms));

/** True when `pid` currently exists (a zombie still counts until reaped). */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but we may not signal it.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** @internal Test-only injection seam; production callers never set these. */
export interface KillProcessTreeTestHooks {
  runCapture?: (
    command: string,
    args: string[],
    timeoutMs: number,
  ) => Promise<{ code: number | null; stdout: string } | null>;
  signal?: (target: number, signal: NodeJS.Signals | 0) => void;
  probe?: (pid: number) => 'alive' | 'gone';
  groupAlive?: (pgid: number) => boolean;
}

export interface KillProcessTreeOptions {
  /** Grace between SIGTERM and SIGKILL (POSIX) / taskkill wait (Windows). Default 5s. */
  graceMs?: number;
  /** Override the platform (tests). Defaults to `process.platform`. */
  platform?: NodeJS.Platform;
  /**
   * Signal the whole POSIX process group (`process.kill(-pid)`) instead of just the
   * direct child. Default true: the local sandbox starts children `detached`, making the
   * child a group leader whose group covers every grandchild it spawned.
   */
  group?: boolean;
  /**
   * Re-verify the target's identity (command line + creation time) immediately before any
   * signal is sent. Returning false makes the kill fail closed (`false`) without signalling.
   * Used by orphan reconciliation so a stale snapshot cannot hit a reused PID.
   */
  verifyTarget?: () => Promise<boolean>;
  /** @internal Test seam; never set by production code. */
  __testHooks?: KillProcessTreeTestHooks;
}

function probeProcess(pid: number, hooks?: KillProcessTreeTestHooks): 'alive' | 'gone' {
  if (hooks?.probe !== undefined) return hooks.probe(pid);
  if (!Number.isInteger(pid) || pid <= 0) return 'gone';
  try {
    process.kill(pid, 0);
    return 'alive';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH' ? 'gone' : 'alive';
  }
}

function sendKillSignal(
  target: number,
  signal: NodeJS.Signals,
  hooks?: KillProcessTreeTestHooks,
): void {
  if (hooks?.signal !== undefined) {
    hooks.signal(target, signal);
    return;
  }
  process.kill(target, signal);
}

function destroyStdio(child: ChildProcess | undefined): void {
  if (child === undefined) return;
  for (const stream of [child.stdin, child.stdout, child.stderr]) {
    try {
      stream?.destroy();
    } catch {
      // Already closed.
    }
  }
}

function waitForPidExit(
  pid: number,
  timeoutMs: number,
  isAlive: (pid: number) => boolean = isProcessAlive,
): Promise<boolean> {
  return new Promise<boolean>((resolvePromise) => {
    if (!isAlive(pid)) {
      resolvePromise(true);
      return;
    }
    const deadline = Date.now() + Math.max(0, timeoutMs);
    const poll = (): void => {
      if (!isAlive(pid)) {
        resolvePromise(true);
        return;
      }
      if (Date.now() >= deadline) {
        resolvePromise(false);
        return;
      }
      setTimeout(poll, POLL_INTERVAL_MS).unref?.();
    };
    poll();
  });
}

function waitForAllExit(
  pids: readonly number[],
  timeoutMs: number,
  isAlive: (pid: number) => boolean = isProcessAlive,
): Promise<boolean> {
  return new Promise<boolean>((resolvePromise) => {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    const poll = (): void => {
      if (pids.every((pid) => !isAlive(pid))) {
        resolvePromise(true);
        return;
      }
      if (Date.now() >= deadline) {
        resolvePromise(pids.every((pid) => !isAlive(pid)));
        return;
      }
      setTimeout(poll, POLL_INTERVAL_MS).unref?.();
    };
    poll();
  });
}

/**
 * Absolute path to `ps`, resolved once.
 *
 * The local sandbox deliberately strips `PATH` for its children, and a self-test may run
 * with an empty `PATH`; relying on `PATH` lookup for `ps` would make orphan detection fail
 * exactly when it matters. Probe the two conventional absolute locations first.
 */
const PS_BINARY = ((): string => {
  if (process.platform === 'win32') return 'ps';
  for (const candidate of ['/bin/ps', '/usr/bin/ps']) {
    if (existsSync(candidate)) return candidate;
  }
  return 'ps';
})();

/**
 * Enumerate every descendant PID of `pid` from the `ps` parent map.
 *
 * A child started `detached` (the harness's own smoke scripts do this so their own timeout
 * can group-kill) lives in its OWN process group, so a group signal on the root would miss
 * it. Walking the ppid chain and signalling each descendant individually catches those.
 */
async function collectDescendants(pid: number): Promise<number[]> {
  const result = await runCapture(PS_BINARY, ['-A', '-o', 'pid=,ppid='], 3_000);
  if (result === null) return [];
  const childrenByParent = new Map<number, number[]>();
  for (const line of result.stdout.split('\n')) {
    const match = line.trim().match(/^(\d+)\s+(\d+)$/u);
    if (match === null) continue;
    const childPid = Number(match[1]);
    const parentPid = Number(match[2]);
    const siblings = childrenByParent.get(parentPid) ?? [];
    siblings.push(childPid);
    childrenByParent.set(parentPid, siblings);
  }
  const descendants: number[] = [];
  const seen = new Set<number>();
  const stack: number[] = [pid];
  while (stack.length > 0) {
    const current = stack.pop() as number;
    for (const childPid of childrenByParent.get(current) ?? []) {
      if (seen.has(childPid)) continue;
      seen.add(childPid);
      descendants.push(childPid);
      stack.push(childPid);
    }
  }
  return descendants;
}

function waitForChildExit(child: ChildProcess | undefined, timeoutMs: number): Promise<void> {
  if (child === undefined || child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise<void>((resolvePromise) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      resolvePromise();
    };
    child.once('exit', finish);
    child.once('close', finish);
    setTimeout(finish, Math.max(0, timeoutMs)).unref?.();
  });
}

interface CapturedProcess {
  code: number | null;
  stdout: string;
}

/** Run a helper binary (taskkill / ps / powershell) to completion with a hard timeout. */
function runCapture(
  command: string,
  args: string[],
  timeoutMs: number,
  env?: NodeJS.ProcessEnv,
): Promise<CapturedProcess | null> {
  return new Promise<CapturedProcess | null>((resolvePromise) => {
    let stdout = '';
    let settled = false;
    let child: ChildProcess;
    try {
      child = spawn(command, args, {
        stdio: ['ignore', 'pipe', 'ignore'],
        shell: false,
        windowsHide: true,
        ...(env === undefined ? {} : { env }),
      });
    } catch {
      resolvePromise(null);
      return;
    }
    const finish = (result: CapturedProcess | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(result);
    };
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Already gone.
      }
      finish(null);
    }, Math.max(100, timeoutMs));
    timer.unref?.();
    child.stdout?.on('data', (chunk: Buffer | string) => {
      stdout += chunk.toString();
    });
    child.once('error', () => finish(null));
    child.once('close', (code) => finish({ code, stdout }));
  });
}

interface TrackedProcess {
  pid: number;
  pgid: number;
  startMs: number | null;
}

const TRACKED_START_TOLERANCE_MS = 3_000;

/**
 * Snapshot the root + every descendant (pid, pgid, creation-time estimate) in one `ps` call.
 * The creation-time estimate (`now - etime`) is what lets a later signal pass prove the PID
 * still names the SAME process and was not reused after it exited.
 */
async function snapshotTrackedTree(
  rootPid: number,
  hooks?: KillProcessTreeTestHooks,
): Promise<TrackedProcess[]> {
  const capture = hooks?.runCapture ?? runCapture;
  const result = await capture(PS_BINARY, ['-A', '-o', 'pid=,ppid=,pgid=,etime='], 3_000);
  if (result === null) return [];
  interface Row {
    pid: number;
    ppid: number;
    pgid: number;
    startMs: number | null;
  }
  const rows = new Map<number, Row>();
  for (const line of result.stdout.split('\n')) {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)$/u);
    if (match === null) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    const pgid = Number(match[3]);
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(pgid)) continue;
    rows.set(pid, { pid, ppid, pgid, startMs: parseEtimeToMs(match[4] ?? '') });
  }
  const rootRow = rows.get(rootPid);
  if (rootRow === undefined) return [];
  const childrenByParent = new Map<number, number[]>();
  for (const row of rows.values()) {
    const siblings = childrenByParent.get(row.ppid) ?? [];
    siblings.push(row.pid);
    childrenByParent.set(row.ppid, siblings);
  }
  const ordered: TrackedProcess[] = [
    { pid: rootPid, pgid: rootRow.pgid, startMs: rootRow.startMs },
  ];
  const seen = new Set<number>([rootPid]);
  const stack: number[] = [rootPid];
  while (stack.length > 0) {
    const current = stack.pop() as number;
    for (const childPid of childrenByParent.get(current) ?? []) {
      if (seen.has(childPid)) continue;
      seen.add(childPid);
      const row = rows.get(childPid);
      if (row !== undefined) {
        ordered.push({ pid: childPid, pgid: row.pgid, startMs: row.startMs });
      }
      stack.push(childPid);
    }
  }
  return ordered;
}

function parseTrackedRow(line: string): TrackedProcess | null {
  const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\S+)$/u);
  if (match === null) return null;
  const pid = Number(match[1]);
  const pgid = Number(match[2]);
  if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(pgid)) return null;
  return { pid, pgid, startMs: parseEtimeToMs(match[3] ?? '') };
}

/**
 * Re-read live targets and classify each into exactly one of three states (P1-3):
 * - `gone`: `ESRCH` (or absent + ESRCH) — confirmed dead;
 * - `owned`: `ps` row exists with matching pgid + creation time and probe says alive —
 *   safe to signal;
 * - `uncertain`: probe says alive but `ps` row is missing / has an invalid etime / does
 *   not match identity — never signal, and the whole kill fails closed.
 */
async function refreshTracked(
  targets: readonly TrackedProcess[],
  hooks?: KillProcessTreeTestHooks,
): Promise<{
  owned: TrackedProcess[];
  uncertain: TrackedProcess[];
  gone: number;
}> {
  if (targets.length === 0) return { owned: [], uncertain: [], gone: 0 };
  const pids = targets.map((entry) => String(entry.pid)).join(',');
  const capture = hooks?.runCapture ?? runCapture;
  const result = await capture(PS_BINARY, ['-p', pids, '-o', 'pid=,pgid=,etime='], 3_000);
  const rows = new Map<number, TrackedProcess>();
  if (result !== null) {
    for (const line of result.stdout.split('\n')) {
      const parsed = parseTrackedRow(line);
      if (parsed !== null) rows.set(parsed.pid, parsed);
    }
  }
  const owned: TrackedProcess[] = [];
  const uncertain: TrackedProcess[] = [];
  let gone = 0;
  for (const target of targets) {
    if (probeProcess(target.pid, hooks) === 'gone') {
      gone += 1;
      continue;
    }
    const row = rows.get(target.pid);
    const matches =
      row !== undefined &&
      row.pgid === target.pgid &&
      target.startMs !== null &&
      row.startMs !== null &&
      Number.isFinite(target.startMs) &&
      Number.isFinite(row.startMs) &&
      Math.abs(row.startMs - target.startMs) <= TRACKED_START_TOLERANCE_MS;
    if (matches) owned.push(target);
    else uncertain.push(target);
  }
  return { owned, uncertain, gone };
}

function sameTrackedIdentity(a: TrackedProcess, b: TrackedProcess): boolean {
  return (
    a.pid === b.pid &&
    a.pgid === b.pgid &&
    a.startMs !== null &&
    b.startMs !== null &&
    Number.isFinite(a.startMs) &&
    Number.isFinite(b.startMs) &&
    Math.abs(a.startMs - b.startMs) <= TRACKED_START_TOLERANCE_MS
  );
}

function isProcessGroupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * POSIX whole-tree kill. Returns true only once EVERY tracked target (root + descendants)
 * and the signalled group are confirmed gone after the full SIGTERM → grace → SIGKILL
 * escalation. Before each signal pass the tracked identities are refreshed into
 * gone/owned/uncertain states; uncertain live targets are never signalled and force a
 * `false` result (so the caller keeps its registry record).
 */
async function killOnPosix(
  pid: number,
  child: ChildProcess | undefined,
  graceMs: number,
  group: boolean,
  hooks?: KillProcessTreeTestHooks,
  verifyTarget?: () => Promise<boolean>,
): Promise<boolean> {
  const childExited = (): boolean =>
    child !== undefined && (child.exitCode !== null || child.signalCode !== null);
  const isAlive = (candidate: number): boolean => probeProcess(candidate, hooks) === 'alive';
  let tracked = await snapshotTrackedTree(pid, hooks);
  if (tracked.length === 0) {
    // The root is already gone, or `ps` could not confirm the tree. If the handle reports
    // exit we can safely say the root is gone; without a snapshot we cannot confirm the
    // tree, so fail closed (caller keeps its registry record).
    return childExited();
  }
  const originalRoot = tracked.find((entry) => entry.pid === pid);
  const initiallyTrackedPids = new Set(tracked.map((entry) => entry.pid));
  let signalledGroup = false;
  let hadUncertain = false;
  let rootConfirmedExited = false;
  const sendSignal = async (
    sig: NodeJS.Signals,
    authorizationPass: boolean,
  ): Promise<boolean> => {
    const refreshed = await refreshTracked(tracked, hooks);
    if (refreshed.uncertain.length > 0) hadUncertain = true;
    const rootEntry = tracked.find((entry) => entry.pid === pid);
    const rootOwned = refreshed.owned.some((entry) => entry.pid === pid);
    const rootUncertain = refreshed.uncertain.some((entry) => entry.pid === pid);
    if (childExited() || (rootEntry !== undefined && !rootOwned && !rootUncertain)) {
      rootConfirmedExited = true;
    }
    // R5 P1: the first pre-signal verifyTarget is an authorization gate: failure aborts the
    // whole batch. After SIGTERM, verifyTarget may legitimately return false because the
    // root already exited (ps no longer finds its command line); when the root is confirmed
    // exited we must still escalate previously tracked, independently owned descendants.
    if (verifyTarget !== undefined) {
      const verified = await verifyTarget().catch(() => false);
      if (!verified) {
        if (authorizationPass || !rootConfirmedExited) return false;
      }
    }
    for (const target of refreshed.owned) {
      if (target.pid === pid) {
        // Never signal the numeric root PID (or its -pid group) once the handle says it
        // exited or the root is confirmed exited — the OS may have reused that number.
        if (childExited() || rootConfirmedExited) continue;
        if (group) {
          try {
            sendKillSignal(-pid, sig, hooks);
            signalledGroup = true;
          } catch {
            // Not a group leader; fall through to the direct PID.
          }
        }
        try {
          if (!childExited()) sendKillSignal(pid, sig, hooks);
        } catch {
          // Already gone.
        }
        try {
          if (!childExited()) child?.kill(sig);
        } catch {
          // Already gone.
        }
        continue;
      }
      // Once the root is confirmed exited, only previously-tracked owned descendants may be
      // signalled — never a newly discovered descendant from a later snapshot.
      if (rootConfirmedExited && !initiallyTrackedPids.has(target.pid)) continue;
      if (!isAlive(target.pid)) continue;
      try {
        sendKillSignal(target.pid, sig, hooks);
      } catch {
        // Already gone.
      }
    }
    return true;
  };

  const termOk = await sendSignal('SIGTERM', true);
  if (!termOk) return false;
  let allExited = await waitForAllExit(tracked.map((entry) => entry.pid), graceMs, isAlive);
  if (!allExited) {
    // P0-1: consider descendants spawned during the grace window ONLY when the fresh root
    // still matches the original root identity AND the root handle has not exited. A
    // reused root PID (different startMs) or an exited root must NEVER expand `tracked`.
    const fresh = await snapshotTrackedTree(pid, hooks);
    if (fresh.length > 0) {
      const freshRoot = fresh.find((entry) => entry.pid === pid);
      const originalEntry = tracked.find((entry) => entry.pid === pid);
      const rootIdentityStillOriginal =
        !childExited() &&
        freshRoot !== undefined &&
        originalEntry !== undefined &&
        originalRoot !== undefined &&
        sameTrackedIdentity(freshRoot, originalRoot) &&
        sameTrackedIdentity(originalEntry, originalRoot);
      if (rootIdentityStillOriginal) {
        const byPid = new Map(tracked.map((entry) => [entry.pid, entry]));
        for (const entry of fresh) {
          if (!byPid.has(entry.pid)) byPid.set(entry.pid, entry);
        }
        tracked = [...byPid.values()];
      }
    }
    const killOk = await sendSignal('SIGKILL', false);
    if (!killOk) return false;
    allExited = await waitForAllExit(tracked.map((entry) => entry.pid), 1_000, isAlive);
    if (!allExited) {
      // One more identity-filtered pass (never re-signals an exited/reused/uncertain target).
      const killAgainOk = await sendSignal('SIGKILL', false);
      if (!killAgainOk) return false;
      allExited = await waitForAllExit(tracked.map((entry) => entry.pid), 500, isAlive);
    }
  }
  // Destroy stdio BEFORE waiting on the child handle: a grandchild that inherited the
  // pipes would otherwise keep the stream open and the 'close' event would never fire.
  destroyStdio(child);
  await waitForChildExit(child, 1_000);
  // Whole-tree confirmation: no tracked target still matches its identity or is uncertain,
  // and the group we signalled (if any) has no survivors.
  const finalAlive = await refreshTracked(tracked, hooks);
  const groupLeft =
    signalledGroup &&
    (hooks?.groupAlive !== undefined ? hooks.groupAlive(pid) : isProcessGroupAlive(pid));
  return (
    !hadUncertain &&
    finalAlive.uncertain.length === 0 &&
    finalAlive.owned.length === 0 &&
    !groupLeft
  );
}

/**
 * Windows whole-tree kill via `taskkill /T /F`. Returns false unless taskkill itself succeeded
 * AND the root PID is gone — the tree cannot be confirmed otherwise, so the caller keeps its
 * registry record. When taskkill fails we NEVER unconditionally `process.kill(pid)`: the raw
 * fallback only runs when a real ChildProcess handle says that child is still alive.
 */
async function killOnWindows(
  pid: number,
  child: ChildProcess | undefined,
  graceMs: number,
  hooks?: KillProcessTreeTestHooks,
): Promise<boolean> {
  const taskkillPath = join(
    process.env['SystemRoot'] ?? 'C:\\Windows',
    'System32',
    'taskkill.exe',
  );
  let taskkillOk = false;
  try {
    const capture = hooks?.runCapture ?? runCapture;
    const result = await capture(
      taskkillPath,
      ['/PID', String(pid), '/T', '/F'],
      WINDOWS_TASKKILL_TIMEOUT_MS,
    );
    taskkillOk = result !== null && result.code === 0;
  } catch {
    taskkillOk = false;
  }

  const isAlive = (candidate: number): boolean => probeProcess(candidate, hooks) === 'alive';
  if (taskkillOk && (await waitForPidExit(pid, graceMs, isAlive))) {
    destroyStdio(child);
    return true;
  }

  // taskkill missing or refused (locked binary, access denied): only fall back when the
  // ChildProcess handle confirms the child has NOT exited. An exited child's numeric PID may
  // already be reused, and a bare-PID orphan has no handle to confirm liveness, so both skip
  // the raw `process.kill(pid)` and return false (unconfirmed).
  if (child !== undefined && child.exitCode === null && child.signalCode === null) {
    try {
      child.kill('SIGKILL');
    } catch {
      // Already gone.
    }
    try {
      sendKillSignal(pid, 'SIGTERM', hooks);
    } catch {
      // Already gone.
    }
    await waitForPidExit(pid, Math.min(graceMs, 2_000), isAlive);
  }
  destroyStdio(child);
  await waitForChildExit(child, 1_000);
  return false;
}

/**
 * Force-kill an entire process tree.
 *
 * POSIX: SIGTERM the group (or just the child), wait up to `graceMs`, then SIGKILL
 * whatever is still confirmed alive/ours. Windows: `taskkill /PID <pid> /T /F`, with a
 * handle-gated Node fallback. Either way the child's stdio is destroyed afterwards so an
 * inherited pipe held by a grandchild cannot keep the caller waiting.
 *
 * Returns true only when the WHOLE tree is confirmed gone; false when it cannot be
 * confirmed (caller must keep its record and report the unconfirmed kill). A null/0 target
 * is a no-op that returns true.
 */
export async function killProcessTree(
  target: number | ChildProcess | null | undefined,
  options: KillProcessTreeOptions = {},
): Promise<boolean> {
  const platform = options.platform ?? process.platform;
  const child = typeof target === 'object' && target !== null ? target : undefined;
  const pid = typeof target === 'number' ? target : child?.pid;
  const graceMs = Math.max(0, options.graceMs ?? DEFAULT_KILL_GRACE_MS);

  if (pid === undefined || pid <= 0) {
    destroyStdio(child);
    return true;
  }

  // P0-01: if the child handle already reports exit, NEVER signal that numeric PID / -pid /
  // taskkill again — the OS may have reused it for an unrelated process.
  if (child !== undefined && (child.exitCode !== null || child.signalCode !== null)) {
    destroyStdio(child);
    return true;
  }

  if (platform === 'win32') {
    // Verify target identity as close as possible to the taskkill call (orphan sweep).
    if (options.verifyTarget !== undefined) {
      const verified = await options.verifyTarget().catch(() => false);
      if (!verified) return false;
    }
    return killOnWindows(pid, child, graceMs, options.__testHooks);
  }
  // POSIX verifies inside killOnPosix after the final async ps, immediately before the
  // first signal (R5 P1) so a single authorization call gates SIGTERM.
  return killOnPosix(
    pid,
    child,
    graceMs,
    options.group !== false,
    options.__testHooks,
    options.verifyTarget,
  );
}

export interface RemoveDirOptions {
  /** Extra retries after the first attempt (default 5). */
  maxRetries?: number;
  /** Base delay for exponential backoff (default 50 ms). */
  baseDelayMs?: number;
  /** Invoked before each retry with the attempt number and the caught error. */
  onRetry?: (attempt: number, error: unknown) => void;
}

const RETRYABLE_RM_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY']);

/**
 * Delete a directory, retrying Windows `EBUSY`/`EPERM` races.
 *
 * On Windows a just-exited process can hold a directory handle for a few hundred
 * milliseconds after `taskkill` returns; an immediate `rm` fails with `EBUSY`. The
 * workspace holds the decrypted `input/secrets`, so cleanup is retried with exponential
 * backoff rather than silently leaving plaintext on disk.
 */
export async function removeDirWithRetry(
  dirPath: string,
  options: RemoveDirOptions = {},
): Promise<void> {
  const maxRetries = Math.max(0, options.maxRetries ?? 5);
  const baseDelayMs = Math.max(1, options.baseDelayMs ?? 50);
  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      await rm(dirPath, { recursive: true, force: true, maxRetries: 0 });
      return;
    } catch (error) {
      lastError = error;
      const code = (error as NodeJS.ErrnoException).code;
      if (!RETRYABLE_RM_CODES.has(code ?? '') || attempt === maxRetries) {
        throw error;
      }
      options.onRetry?.(attempt, error);
      await sleep(baseDelayMs * 2 ** attempt);
    }
  }
  if (lastError !== undefined) throw lastError;
}

const POSIX_ENV_KEYS = ['PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'NODE_ENV'] as const;
const WINDOWS_ENV_KEYS = [
  'PATH',
  'SystemRoot',
  'SystemDrive',
  'ComSpec',
  'PATHEXT',
  'USERPROFILE',
  'LOCALAPPDATA',
  'APPDATA',
  'LANG',
  'TZ',
  'NODE_ENV',
] as const;

const POSIX_DEFAULT_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

export interface ResolveNodeEnvOptions {
  /** Override the platform (tests). Defaults to `process.platform`. */
  platform?: NodeJS.Platform;
  /** Override Electron detection (tests). Defaults to `process.versions.electron`. */
  electron?: boolean;
}

/**
 * Build the minimal, allow-listed environment a local runner child receives.
 *
 * The child must never inherit `process.env`: that would hand a Skill the control plane's
 * `SECONDLOOP_SIGNING_SECRET`, database URL and provider keys. Only the OS plumbing Node
 * needs to run is kept, and all four temp/home variables are pinned at the job's own
 * `.tmp` so nothing writes to a shared `/tmp`. Under Electron, `ELECTRON_RUN_AS_NODE`
 * is forced on so `process.execPath` behaves like plain Node.
 */
export function resolveNodeEnv(
  baseEnv: NodeJS.ProcessEnv,
  tmpDir: string,
  options: ResolveNodeEnvOptions = {},
): Record<string, string> {
  const platform = options.platform ?? process.platform;
  const electron = options.electron ?? Boolean(process.versions.electron);
  const keys = platform === 'win32' ? WINDOWS_ENV_KEYS : POSIX_ENV_KEYS;
  const env: Record<string, string> = {};
  for (const key of keys) {
    const value = baseEnv[key];
    if (typeof value === 'string' && value !== '') env[key] = value;
  }
  if (platform !== 'win32' && env['PATH'] === undefined) env['PATH'] = POSIX_DEFAULT_PATH;
  env['HOME'] = tmpDir;
  env['TMPDIR'] = tmpDir;
  env['TEMP'] = tmpDir;
  env['TMP'] = tmpDir;
  if (electron) env['ELECTRON_RUN_AS_NODE'] = '1';
  return env;
}

/** One live local process the registry remembers across a control-plane restart. */
export interface ActiveProcessRecord {
  pid: number;
  pgid?: number;
  nonce: string;
  jobId: string;
  startedAt: number;
  workspaceDir: string;
  platform: NodeJS.Platform | string;
  /**
   * PID of the control-plane process that spawned the job. When it is still alive the job is
   * treated as an active sibling (a new/reused registry instance must NOT sweep it as an
   * orphan). Absent on legacy records, which are treated as having no live owner.
   */
  ownerPid?: number;
  /**
   * Absolute path to the entry the process was spawned with (harness.js / selftest
   * `run.mjs`). Required by strict identity verification: a missing/empty value means the
   * live process can never be confirmed as ours, so it is skipped.
   */
  entryPath?: string;
}

export interface ProcessRegistryOptions {
  /** Root under which `<workdirRoot>/.runtime/active-processes.json` lives. */
  workdirRoot: string;
  /** Override the platform (tests). Defaults to `process.platform`. */
  platform?: NodeJS.Platform;
  /** Grace used when killing a confirmed orphan tree (default 5s). */
  killGraceMs?: number;
  /** Inject the process-command reader (tests / platforms without `ps`). */
  readProcessCommand?: (pid: number) => Promise<string | null>;
  /** Inject the process-start-time reader (tests). Returns epoch ms or null if unreadable. */
  readProcessStartMs?: (pid: number) => Promise<number | null>;
}

export interface ReconcileSummary {
  /** Records whose process was confirmed ours and killed. */
  killed: number;
  /** Records left untouched because the live process's identity could not be confirmed. */
  skipped: number;
  /** Records dropped because the process was already gone. */
  dead: number;
}

interface RawRecord {
  pid?: unknown;
  pgid?: unknown;
  nonce?: unknown;
  jobId?: unknown;
  startedAt?: unknown;
  workspaceDir?: unknown;
  platform?: unknown;
  ownerPid?: unknown;
  entryPath?: unknown;
}

function isActiveProcessRecord(value: unknown): value is ActiveProcessRecord {
  if (value === null || typeof value !== 'object') return false;
  const raw = value as RawRecord;
  return (
    typeof raw.pid === 'number' &&
    Number.isInteger(raw.pid) &&
    raw.pid > 0 &&
    typeof raw.nonce === 'string' &&
    typeof raw.jobId === 'string' &&
    typeof raw.startedAt === 'number' &&
    typeof raw.workspaceDir === 'string' &&
    typeof raw.platform === 'string' &&
    (raw.ownerPid === undefined || typeof raw.ownerPid === 'number') &&
    (raw.entryPath === undefined || typeof raw.entryPath === 'string')
  );
}

interface WindowsProcessQueryResult {
  command: string | null;
  startMs: number | null;
}

function windowsPowerShellPath(): string {
  return join(
    process.env['SystemRoot'] ?? 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
}

/**
 * Build an env for Windows PowerShell 5.1 that drops PowerShell 7 module paths inherited
 * from a `pwsh` parent (e.g. CI steps). Keeping PS7 `CimCmdlets` on PSModulePath makes
 * 5.1 fail/slow down while autoloading `Get-CimInstance`.
 */
export function windowsPowerShellEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...sourceEnv };
  const modulePathKeys = Object.keys(env).filter(
    (key) => key.toLowerCase() === 'psmodulepath',
  );
  if (modulePathKeys.length > 0) {
    const merged = modulePathKeys
      .map((key) => env[key])
      .filter((value): value is string => value !== undefined)
      .join(';');
    for (const key of modulePathKeys) delete env[key];
    const filtered = merged
      .split(';')
      .filter(
        (entry) =>
          entry !== '' && !/[/\\]PowerShell[/\\]7(?:-preview)?(?:[/\\]|$)/iu.test(entry),
      );
    if (filtered.length > 0) env['PSModulePath'] = filtered.join(';');
  }
  return env;
}

function encodePowerShellCommand(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

/**
 * Read command line and creation time from `Win32_Process` in ONE PowerShell invocation.
 * Uses `Get-WmiObject` (built-in WMI COM, already loaded in Windows PowerShell 5.1) rather
 * than `Get-CimInstance` (needs the CimCmdlets module autoload, which is slow/broken under
 * a PowerShell 7 parent PSModulePath). `-EncodedCommand` avoids Windows argument-quoting
 * issues for the embedded WQL filter; JSON on stdout keeps unusual characters unambiguous.
 */
async function queryWindowsProcess(pid: number): Promise<WindowsProcessQueryResult | null> {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const script = [
    "$ErrorActionPreference = 'Stop'",
    'try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch {}',
    `$p = Get-WmiObject Win32_Process -Filter "ProcessId=${String(pid)}"`,
    'if ($p) {',
    '  $start = $null',
    '  if ($p.CreationDate) { try { $start = ([DateTimeOffset]$p.ConvertToDateTime($p.CreationDate)).ToUnixTimeMilliseconds() } catch { $start = $null } }',
    '  $command = $null',
    '  if ($p.CommandLine) { $command = [string]$p.CommandLine }',
    '  [Console]::Out.WriteLine((([ordered]@{ command = $command; startMs = $start }) | ConvertTo-Json -Compress))',
    '}',
  ].join('\n');
  const result = await runCapture(
    windowsPowerShellPath(),
    [
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      encodePowerShellCommand(script),
    ],
    WINDOWS_PROCESS_QUERY_TIMEOUT_MS,
    windowsPowerShellEnv(),
  );
  if (result === null) return null;
  if (result.code !== 0) return null;
  const trimmed = result.stdout.trim();
  if (trimmed === '') return null;
  try {
    const parsed = JSON.parse(trimmed) as { command?: unknown; startMs?: unknown };
    const command =
      typeof parsed.command === 'string' && parsed.command !== '' ? parsed.command : null;
    const startMs =
      typeof parsed.startMs === 'number' && Number.isFinite(parsed.startMs) && parsed.startMs > 0
        ? parsed.startMs
        : null;
    return { command, startMs };
  } catch {
    return null;
  }
}

/**
 * Read a process's command line for identity verification.
 *
 * POSIX uses `ps -p <pid> -o command=`; Windows uses WMI `Win32_Process`.
 * Returns null when the command cannot be read (process gone, tool missing, or output
 * empty) — the caller then declines to kill.
 */
export async function readProcessCommand(
  pid: number,
  platform: NodeJS.Platform = process.platform,
): Promise<string | null> {
  if (platform === 'win32') {
    const result = await queryWindowsProcess(pid);
    return result?.command ?? null;
  }
  // `-ww` prevents `ps` from truncating a long command line, which would drop the nonce
  // we need to confirm identity.
  const result = await runCapture(PS_BINARY, ['-ww', '-p', String(pid), '-o', 'command='], 3_000);
  if (result === null) return null;
  const trimmed = result.stdout.trim();
  return trimmed === '' ? null : trimmed;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

/** Match `token` only when it is a whole argument (string boundary or whitespace/quote). */
function containsBoundedToken(command: string, token: string): boolean {
  if (token === '') return false;
  const matcher = new RegExp(`(^|[\\s"'\`])${escapeRegExp(token)}(?=$|[\\s"'\`])`, 'u');
  return matcher.test(command);
}

/**
 * Decide whether a live process belongs to a recorded job (P0-01).
 *
 * STRICT identity requires BOTH:
 * - the exact independent argv token `--nonce=<nonce>` as a complete token (never a prefix
 *   or substring — a forged `…nonce=<nonce>-extra` or `zz--nonce=<nonce>` must NOT match);
 * - the recorded absolute entry path as a complete token.
 * A loose `harness.js` / `selftest` / `jobId` substring match is deliberately NOT accepted:
 * those can coincide with an unrelated PID-reused process, and a false positive kills a
 * stranger. The caller additionally checks the process start time against `startedAt`.
 */
export function identityMatches(record: ActiveProcessRecord, command: string): boolean {
  if (record.nonce === '') return false;
  if (!containsBoundedToken(command, `${LOCAL_NONCE_ARG}${record.nonce}`)) return false;
  if (
    typeof record.entryPath !== 'string' ||
    record.entryPath === '' ||
    !isAbsolute(record.entryPath)
  ) {
    return false;
  }
  return containsBoundedToken(command, record.entryPath);
}

/**
 * Whether a `path.relative()` result is a strictly-contained descendant path.
 *
 * Uses `isAbsolute(rel)` so Windows cross-drive results (`D:\x` when root is `C:\...`, which
 * `relative()` returns unchanged rather than `..\...`) are rejected — not just a leading `/`
 * check, which misses every Windows drive path (P0-02).
 */
export function isContainedRelativePath(rel: string): boolean {
  if (rel === '' || rel === '.' || rel === '..') return false;
  if (rel.startsWith('..\\') || rel.startsWith('../')) return false;
  if (isAbsolute(rel)) return false;
  if (/^[A-Za-z]:[\\/]/u.test(rel)) return false;
  return true;
}

function isWithin(root: string, target: string): boolean {
  return isContainedRelativePath(relative(root, target));
}

/**
 * Parse `ps -o etime=` (`[[dd-]hh:]mm:ss`) into an epoch-ms creation estimate.
 *
 * Every component (days/hours/minutes/seconds) must be a finite non-negative integer; any
 * malformed/negative/NaN field returns null so callers fail closed instead of producing a
 * NaN timestamp that would silently bypass the PID-reuse creation-time check.
 */
export function parseEtimeToMs(raw: string, nowMs: number = Date.now()): number | null {
  const text = raw.trim();
  if (text === '') return null;
  let days = 0;
  let rest = text;
  const dash = rest.indexOf('-');
  if (dash >= 0) {
    const daysText = rest.slice(0, dash);
    if (!/^\d+$/u.test(daysText)) return null;
    days = Number(daysText);
    rest = rest.slice(dash + 1);
  }
  const parts = rest.split(':');
  if (parts.length !== 2 && parts.length !== 3) return null;
  const values: number[] = [];
  for (const part of parts) {
    if (!/^\d+$/u.test(part)) return null;
    const value = Number(part);
    if (!Number.isFinite(value) || value < 0) return null;
    values.push(value);
  }
  const p0 = values[0] ?? 0;
  const p1 = values[1] ?? 0;
  const p2 = values[2] ?? 0;
  const seconds = parts.length === 2 ? p0 * 60 + p1 : p0 * 3_600 + p1 * 60 + p2;
  const totalMs = days * 86_400_000 + seconds * 1_000;
  if (!Number.isFinite(totalMs) || totalMs < 0) return null;
  const startMs = nowMs - totalMs;
  return Number.isFinite(startMs) ? startMs : null;
}

/**
 * Best-effort process creation time in epoch ms (used to catch PID reuse).
 *
 * POSIX: `ps -o etime=` is locale-independent and works on both macOS and Linux. Windows:
 * the CIM process CreationDate. Returns null when unreadable — the caller then declines to
 * kill (uncertain identity → skip).
 */
export async function readProcessStartMs(
  pid: number,
  platform: NodeJS.Platform = process.platform,
): Promise<number | null> {
  if (platform === 'win32') {
    const result = await queryWindowsProcess(pid);
    return result?.startMs ?? null;
  }
  const result = await runCapture(PS_BINARY, ['-p', String(pid), '-o', 'etime='], 3_000);
  if (result === null) return null;
  return parseEtimeToMs(result.stdout.trim());
}

const PROCESS_START_TOLERANCE_MS = 60_000;

/**
 * Write `directory/fileName` via an exclusive temp file + atomic rename (P0-02).
 *
 * The temp is created `O_CREAT|O_EXCL|O_NOFOLLOW` with mode 0600, so it can neither reuse
 * an existing name nor follow a planted symlink. `rename` replaces the destination entry
 * itself rather than following a symlink there — a `container.log` symlink to a host file
 * can therefore never be written through.
 */
export async function writeAtomicFileNoFollow(
  directory: string,
  fileName: string,
  content: string,
): Promise<void> {
  const dirInfo = await lstat(directory).catch(() => null);
  if (dirInfo === null || dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
    throw new Error(`目录不可写（不存在、符号链接或非目录）：${JSON.stringify(directory)}`);
  }
  const tmp = join(
    directory,
    `.${fileName}.${String(process.pid)}.${randomBytes(6).toString('hex')}.tmp`,
  );
  const noFollow = process.platform === 'win32' ? 0 : (fsConstants.O_NOFOLLOW ?? 0);
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollow;
  let handle;
  try {
    handle = await open(tmp, flags, 0o600);
    await handle.writeFile(content, 'utf8');
  } catch (error) {
    await handle?.close().catch(() => {});
    await unlink(tmp).catch(() => {});
    throw error;
  }
  await handle.close().catch(() => {});
  try {
    await rename(tmp, join(directory, fileName));
  } catch (error) {
    await unlink(tmp).catch(() => {});
    throw error;
  }
}

async function lstatOutcome(
  path: string,
): Promise<
  | { kind: 'ok'; info: Awaited<ReturnType<typeof lstat>> }
  | { kind: 'missing' }
  | { kind: 'error' }
> {
  try {
    return { kind: 'ok', info: await lstat(path) };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' ? { kind: 'missing' } : { kind: 'error' };
  }
}

export interface JobDirIdentity {
  realWorkdirRoot: string;
  /** Lexical job directory path (`join(workdirRoot, jobId)`). */
  jobDir: string;
  realJobDir: string;
  dev: number;
  ino: number;
}

/**
 * Capture the trusted identity of a freshly created job directory (P0-02): its real
 * workdir root, real path, and dev/ino. Persisted on the in-memory job record so later
 * control writes, artifact collection and secret cleanup can prove the directory was not
 * swapped for a symlink/different directory at the same path.
 */
export async function captureJobDirIdentity(
  workspaceDir: string,
  workdirRoot?: string,
): Promise<JobDirIdentity> {
  const jobDir = resolve(workspaceDir);
  const lexicalRoot = resolve(workdirRoot ?? dirname(jobDir));
  const realWorkdirRoot = await realpath(lexicalRoot);
  const info = await lstat(jobDir);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error(`jobDir 不是真实目录：${JSON.stringify(jobDir)}`);
  }
  const realJobDir = await realpath(jobDir);
  if (!isWithin(realWorkdirRoot, realJobDir)) {
    throw new Error(`jobDir 逃逸出 workdirRoot：${JSON.stringify(jobDir)}`);
  }
  return { realWorkdirRoot, jobDir, realJobDir, dev: info.dev, ino: info.ino };
}

/**
 * Verify `identity.jobDir` is STILL a real (non-symlink) directory under the same real
 * workdir root, with the same dev/ino and same realpath as at creation. Fails closed on
 * any error/mismatch (P0-02).
 */
export async function verifyJobDirIdentity(identity: JobDirIdentity): Promise<boolean> {
  try {
    const info = await lstat(identity.jobDir);
    if (info.isSymbolicLink() || !info.isDirectory()) return false;
    if (info.dev !== identity.dev || info.ino !== identity.ino) return false;
    const realJobDir = await realpath(identity.jobDir);
    if (realJobDir !== identity.realJobDir) return false;
    const realParent = await realpath(dirname(identity.jobDir));
    if (realParent !== identity.realWorkdirRoot) return false;
    return isWithin(identity.realWorkdirRoot, realJobDir);
  } catch {
    return false;
  }
}

/**
 * Remove a job's `input/secrets` ONLY after proving the job directory identity (when
 * supplied) and walking every path segment from the trusted `workdirRoot` with
 * `lstat`+`realpath` (no symlink/junction anywhere, realpath inside real root) (P0-02/P1-03).
 *
 * The relative path is computed between the SAME LEXICAL root (`resolve(workdirRoot)`) and
 * `resolve(workspaceDir)` first, so macOS `/tmp/...` vs its `/private/tmp/...` realpath alias
 * does not produce a bogus `../../tmp/...` path. Only `ENOENT` means "already gone → true";
 * `EACCES`/`EPERM`/`EIO` or any other error returns false so the caller keeps its registry
 * record and retries later.
 */
export async function removeSecretsSafely(
  workdirRoot: string,
  workspaceDir: string,
  identity?: JobDirIdentity,
): Promise<boolean> {
  try {
    if (identity !== undefined) {
      if (!(await verifyJobDirIdentity(identity))) return false;
    }
    const lexicalRoot = resolve(workdirRoot);
    const rel = relative(lexicalRoot, resolve(workspaceDir));
    if (!isContainedRelativePath(rel)) return false;
    const realRoot = await realpath(workdirRoot);
    let current = realRoot;
    for (const segment of rel.split(sep)) {
      if (segment === '' || segment === '.') continue;
      const next = join(current, segment);
      const probe = await lstatOutcome(next);
      if (probe.kind === 'missing') return true;
      if (probe.kind === 'error') return false;
      if (probe.info.isSymbolicLink()) return false;
      const realNext = await realpath(next).catch(() => null);
      if (realNext === null || !isWithin(realRoot, realNext)) return false;
      current = next;
    }
    let realSecrets: string | null = null;
    for (const segment of ['input', 'secrets']) {
      const next = join(current, segment);
      const probe = await lstatOutcome(next);
      if (probe.kind === 'missing') return true;
      if (probe.kind === 'error') return false;
      if (probe.info.isSymbolicLink()) return false;
      const realNext = await realpath(next).catch(() => null);
      if (realNext === null || !isWithin(realRoot, realNext)) return false;
      current = next;
      if (segment === 'secrets') realSecrets = realNext;
    }
    if (realSecrets === null) return true;
    await removeDirWithRetry(realSecrets);
    return true;
  } catch {
    return false;
  }
}

/**
 * Persistent PID registry for the local process sandbox.
 *
 * Stores one JSON array at `<workdirRoot>/.runtime/active-processes.json` (file 0600,
 * directory 0700), written atomically (temp + rename) through a serial queue so
 * concurrent register/unregister calls cannot interleave and corrupt it. One instance is
 * shared per normalized `workdirRoot` via `getSharedProcessRegistry`, and its startup
 * `reconcileOrphans()` runs once behind `ensureStartupReconcile()`.
 */
export class ProcessRegistry {
  private readonly filePath: string;
  private readonly directory: string;
  private readonly workdirRoot: string;
  private readonly platform: NodeJS.Platform;
  private readonly killGraceMs: number;
  private readonly readCommand: (pid: number) => Promise<string | null>;
  private readonly readStartTime: (pid: number) => Promise<number | null>;
  private readonly hasCustomReaders: boolean;
  private queue: Promise<unknown> = Promise.resolve();
  private startupReconcile?: Promise<ReconcileSummary>;

  constructor(options: ProcessRegistryOptions) {
    this.workdirRoot = options.workdirRoot;
    this.directory = join(options.workdirRoot, '.runtime');
    this.filePath = join(this.directory, 'active-processes.json');
    this.platform = options.platform ?? process.platform;
    this.killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
    this.readCommand =
      options.readProcessCommand ?? ((pid) => readProcessCommand(pid, this.platform));
    this.readStartTime =
      options.readProcessStartMs ?? ((pid) => readProcessStartMs(pid, this.platform));
    this.hasCustomReaders =
      options.readProcessCommand !== undefined || options.readProcessStartMs !== undefined;
  }

  /** Serialise every read/modify/write against a single promise chain. */
  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * Run the startup orphan sweep exactly once per registry (P1-04). Concurrent callers
   * share the same promise; a failure yields an empty summary rather than throwing startup.
   */
  ensureStartupReconcile(): Promise<ReconcileSummary> {
    if (this.startupReconcile === undefined) {
      this.startupReconcile = this.reconcileOrphans().catch(() => ({
        killed: 0,
        skipped: 0,
        dead: 0,
      }));
    }
    return this.startupReconcile;
  }

  private async readRecords(): Promise<ActiveProcessRecord[]> {
    try {
      const raw = await readFile(this.filePath, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(isActiveProcessRecord);
    } catch {
      return [];
    }
  }

  private async writeRecords(records: ActiveProcessRecord[]): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await chmod(this.directory, 0o700).catch(() => {});
    const tmp = join(this.directory, `active-processes.${String(process.pid)}.${randomBytes(6).toString('hex')}.tmp`);
    await writeFile(tmp, JSON.stringify(records), { mode: 0o600 });
    await chmod(tmp, 0o600).catch(() => {});
    await rename(tmp, this.filePath);
    await chmod(this.filePath, 0o600).catch(() => {});
  }

  /** Record a freshly spawned job. Replaces any existing record for the same jobId. */
  register(record: ActiveProcessRecord): Promise<void> {
    return this.enqueue(async () => {
      const records = await this.readRecords();
      const next = records.filter((entry) => entry.jobId !== record.jobId);
      next.push(record);
      await this.writeRecords(next);
    });
  }

  /** Drop a job's record (call once the process tree has been reaped). */
  unregister(jobId: string): Promise<void> {
    return this.enqueue(async () => {
      const records = await this.readRecords();
      const next = records.filter((entry) => entry.jobId !== jobId);
      if (next.length === records.length) return;
      await this.writeRecords(next);
    });
  }

  /** Snapshot of the currently recorded live jobs (diagnostics/tests). */
  list(): Promise<ActiveProcessRecord[]> {
    return this.enqueue(() => this.readRecords());
  }

  /**
   * Sweep records left by a previous (crashed) control plane:
   * - a live `ownerPid` means an active sibling instance (or self): SKIP, never kill;
   * - dead processes → drop the record only when its leftover secrets were cleaned safely;
   * - live processes whose command/identity/start-time cannot be strictly confirmed → SKIP;
   * - live processes confirmed as ours → kill the whole tree, then drop the record; if the
   *   kill or secret cleanup cannot be confirmed the record is KEPT for a later sweep.
   */
  reconcileOrphans(): Promise<ReconcileSummary> {
    return this.enqueue(async () => {
      const records = await this.readRecords();
      if (records.length === 0) return { killed: 0, skipped: 0, dead: 0 };
      const survivors: ActiveProcessRecord[] = [];
      let killed = 0;
      let skipped = 0;
      let dead = 0;
      for (const record of records) {
        const ownerPid = typeof record.ownerPid === 'number' ? record.ownerPid : 0;
        if (ownerPid > 0 && isProcessAlive(ownerPid)) {
          // Active owner (possibly another sandbox/selftest instance, or ourselves): never
          // treat its job as an orphan.
          skipped += 1;
          survivors.push(record);
          continue;
        }
        if (!isProcessAlive(record.pid)) {
          const cleaned = await removeSecretsSafely(this.workdirRoot, record.workspaceDir);
          if (cleaned) {
            dead += 1;
          } else {
            // Unsafe/failed cleanup: keep the record retryable rather than silently drop it.
            skipped += 1;
            survivors.push(record);
          }
          continue;
        }
        // Identity check (strict argv token + absolute entry path + finite creation time)
        // lives in a closure passed to killProcessTree so it is re-evaluated as close as
        // possible to the first signal — a stale snapshot is never reused for a new PID.
        const verifyTarget = async (): Promise<boolean> => {
          const useCombinedWindowsQuery = this.platform === 'win32' && !this.hasCustomReaders;
          let command: string | null = null;
          let startMs: number | null = null;
          if (useCombinedWindowsQuery) {
            const queried = await queryWindowsProcess(record.pid).catch(() => null);
            command = queried?.command ?? null;
            startMs = queried?.startMs ?? null;
          } else {
            try {
              command = await this.readCommand(record.pid);
            } catch {
              command = null;
            }
          }
          if (command === null || !identityMatches(record, command)) return false;
          if (!useCombinedWindowsQuery) {
            try {
              startMs = await this.readStartTime(record.pid);
            } catch {
              startMs = null;
            }
          }
          if (
            startMs === null ||
            !Number.isFinite(startMs) ||
            !Number.isFinite(record.startedAt) ||
            record.startedAt <= 0 ||
            Math.abs(startMs - record.startedAt) > PROCESS_START_TOLERANCE_MS
          ) {
            return false;
          }
          return true;
        };
        const preVerified = await verifyTarget();
        if (!preVerified) {
          skipped += 1;
          survivors.push(record);
          continue;
        }
        let confirmed = false;
        try {
          confirmed = await killProcessTree(record.pid, {
            platform: this.platform,
            graceMs: this.killGraceMs,
            verifyTarget,
          });
        } catch {
          confirmed = false;
        }
        if (confirmed && !isProcessAlive(record.pid)) {
          const cleaned = await removeSecretsSafely(this.workdirRoot, record.workspaceDir);
          if (cleaned) {
            killed += 1;
          } else {
            skipped += 1;
            survivors.push(record);
          }
        } else {
          // Still alive (or unconfirmable) after the kill: keep the record and report it.
          skipped += 1;
          survivors.push(record);
        }
      }
      await this.writeRecords(survivors);
      return { killed, skipped, dead };
    });
  }
}

/** One shared registry per normalized (resolved) workdirRoot (P1-04). */
const sharedRegistries = new Map<string, ProcessRegistry>();

/**
 * Return the process-wide registry for `workdirRoot`, keyed by its resolved path so two
 * spellings of the same root share one serialized queue and one startup reconcile barrier.
 */
export function getSharedProcessRegistry(workdirRoot: string): ProcessRegistry {
  const key = resolve(workdirRoot);
  const existing = sharedRegistries.get(key);
  if (existing !== undefined) return existing;
  const registry = new ProcessRegistry({ workdirRoot: key });
  sharedRegistries.set(key, registry);
  return registry;
}
