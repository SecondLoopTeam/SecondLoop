import { describe, expect, it } from 'vitest';
import type { GraphIR, StepNode } from '../contracts/graph.js';
import { normalizeBlackboard } from './blackboard.js';
import {
  computeBlackboardContentHash,
  computeReferencedBlackboardHash,
} from './input-hash.js';
import { planExecution } from './plan.js';

describe('computeBlackboardContentHash (v1 compatibility)', () => {
  it('keeps the two-argument hash deterministic and entry-sensitive', () => {
    const base = computeBlackboardContentHash({ a: 1 }, {});
    expect(base).toBe(computeBlackboardContentHash({ a: 1 }, {}));
    expect(base).not.toBe(computeBlackboardContentHash({ a: 2 }, {}));
    expect(base).not.toBe(computeBlackboardContentHash({ a: 1 }, { f: 'u' }));
  });
});

describe('computeBlackboardContentHash (v2 extras)', () => {
  const extras = {
    params: [{ key: 'pin', secret: true }],
    secretRefs: { pin: { vaultId: 'v', version: 1, filled: true } },
    assets: [],
  };

  it('never hashes a secret parameter plaintext', () => {
    const withAlpha = computeBlackboardContentHash({ tone: 'x', pin: 'ALPHA' }, {}, extras);
    const withBeta = computeBlackboardContentHash({ tone: 'x', pin: 'BETA' }, {}, extras);
    // The plaintext lives under a secret key, so it is excluded from the hash entirely.
    expect(withAlpha).toBe(withBeta);
  });

  it('still hashes non-secret entries', () => {
    const toneX = computeBlackboardContentHash({ tone: 'x' }, {}, extras);
    const toneY = computeBlackboardContentHash({ tone: 'y' }, {}, extras);
    expect(toneX).not.toBe(toneY);
  });

  it('folds asset contentSha256 and uploaded state into the hash', () => {
    const asset = (contentSha256: string, uploaded: boolean) => ({
      slotId: 'logo',
      name: 'logo.png',
      uploaded,
      contentSha256,
    });
    const base = computeBlackboardContentHash({}, {}, { ...extras, assets: [asset('aaa', true)] });
    expect(base).not.toBe(
      computeBlackboardContentHash({}, {}, { ...extras, assets: [asset('bbb', true)] }),
    );
    expect(base).not.toBe(
      computeBlackboardContentHash({}, {}, { ...extras, assets: [asset('aaa', false)] }),
    );
  });
});

describe('computeReferencedBlackboardHash', () => {
  const base = normalizeBlackboard({
    version: 1,
    entries: { tone: 'x' },
    params: [{ key: 'pin', secret: true }],
    secretRefs: { pin: { vaultId: 'v', version: 1, filled: true } },
    assets: [],
  });
  const bumped = {
    ...base,
    secretRefs: { pin: { vaultId: 'v', version: 2, filled: true } },
  };

  it('a referenced secret version change invalidates only that reference set', () => {
    expect(computeReferencedBlackboardHash(base, { params: ['pin'] })).not.toBe(
      computeReferencedBlackboardHash(bumped, { params: ['pin'] }),
    );
    // A step that does not reference the secret is unaffected by its version bump.
    expect(computeReferencedBlackboardHash(base, { params: [] })).toBe(
      computeReferencedBlackboardHash(bumped, { params: [] }),
    );
  });

  it('a non-secret entry change still affects every step', () => {
    const a = normalizeBlackboard({ entries: { tone: 'x' } });
    const b = normalizeBlackboard({ entries: { tone: 'y' } });
    expect(computeReferencedBlackboardHash(a, {})).not.toBe(computeReferencedBlackboardHash(b, {}));
  });

  it('an uploaded asset content change affects every step', () => {
    const a = normalizeBlackboard({
      entries: {},
      assets: [{ slotId: 'logo', name: 'logo.png', uploaded: true, uri: 'u', contentSha256: 'aaa' }],
    });
    const b = normalizeBlackboard({
      entries: {},
      assets: [{ slotId: 'logo', name: 'logo.png', uploaded: true, uri: 'u', contentSha256: 'bbb' }],
    });
    expect(computeReferencedBlackboardHash(a, {})).not.toBe(computeReferencedBlackboardHash(b, {}));
  });
});

describe('planExecution uses the referenced blackboard hash', () => {
  function artifact(id: string) {
    return { id, nodeType: 'artifact' as const, label: id, dataType: { media: 'text' as const, cardinality: 'single' as const } };
  }
  function lightStep(id: string, prompt: string): StepNode {
    return {
      id,
      nodeType: 'step',
      label: id,
      kind: 'light',
      executionTier: 'fast',
      lightSpec: { mode: 'inline_prompt', prompt },
      inputs: [],
      outputs: [],
      config: {},
    };
  }

  const graph: GraphIR = {
    graphId: 'g',
    version: 1,
    blackboardSchemaVersion: 2,
    nodes: [
      artifact('a1'),
      lightStep('s-ref', 'use {{param:pin}} now'),
      artifact('a2'),
      artifact('a3'),
      lightStep('s-plain', 'hello world'),
      artifact('a4'),
    ],
    edges: [
      { id: 'e1', source: 'a1', target: 's-ref', direction: 'artifact_to_step', slot: 'in', kind: 'data' },
      { id: 'e2', source: 's-ref', target: 'a2', direction: 'step_to_artifact', slot: 'out', kind: 'data' },
      { id: 'e3', source: 'a3', target: 's-plain', direction: 'artifact_to_step', slot: 'in', kind: 'data' },
      { id: 'e4', source: 's-plain', target: 'a4', direction: 'step_to_artifact', slot: 'out', kind: 'data' },
    ],
  };

  const base = normalizeBlackboard({
    version: 1,
    entries: {},
    params: [{ key: 'pin', secret: true }],
    secretRefs: { pin: { vaultId: 'v', version: 1, filled: true } },
    assets: [],
  });
  const bumped = { ...base, secretRefs: { pin: { vaultId: 'v', version: 2, filled: true } } };

  function hashOf(snapshot: typeof base, nodeId: string): string | undefined {
    const plan = planExecution({
      graph,
      blackboardContentHash: 'ignored-when-snapshot-present',
      blackboard: snapshot,
      artifactsByNode: new Map(),
    });
    return plan.waves.flatMap((wave) => wave.steps).find((step) => step.node.id === nodeId)?.inputHash;
  }

  it('only the step that references the sensitive key re-hashes on a version bump', () => {
    expect(hashOf(base, 's-ref')).not.toBe(hashOf(bumped, 's-ref'));
    expect(hashOf(base, 's-plain')).toBe(hashOf(bumped, 's-plain'));
  });
});
