import { describe, expect, it, vi } from 'vitest';
import type {
  ArtifactNode,
  BipartiteEdge,
  GraphIR,
  StepNode,
  WorkbenchState,
} from '@secondloop/core';
import type { Dependencies } from './deps.js';
import { RevisionConflict, mutateDraft } from './workbench-routes.js';

/**
 * The batch endpoint's two write-adjacent rules, both of which fail silently when broken.
 *
 * `promoteVariantToSkill` and `exportLightToSkill` do not only edit the draft: they also
 * write a skill package under `skills/`. That write used to happen *before* the draft was
 * saved, so a batch that lost the compare-and-set race left a promoted skill on disk for a
 * change the operator never applied. And a dry run — whose entire contract is "tell me what
 * this would do" — must not write anything at all.
 *
 * Both cases are pinned by call counts rather than by status codes: a 409 that still wrote
 * the package is exactly the shape of the bug.
 */

const PORT = (slot: string) => ({
  slot,
  label: slot,
  required: true,
  dataType: { media: 'markdown' as const, cardinality: 'single' as const },
});

function artifact(id: string, label: string): ArtifactNode {
  return {
    id,
    nodeType: 'artifact',
    label,
    dataType: { media: 'markdown', cardinality: 'single' },
  };
}

function step(id: string, label: string): StepNode {
  return {
    id,
    nodeType: 'step',
    label,
    kind: 'light',
    executionTier: 'fast',
    lightSpec: { mode: 'builtin_transform', transformOp: 'format_transform' },
    inputs: [PORT('upstream')],
    outputs: [PORT('result')],
    config: {},
    budget: { maxSteps: 5, maxTokens: 2048, timeoutSec: 60 },
  };
}

function graph(): GraphIR {
  return {
    graphId: 'graph-promotion',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [artifact('a-in', 'Input'), step('s-work', 'Work'), artifact('a-out', 'Output')],
    edges: [
      {
        id: 'e-in',
        source: 'a-in',
        target: 's-work',
        direction: 'artifact_to_step',
        slot: 'upstream',
        kind: 'data',
      },
      {
        id: 'e-out',
        source: 's-work',
        target: 'a-out',
        direction: 'step_to_artifact',
        slot: 'result',
        kind: 'data',
      },
    ] satisfies BipartiteEdge[],
  };
}

interface Harness {
  deps: Dependencies;
  writeSkillPackage: ReturnType<typeof vi.fn>;
  saved: WorkbenchState[];
}

/**
 * A dependency set just wide enough to reach `mutateDraft`.
 *
 * The rest of `Dependencies` is cast rather than stubbed: `mutateDraft` touches only the
 * workbench store, `writeSkillPackage`, and the workspace id, so filling in the sandbox,
 * the runner and the LLM gateway would be fixture noise with no assertion behind it.
 */
function harness(initialRevision: number): Harness {
  const saved: WorkbenchState[] = [];
  let current: WorkbenchState = {
    graph: graph(),
    blackboard: { version: 1, contentHash: 'bb', entries: {}, assetUris: {} },
    positions: {},
    revision: initialRevision,
    canUndo: false,
  };

  const writeSkillPackage = vi.fn(async () => {});

  const workbench = {
    async load() {
      return current;
    },
    async save(params: { baseRevision: number }) {
      // Mirrors the store's single-statement compare-and-set: the revision the caller read
      // must still be the revision on disk, or the save is refused.
      if (params.baseRevision !== current.revision) {
        return { ok: false as const, revision: current.revision, canUndo: false };
      }
      const next: WorkbenchState = {
        ...current,
        revision: current.revision + 1,
      };
      current = next;
      saved.push(next);
      return { ok: true as const, revision: next.revision, canUndo: true };
    },
    async canUndo() {
      return saved.length > 0;
    },
    async undo() {
      return { ok: false as const, revision: current.revision, canUndo: false };
    },
  };

  const deps = {
    config: { workspaceId: 'ws-test' },
    workbench,
    writeSkillPackage,
  } as unknown as Dependencies;

  return { deps, writeSkillPackage, saved };
}

const PROMOTE = {
  kind: 'exportLightToSkill' as const,
  nodeId: 's-work',
  targetSkillId: 'promoted-work',
};

describe('mutateDraft side effects', () => {
  it('writes no skill package on a dry run', async () => {
    const { deps, writeSkillPackage, saved } = harness(3);

    const result = await mutateDraft(deps, {
      mutations: [PROMOTE],
      baseRevision: 3,
      dryRun: true,
    });

    // The preview still describes the change it would make…
    expect(result.diff.promotedSkillIds).toEqual(['promoted-work']);
    // …but nothing reached disk, in either direction.
    expect(writeSkillPackage).not.toHaveBeenCalled();
    expect(saved).toHaveLength(0);
  });

  it('writes no skill package when the compare-and-set loses at save time', async () => {
    // The pre-check compares against the revision `load` returned, so a batch that was
    // stale *before* the request is refused earlier and never reaches the write. The window
    // that matters is the race: `load` sees the current revision, another writer commits,
    // and the save's own compare-and-set is what fails. Simulating that means letting the
    // pre-check pass while the store refuses the save.
    const { deps, writeSkillPackage, saved } = harness(3);
    const workbench = deps.workbench as unknown as {
      save: (params: { baseRevision: number }) => Promise<unknown>;
    };
    const realSave = workbench.save.bind(workbench);
    workbench.save = async (params) => {
      await realSave(params);
      // Always refuse, whatever the real store said.
      return { ok: false, revision: 4, canUndo: false };
    };

    await expect(
      mutateDraft(deps, { mutations: [PROMOTE], baseRevision: 3 }),
    ).rejects.toBeInstanceOf(RevisionConflict);

    // This is the regression: the package used to be written before the save, so a batch
    // that lost the race left `skills/promoted-work/` behind while the draft was never
    // updated. A 409 alone would not have caught it.
    expect(writeSkillPackage).not.toHaveBeenCalled();
    expect(saved).toHaveLength(1);
  });

  it('writes the skill package once the draft is durably saved', async () => {
    const { deps, writeSkillPackage } = harness(3);

    const result = await mutateDraft(deps, { mutations: [PROMOTE], baseRevision: 3 });

    expect(result.revision).toBe(4);
    expect(writeSkillPackage).toHaveBeenCalledTimes(1);
    expect(writeSkillPackage).toHaveBeenCalledWith(
      's-work',
      'promoted-work',
      expect.objectContaining({ graphId: 'graph-promotion' }),
    );
  });
});
