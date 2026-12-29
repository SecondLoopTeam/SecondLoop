import { describe, expect, it, vi } from 'vitest';
import type {
  BrowserAccountEnvironment,
  BrowserCheckpoint,
  BrowserPageSnapshot,
  BrowserProviderPort,
  BrowserSessionHandle,
  BrowserSessionStatus,
  SerializedBrowserState,
} from '@secondloop/core';
import { createBrowserMcpGateway } from '../src/browser-mcp-gateway.js';
import { clearRunSecrets, registerRunSecret } from '../src/secret-registry.js';

/**
 * Browser gateway 3A account fail-closed runtime (Issue #47 §3), restored Docker-free.
 *
 * With >=2 active accounts on one domain the gateway must park `account_selection` instead of
 * silently picking the legacy auto/latest session; a single active account keeps auto-continuing,
 * a pending_login sole account is guided to interactive login, an unknown registrable domain is
 * not blocked, and the resolved plain-variable manifest reaches the Browser Agent while tool
 * results are scrubbed for registered secrets.
 */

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
    providerSessionRef: 'local-session-1',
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
    async injectState(
      _sessionId: string,
      injected: SerializedBrowserState,
      options?: { targetUrl?: string },
    ) {
      state.injected.push({
        state: injected,
        ...(options?.targetUrl === undefined ? {} : { targetUrl: options.targetUrl }),
      });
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
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args },
      }),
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
        list: async () => [
          browserAccount('douyin-main', '抖音主号'),
          browserAccount('douyin-test', '抖音测试号'),
        ],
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
    expect(
      (selection as unknown as { candidates?: Array<{ profileKey: string; alias: string }> }).candidates,
    ).toEqual([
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
        list: async () => [
          browserAccount('douyin-main', '抖音主号'),
          browserAccount('douyin-test', '抖音测试号'),
        ],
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
