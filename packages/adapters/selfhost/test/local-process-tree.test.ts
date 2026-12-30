import { spawn, type ChildProcess } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ProcessRegistry,
  getSharedProcessRegistry,
  isContainedRelativePath,
  isProcessAlive,
  killProcessTree,
  parseEtimeToMs,
  nonceArg,
  readProcessCommand,
  removeDirWithRetry,
  removeSecretsSafely,
  resolveNodeEnv,
  windowsPowerShellEnv,
  writeAtomicFileNoFollow,
  type ActiveProcessRecord,
} from '../src/local-process-tree.js';

/**
 * Issue #182: the local process sandbox needs a whole-tree kill, Windows-safe directory
 * cleanup, a minimal child env, and an orphan registry that can never kill a stranger.
 *
 * These tests spawn real Node process trees (parent → child → grandchild) rather than
 * mocking `process.kill`, because the whole point is that group signalling actually
 * reaps grandchildren that a plain `child.kill()` would leave behind.
 */

const spawned: ChildProcess[] = [];

function track(child: ChildProcess): ChildProcess {
  spawned.push(child);
  return child;
}

afterEach(async () => {
  for (const child of spawned.splice(0)) {
    try {
      await killProcessTree(child);
    } catch {
      // Already gone.
    }
  }
});

const sleep = (ms: number): Promise<void> =>
  new Promise((resolvePromise) => setTimeout(resolvePromise, ms));

async function waitForFile(path: string, timeoutMs = 5_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return await readFile(path, 'utf8');
    } catch {
      if (Date.now() > deadline) throw new Error(`file not created: ${path}`);
      await sleep(25);
    }
  }
}

/** Spawn a real script file so its absolute entry path appears in `ps`'s command line. */
async function spawnScript(
  dir: string,
  name: string,
  extraArgs: string[] = [],
): Promise<{ child: ChildProcess; scriptPath: string }> {
  const scriptPath = join(dir, name);
  await writeFile(scriptPath, 'setInterval(() => {}, 1000);\n', 'utf8');
  const child = track(
    spawn(process.execPath, [scriptPath, ...extraArgs], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    }),
  );
  return { child, scriptPath };
}

async function deadPid(): Promise<number> {
  const child = track(
    spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore', windowsHide: true }),
  );
  await new Promise<void>((resolvePromise) => child.once('exit', () => resolvePromise()));
  return child.pid as number;
}

/** Parent → child → grandchild tree; each process writes the next PID it spawned. */
async function spawnTree(root: string): Promise<{ parent: ChildProcess; pids: number[] }> {
  // Middle script (CJS, run with `node -e`): spawns the grandchild, writes its pid, sleeps.
  const middleCode = [
    "const { spawn } = require('node:child_process');",
    "const { writeFileSync } = require('node:fs');",
    "const gc = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });",
    'writeFileSync(process.argv[1], String(gc.pid));',
    'setInterval(()=>{},1000);',
  ].join('\n');
  const pidsFile = join(root, 'tree-pids.json');
  const gcPidFile = join(root, 'grandchild.pid');
  // Wrapper script (ESM): spawns the middle process, records both pids, sleeps.
  const wrapperPath = join(root, 'tree-wrapper.mjs');
  await writeFile(
    wrapperPath,
    [
      "import { spawn } from 'node:child_process';",
      "import { writeFileSync } from 'node:fs';",
      `const middleCode = ${JSON.stringify(middleCode)};`,
      `const gcPidFile = ${JSON.stringify(gcPidFile)};`,
      `const pidsFile = ${JSON.stringify(pidsFile)};`,
      "const middle = spawn(process.execPath, ['-e', middleCode, gcPidFile], { stdio: 'ignore' });",
      'writeFileSync(pidsFile, JSON.stringify({ parent: process.pid, child: middle.pid }));',
      'setInterval(()=>{},1000);',
    ].join('\n'),
    'utf8',
  );
  const parent = track(
    spawn(process.execPath, [wrapperPath], { detached: true, stdio: 'ignore', windowsHide: true }),
  );
  const raw = JSON.parse(await waitForFile(pidsFile)) as { parent: number; child: number };
  const gcRaw = await waitForFile(gcPidFile);
  const grandchild = Number.parseInt(gcRaw.trim(), 10);
  return { parent, pids: [raw.parent, raw.child, grandchild] };
}

