import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  and,
  asc,
  eq,
  gt,
  inArray,
  isNull,
  lte,
  or,
  sql,
} from 'drizzle-orm';
import type { RepositoryDb } from '@secondloop/db';
import {
  runs as runsTable,
  workflowCronTicks,
  workflowEvents,
  workflowRuns,
  workflowSteps,
  workflowWaits,
} from '@secondloop/db/schema';
import type {
  ErasedWorkflowFunctionHandle,
  WorkflowConcurrency,
  WorkflowConcurrencyLimit,
  WorkflowEvent,
  WorkflowFunctionConfig,
  WorkflowFunctionHandle,
  WorkflowFunctionHandler,
  WorkflowInvocationContext,
  WorkflowRuntime,
  WorkflowSendResult,
  WorkflowServeRegistration,
  WorkflowStepTools,
  WorkflowTrigger,
} from '@secondloop/core';
import { scrubAnyRunText } from '../secret-registry.js';
import { RUN_REQUESTED_EVENT } from './inngest.js';

/**
 * Issue #181: in-process persistent workflow scheduler.
 *
 * The engine mirrors the Inngest replay model the control plane already depends on:
 * every invocation runs the function handler from the top, `step.run` results are memoized in
 * `workflow_steps`, and `step.waitForEvent` suspends by marking the invocation suspended and
 * returning a never-settling promise after persisting the wait. `send` persists and dispatches
 * events atomically in a short database transaction; a poller claims due runs under leases.
 *
 * Event dispatch, wait settlement and cron cursor advances use short database transactions
 * only; they never wrap a handler, external callback or timer. In-process async mutexes keep
 * tick/send state transitions serialized, while every external callback runs after commit.
 */

export interface LocalWorkflowLogger {
  info?(...args: unknown[]): void;
  warn?(...args: unknown[]): void;
  error?(...args: unknown[]): void;
}

export interface LocalWorkflowCancelContext {
  functionId: string;
  runId: string;
  event: WorkflowEvent;
  triggerEvent: WorkflowEvent;
  reason: string;
}

export interface LocalWorkflowTerminalContext {
  functionId: string;
  runId: string;
  triggerEvent: WorkflowEvent;
  reason: string;
}

export interface LocalWorkflowRuntimeOptions {
  db: RepositoryDb;
  pollIntervalMs?: number;
  cronTickIntervalMs?: number;
  retryBaseBackoffMs?: number;
  retryMaxBackoffMs?: number;
  leaseMs?: number;
  maxConcurrentRuns?: number;
  now?: () => number;
  instanceId?: string;
  logger?: LocalWorkflowLogger;
  onCancel?: (context: LocalWorkflowCancelContext) => Promise<void> | void;
  onTerminalCleanup?: (context: LocalWorkflowTerminalContext) => Promise<void> | void;
  onRecoverStuckState?: () => Promise<void> | void;
  scrubError?: (message: string) => string;
}

interface ConditionContext {
  async?: unknown;
  event?: unknown;
}

/** Hidden side-channel the local engine attaches to its step tools for tracked non-memo work. */
export const WORKFLOW_TRACK_WORK = Symbol('secondloop.workflow.trackWork');

/** A step tool that can also register non-memo work with the invocation drain set. */
export type WorkflowTrackableStepTools = WorkflowStepTools & {
  [WORKFLOW_TRACK_WORK]?: <T>(work: () => Promise<T>) => Promise<T>;
};

/** Track non-memo business I/O with the current invocation when the engine supports it. */
export function trackWorkflowWork<T>(
  step: WorkflowStepTools,
  work: () => Promise<T>,
): Promise<T> {
  const tracker = (step as WorkflowTrackableStepTools)[WORKFLOW_TRACK_WORK];
  return tracker === undefined ? work() : tracker(work);
}

interface StepRunContext {
  invocationId: string;
  /** Step ids already on this invocation's call stack; a different invocation never matches. */
  stepIds: ReadonlySet<string>;
  /** True while executing non-memo work registered through `trackWorkflowWork`. */
  inTrackedWork: boolean;
}

interface DispatchEffects {
  cancellations: CancelNotice[];
  replayRunIds: string[];
}

type ParsedOperand =
  | { kind: 'literal'; value: unknown }
  | { kind: 'path'; root: 'async' | 'event'; segments: string[] };

type ParsedComparison = {
  left: ParsedOperand;
  right: ParsedOperand;
  operator: '==' | '!=';
};

const PATH_SEGMENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/u;
const FORBIDDEN_PATH_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);
const NUMBER_LITERAL = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/u;
const DURATION_PATTERN = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/u;

function isSafePathSegment(segment: string): boolean {
  return PATH_SEGMENT.test(segment) && !FORBIDDEN_PATH_SEGMENTS.has(segment);
}

const MISSING_FIELD = Symbol('workflow-missing-field');

function parseStringLiteral(source: string): { value: string; length: number } {
  const quote = source[0];
  if (quote !== '"' && quote !== "'") throw new Error('expected string literal');
  let value = '';
  let index = 1;
  while (index < source.length) {
    const ch = source[index];
    if (ch === undefined) break;
    if (ch === quote) return { value, length: index + 1 };
    if (ch === '\\') {
      index += 1;
      const escaped = source[index];
      if (escaped === undefined) throw new Error('unterminated string literal');
      switch (escaped) {
        case 'n':
          value += '\n';
          break;
        case 'r':
          value += '\r';
          break;
        case 't':
          value += '\t';
          break;
        case 'b':
          value += '\b';
          break;
        case 'f':
          value += '\f';
          break;
        case '\\':
          value += '\\';
          break;
        case '"':
          value += '"';
          break;
        case "'":
          value += "'";
          break;
        case 'u': {
          const hex = source.slice(index + 1, index + 5);
          if (!/^[0-9a-fA-F]{4}$/u.test(hex)) throw new Error('invalid unicode escape');
          value += String.fromCharCode(Number.parseInt(hex, 16));
          index += 4;
          break;
        }
        default:
          throw new Error(`unsupported string escape: \\${escaped}`);
      }
      index += 1;
      continue;
    }
    value += ch;
    index += 1;
  }
  throw new Error('unterminated string literal');
}

function parseOperand(raw: string): ParsedOperand {
  const token = raw.trim();
  if (token === '') throw new Error('empty expression operand');
  if (token[0] === '"' || token[0] === "'") {
    const parsed = parseStringLiteral(token);
    if (parsed.length !== token.length) throw new Error(`invalid string literal: ${token}`);
    return { kind: 'literal', value: parsed.value };
  }
  if (token === 'true') return { kind: 'literal', value: true };
  if (token === 'false') return { kind: 'literal', value: false };
  if (token === 'null') return { kind: 'literal', value: null };
  if (NUMBER_LITERAL.test(token)) return { kind: 'literal', value: Number(token) };
  const pathMatch = /^(async|event)((?:\.[A-Za-z_$][A-Za-z0-9_$]*)+)$/u.exec(token);
  if (pathMatch !== null) {
    const root = pathMatch[1] as 'async' | 'event';
    const rest = pathMatch[2];
    if (rest === undefined) throw new Error(`invalid workflow expression operand: ${token}`);
    const segments = rest.slice(1).split('.');
    if (segments.some((segment) => !isSafePathSegment(segment))) {
      throw new Error(`invalid workflow expression operand: ${token}`);
    }
    return { kind: 'path', root, segments };
  }
  throw new Error(`unsupported workflow expression operand: ${token}`);
}

