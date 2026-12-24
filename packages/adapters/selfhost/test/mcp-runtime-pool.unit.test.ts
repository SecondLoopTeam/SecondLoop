import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  McpInvocationRequest,
  McpInvocationResult,
  McpServerListFilter,
  McpServerPatch,
  McpServerRecord,
  McpServerReference,
  McpServerStorePort,
  PutSecretParams,
  SecretRef,
  SecretVaultDescription,
  SecretVaultPort,
} from '@secondloop/core';
import {
  McpError,
  clearRunSecrets,
  createSelfhostMcpExecutionAdapter,
  knownRunSecrets,
} from '../src/index.js';

/** Issue #93: stdio isolation per item, bounded pool queueing, abort cancellation. */

class MemoryVault implements SecretVaultPort {
  readonly values = new Map<string, string>();
  async put(params: PutSecretParams): Promise<SecretRef> {
    this.values.set(`${params.workspaceId}\u0000${params.vaultId}`, params.value);
    return { vaultId: params.vaultId, version: 1, filled: true };
  }
  async get(workspaceId: string, vaultId: string): Promise<string | null> {
    return this.values.get(`${workspaceId}\u0000${vaultId}`) ?? null;
  }
  async describe(workspaceId: string, vaultId: string): Promise<SecretVaultDescription | null> {
    return this.values.has(`${workspaceId}\u0000${vaultId}`)
      ? { vaultId, version: 1, filled: true }
      : null;
  }
  async delete(workspaceId: string, vaultId: string): Promise<void> {
    this.values.delete(`${workspaceId}\u0000${vaultId}`);
  }
}

class FixedServerStore implements McpServerStorePort {
  constructor(private readonly server: McpServerRecord) {}
  async list(_workspaceId: string, _filter?: McpServerListFilter): Promise<McpServerRecord[]> {
    return [this.server];
  }
  async describe(workspaceId: string, serverId: string): Promise<McpServerRecord | null> {
    return this.server.workspaceId === workspaceId && this.server.id === serverId
      ? this.server
      : null;
  }
  async put(
    _workspaceId: string,
    _serverId: string,
    _patch: McpServerPatch,
    _expectedVersion?: number,
  ): Promise<McpServerRecord> {
    throw new Error('unused');
  }
  async remove(): Promise<void> {}
  async countReferences(): Promise<McpServerReference[]> {
    return [];
  }
}

const STDIO_SCRIPT = String.raw`
const readline = require('node:readline');
function send(message) { process.stdout.write(JSON.stringify(message) + '\n'); }
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  if (message.method === 'initialize') {
    send({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'pool-fake', version: '1.0.0' } } });
    return;
  }
  if (message.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: message.id, result: { tools: [
      { name: 'pid', description: 'returns child pid', inputSchema: { type: 'object', properties: {} } },
      { name: 'hang', description: 'never responds', inputSchema: { type: 'object', properties: {} } }
    ] } });
    return;
  }
  if (message.method === 'tools/call') {
    if (message.params && message.params.name === 'hang') return;
    send({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: String(process.pid) }], isError: false } });
    return;
  }
  if (message.id !== undefined) send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } });
});
`;

function stdioServer(id = 'srv-stdio'): McpServerRecord {
  return {
    id,
    workspaceId: 'ws-1',
    scope: 'workspace',
    name: 'local-pool-fake',
    enabled: true,
    version: 1,
    credentialRefs: [],
    config: {
      transport: 'stdio',
      command: process.execPath,
      args: ['-e', STDIO_SCRIPT],
      timeoutSec: 10,
      enabled: true,
    },
  };
}

function requestFor(
  serverId: string,
  toolName: string,
  itemKey?: string,
  owner: { runId?: string; nodeId?: string } = {},
): McpInvocationRequest {
  return {
    serverId,
    toolName,
    arguments: {},
    workspaceId: 'ws-1',
    runId: owner.runId ?? 'run-1',
    nodeId: owner.nodeId ?? 'node-1',
    ...(itemKey === undefined ? {} : { itemKey }),
  };
}

