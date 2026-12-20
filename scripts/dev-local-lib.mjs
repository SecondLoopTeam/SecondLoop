/**
 * Pure helpers for `dev-local.mjs`.
 *
 * The image tags are content-addressed on purpose: a fixed `secondloop-sandbox:dev` tag is
 * shared by every checkout on the machine, so rebuilding in one worktree silently retags the
 * image a different worktree's stale `.ok` stamp still claims to describe. The other worktree
 * then boots a sandbox built from someone else's sources and dies on
 * `ERR_MODULE_NOT_FOUND`. Hashing the inputs into the tag itself makes each checkout address
 * exactly the image it built, so two worktrees can never overwrite each other.
 *
 * These live in their own side-effect-free module (rather than inline in `dev-local.mjs`,
 * which runs `main()` on import) so a unit test can exercise the naming and env wiring
 * without mocking docker or spawning anything.
 */

import { createHash } from 'node:crypto';

export const SANDBOX_IMAGE_REPO = 'secondloop-sandbox';
export const BROWSER_IMAGE_REPO = 'secondloop-browser-image';

/**
 * The content address: sha256 over the per-input `name:hash` parts. Identical inputs
 * anywhere on the machine produce the identical value, so identical images share a tag.
 */
export function hashInputs(parts) {
  return createHash('sha256').update(parts.join('|')).digest('hex');
}

/** `<repo>:<wanted>` — the content-addressed image tag. */
export function imageTag(repo, wanted) {
  return `${repo}:${wanted}`;
}

export function sandboxImageTag(wanted) {
  return imageTag(SANDBOX_IMAGE_REPO, wanted);
}

export function browserImageTag(wanted) {
  return imageTag(BROWSER_IMAGE_REPO, wanted);
}

/** `docker images -q` argv that probes for the content-addressed tag (not a global `:dev`). */
export function imageProbeArgs(tag) {
  return ['images', '-q', tag];
}

/** `docker build` argv that tags the freshly built image with its content address. */
export function imageBuildArgs(tag, dockerfile) {
  return ['build', '-t', tag, '-f', dockerfile, '.'];
}

/**
 * The env `apps/selfhost-server` must be launched with so it pulls the exact sandbox and
 * browser images this run just ensured. `config.ts` reads `SECONDLOOP_SANDBOX_IMAGE` and
 * `SECONDLOOP_BROWSER_IMAGE`; its `:dev` defaults stay for docker-compose selfhost
 * deployments, so this only injects the content-addressed tags in dev.
 */
export function serverImageEnv(sandboxTag, browserTag) {
  return {
    SECONDLOOP_SANDBOX_IMAGE: sandboxTag,
    SECONDLOOP_BROWSER_IMAGE: browserTag,
  };
}
