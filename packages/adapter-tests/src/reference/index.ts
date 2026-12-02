/**
 * Reference in-memory ports. Not production adapters — see `in-memory.ts`.
 * They exist so the contract suites have a known-good target for local debugging.
 */
export {
  createFakeLlmGateway,
  createInMemoryAdapters,
  createInMemoryAuth,
  createInMemoryDurableRunner,
  createInMemoryEventBus,
  createInMemoryRepository,
  createInMemorySandbox,
  createInMemoryStorage,
  createLedgerMetering,
  createPassthroughMetering,
} from './in-memory.js';
