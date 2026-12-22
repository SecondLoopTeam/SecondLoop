/**
 * Optional external non-GPL tunnel sidecar manager (Issue #57 M3b-2, Technical Spec §1.3).
 *
 * The four sidecar-only protocols are served by two upstream cores:
 *
 * - `vless` (including `flow=xtls-rprx-vision`), `vmess`, `ss2022` → **Xray-core** (MPL-2.0);
 * - `hysteria2` → **hysteria** (MIT).
 *
 * `sing-box` / `mihomo` (GPL-3.0) are forbidden: this module never references them, and the
 * binaries are never bundled in the repo or the image — they are resolved at first use from an
 * operator-supplied path or downloaded from the official release into
 * `<storage>/egress-tunnels/<name>-<version>/` after a pinned SHA-256 check.
 *
 * Process model:
 *
 * - one child process per "node that needs a sidecar", listening only on `127.0.0.1:<ephemeral>`
 *   as a SOCKS5 inbound;
 * - the minimal config necessarily contains the node's credential, so it is written to a
 *   `0700` temp directory as a `0600` file and deleted the moment the child exits (or a start
 *   attempt fails);
 * - health = TCP connect to the local SOCKS port;
 * - unexpected exit restarts with 1s / 2s / 4s backoff, at most 3 restarts;
 * - `dispose()` sends `SIGTERM`, waits 2s, then `SIGKILL`.
 *
 * No config content, credential, or upstream URL body is ever logged or placed in an error
 * message. Every unavailable path throws {@link EgressTunnelUnavailableError} whose message is
 * `外置隧道核心未就绪：<reason>` so the dialer can fail closed with the fixed Chinese prefix and
 * never fall back to a direct dial.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createWriteStream } from 'node:fs';
import {
  access,
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { ProxyNodeCredential, ProxyProtocol } from '@secondloop/core';

/** Fixed Chinese prefix the dialer surfaces for any sidecar unavailability. */
export const EGRESS_TUNNEL_NOT_READY_PREFIX = '外置隧道核心未就绪：';

export type EgressTunnelCoreName = 'xray' | 'hysteria';

export type EgressTunnelArch = 'linux-amd64' | 'linux-arm64';

/** One upstream core's pinned release descriptor. */
export interface EgressTunnelCoreRelease {
  name: EgressTunnelCoreName;
  /** Upstream GitHub repository (official release source). */
  project: string;
  license: 'MPL-2.0' | 'MIT';
  protocols: readonly ProxyProtocol[];
  /** Pinned release version used in the download URL and `<name>-<version>` directory. */
  version: string;
  /** Official release asset filename per architecture. */
  asset: Record<EgressTunnelArch, string>;
  /** Expected SHA-256 of the downloaded release asset, per architecture. */
  sha256: Record<EgressTunnelArch, string>;
  /** Executable name on disk (and inside the archive). */
  binary: string;
  /** How the release asset is packaged: Xray ships zips, hysteria ships raw binaries. */
  archive: 'zip' | 'tar.gz' | 'binary';
  /** Official release URL template with `{version}` and `{asset}` placeholders. */
  downloadUrlTemplate: string;
}

/**
 * Pinned sidecar core table — the single place version + SHA-256 live.
 *
 * **实现时需核对官方 SHA256Sums 后钉死**：以下 `version` / `sha256` 是未钉死占位值
 * (`UNPINNED`)。上线前必须核对 Xray-core 与 hysteria 官方 release 的 SHA256Sums，把对应
 * `linux-amd64` / `linux-arm64` 的版本号与 64 位十六进制 SHA-256 填入本表；未钉死时下载路径
 * 会以固定中文错误拒绝启动，绝不会跳过校验。
 */
export const EGRESS_TUNNEL_CORES: Record<EgressTunnelCoreName, EgressTunnelCoreRelease> = {
  xray: {
    name: 'xray',
    project: 'XTLS/Xray-core',
    license: 'MPL-2.0',
    protocols: ['vless', 'vmess', 'ss2022'],
    version: 'UNPINNED',
    asset: {
      'linux-amd64': 'Xray-linux-64.zip',
      'linux-arm64': 'Xray-linux-arm64-v8a.zip',
    },
    sha256: {
      'linux-amd64': 'UNPINNED',
      'linux-arm64': 'UNPINNED',
    },
    binary: 'xray',
    archive: 'zip',
    downloadUrlTemplate:
      'https://github.com/XTLS/Xray-core/releases/download/{version}/{asset}',
  },
  hysteria: {
    name: 'hysteria',
    project: 'apernet/hysteria',
    license: 'MIT',
    protocols: ['hysteria2'],
    version: 'UNPINNED',
    asset: {
      'linux-amd64': 'hysteria-linux-amd64',
      'linux-arm64': 'hysteria-linux-arm64',
    },
    sha256: {
      'linux-amd64': 'UNPINNED',
      'linux-arm64': 'UNPINNED',
    },
    binary: 'hysteria',
    archive: 'binary',
    downloadUrlTemplate:
      'https://github.com/apernet/hysteria/releases/download/app%2F{version}/{asset}',
  },
};

/** The dialer-facing request describing one node that needs a sidecar. */
export interface EgressTunnelRequest {
  /** Stable node id (used to reuse one child per node). */
  nodeId?: string;
  protocol: ProxyProtocol;
  host: string;
  port: number;
  /** Decrypted node credential, in memory only; never logged. */
  credential: ProxyNodeCredential | null;
}

