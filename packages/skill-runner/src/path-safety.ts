import { randomBytes } from 'node:crypto';
import { constants, realpathSync, statSync } from 'node:fs';
import { lstat, open, realpath, rename, stat, unlink, type FileHandle } from 'node:fs/promises';
import { posix, win32 } from 'node:path';

type PlatformPath = typeof posix;

/**
 * Cross-platform path containment for the file tools.
 *
 * The old tools used a single `relative()`/`startsWith()` check that assumed POSIX
 * separators. Two things it did not handle:
 *
 * 1. **Windows paths.** `\workspace\...`, `C:\...`, mixed separators and case-insensitive
 *    drive letters all sidestepped the `/workspace` alias and the containment test.
 * 2. **Symlinks.** A lexical check only compares path strings; a symlink inside the
 *    workspace (an uploaded archive, a script output) can point anywhere, and `write_file`
 *    would happily follow it out of the sandbox.
 *
 * Everything here takes an optional `platform` so the Windows branches are unit-testable on
 * macOS/Linux; the real Windows CI still runs against real paths.
 */

export type PathPlatform = NodeJS.Platform;

export type PathSafetyCode =
  | 'INVALID'
  | 'OUTSIDE'
  | 'ENOENT'
  | 'ELOOP'
  | 'UNREADABLE'
  | 'SYMLINK';

/** A containment failure whose `message` is safe to show the model (no host absolute paths). */
export class PathSafetyError extends Error {
  readonly code: PathSafetyCode;

  constructor(message: string, code: PathSafetyCode) {
    super(message);
    this.name = 'PathSafetyError';
    this.code = code;
  }
}

function pathFor(platform: PathPlatform): PlatformPath {
  return platform === 'win32' ? win32 : posix;
}

function isWindows(platform: PathPlatform): boolean {
  return platform === 'win32';
}

