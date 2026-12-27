import { randomUUID } from 'node:crypto';
import { and, asc, eq, inArray, like } from 'drizzle-orm';
import {
  registrableDomain,
  scrubKnownSecrets,
  scrubPatterns,
  type ProxyBindingState,
  type ProxyEgressKind,
  type ProxyEgressRef,
  type ProxyGlobalSettingsInput,
  type ProxyGlobalSettingsView,
  type ProxyHealth,
  type ProxyNodeCredential,
  type ProxyNodeView,
  type ProxyOnNodeFailure,
  type ProxyPoolMember,
  type ProxyPoolMode,
  type ProxyPoolStrategy,
  type ProxyPoolView,
  type ProxyProtocol,
  type ProxyRuleScope,
  type ProxyRuleView,
  type ProxyTestResult,
} from '@secondloop/core';
import type { RepositoryDb } from '@secondloop/db';
import {
  browserAntibotSettings,
  browserProfiles,
  proxyNodes,
  proxyPoolNodes,
  proxyPools,
  proxyRules,
  proxyTestResults,
} from '@secondloop/db/schema';
import {
  createProxyCredentialVault,
  credentialHasContent,
  sanitizeCredential,
  type ProxyCredentialVault,
} from './proxy-credential-store.js';
import type { SecretVaultPort } from '@secondloop/core';

/**
 * Self-hosted proxy configuration store (Issue #57 M4a).
 *
 * Owns the CRUD for the six proxy tables plus the per-workspace `browser_antibot_settings`
 * singleton, the read-only `device.<domain>` device-trust listing over `browser_profiles`, and
 * the connectivity probe path. Two invariants from the rest of the selfhost adapters hold here:
 *
 * 1. **No `db.transaction()`.** The cloud adapter targets `drizzle-orm/neon-http`, which has no
 *    interactive transactions. Every write is a single statement; a multi-row change (pool
 *    members, rule replacement) is a delete-then-insert sequence, the same shape the other
 *    stores use.
 * 2. **No credential plaintext ever leaves this module.** A node view exposes only
 *    `hasCredential`; the `vault_id` pointer and credential blob live in the storage row /
 *    `shared_secret_vault` via {@link ProxyCredentialVault} and are read only by the trusted
 *    probe path.
 */

// ---------------------------------------------------------------------------
// Errors — all carry a Chinese message and a stable machine `code`.
// ---------------------------------------------------------------------------

export class ProxyNotFoundError extends Error {
  readonly statusCode = 404;
  readonly code = 'proxy_not_found';
  constructor(what: string) {
    super(`${what}不存在`);
    this.name = 'ProxyNotFoundError';
  }
}

export class ProxyValidationError extends Error {
  readonly statusCode = 400;
  readonly code = 'proxy_validation_error';
  constructor(message: string) {
    super(message);
    this.name = 'ProxyValidationError';
  }
}

export class ProxyNodeNameConflictError extends Error {
  readonly statusCode = 409;
  readonly code = 'proxy_node_name_exists';
  constructor(name: string) {
    super(`代理名称「${name}」已存在`);
    this.name = 'ProxyNodeNameConflictError';
  }
}

// ---------------------------------------------------------------------------
// Probe / dialer contracts (the real dialer is M3a; this is its minimal shape).
// ---------------------------------------------------------------------------

/**
 * The closed set of probe stages (M1 R1 rework). `message` must be a Chinese mapping of an
 * error code or a scrubbed text — never a raw upstream value and never a credential.
 */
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

const PROBE_STAGES: ReadonlySet<string> = new Set<ProxyProbeStage>([
  'ok',
  'dns',
  'tcp_connect',
  'tls',
  'auth',
  'proxy_handshake',
  'probe_http',
  'timeout',
  'error',
]);

function normalizeProbeStage(stage: string): ProxyProbeStage {
  return PROBE_STAGES.has(stage) ? (stage as ProxyProbeStage) : 'error';
}

/** One connectivity probe request handed to the control-plane egress dialer. */
export interface ProxyProbeRequest {
  protocol: ProxyProtocol;
  host: string;
  port: number;
  /** Decrypted credential material, in memory only; never logged or returned. */
  credential: ProxyNodeCredential | null;
  remoteDns: boolean;
  probeUrl?: string;
}

/** The dialer's structured probe result. `stage` mirrors `ProxyTestOutcome['stage']`. */
export interface ProxyProbeResult {
  ok: boolean;
  latencyMs?: number | null;
  stage: string;
  message?: string;
  exitIp?: string;
}

/**
 * The control-plane connectivity probe seam. The store depends only on this narrow port so a
 * missing dialer degrades every probe to `stage:'error'` with a Chinese message rather than
 * implementing a protocol handshake here. (M3a's `EgressDialer.dial` is the relay seam; a
 * `probe()` adapter is what M3b injects.)
 */
export interface ProxyProbeDialer {
  probe(request: ProxyProbeRequest): Promise<ProxyProbeResult>;
}

/** A node probe result plus the optional exit IP (kept out of the frozen port type). */
export interface ProxyNodeTestOutcome extends ProxyTestResult {
  stage: ProxyProbeStage;
  exitIp?: string;
}

export interface ProxyPoolTestOutcome {
  ok: boolean;
  onlineNodes: number;
  totalNodes: number;
  results: ProxyNodeTestOutcome[];
}

/** One device-trust row surfaced in the settings overview. */
export interface ProxyTrustState {
  domain: string;
  updatedAt: string;
  expiresAt: string | null;
}

// ---------------------------------------------------------------------------
// Input shapes (raw request fields; the store validates and coerces).
// ---------------------------------------------------------------------------

export interface CreateNodeParams {
  name: unknown;
  protocol: unknown;
  host: unknown;
  port: unknown;
  credential?: unknown;
  remoteDns?: unknown;
  tags?: unknown;
  enabled?: unknown;
}

export interface UpdateNodeParams {
  name?: unknown;
  protocol?: unknown;
  host?: unknown;
  port?: unknown;
  credential?: unknown;
  remoteDns?: unknown;
  tags?: unknown;
  enabled?: unknown;
}

export interface PoolMemberInput {
  nodeId: string;
  weight: number;
}

export interface CreatePoolParams {
  name: unknown;
  mode: unknown;
  templateNodeId?: unknown;
  sessionUsernameTemplate?: unknown;
  strategy?: unknown;
  stickyWindowSec?: unknown;
  onNodeFailure?: unknown;
  enabled?: unknown;
  nodes?: unknown;
}

export interface UpdatePoolParams extends Partial<CreatePoolParams> {}

export interface NodeUpdateResult {
  node: ProxyNodeView;
  warnings: string[];
}

export interface NodeDeleteResult {
  warnings: string[];
}

export interface PoolDeleteResult {
  warnings: string[];
}

export interface SelfhostProxyStoreOptions {
  db: RepositoryDb;
  workspaceId: string;
  vault: SecretVaultPort;
  /** Connectivity probe seam; when absent every probe reports `stage:'error'` (未实现). */
  dialer?: ProxyProbeDialer;
  /** Default probe URL when a request omits one (spec default). */
  defaultProbeUrl?: string;
  /**
   * Initial value of `headfulModeAck` for a brand-new workspace (Issue #57 UX R1 P1-3).
   * Seeded from the deployment's `SECONDLOOP_BROWSER_MODE`: `headful` -> true, otherwise false.
   */
  defaultHeadfulModeAck?: boolean;
  /**
   * Deployment browser concurrency ceiling used when the workspace setting is NULL (Issue #158).
   * Callers pass the validated config value; absent falls back to
   * `SECONDLOOP_BROWSER_MAX_CONCURRENCY` / 2.
   */
  defaultBrowserMaxConcurrency?: number;
}

// ---------------------------------------------------------------------------
// Validation helpers.
// ---------------------------------------------------------------------------

