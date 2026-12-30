import { useCallback, useEffect, useRef, useState } from 'react';
import { registrableDomain } from '@secondloop/core';
import type {
  BrowserAccountEnvironment,
  BrowserProfileSummary,
  LocalAccessGrant,
  UpdateBrowserAccountMetadataParams,
} from '@secondloop/core';
import { Icon } from '../icons/Icon.js';
import {
  completeBrowserLogin,
  createPendingBrowserAccount,
  deleteBrowserAccount,
  deleteLocalAccessGrant,
  issueBrowserLiveViewTicket,
  listBrowserAccounts,
  listLocalAccessGrants,
  releaseBrowserSession,
  requestBrowserAccountLogin,
  revokeBrowserAccount,
  updateBrowserAccountMetadata,
  verifyBrowserAccount,
  type BrowserLoginSession,
} from '../api.js';
import { useBrowserWindowControl } from '../desktop/useBrowserWindowControl.js';
import { BrowserAccountCard, describeAccountError } from './BrowserAccountCard.js';
import { BrowserLiveViewModal } from './BrowserLiveViewModal.js';
import { ConfirmDialog } from './ConfirmDialog.js';

/**
 * 设置 → 网站账号环境 (Issue #47 §3A / WP6).
 *
 * Lists named account environments grouped by registrable domain, with metadata-only cards
 * (alias, purpose note, bound domains, status, last verification and referenced workflows).
 * Login state is never shown, requested or editable here: 新建 / 重新登录 only opens the
 * managed interactive Live View, and an active probe can only report a status. The section
 * also keeps the 「已放行的本地地址」 grants manager.
 */
export interface BrowserProfilesTabProps {
  /**
   * Legacy profile summaries forwarded by the shell. Kept for caller compatibility; named
   * accounts from `listBrowserAccounts` are now the source of truth for this tab.
   */
  profiles: BrowserProfileSummary[];
  onReload(): void | Promise<void>;
  /** An account to highlight and scroll into view, e.g. the one a pre-run check sent us to. */
  focusProfileKey?: string;
}

type StatusFilter = 'all' | 'active' | 'expired' | 'pending';

const FILTERS: Array<{ id: StatusFilter; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'active', label: '有效' },
  { id: 'expired', label: '已过期' },
  { id: 'pending', label: '待登录' },
];

const FIELD_CLASS =
  'h-8 w-full rounded-lg border border-border bg-surface-raised px-2.5 font-body-sm text-body-sm text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15';

function parseDomains(raw: string): string[] {
  const out: string[] = [];
  for (const value of raw.split(/[\n,]/u)) {
    const trimmed = value.trim().toLowerCase();
    if (trimmed === '' || out.includes(trimmed)) continue;
    out.push(trimmed);
  }
  return out;
}

/**
 * Derive the allowlist an operator most likely wants from the login entry URL: the bare main
 * domain plus its wildcard subdomain rule. Kept exported for compatibility with older callers.
 */
export function suggestAllowedDomains(url: string): string[] {
  const trimmed = url.trim();
  if (trimmed === '') return [];
  let hostname: string;
  try {
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed) ? trimmed : `https://${trimmed}`;
    hostname = new URL(withScheme).hostname.toLowerCase();
  } catch {
    return [];
  }
  hostname = hostname.replace(/\.$/u, '');
  const bare = hostname.startsWith('www.') ? hostname.slice(4) : hostname;
  if (bare === '' || !bare.includes('.')) return [];
  return [bare, `*.${bare}`];
}

/** Parse a target URL and return its registrable (main) domain, or null if unusable. */
export function domainFromTargetUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  try {
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed) ? trimmed : `https://${trimmed}`;
    const url = new URL(withScheme);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return registrableDomain(url.hostname);
  } catch {
    return null;
  }
}

function bindingHost(binding: string): string {
  let value = binding.trim().toLowerCase();
  if (value === '') return '';
  if (value.startsWith('*.')) value = value.slice(2);
  if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(value)) {
    try {
      return new URL(value).hostname.toLowerCase();
    } catch {
      return '';
    }
  }
  return value.replace(/\/.*$/u, '');
}

function isLegacyAuto(account: BrowserAccountEnvironment): boolean {
  return account.legacyAuto || account.profileKey.startsWith('auto.');
}

/** The main domain a card is grouped under. */
export function primaryDomainForAccount(account: BrowserAccountEnvironment): string {
  for (const binding of account.domainBindings) {
    const host = bindingHost(binding);
    const domain = host === '' ? null : registrableDomain(host);
    if (domain !== null) return domain;
  }
  if (account.profileKey.startsWith('auto.')) {
    const domain = registrableDomain(account.profileKey.slice('auto.'.length));
    if (domain !== null) return domain;
  }
  for (const binding of account.domainBindings) {
    const host = bindingHost(binding);
    if (host !== '') return host;
  }
  return '其他站点';
}

