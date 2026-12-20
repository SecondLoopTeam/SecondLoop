import { describe, expect, it } from 'vitest';
import {
  EnvironmentForbiddenError,
  assertAgentMayNotDeleteExisting,
  assertAgentMayNotOverwriteSecret,
  assertAgentMayNotReadSecret,
  assertAgentMayNotWriteLoginState,
  assertAgentMayNotWriteSecretValue,
  assertNoProcessEnvPassthrough,
  assertProfileKeyImmutable,
  assertUserOnlyReveal,
} from './environment-guards.js';

/**
 * The code-level hard red lines (Issue #47 §4 / scenario 7).
 *
 * A prompt-injected agent must be stopped in code, not politely asked. Every denial throws an
 * `EnvironmentForbiddenError` carrying `statusCode = 403` so the caller can record it in the
 * access audit instead of leaking a value or mutating login state.
 */

const agent = { type: 'agent' as const, actorId: 'agent-1' };
const user = { type: 'user' as const, actorId: 'owner-1' };

function expect403(run: () => unknown): EnvironmentForbiddenError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(EnvironmentForbiddenError);
    const forbidden = error as EnvironmentForbiddenError;
    expect(forbidden.statusCode).toBe(403);
    expect(forbidden.code).toBe('environment_forbidden');
    return forbidden;
  }
  throw new Error('expected an EnvironmentForbiddenError to be thrown');
}

describe('environment guards', () => {
  it('forbids an agent from reading a secret, but allows a user', () => {
    expect403(() => assertAgentMayNotReadSecret(agent));
    expect(() => assertAgentMayNotReadSecret(user)).not.toThrow();
  });

  it('forbids writing a secret value unconditionally', () => {
    expect403(() => assertAgentMayNotWriteSecretValue());
  });

  it('forbids an agent from overwriting an existing secret only when one exists', () => {
    expect403(() => assertAgentMayNotOverwriteSecret(agent, true));
    expect(() => assertAgentMayNotOverwriteSecret(agent, false)).not.toThrow();
    expect(() => assertAgentMayNotOverwriteSecret(user, true)).not.toThrow();
  });

  it('forbids an agent from deleting an existing variable / account', () => {
    expect403(() => assertAgentMayNotDeleteExisting(agent));
    expect(() => assertAgentMayNotDeleteExisting(user)).not.toThrow();
  });

  it('forbids writing browser login state unconditionally', () => {
    expect403(() => assertAgentMayNotWriteLoginState());
  });

  it('rejects a mutated profileKey and accepts an unchanged one', () => {
    expect403(() => assertProfileKeyImmutable('acc-a', 'acc-b'));
    expect(() => assertProfileKeyImmutable('acc-a', 'acc-a')).not.toThrow();
  });

  it('rejects host process-env passthrough keys', () => {
    expect403(() => assertNoProcessEnvPassthrough(['PATH']));
    expect403(() => assertNoProcessEnvPassthrough(['MY_VAR', 'AWS_SECRET_ACCESS_KEY']));
    expect403(() => assertNoProcessEnvPassthrough(['process.env']));
    expect(() => assertNoProcessEnvPassthrough(['SECONDLOOP_ENV_FEISHU_GROUP'])).not.toThrow();
    expect(() => assertNoProcessEnvPassthrough([])).not.toThrow();
  });

  it('allows human roles to reveal a secret and rejects an agent', () => {
    expect(() => assertUserOnlyReveal('owner')).not.toThrow();
    expect(() => assertUserOnlyReveal('user')).not.toThrow();
    expect403(() => assertUserOnlyReveal('agent'));
    expect403(() => assertUserOnlyReveal(''));
  });
});
