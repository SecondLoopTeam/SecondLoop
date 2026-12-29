import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  PathSafetyError,
  assertSubrootContained,
  assertTrustedRoot,
  captureTrustedRoot,
  isPathInside,
  openContainedRead,
  normalizeWorkspaceAlias,
  resolveContainedExisting,
  resolveContainedForWrite,
  workspaceAlias,
  writeContainedFile,
} from './path-safety.js';

/**
 * The boundary, not the happy path.
 *
 * These tests deliberately exercise the Windows branches with an explicit `platform` so the
 * separator/case logic is covered on macOS/Linux CI; the real Windows CI still runs the same
 * assertions against real paths.
 */

let root = '';
let outside = '';

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'sl-path-safety-'));
  outside = await mkdtemp(join(tmpdir(), 'sl-path-outside-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
});

function expectMessageSafe(error: unknown): void {
  expect(error).toBeInstanceOf(PathSafetyError);
  const message = (error as Error).message;
  expect(message).not.toContain(root);
  expect(message).not.toContain(outside);
  expect(message).not.toContain(tmpdir());
}

describe('normalizeWorkspaceAlias', () => {
  it('maps the bare alias and subpaths', () => {
    expect(normalizeWorkspaceAlias('/workspace', '/ws', 'linux')).toBe('/ws');
    expect(normalizeWorkspaceAlias('/workspace/input/a.txt', '/ws', 'linux')).toBe(
      '/ws/input/a.txt',
    );
  });

  it('does not treat /workspace2 as the alias (prefix confusion)', () => {
    expect(normalizeWorkspaceAlias('/workspace2/secret', '/ws', 'linux')).toBe(
      '/workspace2/secret',
    );
    expect(normalizeWorkspaceAlias('/workspaces', '/ws', 'linux')).toBe('/workspaces');
  });

  it('rejects NUL bytes', () => {
    expect(() => normalizeWorkspaceAlias('/workspace/a\0b', '/ws', 'linux')).toThrow(
      PathSafetyError,
    );
  });

  it('maps Windows backslash and mixed separators under win32', () => {
    expect(normalizeWorkspaceAlias('\\workspace\\input\\a.txt', 'C:\\ws', 'win32')).toBe(
      win32.join('C:\\ws', 'input', 'a.txt'),
    );
    expect(normalizeWorkspaceAlias('/workspace\\foo', 'C:\\ws', 'win32')).toBe(
      win32.join('C:\\ws', 'foo'),
    );
    expect(normalizeWorkspaceAlias('\\workspace', 'C:\\ws', 'win32')).toBe('C:\\ws');
  });

  it('matches the Windows alias case-insensitively', () => {
    expect(normalizeWorkspaceAlias('/WORKSPACE/Sub/File.txt', 'C:\\ws', 'win32')).toBe(
      win32.join('C:\\ws', 'Sub', 'File.txt'),
    );
  });

  it('leaves non-alias Windows paths untouched', () => {
    expect(normalizeWorkspaceAlias('C:\\data\\x.txt', 'C:\\ws', 'win32')).toBe('C:\\data\\x.txt');
  });
});

describe('isPathInside', () => {
  it('accepts the root and descendants, rejects siblings', () => {
    expect(isPathInside('/ws', '/ws', 'linux')).toBe(true);
    expect(isPathInside('/ws', '/ws/a/b.txt', 'linux')).toBe(true);
    expect(isPathInside('/ws', '/ws2/a.txt', 'linux')).toBe(false);
    expect(isPathInside('/ws', '/ws/../etc/passwd', 'linux')).toBe(false);
  });

  it('is case-insensitive on Windows and rejects drive-prefix confusion', () => {
    expect(isPathInside('C:\\Work', 'c:\\work\\sub\\a.txt', 'win32')).toBe(true);
    expect(isPathInside('C:\\Work', 'C:\\Workspace2\\a.txt', 'win32')).toBe(false);
    expect(isPathInside('C:\\Work', 'D:\\Work\\a.txt', 'win32')).toBe(false);
  });
});

