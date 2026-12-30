import { useCallback, useEffect, useState, type JSX } from 'react';
import type {
  ProxyGlobalSettingsInput,
  ProxyGlobalSettingsView,
  ProxyNodeInput,
  ProxyNodeView,
  ProxyPoolView,
} from '@secondloop/core';
import {
  clearProxyTrust,
  createProxyNode,
  createProxyPool,
  deleteProxyNode,
  deleteProxyPool,
  getProxyOverview,
  putProxyRules,
  putProxySettings,
  testProxyNode,
  testProxyPool,
  updateProxyNode,
  updateProxyPool,
  type ProxyOverviewResponse,
  type ProxyPoolInput,
  type ProxyPoolTestResult,
  type ProxyRuleInput,
} from '../api.js';
import { ConfirmDialog } from './ConfirmDialog.js';
import { Icon } from '../icons/Icon.js';
import { isDesktopRuntime } from '../desktop/bridge.js';
import { AddProxyButton, ProxyNodeCard, ProxyPoolCard } from './ProxyCard.js';
import { ProxyNodeFormModal } from './ProxyNodeFormModal.js';
import { ProxyPoolFormModal } from './ProxyPoolFormModal.js';
import { AntiBotRulesSection } from './AntiBotRulesSection.js';
import { AntiBotSwitch } from './AntiBotSwitch.js';
import {
  DANGLING_EGRESS_LABEL,
  REMOTE_DNS_NOTICE,
  SIDECAR_BADGE,
  danglingEgressFor,
  describeProxyError,
  egressLabel,
  egressOptionValue,
  parseEgressOption,
  requiresTunnelCore,
  type ProxyProbe,
} from './antibot-utils.js';

/**
 * 设置中心 · 网络代理与反爬 (Issue #57 M4b).
 *
 * The section's own read is `GET /api/proxy/overview` — the policy, every node, every pool,
 * every rule and every site's device-trust state in **one** request. Every control then does a
 * local refresh of that same snapshot, so four independently-loading panels can never disagree
 * about which node exists (the frozen spec's "no read races" requirement).
 *
 * Pixel-wise it follows the Stitch design (`docs/design/8206e701….html` light /
 * `e11c3e51….html` dark): 960px column, the global-policy bar, the filtered card list with its
 * two add buttons, and the per-domain rules table. Every colour is a semantic token, so the two
 * screens are one markup.
 */
export type ProxyListFilter = 'all' | 'single' | 'pool';

const FILTERS: readonly { value: ProxyListFilter; label: string }[] = [
  { value: 'all', label: '全部' },
  { value: 'single', label: '单个代理' },
  { value: 'pool', label: '代理池' },
];

const SELECT_CLASS =
  'h-[30px] rounded-lg border border-border bg-surface px-2.5 font-body-sm text-body-sm text-text-primary focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15 disabled:cursor-not-allowed disabled:opacity-50';

type PendingDelete =
  | { kind: 'node'; id: string; name: string }
  | { kind: 'pool'; id: string; name: string };

type NodeFormState = { mode: 'create' } | { mode: 'edit'; node: ProxyNodeView };
type PoolFormState = { mode: 'create' } | { mode: 'edit'; pool: ProxyPoolView };

/**
 * One row of the global select: the stored value (when its target is gone), 本机直连, then every
 * node, then every pool.
 *
 * A native `<select>` whose value matches no option renders the first one instead, which would
 * show a deleted default as 「本机直连」 — a false statement about the operator's egress. The
 * dangling value therefore gets its own disabled option, and the policy bar adds a danger-toned
 * hint next to it.
 */
