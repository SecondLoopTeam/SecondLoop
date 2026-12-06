import { useCallback, useEffect, useState } from 'react';
import {
  applyTheme,
  readThemePreference,
  writeThemePreference,
  type ThemePreference,
} from './theme.js';

/**
 * The appearance preference, as the two entry points see it.
 *
 * Both the top bar's icon button and the settings dialog's three-way radio read and write
 * this one state, so they can never disagree — and neither of them writes the `dark` class
 * itself. `applyTheme` is the only writer, and `system` re-resolves whenever the OS changes
 * its mind.
 */
export function useTheme() {
  const [preference, setPreference] = useState<ThemePreference>(() => readThemePreference());
  const [prefersDark, setPrefersDark] = useState(
    () => globalThis.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false,
  );

  useEffect(() => {
    const query = globalThis.matchMedia?.('(prefers-color-scheme: dark)');
    if (query === undefined) return;
    const onChange = (event: MediaQueryListEvent): void => setPrefersDark(event.matches);
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, []);

  useEffect(() => {
    applyTheme(preference, prefersDark);
  }, [preference, prefersDark]);

  const choose = useCallback((next: ThemePreference) => {
    writeThemePreference(next);
    setPreference(next);
  }, []);

  return {
    preference,
    /** What the palette actually is right now; the icon button toggles this. */
    isDark: preference === 'dark' || (preference === 'system' && prefersDark),
    choose,
    toggle: () =>
      choose(preference === 'dark' || (preference === 'system' && prefersDark) ? 'light' : 'dark'),
  };
}
