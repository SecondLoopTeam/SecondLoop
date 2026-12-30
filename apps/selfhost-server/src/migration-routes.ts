import { createHash, randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { Hono, type Context } from 'hono';
import { and, desc, eq, isNotNull } from 'drizzle-orm';
import {
  approvals,
  artifacts as artifactsTable,
  runs,
  sandboxResults,
} from '@secondloop/db/schema';
import type {
  BlackboardSnapshot,
  CanvasStreamEvent,
  EnvironmentVariableMeta,
  GraphIR,
  GraphMutation,
  ImportWorkflowResult,
  McpAgenticPreflightInput,
  McpPreflightInput,
  McpPreflightServerMount,
  McpPreflightServerState,
  McpPreflightStep,
  McpPreflightToolState,
  ModelView,
  ProviderView,
  RunMcpSnapshotV1,
  RunModelCatalog,
  RunModelCatalogEntry,
  ModelReadiness,
  ModelReadySet,
  StartRunModelOverrides,
  StepNode,
  TypeDiagnostic,
  WorkflowSummary,
} from '@secondloop/core';
import {
  applyModelOverridesToSteps,
  computeBlackboardContentHash,
  evaluateAgenticMcpAvailability,
  evaluateMcpPreflight,
  evaluateModelPreflight,
  evaluateMissingEnvBindings,
  isArtifactNode,
  MEDIA_EXTENSIONS,
  mcpToolSchemaSignature,
  normalizeBlackboard,
  validateGraph,
  validateTypes,
} from '@secondloop/core';
import {
  createSecretPlaceholders,
  importSecretValue,
  importSecretsFromFile,
  scrubAnyRunText,
  scrubRunText,
  scrubRunValue,
  SecretBlindImportError,
} from '@secondloop/adapters-selfhost';
import { loadSkillManifest } from '@secondloop/skill-runner';
import type { Dependencies } from './deps.js';
import type { MigrationChannel } from './migration-channel.js';
import {
  MigrationChannelClosedError,
  MigrationTrialCircuitOpenError,
} from './migration-channel.js';
import { buildMigrationGuideResponse } from './migration-guide.js';
import {
  abortRunById,
  applyAccountSelections,
  applyEntryInputs,
  encodeEntryBody,
  failureReasonFromEvents,
  validateAccountSelections,
} from './routes.js';
import {
  DraftMissing,
  RevisionConflict,
  assertScriptsPassStaticGates,
  loadEnvironmentAndAccountSummaries,
  mutateDraft,
  reconcileSecretFilled,
  validateBlackboardForStore,
} from './workbench-routes.js';
import {
  WorkflowImportError,
  planWorkflowImport,
} from './workflow-export.js';
import { SkillEvolutionGateError } from './skill-evolve-guard.js';
import {
  findForbiddenAgentPayload,
  validateEnvBindingKinds,
  validateProposalAccountBindings,
  validateStepConfigForAgent,
} from './graph-mutation-contract.js';
import { summarizeBrowserAccounts } from './agent.js';
import { listSkills } from './skills.js';
import { deriveRunModelStepNeeds } from './run-graph-helpers.js';
import {
  checkpointStatus,
  deriveArtifactNodeState,
  deriveRunStatus,
  effectiveCheckpointWaits,
  entryArtifactIdSet,
  hasOwnTerminalEvent,
  stateFromEvents,
  stateFromProducedArtifacts,
} from './run-status.js';

/**
 * Loopback migration API (Issue #204).
 *
 * Mounted by main.ts under `/api/migration` only in loopback mode. Every request is
 * authenticated exclusively by the in-memory bearer token (never cookies, query params or
 * signing-secret-derived tokens), and the network boundary pins the exact Host header and
 * same-origin Origin. No delete/public-skill-write/model/MCP/proxy/reveal/login-state routes
 * exist here; unknown paths/methods return structured 404 JSON.
 */

type ErrorStatus = 400 | 401 | 403 | 404 | 409 | 413 | 415 | 422 | 429 | 500 | 503;

export interface MigrationRoutesOptions {
  getPort: () => number | null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function jsonError(
  c: Context,
  status: ErrorStatus,
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
): Response {
  const body = {
    code,
    message,
    error: code,
    detail: { code, message, ...extra },
    ...extra,
  };
  return c.json(body, status);
}

function isoDate(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string' && value !== '') return value;
  return new Date(0).toISOString();
}

function isJsonContentType(header: string | undefined): boolean {
  if (header === undefined) return false;
  const media = header.split(';')[0]?.trim().toLowerCase() ?? '';
  return media === 'application/json';
}

const BOM_HINT =
  '请求体包含 UTF-8 BOM。请以无 BOM 的 UTF-8 保存并发送（Windows PowerShell 5.1 请用 curl.exe --data-binary @body.json，或 [System.Text.Encoding]::UTF8.GetBytes(...) 生成字节请求体）。';
const JSON_SYNTAX_HINT =
  '请求体不是合法 JSON。请检查多余逗号、未转义引号/换行和括号配对，并使用 UTF-8 无 BOM 编码发送。';

type JsonReadResult =
  | { ok: true; body: Record<string, unknown> }
  | { ok: false; response: Response };

async function readJsonBody(c: Context): Promise<JsonReadResult> {
  if (!isJsonContentType(c.req.header('content-type'))) {
    return {
      ok: false,
      response: jsonError(
        c,
        415,
        'unsupported_media_type',
        '写请求必须使用 Content-Type: application/json',
      ),
    };
  }
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await c.req.raw.arrayBuffer());
  } catch {
    return {
      ok: false,
      response: jsonError(c, 400, 'invalid_json', '无法读取请求体', { hint: JSON_SYNTAX_HINT }),
    };
  }
  // `Request.text()` follows the WHATWG UTF-8 decode algorithm and silently strips a leading
  // BOM, so inspect the raw bytes first; a BOM must be rejected rather than parsed.
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return {
      ok: false,
      response: jsonError(c, 400, 'invalid_json', '请求体包含 UTF-8 BOM', { hint: BOM_HINT }),
    };
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return {
      ok: false,
      response: jsonError(c, 400, 'invalid_json', '请求体不是合法 UTF-8 编码', {
        hint: '请求体包含非法 UTF-8 字节。请以 UTF-8 无 BOM 重新编码后发送，避免截断多字节字符或使用其他字符集。',
      }),
    };
  }
  if (text.length > 0 && text.charCodeAt(0) === 0xfeff) {
    return {
      ok: false,
      response: jsonError(c, 400, 'invalid_json', '请求体包含 UTF-8 BOM', { hint: BOM_HINT }),
    };
  }
  if (text.trim() === '') {
    return {
      ok: false,
      response: jsonError(c, 400, 'invalid_json', '请求体不能为空', { hint: JSON_SYNTAX_HINT }),
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {
      ok: false,
      response: jsonError(c, 400, 'invalid_json', 'JSON 语法错误', { hint: JSON_SYNTAX_HINT }),
    };
  }
  if (!isPlainRecord(parsed)) {
    return {
      ok: false,
      response: jsonError(c, 400, 'invalid_request', '请求体必须是 JSON 对象'),
    };
  }
  return { ok: true, body: parsed };
}

function booleanField(
  body: Record<string, unknown>,
  key: string,
): { ok: true; value?: boolean } | { ok: false } {
  const raw = body[key];
  if (raw === undefined) return { ok: true };
  if (typeof raw !== 'boolean') return { ok: false };
  return { ok: true, value: raw };
}

function nonNegativeIntField(
  body: Record<string, unknown>,
  key: string,
): { ok: true; value?: number } | { ok: false } {
  const raw = body[key];
  if (raw === undefined) return { ok: true };
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0) return { ok: false };
  return { ok: true, value: raw };
}

function stringField(
  body: Record<string, unknown>,
  key: string,
): { ok: true; value?: string } | { ok: false } {
  const raw = body[key];
  if (raw === undefined) return { ok: true };
  if (typeof raw !== 'string') return { ok: false };
  return { ok: true, value: raw };
}

const CREDENTIAL_KEYS = new Set([
  'apikey',
  'api_key',
  'api-key',
  'baseurl',
  'base_url',
  'base-url',
  'authorization',
  'password',
  'secret',
  'token',
  'access_token',
  'refreshtoken',
  'refresh_token',
]);

function stripCredentialFields<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => stripCredentialFields(item)) as unknown as T;
  }
  if (!isPlainRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (CREDENTIAL_KEYS.has(key.toLowerCase())) continue;
    out[key] = stripCredentialFields(item);
  }
  return out as unknown as T;
}

function summarizeMigrationEnvironmentVariables(
  variables: readonly EnvironmentVariableMeta[],
): Array<Record<string, unknown>> {
  return variables.map((variable) => ({
    key: variable.key,
    kind: variable.kind,
    status: variable.status,
    filled: variable.filled,
    ...(typeof variable.description === 'string' ? { description: variable.description } : {}),
    referencedWorkflowCount: variable.referencedWorkflows?.length ?? 0,
    version: typeof variable.version === 'number' ? variable.version : 0,
  }));
}

function emptyGraph(graphId: string): GraphIR {
  return { graphId, version: 1, nodes: [], edges: [], blackboardSchemaVersion: 1 };
}

function emptyBlackboard(): BlackboardSnapshot {
  return {
    version: 1,
    contentHash: computeBlackboardContentHash({}, {}),
    entries: {},
    assetUris: {},
  };
}

function stepCountOf(graph: GraphIR): number {
  return graph.nodes.filter((node) => node.nodeType === 'step').length;
}

/* ------------------------------- Import shape/gate helpers (mirrors #203 gates) ------------------------------ */

function validateImportedDataTypeShape(value: unknown, path: string): string | null {
  if (!isPlainRecord(value)) return `${path} 必须是对象`;
  if (typeof value['media'] !== 'string' || value['media'].trim() === '') {
    return `${path}.media 必须是非空字符串`;
  }
  if (value['cardinality'] !== 'single' && value['cardinality'] !== 'list') {
    return `${path}.cardinality 必须是 single 或 list`;
  }
  if (value['requiredFields'] !== undefined && !isPlainRecord(value['requiredFields'])) {
    return `${path}.requiredFields 必须是对象`;
  }
  const mediaConstraints = value['mediaConstraints'];
  if (mediaConstraints !== undefined) {
    if (!isPlainRecord(mediaConstraints)) return `${path}.mediaConstraints 必须是对象`;
    if (
      mediaConstraints['aspectRatio'] !== undefined &&
      typeof mediaConstraints['aspectRatio'] !== 'string'
    ) {
      return `${path}.mediaConstraints.aspectRatio 必须是字符串`;
    }
    if (
      mediaConstraints['mimeTypes'] !== undefined &&
      !Array.isArray(mediaConstraints['mimeTypes'])
    ) {
      return `${path}.mediaConstraints.mimeTypes 必须是数组`;
    }
  }
  if (value['elementType'] !== undefined) {
    return validateImportedDataTypeShape(value['elementType'], `${path}.elementType`);
  }
  return null;
}

function validateImportedGraphShape(rawExport: unknown): string | null {
  if (!isPlainRecord(rawExport)) return null;
  const graphRaw = rawExport['graph'];
  if (!isPlainRecord(graphRaw)) return null;
  const nodesRaw = graphRaw['nodes'];
  if (!Array.isArray(nodesRaw)) return null;
  const edgesRaw = graphRaw['edges'];
  if (edgesRaw !== undefined && !Array.isArray(edgesRaw)) {
    return 'graph.edges 必须是数组';
  }
  for (let index = 0; index < nodesRaw.length; index += 1) {
    const node = nodesRaw[index];
    const where = `graph.nodes[${String(index)}]`;
    if (!isPlainRecord(node)) return `${where} 必须是对象`;
    const nodeId = node['id'];
    if (typeof nodeId !== 'string' || nodeId.trim() === '') {
      return `${where}.id 必须是非空字符串`;
    }
    const nodeType = node['nodeType'];
    if (nodeType !== 'artifact' && nodeType !== 'step') {
      return `${where}.nodeType 必须是 artifact 或 step`;
    }
    if (nodeType === 'artifact') {
      const dataTypeError = validateImportedDataTypeShape(
        node['dataType'],
        `节点「${nodeId}」的 dataType`,
      );
      if (dataTypeError !== null) return dataTypeError;
      continue;
    }
    for (const side of ['inputs', 'outputs'] as const) {
      const ports = node[side];
      if (!Array.isArray(ports)) {
        return `节点「${nodeId}」的 ${side} 必须是数组`;
      }
      for (let portIndex = 0; portIndex < ports.length; portIndex += 1) {
        const port = ports[portIndex];
        if (!isPlainRecord(port)) {
          return `节点「${nodeId}」的 ${side}[${String(portIndex)}] 必须是对象`;
        }
        if (typeof port['slot'] !== 'string') {
          return `节点「${nodeId}」的 ${side}[${String(portIndex)}].slot 必须是字符串`;
        }
        const dataTypeError = validateImportedDataTypeShape(
          port['dataType'],
          `节点「${nodeId}」的 ${side}[${String(portIndex)}].dataType`,
        );
        if (dataTypeError !== null) return dataTypeError;
      }
    }
  }
  if (edgesRaw !== undefined) {
    for (let index = 0; index < edgesRaw.length; index += 1) {
      const edge = edgesRaw[index];
      const where = `graph.edges[${String(index)}]`;
      if (!isPlainRecord(edge)) return `${where} 必须是对象`;
      for (const field of ['id', 'source', 'target', 'slot', 'direction', 'kind'] as const) {
        const value = edge[field];
        if (typeof value !== 'string' || value === '') {
          return `${where}.${field} 必须是非空字符串`;
        }
      }
    }
  }
  return null;
}

