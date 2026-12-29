import { createHmac } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DispatchSkillJobParams, StoragePort } from '@secondloop/core';
import type { LocalStorage } from '@secondloop/adapters-selfhost';
import { defaultSandboxFactory } from './factories/sandbox.js';
import { SANDBOX_SIGNATURE_HEADER } from '@secondloop/adapters-selfhost';
import type { ServerConfig } from './config.js';

/**
 * End-to-end (Issue #182 P1-12 / R2 P1-09): drive the *default* factory against the *real*
 * bundled `packages/skill-runner/dist/harness.js` over a real loopback HTTP surface.
 *
 * A fake LLM proxy scripts the agent loop:
 *   turn 1 — two `write_file` tool calls (artifact + output manifest);
 *   turn 2 — `run_skill_script` (a real companion script that writes another artifact);
 *   turn 3 — `mcp__mcp__call_mcp_tool` (a real MCP gateway `tools/call`);
 *   turn 4 — a final message.
 * A fake control endpoint keeps the poller happy, a loopback MCP gateway answers
 * `initialize` / `tools/list` / `tools/call`, and a real HMAC callback receiver asserts the
 * result. `PATH` is replaced with an EMPTY directory before dispatch to prove that neither
 * the harness nor the skill script relies on a global `node` binary (`process.execPath`):
 * scripts run with a PATH that cannot find `node`. `finally { await sandbox.cleanup() }`
 * guarantees no child is left behind on failure.
 */

const CALLBACK_SECRET = ['e2e', 'callback', 'secret'].join('-');
const MCP_TOKEN = ['e2e', 'mcp', 'token'].join('-');
const SKILL_MD = [
  '---',
  'name: fixture-e2e',
  'description: end-to-end fixture skill',
  '---',
  '',
  'Write the artifact and the output manifest.',
  '',
].join('\n');
const SCRIPT_SOURCE = [
  "import { writeFile } from 'node:fs/promises';",
  "import { join } from 'node:path';",
  "const workspace = process.env.SECONDLOOP_WORKSPACE_DIR ?? '/workspace';",
  "await writeFile(join(workspace, 'output', 'script-ran.txt'), 'script-ran-ok', 'utf8');",
  '',
].join('\n');

const META_TOOLS = [
  'list_mcp_servers',
  'search_mcp_tools',
  'get_mcp_tool_schema',
  'call_mcp_tool',
];

interface ReceivedCallback {
  raw: string;
  signature: string | null;
  body: Record<string, unknown>;
}

function sseFrame(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function storageStub(): StoragePort & { objects: Map<string, Uint8Array> } {
  const objects = new Map<string, Uint8Array>();
  return {
    objects,
    async putObject(key: string, body: ArrayBuffer | ReadableStream) {
      objects.set(key, new Uint8Array(body as ArrayBuffer));
      return `sl://local/${key}`;
    },
    async getDownloadUrl(key: string) {
      return `sl://local/${key}`;
    },
    async createUploadTarget() {
      throw new Error('not used');
    },
    async deleteObject() {},
    async listObjects() {
      return [];
    },
    async deleteObjects() {
      return 0;
    },
    async readObject() {
      return new Uint8Array();
    },
  } as unknown as StoragePort & { objects: Map<string, Uint8Array> };
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolvePromise) => setTimeout(resolvePromise, ms));

let workdirRoot = '';
let skillsRoot = '';
let server: Server | null = null;
let origin = '';
let received: ReceivedCallback[] = [];
let llmTurns = 0;
let mcpToolCalled = false;
let mcpMethods: string[] = [];

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

function writeSse(response: ServerResponse, frames: string[]): void {
  response.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });
  for (const frame of frames) response.write(frame);
  response.end();
}

function toolCallFrame(id: string, name: string, args: unknown) {
  return sseFrame({
    toolCalls: [{ index: 0, id, name, argumentsDelta: JSON.stringify(args) }],
  });
}

