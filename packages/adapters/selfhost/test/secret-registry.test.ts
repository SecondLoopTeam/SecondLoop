import { afterEach, describe, expect, it } from 'vitest';
import {
  clearRunSecrets,
  knownRunSecrets,
  registerRunSecret,
  registerRunSecrets,
  scrubAnyRunText,
  scrubRunText,
  scrubRunValue,
} from '../src/secret-registry.js';

/**
 * The runtime known-secret registry (Issue #33 WP5).
 *
 * The executors register a decrypted shared-parameter plaintext here for the life of a run;
 * every durable write boundary and the trace read path then scrubs against it. These cases pin
 * the two properties that make it safe to rely on: it redacts the raw value *and* the encoded
 * variants a secret reappears as, and it is strictly run-scoped so one run cannot redact
 * another's output.
 */

const SECRET = 'S3cret-V4lue-xyz';

afterEach(() => {
  clearRunSecrets('run-a');
  clearRunSecrets('run-b');
});

describe('secret registry scrubbing', () => {
  it('redacts the registered plaintext', () => {
    registerRunSecret('run-a', SECRET);
    expect(scrubRunText('run-a', `the value is ${SECRET} ok`)).toBe('the value is *** ok');
  });

  it('redacts Base64 and URL-encoded variants of the registered plaintext', () => {
    registerRunSecret('run-a', SECRET);
    const base64 = Buffer.from(SECRET, 'utf8').toString('base64');
    const urlEncoded = encodeURIComponent(SECRET);
    expect(scrubRunText('run-a', `b64:${base64}`)).toContain('***');
    expect(scrubRunText('run-a', `b64:${base64}`)).not.toContain(base64);
    expect(scrubRunText('run-a', `url:${urlEncoded}`)).toContain('***');
  });

  it('keeps secrets scoped to their run', () => {
    registerRunSecret('run-a', SECRET);
    expect(scrubRunText('run-b', SECRET)).toBe(SECRET);
  });

  it('leaves ordinary text untouched but still redacts credential-shaped patterns', () => {
    // No secret registered for this run: ordinary prose survives verbatim.
    expect(scrubRunText('run-a', '一段普通的中文文案，没有任何凭据。')).toBe(
      '一段普通的中文文案，没有任何凭据。',
    );
    // The generic pattern pass catches an assignment even though it was never registered.
    expect(scrubRunText('run-a', 'api_key=abc123')).toBe('api_key=***');
  });

  it('recursively scrubs string fields in a payload while preserving its shape', () => {
    registerRunSecret('run-a', SECRET);
    const value = {
      message: `leak ${SECRET}`,
      nested: { arr: [SECRET, 1, true, null] },
      count: 2,
    };
    const out = scrubRunValue('run-a', value);
    expect(JSON.stringify(out)).not.toContain(SECRET);
    expect(JSON.stringify(out)).toContain('***');
    // Non-string leaves and the object shape are untouched.
    expect(out.count).toBe(2);
    expect(out.nested.arr[1]).toBe(1);
    expect(out.nested.arr[2]).toBe(true);
    expect(out.nested.arr[3]).toBeNull();
  });

  it('clearRunSecrets drops everything registered for the run', () => {
    registerRunSecrets('run-a', [SECRET, '{{SECRET_cqwdplzp}}']);
    expect(knownRunSecrets('run-a').sort()).toEqual(
      [SECRET, '{{SECRET_cqwdplzp}}'].sort(),
    );
    clearRunSecrets('run-a');
    expect(knownRunSecrets('run-a')).toEqual([]);
    expect(scrubRunText('run-a', SECRET)).toBe(SECRET);
  });

  it('ignores empty values so an unset parameter cannot blank the whole string', () => {
    registerRunSecret('run-a', '');
    expect(scrubRunText('run-a', 'untouched')).toBe('untouched');
  });

  it('scrubAnyRunText redacts a secret registered under any run', () => {
    registerRunSecrets('run-b', [SECRET]);
    expect(scrubAnyRunText(`x ${SECRET} y`)).toBe('x *** y');
  });
});
