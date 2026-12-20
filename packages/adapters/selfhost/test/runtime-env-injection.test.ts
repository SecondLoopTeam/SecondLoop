import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  BrowserAccountEnvironment,
  BrowserCheckpoint,
  BrowserPageSnapshot,
  BrowserProviderPort,
  BrowserSessionHandle,
  BrowserSessionStatus,
  SerializedBrowserState,
} from '@secondloop/core';
import { containerEnvEntries, type ContainerSpec, type DockerEngine } from '../src/docker.js';
import { createSelfhostSandbox, type SelfhostSandbox } from '../src/sandbox.js';
import { createBrowserMcpGateway } from '../src/browser-mcp-gateway.js';
import { clearRunSecrets, registerRunSecret } from '../src/secret-registry.js';

/**
 * Issue #47 WP2 runtime injection seams:
 * - plain variables land in `input/env.json` (original keys) + `SECONDLOOP_ENV_<KEY>` env;
 * - unreferenced secrets are never materialised; explicit controlled secrets use the #33
 *   channel (`SECRET_PARAM_<KEY>` + `input/secrets/<file>`), are scrubbed everywhere, and are
 *   deleted on finish();
 * - host `process.env` never reaches the container env (docker allowlist + no spread);
 * - 3A multi-account browser runs park an `account_selection` checkpoint, single account keeps
 *   auto-continuing, and pending/expired accounts guide to login;
 * - Browser Agent tool context sees the resolved plain variable manifest.
 */

interface FakeDockerState {
  running: boolean;
  exitCode: number;
  artifact?: { path: string; content: string };
  logsSuffix?: string;
  specs: ContainerSpec[];
}

function fakeDocker(state: FakeDockerState): DockerEngine & { specs: ContainerSpec[] } {
  const specs = state.specs;
  return {
    specs,
    async createContainer(_name: string, spec: ContainerSpec) {
      specs.push(spec);
      await mkdir(join(spec.workspaceDir, 'output'), { recursive: true });
      if (state.artifact !== undefined) {
        await writeFile(join(spec.workspaceDir, 'output', state.artifact.path), state.artifact.content);
      }
      return 'fake-container';
    },
    async startContainer() {},
    async killContainer() {},
    async removeContainer() {},
    async inspectState() {
      return state.running ? { running: true, exitCode: null } : { running: false, exitCode: state.exitCode };
    },
    async logs() {
      return (
        JSON.stringify({
          ok: true,
          artifacts: state.artifact === undefined ? [] : [{ relativePath: state.artifact.path, type: 'markdown' }],
        }) + (state.logsSuffix ?? '')
      );
    },
  } as unknown as DockerEngine & { specs: ContainerSpec[] };
}

function storageStub(): { objects: Map<string, Uint8Array> } & {
  putObject(key: string, body: ArrayBuffer): Promise<string>;
} {
  const objects = new Map<string, Uint8Array>();
  return {
    objects,
    async putObject(key: string, body: ArrayBuffer) {
      objects.set(key, new Uint8Array(body));
      return `sl://local/${key}`;
    },
  } as never;
}

async function dispatchParams(extra: Record<string, unknown>): Promise<Record<string, unknown>> {
  return {
    runId: 'run-env',
    nodeId: 'node-env',
    attempt: 1,
    skillUri: 'skill://demo',
    skillMarkdown: '---\nname: demo\ndescription: demo\n---\n\n# Role\n',
    upstream: [],
    blackboardSnapshot: { version: 1, contentHash: 'hash', entries: {}, assetUris: {} },
    budget: { maxTokens: 100 },
    llmProxyToken: 'token',
    callbackUrl: 'http://control.test/api/internal/sandbox-callback',
    callbackSecret: 'secret',
    lifecycleMode: 'ephemeral',
    ...extra,
  };
}