/** True when two paths name the same location (case-insensitive on Windows). */
export function sameResolvedPath(
  a: string,
  b: string,
  platform: PathPlatform = process.platform,
): boolean {
  const p = pathFor(platform);
  const ra = p.resolve(a);
  const rb = p.resolve(b);
  return isWindows(platform) ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

/**
 * Rebase a canonical `/workspace…` alias onto the real workspace directory.
 *
 * Accepts `/workspace`, `/workspace/...`, and (on Windows) `\workspace`, `\workspace\...`
 * and mixed separators such as `/workspace\foo`. The boundary is strict: `/workspace2` is
 * *not* the alias, it is a sibling name and must not inherit the mapping. On Windows the
 * alias comparison, and therefore the mapping, is case-insensitive.
 *
 * Returns the input unchanged when it is not the alias. Throws for a NUL byte.
 */
export function normalizeWorkspaceAlias(
  rawPath: string,
  workspaceDir: string,
  platform: PathPlatform = process.platform,
): string {
  if (typeof rawPath !== 'string' || rawPath.includes('\0')) {
    throw new PathSafetyError('路径非法', 'INVALID');
  }
  const p = pathFor(platform);
  const separatorsNormalized = isWindows(platform) ? rawPath.replace(/\\/gu, '/') : rawPath;
  const comparable = isWindows(platform)
    ? separatorsNormalized.toLowerCase()
    : separatorsNormalized;
  const alias = '/workspace';
  if (comparable === alias || comparable.startsWith(`${alias}/`)) {
    const rest = separatorsNormalized.slice(alias.length).replace(/^\/+/u, '');
    if (rest === '') return workspaceDir;
    return p.join(workspaceDir, ...rest.split('/'));
  }
  return rawPath;
}

/**
 * Whether `candidate` resolves to `root` or a descendant of it.
 *
 * Uses `path.relative`, never a string prefix: `/workspace` and `/workspace2` share a
 * prefix but neither contains the other. On Windows both paths are lower-cased first and
 * separators are normalised by `path.resolve`/`path.relative`.
 */
export function isPathInside(
  root: string,
  candidate: string,
  platform: PathPlatform = process.platform,
): boolean {
  const p = pathFor(platform);
  let resolvedRoot = p.resolve(root);
  let resolvedCandidate = p.resolve(candidate);
  if (isWindows(platform)) {
    resolvedRoot = resolvedRoot.toLowerCase();
    resolvedCandidate = resolvedCandidate.toLowerCase();
  }
  const rel = p.relative(resolvedRoot, resolvedCandidate);
  if (rel === '') return true;
  if (p.isAbsolute(rel)) return false;
  const firstSegment = rel.split(p.sep)[0];
  return firstSegment !== '..';
}

async function resolvedRealpath(target: string): Promise<string> {
  try {
    return await realpath(target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') throw new PathSafetyError('文件不存在', 'ENOENT');
    if (code === 'ELOOP') throw new PathSafetyError('路径非法（符号链接循环）', 'ELOOP');
    throw new PathSafetyError('无法访问路径', 'UNREADABLE');
  }
}

/** Identity of a trusted root captured when the tool was created. */
export type TrustedRoot = {
  realPath: string;
  dev?: number | bigint;
  ino?: number | bigint;
};

/**
 * Capture the canonical real path and inode identity of a trusted root.
 *
 * Synchronous on purpose: the tools are created synchronously, so the identity is recorded
 * before any later request can replace the directory. If the root is missing, callers get
 * `undefined` and keep their previous containment behaviour.
 */
export function captureTrustedRoot(dir: string): TrustedRoot | undefined {
  try {
    // `realpathSync.native` uses the same OS canonicalisation as async `fs.realpath`, so a
    // Windows 8.3 short path (`C:\Users\RUNNER~1\...`) is expanded to the same long form
    // (`C:\Users\runneradmin\...`) that every later check resolves to. The plain JS
    // `realpathSync` can preserve the short spelling, which made the trusted-root identity
    // check fail on windows-latest with a spurious "outside the workspace".
    const canonical = realpathSync.native ?? realpathSync;
    const realPath = canonical(dir);
    const info = statSync(realPath);
    return { realPath, dev: info.dev, ino: info.ino };
  } catch {
    return undefined;
  }
}

/**
 * Confirm the trusted root still has the identity captured at tool creation.
 *
 * `realpath(expected.realPath)` catches the canonical path itself being turned into a symlink
 * to another directory; the `dev`/`ino` comparison catches the directory being swapped for a
 * different one even if the string path is unchanged. Throws a sanitised `PathSafetyError`.
 */
async function verifyTrustedRoot(
  expected: TrustedRoot,
  _platform: PathPlatform,
): Promise<string> {
  // Compare the captured inode identity rather than the spelling of `expected.realPath`:
  // Windows 8.3 short paths (`RUNNER~1`) and their long realpath (`runneradmin`) name the
  // same directory, and the sync/async realpath implementations need not return the same
  // spelling. A symlink swapped in at the captured path is still rejected explicitly, and
  // any different directory fails the dev/ino check.
  const linkInfo = await lstat(expected.realPath).catch(() => null);
  if (linkInfo === null) throw new PathSafetyError('工作区根不存在', 'ENOENT');
  if (linkInfo.isSymbolicLink()) {
    throw new PathSafetyError('工作区根被替换', 'SYMLINK');
  }
  const current = await resolvedRealpath(expected.realPath);
  const info = await stat(expected.realPath).catch(() => null);
  if (info === null) throw new PathSafetyError('工作区根不存在', 'ENOENT');
  if (expected.dev !== undefined && info.dev !== expected.dev) {
    throw new PathSafetyError('工作区根被替换', 'SYMLINK');
  }
  if (expected.ino !== undefined && info.ino !== expected.ino) {
    throw new PathSafetyError('工作区根被替换', 'SYMLINK');
  }
  return current;
}

/**
 * Verify a trusted directory is still the same real directory captured at tool creation.
 * Exported so a tool can check before any `mkdir` that would otherwise follow a replaced
 * root symlink.
 */
export async function assertTrustedRoot(
  dir: string,
  expectedRoot: TrustedRoot,
  platform: PathPlatform = process.platform,
): Promise<string> {
  const p = pathFor(platform);
  const lexical = p.resolve(dir);
  const info = await lstat(lexical).catch(() => null);
  if (info === null) throw new PathSafetyError('工作区根不存在', 'ENOENT');
  if (info.isSymbolicLink()) {
    throw new PathSafetyError('工作区根被符号链接替换', 'SYMLINK');
  }
  const real = await resolvedRealpath(lexical);
  await assertRootIdentity(expectedRoot, real, platform);
  return real;
}

/** Shared guard: the real subtree root must still be inside the captured trusted root. */
async function assertRootIdentity(
  expectedRoot: TrustedRoot | undefined,
  realRoot: string,
  platform: PathPlatform,
): Promise<void> {
  if (expectedRoot === undefined) return;
  const trusted = await verifyTrustedRoot(expectedRoot, platform);
  if (!isPathInside(trusted, realRoot, platform)) {
    throw new PathSafetyError('工作区根被替换', 'SYMLINK');
  }
}

/**
 * Resolve an existing file/directory that must live inside `root`.
 *
 * The lexical check is only the first gate: `realpath` follows every symlink, so a link
 * whose text looks contained but whose target is `/etc` is rejected. A symlink loop yields
 * `ELOOP` rather than an infinite follow.
 */
export async function resolveContainedExisting(
  root: string,
  candidate: string,
  platform: PathPlatform = process.platform,
  expectedRoot?: TrustedRoot,
): Promise<string> {
  const p = pathFor(platform);
  const lexicalRoot = p.resolve(root);
  const lexicalCandidate = p.resolve(candidate);
  if (!isPathInside(lexicalRoot, lexicalCandidate, platform)) {
    throw new PathSafetyError('路径越界', 'OUTSIDE');
  }
  const realRoot = await resolvedRealpath(lexicalRoot);
  await assertRootIdentity(expectedRoot, realRoot, platform);
  const realCandidate = await resolvedRealpath(lexicalCandidate);
  const info = await lstat(realCandidate).catch(() => null);
  if (info === null) throw new PathSafetyError('文件不存在', 'ENOENT');
  if (!isPathInside(realRoot, realCandidate, platform)) {
    throw new PathSafetyError('路径越界（符号链接指向工作区外）', 'SYMLINK');
  }
  return realCandidate;
}

/**
 * Resolve a path that is about to be created or overwritten, refusing every symlink on the
 * way out of `root`.
 *
 * A lexical check alone is not enough for a write: if `output/evil` is a symlink, writing
 * through it creates a file wherever it points, and if `output/dir` is a symlinked parent the
 * same escape happens one level up. So this walks from the target towards the root with
 * `lstat` (which, unlike `stat`, sees the link itself): every existing node must not be a
 * link, and the first existing ancestor's `realpath` must still be inside the real root.
 * That also rejects dangling symlinks (which `lstat` still reports as links) and refuses to
 * create a file through a symlinked parent.
 *
 * Returns the lexical target (the path to write to); the caller may still add `O_NOFOLLOW`
 * on POSIX to shrink the TOCTOU window between this check and the open.
 */
export async function resolveContainedForWrite(
  root: string,
  candidate: string,
  platform: PathPlatform = process.platform,
  expectedRoot?: TrustedRoot,
): Promise<string> {
  const p = pathFor(platform);
  const lexicalRoot = p.resolve(root);
  const lexicalCandidate = p.resolve(candidate);
  if (!isPathInside(lexicalRoot, lexicalCandidate, platform)) {
    throw new PathSafetyError('路径越界', 'OUTSIDE');
  }
  if (sameResolvedPath(lexicalRoot, lexicalCandidate, platform)) {
    throw new PathSafetyError('路径越界', 'OUTSIDE');
  }
  const realRoot = await resolvedRealpath(lexicalRoot);
  await assertRootIdentity(expectedRoot, realRoot, platform);

  let node = lexicalCandidate;
  let firstExistingAncestor: string | undefined;
  for (let depth = 0; ; depth += 1) {
    if (depth > 512) throw new PathSafetyError('路径层级过深', 'INVALID');
    if (sameResolvedPath(node, lexicalRoot, platform)) break;
    const info = await lstat(node).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw new PathSafetyError('无法访问路径', 'UNREADABLE');
    });
    if (info !== null) {
      if (info.isSymbolicLink()) throw new PathSafetyError('路径包含符号链接', 'SYMLINK');
      if (firstExistingAncestor === undefined) firstExistingAncestor = node;
    }
    const parent = p.dirname(node);
    if (sameResolvedPath(parent, node, platform)) break;
    node = parent;
    if (!isPathInside(lexicalRoot, node, platform)) {
      throw new PathSafetyError('路径越界', 'OUTSIDE');
    }
  }

  const anchor = firstExistingAncestor ?? lexicalRoot;
  const realAnchor = await resolvedRealpath(anchor);
  if (!isPathInside(realRoot, realAnchor, platform)) {
    throw new PathSafetyError('路径越界（符号链接指向工作区外）', 'SYMLINK');
  }
  return lexicalCandidate;
}

