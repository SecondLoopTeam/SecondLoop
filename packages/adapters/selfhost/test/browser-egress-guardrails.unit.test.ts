import { describe, expect, it } from 'vitest';
import { browserStaticBlockedPorts } from '../src/browser-provider.js';

describe('browserStaticBlockedPorts', () => {
  it('always blocks local infrastructure ports', () => {
    const ports = browserStaticBlockedPorts();
    expect(ports).toEqual(expect.arrayContaining([3000, 3099, 5174, 5432, 9222, 9223]));
  });

  it('blocks explicit / env ports and drops invalid values', () => {
    const ports = browserStaticBlockedPorts({
      blockedLocalPorts: [6543, 0, 70000],
      envBlockedPorts: [9999, -1],
    });
    expect(ports).toEqual(expect.arrayContaining([6543, 9999]));
    expect(ports).not.toContain(0);
    expect(ports).not.toContain(70000);
    expect(ports).not.toContain(-1);
  });
});

describe('local egress guardrail accepts pure direct policies', () => {
  it('allows direct with no rules and rejects tunnel/DNS/rule policies', async () => {
    const { assertLocalEgressSupported } = await import('../src/browser-provider.js');
    expect(() => assertLocalEgressSupported(undefined)).not.toThrow();
    expect(() =>
      assertLocalEgressSupported({
        kind: 'direct',
        mode: 'direct',
        rules: [],
        remoteDns: false,
      } as never),
    ).not.toThrow();
    expect(() =>
      assertLocalEgressSupported({ kind: 'node', targetId: 'n-1' } as never),
    ).toThrow(/不支持冻结的代理出口策略/u);
    expect(() =>
      assertLocalEgressSupported({ kind: 'direct', remoteDns: true } as never),
    ).toThrow(/不支持远程 DNS/u);
    expect(() =>
      assertLocalEgressSupported({ kind: 'direct', mode: 'relay', rules: [] } as never),
    ).toThrow(/不支持按站点规则/u);
    expect(() =>
      assertLocalEgressSupported({ kind: 'direct', rules: [{ id: 'r-1' }] } as never),
    ).toThrow(/不支持工作区代理\/站点出口规则/u);
  });
});
