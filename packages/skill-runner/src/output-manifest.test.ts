import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MEDIA_EXTENSIONS, MEDIA_MIME_TYPES } from '@secondloop/core';
import type { ArtifactType } from '@secondloop/core';
import {
  OUTPUT_MANIFEST_CONTRACT,
  collectOutput,
  describeManifestContract,
  humanizeManifestError,
  manifestExample,
  OutputManifestError,
  validateOutputManifest,
} from './output-manifest.js';

/**
 * Path-safety tests run against a real temporary directory and real symlinks — mocking the
 * filesystem here would test the mock instead of `realpath`'s actual escape behaviour.
 */

let root: string;
let outputDir: string;
let outsideDir: string;

const METRICS = {
  promptTokens: 10,
  completionTokens: 20,
  sandboxSeconds: 3,
  modelCalls: 1,
  stepsUsed: 2,
  durationMs: 1234,
};

beforeEach(async () => {
  // Canonicalise the temp root the same way `fs.realpath` does in production, so macOS
  // `/var` -> `/private/var` and Windows 8.3 short paths match the collected absolutePath.
  const mkdtempRoot = await mkdtemp(join(tmpdir(), 'skill-runner-output-'));
  root = (realpathSync.native ?? realpathSync)(mkdtempRoot);
  outputDir = join(root, 'workspace', 'output');
  outsideDir = join(root, 'outside');
  await mkdir(outputDir, { recursive: true });
  await mkdir(outsideDir, { recursive: true });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function manifestWith(artifacts: unknown[], overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schemaVersion: 1,
    summary: 'a storyboard',
    artifacts,
    metrics: METRICS,
    ...overrides,
  });
}

function artifact(relativePath: string, extra: Record<string, unknown> = {}) {
  return { relativePath, type: 'markdown', mimeType: 'text/markdown', ...extra };
}

async function writeManifest(body: string): Promise<void> {
  await writeFile(join(outputDir, 'manifest.json'), body, 'utf8');
}

describe('collectOutput — happy path', () => {
  it('returns the declared files with their on-disk sizes', async () => {
    await writeFile(join(outputDir, 'story.md'), 'hello', 'utf8');
    await mkdir(join(outputDir, 'nested'), { recursive: true });
    await writeFile(join(outputDir, 'nested', 'shot.json'), '{}', 'utf8');
    await writeManifest(
      manifestWith([
        artifact('story.md', { sizeBytes: 5 }),
        artifact('nested/shot.json', { type: 'json', mimeType: 'application/json' }),
      ]),
    );

    const result = await collectOutput({ outputDir });

    expect(result.manifest.schemaVersion).toBe(1);
    expect(result.manifest.summary).toBe('a storyboard');
    expect(result.artifacts.map((item) => item.relativePath)).toEqual([
      'story.md',
      'nested/shot.json',
    ]);
    expect(result.artifacts[0]?.sizeBytes).toBe(5);
    expect(result.artifacts[1]?.mimeType).toBe('application/json');
    expect(result.artifacts[0]?.absolutePath.startsWith(root)).toBe(true);
  });

  it('does not collect files the manifest never declared', async () => {
    await writeFile(join(outputDir, 'story.md'), 'hello', 'utf8');
    await writeFile(join(outputDir, 'scratch.tmp'), 'garbage', 'utf8');
    await writeManifest(manifestWith([artifact('story.md')]));

    const result = await collectOutput({ outputDir });

    expect(result.artifacts).toHaveLength(1);
    expect(result.artifacts[0]?.relativePath).toBe('story.md');
  });
});

