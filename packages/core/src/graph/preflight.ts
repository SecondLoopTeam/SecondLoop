import type {
  ProviderRole,
  SettingsResponse,
  SkillSummary,
} from '../api/contract.js';
import type { BrowserProfileSummary } from '../contracts/browser.js';
import { normalizeHostname, skillDeclaresBrowserTools } from '../contracts/browser.js';
import type { GraphIR, StepNode } from '../contracts/graph.js';
import type {
  PreflightAction,
  PreflightBrowserAccount,
  PreflightInput,
  PreflightItem,
  PreflightProxyInput,
  PreflightReport,
} from '../contracts/preflight.js';
import type { TypeDiagnostic } from '../contracts/mutation.js';
import { registrableDomain } from '../contracts/site-domain.js';
import { matchesProxyDomainPattern } from '../ports/proxy-rules.js';
import { normalizeBlackboard, secretParamKeys } from './blackboard.js';
import { describeGraphIssue, describeTypeDiagnostic, graphIssueCategoryLabel } from './humanize.js';
import { isArtifactNode, isStepNode, validateGraph, validateTypes } from './topology.js';

/**
 * Pure pre-run check over the current draft and the environment it depends on.
 *
 * Ordering is part of the contract so the dialog reads the same way every time:
 * structure → type → skill → model, with suggestions ordered type warnings first and browser
 * account hints last. Browser account issues never block: login state is matched at run time
 * and a login wall pauses for the operator in place.
 */

function stepNeedsFastText(step: StepNode): boolean {
  if (step.kind === 'light' && step.lightSpec?.mode === 'builtin_transform') return false;
  return (
    step.executionTier === 'fast' ||
    (step.kind === 'light' && step.lightSpec?.mode === 'inline_prompt')
  );
}

function skillForStep(
  step: StepNode,
  skills: readonly SkillSummary[],
): SkillSummary | undefined {
  const skillId = step.skillRef?.skillId;
  if (skillId === undefined) return undefined;
  return skills.find((skill) => skill.name === skillId);
}

function stepProducesImage(step: StepNode, graph: GraphIR): boolean {
  return graph.edges.some((edge) => {
    if (edge.source !== step.id || edge.direction !== 'step_to_artifact') return false;
    const target = graph.nodes.find((node) => node.id === edge.target);
    return target !== undefined && isArtifactNode(target) && target.dataType.media === 'image';
  });
}

function firstStepForRole(
  graph: GraphIR,
  skills: readonly SkillSummary[],
  role: ProviderRole,
): StepNode | undefined {
  const steps = graph.nodes.filter(isStepNode);
  if (role === 'agent') return steps.find((step) => step.executionTier === 'agentic');
  if (role === 'fast_text') return steps.find(stepNeedsFastText);
  return steps.find(
    (step) =>
      (step.kind === 'skill' &&
        skillForStep(step, skills)?.allowedTools.includes('generate_image') === true) ||
      stepProducesImage(step, graph),
  );
}

export function requiredRolesForGraph(
  graph: GraphIR,
  skills: readonly SkillSummary[],
): ProviderRole[] {
  const roles: ProviderRole[] = [];
  const steps = graph.nodes.filter(isStepNode);

  if (steps.some((step) => step.executionTier === 'agentic')) roles.push('agent');
  if (steps.some(stepNeedsFastText)) roles.push('fast_text');

  const needsImage =
    steps.some(
      (step) =>
        step.kind === 'skill' &&
        skillForStep(step, skills)?.allowedTools.includes('generate_image') === true,
    ) ||
    graph.nodes.some(
      (node) =>
        isArtifactNode(node) &&
        node.dataType.media === 'image' &&
        graph.edges.some(
          (edge) => edge.target === node.id && edge.direction === 'step_to_artifact',
        ),
    );
  if (needsImage) roles.push('image');

  return roles;
}

function readyKeyForRole(role: ProviderRole): keyof SettingsResponse['ready'] {
  if (role === 'fast_text') return 'fastText';
  return role;
}

