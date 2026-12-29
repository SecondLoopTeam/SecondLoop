import { mkdir } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
import type { AgentTool, AgentToolResult } from '@earendil-works/pi-agent-core';
import {
  PathSafetyError,
  assertSubrootContained,
  assertTrustedRoot,
  captureTrustedRoot,
  isPathInside,
  normalizeWorkspaceAlias,
  openContainedRead,
  resolveContainedForWrite,
  workspaceAlias,
  writeContainedFile,
} from './path-safety.js';

/**
 * The two file tools every Skill needs.
 *
 * They are confined to the workspace on purpose: the container mounts `skill/` and
 * `input/` read-only and `output/` writable, and a tool that accepted an arbitrary path
 * would turn "the model asked to write somewhere" into a write primitive outside the one
 * directory the sandbox actually grants.
 *
 * The boundary is enforced by {@link path-safety}: the writable subroot is checked against
 * the trusted workspace on every call (so replacing `output/` with a symlink cannot redirect
 * writes), reads use a single verified handle with `O_NOFOLLOW`, and writes reject every
 * symlink on the path before opening the same handle they write through. Error text never
 * includes a host absolute path.
 */

export interface FileToolOptions {
  /** Root the tools may touch. Anything resolving outside it is refused. */
  workspaceDir: string;
  /** Directory writes are allowed in. Defaults to `<workspaceDir>/output`. */
  outputDir?: string;
}

function refusal(path: string, reason: string): AgentToolResult {
  return {
    content: [{ type: 'text', text: `refused to access ${path}: ${reason}` }],
    details: undefined,
    isError: true,
  };
}

/** A sanitised tool error: never echo the host path from a native fs exception. */
function toolError(prefix: string, raw: unknown): AgentToolResult {
  void raw;
  return {
    content: [{ type: 'text', text: prefix }],
    details: undefined,
    isError: true,
  };
}