function resultPid(result: McpInvocationResult): number {
  const text = String((result.content[0] as { text?: unknown } | undefined)?.text ?? '');
  const pid = Number.parseInt(text.trim(), 10);
  expect(Number.isInteger(pid)).toBe(true);
  return pid;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForDead(pid: number, timeoutMs = 6000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return !isAlive(pid);
}

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error(`${label} timed out after ${String(ms)}ms`)), ms);
    }),
  ]);
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
  delete process.env['SECONDLOOP_MCP_STDIO_POOL_MAX'];
});

function createAdapter(server: McpServerRecord): ReturnType<typeof createSelfhostMcpExecutionAdapter> {
  const adapter = createSelfhostMcpExecutionAdapter({
    store: new FixedServerStore(server),
    vault: new MemoryVault(),
    killGraceMs: 300,
  });
  cleanups.push(() => adapter.close());
  return adapter;
}

describe('selfhost MCP stdio pool (Issue #93)', () => {
  it('isolates stdio children per (workspace, server, itemKey) and reuses one child within an item', async () => {
    const adapter = createAdapter(stdioServer());

    const first = await adapter.call(requestFor('srv-stdio', 'pid', 'item-1'));
    const again = await adapter.call(requestFor('srv-stdio', 'pid', 'item-1'));
    const second = await adapter.call(requestFor('srv-stdio', 'pid', 'item-2'));

    const pid1 = resultPid(first);
    const pid1Again = resultPid(again);
    const pid2 = resultPid(second);
    expect(pid1Again).toBe(pid1);
    expect(pid2).not.toBe(pid1);
    expect(isAlive(pid1)).toBe(true);
    expect(isAlive(pid2)).toBe(true);
    expect(adapter.capabilities().transports).toContain('stdio');
  });

  it('queues a third stdio child when SECONDLOOP_MCP_STDIO_POOL_MAX=2 and frees slots on close', async () => {
    process.env['SECONDLOOP_MCP_STDIO_POOL_MAX'] = '2';
    const adapter = createAdapter(stdioServer());

    const pid1 = resultPid(await adapter.call(requestFor('srv-stdio', 'pid', 'item-1')));
    const pid2 = resultPid(await adapter.call(requestFor('srv-stdio', 'pid', 'item-2')));

    let settled = false;
    const thirdPromise = adapter
      .call(requestFor('srv-stdio', 'pid', 'item-3'))
      .then((result) => {
        settled = true;
        return result;
      });
    await new Promise((resolve) => setTimeout(resolve, 200));
    // The pool is full: the third item waits instead of spawning a fifth child.
    expect(settled).toBe(false);

    // Closing item-1's connection releases one slot and wakes the queued item.
    await adapter.closeStdioForJob({ runId: 'run-1', nodeId: 'node-1', itemKey: 'item-1' });
    expect(await waitForDead(pid1)).toBe(true);
    const third = await withTimeout(thirdPromise, 8000, 'queued item-3 call');
    const pid3 = resultPid(third);
    expect(pid3).not.toBe(pid1);
    expect(pid3).not.toBe(pid2);
    expect(isAlive(pid2)).toBe(true);
    expect(isAlive(pid3)).toBe(true);

    // close() with no argument reaps every remaining stdio group.
    await adapter.close();
    expect(await waitForDead(pid2)).toBe(true);
    expect(await waitForDead(pid3)).toBe(true);
  });

  it('cancels an in-flight stdio call with an AbortSignal while keeping the child usable', async () => {
    const adapter = createAdapter(stdioServer());
    const pid = resultPid(await adapter.call(requestFor('srv-stdio', 'pid', 'item-1')));

    const controller = new AbortController();
    const pending = adapter.call(requestFor('srv-stdio', 'hang', 'item-1'), {
      signal: controller.signal,
    });
    const assertion = expect(pending).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof McpError &&
        error.code === 'mcp_cancelled' &&
        error.message.includes('取消'),
    );
    await new Promise((resolve) => setTimeout(resolve, 60));
    controller.abort();
    await assertion;

    // Cancellation does not tear down the item's child; the next call reuses it.
    const pidAfter = resultPid(await adapter.call(requestFor('srv-stdio', 'pid', 'item-1')));
    expect(pidAfter).toBe(pid);
    expect(isAlive(pid)).toBe(true);
  });

  it('rejects a call aborted while queued for a pool slot without spawning a child', async () => {
    process.env['SECONDLOOP_MCP_STDIO_POOL_MAX'] = '1';
    const adapter = createAdapter(stdioServer());
    const pid1 = resultPid(await adapter.call(requestFor('srv-stdio', 'pid', 'item-1')));

    const controller = new AbortController();
    const queued = adapter.call(requestFor('srv-stdio', 'pid', 'item-2'), {
      signal: controller.signal,
    });
    const assertion = expect(queued).rejects.toSatisfy(
      (error: unknown) => error instanceof McpError && error.code === 'mcp_cancelled',
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    controller.abort();
    await assertion;
    expect(isAlive(pid1)).toBe(true);
  });

  it('isolates the same itemKey across two runs and closeStdioForJob kills only its own owner', async () => {
    const adapter = createAdapter(stdioServer());
    const pidA = resultPid(
      await adapter.call(
        requestFor('srv-stdio', 'pid', 'item-1', { runId: 'run-a', nodeId: 'node-1' }),
      ),
    );
    const pidB = resultPid(
      await adapter.call(
        requestFor('srv-stdio', 'pid', 'item-1', { runId: 'run-b', nodeId: 'node-1' }),
      ),
    );
    expect(pidB).not.toBe(pidA);
    expect(isAlive(pidA)).toBe(true);
    expect(isAlive(pidB)).toBe(true);

    await adapter.closeStdioForJob({ runId: 'run-a', nodeId: 'node-1', itemKey: 'item-1' });
    expect(await waitForDead(pidA)).toBe(true);
    expect(isAlive(pidB)).toBe(true);
    // The surviving run still reuses its own child.
    expect(
      resultPid(
        await adapter.call(
          requestFor('srv-stdio', 'pid', 'item-1', { runId: 'run-b', nodeId: 'node-1' }),
        ),
      ),
    ).toBe(pidB);
  });

  it('cancels an in-flight connecting owner on close without leaking a pool slot', async () => {
    process.env['SECONDLOOP_MCP_STDIO_POOL_MAX'] = '1';
    const adapter = createAdapter(stdioServer());
    const pid1 = resultPid(
      await adapter.call(
        requestFor('srv-stdio', 'pid', 'item-1', { runId: 'run-1', nodeId: 'node-1' }),
      ),
    );

    const queued = adapter.call(
      requestFor('srv-stdio', 'pid', 'item-2', { runId: 'run-1', nodeId: 'node-1' }),
    );
    const queuedRejected = expect(queued).rejects.toSatisfy(
      (error: unknown) => error instanceof McpError && error.code === 'mcp_cancelled',
    );
    await new Promise((resolve) => setTimeout(resolve, 80));
    await adapter.closeStdioForJob({ runId: 'run-1', nodeId: 'node-1', itemKey: 'item-2' });
    await queuedRejected;

    // Releasing the holder frees the only slot; a new owner spawns instead of waiting forever.
    await adapter.closeStdioForJob({ runId: 'run-1', nodeId: 'node-1', itemKey: 'item-1' });
    expect(await waitForDead(pid1)).toBe(true);
    const pid3 = resultPid(
      await withTimeout(
        adapter.call(
          requestFor('srv-stdio', 'pid', 'item-3', { runId: 'run-1', nodeId: 'node-1' }),
        ),
        8000,
        'post-cancel stdio call',
      ),
    );
    expect(pid3).not.toBe(pid1);
    expect(isAlive(pid3)).toBe(true);
  });
});