function defaultEgressOptions(
  overview: ProxyOverviewResponse,
  localOnly = false,
): JSX.Element {
  const dangling = danglingEgressFor(
    egressOptionValue(overview.settings.defaultEgress),
    overview.nodes,
    overview.pools,
  );
  return (
    <>
      {dangling === null ? null : (
        <option value={egressOptionValue(overview.settings.defaultEgress)} disabled>
          {DANGLING_EGRESS_LABEL}
        </option>
      )}
      <option value="direct">本机直连（不使用代理）</option>
      {overview.nodes.length === 0 ? null : (
        <optgroup label="单个代理">
          {overview.nodes.map((node) => (
            <option
              key={node.id}
              value={egressOptionValue({ kind: 'node', targetId: node.id })}
              disabled={localOnly}
            >
              {node.name}
            </option>
          ))}
        </optgroup>
      )}
      {overview.pools.length === 0 ? null : (
        <optgroup label="代理池">
          {overview.pools.map((pool) => (
            <option
              key={pool.id}
              value={egressOptionValue({ kind: 'pool', targetId: pool.id })}
              disabled={localOnly}
            >
              {pool.name}
            </option>
          ))}
        </optgroup>
      )}
    </>
  );
}

/** The pool/probe bookkeeping key for one card. */
function cardKey(kind: 'node' | 'pool', id: string): string {
  return `${kind}:${id}`;
}

