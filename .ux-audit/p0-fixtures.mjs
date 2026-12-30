#!/usr/bin/env node
/**
 * Seed and remove the fixed P0 acceptance scenarios.
 *
 * The UX flows under `.ux-audit/flows/p0-*.json` must land on the same graphs, runs and
 * artifacts every time, otherwise a red flow says nothing about the UI. This script writes
 * exactly those rows with fixed ids, and `clean` deletes them again. It is safe to run
 * `seed` repeatedly: the fixture rows are deleted first, and the credentials backup is
 * written only once so a second seed cannot overwrite the pre-seed snapshot with an
 * already-adjusted image row.
 *
 *   node .ux-audit/p0-fixtures.mjs seed
 *   node .ux-audit/p0-fixtures.mjs clean
 *   node .ux-audit/p0-fixtures.mjs --help
 *
 * Archived seeder: postgres-js was removed in Stage B0; zero-Docker DB is embedded PGlite at .secondloop/dev/pglite (pixi run dev-local). Invoking fails fast; see .ux-audit/README.md.
 *
 * Scenarios:
 *   p0-empty      — an empty graph, so the new three-entry workbench is what loads.
 *   p0-preflight  — one incompatible edge, one missing image channel, one pending browser
 *                   account, and one field warning: the four pre-run-check categories.
 *   p0-run-path   — a frozen snapshot with cache hit, 3-image product, failed node, running
 *                   node, pruned branch and two pending approvals.
 *   p0-diff       — a draft one revision ahead of the running snapshot, plus an older finished
 *                   run, so the AI-change preview and draft-isolation banner have something
 *                   real to describe.
 *
 * The image credential row is temporarily made keyless so the image channel reports
 * `ready: false` without touching the agent or fast-text roles. The original rows are saved
 * in `.ux-audit/.p0-fixtures-backup.json`; `clean` restores them.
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
const FIXTURE_STORAGE = join(STORAGE_ROOT, 'p0-fixtures');
const BACKUP_PATH = join(HERE, '.p0-fixtures-backup.json');
const DATABASE_URL =
  process.env.SECONDLOOP_DATABASE_URL ?? 'pglite:.secondloop/dev/pglite';
const WORKSPACE_ID = process.env.SECONDLOOP_WORKSPACE_ID ?? 'workspace-selfhost';
const ACTOR_ID = process.env.SECONDLOOP_ACTOR_ID ?? 'local-operator';
const PROFILE_KEY = 'p0-needs-login';

const GRAPHS = ['p0-empty', 'p0-preflight', 'p0-run-path', 'p0-diff'];
const RUNS = ['p0-run-path-1', 'p0-diff-run-1', 'p0-diff-run-old'];

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

const NOTE = {
  title: '冰箱里放一夜，早上直接喝',
  body: '冷萃咖啡液前一晚放进冰箱，第二天拎起就能喝。通勤路上不用等，也不用找店。',
  hashtags: ['#冷萃咖啡', '#通勤早餐', '#懒人咖啡'],
  coverPrompt: 'A glass of cold brew on a wooden desk by a window, morning light, shallow depth of field',
};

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

function inputHash(key) {
  return sha256Hex(`p0-fixtures/${key}`);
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

/** Build an edge whose direction is derived from the node kinds. */
function dataEdge(id, graphNodes, source, target, slot) {
  const sourceNode = graphNodes.find((node) => node.id === source);
  const direction = sourceNode?.nodeType === 'artifact' ? 'artifact_to_step' : 'step_to_artifact';
  return { id, source, target, slot, kind: 'data', direction };
}

function emptyGraph(graphId) {
  return { graphId, version: 1, blackboardSchemaVersion: 1, nodes: [], edges: [] };
}