function splitConjunction(expression: string): string[] {
  const terms: string[] = [];
  let start = 0;
  let quote: string | null = null;
  for (let index = 0; index < expression.length; index += 1) {
    const ch = expression[index];
    if (ch === undefined) break;
    if (quote !== null) {
      if (ch === '\\') {
        index += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '|') throw new Error('unsupported operator in workflow expression: ||');
    if (ch === '!') {
      const next = expression[index + 1];
      if (next !== '=') throw new Error('unsupported operator in workflow expression: !');
    }
    if (ch === '&') {
      const next = expression[index + 1];
      if (next !== '&') throw new Error('unsupported operator in workflow expression: &');
      const term = expression.slice(start, index).trim();
      if (term === '') throw new Error('empty conjunction term in workflow expression');
      terms.push(term);
      index += 1;
      start = index + 1;
    }
  }
  if (quote !== null) throw new Error('unterminated string in workflow expression');
  const tail = expression.slice(start).trim();
  if (tail === '') throw new Error('empty conjunction term in workflow expression');
  terms.push(tail);
  return terms;
}

function parseComparison(term: string): ParsedComparison {
  let quote: string | null = null;
  let operatorIndex = -1;
  let operator: '==' | '!=' | null = null;
  for (let index = 0; index < term.length; index += 1) {
    const ch = term[index];
    if (ch === undefined) break;
    if (quote !== null) {
      if (ch === '\\') {
        index += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '=' || ch === '!' || ch === '>' || ch === '<') {
      const next = term[index + 1];
      if ((ch === '=' && next === '=') || (ch === '!' && next === '=')) {
        if (term[index + 2] === '=') {
          throw new Error('unsupported strict equality operator in workflow expression');
        }
        if (operator !== null) throw new Error('multiple comparison operators in workflow expression');
        operatorIndex = index;
        operator = ch === '=' ? '==' : '!=';
        index += 1;
        continue;
      }
      if ((ch === '=' && next === '=') || (ch === '!' && next === '=')) continue;
      if (ch === '=' || ch === '!' || ch === '>' || ch === '<') {
        throw new Error(`unsupported operator in workflow expression near "${term.slice(index, index + 2)}"`);
      }
    }
  }
  if (quote !== null) throw new Error('unterminated string in workflow expression');
  if (operatorIndex < 0 || operator === null) {
    throw new Error(`workflow expression term is not a comparison: ${term}`);
  }
  const leftRaw = term.slice(0, operatorIndex).trim();
  const rightRaw = term.slice(operatorIndex + (term[operatorIndex] === '=' || term[operatorIndex] === '!' ? 2 : 1)).trim();
  if (leftRaw === '' || rightRaw === '') {
    throw new Error(`workflow expression comparison is missing an operand: ${term}`);
  }
  return { left: parseOperand(leftRaw), right: parseOperand(rightRaw), operator };
}

function resolveSegments(root: unknown, segments: readonly string[]): unknown {
  let current: unknown = root;
  for (const segment of segments) {
    if (
      current === null ||
      current === undefined ||
      (typeof current !== 'object' && typeof current !== 'function')
    ) {
      return MISSING_FIELD;
    }
    if (!Object.prototype.hasOwnProperty.call(current, segment)) return MISSING_FIELD;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

function resolveOperand(operand: ParsedOperand, context: ConditionContext): unknown {
  if (operand.kind === 'literal') return operand.value;
  return resolveSegments(operand.root === 'async' ? context.async : context.event, operand.segments);
}

function valuesEqual(left: unknown, right: unknown): boolean {
  if (left === MISSING_FIELD || right === MISSING_FIELD) return false;
  return left === right;
}

/** Evaluate a conjunction of `==` / `!=` comparisons without `eval` or `new Function`. */
export function evaluateConditionExpression(expression: string, context: ConditionContext): boolean {
  const trimmed = expression.trim();
  if (trimmed === '') throw new Error('empty workflow condition expression');
  const terms = splitConjunction(trimmed);
  for (const term of terms) {
    const comparison = parseComparison(term);
    const left = resolveOperand(comparison.left, context);
    const right = resolveOperand(comparison.right, context);
    const equal = valuesEqual(left, right);
    if (comparison.operator === '==' ? !equal : equal) return false;
  }
  return true;
}

function validateConditionSyntax(expression: string): void {
  const trimmed = expression.trim();
  if (trimmed === '') throw new Error('empty workflow condition expression');
  for (const term of splitConjunction(trimmed)) parseComparison(term);
}

function normalizePathPath(path: string): string {
  const trimmed = path.trim();
  if (trimmed === '') throw new Error('empty workflow match path');
  const segments = trimmed.split('.');
  if (segments.some((segment) => !isSafePathSegment(segment))) {
    throw new Error(`invalid workflow match path: ${path}`);
  }
  return trimmed;
}

function getByPath(value: unknown, path: string): unknown {
  return resolveSegments(value, path.split('.'));
}

function matchesPath(
  incoming: WorkflowEvent,
  triggerEvent: WorkflowEvent,
  path: string,
): boolean {
  const normalized = normalizePathPath(path);
  return valuesEqual(getByPath(incoming, normalized), getByPath(triggerEvent, normalized));
}

function parseValueExpression(expression: string): ParsedOperand {
  const token = expression.trim();
  if (token === '') throw new Error('empty workflow value expression');
  const operand = parseOperand(token);
  return operand;
}

/** Resolve a concurrency key expression against the triggering event. */
export function evaluateKeyExpression(expression: string, triggerEvent: WorkflowEvent): unknown {
  const operand = parseValueExpression(expression);
  return resolveOperand(operand, { event: triggerEvent, async: triggerEvent });
}

function keyToString(value: unknown): string | null {
  // A concurrency key must not collapse "the field is absent" into "the field is null":
  // they are different scope buckets (F12/R1-11).
  if (value === MISSING_FIELD) return '__secondloop_missing_field__';
  if (value === undefined) return '__secondloop_undefined_field__';
  if (value === null) return null;
  return typeof value === 'string' ? value : String(value);
}

export function parseDurationMs(duration: string | number): number {
  if (typeof duration === 'number') {
    if (!Number.isFinite(duration) || duration < 0) {
      throw new Error(`invalid workflow duration: ${String(duration)}`);
    }
    return duration;
  }
  if (typeof duration !== 'string') throw new Error('invalid workflow duration');
  const trimmed = duration.trim();
  const match = DURATION_PATTERN.exec(trimmed);
  if (match === null) throw new Error(`invalid workflow duration: ${duration}`);
  const amount = Number(match[1]);
  const unit = match[2];
  const multiplier =
    unit === 'ms' ? 1 : unit === 's' ? 1_000 : unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : 86_400_000;
  return Math.round(amount * multiplier);
}

export interface ParsedCronExpression {
  readonly source: string;
  readonly minutes: ReadonlySet<number>;
  readonly hours: ReadonlySet<number>;
  readonly days: ReadonlySet<number>;
  readonly months: ReadonlySet<number>;
  readonly weekdays: ReadonlySet<number>;
  readonly domWildcard: boolean;
  readonly dowWildcard: boolean;
}

function parseCronField(
  raw: string,
  min: number,
  max: number,
  options: { mapSevenToZero?: boolean } = {},
): { values: Set<number>; wildcard: boolean } {
  const tokens = raw.split(',');
  if (tokens.length === 0 || tokens.some((token) => token.trim() === '')) {
    throw new Error(`invalid cron field: ${raw}`);
  }
  const values = new Set<number>();
  let wildcard = false;
  const add = (value: number): void => {
    let normalized = value;
    if (options.mapSevenToZero === true && normalized === 7) normalized = 0;
    if (!Number.isInteger(normalized) || normalized < min || normalized > max) {
      throw new Error(`cron value out of range: ${raw}`);
    }
    values.add(normalized);
  };
  for (const rawToken of tokens) {
    const token = rawToken.trim();
    if (token === '*') {
      wildcard = true;
      for (let value = min; value <= max; value += 1) add(value);
      continue;
    }
    const starStep = /^\*\/(\d+)$/u.exec(token);
    if (starStep !== null) {
      const step = Number(starStep[1]);
      if (!Number.isInteger(step) || step <= 0) throw new Error(`invalid cron step: ${token}`);
      for (let value = min; value <= max; value += step) add(value);
      continue;
    }
    const range = /^(\d+)-(\d+)(?:\/(\d+))?$/u.exec(token);
    if (range !== null) {
      const start = Number(range[1]);
      const end = Number(range[2]);
      const step = range[3] === undefined ? 1 : Number(range[3]);
      if (!Number.isInteger(step) || step <= 0) throw new Error(`invalid cron step: ${token}`);
      if (start > end) throw new Error(`invalid cron range: ${token}`);
      for (let value = start; value <= end; value += step) add(value);
      continue;
    }
    const single = /^(\d+)$/u.exec(token);
    if (single !== null) {
      add(Number(single[1]));
      continue;
    }
    throw new Error(`unsupported cron token: ${token}`);
  }
  if (values.size === 0) throw new Error(`empty cron field: ${raw}`);
  return { values, wildcard };
}

export function parseCronExpression(expression: string): ParsedCronExpression {
  const fields = expression.trim().split(/\s+/u);
  if (fields.length !== 5) throw new Error(`cron expression must have 5 fields: ${expression}`);
  const [minuteRaw, hourRaw, dayRaw, monthRaw, weekdayRaw] = fields as [string, string, string, string, string];
  if (fields.some((field) => field === '')) throw new Error(`invalid cron expression: ${expression}`);
  const minutes = parseCronField(minuteRaw, 0, 59);
  const hours = parseCronField(hourRaw, 0, 23);
  const days = parseCronField(dayRaw, 1, 31);
  const months = parseCronField(monthRaw, 1, 12);
  const weekdays = parseCronField(weekdayRaw, 0, 7, { mapSevenToZero: true });
  return {
    source: expression.trim(),
    minutes: minutes.values,
    hours: hours.values,
    days: days.values,
    months: months.values,
    weekdays: weekdays.values,
    domWildcard: days.wildcard,
    dowWildcard: weekdays.wildcard,
  };
}

const MAX_CRON_SEARCH_MINUTES = 366 * 5 * 24 * 60;

/** Next UTC cron slot strictly after `afterMs`, expressed as epoch milliseconds. */
export function nextCronSlotMs(expression: string | ParsedCronExpression, afterMs: number): number {
  const cron = typeof expression === 'string' ? parseCronExpression(expression) : expression;
  if (!Number.isFinite(afterMs)) throw new Error('invalid cron search timestamp');
  let candidate = Math.floor(afterMs / 60_000) * 60_000 + 60_000;
  for (let steps = 0; steps < MAX_CRON_SEARCH_MINUTES; steps += 1) {
    const date = new Date(candidate);
    const month = date.getUTCMonth() + 1;
    if (!cron.months.has(month)) {
      candidate = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1, 0, 0, 0);
      continue;
    }
    const day = date.getUTCDate();
    const weekday = date.getUTCDay();
    const domMatch = cron.days.has(day);
    const dowMatch = cron.weekdays.has(weekday);
    const dayMatches =
      cron.domWildcard && cron.dowWildcard
        ? true
        : cron.domWildcard
          ? dowMatch
          : cron.dowWildcard
            ? domMatch
            : domMatch || dowMatch;
    if (!dayMatches) {
      candidate = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), day + 1, 0, 0, 0);
      continue;
    }
    const hour = date.getUTCHours();
    if (!cron.hours.has(hour)) {
      candidate = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), day, hour + 1, 0, 0);
      continue;
    }
    if (!cron.minutes.has(date.getUTCMinutes())) {
      candidate += 60_000;
      continue;
    }
    return candidate;
  }
  throw new Error(`cron expression has no upcoming slot within 5 years: ${cron.source}`);
}

export function computeRetryBackoffMs(attempts: number, baseMs: number, maxMs: number): number {
  const normalizedAttempt = Math.max(1, Math.trunc(attempts));
  const safeBase = Math.max(0, baseMs);
  const safeMax = Math.max(safeBase, maxMs);
  const delay = safeBase * 2 ** (normalizedAttempt - 1);
  return Math.min(Number.isFinite(delay) ? delay : safeMax, safeMax);
}

export interface EncodedStepOutput {
  hasValue: boolean;
  value?: unknown;
}

export function encodeStepOutput(value: unknown): EncodedStepOutput {
  return value === undefined ? { hasValue: false } : { hasValue: true, value };
}

export function decodeStepOutput(raw: unknown): unknown {
  if (raw !== null && typeof raw === 'object' && 'hasValue' in raw) {
    const record = raw as { hasValue?: unknown; value?: unknown };
    if (record.hasValue === false) return undefined;
    if (record.hasValue === true) return record.value;
  }
  return raw;
}

class AsyncMutex {
  private tail: Promise<void> = Promise.resolve();

