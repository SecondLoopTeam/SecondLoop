import { describe, expect, it, vi } from 'vitest';
import { applyTheme, readThemePreference, resolvesToDark, writeThemePreference } from './theme.js';

/**
 * The appearance preference, as the plan states it: `html.dark` is the only switch, the
 * three states resolve through it, and `system` follows the OS in both directions.
 *
 * These are the cases a manual click-through cannot pin down — "follow the system" is
 * only correct if it flips *back* when the OS does, which needs the resolution rule tested
 * rather than the rendered result.
 */

describe('resolvesToDark', () => {
  it('pins light and dark regardless of the OS preference', () => {
    expect(resolvesToDark('light', true)).toBe(false);
    expect(resolvesToDark('dark', false)).toBe(true);
  });

  it('follows the OS in system mode, in both directions', () => {
    expect(resolvesToDark('system', true)).toBe(true);
    expect(resolvesToDark('system', false)).toBe(false);
  });
});

describe('applyTheme', () => {
  it('toggles the single dark class and leaves no second switch behind', () => {
    const classes = new Set<string>();
    vi.stubGlobal('document', {
      documentElement: {
        classList: {
          toggle: (name: string, on: boolean) => {
            if (on) classes.add(name);
            else classes.delete(name);
          },
        },
      },
    });

    applyTheme('dark', false);
    expect([...classes]).toEqual(['dark']);
    applyTheme('light', true);
    expect([...classes]).toEqual([]);
    applyTheme('system', true);
    expect([...classes]).toEqual(['dark']);

    vi.unstubAllGlobals();
  });
});

describe('the stored preference', () => {
  it('round-trips each of the three states', () => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
    });

    for (const preference of ['system', 'light', 'dark'] as const) {
      writeThemePreference(preference);
      expect(readThemePreference()).toBe(preference);
    }

    vi.unstubAllGlobals();
  });

  it('defaults to system when storage is empty or holds junk', () => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
    });

    expect(readThemePreference()).toBe('system');
    store.set('sl.theme', 'purple');
    expect(readThemePreference()).toBe('system');

    vi.unstubAllGlobals();
  });
});
