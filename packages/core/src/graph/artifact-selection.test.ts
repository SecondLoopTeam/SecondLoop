import { describe, expect, it } from 'vitest';
import type { ArtifactEnvelope } from '../index.js';
import { manualInputHash, pickArtifactRow, relayInputHash } from './artifact-selection.js';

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

  it('prefers a human_relay row over the AI row', () => {
    const ai = envelope({ artifactId: 'ai', origin: 'run' });
    const relay = envelope({ artifactId: 'relay', origin: 'human_relay' });

    expect(pickArtifactRow([ai, relay])?.artifactId).toBe('relay');
    expect(pickArtifactRow([relay, ai])?.artifactId).toBe('relay');
  });

  it('prefers a manual edit over a human_relay row at the same attempt', () => {
    // The P0-2 bug: editing a relayed artifact writes a `manual` row with the same
    // attempt (1) as the relay it was based on. On a shared tier the winner fell through to
    // a raw UUID comparison, so the operator's fresh edit lost roughly half the time. The
    // strict tiers make the manual edit win regardless of id ordering.
    const relayLowerId = envelope({ artifactId: 'aaa', origin: 'human_relay', attempt: 1 });
    const manualHigherId = envelope({ artifactId: 'zzz', origin: 'manual', attempt: 1 });
    expect(pickArtifactRow([relayLowerId, manualHigherId])?.artifactId).toBe('zzz');

    const manualLowerId = envelope({ artifactId: 'aaa', origin: 'manual', attempt: 1 });
    const relayHigherId = envelope({ artifactId: 'zzz', origin: 'human_relay', attempt: 1 });
    expect(pickArtifactRow([manualLowerId, relayHigherId])?.artifactId).toBe('aaa');
  });

  it('lets a higher attempt beat a lower one within the same origin tier', () => {
    const olderRelay = envelope({ artifactId: 'old', origin: 'human_relay', attempt: 1 });
    const newerRelay = envelope({ artifactId: 'new', origin: 'human_relay', attempt: 2 });
    expect(pickArtifactRow([olderRelay, newerRelay])?.artifactId).toBe('new');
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

describe('relayInputHash', () => {
  it('lives in its own namespace, clear of cache keys and manual rows', () => {
    const hash = relayInputHash('a-cut', 'run-new');

    expect(hash).toBe('relay:run-new:a-cut:1');
    expect(hash.startsWith('relay:')).toBe(true);
    expect(hash.startsWith('manual:')).toBe(false);
  });

  it('separates relays by run and by node', () => {
    expect(relayInputHash('a-cut', 'run-1')).not.toBe(relayInputHash('a-cut', 'run-2'));
    expect(relayInputHash('a-cut', 'run-1')).not.toBe(relayInputHash('a-other', 'run-1'));
  });
});
