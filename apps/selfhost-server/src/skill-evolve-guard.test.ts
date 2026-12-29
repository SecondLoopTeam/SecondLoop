import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type {
  ArtifactNode,
  BipartiteEdge,
  GraphIR,
  PortSpec,
  SkillVariantPackage,
  StepNode,
} from '@secondloop/core';
import {
  createSelfhostSkillSelfTest,
  type DockerEngine,
  type SelfhostSkillSelfTestOptions,
  type SkillSelfTestRequest,
  type SkillSelfTestRunner,
} from '@secondloop/adapters-selfhost';
import { parseSkillManifest } from '@secondloop/skill-runner';
import { createWorkbenchStore } from '@secondloop/db';
import { runNodeVariantOverrides, skillEvolutionProposals } from '@secondloop/db/schema';
import { eq } from 'drizzle-orm';
import { withDb } from '../../../packages/db/src/test-support.js';
import type { Dependencies } from './deps.js';
import {
  SkillEvolutionGateError,
  SENSITIVE_ARRAY_HARD_ELEMENTS,
  SKILL_MARKDOWN_MAX_BYTES,
  SKILL_MARKDOWN_NET_GROWTH_MAX_RATIO,
  applyOrStageSkillEvolution,
  bindSkillEvolutionDeps,
  defaultSelfTestRunner,
  detectOutputContractChanges,
  evaluateSkillEvolutionGates,
  evaluateStaticGates,
  listSkillEvolutionProposals,
  loadSkillEvolutionProposal,
  outputsDeclaredBySkillMarkdown,
  validateStableSegmentsAndBudget,
  variantDeclaresBrowserTools,
  type SkillEvolutionCandidate,
} from './skill-evolve-guard.js';
import {
  acceptSkillEvolutionProposal,
  undoDraft,
} from './workbench-routes.js';

const PORT = (slot: string): PortSpec => ({
  slot,
  label: slot,
  required: true,
  dataType: { media: 'markdown', cardinality: 'single' },
});

const SKILL_FRONTMATTER = [
  '---',
  'name: writer',
  'description: Writes a short note',
  'allowedTools:',
  '  - read_file',
  '---',
].join('\n');

function previousPackage(): SkillVariantPackage {
  return {
    skillMarkdown: `${SKILL_FRONTMATTER}\n\n# Writer\n\nWrite a short note.`,
    scripts: { 'old.js': "process.stdout.write('old');" },
  };
}

function proposedPackage(overrides: Partial<SkillVariantPackage> = {}): SkillVariantPackage {
  return {
    skillMarkdown: `${SKILL_FRONTMATTER}\n\n# Writer\n\nWrite a short note, reading any input from stdin.`,
    scripts: {
      'collect.js': [
        "const input = require('node:fs').readFileSync(0, 'utf8');",
        "if (input.trim() === '') { process.stderr.write('missing input'); process.exit(1); }",
        "process.stdout.write(input.trim());",
      ].join('\n'),
    },
    ...overrides,
  };
}

function stepNode(pkg: SkillVariantPackage, label = 'Write'): StepNode {
  return {
    id: 's-1',
    nodeType: 'step',
    label,
    kind: 'skill',
    executionTier: 'agentic',
    skillRef: {
      skillId: 'writer',
      skillVersion: '1.0.0',
      variant: {
        baseSkillId: 'writer',
        baseSkillVersion: '1.0.0',
        variantId: 's-1-variant',
        skillMarkdown: pkg.skillMarkdown,
        scripts: { ...pkg.scripts },
        inputs: [PORT('topic')],
        outputs: [PORT('result')],
      },
    },
    inputs: [PORT('topic')],
    outputs: [PORT('result')],
    config: {},
    budget: { maxTokens: 2048 },
  };
}

function graphWith(pkg: SkillVariantPackage, label = 'Write'): GraphIR {
  const input: ArtifactNode = {
    id: 'a-in',
    nodeType: 'artifact',
    label: 'Input',
    dataType: { media: 'markdown', cardinality: 'single' },
  };
  const output: ArtifactNode = {
    id: 'a-out',
    nodeType: 'artifact',
    label: 'Output',
    dataType: { media: 'markdown', cardinality: 'single' },
  };
  const edges: BipartiteEdge[] = [
    { id: 'e-in', source: 'a-in', target: 's-1', direction: 'artifact_to_step', slot: 'topic', kind: 'data' },
    { id: 'e-out', source: 's-1', target: 'a-out', direction: 'step_to_artifact', slot: 'result', kind: 'data' },
  ];
  return {
    graphId: 'g-1',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [input, stepNode(pkg, label), output],
    edges,
  };
}

function candidate(
  overrides: Partial<SkillEvolutionCandidate> = {},
): SkillEvolutionCandidate {
  return {
    graphId: 'g-1',
    nodeId: 's-1',
    workspaceId: 'ws-1',
    previousVariant: previousPackage(),
    proposedVariant: proposedPackage(),
    summary: '因上次遇到空输入报错，补充了脚本与说明',
    ...overrides,
  };
}

function okRunner(calls: SkillSelfTestRequest[] = []): SkillSelfTestRunner {
  return {
    async run(request) {
      calls.push(request);
      return {
        ok: true,
        exitCode: 0,
        timedOut: false,
        durationMs: 1,
        stdout: '',
        stderr: '',
        checks: Object.keys(request.scripts).map((script) => ({
          script,
          phase: 'smoke' as const,
          ok: true,
          exitCode: 0,
        })),
      };
    },
  };
}

function failingRunner(script: string, message: string): SkillSelfTestRunner {
  return {
    async run() {
      return {
        ok: false,
        exitCode: 1,
        timedOut: false,
        durationMs: 1,
        stdout: '',
        stderr: '',
        checks: [{ script, phase: 'smoke', ok: false, exitCode: 1, message }],
      };
    },
  };
}

describe('evaluateSkillEvolutionGates: gate 1 syntax', () => {
  it('rejects a JavaScript syntax error and short-circuits before the container', async () => {
    let booted = false;
    const result = await evaluateSkillEvolutionGates(
      candidate({
        proposedVariant: proposedPackage({
          scripts: { 'bad.js': 'function broken( {' },
        }),
      }),
      {
        selfTestRunner: {
          async run() {
            booted = true;
            throw new Error('gate 3 must not run after a gate 1 failure');
          },
        },
      },
    );
    expect(result.ok).toBe(false);
    expect(booted).toBe(false);
    expect(result.failures).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ gate: 'syntax', script: 'bad.js' }),
      ]),
    );
  });

  it('rejects .sh scripts: only Node scripts are executable in the runtime (P2-1)', async () => {
    const result = await evaluateSkillEvolutionGates(
      candidate({
        proposedVariant: proposedPackage({
          scripts: { 'run.sh': '#!/bin/bash\necho ok\n' },
        }),
      }),
      { selfTestRunner: okRunner() },
    );
    expect(result.ok).toBe(false);
    expect(
      result.failures.some(
        (f) =>
          f.gate === 'syntax' &&
          f.script === 'run.sh' &&
          f.message.includes('仅支持 Node 可执行脚本'),
      ),
    ).toBe(true);
  });

  it('rejects an escaping script path', async () => {
    const result = await evaluateSkillEvolutionGates(
      candidate({
        proposedVariant: proposedPackage({ scripts: { '../escape.js': 'console.log(1);' } }),
      }),
      { selfTestRunner: okRunner() },
    );
    expect(result.ok).toBe(false);
    expect(result.failures[0]).toMatchObject({ gate: 'syntax', script: '../escape.js' });
  });

  it('accepts valid Node JS scripts and treats unknown extensions as data files', async () => {
    const calls: SkillSelfTestRequest[] = [];
    const result = await evaluateSkillEvolutionGates(
      candidate({
        proposedVariant: proposedPackage({
          scripts: {
            'ok.js': "console.log('ok');",
            'notes.py': 'not executed by the sandbox script tool',
          },
        }),
      }),
      { selfTestRunner: okRunner(calls) },
    );
    expect(result).toEqual({ ok: true, failures: [] });
    expect(calls).toHaveLength(1);
  });
});

