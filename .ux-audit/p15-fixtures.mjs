#!/usr/bin/env node
/**
 * Seed and remove the fixed P1.5 acceptance scenarios (Issue #16).
 *
 * The P1.5 UX flows under `.ux-audit/flows/p15-*.json` need a handful of graphs and runs that
 * are identical on every run, so the UX auditor can exercise — in a real browser, light and
 * dark themes — the artifact-card micro-actions, the "compare with the AI original" diff view,
 * the failed-step retry-with-instruction form, and the human-relay panel. None of it may spend
 * real model quota: the seed points the provider Base URLs at `.ux-audit/mock-provider.mjs`
 * (backing up the originals first), exactly like `p1-fixtures.mjs`.
 *
 *   node .ux-audit/p15-fixtures.mjs seed
 *   node .ux-audit/p15-fixtures.mjs clean
 *   node .ux-audit/p15-fixtures.mjs --help
 *
 * Archived seeder: postgres-js was removed in Stage B0; zero-Docker DB is embedded PGlite at .secondloop/dev/pglite (pixi run dev-local). Invoking fails fast; see .ux-audit/README.md.
 *
 * Three deterministic scenarios, one graph + one run each (fixed ids):
 *
 *   S1 graph `p15-manual` — 手动改稿与 AI 原稿并存
 *     p15m-brief (entry, markdown) → p15m-write (light step) → p15m-note (markdown)
 *     Run `p15-manual-run` is `succeeded` and `p15m-note` carries TWO artifact rows:
 *       - `p15m-note-ai`     origin `run`    attempt 1  (the AI original)
 *       - `p15m-note-manual` origin `manual` attempt 2  inputHash `manual:p15m-note-ai:1`
 *     `pickArtifactRow` makes the manual row the shown version, so the card grows the
 *     「对比 AI 原稿 / 恢复 AI 原稿」floating actions and the 「已手动改稿」footer badge; the
 *     AI row backs the diff baseline and the restore target.
 *
 *   S2 graph `p15-failure` — 失败步 + 待执行下游
 *     p15f-brief (entry) → p15f-write → p15f-draft → p15f-polish → p15f-final
 *     Run `p15-failure-run` is `failed`: `p15f-write` records a `node_failed` event (an
 *     `llm upstream responded 500` error) and a `node_executions` failed state on both the
 *     step and its produced `p15f-draft`; `p15f-polish`/`p15f-final` are `queued`. This is
 *     what opens the failed-step drawer's three zones (failure block, 「带修改意见重试」,
 *     「跳过此步 · 用我手填的替代内容继续跑」).
 *
 *   S3 graph `p15-branches` — 多分支候选图片
 *     p15c-brief (entry) → p15c-gen (light step) → p15c-a + p15c-b (two image artifacts that
 *     share the producer step, i.e. `step_to_artifact` siblings)
 *     Run `p15-branches-run` is `succeeded`; both image cards offer 「并排比稿 (2 方案)」and
 *     「替换本地图」. The side-by-side modal groups them by `producerStepId`.
 *
 * Replay safety: the retry / relay flows start real runs, so `seed` backs up
 * `provider_credentials` to `.ux-audit/.p15-fixtures-backup.json` and points the three roles'
 * Base URL at the local mock (`http://127.0.0.1:4599/v1`, protocol `openai`); `clean` restores
 * the pre-seed rows. Existing API-key ciphertexts are preserved, so Agent / fast-text
 * credentials must already be configured (same prerequisite as p0/p1).
 *
 * Any flow that starts a run (retry / relay) mutates the fixed history, so re-run `seed`
 * before running it again; the other two flows are read-only and never write a draft.
 */
