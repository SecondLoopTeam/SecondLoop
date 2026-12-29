/**
 * Self-hosted MCP client runtime (Issue #89 WP1).
 *
 * Uses the AI SDK MCP client (`@ai-sdk/mcp`) with two custom transports so every transport
 * still obeys the selfhost security/lifecycle contract:
 *
 * - **stdio** (`McpStdioTransport`): spawns a detached child (own process group), injects
 *   ONLY a minimal base environment whitelist + the explicitly declared `env:<NAME>` slots
 *   (never inheriting the control-plane process env), tracks stderr for Chinese diagnostics,
 *   and closes with SIGTERM → grace → SIGKILL on the whole process group.
 * - **remote** (`McpRemoteTransport`): probes Streamable HTTP first and falls back to the
 *   legacy HTTP+SSE transport on `400/404/405`, injecting headers resolved from
 *   `credentialRefs` / `headersRefs` (or OAuth) per request.
 *
 * A process-level registry kills every live stdio process group on `exit` / `SIGTERM` /
 * `SIGINT`, so a server crash/restart never leaves orphaned MCP helper processes behind.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import type {
  CredentialRef,
  EnvironmentStorePort,
  McpCredentialSlot,
  McpHttpServerConfig,
  McpInvocationRequest,
  McpInvocationResult,
  McpServerRecord,
  McpStdioServerConfig,
  McpToolSummary,
  SecretVaultPort,
} from '@secondloop/core';
import {
  createMCPClient,
  type JSONRPCMessage,
  type MCPClient,
  type MCPTransport,
  type MCPTransportCloseOptions,
  type MCPTransportSendOptions,
} from '@ai-sdk/mcp';
import type { Tool as McpProtocolTool } from '@modelcontextprotocol/sdk/types.js';
import { McpClientError, McpError } from './mcp-errors.js';
import { assertMcpUrlAllowed } from './mcp-url.js';
import { registerRunSecret } from './secret-registry.js';

export interface McpToolDefinition {
  name: string;
  title?: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

export interface SelfhostMcpClient {
  listTools(): Promise<McpToolSummary[]>;
  /** Full tool definitions for the `mcp_tools` catalogue refresh (extra beyond the port). */
  listToolsDetailed(): Promise<McpToolDefinition[]>;
  /**
   * Invoke one tool. An optional `signal` cancels the in-flight request (Issue #93): the
   * transport aborts its fetch / sends the MCP cancellation notification while the configured
   * per-call timeout is preserved untouched.
   */
  callTool(
    request: McpInvocationRequest,
    callOptions?: { signal?: AbortSignal },
  ): Promise<McpInvocationResult>;
  close(): Promise<void>;
  /** Register every credential value this client resolved for one run's scrubbing registry. */
  registerSecretsForRun?(runId: string): void;
  readonly serverInfo?: { name?: string; version?: string };
  readonly closed: boolean;
}

export type McpEnvResolver = (workspaceId: string, key: string) => Promise<string | null>;

export interface SelfhostMcpClientOptions {
  server: McpServerRecord;
  vault: SecretVaultPort;
  /** Job that resolved this connection's credentials (registered for scrubbing). */
  runId?: string;
  environment?: EnvironmentStorePort;
  /** Override env-variable resolution (tests / custom stores); defaults to `environment`. */
  resolveEnvValue?: McpEnvResolver;
  /** Resolve an OAuth bearer token for a server (auto-refresh lives in mcp-oauth.ts). */
  resolveAuthorizationHeader?: (server: McpServerRecord) => Promise<string | null>;
  blockedPorts?: readonly number[];
  fetch?: typeof fetch;
  /** Override the base process env for tests; defaults to `process.env`. */
  spawnEnv?: NodeJS.ProcessEnv;
  /** Grace between SIGTERM and SIGKILL for a stdio process group (default 5000ms). */
  killGraceMs?: number;
  /** Fallback timeout when the config declares none (default 30s). */
  defaultTimeoutSec?: number;
}

const DEFAULT_TIMEOUT_SEC = 30;
const STDERR_TAIL_LIMIT = 4096;
const WINDOWS_TASKKILL_TIMEOUT_MS = 5_000;
const BASE_ENV_KEYS = ['PATH', 'HOME', 'LANG', 'TMPDIR', 'SHELL', 'USER'] as const;
const WINDOWS_ENV_KEYS = ['SystemRoot', 'TEMP', 'TMP', 'USERPROFILE', 'ComSpec'] as const;

/* ------------------------------------------------------------------ process group registry */

/** Live stdio children, keyed by pid (process-group id because `detached: true`). */
const activeStdioChildren = new Map<number, ChildProcess>();
let exitHooksInstalled = false;

function windowsTaskkillPath(): string {
  const root = process.env['SystemRoot']?.trim();
  return join(root ? root : 'C:\\Windows', 'System32', 'taskkill.exe');
}

function taskkillTreeSync(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    spawnSync(windowsTaskkillPath(), ['/PID', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      timeout: WINDOWS_TASKKILL_TIMEOUT_MS,
      windowsHide: true,
    });
  } catch {
    // Already gone or taskkill unavailable; nothing left to reap synchronously.
  }
}

function taskkillTree(pid: number): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve();
    };
    let killer: ChildProcess;
    try {
      killer = spawn(windowsTaskkillPath(), ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        shell: false,
        windowsHide: true,
      });
    } catch {
      resolve();
      return;
    }
    timer = setTimeout(() => {
      try {
        killer.kill('SIGKILL');
      } catch {
        // Already gone.
      }
      finish();
    }, WINDOWS_TASKKILL_TIMEOUT_MS);
    timer.unref?.();
    killer.once('error', finish);
    killer.once('close', finish);
  });
}

function signalProcessGroup(pid: number, signal: NodeJS.Signals): void {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    if (process.platform === 'win32') {
      taskkillTreeSync(pid);
      return;
    }
    process.kill(-pid, signal);
  } catch {
    // ESRCH: already gone; nothing to reap.
  }
}

function killAllStdioGroupsSync(): void {
  for (const pid of activeStdioChildren.keys()) signalProcessGroup(pid, 'SIGKILL');
  activeStdioChildren.clear();
}

function installProcessExitHooks(): void {
  if (exitHooksInstalled) return;
  exitHooksInstalled = true;
  // `exit` is synchronous: only a sync SIGKILL of each live group can run there.
  process.once('exit', () => killAllStdioGroupsSync());
  process.once('SIGTERM', () => killAllStdioGroupsSync());
  process.once('SIGINT', () => killAllStdioGroupsSync());
}

/* ------------------------------------------------------------------ error helpers */

function scrubSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 4) {
      out = out.split(secret).join('***');
    }
  }
  return out;
}

