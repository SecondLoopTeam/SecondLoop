import type { JSX, ReactNode } from 'react';
import type { ProxyNodeView, ProxyPoolView } from '@secondloop/core';
import type { ProxyPoolTestResult } from '../api.js';
import {
  SIDECAR_BADGE,
  REMOTE_DNS_NOTICE,
  formatNodeAddress,
  formatPoolOnline,
  nodeStatus,
  poolModeLabel,
  poolOnlineRatio,
  poolProbeStatus,
  protocolLabel,
  requiresTunnelCore,
  type ProxyProbe,
  type StatusPresentation,
} from './antibot-utils.js';

/**
 * The node and pool cards of 设置中心 · 网络代理与反爬.
 *
 * One line per object, as the Stitch design draws it: name with its badges on the left, the
 * desensitised address / online ratio next to it, a **fixed-width** status cell (the UX-review
 * P2 item — the column has to line up down the list), then 测速 / 编辑 / 启停 / 删除. Every
 * colour is a semantic token, so the dark theme is the same markup.
 */

const TEST_BUTTON =
  'h-7 rounded-lg px-2.5 font-label-md text-label-md text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-40';
const DANGER_BUTTON =
  'h-7 rounded-lg px-2.5 font-label-md text-label-md text-danger-ink transition-colors hover:bg-danger-soft/50 focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-40';

const STATUS_TONES: Record<StatusPresentation['tone'], string> = {
  ok: 'bg-success-soft/40 text-success-ink',
  fail: 'bg-danger-soft/50 text-danger-ink',
  off: 'bg-surface-sunken text-text-secondary',
  unknown: 'bg-surface-sunken text-text-muted',
};

const STATUS_DOTS: Record<StatusPresentation['tone'], string> = {
  ok: 'bg-success',
  fail: 'bg-danger',
  off: 'bg-text-muted',
  unknown: 'bg-border',
};

/** A small mono pill: the protocol badge, a tag, the 全局默认 marker. */
function Chip(props: {
  children: ReactNode;
  tone?: 'plain' | 'accent' | 'warning';
  mono?: boolean;
  title?: string;
}): JSX.Element {
  const tone = props.tone ?? 'plain';
  const classes =
    tone === 'accent'
      ? 'bg-accent-soft text-accent-ink'
      : tone === 'warning'
        ? 'bg-warning-soft/70 text-warning-ink'
        : 'border border-border bg-surface-sunken text-text-secondary';
  return (
    <span
      {...(props.title === undefined ? {} : { title: props.title })}
      className={`inline-flex h-5 shrink-0 items-center rounded-lg px-1.5 ${
        props.mono === true ? 'font-mono-sm text-mono-sm' : 'font-label-sm text-label-sm'
      } ${classes}`}
    >
      {props.children}
    </span>
  );
}

/**
 * The status cell.
 *
 * A fixed width with `truncate` + `title` keeps the list aligned while a long failure reason
 * (「最近探测失败：外置隧道核心未就绪」) stays readable on hover instead of wrapping the row.
 */
function StatusPill(props: { status: StatusPresentation; busy: boolean }): JSX.Element {
  const { status } = props;
  return (
    <span
      data-proxy-status={status.tone}
      title={status.detail ?? status.label}
      className={`inline-flex h-5 w-[148px] shrink-0 items-center justify-center gap-1.5 overflow-hidden rounded-lg px-2 font-mono-sm text-mono-sm ${STATUS_TONES[status.tone]}`}
    >
      <span
        className={`h-1.5 w-1.5 shrink-0 rounded-full ${props.busy ? 'animate-pulse-dot' : STATUS_DOTS[status.tone]}`}
      />
      <span className="truncate">{props.busy ? '测速中…' : status.label}</span>
    </span>
  );
}

function Actions(props: {
  probing: boolean;
  disabled: boolean;
  enabled: boolean;
  onTest(): void;
  onEdit(): void;
  onToggleEnabled(): void;
  onDelete(): void;
}): JSX.Element {
  return (
    <div className="flex shrink-0 items-center gap-1">
      <button
        type="button"
        data-proxy-action="test"
        disabled={props.probing || props.disabled}
        onClick={props.onTest}
        className={TEST_BUTTON}
      >
        {props.probing ? '测速中…' : '测速'}
      </button>
      <button
        type="button"
        data-proxy-action="edit"
        disabled={props.disabled}
        onClick={props.onEdit}
        className={TEST_BUTTON}
      >
        编辑
      </button>
      <button
        type="button"
        data-proxy-action="toggle"
        disabled={props.disabled}
        onClick={props.onToggleEnabled}
        className={
          props.enabled
            ? TEST_BUTTON
            : 'h-7 rounded-lg px-2.5 font-label-md text-label-md text-accent-ink transition-colors hover:bg-accent-soft/60 focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-40'
        }
      >
        {props.enabled ? '停用' : '启用'}
      </button>
      <button
        type="button"
        data-proxy-action="delete"
        disabled={props.disabled}
        onClick={props.onDelete}
        className={DANGER_BUTTON}
      >
        删除
      </button>
    </div>
  );
}

