import { describe, expect, it } from 'vitest';
import type { Dependencies } from './deps.js';
import { resolveExplicitBrowserProfileKey } from './executors.js';

describe('resolveExplicitBrowserProfileKey device-trust guard (Issue #57 R9 P2)', () => {
  const deps = (profile: { status: string; expiresAt: string } | null) =>
    ({
      config: { workspaceId: 'ws-1', actorId: 'actor-1' },
      browserProfileStore: {
        getProfile: async () => profile,
      },
    }) as unknown as Dependencies;

  it('refuses device.* before touching the store', async () => {
    await expect(
      resolveExplicitBrowserProfileKey(deps(null), { browserProfileKey: 'device.douyin.com' }),
    ).rejects.toThrow(/设备信任态由网络代理与反爬分区管理，不能绑定到工作流步骤/u);
  });

  it('keeps profile.* and auto.* behaviour unchanged', async () => {
    const active = { status: 'active', expiresAt: new Date(Date.now() + 86_400_000).toISOString() };
    await expect(
      resolveExplicitBrowserProfileKey(deps(active), { browserProfileKey: 'profile.acc-1' }),
    ).resolves.toBe('profile.acc-1');
    await expect(
      resolveExplicitBrowserProfileKey(deps(null), { browserProfileKey: 'auto.douyin.com' }),
    ).resolves.toBeUndefined();
    await expect(
      resolveExplicitBrowserProfileKey(deps(active), { browserProfileKey: '  ' }),
    ).resolves.toBeUndefined();
  });
});