function missingCommandMessage(command: string): string {
  const base = command.split('/').pop() ?? command;
  if (base === 'npx' || base === 'pnpm' || base === 'npm' || base === 'node') {
    return `未找到本地命令「${command}」：请先安装 Node.js（含 npx），确认 npx 在 PATH 中后重试。`;
  }
  if (base === 'uvx' || base === 'uv' || base === 'pipx') {
    return `未找到本地命令「${command}」：请先安装 uv（https://docs.astral.sh/uv/），确认 uvx 在 PATH 中后重试。`;
  }
  return `未找到本地命令「${command}」：请确认已安装该命令并加入 PATH，或在服务器配置中填写绝对路径。`;
}

function spawnErrorMessage(error: unknown, command: string): McpClientError {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 'ENOENT') {
    return new McpClientError(missingCommandMessage(command), 'mcp_command_not_found', 400);
  }
  if (code === 'EACCES') {
    return new McpClientError(
      `本地命令「${command}」没有执行权限，请检查文件权限或改用「node」/「python」等方式调用。`,
      'mcp_command_permission_denied',
      400,
    );
  }
  const message = error instanceof Error ? error.message : String(error);
  return new McpClientError(
    `无法启动本地 MCP 命令「${command}」：${message}`,
    'mcp_spawn_failed',
    502,
  );
}

interface ErrorChainEntry {
  message: string;
  code?: string;
  statusCode?: number;
}

function errorChain(error: unknown): ErrorChainEntry[] {
  const out: ErrorChainEntry[] = [];
  const seen = new Set<unknown>();
  const visit = (value: unknown, depth: number): void => {
    if (depth > 8 || value === null || value === undefined || seen.has(value)) return;
    seen.add(value);
    if (typeof value === 'string') {
      out.push({ message: value });
      return;
    }
    if (typeof value !== 'object') return;
    const record = value as Record<string, unknown>;
    const message = typeof record['message'] === 'string' ? record['message'] : '';
    const code = typeof record['code'] === 'string' ? record['code'] : undefined;
    const statusCode = typeof record['statusCode'] === 'number' ? record['statusCode'] : undefined;
    if (message !== '' || code !== undefined || statusCode !== undefined) {
      out.push({ message, ...(code === undefined ? {} : { code }), ...(statusCode === undefined ? {} : { statusCode }) });
    }
    for (const key of ['cause', 'data'] as const) visit(record[key], depth + 1);
    if (Array.isArray(record['errors'])) {
      for (const entry of record['errors']) visit(entry, depth + 1);
    }
  };
  visit(error, 0);
  return out;
}

function isAbortLike(error: unknown): boolean {
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
    return true;
  }
  return errorChain(error).some(
    (entry) =>
      entry.code === 'ABORT_ERR' ||
      entry.code === 'ETIMEDOUT' ||
      /abort/iu.test(entry.message),
  );
}

/**
 * Map any SDK / transport / Node error into a Chinese `McpClientError` (idempotent for our own
 * `McpError`s). Never includes credential material.
 */
export function mapMcpClientError(
  error: unknown,
  context: {
    timeoutSec?: number;
    command?: string;
    transportError?: Error | null;
    secrets?: readonly string[];
  } = {},
): McpError {
  if (error instanceof McpError) {
    return context.secrets === undefined ? error : new McpError(error.code, scrubSecrets(error.message, context.secrets), error.statusCode, error.details);
  }
  const chain = errorChain(error);
  const joined = chain.map((entry) => entry.message).filter(Boolean).join(' | ');
  const lower = joined.toLowerCase();
  const secretList = context.secrets ?? [];
  const transportError = context.transportError ?? null;

  if (chain.some((entry) => entry.code === 'ENOENT') && context.command !== undefined) {
    return new McpClientError(missingCommandMessage(context.command), 'mcp_command_not_found', 400);
  }
  if (chain.some((entry) => entry.code === 'EACCES') && context.command !== undefined) {
    return new McpClientError(
      `本地命令「${context.command}」没有执行权限，请检查文件权限。`,
      'mcp_command_permission_denied',
      400,
    );
  }
  if (
    chain.some((entry) => entry.code === 'ECONNREFUSED' || entry.code === 'ENOTFOUND' || entry.code === 'EAI_AGAIN') ||
    lower.includes('fetch failed')
  ) {
    return new McpClientError(
      `无法连接到远程 MCP 服务器：${scrubSecrets(joined || '网络连接失败', secretList)}`,
      'mcp_network_error',
      502,
    );
  }
  if (
    chain.some((entry) => entry.code === 'ABORT_ERR') ||
    lower.includes('timed out') ||
    lower.includes('timeout') ||
    lower.includes('aborted') ||
    lower.includes('abort')
  ) {
    const sec = context.timeoutSec ?? DEFAULT_TIMEOUT_SEC;
    return new McpClientError(
      `MCP ${context.command === undefined ? '调用' : '握手'}超时（${String(sec)} 秒未响应），请检查该 MCP 服务器是否正常运行或适当调大超时时间。`,
      'mcp_timeout',
      504,
    );
  }
  if (lower.includes('connection closed') || lower.includes('closed client')) {
    if (transportError instanceof McpError) return transportError;
    if (transportError !== null) {
      return new McpClientError(
        scrubSecrets(transportError.message, secretList),
        'mcp_connection_closed',
        502,
      );
    }
    return new McpClientError('MCP 连接已关闭，请重试或在设置中心重新测试连接。', 'mcp_connection_closed', 502);
  }
  if (lower.includes('does not support tools')) {
    return new McpClientError(
      '该 MCP 服务器未声明 tools 能力，无法拉取或调用工具。',
      'mcp_tools_unsupported',
      502,
    );
  }
  const statusEntry = chain.find((entry) => typeof entry.statusCode === 'number');
  if (statusEntry?.statusCode !== undefined) {
    const status = statusEntry.statusCode;
    if (status === 401) {
      return new McpClientError(
        'MCP 服务器鉴权失败（HTTP 401）：请检查 API Key / 请求头凭据，或重新完成 OAuth 授权。',
        'mcp_auth_failed',
        401,
      );
    }
    if (status === 403) {
      return new McpClientError('无权访问该 MCP 服务器（HTTP 403），请检查凭据权限。', 'mcp_forbidden', 403);
    }
    if (status === 404 || status === 405) {
      return new McpClientError(
        `MCP 服务器地址不可用（HTTP ${String(status)}）：Streamable HTTP 与旧版 SSE 均未成功，请检查服务器地址是否正确。`,
        'mcp_endpoint_unavailable',
        502,
      );
    }
  }
  if (
    joined.includes('本地 MCP 进程') ||
    joined.includes('未找到本地命令') ||
    joined.includes('MCP 服务器返回了无法解析') ||
    (context.command !== undefined && (lower.includes('exited') || lower.includes('exit code')))
  ) {
    return new McpClientError(
      scrubSecrets(joined, secretList) || '本地 MCP 进程已异常退出。',
      transportError instanceof McpError ? transportError.code : 'mcp_process_exited',
      transportError instanceof McpError ? transportError.statusCode : 502,
    );
  }
  return new McpClientError(
    `MCP 连接失败：${scrubSecrets(joined || String(error), secretList)}`,
    'mcp_client_error',
    502,
  );
}

