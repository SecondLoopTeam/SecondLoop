import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { loginCountdown } from './BrowserLiveViewModal.js';

function source(path: string): string {
  return readFileSync(new URL(path, import.meta.url), 'utf8');
}

const modal = source('./BrowserLiveViewModal.tsx');
const drawer = source('./BrowserLoginDrawer.tsx');
const app = source('../App.tsx');

describe('login countdown from the checkpoint deadline', () => {
  it('shows a five-minute countdown and is not expired at the start', () => {
    const now = 1_000_000;
    const deadline = new Date(now + 300_000).toISOString();
    const c = loginCountdown(deadline, now);
    expect(c.seconds).toBe(300);
    expect(c.text).toBe('05:00');
    expect(c.timedOut).toBe(false);
  });

  it('ticks down and flags the timeout at zero', () => {
    const now = 1_000_000;
    const deadline = new Date(now + 90_000).toISOString();
    expect(loginCountdown(deadline, now).text).toBe('01:30');
    expect(loginCountdown(deadline, now + 90_000).timedOut).toBe(true);
  });
});

describe('top task-context strip', () => {
  it('shows step, account, domain, countdown and the connection states', () => {
    expect(modal).toContain('步骤：');
    expect(modal).toContain('账号：');
    expect(modal).toContain('临时会话');
    expect(modal).toContain('剩余');
    expect(modal).toContain('等待已超时');
    expect(modal).toContain('已连接');
    expect(modal).toContain('连接中');
    expect(modal).toContain('连接已断开');
    expect(modal).toContain('刷新重连');
    expect(modal).toContain('放弃等待');
  });

  it('guides in plain Chinese and never leaks the English login-required string', () => {
    expect(modal).toContain('点击或输入即可直接操作此网页，完成扫码或账号密码登录');
    expect(drawer).toContain('chineseReason');
    expect(drawer).toContain('login required');
  });
});

describe('abandon wait is a real action', () => {
  it('calls abortBrowserCheckpoint and tells the shell to refresh', () => {
    expect(drawer).toContain('abortBrowserCheckpoint');
    expect(drawer).toContain('onAborted');
    expect(app).toContain('refreshPendingApprovals');
  });

  it('guards the abandon behind a confirmation', () => {
    expect(drawer).toContain('确定放弃本次登录等待？');
    expect(drawer).toContain('确认放弃等待');
  });
});

describe('reconnect degrades path A -> path B on a released session', () => {
  it('re-issues the ticket, then falls back to a fresh login session for the profile', () => {
    expect(drawer).toContain('const reconnect = useCallback');
    expect(drawer).toContain('issueBrowserLiveViewTicket(session.sessionId)');
    // The catch branch degrades to a fresh session (explicit profile or implicit site key)
    // instead of surfacing a 404 or demanding a pre-bound profileKey.
    expect(drawer).toContain('openFreshSession');
    expect(drawer).toMatch(/catch \{[\s\S]*?const opened = await openFreshSession\(\)/u);
  });
});

describe('path-B resume switches the shell onto the new run', () => {
  it('calls setSelectedRunId(newRunId) in onResumed', () => {
    expect(app).toMatch(/onResumed=\{\(newRunId\) => \{[\s\S]*?setSelectedRunId\(newRunId\)/u);
  });
});

describe('drawer closes when its checkpoint disappears', () => {
  it('watches pendingApprovals and closes the drawer for a resolved checkpoint', () => {
    expect(app).toContain('loginDrawerSeenRef');
    expect(app).toMatch(
      /entry\.checkpointKind === 'browser_login'[\s\S]*?setLoginDrawer\(null\)/u,
    );
  });
});

describe('preparing overlay is an accessible dialog', () => {
  it('has dialog semantics and a focus trap', () => {
    expect(drawer).toContain('aria-label="准备登录窗口"');
    expect(drawer).toContain('role="dialog"');
    expect(drawer).toContain('aria-modal="true"');
    expect(drawer).toContain('useModalFocusTrap');
  });
});

describe('layering', () => {
  it('puts the live view above the review modal and the top-bar menus', () => {
    expect(modal).toContain('z-[75]');
    expect(source('./ReviewModalShell.tsx')).toContain('z-[65]');
    expect((app.match(/z-\[60\]/gu) ?? []).length).toBeGreaterThanOrEqual(2);
  });
});