beforeEach(async () => {
  workdirRoot = await mkdtemp(join(tmpdir(), 'sl-e2e-work-'));
  skillsRoot = await mkdtemp(join(tmpdir(), 'sl-e2e-skills-'));
  await mkdir(join(skillsRoot, 'fixture-e2e'), { recursive: true });
  received = [];
  llmTurns = 0;
  mcpToolCalled = false;
  mcpMethods = [];

  server = createServer((request, response) => {
    const path = request.url ?? '/';
    if (path === '/api/llm/proxy' && request.method === 'POST') {
      void (async (): Promise<void> => {
        await readBody(request);
        llmTurns += 1;
        if (llmTurns === 1) {
          const manifest = JSON.stringify({
            schemaVersion: 1,
            summary: 'e2e summary',
            artifacts: [
              { relativePath: 'result.txt', type: 'text', mimeType: 'text/plain' },
              { relativePath: 'script-ran.txt', type: 'text', mimeType: 'text/plain' },
            ],
          });
          writeSse(response, [
            sseFrame({
              toolCalls: [
                {
                  index: 0,
                  id: 'call_write',
                  name: 'write_file',
                  argumentsDelta: JSON.stringify({
                    path: 'result.txt',
                    content: 'hello-e2e-artifact',
                  }),
                },
                {
                  index: 1,
                  id: 'call_manifest',
                  name: 'write_file',
                  argumentsDelta: JSON.stringify({ path: 'manifest.json', content: manifest }),
                },
              ],
            }),
            sseFrame({ usage: { promptTokens: 10, completionTokens: 5 } }),
            'data: {"done":true,"finishReason":"tool_calls"}\n\n',
          ]);
          return;
        }
        if (llmTurns === 2) {
          writeSse(response, [
            toolCallFrame('call_script', 'run_skill_script', { script: 'emit.mjs' }),
            sseFrame({ usage: { promptTokens: 11, completionTokens: 4 } }),
            'data: {"done":true,"finishReason":"tool_calls"}\n\n',
          ]);
          return;
        }
        if (llmTurns === 3) {
          writeSse(response, [
            toolCallFrame('call_mcp', 'mcp__mcp__call_mcp_tool', {
              server: 'demo',
              tool: 'echo',
              arguments: { text: 'hi' },
            }),
            sseFrame({ usage: { promptTokens: 9, completionTokens: 4 } }),
            'data: {"done":true,"finishReason":"tool_calls"}\n\n',
          ]);
          return;
        }
        writeSse(response, [
          sseFrame({ delta: 'Completed the task.' }),
          sseFrame({ usage: { promptTokens: 12, completionTokens: 3 } }),
          'data: {"done":true}\n\n',
        ]);
      })();
      return;
    }
    if (path === '/api/mcp/gateway') {
      if (request.method === 'GET') {
        response.writeHead(405).end();
        return;
      }
      if (request.method === 'DELETE') {
        response.writeHead(200).end();
        return;
      }
      if (request.headers.authorization !== `Bearer ${MCP_TOKEN}`) {
        response.writeHead(401, { 'content-type': 'application/json' }).end();
        return;
      }
      void (async (): Promise<void> => {
        const raw = await readBody(request);
        const message = JSON.parse(raw) as {
          id?: unknown;
          method?: string;
          params?: { protocolVersion?: unknown };
        };
        const method = message.method ?? '';
        mcpMethods.push(method);
        if (method === 'initialize') {
          response.writeHead(200, { 'content-type': 'application/json' }).end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: message.id,
              result: {
                protocolVersion:
                  typeof message.params?.protocolVersion === 'string'
                    ? message.params.protocolVersion
                    : '2025-03-26',
                capabilities: { tools: {} },
                serverInfo: { name: 'fake-mcp-gateway', version: '0.1.0' },
              },
            }),
          );
          return;
        }
        if (method === 'tools/list') {
          response.writeHead(200, { 'content-type': 'application/json' }).end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: message.id,
              result: {
                tools: META_TOOLS.map((name) => ({
                  name,
                  description: `gateway meta tool ${name}`,
                  inputSchema: {
                    type: 'object',
                    properties: {},
                    additionalProperties: true,
                  },
                })),
              },
            }),
          );
          return;
        }
        if (method === 'tools/call') {
          mcpToolCalled = true;
          response.writeHead(200, { 'content-type': 'application/json' }).end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: message.id,
              result: {
                content: [{ type: 'text', text: 'mcp-call-ok' }],
                isError: false,
              },
            }),
          );
          return;
        }
        // notifications/initialized and any other notification: accepted with no reply.
        response.writeHead(202).end();
      })();
      return;
    }
    if (path === '/api/internal/control' && request.method === 'GET') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ commands: [], instructions: [] }));
      return;
    }
    if (path === '/callback' && request.method === 'POST') {
      void (async (): Promise<void> => {
        const raw = await readBody(request);
        received.push({
          raw,
          signature: request.headers[SANDBOX_SIGNATURE_HEADER]?.toString() ?? null,
          body: JSON.parse(raw) as Record<string, unknown>,
        });
        response.writeHead(204).end();
      })();
      return;
    }
    // Agent event reporter and anything else: accept and discard.
    response.writeHead(204).end();
  });
  await new Promise<void>((resolvePromise) => server?.listen(0, '127.0.0.1', resolvePromise));
  const address = server.address() as AddressInfo;
  origin = `http://127.0.0.1:${String(address.port)}`;
});

