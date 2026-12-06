/**
 * The three-state appearance preference.
 *
 * `system` is stored as `system`, not resolved to a concrete theme at save time: an
 * operator who picked "follow the system" expects a later OS switch to be followed, and
 * persisting `dark` would quietly stop that.
 *
 * The `dark` class on `html` is the single switch — there is no parallel `light` class and
 * no second implementation. Everything else (the token layer, React Flow's repainted
 * chrome) keys off that one class.
 */

export type ThemePreference = 'system' | 'light' | 'dark';

export const THEME_STORAGE_KEY = 'sl.theme';

export function readThemePreference(): ThemePreference {
  try {
    const stored = localStorage.getItem(THEME_STORAGE_KEY);
    if (stored === 'light' || stored === 'dark' || stored === 'system') return stored;
  } catch {
    // A browser with storage disabled still has to render *something*; the system value is
    // the documented default, and losing the preference is not worth an error surface.
  }
  return 'system';
}

export function writeThemePreference(preference: ThemePreference): void {
  try {
    localStorage.setItem(THEME_STORAGE_KEY, preference);
  } catch {
    // Same reason as the read: the in-memory preference still applies for this session.
  }
}

/** Whether a preference resolves to the dark palette right now. */
export function resolvesToDark(preference: ThemePreference, prefersDark: boolean): boolean {
  if (preference === 'dark') return true;
  if (preference === 'light') return false;
  return prefersDark;
}

/** Apply a preference to the document, the one place the `dark` class is written. */
export function applyTheme(preference: ThemePreference, prefersDark: boolean): void {
  document.documentElement.classList.toggle('dark', resolvesToDark(preference, prefersDark));
}
