import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * The UX mock is what produced the stale 「你可以在下面的卡片里预览差异…」 screenshot.
 * Those flows are the living acceptance copy, so the stub must stay content-focused: no
 * card position and no button instructions in its closing prose.
 */
describe('UX mock provider closing prose', () => {
  const source = readFileSync(
    new URL('../../../../.ux-audit/mock-provider.mjs', import.meta.url),
    'utf8',
  );

  it('summarises the proposal instead of pointing at the card or its buttons', () => {
    expect(source).toContain('`修改方案：${proposal.summary}`');
    for (const forbidden of [
      '方案已经提交好了',
      '下面的卡片',
      '预览差异',
      '直接应用到画布',
    ]) {
      expect(source).not.toContain(forbidden);
    }
  });
});
