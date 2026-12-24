import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  containerEnvEntries,
  isAllowedContainerEnvKey,
  type ContainerSpec,
  type DockerEngine,
} from '../src/docker.js';
import { createSelfhostSandbox, type SelfhostSandbox } from '../src/sandbox.js';

/** Issue #93: MCP gateway URL/token reach the skill sandbox the same way as the browser MCP env. */

function fakeDocker(): DockerEngine & { specs: ContainerSpec[] } {
  const specs: ContainerSpec[] = [];
  return {
    specs,
    async createContainer(_name: string, spec: ContainerSpec) {
      specs.push(spec);
      return 'fake-container';
    },
    async startContainer() {},
    async killContainer() {},
    async removeContainer() {},
    async logs() {
      return '{"ok":true}';
    },
    async inspectState() {
      return { running: true, exitCode: null };
    },
    async listContainersByLabel() {
      return [];
    },
  } as unknown as DockerEngine & { specs: ContainerSpec[] };
}

describe('sandbox MCP gateway env plumbing (Issue #93)', () => {
  let workdirRoot: string;
  let sandbox: SelfhostSandbox | undefined;

  beforeEach(async () => {
    workdirRoot = await mkdtemp(join(tmpdir(), 'sl-mcp-env-'));
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 204 })),
    );
  });

  afterEach(async () => {
    if (sandbox !== undefined) await sandbox.cleanup().catch(() => {});
    sandbox = undefined;
    vi.unstubAllGlobals();
    await rm(workdirRoot, { recursive: true, force: true });
  });

  const baseJob = {
    runId: 'run-mcp-env',
    nodeId: 'node-mcp-env',
    attempt: 1,
    skillUri: 'skill://nonexistent',
    upstream: [],
    blackboardSnapshot: { version: 1 as const, contentHash: 'hash', entries: {}, assetUris: {} },
    budget: { maxTokens: 100 },
    llmProxyToken: 'token',
    callbackUrl: 'http://control.test/api/internal/sandbox-callback',
    callbackSecret: 'secret',
    lifecycleMode: 'ephemeral' as const,
  };

  it('injects empty strings when no MCP gateway was issued, keeping the env unchanged', async () => {
    const docker = fakeDocker();
    sandbox = createSelfhostSandbox({
      docker,
      workdirRoot,
      image: 'secondloop-sandbox:test',
      limits: { memoryMb: 128, cpus: 0.5, pidsLimit: 64 },
      publicBaseUrl: 'http://control.test',
      modelRef: 'test-model',
      pollIntervalMs: 60_000,
    });
    await sandbox.dispatchSkillJob(baseJob);
    const env = docker.specs[0]?.env ?? {};
    expect(env['SECONDLOOP_MCP_GATEWAY_URL']).toBe('');
    expect(env['SECONDLOOP_MCP_GATEWAY_TOKEN']).toBe('');
    // The browser plumbing is untouched by the MCP injection.
    expect(env['SECONDLOOP_BROWSER_MCP_URL']).toBe('');
    expect(env['SECONDLOOP_BROWSER_MCP_TOKEN']).toBe('');
  });

  it('forwards the issued MCP gateway URL and job-scoped token into the container env', async () => {
    const docker = fakeDocker();
    sandbox = createSelfhostSandbox({
      docker,
      workdirRoot,
      image: 'secondloop-sandbox:test',
      limits: { memoryMb: 128, cpus: 0.5, pidsLimit: 64 },
      publicBaseUrl: 'http://control.test',
      modelRef: 'test-model',
      pollIntervalMs: 60_000,
    });
    await sandbox.dispatchSkillJob({
      ...baseJob,
      mcpGatewayUrl: 'http://control.test/api/mcp/gateway',
      mcpGatewayToken: 'slpx.payload.sig',
    });
    const env = docker.specs[0]?.env ?? {};
    expect(env['SECONDLOOP_MCP_GATEWAY_URL']).toBe('http://control.test/api/mcp/gateway');
    expect(env['SECONDLOOP_MCP_GATEWAY_TOKEN']).toBe('slpx.payload.sig');
  });

  it('allows exactly the two MCP gateway env keys through the container env whitelist', () => {
    expect(isAllowedContainerEnvKey('SECONDLOOP_MCP_GATEWAY_URL')).toBe(true);
    expect(isAllowedContainerEnvKey('SECONDLOOP_MCP_GATEWAY_TOKEN')).toBe(true);
    const entries = containerEnvEntries({
      SECONDLOOP_MCP_GATEWAY_URL: 'http://control.test/api/mcp/gateway',
      SECONDLOOP_MCP_GATEWAY_TOKEN: 'slpx.payload.sig',
      SECONDLOOP_SECRET_KEY: 'must-not-leak',
    });
    expect(entries).toEqual([
      ['SECONDLOOP_MCP_GATEWAY_URL', 'http://control.test/api/mcp/gateway'],
      ['SECONDLOOP_MCP_GATEWAY_TOKEN', 'slpx.payload.sig'],
    ]);
  });
});
