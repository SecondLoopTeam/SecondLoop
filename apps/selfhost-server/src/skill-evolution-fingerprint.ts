import { canonicalJson, sha256Hex, type StepNode } from '@secondloop/core';

/**
 * Step-definition fingerprint (Issue #68).
 *
 * A sha256 over the canonical JSON of everything that defines what one step runs:
 * its `config` (objective / instructions / parameter bindings), its full `inputs`/`outputs`
 * `PortSpec` set (including `dataType.requiredFields`), `skillRef.skillId`, the variant body
 * plus its companion scripts (keys sorted), and `lightSpec` for light steps.
 *
 * `canonicalJson` sorts every object key and drops undefined entries, matching
 * `stepSourceIdentity` in `input-hash.ts` so a draft round-tripped through jsonb hashes
 * byte-identically. A change to any of these means the operator edited the step, which
 * unlocks one more Case B evolution and resets the repair brake.
 */
export function computeStepDefinitionFingerprint(node: StepNode): string {
  const variant = node.skillRef?.variant;
  const sortedScripts: Record<string, string> = {};
  if (variant?.scripts !== undefined) {
    for (const key of Object.keys(variant.scripts).sort()) {
      const source = variant.scripts[key];
      if (typeof source === 'string') sortedScripts[key] = source;
    }
  }
  return sha256Hex(
    canonicalJson({
      config: node.config ?? {},
      inputs: node.inputs ?? [],
      outputs: node.outputs ?? [],
      skillId: node.skillRef?.skillId ?? null,
      lightSpec: node.lightSpec ?? null,
      // Issue #89: a deterministic MCP step's binding is part of what defines it, so editing
      // the server/tool/arguments/noCache unlocks an evolution and marks its artifacts stale.
      // Only folded for an MCP node, so every non-MCP fingerprint stays byte-identical.
      ...(node.mcp === undefined ? {} : { mcp: node.mcp }),
      ...(variant === undefined
        ? {}
        : {
            variant: {
              skillMarkdown: variant.skillMarkdown ?? '',
              scripts: sortedScripts,
            },
          }),
    }),
  );
}