describe('killProcessTree', () => {
  it('force-kills a real parent → child → grandchild tree (POSIX group signal)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sl-tree-'));
    try {
      const { parent, pids } = await spawnTree(root);
      for (const pid of pids) {
        expect(isProcessAlive(pid)).toBe(true);
      }
      await killProcessTree(parent, { graceMs: 1_000 });
      // Give the OS a moment to reap; group SIGTERM/SIGKILL is synchronous but the
      // parent handle's exit event may lag by a tick.
      await sleep(100);
      for (const pid of pids) {
        expect(isProcessAlive(pid)).toBe(false);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000);

  it('is a no-op for a null target', async () => {
    await expect(killProcessTree(undefined)).resolves.toBe(true);
  });

  it('taskkill call passes /PID <pid> /T /F and non-zero exit returns false without spawning real taskkill (P1-5)', async () => {
    const captures: Array<{ command: string; args: string[] }> = [];
    const signals: Array<{ target: number; signal: string | number | undefined }> = [];
    const hooks = {
      runCapture: async (command: string, args: string[]) => {
        captures.push({ command, args });
        return { code: 1, stdout: '' };
      },
      signal: (target: number, signal: NodeJS.Signals | 0) => {
        signals.push({ target, signal });
      },
      probe: () => 'gone' as const,
      groupAlive: () => false,
    };
    const confirmed = await killProcessTree(999_999, {
      platform: 'win32',
      graceMs: 10,
      __testHooks: hooks,
    });
    expect(confirmed).toBe(false);
    expect(captures).toHaveLength(1);
    expect(captures[0]?.command).toMatch(/taskkill(\.exe)?$/u);
    expect(captures[0]?.args).toEqual(['/PID', '999999', '/T', '/F']);
    // Bare-PID orphan: non-zero taskkill must never fall back to a raw process signal.
    expect(signals).toEqual([]);
  });

  it('taskkill non-zero exit with a live ChildProcess falls back only via the handle and returns false (P1-5)', async () => {
    const captures: Array<{ command: string; args: string[] }> = [];
    const hookSignals: Array<{ target: number; signal: string | number | undefined }> = [];
    const childKills: Array<string | number | undefined> = [];
    const fakeChild = {
      pid: 999_999,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      stdin: undefined,
      stdout: undefined,
      stderr: undefined,
      kill(signal?: string | number) {
        childKills.push(signal);
        fakeChild.exitCode = 0;
        return true;
      },
      once() {
        return fakeChild;
      },
      off() {
        return fakeChild;
      },
    };
    const hooks = {
      runCapture: async (command: string, args: string[]) => {
        captures.push({ command, args });
        return { code: 2, stdout: '' };
      },
      signal: (target: number, signal: NodeJS.Signals | 0) => {
        hookSignals.push({ target, signal });
      },
      probe: (pid: number) => (pid === 999_999 && fakeChild.exitCode === null ? 'alive' : 'gone'),
      groupAlive: () => false,
    };
    const killSpy = vi.spyOn(process, 'kill');
    let confirmed = false;
    try {
      confirmed = await killProcessTree(fakeChild as never, {
        platform: 'win32',
        graceMs: 10,
        __testHooks: hooks,
      });
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
    }
    expect(confirmed).toBe(false);
    expect(captures[0]?.args).toEqual(['/PID', '999999', '/T', '/F']);
    expect(childKills).toEqual(['SIGKILL']);
    expect(hookSignals).toEqual([{ target: 999_999, signal: 'SIGTERM' }]);
  });

  it.skipIf(process.platform === 'win32')('does not signal an exited root PID when escalating SIGKILL while a grandchild survives (P0-01 / P1-6)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sl-root-exit-'));
    const pidsFile = join(root, 'pids.json');
    const wrapperPath = join(root, 'root-exit.mjs');
    // The grandchild installs its SIGTERM-ignore handler BEFORE writing the ready/PID file,
    // so observing the file proves it is ready to survive SIGTERM when escalation starts.
    const grandchildCode = [
      'const fs = require("node:fs");',
      'process.on("SIGTERM", () => {});',
      'setInterval(() => {}, 1000);',
      `fs.writeFileSync(${JSON.stringify(pidsFile)}, JSON.stringify({ root: Number(process.argv[1]), gc: process.pid }));`,
    ].join(';');
    await writeFile(
      wrapperPath,
      [
        "import { spawn } from 'node:child_process';",
        `spawn(process.execPath, ['-e', ${JSON.stringify(grandchildCode)}, String(process.pid)], { stdio: 'ignore' });`,
        'setInterval(() => {}, 1000);',
      ].join('\n'),
      'utf8',
    );
    const child = track(
      spawn(process.execPath, [wrapperPath], { detached: true, stdio: 'ignore', windowsHide: true }),
    );
    const realKill = process.kill.bind(process);
    const calls: Array<{
      target: number;
      signal: string | number | undefined;
      rootExited: boolean;
    }> = [];
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(((
      target: number | string,
      signal?: string | number,
    ) => {
      calls.push({
        target: Number(target),
        signal,
        rootExited: child.exitCode !== null || child.signalCode !== null,
      });
      return realKill(target as never, signal as never);
    }) as typeof process.kill);
    try {
      const ids = JSON.parse(await waitForFile(pidsFile)) as { root: number; gc: number };
      const confirmed = await killProcessTree(child, { graceMs: 250 });
      expect(confirmed).toBe(true);
      await sleep(100);
      expect(isProcessAlive(ids.root)).toBe(false);
      expect(isProcessAlive(ids.gc)).toBe(false);
      // Once the root handle had exited, escalation must not signal rootPid or -rootPid.
      const badAfterExit = calls.filter(
        (call) =>
          call.rootExited &&
          (call.signal ?? 0) !== 0 &&
          (call.target === ids.root || call.target === -ids.root),
      );
      expect(badAfterExit).toEqual([]);
      // It did escalate with SIGKILL against the surviving grandchild PID.
      expect(
        calls.some(
          (call) => call.target === ids.gc && call.signal === 'SIGKILL' && !call.rootExited,
        ) ||
          calls.some((call) => call.target === ids.gc && call.signal === 'SIGKILL'),
      ).toBe(true);
    } finally {
      killSpy.mockRestore();
      await killProcessTree(child, { graceMs: 100 }).catch(() => false);
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000);

  it('never expands tracked descendants when root PID 101 is reused with a +30s start time after TERM (P0-1)', async () => {
    const baseStart = Date.now() - 60_000;
    const newRootStart = Date.now() - 30_000;
    const formatEtime = (startMs: number): string => {
      const ageSec = Math.max(0, Math.floor((Date.now() - startMs) / 1000));
      const mm = String(Math.floor(ageSec / 60)).padStart(2, '0');
      const ss = String(ageSec % 60).padStart(2, '0');
      return `${mm}:${ss}`;
    };
    const alive = new Set<number>([101, 102, 103]);
    let rootReused = false;
    const signals: Array<{ target: number; signal: NodeJS.Signals | 0 }> = [];
    const hooks = {
      probe: (pid: number) => (alive.has(pid) ? ('alive' as const) : ('gone' as const)),
      groupAlive: () => false,
      signal: (target: number, signal: NodeJS.Signals | 0) => {
        signals.push({ target, signal });
        if (signal === 0) return;
        if (
          (target === 101 || target === -101) &&
          signal === 'SIGTERM' &&
          !rootReused
        ) {
          // Original root 101 exits; immediately an unrelated process reuses PID 101 with
          // a start time 30s later and has its own child 103.
          rootReused = true;
          alive.delete(101);
          alive.add(101);
        } else if (target === 102 && signal === 'SIGKILL') {
          alive.delete(102);
        }
      },
      runCapture: async (_command: string, args: string[]) => {
        if (args.includes('-A')) {
          if (!rootReused) {
            return {
              code: 0,
              stdout: [
                `101 1 101 ${formatEtime(baseStart)}`,
                `102 101 101 ${formatEtime(baseStart)}`,
              ].join('\n'),
            };
          }
          return {
            code: 0,
            stdout: [
              `101 1 101 ${formatEtime(newRootStart)}`,
              `103 101 101 ${formatEtime(newRootStart)}`,
            ].join('\n'),
          };
        }
        const index = args.indexOf('-p');
        const requested = (args[index + 1] ?? '').split(',').map(Number);
        const lines: string[] = [];
        for (const pid of requested) {
          if (!alive.has(pid)) continue;
          if (pid === 101) {
            const start = rootReused ? newRootStart : baseStart;
            lines.push(`101 101 ${formatEtime(start)}`);
          } else if (pid === 102) {
            lines.push(`102 101 ${formatEtime(baseStart)}`);
          } else if (pid === 103) {
            lines.push(`103 101 ${formatEtime(newRootStart)}`);
          }
        }
        return { code: 0, stdout: lines.join('\n') };
      },
    };
    const confirmed = await killProcessTree(101, {
      platform: 'linux',
      graceMs: 30,
      __testHooks: hooks,
    });
    // The unrelated reused root 101 is uncertain, so the kill fails closed.
    expect(confirmed).toBe(false);
    const sigkills = signals.filter((entry) => entry.signal === 'SIGKILL').map((e) => e.target);
    // ONLY the previously-confirmed descendant 102 gets SIGKILL.
    expect(sigkills).toEqual([102]);
    // Unrelated new child 103 is NEVER signalled, and reused root 101 gets no SIGKILL.
    expect(signals.some((entry) => entry.target === 103 || entry.target === -103)).toBe(false);
    expect(signals.some((entry) => entry.signal === 'SIGKILL' && (entry.target === 101 || entry.target === -101))).toBe(false);
    // 103 was never even added to tracked (its row only appears in the fresh snapshot).
    expect(alive.has(103)).toBe(true);
  }, 20_000);

  it('escalates SIGKILL to an owned old child even when verifyTarget turns false after root exit (R5 P1)', async () => {
    const baseStart = Date.now() - 60_000;
    const formatEtime = (startMs: number): string => {
      const ageSec = Math.max(0, Math.floor((Date.now() - startMs) / 1000));
      const mm = String(Math.floor(ageSec / 60)).padStart(2, '0');
      const ss = String(ageSec % 60).padStart(2, '0');
      return `${mm}:${ss}`;
    };
    const alive = new Set<number>([101, 102]);
    const signals: Array<{ target: number; signal: NodeJS.Signals | 0 }> = [];
    const hooks = {
      probe: (pid: number) => (alive.has(pid) ? ('alive' as const) : ('gone' as const)),
      groupAlive: () => false,
      signal: (target: number, signal: NodeJS.Signals | 0) => {
        signals.push({ target, signal });
        if (signal === 0) return;
        if ((target === 101 || target === -101) && signal === 'SIGTERM' && alive.has(101)) {
          alive.delete(101);
        } else if (target === 102 && signal === 'SIGKILL') {
          alive.delete(102);
        }
        // 102 deliberately ignores SIGTERM (stays owned until SIGKILL).
      },
      runCapture: async (_command: string, args: string[]) => {
        if (args.includes('-A')) {
          if (!alive.has(101)) return { code: 0, stdout: '' };
          return {
            code: 0,
            stdout: [
              `101 1 101 ${formatEtime(baseStart)}`,
              `102 101 101 ${formatEtime(baseStart)}`,
            ].join('\n'),
          };
        }
        const index = args.indexOf('-p');
        const requested = (args[index + 1] ?? '').split(',').map(Number);
        const lines: string[] = [];
        for (const pid of requested) {
          if (!alive.has(pid)) continue;
          lines.push(`${pid} 101 ${formatEtime(baseStart)}`);
        }
        return { code: 0, stdout: lines.join('\n') };
      },
    };
    let verifyCalls = 0;
    const verifyTarget = async (): Promise<boolean> => {
      verifyCalls += 1;
      // First call authorizes SIGTERM; subsequent calls happen after root 101 exited and
      // can no longer read its command line, so they return false.
      return verifyCalls === 1;
    };
    const confirmed = await killProcessTree(101, {
      platform: 'linux',
      graceMs: 30,
      verifyTarget,
      __testHooks: hooks,
    });
    expect(confirmed).toBe(true);
    expect(verifyCalls).toBeGreaterThanOrEqual(2);
    const sigkills = signals.filter((entry) => entry.signal === 'SIGKILL').map((e) => e.target);
    expect(sigkills).toContain(102);
    expect(sigkills).not.toContain(101);
    expect(sigkills).not.toContain(-101);
    // SIGTERM must actually have been authorized first (root + group).
    expect(signals.some((entry) => entry.target === 101 && entry.signal === 'SIGTERM')).toBe(true);
    expect(signals.some((entry) => entry.target === -101 && entry.signal === 'SIGTERM')).toBe(true);
  }, 20_000);

  it.each([
    ['missing ps row', 'missing'],
    ['invalid etime', 'invalid'],
  ] as const)(
    'treats live PID with %s as uncertain: no termination signal and returns false (P1-3)',
    async (label, mode) => {
      const startMs = Date.now() - 60_000;
      const formatEtime = (): string => {
        const ageSec = Math.max(0, Math.floor((Date.now() - startMs) / 1000));
        const mm = String(Math.floor(ageSec / 60)).padStart(2, '0');
        const ss = String(ageSec % 60).padStart(2, '0');
        return `${mm}:${ss}`;
      };
      const alive = new Set<number>([201]);
      const signals: Array<{ target: number; signal: NodeJS.Signals | 0 }> = [];
      const hooks = {
        probe: (pid: number) => (alive.has(pid) ? ('alive' as const) : ('gone' as const)),
        groupAlive: () => false,
        signal: (target: number, signal: NodeJS.Signals | 0) => {
          signals.push({ target, signal });
          if (signal !== 0 && (target === 201 || target === -201)) alive.delete(201);
        },
        runCapture: async (_command: string, args: string[]) => {
          if (args.includes('-A')) {
            return { code: 0, stdout: `201 1 201 ${formatEtime()}` };
          }
          return {
            code: 0,
            stdout: mode === 'missing' ? '' : '201 201 bad-etime',
          };
        },
      };
      const confirmed = await killProcessTree(201, {
        platform: 'linux',
        graceMs: 20,
        __testHooks: hooks,
      });
      expect(label.length).toBeGreaterThan(0);
      expect(confirmed).toBe(false);
      expect(signals.filter((entry) => (entry.signal ?? 0) !== 0)).toEqual([]);
      expect(alive.has(201)).toBe(true);
    },
    20_000,
  );

  it('sends ZERO signals (not even pid/-pid/taskkill) once the child already exited (P0-01)', async () => {
    const child = track(
      spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore', windowsHide: true }),
    );
    await new Promise<void>((resolvePromise) => child.once('exit', () => resolvePromise()));
    expect(child.exitCode).toBe(0);
    const killSpy = vi.spyOn(process, 'kill');
    const childKillSpy = vi.spyOn(child, 'kill');
    try {
      await expect(killProcessTree(child, { graceMs: 50, platform: 'win32' })).resolves.toBe(true);
      expect(killSpy).not.toHaveBeenCalled();
      expect(childKillSpy).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
      childKillSpy.mockRestore();
    }
  });

  it('reports false on Windows when taskkill fails and the tree cannot be confirmed (P1-06)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sl-win-confirm-'));
    try {
      // Simulate the Windows branch on this host: taskkill.exe is absent / fails, so the
      // fallback may reap the direct child but the tree status is unconfirmed -> false.
      const { child } = await spawnScript(root, 'win-fallback.mjs');
      await sleep(100);
      let confirmed: boolean | undefined;
      try {
        confirmed = await killProcessTree(child, { graceMs: 100, platform: 'win32' });
      } finally {
        await killProcessTree(child, { graceMs: 100 }).catch(() => false);
      }
      if (process.platform !== 'win32') {
        expect(confirmed).toBe(false);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000);
});