/* ------------------------------------------------------------------ transport base */

abstract class BaseMcpTransport implements MCPTransport {
  supportsProtocolVersionDiscovery = false;
  waitsForProtocolVersionDiscovery = false;
  sendsCancellationNotification = false;
  dropsAbortedResponses = false;
  protocolVersion?: string;
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;

  protected readonly pendingIds = new Set<string | number>();
  protected fatalError: Error | null = null;
  protected closed = false;
  protected secrets: string[] = [];

  /** The last fatal transport error, exposed for friendlier closed-connection messages. */
  get lastError(): Error | null {
    return this.fatalError;
  }

  setProtocolVersion(version: string): void {
    this.protocolVersion = version;
  }

  protected trackOutgoing(message: JSONRPCMessage): void {
    if ('method' in message) {
      const id = (message as { id?: string | number | null }).id;
      if (id !== undefined && id !== null) this.pendingIds.add(id);
    }
  }

  protected untrackOutgoing(id: string | number | undefined | null): void {
    if (id !== undefined && id !== null) this.pendingIds.delete(id);
  }

  protected deliver(message: JSONRPCMessage): void {
    const maybeResponse = message as unknown as { id?: string | number | null };
    if (!('method' in message) && maybeResponse.id !== undefined && maybeResponse.id !== null) {
      this.pendingIds.delete(maybeResponse.id);
    }
    this.onmessage?.(message);
  }

  protected failPending(error: Error): void {
    this.fatalError = error;
    const ids = [...this.pendingIds];
    this.pendingIds.clear();
    for (const id of ids) {
      this.deliver({
        jsonrpc: '2.0',
        id,
        error: { code: -32000, message: error.message },
      } as JSONRPCMessage);
    }
  }

  abstract start(): Promise<void>;
  abstract send(message: JSONRPCMessage, options?: MCPTransportSendOptions): Promise<void>;
  abstract close(options?: MCPTransportCloseOptions): Promise<void>;
}

/* ------------------------------------------------------------------ stdio transport */

interface StdioTransportOptions {
  command: string;
  args?: string[];
  cwd?: string;
  env: Record<string, string>;
  graceMs: number;
  secrets: string[];
}

class McpStdioTransport extends BaseMcpTransport {
  override supportsProtocolVersionDiscovery = false;
  private child: ChildProcess | null = null;
  private stderrTail = '';
  private exited = false;
  private exitPromise: Promise<void> | null = null;
  private resolveExit: (() => void) | null = null;
  private readonly options: StdioTransportOptions;

  constructor(options: StdioTransportOptions) {
    super();
    this.options = options;
    this.secrets = options.secrets;
  }

  override async start(): Promise<void> {
    if (this.child !== null) return;
    if (this.closed) throw new McpClientError('MCP 连接已关闭。', 'mcp_connection_closed', 502);
    installProcessExitHooks();
    const { command, args, cwd, env } = this.options;
    this.exitPromise = new Promise<void>((resolve) => {
      this.resolveExit = resolve;
    });
    let child: ChildProcess;
    try {
      child = spawn(command, args ?? [], {
        cwd,
        env,
        shell: false,
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      throw spawnErrorMessage(error, command);
    }
    this.child = child;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      child.once('spawn', () => {
        settled = true;
        resolve();
      });
      child.once('error', (error) => {
        if (!settled) {
          settled = true;
          const mapped = spawnErrorMessage(error, command);
          this.exited = true;
          this.fatalError = mapped;
          this.child = null;
          this.resolveExit?.();
          reject(mapped);
          return;
        }
        // Post-spawn stream/process error: fail any in-flight request with a Chinese message.
        const mapped = spawnErrorMessage(error, command);
        this.failPending(mapped);
        this.onerror?.(mapped);
      });
    });

    if (typeof child.pid === 'number') activeStdioChildren.set(child.pid, child);

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    let buffer = '';
    child.stdout?.on('data', (chunk: string) => {
      buffer += chunk;
      let newline = buffer.indexOf('\n');
      while (newline >= 0) {
        const line = buffer.slice(0, newline).replace(/\r$/u, '').trim();
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf('\n');
        if (line === '') continue;
        this.handleStdoutLine(line);
      }
    });
    child.stderr?.on('data', (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-STDERR_TAIL_LIMIT);
    });
    child.stdin?.on('error', () => {
      // EPIPE after exit is already reported by the exit handler.
    });
    child.on('exit', (code, signal) => this.handleExit(code, signal));
    child.on('close', (code, signal) => this.handleExit(code, signal));
  }

  private handleStdoutLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      const error = new McpClientError(
        `MCP 服务器返回了无法解析的 JSON 数据：${line.slice(0, 120)}`,
        'mcp_invalid_json',
        502,
      );
      this.failPending(error);
      return;
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      this.failPending(new McpClientError('MCP 服务器返回了非法消息格式。', 'mcp_invalid_message', 502));
      return;
    }
    this.deliver(parsed as JSONRPCMessage);
  }

  private handleExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.exited) return;
    this.exited = true;
    if (typeof this.child?.pid === 'number') activeStdioChildren.delete(this.child.pid);
    this.resolveExit?.();
    const tail = scrubSecrets(this.stderrTail.trim(), this.secrets);
    const detailParts: string[] = [];
    if (code !== null) detailParts.push(`退出码 ${String(code)}`);
    if (signal !== null) detailParts.push(`信号 ${signal}`);
    const detail = detailParts.length === 0 ? '未知原因' : detailParts.join('，');
    const message =
      tail === ''
        ? `本地 MCP 进程异常退出（${detail}），请检查命令与参数是否正确。`
        : `本地 MCP 进程异常退出（${detail}）：${tail.length > 500 ? tail.slice(-500) : tail}`;
    const error = new McpClientError(message, 'mcp_process_exited', 502);
    this.failPending(error);
    this.onerror?.(error);
  }

  override async send(message: JSONRPCMessage, options?: MCPTransportSendOptions): Promise<void> {
    if (this.fatalError !== null) throw this.fatalError;
    if (this.closed || this.exited || this.child?.stdin === null || this.child?.stdin === undefined) {
      throw new McpClientError('MCP 本地进程已关闭，无法发送请求。', 'mcp_connection_closed', 502);
    }
    if (options?.signal?.aborted === true) {
      throw new McpClientError('MCP 请求已取消。', 'mcp_cancelled', 499);
    }
    this.trackOutgoing(message);
    const line = `${JSON.stringify(message)}\n`;
    await new Promise<void>((resolve, reject) => {
      try {
        this.child?.stdin?.write(line, (error) => {
          if (error !== null && error !== undefined) {
            this.untrackOutgoing((message as { id?: string | number }).id);
            reject(
              new McpClientError(
                `向本地 MCP 进程发送请求失败：${error.message}`,
                'mcp_write_failed',
                502,
              ),
            );
            return;
          }
          resolve();
        });
      } catch (error) {
        this.untrackOutgoing((message as { id?: string | number }).id);
        reject(
          new McpClientError(
            `向本地 MCP 进程发送请求失败：${error instanceof Error ? error.message : String(error)}`,
            'mcp_write_failed',
            502,
          ),
        );
      }
    });
  }

  override async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const child = this.child;
    if (child === null) return;
    const pid = child.pid;
    if (typeof pid === 'number') activeStdioChildren.delete(pid);
    if (process.platform === 'win32') {
      if (this.exited) {
        this.child = null;
        return;
      }
      // Windows has no process groups or SIGTERM escalation: kill the whole tree with
      // `taskkill /T /F` so grandchildren cannot outlive the MCP client.
      if (typeof pid === 'number') await taskkillTree(pid);
      else child.kill('SIGKILL');
      if (!this.exited) {
        await Promise.race([
          (this.exitPromise ?? Promise.resolve()).then(() => true),
          new Promise<boolean>((resolve) => {
            const timer = setTimeout(() => resolve(false), 200);
            timer.unref?.();
          }),
        ]);
      }
      this.child = null;
      return;
    }
    if (this.exited) {
      // The leader is gone; still SIGKILL the group to reap any grandchildren left behind.
      if (typeof pid === 'number') signalProcessGroup(pid, 'SIGKILL');
      return;
    }
    if (typeof pid === 'number') signalProcessGroup(pid, 'SIGTERM');
    else child.kill('SIGTERM');
    const graceMs = Math.max(10, this.options.graceMs);
    const exited = await Promise.race([
      (this.exitPromise ?? Promise.resolve()).then(() => true),
      new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), graceMs);
        timer.unref?.();
      }),
    ]);
    // Always SIGKILL the group afterwards: the leader may have exited while its grandchildren
    // ignored SIGTERM and kept the group alive.
    if (typeof pid === 'number') signalProcessGroup(pid, 'SIGKILL');
    else child.kill('SIGKILL');
    if (!exited) {
      await Promise.race([
        this.exitPromise ?? Promise.resolve(),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 200);
          timer.unref?.();
        }),
      ]);
    }
    this.child = null;
  }
}