function p0PreflightGraph() {
  const nodes = [
    artifactNode('p0pf-brief', '选题简报', 'markdown', 'single', {
      sourceInput: { value: '冷萃咖啡液：冰箱里放一夜，早上直接喝' },
    }),
    {
      id: 'p0pf-write',
      nodeType: 'step',
      label: '写小红书文案',
      kind: 'skill',
      executionTier: 'fast',
      skillRef: { skillId: 'skill-creator', skillVersion: '1.0.0' },
      inputs: [port('upstream', '上游素材', 'markdown', 'single')],
      outputs: [port('note', '小红书文案', 'json', 'single', { semanticTag: 'xhs-note' })],
      config: {},
      budget: { ...BUDGET },
    },
    artifactNode('p0pf-note', '小红书文案', 'json'),
    {
      id: 'p0pf-cover',
      nodeType: 'step',
      label: '生成封面图',
      kind: 'skill',
      executionTier: 'agentic',
      skillRef: { skillId: 'skill-creator', skillVersion: '1.0.0' },
      inputs: [
        port('note', '文案', 'json', 'single', {
          semanticTag: 'xhs-note',
          requiredFields: { coverPrompt: 'string' },
        }),
      ],
      outputs: [
        port('cover', '封面', 'image', 'single', { mediaConstraints: { aspectRatio: '3:4' } }),
      ],
      config: {},
      budget: { ...BUDGET },
    },
    {
      ...artifactNode('p0pf-cover-out', '封面图', 'image'),
      dataType: { media: 'image', cardinality: 'single', mediaConstraints: { aspectRatio: '3:4' } },
    },
    lightStep(
      'p0pf-layout',
      '排版整理',
      '把文案整理成适合发布的排版稿',
      [port('note', '文案', 'json', 'single')],
      [port('markdown', '排版稿', 'markdown', 'single')],
    ),
    artifactNode('p0pf-layout-out', '排版稿', 'markdown'),
    {
      id: 'p0pf-research',
      nodeType: 'step',
      label: '网页调研',
      kind: 'skill',
      executionTier: 'agentic',
      skillRef: { skillId: 'browser-agent', skillVersion: '1.0.0' },
      inputs: [port('brief', '简报', 'markdown', 'single')],
      outputs: [port('report', '调研报告', 'json', 'single')],
      config: {
        browserProfileKey: PROFILE_KEY,
        objective: '打开 https://creator.xiaohongshu.com/ 调研创作者中心的产品与功能。',
      },
      budget: { ...BUDGET },
    },
    artifactNode('p0pf-report', '调研报告', 'json'),
  ];
  const edges = [
    dataEdge('p0pf-e-brief-write', nodes, 'p0pf-brief', 'p0pf-write', 'upstream'),
    dataEdge('p0pf-e-write-note', nodes, 'p0pf-write', 'p0pf-note', 'note'),
    dataEdge('p0pf-e-note-cover', nodes, 'p0pf-note', 'p0pf-cover', 'note'),
    dataEdge('p0pf-e-cover-out', nodes, 'p0pf-cover', 'p0pf-cover-out', 'cover'),
    dataEdge('p0pf-e-brief-layout', nodes, 'p0pf-brief', 'p0pf-layout', 'note'),
    dataEdge('p0pf-e-layout-out', nodes, 'p0pf-layout', 'p0pf-layout-out', 'markdown'),
    dataEdge('p0pf-e-brief-research', nodes, 'p0pf-brief', 'p0pf-research', 'brief'),
    dataEdge('p0pf-e-research-report', nodes, 'p0pf-research', 'p0pf-report', 'report'),
  ];
  return { graphId: 'p0-preflight', version: 1, blackboardSchemaVersion: 1, nodes, edges };
}

