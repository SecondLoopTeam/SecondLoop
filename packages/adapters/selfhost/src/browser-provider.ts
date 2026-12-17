import { randomBytes, randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import {
  chromium,
  type Browser,
  type BrowserContext,
  type CDPSession,
  type Page,
} from 'playwright-core';
import type {
  BrowserActionResult,
  BrowserExtractParams,
  BrowserLiveViewTicket,
  BrowserPageSnapshot,
  BrowserProviderPort,
  BrowserSessionHandle,
  BrowserSessionStatus,
  CreateBrowserSessionParams,
  IssueLiveViewTicketParams,
  SerializedBrowserState,
} from '@secondloop/core';
import {
  isBlockedHostLikelyInternal,
  matchesAllowedDomain,
  normalizeHostname,
  type BrowserNavigationDecision,
} from '@secondloop/core';
import type { RepositoryDb } from '@secondloop/db';
import { browserSessions } from '@secondloop/db/schema';
import { eq } from 'drizzle-orm';
import type { DockerEngine } from './docker.js';
import {
  createLiveViewTicketAuthority,
  type LiveViewTicketAuthority,
  type LiveViewTicketClaims,
} from './browser-live-view.js';

/**
 * `BrowserProviderPort` for the self-hosted Playwright/Chromium runtime.
 *
 * One browser session = one container, because the Phase 0 PoC proved a single container is
 * a single browser and a second session silently replaces the first. Isolation, memory
 * reclamation and the concurrency ceiling are therefore properties of the container
 * scheduler here, not of Chromium.
 *
 * The browser container's CDP endpoint is bound to a random `127.0.0.1` host port only. A
 * Skill sandbox shares neither the host loopback nor a Docker network with it, so the only
 * way to reach the browser is the control-plane MCP gateway — the physical half of the
 * zero-key boundary.
 *
 * 4/4 login state survives a container recreate because it is exported as
 * `storageState({ indexedDB: true })` (cookies incl. HttpOnly + localStorage + IndexedDB
 * with any custom keyPath) plus a per-origin `sessionStorage` map reinjected through an init
 * script — the exact combination the PoC measured at 4/4.
 */

const BROWSER_ROLE_LABEL = 'secondloop.role=browser-session';

export interface SelfhostBrowserProviderOptions {
  docker: DockerEngine;
  /** Browser image tag, e.g. `secondloop-browser-image:dev`. */
  image: string;
  /** Root secret for Live View ticket HMACs. */
  signingSecret: string;
  /** Global concurrent browser-session ceiling. Back-pressures past it; never evicts. */
  maxConcurrency?: number;
  /** Docker network for the browser container (default: engine bridge). */
  network?: string;
  containerUser?: string;
  memoryMb?: number;
  cpus?: number;
  pidsLimit?: number;
  /**
   * Hosts that are normally SSRF-blocked but must be reachable for a controlled test/deploy
   * (e.g. `host.docker.internal`). Production leaves this empty so internal names stay blocked.
   */
  extraAllowedInternalHosts?: string[];
  defaultMaxDurationSec?: number;
  defaultIdleTimeoutSec?: number;
  reaperIntervalMs?: number;
  cdpReadyTimeoutMs?: number;
  /**
   * Resolver used by the SSRF check. Defaults to `node:dns/promises` `lookup`.
   *
   * Overridable only so a test can prove the resolved-IP block without depending on real DNS
   * for a name that points at a private address.
   */
  resolveHost?: (host: string) => Promise<Array<{ address: string; family: number }>>;
  /** Optional persistence of session rows to `browser_sessions`. */
  db?: RepositoryDb;
}

interface SessionRecord {
  handle: BrowserSessionHandle;
  containerId: string;
  hostPort: number;
  browser: Browser;
  context: BrowserContext;
  page: Page;
  createdAtMs: number;
  lastActivityMs: number;
  maxDurationMs: number;
  idleTimeoutMs: number;
  closing: boolean;
}

export interface SelfhostBrowserProvider extends BrowserProviderPort {
  /** Trusted-layer escape hatch: the live Playwright page for a session (Live View / tests). */
  pageFor(sessionId: string): Promise<Page | null>;
  /** Trusted-layer escape hatch: the live Playwright context for a session. */
  contextFor(sessionId: string): Promise<BrowserContext | null>;
  /**
   * Verify + atomically consume a one-time Live View ticket, bound to this session *and* to
   * its owner. Passing the session id is what stops a read-only ticket minted for session A
   * from driving session B.
   */
  consumeLiveViewTicket(
    ticket: string,
    sessionId: string,
    actorId: string,
    workspaceId: string,
  ): Promise<LiveViewTicketClaims>;
  /** Verify a Live View ticket's signature/expiry/binding without consuming it (embed GET). */
  verifyLiveViewTicket(ticket: string, sessionId: string): void;
  /**
   * Mark a live session's status. `awaiting_human_login` suspends the idle reaper so a
   * five-minute in-place login wait is not killed at the two-minute mark.
   */
  setSessionStatus(sessionId: string, status: BrowserSessionStatus): Promise<void>;
  /** Observe sessions that were released, so an open Live View WebSocket can be closed. */
  onSessionReleased(listener: (sessionId: string, reason: string) => void): () => void;
  /** Stop and remove every tracked session container. Returns with the reaper still running. */
  cleanup(): Promise<void>;
  /** Full teardown: stop the reaper and remove every tracked container. */
  dispose(): Promise<void>;
  /** Remove containers with the browser-session label left behind by a prior crash. */
  reapOrphans(): Promise<number>;
  readonly maxConcurrency: number;
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

export function createSelfhostBrowserProvider(
  options: SelfhostBrowserProviderOptions,
): SelfhostBrowserProvider {
  const sessions = new Map<string, SessionRecord>();
  /** In-flight container teardowns, so `cleanup`/`dispose` never return before removal. */
  const releasing = new Map<string, Promise<void>>();
  /**
   * Container creations that have started but not yet registered a session.
   *
   * The concurrency ceiling used to be checked against `activeCount()` alone, which is zero
   * for the 2–3 seconds a container spends being created — four parallel first tool calls all
   * saw zero and started four containers against a limit of two. The counter is incremented
   * synchronously before the first `await`, so it closes that window.
   */
  let inFlightCreates = 0;
  /** Listeners notified when a session is torn down, so an open Live View WS can close. */
  const releaseListeners = new Set<(sessionId: string, reason: string) => void>();
  const maxConcurrency = Math.max(1, options.maxConcurrency ?? 2);
  const defaultMaxDurationSec = options.defaultMaxDurationSec ?? 900;
  const defaultIdleTimeoutSec = options.defaultIdleTimeoutSec ?? 120;
  const cdpReadyTimeoutMs = options.cdpReadyTimeoutMs ?? 20_000;
  const reaperIntervalMs = options.reaperIntervalMs ?? 1_000;
  const tickets: LiveViewTicketAuthority = createLiveViewTicketAuthority({
    signingSecret: options.signingSecret,
  });
  const exemptions = new Set(
    (options.extraAllowedInternalHosts ?? []).map((host) => normalizeHostname(host)),
  );

  // A dedicated user-defined network isolates the browser container from the Skill sandbox:
  // containers on different Docker networks cannot reach each other, so a Skill container can
  // never dial the browser's in-container 9223 CDP port even if it guesses the IP. A builtin
  // (`bridge`) is used verbatim; a custom name is created on demand.
  const BUILTIN_NETWORKS = new Set(['bridge', 'host', 'none', 'default']);
  const configuredNetwork = options.network;
  let networkReady = false;
  async function ensureNetwork(): Promise<string | undefined> {
    if (configuredNetwork === undefined || configuredNetwork === '') return undefined;
    if (networkReady) return configuredNetwork;
    if (!BUILTIN_NETWORKS.has(configuredNetwork) && !(await options.docker.networkExists(configuredNetwork))) {
      await options.docker.createNetwork(configuredNetwork);
    }
    networkReady = true;
    return configuredNetwork;
  }

  function isExempt(host: string): boolean {
    return exemptions.has(host);
  }

  /**
   * Resolve a host and refuse it if *any* A/AAAA record is internal.
   *
   * The lexical check alone cannot see a public name pointing at `127.0.0.1` (DNS
   * rebinding) or at `169.254.169.254` (`*.nip.io`). Every intercepted request and every
   * navigation runs through here, so the answer comes from the resolver rather than the
   * string. Unresolvable hosts fail closed: they could not be reached anyway.
   */
  async function resolveAndCheckHost(
    host: string,
  ): Promise<{ ok: true } | { ok: false; detail: string }> {
    if (isExempt(host)) return { ok: true };
    let addresses: Array<{ address: string; family: number }>;
    try {
      addresses = await (options.resolveHost?.(host) ??
        lookup(host, { all: true, verbatim: true }));
    } catch (error) {
      return { ok: false, detail: `unresolved (${error instanceof Error ? error.message : String(error)})` };
    }
    if (addresses.length === 0) return { ok: false, detail: 'no addresses' };
    for (const entry of addresses) {
      if (isBlockedHostLikelyInternal(entry.address)) {
        return { ok: false, detail: `resolves to internal address ${entry.address}` };
      }
    }
    return { ok: true };
  }

  /**
   * The navigation gate, run before every goto and again on the landed URL.
   *
   * Protocol first, then the lexical SSRF block (with test/deploy exemptions), then the
   * resolved-IP block, then the operator allowlist. In `human_login` mode the allowlist is
   * deliberately skipped: a real OAuth/SSO flow leaves the site's own domains (Google,
   * GitHub, Okta), and the operator is the one driving. Protocol and SSRF still apply, so
   * an SSO hop can never reach the metadata service or a container neighbour.
   */
  async function decideNavigation(
    rawUrl: string,
    allowedDomains: readonly string[],
    mode: BrowserSessionHandle['mode'] = 'automation',
  ): Promise<BrowserNavigationDecision> {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return { allowed: false, reason: 'invalid_url', url: rawUrl };
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { allowed: false, reason: 'forbidden_protocol', url: rawUrl };
    }
    const host = normalizeHostname(parsed.hostname);
    if (isBlockedHostLikelyInternal(host) && !isExempt(host)) {
      return { allowed: false, reason: 'blocked_host', url: rawUrl };
    }
    const resolved = await resolveAndCheckHost(host);
    if (!resolved.ok) {
      return { allowed: false, reason: 'blocked_host', url: rawUrl };
    }
    if (mode !== 'human_login' && !matchesAllowedDomain(host, allowedDomains)) {
      return { allowed: false, reason: 'domain_not_allowed', url: rawUrl };
    }
    return { allowed: true, url: rawUrl, host };
  }

  /**
   * Navigate one session's page through the gate, before and after.
   *
   * The landed-URL re-check stays even though the route guard now stops redirects at the
   * first hop: it also catches a client-side (`location.replace`) hop that never produced an
   * interceptable navigation.
   */
  async function navigate(
    record: SessionRecord,
    url: string,
    timeoutMs?: number,
  ): Promise<BrowserActionResult> {
    touch(record);
    const decision = await decideNavigation(url, record.handle.allowedDomains, record.handle.mode);
    if (!decision.allowed) {
      throw new Error(`navigation rejected (${decision.reason}): ${url}`);
    }
    const timeout = Math.max(1_000, Math.min(timeoutMs ?? 30_000, 60_000));
    try {
      await record.page.goto(url, { waitUntil: 'domcontentloaded', timeout });
    } catch (error) {
      // A refused navigation leaves Chromium on its own error document, which then races the
      // next `goto`. Park the page on `about:blank` so the next tool call starts clean.
      const landed = record.page.url();
      if (!landed.startsWith('http://') && !landed.startsWith('https://')) {
        await record.page.goto('about:blank').catch(() => undefined);
      }
      throw error;
    }
    const finalUrl = record.page.url();
    const finalDecision = await decideNavigation(
      finalUrl,
      record.handle.allowedDomains,
      record.handle.mode,
    );
    if (!finalDecision.allowed) {
      await record.page.goto('about:blank').catch(() => undefined);
      throw new Error(`navigation redirected off the allowlist to ${finalUrl} (${finalDecision.reason})`);
    }
    touch(record);
    const title = await record.page.title().catch(() => '');
    return { url: finalUrl, title };
  }

  /** After a click/fill/Enter, refuse to keep a page that landed somewhere forbidden. */
  async function assertStillAllowed(record: SessionRecord, action: string): Promise<void> {
    const currentUrl = record.page.url();
    const decision = await decideNavigation(
      currentUrl,
      record.handle.allowedDomains,
      record.handle.mode,
    );
    if (decision.allowed) return;
    // Leaving the forbidden document rendered would keep its DOM readable to the Skill even
    // though the navigation was "rejected"; blank it before reporting the failure.
    await record.page.goto('about:blank').catch(() => undefined);
    throw new Error(`${action} navigated off the allowlist to ${currentUrl} (${decision.reason})`);
  }

  function activeCount(): number {
    let count = 0;
    for (const record of sessions.values()) if (!record.closing) count += 1;
    return count;
  }

  function require(sessionId: string): SessionRecord {
    const record = sessions.get(sessionId);
    if (record === undefined) throw new Error(`browser session ${sessionId} not found`);
    return record;
  }

  function touch(record: SessionRecord): void {
    record.lastActivityMs = Date.now();
  }

  async function waitForCdp(hostPort: number, token: string, deadlineMs: number): Promise<string> {
    let lastError = 'unknown';
    while (Date.now() < deadlineMs) {
      try {
        const response = await fetch(
          `http://127.0.0.1:${hostPort}/json/version?token=${encodeURIComponent(token)}`,
          { signal: AbortSignal.timeout(2_000) },
        );
        if (response.ok) {
          const payload = (await response.json()) as { webSocketDebuggerUrl?: unknown };
          if (typeof payload.webSocketDebuggerUrl === 'string' && payload.webSocketDebuggerUrl !== '') {
            // The container reports its own advertised host; rewrite it to the loopback port
            // and append the per-session token the forwarder requires on the WS upgrade.
            const rewritten = (payload.webSocketDebuggerUrl as string).replace(
              /^ws:\/\/[^/]+/u,
              `ws://127.0.0.1:${hostPort}`,
            );
            const wsUrl = new URL(rewritten);
            wsUrl.searchParams.set('token', token);
            return wsUrl.toString();
          }
          lastError = 'no webSocketDebuggerUrl in /json/version';
        } else {
          lastError = `HTTP ${response.status}`;
        }
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    throw new Error(`browser CDP did not become ready on 127.0.0.1:${hostPort}: ${lastError}`);
  }

  /**
   * The request guard, installed at the CDP network layer.
   *
   * Deliberately NOT `context.route`: Playwright pauses only the requests it initiates and lets
   * Chromium follow a 3xx internally, so a redirect toward the metadata service was issued
   * before any post-hoc `page.url()` check could refuse it. `Fetch.enable` at the *Request*
   * stage pauses every request in the chain — including each redirect hop, which arrives with
   * `redirectedRequestId` set — before a byte leaves the container.
   *
   * `route.fetch({ maxRedirects: 0 })` is not an alternative: it issues the request from the
   * Playwright driver process, which cannot resolve a name that only exists inside the
   * container's network.
   */
  async function installRouteGuard(record: SessionRecord): Promise<void> {
    const allowed = record.handle.allowedDomains;
    const mode = record.handle.mode;
    const guarded = new Map<Page, CDPSession>();

    /** True when this request may be sent. */
    async function allowsRequest(url: string, resourceType: string): Promise<boolean> {
      const isDocument = resourceType === 'Document' || resourceType === 'document';
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        return false;
      }
      if (parsed.protocol === 'data:' || parsed.protocol === 'blob:' || parsed.protocol === 'about:') {
        // `data:`/`blob:` never reach the network. They are refused as a *document* because a
        // `data:text/html` navigation is a whole new origin the allowlist never saw.
        return !isDocument || parsed.protocol === 'about:';
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
      const host = normalizeHostname(parsed.hostname);
      // Every request, not just navigations, is barred from internal/metadata hosts.
      if (isBlockedHostLikelyInternal(host) && !isExempt(host)) return false;
      // Resolved-IP check on every request: the lexical test above cannot see a public name
      // that resolves into a private range.
      const resolved = await resolveAndCheckHost(host);
      if (!resolved.ok) return false;
      // Only document navigations are additionally constrained to the allowlist, so a page's
      // own CDN assets still load while a redirect off the allowlist is blocked. In
      // `human_login` mode the operator drives a real SSO flow, so the allowlist is relaxed
      // for documents while protocol + SSRF above stay enforced.
      if (isDocument && mode !== 'human_login' && !matchesAllowedDomain(host, allowed)) {
        return false;
      }
      return true;
    }

    async function guardPage(page: Page): Promise<void> {
      if (guarded.has(page)) return;
      let session: CDPSession;
      try {
        session = await record.context.newCDPSession(page);
      } catch {
        return;
      }
      guarded.set(page, session);
      page.once('close', () => guarded.delete(page));
      session.on('Fetch.requestPaused', (event) => {
        void (async () => {
          const allow = await allowsRequest(event.request.url, event.resourceType).catch(() => false);
          if (allow) {
            await session.send('Fetch.continueRequest', { requestId: event.requestId }).catch(() => undefined);
          } else {
            await session
              .send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'BlockedByClient' })
              .catch(() => undefined);
          }
        })();
      });
      await session
        .send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] })
        .catch(() => undefined);
    }

    // Pop-ups (an OAuth tab, a `target="_blank"` link) get the same gate: a page nobody guarded
    // is a page with no SSRF protection at all.
    record.context.on('page', (opened) => {
      void guardPage(opened);
    });
    for (const page of record.context.pages()) await guardPage(page);
  }

  async function persistInsert(handle: BrowserSessionHandle, runContext?: CreateBrowserSessionParams['runContext']): Promise<void> {
    if (options.db === undefined) return;
    await options.db
      .insert(browserSessions)
      .values({
        id: handle.sessionId,
        workspaceId: handle.workspaceId,
        ownerActorId: handle.ownerActorId,
        profileId: handle.profileId ?? null,
        runId: runContext?.runId ?? null,
        nodeId: runContext?.nodeId ?? null,
        attempt: runContext?.attempt ?? null,
        mode: handle.mode,
        status: handle.status,
        providerKind: handle.providerKind,
        providerSessionRef: handle.providerSessionRef,
        allowedDomains: handle.allowedDomains,
        lastActivityAt: new Date(),
        expiresAt: new Date(handle.expiresAt),
      })
      .onConflictDoNothing();
  }

  async function persistStatus(sessionId: string, status: BrowserSessionStatus, closed: boolean): Promise<void> {
    if (options.db === undefined) return;
    await options.db
      .update(browserSessions)
      .set({
        status,
        lastActivityAt: new Date(),
        ...(closed ? { closedAt: new Date() } : {}),
      })
      .where(eq(browserSessions.id, sessionId))
      .catch(() => undefined);
  }

  async function releaseInternal(sessionId: string, reason: string): Promise<void> {
    const record = sessions.get(sessionId);
    if (record === undefined) {
      // A reaper or idle release may already be tearing this one down; wait for it so a
      // caller (or process exit) does not race the container removal.
      await releasing.get(sessionId)?.catch(() => undefined);
      return;
    }
    if (record.closing) {
      await releasing.get(sessionId)?.catch(() => undefined);
      return;
    }
    record.closing = true;
    sessions.delete(sessionId);
    // Notify before the (slower) container teardown so an open Live View WebSocket stops
    // streaming a page that is about to disappear.
    for (const listener of releaseListeners) {
      try {
        listener(sessionId, reason);
      } catch {
        // a listener must never block the release
      }
    }
    const task = (async () => {
      // Close the Playwright connection first so the CDP websocket drops before the container
      // is stopped; then stop the container (graceful) and remove it.
      await record.browser.close().catch(() => undefined);
      await options.docker.stopContainer(record.containerId, 5).catch(() => undefined);
      await options.docker.removeContainer(record.containerId).catch(() => undefined);
      await persistStatus(sessionId, 'closed', true);
    })().finally(() => releasing.delete(sessionId));
    releasing.set(sessionId, task);
    await task;
    void reason;
  }

  const reaper = setInterval(() => {
    const now = Date.now();
    for (const [sessionId, record] of [...sessions.entries()]) {
      if (record.closing) continue;
      const overMax = now - record.createdAtMs > record.maxDurationMs;
      // A session parked in `awaiting_human_login` is waiting on a person, not idle: the
      // two-minute idle reaper would otherwise kill the container in the middle of a
      // five-minute login window and the Live View would 404 under the operator's hands.
      const awaitingHuman = record.handle.status === 'awaiting_human_login';
      const overIdle = !awaitingHuman && now - record.lastActivityMs > record.idleTimeoutMs;
      if (overMax || overIdle) {
        void releaseInternal(sessionId, overMax ? 'max_duration' : 'idle_timeout');
      }
    }
  }, reaperIntervalMs);
  reaper.unref?.();

  async function createSessionInternal(
    params: CreateBrowserSessionParams,
  ): Promise<BrowserSessionHandle> {
    const sessionId = randomUUID();
    const maxDurationMs = Math.max(1, params.maxDurationSec ?? defaultMaxDurationSec) * 1000;
    const idleTimeoutMs = Math.max(1, params.idleTimeoutSec ?? defaultIdleTimeoutSec) * 1000;
    const now = Date.now();
    const containerName = `secondloop-browser-${sessionId}`;
    const networkName = await ensureNetwork();
    // Per-session CDP token: the forwarder rejects any request without it, so a Skill
    // container that reaches the mapped port still cannot speak CDP. Never leaves this
    // process (never written to the workspace or handed to a Skill).
    const cdpToken = randomBytes(24).toString('base64url');

    const containerId = await options.docker.createContainer(containerName, {
      image: options.image,
      workspaceDir: '/opt/browser-image',
      env: { BROWSER_CDP_TOKEN: cdpToken },
      user: options.containerUser ?? '10001',
      memoryMb: options.memoryMb ?? 1024,
      cpus: options.cpus ?? 1,
      pidsLimit: options.pidsLimit ?? 256,
      mounts: [],
      ...(networkName === undefined ? {} : { network: networkName }),
      shmSizeMb: 512,
      exposedPorts: ['9223/tcp'],
      // The browser's CDP is reachable only from host loopback; a Skill container cannot
      // route to 127.0.0.1 on the host, so it cannot speak CDP directly.
      portBindings: { '9223/tcp': { hostIp: '127.0.0.1' } },
      labels: {
        'secondloop.role': 'browser-session',
        'secondloop.session': sessionId,
      },
    });

    let browser: Browser | undefined;
    try {
      await options.docker.startContainer(containerId);
      const runtime = await waitForRuntime(containerId);
      const hostPort = runtime;
      const wsUrl = await waitForCdp(hostPort, cdpToken, Date.now() + cdpReadyTimeoutMs);
      try {
        browser = await chromium.connectOverCDP(wsUrl);
      } catch (error) {
        // Playwright echoes the endpoint URL on a connection failure, and that URL carries
        // the per-session CDP token. Strip it before the message can reach a log.
        const detail = (error instanceof Error ? error.message : String(error)).replaceAll(
          cdpToken,
          '[redacted]',
        );
        throw new Error(`browser CDP connection failed: ${detail}`);
      }

      const viewport = params.viewport ?? { width: 1280, height: 800 };
      const contextOptions: Parameters<Browser['newContext']>[0] = { viewport };
      if (params.initialState !== undefined) {
        // `SerializedBrowserState.storageState` is the same payload Playwright emits; the
        // core type widens cookie fields to `Record<string, unknown>` on purpose (zero Node
        // dependency), so re-narrow it here where the concrete Playwright shape is required.
        contextOptions.storageState = params.initialState
          .storageState as unknown as typeof contextOptions.storageState;
      }
      const context = await browser.newContext(contextOptions);
      // Only origins the operator allowlisted are restored, and only into an empty slot.
      // Writing the whole captured map on every same-origin document load used to overwrite
      // whatever the app itself had already written into `sessionStorage` during the session.
      const restorable: Record<string, Record<string, string>> = {};
      for (const [origin, items] of Object.entries(params.initialState?.sessionStorageByOrigin ?? {})) {
        let originUrl: URL;
        try {
          originUrl = new URL(origin);
        } catch {
          continue;
        }
        if (!matchesAllowedDomain(normalizeHostname(originUrl.hostname), params.allowedDomains)) continue;
        restorable[origin] = items;
      }
      if (Object.keys(restorable).length > 0) {
        await context.addInitScript((byOrigin: Record<string, Record<string, string>>) => {
          try {
            // `globalThis` keeps this callback free of DOM lib types (the control plane's
            // tsconfig has no `DOM`), while it still runs in the page where these exist.
            const g = globalThis as unknown as {
              location: { origin: string };
              sessionStorage: {
                setItem(key: string, value: string): void;
                getItem(key: string): string | null;
              };
            };
            const items = byOrigin[g.location.origin];
            if (items === undefined) return;
            for (const [key, value] of Object.entries(items)) {
              // `getItem === null` only: a key the page already set this session is newer
              // than the snapshot and must win.
              if (g.sessionStorage.getItem(key) === null) g.sessionStorage.setItem(key, value);
            }
          } catch {
            // sessionStorage can be blocked on some pages; ignore rather than break the doc.
          }
        }, restorable);
      }

      const page = await context.newPage();
      const handle: BrowserSessionHandle = {
        sessionId,
        providerKind: 'selfhost_playwright',
        workspaceId: params.workspaceId,
        ownerActorId: params.ownerActorId,
        ...(params.profileId === undefined ? {} : { profileId: params.profileId }),
        mode: params.mode,
        status: 'active',
        allowedDomains: params.allowedDomains,
        viewport,
        providerSessionRef: containerId,
        createdAt: iso(now),
        expiresAt: iso(now + maxDurationMs),
      };
      const record: SessionRecord = {
        handle,
        containerId,
        hostPort,
        browser,
        context,
        page,
        createdAtMs: now,
        lastActivityMs: now,
        maxDurationMs,
        idleTimeoutMs,
        closing: false,
      };
      await installRouteGuard(record);
      sessions.set(sessionId, record);

      if (params.initialUrl !== undefined && params.initialUrl !== '') {
        await navigate(record, params.initialUrl);
      }
      await persistInsert(handle, params.runContext);
      return handle;
    } catch (error) {
      if (browser !== undefined) await browser.close().catch(() => undefined);
      await options.docker.removeContainer(containerId).catch(() => undefined);
      sessions.delete(sessionId);
      throw error;
    }

    async function waitForRuntime(id: string): Promise<number> {
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline) {
        const info = await options.docker.inspectRuntime(id).catch(() => null);
        const binding = info?.ports['9223/tcp']?.[0];
        if (binding !== undefined && binding.hostPort > 0) return binding.hostPort;
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
      throw new Error('browser container did not publish a CDP host port');
    }
  }

  return {
    maxConcurrency,

    async createSession(params: CreateBrowserSessionParams): Promise<BrowserSessionHandle> {
      if (activeCount() + inFlightCreates >= maxConcurrency) {
        throw new Error(
          `browser session concurrency limit reached (max ${maxConcurrency}); retry after an in-flight session finishes`,
        );
      }
      // Reserve the slot synchronously, before the first `await` below. Two concurrent
      // callers can no longer both observe a free slot during container creation.
      inFlightCreates += 1;
      try {
        return await createSessionInternal(params);
      } finally {
        inFlightCreates -= 1;
      }
    },

    async getSession(sessionId: string): Promise<BrowserSessionHandle | null> {
      const record = sessions.get(sessionId);
      if (record === undefined) return null;
      if (record.closing) return { ...record.handle, status: 'closed' };
      const now = Date.now();
      const awaitingHuman = record.handle.status === 'awaiting_human_login';
      const expired =
        now - record.createdAtMs > record.maxDurationMs ||
        (!awaitingHuman && now - record.lastActivityMs > record.idleTimeoutMs);
      if (expired) {
        void releaseInternal(sessionId, 'expired');
        return { ...record.handle, status: 'closed' };
      }
      return record.handle;
    },

    async setSessionStatus(sessionId: string, status: BrowserSessionStatus): Promise<void> {
      const record = sessions.get(sessionId);
      if (record === undefined || record.closing) return;
      record.handle.status = status;
      // A status transition is an activity: waking from a login wait must restart the idle
      // clock rather than inherit the (long) time the operator spent typing.
      touch(record);
      await persistStatus(sessionId, status, false);
    },

    onSessionReleased(listener: (sessionId: string, reason: string) => void): () => void {
      releaseListeners.add(listener);
      return () => releaseListeners.delete(listener);
    },

    async releaseSession(sessionId: string, reason: string): Promise<void> {
      await releaseInternal(sessionId, reason);
    },

    async exportState(sessionId: string): Promise<SerializedBrowserState> {
      const record = require(sessionId);
      touch(record);
      const storageState = (await record.context.storageState({ indexedDB: true })) as SerializedBrowserState['storageState'];
      const sessionStorageByOrigin: Record<string, Record<string, string>> = {};
      for (const page of record.context.pages()) {
        let parsed: URL;
        try {
          parsed = new URL(page.url());
        } catch {
          continue;
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
        if (!matchesAllowedDomain(normalizeHostname(parsed.hostname), record.handle.allowedDomains)) continue;
        try {
          const entries = await page.evaluate(() => {
            const g = globalThis as unknown as {
              sessionStorage: { getItem(key: string): string | null; key(index: number): string | null; length: number };
            };
            const out: Record<string, string> = {};
            for (let index = 0; index < g.sessionStorage.length; index += 1) {
              const key = g.sessionStorage.key(index);
              if (key !== null) out[key] = g.sessionStorage.getItem(key) ?? '';
            }
            return out;
          });
          if (Object.keys(entries).length > 0) sessionStorageByOrigin[parsed.origin] = entries;
        } catch {
          // A page mid-navigation can reject evaluate; skip it rather than fail the export.
        }
      }
      return {
        schemaVersion: 1,
        storageState,
        sessionStorageByOrigin,
        capturedAt: new Date().toISOString(),
      };
    },

    async issueLiveViewTicket(params: IssueLiveViewTicketParams): Promise<BrowserLiveViewTicket> {
      const record = require(params.sessionId);
      // Ownership is asserted in the port, not only in the route: a caller that reaches this
      // method by another path must not be able to mint a ticket for someone else's session.
      if (
        record.handle.workspaceId !== params.workspaceId ||
        record.handle.ownerActorId !== params.actorId
      ) {
        throw new Error('live view ticket requested for a session owned by another actor');
      }
      const { ticket, expiresAt } = tickets.mint({
        sessionId: params.sessionId,
        actorId: params.actorId,
        workspaceId: params.workspaceId,
        interactive: params.interactive,
        ...(params.ttlSec === undefined ? {} : { ttlSec: params.ttlSec }),
      });
      return {
        ticket,
        sessionId: params.sessionId,
        embedUrl: `/api/browser/sessions/${encodeURIComponent(params.sessionId)}/live-view?ticket=${encodeURIComponent(ticket)}`,
        expiresAt,
        interactive: params.interactive,
      };
    },

    async consumeLiveViewTicket(
      ticket: string,
      sessionId: string,
      actorId: string,
      workspaceId: string,
    ): Promise<LiveViewTicketClaims> {
      // `sessionId` is part of the expectation, so a ticket minted for session A can never
      // drive session B even when both belong to the same actor.
      return tickets.consume(ticket, { sessionId, actorId, workspaceId });
    },

    verifyLiveViewTicket(ticket: string, sessionId: string): void {
      tickets.verify(ticket, { sessionId });
    },

    async goto(sessionId: string, url: string, timeoutMs?: number): Promise<BrowserActionResult> {
      return navigate(require(sessionId), url, timeoutMs);
    },

    async snapshot(sessionId: string, snapshotOptions?: { includeScreenshot?: boolean }): Promise<BrowserPageSnapshot> {
      const record = require(sessionId);
      touch(record);
      const data = await record.page.evaluate(() => {
        const g = globalThis as unknown as {
          document: any;
          location: { href: string };
        };
        const candidates: any[] = Array.from(
          g.document.querySelectorAll(
            'input,button,a,select,textarea,[role="button"],[role="link"],[contenteditable="true"]',
          ),
        ).slice(0, 200);
        candidates.forEach((element: any, index: number) => {
          element.setAttribute('data-sl-ref', `e${index + 1}`);
        });
        const elements = candidates.map((element: any, index: number) => {
          const tag = element.tagName.toLowerCase();
          const role =
            element.getAttribute('role') ??
            (tag === 'a' ? 'link' : tag === 'button' ? 'button' : tag === 'input' ? 'textbox' : tag);
          // First *non-empty* candidate wins. `??` alone stopped at `innerText`, which is ''
          // for every form control, so no input ever got a usable name and a Skill could not
          // tell a username field from a search box.
          const nameCandidates: unknown[] = [
            element.getAttribute('aria-label'),
            element.innerText,
            element.getAttribute('placeholder'),
            element.getAttribute('name'),
            // A password field's `value` is live credential material the operator may
            // have typed into the Live View; the snapshot must never echo it to the Skill.
            tag === 'input' && element.type === 'password' ? undefined : element.value,
          ];
          const name = nameCandidates
            .map((candidate) => (candidate === null || candidate === undefined ? '' : String(candidate).trim()))
            .find((candidate) => candidate !== '')
            ?.slice(0, 120) ?? '';
          const inputType = tag === 'input' ? element.type : undefined;
          return { ref: `e${index + 1}`, role, name, tag, ...(inputType ? { inputType } : {}) };
        });
        const bodyText = (g.document.body?.innerText ?? '').slice(0, 8_000);
        return { url: g.location.href, title: g.document.title, bodyText, elements };
      });

      let screenshotBase64: string | undefined;
      if (snapshotOptions?.includeScreenshot === true) {
        const buffer = await record.page.screenshot({ type: 'jpeg', quality: 60 }).catch(() => null);
        if (buffer !== null) screenshotBase64 = Buffer.from(buffer).toString('base64');
      }
      return {
        url: data.url,
        title: data.title,
        accessibilityTree: data.bodyText,
        elements: data.elements,
        ...(screenshotBase64 === undefined ? {} : { screenshotBase64 }),
      };
    },

    async click(sessionId: string, target: { ref?: string; selector?: string }): Promise<BrowserActionResult> {
      const record = require(sessionId);
      touch(record);
      const selector = resolveSelector(target);
      await record.page.click(selector, { timeout: 10_000 });
      await assertStillAllowed(record, 'click');
      touch(record);
      const title = await record.page.title().catch(() => '');
      return { url: record.page.url(), title };
    },

    async fill(
      sessionId: string,
      target: { ref?: string; selector?: string },
      value: string,
      fillOptions?: { clear?: boolean; pressEnter?: boolean },
    ): Promise<BrowserActionResult> {
      const record = require(sessionId);
      touch(record);
      const selector = resolveSelector(target);
      if (fillOptions?.clear === false) {
        await record.page.click(selector, { timeout: 10_000 });
        await record.page.type(selector, value);
      } else {
        await record.page.fill(selector, value);
      }
      if (fillOptions?.pressEnter === true) {
        await record.page.press(selector, 'Enter');
        // Enter is a navigation trigger: a search box that posts to an internal host must be
        // caught here, because `press` bypasses `goto` entirely.
        await assertStillAllowed(record, 'fill+Enter');
      }
      touch(record);
      return { url: record.page.url(), title: await record.page.title().catch(() => '') };
    },

    async extract(params: BrowserExtractParams): Promise<{ content: string; truncated: boolean; url: string }> {
      const record = require(params.sessionId);
      touch(record);
      const mode = params.mode ?? 'text';
      const maxChars = params.maxChars ?? 16_000;
      const content = await record.page.evaluate(
        ({ selector, extractMode }: { selector: string | null; extractMode: string }) => {
          const g = globalThis as unknown as { document: any };
          const root: any = selector === null ? g.document.body : g.document.querySelector(selector);
          if (root === null) return '';
          if (extractMode === 'links') {
            return JSON.stringify(
              Array.from(root.querySelectorAll('a') as any[]).map((a: any) => ({
                text: (a.innerText || '').trim().slice(0, 200),
                href: a.href,
              })),
            );
          }
          if (extractMode === 'table_json') {
            return JSON.stringify(
              Array.from(root.querySelectorAll('table') as any[]).map((table: any) =>
                Array.from(table.querySelectorAll('tr') as any[]).map((row: any) =>
                  Array.from(row.querySelectorAll('th,td') as any[]).map((cell: any) =>
                    (cell.innerText || '').trim(),
                  ),
                ),
              ),
            );
          }
          // `text` and a deliberately simple `markdown` both take the readable text; a real
          // markdown serialiser can come later without changing the tool contract.
          return root.innerText ?? '';
        },
        { selector: params.selector ?? null, extractMode: mode },
      );
      const truncated = content.length > maxChars;
      return {
        content: truncated ? content.slice(0, maxChars) : content,
        truncated,
        url: record.page.url(),
      };
    },

    async pageFor(sessionId: string): Promise<Page | null> {
      return sessions.get(sessionId)?.page ?? null;
    },

    async contextFor(sessionId: string): Promise<BrowserContext | null> {
      return sessions.get(sessionId)?.context ?? null;
    },

    async cleanup(): Promise<void> {
      for (const sessionId of [...sessions.keys()]) {
        await releaseInternal(sessionId, 'cleanup').catch(() => undefined);
      }
      // Fire-and-forget releases (reaper, idle timeout) may still be in flight.
      await Promise.allSettled([...releasing.values()]);
    },

    async dispose(): Promise<void> {
      clearInterval(reaper);
      await this.cleanup();
    },

    async reapOrphans(): Promise<number> {
      const ids = await options.docker.listContainersByLabel(BROWSER_ROLE_LABEL).catch(() => []);
      let removed = 0;
      for (const id of ids) {
        if ([...sessions.values()].some((record) => record.containerId === id)) continue;
        await options.docker.stopContainer(id, 3).catch(() => undefined);
        const gone = await options.docker.removeContainer(id).catch(() => false);
        if (gone) removed += 1;
      }
      return removed;
    },
  };
}

function resolveSelector(target: { ref?: string; selector?: string }): string {
  if (target.selector !== undefined && target.selector !== '') return target.selector;
  if (target.ref !== undefined && target.ref !== '') return `[data-sl-ref="${target.ref}"]`;
  throw new Error('an element ref or CSS selector is required');
}
