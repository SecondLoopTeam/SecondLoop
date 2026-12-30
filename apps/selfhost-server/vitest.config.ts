import { defineConfig } from 'vitest/config';

/**
 * Most suites boot embedded PGlite databases (WASM + real migration journal), which can take
 * longer than the 5s default when turbo runs several packages at once. Raise the per-test and
 * hook budgets; assertions are unchanged.
 */
export default defineConfig({
  test: {
    testTimeout: 20_000,
    hookTimeout: 20_000,
  },
});
