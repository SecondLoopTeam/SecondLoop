import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * Source-level wiring locks for Issue #57 M4b (设置中心第 5 分区 「网络代理与反爬」).
 *
 * Some of this section can only be reached by code paths a DOM test cannot drive — an
 * `open-proxy` preflight action needs a whole run report, and a hardcoded colour is a
 * property of the source rather than of any render. Those promises are pinned here, in the
 * same style as `issue52-stageA-wiring.test.ts`.
 */
const settingsCenter = readFileSync(new URL('./SettingsCenter.tsx', import.meta.url), 'utf8');
const preflightDialog = readFileSync(new URL('./RunPreflightDialog.tsx', import.meta.url), 'utf8');
const app = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');
const api = readFileSync(new URL('../api.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const settings = readFileSync(new URL('./AntiBotSettings.tsx', import.meta.url), 'utf8');
const rules = readFileSync(new URL('./AntiBotRulesSection.tsx', import.meta.url), 'utf8');
const cards = readFileSync(new URL('./ProxyCard.tsx', import.meta.url), 'utf8');
const nodeForm = readFileSync(new URL('./ProxyNodeFormModal.tsx', import.meta.url), 'utf8');
const poolForm = readFileSync(new URL('./ProxyPoolFormModal.tsx', import.meta.url), 'utf8');
const utils = readFileSync(new URL('./antibot-utils.ts', import.meta.url), 'utf8');

const SECTION_FILES = [settings, rules, cards, nodeForm, poolForm, utils];

function sectionIndex(label: string): number {
  return settingsCenter.indexOf(`label: '${label}'`);
}

describe('settings rail · 第 5 分区', () => {
  it('adds the proxy section between 网站账号 and 模型与外观', () => {
    expect(settingsCenter).toMatch(/export type SettingsSection = 'env' \| 'accounts' \| 'proxy' \| 'mcp' \| 'models' \| 'storage';/u);
    expect(settingsCenter).toMatch(/\{ id: 'proxy', label: '网络代理与反爬' \}/u);
    expect(sectionIndex('网站账号')).toBeLessThan(sectionIndex('网络代理与反爬'));
    expect(sectionIndex('网络代理与反爬')).toBeLessThan(sectionIndex('模型与外观'));
  });

  it('keeps the four existing sections and their intents untouched', () => {
    for (const label of ['环境变量', '网站账号', '模型与外观', '存储与清理']) {
      expect(settingsCenter).toContain(`label: '${label}'`);
    }
    expect(settingsCenter).toMatch(/props\.section === 'storage' \? <StorageSettings \/> : null/u);
    expect(settingsCenter).toMatch(/props\.section === 'proxy' \? <AntiBotSettings \/> : null/u);
  });
});

describe('preflight → settings jump', () => {
  it('labels the open-proxy action in the dialog exhaustive table', () => {
    expect(preflightDialog).toMatch(/'open-proxy': '去配代理',/u);
  });

  it('routes the action to the proxy section', () => {
    const handler = app.slice(
      app.indexOf('const handlePreflightAction = useCallback'),
      app.indexOf('const handlePreflightGoFill'),
    );
    expect(handler).toContain("if (action.kind === 'open-proxy')");
    expect(handler).toContain("openSettings('proxy')");
    expect(handler).toContain('setPreflight(null)');
  });

  it('feeds every evaluatePreflight call site the overview snapshot', () => {
    const calls = app.split('evaluatePreflight({').length - 1;
    expect(calls).toBe(3);
    expect(app.match(/const proxy = proxyFactsRef\.current;/gu)).toHaveLength(3);
    expect(app.match(/\.\.\.\(proxy === undefined \? \{\} : \{ proxy \}\),/gu)).toHaveLength(3);
    expect(app).toContain('toPreflightProxyInput(await getProxyOverview())');
  });
});

describe('frozen proxy API routes', () => {
  it('calls every route the technical spec froze', () => {
    for (const route of [
      "'/proxy/overview'",
      "'/proxy/nodes'",
      '`/proxy/nodes/${encodeURIComponent(nodeId)}`',
      '`/proxy/nodes/${encodeURIComponent(nodeId)}/test`',
      "'/proxy/pools'",
      '`/proxy/pools/${encodeURIComponent(poolId)}`',
      '`/proxy/pools/${encodeURIComponent(poolId)}/test`',
      "'/proxy/rules'",
      "'/proxy/settings'",
      '`/proxy/trust/${encodeURIComponent(domain)}/clear`',
    ]) {
      expect(api).toContain(route);
    }
  });

  it('reads everything from one overview request, then refreshes locally', () => {
    expect(settings).toMatch(/getProxyOverview\(\)/u);
    // A mutation always re-reads the same snapshot instead of four independent panels.
    expect(settings).toMatch(/await load\(true\)/u);
  });
});

describe('single source of truth for the default egress', () => {
  it('writes the policy through /proxy/settings with the flattened body', () => {
    expect(api).toContain("body['defaultEgressKind'] = request.defaultEgress.kind;");
    expect(api).toContain("body['defaultEgressTargetId'] = request.defaultEgress.targetId;");
    expect(api).toContain("body['headfulModeAck'] = request.headfulModeAck;");
    expect(api).toContain("body['humanizeDefault'] = request.humanizeDefault;");
  });

  it('keeps the rules table for site rows only', () => {
    // Payloads are built from the domain rows, so a legacy global row is never re-written.
    expect(rules).toContain('domainRules.map(toRuleInput)');
    expect(rules).not.toContain("scope: 'global'");
    // 「跟随全局默认」 removes the site's rule instead of storing a second copy of the default.
    expect(rules).toContain('if (value === EGRESS_INHERIT)');
  });

  it('reads the two resources from their own routes', () => {
    expect(api).toContain("'/proxy/rules'");
    expect(api).toContain("'/proxy/settings'");
  });
});

describe('zero-leak and no-hardcoded-colour locks', () => {
  it('never mentions a vault pointer anywhere in the section', () => {
    for (const source of [settings, rules, cards, nodeForm, poolForm, utils]) {
      expect(source).not.toContain('vaultId');
    }
    // The API layer's node type is the frozen view; the credential is write-only.
    expect(api).not.toContain('getSecret');
  });

  it('carries no literal colour in any new component', () => {
    for (const source of SECTION_FILES) {
      expect(source).not.toMatch(/#[0-9a-fA-F]{3,8}\b/u);
      expect(source).not.toMatch(/rgba?\(/u);
    }
  });

  it('never uses a blocking alert for proxy errors', () => {
    for (const source of SECTION_FILES) {
      expect(source).not.toMatch(/\balert\(/u);
    }
    expect(utils).toContain('export function describeProxyError');
    expect(nodeForm).toContain('describeProxyError(');
    expect(poolForm).toContain('describeProxyError(');
  });
});

describe('R7 review fixes', () => {
  it('echoes the existing rule id in the PUT payload, and only for existing rows', () => {
    expect(rules).toContain('id: rule.id,');
    const ruleInput = api.slice(
      api.indexOf('export interface ProxyRuleInput'),
      api.indexOf('\n}', api.indexOf('export interface ProxyRuleInput')),
    );
    expect(ruleInput).toContain('id?: string;');
  });

  it('resets the draft egress every time the add form opens', () => {
    // One single entry point opens the form, and it recomputes the draft from the current
    // default — otherwise a stale or dangling target would seed the new rule.
    expect(rules.match(/setAdding\(true\)/gu)).toHaveLength(1);
    expect(rules).toContain('const openAddForm = (): void => {');
    expect(rules).toContain('defaultDraftEgress(props.defaultEgress, props.nodes, props.pools)');
  });

  it('never seeds a new rule from a dangling default egress', () => {
    expect(rules).toContain('function defaultDraftEgress(');
    expect(rules).toContain('danglingEgressFor(initial, nodes, pools) === null ? initial');
  });

  it('shows dangling pool members and gateways instead of hiding them', () => {
    expect(poolForm).toContain('DANGLING_NODE_LABEL');
    expect(poolForm).toContain('data-pool-dangling-member');
    expect(poolForm).toContain('data-pool-dangling-gateway');
    expect(utils).toContain('export const DANGLING_NODE_LABEL');
  });
});

describe('R5 review fixes', () => {
  it('resets username/password on every paste and filters extras on a protocol switch', () => {
    expect(nodeForm).toContain("setUsername(parsed.username ?? '');");
    expect(nodeForm).toContain("setPassword(parsed.password ?? '');");
    expect(nodeForm).toContain('filterExtraForProtocol(next, current)');
    expect(nodeForm).toContain('EXTRA_KEYS_BY_PROTOCOL');
  });

  it('lets VLESS/VMess rotate without a password box', () => {
    expect(nodeForm).toContain('hasInlineSecret(protocol, extraFields)');
    expect(nodeForm).toContain("extra['uuid']");
    expect(nodeForm).toContain("extra['id']");
  });

  it('renders a disabled option for a dangling target instead of lying about the value', () => {
    expect(rules).toContain('DANGLING_EGRESS_LABEL');
    expect(rules).toContain('data-antibot-dangling-exit');
    expect(rules).toContain("danglingEgressFor(rowValue");
    expect(settings).toContain('DANGLING_EGRESS_LABEL');
    expect(settings).toContain('data-antibot-dangling-default');
    expect(utils).toContain('export const DANGLING_EGRESS_LABEL');
    expect(utils).toContain('export function danglingEgressFor');
  });
});

describe('R3 review fixes', () => {
  it('clears the pasted link on success and submits parsed.extra with the credential', () => {
    expect(nodeForm).toContain("setPasteLink('');");
    expect(nodeForm).toContain('setExtraParams(restExtra)');
    expect(nodeForm).toContain('extra: extraFields');
    expect(nodeForm).toContain("id=\"proxy-node-cipher\"");
  });

  it('refuses a credential edit that would silently drop the stored password', () => {
    expect(nodeForm).toMatch(/整体替换已保存的凭据/u);
    expect(nodeForm).toContain('node?.hasCredential === true &&');
    expect(nodeForm).toContain('!secretInExtra');
  });

  it('keeps wildcard rule patterns verbatim and passes remoteDns to the pre-run check', () => {
    expect(utils).toContain('domain: rule.pattern,');
    expect(utils).not.toContain("rule.pattern.replace(");
    expect(utils).toContain('function egressUsesRemoteDns');
    expect(utils).toContain('...(remoteDns ? { remoteDns: true } : {})');
  });

  it('wires 测试连通 to the real probe and disables it only when there is no id to dial', () => {
    expect(nodeForm).toContain('disabled={submitting || testing || props.onTest === undefined}');
    expect(nodeForm).toContain('await props.onTest()');
    expect(settings).toContain('onTest: () => testNodeNow(nodeForm.node)');
  });
});

describe('UX P2 items', () => {
  it('keeps the status column a fixed width', () => {
    expect(cards).toMatch(/w-\[148px\]/u);
  });

  it('truncates address-like fields with a hover title', () => {
    expect(cards).toMatch(/data-proxy-address=\{address\}/u);
    expect(cards).toMatch(/title=\{address\}/u);
    expect(rules).toMatch(/title=\{rule\.pattern\}/u);
  });

  it('shares one overlay opacity across the new modals', () => {
    for (const source of [nodeForm, poolForm]) {
      expect(source).toContain('bg-scrim/35');
    }
  });

  it('prints the remote-DNS transparency notice where the choice is made', () => {
    expect(utils).toContain('远端 DNS 代理，内网 IP 校验由代理侧承担');
    expect(nodeForm).toContain('REMOTE_DNS_NOTICE');
  });

  it('maps the closed probe-stage enum to Chinese and never prints the raw stage', () => {
    for (const stage of [
      'dns',
      'tcp_connect',
      'tls',
      'auth',
      'proxy_handshake',
      'probe_http',
      'timeout',
      'error',
    ]) {
      expect(utils).toContain(`${stage}:`);
    }
    expect(utils).toContain('export function describeTestFailure');
    // Each stage has its own sentence; the enum's catch-all and unknown values read 「探测失败」.
    for (const copy of [
      'DNS 解析失败',
      '无法连接代理端口',
      'TLS 握手失败',
      '代理认证失败',
      '代理握手被拒',
      '代理探测请求失败',
      '连接超时',
    ]) {
      expect(utils).toContain(copy);
    }
  });
});