/**
 * Assert that `subroot` (e.g. `<workspace>/output` or `<workspace>/input/shared`) is a real
 * directory inside the trusted `workspaceDir`, not a symlink swapped in after start.
 *
 * This closes the gap in {@link resolveContainedForWrite}: when the *root itself* is replaced
 * by a symlink to an outside directory, comparing against `realpath(root)` compares the same
 * external target and passes. Anchoring on the trusted workspace instead catches it: every
 * existing node between the subroot and the workspace must be a real directory/file (not a
 * link), and `realpath(subroot)` must remain strictly inside `realpath(workspace)`.
 *
 * Returns the real subroot path. Throws {@link PathSafetyError} with a host-path-free message.
 */
export async function assertSubrootContained(
  workspaceDir: string,
  subroot: string,
  platform: PathPlatform = process.platform,
  expectedRoot?: TrustedRoot,
): Promise<string> {
  const p = pathFor(platform);
  const lexicalWorkspace = p.resolve(workspaceDir);
  const lexicalSubroot = p.resolve(subroot);
  if (!isPathInside(lexicalWorkspace, lexicalSubroot, platform)) {
    throw new PathSafetyError('子目录越界', 'OUTSIDE');
  }
  if (sameResolvedPath(lexicalWorkspace, lexicalSubroot, platform)) {
    throw new PathSafetyError('子目录越界', 'OUTSIDE');
  }
  const realWorkspace = await resolvedRealpath(lexicalWorkspace);
  if (expectedRoot !== undefined) {
    // The workspace directory itself must not have been replaced by a symlink, even one that
    // points at the originally captured target: a symlinked root is a different trust claim.
    const workspaceInfo = await lstat(lexicalWorkspace).catch(() => null);
    if (workspaceInfo === null) throw new PathSafetyError('工作区根不存在', 'ENOENT');
    if (workspaceInfo.isSymbolicLink()) {
      throw new PathSafetyError('工作区根被符号链接替换', 'SYMLINK');
    }
    await assertRootIdentity(expectedRoot, realWorkspace, platform);
  }

  let node = lexicalSubroot;
  let sawExisting = false;
  for (let depth = 0; ; depth += 1) {
    if (depth > 512) throw new PathSafetyError('路径层级过深', 'INVALID');
    if (sameResolvedPath(node, lexicalWorkspace, platform)) break;
    const info = await lstat(node).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw new PathSafetyError('无法访问路径', 'UNREADABLE');
    });
    if (info !== null) {
      sawExisting = true;
      if (info.isSymbolicLink()) {
        throw new PathSafetyError('子目录被符号链接替换', 'SYMLINK');
      }
    }
    const parent = p.dirname(node);
    if (sameResolvedPath(parent, node, platform)) break;
    node = parent;
  }
  if (!sawExisting) throw new PathSafetyError('子目录不存在', 'ENOENT');
  const realSubroot = await resolvedRealpath(lexicalSubroot);
  if (!isPathInside(realWorkspace, realSubroot, platform)) {
    throw new PathSafetyError('子目录越界（符号链接指向工作区外）', 'SYMLINK');
  }
  return realSubroot;
}

