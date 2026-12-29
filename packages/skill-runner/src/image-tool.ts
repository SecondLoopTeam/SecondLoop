import { mkdir, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { AgentTool, AgentToolResult } from '@earendil-works/pi-agent-core';
import { sharedAssetFileName } from '@secondloop/core';
import {
  PathSafetyError,
  assertSubrootContained,
  assertTrustedRoot,
  captureTrustedRoot,
  isPathInside,
  resolveContainedExisting,
  workspaceAlias,
  writeContainedFile,
  type TrustedRoot,
} from './path-safety.js';

/**
 * The image tool, reached through the LLM proxy.
 *
 * It carries the same job-scoped proxy token as the model stream, so a Skill never sees a
 * provider key. Two properties matter beyond "it works":
 *
 * 1. The output lands inside the Skill's own output directory and nowhere else. A tool
 *    that takes an arbitrary path is a file-write primitive wearing a picture's clothes.
 * 2. It is called once per run. Image generation is the single most expensive call in the
 *    golden flow, and a retry loop against a model that keeps returning an error would
 *    burn the node's whole budget before the checkpoint ever sees a result.
 */

export interface ImageToolOptions {
  proxyUrl: string;
  token: string;
  modelRef: string;
  /** Directory the tool may write into; the harness's `/workspace/output`. */
  outputDir: string;
  /**
   * Trusted workspace root used to verify the writable/shared subroots were not replaced by
   * symlinks. Defaults to the parent of `outputDir`.
   */
  workspaceDir?: string;
  /**
   * Directory holding the prefetched shared assets (`/workspace/input/shared`). A
   * `referenceAssetNames` entry is resolved to a real file here, and only a path inside this
   * directory is accepted (mirrors the file-tool confinement). Omitted means references
   * cannot be resolved and are reported as missing rather than fabricated.
   */
  sharedDir?: string;
  /** Injected for tests; defaults to the global fetch. */
  fetchImpl?: typeof fetch;
  /** Overrides the file name; defaults to `generated.png`. */
  fileName?: string;
}

interface ImageProxyResponse {
  /** Base64 image bytes, per the OpenAI images API shape. */
  data?: { b64_json?: string }[];
  error?: { message?: string };
}

export function createImageTool(options: ImageToolOptions): AgentTool {
  const fetchImpl = options.fetchImpl ?? fetch;
  const fileName = options.fileName ?? 'generated.png';
  const outputDir = resolve(options.outputDir);
  const workspaceDir = resolve(options.workspaceDir ?? resolve(outputDir, '..'));
  const trustedRoot = captureTrustedRoot(workspaceDir);
  const aliasRoot = trustedRoot?.realPath ?? workspaceDir;

  return {
    name: 'generate_image',
    label: 'Generate image',
    description:
      'Render one image from a text prompt. Returns the path of the file written under /workspace/output.',
    parameters: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: 'Visual description of the single image to render. No text overlays.',
        },
        referenceAssetNames: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Optional names of uploaded shared assets (in /workspace/input/shared) to use as visual references. Note: the current gateway does not yet support reference images (it returns an explicit 501), so omit this unless the gateway has been upgraded.',
        },
      },
      required: ['prompt'],
      additionalProperties: false,
    } as never,

    execute: async (
      _toolCallId: string,
      params: unknown,
      signal?: AbortSignal,
    ): Promise<AgentToolResult> => {
      const prompt =
        typeof params === 'object' && params !== null
          ? (params as { prompt?: unknown }).prompt
          : undefined;

      if (typeof prompt !== 'string' || prompt.trim() === '') {
        return {
          content: [{ type: 'text', text: 'generate_image requires a non-empty prompt.' }],
          details: undefined,
          isError: true,
        };
      }

      // Resolve any requested shared-asset references to real files inside the shared dir.
      // A name that escapes the directory or does not exist is reported, never fabricated.
      const referencePaths: string[] = [];
      const missingReferences: string[] = [];
      const requestedReferences =
        typeof params === 'object' && params !== null
          ? (params as { referenceAssetNames?: unknown }).referenceAssetNames
          : undefined;
      if (Array.isArray(requestedReferences)) {
        for (const raw of requestedReferences) {
          if (typeof raw !== 'string' || raw === '') continue;
          const resolved = await resolveSharedReference(workspaceDir, options.sharedDir, raw, trustedRoot);
          if (resolved === null) {
            missingReferences.push(raw);
            continue;
          }
          const info = await stat(resolved).catch(() => null);
          if (info === null || !info.isFile()) {
            missingReferences.push(raw);
            continue;
          }
          referencePaths.push(resolved);
        }
      }

      const response = await fetchImpl(`${options.proxyUrl}/images`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          // The proxy, not this process, holds the upstream credential.
          authorization: `Bearer ${options.token}`,
        },
        body: JSON.stringify({
          model: options.modelRef,
          prompt,
          n: 1,
          ...(referencePaths.length === 0 ? {} : { referencePaths }),
        }),
        ...(signal === undefined ? {} : { signal }),
      });

      if (!response.ok) {
        const text = await response.text().catch(() => '');
        return {
          content: [
            {
              type: 'text',
              text: `image generation failed with HTTP ${response.status}: ${text.slice(0, 400)}`,
            },
          ],
          details: undefined,
          isError: true,
        };
      }

      const body = (await response.json()) as ImageProxyResponse;
      const encoded = body.data?.[0]?.b64_json;
      if (typeof encoded !== 'string' || encoded === '') {
        return {
          content: [
            {
              type: 'text',
              text: `image generation returned no image: ${body.error?.message ?? 'empty response'}`,
            },
          ],
          details: undefined,
          isError: true,
        };
      }

      const target = join(outputDir, fileName);
      try {
        // Reject a replaced workspace root before `mkdir` follows it.
        if (trustedRoot !== undefined) await assertTrustedRoot(workspaceDir, trustedRoot);
        await mkdir(outputDir, { recursive: true });
        // Reject an `output/` subroot that is itself a symlink pointing outside the workspace.
        await assertSubrootContained(workspaceDir, outputDir, undefined, trustedRoot);
        await writeContainedFile(outputDir, target, Buffer.from(encoded, 'base64'), undefined, trustedRoot);
      } catch (error) {
        if (error instanceof PathSafetyError) {
          return {
            content: [{ type: 'text', text: 'image generation failed: output directory is not writable' }],
            details: undefined,
            isError: true,
          };
        }
        return {
          content: [{ type: 'text', text: 'image generation failed: cannot write the image file' }],
          details: undefined,
          isError: true,
        };
      }

      // Internal proxy reads use the real host paths above; anything echoed back to the model
      // must be the container alias only. Relative to the captured real root so a symlinked
      // temp prefix (`/tmp` → `/private/tmp`) does not degrade to bare `/workspace`.
      const aliasPath = (absolute: string): string =>
        isPathInside(aliasRoot, absolute)
          ? workspaceAlias(aliasRoot, absolute)
          : workspaceAlias(workspaceDir, absolute);
      const referenceAliases = referencePaths.map((real) => workspaceAlias(aliasRoot, real));
      const referenceNote =
        referenceAliases.length > 0 ? ` (references: ${referenceAliases.join(', ')})` : '';
      const aliasTarget = aliasPath(target);
      return {
        content: [{ type: 'text', text: `Wrote ${aliasTarget}${referenceNote}` }],
        details: {
          path: aliasTarget,
          ...(referenceAliases.length === 0 ? {} : { referencePaths: referenceAliases }),
          ...(missingReferences.length === 0 ? {} : { missingReferences }),
        },
      };
    },
  };
}

