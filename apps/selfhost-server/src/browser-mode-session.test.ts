import { describe, expect, it } from 'vitest';
import type { SelfhostProxyStore } from '@secondloop/adapters-selfhost';
import { resolveNewSessionBrowserMode, resolveSessionBrowserMode } from './deps.js';

/**
 * Issue #57 UX R1 P1-3: the workspace 「浏览器桌面隐身模式」 switch is real.
 * `headfulModeAck` decides the BROWSER_MODE of every *new* session; a failed settings read
 * keeps the deployment default (fail-safe) rather than blocking browser work.
 */
describe('resolveSessionBrowserMode (UX R1 P1-3)', () => {
  it('maps the workspace setting to the real container mode', () => {
    expect(resolveSessionBrowserMode(true, 'headless')).toBe('headful');
    expect(resolveSessionBrowserMode(false, 'headful')).toBe('headless');
  });

  it('falls back to the deployment mode only when the setting is absent', () => {
    expect(resolveSessionBrowserMode(undefined, 'headful')).toBe('headful');
    expect(resolveSessionBrowserMode(undefined, 'headless')).toBe('headless');
  });
});

describe('resolveNewSessionBrowserMode (UX R1 P1-3)', () => {
  const proxyReturning = (settings: { headfulModeAck: boolean } | Error) =>
    ({
      getGlobalSettings: async () => {
        if (settings instanceof Error) throw settings;
        return settings;
      },
    }) as unknown as SelfhostProxyStore;

  it('reads the workspace setting on every call (true -> headful, false -> headless)', async () => {
    const config = { workspaceId: 'ws-1', browserMode: 'headless' as const };
    await expect(
      resolveNewSessionBrowserMode(proxyReturning({ headfulModeAck: true }), config),
    ).resolves.toBe('headful');
    await expect(
      resolveNewSessionBrowserMode(proxyReturning({ headfulModeAck: false }), {
        workspaceId: 'ws-1',
        browserMode: 'headful' as const,
      }),
    ).resolves.toBe('headless');
  });

  it('warns and falls back to config.browserMode when the settings read throws', async () => {
    await expect(
      resolveNewSessionBrowserMode(proxyReturning(new Error('db down')), {
        workspaceId: 'ws-1',
        browserMode: 'headful' as const,
      }),
    ).resolves.toBe('headful');
    await expect(
      resolveNewSessionBrowserMode(proxyReturning(new Error('db down')), {
        workspaceId: 'ws-1',
        browserMode: 'headless' as const,
      }),
    ).resolves.toBe('headless');
  });
});
