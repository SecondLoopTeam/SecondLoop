import { describe, expect, it } from 'vitest';
import {
  BROWSER_IMAGE_REPO,
  SANDBOX_IMAGE_REPO,
  browserImageTag,
  hashInputs,
  imageBuildArgs,
  imageProbeArgs,
  sandboxImageTag,
  serverImageEnv,
} from '../../../scripts/dev-local-lib.mjs';

/**
 * dev-local used to build both images under a single global `:dev` tag. Any worktree that
 * rebuilt overwrote the tag another worktree's still-valid `.ok` stamp pointed at, so that
 * other worktree booted a sandbox built from someone else's sources and died on
 * `ERR_MODULE_NOT_FOUND`. These tests pin the fix: tags are content-addressed, docker is
 * probed/built with that exact tag, and the control plane is launched with the matching
 * `SECONDLOOP_SANDBOX_IMAGE` / `SECONDLOOP_BROWSER_IMAGE`.
 *
 * The pure helpers are tested directly; nothing here runs docker or spawns a process.
 */

const sandboxParts = ['apps/sandbox-image/Dockerfile:aaa', 'packages/skill-runner/src/main.ts:bbb'];
const otherParts = ['apps/sandbox-image/Dockerfile:aaa', 'packages/skill-runner/src/main.ts:ccc'];

describe('content-addressed image tags', () => {
  it('derives the same tag from identical inputs', () => {
    expect(hashInputs(sandboxParts)).toBe(hashInputs([...sandboxParts]));
    expect(sandboxImageTag(hashInputs(sandboxParts))).toBe(sandboxImageTag(hashInputs([...sandboxParts])));
  });

  it('derives a different tag when any input changes', () => {
    const a = hashInputs(sandboxParts);
    const b = hashInputs(otherParts);
    expect(a).not.toBe(b);
    expect(sandboxImageTag(a)).not.toBe(sandboxImageTag(b));
  });

  it('does not collide across repositories for the same content address', () => {
    const wanted = hashInputs(sandboxParts);
    expect(sandboxImageTag(wanted)).toBe(`${SANDBOX_IMAGE_REPO}:${wanted}`);
    expect(browserImageTag(wanted)).toBe(`${BROWSER_IMAGE_REPO}:${wanted}`);
    expect(sandboxImageTag(wanted)).not.toBe(browserImageTag(wanted));
  });

  it('never produces the shared global :dev tag that caused cross-worktree overwrites', () => {
    const wanted = hashInputs(sandboxParts);
    expect(sandboxImageTag(wanted)).not.toBe('secondloop-sandbox:dev');
    expect(browserImageTag(wanted)).not.toBe('secondloop-browser-image:dev');
  });

  it('models two worktrees on different commits getting disjoint tags', () => {
    // A different commit means different harness source bytes, hence a different content hash.
    const worktreeFromMain = sandboxImageTag(hashInputs(sandboxParts));
    const worktreeFromBranch = sandboxImageTag(hashInputs(otherParts));
    expect(worktreeFromMain).not.toBe(worktreeFromBranch);
    // ...so rebuilding in one worktree can only ever retag its own image.
    expect(worktreeFromMain.endsWith(hashInputs(sandboxParts))).toBe(true);
  });
});

describe('docker invocation uses the content-addressed tag', () => {
  it('probes docker images by the hashed tag, not a global :dev', () => {
    const tag = sandboxImageTag(hashInputs(sandboxParts));
    expect(imageProbeArgs(tag)).toEqual(['images', '-q', tag]);
    expect(imageProbeArgs(tag)).not.toContain('secondloop-sandbox:dev');
  });

  it('tags the built image with the hashed tag', () => {
    const tag = sandboxImageTag(hashInputs(sandboxParts));
    expect(imageBuildArgs(tag, 'apps/sandbox-image/Dockerfile')).toEqual([
      'build',
      '-t',
      tag,
      '-f',
      'apps/sandbox-image/Dockerfile',
      '.',
    ]);
  });
});

describe('server env', () => {
  it('injects the exact content-addressed tags the run ensured', () => {
    const sandboxTag = sandboxImageTag(hashInputs(sandboxParts));
    const browserTag = browserImageTag(hashInputs(['apps/browser-image/Dockerfile:ddd']));

    // Mirrors dev-local's `const serverEnv = { ...serverImageEnv(...), ... }`.
    const serverEnv = { ...serverImageEnv(sandboxTag, browserTag), SECONDLOOP_DATABASE_URL: 'x' };

    expect(serverEnv.SECONDLOOP_SANDBOX_IMAGE).toBe(sandboxTag);
    expect(serverEnv.SECONDLOOP_BROWSER_IMAGE).toBe(browserTag);
  });

  it('returns only the two image variables', () => {
    expect(serverImageEnv('secondloop-sandbox:1', 'secondloop-browser-image:2')).toEqual({
      SECONDLOOP_SANDBOX_IMAGE: 'secondloop-sandbox:1',
      SECONDLOOP_BROWSER_IMAGE: 'secondloop-browser-image:2',
    });
  });
});
