import type {
  PreflightProxyInput,
  ProxyEgressRef,
  ProxyNodeView,
  ProxyPoolView,
  ProxyProtocol,
  ProxyProbeStage,
  ProxyRuleView,
} from '@secondloop/core';
import { ApiRequestError } from '@secondloop/ui-canvas';
import type { ProxyOverviewResponse, ProxyPoolTestResult, ProxyTrustView } from '../api.js';

/**
 * Pure helpers behind 设置中心 · 网络代理与反爬 (Issue #57 M4b).
 *
 * Everything a card, a row or the pre-run check needs to *say* about proxy state lives here as
 * a function over the frozen contracts, so the copy has one home and is unit-testable without
 * rendering: the protocol badge, the desensitised address, the four-state status column, the
 * probe failure wording, the domain normaliser, and the bridge to the pre-run check.
 */

/** One selectable protocol, in the order the product spec lists it. */
export interface ProtocolOption {
  value: ProxyProtocol;
  label: string;
  /** Needs an out-of-tree non-GPL tunnel core (VLESS / VMess / SS-2022 / Hysteria2). */
  sidecar: boolean;
}

/**
 * The ten protocols a node may speak: six work out of the box on Node's own socket/TLS stack,
 * four are handed to an operator-supplied tunnel core (never bundled — the no-GPL red line).
 */
export const PROTOCOL_OPTIONS: readonly ProtocolOption[] = [
  { value: 'http', label: 'HTTP', sidecar: false },
  { value: 'https', label: 'HTTPS', sidecar: false },
  { value: 'socks5', label: 'SOCKS5', sidecar: false },
  { value: 'socks5+tls', label: 'SOCKS5+TLS', sidecar: false },
  { value: 'trojan', label: 'Trojan', sidecar: false },
  { value: 'ss', label: 'Shadowsocks', sidecar: false },
  { value: 'vless', label: 'VLESS', sidecar: true },
  { value: 'vmess', label: 'VMess', sidecar: true },
  { value: 'ss2022', label: 'SS-2022', sidecar: true },
  { value: 'hysteria2', label: 'Hysteria2', sidecar: true },
];

/** The badge text a node with one of the sidecar protocols carries. */
export const SIDECAR_BADGE = '需外置隧道核心';

/** The transparency notice every remote-DNS node shows, on its card and in its form. */
export const REMOTE_DNS_NOTICE = '远端 DNS 代理，内网 IP 校验由代理侧承担';

/** The rule select's value for "no rule of its own": the workspace default applies. */
export const EGRESS_INHERIT = 'inherit';

/**
 * The stand-in label for a binding whose node / pool no longer exists.
 *
 * A `<select>` has no notion of "the stored value is not in the list": the browser silently
 * renders the first option instead, which reads as 「跟随全局默认」 / 「本机直连」 and misleads the
 * operator about where the traffic is routed. The dangling value therefore keeps its own
 * disabled option with this label, so the row says what is true until the operator re-picks.
 */
export const DANGLING_EGRESS_LABEL = '已删除的出口（请重新指定）';

/** The same stand-in for a pool's gateway / member node that no longer exists. */
export const DANGLING_NODE_LABEL = '已删除的代理（请重新指定）';

/** A node / pool reference whose target is gone. */
export interface DanglingEgress {
  kind: 'node' | 'pool';
  targetId: string;
}

/**
 * Whether a select value points at a node / pool that does not exist any more.
 *
 * `direct` / `inherit` / an empty id all resolve to `null` — those are real states, not dangling
 * bindings.
 */
export function danglingEgressFor(
  value: string,
  nodes: readonly ProxyNodeView[],
  pools: readonly ProxyPoolView[],
): DanglingEgress | null {
  if (value === EGRESS_INHERIT || value === 'direct') return null;
  const egress = parseEgressOption(value);
  if (egress.targetId === undefined) return null;
  const exists =
    egress.kind === 'node'
      ? nodes.some((node) => node.id === egress.targetId)
      : pools.some((pool) => pool.id === egress.targetId);
  if (exists) return null;
  return egress.kind === 'node'
    ? { kind: 'node', targetId: egress.targetId }
    : { kind: 'pool', targetId: egress.targetId };
}

