/**
 * The proxy / anti-bot ports and value contracts (Issue #57 M1 — cloud-compatible freeze).
 *
 * These are the shapes the settings centre, the run-time egress relay and the future
 * commercial-cloud adapter (#56) all share. The hard rule, mirroring `secret-vault.ts`, is
 * that **no return type ever carries a credential plaintext**: a node view exposes only
 * `hasCredential` (never the vault id, ciphertext or secret), and the only way to hand a secret
 * to the trusted control plane is to write it through {@link ProxyNodeInput.credential} into the
 * unified vault (encrypted under AAD `(workspaceId, vaultId)` — deliberately *not* the
 * browser-profile triple).
 *
 * Pure TypeScript only: `packages/core` must stay runnable on workerd, so the HMAC-key
 * derivation itself (`stickyKeyMaterial` lives here as pure string assembly; the actual
 * HMAC-SHA256 runs in the adapter through {@link StickyKeyDeriver}) has no Node builtin.
 */

/** Protocols a proxy node can speak (HTTP(S), SOCKS5, the native tunnels and sidecars). */
export type ProxyProtocol =
  | 'http'
  | 'https'
  | 'socks5'
  | 'socks5+tls'
  | 'trojan'
  | 'ss'
  | 'vless'
  | 'vmess'
  | 'ss2022'
  | 'hysteria2';

/** Liveness bucket shown as the card's health light. */
export type ProxyHealth = 'unknown' | 'healthy' | 'unhealthy';

/** How a pool resolves its members. */
export type ProxyPoolMode = 'static_nodes' | 'dynamic_template';

/** How a static pool picks a node for one sticky key. */
export type ProxyPoolStrategy = 'rendezvous' | 'round_robin';

/** What happens to a sticky session when its node is evicted. */
export type ProxyOnNodeFailure = 'switch_with_trust_invalidation' | 'fail_run';

/** The three egress destinations a rule (or the global default) can name. */
export type ProxyEgressKind = 'direct' | 'node' | 'pool';

/** A concrete egress destination: a kind plus an optional node/pool id. */
export interface ProxyEgressRef {
  kind: ProxyEgressKind;
  /** Node / pool id when `kind` is `node` / `pool`; absent for `direct`. */
  targetId?: string;
}

/** Whether a rule covers all sites or one site pattern. */
export type ProxyRuleScope = 'global' | 'domain';

/** A proxy binding's lifecycle: `stale` marks a device-trust key invalidated by a node switch. */
export type ProxyBindingState = 'active' | 'stale';

/**
 * Write-only credential material for a node, encrypted into the unified vault.
 *
 * Never returned by any view. Protocol-specific secrets (Shadowsocks `cipher`, VLESS `uuid`,
 * Hysteria2 auth, SNI, …) ride in `extra` so the opaque vault blob — not a plaintext column —
 * holds them all.
 */
export interface ProxyNodeCredential {
  /** HTTP/SOCKS5 username; also the dynamic-template session-username carrier. */
  username?: string;
  /** Password / pre-shared key / AEAD key. Write-only. */
  password?: string;
  /** Protocol-specific non-schema options (cipher, uuid, sni, …). Encrypted in the vault. */
  extra?: Record<string, string>;
}

