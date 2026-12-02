import type { AuthPort, RequestIdentity } from '@secondloop/core';
import { eq } from 'drizzle-orm';
import { runs } from '@secondloop/db/schema';
import type { RepositoryDb } from '@secondloop/db';
import { equalText } from './signing.js';

/**
 * Local operator authentication.
 *
 * A self-hosted install has no identity provider: the operator mints one bearer token per
 * local user and puts it in the environment. Tokens are compared against the configured
 * list in constant time, and every run is isolated by `workspaceId`, which is the same key
 * `RequestIdentity` carries — so access checks need no extra ownership column.
 */

export interface OperatorCredential {
  /** Bearer token from `Authorization`. Compare is constant-time. */
  token: string;
  actorId: string;
  workspaceId: string;
  /** Free-form role label surfaced to the UI; self-hosted installs use 'owner'. */
  role: string;
}

export interface SelfhostAuthOptions {
  db: RepositoryDb;
  operators: readonly OperatorCredential[];
}

export function createSelfhostAuth(options: SelfhostAuthOptions): AuthPort {
  const { db, operators } = options;

  function identityForToken(token: string): RequestIdentity | null {
    for (const operator of operators) {
      if (equalText(operator.token, token)) {
        return {
          actorId: operator.actorId,
          workspaceId: operator.workspaceId,
          role: operator.role,
        };
      }
    }
    return null;
  }

  function identityForActor(actorId: string): RequestIdentity | null {
    const operator = operators.find((candidate) => candidate.actorId === actorId);
    if (operator === undefined) return null;
    return {
      actorId: operator.actorId,
      workspaceId: operator.workspaceId,
      role: operator.role,
    };
  }

  return {
    async verifyRequest(req: Request): Promise<RequestIdentity | null> {
      const header = req.headers.get('authorization');
      if (header === null) return null;
      const match = /^Bearer\s+(.+)$/iu.exec(header.trim());
      const token = match?.[1]?.trim();
      if (token === undefined || token === '') return null;
      // An unknown token is an unauthenticated request, not a server error.
      return identityForToken(token);
    },

    async assertRunAccess(actorId, runId): Promise<void> {
      const identity = identityForActor(actorId);
      if (identity === null) {
        throw new Error(`forbidden: unknown actor ${actorId}`);
      }

      const rows = await db
        .select({ workspaceId: runs.workspaceId })
        .from(runs)
        .where(eq(runs.id, runId))
        .limit(1);
      const row = rows[0];
      if (row === undefined) {
        throw new Error(`forbidden: unknown run ${runId}`);
      }
      if (row.workspaceId !== identity.workspaceId) {
        throw new Error(`forbidden: actor ${actorId} cannot access run ${runId}`);
      }
    },
  };
}
