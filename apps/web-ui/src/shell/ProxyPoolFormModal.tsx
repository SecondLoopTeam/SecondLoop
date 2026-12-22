import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import type {
  ProxyNodeView,
  ProxyOnNodeFailure,
  ProxyPoolMode,
  ProxyPoolStrategy,
  ProxyPoolView,
} from '@secondloop/core';
import { formatSessionTemplate } from '@secondloop/core';
import { Icon } from '../icons/Icon.js';
import type { ProxyPoolInput } from '../api.js';
import { DANGLING_NODE_LABEL, describeProxyError, protocolLabel } from './antibot-utils.js';
import { isTopEscapeScope, pushEscapeScope } from './modal-escape-scope.js';
import { useModalFocusTrap } from './useModalFocusTrap.js';

/**
 * Create / edit one proxy pool (Issue #57 M4b).
 *
 * Two modes, as the technical spec splits them:
 *
 * - **静态多节点（`static_nodes`）**: tick members of an existing node set, give each a weight,
 *   pick Rendezvous or round-robin, and decide what a node eviction does to the site's device
 *   trust (`switch_with_trust_invalidation` — switch and mark the trust stale — or `fail_run`).
 * - **动态粘性网关（`dynamic_template`）**: one gateway node plus a username template; the
 *   server substitutes `{session}` with the derived sticky id, and the form previews exactly
 *   that substitution so the operator sees the username that will be sent upstream.
 */
export interface ProxyPoolFormModalProps {
  mode: 'create' | 'edit';
  pool?: ProxyPoolView;
  nodes: readonly ProxyNodeView[];
  onSubmit(request: ProxyPoolInput): Promise<void>;
  onClose(): void;
}

const FIELD_CLASS =
  'h-[30px] w-full rounded-lg border border-border bg-surface px-space-sm font-body-sm text-body-sm text-text-primary placeholder:text-text-secondary focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15 disabled:opacity-50';
const LABEL_CLASS = 'font-label-sm text-label-sm text-text-secondary';

/** The sticky windows the select offers; the frozen default is one day. */
const WINDOW_OPTIONS: readonly { label: string; seconds: number }[] = [
  { label: '1 小时', seconds: 3600 },
  { label: '1 天（默认）', seconds: 86400 },
  { label: '7 天', seconds: 604800 },
];

/** A sample sticky id for the `{session}` preview: the real one is 16 hex characters. */
const SAMPLE_SESSION = 'a1b2c3d4e5f6a7b8';

let poolFormScopeSeq = 0;