interface AccountGroup {
  domain: string;
  accounts: BrowserAccountEnvironment[];
}

function groupAccounts(accounts: BrowserAccountEnvironment[]): AccountGroup[] {
  const groups: AccountGroup[] = [];
  for (const account of accounts) {
    const domain = primaryDomainForAccount(account);
    const existing = groups.find((group) => group.domain === domain);
    if (existing === undefined) groups.push({ domain, accounts: [account] });
    else existing.accounts.push(account);
  }
  return groups;
}

function groupHint(accounts: BrowserAccountEnvironment[]): string {
  if (accounts.every(isLegacyAuto)) return '自动沿用';
  if (accounts.every((account) => account.status === 'pending_login')) return '待完成登录';
  if (accounts.length > 1) return '工作流需指定账号';
  return '单独账号';
}

function formatTime(iso: string | undefined): string {
  if (iso === undefined) return '尚未验证';
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return '尚未验证';
  return new Date(at).toLocaleString('zh-CN', { hour12: false });
}

function matchesFilter(account: BrowserAccountEnvironment, filter: StatusFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'pending') return account.status === 'pending_login';
  return account.status === filter;
}

function matchesQuery(account: BrowserAccountEnvironment, query: string): boolean {
  if (query === '') return true;
  const haystack = [
    account.alias,
    account.description ?? '',
    account.domainBindings.join(' '),
    account.profileKey,
    primaryDomainForAccount(account),
  ]
    .join(' ')
    .toLowerCase();
  return haystack.includes(query);
}

function deleteMessage(account: BrowserAccountEnvironment): string {
  const workflows = account.referencedWorkflows ?? [];
  const affected =
    workflows.length === 0
      ? '当前没有工作流引用这个账号。'
      : `删除后以下工作流将失去该账号绑定：${workflows.map((entry) => `「${entry.name}」`).join('、')}。`;
  return `确定要删除网站账号「${account.alias}」吗？删除后将立即作废已加密保存的登录态，无法恢复。${affected}`;
}

