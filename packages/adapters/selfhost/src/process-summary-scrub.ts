import {
  scrubKnownSecrets,
  scrubPatterns,
  type SkillProcessSummary,
  type SkillProcessSummaryStep,
  type SkillProcessStepKind,
} from '@secondloop/core';
import { knownRunSecrets } from './secret-registry.js';

const STEP_KINDS: ReadonlySet<string> = new Set(['tool', 'script', 'assistant']);

function scrubUnknown(
  value: unknown,
  scrub: (text: string) => string,
  depth = 0,
): unknown {
  if (typeof value === 'string') return scrub(value);
  if (Array.isArray(value)) {
    return value.map((item) => scrubUnknown(item, scrub, depth + 1));
  }
  if (value !== null && typeof value === 'object') {
    if (depth > 32) return null;
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[scrub(key)] = scrubUnknown(item, scrub, depth + 1);
    }
    return out;
  }
  return value;
}

/**
 * Recursively scrub a container `processSummary` before it crosses a durable write boundary
 * (Issue #42 P0-2).
 *
 * Mirrors `skill-run-insights.ts`: step names/errors and `outputStructure` pass through both
 * known-secret scrubbing and credential-pattern scrubbing, while `inputShape`/`resultShape`
 * only scrub registered known-secret values because those strings are structural type shapes
 * (`{token:string}`) that the credential-assignment regex would corrupt.
 *
 * The raw secret registry for `runId` is combined with any extra values the caller holds (for
 * example the sandbox's per-job `secretParams`). Malformed fields are dropped rather than
 * allowed to reach a durable jsonb column unredacted.
 */
export function scrubProcessSummary(
  runId: string,
  summary: SkillProcessSummary,
  extraKnownSecrets: readonly string[] = [],
): SkillProcessSummary {
  const known = [...knownRunSecrets(runId), ...extraKnownSecrets];
  const scrub = (text: string): string => scrubPatterns(scrubKnownSecrets(text, known));
  const scrubShape = (text: string): string => scrubKnownSecrets(text, known);

  const raw = summary as unknown as Record<string, unknown>;
  const rawSteps = Array.isArray(raw['steps']) ? raw['steps'] : [];
  const steps: SkillProcessSummaryStep[] = [];
  for (const item of rawSteps) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue;
    const entry = item as Record<string, unknown>;
    const rawKind = entry['kind'];
    const kind: SkillProcessStepKind =
      typeof rawKind === 'string' && STEP_KINDS.has(rawKind)
        ? (rawKind as SkillProcessStepKind)
        : 'assistant';
    const rawName = entry['name'];
    const step: SkillProcessSummaryStep = {
      kind,
      name: scrub(typeof rawName === 'string' && rawName !== '' ? rawName : 'unknown'),
    };
    if (typeof entry['ok'] === 'boolean') step.ok = entry['ok'];
    if (typeof entry['error'] === 'string' && entry['error'] !== '') {
      step.error = scrub(entry['error']);
    }
    if (typeof entry['inputShape'] === 'string' && entry['inputShape'] !== '') {
      step.inputShape = scrubShape(entry['inputShape']);
    }
    if (typeof entry['resultShape'] === 'string' && entry['resultShape'] !== '') {
      step.resultShape = scrubShape(entry['resultShape']);
    }
    steps.push(step);
  }

  const out: SkillProcessSummary = { version: 1, steps };
  if (typeof raw['retries'] === 'number' && Number.isFinite(raw['retries'])) {
    out.retries = Math.max(0, Math.trunc(raw['retries']));
  }
  if (raw['outputStructure'] !== undefined) {
    out.outputStructure = scrubUnknown(raw['outputStructure'], scrub);
  }
  if (raw['repeatedMechanicalOpsHint'] === true) {
    out.repeatedMechanicalOpsHint = true;
  }
  return out;
}