const PROTOCOLS: ReadonlySet<string> = new Set([
  'http',
  'https',
  'socks5',
  'socks5+tls',
  'trojan',
  'ss',
  'vless',
  'vmess',
  'ss2022',
  'hysteria2',
]);
const POOL_MODES: ReadonlySet<string> = new Set(['static_nodes', 'dynamic_template']);
const STRATEGIES: ReadonlySet<string> = new Set(['rendezvous', 'round_robin']);
const ON_FAILURE: ReadonlySet<string> = new Set(['switch_with_trust_invalidation', 'fail_run']);
const EGRESS_KINDS: ReadonlySet<string> = new Set(['direct', 'node', 'pool']);
const RULE_SCOPES: ReadonlySet<string> = new Set(['global', 'domain']);

const DEFAULT_PROBE_URL = 'https://www.gstatic.com/generate_204';
const MAX_NAME_CHARS = 120;
const MAX_PATTERN_CHARS = 253;
const MAX_HOST_CHARS = 255;

const BROWSER_MAX_CONCURRENCY_MIN = 1;
const BROWSER_MAX_CONCURRENCY_MAX = 8;
const ESTIMATED_MEMORY_MB_PER_WINDOW = 2048;
const DEFAULT_BROWSER_MAX_CONCURRENCY = 2;

function resolveDeploymentBrowserMaxConcurrency(configured: number | undefined): number {
  if (
    typeof configured === 'number' &&
    Number.isInteger(configured) &&
    configured >= BROWSER_MAX_CONCURRENCY_MIN &&
    configured <= BROWSER_MAX_CONCURRENCY_MAX
  ) {
    return configured;
  }
  const raw = process.env['SECONDLOOP_BROWSER_MAX_CONCURRENCY'];
  if (raw !== undefined && raw.trim() !== '') {
    const parsed = Number(raw);
    if (
      Number.isInteger(parsed) &&
      parsed >= BROWSER_MAX_CONCURRENCY_MIN &&
      parsed <= BROWSER_MAX_CONCURRENCY_MAX
    ) {
      return parsed;
    }
  }
  return DEFAULT_BROWSER_MAX_CONCURRENCY;
}

function requireBrowserMaxConcurrency(value: unknown): number {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    !Number.isInteger(value) ||
    value < BROWSER_MAX_CONCURRENCY_MIN ||
    value > BROWSER_MAX_CONCURRENCY_MAX
  ) {
    throw new ProxyValidationError('浏览器并发上限必须是 1-8 的整数或 null');
  }
  return value;
}

function requireName(value: unknown, label = '名称'): string {
  if (typeof value !== 'string') throw new ProxyValidationError(`${label}必须是字符串`);
  const trimmed = value.trim();
  if (trimmed === '') throw new ProxyValidationError(`${label}不能为空`);
  if (trimmed.length > MAX_NAME_CHARS) {
    throw new ProxyValidationError(`${label}不能超过 ${String(MAX_NAME_CHARS)} 个字符`);
  }
  return trimmed;
}

function requireProtocol(value: unknown): ProxyProtocol {
  if (typeof value !== 'string' || !PROTOCOLS.has(value)) {
    throw new ProxyValidationError('协议无效');
  }
  return value as ProxyProtocol;
}

function requireHost(value: unknown): string {
  if (typeof value !== 'string') throw new ProxyValidationError('主机地址必须是字符串');
  const trimmed = value.trim();
  if (trimmed === '') throw new ProxyValidationError('主机地址不能为空');
  if (trimmed.length > MAX_HOST_CHARS) throw new ProxyValidationError('主机地址过长');
  if (/[\s\u0000-\u001f]/u.test(trimmed)) throw new ProxyValidationError('主机地址包含非法字符');
  return trimmed;
}

function requirePort(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 65535) {
    throw new ProxyValidationError('端口必须是 1-65535 的整数');
  }
  return value;
}

function optionalBoolean(value: unknown, label: string, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') throw new ProxyValidationError(`${label}必须是布尔值`);
  return value;
}

function requireTags(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new ProxyValidationError('标签必须是字符串数组');
  const tags: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') throw new ProxyValidationError('标签必须是字符串数组');
    const trimmed = entry.trim();
    if (trimmed !== '') tags.push(trimmed);
  }
  return tags;
}

function requirePoolMode(value: unknown): ProxyPoolMode {
  if (typeof value !== 'string' || !POOL_MODES.has(value)) {
    throw new ProxyValidationError('代理池模式必须是 static_nodes 或 dynamic_template');
  }
  return value as ProxyPoolMode;
}

function requireStrategy(value: unknown, fallback: ProxyPoolStrategy): ProxyPoolStrategy {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !STRATEGIES.has(value)) {
    throw new ProxyValidationError('调度策略必须是 rendezvous 或 round_robin');
  }
  return value as ProxyPoolStrategy;
}

function requireOnFailure(value: unknown, fallback: ProxyOnNodeFailure): ProxyOnNodeFailure {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !ON_FAILURE.has(value)) {
    throw new ProxyValidationError(
      '节点故障策略必须是 switch_with_trust_invalidation 或 fail_run',
    );
  }
  return value as ProxyOnNodeFailure;
}

function requireStickyWindow(value: unknown): number {
  if (value === undefined) return 86_400;
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new ProxyValidationError('粘性窗口必须是正整数秒');
  }
  return value;
}

function requireEgressKind(value: unknown): ProxyEgressKind {
  if (typeof value !== 'string' || !EGRESS_KINDS.has(value)) {
    throw new ProxyValidationError('出口类型必须是 direct / node / pool');
  }
  return value as ProxyEgressKind;
}

function iso(value: Date | null | undefined): string | null {
  return value instanceof Date ? value.toISOString() : null;
}

function isUniqueViolation(error: unknown): boolean {
  // drizzle wraps driver errors: the SQLSTATE lives on `cause.code`, while a raw postgres-js
  // error also exposes it directly. Check both so a duplicate name is a 409, not a 500.
  const direct = (error as { code?: unknown }).code;
  if (direct === '23505') return true;
  const cause = (error as { cause?: { code?: unknown } }).cause;
  return cause?.code === '23505';
}

/** Every secret string inside a decrypted credential, for scrubKnownSecrets (P1-1). */
function credentialSecrets(credential: ProxyNodeCredential | null): string[] {
  if (credential === null) return [];
  const values: string[] = [];
  if (typeof credential.username === 'string') values.push(credential.username);
  if (typeof credential.password === 'string') values.push(credential.password);
  if (credential.extra !== undefined) {
    for (const value of Object.values(credential.extra)) {
      if (typeof value === 'string') values.push(value);
    }
  }
  return values;
}

/** Bare `user:pass@` userinfo (no scheme) — catches short passwords the other scrubbers miss. */
const BARE_USERINFO = /\b([A-Za-z0-9._~%-]+):([^\s/@:]+)@/gu;

/** Scrub a probe message of the node's credential values plus credential-shaped patterns. */
function scrubProbeMessage(text: string, credential: ProxyNodeCredential | null): string {
  // P2-3: `scrubKnownSecrets` ignores values shorter than 4 chars and `scrubPatterns`' URL rule
  // requires a scheme; a bare `user:pass@host` with a short password would otherwise survive.
  // Run the bare userinfo pass FIRST (before known-secret scrubbing can rewrite the username),
  // then the standard pattern + known-secret scrubbing.
  const bare = text.replace(BARE_USERINFO, '$1:***@');
  return scrubPatterns(scrubKnownSecrets(bare, credentialSecrets(credential)));
}

/**
 * Validate and normalise one `trustCookieDomains` entry (P1-3 / P2-3): non-empty, lowercase, no
 * wildcard, <=253 chars, no leading/trailing hyphen label, and a real registrable domain. A single
 * trailing dot (FQDN form) is normalised away.
 */