/** The seam `egress-dialer.ts` consumes. */
export interface EgressSidecarTunnelManager {
  /** Ensure a local SOCKS5 inbound is ready for this node; resolves with its loopback port. */
  ensureTunnel(request: EgressTunnelRequest): Promise<{ port: number }>;
  /** Stop every child (SIGTERM → 2s → SIGKILL) and delete temp config dirs. */
  dispose(): Promise<void>;
}

export type EgressTunnelManager = EgressSidecarTunnelManager;

/** Operator-facing sidecar unavailability error; message always starts with the fixed prefix. */
export class EgressTunnelUnavailableError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(`${EGRESS_TUNNEL_NOT_READY_PREFIX}${reason}`);
    this.name = 'EgressTunnelUnavailableError';
    this.reason = reason;
  }
}

export type TunnelArchiveExtractor = (params: {
  archivePath: string;
  destDir: string;
  core: EgressTunnelCoreRelease;
}) => Promise<void>;

export interface EgressTunnelManagerOptions {
  /** Storage root; binaries live under `<storageDir>/egress-tunnels/<name>-<version>/`. */
  storageDir?: string;
  /** Test seam overriding the binary root (defaults to `<storageDir>/egress-tunnels`). */
  binDir?: string;
  /** Environment map (defaults to `process.env`); reads `SECONDLOOP_EGRESS_TUNNEL_BIN_*`. */
  env?: Record<string, string | undefined>;
  /** CPU architecture override (`x64` / `arm64` / `linux-amd64` / `linux-arm64`). */
  arch?: string;
  /** Platform override for tests (defaults to `process.platform`). */
  platform?: NodeJS.Platform;
  /**
   * Explicit operator opt-in for a node's `extra.allowInsecure === 'true'`. Defaults to false:
   * a pasted share link must never silently disable TLS certificate verification.
   */
  allowInsecureTls?: boolean;
  /** How long a child must stay healthy before its restart counter is reset (default 30s). */
  stabilityResetMs?: number;
  /** Test seam overriding one or more release descriptors (e.g. a pinned fake SHA-256). */
  cores?: Partial<Record<EgressTunnelCoreName, EgressTunnelCoreRelease>>;
  /** Test seam for the default downloader (never used in tests by default). */
  fetchImpl?: typeof fetch;
  /** Injected downloader `(url, destFile) => Promise<void>`; absent means no download. */
  downloadFile?: (url: string, destFile: string) => Promise<void>;
  /** Injected archive extractor (defaults to system `unzip` / `tar`, or rename for raw binary). */
  extractArchive?: TunnelArchiveExtractor;
  /** Warning sink. Never receives config content or credentials. */
  warn?: (message: string) => void;
  /** Crash restart backoff delays in ms (default `[1000, 2000, 4000]`). */
  restartDelaysMs?: readonly number[];
  /** Maximum crash restarts before the instance is failed (default 3). */
  maxRestarts?: number;
  /** How long to wait for the local SOCKS port after spawn (default 5000ms). */
  startupTimeoutMs?: number;
  /** Health probe poll interval (default 50ms). */
  healthPollMs?: number;
  /** SIGTERM → SIGKILL grace during `dispose()` (default 2000ms). */
  terminateGraceMs?: number;
}

/** Map a sidecar-only protocol to its upstream core; native protocols return null. */
export function coreForProtocol(protocol: ProxyProtocol): EgressTunnelCoreName | null {
  switch (protocol) {
    case 'vless':
    case 'vmess':
    case 'ss2022':
      return 'xray';
    case 'hysteria2':
      return 'hysteria';
    default:
      return null;
  }
}

/** Environment variable that overrides a core's binary path. */
export function tunnelBinaryEnvVar(coreName: EgressTunnelCoreName): string {
  return `SECONDLOOP_EGRESS_TUNNEL_BIN_${coreName.toUpperCase()}`;
}

/**
 * Resolve the pinned architecture key (`linux-amd64` / `linux-arm64`).
 *
 * Automatic sidecar download is Linux-only: on macOS/Windows the release assets in the table
 * do not apply, so fail loudly with the env override hint instead of fetching a Linux binary.
 */
export function resolveTunnelArch(
  input: string | undefined,
  platform: NodeJS.Platform = process.platform,
): EgressTunnelArch {
  if (platform !== 'linux') {
    throw new EgressTunnelUnavailableError(
      `当前平台（${platform}）不支持自动下载外置隧道核心，请使用 SECONDLOOP_EGRESS_TUNNEL_BIN_XRAY / SECONDLOOP_EGRESS_TUNNEL_BIN_HYSTERIA 指向可执行文件`,
    );
  }
  const arch = (input ?? process.arch).toLowerCase();
  if (arch === 'linux-amd64' || arch === 'x64' || arch === 'amd64' || arch === 'x86_64') {
    return 'linux-amd64';
  }
  if (arch === 'linux-arm64' || arch === 'arm64' || arch === 'aarch64') {
    return 'linux-arm64';
  }
  throw new EgressTunnelUnavailableError(`不支持的 CPU 架构：${arch}`);
}

/** Official release URL for one core/arch (only meaningful once the release is pinned). */
export function tunnelDownloadUrl(core: EgressTunnelCoreRelease, arch: EgressTunnelArch): string {
  return core.downloadUrlTemplate
    .split('{version}')
    .join(core.version)
    .split('{asset}')
    .join(core.asset[arch]);
}