describe('resolveContainedExisting', () => {
  it('returns the real path of a contained file', async () => {
    const file = join(root, 'input.txt');
    await writeFile(file, 'x', 'utf8');
    await expect(resolveContainedExisting(root, file)).resolves.toBe(await realpath(file));
  });

  it('rejects a lexical escape', async () => {
    const file = join(outside, 'secret.txt');
    await writeFile(file, 'x', 'utf8');
    const error = await resolveContainedExisting(root, join(root, '..', 'secret.txt')).catch(
      (e: unknown) => e,
    );
    expectMessageSafe(error);
    expect((error as PathSafetyError).code).toBe('OUTSIDE');
  });

  it('rejects an existing symlink that points outside the root', async () => {
    const target = join(outside, 'secret.txt');
    await writeFile(target, 'x', 'utf8');
    const link = join(root, 'link.txt');
    await symlink(target, link);
    const error = await resolveContainedExisting(root, link).catch((e: unknown) => e);
    expectMessageSafe(error);
    expect((error as PathSafetyError).code).toBe('SYMLINK');
  });

  it('rejects a symlink loop', async () => {
    await symlink(join(root, 'b.txt'), join(root, 'a.txt'));
    await symlink(join(root, 'a.txt'), join(root, 'b.txt'));
    const error = await resolveContainedExisting(root, join(root, 'a.txt')).catch(
      (e: unknown) => e,
    );
    expectMessageSafe(error);
    expect((error as PathSafetyError).code).toBe('ELOOP');
  });

  it('reports a missing file as ENOENT', async () => {
    const error = await resolveContainedExisting(root, join(root, 'nope.txt')).catch(
      (e: unknown) => e,
    );
    expectMessageSafe(error);
    expect((error as PathSafetyError).code).toBe('ENOENT');
  });
});

describe('resolveContainedForWrite', () => {
  it('accepts a not-yet-existing file inside the root', async () => {
    const nested = join(root, 'output', 'deep', 'file.json');
    await mkdir(join(root, 'output'), { recursive: true });
    await expect(resolveContainedForWrite(join(root, 'output'), nested)).resolves.toBe(nested);
  });

  it('rejects writing through an existing symlinked file', async () => {
    const target = join(outside, 'owned.txt');
    await writeFile(target, 'x', 'utf8');
    const link = join(root, 'evil.txt');
    await symlink(target, link);
    const error = await resolveContainedForWrite(root, link).catch((e: unknown) => e);
    expectMessageSafe(error);
    expect((error as PathSafetyError).code).toBe('SYMLINK');
  });

  it('rejects writing through a dangling symlink', async () => {
    const link = join(root, 'dangling.txt');
    await symlink(join(outside, 'never-existed.txt'), link);
    const error = await resolveContainedForWrite(root, link).catch((e: unknown) => e);
    expectMessageSafe(error);
    expect((error as PathSafetyError).code).toBe('SYMLINK');
  });

  it('rejects writing through a symlinked parent directory', async () => {
    await mkdir(join(outside, 'dir'), { recursive: true });
    const linkDir = join(root, 'dir-link');
    await symlink(join(outside, 'dir'), linkDir);
    const error = await resolveContainedForWrite(root, join(linkDir, 'new.txt')).catch(
      (e: unknown) => e,
    );
    expectMessageSafe(error);
    expect((error as PathSafetyError).code).toBe('SYMLINK');
  });

  it('rejects a lexical escape', async () => {
    const error = await resolveContainedForWrite(root, join(root, '..', 'escape.txt')).catch(
      (e: unknown) => e,
    );
    expectMessageSafe(error);
    expect((error as PathSafetyError).code).toBe('OUTSIDE');
  });
});

