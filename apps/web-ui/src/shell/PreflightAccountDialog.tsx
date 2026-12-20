import { useEffect, useRef, useState, type JSX } from 'react';
import { Icon } from '../icons/Icon.js';
import { isTopEscapeScope, pushEscapeScope } from './modal-escape-scope.js';
import { useModalFocusTrap } from './useModalFocusTrap.js';
import type {
  AccountCandidate,
  AccountPreflightModel,
  AccountSelectionGroup,
} from './preflight-account-issues.js';

/**
 * The pre-run environment confirmation dialog (Issue #47 3A).
 *
 * Shown instead of the generic pre-run check when the run needs the operator to *decide*
 * something about the environment it will touch:
 *
 * - a browser step targets a site with more than one account (`account_ambiguous`), so the
 *   operator must name the account to use (an expired one is disabled with a re-login link);
 * - a referenced sensitive environment variable is still a placeholder / missing; or
 * - a bound website account is not logged in.
 *
 * A single-account / unambiguous workflow never reaches here — it runs straight through.
 * The footer's confirm button stays disabled until every group has a usable selection and no
 * environment hole remains, with the reason spelled out next to it.
 */

export interface AccountSelection {
  nodeId: string;
  profileKey: string;
  saveAsDefault: boolean;
}

export interface PreflightSettingsTarget {
  section: 'accounts' | 'env';
  profileKey?: string;
}

export interface PreflightAccountDialogProps {
  model: AccountPreflightModel;
  starting?: boolean;
  onCancel(): void;
  onConfirm(selections: AccountSelection[]): void;
  onOpenSettings(target: PreflightSettingsTarget): void;
}

const DIALOG_ESCAPE_SCOPE = 'preflight-account-dialog';

const STATUS_META: Record<
  AccountCandidate['status'],
  { label: string; className: string; dot: string; selectable: boolean }
> = {
  active: { label: '有效', className: 'bg-success-soft text-success-ink', dot: 'bg-success', selectable: true },
  expired: {
    label: '已过期',
    className: 'bg-warning-soft text-warning-ink',
    dot: 'bg-warning',
    selectable: false,
  },
  pending_login: {
    label: '待登录',
    className: 'bg-warning-soft text-warning-ink',
    dot: 'bg-warning',
    selectable: false,
  },
};

/** A short human age for a verification timestamp, falling back to the raw date. */
function formatVerified(iso: string | undefined): string | undefined {
  if (iso === undefined) return undefined;
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return undefined;
  const minutes = Math.max(0, Math.round((Date.now() - then) / 60000));
  if (minutes < 60) return `${String(minutes)} 分钟前验证`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${String(hours)} 小时前验证`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${String(days)} 天前验证`;
  return `${new Date(iso).toLocaleDateString('zh-CN')} 验证`;
}

function SectionTitle(props: { index: number; title: string }): JSX.Element {
  return (
    <div className="flex items-center gap-2">
      <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-accent-soft font-mono-sm text-mono-sm font-medium text-accent-ink">
        {props.index}
      </span>
      <h2 className="break-words font-title-md text-title-md text-text-primary">{props.title}</h2>
    </div>
  );
}

