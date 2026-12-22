import { describe, expect, it, vi } from 'vitest';
import type {
  BrowserPageSnapshot,
  BrowserProfileSummary,
  BrowserProviderPort,
  BrowserSessionHandle,
  BrowserSessionStatus,
  CreateBrowserSessionParams,
  SerializedBrowserState,
} from '@secondloop/core';
import {
  createBrowserMcpGateway,
  normalizeTrustCookieDomain,
  sanitizeTrustCookieDomains,
  TRUST_COOKIE_DOMAIN_MAX_LENGTH,
} from '../src/browser-mcp-gateway.js';

/**
 * Issue #57 M3 final wiring: the site rule's `trustCookieDomains` travels from the signed step
 * token to `CreateBrowserSessionParams.trustCookieDomains`, resolved by the session's actual
 * target domain, and never from agent/front-end input. Also covers the new
 * `markChallengeWatch` gateway seam.
 */

const SECRET = 'unit-test-signing-secret';

function handleFor(sessionId: string, params: CreateBrowserSessionParams): BrowserSessionHandle {
  return {
    sessionId,
    providerKind: 'selfhost_playwright',
    workspaceId: params.workspaceId,
    ownerActorId: params.ownerActorId,
    mode: params.mode,
    status: 'active',
    allowedDomains: params.allowedDomains,
    viewport: { width: 1280, height: 800 },
    providerSessionRef: 'container-1',
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
}

interface ProviderCapture {
  created: CreateBrowserSessionParams[];
  trustUpdates: Array<{ sessionId: string; domains: readonly string[] }>;
  handles: Map<string, BrowserSessionHandle>;
}

function fakeProvider(): { provider: BrowserProviderPort; capture: ProviderCapture } {
  const capture: ProviderCapture = { created: [], trustUpdates: [], handles: new Map() };
  let counter = 0;
  const snapshot: BrowserPageSnapshot = {
    url: 'https://www.douyin.com/video/1',
    title: 'Douyin',
    accessibilityTree: '',
    elements: [],
  };
  const provider = {
    async createSession(params: CreateBrowserSessionParams): Promise<BrowserSessionHandle> {
      counter += 1;
      capture.created.push(params);
      const handle = handleFor(`sess-${String(counter)}`, params);
      capture.handles.set(handle.sessionId, handle);
      return handle;
    },
    async getSession(sessionId: string): Promise<BrowserSessionHandle | null> {
      return capture.handles.get(sessionId) ?? null;
    },
    async releaseSession(sessionId: string): Promise<void> {
      capture.handles.delete(sessionId);
    },
    async setSessionStatus(sessionId: string, status: BrowserSessionStatus): Promise<void> {
      const handle = capture.handles.get(sessionId);
      if (handle !== undefined) handle.status = status;
    },
    setTrustCookieDomains(sessionId: string, domains: readonly string[]): void {
      capture.trustUpdates.push({ sessionId, domains: [...domains] });
    },
    async exportState(): Promise<SerializedBrowserState> {
      return {
        schemaVersion: 1,
        storageState: { cookies: [], origins: [] },
        sessionStorageByOrigin: {},
        capturedAt: new Date().toISOString(),
      };
    },
    async issueLiveViewTicket(params: { sessionId: string; interactive: boolean }) {
      return {
        ticket: 'tkt',
        sessionId: params.sessionId,
        embedUrl: `/api/browser/sessions/${params.sessionId}/live-view?ticket=tkt`,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        interactive: params.interactive,
      };
    },
    async goto(_sessionId: string, url: string) {
      return { url, title: 'Page' };
    },
    async snapshot() {
      return snapshot;
    },
    async click() {
      return { url: snapshot.url, title: snapshot.title };
    },
    async fill() {
      return { url: snapshot.url, title: snapshot.title };
    },
    async extract() {
      return { content: 'ok', truncated: false, url: snapshot.url };
    },
  } as unknown as BrowserProviderPort;
  return { provider, capture };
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

function profileStoreWith(startUrl: string) {
  const profile: BrowserProfileSummary = {
    id: 'profile-1',
    workspaceId: 'ws-1',
    ownerActorId: 'actor-1',
    profileKey: 'site-douyin',
    displayName: 'douyin',
    startUrl,
    allowedDomains: ['douyin.com'],
    status: 'active',
    stateVersion: 1,
    updatedAt: new Date().toISOString(),
  };
  return {
    async loadDecryptedState() {
      return { profile, state: null };
    },
  };
}

describe('trustCookieDomains validation', () => {
  it('accepts only bare lowercase domain names within the length limit', () => {
    expect(normalizeTrustCookieDomain('ByTeDance.com')).toBe('bytedance.com');
    expect(normalizeTrustCookieDomain('  snssdk.com  ')).toBe('snssdk.com');
    expect(normalizeTrustCookieDomain('*.douyin.com')).toBeNull();
    expect(normalizeTrustCookieDomain('douyin.com*')).toBeNull();
    expect(normalizeTrustCookieDomain('https://douyin.com')).toBeNull();
    expect(normalizeTrustCookieDomain('douyin.com:443')).toBeNull();
    expect(normalizeTrustCookieDomain('douyin.com/path')).toBeNull();
    expect(normalizeTrustCookieDomain('user@douyin.com')).toBeNull();
    expect(normalizeTrustCookieDomain('.douyin.com')).toBeNull();
    expect(normalizeTrustCookieDomain('localhost')).toBeNull();
    expect(normalizeTrustCookieDomain('')).toBeNull();
    expect(normalizeTrustCookieDomain(42)).toBeNull();
    expect(normalizeTrustCookieDomain(`${'a'.repeat(TRUST_COOKIE_DOMAIN_MAX_LENGTH)}.com`)).toBeNull();
  });

  it('filters invalid entries, deduplicates and reports each rejected entry', () => {
    const rejected: unknown[] = [];
    const out = sanitizeTrustCookieDomains(
      ['bytedance.com', 'BYTEDANCE.com', '*.evil.com', null, 'ok.example.com', 'bad domain'],
      (entry) => rejected.push(entry),
    );
    expect(out).toEqual(['bytedance.com', 'ok.example.com']);
    expect(rejected).toEqual(['*.evil.com', null, 'bad domain']);
    expect(sanitizeTrustCookieDomains('not-an-array')).toEqual([]);
  });
});

describe('gateway trustCookieDomains pass-through', () => {
  it('passes the matching rule list to createSession when the profile startUrl names the site', async () => {
    const { provider, capture } = fakeProvider();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const gateway = createBrowserMcpGateway({
        provider,
        signingSecret: SECRET,
        profileStore: profileStoreWith('https://www.douyin.com/video/1') as never,
      });
      const issue = (runId: string) =>
        gateway.issueToken({
          actorId: 'actor-1',
          workspaceId: 'ws-1',
          runId,
          nodeId: 'node-1',
          attempt: 1,
          profileKey: 'site-douyin',
          profileBinding: 'explicit',
          allowedDomains: [],
          trustCookieDomainsByPattern: {
            'douyin.com': ['ByTeDance.com', '*.evil.com', 'ok.example.com', 'bad domain'],
            'other.com': ['other-cdn.com'],
          },
        }).token;

      await callTool(gateway, issue('run-1'), 'browser_snapshot');
      expect(capture.created).toHaveLength(1);
      expect(capture.created[0]?.trustCookieDomains).toEqual(['bytedance.com', 'ok.example.com']);

      // A second session re-validates the same bad entries: each unique bad value warns once.
      await callTool(gateway, issue('run-2'), 'browser_snapshot');
      expect(capture.created).toHaveLength(2);
      expect(capture.created[1]?.trustCookieDomains).toEqual(['bytedance.com', 'ok.example.com']);
      expect(warn).toHaveBeenCalledTimes(2);
      expect(warn.mock.calls.map((call) => String(call[0])).join('\n')).not.toContain('ByTeDance');
    } finally {
      warn.mockRestore();
    }
  });

  it('resolves at the first goto when the session had no profile start URL, and never from tool args', async () => {
    const { provider, capture } = fakeProvider();
    const gateway = createBrowserMcpGateway({ provider, signingSecret: SECRET });
    const { token } = gateway.issueToken({
      actorId: 'actor-1',
      workspaceId: 'ws-1',
      runId: 'run-1',
      nodeId: 'node-1',
      attempt: 1,
      allowedDomains: [],
      trustCookieDomainsByPattern: {
        'douyin.com': ['bytedance.com'],
        'other.com': ['other-cdn.com'],
      },
    });

    await callTool(gateway, token, 'browser_snapshot');
    expect(capture.created).toHaveLength(1);
    expect(capture.created[0]?.trustCookieDomains).toBeUndefined();
    expect(capture.trustUpdates).toEqual([]);

    await callTool(gateway, token, 'browser_goto', {
      url: 'https://www.douyin.com/video/2',
      // An agent-supplied allowlist must be ignored: only the signed claims count.
      trustCookieDomains: ['evil.com'],
    });
    expect(capture.trustUpdates).toEqual([{ sessionId: 'sess-1', domains: ['bytedance.com'] }]);

    await callTool(gateway, token, 'browser_goto', { url: 'https://www.other.com/home' });
    expect(capture.trustUpdates.at(-1)).toEqual({
      sessionId: 'sess-1',
      domains: ['other-cdn.com'],
    });

    // Repeating the same site does not re-apply an identical allowlist.
    const updatesBefore = capture.trustUpdates.length;
    await callTool(gateway, token, 'browser_goto', { url: 'https://www.other.com/next' });
    expect(capture.trustUpdates).toHaveLength(updatesBefore);
    expect(JSON.stringify(capture.created)).not.toContain('evil.com');
  });

  it('merges the legacy flat trustCookieDomains list with the matching pattern list', async () => {
    const { provider, capture } = fakeProvider();
    const gateway = createBrowserMcpGateway({
      provider,
      signingSecret: SECRET,
      profileStore: profileStoreWith('https://www.douyin.com/video/1') as never,
    });
    const { token } = gateway.issueToken({
      actorId: 'actor-1',
      workspaceId: 'ws-1',
      runId: 'run-1',
      nodeId: 'node-1',
      attempt: 1,
      profileKey: 'site-douyin',
      profileBinding: 'explicit',
      allowedDomains: [],
      trustCookieDomains: ['legacy.example.com', 'bytedance.com'],
      trustCookieDomainsByPattern: { 'douyin.com': ['bytedance.com', 'snssdk.com'] },
    });
    await callTool(gateway, token, 'browser_snapshot');
    expect(capture.created[0]?.trustCookieDomains).toEqual([
      'legacy.example.com',
      'bytedance.com',
      'snssdk.com',
    ]);
  });

  it('markChallengeWatch flags a live session and reports unknown ids', async () => {
    const { provider } = fakeProvider();
    const gateway = createBrowserMcpGateway({ provider, signingSecret: SECRET });
    const { token } = gateway.issueToken({
      actorId: 'actor-1',
      workspaceId: 'ws-1',
      runId: 'run-1',
      nodeId: 'node-1',
      attempt: 1,
      allowedDomains: [],
    });
    await callTool(gateway, token, 'browser_snapshot');
    const live = gateway.listSessions();
    expect(live).toHaveLength(1);
    expect(gateway.markChallengeWatch(live[0]!.sessionId, 'aggressive')).toBe(true);
    expect(gateway.markChallengeWatch('no-such-session')).toBe(false);
  });
});