function isPinnedSha256(value: string): boolean {
  return /^[0-9a-f]{64}$/iu.test(value);
}

function isPinnedVersion(core: EgressTunnelCoreRelease): boolean {
  const version = core.version.trim();
  return version !== '' && !/unpinned/iu.test(version);
}

/** Minimal child-process environment: never spread `process.env`, which holds control-plane keys. */
function minimalChildEnv(homeDir: string): Record<string, string> {
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: homeDir,
    TMPDIR: homeDir,
  };
}

// ---------------------------------------------------------------------------
// Minimal sidecar config builders. The returned strings contain the node's credential, so
// callers must never log them.
// ---------------------------------------------------------------------------

/** `vless` / `vmess` / `ss2022` Xray-core config with a loopback-only SOCKS5 inbound. */
export function buildXrayConfig(
  request: EgressTunnelRequest,
  socksPort: number,
  configOptions: { allowInsecureTls?: boolean } = {},
): Record<string, unknown> {
  const extra = request.credential?.extra ?? {};
  const network = extra.network ?? extra.type ?? 'tcp';
  const streamSettings: Record<string, unknown> = { network };

  const securityRaw = extra.security;
  const useTls =
    securityRaw === 'tls' || securityRaw === 'reality'
      ? true
      : securityRaw === 'none'
        ? false
        : extra.tls === 'true' || extra.sni !== undefined;
  if (useTls) {
    streamSettings.security = 'tls';
    streamSettings.tlsSettings = {
      serverName: extra.sni ?? extra.serverName ?? extra.host ?? request.host,
      allowInsecure: configOptions.allowInsecureTls === true && extra.allowInsecure === 'true',
    };
  } else {
    streamSettings.security = 'none';
  }
  if (network === 'ws') {
    streamSettings.wsSettings = {
      path: extra.path ?? '/',
      ...(extra.host === undefined ? {} : { headers: { Host: extra.host } }),
    };
  } else if (network === 'grpc') {
    streamSettings.grpcSettings = { serviceName: extra.serviceName ?? extra.path ?? '' };
  }

  const uuid = extra.uuid ?? request.credential?.username ?? request.credential?.password ?? '';
  let outbound: Record<string, unknown>;
  if (request.protocol === 'vless') {
    const user: Record<string, unknown> = {
      id: uuid,
      encryption: extra.encryption ?? 'none',
    };
    if (extra.flow !== undefined && extra.flow !== '') user.flow = extra.flow;
    outbound = {
      protocol: 'vless',
      settings: {
        vnext: [{ address: request.host, port: request.port, users: [user] }],
      },
      streamSettings,
    };
  } else if (request.protocol === 'vmess') {
    const alterIdRaw = Number.parseInt(extra.alterId ?? '0', 10);
    outbound = {
      protocol: 'vmess',
      settings: {
        vnext: [
          {
            address: request.host,
            port: request.port,
            users: [
              {
                id: uuid,
                alterId: Number.isFinite(alterIdRaw) ? alterIdRaw : 0,
                security: extra.vmessSecurity ?? extra.cipher ?? 'auto',
              },
            ],
          },
        ],
      },
      streamSettings,
    };
  } else {
    outbound = {
      protocol: 'shadowsocks',
      settings: {
        servers: [
          {
            address: request.host,
            port: request.port,
            method: extra.method ?? extra.cipher ?? '2022-blake3-aes-128-gcm',
            password: request.credential?.password ?? '',
          },
        ],
      },
      streamSettings,
    };
  }

  return {
    log: { loglevel: 'warning' },
    inbounds: [
      {
        tag: 'socks-in',
        listen: '127.0.0.1',
        port: socksPort,
        protocol: 'socks',
        settings: { auth: 'noauth', udp: false },
      },
    ],
    outbounds: [outbound],
  };
}

/** `hysteria2` client config (YAML) with a loopback-only SOCKS5 listener. */
export function buildHysteriaConfig(
  request: EgressTunnelRequest,
  socksPort: number,
  configOptions: { allowInsecureTls?: boolean } = {},
): string {
  const extra = request.credential?.extra ?? {};
  const sni = extra.sni ?? extra.serverName ?? request.host;
  const auth = request.credential?.password ?? request.credential?.username ?? '';
  const lines = [
    `server: ${JSON.stringify(`${request.host}:${String(request.port)}`)}`,
    `auth: ${JSON.stringify(auth)}`,
    'tls:',
    `  sni: ${JSON.stringify(sni)}`,
    ...(configOptions.allowInsecureTls === true && extra.allowInsecure === 'true'
      ? ['  insecure: true']
      : []),
    'socks5:',
    `  listen: 127.0.0.1:${String(socksPort)}`,
  ];
  return `${lines.join('\n')}\n`;
}

// ---------------------------------------------------------------------------
// Binary acquisition: env override → verified download from official release.
// ---------------------------------------------------------------------------

/** Default download limits (timeout + streaming size cap). */
export const TUNNEL_DOWNLOAD_TIMEOUT_MS = 60_000;
export const TUNNEL_DOWNLOAD_MAX_BYTES = 150 * 1024 * 1024;

/**
 * Default downloader built on `fetch`; inject `downloadFile` in tests to avoid the network.
 *
 * Supply-chain hardening: the initial URL and the final (post-redirect) `response.url` must both
 * be `https://`, the whole request is bounded by a hard 60s timeout, and the body is streamed
 * with a 150 MiB cap instead of being buffered via `arrayBuffer()`.
 */
