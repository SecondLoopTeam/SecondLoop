import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DockerEngine } from '../src/docker.js';
import { createSelfhostSandbox, type SelfhostSandbox } from '../src/sandbox.js';

/**
 * The workspace layout a skill is handed.
 *
 * `dispatchSkillJob` writes a fixed set of files before it ever starts a container, and the
 * harness reads them unconditionally. A missing one is not a recoverable condition — the
 * job exits immediately with ENOENT — so the layout is worth pinning here with a fake Docker
 * rather than only in the container-backed contract suite.
 *
 * This started as a real bug: `input/blackboard.json` was written on the draft-variant path
 * but not on the path that materialises a skill from `skills/<id>`, so no published skill
 * could run, while every hand-made draft variant worked.
 */

/** A Docker stand-in that records what was asked and never actually runs a container. */
function fakeDocker(): DockerEngine & { created: string[] } {
  const created: string[] = [];
  return {
    created,
    async createContainer(name: string) {
      created.push(name);
      return `fake-${String(created.length)}`;
    },
    async startContainer() {},
    async killContainer() {},
    async removeContainer() {},
    async inspectContainer() {
      return null;
    },
  } as unknown as DockerEngine & { created: string[] };
}

describe('dispatchSkillJob workspace layout', () => {
  let workdirRoot: string;
  let skillsRoot: string;
  let sandbox: SelfhostSandbox;

  beforeEach(async () => {
    workdirRoot = await mkdtemp(join(tmpdir(), 'sl-workdirs-'));
    skillsRoot = join(workdirRoot, 'skills');
  });

  afterEach(async () => {
    await sandbox?.cleanup();
    await rm(workdirRoot, { recursive: true, force: true });
  });

  it('writes blackboard.json and index.json for a skill materialised from disk', async () => {
    // Minimal on-disk skill so `materializeSkill` copies something instead of writing the
    // "missing-skill" stub.
    const skillDir = join(skillsRoot, 'demo-skill');
    await (await import('node:fs/promises')).mkdir(skillDir, { recursive: true });
    await (await import('node:fs/promises')).writeFile(
      join(skillDir, 'SKILL.md'),
      '---\nname: demo-skill\ndescription: demo\n---\n\n# Role\n\nDo the thing.\n',
      'utf8',
    );

    const docker = fakeDocker();
    sandbox = createSelfhostSandbox({
      docker,
      workdirRoot,
      image: 'secondloop-sandbox:test',
      limits: { memoryMb: 256, cpus: 1, pidsLimit: 64 },
      publicBaseUrl: 'http://control.test',
      modelRef: 'test-model',
      skillsRoot,
    });

    await sandbox.dispatchSkillJob({
      runId: 'run-1',
      nodeId: 'node-1',
      attempt: 1,
      skillUri: 'skill://demo-skill',
      upstream: [],
      blackboardSnapshot: {
        version: 1,
        contentHash: 'hash',
        entries: { tone: 'warm' },
        assetUris: {},
      },
      budget: { maxSteps: 5, maxTokens: 100, timeoutSec: 60 },
      llmProxyToken: 'token',
      callbackUrl: 'http://control.test/api/internal/sandbox-callback',
      callbackSecret: 'secret',
      lifecycleMode: 'ephemeral',
    });

    const workspaceDir = join(workdirRoot, docker.created[0]?.replace('secondloop-job-', '') ?? '');

    // The harness reads this unconditionally, so its absence fails every published skill.
    const blackboard = await readFile(join(workspaceDir, 'input', 'blackboard.json'), 'utf8');
    expect(JSON.parse(blackboard)).toEqual({
      version: 1,
      contentHash: 'hash',
      entries: { tone: 'warm' },
      assetUris: {},
    });

    const index = await readFile(join(workspaceDir, 'input', 'index.json'), 'utf8');
    expect(JSON.parse(index)).toEqual({});

    // The skill body itself has to land where the harness looks for it.
    const skill = await readFile(join(workspaceDir, 'skill', 'SKILL.md'), 'utf8');
    expect(skill).toContain('demo-skill');
  });
});