/**
 * Open an existing file inside `root` for reading on a single verified handle.
 *
 * The path is first resolved with `realpath` containment, then opened with `O_NOFOLLOW`
 * (POSIX) so a final-component swap cannot turn the open into a symlink follow. `fstat` on
 * the *same* handle confirms it is a regular file, and the caller reads from that handle —
 * no second path lookup that could be raced between the check and the read.
 */
export async function openContainedRead(
  root: string,
  candidate: string,
  platform: PathPlatform = process.platform,
  expectedRoot?: TrustedRoot,
): Promise<{ handle: FileHandle; path: string }> {
  const p = pathFor(platform);
  const lexicalCandidate = p.resolve(candidate);
  const resolved = await resolveContainedExisting(root, candidate, platform, expectedRoot);
  const noFollow =
    process.platform !== 'win32' && typeof constants.O_NOFOLLOW === 'number'
      ? constants.O_NOFOLLOW
      : 0;
  // Windows has no `O_NOFOLLOW`. Verify the final component is not a symlink and that its
  // real path is still strictly inside the real root before opening it.
  if (process.platform === 'win32' || platform === 'win32' || noFollow === 0) {
    const linkInfo = await lstat(lexicalCandidate).catch(() => null);
    if (linkInfo === null) throw new PathSafetyError('文件不存在', 'ENOENT');
    if (linkInfo.isSymbolicLink()) throw new PathSafetyError('路径包含符号链接', 'SYMLINK');
    const realRoot = await resolvedRealpath(p.resolve(root));
    const realCandidate = await resolvedRealpath(resolved);
    if (!isPathInside(realRoot, realCandidate, platform)) {
      throw new PathSafetyError('路径越界（符号链接指向工作区外）', 'SYMLINK');
    }
  }
  const handle = await open(resolved, constants.O_RDONLY | noFollow);
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new PathSafetyError('目标不是普通文件', 'INVALID');
  } catch (error) {
    await handle.close();
    throw error;
  }
  return { handle, path: resolved };
}