/* ------------------------------------------------------------------ remote transport (HTTP + SSE) */

interface RemoteTransportOptions {
  url: string;
  mode: 'streamable_http' | 'sse';
  staticHeaders: Record<string, string>;
  dynamicHeaders?: () => Promise<Record<string, string>>;
  fetchImpl?: typeof fetch;
  secrets: string[];
  /** Same blocked-port list the initial URL was checked against, reused for SSE endpoints. */
  blockedPorts?: readonly number[];
}

function createSseParser(
  onEvent: (event: string, data: string) => void,
): { feed(chunk: string): void; end(): void } {
  let buffer = '';
  let eventName = '';
  let dataLines: string[] = [];
  const dispatch = (): void => {
    if (dataLines.length === 0 && eventName === '') return;
    const data = dataLines.join('\n');
    const name = eventName === '' ? 'message' : eventName;
    eventName = '';
    dataLines = [];
    onEvent(name, data);
  };
  const processLine = (line: string): void => {
    if (line === '') {
      dispatch();
      return;
    }
    if (line.startsWith(':')) return;
    const colon = line.indexOf(':');
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') eventName = value;
    else if (field === 'data') dataLines.push(value);
  };
  return {
    feed(chunk: string): void {
      buffer += chunk;
      let newline = buffer.indexOf('\n');
      while (newline >= 0) {
        const line = buffer.slice(0, newline).replace(/\r$/u, '');
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf('\n');
        processLine(line);
      }
    },
    end(): void {
      if (buffer !== '') {
        processLine(buffer.replace(/\r$/u, ''));
        buffer = '';
      }
      dispatch();
    },
  };
}

class McpRemoteTransport extends BaseMcpTransport {
  override supportsProtocolVersionDiscovery = true;
  override waitsForProtocolVersionDiscovery = false;
  private readonly options: RemoteTransportOptions;
  private readonly fetchImpl: typeof fetch;
  private mode: 'streamable_http' | 'sse';
  private switchedToSse = false;
  private sessionId: string | undefined;
  private ssePostUrl: string | undefined;
  private sseController: AbortController | null = null;
  private sseStartPromise: Promise<void> | null = null;
  private initialized = false;

  constructor(options: RemoteTransportOptions) {
    super();
    this.options = options;
    this.mode = options.mode;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.secrets = options.secrets;
  }

  override setProtocolVersion(version: string): void {
    super.setProtocolVersion(version);
    if (this.mode === 'streamable_http') this.initialized = true;
  }

  override async start(): Promise<void> {
    if (this.closed) throw new McpClientError('MCP 连接已关闭。', 'mcp_connection_closed', 502);
    if (this.mode === 'sse') await this.ensureSseStarted();
  }

  private async buildHeaders(extra: Record<string, string>): Promise<Record<string, string>> {
    const dynamic = this.options.dynamicHeaders === undefined ? {} : await this.options.dynamicHeaders();
    return { ...this.options.staticHeaders, ...dynamic, ...extra };
  }

  /**
   * Credential headers may only travel to the configured MCP origin (scheme + host + port).
   * A redirect/endpoint that changes origin is rejected before any header is built or sent.
   */
  private assertSameOrigin(target: URL, label: string): void {
    const configured = new URL(this.options.url);
    if (target.origin !== configured.origin) {
      throw new McpClientError(
        `${label}与配置的 MCP 服务器地址不同源（${target.origin} ≠ ${configured.origin}），已拒绝连接以避免凭据跨源发送。`,
        'mcp_cross_origin_blocked',
        502,
      );
    }
  }

  private async ensureSseStarted(): Promise<void> {
    if (this.ssePostUrl !== undefined) return;
    if (this.sseStartPromise !== null) return this.sseStartPromise;
    this.sseStartPromise = this.startSseStream().catch((error: unknown) => {
      this.sseStartPromise = null;
      throw error;
    });
    return this.sseStartPromise;
  }

