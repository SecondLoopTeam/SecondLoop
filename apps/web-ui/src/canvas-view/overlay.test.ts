import { describe, expect, it } from 'vitest';
import { decideLiveOverlay } from './overlay.js';

const liveRun = { runId: 'r1', graphVersion: 3 };

describe('decideLiveOverlay', () => {
  describe('history mode', () => {
    it('always keeps the replay and never clears the selection', () => {
      expect(
        decideLiveOverlay({ mode: 'history', liveRun, draftRevision: 99, isTerminal: true }),
      ).toEqual({ keepOverlay: true, stale: false, showRunningNotice: false, clearSelection: false });
    });
  });

  describe('draft mode, no live run', () => {
    it('has nothing to overlay or clear', () => {
      expect(
        decideLiveOverlay({ mode: 'draft', liveRun: null, draftRevision: 5, isTerminal: false }),
      ).toEqual({ keepOverlay: false, stale: false, showRunningNotice: false, clearSelection: false });
    });
  });

  describe('draft mode, run still running', () => {
    it('keeps the live overlay with no notice while the draft is unchanged', () => {
      expect(
        decideLiveOverlay({ mode: 'draft', liveRun, draftRevision: 3, isTerminal: false }),
      ).toEqual({ keepOverlay: true, stale: false, showRunningNotice: false, clearSelection: false });
    });

    it('shows the pre-edit notice when the draft advanced but never locks the canvas', () => {
      expect(
        decideLiveOverlay({ mode: 'draft', liveRun, draftRevision: 4, isTerminal: false }),
      ).toEqual({ keepOverlay: true, stale: false, showRunningNotice: true, clearSelection: false });
    });
  });

  describe('draft mode, run terminal', () => {
    it('keeps the result overlay when the draft has not moved past it', () => {
      expect(
        decideLiveOverlay({ mode: 'draft', liveRun, draftRevision: 3, isTerminal: true }),
      ).toEqual({ keepOverlay: true, stale: false, showRunningNotice: false, clearSelection: false });
    });

    it('drops a stale overlay and clears the selection once the draft advanced', () => {
      expect(
        decideLiveOverlay({ mode: 'draft', liveRun, draftRevision: 4, isTerminal: true }),
      ).toEqual({ keepOverlay: false, stale: true, showRunningNotice: false, clearSelection: true });
    });

    it('unbinds a run that finished while the draft was being edited (scenario D → A)', () => {
      // Running edit at revision 4, then the run goes terminal at revision 4.
      const running = decideLiveOverlay({
        mode: 'draft',
        liveRun,
        draftRevision: 4,
        isTerminal: false,
      });
      expect(running.showRunningNotice).toBe(true);
      const terminal = decideLiveOverlay({
        mode: 'draft',
        liveRun,
        draftRevision: 4,
        isTerminal: true,
      });
      expect(terminal.clearSelection).toBe(true);
      expect(terminal.keepOverlay).toBe(false);
      expect(terminal.showRunningNotice).toBe(false);
    });
  });
});