const PROTOCOL_LABELS: Record<ProxyProtocol, string> = {
  http: 'HTTP',
  https: 'HTTPS',
  socks5: 'SOCKS5',
  'socks5+tls': 'SOCKS5+TLS',
  trojan: 'Trojan',
  ss: 'Shadowsocks',
  vless: 'VLESS',
  vmess: 'VMess',
  ss2022: 'SS-2022',
  hysteria2: 'Hysteria2',
};

export function protocolLabel(protocol: ProxyProtocol): string {
  return PROTOCOL_LABELS[protocol] ?? protocol;
}

/** True when this protocol is served by an operator-supplied tunnel core, not by Node. */
export function requiresTunnelCore(protocol: ProxyProtocol): boolean {
  return PROTOCOL_OPTIONS.find((option) => option.value === protocol)?.sidecar === true;
}

/**
 * The card's desensitised address.
 *
 * A node view carries no credential at all — only a 「已有凭据」 flag pointing at the vault — so
 * the address is `host:port` by construction: there is no password here to mask, which is the
 * whole point of the frozen contract.
 */
export function formatNodeAddress(node: Pick<ProxyNodeView, 'host' | 'port'>): string {
  return `${node.host}:${node.port}`;
}

/**
 * The probe facts a status cell needs.
 *
 * A node probe (`ProxyTestResult`) and a pool probe (`ProxyPoolTestResult`) both carry these
 * fields, so the status logic has one input type instead of two near-copies.
 */
export interface ProxyProbe {
  ok: boolean;
  latencyMs: number | null;
  stage?: ProxyProbeStage;
  message?: string;
}

/** One card's status cell: a tone for the colour and the exact words for the operator. */
export interface StatusPresentation {
  tone: 'ok' | 'fail' | 'off' | 'unknown';
  label: string;
  /** The full reason, shown as the status cell's `title` when the label is abbreviated. */
  detail?: string;
}

/**
 * The closed `stage` enum the M1 contract freezes, in the words the operator reads.
 *
 * The enum is `ok | dns | tcp_connect | tls | auth | proxy_handshake | probe_http | timeout |
 * error`; the backend's own word is never rendered, only this table, so a future stage cannot
 * leak an English token into the UI.
 */
const STAGE_LABELS: Record<ProxyProbeStage, string> = {
  ok: '探测通过',
  dns: 'DNS 解析失败',
  tcp_connect: '无法连接代理端口',
  tls: 'TLS 握手失败',
  auth: '代理认证失败',
  proxy_handshake: '代理握手被拒',
  probe_http: '代理探测请求失败',
  timeout: '连接超时',
  error: '探测失败',
};

/**
 * The operator-facing reason a probe failed.
 *
 * All nine `ProxyProbeStage` values carry their own sentence, so the operator reads which hop
 * failed (DNS / port / TLS / auth / tunnel handshake / the probe request itself / timeout)
 * rather than a blanket "failed" — and the server's raw stage word (or any future stage this
 * table does not know) never reaches the screen: it falls back to 「探测失败」. The probe's own
 * `message` is deliberately not rendered: it is a free-form server string, and this line is the
 * one place the copy is guaranteed to be a fixed Chinese sentence.
 */
export function describeTestFailure(stage: ProxyProbeStage | string | undefined): string {
  if (stage === undefined) return '探测失败';
  const mapped = (STAGE_LABELS as Record<string, string | undefined>)[stage];
  return mapped ?? '探测失败';
}

/** `46ms`, or an em dash when a probe never produced a number. */
export function formatLatency(latencyMs: number | null | undefined): string {
  if (latencyMs === null || latencyMs === undefined || !Number.isFinite(latencyMs)) return '—';
  return `${String(Math.max(1, Math.round(latencyMs)))}ms`;
}