export function AntiBotSettings(): JSX.Element {
  const [overview, setOverview] = useState<ProxyOverviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [filter, setFilter] = useState<ProxyListFilter>('all');
  const [probes, setProbes] = useState<Record<string, ProxyProbe>>({});
  const [poolProbes, setPoolProbes] = useState<Record<string, ProxyPoolTestResult>>({});
  const [probing, setProbing] = useState<Record<string, boolean>>({});
  const [nodeForm, setNodeForm] = useState<NodeFormState | null>(null);
  const [poolForm, setPoolForm] = useState<PoolFormState | null>(null);
  const [pendingDelete, setPendingDelete] = useState<PendingDelete | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [maxConcurrencyDraft, setMaxConcurrencyDraft] = useState('');
  const [maxConcurrencyError, setMaxConcurrencyError] = useState<string | null>(null);

  const load = useCallback(async (quiet = false) => {
    if (!quiet) setLoading(true);
    setError(null);
    try {
      setOverview(await getProxyOverview());
    } catch (cause) {
      setError(describeProxyError(cause));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const persistedMaxConcurrency = overview?.settings.browserMaxConcurrency;
  useEffect(() => {
    setMaxConcurrencyDraft(
      persistedMaxConcurrency === undefined || persistedMaxConcurrency === null
        ? ''
        : String(persistedMaxConcurrency),
    );
    setMaxConcurrencyError(null);
  }, [overview?.settings.workspaceId, persistedMaxConcurrency]);

  /** Run one mutation, then re-read the snapshot it changed. Errors stay in the banner. */
  const run = useCallback(
    async (action: () => Promise<void>) => {
      setBusy(true);
      setError(null);
      try {
        await action();
        await load(true);
      } catch (cause) {
        setError(describeProxyError(cause));
      } finally {
        setBusy(false);
      }
    },
    [load],
  );

  const saveGlobalSettings = useCallback(
    async (patch: ProxyGlobalSettingsInput) => {
      if (overview === null) return;
      const previous: ProxyGlobalSettingsView = overview.settings;
      // Optimistic: the switch flips now, the server's echo replaces it in a round trip.
      setOverview({ ...overview, settings: { ...previous, ...patch } });
      setBusy(true);
      setError(null);
      try {
        const saved = await putProxySettings(patch);
        setOverview((current) => (current === null ? current : { ...current, settings: saved }));
      } catch (cause) {
        setOverview((current) => (current === null ? current : { ...current, settings: previous }));
        setError(describeProxyError(cause));
      } finally {
        setBusy(false);
      }
    },
    [overview],
  );

  /**
   * Persist one node from the form.
   *
   * Unlike the card actions this one **rethrows**: the form decides whether to close, and an
   * inline error inside it is what keeps a half-filled form from being thrown away by a 400.
   */
  const saveNode = useCallback(
    async (request: ProxyNodeInput) => {
      setBusy(true);
      setError(null);
      try {
        if (nodeForm !== null && nodeForm.mode === 'edit') {
          await updateProxyNode(nodeForm.node.id, request);
        } else {
          await createProxyNode(request);
        }
        await load(true);
      } catch (cause) {
        const message = describeProxyError(cause);
        setError(message);
        throw new Error(message);
      } finally {
        setBusy(false);
      }
    },
    [load, nodeForm],
  );

  const toggleNode = useCallback(
    (node: ProxyNodeView) => {
      void run(async () => {
        await updateProxyNode(node.id, {
          name: node.name,
          protocol: node.protocol,
          host: node.host,
          port: node.port,
          remoteDns: node.remoteDns,
          tags: node.tags,
          enabled: !node.enabled,
        });
      });
    },
    [run],
  );

  const savePool = useCallback(
    async (request: ProxyPoolInput) => {
      setBusy(true);
      setError(null);
      try {
        if (poolForm !== null && poolForm.mode === 'edit') {
          await updateProxyPool(poolForm.pool.id, request);
        } else {
          await createProxyPool(request);
        }
        await load(true);
      } catch (cause) {
        const message = describeProxyError(cause);
        setError(message);
        throw new Error(message);
      } finally {
        setBusy(false);
      }
    },
    [load, poolForm],
  );

  const togglePool = useCallback(
    (pool: ProxyPoolView) => {
      void run(async () => {
        await updateProxyPool(pool.id, {
          name: pool.name,
          mode: pool.mode,
          strategy: pool.strategy,
          stickyWindowSec: pool.stickyWindowSec,
          onNodeFailure: pool.onNodeFailure,
          enabled: !pool.enabled,
          ...(pool.templateNodeId === undefined ? {} : { templateNodeId: pool.templateNodeId }),
          ...(pool.sessionUsernameTemplate === undefined
            ? {}
            : { sessionUsernameTemplate: pool.sessionUsernameTemplate }),
          nodes: pool.nodes.map((member) => ({ nodeId: member.nodeId, weight: member.weight })),
        });
      });
    },
    [run],
  );

  /** Probe from inside the edit modal: the result comes back to the caller as well. */
  const testNodeNow = useCallback(
    async (node: ProxyNodeView) => {
      const result = await testProxyNode(node.id);
      setProbes((current) => ({ ...current, [cardKey('node', node.id)]: result }));
      void load(true);
      return result;
    },
    [load],
  );

  const probeNode = useCallback(
    async (node: ProxyNodeView) => {
      const key = cardKey('node', node.id);
      setProbing((current) => ({ ...current, [key]: true }));
      setError(null);
      try {
        const result = await testProxyNode(node.id);
        setProbes((current) => ({ ...current, [key]: result }));
        await load(true);
      } catch (cause) {
        setError(describeProxyError(cause));
      } finally {
        setProbing((current) => ({ ...current, [key]: false }));
      }
    },
    [load],
  );

  const probePool = useCallback(
    async (pool: ProxyPoolView) => {
      const key = cardKey('pool', pool.id);
      setProbing((current) => ({ ...current, [key]: true }));
      setError(null);
      try {
        const result = await testProxyPool(pool.id);
        setPoolProbes((current) => ({ ...current, [key]: result }));
        await load(true);
      } catch (cause) {
        setError(describeProxyError(cause));
      } finally {
        setProbing((current) => ({ ...current, [key]: false }));
      }
    },
    [load],
  );

  const saveRules = useCallback(
    (next: ProxyRuleInput[]) => {
      void run(async () => {
        await putProxyRules(next);
      });
    },
    [run],
  );

  const clearTrust = useCallback(
    (domain: string) => {
      void run(async () => {
        await clearProxyTrust(domain);
      });
    },
    [run],
  );

  const resetLocalOnlyEgress = useCallback(() => {
    if (overview === null) return;
    void run(async () => {
      await putProxySettings({ defaultEgress: { kind: 'direct' } });
      const domainRules = overview.rules.filter((rule) => rule.scope === 'domain');
      if (domainRules.length > 0) {
        // P1-15: only enabled non-direct rows are rewritten to local direct; already-disabled
        // rules stay byte-for-byte untouched so the reset never re-enables or rewrites them.
        let changed = false;
        const next: ProxyRuleInput[] = domainRules.map((rule) => {
          if (!rule.enabled || rule.targetKind === 'direct') {
            return {
              id: rule.id,
              scope: rule.scope,
              pattern: rule.pattern,
              targetKind: rule.targetKind,
              targetId: rule.targetId ?? null,
              humanizePacing: rule.humanizePacing,
              trustCookieDomains: rule.trustCookieDomains,
              enabled: rule.enabled,
            };
          }
          changed = true;
          return {
            id: rule.id,
            scope: rule.scope,
            pattern: rule.pattern,
            targetKind: 'direct',
            targetId: null,
            humanizePacing: rule.humanizePacing,
            trustCookieDomains: rule.trustCookieDomains,
            enabled: rule.enabled,
          };
        });
        if (changed) await putProxyRules(next);
      }
    });
  }, [overview, run]);

  const confirmDelete = useCallback(async () => {
    if (pendingDelete === null) return;
    setDeleting(true);
    try {
      if (pendingDelete.kind === 'node') await deleteProxyNode(pendingDelete.id);
      else await deleteProxyPool(pendingDelete.id);
      setPendingDelete(null);
      await load(true);
    } catch (cause) {
      setError(describeProxyError(cause));
    } finally {
      setDeleting(false);
    }
  }, [load, pendingDelete]);

  if (loading) {
    return (
      <div className="flex flex-col gap-4" data-antibot-settings="loading">
        <p className="font-body-sm text-body-sm text-text-secondary">正在读取代理与反爬设置…</p>
      </div>
    );
  }

  if (overview === null) {
    return (
      <div className="flex flex-col gap-4 pb-16" data-antibot-settings="error">
        <div className="flex flex-col gap-1">
          <h2 className="font-headline-md text-headline-md text-text-primary">网络代理与反爬</h2>
          <p className="font-body-sm text-body-sm text-text-secondary">
            管理多个代理与代理池，为不同网站分配稳定出口与防风控策略
          </p>
        </div>
        <div className="flex items-start gap-2 rounded-lg border border-danger/40 bg-danger-soft/50 px-3 py-2 font-body-sm text-body-sm text-danger-ink">
          <Icon name="error" size={15} className="mt-0.5 shrink-0" />
          <span className="min-w-0 flex-1 break-words">{error ?? '无法读取代理设置'}</span>
          <button type="button" className="shrink-0 underline" onClick={() => void load()}>
            重试
          </button>
        </div>
      </div>
    );
  }

  const settings = overview.settings;
  const defaultEgress = settings.defaultEgress;
  const defaultOption = egressOptionValue(defaultEgress);
  const danglingDefault = danglingEgressFor(defaultOption, overview.nodes, overview.pools);
  const concurrencyMin = settings.browserMaxConcurrencyMin ?? 1;
  const concurrencyMax = settings.browserMaxConcurrencyMax ?? 8;
  const effectiveConcurrency =
    settings.effectiveBrowserMaxConcurrency ?? settings.browserMaxConcurrency ?? 2;
  const memoryPerWindow = settings.estimatedMemoryMbPerWindow;
  const persistedConcurrencyText =
    settings.browserMaxConcurrency === undefined || settings.browserMaxConcurrency === null
      ? ''
      : String(settings.browserMaxConcurrency);
  const commitMaxConcurrency = (raw: string): void => {
    const trimmed = raw.trim();
    if (trimmed === '') {
      setMaxConcurrencyError(null);
      // Empty means "follow the deployment default", matching the hint below the input.
      // When an override was stored, clearing + blurring must persist null instead of
      // rejecting the empty value (Issue 159 R2 P2-9).
      if (persistedConcurrencyText !== '') {
        void saveGlobalSettings({ browserMaxConcurrency: null });
      }
      return;
    }
    if (trimmed === persistedConcurrencyText) {
      setMaxConcurrencyError(null);
      return;
    }
    const parsed = Number(trimmed);
    if (
      !Number.isInteger(parsed) ||
      parsed < concurrencyMin ||
      parsed > concurrencyMax
    ) {
      setMaxConcurrencyError(`请输入 ${String(concurrencyMin)}–${String(concurrencyMax)} 的整数`);
      return;
    }
    setMaxConcurrencyError(null);
    void saveGlobalSettings({ browserMaxConcurrency: parsed });
  };

  const visibleNodes = filter === 'pool' ? [] : overview.nodes;
  const visiblePools = filter === 'single' ? [] : overview.pools;
  const nothingConfigured = overview.nodes.length === 0 && overview.pools.length === 0;
  const nothingVisible = visibleNodes.length === 0 && visiblePools.length === 0;
  const localEgressOnly = overview.localEgressOnly === true || isDesktopRuntime();
  const legacyLocalEgress =
    localEgressOnly &&
    (overview.settings.defaultEgress.kind !== 'direct' ||
      overview.rules.some((rule) => rule.enabled && rule.targetKind !== 'direct'));

  return (
    <div className="flex flex-col gap-space-xl pb-16" data-antibot-settings="true">
      <div className="flex flex-col gap-1">
        <h2 className="font-headline-md text-headline-md text-text-primary">网络代理与反爬</h2>
        <p className="font-body-md text-body-md text-text-secondary">
          管理多个代理与代理池，为不同网站分配稳定出口与防风控策略
        </p>
      </div>

      {error === null ? null : (
        <div className="flex items-start gap-2 rounded-lg border border-danger/40 bg-danger-soft/50 px-3 py-2 font-body-sm text-body-sm text-danger-ink">
          <Icon name="error" size={15} className="mt-0.5 shrink-0" />
          <span className="min-w-0 flex-1 break-words">{error}</span>
          <button type="button" className="shrink-0 underline" onClick={() => void load()}>
            重试
          </button>
        </div>
      )}

      {localEgressOnly ? (
        <div
          role="status"
          data-antibot-local-egress-notice="true"
          className="flex flex-wrap items-center justify-between gap-space-sm rounded-lg border border-border bg-accent-soft/40 px-3 py-2 font-body-sm text-body-sm text-text-secondary"
        >
          <span className="flex min-w-0 items-center gap-2">
            <Icon name="info" size={15} className="shrink-0 text-accent-ink" />
            <span className="min-w-0" data-antibot-local-egress-copy="true">
              {legacyLocalEgress
                ? '检测到旧代理配置，请一键重置或清理后再运行本地浏览器'
                : '桌面端仅支持本机直连，代理与隧道转发已停用'}
            </span>
          </span>
          {legacyLocalEgress ? (
            <button
              type="button"
              data-antibot-reset-local-egress="true"
              disabled={busy}
              onClick={resetLocalOnlyEgress}
              className="inline-flex h-7 shrink-0 items-center rounded-lg border border-border bg-surface px-2.5 font-label-sm text-label-sm text-accent-ink transition-colors hover:bg-surface-sunken disabled:cursor-not-allowed disabled:opacity-40"
            >
              一键重置为本机直连
            </button>
          ) : null}
        </div>
      ) : null}

      {/* 顶部全局策略栏 */}
      <section className="flex flex-col gap-space-md" data-antibot-policy="true">
        <div className="flex flex-col gap-space-md rounded-xl border border-border bg-surface-raised px-space-lg py-space-md">
          <div className="flex flex-wrap items-center justify-between gap-space-lg">
            <div className="flex items-center gap-space-md">
              <label
                htmlFor="antibot-global-exit"
                className="shrink-0 font-label-md text-label-md text-text-primary"
              >
                全局默认出口
              </label>
              <select
                id="antibot-global-exit"
                value={defaultOption}
                disabled={busy}
                data-antibot-local-only={localEgressOnly ? 'true' : undefined}
                onChange={(event) => {
                  const parsed = parseEgressOption(event.target.value);
                  if (localEgressOnly && parsed.kind !== 'direct') return;
                  void saveGlobalSettings({ defaultEgress: parsed });
                }}
                className={SELECT_CLASS}
              >
                {defaultEgressOptions(overview, localEgressOnly)}
              </select>
              <span
                className={`font-mono-sm text-mono-sm ${
                  danglingDefault === null
                    ? defaultEgress.kind === 'direct'
                      ? 'text-text-secondary'
                      : 'text-accent-ink'
                    : 'text-danger-ink'
                }`}
                title={egressLabel(defaultEgress, overview)}
              >
                {defaultEgress.kind === 'direct' ? '直连' : '经代理'}
              </span>
              {danglingDefault === null ? null : (
                <span
                  data-antibot-dangling-default="true"
                  title="原默认出口已删除：在重新指定前，走默认出口的站点会明确报错（不会静默改走直连）"
                  className="inline-flex h-5 shrink-0 items-center rounded-lg bg-danger-soft/50 px-2 font-label-sm text-label-sm text-danger-ink"
                >
                  默认出口已删除，请重新指定
                </span>
              )}
            </div>

            <div className="flex items-center gap-space-md">
              <span className="font-label-md text-label-md text-text-primary">
                浏览器桌面隐身模式
              </span>
              <span
                data-antibot-stealth-badge={settings.headfulModeAck ? 'on' : 'off'}
                title="开启后，新建的浏览器会话将以独立可见窗口模式启动，降低站点误判；已运行会话不受影响"
                className={`inline-flex h-5 items-center gap-1 rounded-lg px-2 font-mono-sm text-mono-sm ${
                  settings.headfulModeAck
                    ? 'bg-success-soft/40 text-success-ink'
                    : 'bg-surface-sunken text-text-secondary'
                }`}
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    settings.headfulModeAck ? 'bg-success' : 'bg-text-muted'
                  }`}
                />
                <span>{settings.headfulModeAck ? '已开启' : '已关闭'}</span>
              </span>
              <AntiBotSwitch
                checked={settings.headfulModeAck}
                label="浏览器桌面隐身模式"
                disabled={busy}
                onChange={(next) => void saveGlobalSettings({ headfulModeAck: next })}
              />
            </div>

            <div className="flex items-center gap-space-md">
              <span className="font-label-md text-label-md text-text-primary">
                全局默认轻度拟人
              </span>
              <AntiBotSwitch
                checked={settings.humanizeDefault}
                label="全局默认轻度拟人"
                disabled={busy}
                onChange={(next) => void saveGlobalSettings({ humanizeDefault: next })}
              />
            </div>
          </div>
          <p className="font-label-sm text-label-sm text-text-secondary">
            开启后新建浏览器会话将使用真实桌面模式以降低风控；轻度拟人默认关闭，开启后对未单独配置的站点生效。
          </p>
          <div
            data-browser-max-concurrency="true"
            className="flex flex-col gap-1.5 border-t border-border/60 pt-space-md"
          >
            <div className="flex flex-wrap items-center gap-space-md">
              <label
                htmlFor="antibot-browser-max-concurrency"
                className="shrink-0 font-label-md text-label-md text-text-primary"
              >
                浏览器同时运行上限
              </label>
              <input
                id="antibot-browser-max-concurrency"
                data-browser-max-concurrency-input="true"
                type="number"
                min={concurrencyMin}
                max={concurrencyMax}
                step={1}
                inputMode="numeric"
                disabled={busy}
                value={maxConcurrencyDraft}
                placeholder={`部署默认（${String(effectiveConcurrency)}）`}
                onChange={(event) => {
                  setMaxConcurrencyDraft(event.target.value);
                  setMaxConcurrencyError(null);
                }}
                onBlur={(event) => commitMaxConcurrency(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    commitMaxConcurrency(event.currentTarget.value);
                  }
                }}
                className="h-[30px] w-20 rounded-lg border border-border bg-surface px-2.5 text-center font-mono-sm text-mono-sm text-text-primary focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15 disabled:cursor-not-allowed disabled:opacity-50"
              />
              <span className="font-label-sm text-label-sm text-text-secondary">个窗口</span>
              {settings.browserMaxConcurrency === undefined ||
              settings.browserMaxConcurrency === null ? null : (
                <button
                  type="button"
                  data-browser-max-concurrency-reset="true"
                  disabled={busy}
                  onClick={() => {
                    setMaxConcurrencyError(null);
                    setMaxConcurrencyDraft('');
                    void saveGlobalSettings({ browserMaxConcurrency: null });
                  }}
                  className="font-label-sm text-label-sm text-accent-ink hover:underline disabled:opacity-50"
                >
                  使用部署默认
                </button>
              )}
              <span className="font-label-sm text-label-sm text-text-secondary">
                当前生效：{String(effectiveConcurrency)} 个并发窗口
                {memoryPerWindow === undefined
                  ? ''
                  : ` · 每个窗口约占用 ${String(memoryPerWindow)} MB 内存`}
              </span>
            </div>
            <p className="font-label-sm text-label-sm leading-relaxed text-text-secondary">
              每多 1 个窗口约占 2GB 内存；留空时跟随部署默认（当前生效{' '}
              {String(effectiveConcurrency)} 个并发窗口），电脑内存充裕时调高可加快批量网页采集速度。
            </p>
            {maxConcurrencyError === null ? null : (
              <p role="alert" className="font-label-sm text-label-sm text-danger-ink">
                {maxConcurrencyError}
              </p>
            )}
          </div>
        </div>
      </section>

      {/* 代理列表 */}
      <section className="flex flex-col gap-space-md" data-antibot-list="true">
        <div className="flex flex-wrap items-center justify-between gap-space-md">
          <div className="inline-flex rounded-lg border border-border bg-surface-sunken p-0.5">
            {FILTERS.map((entry) => (
              <button
                key={entry.value}
                type="button"
                data-antibot-filter={entry.value}
                aria-pressed={filter === entry.value}
                onClick={() => setFilter(entry.value)}
                className={`rounded-lg px-3 py-1 font-label-md text-label-md transition-all ${
                  filter === entry.value
                    ? 'bg-surface text-text-primary shadow-sm'
                    : 'text-text-secondary hover:text-text-primary'
                }`}
              >
                {entry.label}
              </button>
            ))}
          </div>
          <div className="flex items-center gap-space-sm">
            <button
              type="button"
              data-antibot-action="add-pool"
              onClick={() => setPoolForm({ mode: 'create' })}
              className="h-7 rounded-lg border border-border bg-surface-raised px-3 font-label-md text-label-md text-text-primary transition-colors hover:bg-surface-sunken"
            >
              ＋ 新建代理池
            </button>
            <button
              type="button"
              data-antibot-action="add-node"
              onClick={() => setNodeForm({ mode: 'create' })}
              className="h-7 rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white transition-colors hover:bg-accent-solid-hover"
            >
              ＋ 添加代理
            </button>
          </div>
        </div>

        {nothingVisible ? (
          <div
            data-antibot-empty={nothingConfigured ? 'proxies' : 'filtered'}
            className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-border bg-surface-raised px-space-lg py-8 text-center"
          >
            {nothingConfigured ? (
              <>
                <p className="font-body-sm text-body-sm text-text-secondary">
                  暂未配置代理，当前所有网站默认使用本机直连
                </p>
                <AddProxyButton onClick={() => setNodeForm({ mode: 'create' })} />
              </>
            ) : (
              <>
                <p className="font-body-sm text-body-sm text-text-secondary">
                  当前筛选下暂无匹配的代理，切换到「全部」查看已配置的出口
                </p>
                <button
                  type="button"
                  onClick={() => setFilter('all')}
                  className="h-7 rounded-lg border border-border bg-surface px-3 font-label-md text-label-md text-text-primary transition-colors hover:bg-surface-sunken"
                >
                  查看全部
                </button>
              </>
            )}
          </div>
        ) : (
          <div className="flex flex-col gap-space-sm" data-antibot-cards="true">
            {visibleNodes.map((node) => {
              const key = cardKey('node', node.id);
              return (
                <ProxyNodeCard
                  key={node.id}
                  node={node}
                  isDefault={
                    defaultEgress.kind === 'node' && defaultEgress.targetId === node.id
                  }
                  probe={probes[key]}
                  probing={probing[key] === true}
                  busy={busy}
                  onTest={() => void probeNode(node)}
                  onEdit={() => setNodeForm({ mode: 'edit', node })}
                  onToggleEnabled={() => toggleNode(node)}
                  onDelete={() => setPendingDelete({ kind: 'node', id: node.id, name: node.name })}
                />
              );
            })}
            {visiblePools.map((pool) => {
              const key = cardKey('pool', pool.id);
              return (
                <ProxyPoolCard
                  key={pool.id}
                  pool={pool}
                  nodes={overview.nodes}
                  isDefault={
                    defaultEgress.kind === 'pool' && defaultEgress.targetId === pool.id
                  }
                  poolProbe={poolProbes[key]}
                  probing={probing[key] === true}
                  busy={busy}
                  onTest={() => void probePool(pool)}
                  onEdit={() => setPoolForm({ mode: 'edit', pool })}
                  onToggleEnabled={() => togglePool(pool)}
                  onDelete={() => setPendingDelete({ kind: 'pool', id: pool.id, name: pool.name })}
                />
              );
            })}
          </div>
        )}

        {overview.nodes.some((node) => node.remoteDns) ? (
          <p className="font-label-sm text-label-sm text-text-secondary">{REMOTE_DNS_NOTICE}</p>
        ) : null}
        {overview.nodes.some((node) => requiresTunnelCore(node.protocol)) ? (
          <p className="font-label-sm text-label-sm text-text-secondary">
            {SIDECAR_BADGE}：VLESS / VMess / SS-2022 / Hysteria2 由运维自行提供非 GPL 隧道核心，镜像默认不打包
          </p>
        ) : null}
      </section>

      <AntiBotRulesSection
        rules={overview.rules}
        nodes={overview.nodes}
        pools={overview.pools}
        trust={overview.trust}
        busy={busy}
        defaultEgress={defaultEgress}
        localEgressOnly={localEgressOnly}
        onSaveRules={saveRules}
        onClearTrust={clearTrust}
      />

      {nodeForm === null ? null : (
        <ProxyNodeFormModal
          mode={nodeForm.mode}
          {...(nodeForm.mode === 'edit'
            ? { node: nodeForm.node, onTest: () => testNodeNow(nodeForm.node) }
            : {})}
          onSubmit={saveNode}
          onClose={() => setNodeForm(null)}
        />
      )}
      {poolForm === null ? null : (
        <ProxyPoolFormModal
          mode={poolForm.mode}
          {...(poolForm.mode === 'edit' ? { pool: poolForm.pool } : {})}
          nodes={overview.nodes}
          onSubmit={savePool}
          onClose={() => setPoolForm(null)}
        />
      )}

      {pendingDelete === null ? null : (
        <ConfirmDialog
          title={`删除${pendingDelete.kind === 'node' ? '代理' : '代理池'}`}
          message={`将删除「${pendingDelete.name}」及其加密凭据。引用它的站点规则会改为不可用，需要重新指定出口。`}
          confirmLabel="删除"
          tone="danger"
          busy={deleting}
          error={null}
          onConfirm={() => void confirmDelete()}
          onCancel={() => setPendingDelete(null)}
        />
      )}
    </div>
  );
}