export function createTunnelDownloader(
  fetchImpl: typeof fetch = globalThis.fetch,
  limits: { timeoutMs?: number; maxBytes?: number } = {},
): (url: string, destFile: string) => Promise<void> {
  const timeoutMs = limits.timeoutMs ?? TUNNEL_DOWNLOAD_TIMEOUT_MS;
  const maxBytes = limits.maxBytes ?? TUNNEL_DOWNLOAD_MAX_BYTES;
  const redirectStatuses = new Set([301, 302, 303, 307, 308]);
  return async (url, destFile) => {
    let current = url;
    const signal = AbortSignal.timeout(timeoutMs);
    for (let hop = 0; hop <= 5; hop += 1) {
      if (!current.startsWith('https://')) {
        throw new Error('下载地址必须为 HTTPS');
      }
      const response = await fetchImpl(current, { redirect: 'manual', signal });
      if (redirectStatuses.has(response.status)) {
        // Validate every redirect hop itself, so an intermediate HTTP hop is never followed.
        const location = response.headers.get('location');
        if (location === null || location === '') {
          throw new Error('下载重定向缺少 Location，已拒绝');
        }
        let next: string;
        try {
          next = new URL(location, current).toString();
        } catch {
          throw new Error('下载重定向地址无效，已拒绝');
        }
        if (!next.startsWith('https://')) {
          throw new Error('下载重定向到了非 HTTPS 地址，已拒绝');
        }
        current = next;
        continue;
      }
      if (!response.ok) {
        throw new Error(`下载失败（HTTP ${String(response.status)}）`);
      }
      if (!response.url.startsWith('https://')) {
        throw new Error('下载重定向到了非 HTTPS 地址，已拒绝');
      }
      const lengthHeader = response.headers.get('content-length');
      if (lengthHeader !== null && lengthHeader !== '') {
        const declared = Number(lengthHeader);
        if (Number.isFinite(declared) && declared > maxBytes) {
          throw new Error('下载文件超出大小上限');
        }
      }
      if (response.body === null) {
        await writeFile(destFile, Buffer.alloc(0), { mode: 0o600 });
        return;
      }
      // Stream straight to the destination file; never build a 150 MiB Buffer in memory.
      const out = createWriteStream(destFile, { mode: 0o600 });
      const reader = response.body.getReader();
      let total = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value === undefined) continue;
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel().catch(() => undefined);
            throw new Error('下载文件超出大小上限');
          }
          if (!out.write(Buffer.from(value))) await once(out, 'drain');
        }
        await new Promise<void>((resolveWrite, rejectWrite) => {
          out.once('error', rejectWrite);
          out.end(resolveWrite);
        });
      } catch (error) {
        out.destroy();
        await rm(destFile, { force: true }).catch(() => undefined);
        throw error;
      } finally {
        reader.releaseLock?.();
      }
      return;
    }
    throw new Error('下载重定向次数过多，已拒绝');
  };
}

async function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.once('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.once('end', () => resolve(hash.digest('hex')));
  });
}

async function isExecutableFile(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return false;
    await access(filePath, 0o1 /* X_OK */);
    return true;
  } catch {
    return false;
  }
}

function runArchiveCommand(
  command: string,
  args: readonly string[],
  env: Record<string, string>,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      stdio: ['ignore', 'pipe', 'ignore'],
      env,
    });
    let stdout = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.once('error', () => {
      reject(new Error(`解压失败：缺少 ${command} 命令`));
    });
    child.once('exit', (code) => {
      if (code === 0) resolve(stdout);
      else reject(new Error(`解压失败（退出码 ${String(code)}）`));
    });
  });
}

/** Reject absolute paths, `..` traversal and NUL bytes in an archive listing before extraction. */
export function assertSafeArchiveEntries(entries: readonly string[]): void {
  const cleaned = entries.map((entry) => entry.replace(/\r$/u, '')).filter((entry) => entry !== '');
  if (cleaned.length === 0) throw new Error('归档为空或无法列出条目');
  for (const entry of cleaned) {
    if (entry.includes('\0')) throw new Error('归档包含非法条目');
    if (entry.startsWith('/') || /^[A-Za-z]:[\\/]/u.test(entry)) {
      throw new Error('归档条目使用了绝对路径');
    }
    const segments = entry.replace(/\\/gu, '/').split('/');
    if (segments.some((segment) => segment === '..')) {
      throw new Error('归档条目包含路径穿越');
    }
  }
}

/**
 * Verify the extracted binary is a regular file (not a symlink) whose real path stays inside
 * the destination directory. Returns the absolute binary path.
 */
async function assertExtractedBinarySafe(destDir: string, binary: string): Promise<string> {
  const target = path.join(destDir, binary);
  const info = await lstat(target);
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error('解压产物不是普通文件');
  }
  const realDest = await realpath(destDir);
  const realTarget = await realpath(target);
  const rel = path.relative(realDest, realTarget);
  if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error('解压产物位于目标目录之外');
  }
  return target;
}