function modelCopy(
  role: ProviderRole,
  stepLabel: string,
  settings: SettingsResponse | null,
): { title: string; message: string } {
  const missing = settings === null;
  if (role === 'agent') {
    return {
      title: '模型凭据未配置',
      message: missing
        ? `当前流程包含需要 AI 模型执行的步骤（如「${stepLabel}」），尚未读取到模型设置，请检查后重试`
        : `当前流程包含需要 AI 模型执行的步骤（如「${stepLabel}」），请先配置模型凭据`,
    };
  }
  if (role === 'fast_text') {
    return {
      title: '文本模型未配置',
      message: missing
        ? `当前流程包含需要文本模型执行的步骤（如「${stepLabel}」），尚未读取到模型设置，请检查后重试`
        : `当前流程包含需要文本模型执行的步骤（如「${stepLabel}」），请先配置文本模型`,
    };
  }
  return {
    title: '生图渠道未配置',
    message: missing
      ? `「${stepLabel}」需要生图模型，尚未读取到模型设置，请检查后重试`
      : `「${stepLabel}」需要生图模型，当前尚未配置`,
  };
}

function uniqueTypeId(
  base: string,
  counts: Map<string, number>,
): string {
  const seen = counts.get(base) ?? 0;
  counts.set(base, seen + 1);
  return seen === 0 ? base : `${base}:${seen + 1}`;
}

function focusAction(diagnostic: TypeDiagnostic): PreflightAction {
  return {
    kind: 'focus',
    ...(diagnostic.nodeId === undefined ? {} : { nodeId: diagnostic.nodeId }),
    edgeIds: diagnostic.edgeId === null ? [] : [diagnostic.edgeId],
  };
}

/**
 * The gentle (2A) reminders about the shared blackboard (Issue #33).
 *
 * These never block: an empty shared parameter or a pending asset slot is the operator's call
 * to fill now or run without. The target identity the UI needs to jump to the row rides in the
 * item id — `suggest:shared:param:<key>` / `suggest:shared:asset:<slotId>` — because the
 * structured `PreflightAction` union only knows canvas nodes, edges and settings panes.
 *
 * A v1 snapshot with only non-empty `entries` yields nothing, so existing drafts stay quiet.
 */
function sharedSettingsSuggestions(blackboard: unknown): PreflightItem[] {
  const snapshot = normalizeBlackboard(blackboard);
  const suggestions: PreflightItem[] = [];
  const secretKeys = secretParamKeys(snapshot);

  for (const param of snapshot.params) {
    if (secretKeys.has(param.key) || param.secret) {
      const ref = snapshot.secretRefs[param.key];
      if (ref === undefined || ref.filled !== true) {
        suggestions.push({
          id: `suggest:shared:param:${param.key}`,
          severity: 'suggest',
          category: 'fields',
          title: '共享参数待填写',
          message: `共享参数「${param.key}」是敏感项，尚未填写，运行前建议补齐`,
        });
      }
      continue;
    }
    const value = snapshot.entries[param.key];
    if (value === undefined || value === '') {
      suggestions.push({
        id: `suggest:shared:param:${param.key}`,
        severity: 'suggest',
        category: 'fields',
        title: '共享参数待填写',
        message: `共享参数「${param.key}」还没有填写值，运行前建议补齐`,
      });
    }
  }

  for (const asset of snapshot.assets) {
    if (asset.uploaded === false) {
      suggestions.push({
        id: `suggest:shared:asset:${asset.slotId}`,
        severity: 'suggest',
        category: 'fields',
        title: '共享素材待上传',
        message: `待上传素材位「${asset.name}」还没有选择文件，运行前建议补齐`,
      });
    }
  }

  return suggestions;
}

/**
 * Reduce a list of hostnames / URLs to their distinct registrable domains.
 *
 * Reuses the single public-suffix implementation every other browser path uses, so `www.douyin.com`
 * and `m.douyin.com` collapse to `douyin.com` here exactly as they do for session matching.
 * Unparseable / local / IP inputs yield no domain and are dropped.
 */
function toRegistrableDomains(hosts: readonly string[]): string[] {
  const out: string[] = [];
  for (const host of hosts) {
    const domain = registrableDomain(host);
    if (domain !== null && !out.includes(domain)) out.push(domain);
  }
  return out;
}

/** The registrable domains a browser step declares it is targeting, from its config. */
function nodeTargetDomains(node: StepNode): string[] {
  return toRegistrableDomains(rawNodeTargetValues(node));
}

/** Every raw target string a browser step declares (URLs or bare hosts), before folding. */
function rawNodeTargetValues(node: StepNode): string[] {
  const config = node.config;
  const hosts: string[] = [];
  for (const key of ['targetUrl', 'url'] as const) {
    const raw = config[key];
    if (typeof raw === 'string' && raw.trim() !== '') hosts.push(raw.trim());
  }
  for (const key of ['domainBindings', 'allowedDomains'] as const) {
    const raw = config[key];
    if (Array.isArray(raw)) {
      for (const entry of raw) if (typeof entry === 'string' && entry.trim() !== '') hosts.push(entry.trim());
    }
  }
  return hosts;
}