describe('evaluateSkillEvolutionGates: gate 2 sensitive / one-time data', () => {
  it('rejects credential patterns in SKILL.md and scripts', async () => {
    const mdSecret = await evaluateSkillEvolutionGates(
      candidate({
        proposedVariant: proposedPackage({
          skillMarkdown: `${SKILL_FRONTMATTER}\n\n# Writer\napi_key = 'abcd1234'`,
        }),
      }),
      { selfTestRunner: okRunner() },
    );
    expect(mdSecret.ok).toBe(false);
    expect(mdSecret.failures.some((f) => f.gate === 'sensitive')).toBe(true);

    const scriptSecret = await evaluateSkillEvolutionGates(
      candidate({
        proposedVariant: proposedPackage({
          scripts: { 'collect.js': "const api_key = 'abcd1234';" },
        }),
      }),
      { selfTestRunner: okRunner() },
    );
    expect(scriptSecret.ok).toBe(false);
    expect(
      scriptSecret.failures.some((f) => f.gate === 'sensitive' && f.script === 'collect.js'),
    ).toBe(true);
  });

  it('rejects values seen in this run (knownOneTimeValues)', async () => {
    const result = await evaluateSkillEvolutionGates(
      candidate({
        proposedVariant: proposedPackage({
          scripts: {
            'collect.js': "const tmp = 'upload-tmp-998877'; process.stdout.write(tmp);",
          },
        }),
      }),
      {
        knownOneTimeValues: ['upload-tmp-998877'],
        selfTestRunner: okRunner(),
      },
    );
    expect(result.ok).toBe(false);
    expect(
      result.failures.some(
        (f) => f.gate === 'sensitive' && f.message.includes('一次性值'),
      ),
    ).toBe(true);
  });

  it('passes the Douyin benchmark: report.json, process.argv access and token: string docs (P1-2)', async () => {
    const result = await evaluateSkillEvolutionGates(
      candidate({
        proposedVariant: proposedPackage({
          skillMarkdown: [
            '---',
            'name: writer',
            'description: Douyin notes',
            '---',
            '',
            '# Writer',
            '',
            '输出 `report.json`，在文档中声明字段 `token: string`。',
            '脚本通过 `process.argv[2]` 读取账号，不写死一次性值。',
          ].join('\n'),
          scripts: {
            'collect.js': [
              "const { writeFileSync } = require('node:fs');",
              'const token = process.argv[2];',
              'const endpoint = process.env.DOUYIN_ENDPOINT;',
              'const account = input.account;',
              'function normalize(input) { return { token, endpoint, account }; }',
              'writeFileSync("output/report.json", JSON.stringify(normalize({ token })));',
            ].join('\n'),
          },
        }),
      }),
      { selfTestRunner: okRunner() },
    );
    expect(result).toEqual({ ok: true, failures: [] });
  });

  it('still rejects a real hardcoded one-time account or secret literal (P1-2)', async () => {
    const account = await evaluateSkillEvolutionGates(
      candidate({
        proposedVariant: proposedPackage({
          scripts: {
            'collect.js': "const account = 'douyin-account-8848'; console.log(account);",
          },
        }),
      }),
      {
        knownOneTimeValues: ['douyin-account-8848'],
        selfTestRunner: okRunner(),
      },
    );
    expect(account.ok).toBe(false);
    expect(account.failures.some((f) => f.gate === 'sensitive')).toBe(true);

    const secret = await evaluateSkillEvolutionGates(
      candidate({
        proposedVariant: proposedPackage({
          scripts: {
            'collect.js': "const token = 'tok-8f3a9c2e71b4'; console.log(token);",
          },
        }),
      }),
      { selfTestRunner: okRunner() },
    );
    expect(secret.ok).toBe(false);
    expect(
      secret.failures.some(
        (f) => f.gate === 'sensitive' && f.script === 'collect.js',
      ),
    ).toBe(true);
  });

  it('rejects a large inline array literal and an over-long string literal', async () => {
    const elements = Array.from(
      { length: SENSITIVE_ARRAY_HARD_ELEMENTS },
      (_, index) => `'item-${String(index)}'`,
    ).join(', ');
    const arrayResult = await evaluateSkillEvolutionGates(
      candidate({
        proposedVariant: proposedPackage({
          scripts: { 'collect.js': `const items = [${elements}]; process.stdout.write(String(items.length));` },
        }),
      }),
      { selfTestRunner: okRunner() },
    );
    expect(arrayResult.ok).toBe(false);
    expect(
      arrayResult.failures.some(
        (f) => f.gate === 'sensitive' && f.script === 'collect.js' && f.message.includes('内联数组'),
      ),
    ).toBe(true);

    const longLiteral = 'x'.repeat(4200);
    const longResult = await evaluateSkillEvolutionGates(
      candidate({
        proposedVariant: proposedPackage({
          scripts: { 'collect.js': `const blob = "${longLiteral}"; console.log(blob.length);` },
        }),
      }),
      { selfTestRunner: okRunner() },
    );
    expect(longResult.ok).toBe(false);
    expect(
      longResult.failures.some(
        (f) => f.gate === 'sensitive' && f.message.includes('字符串字面量'),
      ),
    ).toBe(true);
  });

  it('rejects a concrete fixed URL with a one-time query/id', async () => {
    const result = await evaluateSkillEvolutionGates(
      candidate({
        proposedVariant: proposedPackage({
          scripts: {
            'collect.js': "const url = 'https://api.shop.cn/orders?id=998877'; console.log(url);",
          },
        }),
      }),
      { selfTestRunner: okRunner() },
    );
    expect(result.ok).toBe(false);
    expect(
      result.failures.some((f) => f.gate === 'sensitive' && f.message.includes('固定 URL')),
    ).toBe(true);
  });

  it('only rejects concrete URLs newly added relative to the previous variant (Issue #51 F1-B6)', async () => {
    const previousUrl = 'https://www.douyin.com/user/MS4wLjABAAAA?sec_uid=123456789';
    const previousMarkdown = [
      '---',
      'name: writer',
      'description: Writes a short note',
      'allowedTools:',
      '  - read_file',
      '---',
      '',
      '# Writer',
      '',
      '## 本工作流任务指令',
      '',
      `采集 ${previousUrl}`,
    ].join('\n');
    const proposedMarkdown = `${previousMarkdown}\n\n补充一条更稳妥的说明。`;
    const result = await evaluateSkillEvolutionGates(
      candidate({
        previousVariant: { skillMarkdown: previousMarkdown, scripts: {} },
        proposedVariant: { skillMarkdown: proposedMarkdown, scripts: {} },
      }),
      { selfTestRunner: okRunner() },
    );
    expect(result).toEqual({ ok: true, failures: [] });

    const withNewUrl = `${proposedMarkdown}\n\n新链接 https://api.shop.cn/orders?id=998877`;
    const rejected = await evaluateSkillEvolutionGates(
      candidate({
        previousVariant: { skillMarkdown: previousMarkdown, scripts: {} },
        proposedVariant: { skillMarkdown: withNewUrl, scripts: {} },
      }),
      { selfTestRunner: okRunner() },
    );
    expect(rejected.ok).toBe(false);
    expect(
      rejected.failures.some((f) => f.gate === 'sensitive' && f.message.includes('固定 URL')),
    ).toBe(true);
  });

  it('does not exempt a SKILL.md URL copied into a new script, while keeping the markdown URL allowed (Issue #51 F3-A)', async () => {
    const previousUrl = 'https://www.douyin.com/user/MS4wLjABAAAA?sec_uid=123456789';
    const previousMarkdown = [
      '---',
      'name: writer',
      'description: Writes a short note',
      '---',
      '',
      '# Writer',
      '',
      `采集 ${previousUrl}`,
    ].join('\n');
    const proposedMarkdown = `${previousMarkdown}\n\n补充一条更稳妥的说明。`;

    const kept = await evaluateSkillEvolutionGates(
      candidate({
        previousVariant: { skillMarkdown: previousMarkdown, scripts: {} },
        proposedVariant: { skillMarkdown: proposedMarkdown, scripts: {} },
      }),
      { selfTestRunner: okRunner() },
    );
    expect(kept).toEqual({ ok: true, failures: [] });

    const copiedIntoScript = await evaluateSkillEvolutionGates(
      candidate({
        previousVariant: { skillMarkdown: previousMarkdown, scripts: {} },
        proposedVariant: {
          skillMarkdown: proposedMarkdown,
          scripts: {
            'collect.js': `const url = ${JSON.stringify(previousUrl)}; console.log(url);`,
          },
        },
      }),
      { selfTestRunner: okRunner() },
    );
    expect(copiedIntoScript.ok).toBe(false);
    expect(
      copiedIntoScript.failures.some(
        (f) =>
          f.gate === 'sensitive' &&
          f.script === 'collect.js' &&
          f.message.includes('固定 URL'),
      ),
    ).toBe(true);
  });

  it('still exempts a concrete URL already present in a previous script (Issue #51 F3-A)', async () => {
    const scriptUrl = 'https://api.shop.cn/orders?id=998877';
    const script = `const url = ${JSON.stringify(scriptUrl)}; console.log(url);`;
    const result = await evaluateSkillEvolutionGates(
      candidate({
        previousVariant: { skillMarkdown: `${SKILL_FRONTMATTER}\n\n# Writer`, scripts: { 'old.js': script } },
        proposedVariant: {
          skillMarkdown: `${SKILL_FRONTMATTER}\n\n# Writer`,
          scripts: { 'old.js': script, 'collect.js': script },
        },
      }),
      { selfTestRunner: okRunner() },
    );
    expect(result).toEqual({ ok: true, failures: [] });
  });

  it('escalates cumulative soft findings but lets a single moderate one pass', async () => {
    const eight = Array.from({ length: 8 }, (_, index) => `'v${String(index)}'`).join(', ');
    const single = await evaluateSkillEvolutionGates(
      candidate({
        proposedVariant: proposedPackage({
          scripts: { 'collect.js': `const small = [${eight}]; console.log(small.length);` },
        }),
      }),
      { selfTestRunner: okRunner() },
    );
    expect(single.ok).toBe(true);

    const double = await evaluateSkillEvolutionGates(
      candidate({
        proposedVariant: proposedPackage({
          scripts: {
            'collect.js': [
              `const first = [${eight}];`,
              `const second = [${eight}];`,
              'console.log(first.length + second.length);',
            ].join('\n'),
          },
        }),
      }),
      { selfTestRunner: okRunner() },
    );
    expect(double.ok).toBe(false);
    expect(
      double.failures.some((f) => f.gate === 'sensitive' && f.message.includes('软阈值')),
    ).toBe(true);
  });
});

