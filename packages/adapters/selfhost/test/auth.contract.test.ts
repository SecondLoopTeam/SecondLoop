import { afterAll, beforeAll } from 'vitest';
import { describeAuthPortContract, type AuthPortFixture } from '@secondloop/adapter-tests';
import { runs } from '@secondloop/db/schema';
import { createSelfhostAuth } from '../src/auth.js';
import { createTestDatabase, type TestDatabase } from './support/db.js';

/**
 * Auth is checked against real run rows: `assertRunAccess` resolves ownership from
 * `runs.workspace_id`, and mocking that lookup would test the mock instead of the query.
 */

const OPERATOR_ACTOR = 'actor-adapter-tests';
const OPERATOR_WORKSPACE = 'workspace-selfhost-operator';
const OTHER_ACTOR = 'actor-adapter-tests-other';
const OTHER_WORKSPACE = 'workspace-selfhost-other';

const OPERATOR_TOKEN = 'operator-token-adapter-tests';
const OTHER_TOKEN = 'operator-token-adapter-tests-other';

/**
 * `uniqueId` lives in adapter-tests' internal `support.ts`, which the package entry point
 * does not re-export, so it is duplicated here rather than reaching past the public API.
 */
let idCounter = 0;
function uniqueId(prefix: string): string {
  idCounter += 1;
  return `${prefix}-${Date.now().toString(36)}-${idCounter.toString(36)}`;
}

let database: TestDatabase;

beforeAll(async () => {
  database = await createTestDatabase();
});

afterAll(async () => {
  await database.close();
});

function fixture(): AuthPortFixture {
  const auth = createSelfhostAuth({
    db: database.db,
    operators: [
      {
        token: OPERATOR_TOKEN,
        actorId: OPERATOR_ACTOR,
        workspaceId: OPERATOR_WORKSPACE,
        role: 'owner',
      },
      {
        token: OTHER_TOKEN,
        actorId: OTHER_ACTOR,
        workspaceId: OTHER_WORKSPACE,
        role: 'owner',
      },
    ],
  });

  async function seedRun(workspaceId: string): Promise<string> {
    const runId = uniqueId('run');
    await database.db.insert(runs).values({
      id: runId,
      workspaceId,
      graphId: 'graph-adapter-tests',
      graphVersion: 1,
      graphSnapshot: {
        graphId: 'graph-adapter-tests',
        version: 1,
        nodes: [],
        edges: [],
        entryNodeIds: [],
        blackboardSchemaVersion: 1,
      },
      blackboardSnapshot: { version: 1, contentHash: 'seed', entries: {}, assetUris: {} },
      status: 'queued',
    });
    return runId;
  }

  return {
    auth,
    authenticatedRequest(actorId) {
      // Must be the token configured for this actor; a made-up string would test nothing
      // but the adapter's rejection path.
      const token = actorId === OTHER_ACTOR ? OTHER_TOKEN : OPERATOR_TOKEN;
      return new Request('http://127.0.0.1/adapter-tests/runs', {
        method: 'GET',
        headers: { authorization: `Bearer ${token}` },
      });
    },
    accessibleRunId(actorId) {
      return seedRun(actorId === OTHER_ACTOR ? OTHER_WORKSPACE : OPERATOR_WORKSPACE);
    },
    forbiddenRunId() {
      return seedRun(OTHER_WORKSPACE);
    },
    otherActorId: OTHER_ACTOR,
  };
}

// The suite awaits `factory()`, so the factory must *build* the fixture per call
// rather than hand back a builder.
describeAuthPortContract('selfhost local operator token', () => fixture());