/**
 * The raw host names a browser step targets, canonicalized to a bare lowercase host.
 *
 * Kept alongside {@link nodeTargetDomains} so the proxy rule matcher can see both the full
 * host (`www.douyin.com`) and the registrable domain (`douyin.com`): a `*.douyin.com` rule
 * matches the host, a `douyin.com` rule matches the folded domain.
 */
function nodeTargetHosts(node: StepNode): string[] {
  const out: string[] = [];
  for (const value of rawNodeTargetValues(node)) {
    const host = hostFromValue(value);
    if (host !== null && !out.includes(host)) out.push(host);
  }
  return out;
}

function hostFromValue(value: string): string | null {
  const raw = value.trim();
  if (raw === '') return null;
  try {
    const url = new URL(raw.includes('://') ? raw : `http://${raw}`);
    const host = normalizeHostname(url.hostname);
    return host === '' ? null : host;
  } catch {
    const host = normalizeHostname(raw);
    return host === '' ? null : host;
  }
}

/** The registrable domains an account environment is logged into (incl. legacy `auto.` rows). */
function accountDomains(account: PreflightBrowserAccount): string[] {
  const hosts: string[] = [...account.domainBindings];
  if (account.legacyAuto && account.profileKey.startsWith('auto.')) {
    hosts.push(account.profileKey.slice('auto.'.length));
  }
  return toRegistrableDomains(hosts);
}

/** Group accounts by each registrable domain they belong to (an account may span domains). */
function groupAccountsByDomain(
  accounts: readonly PreflightBrowserAccount[],
): Map<string, PreflightBrowserAccount[]> {
  const groups = new Map<string, PreflightBrowserAccount[]>();
  for (const account of accounts) {
    for (const domain of accountDomains(account)) {
      const group = groups.get(domain);
      if (group === undefined) groups.set(domain, [account]);
      else group.push(account);
    }
  }
  return groups;
}

/** The blocking 3A item: a browser step must name which account to use for a multi-account site. */
function ambiguousAccountBlock(
  node: StepNode,
  domain: string,
  group: readonly PreflightBrowserAccount[],
): PreflightItem {
  const aliases = group.map((account) => account.alias);
  return {
    id: `block:browser:${node.id}:account-ambiguous:${domain}`,
    severity: 'block',
    category: 'browser',
    title: '网站账号需明确选择',
    message: `步骤「${node.label}」未指定网站账号，站点 ${domain} 下有多个可用账号（${aliases.join('、')}），请明确选择其中一个`,
    action: { kind: 'open-accounts' },
    candidates: aliases,
  };
}

/**
 * The 3A multi-account findings for one unbound browser step.
 *
 * When the step declares a target site, only that site is checked. When it declares none, the
 * step's site is unknown; the only case that is unambiguous enough to block is a workspace whose
 * accounts all live on a single site with >= 2 of them.
 */
function unboundAccountFindings(
  node: StepNode,
  accounts: readonly PreflightBrowserAccount[],
): PreflightItem[] {
  const blocks: PreflightItem[] = [];
  const targets = nodeTargetDomains(node);

  if (targets.length === 0) {
    const groups = groupAccountsByDomain(accounts);
    if (groups.size === 1) {
      const onlyGroup = [...groups.entries()][0];
      if (onlyGroup !== undefined && onlyGroup[1].length >= 2) {
        blocks.push(ambiguousAccountBlock(node, onlyGroup[0], onlyGroup[1]));
      }
    }
    return blocks;
  }

  for (const domain of targets) {
    const group = accounts.filter((account) => accountDomains(account).includes(domain));
    if (group.length >= 2) {
      blocks.push(ambiguousAccountBlock(node, domain, group));
    }
  }
  return blocks;
}

/**
 * The Issue #57 proxy findings for one browser step.
 *
 * A site that explicitly binds an unavailable proxy/pool is a hard `block`: running anyway
 * would silently fall back and leak the real egress IP, which the security red line forbids.
 * An unavailable *global default* is only a `suggest`: a site may bind its own working egress
 * or go direct. In both cases the action opens the settings centre's proxy section.
 */