describe('parseEtimeToMs (P0-01)', () => {
  const now = 1_700_000_000_000;
  it('parses valid ps etime forms into epoch ms', () => {
    expect(parseEtimeToMs('01:02', now)).toBe(now - 62_000);
    expect(parseEtimeToMs('02:03:04', now)).toBe(now - (2 * 3_600 + 3 * 60 + 4) * 1_000);
    expect(parseEtimeToMs('1-02:03:04', now)).toBe(
      now - (86_400 + 2 * 3_600 + 3 * 60 + 4) * 1_000,
    );
  });

  it('returns null for malformed/negative/NaN day or time fields (fail closed)', () => {
    expect(parseEtimeToMs('', now)).toBeNull();
    expect(parseEtimeToMs('abc-01:02', now)).toBeNull();
    expect(parseEtimeToMs('NaN-01:02', now)).toBeNull();
    expect(parseEtimeToMs('-01:02', now)).toBeNull();
    expect(parseEtimeToMs('1-xx:02', now)).toBeNull();
    expect(parseEtimeToMs('1-02:-3', now)).toBeNull();
    expect(parseEtimeToMs('1-02:03:04:05', now)).toBeNull();
    expect(parseEtimeToMs('01:02', Number.NaN)).toBeNull();
  });
});

describe('removeDirWithRetry', () => {
  it('removes a directory tree containing files', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sl-rm-'));
    const nested = join(root, 'a', 'b');
    await writeFile(join(root, 'a', 'file.txt'), 'x', 'utf8').catch(async () => {
      const { mkdir } = await import('node:fs/promises');
      await mkdir(nested, { recursive: true });
    });
    await removeDirWithRetry(root);
    await expect(stat(root)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('succeeds silently when the directory is already gone', async () => {
    await expect(removeDirWithRetry(join(tmpdir(), 'sl-does-not-exist-xyz'))).resolves.toBeUndefined();
  });
});

describe('resolveNodeEnv', () => {
  it('keeps only the POSIX allow-list and pins every temp/home variable to tmpDir', () => {
    const env = resolveNodeEnv(
      {
        PATH: '/usr/bin',
        LANG: 'en_US.UTF-8',
        TZ: 'UTC',
        NODE_ENV: 'production',
        SECONDLOOP_SIGNING_SECRET: 'do-not-leak',
        SECONDLOOP_DATABASE_URL: 'postgres://secret',
      },
      '/job/.tmp',
      { platform: 'linux', electron: false },
    );
    expect(env['PATH']).toBe('/usr/bin');
    expect(env['HOME']).toBe('/job/.tmp');
    expect(env['TMPDIR']).toBe('/job/.tmp');
    expect(env['TEMP']).toBe('/job/.tmp');
    expect(env['TMP']).toBe('/job/.tmp');
    expect(env['SECONDLOOP_SIGNING_SECRET']).toBeUndefined();
    expect(env['SECONDLOOP_DATABASE_URL']).toBeUndefined();
    expect(env['ELECTRON_RUN_AS_NODE']).toBeUndefined();
  });

  it('sets ELECTRON_RUN_AS_NODE under Electron and keeps Windows-only vars on win32', () => {
    const env = resolveNodeEnv(
      { PATH: 'C:\\Windows', SystemRoot: 'C:\\Windows', USERPROFILE: 'C:\\Users\\x', TMPDIR: 'C:\\old' },
      'C:\\job\\.tmp',
      { platform: 'win32', electron: true },
    );
    expect(env['SystemRoot']).toBe('C:\\Windows');
    expect(env['USERPROFILE']).toBe('C:\\Users\\x');
    expect(env['ELECTRON_RUN_AS_NODE']).toBe('1');
    expect(env['TMPDIR']).toBe('C:\\job\\.tmp');
  });
});

describe('ProcessRegistry.reconcileOrphans', () => {
  it('kills only strictly identity-matched orphans and never an unrelated live process', async () => {
    const workdirRoot = await mkdtemp(join(tmpdir(), 'sl-registry-'));
    const registry = new ProcessRegistry({ workdirRoot });
    const nonce = 'orphan-nonce-abc';
    try {
      const { child: orphan, scriptPath: orphanScript } = await spawnScript(
        workdirRoot,
        'orphan-keepalive.mjs',
        ['--', nonceArg(nonce)],
      );
      const orphanRecord: ActiveProcessRecord = {
        pid: orphan.pid as number,
        nonce,
        jobId: 'job-orphan',
        startedAt: Date.now(),
        workspaceDir: join(workdirRoot, 'job-orphan'),
        platform: process.platform,
        ownerPid: 0,
        entryPath: orphanScript,
      };
      await registry.register(orphanRecord);

      // Unrelated live process: its command line carries no matching nonce/entry.
      const { child: stranger, scriptPath: strangerScript } = await spawnScript(
        workdirRoot,
        'stranger-keepalive.mjs',
      );
      await registry.register({
        pid: stranger.pid as number,
        nonce: 'not-present-in-command-line',
        jobId: 'job-stranger',
        startedAt: Date.now(),
        workspaceDir: join(workdirRoot, 'job-stranger'),
        platform: process.platform,
        ownerPid: 0,
        entryPath: strangerScript,
      });

      await registry.register({
        pid: await deadPid(),
        nonce: 'dead-nonce',
        jobId: 'job-dead',
        startedAt: Date.now() - 100_000,
        workspaceDir: join(workdirRoot, 'job-dead'),
        platform: process.platform,
        ownerPid: 0,
        entryPath: join(workdirRoot, 'does-not-exist.mjs'),
      });

      const summary = await registry.reconcileOrphans();
      expect(summary.killed).toBeGreaterThanOrEqual(1);
      expect(summary.dead).toBeGreaterThanOrEqual(1);
      expect(summary.skipped).toBeGreaterThanOrEqual(1);

      expect(isProcessAlive(orphan.pid as number)).toBe(false);
      expect(isProcessAlive(stranger.pid as number)).toBe(true);

      const remaining = await registry.list();
      expect(remaining.map((entry) => entry.jobId)).toEqual(['job-stranger']);
    } finally {
      await killProcessTree(spawned.pop()).catch(() => false);
      await rm(workdirRoot, { recursive: true, force: true });
    }
    // 3-4 cold PowerShell/WMI strict-identity re-verifications take 35-45s on loaded Windows CI.
  }, 120_000);

  it('never kills a same-entry process whose nonce differs (PID-reuse safety)', async () => {
    const workdirRoot = await mkdtemp(join(tmpdir(), 'sl-registry-same-'));
    const registry = new ProcessRegistry({ workdirRoot });
    const recordedNonce = 'recorded-nonce-111';
    try {
      const { child: impostor, scriptPath } = await spawnScript(
        workdirRoot,
        'same-entry.mjs',
        ['--', nonceArg('a-different-nonce-222')],
      );
      await registry.register({
        pid: impostor.pid as number,
        nonce: recordedNonce,
        jobId: 'job-same-name',
        startedAt: Date.now(),
        workspaceDir: join(workdirRoot, 'job-same-name'),
        platform: process.platform,
        ownerPid: 0,
        entryPath: scriptPath,
      });

      const summary = await registry.reconcileOrphans();
      expect(summary.killed).toBe(0);
      expect(summary.skipped).toBe(1);
      expect(isProcessAlive(impostor.pid as number)).toBe(true);
    } finally {
      await killProcessTree(spawned.pop()).catch(() => false);
      await rm(workdirRoot, { recursive: true, force: true });
    }
  }, 30_000);

  it('does NOT match prefix/forged nonce arguments (strict argv-token boundaries)', async () => {
    const workdirRoot = await mkdtemp(join(tmpdir(), 'sl-registry-forged-'));
    const registry = new ProcessRegistry({ workdirRoot });
    const nonce = 'tight-nonce';
    try {
      const { child, scriptPath } = await spawnScript(workdirRoot, 'forged.mjs', [
        '--',
        `zz${nonceArg(nonce)}`, // prefix char before the token
        `${nonceArg(nonce)}-extra`, // extends past the token
        `${nonceArg(nonce)}zy`, // suffix after the token
      ]);
      await registry.register({
        pid: child.pid as number,
        nonce,
        jobId: 'job-forged',
        startedAt: Date.now(),
        workspaceDir: join(workdirRoot, 'job-forged'),
        platform: process.platform,
        ownerPid: 0,
        entryPath: scriptPath,
      });

      const summary = await registry.reconcileOrphans();
      expect(summary.killed).toBe(0);
      expect(summary.skipped).toBe(1);
      expect(isProcessAlive(child.pid as number)).toBe(true);
    } finally {
      await killProcessTree(spawned.pop()).catch(() => false);
      await rm(workdirRoot, { recursive: true, force: true });
    }
  }, 30_000);

  it('never kills a reused PID whose start time disagrees with the record (P0-01)', async () => {
    const workdirRoot = await mkdtemp(join(tmpdir(), 'sl-registry-reuse-'));
    const registry = new ProcessRegistry({ workdirRoot });
    const nonce = 'reuse-nonce';
    try {
      const { child, scriptPath } = await spawnScript(workdirRoot, 'reused-pid.mjs', [
        '--',
        nonceArg(nonce),
      ]);
      await registry.register({
        pid: child.pid as number,
        nonce,
        jobId: 'job-reused-pid',
        // A record from an hour ago: the live PID's creation time does not match, so it is
        // a different process that reused the number.
        startedAt: Date.now() - 3_600_000,
        workspaceDir: join(workdirRoot, 'job-reused-pid'),
        platform: process.platform,
        ownerPid: 0,
        entryPath: scriptPath,
      });

      const summary = await registry.reconcileOrphans();
      expect(summary.killed).toBe(0);
      expect(summary.skipped).toBe(1);
      expect(isProcessAlive(child.pid as number)).toBe(true);
    } finally {
      await killProcessTree(spawned.pop()).catch(() => false);
      await rm(workdirRoot, { recursive: true, force: true });
    }
  }, 30_000);

  it('skips jobs whose ownerPid is still alive (active sibling is never an orphan)', async () => {
    const workdirRoot = await mkdtemp(join(tmpdir(), 'sl-registry-owner-'));
    const registry = new ProcessRegistry({ workdirRoot });
    const nonce = 'owner-nonce';
    try {
      const { child, scriptPath } = await spawnScript(workdirRoot, 'owned.mjs', [
        '--',
        nonceArg(nonce),
      ]);
      await registry.register({
        pid: child.pid as number,
        nonce,
        jobId: 'job-owned',
        startedAt: Date.now(),
        workspaceDir: join(workdirRoot, 'job-owned'),
        platform: process.platform,
        ownerPid: process.pid,
        entryPath: scriptPath,
      });

      const summary = await registry.reconcileOrphans();
      expect(summary.killed).toBe(0);
      expect(summary.skipped).toBe(1);
      expect(isProcessAlive(child.pid as number)).toBe(true);
    } finally {
      await killProcessTree(spawned.pop()).catch(() => false);
      await rm(workdirRoot, { recursive: true, force: true });
    }
  }, 30_000);

  it('cleans input/secrets for dead records only inside workdirRoot and keeps replay input', async () => {
    const workdirRoot = await mkdtemp(join(tmpdir(), 'sl-registry-dead-'));
    const outside = await mkdtemp(join(tmpdir(), 'sl-registry-outside-'));
    const registry = new ProcessRegistry({ workdirRoot });
    try {
      const jobDir = join(workdirRoot, 'job-dead-secrets');
      await mkdir(join(jobDir, 'input', 'secrets'), { recursive: true });
      await mkdir(join(jobDir, 'input', 'keep'), { recursive: true });
      await writeFile(join(jobDir, 'input', 'secrets', 'token.txt'), 'secret', 'utf8');
      await writeFile(join(jobDir, 'input', 'keep', 'a.txt'), 'keep', 'utf8');
      const outsideSecrets = join(outside, 'input', 'secrets');
      await mkdir(outsideSecrets, { recursive: true });
      await writeFile(join(outsideSecrets, 'token.txt'), 'secret', 'utf8');

      await registry.register({
        pid: await deadPid(),
        nonce: 'dead-inside',
        jobId: 'job-dead-secrets',
        startedAt: Date.now() - 1_000,
        workspaceDir: jobDir,
        platform: process.platform,
        ownerPid: 0,
        entryPath: join(jobDir, 'run.mjs'),
      });
      await registry.register({
        pid: await deadPid(),
        nonce: 'dead-outside',
        jobId: 'job-dead-outside',
        startedAt: Date.now() - 1_000,
        workspaceDir: outside,
        platform: process.platform,
        ownerPid: 0,
        entryPath: join(outside, 'run.mjs'),
      });

      const summary = await registry.reconcileOrphans();
      expect(summary.dead).toBe(1);
      // A workspace recorded outside workdirRoot is refused and its record retained.
      expect(summary.skipped).toBe(1);
      await expect(stat(join(jobDir, 'input', 'secrets'))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(stat(join(jobDir, 'input', 'keep', 'a.txt'))).resolves.toBeDefined();
      await expect(stat(join(outsideSecrets, 'token.txt'))).resolves.toBeDefined();
      const remaining = await registry.list();
      expect(remaining.map((entry) => entry.jobId)).toEqual(['job-dead-outside']);
    } finally {
      await rm(workdirRoot, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  }, 30_000);

  it('refuses to delete secrets when an intermediate input/ link points outside (P0-02)', async () => {
    const workdirRoot = await mkdtemp(join(tmpdir(), 'sl-registry-link-'));
    const outside = await mkdtemp(join(tmpdir(), 'sl-registry-link-outside-'));
    try {
      const jobDir = join(workdirRoot, 'job-linked');
      await mkdir(jobDir, { recursive: true });
      await mkdir(join(outside, 'secrets'), { recursive: true });
      await writeFile(join(outside, 'secrets', 'victim.txt'), 'do-not-delete', 'utf8');
      try {
        await symlink(outside, join(jobDir, 'input'), 'dir');
      } catch {
        return; // symlink privilege unavailable (some Windows CI)
      }
      const cleaned = await removeSecretsSafely(workdirRoot, jobDir);
      expect(cleaned).toBe(false);
      await expect(stat(join(outside, 'secrets', 'victim.txt'))).resolves.toBeDefined();
    } finally {
      await rm(workdirRoot, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  }, 20_000);

  it('rejects cross-drive/absolute relative paths in the containment helper', () => {
    expect(isContainedRelativePath('job/input/secrets')).toBe(true);
    expect(isContainedRelativePath('')).toBe(false);
    expect(isContainedRelativePath('../x')).toBe(false);
    expect(isContainedRelativePath('..\\x')).toBe(false);
    expect(isContainedRelativePath('/etc/passwd')).toBe(false);
    expect(isContainedRelativePath('C:\\Windows\\System32')).toBe(false);
    expect(isContainedRelativePath('D:/other-drive')).toBe(false);
  });

  it('keeps dead records retryable when input is replaced by a symlink', async () => {
    const workdirRoot = await mkdtemp(join(tmpdir(), 'sl-registry-dead-link-'));
    const outside = await mkdtemp(join(tmpdir(), 'sl-registry-dead-link-out-'));
    const registry = new ProcessRegistry({ workdirRoot });
    try {
      const jobDir = join(workdirRoot, 'job-dead-link');
      await mkdir(jobDir, { recursive: true });
      await mkdir(join(outside, 'secrets'), { recursive: true });
      await writeFile(join(outside, 'secrets', 'victim.txt'), 'keep-me', 'utf8');
      try {
        await symlink(outside, join(jobDir, 'input'), 'dir');
      } catch {
        return;
      }
      await registry.register({
        pid: await deadPid(),
        nonce: 'dead-link',
        jobId: 'job-dead-link',
        startedAt: Date.now() - 1_000,
        workspaceDir: jobDir,
        platform: process.platform,
        ownerPid: 0,
        entryPath: join(jobDir, 'run.mjs'),
      });
      const summary = await registry.reconcileOrphans();
      expect(summary.dead).toBe(0);
      expect(summary.skipped).toBe(1);
      const remaining = await registry.list();
      expect(remaining.map((entry) => entry.jobId)).toEqual(['job-dead-link']);
      await expect(stat(join(outside, 'secrets', 'victim.txt'))).resolves.toBeDefined();
    } finally {
      await rm(workdirRoot, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  }, 20_000);

  it('fails closed with no signal when creation time is NaN/uncomparable (P0-01)', async () => {
    const workdirRoot = await mkdtemp(join(tmpdir(), 'sl-registry-nan-'));
    const nonce = 'nan-start-nonce';
    const registry = new ProcessRegistry({
      workdirRoot,
      readProcessStartMs: async () => Number.NaN,
    });
    try {
      const { child, scriptPath } = await spawnScript(workdirRoot, 'nan.mjs', ['--', nonceArg(nonce)]);
      await registry.register({
        pid: child.pid as number,
        nonce,
        jobId: 'job-nan',
        startedAt: Date.now(),
        workspaceDir: join(workdirRoot, 'job-nan'),
        platform: process.platform,
        ownerPid: 0,
        entryPath: scriptPath,
      });
      const killSpy = vi.spyOn(process, 'kill');
      try {
        const summary = await registry.reconcileOrphans();
        expect(summary.killed).toBe(0);
        expect(summary.skipped).toBe(1);
        expect(isProcessAlive(child.pid as number)).toBe(true);
        const realSignals = killSpy.mock.calls.filter(
          ([pid, signal]) =>
            (signal ?? 0) !== 0 &&
            (Number(pid) === child.pid || Number(pid) === -(child.pid as number)),
        );
        expect(realSignals).toEqual([]);
      } finally {
        killSpy.mockRestore();
      }
    } finally {
      await killProcessTree(spawned.pop()).catch(() => false);
      await rm(workdirRoot, { recursive: true, force: true });
    }
  }, 20_000);

  it('cleans secrets and drops a dead record under the macOS /tmp alias root (P1-03)', async () => {
    if (process.platform !== 'darwin') return;
    const { realpath } = await import('node:fs/promises');
    const realTmp = await realpath('/tmp').catch(() => '/tmp');
    if (realTmp === '/tmp') return;
    const workdirRoot = await mkdtemp('/tmp/sl-alias-');
    const registry = new ProcessRegistry({ workdirRoot });
    try {
      const jobDir = join(workdirRoot, 'job-alias');
      await mkdir(join(jobDir, 'input', 'secrets'), { recursive: true });
      await writeFile(join(jobDir, 'input', 'secrets', 'token.txt'), 'secret', 'utf8');
      await registry.register({
        pid: await deadPid(),
        nonce: 'alias-nonce',
        jobId: 'job-alias',
        startedAt: Date.now() - 1_000,
        workspaceDir: jobDir,
        platform: process.platform,
        ownerPid: 0,
        entryPath: join(jobDir, 'run.mjs'),
      });
      const summary = await registry.reconcileOrphans();
      expect(summary.dead).toBe(1);
      expect(summary.skipped).toBe(0);
      await expect(stat(join(jobDir, 'input', 'secrets'))).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await registry.list()).toEqual([]);
    } finally {
      await rm(workdirRoot, { recursive: true, force: true });
    }
  }, 20_000);

  it('treats non-ENOENT lstat errors (EACCES) as a retryable failure and retains the record (P1-03)', async () => {
    if (process.platform === 'win32') return;
    if (typeof process.getuid === 'function' && process.getuid() === 0) return;
    const { chmod } = await import('node:fs/promises');
    const workdirRoot = await mkdtemp(join(tmpdir(), 'sl-registry-eacces-'));
    const registry = new ProcessRegistry({ workdirRoot });
    try {
      const jobDir = join(workdirRoot, 'job-locked');
      await mkdir(join(jobDir, 'input', 'secrets'), { recursive: true });
      await writeFile(join(jobDir, 'input', 'secrets', 'token.txt'), 'secret', 'utf8');
      await registry.register({
        pid: await deadPid(),
        nonce: 'locked-nonce',
        jobId: 'job-locked',
        startedAt: Date.now() - 1_000,
        workspaceDir: jobDir,
        platform: process.platform,
        ownerPid: 0,
        entryPath: join(jobDir, 'run.mjs'),
      });
      await chmod(jobDir, 0o000);
      try {
        const summary = await registry.reconcileOrphans();
        expect(summary.dead).toBe(0);
        expect(summary.skipped).toBe(1);
        expect((await registry.list()).map((entry) => entry.jobId)).toEqual(['job-locked']);
      } finally {
        await chmod(jobDir, 0o700);
      }
    } finally {
      await rm(workdirRoot, { recursive: true, force: true });
    }
  }, 20_000);
});

describe('atomic no-follow writes and shared registry', () => {
  it('never writes through a final symlink (O_EXCL temp + rename replaces the link)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sl-atomic-'));
    const outside = await mkdtemp(join(tmpdir(), 'sl-atomic-outside-'));
    try {
      const victim = join(outside, 'victim.txt');
      await writeFile(victim, 'untouched', 'utf8');
      const logLink = join(root, 'container.log');
      try {
        await symlink(victim, logLink, 'file');
      } catch {
        return;
      }
      await writeAtomicFileNoFollow(root, 'container.log', 'safe-log');
      expect(await readFile(victim, 'utf8')).toBe('untouched');
      const info = await lstat(logLink);
      expect(info.isSymbolicLink()).toBe(false);
      expect(await readFile(logLink, 'utf8')).toBe('safe-log');
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  }, 20_000);

  it('merges case variants of PSModulePath and filters PS7 paths with either separator', () => {
    const env = windowsPowerShellEnv({
      Path: 'C:\\Windows',
      PSModulePath: [
        'C:\\Program Files\\PowerShell\\7\\Modules',
        'C:\\Program Files\\PowerShell\\7',
        'C:\\Windows\\system32\\WindowsPowerShell\\v1.0\\Modules',
      ].join(';'),
      psmodulepath: [
        'C:/Program Files/PowerShell/7-preview/Modules',
        'C:/Program Files/PowerShell/7-preview',
        '/usr/local/share/powershell/Modules',
      ].join(';'),
    });
    expect(env['PSModulePath']).toBe(
      'C:\\Windows\\system32\\WindowsPowerShell\\v1.0\\Modules;/usr/local/share/powershell/Modules',
    );
    expect(Object.keys(env).filter((key) => key.toLowerCase() === 'psmodulepath')).toEqual([
      'PSModulePath',
    ]);
    expect(env['Path']).toBe('C:\\Windows');
  });

  it('removes PSModulePath entirely when only PS7 module paths remain', () => {
    const env = windowsPowerShellEnv({
      PSModulePath: 'C:\\Program Files\\PowerShell\\7\\Modules',
    });
    expect('PSModulePath' in env).toBe(false);
  });

  it('returns null for invalid Windows PIDs without querying WMI', async () => {
    for (const pid of [0, -1, 1.5, Number.NaN]) {
      await expect(readProcessCommand(pid, 'win32')).resolves.toBeNull();
    }
  });

  it('shares one registry per resolved workdirRoot and never loses concurrent writes', async () => {
    const workdirRoot = await mkdtemp(join(tmpdir(), 'sl-shared-registry-'));
    try {
      const a = getSharedProcessRegistry(workdirRoot);
      const b = getSharedProcessRegistry(join(workdirRoot, '.'));
      expect(a).toBe(b);
      expect(a.ensureStartupReconcile()).toBe(a.ensureStartupReconcile());

      await Promise.all(
        Array.from({ length: 10 }, (_, index) =>
          a.register({
            pid: 900_000 + index,
            nonce: `concurrent-${String(index)}`,
            jobId: `job-concurrent-${String(index)}`,
            startedAt: Date.now(),
            workspaceDir: join(workdirRoot, `job-concurrent-${String(index)}`),
            platform: process.platform,
            ownerPid: process.pid,
            entryPath: join(workdirRoot, 'entry.mjs'),
          }),
        ),
      );
      const records = await a.list();
      expect(records.map((entry) => entry.jobId).sort()).toEqual(
        Array.from({ length: 10 }, (_, index) => `job-concurrent-${String(index)}`).sort(),
      );
    } finally {
      await rm(workdirRoot, { recursive: true, force: true });
    }
  }, 20_000);
});