function AccountGroupCard(props: {
  index: number;
  group: AccountSelectionGroup;
  selected: string | undefined;
  saveAsDefault: boolean;
  onSelect(profileKey: string): void;
  onToggleSaveAsDefault(next: boolean): void;
  onOpenSettings(target: PreflightSettingsTarget): void;
}): JSX.Element {
  const { group } = props;
  return (
    <section className="space-y-space-sm">
      <SectionTitle
        index={props.index}
        title={`请选择要使用的账号（${group.domain}）`}
      />
      <p className="font-body-sm text-body-sm text-text-secondary">
        该网站配置了 {group.candidates.length} 个账号，为防止误操作，请明确指定本次使用的账号：
      </p>
      <div className="space-y-2" role="radiogroup" aria-label={`${group.domain} 账号`}>
        {group.candidates.map((candidate) => {
          const meta = STATUS_META[candidate.status];
          const selected = props.selected === candidate.profileKey;
          const verified = formatVerified(candidate.lastVerifiedAt);
          const captionParts = [verified, candidate.description].filter(
            (part): part is string => part !== undefined && part !== '',
          );
          return (
            <label
              key={candidate.profileKey}
              data-selected={selected ? 'true' : 'false'}
              data-disabled={meta.selectable ? 'false' : 'true'}
              className={
                meta.selectable
                  ? `flex cursor-pointer items-start gap-3 rounded-xl border p-3 transition-all ${
                      selected
                        ? 'border-accent bg-accent-soft/25'
                        : 'border-border bg-surface-raised hover:bg-surface-sunken'
                    }`
                  : 'flex cursor-not-allowed items-start gap-3 rounded-xl border border-border bg-surface-sunken/40 p-3'
              }
            >
              <input
                type="radio"
                className="sr-only"
                name={`account-${group.nodeId}`}
                value={candidate.profileKey}
                checked={selected}
                disabled={!meta.selectable}
                onChange={() => props.onSelect(candidate.profileKey)}
              />
              <span
                aria-hidden="true"
                className={`mt-0.5 h-4 w-4 shrink-0 rounded-full border ${
                  selected
                    ? 'border-[5px] border-accent bg-surface'
                    : meta.selectable
                      ? 'border-border bg-surface'
                      : 'border-border bg-surface-sunken'
                }`}
              />
              <div className="min-w-0 flex-1">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="truncate font-body-md text-body-md font-semibold text-text-primary">
                      {candidate.alias}
                    </span>
                    <span
                      className={`inline-flex shrink-0 items-center gap-1 rounded-lg px-1.5 py-0.5 font-mono-sm text-mono-sm ${meta.className}`}
                    >
                      <span className={`h-1.5 w-1.5 rounded-full ${meta.dot}`} />
                      {meta.label}
                    </span>
                  </div>
                  {meta.selectable ? null : (
                    <button
                      type="button"
                      onClick={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        props.onOpenSettings({
                          section: 'accounts',
                          profileKey: candidate.profileKey,
                        });
                      }}
                      className="shrink-0 rounded font-label-md text-label-md text-accent-ink hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
                    >
                      去重新登录
                    </button>
                  )}
                </div>
                {captionParts.length > 0 ? (
                  <p className="mt-0.5 break-words font-body-sm text-body-sm text-text-secondary">
                    {captionParts.join(' · ')}
                  </p>
                ) : null}
              </div>
            </label>
          );
        })}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <label className="flex cursor-pointer items-center gap-2">
          <input
            type="checkbox"
            checked={props.saveAsDefault}
            onChange={(event) => props.onToggleSaveAsDefault(event.target.checked)}
            className="h-3.5 w-3.5 rounded border-border text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
          />
          <span className="font-body-sm text-body-sm text-text-secondary">
            同时保存为本工作流的默认账号
          </span>
        </label>
        <button
          type="button"
          onClick={() => props.onOpenSettings({ section: 'accounts' })}
          className="rounded font-label-md text-label-md text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
        >
          前往设置中心管理账号 →
        </button>
      </div>
    </section>
  );
}