  private async startSseStream(): Promise<void> {
    const controller = new AbortController();
    this.sseController = controller;
    const headers = await this.buildHeaders({
      Accept: 'text/event-stream',
      'Cache-Control': 'no-cache',
    });
    let response: Response;
    try {
      response = await this.fetchImpl(this.options.url, {
        method: 'GET',
        headers,
        signal: controller.signal,
        redirect: 'error',
      });
    } catch (error) {
      throw this.networkError(error);
    }
    if (!response.ok) {
      throw this.httpStatusError(response.status, undefined);
    }
    const contentType = response.headers.get('content-type') ?? '';
    if (!contentType.toLowerCase().includes('text/event-stream')) {
      throw new McpClientError(
        `旧版 SSE 握手失败：服务器返回的内容类型不是 text/event-stream（实际为「${contentType || '未知'}」）。`,
        'mcp_sse_handshake_failed',
        502,
      );
    }
    const body = response.body;
    if (body === null) {
      throw new McpClientError('旧版 SSE 握手失败：服务器没有返回事件流。', 'mcp_sse_handshake_failed', 502);
    }

    let resolveEndpoint: () => void = () => undefined;
    let rejectEndpoint: (error: Error) => void = () => undefined;
    const endpointReady = new Promise<void>((resolve, reject) => {
      resolveEndpoint = resolve;
      rejectEndpoint = reject;
    });

    let endpointHandled = false;
    let endpointRejected = false;
    const failEndpoint = (error: Error): void => {
      if (endpointRejected) return;
      endpointRejected = true;
      const mapped =
        error instanceof McpError
          ? error
          : new McpClientError(
              '旧版 SSE 服务端返回的端点未通过安全校验。',
              'mcp_sse_endpoint_rejected',
              502,
            );
      this.failPending(mapped);
      this.onerror?.(mapped);
      rejectEndpoint(mapped);
      this.sseController?.abort();
    };
    const acceptEndpoint = (raw: string): void => {
      // Legacy SSE announces its POST endpoint once; ignore later endpoint frames so a
      // hijacked stream can never swap the target after the handshake.
      if (endpointHandled) return;
      endpointHandled = true;
      let resolved: URL;
      try {
        resolved = new URL(raw.trim(), this.options.url);
      } catch {
        failEndpoint(
          new McpClientError(
            `旧版 SSE 服务端返回了无效的端点地址：「${raw}」`,
            'mcp_sse_endpoint_invalid',
            502,
          ),
        );
        return;
      }
      void (async () => {
        try {
          // Same SSRF / protocol / port policy as the configured URL.
          await assertMcpUrlAllowed(resolved.href, {
            ...(this.options.blockedPorts === undefined
              ? {}
              : { blockedPorts: this.options.blockedPorts }),
          });
          this.assertSameOrigin(resolved, '旧版 SSE 服务端返回的端点');
          this.ssePostUrl = resolved.href;
          resolveEndpoint();
        } catch (error) {
          failEndpoint(error instanceof Error ? error : new Error(String(error)));
        }
      })();
    };

    const parser = createSseParser((event, data) => {
      if (event === 'endpoint') {
        acceptEndpoint(data);
        return;
      }
      if (data.trim() === '') return;
      try {
        const parsed: unknown = JSON.parse(data);
        if (Array.isArray(parsed)) {
          for (const entry of parsed) this.deliver(entry as JSONRPCMessage);
        } else {
          this.deliver(parsed as JSONRPCMessage);
        }
      } catch {
        // Ignore non-JSON keep-alive/comments on the legacy SSE stream.
      }
    });

    void (async () => {
      const reader = body.getReader();
      const decoder = new TextDecoder();
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          if (value !== undefined) parser.feed(decoder.decode(value, { stream: true }));
        }
        const rest = decoder.decode();
        if (rest !== '') parser.feed(rest);
        parser.end();
        if (!this.closed && !endpointRejected) {
          const error = new McpClientError(
            '旧版 SSE 事件流已结束，请检查 MCP 服务器是否正常。',
            'mcp_sse_closed',
            502,
          );
          rejectEndpoint(error);
          this.failPending(error);
          this.onerror?.(error);
        }
      } catch (error) {
        if (!this.closed && !endpointRejected) {
          const mapped =
            error instanceof McpError
              ? error
              : new McpClientError(
                  `旧版 SSE 连接中断：${error instanceof Error ? error.message : String(error)}`,
                  'mcp_sse_failed',
                  502,
                );
          rejectEndpoint(mapped);
          this.failPending(mapped);
          this.onerror?.(mapped);
        }
      }
    })();

    await endpointReady;
  }

  private async switchToSse(): Promise<void> {
    if (this.switchedToSse) return;
    this.switchedToSse = true;
    this.mode = 'sse';
    await this.ensureSseStarted();
  }

  private networkError(error: unknown): Error {
    // Preserve AbortError/TimeoutError so the outer mapper can translate the configured timeout
    // into a readable Chinese timeout message instead of a generic network failure.
    if (error instanceof McpError || isAbortLike(error)) return error as Error;
    const chain = errorChain(error);
    const message = chain.map((entry) => entry.message).filter(Boolean).join(' | ');
    return new McpClientError(
      `无法连接远程 MCP 服务器：${scrubSecrets(message || String(error), this.secrets)}`,
      'mcp_network_error',
      502,
    );
  }

  private httpStatusError(status: number, detail?: string): McpClientError {
    const suffix = detail === undefined || detail === '' ? '' : `（${detail}）`;
    if (status === 401) {
      return new McpClientError(
        `MCP 服务器鉴权失败（HTTP 401）${suffix}：请检查 API Key / 请求头凭据，或重新完成 OAuth 授权。`,
        'mcp_auth_failed',
        401,
      );
    }
    if (status === 403) {
      return new McpClientError(
        `无权访问该 MCP 服务器（HTTP 403）${suffix}，请检查凭据权限。`,
        'mcp_forbidden',
        403,
      );
    }
    if (status === 404 || status === 405) {
      return new McpClientError(
        `MCP 服务器地址不可用（HTTP ${String(status)}）：Streamable HTTP 与旧版 SSE 均未成功，请检查地址是否正确。`,
        'mcp_endpoint_unavailable',
        502,
      );
    }
    if (status >= 500) {
      return new McpClientError(
        `远程 MCP 服务器暂时不可用（HTTP ${String(status)}）${suffix}，请稍后重试。`,
        'mcp_remote_unavailable',
        502,
      );
    }
    return new McpClientError(
      `远程 MCP 服务器拒绝了请求（HTTP ${String(status)}）${suffix}。`,
      'mcp_http_error',
      400,
    );
  }

  private async postJson(
    targetUrl: string,
    message: JSONRPCMessage,
    options: { ssePost: boolean; signal?: AbortSignal | undefined },
  ): Promise<void> {
    let target: URL;
    try {
      target = new URL(targetUrl);
    } catch {
      throw new McpClientError('MCP 请求目标地址无效。', 'mcp_request_target_invalid', 502);
    }
    // Defence in depth: even a future caller passing an unchecked URL cannot leak credentials
    // off-origin. Every fetch below also uses `redirect: 'error'`, so a cross-origin redirect
    // is rejected by fetch before any header can be replayed.
    this.assertSameOrigin(target, 'MCP 请求目标');
    const headers = await this.buildHeaders({
      'Content-Type': 'application/json',
      Accept: options.ssePost ? 'application/json' : 'application/json, text/event-stream',
      ...(this.mode === 'streamable_http' && this.sessionId !== undefined
        ? { 'Mcp-Session-Id': this.sessionId }
        : {}),
      ...(this.initialized && this.protocolVersion !== undefined
        ? { 'MCP-Protocol-Version': this.protocolVersion }
        : {}),
    });
    const signals: AbortSignal[] = [];
    if (options.signal !== undefined) signals.push(options.signal);
    if (this.sseController !== null) signals.push(this.sseController.signal);
    const signal = signals.length === 0 ? undefined : signals.length === 1 ? signals[0] : AbortSignal.any(signals);
    let response: Response;
    try {
      response = await this.fetchImpl(targetUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(message),
        ...(signal === undefined ? {} : { signal }),
        redirect: 'error',
      });
    } catch (error) {
      throw this.networkError(error);
    }
    const sessionHeader = response.headers.get('mcp-session-id');
    if (sessionHeader !== null && sessionHeader !== '') this.sessionId = sessionHeader;

    if (!response.ok) {
      const bodyText = await response.text().catch(() => '');
      if (
        !options.ssePost &&
        !this.switchedToSse &&
        (response.status === 400 || response.status === 404 || response.status === 405)
      ) {
        // Spec §1/§3: probe Streamable HTTP first, fall back to legacy HTTP+SSE on 400/404/405.
        await response.body?.cancel().catch(() => undefined);
        await this.switchToSse();
        await this.postJson(this.ssePostUrl as string, message, { ssePost: true, signal: options.signal });
        return;
      }
      throw this.httpStatusError(
        response.status,
        bodyText.trim().slice(0, 200),
      );
    }

    if (response.status === 202 || response.status === 204) {
      await response.body?.cancel().catch(() => undefined);
      return;
    }
    const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
    if (contentType.includes('text/event-stream')) {
      await this.consumeResponseSse(response, options.signal);
      return;
    }
    const text = await response.text();
    if (text.trim() === '') return;
    try {
      const parsed: unknown = JSON.parse(text);
      if (Array.isArray(parsed)) {
        for (const entry of parsed) this.deliver(entry as JSONRPCMessage);
      } else {
        this.deliver(parsed as JSONRPCMessage);
      }
    } catch {
      throw new McpClientError(
        `MCP 服务器返回了无法解析的响应：${text.slice(0, 120)}`,
        'mcp_invalid_json',
        502,
      );
    }
  }

  private async consumeResponseSse(response: Response, signal: AbortSignal | undefined): Promise<void> {
    const body = response.body;
    if (body === null) return;
    const reader = body.getReader();
    const decoder = new TextDecoder();
    const parser = createSseParser((_event, data) => {
      if (data.trim() === '') return;
      try {
        const parsed: unknown = JSON.parse(data);
        if (Array.isArray(parsed)) {
          for (const entry of parsed) this.deliver(entry as JSONRPCMessage);
        } else {
          this.deliver(parsed as JSONRPCMessage);
        }
      } catch {
        // Ignore non-JSON SSE events.
      }
    });
    try {
      for (;;) {
        if (signal?.aborted === true) break;
        const { value, done } = await reader.read();
        if (done) break;
        if (value !== undefined) parser.feed(decoder.decode(value, { stream: true }));
      }
      const rest = decoder.decode();
      if (rest !== '') parser.feed(rest);
      parser.end();
    } finally {
      reader.releaseLock();
    }
  }

  override async send(message: JSONRPCMessage, options?: MCPTransportSendOptions): Promise<void> {
    if (this.fatalError !== null) throw this.fatalError;
    if (this.closed) throw new McpClientError('MCP 连接已关闭。', 'mcp_connection_closed', 502);
    if (options?.signal?.aborted === true) {
      throw new McpClientError('MCP 请求已取消。', 'mcp_cancelled', 499);
    }
    this.trackOutgoing(message);
    const messageId = (message as { id?: string | number }).id;
    try {
      if (this.mode === 'sse') {
        await this.ensureSseStarted();
        await this.postJson(this.ssePostUrl as string, message, {
          ssePost: true,
          signal: options?.signal,
        });
      } else {
        await this.postJson(this.options.url, message, {
          ssePost: false,
          signal: options?.signal,
        });
        this.initialized = true;
      }
    } catch (error) {
      this.untrackOutgoing(messageId);
      // A send-side failure for one request must reject that request, but keep the transport
      // usable for a retry unless it's a fatal close/handshake error.
      throw error;
    }
  }

  override async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.sseController?.abort();
    this.sseController = null;
    this.pendingIds.clear();
  }
}

