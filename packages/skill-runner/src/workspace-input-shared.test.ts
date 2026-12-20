import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { prepareWorkspaceInput, renderInputContext } from './workspace-input.js';

/**
 * Issue #33 WP3: uploaded shared assets are pulled to `input/shared/<file>` and rendered into
 * the agentic opening prompt with a real local path, and shared parameters are surfaced (a
 * secret only as its key name + a controlled-read hint, never a plaintext).
 */

let root: string;
let inputDir: string;
let server: Server;
let baseUrl: string;

const LOGO_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02, 0x03]);

beforeAll(async () => {
  server = createServer((req, res) => {
    const path = req.url ?? '/';
    if (path === '/shared/Logo.png') {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(LOGO_BYTES);
      return;
    }
    if (path === '/shared/guide.md') {
      const body = '品牌手册内容';
      res.writeHead(200, { 'content-type': 'text/markdown' });
      res.end(body);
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
  root = await mkdtemp(join(tmpdir(), 'skill-runner-shared-'));
  inputDir = join(root, 'workspace', 'input');
  await mkdir(inputDir, { recursive: true });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const BLACKBOARD = {
  version: 2,
  contentHash: 'sha256:abc',
  entries: { brand: 'ACME' },
  assetUris: {},
  params: [
    { key: 'brand', secret: false },
    { key: 'apiKey', secret: true },
  ],
  secretRefs: { apiKey: { vaultId: 'v', version: 1, filled: true } },
  assets: [
    {
      slotId: 'logo',
      name: 'Logo.png',
      mimeType: 'image/png',
      sizeBytes: LOGO_BYTES.byteLength,
      purpose: '品牌 Logo',
      uploaded: true,
      uri: 'sl://local/shared/Logo.png',
    },
    {
      slotId: 'guide',
      name: 'guide.md',
      mimeType: 'text/markdown',
      sizeBytes: 18,
      uploaded: true,
      uri: 'sl://local/shared/guide.md',
    },
  ],
};

async function seed(sharedIndex: unknown): Promise<void> {
  await writeFile(join(inputDir, 'blackboard.json'), JSON.stringify(BLACKBOARD), 'utf8');
  await writeFile(join(inputDir, 'index.json'), JSON.stringify({}), 'utf8');
  await writeFile(join(inputDir, 'shared-index.json'), JSON.stringify(sharedIndex), 'utf8');
}

const manifest = { frontmatter: { prefetchInputs: false } } as never;

describe('prepareWorkspaceInput — shared assets', () => {
  it('pulls every uploaded shared asset to input/shared and reports it', async () => {
    await seed({
      logo: {
        slotId: 'logo',
        name: 'Logo.png',
        mimeType: 'image/png',
        sizeBytes: LOGO_BYTES.byteLength,
        downloadUrl: `${baseUrl}/shared/Logo.png`,
      },
      guide: {
        slotId: 'guide',
        name: 'guide.md',
        sizeBytes: 18,
        downloadUrl: `${baseUrl}/shared/guide.md`,
      },
    });

    const report = await prepareWorkspaceInput({ inputDir, manifest });

    expect(report.shared).toHaveLength(2);
    const logo = report.shared?.find((entry) => entry.name === 'Logo.png');
    expect(logo?.relativePath).toBe('shared/Logo.png');
    const written = await readFile(join(inputDir, 'shared', 'Logo.png'));
    expect(written.equals(LOGO_BYTES)).toBe(true);
    expect(await readFile(join(inputDir, 'shared', 'guide.md'), 'utf8')).toBe('品牌手册内容');
  });

  it('sanitises a traversal-shaped asset name so nothing escapes input/shared', async () => {
    await seed({
      evil: {
        slotId: 'evil',
        name: '../evil.txt',
        sizeBytes: 18,
        downloadUrl: `${baseUrl}/shared/guide.md`,
      },
    });

    const report = await prepareWorkspaceInput({ inputDir, manifest });
    const entry = report.shared?.[0];
    expect(entry?.relativePath.startsWith('shared/')).toBe(true);
    expect(entry?.relativePath).not.toContain('..');
    // The file exists inside shared/ and never one level up.
    await expect(stat(join(inputDir, 'shared', entry?.relativePath.split('/').pop() ?? ''))).resolves.toBeTruthy();
    await expect(stat(join(inputDir, '..', 'evil.txt'))).rejects.toThrow();
  });

  it('tolerates a missing shared-index.json (ordinary job)', async () => {
    await writeFile(join(inputDir, 'blackboard.json'), JSON.stringify(BLACKBOARD), 'utf8');
    await writeFile(join(inputDir, 'index.json'), '{}', 'utf8');
    const report = await prepareWorkspaceInput({ inputDir, manifest });
    expect(report.shared).toEqual([]);
  });
});

describe('renderInputContext — shared assets + params', () => {
  it('renders a shared-asset section with real paths and named secrets without plaintext', async () => {
    await seed({
      logo: {
        slotId: 'logo',
        name: 'Logo.png',
        mimeType: 'image/png',
        sizeBytes: LOGO_BYTES.byteLength,
        downloadUrl: `${baseUrl}/shared/Logo.png`,
      },
    });
    const report = await prepareWorkspaceInput({ inputDir, manifest });
    const block = await renderInputContext(report, { inputDir });

    expect(block).toContain('## 共享素材');
    expect(block).toContain('/workspace/input/shared/Logo.png');
    expect(block).toContain('品牌 Logo');
    expect(block).toContain('## 共享参数');
    expect(block).toContain('brand: ACME');
    // Secret key named with a controlled-read hint, never its value.
    expect(block).toContain('apiKey');
    expect(block).toContain('SECRET_PARAM_APIKEY');
    expect(block).not.toContain('sl://local');
  });
});

/**
 * Issue #33 P0-4: two equal-length Chinese asset names must be written to two distinct files.
 * The old sanitiser collapsed both to `___.png`, so the second overwrote the first.
 */
describe('prepareWorkspaceInput — distinct Chinese asset file names', () => {
  it('writes two equal-length Chinese assets to two different files', async () => {
    await seed({
      brand: {
        slotId: 'brand',
        name: '品牌图.png',
        sizeBytes: 18,
        downloadUrl: `${baseUrl}/shared/guide.md`,
      },
      cover: {
        slotId: 'cover',
        name: '封面图.png',
        sizeBytes: 18,
        downloadUrl: `${baseUrl}/shared/guide.md`,
      },
    });

    const report = await prepareWorkspaceInput({ inputDir, manifest });
    const paths = (report.shared ?? []).map((entry) => entry.relativePath);
    expect(paths).toHaveLength(2);
    expect(new Set(paths).size).toBe(2);
    for (const path of paths) {
      expect(path.startsWith('shared/')).toBe(true);
      await expect(stat(join(inputDir, path))).resolves.toBeTruthy();
    }
  });
});