function p0RunPathGraph() {
  const nodes = [
    artifactNode('p0rp-brief', '选题简报', 'markdown', 'single', {
      sourceInput: { value: '冷萃咖啡液：冰箱里放一夜，早上直接喝' },
    }),
    lightStep(
      'p0rp-write',
      '写小红书文案',
      '把选题写成小红书种草文案',
      [port('brief', '简报', 'markdown', 'single')],
      [port('note', '文案', 'json', 'single')],
    ),
    artifactNode('p0rp-note', '小红书文案', 'json', 'single', { deliverable: true }),
    {
      id: 'p0rp-cover',
      nodeType: 'step',
      label: '生成封面配图',
      kind: 'light',
      executionTier: 'fast',
      lightSpec: { mode: 'inline_prompt', prompt: '根据文案生成 3 张封面配图' },
      inputs: [port('source', '文案', 'json', 'single')],
      outputs: [
        port('cover', '配图', 'image', 'list'),
        port('approvalCopy', '待审发布文案', 'json', 'single'),
        port('approvalCover', '待审发布封面', 'image', 'single'),
      ],
      config: {},
      budget: { ...BUDGET },
    },
    artifactNode('p0rp-cover-out', '配图', 'image', 'list', { deliverable: true }),
    artifactNode('p0rp-approval-copy', '待确认发布文案', 'json', 'single', {
      requiresApproval: true,
    }),
    artifactNode('p0rp-approval-cover', '待确认发布封面', 'image', 'single', {
      requiresApproval: true,
    }),
    lightStep(
      'p0rp-fail-cover',
      '生成失败配图',
      '生成一张失败的封面配图',
      [port('source', '文案', 'json', 'single')],
      [port('cover', '失败封面', 'image', 'single')],
    ),
    artifactNode('p0rp-fail-out', '失败封面', 'image', 'single'),
    lightStep(
      'p0rp-layout',
      '排版预览生成',
      '根据文案生成排版预览',
      [port('source', '文案', 'json', 'single')],
      [port('preview', '排版预览', 'image', 'single')],
    ),
    artifactNode('p0rp-preview', '排版预览', 'image', 'single'),
    lightStep(
      'p0rp-variant',
      '生成备选视觉方案',
      '生成一个备选视觉方案',
      [port('source', '文案', 'json', 'single')],
      [port('variant', '备选方案', 'image', 'single')],
    ),
    artifactNode('p0rp-variant-out', '备选视觉方案 B', 'image', 'single'),
  ];
  const edges = [
    dataEdge('p0rp-e-brief-write', nodes, 'p0rp-brief', 'p0rp-write', 'brief'),
    dataEdge('p0rp-e-write-note', nodes, 'p0rp-write', 'p0rp-note', 'note'),
    dataEdge('p0rp-e-note-cover', nodes, 'p0rp-note', 'p0rp-cover', 'source'),
    dataEdge('p0rp-e-cover-out', nodes, 'p0rp-cover', 'p0rp-cover-out', 'cover'),
    dataEdge('p0rp-e-cover-copy', nodes, 'p0rp-cover', 'p0rp-approval-copy', 'approvalCopy'),
    dataEdge('p0rp-e-cover-cover', nodes, 'p0rp-cover', 'p0rp-approval-cover', 'approvalCover'),
    dataEdge('p0rp-e-note-fail', nodes, 'p0rp-note', 'p0rp-fail-cover', 'source'),
    dataEdge('p0rp-e-fail-out', nodes, 'p0rp-fail-cover', 'p0rp-fail-out', 'cover'),
    dataEdge('p0rp-e-note-layout', nodes, 'p0rp-note', 'p0rp-layout', 'source'),
    dataEdge('p0rp-e-layout-preview', nodes, 'p0rp-layout', 'p0rp-preview', 'preview'),
    dataEdge('p0rp-e-note-variant', nodes, 'p0rp-note', 'p0rp-variant', 'source'),
    dataEdge('p0rp-e-variant-out', nodes, 'p0rp-variant', 'p0rp-variant-out', 'variant'),
  ];
  return { graphId: 'p0-run-path', version: 1, blackboardSchemaVersion: 1, nodes, edges };
}

