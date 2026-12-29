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
  renderInputContext,
  WorkspaceInputError,
} from './workspace-input.js';
import type { WorkspaceInputReport } from './workspace-input.js';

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

// Issue #145 fixtures: textual upstream bodies that carry `{{param:...}}` references.
const ACCOUNT_BODY = 'account={{param:accountRef}} secret={{param:apiKey}} literal {{foo}}';
const SINGLE_PASS_BODY = 'value={{param:alias}}';
const JSON_BODY = JSON.stringify({
  name: '{{param:accountRef}}',
  note: 'a "quoted"\nvalue',
  secret: '{{param:apiKey}}',
  count: 3,
  ok: true,
  nil: null,
  nested: ['{{param:accountRef}}', 5],
});
const PNG_BODY = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]);
const PROTO_BODY =
  '{"__proto__":{"x":"{{param:accountRef}}"},"name":"{{param:accountRef}}","secret":"{{param:apiKey}}"}';

/** A blackboard with one non-sensitive param and one secret parameter. */
function interpolationBlackboard(
  entries: Record<string, unknown> = { accountRef: 'MS4wLjABAAAA' },
): Record<string, unknown> {
  return {
    version: 2,
    contentHash: 'h',
    entries,
    assetUris: {},
    params: [
      { key: 'accountRef', secret: false },
      ...Object.keys(entries)
        .filter((key) => key !== 'accountRef')
        .map((key) => ({ key, secret: false })),
      { key: 'apiKey', secret: true },
    ],
    secretRefs: { apiKey: { vaultId: 'v', version: 1, filled: true } },
    assets: [],
  };
}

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
    if (path === '/files/account.txt') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(ACCOUNT_BODY);
      return;
    }
    if (path === '/files/single-pass.txt') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(SINGLE_PASS_BODY);
      return;
    }
    if (path === '/files/data.json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON_BODY);
      return;
    }
    if (path === '/files/proto.json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(PROTO_BODY);
      return;
    }
    if (path === '/files/photo.png') {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(PNG_BODY);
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
      role: 'business',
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

describe('renderInputContext (P1-2 input injection)', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'render-input-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function reportWith(
    entryType: ArtifactType,
    sizeBytes: number,
    prefetched: boolean,
  ): WorkspaceInputReport {
    const index = {
      target: {
        artifactId: 'a1',
        runId: 'r1',
        nodeId: 'n1',
        attempt: 1,
        inputHash: 'h',
        type: entryType,
        summary: '目标',
        storageUri: 'sl://x',
        sizeBytes,
        downloadUrl: 'http://download.test/target',
      },
    };
    return {
      blackboard: { version: 1, contentHash: 'c', entries: {}, assetUris: {} },
      index,
      prefetched: prefetched
        ? [{ inputSlot: 'target', artifactId: 'a1', relativePath: 'upstream/target/target.txt', sizeBytes }]
        : [],
      deferred: prefetched
        ? []
        : [{ inputSlot: 'target', artifactId: 'a1', sizeBytes, downloadUrl: 'http://download.test/target' }],
    } as WorkspaceInputReport;
  }

  it('names the real upstream slot/path and inlines a short text input', async () => {
    await mkdir(join(dir, 'upstream', 'target'), { recursive: true });
    await writeFile(
      join(dir, 'upstream', 'target', 'target.txt'),
      'https://www.douyin.com/user/MS4wLjAB\n',
      'utf8',
    );
    const block = await renderInputContext(reportWith('text', 40, true), { inputDir: dir });
    expect(block).toContain('槽位 `target`');
    expect(block).toContain('input/upstream/target/target.txt');
    expect(block).toContain('https://www.douyin.com/user/MS4wLjAB');
    // It steers the model at the real index and never invents input/config.json.
    expect(block).toContain('/workspace/input/index.json');
    expect(block).not.toContain('input/config.json：');
    // Cross-platform guidance: prefer a relative path or the injected workspace env var.
    expect(block).toContain('SECONDLOOP_WORKSPACE_DIR');
    expect(block).toContain('相对路径');
  });

  it('does not inline a large input but points at index.json for its downloadUrl', async () => {
    const block = await renderInputContext(reportWith('markdown', 5000, false), { inputDir: dir });
    expect(block).toContain('未预取');
    expect(block).toContain('downloadUrl');
  });

  it('returns an empty string when there are no inputs', async () => {
    const empty: WorkspaceInputReport = {
      blackboard: { version: 1, contentHash: 'c', entries: {}, assetUris: {} },
      index: {},
      prefetched: [],
      deferred: [],
    };
    expect(await renderInputContext(empty, { inputDir: dir })).toBe('');
  });
});

/**
 * Issue #145: an upstream *text* input file (e.g. account.txt) may reference a shared parameter.
 * The body landed in `input/upstream/<slot>/` must resolve explicitly referenced non-sensitive
 * params before the container executor reads it, while secrets and ordinary literals survive.
 */