function requireTrustCookieDomain(entry: string): string {
  const trimmed = entry.trim();
  if (trimmed === '') throw new ProxyValidationError('信任关联域名不能为空');
  if (trimmed.includes('*')) throw new ProxyValidationError(`信任关联域名不支持通配：${entry}`);
  if (trimmed !== trimmed.toLowerCase()) {
    throw new ProxyValidationError(`信任关联域名必须为小写：${entry}`);
  }
  const normalized = trimmed.endsWith('.') ? trimmed.slice(0, -1) : trimmed;
  if (normalized === '') throw new ProxyValidationError('信任关联域名不能为空');
  if (normalized.length > 253) throw new ProxyValidationError(`信任关联域名过长：${entry}`);
  if (normalized.includes('..')) {
    throw new ProxyValidationError(`信任关联域名无效：${entry}`);
  }
  if (!/^[a-z0-9.-]+$/u.test(normalized)) {
    throw new ProxyValidationError(`信任关联域名包含非法字符：${entry}`);
  }
  for (const label of normalized.split('.')) {
    if (label === '' || label.startsWith('-') || label.endsWith('-') || label.length > 63) {
      throw new ProxyValidationError(`信任关联域名标签无效：${entry}`);
    }
  }
  if (registrableDomain(normalized) === null) {
    throw new ProxyValidationError(`信任关联域名无效或属于公共后缀：${entry}`);
  }
  return normalized;
}