const IMPORT_CREDENTIAL_KEY_PATTERN =
  /^(api[-_]?(?:key|token)|access[-_]?token|secret[-_]?key|authorization|proxy[-_]?authorization|x-api-key|password|token)$/i;

function findHardcodedCredentialField(
  value: unknown,
  path = '$',
  seen = new WeakSet<object>(),
): string | null {
  if (value === null || typeof value !== 'object') return null;
  if (seen.has(value)) return null;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const hit = findHardcodedCredentialField(value[index], `${path}[${String(index)}]`, seen);
      if (hit !== null) return hit;
    }
    return null;
  }
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (
      IMPORT_CREDENTIAL_KEY_PATTERN.test(key) &&
      ((typeof item === 'string' && item.trim() !== '' && !item.includes('{{')) ||
        typeof item === 'number' ||
        typeof item === 'boolean')
    ) {
      return `${path}.${key}`;
    }
    const nested = findHardcodedCredentialField(item, `${path}.${key}`, seen);
    if (nested !== null) return nested;
  }
  return null;
}

async function verifyImportedSecretRefs(
  deps: Dependencies,
  blackboard: BlackboardSnapshot,
): Promise<string | null> {
  const entries = Object.entries(blackboard.secretRefs ?? {});
  if (entries.length === 0) return null;
  const vault = deps.secretVault;
  if (vault === undefined) {
    return `导入文件包含共享密钥指针（${entries
      .map(([key]) => key)
      .join('、')}），但当前工作区无法验证这些密钥引用`;
  }
  for (const [key, ref] of entries) {
    const description = await vault
      .describe(deps.config.workspaceId, ref.vaultId)
      .catch(() => null);
    if (description === null) {
      return `导入的共享密钥「${key}」指向未在当前工作区验证的密钥引用`;
    }
    if (ref.filled === true && description.filled !== true) {
      return `导入的共享密钥「${key}」在当前工作区尚未填写`;
    }
  }
  return null;
}

/* ------------------------------------------- Run helpers ------------------------------------------- */

async function safeRows<T>(query: PromiseLike<T[]>): Promise<T[]> {
  try {
    return await query;
  } catch {
    return [];
  }
}

interface ChainRunLite {
  id: string;
  graphId: string;
  baseRunId: string | null;
  status: string;
  createdAt: string;
}

function normalizeChainRun(row: Record<string, unknown>): ChainRunLite | null {
  const id = typeof row['id'] === 'string' ? row['id'] : '';
  if (id === '') return null;
  return {
    id,
    graphId: typeof row['graphId'] === 'string' ? row['graphId'] : String(row['graphId'] ?? ''),
    baseRunId:
      typeof row['baseRunId'] === 'string' && row['baseRunId'] !== ''
        ? row['baseRunId']
        : null,
    status: typeof row['status'] === 'string' ? row['status'] : 'queued',
    createdAt: isoDate(row['createdAt']),
  };
}

async function loadChain(deps: Dependencies, target: ChainRunLite): Promise<{
  rootRunId: string;
  latestRunId: string;
  chainRunIds: string[];
  chainRuns: ChainRunLite[];
  depths: ReadonlyMap<string, number>;
  adjacency: Array<{ parentRunId: string; child: ChainRunLite }>;
}> {
  const workspaceId = deps.config.workspaceId;
  const targetGraphId = target.graphId;
  const allRows = await safeRows<Record<string, unknown>>(
    deps.db
      .select()
      .from(runs)
      .where(eq(runs.workspaceId, workspaceId)) as unknown as PromiseLike<
      Record<string, unknown>[]
    >,
  );
  const byId = new Map<string, ChainRunLite>();
  for (const raw of allRows) {
    const row = normalizeChainRun(raw);
    // Strictly stay inside the target graph: a stray `baseRunId` edge from another graph must
    // never pull foreign runs into this trace chain.
    if (row !== null && row.graphId === targetGraphId) byId.set(row.id, row);
  }
  byId.set(target.id, target);
  const refreshTarget = byId.get(target.id);
  if (refreshTarget !== undefined && refreshTarget.graphId === targetGraphId) {
    byId.set(target.id, { ...refreshTarget, status: target.status, createdAt: target.createdAt });
  }

  if (byId.size <= 1) {
    // Test doubles / unusual stores may only answer targeted queries. Walk ancestors and
    // immediate children (always pinned to the same graphId) so a resumed child still joins.
    const seen = new Set<string>([target.id]);
    let cursor = target.baseRunId;
    while (cursor !== null && !seen.has(cursor)) {
      seen.add(cursor);
      const parentRows = await safeRows<Record<string, unknown>>(
        deps.db
          .select()
          .from(runs)
          .where(
            and(
              eq(runs.id, cursor),
              eq(runs.workspaceId, workspaceId),
              eq(runs.graphId, targetGraphId),
            ),
          )
          .limit(1) as unknown as PromiseLike<Record<string, unknown>[]>,
      );
      const parent = parentRows[0] === undefined ? null : normalizeChainRun(parentRows[0]);
      if (parent === null || parent.graphId !== targetGraphId) break;
      byId.set(parent.id, parent);
      cursor = parent.baseRunId;
    }
    const queue = [target.id];
    const expanded = new Set<string>();
    while (queue.length > 0) {
      const parentId = queue.shift()!;
      if (expanded.has(parentId)) continue;
      expanded.add(parentId);
      const childRows = await safeRows<Record<string, unknown>>(
        deps.db
          .select()
          .from(runs)
          .where(
            and(
              eq(runs.workspaceId, workspaceId),
              eq(runs.graphId, targetGraphId),
              eq(runs.baseRunId, parentId),
            ),
          ) as unknown as PromiseLike<Record<string, unknown>[]>,
      );
      for (const raw of childRows) {
        const child = normalizeChainRun(raw);
        if (child === null || child.graphId !== targetGraphId || byId.has(child.id)) continue;
        byId.set(child.id, child);
        queue.push(child.id);
      }
    }
  }

  let root = target;
  const seenAncestors = new Set<string>([root.id]);
  while (root.baseRunId !== null) {
    const parent = byId.get(root.baseRunId);
    if (
      parent === undefined ||
      parent.graphId !== targetGraphId ||
      seenAncestors.has(parent.id)
    ) {
      break;
    }
    seenAncestors.add(parent.id);
    root = parent;
  }

  const childrenByParent = new Map<string, ChainRunLite[]>();
  for (const run of byId.values()) {
    if (run.baseRunId === null) continue;
    if (run.graphId !== targetGraphId) continue;
    const parent = byId.get(run.baseRunId);
    if (parent === undefined || parent.graphId !== targetGraphId) continue;
    const list = childrenByParent.get(run.baseRunId);
    if (list === undefined) childrenByParent.set(run.baseRunId, [run]);
    else list.push(run);
  }
  for (const list of childrenByParent.values()) {
    list.sort((left, right) => {
      const time = left.createdAt.localeCompare(right.createdAt);
      return time !== 0 ? time : left.id.localeCompare(right.id);
    });
  }

  const ordered: ChainRunLite[] = [];
  const seen = new Set<string>();
  const depths = new Map<string, number>();
  const queue: Array<{ run: ChainRunLite; depth: number }> = [{ run: root, depth: 0 }];
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (seen.has(current.run.id)) continue;
    seen.add(current.run.id);
    depths.set(current.run.id, current.depth);
    ordered.push(current.run);
    for (const child of childrenByParent.get(current.run.id) ?? []) {
      if (!seen.has(child.id)) queue.push({ run: child, depth: current.depth + 1 });
    }
  }
  const adjacency: Array<{ parentRunId: string; child: ChainRunLite }> = [];
  for (const run of ordered) {
    if (run.baseRunId === null) continue;
    if (!seen.has(run.baseRunId)) continue;
    adjacency.push({ parentRunId: run.baseRunId, child: run });
  }
  const chainRunIds = ordered.map((run) => run.id);
  let latest = ordered[0]!;
  let latestDepth = depths.get(latest.id) ?? 0;
  for (const run of ordered) {
    const depth = depths.get(run.id) ?? 0;
    const newer =
      depth > latestDepth ||
      (depth === latestDepth &&
        (run.createdAt.localeCompare(latest.createdAt) > 0 ||
          (run.createdAt === latest.createdAt && run.id.localeCompare(latest.id) > 0)));
    if (newer) {
      latest = run;
      latestDepth = depth;
    }
  }
  return {
    rootRunId: root.id,
    latestRunId: ordered.length === 0 ? root.id : latest.id,
    chainRunIds,
    chainRuns: ordered,
    depths,
    adjacency,
  };
}

function deriveNodeViews(params: {
  deps: Dependencies;
  runId: string;
  graph: GraphIR;
  events: readonly CanvasStreamEvent[];
  approvalRows: readonly { nodeId: string; attempt: number; itemKey?: string }[];
  artifactRows: readonly Record<string, unknown>[];
  sandboxRows: readonly Record<string, unknown>[];
  storedStatus: string;
}): {
  nodeViews: Array<Record<string, unknown>>;
  stepViews: Array<Record<string, unknown>>;
  stateByNode: Map<string, string>;
  status: ReturnType<typeof deriveRunStatus>;
} {
  const { deps, runId, graph, events, approvalRows, artifactRows, sandboxRows } = params;
  const entryIds = entryArtifactIdSet(graph);
  const artifactNodeIds = new Set(
    artifactRows
      .filter((row) => row['invalidated'] !== true && typeof row['nodeId'] === 'string')
      .map((row) => row['nodeId'] as string),
  );
  const producersByArtifact = new Map<string, string[]>();
  for (const edge of graph.edges) {
    if (edge.direction !== 'step_to_artifact' || edge.kind !== 'data') continue;
    const list = producersByArtifact.get(edge.target);
    if (list === undefined) producersByArtifact.set(edge.target, [edge.source]);
    else list.push(edge.source);
  }

  const artifactStateById = new Map<string, string>();
  for (const node of graph.nodes) {
    if (!isArtifactNode(node)) continue;
    const { awaiting, answered } = checkpointStatus(events, approvalRows, node.id);
    const producerNodeIds = producersByArtifact.get(node.id);
    artifactStateById.set(
      node.id,
      deriveArtifactNodeState({
        events,
        nodeId: node.id,
        awaiting,
        answered,
        hasRecordedArtifact: artifactNodeIds.has(node.id),
        isEntry: entryIds.has(node.id),
        approvals: approvalRows,
        ...(producerNodeIds === undefined ? {} : { producerNodeIds }),
      }),
    );
  }

  const stateByNode = new Map<string, string>();
  for (const node of graph.nodes) {
    const { awaiting, answered } = checkpointStatus(events, approvalRows, node.id);
    const ownEvents = events.filter((event) => event.nodeId === node.id);
    if (!isArtifactNode(node) && !hasOwnTerminalEvent(events, node.id)) {
      const producedStates = graph.edges
        .filter(
          (edge) =>
            edge.source === node.id &&
            edge.direction === 'step_to_artifact' &&
            edge.kind === 'data',
        )
        .map((edge) => artifactStateById.get(edge.target))
        .filter((value): value is string => value !== undefined);
      if (producedStates.length > 0) {
        stateByNode.set(node.id, stateFromProducedArtifacts(producedStates, ownEvents));
        continue;
      }
    }
    if (isArtifactNode(node)) {
      stateByNode.set(node.id, artifactStateById.get(node.id) ?? 'queued');
      continue;
    }
    stateByNode.set(
      node.id,
      stateFromEvents(events, node.id, awaiting, answered, artifactNodeIds.has(node.id)),
    );
  }

  const states = graph.nodes.map((node) => stateByNode.get(node.id) ?? 'queued');
  const status = deriveRunStatus(params.storedStatus, states);

  const pendingWaits = effectiveCheckpointWaits(events, approvalRows, {
    terminalRun: status === 'succeeded' || status === 'failed' || status === 'aborted',
  });

  const sandboxByNode = new Map<string, Record<string, unknown>[]>();
  for (const row of sandboxRows) {
    const nodeId = typeof row['nodeId'] === 'string' ? row['nodeId'] : '';
    if (nodeId === '') continue;
    const list = sandboxByNode.get(nodeId);
    if (list === undefined) sandboxByNode.set(nodeId, [row]);
    else list.push(row);
  }

  const scrubText = (text: string): string => scrubAnyRunText(scrubRunText(runId, text));

  const nodeViews = graph.nodes.map((node) => {
    const nodeEvents = events.filter((event) => event.nodeId === node.id);
    const nodeSandbox = sandboxByNode.get(node.id) ?? [];
    const attempts = [
      1,
      ...nodeEvents.map((event) => event.attempt ?? 1),
      ...nodeSandbox
        .map((row) => (typeof row['attempt'] === 'number' ? row['attempt'] : 1))
        .filter((attempt) => Number.isFinite(attempt)),
    ];
    const attempt = Math.max(...attempts);
    const rawError =
      failureReasonFromEvents(events, node.id) ??
      [...nodeSandbox]
        .reverse()
        .map((row) => (typeof row['error'] === 'string' ? row['error'] : undefined))
        .find((value) => value !== undefined && value !== '');
    const logs = nodeSandbox
      .map((row) => (typeof row['logs'] === 'string' ? row['logs'] : ''))
      .filter((text) => text !== '')
      .join('\n');
    const pendingHere = pendingWaits.filter((wait) => wait.nodeId === node.id);
    const waiting = pendingHere.length > 0;
    const view: Record<string, unknown> = {
      nodeId: node.id,
      nodeType: node.nodeType,
      label: node.label,
      state: stateByNode.get(node.id) ?? 'queued',
      attempt,
      ...(rawError === undefined || rawError === '' ? {} : { error: scrubText(rawError) }),
      ...(logs === '' ? {} : { logs: scrubText(logs) }),
      ...(waiting
        ? {
            awaitingApproval: {
              attempt: pendingHere[0]!.attempt,
              branchCandidates: [],
            },
            pendingCheckpointKind: (() => {
              const mark = pendingHere[0]!;
              const waitEvent = events.find(
                (candidate) =>
                  candidate.seq === mark.seq &&
                  candidate.nodeId === mark.nodeId &&
                  (candidate.attempt ?? 1) === mark.attempt,
              );
              const kind = waitEvent?.payload?.['checkpointKind'];
              return typeof kind === 'string' ? kind : mark.checkpointKind;
            })(),
          }
        : {}),
    };
    return view;
  });

  const stepViews = nodeViews.filter((node) => node['nodeType'] === 'step');
  return { nodeViews, stepViews, stateByNode, status };
}

