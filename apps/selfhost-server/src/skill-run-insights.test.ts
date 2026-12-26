import { afterEach, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import type {
  CanvasStreamEvent,
  GraphIR,
  PortSpec,
  SkillProcessSummary,
  SkillRunSignals,
  SkillSampleFailureCategory,
  SkillVariantOverride,
  SkillVariantPackage,
  StepNode,
} from '@secondloop/core';
import { computeSkillVersionId, skillVariantHash } from '@secondloop/core';
import { clearRunSecrets, registerRunSecret } from '@secondloop/adapters-selfhost';
import { createWorkbenchStore } from '@secondloop/db';
import {
  canvasEvents,
  runNodeVariantOverrides,
  runs,
  sandboxResults,
  skillRunInsights,
  skillVersionSamples,
  skillVersions,
} from '@secondloop/db/schema';
import { withDb, type TestDb } from '../../../packages/db/src/test-support.js';
import {
  buildSkillRunInsights,
  classifyFailure,
  isExternalNoiseText,
  loadVersionStats,
  recordSkillRunInsightsAtNodeEnd,
  resolveLatestVariantScriptCount,
  skillEvolveEventId,
  skillRunInsightsId,
  toSampleFailureCategory,
  upsertSkillRunInsights,
  type BuildSkillRunInsightsInput,
} from './skill-run-insights.js';

/**
 * Issue #42 WP4 "2A": the desensitised process-summary aggregation, its recorded signals,
 * and the idempotent persistence/trigger boundary. All fixtures are synthetic process
 * summaries + canvas events — no raw container log, artifact or binary is ever read.
 */

function baseInput(
  overrides: Partial<BuildSkillRunInsightsInput> = {},
): BuildSkillRunInsightsInput {
  return {
    runId: 'run-1',
    workspaceId: 'ws-1',
    nodeId: 'node-1',
    attempt: 1,
    skillId: 'xhs-note-writer',
    skillVersion: '1.0.0',
    variantId: 'node-1-variant',
    existingScriptCount: 0,
    nodeOutcome: { status: 'succeeded' },
    ...overrides,
  };
}

let nextSeq = 1;
function event(
  kind: CanvasStreamEvent['kind'],
  partial: Partial<CanvasStreamEvent> = {},
): CanvasStreamEvent {
  const seq = nextSeq++;
  return {
    runId: 'run-1',
    nodeId: 'node-1',
    attempt: 1,
    seq,
    ts: 1000 + seq,
    payload: {},
    kind,
    ...partial,
  };
}

function resetSeq(): void {
  nextSeq = 1;
}

const processSummary = (
  steps: SkillProcessSummary['steps'],
  extra: Partial<SkillProcessSummary> = {},
): SkillProcessSummary => ({ version: 1, steps, ...extra });

afterEach(() => {
  resetSeq();
  clearRunSecrets('run-scrub');
});

describe('buildSkillRunInsights: summary aggregation', () => {
  it('merges processSummary steps with checkpoint/hint events and maps a resumed stall', () => {
    const draft = buildSkillRunInsights(
      baseInput({
        processSummary: processSummary(
          [
            {
              kind: 'script',
              name: 'collect.py',
              ok: true,
              inputShape: '{url:string}',
              resultShape: '{items:number}',
            },
            { kind: 'tool', name: 'browser_navigate', ok: true },
          ],
          { retries: 2, outputStructure: { title: 'string', tags: 'string[]' } },
        ),
        events: [
          event('checkpoint_waiting', { payload: { checkpointKind: 'stalled' } }),
          event('checkpoint_resolved', {
            payload: { checkpointKind: 'stalled', decision: 'resumed' },
          }),
          event('steering_applied', { payload: {} }),
        ],
      }),
    );

    expect(draft.id).toBe(skillRunInsightsId('run-1', 'node-1', 1));
    expect(draft.outcome).toBe('stalled_resumed');
    expect(draft.summary.retries).toBe(2);
    expect(draft.summary.outputStructure).toEqual({ title: 'string', tags: 'string[]' });
    expect(draft.summary.steps.map((step) => step.name)).toEqual([
      'collect.py',
      'browser_navigate',
      'checkpoint:stalled',
      'checkpoint_resolved:stalled',
      'hint',
    ]);
    expect(draft.signals).toEqual({
      outcome: 'stalled_resumed',
      hasToolError: false,
      fatalToolError: false,
      recoverableProbeErrors: 0,
      hasScriptErrorOrTimeout: false,
      hadStall: true,
      hadTakeoverOrHint: true,
      aborted: false,
      externalNoise: false,
      repeatedMechanicalOps: false,
      existingScriptCount: 0,
      snapshotScriptCount: 0,
      unlockedByDefinitionChange: false,
    });
    expect(draft.triggerReason).toContain('stalled');
  });

  it('records a takeover as takeover_resumed and a script error from processSummary', () => {
    const draft = buildSkillRunInsights(
      baseInput({
        processSummary: processSummary([
          { kind: 'script', name: 'collect.py', ok: false, error: 'script exited 1' },
        ]),
        events: [
          event('checkpoint_waiting', { payload: { checkpointKind: 'operator_takeover' } }),
        ],
      }),
    );

    expect(draft.outcome).toBe('takeover_resumed');
    expect(draft.signals.hadStall).toBe(false);
    expect(draft.signals.hadTakeoverOrHint).toBe(true);
    expect(draft.signals.hasScriptErrorOrTimeout).toBe(true);
    expect(draft.signals.hasToolError).toBe(false);
    expect(draft.triggerReason).toContain('script_error');
    expect(draft.triggerReason).toContain('takeover_or_hint');
  });

  it('detects a tool error from canvas tool_end ok=false and keeps its scrubbed error', () => {
    const draft = buildSkillRunInsights(
      baseInput({
        nodeOutcome: { status: 'failed', error: 'step failed' },
        events: [
          event('tool_end', {
            payload: {
              toolName: 'browser_navigate',
              ok: false,
              error: 'element not found',
            },
          }),
          event('tool_end', {
            payload: { toolName: 'browser_click', ok: true },
          }),
        ],
      }),
    );

    expect(draft.outcome).toBe('failed');
    expect(draft.signals.hasToolError).toBe(true);
    expect(draft.signals.hasScriptErrorOrTimeout).toBe(false);
    const failedTool = draft.summary.steps.find((step) => step.name === 'browser_navigate');
    expect(failedTool).toMatchObject({ kind: 'tool', ok: false, error: 'element not found' });
    expect(draft.triggerReason).toContain('tool_error');
  });

  it('falls back to canvas tool_end steps when the container emitted no process summary', () => {
    const draft = buildSkillRunInsights(
      baseInput({
        processSummary: null,
        events: [
          event('tool_end', { payload: { toolName: 'browser_navigate', ok: true } }),
          event('tool_end', {
            payload: { toolName: 'browser_extract', ok: false, error: 'parse failed' },
          }),
        ],
      }),
    );

    expect(draft.summary.steps.map((step) => step.name)).toEqual([
      'browser_navigate',
      'browser_extract',
    ]);
    expect(draft.signals.hasToolError).toBe(true);
    expect(draft.signals.hasScriptErrorOrTimeout).toBe(false);
  });

  it('records aborted attempts as aborted without requesting evolution', () => {
    const draft = buildSkillRunInsights(
      baseInput({
        nodeOutcome: { status: 'aborted', error: 'operator aborted' },
        events: [event('node_aborted', { payload: { reason: 'operator_aborted' } })],
      }),
    );

    expect(draft.outcome).toBe('aborted');
    expect(draft.signals.aborted).toBe(true);
    expect(draft.triggerReason).toBeNull();
    const terminal = draft.summary.steps.find((step) => step.name === 'node_aborted');
    expect(terminal).toMatchObject({ kind: 'assistant', ok: false, error: 'operator aborted' });
  });

  it('maps a timed_out sandbox result / timeout error to timed_out and requests evolution', () => {
    const draft = buildSkillRunInsights(
      baseInput({
        nodeOutcome: { status: 'failed', error: 'sandbox reported timed_out' },
        sandboxStatus: 'timed_out',
        sandboxError: 'script timed out after 30s',
      }),
    );

    expect(draft.outcome).toBe('timed_out');
    expect(draft.signals.aborted).toBe(false);
    expect(draft.signals.externalNoise).toBe(false);
    expect(draft.triggerReason).toContain('timed_out');
    expect(draft.summary.steps.at(-1)?.name).toBe('node_timeout');
  });
});

describe('external noise heuristic', () => {
  const noise = [
    'HTTP 503 Service Unavailable',
    'fetch failed: ECONNRESET',
    'net::ERR_INTERNET_DISCONNECTED',
    '网络异常，请稍后重试',
    '429 Too Many Requests',
    '需要登录后才能继续操作',
    'captcha required to continue',
    '共享参数「手机号」待填写',
    'missing shared parameter: style',
  ];
  const nonSkillInfra = [
    '401 Incorrect API key provided: sk-test',
    'invalid api key',
    'model gpt-4o not found',
    'The model `deepseek-chat` does not exist',
    'invalid model: turbo-v9',
    'maximum context length is 8192 tokens',
    'context_length_exceeded',
    '上下文超长，请缩减输入',
    'model_unavailable_at_runtime: 所选模型当前不可用',
    '模型服务不可用',
    '模型接口限流',
    '模型调用鉴权失败',
    'model provider unavailable',
    'container out of memory (OOM)',
    'JavaScript heap out of memory',
    'container killed by SIGKILL',
    'container exited with code 137',
    'No such image: sandbox:dev',
    'failed to start container: daemon error',
    'container produced no result JSON',
    'Target crashed',
    'Page crashed',
    'browser has been closed',
    'Target page, context or browser has been closed',
    'browser has disconnected',
    'Session closed',
  ];
  const internal = [
    'TypeError: Cannot read properties of undefined',
    'script exited with code 1',
    'assertion failed: expected 2 got 3',
    "CSV parse error at row 12: missing column 'link'",
    'Error: expected array but got object',
    'scroll action failed: selector not found',
    // Near-misses that look like infra words but are real skill/script validation failures.
    'Error: invalid model output: missing field link',
    '模型输出中的字段 link 不存在',
    'Error: failed to create image thumbnail: bad dimensions',
    'Error: input too long for the table cell',
    // Chinese model/sandbox wording that is still a real skill/script validation error.
    '模型返回内容解析失败',
    '模型返回数据格式错误',
    '模型返回的字段不存在',
    '模型返回结果校验失败',
    '沙箱输出字段不存在',
    '沙箱字段格式解析错误',
    'model field is invalid',
    'sandbox output field is invalid',
  ];

  it('classifies network/5xx/login/captcha/missing-param failures as external noise', () => {
    for (const text of noise) expect(isExternalNoiseText(text), text).toBe(true);
  });

  it.each(nonSkillInfra)('classifies non-skill infrastructure failure %j', (text) => {
    expect(isExternalNoiseText(text)).toBe(true);
  });

  it('still recognizes model-provider timeout wording', () => {
    expect(isExternalNoiseText('模型调用超时')).toBe(true);
  });

  it('leaves internal skill/script bugs as internal errors', () => {
    for (const text of internal) expect(isExternalNoiseText(text), text).toBe(false);
  });

  it('does not mark near-miss skill errors as non-skill infra or suppress evolution', () => {
    const falsePositives = [
      'Error: invalid model output: missing field link',
      '模型输出中的字段 link 不存在',
      'Error: failed to create image thumbnail: bad dimensions',
      'Error: input too long for the table cell',
      '模型返回内容解析失败',
      '模型返回数据格式错误',
      '模型返回的字段不存在',
      '模型返回结果校验失败',
      '沙箱输出字段不存在',
      '沙箱字段格式解析错误',
      'model field is invalid',
      'sandbox output field is invalid',
    ];
    for (const text of falsePositives) {
      const draft = buildSkillRunInsights(
        baseInput({ nodeOutcome: { status: 'failed', error: text } }),
      );
      expect(draft.signals.nonSkillFailure, text).toBeUndefined();
      expect(draft.signals.externalNoise, text).toBe(false);
      expect(draft.triggerReason, text).not.toBeNull();
    }
  });

  it('never triggers evolution for a non-skill infrastructure failure (even failed outcome)', () => {
    for (const text of nonSkillInfra) {
      const draft = buildSkillRunInsights(
        baseInput({ nodeOutcome: { status: 'failed', error: text } }),
      );
      expect(draft.outcome, text).toBe('failed');
      expect(draft.signals.externalNoise, text).toBe(true);
      expect(draft.signals.nonSkillFailure, text).toBe(true);
      expect(draft.triggerReason, text).toBeNull();
    }

    const crashedTool = buildSkillRunInsights(
      baseInput({
        nodeOutcome: { status: 'failed', error: 'Target crashed' },
        events: [
          event('tool_end', {
            payload: { toolName: 'browser_click', ok: false, error: 'Target crashed' },
          }),
        ],
      }),
    );
    expect(crashedTool.signals.hasToolError).toBe(true);
    expect(crashedTool.signals.nonSkillFailure).toBe(true);
    expect(crashedTool.triggerReason).toBeNull();
  });

  it('returns null trigger for pure external noise and evolves when a tool error is present', () => {
    const pureNoise = buildSkillRunInsights(
      baseInput({
        nodeOutcome: { status: 'failed', error: 'HTTP 503 Service Unavailable' },
      }),
    );
    expect(pureNoise.signals.externalNoise).toBe(true);
    expect(pureNoise.signals.hasToolError).toBe(false);
    expect(pureNoise.triggerReason).toBeNull();

    const noisePlusToolError = buildSkillRunInsights(
      baseInput({
        nodeOutcome: { status: 'failed', error: 'HTTP 503 Service Unavailable' },
        events: [
          event('tool_end', {
            payload: { toolName: 'http_request', ok: false, error: 'HTTP 503' },
          }),
        ],
      }),
    );
    expect(noisePlusToolError.signals.externalNoise).toBe(true);
    expect(noisePlusToolError.signals.hasToolError).toBe(true);
    expect(noisePlusToolError.triggerReason).toContain('tool_error');
  });
});

describe('repeated mechanical ops heuristic (Case B)', () => {
  it('trusts the processSummary repeatedMechanicalOpsHint', () => {
    const draft = buildSkillRunInsights(
      baseInput({
        processSummary: processSummary([{ kind: 'tool', name: 'sheet_edit', ok: true }], {
          repeatedMechanicalOpsHint: true,
        }),
      }),
    );
    expect(draft.signals.repeatedMechanicalOps).toBe(true);
    expect(draft.summary.repeatedMechanicalOpsHint).toBe(true);
    expect(draft.triggerReason).toBe('repeated_mechanical_ops');
  });

  it('detects repeated identical tool work when no script exists yet', () => {
    const draft = buildSkillRunInsights(
      baseInput({
        processSummary: processSummary([
          { kind: 'tool', name: 'convert_units', ok: true, inputShape: '{v:number}', resultShape: '{v:number}' },
          { kind: 'tool', name: 'convert_units', ok: true, inputShape: '{v:number}', resultShape: '{v:number}' },
          { kind: 'tool', name: 'convert_units', ok: true, inputShape: '{v:number}', resultShape: '{v:number}' },
        ]),
      }),
    );
    expect(draft.signals.repeatedMechanicalOps).toBe(true);
    expect(draft.triggerReason).toBe('repeated_mechanical_ops');
  });

  it('never triggers Case B once the variant already has a script', () => {
    const draft = buildSkillRunInsights(
      baseInput({
        existingScriptCount: 1,
        processSummary: processSummary([
          { kind: 'script', name: 'collect.py', ok: true },
          { kind: 'tool', name: 'convert_units', ok: true, inputShape: '{v:number}', resultShape: '{v:number}' },
          { kind: 'tool', name: 'convert_units', ok: true, inputShape: '{v:number}', resultShape: '{v:number}' },
          { kind: 'tool', name: 'convert_units', ok: true, inputShape: '{v:number}', resultShape: '{v:number}' },
        ]),
      }),
    );
    expect(draft.signals.existingScriptCount).toBe(1);
    expect(draft.signals.repeatedMechanicalOps).toBe(false);
    expect(draft.triggerReason).toBeNull();
  });

  it('still refuses Case B for a hinted mechanical run when scripts already exist', () => {
    const draft = buildSkillRunInsights(
      baseInput({
        existingScriptCount: 2,
        processSummary: processSummary([{ kind: 'script', name: 'collect.py', ok: true }], {
          repeatedMechanicalOpsHint: true,
        }),
      }),
    );
    expect(draft.signals.repeatedMechanicalOps).toBe(true);
    expect(draft.outcome).toBe('succeeded');
    expect(draft.triggerReason).toBeNull();
  });
});

describe('write-boundary scrubbing', () => {
  it('scrubs registered secrets and credential patterns in summary steps and outputStructure', () => {
    const runId = 'run-scrub';
    const secret = 's3cr3t-value-42';
    const apiKey = 'sk-abcdefghijklmnopqrstuvwxyz';
    registerRunSecret(runId, secret);

    const draft = buildSkillRunInsights(
      baseInput({
        runId,
        nodeOutcome: { status: 'failed', error: `boom ${secret}` },
        processSummary: processSummary(
          [
            {
              kind: 'tool',
              name: `tool_${secret}`,
              ok: false,
              error: `failed token ${secret} api_key=${apiKey}`,
              inputShape: '{token:string}',
              resultShape: '{token:string}',
            },
          ],
          {
            outputStructure: {
              auth: `Bearer ${secret}`,
              nested: [secret, { leaked: secret }],
            },
          },
        ),
      }),
    );

    const serialized = JSON.stringify(draft);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain(apiKey);
    expect(serialized).toContain('***');
    // Shape strings are structural (keys/types), not credential assignments: keep intact.
    const scrubbedTool = draft.summary.steps.find((step) => step.kind === 'tool');
    expect(scrubbedTool?.inputShape).toBe('{token:string}');
    expect(scrubbedTool?.resultShape).toBe('{token:string}');
    // Only compact structural fields are stored: no raw log / binary payload fields exist.
    for (const step of draft.summary.steps) {
      expect(Object.keys(step).every((key) =>
        ['kind', 'name', 'ok', 'error', 'inputShape', 'resultShape'].includes(key),
      )).toBe(true);
    }
    expect('logs' in draft.summary).toBe(false);
  });
});

describe('insights persistence and node-end collection', () => {
  it('upserts idempotently on (runId,nodeId,attempt) and keeps one row per attempt', async () => {
    await withDb(async (db) => {
      const draft = buildSkillRunInsights(
        baseInput({
          runId: 'run-db-1',
          nodeId: 'node-db-1',
          nodeOutcome: { status: 'failed', error: 'boom' },
          processSummary: processSummary([
            { kind: 'script', name: 'collect.py', ok: false, error: 'exit 1' },
          ]),
        }),
      );
      await upsertSkillRunInsights(db, draft);
      await upsertSkillRunInsights(db, {
        ...draft,
        outcome: 'succeeded',
        triggerReason: null,
        signals: {
          ...draft.signals,
          outcome: 'succeeded',
          hasScriptErrorOrTimeout: false,
        },
      });

      const rows = await db
        .select()
        .from(skillRunInsights)
        .where(eq(skillRunInsights.runId, 'run-db-1'));
      expect(rows).toHaveLength(1);
      expect(rows[0]!.id).toBe(draft.id);
      expect(rows[0]!.outcome).toBe('succeeded');
      expect(rows[0]!.triggerReason).toBeNull();
      expect(rows[0]!.summary).toEqual(draft.summary);
      expect(rows[0]!.signals.hasScriptErrorOrTimeout).toBe(false);
      expect(rows[0]!.createdAt).toBeInstanceOf(Date);
    });
  });

  it('loads sandbox_results.process_summary + canvas_events and persists one insights row', async () => {
    await withDb(async (db) => {
      await db.insert(sandboxResults).values({
        runId: 'run-db-2',
        nodeId: 'node-db-2',
        attempt: 1,
        idempotencyKey: 'idem-1',
        status: 'failed',
        error: 'node failed',
        processSummary: processSummary(
          [{ kind: 'script', name: 'collect.py', ok: true }],
          { retries: 1, repeatedMechanicalOpsHint: false },
        ),
      });
      await db.insert(canvasEvents).values([
        {
          runId: 'run-db-2',
          seq: 1,
          nodeId: 'node-db-2',
          attempt: 1,
          ts: 1000,
          kind: 'tool_end',
          payload: {
            toolName: 'browser_navigate',
            ok: false,
            error: 'HTTP 503 Service Unavailable',
          },
        },
        {
          runId: 'run-db-2',
          seq: 2,
          nodeId: 'node-db-2',
          attempt: 1,
          ts: 1001,
          kind: 'checkpoint_waiting',
          payload: { checkpointKind: 'stalled' },
        },
      ]);

      const input = {
        runId: 'run-db-2',
        workspaceId: 'ws-1',
        nodeId: 'node-db-2',
        attempt: 1,
        skillId: 'skill-a',
        skillVersion: '2.0.0',
        variantId: 'v1',
        existingScriptCount: 1,
        nodeOutcome: { status: 'failed' as const, error: 'node failed' },
      };
      const first = await recordSkillRunInsightsAtNodeEnd(db, input);
      const second = await recordSkillRunInsightsAtNodeEnd(db, input);
      expect(first).not.toBeNull();
      expect(second).not.toBeNull();

      const rows = await db
        .select()
        .from(skillRunInsights)
        .where(eq(skillRunInsights.runId, 'run-db-2'));
      expect(rows).toHaveLength(1);
      const row = rows[0]!;
      expect(row.outcome).toBe('failed');
      expect(row.triggerReason).toContain('tool_error');
      expect(row.summary.retries).toBe(1);
      expect(row.summary.steps.map((step) => step.name)).toEqual([
        'collect.py',
        'browser_navigate',
        'checkpoint:stalled',
        'node_failed',
      ]);
      expect(row.signals.hadStall).toBe(true);
      expect(row.signals.hasToolError).toBe(true);
      expect(row.signals.externalNoise).toBe(true);
    });
  });
});


describe('fatalToolError and recoverable probe errors (Issue #68)', () => {
  it('does not treat a self-healed succeeded-run ENOENT probe as fatal', () => {
    const events: CanvasStreamEvent[] = [];
    for (let index = 0; index < 4; index += 1) {
      events.push(
        event('tool_end', {
          payload: { toolName: 'read_file', ok: false, error: 'ENOENT: outputs/cards.json' },
        }),
      );
    }
    events.push(event('tool_end', { payload: { toolName: 'write_file', ok: true } }));

    const draft = buildSkillRunInsights(
      baseInput({ existingScriptCount: 1, nodeOutcome: { status: 'succeeded' }, events }),
    );
    expect(draft.outcome).toBe('succeeded');
    expect(draft.signals.hasToolError).toBe(true);
    expect(draft.signals.fatalToolError).toBe(false);
    expect(draft.signals.recoverableProbeErrors).toBe(4);
    expect(draft.triggerReason).toBeNull();
  });

  it('treats an unhealed tool error, failed outcome or script error as fatal', () => {
    const unhealed = buildSkillRunInsights(
      baseInput({
        nodeOutcome: { status: 'succeeded' },
        events: [
          event('tool_end', {
            payload: { toolName: 'read_file', ok: false, error: 'ENOENT: missing' },
          }),
        ],
      }),
    );
    expect(unhealed.signals.hasToolError).toBe(true);
    expect(unhealed.signals.fatalToolError).toBe(true);
    expect(unhealed.signals.recoverableProbeErrors).toBe(0);
    expect(unhealed.triggerReason).toContain('tool_error');

    const failedOutcome = buildSkillRunInsights(
      baseInput({
        nodeOutcome: { status: 'failed', error: 'node failed' },
        events: [
          event('tool_end', {
            payload: { toolName: 'read_file', ok: false, error: 'ENOENT: missing' },
          }),
          event('tool_end', { payload: { toolName: 'write_file', ok: true } }),
        ],
      }),
    );
    expect(failedOutcome.signals.fatalToolError).toBe(true);
    expect(failedOutcome.triggerReason).toContain('tool_error');

    const scriptError = buildSkillRunInsights(
      baseInput({
        nodeOutcome: { status: 'succeeded' },
        events: [
          event('tool_end', {
            payload: { toolName: 'run_skill_script', ok: false, error: 'script exited 1' },
          }),
          event('tool_end', { payload: { toolName: 'write_file', ok: true } }),
        ],
      }),
    );
    expect(scriptError.signals.fatalToolError).toBe(true);
  });

  it('unlocks Case B once when the step definition changed', () => {
    const summary = processSummary([], { repeatedMechanicalOpsHint: true });
    const unlocked = buildSkillRunInsights(
      baseInput({
        existingScriptCount: 2,
        snapshotScriptCount: 0,
        unlockedByDefinitionChange: true,
        nodeOutcome: { status: 'succeeded' },
        processSummary: summary,
      }),
    );
    expect(unlocked.signals.unlockedByDefinitionChange).toBe(true);
    expect(unlocked.signals.snapshotScriptCount).toBe(0);
    expect(unlocked.triggerReason).toBe('repeated_mechanical_ops');

    const locked = buildSkillRunInsights(
      baseInput({
        existingScriptCount: 2,
        nodeOutcome: { status: 'succeeded' },
        processSummary: summary,
      }),
    );
    expect(locked.triggerReason).toBeNull();
  });

  it('still triggers after a step-definition unlock when the old script actually ran', () => {
    // The mechanical-repeat heuristic deliberately returns false as soon as a script step is
    // present (the variant already has the script this run used), so the unlock must not
    // depend on it (Issue #68 P1-1, tester probe C2-b).
    const summary = processSummary([
      { kind: 'script', name: 'collect.py', ok: true },
      { kind: 'tool', name: 'browser_navigate', ok: true },
    ]);
    const unlocked = buildSkillRunInsights(
      baseInput({
        existingScriptCount: 1,
        snapshotScriptCount: 1,
        unlockedByDefinitionChange: true,
        nodeOutcome: { status: 'succeeded' },
        processSummary: summary,
      }),
    );
    expect(unlocked.signals.repeatedMechanicalOps).toBe(false);
    expect(unlocked.signals.unlockedByDefinitionChange).toBe(true);
    expect(unlocked.triggerReason).toBe('definition_changed');
  });
});

describe('resolveLatestVariantScriptCount (Issue #68 draft count)', () => {
  const PORT = (slot: string): PortSpec => ({
    slot,
    label: slot,
    required: true,
    dataType: { media: 'markdown', cardinality: 'single' },
  });
  const variant = (scripts: Record<string, string>) => ({
    baseSkillId: 'writer',
    baseSkillVersion: '1.0.0',
    variantId: 's-1-variant',
    skillMarkdown: '# Writer',
    scripts,
    inputs: [PORT('topic')],
    outputs: [PORT('result')],
  });
  const step = (): StepNode => ({
    id: 's-1',
    nodeType: 'step',
    label: 'Write',
    kind: 'skill',
    executionTier: 'agentic',
    skillRef: { skillId: 'writer', skillVersion: '1.0.0', variant: variant({ 'a.mjs': 'a', 'b.mjs': 'b' }) },
    inputs: [PORT('topic')],
    outputs: [PORT('result')],
    config: {},
  });
  const graph: GraphIR = {
    graphId: 'g-1',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [step()],
    edges: [],
  };

  it('uses the latest draft count, prefers a landed override, and falls back to the snapshot', async () => {
    await withDb(async (db) => {
      const workbench = createWorkbenchStore(db);
      await workbench.save({
        workspaceId: 'ws-1',
        graphId: 'g-1',
        graph,
        blackboard: { version: 1, contentHash: 'h', entries: {}, assetUris: {} },
        positions: {},
        pushUndo: false,
      });
      const snapshot = variant({});
      const draftCount = await resolveLatestVariantScriptCount(
        { db, workbench },
        { workspaceId: 'ws-1', graphId: 'g-1', nodeId: 's-1', snapshotVariant: snapshot },
      );
      expect(draftCount).toEqual({ existingScriptCount: 2, snapshotScriptCount: 0 });

      await db.insert(runNodeVariantOverrides).values({
        runId: 'run-override',
        nodeId: 's-1',
        workspaceId: 'ws-1',
        graphId: 'g-1',
        variantHash: 'hash',
        variant: variant({ 'a.mjs': 'a', 'b.mjs': 'b', 'c.mjs': 'c' }),
        appliedRevision: 1,
        appliedAt: new Date(),
      });
      const overrideCount = await resolveLatestVariantScriptCount(
        { db, workbench },
        { workspaceId: 'ws-1', graphId: 'g-1', nodeId: 's-1', snapshotVariant: snapshot },
      );
      expect(overrideCount).toEqual({ existingScriptCount: 3, snapshotScriptCount: 0 });

      const missingNode = await resolveLatestVariantScriptCount(
        { db, workbench },
        {
          workspaceId: 'ws-1',
          graphId: 'g-1',
          nodeId: 'missing',
          snapshotVariant: variant({ 'only.mjs': 'x' }),
        },
      );
      expect(missingNode).toEqual({ existingScriptCount: 1, snapshotScriptCount: 1 });
    });
  });
});

describe('evolution event id', () => {
  it('is deterministic per (runId,nodeId,attempt)', () => {
    expect(skillEvolveEventId('run-1', 'node-1', 1)).toBe('skill-evolve:run-1:node-1:1');
    expect(skillEvolveEventId('run-1', 'node-1', 2)).toBe('skill-evolve:run-1:node-1:2');
  });
});

describe('resolveLatestVariantScriptCount outdated override (F1c P1-2)', () => {
  const PORT = (slot: string): PortSpec => ({
    slot,
    label: slot,
    required: true,
    dataType: { media: 'markdown', cardinality: 'single' },
  });
  const variant = (scripts: Record<string, string>) => ({
    baseSkillId: 'writer',
    baseSkillVersion: '1.0.0',
    variantId: 's-1-variant',
    skillMarkdown: '# Writer',
    scripts,
    inputs: [PORT('topic')],
    outputs: [PORT('result')],
  });
  const graphWithScripts = (scripts: Record<string, string> | null): GraphIR => {
    const step: StepNode = {
      id: 's-1',
      nodeType: 'step',
      label: 'Write',
      kind: 'skill',
      executionTier: 'agentic',
      skillRef: {
        skillId: 'writer',
        skillVersion: '1.0.0',
        ...(scripts === null ? {} : { variant: variant(scripts) }),
      },
      inputs: [PORT('topic')],
      outputs: [PORT('result')],
      config: {},
    };
    return { graphId: 'g-1', version: 1, blackboardSchemaVersion: 1, nodes: [step], edges: [] };
  };
  const blackboard = { version: 1, contentHash: 'h', entries: {}, assetUris: {} } as const;

  it('ignores an override whose appliedRevision is behind the draft revision', async () => {
    await withDb(async (db) => {
      const workbench = createWorkbenchStore(db);
      await workbench.save({
        workspaceId: 'ws-1',
        graphId: 'g-1',
        graph: graphWithScripts({ 'a.mjs': 'a', 'b.mjs': 'b' }),
        blackboard,
        positions: {},
        pushUndo: false,
      });
      await db.insert(runNodeVariantOverrides).values({
        runId: 'run-override',
        nodeId: 's-1',
        workspaceId: 'ws-1',
        graphId: 'g-1',
        variantHash: 'hash',
        variant: variant({ 'a.mjs': 'a', 'b.mjs': 'b', 'c.mjs': 'c' }),
        appliedRevision: 1,
        appliedAt: new Date(),
      });
      // Apply→restore: the draft moves to revision 2 with zero scripts, while the historical
      // override row still claims appliedRevision 1 with three.
      const saved = await workbench.save({
        workspaceId: 'ws-1',
        graphId: 'g-1',
        graph: graphWithScripts({}),
        blackboard,
        positions: {},
        baseRevision: 1,
        pushUndo: true,
        undoLabel: 'restore',
      });
      expect(saved.ok).toBe(true);
      const restored = await resolveLatestVariantScriptCount(
        { db, workbench },
        { workspaceId: 'ws-1', graphId: 'g-1', nodeId: 's-1', snapshotVariant: variant({}) },
      );
      expect(restored).toEqual({ existingScriptCount: 0, snapshotScriptCount: 0 });

      // Manual script deletion keeps the override stale and reports 0 too.
      const current = await workbench.load('ws-1', 'g-1');
      const deleted = await workbench.save({
        workspaceId: 'ws-1',
        graphId: 'g-1',
        graph: graphWithScripts({}),
        blackboard,
        positions: {},
        baseRevision: current?.revision ?? 2,
        pushUndo: true,
        undoLabel: 'delete scripts',
      });
      expect(deleted.ok).toBe(true);
      const afterDelete = await resolveLatestVariantScriptCount(
        { db, workbench },
        {
          workspaceId: 'ws-1',
          graphId: 'g-1',
          nodeId: 's-1',
          snapshotVariant: variant({ 'only.mjs': 'x' }),
        },
      );
      expect(afterDelete).toEqual({ existingScriptCount: 0, snapshotScriptCount: 1 });
    });
  });

  it('returns 0 instead of the snapshot when the draft node has no variant', async () => {
    await withDb(async (db) => {
      const workbench = createWorkbenchStore(db);
      await workbench.save({
        workspaceId: 'ws-1',
        graphId: 'g-1',
        graph: graphWithScripts(null),
        blackboard,
        positions: {},
        pushUndo: false,
      });
      const counts = await resolveLatestVariantScriptCount(
        { db, workbench },
        {
          workspaceId: 'ws-1',
          graphId: 'g-1',
          nodeId: 's-1',
          snapshotVariant: variant({ 'only.mjs': 'x' }),
        },
      );
      expect(counts).toEqual({ existingScriptCount: 0, snapshotScriptCount: 1 });
    });
  });
});

describe('Issue #108 L0: failure classification, long-term samples and rolling stats', () => {
  const PORT = (slot: string): PortSpec => ({
    slot,
    label: slot,
    required: true,
    dataType: { media: 'markdown', cardinality: 'single' },
  });

  const packageFor = (tag: string): SkillVariantPackage => ({
    skillMarkdown: `# Writer ${tag}`,
    scripts: { 'collect.mjs': `console.log('${tag}');` },
  });

  function snapshotGraph(
    graphId: string,
    nodeId: string,
    pkg: SkillVariantPackage,
  ): GraphIR {
    const step: StepNode = {
      id: nodeId,
      nodeType: 'step',
      label: 'Write',
      kind: 'skill',
      executionTier: 'agentic',
      skillRef: {
        skillId: 'writer',
        skillVersion: '1.0.0',
        variant: {
          baseSkillId: 'writer',
          baseSkillVersion: '1.0.0',
          variantId: `${nodeId}-variant`,
          skillMarkdown: pkg.skillMarkdown,
          scripts: { ...pkg.scripts },
          inputs: [PORT('topic')],
          outputs: [PORT('result')],
        },
      },
      inputs: [PORT('topic')],
      outputs: [PORT('result')],
      config: {},
    };
    return {
      graphId,
      version: 1,
      blackboardSchemaVersion: 1,
      nodes: [step],
      edges: [],
    };
  }

  async function ensureVersionTables(db: TestDb): Promise<void> {
    const statements = [
      `CREATE TABLE IF NOT EXISTS "runs" (
        "id" text PRIMARY KEY NOT NULL, "workspace_id" text NOT NULL, "graph_id" text NOT NULL,
        "graph_version" integer NOT NULL, "graph_snapshot" jsonb NOT NULL,
        "blackboard_snapshot" jsonb NOT NULL, "start_node_ids" jsonb, "base_run_id" text,
        "trial_scope" jsonb, "retry_item_keys" jsonb, "frozen_lists" jsonb,
        "model_snapshot" jsonb, "mcp_snapshot" jsonb, "status" text NOT NULL,
        "favorite" boolean DEFAULT false NOT NULL, "locked_at" timestamp with time zone,
        "created_at" timestamp with time zone DEFAULT now() NOT NULL,
        "updated_at" timestamp with time zone DEFAULT now() NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS "skill_versions" (
        "id" text PRIMARY KEY NOT NULL, "workspace_id" text NOT NULL, "graph_id" text NOT NULL,
        "node_id" text NOT NULL, "content_hash" text NOT NULL, "parent_version_id" text,
        "status" text DEFAULT 'candidate' NOT NULL, "origin" text DEFAULT 'auto_evolution' NOT NULL,
        "skill_id" text, "base_skill_version" text,
        "variant" jsonb, "summary" text, "source_proposal_id" text,
        "created_at" timestamp with time zone DEFAULT now() NOT NULL,
        "activated_at" timestamp with time zone, "retired_at" timestamp with time zone
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS "skill_versions_content_idx" ON "skill_versions" USING btree ("graph_id","node_id","content_hash")`,
      `CREATE TABLE IF NOT EXISTS "skill_version_samples" (
        "id" text PRIMARY KEY NOT NULL, "workspace_id" text NOT NULL, "graph_id" text NOT NULL,
        "node_id" text NOT NULL, "content_hash" text, "version_id" text, "run_id" text NOT NULL,
        "item_key" text DEFAULT '' NOT NULL, "attempt" integer NOT NULL,
        "skill_id" text NOT NULL, "skill_version" text NOT NULL, "outcome" text NOT NULL,
        "failure_category" text, "duration_ms" integer, "prompt_tokens" integer,
        "completion_tokens" integer, "sandbox_seconds" double precision,
        "model_calls" integer, "step_count" integer, "retries" integer, "signals" jsonb,
        "created_at" timestamp with time zone DEFAULT now() NOT NULL
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS "skill_version_samples_attempt_idx" ON "skill_version_samples" USING btree ("run_id","node_id","item_key","attempt")`,
    ];
    for (const statement of statements) {
      await db.execute(sql.raw(statement));
    }
  }

  function signalled(overrides: Partial<SkillRunSignals> = {}): SkillRunSignals {
    return {
      outcome: 'succeeded',
      hasToolError: false,
      hasScriptErrorOrTimeout: false,
      hadStall: false,
      hadTakeoverOrHint: false,
      aborted: false,
      externalNoise: false,
      repeatedMechanicalOps: false,
      existingScriptCount: 0,
      ...overrides,
    };
  }

  it('classifies failures into the T0 long-term taxonomy', () => {
    expect(classifyFailure(signalled(), 'succeeded')).toBe('none');
    expect(classifyFailure(signalled({ aborted: true }), 'aborted')).toBe('aborted');
    expect(classifyFailure(signalled({ nonSkillFailure: true }), 'failed')).toBe(
      'non_skill_failure',
    );
    expect(classifyFailure(signalled({ externalNoise: true }), 'failed')).toBe('external_noise');
    expect(classifyFailure(signalled({ fatalToolError: true }), 'failed')).toBe('skill_internal');
    expect(classifyFailure(signalled({ hasScriptErrorOrTimeout: true }), 'failed')).toBe(
      'skill_internal',
    );
    expect(
      classifyFailure(signalled({ outcome: 'stalled_resumed', hadStall: true }), 'stalled_resumed'),
    ).toBe('skill_internal');
  });

  it('maps the gate taxonomy onto the frozen T0 failure_category closed set', () => {
    expect(toSampleFailureCategory(signalled(), 'succeeded')).toBeNull();
    expect(toSampleFailureCategory(signalled({ externalNoise: true }), 'failed')).toBe(
      'upstream_noise',
    );
    expect(toSampleFailureCategory(signalled({ nonSkillFailure: true }), 'failed')).toBe('infra');
    expect(toSampleFailureCategory(signalled({ aborted: true }), 'aborted')).toBe('aborted');
    expect(
      toSampleFailureCategory(signalled({ hasScriptErrorOrTimeout: true }), 'failed'),
    ).toBe('script_error');
    expect(toSampleFailureCategory(signalled(), 'timed_out')).toBe('timeout');
    expect(
      toSampleFailureCategory(signalled({ hadStall: true }), 'stalled_resumed'),
    ).toBe('stalled');
    expect(
      toSampleFailureCategory(signalled({ hadTakeoverOrHint: true }), 'takeover_resumed'),
    ).toBe('takeover');
    expect(toSampleFailureCategory(signalled({ fatalToolError: true }), 'failed')).toBe(
      'tool_error',
    );
    expect(toSampleFailureCategory(signalled(), 'failed')).toBe('other');
  });

  it('collects full usage, registers the immutable version once and folds missing usage', async () => {
    await withDb(async (db) => {
      await ensureVersionTables(db);
      const graphId = 'g-l0';
      const nodeId = 's-l0';
      const v1 = packageFor('v1');
      const v1Variant: SkillVariantOverride = {
        baseSkillId: 'writer',
        baseSkillVersion: '1.0.0',
        variantId: `${nodeId}-variant`,
        skillMarkdown: v1.skillMarkdown,
        scripts: v1.scripts,
        inputs: [PORT('topic')],
        outputs: [PORT('result')],
      };
      const v1Hash = skillVariantHash(v1Variant);
      const v1VersionId = computeSkillVersionId(graphId, nodeId, v1Hash);
      const graph = snapshotGraph(graphId, nodeId, v1);
      await db.insert(runs).values({
        id: 'run-l0-1',
        workspaceId: 'ws-1',
        graphId,
        graphVersion: 1,
        graphSnapshot: graph,
        blackboardSnapshot: { version: 1, contentHash: 'h', entries: {}, assetUris: {} },
        status: 'succeeded',
      });
      await db.insert(sandboxResults).values({
        runId: 'run-l0-1',
        nodeId,
        attempt: 1,
        idempotencyKey: 'idem-l0-1',
        status: 'succeeded',
        usage: {
          durationMs: 1200,
          promptTokens: 100,
          completionTokens: 20,
          sandboxSeconds: 1.5,
          modelCalls: 2,
        },
        processSummary: processSummary(
          [
            { kind: 'script', name: 'collect.mjs', ok: true },
            { kind: 'tool', name: 'browser_navigate', ok: true },
            { kind: 'assistant', name: 'summary', ok: true },
          ],
          { retries: 1 },
        ),
      });

      const input = {
        runId: 'run-l0-1',
        workspaceId: 'ws-1',
        nodeId,
        attempt: 1,
        skillId: 'writer',
        skillVersion: '1.0.0',
        variantId: `${nodeId}-variant`,
        existingScriptCount: 1,
        nodeOutcome: { status: 'succeeded' as const },
      };
      const first = await recordSkillRunInsightsAtNodeEnd(db, input);
      const replay = await recordSkillRunInsightsAtNodeEnd(db, input);
      expect(first?.graphId).toBe(graphId);
      expect(first?.contentHash).toBe(v1Hash);
      expect(first?.versionId).toBe(v1VersionId);
      expect(replay?.versionId).toBe(v1VersionId);

      const samples = await db
        .select()
        .from(skillVersionSamples)
        .where(eq(skillVersionSamples.runId, 'run-l0-1'));
      expect(samples).toHaveLength(1);
      const sample = samples[0]!;
      expect(sample.id).toBe(`svs:run-l0-1:${nodeId}::1`);
      expect(sample.contentHash).toBe(v1Hash);
      expect(sample.versionId).toBe(v1VersionId);
      expect(sample.outcome).toBe('succeeded');
      expect(sample.failureCategory).toBeNull();
      expect(sample.durationMs).toBe(1200);
      expect(sample.promptTokens).toBe(100);
      expect(sample.completionTokens).toBe(20);
      expect(sample.sandboxSeconds).toBe(1.5);
      expect(sample.modelCalls).toBe(2);
      expect(sample.stepCount).toBe(3);
      expect(sample.retries).toBe(1);

      const versions = await db.select().from(skillVersions);
      expect(versions).toHaveLength(1);
      expect(versions[0]).toMatchObject({
        id: v1VersionId,
        workspaceId: 'ws-1',
        graphId,
        nodeId,
        contentHash: v1Hash,
        status: 'candidate',
        skillId: 'writer',
        baseSkillVersion: '1.0.0',
        variant: v1,
      });

      const stats = await loadVersionStats(db, {
        workspaceId: 'ws-1',
        graphId,
        nodeId,
        versionId: v1VersionId,
        windowN: 10,
      });
      expect(stats).toMatchObject({
        sampleCount: 1,
        successCount: 1,
        successRate: 1,
        meanDurationMs: 1200,
        p50DurationMs: 1200,
        meanPromptTokens: 100,
        meanCompletionTokens: 20,
        meanModelCalls: 2,
        consecutiveFailures: 0,
      });

      // Attempt 2 lands through the runtime override (preferred hash) and has no usage row.
      const v2 = packageFor('v2-override');
      await db.insert(runNodeVariantOverrides).values({
        runId: 'run-l0-1',
        nodeId,
        workspaceId: 'ws-1',
        graphId,
        variantHash: 'override-hash-l0',
        variant: {
          baseSkillId: 'writer',
          baseSkillVersion: '1.0.0',
          variantId: `${nodeId}-variant`,
          skillMarkdown: v2.skillMarkdown,
          scripts: { ...v2.scripts },
          inputs: [PORT('topic')],
          outputs: [PORT('result')],
        },
        appliedRevision: 1,
        appliedAt: new Date(),
      });
      await db.insert(sandboxResults).values({
        runId: 'run-l0-1',
        nodeId,
        attempt: 2,
        idempotencyKey: 'idem-l0-2',
        status: 'failed',
        error: 'script exited 1',
        processSummary: processSummary([
          { kind: 'script', name: 'collect.mjs', ok: false, error: 'script exited 1' },
        ]),
      });
      const second = await recordSkillRunInsightsAtNodeEnd(db, {
        ...input,
        attempt: 2,
        nodeOutcome: { status: 'failed', error: 'script exited 1' },
      });
      expect(second?.contentHash).toBe('override-hash-l0');
      expect(second?.versionId).toBe(
        computeSkillVersionId(graphId, nodeId, 'override-hash-l0'),
      );
      const attemptTwo = await db
        .select()
        .from(skillVersionSamples)
        .where(eq(skillVersionSamples.attempt, 2));
      expect(attemptTwo).toHaveLength(1);
      expect(attemptTwo[0]).toMatchObject({
        contentHash: 'override-hash-l0',
        durationMs: null,
        promptTokens: null,
        completionTokens: null,
        sandboxSeconds: null,
        modelCalls: null,
        stepCount: 2,
        retries: 0,
        outcome: 'failed',
        failureCategory: 'script_error',
      });
      const versionsAfter = await db.select().from(skillVersions);
      expect(versionsAfter).toHaveLength(2);
      expect(
        versionsAfter.find((row) => row.id === second?.versionId)?.variant,
      ).toEqual(v2);
    });
  });

  it('loadVersionStats excludes noise/fault/abort samples and computes p50, failures and window', async () => {
    await withDb(async (db) => {
      await ensureVersionTables(db);
      const base = {
        workspaceId: 'ws-1',
        graphId: 'g-stats',
        nodeId: 's-stats',
        runId: 'run-stats',
        itemKey: '',
        skillId: 'writer',
        skillVersion: '1.0.0',
      };
      const rows: Array<{
        id: string;
        attempt: number;
        versionId: string;
        outcome: 'succeeded' | 'failed' | 'aborted';
        failureCategory: SkillSampleFailureCategory | null;
        durationMs?: number;
        promptTokens?: number;
        completionTokens?: number;
        modelCalls?: number;
        signals: SkillRunSignals;
        createdAt: Date;
      }> = [
        {
          id: 's-t1',
          attempt: 1,
          versionId: 'v-1',
          outcome: 'succeeded',
          failureCategory: null,
          durationMs: 100,
          promptTokens: 10,
          completionTokens: 5,
          modelCalls: 1,
          signals: signalled({ repeatedMechanicalOps: true }),
          createdAt: new Date('2026-01-01T00:00:01Z'),
        },
        {
          id: 's-t2',
          attempt: 2,
          versionId: 'v-1',
          outcome: 'succeeded',
          failureCategory: null,
          durationMs: 300,
          promptTokens: 30,
          completionTokens: 15,
          modelCalls: 3,
          signals: signalled(),
          createdAt: new Date('2026-01-01T00:00:02Z'),
        },
        {
          id: 's-noise',
          attempt: 3,
          versionId: 'v-1',
          outcome: 'failed',
          failureCategory: 'upstream_noise',
          durationMs: 9999,
          signals: signalled({ externalNoise: true }),
          createdAt: new Date('2026-01-01T00:00:03Z'),
        },
        {
          id: 's-infra',
          attempt: 4,
          versionId: 'v-1',
          outcome: 'failed',
          failureCategory: 'infra',
          signals: signalled({ nonSkillFailure: true }),
          createdAt: new Date('2026-01-01T00:00:04Z'),
        },
        {
          id: 's-abort',
          attempt: 5,
          versionId: 'v-1',
          outcome: 'aborted',
          failureCategory: 'aborted',
          signals: signalled({ aborted: true }),
          createdAt: new Date('2026-01-01T00:00:05Z'),
        },
        {
          id: 's-t6',
          attempt: 6,
          versionId: 'v-2',
          outcome: 'failed',
          failureCategory: 'script_error',
          durationMs: 500,
          signals: signalled(),
          createdAt: new Date('2026-01-01T00:00:06Z'),
        },
        {
          id: 's-t7',
          attempt: 7,
          versionId: 'v-2',
          outcome: 'failed',
          failureCategory: 'script_error',
          durationMs: 700,
          signals: signalled(),
          createdAt: new Date('2026-01-01T00:00:07Z'),
        },
      ];
      await db.insert(skillVersionSamples).values(
        rows.map((row) => ({
          ...base,
          id: row.id,
          attempt: row.attempt,
          versionId: row.versionId,
          outcome: row.outcome,
          failureCategory: row.failureCategory,
          ...(row.durationMs === undefined ? {} : { durationMs: row.durationMs }),
          ...(row.promptTokens === undefined ? {} : { promptTokens: row.promptTokens }),
          ...(row.completionTokens === undefined
            ? {}
            : { completionTokens: row.completionTokens }),
          ...(row.modelCalls === undefined ? {} : { modelCalls: row.modelCalls }),
          signals: row.signals,
          createdAt: row.createdAt,
        })),
      );
      // Legacy/pre-fix values (outside the T0 closed set) and an aborted-by-outcome row must
      // still be excluded by loadVersionStats. Raw SQL inserts them without widening TS types.
      for (const legacy of [
        { id: 's-legacy-noise', attempt: 8, outcome: 'failed', category: 'external_noise' },
        { id: 's-legacy-infra', attempt: 9, outcome: 'failed', category: 'non_skill_failure' },
        { id: 's-abort-null', attempt: 10, outcome: 'aborted', category: null },
      ]) {
        await db.execute(
          sql`INSERT INTO skill_version_samples (id, workspace_id, graph_id, node_id, version_id, run_id, item_key, attempt, skill_id, skill_version, outcome, failure_category)
            VALUES (${legacy.id}, 'ws-1', 'g-stats', 's-stats', 'v-1', 'run-stats', '', ${legacy.attempt}, 'writer', '1.0.0', ${legacy.outcome}, ${legacy.category})`,
        );
      }
      const stats = await loadVersionStats(db, {
        workspaceId: 'ws-1',
        graphId: 'g-stats',
        nodeId: 's-stats',
        windowN: 10,
      });
      expect(stats).toEqual({
        sampleCount: 4,
        successCount: 2,
        successRate: 0.5,
        meanDurationMs: 400,
        p50DurationMs: 400,
        meanPromptTokens: 20,
        meanCompletionTokens: 10,
        meanModelCalls: 2,
        consecutiveFailures: 2,
        failureCounts: { script_error: 2 },
        repeatedMechanicalCount: 1,
      });

      const v1Stats = await loadVersionStats(db, {
        workspaceId: 'ws-1',
        graphId: 'g-stats',
        nodeId: 's-stats',
        versionId: 'v-1',
        windowN: 10,
      });
      expect(v1Stats).toMatchObject({
        sampleCount: 2,
        successRate: 1,
        consecutiveFailures: 0,
      });

      const windowed = await loadVersionStats(db, {
        workspaceId: 'ws-1',
        graphId: 'g-stats',
        nodeId: 's-stats',
        windowN: 2,
      });
      expect(windowed).toMatchObject({
        sampleCount: 2,
        successRate: 0,
        meanDurationMs: 600,
        p50DurationMs: 600,
        consecutiveFailures: 2,
      });
    });
  });
});