/* ------------------------------------------------------------------ credential resolution */

function envKeyResolver(
  options: SelfhostMcpClientOptions,
): (key: string) => Promise<string | null> {
  const workspaceId = options.server.workspaceId;
  if (options.resolveEnvValue !== undefined) {
    return (key) => options.resolveEnvValue!(workspaceId, key);
  }
  const environment = options.environment;
  if (environment === undefined) {
    return async () => null;
  }
  return async (key) => {
    const values = await environment.resolveForRun([key], {
      runId: `mcp:${options.server.id}`,
      workspaceId,
      actorId: 'mcp-runtime',
    });
    return values.find((entry) => entry.key === key)?.value ?? null;
  };
}

async function resolveVaultValue(
  vault: SecretVaultPort,
  workspaceId: string,
  vaultId: string,
  label: string,
): Promise<string> {
  const value = await vault.get(workspaceId, vaultId);
  if (value === null) {
    throw new McpClientError(
      `缺少${label}对应的加密凭据（${vaultId}），请在设置中心重新填写后保存。`,
      'mcp_credential_missing',
      400,
    );
  }
  return value;
}

async function resolveCredentialRef(
  ref: CredentialRef,
  label: string,
  options: {
    workspaceId: string;
    vault: SecretVaultPort;
    resolveEnv: (key: string) => Promise<string | null>;
  },
): Promise<string> {
  if (ref.kind === 'literal') {
    throw new McpClientError(
      `${label}仍以明文形式存在，请先在设置中心转存到加密凭据库。`,
      'mcp_credential_not_migrated',
      400,
    );
  }
  if (ref.kind === 'vault') {
    return resolveVaultValue(options.vault, options.workspaceId, ref.vaultId, label);
  }
  const value = await options.resolveEnv(ref.key);
  if (value === null) {
    throw new McpClientError(
      `缺少${label}引用的环境变量「${ref.key}」，请在设置中心的环境变量中补齐。`,
      'mcp_environment_missing',
      400,
    );
  }
  return value;
}

async function resolveHttpHeaders(
  server: McpServerRecord,
  options: SelfhostMcpClientOptions,
  resolveEnv: (key: string) => Promise<string | null>,
): Promise<{ headers: Record<string, string>; secrets: string[] }> {
  const config = server.config as McpHttpServerConfig;
  const headers: Record<string, string> = {};
  const secrets: string[] = [];
  const seen = new Set<string>();
  for (const [name, ref] of Object.entries(config.headersRefs ?? {})) {
    const value = await resolveCredentialRef(ref, `请求头「${name}」`, {
      workspaceId: server.workspaceId,
      vault: options.vault,
      resolveEnv,
    });
    headers[name] = value;
    secrets.push(value);
    seen.add(name.toLowerCase());
  }
  // Fallback for vault-backed header slots mirrored only in `credential_refs`.
  for (const slot of server.credentialRefs) {
    if (!slot.slot.startsWith('header:')) continue;
    const name = slot.slot.slice('header:'.length);
    if (seen.has(name.toLowerCase())) continue;
    if (slot.kind === 'vault' && slot.vaultId !== undefined) {
      const value = await resolveVaultValue(options.vault, server.workspaceId, slot.vaultId, `请求头「${name}」`);
      headers[name] = value;
      secrets.push(value);
      seen.add(name.toLowerCase());
    }
  }
  return { headers, secrets };
}

