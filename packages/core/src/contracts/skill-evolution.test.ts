import { describe, expect, it } from 'vitest';
import { shouldEvolve } from '../graph/skill-evolve-trigger.js';
import {
  SKILL_EVOLUTION_ROUTES,
  SKILL_EVOLVE_REQUESTED_EVENT,
  SKILL_EVOLVE_SELF_TEST_TIMEOUT_MS,
  SKILL_EVOLVE_TOOL_NAME,
  SKILL_SCRIPT_MAX_BYTES,
  SKILL_SCRIPT_STDERR_MAX_BYTES,
  SKILL_SCRIPT_STDOUT_MAX_BYTES,
  SKILL_SCRIPT_TIMEOUT_MS,
  SKILL_VARIANT_MAX_BYTES,
  diffSkillVariants,
} from './skill-evolution.js';
import type { SkillRunInsights, SkillRunSignals } from './skill-evolution.js';

/**
 * The shared Issue #42 constants, the pure package diff and the frozen route paths.
 *
 * These are the numbers WP1–WP7 copy; a silent change here (a 16 KiB cap becoming 64 KiB, a
 * route path losing its plural) would let two work packages disagree without failing a type
 * check, so the values are pinned literally.
 */

describe('skill evolution constants', () => {
  it('pins the shared tool name, limits, timeout, retry count and event name', () => {
    expect(SKILL_EVOLVE_TOOL_NAME).toBe('run_skill_script');
    expect(SKILL_SCRIPT_MAX_BYTES).toBe(128 * 1024);
    expect(SKILL_VARIANT_MAX_BYTES).toBe(512 * 1024);
    expect(SKILL_SCRIPT_TIMEOUT_MS).toBe(30_000);
    expect(SKILL_SCRIPT_STDOUT_MAX_BYTES).toBe(16 * 1024);
    expect(SKILL_SCRIPT_STDERR_MAX_BYTES).toBe(16 * 1024);
    expect(SKILL_EVOLVE_SELF_TEST_TIMEOUT_MS).toBe(60_000);
    expect(SKILL_EVOLVE_REQUESTED_EVENT).toBe('secondloop/skill.evolve.requested');
  });

  it('pins the evolution route paths the server implements and the client calls', () => {
    expect(SKILL_EVOLUTION_ROUTES).toEqual({
      state: '/workbench/evolution',
      accept: '/workbench/evolution/proposals/:id/accept',
      reject: '/workbench/evolution/proposals/:id/reject',
      restore: '/workbench/evolution/restore',
      records: '/workbench/evolution/records',
      record: '/workbench/evolution/records/proposal',
      markRecordsRead: '/workbench/evolution/records/read',
      // Issue #107 Wave 0: immutable version / trial routes.
      versions: '/workbench/evolution/versions',
      promote: '/workbench/evolution/versions/:id/promote',
      retire: '/workbench/evolution/versions/:id/retire',
      rollbackTo: '/workbench/evolution/versions/rollback-to',
      trial: '/workbench/evolution/trials/:id',
      trials: '/workbench/evolution/trials',
    });
  });
});

describe('diffSkillVariants', () => {
  it('reports the first fork as every script added and the body changed', () => {
    expect(diffSkillVariants(undefined, { skillMarkdown: '# v1', scripts: { 'b.py': 'b', 'a.py': 'a' } })).toEqual({
      skillMarkdownChanged: true,
      scripts: { added: ['a.py', 'b.py'], updated: [], removed: [] },
    });
  });

  it('treats scripts as a whole set: added, updated and removed in one diff', () => {
    const diff = diffSkillVariants(
      { skillMarkdown: '# same', scripts: { 'keep.py': 'same', 'edit.py': 'old', 'drop.py': 'bye' } },
      { skillMarkdown: '# same', scripts: { 'keep.py': 'same', 'edit.py': 'new', 'add.py': 'hi' } },
    );
    expect(diff).toEqual({
      skillMarkdownChanged: false,
      scripts: { added: ['add.py'], updated: ['edit.py'], removed: ['drop.py'] },
    });
  });

  it('reports no change for an empty scripts map versus an absent one', () => {
    expect(diffSkillVariants({ skillMarkdown: '# same' }, { skillMarkdown: '# same', scripts: {} })).toEqual({
      skillMarkdownChanged: false,
      scripts: { added: [], updated: [], removed: [] },
    });
  });

  it('reports every script removed when the variant is dropped', () => {
    expect(diffSkillVariants({ skillMarkdown: '# v1', scripts: { 'a.py': 'a' } }, undefined)).toEqual({
      skillMarkdownChanged: true,
      scripts: { added: [], updated: [], removed: ['a.py'] },
    });
  });
});

describe('shouldEvolve contract', () => {
  const signals: SkillRunSignals = {
    outcome: 'failed',
    hasToolError: true,
    hasScriptErrorOrTimeout: false,
    hadStall: false,
    hadTakeoverOrHint: false,
    aborted: false,
    externalNoise: false,
    repeatedMechanicalOps: false,
    existingScriptCount: 0,
  };

  it('accepts the insights row shape and returns a boolean placeholder until WP4 fills it', () => {
    const insights: Pick<SkillRunInsights, 'outcome' | 'signals'> = { outcome: 'failed', signals };
    expect(typeof shouldEvolve(insights)).toBe('boolean');
  });
});
