import { useState, type JSX } from 'react';
import type {
  ProxyEgressRef,
  ProxyNodeView,
  ProxyPoolView,
  ProxyRuleView,
} from '@secondloop/core';
import type { ProxyRuleInput, ProxyTrustView } from '../api.js';
import { Icon } from '../icons/Icon.js';
import { AntiBotSwitch } from './AntiBotSwitch.js';
import {
  DANGLING_EGRESS_LABEL,
  EGRESS_INHERIT,
  danglingEgressFor,
  egressOptionValue,
  normalizeSiteDomain,
  parseEgressOption,
  trustPresentation,
} from './antibot-utils.js';

/**
 * 「按网站反爬与路由规则」 — one row per domain, as the Stitch design draws it (Issue #57 M4b).
 *
 * The row's three controls map exactly onto the frozen `ProxyRuleView`: the egress select
 * (`跟随全局默认` means the row is removed, so `selectEgress` falls back to the workspace
 * default), the 轻度拟人操作 switch (`humanizePacing`, off by default so ordinary sites keep
 * their speed), and the device-trust cell, which shows when the site's encrypted trust state was
 * last written and offers 「清除信任态」.
 *
 * A binding whose node / pool has been deleted keeps its stored value on purpose: the option is
 * rendered disabled as 「已删除的出口（请重新指定）」 and the row turns danger-toned, so the select
 * never silently reads as 「跟随全局默认」 while the rule still points somewhere.
 */
export interface AntiBotRulesSectionProps {
  rules: readonly ProxyRuleView[];
  nodes: readonly ProxyNodeView[];
  pools: readonly ProxyPoolView[];
  trust: readonly ProxyTrustView[];
  busy: boolean;
  /** The workspace default egress, used as a new rule's initial binding. */
  defaultEgress: ProxyEgressRef;
  /** Desktop self-host mode: tunnels are unavailable, only direct egress is selectable. */
  localEgressOnly?: boolean;
  onSaveRules(next: ProxyRuleInput[]): void;
  onClearTrust(domain: string): void;
}

const FIELD_CLASS =
  'h-[30px] rounded-lg border border-border bg-surface px-2.5 font-body-sm text-body-sm text-text-primary placeholder:text-text-secondary focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15';
const ROW_BUTTON =
  'h-7 shrink-0 rounded-lg border border-border bg-surface-raised px-2.5 font-label-sm text-label-sm text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-40';

/** The egress select every rule row and the add form share. */
function EgressSelect(props: {
  value: string;
  nodes: readonly ProxyNodeView[];
  pools: readonly ProxyPoolView[];
  disabled: boolean;
  ariaLabel: string;
  includeInherit: boolean;
  localOnly?: boolean;
  onChange(value: string): void;
}): JSX.Element {
  const dangling = danglingEgressFor(props.value, props.nodes, props.pools);
  return (
    <select
      aria-label={props.ariaLabel}
      value={props.value}
      disabled={props.disabled}
      aria-invalid={dangling === null ? undefined : true}
      onChange={(event) => props.onChange(event.target.value)}
      data-antibot-egress-select="true"
      data-antibot-local-only={props.localOnly === true ? 'true' : undefined}
      className={`${FIELD_CLASS}${dangling === null ? '' : ' border-danger text-danger-ink'}`}
    >
      {dangling === null ? null : (
        <option value={props.value} disabled>
          {DANGLING_EGRESS_LABEL}
        </option>
      )}
      {props.includeInherit ? <option value={EGRESS_INHERIT}>跟随全局默认</option> : null}
      <option value="direct">本机直连</option>
      {props.nodes.length === 0 ? null : (
        <optgroup label="单个代理">
          {props.nodes.map((node) => (
            <option
              key={node.id}
              value={egressOptionValue({ kind: 'node', targetId: node.id })}
              disabled={props.localOnly === true}
            >
              {node.name}
            </option>
          ))}
        </optgroup>
      )}
      {props.pools.length === 0 ? null : (
        <optgroup label="代理池">
          {props.pools.map((pool) => (
            <option
              key={pool.id}
              value={egressOptionValue({ kind: 'pool', targetId: pool.id })}
              disabled={props.localOnly === true}
            >
              {pool.name}
            </option>
          ))}
        </optgroup>
      )}
    </select>
  );
}

