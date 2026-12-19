import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MEDIA_EXTENSIONS } from '@secondloop/core';
import type { ArtifactType } from '@secondloop/core';
import type { SkillFrontmatter } from './skill-manifest.js';
import {
  DEFAULT_PREFETCH_THRESHOLD_BYTES,
  prepareWorkspaceInput,
  WorkspaceInputError,
} from './workspace-input.js';

/**
 * `prepareWorkspaceInput` needs a real filesystem and real `fetch`, so these tests use a
 * temporary directory and a loopback HTTP server. No external network is involved.
 */

let root: string;
let inputDir: string;
let server: Server;
let baseUrl: string;
/** Requests the stub served, so the "not downloaded" assertions are observable. */
let servedPaths: string[];

const BLACKBOARD = {
  version: 7,
  contentHash: 'sha256:abc',
  entries: { brief: 'a lighthouse at dusk' },
  assetUris: {},
};

beforeAll(async () => {
  server = createServer((req, res) => {
    const path = req.url ?? '/';
    servedPaths.push(path);
    if (path === '/files/small.md') {
      res.writeHead(200, { 'content-type': 'text/markdown' });
      res.end('small artifact body');
      return;
    }
    if (path === '/files/large.mp4') {
      res.writeHead(200, { 'content-type': 'video/mp4' });
      res.end(Buffer.alloc(2048, 7));
      return;
    }
    if (path === '/files/oversize.md') {
      // Larger than the byte budget the index declares, to prove the cap is enforced.
      res.writeHead(200, { 'content-type': 'text/markdown' });
      res.end(Buffer.alloc(64, 1));
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
});

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'skill-runner-input-'));
  inputDir = join(root, 'workspace', 'input');
  await mkdir(inputDir, { recursive: true });
  servedPaths = [];
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function frontmatter(
  overrides: Partial<SkillFrontmatter> = {},
): { frontmatter: SkillFrontmatter } {
  return {
    frontmatter: {
      name: 'test-skill',
      description: 'test',
      prefetchInputs: false,
      allowedTools: [],
      executionTier: 'agentic',
      inputs: [],
      outputs: [],
      configSchema: [],
      ...overrides,
    },
  };
}

function envelope(artifactId: string, sizeBytes: number, downloadUrl: string) {
  return {
    artifactId,
    runId: 'run-1',
    nodeId: 'node-1',
    attempt: 0,
    inputHash: 'sha256:deadbeef',
    type: 'markdown',
    summary: `summary of ${artifactId}`,
    storageUri: `s3://bucket/${artifactId}`,
    sizeBytes,
    downloadUrl,
  };
}

async function seed(files: {
  blackboard?: unknown;
  index?: Record<string, unknown>;
}): Promise<void> {
  await writeFile(
    join(inputDir, 'blackboard.json'),
    JSON.stringify(files.blackboard ?? BLACKBOARD),
    'utf8',
  );
  await writeFile(join(inputDir, 'index.json'), JSON.stringify(files.index ?? {}), 'utf8');
}

describe('prepareWorkspaceInput', () => {
  it('reads the blackboard and prefetches a small upstream artifact', async () => {
    await seed({
      index: {
        script: envelope('small.md', 19, `${baseUrl}/files/small.md`),
      },
    });

    const report = await prepareWorkspaceInput({
      inputDir,
      manifest: frontmatter(),
    });

    expect(report.blackboard.contentHash).toBe('sha256:abc');
    expect(report.blackboard.entries).toEqual({ brief: 'a lighthouse at dusk' });
    expect(report.prefetched).toHaveLength(1);
    expect(report.prefetched[0]?.relativePath).toBe('upstream/script/script.md');
    expect(report.deferred).toEqual([]);
    expect(
      await readFile(join(inputDir, 'upstream', 'script', 'script.md'), 'utf8'),
    ).toBe('small artifact body');
  });

  it('defers an artifact over the threshold without downloading it', async () => {
    await seed({
      index: {
        video: envelope('large.mp4', 2048, `${baseUrl}/files/large.mp4`),
      },
    });

    const report = await prepareWorkspaceInput({
      inputDir,
      manifest: frontmatter(),
      prefetchThresholdBytes: 1024,
    });

    expect(report.prefetched).toEqual([]);
    expect(report.deferred).toEqual([
      {
        inputSlot: 'video',
        artifactId: 'large.mp4',
        sizeBytes: 2048,
        downloadUrl: `${baseUrl}/files/large.mp4`,
      },
    ]);
    expect(servedPaths).toEqual([]);
  });

  it('prefetches an oversized artifact when SKILL.md sets prefetchInputs: true', async () => {
    await seed({
      index: {
        video: envelope('large.mp4', 2048, `${baseUrl}/files/large.mp4`),
      },
    });

    const report = await prepareWorkspaceInput({
      inputDir,
      manifest: frontmatter({ prefetchInputs: true }),
      prefetchThresholdBytes: 1024,
    });

    expect(report.prefetched).toHaveLength(1);
    expect(report.deferred).toEqual([]);
    expect(servedPaths).toEqual(['/files/large.mp4']);
  });

  it('defaults to the 10 MiB threshold', async () => {
    expect(DEFAULT_PREFETCH_THRESHOLD_BYTES).toBe(10 * 1024 * 1024);

    await seed({
      index: {
        video: envelope('large.mp4', DEFAULT_PREFETCH_THRESHOLD_BYTES + 1, `${baseUrl}/files/large.mp4`),
      },
    });

    const report = await prepareWorkspaceInput({ inputDir, manifest: frontmatter() });

    expect(report.deferred).toHaveLength(1);
    expect(servedPaths).toEqual([]);
  });

  it('stops the download when the body exceeds the size the index declared', async () => {
    await seed({
      index: {
        script: envelope('oversize.md', 32, `${baseUrl}/files/oversize.md`),
      },
    });

    await expect(
      prepareWorkspaceInput({ inputDir, manifest: frontmatter() }),
    ).rejects.toThrowError(/exceeded its declared 32-byte size/);

    // The partial file must not survive a failed prefetch.
    await expect(
      readFile(join(inputDir, 'upstream', 'script', 'oversize.md'), 'utf8'),
    ).rejects.toThrowError(/ENOENT/);
  });

  it('rejects a body shorter than the size the index declared', async () => {
    await seed({
      index: {
        script: envelope('small.md', 100, `${baseUrl}/files/small.md`),
      },
    });

    await expect(
      prepareWorkspaceInput({ inputDir, manifest: frontmatter() }),
    ).rejects.toThrowError(/declared 100 bytes but delivered 19/);
  });

  it('surfaces a non-2xx download instead of writing an empty file', async () => {
    await seed({
      index: {
        script: envelope('missing.md', 10, `${baseUrl}/files/nope.md`),
      },
    });

    await expect(
      prepareWorkspaceInput({ inputDir, manifest: frontmatter() }),
    ).rejects.toThrowError(/HTTP 404/);
  });

  it('accepts a "text" entry — the media kind core allows for plain entry material', async () => {
    // A `douyin-user-target` entry material is media `text`; before the fix the whitelist
    // hardcoded a shorter list than core's `MediaKind`, so this rejected a legal item.
    await seed({
      index: {
        target: {
          ...envelope('target', 19, `${baseUrl}/files/small.md`),
          type: 'text',
          storageUri: 's3://bucket/target.txt',
        },
      },
    });

    const report = await prepareWorkspaceInput({
      inputDir,
      manifest: frontmatter({ prefetchInputs: true }),
    });

    expect(report.prefetched[0]?.relativePath).toBe('upstream/target/target.txt');
    expect(
      await readFile(join(inputDir, 'upstream', 'target', 'target.txt'), 'utf8'),
    ).toBe('small artifact body');
  });

  it('accepts every media kind that core declares', async () => {
    // The whitelist must be the same set as core's `MediaKind`, not a hand-kept subset.
    // Enumerate core's own source of truth and confirm the manifest accepts each one.
    const kinds = Object.keys(MEDIA_EXTENSIONS) as ArtifactType[];
    const index: Record<string, unknown> = {};
    for (const kind of kinds) {
      index[kind] = { ...envelope(`${kind}-artifact`, 500, `${baseUrl}/files/none`), type: kind };
    }
    await seed({ index });

    const report = await prepareWorkspaceInput({
      inputDir,
      manifest: frontmatter(),
      prefetchThresholdBytes: 1,
    });

    expect(report.prefetched).toEqual([]);
    expect(report.deferred.map((entry) => entry.inputSlot).sort()).toEqual([...kinds].sort());
  });

  it('rejects an inputSlot that would escape the upstream directory', async () => {
    await seed({
      index: {
        '../escape': envelope('small.md', 19, `${baseUrl}/files/small.md`),
      },
    });

    await expect(
      prepareWorkspaceInput({ inputDir, manifest: frontmatter() }),
    ).rejects.toThrowError(/must not contain path separators/);
  });

  it('reports a missing blackboard with its path', async () => {
    await writeFile(join(inputDir, 'index.json'), '{}', 'utf8');

    await expect(
      prepareWorkspaceInput({ inputDir, manifest: frontmatter() }),
    ).rejects.toThrowError(/cannot read blackboard at .*blackboard\.json/);
  });

  it('rejects an index entry missing its download URL', async () => {
    await seed({
      index: {
        script: {
          artifactId: 'small.md',
          runId: 'run-1',
          nodeId: 'node-1',
          attempt: 0,
          inputHash: 'sha256:deadbeef',
          type: 'markdown',
          summary: 's',
          storageUri: 's3://bucket/small.md',
          sizeBytes: 19,
        },
      },
    });

    await expect(
      prepareWorkspaceInput({ inputDir, manifest: frontmatter() }),
    ).rejects.toThrowError(/downloadUrl must be a non-empty string/);
  });

  it('rejects a blackboard that is not an object', async () => {
    await seed({ blackboard: [] });

    await expect(
      prepareWorkspaceInput({ inputDir, manifest: frontmatter() }),
    ).rejects.toThrowError(new WorkspaceInputError(`${join(inputDir, 'blackboard.json')}: blackboard must be a JSON object`));
  });
});
