import { describe } from 'vitest';
import {
  describeAuthPortContract,
  describeDurableRunnerPortContract,
  describeEventBusPortContract,
  describeLlmGatewayPortContract,
  describeMeteringPortContract,
  describePassthroughMeteringPortContract,
  describeRepositoryPortContract,
  describeSandboxPortContract,
  describeStoragePortContract,
} from '../index.js';
import {
  createFakeLlmGateway,
  createInMemoryAuth,
  createInMemoryDurableRunner,
  createInMemoryEventBus,
  createInMemoryRepository,
  createInMemorySandbox,
  createInMemoryStorage,
  createLedgerMetering,
  createPassthroughMetering,
} from './index.js';

/**
 * The reference adapters are the suite's own regression test: if a contract
 * assertion cannot be satisfied by a correct implementation, it is the assertion
 * that is wrong. A green run here is the precondition for shipping the suite.
 */
describe('adapter contract suites vs. in-memory reference ports', () => {
  describeRepositoryPortContract('in-memory reference', () => createInMemoryRepository());
  describeEventBusPortContract('in-memory reference', () => createInMemoryEventBus());
  describeStoragePortContract('in-memory reference', () => createInMemoryStorage());
  describeSandboxPortContract('in-memory reference', () => createInMemorySandbox(), {
    unknownJobBehavior: 'noop',
  });
  describeDurableRunnerPortContract('in-memory reference', () => createInMemoryDurableRunner());
  describeLlmGatewayPortContract('in-memory reference', () => createFakeLlmGateway());
  describeAuthPortContract('in-memory reference', () => createInMemoryAuth());
  describeMeteringPortContract('in-memory reference', () => createLedgerMetering());
  describePassthroughMeteringPortContract('in-memory reference', () => createPassthroughMetering());
});
