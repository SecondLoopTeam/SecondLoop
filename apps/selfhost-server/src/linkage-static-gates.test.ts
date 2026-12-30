import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { BipartiteEdge, GraphIR, StepNode, WorkbenchState } from '@secondloop/core';
import type { Dependencies } from './deps.js';
import { variantGateCandidates } from './linkage-scripts.js';
import { SkillEvolutionGateError, evaluateStaticGates } from './skill-evolve-guard.js';
import { mutateDraft } from './workbench-routes.js';

describe('evaluateStaticGates (Issue #83 2A fast pre-write gate)', () => {
  it('passes a clean script', async () => {
    const failures = await evaluateStaticGates({
      skillMarkdown: '# Report\n生成报告',
      scripts: { 'build_report.mjs': "const rows = []; process.stdout.write(JSON.stringify(rows));" },
    });
    expect(failures).toEqual([]);
  });

  it('rejects a syntax error before anything is written', async () => {
    const failures = await evaluateStaticGates({
      skillMarkdown: '# Report',
      scripts: { 'build_report.mjs': 'const broken = ;' },
    });
    expect(failures.some((failure) => failure.gate === 'syntax' && failure.script === 'build_report.mjs')).toBe(true);
  });

  it('rejects a credential-shaped literal in a script', async () => {
    const failures = await evaluateStaticGates({
      skillMarkdown: '# Report',
      scripts: { 'build_report.mjs': "const header = 'Bearer ABCDEFGHIJKLMNOPQRSTUVWX012345';" },
    });
    expect(failures.some((failure) => failure.gate === 'sensitive')).toBe(true);
  });
});

describe('evaluateStaticGates structural limits (Issue #83 2A)', () => {
  it('rejects a .sh executable script', async () => {
    const failures = await evaluateStaticGates({ skillMarkdown: '# R', scripts: { 'run.sh': 'echo hi' } });
    expect(failures.some((failure) => failure.gate === 'syntax' && failure.script === 'run.sh')).toBe(true);
  });

  it('rejects a single script over the 128KiB per-file limit', async () => {
    const big = `// ${'x'.repeat(128 * 1024)}`;
    const failures = await evaluateStaticGates({ skillMarkdown: '# R', scripts: { 'big.mjs': big } });
    expect(failures.some((failure) => failure.gate === 'syntax' && failure.script === 'big.mjs')).toBe(true);
  });

  it('rejects a package over the 512KiB total limit', async () => {
    const chunk = `// ${'y'.repeat(110 * 1024)}`;
    const scripts: Record<string, string> = {};
    for (let index = 0; index < 5; index += 1) scripts[`f${index}.mjs`] = chunk;
    const failures = await evaluateStaticGates({ skillMarkdown: '# R', scripts });
    expect(failures.some((failure) => failure.gate === 'syntax')).toBe(true);
  });
});


describe('promotion/export static gate parity (Issue #203)', () => {
  const PORT = (slot: string) => ({
    slot,
    label: slot,
    required: true,
    dataType: { media: 'markdown' as const, cardinality: 'single' as const },
  });

  function dirtyVariantStep(): StepNode {
    return {
      id: 's-work',
      nodeType: 'step',
      label: 'Work',
      kind: 'light',
      executionTier: 'fast',
      lightSpec: { mode: 'inline_prompt', prompt: '写' },
      skillRef: {
        skillId: 'base',
        skillVersion: '1.0.0',
        variant: {
          skillMarkdown: '# Work',
          scripts: { 'run.sh': 'echo hi', 'run.mjs': 'const ok = 1;' },
        },
      },
      inputs: [PORT('upstream')],
      outputs: [PORT('result')],
      config: {},
      budget: { maxTokens: 1024 },
    } as unknown as StepNode;
  }

  function graphWithDirtyVariant(): GraphIR {
    return {
      graphId: 'graph-promotion',
      version: 1,
      blackboardSchemaVersion: 1,
      nodes: [
        {
          id: 'a-in',
          nodeType: 'artifact',
          label: 'Input',
          dataType: { media: 'markdown', cardinality: 'single' },
        },
        dirtyVariantStep(),
        {
          id: 'a-out',
          nodeType: 'artifact',
          label: 'Output',
          dataType: { media: 'markdown', cardinality: 'single' },
        },
      ],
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

  it.each(['promoteVariantToSkill', 'exportLightToSkill'] as const)(
    'covers a node variant for %s in variantGateCandidates',
    (kind) => {
      const graph = graphWithDirtyVariant();
      const candidates = variantGateCandidates(graph, [
        kind === 'promoteVariantToSkill'
          ? { kind, nodeId: 's-work', targetSkillId: 'promoted-work' }
          : { kind, nodeId: 's-work', targetSkillId: 'exported-work' },
      ]);
      expect(candidates).toHaveLength(1);
      expect(candidates[0]?.nodeId).toBe('s-work');
      expect(candidates[0]?.proposed.scripts).toEqual({
        'run.sh': 'echo hi',
        'run.mjs': 'const ok = 1;',
      });
    },
  );

  it.each(['promoteVariantToSkill', 'exportLightToSkill'] as const)(
    'blocks a dirty variant via %s before writeSkillPackage / public skills write',
    async (kind) => {
      const skillsRoot = await mkdtemp(join(tmpdir(), 'sl-skills-gate-'));
      const writeSkillPackage = vi.fn(async (_nodeId: string, skillId: string) => {
        const { mkdir, writeFile } = await import('node:fs/promises');
        const dir = join(skillsRoot, skillId);
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, 'SKILL.md'), '# should not land', 'utf8');
      });
      const saved: WorkbenchState[] = [];
      let current: WorkbenchState = {
        graph: graphWithDirtyVariant(),
        blackboard: { version: 1, contentHash: 'bb', entries: {}, assetUris: {} },
        positions: {},
        revision: 1,
        canUndo: false,
        canRedo: false,
      };
      const deps = {
        config: { workspaceId: 'ws-test', skillsRoot },
        workbench: {
          async load() {
            return current;
          },
          async save(params: { graph: GraphIR; blackboard: WorkbenchState['blackboard'] }) {
            current = { ...current, graph: params.graph, blackboard: params.blackboard, revision: 2 };
            saved.push(current);
            return { ok: true as const, revision: 2, canUndo: true, canRedo: false };
          },
          async canUndo() {
            return false;
          },
          async canRedo() {
            return false;
          },
        },
        workflows: {
          async latest() {
            return { workspaceId: 'ws-test', graphId: 'graph-promotion', name: 'graph' };
          },
        },
        writeSkillPackage,
      } as unknown as Dependencies;

      try {
        await expect(
          mutateDraft(deps, {
            mutations: [
              kind === 'promoteVariantToSkill'
                ? { kind, nodeId: 's-work', targetSkillId: 'promoted-work' }
                : { kind, nodeId: 's-work', targetSkillId: 'exported-work' },
            ],
            baseRevision: 1,
            graphId: 'graph-promotion',
          }),
        ).rejects.toBeInstanceOf(SkillEvolutionGateError);
        expect(writeSkillPackage).not.toHaveBeenCalled();
        expect(saved).toHaveLength(0);
        expect(await readdir(skillsRoot)).toEqual([]);
      } finally {
        await rm(skillsRoot, { recursive: true, force: true });
      }
    },
  );
});
