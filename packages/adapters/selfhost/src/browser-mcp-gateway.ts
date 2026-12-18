import { Buffer } from 'node:buffer';
import type {
  BrowserActionResult,
  BrowserLoginCheckpoint,
  BrowserProfileStorePort,
  BrowserProviderPort,
  SerializedBrowserState,
} from '@secondloop/core';
import { equalText, deriveSecret, hmacSha256Base64Url } from './signing.js';

/**
 * Zero-key Browser MCP Gateway.
 *
 * A Skill reaches a real browser only through this endpoint. It speaks the MCP Streamable
 * HTTP protocol the `@earendil-works/pi-mcp` client uses, and exposes exactly six semantic
 * tools — never cookies, localStorage, a raw CDP URL or an eval escape hatch. Every request
 * presents a short-lived `slpx.<payload>.<sig>` bearer token signed under the `browser-mcp`
 * purpose subkey, so an LLM proxy token (signed under `sandbox-proxy-token`) is rejected even
 * though both share the deployment root secret.
 *
 * A browser session is created lazily on the first tool call and keyed by the token's job
 * identity `(workspace, run, node, attempt)`, so every tool call of one step shares one
 * container and the next step gets a fresh, isolated one.
 */

const TOKEN_PREFIX = 'slpx';
const TOKEN_PURPOSE = 'browser-mcp';
/** The only protocol version this gateway answers; the client accepts it from its supported set. */
const MCP_PROTOCOL_VERSION = '2025-11-25';

export interface BrowserMcpTokenClaims {
  version: 1;
  actorId: string;
  workspaceId: string;
  runId: string;
  nodeId: string;
  attempt: number;
  /** Optional browser profile whose encrypted login state is injected on session create. */
  profileKey?: string;
  /** Domain allowlist this job may navigate; enforced again by the provider. */
  allowedDomains: string[];
  /** Unix seconds. */
  expiresAtSec: number;
}

export interface IssueBrowserMcpTokenParams {
  actorId: string;
  workspaceId: string;
  runId: string;
  nodeId: string;
  attempt: number;
  allowedDomains: string[];
  profileKey?: string;
  ttlSec?: number;
}

export interface BrowserToolEvent {
  /** The MCP tool name, e.g. `browser_goto`. */
  tool: string;
  /** `start` fires before the tool runs, `end` after it settles. */
  phase: 'start' | 'end';
  /** A redacted, single-line summary: host+path / ref / selector / mode / reason. */
  detail: string;
  /** Job identity the event belongs to, so the control plane can publish it. */
  runId: string;
  nodeId: string;
  attempt: number;
  /** The MCP tool-call id, letting a `start` pair with its `end`. */
  toolCallId?: string;
  /** Whether the completed call succeeded (only set on `phase: 'end'`). */
  ok?: boolean;
}

export interface BrowserMcpGatewayOptions {
  provider: BrowserProviderPort;
  /** Trusted-layer session helpers (page/context access) backed by the selfhost provider. */
  signingSecret: string;
  /** Optional profile store; when a token names a profileKey its state is injected. */
  profileStore?: BrowserProfileStorePort;
  /** Called when a Skill asks for human login, so the control plane can publish a checkpoint. */
  onCheckpointWaiting?: (checkpoint: BrowserLoginCheckpoint) => Promise<void>;
  /**
   * Called before and after every semantic browser tool call, so the operator's execution log
   * can show browser progress while the step is still running. The event carries only the
   * tool name and a redacted summary — never cookies, storage, a CDP endpoint or a screenshot.
   */
  onToolEvent?: (event: BrowserToolEvent) => void | Promise<void>;
  /** Default token lifetime; matches a node budget. */
  tokenTtlSec?: number;
  /** Default browser session lifetime. */
  maxSessionTtlSec?: number;
  /** Default session idle timeout. */
  idleTimeoutSec?: number;
  /** How long `request_human_login` waits for an in-place resume before suspending (ms). */
  humanLoginWaitMs?: number;
}