/** A stored proxy node as the UI/control-plane may see it. Contains no secret plaintext. */
export interface ProxyNodeView {
  id: string;
  workspaceId: string;
  name: string;
  protocol: ProxyProtocol;
  host: string;
  port: number;
  /**
   * Whether a credential is stored for this node. Deliberately a boolean, not the internal
   * `vaultId` storage key (compare `EnvironmentVariableMeta.filled` / `hasApiKey`): the vault
   * pointer stays inside the adapter's row type and must never ride an HTTP DTO or event.
   */
  hasCredential: boolean;
  /** True when DNS is resolved by a remote third-party proxy (transparency flag). */
  remoteDns: boolean;
  tags: string[];
  enabled: boolean;
  health: ProxyHealth;
  /** ISO timestamp of the last health check, or null when never checked. */
  lastCheckedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Upsert input for {@link ProxyCredentialPort.upsertNode}. */
export interface ProxyNodeInput {
  /** Present on edit; absent on create. */
  id?: string;
  name: string;
  protocol: ProxyProtocol;
  host: string;
  port: number;
  /**
   * Write-only secret. Omitted on edit means "leave the stored secret unchanged"; an explicit
   * empty object clears it. Never echoed back.
   */
  credential?: ProxyNodeCredential;
  remoteDns?: boolean;
  tags?: string[];
  enabled?: boolean;
}

/** One member of a static pool, with its scheduling weight and stable position. */
export interface ProxyPoolMember {
  nodeId: string;
  weight: number;
  position: number;
}

/** A proxy pool as the UI sees it. `nodes` is empty for a `dynamic_template` pool. */
export interface ProxyPoolView {
  id: string;
  workspaceId: string;
  name: string;
  mode: ProxyPoolMode;
  /** The bound gateway node for a `dynamic_template` pool. */
  templateNodeId?: string;
  /** Username template for a `dynamic_template` pool, e.g. `user-session-{session}`. */
  sessionUsernameTemplate?: string;
  strategy: ProxyPoolStrategy;
  /** Sticky session window in seconds (default 86400 = one day). */
  stickyWindowSec: number;
  onNodeFailure: ProxyOnNodeFailure;
  enabled: boolean;
  /** Static members (empty for a dynamic-template pool). */
  nodes: ProxyPoolMember[];
  createdAt: string;
  updatedAt: string;
}

/** A per-site (or global) routing rule as the UI sees it. */
export interface ProxyRuleView {
  id: string;
  workspaceId: string;
  scope: ProxyRuleScope;
  /** Site pattern for a `domain` rule (e.g. `douyin.com` / `*.douyin.com`); ignored for `global`. */
  pattern: string;
  targetKind: ProxyEgressKind;
  /** Node / pool id when `targetKind` is `node` / `pool`; null for `direct`. */
  targetId: string | null;
  /** Light human-paced interaction (typing/mouse/scroll) for this site; default off. */
  humanizePacing: boolean;
  /** Extra registrable domains whose device-trust cookies should be retained. */
  trustCookieDomains: string[];
  enabled: boolean;
  /** Lower position wins when several rules match. */
  position: number;
}

/** A frozen snapshot of the workspace egress configuration handed to a run/session. */
export interface ProxyRulesetSnapshot {
  workspaceId: string;
  defaultEgress: ProxyEgressRef;
  /** Site rules, already ordered by position ascending. */
  rules: ProxyRuleView[];
  /** ISO timestamp the snapshot was taken. */
  capturedAt: string;
}

/**
 * The workspace-level proxy policy shown at the top of the settings-centre section (Issue #57).
 *
 * `headfulModeAck` is the operator's *intent* to run the browser in desktop/headful mode; the
 * effective mode is still decided by the deployment's `BROWSER_MODE` env, so the ack is only an
 * intent record. `humanizeDefault` is the workspace-wide light human-paced interaction default.
 */
export interface ProxyGlobalSettingsView {
  workspaceId: string;
  defaultEgress: ProxyEgressRef;
  headfulModeAck: boolean;
  humanizeDefault: boolean;
  /**
   * Persisted browser concurrency ceiling; `null` follows the deployment default (Issue #158).
   * Optional so pre-#158 clients/fixtures remain type-compatible; servers always return it.
   */
  browserMaxConcurrency?: number | null;
  /** Effective ceiling currently applied (persisted value or deployment/env default). */
  effectiveBrowserMaxConcurrency?: number;
  /** Inclusive legal range for {@link browserMaxConcurrency}. */
  browserMaxConcurrencyMin?: number;
  browserMaxConcurrencyMax?: number;
  /** Rough memory footprint of one concurrent browser window (MiB), for OOM guidance. */
  estimatedMemoryMbPerWindow?: number;
  updatedAt: string;
}

/** Write input for {@link ProxySettingsPort.putGlobalSettings}. Omitted fields keep their value. */
export interface ProxyGlobalSettingsInput {
  defaultEgress?: ProxyEgressRef;
  headfulModeAck?: boolean;
  humanizeDefault?: boolean;
  /**
   * `null` explicitly clears the persisted override so the deployment/env default applies;
   * omitted (`undefined`) keeps the stored value.
   */
  browserMaxConcurrency?: number | null;
}

/**
 * The workspace-wide proxy policy store (Issue #57).
 *
 * Separate from {@link ProxyCredentialPort} so a settings route can read/write the top-bar
 * policy without touching node credentials; the run-time `selectEgress` snapshot reads the same
 * `defaultEgress` from here.
 */
export interface ProxySettingsPort {
  getGlobalSettings(workspaceId: string): Promise<ProxyGlobalSettingsView | null>;
  putGlobalSettings(
    workspaceId: string,
    input: ProxyGlobalSettingsInput,
  ): Promise<ProxyGlobalSettingsView>;
}

/** The dial stage that settled a probe. Closed so downstream cannot smear arbitrary text in. */
export type ProxyProbeStage =
  | 'ok'
  | 'dns'
  | 'tcp_connect'
  | 'tls'
  | 'auth'
  | 'proxy_handshake'
  | 'probe_http'
  | 'timeout'
  | 'error';

/** One result of probing a proxy node through the control-plane dial path. */
export interface ProxyTestResult {
  nodeId: string;
  ok: boolean;
  /** Round-trip latency in ms when the probe succeeded; null on failure. */
  latencyMs: number | null;
  /** The stage that settled the probe. */
  stage: ProxyProbeStage;
  /**
   * Operator-facing reason when `ok` is false.
   *
   * MUST be mapped from {@link stage} to a fixed Chinese string or passed through the shared
   * `scrub` helper first. Never forward a raw exception message or a URL containing credentials
   * (`user:pass@host`): a probe failure is not allowed to become a leak channel.
   */
  message?: string;
  /** ISO timestamp of the probe. */
  checkedAt: string;
}

/**
 * The proxy credential store port.
 *
 * Deliberately has **no `getSecret`**: a node view exposes only a `hasCredential` flag (never
 * the vault pointer, ciphertext or plaintext), and the trusted relay decrypts through the
 * unified vault. This is the type-level redaction technique `secret-vault.ts` uses for
 * {@link SecretVaultDescription} — accidental leakage is a compile error, not a code review
 * catch.
 */
export interface ProxyCredentialPort {
  listWorkspaceNodes(workspaceId: string): Promise<ProxyNodeView[]>;
  upsertNode(workspaceId: string, input: ProxyNodeInput): Promise<ProxyNodeView>;
  describeNode(workspaceId: string, nodeId: string): Promise<ProxyNodeView | null>;
  removeNode(workspaceId: string, nodeId: string): Promise<void>;
  /** Probe the node through the shared dial path; returns a structured result, never throws for a probe failure. */
  testNode(workspaceId: string, nodeId: string): Promise<ProxyTestResult>;
}

/** The pre-image inputs for HMAC sticky-key derivation. */
export interface StickyKeyMaterialParams {
  workspaceId: string;
  /** Device-trust / account subject key, e.g. `device.douyin.com`. */
  subjectKey: string;
  poolId: string;
  /** `floor(now / windowMs)`; joined verbatim so a bigint keeps full precision. */
  windowId: number | bigint;
}

/**
 * Server-side HMAC derivation of the sticky key.
 *
 * Core ships the deterministic pre-image builder `stickyKeyMaterial` and this type; the actual
 * HMAC-SHA256 (`deriveSecret(root, 'proxy-sticky')` keyed over the material) runs in the
 * self-hosted adapter, which may legally use `node:crypto`. A cloud adapter can swap in a KMS.
 */
export interface StickyKeyDeriver {
  /** Derive a stable, opaque sticky key from the pre-image returned by `stickyKeyMaterial`. */
  derive(material: string): Promise<string>;
}

/** The structured result of parsing a pasted proxy link or `host:port`. */
export interface ParsedProxyUrl {
  protocol: ProxyProtocol;
  host: string;
  port: number;
  /**
   * Non-sensitive inline username (HTTP/SOCKS5 auth username, or a template-pool prefix). **Never**
   * carries a passphrase / UUID / PSK — `parseProxyUrl` routes those to `password`/`extra`.
   */
  username?: string;
  /**
   * Inline secret from the link (Trojan/hysteria2 passphrase, Shadowsocks PSK, HTTP/SOCKS5
   * password). In-memory only; on store this maps to `ProxyNodeCredential.password`. Never persisted raw.
   */
  password?: string;
  /** Display name from the `#fragment`, when present. */
  name?: string;
  /**
   * Protocol-specific fields, never the primary secret. Maps to `ProxyNodeCredential.extra`:
   * Shadowsocks `cipher`, VLESS `uuid` (a key-equivalent, kept out of `username`), and the
   * remaining query params (`sni`, `type`, `host`, `path`, …).
   */
  extra?: Record<string, string>;
}

/** Machine codes for {@link parseProxyUrl} failures; the message is always Chinese. */
export type ProxyUrlParseErrorCode =
  | 'empty'
  | 'invalid_scheme'
  | 'missing_host'
  | 'missing_port'
  | 'invalid_port'
  | 'malformed';

export type ProxyUrlParseResult =
  | { ok: true; value: ParsedProxyUrl }
  | { ok: false; code: ProxyUrlParseErrorCode; message: string };

/** Documentation-alignment alias (mirrors the `I*` aliases for the other ports). */
export type IProxyCredential = ProxyCredentialPort;
