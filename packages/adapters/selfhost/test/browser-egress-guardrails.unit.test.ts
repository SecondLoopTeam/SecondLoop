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