export interface BrowserMcpGateway {
  /** MCP Streamable HTTP entry point; mount at `POST /api/browser/mcp`. */
  handleHttpRequest(request: Request): Promise<Response>;
  /** Mint a job-scoped token for a browser-capable skill. */
  issueToken(params: IssueBrowserMcpTokenParams): { token: string; expiresAt: string };
  /** Wake a `request_human_login` waiting for this session; true when one was resumed. */
  resumePendingLogin(sessionId: string, currentUrl?: string): boolean;
  /**
   * Release the browser container a job step owns, right now.
   *
   * A browser step used to keep its container for the full idle timeout after the step had
   * already finished, so two consecutive browser steps hit the global concurrency ceiling.
   * The sandbox callback, both abort routes and the timeout kill call this instead of
   * waiting. Resolves true when a live session was found and released.
   */
  releaseJobSession(
    workspaceId: string,
    runId: string,
    nodeId: string,
    attempt: number,
    reason: string,
  ): Promise<boolean>;
  /** Test/ops helper: live sessions this gateway is holding. */
  listSessions(): Array<{ sessionId: string; workspaceId: string; runId: string; nodeId: string; attempt: number }>;
  /** Release every browser session this gateway created. */
  cleanup(): Promise<void>;
}

interface GatewaySession {
  sessionId: string;
  claims: BrowserMcpTokenClaims;
  createdAtMs: number;
}

interface PendingLogin {
  resolve: (result: { status: 'resumed' | 'suspended_for_later' | 'aborted'; currentUrl?: string; message: string }) => void;
  timer: ReturnType<typeof setTimeout>;
  currentUrl?: string;
}

const TOOL_DEFINITIONS = [
  {
    name: 'browser_goto',
    description: 'Navigate the sandboxed browser to an allowlisted URL.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string' },
        waitUntil: { type: 'string', enum: ['load', 'domcontentloaded', 'networkidle'] },
        timeoutMs: { type: 'number' },
      },
      required: ['url'],
    },
  },
  {
    name: 'browser_snapshot',
    description: 'Return the current page URL, title, readability text and interactive element refs.',
    inputSchema: {
      type: 'object',
      properties: { includeScreenshot: { type: 'boolean' } },
    },
  },
  {
    name: 'browser_click',
    description: 'Click an element by the ref from browser_snapshot, or a CSS selector.',
    inputSchema: {
      type: 'object',
      properties: { ref: { type: 'string' }, selector: { type: 'string' } },
    },
  },
  {
    name: 'browser_fill',
    description: 'Fill an input/text field by ref or CSS selector, optionally pressing Enter.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string' },
        selector: { type: 'string' },
        value: { type: 'string' },
        clear: { type: 'boolean' },
        pressEnter: { type: 'boolean' },
      },
      required: ['value'],
    },
  },
  {
    name: 'browser_extract',
    description: 'Extract readable text, links or tables from the page or a selector.',
    inputSchema: {
      type: 'object',
      properties: {
        selector: { type: 'string' },
        mode: { type: 'string', enum: ['text', 'markdown', 'links', 'table_json'] },
        maxChars: { type: 'number' },
      },
    },
  },
  {
    name: 'request_human_login',
    description:
      'Ask the operator to complete a login / 2FA / CAPTCHA via the interactive Live View, then resume or suspend.',
    inputSchema: {
      type: 'object',
      properties: {
        reason: { type: 'string' },
        currentUrl: { type: 'string' },
        hint: { type: 'string' },
      },
      required: ['reason'],
    },
  },
] as const;