/** Default archive extraction (system `unzip` / `tar`, or rename for a raw binary asset). */
export async function defaultExtractTunnelArchive(params: {
  archivePath: string;
  destDir: string;
  core: EgressTunnelCoreRelease;
}): Promise<void> {
  const { archivePath, destDir, core } = params;
  const childEnv = minimalChildEnv(destDir);
  if (core.archive === 'binary') {
    const target = path.join(destDir, core.binary);
    await rename(archivePath, target);
    await assertExtractedBinarySafe(destDir, core.binary);
    await chmod(target, 0o755);
    return;
  }
  if (core.archive === 'zip') {
    const listing = await runArchiveCommand('unzip', ['-Z1', archivePath], childEnv);
    assertSafeArchiveEntries(listing.split('\n'));
    // Whitelist-extract only the target binary; never unpack arbitrary archive members.
    await runArchiveCommand(
      'unzip',
      ['-o', '-q', archivePath, core.binary, '-d', destDir],
      childEnv,
    );
  } else {
    const tarListing = await runArchiveCommand('tar', ['-tzf', archivePath], childEnv);
    assertSafeArchiveEntries(tarListing.split('\n'));
    // Extract only the target entry; never unpack arbitrary archive members.
    await runArchiveCommand('tar', ['-xzf', archivePath, '-C', destDir, core.binary], childEnv);
  }
  const target = await assertExtractedBinarySafe(destDir, core.binary);
  if (!(await isExecutableFile(target))) {
    // The extracted binary may not have had the exec bit set yet.
    await chmod(target, 0o755).catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------
// Process manager.
// ---------------------------------------------------------------------------

interface Waiter {
  resolve: (port: number) => void;
  reject: (error: Error) => void;
}

type InstanceStatus = 'starting' | 'running' | 'restarting' | 'failed' | 'stopped';

interface TunnelInstance {
  key: string;
  coreName: EgressTunnelCoreName;
  request: EgressTunnelRequest;
  status: InstanceStatus;
  child: ChildProcess | null;
  port: number | null;
  restarts: number;
  configDir: string | null;
  restartTimer: NodeJS.Timeout | null;
  stabilityTimer: NodeJS.Timeout | null;
  waiters: Waiter[];
  lastError: Error | null;
  disposed: boolean;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function parsePortFromNetError(error: unknown): string {
  // Deliberately fixed text: never echo a raw Error that could carry config/credential text.
  if (error instanceof EgressTunnelUnavailableError) return error.reason;
  return '进程启动失败';
}

function probeTcpPort(port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const socket = net.connect({ host: '127.0.0.1', port });
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      socket.removeAllListeners();
      socket.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();
    socket.once('connect', () => {
      clearTimeout(timer);
      finish(true);
    });
    socket.once('error', () => {
      clearTimeout(timer);
      finish(false);
    });
  });
}

function allocateFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => {
        if (typeof address !== 'object' || address === null) {
          reject(new Error('本地端口分配失败'));
          return;
        }
        resolve(address.port);
      });
    });
  });
}

const TEMP_CONFIG_PREFIX = 'secondloop-egress-tunnel-';

