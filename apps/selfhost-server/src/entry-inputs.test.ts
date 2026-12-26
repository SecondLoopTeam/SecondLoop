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
        skillRef: { skillId: 'note-writer', skillVersion: '1.0.0' },
        inputs: [{ slot: 'brief', label: 'Brief', required: true, dataType: { media: 'markdown', cardinality: 'single' } }],
        outputs: [{ slot: 'note', label: 'Note', required: true, dataType: { media: 'json', cardinality: 'single' } }],
        config: {},
        budget: { maxTokens: 8192 },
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

    const body = await encodeEntryBody(deps, 'image', { assetUri: 'sl://local/uploads/ws/a.png' });

    expect(body).not.toBeNull();
    expect(new Uint8Array(body?.bytes as ArrayBuffer)).toEqual(original);
    expect(body?.contentType).toBe('image/png');
    expect(body?.type).toBe('image');
  });

  it('skips a binary entry that has no uploaded file', async () => {
    // No bytes and no asset: there is no correct inline content for an image slot.
    const { deps } = storageWith(null);
    expect(await encodeEntryBody(deps, 'image', {})).toBeNull();
  });

  it('still stores typed text for a markdown entry', async () => {
    const { deps } = storageWith(null);
    const body = await encodeEntryBody(deps, 'markdown', { value: '# Topic' });

    expect(new TextDecoder().decode(body?.bytes)).toBe('# Topic');
    expect(body?.type).toBe('markdown');
  });

  it('falls back to the typed text when an uploaded asset is gone', async () => {
    // A referenced asset that is gone must not be stored as an empty file; the text the human
    // typed is still real content, so it survives as a plain text body.
    const { deps } = storageWith(null);
    const body = await encodeEntryBody(deps, 'markdown', {
      value: 'text',
      assetUri: 'sl://local/uploads/ws/gone.md',
    });
    expect(body?.type).toBe('markdown');
    expect(new TextDecoder().decode(body?.bytes)).toBe('text');
  });
});

/**
 * Multi-attachment entries: the typed text and every readable file are packed into one
 * store-only zip so a downstream agentic step receives them in a single input slot.
 */
function storageWithBytes(map: Record<string, Uint8Array | null>) {
  return {
    deps: {
      storage: {
        readObject: async (key: string) => {
          const value = map[key];
          if (value === undefined || value === null) throw new Error('missing');
          return value;
        },
      },
    } as unknown as Parameters<typeof encodeEntryBody>[0],
  };
}

/** Read the entry names of a store-only zip the way a minimal unzip would. */
function zipEntryNames(zip: Uint8Array): string[] {
  const names: string[] = [];
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  let offset = 0;
  while (offset + 30 <= zip.byteLength && view.getUint32(offset, true) === 0x04034b50) {
    const nameLen = view.getUint16(offset + 26, true);
    const extraLen = view.getUint16(offset + 28, true);
    const size = view.getUint32(offset + 18, true);
    const nameBytes = zip.subarray(offset + 30, offset + 30 + nameLen);
    names.push(new TextDecoder().decode(nameBytes));
    offset += 30 + nameLen + extraLen + size;
  }
  return names;
}

describe('encodeEntryBody multi-attachment bundle', () => {
  it('packs text plus every attachment into one zip', async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46]);
    const { deps } = storageWithBytes({
      'uploads/ws/a.png': pngBytes,
      'uploads/ws/b.pdf': pdfBytes,
    });

    const body = await encodeEntryBody(deps, 'markdown', {
      value: 'brief body',
      attachments: [
        { assetUri: 'sl://local/uploads/ws/a.png', name: 'a.png' },
        { assetUri: 'sl://local/uploads/ws/b.pdf', name: 'b.pdf' },
      ],
    });

    expect(body).not.toBeNull();
    expect(body?.type).toBe('bundle');
    expect(body?.contentType).toBe('application/zip');
    const names = zipEntryNames(new Uint8Array(body?.bytes as ArrayBuffer));
    expect(names).toContain('content.md');
    expect(names).toContain('attachments/a.png');
    expect(names).toContain('attachments/b.pdf');
  });

  it('changes the inputHash when an attached byte changes', async () => {
    const one = storageWithBytes({ 'uploads/a.png': new Uint8Array([1, 2, 3]) });
    const two = storageWithBytes({ 'uploads/a.png': new Uint8Array([1, 2, 4]) });
    const input = {
      value: 'v',
      attachments: [{ assetUri: 'sl://local/uploads/a.png' }],
    };
    const a = await encodeEntryBody(one.deps, 'markdown', input);
    const b = await encodeEntryBody(two.deps, 'markdown', input);
    // Only the attachment bytes differ, yet the packed archive (and therefore its hash) does.
    expect(Buffer.from(a!.bytes).toString('hex')).not.toBe(Buffer.from(b!.bytes).toString('hex'));
  });
});

