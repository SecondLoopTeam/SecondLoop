import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * Source-level wiring locks for FIX-D (Issue #33): the two manual shared-settings entry points
 * must persist directly through `persistSharedSettings` (non-dry-run) rather than routing a
 * pure blackboard change through `propose()` (which dry-runs and can never apply it).
 *
 * The behavioural half lives in `shared-settings-persist.test.tsx`, which drives the real rail
 * and asserts the persisted `mutateWorkbench` call. The upload path can only be reached through
 * a native file-picker `change` that happy-dom cannot fire, so it is locked at the source here.
 */
const app = readFileSync(new URL('./App.tsx', import.meta.url), 'utf8');

describe('manual shared-settings write path (FIX-D)', () => {
  it('handleUploadSharedAssets persists via persistSharedSettings, never propose()', () => {
    const upload = app.slice(
      app.indexOf('const handleUploadSharedAssets = useCallback'),
      app.indexOf('/** Reveal one sensitive parameter'),
    );
    expect(upload).toContain("persistSharedSettings(next, '上传共享素材')");
    expect(upload).not.toContain('propose(');
  });

  it('handleBlackboardChange persists via persistSharedSettings, never propose()', () => {
    const handler = app.slice(
      app.indexOf('const handleBlackboardChange = useCallback'),
      app.indexOf('const highlight: FlowHighlight'),
    );
    expect(handler).toContain("persistSharedSettings(next, '编辑共享设定')");
    expect(handler).not.toContain('propose(');
  });

  it('persistSharedSettings writes non-dry-run (no dryRun flag) and commits to the undo stack', () => {
    const persist = app.slice(
      app.indexOf('const flushSharedPersist = useCallback'),
      app.indexOf('const persistSharedSettings = useCallback'),
    );
    expect(persist).toContain('mutations: [mutation],');
    expect(persist).not.toContain('dryRun');
    expect(persist).toContain('commitAppliedBatchRef.current(result, undefined, { flushPending: false })');
  });
});
