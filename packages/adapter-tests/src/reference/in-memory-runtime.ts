import type {
  AuthPort,
  CanvasStreamEvent,
  DurableRunnerPort,
  EventBusPort,
  LlmGatewayPort,
  SandboxPort,
  StoragePort,
} from '@secondloop/core';
import type { AuthPortFixture } from '../auth.suite.js';
import type { DurableRunnerPortFixture } from '../durable-runner.suite.js';
import { contentDigest, makeUsageReport } from '../fixtures.js';
import { cloneJson, uniqueId } from '../support.js';

// ------------------------------------------------------------------ event bus

export function createInMemoryEventBus(): EventBusPort {
  const log = new Map<string, CanvasStreamEvent[]>();
  const subscribers = new Map<string, Set<(event: CanvasStreamEvent) => void>>();

  return {
    async publish(runId, event): Promise<void> {
      const events = log.get(runId) ?? [];
      events.push(cloneJson(event));
      log.set(runId, events);

      const listeners = subscribers.get(runId);
      if (listeners === undefined) return;
      const delivered = cloneJson(event);
      // Fan out on a microtask, like a real broker would deliver.
      for (const listener of listeners) {
        queueMicrotask(() => {
          listener(delivered);
        });
      }
    },

    async replayAfterSeq(runId, afterSeq): Promise<CanvasStreamEvent[]> {
      const events = log.get(runId) ?? [];
      return events
        .filter((event) => event.seq > afterSeq)
        .sort((left, right) => left.seq - right.seq)
        .map((event) => cloneJson(event));
    },

    async subscribe(runId, onEvent): Promise<() => void> {
      const listeners = subscribers.get(runId) ?? new Set<(event: CanvasStreamEvent) => void>();
      listeners.add(onEvent);
      subscribers.set(runId, listeners);

      let active = true;
      return () => {
        if (!active) return;
        active = false;
        listeners.delete(onEvent);
      };
    },
  };
}

// --------------------------------------------------------------------- storage

function storageUriFor(key: string): string {
  return `sl://local/${key}`;
}

function objectUrl(key: string, ttl: number): string {
  return `http://127.0.0.1:9/adapter-tests/objects/${encodeURIComponent(key)}?expires=${ttl}&sig=${contentDigest(key)}`;
}

export function createInMemoryStorage(): StoragePort {
  const objects = new Map<string, { bytes: Uint8Array; contentType: string }>();

  return {
    async createUploadTarget({ key }) {
      return {
        uploadUrl: `http://127.0.0.1:9/adapter-tests/upload/${encodeURIComponent(key)}?sig=${contentDigest(key)}`,
        headers: { 'content-type': 'application/octet-stream' },
        storageUri: storageUriFor(key),
      };
    },

    async putObject(key, body, contentType): Promise<string> {
      const bytes =
        body instanceof ArrayBuffer ? new Uint8Array(body.slice(0)) : await readStream(body);
      objects.set(key, { bytes, contentType });
      return storageUriFor(key);
    },

    async getDownloadUrl(key, expiresInSec): Promise<string> {
      if (!objects.has(key)) {
        throw new Error(`object not found: ${key}`);
      }
      return objectUrl(key, expiresInSec ?? 900);
    },

    async deleteObject(key): Promise<void> {
      objects.delete(key);
    },

    async listObjects(prefix: string): Promise<{ key: string; size: number }[]> {
      const out: { key: string; size: number }[] = [];
      for (const [key, value] of objects) {
        if (key.startsWith(prefix)) out.push({ key, size: value.bytes.byteLength });
      }
      return out;
    },

    async deleteObjects({ keys, prefix }): Promise<number> {
      const targets = new Set<string>(keys ?? []);
      if (prefix !== undefined) {
        for (const key of objects.keys()) {
          if (key.startsWith(prefix)) targets.add(key);
        }
      }
      let deleted = 0;
      for (const key of targets) {
        if (objects.delete(key)) deleted += 1;
      }
      return deleted;
    },

    async readObject(key): Promise<Uint8Array> {
      const entry = objects.get(key);
      if (entry === undefined) throw new Error(`object not found: ${key}`);
      return new Uint8Array(entry.bytes);
    },
  };
}

async function readStream(stream: ReadableStream): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const chunk = value as Uint8Array;
    chunks.push(chunk);
    total += chunk.byteLength;
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

// --------------------------------------------------------------------- sandbox

export function createInMemorySandbox(): SandboxPort {
  const jobs = new Map<string, { steered: string[] }>();

  return {
    async dispatchSkillJob(params) {
      const jobId = uniqueId(`job-${params.nodeId}`);
      jobs.set(jobId, { steered: [] });
      return { jobId };
    },

    async steerRunningJob(jobId, instruction): Promise<void> {
      const job = jobs.get(jobId);
      if (job === undefined) throw new Error(`unknown job: ${jobId}`);
      job.steered.push(instruction);
    },

    async abortJob(jobId): Promise<void> {
      // Idempotent cleanup: aborting a job that already ended is a no-op.
      jobs.delete(jobId);
    },

    async killJob(jobId): Promise<void> {
      jobs.delete(jobId);
    },
  };
}

// -------------------------------------------------------------- durable runner

interface RunRecord {
  appliedSandboxResults: Set<string>;
  appliedHumanSignals: Set<string>;
  sandboxResultsByNode: Map<string, Set<string>>;
  humanSignalsByNode: Map<string, Set<string>>;
}