  async run<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

type WorkflowRunRow = typeof workflowRuns.$inferSelect;
type WorkflowEventRow = typeof workflowEvents.$inferSelect;

interface RegisteredFunction {
  readonly id: string;
  readonly config: WorkflowFunctionConfig;
  readonly handle: WorkflowFunctionHandle<unknown, unknown>;
  readonly handler: WorkflowFunctionHandler<unknown, unknown>;
}

interface CancelNotice {
  functionId: string;
  runId: string;
  event: WorkflowEvent;
  triggerEvent: WorkflowEvent;
  reason: string;
}

interface TerminalCleanupNotice {
  functionId: string;
  runId: string;
  triggerEvent: WorkflowEvent;
  reason: string;
}

type SuspensionReason = 'suspended' | 'aborted';

interface InvocationState {
  readonly runRow: WorkflowRunRow;
  readonly invocationId: string;
  readonly controller: AbortController;
  readonly termination: Promise<SuspensionReason>;
  readonly resolveTermination: (reason: SuspensionReason) => void;
  readonly done: Promise<void>;
  readonly resolveDone: () => void;
  suspended: boolean;
  aborted: boolean;
  terminationReason: SuspensionReason | undefined;
  launched: boolean;
  heartbeat: ReturnType<typeof setInterval> | undefined;
  readonly inFlightSteps: Set<Promise<unknown>>;
  readonly stepMissInflight: Map<string, Promise<unknown>>;
  /** A wait matched while this invocation was still draining an in-flight sibling. */
  replayRequested: boolean;
}

interface StartupRecovery {
  cancellations: CancelNotice[];
  cleanupNotices: TerminalCleanupNotice[];
}

function normalizeEventTimestamp(ts: number | string | undefined, nowMs: number): number {
  if (ts === undefined) return nowMs;
  if (typeof ts === 'number') {
    if (!Number.isFinite(ts)) throw new Error('workflow event ts must be finite');
    return Math.trunc(ts);
  }
  const parsed = Date.parse(ts);
  if (!Number.isFinite(parsed)) throw new Error(`invalid workflow event ts: ${ts}`);
  return parsed;
}

function normalizeEventData(data: unknown): unknown {
  return data === undefined ? null : data;
}

function eventFromRunRow(row: Pick<WorkflowRunRow, 'triggerEventName' | 'eventData' | 'triggerEventId' | 'createdAt'>): WorkflowEvent {
  return {
    name: row.triggerEventName,
    data: row.eventData,
    ...(row.triggerEventId === null ? {} : { id: row.triggerEventId }),
    ts: row.createdAt.getTime(),
  };
}

function triggerCrons(config: WorkflowFunctionConfig): string[] {
  const crons = new Set<string>();
  for (const trigger of config.triggers ?? []) {
    if (trigger.cron !== undefined) crons.add(trigger.cron);
  }
  if (config.cron !== undefined) crons.add(config.cron);
  return [...crons];
}

function eventTriggers(config: WorkflowFunctionConfig): WorkflowTrigger[] {
  return (config.triggers ?? []).filter((trigger) => trigger.event !== undefined);
}

function normalizeConcurrency(config: WorkflowFunctionConfig): WorkflowConcurrencyLimit[] {
  const concurrency: WorkflowConcurrency | undefined = config.concurrency;
  if (concurrency === undefined) return [];
  if (typeof concurrency === 'number') return [{ limit: concurrency }];
  if (Array.isArray(concurrency)) {
    return concurrency.map((entry) =>
      typeof entry === 'number' ? { limit: entry } : entry,
    );
  }
  return [concurrency as WorkflowConcurrencyLimit];
}

function computeConcurrencyKey(config: WorkflowFunctionConfig, event: WorkflowEvent): string | null {
  for (const limit of normalizeConcurrency(config)) {
    if (limit.key === undefined) continue;
    return keyToString(evaluateKeyExpression(limit.key, event));
  }
  return null;
}

function validateFunctionConfig(config: WorkflowFunctionConfig): void {
  if (typeof config.id !== 'string' || config.id.trim() === '') {
    throw new Error('workflow function id must be a non-empty string');
  }
  for (const cron of triggerCrons(config)) parseCronExpression(cron);
  for (const limit of normalizeConcurrency(config)) {
    if (!Number.isInteger(limit.limit) || limit.limit < 0) {
      throw new Error(`invalid concurrency limit for ${config.id}: ${String(limit.limit)}`);
    }
    if (limit.key !== undefined) parseValueExpression(limit.key);
  }
  for (const trigger of config.triggers ?? []) {
    if (trigger.if !== undefined) validateConditionSyntax(trigger.if);
    if (trigger.event !== undefined && trigger.event.trim() === '') {
      throw new Error(`workflow function ${config.id} has an empty trigger event`);
    }
  }
  for (const rule of config.cancelOn ?? []) {
    if (rule.if !== undefined) validateConditionSyntax(rule.if);
    if (rule.match !== undefined) normalizePathPath(rule.match);
  }
}

function buildWaitCondition(ifExpression: string | undefined, match: string | undefined): string | null {
  let condition = ifExpression?.trim() ?? '';
  if (condition !== '') validateConditionSyntax(condition);
  if (match !== undefined) {
    const path = normalizePathPath(match);
    const matchExpression = `async.${path} == event.${path}`;
    condition = condition === '' ? matchExpression : `${condition} && ${matchExpression}`;
  }
  return condition === '' ? null : condition;
}

function pendingForever<T>(): Promise<T> {
  return new Promise<T>(() => {});
}

export function createLocalWorkflowRuntime(
  options: LocalWorkflowRuntimeOptions,
): WorkflowRuntime {
  const db = options.db;
  const pollIntervalMs = options.pollIntervalMs ?? 50;
  const cronTickIntervalMs = options.cronTickIntervalMs ?? 15_000;
  const retryBaseBackoffMs = options.retryBaseBackoffMs ?? 1_000;
  const retryMaxBackoffMs = options.retryMaxBackoffMs ?? 30_000;
  const leaseMs = options.leaseMs ?? 60_000;
  const maxConcurrentRuns = options.maxConcurrentRuns ?? 16;
  const now = options.now ?? (() => Date.now());
  const instanceId = options.instanceId ?? `local-${process.pid}-${randomUUID()}`;
  const logger = options.logger ?? console;
  const scrubError = options.scrubError ?? ((message: string) => scrubAnyRunText(message));

  const functions = new Map<string, RegisteredFunction>();
  const active = new Map<string, InvocationState>();
  const mutex = new AsyncMutex();
  const parsedCronCache = new Map<string, ParsedCronExpression>();
  const inFlightOps = new Set<Promise<unknown>>();
  const stepRunContext = new AsyncLocalStorage<StepRunContext>();

  let stopping = false;
  let started = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cronTimer: ReturnType<typeof setInterval> | undefined;
  let tickInFlight: Promise<void> | undefined;
  let tickQueued = false;

  const dateAt = (ms: number): Date => new Date(ms);

  function trackOp<T>(promise: Promise<T>): Promise<T> {
    inFlightOps.add(promise);
    const remove = (): void => {
      inFlightOps.delete(promise);
    };
    void promise.then(remove, remove);
    return promise;
  }

  function safeScrubError(message: string): string {
    try {
      const scrubbed = scrubError(message);
      return typeof scrubbed === 'string' ? scrubbed : '[redacted]';
    } catch {
      return '[redacted]';
    }
  }

  function logError(message: string, error: unknown): void {
    const raw = error instanceof Error ? error.message : String(error);
    logger.error?.(safeScrubError(`${message}: ${raw}`));
  }

  function getParsedCron(expression: string): ParsedCronExpression {
    const cached = parsedCronCache.get(expression);
    if (cached !== undefined) return cached;
    const parsed = parseCronExpression(expression);
    parsedCronCache.set(expression, parsed);
    return parsed;
  }

  function isHalted(inv: InvocationState): boolean {
    return stopping || inv.aborted || inv.controller.signal.aborted;
  }

  function isSuspendedOrHalted(inv: InvocationState): boolean {
    return isHalted(inv) || inv.suspended;
  }

  function markSuspended(inv: InvocationState): void {
    if (inv.suspended || inv.aborted || inv.terminationReason !== undefined) return;
    inv.suspended = true;
    inv.terminationReason = 'suspended';
    inv.resolveTermination('suspended');
  }

  function abortInvocation(inv: InvocationState): void {
    if (inv.aborted) return;
    inv.aborted = true;
    if (!inv.controller.signal.aborted) inv.controller.abort();
    if (inv.terminationReason === undefined) {
      inv.terminationReason = 'aborted';
      inv.resolveTermination('aborted');
    }
  }

  function abortInvocationsForNotices(notices: readonly CancelNotice[]): void {
    for (const notice of notices) {
      const inv = active.get(notice.runId);
      if (inv !== undefined) abortInvocation(inv);
    }
  }

  async function drainInFlightSteps(inv: InvocationState): Promise<void> {
    while (inv.inFlightSteps.size > 0) {
      const current = [...inv.inFlightSteps];
      await Promise.allSettled(current);
    }
  }

  function trackedContext(inv: InvocationState): StepRunContext {
    const parent = stepRunContext.getStore();
    if (parent !== undefined && parent.invocationId === inv.invocationId) {
      return { ...parent, inTrackedWork: true };
    }
    return { invocationId: inv.invocationId, stepIds: new Set(), inTrackedWork: true };
  }

  function trackInvocationWork<T>(
    inv: InvocationState,
    work: () => Promise<T>,
  ): Promise<T> {
    const parent = stepRunContext.getStore();
    if (
      parent !== undefined &&
      parent.invocationId === inv.invocationId &&
      (parent.stepIds.size > 0 || parent.inTrackedWork)
    ) {
      // This work is already inside a finite step.run/tracked-work execution that belongs to
      // the invocation drain set. Registering it a second time can return a forever-pending
      // promise while stopping and leave the outer execution unable to finish (F05). Run it
      // directly; if the invocation is already halting, reject so the outer step can unwind.
      if (isSuspendedOrHalted(inv)) {
        return Promise.reject(new Error('workflow invocation is stopping'));
      }
      return work();
    }
    if (isSuspendedOrHalted(inv)) return pendingForever<T>();
    const execution = Promise.resolve().then(() =>
      stepRunContext.run(trackedContext(inv), work),
    );
    inv.inFlightSteps.add(execution);
    const remove = (): void => {
      inv.inFlightSteps.delete(execution);
    };
    void execution.then(remove, remove);
    return execution;
  }

  async function applyReplayRequested(runIds: readonly string[]): Promise<void> {
    for (const runId of runIds) {
      const inv = active.get(runId);
      if (inv !== undefined && !inv.aborted && !stopping) {
        inv.replayRequested = true;
        continue;
      }
      if (stopping) continue;
      // The active invocation may have finished between the dispatch transaction and this
      // post-commit step. Its wait is already matched, so no new tick may see it as live;
      // requeue the row here instead of leaving it waiting forever.
      await db
        .update(workflowRuns)
        .set({
          status: 'pending',
          nextRunAt: dateAt(now()),
          leaseOwner: null,
          leaseExpiresAt: null,
          updatedAt: dateAt(now()),
        })
        .where(and(eq(workflowRuns.id, runId), eq(workflowRuns.status, 'waiting')));
    }
  }

  async function notifyCancel(notice: CancelNotice): Promise<void> {
    if (options.onCancel === undefined) return;
    const operation = (async () => {
      try {
        await options.onCancel?.(notice);
      } catch (error) {
        logError(`[local-workflow] onCancel failed for ${notice.runId}`, error);
      }
    })();
    await trackOp(operation);
  }

  async function notifyTerminalCleanup(notice: TerminalCleanupNotice): Promise<void> {
    if (options.onTerminalCleanup === undefined) return;
    const operation = (async () => {
      try {
        await options.onTerminalCleanup?.(notice);
      } catch (error) {
        logError(`[local-workflow] onTerminalCleanup failed for ${notice.runId}`, error);
      }
    })();
    await trackOp(operation);
  }

  async function notifyTerminalCleanups(notices: readonly TerminalCleanupNotice[]): Promise<void> {
    for (const notice of notices) await notifyTerminalCleanup(notice);
  }

  async function notifyCancellations(notices: readonly CancelNotice[]): Promise<void> {
    for (const notice of notices) {
      await notifyCancel(notice);
      await notifyTerminalCleanup({
        functionId: notice.functionId,
        runId: notice.runId,
        triggerEvent: notice.triggerEvent,
        reason: notice.reason,
      });
    }
  }

  async function insertRunInTransaction(
    tx: RepositoryDb,
    fn: RegisteredFunction,
    params: {
      triggerEventId: string | null;
      triggerEventName: string;
      eventData: unknown;
      nowMs: number;
    },
  ): Promise<string | null> {
    const triggerEvent: WorkflowEvent = {
      name: params.triggerEventName,
      data: params.eventData,
      ...(params.triggerEventId === null ? {} : { id: params.triggerEventId }),
      ts: params.nowMs,
    };
    const concurrencyKey = computeConcurrencyKey(fn.config, triggerEvent);
    const createdAt = dateAt(params.nowMs);
    const inserted = await tx
      .insert(workflowRuns)
      .values({
        id: randomUUID(),
        functionId: fn.id,
        triggerEventId: params.triggerEventId,
        triggerEventName: params.triggerEventName,
        eventData: normalizeEventData(params.eventData),
        concurrencyKey,
        status: 'pending',
        attempts: 0,
        maxRetries: fn.config.retries ?? 2,
        nextRunAt: createdAt,
        createdAt,
        updatedAt: createdAt,
      })
      .onConflictDoNothing()
      .returning({ id: workflowRuns.id });
    return inserted[0]?.id ?? null;
  }

  /**
   * Dispatch one persisted event inside the caller's short transaction. Only database
   * mutations happen here; `onCancel` / terminal hooks run after commit.
   */
  async function dispatchEventInTransaction(
    tx: RepositoryDb,
    eventRow: WorkflowEventRow,
    nowMs: number,
  ): Promise<DispatchEffects> {
    const event: WorkflowEvent = {
      name: eventRow.name,
      data: eventRow.data,
      ...(eventRow.dedupeKey === null ? {} : { id: eventRow.dedupeKey }),
      ts: eventRow.ts,
    };
    const eventDate = dateAt(nowMs);
    const cancellations: CancelNotice[] = [];
    const replayRunIds: string[] = [];

    // 1. cancelOn runs whose trigger event and the incoming event satisfy the rule.
    for (const fn of functions.values()) {
      const rules = (fn.config.cancelOn ?? []).filter((rule) => rule.event === event.name);
      if (rules.length === 0) continue;
      const candidates = await tx
        .select()
        .from(workflowRuns)
        .where(
          and(
            eq(workflowRuns.functionId, fn.id),
            inArray(workflowRuns.status, ['pending', 'running', 'waiting']),
          ),
        )
        .for('update');
      for (const candidate of candidates) {
        const triggerEvent = eventFromRunRow(candidate);
        const matched = rules.some((rule) => {
          if (rule.match !== undefined && !matchesPath(event, triggerEvent, rule.match)) {
            return false;
          }
          if (rule.if !== undefined) {
            try {
              if (!evaluateConditionExpression(rule.if, { async: event, event: triggerEvent })) {
                return false;
              }
            } catch (error) {
              logError(`[local-workflow] invalid cancelOn condition for ${fn.id}`, error);
              return false;
            }
          }
          return true;
        });
        if (!matched) continue;
        const updated = await tx
          .update(workflowRuns)
          .set({
            status: 'cancelled',
            cancelReason: `cancelOn:${event.name}`,
            finishedAt: eventDate,
            updatedAt: eventDate,
            leaseOwner: null,
            leaseExpiresAt: null,
          })
          .where(
            and(
              eq(workflowRuns.id, candidate.id),
              inArray(workflowRuns.status, ['pending', 'running', 'waiting']),
            ),
          )
          .returning({ id: workflowRuns.id });
        if (updated.length === 0) continue;
        await tx
          .update(workflowWaits)
          .set({ status: 'cancelled', resolvedAt: eventDate })
          .where(
            and(eq(workflowWaits.runId, candidate.id), eq(workflowWaits.status, 'waiting')),
          );
        cancellations.push({
          functionId: fn.id,
          runId: candidate.id,
          event,
          triggerEvent,
          reason: `cancelOn:${event.name}`,
        });
      }
    }

    // 2. Match live, unexpired wait rows atomically; expired waits are never matched.
    const waiting = await tx
      .select({ wait: workflowWaits, run: workflowRuns })
      .from(workflowWaits)
      .innerJoin(workflowRuns, eq(workflowRuns.id, workflowWaits.runId))
      .where(
        and(
          eq(workflowWaits.status, 'waiting'),
          eq(workflowWaits.eventName, event.name),
          gt(workflowWaits.expiresAt, eventDate),
        ),
      )
      .for('update');
    for (const entry of waiting) {
      if (!['waiting', 'pending'].includes(entry.run.status)) continue;
      const triggerEvent = eventFromRunRow(entry.run);
      if (entry.wait.conditionIf !== null) {
        let matched = false;
        try {
          matched = evaluateConditionExpression(entry.wait.conditionIf, {
            async: event,
            event: triggerEvent,
          });
        } catch (error) {
          logError(
            `[local-workflow] failed to evaluate wait condition for ${entry.run.id}/${entry.wait.stepId}`,
            error,
          );
          matched = false;
        }
        if (!matched) continue;
      }
      const updatedWait = await tx
        .update(workflowWaits)
        .set({
          status: 'matched',
          matchedEventId: eventRow.id,
          matchedEvent: event,
          resolvedAt: eventDate,
        })
        .where(
          and(
            eq(workflowWaits.runId, entry.wait.runId),
            eq(workflowWaits.stepId, entry.wait.stepId),
            eq(workflowWaits.status, 'waiting'),
            gt(workflowWaits.expiresAt, eventDate),
          ),
        )
        .returning({ runId: workflowWaits.runId });
      if (updatedWait.length === 0) continue;
      const activeInvocation = active.get(entry.run.id);
      if (
        activeInvocation !== undefined &&
        !activeInvocation.aborted &&
        !stopping
      ) {
        // The parked invocation may still be draining a sibling step. Keep its lease and
        // row intact so that sibling can memoize; the caller applies replayRequested only
        // after this transaction commits, so a rollback cannot leave a false wake.
        replayRunIds.push(entry.run.id);
      } else {
        await tx
          .update(workflowRuns)
          .set({
            status: 'pending',
            nextRunAt: eventDate,
            updatedAt: eventDate,
            leaseOwner: null,
            leaseExpiresAt: null,
          })
          .where(
            and(
              eq(workflowRuns.id, entry.run.id),
              inArray(workflowRuns.status, ['waiting', 'pending']),
            ),
          );
      }
    }

    // 3. Trigger matching event-triggered functions.
    for (const fn of functions.values()) {
      const triggers = eventTriggers(fn.config).filter((trigger) => trigger.event === event.name);
      if (triggers.length === 0) continue;
      const allowed = triggers.some((trigger) => {
        if (trigger.if === undefined) return true;
        try {
          return evaluateConditionExpression(trigger.if, { async: event, event });
        } catch (error) {
          logError(`[local-workflow] invalid trigger condition for ${fn.id}`, error);
          return false;
        }
      });
      if (!allowed) continue;
      // A late outbox delivery must not resurrect a business run that already reached a
      // terminal state (N02). Check the owning row in this same short transaction and, when
      // terminal, only consume the event below — never create a workflow run.
      if (event.name === RUN_REQUESTED_EVENT) {
        const payload = event.data;
        const businessRunId =
          payload !== null && typeof payload === 'object'
            ? (payload as Record<string, unknown>)['runId']
            : undefined;
        if (typeof businessRunId === 'string' && businessRunId !== '') {
          const terminal = await tx
            .select({ id: runsTable.id })
            .from(runsTable)
            .where(
              and(
                eq(runsTable.id, businessRunId),
                inArray(runsTable.status, ['succeeded', 'failed', 'aborted']),
              ),
            )
            .limit(1);
          if (terminal.length > 0) continue;
        }
      }
      await insertRunInTransaction(tx, fn, {
        triggerEventId: eventRow.id,
        triggerEventName: event.name,
        eventData: event.data,
        nowMs,
      });
    }

    await tx
      .update(workflowEvents)
      .set({ dispatchedAt: eventDate })
      .where(and(eq(workflowEvents.id, eventRow.id), isNull(workflowEvents.dispatchedAt)));

    return { cancellations, replayRunIds };
  }

  /** Persist an event in the caller's transaction without dispatching it (transactional outbox). */
  async function enqueueEventInTransaction(
    tx: RepositoryDb,
    event: WorkflowEvent,
  ): Promise<void> {
    if (event === null || typeof event !== 'object') {
      throw new Error('workflow event must be an object');
    }
    if (typeof event.name !== 'string' || event.name.trim() === '') {
      throw new Error('workflow event name must be a non-empty string');
    }
    const nowMs = now();
    const tsMs = normalizeEventTimestamp(event.ts, nowMs);
    const eventId = event.id ?? randomUUID();
    await tx
      .insert(workflowEvents)
      .values({
        id: eventId,
        name: event.name,
        data: normalizeEventData(event.data),
        ts: tsMs,
        dedupeKey: event.id ?? null,
        createdAt: dateAt(nowMs),
        dispatchedAt: null,
      })
      .onConflictDoNothing();
  }

  async function dispatchStoredEvent(eventRowId: string, nowMs: number): Promise<CancelNotice[]> {
    const effects = await db.transaction(async (tx) => {
      const rows = await tx
        .select()
        .from(workflowEvents)
        .where(eq(workflowEvents.id, eventRowId))
        .limit(1)
        .for('update');
      const row = rows[0];
      if (row === undefined || row.dispatchedAt !== null || row.ts > nowMs) {
        return { cancellations: [], replayRunIds: [] } satisfies DispatchEffects;
      }
      return await dispatchEventInTransaction(tx, row, nowMs);
    });
    await applyReplayRequested(effects.replayRunIds);
    return effects.cancellations;
  }

  async function dispatchDueDelayedEvents(
    nowMs: number,
    outerCancellations?: CancelNotice[],
  ): Promise<CancelNotice[]> {
    const cancellations = outerCancellations ?? [];
    for (;;) {
      const due = await db
        .select({ id: workflowEvents.id })
        .from(workflowEvents)
        .where(and(isNull(workflowEvents.dispatchedAt), lte(workflowEvents.ts, nowMs)))
        .orderBy(asc(workflowEvents.ts), asc(workflowEvents.createdAt), asc(workflowEvents.id))
        .limit(100);
      if (due.length === 0) break;
      for (const entry of due) {
        const eventCancels = await dispatchStoredEvent(entry.id, nowMs);
        abortInvocationsForNotices(eventCancels);
        cancellations.push(...eventCancels);
      }
      if (due.length < 100) break;
    }
    return cancellations;
  }

  async function sweepExpiredWaits(nowMs: number): Promise<void> {
    const expired = await db
      .select({ runId: workflowWaits.runId, stepId: workflowWaits.stepId })
      .from(workflowWaits)
      .where(
        and(eq(workflowWaits.status, 'waiting'), lte(workflowWaits.expiresAt, dateAt(nowMs))),
      );
    for (const wait of expired) {
      const replayRunId = await db.transaction(async (tx): Promise<string | null> => {
        const updated = await tx
          .update(workflowWaits)
          .set({ status: 'timed_out', resolvedAt: dateAt(nowMs) })
          .where(
            and(
              eq(workflowWaits.runId, wait.runId),
              eq(workflowWaits.stepId, wait.stepId),
              eq(workflowWaits.status, 'waiting'),
              lte(workflowWaits.expiresAt, dateAt(nowMs)),
            ),
          )
          .returning({ runId: workflowWaits.runId });
        if (updated.length === 0) return null;
        const activeInvocation = active.get(wait.runId);
        if (
          activeInvocation !== undefined &&
          !activeInvocation.aborted &&
          !stopping
        ) {
          return wait.runId;
        }
        await tx
          .update(workflowRuns)
          .set({
            status: 'pending',
            nextRunAt: dateAt(nowMs),
            updatedAt: dateAt(nowMs),
            leaseOwner: null,
            leaseExpiresAt: null,
          })
          .where(
            and(eq(workflowRuns.id, wait.runId), eq(workflowRuns.status, 'waiting')),
          );
        return null;
      });
      if (replayRunId !== null) await applyReplayRequested([replayRunId]);
    }
  }

  async function recoverRunningRow(
    row: WorkflowRunRow,
    nowMs: number,
    reason: string,
  ): Promise<{ outcome: 'retried' | 'failed' | 'skipped'; failedRow?: WorkflowRunRow }> {
    return await db.transaction(async (tx) => {
      const nextAttempts = row.attempts + 1;
      if (nextAttempts <= row.maxRetries) {
        const updated = await tx
          .update(workflowRuns)
          .set({
            status: 'pending',
            attempts: nextAttempts,
            nextRunAt: dateAt(nowMs),
            leaseOwner: null,
            leaseExpiresAt: null,
            updatedAt: dateAt(nowMs),
          })
          .where(and(eq(workflowRuns.id, row.id), eq(workflowRuns.status, 'running')))
          .returning({ id: workflowRuns.id });
        return { outcome: updated.length > 0 ? 'retried' : 'skipped' };
      }
      const updated = await tx
        .update(workflowRuns)
        .set({
          status: 'failed',
          attempts: nextAttempts,
          lastError: safeScrubError(reason),
          finishedAt: dateAt(nowMs),
          leaseOwner: null,
          leaseExpiresAt: null,
          updatedAt: dateAt(nowMs),
        })
        .where(and(eq(workflowRuns.id, row.id), eq(workflowRuns.status, 'running')))
        .returning();
      const failedRow = updated[0];
      if (failedRow === undefined) return { outcome: 'skipped' };
      await tx
        .update(workflowWaits)
        .set({ status: 'cancelled', resolvedAt: dateAt(nowMs) })
        .where(
          and(eq(workflowWaits.runId, row.id), eq(workflowWaits.status, 'waiting')),
        );
      return { outcome: 'failed', failedRow };
    });
  }

  async function recoverExpiredLeases(nowMs: number): Promise<WorkflowRunRow[]> {
    const expired = await db
      .select()
      .from(workflowRuns)
      .where(
        and(
          eq(workflowRuns.status, 'running'),
          lte(workflowRuns.leaseExpiresAt, dateAt(nowMs)),
        ),
      );
    const failed: WorkflowRunRow[] = [];
    for (const row of expired) {
      if (row.leaseOwner === instanceId) continue;
      const result = await recoverRunningRow(row, nowMs, 'workflow run lease expired');
      if (result.outcome === 'failed' && result.failedRow !== undefined) failed.push(result.failedRow);
    }
    return failed;
  }

  async function repairWaitingRun(run: WorkflowRunRow, nowMs: number): Promise<void> {
    await db.transaction(async (tx) => {
      const waits = await tx
        .select({
          status: workflowWaits.status,
          expiresAt: workflowWaits.expiresAt,
        })
        .from(workflowWaits)
        .where(eq(workflowWaits.runId, run.id));
      const liveWaiting = waits.filter((wait) => wait.status === 'waiting');
      if (liveWaiting.length === 0) {
        await tx
          .update(workflowRuns)
          .set({
            status: 'pending',
            nextRunAt: dateAt(nowMs),
            leaseOwner: null,
            leaseExpiresAt: null,
            updatedAt: dateAt(nowMs),
          })
          .where(and(eq(workflowRuns.id, run.id), eq(workflowRuns.status, 'waiting')));
        return;
      }
      const hasExpired = liveWaiting.some((wait) => wait.expiresAt.getTime() <= nowMs);
      if (!hasExpired) return;
      await tx
        .update(workflowWaits)
        .set({ status: 'timed_out', resolvedAt: dateAt(nowMs) })
        .where(
          and(
            eq(workflowWaits.runId, run.id),
            eq(workflowWaits.status, 'waiting'),
            lte(workflowWaits.expiresAt, dateAt(nowMs)),
          ),
        );
      await tx
        .update(workflowRuns)
        .set({
          status: 'pending',
          nextRunAt: dateAt(nowMs),
          leaseOwner: null,
          leaseExpiresAt: null,
          updatedAt: dateAt(nowMs),
        })
        .where(and(eq(workflowRuns.id, run.id), eq(workflowRuns.status, 'waiting')));
    });
  }

  async function recoverOrphanedWaiting(nowMs: number): Promise<void> {
    const waitingRuns = await db
      .select()
      .from(workflowRuns)
      .where(eq(workflowRuns.status, 'waiting'));
    for (const run of waitingRuns) {
      if (stopping || active.has(run.id)) continue;
      await repairWaitingRun(run, nowMs);
    }
  }

  async function recoverOnStartup(nowMs: number): Promise<StartupRecovery> {
    const recovery: StartupRecovery = { cancellations: [], cleanupNotices: [] };

    // 1. Do not replay workflow runs whose business run already reached a terminal state.
    const candidates = await db
      .select()
      .from(workflowRuns)
      .where(
        and(
          inArray(workflowRuns.status, ['pending', 'running', 'waiting']),
          eq(workflowRuns.triggerEventName, RUN_REQUESTED_EVENT),
        ),
      );
    const byBusinessRun = new Map<string, WorkflowRunRow[]>();
    for (const candidate of candidates) {
      const data = candidate.eventData;
      if (data === null || typeof data !== 'object') continue;
      const runId = (data as Record<string, unknown>)['runId'];
      if (typeof runId !== 'string' || runId === '') continue;
      const list = byBusinessRun.get(runId) ?? [];
      list.push(candidate);
      byBusinessRun.set(runId, list);
    }
    const businessRunIds = [...byBusinessRun.keys()];
    if (businessRunIds.length > 0) {
      const terminal = await db
        .select({ id: runsTable.id })
        .from(runsTable)
        .where(
          and(
            inArray(runsTable.id, businessRunIds),
            inArray(runsTable.status, ['succeeded', 'failed', 'aborted']),
          ),
        );
      for (const row of terminal) {
        for (const candidate of byBusinessRun.get(row.id) ?? []) {
          const cancelled = await db.transaction(async (tx) => {
            const updated = await tx
              .update(workflowRuns)
              .set({
                status: 'cancelled',
                cancelReason: 'run_already_terminal',
                finishedAt: dateAt(nowMs),
                updatedAt: dateAt(nowMs),
                leaseOwner: null,
                leaseExpiresAt: null,
              })
              .where(
                and(
                  eq(workflowRuns.id, candidate.id),
                  inArray(workflowRuns.status, ['pending', 'running', 'waiting']),
                ),
              )
              .returning({ id: workflowRuns.id });
            if (updated.length === 0) return false;
            await tx
              .update(workflowWaits)
              .set({ status: 'cancelled', resolvedAt: dateAt(nowMs) })
              .where(
                and(
                  eq(workflowWaits.runId, candidate.id),
                  eq(workflowWaits.status, 'waiting'),
                ),
              );
            return true;
          });
          if (cancelled) {
            recovery.cleanupNotices.push({
              functionId: candidate.functionId,
              runId: candidate.id,
              triggerEvent: eventFromRunRow(candidate),
              reason: 'run_already_terminal',
            });
          }
        }
      }
    }

    // 2. Repair waiting runs that have no live open wait (or whose wait expired).
    await recoverOrphanedWaiting(nowMs);

    await sweepExpiredWaits(nowMs);

    // 3. Recover runs left in `running` by a dead process (or a previous graceful stop).
    const running = await db
      .select()
      .from(workflowRuns)
      .where(eq(workflowRuns.status, 'running'));
    for (const row of running) {
      const result = await recoverRunningRow(
        row,
        nowMs,
        'process restarted while workflow run was executing',
      );
      if (result.outcome === 'failed' && result.failedRow !== undefined) {
        recovery.cleanupNotices.push({
          functionId: result.failedRow.functionId,
          runId: result.failedRow.id,
          triggerEvent: eventFromRunRow(result.failedRow),
          reason: 'failed',
        });
      }
    }
    return recovery;
  }

  async function processCron(nowMs: number): Promise<void> {
    for (const fn of functions.values()) {
      for (const cronExpr of triggerCrons(fn.config)) {
        const parsed = getParsedCron(cronExpr);
        await db.transaction(async (tx) => {
          const existing = await tx
            .select()
            .from(workflowCronTicks)
            .where(
              and(
                eq(workflowCronTicks.functionId, fn.id),
                eq(workflowCronTicks.cronExpr, cronExpr),
              ),
            )
            .limit(1)
            .for('update');
          const row = existing[0];
          if (row === undefined) {
            const nextSlot = nextCronSlotMs(parsed, nowMs);
            await tx
              .insert(workflowCronTicks)
              .values({
                functionId: fn.id,
                cronExpr,
                lastSlotTs: 0,
                nextSlotTs: nextSlot,
                updatedAt: dateAt(nowMs),
              })
              .onConflictDoNothing();
            return;
          }
          if (nowMs < row.nextSlotTs) return;
          // At most one catch-up run per tick/startup even if many slots elapsed while closed.
          const slotTs = row.nextSlotTs;
          const nextSlot = nextCronSlotMs(parsed, nowMs);
          await insertRunInTransaction(tx, fn, {
            triggerEventId: `cron:${fn.id}:${slotTs}`,
            triggerEventName: `cron:${cronExpr}`,
            eventData: {},
            nowMs,
          });
          await tx
            .update(workflowCronTicks)
            .set({ lastSlotTs: slotTs, nextSlotTs: nextSlot, updatedAt: dateAt(nowMs) })
            .where(
              and(
                eq(workflowCronTicks.functionId, fn.id),
                eq(workflowCronTicks.cronExpr, cronExpr),
                eq(workflowCronTicks.nextSlotTs, slotTs),
              ),
            );
        });
      }
    }
  }

  function concurrencyAllows(
    config: WorkflowFunctionConfig,
    candidate: WorkflowRunRow,
    runningRows: Array<{ triggerEventName: string; eventData: unknown; triggerEventId: string | null; createdAt: Date }>,
  ): boolean {
    const limits = normalizeConcurrency(config);
    if (limits.length === 0) return true;
    const candidateEvent = eventFromRunRow(candidate);
    for (const limit of limits) {
      let count = 0;
      let candidateKey: string | null = null;
      if (limit.key !== undefined) {
        try {
          candidateKey = keyToString(evaluateKeyExpression(limit.key, candidateEvent));
        } catch {
          candidateKey = null;
        }
      }
      for (const row of runningRows) {
        if (limit.key === undefined) {
          count += 1;
          continue;
        }
        let rowKey: string | null;
        try {
          rowKey = keyToString(evaluateKeyExpression(limit.key, eventFromRunRow(row)));
        } catch {
          rowKey = null;
        }
        if (rowKey === candidateKey) count += 1;
      }
      if (count >= limit.limit) return false;
    }
    return true;
  }

  function createInvocation(runRow: WorkflowRunRow): InvocationState {
    let resolveTermination!: (reason: SuspensionReason) => void;
    const termination = new Promise<SuspensionReason>((resolve) => {
      resolveTermination = resolve;
    });
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    return {
      runRow,
      invocationId: randomUUID(),
      controller: new AbortController(),
      termination,
      resolveTermination,
      done,
      resolveDone,
      suspended: false,
      aborted: false,
      terminationReason: undefined,
      launched: false,
      heartbeat: undefined,
      inFlightSteps: new Set(),
      stepMissInflight: new Map(),
      replayRequested: false,
    };
  }

  function registerInvocation(runRow: WorkflowRunRow): InvocationState {
    const inv = createInvocation(runRow);
    active.set(runRow.id, inv);
    trackOp(inv.done);
    return inv;
  }

  async function claimRuns(nowMs: number): Promise<InvocationState[]> {
    const claimed: InvocationState[] = [];
    try {
    let runningCount = (
      await db
        .select({ id: workflowRuns.id })
        .from(workflowRuns)
        .where(eq(workflowRuns.status, 'running'))
    ).length;
    while (!stopping && runningCount < maxConcurrentRuns) {
      let cursor: { nextRunAt: Date; createdAt: Date; id: string } | undefined;
      let claimedInPass = false;
      while (!stopping && runningCount < maxConcurrentRuns) {
        const scope = [eq(workflowRuns.status, 'pending'), lte(workflowRuns.nextRunAt, dateAt(nowMs))];
        if (cursor !== undefined) {
          scope.push(
            or(
              gt(workflowRuns.nextRunAt, cursor.nextRunAt),
              and(
                eq(workflowRuns.nextRunAt, cursor.nextRunAt),
                or(
                  gt(workflowRuns.createdAt, cursor.createdAt),
                  and(
                    eq(workflowRuns.createdAt, cursor.createdAt),
                    gt(workflowRuns.id, cursor.id),
                  ),
                ),
              ),
            )!,
          );
        }
        const candidates = await db
          .select()
          .from(workflowRuns)
          .where(and(...scope))
          .orderBy(asc(workflowRuns.nextRunAt), asc(workflowRuns.createdAt), asc(workflowRuns.id))
          .limit(50);
        if (candidates.length === 0) break;
        for (const candidate of candidates) {
          if (stopping || runningCount >= maxConcurrentRuns) break;
          cursor = {
            nextRunAt: candidate.nextRunAt,
            createdAt: candidate.createdAt,
            id: candidate.id,
          };
          if (active.has(candidate.id)) continue;
          const fn = functions.get(candidate.functionId);
          if (fn === undefined) continue;
          const runningRows = await db
            .select({
              triggerEventName: workflowRuns.triggerEventName,
              eventData: workflowRuns.eventData,
              triggerEventId: workflowRuns.triggerEventId,
              createdAt: workflowRuns.createdAt,
            })
            .from(workflowRuns)
            .where(
              and(
                eq(workflowRuns.functionId, candidate.functionId),
                eq(workflowRuns.status, 'running'),
              ),
            );
          if (!concurrencyAllows(fn.config, candidate, runningRows)) continue;
          const updated = await db
            .update(workflowRuns)
            .set({
              status: 'running',
              leaseOwner: instanceId,
              leaseExpiresAt: dateAt(nowMs + leaseMs),
              updatedAt: dateAt(nowMs),
            })
            .where(and(eq(workflowRuns.id, candidate.id), eq(workflowRuns.status, 'pending')))
            .returning();
          const claimedRow = updated[0];
          if (claimedRow === undefined) continue;
          claimed.push(registerInvocation(claimedRow));
          runningCount += 1;
          claimedInPass = true;
        }
        if (candidates.length < 50) break;
      }
      if (!claimedInPass) break;
    }
    return claimed;
    } catch (error) {
      // Every registered invocation is already in `claimed`; return it so the caller can
      // launch or finish it instead of leaving an orphaned `inv.done` that deadlocks stop().
      logError('[local-workflow] claimRuns failed after registering invocations', error);
      return claimed;
    }
  }

  async function refreshLease(runId: string): Promise<void> {
    if (stopping) return;
    const operation = (async () => {
      const nowMs = now();
      await db
        .update(workflowRuns)
        .set({ leaseExpiresAt: dateAt(nowMs + leaseMs), updatedAt: dateAt(nowMs) })
        .where(
          and(
            eq(workflowRuns.id, runId),
            inArray(workflowRuns.status, ['running', 'waiting']),
            eq(workflowRuns.leaseOwner, instanceId),
          ),
        );
    })();
    await trackOp(operation);
  }

  function createStepTools(inv: InvocationState): WorkflowStepTools {
    const runRow = inv.runRow;
    const tools: WorkflowTrackableStepTools = {
      [WORKFLOW_TRACK_WORK]: <T>(work: () => Promise<T>): Promise<T> =>
        trackInvocationWork(inv, work),
      async run<T>(stepId: string, fn: () => Promise<T> | T): Promise<T> {
        const parent = stepRunContext.getStore();
        const sameInvocationParent =
          parent !== undefined && parent.invocationId === inv.invocationId ? parent : undefined;
        if (sameInvocationParent?.stepIds.has(stepId) === true) {
          throw new Error(`workflow step.run(${stepId}) called recursively inside itself`);
        }
        const stepContext: StepRunContext = {
          invocationId: inv.invocationId,
          stepIds: new Set([...(sameInvocationParent?.stepIds ?? []), stepId]),
          inTrackedWork: sameInvocationParent?.inTrackedWork ?? false,
        };
        if (isSuspendedOrHalted(inv)) return pendingForever<T>();
        type StepDecision =
          | { kind: 'pending' }
          | { kind: 'value'; value: unknown }
          | { kind: 'promise'; promise: Promise<unknown> };
        let startFn: (() => void) | undefined;
        const decision = await mutex.run<StepDecision>(async () => {
          if (isSuspendedOrHalted(inv)) return { kind: 'pending' };
          const shared = inv.stepMissInflight.get(stepId);
          if (shared !== undefined) return { kind: 'promise', promise: shared };
          const cached = await db
            .select({ output: workflowSteps.output })
            .from(workflowSteps)
            .where(
              and(
                eq(workflowSteps.runId, runRow.id),
                eq(workflowSteps.stepId, stepId),
              ),
            )
            .limit(1);
          const cachedRow = cached[0];
          if (cachedRow !== undefined) {
            return { kind: 'value', value: decodeStepOutput(cachedRow.output) };
          }
          if (isSuspendedOrHalted(inv)) return { kind: 'pending' };

          let resolveBase!: (value: unknown) => void;
          let rejectBase!: (error: unknown) => void;
          const base = new Promise<unknown>((resolve, reject) => {
            resolveBase = resolve;
            rejectBase = reject;
          });
          let execution!: Promise<unknown>;
          execution = base.finally(() => {
            inv.stepMissInflight.delete(stepId);
            inv.inFlightSteps.delete(execution);
          });
          inv.stepMissInflight.set(stepId, execution);
          inv.inFlightSteps.add(execution);

          startFn = () => {
            void (async () => {
              try {
                if (isSuspendedOrHalted(inv)) {
                  resolveBase(undefined);
                  return;
                }
                const result = await stepRunContext.run(stepContext, async () => await fn());
                // Write the memo only after the side effect completed and while the run is
                // still ours: cancelled/stopped/expired invocations must not leave a cache hit.
                await mutex.run(async () => {
                  if (isHalted(inv)) return;
                  if (active.get(runRow.id) !== inv) return;
                  const rows = await db
                    .select({
                      status: workflowRuns.status,
                      leaseOwner: workflowRuns.leaseOwner,
                      leaseExpiresAt: workflowRuns.leaseExpiresAt,
                    })
                    .from(workflowRuns)
                    .where(eq(workflowRuns.id, runRow.id))
                    .limit(1);
                  const current = rows[0];
                  if (
                    current === undefined ||
                    !['running', 'waiting'].includes(current.status) ||
                    current.leaseOwner !== instanceId ||
                    current.leaseExpiresAt === null ||
                    current.leaseExpiresAt.getTime() <= now()
                  ) {
                    return;
                  }
                  await db
                    .insert(workflowSteps)
                    .values({
                      runId: runRow.id,
                      stepId,
                      output: encodeStepOutput(result),
                      status: 'completed',
                      createdAt: dateAt(now()),
                    })
                    .onConflictDoNothing();
                });
                resolveBase(result);
              } catch (error) {
                rejectBase(error);
              }
            })();
          };
          return { kind: 'promise', promise: execution };
        });

        if (decision.kind === 'pending') return pendingForever<T>();
        if (decision.kind === 'value') return decision.value as T;
        startFn?.();
        return (await decision.promise) as T;
      },

      async waitForEvent<TData = unknown>(
        stepId: string,
        waitOptions: {
          event: string;
          timeout: string | number;
          match?: string;
          if?: string;
        },
      ): Promise<WorkflowEvent<TData> | null> {
        const waitContext = stepRunContext.getStore();
        if (
          waitContext !== undefined &&
          waitContext.invocationId === inv.invocationId &&
          (waitContext.stepIds.size > 0 || waitContext.inTrackedWork)
        ) {
          throw new Error('workflow step.waitForEvent cannot be nested inside step.run or tracked work');
        }
        if (isSuspendedOrHalted(inv)) return pendingForever<WorkflowEvent<TData> | null>();
        type WaitDecision =
          | { kind: 'pending' }
          | { kind: 'value'; value: WorkflowEvent<TData> | null }
          | { kind: 'suspended' };
        const decision = await mutex.run<WaitDecision>(async () => {
          if (isSuspendedOrHalted(inv)) return { kind: 'pending' };
          const existingRows = await db
            .select()
            .from(workflowWaits)
            .where(
              and(
                eq(workflowWaits.runId, runRow.id),
                eq(workflowWaits.stepId, stepId),
              ),
            )
            .limit(1);
          const existing = existingRows[0];
          if (existing !== undefined) {
            if (existing.status === 'matched') {
              return {
                kind: 'value',
                value: existing.matchedEvent as WorkflowEvent<TData>,
              };
            }
            if (existing.status === 'timed_out' || existing.status === 'cancelled') {
              return { kind: 'value', value: null };
            }
            const nowMs = now();
            if (existing.expiresAt.getTime() <= nowMs) {
              await db.transaction(async (tx) => {
                await tx
                  .update(workflowWaits)
                  .set({ status: 'timed_out', resolvedAt: dateAt(nowMs) })
                  .where(
                    and(
                      eq(workflowWaits.runId, runRow.id),
                      eq(workflowWaits.stepId, stepId),
                      eq(workflowWaits.status, 'waiting'),
                    ),
                  );
              });
              return { kind: 'value', value: null };
            }
            const marked = await db
              .update(workflowRuns)
              .set({ status: 'waiting', updatedAt: dateAt(nowMs) })
              .where(and(eq(workflowRuns.id, runRow.id), eq(workflowRuns.status, 'running')))
              .returning({ id: workflowRuns.id });
            if (marked.length === 0) return { kind: 'suspended' };
            return { kind: 'suspended' };
          }

          if (typeof waitOptions.event !== 'string' || waitOptions.event.trim() === '') {
            throw new Error('workflow waitForEvent requires a non-empty event name');
          }
          const conditionIf = buildWaitCondition(waitOptions.if, waitOptions.match);
          const timeoutMs = parseDurationMs(waitOptions.timeout);
          const nowMs = now();
          const expiresAt = dateAt(nowMs + timeoutMs);
          await db.transaction(async (tx) => {
            await tx
              .insert(workflowWaits)
              .values({
                runId: runRow.id,
                stepId,
                eventName: waitOptions.event ?? '',
                conditionIf,
                expiresAt,
                status: 'waiting',
                createdAt: dateAt(nowMs),
              })
              .onConflictDoNothing();
            await tx
              .update(workflowRuns)
              .set({ status: 'waiting', updatedAt: dateAt(nowMs) })
              .where(and(eq(workflowRuns.id, runRow.id), eq(workflowRuns.status, 'running')));
          });
          return { kind: 'suspended' };
        });

        if (decision.kind === 'pending') return pendingForever<WorkflowEvent<TData> | null>();
        if (decision.kind === 'value') return decision.value;
        markSuspended(inv);
        return pendingForever<WorkflowEvent<TData> | null>();
      },
    };
    return tools;
  }

  async function handleRunFailure(inv: InvocationState, error: unknown): Promise<void> {
    const message = safeScrubError(error instanceof Error ? error.message : String(error));
    const nowMs = now();
    const nextAttempts = inv.runRow.attempts + 1;
    if (nextAttempts <= inv.runRow.maxRetries) {
      const backoffMs = computeRetryBackoffMs(
        nextAttempts,
        retryBaseBackoffMs,
        retryMaxBackoffMs,
      );
      await db
        .update(workflowRuns)
        .set({
          status: 'pending',
          attempts: nextAttempts,
          nextRunAt: dateAt(nowMs + backoffMs),
          lastError: message,
          leaseOwner: null,
          leaseExpiresAt: null,
          updatedAt: dateAt(nowMs),
        })
        .where(
          and(
            eq(workflowRuns.id, inv.runRow.id),
            eq(workflowRuns.status, 'running'),
            eq(workflowRuns.leaseOwner, instanceId),
          ),
        );
      return;
    }
    const updated = await db
      .update(workflowRuns)
      .set({
        status: 'failed',
        attempts: nextAttempts,
        lastError: message,
        finishedAt: dateAt(nowMs),
        updatedAt: dateAt(nowMs),
        leaseOwner: null,
        leaseExpiresAt: null,
      })
      .where(
        and(
          eq(workflowRuns.id, inv.runRow.id),
          eq(workflowRuns.status, 'running'),
          eq(workflowRuns.leaseOwner, instanceId),
        ),
      )
      .returning({ id: workflowRuns.id });
    if (updated.length === 0) return;
    await db
      .update(workflowWaits)
      .set({ status: 'cancelled', resolvedAt: dateAt(nowMs) })
      .where(
        and(
          eq(workflowWaits.runId, inv.runRow.id),
          eq(workflowWaits.status, 'waiting'),
        ),
      );
    await notifyTerminalCleanup({
      functionId: inv.runRow.functionId,
      runId: inv.runRow.id,
      triggerEvent: eventFromRunRow(inv.runRow),
      reason: 'failed',
    });
  }

  async function finishInvocation(inv: InvocationState): Promise<void> {
    if (inv.heartbeat !== undefined) {
      clearInterval(inv.heartbeat);
      inv.heartbeat = undefined;
    }
    try {
      if (inv.replayRequested && !stopping && !inv.aborted) {
        try {
          await mutex.run(async () => {
            if (active.get(inv.runRow.id) !== inv) return;
            const nowMs = now();
            await db
              .update(workflowRuns)
              .set({
                status: 'pending',
                nextRunAt: dateAt(nowMs),
                leaseOwner: null,
                leaseExpiresAt: null,
                updatedAt: dateAt(nowMs),
              })
              .where(
                and(
                  eq(workflowRuns.id, inv.runRow.id),
                  inArray(workflowRuns.status, ['running', 'waiting']),
                  eq(workflowRuns.leaseOwner, instanceId),
                ),
              );
          });
        } catch (error) {
          // Keep the finally-path from producing an unhandled rejection. The wait is already
          // settled; the next tick's orphan repair sees the waiting row with no open wait and
          // requeues it once the transient SQL failure has cleared (N06).
          logError(`[local-workflow] failed to requeue run ${inv.runRow.id}`, error);
        }
      }
    } finally {
      if (active.get(inv.runRow.id) === inv) active.delete(inv.runRow.id);
      inv.resolveDone();
      if (!stopping) requestTick(true);
    }
  }

  function launch(inv: InvocationState): void {
    if (inv.launched) return;
    inv.launched = true;
    const fn = functions.get(inv.runRow.functionId);
    if (fn === undefined) {
      void finishInvocation(inv);
      return;
    }
    const heartbeatMs = Math.max(10, Math.min(Math.floor(leaseMs / 3), 5_000));
    inv.heartbeat = setInterval(() => {
      if (!stopping && !inv.aborted) {
        void refreshLease(inv.runRow.id).catch(() => undefined);
      }
    }, heartbeatMs);
    inv.heartbeat.unref?.();

    void (async () => {
      try {
        if (stopping || inv.aborted) return;
        const stillValid = await mutex.run(async () => {
          if (stopping || inv.aborted) return false;
          const rows = await db
            .select({ status: workflowRuns.status, leaseOwner: workflowRuns.leaseOwner })
            .from(workflowRuns)
            .where(eq(workflowRuns.id, inv.runRow.id))
            .limit(1);
          const current = rows[0];
          return current?.status === 'running' && current.leaseOwner === instanceId;
        });
        if (!stillValid || stopping || inv.aborted) return;

        const event = eventFromRunRow(inv.runRow);
        const step = createStepTools(inv);
        const context: WorkflowInvocationContext<unknown, unknown> = {
          event,
          step,
          attempt: inv.runRow.attempts + 1,
          runId: inv.runRow.id,
          native: undefined,
        };
        const handlerPromise = Promise.resolve().then(() =>
          stepRunContext.run(
            { invocationId: inv.invocationId, stepIds: new Set(), inTrackedWork: false },
            () => fn.handler(context),
          ),
        );
        const outcome = await Promise.race<
          | { kind: 'completed'; output: unknown }
          | { kind: 'failed'; error: unknown }
          | { kind: 'suspended' }
          | { kind: 'aborted' }
        >([
          handlerPromise.then(
            (output) => ({ kind: 'completed' as const, output }),
            (error) => ({ kind: 'failed' as const, error }),
          ),
          inv.termination.then((reason) => ({ kind: reason }) as { kind: 'suspended' | 'aborted' }),
        ]);

        if (outcome.kind === 'suspended' || outcome.kind === 'aborted') return;
        if (outcome.kind === 'failed') {
          if (stopping || inv.aborted) return;
          await handleRunFailure(inv, outcome.error);
          return;
        }
        if (stopping || inv.aborted) return;
        const nowMs = now();
        await db
          .update(workflowRuns)
          .set({
            status: 'succeeded',
            output: normalizeEventData(outcome.output),
            lastError: null,
            finishedAt: dateAt(nowMs),
            updatedAt: dateAt(nowMs),
            leaseOwner: null,
            leaseExpiresAt: null,
          })
          .where(
            and(
              eq(workflowRuns.id, inv.runRow.id),
              eq(workflowRuns.status, 'running'),
              eq(workflowRuns.leaseOwner, instanceId),
            ),
          );
      } catch (error) {
        logError(`[local-workflow] run ${inv.runRow.id} failed unexpectedly`, error);
      } finally {
        await drainInFlightSteps(inv);
        await finishInvocation(inv);
      }
    })();
  }

  async function tick(): Promise<void> {
    if (stopping) return;
    const cancellations: CancelNotice[] = [];
    const cleanupNotices: TerminalCleanupNotice[] = [];
    const claimed: InvocationState[] = [];
    try {
      await mutex.run(async () => {
        if (stopping) return;
        const nowMs = now();
        const failedLeases = await recoverExpiredLeases(nowMs);
        for (const row of failedLeases) {
          cleanupNotices.push({
            functionId: row.functionId,
            runId: row.id,
            triggerEvent: eventFromRunRow(row),
            reason: 'failed',
          });
        }
        await sweepExpiredWaits(nowMs);
        await recoverOrphanedWaiting(nowMs);
        const delayed = await dispatchDueDelayedEvents(nowMs, cancellations);
        abortInvocationsForNotices(delayed);
        claimed.push(...(await claimRuns(nowMs)));
      });
    } finally {
      // Even if one delayed event throws, notices from earlier committed events must fire.
      await notifyTerminalCleanups(cleanupNotices);
      await notifyCancellations(cancellations);
    }
    for (const inv of claimed) launch(inv);
  }

  function requestTick(immediate: boolean): void {
    if (stopping || !started) return;
    if (tickInFlight !== undefined) {
      tickQueued = true;
      return;
    }
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    timer = setTimeout(() => {
      stepRunContext.exit(() => {
        timer = undefined;
        void runTickSafely();
      });
    }, immediate ? 0 : pollIntervalMs);
    timer.unref?.();
  }

  async function runTickSafely(): Promise<void> {
    if (stopping) return;
    if (tickInFlight !== undefined) {
      tickQueued = true;
      return;
    }
    const current = trackOp(
      (async () => {
        try {
          await tick();
        } catch (error) {
          logError('[local-workflow] scheduler tick failed', error);
        }
      })(),
    );
    tickInFlight = current;
    try {
      await current;
    } finally {
      if (tickInFlight === current) tickInFlight = undefined;
      if (!stopping) {
        if (tickQueued) {
          tickQueued = false;
          requestTick(true);
        } else {
          requestTick(false);
        }
      }
    }
  }

  async function runCronTickSafely(): Promise<void> {
    if (stopping) return;
    await trackOp(
      (async () => {
        try {
          await mutex.run(async () => {
            if (stopping) return;
            await processCron(now());
          });
          requestTick(true);
        } catch (error) {
          logError('[local-workflow] cron tick failed', error);
        }
      })(),
    );
  }

  const runtime: WorkflowRuntime & {
    enqueueEventInTx(tx: RepositoryDb, event: WorkflowEvent): Promise<void>;
  } = {
    kind: 'local',

    async enqueueEventInTx(tx: RepositoryDb, event: WorkflowEvent): Promise<void> {
      await enqueueEventInTransaction(tx, event);
    },

    defineFunction<TEventData = unknown, TOutput = unknown>(
      config: WorkflowFunctionConfig,
      handler: WorkflowFunctionHandler<TEventData, TOutput>,
    ): WorkflowFunctionHandle<TEventData, TOutput> {
      validateFunctionConfig(config);
      if (functions.has(config.id)) {
        throw new Error(`workflow function already registered: ${config.id}`);
      }
      const handle: WorkflowFunctionHandle<TEventData, TOutput> = {
        id: config.id,
        config,
        handler,
      };
      functions.set(config.id, {
        id: config.id,
        config,
        handle: handle as unknown as WorkflowFunctionHandle<unknown, unknown>,
        handler: handler as unknown as WorkflowFunctionHandler<unknown, unknown>,
      });
      return handle;
    },

    async send(
      events: WorkflowEvent | readonly WorkflowEvent[],
    ): Promise<WorkflowSendResult> {
      if (stopping) throw new Error('workflow runtime is stopping; cannot send events');
      return await trackOp(
        (async (): Promise<WorkflowSendResult> => {
          const list: readonly WorkflowEvent[] = Array.isArray(events)
            ? (events as readonly WorkflowEvent[])
            : [events as WorkflowEvent];
          const acceptedIds: string[] = [];
          const cancellations: CancelNotice[] = [];
          let dispatchTouched = false;
          try {
          await mutex.run(async () => {
            if (stopping) throw new Error('workflow runtime is stopping; cannot send events');
            const nowMs = now();
            for (const rawEvent of list) {
              if (rawEvent === null || typeof rawEvent !== 'object') {
                throw new Error('workflow event must be an object');
              }
              if (typeof rawEvent.name !== 'string' || rawEvent.name.trim() === '') {
                throw new Error('workflow event name must be a non-empty string');
              }
              const tsMs = normalizeEventTimestamp(rawEvent.ts, nowMs);
              const eventId = rawEvent.id ?? randomUUID();
              const dedupeKey = rawEvent.id ?? null;
              const createdAt = dateAt(nowMs);
              const effects = await db.transaction(async (tx): Promise<DispatchEffects> => {
                const inserted = await tx
                  .insert(workflowEvents)
                  .values({
                    id: eventId,
                    name: rawEvent.name,
                    data: normalizeEventData(rawEvent.data),
                    ts: tsMs,
                    dedupeKey,
                    createdAt,
                    dispatchedAt: null,
                  })
                  .onConflictDoNothing()
                  .returning();
                const insertedRow = inserted[0];
                if (insertedRow !== undefined) {
                  acceptedIds.push(eventId);
                  if (tsMs <= nowMs) {
                    return await dispatchEventInTransaction(tx, insertedRow, nowMs);
                  }
                  return { cancellations: [], replayRunIds: [] };
                }
                const existing = await tx
                  .select()
                  .from(workflowEvents)
                  .where(eq(workflowEvents.id, eventId))
                  .limit(1)
                  .for('update');
                const existingRow = existing[0];
                if (
                  existingRow !== undefined &&
                  existingRow.dispatchedAt === null &&
                  existingRow.ts <= nowMs
                ) {
                  dispatchTouched = true;
                  return await dispatchEventInTransaction(tx, existingRow, nowMs);
                }
                return { cancellations: [], replayRunIds: [] };
              });
              await applyReplayRequested(effects.replayRunIds);
              abortInvocationsForNotices(effects.cancellations);
              cancellations.push(...effects.cancellations);
            }
          });
          } finally {
            // A later event in the same batch may fail; notices already produced by earlier
            // committed events (and their cancellations) still have to run.
            await notifyCancellations(cancellations);
            if (acceptedIds.length > 0 || dispatchTouched) requestTick(true);
          }
          return { ids: acceptedIds };
        })(),
      );
    },

    async start(): Promise<void> {
      if (started && !stopping) return;
      stopping = false;
      started = true;
      const cancellations: CancelNotice[] = [];
      let cleanupNotices: TerminalCleanupNotice[] = [];
      try {
        await mutex.run(async () => {
          const recovery = await recoverOnStartup(now());
          cancellations.push(...recovery.cancellations);
          cleanupNotices.push(...recovery.cleanupNotices);
          const nowMs = now();
          const delayed = await dispatchDueDelayedEvents(nowMs, cancellations);
          abortInvocationsForNotices(delayed);
          await processCron(nowMs);
        });
      } finally {
        await notifyTerminalCleanups(cleanupNotices);
        cleanupNotices = [];
        await notifyCancellations(cancellations);
      }
      if (options.onRecoverStuckState !== undefined) {
        const recover = (async () => {
          try {
            await options.onRecoverStuckState?.();
          } catch (error) {
            logError('[local-workflow] onRecoverStuckState failed', error);
          }
        })();
        await trackOp(recover);
      }
      if (cronTimer !== undefined) clearInterval(cronTimer);
      cronTimer = setInterval(() => {
        if (!stopping) void runCronTickSafely();
      }, Math.max(1, cronTickIntervalMs));
      cronTimer.unref?.();
      requestTick(true);
    },

    async stop(): Promise<void> {
      if (!started && !stopping) return;
      stopping = true;
      started = false;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (cronTimer !== undefined) {
        clearInterval(cronTimer);
        cronTimer = undefined;
      }
      tickQueued = false;
      for (const inv of [...active.values()]) abortInvocation(inv);
      while (inFlightOps.size > 0) {
        const operations = [...inFlightOps];
        await Promise.allSettled(operations);
        await Promise.resolve();
      }
      await mutex.run(async () => undefined);
    },

    registerServe(_registration: WorkflowServeRegistration): (request: Request) => Response {
      return () =>
        new Response(JSON.stringify({ ok: true, kind: 'local' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
    },
  };

  return runtime;
}

/** Re-exported for callers that build typed handle lists for `registerServe`. */
export type { ErasedWorkflowFunctionHandle };