/**
 * The status column of one node card.
 *
 * Three states stay strictly separate, which is the UX-review P2 item: 「已停用」 is a decision
 * the operator made, 「最近探测失败：连接超时」 is a fact about the network, and 「尚未测速」 is neither.
 * A failed probe of a *disabled* node still reads as disabled — the switch is the stronger
 * statement, and the failure detail rides in `detail` for the tooltip.
 */
export function nodeStatus(
  node: Pick<ProxyNodeView, 'enabled' | 'health' | 'lastCheckedAt'>,
  probe?: ProxyProbe,
): StatusPresentation {
  if (!node.enabled) {
    return { tone: 'off', label: '已停用', detail: '已停用：该节点不参与任何选路' };
  }
  if (probe !== undefined && probe.ok === false) {
    const reason = describeTestFailure(probe.stage);
    return { tone: 'fail', label: `最近探测失败：${reason}`, detail: reason };
  }
  if (probe !== undefined && probe.ok) {
    return {
      tone: 'ok',
      label: `正常 · ${formatLatency(probe.latencyMs)}`,
      detail: `最近一次测速正常，延迟 ${formatLatency(probe.latencyMs)}`,
    };
  }
  if (node.health === 'healthy') {
    return { tone: 'ok', label: '正常', detail: '最近一次健康探测正常' };
  }
  if (node.health === 'unhealthy') {
    return { tone: 'fail', label: '最近探测失败', detail: '最近一次健康探测失败，建议重新测速查看原因' };
  }
  return { tone: 'unknown', label: '尚未测速', detail: '该节点还没有健康探测记录' };
}

/** How many of a pool's members can serve right now, e.g. `3/3 在线`. */
export function poolOnlineRatio(
  pool: Pick<ProxyPoolView, 'mode' | 'templateNodeId' | 'nodes'>,
  nodes: readonly ProxyNodeView[],
): { online: number; total: number } {
  if (pool.mode === 'dynamic_template') {
    const gateway = nodes.find((node) => node.id === pool.templateNodeId);
    return { online: gateway !== undefined && isNodeAvailable(gateway) ? 1 : 0, total: 1 };
  }
  let online = 0;
  let total = 0;
  for (const member of pool.nodes) {
    const node = nodes.find((candidate) => candidate.id === member.nodeId);
    if (node === undefined) continue;
    total += 1;
    if (isNodeAvailable(node)) online += 1;
  }
  return { online, total };
}

/** `3/3 在线` — the card's mono line, also the empty-pool answer `0/0 在线`. */
export function formatPoolOnline(ratio: { online: number; total: number }): string {
  return `${String(ratio.online)}/${String(ratio.total)} 在线`;
}

/**
 * Turn a pool sweep into the one status line its card shows.
 *
 * The sweep answers per member, which is what the card needs to choose between「正常」 and a
 * concrete failure: a successful sweep reports the best member's latency, a failed one reports
 * the first failing member's stage so the operator reads 「最近探测失败：超时」 rather than a
 * blanket "failed".
 */
export function poolProbeStatus(result: ProxyPoolTestResult): ProxyProbe {
  if (result.ok) {
    const latencies = result.results
      .filter((member) => member.ok && member.latencyMs !== null)
      .map((member) => member.latencyMs as number);
    return {
      ok: true,
      latencyMs: latencies.length === 0 ? null : Math.min(...latencies),
      stage: 'ok',
    };
  }
  const failed = result.results.find((member) => !member.ok);
  return {
    ok: false,
    latencyMs: null,
    stage: failed?.stage ?? 'error',
    ...(failed?.message === undefined ? {} : { message: failed.message }),
  };
}

