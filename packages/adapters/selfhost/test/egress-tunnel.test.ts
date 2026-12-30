/**
 * Unit tests for `createEgressTunnelManager` and the dialer's sidecar branch (Issue #57 M3b-2).
 *
 * Everything runs offline: downloads use an injected `downloadFile`/`fetchImpl`, binaries are
 * either a temp executable fake sidecar script (a real loopback SOCKS5 server that echoes) or
 * absent. Covers pinned-constant gating, SHA-256 mismatch deletion, missing-binary errors,
 * env-path priority, config generation, crash backoff restart with a hard cap, SIGTERM/SIGKILL
 * dispose, and the dialer's fail-closed `外置隧道核心未就绪：` behavior.
 */
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile, chmod } from 'node:fs/promises';
import net, { type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { dialThroughSocks5 } from '../src/egress-client-socks5.js';
import { createSelfhostEgressDialer, type DialerNodeConfig } from '../src/egress-dialer.js';
import {
  EGRESS_TUNNEL_CORES,
  EGRESS_TUNNEL_NOT_READY_PREFIX,
  buildHysteriaConfig,
  buildXrayConfig,
  coreForProtocol,
  assertSafeArchiveEntries,
  createEgressTunnelManager,
  createTunnelDownloader,
  defaultExtractTunnelArchive,
  resolveTunnelArch,
  tunnelBinaryEnvVar,
  tunnelDownloadUrl,
  type EgressTunnelCoreRelease,
  type EgressTunnelManager,
} from '../src/egress-tunnel-manager.js';

const tempDirs: string[] = [];
const managers: EgressTunnelManager[] = [];
const openSockets = new Set<Socket>();

afterEach(async () => {
  for (const socket of openSockets) {
    try {
      socket.destroy();
    } catch {
      // already gone
    }
  }
  openSockets.clear();
  for (const manager of managers.splice(0)) {
    await manager.dispose().catch(() => undefined);
  }
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function trackManager(manager: EgressTunnelManager): EgressTunnelManager {
  managers.push(manager);
  return manager;
}

function sha256Of(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

function waitFor(predicate: () => Promise<boolean> | boolean, timeoutMs = 3000): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const tick = (): void => {
      void Promise.resolve(predicate()).then(
        (ok) => {
          if (ok) resolve();
          else if (Date.now() > deadline) reject(new Error('waitFor timeout'));
          else setTimeout(tick, 20);
        },
        (error: unknown) => reject(error),
      );
    };
    tick();
  });
}

interface FakeBehavior {
  pidFile: string;
  counterFile: string;
  /** Exit immediately before listening for the first N starts. */
  crashBeforeListen?: number;
  /** Listen, then exit after `crashDelayMs` for the first N starts. */
  crashAfterReady?: number;
  crashDelayMs?: number;
  /** Ignore SIGTERM so `dispose()` must escalate to SIGKILL. */
  ignoreSigterm?: boolean;
  /** Write the child's environment variable names here so a test can assert no inheritance. */
  envFile?: string;
}

/**
 * A minimal executable fake sidecar: parses the generated xray JSON or hysteria YAML config to
 * find the loopback SOCKS5 port, records pid/start count, optionally crashes, and serves a
 * no-auth SOCKS5 CONNECT that echoes every byte back.
 */
async function writeFakeSidecar(dir: string, name: string, behavior: FakeBehavior): Promise<string> {
  const script = `#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const net = require('node:net');
const BEHAVIOR = ${JSON.stringify(behavior)};
const args = process.argv.slice(2);
const cIndex = args.indexOf('-c');
const configPath = cIndex >= 0 ? args[cIndex + 1] : '';
const raw = fs.readFileSync(configPath, 'utf8');
let port = NaN;
if (raw.trim().startsWith('{')) {
  port = JSON.parse(raw).inbounds[0].port;
} else {
  const match = raw.match(/listen:\\s*127\\.0\\.0\\.1:(\\d+)/);
  port = match ? Number(match[1]) : NaN;
}
if (BEHAVIOR.envFile) fs.writeFileSync(BEHAVIOR.envFile, Object.keys(process.env).join('\\n'));
fs.appendFileSync(BEHAVIOR.pidFile, String(process.pid) + '\\n');
let starts = 0;
try { starts = Number(fs.readFileSync(BEHAVIOR.counterFile, 'utf8')) || 0; } catch {}
starts += 1;
fs.writeFileSync(BEHAVIOR.counterFile, String(starts));
if (typeof BEHAVIOR.crashBeforeListen === 'number' && starts <= BEHAVIOR.crashBeforeListen) {
  process.exit(1);
}
if (BEHAVIOR.ignoreSigterm) {
  process.on('SIGTERM', () => {});
}
const server = net.createServer((socket) => {
  let stage = 0;
  let buf = Buffer.alloc(0);
  socket.on('error', () => {});
  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    if (stage === 0) {
      if (buf.length < 2) return;
      const methods = buf[1];
      if (buf.length < 2 + methods) return;
      buf = buf.subarray(2 + methods);
      stage = 1;
      socket.write(Buffer.from([0x05, 0x00]));
    }
    if (stage === 1) {
      if (buf.length < 4) return;
      const atyp = buf[3];
      let need;
      if (atyp === 1) need = 4 + 4 + 2;
      else if (atyp === 3) {
        if (buf.length < 5) return;
        need = 4 + 1 + buf[4] + 2;
      } else if (atyp === 4) need = 4 + 16 + 2;
      else { socket.destroy(); return; }
      if (buf.length < need) return;
      buf = buf.subarray(need);
      stage = 2;
      socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
    }
    if (stage === 2 && buf.length > 0) {
      socket.write(buf);
      buf = Buffer.alloc(0);
    }
  });
});
server.listen(port, '127.0.0.1');
if (typeof BEHAVIOR.crashAfterReady === 'number' && starts <= BEHAVIOR.crashAfterReady) {
  setTimeout(() => process.exit(1), BEHAVIOR.crashDelayMs || 100);
}
`;
  const file = path.join(dir, name);
  await writeFile(file, script, { mode: 0o755 });
  await chmod(file, 0o755);
  return file;
}

function pinnedXray(sha256: string): EgressTunnelCoreRelease {
  return {
    ...EGRESS_TUNNEL_CORES.xray,
    version: 'v1.0.0-test',
    sha256: { 'linux-amd64': sha256, 'linux-arm64': sha256 },
  };
}

function pinnedHysteria(sha256: string): EgressTunnelCoreRelease {
  return {
    ...EGRESS_TUNNEL_CORES.hysteria,
    version: 'v2.0.0-test',
    sha256: { 'linux-amd64': sha256, 'linux-arm64': sha256 },
  };
}

function readExactly(socket: Socket, count: number, timeoutMs = 1500): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    const timer = setTimeout(() => reject(new Error('read timeout')), timeoutMs);
    const onData = (chunk: Buffer): void => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length >= count) {
        clearTimeout(timer);
        socket.off('data', onData);
        resolve(buffer.subarray(0, count).toString('utf8'));
      }
    };
    socket.on('data', onData);
    socket.resume();
  });
}

