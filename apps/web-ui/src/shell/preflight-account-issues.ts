import type {
  BrowserAccountEnvironment,
  EnvironmentVariableMeta,
  GraphIR,
  GraphMutation,
  PreflightBrowserAccount,
  PreflightItem,
  PreflightReport,
  StepNode,
} from '@secondloop/core';

/**
 * The data the pre-run environment confirmation (Issue #47 3A) needs, derived from the
 * generic {@link PreflightReport} plus the workspace's named accounts and environment
 * variables.
 *
 * Kept out of `App.tsx` so the "what does the operator still have to decide?" question is one
 * pure function that can be tested without a browser. Nothing here talks to the network.
 */

/** One account the operator may pick for an ambiguous site. */
export interface AccountCandidate {
  profileKey: string;
  alias: string;
  status: 'active' | 'expired' | 'pending_login';
  lastVerifiedAt?: string;
  description?: string;
}

/** The ambiguous multi-account findings for one browser step / site. */
export interface AccountSelectionGroup {
  nodeId: string;
  stepLabel: string;
  domain: string;
  candidates: AccountCandidate[];
}

/** A referenced environment variable that is still a placeholder or missing entirely. */
export interface EnvIssue {
  key: string;
  kind: 'plain' | 'secret';
  status: 'pending' | 'unfilled' | 'missing';
}

/** A bound website account whose login state is not usable, so the run cannot start yet. */
export interface LoginIssue {
  profileKey: string;
  alias: string;
  status: 'pending_login' | 'expired';
}

export interface AccountPreflightModel {
  groups: AccountSelectionGroup[];
  envIssues: EnvIssue[];
  loginIssues: LoginIssue[];
}

/** A step bound to an account that still needs the operator to log in. */
const LOGIN_SUGGESTION_MARKERS = [':account-pending-login', ':account-expired'] as const;

/** The id core uses for the blocking 3A ambiguity item (`block:browser:<node>:account-ambiguous:<domain>`). */
export function isAccountAmbiguousBlock(item: PreflightItem): boolean {
  return item.id.startsWith('block:browser:') && item.id.includes(':account-ambiguous:');
}

/** The id core uses for a bound account that needs re-login (`suggest:browser:<node>:account-…`). */
export function isLoginAccountSuggestion(item: PreflightItem): boolean {
  return LOGIN_SUGGESTION_MARKERS.some((marker) => item.id.includes(marker));
}

/** Pull the step id and registrable domain out of an ambiguous-account block id. */
export function accountBlockTarget(
  item: PreflightItem,
): { nodeId: string; domain: string } | null {
  const prefix = 'block:browser:';
  const marker = ':account-ambiguous:';
  if (!item.id.startsWith(prefix)) return null;
  const rest = item.id.slice(prefix.length);
  const markerIndex = rest.indexOf(marker);
  if (markerIndex === -1) return null;
  const nodeId = rest.slice(0, markerIndex);
  const domain = rest.slice(markerIndex + marker.length);
  if (nodeId === '' || domain === '') return null;
  return { nodeId, domain };
}

/** The shape {@link PreflightBrowserAccount} needs, projected off a named account row. */
export function toPreflightAccount(account: BrowserAccountEnvironment): PreflightBrowserAccount {
  return {
    profileKey: account.profileKey,
    alias: account.alias,
    domainBindings: account.domainBindings,
    status: account.status,
    legacyAuto: account.legacyAuto,
  };
}

function toCandidate(account: BrowserAccountEnvironment): AccountCandidate {
  return {
    profileKey: account.profileKey,
    alias: account.alias,
    status: account.status,
    ...(account.lastVerifiedAt === undefined ? {} : { lastVerifiedAt: account.lastVerifiedAt }),
    ...(account.description === undefined ? {} : { description: account.description }),
  };
}

/**
 * Whether an account belongs to a registrable/host domain (P1-3). Legacy `auto.<domain>` rows
 * count through their profileKey even with an empty `domainBindings`.
 */
