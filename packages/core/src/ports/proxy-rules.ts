/**
 * Pure proxy selection / stickiness / URL-parsing helpers (Issue #57 M1).
 *
 * Everything here is a pure function over Web-standard globals, so `packages/core` stays
 * runnable on workerd: no sockets, no `node:crypto`, no database. The one dependency is the
 * in-repo pure-TS SHA-256 used for Rendezvous (HRW) hashing. HMAC key derivation is NOT here —
 * it belongs to the adapter behind {@link StickyKeyDeriver}.
 */
import { normalizeHostname } from '../contracts/browser.js';
import { registrableDomain } from '../contracts/site-domain.js';
import { sha256Hex } from '../crypto/sha256.js';
import type {
  ParsedProxyUrl,
  ProxyEgressKind,
  ProxyEgressRef,
  ProxyProtocol,
  ProxyRuleView,
  ProxyUrlParseResult,
  StickyKeyDeriver,
  StickyKeyMaterialParams,
} from './proxy.js';

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/u;

function assertStickyPart(field: string, value: string): void {
  if (value === '') throw new Error(`stickyKeyMaterial: ${field} must not be empty`);
  if (value.includes('|')) throw new Error(`stickyKeyMaterial: ${field} must not contain "|"`);
  if (CONTROL_CHARS.test(value)) {
    throw new Error(`stickyKeyMaterial: ${field} must not contain control characters`);
  }
}

/**
 * The exact pre-image the adapter HMACs into a sticky key.
 *
 * `stickyKey = HMAC-SHA256(deriveSecret(root, 'proxy-sticky'), <this string>)`. Core keeps the
 * assembly (so the byte order is frozen and testable) and the adapter keeps the key. `windowId`
 * is `floor(now / windowMs)` upstream; it is joined verbatim so a `bigint` window never loses
 * precision.
 *
 * Every string part is validated: an empty part, a part containing the `|` delimiter, or one
 * containing control characters is rejected, because otherwise `("a","b|c")` and `("a|b","c")`
 * would hash to the same pre-image. `windowId` must be a non-negative safe integer or a bigint.
 */
export function stickyKeyMaterial(params: StickyKeyMaterialParams): string {
  assertStickyPart('workspaceId', params.workspaceId);
  assertStickyPart('subjectKey', params.subjectKey);
  assertStickyPart('poolId', params.poolId);
  if (typeof params.windowId === 'bigint') {
    if (params.windowId < 0n) throw new Error('stickyKeyMaterial: windowId must be >= 0');
  } else if (!Number.isSafeInteger(params.windowId) || params.windowId < 0) {
    throw new Error(
      'stickyKeyMaterial: windowId must be a non-negative safe integer or a bigint',
    );
  }
  return [params.workspaceId, params.subjectKey, params.poolId, String(params.windowId)].join('|');
}

/**
 * Combine the frozen pre-image with the server-side HMAC deriver (Spec §4 / §7 naming).
 *
 * This is the composition the relay/adapter uses: `stickyKeyFor(deriver, params)` ==
 * `deriver.derive(stickyKeyMaterial(params))`. It stays in core (async, no Node builtin) so the
 * naming is frozen while the actual HMAC (and its root key) live only in the adapter.
 */
export async function stickyKeyFor(
  deriver: StickyKeyDeriver,
  params: StickyKeyMaterialParams,
): Promise<string> {
  return deriver.derive(stickyKeyMaterial(params));
}

/**
 * Weighted-free Rendezvous (highest-random-weight) node pick.
 *
 * Deterministic and idempotent: the same `key` over the same `nodeIds` always returns the same
 * id. Its defining property is minimal disruption — removing one node only re-maps the keys
 * that had selected it, so an eviction re-distributes at most `1/N` of sessions instead of
 * reshuffling the pool. The final `id < best` tie-break makes the result independent of input
 * order even in the (astronomically unlikely) event of a hash collision. Returns `null` for an
 * empty list.
 */