describe('prepareWorkspaceInput upstream text-body interpolation (Issue #145)', () => {
  function typedEnvelope(
    artifactId: string,
    type: ArtifactType,
    body: Uint8Array | string,
    downloadUrl: string,
  ) {
    const sizeBytes =
      typeof body === 'string' ? Buffer.byteLength(body, 'utf8') : body.byteLength;
    return { ...envelope(artifactId, sizeBytes, downloadUrl), type };
  }

  it('resolves non-sensitive refs in a text body and keeps secret/missing/non-namespaced literals', async () => {
    await seed({
      blackboard: interpolationBlackboard(),
      index: {
        account: typedEnvelope('account.txt', 'text', ACCOUNT_BODY, `${baseUrl}/files/account.txt`),
      },
    });

    const report = await prepareWorkspaceInput({ inputDir, manifest: frontmatter() });
    const text = await readFile(join(inputDir, 'upstream', 'account', 'account.txt'), 'utf8');

    expect(text).toBe('account=MS4wLjABAAAA secret={{param:apiKey}} literal {{foo}}');
    expect(text).not.toContain('MY_API_KEY_VALUE');
    expect(text).not.toContain('{{param:accountRef}}');
    // The reported size reflects the rewritten (resolved) bytes.
    expect(report.prefetched[0]?.sizeBytes).toBe(Buffer.byteLength(text, 'utf8'));
  });

  it('never re-scans a substituted value (single pass, no secret leak)', async () => {
    await seed({
      // The non-sensitive alias expands to a token that names the secret.
      blackboard: interpolationBlackboard({ accountRef: 'ignored', alias: '{{param:apiKey}}' }),
      index: {
        alias: typedEnvelope('single-pass.txt', 'text', SINGLE_PASS_BODY, `${baseUrl}/files/single-pass.txt`),
      },
    });

    await prepareWorkspaceInput({ inputDir, manifest: frontmatter() });
    const text = await readFile(join(inputDir, 'upstream', 'alias', 'alias.txt'), 'utf8');

    // The inserted `{{param:apiKey}}` is NOT expanded on the second pass, so no plaintext leaks.
    expect(text).toBe('value={{param:apiKey}}');
    expect(text).not.toContain('MY_API_KEY_VALUE');
  });

  it('interpolates JSON string leaves only, preserving structure, quotes and scalar types', async () => {
    await seed({
      blackboard: interpolationBlackboard(),
      index: {
        data: typedEnvelope('data.json', 'json', JSON_BODY, `${baseUrl}/files/data.json`),
      },
    });

    await prepareWorkspaceInput({ inputDir, manifest: frontmatter() });
    const raw = await readFile(join(inputDir, 'upstream', 'data', 'data.json'), 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;

    expect(parsed).toEqual({
      name: 'MS4wLjABAAAA',
      note: 'a "quoted"\nvalue',
      secret: '{{param:apiKey}}',
      count: 3,
      ok: true,
      nil: null,
      nested: ['MS4wLjABAAAA', 5],
    });
    expect(typeof parsed.count).toBe('number');
    expect(parsed.ok).toBe(true);
    expect(parsed.nil).toBeNull();
    expect(Array.isArray(parsed.nested)).toBe(true);
  });

  it('never touches a binary (image) upstream body byte-for-byte', async () => {
    await seed({
      blackboard: interpolationBlackboard(),
      index: {
        photo: typedEnvelope('photo.png', 'image', PNG_BODY, `${baseUrl}/files/photo.png`),
      },
    });

    await prepareWorkspaceInput({ inputDir, manifest: frontmatter() });
    const bytes = await readFile(join(inputDir, 'upstream', 'photo', 'photo.png'));

    expect(bytes.equals(PNG_BODY)).toBe(true);
  });

  it('syncs the resolved byte length back into input/index.json (summary/inputHash untouched)', async () => {
    await seed({
      blackboard: interpolationBlackboard(),
      index: {
        account: typedEnvelope('account.txt', 'text', ACCOUNT_BODY, `${baseUrl}/files/account.txt`),
      },
    });

    const report = await prepareWorkspaceInput({ inputDir, manifest: frontmatter() });
    const text = await readFile(join(inputDir, 'upstream', 'account', 'account.txt'), 'utf8');
    const index = JSON.parse(await readFile(join(inputDir, 'index.json'), 'utf8'));

    const resolvedLength = Buffer.byteLength(text, 'utf8');
    expect(resolvedLength).not.toBe(Buffer.byteLength(ACCOUNT_BODY, 'utf8'));
    expect(index.account.sizeBytes).toBe(resolvedLength);
    expect(report.prefetched[0]?.sizeBytes).toBe(resolvedLength);
    // Other metadata is preserved verbatim.
    expect(index.account.summary).toBe('summary of account.txt');
    expect(index.account.inputHash).toBe('sha256:deadbeef');
  });

  it('preserves a __proto__ own property from a JSON body without prototype pollution', async () => {
    await seed({
      blackboard: interpolationBlackboard(),
      index: {
        proto: typedEnvelope('proto.json', 'json', PROTO_BODY, `${baseUrl}/files/proto.json`),
      },
    });

    await prepareWorkspaceInput({ inputDir, manifest: frontmatter() });
    const parsed = JSON.parse(
      await readFile(join(inputDir, 'upstream', 'proto', 'proto.json'), 'utf8'),
    );

    expect(Object.prototype.hasOwnProperty.call(parsed, '__proto__')).toBe(true);
    expect(parsed['__proto__']).toEqual({ x: 'MS4wLjABAAAA' });
    expect(parsed.name).toBe('MS4wLjABAAAA');
    expect(parsed.secret).toBe('{{param:apiKey}}');
    expect(({} as Record<string, unknown>).x).toBeUndefined();
    expect(Object.getPrototypeOf(parsed)).toBe(Object.prototype);
  });
});
