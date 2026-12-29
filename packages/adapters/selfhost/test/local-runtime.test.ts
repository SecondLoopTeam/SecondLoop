import { describe, expect, it } from 'vitest';
import {
  computeRetryBackoffMs,
  decodeStepOutput,
  encodeStepOutput,
  evaluateConditionExpression,
  evaluateKeyExpression,
  nextCronSlotMs,
  parseCronExpression,
  parseDurationMs,
} from '../src/durable/local-runtime.js';

describe('local workflow expression evaluator', () => {
  const triggerEvent = {
    name: 'secondloop/approval.submitted',
    data: { runId: 'run-1', nodeId: 'node-a', attempt: 2, itemKey: 'e1' },
  };

  it('evaluates the four production condition shapes', () => {
    expect(
      evaluateConditionExpression(
        'async.data.runId == event.data.runId && async.data.nodeId == event.data.nodeId && async.data.attempt == event.data.attempt && async.data.itemKey == event.data.itemKey',
        {
          async: {
            data: { runId: 'run-1', nodeId: 'node-a', attempt: 2, itemKey: 'e1' },
          },
          event: triggerEvent,
        },
      ),
    ).toBe(true);
    expect(
      evaluateConditionExpression('async.data.runId == "approval-run-1"', {
        async: { data: { runId: 'approval-run-1' } },
        event: triggerEvent,
      }),
    ).toBe(true);
    expect(
      evaluateConditionExpression('async.data.runId == "other"', {
        async: { data: { runId: 'approval-run-1' } },
        event: triggerEvent,
      }),
    ).toBe(false);
    expect(
      evaluateConditionExpression('async.data.runId == event.data.runId', {
        async: { data: { runId: 'run-1' } },
        event: triggerEvent,
      }),
    ).toBe(true);
    expect(
      evaluateConditionExpression('async.data.attempt != 3', {
        async: { data: { attempt: 2 } },
      }),
    ).toBe(true);
  });

  it('fails closed on unsupported or malformed expressions', () => {
    for (const expression of [
      '',
      'async.data.runId == "a" || async.data.runId == "b"',
      '!async.data.runId',
      'async.data.runId = "a"',
      'async.data.runId == "a" &&',
      'eval("1")',
      'async.data.missing == null',
    ]) {
      if (expression === 'async.data.missing == null') {
        expect(evaluateConditionExpression(expression, { async: { data: {} } })).toBe(true);
        continue;
      }
      expect(() => evaluateConditionExpression(expression, { async: {} })).toThrow();
    }
  });

  it('resolves concurrency key expressions', () => {
    expect(evaluateKeyExpression('event.data.runId', triggerEvent)).toBe('run-1');
    expect(evaluateKeyExpression('event.data.nodeKey', { name: 'x', data: { nodeKey: 'run-1:node-a' } })).toBe(
      'run-1:node-a',
    );
    expect(evaluateKeyExpression('"skill-trial-deadline"', { name: 'x', data: {} })).toBe(
      'skill-trial-deadline',
    );
    expect(() => evaluateKeyExpression("'unterminated", triggerEvent)).toThrow();
  });
});

describe('local workflow helpers', () => {
  it('parses durations with explicit units and rejects invalid values', () => {
    expect(parseDurationMs('15s')).toBe(15_000);
    expect(parseDurationMs('7d')).toBe(604_800_000);
    expect(parseDurationMs('250ms')).toBe(250);
    expect(parseDurationMs('2m')).toBe(120_000);
    expect(parseDurationMs('1h')).toBe(3_600_000);
    expect(parseDurationMs(1234)).toBe(1234);
    for (const invalid of ['', '15', '-1s', '1w', 'abc']) {
      expect(() => parseDurationMs(invalid)).toThrow();
    }
  });

  it('parses 5-field cron expressions and computes the next aligned slot in UTC', () => {
    const parsed = parseCronExpression('*/5 * * * *');
    expect([...parsed.minutes].length).toBe(12);
    const from = Date.parse('2024-01-01T00:02:30.000Z');
    expect(new Date(nextCronSlotMs('*/5 * * * *', from)).toISOString()).toBe(
      '2024-01-01T00:05:00.000Z',
    );
    expect(new Date(nextCronSlotMs('*/5 * * * *', Date.parse('2024-01-01T00:05:00.000Z'))).toISOString()).toBe(
      '2024-01-01T00:10:00.000Z',
    );
    expect(new Date(nextCronSlotMs('0 9 * * *', Date.parse('2024-01-01T10:00:00.000Z'))).toISOString()).toBe(
      '2024-01-02T09:00:00.000Z',
    );
    expect(new Date(nextCronSlotMs('30 8 1 * *', Date.parse('2024-01-15T00:00:00.000Z'))).toISOString()).toBe(
      '2024-02-01T08:30:00.000Z',
    );
    for (const invalid of ['', '* * * *', '*/0 * * * *', '60 * * * *', '* 24 * * *', '* * 0 * *', '* * * 13 *']) {
      expect(() => parseCronExpression(invalid)).toThrow();
    }
  });

  it('round-trips undefined and null step outputs explicitly', () => {
    expect(encodeStepOutput(undefined)).toEqual({ hasValue: false });
    expect(decodeStepOutput(encodeStepOutput(undefined))).toBeUndefined();
    expect(encodeStepOutput(null)).toEqual({ hasValue: true, value: null });
    expect(decodeStepOutput(encodeStepOutput(null))).toBeNull();
    expect(decodeStepOutput(encodeStepOutput({ ok: 1 }))).toEqual({ ok: 1 });
  });

  it('computes exponential retry backoff capped at the maximum', () => {
    expect(computeRetryBackoffMs(1, 1_000, 30_000)).toBe(1_000);
    expect(computeRetryBackoffMs(2, 1_000, 30_000)).toBe(2_000);
    expect(computeRetryBackoffMs(6, 1_000, 30_000)).toBe(30_000);
    expect(computeRetryBackoffMs(1, 10, 100)).toBe(10);
  });
});
