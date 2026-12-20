import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFileTools } from '../src/file-tools.js';

/**
 * The point of these tools is the boundary, not the happy path: a model that writes its
 * deliverable is ordinary, but a model that writes outside `output/` is the sandbox
 * escaping its one writable directory.
 */

let workspace = '';

beforeEach(async () => {
  workspace = await mkdtemp(join(tmpdir(), 'secondloop-files-'));
  await mkdir(join(workspace, 'output'), { recursive: true });
  await mkdir(join(workspace, 'input'), { recursive: true });
  await writeFile(join(workspace, 'input', 'brief.md'), 'the brief\n', 'utf8');
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

function tools() {
  const [read, write] = createFileTools({ workspaceDir: workspace });
  return { read: read!, write: write! };
}

async function call(tool: { execute: Function }, params: unknown) {
  return (await tool.execute('call-1', params)) as {
    content: { text: string }[];
    isError?: boolean;
  };
}

describe('createFileTools', () => {
  it('reads a file under the workspace', async () => {
    const { read } = tools();
    const result = await call(read, { path: 'input/brief.md' });
    expect(result.isError).toBeUndefined();
    expect(result.content[0]?.text).toBe('the brief\n');
  });

  it('writes a deliverable under output', async () => {
    const { write } = tools();
    const result = await call(write, { path: 'manifest.json', content: '{"files":[]}' });
    expect(result.isError).toBeUndefined();
    expect(await readFile(join(workspace, 'output', 'manifest.json'), 'utf8')).toBe('{"files":[]}');
  });

  it('falls back to the output directory when a relative read is missing at the root', async () => {
    const { write, read } = tools();
    await call(write, { path: 'report.json', content: '{"videos":[]}' });
    // `report.json` names the file just written under output/; a root-relative read would
    // otherwise miss it and force the model into an extra round trip.
    const result = await call(read, { path: 'report.json' });
    expect(result.isError).toBeUndefined();
    expect(result.content[0]?.text).toBe('{"videos":[]}');
  });

  it('reports a friendly not-found message when a bare name misses both roots (REVIEW3 P2-2)', async () => {
    const { read } = tools();
    const result = await call(read, { path: 'missing-report.json' });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('未找到文件');
    expect(result.content[0]?.text).toContain('output/');
    // The internal fallback path and raw OS error must not leak as "the" missing path.
    expect(result.content[0]?.text).not.toContain('ENOENT');
    expect(result.content[0]?.text).not.toContain(join(workspace, 'output'));
  });

  it('refuses a read outside the workspace', async () => {
    const { read } = tools();
    const result = await call(read, { path: '../../etc/passwd' });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('outside the workspace');
  });

  it('refuses a write outside the output directory', async () => {
    const { write } = tools();
    const result = await call(write, { path: '../input/brief.md', content: 'overwritten' });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('outside the output directory');
    // The refused write must leave the original bytes untouched.
    expect(await readFile(join(workspace, 'input', 'brief.md'), 'utf8')).toBe('the brief\n');
  });

  it('refuses an absolute write path outside output', async () => {
    const { write } = tools();
    const result = await call(write, { path: '/tmp/secondloop-escape.txt', content: 'nope' });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('outside the output directory');
  });
});

describe('binary handling and copy', () => {
  it('refuses to read a binary file as text instead of flooding the context', async () => {
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(64, 0),
      Buffer.from([0xff, 0xd8, 0xff]),
    ]);
    await writeFile(join(workspace, 'output', 'generated.png'), png);

    const [read] = createFileTools({ workspaceDir: workspace });
    const result = (await read!.execute('c', { path: 'output/generated.png' })) as {
      content: { text: string }[];
      details?: { binary?: boolean };
    };
    expect(result.details?.binary).toBe(true);
    expect(result.content[0]?.text).toContain('binary file');
    // The bytes must not be in the response.
    expect(result.content[0]?.text).not.toContain('PNG');
  });

  it('copies a generated image to its manifest name without reading it', async () => {
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]);
    await writeFile(join(workspace, 'output', 'generated.png'), bytes);

    const tools = createFileTools({ workspaceDir: workspace });
    const copy = tools.find((tool) => tool.name === 'copy_file');
    expect(copy).toBeDefined();

    const result = (await copy!.execute('c', {
      from: 'output/generated.png',
      to: 'card.png',
    })) as { isError?: boolean };
    expect(result.isError).toBeUndefined();
    expect((await readFile(join(workspace, 'output', 'card.png'))).equals(bytes)).toBe(true);
  });

  it('refuses a copy that escapes the output directory', async () => {
    await writeFile(join(workspace, 'input', 'brief.md'), 'x', 'utf8');
    const tools = createFileTools({ workspaceDir: workspace });
    const copy = tools.find((tool) => tool.name === 'copy_file')!;
    const result = (await copy.execute('c', {
      from: 'input/brief.md',
      to: '../input/copy.md',
    })) as { isError?: boolean; content: { text: string }[] };
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('outside the output directory');
  });
});