afterEach(async () => {
  await new Promise<void>((resolvePromise) => {
    if (server === null) return resolvePromise();
    server.close(() => resolvePromise());
    server.closeAllConnections?.();
  });
  server = null;
  await rm(workdirRoot, { recursive: true, force: true });
  await rm(skillsRoot, { recursive: true, force: true });
});

function paramsFor(runId: string): DispatchSkillJobParams {
  return {
    runId,
    nodeId: 'node-e2e',
    attempt: 1,
    skillUri: 'skill://fixture-e2e',
    skillMarkdown: SKILL_MD,
    scripts: { 'emit.mjs': SCRIPT_SOURCE },
    mcpGatewayUrl: origin,
    mcpGatewayToken: MCP_TOKEN,
    upstream: [],
    blackboardSnapshot: { version: 1, contentHash: 'e2e-hash', entries: {}, assetUris: {} },
    budget: { maxTokens: 8192 },
    llmProxyToken: ['e2e', 'proxy', 'handle'].join('-'),
    callbackUrl: `${origin}/callback`,
    callbackSecret: CALLBACK_SECRET,
    lifecycleMode: 'ephemeral',
  };
}

async function waitForCallback(runId: string, timeoutMs = 45_000): Promise<ReceivedCallback> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const hit = received.find((entry) => entry.body['runId'] === runId);
    if (hit !== undefined) return hit;
    if (Date.now() > deadline) throw new Error(`no callback for ${runId} within ${timeoutMs}ms`);
    await sleep(50);
  }
}

describe('local-process sandbox end-to-end (default factory + real harness.js)', () => {
  it('runs real script + MCP tools against a fake LLM under a PATH with no node, and posts a signed callback', async () => {
    const storage = storageStub();
    const config = {
      modules: { sandbox: { adapter: 'local-process' } },
      workdirRoot,
      publicBaseUrl: origin,
      sandboxLimits: { memoryMb: 256, cpus: 0.5, pidsLimit: 128 },
      imageModel: '',
      skillsRoot,
      dockerSocketPath: '',
      sandboxImage: '',
      sandboxNetwork: '',
    } as unknown as ServerConfig;

    const sandbox = defaultSandboxFactory({
      config,
      storage: storage as unknown as LocalStorage,
      resolveArtifactDownloadUrl: async () => '',
    });

    const originalPath = process.env['PATH'];
    const emptyPathDir = await mkdtemp(join(tmpdir(), 'sl-e2e-empty-path-'));
    // "Control restricted PATH": an EMPTY directory, so no `node` (or any global binary)
    // can be resolved through PATH. The harness + skill script must still run via
    // `process.execPath` (and the script tool uses its own minimal allow-listed env).
    process.env['PATH'] = emptyPathDir;
    try {
      await sandbox.dispatchSkillJob(paramsFor('run-e2e'));
      const cb = await waitForCallback('run-e2e');
      const expected = `sha256=${createHmac('sha256', CALLBACK_SECRET).update(cb.raw).digest('hex')}`;
      expect(cb.signature).toBe(expected);
      expect(sandbox.verifyCallback(CALLBACK_SECRET, cb.raw, cb.signature)).toBe(true);

      expect(cb.body['status']).toBe('succeeded');
      const artifacts = cb.body['artifacts'] as Array<{ storageUri: string }>;
      expect(artifacts.length).toBeGreaterThanOrEqual(2);
      const stored = [...storage.objects.entries()];
      const resultEntry = stored.find(([key]) => key.endsWith('/result.txt'));
      expect(resultEntry).toBeDefined();
      expect(Buffer.from(resultEntry?.[1] ?? new Uint8Array()).toString('utf8')).toBe(
        'hello-e2e-artifact',
      );
      // The real `run_skill_script` tool executed `emit.mjs` and produced its artifact.
      const scriptEntry = stored.find(([key]) => key.endsWith('/script-ran.txt'));
      expect(scriptEntry).toBeDefined();
      expect(Buffer.from(scriptEntry?.[1] ?? new Uint8Array()).toString('utf8')).toBe(
        'script-ran-ok',
      );
      // The real MCP gateway handshake happened and its `tools/call` was invoked.
      expect(mcpMethods).toContain('initialize');
      expect(mcpMethods).toContain('tools/list');
      expect(mcpToolCalled).toBe(true);
      // The agent loop actually ran four model turns (files -> script -> MCP -> final).
      expect(llmTurns).toBeGreaterThanOrEqual(4);
      // Evidence the restricted PATH was really in effect for the test process.
      await expect(readFile(join(emptyPathDir, 'node'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      process.env['PATH'] = originalPath;
      await sandbox.cleanup();
      await rm(emptyPathDir, { recursive: true, force: true });
    }
  }, 90_000);
});