function p0DiffGraph() {
  const nodes = [
    artifactNode('p0d-brief', '选题简报', 'markdown', 'single', {
      sourceInput: { value: '冷萃咖啡液：冰箱里放一夜，早上直接喝' },
    }),
    lightStep(
      'p0d-draft',
      '写初稿',
      '把简报写成小红书种草文案',
      [port('brief', '简报', 'markdown', 'single')],
      [port('draft', '初稿', 'json', 'single')],
    ),
    artifactNode('p0d-draft-note', '小红书文案', 'json'),
    lightStep(
      'p0d-cover',
      '生成封面',
      '根据文案生成一张封面图',
      [port('source', '文案', 'json', 'single')],
      [port('cover', '封面', 'image', 'single')],
    ),
    artifactNode('p0d-old-cover', '旧版封面', 'image'),
  ];
  const edges = [
    dataEdge('p0d-e-brief-draft', nodes, 'p0d-brief', 'p0d-draft', 'brief'),
    dataEdge('p0d-e-draft-note', nodes, 'p0d-draft', 'p0d-draft-note', 'draft'),
    dataEdge('p0d-e-note-cover', nodes, 'p0d-draft-note', 'p0d-cover', 'source'),
    dataEdge('p0d-e-cover-old', nodes, 'p0d-cover', 'p0d-old-cover', 'cover'),
  ];
  return { graphId: 'p0-diff', version: 1, blackboardSchemaVersion: 1, nodes, edges };
}

const POSITIONS = {
  'p0-preflight': {
    'p0pf-brief': { x: 0, y: 0 },
    'p0pf-write': { x: 360, y: 0 },
    'p0pf-note': { x: 680, y: 0 },
    'p0pf-cover': { x: 1040, y: 0 },
    'p0pf-cover-out': { x: 1360, y: 0 },
    'p0pf-layout': { x: 360, y: 340 },
    'p0pf-layout-out': { x: 680, y: 340 },
    'p0pf-research': { x: 360, y: 680 },
    'p0pf-report': { x: 680, y: 680 },
  },
  'p0-run-path': {
    'p0rp-brief': { x: 0, y: 0 },
    'p0rp-write': { x: 360, y: 0 },
    'p0rp-note': { x: 680, y: 0 },
    'p0rp-cover': { x: 1040, y: 0 },
    'p0rp-cover-out': { x: 1360, y: 0 },
    'p0rp-approval-copy': { x: -420, y: 340 },
    'p0rp-approval-cover': { x: 1760, y: 340 },
    'p0rp-fail-cover': { x: 360, y: 340 },
    'p0rp-fail-out': { x: 680, y: 340 },
    'p0rp-layout': { x: 1040, y: 340 },
    'p0rp-preview': { x: 1360, y: 340 },
    'p0rp-variant': { x: 360, y: 680 },
    'p0rp-variant-out': { x: 680, y: 680 },
  },
  'p0-diff': {
    'p0d-brief': { x: 0, y: 0 },
    'p0d-draft': { x: 360, y: 0 },
    'p0d-draft-note': { x: 680, y: 0 },
    'p0d-cover': { x: 1040, y: 0 },
    'p0d-old-cover': { x: 1360, y: 0 },
  },
};

function event(runId, seq, nodeId, kind, payload = {}, attempt = 1) {
  return { runId, seq, nodeId, attempt, kind, payload };
}

