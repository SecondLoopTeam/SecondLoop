import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  McpServerRecord,
  PutSecretParams,
  SecretRef,
  SecretVaultDescription,
  SecretVaultPort,
} from '@secondloop/core';
import {
  McpError,
  createSelfhostMcpClient,
  type SelfhostMcpClient,
} from '../src/index.js';

class MemoryVault implements SecretVaultPort {
  readonly values = new Map<string, { value: string; version: number }>();
  private key(workspaceId: string, vaultId: string): string {
    return `${workspaceId}\u0000${vaultId}`;
  }
  async put(params: PutSecretParams): Promise<SecretRef> {
    const key = this.key(params.workspaceId, params.vaultId);
    const next = (this.values.get(key)?.version ?? 0) + 1;
    this.values.set(key, { value: params.value, version: next });
    return { vaultId: params.vaultId, version: next, filled: true };
  }
  async get(workspaceId: string, vaultId: string): Promise<string | null> {
    return this.values.get(this.key(workspaceId, vaultId))?.value ?? null;
  }
  async describe(workspaceId: string, vaultId: string): Promise<SecretVaultDescription | null> {
    const entry = this.values.get(this.key(workspaceId, vaultId));
    return entry === undefined
      ? null
      : { vaultId, version: entry.version, filled: true };
  }
  async delete(workspaceId: string, vaultId: string): Promise<void> {
    this.values.delete(this.key(workspaceId, vaultId));
  }
}

const ENV_INSPECT_SCRIPT = String.raw`
const fs = require('node:fs');
const readline = require('node:readline');
const pidFile = process.argv[1];
if (pidFile) fs.writeFileSync(pidFile, String(process.pid));
function send(message) { process.stdout.write(JSON.stringify(message) + '\n'); }
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'fake-stdio', version: '1.0.0' } } });
    return;
  }
  if (msg.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: msg.id, result: { tools: [
      { name: 'inspect_env', title: 'Inspect env', description: 'returns env', inputSchema: { type: 'object', properties: {} } },
      { name: 'hang', description: 'never responds', inputSchema: { type: 'object', properties: {} } }
    ] } });
    return;
  }
  if (msg.method === 'tools/call') {
    if (msg.params && msg.params.name === 'hang') return;
    const info = {
      keys: Object.keys(process.env).sort(),
      databaseUrl: process.env.DATABASE_URL ?? null,
      secretKey: process.env.SECONDLOOP_SECRET_KEY ?? null,
      leaked: process.env.LEAKED_OUTSIDE_VAR ?? null,
      injected: process.env.MY_INJECTED ?? null,
      fromEnv: process.env.FROM_ENV_STORE ?? null,
      aliasTarget: process.env.GITHUB_TOKEN ?? null,
      aliasSource: process.env.GITHUB_PAT ?? null
    };
    send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify(info) }], isError: false } });
    return;
  }
  if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
});
`;

const GROUP_SCRIPT_TEMPLATE = String.raw`
const fs = require('node:fs');
const readline = require('node:readline');
const { spawn } = require('node:child_process');
const pidFile = PID_FILE_PLACEHOLDER;
// A grandchild that ignores SIGTERM, forcing the SIGKILL escalation to reap the group.
const grandchild = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"], { stdio: 'ignore' });
fs.writeFileSync(pidFile, JSON.stringify({ parent: process.pid, child: grandchild.pid }));
function send(message) { process.stdout.write(JSON.stringify(message) + '\n'); }
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'fake-group', version: '1.0.0' } } });
    return;
  }
  if (msg.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'ping', description: 'ping', inputSchema: { type: 'object', properties: {} } }] } });
    return;
  }
  if (msg.method === 'tools/call') {
    send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'pong' }], isError: false } });
    return;
  }
  if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } });
});
`;