async function waitFor(predicate: () => Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error('timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe('sandbox runtime environment injection (Issue #47 2A/3)', () => {
  let workdirRoot: string;
  let sandbox: SelfhostSandbox | undefined;

  beforeEach(async () => {
    workdirRoot = await mkdtemp(join(tmpdir(), 'sl-runtime-env-'));
  });

  afterEach(async () => {
    if (sandbox !== undefined) await sandbox.cleanup().catch(() => {});
    sandbox = undefined;
    vi.unstubAllGlobals();
    await rm(workdirRoot, { recursive: true, force: true });
  });

  it('writes plain vars to input/env.json with original keys and injects sanitised SECONDLOOP_ENV_* names with collision suffixes', async () => {
    const state: FakeDockerState = { running: true, exitCode: 0, specs: [] };
    const docker = fakeDocker(state);
    sandbox = createSelfhostSandbox({
      docker,
      workdirRoot,
      image: 'secondloop-sandbox:test',
      limits: { memoryMb: 128, cpus: 0.5, pidsLimit: 64 },
      publicBaseUrl: 'http://control.test',
      pollIntervalMs: 10,
    });
    const plainEnv = {
      '飞书-群名': '运营群',
      'A-B': 'hyphen',
      A_B: 'underscore',
      api_key: 'api-plain-value',
    };
    await sandbox.dispatchSkillJob((await dispatchParams({ plainEnv })) as never);

    const spec = state.specs[0]!;
    const env = spec.env;
    expect(env['SECONDLOOP_ENV_FEISHU_GROUP_NAME']).toBeUndefined(); // Chinese key collapses elsewhere
    expect(env['SECONDLOOP_ENV_A_B']).toBe('hyphen');
    expect(env['SECONDLOOP_ENV_A_B_2']).toBe('underscore');
    expect(env['SECONDLOOP_ENV_API_KEY']).toBe('api-plain-value');

    const dir = spec.workspaceDir;
    const envJson = JSON.parse(await readFile(join(dir, 'input', 'env.json'), 'utf8')) as Record<string, string>;
    expect(envJson).toEqual(plainEnv);

    // No unreferenced secret channel is created for a plain-only job.
    expect(Object.keys(env).filter((key) => key.startsWith('SECRET_PARAM_'))).toEqual([]);
    await expect(stat(join(dir, 'input', 'secrets'))).rejects.toThrow();
  });

  it('delivers an explicitly referenced secret only via SECRET_PARAM_/input/secrets, scrubs logs/artifacts and deletes it on finish()', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 204 })));
    const secret = 'explicit-secret-value-9876';
    const state: FakeDockerState = {
      running: true,
      exitCode: 0,
      specs: [],
      artifact: { path: 'note.md', content: `# Note\nsecret=${secret}\n` },
      logsSuffix: `\nleaked ${secret}`,
    };
    const docker = fakeDocker(state);
    const storage = storageStub();
    sandbox = createSelfhostSandbox({
      docker,
      workdirRoot,
      image: 'secondloop-sandbox:test',
      limits: { memoryMb: 128, cpus: 0.5, pidsLimit: 64 },
      publicBaseUrl: 'http://control.test',
      pollIntervalMs: 10,
      storage: storage as never,
    });

    await sandbox.dispatchSkillJob(
      (await dispatchParams({
        plainEnv: { FEISHU_GROUP_NAME: '运营群' },
        secretParams: { FEISHU_WEBHOOK_SECRET: secret },
        effectiveConfig: {
          objective: '使用 {{env:FEISHU_WEBHOOK_SECRET}} 发到 {{env:FEISHU_GROUP_NAME}}',
        },
      })) as never,
    );

    const spec = state.specs[0]!;
    const dir = spec.workspaceDir;
    expect(spec.env['SECRET_PARAM_FEISHU_WEBHOOK_SECRET']).toBe(secret);
    expect(spec.env['SECONDLOOP_ENV_FEISHU_GROUP_NAME']).toBe('运营群');
    expect(await readFile(join(dir, 'input', 'secrets', 'FEISHU_WEBHOOK_SECRET'), 'utf8')).toBe(
      secret,
    );

    // Secret never appears in env.json or the prompt; the prompt gets a controlled-read hint.
    const envJson = await readFile(join(dir, 'input', 'env.json'), 'utf8');
    expect(envJson).not.toContain(secret);
    expect(JSON.parse(envJson)).toEqual({ FEISHU_GROUP_NAME: '运营群' });
    const prompt = await readFile(join(dir, 'prompt.txt'), 'utf8');
    expect(prompt).not.toContain(secret);
    expect(prompt).toContain('SECRET_PARAM_FEISHU_WEBHOOK_SECRET');
    expect(prompt).not.toContain(secret);
    expect(prompt).toContain('运营群');

    // Finish the fake container: secret files are deleted, logs/artifacts are scrubbed.
    state.running = false;
    await waitFor(async () => {
      try {
        await stat(join(dir, 'input', 'secrets'));
        return false;
      } catch {
        return storage.objects.size > 0;
      }
    });
    await expect(stat(join(dir, 'input', 'secrets'))).rejects.toThrow();
    const containerLog = await readFile(join(dir, 'container.log'), 'utf8');
    expect(containerLog).not.toContain(secret);
    expect(containerLog).toContain('***');
    const stored = [...storage.objects.values()][0]!;
    const storedText = Buffer.from(stored).toString('utf8');
    expect(storedText).not.toContain(secret);
    expect(storedText).toContain('***');
  });

  it('never forwards host process.env or arbitrary docker env keys', async () => {
    const previousSecret = process.env['HOST_CUSTOM_SENSITIVE'];
    const previousTrace = process.env['SECONDLOOP_DEBUG_TOOLTRACE'];
    process.env['HOST_CUSTOM_SENSITIVE'] = 'host-only-secret-value-4321';
    process.env['SECONDLOOP_DEBUG_TOOLTRACE'] = '1';
    try {
      const state: FakeDockerState = { running: true, exitCode: 0, specs: [] };
      sandbox = createSelfhostSandbox({
        docker: fakeDocker(state),
        workdirRoot,
        image: 'secondloop-sandbox:test',
        limits: { memoryMb: 128, cpus: 0.5, pidsLimit: 64 },
        publicBaseUrl: 'http://control.test',
        pollIntervalMs: 10,
      });
      await sandbox.dispatchSkillJob((await dispatchParams({ plainEnv: { SAFE: 'ok' } })) as never);
      const spec = state.specs[0]!;
      const serialised = JSON.stringify(spec.env);
      expect(serialised).not.toContain('host-only-secret-value-4321');
      expect(serialised).not.toContain('HOST_CUSTOM_SENSITIVE');
      expect(spec.env).not.toHaveProperty('SECONDLOOP_DEBUG_TOOLTRACE');
      expect(spec.env).not.toHaveProperty('PATH');

      const filtered = containerEnvEntries({
        SECONDLOOP_WORKSPACE_DIR: '/workspace',
        SECONDLOOP_ENV_SAFE: 'ok',
        SECRET_PARAM_KEY: 'v',
        BROWSER_CDP_TOKEN: 't',
        HOST_CUSTOM_SENSITIVE: 'leak',
        PATH: '/usr/bin',
        AWS_SECRET_ACCESS_KEY: 'leak',
      });
      expect(Object.fromEntries(filtered)).toEqual({
        SECONDLOOP_WORKSPACE_DIR: '/workspace',
        SECONDLOOP_ENV_SAFE: 'ok',
        SECRET_PARAM_KEY: 'v',
        BROWSER_CDP_TOKEN: 't',
      });
    } finally {
      if (previousSecret === undefined) delete process.env['HOST_CUSTOM_SENSITIVE'];
      else process.env['HOST_CUSTOM_SENSITIVE'] = previousSecret;
      if (previousTrace === undefined) delete process.env['SECONDLOOP_DEBUG_TOOLTRACE'];
      else process.env['SECONDLOOP_DEBUG_TOOLTRACE'] = previousTrace;
    }
  });
});

