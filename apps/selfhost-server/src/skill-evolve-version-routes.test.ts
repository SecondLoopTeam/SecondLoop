import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import { drizzle } from 'drizzle-orm/postgres-js';
import type { PgDatabase } from 'drizzle-orm/pg-core';
import postgres from 'postgres';
import type {
  AcceptSkillEvolutionProposalResponse,
  ArtifactNode,
  BipartiteEdge,
  GetSkillEvolutionStateResponse,
  GraphIR,
  PortSpec,
  RestoreSkillEvolutionResponse,
  SkillVariantPackage,
  StepNode,
} from '@secondloop/core';
import { computeSkillVersionId, skillVariantHash } from '@secondloop/core';
import { createWorkbenchStore } from '@secondloop/db';
import {
  skillEvolutionProposals,
  skillVersionEvents,
  skillVersionPointers,
  skillVersionSamples,
  skillVersionTrials,
  skillVersions,
} from '@secondloop/db/schema';
import { eq } from 'drizzle-orm';
import type { Dependencies } from './deps.js';
import { registerSkillEvolutionRoutes } from './workbench-routes.js';
import { registerVersionCandidate } from './skill-version-state.js';
import { autoRollback } from './skill-degradation-monitor.js';

const testDatabaseUrl = (): string =>
  process.env.SECONDLOOP_TEST_DATABASE_URL ??
  'postgres://secondloop:secondloop@127.0.0.1:55432/secondloop';

const DDL = [
  `CREATE TABLE "workbench_drafts" (
    "workspace_id" text NOT NULL, "graph_id" text NOT NULL, "graph" jsonb NOT NULL,
    "blackboard" jsonb NOT NULL, "positions" jsonb DEFAULT '{}'::jsonb NOT NULL,
    "revision" integer DEFAULT 1 NOT NULL, "undo_seq" integer DEFAULT 0 NOT NULL,
    "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT "workbench_drafts_pk" PRIMARY KEY("workspace_id","graph_id")
  )`,
  `CREATE TABLE "workbench_undo" (
    "workspace_id" text NOT NULL, "graph_id" text NOT NULL, "seq" integer NOT NULL,
    "graph" jsonb NOT NULL, "blackboard" jsonb NOT NULL,
    "positions" jsonb DEFAULT '{}'::jsonb NOT NULL, "revision" integer NOT NULL,
    "label" text NOT NULL, "created_at" timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT "workbench_undo_pk" PRIMARY KEY("workspace_id","graph_id","seq")
  )`,
  `CREATE TABLE "skill_evolution_proposals" (
    "id" text PRIMARY KEY NOT NULL, "workspace_id" text NOT NULL, "graph_id" text NOT NULL,
    "node_id" text NOT NULL, "base_revision" integer NOT NULL, "pre_change_revision" integer NOT NULL,
    "previous_variant" jsonb NOT NULL, "proposed_variant" jsonb NOT NULL, "summary" text NOT NULL,
    "insight_fingerprint" text, "acknowledged_at" timestamp with time zone,
    "definition_fingerprint" text, "base_variant" jsonb, "source_attempt_id" text,
    "status" text DEFAULT 'pending' NOT NULL, "origin" text DEFAULT 'auto_evolution' NOT NULL, "expired_reason" text, "created_at" timestamp with time zone DEFAULT now() NOT NULL
  )`,
  `CREATE TABLE "skill_evolution_claims" (
    "run_id" text NOT NULL, "node_id" text NOT NULL, "holder" text,
    "acquired_at" timestamp with time zone, "expires_at" timestamp with time zone,
    CONSTRAINT "skill_evolution_claims_pk" PRIMARY KEY("run_id","node_id")
  )`,
  `CREATE TABLE "skill_evolution_attempts" (
    "id" text PRIMARY KEY NOT NULL, "workspace_id" text NOT NULL, "graph_id" text NOT NULL,
    "node_id" text NOT NULL, "run_id" text NOT NULL, "attempt" integer NOT NULL,
    "item_key" text DEFAULT '' NOT NULL, "status" text NOT NULL, "reason_code" text,
    "reason_message" text, "gate_status" text, "gate_summary" jsonb,
    "insight_fingerprint" text, "rounds" integer, "duration_ms" integer,
    "acknowledged_at" timestamp with time zone,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL,
    "finished_at" timestamp with time zone
  )`,
  `CREATE TABLE "skill_versions" (
    "id" text PRIMARY KEY NOT NULL, "workspace_id" text NOT NULL, "graph_id" text NOT NULL,
    "node_id" text NOT NULL, "content_hash" text NOT NULL, "parent_version_id" text,
    "status" text DEFAULT 'candidate' NOT NULL, "origin" text DEFAULT 'auto_evolution' NOT NULL, "skill_id" text, "base_skill_version" text,
    "variant" jsonb, "summary" text, "source_proposal_id" text,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL,
    "activated_at" timestamp with time zone, "retired_at" timestamp with time zone
  )`,
  `CREATE UNIQUE INDEX "skill_versions_content_idx" ON "skill_versions" ("graph_id","node_id","content_hash")`,
  `CREATE TABLE "skill_version_pointers" (
    "workspace_id" text NOT NULL, "graph_id" text NOT NULL, "node_id" text NOT NULL,
    "active_version_id" text, "epoch" integer DEFAULT 0 NOT NULL,
    "evolution_frozen_at" timestamp with time zone,
    "evolution_frozen_until" timestamp with time zone, "evolution_frozen_reason" text,
    "rolled_back_to_version_id" text,
    "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT "skill_version_pointers_pk" PRIMARY KEY("workspace_id","graph_id","node_id")
  )`,
  `CREATE TABLE "skill_version_samples" (
    "id" text PRIMARY KEY NOT NULL, "workspace_id" text NOT NULL, "graph_id" text NOT NULL,
    "node_id" text NOT NULL, "content_hash" text, "version_id" text, "run_id" text NOT NULL,
    "item_key" text DEFAULT '' NOT NULL, "attempt" integer NOT NULL,
    "skill_id" text NOT NULL, "skill_version" text NOT NULL, "outcome" text NOT NULL,
    "failure_category" text, "duration_ms" integer, "prompt_tokens" integer,
    "completion_tokens" integer, "sandbox_seconds" double precision,
    "model_calls" integer, "step_count" integer, "retries" integer, "signals" jsonb,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL
  )`,
  `CREATE UNIQUE INDEX "skill_version_samples_attempt_idx" ON "skill_version_samples" ("run_id","node_id","item_key","attempt")`,
  `CREATE TABLE "skill_version_trials" (
    "id" text PRIMARY KEY NOT NULL, "workspace_id" text NOT NULL, "graph_id" text NOT NULL,
    "node_id" text NOT NULL, "candidate_version_id" text NOT NULL, "baseline_version_id" text,
    "source_run_id" text, "mode" text NOT NULL, "status" text NOT NULL,
    "target_samples" integer NOT NULL, "completed_samples" integer DEFAULT 0 NOT NULL,
    "run_ids" jsonb DEFAULT '[]'::jsonb NOT NULL, "budget" jsonb, "safety" jsonb,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL,
    "started_at" timestamp with time zone, "finished_at" timestamp with time zone
  )`,
  `CREATE TABLE "skill_version_events" (
    "id" text PRIMARY KEY NOT NULL, "workspace_id" text NOT NULL, "graph_id" text NOT NULL,
    "node_id" text NOT NULL, "version_id" text, "baseline_version_id" text,
    "kind" text NOT NULL, "actor" text, "detail" jsonb,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL
  )`,
  `CREATE TABLE "runs" (
    "id" text PRIMARY KEY NOT NULL, "workspace_id" text NOT NULL, "graph_id" text NOT NULL,
    "graph_version" integer NOT NULL, "graph_snapshot" jsonb NOT NULL,
    "blackboard_snapshot" jsonb NOT NULL, "start_node_ids" jsonb, "base_run_id" text,
    "trial_scope" jsonb, "retry_item_keys" jsonb, "frozen_lists" jsonb,
    "model_snapshot" jsonb, "mcp_snapshot" jsonb, "status" text NOT NULL,
    "favorite" boolean DEFAULT false NOT NULL, "locked_at" timestamp with time zone,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT now() NOT NULL
  )`,
  `CREATE TABLE "artifacts" (
    "id" text PRIMARY KEY NOT NULL, "workspace_id" text NOT NULL, "run_id" text NOT NULL,
    "node_id" text NOT NULL, "attempt" integer NOT NULL, "input_hash" text NOT NULL,
    "type" text NOT NULL, "summary" text NOT NULL, "storage_uri" text NOT NULL,
    "size_bytes" bigint DEFAULT 0 NOT NULL, "manifest_uri" text, "preview_meta" jsonb,
    "origin" text DEFAULT 'run' NOT NULL, "item_key" text DEFAULT '' NOT NULL,
    "items" jsonb, "partial" boolean DEFAULT false NOT NULL,
    "invalidated" boolean DEFAULT false NOT NULL,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL
  )`,
  `CREATE TABLE "frozen_lists" (
    "id" text PRIMARY KEY NOT NULL, "workspace_id" text NOT NULL, "source_run_id" text NOT NULL,
    "source_node_id" text NOT NULL, "artifact" jsonb NOT NULL,
    "item_count" integer DEFAULT 0 NOT NULL,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL
  )`,
  `CREATE TABLE "run_items" (
    "run_id" text NOT NULL, "node_id" text NOT NULL, "item_key" text NOT NULL,
    "lineage_id" text, "attempt" integer DEFAULT 0 NOT NULL, "state" text NOT NULL,
    "variant_hash" text, "input_hash" text, "error" text,
    "created_at" timestamp with time zone DEFAULT now() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT "run_items_pk" PRIMARY KEY("run_id","node_id","item_key","attempt")
  )`,
  `CREATE TABLE "run_node_auto_release" (
    "run_id" text NOT NULL, "node_id" text NOT NULL,
    "enabled" boolean DEFAULT false NOT NULL,
    "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT "run_node_auto_release_pk" PRIMARY KEY("run_id","node_id")
  )`,
];