interface PendingCheckpointView extends Record<string, unknown> {
  runId: string;
  nodeId: string;
  attempt: number;
}

function buildPendingCheckpoints(params: {
  runId: string;
  graph: GraphIR;
  events: readonly CanvasStreamEvent[];
  approvalRows: readonly { nodeId: string; attempt: number; itemKey?: string; decision?: string }[];
  terminalRun: boolean;
}): PendingCheckpointView[] {
  const { runId, graph, events, approvalRows, terminalRun } = params;
  const waits = effectiveCheckpointWaits(events, approvalRows, { terminalRun });
  const scrubText = (text: string): string => scrubAnyRunText(scrubRunText(runId, text));
  const out: PendingCheckpointView[] = [];
  for (const wait of waits) {
    const event = events.find(
      (candidate) =>
        candidate.seq === wait.seq &&
        candidate.nodeId === wait.nodeId &&
        (candidate.attempt ?? 1) === wait.attempt,
    );
    const payload = scrubRunValue(runId, (event?.payload ?? {}) as Record<string, unknown>);
    const label = graph.nodes.find((node) => node.id === wait.nodeId)?.label;
    const checkpointKind =
      typeof payload['checkpointKind'] === 'string'
        ? scrubText(payload['checkpointKind'])
        : wait.checkpointKind;
    const checkpointId =
      typeof payload['checkpointId'] === 'string'
        ? scrubText(payload['checkpointId'])
        : wait.checkpointId;
    const reasonRaw =
      payload['reason'] ?? payload['stallReason'] ?? payload['message'] ?? payload['hint'];
    const reason = typeof reasonRaw === 'string' ? scrubText(reasonRaw) : undefined;
    const view: PendingCheckpointView = {
      runId,
      nodeId: wait.nodeId,
      attempt: wait.attempt,
      ...(wait.itemKey === undefined ? {} : { itemKey: wait.itemKey }),
      artifactNodeId: wait.nodeId,
      ...(checkpointKind === undefined ? {} : { checkpointKind }),
      ...(checkpointId === undefined ? {} : { checkpointId }),
      ...(label === undefined ? {} : { stepLabel: label }),
      ...(reason === undefined ? {} : { reason }),
    };
    for (const key of [
      'hint',
      'browserSessionId',
      'profileKey',
      'loginUrl',
      'currentUrl',
      'profileDisplayName',
      'siteDomain',
      'origin',
      'host',
      'protocol',
      'action',
      'targetSite',
      'intent',
      'elementSummary',
      'waitTimeoutSec',
      'deadlineAt',
    ] as const) {
      const value = payload[key];
      if (typeof value === 'string') view[key] = scrubText(value);
      else if (typeof value === 'number' || typeof value === 'boolean') view[key] = value;
    }
    out.push(view);
  }
  return out;
}

async function buildRunResponse(
  deps: Dependencies,
  channel: MigrationChannel,
  runId: string,
  generation: number,
): Promise<
  | { ok: false; status: ErrorStatus; code: string; message: string }
  | { ok: true; view: Record<string, unknown> }
> {
  const workspaceId = deps.config.workspaceId;
  const closedResult = {
    ok: false as const,
    status: 401 as const,
    code: 'channel_closed',
    message: '迁移通道已关闭或已重启，请重新启动通道并获取新令牌',
  };
  const ensureActive = (): typeof closedResult | null =>
    channel.isGenerationActive(generation) ? null : closedResult;

  const runRows = await safeRows<Record<string, unknown>>(
    deps.db
      .select()
      .from(runs)
      .where(and(eq(runs.id, runId), eq(runs.workspaceId, workspaceId)))
      .limit(1) as unknown as PromiseLike<Record<string, unknown>[]>,
  );
  const staleAfterRun = ensureActive();
  if (staleAfterRun !== null) return staleAfterRun;
  const row = runRows[0];
  if (row === undefined) {
    return { ok: false, status: 404, code: 'not_found', message: '运行不存在' };
  }
  const graphId = typeof row['graphId'] === 'string' ? row['graphId'] : '';
  if (!channel.allowsGraph(graphId)) {
    return {
      ok: false,
      status: 403,
      code: 'scope_forbidden',
      message: '该运行所在工作流超出当前迁移通道作用域',
    };
  }

  const graphRaw = row['graphSnapshot'];
  const graph: GraphIR = isPlainRecord(graphRaw)
    ? (graphRaw as unknown as GraphIR)
    : { graphId, version: 1, nodes: [], edges: [], blackboardSchemaVersion: 1 };
  const storedStatus = typeof row['status'] === 'string' ? row['status'] : 'queued';

  const [rawEvents, rawApprovals, rawSandbox, rawArtifacts] = await Promise.all([
    deps.eventBus.replayAfterSeq(runId, 0).catch(() => [] as CanvasStreamEvent[]),
    safeRows<Record<string, unknown>>(
      deps.db
        .select()
        .from(approvals)
        .where(eq(approvals.runId, runId)) as unknown as PromiseLike<Record<string, unknown>[]>,
    ),
    safeRows<Record<string, unknown>>(
      deps.db
        .select()
        .from(sandboxResults)
        .where(eq(sandboxResults.runId, runId)) as unknown as PromiseLike<Record<string, unknown>[]>,
    ),
    safeRows<Record<string, unknown>>(
      deps.db
        .select()
        .from(artifactsTable)
        .where(eq(artifactsTable.runId, runId)) as unknown as PromiseLike<
        Record<string, unknown>[]
      >,
    ),
  ]);
  const staleAfterEvents = ensureActive();
  if (staleAfterEvents !== null) return staleAfterEvents;
  const events = [...rawEvents].sort((left, right) => left.seq - right.seq);
  const approvalRows = rawApprovals.map((entry) => ({
    nodeId: typeof entry['nodeId'] === 'string' ? entry['nodeId'] : '',
    attempt: typeof entry['attempt'] === 'number' ? entry['attempt'] : 1,
    itemKey: typeof entry['itemKey'] === 'string' ? entry['itemKey'] : '',
    ...(typeof entry['decision'] === 'string' ? { decision: entry['decision'] } : {}),
  }));

  const derived = deriveNodeViews({
    deps,
    runId,
    graph,
    events,
    approvalRows,
    artifactRows: rawArtifacts,
    sandboxRows: rawSandbox,
    storedStatus,
  });

  const target: ChainRunLite = {
    id: runId,
    graphId,
    baseRunId:
      typeof row['baseRunId'] === 'string' && row['baseRunId'] !== ''
        ? row['baseRunId']
        : null,
    status: derived.status,
    createdAt: isoDate(row['createdAt']),
  };
  const chain = await loadChain(deps, target);
  const staleAfterChain = ensureActive();
  if (staleAfterChain !== null) return staleAfterChain;
  // Reconcile the whole tree atomically. The generation fence ensures a poll that raced with
  // stop()/restart() can never reinsert old active children into a new session.
  channel.syncChainSnapshot({
    generation,
    rootRunId: chain.rootRunId,
    graphId,
    targetRunId: runId,
    nodes: chain.chainRuns.map((run) => ({
      id: run.id,
      graphId: run.graphId,
      status: run.id === runId ? derived.status : run.status,
      depth: chain.depths.get(run.id) ?? 0,
    })),
    edges: chain.adjacency.map((edge) => ({
      parentRunId: edge.parentRunId,
      childRunId: edge.child.id,
    })),
  });

  const scrubText = (text: string): string => scrubAnyRunText(scrubRunText(runId, text));
  const traceEvents = events.map((event) => ({
    seq: event.seq,
    nodeId: event.nodeId,
    attempt: event.attempt,
    ...(event.itemKey === undefined || event.itemKey === '' ? {} : { itemKey: event.itemKey }),
    kind: event.kind,
    ts: event.ts,
    payload: scrubRunValue(runId, event.payload ?? {}),
  }));

  const artifacts = rawArtifacts.map((artifact) => ({
    artifactId: typeof artifact['id'] === 'string' ? artifact['id'] : '',
    nodeId: typeof artifact['nodeId'] === 'string' ? artifact['nodeId'] : '',
    attempt: typeof artifact['attempt'] === 'number' ? artifact['attempt'] : 1,
    type: typeof artifact['type'] === 'string' ? artifact['type'] : 'unknown',
    summary:
      typeof artifact['summary'] === 'string' ? scrubText(artifact['summary']) : '',
    sizeBytes: typeof artifact['sizeBytes'] === 'number' ? artifact['sizeBytes'] : 0,
    origin: typeof artifact['origin'] === 'string' ? artifact['origin'] : 'run',
    ...(typeof artifact['itemKey'] === 'string' && artifact['itemKey'] !== ''
      ? { itemKey: artifact['itemKey'] }
      : {}),
    partial: artifact['partial'] === true,
    invalidated: artifact['invalidated'] === true,
  }));

  const pendingCheckpoints = buildPendingCheckpoints({
    runId,
    graph,
    events,
    approvalRows,
    terminalRun:
      derived.status === 'succeeded' ||
      derived.status === 'failed' ||
      derived.status === 'aborted',
  });

  const failedErrors = graph.nodes
    .map((node) => failureReasonFromEvents(events, node.id))
    .filter((value): value is string => value !== undefined && value !== '');
  const sandboxErrors = rawSandbox
    .map((entry) => (typeof entry['error'] === 'string' ? entry['error'] : ''))
    .filter((value) => value !== '');
  const errorCandidate =
    derived.status === 'failed' || derived.status === 'aborted'
      ? (failedErrors.at(-1) ?? sandboxErrors.at(-1))
      : undefined;

  const view: Record<string, unknown> = {
    runId,
    graphId,
    status: derived.status,
    storedStatus,
    createdAt: isoDate(row['createdAt']),
    updatedAt: isoDate(row['updatedAt']),
    ...(target.baseRunId === null ? {} : { baseRunId: target.baseRunId }),
    nodes: derived.nodeViews,
    steps: derived.stepViews,
    artifacts,
    pendingCheckpoints,
    pendingApprovals: pendingCheckpoints,
    checkpoints: pendingCheckpoints,
    chain: {
      rootRunId: chain.rootRunId,
      latestRunId: chain.latestRunId,
      chainRunIds: chain.chainRunIds,
    },
    rootRunId: chain.rootRunId,
    latestRunId: chain.latestRunId,
    chainRunIds: chain.chainRunIds,
    trace: traceEvents,
    events: traceEvents,
    ...(errorCandidate === undefined ? {} : { error: scrubText(errorCandidate) }),
  };
  return { ok: true, view };
}

async function findActiveDescendantRunIds(
  deps: Dependencies,
  rootRunIds: readonly string[],
): Promise<string[]> {
  if (rootRunIds.length === 0) return [];
  const workspaceId = deps.config.workspaceId;
  const rows = await safeRows<Record<string, unknown>>(
    deps.db
      .select({
        id: runs.id,
        graphId: runs.graphId,
        baseRunId: runs.baseRunId,
        status: runs.status,
      })
      .from(runs)
      .where(eq(runs.workspaceId, workspaceId)) as unknown as PromiseLike<
      Record<string, unknown>[]
    >,
  );
  const byId = new Map<string, ChainRunLite>();
  const childrenByParent = new Map<string, ChainRunLite[]>();
  for (const raw of rows) {
    const row = normalizeChainRun(raw);
    if (row === null) continue;
    byId.set(row.id, row);
  }
  for (const row of byId.values()) {
    if (row.baseRunId === null) continue;
    const list = childrenByParent.get(row.baseRunId);
    if (list === undefined) childrenByParent.set(row.baseRunId, [row]);
    else list.push(row);
  }
  const active = new Set<string>();
  const visited = new Set<string>();
  for (const rootRunId of rootRunIds) {
    const root = byId.get(rootRunId);
    if (root === undefined) continue;
    const queue = [root];
    while (queue.length > 0) {
      const current = queue.shift()!;
      if (visited.has(current.id)) continue;
      visited.add(current.id);
      if (!isTerminalStatus(current.status)) active.add(current.id);
      for (const child of childrenByParent.get(current.id) ?? []) {
        if (child.graphId !== root.graphId) continue;
        if (!visited.has(child.id)) queue.push(child);
      }
    }
  }
  // Drop roots/descendants whose row appears terminal; active keys from the channel still abort
  // independently even if the DB query raced behind their terminal write.
  return Array.from(active);
}

function isTerminalStatus(status: string): boolean {
  return (
    status === 'succeeded' ||
    status === 'failed' ||
    status === 'aborted' ||
    status === 'cancelled' ||
    status === 'canceled' ||
    status === 'timed_out'
  );
}

class McpPreflightUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'McpPreflightUnavailableError';
  }
}

function graphHasMcpDependency(graph: GraphIR): boolean {
  for (const node of graph.nodes) {
    if (node.nodeType !== 'step') continue;
    if (node.kind === 'mcp' && node.mcp !== undefined) return true;
    if (node.kind === 'skill' && node.mcpServers !== undefined && node.mcpServers.length > 0) {
      return true;
    }
  }
  return false;
}

function withMcpProbeTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error('MCP 可达性探测超时'));
    }, timeoutMs);
    timer.unref?.();
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

async function loadStrictMigrationMcpPreflight(
  deps: Dependencies,
  graph: GraphIR,
  assertActive?: () => void,
): Promise<{ deterministic: McpPreflightInput | null; agentic: McpAgenticPreflightInput | null } | null> {
  const steps: McpPreflightStep[] = [];
  const mounts: McpPreflightServerMount[] = [];
  for (const node of graph.nodes) {
    if (node.nodeType !== 'step') continue;
    if (node.kind === 'mcp' && node.mcp !== undefined) {
      steps.push({
        nodeId: node.id,
        nodeLabel: node.label,
        serverId: node.mcp.serverId,
        toolName: node.mcp.toolName,
        arguments: node.mcp.arguments ?? {},
      });
      continue;
    }
    if (node.kind === 'skill' && node.mcpServers !== undefined && node.mcpServers.length > 0) {
      for (const mount of node.mcpServers) {
        mounts.push({
          nodeId: node.id,
          nodeLabel: node.label,
          serverId: mount.serverId,
          ...(mount.allowedTools === undefined ? {} : { allowedTools: [...mount.allowedTools] }),
        });
      }
    }
  }
  if (steps.length === 0 && mounts.length === 0) return null;
  const store = deps.mcpServerStore;
  const catalog = deps.mcpCatalog;
  if (store === undefined || catalog === undefined) {
    throw new McpPreflightUnavailableError('MCP 预检依赖不可用，无法确认工作流引用的 MCP 状态');
  }
  const workspaceId = deps.config.workspaceId;
  const serverIds = [
    ...new Set([...steps.map((step) => step.serverId), ...mounts.map((mount) => mount.serverId)]),
  ];
  const records = new Map<string, Awaited<ReturnType<typeof store.describe>> | null>();
  await Promise.all(
    serverIds.map(async (serverId) => {
      records.set(serverId, await store.describe(workspaceId, serverId));
    }),
  );
  assertActive?.();

  const environment = deps.environment;
  let filledEnvKeys: Set<string> | null = null;
  if (environment !== undefined && typeof environment.list === 'function') {
    const envMetas = await environment.list();
    assertActive?.();
    const list = Array.isArray(envMetas) ? envMetas : [];
    filledEnvKeys = new Set(
      list
        .filter((meta) => meta?.filled !== false && typeof meta?.key === 'string')
        .map((meta) => meta.key),
    );
  }
  const isVaultFilled = async (
    targetWorkspaceId: string,
    vaultId: string | undefined,
  ): Promise<boolean> => {
    if (vaultId === undefined || vaultId.trim() === '') return false;
    if (deps.secretVault === undefined) return false;
    const description = await deps.secretVault.describe(targetWorkspaceId, vaultId);
    return description?.filled === true;
  };
  const missingEnvByServer = new Map<string, string[]>();
  const missingCredentialsByServer = new Map<string, string[]>();
  for (const serverId of serverIds) {
    const record = records.get(serverId) ?? null;
    if (record === null) continue;
    const missingEnv: string[] = [];
    const missingCredentials: string[] = [];
    const headersRefs =
      record.config.transport === 'stdio' ? undefined : record.config.headersRefs;
    for (const slot of record.credentialRefs ?? []) {
      if (slot.slot.startsWith('env:')) {
        const key = slot.slot.slice('env:'.length);
        if (key === '') continue;
        if (slot.kind === 'vault') {
          const vaultFilled = await isVaultFilled(workspaceId, slot.vaultId);
          assertActive?.();
          if (!vaultFilled) missingEnv.push(key);
        } else {
          const sourceKey = slot.envKey ?? key;
          if (filledEnvKeys !== null && !filledEnvKeys.has(sourceKey)) {
            missingEnv.push(sourceKey);
          }
        }
        continue;
      }
      if (slot.slot.startsWith('header:')) {
        const headerName = slot.slot.slice('header:'.length);
        if (slot.kind === 'vault') {
          const vaultFilled = await isVaultFilled(workspaceId, slot.vaultId);
          assertActive?.();
          if (!vaultFilled) {
            missingCredentials.push(`请求头「${headerName}」`);
          }
        } else {
          const ref = headersRefs?.[headerName];
          if (ref?.kind === 'env') {
            if (filledEnvKeys !== null && !filledEnvKeys.has(ref.key)) missingEnv.push(ref.key);
          } else if (filledEnvKeys !== null) {
            missingCredentials.push(`请求头「${headerName}」`);
          }
        }
      }
    }
    if (missingEnv.length > 0) missingEnvByServer.set(serverId, missingEnv);
    if (missingCredentials.length > 0) missingCredentialsByServer.set(serverId, missingCredentials);
  }

  const metadata = new Map<
    string,
    {
      record: Awaited<ReturnType<typeof store.describe>> | null;
      oauthStatus: McpPreflightServerState['oauthStatus'];
      missingCredentials: string[];
    }
  >();
  for (const serverId of serverIds) {
    const record = records.get(serverId) ?? null;
    let oauthStatus: McpPreflightServerState['oauthStatus'];
    const missingCredentials = [...(missingCredentialsByServer.get(serverId) ?? [])];
    if (
      record !== null &&
      record.config.transport !== 'stdio' &&
      record.config.oauthConnectionId !== undefined
    ) {
      const conn = await deps.mcpOAuthStore?.describe(
        workspaceId,
        record.config.oauthConnectionId,
      );
      assertActive?.();
      if (conn !== undefined && conn !== null) oauthStatus = conn.status;
      else missingCredentials.push('OAuth 授权连接');
    }
    metadata.set(serverId, { record, oauthStatus, missingCredentials });
  }

  const probes = new Map<string, { reachable: boolean; reason?: string }>();
  const execution = deps.mcpExecution;
  if (execution !== undefined) {
    const timeoutMs = deps.mcpPreflightProbeOptions?.timeoutMs ?? 3000;
    const probeFailures: unknown[] = [];
    for (const serverId of serverIds) {
      assertActive?.();
      const entry = metadata.get(serverId);
      const record = entry?.record ?? null;
      if (record === null || !record.enabled) continue;
      if ((missingEnvByServer.get(serverId)?.length ?? 0) > 0) continue;
      if ((entry?.missingCredentials.length ?? 0) > 0) continue;
      if (entry?.oauthStatus !== undefined && entry.oauthStatus !== 'authorized') continue;
      assertActive?.();
      let client: Awaited<ReturnType<typeof execution.connect>> | null = null;
      let probeFailed = false;
      try {
        const operation = (async () => {
          assertActive?.();
          const connected = await execution.connect(record);
          client = connected;
          if (probeFailed) {
            await connected.close().catch(() => undefined);
            return;
          }
          assertActive?.();
          await connected.listTools();
          assertActive?.();
        })();
        await withMcpProbeTimeout(operation, timeoutMs);
        assertActive?.();
        probes.set(serverId, { reachable: true });
      } catch (error) {
        if (error instanceof MigrationChannelClosedError) throw error;
        probeFailed = true;
        probeFailures.push(error);
      } finally {
        const activeClient = client as Awaited<ReturnType<typeof execution.connect>> | null;
        if (activeClient !== null) {
          await activeClient.close().catch(() => undefined);
        }
        await execution.close(record.id).catch(() => undefined);
      }
    }
    assertActive?.();
    if (probeFailures.length > 0) {
      throw new McpPreflightUnavailableError('MCP 可达性探测失败或超时，无法确认服务器连通性');
    }
  }

  const servers: McpPreflightServerState[] = [];
  const tools: McpPreflightToolState[] = [];
  for (const serverId of serverIds) {
    const entry = metadata.get(serverId);
    const record = entry?.record ?? null;
    const oauthStatus = entry?.oauthStatus;
    const missingCredentials = entry?.missingCredentials ?? [];
    const probe = probes.get(serverId);
    servers.push({
      serverId,
      ...(record === null ? { missing: true } : { name: record.name, enabled: record.enabled }),
      ...(oauthStatus === undefined ? {} : { oauthStatus }),
      ...(missingEnvByServer.has(serverId)
        ? { missingEnvKeys: missingEnvByServer.get(serverId) }
        : {}),
      ...(missingCredentials.length > 0 ? { missingCredentialSlots: missingCredentials } : {}),
      ...(probe === undefined || probe.reachable
        ? {}
        : {
            unreachable: true,
            ...(probe.reason === undefined ? {} : { unreachableReason: probe.reason }),
          }),
    });

    if (record === null) continue;
    const serverSteps = steps.filter((step) => step.serverId === serverId);
    for (const step of serverSteps) {
      if (typeof catalog.getToolSchema !== 'function') {
        throw new McpPreflightUnavailableError('MCP 工具目录缺少工具 Schema 读取能力');
      }
      const schema = await catalog.getToolSchema(workspaceId, serverId, step.toolName);
      assertActive?.();
      if (schema === null) continue;
      if (typeof catalog.listToolsDetailed !== 'function') {
        throw new McpPreflightUnavailableError('MCP 工具目录缺少工具列表读取能力');
      }
      const detailed = await catalog.listToolsDetailed(workspaceId, serverId);
      assertActive?.();
      const view = detailed.find((candidate) => candidate.name === step.toolName);
      const signature = mcpToolSchemaSignature(schema.inputSchema);
      tools.push({
        serverId,
        toolName: step.toolName,
        enabled: view?.enabled ?? true,
        schemaHash: signature.schemaHash,
        requiredParamsHash: signature.requiredParamsHash,
        inputSchema: schema.inputSchema,
      });
    }
  }

  let snapshot: RunMcpSnapshotV1 | null = null;
  if (steps.length > 0) {
    const rows = await deps.db
      .select({ mcpSnapshot: runs.mcpSnapshot })
      .from(runs)
      .where(
        and(
          eq(runs.workspaceId, workspaceId),
          eq(runs.graphId, graph.graphId),
          isNotNull(runs.mcpSnapshot),
        ),
      )
      .orderBy(desc(runs.createdAt))
      .limit(1);
    assertActive?.();
    const value = rows[0]?.mcpSnapshot;
    if (value !== null && value !== undefined) {
      const candidate = value as Partial<RunMcpSnapshotV1>;
      if (candidate.version === 1 && Array.isArray(candidate.servers)) {
        snapshot = candidate as RunMcpSnapshotV1;
      }
    }
  }
  return {
    deterministic:
      steps.length === 0
        ? null
        : { steps, servers, tools, ...(snapshot === null ? {} : { snapshot }) },
    agentic: mounts.length === 0 ? null : { mounts, servers },
  };
}

/* ------------------------------------------- Router ------------------------------------------- */

