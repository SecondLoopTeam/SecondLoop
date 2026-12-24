import { request as httpRequest } from 'node:http';

/**
 * Minimal Docker Engine API client over the unix socket.
 *
 * The HTTP API is used instead of the `docker` CLI on purpose. The CLI is not on PATH in
 * this deployment (OrbStack ships it under its own app bundle), so shelling out would make
 * the control plane's behaviour depend on how it was launched; the socket path is a single
 * explicit setting, errors arrive as structured JSON with real status codes, and there is no
 * argument quoting to get wrong. Container output is read back through `/logs`, which the
 * API returns as a multiplexed stream that has to be demuxed here.
 */

export interface DockerEngineOptions {
  /** Path to the Engine unix socket, e.g. /var/run/docker.sock. */
  socketPath: string;
  /** Per-request timeout; container start blocks until the runtime answers. */
  requestTimeoutMs?: number;
}

export interface DockerResponse {
  status: number;
  body: Buffer;
}

export class DockerApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'DockerApiError';
    this.status = status;
  }
}

export interface ContainerMount {
  /** Host path. */
  source: string;
  /** In-container path; equal to `source` for the identical-path contract. */
  target: string;
  readOnly?: boolean;
}

export interface ContainerSpec {
  image: string;
  /** In-container working directory. */
  workspaceDir: string;
  env: Record<string, string>;
  /** User the container runs as; never root. */
  user: string;
  memoryMb: number;
  cpus: number;
  pidsLimit: number;
  mounts: ContainerMount[];
  /**
   * Docker network for the job. `bridge` gives internet access but cannot resolve the
   * compose services it must call back into (`app`), while the compose network can do
   * both. The deployer knows which one it is, so it is passed in rather than assumed.
   */
  network?: string;
  /** Overrides the image's CMD (the entrypoint is still the image's ENTRYPOINT). */
  cmd?: string[];
  /**
   * `/dev/shm` size in MiB (`HostConfig.ShmSize`). Chromium needs far more than Docker's
   * 64 MiB default and crashes without it; absent leaves the daemon default in place so the
   * Skill sandbox stays byte-identical.
   */
  shmSizeMb?: number;
  /** Container ports to publish, e.g. `['9223/tcp']`. */
  exposedPorts?: string[];
  /**
   * Host bindings per port. A binding with no `hostPort` lets Docker pick a free one, which
   * is what a dev machine wants so it never collides with an already-used port.
   */
  portBindings?: Record<string, { hostIp: string; hostPort?: number }>;
  /** Discovery/cleanup labels, e.g. `{ 'secondloop.role': 'browser-session' }`. */
  labels?: Record<string, string>;
  /**
   * Extra `/etc/hosts` entries (`HostConfig.ExtraHosts`), e.g.
   * `['host.docker.internal:host-gateway']` (Issue #57 M3a).
   *
   * Docker Desktop and OrbStack already resolve `host.docker.internal`, but native Linux Docker
   * does not: `host-gateway` is the special value that maps it to the daemon's bridge gateway,
   * which is how the browser container reaches the control-plane egress relay there. Absent
   * leaves the container's hosts file untouched, so a direct-mode container is unchanged.
   */
  extraHosts?: string[];
}

export interface ContainerState {
  running: boolean;
  exitCode: number | null;
}

/** Runtime facts read back from `GET /containers/{id}/json` after a container is running. */
export interface ContainerRuntimeInfo {
  /** First attached network's IP, or null when it is not on a network. */
  ipAddress: string | null;
  /** Container port (`9223/tcp`) -> its host bindings. */
  ports: Record<string, Array<{ hostIp: string; hostPort: number }>>;
}

export interface DockerEngine {
  ping(): Promise<boolean>;
  /** True when the image is present locally; used to fail a sandbox test with a reason. */
  imageExists(image: string): Promise<boolean>;
  /** True when a Docker network with the given name exists. */
  networkExists(name: string): Promise<boolean>;
  /** Create a bridge network. Idempotent at the API level via CheckDuplicate. */
  createNetwork(name: string): Promise<void>;
  createContainer(name: string, spec: ContainerSpec): Promise<string>;
  startContainer(id: string): Promise<void>;
  /** SIGTERM, then SIGKILL after the grace period. Missing/stopped containers are a no-op. */
  stopContainer(id: string, graceSec: number): Promise<void>;
  killContainer(id: string): Promise<void>;
  removeContainer(id: string): Promise<boolean>;
  inspectState(id: string): Promise<ContainerState | null>;
  /** Container IP and published host ports, for a browser container the control plane dials. */
  inspectRuntime(id: string): Promise<ContainerRuntimeInfo | null>;
  /** Ids of containers carrying `label` (any `key=value` string). Used to reap orphans. */
  listContainersByLabel(label: string): Promise<string[]>;
  /** Demultiplexed stdout+stderr, decoded as UTF-8. */
  logs(id: string): Promise<string>;
}