/**
 * The wire shape of a rule, keeping the fields the row does not edit.
 *
 * `id` rides along for existing rows: the route keeps an unchanged rule savable (including one
 * whose node/pool was deleted) only when the incoming id matches the stored row *and* the target
 * reference is unchanged. Dropping it here made every UI save look like a brand-new dangling
 * target, which the server then rejected with a 400 — the end-to-end break this function fixes.
 */
function toRuleInput(rule: ProxyRuleView): ProxyRuleInput {
  return {
    id: rule.id,
    scope: rule.scope,
    pattern: rule.pattern,
    targetKind: rule.targetKind,
    targetId: rule.targetId,
    humanizePacing: rule.humanizePacing,
    trustCookieDomains: rule.trustCookieDomains,
    enabled: rule.enabled,
  };
}

/**
 * The egress a brand-new rule starts on.
 *
 * It is the workspace default — except when that default itself points at a deleted target, in
 * which case the draft starts on 本机直连 so a new rule can never be born dangling. Recomputed on
 * every open: the default can change in the policy bar after this section mounted, and reusing
 * a stale draft was the second half of the same review finding.
 */
function defaultDraftEgress(
  defaultEgress: ProxyEgressRef,
  nodes: readonly ProxyNodeView[],
  pools: readonly ProxyPoolView[],
  localOnly = false,
): string {
  if (localOnly) return 'direct';
  const initial = egressOptionValue(defaultEgress);
  return danglingEgressFor(initial, nodes, pools) === null ? initial : 'direct';
}

/** Apply one concrete egress onto a rule and hand the whole set back for a `PUT`. */
function withEgress(rule: ProxyRuleView, option: string): ProxyRuleInput {
  const egress = parseEgressOption(option);
  return {
    ...toRuleInput(rule),
    enabled: true,
    targetKind: egress.kind,
    targetId: egress.targetId ?? null,
  };
}

