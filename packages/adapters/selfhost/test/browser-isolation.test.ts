import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DockerEngine } from '../src/docker.js';
import { createSelfhostBrowserProvider, type SelfhostBrowserProvider } from '../src/browser-provider.js';
import { browserImage, probeBrowserDocker } from './support/docker.js';

/**
 * Physical CDP isolation: a Skill/sandbox container must not be able to drive the browser.
 *
 * Two properties are asserted dynamically against a real container:
 * 1. The published CDP port is bound to `127.0.0.1` only.
 * 2. The CDP forwarder requires a per-session token the Skill sandbox never receives, so a
 *    container that *reaches* the port (OrbStack forwards `host.docker.internal` to host
 *    loopback, and routes between Docker networks) still cannot read `/json/version` or open
 *    a DevTools WebSocket. The browser is also kept on a dedicated network so it is not on
 *    the same network as a Skill sandbox.
 */

const IMAGE = browserImage();

const docker = await probeBrowserDocker();
const engine: DockerEngine | undefined = docker.engine;
const available = docker.available;
const reason = docker.available ? '' : docker.reason;

const networkName = `secondloop-browser-iso-${randomBytes(4).toString('hex')}`;
let provider: SelfhostBrowserProvider | undefined;

beforeAll(() => {
  if (!available || engine === undefined) return;
  provider = createSelfhostBrowserProvider({
    docker: engine,
    image: IMAGE,
    signingSecret: 'contract-root-secret',
    maxConcurrency: 2,
    // Dedicated network: no Skill sandbox is attached to it.
    network: networkName,
  });
});

afterAll(async () => {
  if (provider !== undefined) await provider.dispose();
  try {
    execFileSync('docker', ['network', 'rm', networkName], { stdio: 'ignore' });
  } catch {
    // already gone, or Docker absent
  }
});

const PROBE_SCRIPT = (ip: string, port: number): string =>
  [
    'const http=require("http");',
    'function get(host,port){return new Promise((res)=>{',
    'const req=http.get({host,port,path:"/json/version",timeout:2500},(r)=>{let b="";r.on("data",(d)=>b+=d);r.on("end",()=>res({status:r.statusCode,hasWs:/webSocketDebuggerUrl/.test(b)}));});',
    'req.on("timeout",()=>{req.destroy();res({status:0,hasWs:false,timeout:true});});',
    'req.on("error",(e)=>res({status:0,hasWs:false,err:e.code}));});}',
    '(async()=>{',
    `const viaIp=await get(${JSON.stringify(ip)},9223);`,
    `const viaHost=await get("host.docker.internal",${port});`,
    'console.log(JSON.stringify({viaIp,viaHost}));',
    'process.exit(viaIp.hasWs||viaHost.hasWs?2:0);})();',
  ].join('');

describe.skipIf(!available)(`browser CDP isolation (${reason === '' ? 'docker + browser image' : reason})`, () => {
  if (reason !== '') console.warn(`browser CDP isolation skipped: ${reason}`);

  /**
   * The token gate is only a gate if an unset token refuses to start. It used to treat an
   * empty `BROWSER_CDP_TOKEN` as "no auth required", so a missing environment variable in a
   * deployment published a fully open DevTools port.
   */
  it('refuses to start when BROWSER_CDP_TOKEN is missing', () => {
    const result = spawnSync(
      'docker',
      ['run', '--rm', '--entrypoint', 'node', IMAGE, '/opt/browser-image/entrypoint.mjs'],
      { encoding: 'utf8', timeout: 60_000 },
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('BROWSER_CDP_TOKEN is required');
  }, 90_000);

  it('a Skill/sandbox container cannot drive the browser CDP (token gate + dedicated net)', async () => {
    if (provider === undefined) throw new Error('provider missing');
    const handle = await provider.createSession({
      workspaceId: 'ws-iso',
      ownerActorId: 'actor-iso',
      mode: 'automation',
      allowedDomains: ['example.com'],
      maxDurationSec: 60,
      idleTimeoutSec: 60,
    });
    try {
      // (1) The published CDP port is bound to host loopback only.
      const bindings = execFileSync(
        'docker',
        ['inspect', handle.providerSessionRef, '--format', '{{json .HostConfig.PortBindings}}'],
        { encoding: 'utf8' },
      ).trim();
      expect(bindings).toContain('"HostIp":"127.0.0.1"');

      // (2) The browser is on its dedicated network, not the shared default bridge.
      const networks = execFileSync(
        'docker',
        ['inspect', handle.providerSessionRef, '--format', '{{json .NetworkSettings.Networks}}'],
        { encoding: 'utf8' },
      ).trim();
      expect(networks).toContain(networkName);
      expect(networks).not.toContain('"bridge"');

      const info = await engine?.inspectRuntime(handle.providerSessionRef);
      const containerIp = info?.ipAddress ?? '';
      const hostPort = info?.ports['9223/tcp']?.[0]?.hostPort ?? 0;
      expect(containerIp).not.toBe('');
      expect(hostPort).toBeGreaterThan(0);

      // (3) A fresh container on the ordinary bridge — where a Skill sandbox runs — tries
      // both the browser's container IP and the host-loopback mapping and can obtain no CDP.
      const output = execFileSync(
        'docker',
        ['run', '--rm', '--network', 'bridge', '--entrypoint', 'node', IMAGE, '-e', PROBE_SCRIPT(containerIp, hostPort)],
        { encoding: 'utf8', timeout: 30_000 },
      );
      const result = JSON.parse(output.trim()) as {
        viaIp: { status: number; hasWs: boolean };
        viaHost: { status: number; hasWs: boolean };
      };
      expect(result.viaIp.hasWs, 'container must not obtain CDP from the browser IP').toBe(false);
      expect(result.viaHost.hasWs, 'container must not obtain CDP from the host mapping').toBe(false);
      expect([0, 401]).toContain(result.viaIp.status);
      expect([0, 401]).toContain(result.viaHost.status);
    } finally {
      await provider.releaseSession(handle.sessionId, 'isolation-test');
    }
  }, 60_000);
});