describe('encodeEntryBody zip robustness (F-11)', () => {
  it('deduplicates same-named attachments instead of overwriting in the archive', async () => {
    const { deps } = storageWithBytes({
      'uploads/a/draft.pdf': new Uint8Array([37, 80, 68, 70]),
      'uploads/b/draft.pdf': new Uint8Array([37, 80, 68, 70]),
    });
    const body = await encodeEntryBody(deps, 'markdown', {
      value: 'brief',
      attachments: [
        { assetUri: 'sl://local/uploads/a/draft.pdf', name: 'draft.pdf' },
        { assetUri: 'sl://local/uploads/b/draft.pdf', name: 'draft.pdf' },
      ],
    });
    const names = zipEntryNames(new Uint8Array(body?.bytes as ArrayBuffer));
    expect(names).toContain('attachments/draft.pdf');
    expect(names).toContain('attachments/draft (2).pdf');
  });

  it('derives the fallback extension from the file name, not a dotted directory', async () => {
    const { deps } = storageWithBytes({ 'uploads/foo.bar/attachment': new Uint8Array([1, 2]) });
    const body = await encodeEntryBody(deps, 'markdown', {
      value: 'brief',
      attachments: [{ assetUri: 'sl://local/uploads/foo.bar/attachment' }],
    });
    const names = zipEntryNames(new Uint8Array(body?.bytes as ArrayBuffer));
    expect(names).toContain('attachments/attachment-0');
    expect(names.some((name) => name.includes('.bar/'))).toBe(false);
  });

  it('refuses an oversized bundle and falls back to the typed text', async () => {
    const huge = { byteLength: 70 * 1024 * 1024 } as unknown as Uint8Array;
    const deps = {
      storage: { readObject: async () => huge },
    } as unknown as Parameters<typeof encodeEntryBody>[0];
    const body = await encodeEntryBody(deps, 'markdown', {
      value: 'still here',
      attachments: [{ assetUri: 'sl://local/uploads/big.bin', name: 'big.bin' }],
    });
    expect(body?.type).toBe('markdown');
    expect(new TextDecoder().decode(body?.bytes)).toBe('still here');
  });
});

/**
 * Issue #145: an entry's typed text is per-run input that may reference a shared parameter
 * (`{{param:accountRef}}`). It must be resolved against the frozen blackboard before the bytes
 * are stored, so the value reaches the downstream file (e.g. `account.txt`), the artifact
 * summary and the content-derived `inputHash`.
 */
