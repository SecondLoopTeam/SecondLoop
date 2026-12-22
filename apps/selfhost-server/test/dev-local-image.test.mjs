import { describe, expect, it } from 'vitest';
import {
  BROWSER_IMAGE_INPUTS,
  BROWSER_IMAGE_REPO,
  SANDBOX_IMAGE_REPO,
  browserImageTag,
  hashInputs,
  imageBuildArgs,
  imageProbeArgs,
  inputDigest,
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

describe('browser image inputs are hashed as bytes', () => {
  /**
   * `dev-local` used to read every image input as `'utf8'` text before hashing it. The
   * browser image's inputs are not all text, and a UTF-8 decode is lossy: distinct invalid
   * byte sequences collapse to the same replacement character, so two different files could
   * produce the same content address and an edit would never trigger a rebuild. Reading
   * Buffers is the fix these tests pin.
   */
  it('hashes the bytes, so distinct binary inputs get distinct digests', () => {
    const a = Buffer.from([0xff, 0x00, 0xfe]);
    const b = Buffer.from([0xfe, 0x00, 0xff]);
    expect(inputDigest('font.ttf', a)).not.toBe(inputDigest('font.ttf', b));
  });

  it('does not collapse through a lossy utf8 decode (the old behaviour)', () => {
    // Both bytes are invalid on their own and decode to the same U+FFFD string, which is
    // exactly how a real edit used to keep a stale image alive.
    expect(Buffer.from([0xff]).toString('utf8')).toBe(Buffer.from([0xfe]).toString('utf8'));
    expect(inputDigest('font.ttf', Buffer.from([0xff]))).not.toBe(inputDigest('font.ttf', Buffer.from([0xfe])));
  });

  it('digests text identically whether it arrives as a string or as bytes', () => {
    // Switching `dev-local` from a text read to a Buffer read must not change the address of
    // a purely textual input for any other reason than its bytes.
    expect(inputDigest('entrypoint.mjs', 'const x = 1;\n')).toBe(
      inputDigest('entrypoint.mjs', Buffer.from('const x = 1;\n', 'utf8')),
    );
  });

  it('marks a missing input instead of hashing an empty one', () => {
    expect(inputDigest('apps/browser-image/Dockerfile', null)).toBe('apps/browser-image/Dockerfile:missing');
  });

  it('lists every file the browser Dockerfile bakes in', () => {
    // A file the Dockerfile COPYs but this list omits would leave a stale image in place
    // forever: the content address only changes when a listed input changes.
    expect(BROWSER_IMAGE_INPUTS).toEqual([
      'apps/browser-image/Dockerfile',
      'apps/browser-image/package.json',
      'apps/browser-image/entrypoint.mjs',
      'apps/browser-image/egress-socks5.mjs',
      'apps/browser-image/99-secondloop-aliases.conf',
    ]);
  });

  it('gives the browser image a content address that follows its inputs', () => {
    const current = hashInputs(BROWSER_IMAGE_INPUTS.map((input) => inputDigest(input, Buffer.from(input))));
    const edited = hashInputs(
      BROWSER_IMAGE_INPUTS.map((input) =>
        inputDigest(input, Buffer.from(input === 'apps/browser-image/99-secondloop-aliases.conf' ? 'edited' : input)),
      ),
    );
    expect(browserImageTag(current)).not.toBe(browserImageTag(edited));
  });

  it('changes the content address when egress-socks5.mjs changes', () => {
    const current = hashInputs(BROWSER_IMAGE_INPUTS.map((input) => inputDigest(input, Buffer.from(input))));
    const edited = hashInputs(
      BROWSER_IMAGE_INPUTS.map((input) =>
        inputDigest(input, Buffer.from(input === 'apps/browser-image/egress-socks5.mjs' ? 'edited' : input)),
      ),
    );
    expect(browserImageTag(current)).not.toBe(browserImageTag(edited));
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
