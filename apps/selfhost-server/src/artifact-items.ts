import type { ArtifactEnvelope, ArtifactNode } from '@secondloop/core';
import { materializeListItems } from '@secondloop/core';
import type { Dependencies } from './deps.js';

const LOCAL_URI_PREFIX = 'sl://local/';

/**
 * Materialise a whole-step list artifact's `items` from its stored JSON body.
 *
 * A Skill that produces a `list` artifact only writes the JSON array; nothing in the
 * container knows about the item dimension, so the envelope arrives with no `items` and a
 * downstream `fanout='element'` step sees zero source entries ("list-shaped but empty"). This
 * reads the stored body and derives one {@link ArtifactItem} per row with a deterministic
 * `elementId`, so a downstream fan-out — and `firstN` trial scoping — has something to run.
 *
 * It is a strict no-op when the artifact is not a whole-step list, already carries `items`,
 * or its body is missing / not a JSON array (non-array and malformed payloads are left
 * untouched rather than failing the run); an empty array yields `items: []`, which is a
 * valid, explicitly-empty list rather than an unknown one.
 */
export async function hydrateListArtifactItems(
  deps: Pick<Dependencies, 'storage'>,
  node: Pick<ArtifactNode, 'dataType'> | undefined,
  artifact: ArtifactEnvelope,
): Promise<ArtifactEnvelope> {
  if (node === undefined || node.dataType.cardinality !== 'list') return artifact;
  // Only a JSON list has per-element rows we can derive; a binary/image list would otherwise
  // read its whole (possibly large) body just to fail JSON.parse. Gate before the read.
  if (artifact.type !== 'json' && node.dataType.media !== 'json') return artifact;
  // Items already known (a manifest-declared list, an aggregate, or a prior hydration) win.
  if (artifact.items !== undefined) return artifact;
  // A per-item artifact is already one element's slice, not a list to expand again.
  if (artifact.itemKey !== undefined && artifact.itemKey !== '') return artifact;
  if (!artifact.storageUri.startsWith(LOCAL_URI_PREFIX)) return artifact;

  let text: string;
  try {
    const bytes = await deps.storage.readObject(
      artifact.storageUri.slice(LOCAL_URI_PREFIX.length),
    );
    text = Buffer.from(bytes).toString('utf8');
  } catch {
    return artifact;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return artifact;
  }
  if (!Array.isArray(parsed)) return artifact;
  // `canonicalJson` refuses non-finite numbers (`JSON.parse('1e400')` → Infinity), so a
  // malformed-but-parseable body must not turn into a step failure: leave it untouched.
  try {
    return { ...artifact, items: materializeListItems(parsed) };
  } catch {
    return artifact;
  }
}