export function createInMemoryDurableRunner(): DurableRunnerPortFixture {
  const runs = new Map<string, RunRecord>();

  const runner: DurableRunnerPort = {
    async triggerRun(params): Promise<void> {
      if (runs.has(params.runId)) return;
      runs.set(params.runId, {
        appliedSandboxResults: new Set(),
        appliedHumanSignals: new Set(),
        sandboxResultsByNode: new Map(),
        humanSignalsByNode: new Map(),
      });
    },

    async sendHumanSignal(runId, nodeId, attempt, decision): Promise<void> {
      const run = runs.get(runId);
      if (run === undefined) throw new Error(`unknown run: ${runId}`);
      const key = `${attempt}::${decision.idempotencyKey}`;
      if (run.appliedHumanSignals.has(key)) return;
      run.appliedHumanSignals.add(key);
      const nodeKey = `${nodeId}::${attempt}`;
      const keys = run.humanSignalsByNode.get(nodeKey) ?? new Set<string>();
      keys.add(decision.idempotencyKey);
      run.humanSignalsByNode.set(nodeKey, keys);
    },

    async sendSandboxResult(params): Promise<void> {
      const run = runs.get(params.runId);
      if (run === undefined) throw new Error(`unknown run: ${params.runId}`);
      const key = `${params.attempt}::${params.idempotencyKey}`;
      if (run.appliedSandboxResults.has(key)) return;
      run.appliedSandboxResults.add(key);
      const nodeKey = `${params.nodeId}::${params.attempt}`;
      const keys = run.sandboxResultsByNode.get(nodeKey) ?? new Set<string>();
      keys.add(params.idempotencyKey);
      run.sandboxResultsByNode.set(nodeKey, keys);
    },
  };

  const probe = {
    async countRuns(runId: string): Promise<number> {
      return runs.has(runId) ? 1 : 0;
    },
    async countSandboxResultApplications(
      runId: string,
      nodeId: string,
      attempt: number,
    ): Promise<number> {
      return runs.get(runId)?.sandboxResultsByNode.get(`${nodeId}::${attempt}`)?.size ?? 0;
    },
    async countHumanSignals(runId: string, nodeId: string, attempt: number): Promise<number> {
      return runs.get(runId)?.humanSignalsByNode.get(`${nodeId}::${attempt}`)?.size ?? 0;
    },
  };

  return { runner, probe };
}

// ---------------------------------------------------------------- llm gateway

const CANNED_REPLY = 'Adapter contract: the fast node streamed this reply.';

export function createFakeLlmGateway(): LlmGatewayPort {
  return {
    async invokeFastNode({ onDelta }) {
      const words = CANNED_REPLY.split(' ');
      const pieces: string[] = [];
      for (let index = 0; index < words.length; index += 1) {
        const piece = index === 0 ? (words[index] ?? '') : ` ${words[index] ?? ''}`;
        pieces.push(piece);
        await onDelta(piece);
      }
      return { outputText: pieces.join(''), usage: makeUsageReport({ sandboxSeconds: 0 }) };
    },

    async issueSandboxProxyToken({ runId, nodeId, attempt, actorId }) {
      // A job-scoped handle: no upstream credential material is embedded.
      const digest = contentDigest(`${actorId}:${runId}:${nodeId}:${attempt}`);
      return `slpx_${digest}`;
    },
  };
}

// ----------------------------------------------------------------------- auth

export function createInMemoryAuth(): AuthPortFixture {
  const tokens = new Map<string, { actorId: string; workspaceId: string; role: string }>();
  const runOwners = new Map<string, string>();
  const foreignActor = 'actor-adapter-tests-other';

  function ensureActor(actorId: string): string {
    for (const [token, identity] of tokens) {
      if (identity.actorId === actorId) return token;
    }
    const token = `token-${actorId}`;
    tokens.set(token, {
      actorId,
      workspaceId: `workspace-${actorId}`,
      role: 'owner',
    });
    return token;
  }

  function ownRun(owner: string): string {
    const runId = uniqueId('run');
    runOwners.set(runId, owner);
    return runId;
  }

  const auth: AuthPort = {
    async verifyRequest(req) {
      const header = req.headers.get('authorization');
      if (header === null) return null;
      const match = /^Bearer (.+)$/u.exec(header.trim());
      const token = match?.[1];
      if (token === undefined) return null;
      return tokens.get(token) ?? null;
    },

    async assertRunAccess(actorId, runId): Promise<void> {
      const owner = runOwners.get(runId);
      if (owner === undefined) throw new Error(`forbidden: unknown run ${runId}`);
      if (owner !== actorId) {
        throw new Error(`forbidden: actor ${actorId} cannot access run ${runId}`);
      }
    },
  };

  return {
    auth,
    async authenticatedRequest(actorId) {
      const token = ensureActor(actorId);
      return new Request('http://127.0.0.1/adapter-tests/runs', {
        method: 'GET',
        headers: { authorization: `Bearer ${token}` },
      });
    },
    accessibleRunId(actorId) {
      ensureActor(actorId);
      return ownRun(actorId);
    },
    forbiddenRunId(actorId) {
      ensureActor(actorId);
      return ownRun(foreignActor);
    },
    otherActorId: foreignActor,
  };
}