export function AntiBotRulesSection(props: AntiBotRulesSectionProps): JSX.Element {
  const domainRules = props.rules.filter((rule) => rule.scope === 'domain');
  const [adding, setAdding] = useState(false);
  const [draftDomain, setDraftDomain] = useState('');
  const [draftEgress, setDraftEgress] = useState(() =>
    defaultDraftEgress(props.defaultEgress, props.nodes, props.pools, props.localEgressOnly === true),
  );
  const [draftHumanize, setDraftHumanize] = useState(false);
  const [domainError, setDomainError] = useState<string | null>(null);

  /** Reset (and open) the add form: the egress must be the *current* default, never last time's. */
  const openAddForm = (): void => {
    setAdding(true);
    setDraftEgress(
      props.localEgressOnly === true
        ? 'direct'
        : defaultDraftEgress(props.defaultEgress, props.nodes, props.pools),
    );
    setDraftDomain('');
    setDraftHumanize(false);
    setDomainError(null);
  };

  const trustFor = (pattern: string): ProxyTrustView | undefined => {
    const bare = pattern.replace(/^\*\./u, '');
    return props.trust.find((entry) => entry.domain === bare || entry.domain === pattern);
  };

  const addRule = (): void => {
    const normalized = normalizeSiteDomain(draftDomain);
    if (!normalized.ok) {
      setDomainError(normalized.message);
      return;
    }
    if (domainRules.some((rule) => rule.pattern === normalized.domain)) {
      setDomainError('该站点已有规则，请直接修改现有行');
      return;
    }
    const egress =
      props.localEgressOnly === true
        ? { kind: 'direct' as const }
        : parseEgressOption(draftEgress);
    const next: ProxyRuleInput[] = [
      ...domainRules.map(toRuleInput),
      {
        scope: 'domain',
        pattern: normalized.domain,
        targetKind: egress.kind,
        targetId: 'targetId' in egress ? (egress.targetId ?? null) : null,
        humanizePacing: draftHumanize,
        enabled: true,
      },
    ];
    setAdding(false);
    setDraftDomain('');
    setDomainError(null);
    props.onSaveRules(next);
  };

  return (
    <section className="flex flex-col gap-space-md" data-antibot-rules="true">
      <div className="flex items-center justify-between gap-space-md">
        <h3 className="font-title-md text-title-md text-text-primary">按网站反爬与路由规则</h3>
        <button
          type="button"
          data-antibot-action="add-rule"
          disabled={props.busy}
          onClick={openAddForm}
          className="h-7 shrink-0 rounded-lg border border-border bg-surface-raised px-3 font-label-md text-label-md text-text-primary transition-colors hover:bg-surface-sunken disabled:cursor-not-allowed disabled:opacity-40"
        >
          ＋ 添加网站规则
        </button>
      </div>

      <p className="font-label-sm text-label-sm text-text-secondary">
        全局默认出口在上方「全局默认出口」统一配置；这里的「跟随全局默认」表示该站点没有独立规则。
      </p>

      {domainRules.length === 0 && !adding ? (
        <div
          data-antibot-empty="rules"
          className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-border bg-surface-raised px-space-lg py-6 text-center"
        >
          <p className="font-body-sm text-body-sm text-text-secondary">
            暂无站点专属规则，所有网站将遵循上方全局默认出口
          </p>
          <button
            type="button"
            onClick={openAddForm}
            className="h-7 rounded-lg border border-border bg-surface px-3 font-label-md text-label-md text-text-primary transition-colors hover:bg-surface-sunken"
          >
            ＋ 添加网站规则
          </button>
        </div>
      ) : (
        <div className="flex flex-col divide-y divide-border rounded-xl border border-border bg-surface-raised">
          {domainRules.map((rule) => {
            const trust = trustFor(rule.pattern);
            const trustState = trustPresentation(trust);
            const rowValue = rule.enabled
              ? egressOptionValue({
                  kind: rule.targetKind,
                  ...(rule.targetId === null ? {} : { targetId: rule.targetId }),
                })
              : EGRESS_INHERIT;
            const dangling = danglingEgressFor(rowValue, props.nodes, props.pools);
            return (
              <div
                key={rule.id}
                data-antibot-rule={rule.pattern}
                data-antibot-dangling-exit={dangling === null ? undefined : 'true'}
                className={`flex flex-wrap items-center justify-between gap-space-md px-space-lg py-space-md ${
                  dangling === null ? '' : 'bg-danger-soft/20'
                }`}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <span
                    className="w-44 truncate font-mono-md text-mono-md text-text-primary"
                    title={rule.pattern}
                  >
                    {rule.pattern}
                  </span>
                  {dangling === null ? null : (
                    <span
                      data-antibot-dangling-chip="true"
                      title="原出口已删除，规则仍指向它；请重新选择代理或代理池"
                      className="inline-flex h-5 shrink-0 items-center rounded-lg bg-danger-soft/50 px-2 font-label-sm text-label-sm text-danger-ink"
                    >
                      出口已删除
                    </span>
                  )}
                </span>
                <EgressSelect
                  value={rowValue}
                  nodes={props.nodes}
                  pools={props.pools}
                  disabled={props.busy}
                  ariaLabel={`${rule.pattern} 出口绑定`}
                  includeInherit
                  localOnly={props.localEgressOnly === true}
                  onChange={(value) => {
                    // 「跟随全局默认」 means *this site has no rule of its own* — the default
                    // egress lives in `/proxy/settings` only, so the row is removed rather than
                    // a second copy of the default being written here.
                    if (value === EGRESS_INHERIT) {
                      props.onSaveRules(
                        domainRules
                          .filter((candidate) => candidate.id !== rule.id)
                          .map(toRuleInput),
                      );
                      return;
                    }
                    if (props.localEgressOnly === true && parseEgressOption(value).kind !== 'direct') {
                      return;
                    }
                    props.onSaveRules(
                      domainRules.map((candidate) =>
                        candidate.id === rule.id ? withEgress(rule, value) : toRuleInput(candidate),
                      ),
                    );
                  }}
                />
                <div className="flex items-center gap-2">
                  <span className="font-body-sm text-body-sm text-text-secondary">轻度拟人操作</span>
                  <AntiBotSwitch
                    checked={rule.humanizePacing}
                    label={`${rule.pattern} 轻度拟人操作`}
                    disabled={props.busy}
                    onChange={(next) =>
                      props.onSaveRules(
                        domainRules.map((candidate) =>
                          candidate.id === rule.id
                            ? { ...toRuleInput(rule), humanizePacing: next }
                            : toRuleInput(candidate),
                        ),
                      )
                    }
                  />
                </div>
                <div className="ml-auto flex items-center gap-3">
                  <span
                    data-antibot-trust={trustState.tone}
                    title={trust?.expiresAt === null || trust?.expiresAt === undefined
                      ? undefined
                      : `到期时间：${trust.expiresAt}`}
                    className={`font-body-sm text-body-sm ${
                      trustState.tone === 'active'
                        ? 'text-success-ink'
                        : trustState.tone === 'stale'
                          ? 'text-warning-ink'
                          : 'text-text-secondary'
                    }`}
                  >
                    {trustState.label}
                  </span>
                  <button
                    type="button"
                    disabled={props.busy || trustState.tone === 'none'}
                    title={
                      trustState.tone === 'none'
                        ? '尚无设备信任态，先跑一次该站点或完成一次安全验证'
                        : undefined
                    }
                    onClick={() => props.onClearTrust(rule.pattern.replace(/^\*\./u, ''))}
                    className={ROW_BUTTON}
                  >
                    清除信任态
                  </button>
                  <button
                    type="button"
                    aria-label={`删除 ${rule.pattern} 规则`}
                    disabled={props.busy}
                    onClick={() =>
                      props.onSaveRules(
                        domainRules
                          .filter((candidate) => candidate.id !== rule.id)
                          .map(toRuleInput),
                      )
                    }
                    className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-text-secondary transition-colors hover:bg-danger-soft/50 hover:text-danger-ink disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <Icon name="delete" size={14} />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {adding ? (
        <div className="flex flex-col gap-2 rounded-xl border border-border bg-surface-raised px-space-lg py-space-md">
          <div className="flex flex-wrap items-center gap-space-sm">
            <input
              value={draftDomain}
              onChange={(event) => {
                setDraftDomain(event.target.value);
                setDomainError(null);
              }}
              placeholder="站点域名，例如 douyin.com"
              aria-label="站点域名"
              aria-invalid={domainError !== null}
              className={`${FIELD_CLASS} w-[220px] font-mono-sm`}
            />
            <EgressSelect
              value={draftEgress}
              nodes={props.nodes}
              pools={props.pools}
              disabled={false}
              ariaLabel="新规则出口绑定"
              includeInherit={false}
              localOnly={props.localEgressOnly === true}
              onChange={setDraftEgress}
            />
            <label className="inline-flex cursor-pointer select-none items-center gap-2">
              <input
                type="checkbox"
                checked={draftHumanize}
                onChange={(event) => setDraftHumanize(event.target.checked)}
                className="h-3.5 w-3.5 rounded border-border text-accent focus:ring-accent/15"
              />
              <span className="font-body-sm text-body-sm text-text-primary">轻度拟人操作</span>
            </label>
            <div className="ml-auto flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  setAdding(false);
                  setDraftDomain('');
                  setDomainError(null);
                }}
                className={ROW_BUTTON}
              >
                取消
              </button>
              <button
                type="button"
                onClick={addRule}
                className="h-7 rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white transition-colors hover:bg-accent-solid-hover"
              >
                添加规则
              </button>
            </div>
          </div>
          {domainError === null ? null : (
            <p role="alert" className="font-label-sm text-label-sm text-danger-ink">
              {domainError}
            </p>
          )}
        </div>
      ) : null}
    </section>
  );
}