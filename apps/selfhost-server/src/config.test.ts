import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

/**
 * Startup configuration is the one place where a mistake must fail loudly and by name.
 *
 * Every adapter takes a config slice instead of reading `process.env`, so a missing
 * variable surfaces here. If it surfaced later it would look like a provider 401 or a
 * sandbox that silently cannot reach anything — both of which cost far more to trace.
 *
 * Model credentials are deliberately not in that set: the control plane must boot without
 * them, so the workbench can be opened and the credentials entered there.
 */

const REQUIRED = {
  SECONDLOOP_DATABASE_URL: 'postgres://secondloop@127.0.0.1:5432/secondloop',
  SECONDLOOP_SIGNING_KEY: 'test-signing-key',
  SECONDLOOP_EVENT_KEY: 'test-event-key',
} as const;

/** Model settings. Cleared for every case so a developer's shell cannot colour a result. */
const MODEL_VARS = [
  'SECONDLOOP_LLM_BASE_URL',
  'SECONDLOOP_LLM_API_KEY',
  'SECONDLOOP_LLM_MODEL',
  'SECONDLOOP_IMAGE_MODEL',
] as const;

const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const [key, value] of Object.entries(REQUIRED)) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }
  for (const key of MODEL_VARS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  for (const key of [...Object.keys(REQUIRED), ...MODEL_VARS]) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

describe('loadConfig', () => {
  it('resolves the required slices', () => {
    const config = loadConfig();
    expect(config.databaseUrl).toBe(REQUIRED.SECONDLOOP_DATABASE_URL);
    expect(config.sandboxLimits.pidsLimit).toBe(256);
  });

  it('names the missing variable instead of failing later', () => {
    delete process.env['SECONDLOOP_EVENT_KEY'];
    expect(() => loadConfig()).toThrow(/SECONDLOOP_EVENT_KEY/u);
  });

  it('boots without any model credentials', () => {
    const config = loadConfig();
    expect(config.llm.baseUrl).toBe('');
    expect(config.llm.apiKey).toBe('');
    expect(config.llm.defaultModel).toBe('gpt-4o-mini');
    expect(config.imageModel).toBe('gpt-image-2');
  });

  it('takes the model settings from the environment when they are set', () => {
    process.env['SECONDLOOP_LLM_BASE_URL'] = 'https://llm.example/v1';
    process.env['SECONDLOOP_LLM_API_KEY'] = 'test-llm-key';
    process.env['SECONDLOOP_LLM_MODEL'] = 'fixture/agent-model';
    process.env['SECONDLOOP_IMAGE_MODEL'] = 'fixture/image-model';

    const config = loadConfig();
    expect(config.llm.baseUrl).toBe('https://llm.example/v1');
    expect(config.llm.apiKey).toBe('test-llm-key');
    expect(config.llm.defaultModel).toBe('fixture/agent-model');
    expect(config.imageModel).toBe('fixture/image-model');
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

describe('node timeout budget', () => {
  // The per-node ceiling is what stops a wedged step from holding the whole run; a silent
  // change to the fallback would only show up as a run that never ends.
  it('falls back to the 900s active wall-clock default when nothing is configured', () => {
    delete process.env.SECONDLOOP_NODE_TIMEOUT_SEC;
    delete process.env.SECONDLOOP_STEP_MAX_ACTIVE_WALLCLOCK_SEC;
    expect(loadConfig().nodeTimeoutSec).toBe(900);
  });

  it('honours an explicit override', () => {
    process.env.SECONDLOOP_NODE_TIMEOUT_SEC = '45';
    try {
      expect(loadConfig().nodeTimeoutSec).toBe(45);
    } finally {
      delete process.env.SECONDLOOP_NODE_TIMEOUT_SEC;
    }
  });
});
