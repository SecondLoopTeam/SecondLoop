import { describe, expect, it } from 'vitest';
import {
  EGRESS_CONTAINER_UNVERIFIED_MESSAGE,
  browserStaticBlockedPorts,
  egressRelayStatusEnabled,
} from '../src/browser-provider.js';

/**
 * Issue #57 R4 hardening that can be proven without a container:
 *
 * - P1-2: the relay port and the in-container SOCKS5 entry port (1080) are static blocked ports,
 *   independent of whether a relay session is currently live;
 * - P1-11: a relay-mode container must report `{enabled: true}` on `/egress-status`; anything
 *   else (old image, 404, malformed body) is false and triggers the fixed fail-closed message.
 */
describe('browserStaticBlockedPorts (R4 P1-2)', () => {
  it('always blocks the default relay port and the in-container SOCKS5 entry port', () => {
    const ports = browserStaticBlockedPorts();
    expect(ports).toEqual(expect.arrayContaining([3111, 1080, 3000, 9222, 9223]));
  });

  it('blocks a configured relay port plus explicit / env ports, dropping invalid values', () => {
    const ports = browserStaticBlockedPorts({
      relayPort: 4111,
      blockedLocalPorts: [6543, 0, 70000],
      envBlockedPorts: [9999, -1],
    });
    expect(ports).toEqual(expect.arrayContaining([4111, 1080, 6543, 9999]));
    expect(ports).not.toContain(0);
    expect(ports).not.toContain(70000);
    expect(ports).not.toContain(-1);
  });
});

describe('egressRelayStatusEnabled (R4 P1-11)', () => {
  it('accepts only a payload whose enabled flag is literally true', () => {
    expect(egressRelayStatusEnabled({ enabled: true, port: 1080 })).toBe(true);
    expect(egressRelayStatusEnabled({ enabled: false, port: 1080 })).toBe(false);
    expect(egressRelayStatusEnabled({ enabled: 'true' })).toBe(false);
    expect(egressRelayStatusEnabled({})).toBe(false);
    expect(egressRelayStatusEnabled(null)).toBe(false);
    expect(egressRelayStatusEnabled('<html>404</html>')).toBe(false);
    expect(egressRelayStatusEnabled([true])).toBe(false);
  });

  it('uses a fixed Chinese fail-closed message', () => {
    expect(EGRESS_CONTAINER_UNVERIFIED_MESSAGE).toContain('fail-closed');
    expect(EGRESS_CONTAINER_UNVERIFIED_MESSAGE).toContain('出口中继');
    expect(EGRESS_CONTAINER_UNVERIFIED_MESSAGE).not.toContain('proxy');
  });
});