describe('encodeEntryBody entry-text interpolation (Issue #145)', () => {
  function blackboard(over: {
    entries?: Record<string, unknown>;
    params?: Array<{ key: string; secret: boolean }>;
    secretRefs?: Record<string, { vaultId: string; version: number; filled: boolean }>;
  }) {
    return {
      version: 2,
      contentHash: 'hash',
      entries: over.entries ?? {},
      assetUris: {},
      ...(over.params === undefined ? {} : { params: over.params }),
      ...(over.secretRefs === undefined ? {} : { secretRefs: over.secretRefs }),
    };
  }

  it('resolves a non-sensitive text param into the entry body and summary', async () => {
    const { deps } = storageWith(null);
    const body = await encodeEntryBody(
      deps,
      'text',
      { value: 'account={{param:accountRef}}' },
      blackboard({
        entries: { accountRef: 'MS4wLjABAAAA' },
        params: [{ key: 'accountRef', secret: false }],
      }),
    );

    const text = new TextDecoder().decode(body?.bytes);
    expect(text).toBe('account=MS4wLjABAAAA');
    expect(body?.summary).toBe('account=MS4wLjABAAAA');
    expect(text).not.toContain('{{param:');
  });

  it('never expands a secret param, keeping its literal token everywhere', async () => {
    const { deps } = storageWith(null);
    const body = await encodeEntryBody(
      deps,
      'text',
      { value: 'token={{param:apiKey}}' },
      blackboard({
        entries: {},
        params: [{ key: 'apiKey', secret: true }],
        secretRefs: { apiKey: { vaultId: 'v', version: 1, filled: true } },
      }),
    );

    const text = new TextDecoder().decode(body?.bytes);
    expect(text).toBe('token={{param:apiKey}}');
    expect(body?.summary).not.toContain('MY_API_KEY_VALUE');
    expect(body?.summary).toContain('{{param:apiKey}}');
  });

  it('leaves missing, unknown and escaped literals untouched', async () => {
    const { deps } = storageWith(null);
    const body = await encodeEntryBody(
      deps,
      'text',
      { value: '{{param:absent}} {{not-a-param}} \\{{param:accountRef}}' },
      blackboard({
        entries: { accountRef: 'RESOLVED' },
        params: [{ key: 'accountRef', secret: false }],
      }),
    );

    const text = new TextDecoder().decode(body?.bytes);
    // A missing param and a non-namespaced literal survive; the escaped token unescapes to the
    // literal braces without being resolved (matching `interpolate`'s escape contract).
    expect(text).toBe('{{param:absent}} {{not-a-param}} {{param:accountRef}}');
    expect(text).not.toContain('RESOLVED');
  });

  it('changes the stored bytes and content hash when a non-sensitive param value changes', async () => {
    const { deps } = storageWith(null);
    const input = { value: '{{param:accountRef}}' };
    const a = await encodeEntryBody(
      deps,
      'text',
      input,
      blackboard({ entries: { accountRef: 'AAAA' }, params: [{ key: 'accountRef', secret: false }] }),
    );
    const b = await encodeEntryBody(
      deps,
      'text',
      input,
      blackboard({ entries: { accountRef: 'BBBB' }, params: [{ key: 'accountRef', secret: false }] }),
    );

    expect(Buffer.from(a!.bytes).toString('hex')).not.toBe(Buffer.from(b!.bytes).toString('hex'));
    // The artifact summary is derived from the resolved text, so it tracks the parameter too.
    expect(a!.summary).toBe('AAAA');
    expect(b!.summary).toBe('BBBB');
  });

  it('leaves the typed text unchanged when no blackboard is supplied (legacy callers)', async () => {
    const { deps } = storageWith(null);
    const body = await encodeEntryBody(deps, 'text', { value: 'keep {{param:accountRef}}' });
    expect(new TextDecoder().decode(body?.bytes)).toBe('keep {{param:accountRef}}');
  });
});

/**
 * Issue #145 P1-1b: a JSON object/array entry value must have only its string leaves resolved,
 * keeping structure and scalar types, and the content-derived hash must follow the resolved bytes.
 */
