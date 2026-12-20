import { scrubKnownSecrets, scrubPatterns } from '@secondloop/core';

/**
 * Runtime "known secret" registry (Issue #33 WP5).
 *
 * When a step explicitly references a sensitive shared parameter, the control plane decrypts
 * the plaintext for that step only. That plaintext never belongs in any durable surface —
 * event log, trace, `sandbox_results`, run history, error response — so the executors register
 * each decrypted value here and every write/read boundary scrubs against it.
 *
 * Invariants:
 * - **In memory only.** Nothing is ever persisted or printed; the map dies with the process.
 * - **Per-run scope.** A value registered for one run never redacts another run's output.
 * - **Best effort and idempotent.** Registering an empty string is ignored; clearing a run that
 *   was never registered is a no-op; registering the same value twice is harmless.
 */

const secretsByRun = new Map<string, Set<string>>();

/** Register one plaintext secret for `runId`. Empty run ids / values are ignored. */
export function registerRunSecret(runId: string, value: string): void {
  if (typeof runId !== 'string' || runId === '') return;
  if (typeof value !== 'string' || value === '') return;
  const current = secretsByRun.get(runId);
  if (current === undefined) secretsByRun.set(runId, new Set([value]));
  else current.add(value);
}

/** Register several plaintext secrets for `runId` in one call. */
export function registerRunSecrets(runId: string, values: readonly string[]): void {
  for (const value of values) registerRunSecret(runId, value);
}

/** The known plaintext secrets registered for one run (empty when none / already cleared). */
export function knownRunSecrets(runId: string): string[] {
  const set = secretsByRun.get(runId);
  return set === undefined ? [] : [...set];
}

/**
 * Scrub every known secret for `runId` (raw + encoded variants) plus credential-shaped
 * patterns the runtime was never told about. This is the single transform the write and read
 * boundaries share so they cannot drift.
 */
export function scrubRunText(runId: string, text: string): string {
  if (typeof text !== 'string' || text === '') return text;
  return scrubPatterns(scrubKnownSecrets(text, knownRunSecrets(runId)));
}

/**
 * Scrub the union of every run's registered secrets plus credential patterns.
 *
 * Used where a run id is not available at the call site (the fast-node gateway's upstream
 * error string). Over-scrubbing is acceptable for a redaction boundary; leaving a registered
 * plaintext unredacted is not.
 */
export function scrubAnyRunText(text: string): string {
  if (typeof text !== 'string' || text === '') return text;
  const all: string[] = [];
  for (const set of secretsByRun.values()) for (const value of set) all.push(value);
  return scrubPatterns(scrubKnownSecrets(text, all));
}

/**
 * Recursively scrub every string inside a JSON-like value (event payloads, artifact metadata).
 *
 * Object keys are structural and are left untouched; only string *values* are redacted, so a
 * payload's shape — and therefore replay/cursor semantics — is preserved.
 */
export function scrubRunValue<T>(runId: string, value: T): T {
  return scrubValue(value, (text) => scrubRunText(runId, text)) as T;
}

function scrubValue(value: unknown, scrub: (text: string) => string): unknown {
  if (typeof value === 'string') return scrub(value);
  if (Array.isArray(value)) return value.map((item) => scrubValue(item, scrub));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = scrubValue(item, scrub);
    }
    return out;
  }
  return value;
}

/** Drop every registered secret for a finished run. Safe to call repeatedly. */
export function clearRunSecrets(runId: string): void {
  secretsByRun.delete(runId);
}