export interface ProxyNodeCardProps {
  node: ProxyNodeView;
  /** The node is the workspace's global default egress. */
  isDefault: boolean;
  /** The last probe this page ran, when there is one; the card's status cell reflects it. */
  probe?: ProxyProbe | undefined;
  probing: boolean;
  busy: boolean;
  onTest(): void;
  onEdit(): void;
  onToggleEnabled(next: boolean): void;
  onDelete(): void;
}

/** One proxy node. Address is `host:port` only — a node view never carries a credential. */
export function ProxyNodeCard(props: ProxyNodeCardProps): JSX.Element {
  const { node } = props;
  const address = formatNodeAddress(node);
  return (
    <div
      data-proxy-card="node"
      data-proxy-node-id={node.id}
      className="flex items-center justify-between gap-space-md rounded-xl border border-border bg-surface-raised px-space-lg py-space-md"
    >
      <div className="flex min-w-0 items-center gap-space-md">
        <div className="flex min-w-0 items-center gap-2">
          <span
            className="truncate font-title-md text-title-md text-text-primary"
            title={node.name}
          >
            {node.name}
          </span>
          <Chip mono>{protocolLabel(node.protocol)}</Chip>
          {requiresTunnelCore(node.protocol) ? (
            <Chip tone="warning" title="该协议需要外置非 GPL 隧道核心，默认不随镜像分发">
              {SIDECAR_BADGE}
            </Chip>
          ) : null}
          {props.isDefault ? <Chip tone="accent">全局默认</Chip> : null}
          {node.hasCredential ? (
            <Chip title="凭据已加密保存，任何页面都不会回显明文">已配置凭据</Chip>
          ) : null}
          {node.remoteDns ? (
            <Chip title={REMOTE_DNS_NOTICE}>远端 DNS</Chip>
          ) : null}
        </div>
        <span
          data-proxy-address={address}
          title={address}
          className="max-w-[220px] truncate font-mono-md text-mono-md text-text-secondary"
        >
          {address}
        </span>
        {node.tags.map((tag) => (
          <Chip key={tag}>{tag}</Chip>
        ))}
        <StatusPill status={nodeStatus(node, props.probe)} busy={props.probing} />
      </div>
      <Actions
        probing={props.probing}
        disabled={props.busy}
        enabled={node.enabled}
        onTest={props.onTest}
        onEdit={props.onEdit}
        onToggleEnabled={() => props.onToggleEnabled(!node.enabled)}
        onDelete={props.onDelete}
      />
    </div>
  );
}

export interface ProxyPoolCardProps {
  pool: ProxyPoolView;
  nodes: readonly ProxyNodeView[];
  isDefault: boolean;
  /** The last sweep this page ran; its own online counts win over the health-derived ratio. */
  poolProbe?: ProxyPoolTestResult | undefined;
  probing: boolean;
  busy: boolean;
  onTest(): void;
  onEdit(): void;
  onToggleEnabled(next: boolean): void;
  onDelete(): void;
}

/** One proxy pool: the online ratio, the scheduling mode and the same four actions. */
export function ProxyPoolCard(props: ProxyPoolCardProps): JSX.Element {
  const { pool } = props;
  const ratio =
    props.poolProbe === undefined
      ? poolOnlineRatio(pool, props.nodes)
      : { online: props.poolProbe.onlineNodes, total: props.poolProbe.totalNodes };
  const online = formatPoolOnline(ratio);
  const status = nodeStatus(
    {
      enabled: pool.enabled,
      health: ratio.online > 0 ? 'healthy' : ratio.total > 0 ? 'unhealthy' : 'unknown',
      lastCheckedAt: null,
    },
    props.poolProbe === undefined ? undefined : poolProbeStatus(props.poolProbe),
  );
  return (
    <div
      data-proxy-card="pool"
      data-proxy-pool-id={pool.id}
      className="flex items-center justify-between gap-space-md rounded-xl border border-border bg-surface-raised px-space-lg py-space-md"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-space-md">
        <div className="flex min-w-0 items-center gap-2">
          <span
            className="truncate font-title-md text-title-md text-text-primary"
            title={pool.name}
          >
            {pool.name}
          </span>
          <Chip>代理池</Chip>
          {props.isDefault ? <Chip tone="accent">全局默认</Chip> : null}
        </div>
        <span
          data-proxy-online={online}
          className="font-mono-sm text-mono-sm text-text-secondary"
        >
          {online}
        </span>
        <Chip>{poolModeLabel(pool)}</Chip>
        <StatusPill status={status} busy={props.probing} />
      </div>
      <Actions
        probing={props.probing}
        disabled={props.busy}
        enabled={pool.enabled}
        onTest={props.onTest}
        onEdit={props.onEdit}
        onToggleEnabled={() => props.onToggleEnabled(!pool.enabled)}
        onDelete={props.onDelete}
      />
    </div>
  );
}

/** The empty list's call to action, shared by the "no nodes yet" and "nothing matched" states. */
export function AddProxyButton(props: { onClick(): void }): JSX.Element {
  return (
    <button
      type="button"
      onClick={props.onClick}
      className="inline-flex h-7 items-center rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white transition-colors hover:bg-accent-solid-hover focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:outline-none"
    >
      ＋ 添加代理
    </button>
  );
}