export function createMigrationRoutes(
  deps: Dependencies,
  channel: MigrationChannel,
  options: MigrationRoutesOptions,
): Hono {
  const api = new Hono();
  const workspaceId = deps.config.workspaceId;
  channel.setDescendantRunResolver((rootRunIds) => findActiveDescendantRunIds(deps, rootRunIds));
  const expectedPort = (): number | null => {
    const port = options.getPort();
    return typeof port === 'number' && Number.isInteger(port) && port > 0 ? port : null;
  };

  api.use('*', async (c, next) => {
    if (!channel.enabled) {
      return jsonError(c, 401, 'unauthorized', '迁移通道未启用或已关闭，请重新启动通道并获取新令牌');
    }
    const queryToken = c.req.query('token');
    let urlHasToken = false;
    try {
      urlHasToken = new URL(c.req.url).searchParams.has('token');
    } catch {
      urlHasToken = false;
    }
    if (queryToken !== undefined || urlHasToken) {
      return jsonError(c, 401, 'unauthorized', '不接受 ?token= 查询参数，请使用 Authorization: Bearer 请求头');
    }
    const port = expectedPort();
    if (port === null) {
      return jsonError(c, 403, 'forbidden_host', '迁移通道尚未绑定本机端口');
    }
    const expectedHost = `127.0.0.1:${String(port)}`;
    let urlHost = '';
    try {
      urlHost = new URL(c.req.url).host;
    } catch {
      urlHost = '';
    }
    const hostHeader = c.req.header('host') ?? urlHost;
    if (hostHeader.trim() !== expectedHost) {
      return jsonError(c, 403, 'forbidden_host', `Host 必须是精确的 ${expectedHost}`);
    }
    const origin = c.req.header('origin');
    const expectedOrigin = `http://${expectedHost}`;
    if (origin !== undefined && origin !== '' && origin !== expectedOrigin) {
      return jsonError(c, 403, 'forbidden_origin', `Origin 必须是同源的 ${expectedOrigin}`);
    }
    const authorization = c.req.header('authorization');
    const match = authorization === undefined ? null : /^Bearer\s+(\S+)$/iu.exec(authorization.trim());
    if (match === null || !channel.verifyToken(match[1])) {
      return jsonError(c, 401, 'unauthorized', '缺少或无效的 Authorization: Bearer 迁移令牌');
    }
    await next();
    return;
  });

  const baseUrl = (): string => `http://127.0.0.1:${String(expectedPort() ?? 0)}`;
  const closedResponseFor = (c: Context, generation: number): Response | null =>
    channel.isGenerationActive(generation)
      ? null
      : jsonError(
          c,
          401,
          'channel_closed',
          '迁移通道已关闭或已重启，请重新启动通道并获取新令牌',
        );
  const assertActiveFor = (generation: number): (() => void) => () => {
    if (!channel.isGenerationActive(generation)) {
      throw new MigrationChannelClosedError();
    }
  };

  api.get('/guide', (c) => {
    const port = expectedPort();
    if (port === null) {
      return jsonError(c, 503, 'not_ready', '迁移通道尚未绑定本机端口');
    }
    const status = channel.getStatus();
    c.header('Cache-Control', 'no-store');
    return c.json(
      buildMigrationGuideResponse({
        port,
        baseUrl: baseUrl(),
        scope: status.scope,
      }),
    );
  });

  api.get('/models', async (c) => {
    const requestGeneration = channel.generation;
    const catalog = deps.catalog;
    if (catalog === undefined) {
      return c.json({ models: [], providers: [], defaults: null, catalogAvailable: false });
    }
    try {
      const listModels =
        typeof catalog.listModels === 'function'
          ? catalog.listModels().catch(() => [] as ModelView[])
          : Promise.resolve([] as ModelView[]);
      const listProviders =
        typeof catalog.listProviders === 'function'
          ? catalog.listProviders().catch(() => [] as ProviderView[])
          : Promise.resolve([] as ProviderView[]);
      const readDefaults =
        typeof catalog.readDefaults === 'function'
          ? catalog.readDefaults().catch(() => null)
          : Promise.resolve(null);
      const [models, providers, defaults] = await Promise.all([
        listModels,
        listProviders,
        readDefaults,
      ]);
      const afterLists = closedResponseFor(c, requestGeneration);
      if (afterLists !== null) return afterLists;
      const readiness: ModelReadiness[] =
        typeof catalog.ready === 'function'
          ? await catalog.ready(models.map((model) => model.id)).catch(() => [])
          : [];
      const afterReady = closedResponseFor(c, requestGeneration);
      if (afterReady !== null) return afterReady;
      const readinessById = new Map(readiness.map((entry) => [entry.ref, entry]));
      return c.json({
        models: models.map((model) => ({
          ...stripCredentialFields(model),
          readiness: readinessById.get(model.id),
        })),
        providers: providers.map((provider) => stripCredentialFields(provider)),
        defaults: stripCredentialFields(defaults),
        catalogAvailable: true,
      });
    } catch {
      const stale = closedResponseFor(c, requestGeneration);
      if (stale !== null) return stale;
      return jsonError(c, 500, 'internal_error', '读取模型目录失败');
    }
  });

  api.get('/skills', async (c) => {
    const requestGeneration = channel.generation;
    try {
      const skills = await listSkills(deps.config.skillsRoot);
      const stale = closedResponseFor(c, requestGeneration);
      if (stale !== null) return stale;
      return c.json({ skills, items: skills });
    } catch {
      const stale = closedResponseFor(c, requestGeneration);
      if (stale !== null) return stale;
      return jsonError(c, 500, 'internal_error', '读取技能列表失败');
    }
  });

  api.get('/skills/:skillId', async (c) => {
    const requestGeneration = channel.generation;
    const skillId = c.req.param('skillId');
    if (skillId === '' || skillId.includes('/') || skillId.includes('\\') || skillId === '..') {
      return jsonError(c, 400, 'invalid_request', '技能 ID 不合法');
    }
    try {
      const manifest = await loadSkillManifest(join(deps.config.skillsRoot, skillId));
      const afterManifest = closedResponseFor(c, requestGeneration);
      if (afterManifest !== null) return afterManifest;
      let scripts: Record<string, string> = {};
      try {
        const scriptDir = join(deps.config.skillsRoot, skillId, 'scripts');
        const entries = await readdir(scriptDir);
        const afterDir = closedResponseFor(c, requestGeneration);
        if (afterDir !== null) return afterDir;
        for (const entry of entries) {
          if (!entry.endsWith('.mjs') && !entry.endsWith('.js')) continue;
          const content = await readFile(join(scriptDir, entry), 'utf8');
          const afterRead = closedResponseFor(c, requestGeneration);
          if (afterRead !== null) return afterRead;
          scripts[entry] = content;
        }
      } catch {
        const staleInScripts = closedResponseFor(c, requestGeneration);
        if (staleInScripts !== null) return staleInScripts;
        scripts = {};
      }
      const afterScripts = closedResponseFor(c, requestGeneration);
      if (afterScripts !== null) return afterScripts;
      return c.json({
        uri: `skill://${skillId}`,
        name: manifest.frontmatter.name,
        description: manifest.frontmatter.description,
        body: manifest.body.trim(),
        frontmatter: manifest.frontmatter as unknown as Record<string, unknown>,
        allowedTools: manifest.frontmatter.allowedTools,
        scripts,
      });
    } catch {
      const stale = closedResponseFor(c, requestGeneration);
      if (stale !== null) return stale;
      return jsonError(c, 404, 'not_found', '技能不存在');
    }
  });

  api.get('/environment-variables', async (c) => {
    const requestGeneration = channel.generation;
    c.header('Cache-Control', 'no-store');
    const store = deps.environment;
    if (store === undefined) {
      return c.json({ variables: [], environmentVariables: [] });
    }
    try {
      const rows = await store.list();
      const stale = closedResponseFor(c, requestGeneration);
      if (stale !== null) return stale;
      const summaries = summarizeMigrationEnvironmentVariables(rows);
      return c.json({ variables: summaries, environmentVariables: summaries });
    } catch {
      const stale = closedResponseFor(c, requestGeneration);
      if (stale !== null) return stale;
      return jsonError(c, 500, 'internal_error', '读取环境变量元数据失败');
    }
  });

  api.get('/browser/accounts', async (c) => {
    const requestGeneration = channel.generation;
    const port = deps.browserAccount;
    if (port === undefined) {
      return c.json({ accounts: [], browserAccounts: [] });
    }
    try {
      const accounts = await port.list();
      const stale = closedResponseFor(c, requestGeneration);
      if (stale !== null) return stale;
      const summaries = summarizeBrowserAccounts(accounts);
      return c.json({ accounts: summaries, browserAccounts: summaries });
    } catch {
      const stale = closedResponseFor(c, requestGeneration);
      if (stale !== null) return stale;
      return jsonError(c, 500, 'internal_error', '读取浏览器账号元数据失败');
    }
  });

  api.get('/mcp/servers', async (c) => {
    const requestGeneration = channel.generation;
    const store = deps.mcpServerStore;
    if (store === undefined) return c.json({ servers: [] });
    try {
      const records = await store.list(workspaceId);
      const stale = closedResponseFor(c, requestGeneration);
      if (stale !== null) return stale;
      return c.json({
        servers: records.map((record) => ({
          id: record.id,
          name: record.name,
          ...(record.description === undefined ? {} : { description: record.description }),
          scope: record.scope,
          enabled: record.enabled,
          version: record.version,
          transport: record.config.transport,
          credentialRefCount: record.credentialRefs?.length ?? 0,
          ...(record.updatedAt === undefined ? {} : { updatedAt: record.updatedAt }),
        })),
      });
    } catch {
      const stale = closedResponseFor(c, requestGeneration);
      if (stale !== null) return stale;
      return jsonError(c, 500, 'internal_error', '读取 MCP 服务器摘要失败');
    }
  });

  api.get('/mcp/servers/:id/tools', async (c) => {
    const requestGeneration = channel.generation;
    const id = c.req.param('id');
    const store = deps.mcpServerStore;
    const catalog = deps.mcpCatalog;
    if (store === undefined) return jsonError(c, 404, 'not_found', 'MCP 服务器不存在');
    const record = await store.describe(workspaceId, id).catch(() => null);
    const afterDescribe = closedResponseFor(c, requestGeneration);
    if (afterDescribe !== null) return afterDescribe;
    if (record === null) return jsonError(c, 404, 'not_found', 'MCP 服务器不存在');
    if (catalog === undefined) return c.json({ serverId: id, tools: [] });
    try {
      const tools = await catalog.listTools(workspaceId, id);
      const afterTools = closedResponseFor(c, requestGeneration);
      if (afterTools !== null) return afterTools;
      return c.json({ serverId: id, tools });
    } catch {
      const stale = closedResponseFor(c, requestGeneration);
      if (stale !== null) return stale;
      return jsonError(c, 500, 'internal_error', '读取 MCP 工具摘要失败');
    }
  });

  api.get('/workflows', async (c) => {
    const requestGeneration = channel.generation;
    try {
      const rows = await deps.workflows.list(workspaceId);
      const afterList = closedResponseFor(c, requestGeneration);
      if (afterList !== null) return afterList;
      const scoped = rows.filter((row) => channel.allowsGraph(row.graphId));
      const summaries = await Promise.all(
        scoped.map(async (row) => {
          let stepCount = 0;
          try {
            const draft = await deps.workbench.load(workspaceId, row.graphId);
            if (draft !== null) stepCount = stepCountOf(draft.graph);
          } catch {
            stepCount = 0;
          }
          channel.rememberWorkflow(
            {
              graphId: row.graphId,
              title: row.name,
              stepCount,
            },
            requestGeneration,
          );
          return {
            graphId: row.graphId,
            name: row.name,
            title: row.name,
            nodeCount: row.nodeCount,
            stepCount,
            createdAt: row.createdAt.toISOString(),
            updatedAt: row.updatedAt.toISOString(),
          };
        }),
      );
      const afterSummaries = closedResponseFor(c, requestGeneration);
      if (afterSummaries !== null) return afterSummaries;
      return c.json({ workflows: summaries });
    } catch {
      const stale = closedResponseFor(c, requestGeneration);
      if (stale !== null) return stale;
      return jsonError(c, 500, 'internal_error', '读取迁移工作流失败');
    }
  });

  api.post('/workflows', async (c) => {
    const requestGeneration = channel.generation;
    const parsed = await readJsonBody(c);
    if (!parsed.ok) return parsed.response;
    const afterBody = closedResponseFor(c, requestGeneration);
    if (afterBody !== null) return afterBody;
    const body = parsed.body;
    const rawName = body['name'] ?? body['title'];
    let name = '迁移工作流';
    if (rawName !== undefined) {
      if (typeof rawName !== 'string' || rawName.trim() === '') {
        return jsonError(c, 400, 'invalid_request', 'name 必须是非空字符串');
      }
      name = rawName.trim();
    }
    const graphId = randomUUID();
    const graph = emptyGraph(graphId);
    const blackboard = emptyBlackboard();
    try {
      await deps.workflows.create({ workspaceId, graphId, name });
      const afterCreate = closedResponseFor(c, requestGeneration);
      if (afterCreate !== null) return afterCreate;
      await deps.workbench.save({
        workspaceId,
        graphId,
        graph,
        blackboard,
        positions: {},
      });
    } catch {
      const stale = closedResponseFor(c, requestGeneration);
      if (stale !== null) return stale;
      return jsonError(c, 500, 'internal_error', '创建工作流失败');
    }
    const afterSave = closedResponseFor(c, requestGeneration);
    if (afterSave !== null) return afterSave;
    const workflow = channel.recordWorkflowCreated(
      { graphId, title: name, stepCount: 0 },
      requestGeneration,
    );
    if (workflow === null) {
      return closedResponseFor(c, requestGeneration) ??
        jsonError(c, 401, 'channel_closed', '迁移通道已关闭或已重启，请重新启动通道并获取新令牌');
    }
    const now = new Date().toISOString();
    const summary: WorkflowSummary = {
      graphId,
      name,
      createdAt: now,
      updatedAt: now,
      nodeCount: 0,
    };
    return c.json(
      {
        graphId,
        name,
        title: name,
        workflow: summary,
        status: { ...workflow },
      },
      201,
    );
  });

  api.get('/workbench', async (c) => {
    const requestGeneration = channel.generation;
    const graphId = (c.req.query('graphId') ?? '').trim();
    if (graphId === '') {
      return jsonError(c, 400, 'invalid_request', '必须提供 graphId 查询参数');
    }
    if (!channel.allowsGraph(graphId)) {
      return jsonError(c, 403, 'scope_forbidden', '该 graphId 超出当前迁移通道作用域');
    }
    const draft = await deps.workbench.load(workspaceId, graphId).catch(() => null);
    const afterLoad = closedResponseFor(c, requestGeneration);
    if (afterLoad !== null) return afterLoad;
    if (draft === null) {
      return jsonError(c, 404, 'not_found', '工作流草稿不存在');
    }
    let blackboard = draft.blackboard;
    try {
      blackboard = await reconcileSecretFilled(deps, normalizeBlackboard(draft.blackboard));
    } catch {
      blackboard = draft.blackboard;
    }
    const afterReconcile = closedResponseFor(c, requestGeneration);
    if (afterReconcile !== null) return afterReconcile;
    const canUndo =
      typeof deps.workbench.canUndo === 'function'
        ? await deps.workbench.canUndo(workspaceId, graphId).catch(() => false)
        : false;
    const afterUndo = closedResponseFor(c, requestGeneration);
    if (afterUndo !== null) return afterUndo;
    const canRedo =
      typeof deps.workbench.canRedo === 'function'
        ? await deps.workbench.canRedo(workspaceId, graphId).catch(() => false)
        : false;
    const afterRedo = closedResponseFor(c, requestGeneration);
    if (afterRedo !== null) return afterRedo;
    return c.json({
      graphId,
      graph: draft.graph,
      blackboard,
      positions: draft.positions,
      revision: draft.revision,
      canUndo,
      canRedo,
    });
  });

  api.post('/workbench/mutations', async (c) => {
    const requestGeneration = channel.generation;
    const parsed = await readJsonBody(c);
    if (!parsed.ok) return parsed.response;
    const afterBody = closedResponseFor(c, requestGeneration);
    if (afterBody !== null) return afterBody;
    const body = parsed.body;
    let graphId: string | undefined;
    if (body['graphId'] !== undefined) {
      if (typeof body['graphId'] !== 'string' || body['graphId'].trim() === '') {
        return jsonError(c, 400, 'invalid_request', 'graphId 必须是非空字符串');
      }
      graphId = body['graphId'].trim();
    } else {
      const latest = await deps.workflows.latest(workspaceId).catch(() => null);
      const afterLatest = closedResponseFor(c, requestGeneration);
      if (afterLatest !== null) return afterLatest;
      if (latest === null) return jsonError(c, 404, 'not_found', '工作流草稿不存在');
      graphId = latest.graphId;
    }
    const beforeScope = closedResponseFor(c, requestGeneration);
    if (beforeScope !== null) return beforeScope;
    if (!channel.allowsGraph(graphId)) {
      return jsonError(c, 403, 'scope_forbidden', '该 graphId 超出当前迁移通道作用域');
    }
    const mutations = body['mutations'];
    if (!Array.isArray(mutations)) {
      return jsonError(c, 400, 'invalid_request', 'mutations 必须是数组');
    }
    const baseRevision = body['baseRevision'];
    if (typeof baseRevision !== 'number' || !Number.isInteger(baseRevision) || baseRevision < 0) {
      return jsonError(c, 400, 'invalid_request', 'baseRevision 必须是非负整数');
    }
    const dryRun = body['dryRun'] === true;
    const label = typeof body['label'] === 'string' ? body['label'] : undefined;
    const changeSummary =
      typeof body['changeSummary'] === 'string' ? body['changeSummary'] : undefined;
    if (body['scriptsPatches'] !== undefined && !Array.isArray(body['scriptsPatches'])) {
      return jsonError(c, 400, 'invalid_request', 'scriptsPatches 必须是 ScriptsPatch[] 数组');
    }
    const scriptsPatches = Array.isArray(body['scriptsPatches'])
      ? (body['scriptsPatches'] as Parameters<typeof mutateDraft>[1]['scriptsPatches'])
      : undefined;
    const beforeMutation = closedResponseFor(c, requestGeneration);
    if (beforeMutation !== null) return beforeMutation;
    try {
      const result = await mutateDraft(deps, {
        mutations: mutations as GraphMutation[],
        baseRevision,
        dryRun,
        ...(label === undefined ? {} : { label }),
        graphId,
        origin: 'agent',
        ...(scriptsPatches === undefined ? {} : { scriptsPatches }),
        ...(changeSummary === undefined ? {} : { changeSummary }),
      });
      const afterMutation = closedResponseFor(c, requestGeneration);
      if (afterMutation !== null) return afterMutation;
      if (!dryRun) {
        const workflow = await deps.workflows.get(workspaceId, graphId).catch(() => null);
        const afterGet = closedResponseFor(c, requestGeneration);
        if (afterGet !== null) return afterGet;
        const recorded = channel.recordDraftUpdated(
          {
            graphId,
            title: workflow?.name ?? '迁移工作流',
            stepCount: stepCountOf(result.graph),
          },
          requestGeneration,
        );
        if (recorded === null) {
          return closedResponseFor(c, requestGeneration) ??
            jsonError(c, 401, 'channel_closed', '迁移通道已关闭或已重启，请重新启动通道并获取新令牌');
        }
      }
      return c.json(result);
    } catch (error) {
      const stale = closedResponseFor(c, requestGeneration);
      if (stale !== null) return stale;
      if (error instanceof RevisionConflict) {
        return jsonError(
          c,
          409,
          error.reason === 'revision_conflict' ? 'version_conflict' : error.reason,
          '草稿版本已变化，请先重新读取再提交',
          { revision: error.revision, currentRevision: error.revision },
        );
      }
      if (error instanceof DraftMissing) {
        return jsonError(c, 404, 'not_found', '工作流草稿不存在');
      }
      if (error instanceof SkillEvolutionGateError) {
        return jsonError(c, 400, 'script_gate_failed', error.message, {
          failures: error.failures,
        });
      }
      return jsonError(
        c,
        400,
        'invalid_request',
        error instanceof Error ? error.message : '草稿修改被拒绝',
      );
    }
  });

  api.post('/workflows/import', async (c) => {
    const requestGeneration = channel.generation;
    const parsed = await readJsonBody(c);
    if (!parsed.ok) return parsed.response;
    const afterBody = closedResponseFor(c, requestGeneration);
    if (afterBody !== null) return afterBody;
    const body = parsed.body;
    const graphShapeError = validateImportedGraphShape(body['export']);
    if (graphShapeError !== null) {
      return jsonError(c, 400, 'invalid_request', `导入的工作流结构不合法：${graphShapeError}`);
    }
    const models: ModelView[] =
      deps.catalog !== undefined && typeof deps.catalog.listModels === 'function'
        ? await deps.catalog.listModels().catch(() => [] as ModelView[])
        : [];
    const providers: ProviderView[] =
      deps.catalog !== undefined && typeof deps.catalog.listProviders === 'function'
        ? await deps.catalog.listProviders().catch(() => [] as ProviderView[])
        : [];
    const afterCatalog = closedResponseFor(c, requestGeneration);
    if (afterCatalog !== null) return afterCatalog;

    let plan: ReturnType<typeof planWorkflowImport>;
    try {
      plan = planWorkflowImport({
        rawExport: body['export'],
        remap: body['remap'],
        models,
        providers,
      });
    } catch (error) {
      if (error instanceof WorkflowImportError) {
        return jsonError(
          c,
          error.status as ErrorStatus,
          error.code ?? 'invalid_format',
          error.message,
        );
      }
      throw error;
    }

    const rawExport = body['export'];
    if (isPlainRecord(rawExport) && rawExport['blackboard'] !== undefined) {
      const blackboardValidation = validateBlackboardForStore(rawExport['blackboard']);
      if (!blackboardValidation.ok) {
        return jsonError(c, 400, 'invalid_request', blackboardValidation.error);
      }
    }
    const graphIssues = validateGraph(plan.graph);
    if (graphIssues.length > 0) {
      return jsonError(
        c,
        400,
        'invalid_request',
        `导入的工作流结构不合法：${graphIssues.map((issue) => issue.message).join('；')}`,
        { issues: graphIssues },
      );
    }
    const diagnostics: TypeDiagnostic[] = validateTypes(plan.graph);
    const forbidden = findForbiddenAgentPayload(plan.graph, { actionIntent: false });
    if (forbidden !== null) {
      return jsonError(c, 400, 'invalid_request', forbidden.reason, {
        field: forbidden.field,
      });
    }
    const credentialField =
      findHardcodedCredentialField(plan.graph) ??
      findHardcodedCredentialField(plan.blackboard.entries);
    if (credentialField !== null) {
      return jsonError(
        c,
        400,
        'invalid_request',
        `导入的工作流包含硬编码凭据字段（${credentialField}），请改用环境变量或共享密钥`,
      );
    }
    const stepNodes = plan.graph.nodes.filter(
      (node): node is StepNode => node.nodeType === 'step',
    );
    for (const node of stepNodes) {
      const configError = validateStepConfigForAgent(node.config);
      if (configError !== null) return jsonError(c, 400, 'invalid_request', configError);
      const config = isPlainRecord(node.config) ? node.config : {};
      const boundKey = config['browserProfileKey'];
      if (typeof boundKey === 'string' && boundKey.trim().startsWith('device.')) {
        return jsonError(
          c,
          400,
          'invalid_request',
          `设备信任态由网络代理与反爬分区管理，不能绑定到工作流步骤（节点 ${node.id} 绑定 ${boundKey.trim()}）`,
        );
      }
    }
    const scriptGateMutations = stepNodes.map(
      (node) => ({ kind: 'addStep', node }) as GraphMutation,
    );
    try {
      await assertScriptsPassStaticGates(plan.graph, scriptGateMutations);
    } catch (error) {
      const stale = closedResponseFor(c, requestGeneration);
      if (stale !== null) return stale;
      if (error instanceof SkillEvolutionGateError) {
        return jsonError(c, 400, 'script_gate_failed', `导入的工作流包含不合规脚本：${error.message}`, {
          failures: error.failures,
        });
      }
      throw error;
    }
    const afterScriptGate = closedResponseFor(c, requestGeneration);
    if (afterScriptGate !== null) return afterScriptGate;
    const stepConfigMutations = stepNodes.map(
      (node) =>
        ({
          kind: 'updateStep',
          nodeId: node.id,
          patch: { config: node.config ?? {} },
        }) as unknown as GraphMutation,
    );
    const { accounts, environment } = await loadEnvironmentAndAccountSummaries(deps);
    const afterSummaries = closedResponseFor(c, requestGeneration);
    if (afterSummaries !== null) return afterSummaries;
    const envKindError = validateEnvBindingKinds(stepConfigMutations, environment);
    if (envKindError !== null) return jsonError(c, 400, 'invalid_request', envKindError);
    if (accounts !== undefined) {
      const skills = await listSkills(deps.config.skillsRoot);
      const afterSkills = closedResponseFor(c, requestGeneration);
      if (afterSkills !== null) return afterSkills;
      const violations = validateProposalAccountBindings({
        graph: plan.graph,
        mutations: stepConfigMutations,
        accounts,
        skills,
      });
      if (violations.length > 0) {
        return jsonError(
          c,
          400,
          'invalid_request',
          `浏览器步骤需要先指定要使用的网站账号：${violations
            .map((violation) => violation.error)
            .join('；')}`,
          { violations },
        );
      }
    }
    const secretRefError = await verifyImportedSecretRefs(deps, plan.blackboard);
    const afterSecretRefs = closedResponseFor(c, requestGeneration);
    if (afterSecretRefs !== null) return afterSecretRefs;
    if (secretRefError !== null) return jsonError(c, 400, 'invalid_request', secretRefError);

    const afterPreflight = closedResponseFor(c, requestGeneration);
    if (afterPreflight !== null) return afterPreflight;
    const graphId = randomUUID();
    if (body['dryRun'] === true) {
      const preview: ImportWorkflowResult & { diagnostics: TypeDiagnostic[] } = {
        graphId,
        name: plan.name,
        matched: plan.matched,
        unmapped: plan.unmapped,
        dryRun: true,
        diagnostics,
      };
      return c.json(preview, 200);
    }
    const graph: GraphIR = { ...plan.graph, graphId };
    try {
      await deps.workflows.create({ workspaceId, graphId, name: plan.name });
      const afterCreate = closedResponseFor(c, requestGeneration);
      if (afterCreate !== null) return afterCreate;
      await deps.workbench.save({
        workspaceId,
        graphId,
        graph,
        blackboard: plan.blackboard,
        positions: plan.positions,
      });
    } catch {
      const stale = closedResponseFor(c, requestGeneration);
      if (stale !== null) return stale;
      return jsonError(c, 500, 'internal_error', '导入工作流保存失败');
    }
    const afterSave = closedResponseFor(c, requestGeneration);
    if (afterSave !== null) return afterSave;
    const recorded = channel.recordWorkflowCreated(
      {
        graphId,
        title: plan.name,
        stepCount: stepNodes.length,
      },
      requestGeneration,
    );
    if (recorded === null) {
      return closedResponseFor(c, requestGeneration) ??
        jsonError(c, 401, 'channel_closed', '迁移通道已关闭或已重启，请重新启动通道并获取新令牌');
    }
    const response: ImportWorkflowResult & { diagnostics: TypeDiagnostic[] } = {
      graphId,
      name: plan.name,
      matched: plan.matched,
      unmapped: plan.unmapped,
      diagnostics,
    };
    return c.json(response, 201);
  });

  const secretErrorResponse = (c: Context, error: unknown): Response => {
    c.header('Cache-Control', 'no-store');
    if (error instanceof SecretBlindImportError) {
      return c.json(
        {
          code: error.code,
          targetKey: error.targetKey,
          ...(error.lineNumber === undefined ? {} : { lineNumber: error.lineNumber }),
          message: error.message,
          hint: error.message,
          error: error.code,
          detail: {
            code: error.code,
            targetKey: error.targetKey,
            ...(error.lineNumber === undefined ? {} : { lineNumber: error.lineNumber }),
            message: error.message,
          },
        },
        error.statusCode as ErrorStatus,
      );
    }
    return jsonError(c, 500, 'internal_error', '盲导入失败');
  };

  api.post('/secrets/import-file', async (c) => {
    c.header('Cache-Control', 'no-store');
    const requestGeneration = channel.generation;
    const parsed = await readJsonBody(c);
    if (!parsed.ok) return parsed.response;
    const afterBody = closedResponseFor(c, requestGeneration);
    if (afterBody !== null) return afterBody;
    const body = parsed.body;
    if (deps.environment === undefined) {
      return secretErrorResponse(
        c,
        new SecretBlindImportError('environment_unavailable', ''),
      );
    }
    const filePath = stringField(body, 'filePath');
    if (!filePath.ok || filePath.value === undefined || filePath.value.trim() === '') {
      return secretErrorResponse(c, new SecretBlindImportError('invalid_request', ''));
    }
    const targetKeyField = stringField(body, 'targetKey');
    if (!targetKeyField.ok) return secretErrorResponse(c, new SecretBlindImportError('invalid_request', ''));
    const formatRaw = body['format'];
    if (formatRaw !== undefined && formatRaw !== 'env' && formatRaw !== 'json') {
      return secretErrorResponse(c, new SecretBlindImportError('invalid_request', targetKeyField.value ?? ''));
    }
    const allowOverwrite = booleanField(body, 'allowOverwrite');
    const expectedVersion = nonNegativeIntField(body, 'expectedVersion');
    if (!allowOverwrite.ok || !expectedVersion.ok) {
      return secretErrorResponse(c, new SecretBlindImportError('invalid_request', targetKeyField.value ?? ''));
    }
    const graphIdField = stringField(body, 'graphId');
    if (!graphIdField.ok) return secretErrorResponse(c, new SecretBlindImportError('invalid_request', targetKeyField.value ?? ''));
    if (graphIdField.value !== undefined && !channel.allowsGraph(graphIdField.value)) {
      return jsonError(c, 403, 'scope_forbidden', 'graphId 超出当前迁移通道作用域');
    }
    const mappingRaw = body['mapping'];
    if (
      mappingRaw !== undefined &&
      !Array.isArray(mappingRaw) &&
      !isPlainRecord(mappingRaw)
    ) {
      return secretErrorResponse(c, new SecretBlindImportError('invalid_request', targetKeyField.value ?? ''));
    }
    let expectedVersions: Record<string, number> | undefined;
    if (body['expectedVersions'] !== undefined) {
      if (!isPlainRecord(body['expectedVersions'])) {
        return secretErrorResponse(c, new SecretBlindImportError('invalid_request', targetKeyField.value ?? ''));
      }
      const map: Record<string, number> = {};
      for (const [key, value] of Object.entries(body['expectedVersions'])) {
        if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
          return secretErrorResponse(c, new SecretBlindImportError('invalid_request', key));
        }
        map[key] = value;
      }
      expectedVersions = map;
    }
    const description = stringField(body, 'description');
    if (!description.ok) return secretErrorResponse(c, new SecretBlindImportError('invalid_request', targetKeyField.value ?? ''));
    try {
      const results = await importSecretsFromFile({
        environment: deps.environment,
        filePath: filePath.value,
        assertActive: assertActiveFor(requestGeneration),
        ...(targetKeyField.value === undefined ? {} : { targetKey: targetKeyField.value }),
        ...(formatRaw === 'env' || formatRaw === 'json' ? { format: formatRaw } : {}),
        ...(mappingRaw === undefined
          ? {}
          : { mapping: mappingRaw as Parameters<typeof importSecretsFromFile>[0]['mapping'] }),
        ...(allowOverwrite.value === undefined ? {} : { allowOverwrite: allowOverwrite.value }),
        ...(expectedVersion.value === undefined ? {} : { expectedVersion: expectedVersion.value }),
        ...(expectedVersions === undefined ? {} : { expectedVersions }),
        ...(description.value === undefined ? {} : { description: description.value }),
        dataDir: deps.config.dataDir,
        actorType: 'agent',
        actorId: 'migration-channel',
        ...(graphIdField.value === undefined ? {} : { graphId: graphIdField.value }),
      });
      const afterImport = closedResponseFor(c, requestGeneration);
      if (afterImport !== null) return afterImport;
      for (const result of results) {
        channel.recordSecretImported(result.targetKey, graphIdField.value, requestGeneration);
      }
      return c.json({ results, imported: results, secrets: results, total: results.length });
    } catch (error) {
      const stale = closedResponseFor(c, requestGeneration);
      if (stale !== null) return stale;
      return secretErrorResponse(c, error);
    }
  });

  api.post('/secrets/import-value', async (c) => {
    c.header('Cache-Control', 'no-store');
    const requestGeneration = channel.generation;
    const parsed = await readJsonBody(c);
    if (!parsed.ok) return parsed.response;
    const afterBody = closedResponseFor(c, requestGeneration);
    if (afterBody !== null) return afterBody;
    const body = parsed.body;
    if (deps.environment === undefined) {
      return secretErrorResponse(
        c,
        new SecretBlindImportError('environment_unavailable', ''),
      );
    }
    const targetKeyField = stringField(body, 'targetKey');
    if (!targetKeyField.ok || targetKeyField.value === undefined) {
      return secretErrorResponse(c, new SecretBlindImportError('invalid_key', ''));
    }
    const valueField = body['value'];
    const allowOverwrite = booleanField(body, 'allowOverwrite');
    const expectedVersion = nonNegativeIntField(body, 'expectedVersion');
    const graphIdField = stringField(body, 'graphId');
    const description = stringField(body, 'description');
    if (!allowOverwrite.ok || !expectedVersion.ok || !graphIdField.ok || !description.ok) {
      return secretErrorResponse(c, new SecretBlindImportError('invalid_request', targetKeyField.value));
    }
    if (graphIdField.value !== undefined && !channel.allowsGraph(graphIdField.value)) {
      return jsonError(c, 403, 'scope_forbidden', 'graphId 超出当前迁移通道作用域');
    }
    try {
      const result = await importSecretValue({
        environment: deps.environment,
        targetKey: targetKeyField.value,
        value: typeof valueField === 'string' ? valueField : (undefined as unknown as string),
        assertActive: assertActiveFor(requestGeneration),
        ...(allowOverwrite.value === undefined ? {} : { allowOverwrite: allowOverwrite.value }),
        ...(expectedVersion.value === undefined ? {} : { expectedVersion: expectedVersion.value }),
        ...(description.value === undefined ? {} : { description: description.value }),
        actorType: 'agent',
        actorId: 'migration-channel',
        ...(graphIdField.value === undefined ? {} : { graphId: graphIdField.value }),
      });
      const afterImport = closedResponseFor(c, requestGeneration);
      if (afterImport !== null) return afterImport;
      channel.recordSecretImported(result.targetKey, graphIdField.value, requestGeneration);
      return c.json(result);
    } catch (error) {
      const stale = closedResponseFor(c, requestGeneration);
      if (stale !== null) return stale;
      return secretErrorResponse(c, error);
    }
  });

  api.post('/secrets/placeholders', async (c) => {
    c.header('Cache-Control', 'no-store');
    const requestGeneration = channel.generation;
    const parsed = await readJsonBody(c);
    if (!parsed.ok) return parsed.response;
    const afterBody = closedResponseFor(c, requestGeneration);
    if (afterBody !== null) return afterBody;
    const body = parsed.body;
    if (deps.environment === undefined) {
      return secretErrorResponse(
        c,
        new SecretBlindImportError('environment_unavailable', ''),
      );
    }
    const keys = body['keys'];
    if (!Array.isArray(keys) || keys.some((key) => typeof key !== 'string')) {
      return secretErrorResponse(c, new SecretBlindImportError('invalid_request', ''));
    }
    const kindRaw = body['kind'];
    if (kindRaw !== undefined && kindRaw !== 'secret' && kindRaw !== 'plain') {
      return secretErrorResponse(c, new SecretBlindImportError('invalid_request', ''));
    }
    const graphIdField = stringField(body, 'graphId');
    if (!graphIdField.ok) return secretErrorResponse(c, new SecretBlindImportError('invalid_request', ''));
    if (graphIdField.value !== undefined && !channel.allowsGraph(graphIdField.value)) {
      return jsonError(c, 403, 'scope_forbidden', 'graphId 超出当前迁移通道作用域');
    }
    try {
      const results = await createSecretPlaceholders({
        environment: deps.environment,
        keys: keys as string[],
        assertActive: assertActiveFor(requestGeneration),
        ...(kindRaw === 'secret' || kindRaw === 'plain' ? { kind: kindRaw } : {}),
        actorType: 'agent',
        actorId: 'migration-channel',
        ...(graphIdField.value === undefined ? {} : { graphId: graphIdField.value }),
      });
      const afterPlaceholders = closedResponseFor(c, requestGeneration);
      if (afterPlaceholders !== null) return afterPlaceholders;
      return c.json({ results, placeholders: results });
    } catch (error) {
      const stale = closedResponseFor(c, requestGeneration);
      if (stale !== null) return stale;
      return secretErrorResponse(c, error);
    }
  });

  api.post('/runs', async (c) => {
    const requestGeneration = channel.generation;
    const closedResponse = (): Response =>
      jsonError(
        c,
        401,
        'channel_closed',
        '迁移通道已关闭或已重启，请重新启动通道并获取新令牌',
      );
    const ensureChannelActive = (): Response | null =>
      channel.isGenerationActive(requestGeneration) ? null : closedResponse();
    const assertChannelActive = (): void => {
      if (!channel.isGenerationActive(requestGeneration)) {
        throw new MigrationChannelClosedError();
      }
    };
    const parsed = await readJsonBody(c);
    if (!parsed.ok) return parsed.response;
    const afterBody = ensureChannelActive();
    if (afterBody !== null) return afterBody;
    const body = parsed.body;
    const graphIdRaw = body['graphId'];
    if (typeof graphIdRaw !== 'string' || graphIdRaw.trim() === '') {
      return jsonError(c, 400, 'invalid_request', 'graphId 必填');
    }
    const graphId = graphIdRaw.trim();
    if (!channel.allowsGraph(graphId)) {
      return jsonError(c, 403, 'scope_forbidden', '该 graphId 超出当前迁移通道作用域');
    }
    const draft = await deps.workbench.load(workspaceId, graphId).catch(() => null);
    const afterDraft = ensureChannelActive();
    if (afterDraft !== null) return afterDraft;
    if (draft === null) {
      return jsonError(c, 404, 'not_found', '工作流草稿不存在');
    }
    const graph = draft.graph;

    // 1) Missing environment bindings: structured 409 before any run row / breaker slot.
    const environmentRows: EnvironmentVariableMeta[] =
      deps.environment === undefined
        ? []
        : await deps.environment.list().catch(() => [] as EnvironmentVariableMeta[]);
    const afterEnv = ensureChannelActive();
    if (afterEnv !== null) return afterEnv;
    const gaps = evaluateMissingEnvBindings({
      graph,
      blackboard: draft.blackboard,
      environment: environmentRows,
    });
    if (gaps.length > 0) {
      const message = `试跑前缺少必需环境变量：${gaps
        .map((gap) => gap.key)
        .join('、')}。请通过 GET /api/migration/environment-variables 查看状态，并用 POST /api/migration/secrets/import-file、import-value 或 placeholders 补齐后再试跑。`;
      return jsonError(c, 409, 'missing_env_bindings', message, { gaps, details: { gaps } });
    }

    // 2) 3A account preflight.
    let accountOverrides = body['accountSelections'];
    if (accountOverrides !== undefined) {
      if (!isPlainRecord(accountOverrides)) {
        return jsonError(c, 400, 'invalid_request', 'accountSelections 必须是 { 步骤ID: 账号 } 形式的对象');
      }
      if (deps.browserAccount !== undefined) {
        const accounts = await deps.browserAccount.list().catch(() => []);
        const afterSelectionAccounts = ensureChannelActive();
        if (afterSelectionAccounts !== null) return afterSelectionAccounts;
        const selectionError = validateAccountSelections(
          graph,
          accounts,
          accountOverrides,
          Date.now(),
        );
        if (selectionError !== null) {
          return jsonError(c, 409, 'account_not_ready', selectionError);
        }
      }
    }
    if (deps.browserAccount !== undefined) {
      const accounts = await deps.browserAccount.list().catch(() => []);
      const afterAccountList = ensureChannelActive();
      if (afterAccountList !== null) return afterAccountList;
      if (accounts.length > 0) {
        const skills = await listSkills(deps.config.skillsRoot).catch(() => []);
        const afterSkills = ensureChannelActive();
        if (afterSkills !== null) return afterSkills;
        const stepNodes = graph.nodes.filter(
          (node): node is StepNode => node.nodeType === 'step',
        );
        const mutations = stepNodes.map(
          (node) =>
            ({
              kind: 'updateStep',
              nodeId: node.id,
              patch: { config: node.config ?? {} },
            }) as unknown as GraphMutation,
        );
        const violations = validateProposalAccountBindings({
          graph,
          mutations,
          accounts,
          skills,
        });
        if (violations.length > 0) {
          return jsonError(
            c,
            409,
            'account_not_ready',
            `浏览器步骤需要先指定要使用的网站账号：${violations
              .map((violation) => violation.error)
              .join('；')}`,
            { violations },
          );
        }
      }
    }

    const afterAccounts = ensureChannelActive();
    if (afterAccounts !== null) return afterAccounts;

    // 3) Model preflight (catalog optional for minimal local/unwired test harnesses).
    let imageStepIds: string[] = [];
    if (deps.catalog !== undefined) {
      let stepNeeds: Awaited<ReturnType<typeof deriveRunModelStepNeeds>> = {
        imageStepIds: [],
        visionStepIds: [],
      };
      try {
        stepNeeds = await deriveRunModelStepNeeds(deps.config.skillsRoot, graph);
      } catch {
        stepNeeds = { imageStepIds: [], visionStepIds: [] };
      }
      const afterStepNeeds = ensureChannelActive();
      if (afterStepNeeds !== null) return afterStepNeeds;
      imageStepIds = stepNeeds.imageStepIds;
      const [providers, models, defaults] = await Promise.all([
        typeof deps.catalog.listProviders === 'function'
          ? deps.catalog.listProviders().catch(() => [] as ProviderView[])
          : Promise.resolve([] as ProviderView[]),
        typeof deps.catalog.listModels === 'function'
          ? deps.catalog.listModels().catch(() => [] as ModelView[])
          : Promise.resolve([] as ModelView[]),
        typeof deps.catalog.readDefaults === 'function'
          ? deps.catalog.readDefaults().catch(() => null)
          : Promise.resolve(null),
      ]);
      const afterModelCatalog = ensureChannelActive();
      if (afterModelCatalog !== null) return afterModelCatalog;
      const providerEnabled = new Map(providers.map((provider) => [provider.id, provider.enabled]));
      const runModels: RunModelCatalogEntry[] = models.map((model) => ({
        modelId: model.id,
        modelKey: model.modelKey,
        displayName: model.displayName,
        kind: model.kind,
        providerId: model.providerId,
        providerName: model.providerName,
        protocol: model.protocol,
        enabled: model.enabled,
        ...(providerEnabled.has(model.providerId)
          ? { providerEnabled: providerEnabled.get(model.providerId) }
          : {}),
        capabilities: model.capabilities,
        defaults: model.defaults,
        visionState: model.visionState,
      }));
      const runDefaults: RunModelCatalog['defaults'] = {
        ...(defaults !== null && typeof defaults.llmModelId === 'string' && defaults.llmModelId !== ''
          ? { llm: defaults.llmModelId }
          : {}),
        ...(defaults !== null && typeof defaults.imageModelId === 'string' && defaults.imageModelId !== ''
          ? { image: defaults.imageModelId }
          : {}),
      };
      let readySet: ModelReadySet;
      if (typeof deps.catalog.ready === 'function') {
        try {
          readySet = await deps.catalog.ready(runModels.map((model) => model.modelId));
        } catch {
          readySet = runModels.map((model) => ({
            ref: model.modelId,
            ok: false,
            reason: 'missing' as const,
            message: '模型不可用',
          }));
        }
      } else {
        // Hand-built test doubles may omit the readiness probe; do not turn that into a false
        // block when the model metadata itself is present and enabled.
        readySet = runModels.map((model) => ({ ref: model.modelId, ok: true }));
      }
      const afterModelReady = ensureChannelActive();
      if (afterModelReady !== null) return afterModelReady;
      const modelCatalog: RunModelCatalog = {
        models: runModels,
        defaults: runDefaults,
        ...(stepNeeds.imageStepIds.length === 0 ? {} : { imageStepIds: stepNeeds.imageStepIds }),
        ...(stepNeeds.visionStepIds.length === 0 ? {} : { visionStepIds: stepNeeds.visionStepIds }),
      };
      if (body['modelOverrides'] !== undefined && !isPlainRecord(body['modelOverrides'])) {
        return jsonError(c, 422, 'invalid_request', 'modelOverrides 必须是对象');
      }
      const modelOverrides = isPlainRecord(body['modelOverrides'])
        ? (body['modelOverrides'] as StartRunModelOverrides)
        : undefined;
      const modelPreflight = evaluateModelPreflight({
        graph,
        catalog: modelCatalog,
        readySet,
        ...(modelOverrides === undefined ? {} : { modelOverrides }),
      });
      if (modelPreflight.blocks.length > 0) {
        const afterModelEvaluate = ensureChannelActive();
        if (afterModelEvaluate !== null) return afterModelEvaluate;
        return jsonError(
          c,
          409,
          'model_not_ready',
          `运行前模型体检未通过：${modelPreflight.blocks
            .map((block) => block.message)
            .join('；')}`,
          { details: { steps: modelPreflight.affectedSteps } },
        );
      }
    }

    const afterModel = ensureChannelActive();
    if (afterModel !== null) return afterModel;

    // 4) MCP preflight. Distinguish "no MCP dependency" from "could not read/check MCP
    // state": a thrown read/check failure is a retryable 503, never a silent pass.
    const mcpDependency = graphHasMcpDependency(graph);
    let mcpPreflight: Awaited<ReturnType<typeof loadStrictMigrationMcpPreflight>> = null;
    if (mcpDependency) {
      try {
        mcpPreflight = await loadStrictMigrationMcpPreflight(deps, graph, assertChannelActive);
      } catch {
        const staleInMcp = ensureChannelActive();
        if (staleInMcp !== null) return staleInMcp;
        return jsonError(
          c,
          503,
          'mcp_preflight_failed',
          '运行前 MCP 预检失败：无法确认工作流引用的 MCP 服务器与工具状态，请稍后重试。',
          {
            retryable: true,
            hint: '本次试跑未启动，也未占用试跑名额；请检查 MCP 配置或稍后安全重试。',
          },
        );
      }
      const afterMcpLoad = ensureChannelActive();
      if (afterMcpLoad !== null) return afterMcpLoad;
      if (mcpPreflight === null) {
        return jsonError(
          c,
          503,
          'mcp_preflight_failed',
          '运行前 MCP 预检失败：无法确认工作流引用的 MCP 服务器与工具状态，请稍后重试。',
          {
            retryable: true,
            hint: '本次试跑未启动，也未占用试跑名额；请检查 MCP 配置或稍后安全重试。',
          },
        );
      }
    }
    const afterMcp = ensureChannelActive();
    if (afterMcp !== null) return afterMcp;
    if (mcpPreflight !== null) {
      const mcpBlocks = [
        ...(mcpPreflight.deterministic === null
          ? []
          : evaluateMcpPreflight(mcpPreflight.deterministic)),
        ...(mcpPreflight.agentic === null
          ? []
          : evaluateAgenticMcpAvailability(mcpPreflight.agentic)),
      ];
      if (mcpBlocks.length > 0) {
        const afterMcpEvaluate = ensureChannelActive();
        if (afterMcpEvaluate !== null) return afterMcpEvaluate;
        return jsonError(
          c,
          409,
          'mcp_not_ready',
          `运行前 MCP 体检未通过：${mcpBlocks.map((block) => block.message).join('；')}`,
          { details: { items: mcpBlocks } },
        );
      }
    }

    // Basic optional request fields.
    const startNodeIdsRaw = body['startNodeIds'];
    if (
      startNodeIdsRaw !== undefined &&
      (!Array.isArray(startNodeIdsRaw) || startNodeIdsRaw.some((id) => typeof id !== 'string'))
    ) {
      return jsonError(c, 400, 'invalid_request', 'startNodeIds 必须是字符串数组');
    }
    const entryInputs = isPlainRecord(body['entryInputs'])
      ? (body['entryInputs'] as Parameters<typeof applyEntryInputs>[1])
      : undefined;
    if (body['entryInputs'] !== undefined && !isPlainRecord(body['entryInputs'])) {
      return jsonError(c, 400, 'invalid_request', 'entryInputs 必须是对象');
    }

    let graphSnapshot = applyAccountSelections(
      applyEntryInputs(graph, entryInputs),
      isPlainRecord(accountOverrides) ? accountOverrides : undefined,
    );
    if (isPlainRecord(body['modelOverrides']) && deps.catalog !== undefined) {
      try {
        graphSnapshot = applyModelOverridesToSteps(
          graphSnapshot,
          body['modelOverrides'] as StartRunModelOverrides,
        );
      } catch {
        // Leave snapshot unchanged if the override shape could not be applied; preflight above
        // already rejected blocks.
      }
    }

    const afterSnapshot = ensureChannelActive();
    if (afterSnapshot !== null) return afterSnapshot;
    const runId = randomUUID();
    // Synchronous reservation BEFORE triggerRun so concurrent requests cannot exceed the cap.
    try {
      channel.beginTrial(graphId, runId, requestGeneration);
    } catch (error) {
      if (error instanceof MigrationChannelClosedError) return closedResponse();
      if (error instanceof MigrationTrialCircuitOpenError) {
        return jsonError(c, 429, 'trial_circuit_open', error.reason, {
          hint: error.hint,
          reason: error.reason,
        });
      }
      throw error;
    }

    const assertSeedActive = (): void => {
      if (
        !channel.isGenerationActive(requestGeneration) ||
        !channel.isTrialReservationActive(runId, requestGeneration)
      ) {
        throw new MigrationChannelClosedError();
      }
    };
    try {
      await seedMigrationEntryArtifacts(
        deps,
        runId,
        graphSnapshot,
        draft.blackboard,
        assertSeedActive,
      );
      if (
        !channel.isGenerationActive(requestGeneration) ||
        !channel.isTrialReservationActive(runId, requestGeneration)
      ) {
        channel.failTrialStart(graphId, runId);
        return closedResponse();
      }
      await deps.durableRunner.runner.triggerRun({
        runId,
        graphSnapshot,
        blackboardSnapshot: draft.blackboard,
        ...(imageStepIds.length === 0 ? {} : { imageStepIds }),
        ...(Array.isArray(startNodeIdsRaw)
          ? { startNodeIds: startNodeIdsRaw as string[] }
          : body['fromNodeId'] !== undefined && typeof body['fromNodeId'] === 'string'
            ? { startNodeIds: [body['fromNodeId']] }
            : {}),
        ...(isPlainRecord(body['trialScope'])
          ? { trialScope: body['trialScope'] as never }
          : {}),
        ...(isPlainRecord(body['frozenLists'])
          ? { frozenLists: body['frozenLists'] as Record<string, string> }
          : {}),
      });
    } catch {
      if (
        !channel.isGenerationActive(requestGeneration) ||
        !channel.isTrialReservationActive(runId, requestGeneration)
      ) {
        await Promise.allSettled([
          channel.abortTrialRun(runId),
          abortRunById(deps, runId),
        ]);
        channel.failTrialStart(graphId, runId);
        return closedResponse();
      }
      channel.failTrialStart(graphId, runId);
      return jsonError(c, 500, 'trigger_failed', '启动试跑失败，请检查运行环境后重试');
    }
    if (
      !channel.isGenerationActive(requestGeneration) ||
      !channel.isTrialReservationActive(runId, requestGeneration)
    ) {
      // The channel closed (or the reservation was canceled) while `triggerRun` was running:
      // the run row may now exist, so abort it explicitly to avoid an orphan run.
      await Promise.allSettled([
        channel.abortTrialRun(runId),
        abortRunById(deps, runId),
      ]);
      channel.failTrialStart(graphId, runId);
      return closedResponse();
    }
    return c.json({ runId, status: 'queued' }, 201);
  });

  api.get('/runs/:runId', async (c) => {
    const requestGeneration = channel.generation;
    const runId = c.req.param('runId');
    const built = await buildRunResponse(deps, channel, runId, requestGeneration);
    if (!built.ok) {
      return jsonError(c, built.status, built.code, built.message);
    }
    return c.json(built.view);
  });

  api.post('/runs/:runId/abort', async (c) => {
    const requestGeneration = channel.generation;
    const parsed = await readJsonBody(c);
    if (!parsed.ok) return parsed.response;
    const afterBody = closedResponseFor(c, requestGeneration);
    if (afterBody !== null) return afterBody;
    const runId = c.req.param('runId');
    const runRows = await safeRows<Record<string, unknown>>(
      deps.db
        .select({ id: runs.id, graphId: runs.graphId, status: runs.status })
        .from(runs)
        .where(and(eq(runs.id, runId), eq(runs.workspaceId, workspaceId)))
        .limit(1) as unknown as PromiseLike<Record<string, unknown>[]>,
    );
    const afterRows = closedResponseFor(c, requestGeneration);
    if (afterRows !== null) return afterRows;
    const row = runRows[0];
    if (row === undefined) return jsonError(c, 404, 'not_found', '运行不存在');
    const graphId = typeof row['graphId'] === 'string' ? row['graphId'] : '';
    const beforeScope = closedResponseFor(c, requestGeneration);
    if (beforeScope !== null) return beforeScope;
    if (!channel.allowsGraph(graphId)) {
      return jsonError(c, 403, 'scope_forbidden', '该运行所在工作流超出当前迁移通道作用域');
    }
    const beforeAbort = closedResponseFor(c, requestGeneration);
    if (beforeAbort !== null) return beforeAbort;
    try {
      const result = await abortRunById(deps, runId);
      const afterAbort = closedResponseFor(c, requestGeneration);
      if (afterAbort !== null) return afterAbort;
      if (result === null) return jsonError(c, 404, 'not_found', '运行不存在');
      channel.observeRunStatus(runId, result.status ?? 'aborted', requestGeneration);
      return c.json({ runId, ...result });
    } catch {
      const stale = closedResponseFor(c, requestGeneration);
      if (stale !== null) return stale;
      return jsonError(c, 500, 'internal_error', '中止运行失败');
    }
  });

  api.all('*', (c) => jsonError(c, 404, 'not_found', '迁移通道不存在该接口'));
  return api;
}