describe('encodeEntryBody JSON entry-value interpolation (Issue #145)', () => {
  function bb(entries: Record<string, unknown>) {
    return {
      version: 2,
      contentHash: 'h',
      entries,
      assetUris: {},
      params: [
        { key: 'accountRef', secret: false },
        { key: 'apiKey', secret: true },
      ],
      secretRefs: { apiKey: { vaultId: 'v', version: 1, filled: true } },
    };
  }

  it('resolves string leaves and preserves types/structure of a JSON object entry', async () => {
    const { deps } = storageWith(null);
    const body = await encodeEntryBody(
      deps,
      'json',
      {
        value: {
          name: '{{param:accountRef}}',
          count: 3,
          ok: true,
          nil: null,
          nested: ['{{param:accountRef}}', 5],
          deep: { id: '{{param:accountRef}}' },
        },
      },
      bb({ accountRef: 'MS4wLjABAAAA' }),
    );

    const parsed = JSON.parse(new TextDecoder().decode(body?.bytes));
    expect(parsed).toEqual({
      name: 'MS4wLjABAAAA',
      count: 3,
      ok: true,
      nil: null,
      nested: ['MS4wLjABAAAA', 5],
      deep: { id: 'MS4wLjABAAAA' },
    });
    expect(typeof parsed.count).toBe('number');
    expect(parsed.ok).toBe(true);
    expect(parsed.nil).toBeNull();
    expect(body?.summary).toContain('MS4wLjABAAAA');
    expect(body?.summary).not.toContain('{{param:accountRef}}');
  });

  it('never leaks a secret param in a JSON entry (literal token preserved)', async () => {
    const { deps } = storageWith(null);
    const body = await encodeEntryBody(
      deps,
      'json',
      { value: { token: '{{param:apiKey}}', name: '{{param:accountRef}}' } },
      bb({ accountRef: 'RESOLVED' }),
    );

    const text = new TextDecoder().decode(body?.bytes);
    const parsed = JSON.parse(text);
    expect(parsed).toEqual({ token: '{{param:apiKey}}', name: 'RESOLVED' });
    expect(text).not.toContain('MY_API_KEY_VALUE');
  });

  it('changes the stored bytes/hash for a JSON entry when a non-sensitive param changes', async () => {
    const { deps } = storageWith(null);
    const input = { value: { name: '{{param:accountRef}}' } };
    const a = await encodeEntryBody(deps, 'json', input, bb({ accountRef: 'AAAA' }));
    const b = await encodeEntryBody(deps, 'json', input, bb({ accountRef: 'BBBB' }));

    expect(Buffer.from(a!.bytes).toString('hex')).not.toBe(Buffer.from(b!.bytes).toString('hex'));
    expect(a!.summary).not.toBe(b!.summary);
    expect(a!.summary).toContain('AAAA');
    expect(b!.summary).toContain('BBBB');
  });

  it('keeps quotes/newlines valid and leaves an all-literal JSON value intact', async () => {
    const { deps } = storageWith(null);
    const body = await encodeEntryBody(
      deps,
      'json',
      { value: { note: 'line1\nline2 "quoted"', count: 7 } },
      bb({ accountRef: 'UNUSED' }),
    );

    const parsed = JSON.parse(new TextDecoder().decode(body?.bytes));
    expect(parsed).toEqual({ note: 'line1\nline2 "quoted"', count: 7 });
  });

  it('does not mutate the frozen entry value (snapshot immutability)', async () => {
    const { deps } = storageWith(null);
    const input = { value: { name: '{{param:accountRef}}' } };
    await encodeEntryBody(deps, 'json', input, bb({ accountRef: 'RESOLVED' }));
    // The historical `sourceInput` on the frozen snapshot is never rewritten in place; only the
    // derived artifact bytes are resolved.
    expect(input.value).toEqual({ name: '{{param:accountRef}}' });
  });

  it('preserves a __proto__ own property without polluting Object.prototype', async () => {
    const { deps } = storageWith(null);
    // JSON.parse creates `__proto__` as an own data property (not via the setter).
    const value = JSON.parse(
      '{"__proto__":{"x":"{{param:accountRef}}"},"name":"{{param:accountRef}}","secret":"{{param:apiKey}}"}',
    );
    const body = await encodeEntryBody(deps, 'json', { value }, bb({ accountRef: 'RESOLVED' }));
    const text = new TextDecoder().decode(body?.bytes);
    const parsed = JSON.parse(text);

    expect(Object.prototype.hasOwnProperty.call(parsed, '__proto__')).toBe(true);
    expect(parsed['__proto__']).toEqual({ x: 'RESOLVED' });
    expect(parsed.name).toBe('RESOLVED');
    expect(parsed.secret).toBe('{{param:apiKey}}');
    // No prototype pollution: neither a fresh object nor Object.prototype gained `x`.
    expect(({} as Record<string, unknown>).x).toBeUndefined();
    expect((Object.prototype as unknown as Record<string, unknown>).x).toBeUndefined();
    expect(Object.getPrototypeOf(parsed)).toBe(Object.prototype);
  });

  it('keeps a non-plain object (Date) intact instead of collapsing it to {}', async () => {
    const { deps } = storageWith(null);
    const body = await encodeEntryBody(
      deps,
      'json',
      { value: { when: new Date('2020-01-02T03:04:05.000Z'), name: '{{param:accountRef}}' } },
      bb({ accountRef: 'RESOLVED' }),
    );
    const parsed = JSON.parse(new TextDecoder().decode(body?.bytes));
    // JSON.stringify serialises a Date to its ISO string; the helper must not turn it into {}.
    expect(parsed.when).toBe('2020-01-02T03:04:05.000Z');
    expect(typeof parsed.when).toBe('string');
    expect(parsed.name).toBe('RESOLVED');
  });
});