export function rendezvousPick(nodeIds: readonly string[], key: string): string | null {
  let best: string | null = null;
  let bestScore = '';
  for (const id of nodeIds) {
    const score = sha256Hex(`${key}\u0000${id}`);
    if (best === null || score > bestScore || (score === bestScore && id < best)) {
      best = id;
      bestScore = score;
    }
  }
  return best;
}

/**
 * Substitute `{session}` in a dynamic-pool username template.
 *
 * `user-session-{session}` + `abc123` -> `user-session-abc123`. Split/join (not a regex) so a
 * session value containing regex metacharacters is inserted literally. A template without the
 * placeholder is returned unchanged.
 */
export function formatSessionTemplate(template: string, session: string): string {
  return template.split('{session}').join(session);
}

// ---------------------------------------------------------------------------
// The single domain-pattern matcher (shared by selectEgress and the pre-run check)
// ---------------------------------------------------------------------------

/**
 * Match a site rule's `pattern` against a target host / registrable domain.
 *
 * This is the **only** domain matcher in the proxy contract: `selectEgress` and the pre-run
 * `proxyFindings` both call it, so there is never a second, divergent rule engine. Both sides
 * are passed through the repository's canonical `normalizeHostname`, which lowercases, strips a
 * trailing root dot, brackets and any `:port`, so `DOUYIN.COM.`, `douyin.com:443` and
 * `douyin.com` all agree. The target's registrable domain is also considered, so a bare rule
 * matches `www.douyin.com` even when only a full host is supplied.
 *
 * Semantics: a bare pattern (`douyin.com`) matches the apex and any subdomain; a wildcard
 * pattern (`*.douyin.com`) matches subdomains only, never the apex. A `domain`-scope rule may
 * **not** use `*` (that would silently hijack the workspace global default), so `*` and empty
 * patterns never match.
 */
export function matchesProxyDomainPattern(pattern: string, hostOrDomain: string): boolean {
  const target = normalizeHostname(hostOrDomain);
  if (target === '') return false;
  const rawPattern = pattern.trim().toLowerCase();
  if (rawPattern === '' || rawPattern === '*') return false;
  const pat = normalizeHostname(rawPattern);
  if (pat === '') return false;

  const candidates = new Set<string>([target]);
  const registrable = registrableDomain(target);
  if (registrable !== null) candidates.add(registrable);

  if (pat.startsWith('*.')) {
    const suffix = pat.slice(2);
    if (suffix === '') return false;
    for (const candidate of candidates) {
      if (candidate.endsWith(`.${suffix}`)) return true;
    }
    return false;
  }
  for (const candidate of candidates) {
    if (candidate === pat || candidate.endsWith(`.${pat}`)) return true;
  }
  return false;
}

/** Why {@link selectEgress} produced a decision, so a caller never has to infer it from nulls. */
export type ProxyEgressSource =
  | 'domain_rule'
  | 'global_default'
  | 'global_rule'
  | 'fallback_direct';

/** A rule's decision for one request, plus its provenance and the deciding rule id. */
export interface ProxyEgressSelection {
  kind: ProxyEgressKind;
  targetId?: string;
  /** The id of the decisive `domain`/`global` rule, or `null` for a settings default / direct. */
  ruleId: string | null;
  /** Where the decision came from — the unambiguous discriminator (do not infer from ruleId). */
  source: ProxyEgressSource;
}

/** Context for {@link selectEgress}. `domain` is a registrable domain or bare hostname. */
export interface SelectEgressContext {
  domain: string;
}

/** Input for {@link selectEgress}: the site rules plus the workspace global default. */
export interface SelectEgressInput {
  rules: readonly ProxyRuleView[];
  /**
   * The workspace-wide default egress from `ProxyGlobalSettingsView`. When absent, an enabled
   * `global`-scope rule stands in as the default; when neither exists, `direct` is used.
   */
  defaultEgress?: ProxyEgressRef;
}

function byPosition(a: ProxyRuleView, b: ProxyRuleView): number {
  return a.position - b.position || a.id.localeCompare(b.id);
}