async function withDb<T>(run: (db: PgDatabase<any>) => Promise<T>): Promise<T> {
  const schema = `db_test_${randomUUID().replaceAll('-', '')}`;
  const client = postgres(testDatabaseUrl(), { max: 1 });
  try {
    await client.unsafe(`CREATE SCHEMA "${schema}"`);
    await client.unsafe(`SET search_path TO "${schema}"`);
    for (const statement of DDL) await client.unsafe(statement);
    return await run(drizzle(client) as unknown as PgDatabase<any>);
  } finally {
    await client.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await client.end({ timeout: 5 });
  }
}

const PORT = (slot: string): PortSpec => ({
  slot,
  label: slot,
  required: true,
  dataType: { media: 'markdown', cardinality: 'single' },
});

function pkg(tag: string, allowedTools: string[] = ['read_file']): SkillVariantPackage {
  const markdown = [
    '---',
    'name: writer',
    'description: Writes a note',
    'allowedTools:',
    ...allowedTools.map((tool) => `  - ${tool}`),
    '---',
    '',
    `# Writer ${tag}`,
    '',
    `Body ${tag}.`,
  ].join('\n');
  return { skillMarkdown: markdown, scripts: { 'collect.mjs': `console.log('${tag}');` } };
}

function variantOverride(nodeId: string, variant: SkillVariantPackage) {
  return {
    baseSkillId: 'writer',
    baseSkillVersion: '1.0.0',
    variantId: `${nodeId}-variant`,
    skillMarkdown: variant.skillMarkdown,
    scripts: { ...variant.scripts },
    inputs: [PORT('topic')],
    outputs: [PORT('result')],
  };
}

function graphWith(nodeId: string, variant: SkillVariantPackage): GraphIR {
  const step: StepNode = {
    id: nodeId,
    nodeType: 'step',
    label: 'Write',
    kind: 'skill',
    executionTier: 'agentic',
    skillRef: {
      skillId: 'writer',
      skillVersion: '1.0.0',
      variant: variantOverride(nodeId, variant),
    },
    inputs: [PORT('topic')],
    outputs: [PORT('result')],
    config: {},
    budget: { maxTokens: 2048 },
  };
  const artifact = (id: string, label: string): ArtifactNode => ({
    id,
    nodeType: 'artifact',
    label,
    dataType: { media: 'markdown', cardinality: 'single' },
  });
  const edges: BipartiteEdge[] = [
    { id: 'e-in', source: 'a-in', target: nodeId, direction: 'artifact_to_step', slot: 'topic', kind: 'data' },
    { id: 'e-out', source: nodeId, target: 'a-out', direction: 'step_to_artifact', slot: 'result', kind: 'data' },
  ];
  return {
    graphId: 'g-1',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [artifact('a-in', 'Input'), step, artifact('a-out', 'Output')],
    edges,
  };
}

const WORKSPACE = 'ws-1';
const GRAPH = 'g-1';
const NODE = 's-1';
const BLACKBOARD = { version: 1, contentHash: 'h', entries: {}, assetUris: {} } as const;

