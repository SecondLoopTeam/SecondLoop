import { randomUUID } from 'node:crypto';
import { and, asc, eq, inArray, lte, sql } from 'drizzle-orm';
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
import { RUN_REQUESTED_EVENT } from './inngest.js';

/**
 * Issue #181: in-process persistent workflow scheduler.
 *
 * The engine mirrors the Inngest replay model the control plane already depends on:
 * every invocation runs the function handler from the top, `step.run` results are memoized in
 * `workflow_steps`, and `step.waitForEvent` suspends by throwing an internal `SuspendSignal`
 * after persisting the wait. `send` persists the event, matches already-waiting rows, cancels
 * matching runs, and creates function runs; a poller claims due runs under leases.
 *
 * All state transitions are short single-statement database operations (or small sequential
 * queries under an in-process async mutex). No transaction is ever held across a handler,
 * external I/O or a timer, which keeps the PGlite single-connection runtime unblocked.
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
  onRecoverStuckState?: () => Promise<void> | void;
  scrubError?: (message: string) => string;
}

interface ConditionContext {
  async?: unknown;
  event?: unknown;
}

type ParsedOperand =
  | { kind: 'literal'; value: unknown }
  | { kind: 'path'; root: 'async' | 'event'; segments: string[] };

type ParsedComparison = {
  left: ParsedOperand;
  right: ParsedOperand;
  operator: '==' | '!=';
};

class SuspendSignal extends Error {
  constructor() {
    super('workflow suspended');
    this.name = 'SuspendSignal';
  }
}

const SUSPEND = new SuspendSignal();

const PATH_SEGMENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/u;
const NUMBER_LITERAL = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/u;
const DURATION_PATTERN = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/u;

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
    if (segments.some((segment) => !PATH_SEGMENT.test(segment))) {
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
    if (current === null || current === undefined || typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

function resolveOperand(operand: ParsedOperand, context: ConditionContext): unknown {
  if (operand.kind === 'literal') return operand.value;
  return resolveSegments(operand.root === 'async' ? context.async : context.event, operand.segments);
}

function valuesEqual(left: unknown, right: unknown): boolean {
  const normalizedLeft = left === undefined ? null : left;
  const normalizedRight = right === undefined ? null : right;
  return normalizedLeft === normalizedRight;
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
  if (segments.some((segment) => !PATH_SEGMENT.test(segment))) {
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
  if (value === undefined || value === null) return null;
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
  const scrubError = options.scrubError ?? ((message: string) => message);

  const functions = new Map<string, RegisteredFunction>();
  const active = new Map<string, { controller: AbortController; promise: Promise<void> }>();
  const mutex = new AsyncMutex();
  const processedDelayedEventIds = new Set<string>();
  const parsedCronCache = new Map<string, ParsedCronExpression>();

  let stopping = false;
  let started = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cronTimer: ReturnType<typeof setInterval> | undefined;
  let tickInFlight: Promise<void> | undefined;
  let tickQueued = false;

  const dateAt = (ms: number): Date => new Date(ms);

  function logError(message: string, error: unknown): void {
    logger.error?.(
      `${message}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  function getParsedCron(expression: string): ParsedCronExpression {
    const cached = parsedCronCache.get(expression);
    if (cached !== undefined) return cached;
    const parsed = parseCronExpression(expression);
    parsedCronCache.set(expression, parsed);
    return parsed;
  }

  function safeScrubError(message: string): string {
    try {
      return scrubError(message);
    } catch {
      return message;
    }
  }

  async function notifyCancel(notice: CancelNotice): Promise<void> {
    if (options.onCancel === undefined) return;
    try {
      await options.onCancel(notice);
    } catch (error) {
      logError(`[local-workflow] onCancel failed for ${notice.runId}`, error);
    }
  }

  async function insertRunLocked(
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
    const inserted = await db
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

  async function dispatchEventLocked(params: {
    event: WorkflowEvent;
    triggerEventId: string | null;
    eventRowId: string;
    nowMs: number;
  }): Promise<CancelNotice[]> {
    const { event, triggerEventId, eventRowId, nowMs } = params;
    const cancellations: CancelNotice[] = [];

    // 1. cancelOn runs whose trigger event and the incoming event satisfy the rule.
    for (const fn of functions.values()) {
      const rules = (fn.config.cancelOn ?? []).filter((rule) => rule.event === event.name);
      if (rules.length === 0) continue;
      const candidates = await db
        .select()
        .from(workflowRuns)
        .where(
          and(
            eq(workflowRuns.functionId, fn.id),
            inArray(workflowRuns.status, ['pending', 'running', 'waiting']),
          ),
        );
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
        const updated = await db
          .update(workflowRuns)
          .set({
            status: 'cancelled',
            cancelReason: `cancelOn:${event.name}`,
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
        if (updated.length === 0) continue;
        await db
          .update(workflowWaits)
          .set({ status: 'cancelled', resolvedAt: dateAt(nowMs) })
          .where(
            and(eq(workflowWaits.runId, candidate.id), eq(workflowWaits.status, 'waiting')),
          );
        const activeRun = active.get(candidate.id);
        activeRun?.controller.abort();
        cancellations.push({
          functionId: fn.id,
          runId: candidate.id,
          event,
          triggerEvent,
          reason: `cancelOn:${event.name}`,
        });
      }
    }

    // 2. Wait rows already in `waiting` when the event arrives (never late-created waits).
    const waiting = await db
      .select({ wait: workflowWaits, run: workflowRuns })
      .from(workflowWaits)
      .innerJoin(workflowRuns, eq(workflowRuns.id, workflowWaits.runId))
      .where(
        and(eq(workflowWaits.status, 'waiting'), eq(workflowWaits.eventName, event.name)),
      );
    for (const entry of waiting) {
      if (entry.run.status === 'cancelled') continue;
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
      const updatedWait = await db
        .update(workflowWaits)
        .set({
          status: 'matched',
          matchedEventId: eventRowId,
          matchedEvent: event,
          resolvedAt: dateAt(nowMs),
        })
        .where(
          and(
            eq(workflowWaits.runId, entry.wait.runId),
            eq(workflowWaits.stepId, entry.wait.stepId),
            eq(workflowWaits.status, 'waiting'),
          ),
        )
        .returning({ runId: workflowWaits.runId });
      if (updatedWait.length === 0) continue;
      await db
        .update(workflowRuns)
        .set({
          status: 'pending',
          nextRunAt: dateAt(nowMs),
          updatedAt: dateAt(nowMs),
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
      await insertRunLocked(fn, {
        triggerEventId,
        triggerEventName: event.name,
        eventData: event.data,
        nowMs,
      });
    }

    return cancellations;
  }

  async function notifyCancellations(cancellations: readonly CancelNotice[]): Promise<void> {
    for (const cancellation of cancellations) await notifyCancel(cancellation);
  }

  async function sweepExpiredWaitsLocked(nowMs: number): Promise<void> {
    const expired = await db
      .select({ runId: workflowWaits.runId, stepId: workflowWaits.stepId })
      .from(workflowWaits)
      .where(
        and(eq(workflowWaits.status, 'waiting'), lte(workflowWaits.expiresAt, dateAt(nowMs))),
      );
    for (const wait of expired) {
      const updated = await db
        .update(workflowWaits)
        .set({ status: 'timed_out', resolvedAt: dateAt(nowMs) })
        .where(
          and(
            eq(workflowWaits.runId, wait.runId),
            eq(workflowWaits.stepId, wait.stepId),
            eq(workflowWaits.status, 'waiting'),
          ),
        )
        .returning({ runId: workflowWaits.runId });
      if (updated.length === 0) continue;
      await db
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
    }
  }

  async function selectDelayedDueEventsLocked(nowMs: number): Promise<WorkflowEventRow[]> {
    return await db
      .select()
      .from(workflowEvents)
      .where(
        and(
          lte(workflowEvents.ts, nowMs),
          sql`${workflowEvents.ts} > (extract(epoch from ${workflowEvents.createdAt}) * 1000)`,
        ),
      )
      .orderBy(asc(workflowEvents.ts), asc(workflowEvents.id))
      .limit(100);
  }

  async function dispatchDueDelayedEventsLocked(nowMs: number): Promise<CancelNotice[]> {
    const cancellations: CancelNotice[] = [];
    const dueEvents = await selectDelayedDueEventsLocked(nowMs);
    for (const row of dueEvents) {
      if (processedDelayedEventIds.has(row.id)) continue;
      processedDelayedEventIds.add(row.id);
      const logicalEvent: WorkflowEvent = {
        name: row.name,
        data: row.data,
        ...(row.dedupeKey === null ? {} : { id: row.dedupeKey }),
        ts: row.ts,
      };
      const eventCancels = await dispatchEventLocked({
        event: logicalEvent,
        triggerEventId: row.id,
        eventRowId: row.id,
        nowMs,
      });
      cancellations.push(...eventCancels);
    }
    return cancellations;
  }

  async function recoverRunningRowLocked(
    row: WorkflowRunRow,
    nowMs: number,
    reason: string,
  ): Promise<void> {
    const nextAttempts = row.attempts + 1;
    if (nextAttempts <= row.maxRetries) {
      await db
        .update(workflowRuns)
        .set({
          status: 'pending',
          attempts: nextAttempts,
          nextRunAt: dateAt(nowMs),
          leaseOwner: null,
          leaseExpiresAt: null,
          updatedAt: dateAt(nowMs),
        })
        .where(and(eq(workflowRuns.id, row.id), eq(workflowRuns.status, 'running')));
      return;
    }
    await db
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
      .where(and(eq(workflowRuns.id, row.id), eq(workflowRuns.status, 'running')));
    await db
      .update(workflowWaits)
      .set({ status: 'cancelled', resolvedAt: dateAt(nowMs) })
      .where(
        and(eq(workflowWaits.runId, row.id), eq(workflowWaits.status, 'waiting')),
      );
  }

  async function recoverExpiredLeasesLocked(nowMs: number): Promise<void> {
    const expired = await db
      .select()
      .from(workflowRuns)
      .where(
        and(
          eq(workflowRuns.status, 'running'),
          lte(workflowRuns.leaseExpiresAt, dateAt(nowMs)),
        ),
      );
    for (const row of expired) {
      if (row.leaseOwner === instanceId) continue;
      await recoverRunningRowLocked(row, nowMs, 'workflow run lease expired');
    }
  }

  async function recoverOnStartupLocked(): Promise<void> {
    const nowMs = now();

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
          await db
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
            );
          await db
            .update(workflowWaits)
            .set({ status: 'cancelled', resolvedAt: dateAt(nowMs) })
            .where(
              and(
                eq(workflowWaits.runId, candidate.id),
                eq(workflowWaits.status, 'waiting'),
              ),
            );
        }
      }
    }

    // 2. Preserve in-flight human approval waits that have not expired. Expired ones settle
    //    through the normal timed-out path on the next replay.
    const waitingWaits = await db
      .select()
      .from(workflowWaits)
      .where(eq(workflowWaits.status, 'waiting'));
    for (const wait of waitingWaits) {
      if (wait.expiresAt.getTime() > nowMs) continue;
      const updatedWait = await db
        .update(workflowWaits)
        .set({ status: 'timed_out', resolvedAt: dateAt(nowMs) })
        .where(
          and(
            eq(workflowWaits.runId, wait.runId),
            eq(workflowWaits.stepId, wait.stepId),
            eq(workflowWaits.status, 'waiting'),
          ),
        )
        .returning({ runId: workflowWaits.runId });
      if (updatedWait.length === 0) continue;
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
          and(eq(workflowRuns.id, wait.runId), eq(workflowRuns.status, 'waiting')),
        );
    }
    const matchedWaitingRuns = await db
      .select({ runId: workflowWaits.runId })
      .from(workflowWaits)
      .where(eq(workflowWaits.status, 'matched'));
    for (const matched of matchedWaitingRuns) {
      await db
        .update(workflowRuns)
        .set({
          status: 'pending',
          nextRunAt: dateAt(nowMs),
          leaseOwner: null,
          leaseExpiresAt: null,
          updatedAt: dateAt(nowMs),
        })
        .where(and(eq(workflowRuns.id, matched.runId), eq(workflowRuns.status, 'waiting')));
    }

    // 3. Recover runs left in `running` by a dead process (or a previous graceful stop).
    const running = await db
      .select()
      .from(workflowRuns)
      .where(eq(workflowRuns.status, 'running'));
    for (const row of running) {
      await recoverRunningRowLocked(
        row,
        nowMs,
        'process restarted while workflow run was executing',
      );
    }
  }

  async function processCronLocked(nowMs: number): Promise<void> {
    for (const fn of functions.values()) {
      for (const cronExpr of triggerCrons(fn.config)) {
        const parsed = getParsedCron(cronExpr);
        const existing = await db
          .select()
          .from(workflowCronTicks)
          .where(
            and(
              eq(workflowCronTicks.functionId, fn.id),
              eq(workflowCronTicks.cronExpr, cronExpr),
            ),
          )
          .limit(1);
        const row = existing[0];
        if (row === undefined) {
          const nextSlot = nextCronSlotMs(parsed, nowMs);
          await db
            .insert(workflowCronTicks)
            .values({
              functionId: fn.id,
              cronExpr,
              lastSlotTs: 0,
              nextSlotTs: nextSlot,
              updatedAt: dateAt(nowMs),
            })
            .onConflictDoNothing();
          continue;
        }
        if (nowMs < row.nextSlotTs) continue;
        // At most one catch-up run per tick/startup even if many slots elapsed while closed.
        const slotTs = row.nextSlotTs;
        const nextSlot = nextCronSlotMs(parsed, nowMs);
        await db
          .update(workflowCronTicks)
          .set({ lastSlotTs: slotTs, nextSlotTs: nextSlot, updatedAt: dateAt(nowMs) })
          .where(
            and(
              eq(workflowCronTicks.functionId, fn.id),
              eq(workflowCronTicks.cronExpr, cronExpr),
              eq(workflowCronTicks.nextSlotTs, slotTs),
            ),
          );
        await insertRunLocked(fn, {
          triggerEventId: `cron:${fn.id}:${slotTs}`,
          triggerEventName: `cron:${cronExpr}`,
          eventData: {},
          nowMs,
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

  async function claimRunsLocked(nowMs: number): Promise<WorkflowRunRow[]> {
    const claimed: WorkflowRunRow[] = [];
    let runningCount = (
      await db
        .select({ id: workflowRuns.id })
        .from(workflowRuns)
        .where(eq(workflowRuns.status, 'running'))
    ).length;
    while (!stopping && runningCount < maxConcurrentRuns) {
      const candidates = await db
        .select()
        .from(workflowRuns)
        .where(
          and(eq(workflowRuns.status, 'pending'), lte(workflowRuns.nextRunAt, dateAt(nowMs))),
        )
        .orderBy(asc(workflowRuns.nextRunAt), asc(workflowRuns.createdAt))
        .limit(50);
      if (candidates.length === 0) break;
      let claimedAny = false;
      for (const candidate of candidates) {
        if (stopping || runningCount >= maxConcurrentRuns) break;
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
        if (claimedRow !== undefined) {
          claimed.push(claimedRow);
          runningCount += 1;
          claimedAny = true;
        }
      }
      if (!claimedAny) break;
    }
    return claimed;
  }

  async function refreshLease(runId: string): Promise<void> {
    if (stopping) return;
    const nowMs = now();
    await db
      .update(workflowRuns)
      .set({ leaseExpiresAt: dateAt(nowMs + leaseMs), updatedAt: dateAt(nowMs) })
      .where(
        and(
          eq(workflowRuns.id, runId),
          eq(workflowRuns.status, 'running'),
          eq(workflowRuns.leaseOwner, instanceId),
        ),
      );
  }

  function createStepTools(runRow: WorkflowRunRow, signal: AbortSignal): WorkflowStepTools {
    const ensureActive = (): void => {
      if (stopping || signal.aborted) throw SUSPEND;
    };
    return {
      async run<T>(stepId: string, fn: () => Promise<T> | T): Promise<T> {
        ensureActive();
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
          ensureActive();
          return decodeStepOutput(cachedRow.output) as T;
        }
        ensureActive();
        const result = await fn();
        ensureActive();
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
        return result;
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
        return await mutex.run(async () => {
          ensureActive();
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
              return existing.matchedEvent as WorkflowEvent<TData>;
            }
            if (existing.status === 'timed_out') return null;
            if (existing.status === 'cancelled') throw SUSPEND;
            const nowMs = now();
            if (existing.expiresAt.getTime() <= nowMs) {
              const updated = await db
                .update(workflowWaits)
                .set({ status: 'timed_out', resolvedAt: dateAt(nowMs) })
                .where(
                  and(
                    eq(workflowWaits.runId, runRow.id),
                    eq(workflowWaits.stepId, stepId),
                    eq(workflowWaits.status, 'waiting'),
                  ),
                )
                .returning({ runId: workflowWaits.runId });
              if (updated.length > 0) return null;
              return null;
            }
            await db
              .update(workflowRuns)
              .set({ status: 'waiting', updatedAt: dateAt(nowMs) })
              .where(and(eq(workflowRuns.id, runRow.id), eq(workflowRuns.status, 'running')));
            throw SUSPEND;
          }

          if (typeof waitOptions.event !== 'string' || waitOptions.event.trim() === '') {
            throw new Error('workflow waitForEvent requires a non-empty event name');
          }
          const conditionIf = buildWaitCondition(waitOptions.if, waitOptions.match);
          const timeoutMs = parseDurationMs(waitOptions.timeout);
          const nowMs = now();
          const expiresAt = dateAt(nowMs + timeoutMs);
          await db
            .insert(workflowWaits)
            .values({
              runId: runRow.id,
              stepId,
              eventName: waitOptions.event,
              conditionIf,
              expiresAt,
              status: 'waiting',
              createdAt: dateAt(nowMs),
            })
            .onConflictDoNothing();
          await db
            .update(workflowRuns)
            .set({ status: 'waiting', updatedAt: dateAt(nowMs) })
            .where(and(eq(workflowRuns.id, runRow.id), eq(workflowRuns.status, 'running')));
          throw SUSPEND;
        });
      },
    };
  }

  function launch(runRow: WorkflowRunRow): void {
    if (stopping) return;
    const fn = functions.get(runRow.functionId);
    if (fn === undefined) return;
    const controller = new AbortController();
    let resolveDone!: () => void;
    const promise = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    active.set(runRow.id, { controller, promise });

    const heartbeatMs = Math.max(10, Math.min(Math.floor(leaseMs / 3), 5_000));
    const heartbeat = setInterval(() => {
      if (!stopping && !controller.signal.aborted) {
        void refreshLease(runRow.id).catch(() => undefined);
      }
    }, heartbeatMs);
    heartbeat.unref?.();

    void (async () => {
      try {
        const event = eventFromRunRow(runRow);
        const step = createStepTools(runRow, controller.signal);
        const context: WorkflowInvocationContext<unknown, unknown> = {
          event,
          step,
          attempt: runRow.attempts + 1,
          runId: runRow.id,
          native: undefined,
        };
        try {
          const output = await fn.handler(context);
          if (stopping || controller.signal.aborted) return;
          const nowMs = now();
          await db
            .update(workflowRuns)
            .set({
              status: 'succeeded',
              output: normalizeEventData(output),
              lastError: null,
              finishedAt: dateAt(nowMs),
              updatedAt: dateAt(nowMs),
              leaseOwner: null,
              leaseExpiresAt: null,
            })
            .where(
              and(
                eq(workflowRuns.id, runRow.id),
                eq(workflowRuns.status, 'running'),
                eq(workflowRuns.leaseOwner, instanceId),
              ),
            );
        } catch (error) {
          if (error instanceof SuspendSignal) return;
          if (stopping) return;
          if (controller.signal.aborted) {
            // cancelOn marks the run cancelled before aborting; do not overwrite it with a retry.
            return;
          }
          const message = safeScrubError(error instanceof Error ? error.message : String(error));
          const nowMs = now();
          const nextAttempts = runRow.attempts + 1;
          if (nextAttempts <= runRow.maxRetries) {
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
                  eq(workflowRuns.id, runRow.id),
                  eq(workflowRuns.status, 'running'),
                  eq(workflowRuns.leaseOwner, instanceId),
                ),
              );
          } else {
            await db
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
                  eq(workflowRuns.id, runRow.id),
                  eq(workflowRuns.status, 'running'),
                  eq(workflowRuns.leaseOwner, instanceId),
                ),
              );
            await db
              .update(workflowWaits)
              .set({ status: 'cancelled', resolvedAt: dateAt(nowMs) })
              .where(
                and(
                  eq(workflowWaits.runId, runRow.id),
                  eq(workflowWaits.status, 'waiting'),
                ),
              );
          }
        }
      } catch (error) {
        logError(`[local-workflow] run ${runRow.id} failed unexpectedly`, error);
      } finally {
        clearInterval(heartbeat);
        active.delete(runRow.id);
        resolveDone();
        if (!stopping) requestTick(true);
      }
    })();
  }

  async function tick(): Promise<void> {
    if (stopping) return;
    const cancellations: CancelNotice[] = [];
    const claimed: WorkflowRunRow[] = [];
    await mutex.run(async () => {
      if (stopping) return;
      const nowMs = now();
      await recoverExpiredLeasesLocked(nowMs);
      await sweepExpiredWaitsLocked(nowMs);
      cancellations.push(...(await dispatchDueDelayedEventsLocked(nowMs)));
      claimed.push(...(await claimRunsLocked(nowMs)));
    });
    await notifyCancellations(cancellations);
    if (stopping) return;
    for (const run of claimed) launch(run);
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
      timer = undefined;
      void runTickSafely();
    }, immediate ? 0 : pollIntervalMs);
    timer.unref?.();
  }

  async function runTickSafely(): Promise<void> {
    if (stopping) return;
    if (tickInFlight !== undefined) {
      tickQueued = true;
      return;
    }
    const current = (async () => {
      try {
        await tick();
      } catch (error) {
        logError('[local-workflow] scheduler tick failed', error);
      }
    })();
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
    try {
      await mutex.run(async () => {
        if (stopping) return;
        await processCronLocked(now());
      });
      requestTick(true);
    } catch (error) {
      logError('[local-workflow] cron tick failed', error);
    }
  }

  const runtime: WorkflowRuntime = {
    kind: 'local',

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
      const list: readonly WorkflowEvent[] = Array.isArray(events)
        ? (events as readonly WorkflowEvent[])
        : [events as WorkflowEvent];
      const acceptedIds: string[] = [];
      const cancellations: CancelNotice[] = [];
      await mutex.run(async () => {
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
          const inserted = await db
            .insert(workflowEvents)
            .values({
              id: eventId,
              name: rawEvent.name,
              data: normalizeEventData(rawEvent.data),
              ts: tsMs,
              dedupeKey,
              createdAt,
            })
            .onConflictDoNothing()
            .returning({ id: workflowEvents.id });
          if (inserted.length === 0) continue;
          acceptedIds.push(eventId);
          if (tsMs <= nowMs) {
            const logicalEvent: WorkflowEvent = {
              name: rawEvent.name,
              data: rawEvent.data,
              ...(rawEvent.id === undefined ? {} : { id: rawEvent.id }),
              ts: tsMs,
            };
            const eventCancels = await dispatchEventLocked({
              event: logicalEvent,
              triggerEventId: rawEvent.id ?? null,
              eventRowId: eventId,
              nowMs,
            });
            cancellations.push(...eventCancels);
          }
        }
      });
      await notifyCancellations(cancellations);
      if (acceptedIds.length > 0) requestTick(true);
      return { ids: acceptedIds };
    },

    async start(): Promise<void> {
      if (started && !stopping) return;
      stopping = false;
      started = true;
      let startupCancellations: CancelNotice[] = [];
      await mutex.run(async () => {
        await recoverOnStartupLocked();
        const nowMs = now();
        startupCancellations = await dispatchDueDelayedEventsLocked(nowMs);
        await processCronLocked(nowMs);
      });
      await notifyCancellations(startupCancellations);
      if (options.onRecoverStuckState !== undefined) {
        try {
          await options.onRecoverStuckState();
        } catch (error) {
          logError('[local-workflow] onRecoverStuckState failed', error);
        }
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
      const tick = tickInFlight;
      if (tick !== undefined) await tick.catch(() => undefined);
      await mutex.run(async () => undefined);
      const entries = [...active.values()];
      for (const entry of entries) entry.controller.abort();
      await Promise.allSettled(entries.map((entry) => entry.promise));
      tickQueued = false;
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
