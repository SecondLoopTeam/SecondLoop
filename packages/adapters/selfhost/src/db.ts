import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
// `@secondloop/db`'s exports map has no entry for the CAS module (and its "." target,
// src/index.ts, does not exist), so the repository type is reached relatively. Adding
// "./repository" to that package's exports would let this be a bare specifier.
import type { RepositoryDb } from '@secondloop/db';

/**
 * One Postgres connection per control-plane process.
 *
 * `postgres.js` is used (not a pool-per-request driver) because the self-hosted control
 * plane is a single long-lived Node process: the pool lives as long as the process, and
 * every adapter shares it rather than opening its own connections.
 */

export interface SelfhostDatabase {
  db: RepositoryDb;
  close(): Promise<void>;
}

export function createDatabase(databaseUrl: string): SelfhostDatabase {
  const client = postgres(databaseUrl, {
    // Self-hosted deployments run few concurrent statements; a small pool keeps the
    // server's connection slots free for the sandbox's own queries.
    max: 10,
    onnotice: () => {},
  });
  const db = drizzle(client) as unknown as RepositoryDb;
  return {
    db,
    async close(): Promise<void> {
      await client.end({ timeout: 5 });
    },
  };
}
