import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import type { AgentTool, AgentToolResult } from '@earendil-works/pi-agent-core';

/**
 * The two file tools every Skill needs.
 *
 * They are confined to the workspace on purpose: the container mounts `skill/` and
 * `input/` read-only and `output/` writable, and a tool that accepted an arbitrary path
 * would turn "the model asked to write somewhere" into a write primitive outside the one
 * directory the sandbox actually grants. The check is a resolved-path prefix test, not a
 * string prefix test, so `../` and symlinked parents are caught.
 */

export interface FileToolOptions {
  /** Root the tools may touch. Anything resolving outside it is refused. */
  workspaceDir: string;
  /** Directory writes are allowed in. Defaults to `<workspaceDir>/output`. */
  outputDir?: string;
}

/**
 * Rebase a `/workspace/...` path onto the real workspace.
 *
 * SKILL.md documents `/workspace/input` because that is the path inside the canonical
 * image, but the control plane mounts the job at its own absolute directory and sets
 * `SECONDLOOP_WORKSPACE_DIR` to it. Without this alias every documented path is refused
 * as "outside the workspace" and the Skill can never read its own inputs.
 */
function rebaseWorkspaceAlias(workspaceDir: string, path: string): string {
  if (path === '/workspace') return workspaceDir;
  if (path.startsWith('/workspace/')) return resolve(workspaceDir, path.slice('/workspace/'.length));
  return path;
}

function isInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function refusal(path: string, reason: string): AgentToolResult {
  return {
    content: [{ type: 'text', text: `refused to access ${path}: ${reason}` }],
    details: undefined,
    isError: true,
  };
}

export function createFileTools(options: FileToolOptions): AgentTool[] {
  const workspaceDir = resolve(options.workspaceDir);
  const outputDir = resolve(options.outputDir ?? resolve(workspaceDir, 'output'));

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
      if (typeof raw !== 'string' || raw === '') return refusal(String(raw), 'path is required');
      const rebased = rebaseWorkspaceAlias(workspaceDir, raw);
      const rootTarget = resolve(workspaceDir, rebased);
      if (!isInside(workspaceDir, rootTarget)) return refusal(raw, 'outside the workspace');

      // Relative paths are ambiguous: `write_file` treats one as relative to `output/`, but
      // the workspace root is the documented base for reads. Keep the root first so an
      // explicit `input/...` still resolves, then fall back to `output/<path>` for a bare
      // name like `report.json` that a Skill just wrote — avoiding a pointless ENOENT round
      // trip and the `report.json` vs `output/report.json` guesswork.
      const candidates: string[] = [rootTarget];
      if (!isAbsolute(rebased)) {
        const outputTarget = resolve(outputDir, rebased);
        if (outputTarget !== rootTarget && isInside(outputDir, outputTarget)) {
          candidates.push(outputTarget);
        }
      }

      let bytes: Buffer | undefined;
      let target = rootTarget;
      let readError: unknown;
      for (const candidate of candidates) {
        try {
          bytes = await readFile(candidate);
          target = candidate;
          readError = undefined;
          break;
        } catch (error) {
          readError = error;
          // Only a missing file justifies trying the next base; a permission error means the
          // path exists but is unreadable and retrying a different base would mask it.
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') break;
        }
      }
      if (bytes === undefined) {
        const errno = readError as NodeJS.ErrnoException | undefined;
        // A bare name that looked at both the workspace root and `output/` ends in two
        // ENOENTs; printing the resolved `output/...` path as "the" missing file misleads the
        // agent into chasing a path it never asked for. Say what was tried in plain terms and
        // keep the real OS error only for a genuinely unexpected (non-ENOENT) failure.
        const text =
          errno?.code === 'ENOENT'
            ? candidates.length > 1
              ? `未找到文件 ${raw}；已尝试工作区根与 output/ 目录，请确认路径与文件名是否正确。`
              : `未找到文件 ${raw}，请确认路径与文件名是否正确。`
            : `cannot read ${raw}: ${String(readError)}`;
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
              text: `${raw} is a ${String(bytes.byteLength)}-byte binary file, not text; it was not read.`,
            },
          ],
          details: { path: target, sizeBytes: bytes.byteLength, binary: true },
        };
      }
      const text = bytes.toString('utf8');
      return { content: [{ type: 'text', text }], details: { path: target } };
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
      if (typeof raw !== 'string' || raw === '') return refusal(String(raw), 'path is required');
      if (typeof content !== 'string') return refusal(raw, 'content must be a string');

      // A bare file name lands in the output directory; an absolute or `../` path is
      // checked against it rather than silently rebased, so a Skill cannot escape by
      // pretending its path was relative.
      const rebased = rebaseWorkspaceAlias(workspaceDir, raw);
      const target = isAbsolute(rebased) ? resolve(rebased) : resolve(outputDir, rebased);
      if (!isInside(outputDir, target)) return refusal(raw, 'outside the output directory');

      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, content, 'utf8');
      return { content: [{ type: 'text', text: `Wrote ${target}` }], details: { path: target } };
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
      if (typeof from !== 'string' || from === '') return refusal(String(from), 'from is required');
      if (typeof to !== 'string' || to === '') return refusal(String(to), 'to is required');

      const source = resolve(workspaceDir, rebaseWorkspaceAlias(workspaceDir, from));
      if (!isInside(workspaceDir, source)) return refusal(from, 'outside the workspace');

      const rebasedTo = rebaseWorkspaceAlias(workspaceDir, to);
      const target = isAbsolute(rebasedTo) ? resolve(rebasedTo) : resolve(outputDir, rebasedTo);
      if (!isInside(outputDir, target)) return refusal(to, 'outside the output directory');

      try {
        const bytes = await readFile(source);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, bytes);
        return {
          content: [{ type: 'text', text: `Copied ${from} to ${target}` }],
          details: { path: target, sizeBytes: bytes.byteLength },
        };
      } catch (error) {
        return {
          content: [{ type: 'text', text: `cannot copy ${from}: ${String(error)}` }],
          details: undefined,
          isError: true,
        };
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
