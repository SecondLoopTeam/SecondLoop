/**
 * Site-domain helpers shared by the control plane, the browser gateway and the web UI.
 *
 * Pure TypeScript only: `scripts/check-core-purity.mjs` forbids Node builtins and every
 * external package inside `packages/core`, so the public-suffix table below is embedded
 * rather than imported from `tldts`. The algorithm is the standard public-suffix match
 * (longest exact rule, then wildcard rule, then the implicit `*` TLD rule); it must never
 * degrade to "last two labels", which would collapse `a.b.com.cn` to `com.cn`.
 *
 * Local targets (IP literals, `localhost`, `.local` / `.internal` / `.home.arpa`, and bare
 * single-label service names) are deliberately NOT registrable domains: they never receive an
 * automatic site session. Local access is granted per origin through `local_network_access`.
 */
import { normalizeHostname } from './browser.js';

/**
 * Multi-label public suffixes, i.e. registries where the registrable domain sits one label
 * below the two-label suffix (`a.b.co.uk` -> `b.co.uk`). A curated subset of the IANA /
 * publicsuffix.org list covering every common ccTLD second-level registry plus the shared
 * app-hosting domains that would otherwise leak sessions between unrelated tenants.
 */
const MULTI_LABEL_PUBLIC_SUFFIXES: ReadonlySet<string> = new Set([
  // Greater China (registries plus province-level second-level domains)
  'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn', 'ac.cn', 'mil.cn',
  'bj.cn', 'sh.cn', 'tj.cn', 'cq.cn', 'he.cn', 'sn.cn', 'sx.cn', 'nm.cn',
  'ln.cn', 'jl.cn', 'hl.cn', 'js.cn', 'zj.cn', 'ah.cn', 'fj.cn', 'jx.cn',
  'sd.cn', 'ha.cn', 'hb.cn', 'hn.cn', 'gd.cn', 'gx.cn', 'hi.cn', 'sc.cn',
  'gz.cn', 'yn.cn', 'xz.cn', 'gs.cn', 'qh.cn', 'nx.cn', 'xj.cn', 'tw.cn',
  'hk.cn', 'mo.cn',
  'com.hk', 'edu.hk', 'gov.hk', 'idv.hk', 'net.hk', 'org.hk',
  'com.tw', 'edu.tw', 'gov.tw', 'idv.tw', 'mil.tw', 'net.tw', 'org.tw',
  'com.mo', 'edu.mo', 'gov.mo', 'net.mo', 'org.mo',
  // East / South-East Asia
  'co.jp', 'ne.jp', 'or.jp', 'ac.jp', 'ad.jp', 'ed.jp', 'go.jp', 'gr.jp', 'lg.jp',
  'co.kr', 'ne.kr', 'or.kr', 're.kr', 'pe.kr', 'go.kr', 'mil.kr', 'ac.kr',
  'hs.kr', 'ms.kr', 'es.kr', 'sc.kr', 'kg.kr',
  'com.sg', 'net.sg', 'org.sg', 'edu.sg', 'gov.sg', 'per.sg',
  'com.my', 'net.my', 'org.my', 'gov.my', 'edu.my', 'mil.my', 'name.my',
  'co.id', 'or.id', 'ac.id', 'go.id', 'mil.id', 'net.id', 'web.id', 'sch.id',
  'my.id', 'biz.id',
  'co.th', 'in.th', 'ac.th', 'go.th', 'mi.th', 'net.th', 'or.th',
  'com.vn', 'net.vn', 'org.vn', 'edu.vn', 'gov.vn', 'int.vn', 'ac.vn', 'biz.vn',
  'info.vn', 'name.vn', 'pro.vn', 'health.vn',
  'com.ph', 'net.ph', 'org.ph', 'gov.ph', 'edu.ph', 'mil.ph', 'ngo.ph',
  'com.bn', 'edu.bn', 'gov.bn', 'net.bn', 'org.bn',
  'com.kh', 'edu.kh', 'gov.kh', 'net.kh', 'org.kh', 'mil.kh',
  'com.la', 'edu.la', 'gov.la', 'net.la', 'org.la',
  'com.mm', 'edu.mm', 'gov.mm', 'net.mm', 'org.mm',
  // Commonwealth / Oceania
  'co.uk', 'org.uk', 'me.uk', 'net.uk', 'ltd.uk', 'plc.uk', 'ac.uk', 'gov.uk',
  'nhs.uk', 'police.uk', 'sch.uk', 'mod.uk',
  'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au', 'asn.au', 'id.au',
  'co.nz', 'net.nz', 'org.nz', 'govt.nz', 'ac.nz', 'school.nz', 'geek.nz',
  'gen.nz', 'kiwi.nz', 'maori.nz',
  'com.fj', 'net.fj', 'org.fj', 'ac.fj', 'gov.fj',
  'com.pg', 'net.pg', 'org.pg', 'edu.pg', 'gov.pg',
  // Americas
  'com.br', 'net.br', 'org.br', 'gov.br', 'edu.br', 'mil.br', 'art.br', 'blog.br',
  'eco.br', 'emp.br', 'ind.br', 'inf.br', 'med.br', 'nom.br', 'pad.br', 'rec.br',
  'srv.br', 'tmp.br', 'tur.br', 'tv.br', 'vet.br', 'wiki.br',
  'com.mx', 'org.mx', 'gob.mx', 'edu.mx', 'net.mx',
  'com.ar', 'net.ar', 'org.ar', 'gob.ar', 'gov.ar', 'edu.ar', 'int.ar', 'mil.ar', 'tur.ar',
  'com.co', 'net.co', 'org.co', 'gov.co', 'edu.co', 'mil.co', 'nom.co',
  'com.pe', 'net.pe', 'org.pe', 'gob.pe', 'edu.pe', 'mil.pe', 'nom.pe',
  'com.ve', 'net.ve', 'org.ve', 'gob.ve', 'edu.ve', 'mil.ve',
  'com.ec', 'net.ec', 'org.ec', 'gob.ec', 'edu.ec', 'mil.ec',
  'com.uy', 'net.uy', 'org.uy', 'gub.uy', 'edu.uy', 'mil.uy',
  'com.py', 'net.py', 'org.py', 'gov.py', 'edu.py', 'mil.py',
  'com.bo', 'net.bo', 'org.bo', 'gob.bo', 'edu.bo', 'mil.bo',
  'com.do', 'net.do', 'org.do', 'gob.do', 'edu.do', 'mil.do',
  'com.gt', 'net.gt', 'org.gt', 'gob.gt', 'edu.gt', 'mil.gt',
  'com.sv', 'net.sv', 'org.sv', 'gob.sv', 'edu.sv', 'mil.sv',
  'com.ni', 'net.ni', 'org.ni', 'gob.ni', 'edu.ni', 'mil.ni',
  'com.pa', 'net.pa', 'org.pa', 'gob.pa', 'edu.pa',
  'gc.ca', 'on.ca', 'qc.ca', 'bc.ca', 'ab.ca', 'mb.ca', 'nb.ca', 'ns.ca',
  'sk.ca', 'pe.ca', 'nl.ca', 'nt.ca', 'nu.ca', 'yk.ca',
  // Europe
  'com.tr', 'net.tr', 'org.tr', 'gov.tr', 'edu.tr', 'mil.tr', 'bbs.tr', 'bel.tr',
  'biz.tr', 'gen.tr', 'info.tr', 'k12.tr', 'name.tr', 'tel.tr', 'tsk.tr', 'tv.tr',
  'web.tr',
  'com.ua', 'net.ua', 'org.ua', 'gov.ua', 'edu.ua', 'in.ua', 'kyiv.ua', 'lviv.ua',
  'od.ua', 'dp.ua', 'kh.ua', 'uz.ua', 'crimea.ua',
  'com.pl', 'net.pl', 'org.pl', 'info.pl', 'biz.pl', 'edu.pl', 'gov.pl', 'mil.pl',
  'waw.pl', 'krakow.pl',
  'com.ru', 'net.ru', 'org.ru', 'pp.ru', 'msk.ru', 'spb.ru', 'edu.ru', 'gov.ru',
  'mil.ru', 'int.ru', 'ac.ru',
  'co.hu', 'org.hu', 'info.hu', 'net.hu', 'gov.hu', 'edu.hu',
  'com.ro', 'org.ro', 'tm.ro', 'nt.ro', 'nom.ro', 'info.ro', 'rec.ro', 'arts.ro',
  'firm.ro', 'store.ro', 'www.ro',
  'com.gr', 'net.gr', 'org.gr', 'edu.gr', 'gov.gr', 'mil.gr',
  'com.pt', 'org.pt', 'edu.pt', 'gov.pt', 'net.pt', 'publ.pt', 'int.pt', 'nome.pt',
  'com.es', 'nom.es', 'org.es', 'gob.es', 'edu.es',
  'com.fr', 'net.fr', 'org.fr', 'gouv.fr', 'asso.fr', 'nom.fr', 'prd.fr', 'tm.fr',
  'sarl.fr', 'sncf.fr',
  'co.at', 'or.at', 'ac.at', 'gv.at',
  'gov.it', 'edu.it',
  // Middle East / Africa / Central Asia
  'com.sa', 'net.sa', 'org.sa', 'gov.sa', 'edu.sa', 'med.sa', 'pub.sa',
  'co.ae', 'net.ae', 'org.ae', 'gov.ae', 'ac.ae', 'sch.ae', 'mil.ae', 'public.ae',
  'com.qa', 'net.qa', 'org.qa', 'edu.qa', 'gov.qa', 'mil.qa',
  'com.kw', 'net.kw', 'org.kw', 'edu.kw', 'gov.kw', 'mil.kw',
  'com.bh', 'net.bh', 'org.bh', 'edu.bh', 'gov.bh',
  'com.om', 'net.om', 'org.om', 'edu.om', 'gov.om', 'mil.om',
  'com.jo', 'net.jo', 'org.jo', 'edu.jo', 'gov.jo', 'mil.jo',
  'com.lb', 'net.lb', 'org.lb', 'edu.lb', 'gov.lb',
  'co.il', 'org.il', 'net.il', 'ac.il', 'gov.il', 'muni.il', 'idf.il',
  'com.eg', 'net.eg', 'org.eg', 'gov.eg', 'edu.eg', 'mil.eg', 'sci.eg',
  'co.za', 'org.za', 'net.za', 'gov.za', 'ac.za', 'edu.za', 'mil.za', 'web.za',
  'com.ng', 'net.ng', 'org.ng', 'gov.ng', 'edu.ng', 'mil.ng', 'name.ng', 'sch.ng',
  'co.ke', 'or.ke', 'ne.ke', 'go.ke', 'ac.ke', 'sc.ke', 'me.ke', 'mobi.ke', 'info.ke',
  'co.tz', 'ac.tz', 'go.tz', 'or.tz', 'ne.tz', 'mil.tz',
  'co.ug', 'or.ug', 'ac.ug', 'go.ug', 'ne.ug',
  'com.gh', 'edu.gh', 'gov.gh', 'org.gh', 'mil.gh',
  'co.zw', 'org.zw', 'gov.zw', 'ac.zw',
  'co.zm', 'org.zm', 'gov.zm', 'ac.zm',
  'co.mz', 'org.mz', 'gov.mz', 'edu.mz',
  'co.ao', 'ed.ao', 'gv.ao', 'it.ao',
  'co.bw', 'org.bw',
  'com.na', 'org.na',
  'co.ma', 'net.ma', 'org.ma', 'gov.ma', 'ac.ma', 'press.ma',
  'com.tn', 'net.tn', 'org.tn', 'gov.tn', 'edu.tn', 'mil.tn', 'intl.tn',
  'com.dz', 'net.dz', 'org.dz', 'gov.dz', 'edu.dz', 'asso.dz', 'pol.dz', 'tm.dz',
  'com.pk', 'net.pk', 'org.pk', 'web.pk', 'gov.pk', 'edu.pk', 'mil.pk', 'biz.pk',
  'info.pk', 'name.pk',
  'com.bd', 'net.bd', 'org.bd', 'gov.bd', 'edu.bd', 'ac.bd', 'mil.bd', 'info.bd',
  'com.lk', 'org.lk', 'edu.lk', 'gov.lk', 'net.lk', 'mil.lk', 'web.lk',
  'com.np', 'org.np', 'edu.np', 'gov.np', 'net.np', 'mil.np',
  'co.ir', 'ac.ir', 'gov.ir', 'id.ir', 'net.ir', 'org.ir', 'sch.ir',
  'com.kz', 'org.kz', 'edu.kz', 'gov.kz', 'mil.kz', 'net.kz',
  'co.in', 'net.in', 'org.in', 'firm.in', 'gen.in', 'ind.in', 'ac.in', 'edu.in',
  'gov.in', 'mil.in', 'res.in',
  // Shared hosting / tenant-isolated application domains (publicsuffix private section).
  'github.io', 'gitlab.io', 'pages.dev', 'workers.dev', 'vercel.app', 'netlify.app',
  'herokuapp.com', 'appspot.com', 'blogspot.com', 'web.app', 'firebaseapp.com',
  'azurewebsites.net', 'amazonaws.com', 's3.amazonaws.com', 'execute-api.amazonaws.com',
  'cloudfront.net', 'fly.dev', 'onrender.com', 'render.com', 'railway.app',
  'surge.sh', 'now.sh', 'glitch.me', 'repl.co',
]);