/**
 * Resolve the egress for one site, with one frozen precedence shared by the settings UI and the
 * pre-run check (so there is never a second, divergent rule engine):
 *
 *   1. the first enabled `domain` rule (lowest `position`, ties by id) whose pattern matches;
 *   2. otherwise the workspace global default (`defaultEgress`, else an enabled `global` rule);
 *   3. otherwise `direct`.
 *
 * A disabled rule is invisible. A non-`direct` decision without a `targetId` is a malformed
 * rule and throws (never silently falls back to `direct`, which would leak the real egress IP).
 */
export function selectEgress(
  input: SelectEgressInput,
  ctx: SelectEgressContext,
): ProxyEgressSelection {
  const enabled = input.rules.filter((rule) => rule.enabled !== false);

  const domainMatch = enabled
    .filter((rule) => rule.scope === 'domain')
    .sort(byPosition)
    .find((rule) => matchesProxyDomainPattern(rule.pattern, ctx.domain));
  if (domainMatch !== undefined) {
    return selectionFromRule(domainMatch, 'domain_rule');
  }

  if (input.defaultEgress !== undefined) {
    return selectionFromEgress(input.defaultEgress);
  }

  const globalRule = enabled.filter((rule) => rule.scope === 'global').sort(byPosition)[0];
  if (globalRule !== undefined) {
    return selectionFromRule(globalRule, 'global_rule');
  }

  return { kind: 'direct', ruleId: null, source: 'fallback_direct' };
}

function selectionFromEgress(egress: ProxyEgressRef): ProxyEgressSelection {
  if (egress.kind === 'direct') {
    return { kind: 'direct', ruleId: null, source: 'global_default' };
  }
  if (egress.targetId === undefined || egress.targetId === '') {
    throw new Error('selectEgress: defaultEgress has a non-direct kind but no targetId');
  }
  return { kind: egress.kind, targetId: egress.targetId, ruleId: null, source: 'global_default' };
}

function selectionFromRule(
  rule: ProxyRuleView,
  source: 'domain_rule' | 'global_rule',
): ProxyEgressSelection {
  if (rule.targetKind === 'direct') {
    return { kind: 'direct', ruleId: rule.id, source };
  }
  if (rule.targetId === null || rule.targetId === '') {
    throw new Error(
      `selectEgress: rule ${rule.id} targets ${rule.targetKind} but has no targetId`,
    );
  }
  return { kind: rule.targetKind, targetId: rule.targetId, ruleId: rule.id, source };
}

// ---------------------------------------------------------------------------
// Pasted-link / host:port parsing
// ---------------------------------------------------------------------------

const SCHEME_ALIASES: Record<string, ProxyProtocol> = {
  http: 'http',
  https: 'https',
  socks5: 'socks5',
  socks5h: 'socks5',
  'socks5+tls': 'socks5+tls',
  trojan: 'trojan',
  ss: 'ss',
  vless: 'vless',
  vmess: 'vmess',
  ss2022: 'ss2022',
  hysteria2: 'hysteria2',
  hy2: 'hysteria2',
};

function fail(
  code: Extract<ProxyUrlParseResult, { ok: false }>['code'],
  message: string,
): Extract<ProxyUrlParseResult, { ok: false }> {
  return { ok: false, code, message };
}

function authorityErrorMessage(
  code: 'missing_host' | 'missing_port' | 'invalid_port',
): string {
  if (code === 'missing_port') return '代理链接缺少端口';
  if (code === 'invalid_port') return '代理端口无效';
  return '代理链接缺少有效的「主机:端口」';
}