export function BrowserProfilesTab(props: BrowserProfilesTabProps) {
  const [accounts, setAccounts] = useState<BrowserAccountEnvironment[]>([]);
  const [accountsLoading, setAccountsLoading] = useState(true);
  const [accountsError, setAccountsError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<StatusFilter>('all');

  const [verifyingKeys, setVerifyingKeys] = useState<Set<string>>(() => new Set());
  const [notices, setNotices] = useState<
    Record<string, { tone: 'success' | 'warning' | 'error'; text: string }>
  >({});

  const [createOpen, setCreateOpen] = useState(false);
  const [createForm, setCreateForm] = useState({
    alias: '',
    description: '',
    targetUrl: '',
  });
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  const [login, setLogin] = useState<{
    profileKey: string;
    alias: string;
    domain?: string;
  } | null>(null);
  const [session, setSession] = useState<Pick<BrowserLoginSession, 'sessionId' | 'embedUrl'> | null>(
    null,
  );
  const [loginBusy, setLoginBusy] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);

  const [deleteTarget, setDeleteTarget] = useState<BrowserAccountEnvironment | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const [revokeTarget, setRevokeTarget] = useState<BrowserAccountEnvironment | null>(null);
  const [revokeBusy, setRevokeBusy] = useState(false);
  const [revokeError, setRevokeError] = useState<string | null>(null);

  const [grants, setGrants] = useState<LocalAccessGrant[]>([]);
  const [grantsLoading, setGrantsLoading] = useState(true);
  const [grantsError, setGrantsError] = useState<string | null>(null);
  const [grantsOpen, setGrantsOpen] = useState(true);
  const [grantTarget, setGrantTarget] = useState<LocalAccessGrant | null>(null);
  const [grantBusy, setGrantBusy] = useState(false);
  const [grantError, setGrantError] = useState<string | null>(null);

  const refreshAccounts = useCallback(async (showLoading = false) => {
    if (showLoading) setAccountsLoading(true);
    try {
      const result = await listBrowserAccounts();
      setAccounts(result.accounts);
      setAccountsError(null);
    } catch (error) {
      setAccountsError(describeAccountError(error));
    } finally {
      if (showLoading) setAccountsLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshAccounts(true);
  }, [refreshAccounts]);

  const reloadGrants = useCallback(async () => {
    setGrantsLoading(true);
    try {
      const result = await listLocalAccessGrants();
      setGrants(result.grants);
      setGrantsError(null);
    } catch (error) {
      setGrantsError(describeAccountError(error));
    } finally {
      setGrantsLoading(false);
    }
  }, []);

  useEffect(() => {
    void reloadGrants();
  }, [reloadGrants]);

  /**
   * The login session this tab opened and therefore owns. Closing the settings surface
   * unmounts this component without running `cancelLogin`, so an unreleased container would
   * hold a concurrency slot; the ref is read on unmount, including in-flight launches.
   */
  const ownedSessionRef = useRef<string | null>(null);
  const unmountedRef = useRef(false);
  const loginGenRef = useRef(0);
  const reopenTicketSeqRef = useRef(0);
  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      loginGenRef.current += 1;
      reopenTicketSeqRef.current += 1;
      const owned = ownedSessionRef.current;
      ownedSessionRef.current = null;
      if (owned !== null) void releaseBrowserSession(owned).catch(() => undefined);
    };
  }, []);

  // Desktop-only window state with 3s polling while the settings login modal is open (P1-10).
  // Polling stops on modal close/unmount; stale reopen/refresh responses are discarded (P1-13).
  const windowControl = useBrowserWindowControl({
    sessionId: session?.sessionId ?? null,
    pollIntervalMs: 3000,
    onReopenResponse(response, reopenedSessionId) {
      const nextSessionId = response.ticket?.sessionId ?? reopenedSessionId;
      if (nextSessionId !== reopenedSessionId) {
        void releaseBrowserSession(reopenedSessionId).catch(() => undefined);
      }
      ownedSessionRef.current = nextSessionId;
      if (response.ticket?.embedUrl !== undefined) {
        setSession({ sessionId: nextSessionId, embedUrl: response.ticket.embedUrl });
        return;
      }
      const requestSeq = reopenTicketSeqRef.current + 1;
      reopenTicketSeqRef.current = requestSeq;
      void issueBrowserLiveViewTicket(reopenedSessionId)
        .then((refreshed) => {
          if (
            unmountedRef.current ||
            requestSeq !== reopenTicketSeqRef.current ||
            ownedSessionRef.current !== reopenedSessionId
          ) {
            return;
          }
          ownedSessionRef.current = refreshed.sessionId;
          setSession({ sessionId: refreshed.sessionId, embedUrl: refreshed.embedUrl });
        })
        .catch(() => undefined);
    },
  });
  const runWindowAction = windowControl.runWindowAction;

  const focusedRef = useRef<HTMLLIElement | null>(null);
  useEffect(() => {
    const element = focusedRef.current;
    if (element === null) return;
    if (typeof element.scrollIntoView === 'function') element.scrollIntoView({ block: 'nearest' });
  }, [props.focusProfileKey, accounts]);

  const setNotice = (
    key: string,
    notice: { tone: 'success' | 'warning' | 'error'; text: string } | null,
  ) => {
    setNotices((previous) => {
      if (notice === null) {
        if (!(key in previous)) return previous;
        const next = { ...previous };
        delete next[key];
        return next;
      }
      return { ...previous, [key]: notice };
    });
  };

  async function startLogin(target: { profileKey: string; alias: string; domain?: string }) {
    const generation = loginGenRef.current + 1;
    loginGenRef.current = generation;
    reopenTicketSeqRef.current += 1;
    const isCurrent = (): boolean =>
      !unmountedRef.current && generation === loginGenRef.current;
    setLoginError(null);
    setLogin(target);
    setSession(null);
    setLoginBusy(true);
    try {
      const ticket = await requestBrowserAccountLogin(target.profileKey);
      if (!isCurrent()) {
        void releaseBrowserSession(ticket.sessionId).catch(() => undefined);
        return;
      }
      ownedSessionRef.current = ticket.sessionId;
      setSession({ sessionId: ticket.sessionId, embedUrl: ticket.embedUrl });
    } catch (error) {
      if (!isCurrent()) return;
      setLoginError(describeAccountError(error));
    } finally {
      if (isCurrent()) setLoginBusy(false);
    }
  }

  // A pre-run 「去登录」 hands this tab one account to open. Launch it exactly once per request
  // so an accounts reload (or any re-render) cannot pop a second login window.
  const autoLoginForRef = useRef<string | null>(null);
  useEffect(() => {
    const key = props.focusProfileKey;
    if (key === undefined) return;
    if (autoLoginForRef.current === key) return;
    const account = accounts.find((entry) => entry.profileKey === key);
    if (account === undefined) return;
    autoLoginForRef.current = key;
    void startLogin({
      profileKey: account.profileKey,
      alias: account.alias,
      domain: primaryDomainForAccount(account),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.focusProfileKey, accounts]);

  const refreshTicket = async () => {
    if (session === null) return;
    const sessionId = session.sessionId;
    const generation = loginGenRef.current;
    const requestSeq = reopenTicketSeqRef.current + 1;
    reopenTicketSeqRef.current = requestSeq;
    const isCurrent = (): boolean =>
      !unmountedRef.current &&
      generation === loginGenRef.current &&
      requestSeq === reopenTicketSeqRef.current &&
      ownedSessionRef.current === sessionId;
    setLoginBusy(true);
    setLoginError(null);
    try {
      const refreshed = await issueBrowserLiveViewTicket(sessionId);
      if (!isCurrent()) return;
      if (refreshed.sessionId !== sessionId) {
        void releaseBrowserSession(sessionId).catch(() => undefined);
      }
      ownedSessionRef.current = refreshed.sessionId;
      setSession({ sessionId: refreshed.sessionId, embedUrl: refreshed.embedUrl });
    } catch (error) {
      if (!isCurrent()) return;
      setLoginError(describeAccountError(error));
    } finally {
      if (!unmountedRef.current) setLoginBusy(false);
    }
  };

  const saveLogin = async () => {
    if (login === null || session === null) return;
    const loginSnapshot = login;
    const sessionSnapshot = session;
    const generation = loginGenRef.current;
    const isCurrent = (): boolean =>
      !unmountedRef.current && generation === loginGenRef.current;
    setLoginBusy(true);
    setLoginError(null);
    try {
      await completeBrowserLogin(sessionSnapshot.sessionId, loginSnapshot.profileKey);
      if (!isCurrent()) return;
      ownedSessionRef.current = null;
      setLogin(null);
      setSession(null);
      setLoginError(null);
      await refreshAccounts();
      if (!isCurrent()) return;
      await props.onReload();
    } catch (error) {
      if (!isCurrent()) return;
      setLoginError(describeAccountError(error));
    } finally {
      if (!unmountedRef.current) setLoginBusy(false);
    }
  };

  const cancelLogin = () => {
    loginGenRef.current += 1;
    reopenTicketSeqRef.current += 1;
    const owned = ownedSessionRef.current;
    ownedSessionRef.current = null;
    if (owned !== null) void releaseBrowserSession(owned).catch(() => undefined);
    setLogin(null);
    setSession(null);
    setLoginError(null);
  };

  const openCreate = () => {
    setCreateError(null);
    setCreateOpen(true);
  };

  const cancelCreate = () => {
    if (creating) return;
    setCreateOpen(false);
    setCreateError(null);
  };

  const submitCreate = async () => {
    setCreateError(null);
    const alias = createForm.alias.trim();
    const description = createForm.description.trim();
    if (alias === '') {
      setCreateError('请填写账号别名');
      return;
    }
    if (alias.length > 100) {
      setCreateError('账号别名不能超过 100 个字符');
      return;
    }
    if (description.length > 500) {
      setCreateError('用途备注不能超过 500 个字符');
      return;
    }
    const domain = domainFromTargetUrl(createForm.targetUrl);
    if (domain === null) {
      setCreateError('请输入有效的目标网址，例如 https://www.douyin.com');
      return;
    }
    setCreating(true);
    try {
      const { account } = await createPendingBrowserAccount({
        alias,
        ...(description === '' ? {} : { description }),
        domainBindings: [domain],
        loginMethod: 'interactive_local',
      });
      setCreateOpen(false);
      setCreateForm({ alias: '', description: '', targetUrl: '' });
      await refreshAccounts();
      void props.onReload();
      void startLogin({ profileKey: account.profileKey, alias: account.alias, domain });
    } catch (error) {
      setCreateError(describeAccountError(error));
    } finally {
      setCreating(false);
    }
  };

  const verifyAccount = async (account: BrowserAccountEnvironment) => {
    const key = account.profileKey;
    setVerifyingKeys((previous) => {
      const next = new Set(previous);
      next.add(key);
      return next;
    });
    setNotice(key, null);
    try {
      const result = await verifyBrowserAccount(key);
      if (result.busy === true) {
        // Gentle retryable hint: the probe hit the concurrency cap and changed nothing.
        setNotice(key, { tone: 'warning', text: '浏览器忙，请稍后重试' });
        return;
      }
      await refreshAccounts();
      void props.onReload();
      if (result.status === 'active') {
        setNotice(key, { tone: 'success', text: '检测完成：登录态有效' });
      } else if (result.reason !== undefined && result.reason.includes('可重试')) {
        setNotice(key, { tone: 'warning', text: result.reason });
      } else {
        setNotice(key, {
          tone: 'warning',
          text:
            result.reason === undefined
              ? '检测完成：登录态已过期，请重新登录'
              : `检测完成：登录态已过期（${result.reason}）`,
        });
      }
    } catch (error) {
      setNotice(key, { tone: 'error', text: describeAccountError(error) });
    } finally {
      setVerifyingKeys((previous) => {
        const next = new Set(previous);
        next.delete(key);
        return next;
      });
    }
  };

  const saveAccountMetadata = async (
    profileKey: string,
    params: UpdateBrowserAccountMetadataParams,
  ) => {
    await updateBrowserAccountMetadata(profileKey, params);
    await refreshAccounts();
    await props.onReload();
  };

  const openDelete = (account: BrowserAccountEnvironment) => {
    setDeleteTarget(account);
    setDeleteError(null);
  };

  const confirmDelete = async () => {
    if (deleteTarget === null) return;
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      const key = deleteTarget.profileKey;
      await deleteBrowserAccount(key);
      setAccounts((previous) => previous.filter((entry) => entry.profileKey !== key));
      setDeleteTarget(null);
      await refreshAccounts();
      await props.onReload();
    } catch (error) {
      setDeleteError(describeAccountError(error));
    } finally {
      setDeleteBusy(false);
    }
  };

  const confirmRevoke = async () => {
    if (revokeTarget === null) return;
    setRevokeBusy(true);
    setRevokeError(null);
    try {
      const key = revokeTarget.profileKey;
      await revokeBrowserAccount(key);
      setRevokeTarget(null);
      setNotice(key, { tone: 'success', text: '已清除登录态，下次使用需重新登录' });
      await refreshAccounts();
      await props.onReload();
    } catch (error) {
      setRevokeError(describeAccountError(error));
    } finally {
      setRevokeBusy(false);
    }
  };

  const confirmRemoveGrant = async () => {
    if (grantTarget === null) return;
    setGrantBusy(true);
    setGrantError(null);
    try {
      await deleteLocalAccessGrant(grantTarget.origin);
      setGrantTarget(null);
      await reloadGrants();
    } catch (error) {
      setGrantError(describeAccountError(error));
    } finally {
      setGrantBusy(false);
    }
  };

  const normalizedQuery = query.trim().toLowerCase();
  const visibleAccounts = accounts.filter(
    (account) => matchesFilter(account, filter) && matchesQuery(account, normalizedQuery),
  );
  const groups = groupAccounts(visibleAccounts);
  const hasFilters = filter !== 'all' || normalizedQuery !== '';

  return (
    <div className="flex flex-col gap-6">
      <section aria-labelledby="browser-accounts-title" className="flex flex-col gap-4">
        <h2 id="browser-accounts-title" className="sr-only">
          网站账号环境
        </h2>
        <div className="flex items-start gap-3 rounded-xl border border-border bg-surface-sunken/60 px-4 py-3">
          <Icon name="verified_user" size={20} className="mt-0.5 shrink-0 text-accent" />
          <p className="font-body-md text-body-md leading-relaxed text-text-primary">
            网站登录态经加密保护且不支持手动编辑，仅通过真实交互登录获取与更新；同一网站配置多个账号时，工作流运行前将明确提醒选择。
          </p>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="relative w-full sm:w-72">
            <svg
              aria-hidden="true"
              focusable="false"
              width={16}
              height={16}
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth={2}
              className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-text-muted"
            >
              <circle cx="11" cy="11" r="7" />
              <path d="m20 20-3.5-3.5" strokeLinecap="round" />
            </svg>
            <input
              type="search"
              aria-label="搜索网站账号"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="按网站域名或账号别名搜索…"
              className="h-8 w-full rounded-lg border border-border bg-surface-raised pl-9 pr-3 font-body-sm text-body-sm text-text-primary placeholder:text-text-muted focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15"
            />
          </div>

          <div
            role="tablist"
            aria-label="账号状态筛选"
            className="inline-flex items-center rounded-lg border border-border bg-surface-sunken p-0.5"
          >
            {FILTERS.map((entry) => {
              const active = filter === entry.id;
              return (
                <button
                  key={entry.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  data-filter={entry.id}
                  onClick={() => setFilter(entry.id)}
                  className={
                    active
                      ? 'rounded-md bg-surface px-3 py-1 font-label-md text-label-md text-text-primary shadow-sm transition-all'
                      : 'rounded-md px-3 py-1 font-label-md text-label-md text-text-secondary transition-all hover:text-text-primary'
                  }
                >
                  {entry.label}
                </button>
              );
            })}
          </div>

          <button
            type="button"
            onClick={openCreate}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-accent-solid px-3.5 font-label-md text-label-md text-white transition-colors hover:bg-accent-solid-hover"
          >
            ＋ 新增网站账号
          </button>
        </div>

        {createOpen ? (
          <form
            aria-label="新增网站账号"
            className="flex flex-col gap-3 rounded-xl border border-border bg-surface p-4"
            onSubmit={(event) => {
              event.preventDefault();
              void submitCreate();
            }}
          >
            <div className="flex items-center justify-between gap-2">
              <h3 className="font-title-md text-title-md text-text-primary">新增网站账号</h3>
              <button
                type="button"
                onClick={cancelCreate}
                disabled={creating}
                className="h-7 rounded-lg border border-border bg-surface-raised px-2.5 font-label-md text-label-md text-text-primary transition-colors hover:bg-surface-sunken disabled:opacity-40"
              >
                取消
              </button>
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="flex flex-col gap-1">
                <span className="font-label-sm text-label-sm text-text-primary">账号别名</span>
                <input
                  className={FIELD_CLASS}
                  value={createForm.alias}
                  maxLength={100}
                  placeholder="如 抖音主号"
                  onChange={(event) =>
                    setCreateForm((current) => ({ ...current, alias: event.target.value }))
                  }
                />
              </label>
              <label className="flex flex-col gap-1">
                <span className="font-label-sm text-label-sm text-text-primary">用途备注</span>
                <input
                  className={FIELD_CLASS}
                  value={createForm.description}
                  maxLength={500}
                  placeholder="如：日常内容发布与数据采集"
                  onChange={(event) =>
                    setCreateForm((current) => ({ ...current, description: event.target.value }))
                  }
                />
              </label>
              <label className="flex flex-col gap-1 sm:col-span-2">
                <span className="font-label-sm text-label-sm text-text-primary">目标网址</span>
                <input
                  className={`${FIELD_CLASS} font-mono-sm`}
                  value={createForm.targetUrl}
                  placeholder="https://www.douyin.com/"
                  onChange={(event) =>
                    setCreateForm((current) => ({ ...current, targetUrl: event.target.value }))
                  }
                />
                <span className="font-body-sm text-body-sm text-text-muted">
                  提交后将打开受管的交互式登录窗口完成登录；登录态由服务端加密保存，无法在此查看或手动编辑。
                </span>
              </label>
            </div>
            {createError === null ? null : (
              <p className="rounded-lg bg-danger-soft/50 px-2.5 py-1.5 font-body-sm text-body-sm text-danger-ink">
                {createError}
              </p>
            )}
            <div className="flex justify-end gap-1.5">
              <button
                type="button"
                onClick={() => {
                  setCreateForm({ alias: '', description: '', targetUrl: '' });
                  setCreateError(null);
                }}
                disabled={creating}
                className="h-7 rounded-lg border border-border bg-surface-raised px-2.5 font-label-md text-label-md text-text-primary transition-colors hover:bg-surface-sunken disabled:opacity-40"
              >
                清空
              </button>
              <button
                type="submit"
                disabled={creating}
                className="inline-flex h-7 items-center gap-1.5 rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white transition-colors hover:bg-accent-solid-hover disabled:opacity-40"
              >
                {creating ? '创建中…' : '创建并去登录'}
              </button>
            </div>
          </form>
        ) : null}

        {accountsError !== null && accounts.length > 0 ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-danger-soft/50 px-3 py-2 font-body-sm text-body-sm text-danger-ink">
            <span>{accountsError}</span>
            <button
              type="button"
              onClick={() => void refreshAccounts(true)}
              className="h-6 rounded-lg border border-danger/40 bg-surface-raised px-2 font-label-sm text-label-sm text-danger transition-colors hover:bg-danger-soft/50"
            >
              重试
            </button>
          </div>
        ) : null}

        {accountsLoading && accounts.length === 0 ? (
          <p className="rounded-xl border border-dashed border-border bg-surface-sunken px-3 py-6 text-center font-body-sm text-body-sm text-text-muted">
            正在读取网站账号…
          </p>
        ) : accountsError !== null && accounts.length === 0 ? (
          <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-border bg-surface-sunken px-4 py-8 text-center">
            <p className="font-body-sm text-body-sm text-danger-ink">{accountsError}</p>
            <button
              type="button"
              onClick={() => void refreshAccounts(true)}
              className="h-7 rounded-lg border border-border bg-surface-raised px-3 font-label-md text-label-md text-text-primary transition-colors hover:bg-surface-sunken"
            >
              重试
            </button>
          </div>
        ) : accounts.length === 0 ? (
          <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed border-border bg-surface-sunken px-4 py-10 text-center">
            <Icon name="verified_user" size={24} className="text-accent" />
            <div className="flex flex-col gap-1">
              <p className="font-title-md text-title-md text-text-primary">还没有网站账号</p>
              <p className="font-body-sm text-body-sm text-text-secondary">
                新增账号后通过受管的交互式登录保存登录态，工作流即可按网站与账号复用。
              </p>
            </div>
            <button
              type="button"
              onClick={openCreate}
              className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-accent-solid px-3.5 font-label-md text-label-md text-white transition-colors hover:bg-accent-solid-hover"
            >
              ＋ 新增网站账号
            </button>
          </div>
        ) : visibleAccounts.length === 0 ? (
          <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-border bg-surface-sunken px-4 py-8 text-center">
            <p className="font-body-sm text-body-sm text-text-secondary">
              没有符合当前筛选条件的网站账号。
            </p>
            {hasFilters ? (
              <button
                type="button"
                onClick={() => {
                  setFilter('all');
                  setQuery('');
                }}
                className="h-7 rounded-lg border border-border bg-surface-raised px-3 font-label-md text-label-md text-text-primary transition-colors hover:bg-surface-sunken"
              >
                清除筛选
              </button>
            ) : null}
          </div>
        ) : (
          <div className="flex flex-col gap-6" id="account-groups">
            {groups.map((group) => (
              <section
                key={group.domain}
                data-domain={group.domain}
                className="flex flex-col gap-2.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 px-1">
                  <div className="flex items-center gap-2">
                    <div className="flex h-6 w-6 items-center justify-center rounded-md border border-border bg-surface-raised font-label-sm text-label-sm font-semibold text-text-primary">
                      {group.domain.slice(0, 1).toUpperCase()}
                    </div>
                    <h3 className="font-title-md text-title-md text-text-primary">
                      {group.domain}
                    </h3>
                  </div>
                  <span className="font-label-sm text-label-sm text-text-secondary">
                    {group.accounts.length} 个账号 · {groupHint(group.accounts)}
                  </span>
                </div>
                <ul className="flex flex-col gap-2">
                  {group.accounts.map((account) => {
                    const focused = account.profileKey === props.focusProfileKey;
                    return (
                      <li
                        key={account.profileKey}
                        ref={focused ? focusedRef : undefined}
                        data-browser-profile={account.profileKey}
                        {...(focused ? { 'data-focused-profile': 'true' } : {})}
                        className={focused ? 'rounded-xl ring-2 ring-accent' : undefined}
                      >
                        <BrowserAccountCard
                          account={account}
                          verifying={verifyingKeys.has(account.profileKey)}
                          notice={notices[account.profileKey] ?? null}
                          onVerify={() => void verifyAccount(account)}
                          onLogin={() =>
                            void startLogin({
                              profileKey: account.profileKey,
                              alias: account.alias,
                              domain: primaryDomainForAccount(account),
                            })
                          }
                          onDelete={() => openDelete(account)}
                          onRevoke={() => {
                            setRevokeTarget(account);
                            setRevokeError(null);
                          }}
                          onSaveMetadata={(params) =>
                            saveAccountMetadata(account.profileKey, params)
                          }
                        />
                      </li>
                    );
                  })}
                </ul>
              </section>
            ))}
          </div>
        )}
      </section>

      <section className="border-t border-border pt-3" aria-labelledby="local-grants-title">
        <h2 id="local-grants-title" className="sr-only">
          已放行的本地地址
        </h2>
        <button
          type="button"
          aria-expanded={grantsOpen}
          onClick={() => setGrantsOpen((open) => !open)}
          className="group flex w-full items-center justify-between py-2 text-left"
        >
          <span className="flex items-center gap-2">
            <Icon
              name="chevron_right"
              size={18}
              className={`text-text-secondary transition-transform duration-150 ${
                grantsOpen ? 'rotate-90' : ''
              }`}
            />
            <span className="font-label-md text-label-md text-text-secondary transition-colors group-hover:text-text-primary">
              已放行的本地地址{grantsLoading ? '' : `（${grants.length}）`}
            </span>
          </span>
        </button>
        {grantsOpen ? (
          <div className="mt-2 flex flex-col gap-2">
            <p className="font-body-sm text-body-sm text-text-muted">
              仅对下列来源地址放行；撤销后再次访问会重新询问授权。
            </p>
            {grantsError === null ? null : (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-danger-soft/50 px-2.5 py-1.5 font-body-sm text-body-sm text-danger-ink">
                <span>{grantsError}</span>
                <button
                  type="button"
                  onClick={() => void reloadGrants()}
                  className="h-6 rounded-lg border border-danger/40 bg-surface-raised px-2 font-label-sm text-label-sm text-danger transition-colors hover:bg-danger-soft/50"
                >
                  重试
                </button>
              </div>
            )}
            {grantsLoading ? (
              <p className="rounded-xl border border-dashed border-border bg-surface-sunken px-3 py-3 text-center font-body-sm text-body-sm text-text-muted">
                正在读取已放行的本地地址…
              </p>
            ) : grants.length === 0 ? (
              <p className="rounded-xl border border-dashed border-border bg-surface-sunken px-3 py-3 text-center font-body-sm text-body-sm text-text-muted">
                尚未放行任何本地地址。
              </p>
            ) : (
              <ul className="divide-y divide-border/60 overflow-hidden rounded-xl border border-border bg-surface">
                {grants.map((grant) => (
                  <li
                    key={grant.origin}
                    className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 transition-colors hover:bg-surface-sunken/50"
                  >
                    <div className="flex min-w-0 flex-col gap-0.5">
                      <span className="break-all font-mono-md text-mono-md text-text-primary">
                        {grant.origin}
                      </span>
                      <span className="font-body-sm text-body-sm text-text-muted">
                        放行时间：{formatTime(grant.createdAt)}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        setGrantTarget(grant);
                        setGrantError(null);
                      }}
                      className="h-6 rounded-lg px-2.5 font-label-sm text-label-sm text-text-secondary transition-colors hover:bg-danger-soft/40 hover:text-danger"
                    >
                      撤销放行
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        ) : null}
      </section>

      {login === null ? null : session === null ? (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-scrim/35 p-space-lg">
          <div
            role="dialog"
            aria-modal="true"
            aria-label={`登录「${login.alias}」`}
            className="rounded-xl border border-border bg-surface p-space-lg text-center modal-shadow"
          >
            <p className="font-body-md text-body-md text-text-primary">正在拉起登录窗口…</p>
            {loginError === null ? null : (
              <p className="mt-2 rounded-lg bg-danger-soft/50 px-2.5 py-1.5 font-body-sm text-body-sm text-danger-ink">
                {loginError}
              </p>
            )}
            <div className="mt-3 flex justify-center gap-2">
              {loginError === null ? null : (
                <button
                  type="button"
                  disabled={loginBusy}
                  onClick={() => void startLogin(login)}
                  className="h-7 rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white transition-colors hover:bg-accent-solid-hover disabled:opacity-40"
                >
                  重试
                </button>
              )}
              <button
                type="button"
                onClick={cancelLogin}
                className="h-7 rounded-lg border border-border bg-surface-raised px-3 font-label-md text-label-md text-text-primary transition-colors hover:bg-surface-sunken"
              >
                取消
              </button>
            </div>
          </div>
        </div>
      ) : (
        <BrowserLiveViewModal
          sessionId={session.sessionId}
          title={`登录「${login.alias}」`}
          accountLabel={login.alias}
          {...(login.domain === undefined ? {} : { domain: login.domain })}
          guidance="在此窗口内完成该站点的登录（账号密码 / 第三方授权 / 二次验证 / 人机验证），完成后点击「保存登录态」。"
          embedUrl={session.embedUrl}
          mode="prelogin"
          busy={loginBusy}
          error={loginError}
          savingLabel="保存登录态"
          windowState={
            windowControl.continueEmbedded ? null : windowControl.windowState
          }
          queued={windowControl.windowState?.queued === true}
          queuePosition={windowControl.windowState?.queuePosition ?? null}
          onPopOutWindow={() => void runWindowAction('show', { focus: true })}
          onFocusWindow={() => void runWindowAction('show', { focus: true })}
          onReopenWindow={() => void runWindowAction('reopen')}
          onContinueEmbedded={() => windowControl.setContinueEmbedded(true)}
          onHandBackToAi={() => {
            void runWindowAction('hide', { silent: true });
            void saveLogin();
          }}
          windowActionBusy={windowControl.actionBusy}
          windowActionError={windowControl.actionError}
          onRefresh={() => void refreshTicket()}
          onAbort={cancelLogin}
          onSave={() => void saveLogin()}
          onCancel={cancelLogin}
        />
      )}

      {deleteTarget === null ? null : (
        <ConfirmDialog
          title="删除网站账号"
          message={deleteMessage(deleteTarget)}
          confirmLabel="删除"
          tone="danger"
          busy={deleteBusy}
          error={deleteError}
          onConfirm={() => void confirmDelete()}
          onCancel={() => {
            if (!deleteBusy) setDeleteTarget(null);
          }}
        />
      )}

      {revokeTarget === null ? null : (
        <ConfirmDialog
          title="清除登录态"
          message={`确定要清除网站账号「${revokeTarget.alias}」的登录态吗？此操作会立即作废底层已加密保存的登录态，账号下次使用时需要重新登录；账号的别名、备注与绑定域等元数据会保留。`}
          confirmLabel="清除登录态"
          tone="danger"
          busy={revokeBusy}
          error={revokeError}
          onConfirm={() => void confirmRevoke()}
          onCancel={() => {
            if (!revokeBusy) setRevokeTarget(null);
          }}
        />
      )}

      {grantTarget === null ? null : (
        <ConfirmDialog
          title="撤销本地地址放行"
          message={`确定要撤销对「${grantTarget.origin}」的访问放行吗？撤销后再次访问该地址会重新询问授权。`}
          confirmLabel="撤销放行"
          tone="danger"
          busy={grantBusy}
          error={grantError}
          onConfirm={() => void confirmRemoveGrant()}
          onCancel={() => {
            if (!grantBusy) setGrantTarget(null);
          }}
        />
      )}
    </div>
  );
}