import { createHash } from 'node:crypto';
import { archivedFixtureDatabase as postgres } from './archived-fixture-db.mjs';
import { mkdir, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..');
const STORAGE_ROOT = process.env.SECONDLOOP_STORAGE_ROOT
  ? resolve(process.env.SECONDLOOP_STORAGE_ROOT)
  : join(REPO_ROOT, '.secondloop', 'storage');
const FIXTURE_STORAGE = join(STORAGE_ROOT, 'p15-fixtures');
const BACKUP_PATH = join(HERE, '.p15-fixtures-backup.json');
const DATABASE_URL =
  process.env.SECONDLOOP_DATABASE_URL ?? 'pglite:.secondloop/dev/pglite';
const WORKSPACE_ID = process.env.SECONDLOOP_WORKSPACE_ID ?? 'workspace-selfhost';
const MOCK_BASE_URL = process.env.SECONDLOOP_MOCK_BASE_URL ?? 'http://127.0.0.1:4599/v1';

const MANUAL_GRAPH = 'p15-manual';
const FAILURE_GRAPH = 'p15-failure';
const BRANCHES_GRAPH = 'p15-branches';
const GRAPHS = [MANUAL_GRAPH, FAILURE_GRAPH, BRANCHES_GRAPH];
const RUNS = ['p15-manual-run', 'p15-failure-run', 'p15-branches-run'];

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

const TOPIC = 'P1.5 验收选题：冷萃咖啡液，冰箱放一夜早上直接喝';

/** The AI original prose of the manual scenario (the diff baseline). */
const NOTE_AI = [
  '冰箱里放一夜，早上直接喝',
  '冷萃咖啡液前一晚放进冰箱，第二天拎起就能喝。通勤路上不用等，也不用找店。',
  '#冷萃咖啡 #通勤早餐 #懒人咖啡',
].join('\n');

/** The operator's edited prose: same shape, a rewritten body line so the diff is non-empty. */
const NOTE_MANUAL = [
  '冰箱里放一夜，早上直接喝',
  '冷萃咖啡液前一晚放进冰箱，第二天拎起就能喝，口感更顺也更省事，不必绕路买咖啡。',
  '#冷萃咖啡 #通勤早餐 #懒人咖啡',
].join('\n');

/** The prose the relay flow pastes in; deliberately distinct from any mock output. */
const RELAY_TEXT = '接力替代文案：今早出门直接带一杯冷萃，路上不排队。';

/** The error the failed step recorded; `describeRunError` turns this into the Chinese line. */
const FAILURE_ERROR = 'llm upstream responded 500: stub upstream failure';

const BUDGET = { maxSteps: 15, maxTokens: 8192, timeoutSec: 600 };

function canonicalJson(value) {
  if (value === null) return 'null';
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError(`non-finite number ${String(value)}`);
    return JSON.stringify(value);
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry)).join(',')}]`;
  if (typeof value === 'object') {
    const parts = Object.keys(value)
      .sort()
      .filter((key) => value[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
    return `{${parts.join(',')}}`;
  }
  return 'null';
}

function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function emptyBlackboard() {
  const entries = {};
  const assetUris = {};
  return {
    version: 1,
    contentHash: sha256Hex(canonicalJson({ entries, assetUris })),
    entries,
    assetUris,
  };
}

/** A per-artifact cache hash, in the fixed `p15-fixtures/...` namespace. */
function inputHash(key) {
  return sha256Hex(`p15-fixtures/${key}`);
}

function artifactNode(id, label, media, cardinality = 'single', extra = {}) {
  return { id, nodeType: 'artifact', label, dataType: { media, cardinality }, ...extra };
}

function lightStep(id, label, prompt, inputs, outputs) {
  return {
    id,
    nodeType: 'step',
    label,
    kind: 'light',
    executionTier: 'fast',
    lightSpec: { mode: 'inline_prompt', prompt },
    inputs,
    outputs,
    config: {},
    budget: { ...BUDGET },
  };
}

function port(slot, label, media, cardinality = 'single', extra = {}) {
  return { slot, label, required: true, dataType: { media, cardinality, ...extra } };
}

/**
 * The edge id the canvas derives for a connection (`e-<source>-<target>-<slot>`).
 *
 * Mirrors `defaultEdgeId`; duplicated for the same reason p1-fixtures duplicates it —
 * `.ux-audit` is not a workspace package, so `@secondloop/core` (a `.ts` source export)
 * would not resolve under a plain `node` run. See `p1-fixtures.mjs` for why the id matters.
 */
function edgeId(source, target, slot) {
  return `e-${source}-${target}-${slot}`;
}

function dataEdge(graphNodes, source, target, slot, kind = 'data') {
  const sourceNode = graphNodes.find((node) => node.id === source);
  const direction = sourceNode?.nodeType === 'artifact' ? 'artifact_to_step' : 'step_to_artifact';
  return { id: edgeId(source, target, slot), source, target, slot, kind, direction };
}

/** S1: entry → step → markdown artifact that carries both an AI and a manual row. */
function manualGraph() {
  const nodes = [
    artifactNode('p15m-brief', '选题简报', 'markdown', 'single', {
      sourceInput: { value: TOPIC },
    }),
    lightStep(
      'p15m-write',
      '写小红书文案',
      '把选题写成小红书文案',
      [port('brief', '选题简报', 'markdown', 'single')],
      [port('note', '文案初稿', 'markdown', 'single')],
    ),
    artifactNode('p15m-note', '小红书文案', 'markdown', 'single'),
  ];
  const edges = [
    dataEdge(nodes, 'p15m-brief', 'p15m-write', 'brief'),
    dataEdge(nodes, 'p15m-write', 'p15m-note', 'note'),
  ];
  return { graphId: MANUAL_GRAPH, version: 1, blackboardSchemaVersion: 1, nodes, edges };
}

/** S2: failed step producing one artifact, plus a pending downstream step. */
function failureGraph() {
  const nodes = [
    artifactNode('p15f-brief', '选题简报', 'markdown', 'single', {
      sourceInput: { value: TOPIC },
    }),
    lightStep(
      'p15f-write',
      '写文案',
      '把选题写成一段小红书文案',
      [port('brief', '选题简报', 'markdown', 'single')],
      [port('draft', '文案初稿', 'markdown', 'single')],
    ),
    artifactNode('p15f-draft', '文案初稿', 'markdown', 'single'),
    lightStep(
      'p15f-polish',
      '排版成稿',
      '把文案整理成可发布的排版稿',
      [port('source', '文案初稿', 'markdown', 'single')],
      [port('final', '排版成稿', 'markdown', 'single')],
    ),
    artifactNode('p15f-final', '排版成稿', 'markdown', 'single'),
  ];
  const edges = [
    dataEdge(nodes, 'p15f-brief', 'p15f-write', 'brief'),
    dataEdge(nodes, 'p15f-write', 'p15f-draft', 'draft'),
    dataEdge(nodes, 'p15f-draft', 'p15f-polish', 'source'),
    dataEdge(nodes, 'p15f-polish', 'p15f-final', 'final'),
  ];
  return { graphId: FAILURE_GRAPH, version: 1, blackboardSchemaVersion: 1, nodes, edges };
}

/**
 * S3: one producer step writing two image artifacts.
 *
 * The two `step_to_artifact` edges share the step's single `cover` output port. `validateGraph`
 * only rejects duplicate *edge ids* and unknown slots, and `validateTypes` compares each edge's
 * artifact type against the port independently — so this stays a clean graph (0 errors / 0
 * warnings) while giving `groupImageCandidates` a producer group of two.
 */
function branchesGraph() {
  const nodes = [
    artifactNode('p15c-brief', '选题简报', 'markdown', 'single', {
      sourceInput: { value: TOPIC },
    }),
    lightStep(
      'p15c-gen',
      '生成封面备选',
      '为这篇文案生成多张封面备选图',
      [port('brief', '选题简报', 'markdown', 'single')],
      [port('cover', '封面备选', 'image', 'single')],
    ),
    artifactNode('p15c-a', '封面备选 A', 'image', 'single'),
    artifactNode('p15c-b', '封面备选 B', 'image', 'single'),
  ];
  const edges = [
    dataEdge(nodes, 'p15c-brief', 'p15c-gen', 'brief'),
    dataEdge(nodes, 'p15c-gen', 'p15c-a', 'cover'),
    dataEdge(nodes, 'p15c-gen', 'p15c-b', 'cover'),
  ];
  return { graphId: BRANCHES_GRAPH, version: 1, blackboardSchemaVersion: 1, nodes, edges };
}

const POSITIONS = {
  [MANUAL_GRAPH]: {
    'p15m-brief': { x: 0, y: 0 },
    'p15m-write': { x: 360, y: 0 },
    'p15m-note': { x: 680, y: 0 },
  },
  [FAILURE_GRAPH]: {
    'p15f-brief': { x: 0, y: 0 },
    'p15f-write': { x: 360, y: 0 },
    'p15f-draft': { x: 680, y: 0 },
    'p15f-polish': { x: 1040, y: 0 },
    'p15f-final': { x: 1360, y: 0 },
  },
  [BRANCHES_GRAPH]: {
    'p15c-brief': { x: 0, y: 0 },
    'p15c-gen': { x: 360, y: 0 },
    'p15c-a': { x: 680, y: -120 },
    'p15c-b': { x: 680, y: 120 },
  },
};

const GRAPH_NAMES = {
  [MANUAL_GRAPH]: 'P1.5 验收 · 手动改稿',
  [FAILURE_GRAPH]: 'P1.5 验收 · 失败接力',
  [BRANCHES_GRAPH]: 'P1.5 验收 · 多方案比稿',
};

function event(runId, seq, nodeId, kind, payload = {}, attempt = 1) {
  return { runId, seq, nodeId, attempt, kind, payload };
}

const MANUAL_EVENTS = [
  event('p15-manual-run', 1, 'p15m-brief', 'artifact_ready', {}),
  event('p15-manual-run', 2, 'p15m-write', 'node_started', {}),
  event('p15-manual-run', 3, 'p15m-note', 'artifact_ready', { artifactId: 'p15m-note-ai' }),
];

const FAILURE_EVENTS = [
  event('p15-failure-run', 1, 'p15f-brief', 'artifact_ready', {}),
  event('p15-failure-run', 2, 'p15f-write', 'node_started', {}),
  event('p15-failure-run', 3, 'p15f-write', 'node_failed', { error: FAILURE_ERROR }),
];

const BRANCHES_EVENTS = [
  event('p15-branches-run', 1, 'p15c-brief', 'artifact_ready', {}),
  event('p15-branches-run', 2, 'p15c-gen', 'node_started', {}),
  event('p15-branches-run', 3, 'p15c-a', 'artifact_ready', { artifactId: 'p15c-a-art' }),
  event('p15-branches-run', 4, 'p15c-b', 'artifact_ready', { artifactId: 'p15c-b-art' }),
];

function artifactsFor() {
  return [
    // S1 — AI original + manual version of the same markdown node.
    {
      id: 'p15m-brief-art',
      runId: 'p15-manual-run',
      nodeId: 'p15m-brief',
      attempt: 1,
      type: 'markdown',
      summary: '选题简报',
      storageUri: 'sl://local/p15-fixtures/brief.md',
      sizeBytes: Buffer.byteLength(TOPIC),
      origin: 'run',
      key: 'manual-brief',
    },
    {
      id: 'p15m-note-ai',
      runId: 'p15-manual-run',
      nodeId: 'p15m-note',
      attempt: 1,
      type: 'markdown',
      summary: '小红书文案（AI 原稿）',
      storageUri: 'sl://local/p15-fixtures/note-ai.md',
      sizeBytes: Buffer.byteLength(NOTE_AI),
      origin: 'run',
      key: 'manual-note-ai',
    },
    {
      id: 'p15m-note-manual',
      runId: 'p15-manual-run',
      nodeId: 'p15m-note',
      attempt: 2,
      type: 'markdown',
      summary: '小红书文案（手动改稿）',
      storageUri: 'sl://local/p15-fixtures/note-manual.md',
      sizeBytes: Buffer.byteLength(NOTE_MANUAL),
      origin: 'manual',
      key: 'manual-note-manual',
      // A manual row lives in its own hash namespace so it never collides with a cache key.
      inputHashOverride: 'manual:p15m-note-ai:1',
    },
    // S2 — only the entry is recorded; the failed step produced nothing.
    {
      id: 'p15f-brief-art',
      runId: 'p15-failure-run',
      nodeId: 'p15f-brief',
      attempt: 1,
      type: 'markdown',
      summary: '选题简报',
      storageUri: 'sl://local/p15-fixtures/brief.md',
      sizeBytes: Buffer.byteLength(TOPIC),
      origin: 'run',
      key: 'failure-brief',
    },
    // S3 — entry + the two candidate covers.
    {
      id: 'p15c-brief-art',
      runId: 'p15-branches-run',
      nodeId: 'p15c-brief',
      attempt: 1,
      type: 'markdown',
      summary: '选题简报',
      storageUri: 'sl://local/p15-fixtures/brief.md',
      sizeBytes: Buffer.byteLength(TOPIC),
      origin: 'run',
      key: 'branches-brief',
    },
    {
      id: 'p15c-a-art',
      runId: 'p15-branches-run',
      nodeId: 'p15c-a',
      attempt: 1,
      type: 'image',
      summary: '封面备选 A',
      storageUri: 'sl://local/p15-fixtures/cover-a.png',
      sizeBytes: PNG.length,
      origin: 'run',
      key: 'branches-cover-a',
    },
    {
      id: 'p15c-b-art',
      runId: 'p15-branches-run',
      nodeId: 'p15c-b',
      attempt: 1,
      type: 'image',
      summary: '封面备选 B',
      storageUri: 'sl://local/p15-fixtures/cover-b.png',
      sizeBytes: PNG.length,
      origin: 'run',
      key: 'branches-cover-b',
    },
  ];
}

function executionsFor() {
  return [
    // S1 — the write step and its markdown output both succeeded.
    { runId: 'p15-manual-run', nodeId: 'p15m-brief', state: 'succeeded', attempt: 1 },
    { runId: 'p15-manual-run', nodeId: 'p15m-write', state: 'succeeded', attempt: 1 },
    { runId: 'p15-manual-run', nodeId: 'p15m-note', state: 'succeeded', attempt: 1 },
    // S2 — failed step + failed output; downstream never started.
    { runId: 'p15-failure-run', nodeId: 'p15f-brief', state: 'succeeded', attempt: 1 },
    { runId: 'p15-failure-run', nodeId: 'p15f-write', state: 'failed', attempt: 1 },
    { runId: 'p15-failure-run', nodeId: 'p15f-draft', state: 'failed', attempt: 1 },
    { runId: 'p15-failure-run', nodeId: 'p15f-polish', state: 'queued', attempt: 0 },
    { runId: 'p15-failure-run', nodeId: 'p15f-final', state: 'queued', attempt: 0 },
    // S3 — the producer and both candidate images succeeded.
    { runId: 'p15-branches-run', nodeId: 'p15c-brief', state: 'succeeded', attempt: 1 },
    { runId: 'p15-branches-run', nodeId: 'p15c-gen', state: 'succeeded', attempt: 1 },
    { runId: 'p15-branches-run', nodeId: 'p15c-a', state: 'succeeded', attempt: 1 },
    { runId: 'p15-branches-run', nodeId: 'p15c-b', state: 'succeeded', attempt: 1 },
  ];
}

async function ensureWorkspace(sql) {
  await sql`
    insert into workspaces (id, name)
    values (${WORKSPACE_ID}, ${'SecondLoop selfhost'})
    on conflict (id) do nothing
  `;
}

async function fixtureRunIds(sql) {
  const rows = await sql`
    select id from runs
    where workspace_id = ${WORKSPACE_ID}
      and (id in ${sql(RUNS)} or graph_id in ${sql(GRAPHS)})
  `;
  return [...new Set([...RUNS, ...rows.map((row) => row.id)])];
}

async function deleteFixtureRows(sql) {
  const runIds = await fixtureRunIds(sql);
  for (const runId of runIds) {
    await sql`delete from approvals where run_id = ${runId}`;
    await sql`delete from canvas_events where run_id = ${runId}`;
    await sql`delete from sandbox_results where run_id = ${runId}`;
    await sql`delete from node_executions where run_id = ${runId}`;
    await sql`delete from active_jobs where run_id = ${runId}`;
    await sql`delete from artifacts where run_id = ${runId}`;
    await sql`delete from runs where id = ${runId}`;
  }
  for (const graphId of GRAPHS) {
    await sql`delete from workbench_undo where workspace_id = ${WORKSPACE_ID} and graph_id = ${graphId}`;
    await sql`delete from workbench_drafts where workspace_id = ${WORKSPACE_ID} and graph_id = ${graphId}`;
    await sql`delete from workflows where workspace_id = ${WORKSPACE_ID} and graph_id = ${graphId}`;
  }
  await rm(FIXTURE_STORAGE, { recursive: true, force: true });
}

async function backupCredentials(sql) {
  try {
    await readFile(BACKUP_PATH, 'utf8');
    return false;
  } catch {
    // No backup yet: first seed since the last clean.
  }
  const rows = await sql`
    select workspace_id, provider, protocol, base_url, api_key_ciphertext, default_model,
           inherit_agent, advanced_params_json, updated_at
    from provider_credentials
    where workspace_id = ${WORKSPACE_ID}
    order by provider
  `;
  await writeFile(BACKUP_PATH, JSON.stringify(rows, null, 2) + '\n', 'utf8');
  return true;
}

async function restoreCredentials(sql) {
  let raw;
  try {
    raw = await readFile(BACKUP_PATH, 'utf8');
  } catch {
    return false;
  }
  const rows = JSON.parse(raw);
  await sql`delete from provider_credentials where workspace_id = ${WORKSPACE_ID}`;
  for (const row of rows) {
    await sql`
      insert into provider_credentials
        (workspace_id, provider, protocol, base_url, api_key_ciphertext, default_model,
         inherit_agent, advanced_params_json, updated_at)
      values
        (${row.workspace_id}, ${row.provider}, ${row.protocol}, ${row.base_url},
         ${row.api_key_ciphertext}, ${row.default_model}, ${row.inherit_agent},
         ${sql.json(row.advanced_params_json ?? {})},
         ${row.updated_at ? new Date(row.updated_at) : new Date()})
    `;
  }
  await unlink(BACKUP_PATH);
  return true;
}

/**
 * Point every configured role's Base URL at the local mock provider (see p1-fixtures).
 * Only existing rows are updated: inserting a keyless row would report the role as unready.
 */
async function pointCredentialsAtMock(sql) {
  const rows = await sql`
    update provider_credentials
    set protocol = 'openai', base_url = ${MOCK_BASE_URL}, updated_at = now()
    where workspace_id = ${WORKSPACE_ID}
      and provider in ('agent', 'fast_text', 'image')
    returning provider
  `;
  return rows.map((row) => row.provider);
}

async function writeStorage() {
  await mkdir(FIXTURE_STORAGE, { recursive: true });
  await writeFile(join(FIXTURE_STORAGE, 'brief.md'), TOPIC + '\n', 'utf8');
  await writeFile(join(FIXTURE_STORAGE, 'note-ai.md'), NOTE_AI + '\n', 'utf8');
  await writeFile(join(FIXTURE_STORAGE, 'note-manual.md'), NOTE_MANUAL + '\n', 'utf8');
  await writeFile(join(FIXTURE_STORAGE, 'cover-a.png'), PNG);
  await writeFile(join(FIXTURE_STORAGE, 'cover-b.png'), PNG);
}

async function insertWorkflow(sql, graph, name, positions, revision, updatedAt) {
  const blackboard = emptyBlackboard();
  await sql`
    insert into workflows (workspace_id, graph_id, name, created_at, updated_at)
    values (${WORKSPACE_ID}, ${graph.graphId}, ${name}, now(), ${updatedAt})
  `;
  await sql`
    insert into workbench_drafts
      (workspace_id, graph_id, graph, blackboard, positions, revision, undo_seq, updated_at)
    values
      (${WORKSPACE_ID}, ${graph.graphId}, ${sql.json(graph)},
       ${sql.json(blackboard)}, ${sql.json(positions)},
       ${revision}, 0, now())
  `;
  // The baseline undo row the draft's `undo_seq = 0` pointer names — same row
  // `createWorkbenchStore.save` writes, so the seeded canvas has a working undo stack.
  await sql`
    insert into workbench_undo
      (workspace_id, graph_id, seq, graph, blackboard, positions, revision, label, created_at)
    values
      (${WORKSPACE_ID}, ${graph.graphId}, 0, ${sql.json(graph)},
       ${sql.json(blackboard)}, ${sql.json(positions)}, ${revision}, 'create', now())
  `;
}

async function insertRun(sql, runId, graph, blackboard, createdAt, status, graphVersion) {
  await sql`
    insert into runs
      (id, workspace_id, graph_id, graph_version, graph_snapshot, blackboard_snapshot,
       start_node_ids, base_run_id, status, created_at, updated_at)
    values
      (${runId}, ${WORKSPACE_ID}, ${graph.graphId}, ${graphVersion},
       ${sql.json(graph)}, ${sql.json(blackboard)},
       null, null, ${status}, ${createdAt}, ${createdAt})
  `;
}

async function insertArtifacts(sql, rows) {
  for (const row of rows) {
    const hash = row.inputHashOverride ?? inputHash(row.key);
    await sql`
      insert into artifacts
        (id, workspace_id, run_id, node_id, attempt, input_hash, type, summary,
         storage_uri, size_bytes, manifest_uri, preview_meta, origin, created_at)
      values
        (${row.id}, ${WORKSPACE_ID}, ${row.runId}, ${row.nodeId}, ${row.attempt},
         ${hash}, ${row.type}, ${row.summary}, ${row.storageUri},
         ${row.sizeBytes}, null, null, ${row.origin}, now())
    `;
  }
}

async function insertEvents(sql, items, baseTs) {
  for (const item of items) {
    await sql`
      insert into canvas_events (run_id, seq, node_id, attempt, ts, kind, payload)
      values
        (${item.runId}, ${item.seq}, ${item.nodeId}, ${item.attempt},
         ${BigInt(baseTs + item.seq * 1000)}, ${item.kind}, ${sql.json(item.payload)})
    `;
  }
}

async function insertExecutions(sql) {
  for (const item of executionsFor()) {
    await sql`
      insert into node_executions (run_id, node_id, state, attempt, patch, updated_at)
      values (${item.runId}, ${item.nodeId}, ${item.state}, ${item.attempt},
              ${sql.json({})}, now())
    `;
  }
}

/**
 * Seed one run of a graph as the newest (and only) run of that workflow, so the canvas opens
 * on it by default and `第 1 次` is deterministic.
 */
async function seedGraphRun(sql, { graph, runId, status, events, baseTs }) {
  const empty = emptyBlackboard();
  await insertWorkflow(sql, graph, GRAPH_NAMES[graph.graphId], POSITIONS[graph.graphId], 1, baseTs);
  await insertRun(sql, runId, graph, empty, baseTs, status, 1);
  await insertEvents(sql, events, baseTs.getTime());
}

async function seed(sql) {
  const backedUp = await backupCredentials(sql);
  await ensureWorkspace(sql);
  await deleteFixtureRows(sql);
  const pointed = await pointCredentialsAtMock(sql);
  await writeStorage();

  const now = new Date();
  // Distinct creation timestamps so later history reads stay stable; each graph has one run.
  const manualAt = new Date(now.getTime() - 3 * 60 * 1000);
  const failureAt = new Date(now.getTime() - 2 * 60 * 1000);
  const branchesAt = new Date(now.getTime() - 1 * 60 * 1000);

  await seedGraphRun(sql, {
    graph: manualGraph(),
    runId: 'p15-manual-run',
    status: 'succeeded',
    events: MANUAL_EVENTS,
    baseTs: manualAt,
  });
  await seedGraphRun(sql, {
    graph: failureGraph(),
    runId: 'p15-failure-run',
    status: 'failed',
    events: FAILURE_EVENTS,
    baseTs: failureAt,
  });
  await seedGraphRun(sql, {
    graph: branchesGraph(),
    runId: 'p15-branches-run',
    status: 'succeeded',
    events: BRANCHES_EVENTS,
    baseTs: branchesAt,
  });

  await insertArtifacts(sql, artifactsFor());
  await insertExecutions(sql);

  return { backedUp, pointed };
}

function printSeedSummary({ backedUp, pointed }) {
  const base = 'http://127.0.0.1:5174';
  console.log('p15 fixtures seeded');
  console.log(`  database: ${DATABASE_URL}`);
  console.log(`  workspace: ${WORKSPACE_ID}`);
  console.log(`  storage:   ${FIXTURE_STORAGE}`);
  console.log('');
  console.log('Scenarios:');
  console.log(`  ${MANUAL_GRAPH.padEnd(14)} ${base}/?graph=${MANUAL_GRAPH}  （手动改稿 + AI 原稿）`);
  console.log(`  ${FAILURE_GRAPH.padEnd(14)} ${base}/?graph=${FAILURE_GRAPH}  （失败步 + 待执行下游）`);
  console.log(`  ${BRANCHES_GRAPH.padEnd(14)} ${base}/?graph=${BRANCHES_GRAPH}  （多方案比稿）`);
  console.log('');
  console.log('Prerequisites:');
  console.log('  1. Start the stack: pixi run dev-local  (open http://127.0.0.1:5174)');
  console.log('  2. Agent / fast-text credentials must already be configured (keys are preserved).');
  console.log('  3. For the retry / relay flows, run .ux-audit/mock-provider.mjs (http://127.0.0.1:4599/v1).');
  console.log('');
  console.log(
    backedUp
      ? `  Provider credentials backed up to ${BACKUP_PATH}`
      : `  Provider credentials backup already existed at ${BACKUP_PATH} (not overwritten)`,
  );
  console.log(
    pointed.length > 0
      ? `  Base URL pointed at ${MOCK_BASE_URL} for: ${pointed.join(', ')}`
      : '  No provider_credentials rows found; point them at the mock yourself for a replay run.',
  );
  console.log('');
  console.log('Cleanup:');
  console.log('  node .ux-audit/p15-fixtures.mjs clean');
}

async function clean(sql) {
  await deleteFixtureRows(sql);
  const restored = await restoreCredentials(sql);
  console.log('p15 fixtures cleaned');
  console.log(`  database: ${DATABASE_URL}`);
  console.log(`  workspace: ${WORKSPACE_ID}`);
  console.log(`  storage:   ${FIXTURE_STORAGE} (removed)`);
  console.log(
    restored
      ? `  provider credentials restored from ${BACKUP_PATH}`
      : '  no credentials backup found; provider credentials left untouched',
  );
}

function usage() {
  console.log(`Usage: node .ux-audit/p15-fixtures.mjs <command>

