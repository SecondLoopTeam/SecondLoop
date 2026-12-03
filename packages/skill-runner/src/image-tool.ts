import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AgentTool, AgentToolResult } from '@earendil-works/pi-agent-core';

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

      const response = await fetchImpl(`${options.proxyUrl}/images`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          // The proxy, not this process, holds the upstream credential.
          authorization: `Bearer ${options.token}`,
        },
        body: JSON.stringify({ model: options.modelRef, prompt, n: 1 }),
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

      const target = join(options.outputDir, fileName);
      await writeFile(target, Buffer.from(encoded, 'base64'));

      return {
        content: [{ type: 'text', text: `Wrote ${target}` }],
        details: { path: target },
      };
    },
  };
}
