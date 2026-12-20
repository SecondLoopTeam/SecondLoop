import { useCallback, useEffect, useRef, useState } from 'react';
import type { BrowserProfileSummary, LocalAccessGrant } from '@secondloop/core';
import { Icon } from '../icons/Icon.js';
import {
  completeBrowserLogin,
  createBrowserProfile,
  deleteBrowserProfile,
  deleteLocalAccessGrant,
  issueBrowserLiveViewTicket,
  listLocalAccessGrants,
  releaseBrowserSession,
  revokeBrowserProfile,
  startBrowserLoginSession,
  updateBrowserProfile,
  type BrowserLoginSession,
} from '../api.js';
import { BrowserLiveViewModal } from './BrowserLiveViewModal.js';
import { ConfirmDialog } from './ConfirmDialog.js';
import { describeBrowserError } from './browser-errors.js';

/**
 * 设置 → 网站会话.
 *
 * Lists the workspace's remembered site sessions (auto-saved by main domain and optional
 * pre-login entries), lets the operator re-login through the interactive Live View, edit the
 * domain allowlist, clear saved state (revoke), or delete the row; and manages the persisted
 * 「已放行的本地地址」 grants. It never shows or requests a cookie: the login happens entirely
 * inside the remote page, and only the control plane ever decrypts the saved state.
 */
export interface BrowserProfilesTabProps {
  profiles: BrowserProfileSummary[];
  onReload(): void | Promise<void>;
  /** A profile to highlight and scroll into view, e.g. the one a pre-run check sent us to. */
  focusProfileKey?: string;
}

const STATUS_COPY: Record<
  BrowserProfileSummary['status'],
  { label: string; className: string; dot: string }
> = {
  active: { label: '已登录', className: 'bg-success/15 text-success', dot: 'bg-success' },
  pending_login: {
    label: '需重新登录',
    className: 'bg-warning-soft/50 text-warning',
    dot: 'bg-warning',
  },
  expired: { label: '已过期', className: 'bg-warning-soft/50 text-warning', dot: 'bg-warning' },
  revoked: { label: '需重新登录', className: 'bg-danger-soft/50 text-danger', dot: 'bg-danger' },
};

const FIELD_CLASS =
  'h-7 rounded-lg border border-border bg-surface-raised px-space-sm font-body-sm text-body-sm text-text-primary focus:border-accent focus:outline-none';

function parseDomains(raw: string): string[] {
  return raw
    .split(/[\n,]/u)
    .map((value) => value.trim())
    .filter((value) => value !== '');
}

