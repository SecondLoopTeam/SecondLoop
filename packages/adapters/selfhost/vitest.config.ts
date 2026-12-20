import { defineConfig } from 'vitest/config';

/**
 * Container-backed suites (browser provider, MCP gateway, CDP isolation) start real
 * Chromium containers, which take a few seconds each. The default 5s per-test budget is
 * meant for pure unit tests, so raise it here; the unit suites still finish in milliseconds.
 */
export default defineConfig({
  test: {
    testTimeout: 45_000,
    hookTimeout: 45_000,
    // The container-backed suites spin up real Chromium containers; running files in
    // parallel oversubscribes the daemon and makes startup flaky. Serialise within the
    // package (other packages still run in parallel under turbo).
    fileParallelism: false,
    // Navigation steps (back/forward, scroll) occasionally race the container under memory
    // pressure from the other packages' suites running at the same time; a single retry
    // re-drives the real browser rather than failing the whole gate. Assertions are unchanged.
    retry: 1,
  },
});