function proxyFindings(
  node: StepNode,
  proxy: PreflightProxyInput,
): { blocks: PreflightItem[]; suggestions: PreflightItem[] } {
  const blocks: PreflightItem[] = [];
  const suggestions: PreflightItem[] = [];
  const hosts = nodeTargetHosts(node);
  const domains = nodeTargetDomains(node);
  const candidates = [...new Set([...hosts, ...domains])];

  const ruleMatches = (rule: { domain: string }): boolean =>
    candidates.some((candidate) => matchesProxyDomainPattern(rule.domain, candidate));

  // Mirror `selectEgress`: take the single highest-priority matching rule (siteRules are
  // supplied in position order). A narrower direct rule (e.g. `www.douyin.com` -> direct) must
  // be able to override a broader unavailable rule (`douyin.com` -> pool) without a false block.
  const firstMatch = proxy.siteRules.find(ruleMatches);

  if (firstMatch !== undefined && firstMatch.egressKind !== 'direct' && firstMatch.available === false) {
    const refDomain = normalizeHostname(firstMatch.domain).replace(/^\*\./u, '');
    if (refDomain !== '') {
      blocks.push({
        id: `block:browser:${node.id}:proxy-required:${refDomain}`,
        severity: 'block',
        category: 'proxy',
        title: '站点代理不可用',
        message: `步骤「${node.label}」访问的站点 ${refDomain} 绑定了代理出口，但当前代理/代理池不可用，请在「网络代理与反爬」中修复后再运行`,
        action: { kind: 'open-proxy' },
      });
    }
  }

  // The global default only governs sites without their own rule. Base this on the actual
  // target hosts (falling back to folded domains when only domain bindings are present).
  const fallbackBasis = hosts.length > 0 ? hosts : domains;
  const covered =
    fallbackBasis.length > 0 &&
    fallbackBasis.every((host) => proxy.siteRules.some((rule) => matchesProxyDomainPattern(rule.domain, host)));
  const defaultIsProxy = proxy.defaultEgress.kind !== 'direct';

  if (!covered && defaultIsProxy && proxy.defaultEgress.available === false) {
    suggestions.push({
      id: `suggest:browser:${node.id}:proxy-unavailable`,
      severity: 'suggest',
      category: 'proxy',
      title: '默认代理出口不可用',
      message: `步骤「${node.label}」将使用全局默认代理出口，但当前默认出口不可用，仍可直接运行，建议先到「网络代理与反爬」检查`,
      action: { kind: 'open-proxy' },
    });
  }

  // Remote-DNS transparency (Suggest): only when this step actually egresses through a proxy.
  const usesProxy =
    firstMatch !== undefined ? firstMatch.egressKind !== 'direct' : !covered && defaultIsProxy;
  if (proxy.remoteDns === true && usesProxy) {
    suggestions.push({
      id: `suggest:browser:${node.id}:proxy-remote-dns`,
      severity: 'suggest',
      category: 'proxy',
      title: '远端 DNS 代理',
      message: `步骤「${node.label}」使用远端 DNS 代理，内网 IP 校验由代理侧承担`,
      action: { kind: 'open-proxy' },
    });
  }

  return { blocks, suggestions };
}