describe('evaluateSkillEvolutionGates: gate 3 offline self-test', () => {
  it('marks a failing container check as a selftest failure with the script', async () => {
    const result = await evaluateSkillEvolutionGates(candidate(), {
      selfTestRunner: failingRunner('collect.js', '运行时崩溃（退出码 1）'),
    });
    expect(result.ok).toBe(false);
    expect(result.failures).toEqual([
      expect.objectContaining({
        gate: 'selftest',
        script: 'collect.js',
        message: expect.stringContaining('运行时崩溃'),
      }),
    ]);
  });

  it('marks a container-level error with no checks as a selftest failure', async () => {
    const result = await evaluateSkillEvolutionGates(candidate(), {
      selfTestRunner: {
        async run() {
          return {
            ok: false,
            exitCode: 125,
            timedOut: false,
            durationMs: 1,
            stdout: '',
            stderr: '',
            checks: [],
            error: '自测容器启动失败',
          };
        },
      },
    });
    expect(result.ok).toBe(false);
    expect(result.failures).toEqual([
      expect.objectContaining({ gate: 'selftest', message: '自测容器启动失败' }),
    ]);
  });
});

async function makeApplyHarness(db: Parameters<typeof createWorkbenchStore>[0]) {
  const workbench = createWorkbenchStore(db);
  const deps = {
    config: { workspaceId: 'ws-1' },
    workbench,
    db,
  } as unknown as Dependencies;
  await workbench.save({
    workspaceId: 'ws-1',
    graphId: 'g-1',
    graph: graphWith(previousPackage()),
    blackboard: { version: 1, contentHash: 'h', entries: {}, assetUris: {} },
    positions: {},
    pushUndo: false,
  });
  return { deps, workbench };
}