export function createFileTools(options: FileToolOptions): AgentTool[] {
  const workspaceDir = resolve(options.workspaceDir);
  const outputDir = resolve(options.outputDir ?? resolve(workspaceDir, 'output'));
  // Captured synchronously at creation, before any request can swap the directory.
  const trustedRoot = captureTrustedRoot(workspaceDir);
  const aliasRoot = trustedRoot?.realPath ?? workspaceDir;

  /** Map a path under the real trusted root, or under its lexical alias, to `/workspace/...`. */
  const aliasPath = (absolute: string): string => {
    if (isPathInside(aliasRoot, absolute)) return workspaceAlias(aliasRoot, absolute);
    return workspaceAlias(workspaceDir, absolute);
  };

  /** Never echo a host absolute path back to the model; use the `/workspace` alias. */
  const label = (value: string): string => {
    if (isAbsolute(value)) {
      if (isPathInside(aliasRoot, value)) return workspaceAlias(aliasRoot, value);
      return isPathInside(workspaceDir, value) ? workspaceAlias(workspaceDir, value) : '<本机路径>';
    }
    return value;
  };

  /** Ensure the writable subroot exists and is a real directory inside the workspace. */
  async function prepareOutputRoot(raw: string): Promise<AgentToolResult | undefined> {
    try {
      // Check the root identity *before* `mkdir`, which would otherwise follow a replaced
      // workspace symlink and create the output directory outside the sandbox.
      if (trustedRoot !== undefined) await assertTrustedRoot(workspaceDir, trustedRoot);
      await mkdir(outputDir, { recursive: true });
      await assertSubrootContained(workspaceDir, outputDir, undefined, trustedRoot);
      return undefined;
    } catch (error) {
      if (error instanceof PathSafetyError) {
        return refusal(label(raw), 'outside the output directory');
      }
      return toolError(`cannot write ${label(raw)}`, error);
    }
  }

  const readTool: AgentTool = {
    name: 'read_file',
    label: 'Read file',
    description:
      'Read a UTF-8 text file inside the workspace. Use an absolute `/workspace/...` path when you can. ' +
      'A relative path resolves against the workspace root, then falls back to the output directory.',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string', description: 'File to read.' } },
      required: ['path'],
      additionalProperties: false,
    } as never,
    execute: async (_id: string, params: unknown): Promise<AgentToolResult> => {
      const raw = typeof params === 'object' && params !== null ? (params as { path?: unknown }).path : undefined;
      if (typeof raw !== 'string' || raw === '') return refusal(label(String(raw)), 'path is required');
      let rebased: string;
      try {
        rebased = normalizeWorkspaceAlias(raw, workspaceDir);
      } catch {
        return refusal(label(String(raw)), 'path is invalid');
      }
      const rootTarget = resolve(workspaceDir, rebased);

      // Relative paths are ambiguous: `write_file` treats one as relative to `output/`, but
      // the workspace root is the documented base for reads. Keep the root first so an
      // explicit `input/...` still resolves, then fall back to `output/<path>` for a bare
      // name like `report.json` that a Skill just wrote — avoiding a pointless ENOENT round
      // trip and the `report.json` vs `output/report.json` guesswork.
      const candidates: string[] = [rootTarget];
      if (!isAbsolute(rebased)) {
        const outputTarget = resolve(outputDir, rebased);
        if (outputTarget !== rootTarget && isPathInside(outputDir, outputTarget)) {
          // Only use `output/` as a read root when it is a real subdirectory of the trusted
          // workspace; a replaced symlink must not be used even for a read.
          try {
            await assertSubrootContained(workspaceDir, outputDir, undefined, trustedRoot);
            candidates.push(outputTarget);
          } catch {
            // Fall through with the workspace-root candidate only.
          }
        }
      }

      let bytes: Buffer | undefined;
      let target = rootTarget;
      let readError: unknown;
      for (const candidate of candidates) {
        try {
          const opened = await openContainedRead(workspaceDir, candidate, undefined, trustedRoot);
          try {
            bytes = await opened.handle.readFile();
          } finally {
            await opened.handle.close();
          }
          target = opened.path;
          readError = undefined;
          break;
        } catch (error) {
          readError = error;
          // Only a missing file justifies trying the next base; a symlink escape or an
          // unreadable path means retrying a different base would only mask it.
          if (error instanceof PathSafetyError) {
            if (error.code === 'ENOENT') continue;
            return refusal(label(String(raw)), 'outside the workspace');
          }
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
          break;
        }
      }
      if (bytes === undefined) {
        const errno = readError as NodeJS.ErrnoException | PathSafetyError | undefined;
        const code = errno instanceof PathSafetyError ? errno.code : errno?.code;
        // A bare name that looked at both the workspace root and `output/` ends in two
        // ENOENTs; printing the resolved `output/...` path as "the" missing file misleads the
        // agent into chasing a path it never asked for. Say what was tried in plain terms and
        // keep the real OS error only for a genuinely unexpected (non-ENOENT) failure.
        const text =
          code === 'ENOENT'
            ? candidates.length > 1
              ? `未找到文件 ${label(String(raw))}；已尝试工作区根与 output/ 目录，请确认路径与文件名是否正确。`
                  : `未找到文件 ${label(String(raw))}，请确认路径与文件名是否正确。`
            : `cannot read ${label(String(raw))}`;
        return {
          content: [{ type: 'text', text }],
          details: undefined,
          isError: true,
        };
      }

      // A Skill that reads a multi-megabyte PNG as text floods its own context and
      // stops before writing its manifest. Report the shape instead of the bytes.
      if (looksBinary(bytes)) {
        return {
          content: [
            {
              type: 'text',
              text: `${label(String(raw))} is a ${String(bytes.byteLength)}-byte binary file, not text; it was not read.`,
            },
          ],
          details: { path: aliasPath(target), sizeBytes: bytes.byteLength, binary: true },
        };
      }
      const text = bytes.toString('utf8');
      return { content: [{ type: 'text', text }], details: { path: aliasPath(target) } };
    },
  };

  const writeTool: AgentTool = {
    name: 'write_file',
    label: 'Write file',
    description:
      'Write a UTF-8 text file under the output directory. This is the only writable location.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'File to write, relative to the output directory.' },
        content: { type: 'string', description: 'Full file contents.' },
      },
      required: ['path', 'content'],
      additionalProperties: false,
    } as never,
    execute: async (_id: string, params: unknown): Promise<AgentToolResult> => {
      const record = typeof params === 'object' && params !== null ? (params as Record<string, unknown>) : {};
      const raw = record['path'];
      const content = record['content'];
      if (typeof raw !== 'string' || raw === '') return refusal(label(String(raw)), 'path is required');
      if (typeof content !== 'string') return refusal(label(String(raw)), 'content must be a string');

      let rebased: string;
      try {
        rebased = normalizeWorkspaceAlias(raw, workspaceDir);
      } catch {
        return refusal(label(String(raw)), 'path is invalid');
      }
      // A bare file name lands in the output directory; an absolute or `../` path is
      // checked against it rather than silently rebased, so a Skill cannot escape by
      // pretending its path was relative.
      const target = isAbsolute(rebased) ? resolve(rebased) : resolve(outputDir, rebased);
      if (!isPathInside(outputDir, target)) return refusal(label(String(raw)), 'outside the output directory');

      // Validate the writable subroot itself is still the trusted `<workspace>/output`, not a
      // symlink swapped in after start (which would make `realpath(output)` point outside).
      const prepared = await prepareOutputRoot(String(raw));
      if (prepared !== undefined) return prepared;

      let safeTarget: string;
      try {
        safeTarget = await resolveContainedForWrite(outputDir, target, undefined, trustedRoot);
      } catch (error) {
        if (error instanceof PathSafetyError) {
          return refusal(label(String(raw)), 'outside the output directory');
        }
        return toolError(`cannot write ${label(String(raw))}`, error);
      }

      try {
        await mkdir(dirname(safeTarget), { recursive: true });
        await writeContainedFile(outputDir, target, content, undefined, trustedRoot);
      } catch (error) {
        if (error instanceof PathSafetyError) {
          return refusal(label(String(raw)), 'outside the output directory');
        }
        if ((error as NodeJS.ErrnoException).code === 'ELOOP') {
          return refusal(label(String(raw)), 'outside the output directory');
        }
        return toolError(`cannot write ${label(String(raw))}`, error);
      }
      return {
        content: [{ type: 'text', text: `Wrote ${aliasPath(target)}` }],
        details: { path: aliasPath(target) },
      };
    },
  };

  const copyTool: AgentTool = {
    name: 'copy_file',
    label: 'Copy file',
    description:
      'Copy a file already in the workspace to a name under the output directory. Use it to rename a generated image; it never loads the bytes into the conversation.',
    parameters: {
      type: 'object',
      properties: {
        from: { type: 'string', description: 'Existing file, absolute or relative to the workspace.' },
        to: { type: 'string', description: 'Destination, relative to the output directory.' },
      },
      required: ['from', 'to'],
      additionalProperties: false,
    } as never,
    execute: async (_id: string, params: unknown): Promise<AgentToolResult> => {
      const record = typeof params === 'object' && params !== null ? (params as Record<string, unknown>) : {};
      const from = record['from'];
      const to = record['to'];
      if (typeof from !== 'string' || from === '') return refusal(label(String(from)), 'from is required');
      if (typeof to !== 'string' || to === '') return refusal(label(String(to)), 'to is required');

      let sourceRebased: string;
      let targetRebased: string;
      try {
        sourceRebased = normalizeWorkspaceAlias(from, workspaceDir);
        targetRebased = normalizeWorkspaceAlias(to, workspaceDir);
      } catch {
        return refusal(label(String(from)), 'path is invalid');
      }

      const sourceLexical = resolve(workspaceDir, sourceRebased);
      if (!isPathInside(workspaceDir, sourceLexical)) {
        return refusal(label(String(from)), 'outside the workspace');
      }
      const targetLexical = isAbsolute(targetRebased)
        ? resolve(targetRebased)
        : resolve(outputDir, targetRebased);
      if (!isPathInside(outputDir, targetLexical)) {
        return refusal(label(String(to)), 'outside the output directory');
      }

      // Read the source through one verified handle (realpath containment + O_NOFOLLOW +
      // fstat isFile), so a swap between the containment check and the read cannot escape.
      let bytes: Buffer;
      try {
        const opened = await openContainedRead(workspaceDir, sourceLexical, undefined, trustedRoot);
        try {
          bytes = await opened.handle.readFile();
        } finally {
          await opened.handle.close();
        }
      } catch (error) {
        if (error instanceof PathSafetyError && error.code !== 'ENOENT') {
          return refusal(label(String(from)), 'outside the workspace');
        }
        return toolError(`cannot copy ${label(String(from))}`, error);
      }

      const prepared = await prepareOutputRoot(String(to));
      if (prepared !== undefined) return prepared;

      let safeTarget: string;
      try {
        safeTarget = await resolveContainedForWrite(outputDir, targetLexical, undefined, trustedRoot);
      } catch (error) {
        if (error instanceof PathSafetyError) {
          return refusal(label(String(to)), 'outside the output directory');
        }
        return toolError(`cannot copy ${label(String(to))}`, error);
      }

      try {
        await mkdir(dirname(safeTarget), { recursive: true });
        await writeContainedFile(outputDir, targetLexical, bytes, undefined, trustedRoot);
        return {
          content: [
            {
              type: 'text',
              text: `Copied ${label(String(from))} to ${aliasPath(targetLexical)}`,
            },
          ],
          details: { path: aliasPath(targetLexical), sizeBytes: bytes.byteLength },
        };
      } catch (error) {
        if (error instanceof PathSafetyError) {
          return refusal(label(String(to)), 'outside the output directory');
        }
        if ((error as NodeJS.ErrnoException).code === 'ELOOP') {
          return refusal(label(String(to)), 'outside the output directory');
        }
        return toolError(`cannot copy ${label(String(to))}`, error);
      }
    },
  };

  return [readTool, writeTool, copyTool];
}

/**
 * Heuristic for "this is not text": a NUL byte or an invalid UTF-8 sequence. Cheap and
 * decisive for the images and archives a Skill might touch; a UTF-8 text file has neither.
 */
function looksBinary(bytes: Uint8Array): boolean {
  const sample = bytes.subarray(0, 8192);
  for (const byte of sample) {
    if (byte === 0) return true;
  }
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(sample);
    return false;
  } catch {
    return true;
  }
}
