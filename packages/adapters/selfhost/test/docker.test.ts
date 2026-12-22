import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDockerEngine, type ContainerSpec } from '../src/docker.js';

/**
 * A unit test for the browser-container extensions of the Docker engine client.
 *
 * The engine speaks the Docker Engine HTTP API over a unix socket, so the cheapest accurate
 * test is a fake daemon on a temporary socket: it records exactly what the client sends and
 * returns canned JSON. That pins the wire shape (ShmSize, ExposedPorts, PortBindings, Labels,
 * Cmd) and the response parsing (container IP + published ports, label listing) without
 * needing OrbStack or a real image in the unit suite.
 */

interface RecordedRequest {
  method: string;
  url: string;
  body: string;
}

let socketDir = '';
let socketPath = '';
let server: ReturnType<typeof createServer>;
const requests: RecordedRequest[] = [];

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = await readBody(req);
  const url = req.url ?? '';
  requests.push({ method: req.method ?? '', url, body });

  const json = (status: number, payload: unknown): void => {
    const text = JSON.stringify(payload);
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)) });
    res.end(text);
  };

  if (req.method === 'POST' && url.startsWith('/containers/create')) {
    json(201, { Id: 'container-xyz' });
    return;
  }
  if (req.method === 'GET' && url.startsWith('/containers/json')) {
    json(200, [{ Id: 'orphan-1' }, { Id: 'orphan-2' }]);
    return;
  }
  if (req.method === 'GET' && /^\/containers\/[^/]+\/json/u.test(url)) {
    json(200, {
      State: { Running: true, ExitCode: 0 },
      NetworkSettings: {
        IPAddress: '',
        Networks: { secondloop_browser: { IPAddress: '172.20.0.5' } },
        Ports: {
          '9223/tcp': [{ HostIp: '127.0.0.1', HostPort: '60223' }],
          '9222/tcp': null,
        },
      },
    });
    return;
  }
  json(404, { message: 'not found' });
}

beforeAll(async () => {
  socketDir = await mkdtemp(join(tmpdir(), 'dk-'));
  socketPath = join(socketDir, 'engine.sock');
  server = createServer((req, res) => void handler(req, res));
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(socketDir, { recursive: true, force: true });
});

function baseSpec(overrides: Partial<ContainerSpec> = {}): ContainerSpec {
  return {
    image: 'secondloop-browser-image:dev',
    workspaceDir: '/opt/browser-image',
    env: {},
    user: '10001',
    memoryMb: 1024,
    cpus: 1,
    pidsLimit: 256,
    mounts: [],
    ...overrides,
  };
}

function lastCreatePayload(): Record<string, any> {
  const create = [...requests].reverse().find((entry) => entry.url.startsWith('/containers/create'));
  expect(create).toBeDefined();
  return JSON.parse(create?.body ?? '{}') as Record<string, any>;
}