const RUN_PATH_EVENTS = [
  event('p0-run-path-1', 1, 'p0rp-brief', 'artifact_ready', {}),
  event('p0-run-path-1', 2, 'p0rp-note', 'artifact_ready', {
    artifactId: 'p0rp-note-art',
    fromCache: true,
  }),
  event('p0-run-path-1', 3, 'p0rp-cover-out', 'artifact_ready', {
    artifactId: 'p0rp-cover-art-1',
  }),
  event('p0-run-path-1', 4, 'p0rp-cover', 'artifact_ready', {
    artifactId: 'p0rp-cover-art-1',
  }),
  event('p0-run-path-1', 5, 'p0rp-approval-copy', 'checkpoint_waiting', {
    checkpointKind: 'approval',
  }),
  event('p0-run-path-1', 6, 'p0rp-approval-cover', 'checkpoint_waiting', {
    checkpointKind: 'approval',
  }),
  event('p0-run-path-1', 7, 'p0rp-fail-out', 'node_failed', {
    error: 'image upstream responded 500',
  }),
  event('p0-run-path-1', 8, 'p0rp-layout', 'node_started', {}),
  event('p0-run-path-1', 9, 'p0rp-variant', 'node_skipped', {
    reason: 'branch_not_selected',
  }),
  event('p0-run-path-1', 10, 'p0rp-variant-out', 'node_skipped', {
    reason: 'branch_not_selected',
  }),
];

const DIFF_EVENTS = [
  event('p0-diff-run-1', 1, 'p0d-brief', 'artifact_ready', {}),
  event('p0-diff-run-1', 2, 'p0d-draft', 'node_started', {}),
];