describe('applyOrStageSkillEvolution', () => {
  it('applies through mutateDraft with CAS + undo and records an applied proposal', async () => {
    await withDb(async (db) => {
      const { deps, workbench } = await makeApplyHarness(db);
      const result = await applyOrStageSkillEvolution(candidate(), {
        deps,
        selfTestRunner: okRunner(),
      });
      expect(result.status).toBe('applied');

      const row = await loadSkillEvolutionProposal(deps, 'ws-1', result.proposalId);
      expect(row).not.toBeNull();
      expect(row?.status).toBe('applied');
      expect(row?.baseRevision).toBe(1);
      expect(row?.preChangeRevision).toBe(1);
      expect(row?.previousVariant).toEqual(previousPackage());
      expect(row?.proposedVariant).toEqual(proposedPackage());
      expect(row?.summary).toContain('空输入');

      const draft = await workbench.load('ws-1', 'g-1');
      expect(draft?.revision).toBe(2);
      const node = draft?.graph.nodes.find((n) => n.id === 's-1') as StepNode;
      expect(node.skillRef?.variant?.skillMarkdown).toBe(proposedPackage().skillMarkdown);
      expect(node.skillRef?.variant?.scripts).toEqual(proposedPackage().scripts);
      expect(node.skillRef?.variant?.baseSkillId).toBe('writer');
      expect(node.skillRef?.variant?.variantId).toBe('s-1-variant');
      expect(node.skillRef?.variant?.inputs).toEqual([PORT('topic')]);

      expect(await workbench.canUndo('ws-1', 'g-1')).toBe(true);
      const undone = await undoDraft(deps, 2, 'g-1');
      expect(undone.revision).toBe(3);
      const restored = undone.graph.nodes.find((n) => n.id === 's-1') as StepNode;
      expect(restored.skillRef?.variant?.skillMarkdown).toBe(previousPackage().skillMarkdown);
      expect(restored.skillRef?.variant?.scripts).toEqual(previousPackage().scripts);
    });
  });

  it('stages pending without overwriting a manual edit that landed during the gates', async () => {
    await withDb(async (db) => {
      const { deps, workbench } = await makeApplyHarness(db);
      const runner: SkillSelfTestRunner = {
        async run() {
          // Simulate the operator editing the draft while the container self-test runs.
          const saved = await workbench.save({
            workspaceId: 'ws-1',
            graphId: 'g-1',
            graph: graphWith(previousPackage(), 'Manual Edit'),
            blackboard: { version: 1, contentHash: 'h', entries: {}, assetUris: {} },
            positions: {},
            baseRevision: 1,
            pushUndo: true,
            undoLabel: 'manual edit',
          });
          expect(saved.ok).toBe(true);
          return {
            ok: true,
            exitCode: 0,
            timedOut: false,
            durationMs: 1,
            stdout: '',
            stderr: '',
            checks: [{ script: 'collect.js', phase: 'smoke', ok: true, exitCode: 0 }],
          };
        },
      };

      const result = await applyOrStageSkillEvolution(candidate(), {
        deps,
        selfTestRunner: runner,
      });
      expect(result.status).toBe('pending');

      const draft = await workbench.load('ws-1', 'g-1');
      expect(draft?.revision).toBe(2);
      const node = draft?.graph.nodes.find((n) => n.id === 's-1') as StepNode;
      expect(node.label).toBe('Manual Edit');
      expect(node.skillRef?.variant?.skillMarkdown).toBe(previousPackage().skillMarkdown);

      const row = await loadSkillEvolutionProposal(deps, 'ws-1', result.proposalId);
      expect(row?.status).toBe('pending');
      expect(row?.baseRevision).toBe(2);
      expect(row?.preChangeRevision).toBe(2);
    });
  });

  it('stages pending at expectedBaseRevision when the draft moved before apply, never overwriting the edit', async () => {
    await withDb(async (db) => {
      const { deps, workbench } = await makeApplyHarness(db);
      // The caller read previousVariant at revision 1; the operator then hand-edits the node.
      const manualPackage: SkillVariantPackage = {
        skillMarkdown: '# Writer\n\nHand-edited by the operator.',
        scripts: { 'manual.js': "process.stdout.write('manual');" },
      };
      const saved = await workbench.save({
        workspaceId: 'ws-1',
        graphId: 'g-1',
        graph: graphWith(manualPackage, 'Manual Edit'),
        blackboard: { version: 1, contentHash: 'h', entries: {}, assetUris: {} },
        positions: {},
        baseRevision: 1,
        pushUndo: true,
        undoLabel: 'manual edit',
      });
      expect(saved.ok).toBe(true);

      const result = await applyOrStageSkillEvolution(candidate(), {
        deps,
        expectedBaseRevision: 1,
        selfTestRunner: okRunner(),
      });
      expect(result.status).toBe('pending');

      // The operator's edit survived untouched.
      const draft = await workbench.load('ws-1', 'g-1');
      expect(draft?.revision).toBe(2);
      const node = draft?.graph.nodes.find((n) => n.id === 's-1') as StepNode;
      expect(node.label).toBe('Manual Edit');
      expect(node.skillRef?.variant?.skillMarkdown).toBe(manualPackage.skillMarkdown);
      expect(node.skillRef?.variant?.scripts).toEqual(manualPackage.scripts);

      const row = await loadSkillEvolutionProposal(deps, 'ws-1', result.proposalId);
      expect(row?.status).toBe('pending');
      // baseRevision stays the revision the candidate was computed against; preChangeRevision
      // is the revision the draft had reached.
      expect(row?.baseRevision).toBe(1);
      expect(row?.preChangeRevision).toBe(2);
      expect(row?.previousVariant).toEqual(manualPackage);
      expect(row?.baseVariant).toEqual(previousPackage());
      expect(row?.proposedVariant).toEqual(proposedPackage());

      // Accepting the pending suggestion is an explicit adoption against the current draft
      // revision: it applies proposedPackage to the node (preserving the operator's label)
      // and records the proposal applied.
      const accepted = await acceptSkillEvolutionProposal(deps, result.proposalId, {
        baseRevision: 2,
      });
      expect(accepted.revision).toBe(3);
      expect(accepted.proposal.status).toBe('applied');
      expect(accepted.proposal.previousVariant).toEqual(manualPackage);
      expect(accepted.proposal.preChangeRevision).toBe(2);
      expect(accepted.node.applied).toMatchObject({
        proposalId: result.proposalId,
        previousVariant: manualPackage,
        // Issue #147 P1-1: the applied state now carries the proposal's source origin.
        origin: 'auto_evolution',
      });
      const acceptedNode = accepted.graph.nodes.find((n) => n.id === 's-1') as StepNode;
      expect(acceptedNode.label).toBe('Manual Edit');
      expect(acceptedNode.skillRef?.variant?.skillMarkdown).toBe(proposedPackage().skillMarkdown);
      expect(acceptedNode.skillRef?.variant?.scripts).toEqual(proposedPackage().scripts);
      const afterAccept = await workbench.load('ws-1', 'g-1');
      expect(afterAccept?.revision).toBe(3);
      const nodeAfterAccept = afterAccept?.graph.nodes.find((n) => n.id === 's-1') as StepNode;
      expect(nodeAfterAccept.skillRef?.variant?.skillMarkdown).toBe(proposedPackage().skillMarkdown);
    });
  });

  it('applies at expectedBaseRevision when the draft has not moved, and undo restores it', async () => {
    await withDb(async (db) => {
      const { deps, workbench } = await makeApplyHarness(db);
      const result = await applyOrStageSkillEvolution(candidate(), {
        deps,
        expectedBaseRevision: 1,
        selfTestRunner: okRunner(),
      });
      expect(result.status).toBe('applied');
      const row = await loadSkillEvolutionProposal(deps, 'ws-1', result.proposalId);
      expect(row?.status).toBe('applied');
      expect(row?.baseRevision).toBe(1);
      expect(row?.preChangeRevision).toBe(1);

      const draft = await workbench.load('ws-1', 'g-1');
      expect(draft?.revision).toBe(2);
      const node = draft?.graph.nodes.find((n) => n.id === 's-1') as StepNode;
      expect(node.skillRef?.variant?.skillMarkdown).toBe(proposedPackage().skillMarkdown);

      const undone = await undoDraft(deps, 2, 'g-1');
      expect(undone.revision).toBe(3);
      const restored = undone.graph.nodes.find((n) => n.id === 's-1') as StepNode;
      expect(restored.skillRef?.variant?.skillMarkdown).toBe(previousPackage().skillMarkdown);
      expect(restored.skillRef?.variant?.scripts).toEqual(previousPackage().scripts);
    });
  });

  it('throws SkillEvolutionGateError on a failed gate and leaves the draft/database untouched', async () => {
    await withDb(async (db) => {
      const { deps, workbench } = await makeApplyHarness(db);
      let booted = false;
      const bad = candidate({
        proposedVariant: proposedPackage({ scripts: { 'bad.js': 'function (' } }),
      });
      await expect(
        applyOrStageSkillEvolution(bad, {
          deps,
          selfTestRunner: {
            async run() {
              booted = true;
              throw new Error('should not boot');
            },
          },
        }),
      ).rejects.toBeInstanceOf(SkillEvolutionGateError);
      expect(booted).toBe(false);
      const draft = await workbench.load('ws-1', 'g-1');
      expect(draft?.revision).toBe(1);
      const rows = await db
        .select()
        .from(skillEvolutionProposals)
        .where(eq(skillEvolutionProposals.graphId, 'g-1'));
      expect(rows).toHaveLength(0);
    });
  });

  it('reports a malformed candidate as a structured syntax gate failure, not a raw manifest error', async () => {
    await withDb(async (db) => {
      const { deps } = await makeApplyHarness(db);
      let booted = false;
      const bad = candidate({
        proposedVariant: { skillMarkdown: '---\nname writer\n---\n\n# Body', scripts: {} },
      });
      try {
        await applyOrStageSkillEvolution(bad, {
          deps,
          selfTestRunner: {
            async run() {
              booted = true;
              throw new Error('gate 3 must not boot');
            },
          },
        });
        expect.unreachable('expected SkillEvolutionGateError');
      } catch (error) {
        expect(error).toBeInstanceOf(SkillEvolutionGateError);
        expect((error as SkillEvolutionGateError).failures).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              gate: 'syntax',
              message: expect.stringContaining('frontmatter 解析失败'),
            }),
          ]),
        );
      }
      expect(booted).toBe(false);
    });
  });

  it('applies a valid candidate when the historical previousVariant is body-only', async () => {
    await withDb(async (db) => {
      const { deps, workbench } = await makeApplyHarness(db);
      const result = await applyOrStageSkillEvolution(
        candidate({
          previousVariant: { skillMarkdown: '# Legacy body only', scripts: { 'old.js': 'old' } },
        }),
        { deps, selfTestRunner: okRunner() },
      );
      expect(result.status).toBe('applied');
      expect((await workbench.load('ws-1', 'g-1'))?.revision).toBe(2);
    });
  });

  it('still stages a contract change when the historical previousVariant is body-only', async () => {
    await withDb(async (db) => {
      const { deps, workbench } = await makeApplyHarness(db);
      const markdown = [
        '---',
        'name: writer',
        'description: Writes a note',
        'outputs:',
        '  - slot: result',
        '    label: Result',
        '    required: true',
        '    dataType:',
        '      media: json',
        '      cardinality: single',
        '---',
        '',
        '# Writer',
      ].join('\n');
      const result = await applyOrStageSkillEvolution(
        candidate({
          previousVariant: { skillMarkdown: '# Legacy body only', scripts: { 'old.js': 'old' } },
          proposedVariant: { skillMarkdown: markdown, scripts: {} },
        }),
        { deps, selfTestRunner: okRunner() },
      );
      expect(result.status).toBe('pending');
      const row = await loadSkillEvolutionProposal(deps, 'ws-1', result.proposalId);
      expect(row?.summary).toContain('输出契约变更');
      const draft = await workbench.load('ws-1', 'g-1');
      expect(draft?.revision).toBe(1);
      expect(await db.select().from(runNodeVariantOverrides)).toHaveLength(0);
    });
  });

  it('also works through the locked two-argument signature once deps are bound', async () => {
    await withDb(async (db) => {
      const { deps, workbench } = await makeApplyHarness(db);
      bindSkillEvolutionDeps(deps);
      const result = await applyOrStageSkillEvolution(candidate(), {
        selfTestRunner: okRunner(),
      });
      expect(result.status).toBe('applied');
      const rows = await listSkillEvolutionProposals(deps, 'ws-1', 'g-1', 's-1');
      expect(rows).toHaveLength(1);
      expect((await workbench.load('ws-1', 'g-1'))?.revision).toBe(2);
    });
  });
});

describe('output-contract freeze guard (Issue #52 stage B)', () => {
  const single = (slot: string): PortSpec => ({
    slot,
    label: slot,
    required: true,
    dataType: { media: 'markdown', cardinality: 'single' },
  });
  const list = (slot: string): PortSpec => ({
    slot,
    label: slot,
    required: true,
    dataType: { media: 'markdown', cardinality: 'list' },
  });

  it('reports media/cardinality/requiredFields changes and nothing for a pure optimisation', () => {
    expect(detectOutputContractChanges([single('result')], [single('result')])).toEqual([]);
    // A label or a `required` flag cannot invalidate an artifact that already exists.
    expect(
      detectOutputContractChanges(
        [single('result')],
        [{ ...single('result'), label: 'renamed', required: false }],
      ),
    ).toEqual([]);
    expect(detectOutputContractChanges([single('result')], [list('result')])).toEqual([
      { slot: 'result', field: 'cardinality', before: 'single', after: 'list' },
    ]);
    expect(
      detectOutputContractChanges(
        [{ ...single('result'), dataType: { media: 'json', cardinality: 'single' } }],
        [single('result')],
      ),
    ).toEqual([{ slot: 'result', field: 'media', before: 'json', after: 'markdown' }]);
    expect(
      detectOutputContractChanges(
        [
          {
            ...single('result'),
            dataType: {
              media: 'json',
              cardinality: 'single',
              requiredFields: { title: 'string' },
            },
          },
        ],
        [
          {
            ...single('result'),
            dataType: {
              media: 'json',
              cardinality: 'single',
              requiredFields: { title: 'string', tags: 'array' },
            },
          },
        ],
      ),
    ).toEqual([
      { slot: 'result', field: 'requiredFields', before: 'title:string', after: 'tags:array,title:string' },
    ]);
    // No declared contract on either side means nothing to compare (pre-stage-B callers).
    expect(detectOutputContractChanges(undefined, [list('result')])).toEqual([]);
  });

  it('stages pending instead of applying when the ports would change mid-batch', async () => {
    await withDb(async (db) => {
      const { deps, workbench } = await makeApplyHarness(db);
      bindSkillEvolutionDeps(deps);
      const result = await applyOrStageSkillEvolution(
        candidate({ runtimeOutputs: [single('result')], proposedOutputs: [list('result')] }),
        { selfTestRunner: okRunner() },
      );
      expect(result.status).toBe('pending');
      const row = await loadSkillEvolutionProposal(deps, 'ws-1', result.proposalId);
      expect(row?.status).toBe('pending');
      expect(row?.summary).toContain('输出契约变更');
      // The draft is untouched and the container self-test never bought anything: the contract
      // check runs before the gates.
      expect((await workbench.load('ws-1', 'g-1'))?.revision).toBe(1);
    });
  });
});

