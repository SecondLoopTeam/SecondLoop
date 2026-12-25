import { describe, expect, it } from 'vitest';
import type { ArtifactEnvelope, ArtifactNode } from '@secondloop/core';
import { hydrateListArtifactItems } from './artifact-items.js';
import type { Dependencies } from './deps.js';

const listNode: ArtifactNode = {
  id: 'videos',
  nodeType: 'artifact',
  label: 'videos',
  dataType: { media: 'json', cardinality: 'list' },
};
const singleNode: ArtifactNode = {
  id: 'note',
  nodeType: 'artifact',
  label: 'note',
  dataType: { media: 'json', cardinality: 'single' },
};
const imageListNode: ArtifactNode = {
  id: 'images',
  nodeType: 'artifact',
  label: 'images',
  dataType: { media: 'image', cardinality: 'list' },
};

function depsWithBody(body: string | null): Pick<Dependencies, 'storage'> {
  return {
    storage: {
      async readObject(): Promise<Uint8Array> {
        if (body === null) throw new Error('object not found');
        return new TextEncoder().encode(body);
      },
    },
  } as unknown as Pick<Dependencies, 'storage'>;
}

function envelope(overrides: Partial<ArtifactEnvelope> = {}): ArtifactEnvelope {
  return {
    artifactId: 'artifact-videos',
    runId: 'run-1',
    nodeId: 'videos',
    attempt: 1,
    inputHash: 'hash',
    type: 'json',
    summary: 'videos',
    storageUri: 'sl://local/artifacts/run-1/videos.json',
    sizeBytes: 10,
    ...overrides,
  };
}

describe('hydrateListArtifactItems', () => {
  it('materialises one deterministic elementId per JSON array row', async () => {
    const hydrated = await hydrateListArtifactItems(
      depsWithBody(JSON.stringify([{ link: 'a' }, { link: 'b' }])),
      listNode,
      envelope(),
    );
    expect(hydrated.items?.map((item) => item.inline)).toEqual([{ link: 'a' }, { link: 'b' }]);
    expect(hydrated.items).toHaveLength(2);
    expect(new Set(hydrated.items?.map((item) => item.elementId)).size).toBe(2);
  });

  it('treats an empty array as an explicitly empty list', async () => {
    const hydrated = await hydrateListArtifactItems(depsWithBody('[]'), listNode, envelope());
    expect(hydrated.items).toEqual([]);
  });

  it('is a no-op for a non-list node', async () => {
    const base = envelope();
    const hydrated = await hydrateListArtifactItems(
      depsWithBody(JSON.stringify([1, 2])),
      singleNode,
      base,
    );
    expect(hydrated).toBe(base);
  });

  it('is a no-op when items already exist', async () => {
    const base = envelope({ items: [{ elementId: 'e1', inline: { link: 'a' } }] });
    const hydrated = await hydrateListArtifactItems(
      depsWithBody(JSON.stringify([{ link: 'a' }, { link: 'b' }])),
      listNode,
      base,
    );
    expect(hydrated).toBe(base);
  });

  it('is a no-op for a per-item artifact', async () => {
    const base = envelope({ itemKey: 'e1' });
    const hydrated = await hydrateListArtifactItems(
      depsWithBody(JSON.stringify([1, 2])),
      listNode,
      base,
    );
    expect(hydrated).toBe(base);
  });

  it('leaves a non-array or malformed body untouched', async () => {
    const base = envelope();
    expect(await hydrateListArtifactItems(depsWithBody('{"a":1}'), listNode, base)).toBe(base);
    expect(await hydrateListArtifactItems(depsWithBody('not json'), listNode, base)).toBe(base);
    expect(await hydrateListArtifactItems(depsWithBody(null), listNode, base)).toBe(base);
  });

  it('leaves a non-local storage uri untouched', async () => {
    const base = envelope({ storageUri: 'artifact://aggregate/run/videos' });
    const hydrated = await hydrateListArtifactItems(
      depsWithBody(JSON.stringify([1])),
      listNode,
      base,
    );
    expect(hydrated).toBe(base);
  });

  it('does not read the body of a non-JSON list (media gate)', async () => {
    let reads = 0;
    const deps = {
      storage: {
        async readObject(): Promise<Uint8Array> {
          reads += 1;
          return new TextEncoder().encode('[1,2,3]');
        },
      },
    } as unknown as Pick<Dependencies, 'storage'>;
    const base = envelope({ type: 'image' });
    const hydrated = await hydrateListArtifactItems(deps, imageListNode, base);
    expect(hydrated).toBe(base);
    expect(reads).toBe(0);
  });

  it('leaves a non-finite JSON body untouched instead of throwing', async () => {
    const base = envelope();
    // JSON.parse('1e400') yields Infinity, which canonicalJson refuses; the hydrate must
    // swallow that and return the artifact unchanged rather than failing the step.
    const hydrated = await hydrateListArtifactItems(depsWithBody('[1e400]'), listNode, base);
    expect(hydrated).toBe(base);
  });
});