/** TLDs whose registry rule is `*.<tld>`: every second-level label is a public suffix. */
const WILDCARD_PUBLIC_SUFFIX_TLDS: ReadonlySet<string> = new Set([
  'bd', 'ck', 'er', 'fk', 'jm', 'kh', 'mm', 'np', 'pg', 'ye', 'zw',
]);

/** Registrable exceptions to the wildcard rules above (`!www.ck` and friends). */
const WILDCARD_PUBLIC_SUFFIX_EXCEPTIONS: ReadonlySet<string> = new Set([
  'www.ck',
  'www.bd',
  'www.np',
]);

/** Suffixes that only ever name something inside a private network or a dev machine. */
const PRIVATE_INTERNAL_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa'];

function isIpLiteral(host: string): boolean {
  // normalizeHostname already stripped the brackets from an IPv6 literal, so any remaining
  // colon is unambiguous.
  if (host.includes(':')) return true;
  const parts = host.split('.');
  if (parts.length !== 4) return false;
  return parts.every((part) => /^\d{1,3}$/u.test(part));
}

/**
 * Canonicalize a URL or bare host into the site host used for session matching.
 *
 * - URL hostname extraction (so `https://www.Example.com:8443/path` yields `example.com`);
 * - lowercased and punycoded (via `URL`, so `例子.测试` becomes `xn--fsqu00a.xn--0zwm56d`);
 * - trailing root dot removed, then a single leading `www.` removed;
 * - IP literals (`127.0.0.1`, `::1`) and `localhost` are returned as-is without `www.` logic.
 *
 * Returns `''` when the input has no usable host.
 */
