import { useEffect, useRef, useState } from 'react';
import type { BrowserProfileSummary } from '@secondloop/core';
import { Icon } from '../icons/Icon.js';
import {
  completeBrowserLogin,
  createBrowserProfile,
  deleteBrowserProfile,
  issueBrowserLiveViewTicket,
  releaseBrowserSession,
  startBrowserLoginSession,
  updateBrowserProfile,
  type BrowserLoginSession,
} from '../api.js';
import { BrowserLiveViewModal } from './BrowserLiveViewModal.js';
import { describeBrowserError } from './browser-errors.js';

/**
 * 设置 → 账号连接.
 *
 * Lists the workspace's browser login profiles, lets the operator create one, re-login
 * through the interactive Live View, edit the domain allowlist, or revoke/delete. It never
 * shows or requests a cookie: the login happens entirely inside the remote page, and only the
 * control plane ever decrypts the saved state.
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
  active: { label: '已连接', className: 'bg-success/15 text-success', dot: 'bg-success' },
  pending_login: {
    label: '需登录',
    className: 'bg-warning-soft/50 text-warning',
    dot: 'bg-warning',
  },
  expired: { label: '需重新登录', className: 'bg-warning-soft/50 text-warning', dot: 'bg-warning' },
  revoked: { label: '已撤销', className: 'bg-danger-soft/50 text-danger', dot: 'bg-danger' },
};

const FIELD_CLASS =
  'h-7 rounded-lg border border-border bg-surface-raised px-space-sm font-body-sm text-body-sm text-text-primary focus:border-accent focus:outline-none';

function parseDomains(raw: string): string[] {
  return raw
    .split(/[\n,]/u)
    .map((value) => value.trim())
    .filter((value) => value !== '');
}

function formatTime(iso: string | undefined): string {
  if (iso === undefined) return '尚未验证';
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return '尚未验证';
  return new Date(at).toLocaleString('zh-CN', { hour12: false });
}

export function BrowserProfilesTab(props: BrowserProfilesTabProps) {
  const [form, setForm] = useState({
    profileKey: '',
    displayName: '',
    startUrl: '',
    allowedDomains: '',
  });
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
  const [loginBusy, setLoginBusy] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);

  /**
   * The session this tab opened and therefore owns.
   *
   * Closing the settings dialog unmounts this component without running `cancelLogin`, and a
   * browser container that nobody released holds a concurrency slot for ten minutes — two of
   * those and every later "去登录" answers 429. The ref is read on unmount, including for a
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

  const submitCreate = async () => {
    setCreateError(null);
    const profileKey = form.profileKey.trim();
    const displayName = form.displayName.trim();
    const startUrl = form.startUrl.trim();
    const allowedDomains = parseDomains(form.allowedDomains);
    if (profileKey === '' || displayName === '' || startUrl === '') {
      setCreateError('请填写名称、Profile Key 与登录入口 URL');
      return;
    }
    if (!/^[a-zA-Z0-9_-]+$/u.test(profileKey)) {
      setCreateError('Profile Key 只能包含字母、数字、下划线与连字符');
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
    } catch (error) {
      setLoginError(describeBrowserError(error));
    } finally {
      setLoginBusy(false);
    }
  };

  const refreshTicket = async () => {
    if (session === null) return;
    setLoginBusy(true);
    setLoginError(null);
    try {
      const refreshed = await issueBrowserLiveViewTicket(session.sessionId);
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

  const remove = async (profile: BrowserProfileSummary) => {
    const confirmed = window.confirm(
      `确定要删除账号连接「${profile.displayName}」吗？这会一并删除已加密保存的登录态，无法恢复。`,
    );
    if (!confirmed) return;
    try {
      await deleteBrowserProfile(profile.profileKey);
      await props.onReload();
    } catch (error) {
      window.alert(describeBrowserError(error));
    }
  };

  return (
    <div className="flex flex-col gap-space-md">
      <section className="flex flex-col gap-space-xs rounded-xl border border-border bg-surface p-space-md">
        <div className="flex items-center gap-1.5">
          <Icon name="verified_user" size={16} className="text-accent" />
          <h2 className="font-title-md text-title-md text-text-primary">账号连接</h2>
          <span className="font-body-sm text-body-sm text-text-secondary">
            预登录常用站点，工作流即可复用登录态浏览与采集
          </span>
        </div>
        <p className="font-body-sm text-body-sm text-text-muted">
          登录态以 AES-256-GCM 加密保存在服务端，前端与技能沙盒都无法接触 Cookie/Storage 明文。
        </p>

        {props.profiles.length === 0 ? (
          <p className="rounded-lg border border-dashed border-border bg-surface-sunken px-3 py-4 text-center font-body-sm text-body-sm text-text-muted">
            还没有任何账号连接，请在下方新建。
          </p>
        ) : (
          <ul className="flex flex-col gap-space-xs">
            {props.profiles.map((profile) => {
              const status = STATUS_COPY[profile.status];
              const focused = profile.profileKey === props.focusProfileKey;
              return (
                <li
                  key={profile.id}
                  ref={focused ? focusedRef : undefined}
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
                        {profile.status === 'active' ? '重新登录' : '去登录'}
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
                        onClick={() => void remove(profile)}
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
          <Icon name="add" size={16} className="text-accent" />
          <h2 className="font-title-md text-title-md text-text-primary">新建账号连接</h2>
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
            <label className="font-label-sm text-label-sm text-text-primary">Profile Key</label>
            <input
              className={`${FIELD_CLASS} font-mono-sm`}
              value={form.profileKey}
              placeholder="如 github-research"
              onChange={(event) => patch({ profileKey: event.target.value })}
            />
          </div>
          <div className="col-span-2 flex flex-col gap-0.5">
            <label className="font-label-sm text-label-sm text-text-primary">登录入口 URL</label>
            <input
              className={`${FIELD_CLASS} font-mono-sm`}
              value={form.startUrl}
              placeholder="https://github.com/login"
              onChange={(event) => patch({ startUrl: event.target.value })}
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
              onChange={(event) => patch({ allowedDomains: event.target.value })}
              className="w-full resize-none rounded-lg border border-border bg-surface-raised p-2 font-mono-sm text-mono-sm text-text-primary focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15"
            />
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
            {creating ? '创建中…' : '新建连接'}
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
          guidance="在此窗口内完成该站点的登录（账号密码 / OAuth / 二次验证 / 人机验证），完成后点击「保存登录态」。"
          embedUrl={session.embedUrl}
          deadlineAt={session.expiresAt}
          busy={loginBusy}
          error={loginError}
          savingLabel="保存登录态"
          onRefresh={() => void refreshTicket()}
          onAbort={cancelLogin}
          onSave={() => void saveLogin()}
          onCancel={cancelLogin}
        />
      )}
    </div>
  );
}
