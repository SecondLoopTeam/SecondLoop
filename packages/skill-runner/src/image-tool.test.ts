import { describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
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
      const sharedDir = join(root, 'input', 'shared');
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
      expect(body.referencePaths).toEqual([await realpath(join(sharedDir, 'Logo.png'))]);
      // The proxy body uses real host paths, but the model-facing result must only see aliases.
      const details = result.details as { referencePaths?: string[] };
      expect(details.referencePaths).toEqual(['/workspace/input/shared/Logo.png']);
      expect(JSON.stringify(result.content)).toContain('/workspace/input/shared/Logo.png');
      expect(JSON.stringify(result.content)).not.toContain(root);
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

  it('drops a shared-asset symlink that points outside the shared directory (Issue #182)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'secondloop-image-link-'));
    const outside = await mkdtemp(join(tmpdir(), 'sl-image-outside-'));
    try {
      const outputDir = join(root, 'output');
      const sharedDir = join(root, 'shared');
      const { mkdir } = await import('node:fs/promises');
      await mkdir(outputDir, { recursive: true });
      await mkdir(sharedDir, { recursive: true });

      const secret = join(outside, 'secret.png');
      await writeFile(secret, PNG_BYTES);
      await symlink(secret, join(sharedDir, 'Logo.png'));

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
        prompt: 'use the logo',
        referenceAssetNames: ['Logo.png'],
      });

      expect(result.isError).toBeUndefined();
      const body = seen[0]?.body as { referencePaths?: string[] };
      expect(body.referencePaths).toBeUndefined();
      expect(JSON.stringify(result.details)).toContain('missingReferences');
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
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
      expect(body.referencePaths).toEqual([await realpath(join(sharedDir, diskName))]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

/**
 * Issue #182 R1 P0: the writable/shared *subroots* can themselves be swapped for symlinks.
 * Each must be verified against the trusted workspace before being trusted as a root.
 */
describe('generate_image subroot hardening (Issue #182 R1)', () => {
  it('drops references when the shared subroot itself is a symlink to an outside directory', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sl-image-subroot-'));
    const outside = await mkdtemp(join(tmpdir(), 'sl-image-subroot-out-'));
    try {
      const { mkdir } = await import('node:fs/promises');
      const outputDir = join(root, 'output');
      await mkdir(outputDir, { recursive: true });
      await mkdir(join(outside, 'shared'), { recursive: true });
      await writeFile(join(outside, 'shared', 'Logo.png'), PNG_BYTES);
      // Replace `<root>/shared` with a symlink to the outside directory.
      await symlink(join(outside, 'shared'), join(root, 'shared'));

      const seen: { body: unknown }[] = [];
      const tool = createImageTool({
        proxyUrl: 'http://control.test/api/llm/proxy',
        token: 'job-token',
        modelRef: 'image-model',
        outputDir,
        sharedDir: join(root, 'shared'),
        fetchImpl: async (_input, init) => {
          seen.push({ body: JSON.parse(String(init?.body ?? '{}')) });
          return new Response(
            JSON.stringify({ data: [{ b64_json: PNG_BYTES.toString('base64') }] }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
      });

      const result = await tool.execute('call-1', {
        prompt: 'use the logo',
        referenceAssetNames: ['Logo.png'],
      });

      expect(result.isError).toBeUndefined();
      const body = seen[0]?.body as { referencePaths?: string[] };
      expect(body.referencePaths).toBeUndefined();
      expect(JSON.stringify(result.details)).toContain('missingReferences');
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  it('refuses to write when the output subroot itself is a symlink to an outside directory', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sl-image-subroot-out-'));
    const outside = await mkdtemp(join(tmpdir(), 'sl-image-subroot-realdir-'));
    try {
      const { mkdir } = await import('node:fs/promises');
      await mkdir(join(outside, 'real-output'), { recursive: true });
      await symlink(join(outside, 'real-output'), join(root, 'output'));

      const tool = createImageTool({
        proxyUrl: 'http://control.test/api/llm/proxy',
        token: 'job-token',
        modelRef: 'image-model',
        outputDir: join(root, 'output'),
        fetchImpl: async () =>
          new Response(JSON.stringify({ data: [{ b64_json: PNG_BYTES.toString('base64') }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      });

      const result = await tool.execute('call-1', { prompt: 'a lake' });

      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain('output directory is not writable');
      await expect(readFile(join(outside, 'real-output', 'generated.png'))).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });
});

describe('image reference aliases under a symlinked root ancestor (Issue #182 R4)', () => {
  it('returns /workspace/input/shared/Logo.png when the workspace path passes through a symlink', async () => {
    const realBase = await mkdtemp(join(tmpdir(), 'sl-alias-real-'));
    const holder = await mkdtemp(join(tmpdir(), 'sl-alias-holder-'));
    try {
      const aliasParent = join(holder, 'link');
      await symlink(realBase, aliasParent);
      const workspaceDir = join(aliasParent, 'ws');
      await mkdir(join(realBase, 'ws', 'output'), { recursive: true });
      await mkdir(join(realBase, 'ws', 'input', 'shared'), { recursive: true });
      await writeFile(join(realBase, 'ws', 'input', 'shared', 'Logo.png'), PNG_BYTES);

      const seen: { body: unknown }[] = [];
      const tool = createImageTool({
        proxyUrl: 'http://control.test/api/llm/proxy',
        token: 'job-token',
        modelRef: 'image-model',
        outputDir: join(workspaceDir, 'output'),
        sharedDir: join(workspaceDir, 'input', 'shared'),
        workspaceDir,
        fetchImpl: async (_input, init) => {
          seen.push({ body: JSON.parse(String(init?.body ?? '{}')) });
          return new Response(
            JSON.stringify({ data: [{ b64_json: PNG_BYTES.toString('base64') }] }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
      });

      const result = await tool.execute('call-1', {
        prompt: 'use the logo',
        referenceAssetNames: ['Logo.png'],
      });

      expect(result.isError).toBeUndefined();
      const body = seen[0]?.body as { referencePaths?: string[] };
      expect(body.referencePaths).toEqual([
        await realpath(join(realBase, 'ws', 'input', 'shared', 'Logo.png')),
      ]);
      const details = result.details as { path?: string; referencePaths?: string[] };
      expect(details.referencePaths).toEqual(['/workspace/input/shared/Logo.png']);
      expect(details.path).toBe('/workspace/output/generated.png');
      expect(JSON.stringify(result.content)).toContain('/workspace/input/shared/Logo.png');
      expect(JSON.stringify(result)).not.toContain(realBase);
    } finally {
      await rm(realBase, { recursive: true, force: true });
      await rm(holder, { recursive: true, force: true });
    }
  });
});
