import { describe, expect, it } from 'vitest';
import {
  DEFAULT_BROWSER_MCP_TIMEOUT_MS,
  buildOutputManifestRetryPrompt,
  deriveAgentEventUrl,
} from './main.js';

/**
 * The event endpoint is derived from the control URL so a deployment that already wired
 * `SECONDLOOP_CONTROL_URL` gains the reporter without a new variable. A wrong derivation
 * would silently post events to a 404 and the execution log would stay empty, so the mapping
 * is pinned here.
 */
describe('deriveAgentEventUrl', () => {
  it('maps the control sibling path to the agent-event sibling', () => {
    expect(deriveAgentEventUrl('http://control.test/api/internal/control')).toBe(
      'http://control.test/api/internal/agent-event',
    );
  });

  it('ignores a query string on the control URL', () => {
    expect(deriveAgentEventUrl('http://control.test/api/internal/control?x=1')).toBe(
      'http://control.test/api/internal/agent-event',
    );
  });

  it('returns empty when there is no control URL (reporting disabled)', () => {
    expect(deriveAgentEventUrl('')).toBe('');
  });

  it('leaves a non-control URL untouched', () => {
    expect(deriveAgentEventUrl('http://control.test/api/internal/stall')).toBe(
      'http://control.test/api/internal/stall',
    );
  });
});

describe('output manifest retry prompt', () => {
  it('lists the complete legal type enum explicitly', () => {
    const prompt = buildOutputManifestRetryPrompt('artifacts[0]: type must be one of ...');
    expect(prompt).toContain('markdown, text, json, image, audio, video, bundle');
    expect(prompt).toContain('schemaVersion: 1');
    expect(prompt).toContain('relativePath, type, mimeType');
  });
});

describe('browser MCP call timeout default (P0-3)', () => {
  it('covers the 30-minute takeover idle window plus margin instead of 6 minutes', () => {
    expect(DEFAULT_BROWSER_MCP_TIMEOUT_MS).toBeGreaterThanOrEqual(30 * 60 * 1000);
    expect(DEFAULT_BROWSER_MCP_TIMEOUT_MS).toBeGreaterThan(360_000);
  });
});
