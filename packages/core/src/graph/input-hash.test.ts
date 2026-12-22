import { describe, expect, it } from 'vitest';
import type { GraphIR, PortSpec, StepNode } from '../contracts/graph.js';
import { canonicalJson, sha256Hex } from '../crypto/index.js';
import { normalizeBlackboard } from './blackboard.js';
import {
  computeBlackboardContentHash,
  computeInputHash,
  computeReferencedBlackboardHash,
  stepSourceIdentity,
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

describe('stepSourceIdentity with variant scripts (Issue #42)', () => {
  function variantStep(scripts?: Record<string, string>): StepNode {
    const inputs: PortSpec[] = [];
    const outputs: PortSpec[] = [];
    return {
      id: 's-draft',
      nodeType: 'step',
      label: 'Draft',
      kind: 'skill',
      executionTier: 'agentic',
      skillRef: {
        skillId: 'draft-writer',
        skillVersion: '1.0.0',
        variant: {
          baseSkillId: 'draft-writer',
          baseSkillVersion: '1.0.0',
          variantId: 's-draft-variant',
          skillMarkdown: '# Draft v1',
          ...(scripts === undefined ? {} : { scripts }),
          inputs,
          outputs,
        },
      },
      inputs,
      outputs,
      config: {},
    };
  }

  it('keeps the legacy fingerprint byte-identical when scripts are absent or empty', () => {
    const legacy = `variant:draft-writer@1.0.0:${sha256Hex(
      canonicalJson({ body: '# Draft v1', inputs: [], outputs: [] }),
    )}`;
    expect(stepSourceIdentity(variantStep())).toBe(legacy);
    expect(stepSourceIdentity(variantStep({}))).toBe(legacy);
  });

  it('folds a non-empty scripts map into the fingerprint, content- and key-order-sensitively', () => {
    const none = stepSourceIdentity(variantStep());
    const one = stepSourceIdentity(variantStep({ 'collect.py': 'print(1)' }));
    const changed = stepSourceIdentity(variantStep({ 'collect.py': 'print(2)' }));
    const reordered = stepSourceIdentity(
      variantStep({ 'collect.py': 'print(1)', 'helper.py': 'x = 1' }),
    );
    const reorderedAgain = stepSourceIdentity(
      variantStep({ 'helper.py': 'x = 1', 'collect.py': 'print(1)' }),
    );
    expect(one).not.toBe(none);
    expect(changed).not.toBe(one);
    expect(reordered).toBe(reorderedAgain);
  });

  it('scans variant script bodies for {{param}} references in the plan blackboard hash', () => {
    const artifact: GraphIR['nodes'][number] = {
      id: 'a-in',
      nodeType: 'artifact',
      label: 'in',
      dataType: { media: 'text', cardinality: 'single' },
    };
    const step = variantStep({ 'run.sh': 'curl -H "{{param:pin}}" https://example.test' });
    step.inputs = [
      { slot: 'in', label: 'in', required: true, dataType: { media: 'text', cardinality: 'single' } },
    ];
    const graph: GraphIR = {
      graphId: 'g',
      version: 1,
      blackboardSchemaVersion: 2,
      nodes: [artifact, step],
      edges: [
        { id: 'e1', source: 'a-in', target: 's-draft', direction: 'artifact_to_step', slot: 'in', kind: 'data' },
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
    const hashOf = (snapshot: typeof base): string | undefined =>
      planExecution({
        graph,
        blackboardContentHash: 'ignored-when-snapshot-present',
        blackboard: snapshot,
        artifactsByNode: new Map(),
      }).waves
        .flatMap((wave) => wave.steps)
        .find((planned) => planned.node.id === 's-draft')?.inputHash;

    expect(hashOf(base)).not.toBe(hashOf(bumped));
  });
});

describe('computeInputHash item dimension (Issue #52 stage B)', () => {
  const base: Parameters<typeof computeInputHash>[0] = {
    upstreamArtifactHashes: ['h1', 'h2'],
    sourceIdentity: 'skill:x@1.0.0',
    nodeConfig: { tone: 'x' },
    blackboardContentHash: 'bb',
    humanRevisionInstructions: [],
    loopIteration: 0,
  };

  it('keeps the whole-step hash byte-identical when no item fields are passed', () => {
    // A pre-stage-B caller omits the new fields; canonicalJson drops undefined keys, so the
    // hash must equal the old components with no item identity folded in.
    const without = computeInputHash(base);
    const withUndefined = computeInputHash({
      ...base,
      lineageId: undefined,
      itemKey: undefined,
      actualVariantHash: undefined,
    });
    expect(without).toBe(withUndefined);
  });

  it('does not collide for the same content under different itemKeys', () => {
    const itemA = computeInputHash({ ...base, itemKey: 'item-a' });
    const itemB = computeInputHash({ ...base, itemKey: 'item-b' });
    expect(itemA).not.toBe(itemB);
    expect(itemA).not.toBe(computeInputHash(base));
  });

  it('does not collide for the same content under different lineageIds', () => {
    const lineageA = computeInputHash({ ...base, lineageId: 'lin-a' });
    const lineageB = computeInputHash({ ...base, lineageId: 'lin-b' });
    expect(lineageA).not.toBe(lineageB);
    expect(lineageA).not.toBe(computeInputHash(base));
  });

  it('folds actualVariantHash so two variants of the same step do not share a cache entry', () => {
    const v1 = computeInputHash({ ...base, actualVariantHash: 'vhash-1' });
    const v2 = computeInputHash({ ...base, actualVariantHash: 'vhash-2' });
    expect(v1).not.toBe(v2);
  });
});

describe('computeInputHash model binding (Issue #64)', () => {
  const base: Parameters<typeof computeInputHash>[0] = {
    upstreamArtifactHashes: ['h1'],
    sourceIdentity: 'skill:x@1.0.0',
    nodeConfig: { tone: 'x' },
    blackboardContentHash: 'bb',
    humanRevisionInstructions: [],
    loopIteration: 0,
  };

  it('keeps the hash byte-identical when the binding is omitted', () => {
    // An omitted binding is dropped by canonicalJson, so a step with no models keeps the exact
    // pre-#64 key its cached artifacts were stored under.
    expect(computeInputHash(base)).toBe(
      computeInputHash({ ...base, modelBinding: undefined }),
    );
  });

  it('misses the cache when only the step model binding changes', () => {
    const text = computeInputHash({
      ...base,
      modelBinding: { llm: { modelId: 'mid-text', source: 'user_selected' } },
    });
    const vision = computeInputHash({
      ...base,
      modelBinding: { llm: { modelId: 'mid-vision', source: 'user_selected' } },
    });
    expect(text).not.toBe(vision);
    expect(text).not.toBe(computeInputHash(base));
  });

  it('canonicalizes key order so an equivalent binding hashes the same', () => {
    const one = computeInputHash({
      ...base,
      modelBinding: {
        llm: { modelId: 'mid-text', source: 'user_selected' },
        image: { modelId: 'img-a', source: 'default' },
      },
    });
    const reordered = computeInputHash({
      ...base,
      modelBinding: {
        image: { source: 'default', modelId: 'img-a' },
        llm: { source: 'user_selected', modelId: 'mid-text' },
      },
    });
    expect(one).toBe(reordered);
  });
});