function canonicalHost(urlOrHost: string): string {
  const raw = urlOrHost.trim();
  if (raw === '') return '';
  let host = raw;
  try {
    // A full URL or a bare host both parse once `http://` is present. A bare IPv6 literal
    // (`::1`) is not a legal authority without brackets and falls through to the fallback.
    const parsed = new URL(raw.includes('://') ? raw : `http://${raw}`);
    host = parsed.hostname;
  } catch {
    host = raw;
  }
  return normalizeHostname(host);
}

export function normalizeSiteHost(urlOrHost: string): string {
  let host = canonicalHost(urlOrHost);
  if (host === '') return '';
  if (isIpLiteral(host)) return host;
  if (host === 'localhost' || host.endsWith('.localhost')) return host;
  if (host.startsWith('www.') && host.length > 4) host = host.slice(4);
  return host;
}

function publicSuffixLength(labels: readonly string[]): number {
  const last = labels.length - 1;
  const tld = labels[last] ?? '';
  let length = 1;

  // Wildcard rule (`*.ck`): the second-level label is part of the public suffix unless the
  // two-label combination is a listed exception.
  if (WILDCARD_PUBLIC_SUFFIX_TLDS.has(tld) && labels.length >= 2) {
    const candidate = `${labels[last - 1] ?? ''}.${tld}`;
    if (!WILDCARD_PUBLIC_SUFFIX_EXCEPTIONS.has(candidate)) length = 2;
  }

  // Exact multi-label rule: the longest matching suffix wins.
  for (let size = labels.length; size > length; size -= 1) {
    const candidate = labels.slice(labels.length - size).join('.');
    if (MULTI_LABEL_PUBLIC_SUFFIXES.has(candidate)) return size;
  }
  return length;
}