function request(method: string, path: string, body?: unknown, authenticated = true): Request {
  const headers: Record<string, string> = {};
  if (authenticated) headers.authorization = 'Bearer test';
  if (body !== undefined) headers['content-type'] = 'application/json';
  return new Request(`http://127.0.0.1${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

interface Harness {
  app: Hono;
  deps: Dependencies;
  workbench: ReturnType<typeof createWorkbenchStore>;
  db: PgDatabase<any>;
  triggerRun: ReturnType<typeof vi.fn>;
}

async function withHarness(
  baseVariant: SkillVariantPackage,
  run: (h: Harness) => Promise<void>,
): Promise<void> {
  await withDb(async (db) => {
    const workbench = createWorkbenchStore(db);
    const triggerRun = vi.fn(async () => undefined);
    const deps = {
      config: { workspaceId: WORKSPACE, skillsRoot: '/tmp/sl-110-routes-skills' },
      db,
      workbench,
      auth: {
        verifyRequest: async (req: Request) =>
          req.headers.get('authorization') === 'Bearer test'
            ? { actorId: 'operator', workspaceId: WORKSPACE, role: 'operator' }
            : null,
      },
      workflows: { latest: async () => ({ graphId: GRAPH }) },
      durableRunner: { runner: { triggerRun } },
      inngest: { send: vi.fn(async () => undefined) },
    } as unknown as Dependencies;
    await workbench.save({
      workspaceId: WORKSPACE,
      graphId: GRAPH,
      graph: graphWith(NODE, baseVariant),
      blackboard: BLACKBOARD,
      positions: {},
      pushUndo: false,
    });
    const app = new Hono();
    registerSkillEvolutionRoutes(app, deps);
    await run({ app, deps, workbench, db, triggerRun });
  });
}

async function register(
  h: Harness,
  variant: SkillVariantPackage,
): Promise<{ id: string; contentHash: string }> {
  const draft = await h.workbench.load(WORKSPACE, GRAPH);
  const node = draft?.graph.nodes.find((entry) => entry.id === NODE) as StepNode;
  const registered = await registerVersionCandidate(h.deps, {
    workspaceId: WORKSPACE,
    graphId: GRAPH,
    nodeId: NODE,
    variant,
    node,
  });
  return { id: registered.version.id, contentHash: registered.version.contentHash };
}

async function seedPendingProposal(
  h: Harness,
  previous: SkillVariantPackage,
  proposed: SkillVariantPackage,
): Promise<string> {
  const id = `sep-${randomUUID()}`;
  await h.db.insert(skillEvolutionProposals).values({
    id,
    workspaceId: WORKSPACE,
    graphId: GRAPH,
    nodeId: NODE,
    baseRevision: 1,
    preChangeRevision: 1,
    previousVariant: previous,
    proposedVariant: proposed,
    summary: '候选更新',
    status: 'pending',
  });
  return id;
}

describe('Issue #110 A3: version / trial routes', () => {
  it('requires identity on the new version routes', async () => {
    await withHarness(pkg('base'), async ({ app }) => {
      const res = await app.request(
        request('GET', `/workbench/evolution/versions?graphId=${GRAPH}&nodeId=${NODE}`, undefined, false),
      );
      expect(res.status).toBe(401);
      const promote = await app.request(
        request('POST', '/workbench/evolution/versions/skv_x/promote', { graphId: GRAPH, nodeId: NODE }, false),
      );
      expect(promote.status).toBe(401);
    });
  });

  it('GET /versions returns versions with stats and 400s missing graph/node', async () => {
    await withHarness(pkg('base'), async (h) => {
      const missing = await h.app.request(request('GET', '/workbench/evolution/versions'));
      expect(missing.status).toBe(400);
      const base = pkg('base');
      const v1 = await register(h, base);
      await h.db.insert(skillVersionSamples).values({
        id: 'svs-route-1',
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        versionId: v1.id,
        runId: 'run-1',
        attempt: 1,
        skillId: 'writer',
        skillVersion: '1.0.0',
        outcome: 'succeeded',
        durationMs: 500,
        modelCalls: 1,
        createdAt: new Date(),
      });
      const res = await h.app.request(
        request('GET', `/workbench/evolution/versions?graphId=${GRAPH}&nodeId=${NODE}`),
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        versions: Array<{ id: string; status: string; stats: { sampleCount: number } }>;
      };
      expect(body.versions).toHaveLength(1);
      expect(body.versions[0]).toMatchObject({
        id: v1.id,
        status: 'candidate',
        stats: { sampleCount: 1 },
      });
    });
  });

  it('POST /versions/:id/promote does CAS promotion, idempotent replay, 409 epoch mismatch and 400 invalid transition', async () => {
    await withHarness(pkg('base'), async (h) => {
      const v2 = pkg('v2');
      const candidate = await register(h, v2);

      const missingBody = await h.app.request(
        request('POST', `/workbench/evolution/versions/${candidate.id}/promote`, {}),
      );
      expect(missingBody.status).toBe(400);

      const notFound = await h.app.request(
        request('POST', '/workbench/evolution/versions/skv_missing/promote', {
          graphId: GRAPH,
          nodeId: NODE,
        }),
      );
      expect(notFound.status).toBe(404);

      const promoted = await h.app.request(
        request('POST', `/workbench/evolution/versions/${candidate.id}/promote`, {
          graphId: GRAPH,
          nodeId: NODE,
        }),
      );
      expect(promoted.status).toBe(200);
      const body = (await promoted.json()) as {
        changed: boolean;
        version: { id: string; status: string };
        revision: number;
        epoch: number;
      };
      expect(body.changed).toBe(true);
      expect(body.version).toMatchObject({ id: candidate.id, status: 'active' });
      expect(body.revision).toBe(2);
      expect(body.epoch).toBe(1);

      const replay = await h.app.request(
        request('POST', `/workbench/evolution/versions/${candidate.id}/promote`, {
          graphId: GRAPH,
          nodeId: NODE,
        }),
      );
      expect(replay.status).toBe(200);
      expect(((await replay.json()) as { changed: boolean }).changed).toBe(false);

      const v3 = pkg('v3');
      const candidate3 = await register(h, v3);
      const mismatch = await h.app.request(
        request('POST', `/workbench/evolution/versions/${candidate3.id}/promote`, {
          graphId: GRAPH,
          nodeId: NODE,
          epoch: 99,
        }),
      );
      expect(mismatch.status).toBe(409);
      const mismatchBody = (await mismatch.json()) as { error: string; epoch: number };
      expect(mismatchBody.error).toBe('version_conflict');
      expect(mismatchBody.epoch).toBe(1);

      const retireCandidate = await register(h, pkg('v4'));
      const retired = await h.app.request(
        request('POST', `/workbench/evolution/versions/${retireCandidate.id}/retire`, {
          graphId: GRAPH,
          nodeId: NODE,
        }),
      );
      expect(retired.status).toBe(200);
      const invalidPromote = await h.app.request(
        request('POST', `/workbench/evolution/versions/${retireCandidate.id}/promote`, {
          graphId: GRAPH,
          nodeId: NODE,
        }),
      );
      expect(invalidPromote.status).toBe(400);
      expect(await invalidPromote.json()).toMatchObject({ error: 'invalid_version_transition' });
    });
  });

  it('POST /versions/:id/retire enforces active_fallback_required and supports fallback / restoreBase', async () => {
    await withHarness(pkg('base'), async (h) => {
      const base = pkg('base');
      const v2 = pkg('v2');
      const fallback = await register(h, base);
      await h.app.request(
        request('POST', `/workbench/evolution/versions/${fallback.id}/retire`, {
          graphId: GRAPH,
          nodeId: NODE,
        }),
      );
      const active = await register(h, v2);
      await h.app.request(
        request('POST', `/workbench/evolution/versions/${active.id}/promote`, {
          graphId: GRAPH,
          nodeId: NODE,
        }),
      );

      const noFallback = await h.app.request(
        request('POST', `/workbench/evolution/versions/${active.id}/retire`, {
          graphId: GRAPH,
          nodeId: NODE,
        }),
      );
      expect(noFallback.status).toBe(400);
      expect(await noFallback.json()).toMatchObject({ error: 'active_fallback_required' });

      const withFallback = await h.app.request(
        request('POST', `/workbench/evolution/versions/${active.id}/retire`, {
          graphId: GRAPH,
          nodeId: NODE,
          fallbackVersionId: fallback.id,
          reason: '降级回退',
        }),
      );
      expect(withFallback.status).toBe(200);
      const body = (await withFallback.json()) as {
        changed: boolean;
        version: { id: string; status: string };
        toVersionId: string;
      };
      expect(body.changed).toBe(true);
      expect(body.version).toMatchObject({ id: active.id, status: 'retired' });
      expect(body.toVersionId).toBe(fallback.id);
      const pointer = (await h.db.select().from(skillVersionPointers))[0]!;
      expect(pointer.activeVersionId).toBe(fallback.id);

      // Restore-base clears the active pointer and drops the variant from the draft.
      const v3 = pkg('v3');
      const active3 = await register(h, v3);
      const promote3 = await h.app.request(
        request('POST', `/workbench/evolution/versions/${active3.id}/promote`, {
          graphId: GRAPH,
          nodeId: NODE,
        }),
      );
      expect(promote3.status).toBe(200);
      const restoreBase = await h.app.request(
        request('POST', `/workbench/evolution/versions/${active3.id}/retire`, {
          graphId: GRAPH,
          nodeId: NODE,
          restoreBase: true,
        }),
      );
      expect(restoreBase.status).toBe(200);
      const pointerAfter = (await h.db.select().from(skillVersionPointers))[0]!;
      expect(pointerAfter.activeVersionId).toBeNull();
      const draft = await h.workbench.load(WORKSPACE, GRAPH);
      const step = draft?.graph.nodes.find((node) => node.id === NODE) as StepNode;
      expect(step.skillRef?.variant).toBeUndefined();
    });
  });

  it('POST /versions/rollback-to rolls back to stable versions, 400s unverified candidates and replays changed:false', async () => {
    await withHarness(pkg('base'), async (h) => {
      const base = pkg('base');
      const v2 = pkg('v2');
      const v1 = await register(h, base);
      const promote1 = await h.app.request(
        request('POST', `/workbench/evolution/versions/${v1.id}/promote`, {
          graphId: GRAPH,
          nodeId: NODE,
        }),
      );
      expect(promote1.status).toBe(200);
      const v2Version = await register(h, v2);
      const promote2 = await h.app.request(
        request('POST', `/workbench/evolution/versions/${v2Version.id}/promote`, {
          graphId: GRAPH,
          nodeId: NODE,
        }),
      );
      expect(promote2.status).toBe(200);
      const v3 = await register(h, pkg('v3'));

      const invalid = await h.app.request(
        request('POST', '/workbench/evolution/versions/rollback-to', {
          graphId: GRAPH,
          nodeId: NODE,
          targetVersionId: v3.id,
        }),
      );
      expect(invalid.status).toBe(400);
      expect(await invalid.json()).toMatchObject({ error: 'invalid_rollback_target' });

      const missing = await h.app.request(
        request('POST', '/workbench/evolution/versions/rollback-to', {
          graphId: GRAPH,
          nodeId: NODE,
          targetVersionId: 'skv_missing',
        }),
      );
      expect(missing.status).toBe(404);

      const rolled = await h.app.request(
        request('POST', '/workbench/evolution/versions/rollback-to', {
          graphId: GRAPH,
          nodeId: NODE,
          targetVersionId: v1.id,
          reason: '手动回滚',
        }),
      );
      expect(rolled.status).toBe(200);
      const body = (await rolled.json()) as {
        changed: boolean;
        version: { id: string; status: string };
        fromVersionId: string;
        toVersionId: string;
        revision: number;
      };
      expect(body.changed).toBe(true);
      expect(body.version).toMatchObject({ id: v1.id, status: 'active' });
      expect(body.fromVersionId).toBe(v2Version.id);
      expect(body.toVersionId).toBe(v1.id);
      expect(body.revision).toBe(4);
      const draft = await h.workbench.load(WORKSPACE, GRAPH);
      const step = draft?.graph.nodes.find((node) => node.id === NODE) as StepNode;
      expect(step.skillRef?.variant?.skillMarkdown ?? '').toBe(base.skillMarkdown);
      const action = (await h.db.select().from(skillVersions).where(eq(skillVersions.id, v2Version.id)))[0]!;
      expect(action.status).toBe('rolled_back');
      const events = await h.db.select().from(skillVersionEvents);
      expect(
        events.some(
          (event) =>
            event.kind === 'rolled_back' &&
            event.actor === 'manual' &&
            event.versionId === v2Version.id &&
            event.baselineVersionId === v1.id,
        ),
      ).toBe(true);

      const versionsRes = await h.app.request(
        request('GET', `/workbench/evolution/versions?graphId=${GRAPH}&nodeId=${NODE}`),
      );
      expect(versionsRes.status).toBe(200);
      const versionsBody = (await versionsRes.json()) as {
        versions: Array<{
          id: string;
          rollbackActor: 'auto' | 'manual' | null;
          versionNumber?: number;
        }>;
        totalVersions?: number;
        events?: Array<{
          kind: string;
          targetVersionId?: string;
          targetVersionNumber?: number;
          sourceVersionId?: string;
          sourceVersionNumber?: number;
          actor?: string;
          reason?: string;
          createdAt?: string;
        }>;
      };
      expect(versionsBody.versions.find((entry) => entry.id === v2Version.id)?.rollbackActor).toBe(
        'manual',
      );
      // Issue #152: the response carries the node's true total, per-row immutable ordinals and
      // the lightweight restore timeline.
      expect(versionsBody.totalVersions).toBe(3);
      expect(versionsBody.versions.find((entry) => entry.id === v1.id)?.versionNumber).toBe(1);
      expect(versionsBody.versions.find((entry) => entry.id === v2Version.id)?.versionNumber).toBe(2);
      const rolledBackEvent = versionsBody.events?.find((event) => event.kind === 'rolled_back');
      expect(rolledBackEvent).toBeDefined();
      expect(rolledBackEvent?.targetVersionId).toBe(v1.id);
      expect(rolledBackEvent?.targetVersionNumber).toBe(1);
      expect(rolledBackEvent?.sourceVersionId).toBe(v2Version.id);
      expect(rolledBackEvent?.sourceVersionNumber).toBe(2);
      expect(rolledBackEvent?.actor).toBe('manual');
      expect(typeof rolledBackEvent?.createdAt).toBe('string');

      const staleEpoch = await h.app.request(
        request('POST', '/workbench/evolution/versions/rollback-to', {
          graphId: GRAPH,
          nodeId: NODE,
          targetVersionId: v1.id,
          expectedEpoch: 99,
        }),
      );
      expect(staleEpoch.status).toBe(409);
      expect(await staleEpoch.json()).toMatchObject({ error: 'version_conflict', epoch: 3 });

      const replay = await h.app.request(
        request('POST', '/workbench/evolution/versions/rollback-to', {
          graphId: GRAPH,
          nodeId: NODE,
          targetVersionId: v1.id,
        }),
      );
      expect(replay.status).toBe(200);
      expect(((await replay.json()) as { changed: boolean }).changed).toBe(false);
    });
  });

  it('POST /trials rejects ineligible candidates with 400 trial_ineligible and zero triggerRun calls', async () => {
    await withHarness(pkg('base'), async (h) => {
      const unsafe = pkg('unsafe', ['browser_goto']);
      const unsafeVersion = await register(h, unsafe);
      const res = await h.app.request(
        request('POST', '/workbench/evolution/trials', {
          graphId: GRAPH,
          nodeId: NODE,
          candidateVersionId: unsafeVersion.id,
          mode: 'shadow',
          sourceRunId: 'run-any',
          itemKey: 'item-1',
        }),
      );
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string; reasons: string[] };
      expect(body.error).toBe('trial_ineligible');
      expect(body.reasons.join('\n')).toContain('browser_goto');
      expect(h.triggerRun).not.toHaveBeenCalled();
      expect(await h.db.select().from(skillVersionTrials)).toHaveLength(0);

      const badMode = await h.app.request(
        request('POST', '/workbench/evolution/trials', {
          graphId: GRAPH,
          nodeId: NODE,
          candidateVersionId: unsafeVersion.id,
          mode: 'canary',
        }),
      );
      expect(badMode.status).toBe(400);
    });
  });

  it('POST /trials starts nextN, GET /trials reconciles and GET /trials/:id returns one trial or 404', async () => {
    await withHarness(pkg('base'), async (h) => {
      const candidate = pkg('candidate');
      const version = await register(h, candidate);
      const created = await h.app.request(
        request('POST', '/workbench/evolution/trials', {
          graphId: GRAPH,
          nodeId: NODE,
          candidateVersionId: version.id,
          mode: 'nextN',
          sampleN: 2,
        }),
      );
      expect(created.status).toBe(200);
      const createdBody = (await created.json()) as {
        trial: { id: string; mode: string; status: string; targetSamples: number };
      };
      expect(createdBody.trial).toMatchObject({
        mode: 'nextN',
        status: 'running',
        targetSamples: 2,
      });
      const versionRow = (
        await h.db.select().from(skillVersions).where(eq(skillVersions.id, version.id))
      )[0]!;
      expect(versionRow.status).toBe('canary');

      const second = await h.app.request(
        request('POST', '/workbench/evolution/trials', {
          graphId: GRAPH,
          nodeId: NODE,
          candidateVersionId: version.id,
          mode: 'nextN',
        }),
      );
      expect(second.status).toBe(400);
      expect(await second.json()).toMatchObject({ error: 'trial_concurrency_limit' });

      const list = await h.app.request(
        request('GET', `/workbench/evolution/trials?graphId=${GRAPH}&nodeId=${NODE}`),
      );
      expect(list.status).toBe(200);
      const listBody = (await list.json()) as { trials: Array<{ id: string }> };
      expect(listBody.trials).toHaveLength(1);
      expect(listBody.trials[0]?.id).toBe(createdBody.trial.id);

      const missingGraph = await h.app.request(request('GET', '/workbench/evolution/trials'));
      expect(missingGraph.status).toBe(400);

      // Live reconciliation on GET /trials/:id: make the trial exceed wall-clock.
      const old = new Date(Date.now() - 11 * 60 * 1000);
      await h.db
        .update(skillVersionTrials)
        .set({ startedAt: old, createdAt: old })
        .where(eq(skillVersionTrials.id, createdBody.trial.id));
      const detail = await h.app.request(
        request('GET', `/workbench/evolution/trials/${createdBody.trial.id}`),
      );
      expect(detail.status).toBe(200);
      const detailBody = (await detail.json()) as {
        trial: { status: string; finishedAt?: string };
      };
      expect(detailBody.trial.status).toBe('running');
      expect(detailBody.trial.finishedAt).toBeUndefined();

      const missing = await h.app.request(request('GET', '/workbench/evolution/trials/svt_missing'));
      expect(missing.status).toBe(404);
      expect(await missing.json()).toMatchObject({ error: 'trial_not_found' });
    });
  });

  it('accept and restore delegate to the version service while keeping response shape and labels', async () => {
    await withHarness(pkg('base'), async (h) => {
      const base = pkg('base');
      const proposed = pkg('proposed');
      const pendingId = await seedPendingProposal(h, base, proposed);

      const acceptRes = await h.app.request(
        request('POST', `/workbench/evolution/proposals/${pendingId}/accept`, { baseRevision: 1 }),
      );
      expect(acceptRes.status).toBe(200);
      const acceptBody = (await acceptRes.json()) as AcceptSkillEvolutionProposalResponse & {
        node: { activeVersion?: { status: string }; versions?: Array<{ status: string }> };
      };
      expect(acceptBody.revision).toBe(2);
      expect(acceptBody.proposal.status).toBe('applied');
      expect(acceptBody.graph.nodes.find((n) => n.id === NODE)?.nodeType).toBe('step');
      expect(acceptBody.node.applied?.proposalId).toBe(pendingId);
      // accept response is decorated with the promoted active version.
      expect(acceptBody.node.activeVersion?.status).toBe('active');
      expect(acceptBody.node.versions?.[0]?.status).toBe('active');
      const pointer = (await h.db.select().from(skillVersionPointers))[0]!;
      const proposedHash = skillVariantHash(variantOverride(NODE, proposed));
      const proposedId = computeSkillVersionId(GRAPH, NODE, proposedHash);
      expect(pointer.activeVersionId).toBe(proposedId);
      const rows = await h.db.select().from(skillVersions);
      expect(rows.find((row) => row.id === proposedId)?.status).toBe('active');
      const undoRows = await h.db.execute(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (await import('drizzle-orm')).sql`select label from workbench_undo order by seq`,
      );
      expect(JSON.stringify(undoRows)).toContain('skill evolution accept');

      const stateRes = await h.app.request(
        request('GET', `/workbench/evolution?graphId=${GRAPH}`),
      );
      expect(stateRes.status).toBe(200);
      const state = (await stateRes.json()) as GetSkillEvolutionStateResponse;
      expect(state.nodes[NODE]?.activeVersion?.id).toBe(proposedId);
      expect(state.nodes[NODE]?.versions?.length).toBe(2);
      expect(
        state.nodes[NODE]?.versions?.some(
          (version) => version.status === 'retired' && version.id !== proposedId,
        ),
      ).toBe(true);

      const restoreRes = await h.app.request(
        request('POST', '/workbench/evolution/restore', { graphId: GRAPH, nodeId: NODE }),
      );
      expect(restoreRes.status).toBe(200);
      const restoreBody = (await restoreRes.json()) as RestoreSkillEvolutionResponse;
      expect(restoreBody.node.applied).toBeUndefined();
      expect(restoreBody.node.pending).toBeUndefined();
      // Restored previous variant version is registered stable and now active; old proposed is rolled_back.
      expect(restoreBody.node.activeVersion?.status).toBe('active');
      expect(restoreBody.node.activeVersion?.variant?.skillMarkdown).toBe(base.skillMarkdown);
      const proposedRow = (
        await h.db.select().from(skillVersions).where(eq(skillVersions.id, proposedId))
      )[0]!;
      expect(proposedRow.status).toBe('rolled_back');
      const proposalRow = (
        await h.db.select().from(skillEvolutionProposals).where(eq(skillEvolutionProposals.id, pendingId))
      )[0]!;
      expect(proposalRow.status).toBe('rolled_back');
      const undoAfter = await h.db.execute(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (await import('drizzle-orm')).sql`select label from workbench_undo order by seq`,
      );
      expect(JSON.stringify(undoAfter)).toContain('skill evolution restore');
      const stateAfter = (await (
        await h.app.request(request('GET', `/workbench/evolution?graphId=${GRAPH}`))
      ).json()) as GetSkillEvolutionStateResponse;
      expect(stateAfter.nodes[NODE]?.activeVersion?.variant?.skillMarkdown).toBe(base.skillMarkdown);
      expect(stateAfter.nodes[NODE]?.lastRollback?.kind).toBe('rolled_back');
    });
  });

  it('does not deadlock after a manual draft edit: promote, rollback and restore still succeed', async () => {
    await withHarness(pkg('base'), async (h) => {
      const base = pkg('base');
      const proposed = pkg('proposed');
      const pendingId = await seedPendingProposal(h, base, proposed);
      const acceptRes = await h.app.request(
        request('POST', `/workbench/evolution/proposals/${pendingId}/accept`, { baseRevision: 1 }),
      );
      expect(acceptRes.status).toBe(200);

      // Simulate an operator hand-editing the step after accept; the pointer stays at the
      // accepted version, so the draft hash no longer matches it.
      const current = await h.workbench.load(WORKSPACE, GRAPH);
      const edited = await h.workbench.save({
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        graph: graphWith(NODE, pkg('manual-edit')),
        blackboard: current!.blackboard,
        positions: {},
        pushUndo: true,
      });
      expect(edited.ok).toBe(true);

      const afterEdit = await register(h, pkg('after-edit'));
      const promote = await h.app.request(
        request('POST', `/workbench/evolution/versions/${afterEdit.id}/promote`, {
          graphId: GRAPH,
          nodeId: NODE,
        }),
      );
      expect(promote.status).toBe(200);

      const state = (await (
        await h.app.request(request('GET', `/workbench/evolution?graphId=${GRAPH}`))
      ).json()) as GetSkillEvolutionStateResponse;
      const proposedVersion = state.nodes[NODE]?.versions?.find(
        (version) => version.variant?.skillMarkdown === proposed.skillMarkdown,
      );
      const rollback = await h.app.request(
        request('POST', '/workbench/evolution/versions/rollback-to', {
          graphId: GRAPH,
          nodeId: NODE,
          targetVersionId: proposedVersion!.id,
        }),
      );
      expect(rollback.status).toBe(200);

      const restore = await h.app.request(
        request('POST', '/workbench/evolution/restore', { graphId: GRAPH, nodeId: NODE }),
      );
      expect(restore.status).toBe(200);
      const proposalRow = (
        await h.db.select().from(skillEvolutionProposals).where(eq(skillEvolutionProposals.id, pendingId))
      )[0]!;
      expect(proposalRow.status).toBe('rolled_back');
    });
  });

  it('restore still closes the applied proposal when the pointer is already at the target (P1-C)', async () => {
    await withHarness(pkg('base'), async (h) => {
      const base = pkg('base');
      const proposed = pkg('proposed');
      const pendingId = await seedPendingProposal(h, base, proposed);
      const acceptRes = await h.app.request(
        request('POST', `/workbench/evolution/proposals/${pendingId}/accept`, { baseRevision: 1 }),
      );
      expect(acceptRes.status).toBe(200);
      const state = (await (
        await h.app.request(request('GET', `/workbench/evolution?graphId=${GRAPH}`))
      ).json()) as GetSkillEvolutionStateResponse;
      const baseVersion = state.nodes[NODE]?.versions?.find(
        (version) => version.variant?.skillMarkdown === base.skillMarkdown,
      );
      expect(baseVersion).toBeDefined();
      // Simulate an already-converged pointer: the target is active but the applied proposal
      // remains open (the exact idempotent branch that used to skip the proposal write).
      const pointer = (await h.db.select().from(skillVersionPointers))[0]!;
      await h.db
        .update(skillVersionPointers)
        .set({ activeVersionId: baseVersion!.id, epoch: pointer.epoch + 1 })
        .where(eq(skillVersionPointers.nodeId, NODE));

      const restoreRes = await h.app.request(
        request('POST', '/workbench/evolution/restore', { graphId: GRAPH, nodeId: NODE }),
      );
      expect(restoreRes.status).toBe(200);
      const proposalRow = (
        await h.db.select().from(skillEvolutionProposals).where(eq(skillEvolutionProposals.id, pendingId))
      )[0]!;
      expect(proposalRow.status).toBe('rolled_back');
      const draft = await h.workbench.load(WORKSPACE, GRAPH);
      const step = draft?.graph.nodes.find((node) => node.id === NODE) as StepNode;
      expect(step.skillRef?.variant?.skillMarkdown ?? '').toBe(base.skillMarkdown);
    });
  });

  it('first accept registers the replaced package stable so autoRollback restores it (R6)', async () => {
    await withHarness(pkg('base'), async (h) => {
      const base = pkg('base');
      const proposed = pkg('proposed');
      const pendingId = await seedPendingProposal(h, base, proposed);
      const acceptRes = await h.app.request(
        request('POST', `/workbench/evolution/proposals/${pendingId}/accept`, { baseRevision: 1 }),
      );
      expect(acceptRes.status).toBe(200);
      const state = (await (
        await h.app.request(request('GET', `/workbench/evolution?graphId=${GRAPH}`))
      ).json()) as GetSkillEvolutionStateResponse;
      const active = state.nodes[NODE]?.activeVersion;
      expect(active?.variant?.skillMarkdown).toBe(proposed.skillMarkdown);
      expect(state.nodes[NODE]?.versions?.length).toBe(2);
      expect(
        state.nodes[NODE]?.versions?.some(
          (version) =>
            version.status === 'retired' &&
            version.variant?.skillMarkdown === base.skillMarkdown,
        ),
      ).toBe(true);

      const now = Date.now();
      await h.db.insert(skillVersionSamples).values([
        {
          id: 'r6-fail-1',
          workspaceId: WORKSPACE,
          graphId: GRAPH,
          nodeId: NODE,
          versionId: active!.id,
          runId: 'r6-run-1',
          attempt: 1,
          skillId: 'writer',
          skillVersion: '1.0.0',
          outcome: 'failed',
          failureCategory: 'script_error',
          createdAt: new Date(now - 1000),
        },
        {
          id: 'r6-fail-2',
          workspaceId: WORKSPACE,
          graphId: GRAPH,
          nodeId: NODE,
          versionId: active!.id,
          runId: 'r6-run-2',
          attempt: 1,
          skillId: 'writer',
          skillVersion: '1.0.0',
          outcome: 'failed',
          failureCategory: 'script_error',
          createdAt: new Date(now),
        },
      ]);
      const rolled = await autoRollback(h.deps, {
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
      });
      expect(rolled.action).toBe('rolled_back');
      const draft = await h.workbench.load(WORKSPACE, GRAPH);
      const step = draft?.graph.nodes.find((node) => node.id === NODE) as StepNode;
      expect(step.skillRef?.variant?.skillMarkdown ?? '').toBe(base.skillMarkdown);
    });
  });

  it('GET /workbench/evolution lazily backfills applied proposals into decorated version state', async () => {
    await withHarness(pkg('base'), async (h) => {
      const base = pkg('base');
      const proposed = pkg('proposed');
      await h.db.insert(skillEvolutionProposals).values({
        id: 'sep-historical',
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        baseRevision: 1,
        preChangeRevision: 1,
        previousVariant: base,
        proposedVariant: proposed,
        summary: '历史采纳',
        status: 'applied',
        createdAt: new Date('2026-01-01T00:00:00Z'),
      });
      const res = await h.app.request(request('GET', `/workbench/evolution?graphId=${GRAPH}`));
      expect(res.status).toBe(200);
      const state = (await res.json()) as GetSkillEvolutionStateResponse;
      expect(state.nodes[NODE]?.activeVersion?.status).toBe('active');
      expect(state.nodes[NODE]?.activeVersion?.variant?.skillMarkdown).toBe(proposed.skillMarkdown);
      expect(state.nodes[NODE]?.versions).toHaveLength(1);
      const pointer = (await h.db.select().from(skillVersionPointers))[0]!;
      expect(pointer.activeVersionId).toBe(state.nodes[NODE]?.activeVersion?.id);
    });
  });

  it('accepting an expired/superseded proposal answers 409', async () => {
    await withHarness(pkg('base'), async (h) => {
      const id = await seedPendingProposal(h, pkg('base'), pkg('proposed'));
      // Simulate the proposal having been expired by a user edit.
      await h.db
        .update(skillEvolutionProposals)
        .set({ status: 'superseded', expiredReason: 'superseded_by_user_edit' })
        .where(eq(skillEvolutionProposals.id, id));
      const res = await h.app.request(
        request('POST', `/workbench/evolution/proposals/${id}/accept`, {}),
      );
      expect(res.status).toBe(409);
    });
  });

  it('GET /records hides step_fix proposals; GET /versions filters by origin', async () => {
    await withHarness(pkg('base'), async (h) => {
      await h.db.insert(skillEvolutionProposals).values([
        {
          id: 'sep-auto',
          workspaceId: WORKSPACE,
          graphId: GRAPH,
          nodeId: NODE,
          baseRevision: 1,
          preChangeRevision: 1,
          previousVariant: pkg('base'),
          proposedVariant: pkg('auto'),
          summary: 'auto',
          status: 'pending',
          origin: 'auto_evolution',
        },
        {
          id: 'sep-fix',
          workspaceId: WORKSPACE,
          graphId: GRAPH,
          nodeId: NODE,
          baseRevision: 1,
          preChangeRevision: 1,
          previousVariant: pkg('base'),
          proposedVariant: pkg('fix'),
          summary: 'fix',
          status: 'applied',
          origin: 'step_fix',
        },
      ]);
      const recordsRes = await h.app.request(
        request('GET', `/workbench/evolution/records?graphId=${GRAPH}`),
      );
      expect(recordsRes.status).toBe(200);
      const records = (await recordsRes.json()) as { records: Array<{ id: string; origin: string }> };
      expect(records.records.map((r) => r.id)).toEqual(['sep-auto']);
      expect(records.records.every((r) => r.origin === 'auto_evolution')).toBe(true);

      await h.db.insert(skillVersions).values([
        {
          id: 'skv_obs',
          workspaceId: WORKSPACE,
          graphId: GRAPH,
          nodeId: NODE,
          contentHash: 'ch-obs',
          status: 'candidate',
          origin: 'observed_unattributed',
        },
        {
          id: 'skv_manual',
          workspaceId: WORKSPACE,
          graphId: GRAPH,
          nodeId: NODE,
          contentHash: 'ch-manual',
          status: 'candidate',
          origin: 'manual_edit',
        },
      ]);
      const filtered = await h.app.request(
        request('GET', `/workbench/evolution/versions?graphId=${GRAPH}&nodeId=${NODE}&origin=manual_edit`),
      );
      expect(filtered.status).toBe(200);
      const body = (await filtered.json()) as { versions: Array<{ id: string; origin: string }> };
      expect(body.versions.map((v) => v.id)).toEqual(['skv_manual']);
      expect(body.versions[0]?.origin).toBe('manual_edit');
    });
  });
});

describe('Issue #146 R1: applySummary passthrough & record-detail origin isolation', () => {
  it('accept returns a SkillVariantApplySummary with the new active version', async () => {
    await withHarness(pkg('base'), async (h) => {
      const base = pkg('base');
      const proposed = pkg('proposed');
      const pendingId = await seedPendingProposal(h, base, proposed);
      const res = await h.app.request(
        request('POST', `/workbench/evolution/proposals/${pendingId}/accept`, { baseRevision: 1 }),
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as AcceptSkillEvolutionProposalResponse;
      const proposedId = computeSkillVersionId(GRAPH, NODE, skillVariantHash(variantOverride(NODE, proposed)));
      expect(body.applySummary).toBeDefined();
      expect(body.applySummary!.newActiveVersionId).toBe(proposedId);
      expect(body.applySummary!.expiredProposalIds).toEqual([]);
      expect(body.applySummary!.cancelledTrialIds).toEqual([]);
      expect(body.applySummary!.unfrozen).toBe(false);
    });
  });

  it('promote returns a SkillVariantApplySummary', async () => {
    await withHarness(pkg('base'), async (h) => {
      const candidate = await register(h, pkg('cand'));
      const res = await h.app.request(
        request('POST', `/workbench/evolution/versions/${candidate.id}/promote`, {
          graphId: GRAPH,
          nodeId: NODE,
        }),
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { applySummary?: { newActiveVersionId: string } };
      expect(body.applySummary?.newActiveVersionId).toBe(candidate.id);
    });
  });

  it('restore returns a SkillVariantApplySummary back to the pre-apply baseline', async () => {
    await withHarness(pkg('base'), async (h) => {
      const base = pkg('base');
      const proposed = pkg('proposed');
      const pendingId = await seedPendingProposal(h, base, proposed);
      const acceptRes = await h.app.request(
        request('POST', `/workbench/evolution/proposals/${pendingId}/accept`, { baseRevision: 1 }),
      );
      expect(acceptRes.status).toBe(200);
      const restoreRes = await h.app.request(
        request('POST', '/workbench/evolution/restore', { graphId: GRAPH, nodeId: NODE }),
      );
      expect(restoreRes.status).toBe(200);
      const body = (await restoreRes.json()) as RestoreSkillEvolutionResponse;
      const baseId = computeSkillVersionId(GRAPH, NODE, skillVariantHash(variantOverride(NODE, base)));
      expect(body.applySummary).toBeDefined();
      expect(body.applySummary!.newActiveVersionId).toBe(baseId);
    });
  });

  it('accept rejects a non-auto_evolution (step_fix) proposal with 409', async () => {
    await withHarness(pkg('base'), async (h) => {
      const id = `sep-${randomUUID()}`;
      await h.db.insert(skillEvolutionProposals).values({
        id,
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        baseRevision: 1,
        preChangeRevision: 1,
        previousVariant: pkg('base'),
        proposedVariant: pkg('fixture'),
        summary: 'fix',
        status: 'pending',
        origin: 'step_fix',
      });
      const res = await h.app.request(
        request('POST', `/workbench/evolution/proposals/${id}/accept`, { baseRevision: 1 }),
      );
      expect(res.status).toBe(409);
    });
  });

  it('record detail defaults to auto_evolution and only exposes step_fix on explicit origin', async () => {
    await withHarness(pkg('base'), async (h) => {
      await h.db.insert(skillEvolutionProposals).values([
        {
          id: 'sep-auto-detail',
          workspaceId: WORKSPACE,
          graphId: GRAPH,
          nodeId: NODE,
          baseRevision: 1,
          preChangeRevision: 1,
          previousVariant: pkg('base'),
          proposedVariant: pkg('auto'),
          summary: 'auto',
          status: 'applied',
          origin: 'auto_evolution',
        },
        {
          id: 'sep-fix-detail',
          workspaceId: WORKSPACE,
          graphId: GRAPH,
          nodeId: NODE,
          baseRevision: 1,
          preChangeRevision: 1,
          previousVariant: pkg('base'),
          proposedVariant: pkg('fix'),
          summary: 'fix',
          status: 'applied',
          origin: 'step_fix',
        },
      ]);
      const stepFixDefault = await h.app.request(
        request('GET', '/workbench/evolution/records/proposal?id=sep-fix-detail'),
      );
      expect(stepFixDefault.status).toBe(404);
      const stepFixExplicit = await h.app.request(
        request('GET', '/workbench/evolution/records/proposal?id=sep-fix-detail&origin=step_fix'),
      );
      expect(stepFixExplicit.status).toBe(200);
      const fixBody = (await stepFixExplicit.json()) as { record: { origin?: string } };
      expect(fixBody.record.origin).toBe('step_fix');
      const autoDefault = await h.app.request(
        request('GET', '/workbench/evolution/records/proposal?id=sep-auto-detail'),
      );
      expect(autoDefault.status).toBe(200);
      const autoBody = (await autoDefault.json()) as { record: { origin?: string } };
      expect(autoBody.record.origin).toBe('auto_evolution');
    });
  });
});

describe('Issue #146 R2: accept keeps the adopted candidate’s own trial', () => {
  it('does not cancel the accepted version trial nor mark its own proposal superseded_by_user_edit', async () => {
    await withHarness(pkg('base'), async (h) => {
      const base = pkg('base');
      const proposed = pkg('proposed');
      const pendingId = await seedPendingProposal(h, base, proposed);
      const proposedId = computeSkillVersionId(GRAPH, NODE, skillVariantHash(variantOverride(NODE, proposed)));
      await h.db.insert(skillVersionTrials).values({
        id: 'trial-self',
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        candidateVersionId: proposedId,
        baselineVersionId: null,
        mode: 'shadow',
        status: 'running',
        targetSamples: 3,
        completedSamples: 0,
        runIds: [] as never,
      });
      await h.db.insert(skillEvolutionProposals).values({
        id: 'sep-other-pending',
        workspaceId: WORKSPACE,
        graphId: GRAPH,
        nodeId: NODE,
        baseRevision: 1,
        preChangeRevision: 1,
        previousVariant: base,
        proposedVariant: pkg('other'),
        summary: 'other',
        status: 'pending',
        origin: 'auto_evolution',
      });
      const res = await h.app.request(
        request('POST', `/workbench/evolution/proposals/${pendingId}/accept`, { baseRevision: 1 }),
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as AcceptSkillEvolutionProposalResponse;
      expect(body.applySummary?.newActiveVersionId).toBe(proposedId);
      const selfTrial = (await h.db.select().from(skillVersionTrials)).find((row) => row.id === 'trial-self')!;
      expect(selfTrial.status).toBe('running');
      expect(body.applySummary?.cancelledTrialIds).not.toContain('trial-self');
      const other = (await h.db.select().from(skillEvolutionProposals)).find(
        (row) => row.id === 'sep-other-pending',
      )!;
      expect(other.status).toBe('superseded');
      expect(other.expiredReason).toBe('superseded_by_accept');
    });
  });
});