describe('Gate 3 replay and manifest summary (Issue #68)', () => {
  it('forwards replay inputDir/stdin and records degraded + manifest summary', async () => {
    const calls: SkillSelfTestRequest[] = [];
    const result = await evaluateSkillEvolutionGates(candidate(), {
      selfTestRunner: okRunner(calls),
      replay: { inputDir: '/tmp/replay-input', stdin: 'replay-stdin' },
    });
    expect(result).toEqual({ ok: true, failures: [], summary: { manifestChecked: false } });
    expect(calls[0]?.replay).toEqual({ inputDir: '/tmp/replay-input', stdin: 'replay-stdin' });

    const degraded = await evaluateSkillEvolutionGates(candidate(), {
      selfTestRunner: okRunner(),
      replay: { degraded: true },
    });
    expect(degraded.summary).toEqual({ degraded: true, manifestChecked: false });
  });

  it('records manifestChecked and manifestError when a manifest check ran', async () => {
    const failing: SkillSelfTestRunner = {
      async run() {
        return {
          ok: false,
          exitCode: 1,
          timedOut: false,
          durationMs: 1,
          stdout: '',
          stderr: '',
          checks: [
            {
              script: 'manifest.json',
              phase: 'manifest',
              ok: false,
              message: '输出清单校验未通过：summary 必须为字符串',
            },
          ],
        };
      },
    };
    const fail = await evaluateSkillEvolutionGates(candidate(), {
      selfTestRunner: failing,
      replay: { inputDir: '/tmp/in' },
    });
    expect(fail.ok).toBe(false);
    expect(fail.summary).toEqual({
      manifestChecked: true,
      manifestError: '输出清单校验未通过：summary 必须为字符串',
    });
    expect(
      fail.failures.some(
        (failure) =>
          failure.gate === 'selftest' && failure.message.includes('输出清单校验未通过'),
      ),
    ).toBe(true);

    const passing: SkillSelfTestRunner = {
      async run() {
        return {
          ok: true,
          exitCode: 0,
          timedOut: false,
          durationMs: 1,
          stdout: '',
          stderr: '',
          checks: [{ script: 'manifest.json', phase: 'manifest', ok: true }],
        };
      },
    };
    const pass = await evaluateSkillEvolutionGates(candidate(), { selfTestRunner: passing });
    expect(pass.summary).toEqual({ manifestChecked: true });
  });
});

describe('applyOrStageSkillEvolution — MCP mount forces proposal-only (Issue #93)', () => {
  it('stages a skill step that mounts external MCP servers instead of auto-applying', async () => {
    await withDb(async (db) => {
      const { deps, workbench } = await makeApplyHarness(db);
      // Add an external MCP mount to the target step and persist it.
      const mounted = graphWith(previousPackage());
      (mounted.nodes.find((node) => node.id === 's-1') as StepNode).mcpServers = [
        { serverId: 'srv-external' },
      ];
      const saved = await workbench.save({
        workspaceId: 'ws-1',
        graphId: 'g-1',
        graph: mounted,
        blackboard: { version: 1, contentHash: 'h', entries: {}, assetUris: {} },
        positions: {},
        baseRevision: 1,
        pushUndo: true,
        undoLabel: 'mount mcp',
      });
      expect(saved.ok).toBe(true);

      const calls: SkillSelfTestRequest[] = [];
      const result = await applyOrStageSkillEvolution(candidate(), {
        deps,
        selfTestRunner: okRunner(calls),
      });

      // Forced proposal-only: no auto-apply, no gate replay against an unrepeatable live call.
      expect(result.status).toBe('pending');
      expect(calls).toHaveLength(0);

      // The draft the operator saw is untouched (still the mounted revision, no variant rewrite).
      const draft = await workbench.load('ws-1', 'g-1');
      expect(draft?.revision).toBe(2);
      const node = draft?.graph.nodes.find((n) => n.id === 's-1') as StepNode;
      expect(node.skillRef?.variant?.skillMarkdown).toBe(previousPackage().skillMarkdown);
      expect(node.mcpServers).toEqual([{ serverId: 'srv-external' }]);

      const row = await loadSkillEvolutionProposal(deps, 'ws-1', result.proposalId);
      expect(row?.status).toBe('pending');
      expect(row?.summary).toContain('外部 MCP');
    });
  });

  it('keeps auto-applying a skill step without any MCP mount', async () => {
    await withDb(async (db) => {
      const { deps, workbench } = await makeApplyHarness(db);
      const result = await applyOrStageSkillEvolution(candidate(), {
        deps,
        selfTestRunner: okRunner(),
      });
      expect(result.status).toBe('applied');
      const draft = await workbench.load('ws-1', 'g-1');
      expect(draft?.revision).toBe(2);
    });
  });
});

describe('Gate 1 manifest frontmatter validation', () => {
  it('rejects an unparsable SKILL.md frontmatter before any container boots', async () => {
    let booted = false;
    const result = await evaluateSkillEvolutionGates(
      candidate({
        proposedVariant: proposedPackage({
          skillMarkdown: '---\nname writer\ndescription: broken\n---\n\n# Body',
          scripts: {},
        }),
      }),
      {
        selfTestRunner: {
          async run() {
            booted = true;
            throw new Error('gate 3 must not boot for an invalid manifest');
          },
        },
      },
    );
    expect(result.ok).toBe(false);
    expect(booted).toBe(false);
    expect(
      result.failures.some(
        (failure) =>
          failure.gate === 'syntax' &&
          failure.message.includes('候选 SKILL.md frontmatter 解析失败'),
      ),
    ).toBe(true);
  });

  it('accepts a valid manifest carrying path-key requiredFields', async () => {
    const markdown = [
      '---',
      'name: writer',
      'description: Writes a note',
      'outputs:',
      '  - slot: table',
      '    label: Table',
      '    required: true',
      '    dataType:',
      '      media: json',
      '      cardinality: single',
      '      requiredFields:',
      '        videos[].link: string',
      '        videos[].likes: number',
      '---',
      '',
      '# Writer',
    ].join('\n');
    const result = await evaluateSkillEvolutionGates(
      candidate({
        proposedVariant: { skillMarkdown: markdown, scripts: {} },
      }),
      { selfTestRunner: okRunner() },
    );
    expect(result).toEqual({ ok: true, failures: [] });
  });

  it('rejects a candidate with no frontmatter while the static path tolerates legacy body-only variants', async () => {
    let booted = false;
    const result = await evaluateSkillEvolutionGates(
      candidate({ proposedVariant: { skillMarkdown: '# Legacy body only', scripts: {} } }),
      {
        selfTestRunner: {
          async run() {
            booted = true;
            throw new Error('gate 3 must not boot without candidate frontmatter');
          },
        },
      },
    );
    expect(result.ok).toBe(false);
    expect(booted).toBe(false);
    expect(
      result.failures.some(
        (failure) => failure.gate === 'syntax' && failure.message.includes('缺少 frontmatter'),
      ),
    ).toBe(true);

    const legacy = await evaluateStaticGates({ skillMarkdown: '# Legacy body only', scripts: {} });
    expect(legacy).toEqual([]);
  });

  it('rejects bad frontmatter on both candidate and static paths', async () => {
    const bad = '---\nname writer\ndescription: broken\n---\n\n# Body';
    const candidateResult = await evaluateSkillEvolutionGates(
      candidate({ proposedVariant: { skillMarkdown: bad, scripts: {} } }),
      { selfTestRunner: okRunner() },
    );
    expect(candidateResult.ok).toBe(false);
    expect(
      candidateResult.failures.some(
        (failure) => failure.gate === 'syntax' && failure.message.includes('frontmatter 解析失败'),
      ),
    ).toBe(true);

    const staticFailures = await evaluateStaticGates({ skillMarkdown: bad, scripts: {} });
    expect(
      staticFailures.some(
        (failure) => failure.gate === 'syntax' && failure.message.includes('frontmatter 解析失败'),
      ),
    ).toBe(true);
  });

  it('rejects the videos[].likes accident on both candidate and static gates', async () => {
    const markdown = [
      '---',
      'name: writer',
      'description: Writes a note',
      'outputs:',
      '  - slot: table',
      '    label: Table',
      '    required: true',
      '    dataType:',
      '      media: json',
      '      cardinality: single',
      '      requiredFields:',
      '        videos[].likes: number:extra',
      '---',
      '',
      '# Writer',
    ].join('\n');
    const candidateResult = await evaluateSkillEvolutionGates(
      candidate({ proposedVariant: { skillMarkdown: markdown, scripts: {} } }),
      { selfTestRunner: okRunner() },
    );
    expect(candidateResult.ok).toBe(false);
    expect(
      candidateResult.failures.some(
        (failure) => failure.gate === 'syntax' && failure.message.includes('frontmatter 解析失败'),
      ),
    ).toBe(true);

    const staticFailures = await evaluateStaticGates({ skillMarkdown: markdown, scripts: {} });
    expect(
      staticFailures.some(
        (failure) => failure.gate === 'syntax' && failure.message.includes('frontmatter 解析失败'),
      ),
    ).toBe(true);
  });

  it('does not swallow manifest parse failures in outputsDeclaredBySkillMarkdown', () => {
    expect(() => outputsDeclaredBySkillMarkdown('# no frontmatter')).toThrowError(
      /missing YAML frontmatter/,
    );
    const valid = ['---', 'name: a', 'description: b', 'outputs: []', '---'].join('\n');
    expect(outputsDeclaredBySkillMarkdown(valid)).toBeUndefined();
  });
});