function resolveStdioEnvironment(
  server: McpServerRecord,
  options: SelfhostMcpClientOptions,
  resolveEnv: (key: string) => Promise<string | null>,
): Promise<{ env: Record<string, string>; secrets: string[] }> {
  return (async () => {
    const baseEnv = options.spawnEnv ?? process.env;
    const env: Record<string, string> = {};
    for (const key of BASE_ENV_KEYS) {
      const value = baseEnv[key];
      if (typeof value === 'string' && value !== '') env[key] = value;
    }
    if (process.platform === 'win32') {
      for (const key of WINDOWS_ENV_KEYS) {
        const value = baseEnv[key];
        if (typeof value === 'string' && value !== '') env[key] = value;
      }
    }
    const secrets: string[] = [];
    for (const slot of server.credentialRefs) {
      if (!slot.slot.startsWith('env:')) continue;
      // `slot` names the variable injected into the child; an optional `envKey` names the
      // workspace env SOURCE to read (alias binding, e.g. GITHUB_TOKEN ← {{env:GITHUB_PAT}}).
      const targetKey = slot.slot.slice('env:'.length);
      const sourceKey = slot.envKey ?? targetKey;
      let value: string;
      if (slot.kind === 'vault') {
        if (slot.vaultId === undefined) {
          throw new McpClientError(
            `环境变量「${targetKey}」的凭据槽位缺少 vaultId 指针，请在设置中心重新保存。`,
            'mcp_credential_missing',
            400,
          );
        }
        value = await resolveVaultValue(
          options.vault,
          server.workspaceId,
          slot.vaultId,
          `环境变量「${targetKey}」`,
        );
      } else {
        const resolved = await resolveEnv(sourceKey);
        if (resolved === null) {
          throw new McpClientError(
            `缺少本地 MCP 服务器引用的环境变量「${sourceKey}」，请在设置中心的环境变量中补齐。`,
            'mcp_environment_missing',
            400,
          );
        }
        value = resolved;
      }
      env[targetKey] = value;
      secrets.push(value);
    }
    return { env, secrets };
  })();
}

function deriveToolSummary(definition: McpToolDefinition): McpToolSummary {
  const annotations = definition.annotations;
  const readOnlyHint = annotations?.['readOnlyHint'] === true ? true : undefined;
  const destructiveHint = annotations?.['destructiveHint'] === true;
  const dangerousHint = readOnlyHint === true ? false : destructiveHint || readOnlyHint !== true;
  return {
    name: definition.name,
    ...(definition.title === undefined || definition.title === '' ? {} : { title: definition.title }),
    ...(definition.description === undefined || definition.description === ''
      ? {}
      : { description: definition.description }),
    ...(readOnlyHint === undefined ? {} : { readOnlyHint }),
    dangerousHint,
  };
}

function normalizeToolDefinition(raw: unknown): McpToolDefinition | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  // Type-level interop with the official SDK's canonical `Tool` shape; parsing stays tolerant
  // because a legacy server may ship non-strict schema fields.
  const record = raw as Partial<Pick<McpProtocolTool, 'name'>> & Record<string, unknown>;
  if (typeof record['name'] !== 'string' || record['name'].trim() === '') return null;
  const annotations =
    record['annotations'] !== null &&
    typeof record['annotations'] === 'object' &&
    !Array.isArray(record['annotations'])
      ? (record['annotations'] as Record<string, unknown>)
      : undefined;
  const inputSchema =
    record['inputSchema'] !== null &&
    typeof record['inputSchema'] === 'object' &&
    !Array.isArray(record['inputSchema'])
      ? (record['inputSchema'] as Record<string, unknown>)
      : {};
  const outputSchema =
    record['outputSchema'] !== null &&
    typeof record['outputSchema'] === 'object' &&
    !Array.isArray(record['outputSchema'])
      ? (record['outputSchema'] as Record<string, unknown>)
      : undefined;
  const title =
    typeof record['title'] === 'string'
      ? record['title']
      : typeof annotations?.['title'] === 'string'
        ? (annotations['title'] as string)
        : undefined;
  const description = typeof record['description'] === 'string' ? record['description'] : undefined;
  return {
    name: record['name'].trim(),
    ...(title === undefined || title === '' ? {} : { title }),
    ...(description === undefined || description === '' ? {} : { description }),
    inputSchema,
    ...(outputSchema === undefined ? {} : { outputSchema }),
    ...(annotations === undefined ? {} : { annotations }),
  };
}

function normalizeCallToolResult(raw: unknown): McpInvocationResult {
  const record =
    raw !== null && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  const content = Array.isArray(record['content'])
    ? (record['content'] as unknown[]).filter(
        (entry): entry is Record<string, unknown> =>
          entry !== null && typeof entry === 'object' && !Array.isArray(entry),
      )
    : [];
  const structured =
    record['structuredContent'] !== null &&
    typeof record['structuredContent'] === 'object' &&
    !Array.isArray(record['structuredContent'])
      ? (record['structuredContent'] as Record<string, unknown>)
      : undefined;
  return {
    content,
    isError: record['isError'] === true,
    ...(structured === undefined ? {} : { structured }),
  };
}

/* ------------------------------------------------------------------ client factory */