/**
 * Derive the allowlist an operator most likely wants from the login entry URL: the bare main
 * domain plus its wildcard subdomain rule. `www.` is a presentation host, not the site's
 * identity, so it is dropped — `https://www.douyin.com/` suggests `douyin.com` and
 * `*.douyin.com`. Returns `[]` for an unusable URL so callers leave the field untouched.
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

function formatTime(iso: string | undefined): string {
  if (iso === undefined) return '尚未验证';
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return '尚未验证';
  return new Date(at).toLocaleString('zh-CN', { hour12: false });
}

function formatExpiry(iso: string | undefined): string {
  if (iso === undefined) return '未设置';
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return '未设置';
  return new Date(at).toLocaleString('zh-CN', { hour12: false });
}

export function BrowserProfilesTab(props: BrowserProfilesTabProps) {
  const [form, setForm] = useState({
    profileKey: '',
    displayName: '',
    startUrl: '',
    allowedDomains: '',
  });
  // Once the operator edits the allowlist by hand, the URL must stop overwriting it.
  const [domainsTouched, setDomainsTouched] = useState(false);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [editDomains, setEditDomains] = useState('');
  const [editError, setEditError] = useState<string | null>(null);
  const [editBusy, setEditBusy] = useState(false);

  /**
   * The card the shell asked us to locate. Scrolled to once per request, so the highlight
   * survives re-renders without yanking the list back every time the operator scrolls.
   */
  const focusedRef = useRef<HTMLLIElement | null>(null);
  useEffect(() => {
    const el = focusedRef.current;
    if (el === null) return;
    if (typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'nearest' });
  }, [props.focusProfileKey, props.profiles]);

  const [login, setLogin] = useState<{ profileKey: string; displayName: string } | null>(null);
  const [session, setSession] = useState<BrowserLoginSession | null>(null);
  // The session-window expiry, kept apart from the short-lived Live View ticket: refreshing
  // the ticket replaces `session` but must not shorten the visible login countdown.
  const [deadlineAt, setDeadlineAt] = useState<string | null>(null);
  const [loginBusy, setLoginBusy] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);

  const [deleteTarget, setDeleteTarget] = useState<BrowserProfileSummary | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const [revokeTarget, setRevokeTarget] = useState<BrowserProfileSummary | null>(null);
  const [revokeBusy, setRevokeBusy] = useState(false);
  const [revokeError, setRevokeError] = useState<string | null>(null);

  const [grants, setGrants] = useState<LocalAccessGrant[]>([]);
  const [grantsLoading, setGrantsLoading] = useState(true);
  const [grantsError, setGrantsError] = useState<string | null>(null);
  const [grantTarget, setGrantTarget] = useState<LocalAccessGrant | null>(null);
  const [grantBusy, setGrantBusy] = useState(false);
  const [grantError, setGrantError] = useState<string | null>(null);

  const reloadGrants = useCallback(async () => {
    setGrantsLoading(true);
    try {
      const result = await listLocalAccessGrants();
      setGrants(result.grants);
      setGrantsError(null);
    } catch (error) {
      setGrantsError(describeBrowserError(error));
    } finally {
      setGrantsLoading(false);
    }
  }, []);

  useEffect(() => {
    void reloadGrants();
  }, [reloadGrants]);

  /**
   * The session this tab opened and therefore owns.
   *
   * Closing the settings dialog unmounts this component without running `cancelLogin`, and a
   * browser container that nobody released holds a concurrency slot for ten minutes — two of
   * those and every later "重新登录" answers 429. The ref is read on unmount, including for a
   * session whose creation was still in flight when the dialog closed.
   */
  const ownedSessionRef = useRef<string | null>(null);
  const unmountedRef = useRef(false);
  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      const owned = ownedSessionRef.current;
      ownedSessionRef.current = null;
      if (owned !== null) void releaseBrowserSession(owned).catch(() => undefined);
    };
  }, []);

  const patch = (next: Partial<typeof form>) => setForm((cur) => ({ ...cur, ...next }));

  // Typing into the login URL suggests the allowlist until the operator touches it directly.
  const handleStartUrlChange = (value: string) => {
    setForm((cur) => {
      const next = { ...cur, startUrl: value };
      if (!domainsTouched) {
        const suggestion = suggestAllowedDomains(value);
        if (suggestion.length > 0) next.allowedDomains = suggestion.join('\n');
      }
      return next;
    });
  };

  const handleAllowedDomainsChange = (value: string) => {
    setDomainsTouched(true);
    patch({ allowedDomains: value });
  };

  const submitCreate = async () => {
    setCreateError(null);
    const profileKey = form.profileKey.trim();
    const displayName = form.displayName.trim();
    const startUrl = form.startUrl.trim();
    const allowedDomains = parseDomains(form.allowedDomains);
    if (profileKey === '' || displayName === '' || startUrl === '') {
      setCreateError('请填写名称、会话标识与登录入口地址');
      return;
    }
    if (!/^[a-zA-Z0-9._-]{1,200}$/u.test(profileKey)) {
      setCreateError('会话标识只能包含字母、数字、点、下划线与连字符（最长 200 个字符）');
      return;
    }
    if (allowedDomains.length === 0) {
      setCreateError('请至少填写一个允许域名（如 example.com 或 *.example.com）');
      return;
    }
    setCreating(true);
    try {
      await createBrowserProfile({ profileKey, displayName, startUrl, allowedDomains });
      setForm({ profileKey: '', displayName: '', startUrl: '', allowedDomains: '' });
      setDomainsTouched(false);
      await props.onReload();
    } catch (error) {
      setCreateError(describeBrowserError(error));
    } finally {
      setCreating(false);
    }
  };

  const startLogin = async (profile: BrowserProfileSummary) => {
    setLoginError(null);
    setLogin({ profileKey: profile.profileKey, displayName: profile.displayName });
    setSession(null);
    setDeadlineAt(null);
    setLoginBusy(true);
    try {
      const opened = await startBrowserLoginSession(profile.profileKey);
      if (unmountedRef.current) {
        // The dialog closed while the container was starting; release it rather than leak.
        void releaseBrowserSession(opened.sessionId).catch(() => undefined);
        return;
      }
      ownedSessionRef.current = opened.sessionId;
      setSession(opened);
      // A settings-page login session no longer carries a wait deadline (Issue #30 removed
      // the human-login timeout), so `expiresAt` is absent and the modal shows a steady wait.
      // A legacy backend that still returns it supplies the countdown.
      setDeadlineAt(opened.expiresAt ?? null);
    } catch (error) {
      setLoginError(describeBrowserError(error));
    } finally {
      setLoginBusy(false);
    }
  };

  // A pre-run 「去登录」 hands this tab one session to open. Launch it exactly once per request
  // so a profiles reload (or any re-render) cannot pop a second login window.
  const autoLoginForRef = useRef<string | null>(null);
  useEffect(() => {
    const key = props.focusProfileKey;
    if (key === undefined) return;
    if (autoLoginForRef.current === key) return;
    const profile = props.profiles.find((entry) => entry.profileKey === key);
    if (profile === undefined) return;
    autoLoginForRef.current = key;
    void startLogin(profile);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.focusProfileKey, props.profiles]);

  const refreshTicket = async () => {
    if (session === null) return;
    setLoginBusy(true);
    setLoginError(null);
    try {
      const refreshed = await issueBrowserLiveViewTicket(session.sessionId);
      // Re-issue only the embed URL; keep the session-window deadline so refreshing does not
      // silently reset the countdown to the ticket's 60s clock.
      setSession(refreshed);
    } catch (error) {
      setLoginError(describeBrowserError(error));
    } finally {
      setLoginBusy(false);
    }
  };

  const saveLogin = async () => {
    if (login === null || session === null) return;
    setLoginBusy(true);
    setLoginError(null);
    try {
      await completeBrowserLogin(session.sessionId, login.profileKey);
      // The control plane released the container as part of saving; this tab no longer owns it.
      ownedSessionRef.current = null;
      setLogin(null);
      setSession(null);
      setDeadlineAt(null);
      await props.onReload();
    } catch (error) {
      setLoginError(describeBrowserError(error));
    } finally {
      setLoginBusy(false);
    }
  };

  const cancelLogin = () => {
    const owned = ownedSessionRef.current;
    ownedSessionRef.current = null;
    if (owned !== null) void releaseBrowserSession(owned).catch(() => undefined);
    setLogin(null);
    setSession(null);
    setDeadlineAt(null);
    setLoginError(null);
  };

  const beginEdit = (profile: BrowserProfileSummary) => {
    setEditingKey(profile.profileKey);
    setEditDomains(profile.allowedDomains.join('\n'));
    setEditError(null);
  };

  const saveEdit = async () => {
    if (editingKey === null) return;
    const allowedDomains = parseDomains(editDomains);
    if (allowedDomains.length === 0) {
      setEditError('请至少保留一个允许域名');
      return;
    }
    setEditBusy(true);
    setEditError(null);
    try {
      await updateBrowserProfile(editingKey, { allowedDomains });
      setEditingKey(null);
      await props.onReload();
    } catch (error) {
      setEditError(describeBrowserError(error));
    } finally {
      setEditBusy(false);
    }
  };

  const openDelete = (profile: BrowserProfileSummary) => {
    setDeleteTarget(profile);
    setDeleteError(null);
  };

  const confirmDelete = async () => {
    if (deleteTarget === null) return;
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      await deleteBrowserProfile(deleteTarget.profileKey);
      setDeleteTarget(null);
      await props.onReload();
    } catch (error) {
      setDeleteError(describeBrowserError(error));
    } finally {
      setDeleteBusy(false);
    }
  };

  const openRevoke = (profile: BrowserProfileSummary) => {
    setRevokeTarget(profile);
    setRevokeError(null);
  };

  const confirmRevoke = async () => {
    if (revokeTarget === null) return;
    setRevokeBusy(true);
    setRevokeError(null);
    try {
      await revokeBrowserProfile(revokeTarget.profileKey);
      setRevokeTarget(null);
      await props.onReload();
    } catch (error) {
      setRevokeError(describeBrowserError(error));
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
      setGrantError(describeBrowserError(error));
    } finally {
      setGrantBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-space-md">
      <section className="flex flex-col gap-space-xs rounded-xl border border-border bg-surface p-space-md">
        <div className="flex items-center gap-1.5">
          <Icon name="verified_user" size={16} className="text-accent" />
          <h2 className="font-title-md text-title-md text-text-primary">网站会话</h2>
          <span className="font-body-sm text-body-sm text-text-secondary">
            自动记住已登录的站点，工作流按网站自动复用登录态
          </span>
        </div>
        <p className="font-body-sm text-body-sm text-text-muted">
          登录态以加密方式保存在服务端，前端与技能沙盒都无法接触登录凭据与本地存储的明文。
        </p>

        {props.profiles.length === 0 ? (
          <p className="rounded-lg border border-dashed border-border bg-surface-sunken px-3 py-4 text-center font-body-sm text-body-sm text-text-muted">
            还没有已记住的网站会话；运行遇到登录页时可在弹窗内完成登录，或在下方的「提前预登录站点」里手动添加。
          </p>
        ) : (
          <ul className="flex flex-col gap-space-xs">
            {props.profiles.map((profile) => {
              const status = STATUS_COPY[profile.status];
              const focused = profile.profileKey === props.focusProfileKey;
              const automatic = profile.profileKey.startsWith('auto.');
              return (
                <li
                  key={profile.id}
                  ref={focused ? focusedRef : undefined}
                  data-browser-profile={profile.profileKey}
                  {...(focused ? { 'data-focused-profile': 'true' } : {})}
                  className={`flex flex-col gap-1.5 rounded-lg border bg-surface-sunken/50 p-space-sm ${
                    focused ? 'border-accent ring-2 ring-accent' : 'border-border/60'
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <span className="font-label-md text-label-md text-text-primary">
                        {profile.displayName}
                      </span>
                      <span className="rounded bg-surface px-1.5 py-0.5 font-mono-sm text-mono-sm text-text-secondary">
                        {profile.profileKey}
                      </span>
                      <span className="rounded bg-surface px-1.5 py-0.5 font-label-sm text-label-sm text-text-muted">
                        {automatic ? '自动记忆' : '提前预登录'}
                      </span>
                      <span
                        className={`inline-flex h-5 items-center gap-1.5 rounded-lg px-2 font-label-sm text-label-sm ${status.className}`}
                      >
                        <span className={`h-1.5 w-1.5 rounded-full ${status.dot}`} />
                        {status.label}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => void startLogin(profile)}
                        className="h-6 rounded-lg bg-accent-solid px-2.5 font-label-sm text-label-sm text-white hover:bg-accent-solid-hover"
                      >
                        重新登录
                      </button>
                      <button
                        type="button"
                        data-browser-action="revoke"
                        onClick={() => openRevoke(profile)}
                        className="h-6 rounded-lg border border-warning/40 bg-warning-soft/40 px-2 font-label-sm text-label-sm text-warning-ink hover:bg-warning-soft"
                      >
                        清除登录态
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          editingKey === profile.profileKey ? setEditingKey(null) : beginEdit(profile)
                        }
                        className="h-6 rounded-lg border border-border bg-surface-raised px-2 font-label-sm text-label-sm text-text-primary hover:bg-surface-sunken"
                      >
                        编辑域名
                      </button>
                      <button
                        type="button"
                        data-browser-action="delete"
                        onClick={() => openDelete(profile)}
                        className="h-6 rounded-lg border border-danger/40 bg-danger-soft/40 px-2 font-label-sm text-label-sm text-danger hover:bg-danger-soft"
                      >
                        删除
                      </button>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-body-sm text-body-sm text-text-secondary">
                    <span className="truncate" title={profile.allowedDomains.join(', ')}>
                      允许域名：{profile.allowedDomains.join('、') || '（无）'}
                    </span>
                    <span className="text-text-muted">最近验证：{formatTime(profile.lastVerifiedAt)}</span>
                    <span className="text-text-muted">有效期至：{formatExpiry(profile.expiresAt)}</span>
                  </div>
                  {editingKey === profile.profileKey ? (
                    <div className="flex flex-col gap-1 rounded-lg border border-border bg-surface p-2">
                      <label className="font-label-sm text-label-sm text-text-primary">
                        允许域名（逗号或换行分隔）
                      </label>
                      <textarea
                        rows={2}
                        value={editDomains}
                        onChange={(event) => setEditDomains(event.target.value)}
                        className="w-full resize-none rounded-lg border border-border bg-surface-raised p-2 font-mono-sm text-mono-sm text-text-primary focus:border-accent focus:outline-none"
                      />
                      {editError === null ? null : (
                        <span className="font-label-sm text-label-sm text-danger">{editError}</span>
                      )}
                      <div className="flex justify-end gap-1.5">
                        <button
                          type="button"
                          onClick={() => setEditingKey(null)}
                          className="h-6 rounded-lg border border-border bg-surface-raised px-2 font-label-sm text-label-sm text-text-primary hover:bg-surface-sunken"
                        >
                          取消
                        </button>
                        <button
                          type="button"
                          disabled={editBusy}
                          onClick={() => void saveEdit()}
                          className="h-6 rounded-lg bg-accent-solid px-2.5 font-label-sm text-label-sm text-white hover:bg-accent-solid-hover disabled:opacity-40"
                        >
                          {editBusy ? '保存中…' : '保存'}
                        </button>
                      </div>
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section className="flex flex-col gap-space-xs rounded-xl border border-border bg-surface p-space-md">
        <div className="flex items-center gap-1.5">
          <Icon name="network_check" size={16} className="text-accent" />
          <h2 className="font-title-md text-title-md text-text-primary">已放行的本地地址</h2>
          <span className="font-body-sm text-body-sm text-text-secondary">
            允许浏览器访问的本机或局域网来源地址
          </span>
        </div>
        <p className="font-body-sm text-body-sm text-text-muted">
          仅对下列来源地址放行；撤销后再次访问会重新询问授权。
        </p>
        {grantsError === null ? null : (
          <p className="rounded-lg bg-danger-soft/50 px-2.5 py-1.5 font-body-sm text-body-sm text-danger-ink">
            {grantsError}
          </p>
        )}
        {grantsLoading ? (
          <p className="rounded-lg border border-dashed border-border bg-surface-sunken px-3 py-3 text-center font-body-sm text-body-sm text-text-muted">
            正在读取已放行的本地地址…
          </p>
        ) : grants.length === 0 ? (
          <p className="rounded-lg border border-dashed border-border bg-surface-sunken px-3 py-3 text-center font-body-sm text-body-sm text-text-muted">
            尚未放行任何本地地址。
          </p>
        ) : (
          <ul className="flex flex-col gap-space-xs">
            {grants.map((grant) => (
              <li
                key={grant.origin}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/60 bg-surface-sunken/50 p-space-sm"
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
                  className="h-6 rounded-lg border border-danger/40 bg-danger-soft/40 px-2 font-label-sm text-label-sm text-danger hover:bg-danger-soft"
                >
                  撤销放行
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="flex flex-col gap-space-xs rounded-xl border border-border bg-surface p-space-md">
        <div className="flex items-center gap-1.5">
          <Icon name="add" size={16} className="text-accent" />
          <h2 className="font-title-md text-title-md text-text-primary">提前预登录站点</h2>
          <span className="font-body-sm text-body-sm text-text-secondary">
            可选：提前登录常用站点，运行时自动按网站复用
          </span>
        </div>
        <div className="grid grid-cols-2 gap-x-space-md gap-y-space-xs">
          <div className="flex flex-col gap-0.5">
            <label className="font-label-sm text-label-sm text-text-primary">名称</label>
            <input
              className={FIELD_CLASS}
              value={form.displayName}
              placeholder="如 GitHub 调研"
              onChange={(event) => patch({ displayName: event.target.value })}
            />
          </div>
          <div className="flex flex-col gap-0.5">
            <label className="font-label-sm text-label-sm text-text-primary">会话标识</label>
            <input
              className={`${FIELD_CLASS} font-mono-sm`}
              value={form.profileKey}
              placeholder="如 github-research"
              onChange={(event) => patch({ profileKey: event.target.value })}
            />
          </div>
          <div className="col-span-2 flex flex-col gap-0.5">
            <label className="font-label-sm text-label-sm text-text-primary">登录入口地址</label>
            <input
              className={`${FIELD_CLASS} font-mono-sm`}
              value={form.startUrl}
              placeholder="https://github.com/login"
              onChange={(event) => handleStartUrlChange(event.target.value)}
            />
          </div>
          <div className="col-span-2 flex flex-col gap-0.5">
            <label className="font-label-sm text-label-sm text-text-primary">
              允许域名（逗号或换行分隔）
            </label>
            <textarea
              rows={2}
              value={form.allowedDomains}
              placeholder={'github.com\n*.githubusercontent.com'}
              onChange={(event) => handleAllowedDomainsChange(event.target.value)}
              className="w-full resize-none rounded-lg border border-border bg-surface-raised p-2 font-mono-sm text-mono-sm text-text-primary focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15"
            />
            <p className="font-body-sm text-body-sm text-text-muted">
              允许域名限定登录窗口可以访问的站点范围；从登录入口自动推导后，你可按需增删。
            </p>
          </div>
        </div>
        {createError === null ? null : (
          <p className="rounded-lg bg-danger-soft/50 px-2.5 py-1.5 font-body-sm text-body-sm text-danger">
            {createError}
          </p>
        )}
        <div className="flex justify-end">
          <button
            type="button"
            disabled={creating}
            onClick={() => void submitCreate()}
            className="h-7 rounded-lg bg-accent-solid px-3 font-label-md text-label-md text-white hover:bg-accent-solid-hover disabled:opacity-40"
          >
            {creating ? '创建中…' : '添加预登录站点'}
          </button>
        </div>
      </section>

      {login === null ? null : session === null ? (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-text-primary/30 p-space-lg">
          <div className="rounded-xl border border-border bg-surface p-space-lg text-center modal-shadow">
            <p className="font-body-md text-body-md text-text-primary">正在拉起登录窗口…</p>
            {loginError === null ? null : (
              <p className="mt-2 font-body-sm text-body-sm text-danger">{loginError}</p>
            )}
            <button
              type="button"
              onClick={cancelLogin}
              className="mt-3 h-7 rounded-lg border border-border bg-surface-raised px-3 font-label-md text-label-md text-text-primary hover:bg-surface-sunken"
            >
              取消
            </button>
          </div>
        </div>
      ) : (
        <BrowserLiveViewModal
          title={`登录「${login.displayName}」`}
          accountLabel={login.displayName}
          guidance="在此窗口内完成该站点的登录（账号密码 / 第三方授权 / 二次验证 / 人机验证），完成后点击「保存登录态」。"
          embedUrl={session.embedUrl}
          deadlineAt={deadlineAt ?? undefined}
          mode="prelogin"
          busy={loginBusy}
          error={loginError}
          savingLabel="保存登录态"
          onRefresh={() => void refreshTicket()}
          onAbort={cancelLogin}
          onSave={() => void saveLogin()}
          onCancel={cancelLogin}
        />
      )}

      {deleteTarget === null ? null : (
        <ConfirmDialog
          title="删除网站会话"
          message={`确定要删除网站会话「${deleteTarget.displayName}」吗？这会一并删除已加密保存的登录态，无法恢复。`}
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
          message={`确定要清除网站会话「${revokeTarget.displayName}」的登录态吗？清除后下次运行需要重新登录，可再次登录恢复。`}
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