export function ProxyPoolFormModal(props: ProxyPoolFormModalProps) {
  const { mode, pool, nodes } = props;
  const [name, setName] = useState(pool?.name ?? '');
  const [poolMode, setPoolMode] = useState<ProxyPoolMode>(pool?.mode ?? 'static_nodes');
  const [weights, setWeights] = useState<Record<string, number>>(() => {
    const initial: Record<string, number> = {};
    for (const member of pool?.nodes ?? []) initial[member.nodeId] = member.weight;
    return initial;
  });
  const [strategy, setStrategy] = useState<ProxyPoolStrategy>(pool?.strategy ?? 'rendezvous');
  const [stickyWindowSec, setStickyWindowSec] = useState(pool?.stickyWindowSec ?? 86400);
  const [onNodeFailure, setOnNodeFailure] = useState<ProxyOnNodeFailure>(
    pool?.onNodeFailure ?? 'switch_with_trust_invalidation',
  );
  const [templateNodeId, setTemplateNodeId] = useState(pool?.templateNodeId ?? '');
  const [sessionTemplate, setSessionTemplate] = useState(
    pool?.sessionUsernameTemplate ?? 'user-session-{session}',
  );
  const [formError, setFormError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const panelRef = useRef<HTMLDivElement>(null);
  useModalFocusTrap(panelRef);
  const scopeRef = useRef(`proxy-pool-form-${String((poolFormScopeSeq += 1))}`);
  const closeRef = useRef(props.onClose);
  closeRef.current = props.onClose;

  useEffect(() => {
    const scope = scopeRef.current;
    const release = pushEscapeScope(scope);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (!isTopEscapeScope(scope)) return;
      event.preventDefault();
      if (!submitting) closeRef.current();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      release();
    };
  }, [submitting]);

  const selectedNodeIds = useMemo(() => Object.keys(weights), [weights]);
  /**
   * Members / gateway the pool still references although the node was deleted.
   *
   * They are kept in the form state on purpose: the pool must stay savable (the server validates
   * only the targets that actually changed), so an unrelated edit — renaming the pool, flipping
   * `onNodeFailure` — resubmits them untouched. The UI just has to *show* them instead of
   * pretending they never existed: a `<select>` whose value matches no option would otherwise
   * render the placeholder, and the member list would silently hide the dangling rows.
   */
  const knownNodeIds = useMemo(() => new Set(nodes.map((node) => node.id)), [nodes]);
  const danglingMemberIds = selectedNodeIds.filter((nodeId) => !knownNodeIds.has(nodeId));
  const danglingGateway =
    templateNodeId !== '' && !knownNodeIds.has(templateNodeId) ? templateNodeId : null;
  const preview = useMemo(
    () => formatSessionTemplate(sessionTemplate, SAMPLE_SESSION),
    [sessionTemplate],
  );

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    setFormError(null);
    if (name.trim() === '') {
      setFormError('请填写代理池名称');
      return;
    }
    if (poolMode === 'static_nodes' && selectedNodeIds.length === 0) {
      setFormError('请至少勾选一个代理节点');
      return;
    }
    if (poolMode === 'dynamic_template' && templateNodeId === '') {
      setFormError('请选择一个网关节点');
      return;
    }
    if (poolMode === 'dynamic_template' && !sessionTemplate.includes('{session}')) {
      setFormError('会话粘性模板需包含 {session} 占位符');
      return;
    }
    const request: ProxyPoolInput = {
      name: name.trim(),
      mode: poolMode,
      strategy,
      stickyWindowSec,
      onNodeFailure,
      enabled: pool?.enabled ?? true,
      ...(poolMode === 'static_nodes'
        ? {
            nodes: selectedNodeIds.map((nodeId) => ({
              nodeId,
              weight: Math.max(1, Math.min(100, weights[nodeId] ?? 1)),
            })),
          }
        : {
            templateNodeId,
            sessionUsernameTemplate: sessionTemplate.trim(),
          }),
    };
    setSubmitting(true);
    try {
      await props.onSubmit(request);
      props.onClose();
    } catch (error) {
      setFormError(describeProxyError(error));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-text-primary/40 p-space-lg backdrop-blur-[2px]">
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="proxy-pool-form-title"
        className="flex max-h-[calc(100vh-48px)] w-full max-w-[600px] flex-col gap-space-md overflow-y-auto rounded-xl border border-border bg-surface p-space-lg modal-shadow"
      >
        <div className="flex items-start justify-between gap-space-md border-b border-border pb-space-md">
          <div className="flex flex-col gap-1">
            <h2
              id="proxy-pool-form-title"
              className="font-title-md text-title-md text-text-primary"
            >
              {mode === 'create' ? '新建代理池' : `编辑代理池 · ${pool?.name ?? ''}`}
            </h2>
            <p className="font-body-sm text-body-sm text-text-secondary">
              同一站点在同一粘性窗口内固定命中同一出口；全池不可用时明确报错，绝不静默改走本机直连
            </p>
          </div>
          <button
            type="button"
            aria-label="关闭"
            disabled={submitting}
            onClick={props.onClose}
            className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:outline-none disabled:opacity-40"
          >
            <Icon name="close" size={18} />
          </button>
        </div>

        <form noValidate onSubmit={(event) => void submit(event)} className="flex flex-col gap-space-md">
          <div className="grid grid-cols-12 gap-space-md">
            <div className="col-span-6 flex flex-col gap-1">
              <label htmlFor="proxy-pool-name" className={LABEL_CLASS}>
                代理池名称
              </label>
              <input
                id="proxy-pool-name"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="例如：国内住宅代理池"
                className={FIELD_CLASS}
              />
            </div>
            <div className="col-span-6 flex flex-col gap-1">
              <span className={LABEL_CLASS}>模式</span>
              <div className="inline-flex w-fit rounded-lg border border-border bg-surface-sunken p-0.5">
                {(
                  [
                    { value: 'static_nodes', label: '静态多节点' },
                    { value: 'dynamic_template', label: '动态粘性网关' },
                  ] as const
                ).map((option) => (
                  <button
                    key={option.value}
                    type="button"
                    data-pool-mode={option.value}
                    aria-pressed={poolMode === option.value}
                    onClick={() => {
                      setPoolMode(option.value);
                      setFormError(null);
                    }}
                    className={`rounded-lg px-2.5 py-1 font-label-sm text-label-sm transition-all ${
                      poolMode === option.value
                        ? 'bg-surface-raised text-text-primary shadow-sm'
                        : 'text-text-secondary hover:text-text-primary'
                    }`}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {poolMode === 'static_nodes' ? (
            <>
              <div className="flex flex-col gap-1">
                <span className={LABEL_CLASS}>成员节点与权重</span>
                {nodes.length === 0 && danglingMemberIds.length === 0 ? (
                  <p className="rounded-lg border border-border bg-surface-sunken px-2.5 py-2 font-body-sm text-body-sm text-text-secondary">
                    还没有可选的代理节点，请先在「添加代理」中创建
                  </p>
                ) : (
                  <div className="flex max-h-[220px] flex-col divide-y divide-border overflow-y-auto rounded-lg border border-border">
                    {danglingMemberIds.map((nodeId) => (
                      <div
                        key={nodeId}
                        data-pool-dangling-member={nodeId}
                        className="flex items-center justify-between gap-2 bg-danger-soft/20 px-2.5 py-1.5"
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <span
                            title="该代理节点已被删除；保存时原样保留，除非你主动移除"
                            className="inline-flex h-5 shrink-0 items-center rounded-lg bg-danger-soft/50 px-2 font-label-sm text-label-sm text-danger-ink"
                          >
                            已删除的代理
                          </span>
                          <span
                            className="truncate font-mono-sm text-mono-sm text-danger-ink"
                            title={nodeId}
                          >
                            {nodeId}
                          </span>
                        </span>
                        <button
                          type="button"
                          aria-label={`移除已删除的节点 ${nodeId}`}
                          onClick={() => {
                            setWeights((current) => {
                              const next = { ...current };
                              delete next[nodeId];
                              return next;
                            });
                            setFormError(null);
                          }}
                          className="h-6 shrink-0 rounded-lg border border-border bg-surface-raised px-2 font-label-sm text-label-sm text-danger-ink transition-colors hover:bg-danger-soft/50"
                        >
                          移除
                        </button>
                      </div>
                    ))}
                    {nodes.map((node) => {
                      const checked = weights[node.id] !== undefined;
                      return (
                        <label
                          key={node.id}
                          className="flex cursor-pointer items-center justify-between gap-2 px-2.5 py-1.5 hover:bg-surface-sunken"
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={(event) => {
                                setWeights((current) => {
                                  const next = { ...current };
                                  if (event.target.checked) next[node.id] = 1;
                                  else delete next[node.id];
                                  return next;
                                });
                                setFormError(null);
                              }}
                              className="h-3.5 w-3.5 rounded border-border text-accent focus:ring-accent/15"
                            />
                            <span className="truncate font-body-sm text-body-sm text-text-primary">
                              {node.name}
                            </span>
                            <span className="font-mono-sm text-mono-sm text-text-secondary">
                              {protocolLabel(node.protocol)} · {node.host}:{String(node.port)}
                            </span>
                          </span>
                          <span className="flex shrink-0 items-center gap-1">
                            <span className="font-label-sm text-label-sm text-text-secondary">
                              权重
                            </span>
                            <input
                              type="number"
                              min={1}
                              max={100}
                              value={String(weights[node.id] ?? 1)}
                              disabled={!checked}
                              aria-label={`${node.name} 权重`}
                              onChange={(event) => {
                                const parsed = Number(event.target.value);
                                setWeights((current) => ({
                                  ...current,
                                  [node.id]: Number.isFinite(parsed) ? parsed : 1,
                                }));
                              }}
                              className={`${FIELD_CLASS} w-[64px] text-right font-mono-sm`}
                            />
                          </span>
                        </label>
                      );
                    })}
                  </div>
                )}
              </div>
              <div className="grid grid-cols-12 gap-space-md">
                <div className="col-span-6 flex flex-col gap-1">
                  <label htmlFor="proxy-pool-strategy" className={LABEL_CLASS}>
                    调度策略
                  </label>
                  <select
                    id="proxy-pool-strategy"
                    value={strategy}
                    onChange={(event) =>
                      setStrategy(event.target.value === 'round_robin' ? 'round_robin' : 'rendezvous')
                    }
                    className={FIELD_CLASS}
                  >
                    <option value="rendezvous">同站粘性（Rendezvous，推荐）</option>
                    <option value="round_robin">轮询</option>
                  </select>
                </div>
                <div className="col-span-6 flex flex-col gap-1">
                  <label htmlFor="proxy-pool-window" className={LABEL_CLASS}>
                    粘性窗口
                  </label>
                  <select
                    id="proxy-pool-window"
                    value={String(stickyWindowSec)}
                    onChange={(event) => setStickyWindowSec(Number(event.target.value))}
                    className={FIELD_CLASS}
                  >
                    {WINDOW_OPTIONS.map((option) => (
                      <option key={option.seconds} value={String(option.seconds)}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
            </>
          ) : (
            <>
              <div className="flex flex-col gap-1">
                <label htmlFor="proxy-pool-gateway" className={LABEL_CLASS}>
                  网关节点
                </label>
                <select
                  id="proxy-pool-gateway"
                  value={templateNodeId}
                  aria-invalid={danglingGateway === null ? undefined : true}
                  onChange={(event) => setTemplateNodeId(event.target.value)}
                  className={`${FIELD_CLASS}${
                    danglingGateway === null ? '' : ' border-danger text-danger-ink'
                  }`}
                >
                  <option value="">请选择</option>
                  {danglingGateway === null ? null : (
                    <option value={danglingGateway} disabled>
                      {DANGLING_NODE_LABEL}
                    </option>
                  )}
                  {nodes.map((node) => (
                    <option key={node.id} value={node.id}>
                      {node.name}（{protocolLabel(node.protocol)} · {node.host}:
                      {String(node.port)}）
                    </option>
                  ))}
                </select>
                {danglingGateway === null ? null : (
                  <p
                    data-pool-dangling-gateway="true"
                    className="font-label-sm text-label-sm text-danger-ink"
                  >
                    已删除的网关节点：保存时会原样保留，请重新指定一个有效节点
                  </p>
                )}
              </div>
              <div className="flex flex-col gap-1">
                <label htmlFor="proxy-pool-session" className={LABEL_CLASS}>
                  会话粘性模板（用户名）
                </label>
                <input
                  id="proxy-pool-session"
                  value={sessionTemplate}
                  onChange={(event) => setSessionTemplate(event.target.value)}
                  placeholder="user-session-{session}"
                  aria-invalid={sessionTemplate.includes('{session}') ? undefined : true}
                  className={`${FIELD_CLASS} font-mono-sm`}
                />
                <p className="font-label-sm text-label-sm text-text-secondary">
                  用 <code className="font-mono-sm">{'{session}'}</code>{' '}
                  占位符派生稳定会话标识；按网站 / 设备档案在粘性窗口内固定不变
                </p>
                <p
                  data-session-preview="true"
                  className="rounded-lg bg-surface-sunken px-2.5 py-1.5 font-mono-sm text-mono-sm text-text-secondary"
                >
                  预览：{preview === '' ? '（空）' : preview}
                </p>
              </div>
            </>
          )}

          <div className="flex flex-col gap-1">
            <label htmlFor="proxy-pool-on-failure" className={LABEL_CLASS}>
              节点故障处理
            </label>
            <select
              id="proxy-pool-on-failure"
              value={onNodeFailure}
              onChange={(event) =>
                setOnNodeFailure(
                  event.target.value === 'fail_run' ? 'fail_run' : 'switch_with_trust_invalidation',
                )
              }
              className={FIELD_CLASS}
            >
              <option value="switch_with_trust_invalidation">
                切换健康节点，并将旧设备信任态标记过期
              </option>
              <option value="fail_run">直接中断本次运行并报错</option>
            </select>
          </div>

          {formError === null ? null : (
            <p
              role="alert"
              className="rounded-lg bg-danger-soft/50 px-2.5 py-1.5 font-body-sm text-body-sm text-danger-ink"
            >
              {formError}
            </p>
          )}

          <div className="flex items-center justify-end gap-space-sm border-t border-border pt-space-md">
            <button
              type="button"
              onClick={props.onClose}
              disabled={submitting}
              className="h-7 rounded-lg border border-border bg-surface-raised px-3 font-label-md text-label-md text-text-primary transition-colors hover:bg-surface-sunken disabled:opacity-40"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="h-7 rounded-lg bg-accent-solid px-3.5 font-label-md text-label-md text-white transition-colors hover:bg-accent-solid-hover disabled:opacity-60"
            >
              {submitting ? '保存中…' : '保存代理池'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}