import { describe, expect, it } from 'vitest';
import type { ArtifactEnvelope } from '../index.js';
import { manualInputHash, pickArtifactRow } from './artifact-selection.js';

/**
 * Which row wins when one artifact node has both an AI row and a manual one.
 *
 * The plan requires the card and the downstream step to read the same version. Both go
 * through `pickArtifactRow`, so what this suite pins is the rule itself: manual beats AI,
 * and a stale manual row from an earlier attempt never outlives a re-run.
 */

function envelope(overrides: Partial<ArtifactEnvelope> = {}): ArtifactEnvelope {
  return {
    artifactId: 'a1',
    runId: 'r1',
    nodeId: 'a-note',
    attempt: 1,
    inputHash: 'hash',
    type: 'markdown',
    summary: 'summary',
    storageUri: 'sl://local/x.md',
    sizeBytes: 10,
    origin: 'run',
    ...overrides,
  };
}

describe('pickArtifactRow', () => {
  it('returns undefined for an empty list', () => {
    expect(pickArtifactRow([])).toBeUndefined();
  });

  it('prefers the manual row over the AI row', () => {
    const ai = envelope({ artifactId: 'ai', origin: 'run' });
    const manual = envelope({ artifactId: 'manual', origin: 'manual' });

    // Both orders, because the whole bug being fixed was an order-dependent `find`.
    expect(pickArtifactRow([ai, manual])?.artifactId).toBe('manual');
    expect(pickArtifactRow([manual, ai])?.artifactId).toBe('manual');
  });

  it('prefers the higher attempt when both rows are manual', () => {
    const older = envelope({ artifactId: 'old', origin: 'manual', attempt: 1 });
    const newer = envelope({ artifactId: 'new', origin: 'manual', attempt: 2 });

    expect(pickArtifactRow([older, newer])?.artifactId).toBe('new');
  });

  it('still prefers the manual row when it sits at an older attempt', () => {
    const manual = envelope({ artifactId: 'manual', origin: 'manual', attempt: 1 });
    const ai = envelope({ artifactId: 'ai', origin: 'run', attempt: 2 });

    // Staleness is *not* this function's job: re-running a node deletes its manual row, so
    // a manual row that survives is the operator's current intent by definition. Teaching
    // the selector to override it would silently undo an edit the operator just made.
    expect(pickArtifactRow([manual, ai])?.artifactId).toBe('manual');
  });

  it('falls back to the higher attempt among AI rows', () => {
    const first = envelope({ artifactId: 'first', attempt: 1 });
    const second = envelope({ artifactId: 'second', attempt: 2 });

    expect(pickArtifactRow([first, second])?.artifactId).toBe('second');
  });

  it('is deterministic when attempt and origin both tie', () => {
    const a = envelope({ artifactId: 'aaa' });
    const b = envelope({ artifactId: 'bbb' });

    expect(pickArtifactRow([a, b])?.artifactId).toBe('bbb');
    expect(pickArtifactRow([b, a])?.artifactId).toBe('bbb');
  });
});

describe('manualInputHash', () => {
  it('stays in its own namespace so it cannot collide with a cache key', () => {
    const hash = manualInputHash('ai-row-id', 1);

    expect(hash).toBe('manual:ai-row-id:1');
    expect(hash.startsWith('manual:')).toBe(true);
  });

  it('separates successive manual versions of the same artifact', () => {
    expect(manualInputHash('ai', 1)).not.toBe(manualInputHash('ai', 2));
  });
});