describe('collectOutput — path traversal', () => {
  it('rejects a ".." segment that would climb out of the output directory', async () => {
    await writeFile(join(outsideDir, 'secret.txt'), 'top secret', 'utf8');
    await writeManifest(manifestWith([artifact('../outside/secret.txt')]));

    await expect(collectOutput({ outputDir })).rejects.toThrowError(
      /must not contain "\.\." path segments/,
    );
  });

  it('rejects a nested ".." segment', async () => {
    await writeManifest(manifestWith([artifact('nested/../../outside/secret.txt')]));

    await expect(collectOutput({ outputDir })).rejects.toThrowError(/must not contain "\.\."/);
  });

  it('rejects an absolute path', async () => {
    await writeManifest(manifestWith([artifact('/etc/passwd')]));

    await expect(collectOutput({ outputDir })).rejects.toThrowError(/must be relative, not absolute/);
  });

  it('rejects a drive-letter path and a backslash path', async () => {
    await writeManifest(manifestWith([artifact('C:\\Windows\\win.ini')]));
    await expect(collectOutput({ outputDir })).rejects.toThrowError(/must not carry a drive letter/);

    await writeManifest(manifestWith([artifact('nested\\story.md')]));
    await expect(collectOutput({ outputDir })).rejects.toThrowError(/must use POSIX separators/);
  });
});