Commands:
  seed        Create the three P1.5 scenarios (p15-manual / p15-failure / p15-branches),
              each with one fixed run and its artifacts/events/executions. Also writes the
              markdown/PNG bodies under .secondloop/storage/p15-fixtures and points
              provider_credentials at ${MOCK_BASE_URL} after backing them up.
  clean       Remove every p15 fixture row and storage file, and restore the backed-up
              provider credentials.
  --help      Show this help.

Archived seeder: postgres-js was removed in Stage B0; zero-Docker DB is embedded PGlite at .secondloop/dev/pglite (pixi run dev-local). This script fails fast; see .ux-audit/README.md.`);
}

const command = process.argv[2];
if (command === '--help' || command === 'help' || command === undefined) {
  usage();
  process.exit(command === undefined ? 1 : 0);
}
if (command !== 'seed' && command !== 'clean') {
  console.error(`unknown command: ${command}`);
  usage();
  process.exit(1);
}

const sql = postgres(DATABASE_URL, { max: 1, onnotice: () => {} });
try {
  if (command === 'seed') {
    const result = await seed(sql);
    printSeedSummary(result);
  } else {
    await clean(sql);
  }
} catch (error) {
  console.error('p15 fixtures failed:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await sql.end({ timeout: 5 }).catch(() => {});
}
