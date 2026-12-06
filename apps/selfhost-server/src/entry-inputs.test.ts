import { describe, expect, it } from 'vitest';
import type { GraphIR } from '@secondloop/core';
import { applyEntryInputs, encodeEntryBody } from './routes.js';

/**
 * Entry values are per-run data merged into the frozen snapshot.
 *
 * The two rules worth pinning: an entry value never lands on an artifact that a step
 * produces (that would let a run ignore its own producer), and the draft graph is never
 * mutated (the caller's snapshot has to stay the saved workflow).
 */

function graph(): GraphIR {
  return {
    graphId: 'g',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [
      { id: 'a-brief', nodeType: 'artifact', label: 'Brief', dataType: { media: 'markdown', cardinality: 'single' } },
      {
        id: 's-note',
        nodeType: 'step',
        label: 'Note',
        kind: 'skill',
        executionTier: 'agentic',
        skillRef: { skillId: 'xhs-note-writer', skillVersion: '1.0.0' },
        inputs: [{ slot: 'brief', label: 'Brief', required: true, dataType: { media: 'markdown', cardinality: 'single' } }],
        outputs: [{ slot: 'note', label: 'Note', required: true, dataType: { media: 'json', cardinality: 'single' } }],
        config: {},
        budget: { maxSteps: 15, maxTokens: 8192, timeoutSec: 600 },
      },
      { id: 'a-note', nodeType: 'artifact', label: 'Note', dataType: { media: 'json', cardinality: 'single' } },
    ],
    edges: [
      { id: 'e1', source: 'a-brief', target: 's-note', direction: 'artifact_to_step', slot: 'brief', kind: 'data' },
      { id: 'e2', source: 's-note', target: 'a-note', direction: 'step_to_artifact', slot: 'note', kind: 'data' },
    ],
  };
}

describe('applyEntryInputs', () => {
  it('writes an entry value onto an entry artifact', () => {
    const result = applyEntryInputs(graph(), { 'a-brief': { value: 'cold brew' } });
    const brief = result.nodes.find((node) => node.id === 'a-brief');

    expect(brief?.nodeType).toBe('artifact');
    expect(brief?.nodeType === 'artifact' ? brief.sourceInput : undefined).toEqual({ value: 'cold brew' });
  });

  it('ignores an input for an artifact a step produces', () => {
    // A produced artifact's value comes from its step. Honouring a caller value here would
    // let a run silently ignore the step that is supposed to fill it.
    const result = applyEntryInputs(graph(), { 'a-note': { value: 'stale' } });
    const note = result.nodes.find((node) => node.id === 'a-note');

    expect(note?.nodeType).toBe('artifact');
    expect(note?.nodeType === 'artifact' ? note.sourceInput : undefined).toBeUndefined();
  });

  it('does not mutate the graph it was given', () => {
    const original = graph();
    applyEntryInputs(original, { 'a-brief': { value: 'x' } });

    const brief = original.nodes.find((node) => node.id === 'a-brief');
    expect(brief?.nodeType === 'artifact' ? brief.sourceInput : undefined).toBeUndefined();
  });

  it('ignores an unknown node id', () => {
    const result = applyEntryInputs(graph(), { 'no-such-node': { value: 'x' } });
    expect(result.nodes).toHaveLength(3);
  });
});

/**
 * An uploaded entry file must reach the downstream step byte for byte.
 *
 * The upload flow hands the browser a `storageUri`; nothing re-reads it here unless this path
 * does, and the earlier implementation ignored `assetUri` outright — so dragging a file onto an
 * entry card silently dropped it and the chain ran on the typed text alone.
 */

function storageWith(bytes: Uint8Array | null) {
  const written: Array<{ key: string; bytes: ArrayBuffer }> = [];
  return {
    written,
    deps: {
      storage: {
        readObject: async () => {
          if (bytes === null) throw new Error('missing');
          return bytes;
        },
      },
    } as unknown as Parameters<typeof encodeEntryBody>[0],
  };
}

describe('encodeEntryBody', () => {
  it('copies an uploaded file through untouched', async () => {
    const original = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]);
    const { deps } = storageWith(original);

    const body = await encodeEntryBody(deps, 'image', undefined, 'sl://local/uploads/ws/a.png');

    expect(body).not.toBeNull();
    expect(new Uint8Array(body?.bytes as ArrayBuffer)).toEqual(original);
    expect(body?.contentType).toBe('image/png');
  });

  it('skips a binary entry that has no uploaded file', async () => {
    // No bytes and no asset: there is no correct inline content for an image slot.
    const { deps } = storageWith(null);
    expect(await encodeEntryBody(deps, 'image', undefined, undefined)).toBeNull();
  });

  it('still stores typed text for a markdown entry', async () => {
    const { deps } = storageWith(null);
    const body = await encodeEntryBody(deps, 'markdown', '# Topic', undefined);

    expect(new TextDecoder().decode(body?.bytes)).toBe('# Topic');
  });

  it('reports why an uploaded asset could not be read instead of writing nothing', async () => {
    // A referenced asset that is gone must be skipped, not stored as an empty file.
    const { deps } = storageWith(null);
    expect(await encodeEntryBody(deps, 'markdown', 'text', 'sl://local/uploads/ws/gone.md')).toBeNull();
  });
});