export async function createSelfhostMcpClient(
  options: SelfhostMcpClientOptions,
): Promise<SelfhostMcpClient> {
  const { server } = options;
  const config = server.config;
  const timeoutSec = config.timeoutSec ?? options.defaultTimeoutSec ?? DEFAULT_TIMEOUT_SEC;
  const timeoutMs = Math.max(50, Math.round(timeoutSec * 1000));
  const resolveEnv = envKeyResolver(options);
  const killGraceMs = options.killGraceMs ?? 5000;

  let transport: BaseMcpTransport;
  let secrets: string[] = [];
  let staticHeaders: Record<string, string> = {};
  let dynamicHeaders: (() => Promise<Record<string, string>>) | undefined;
  /** Deduplicate credential values so a long-lived client never grows per request. */
  const rememberSecret = (value: string): void => {
    if (typeof value !== 'string' || value === '') return;
    if (!secrets.includes(value)) secrets.push(value);
  };

  if (config.transport === 'stdio') {
    const stdio = config as McpStdioServerConfig;
    const resolved = await resolveStdioEnvironment(server, options, resolveEnv);
    secrets = [];
    for (const value of resolved.secrets) rememberSecret(value);
    transport = new McpStdioTransport({
      command: stdio.command,
      ...(stdio.args === undefined ? {} : { args: stdio.args }),
      ...(stdio.cwd === undefined ? {} : { cwd: stdio.cwd }),
      env: resolved.env,
      graceMs: killGraceMs,
      secrets,
    });
  } else {
    const httpConfig = config as McpHttpServerConfig;
    await assertMcpUrlAllowed(httpConfig.url, {
      ...(options.blockedPorts === undefined ? {} : { blockedPorts: options.blockedPorts }),
    });
    const resolvedHeaders = await resolveHttpHeaders(server, options, resolveEnv);
    staticHeaders = resolvedHeaders.headers;
    for (const value of resolvedHeaders.secrets) rememberSecret(value);
    if (httpConfig.oauthConnectionId !== undefined && options.resolveAuthorizationHeader !== undefined) {
      const resolveAuthorization = options.resolveAuthorizationHeader;
      dynamicHeaders = async (): Promise<Record<string, string>> => {
        const hasAuth = Object.keys(staticHeaders).some((name) => name.toLowerCase() === 'authorization');
        if (hasAuth) return {};
        const token = await resolveAuthorization(server);
        if (token === null || token === '') return {};
        // Only remember the value locally; the caller (mcp-runtime) registers it for the
        // CURRENT run after each call. Never rewrite it onto the connection's creation runId,
        // which may already be cleared while this shared client serves later runs.
        rememberSecret(token);
        return { Authorization: `Bearer ${token}` };
      };
    }
    transport = new McpRemoteTransport({
      url: httpConfig.url,
      mode: httpConfig.transport === 'sse' ? 'sse' : 'streamable_http',
      staticHeaders,
      ...(dynamicHeaders === undefined ? {} : { dynamicHeaders }),
      ...(options.fetch === undefined ? {} : { fetchImpl: options.fetch }),
      secrets,
      ...(options.blockedPorts === undefined ? {} : { blockedPorts: options.blockedPorts }),
    });
  }

  const registerSecretsForRun = (runId: string): void => {
    if (typeof runId !== 'string' || runId === '') return;
    for (const secret of secrets) registerRunSecret(runId, secret);
  };
  if (options.runId !== undefined && options.runId !== '') {
    registerSecretsForRun(options.runId);
  }

  let mcpClient: MCPClient | null = null;
  let closed = false;
  let closePromise: Promise<void> | null = null;
  const command = config.transport === 'stdio' ? (config as McpStdioServerConfig).command : undefined;

  try {
    const created = await createMCPClient({
      transport,
      clientName: 'secondloop-mcp',
      version: '0.1.0',
      // Only Streamable HTTP advertises modern `server/discover`; legacy SSE/stdio go straight
      // to `initialize`, and a legacy HTTP server still falls back to `initialize` after a
      // method-not-found / timeout discovery response.
      protocolVersionDiscovery: config.transport === 'streamable_http',
      initializationOptions: { timeout: timeoutMs },
      maxRetries: 0,
      onUncaughtError: () => undefined,
    });
    mcpClient = created as MCPClient;
  } catch (error) {
    await transport.close().catch(() => undefined);
    throw mapMcpClientError(error, {
      timeoutSec,
      ...(command === undefined ? {} : { command }),
      transportError: transport.lastError,
      secrets,
    });
  }

  const close = (): Promise<void> => {
    if (closePromise !== null) return closePromise;
    closed = true;
    closePromise = (async () => {
      try {
        await mcpClient?.close();
      } catch {
        // ignore close errors
      }
      await transport.close().catch(() => undefined);
    })();
    return closePromise;
  };

  const invoke = async <T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
    if (closed) {
      throw new McpClientError('MCP 连接已关闭，请重试或在设置中心重新测试连接。', 'mcp_connection_closed', 502);
    }
    try {
      return await operation();
    } catch (error) {
      if (signal?.aborted === true) {
        // Caller-initiated cancellation (Issue #93): report it as a cancellation instead of a
        // timeout, and keep the connection alive so a shared HTTP/SSE client is not torn down
        // by one aborted request.
        throw new McpClientError('MCP 调用已取消。', 'mcp_cancelled', 499);
      }
      const mapped = mapMcpClientError(error, {
        timeoutSec,
        ...(command === undefined ? {} : { command }),
        transportError: transport.lastError,
        secrets,
      });
      if (mapped.code === 'mcp_timeout' || mapped.code === 'mcp_process_exited' || mapped.code === 'mcp_connection_closed') {
        // A timed-out or dead connection is unusable; tear it down so the next call reconnects.
        void close();
      }
      throw mapped;
    }
  };

  const listToolsDetailed = async (): Promise<McpToolDefinition[]> => {
    const result = await invoke(() =>
      mcpClient!.listTools({ options: { timeout: timeoutMs } }),
    );
    const rawTools = (result as { tools?: unknown }).tools;
    if (!Array.isArray(rawTools)) return [];
    const tools: McpToolDefinition[] = [];
    const seen = new Set<string>();
    for (const raw of rawTools) {
      const normalized = normalizeToolDefinition(raw);
      if (normalized === null || seen.has(normalized.name)) continue;
      seen.add(normalized.name);
      tools.push(normalized);
    }
    tools.sort((a, b) => a.name.localeCompare(b.name));
    return tools;
  };

  const info = mcpClient.serverInfo as { name?: unknown; version?: unknown } | undefined;

  return {
    get closed(): boolean {
      return closed;
    },
    ...(info !== undefined &&
    (typeof info.name === 'string' || typeof info.version === 'string')
      ? {
          serverInfo: {
            ...(typeof info.name === 'string' ? { name: info.name } : {}),
            ...(typeof info.version === 'string' ? { version: info.version } : {}),
          },
        }
      : {}),
    async listTools(): Promise<McpToolSummary[]> {
      return (await listToolsDetailed()).map(deriveToolSummary);
    },
    listToolsDetailed,
    async callTool(
      request: McpInvocationRequest,
      callOptions?: { signal?: AbortSignal },
    ): Promise<McpInvocationResult> {
      const signal = callOptions?.signal;
      if (signal?.aborted === true) {
        throw new McpClientError('MCP 调用已取消。', 'mcp_cancelled', 499);
      }
      const result = await invoke(
        () =>
          mcpClient!.callTool({
            name: request.toolName,
            arguments: request.arguments,
            options: {
              timeout: timeoutMs,
              ...(signal === undefined ? {} : { signal }),
            },
          }),
        signal,
      );
      return normalizeCallToolResult(result);
    },
    registerSecretsForRun,
    close,
  };
}

/** Resolve env base allowlist for a stdio child (exported for security-seam tests). */
export function stdioBaseEnvKeys(): readonly string[] {
  return process.platform === 'win32' ? [...BASE_ENV_KEYS, ...WINDOWS_ENV_KEYS] : BASE_ENV_KEYS;
}

/** Kill every live stdio process group immediately (used by tests and process shutdown). */
export function killAllMcpStdioProcessGroups(): void {
  killAllStdioGroupsSync();
}
