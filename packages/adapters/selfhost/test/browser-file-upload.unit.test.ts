import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type {
  BrowserProviderPort,
  BrowserSessionHandle,
  SerializedBrowserState,
} from '@secondloop/core';
import {
  createBrowserMcpGateway,
  type ResolveSharedAssetPaths,
} from '../src/browser-mcp-gateway.js';
import {
  isAllowedUploadHostPath,
  resolveAllowedUploadPaths,
} from '../src/browser-provider.js';

/**
 * Issue #33 `browser_file_upload`: the tool is registered, rejects a host path / traversal /
 * empty list, maps a sandbox shared-asset path to a host file through the injected resolver,
 * and delegates the mapped host paths to the provider's `setInputFiles` capability.
 */

const SECRET = 'unit-test-signing-secret';

function handle(params: { workspaceId: string; ownerActorId: string }): BrowserSessionHandle {
  return {
    sessionId: 'sess-upload',
    providerKind: 'selfhost_playwright',
    workspaceId: params.workspaceId,
    ownerActorId: params.ownerActorId,
    mode: 'automation',
    status: 'active',
    allowedDomains: ['example.com'],
    viewport: { width: 1280, height: 800 },
    providerSessionRef: 'container-1',
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
}

function fakeProvider(setInputFiles?: ReturnType<typeof vi.fn>): BrowserProviderPort {
  return {
    async createSession(params: Parameters<BrowserProviderPort['createSession']>[0]) {
      return handle(params);
    },
    async getSession() {
      return null;
    },
    async releaseSession() {},
    async setSessionStatus() {},
    async exportState(): Promise<SerializedBrowserState> {
      return {
        schemaVersion: 1,
        storageState: { cookies: [], origins: [] },
        sessionStorageByOrigin: {},
        capturedAt: new Date().toISOString(),
      };
    },
    async issueLiveViewTicket(
      params: Parameters<BrowserProviderPort['issueLiveViewTicket']>[0],
    ) {
      return {
        ticket: 'tkt',
        sessionId: params.sessionId,
        embedUrl: '/live',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        interactive: params.interactive,
      };
    },
    async goto() {
      return { url: 'https://example.com', title: 'Example' };
    },
    async snapshot() {
      return { url: 'https://example.com', title: 'Example', elements: [], accessibilityTree: '' };
    },
    async click() {
      return { url: 'https://example.com', title: 'Example' };
    },
    async fill() {
      return { url: 'https://example.com', title: 'Example' };
    },
    async extract() {
      return { content: '', truncated: false, url: 'https://example.com' };
    },
    ...(setInputFiles === undefined ? {} : { setInputFiles }),
  } as unknown as BrowserProviderPort;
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

async function toolText(response: Response): Promise<{ text: string; isError: boolean }> {
  const body = (await response.json()) as {
    result?: { content?: Array<{ type: string; text?: string }>; isError?: boolean };
  };
  return { text: body.result?.content?.[0]?.text ?? '', isError: body.result?.isError === true };
}

function issue(gateway: ReturnType<typeof createBrowserMcpGateway>): string {
  return gateway.issueToken({
    actorId: 'actor-1',
    workspaceId: 'ws-1',
    runId: 'run-1',
    nodeId: 'node-1',
    attempt: 1,
    allowedDomains: ['example.com'],
  }).token;
}

describe('browser_file_upload', () => {
  it('is listed in tools/list', async () => {
    const gateway = createBrowserMcpGateway({
      provider: fakeProvider(),
      signingSecret: SECRET,
    });
    const token = issue(gateway);
    const response = await gateway.handleHttpRequest(
      new Request('http://gateway.local/mcp', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      }),
    );
    const body = (await response.json()) as { result?: { tools?: Array<{ name: string }> } };
    expect(body.result?.tools?.some((tool) => tool.name === 'browser_file_upload')).toBe(true);
  });

  it('maps a sandbox shared-asset path to a host path and delegates it to setInputFiles', async () => {
    const setInputFiles = vi.fn(async () => ({ url: 'https://example.com', title: 'Example' }));
    const resolveSharedAssetPaths = vi.fn<ResolveSharedAssetPaths>(async ({ sandboxPaths }) =>
      sandboxPaths.map((path) => `/host/storage/ws-1/shared/${path.split('/').pop()}`),
    );
    const gateway = createBrowserMcpGateway({
      provider: fakeProvider(setInputFiles),
      signingSecret: SECRET,
      resolveSharedAssetPaths,
    });
    const { text, isError } = await toolText(
      await callTool(gateway, issue(gateway), 'browser_file_upload', {
        selector: 'input[type=file]',
        paths: ['/workspace/input/shared/Logo.png'],
      }),
    );

    expect(isError).toBe(false);
    expect(resolveSharedAssetPaths).toHaveBeenCalledTimes(1);
    expect(resolveSharedAssetPaths.mock.calls[0]?.[0]).toMatchObject({
      workspaceId: 'ws-1',
      runId: 'run-1',
      nodeId: 'node-1',
      sandboxPaths: ['/workspace/input/shared/Logo.png'],
    });
    expect(setInputFiles).toHaveBeenCalledTimes(1);
    const call = setInputFiles.mock.calls[0] as unknown[];
    expect(call[1]).toMatchObject({ selector: 'input[type=file]' });
    // The provider receives the mapped host path, never the raw sandbox path.
    expect(call[2]).toEqual(['/host/storage/ws-1/shared/Logo.png']);
    expect(text).not.toContain('/workspace/input/shared/Logo.png');
    expect(text).not.toContain('/host/storage');
  });

  it('rejects a host path outside the sandbox workspace before resolving', async () => {
    const setInputFiles = vi.fn(async () => ({ url: 'x', title: 'x' }));
    const resolveSharedAssetPaths = vi.fn<ResolveSharedAssetPaths>(async () => ['/etc/passwd']);
    const gateway = createBrowserMcpGateway({
      provider: fakeProvider(setInputFiles),
      signingSecret: SECRET,
      resolveSharedAssetPaths,
    });
    const { text, isError } = await toolText(
      await callTool(gateway, issue(gateway), 'browser_file_upload', {
        paths: ['/etc/passwd'],
      }),
    );
    expect(isError).toBe(true);
    expect(text).toContain('拒绝');
    expect(resolveSharedAssetPaths).not.toHaveBeenCalled();
    expect(setInputFiles).not.toHaveBeenCalled();
  });

  it('rejects a traversal path even under /workspace', async () => {
    const setInputFiles = vi.fn(async () => ({ url: 'x', title: 'x' }));
    const gateway = createBrowserMcpGateway({
      provider: fakeProvider(setInputFiles),
      signingSecret: SECRET,
      resolveSharedAssetPaths: vi.fn<ResolveSharedAssetPaths>(async () => ['/x']),
    });
    const { isError } = await toolText(
      await callTool(gateway, issue(gateway), 'browser_file_upload', {
        paths: ['/workspace/../etc/passwd'],
      }),
    );
    expect(isError).toBe(true);
    expect(setInputFiles).not.toHaveBeenCalled();
  });

  it('requires a non-empty paths array', async () => {
    const setInputFiles = vi.fn(async () => ({ url: 'x', title: 'x' }));
    const gateway = createBrowserMcpGateway({
      provider: fakeProvider(setInputFiles),
      signingSecret: SECRET,
      resolveSharedAssetPaths: vi.fn<ResolveSharedAssetPaths>(async () => []),
    });
    const { isError } = await toolText(
      await callTool(gateway, issue(gateway), 'browser_file_upload', { paths: [] }),
    );
    expect(isError).toBe(true);
    expect(setInputFiles).not.toHaveBeenCalled();
  });

  it('returns a clear Chinese error when the sandbox path maps to no uploaded asset', async () => {
    const setInputFiles = vi.fn(async () => ({ url: 'x', title: 'x' }));
    const gateway = createBrowserMcpGateway({
      provider: fakeProvider(setInputFiles),
      signingSecret: SECRET,
      resolveSharedAssetPaths: vi.fn<ResolveSharedAssetPaths>(async () => {
        throw new Error('未找到共享素材「Ghost.png」对应的已上传文件，无法上传。');
      }),
    });
    const { text, isError } = await toolText(
      await callTool(gateway, issue(gateway), 'browser_file_upload', {
        paths: ['/workspace/input/shared/Ghost.png'],
      }),
    );
    expect(isError).toBe(true);
    expect(text).toContain('未找到共享素材');
    expect(setInputFiles).not.toHaveBeenCalled();
  });

  it('reports unsupported when the provider has no setInputFiles capability', async () => {
    const gateway = createBrowserMcpGateway({
      provider: fakeProvider(),
      signingSecret: SECRET,
      resolveSharedAssetPaths: vi.fn<ResolveSharedAssetPaths>(async () => ['/host/x']),
    });
    const { text, isError } = await toolText(
      await callTool(gateway, issue(gateway), 'browser_file_upload', {
        paths: ['/workspace/input/shared/Logo.png'],
      }),
    );
    expect(isError).toBe(true);
    expect(text).toContain('不支持');
  });

  it('reports unsupported when no shared-asset resolver is configured', async () => {
    const setInputFiles = vi.fn(async () => ({ url: 'x', title: 'x' }));
    const gateway = createBrowserMcpGateway({
      provider: fakeProvider(setInputFiles),
      signingSecret: SECRET,
    });
    const { text, isError } = await toolText(
      await callTool(gateway, issue(gateway), 'browser_file_upload', {
        paths: ['/workspace/input/shared/Logo.png'],
      }),
    );
    expect(isError).toBe(true);
    expect(text).toContain('未配置共享素材映射');
    expect(setInputFiles).not.toHaveBeenCalled();
  });
});

describe('isAllowedUploadHostPath', () => {
  const root = '/srv/secondloop/storage';

  it('accepts an absolute path inside an allowed root', () => {
    expect(isAllowedUploadHostPath(`${root}/ws-1/shared/Logo.png`, [root])).toBe(true);
  });

  it('rejects a sibling prefix that only shares the root string', () => {
    // `/srv/secondloop/storage-evil` starts with the root but is a different directory.
    expect(isAllowedUploadHostPath(`${root}-evil/x.png`, [root])).toBe(false);
  });

  it('rejects a path outside every allowed root', () => {
    expect(isAllowedUploadHostPath('/etc/passwd', [root])).toBe(false);
  });

  it('rejects a traversal that resolves outside the root', () => {
    expect(isAllowedUploadHostPath(`${root}/../etc/passwd`, [root])).toBe(false);
  });

  it('rejects a relative path or a NUL byte', () => {
    expect(isAllowedUploadHostPath('relative/x.png', [root])).toBe(false);
    expect(isAllowedUploadHostPath(`${root}/x\0.png`, [root])).toBe(false);
  });

  it('accepts nothing when no roots are configured', () => {
    expect(isAllowedUploadHostPath(`${root}/a.png`, [])).toBe(false);
  });
});

describe('resolveAllowedUploadPaths symlinked roots (P1-3)', () => {
  it('accepts a legitimate file under a symlinked root and rejects a symlink escaping it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sl-upload-'));
    try {
      const realDir = join(root, 'real-storage');
      await mkdir(realDir, { recursive: true });
      const linkDir = join(root, 'linked-storage');
      await symlink(realDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
      const file = join(linkDir, 'Logo.png');
      await writeFile(file, 'png');

      // `mkdtemp(join(tmpdir(), ...))` sits behind /var -> /private/var on macOS, so the file's
      // realpath differs from the configured root string: the asymmetry this pins.
      const accepted = await resolveAllowedUploadPaths([file], [linkDir]);
      expect(accepted).toEqual([await realpath(file)]);

      const escape = join(linkDir, 'escape.png');
      const outsideFile = join(root, 'outside-target.png');
      await writeFile(outsideFile, 'outside');
      try {
        await symlink(outsideFile, escape);
      } catch (error) {
        // GitHub's Windows runners may lack file-symlink privilege; keep the symlinked-root
        // assertions above and skip only the escaping-file-symlink check in that case.
        const code = (error as NodeJS.ErrnoException).code;
        if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES')) return;
        throw error;
      }
      await expect(resolveAllowedUploadPaths([escape], [linkDir])).rejects.toThrow(/拒绝读取/u);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