function decodeBase64Utf8(input: string): string | null {
  try {
    let value = input.replace(/-/g, '+').replace(/_/g, '/');
    while (value.length % 4 !== 0) value += '=';
    if (typeof atob !== 'function') return null;
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
}

function parsePort(raw: string): { ok: true; value: number } | { ok: false } {
  if (raw === '') return { ok: false };
  if (!/^\d{1,5}$/u.test(raw)) return { ok: false };
  const value = Number(raw);
  if (value < 1 || value > 65535) return { ok: false };
  return { ok: true, value };
}

type AuthorityResult =
  | { ok: true; host: string; port: number; userinfo: string | null }
  | { ok: false; code: 'missing_host' | 'missing_port' | 'invalid_port' };

/** Split `[userinfo@]host:port[/…]` without touching the userinfo's internal structure. */
function parseAuthority(authority: string): AuthorityResult {
  let userinfo: string | null = null;
  let hostPort = authority;
  const at = authority.lastIndexOf('@');
  if (at >= 0) {
    userinfo = authority.slice(0, at);
    hostPort = authority.slice(at + 1);
  }
  const slash = hostPort.search(/[/?]/u);
  if (slash >= 0) hostPort = hostPort.slice(0, slash);
  if (hostPort === '') return { ok: false, code: 'missing_host' };
  if (hostPort.startsWith('[')) {
    const end = hostPort.indexOf(']');
    if (end < 0) return { ok: false, code: 'missing_host' };
    const host = hostPort.slice(0, end + 1);
    const after = hostPort.slice(end + 1);
    if (!after.startsWith(':')) return { ok: false, code: 'missing_port' };
    const port = parsePort(after.slice(1));
    if (!port.ok) return { ok: false, code: 'invalid_port' };
    return { ok: true, host, port: port.value, userinfo };
  }
  const colon = hostPort.lastIndexOf(':');
  if (colon < 0) return { ok: false, code: 'missing_port' };
  const host = hostPort.slice(0, colon);
  if (host === '') return { ok: false, code: 'missing_host' };
  const port = parsePort(hostPort.slice(colon + 1));
  if (!port.ok) return { ok: false, code: 'invalid_port' };
  return { ok: true, host, port: port.value, userinfo };
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Map one protocol's userinfo onto credential fields, **never** routing a secret into the
 * non-sensitive `username` display field.
 *
 * - `trojan`: the whole userinfo is the passphrase (may itself contain `:`) → `password`;
 * - `vless`: the userinfo is the UUID → `extra.uuid`;
 * - `hysteria2`: `password`, or `username:password` when it contains a colon;
 * - everything else (http/https/socks5/socks5+tls): `username:password` / bare `username`.
 *
 * `ss`/`ss2022` are handled separately in `parseShadowsocks`; `vmess` in `parseVmess`.
 */
function credentialsForProtocol(
  protocol: ProxyProtocol,
  userinfo: string | null,
): { fields: Partial<ParsedProxyUrl>; extra: Record<string, string> } {
  if (userinfo === null) return { fields: {}, extra: {} };
  const decoded = safeDecode(userinfo);
  if (protocol === 'trojan') {
    return { fields: decoded === '' ? {} : { password: decoded }, extra: {} };
  }
  if (protocol === 'vless') {
    return { fields: {}, extra: decoded === '' ? {} : { uuid: decoded } };
  }
  if (protocol === 'hysteria2') {
    const colon = userinfo.indexOf(':');
    if (colon < 0) return { fields: decoded === '' ? {} : { password: decoded }, extra: {} };
    return {
      fields: {
        username: safeDecode(userinfo.slice(0, colon)),
        password: safeDecode(userinfo.slice(colon + 1)),
      },
      extra: {},
    };
  }
  const colon = userinfo.indexOf(':');
  if (colon < 0) return { fields: decoded === '' ? {} : { username: decoded }, extra: {} };
  return {
    fields: {
      username: safeDecode(userinfo.slice(0, colon)),
      password: safeDecode(userinfo.slice(colon + 1)),
    },
    extra: {},
  };
}

function parseQuery(query: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of query.split('&')) {
    if (pair === '') continue;
    const eq = pair.indexOf('=');
    const key = eq < 0 ? pair : pair.slice(0, eq);
    const value = eq < 0 ? '' : pair.slice(eq + 1);
    out[safeDecode(key)] = safeDecode(value);
  }
  return out;
}

function parseVmess(body: string, fallbackName?: string): ProxyUrlParseResult {
  // `vmess://` carries a base64 JSON payload, not an authority.
  const decoded = decodeBase64Utf8(safeDecode(body));
  if (decoded === null) return fail('malformed', '无法解析 vmess 链接内容');
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoded);
  } catch {
    return fail('malformed', '无法解析 vmess 链接内容');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return fail('malformed', '无法解析 vmess 链接内容');
  }
  const json = parsed as Record<string, unknown>;

  const host = typeof json.add === 'string' ? json.add.trim() : '';
  if (host === '') return fail('missing_host', '代理地址缺少主机');

  // Accept only a JSON number or a numeric string; reject `true`/`{}`/`[]` and out-of-range.
  let portNumber: number;
  if (typeof json.port === 'number') {
    if (!Number.isInteger(json.port) || json.port < 1 || json.port > 65535) {
      return fail('invalid_port', '代理端口无效');
    }
    portNumber = json.port;
  } else if (typeof json.port === 'string') {
    const port = parsePort(json.port.trim());
    if (!port.ok) return fail('invalid_port', '代理端口无效');
    portNumber = port.value;
  } else {
    return fail('invalid_port', '代理端口无效');
  }

  const extra: Record<string, string> = {};
  for (const key of ['id', 'aid', 'scy', 'net', 'tls', 'sni', 'host', 'path'] as const) {
    const value = json[key];
    if (typeof value === 'string' || typeof value === 'number') extra[key] = String(value);
  }
  const displayName =
    typeof json.ps === 'string' && json.ps !== '' ? json.ps : fallbackName;
  return {
    ok: true,
    value: withExtra({ protocol: 'vmess', host, port: portNumber }, extra, displayName),
  };
}

