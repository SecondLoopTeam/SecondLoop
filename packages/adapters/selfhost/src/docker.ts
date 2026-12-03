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
}

export interface ContainerState {
  running: boolean;
  exitCode: number | null;
}

export interface DockerEngine {
  ping(): Promise<boolean>;
  /** True when the image is present locally; used to fail a sandbox test with a reason. */
  imageExists(image: string): Promise<boolean>;
  createContainer(name: string, spec: ContainerSpec): Promise<string>;
  startContainer(id: string): Promise<void>;
  /** SIGTERM, then SIGKILL after the grace period. Missing/stopped containers are a no-op. */
  stopContainer(id: string, graceSec: number): Promise<void>;
  killContainer(id: string): Promise<void>;
  removeContainer(id: string): Promise<boolean>;
  inspectState(id: string): Promise<ContainerState | null>;
  /** Demultiplexed stdout+stderr, decoded as UTF-8. */
  logs(id: string): Promise<string>;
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

    async createContainer(name: string, spec: ContainerSpec): Promise<string> {
      const response = await call('POST', `/containers/create?name=${encodeURIComponent(name)}`, {
        Image: spec.image,
        Env: Object.entries(spec.env).map(([key, value]) => `${key}=${value}`),
        WorkingDir: spec.workspaceDir,
        User: spec.user,
        AttachStdout: true,
        AttachStderr: true,
        HostConfig: {
          // Every mount uses the same absolute path on both sides, so the control plane
          // and the container never disagree about where a job's files live.
          Binds: spec.mounts.map(
            (mount) => `${mount.source}:${mount.target}:${mount.readOnly === true ? 'ro' : 'rw'}`,
          ),
          Memory: spec.memoryMb * 1024 * 1024,
          NanoCpus: Math.round(spec.cpus * 1_000_000_000),
          PidsLimit: spec.pidsLimit,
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