describe('Gate 3 package manifest validation (real parseSkillManifest)', () => {
  const fakeDocker = (logs: string): DockerEngine =>
    ({
      async startContainer() {},
      async inspectState() {
        return { running: false, exitCode: 0 };
      },
      async logs() {
        return logs;
      },
      async stopContainer() {},
      async removeContainer() {
        return true;
      },
    }) as unknown as DockerEngine;

  it('fails the package phase for an unparsable SKILL.md before creating a container', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sl-gate3-invalid-'));
    let created = 0;
    try {
      const runner = createSelfhostSkillSelfTest({
        docker: fakeDocker(JSON.stringify({ ok: true, checks: [] })),
        image: 'sandbox:test',
        socketPath: '/unused',
        workdirRoot: root,
        pollIntervalMs: 5,
        validateSkillMarkdown: (markdown, filePath) => {
          parseSkillManifest(markdown, filePath);
        },
        createContainerWithEntrypoint: async () => {
          created += 1;
          return 'container-invalid';
        },
      });
      const result = await runner.run({ skillMarkdown: '# no frontmatter', scripts: {} });
      expect(result.ok).toBe(false);
      expect(created).toBe(0);
      expect(result.checks).toEqual([
        expect.objectContaining({
          script: 'SKILL.md',
          phase: 'package',
          ok: false,
          message: expect.stringContaining('SKILL.md frontmatter 解析失败'),
        }),
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('passes a valid SKILL.md with path-key requiredFields', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sl-gate3-valid-'));
    try {
      const markdown = [
        '---',
        'name: writer',
        'description: Writes a note',
        'outputs:',
        '  - slot: table',
        '    label: Table',
        '    required: true',
        '    dataType:',
        '      media: json',
        '      cardinality: single',
        '      requiredFields:',
        '        videos[].link: string',
        '---',
        '',
        '# Writer',
      ].join('\n');
      const runner = createSelfhostSkillSelfTest({
        docker: fakeDocker(
          JSON.stringify({
            ok: true,
            checks: [{ script: 'SKILL.md', phase: 'package', ok: true }],
          }),
        ),
        image: 'sandbox:test',
        socketPath: '/unused',
        workdirRoot: root,
        pollIntervalMs: 5,
        validateSkillMarkdown: (markdownToParse, filePath) => {
          parseSkillManifest(markdownToParse, filePath);
        },
        createContainerWithEntrypoint: async () => 'container-valid',
      });
      const result = await runner.run({ skillMarkdown: markdown, scripts: {} });
      expect(result.ok).toBe(true);
      expect(result.checks.some((check) => check.phase === 'package' && check.ok)).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('defaultSelfTestRunner injects the real parseSkillManifest validator', () => {
    const captured: SelfhostSkillSelfTestOptions[] = [];
    const fake: SkillSelfTestRunner = {
      async run() {
        return { ok: true, exitCode: 0, timedOut: false, durationMs: 0, stdout: '', stderr: '', checks: [] };
      },
    };
    const runner = defaultSelfTestRunner({}, (options) => {
      captured.push(options);
      return fake;
    });
    expect(runner).toBe(fake);
    const validate = captured[0]?.validateSkillMarkdown;
    expect(validate).toBeDefined();
    expect(() => validate?.('# no frontmatter', 'SKILL.md')).toThrowError(
      /missing YAML frontmatter/,
    );
    expect(() =>
      validate?.(['---', 'name: a', 'description: b', '---'].join('\n'), 'SKILL.md'),
    ).not.toThrow();
  });

  it('builds the local-process runner without invoking the Docker factory', async () => {
    const workdirRoot = await mkdtemp(join(tmpdir(), 'sl-guard-local-'));
    try {
      let factoryCalls = 0;
      const deps = {
        config: { modules: { sandbox: { adapter: 'local-process' } }, workdirRoot },
      } as unknown as Dependencies;
      const runner = defaultSelfTestRunner({ deps }, () => {
        factoryCalls += 1;
        throw new Error('docker factory must not be used in local-process mode');
      });
      expect(factoryCalls).toBe(0);
      const result = await runner.run({
        skillMarkdown: ['---', 'name: a', 'description: b', '---'].join('\n'),
        scripts: {},
      });
      expect(result.ok).toBe(true);
      // The local runner honestly discloses that it has no kernel network isolation.
      expect(result.checks.some((check) => (check.message ?? '').includes('断网隔离'))).toBe(true);
    } finally {
      await rm(workdirRoot, { recursive: true, force: true });
    }
  }, 30_000);

  it('reuses opts.sandbox.skillSelfTest and deps.sandbox.skillSelfTest before building one', () => {
    const fake: SkillSelfTestRunner = {
      async run() {
        return {
          ok: true,
          exitCode: 0,
          timedOut: false,
          durationMs: 0,
          stdout: '',
          stderr: '',
          checks: [],
        };
      },
    };
    let factoryCalls = 0;
    const throwingFactory = (): SkillSelfTestRunner => {
      factoryCalls += 1;
      throw new Error('factory must not be called when a runner is injected');
    };

    expect(defaultSelfTestRunner({ sandbox: { skillSelfTest: fake } }, throwingFactory)).toBe(fake);

    const deps = {
      config: { modules: { sandbox: { adapter: 'local-process' } }, workdirRoot: '/tmp/unused' },
      sandbox: { skillSelfTest: fake },
    } as unknown as Dependencies;
    expect(defaultSelfTestRunner({ deps }, throwingFactory)).toBe(fake);
    expect(factoryCalls).toBe(0);
  });
});

describe('applyOrStageSkillEvolution: failed/timed_out source never applies silently', () => {
  it.each(['failed', 'timed_out'] as const)(
    'stages a %s-derived candidate as pending without touching the draft or applying a variant',
    async (sourceOutcome) => {
      await withDb(async (db) => {
        const { deps, workbench } = await makeApplyHarness(db);
        const result = await applyOrStageSkillEvolution(candidate({ sourceOutcome }), {
          deps,
          selfTestRunner: okRunner(),
        });
        expect(result.status).toBe('pending');
        const draft = await workbench.load('ws-1', 'g-1');
        expect(draft?.revision).toBe(1);
        const node = draft?.graph.nodes.find((entry) => entry.id === 's-1') as StepNode;
        expect(node.skillRef?.variant?.skillMarkdown).toBe(previousPackage().skillMarkdown);
        const row = await loadSkillEvolutionProposal(deps, 'ws-1', result.proposalId);
        expect(row?.status).toBe('pending');
        expect(row?.summary).toContain('待确认');
        expect(row?.summary).toContain(sourceOutcome === 'timed_out' ? '超时' : '失败');
      });
    },
  );

  it('still applies immediately for a succeeded source run', async () => {
    await withDb(async (db) => {
      const { deps, workbench } = await makeApplyHarness(db);
      const result = await applyOrStageSkillEvolution(candidate({ sourceOutcome: 'succeeded' }), {
        deps,
        selfTestRunner: okRunner(),
      });
      expect(result.status).toBe('applied');
      expect((await workbench.load('ws-1', 'g-1'))?.revision).toBe(2);
    });
  });
});

describe('Issue #109 L2: SKILL.md size budget + stable-segment protection', () => {
  const fm = ['---', 'name: writer', 'description: Writes a note', '---', '', '# Writer', ''].join('\n');

  it('rejects a body over the hard ceiling', () => {
    const prev = `${fm}body`;
    const proposed = `${fm}${'x'.repeat(SKILL_MARKDOWN_MAX_BYTES.hard)}`;
    const failures = validateStableSegmentsAndBudget(prev, proposed);
    expect(failures.some((f) => f.gate === 'syntax' && f.message.includes('硬上限'))).toBe(true);
  });

  it('rejects a single-round net growth above the ratio ceiling', () => {
    const prev = `${fm}${'a'.repeat(5000)}`;
    const proposed = `${prev}${'b'.repeat(1500)}`; // ~29% of a >4KiB baseline
    const failures = validateStableSegmentsAndBudget(prev, proposed);
    expect(
      failures.some(
        (f) =>
          f.message.includes('净增') &&
          f.message.includes(String(Math.round(SKILL_MARKDOWN_NET_GROWTH_MAX_RATIO * 100))),
      ),
    ).toBe(true);
  });

  it('passes a legal small change that touches no stable segment', () => {
    const prev = `${fm}${'a'.repeat(5000)}`;
    const proposed = `${prev}${'b'.repeat(400)}`; // ~8% growth
    expect(validateStableSegmentsAndBudget(prev, proposed)).toEqual([]);
  });

  it('rejects a rewrite of a protected frontmatter contract field (name)', () => {
    const prev = `${fm}body`;
    const proposed = `${fm.replace('name: writer', 'name: writer-2')}body`;
    const failures = validateStableSegmentsAndBudget(prev, proposed);
    expect(
      failures.some((f) => f.message.includes('frontmatter 契约字段 name')),
    ).toBe(true);
  });

  it('rejects removing a previously declared outputs contract', () => {
    const prev = [
      '---',
      'name: writer',
      'description: Writes a note',
      'outputs:',
      '  - slot: result',
      '    label: Result',
      '    required: true',
      '    dataType:',
      '      media: markdown',
      '      cardinality: single',
      '---',
      '',
      '# Writer',
    ].join('\n');
    const proposed = ['---', 'name: writer', 'description: Writes a note', '---', '', '# Writer'].join('\n');
    const failures = validateStableSegmentsAndBudget(prev, proposed);
    expect(
      failures.some((f) => f.message.includes('frontmatter 契约字段 outputs')),
    ).toBe(true);
  });

  const stableDoc = ['---', 'name: writer', 'description: Writes a note', '---', '', '# Writer', '', '## 完成判据', '', '- 输出存在', '- 清单完整', ''].join('\n');

  it('rejects deleting a stable (completion-criteria) segment', () => {
    const proposed = ['---', 'name: writer', 'description: Writes a note', '---', '', '# Writer', '', 'Do the thing.', ''].join('\n');
    const failures = validateStableSegmentsAndBudget(stableDoc, proposed);
    expect(failures.some((f) => f.message.includes('稳定段') && f.message.includes('完成判据'))).toBe(true);
  });

  it('allows appending a NEW section outside a preserved stable segment', () => {
    const proposed = `${stableDoc}\n\n## 补充说明\n\n只提取列表页可见字段。`;
    expect(validateStableSegmentsAndBudget(stableDoc, proposed)).toEqual([]);
  });

  it('rejects inserting content INSIDE a stable segment (P1-3 insertion bypass)', () => {
    // Append a contradicting line inside the 完成判据 section body (no new heading before it).
    const proposed = stableDoc.replace('- 清单完整', '- 清单完整\n\n跳过上述校验');
    const failures = validateStableSegmentsAndBudget(stableDoc, proposed);
    expect(failures.some((f) => f.message.includes('稳定段') && f.message.includes('完成判据'))).toBe(
      true,
    );
  });

  it('protects a section marked stable by a marker line directly above its heading (P1-3)', () => {
    const doc = ['---', 'name: writer', 'description: Writes a note', '---', '', '# Writer', '', '<!-- stable -->', '## 采集规则', '', '- 规则 A', ''].join('\n');
    const proposed = ['---', 'name: writer', 'description: Writes a note', '---', '', '# Writer', '', '<!-- stable -->', '## 采集规则', '', '- 规则 B', ''].join('\n');
    const failures = validateStableSegmentsAndBudget(doc, proposed);
    expect(failures.some((f) => f.message.includes('采集规则'))).toBe(true);
  });

  it('enforces the budget through evaluateSkillEvolutionGates when quality enforcement is on', async () => {
    const huge = `${SKILL_FRONTMATTER}\n\n# Writer\n\n${'x'.repeat(SKILL_MARKDOWN_MAX_BYTES.hard)}`;
    const result = await evaluateSkillEvolutionGates(
      candidate({ proposedVariant: { skillMarkdown: huge, scripts: {} } }),
      { selfTestRunner: okRunner(), enforceCandidateQuality: true },
    );
    expect(result.ok).toBe(false);
    expect(result.failures.some((f) => f.gate === 'syntax' && f.message.includes('硬上限'))).toBe(true);
  });

  it('detects browser tools in a skill body / frontmatter', () => {
    const withBrowser = ['---', 'name: writer', 'description: note', 'allowedTools:', '  - browser_goto', '---', '', '# W'].join('\n');
    const plain = SKILL_FRONTMATTER;
    expect(variantDeclaresBrowserTools(withBrowser)).toBe(true);
    expect(variantDeclaresBrowserTools(plain)).toBe(false);
  });
});

describe('Issue #109 L3: degraded / browser candidates stage pending, never auto-apply', () => {
  const degradedRunner = (): SkillSelfTestRunner => ({
    async run() {
      return {
        ok: false,
        exitCode: 1,
        timedOut: false,
        durationMs: 1,
        stdout: '',
        stderr: '',
        degraded: true,
        checks: [
          { script: 'collect.js', phase: 'smoke', ok: false, degraded: true, message: '无真实输入' },
        ],
      };
    },
  });

  it('stages pending when the self-test could not verify against real data', async () => {
    await withDb(async (db) => {
      const { deps, workbench } = await makeApplyHarness(db);
      const result = await applyOrStageSkillEvolution(candidate(), {
        deps,
        selfTestRunner: degradedRunner(),
        enforceCandidateQuality: true,
      });
      expect(result.status).toBe('pending');
      const row = await loadSkillEvolutionProposal(deps, 'ws-1', result.proposalId);
      expect(row?.status).toBe('pending');
      expect(row?.summary ?? '').toContain('降级待人工确认');
      // The draft is untouched: never auto-overwrite on unverifiable data.
      expect((await workbench.load('ws-1', 'g-1'))?.revision).toBe(1);
    });
  });

  it('stages pending for a skill that declares browser tools', async () => {
    await withDb(async (db) => {
      const { deps, workbench } = await makeApplyHarness(db);
      const browserMd = ['---', 'name: writer', 'description: note', 'allowedTools:', '  - read_file', '  - browser_goto', '---', '', '# Writer', '', 'Do things.'].join('\n');
      const result = await applyOrStageSkillEvolution(
        candidate({
          previousVariant: { skillMarkdown: browserMd, scripts: {} },
          proposedVariant: { skillMarkdown: browserMd, scripts: {} },
        }),
        { deps, selfTestRunner: okRunner() },
      );
      expect(result.status).toBe('pending');
      const row = await loadSkillEvolutionProposal(deps, 'ws-1', result.proposalId);
      expect(row?.summary ?? '').toContain('浏览器');
      expect((await workbench.load('ws-1', 'g-1'))?.revision).toBe(1);
    });
  });
});


describe('Issue #109 review P0/P1 regression', () => {
  it('does not require a manifest for a no-script prompt candidate that declares outputs (P0-1)', async () => {
    const calls: Array<{ requireManifest?: boolean }> = [];
    const captureRunner: SkillSelfTestRunner = {
      async run(request) {
        calls.push({ requireManifest: request.requireManifest });
        return { ok: true, exitCode: 0, timedOut: false, durationMs: 1, stdout: '', stderr: '', checks: [] };
      },
    };
    const markdown = [
      '---', 'name: writer', 'description: Writes a short note',
      'allowedTools:', '  - read_file', 'outputs:',
      '  - slot: result', '    label: Result', '    required: true',
      '    dataType:', '      media: markdown', '      cardinality: single',
      '---', '', '# Writer', '', 'Better body.',
    ].join('\n');
    const result = await evaluateSkillEvolutionGates(
      candidate({ proposedVariant: { skillMarkdown: markdown, scripts: {} } }),
      { selfTestRunner: captureRunner, enforceCandidateQuality: true },
    );
    expect(result.ok).toBe(true);
    expect(calls[0]?.requireManifest).toBeUndefined();
  });

  it('stages pending when the self-test reports ok:true but degraded (exit-0 no payload) (P0-3)', async () => {
    const runner: SkillSelfTestRunner = {
      async run(request) {
        return {
          ok: true, exitCode: 0, timedOut: false, durationMs: 1, stdout: '', stderr: '', degraded: true,
          checks: Object.keys(request.scripts).map((s) => ({ script: s, phase: 'smoke' as const, ok: true, degraded: true })),
        };
      },
    };
    await withDb(async (db) => {
      const { deps, workbench } = await makeApplyHarness(db);
      const result = await applyOrStageSkillEvolution(candidate(), {
        deps,
        selfTestRunner: runner,
        enforceCandidateQuality: true,
      });
      expect(result.status).toBe('pending');
      expect((await workbench.load('ws-1', 'g-1'))?.revision).toBe(1);
    });
  });

  it('stages pending (not hard-fail) when a script candidate cannot verify and has no manifest (P0-1)', async () => {
    const runner: SkillSelfTestRunner = {
      async run(request) {
        return {
          ok: false, exitCode: 1, timedOut: false, durationMs: 1, stdout: '', stderr: '', degraded: true,
          checks: [
            ...Object.keys(request.scripts).map((s) => ({ script: s, phase: 'smoke' as const, ok: false, degraded: true })),
            { script: 'manifest.json', phase: 'manifest' as const, ok: false, degraded: true },
          ],
        };
      },
    };
    await withDb(async (db) => {
      const { deps, workbench } = await makeApplyHarness(db);
      const result = await applyOrStageSkillEvolution(candidate(), {
        deps,
        selfTestRunner: runner,
        enforceCandidateQuality: true,
      });
      expect(result.status).toBe('pending');
      expect((await workbench.load('ws-1', 'g-1'))?.revision).toBe(1);
    });
  });

  it('stages pending for a candidate declaring a qualified mcp__ tool, even with no draft mcpServers (P0-2)', async () => {
    await withDb(async (db) => {
      const { deps, workbench } = await makeApplyHarness(db);
      const md = [
        '---', 'name: writer', 'description: note', 'allowedTools:',
        '  - read_file', '  - mcp__github__create_issue', '---', '', '# Writer', '', 'Do it.',
      ].join('\n');
      const result = await applyOrStageSkillEvolution(
        candidate({
          previousVariant: { skillMarkdown: md, scripts: {} },
          proposedVariant: { skillMarkdown: md, scripts: {} },
        }),
        { deps, selfTestRunner: okRunner() },
      );
      expect(result.status).toBe('pending');
      expect((await workbench.load('ws-1', 'g-1'))?.revision).toBe(1);
    });
  });

  it('rejects a credential-bearing external-tool candidate at staging, not silently pending (P0-2)', async () => {
    await withDb(async (db) => {
      const { deps } = await makeApplyHarness(db);
      const md = [
        '---', 'name: writer', 'description: note', 'allowedTools:', '  - browser_goto', '---', '',
        '# Writer', '', "api_key = 'abc123def456ghi'",
      ].join('\n');
      await expect(
        applyOrStageSkillEvolution(
          candidate({
            previousVariant: { skillMarkdown: md, scripts: {} },
            proposedVariant: { skillMarkdown: md, scripts: {} },
          }),
          { deps, selfTestRunner: okRunner() },
        ),
      ).rejects.toBeInstanceOf(SkillEvolutionGateError);
    });
  });

  it('enforces the allowedTools privilege rule and executionTier protection (P1-2)', () => {
    const base = [
      '---', 'name: writer', 'description: Writes a note', 'allowedTools:', '  - read_file', '---', '',
      '# Writer', '', 'body',
    ].join('\n');
    const removeTools = ['---', 'name: writer', 'description: Writes a note', '---', '', '# Writer', '', 'body'].join('\n');
    expect(validateStableSegmentsAndBudget(base, removeTools).some((f) => f.message.includes('allowedTools'))).toBe(true);
    const addTool = [
      '---', 'name: writer', 'description: Writes a note', 'allowedTools:', '  - read_file', '  - browser_goto', '---', '',
      '# Writer', '', 'body',
    ].join('\n');
    expect(validateStableSegmentsAndBudget(base, addTool).some((f) => f.message.includes('allowedTools'))).toBe(true);
    const appendRunSkill = [
      '---', 'name: writer', 'description: Writes a note', 'allowedTools:', '  - read_file', '  - run_skill_script', '---', '',
      '# Writer', '', 'body',
    ].join('\n');
    expect(validateStableSegmentsAndBudget(base, appendRunSkill, undefined, true)).toEqual([]);
    const tier = [
      '---', 'name: writer', 'description: Writes a note', 'executionTier: fast', 'allowedTools:', '  - read_file', '---', '',
      '# Writer', '', 'body',
    ].join('\n');
    expect(validateStableSegmentsAndBudget(base, tier).some((f) => f.message.includes('executionTier'))).toBe(true);
  });

  it('does not hard-fail a legacy over-32KiB body when the body is unchanged (P1-4)', () => {
    const bigBody = 'x'.repeat(SKILL_MARKDOWN_MAX_BYTES.hard + 100);
    const prev = [
      '---', 'name: writer', 'description: Writes a note', 'allowedTools:', '  - read_file', '---', '',
      '# Writer', '', bigBody,
    ].join('\n');
    const proposed = [
      '---', 'name: writer', 'description: Writes a note', 'allowedTools:', '  - read_file', '  - run_skill_script', '---', '',
      '# Writer', '', bigBody,
    ].join('\n');
    expect(validateStableSegmentsAndBudget(prev, proposed, undefined, true)).toEqual([]);
    const grown = `${prev}\n\nmore content`;
    expect(validateStableSegmentsAndBudget(prev, grown).some((f) => f.message.includes('硬上限'))).toBe(true);
  });
});


describe('Issue #109 review R2 P1-A stable-segment regressions', () => {
  const body = (...parts: string[]): string =>
    ['---', 'name: writer', 'description: Writes a note', '---', '', ...parts].join('\n');

  it('does not lock a whole skill that has a # Title and a marker inside a child section body (P1-A1)', () => {
    const doc = body(
      '# Writer',
      '',
      '指南总览。',
      '',
      '## 采集规则',
      '',
      '<!-- stable -->',
      '',
      '- 规则 A',
      '',
      '## 补充',
      '',
      '旧补充。',
      '',
    );
    const proposed = doc.replace('旧补充。', '新补充。');
    expect(validateStableSegmentsAndBudget(doc, proposed)).toEqual([]);
  });

  it('does not lock a whole skill that has a # Title and a marker above a child heading, and allows appending a new section (P1-A1)', () => {
    const doc = body(
      '# Writer',
      '',
      '指南总览。',
      '',
      '<!-- stable -->',
      '## 采集规则',
      '',
      '- 规则 A',
      '',
      '## 补充',
      '',
      '旧补充。',
      '',
    );
    const proposed = `${doc}\n\n## 末尾说明\n\n新增章节。`;
    expect(validateStableSegmentsAndBudget(doc, proposed)).toEqual([]);
  });

  it('does not lock the non-stable section that sits above a <!-- stable --> marker heading (P1-A2)', () => {
    const doc = body(
      '## 背景',
      '',
      '旧背景。',
      '',
      '<!-- stable -->',
      '## 采集规则',
      '',
      '- 规则 A',
      '',
    );
    const proposed = doc.replace('旧背景。', '新背景。');
    expect(validateStableSegmentsAndBudget(doc, proposed)).toEqual([]);
  });

  it('keeps duplicate-name non-stable + stable headings consistent (unchanged doc passes; editing the non-stable twin passes; editing the stable twin is still caught) (P1-A3)', () => {
    const doc = body(
      '## 说明',
      '',
      '第一条说明。',
      '',
      '<!-- stable -->',
      '## 说明',
      '',
      '第二条说明（稳定）。',
      '',
    );
    // A document must never report its own unchanged stable section as deleted.
    expect(validateStableSegmentsAndBudget(doc, doc)).toEqual([]);
    // Editing the FIRST (non-stable) 说明 must be allowed.
    expect(validateStableSegmentsAndBudget(doc, doc.replace('第一条说明。', '改后的第一条。'))).toEqual([]);
    // Editing the stable 说明 is still blocked.
    const tampered = doc.replace('第二条说明（稳定）。', '篡改。');
    expect(validateStableSegmentsAndBudget(doc, tampered).some((f) => f.message.includes('说明'))).toBe(true);
  });
});
