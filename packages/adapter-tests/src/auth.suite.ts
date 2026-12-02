import type { AuthPort, RequestIdentity } from '@secondloop/core';
import { describe, expect, it } from 'vitest';
import { uniqueId } from './support.js';

export interface AuthPortFixture {
  auth: AuthPort;
  /** A request carrying valid credentials for `actorId`. */
  authenticatedRequest(actorId: string): Request | Promise<Request>;
  /** A runId that `actorId` is allowed to access. */
  accessibleRunId(actorId: string): string | Promise<string>;
  /** A runId owned by somebody else, which `actorId` must not access. */
  forbiddenRunId(actorId: string): string | Promise<string>;
  /** An actor id that exists but owns nothing. */
  otherActorId?: string;
}

export function describeAuthPortContract(
  name: string,
  factory: () => AuthPortFixture | Promise<AuthPortFixture>,
): void {
  describe(`AuthPort contract (${name})`, () => {
    it('verifyRequest returns null for a request without credentials', async () => {
      const { auth } = await factory();
      const request = new Request('http://127.0.0.1/adapter-tests/runs', { method: 'GET' });

      const identity = await auth.verifyRequest(request);

      expect(identity).toBeNull();
      expect(identity).not.toBeUndefined();
    });

    it('verifyRequest returns null for a garbage credential instead of throwing', async () => {
      const { auth } = await factory();
      const request = new Request('http://127.0.0.1/adapter-tests/runs', {
        method: 'GET',
        headers: { authorization: 'Bearer not-a-real-token' },
      });

      await expect(auth.verifyRequest(request)).resolves.toBeNull();
    });

    it('verifyRequest resolves a valid credential to a complete identity', async () => {
      const { auth, authenticatedRequest } = await factory();
      const actorId = 'actor-adapter-tests';

      const identity: RequestIdentity | null = await auth.verifyRequest(
        await authenticatedRequest(actorId),
      );

      expect(identity).not.toBeNull();
      expect(identity?.actorId).toBe(actorId);
      expect(typeof identity?.workspaceId).toBe('string');
      expect((identity?.workspaceId ?? '').length).toBeGreaterThan(0);
      expect(typeof identity?.role).toBe('string');
      expect((identity?.role ?? '').length).toBeGreaterThan(0);
    });

    it('assertRunAccess resolves for a run the actor owns', async () => {
      const { auth, accessibleRunId } = await factory();
      const actorId = 'actor-adapter-tests';
      const runId = await accessibleRunId(actorId);

      await expect(auth.assertRunAccess(actorId, runId)).resolves.toBeUndefined();
    });

    it('assertRunAccess throws for a run owned by another actor', async () => {
      const { auth, forbiddenRunId } = await factory();
      const actorId = 'actor-adapter-tests';
      const runId = await forbiddenRunId(actorId);

      await expect(auth.assertRunAccess(actorId, runId)).rejects.toThrow();
    });

    it('assertRunAccess throws for an unknown run', async () => {
      const { auth } = await factory();
      await expect(auth.assertRunAccess('actor-adapter-tests', uniqueId('run-missing'))).rejects.toThrow();
    });

    it('assertRunAccess throws for an unknown actor even on an existing run', async () => {
      const { auth, accessibleRunId } = await factory();
      const runId = await accessibleRunId('actor-adapter-tests');

      await expect(auth.assertRunAccess(uniqueId('actor-ghost'), runId)).rejects.toThrow();
    });
  });
}
