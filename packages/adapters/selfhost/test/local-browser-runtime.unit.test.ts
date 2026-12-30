import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, readlink, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { win32 as pathWin32 } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  assertSafeZipEntry,
  BrowserUnavailableError,
  BrowserUserDataManager,
  CFT_SHA256,
  cftExecutableRelPath,
  cftPlatformFor,
  constantTimeHexEqual,
  createLocalWindowController,
  createWindowControllerFromCdp,
  discoverSystemBrowser,
  downloadChromeForTesting,
  findInstalledCftExecutable,
  getSystemBrowserCandidates,
  LocalBrowserRuntime,
  mapCdpWindowState,
  parseBrowserVersion,
  resolveBrowserLaunch,
  clearManagedBrowserCache,
  dirSizeBytes,
  type WindowCdpTransport,
} from '../src/local-browser-runtime.js';

/* -------------------------------------------------------------------------- */
/* Browser discovery                                                           */
/* -------------------------------------------------------------------------- */

describe('system browser discovery', () => {
  it('lists Chrome before Edge on macOS', () => {
    const candidates = getSystemBrowserCandidates({
      platform: 'darwin',
      homeDir: '/Users/me',
    });
    expect(candidates.map((c) => c.path)).toEqual([
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Users/me/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Users/me/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    ]);
    expect(candidates[0]?.channel).toBe('chrome');
    expect(candidates[2]?.channel).toBe('msedge');
  });

  it('derives Windows paths from PROGRAMFILES / PROGRAMFILES(X86) / LOCALAPPDATA in order', () => {
    const candidates = getSystemBrowserCandidates({
      platform: 'win32',
      env: {
        PROGRAMFILES: 'C:\\Program Files',
        'PROGRAMFILES(X86)': 'C:\\Program Files (x86)',
        LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local',
      },
    });
    const paths = candidates.map((c) => c.path);
    // Platform-explicit join: win32 paths use backslashes regardless of the host OS.
    expect(paths).toEqual([
      pathWin32.join('C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
      pathWin32.join('C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      pathWin32.join('C:\\Program Files (x86)', 'Google', 'Chrome', 'Application', 'chrome.exe'),
      pathWin32.join('C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      pathWin32.join('C:\\Users\\me\\AppData\\Local', 'Google', 'Chrome', 'Application', 'chrome.exe'),
      pathWin32.join('C:\\Users\\me\\AppData\\Local', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    ]);
  });

  it('returns the first existing standard path and reports checked candidates', async () => {
    const result = await discoverSystemBrowser({
      platform: 'darwin',
      homeDir: '/Users/me',
      exists: (path) => path === '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    });
    expect(result.available).toBe(true);
    expect(result.executablePath).toBe('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge');
    expect(result.channel).toBe('msedge');
    expect(result.candidatesChecked).toContain(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    );
  });

  it('reports unavailable with a Chinese reason when nothing is found', async () => {
    const result = await discoverSystemBrowser({ platform: 'darwin', exists: () => false });
    expect(result.available).toBe(false);
    expect(result.reason).toContain('未在标准安装路径');
  });
});

describe('browser version gating', () => {
  it('parses versions from --version output', () => {
    expect(parseBrowserVersion('Google Chrome 159.0.8154.112')).toBe('159.0.8154.112');
    expect(parseBrowserVersion('Microsoft Edge 120.0.1')).toBe('120.0.1');
    expect(parseBrowserVersion('no version here')).toBeNull();
  });

  it('prefers an explicit path over standard paths', async () => {
    const resolved = await resolveBrowserLaunch({
      explicitPath: '/custom/chrome',
      platform: 'darwin',
      exists: (p) => p === '/custom/chrome' || p === '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      probeVersion: async () => '159.0.0.1',
    });
    expect(resolved.available).toBe(true);
    expect(resolved.source).toBe('explicit');
    expect(resolved.executablePath).toBe('/custom/chrome');
  });

  it('reports a too-old system browser as unavailable with downloadAvailable (no silent download)', async () => {
    const resolved = await resolveBrowserLaunch({
      platform: 'darwin',
      exists: (p) => p === '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      probeVersion: async () => '95.0.0.0',
    });
    expect(resolved.available).toBe(false);
    expect(resolved.tooOld).toBe(true);
    expect(resolved.downloadAvailable).toBe(true);
    expect(resolved.reason).toContain('版本过旧');
  });

  it('falls back to a Playwright channel when no executable is found', async () => {
    const resolved = await resolveBrowserLaunch({
      platform: 'darwin',
      exists: () => false,
      preferChannel: 'chrome',
    });
    expect(resolved.available).toBe(true);
    expect(resolved.source).toBe('channel');
    expect(resolved.channel).toBe('chrome');
  });

  it('skips a version-unknown candidate and continues to a later supported one (R2 item 11)', async () => {
    const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    const edge = '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge';
    const resolved = await resolveBrowserLaunch({
      platform: 'darwin',
      exists: (p) => p === chrome || p === edge,
      // Chrome's version is unreadable (unknown); Edge's is fine. The loop must skip the unknown
      // candidate, not stop at it, and return the supported Edge.
      probeVersion: async (p) => (p === chrome ? null : '150.0.0.1'),
    });
    expect(resolved.available).toBe(true);
    expect(resolved.source).toBe('standard-path');
    expect(resolved.executablePath).toBe(edge);
  });
});

/* -------------------------------------------------------------------------- */
/* Isolated user-data dirs + locks                                            */
/* -------------------------------------------------------------------------- */

describe('BrowserUserDataManager', () => {
  let dataDir: string;
  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'sl183-userdata-'));
  });
  afterEach(async () => {
    await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
  });

  it('creates a 0700 session dir, refuses a double acquire, and cleans up on release', async () => {
    const manager = new BrowserUserDataManager({ dataDir });
    const lock = await manager.acquire('sess-1');
    const info = await stat(lock.dir);
    // 0o700 == 448; POSIX-only assertion (Windows does not expose POSIX mode bits).
    if (process.platform !== 'win32') {
      expect(info.mode & 0o777).toBe(0o700);
    }
    await expect(manager.acquire('sess-1')).rejects.toThrow(/已被占用/);
    await lock.release();
    await expect(stat(lock.dir)).rejects.toMatchObject({ code: 'ENOENT' });
    // After release, re-acquire works.
    const again = await manager.acquire('sess-1');
    await again.release();
  });

  it('rejects unsafe / non-single-segment session ids', async () => {
    const manager = new BrowserUserDataManager({ dataDir });
    for (const bad of ['', '.', '..', '.locks', 'a/b', 'a\\b', '..\\x']) {
      // eslint-disable-next-line no-await-in-loop
      await expect(manager.acquire(bad)).rejects.toThrow(/非法/);
    }
  });

  it('treats release as idempotent and re-acquire works after a double release', async () => {
    const manager = new BrowserUserDataManager({ dataDir });
    const lock = await manager.acquire('sess-idem');
    await lock.release();
    await lock.release(); // second release must be a no-op, not delete a re-acquired dir
    const again = await manager.acquire('sess-idem');
    await expect(stat(again.dir)).resolves.toBeTruthy();
    await again.release();
  });

  it('sweeps orphan directories (no lock / dead pid) but keeps a live-process lock', async () => {
    const manager = new BrowserUserDataManager({ dataDir });
    const root = manager.rootDir;
    await mkdir(join(root, '.locks'), { recursive: true, mode: 0o700 });
    // Orphan 1: no lock at all.
    await mkdir(join(root, 'orphan-nolock'), { recursive: true });
    // Orphan 2: lock file naming a dead pid.
    await mkdir(join(root, 'orphan-deadpid'), { recursive: true });
    await writeFile(join(root, '.locks', 'orphan-deadpid.lock'), '999999');
    // Kept: lock file naming this (live) process.
    await mkdir(join(root, 'kept-livepid'), { recursive: true });
    await writeFile(join(root, '.locks', 'kept-livepid.lock'), String(process.pid));

    const removed = await manager.cleanupOrphans();
    expect(removed.sort()).toEqual(['orphan-deadpid', 'orphan-nolock']);
    await expect(stat(join(root, 'kept-livepid'))).resolves.toBeTruthy();
    await expect(stat(join(root, 'orphan-nolock'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

/* -------------------------------------------------------------------------- */
/* Window controller                                                           */
/* -------------------------------------------------------------------------- */

function fakeTransport(initial: string): {
  transport: WindowCdpTransport;
  state: { current: string; calls: Array<{ method: string; params?: Record<string, unknown> }> };
} {
  const state = {
    current: initial,
    calls: [] as Array<{ method: string; params?: Record<string, unknown> }>,
  };
  const transport: WindowCdpTransport = {
    async send(method, params) {
      state.calls.push({ method, ...(params === undefined ? {} : { params }) });
      if (method === 'Browser.getWindowForTarget') {
        return { windowId: 7, bounds: { windowState: state.current } };
      }
      if (method === 'Browser.setWindowBounds') {
        const bounds = params?.['bounds'] as { windowState?: string } | undefined;
        state.current = bounds?.windowState ?? state.current;
        return {};
      }
      return {};
    },
  };
  return { transport, state };
}

describe('window controller visible semantics (ruling 1)', () => {
  it('reports visible only when state is normal', async () => {
    const { transport, state } = fakeTransport('normal');
    const controller = createWindowControllerFromCdp(transport, { platform: 'darwin' });
    const normal = await controller.getWindowState();
    expect(normal).toMatchObject({ available: true, visible: true, state: 'normal', platform: 'darwin' });

    state.current = 'minimized';
    const minimized = await controller.getWindowState();
    expect(minimized).toMatchObject({ available: true, visible: false, state: 'minimized' });
  });

  it('hide() minimizes (invisible) and show() restores (visible), bringToFront on focus', async () => {
    const { transport } = fakeTransport('normal');
    const bringToFront = vi.fn(async () => undefined);
    const controller = createWindowControllerFromCdp(transport, { bringToFront });

    const hidden = await controller.hide();
    expect(hidden).toMatchObject({ visible: false, state: 'minimized' });

    const shown = await controller.show({ focus: true });
    expect(shown).toMatchObject({ visible: true, state: 'normal' });
    expect(bringToFront).toHaveBeenCalledTimes(1);
  });

  it('does not steal focus on show({ focus: false })', async () => {
    const { transport } = fakeTransport('minimized');
    const bringToFront = vi.fn(async () => undefined);
    const controller = createWindowControllerFromCdp(transport, { bringToFront });
    const shown = await controller.show({ focus: false });
    expect(shown).toMatchObject({ visible: true, state: 'normal' });
    expect(bringToFront).not.toHaveBeenCalled();
    // Default show() (no explicit focus:false) still brings the window forward.
    await controller.hide();
    await controller.show();
    expect(bringToFront).toHaveBeenCalledTimes(1);
  });

  it('degrades to unavailable when CDP throws', async () => {
    const controller = createWindowControllerFromCdp(
      {
        async send() {
          throw new Error('no cdp');
        },
      },
      { platform: 'win32' },
    );
    const state = await controller.getWindowState();
    expect(state).toMatchObject({ available: false, visible: false, state: 'unavailable' });
    expect(state.reason).toBe('cdp_window_control_unavailable');
  });

  it('maps maximized/fullscreen to normal and minimized to minimized', () => {
    expect(mapCdpWindowState('maximized')).toBe('normal');
    expect(mapCdpWindowState('fullscreen')).toBe('normal');
    expect(mapCdpWindowState('minimized')).toBe('minimized');
    expect(mapCdpWindowState(undefined)).toBe('normal');
  });
});

describe('item 09 (R3) · active / last-foreground page across hide/show', () => {
  type FakePage = {
    isClosed: () => boolean;
    evaluate: () => Promise<string>;
    bringToFront: () => Promise<void>;
  };

  function multiPageContext() {
    const visibility = new Map<string, string>([
      ['tab1', 'visible'],
      ['tab2', 'hidden'],
    ]);
    const calls: string[] = [];
    const state = { current: 'normal' };
    const makePage = (name: string): FakePage => ({
      isClosed: () => false,
      evaluate: async () => visibility.get(name) ?? 'hidden',
      bringToFront: async () => {
        calls.push(name);
      },
    });
    const page1 = makePage('tab1');
    const page2 = makePage('tab2');
    const sessions: string[] = [];
    const context = {
      pages: () => [page1, page2],
      newCDPSession: async (page: FakePage) => {
        sessions.push(
          page === page2 ? 'tab2' : page === page1 ? 'tab1' : 'unknown',
        );
        return {
          send: async (method: string, params?: Record<string, unknown>) => {
            if (method === 'Browser.getWindowForTarget') {
              return { windowId: 1, bounds: { windowState: state.current } };
            }
            if (method === 'Browser.setWindowBounds') {
              const bounds = params?.['bounds'] as { windowState?: string } | undefined;
              state.current = bounds?.windowState ?? state.current;
              return {};
            }
            return {};
          },
          detach: async () => undefined,
        };
      },
    };
    return { visibility, calls, state, page1, page2, context, sessions };
  }

  it('hide() records the visible tab and show() brings tab2 forward instead of tab1', async () => {
    const fake = multiPageContext();
    const controller = await createLocalWindowController({
      context: fake.context as never,
      page: fake.page1 as never,
    });
    // User switches from tab1 to tab2.
    fake.visibility.set('tab1', 'hidden');
    fake.visibility.set('tab2', 'visible');
    await controller.hide();
    // Minimized: all documents are hidden; the recorded foreground page must survive.
    fake.visibility.set('tab2', 'hidden');
    await controller.show({ focus: true });
    expect(fake.calls).toEqual(['tab2']);
    expect(fake.sessions).toContain('tab2');
    expect(fake.sessions).not.toContain('tab1');
  });

  it('uses optional getActivePage() and reports active-page changes', async () => {
    const fake = multiPageContext();
    fake.visibility.set('tab1', 'hidden');
    fake.visibility.set('tab2', 'hidden');
    const shouldUseTab2 = { value: false };
    const changed: string[] = [];
    const controller = await createLocalWindowController({
      context: fake.context as never,
      page: fake.page1 as never,
      getActivePage: () => (shouldUseTab2.value ? (fake.page2 as never) : (fake.page1 as never)),
      onActivePageChange: (page) =>
        changed.push((page as unknown) === (fake.page2 as unknown) ? 'tab2' : 'tab1'),
    });
    shouldUseTab2.value = true;
    await controller.show({ focus: true });
    expect(fake.calls.at(-1)).toBe('tab2');
    expect(changed).toEqual(['tab2']);
  });

  it('passes provider getActivePage/onActivePageChange through to the launched controller (R4 09)', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'sl183-active-passthrough-'));
    try {
      const changedPages: unknown[] = [];
      const runtime = new LocalBrowserRuntime({
        dataDir,
        platform: 'darwin',
        discovery: { exists: () => false },
        launchPersistentContext: async () =>
          makeFakeContext({ version: '150.0.0.1', honorMinimize: true }) as never,
      });
      const result = await runtime.createLauncher().launch({
        ...launchRequest('sess-active-passthrough'),
        // Launch minimizes the window, which captures the foreground page and must notify the
        // provider callback. If launchTarget drops the callback this stays empty.
        getActivePage: () => undefined,
        onActivePageChange: (page) => changedPages.push(page),
      });
      expect(changedPages.length).toBeGreaterThan(0);
      expect(changedPages[0]).toBeTruthy();
      await result.cleanup();
    } finally {
      await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* Chrome for Testing downloader                                              */
/* -------------------------------------------------------------------------- */

describe('CfT security helpers', () => {
  it('pins every platform', () => {
    expect(CFT_SHA256['mac-arm64']).toMatch(/^[0-9a-f]{64}$/u);
    expect(CFT_SHA256['mac-x64']).toMatch(/^[0-9a-f]{64}$/u);
    expect(CFT_SHA256.win64).toMatch(/^[0-9a-f]{64}$/u);
  });

  it('rejects zip-slip / absolute entries and accepts normal ones', () => {
    expect(() => assertSafeZipEntry('chrome-mac-arm64/chrome')).not.toThrow();
    expect(() => assertSafeZipEntry('../etc/passwd')).toThrow(/路径穿越/);
    expect(() => assertSafeZipEntry('a/../../b')).toThrow(/路径穿越/);
    expect(() => assertSafeZipEntry('/absolute/path')).toThrow(/绝对路径/);
    expect(() => assertSafeZipEntry('C:\\Windows\\evil.exe')).toThrow(/绝对路径/);
  });

  it('compares hex digests in constant time', () => {
    const a = 'a'.repeat(64);
    expect(constantTimeHexEqual(a, a)).toBe(true);
    expect(constantTimeHexEqual(a, 'b'.repeat(64))).toBe(false);
    expect(constantTimeHexEqual(a, 'a'.repeat(62))).toBe(false);
  });
});

interface FakeServer {
  url: string;
  close(): Promise<void>;
  requests: Array<{ range?: string; ifRange?: string }>;
}

/** A minimal, valid (zero-entry) zip: a bare 22-byte EOCD record. */
function emptyZip(): Buffer {
  const buf = Buffer.alloc(22);
  buf.writeUInt32LE(0x06054b50, 0); // EOCD signature
  return buf;
}

async function startServer(
  handler: (
    req: import('node:http').IncomingMessage,
    res: import('node:http').ServerResponse,
    requests: Array<{ range?: string; ifRange?: string }>,
  ) => void,
): Promise<FakeServer> {
  const requests: Array<{ range?: string; ifRange?: string }> = [];
  const server: Server = createServer((req, res) => {
    requests.push({
      ...(typeof req.headers.range === 'string' ? { range: req.headers.range } : {}),
      ...(typeof req.headers['if-range'] === 'string' ? { ifRange: req.headers['if-range'] } : {}),
    });
    handler(req, res, requests);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${String(port)}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** Build a fake extractor that lays down the expected executable layout for `platform`. */
function fakeExtract(platform: 'mac-arm64' | 'mac-x64' | 'win64') {
  return async (_zipPath: string, destDir: string): Promise<void> => {
    const rel = cftExecutableRelPath(platform);
    const exeDir = join(destDir, ...rel.slice(0, -1));
    await mkdir(exeDir, { recursive: true });
    await writeFile(join(destDir, ...rel), 'fake-binary');
    // POSIX target executables must carry the exec bit (skipped on Windows hosts by the check).
    if (platform !== 'win64') await chmod(join(destDir, ...rel), 0o755);
  };
}

describe('downloadChromeForTesting', () => {
  let dataDir: string;
  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'sl183-cft-'));
  });
  afterEach(async () => {
    await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
  });

  it('fails closed with UNPINNED when the platform hash is not pinned', async () => {
    const result = await downloadChromeForTesting({
      platform: 'mac-arm64',
      dataDir,
      expectedSha256: null,
    });
    expect(result.ok).toBe(false);
    expect(result.code).toBe('UNPINNED');
  });

  it('fails closed with UNPINNED for an unpinned version before touching the network', async () => {
    let fetched = 0;
    const result = await downloadChromeForTesting({
      platform: 'mac-arm64',
      dataDir,
      version: '9.9.9',
      fetchImpl: (async () => {
        fetched += 1;
        throw new Error('network must not be reached for an unpinned version');
      }) as unknown as typeof fetch,
    });
    expect(result.code).toBe('UNPINNED');
    expect(fetched).toBe(0);
  });

  it('downloads, verifies the pinned hash, extracts and reuses the marker', async () => {
    const payload = emptyZip();
    const sha = createHash('sha256').update(payload).digest('hex');
    const server = await startServer((_req, res) => {
      res.writeHead(200, { 'content-length': String(payload.length), 'content-type': 'application/zip' });
      res.end(payload);
    });
    try {
      const progress: string[] = [];
      const result = await downloadChromeForTesting({
        platform: 'mac-arm64',
        dataDir,
        version: '1.2.3',
        mirrors: [server.url],
        expectedSha256: sha,
        allowInsecureLoopback: true,
        extractArchive: fakeExtract('mac-arm64'),
        onProgress: (p) => progress.push(p.status),
      });
      expect(result.ok).toBe(true);
      expect(result.code).toBe('OK');
      expect(result.executablePath).toBeDefined();
      await expect(stat(result.executablePath as string)).resolves.toBeTruthy();
      expect(progress).toContain('downloading');
      expect(progress).toContain('completed');

      // Marker reuse: a second download performs no HTTP.
      const before = server.requests.length;
      const second = await downloadChromeForTesting({
        platform: 'mac-arm64',
        dataDir,
        version: '1.2.3',
        mirrors: [server.url],
        expectedSha256: sha,
        allowInsecureLoopback: true,
        extractArchive: fakeExtract('mac-arm64'),
      });
      expect(second.ok).toBe(true);
      expect(server.requests.length).toBe(before);
    } finally {
      await server.close();
    }
  });

  it('throttles intermediate progress by time and emits exactly one terminal state', async () => {
    const payload = emptyZip();
    const sha = createHash('sha256').update(payload).digest('hex');
    const server = await startServer((_req, res) => {
      res.writeHead(200, { 'content-length': String(payload.length), 'content-type': 'application/zip' });
      // Send in several chunks; the injected clock never advances so nothing but the initial
      // report may fire (time-bounded throttle, Issue #183 R1 22).
      for (const chunk of payload) {
        res.write(Buffer.from([chunk]));
      }
      res.end();
    });
    try {
      const statuses: string[] = [];
      const result = await downloadChromeForTesting({
        platform: 'mac-arm64',
        dataDir,
        version: '1.2.3',
        mirrors: [server.url],
        expectedSha256: sha,
        allowInsecureLoopback: true,
        extractArchive: fakeExtract('mac-arm64'),
        now: () => 0,
        onProgress: (p) => statuses.push(p.status),
      });
      expect(result.ok).toBe(true);
      expect(statuses.filter((s) => s === 'downloading')).toHaveLength(1);
      expect(statuses.filter((s) => s === 'completed')).toHaveLength(1);
      expect(statuses.filter((s) => s === 'failed' || s === 'cancelled')).toHaveLength(0);
    } finally {
      await server.close();
    }
  });

  it('emits exactly one failed terminal on a SHA mismatch', async () => {
    const payload = emptyZip();
    const server = await startServer((_req, res) => {
      res.writeHead(200, { 'content-length': String(payload.length), 'content-type': 'application/zip' });
      res.end(payload);
    });
    try {
      const statuses: string[] = [];
      const result = await downloadChromeForTesting({
        platform: 'mac-arm64',
        dataDir,
        version: '1.2.3',
        mirrors: [server.url],
        expectedSha256: 'deadbeef'.repeat(8),
        allowInsecureLoopback: true,
        extractArchive: fakeExtract('mac-arm64'),
        onProgress: (p) => statuses.push(p.status),
      });
      expect(result.ok).toBe(false);
      expect(result.code).toBe('SHA_MISMATCH');
      expect(statuses.filter((s) => s === 'failed')).toHaveLength(1);
      expect(statuses.filter((s) => s === 'completed')).toHaveLength(0);
    } finally {
      await server.close();
    }
  });

  it('falls back to the next mirror when the first returns HTTP 503', async () => {
    const payload = emptyZip();
    const sha = createHash('sha256').update(payload).digest('hex');
    const server = await startServer((req, res) => {
      if (req.url?.includes('/bad')) {
        res.writeHead(503, { 'content-length': '0' });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-length': String(payload.length), 'content-type': 'application/zip' });
      res.end(payload);
    });
    try {
      const result = await downloadChromeForTesting({
        platform: 'mac-arm64',
        dataDir,
        version: '1.2.3',
        mirrors: [`${server.url}/bad`, `${server.url}/ok`],
        expectedSha256: sha,
        allowInsecureLoopback: true,
        extractArchive: fakeExtract('mac-arm64'),
      });
      expect(result.ok).toBe(true);
      expect(result.code).toBe('OK');
    } finally {
      await server.close();
    }
  });

  it('resumes from a .part with a strong ETag + If-Range and a matching 206 Content-Range', async () => {
    const payload = emptyZip();
    const sha = createHash('sha256').update(payload).digest('hex');
    const half = 8;
    const server = await startServer((req, res) => {
      if (req.headers.range === `bytes=${String(half)}-`) {
        res.writeHead(206, {
          'content-range': `bytes ${String(half)}-${String(payload.length - 1)}/${String(payload.length)}`,
          'content-length': String(payload.length - half),
          'content-type': 'application/zip',
          etag: '"etag-1"',
        });
        res.end(payload.subarray(half));
        return;
      }
      res.writeHead(200, { 'content-length': String(payload.length) });
      res.end(payload);
    });
    try {
      // Pre-seed a partial download AND its strong-ETag sidecar so a resume is attempted.
      const downloadDir = join(dataDir, 'browser', 'downloads');
      await mkdir(downloadDir, { recursive: true });
      await writeFile(join(downloadDir, 'chrome-1.2.3-mac-arm64.zip.part'), payload.subarray(0, half));
      await writeFile(
        join(downloadDir, 'chrome-1.2.3-mac-arm64.zip.part.meta.json'),
        JSON.stringify({ etag: '"etag-1"', totalBytes: payload.length }),
      );
      const result = await downloadChromeForTesting({
        platform: 'mac-arm64',
        dataDir,
        version: '1.2.3',
        mirrors: [server.url],
        expectedSha256: sha,
        allowInsecureLoopback: true,
        extractArchive: fakeExtract('mac-arm64'),
      });
      expect(result.ok).toBe(true);
      expect(server.requests.some((r) => r.range === `bytes=${String(half)}-`)).toBe(true);
      expect(server.requests.some((r) => r.ifRange === '"etag-1"')).toBe(true);
    } finally {
      await server.close();
    }
  });

  it('discards a mismatched Content-Range .part and restarts from 0', async () => {
    const payload = emptyZip();
    const sha = createHash('sha256').update(payload).digest('hex');
    let servedMismatch = false;
    const server = await startServer((req, res) => {
      if (req.headers.range !== undefined && !servedMismatch) {
        servedMismatch = true;
        // Deliberately answer 206 with the WRONG start offset.
        res.writeHead(206, {
          'content-range': `bytes 999-${String(payload.length - 1)}/${String(payload.length)}`,
          'content-length': String(payload.length),
        });
        res.end(payload);
        return;
      }
      res.writeHead(200, { 'content-length': String(payload.length) });
      res.end(payload);
    });
    try {
      const downloadDir = join(dataDir, 'browser', 'downloads');
      await mkdir(downloadDir, { recursive: true });
      await writeFile(join(downloadDir, 'chrome-1.2.3-mac-arm64.zip.part'), 'garbage');
      await writeFile(
        join(downloadDir, 'chrome-1.2.3-mac-arm64.zip.part.meta.json'),
        JSON.stringify({ etag: '"stale"', totalBytes: payload.length }),
      );
      const result = await downloadChromeForTesting({
        platform: 'mac-arm64',
        dataDir,
        version: '1.2.3',
        mirrors: [server.url, server.url],
        expectedSha256: sha,
        allowInsecureLoopback: true,
        extractArchive: fakeExtract('mac-arm64'),
      });
      // First attempt discards; the retried mirror restarts from 0 and succeeds.
      expect(result.ok).toBe(true);
      expect(servedMismatch).toBe(true);
    } finally {
      await server.close();
    }
  });

  it('deletes the .part and fails on a SHA-256 mismatch', async () => {
    const payload = Buffer.from('wrong-hash-payload');
    const server = await startServer((_req, res) => {
      res.writeHead(200, { 'content-length': String(payload.length) });
      res.end(payload);
    });
    try {
      const result = await downloadChromeForTesting({
        platform: 'mac-arm64',
        dataDir,
        version: '1.2.3',
        mirrors: [server.url],
        expectedSha256: 'a'.repeat(64),
        allowInsecureLoopback: true,
        extractArchive: fakeExtract('mac-arm64'),
      });
      expect(result.ok).toBe(false);
      expect(result.code).toBe('SHA_MISMATCH');
      await expect(
        stat(join(dataDir, 'browser', 'downloads', 'chrome-1.2.3-mac-arm64.zip.part')),
      ).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await server.close();
    }
  });

  it('rejects a plain-http non-loopback mirror (HTTPS only)', async () => {
    const result = await downloadChromeForTesting({
      platform: 'mac-arm64',
      dataDir,
      version: '1.2.3',
      mirrors: ['http://example.com/chrome.zip'],
      expectedSha256: 'a'.repeat(64),
      extractArchive: fakeExtract('mac-arm64'),
    });
    expect(result.ok).toBe(false);
    expect(result.code).toBe('DOWNLOAD_FAILED');
  });

  it('honours an AbortSignal and reports CANCELLED', async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await downloadChromeForTesting({
      platform: 'mac-arm64',
      dataDir,
      version: '1.2.3',
      mirrors: ['https://127.0.0.1:1/nope.zip'],
      expectedSha256: 'a'.repeat(64),
      signal: controller.signal,
    });
    expect(result.ok).toBe(false);
    // Aborted fetch surfaces as a failure (CANCELLED or DOWNLOAD_FAILED); never a success.
    expect(['CANCELLED', 'DOWNLOAD_FAILED']).toContain(result.code);
  });
});

/* -------------------------------------------------------------------------- */
/* Item 11: App Paths probing, safe version probe, launch fallback, install   */
/* -------------------------------------------------------------------------- */

/** Minimal fake Playwright context for the launcher seam (no real browser). */
function makeFakeContext(
  options: {
    version?: string | null;
    honorMinimize?: boolean;
    initialWindowState?: string;
    onBrowserClose?: () => void;
    onClose?: () => void;
  } = {},
): Record<string, unknown> {
  const honorMinimize = options.honorMinimize ?? true;
  const state = { current: options.initialWindowState ?? 'normal' };
  const page = { isClosed: () => false, bringToFront: async () => undefined };
  const cdp = {
    send: async (method: string, params?: Record<string, unknown>) => {
      if (method === 'Browser.getWindowForTarget') {
        return { windowId: 1, bounds: { windowState: state.current } };
      }
      if (method === 'Browser.setWindowBounds') {
        const bounds = params?.['bounds'] as { windowState?: string } | undefined;
        if (honorMinimize && bounds?.windowState !== undefined) state.current = bounds.windowState;
        return {};
      }
      return {};
    },
    detach: async () => undefined,
  };
  return {
    addInitScript: async () => undefined,
    browser: () => ({
      version: () => {
        if (options.version === null) throw new Error('version unavailable');
        return options.version ?? '150.0.0.1';
      },
      close: async () => {
        options.onBrowserClose?.();
      },
    }),
    pages: () => [page],
    newPage: async () => page,
    newCDPSession: async () => cdp,
    close: async () => {
      options.onClose?.();
    },
  };
}

describe('item 11 · Windows App Paths + safe version probe + launch fallback', () => {
  const winChrome = pathWin32.join('C:\\PF', 'Google', 'Chrome', 'Application', 'chrome.exe');

  it('probes Windows App Paths (HKLM/HKCU) when the standard roots have no hit', async () => {
    const result = await discoverSystemBrowser({
      platform: 'win32',
      env: { PROGRAMFILES: 'C:\\PF' },
      exists: (p) => p === 'D:\\Portable\\chrome.exe',
      readAppPath: async (app) => (app === 'chrome.exe' ? 'D:\\Portable\\chrome.exe' : null),
    });
    expect(result.available).toBe(true);
    expect(result.executablePath).toBe('D:\\Portable\\chrome.exe');
    expect(result.channel).toBe('chrome');
  });

  it('treats an App Paths registry read failure as harmless (no throw)', async () => {
    const result = await discoverSystemBrowser({
      platform: 'win32',
      env: { PROGRAMFILES: 'C:\\PF' },
      exists: () => false,
      readAppPath: async () => {
        throw new Error('reg query failed');
      },
    });
    expect(result.available).toBe(false);
    expect(result.reason).toContain('未在标准安装路径');
  });

  it('does not blindly judge a Windows browser compatible when the file version is null', async () => {
    const resolved = await resolveBrowserLaunch({
      platform: 'win32',
      env: { PROGRAMFILES: 'C:\\PF' },
      exists: (p) => p === winChrome,
      readFileVersion: async () => null,
    });
    expect(resolved.available).toBe(false);
    expect(resolved.versionUnknown).toBe(true);
    expect(resolved.code).toBe('browser_missing');
    expect(resolved.canDownloadCfT).toBe(true);
    expect(resolved.minSupportedVersion).toBeGreaterThan(0);
  });

  it('reports a structured browser_outdated diagnostic with detectedVersion + canDownloadCfT', async () => {
    const resolved = await resolveBrowserLaunch({
      platform: 'win32',
      env: { PROGRAMFILES: 'C:\\PF' },
      exists: (p) => p === winChrome,
      readFileVersion: async () => '95.0.0.0',
    });
    expect(resolved.available).toBe(false);
    expect(resolved.code).toBe('browser_outdated');
    expect(resolved.detectedVersion).toBe('95.0.0.0');
    expect(resolved.canDownloadCfT).toBe(true);
    expect(resolved.reason).toContain('版本过旧');
  });

  it('returns a structured browser_missing diagnostic for a missing explicit path', async () => {
    const resolved = await resolveBrowserLaunch({
      explicitPath: '/nope/chrome',
      platform: 'darwin',
      exists: () => false,
    });
    expect(resolved.available).toBe(false);
    expect(resolved.code).toBe('browser_missing');
    expect(resolved.canDownloadCfT).toBe(true);
  });

  it('falls through a failed Chrome launch to Edge when every candidate is installed', async () => {
    let dataDir = '';
    dataDir = await mkdtemp(join(tmpdir(), 'sl183-launch-'));
    try {
      const announced: Array<string | undefined> = [];
      const runtime = new LocalBrowserRuntime({
        dataDir,
        platform: 'darwin',
        discovery: {
          exists: () => true,
          probeVersion: async () => '150.0.0.1',
        },
        launchPersistentContext: async (_dir, opts) => {
          announced.push(opts?.executablePath as string | undefined);
          if (String(opts?.executablePath).includes('Google Chrome.app')) {
            throw new Error('chrome failed to launch');
          }
          return makeFakeContext() as never;
        },
      });
      const result = await runtime.createLauncher().launch({
        sessionId: 'sess-fallback',
        workspaceId: 'ws',
        ownerActorId: 'actor',
        viewport: { width: 800, height: 600 },
        allowedDomains: [],
      });
      expect(result.providerSessionRef).toContain('sess-fallback');
      // Chrome was attempted first (and threw); Edge then succeeded.
      expect(String(announced[0])).toContain('Google Chrome.app');
      expect(String(announced.at(-1))).toContain('Microsoft Edge.app');
      await result.cleanup();
    } finally {
      await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('surfaces a structured downloadable diagnostic when every launch attempt fails', async () => {
    let dataDir = '';
    dataDir = await mkdtemp(join(tmpdir(), 'sl183-launchfail-'));
    try {
      const runtime = new LocalBrowserRuntime({
        dataDir,
        platform: 'darwin',
        discovery: { exists: () => false, probeVersion: async () => '150.0.0.1' },
        launchPersistentContext: async () => {
          throw new Error('no browser');
        },
      });
      let caught: unknown;
      try {
        await runtime.createLauncher().launch({
          sessionId: 'sess-fail',
          workspaceId: 'ws',
          ownerActorId: 'actor',
          viewport: { width: 800, height: 600 },
          allowedDomains: [],
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(BrowserUnavailableError);
      const diagnostic = (caught as BrowserUnavailableError).diagnostic;
      expect(diagnostic.available).toBe(false);
      expect(diagnostic.code).toBe('browser_missing');
      expect(diagnostic.canDownloadCfT).toBe(true);
    } finally {
      await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('exposes an explicit installManagedBrowser seam that returns a verified executable', async () => {
    let dataDir = '';
    dataDir = await mkdtemp(join(tmpdir(), 'sl183-install-'));
    const platform = cftPlatformFor('darwin', process.arch);
    expect(platform).not.toBeNull();
    const payload = emptyZip();
    const sha = createHash('sha256').update(payload).digest('hex');
    const server = await startServer((_req, res) => {
      res.writeHead(200, { 'content-length': String(payload.length), 'content-type': 'application/zip' });
      res.end(payload);
    });
    try {
      const progress: string[] = [];
      const runtime = new LocalBrowserRuntime({
        dataDir,
        platform: 'darwin',
        cftVersion: '1.2.3',
        cftSha256: sha,
        download: {
          mirrors: [server.url],
          allowInsecureLoopback: true,
          extractArchive: fakeExtract(platform as 'mac-arm64' | 'mac-x64' | 'win64'),
        },
      });
      const result = await runtime.installManagedBrowser({ onProgress: (p) => progress.push(p.status) });
      expect(result.ok).toBe(true);
      expect(result.executablePath).toBeDefined();
      await expect(stat(result.executablePath as string)).resolves.toBeTruthy();
      expect(progress).toContain('completed');
      // The "select installed" entry returns the same verified executable without a new download.
      const before = server.requests.length;
      const selected = await runtime.selectInstalledManagedBrowser();
      expect(selected).toBe(result.executablePath);
      expect(server.requests.length).toBe(before);
    } finally {
      await server.close();
      await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* Item 15: failure classification, cancel/write cleanup, ETag/If-Range resume */
/* -------------------------------------------------------------------------- */

describe('item 15 · download failure classification & resume integrity', () => {
  let dataDir: string;
  let partPath: string;
  let metaPath: string;

  const payload = emptyZip();
  const sha = createHash('sha256').update(payload).digest('hex');

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'sl183-classify-'));
    partPath = join(dataDir, 'browser', 'downloads', 'chrome-1.2.3-mac-arm64.zip.part');
    metaPath = `${partPath}.meta.json`;
  });
  afterEach(async () => {
    await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
  });

  async function pathExists(p: string): Promise<boolean> {
    return stat(p).then(
      () => true,
      () => false,
    );
  }

  function opts(extra: Record<string, unknown>) {
    return {
      platform: 'mac-arm64' as const,
      dataDir,
      version: '1.2.3',
      expectedSha256: sha,
      allowInsecureLoopback: true,
      extractArchive: fakeExtract('mac-arm64'),
      ...extra,
    };
  }

  it('cleans .part + .meta.json and emits exactly one `cancelled` on pre-cancel', async () => {
    const controller = new AbortController();
    controller.abort();
    const statuses: string[] = [];
    const server = await startServer((_req, res) => {
      res.writeHead(200, { 'content-length': String(payload.length) });
      res.end(payload);
    });
    try {
      const result = await downloadChromeForTesting(
        opts({ signal: controller.signal, mirrors: [server.url], onProgress: (p: { status: string }) => statuses.push(p.status) }),
      );
      expect(result.code).toBe('CANCELLED');
      expect(statuses.filter((s) => s === 'cancelled')).toHaveLength(1);
      expect(await pathExists(partPath)).toBe(false);
      expect(await pathExists(metaPath)).toBe(false);
    } finally {
      await server.close();
    }
  });

  it('cleans up and reports `cancelled` when cancelled while awaiting the response', async () => {
    let release: (() => void) | null = null;
    const server = await startServer(() => {
      /* never respond */
    });
    const controller = new AbortController();
    const statuses: string[] = [];
    try {
      const pending = downloadChromeForTesting(
        opts({ signal: controller.signal, mirrors: [server.url], onProgress: (p: { status: string }) => statuses.push(p.status) }),
      );
      release = () => controller.abort();
      setTimeout(() => release?.(), 100);
      const result = await pending;
      expect(result.code).toBe('CANCELLED');
      expect(statuses.filter((s) => s === 'cancelled')).toHaveLength(1);
      expect(await pathExists(partPath)).toBe(false);
    } finally {
      await server.close();
    }
  });

  it('cleans .part + .meta.json and reports `cancelled` on transfer cancel', async () => {
    const server = await startServer((_req, res) => {
      res.writeHead(200, { 'content-length': '1000', etag: '"v1"' });
      res.write(Buffer.alloc(10, 1));
      // keep the connection open; the client aborts mid-stream
    });
    const controller = new AbortController();
    const statuses: string[] = [];
    try {
      const pending = downloadChromeForTesting(
        opts({ signal: controller.signal, mirrors: [server.url], onProgress: (p: { status: string }) => statuses.push(p.status) }),
      );
      setTimeout(() => controller.abort(), 120);
      const result = await pending;
      expect(result.code).toBe('CANCELLED');
      expect(statuses.filter((s) => s === 'cancelled')).toHaveLength(1);
      expect(await pathExists(partPath)).toBe(false);
      expect(await pathExists(metaPath)).toBe(false);
    } finally {
      await server.close();
    }
  });

  it('cleans up and reports `failed` on a size-limit overflow', async () => {
    const big = Buffer.alloc(200, 7);
    const server = await startServer((_req, res) => {
      res.writeHead(200, { 'content-length': String(big.length) });
      res.end(big);
    });
    const statuses: string[] = [];
    try {
      const result = await downloadChromeForTesting(
        opts({ mirrors: [server.url], maxBytes: 20, onProgress: (p: { status: string }) => statuses.push(p.status) }),
      );
      expect(result.code).toBe('DOWNLOAD_FAILED');
      expect(statuses.filter((s) => s === 'failed')).toHaveLength(1);
      expect(statuses.filter((s) => s === 'cancelled')).toHaveLength(0);
      expect(await pathExists(partPath)).toBe(false);
      expect(await pathExists(metaPath)).toBe(false);
    } finally {
      await server.close();
    }
  });

  it('does not fall through to the next mirror on an oversize hard failure', async () => {
    const big = Buffer.alloc(200, 7);
    const badServer = await startServer((_req, res) => {
      res.writeHead(200, { 'content-length': String(big.length) });
      res.end(big);
    });
    const goodServer = await startServer((_req, res) => {
      res.writeHead(200, { 'content-length': String(payload.length) });
      res.end(payload);
    });
    try {
      const result = await downloadChromeForTesting(
        opts({ mirrors: [badServer.url, goodServer.url], maxBytes: 20 }),
      );
      expect(result.ok).toBe(false);
      // A hard failure is terminal — the second mirror is never touched.
      expect(goodServer.requests.length).toBe(0);
    } finally {
      await badServer.close();
      await goodServer.close();
    }
  });

  it('cleans up and reports `failed` on an empty body', async () => {
    const server = await startServer((_req, res) => {
      res.writeHead(200, { 'content-length': '0' });
      res.end();
    });
    const statuses: string[] = [];
    try {
      const result = await downloadChromeForTesting(
        opts({ mirrors: [server.url], onProgress: (p: { status: string }) => statuses.push(p.status) }),
      );
      expect(result.code).toBe('DOWNLOAD_FAILED');
      expect(statuses.filter((s) => s === 'failed')).toHaveLength(1);
      expect(await pathExists(partPath)).toBe(false);
      expect(await pathExists(metaPath)).toBe(false);
    } finally {
      await server.close();
    }
  });

  it('cleans up and reports `failed` on a disk-write error', async () => {
    const errored = new ReadableStream({
      start(controller) {
        controller.error(Object.assign(new Error('no space left on device'), { code: 'ENOSPC' }));
      },
    });
    const fetchImpl = (async () =>
      new Response(errored, { status: 200, headers: { 'content-length': '100' } })) as unknown as typeof fetch;
    const statuses: string[] = [];
    const result = await downloadChromeForTesting(
      opts({
        mirrors: ['https://example.com/chrome.zip'],
        fetchImpl,
        onProgress: (p: { status: string }) => statuses.push(p.status),
      }),
    );
    expect(result.code).toBe('DOWNLOAD_FAILED');
    expect(statuses.filter((s) => s === 'failed')).toHaveLength(1);
    expect(await pathExists(partPath)).toBe(false);
    expect(await pathExists(metaPath)).toBe(false);
  });

  it('discards the .part + meta when the ETag changes and the server answers 200', async () => {
    const server = await startServer((req, res) => {
      if (typeof req.headers.range === 'string') {
        // ETag changed: ignore the range, return the whole body + a new ETag.
        res.writeHead(200, { 'content-length': String(payload.length), etag: '"new-etag"' });
        res.end(payload);
        return;
      }
      res.writeHead(200, { 'content-length': String(payload.length) });
      res.end(payload);
    });
    try {
      await mkdir(join(dataDir, 'browser', 'downloads'), { recursive: true });
      await writeFile(partPath, Buffer.alloc(5, 9));
      await writeFile(metaPath, JSON.stringify({ etag: '"old-etag"', totalBytes: payload.length }));
      const result = await downloadChromeForTesting(opts({ mirrors: [server.url] }));
      expect(result.ok).toBe(true);
      expect(server.requests.some((r) => r.ifRange === '"old-etag"')).toBe(true);
      expect(server.requests.some((r) => r.range !== undefined)).toBe(true);
    } finally {
      await server.close();
    }
  });

  it('discards a .part and restarts from 0 on HTTP 416', async () => {
    let saw416 = false;
    const server = await startServer((req, res) => {
      if (typeof req.headers.range === 'string' && !saw416) {
        saw416 = true;
        res.writeHead(416, { 'content-length': '0' });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-length': String(payload.length) });
      res.end(payload);
    });
    try {
      await mkdir(join(dataDir, 'browser', 'downloads'), { recursive: true });
      await writeFile(partPath, Buffer.alloc(5, 9));
      await writeFile(metaPath, JSON.stringify({ etag: '"e"', totalBytes: payload.length }));
      const result = await downloadChromeForTesting(opts({ mirrors: [server.url] }));
      expect(result.ok).toBe(true);
      expect(saw416).toBe(true);
    } finally {
      await server.close();
    }
  });
});

/* -------------------------------------------------------------------------- */
/* Item 16: symlink audit, atomic publish, marker binding, concurrency        */
/* -------------------------------------------------------------------------- */

describe('item 16 · symlink audit, atomic publish, marker binding & concurrency', () => {
  let dataDir: string;
  const payload = emptyZip();
  const sha = createHash('sha256').update(payload).digest('hex');

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'sl183-publish-'));
  });
  afterEach(async () => {
    await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
  });

  function opts(extractArchive: (zipPath: string, destDir: string) => Promise<void>) {
    return {
      platform: 'mac-arm64' as const,
      dataDir,
      version: '1.2.3',
      expectedSha256: sha,
      allowInsecureLoopback: true,
      extractArchive,
    };
  }

  async function servePayloadOnce(): Promise<FakeServer> {
    return startServer((_req, res) => {
      res.writeHead(200, { 'content-length': String(payload.length) });
      res.end(payload);
    });
  }

  it.skipIf(process.platform === 'win32')('keeps a legitimate in-tree relative symlink (mac Framework layout)', async () => {
    const server = await servePayloadOnce();
    const extract = async (zipPath: string, destDir: string): Promise<void> => {
      await fakeExtract('mac-arm64')(zipPath, destDir);
      const root = join(destDir, 'chrome-mac-arm64');
      await writeFile(join(root, 'lib.dylib'), 'lib');
      await symlink('lib.dylib', join(root, 'lib-link.dylib'));
    };
    try {
      const result = await downloadChromeForTesting({ ...opts(extract), mirrors: [server.url] });
      expect(result.ok).toBe(true);
      const link = join(dataDir, 'browser', 'chrome-for-testing', '1.2.3', 'mac-arm64', 'chrome-mac-arm64', 'lib-link.dylib');
      expect(await readlink(link)).toBe('lib.dylib');
    } finally {
      await server.close();
    }
  });

  it.skipIf(process.platform === 'win32')('rejects an absolute symlink and cleans up (fail-closed)', async () => {
    const server = await servePayloadOnce();
    const extract = async (zipPath: string, destDir: string): Promise<void> => {
      await fakeExtract('mac-arm64')(zipPath, destDir);
      await symlink('/etc/passwd', join(destDir, 'chrome-mac-arm64', 'evil'));
    };
    try {
      const result = await downloadChromeForTesting({ ...opts(extract), mirrors: [server.url] });
      expect(result.ok).toBe(false);
      expect(result.code).toBe('EXTRACT_FAILED');
      const target = join(dataDir, 'browser', 'chrome-for-testing', '1.2.3', 'mac-arm64');
      expect(await stat(target).then(() => true, () => false)).toBe(false);
    } finally {
      await server.close();
    }
  });

  it.skipIf(process.platform === 'win32')('rejects a relative symlink that escapes the extraction root', async () => {
    const server = await servePayloadOnce();
    const extract = async (zipPath: string, destDir: string): Promise<void> => {
      await fakeExtract('mac-arm64')(zipPath, destDir);
      // Relative, but resolves outside the staging tree (/etc/passwd).
      await symlink('../'.repeat(12) + 'etc/passwd', join(destDir, 'chrome-mac-arm64', 'escape'));
    };
    try {
      const result = await downloadChromeForTesting({ ...opts(extract), mirrors: [server.url] });
      expect(result.ok).toBe(false);
      expect(result.code).toBe('EXTRACT_FAILED');
    } finally {
      await server.close();
    }
  });

  it('publishes atomically with no leftover staging dir or .zip', async () => {
    const server = await servePayloadOnce();
    try {
      const result = await downloadChromeForTesting({ ...opts(fakeExtract('mac-arm64')), mirrors: [server.url] });
      expect(result.ok).toBe(true);
      const versionDir = join(dataDir, 'browser', 'chrome-for-testing', '1.2.3');
      const entries = (await readdir(versionDir)).filter((e) => e.startsWith('.extracting-'));
      expect(entries).toEqual([]);
      const downloadDir = join(dataDir, 'browser', 'downloads');
      const zips = (await readdir(downloadDir)).filter((e) => e.endsWith('.zip'));
      expect(zips).toEqual([]);
    } finally {
      await server.close();
    }
  });

  it('rejects a cache hit whose marker hash no longer matches (forces re-download)', async () => {
    const server = await servePayloadOnce();
    try {
      const first = await downloadChromeForTesting({ ...opts(fakeExtract('mac-arm64')), mirrors: [server.url] });
      expect(first.ok).toBe(true);
      const target = join(dataDir, 'browser', 'chrome-for-testing', '1.2.3', 'mac-arm64');
      // Tamper the marker so its hash no longer binds this build.
      await writeFile(
        join(target, '.ready'),
        JSON.stringify({ version: '1.2.3', platform: 'mac-arm64', sha256: 'f'.repeat(64) }),
      );
      expect(await findInstalledCftExecutable({ dataDir, platform: 'mac-arm64', version: '1.2.3', expectedSha256: sha })).toBeNull();
      const before = server.requests.length;
      const second = await downloadChromeForTesting({ ...opts(fakeExtract('mac-arm64')), mirrors: [server.url] });
      expect(second.ok).toBe(true);
      expect(server.requests.length).toBeGreaterThan(before);
    } finally {
      await server.close();
    }
  });

  it('serializes concurrent installs of the same (version, platform)', async () => {
    let served = 0;
    const server = await startServer((_req, res) => {
      served += 1;
      // Slight delay so the two calls genuinely overlap.
      setTimeout(() => {
        res.writeHead(200, { 'content-length': String(payload.length) });
        res.end(payload);
      }, 30);
    });
    try {
      const [a, b] = await Promise.all([
        downloadChromeForTesting({ ...opts(fakeExtract('mac-arm64')), mirrors: [server.url] }),
        downloadChromeForTesting({ ...opts(fakeExtract('mac-arm64')), mirrors: [server.url] }),
      ]);
      expect(a.ok).toBe(true);
      expect(b.ok).toBe(true);
      // The second call waited for the first to publish, then hit the marker cache: one download.
      expect(served).toBe(1);
    } finally {
      await server.close();
    }
  });
});

/* -------------------------------------------------------------------------- */
/* Item 11 (R2): skip unknown-version candidates + verify channel real version */
/* -------------------------------------------------------------------------- */

function launchRequest(sessionId: string) {
  return {
    sessionId,
    workspaceId: 'ws',
    ownerActorId: 'actor',
    viewport: { width: 800, height: 600 },
    allowedDomains: [] as string[],
  };
}

describe('item 11 (R2) · unknown-version skip & channel real-version verification', () => {
  it('skips a version-unknown executable candidate and launches via the version-less channel', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'sl183-skipunknown-'));
    try {
      const announced: Array<string | undefined> = [];
      const runtime = new LocalBrowserRuntime({
        dataDir,
        platform: 'darwin',
        discovery: {
          // Every standard path "exists" but no version is readable → all candidates are unknown.
          exists: () => true,
          probeVersion: async () => null,
        },
        launchPersistentContext: async (_dir, opts) => {
          announced.push(opts?.executablePath as string | undefined);
          return makeFakeContext({ version: '150.0.0.1' }) as never;
        },
      });
      const result = await runtime.createLauncher().launch(launchRequest('sess-skipunknown'));
      // Not one executablePath candidate was tried; only the channel target (no executablePath).
      expect(announced).toEqual([undefined]);
      expect(result.providerSessionRef).toContain('sess-skipunknown');
      await result.cleanup();
    } finally {
      await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('rejects a channel launch whose real version is too old, closes it, and reports browser_outdated', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'sl183-oldchannel-'));
    try {
      let browserClosed = 0;
      const runtime = new LocalBrowserRuntime({
        dataDir,
        platform: 'darwin',
        discovery: { exists: () => false },
        launchPersistentContext: async () =>
          makeFakeContext({ version: '95.0.0.0', onBrowserClose: () => (browserClosed += 1) }) as never,
      });
      let caught: unknown;
      try {
        await runtime.createLauncher().launch(launchRequest('sess-oldchannel'));
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(BrowserUnavailableError);
      const diagnostic = (caught as BrowserUnavailableError).diagnostic;
      expect(diagnostic.available).toBe(false);
      expect(diagnostic.code).toBe('browser_outdated');
      expect(diagnostic.tooOld).toBe(true);
      expect(diagnostic.canDownloadCfT).toBe(true);
      expect(browserClosed).toBeGreaterThan(0);
    } finally {
      await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('accepts a channel launch whose real version is supported', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'sl183-goodchannel-'));
    try {
      const runtime = new LocalBrowserRuntime({
        dataDir,
        platform: 'darwin',
        discovery: { exists: () => false },
        launchPersistentContext: async () => makeFakeContext({ version: '150.0.0.1' }) as never,
      });
      const result = await runtime.createLauncher().launch(launchRequest('sess-goodchannel'));
      expect(result.providerSessionRef).toContain('sess-goodchannel');
      await result.cleanup();
    } finally {
      await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* Item 12 (R2): real minimize read-back, retry once, explicit degrade        */
/* -------------------------------------------------------------------------- */

describe('item 12 (R2) · real minimize read-back & degrade', () => {
  it('degrades window control to unavailable/minimize_unsupported when the system ignores minimize', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'sl183-min-fail-'));
    try {
      const runtime = new LocalBrowserRuntime({
        dataDir,
        platform: 'darwin',
        discovery: { exists: () => false },
        launchPersistentContext: async () =>
          makeFakeContext({ version: '150.0.0.1', honorMinimize: false }) as never,
      });
      const result = await runtime.createLauncher().launch(launchRequest('sess-min-fail'));
      const state = await result.window?.getWindowState();
      expect(state).toMatchObject({
        available: false,
        visible: false,
        state: 'unavailable',
        reason: 'minimize_unsupported',
      });
      const ensured = await (
        result as unknown as { ensureMinimized: () => Promise<unknown> }
      ).ensureMinimized();
      expect(ensured).toMatchObject({ state: 'unavailable', reason: 'minimize_unsupported' });
      await result.cleanup();
    } finally {
      await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('keeps the real controller when the window is actually minimized', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'sl183-min-ok-'));
    try {
      const runtime = new LocalBrowserRuntime({
        dataDir,
        platform: 'darwin',
        discovery: { exists: () => false },
        launchPersistentContext: async () =>
          makeFakeContext({ version: '150.0.0.1', honorMinimize: true }) as never,
      });
      const result = await runtime.createLauncher().launch(launchRequest('sess-min-ok'));
      const state = await result.window?.getWindowState();
      expect(state).toMatchObject({ available: true, visible: false, state: 'minimized' });
      await result.cleanup();
    } finally {
      await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });
  it('mounts ensureMinimized on the window controller so first-nav recheck actually runs (R3 12)', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'sl183-min-mounted-'));
    try {
      const runtime = new LocalBrowserRuntime({
        dataDir,
        platform: 'darwin',
        discovery: { exists: () => false },
        launchPersistentContext: async () =>
          makeFakeContext({ version: '150.0.0.1', honorMinimize: true }) as never,
      });
      const result = await runtime.createLauncher().launch(launchRequest('sess-min-mounted'));
      const mount = result.window as unknown as {
        ensureMinimized?: () => Promise<unknown>;
      };
      expect(typeof mount.ensureMinimized).toBe('function');
      // Simulate the first navigation restoring the window to the foreground.
      const shown = await result.window?.show({ focus: false });
      expect(shown).toMatchObject({ state: 'normal' });
      const ensured = await mount.ensureMinimized?.();
      expect(ensured).toMatchObject({ available: true, visible: false, state: 'minimized' });
      expect(await result.window?.getWindowState()).toMatchObject({ state: 'minimized' });
      await result.cleanup();
    } finally {
      await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

});

/* -------------------------------------------------------------------------- */
/* Item 13 (R2): exclusive stale takeover + orphan sweep guard                */
/* -------------------------------------------------------------------------- */

describe('item 13 (R2) · exclusive stale-lock takeover & orphan guard', () => {
  let dataDir: string;
  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'sl183-lock-'));
  });
  afterEach(async () => {
    await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
  });

  it('reclaims a lock naming a dead pid under the exclusive guard', async () => {
    const manager = new BrowserUserDataManager({ dataDir });
    const root = manager.rootDir;
    await mkdir(join(root, '.locks'), { recursive: true, mode: 0o700 });
    const lockPath = join(root, '.locks', 'sess-dead.lock');
    await writeFile(lockPath, '999999');
    const lock = await manager.acquire('sess-dead');
    // The reclaimed lock is now owned by this (live) process.
    expect((await readFile(lockPath, 'utf8')).trim()).toBe(String(process.pid));
    await expect(stat(lock.dir)).resolves.toBeTruthy();
    await lock.release();
  });

  it('refuses to steal an unreadable lock and leaves it in place', async () => {
    const manager = new BrowserUserDataManager({ dataDir });
    const root = manager.rootDir;
    await mkdir(join(root, '.locks'), { recursive: true, mode: 0o700 });
    const lockPath = join(root, '.locks', 'sess-garbage.lock');
    await writeFile(lockPath, 'not-a-pid');
    await expect(manager.acquire('sess-garbage')).rejects.toThrow(/不可读/);
    // Never deleted.
    expect(await readFile(lockPath, 'utf8')).toBe('not-a-pid');
  });

  it('keeps a directory whose lock content is unreadable during the orphan sweep', async () => {
    const manager = new BrowserUserDataManager({ dataDir });
    const root = manager.rootDir;
    await mkdir(join(root, '.locks'), { recursive: true, mode: 0o700 });
    await mkdir(join(root, 'keep-garbage'), { recursive: true });
    await writeFile(join(root, '.locks', 'keep-garbage.lock'), 'garbage-content');
    const removed = await manager.cleanupOrphans();
    expect(removed).not.toContain('keep-garbage');
    await expect(stat(join(root, 'keep-garbage'))).resolves.toBeTruthy();
  });
  it('skips deleting an orphan when the shared reclaim guard is held by another owner', async () => {
    const manager = new BrowserUserDataManager({ dataDir });
    const root = manager.rootDir;
    await mkdir(join(root, '.locks'), { recursive: true, mode: 0o700 });
    await mkdir(join(root, 'guarded-entry'), { recursive: true });
    const guardPath = join(root, '.locks', 'guarded-entry.lock.reclaim');
    await writeFile(guardPath, String(process.pid));
    const removed = await manager.cleanupOrphans();
    expect(removed).not.toContain('guarded-entry');
    await expect(stat(join(root, 'guarded-entry'))).resolves.toBeTruthy();
    await rm(guardPath, { force: true });
  });

  it('never deletes the directory of a concurrent acquire while sweeping a dead lock (R3 13)', async () => {
    for (let i = 0; i < 10; i += 1) {
      const id = `race-${String(i)}`;
      // Two managers model two processes: they share only the on-disk lock/guard files.
      const acquirer = new BrowserUserDataManager({ dataDir });
      const sweeper = new BrowserUserDataManager({ dataDir });
      const root = acquirer.rootDir;
      await mkdir(join(root, '.locks'), { recursive: true, mode: 0o700 });
      await mkdir(join(root, id), { recursive: true });
      await writeFile(join(root, '.locks', `${id}.lock`), '999999');
      const [, lock] = await Promise.all([sweeper.cleanupOrphans(), acquirer.acquire(id)]);
      // Whether the sweep wins (fresh dir created after) or skips (live lock), the active dir and
      // lock owned by the acquirer must both exist after both settle.
      await expect(stat(join(root, id))).resolves.toBeTruthy();
      expect((await readFile(join(root, '.locks', `${id}.lock`), 'utf8')).trim()).toBe(
        String(process.pid),
      );
      await lock.release();
    }
  });

});

/* -------------------------------------------------------------------------- */
/* Item 15 (R2): strict 206 ETag / Content-Range + honest resumable           */
/* -------------------------------------------------------------------------- */

describe('item 15 (R2) · strong ETag validation & honest resumable', () => {
  let dataDir: string;
  let partPath: string;
  let metaPath: string;
  const payload = emptyZip();
  const sha = createHash('sha256').update(payload).digest('hex');

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'sl183-etag-'));
    partPath = join(dataDir, 'browser', 'downloads', 'chrome-1.2.3-mac-arm64.zip.part');
    metaPath = `${partPath}.meta.json`;
  });
  afterEach(async () => {
    await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
  });

  async function pathExists(p: string): Promise<boolean> {
    return stat(p).then(
      () => true,
      () => false,
    );
  }

  function opts(extra: Record<string, unknown>) {
    return {
      platform: 'mac-arm64' as const,
      dataDir,
      version: '1.2.3',
      expectedSha256: sha,
      allowInsecureLoopback: true,
      extractArchive: fakeExtract('mac-arm64'),
      ...extra,
    };
  }

  it('discards the .part and restarts from 0 when the 206 strong ETag differs from the saved meta', async () => {
    const half = 8;
    let servedRange = false;
    let servedFull = false;
    const server = await startServer((req, res) => {
      if (typeof req.headers.range === 'string' && !servedRange) {
        servedRange = true;
        res.writeHead(206, {
          'content-range': `bytes ${String(half)}-${String(payload.length - 1)}/${String(payload.length)}`,
          'content-length': String(payload.length - half),
          etag: '"new-etag"',
        });
        res.end(payload.subarray(half));
        return;
      }
      servedFull = true;
      res.writeHead(200, { 'content-length': String(payload.length), etag: '"new-etag"' });
      res.end(payload);
    });
    try {
      await mkdir(join(dataDir, 'browser', 'downloads'), { recursive: true });
      await writeFile(partPath, payload.subarray(0, half));
      await writeFile(metaPath, JSON.stringify({ etag: '"old-etag"', totalBytes: payload.length }));
      const result = await downloadChromeForTesting(opts({ mirrors: [server.url] }));
      expect(result.ok).toBe(true);
      // It attempted the range, rejected the mismatched ETag, then restarted from a full 200.
      expect(servedRange).toBe(true);
      expect(servedFull).toBe(true);
    } finally {
      await server.close();
    }
  });

  it('discards the .part and restarts when a 206 has no strong ETag', async () => {
    const half = 8;
    let servedFull = false;
    const server = await startServer((req, res) => {
      if (typeof req.headers.range === 'string') {
        res.writeHead(206, {
          'content-range': `bytes ${String(half)}-${String(payload.length - 1)}/${String(payload.length)}`,
          'content-length': String(payload.length - half),
        });
        res.end(payload.subarray(half));
        return;
      }
      servedFull = true;
      res.writeHead(200, { 'content-length': String(payload.length) });
      res.end(payload);
    });
    try {
      await mkdir(join(dataDir, 'browser', 'downloads'), { recursive: true });
      await writeFile(partPath, payload.subarray(0, half));
      await writeFile(metaPath, JSON.stringify({ etag: '"etag-1"', totalBytes: payload.length }));
      const result = await downloadChromeForTesting(opts({ mirrors: [server.url] }));
      expect(result.ok).toBe(true);
      expect(servedFull).toBe(true);
    } finally {
      await server.close();
    }
  });

  it('does not mark resumable when the server omits a strong ETag and the transfer drops', async () => {
    const server = await startServer((_req, res) => {
      res.writeHead(200, { 'content-length': '1000' });
      res.write(Buffer.alloc(10, 1));
      setTimeout(() => res.destroy(), 20);
    });
    try {
      const result = await downloadChromeForTesting(opts({ mirrors: [server.url, server.url] }));
      expect(result.ok).toBe(false);
      expect(result.resumable).toBeFalsy();
      expect(await pathExists(partPath)).toBe(false);
      expect(await pathExists(metaPath)).toBe(false);
    } finally {
      await server.close();
    }
  });
  it('discards a 206 whose Content-Range does not end at total - 1 and restarts from 0', async () => {
    const half = 8;
    let servedRange = false;
    let servedFull = false;
    const server = await startServer((req, res) => {
      if (typeof req.headers.range === 'string' && !servedRange) {
        servedRange = true;
        // Ends one byte short of the total: not a complete suffix, must be rejected.
        res.writeHead(206, {
          'content-range': `bytes ${String(half)}-${String(payload.length - 2)}/${String(payload.length)}`,
          'content-length': String(payload.length - half - 1),
          etag: '"etag-1"',
        });
        res.end(payload.subarray(half, payload.length - 1));
        return;
      }
      servedFull = true;
      res.writeHead(200, { 'content-length': String(payload.length), etag: '"etag-1"' });
      res.end(payload);
    });
    try {
      await mkdir(join(dataDir, 'browser', 'downloads'), { recursive: true });
      await writeFile(partPath, payload.subarray(0, half));
      await writeFile(metaPath, JSON.stringify({ etag: '"etag-1"', totalBytes: payload.length }));
      const result = await downloadChromeForTesting(opts({ mirrors: [server.url] }));
      expect(result.ok).toBe(true);
      expect(servedRange).toBe(true);
      expect(servedFull).toBe(true);
    } finally {
      await server.close();
    }
  });

  it('does not keep a 0-byte .part as resumable when the response drops before the first byte', async () => {
    const server = await startServer((_req, res) => {
      res.writeHead(200, { 'content-length': '1000', etag: '"v1"' });
      setTimeout(() => res.destroy(), 20);
    });
    try {
      const result = await downloadChromeForTesting(opts({ mirrors: [server.url] }));
      expect(result.ok).toBe(false);
      expect(result.resumable).toBeFalsy();
      expect(await pathExists(partPath)).toBe(false);
      expect(await pathExists(metaPath)).toBe(false);
    } finally {
      await server.close();
    }
  });

  it('rejects an unquoted ETag on both sides: no If-Range and never resumable (R4 15)', async () => {
    const half = 8;
    const server = await startServer((req, res) => {
      if (typeof req.headers.range === 'string') {
        // Buggy pre-fix path: the unquoted sidecar was accepted and If-Range was sent. Answering a
        // full 200 lets the request finish so the assertion on missing headers is the decisive one.
        res.writeHead(200, { 'content-length': String(payload.length), etag: 'unquoted-etag' });
        res.end(payload);
        return;
      }
      // Fixed path: the malformed sidecar is discarded, so no Range/If-Range is sent. The response
      // itself also carries an unquoted ETag and drops before completion: it must not be persisted
      // nor marked resumable.
      res.writeHead(200, { 'content-length': '1000', etag: 'unquoted-etag' });
      res.write(Buffer.alloc(10, 1));
      setTimeout(() => res.destroy(), 20);
    });
    try {
      await mkdir(join(dataDir, 'browser', 'downloads'), { recursive: true });
      await writeFile(partPath, payload.subarray(0, half));
      await writeFile(
        metaPath,
        JSON.stringify({ etag: 'unquoted-etag', totalBytes: payload.length }),
      );
      const result = await downloadChromeForTesting(opts({ mirrors: [server.url] }));
      expect(result.ok).toBe(false);
      expect(result.resumable).toBeFalsy();
      expect(server.requests.every((r) => r.range === undefined && r.ifRange === undefined)).toBe(
        true,
      );
      expect(await pathExists(partPath)).toBe(false);
      expect(await pathExists(metaPath)).toBe(false);
    } finally {
      await server.close();
    }
  });

});

/* -------------------------------------------------------------------------- */
/* Item 16 (R2): atomic install lock + backup-preserving publish              */
/* -------------------------------------------------------------------------- */

describe('item 16 (R2) · atomic install lock & backup-preserving publish', () => {
  let dataDir: string;
  const payloadA = emptyZip();
  const shaA = createHash('sha256').update(payloadA).digest('hex');
  const payloadB = Buffer.concat([emptyZip(), Buffer.from('COMMENT')]);
  const shaB = createHash('sha256').update(payloadB).digest('hex');

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'sl183-publish-r2-'));
  });
  afterEach(async () => {
    await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
  });

  function baseOpts(payloadSha: string, extra: Record<string, unknown>) {
    return {
      platform: 'mac-arm64' as const,
      dataDir,
      version: '1.2.3',
      expectedSha256: payloadSha,
      allowInsecureLoopback: true,
      extractArchive: fakeExtract('mac-arm64'),
      ...extra,
    };
  }

  it('reclaims a stale install lock naming a dead pid', async () => {
    const server = await startServer((_req, res) => {
      res.writeHead(200, { 'content-length': String(payloadA.length) });
      res.end(payloadA);
    });
    try {
      const downloadDir = join(dataDir, 'browser', 'downloads');
      await mkdir(downloadDir, { recursive: true });
      const lockPath = join(downloadDir, '.install-1.2.3-mac-arm64.lock');
      await writeFile(lockPath, '999999');
      const result = await downloadChromeForTesting(baseOpts(shaA, { mirrors: [server.url] }));
      expect(result.ok).toBe(true);
      await expect(stat(lockPath)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await server.close();
    }
  });

  it('publishes a new build over an existing install without deleting it first and removes the backup', async () => {
    const serverA = await startServer((_req, res) => {
      res.writeHead(200, { 'content-length': String(payloadA.length) });
      res.end(payloadA);
    });
    const serverB = await startServer((_req, res) => {
      res.writeHead(200, { 'content-length': String(payloadB.length) });
      res.end(payloadB);
    });
    try {
      const first = await downloadChromeForTesting(baseOpts(shaA, { mirrors: [serverA.url] }));
      expect(first.ok).toBe(true);
      const versionDir = join(dataDir, 'browser', 'chrome-for-testing', '1.2.3');
      const target = join(versionDir, 'mac-arm64');
      expect(JSON.parse(await readFile(join(target, '.ready'), 'utf8')).sha256).toBe(shaA);

      const second = await downloadChromeForTesting(baseOpts(shaB, { mirrors: [serverB.url] }));
      expect(second.ok).toBe(true);
      // The new install replaced the old one, the marker now binds shaB, and no `.bak` is left.
      expect(JSON.parse(await readFile(join(target, '.ready'), 'utf8')).sha256).toBe(shaB);
      const backups = (await readdir(versionDir)).filter((e) => e.startsWith('mac-arm64.bak.'));
      expect(backups).toEqual([]);
    } finally {
      await serverA.close();
      await serverB.close();
    }
  });

  it('keeps the previous install when a new publish fails during extraction', async () => {
    const serverA = await startServer((_req, res) => {
      res.writeHead(200, { 'content-length': String(payloadA.length) });
      res.end(payloadA);
    });
    const serverB = await startServer((_req, res) => {
      res.writeHead(200, { 'content-length': String(payloadB.length) });
      res.end(payloadB);
    });
    try {
      const first = await downloadChromeForTesting(baseOpts(shaA, { mirrors: [serverA.url] }));
      expect(first.ok).toBe(true);
      const target = join(dataDir, 'browser', 'chrome-for-testing', '1.2.3', 'mac-arm64');
      const exe = join(target, ...cftExecutableRelPath('mac-arm64'));

      const second = await downloadChromeForTesting(
        baseOpts(shaB, {
          mirrors: [serverB.url],
          extractArchive: async () => {
            throw new Error('extract boom');
          },
        }),
      );
      expect(second.ok).toBe(false);
      expect(second.code).toBe('EXTRACT_FAILED');
      // Old install is intact — never deleted before the switch succeeds.
      await expect(stat(exe)).resolves.toBeTruthy();
      expect(JSON.parse(await readFile(join(target, '.ready'), 'utf8')).sha256).toBe(shaA);
    } finally {
      await serverA.close();
      await serverB.close();
    }
  });
  it('restores a complete leftover .bak when target is missing before using the cache (R3 16)', async () => {
    const versionDir = join(dataDir, 'browser', 'chrome-for-testing', '1.2.3');
    const target = join(versionDir, 'mac-arm64');
    const backup = `${target}.bak.999-${String(process.pid)}`;
    const rel = cftExecutableRelPath('mac-arm64');
    await mkdir(join(backup, ...rel.slice(0, -1)), { recursive: true });
    await writeFile(join(backup, ...rel), 'old-binary');
    await chmod(join(backup, ...rel), 0o755);
    await writeFile(
      join(backup, '.ready'),
      JSON.stringify({
        version: '1.2.3',
        platform: 'mac-arm64',
        sha256: shaA,
        executable: rel.join('/'),
        createdAt: new Date().toISOString(),
      }),
    );
    const result = await downloadChromeForTesting(baseOpts(shaA, { mirrors: [] }));
    expect(result.ok).toBe(true);
    expect(JSON.parse(await readFile(join(target, '.ready'), 'utf8')).sha256).toBe(shaA);
    expect(await stat(backup).then(() => true, () => false)).toBe(false);
  });

});

/* -------------------------------------------------------------------------- */
/* Item 22 (R2): exactly one terminal event on every exit path                */
/* -------------------------------------------------------------------------- */

describe('item 22 (R2) · single terminal event on every exit path', () => {
  let dataDir: string;
  let partPath: string;
  let metaPath: string;
  const payload = emptyZip();
  const sha = createHash('sha256').update(payload).digest('hex');

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'sl183-terminal-'));
    partPath = join(dataDir, 'browser', 'downloads', 'chrome-1.2.3-mac-arm64.zip.part');
    metaPath = `${partPath}.meta.json`;
  });
  afterEach(async () => {
    await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
  });

  function opts(extra: Record<string, unknown>) {
    return {
      platform: 'mac-arm64' as const,
      dataDir,
      version: '1.2.3',
      expectedSha256: sha,
      allowInsecureLoopback: true,
      extractArchive: fakeExtract('mac-arm64'),
      ...extra,
    };
  }

  async function pathExists(p: string): Promise<boolean> {
    return stat(p).then(
      () => true,
      () => false,
    );
  }

  it('emits exactly one failed when the download directory cannot be created (lock/mkdir throw)', async () => {
    // A regular file where the `browser` directory should be makes `mkdir -p .../downloads` throw.
    await writeFile(join(dataDir, 'browser'), 'not-a-dir');
    const statuses: string[] = [];
    const result = await downloadChromeForTesting(
      opts({ mirrors: ['https://example.com/chrome.zip'], onProgress: (p: { status: string }) => statuses.push(p.status) }),
    );
    expect(result.ok).toBe(false);
    expect(statuses.filter((s) => s === 'failed')).toHaveLength(1);
    expect(statuses.filter((s) => s === 'completed' || s === 'cancelled')).toHaveLength(0);
  });

  it('emits exactly one cancelled and cleans .part/.meta when cancelled before SHA-256', async () => {
    const server = await startServer((_req, res) => {
      res.writeHead(200, { 'content-length': String(payload.length), etag: '"v1"' });
      res.end(payload);
    });
    const controller = new AbortController();
    const statuses: string[] = [];
    try {
      const result = await downloadChromeForTesting(
        opts({
          mirrors: [server.url],
          signal: controller.signal,
          onProgress: (p: { status: string }) => {
            statuses.push(p.status);
            if (p.status === 'verifying') controller.abort();
          },
        }),
      );
      expect(result.code).toBe('CANCELLED');
      expect(statuses.filter((s) => s === 'cancelled')).toHaveLength(1);
      expect(statuses.filter((s) => s === 'failed' || s === 'completed')).toHaveLength(0);
      expect(await pathExists(partPath)).toBe(false);
      expect(await pathExists(metaPath)).toBe(false);
    } finally {
      await server.close();
    }
  });
  it('cancels during extraction without swapping the old install and emits only cancelled (R3 22)', async () => {
    const versionDir = join(dataDir, 'browser', 'chrome-for-testing', '1.2.3');
    const target = join(versionDir, 'mac-arm64');
    const rel = cftExecutableRelPath('mac-arm64');
    await mkdir(join(target, ...rel.slice(0, -1)), { recursive: true });
    await writeFile(join(target, ...rel), 'old-binary');
    if (process.platform !== 'win32') await chmod(join(target, ...rel), 0o755);
    await writeFile(
      join(target, '.ready'),
      JSON.stringify({
        version: '1.2.3',
        platform: 'mac-arm64',
        sha256: 'old-sha',
        executable: rel.join('/'),
        createdAt: new Date().toISOString(),
      }),
    );
    const server = await startServer((_req, res) => {
      res.writeHead(200, { 'content-length': String(payload.length), etag: '"v1"' });
      res.end(payload);
    });
    const controller = new AbortController();
    const statuses: string[] = [];
    try {
      const result = await downloadChromeForTesting(
        opts({
          mirrors: [server.url],
          signal: controller.signal,
          extractArchive: async (zipPath: string, destDir: string) => {
            await fakeExtract('mac-arm64')(zipPath, destDir);
            controller.abort();
          },
          onProgress: (p: { status: string }) => statuses.push(p.status),
        }),
      );
      expect(result.code).toBe('CANCELLED');
      expect(statuses.filter((s) => s === 'cancelled')).toHaveLength(1);
      expect(statuses.filter((s) => s === 'completed' || s === 'failed')).toHaveLength(0);
      // Old install untouched (still the old marker/executable) and no backup/staging left.
      expect(JSON.parse(await readFile(join(target, '.ready'), 'utf8')).sha256).toBe('old-sha');
      expect(await readFile(join(target, ...rel), 'utf8')).toBe('old-binary');
      const versionEntries = await readdir(versionDir);
      expect(versionEntries.filter((e) => e.startsWith('.extracting-'))).toEqual([]);
      expect(versionEntries.filter((e) => e.startsWith('mac-arm64.bak.'))).toEqual([]);
      expect(await pathExists(partPath)).toBe(false);
      expect(await pathExists(metaPath)).toBe(false);
      const downloadDir = join(dataDir, 'browser', 'downloads');
      const leftovers = (await readdir(downloadDir)).filter(
        (e) => e.endsWith('.zip') || e.endsWith('.part'),
      );
      expect(leftovers).toEqual([]);
    } finally {
      await server.close();
    }
  });

});


/* -------------------------------------------------------------------------- */
/* Issue #184: desktop cache usage + safe cache clearing                      */
/* -------------------------------------------------------------------------- */

describe('managed browser cache helpers (Issue #184)', () => {
  let dataDir: string;

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'sl184-cache-'));
  });
  afterEach(async () => {
    await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
  });

  it('dirSizeBytes returns 0 for missing paths and sums files without following symlinks', async () => {
    expect(await dirSizeBytes(join(dataDir, 'missing'))).toBe(0);
    const downloads = join(dataDir, 'browser', 'downloads');
    await mkdir(join(downloads, 'temp-extract'), { recursive: true });
    await writeFile(join(downloads, 'a.part'), Buffer.alloc(5));
    await writeFile(join(downloads, 'temp-extract', 'b.bin'), Buffer.alloc(7));
    expect(await dirSizeBytes(downloads)).toBe(12);

    const outside = join(dataDir, 'outside.bin');
    await writeFile(outside, Buffer.alloc(100));
    if (process.platform !== 'win32') {
      await symlink(outside, join(downloads, 'escape.bin'));
      await symlink(dataDir, join(downloads, 'escape-dir'));
    }
    expect(await dirSizeBytes(downloads)).toBe(12);
  });

  it('clears download leftovers and optionally managed CfT while keeping preserved paths safe', async () => {
    const downloads = join(dataDir, 'browser', 'downloads');
    const managedRoot = join(dataDir, 'browser', 'chrome-for-testing');
    const activeVersion = join(managedRoot, '1.2.3', 'mac-arm64');
    const staleVersion = join(managedRoot, '1.1.1', 'mac-arm64');
    await mkdir(downloads, { recursive: true });
    await mkdir(activeVersion, { recursive: true });
    await mkdir(staleVersion, { recursive: true });
    await writeFile(join(downloads, 'chrome-1.2.3-mac-arm64.zip.part'), Buffer.alloc(9));
    await writeFile(join(downloads, 'chrome-1.2.3-mac-arm64.zip.part.meta.json'), '{}');
    await writeFile(join(activeVersion, 'chrome'), Buffer.alloc(11));
    await writeFile(join(staleVersion, 'chrome'), Buffer.alloc(13));

    const outside = join(dataDir, 'outside.txt');
    await writeFile(outside, 'keep');
    if (process.platform !== 'win32') {
      await symlink(outside, join(downloads, 'escape-link'));
    }

    const downloadsOnly = await clearManagedBrowserCache({ dataDir });
    expect(downloadsOnly.clearedBytes).toBe(11);
    expect(await readdir(downloads)).toEqual([]);
    expect((await stat(activeVersion)).isDirectory()).toBe(true);
    if (process.platform !== 'win32') {
      expect((await stat(outside)).isFile()).toBe(true);
    }

    const preserved = await clearManagedBrowserCache({
      dataDir,
      removeManaged: true,
      preservePaths: [join(activeVersion, 'chrome')],
    });
    expect(preserved.clearedBytes).toBe(13);
    expect((await stat(activeVersion)).isDirectory()).toBe(true);
    expect(await stat(staleVersion).then(() => true, () => false)).toBe(false);
  });
});

