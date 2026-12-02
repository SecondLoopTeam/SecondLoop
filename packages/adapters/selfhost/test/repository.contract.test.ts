import { afterAll, beforeAll } from 'vitest';
import { describeRepositoryPortContract } from '@secondloop/adapter-tests';
import { createSelfhostRepository, type SelfhostRepository } from '../src/repository.js';
import { createTestDatabase, type TestDatabase } from './support/db.js';

/**
 * The CAS half of this port is `packages/db`'s single-statement UPDATE, so the contract
 * suite must run against real Postgres: the "exactly one of two concurrent calls wins"
 * assertion is meaningless without a server that serialises them.
 */

let database: TestDatabase;
let fixture: SelfhostRepository;

beforeAll(async () => {
  database = await createTestDatabase();
  fixture = createSelfhostRepository({
    db: database.db,
    workspaceId: 'workspace-selfhost-contract',
  });
});

afterAll(async () => {
  await database.close();
});

describeRepositoryPortContract('selfhost drizzle CAS', () => fixture);