export function evaluatePreflight(input: PreflightInput): PreflightReport {
  const { graph, settings, skills, skillsUnavailable, browserProfiles, accounts, proxy } = input;

  const structureBlocks: PreflightItem[] = [];
  const typeBlocks: PreflightItem[] = [];
  const skillBlocks: PreflightItem[] = [];
  const modelBlocks: PreflightItem[] = [];
  const typeSuggestions: PreflightItem[] = [];
  const browserSuggestions: PreflightItem[] = [];
  const accountBlocks: PreflightItem[] = [];
  const accountSuggestions: PreflightItem[] = [];
  const proxyBlocks: PreflightItem[] = [];
  const proxySuggestions: PreflightItem[] = [];

  if (graph.nodes.length === 0) {
    structureBlocks.push({
      id: 'block:structure:empty',
      severity: 'block',
      category: 'structure',
      title: '工作流为空',
      message: '这张工作流还没有节点，先添加一个入口节点再运行',
    });
  } else {
    if (!graph.nodes.some(isStepNode)) {
      structureBlocks.push({
        id: 'block:structure:no-steps',
        severity: 'block',
        category: 'structure',
        title: '缺少可执行步骤',
        message: '这张工作流还没有可执行的步骤，先添加一个处理步骤再运行',
      });
    }

    const structureCounts = new Map<string, number>();
    for (const issue of validateGraph(graph)) {
      const base = `block:structure:${issue.code}:${issue.nodeId ?? issue.edgeId ?? 'graph'}`;
      const id = uniqueTypeId(base, structureCounts);
      structureBlocks.push({
        id,
        severity: 'block',
        category: 'structure',
        title: graphIssueCategoryLabel(issue, graph),
        message: describeGraphIssue(issue, graph),
        action: {
          kind: 'focus',
          ...(issue.nodeId === undefined ? {} : { nodeId: issue.nodeId }),
          edgeIds: issue.edgeId === undefined ? [] : [issue.edgeId],
        },
      });
    }
  }

  const typeBlockCounts = new Map<string, number>();
  const typeSuggestCounts = new Map<string, number>();
  for (const diagnostic of validateTypes(graph)) {
    if (diagnostic.state === 'incompatible') {
      const base = `block:type:${diagnostic.edgeId ?? diagnostic.nodeId ?? 'graph'}:${diagnostic.layer}`;
      typeBlocks.push({
        id: uniqueTypeId(base, typeBlockCounts),
        severity: 'block',
        category: 'type',
        title: diagnostic.layer === 'slot' ? '连线接口不匹配' : '连线内容格式不匹配',
        message: describeTypeDiagnostic(diagnostic, graph),
        action: focusAction(diagnostic),
      });
    } else if (diagnostic.state === 'warning') {
      const base = `suggest:type:${diagnostic.edgeId ?? diagnostic.nodeId ?? 'graph'}:${diagnostic.layer}`;
      typeSuggestions.push({
        id: uniqueTypeId(base, typeSuggestCounts),
        severity: 'suggest',
        category: 'fields',
        title:
          diagnostic.layer === 'media_constraints'
            ? '产物规格建议检查'
            : '连线字段建议检查',
        message: describeTypeDiagnostic(diagnostic, graph),
        action: focusAction(diagnostic),
      });
    }
  }

  const needsSkillValidation = graph.nodes.some(
    (node) => isStepNode(node) && node.kind === 'skill' && node.skillRef?.variant === undefined,
  );
  if (skillsUnavailable && needsSkillValidation) {
    skillBlocks.push({
      id: 'block:skill:unavailable',
      severity: 'block',
      category: 'skill',
      title: '技能列表暂时无法读取',
      message: '当前无法读取可用技能列表，请稍后重试',
      action: { kind: 'retry-skills' },
    });
  } else if (!skillsUnavailable) {
    for (const node of graph.nodes) {
      if (!isStepNode(node) || node.kind !== 'skill') continue;
      if (node.skillRef === undefined || node.skillRef.variant !== undefined) continue;
      if (skills.some((skill) => skill.name === node.skillRef?.skillId)) continue;
      skillBlocks.push({
        id: `block:skill:${node.id}`,
        severity: 'block',
        category: 'skill',
        title: '技能不可用',
        message: `步骤「${node.label}」引用的技能当前不可用，请重新选择技能`,
        action: { kind: 'focus', nodeId: node.id, edgeIds: [] },
      });
    }
  }

  for (const role of requiredRolesForGraph(graph, skills)) {
    const step = firstStepForRole(graph, skills, role);
    const stepLabel = step?.label ?? '相关步骤';
    const ready = settings === null ? false : settings.ready[readyKeyForRole(role)];
    if (settings !== null && ready !== false) continue;
    const copy = modelCopy(role, stepLabel, settings);
    modelBlocks.push({
      id: `block:model:${role}`,
      severity: 'block',
      category: 'model',
      title: copy.title,
      message: copy.message,
      action: {
        kind: 'open-models',
        role: role === 'fast_text' ? 'fast_text' : role,
      },
    });
  }

  // Named-account findings (3A). When the caller supplies `accounts`, the richer account
  // metadata replaces the legacy `browserProfiles` hints so an item is never reported twice.
  if (accounts !== undefined) {
    for (const node of graph.nodes) {
      if (!isStepNode(node) || node.kind !== 'skill') continue;
      const skill = skillForStep(node, skills);
      if (skill === undefined) continue;
      if (!skillDeclaresBrowserTools(skill.allowedTools)) continue;

      const rawKey = node.config.browserProfileKey;
      const boundKey = typeof rawKey === 'string' ? rawKey.trim() : '';

      if (boundKey !== '') {
        const bound = accounts.find((candidate) => candidate.profileKey === boundKey);
        if (bound === undefined) {
          accountSuggestions.push({
            id: `suggest:browser:${node.id}:account-missing`,
            severity: 'suggest',
            category: 'browser',
            title: '绑定的网站账号不存在',
            message: `步骤「${node.label}」绑定的网站账号不存在，请重新选择`,
            action: { kind: 'open-accounts' },
          });
        } else if (bound.status === 'pending_login') {
          accountSuggestions.push({
            id: `suggest:browser:${node.id}:account-pending-login`,
            severity: 'suggest',
            category: 'browser',
            title: '网站账号待登录',
            message: `步骤「${node.label}」绑定的网站账号「${bound.alias}」尚未登录，请先完成登录`,
            action: { kind: 'open-accounts', profileKey: bound.profileKey },
          });
        } else if (bound.status === 'expired') {
          accountSuggestions.push({
            id: `suggest:browser:${node.id}:account-expired`,
            severity: 'suggest',
            category: 'browser',
            title: '网站账号已过期',
            message: `步骤「${node.label}」绑定的网站账号「${bound.alias}」登录态已过期，请重新登录`,
            action: { kind: 'open-accounts', profileKey: bound.profileKey },
          });
        }
        continue;
      }

      accountBlocks.push(...unboundAccountFindings(node, accounts));
    }
  } else {
    for (const node of graph.nodes) {
      if (!isStepNode(node) || node.kind !== 'skill') continue;
      const skill = skillForStep(node, skills);
      if (skill === undefined) continue;
      if (!skillDeclaresBrowserTools(skill.allowedTools)) continue;

      const rawKey = node.config.browserProfileKey;
      const profileKey = typeof rawKey === 'string' ? rawKey.trim() : '';
      // Browser steps run without any pre-bound account: login state is matched and reused by
      // site domain at run time, and a login wall pauses for the operator in place. An explicit
      // binding that is missing or inactive is therefore only a gentle suggestion, never a block.
      if (profileKey === '') continue;
      const profile = browserProfiles.find((entry) => entry.profileKey === profileKey);
      if (profile === undefined) {
        browserSuggestions.push({
          id: `suggest:browser:${node.id}:missing-account`,
          severity: 'suggest',
          category: 'browser',
          title: '绑定的网站会话不存在',
          message: `步骤「${node.label}」绑定的网站会话不存在，仍可直接运行，运行时将忽略该绑定并按网站自动匹配`,
          action: { kind: 'open-accounts', profileKey },
        });
      } else if (profile.status !== 'active') {
        browserSuggestions.push({
          id: `suggest:browser:${node.id}:inactive-account`,
          severity: 'suggest',
          category: 'browser',
          title: '网站会话需重新登录',
          message: `步骤「${node.label}」绑定的网站会话「${profile.displayName}」尚未登录或已失效，仍可直接运行，遇到登录页时会提示你人工登录`,
          action: { kind: 'open-accounts', profileKey },
        });
      }
    }
  }

  if (proxy !== undefined) {
    for (const node of graph.nodes) {
      if (!isStepNode(node) || node.kind !== 'skill') continue;
      const skill = skillForStep(node, skills);
      if (skill === undefined) continue;
      if (!skillDeclaresBrowserTools(skill.allowedTools)) continue;
      const findings = proxyFindings(node, proxy);
      proxyBlocks.push(...findings.blocks);
      proxySuggestions.push(...findings.suggestions);
    }
  }

  const blocks = [
    ...structureBlocks,
    ...typeBlocks,
    ...skillBlocks,
    ...modelBlocks,
    ...accountBlocks,
    ...proxyBlocks,
  ];
  const sharedSuggestions =
    input.blackboard === undefined ? [] : sharedSettingsSuggestions(input.blackboard);
  const suggestions = [
    ...typeSuggestions,
    ...sharedSuggestions,
    ...browserSuggestions,
    ...accountSuggestions,
    ...proxySuggestions,
  ];

  const blockedEdgeIds: string[] = [];
  const seenEdges = new Set<string>();
  for (const block of blocks) {
    if (block.action?.kind !== 'focus') continue;
    for (const edgeId of block.action.edgeIds) {
      if (seenEdges.has(edgeId)) continue;
      seenEdges.add(edgeId);
      blockedEdgeIds.push(edgeId);
    }
  }

  return { blocks, suggestions, blockedEdgeIds };
}
