import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFileTools } from '../src/file-tools.js';
import { isPathInside, normalizeWorkspaceAlias } from '../src/path-safety.js';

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

/**
 * Issue #182 P0: a lexical containment check cannot see through a symlink, so each of these
 * would previously have escaped the workspace.
 */
describe('symlink and cross-platform containment (Issue #182)', () => {
  async function withOutside<T>(run: (outside: string) => Promise<T>): Promise<T> {
    const outside = await mkdtemp(join(tmpdir(), 'sl-file-outside-'));
    try {
      return await run(outside);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  }

  it('refuses to read through a file symlink pointing outside the workspace', async () => {
    await withOutside(async (outside) => {
      const secret = join(outside, 'secret.txt');
      await writeFile(secret, 'top secret', 'utf8');
      await symlink(secret, join(workspace, 'input', 'link.txt'));

      const { read } = tools();
      const result = await call(read, { path: 'input/link.txt' });
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain('outside the workspace');
      expect(result.content[0]?.text).not.toContain('top secret');
      expect(result.content[0]?.text).not.toContain(outside);
    });
  });

  it('refuses to read through a symlinked parent directory', async () => {
    await withOutside(async (outside) => {
      await writeFile(join(outside, 'secret.txt'), 'x', 'utf8');
      await symlink(outside, join(workspace, 'input', 'linked-dir'));

      const { read } = tools();
      const result = await call(read, { path: 'input/linked-dir/secret.txt' });
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain('outside the workspace');
    });
  });

  it('refuses to write through an existing symlink file and leaves the target untouched', async () => {
    await withOutside(async (outside) => {
      const target = join(outside, 'owned.txt');
      await writeFile(target, 'original', 'utf8');
      await symlink(target, join(workspace, 'output', 'evil.txt'));

      const { write } = tools();
      const result = await call(write, { path: 'evil.txt', content: 'pwned' });
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain('outside the output directory');
      expect(await readFile(target, 'utf8')).toBe('original');
    });
  });

  it('refuses to write through a dangling symlink', async () => {
    await withOutside(async (outside) => {
      await symlink(join(outside, 'ghost.txt'), join(workspace, 'output', 'dangle.txt'));
      const { write } = tools();
      const result = await call(write, { path: 'dangle.txt', content: 'x' });
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain('outside the output directory');
    });
  });

  it('refuses to write through a symlinked parent directory', async () => {
    await withOutside(async (outside) => {
      await mkdir(join(outside, 'dir'), { recursive: true });
      await symlink(join(outside, 'dir'), join(workspace, 'output', 'dir-link'));

      const { write } = tools();
      const result = await call(write, { path: 'dir-link/new.txt', content: 'x' });
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain('outside the output directory');
      await expect(readFile(join(outside, 'dir', 'new.txt'), 'utf8')).rejects.toThrow();
    });
  });

  it('does not treat the /workspace2 prefix as the /workspace alias', async () => {
    const { read } = tools();
    const result = await call(read, { path: '/workspace2/secret.txt' });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain('outside the workspace');
  });

  it('keeps `/workspace\\..\\` alias escapes outside the workspace on Windows', () => {
    const aliased = normalizeWorkspaceAlias('\\workspace\\..\\secret.txt', 'C:\\ws', 'win32');
    expect(isPathInside('C:\\ws', aliased, 'win32')).toBe(false);
  });

  it('refuses to write when the output subroot itself is a symlink to an outside directory', async () => {
    await withOutside(async (outside) => {
      const realOutput = join(outside, 'real-output');
      await mkdir(realOutput, { recursive: true });
      // Replace `<workspace>/output` with a symlink pointing outside the workspace.
      await rm(join(workspace, 'output'), { recursive: true, force: true });
      await symlink(realOutput, join(workspace, 'output'));

      const { write } = tools();
      const result = await call(write, { path: 'escape.txt', content: 'pwned' });
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain('outside the output directory');
      await expect(readFile(join(realOutput, 'escape.txt'), 'utf8')).rejects.toThrow();
    });
  });

  it('refuses to copy when the output subroot itself is a symlink to an outside directory', async () => {
    await withOutside(async (outside) => {
      const realOutput = join(outside, 'real-output');
      await mkdir(realOutput, { recursive: true });
      await rm(join(workspace, 'output'), { recursive: true, force: true });
      await symlink(realOutput, join(workspace, 'output'));

      const tools = createFileTools({ workspaceDir: workspace });
      const copy = tools.find((tool) => tool.name === 'copy_file')!;
      const result = (await copy.execute('c', {
        from: 'input/brief.md',
        to: 'copied.md',
      })) as { isError?: boolean; content: { text: string }[] };
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain('outside the output directory');
      await expect(readFile(join(realOutput, 'copied.md'), 'utf8')).rejects.toThrow();
    });
  });

  it('atomically overwrites an existing regular file and leaves no temp file behind', async () => {
    const { write } = tools();
    await call(write, { path: 'overwrite.txt', content: 'old contents' });
    const second = await call(write, { path: 'overwrite.txt', content: 'new contents' });
    expect(second.isError).toBeFalsy();
    expect(await readFile(join(workspace, 'output', 'overwrite.txt'), 'utf8')).toBe('new contents');
    const leftovers = await readdir(join(workspace, 'output'));
    expect(leftovers.some((name) => name.endsWith('.tmp'))).toBe(false);
  });

  it('does not truncate an existing target when the write is refused', async () => {
    await withOutside(async (outside) => {
      await mkdir(join(outside, 'dir'), { recursive: true });
      await writeFile(join(outside, 'dir', 'keep.txt'), 'original');
      await symlink(join(outside, 'dir'), join(workspace, 'output', 'dir-link'));

      const { write } = tools();
      const result = await call(write, { path: 'dir-link/keep.txt', content: 'pwned' });
      expect(result.isError).toBe(true);
      expect(await readFile(join(outside, 'dir', 'keep.txt'), 'utf8')).toBe('original');
    });
  });

  it('refuses reads and writes once the trusted workspace root is replaced by a symlink', async () => {
    const victim = await mkdtemp(join(tmpdir(), 'sl-root-swap-'));
    const outside = await mkdtemp(join(tmpdir(), 'sl-root-swap-out-'));
    try {
      await mkdir(join(victim, 'output'), { recursive: true });
      const [read, write] = createFileTools({ workspaceDir: victim });
      // Replace the whole trusted root with a symlink to an outside directory.
      await rm(victim, { recursive: true, force: true });
      await symlink(outside, victim);

      const written = await call(write!, { path: 'escape.txt', content: 'pwned' });
      expect(written.isError).toBe(true);
      expect(written.content[0]?.text).not.toContain(outside);
      await expect(readFile(join(outside, 'escape.txt'), 'utf8')).rejects.toThrow();

      const readBack = await call(read!, { path: 'anything.txt' });
      expect(readBack.isError).toBe(true);
      expect(await readdir(outside)).toEqual([]);
    } finally {
      await rm(victim, { force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  it('reports /workspace aliases instead of host absolute paths', async () => {
    const tools = createFileTools({ workspaceDir: workspace });
    const write = tools.find((tool) => tool.name === 'write_file')!;
    const read = tools.find((tool) => tool.name === 'read_file')!;
    const copy = tools.find((tool) => tool.name === 'copy_file')!;

    const written = (await write.execute('c', { path: 'alias.txt', content: 'hi' })) as {
      details?: { path?: string };
      content: { text: string }[];
    };
    expect(written.details?.path).toBe('/workspace/output/alias.txt');
    expect(written.content[0]?.text).not.toContain(workspace);

    const readBack = (await read.execute('c', { path: 'alias.txt' })) as {
      details?: { path?: string };
    };
    expect(readBack.details?.path).toBe('/workspace/output/alias.txt');

    const copied = (await copy.execute('c', { from: 'output/alias.txt', to: 'alias-copy.txt' })) as {
      details?: { path?: string };
      content: { text: string }[];
    };
    expect(copied.details?.path).toBe('/workspace/output/alias-copy.txt');
    expect(copied.content[0]?.text).not.toContain(workspace);
  });
});