function stdioServer(command: string, args: string[], extra: Partial<McpServerRecord> = {}): McpServerRecord {
  return {
    id: 'stdio-srv',
    workspaceId: 'ws-mcp-stdio',
    scope: 'workspace',
    name: 'local-fake',
    enabled: true,
    version: 1,
    credentialRefs: [],
    config: { transport: 'stdio', command, args, enabled: true },
    ...extra,
  };
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForDead(pid: number, timeoutMs = 2000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  return !isAlive(pid);
}

async function waitForFile(path: string, timeoutMs = 2000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const content = await readFile(path, 'utf8');
      if (content.trim() !== '') return content;
    } catch {
      // not written yet
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timed out waiting for ${path}`);
}

const clients: SelfhostMcpClient[] = [];
const tempDirs: string[] = [];
const savedEnv: Record<string, string | undefined> = {};

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close().catch(() => undefined);
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    delete savedEnv[key];
  }
});

async function makeTempFile(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'secondloop-mcp-'));
  tempDirs.push(dir);
  return join(dir, 'pids.json');
}

describe('stdio 2C security boundary — minimal env whitelist', () => {
  it('does not leak control-plane process.env secrets and injects only declared env slots', async () => {
    savedEnv['DATABASE_URL'] = process.env['DATABASE_URL'];
    savedEnv['SECONDLOOP_SECRET_KEY'] = process.env['SECONDLOOP_SECRET_KEY'];
    savedEnv['LEAKED_OUTSIDE_VAR'] = process.env['LEAKED_OUTSIDE_VAR'];
    process.env['DATABASE_URL'] = 'postgres://leak-user:leak-pass@127.0.0.1/db';
    process.env['SECONDLOOP_SECRET_KEY'] = 'super-secret-root-key';
    process.env['LEAKED_OUTSIDE_VAR'] = 'must-not-be-inherited';

    const vault = new MemoryVault();
    await vault.put({
      workspaceId: 'ws-mcp-stdio',
      vaultId: 'mcp.env.injected',
      value: 'vault-injected-value',
    });
    const client = await createSelfhostMcpClient({
      server: stdioServer(
        process.execPath,
        ['-e', ENV_INSPECT_SCRIPT],
        {
          credentialRefs: [
            { slot: 'env:MY_INJECTED', kind: 'vault', vaultId: 'mcp.env.injected', version: 1 },
            { slot: 'env:FROM_ENV_STORE', kind: 'env' },
          ],
        },
      ),
      vault,
      resolveEnvValue: async (_workspaceId, key) =>
        key === 'FROM_ENV_STORE' ? 'env-store-value' : null,
    });
    clients.push(client);

    const result = await client.callTool({
      serverId: 'stdio-srv',
      toolName: 'inspect_env',
      arguments: {},
      workspaceId: 'ws-mcp-stdio',
    });
    const text = (result.content[0] as { text?: string }).text ?? '{}';
    const info = JSON.parse(text) as {
      keys: string[];
      databaseUrl: string | null;
      secretKey: string | null;
      leaked: string | null;
      injected: string | null;
      fromEnv: string | null;
    };
    expect(info.keys).toContain('PATH');
    expect(info.keys).toContain(process.platform === 'win32' ? 'USERPROFILE' : 'HOME');
    expect(info.keys).toContain('MY_INJECTED');
    expect(info.keys).toContain('FROM_ENV_STORE');
    expect(info.keys).not.toContain('DATABASE_URL');
    expect(info.keys).not.toContain('SECONDLOOP_SECRET_KEY');
    expect(info.keys).not.toContain('LEAKED_OUTSIDE_VAR');
    expect(info.databaseUrl).toBeNull();
    expect(info.secretKey).toBeNull();
    expect(info.leaked).toBeNull();
    expect(info.injected).toBe('vault-injected-value');
    expect(info.fromEnv).toBe('env-store-value');
  });

  it('injects an aliased target env var from a differently named workspace key without inheriting it', async () => {
    const vault = new MemoryVault();
    const client = await createSelfhostMcpClient({
      server: stdioServer(process.execPath, ['-e', ENV_INSPECT_SCRIPT], {
        credentialRefs: [{ slot: 'env:GITHUB_TOKEN', kind: 'env', envKey: 'GITHUB_PAT' }],
      }),
      vault,
      spawnEnv: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        GITHUB_PAT: 'must-not-be-inherited-from-process',
        UNDECLARED_VAR: 'must-not-be-inherited-either',
      },
      resolveEnvValue: async (_workspaceId, key) =>
        key === 'GITHUB_PAT' ? 'pat-value-from-store' : null,
    });
    clients.push(client);

    const result = await client.callTool({
      serverId: 'stdio-srv',
      toolName: 'inspect_env',
      arguments: {},
      workspaceId: 'ws-mcp-stdio',
    });
    const text = (result.content[0] as { text?: string }).text ?? '{}';
    const info = JSON.parse(text) as {
      keys: string[];
      aliasTarget: string | null;
      aliasSource: string | null;
    };
    expect(info.aliasTarget).toBe('pat-value-from-store');
    // Only the declared target name is injected; the source key and undeclared vars are absent.
    expect(info.aliasSource).toBeNull();
    expect(info.keys).toContain('GITHUB_TOKEN');
    expect(info.keys).not.toContain('GITHUB_PAT');
    expect(info.keys).not.toContain('UNDECLARED_VAR');
  });
});

describe('stdio 2C lifecycle — timeouts, process groups and Chinese errors', () => {
  it('maps a missing command ENOENT to actionable Chinese npx / uvx install guidance', async () => {
    const vault = new MemoryVault();
    await expect(
      createSelfhostMcpClient({
        server: stdioServer('/definitely/missing/npx', []),
        vault,
      }),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof McpError &&
        error.code === 'mcp_command_not_found' &&
        error.message.includes('未找到本地命令') &&
        error.message.includes('Node.js'),
    );
    await expect(
      createSelfhostMcpClient({
        server: stdioServer('/definitely/missing/uvx', []),
        vault,
      }),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof McpError &&
        error.code === 'mcp_command_not_found' &&
        error.message.includes('uv'),
    );
  });

  it('times out a hung call in Chinese, tears the client down and reaps the child process', async () => {
    const pidFile = await makeTempFile();
    const vault = new MemoryVault();
    const client = await createSelfhostMcpClient({
      server: {
        ...stdioServer(process.execPath, ['-e', ENV_INSPECT_SCRIPT, pidFile]),
        config: {
          transport: 'stdio',
          command: process.execPath,
          args: ['-e', ENV_INSPECT_SCRIPT, pidFile],
          timeoutSec: 0.15,
          enabled: true,
        },
      },
      vault,
    });
    clients.push(client);
    const pid = Number((await waitForFile(pidFile)).trim());
    expect(isAlive(pid)).toBe(true);

    await expect(
      client.callTool({
        serverId: 'stdio-srv',
        toolName: 'hang',
        arguments: {},
        workspaceId: 'ws-mcp-stdio',
      }),
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof McpError &&
        error.message.includes('超时') &&
        error.code === 'mcp_timeout',
    );
    expect(await waitForDead(pid)).toBe(true);
  });

  it('closes a detached stdio process group with SIGTERM → grace → SIGKILL, killing grandchildren too', async () => {
    const pidFile = await makeTempFile();
    const script = GROUP_SCRIPT_TEMPLATE.replace('PID_FILE_PLACEHOLDER', JSON.stringify(pidFile));
    const vault = new MemoryVault();
    const client = await createSelfhostMcpClient({
      server: {
        ...stdioServer(process.execPath, ['-e', script]),
        config: {
          transport: 'stdio',
          command: process.execPath,
          args: ['-e', script],
          enabled: true,
        },
      },
      vault,
      killGraceMs: 150,
    });
    clients.push(client);
    expect((await client.listTools()).map((tool) => tool.name)).toEqual(['ping']);

    const pids = JSON.parse(await waitForFile(pidFile)) as { parent: number; child: number };
    expect(isAlive(pids.parent)).toBe(true);
    expect(isAlive(pids.child)).toBe(true);

    await client.close();
    expect(await waitForDead(pids.parent)).toBe(true);
    expect(await waitForDead(pids.child)).toBe(true);
  });
});