/**
 * Map an absolute path inside the workspace to its public `/workspace/...` alias.
 *
 * Tool results and failure messages must never echo the host's real absolute path; the model
 * only ever knows the container's `/workspace` tree.
 */
export function workspaceAlias(
  workspaceDir: string,
  absolutePath: string,
  platform: PathPlatform = process.platform,
): string {
  const p = pathFor(platform);
  const rel = p.relative(p.resolve(workspaceDir), p.resolve(absolutePath));
  if (rel === '') return '/workspace';
  if (p.isAbsolute(rel) || rel === '..' || rel.startsWith(`..${p.sep}`)) {
    return '/workspace';
  }
  return `/workspace/${rel.split(p.sep).join('/')}`;
}

/**
 * Write `data` to a path under `root` atomically and without ever truncating the target first.
 *
 * Opening the target with `O_TRUNC` before validating it is unsafe: a symlink or directory
 * swap would be truncated before the check could run. Instead this creates a fresh random
 * file in the (already symlink-verified) parent directory with `O_CREAT | O_EXCL | O_NOFOLLOW`,
 * `fstat`s the handle to confirm it is a regular file, writes the bytes, then `rename`s it over
 * the target. The target, if it already exists, is `lstat`ed first and a symlink or directory
 * is refused (on Windows, without `O_NOFOLLOW`, `realpath` must also stay inside the real root).
 * The temp file is always closed and removed on failure.
 */
export async function writeContainedFile(
  root: string,
  candidate: string,
  data: string | Uint8Array,
  platform: PathPlatform = process.platform,
  expectedRoot?: TrustedRoot,
): Promise<string> {
  const p = pathFor(platform);
  const noFollow =
    process.platform !== 'win32' && typeof constants.O_NOFOLLOW === 'number'
      ? constants.O_NOFOLLOW
      : 0;
  const resolved = await resolveContainedForWrite(root, candidate, platform, expectedRoot);

  const existing = await lstat(resolved).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw new PathSafetyError('无法访问路径', 'UNREADABLE');
  });
  if (existing !== null) {
    if (existing.isSymbolicLink()) throw new PathSafetyError('路径包含符号链接', 'SYMLINK');
    if (existing.isDirectory()) throw new PathSafetyError('目标不是普通文件', 'INVALID');
    if (process.platform === 'win32' || platform === 'win32' || noFollow === 0) {
      const realRoot = await resolvedRealpath(p.resolve(root));
      const realTarget = await resolvedRealpath(resolved);
      if (!isPathInside(realRoot, realTarget, platform)) {
        throw new PathSafetyError('路径越界（符号链接指向工作区外）', 'SYMLINK');
      }
    }
  }

  const parentDir = p.dirname(resolved);
  const temp = p.join(parentDir, `.sl-harness-${randomBytes(8).toString('hex')}.tmp`);
  let handle: FileHandle | undefined;
  let renamed = false;
  try {
    handle = await open(
      temp,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow,
      0o644,
    );
    const info = await handle.stat();
    if (!info.isFile()) throw new PathSafetyError('目标不是普通文件', 'INVALID');
    await handle.writeFile(data);
    await handle.close();
    handle = undefined;
    await rename(temp, resolved);
    renamed = true;
  } finally {
    if (handle !== undefined) await handle.close().catch(() => undefined);
    if (!renamed) await unlink(temp).catch(() => undefined);
  }
  return resolved;
}

