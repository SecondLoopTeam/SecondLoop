import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

/**
 * Startup configuration is the one place where a mistake must fail loudly and by name.
 *
 * Every adapter takes a config slice instead of reading `process.env`, so a missing
 * variable surfaces here. If it surfaced later it would look like a provider 401 or a
 * sandbox that silently cannot reach anything — both of which cost far more to trace.
 */

const REQUIRED = {
  SECONDLOOP_DATABASE_URL: 'postgres://secondloop@127.0.0.1:5432/secondloop',
  SECONDLOOP_SIGNING_KEY: 'test-signing-key',
  SECONDLOOP_EVENT_KEY: 'test-event-key',
  SECONDLOOP_LLM_BASE_URL: 'https://llm.example/v1',
  SECONDLOOP_LLM_API_KEY: 'test-llm-key',
} as const;

const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const [key, value] of Object.entries(REQUIRED)) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }
});

afterEach(() => {
  for (const key of Object.keys(REQUIRED)) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

describe('loadConfig', () => {
  it('resolves the required slices', () => {
    const config = loadConfig();
    expect(config.databaseUrl).toBe(REQUIRED.SECONDLOOP_DATABASE_URL);
    expect(config.llm.baseUrl).toBe(REQUIRED.SECONDLOOP_LLM_BASE_URL);
    expect(config.sandboxLimits.pidsLimit).toBe(256);
  });

  it('names the missing variable instead of failing later', () => {
    delete process.env['SECONDLOOP_LLM_API_KEY'];
    expect(() => loadConfig()).toThrow(/SECONDLOOP_LLM_API_KEY/u);
  });

  it('rejects a non-numeric numeric setting', () => {
    process.env['SECONDLOOP_SANDBOX_MEMORY_MB'] = 'lots';
    try {
      expect(() => loadConfig()).toThrow(/SECONDLOOP_SANDBOX_MEMORY_MB/u);
    } finally {
      delete process.env['SECONDLOOP_SANDBOX_MEMORY_MB'];
    }
  });

  it('keeps the sandbox-facing origin separate from the Inngest callback URL', () => {
    // These two addresses are deliberately different: a container reaches the host by
    // host.docker.internal, while Inngest reaches this app from its own container.
    process.env['SECONDLOOP_PUBLIC_BASE_URL'] = 'http://192.168.1.10:3099';
    try {
      const config = loadConfig();
      expect(config.publicBaseUrl).toBe('http://192.168.1.10:3099');
      expect(config.inngest.serveUrl).not.toBe(config.publicBaseUrl);
      expect(config.inngest.serveUrl).toContain('/inngest');
    } finally {
      delete process.env['SECONDLOOP_PUBLIC_BASE_URL'];
    }
  });
});