describe('assertSubrootContained', () => {
  it('accepts a real subroot inside the workspace', async () => {
    await mkdir(join(root, 'output'), { recursive: true });
    await expect(assertSubrootContained(root, join(root, 'output'))).resolves.toBe(
      await realpath(join(root, 'output')),
    );
  });

  it('rejects when the subroot itself is a symlink to an outside directory', async () => {
    await mkdir(join(outside, 'real-output'), { recursive: true });
    await symlink(join(outside, 'real-output'), join(root, 'output'));
    const error = await assertSubrootContained(root, join(root, 'output')).catch(
      (e: unknown) => e,
    );
    expectMessageSafe(error);
    expect((error as PathSafetyError).code).toBe('SYMLINK');
  });

  it('rejects when a parent between the workspace and the subroot is a symlink', async () => {
    await mkdir(join(outside, 'input'), { recursive: true });
    await symlink(join(outside, 'input'), join(root, 'input'));
    const error = await assertSubrootContained(root, join(root, 'input', 'shared')).catch(
      (e: unknown) => e,
    );
    expectMessageSafe(error);
    expect((error as PathSafetyError).code).toBe('SYMLINK');
  });

  it('rejects a subroot that is the workspace itself or outside it', async () => {
    await expect(assertSubrootContained(root, root)).rejects.toBeInstanceOf(PathSafetyError);
    await expect(
      assertSubrootContained(root, join(outside, 'output')),
    ).rejects.toBeInstanceOf(PathSafetyError);
  });
});

describe('writeContainedFile atomic replacement (Issue #182 R2)', () => {
  let root = '';
  let outside = '';

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'sl-atomic-'));
    outside = await mkdtemp(join(tmpdir(), 'sl-atomic-out-'));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  });

  it('overwrites an existing regular file and leaves no temp file behind', async () => {
    const target = join(root, 'file.txt');
    await writeFile(target, 'old');
    await writeContainedFile(root, target, 'new');
    expect(await readFile(target, 'utf8')).toBe('new');
    const entries = await readdir(root);
    expect(entries.filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('refuses a final-component symlink without truncating its target', async () => {
    const outsideFile = join(outside, 'keep.txt');
    await writeFile(outsideFile, 'original');
    const link = join(root, 'link.txt');
    await symlink(outsideFile, link);

    await expect(writeContainedFile(root, link, 'pwned')).rejects.toBeInstanceOf(PathSafetyError);
    expect(await readFile(outsideFile, 'utf8')).toBe('original');
  });

  it('maps workspace paths to the public /workspace alias', () => {
    expect(workspaceAlias(root, join(root, 'output', 'x.png'))).toBe('/workspace/output/x.png');
    expect(workspaceAlias(root, join(root, 'a.txt'))).toBe('/workspace/a.txt');
  });
});

describe('trusted root canonicalisation through an alias ancestor (Issue #182 Win CI)', () => {
  it('matches realpath canonical form and allows read/write through the alias path', async () => {
    const realBase = await mkdtemp(join(tmpdir(), 'sl-win-alias-real-'));
    const holder = await mkdtemp(join(tmpdir(), 'sl-win-alias-holder-'));
    try {
      // Simulate Windows 8.3 short names / /tmp -> /private/tmp: the ancestor is a symlink
      // while the workspace directory itself is a real directory.
      const aliasParent = join(holder, 'short');
      await symlink(realBase, aliasParent);
      const workspaceDir = join(aliasParent, 'ws');
      const outputDir = join(workspaceDir, 'output');
      await mkdir(join(realBase, 'ws', 'output'), { recursive: true });

      const trusted = captureTrustedRoot(workspaceDir);
      expect(trusted).toBeDefined();
      const canonicalWorkspace = await realpath(join(realBase, 'ws'));
      expect(trusted?.realPath).toBe(canonicalWorkspace);
      await expect(assertTrustedRoot(workspaceDir, trusted!)).resolves.toBe(canonicalWorkspace);
      await expect(assertSubrootContained(workspaceDir, outputDir, undefined, trusted)).resolves.toBe(
        await realpath(join(realBase, 'ws', 'output')),
      );

      await writeContainedFile(outputDir, join(outputDir, 'a.txt'), 'hello', undefined, trusted);
      const opened = await openContainedRead(
        workspaceDir,
        join(workspaceDir, 'output', 'a.txt'),
        undefined,
        trusted,
      );
      try {
        expect((await opened.handle.readFile()).toString('utf8')).toBe('hello');
      } finally {
        await opened.handle.close();
      }
    } finally {
      await rm(realBase, { recursive: true, force: true });
      await rm(holder, { recursive: true, force: true });
    }
  });
});