function withExtra(
  base: Pick<ParsedProxyUrl, 'protocol' | 'host' | 'port'> & Partial<ParsedProxyUrl>,
  extra: Record<string, string>,
  name?: string,
): ParsedProxyUrl {
  const value: ParsedProxyUrl = { ...base };
  if (Object.keys(extra).length > 0) value.extra = extra;
  if (name !== undefined && name !== '') value.name = name;
  return value;
}

/**
 * Parse a pasted proxy link or bare `host:port`.
 *
 * Accepts `http`/`https`/`socks5`/`socks5+tls`/`trojan`/`ss`/`vless`/`vmess`/`ss2022`/`hysteria2`
 * links. On any failure returns a machine `code` plus an operator-facing Chinese `message` so
 * the settings UI can show an inline red hint instead of a blocking alert. The input's secret
 * is never echoed in the error message.
 */
export function parseProxyUrl(text: string): ProxyUrlParseResult {
  const raw = text.trim();
  if (raw === '') return fail('empty', '代理链接不能为空');

  // Pull the display-name fragment first so it never confuses authority parsing.
  let body = raw;
  let name: string | undefined;
  const hash = raw.indexOf('#');
  if (hash >= 0) {
    const fragment = raw.slice(hash + 1);
    if (fragment !== '') name = safeDecode(fragment);
    body = raw.slice(0, hash);
  }

  const schemeMatch = /^([a-z0-9+.-]+):\/\//iu.exec(body);
  let protocol: ProxyProtocol;
  let rest: string;
  if (schemeMatch !== null) {
    const scheme = schemeMatch[1]!.toLowerCase();
    const mapped = SCHEME_ALIASES[scheme];
    if (mapped === undefined) {
      return fail('invalid_scheme', `不支持的代理协议「${scheme}」`);
    }
    protocol = mapped;
    rest = body.slice(schemeMatch[0].length);
  } else {
    // A bare `host:port` has no scheme; default to an HTTP proxy endpoint.
    protocol = 'http';
    rest = body;
  }

  if (protocol === 'vmess') {
    return parseVmess(rest, name);
  }

  // Shadowsocks / Shadowsocks-2022 SIP002: userinfo may be base64(`method:password`) or plain.
  if (protocol === 'ss' || protocol === 'ss2022') {
    return parseShadowsocks(rest, protocol, name);
  }

  // Split off a query string (VLESS/Hysteria2 options) before the authority.
  let query = '';
  const question = rest.indexOf('?');
  if (question >= 0) {
    query = rest.slice(question + 1);
    rest = rest.slice(0, question);
  }
  // Drop the trailing path for opaque-host schemes; standard authority parsing handles http.
  const authority = rest.split('/')[0] ?? '';

  const auth = parseAuthority(authority);
  if (!auth.ok) return fail(auth.code, authorityErrorMessage(auth.code));

  const credentials = credentialsForProtocol(protocol, auth.userinfo);
  // Query params cannot override an authority-derived credential: for VLESS the authoritative
  // `uuid` comes from the authority segment, so a `?uuid=` query must not replace it.
  const extra = { ...parseQuery(query), ...credentials.extra };
  return {
    ok: true,
    value: withExtra(
      { protocol, host: auth.host, port: auth.port, ...credentials.fields },
      extra,
      name,
    ),
  };
}

