import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { CanvasStreamEvent } from '@secondloop/core';
import { deriveNodeStreams } from '@secondloop/ui-canvas';

function source(path: string): string {
  return readFileSync(new URL(path, import.meta.url), 'utf8');
}

function event(
  seq: number,
  nodeId: string,
  kind: CanvasStreamEvent['kind'],
  payload: Record<string, unknown> = {},
): CanvasStreamEvent {
  return { runId: 'run-1', nodeId, attempt: 1, seq, ts: seq, kind, payload };
}

/**
 * The canvas side of the browser-login loop: a `checkpoint_waiting` payload must reach the
 * step card as structured fields, and the first resolving terminal event must clear it so a
 * stale "需要登录验证" prompt does not outlive the login it was asking for.
 */
describe('browser_login checkpoint on the node stream', () => {
  it('parses the drawer fields out of a browser_login checkpoint', () => {
    const streams = deriveNodeStreams([
      event(1, 'step-1', 'node_started'),
      event(2, 'step-1', 'checkpoint_waiting', {
        checkpointKind: 'browser_login',
        browserSessionId: 'sess-1',
        profileKey: 'github',
        reason: '需要登录',
        loginUrl: 'https://github.com/login',
        suspended: false,
      }),
    ]);
    const stream = streams['step-1'];
    expect(stream?.waiting).toBe(true);
    expect(stream?.checkpoint?.checkpointKind).toBe('browser_login');
    expect(stream?.checkpoint?.browserSessionId).toBe('sess-1');
    expect(stream?.checkpoint?.profileKey).toBe('github');
    expect(stream?.checkpoint?.loginUrl).toBe('https://github.com/login');
  });

  it('clears the checkpoint once the step fills its artifact', () => {
    const streams = deriveNodeStreams([
      event(1, 'step-1', 'checkpoint_waiting', { checkpointKind: 'browser_login', suspended: true }),
      event(2, 'step-1', 'artifact_ready', { artifactId: 'art-1' }),
    ]);
    expect(streams['step-1']?.checkpoint).toBeUndefined();
    expect(streams['step-1']?.waiting).toBe(false);
  });
});

describe('browser login UI wiring', () => {
  const profiles = source('./BrowserProfilesTab.tsx');
  const drawer = source('./BrowserLoginDrawer.tsx');
  const modal = source('./BrowserLiveViewModal.tsx');
  const inspector = source('./NodeDetailDrawer.tsx');
  const settings = source('./SettingsDialog.tsx');
  const api = source('../api.ts');

  it('exposes the profile CRUD and login endpoints on the client', () => {
    expect(api).toContain('/browser/profiles');
    expect(api).toContain('/live-view-ticket');
    expect(api).toContain('/complete-login');
    expect(api).toContain('/resume');
    expect(api).toContain('/interruption-decision');
    expect(api).toContain('/local-access-grants');
    expect(api).toContain('/revoke');
  });

  it('renders metadata-only account cards and a guarded create form on the accounts tab', () => {
    const card = source('./BrowserAccountCard.tsx');
    expect(card).toContain('有效');
    expect(card).toContain('已过期');
    expect(card).toContain('待登录');
    expect(card).toContain('检测中');
    expect(profiles).toContain('新增网站账号');
    expect(profiles).toContain('请输入有效的目标网址');
  });

  it('offers an anonymous option and a create shortcut in the step profile picker', () => {
    expect(inspector).toContain('自动按网站匹配');
    expect(inspector).toContain('browserProfileKey');
    expect(inspector).toContain('新建网站会话');
  });

  it('resolves path A in place and path B by re-running the step', () => {
    expect(drawer).toContain('issueBrowserLiveViewTicket');
    expect(drawer).toContain('startBrowserLoginSession');
    expect(drawer).toContain('resumeBrowserCheckpoint');
  });

  it('embeds the Live View iframe with a connection state and a refresh action', () => {
    expect(modal).toContain('<iframe');
    // The countdown is a handshake ticket, not a login deadline: the visible state is the
    // socket's, and a refresh is offered when the socket is gone.
    expect(modal).toContain('连接已断开');
    expect(modal).toContain('重新连接');
    expect(modal).toContain('刷新重连');
  });

  it('adds an 账号连接 tab to the settings dialog', () => {
    expect(settings).toContain('网站会话');
    expect(settings).toContain('BrowserProfilesTab');
  });
});