/**
 * Resolve a shared-asset reference name to a real file inside `sharedDir`.
 *
 * Only a flat file name is accepted (no separators). The shared dir must still be a real
 * directory inside the trusted workspace (a replaced `input/shared` symlink is refused), and
 * the resolved file must stay inside it after `realpath`. Returns null when the name is
 * unsafe, the directory is unset, the subroot is not real, or the target escapes.
 */
async function resolveSharedReference(
  workspaceDir: string,
  sharedDir: string | undefined,
  name: string,
  expectedRoot?: TrustedRoot,
): Promise<string | null> {
  if (sharedDir === undefined) return null;
  if (name.includes('/') || name.includes('\\') || name.includes('\0')) return null;
  const root = resolve(sharedDir);
  // Resolve the asset *name* through the same deterministic naming function the harness used
  // to write the file, so a Chinese name like `品牌 Logo.png` maps to its hashed on-disk name
  // instead of failing with missingReferences (Issue #33 P1-7).
  const candidate = resolve(root, sharedAssetFileName(name));
  try {
    await assertSubrootContained(workspaceDir, root, undefined, expectedRoot);
    return await resolveContainedExisting(root, candidate, undefined, expectedRoot);
  } catch (error) {
    void error;
    // Missing file, symlink loop, or a swapped-out shared root: report as missing.
    return null;
  }
}
