import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * The collapsed shared-settings trigger is the only control at the canvas's top-left, and
 * the audit measured it at 125×28 on a 390px viewport. Touch targets need 44px, while the
 * desktop chrome is deliberately compact; this pins both halves of that split.
 */
describe('shared settings touch target', () => {
  const rail = readFileSync(
    new URL('./shell/SharedSettingsRail.tsx', import.meta.url),
    'utf8',
  );

  it('is 44px tall on touch layouts and returns to the compact desktop height', () => {
    const trigger = rail
      .split('\n')
      .find((line) => line.includes('absolute left-3 top-3'));
    expect(trigger).toBeDefined();
    expect(trigger).toContain('h-11');
    expect(trigger).toContain('md:h-7');
  });
});
