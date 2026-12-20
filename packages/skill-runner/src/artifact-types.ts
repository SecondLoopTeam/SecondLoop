import type { ArtifactType } from '@secondloop/core';

/**
 * The one runtime copy of core's closed media-kind set inside the harness.
 *
 * It is declared as an exhaustive `Record<ArtifactType, string>`, so TypeScript fails the
 * build if core ever grows a `MediaKind` this map does not list. That is the guard against
 * the drift that let a `text` entry material reach the sandbox while `workspace-input` and
 * `output-manifest` still validated against a hand-kept whitelist a type shorter than
 * `ArtifactType`.
 *
 * It is a *local* declaration on purpose: the sandbox image keeps only the pi-* packages
 * installed, so the harness bundle must never leave a bare `@secondloop/core` import
 * external. The bundle build now inlines core and marks only the pi-* packages external
 * (see apps/sandbox-image/package.json), so a runtime value import would *work*, but this
 * exhaustive mirror stays as the compile-time drift guard and keeps the hot path small.
 *
 * The values are the canonical extension (with leading dot) for each media kind.
 */
const ARTIFACT_EXTENSION_BY_TYPE: Record<ArtifactType, string> = {
  markdown: '.md',
  text: '.txt',
  json: '.json',
  image: '.png',
  audio: '.wav',
  video: '.mp4',
  bundle: '.zip',
};

/** Every `ArtifactType`, in a stable order (`Object.keys` follows declaration order). */
export const ARTIFACT_TYPES: readonly ArtifactType[] = Object.keys(
  ARTIFACT_EXTENSION_BY_TYPE,
) as ArtifactType[];

/** Look up the canonical on-disk extension for a media kind. */
export function artifactExtension(type: ArtifactType): string {
  return ARTIFACT_EXTENSION_BY_TYPE[type];
}