/** The scheduling story a pool card tells, in the design's short label. */
export function poolModeLabel(
  pool: Pick<ProxyPoolView, 'mode' | 'strategy'>,
): string {
  if (pool.mode === 'dynamic_template') return '动态粘性网关';
  return pool.strategy === 'round_robin' ? '轮询调度' : '同站粘性出口';
}

/** A node can serve a connection only when it is on and has not been probed as unhealthy. */
export function isNodeAvailable(node: Pick<ProxyNodeView, 'enabled' | 'health'>): boolean {
  return node.enabled && node.health !== 'unhealthy';
}

/**
 * Whether a pool can serve a connection right now.
 *
 * An empty static pool is unavailable: it has no member to dial, and treating that as available
 * would let a run start and then fail closed at the first request instead of before it.
 */
export function isPoolAvailable(
  pool: Pick<ProxyPoolView, 'enabled' | 'mode' | 'templateNodeId' | 'nodes'>,
  nodes: readonly ProxyNodeView[],
): boolean {
  if (!pool.enabled) return false;
  const { online } = poolOnlineRatio(pool, nodes);
  return online > 0;
}

/** Availability of one egress reference, as both the select and the pre-run check judge it. */
export function egressAvailable(
  egress: ProxyEgressRef,
  overview: Pick<ProxyOverviewResponse, 'nodes' | 'pools'>,
): boolean {
  if (egress.kind === 'direct' || egress.targetId === undefined) return true;
  if (egress.kind === 'node') {
    const node = overview.nodes.find((candidate) => candidate.id === egress.targetId);
    return node !== undefined && isNodeAvailable(node);
  }
  const pool = overview.pools.find((candidate) => candidate.id === egress.targetId);
  return pool !== undefined && isPoolAvailable(pool, overview.nodes);
}

/** Encode an egress as a `<select>` value: `direct`, `node:<id>`, `pool:<id>`. */
export function egressOptionValue(egress: ProxyEgressRef): string {
  if (egress.kind === 'direct' || egress.targetId === undefined) return 'direct';
  return `${egress.kind}:${egress.targetId}`;
}

/** Decode a `<select>` value written by {@link egressOptionValue}; unknown values read direct. */
export function parseEgressOption(value: string): ProxyEgressRef {
  const separator = value.indexOf(':');
  if (separator < 0) return { kind: 'direct' };
  const kind = value.slice(0, separator);
  const targetId = value.slice(separator + 1);
  if (targetId === '' || (kind !== 'node' && kind !== 'pool')) return { kind: 'direct' };
  return { kind, targetId };
}

/** The name the global select and a rule row show for a resolved egress. */
export function egressLabel(
  egress: ProxyEgressRef,
  overview: Pick<ProxyOverviewResponse, 'nodes' | 'pools'>,
): string {
  if (egress.kind === 'direct' || egress.targetId === undefined) return '本机直连（不使用代理）';
  const pool = overview.pools.find((candidate) => candidate.id === egress.targetId);
  if (pool !== undefined) return pool.name;
  const node = overview.nodes.find((candidate) => candidate.id === egress.targetId);
  if (node !== undefined) return node.name;
  return '已删除的出口（请重新指定）';
}

/** The rule's own egress as a select value; a disabled rule means "follow the global default". */
export function ruleEgressOption(rule: Pick<ProxyRuleView, 'enabled' | 'targetKind' | 'targetId'>): string {
  if (!rule.enabled) return EGRESS_INHERIT;
  return egressOptionValue({
    kind: rule.targetKind,
    ...(rule.targetId === null ? {} : { targetId: rule.targetId }),
  });
}

// ---------------------------------------------------------------------------
// Domain validation
// ---------------------------------------------------------------------------

const MAX_DOMAIN_LENGTH = 253;
const DOMAIN_LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/u;

export type SiteDomainResult =
  | { ok: true; domain: string }
  | { ok: false; message: string };