describe('selfhost MCP runtime — HTTP transports stay shared across items (Issue #93)', () => {
  it('shares one remote connection for every itemKey of the same (workspace, server)', async () => {
    let initializeCalls = 0;
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        if (req.method !== 'POST' || req.url !== '/mcp') {
          res.statusCode = 404;
          res.end();
          return;
        }
        const message = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          id?: string | number;
          method?: string;
          params?: Record<string, unknown>;
        };
        let response: Record<string, unknown> | null = null;
        if (message.method === 'initialize') {
          initializeCalls += 1;
          response = {
            jsonrpc: '2.0',
            id: message.id,
            result: {
              protocolVersion: '2025-11-25',
              capabilities: { tools: {} },
              serverInfo: { name: 'http-fake', version: '1.0.0' },
            },
          };
        } else if (message.method === 'tools/list') {
          response = {
            jsonrpc: '2.0',
            id: message.id,
            result: {
              tools: [
                {
                  name: 'echo',
                  description: 'echo',
                  inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
                },
              ],
            },
          };
        } else if (message.method === 'tools/call') {
          const args = (message.params?.['arguments'] ?? {}) as { text?: string };
          response = {
            jsonrpc: '2.0',
            id: message.id,
            result: {
              content: [{ type: 'text', text: `echo:${args.text ?? ''}` }],
              isError: false,
            },
          };
        } else if (message.method !== undefined && message.id !== undefined) {
          response = {
            jsonrpc: '2.0',
            id: message.id,
            error: { code: -32601, message: 'Method not found' },
          };
        }
        if (response === null) {
          res.statusCode = 202;
          res.end();
          return;
        }
        res.setHeader('content-type', 'application/json');
        res.setHeader('Mcp-Session-Id', 'session-1');
        res.end(JSON.stringify(response));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    const record: McpServerRecord = {
      id: 'srv-http',
      workspaceId: 'ws-1',
      scope: 'workspace',
      name: 'remote-http',
      enabled: true,
      version: 1,
      credentialRefs: [],
      config: {
        transport: 'streamable_http',
        url: `http://127.0.0.1:${String(port)}/mcp`,
        enabled: true,
      },
    };
    const adapter = createSelfhostMcpExecutionAdapter({
      store: new FixedServerStore(record),
      vault: new MemoryVault(),
      blockedPorts: [],
    });
    cleanups.push(() => adapter.close());

    const callWithText = (itemKey: string, text: string): Promise<McpInvocationResult> =>
      adapter.call({ ...requestFor('srv-http', 'echo', itemKey), arguments: { text } });

    const first = await callWithText('item-1', 'one');
    const second = await callWithText('item-2', 'two');
    expect((first.content[0] as { text?: string }).text).toBe('echo:one');
    expect((second.content[0] as { text?: string }).text).toBe('echo:two');
    // One shared remote client: initialized exactly once for both item keys.
    expect(initializeCalls).toBe(1);

    // Closing a job's stdio owner must never affect the shared HTTP/SSE connection.
    await adapter.closeStdioForJob({ runId: 'run-1', nodeId: 'node-1', itemKey: 'item-1' });
    const third = await callWithText('item-1', 'three');
    expect((third.content[0] as { text?: string }).text).toBe('echo:three');
    expect(initializeCalls).toBe(1);
  });

  it('binds a shared remote creation to no single caller AbortSignal (P1-3)', async () => {
    let initializeCalls = 0;
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        if (req.method !== 'POST' || req.url !== '/mcp') {
          res.statusCode = 404;
          res.end();
          return;
        }
        const message = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          id?: string | number;
          method?: string;
          params?: Record<string, unknown>;
        };
        const respond = (): void => {
          let response: Record<string, unknown> | null = null;
          if (message.method === 'initialize') {
            initializeCalls += 1;
            response = {
              jsonrpc: '2.0',
              id: message.id,
              result: {
                protocolVersion: '2025-11-25',
                capabilities: { tools: {} },
                serverInfo: { name: 'slow-http-fake', version: '1.0.0' },
              },
            };
          } else if (message.method === 'tools/call') {
            response = {
              jsonrpc: '2.0',
              id: message.id,
              result: { content: [{ type: 'text', text: 'echo:ok' }], isError: false },
            };
          } else if (message.method !== undefined && message.id !== undefined) {
            response = {
              jsonrpc: '2.0',
              id: message.id,
              error: { code: -32601, message: 'Method not found' },
            };
          }
          if (response === null) {
            res.statusCode = 202;
            res.end();
            return;
          }
          res.setHeader('content-type', 'application/json');
          res.setHeader('Mcp-Session-Id', 'session-shared');
          res.end(JSON.stringify(response));
        };
        if (message.method === 'initialize') setTimeout(respond, 120);
        else respond();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    const record: McpServerRecord = {
      id: 'srv-shared-abort',
      workspaceId: 'ws-1',
      scope: 'workspace',
      name: 'slow-remote',
      enabled: true,
      version: 1,
      credentialRefs: [],
      config: {
        transport: 'streamable_http',
        url: `http://127.0.0.1:${String(port)}/mcp`,
        enabled: true,
      },
    };
    const adapter = createSelfhostMcpExecutionAdapter({
      store: new FixedServerStore(record),
      vault: new MemoryVault(),
      blockedPorts: [],
    });
    cleanups.push(() => adapter.close());

    const controllerA = new AbortController();
    const callA = adapter.call(requestFor('srv-shared-abort', 'echo', 'item-a'), {
      signal: controllerA.signal,
    });
    const rejectedA = expect(callA).rejects.toSatisfy(
      (error: unknown) => error instanceof McpError && error.code === 'mcp_cancelled',
    );
    const callB = adapter.call(requestFor('srv-shared-abort', 'echo', 'item-b'));
    await new Promise((resolve) => setTimeout(resolve, 40));
    controllerA.abort();
    await rejectedA;
    const resultB = await withTimeout(callB, 8000, 'shared remote call after sibling abort');
    expect((resultB.content[0] as { text?: string }).text).toBe('echo:ok');
    expect(initializeCalls).toBe(1);
  });

  it('never resurrects a cleared runId when a shared OAuth client serves later runs (review #1)', async () => {
    let initializeCalls = 0;
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        if (req.method !== 'POST' || req.url !== '/mcp') {
          res.statusCode = 404;
          res.end();
          return;
        }
        const message = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          id?: string | number;
          method?: string;
          params?: Record<string, unknown>;
        };
        let response: Record<string, unknown> | null = null;
        if (message.method === 'initialize') {
          initializeCalls += 1;
          response = {
            jsonrpc: '2.0',
            id: message.id,
            result: {
              protocolVersion: '2025-11-25',
              capabilities: { tools: {} },
              serverInfo: { name: 'oauth-http-fake', version: '1.0.0' },
            },
          };
        } else if (message.method === 'tools/call') {
          response = {
            jsonrpc: '2.0',
            id: message.id,
            result: { content: [{ type: 'text', text: 'ok' }], isError: false },
          };
        } else if (message.method !== undefined && message.id !== undefined) {
          response = {
            jsonrpc: '2.0',
            id: message.id,
            error: { code: -32601, message: 'Method not found' },
          };
        }
        if (response === null) {
          res.statusCode = 202;
          res.end();
          return;
        }
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(response));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    const record: McpServerRecord = {
      id: 'srv-oauth-shared',
      workspaceId: 'ws-1',
      scope: 'workspace',
      name: 'oauth-remote',
      enabled: true,
      version: 1,
      credentialRefs: [],
      config: {
        transport: 'streamable_http',
        url: `http://127.0.0.1:${String(port)}/mcp`,
        oauthConnectionId: 'oauth-conn-shared',
        enabled: true,
      },
    };
    const adapter = createSelfhostMcpExecutionAdapter({
      store: new FixedServerStore(record),
      vault: new MemoryVault(),
      resolveAuthorizationHeader: async () => 'oauth-shared-token',
      blockedPorts: [],
    });
    cleanups.push(() => adapter.close());

    const callForRun = (runId: string): Promise<McpInvocationResult> =>
      adapter.call(requestFor('srv-oauth-shared', 'echo', 'item-1', { runId, nodeId: 'node-1' }));

    try {
      await callForRun('run-oauth-1');
      expect(knownRunSecrets('run-oauth-1')).toEqual(['oauth-shared-token']);
      clearRunSecrets('run-oauth-1');

      await callForRun('run-oauth-2');
      await callForRun('run-oauth-3');
      expect(knownRunSecrets('run-oauth-1')).toEqual([]);
      expect(knownRunSecrets('run-oauth-2')).toEqual(['oauth-shared-token']);
      expect(knownRunSecrets('run-oauth-3')).toEqual(['oauth-shared-token']);

      // Repeated calls keep the resolved-secret set constant (dedupe, not per-request growth).
      for (let index = 0; index < 5; index += 1) await callForRun('run-oauth-3');
      expect(knownRunSecrets('run-oauth-3')).toEqual(['oauth-shared-token']);
      expect(initializeCalls).toBe(1);
    } finally {
      clearRunSecrets('run-oauth-1');
      clearRunSecrets('run-oauth-2');
      clearRunSecrets('run-oauth-3');
    }
  });
});
