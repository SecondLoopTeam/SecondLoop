import { describe, expect, it } from 'vitest';
import { createSelfhostLlmGateway } from '../src/llm-gateway.js';

/**
 * P0-3: a job token is graced by the milliseconds its job spent paused for a human, so a
 * long login/takeover does not cause a 401 storm when the step resumes.
 */
describe('sandbox proxy token pause grace', () => {
  function gateway(pausedGraceMs?: (claims: { runId: string; nodeId: string; attempt: number }) => number) {
    return createSelfhostLlmGateway({
      llm: {
        baseUrl: 'http://upstream.test/v1',
        apiKey: 'sk-test',
        defaultModel: 'fixture/model',
        imageModel: 'fixture/image',
      },
      signingSecret: 'secret-signing-key',
      proxyTokenTtlSec: -5,
      ...(pausedGraceMs === undefined ? {} : { pausedGraceMs }),
    });
  }

  async function expiredToken(g: ReturnType<typeof gateway>): Promise<string> {
    return g.issueSandboxProxyToken({
      actorId: 'a',
      runId: 'run-pause',
      nodeId: 'node-pause',
      attempt: 1,
      budget: { maxSteps: 15, maxTokens: 100, timeoutSec: 30 },
    });
  }

  it('rejects an expired token without grace and accepts it within paused time', async () => {
    const strict = gateway();
    expect(strict.verifySandboxProxyToken(await expiredToken(strict))).toBeNull();

    const graced = gateway((claims) => (claims.runId === 'run-pause' ? 60_000 : 0));
    const claims = graced.verifySandboxProxyToken(await expiredToken(graced));
    expect(claims).not.toBeNull();
    expect(claims?.runId).toBe('run-pause');
  });
});