function buildShadowsocks(
  protocol: ProxyProtocol,
  host: string,
  port: number,
  method: string,
  psk: string,
  name?: string,
): ParsedProxyUrl {
  const base: Pick<ParsedProxyUrl, 'protocol' | 'host' | 'port'> & Partial<ParsedProxyUrl> = {
    protocol,
    host,
    port,
  };
  if (psk !== '') base.password = psk;
  const extra: Record<string, string> = method !== '' ? { cipher: method } : {};
  return withExtra(base, extra, name);
}

function parseShadowsocks(
  rest: string,
  protocol: ProxyProtocol,
  name?: string,
): ProxyUrlParseResult {
  const question = rest.indexOf('?');
  const authority = (question >= 0 ? rest.slice(0, question) : rest).replace(/\/$/u, '');
  const at = authority.lastIndexOf('@');
  if (at >= 0) {
    const rawUserinfo = authority.slice(0, at);
    const hostPort = authority.slice(at + 1);
    // SIP002 userinfo is base64(`method:password`); decode URL-encoding first so `%3D` padding
    // still decodes. Only accept a decoded payload that actually contains `:` — otherwise a
    // malformed raw userinfo that merely happens to be valid base64 would leak U+FFFD garbage
    // into the PSK. Fall back to the plaintext form only when it contains `:`, else reject.
    const rawDecoded = safeDecode(rawUserinfo);
    const base64Decoded = decodeBase64Utf8(rawDecoded);
    let credentialsText: string | null = null;
    if (base64Decoded !== null && base64Decoded.includes(':')) {
      credentialsText = base64Decoded;
    } else if (rawDecoded.includes(':')) {
      credentialsText = rawDecoded;
    }
    if (credentialsText === null) {
      return fail('malformed', 'Shadowsocks 凭据格式无效');
    }
    const colon = credentialsText.indexOf(':');
    const method = credentialsText.slice(0, colon);
    const psk = credentialsText.slice(colon + 1);
    const parsedHostPort = parseAuthority(hostPort);
    if (!parsedHostPort.ok) {
      return fail(parsedHostPort.code, authorityErrorMessage(parsedHostPort.code));
    }
    return {
      ok: true,
      value: buildShadowsocks(
        protocol,
        parsedHostPort.host,
        parsedHostPort.port,
        method,
        psk,
        name,
      ),
    };
  }
  // Legacy `ss://base64(method:password@host:port)` — decode the whole thing.
  const decoded = decodeBase64Utf8(safeDecode(authority));
  if (decoded !== null) {
    const lastAt = decoded.lastIndexOf('@');
    const userinfo = lastAt >= 0 ? decoded.slice(0, lastAt) : '';
    const hostPart = lastAt >= 0 ? decoded.slice(lastAt + 1) : decoded;
    const parsedHostPort = parseAuthority(hostPart);
    if (parsedHostPort.ok) {
      const userColon = userinfo.indexOf(':');
      const method = userColon >= 0 ? userinfo.slice(0, userColon) : '';
      const psk = userColon >= 0 ? userinfo.slice(userColon + 1) : '';
      return {
        ok: true,
        value: buildShadowsocks(
          protocol,
          parsedHostPort.host,
          parsedHostPort.port,
          method,
          psk,
          name,
        ),
      };
    }
  }
  const direct = parseAuthority(authority);
  if (!direct.ok) return fail(direct.code, authorityErrorMessage(direct.code));
  return {
    ok: true,
    value: buildShadowsocks(protocol, direct.host, direct.port, '', '', name),
  };
}