/* -------------------------------------------------------------------------- */
/* Issue #184 R1: cache path guard, failure accounting, preference + offline  */
/* -------------------------------------------------------------------------- */

describe('Issue #184 R1 · cache path safety, failures, preference and offline managed launch', () => {
  let dataDir: string;

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'sl184-r1-'));
  });
  afterEach(async () => {
    await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
  });

  it('rejects a symlinked browser cache parent and leaves external files untouched', async () => {
    if (process.platform === 'win32') return;
    const external = await mkdtemp(join(tmpdir(), 'sl184-external-'));
    try {
      const externalDownloads = join(external, 'downloads');
      await mkdir(externalDownloads, { recursive: true });
      await writeFile(join(externalDownloads, 'keep.bin'), 'external-secret');
      await symlink(external, join(dataDir, 'browser'));
      await expect(clearManagedBrowserCache({ dataDir })).rejects.toThrow(/符号链接|重解析/u);
      await expect(
        dirSizeBytes(join(dataDir, 'browser', 'downloads')),
      ).rejects.toThrow(/符号链接|重解析/u);
      const runtime = new LocalBrowserRuntime({ dataDir });
      await expect(runtime.cacheUsage()).rejects.toThrow(/符号链接|重解析/u);
      expect(await readFile(join(externalDownloads, 'keep.bin'), 'utf8')).toBe('external-secret');
      expect(await lstat(join(dataDir, 'browser')).then((info) => info.isSymbolicLink())).toBe(true);
    } finally {
      await rm(external, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('reports deletion failures without counting failed entries as cleared', async () => {
    if (process.platform === 'win32') return;
    const downloads = join(dataDir, 'browser', 'downloads');
    await mkdir(downloads, { recursive: true });
    await writeFile(join(downloads, 'good.bin'), Buffer.alloc(5));
    const locked = join(downloads, 'locked');
    await mkdir(locked, { recursive: true });
    await writeFile(join(locked, 'bad.bin'), Buffer.alloc(7));
    await chmod(locked, 0o555);
    try {
      const partial = await clearManagedBrowserCache({ dataDir });
      expect(partial.clearedBytes).toBe(5);
      expect(partial.failures?.length ?? 0).toBeGreaterThan(0);
      expect(await readFile(join(locked, 'bad.bin')).then((b) => b.length)).toBe(7);
    } finally {
      await chmod(locked, 0o755);
    }
    await expect(clearManagedBrowserCache({ dataDir })).resolves.toMatchObject({
      clearedBytes: 7,
    });
  });

  it('throws when every attempted deletion fails', async () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) return;
    const downloads = join(dataDir, 'browser', 'downloads');
    await mkdir(downloads, { recursive: true });
    await writeFile(join(downloads, 'only.bin'), Buffer.alloc(3));
    await chmod(downloads, 0o555);
    try {
      await expect(clearManagedBrowserCache({ dataDir })).rejects.toThrow(/清理浏览器缓存失败/u);
      expect(await readFile(join(downloads, 'only.bin')).then((b) => b.length)).toBe(3);
    } finally {
      await chmod(downloads, 0o755);
    }
  });

  it('reads and atomically writes preference.json, defaulting to auto', async () => {
    const runtime = new LocalBrowserRuntime({ dataDir });
    expect(await runtime.getBrowserPreference()).toBe('auto');
    await runtime.setBrowserPreference('managed');
    expect(await runtime.getBrowserPreference()).toBe('managed');
    const raw = JSON.parse(await readFile(join(dataDir, 'browser', 'preference.json'), 'utf8'));
    expect(raw).toEqual({ preference: 'managed' });
    await runtime.setBrowserPreference('system');
    expect(await runtime.getBrowserPreference()).toBe('system');
  });

  it('launches an already-installed managed CfT offline with autoDownloadFallback disabled', async () => {
    if (process.platform === 'win32') return;
    const platform = cftPlatformFor('darwin', process.arch);
    expect(platform).not.toBeNull();
    const sha = 'a'.repeat(64);
    const rel = cftExecutableRelPath(platform!);
    const target = join(dataDir, 'browser', 'chrome-for-testing', '1.2.3', platform!);
    await mkdir(join(target, ...rel.slice(0, -1)), { recursive: true });
    const executable = join(target, ...rel);
    await writeFile(executable, '#!/bin/sh\necho "Google Chrome 150.0.0.1"\n');
    await chmod(executable, 0o755);
    await writeFile(
      join(target, '.ready'),
      JSON.stringify({
        version: '1.2.3',
        platform,
        sha256: sha,
        executable: rel.join('/'),
        createdAt: new Date().toISOString(),
      }),
    );
    const launchedPaths: Array<string | undefined> = [];
    const runtime = new LocalBrowserRuntime({
      dataDir,
      platform: 'darwin',
      cftVersion: '1.2.3',
      cftSha256: sha,
      autoDownloadFallback: false,
      discovery: {
        exists: () => false,
        probeVersion: async () => null,
      },
      launchPersistentContext: async (_dir, opts) => {
        launchedPaths.push(opts?.executablePath as string | undefined);
        return makeFakeContext({ version: '150.0.0.1' }) as never;
      },
    });
    expect(await runtime.selectInstalledManagedBrowser()).toBe(executable);
    const result = await runtime.createLauncher().launch(launchRequest('sess-offline-managed'));
    expect(launchedPaths).toEqual([executable]);
    expect(result.providerSessionRef).toContain('sess-offline-managed');
    await result.cleanup();
  });

  it('prefers installed managed CfT when preference is managed and system when preference is system', async () => {
    if (process.platform === 'win32') return;
    const platform = cftPlatformFor('darwin', process.arch);
    expect(platform).not.toBeNull();
    const sha = 'b'.repeat(64);
    const rel = cftExecutableRelPath(platform!);
    const target = join(dataDir, 'browser', 'chrome-for-testing', '1.2.3', platform!);
    await mkdir(join(target, ...rel.slice(0, -1)), { recursive: true });
    const executable = join(target, ...rel);
    await writeFile(executable, '#!/bin/sh\necho "Google Chrome 150.0.0.1"\n');
    await chmod(executable, 0o755);
    await writeFile(
      join(target, '.ready'),
      JSON.stringify({ version: '1.2.3', platform, sha256: sha }),
    );
    const systemExecutable = join(dataDir, 'system-chrome');
    await writeFile(systemExecutable, '#!/bin/sh\necho "Google Chrome 151.0.0.1"\n');
    await chmod(systemExecutable, 0o755);
    const runtime = new LocalBrowserRuntime({
      dataDir,
      platform: 'darwin',
      cftVersion: '1.2.3',
      cftSha256: sha,
      discovery: {
        exists: (path) => path === systemExecutable,
        probeVersion: async (path) => (path === systemExecutable ? '151.0.0.1' : null),
      },
      launchPersistentContext: async () => makeFakeContext({ version: '151.0.0.1' }) as never,
    });
    await runtime.setBrowserPreference('managed');
    const managedResult = await runtime.createLauncher().launch(launchRequest('sess-pref-managed'));
    expect(managedResult.providerSessionRef).toContain('sess-pref-managed');
    await managedResult.cleanup();
    await runtime.setBrowserPreference('system');
    const resolved = await runtime.detectBrowser();
    expect(resolved.available).toBe(false); // no standard candidate found, only custom discovery path
  });
});

