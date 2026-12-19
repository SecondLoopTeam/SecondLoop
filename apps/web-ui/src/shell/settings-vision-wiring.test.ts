import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * Source-level wiring lock for the save-all path (Issue #25 Cap1 / P1#7).
 *
 * The footer 「保存全部」 button saves every slot at once; it must mirror the fresh verdicts
 * the server returned into `testState` (or drop stale entries), otherwise an old
 * `testState.agent.supportsVision` from a previous single-slot test shadows the saved badge
 * next time the dialog opens.
 */
const app = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');

describe('save-all settings syncs testState (Issue #25 Cap1)', () => {
  const start = app.indexOf('const handleSaveAllSettings');
  const end = app.indexOf('const handleTestSettings', start);
  const handler = start === -1 || end === -1 ? '' : app.slice(start, end);

  it('finds the save-all callback', () => {
    expect(handler).not.toBe('');
  });

  it('updates testState with the freshly saved verdicts after saving all slots', () => {
    expect(handler).toContain('setTestState(');
    expect(handler).toContain('supportsVision');
    expect(handler).toMatch(/saved\.agent[\s\S]*saved\.fastText[\s\S]*saved\.image/u);
    expect(handler).toMatch(/next\[role\] = \{ busy: false, supportsVision: view\.supportsVision \}/u);
  });
});
