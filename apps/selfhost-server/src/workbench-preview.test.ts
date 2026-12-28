import { describe, expect, it } from 'vitest';
import type { Dependencies } from './deps.js';
import { artifactPreview } from './workbench-routes.js';

/**
 * F-04: a `list` multi-image artifact is several stored objects under the same
 * `(runId, nodeId, origin, attempt)`. The single-row preview endpoint must return the whole
 * album so the review modal can show every thumbnail, not just the first.
 *
 * Issue #176 adds a second job to this endpoint: a `bundle` row whose object is a real PDF
 * must advertise `application/pdf` (per item), while a `.zip`/fake/missing one stays
 * `application/zip`. The `isTrustedPdfObject` seam is stubbed here; the meta+magic decision
 * itself is covered by the storage contract tests.
 */
function row(id: string, storageUri: string, sizeBytes = 10, type = 'image') {
  return {
    id,
    runId: 'run-1',
    nodeId: 'art-1',
    attempt: 1,
    origin: 'run',
    type,
    storageUri,
    sizeBytes,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
  };
}

function depsWith(
  rows: ReturnType<typeof row>[],
  trustedPdf: Set<string> = new Set(),
  unreadable: Set<string> = new Set(),
): Dependencies {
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
      isTrustedPdfObject: async (key: string) => {
        if (unreadable.has(key)) throw new Error('object unreadable');
        return trustedPdf.has(key);
      },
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

describe('artifactPreview bundle trusted-PDF MIME (Issue #176)', () => {
  it('advertises application/pdf for a bundle whose object is a trusted PDF (new or historical meta)', async () => {
    const newMeta = [row('b1', 'sl://local/bundle/new.pdf', 1234, 'bundle')];
    const newPreview = await artifactPreview(depsWith(newMeta, new Set(['bundle/new.pdf'])), 'b1');
    expect(newPreview?.items?.[0]?.mimeType).toBe('application/pdf');

    // A historical `.meta=application/octet-stream` .pdf is indistinguishable at this layer:
    // the storage seam already folds that into a `true` trust decision.
    const historical = [row('b2', 'sl://local/bundle/old.pdf', 1234, 'bundle')];
    const historicalPreview = await artifactPreview(
      depsWith(historical, new Set(['bundle/old.pdf'])),
      'b2',
    );
    expect(historicalPreview?.items?.[0]?.mimeType).toBe('application/pdf');
  });

  it('keeps application/zip for a real ZIP, a fake PDF, or an unreadable object', async () => {
    const zip = [row('z1', 'sl://local/bundle/report.zip', 2048, 'bundle')];
    expect((await artifactPreview(depsWith(zip), 'z1'))?.items?.[0]?.mimeType).toBe('application/zip');

    const fake = [row('z2', 'sl://local/bundle/fake.pdf', 100, 'bundle')];
    expect((await artifactPreview(depsWith(fake), 'z2'))?.items?.[0]?.mimeType).toBe(
      'application/zip',
    );

    // The storage read throws: the preview must not 500, it falls back to the canonical type.
    const unreadable = [row('z3', 'sl://local/bundle/broken.pdf', 100, 'bundle')];
    const preview = await artifactPreview(
      depsWith(unreadable, new Set(), new Set(['bundle/broken.pdf'])),
      'z3',
    );
    expect(preview?.items?.[0]?.mimeType).toBe('application/zip');
  });

  it('validates each sibling object independently (main PDF + sibling ZIP)', async () => {
    const rows = [
      row('m1', 'sl://local/bundle/main.pdf', 1234, 'bundle'),
      row('m2', 'sl://local/bundle/extra.zip', 2048, 'bundle'),
    ];
    const preview = await artifactPreview(
      depsWith(rows, new Set(['bundle/main.pdf'])),
      'm1',
    );
    const byUrl = new Map((preview?.items ?? []).map((item) => [item.url, item.mimeType]));
    expect(byUrl.get(preview?.url ?? '')).toBe('application/pdf');
    const extra = [...byUrl.keys()].find((url) => url.includes('extra.zip')) ?? '';
    expect(byUrl.get(extra)).toBe('application/zip');
  });

  it('validates each sibling object independently (main ZIP + sibling PDF)', async () => {
    const rows = [
      row('n1', 'sl://local/bundle/main.zip', 2048, 'bundle'),
      row('n2', 'sl://local/bundle/extra.pdf', 1234, 'bundle'),
    ];
    const preview = await artifactPreview(
      depsWith(rows, new Set(['bundle/extra.pdf'])),
      'n1',
    );
    const byUrl = new Map((preview?.items ?? []).map((item) => [item.url, item.mimeType]));
    expect(byUrl.get(preview?.url ?? '')).toBe('application/zip');
    const extra = [...byUrl.keys()].find((url) => url.includes('extra.pdf')) ?? '';
    expect(byUrl.get(extra)).toBe('application/pdf');
  });

  it('leaves non-bundle media untouched (image stays image/png)', async () => {
    const rows = [row('i1', 'sl://local/img/one.png', 10, 'image')];
    const preview = await artifactPreview(depsWith(rows, new Set(['img/one.png'])), 'i1');
    expect(preview?.items?.[0]?.mimeType).toBe('image/png');
  });
});