function accountCoversDomain(account: BrowserAccountEnvironment, domain: string): boolean {
  const hosts: string[] = [...account.domainBindings];
  if (account.legacyAuto && account.profileKey.startsWith('auto.')) {
    hosts.push(account.profileKey.slice('auto.'.length));
  }
  const wanted = domain.trim().toLowerCase();
  return hosts.some((host) => {
    const clean = host
      .trim()
      .toLowerCase()
      .replace(/^\*\./u, '')
      .replace(/^https?:\/\//u, '')
      .replace(/\/.*$/u, '');
    return clean === wanted || clean.endsWith(`.${wanted}`);
  });
}

/** `{{env:KEY}}` references in a step's free text. Mirrors the executor's token scanner. */
const ENV_TOKEN = /\{\{\s*env:([A-Za-z0-9_]+)\s*\}\}/gu;

function scanEnvTokens(text: string, out: Set<string>): void {
  ENV_TOKEN.lastIndex = 0;
  let match = ENV_TOKEN.exec(text);
  while (match !== null) {
    const key = match[1];
    if (key !== undefined && key !== '') out.add(key);
    match = ENV_TOKEN.exec(text);
  }
}

function scanValueForEnvKeys(value: unknown, out: Set<string>): void {
  if (typeof value === 'string') {
    scanEnvTokens(value, out);
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) scanValueForEnvKeys(entry, out);
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const entry of Object.values(value as Record<string, unknown>)) {
      scanValueForEnvKeys(entry, out);
    }
  }
}

/**
 * Every environment key the graph actually reaches for, plus the declared kind when the step
 * pinned it explicitly through `config.envBindings`.
 */
export function collectReferencedEnvKeys(graph: GraphIR): Map<string, 'plain' | 'secret' | undefined> {
  const keys = new Map<string, 'plain' | 'secret' | undefined>();
  for (const node of graph.nodes) {
    if (node.nodeType !== 'step') continue;
    const step = node as StepNode;
    const config = step.config ?? {};
    const bindings = config['envBindings'];
    if (bindings !== null && typeof bindings === 'object' && !Array.isArray(bindings)) {
      for (const [key, candidate] of Object.entries(bindings as Record<string, unknown>)) {
        if (key === '') continue;
        const kind =
          candidate !== null &&
          typeof candidate === 'object' &&
          (candidate as { kind?: unknown }).kind === 'secret'
            ? 'secret'
            : 'plain';
        keys.set(key, kind);
      }
    }
    const referenced = new Set<string>();
    scanValueForEnvKeys(config, referenced);
    for (const key of referenced) if (!keys.has(key)) keys.set(key, undefined);
  }
  return keys;
}

/**
 * Referenced variables whose stored row is still a placeholder, whose value is unfilled, or
 * which has no stored row at all. Unrelated variables are ignored, so an unused pending
 * placeholder never nags.
 */
export function computeEnvIssues(
  graph: GraphIR,
  variables: readonly EnvironmentVariableMeta[],
): EnvIssue[] {
  const byKey = new Map(variables.map((variable) => [variable.key, variable]));
  const issues: EnvIssue[] = [];
  for (const [key, declaredKind] of collectReferencedEnvKeys(graph)) {
    const meta = byKey.get(key);
    if (meta === undefined) {
      issues.push({ key, kind: declaredKind ?? 'secret', status: 'missing' });
      continue;
    }
    if (meta.status === 'pending' || meta.filled === false) {
      issues.push({
        key,
        kind: meta.kind,
        status: meta.status === 'pending' ? 'pending' : 'unfilled',
      });
    }
  }
  return issues;
}

function buildLoginIssues(
  report: PreflightReport,
  accounts: readonly BrowserAccountEnvironment[],
): LoginIssue[] {
  const byKey = new Map(accounts.map((account) => [account.profileKey, account]));
  const issues = new Map<string, LoginIssue>();
  for (const suggestion of report.suggestions) {
    if (!isLoginAccountSuggestion(suggestion)) continue;
    const profileKey =
      suggestion.action?.kind === 'open-accounts' ? suggestion.action.profileKey : undefined;
    if (profileKey === undefined || issues.has(profileKey)) continue;
    const account = byKey.get(profileKey);
    issues.set(profileKey, {
      profileKey,
      alias: account?.alias ?? profileKey,
      status: suggestion.id.includes(':account-pending-login') ? 'pending_login' : 'expired',
    });
  }
  return [...issues.values()];
}