async function writeTempConfig(
  coreName: EgressTunnelCoreName,
  request: EgressTunnelRequest,
  socksPort: number,
  tmpRoot: string,
  configOptions: { allowInsecureTls?: boolean } = {},
): Promise<{ dir: string; configPath: string }> {
  await mkdir(tmpRoot, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(path.join(tmpRoot, TEMP_CONFIG_PREFIX));
  try {
    await chmod(dir, 0o700);
    const configPath = path.join(dir, coreName === 'hysteria' ? 'config.yaml' : 'config.json');
    const content =
      coreName === 'xray'
        ? JSON.stringify(buildXrayConfig(request, socksPort, configOptions))
        : buildHysteriaConfig(request, socksPort, configOptions);
    await writeFile(configPath, content, { mode: 0o600 });
    await chmod(configPath, 0o600);
    return { dir, configPath };
  } catch (error) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

export function createEgressTunnelManager(
  options: EgressTunnelManagerOptions,
): EgressTunnelManager {
  const binRoot =
    options.binDir ??
    (options.storageDir === undefined
      ? undefined
      : path.join(options.storageDir, 'egress-tunnels'));
  if (binRoot === undefined) {
    throw new Error('createEgressTunnelManager: 必须提供 storageDir 或 binDir');
  }
  const binRootDir: string = binRoot;
  /** Temp config dirs live under the bin root (not the shared system temp dir). */
  const tmpRoot = path.join(binRootDir, '.tmp');
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const allowInsecureTls = options.allowInsecureTls === true;
  const cores: Record<EgressTunnelCoreName, EgressTunnelCoreRelease> = {
    xray: options.cores?.xray ?? EGRESS_TUNNEL_CORES.xray,
    hysteria: options.cores?.hysteria ?? EGRESS_TUNNEL_CORES.hysteria,
  };
  const downloader =
    options.downloadFile ??
    (options.fetchImpl === undefined ? undefined : createTunnelDownloader(options.fetchImpl));
  const extractArchive = options.extractArchive ?? defaultExtractTunnelArchive;
  const warn = options.warn ?? (() => undefined);
  const restartDelaysMs =
    options.restartDelaysMs === undefined || options.restartDelaysMs.length === 0
      ? [1000, 2000, 4000]
      : [...options.restartDelaysMs];
  const maxRestarts = Math.max(0, Math.floor(options.maxRestarts ?? 3));
  const startupTimeoutMs = options.startupTimeoutMs ?? 5000;
  const healthPollMs = Math.max(1, options.healthPollMs ?? 50);
  const terminateGraceMs = options.terminateGraceMs ?? 2000;
  const stabilityResetMs = options.stabilityResetMs ?? 30_000;

  const instances = new Map<string, TunnelInstance>();
  const trackedChildren = new Set<ChildProcess>();
  const verifiedBinaries = new Set<string>();
  let disposed = false;
  let disposePromise: Promise<void> | null = null;
  let tmpSwept: Promise<void> | null = null;

  /** Create `<binRootDir>/.tmp` (0700) and remove leftovers from an earlier crash. */
  function sweepTmpRoot(): Promise<void> {
    tmpSwept ??= (async () => {
      try {
        await mkdir(tmpRoot, { recursive: true, mode: 0o700 });
        await chmod(tmpRoot, 0o700).catch(() => undefined);
        const entries = await readdir(tmpRoot).catch(() => []);
        await Promise.all(
          entries.map((name) =>
            rm(path.join(tmpRoot, name), { recursive: true, force: true }).catch(() => undefined),
          ),
        );
      } catch {
        // A missing/unwritable temp root will fail later at mkdtemp with a real error.
      }
    })();
    return tmpSwept;
  }

  async function resolveBinary(coreName: EgressTunnelCoreName): Promise<string> {
    const core = cores[coreName];
    const envVar = tunnelBinaryEnvVar(coreName);
    const override = env[envVar];
    if (typeof override === 'string' && override.trim() !== '') {
      const candidate = override.trim();
      if (await isExecutableFile(candidate)) return candidate;
      warn(`[egress-tunnel] ${envVar} 指定的路径不存在或不可执行，将回退到官方下载`);
    }

    if (!isPinnedVersion(core)) {
      throw new EgressTunnelUnavailableError(
        `版本常量尚未钉死（实现时需核对官方 SHA256Sums 后填写 ${coreName} 的 version 与 sha256）`,
      );
    }
    const arch = resolveTunnelArch(options.arch, platform);
    const expectedRaw = core.sha256[arch] ?? '';
    if (!isPinnedSha256(expectedRaw)) {
      throw new EgressTunnelUnavailableError(
        `版本常量尚未钉死（实现时需核对官方 SHA256Sums 后填写 ${coreName} 的 version 与 sha256）`,
      );
    }
    const expected = expectedRaw.toLowerCase();
    const dir = path.join(binRootDir, `${core.name}-${core.version}`);
    const binaryPath = path.join(dir, core.binary);
    const markerPath = path.join(dir, '.verified');
    const markerValue = `${core.version}:${expected}`;

    if (verifiedBinaries.has(binaryPath) && (await isExecutableFile(binaryPath))) {
      return binaryPath;
    }
    if (await isExecutableFile(binaryPath)) {
      const marker = await readFile(markerPath, 'utf8').catch(() => null);
      if (marker !== null && marker.trim() === markerValue) {
        verifiedBinaries.add(binaryPath);
        return binaryPath;
      }
      // A binary without a matching verification marker cannot be trusted; drop it.
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }

    if (downloader === undefined) {
      throw new EgressTunnelUnavailableError(`缺少 ${core.binary} 二进制且未配置下载器`);
    }
    await mkdir(dir, { recursive: true, mode: 0o755 });
    const archivePath = path.join(dir, `${core.asset[arch]}.download`);
    try {
      await downloader(tunnelDownloadUrl(core, arch), archivePath);
    } catch (error) {
      await rm(archivePath, { force: true }).catch(() => undefined);
      const reason =
        error instanceof Error && error.message !== '' ? error.message : '下载失败';
      throw new EgressTunnelUnavailableError(`下载 ${core.name} 失败：${reason}`);
    }
    const actual = await sha256File(archivePath).catch(() => null);
    if (actual === null || actual.toLowerCase() !== expected) {
      await rm(archivePath, { force: true }).catch(() => undefined);
      throw new EgressTunnelUnavailableError(
        '校验失败：SHA256 与内置常量不匹配，已删除下载文件',
      );
    }
    try {
      await extractArchive({ archivePath, destDir: dir, core });
    } catch (error) {
      await rm(archivePath, { force: true }).catch(() => undefined);
      const reason = error instanceof Error && error.message !== '' ? error.message : '解压失败';
      throw new EgressTunnelUnavailableError(`解压 ${core.name} 失败：${reason}`);
    }
    await rm(archivePath, { force: true }).catch(() => undefined);
    if (!(await isExecutableFile(binaryPath))) {
      await chmod(binaryPath, 0o755).catch(() => undefined);
    }
    if (!(await isExecutableFile(binaryPath))) {
      throw new EgressTunnelUnavailableError(`解压后未找到 ${core.binary} 可执行文件`);
    }
    await writeFile(markerPath, markerValue, { mode: 0o600 }).catch(() => undefined);
    verifiedBinaries.add(binaryPath);
    return binaryPath;
  }

  function tunnelKeyFor(request: EgressTunnelRequest, coreName: EgressTunnelCoreName): string {
    if (request.nodeId !== undefined && request.nodeId !== '') {
      return `${coreName}:node:${request.nodeId}`;
    }
    const digest = createHash('sha256')
      .update(
        JSON.stringify({
          protocol: request.protocol,
          host: request.host,
          port: request.port,
          credential: request.credential,
        }),
      )
      .digest('hex')
      .slice(0, 24);
    return `${coreName}:ephemeral:${digest}`;
  }

  function addWaiter(inst: TunnelInstance): Promise<number> {
    return new Promise<number>((resolve, reject) => {
      inst.waiters.push({ resolve, reject });
    });
  }

  function settleSuccess(inst: TunnelInstance, port: number): void {
    const waiters = inst.waiters.splice(0);
    for (const waiter of waiters) waiter.resolve(port);
  }

  function settleFailure(inst: TunnelInstance, error: Error): void {
    const waiters = inst.waiters.splice(0);
    for (const waiter of waiters) waiter.reject(error);
  }

  async function cleanupTempDir(inst: TunnelInstance): Promise<void> {
    const dir = inst.configDir;
    inst.configDir = null;
    if (dir === null) return;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }

  function killChildQuietly(child: ChildProcess, graceMs: number): void {
    if (child.exitCode !== null || child.signalCode !== null) return;
    try {
      child.kill('SIGTERM');
    } catch {
      // already gone
    }
    const timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGKILL');
        } catch {
          // already gone
        }
      }
    }, graceMs);
    timer.unref?.();
  }

  function clearStabilityTimer(inst: TunnelInstance): void {
    if (inst.stabilityTimer !== null) {
      clearTimeout(inst.stabilityTimer);
      inst.stabilityTimer = null;
    }
  }

  function detachAndKill(inst: TunnelInstance): void {
    clearStabilityTimer(inst);
    const child = inst.child;
    inst.child = null;
    inst.port = null;
    if (child !== null) killChildQuietly(child, terminateGraceMs);
  }

  function failInstance(inst: TunnelInstance, error: EgressTunnelUnavailableError): void {
    if (inst.restartTimer !== null) {
      clearTimeout(inst.restartTimer);
      inst.restartTimer = null;
    }
    inst.status = 'failed';
    inst.lastError = error;
    detachAndKill(inst);
    void cleanupTempDir(inst);
    settleFailure(inst, error);
  }

  function scheduleRestart(inst: TunnelInstance, reason: string): void {
    if (inst.disposed || disposed) {
      failInstance(inst, new EgressTunnelUnavailableError('管理器已关闭'));
      return;
    }
    if (inst.restartTimer !== null) return;
    if (inst.restarts >= maxRestarts) {
      failInstance(
        inst,
        new EgressTunnelUnavailableError(
          `进程连续崩溃，已停止重启（已重试 ${String(maxRestarts)} 次）：${reason}`,
        ),
      );
      return;
    }
    const delayMs = restartDelaysMs[Math.min(inst.restarts, restartDelaysMs.length - 1)] ?? 1000;
    inst.restarts += 1;
    inst.status = 'restarting';
    inst.restartTimer = setTimeout(() => {
      inst.restartTimer = null;
      if (inst.disposed || disposed) return;
      void launch(inst);
    }, delayMs);
  }

  async function waitForChildHealthy(
    child: ChildProcess,
    port: number,
  ): Promise<void> {
    const deadline = Date.now() + startupTimeoutMs;
    const state: { error: Error | null; exited: boolean } = { error: null, exited: false };
    const onError = (error: Error): void => {
      state.error = error;
    };
    const onExit = (): void => {
      state.exited = true;
    };
    child.once('error', onError);
    child.once('exit', onExit);
    try {
      while (Date.now() <= deadline) {
        if (state.error !== null) throw new Error('进程启动失败');
        if (state.exited || child.exitCode !== null || child.signalCode !== null) {
          throw new Error('进程在就绪前退出');
        }
        if (await probeTcpPort(port, Math.min(250, Math.max(healthPollMs * 4, 50)))) {
          return;
        }
        await delay(healthPollMs);
      }
      throw new Error('本地 SOCKS 端口未在超时内就绪');
    } finally {
      child.off('error', onError);
      child.off('exit', onExit);
    }
  }

  async function launch(inst: TunnelInstance): Promise<void> {
    if (inst.disposed || disposed) {
      failInstance(inst, new EgressTunnelUnavailableError('管理器已关闭'));
      return;
    }
    inst.status = 'starting';
    let binaryPath: string;
    try {
      binaryPath = await resolveBinary(inst.coreName);
    } catch (error) {
      // Binary acquisition failures (unpinned constants, missing downloader, SHA-256 mismatch)
      // are permanent: they must reject immediately with the fixed Chinese reason, never spin
      // through the crash-restart backoff.
      const unavailable =
        error instanceof EgressTunnelUnavailableError
          ? error
          : new EgressTunnelUnavailableError(parsePortFromNetError(error));
      failInstance(inst, unavailable);
      return;
    }
    try {
      await sweepTmpRoot();
      const port = await allocateFreePort();
      if (inst.request.credential?.extra?.['allowInsecure'] === 'true' && !allowInsecureTls) {
        warn('[egress-tunnel] 已忽略节点 extra.allowInsecure（默认不关闭 TLS 证书校验）');
      }
      const { dir, configPath } = await writeTempConfig(
        inst.coreName,
        inst.request,
        port,
        tmpRoot,
        { allowInsecureTls },
      );
      inst.configDir = dir;
      if (inst.disposed || disposed) {
        await cleanupTempDir(inst);
        failInstance(inst, new EgressTunnelUnavailableError('管理器已关闭'));
        return;
      }
      const args =
        inst.coreName === 'xray' ? ['run', '-c', configPath] : ['client', '-c', configPath];
      // Minimal whitelist env: never spread process.env (it carries control-plane root keys).
      const child = spawn(binaryPath, args, { stdio: 'ignore', env: minimalChildEnv(dir) });
      inst.child = child;
      trackedChildren.add(child);
      child.once('exit', () => trackedChildren.delete(child));
      child.on('error', () => undefined);
      child.once('exit', () => {
        clearStabilityTimer(inst);
        if (inst.child !== child) return;
        inst.child = null;
        inst.port = null;
        void cleanupTempDir(inst);
        if (inst.disposed || disposed) return;
        if (inst.status === 'running') {
          scheduleRestart(inst, '进程意外退出');
        }
      });
      await waitForChildHealthy(child, port);
      if (inst.child !== child) throw new Error('进程在就绪前退出');
      inst.port = port;
      inst.status = 'running';
      // Only a child that stays healthy for the full stability window resets the crash counter,
      // so a process that dies right after binding its port still hits the restart cap.
      clearStabilityTimer(inst);
      if (stabilityResetMs <= 0) {
        inst.restarts = 0;
      } else {
        inst.stabilityTimer = setTimeout(() => {
          inst.stabilityTimer = null;
          if (inst.child === child && inst.status === 'running' && !inst.disposed) {
            inst.restarts = 0;
          }
        }, stabilityResetMs);
        inst.stabilityTimer.unref?.();
      }
      settleSuccess(inst, port);
    } catch (error) {
      const reason = parsePortFromNetError(error);
      detachAndKill(inst);
      await cleanupTempDir(inst);
      if (inst.disposed || disposed) {
        failInstance(inst, new EgressTunnelUnavailableError('管理器已关闭'));
        return;
      }
      scheduleRestart(inst, reason);
    }
  }

  function markChildLost(inst: TunnelInstance, reason: string): void {
    if (inst.disposed || disposed) return;
    detachAndKill(inst);
    void cleanupTempDir(inst);
    scheduleRestart(inst, reason);
  }

  function terminateChild(child: ChildProcess, graceMs: number): Promise<void> {
    return new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
        return;
      }
      let settled = false;
      let killTimer: NodeJS.Timeout | undefined;
      let fallbackTimer: NodeJS.Timeout | undefined;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        if (killTimer !== undefined) clearTimeout(killTimer);
        if (fallbackTimer !== undefined) clearTimeout(fallbackTimer);
        child.off('exit', finish);
        resolve();
      };
      child.once('exit', finish);
      try {
        child.kill('SIGTERM');
      } catch {
        finish();
        return;
      }
      killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill('SIGKILL');
          } catch {
            // already gone
          }
        }
        // SIGKILL cannot be ignored; if the exit event is somehow missed, do not hang dispose.
        fallbackTimer = setTimeout(finish, 500);
      }, graceMs);
    });
  }

  async function ensureTunnel(request: EgressTunnelRequest): Promise<{ port: number }> {
    if (disposed) throw new EgressTunnelUnavailableError('管理器已关闭');
    const coreName = coreForProtocol(request.protocol);
    if (coreName === null) {
      throw new EgressTunnelUnavailableError(`协议 ${request.protocol} 不需要外置隧道核心`);
    }
    const key = tunnelKeyFor(request, coreName);
    let inst = instances.get(key);
    if (inst !== undefined) {
      if (inst.status === 'failed') {
        throw inst.lastError ?? new EgressTunnelUnavailableError('进程启动失败');
      }
      if (inst.status === 'running' && inst.port !== null) {
        if (await probeTcpPort(inst.port, 250)) return { port: inst.port };
        markChildLost(inst, '本地 SOCKS 端口健康探测失败');
        if (inst.lastError !== null) {
          throw inst.lastError;
        }
      }
      const port = await addWaiter(inst);
      return { port };
    }

    inst = {
      key,
      coreName,
      request,
      status: 'starting',
      child: null,
      port: null,
      restarts: 0,
      configDir: null,
      restartTimer: null,
      stabilityTimer: null,
      waiters: [],
      lastError: null,
      disposed: false,
    };
    instances.set(key, inst);
    const waitPromise = addWaiter(inst);
    void launch(inst);
    const port = await waitPromise;
    return { port };
  }

  async function doDispose(): Promise<void> {
    disposed = true;
    const all = [...instances.values()];
    const waits: Promise<void>[] = [];
    const awaited = new Set<ChildProcess>();
    for (const inst of all) {
      inst.disposed = true;
      inst.status = 'stopped';
      if (inst.restartTimer !== null) {
        clearTimeout(inst.restartTimer);
        inst.restartTimer = null;
      }
      clearStabilityTimer(inst);
      const child = inst.child;
      inst.child = null;
      inst.port = null;
      settleFailure(inst, new EgressTunnelUnavailableError('管理器已关闭'));
      if (child !== null && !awaited.has(child)) {
        awaited.add(child);
        waits.push(terminateChild(child, terminateGraceMs));
      }
      waits.push(cleanupTempDir(inst));
    }
    // Detached children (from a crash or health loss) are still tracked until their exit.
    for (const child of [...trackedChildren]) {
      if (awaited.has(child)) continue;
      awaited.add(child);
      waits.push(terminateChild(child, terminateGraceMs));
    }
    await Promise.all(waits);
    trackedChildren.clear();
    instances.clear();
  }

  return {
    ensureTunnel,
    dispose(): Promise<void> {
      if (disposePromise !== null) return disposePromise;
      disposePromise = doDispose();
      return disposePromise;
    },
  };
}