describe('collectOutput — symlink escape', () => {
  it('rejects a symlinked file that points outside the output directory', async () => {
    const target = join(outsideDir, 'secret.txt');
    await writeFile(target, 'top secret', 'utf8');
    await symlink(target, join(outputDir, 'leak.md'), 'file');
    await writeManifest(manifestWith([artifact('leak.md')]));

    await expect(collectOutput({ outputDir })).rejects.toThrowError(
      /resolves outside the output directory/,
    );
  });

  it('rejects a symlinked directory whose real location is outside the output directory', async () => {
    await writeFile(join(outsideDir, 'inside.txt'), 'top secret', 'utf8');
    await symlink(
      outsideDir,
      join(outputDir, 'linked-dir'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    await writeManifest(manifestWith([artifact('linked-dir/inside.txt')]));

    await expect(collectOutput({ outputDir })).rejects.toThrowError(
      /resolves outside the output directory/,
    );
  });

  it('accepts a symlink that stays inside the output directory', async () => {
    await writeFile(join(outputDir, 'real.md'), 'hello', 'utf8');
    await symlink(join(outputDir, 'real.md'), join(outputDir, 'alias.md'), 'file');
    await writeManifest(manifestWith([artifact('alias.md')]));

    const result = await collectOutput({ outputDir });

    expect(result.artifacts).toHaveLength(1);
    expect(result.artifacts[0]?.relativePath).toBe('alias.md');
  });

  it('rejects a dangling symlink instead of uploading nothing silently', async () => {
    await symlink(
      join(outputDir, 'missing-target.md'),
      join(outputDir, 'dangling.md'),
      'file',
    );
    await writeManifest(manifestWith([artifact('dangling.md')]));

    await expect(collectOutput({ outputDir })).rejects.toThrowError(/does not exist/);
  });
});

describe('collectOutput — structural validation', () => {
  it('rejects a directory declared as an artifact', async () => {
    await mkdir(join(outputDir, 'a-directory'), { recursive: true });
    await writeManifest(manifestWith([artifact('a-directory')]));

    await expect(collectOutput({ outputDir })).rejects.toThrowError(/is not a regular file/);
  });

  it('rejects the same relativePath declared twice', async () => {
    await writeFile(join(outputDir, 'story.md'), 'hello', 'utf8');
    await writeManifest(manifestWith([artifact('story.md'), artifact('story.md')]));

    await expect(collectOutput({ outputDir })).rejects.toThrowError(/duplicate relativePath/);
  });

  it('rejects a schemaVersion other than 1', async () => {
    await writeManifest(manifestWith([], { schemaVersion: 2 }));

    await expect(collectOutput({ outputDir })).rejects.toThrowError(/schemaVersion must be 1/);
  });

  it('rejects a summary written as an object', async () => {
    await writeManifest(manifestWith([], { summary: { run: 1, videos: [] } }));

    await expect(collectOutput({ outputDir })).rejects.toThrowError(/summary must be a string/);
  });

  it('rejects an empty mimeType', async () => {
    await writeFile(join(outputDir, 'story.md'), 'hello', 'utf8');
    await writeManifest(manifestWith([artifact('story.md', { mimeType: '   ' })]));

    await expect(collectOutput({ outputDir })).rejects.toThrowError(/mimeType must be a non-empty string/);
  });

  it('accepts a "text" artifact type', async () => {
    await writeFile(join(outputDir, 'notes.txt'), 'hello', 'utf8');
    await writeManifest(
      manifestWith([artifact('notes.txt', { type: 'text', mimeType: 'text/plain' })]),
    );

    const { artifacts } = await collectOutput({ outputDir });

    expect(artifacts[0]?.type).toBe('text');
  });

  it('accepts every media kind that core declares', async () => {
    const kinds = Object.keys(MEDIA_EXTENSIONS) as ArtifactType[];
    const declared: unknown[] = [];
    for (const kind of kinds) {
      const name = `artifact.${MEDIA_EXTENSIONS[kind]}`;
      await writeFile(join(outputDir, name), 'x', 'utf8');
      declared.push({ relativePath: name, type: kind, mimeType: MEDIA_MIME_TYPES[kind] });
    }
    await writeManifest(manifestWith(declared));

    const { artifacts } = await collectOutput({ outputDir });

    expect(artifacts.map((entry) => entry.type).sort()).toEqual([...kinds].sort());
  });

  it('rejects a type outside the ArtifactType enum', async () => {
    await writeFile(join(outputDir, 'story.md'), 'hello', 'utf8');
    await writeManifest(manifestWith([artifact('story.md', { type: 'executable' })]));

    await expect(collectOutput({ outputDir })).rejects.toThrowError(/type must be one of/);
  });

  it('normalises the safe semantic aliases data -> json and report -> markdown', async () => {
    await writeFile(join(outputDir, 'likes.json'), '[]', 'utf8');
    await writeFile(join(outputDir, 'report.md'), '# report', 'utf8');
    await writeManifest(
      manifestWith([
        artifact('likes.json', { type: 'data', mimeType: 'application/json' }),
        artifact('report.md', { type: 'report', mimeType: 'text/markdown' }),
      ]),
    );

    const { manifest, artifacts } = await collectOutput({ outputDir });

    expect(manifest.artifacts.map((entry) => entry.type)).toEqual(['json', 'markdown']);
    expect(artifacts.map((entry) => entry.type)).toEqual(['json', 'markdown']);
  });

  it('uses mimeType/extension to pick text when a data alias is not JSON', async () => {
    await writeFile(join(outputDir, 'likes.csv'), 'a,b', 'utf8');
    await writeManifest(
      manifestWith([artifact('likes.csv', { type: 'data', mimeType: 'text/csv' })]),
    );

    const { artifacts } = await collectOutput({ outputDir });

    expect(artifacts[0]?.type).toBe('text');
  });

  it('still rejects path traversal and symlink escapes after alias normalisation', async () => {
    await writeFile(join(outsideDir, 'secret.json'), '{}', 'utf8');
    await writeManifest(
      manifestWith([artifact('../outside/secret.json', { type: 'data', mimeType: 'application/json' })]),
    );
    await expect(collectOutput({ outputDir })).rejects.toThrowError(/must not contain "\.\."/);

    await symlink(
      join(outsideDir, 'secret.json'),
      join(outputDir, 'leak.json'),
      'file',
    );
    await writeManifest(
      manifestWith([artifact('leak.json', { type: 'data', mimeType: 'application/json' })]),
    );
    await expect(collectOutput({ outputDir })).rejects.toThrowError(
      /resolves outside the output directory/,
    );
  });

  it('rejects a declared sizeBytes that disagrees with the disk', async () => {
    await writeFile(join(outputDir, 'story.md'), 'hello', 'utf8');
    await writeManifest(manifestWith([artifact('story.md', { sizeBytes: 999 })]));

    await expect(collectOutput({ outputDir })).rejects.toThrowError(
      /declares sizeBytes=999 but is 5 bytes on disk/,
    );
  });

  it('rejects a file that does not exist', async () => {
    await writeManifest(manifestWith([artifact('ghost.md')]));

    await expect(collectOutput({ outputDir })).rejects.toThrowError(/does not exist/);
  });

  it('rejects negative and fractional metrics', async () => {
    await writeManifest(
      manifestWith([], { metrics: { ...METRICS, promptTokens: -1 } }),
    );
    await expect(collectOutput({ outputDir })).rejects.toThrowError(
      /metrics\.promptTokens must be a non-negative integer/,
    );

    await writeManifest(
      manifestWith([], { metrics: { ...METRICS, sandboxSeconds: 1.5 } }),
    );
    await expect(collectOutput({ outputDir })).rejects.toThrowError(
      /metrics\.sandboxSeconds must be a non-negative integer/,
    );
  });

  it('rejects malformed JSON and a missing manifest file', async () => {
    await writeManifest('{ not json');
    await expect(collectOutput({ outputDir })).rejects.toThrowError(/invalid JSON/);

    await rm(join(outputDir, 'manifest.json'));
    await expect(collectOutput({ outputDir })).rejects.toThrowError(/cannot read output manifest/);
  });
});

describe('manifest contract single source', () => {
  it('exposes the keys, types, enum and required flags in one contract', () => {
    expect(OUTPUT_MANIFEST_CONTRACT.schemaVersion).toMatchObject({
      key: 'schemaVersion',
      type: 'number',
      required: true,
      const: 1,
    });
    expect(OUTPUT_MANIFEST_CONTRACT.summary).toMatchObject({
      key: 'summary',
      type: 'string',
      required: true,
    });
    expect(OUTPUT_MANIFEST_CONTRACT.artifacts).toMatchObject({
      key: 'artifacts',
      type: 'array',
      required: true,
    });
    expect(Object.keys(OUTPUT_MANIFEST_CONTRACT.artifacts.items)).toEqual([
      'relativePath',
      'type',
      'mimeType',
    ]);
    expect(OUTPUT_MANIFEST_CONTRACT.artifacts.items['type']?.enum).toEqual([
      'markdown',
      'text',
      'json',
      'image',
      'audio',
      'video',
      'bundle',
    ]);
  });

  it('describes the contract and provides a complete valid example', () => {
    expect(describeManifestContract()).toContain('summary: string');
    expect(describeManifestContract()).toContain('纯文本，不要写对象');
    expect(describeManifestContract()).toContain('relativePath, type, mimeType');
    expect(describeManifestContract()).toContain(
      'markdown, text, json, image, audio, video, bundle',
    );
    const example = JSON.parse(manifestExample()) as Record<string, unknown>;
    expect(example).toMatchObject({
      schemaVersion: 1,
      summary: expect.any(String),
      artifacts: [
        {
          relativePath: expect.any(String),
          type: expect.any(String),
          mimeType: expect.any(String),
        },
      ],
    });
  });
});

describe('humanizeManifestError', () => {
  it('maps each known manifest rejection to a Chinese main sentence', () => {
    expect(
      humanizeManifestError('/workspace/output/manifest.json: summary must be a string'),
    ).toBe('结果清单的 summary 必须是纯文本字符串，当前写成了对象');
    expect(
      humanizeManifestError('/workspace/output/manifest.json: schemaVersion must be 1, got 2'),
    ).toBe('结果清单的 schemaVersion 必须是 1');
    expect(
      humanizeManifestError('/workspace/output/manifest.json: artifacts must be an array'),
    ).toBe('结果清单的 artifacts 必须是数组');
    expect(
      humanizeManifestError(
        '/workspace/output/manifest.json: cannot read output manifest: ENOENT: no such file',
      ),
    ).toBe('没有找到 /workspace/output/manifest.json，本次步骤没有产出结果清单');
  });

  it('leaves an unknown message unchanged for fallback handling', () => {
    expect(humanizeManifestError('some other error')).toBe('some other error');
  });
});

describe('validateOutputManifest', () => {
  it('accepts the manifest text directly and reports the manifest path in errors', async () => {
    await writeFile(join(outputDir, 'story.md'), 'hello', 'utf8');

    const ok = await validateOutputManifest(
      manifestWith([artifact('story.md')]),
      outputDir,
      '/workspace/output/manifest.json',
    );
    expect(ok.artifacts).toHaveLength(1);

    await expect(
      validateOutputManifest(
        manifestWith([artifact('../escape.md')]),
        outputDir,
        '/workspace/output/manifest.json',
      ),
    ).rejects.toThrowError(
      new OutputManifestError(
        '/workspace/output/manifest.json: artifacts[0]: "../escape.md" must not contain ".." path segments',
      ),
    );
  });
});