/**
 * Normalise the domain the operator typed for a site rule.
 *
 * Pasting `https://www.douyin.com/some/path` is the common case, so the scheme, `www.` and any
 * path/query/fragment are stripped rather than rejected; what remains must be lower case, carry
 * at least one dot, and fit the DNS length limit. A `*.` prefix is kept — the frozen
 * `selectEgress` understands it, and it is how an operator says "every sub-domain".
 */
export function normalizeSiteDomain(input: string): SiteDomainResult {
  let value = input.trim().toLowerCase();
  if (value === '') return { ok: false, message: '请填写站点域名，例如 douyin.com' };
  value = value.replace(/^[a-z][a-z0-9+.-]*:\/\//u, '');
  value = value.split(/[/?#]/u)[0] ?? '';
  value = value.replace(/\.$/u, '');
  if (value.startsWith('www.')) value = value.slice(4);
  if (value === '') return { ok: false, message: '请填写站点域名，例如 douyin.com' };
  const wildcard = value.startsWith('*.');
  const bare = wildcard ? value.slice(2) : value;
  if (!bare.includes('.')) {
    return { ok: false, message: '站点域名需包含点号，例如 douyin.com' };
  }
  if (value.length > MAX_DOMAIN_LENGTH) {
    return { ok: false, message: `站点域名长度不能超过 ${String(MAX_DOMAIN_LENGTH)} 个字符` };
  }
  const labels = bare.split('.');
  if (!labels.every((label) => DOMAIN_LABEL.test(label))) {
    return { ok: false, message: '站点域名格式不正确，只能包含字母、数字、连字符与点号' };
  }
  return { ok: true, domain: value };
}

// ---------------------------------------------------------------------------
// Trust state
// ---------------------------------------------------------------------------

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/** `2 小时前` / `昨天 14:20` / `3 天前` — the phrasing the design uses for 「更新于」. */
export function relativeTrustTime(iso: string, now: number = Date.now()): string {
  const atMs = Date.parse(iso);
  if (Number.isNaN(atMs)) return iso;
  const diffMs = Math.max(0, now - atMs);
  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${String(minutes)} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${String(hours)} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${String(days)} 天前`;
  const at = new Date(atMs);
  return `${String(at.getFullYear())}-${pad2(at.getMonth() + 1)}-${pad2(at.getDate())}`;
}

export interface TrustPresentation {
  tone: 'active' | 'stale' | 'none';
  label: string;
}

/**
 * The 「设备信任态」 cell of one rule row.
 *
 * Three states, matching the spec: recorded and fresh, recorded but expired (the node-switch
 * invalidation path marks it stale), and never recorded at all.
 */
export function trustPresentation(
  trust: ProxyTrustView | undefined,
  now: number = Date.now(),
): TrustPresentation {
  if (trust === undefined) {
    return { tone: 'none', label: '未记录信任态' };
  }
  if (trust.expiresAt !== null && Date.parse(trust.expiresAt) <= now) {
    return { tone: 'stale', label: '信任态已过期，建议重新验证一次' };
  }
  return { tone: 'active', label: `已记住信任态 · ${relativeTrustTime(trust.updatedAt, now)}更新` };
}

// ---------------------------------------------------------------------------
// Error copy
// ---------------------------------------------------------------------------

/**
 * A gentle, actionable sentence for any proxy-route failure.
 *
 * Never echoes a credential: the routes are built so their bodies cannot carry one, and this
 * mapper only ever returns a status-based sentence or the server's own operator-facing message.
 */
export function describeProxyError(error: unknown): string {
  if (error instanceof ApiRequestError) {
    if (error.status === 404) {
      return '代理配置不存在或当前控制面尚未启用代理设置，请刷新后重试';
    }
    if (error.status === 409) {
      return '该代理已被其他操作修改，请刷新后重试';
    }
    if (error.status === 400 || error.status === 422) {
      if (error.message.includes('browserMaxConcurrency')) {
        return '浏览器同时运行上限需要是 1–8 之间的整数；留空或点击「使用部署默认」可跟随部署默认';
      }
      return error.message === '' ? '提交的代理配置不合法，请检查后重试' : error.message;
    }
    if (error.status === 401 || error.status === 403) {
      return '当前身份无权修改代理设置，请确认登录后重试';
    }
    if (error.status === 429) {
      return '操作过于频繁，请稍后重试';
    }
    if (error.status >= 500) {
      return '服务暂时不可用，请稍后重试';
    }
    return error.message === '' ? '操作失败，请重试' : error.message;
  }
  if (error instanceof TypeError) {
    // `fetch` rejects with a TypeError when the control plane is unreachable.
    return '无法连接控制面，请确认服务正在运行后重试';
  }
  if (error instanceof Error && error.message !== '') return error.message;
  return '操作失败，请重试';
}

// ---------------------------------------------------------------------------
// Bridge to the pre-run check (Issue #57 §5 运行前预检衔接)
// ---------------------------------------------------------------------------

/** The egress reference a rule row points at. */
function ruleEgressRef(rule: ProxyRuleView): ProxyEgressRef {
  return {
    kind: rule.targetKind,
    ...(rule.targetId === null ? {} : { targetId: rule.targetId }),
  };
}

/**
 * Whether an egress resolves DNS at the remote proxy.
 *
 * A node answers for itself. A pool answers "yes" when any of its members is a remote-DNS node:
 * the pre-run check only has one workspace-wide flag, so erring toward the transparency hint is
 * the safe direction — it is a suggestion, never a block, and the operator asked to be told when
 * a third-party proxy may do the resolving.
 */
function egressUsesRemoteDns(
  egress: ProxyEgressRef,
  overview: ProxyOverviewResponse,
): boolean {
  if (egress.targetId === undefined) return false;
  if (egress.kind === 'node') {
    return overview.nodes.find((node) => node.id === egress.targetId)?.remoteDns === true;
  }
  if (egress.kind !== 'pool') return false;
  const pool = overview.pools.find((candidate) => candidate.id === egress.targetId);
  if (pool === undefined) return false;
  const memberIds =
    pool.mode === 'dynamic_template'
      ? pool.templateNodeId === undefined
        ? []
        : [pool.templateNodeId]
      : pool.nodes.map((member) => member.nodeId);
  return memberIds.some(
    (nodeId) => overview.nodes.find((node) => node.id === nodeId)?.remoteDns === true,
  );
}

/**
 * Turn the settings section's read into the pre-run check's proxy input.
 *
 * The check reasons about *availability per site*, so each enabled site rule is resolved here
 * through the same helpers the cards use. Two details matter:
 *
 * 1. **`rule.pattern` is passed verbatim** — `*.douyin.com` keeps its wildcard, because the
 *    check matches with the same `matchesProxyDomainPattern` the routing engine uses; stripping
 *    the prefix here would silently change which hosts the rule covers.
 * 2. **`remoteDns` rides along** — the check can then print the same 「远端 DNS 代理，内网 IP
 *    校验由代理侧承担」 line the node card carries, instead of letting a remote-DNS egress pass
 *    without the transparency note.
 */
export function toPreflightProxyInput(overview: ProxyOverviewResponse): PreflightProxyInput {
  const enabledDomainRules = overview.rules.filter(
    (rule) => rule.scope === 'domain' && rule.enabled,
  );
  const siteRules = enabledDomainRules.map((rule) => ({
    domain: rule.pattern,
    egressKind: rule.targetKind,
    available: egressAvailable(ruleEgressRef(rule), overview),
  }));
  const defaultEgress = overview.settings.defaultEgress;
  const remoteDns =
    egressUsesRemoteDns(defaultEgress, overview) ||
    enabledDomainRules.some((rule) => egressUsesRemoteDns(ruleEgressRef(rule), overview));
  return {
    defaultEgress: {
      kind: defaultEgress.kind,
      available: egressAvailable(defaultEgress, overview),
    },
    siteRules,
    ...(remoteDns ? { remoteDns: true } : {}),
  };
}
