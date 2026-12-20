import { afterEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import type { CanvasStreamEvent, SkillProcessSummary } from '@secondloop/core';
import { clearRunSecrets, registerRunSecret } from '@secondloop/adapters-selfhost';
import { canvasEvents, sandboxResults, skillRunInsights } from '@secondloop/db/schema';
import { withDb } from '../../../packages/db/src/test-support.js';
import {
  buildSkillRunInsights,
  isExternalNoiseText,
  recordSkillRunInsightsAtNodeEnd,
  skillEvolveEventId,
  skillRunInsightsId,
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
      hasScriptErrorOrTimeout: false,
      hadStall: true,
      hadTakeoverOrHint: true,
      aborted: false,
      externalNoise: false,
      repeatedMechanicalOps: false,
      existingScriptCount: 0,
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
  const internal = [
    'TypeError: Cannot read properties of undefined',
    'script exited with code 1',
    'assertion failed: expected 2 got 3',
  ];

  it('classifies network/5xx/login/captcha/missing-param failures as external noise', () => {
    for (const text of noise) expect(isExternalNoiseText(text), text).toBe(true);
  });

  it('leaves internal skill/script bugs as internal errors', () => {
    for (const text of internal) expect(isExternalNoiseText(text), text).toBe(false);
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

describe('evolution event id', () => {
  it('is deterministic per (runId,nodeId,attempt)', () => {
    expect(skillEvolveEventId('run-1', 'node-1', 1)).toBe('skill-evolve:run-1:node-1:1');
    expect(skillEvolveEventId('run-1', 'node-1', 2)).toBe('skill-evolve:run-1:node-1:2');
  });
});
