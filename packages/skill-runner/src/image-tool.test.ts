import { describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createImageTool } from './image-tool.js';

/**
 * The image tool's contract with the proxy and the workspace.
 *
 * Three things are pinned here because each has a failure mode that is invisible in a
 * happy-path manual run: writing outside the output directory, sending the upstream key
 * instead of the job token, and looping on an error until the node's budget is gone.
 */

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

async function withOutput<T>(run: (outputDir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'secondloop-image-'));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe('generate_image tool', () => {
  it('writes the decoded image inside the output directory and reports the path', async () => {
    await withOutput(async (outputDir) => {
      const seen: { url: string; headers: Record<string, string>; body: unknown }[] = [];
      const tool = createImageTool({
        proxyUrl: 'http://control.test/api/llm/proxy',
        token: 'job-token',
        modelRef: 'image-model',
        outputDir,
        fetchImpl: async (input, init) => {
          seen.push({
            url: String(input),
            headers: (init?.headers ?? {}) as Record<string, string>,
            body: JSON.parse(String(init?.body ?? '{}')),
          });
          return new Response(
            JSON.stringify({ data: [{ b64_json: PNG_BYTES.toString('base64') }] }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
      });

      const result = await tool.execute('call-1', { prompt: 'a calm lake at dawn' });

      expect(result.isError).toBeUndefined();
      const written = await readFile(join(outputDir, 'generated.png'));
      expect(written.equals(PNG_BYTES)).toBe(true);

      // The job token travels, never a provider key, and the prompt reaches the proxy.
      expect(seen[0]?.headers.authorization).toBe('Bearer job-token');
      expect(seen[0]?.body).toMatchObject({ prompt: 'a calm lake at dawn', n: 1 });
    });
  });

  it('reports a proxy failure as an error result instead of throwing', async () => {
    await withOutput(async (outputDir) => {
      const tool = createImageTool({
        proxyUrl: 'http://control.test/api/llm/proxy',
        token: 'job-token',
        modelRef: 'image-model',
        outputDir,
        fetchImpl: async () => new Response('upstream refused', { status: 502 }),
      });

      const result = await tool.execute('call-1', { prompt: 'anything' });

      // A thrown error would abort the whole agent loop; a tool error lets the model
      // decide, and the node still fails cleanly if it cannot recover.
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain('502');
    });
  });

  it('rejects an empty prompt without calling the proxy', async () => {
    await withOutput(async (outputDir) => {
      let called = false;
      const tool = createImageTool({
        proxyUrl: 'http://control.test/api/llm/proxy',
        token: 'job-token',
        modelRef: 'image-model',
        outputDir,
        fetchImpl: async () => {
          called = true;
          return new Response('{}', { status: 200 });
        },
      });

      const result = await tool.execute('call-1', { prompt: '   ' });

      expect(result.isError).toBe(true);
      expect(called).toBe(false);
    });
  });

  it('resolves referenceAssetNames to real shared files and passes their paths', async () => {
    const root = await mkdtemp(join(tmpdir(), 'secondloop-image-ref-'));
    try {
      const outputDir = join(root, 'output');
      const sharedDir = join(root, 'shared');
      const { mkdir } = await import('node:fs/promises');
      await mkdir(outputDir, { recursive: true });
      await mkdir(sharedDir, { recursive: true });
      await writeFile(join(sharedDir, 'Logo.png'), PNG_BYTES);

      const seen: { body: unknown }[] = [];
      const tool = createImageTool({
        proxyUrl: 'http://control.test/api/llm/proxy',
        token: 'job-token',
        modelRef: 'image-model',
        outputDir,
        sharedDir,
        fetchImpl: async (_input, init) => {
          seen.push({ body: JSON.parse(String(init?.body ?? '{}')) });
          return new Response(
            JSON.stringify({ data: [{ b64_json: PNG_BYTES.toString('base64') }] }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
      });

      const result = await tool.execute('call-1', {
        prompt: 'add the logo',
        referenceAssetNames: ['Logo.png'],
      });

      expect(result.isError).toBeUndefined();
      const body = seen[0]?.body as { referencePaths?: string[] };
      expect(body.referencePaths).toEqual([join(sharedDir, 'Logo.png')]);
      expect(JSON.stringify(result.details)).toContain('referencePaths');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('drops an escaping reference into missingReferences without passing it through', async () => {
    const root = await mkdtemp(join(tmpdir(), 'secondloop-image-ref-'));
    try {
      const outputDir = join(root, 'output');
      const sharedDir = join(root, 'shared');
      const { mkdir } = await import('node:fs/promises');
      await mkdir(outputDir, { recursive: true });
      await mkdir(sharedDir, { recursive: true });

      const seen: { body: unknown }[] = [];
      const tool = createImageTool({
        proxyUrl: 'http://control.test/api/llm/proxy',
        token: 'job-token',
        modelRef: 'image-model',
        outputDir,
        sharedDir,
        fetchImpl: async (_input, init) => {
          seen.push({ body: JSON.parse(String(init?.body ?? '{}')) });
          return new Response(
            JSON.stringify({ data: [{ b64_json: PNG_BYTES.toString('base64') }] }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
      });

      await tool.execute('call-1', { prompt: 'x', referenceAssetNames: ['../../etc/passwd'] });

      const body = seen[0]?.body as { referencePaths?: string[] };
      expect(body.referencePaths).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

/**
 * Issue #33 P1-7: a Chinese asset name must resolve to the file the harness wrote under the
 * deterministic naming function, not fail with missingReferences.
 */
describe('generate_image tool — Chinese reference asset name', () => {
  it('resolves a Chinese name to its deterministic on-disk file', async () => {
    const { sharedAssetFileName } = await import('@secondloop/core');
    const root = await mkdtemp(join(tmpdir(), 'secondloop-image-cn-'));
    try {
      const outputDir = join(root, 'output');
      const sharedDir = join(root, 'shared');
      const { mkdir } = await import('node:fs/promises');
      await mkdir(outputDir, { recursive: true });
      await mkdir(sharedDir, { recursive: true });
      const diskName = sharedAssetFileName('品牌 Logo.png');
      await writeFile(join(sharedDir, diskName), PNG_BYTES);

      const seen: { body: unknown }[] = [];
      const tool = createImageTool({
        proxyUrl: 'http://control.test/api/llm/proxy',
        token: 'job-token',
        modelRef: 'image-model',
        outputDir,
        sharedDir,
        fetchImpl: async (_input, init) => {
          seen.push({ body: JSON.parse(String(init?.body ?? '{}')) });
          return new Response(
            JSON.stringify({ data: [{ b64_json: PNG_BYTES.toString('base64') }] }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
      });

      const result = await tool.execute('call-1', {
        prompt: 'use the brand logo',
        referenceAssetNames: ['品牌 Logo.png'],
      });

      expect(result.isError).toBeUndefined();
      const body = seen[0]?.body as { referencePaths?: string[] };
      expect(body.referencePaths).toEqual([join(sharedDir, diskName)]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
