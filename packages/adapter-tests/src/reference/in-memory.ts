/**
 * In-memory reference implementations of the eight ports.
 *
 * These are NOT production adapters: nothing here is durable. The CAS is atomic
 * only because a single-threaded event loop runs the whole read-check-write with
 * no intervening await — a property the contract suite is designed to detect the
 * absence of, not to certify as a design.
 *
 * Their purpose is to prove the contract suites can be satisfied at all, and to
 * give every future adapter a local target to debug against.
 */

import type {
  AuthPort,
  DurableRunnerPort,
  EventBusPort,
  LlmGatewayPort,
  MeteringPort,
  SandboxPort,
  StoragePort,
} from '@secondloop/core';
import type { AuthPortFixture } from '../auth.suite.js';
import type { DurableRunnerPortFixture } from '../durable-runner.suite.js';
import type { LedgerMeteringFixture } from '../metering.suite.js';
import type { RepositoryPortFixture } from '../repository.suite.js';
import { createInMemoryAuth, createFakeLlmGateway, createInMemoryDurableRunner,
  createInMemoryEventBus, createInMemorySandbox, createInMemoryStorage } from './in-memory-runtime.js';
import { createLedgerMetering, createPassthroughMetering } from './in-memory-metering.js';
import { createInMemoryRepository } from './in-memory-repository.js';

export * from './in-memory-repository.js';
export * from './in-memory-runtime.js';
export * from './in-memory-metering.js';

export function createInMemoryAdapters(): {
  repository: RepositoryPortFixture;
  eventBus: EventBusPort;
  storage: StoragePort;
  sandbox: SandboxPort;
  durableRunner: DurableRunnerPortFixture;
  llmGateway: LlmGatewayPort;
  auth: AuthPortFixture;
  metering: LedgerMeteringFixture;
  passthroughMetering: MeteringPort;
} {
  return {
    repository: createInMemoryRepository(),
    eventBus: createInMemoryEventBus(),
    storage: createInMemoryStorage(),
    sandbox: createInMemorySandbox(),
    durableRunner: createInMemoryDurableRunner(),
    llmGateway: createFakeLlmGateway(),
    auth: createInMemoryAuth(),
    metering: createLedgerMetering(),
    passthroughMetering: createPassthroughMetering(),
  };
}