describe('Issue #184 R3 P1-4 · system preference falls back to installed managed CfT', () => {
  it('tries the preferred system browser first and falls back to managed CfT after launch failure', async () => {
    if (process.platform === 'win32') return;
    const dataDir = await mkdtemp(join(tmpdir(), 'sl184-r3-'));
    try {
      const cftPlatform = process.arch === 'arm64' ? ('mac-arm64' as const) : ('mac-x64' as const);
      const sha = 'c'.repeat(64);
      const rel = cftExecutableRelPath(cftPlatform);
      const target = join(dataDir, 'browser', 'chrome-for-testing', '1.2.3', cftPlatform);
      await mkdir(join(target, ...rel.slice(0, -1)), { recursive: true });
      const managedExecutable = join(target, ...rel);
      await writeFile(managedExecutable, '#!/bin/sh\necho "Google Chrome 150.0.0.1"\n');
      await chmod(managedExecutable, 0o755);
      await writeFile(
        join(target, '.ready'),
        JSON.stringify({
          version: '1.2.3',
          platform: cftPlatform,
          sha256: sha,
          executable: rel.join('/'),
          createdAt: new Date().toISOString(),
        }),
      );
      const systemPath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
      const launchedPaths: Array<string | undefined> = [];
      const runtime = new LocalBrowserRuntime({
        dataDir,
        platform: 'darwin',
        cftVersion: '1.2.3',
        cftSha256: sha,
        autoDownloadFallback: false,
        discovery: {
          exists: (path) => path === systemPath,
          probeVersion: async (path) => (path === systemPath ? '151.0.0.1' : null),
        },
        launchPersistentContext: async (_dir, opts) => {
          const executable = opts?.executablePath as string | undefined;
          launchedPaths.push(executable);
          if (executable === systemPath) {
            throw new Error('system launch failed');
          }
          return makeFakeContext({ version: '150.0.0.1' }) as never;
        },
      });
      await runtime.setBrowserPreference('system');
      expect(await runtime.selectInstalledManagedBrowser()).toBe(managedExecutable);
      const result = await runtime.createLauncher().launch(launchRequest('sess-r3-fallback'));
      expect(launchedPaths).toEqual([systemPath, managedExecutable]);
      expect(result.providerSessionRef).toContain('sess-r3-fallback');
      await result.cleanup();
    } finally {
      await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});