/**
 * The registrable domain (eTLD+1) for a hostname, or `null` when the host has none.
 *
 * `www.douyin.com` -> `douyin.com`, `a.b.co.uk` -> `b.co.uk`, `a.b.com.cn` -> `b.com.cn`.
 * Returns `null` for IP literals, `localhost`, private/internal suffixes, single-label hosts,
 * and hosts that are themselves a public suffix (`co.uk`): none of those may own a site
 * session, and callers must treat `null` as "do not persist".
 */
export function registrableDomain(hostname: string): string | null {
  // Deliberately not `normalizeSiteHost`: stripping a leading `www.` before suffix matching
  // would turn the registrable exception `www.ck` into the bare TLD `ck`.
  const host = canonicalHost(hostname);
  if (host === '') return null;
  if (isIpLiteral(host)) return null;
  if (host === 'localhost' || host.endsWith('.localhost')) return null;
  if (PRIVATE_INTERNAL_SUFFIXES.some((suffix) => host.endsWith(suffix))) return null;
  if (!host.includes('.')) return null;

  const labels = host.split('.');
  if (labels.length < 2 || labels.some((label) => label === '')) return null;

  const suffixLength = publicSuffixLength(labels);
  if (labels.length <= suffixLength) return null;
  return labels.slice(labels.length - suffixLength - 1).join('.');
}

/**
 * The implicit profile key for a site's automatically remembered login state.
 *
 * Only public registrable domains qualify: `www.douyin.com` -> `auto.douyin.com`. IP
 * literals, `localhost` and internal hosts return `null` because local access is authorized
 * per origin instead and never stored as a site session.
 */
export function siteProfileKey(hostname: string): string | null {
  const domain = registrableDomain(hostname);
  return domain === null ? null : `auto.${domain}`;
}

/**
 * Canonical origin (`scheme://host[:port]`) used for exact local-access grant matching.
 *
 * Default ports are normalized away (`http://localhost:80` -> `http://localhost`,
 * `https://x:443` -> `https://x`), the scheme/host are lowercased and IDN hosts punycoded.
 * Only `http:` / `https:` are accepted; anything else (or unparseable input) returns `null`.
 */
export function normalizeOrigin(urlOrOrigin: string): string | null {
  const raw = urlOrOrigin.trim();
  if (raw === '') return null;
  let parsed: URL;
  try {
    parsed = new URL(raw.includes('://') ? raw : `http://${raw}`);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  return parsed.origin;
}