/** How the pre-run choice is committed: durable draft edits vs a this-run-only override. */
export interface AccountSelectionPlan {
  /** `updateStep` mutations that persist a selected account as the workflow default. */
  mutations: GraphMutation[];
  /** Per-run overrides (step node id → profileKey) for the "this run only" choices. */
  overrides: Record<string, string>;
}

/**
 * Split the dialog's confirmed choices into durable edits and this-run overrides.
 *
 * The 3A contract has two distinct outcomes:
 * - 「同时保存为本工作流的默认账号」 checked → write the account into the step's
 *   `config.browserProfileKey` (the durable default, matching the old behaviour);
 * - unchecked → apply only to this run via `StartRunRequest.accountSelections`, leaving the
 *   draft untouched.
 *
 * Kept as a pure function so the branch is tested without mounting the whole workbench.
 */
export function planAccountSelections(
  graph: GraphIR,
  selections: readonly { nodeId: string; profileKey: string; saveAsDefault: boolean }[],
): AccountSelectionPlan {
  const mutations: GraphMutation[] = [];
  const overrides: Record<string, string> = {};
  for (const selection of selections) {
    const profileKey = selection.profileKey.trim();
    if (profileKey === '') continue;
    const node = graph.nodes.find((candidate) => candidate.id === selection.nodeId);
    if (node === undefined || node.nodeType !== 'step') continue;
    if (selection.saveAsDefault) {
      mutations.push({
        kind: 'updateStep',
        nodeId: selection.nodeId,
        patch: { config: { ...(node.config ?? {}), browserProfileKey: profileKey } },
      });
    } else {
      overrides[selection.nodeId] = profileKey;
    }
  }
  return { mutations, overrides };
}

/**
 * Build the confirmation model from the pre-run report and the environment rows.
 *
 * `accounts` may be empty: the env findings are still derived from `variables`, and any 3A
 * ambiguity simply cannot exist without account metadata.
 */
export function buildAccountPreflight(args: {
  report: PreflightReport;
  graph: GraphIR;
  accounts: readonly BrowserAccountEnvironment[];
  variables: readonly EnvironmentVariableMeta[];
}): AccountPreflightModel {
  const { report, graph, accounts, variables } = args;
  const groups: AccountSelectionGroup[] = [];

  for (const block of report.blocks) {
    if (!isAccountAmbiguousBlock(block)) continue;
    const target = accountBlockTarget(block);
    if (target === null) continue;
    const aliases = block.candidates ?? [];
    const aliasOrder = new Map(aliases.map((alias, index) => [alias, index]));
    // P1-3: strictly scope candidates to accounts bound to THIS block's domain, so a same-named
    // account on another site can never be chosen from (or leak into) this dialog.
    let candidates = accounts.filter(
      (account) =>
        accountCoversDomain(account, target.domain) &&
        (aliasOrder.size === 0 || aliasOrder.has(account.alias)),
    );
    if (candidates.length === 0) {
      candidates = accounts.filter((account) => accountCoversDomain(account, target.domain));
    }
    candidates.sort((a, b) => {
      const ai = aliasOrder.get(a.alias) ?? aliases.length;
      const bi = aliasOrder.get(b.alias) ?? aliases.length;
      return ai - bi;
    });
    const node = graph.nodes.find((candidate) => candidate.id === target.nodeId);
    groups.push({
      nodeId: target.nodeId,
      stepLabel: node !== undefined && node.nodeType === 'step' ? node.label : target.nodeId,
      domain: target.domain,
      candidates: candidates.map(toCandidate),
    });
  }

  return {
    groups,
    envIssues: computeEnvIssues(graph, variables),
    loginIssues: buildLoginIssues(report, accounts),
  };
}
