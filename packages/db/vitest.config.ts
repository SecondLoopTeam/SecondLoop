import { defineConfig } from 'vitest/config';

/**
 * Embedded PGlite suites spin up a WASM database per test file and run migrations from the
 * real journal. Under package-level concurrency the default 5s budget is too tight, so give
 * tests and hooks a generous timeout without changing assertions.
 */
export default defineConfig({
  test: {
    testTimeout: 20_000,
    hookTimeout: 20_000,
  },
});