function PreflightAccountDialogContent(props: PreflightAccountDialogProps): JSX.Element {
  const dialogRef = useRef<HTMLDivElement>(null);
  useModalFocusTrap(dialogRef);
  const [selection, setSelection] = useState<Record<string, string>>({});
  const [saveDefault, setSaveDefault] = useState<Record<string, boolean>>({});

  const closeRef = useRef(props.onCancel);
  closeRef.current = props.onCancel;

  useEffect(() => {
    const release = pushEscapeScope(DIALOG_ESCAPE_SCOPE);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (!isTopEscapeScope(DIALOG_ESCAPE_SCOPE)) return;
      event.preventDefault();
      closeRef.current();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      release();
    };
  }, []);

  const { groups, envIssues, loginIssues } = props.model;

  let pendingChoice: AccountSelectionGroup | undefined;
  let noUsableGroup: AccountSelectionGroup | undefined;
  for (const group of groups) {
    const hasActive = group.candidates.some((candidate) => candidate.status === 'active');
    if (!hasActive) {
      noUsableGroup ??= group;
    } else if (selection[group.nodeId] === undefined) {
      pendingChoice ??= group;
    }
  }

  let blockedReason = '';
  if (envIssues.length > 0) blockedReason = '需先补填环境变量后才可运行';
  else if (loginIssues.length > 0) blockedReason = '需先完成网站账号登录后才可运行';
  else if (noUsableGroup !== undefined)
    blockedReason = `网站「${noUsableGroup.domain}」暂无可用账号，请先重新登录`;
  else if (pendingChoice !== undefined) blockedReason = '请先选择要使用的网站账号';

  const disabled = blockedReason !== '' || props.starting === true;

  const totalChecks = groups.length + (envIssues.length > 0 ? 1 : 0) + (loginIssues.length > 0 ? 1 : 0);
  let sectionIndex = 0;

  const handleConfirm = (): void => {
    if (disabled) return;
    props.onConfirm(
      groups
        .filter((group) => selection[group.nodeId] !== undefined)
        .map((group) => ({
          nodeId: group.nodeId,
          profileKey: selection[group.nodeId] as string,
          saveAsDefault: saveDefault[group.nodeId] === true,
        })),
    );
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-text-primary/25 p-space-lg backdrop-blur-[2px]">
      <div
        ref={dialogRef}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="preflight-account-title"
        aria-describedby="preflight-account-subtitle"
        className="flex w-full max-w-[540px] flex-col overflow-hidden rounded-xl border border-border bg-surface modal-shadow"
      >
        <header className="flex items-start justify-between gap-space-md border-b border-border px-space-xl pb-space-lg pt-space-xl">
          <div className="min-w-0">
            <h1
              id="preflight-account-title"
              className="font-headline-md text-headline-md text-text-primary"
            >
              运行前请确认运行环境
            </h1>
            <p
              id="preflight-account-subtitle"
              className="mt-1 break-words font-body-md text-body-md text-text-secondary"
            >
              检测到 {totalChecks} 项需要确认后才能开始本次运行
            </p>
          </div>
          <button
            type="button"
            aria-label="关闭"
            onClick={props.onCancel}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-text-secondary transition-colors hover:bg-surface-sunken hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
          >
            <Icon name="close" size={20} />
          </button>
        </header>

        <div className="max-h-[calc(100vh-240px)] space-y-space-lg overflow-y-auto overflow-x-hidden px-space-xl py-space-lg">
          {groups.map((group) => (
            <AccountGroupCard
              key={group.nodeId + group.domain}
              index={(sectionIndex += 1)}
              group={group}
              selected={selection[group.nodeId]}
              saveAsDefault={saveDefault[group.nodeId] === true}
              onSelect={(profileKey) =>
                setSelection((current) => ({ ...current, [group.nodeId]: profileKey }))
              }
              onToggleSaveAsDefault={(next) =>
                setSaveDefault((current) => ({ ...current, [group.nodeId]: next }))
              }
              onOpenSettings={props.onOpenSettings}
            />
          ))}

          {envIssues.length > 0 ? (
            <section className="space-y-space-sm">
              <SectionTitle index={(sectionIndex += 1)} title="待补填环境变量" />
              <div className="space-y-2">
                {envIssues.map((issue) => (
                  <div
                    key={issue.key}
                    className="flex items-center justify-between gap-2 rounded-xl border border-border bg-surface-sunken/60 p-3"
                  >
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <code className="break-all font-mono-md text-mono-md font-medium text-text-primary">
                        {issue.key}
                      </code>
                      {issue.kind === 'secret' ? (
                        <span className="inline-flex items-center gap-1 rounded-lg bg-surface-sunken px-1.5 py-0.5 font-label-sm text-label-sm text-text-secondary">
                          <Icon name="verified_user" size={12} />
                          敏感
                        </span>
                      ) : null}
                      <span className="rounded-lg bg-warning-soft px-1.5 py-0.5 font-label-sm text-label-sm text-warning-ink">
                        {issue.status === 'pending'
                          ? '待填写'
                          : issue.status === 'unfilled'
                            ? '未填写值'
                            : '未配置'}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => props.onOpenSettings({ section: 'env' })}
                      className="shrink-0 rounded-lg border border-border bg-surface-raised px-2.5 py-1 font-label-md text-label-md text-text-primary transition-colors hover:bg-surface-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
                    >
                      去设置中心填写 →
                    </button>
                  </div>
                ))}
              </div>
            </section>
          ) : null}

          {loginIssues.length > 0 ? (
            <section className="space-y-space-sm">
              <SectionTitle index={(sectionIndex += 1)} title="网站账号待登录" />
              <div className="space-y-2">
                {loginIssues.map((issue) => (
                  <div
                    key={issue.profileKey}
                    className="flex items-center justify-between gap-2 rounded-xl border border-border bg-surface-raised p-3"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="truncate font-body-md text-body-md font-semibold text-text-primary">
                        {issue.alias}
                      </span>
                      <span className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-warning-soft px-1.5 py-0.5 font-mono-sm text-mono-sm text-warning-ink">
                        <span className="h-1.5 w-1.5 rounded-full bg-warning" />
                        {issue.status === 'pending_login' ? '待登录' : '已过期'}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        props.onOpenSettings({ section: 'accounts', profileKey: issue.profileKey })
                      }
                      className="shrink-0 rounded-lg border border-border bg-surface-raised px-2.5 py-1 font-label-md text-label-md text-text-primary transition-colors hover:bg-surface-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
                    >
                      去设置中心补齐 →
                    </button>
                  </div>
                ))}
              </div>
            </section>
          ) : null}
        </div>

        <footer className="flex items-center justify-between gap-space-md border-t border-border bg-surface-sunken/40 px-space-xl py-space-md">
          <button
            type="button"
            onClick={props.onCancel}
            className="h-8 rounded-lg border border-border bg-surface-raised px-3.5 font-label-md text-label-md text-text-primary transition-colors hover:bg-surface-sunken focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
          >
            取消
          </button>
          <div className="flex items-center gap-3">
            {blockedReason !== '' ? (
              <span
                id="preflight-account-reason"
                className="font-body-sm text-body-sm text-text-secondary"
              >
                {blockedReason}
              </span>
            ) : null}
            <button
              type="button"
              onClick={handleConfirm}
              disabled={disabled}
              aria-describedby={blockedReason !== '' ? 'preflight-account-reason' : undefined}
              className="h-8 rounded-lg bg-accent-solid px-4 font-label-md text-label-md text-white transition-colors hover:bg-accent-solid-hover disabled:cursor-not-allowed disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
            >
              {props.starting === true ? '启动中…' : '确认并开始运行'}
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}

/** Render the dialog only when it actually has something to ask. */
export function PreflightAccountDialog(
  props: PreflightAccountDialogProps,
): JSX.Element | null {
  const { groups, envIssues, loginIssues } = props.model;
  if (groups.length === 0 && envIssues.length === 0 && loginIssues.length === 0) return null;
  return <PreflightAccountDialogContent {...props} />;
}