/**
 * The fixed runtime variables a container may receive (Issue #47 §3 / §4).
 *
 * This is an explicit allowlist, not a prefix check on `SECONDLOOP_*`: spreading the host's
 * `process.env` must never smuggle `SECONDLOOP_SECRET_KEY`, `AWS_*`, `PATH` or a custom host
 * secret into a container. The only dynamic entries allowed are the two namespaced whitelists
 * below — the resolved plain variables (`SECONDLOOP_ENV_<SANITIZED_KEY>`, Issue #47 2A) and the
 * explicitly-referenced sensitive variables (`SECRET_PARAM_<KEY>`, Issue #33 controlled channel).
 */
const FIXED_CONTAINER_RUNTIME_ENV_KEYS: ReadonlySet<string> = new Set([
  'SECONDLOOP_WORKSPACE_DIR',
  'SECONDLOOP_SKILL_PROMPT',
  'SECONDLOOP_LLM_PROXY_URL',
  'SECONDLOOP_LLM_PROXY_TOKEN',
  'SECONDLOOP_MODEL_REF',
  'SECONDLOOP_SUPPORTS_VISION',
  'SECONDLOOP_IMAGE_MODEL_REF',
  'SECONDLOOP_CONTROL_URL',
  'SECONDLOOP_BROWSER_MCP_URL',
  'SECONDLOOP_BROWSER_MCP_TOKEN',
  'SECONDLOOP_BROWSER_MCP_TIMEOUT_MS',
  // Issue #93 MCP runtime gateway URL + job-scoped token for skill steps with MCP mounts.
  'SECONDLOOP_MCP_GATEWAY_URL',
  'SECONDLOOP_MCP_GATEWAY_TOKEN',
  // Browser-session containers only: per-session CDP forwarder bearer token.
  'BROWSER_CDP_TOKEN',
  // Browser-session containers only: presentation mode (`headless` | `headful`, Issue #57 M2).
  'BROWSER_MODE',
  // Issue #57 M3a egress relay coordinates. Deliberately only coordinates: the in-container
  // SOCKS5 entry, the host it dials and the relay port. A proxy credential must never appear
  // in this allowlist, which is why the relay (not the container) holds the vault.
  'BROWSER_EGRESS_PORT',
  'BROWSER_EGRESS_HOST',
  'BROWSER_EGRESS_RELAY_PORT',
]);

/** Dynamic env namespaces the control plane is allowed to project into a container. */
const CONTAINER_ENV_WHITELIST_PREFIXES: readonly string[] = [
  'SECONDLOOP_ENV_',
  'SECRET_PARAM_',
];

/** Whether an env key belongs to the fixed runtime set or the Issue #47 / #33 whitelist. */
export function isAllowedContainerEnvKey(key: string): boolean {
  if (FIXED_CONTAINER_RUNTIME_ENV_KEYS.has(key)) return true;
  return CONTAINER_ENV_WHITELIST_PREFIXES.some((prefix) => key.startsWith(prefix));
}

/**
 * Build the exact `Env` entries sent to Docker: fixed runtime variables plus the two explicit
 * variable whitelists. Everything else — including any host `process.env` key a caller might
 * accidentally spread into `spec.env` — is dropped rather than forwarded.
 *
 * `BROWSER_MODE` is additionally value-restricted to the closed `headless` | `headful` set, so
 * the allowlist can never be turned into a carrier for arbitrary entrypoint values.
 */
export function containerEnvEntries(env: Record<string, string>): Array<[string, string]> {
  return Object.entries(env)
    .filter(([key, value]) => {
      if (!isAllowedContainerEnvKey(key)) return false;
      if (key === 'BROWSER_MODE') return value === 'headless' || value === 'headful';
      return true;
    })
    .map(([key, value]) => [key, value] as [string, string]);
}