// --- Gateway 3A + Browser Agent plain env manifest --------------------------------

const GATEWAY_SECRET = 'gateway-test-signing-secret';

const SNAPSHOT: BrowserPageSnapshot = {
  url: 'https://www.douyin.com/video/1',
  title: 'Douyin',
  accessibilityTree: 'page text',
  elements: [],
};

interface GatewayProviderState {
  gotoUrls: string[];
  injected: Array<{ state: SerializedBrowserState; targetUrl?: string }>;
  statuses: BrowserSessionStatus[];
  extractContent: string;
}

function gatewayProvider(state: GatewayProviderState): BrowserProviderPort {
  const handle: BrowserSessionHandle = {
    sessionId: 'sess-3a',
    providerKind: 'selfhost_playwright',
    workspaceId: 'ws-1',
    ownerActorId: 'actor-1',
    mode: 'automation',
    status: 'active',
    allowedDomains: [],
    viewport: { width: 1280, height: 800 },
    providerSessionRef: 'container-1',
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  return {
    async createSession() {
      return handle;
    },
    async getSession() {
      return null;
    },
    async releaseSession() {},
    async setSessionStatus(_sessionId: string, status: BrowserSessionStatus) {
      state.statuses.push(status);
    },
    async exportState() {
      return {
        schemaVersion: 1,
        storageState: { cookies: [], origins: [] },
        sessionStorageByOrigin: {},
        capturedAt: 'exported',
      };
    },
    async issueLiveViewTicket(params: { sessionId: string; interactive: boolean }) {
      return {
        ticket: 'tkt',
        sessionId: params.sessionId,
        embedUrl: '/live',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        interactive: params.interactive,
      };
    },
    async goto(_sessionId: string, url: string) {
      state.gotoUrls.push(url);
      return { url, title: 'Douyin' };
    },
    async snapshot() {
      return SNAPSHOT;
    },
    async click() {
      return { url: SNAPSHOT.url, title: SNAPSHOT.title };
    },
    async fill() {
      return { url: SNAPSHOT.url, title: SNAPSHOT.title };
    },
    async extract() {
      return { content: state.extractContent, truncated: false, url: SNAPSHOT.url };
    },
    async injectState(_sessionId: string, injected: SerializedBrowserState, options?: { targetUrl?: string }) {
      state.injected.push({ state: injected, ...(options?.targetUrl === undefined ? {} : { targetUrl: options.targetUrl }) });
    },
  } as unknown as BrowserProviderPort;
}

function browserAccount(
  profileKey: string,
  alias: string,
  status: BrowserAccountEnvironment['status'] = 'active',
  legacyAuto = false,
): BrowserAccountEnvironment {
  return {
    profileKey,
    alias,
    workspaceId: 'ws-1',
    ownerActorId: 'actor-1',
    domainBindings: ['douyin.com'],
    status,
    loginMethod: 'interactive_local',
    legacyAuto,
    stateVersion: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function stateFor(tag: string): SerializedBrowserState {
  return {
    schemaVersion: 1,
    storageState: { cookies: [], origins: [] },
    sessionStorageByOrigin: {},
    capturedAt: tag,
  };
}

function gatewayProfileStore(tagByKey: Record<string, string>) {
  return {
    listProfiles: async () => [],
    getProfile: async () => null,
    upsertProfile: async () => {
      throw new Error('not used');
    },
    loadDecryptedState: async (_ws: string, actorId: string, profileKey: string) => {
      const tag = tagByKey[profileKey];
      if (tag === undefined) return null;
      return {
        profile: {
          id: `id-${profileKey}`,
          workspaceId: 'ws-1',
          ownerActorId: actorId,
          profileKey,
          displayName: profileKey,
          startUrl: 'https://www.douyin.com/',
          allowedDomains: [],
          status: 'active' as const,
          stateVersion: 1,
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
        state: stateFor(tag),
      };
    },
    saveEncryptedState: async () => {
      throw new Error('not used');
    },
    markStatus: async () => undefined,
    deleteProfile: async () => undefined,
  };
}

function callTool(
  gateway: ReturnType<typeof createBrowserMcpGateway>,
  token: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<Response> {
  return gateway.handleHttpRequest(
    new Request('http://gateway.local/mcp', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    }),
  );
}

async function toolResult(response: Response): Promise<{ text: string; isError: boolean }> {
  const body = (await response.json()) as {
    result?: { content?: Array<{ type: string; text?: string }>; isError?: boolean };
  };
  const first = body.result?.content?.[0];
  return { text: first?.text ?? '', isError: body.result?.isError === true };
}

function issueGatewayToken(
  gateway: ReturnType<typeof createBrowserMcpGateway>,
  extra: Record<string, unknown> = {},
): string {
  return gateway.issueToken({
    actorId: 'actor-1',
    workspaceId: 'ws-1',
    runId: 'run-1',
    nodeId: 'node-1',
    attempt: 1,
    allowedDomains: [],
    ...extra,
  }).token;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('browser gateway 3A account fail-closed runtime (Issue #47 §3)', () => {
  it('parks account_selection for >=2 accounts on the same domain instead of picking latest', async () => {
    const state: GatewayProviderState = { gotoUrls: [], injected: [], statuses: [], extractContent: 'ok' };
    const checkpoints: BrowserCheckpoint[] = [];
    const resolveSiteSession = vi.fn(async () => ({
      profileKey: 'auto.douyin.com',
      state: stateFor('auto'),
    }));
    let gateway: ReturnType<typeof createBrowserMcpGateway>;
    gateway = createBrowserMcpGateway({
      provider: gatewayProvider(state),
      signingSecret: GATEWAY_SECRET,
      profileStore: gatewayProfileStore({ 'douyin-main': 'main', 'douyin-test': 'test' }),
      resolveSiteSession,
      browserAccount: {
        list: async () => [browserAccount('douyin-main', '抖音主号'), browserAccount('douyin-test', '抖音测试号')],
        describe: async () => null,
      } as never,
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
        if ((checkpoint.checkpointKind as string) === 'account_selection') {
          setTimeout(() => {
            gateway.resolveInterruption('sess-3a', checkpoint.checkpointId, 'resumed', {
              selectedProfileKey: 'douyin-main',
            });
          }, 0);
        }
      },
    });
    const token = issueGatewayToken(gateway);
    const response = await callTool(gateway, token, 'browser_goto', {
      url: 'https://www.douyin.com/video/1',
    });
    const result = await toolResult(response);
    expect(result.isError).toBe(false);
    const selection = checkpoints.find((cp) => (cp.checkpointKind as string) === 'account_selection');
    expect(selection).toBeDefined();
    expect((selection as unknown as { candidates?: Array<{ profileKey: string; alias: string }> }).candidates).toEqual([
      expect.objectContaining({ profileKey: 'douyin-main', alias: '抖音主号' }),
      expect.objectContaining({ profileKey: 'douyin-test', alias: '抖音测试号' }),
    ]);
    // Never silently picked the legacy auto/latest site session.
    expect(resolveSiteSession).not.toHaveBeenCalled();
    expect(state.injected).toHaveLength(1);
    expect(state.injected[0]?.state.capturedAt).toBe('main');
    expect(state.injected[0]?.targetUrl).toBe('https://www.douyin.com/video/1');
    expect(state.gotoUrls).toEqual(['https://www.douyin.com/video/1']);

    // A second navigation to the same domain on the same session reuses the chosen account
    // instead of parking the selection checkpoint again.
    const second = await toolResult(
      await callTool(gateway, token, 'browser_goto', { url: 'https://www.douyin.com/video/2' }),
    );
    expect(second.isError).toBe(false);
    expect(checkpoints.filter((cp) => (cp.checkpointKind as string) === 'account_selection')).toHaveLength(1);
    expect(state.injected).toHaveLength(1);
    expect(state.gotoUrls).toEqual([
      'https://www.douyin.com/video/1',
      'https://www.douyin.com/video/2',
    ]);
  });

  it('keeps auto-continuing when a domain has exactly one active account', async () => {
    const state: GatewayProviderState = { gotoUrls: [], injected: [], statuses: [], extractContent: 'ok' };
    const checkpoints: BrowserCheckpoint[] = [];
    const resolveSiteSession = vi.fn(async () => ({
      profileKey: 'douyin-main',
      state: stateFor('sole'),
    }));
    const gateway = createBrowserMcpGateway({
      provider: gatewayProvider(state),
      signingSecret: GATEWAY_SECRET,
      resolveSiteSession,
      browserAccount: {
        list: async () => [browserAccount('douyin-main', '抖音主号')],
        describe: async () => null,
      } as never,
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
    });
    const token = issueGatewayToken(gateway);
    const result = await toolResult(
      await callTool(gateway, token, 'browser_goto', { url: 'https://www.douyin.com/video/1' }),
    );
    expect(result.isError).toBe(false);
    expect(checkpoints).toEqual([]);
    expect(resolveSiteSession).toHaveBeenCalledTimes(1);
    expect(state.injected).toHaveLength(1);
    expect(state.injected[0]?.state.capturedAt).toBe('sole');
    expect(state.gotoUrls).toEqual(['https://www.douyin.com/video/1']);
  });

  it('guides a pending_login sole account to interactive login without silent anonymous navigation', async () => {
    const state: GatewayProviderState = { gotoUrls: [], injected: [], statuses: [], extractContent: 'ok' };
    const checkpoints: BrowserCheckpoint[] = [];
    let gateway: ReturnType<typeof createBrowserMcpGateway>;
    gateway = createBrowserMcpGateway({
      provider: gatewayProvider(state),
      signingSecret: GATEWAY_SECRET,
      resolveSiteSession: async () => null,
      browserAccount: {
        list: async () => [browserAccount('douyin-pending', '抖音新号', 'pending_login')],
        describe: async () => browserAccount('douyin-pending', '抖音新号', 'pending_login'),
      } as never,
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
        if (checkpoint.checkpointKind === 'browser_login') {
          setTimeout(() => {
            gateway.resolveInterruption('sess-3a', checkpoint.checkpointId, 'resumed');
          }, 0);
        }
      },
    });
    const token = issueGatewayToken(gateway);
    const result = await toolResult(
      await callTool(gateway, token, 'browser_goto', { url: 'https://www.douyin.com/video/1' }),
    );
    expect(result.isError).toBe(false);
    const login = checkpoints.find((cp) => cp.checkpointKind === 'browser_login');
    expect(login).toBeDefined();
    expect(login?.profileKey).toBe('douyin-pending');
    expect((login as unknown as { hint?: string }).hint).toContain('抖音新号');
    expect(state.gotoUrls).toEqual(['https://www.douyin.com/video/1']);
  });

  it('does not block when the target has no known registrable domain (no targetUrl case)', async () => {
    const state: GatewayProviderState = { gotoUrls: [], injected: [], statuses: [], extractContent: 'ok' };
    const checkpoints: BrowserCheckpoint[] = [];
    const gateway = createBrowserMcpGateway({
      provider: gatewayProvider(state),
      signingSecret: GATEWAY_SECRET,
      resolveSiteSession: async () => null,
      browserAccount: {
        list: async () => [browserAccount('douyin-main', '抖音主号'), browserAccount('douyin-test', '抖音测试号')],
        describe: async () => null,
      } as never,
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(checkpoint);
      },
    });
    const token = issueGatewayToken(gateway);
    const result = await toolResult(
      await callTool(gateway, token, 'browser_goto', { url: 'http://127.0.0.1:5174/' }),
    );
    expect(result.isError).toBe(false);
    expect(checkpoints).toEqual([]);
    expect(state.gotoUrls).toEqual(['http://127.0.0.1:5174/']);
  });

  it('surfaces the resolved plain variable manifest to the Browser Agent and scrubs tool results', async () => {
    const state: GatewayProviderState = {
      gotoUrls: [],
      injected: [],
      statuses: [],
      extractContent: 'leaked tops-secret-value-1234 here',
    };
    const gateway = createBrowserMcpGateway({
      provider: gatewayProvider(state),
      signingSecret: GATEWAY_SECRET,
    });
    const token = issueGatewayToken(gateway, {
      plainEnv: { FEISHU_GROUP_NAME: '运营群' },
    });
    const init = await gateway.handleHttpRequest(
      new Request('http://gateway.local/mcp', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
      }),
    );
    const initBody = (await init.json()) as { result?: { instructions?: string } };
    expect(initBody.result?.instructions).toContain('FEISHU_GROUP_NAME=运营群');

    registerRunSecret('run-1', 'tops-secret-value-1234');
    try {
      const { text } = await toolResult(await callTool(gateway, token, 'browser_extract'));
      expect(text).not.toContain('tops-secret-value-1234');
      expect(text).toContain('***');
    } finally {
      clearRunSecrets('run-1');
    }
    await sleep(0);
  });
});