async function assertSocksEcho(port: number): Promise<void> {
  const result = await dialThroughSocks5(
    { host: '127.0.0.1', port },
    { host: 'example.test', port: 443 },
    { timeoutMs: 1500 },
  );
  const socket = result.socket;
  openSockets.add(socket);
  socket.on('error', () => {});
  socket.write('ping');
  expect(await readExactly(socket, 4)).toBe('ping');
  socket.destroy();
  openSockets.delete(socket);
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('sidecar core table + config builders', () => {
  it('maps protocols to non-GPL cores only', () => {
    expect(coreForProtocol('vless')).toBe('xray');
    expect(coreForProtocol('vmess')).toBe('xray');
    expect(coreForProtocol('ss2022')).toBe('xray');
    expect(coreForProtocol('hysteria2')).toBe('hysteria');
    for (const native of ['http', 'https', 'socks5', 'socks5+tls', 'trojan', 'ss'] as const) {
      expect(coreForProtocol(native)).toBeNull();
    }
    expect(EGRESS_TUNNEL_CORES.xray.license).toBe('MPL-2.0');
    expect(EGRESS_TUNNEL_CORES.hysteria.license).toBe('MIT');
    expect(EGRESS_TUNNEL_CORES.xray.protocols).toEqual(['vless', 'vmess', 'ss2022']);
    expect(EGRESS_TUNNEL_CORES.hysteria.protocols).toEqual(['hysteria2']);
    const serialized = JSON.stringify(EGRESS_TUNNEL_CORES);
    expect(serialized).not.toContain('sing-box');
    expect(serialized).not.toContain('mihomo');
    expect(tunnelBinaryEnvVar('xray')).toBe('SECONDLOOP_EGRESS_TUNNEL_BIN_XRAY');
    expect(tunnelBinaryEnvVar('hysteria')).toBe('SECONDLOOP_EGRESS_TUNNEL_BIN_HYSTERIA');
    expect(resolveTunnelArch('x64', 'linux')).toBe('linux-amd64');
    expect(resolveTunnelArch('arm64', 'linux')).toBe('linux-arm64');
    expect(() => resolveTunnelArch('x64', 'darwin')).toThrow(/SECONDLOOP_EGRESS_TUNNEL_BIN_XRAY/u);
    expect(tunnelDownloadUrl(EGRESS_TUNNEL_CORES.xray, 'linux-amd64')).toContain(
      'https://github.com/XTLS/Xray-core/releases/download/',
    );
  });

  it('builds minimal loopback-only configs with flow and auth', () => {
    const xray = buildXrayConfig(
      {
        protocol: 'vless',
        host: 'v.example.com',
        port: 443,
        credential: {
          extra: { uuid: '11111111-2222-3333-4444-555555555555', flow: 'xtls-rprx-vision', security: 'tls', sni: 'v.example.com' },
        },
      },
      23456,
    );
    const inbounds = xray['inbounds'] as Array<Record<string, unknown>>;
    expect(inbounds[0]).toMatchObject({ listen: '127.0.0.1', port: 23456, protocol: 'socks' });
    const outbounds = xray['outbounds'] as Array<Record<string, unknown>>;
    const settings = outbounds[0]?.['settings'] as {
      vnext: Array<{ users: Array<Record<string, unknown>> }>;
    };
    expect(settings.vnext[0]?.users[0]).toMatchObject({
      id: '11111111-2222-3333-4444-555555555555',
      flow: 'xtls-rprx-vision',
      encryption: 'none',
    });

    const hySecret = 'hy-secret';
    const hysteria = buildHysteriaConfig(
      {
        protocol: 'hysteria2',
        host: 'h.example.com',
        port: 8443,
        credential: { password: hySecret, extra: { sni: 'h.example.com' } },
      },
      45678,
    );
    expect(hysteria).toContain('socks5:\n  listen: 127.0.0.1:45678');
    expect(hysteria).toContain('server: "h.example.com:8443"');
    expect(hysteria).toContain(`auth: ${JSON.stringify(hySecret)}`);
  });
});

describe('sidecar binary acquisition', () => {
  it('refuses to start with unpinned release constants', async () => {
    const dir = await makeTempDir('sl-tunnel-unpinned-');
    const manager = trackManager(
      createEgressTunnelManager({
        binDir: dir,
        env: {},
        arch: 'x64', platform: 'linux',
        startupTimeoutMs: 300,
        healthPollMs: 5,
        restartDelaysMs: [5],
      }),
    );
    const error = await manager
      .ensureTunnel({ protocol: 'vless', host: 'v.example.com', port: 443, credential: { extra: { uuid: 'u' } } })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    const message = (error as Error).message;
    expect(message.startsWith(EGRESS_TUNNEL_NOT_READY_PREFIX)).toBe(true);
    expect(message).toContain('尚未钉死');
    expect(message).toContain('SHA256Sums');
  });

  it('reports a fixed Chinese error when the binary is missing and no downloader is configured', async () => {
    const dir = await makeTempDir('sl-tunnel-missing-');
    const manager = trackManager(
      createEgressTunnelManager({
        binDir: dir,
        env: {},
        arch: 'x64', platform: 'linux',
        cores: { xray: pinnedXray('a'.repeat(64)) },
        startupTimeoutMs: 300,
        healthPollMs: 5,
        restartDelaysMs: [5],
      }),
    );
    await expect(
      manager.ensureTunnel({
        protocol: 'vless',
        host: 'v.example.com',
        port: 443,
        credential: { extra: { uuid: 'u' } },
      }),
    ).rejects.toMatchObject({
      message: `${EGRESS_TUNNEL_NOT_READY_PREFIX}缺少 xray 二进制且未配置下载器`,
    });
  });

  it('rejects a SHA-256 mismatch and deletes the downloaded file', async () => {
    const dir = await makeTempDir('sl-tunnel-sha-');
    const expected = sha256Of('expected-release-archive');
    let downloadCalled = false;
    const manager = trackManager(
      createEgressTunnelManager({
        binDir: dir,
        env: {},
        arch: 'x64', platform: 'linux',
        cores: { xray: pinnedXray(expected) },
        downloadFile: async (_url, destFile) => {
          downloadCalled = true;
          await writeFile(destFile, 'tampered-release-archive');
        },
        startupTimeoutMs: 300,
        healthPollMs: 5,
        restartDelaysMs: [5],
      }),
    );
    const error = await manager
      .ensureTunnel({
        protocol: 'vless',
        host: 'v.example.com',
        port: 443,
        credential: { extra: { uuid: 'u' } },
      })
      .catch((caught: unknown) => caught);
    expect(downloadCalled).toBe(true);
    const message = (error as Error).message;
    expect(message.startsWith(EGRESS_TUNNEL_NOT_READY_PREFIX)).toBe(true);
    expect(message).toContain('SHA256');
    expect(message).toContain('已删除下载文件');
    // The tampered download was removed; nothing executable remains in the version dir.
    const entries = await readdir(path.join(dir, 'xray-v1.0.0-test')).catch(() => []);
    expect(entries.filter((name) => name.endsWith('.download'))).toHaveLength(0);
  });

  // Spawns a POSIX `#!/usr/bin/env node` fake sidecar; the tunnel manager only supports
  // linux cores, so this end-to-end acquisition/spawn case is POSIX-only.
  it.skipIf(process.platform === 'win32')('downloads, verifies SHA-256 and starts a raw binary asset (hysteria)', async () => {
    const dir = await makeTempDir('sl-tunnel-download-');
    const scriptDir = await makeTempDir('sl-tunnel-script-');
    const behaviorDir = await makeTempDir('sl-tunnel-behavior-');
    const pidFile = path.join(behaviorDir, 'pids.txt');
    const counterFile = path.join(behaviorDir, 'starts.txt');
    const script = await writeFakeSidecar(scriptDir, 'hysteria-fake', { pidFile, counterFile });
    const scriptContent = await readFile(script, 'utf8');
    const expected = sha256Of(scriptContent);
    let downloadedUrl = '';
    const manager = trackManager(
      createEgressTunnelManager({
        binDir: dir,
        env: {},
        arch: 'x64', platform: 'linux',
        cores: { hysteria: pinnedHysteria(expected.toUpperCase()) },
        downloadFile: async (url, destFile) => {
          downloadedUrl = url;
          await writeFile(destFile, scriptContent);
        },
        startupTimeoutMs: 2000,
        healthPollMs: 10,
        restartDelaysMs: [10],
        terminateGraceMs: 300,
      }),
    );
    const tunnel = await manager.ensureTunnel({
      nodeId: 'hy-1',
      protocol: 'hysteria2',
      host: 'h.example.com',
      port: 8443,
      credential: { password: 'hy-secret', extra: { sni: 'h.example.com' } },
    });
    expect(downloadedUrl).toContain('github.com/apernet/hysteria/releases/download/');
    expect(tunnel.port).toBeGreaterThan(0);
    await assertSocksEcho(tunnel.port);
  });

  it.skipIf(process.platform === 'win32')('prefers the env-specified binary path over downloading', async () => {
    const dir = await makeTempDir('sl-tunnel-envbin-');
    const behaviorDir = await makeTempDir('sl-tunnel-envbehavior-');
    const pidFile = path.join(behaviorDir, 'pids.txt');
    const counterFile = path.join(behaviorDir, 'starts.txt');
    const fakeBinary = await writeFakeSidecar(dir, 'xray-fake', { pidFile, counterFile });
    let downloaderCalled = false;
    const manager = trackManager(
      createEgressTunnelManager({
        binDir: path.join(dir, 'downloads'),
        env: { [tunnelBinaryEnvVar('xray')]: fakeBinary },
        arch: 'x64', platform: 'linux',
        downloadFile: async () => {
          downloaderCalled = true;
          throw new Error('downloader must not be called');
        },
        startupTimeoutMs: 2000,
        healthPollMs: 10,
        restartDelaysMs: [10],
        terminateGraceMs: 300,
      }),
    );
    const tunnel = await manager.ensureTunnel({
      nodeId: 'vless-1',
      protocol: 'vless',
      host: 'v.example.com',
      port: 443,
      credential: { extra: { uuid: '11111111-2222-3333-4444-555555555555', flow: 'xtls-rprx-vision' } },
    });
    expect(downloaderCalled).toBe(false);
    await assertSocksEcho(tunnel.port);
    // Reuses the same running child for the same node id.
    const again = await manager.ensureTunnel({
      nodeId: 'vless-1',
      protocol: 'vless',
      host: 'v.example.com',
      port: 443,
      credential: { extra: { uuid: '11111111-2222-3333-4444-555555555555' } },
    });
    expect(again.port).toBe(tunnel.port);
    expect((await readFile(pidFile, 'utf8')).trim().split('\n')).toHaveLength(1);
  });
});

// Fake sidecars are POSIX `#!/usr/bin/env node` executables and signal/SIGKILL lifecycle
// semantics are POSIX-only; the tunnel manager itself only declares linux cores.
describe.skipIf(process.platform === 'win32')('sidecar process lifecycle', () => {
  it('restarts a crashed child with backoff and disposes it cleanly', async () => {
    const dir = await makeTempDir('sl-tunnel-lifecycle-');
    const pidFile = path.join(dir, 'pids.txt');
    const counterFile = path.join(dir, 'starts.txt');
    const fakeBinary = await writeFakeSidecar(dir, 'xray-crashy', {
      pidFile,
      counterFile,
      crashAfterReady: 1,
      crashDelayMs: 60,
    });
    const manager = trackManager(
      createEgressTunnelManager({
        binDir: dir,
        env: { [tunnelBinaryEnvVar('xray')]: fakeBinary },
        arch: 'x64', platform: 'linux',
        restartDelaysMs: [10, 20, 40],
        startupTimeoutMs: 1500,
        healthPollMs: 5,
        terminateGraceMs: 200,
      }),
    );
    const request = {
      nodeId: 'vless-crash',
      protocol: 'vless' as const,
      host: 'v.example.com',
      port: 443,
      credential: { extra: { uuid: 'u' } },
    };
    const first = await manager.ensureTunnel(request);
    expect(first.port).toBeGreaterThan(0);

    // Wait for the intentional crash + restart attempt to bring the child back.
    await waitFor(async () => {
      const starts = Number(await readFile(counterFile, 'utf8').catch(() => '0'));
      if (starts < 2) return false;
      const current = await manager.ensureTunnel(request).then(
        (value) => value.port > 0,
        () => false,
      );
      return current;
    });
    const second = await manager.ensureTunnel(request);
    expect(second.port).toBeGreaterThan(0);
    await assertSocksEcho(second.port);

    const pidsBeforeDispose = (await readFile(pidFile, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => Number(line))
      .filter((pid) => Number.isInteger(pid) && pid > 0);
    expect(pidsBeforeDispose.length).toBeGreaterThanOrEqual(2);

    await manager.dispose();
    // dispose is idempotent.
    await manager.dispose();
    await waitFor(() => pidsBeforeDispose.every((pid) => !isPidAlive(pid)));
    for (const pid of pidsBeforeDispose) expect(isPidAlive(pid)).toBe(false);
    await expect(manager.ensureTunnel(request)).rejects.toMatchObject({
      message: `${EGRESS_TUNNEL_NOT_READY_PREFIX}管理器已关闭`,
    });
  });

  it('escalates to SIGKILL when the child ignores SIGTERM', async () => {
    const dir = await makeTempDir('sl-tunnel-sigterm-');
    const pidFile = path.join(dir, 'pids.txt');
    const counterFile = path.join(dir, 'starts.txt');
    const fakeBinary = await writeFakeSidecar(dir, 'xray-stubborn', {
      pidFile,
      counterFile,
      ignoreSigterm: true,
    });
    const manager = trackManager(
      createEgressTunnelManager({
        binDir: dir,
        env: { [tunnelBinaryEnvVar('hysteria')]: fakeBinary },
        arch: 'x64', platform: 'linux',
        startupTimeoutMs: 1500,
        healthPollMs: 5,
        restartDelaysMs: [10],
        terminateGraceMs: 120,
      }),
    );
    const tunnel = await manager.ensureTunnel({
      nodeId: 'hy-stubborn',
      protocol: 'hysteria2',
      host: 'h.example.com',
      port: 8443,
      credential: { password: 'hy-secret' },
    });
    expect(tunnel.port).toBeGreaterThan(0);
    const pids = (await readFile(pidFile, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => Number(line));
    expect(pids).toHaveLength(1);
    expect(isPidAlive(pids[0] ?? 0)).toBe(true);

    const startedAt = Date.now();
    await manager.dispose();
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(100);
    await waitFor(() => pids.every((pid) => !isPidAlive(pid)));
    expect(isPidAlive(pids[0] ?? 0)).toBe(false);
  });

  it('stops restarting after 3 crashes with a fixed Chinese error', async () => {
    const dir = await makeTempDir('sl-tunnel-cap-');
    const pidFile = path.join(dir, 'pids.txt');
    const counterFile = path.join(dir, 'starts.txt');
    const fakeBinary = await writeFakeSidecar(dir, 'xray-always-crash', {
      pidFile,
      counterFile,
      crashBeforeListen: 99,
    });
    const manager = trackManager(
      createEgressTunnelManager({
        binDir: dir,
        env: { [tunnelBinaryEnvVar('xray')]: fakeBinary },
        arch: 'x64', platform: 'linux',
        restartDelaysMs: [5, 5, 5],
        startupTimeoutMs: 300,
        healthPollMs: 5,
        terminateGraceMs: 100,
      }),
    );
    const error = await manager
      .ensureTunnel({
        nodeId: 'vless-crashloop',
        protocol: 'vless',
        host: 'v.example.com',
        port: 443,
        credential: { extra: { uuid: 'u' } },
      })
      .catch((caught: unknown) => caught);
    const message = (error as Error).message;
    expect(message.startsWith(EGRESS_TUNNEL_NOT_READY_PREFIX)).toBe(true);
    expect(message).toContain('已停止重启');
    // Initial attempt + 3 restarts = 4 spawns.
    expect(Number(await readFile(counterFile, 'utf8'))).toBe(4);
    // A later ensureTunnel replays the fixed failure instead of spawning a 5th time.
    await expect(
      manager.ensureTunnel({
        nodeId: 'vless-crashloop',
        protocol: 'vless',
        host: 'v.example.com',
        port: 443,
        credential: { extra: { uuid: 'u' } },
      }),
    ).rejects.toMatchObject({ message });
    expect(Number(await readFile(counterFile, 'utf8'))).toBe(4);
  });
});

describe('dialer sidecar integration', () => {
  function vlessNode(): DialerNodeConfig {
    return {
      protocol: 'vless',
      host: 'v.example.com',
      port: 443,
      credential: {
        username: 'ignored-user',
        password: 'super-secret',
        extra: { uuid: '11111111-2222-3333-4444-555555555555', flow: 'xtls-rprx-vision' },
      },
    };
  }

  it.skipIf(process.platform === 'win32')('dials a vless node through the local sidecar SOCKS5 inbound', async () => {
    const dir = await makeTempDir('sl-tunnel-dialer-');
    const pidFile = path.join(dir, 'pids.txt');
    const counterFile = path.join(dir, 'starts.txt');
    const fakeBinary = await writeFakeSidecar(dir, 'xray-fake', { pidFile, counterFile });
    const manager = trackManager(
      createEgressTunnelManager({
        binDir: dir,
        env: { [tunnelBinaryEnvVar('xray')]: fakeBinary },
        arch: 'x64', platform: 'linux',
        startupTimeoutMs: 1500,
        healthPollMs: 5,
        restartDelaysMs: [10],
        terminateGraceMs: 200,
      }),
    );
    const dialer = createSelfhostEgressDialer({
      resolveNode: async (id) => (id === 'vless-node' ? vlessNode() : null),
      tunnelManager: manager,
      defaultTimeoutMs: 2000,
    });
    const result = await dialer.dial({
      sessionId: 's-1',
      selection: { kind: 'node', targetId: 'vless-node', ruleId: null, source: 'global_default' },
      host: 'example.test',
      port: 443,
      remoteDns: true,
      signal: new AbortController().signal,
    });
    const socket = result.socket;
    openSockets.add(socket);
    socket.on('error', () => {});
    socket.write('ping');
    expect(await readExactly(socket, 4)).toBe('ping');
    socket.destroy();
  });

  it('fails closed with the Chinese prefix when the sidecar is unavailable', async () => {
    const dir = await makeTempDir('sl-tunnel-dialer-missing-');
    const manager = trackManager(
      createEgressTunnelManager({
        binDir: dir,
        env: {},
        arch: 'x64', platform: 'linux',
        cores: { xray: pinnedXray('b'.repeat(64)) },
        startupTimeoutMs: 300,
        healthPollMs: 5,
        restartDelaysMs: [5],
      }),
    );
    const dialer = createSelfhostEgressDialer({
      resolveNode: async () => vlessNode(),
      tunnelManager: manager,
    });
    const error = await dialer
      .dial({
        sessionId: 's-1',
        selection: { kind: 'node', targetId: 'vless-node', ruleId: null, source: 'global_default' },
        host: 'example.test',
        port: 443,
        remoteDns: true,
        signal: new AbortController().signal,
      })
      .catch((caught: unknown) => caught);
    const message = (error as Error).message;
    expect(message).toBe(
      `${EGRESS_TUNNEL_NOT_READY_PREFIX}缺少 xray 二进制且未配置下载器`,
    );
    const secret = vlessNode().credential?.password ?? '';
    expect(secret).not.toBe('');
    expect(message).not.toContain(secret);
    expect(message).not.toContain('ignored-user');

    const probe = await dialer.testNode({
      nodeId: 'vless-node',
      protocol: 'vless',
      host: 'v.example.com',
      port: 443,
      credential: vlessNode().credential ?? undefined,
      remoteDns: true,
      probeUrl: 'https://www.gstatic.com/generate_204',
    });
    expect(probe.ok).toBe(false);
    expect(probe.stage).toBe('error');
    expect(probe.message).toBe(`${EGRESS_TUNNEL_NOT_READY_PREFIX}缺少 xray 二进制且未配置下载器`);
  });
});

describe('sidecar supply chain + process hardening', () => {
  function tarHeader(
    name: string,
    size: number,
    typeflag: string,
    linkname = '',
  ): Buffer {
    const header = Buffer.alloc(512, 0);
    header.write(name, 0, Math.min(Buffer.byteLength(name), 100), 'utf8');
    header.write('0000644\0', 100, 8, 'latin1');
    header.write('0000000\0', 108, 8, 'latin1');
    header.write('0000000\0', 116, 8, 'latin1');
    header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'latin1');
    header.write('00000000000\0', 136, 12, 'latin1');
    header.write('        ', 148, 8, 'latin1');
    header.write(typeflag, 156, 1, 'latin1');
    header.write(linkname, 157, Math.min(Buffer.byteLength(linkname), 100), 'utf8');
    header.write('ustar\0', 257, 6, 'latin1');
    header.write('00', 263, 2, 'latin1');
    let sum = 0;
    for (let index = 0; index < 512; index += 1) sum += header[index] ?? 0;
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'latin1');
    return header;
  }

  function buildTarGz(
    entries: Array<{ name: string; content?: string; type?: string; linkname?: string }>,
  ): Buffer {
    const parts: Buffer[] = [];
    for (const entry of entries) {
      const content = Buffer.from(entry.content ?? '', 'utf8');
      const type = entry.type ?? '0';
      parts.push(tarHeader(entry.name, type === '0' ? content.length : 0, type, entry.linkname ?? ''));
      if (type === '0' && content.length > 0) {
        parts.push(content);
        const pad = (512 - (content.length % 512)) % 512;
        if (pad > 0) parts.push(Buffer.alloc(pad, 0));
      }
    }
    parts.push(Buffer.alloc(1024, 0));
    return gzipSync(Buffer.concat(parts));
  }

  it('rejects zip-slip / absolute archive entries by path validation', () => {
    expect(() => assertSafeArchiveEntries(['../evil', 'ok'])).toThrow(/路径穿越/u);
    expect(() => assertSafeArchiveEntries(['/etc/passwd'])).toThrow(/绝对路径/u);
    expect(() => assertSafeArchiveEntries(['a/../../b'])).toThrow(/路径穿越/u);
    expect(() => assertSafeArchiveEntries(['ok', './bin/xray'])).not.toThrow();
  });

  // Real extraction delegates to system `tar`/`unzip` and expects POSIX archive symlink
  // semantics; exercise it only where the linux sidecar path is supported.
  it.skipIf(process.platform === 'win32')('rejects zip-slip / absolute archive entries before extraction', async () => {
    const dir = await makeTempDir('sl-tar-slip-');
    const destDir = path.join(dir, 'dest');
    await mkdir(destDir, { recursive: true });
    const archivePath = path.join(dir, 'bad.tar.gz');
    await writeFile(archivePath, buildTarGz([{ name: '../evil.txt', content: 'x' }]));
    const core: EgressTunnelCoreRelease = {
      ...EGRESS_TUNNEL_CORES.xray,
      archive: 'tar.gz',
    };
    await expect(
      defaultExtractTunnelArchive({ archivePath, destDir, core }),
    ).rejects.toThrow(/路径穿越/u);
    await expect(lstat(path.join(dir, 'evil.txt'))).rejects.toThrow();
  });

  it.skipIf(process.platform === 'win32')('rejects a symlink extracted in place of the sidecar binary', async () => {
    const dir = await makeTempDir('sl-tar-link-');
    const destDir = path.join(dir, 'dest');
    await mkdir(destDir, { recursive: true });
    const archivePath = path.join(dir, 'symlink.tar.gz');
    await writeFile(
      archivePath,
      buildTarGz([{ name: 'xray', type: '2', linkname: '../../etc/passwd' }]),
    );
    const core: EgressTunnelCoreRelease = {
      ...EGRESS_TUNNEL_CORES.xray,
      archive: 'tar.gz',
    };
    await expect(
      defaultExtractTunnelArchive({ archivePath, destDir, core }),
    ).rejects.toThrow(/不是普通文件/u);
  });

  it('downloads only over HTTPS, rejects downgrade redirects, size overflow and timeout', async () => {
    const dir = await makeTempDir('sl-download-');
    const dest = path.join(dir, 'asset.download');
    const notCalled = (async () => {
      throw new Error('fetch must not be called');
    }) as unknown as typeof fetch;
    await expect(
      createTunnelDownloader(notCalled)('http://github.com/x', dest),
    ).rejects.toThrow(/HTTPS/u);

    const downgrade = (async () =>
      ({
        ok: true,
        status: 200,
        url: 'http://mirror.example/x.zip',
        headers: new Headers(),
        body: null,
      }) as unknown as Response) as unknown as typeof fetch;
    await expect(
      createTunnelDownloader(downgrade)('https://github.com/x', dest),
    ).rejects.toThrow(/HTTPS/u);

    const httpRedirect = (async () =>
      ({
        ok: false,
        status: 302,
        url: 'https://github.com/x',
        headers: new Headers({ location: 'http://mirror.example/x.zip' }),
        body: null,
      }) as unknown as Response) as unknown as typeof fetch;
    await expect(
      createTunnelDownloader(httpRedirect)('https://github.com/x', dest),
    ).rejects.toThrow(/HTTPS/u);

    const huge = (async () =>
      ({
        ok: true,
        status: 200,
        url: 'https://github.com/x',
        headers: new Headers(),
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(64));
            controller.close();
          },
        }),
      }) as unknown as Response) as unknown as typeof fetch;
    await expect(
      createTunnelDownloader(huge, { maxBytes: 16 })('https://github.com/x', dest),
    ).rejects.toThrow(/大小上限/u);

    const hanging = ((_url: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      })) as unknown as typeof fetch;
    await expect(
      createTunnelDownloader(hanging, { timeoutMs: 40 })('https://github.com/x', dest),
    ).rejects.toThrow();
  });

  it.skipIf(process.platform === 'win32')('passes only a minimal whitelisted env to the sidecar child', async () => {
    const dir = await makeTempDir('sl-tunnel-env-');
    const pidFile = path.join(dir, 'pids.txt');
    const counterFile = path.join(dir, 'starts.txt');
    const envFile = path.join(dir, 'envkeys.txt');
    const fakeBinary = await writeFakeSidecar(dir, 'xray-env', {
      pidFile,
      counterFile,
      envFile,
    });
    const previous = process.env.SECONDLOOP_TEST_ROOT_SECRET;
    process.env.SECONDLOOP_TEST_ROOT_SECRET = 'must-not-leak';
    try {
      const manager = trackManager(
        createEgressTunnelManager({
          binDir: dir,
          env: { [tunnelBinaryEnvVar('xray')]: fakeBinary },
          arch: 'x64',
          platform: 'linux',
          startupTimeoutMs: 1500,
          healthPollMs: 5,
          restartDelaysMs: [10],
          terminateGraceMs: 200,
        }),
      );
      const tunnel = await manager.ensureTunnel({
        nodeId: 'env-check',
        protocol: 'vless',
        host: 'v.example.com',
        port: 443,
        credential: { extra: { uuid: 'u' } },
      });
      expect(tunnel.port).toBeGreaterThan(0);
      const keys = (await readFile(envFile, 'utf8')).split('\n').filter((key) => key !== '');
      expect(keys.some((key) => key.startsWith('SECONDLOOP_'))).toBe(false);
      expect(keys).toContain('PATH');
      expect(keys).toContain('HOME');
      expect(keys).toContain('TMPDIR');
    } finally {
      if (previous === undefined) delete process.env.SECONDLOOP_TEST_ROOT_SECRET;
      else process.env.SECONDLOOP_TEST_ROOT_SECRET = previous;
    }
  });

  it.skipIf(process.platform === 'win32')('keeps temp configs under <binRoot>/.tmp and sweeps leftovers at startup', async () => {
    const dir = await makeTempDir('sl-tunnel-tmp-');
    const pidFile = path.join(dir, 'pids.txt');
    const counterFile = path.join(dir, 'starts.txt');
    const fakeBinary = await writeFakeSidecar(dir, 'xray-tmp', { pidFile, counterFile });
    const tmpRoot = path.join(dir, '.tmp');
    const orphan = path.join(tmpRoot, 'egress-tunnel-orphan');
    await mkdir(orphan, { recursive: true });
    const manager = trackManager(
      createEgressTunnelManager({
        binDir: dir,
        env: { [tunnelBinaryEnvVar('xray')]: fakeBinary },
        arch: 'x64',
        platform: 'linux',
        startupTimeoutMs: 1500,
        healthPollMs: 5,
        restartDelaysMs: [10],
        terminateGraceMs: 200,
      }),
    );
    const tunnel = await manager.ensureTunnel({
      nodeId: 'tmp-check',
      protocol: 'vless',
      host: 'v.example.com',
      port: 443,
      credential: { extra: { uuid: 'u' } },
    });
    expect(tunnel.port).toBeGreaterThan(0);
    await expect(lstat(orphan)).rejects.toThrow();
    const info = await lstat(tmpRoot);
    expect(info.mode & 0o777).toBe(0o700);
  });

  it.skipIf(process.platform === 'win32')('counts a child that crashes right after readiness toward the restart cap', async () => {
    const dir = await makeTempDir('sl-tunnel-stability-');
    const pidFile = path.join(dir, 'pids.txt');
    const counterFile = path.join(dir, 'starts.txt');
    const fakeBinary = await writeFakeSidecar(dir, 'xray-flappy', {
      pidFile,
      counterFile,
      crashAfterReady: 5,
      crashDelayMs: 20,
    });
    const manager = trackManager(
      createEgressTunnelManager({
        binDir: dir,
        env: { [tunnelBinaryEnvVar('xray')]: fakeBinary },
        arch: 'x64',
        platform: 'linux',
        restartDelaysMs: [5, 5],
        maxRestarts: 2,
        startupTimeoutMs: 800,
        healthPollMs: 5,
        terminateGraceMs: 100,
        stabilityResetMs: 500,
      }),
    );
    const request = {
      nodeId: 'flappy',
      protocol: 'vless' as const,
      host: 'v.example.com',
      port: 443,
      credential: { extra: { uuid: 'u' } },
    };
    const first = await manager.ensureTunnel(request);
    expect(first.port).toBeGreaterThan(0);
    await waitFor(async () => {
      return await manager.ensureTunnel(request).then(
        () => false,
        (error: unknown) => /已停止重启/u.test((error as Error).message),
      );
    }, 5000);
    expect(Number(await readFile(counterFile, 'utf8'))).toBe(3);
  });

  it('ignores extra.allowInsecure unless the operator explicitly opts in', () => {
    const xrayRequest = {
      protocol: 'vless' as const,
      host: 'v.example.com',
      port: 443,
      credential: {
        extra: { uuid: 'u', security: 'tls', allowInsecure: 'true', sni: 'v.example.com' },
      },
    };
    const defaultXray = buildXrayConfig(xrayRequest, 1234);
    const defaultTls = (defaultXray['outbounds'] as Array<Record<string, unknown>>)[0]?.[
      'streamSettings'
    ] as { tlsSettings?: { allowInsecure?: boolean } };
    expect(defaultTls.tlsSettings?.allowInsecure).toBe(false);
    const optedXray = buildXrayConfig(xrayRequest, 1234, { allowInsecureTls: true });
    const optedTls = (optedXray['outbounds'] as Array<Record<string, unknown>>)[0]?.[
      'streamSettings'
    ] as { tlsSettings?: { allowInsecure?: boolean } };
    expect(optedTls.tlsSettings?.allowInsecure).toBe(true);

    const hysteriaRequest = {
      protocol: 'hysteria2' as const,
      host: 'h.example.com',
      port: 8443,
      credential: { password: 'p', extra: { allowInsecure: 'true', sni: 'h.example.com' } },
    };
    expect(buildHysteriaConfig(hysteriaRequest, 1234)).not.toContain('insecure: true');
    expect(buildHysteriaConfig(hysteriaRequest, 1234, { allowInsecureTls: true })).toContain(
      'insecure: true',
    );
  });
});