export function createDockerEngine(options: DockerEngineOptions): DockerEngine {
  const timeoutMs = options.requestTimeoutMs ?? 30_000;

  function call(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<DockerResponse> {
    return new Promise<DockerResponse>((resolve, reject) => {
      const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), 'utf8');
      const req = httpRequest(
        {
          socketPath: options.socketPath,
          method,
          path,
          headers:
            payload === undefined
              ? {}
              : { 'content-type': 'application/json', 'content-length': String(payload.byteLength) },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) });
          });
        },
      );
      req.setTimeout(timeoutMs, () => {
        req.destroy(new Error(`docker ${method} ${path} timed out after ${timeoutMs}ms`));
      });
      req.on('error', reject);
      if (payload !== undefined) req.write(payload);
      req.end();
    });
  }

  function failure(action: string, response: DockerResponse): DockerApiError {
    const text = response.body.toString('utf8').trim();
    let message = text;
    try {
      const parsed = JSON.parse(text) as { message?: unknown };
      if (typeof parsed.message === 'string') message = parsed.message;
    } catch {
      // Non-JSON body: keep the raw text, which is still more useful than nothing.
    }
    return new DockerApiError(`docker ${action} failed (${response.status}): ${message}`, response.status);
  }

  return {
    async ping(): Promise<boolean> {
      try {
        const response = await call('GET', '/_ping');
        return response.status === 200;
      } catch {
        return false;
      }
    },

    async imageExists(image: string): Promise<boolean> {
      const response = await call('GET', `/images/${encodeURIComponent(image)}/json`);
      return response.status === 200;
    },

    async networkExists(name: string): Promise<boolean> {
      const response = await call('GET', `/networks/${encodeURIComponent(name)}`);
      return response.status === 200;
    },

    async createNetwork(name: string): Promise<void> {
      const response = await call('POST', '/networks/create', {
        Name: name,
        Driver: 'bridge',
        CheckDuplicate: true,
      });
      if (response.status !== 201 && response.status !== 200) throw failure('network create', response);
    },

    async createContainer(name: string, spec: ContainerSpec): Promise<string> {
      // Exposed ports and their host bindings live at the top level / HostConfig respectively,
      // and every configured binding implies its exposed port, so merge both sources.
      const exposedPorts: Record<string, Record<string, never>> = {};
      for (const port of spec.exposedPorts ?? []) exposedPorts[port] = {};
      const portBindings: Record<string, Array<{ HostIp: string; HostPort: string }>> = {};
      for (const [port, binding] of Object.entries(spec.portBindings ?? {})) {
        exposedPorts[port] = {};
        portBindings[port] = [
          {
            HostIp: binding.hostIp,
            // Empty string tells Docker to allocate an ephemeral host port.
            HostPort: binding.hostPort === undefined ? '' : String(binding.hostPort),
          },
        ];
      }

      const response = await call('POST', `/containers/create?name=${encodeURIComponent(name)}`, {
        Image: spec.image,
        Env: containerEnvEntries(spec.env).map(([key, value]) => `${key}=${value}`),
        WorkingDir: spec.workspaceDir,
        User: spec.user,
        ...(spec.cmd === undefined ? {} : { Cmd: spec.cmd }),
        ...(Object.keys(exposedPorts).length === 0 ? {} : { ExposedPorts: exposedPorts }),
        ...(spec.labels === undefined ? {} : { Labels: spec.labels }),
        AttachStdout: true,
        AttachStderr: true,
        HostConfig: {
          // The main workdir mount uses the same absolute path on both sides, so the control
          // plane and the container never disagree about where a job's files live. The
          // `/workspace/{input,output,skill}` alias mounts deliberately map a real workdir
          // subdir onto the canonical in-image path so scripts and the file tools agree.
          Binds: spec.mounts.map(
            (mount) => `${mount.source}:${mount.target}:${mount.readOnly === true ? 'ro' : 'rw'}`,
          ),
          Memory: spec.memoryMb * 1024 * 1024,
          NanoCpus: Math.round(spec.cpus * 1_000_000_000),
          PidsLimit: spec.pidsLimit,
          // Chromium needs a large /dev/shm; the skill sandbox must keep the daemon default.
          ...(spec.shmSizeMb === undefined ? {} : { ShmSize: spec.shmSizeMb * 1024 * 1024 }),
          ...(Object.keys(portBindings).length === 0 ? {} : { PortBindings: portBindings }),
          ...(spec.extraHosts === undefined || spec.extraHosts.length === 0
            ? {}
            : { ExtraHosts: [...spec.extraHosts] }),
          CapDrop: ['ALL'],
          SecurityOpt: ['no-new-privileges:true'],
          NetworkMode: spec.network ?? 'bridge',
          AutoRemove: false,
        },
      });
      if (response.status !== 201) throw failure('create', response);
      const parsed = JSON.parse(response.body.toString('utf8')) as { Id?: unknown };
      if (typeof parsed.Id !== 'string' || parsed.Id === '') {
        throw new Error('docker create returned no container id');
      }
      return parsed.Id;
    },

    async startContainer(id: string): Promise<void> {
      const response = await call('POST', `/containers/${encodeURIComponent(id)}/start`);
      // 304 means it is already running, which is the outcome we wanted.
      if (response.status !== 204 && response.status !== 304) throw failure('start', response);
    },

    async stopContainer(id: string, graceSec: number): Promise<void> {
      const response = await call(
        'POST',
        `/containers/${encodeURIComponent(id)}/stop?t=${Math.max(0, Math.floor(graceSec))}`,
      );
      // 304 = already stopped, 404 = gone. Both are the state we are asking for.
      if (response.status !== 204 && response.status !== 304 && response.status !== 404) {
        throw failure('stop', response);
      }
    },

    async killContainer(id: string): Promise<void> {
      const response = await call('POST', `/containers/${encodeURIComponent(id)}/kill`);
      // 409 = container not running (Docker's answer for an exited container), 404 = gone.
      if (response.status !== 204 && response.status !== 409 && response.status !== 404) {
        throw failure('kill', response);
      }
    },

    async removeContainer(id: string): Promise<boolean> {
      const response = await call(
        'DELETE',
        `/containers/${encodeURIComponent(id)}?force=true&v=false`,
      );
      if (response.status === 204) return true;
      if (response.status === 404) return false;
      throw failure('remove', response);
    },

    async inspectState(id: string): Promise<ContainerState | null> {
      const response = await call('GET', `/containers/${encodeURIComponent(id)}/json`);
      if (response.status === 404) return null;
      if (response.status !== 200) throw failure('inspect', response);
      const parsed = JSON.parse(response.body.toString('utf8')) as {
        State?: { Running?: unknown; ExitCode?: unknown };
      };
      return {
        running: parsed.State?.Running === true,
        exitCode: typeof parsed.State?.ExitCode === 'number' ? parsed.State.ExitCode : null,
      };
    },

    async inspectRuntime(id: string): Promise<ContainerRuntimeInfo | null> {
      const response = await call('GET', `/containers/${encodeURIComponent(id)}/json`);
      if (response.status === 404) return null;
      if (response.status !== 200) throw failure('inspect', response);
      const parsed = JSON.parse(response.body.toString('utf8')) as {
        NetworkSettings?: {
          IPAddress?: unknown;
          Networks?: Record<string, { IPAddress?: unknown }>;
          Ports?: Record<string, Array<{ HostIp?: unknown; HostPort?: unknown }> | null>;
        };
      };
      const settings = parsed.NetworkSettings ?? {};
      let ipAddress: string | null = null;
      if (typeof settings.IPAddress === 'string' && settings.IPAddress !== '') {
        ipAddress = settings.IPAddress;
      } else if (settings.Networks !== undefined) {
        for (const network of Object.values(settings.Networks)) {
          if (typeof network.IPAddress === 'string' && network.IPAddress !== '') {
            ipAddress = network.IPAddress;
            break;
          }
        }
      }

      const ports: Record<string, Array<{ hostIp: string; hostPort: number }>> = {};
      for (const [port, bindings] of Object.entries(settings.Ports ?? {})) {
        if (bindings === null) continue;
        const resolved = bindings
          .map((entry) => ({
            hostIp: typeof entry.HostIp === 'string' ? entry.HostIp : '',
            hostPort: typeof entry.HostPort === 'string' ? Number(entry.HostPort) : 0,
          }))
          .filter((entry) => Number.isFinite(entry.hostPort) && entry.hostPort > 0);
        if (resolved.length > 0) ports[port] = resolved;
      }

      return { ipAddress, ports };
    },

    async listContainersByLabel(label: string): Promise<string[]> {
      const filters = encodeURIComponent(JSON.stringify({ label: [label] }));
      const response = await call('GET', `/containers/json?all=1&filters=${filters}`);
      if (response.status !== 200) throw failure('list', response);
      const parsed = JSON.parse(response.body.toString('utf8')) as Array<{ Id?: unknown }>;
      return parsed
        .map((entry) => entry.Id)
        .filter((id): id is string => typeof id === 'string' && id !== '');
    },

    async logs(id: string): Promise<string> {
      const response = await call(
        'GET',
        `/containers/${encodeURIComponent(id)}/logs?stdout=true&stderr=true&tail=all`,
      );
      if (response.status !== 200) {
        if (response.status === 404) return '';
        throw failure('logs', response);
      }
      return demuxDockerStream(response.body);
    },
  };
}

/**
 * Docker multiplexes non-TTY output as `[streamType, 0, 0, 0, len(4, big-endian), payload]`.
 * A single unframed chunk means the runtime gave us a raw stream, which is passed through.
 */
export function demuxDockerStream(buffer: Buffer): string {
  const parts: string[] = [];
  let offset = 0;
  while (offset + 8 <= buffer.length) {
    const header = buffer[offset];
    if (header !== 0 && header !== 1 && header !== 2) break;
    const length = buffer.readUInt32BE(offset + 4);
    const start = offset + 8;
    const end = start + length;
    if (end > buffer.length) break;
    parts.push(buffer.subarray(start, end).toString('utf8'));
    offset = end;
  }
  if (offset === 0) return buffer.toString('utf8');
  if (offset < buffer.length) parts.push(buffer.subarray(offset).toString('utf8'));
  return parts.join('');
}
