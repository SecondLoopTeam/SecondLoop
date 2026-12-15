import { describe, expect, it } from 'vitest';
import type { Dependencies } from './deps.js';
import { artifactPreview } from './workbench-routes.js';

/**
 * F-04: a `list` multi-image artifact is several stored objects under the same
 * `(runId, nodeId, origin, attempt)`. The single-row preview endpoint must return the whole
 * album so the review modal can show every thumbnail, not just the first.
 */
function row(id: string, storageUri: string, sizeBytes = 10) {
  return {
    id,
    runId: 'run-1',
    nodeId: 'art-1',
    attempt: 1,
    origin: 'run',
    type: 'image',
    storageUri,
    sizeBytes,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
  };
}

function depsWith(rows: ReturnType<typeof row>[]): Dependencies {
  const byId = new Map(rows.map((entry) => [entry.id, entry]));
  return {
    artifactById: async (artifactId: string) => {
      const found = byId.get(artifactId);
      if (found === undefined) return null;
      return {
        artifactId: found.id,
        runId: found.runId,
        nodeId: found.nodeId,
        attempt: found.attempt,
        inputHash: 'h',
        type: found.type,
        summary: 's',
        storageUri: found.storageUri,
        sizeBytes: found.sizeBytes,
        origin: found.origin,
      };
    },
    db: {
      select: () => {
        const chain = {
          from: () => chain,
          where: () => chain,
          orderBy: async () => rows,
        };
        return chain;
      },
    },
    storage: {
      getDownloadUrl: async (key: string) => `http://127.0.0.1/storage/objects?key=${encodeURIComponent(key)}`,
    },
  } as unknown as Dependencies;
}

describe('artifactPreview multi-row album (F-04)', () => {
  it('returns every sibling row as mediaUrls and items, requested row first', async () => {
    const rows = [
      row('a1', 'sl://local/x/one.png'),
      row('a2', 'sl://local/x/two.png'),
      row('a3', 'sl://local/x/three.png'),
    ];
    const preview = await artifactPreview(depsWith(rows), 'a1');
    expect(preview).not.toBeNull();
    expect(preview?.url).toContain('x%2Fone.png');
    expect(preview?.mediaUrls).toHaveLength(3);
    expect(preview?.mediaUrls?.[0]).toBe(preview?.url);
    expect(preview?.items?.map((item) => item.url)).toEqual(preview?.mediaUrls);
    expect(preview?.items?.[0]?.mimeType).toBe('image/png');
  });

  it('keeps the single-element shape for a single-object artifact', async () => {
    const preview = await artifactPreview(depsWith([row('a1', 'sl://local/x/only.png')]), 'a1');
    expect(preview?.mediaUrls).toHaveLength(1);
    expect(preview?.mediaUrls?.[0]).toBe(preview?.url);
  });

  it('returns null for a missing artifact', async () => {
    expect(await artifactPreview(depsWith([row('a1', 'sl://local/x/one.png')]), 'missing')).toBeNull();
  });
});