/** Strip the few credential shapes a page or an error string could echo back. */
function redact(text: string): string {
  return text
    .replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, '$1[redacted]')
    .replace(/(Cookie:\s*)[^\n]+/gi, '$1[redacted]')
    .replace(/(slpx\.)[A-Za-z0-9._-]+/gi, '$1[redacted]')
    // A CDP websocket endpoint (with or without a devtools token) must never reach the log.
    .replace(/(wss?:\/\/)[^\s"'<>]*\/devtools\/[^\s"'<>]*/gi, '$1[redacted]')
    // A base64 screenshot echoed inside a reason/error string.
    .replace(/data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi, 'data:image/[redacted]')
    .replace(/("?(?:password|secret|token|api[_-]?key|authorization)"?\s*[:=]\s*")[^"]*(")/gi, '$1[redacted]$2');
}

/** Keys whose value is an opaque binary payload, not text to scrub. */
const OPAQUE_BINARY_KEYS = new Set(['screenshotBase64']);

/**
 * Redact every text field of a tool result, recursively.
 *
 * The gateway's whole reason to exist is that a Skill sandbox must never see credential
 * material. `redact()` used to run only when a tool returned a bare string, and every real
 * tool returns an object — so it never ran at all, and page text carrying `Bearer …`,
 * `Cookie: …` or a `"token":"…"` field went straight through. Recursing is what makes the
 * guarantee hold for the shapes the tools actually return.
 */
function redactResultValue(value: unknown): unknown {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map(redactResultValue);
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[key] = OPAQUE_BINARY_KEYS.has(key) ? entry : redactResultValue(entry);
    }
    return out;
  }
  return value;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/** The semantic tools whose calls are surfaced in the operator's execution log. */
const BROWSER_TOOL_NAMES = new Set([
  'browser_goto',
  'browser_snapshot',
  'browser_click',
  'browser_fill',
  'browser_extract',
  'request_human_login',
]);

/**
 * A redacted, Chinese, single-line summary of a browser tool call.
 *
 * Deliberately coarse: a goto exposes only host+path (the query/hash can carry a token), a
 * click/fill exposes the ref/selector (never a filled value), an extract its mode, and a
 * login request its reason. The prefix is Chinese so the operator's timeline never reads a
 * raw `ref:` / `selector:` / `mode:` engineering prefix.
 */
function toolEventDetail(name: string, args: Record<string, unknown>): string {
  const clean = (value: string): string => redact(value).replace(/\s+/gu, ' ').trim();
  const target = (): string | undefined => {
    const ref = asString(args.ref);
    if (ref !== undefined) return ref;
    return asString(args.selector);
  };
  switch (name) {
    case 'browser_goto': {
      const url = asString(args.url);
      if (url === undefined) return '';
      try {
        const parsed = new URL(url);
        return clean(`打开 ${parsed.host}${parsed.pathname}`);
      } catch {
        // `new URL` can reject a malformed value; strip `?query`/`#hash` before it reaches
        // the log so a token smuggled in the query string cannot leak.
        const stripped = url.split(/[?#]/u)[0] ?? url;
        return clean(`打开 ${stripped}`);
      }
    }
    case 'browser_click': {
      const where = target();
      return where === undefined ? '' : clean(`点击元素 ${where}`);
    }
    case 'browser_fill': {
      const where = target();
      return where === undefined ? '' : clean(`填写 ${where}`);
    }
    case 'browser_extract': {
      const mode = asString(args.mode);
      return mode === undefined ? '提取网页内容' : clean(`提取（${mode}）`);
    }
    case 'request_human_login': {
      const reason = asString(args.reason);
      return reason === undefined ? '' : clean(reason);
    }
    default:
      return '';
  }
}

/** A redacted, single-line, bounded error summary for a failed tool call. */
function summariseToolError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const summary = redact(raw).replace(/\s+/gu, ' ').trim().slice(0, 200);
  return summary === '' ? '浏览器工具调用失败' : summary;
}

/** The first text block of an MCP tool result, used to surface its `isError` reason. */
function resultText(result: Record<string, unknown>): string {
  const content = result['content'];
  if (Array.isArray(content)) {
    for (const block of content) {
      if (block !== null && typeof block === 'object') {
        const text = (block as { text?: unknown }).text;
        if (typeof text === 'string' && text !== '') return text;
      }
    }
  }
  return '';
}

export function createBrowserMcpGateway(options: BrowserMcpGatewayOptions): BrowserMcpGateway {
  const provider = options.provider;
  const tokenKey = deriveSecret(options.signingSecret, TOKEN_PURPOSE);
  const tokenTtlSec = options.tokenTtlSec ?? 600;
  const maxSessionTtlSec = options.maxSessionTtlSec ?? 900;
  const idleTimeoutSec = options.idleTimeoutSec ?? 120;
  const humanLoginWaitMs = options.humanLoginWaitMs ?? 300_000;

  const sessions = new Map<string, GatewaySession>();
  const creating = new Map<string, Promise<GatewaySession>>();
  const pendingLogins = new Map<string, PendingLogin>();

  function claimIdentity(claims: BrowserMcpTokenClaims): string {
    return `${claims.workspaceId}\u0000${claims.runId}\u0000${claims.nodeId}\u0000${String(claims.attempt)}`;
  }

  function signPayload(encoded: string): string {
    return hmacSha256Base64Url(tokenKey, encoded);
  }

  function verifyToken(token: string): BrowserMcpTokenClaims | null {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [prefix, encoded, signature] = parts;
    if (prefix !== TOKEN_PREFIX || encoded === undefined || signature === undefined) return null;
    if (!equalText(signPayload(encoded), signature)) return null;
    let claims: BrowserMcpTokenClaims;
    try {
      claims = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as BrowserMcpTokenClaims;
    } catch {
      return null;
    }
    if (claims.version !== 1) return null;
    if (claims.expiresAtSec * 1000 < Date.now()) return null;
    if (!Array.isArray(claims.allowedDomains)) return null;
    return claims;
  }

  async function ensureSession(claims: BrowserMcpTokenClaims): Promise<GatewaySession> {
    const identity = claimIdentity(claims);
    const existing = sessions.get(identity);
    if (existing !== undefined) {
      const handle = await provider.getSession(existing.sessionId);
      if (handle !== null) return existing;
      sessions.delete(identity);
    }
    const inFlight = creating.get(identity);
    if (inFlight !== undefined) return inFlight;

    const creation = (async (): Promise<GatewaySession> => {
      let initialUrl: string | undefined;
      let state: SerializedBrowserState | undefined;
      let profileId: string | undefined;
      if (claims.profileKey !== undefined && options.profileStore !== undefined) {
        // Deliberately *not* `.catch(() => null)`. A tampered ciphertext, a wrong key or a
        // mismatched AAD has to abort the session loudly; degrading to an empty login state
        // silently ran the step as an anonymous visitor and hid the corruption.
        const loaded = await options.profileStore.loadDecryptedState(
          claims.workspaceId,
          claims.actorId,
          claims.profileKey,
        );
        if (loaded !== null) {
          initialUrl = loaded.profile.startUrl;
          profileId = loaded.profile.id;
          if (loaded.state !== null) state = loaded.state;
        }
      }
      const handle = await provider.createSession({
        workspaceId: claims.workspaceId,
        ownerActorId: claims.actorId,
        mode: 'automation',
        ...(profileId === undefined ? {} : { profileId }),
        ...(state === undefined ? {} : { initialState: state }),
        allowedDomains: claims.allowedDomains,
        ...(initialUrl === undefined ? {} : { initialUrl }),
        runContext: { runId: claims.runId, nodeId: claims.nodeId, attempt: claims.attempt },
        maxDurationSec: maxSessionTtlSec,
        idleTimeoutSec,
      });
      const session: GatewaySession = {
        sessionId: handle.sessionId,
        claims,
        createdAtMs: Date.now(),
      };
      sessions.set(identity, session);
      return session;
    })();

    creating.set(identity, creation);
    try {
      return await creation;
    } finally {
      creating.delete(identity);
    }
  }

  function toolResult(value: unknown, isError = false): Record<string, unknown> {
    const safe = redactResultValue(value);
    return {
      content: [
        { type: 'text', text: typeof safe === 'string' ? safe : JSON.stringify(safe) },
      ],
      ...(isError ? { isError: true } : {}),
    };
  }

  function waitForHumanLogin(sessionId: string, currentUrl: string | undefined): Promise<{
    status: 'resumed' | 'suspended_for_later' | 'aborted';
    currentUrl?: string;
    message: string;
  }> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingLogins.delete(sessionId);
        // Path B: nobody came online in the window; release the container to stop spend and
        // let the orchestrator persist the step for a later resume. Await the release so the
        // tool does not resolve (and the process not exit) before the container is gone.
        void (async () => {
          await provider.releaseSession(sessionId, 'login_wait_timeout').catch(() => undefined);
          resolve({
            status: 'suspended_for_later',
            message: 'No operator completed the login in time; the session was released for a later resume.',
          });
        })();
      }, humanLoginWaitMs);
      timer.unref?.();
      pendingLogins.set(sessionId, {
        resolve: (result) => resolve(result),
        timer,
        ...(currentUrl === undefined ? {} : { currentUrl }),
      });
    });
  }

  async function emitToolEvent(
    phase: 'start' | 'end',
    tool: string,
    detail: string,
    claims: BrowserMcpTokenClaims,
    toolCallId: string | undefined,
    ok?: boolean,
  ): Promise<void> {
    if (options.onToolEvent === undefined) return;
    try {
      await options.onToolEvent({
        tool,
        phase,
        detail,
        runId: claims.runId,
        nodeId: claims.nodeId,
        attempt: claims.attempt,
        ...(toolCallId === undefined ? {} : { toolCallId }),
        ...(phase === 'end' ? { ok: ok !== false } : {}),
      });
    } catch {
      // Observability must never break the tool call it observes.
    }
  }

  async function executeTool(
    name: string,
    args: Record<string, unknown>,
    claims: BrowserMcpTokenClaims,
    toolCallId?: string,
  ): Promise<Record<string, unknown>> {
    // Emit a redacted start/end for the semantic browser tools so the operator's execution
    // log shows progress while the step runs. The detail carries only a scrubbed summary —
    // never cookies, storage, CDP endpoints or a screenshot payload. A failed end carries the
    // redacted short error as its detail, so the timeline can say why it failed, not just that
    // it did.
    const tracked = BROWSER_TOOL_NAMES.has(name);
    const actionDetail = tracked ? toolEventDetail(name, args) : '';
    if (tracked) await emitToolEvent('start', name, actionDetail, claims, toolCallId);
    let ok = true;
    let endDetail = actionDetail;
    try {
      const result = await runTool(name, args, claims);
      // A tool can report failure without throwing (`isError` in the MCP result), e.g. a
      // rejected navigation or a missing required argument.
      if (tracked && result['isError'] === true) {
        ok = false;
        endDetail = summariseToolError(resultText(result));
      }
      return result;
    } catch (error) {
      ok = false;
      endDetail = summariseToolError(error);
      throw error;
    } finally {
      if (tracked) await emitToolEvent('end', name, endDetail, claims, toolCallId, ok);
    }
  }

  async function runTool(
    name: string,
    args: Record<string, unknown>,
    claims: BrowserMcpTokenClaims,
  ): Promise<Record<string, unknown>> {
    if (name === 'request_human_login') {
      const session = await ensureSession(claims);
      const reason = asString(args.reason) ?? 'login required';
      const currentUrl = asString(args.currentUrl);
      const baseCheckpoint: BrowserLoginCheckpoint = {
        checkpointKind: 'browser_login',
        browserSessionId: session.sessionId,
        runId: claims.runId,
        nodeId: claims.nodeId,
        attempt: claims.attempt,
        ...(claims.profileKey === undefined ? {} : { profileKey: claims.profileKey }),
        reason,
        ...(currentUrl === undefined ? {} : { currentUrl }),
      };
      // Publish the online-wait checkpoint first: the operator may complete the login in place
      // and the skill resumes with no interruption (path A).
      await options.onCheckpointWaiting?.(baseCheckpoint);
      // Park the session as `awaiting_human_login` for the duration of the window: the idle
      // reaper must not kill a container that is waiting on a person (the default idle
      // timeout is shorter than the wait window). Waking restores `active` and restarts the
      // idle clock.
      await provider.setSessionStatus(session.sessionId, 'awaiting_human_login');
      let outcome: { status: 'resumed' | 'suspended_for_later' | 'aborted'; currentUrl?: string; message: string };
      try {
        outcome = await waitForHumanLogin(session.sessionId, currentUrl);
      } finally {
        // A release (operator abort or timeout) may already have torn the session down.
        await provider.setSessionStatus(session.sessionId, 'active').catch(() => undefined);
      }
      // If nobody came online in the window the container was released; re-publish the
      // checkpoint marked `suspended` so the badge keeps it pending until a later resume
      // (path B), even if the skill goes on to finish a partial result.
      if (outcome.status === 'suspended_for_later') {
        await options.onCheckpointWaiting?.({ ...baseCheckpoint, suspended: true });
      }
      return toolResult(outcome);
    }

    const session = await ensureSession(claims);
    switch (name) {
      case 'browser_goto': {
        const url = asString(args.url);
        if (url === undefined) return toolResult('browser_goto requires a url', true);
        const result: BrowserActionResult = await provider.goto(
          session.sessionId,
          url,
          typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined,
        );
        return toolResult(result);
      }
      case 'browser_snapshot': {
        const snapshot = await provider.snapshot(session.sessionId, {
          includeScreenshot: args.includeScreenshot === true,
        });
        return toolResult(snapshot);
      }
      case 'browser_click': {
        const result = await provider.click(session.sessionId, {
          ...(asString(args.ref) === undefined ? {} : { ref: asString(args.ref) }),
          ...(asString(args.selector) === undefined ? {} : { selector: asString(args.selector) }),
        });
        return toolResult(result);
      }
      case 'browser_fill': {
        const value = typeof args.value === 'string' ? args.value : '';
        const result = await provider.fill(
          session.sessionId,
          {
            ...(asString(args.ref) === undefined ? {} : { ref: asString(args.ref) }),
            ...(asString(args.selector) === undefined ? {} : { selector: asString(args.selector) }),
          },
          value,
          {
            ...(typeof args.clear === 'boolean' ? { clear: args.clear } : {}),
            ...(typeof args.pressEnter === 'boolean' ? { pressEnter: args.pressEnter } : {}),
          },
        );
        return toolResult(result);
      }
      case 'browser_extract': {
        const mode = asString(args.mode);
        const result = await provider.extract({
          sessionId: session.sessionId,
          ...(asString(args.selector) === undefined ? {} : { selector: asString(args.selector) }),
          mode:
            mode === 'markdown' || mode === 'links' || mode === 'table_json' ? mode : 'text',
          ...(typeof args.maxChars === 'number' ? { maxChars: args.maxChars } : {}),
        });
        return toolResult(result);
      }
      default:
        return toolResult(`unknown tool: ${name}`, true);
    }
  }

  async function handleMessage(
    raw: unknown,
    claims: BrowserMcpTokenClaims,
  ): Promise<Record<string, unknown> | null> {
    if (typeof raw !== 'object' || raw === null) {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid request' } };
    }
    const message = raw as { id?: unknown; method?: unknown; params?: unknown };
    const id = message.id;
    const method = typeof message.method === 'string' ? message.method : undefined;

    // A notification (no id) is acknowledged with no body.
    if (method !== undefined && id === undefined) return null;
    if (method === undefined) return null; // a stray response; nothing to do
    if (id === undefined || (typeof id !== 'string' && typeof id !== 'number')) {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid id' } };
    }

    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: 'secondloop-browser-gateway', version: '1.0.0' },
        },
      };
    }
    if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: TOOL_DEFINITIONS } };
    }
    if (method === 'tools/call') {
      const params = (message.params ?? {}) as { name?: unknown; arguments?: unknown };
      const toolName = typeof params.name === 'string' ? params.name : '';
      const toolArgs =
        typeof params.arguments === 'object' && params.arguments !== null
          ? (params.arguments as Record<string, unknown>)
          : {};
      const toolCallId = typeof id === 'string' ? id : String(id);
      try {
        const result = await executeTool(toolName, toolArgs, claims, toolCallId);
        return { jsonrpc: '2.0', id, result };
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        return {
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: redact(text) }], isError: true },
        };
      }
    }
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `method not found: ${method}` },
    };
  }

  function unauthorized(): Response {
    return new Response(
      JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'unauthorized' } }),
      { status: 401, headers: { 'content-type': 'application/json' } },
    );
  }

  return {
    async handleHttpRequest(request: Request): Promise<Response> {
      if (request.method === 'GET') {
        // No server-to-client stream: the client treats 405 as "no GET stream" and moves on.
        return new Response('method not allowed', { status: 405, headers: { allow: 'POST, DELETE' } });
      }
      if (request.method === 'DELETE') {
        // A session teardown must be authenticated too: an unauthenticated DELETE would let
        // anyone who can reach the port drop a running browser mid-login.
        const header = request.headers.get('authorization') ?? '';
        const token = /^Bearer\s+(.+)$/iu.exec(header.trim())?.[1]?.trim() ?? '';
        if (verifyToken(token) === null) return unauthorized();
        return new Response(null, { status: 204 });
      }
      if (request.method !== 'POST') {
        return new Response('method not allowed', { status: 405 });
      }
      const header = request.headers.get('authorization') ?? '';
      const token = /^Bearer\s+(.+)$/iu.exec(header.trim())?.[1]?.trim() ?? '';
      const claims = verifyToken(token);
      if (claims === null) return unauthorized();

      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        );
      }

      if (Array.isArray(body)) {
        const responses: Array<Record<string, unknown>> = [];
        for (const entry of body) {
          const response = await handleMessage(entry, claims);
          if (response !== null) responses.push(response);
        }
        if (responses.length === 0) return new Response(null, { status: 202 });
        return new Response(JSON.stringify(responses), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }

      const response = await handleMessage(body, claims);
      if (response === null) return new Response(null, { status: 202 });
      return new Response(JSON.stringify(response), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },

    issueToken(params: IssueBrowserMcpTokenParams) {
      const claims: BrowserMcpTokenClaims = {
        version: 1,
        actorId: params.actorId,
        workspaceId: params.workspaceId,
        runId: params.runId,
        nodeId: params.nodeId,
        attempt: params.attempt,
        ...(params.profileKey === undefined ? {} : { profileKey: params.profileKey }),
        allowedDomains: params.allowedDomains,
        expiresAtSec: Math.floor(Date.now() / 1000) + (params.ttlSec ?? tokenTtlSec),
      };
      const encoded = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
      return {
        token: `${TOKEN_PREFIX}.${encoded}.${signPayload(encoded)}`,
        expiresAt: new Date(claims.expiresAtSec * 1000).toISOString(),
      };
    },

    resumePendingLogin(sessionId: string, currentUrl?: string) {
      const pending = pendingLogins.get(sessionId);
      if (pending === undefined) return false;
      clearTimeout(pending.timer);
      pendingLogins.delete(sessionId);
      const resolvedUrl = currentUrl ?? pending.currentUrl;
      pending.resolve({
        status: 'resumed',
        ...(resolvedUrl === undefined ? {} : { currentUrl: resolvedUrl }),
        message: 'Login completed; the browser session resumed in place.',
      });
      return true;
    },

    async releaseJobSession(workspaceId, runId, nodeId, attempt, reason) {
      let released = false;
      for (const [identity, session] of [...sessions.entries()]) {
        if (session.claims.workspaceId !== workspaceId) continue;
        if (session.claims.runId !== runId) continue;
        if (session.claims.nodeId !== nodeId) continue;
        // `attempt === 0` means "any attempt": the abort routes derive the attempt from the
        // event log, which can lag the live job, and a node has at most one live browser
        // session — leaking it is worse than a permissive match.
        if (attempt > 0 && session.claims.attempt !== attempt) continue;
        sessions.delete(identity);
        // A waiter would otherwise stay parked for the whole human-login window on a
        // container that is already gone.
        const pending = pendingLogins.get(session.sessionId);
        if (pending !== undefined) {
          clearTimeout(pending.timer);
          pendingLogins.delete(session.sessionId);
          // An explicit operator abort is a terminal answer, not "try again later": resolving
          // it as `suspended_for_later` would let the step re-publish a `checkpoint_waiting
          // {suspended:true}` event right after the abort route cleared the checkpoint.
          const aborted = reason === 'login_aborted_by_operator';
          pending.resolve({
            status: aborted ? 'aborted' : 'suspended_for_later',
            message: aborted
              ? 'The operator abandoned the login wait; the browser session was released.'
              : 'The browser session was released; log in later and resume the step.',
          });
        }
        await provider.releaseSession(session.sessionId, reason).catch(() => undefined);
        released = true;
      }
      return released;
    },

    listSessions() {
      return [...sessions.values()].map((session) => ({
        sessionId: session.sessionId,
        workspaceId: session.claims.workspaceId,
        runId: session.claims.runId,
        nodeId: session.claims.nodeId,
        attempt: session.claims.attempt,
      }));
    },

    async cleanup() {
      for (const pending of pendingLogins.values()) {
        clearTimeout(pending.timer);
        pending.resolve({ status: 'suspended_for_later', message: 'gateway shutting down' });
      }
      pendingLogins.clear();
      for (const session of [...sessions.values()]) {
        await provider.releaseSession(session.sessionId, 'gateway_cleanup').catch(() => undefined);
      }
      sessions.clear();
    },
  };
}