describe('createDockerEngine browser extensions', () => {
  it('maps shmSizeMb, exposedPorts, portBindings, labels and cmd onto the create payload', async () => {
    const engine = createDockerEngine({ socketPath });
    const id = await engine.createContainer(
      'browser-1',
      baseSpec({
        cmd: ['node', '/opt/browser-image/entrypoint.mjs'],
        shmSizeMb: 512,
        exposedPorts: ['9223/tcp'],
        portBindings: { '9223/tcp': { hostIp: '127.0.0.1' } },
        labels: { 'secondloop.role': 'browser-session' },
      }),
    );

    expect(id).toBe('container-xyz');
    const payload = lastCreatePayload();
    expect(payload.Cmd).toEqual(['node', '/opt/browser-image/entrypoint.mjs']);
    expect(payload.ExposedPorts).toEqual({ '9223/tcp': {} });
    expect(payload.Labels).toEqual({ 'secondloop.role': 'browser-session' });
    expect(payload.HostConfig.ShmSize).toBe(512 * 1024 * 1024);
    expect(payload.HostConfig.PortBindings).toEqual({
      '9223/tcp': [{ HostIp: '127.0.0.1', HostPort: '' }],
    });
    // The security baseline is unchanged for every container.
    expect(payload.HostConfig.CapDrop).toEqual(['ALL']);
    expect(payload.HostConfig.SecurityOpt).toEqual(['no-new-privileges:true']);
    expect(payload.HostConfig.AutoRemove).toBe(false);
  });

  it('projects BROWSER_MODE into Env (Issue #57 M2) and refuses any other mode value', async () => {
    const engine = createDockerEngine({ socketPath });
    await engine.createContainer(
      'browser-mode',
      baseSpec({
        env: {
          BROWSER_CDP_TOKEN: '{{SECRET_cdptok00}}',
          BROWSER_MODE: 'headful',
          HOST_SECRET: 'leak',
        },
      }),
    );
    expect(lastCreatePayload().Env).toEqual([
      'BROWSER_CDP_TOKEN={{SECRET_cdptok00}}',
      'BROWSER_MODE=headful',
    ]);

    await engine.createContainer(
      'browser-mode-invalid',
      baseSpec({ env: { BROWSER_MODE: '--disable-web-security' } }),
    );
    expect(lastCreatePayload().Env).toEqual([]);
  });

  it('maps extraHosts onto HostConfig.ExtraHosts and omits the key otherwise', async () => {
    const engine = createDockerEngine({ socketPath });
    await engine.createContainer(
      'browser-egress',
      baseSpec({ extraHosts: ['host.docker.internal:host-gateway'] }),
    );
    // Native Linux Docker has no built-in `host.docker.internal`; the relay host has to be
    // mapped to the daemon's bridge gateway or the container cannot dial the egress relay.
    expect(lastCreatePayload().HostConfig.ExtraHosts).toEqual([
      'host.docker.internal:host-gateway',
    ]);

    await engine.createContainer('plain-1', baseSpec());
    // A direct-mode container must not gain a hosts entry it never had (zero regression).
    expect(lastCreatePayload().HostConfig).not.toHaveProperty('ExtraHosts');
  });

  it('an explicit hostPort is passed through as a string', async () => {
    const engine = createDockerEngine({ socketPath });
    await engine.createContainer(
      'browser-2',
      baseSpec({ portBindings: { '9223/tcp': { hostIp: '127.0.0.1', hostPort: 55555 } } }),
    );
    const payload = lastCreatePayload();
    expect(payload.HostConfig.PortBindings).toEqual({
      '9223/tcp': [{ HostIp: '127.0.0.1', HostPort: '55555' }],
    });
  });

  it('omits the optional fields entirely for a plain sandbox container', async () => {
    const engine = createDockerEngine({ socketPath });
    await engine.createContainer('sandbox-1', baseSpec({ image: 'secondloop-sandbox:dev' }));
    const payload = lastCreatePayload();
    expect(payload.Cmd).toBeUndefined();
    expect(payload.ExposedPorts).toBeUndefined();
    expect(payload.Labels).toBeUndefined();
    expect(payload.HostConfig.ShmSize).toBeUndefined();
    expect(payload.HostConfig.PortBindings).toBeUndefined();
  });

  it('inspectRuntime reads the container IP and published ports', async () => {
    const engine = createDockerEngine({ socketPath });
    const info = await engine.inspectRuntime('container-xyz');
    expect(info).not.toBeNull();
    expect(info?.ipAddress).toBe('172.20.0.5');
    expect(info?.ports).toEqual({ '9223/tcp': [{ hostIp: '127.0.0.1', hostPort: 60223 }] });
    // A null binding is dropped, not reported as port 0.
    expect(info?.ports['9222/tcp']).toBeUndefined();
  });

  it('listContainersByLabel sends a label filter and returns ids', async () => {
    const engine = createDockerEngine({ socketPath });
    const ids = await engine.listContainersByLabel('secondloop.role=browser-session');
    expect(ids).toEqual(['orphan-1', 'orphan-2']);
    const list = [...requests].reverse().find((entry) => entry.url.startsWith('/containers/json'));
    const filters = decodeURIComponent(list?.url ?? '');
    expect(filters).toContain('"label":["secondloop.role=browser-session"]');
  });
});