async function seedMigrationEntryArtifacts(
  deps: Dependencies,
  runId: string,
  graph: GraphIR,
  blackboard: BlackboardSnapshot,
  assertActive?: () => void,
): Promise<void> {
  const produced = new Set(
    graph.edges
      .filter((edge) => edge.direction === 'step_to_artifact')
      .map((edge) => edge.target),
  );
  for (const node of graph.nodes) {
    if (node.nodeType !== 'artifact') continue;
    if (produced.has(node.id)) continue;
    const input = node.sourceInput;
    if (input === undefined) continue;
    assertActive?.();
    const body = await encodeEntryBody(deps, node.dataType.media, input, blackboard);
    assertActive?.();
    if (body === null) continue;
    const key = `runs/${runId}/${node.id}-source.${MEDIA_EXTENSIONS[body.type]}`;
    const storageUri = await deps.storage.putObject(key, body.bytes, body.contentType);
    assertActive?.();
    await deps.recordArtifact({
      artifactId: randomUUID(),
      runId,
      nodeId: node.id,
      attempt: 1,
      inputHash: createHash('sha256').update(new Uint8Array(body.bytes)).digest('hex'),
      type: body.type,
      summary: body.summary,
      storageUri,
      sizeBytes: body.bytes.byteLength,
      origin: 'run',
    });
  }
}
