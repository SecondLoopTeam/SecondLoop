import { afterAll, beforeAll } from 'vitest';
import { describeEventBusPortContract } from '@secondloop/adapter-tests';
import { createSelfhostEventBus, type SelfhostEventBus } from '../src/event-bus.js';
import { createTestDatabase, type TestDatabase } from './support/db.js';

/**
 * The event bus needs Postgres because `canvas_events` is the durable half of the design:
 * `replayAfterSeq` reads it, and the in-process emitter only carries live fan-out.
 */

let database: TestDatabase;
let bus: SelfhostEventBus;

beforeAll(async () => {
  database = await createTestDatabase();
  bus = createSelfhostEventBus({ db: database.db });
});

afterAll(async () => {
  bus.closeAll();
  await database.close();
});

describeEventBusPortContract('selfhost canvas_events', () => bus);