function p0RunPathArtifacts() {
  const noteText = JSON.stringify(NOTE, null, 2);
  return [
    {
      id: 'p0rp-note-art',
      runId: 'p0-run-path-1',
      nodeId: 'p0rp-note',
      attempt: 1,
      type: 'json',
      summary: '小红书文案',
      storageUri: 'sl://local/p0-fixtures/note.json',
      sizeBytes: Buffer.byteLength(noteText),
      origin: 'run',
      key: 'run-path-note',
    },
    ...[1, 2, 3].map((index) => ({
      id: `p0rp-cover-art-${index}`,
      runId: 'p0-run-path-1',
      nodeId: 'p0rp-cover-out',
      attempt: 1,
      type: 'image',
      summary: `封面配图 ${index}`,
      storageUri: `sl://local/p0-fixtures/cover-${index}.png`,
      sizeBytes: PNG.length,
      origin: 'run',
      key: `run-path-cover-${index}`,
    })),
    {
      id: 'p0rp-fail-art',
      runId: 'p0-run-path-1',
      nodeId: 'p0rp-fail-out',
      attempt: 1,
      type: 'image',
      summary: '失败的封面配图',
      storageUri: 'sl://local/p0-fixtures/cover-3.png',
      sizeBytes: PNG.length,
      origin: 'run',
      key: 'run-path-fail',
    },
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
  await sql`
    delete from browser_profiles
    where workspace_id = ${WORKSPACE_ID} and profile_key = ${PROFILE_KEY}
  `;
  await rm(FIXTURE_STORAGE, { recursive: true, force: true });
}

async function backupCredentials(sql) {
  try {
    await readFile(BACKUP_PATH, 'utf8');
    return false;
  } catch {
    // No backup yet: this is the first seed since the last clean.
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
 * Make the image role resolve to null without changing agent / fast_text.
 *
 * The resolver treats an empty ciphertext as "saved without a key", which is exactly the
 * state the missing-image preflight and the template badge need to render. A row is updated
 * rather than deleted because a deleted row would fall back to the environment's image key
 * and report ready again.
 */
async function disableImageCredential(sql) {
  const rows = await sql`
    select provider from provider_credentials
    where workspace_id = ${WORKSPACE_ID} and provider = 'image'
    limit 1
  `;
  if (rows.length > 0) {
    await sql`
      update provider_credentials
      set api_key_ciphertext = '', updated_at = now()
      where workspace_id = ${WORKSPACE_ID} and provider = 'image'
    `;
    return;
  }
  await sql`
    insert into provider_credentials
      (workspace_id, provider, protocol, base_url, api_key_ciphertext, default_model,
       inherit_agent, advanced_params_json, updated_at)
    values
      (${WORKSPACE_ID}, 'image', 'openai', ${process.env.SECONDLOOP_LLM_BASE_URL ?? ''},
       '', ${process.env.SECONDLOOP_IMAGE_MODEL ?? 'gpt-image-2'}, false, '{}'::jsonb, now())
  `;
}

async function seedBrowserProfile(sql) {
  await sql`
    insert into browser_profiles
      (id, workspace_id, owner_actor_id, profile_key, display_name, start_url,
       allowed_domains, status, state_version, created_at, updated_at)
    values
      (${'p0-needs-login-profile'}, ${WORKSPACE_ID}, ${ACTOR_ID}, ${PROFILE_KEY},
       ${'小红书发布账号'}, ${'https://creator.xiaohongshu.com/'},
       ${sql.json(['creator.xiaohongshu.com', 'xiaohongshu.com'])},
       ${'pending_login'}, 1, now(), now())
  `;
}

async function writeStorage() {
  await mkdir(FIXTURE_STORAGE, { recursive: true });
  for (const index of [1, 2, 3]) {
    await writeFile(join(FIXTURE_STORAGE, `cover-${index}.png`), PNG);
  }
  await writeFile(join(FIXTURE_STORAGE, 'note.json'), JSON.stringify(NOTE, null, 2) + '\n', 'utf8');
}

async function insertWorkflow(sql, graphId, name, graph, positions, revision, updatedAt) {
  await sql`
    insert into workflows (workspace_id, graph_id, name, created_at, updated_at)
    values (${WORKSPACE_ID}, ${graphId}, ${name}, now(), ${updatedAt})
  `;
  await sql`
    insert into workbench_drafts
      (workspace_id, graph_id, graph, blackboard, positions, revision, undo_seq, updated_at)
    values
      (${WORKSPACE_ID}, ${graphId}, ${sql.json(graph)},
       ${sql.json(emptyBlackboard())}, ${sql.json(positions)},
       ${revision}, 0, now())
  `;
}

async function insertRun(sql, run, graph, blackboard, createdAt, status, graphVersion) {
  await sql`
    insert into runs
      (id, workspace_id, graph_id, graph_version, graph_snapshot, blackboard_snapshot,
       start_node_ids, base_run_id, status, created_at, updated_at)
    values
      (${run}, ${WORKSPACE_ID}, ${graph.graphId}, ${graphVersion},
       ${sql.json(graph)}, ${sql.json(blackboard)},
       null, null, ${status}, ${createdAt}, ${createdAt})
  `;
}

async function insertArtifacts(sql, rows) {
  for (const row of rows) {
    await sql`
      insert into artifacts
        (id, workspace_id, run_id, node_id, attempt, input_hash, type, summary,
         storage_uri, size_bytes, manifest_uri, preview_meta, origin, created_at)
      values
        (${row.id}, ${WORKSPACE_ID}, ${row.runId}, ${row.nodeId}, ${row.attempt},
         ${inputHash(row.key)}, ${row.type}, ${row.summary}, ${row.storageUri},
         ${row.sizeBytes}, null, null, ${row.origin}, now())
    `;
  }
}

async function insertEvents(sql, events) {
  for (const item of events) {
    await sql`
      insert into canvas_events (run_id, seq, node_id, attempt, ts, kind, payload)
      values
        (${item.runId}, ${item.seq}, ${item.nodeId}, ${item.attempt},
         ${BigInt(Date.now() + item.seq)}, ${item.kind}, ${sql.json(item.payload)})
    `;
  }
}

async function seed(sql) {
  const backedUp = await backupCredentials(sql);
  await ensureWorkspace(sql);
  await deleteFixtureRows(sql);
  await disableImageCredential(sql);
  await seedBrowserProfile(sql);
  await writeStorage();

  const now = Date.now();
  const empty = emptyBlackboard();

  await insertWorkflow(sql, 'p0-empty', '空白画布（P0 验收）', emptyGraph('p0-empty'), {}, 1, new Date(now - 4 * 60_000));
  await insertWorkflow(
    sql,
    'p0-preflight',
    '运行前检查（P0 验收）',
    p0PreflightGraph(),
    POSITIONS['p0-preflight'],
    1,
    new Date(now - 3 * 60_000),
  );
  const runPathGraph = p0RunPathGraph();
  await insertWorkflow(
    sql,
    'p0-run-path',
    '运行态全景（P0 验收）',
    runPathGraph,
    POSITIONS['p0-run-path'],
    1,
    new Date(now - 2 * 60_000),
  );
  const diffGraph = p0DiffGraph();
  await insertWorkflow(
    sql,
    'p0-diff',
    'AI 改动双态（P0 验收）',
    diffGraph,
    POSITIONS['p0-diff'],
    2,
    new Date(now - 60_000),
  );

  const runPathCreated = new Date(now - 5 * 60_000);
  await insertRun(sql, 'p0-run-path-1', runPathGraph, empty, runPathCreated, 'running', 1);
  await insertArtifacts(sql, p0RunPathArtifacts());
  await insertEvents(sql, RUN_PATH_EVENTS);

  await insertRun(sql, 'p0-diff-run-old', diffGraph, empty, new Date(now - 2 * 60 * 60_000), 'succeeded', 1);
  await insertRun(sql, 'p0-diff-run-1', diffGraph, empty, new Date(now - 5 * 60_000), 'running', 1);
  await insertEvents(sql, DIFF_EVENTS);

  return { backedUp };
}

function printSeedSummary({ backedUp }) {
  const base = 'http://127.0.0.1:5174';
  console.log('p0 fixtures seeded');
  console.log(`  database: ${DATABASE_URL}`);
  console.log(`  workspace: ${WORKSPACE_ID}`);
  console.log(`  storage:   ${FIXTURE_STORAGE}`);
  console.log('');
  console.log('Scenarios:');
  for (const graphId of GRAPHS) {
    console.log(`  ${graphId.padEnd(14)} ${base}/?graph=${graphId}`);
  }
  console.log('');
  console.log('Fixed ids:');
  console.log('  p0-run-path run: p0-run-path-1 (cache hit + 3 images + failed + running + pruned + 2 pending approvals)');
  console.log('  p0-diff run:     p0-diff-run-1 (running snapshot), p0-diff-run-old (finished, for the disabled hint)');
  console.log(`  browser profile: ${PROFILE_KEY} / 小红书发布账号 (pending_login)`);
  console.log('');
  console.log('Prerequisites:');
  console.log('  1. Start the stack: pixi run dev-local  (open http://127.0.0.1:5174)');
  console.log('  2. Agent and fast-text credentials must be configured; the seed only clears the image key.');
  console.log('  3. For p0-diff-dual-mode, run .ux-audit/mock-provider.mjs and point Agent / fast-text / image');
  console.log('     Base URLs at http://127.0.0.1:4599/v1 in 设置, otherwise the chat calls the real model.');
  console.log('');
  console.log(
    backedUp
      ? `  Provider credentials backed up to ${BACKUP_PATH}`
      : `  Provider credentials backup already existed at ${BACKUP_PATH} (not overwritten)`,
  );
  console.log('  Image channel is temporarily keyless so preflight/template readiness show 「缺生图渠道」.');
  console.log('');
  console.log('Cleanup:');
  console.log('  node .ux-audit/p0-fixtures.mjs clean');
}

async function clean(sql) {
  await deleteFixtureRows(sql);
  const restored = await restoreCredentials(sql);
  console.log('p0 fixtures cleaned');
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
  console.log(`Usage: node .ux-audit/p0-fixtures.mjs <command>

Commands:
  seed        Create the four p0-* workflows, p0-run-path-1 and the two p0-diff runs.
              Also writes three PNG fixtures under .secondloop/storage/p0-fixtures and
              backs up provider_credentials before clearing the image key.
  clean       Remove every fixture row, delete the three PNGs, and restore the backed-up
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
  console.error('p0 fixtures failed:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await sql.end({ timeout: 5 }).catch(() => {});
}