function requireTrustCookieDomains(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new ProxyValidationError('信任关联域名必须是字符串数组');
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') throw new ProxyValidationError('信任关联域名必须是字符串数组');
    const domain = requireTrustCookieDomain(entry);
    if (!out.includes(domain)) out.push(domain);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Row → view mappers.
// ---------------------------------------------------------------------------

type NodeRow = typeof proxyNodes.$inferSelect;
type PoolRow = typeof proxyPools.$inferSelect;
type PoolMemberRow = typeof proxyPoolNodes.$inferSelect;
type RuleRow = typeof proxyRules.$inferSelect;

function toNodeView(row: NodeRow): ProxyNodeView {
  // Wire shape: `hasCredential` only — the `vaultId` pointer stays in the storage row and is
  // never exposed to an HTTP response or the front-end (M1 R1 rework). The cast keeps this
  // module compiling before the reworked `ProxyNodeView` lands in `packages/core`.
  const view = {
    id: row.id,
    workspaceId: row.workspaceId,
    name: row.name,
    protocol: row.protocol,
    host: row.host,
    port: row.port,
    hasCredential: row.vaultId !== null,
    remoteDns: row.remoteDns,
    tags: Array.isArray(row.tags) ? row.tags : [],
    enabled: row.enabled,
    health: row.health,
    lastCheckedAt: iso(row.lastCheckedAt),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
  return view as unknown as ProxyNodeView;
}

function toPoolView(row: PoolRow, members: PoolMemberRow[]): ProxyPoolView {
  const nodes: ProxyPoolMember[] = members
    .filter((member) => member.poolId === row.id)
    .sort((a, b) => a.position - b.position)
    .map((member) => ({
      nodeId: member.nodeId,
      weight: member.weight,
      position: member.position,
    }));
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    name: row.name,
    mode: row.mode,
    ...(row.templateNodeId === null ? {} : { templateNodeId: row.templateNodeId }),
    ...(row.sessionUsernameTemplate === null
      ? {}
      : { sessionUsernameTemplate: row.sessionUsernameTemplate }),
    strategy: row.strategy,
    stickyWindowSec: row.stickyWindowSec,
    onNodeFailure: row.onNodeFailure,
    enabled: row.enabled,
    nodes,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toRuleView(row: RuleRow): ProxyRuleView {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    scope: row.scope,
    pattern: row.pattern,
    targetKind: row.targetKind,
    targetId: row.targetId ?? null,
    humanizePacing: row.humanizePacing,
    trustCookieDomains: Array.isArray(row.trustCookieDomains) ? row.trustCookieDomains : [],
    enabled: row.enabled,
    position: row.position,
  };
}

// ---------------------------------------------------------------------------
// Store.
// ---------------------------------------------------------------------------

export interface SelfhostProxyStore {
  // nodes
  listNodes(workspaceId: string): Promise<ProxyNodeView[]>;
  getNode(workspaceId: string, nodeId: string): Promise<ProxyNodeView | null>;
  createNode(workspaceId: string, input: CreateNodeParams): Promise<ProxyNodeView>;
  updateNode(
    workspaceId: string,
    nodeId: string,
    input: UpdateNodeParams,
  ): Promise<NodeUpdateResult>;
  deleteNode(workspaceId: string, nodeId: string): Promise<NodeDeleteResult>;
  testNode(
    workspaceId: string,
    nodeId: string,
    opts?: { probeUrl?: string },
  ): Promise<ProxyNodeTestOutcome>;
  // pools
  listPools(workspaceId: string): Promise<ProxyPoolView[]>;
  getPool(workspaceId: string, poolId: string): Promise<ProxyPoolView | null>;
  createPool(workspaceId: string, input: CreatePoolParams): Promise<ProxyPoolView>;
  updatePool(workspaceId: string, poolId: string, input: UpdatePoolParams): Promise<ProxyPoolView>;
  deletePool(workspaceId: string, poolId: string): Promise<PoolDeleteResult>;
  testPool(
    workspaceId: string,
    poolId: string,
    opts?: { probeUrl?: string },
  ): Promise<ProxyPoolTestOutcome>;
  // rules — site (domain) rules only. The workspace default egress is NOT a rule; it lives in
  // `browser_antibot_settings` behind {@link getGlobalSettings} / {@link putGlobalSettings}, so
  // there is exactly one place to read or write it.
  listRules(workspaceId: string): Promise<ProxyRuleView[]>;
  replaceRules(workspaceId: string, rawRules: unknown): Promise<ProxyRuleView[]>;
  // global settings
  getGlobalSettings(workspaceId: string): Promise<ProxyGlobalSettingsView>;
  putGlobalSettings(
    workspaceId: string,
    input: ProxyGlobalSettingsInput,
  ): Promise<ProxyGlobalSettingsView>;
  // device trust (read-only over browser_profiles)
  listTrust(workspaceId: string): Promise<ProxyTrustState[]>;
  clearTrust(workspaceId: string, rawDomain: unknown): Promise<void>;
}

export function createSelfhostProxyStore(
  options: SelfhostProxyStoreOptions,
): SelfhostProxyStore {
  const { db, vault, dialer } = options;
  const defaultHeadfulModeAck = options.defaultHeadfulModeAck === true;
  const deploymentBrowserMaxConcurrency = resolveDeploymentBrowserMaxConcurrency(
    options.defaultBrowserMaxConcurrency,
  );
  const credentialVault: ProxyCredentialVault = createProxyCredentialVault({ vault });
  const defaultProbeUrl = options.defaultProbeUrl ?? DEFAULT_PROBE_URL;

  // ----- node helpers -------------------------------------------------------

  async function nodeRow(workspaceId: string, nodeId: string): Promise<NodeRow | null> {
    const rows = await db
      .select()
      .from(proxyNodes)
      .where(and(eq(proxyNodes.workspaceId, workspaceId), eq(proxyNodes.id, nodeId)))
      .limit(1);
    return rows[0] ?? null;
  }

  async function resolveVaultId(
    workspaceId: string,
    credential: unknown,
  ): Promise<{ vaultId: string | null; written: string | null }> {
    if (credential === undefined || credential === '') {
      return { vaultId: null, written: null };
    }
    const sanitized = sanitizeCredential(credential);
    if (sanitized === null) throw new ProxyValidationError('凭据格式无效');
    if (!credentialHasContent(sanitized)) {
      return { vaultId: null, written: null };
    }
    const vaultId = await credentialVault.write(workspaceId, sanitized);
    return { vaultId, written: vaultId };
  }

  /**
   * Handle the references to a node that was just deleted or disabled (P0-6 / P1-5).
   *
   * Static pool memberships are removed. Site rules are **left pointing at the node** (never
   * rewritten to `direct`): that would silently route an explicitly-proxied site out of the real
   * IP. Keeping the dangling reference lets preflight block the run and the relay fail closed.
   * Dynamic-template pools and the global default egress that referenced the node are only
   * warned about (never mutated) so the operator re-points them explicitly.
   */
  async function cascadeNodeReferences(
    workspaceId: string,
    nodeId: string,
  ): Promise<string[]> {
    const warnings: string[] = [];
    const members = await db
      .select({ poolId: proxyPoolNodes.poolId })
      .from(proxyPoolNodes)
      .where(
        and(eq(proxyPoolNodes.workspaceId, workspaceId), eq(proxyPoolNodes.nodeId, nodeId)),
      );
    const poolIds = [...new Set(members.map((member) => member.poolId))];
    if (poolIds.length > 0) {
      const poolRows = await db
        .select({ id: proxyPools.id, name: proxyPools.name })
        .from(proxyPools)
        .where(and(eq(proxyPools.workspaceId, workspaceId), inArray(proxyPools.id, poolIds)));
      const nameById = new Map(poolRows.map((row) => [row.id, row.name]));
      await db
        .delete(proxyPoolNodes)
        .where(
          and(eq(proxyPoolNodes.workspaceId, workspaceId), eq(proxyPoolNodes.nodeId, nodeId)),
        );
      for (const poolId of poolIds) {
        warnings.push(`已从代理池「${nameById.get(poolId) ?? poolId}」移除该节点`);
      }
    }

    const templatePools = await db
      .select({ id: proxyPools.id, name: proxyPools.name })
      .from(proxyPools)
      .where(
        and(eq(proxyPools.workspaceId, workspaceId), eq(proxyPools.templateNodeId, nodeId)),
      );
    for (const pool of templatePools) {
      warnings.push(`代理池「${pool.name}」（动态模板池）绑定的节点已停用/删除，请重新指定模板节点`);
    }

    const rules = await db
      .select({ id: proxyRules.id, pattern: proxyRules.pattern, scope: proxyRules.scope })
      .from(proxyRules)
      .where(
        and(
          eq(proxyRules.workspaceId, workspaceId),
          eq(proxyRules.targetKind, 'node'),
          eq(proxyRules.targetId, nodeId),
        ),
      );
    for (const rule of rules) {
      warnings.push(
        rule.scope === 'global'
          ? '全局默认出口引用的节点已停用/删除，请重新指定出口'
          : `网站规则『${rule.pattern}』引用的节点已停用/删除，请重新指定出口`,
      );
    }

    const setting = await settingsRow(workspaceId);
    if (setting?.defaultEgressKind === 'node' && setting.defaultEgressTargetId === nodeId) {
      warnings.push('全局默认出口引用的节点已停用/删除，请重新指定出口');
    }
    return warnings;
  }

  async function recordProbe(
    workspaceId: string,
    nodeId: string,
    outcome: ProxyNodeTestOutcome,
  ): Promise<void> {
    await db.insert(proxyTestResults).values({
      id: randomUUID(),
      workspaceId,
      nodeId,
      ok: outcome.ok,
      latencyMs: outcome.latencyMs,
      stage: outcome.stage,
      message: outcome.message ?? null,
      createdAt: new Date(),
    });
    const existing = await nodeRow(workspaceId, nodeId);
    if (existing === null) return;
    const nextHealth: ProxyHealth = outcome.ok ? 'healthy' : 'unhealthy';
    await db
      .update(proxyNodes)
      .set({ health: nextHealth, lastCheckedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(proxyNodes.workspaceId, workspaceId), eq(proxyNodes.id, nodeId)));
  }

  async function runProbe(
    workspaceId: string,
    row: NodeRow,
    probeUrl?: string,
  ): Promise<ProxyNodeTestOutcome> {
    const checkedAt = new Date().toISOString();
    if (dialer === undefined) {
      return {
        nodeId: row.id,
        ok: false,
        latencyMs: null,
        stage: 'error',
        message: '当前构建未实现该代理协议的连通性测试',
        checkedAt,
      };
    }
    let credential: ProxyNodeCredential | null = null;
    if (row.vaultId !== null) {
      credential = await credentialVault.read(workspaceId, row.vaultId).catch(() => null);
    }
    try {
      const result = await dialer.probe({
        protocol: row.protocol,
        host: row.host,
        port: row.port,
        credential,
        remoteDns: row.remoteDns,
        probeUrl: probeUrl ?? defaultProbeUrl,
      });
      return {
        nodeId: row.id,
        ok: result.ok,
        latencyMs: result.latencyMs ?? null,
        stage: normalizeProbeStage(result.stage),
        ...(result.message === undefined
          ? {}
          : { message: scrubProbeMessage(result.message, credential) }),
        ...(result.exitIp === undefined ? {} : { exitIp: result.exitIp }),
        checkedAt,
      };
    } catch (error) {
      const raw = error instanceof Error ? error.message : String(error);
      return {
        nodeId: row.id,
        ok: false,
        latencyMs: null,
        stage: 'error',
        message: `连通性测试失败：${scrubProbeMessage(raw, credential)}`,
        checkedAt,
      };
    }
  }

  // ----- pools helpers ------------------------------------------------------

  async function memberRows(workspaceId: string, poolId: string): Promise<PoolMemberRow[]> {
    return db
      .select()
      .from(proxyPoolNodes)
      .where(
        and(eq(proxyPoolNodes.workspaceId, workspaceId), eq(proxyPoolNodes.poolId, poolId)),
      );
  }

  async function poolRow(workspaceId: string, poolId: string): Promise<PoolRow | null> {
    const rows = await db
      .select()
      .from(proxyPools)
      .where(and(eq(proxyPools.workspaceId, workspaceId), eq(proxyPools.id, poolId)))
      .limit(1);
    return rows[0] ?? null;
  }

  async function assertNodesExist(workspaceId: string, nodeIds: string[]): Promise<void> {
    if (nodeIds.length === 0) return;
    const rows = await db
      .select({ id: proxyNodes.id })
      .from(proxyNodes)
      .where(and(eq(proxyNodes.workspaceId, workspaceId), inArray(proxyNodes.id, nodeIds)));
    const found = new Set(rows.map((row) => row.id));
    for (const nodeId of nodeIds) {
      if (!found.has(nodeId)) throw new ProxyValidationError(`代理节点不存在：${nodeId}`);
    }
  }

  function parseMembers(raw: unknown): PoolMemberInput[] {
    if (raw === undefined) return [];
    if (!Array.isArray(raw)) throw new ProxyValidationError('代理池节点必须是数组');
    const seen = new Set<string>();
    const members: PoolMemberInput[] = [];
    for (const entry of raw) {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new ProxyValidationError('代理池节点格式无效');
      }
      const record = entry as Record<string, unknown>;
      const nodeId = record['nodeId'];
      if (typeof nodeId !== 'string' || nodeId.trim() === '') {
        throw new ProxyValidationError('代理池节点缺少 nodeId');
      }
      if (seen.has(nodeId)) throw new ProxyValidationError(`代理池节点重复：${nodeId}`);
      seen.add(nodeId);
      const weight = record['weight'];
      const parsedWeight =
        weight === undefined ? 1 : typeof weight === 'number' && Number.isInteger(weight) && weight > 0 ? weight : null;
      if (parsedWeight === null) throw new ProxyValidationError('代理池节点权重必须是正整数');
      members.push({ nodeId, weight: parsedWeight });
    }
    return members;
  }

  async function writeMembers(
    workspaceId: string,
    poolId: string,
    members: PoolMemberInput[],
  ): Promise<void> {
    let position = 0;
    for (const member of members) {
      await db.insert(proxyPoolNodes).values({
        poolId,
        nodeId: member.nodeId,
        workspaceId,
        weight: member.weight,
        position,
      });
      position += 1;
    }
  }

  // ----- rules helpers ------------------------------------------------------

  function parseRule(workspaceId: string, raw: unknown, index: number): RuleRow {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new ProxyValidationError('规则格式无效');
    }
    const record = raw as Record<string, unknown>;
    const scope = record['scope'];
    if (typeof scope !== 'string' || !RULE_SCOPES.has(scope)) {
      // `global` is still recognised here only so the rejection below can point at the settings
      // route; anything else is not a scope this table stores at all.
      throw new ProxyValidationError('规则 scope 必须是 domain（全局默认出口请用设置接口）');
    }
    const targetKind = requireEgressKind(record['targetKind']);
    let targetId: string | null = null;
    if (targetKind !== 'direct') {
      const rawTarget = record['targetId'];
      if (typeof rawTarget !== 'string' || rawTarget.trim() === '') {
        throw new ProxyValidationError('node / pool 类型的规则必须指定 targetId');
      }
      targetId = rawTarget;
    }
    const pattern = record['pattern'];
    if (pattern !== undefined && typeof pattern !== 'string') {
      throw new ProxyValidationError('规则 pattern 必须是字符串');
    }
    const trimmedPattern = typeof pattern === 'string' ? pattern.trim() : '';
    if (scope === 'domain') {
      if (trimmedPattern === '') throw new ProxyValidationError('网站规则必须填写域名');
      if (trimmedPattern.length > MAX_PATTERN_CHARS) {
        throw new ProxyValidationError('规则域名过长');
      }
    }
    const position = record['position'];
    const parsedPosition =
      position === undefined
        ? index
        : typeof position === 'number' && Number.isInteger(position)
          ? position
          : index;
    return {
      // Every batch gets a brand-new server-generated id; an id supplied in the request body is
      // ignored so a caller can never collide with / overwrite an existing rule row (P1-4).
      id: randomUUID(),
      workspaceId,
      scope: scope as ProxyRuleScope,
      pattern: trimmedPattern,
      targetKind,
      targetId,
      humanizePacing: optionalBoolean(record['humanizePacing'], 'humanizePacing', false),
      trustCookieDomains: requireTrustCookieDomains(record['trustCookieDomains']),
      enabled: optionalBoolean(record['enabled'], 'enabled', true),
      position: parsedPosition,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
  }

  // ----- global settings helpers -------------------------------------------

  async function settingsRow(workspaceId: string) {
    const rows = await db
      .select()
      .from(browserAntibotSettings)
      .where(eq(browserAntibotSettings.workspaceId, workspaceId))
      .limit(1);
    return rows[0] ?? null;
  }

  function settingsView(workspaceId: string, row: Awaited<ReturnType<typeof settingsRow>>): ProxyGlobalSettingsView {
    const browserMaxConcurrency = row?.browserMaxConcurrency ?? null;
    const effectiveBrowserMaxConcurrency = browserMaxConcurrency ?? deploymentBrowserMaxConcurrency;
    if (row === null) {
      return {
        workspaceId,
        defaultEgress: { kind: 'direct' },
        headfulModeAck: defaultHeadfulModeAck,
        humanizeDefault: false,
        browserMaxConcurrency: null,
        effectiveBrowserMaxConcurrency,
        browserMaxConcurrencyMin: BROWSER_MAX_CONCURRENCY_MIN,
        browserMaxConcurrencyMax: BROWSER_MAX_CONCURRENCY_MAX,
        estimatedMemoryMbPerWindow: ESTIMATED_MEMORY_MB_PER_WINDOW,
        updatedAt: new Date().toISOString(),
      };
    }
    return {
      workspaceId,
      defaultEgress:
        row.defaultEgressKind === 'direct'
          ? { kind: 'direct' }
          : {
              kind: row.defaultEgressKind,
              ...(row.defaultEgressTargetId === null
                ? {}
                : { targetId: row.defaultEgressTargetId }),
            },
      headfulModeAck: row.headfulModeAck,
      humanizeDefault: row.humanizeDefault,
      browserMaxConcurrency,
      effectiveBrowserMaxConcurrency,
      browserMaxConcurrencyMin: BROWSER_MAX_CONCURRENCY_MIN,
      browserMaxConcurrencyMax: BROWSER_MAX_CONCURRENCY_MAX,
      estimatedMemoryMbPerWindow: ESTIMATED_MEMORY_MB_PER_WINDOW,
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  return {
    // ----- nodes ------------------------------------------------------------
    async listNodes(workspaceId: string): Promise<ProxyNodeView[]> {
      const rows = await db
        .select()
        .from(proxyNodes)
        .where(eq(proxyNodes.workspaceId, workspaceId))
        .orderBy(asc(proxyNodes.createdAt));
      return rows.map(toNodeView);
    },

    async getNode(workspaceId: string, nodeId: string): Promise<ProxyNodeView | null> {
      const row = await nodeRow(workspaceId, nodeId);
      return row === null ? null : toNodeView(row);
    },

    async createNode(_workspaceId: string, input: CreateNodeParams): Promise<ProxyNodeView> {
      const workspaceId = _workspaceId;
      const name = requireName(input.name, '代理名称');
      const protocol = requireProtocol(input.protocol);
      const host = requireHost(input.host);
      const port = requirePort(input.port);
      const remoteDns = optionalBoolean(input.remoteDns, 'remoteDns', false);
      const tags = requireTags(input.tags);
      const enabled = optionalBoolean(input.enabled, 'enabled', true);

      const resolved = await resolveVaultId(workspaceId, input.credential);
      const now = new Date();
      try {
        const rows = await db
          .insert(proxyNodes)
          .values({
            id: randomUUID(),
            workspaceId,
            name,
            protocol,
            host,
            port,
            vaultId: resolved.vaultId,
            remoteDns,
            tags,
            enabled,
            health: 'unknown',
            createdAt: now,
            updatedAt: now,
          })
          .returning();
        const row = rows[0];
        if (row === undefined) throw new Error('proxy node insert returned no row');
        return toNodeView(row);
      } catch (error) {
        if (resolved.written !== null) await credentialVault.remove(workspaceId, resolved.written).catch(() => {});
        if (isUniqueViolation(error)) throw new ProxyNodeNameConflictError(name);
        throw error;
      }
    },

    async updateNode(
      workspaceId: string,
      nodeId: string,
      input: UpdateNodeParams,
    ): Promise<NodeUpdateResult> {
      const existing = await nodeRow(workspaceId, nodeId);
      if (existing === null) throw new ProxyNotFoundError('代理节点');

      const values: {
        name?: string;
        protocol?: ProxyProtocol;
        host?: string;
        port?: number;
        vaultId?: string | null;
        remoteDns?: boolean;
        tags?: string[];
        enabled?: boolean;
        updatedAt: Date;
      } = { updatedAt: new Date() };

      if (input.name !== undefined) values.name = requireName(input.name, '代理名称');
      if (input.protocol !== undefined) values.protocol = requireProtocol(input.protocol);
      if (input.host !== undefined) values.host = requireHost(input.host);
      if (input.port !== undefined) values.port = requirePort(input.port);
      if (input.remoteDns !== undefined) values.remoteDns = optionalBoolean(input.remoteDns, 'remoteDns', existing.remoteDns);
      if (input.tags !== undefined) values.tags = requireTags(input.tags);
      if (input.enabled !== undefined) values.enabled = optionalBoolean(input.enabled, 'enabled', existing.enabled);

      let written: string | null = null;
      let stale: string | null = null;
      if (input.credential !== undefined && input.credential !== '') {
        const sanitized = sanitizeCredential(input.credential);
        if (sanitized === null) throw new ProxyValidationError('凭据格式无效');
        if (credentialHasContent(sanitized)) {
          written = await credentialVault.write(workspaceId, sanitized);
          values.vaultId = written;
          if (existing.vaultId !== null) stale = existing.vaultId;
        } else {
          values.vaultId = null;
          if (existing.vaultId !== null) stale = existing.vaultId;
        }
      }

      try {
        const rows = await db
          .update(proxyNodes)
          .set(values)
          .where(and(eq(proxyNodes.workspaceId, workspaceId), eq(proxyNodes.id, nodeId)))
          .returning();
        const row = rows[0];
        if (row === undefined) throw new ProxyNotFoundError('代理节点');
        if (stale !== null) await credentialVault.remove(workspaceId, stale).catch(() => {});
        // Cascade only on a true → false enable transition (or an explicit disable request).
        let warnings: string[] = [];
        if (existing.enabled && row.enabled === false) {
          warnings = await cascadeNodeReferences(workspaceId, nodeId);
        }
        return { node: toNodeView(row), warnings };
      } catch (error) {
        if (written !== null) await credentialVault.remove(workspaceId, written).catch(() => {});
        if (isUniqueViolation(error)) throw new ProxyNodeNameConflictError(String(values.name ?? existing.name));
        throw error;
      }
    },

    async deleteNode(workspaceId: string, nodeId: string): Promise<NodeDeleteResult> {
      const existing = await nodeRow(workspaceId, nodeId);
      if (existing === null) throw new ProxyNotFoundError('代理节点');
      const warnings = await cascadeNodeReferences(workspaceId, nodeId);
      await db
        .delete(proxyNodes)
        .where(and(eq(proxyNodes.workspaceId, workspaceId), eq(proxyNodes.id, nodeId)));
      if (existing.vaultId !== null) {
        await credentialVault.remove(workspaceId, existing.vaultId).catch(() => {});
      }
      return { warnings };
    },

    async testNode(
      workspaceId: string,
      nodeId: string,
      opts?: { probeUrl?: string },
    ): Promise<ProxyNodeTestOutcome> {
      const row = await nodeRow(workspaceId, nodeId);
      if (row === null) throw new ProxyNotFoundError('代理节点');
      const outcome = await runProbe(workspaceId, row, opts?.probeUrl);
      await recordProbe(workspaceId, nodeId, outcome).catch(() => {});
      return outcome;
    },

    // ----- pools ------------------------------------------------------------
    async listPools(workspaceId: string): Promise<ProxyPoolView[]> {
      const pools = await db
        .select()
        .from(proxyPools)
        .where(eq(proxyPools.workspaceId, workspaceId))
        .orderBy(asc(proxyPools.createdAt));
      if (pools.length === 0) return [];
      const members = await db
        .select()
        .from(proxyPoolNodes)
        .where(eq(proxyPoolNodes.workspaceId, workspaceId));
      return pools.map((pool) => toPoolView(pool, members));
    },

    async getPool(workspaceId: string, poolId: string): Promise<ProxyPoolView | null> {
      const row = await poolRow(workspaceId, poolId);
      if (row === null) return null;
      return toPoolView(row, await memberRows(workspaceId, poolId));
    },

    async createPool(workspaceId: string, input: CreatePoolParams): Promise<ProxyPoolView> {
      const name = requireName(input.name, '代理池名称');
      const mode = requirePoolMode(input.mode);
      const strategy = requireStrategy(input.strategy, 'rendezvous');
      const stickyWindowSec = requireStickyWindow(input.stickyWindowSec);
      const onNodeFailure = requireOnFailure(input.onNodeFailure, 'switch_with_trust_invalidation');
      const enabled = optionalBoolean(input.enabled, 'enabled', true);

      let templateNodeId: string | null = null;
      let sessionUsernameTemplate: string | null = null;
      let members: PoolMemberInput[] = [];
      if (mode === 'dynamic_template') {
        const rawTemplate = input.templateNodeId;
        if (typeof rawTemplate !== 'string' || rawTemplate.trim() === '') {
          throw new ProxyValidationError('动态模板池必须绑定 templateNodeId');
        }
        templateNodeId = rawTemplate;
        await assertNodesExist(workspaceId, [templateNodeId]);
        if (input.sessionUsernameTemplate !== undefined) {
          if (typeof input.sessionUsernameTemplate !== 'string') {
            throw new ProxyValidationError('会话用户名模板必须是字符串');
          }
          sessionUsernameTemplate = input.sessionUsernameTemplate;
        }
      } else {
        members = parseMembers(input.nodes);
        await assertNodesExist(workspaceId, members.map((member) => member.nodeId));
      }

      const now = new Date();
      const poolId = randomUUID();
      await db.insert(proxyPools).values({
        id: poolId,
        workspaceId,
        name,
        mode,
        templateNodeId,
        sessionUsernameTemplate,
        strategy,
        stickyWindowSec,
        onNodeFailure,
        enabled,
        createdAt: now,
        updatedAt: now,
      });
      await writeMembers(workspaceId, poolId, members);
      const row = await poolRow(workspaceId, poolId);
      if (row === null) throw new Error('proxy pool insert returned no row');
      return toPoolView(row, await memberRows(workspaceId, poolId));
    },

    async updatePool(
      workspaceId: string,
      poolId: string,
      input: UpdatePoolParams,
    ): Promise<ProxyPoolView> {
      const existing = await poolRow(workspaceId, poolId);
      if (existing === null) throw new ProxyNotFoundError('代理池');

      const values: {
        name?: string;
        mode?: ProxyPoolMode;
        templateNodeId?: string | null;
        sessionUsernameTemplate?: string | null;
        strategy?: ProxyPoolStrategy;
        stickyWindowSec?: number;
        onNodeFailure?: ProxyOnNodeFailure;
        enabled?: boolean;
        updatedAt: Date;
      } = { updatedAt: new Date() };
      const mode = input.mode === undefined ? existing.mode : requirePoolMode(input.mode);
      values.mode = mode;
      if (input.name !== undefined) values.name = requireName(input.name, '代理池名称');
      if (input.strategy !== undefined) values.strategy = requireStrategy(input.strategy, existing.strategy);
      if (input.stickyWindowSec !== undefined) values.stickyWindowSec = requireStickyWindow(input.stickyWindowSec);
      if (input.onNodeFailure !== undefined) {
        values.onNodeFailure = requireOnFailure(input.onNodeFailure, existing.onNodeFailure);
      }
      if (input.enabled !== undefined) values.enabled = optionalBoolean(input.enabled, 'enabled', existing.enabled);

      const switchingToDynamic = existing.mode !== 'dynamic_template';
      let members: PoolMemberInput[] | null = null;
      if (mode === 'dynamic_template') {
        const rawTemplate = input.templateNodeId ?? existing.templateNodeId;
        if (typeof rawTemplate !== 'string' || rawTemplate.trim() === '') {
          throw new ProxyValidationError('动态模板池必须绑定 templateNodeId');
        }
        // R7 P2-2: only validate the bound node exists when it actually changes
        // (`input.templateNodeId !== existing.templateNodeId`), the pool is newly switching to
        // dynamic_template, or it transitions disabled -> enabled. A full-form PATCH that
        // echoes the unchanged dangling templateNodeId while disabling/renaming must not 400.
        const changingTemplate =
          input.templateNodeId !== undefined && input.templateNodeId !== existing.templateNodeId;
        const enabling = existing.enabled === false && input.enabled === true;
        if (switchingToDynamic || changingTemplate || enabling) {
          await assertNodesExist(workspaceId, [rawTemplate]);
        }
        values.templateNodeId = rawTemplate;
        if (input.sessionUsernameTemplate !== undefined) {
          if (input.sessionUsernameTemplate !== null && typeof input.sessionUsernameTemplate !== 'string') {
            throw new ProxyValidationError('会话用户名模板必须是字符串');
          }
          values.sessionUsernameTemplate = input.sessionUsernameTemplate;
        }
        // P1-5: switching (or staying) on dynamic_template leaves no static members; clear any
        // leftover proxy_pool_nodes rows from a previous static_nodes configuration.
        members = [];
      } else {
        values.templateNodeId = null;
        values.sessionUsernameTemplate = null;
        if (input.nodes !== undefined) {
          members = parseMembers(input.nodes);
          // R9 P2: the UI promises an existing dangling static member is preserved unchanged on
          // save. Only validate members that are new or whose weight changed (matched by nodeId);
          // identical existing members may stay dangling.
          const previous =
            existing.mode === 'static_nodes' ? await memberRows(workspaceId, poolId) : [];
          const previousByNode = new Map(previous.map((row) => [row.nodeId, row]));
          const toValidate = members
            .filter((member) => {
              const before = previousByNode.get(member.nodeId);
              return before === undefined || before.weight !== member.weight;
            })
            .map((member) => member.nodeId);
          await assertNodesExist(workspaceId, toValidate);
        }
      }

      await db
        .update(proxyPools)
        .set(values)
        .where(and(eq(proxyPools.workspaceId, workspaceId), eq(proxyPools.id, poolId)));
      if (members !== null) {
        await db
          .delete(proxyPoolNodes)
          .where(
            and(eq(proxyPoolNodes.workspaceId, workspaceId), eq(proxyPoolNodes.poolId, poolId)),
          );
        await writeMembers(workspaceId, poolId, members);
      }
      const row = await poolRow(workspaceId, poolId);
      if (row === null) throw new ProxyNotFoundError('代理池');
      return toPoolView(row, await memberRows(workspaceId, poolId));
    },

    async deletePool(workspaceId: string, poolId: string): Promise<PoolDeleteResult> {
      const existing = await poolRow(workspaceId, poolId);
      if (existing === null) throw new ProxyNotFoundError('代理池');
      const warnings: string[] = [];
      // P1-5: never rewrite references to `direct`; report them so preflight blocks and the
      // operator re-points the egress explicitly.
      const rules = await db
        .select({ pattern: proxyRules.pattern, scope: proxyRules.scope })
        .from(proxyRules)
        .where(
          and(
            eq(proxyRules.workspaceId, workspaceId),
            eq(proxyRules.targetKind, 'pool'),
            eq(proxyRules.targetId, poolId),
          ),
        );
      for (const rule of rules) {
        warnings.push(
          rule.scope === 'global'
            ? '全局默认出口引用的代理池已删除，请重新指定出口'
            : `网站规则『${rule.pattern}』引用的代理池已删除，请重新指定出口`,
        );
      }
      const setting = await settingsRow(workspaceId);
      if (setting?.defaultEgressKind === 'pool' && setting.defaultEgressTargetId === poolId) {
        warnings.push('全局默认出口引用的代理池已删除，请重新指定出口');
      }
      await db
        .delete(proxyPoolNodes)
        .where(
          and(eq(proxyPoolNodes.workspaceId, workspaceId), eq(proxyPoolNodes.poolId, poolId)),
        );
      await db
        .delete(proxyPools)
        .where(and(eq(proxyPools.workspaceId, workspaceId), eq(proxyPools.id, poolId)));
      return { warnings };
    },

    async testPool(
      workspaceId: string,
      poolId: string,
      opts?: { probeUrl?: string },
    ): Promise<ProxyPoolTestOutcome> {
      const row = await poolRow(workspaceId, poolId);
      if (row === null) throw new ProxyNotFoundError('代理池');
      let nodeIds: string[];
      if (row.mode === 'dynamic_template') {
        nodeIds = row.templateNodeId === null ? [] : [row.templateNodeId];
      } else {
        nodeIds = (await memberRows(workspaceId, poolId))
          .sort((a, b) => a.position - b.position)
          .map((member) => member.nodeId);
      }
      const results: ProxyNodeTestOutcome[] = [];
      for (const nodeId of nodeIds) {
        try {
          results.push(await this.testNode(workspaceId, nodeId, opts));
        } catch {
          results.push({
            nodeId,
            ok: false,
            latencyMs: null,
            stage: 'error',
            message: '连通性测试失败',
            checkedAt: new Date().toISOString(),
          });
        }
      }
      const onlineNodes = results.filter((result) => result.ok).length;
      return {
        ok: results.length > 0 && onlineNodes === results.length,
        onlineNodes,
        totalNodes: results.length,
        results,
      };
    },

    // ----- rules ------------------------------------------------------------
    //
    // The table holds **site rules only**. A `scope='global'` row is legacy data from before the
    // single-source-of-truth convergence (the default egress moved to `browser_antibot_settings`),
    // so it is filtered out on read and rejected on write rather than silently honoured — two
    // storage places for one decision is exactly the double-write this contract removes.
    async listRules(workspaceId: string): Promise<ProxyRuleView[]> {
      const rows = await db
        .select()
        .from(proxyRules)
        .where(and(eq(proxyRules.workspaceId, workspaceId), eq(proxyRules.scope, 'domain')))
        .orderBy(asc(proxyRules.position));
      return rows.map(toRuleView);
    },

    async replaceRules(workspaceId: string, rawRules: unknown): Promise<ProxyRuleView[]> {
      if (!Array.isArray(rawRules)) throw new ProxyValidationError('rules 必须是数组');
      const parsed = rawRules.map((raw, index) => parseRule(workspaceId, raw, index));
      if (parsed.some((rule) => rule.scope === 'global')) {
        throw new ProxyValidationError('全局默认出口请用设置接口');
      }
      // P1-D: an already-existing rule whose target node/pool was deleted (a preserved dangling
      // reference) must remain savable; only newly-added / changed targets are validated. A rule
      // is recognised as the same one when its incoming id matches an existing row and the
      // target reference (kind + id) is unchanged. The id is used only for this comparison,
      // never trusted for storage (P1-4 still allocates fresh UUIDs for the new batch).
      // R7 P1-D: a preserved dangling rule must be submitted *identically* (same id, pattern,
      // scope and target kind/id), otherwise an old id could clone a dangling target onto an
      // arbitrary new domain. Incoming ids must also be unique: one old id cannot be consumed
      // by two rules (the second would be treated as new and revalidated / rejected).
      const rawIdAt = (raw: unknown): string | null => {
        if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
        const id = (raw as Record<string, unknown>)['id'];
        return typeof id === 'string' && id !== '' ? id : null;
      };
      const incomingIds = rawRules.map(rawIdAt);
      const seenIncomingIds = new Set<string>();
      for (const id of incomingIds) {
        if (id === null) continue;
        if (seenIncomingIds.has(id)) throw new ProxyValidationError(`规则 id 重复：${id}`);
        seenIncomingIds.add(id);
      }
      const oldRows = await db
        .select({
          id: proxyRules.id,
          pattern: proxyRules.pattern,
          scope: proxyRules.scope,
          targetKind: proxyRules.targetKind,
          targetId: proxyRules.targetId,
        })
        .from(proxyRules)
        .where(eq(proxyRules.workspaceId, workspaceId));
      const existingById = new Map(oldRows.map((row) => [row.id, row]));
      const consumedOldIds = new Set<string>();
      const preserved = parsed.map((rule, index) => {
        const rawId = incomingIds[index] ?? null;
        if (rawId === null || consumedOldIds.has(rawId)) return false;
        const previous = existingById.get(rawId);
        if (previous === undefined) return false;
        const identical =
          previous.pattern === rule.pattern &&
          previous.scope === rule.scope &&
          previous.targetKind === rule.targetKind &&
          (previous.targetId ?? null) === rule.targetId;
        if (!identical) return false;
        consumedOldIds.add(rawId);
        return true;
      });

      // Validate every NEW / changed node or pool target exists so a new rule never dangles.
      const nodeTargets = parsed
        .filter(
          (rule, index) =>
            !preserved[index] && rule.targetKind === 'node' && rule.targetId !== null,
        )
        .map((rule) => rule.targetId as string);
      const poolTargets = parsed
        .filter(
          (rule, index) =>
            !preserved[index] && rule.targetKind === 'pool' && rule.targetId !== null,
        )
        .map((rule) => rule.targetId as string);
      await assertNodesExist(workspaceId, nodeTargets);
      if (poolTargets.length > 0) {
        const poolRows = await db
          .select({ id: proxyPools.id })
          .from(proxyPools)
          .where(and(eq(proxyPools.workspaceId, workspaceId), inArray(proxyPools.id, poolTargets)));
        const found = new Set(poolRows.map((row) => row.id));
        for (const poolId of poolTargets) {
          if (!found.has(poolId)) throw new ProxyValidationError(`代理池不存在：${poolId}`);
        }
      }

      // P1-4: insert the new batch in ONE statement first, then delete the previous rows by their
      // captured ids. Because the new rows carry fresh UUIDs there is no key collision with the
      // old set, and if the insert fails the old rules are still intact (no delete-then-insert
      // window that can lose the table).
      const oldIds = oldRows.map((row) => row.id);
      if (parsed.length > 0) {
        await db.insert(proxyRules).values(parsed);
      }
      if (oldIds.length > 0) {
        await db
          .delete(proxyRules)
          .where(and(eq(proxyRules.workspaceId, workspaceId), inArray(proxyRules.id, oldIds)));
      }
      const rows = await db
        .select()
        .from(proxyRules)
        .where(and(eq(proxyRules.workspaceId, workspaceId), eq(proxyRules.scope, 'domain')))
        .orderBy(asc(proxyRules.position));
      return rows.map(toRuleView);
    },

    // ----- global settings --------------------------------------------------
    async getGlobalSettings(workspaceId: string): Promise<ProxyGlobalSettingsView> {
      const existing = await settingsRow(workspaceId);
      if (existing !== null) return settingsView(workspaceId, existing);
      // First read for a workspace seeds the row with the deployment's intended desktop mode
      // (Issue #57 UX R1 P1-3). A concurrent reader may win the insert; re-read either way.
      await db
        .insert(browserAntibotSettings)
        .values({
          workspaceId,
          defaultEgressKind: 'direct',
          defaultEgressTargetId: null,
          headfulModeAck: defaultHeadfulModeAck,
          humanizeDefault: false,
          browserMaxConcurrency: null,
          updatedAt: new Date(),
        })
        .onConflictDoNothing({ target: browserAntibotSettings.workspaceId });
      return settingsView(workspaceId, await settingsRow(workspaceId));
    },

    async putGlobalSettings(
      workspaceId: string,
      input: ProxyGlobalSettingsInput,
    ): Promise<ProxyGlobalSettingsView> {
      const requested = input.defaultEgress;
      const kind = requested === undefined ? 'direct' : requireEgressKind(requested.kind);
      let targetId: string | null = requested === undefined ? null : (requested.targetId ?? null);
      if (kind === 'direct') targetId = null;
      // P1-D: validate the target only when the default egress is explicitly being written.
      // A historical dangling default (node/pool already deleted) must not block unrelated
      // updates such as toggling `headfulModeAck` / `humanizeDefault`.
      if (requested !== undefined) {
        if (kind !== 'direct' && (targetId === null || targetId === '')) {
          throw new ProxyValidationError('node / pool 类型的默认出口必须指定 targetId');
        }
        if (kind === 'node') {
          const rows = await db
            .select({ id: proxyNodes.id })
            .from(proxyNodes)
            .where(
              and(eq(proxyNodes.workspaceId, workspaceId), eq(proxyNodes.id, targetId as string)),
            )
            .limit(1);
          if (rows[0] === undefined) {
            throw new ProxyValidationError('指定的默认出口代理节点不存在');
          }
        } else if (kind === 'pool') {
          const rows = await db
            .select({ id: proxyPools.id })
            .from(proxyPools)
            .where(
              and(eq(proxyPools.workspaceId, workspaceId), eq(proxyPools.id, targetId as string)),
            )
            .limit(1);
          if (rows[0] === undefined) {
            throw new ProxyValidationError('指定的默认出口代理池不存在');
          }
        }
      }
      const requestedHeadfulModeAck = input.headfulModeAck;
      const requestedHumanizeDefault = input.humanizeDefault;
      const requestedBrowserMaxConcurrency =
        input.browserMaxConcurrency === undefined
          ? undefined
          : input.browserMaxConcurrency === null
            ? null
            : requireBrowserMaxConcurrency(input.browserMaxConcurrency);
      const now = new Date();
      // Only explicitly supplied fields participate in the conflict update (Issue #158 P1-6):
      // two interleaved PUTs each omitting different fields must merge against the latest row,
      // not overwrite the other request's field with this request's stale read snapshot.
      const updateSet: Partial<typeof browserAntibotSettings.$inferInsert> = { updatedAt: now };
      if (requested !== undefined) {
        updateSet.defaultEgressKind = kind;
        updateSet.defaultEgressTargetId = targetId;
      }
      if (requestedHeadfulModeAck !== undefined) {
        updateSet.headfulModeAck = requestedHeadfulModeAck;
      }
      if (requestedHumanizeDefault !== undefined) {
        updateSet.humanizeDefault = requestedHumanizeDefault;
      }
      if (requestedBrowserMaxConcurrency !== undefined) {
        updateSet.browserMaxConcurrency = requestedBrowserMaxConcurrency;
      }
      await db
        .insert(browserAntibotSettings)
        .values({
          workspaceId,
          defaultEgressKind: requested === undefined ? 'direct' : kind,
          defaultEgressTargetId: requested === undefined ? null : targetId,
          headfulModeAck: requestedHeadfulModeAck ?? defaultHeadfulModeAck,
          humanizeDefault: requestedHumanizeDefault ?? false,
          browserMaxConcurrency: requestedBrowserMaxConcurrency ?? null,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: browserAntibotSettings.workspaceId,
          set: updateSet,
        });
      return this.getGlobalSettings(workspaceId);
    },

    // ----- device trust -----------------------------------------------------
    async listTrust(workspaceId: string): Promise<ProxyTrustState[]> {
      const rows = await db
        .select({
          profileKey: browserProfiles.profileKey,
          updatedAt: browserProfiles.updatedAt,
          expiresAt: browserProfiles.expiresAt,
        })
        .from(browserProfiles)
        .where(
          and(
            eq(browserProfiles.workspaceId, workspaceId),
            like(browserProfiles.profileKey, 'device.%'),
          ),
        )
        .orderBy(asc(browserProfiles.profileKey));
      return rows.map((row) => ({
        domain: row.profileKey.slice('device.'.length),
        updatedAt: row.updatedAt.toISOString(),
        expiresAt: iso(row.expiresAt),
      }));
    },

    async clearTrust(workspaceId: string, rawDomain: unknown): Promise<void> {
      if (typeof rawDomain !== 'string') throw new ProxyValidationError('网站域名必须是字符串');
      const trimmed = rawDomain.trim().toLowerCase();
      if (trimmed === '') throw new ProxyValidationError('网站域名不能为空');
      if (trimmed.length > MAX_PATTERN_CHARS) throw new ProxyValidationError('网站域名过长');
      if (!/^[a-z0-9.*-]+$/u.test(trimmed)) {
        throw new ProxyValidationError('网站域名包含非法字符');
      }
      const domain = registrableDomain(trimmed);
      if (domain === null) throw new ProxyValidationError(`无效的网站域名：${rawDomain}`);
      await db
        .delete(browserProfiles)
        .where(
          and(
            eq(browserProfiles.workspaceId, workspaceId),
            eq(browserProfiles.profileKey, `device.${domain}`),
          ),
        );
    },
  };
}
