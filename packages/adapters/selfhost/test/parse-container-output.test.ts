import { describe, expect, it } from 'vitest';
import { parseContainerOutput } from '../src/sandbox-shared.js';

/**
 * The harness reports its real failure on stdout as one JSON line; the container's exit code
 * only says *that* it failed. Preferring the exit code hid every useful diagnostic behind
 * `exit code 1`, so these cases pin the extraction the failure message depends on.
 */

describe('parseContainerOutput', () => {
  it('takes the last result line, not the first', () => {
    const logs = ['{"ok":false,"error":"early"}', 'noise', '{"ok":false,"error":"final"}'].join(
      '\n',
    );
    expect(parseContainerOutput(logs).error).toBe('final');
  });

  it('keeps the harness error rather than a generic message', () => {
    const parsed = parseContainerOutput('{"ok":false,"error":"image generation failed with HTTP 554"}');
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toBe('image generation failed with HTTP 554');
  });

  it('reports a missing result line when the container printed none', () => {
    // The container died before the harness could report, so there is nothing to quote.
    expect(parseContainerOutput('partial output only').error).toBe(
      'container produced no result JSON',
    );
  });

  it('ignores a JSON line that is not a result', () => {
    const logs = ['{"unrelated":true}', '{"ok":true,"artifacts":[]}'].join('\n');
    expect(parseContainerOutput(logs).ok).toBe(true);
  });
});


/**
 * The harness's result line now carries the metrics it measured for the manifest.
 *
 * The callback used to hard-code `{0,0,0,0}`, so every sandbox step reported a zero
 * duration and zero tokens on the card — indistinguishable from "the model did nothing"
 * on a node that had just spent a minute inside a container. `parseContainerOutput` is
 * where those numbers enter the control plane, so that is what this pins.
 */
describe('parseContainerOutput metrics', () => {
  it('surfaces the measured metrics from the result line', () => {
    const parsed = parseContainerOutput(
      JSON.stringify({
        ok: true,
        artifacts: [],
        metrics: { promptTokens: 120, completionTokens: 40, sandboxSeconds: 7, modelCalls: 2 },
      }),
    );
    expect(parsed.metrics).toEqual({
      promptTokens: 120,
      completionTokens: 40,
      sandboxSeconds: 7,
      modelCalls: 2,
    });
  });
});
