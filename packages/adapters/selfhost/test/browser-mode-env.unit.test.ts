import { describe, expect, it } from 'vitest';
import { containerEnvEntries } from '../src/docker.js';
import {
  resolveBrowserRuntimeMode,
  resolveBrowserRuntimeModeForSession,
} from '../src/browser-provider.js';

/**
 * Issue #57 M2: `BROWSER_MODE` must actually reach the browser container.
 *
 * `headless` is the default when the option is omitted (a deployment that never sets
 * `SECONDLOOP_BROWSER_MODE` keeps today's behavior), `headful` selects the Xvfb display, and the
 * docker env projection only allows those two closed values through.
 */
describe('BROWSER_MODE container env (Issue #57 M2)', () => {
  it('resolves the provider default to headless and honors an explicit headful', () => {
    expect(resolveBrowserRuntimeMode(undefined)).toBe('headless');
    expect(resolveBrowserRuntimeMode('headless')).toBe('headless');
    expect(resolveBrowserRuntimeMode('headful')).toBe('headful');
  });

  it('projects BROWSER_MODE onto the container env and drops anything outside the closed set', () => {
    expect(
      Object.fromEntries(
        containerEnvEntries({
          BROWSER_CDP_TOKEN: 't',
          BROWSER_MODE: 'headful',
          HOST_SECRET: 'leak',
        }),
      ),
    ).toEqual({ BROWSER_CDP_TOKEN: 't', BROWSER_MODE: 'headful' });

    expect(Object.fromEntries(containerEnvEntries({ BROWSER_MODE: 'headless' }))).toEqual({
      BROWSER_MODE: 'headless',
    });
    expect(Object.fromEntries(containerEnvEntries({ BROWSER_MODE: '--no-sandbox' }))).toEqual({});
    expect(Object.fromEntries(containerEnvEntries({ BROWSER_MODE: 'HEADFUL' }))).toEqual({});
  });
});


describe('per-session BROWSER_MODE resolver (Issue #57 UX R1 P1-3)', () => {
  it('awaits the injected resolver once per session and maps its value to the container mode', async () => {
    let calls = 0;
    const source = async () => {
      calls += 1;
      return 'headful' as const;
    };
    await expect(resolveBrowserRuntimeModeForSession(source)).resolves.toBe('headful');
    expect(calls).toBe(1);
    await expect(resolveBrowserRuntimeModeForSession(async () => 'headless' as const)).resolves.toBe(
      'headless',
    );
    await expect(resolveBrowserRuntimeModeForSession('headful')).resolves.toBe('headful');
    await expect(resolveBrowserRuntimeModeForSession(undefined)).resolves.toBe('headless');
  });
});
