/**
 * Issue #89 WP2 · section 3A: deterministic MCP pre-run check and drift classification.
 *
 * Pure, table-driven and IO-free so it can back both the browser preflight dialog and the
 * server-side `POST /api/runs` hard gate from a single implementation (the same discipline the
 * model preflight follows). It reasons about three families of finding, exactly as the Issue §5
 * spec splits them:
 *
 * - **compatible** (`kind: 'compatible'`) — a silent pass: an unrelated tool was added, the
 *   target tool gained an optional / defaulted argument, the title or description changed, or
 *   the schema grew a property that no step field maps.
 * - **broken** (`kind: 'broken'`) — a destructive change that must block and offer "let the AI
 *   re-adapt this step": the target tool was removed, or disabled by the user, or a required
 *   argument with no default was added, or an already-mapped argument was removed or changed to
 *   an incompatible type.
 * - **unavailable** (`kind: 'unavailable'`) — a non-drift availability failure: the server was
 *   disabled or deleted, its OAuth sign-in expired, a referenced sensitive env var is missing,
 *   or the server is unreachable.
 *
 * `evaluateMcpPreflight` maps those findings into `PreflightItem[]` so the run gate can merge
 * them with the model findings and return one consistent 409.
 */
import type { PreflightItem } from '../contracts/preflight.js';
import { canonicalJson } from '../crypto/canonical-json.js';
import { sha256Hex } from '../crypto/sha256.js';
import type {
  McpDriftKind,
  RunMcpSnapshotServer,
  RunMcpSnapshotV1,
} from '../ports/mcp.js';

/** The schema facts a snapshot carries for one referenced tool (the frozen baseline). */
export interface McpPreflightSnapshotTool {
  name: string;
  schemaHash: string;
  requiredParamsHash: string;
  /** Optional: present only when the caller kept the full baseline schema (not persisted). */
  inputSchema?: Record<string, unknown>;
}

/** A resolved availability verdict plus the current schema for one tool. */
export interface McpPreflightToolState {
  serverId: string;
  toolName: string;
  /** Whether the operator's per-tool "允许 AI 使用" switch is on. */
  enabled: boolean;
  schemaHash: string;
  requiredParamsHash?: string;
  /** The live JSON schema, when the caller could read it; enables precise drift reasons. */
  inputSchema?: Record<string, unknown>;
}

/** Current state of one referenced server (availability only — never a credential). */
export interface McpPreflightServerState {
  serverId: string;
  name?: string;
  /** Defaults to `true` when omitted; `false` means the operator disabled the server. */
  enabled?: boolean;
  /** True when the server row no longer exists (deleted). */
  missing?: boolean;
  /** OAuth connection status for a remote OAuth server; absent for stdio / no-auth. */
  oauthStatus?: 'authorized' | 'needs-auth' | 'expired';
  /** Names of referenced sensitive env vars that are not currently set. */
  missingEnvKeys?: readonly string[];
  /** Human-readable header/credential slots whose vault/env backing is not ready. */
  missingCredentialSlots?: readonly string[];
  /** True when a connectivity probe failed to reach the server. */
  unreachable?: boolean;
  /** Pure-Chinese operator reason from the failed probe (never a raw English stack). */
  unreachableReason?: string;
}

/** One deterministic MCP step read off the graph. */
export interface McpPreflightStep {
  nodeId: string;
  nodeLabel?: string;
  serverId: string;
  toolName: string;
  arguments: Record<string, unknown>;
}

/**
 * One server-level dynamic mount read off a `kind:'skill'` step (Issue #93). Unlike a
 * deterministic step it names no fixed tool: the model composes tools of the whole server at run
 * time, so preflight can only judge availability, never per-tool structural drift.
 */
export interface McpPreflightServerMount {
  nodeId: string;
  nodeLabel?: string;
  serverId: string;
  /** The step's narrowed tool range; absent means every operator-enabled tool. */
  allowedTools?: string[];
}

/** The full input to {@link evaluateAgenticMcpAvailability}. */
export interface McpAgenticPreflightInput {
  mounts: readonly McpPreflightServerMount[];
  servers: readonly McpPreflightServerState[];
}

/** The full input to {@link evaluateMcpPreflight}. */
export interface McpPreflightInput {
  steps: readonly McpPreflightStep[];
  servers: readonly McpPreflightServerState[];
  tools: readonly McpPreflightToolState[];
  /**
   * The frozen `runs.mcp_snapshot` baseline. `null`/absent means "no earlier run to compare
   * against"; the current state is then treated as both baseline and current, so only
   * availability and mapped-argument violations are reported (never a phantom drift).
   */
  snapshot?: RunMcpSnapshotV1 | null;
}

/** The classifier's verdict for one step. */
export interface McpDriftClassification {
  kind: McpDriftKind;
  /** Chinese, actionable reason safe to render directly. */
  reason: string;
}

type JsonSchema = Record<string, unknown>;

/**
 * Compute the stable per-tool schema signature frozen into `runs.mcp_snapshot`.
 *
 * `schemaHash` over the whole input schema is the drift oracle; `requiredParamsHash` over only
 * the required arguments that declare no default is the "destructive required-argument added"
 * oracle — adding a required argument WITH a default, or an optional one, leaves it unchanged.
 * Both the snapshot writer and the live preflight compute this the same way so a schema that
 * has not actually changed never reads as drifted.
 */
export function mcpToolSchemaSignature(inputSchema: Record<string, unknown> | undefined): {
  schemaHash: string;
  requiredParamsHash: string;
} {
  const schema = inputSchema ?? {};
  return {
    schemaHash: sha256Hex(canonicalJson(schema)),
    requiredParamsHash: sha256Hex(canonicalJson({ required: requiredWithoutDefault(schema) })),
  };
}

/** A stable hash of a server's referenced tool list (name + schema hash, name-sorted). */
export function mcpToolListHash(
  tools: readonly { name: string; schemaHash: string }[],
): string {
  const canonical = [...tools]
    .map((tool) => ({ name: tool.name, schemaHash: tool.schemaHash }))
    .sort((left, right) => left.name.localeCompare(right.name));
  return sha256Hex(canonicalJson(canonical));
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** `schema.properties` mapped by name; empty when absent or malformed. */
function propertiesOf(schema: JsonSchema | undefined): Map<string, JsonSchema> {
  const map = new Map<string, JsonSchema>();
  const props = schema === undefined ? undefined : asRecord(schema['properties']);
  if (props === undefined) return map;
  for (const [key, value] of Object.entries(props)) {
    const prop = asRecord(value);
    if (prop !== undefined) map.set(key, prop);
  }
  return map;
}

/** The declared JSON-schema type of one property, normalised to a single token. */
function schemaTypeOf(prop: JsonSchema | undefined): string | undefined {
  if (prop === undefined) return undefined;
  const raw = prop['type'];
  if (typeof raw === 'string' && raw !== '') return raw.toLowerCase();
  if (Array.isArray(raw)) {
    const first = raw.find((entry): entry is string => typeof entry === 'string' && entry !== '');
    if (first !== undefined) return first.toLowerCase();
  }
  // Infer from common keywords when `type` is omitted (many MCP tools use these).
  if (prop['properties'] !== undefined || prop['additionalProperties'] !== undefined) return 'object';
  if (prop['items'] !== undefined) return 'array';
  return undefined;
}

/** The required argument names whose property does NOT declare a default value. */
function requiredWithoutDefault(schema: JsonSchema | undefined): string[] {
  if (schema === undefined) return [];
  const required = schema['required'];
  if (!Array.isArray(required)) return [];
  const props = propertiesOf(schema);
  const out: string[] = [];
  for (const name of required) {
    if (typeof name !== 'string' || name === '') continue;
    const prop = props.get(name);
    // A required argument with a server-provided default is satisfiable without the step
    // supplying it, so it is NOT a destructive addition.
    if (prop !== undefined && Object.prototype.hasOwnProperty.call(prop, 'default')) continue;
    out.push(name);
  }
  return out.sort();
}

const IS_INTERPOLATION = /^\{\{[\s\S]*\}\}$/u;

/** The concrete JSON type of an already-interpolated literal, or undefined when unknown. */
function literalJsonType(value: unknown): string | undefined {
  if (typeof value === 'string') {
    // An unresolved interpolation token carries no type information at preflight time.
    if (IS_INTERPOLATION.test(value.trim())) return undefined;
    return 'string';
  }
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  if (typeof value === 'boolean') return 'boolean';
  if (Array.isArray(value)) return 'array';
  if (value !== null && typeof value === 'object') return 'object';
  if (value === null) return 'null';
  return undefined;
}

/** Whether an inferred JSON type can satisfy a declared schema type. */
function typeCompatible(inferred: string, declared: string): boolean {
  if (inferred === declared) return true;
  const numeric = new Set(['number', 'integer']);
  if (numeric.has(inferred) && numeric.has(declared)) return true;
  return false;
}

/**
 * Classify one referenced step's drift against its frozen baseline.
 *
 * The comparison is deliberately conservative: a schema hash change is only `broken` when we
 * can name a concrete, user-visible breakage (a mapped argument removed or type-incompatible,
 * or a required argument with no default the step does not supply). Everything else — an
 * optional argument added, a description tweak, an unrelated property — is `compatible`, so a
 * harmless upstream upgrade never blocks a run.
 */
export function classifyMcpDrift(
  snapshotTool: McpPreflightSnapshotTool | null | undefined,
  currentToolSchema:
    | { schemaHash?: string; inputSchema?: Record<string, unknown>; enabled?: boolean }
    | null
    | undefined,
  nodeArguments: Record<string, unknown>,
): McpDriftClassification {
  // 1. The target tool is gone.
  if (currentToolSchema === null || currentToolSchema === undefined) {
    return { kind: 'broken', reason: '目标工具已不存在，请重新适配此步骤' };
  }
  // 2. The operator disabled the target tool.
  if (currentToolSchema.enabled === false) {
    return { kind: 'broken', reason: '目标工具已被禁用，请到设置中心启用该工具或重新适配此步骤' };
  }
  // 3. No baseline to compare against — nothing can have drifted.
  if (snapshotTool === null || snapshotTool === undefined) {
    return { kind: 'compatible', reason: '首次运行，按当前工具结构执行' };
  }
  // 4. Identical schema hash ⇒ no structural change (title/description tweaks keep this hash).
  if (
    typeof snapshotTool.schemaHash === 'string' &&
    snapshotTool.schemaHash !== '' &&
    snapshotTool.schemaHash === currentToolSchema.schemaHash
  ) {
    return { kind: 'compatible', reason: '工具结构未发生变化' };
  }

  const currentSchema = asRecord(currentToolSchema.inputSchema);
  const baselineSchema = asRecord(snapshotTool.inputSchema);
  const currentProps = propertiesOf(currentSchema);
  const baselineProps = propertiesOf(baselineSchema);
  const mappedKeys = Object.keys(nodeArguments);

  // 5. Already-mapped arguments removed or changed to an incompatible type.
  const violations: string[] = [];
  if (currentSchema !== undefined) {
    for (const key of mappedKeys) {
      const currentProp = currentProps.get(key);
      if (currentProps.size > 0 && currentProp === undefined) {
        violations.push(`已映射参数「${key}」已被删除`);
        continue;
      }
      const currentType = schemaTypeOf(currentProp);
      const baselineType = schemaTypeOf(baselineProps.get(key));
      if (baselineType !== undefined && currentType !== undefined && baselineType !== currentType) {
        if (!typeCompatible(baselineType, currentType) && !typeCompatible(currentType, baselineType)) {
          violations.push(`已映射参数「${key}」的类型由 ${baselineType} 变为 ${currentType}`);
        }
        continue;
      }
      // No baseline schema available: fall back to the concrete argument value's type.
      if (baselineType === undefined && currentType !== undefined) {
        const inferred = literalJsonType(nodeArguments[key]);
        if (inferred !== undefined && !typeCompatible(inferred, currentType)) {
          violations.push(`已映射参数「${key}」的值类型与工具要求（${currentType}）不兼容`);
        }
      }
    }
  }
  if (violations.length > 0) {
    return { kind: 'broken', reason: `工具结构已变化 · 破坏性变更：${violations.join('；')}` };
  }

  // 6. A new required argument with no default that the step does not supply.
  if (currentSchema !== undefined) {
    const missingRequired = requiredWithoutDefault(currentSchema).filter(
      (name) => !Object.prototype.hasOwnProperty.call(nodeArguments, name),
    );
    if (missingRequired.length > 0) {
      return {
        kind: 'broken',
        reason: `工具结构已变化 · 破坏性变更：目标工具新增无默认值必填参数「${missingRequired.join('、')}」，当前步骤未提供`,
      };
    }
  }

  // 7. Everything else is a compatible upgrade (optional param added, description tweak, an
  //    unrelated property added that no mapped field touches).
  return { kind: 'compatible', reason: '工具结构发生了兼容性升级（新增可选参数或描述微调），已静默放行' };
}

/** Look up a server's frozen tool entry from the snapshot. */
function snapshotToolOf(
  snapshot: RunMcpSnapshotV1 | null | undefined,
  serverId: string,
  toolName: string,
): McpPreflightSnapshotTool | undefined {
  const server: RunMcpSnapshotServer | undefined = snapshot?.servers?.find(
    (entry) => entry.serverId === serverId,
  );
  const tool = server?.tools?.find((entry) => entry.name === toolName);
  return tool === undefined
    ? undefined
    : { name: tool.name, schemaHash: tool.schemaHash, requiredParamsHash: tool.requiredParamsHash };
}

function blockItem(params: {
  id: string;
  title: string;
  message: string;
  action: PreflightItem['action'];
}): PreflightItem {
  return {
    id: params.id,
    severity: 'block',
    category: 'mcp',
    title: params.title,
    message: params.message,
    ...(params.action === undefined ? {} : { action: params.action }),
  };
}

/**
 * The availability-only verdict for one server, or `undefined` when it is reachable and ready.
 *
 * Pure and shared by both evaluators so the deterministic step path and the agentic dynamic
 * mount path report the same availability failures with the same Chinese copy. `idPrefix`
 * scopes the item id: the deterministic path passes `block:mcp:<nodeId>` (unchanged), while the
 * agentic path adds the server id so two mounts of one node cannot collide.
 */
function serverAvailabilityItem(params: {
  idPrefix: string;
  label: string;
  serverId: string;
  server: McpPreflightServerState | undefined;
}): PreflightItem | undefined {
  const { idPrefix, label, serverId, server } = params;
  if (server === undefined || server.missing === true) {
    return blockItem({
      id: `${idPrefix}:server-missing`,
      title: 'MCP 服务器不可用',
      message: `步骤「${label}」引用的 MCP 服务器已删除，请到设置中心重新配置后再运行`,
      action: { kind: 'open-mcp', serverId },
    });
  }
  if (server.enabled === false) {
    return blockItem({
      id: `${idPrefix}:server-disabled`,
      title: 'MCP 服务器已停用',
      message: `步骤「${label}」引用的 MCP 服务器「${server.name ?? serverId}」已停用，请先在设置中心启用后再运行`,
      action: { kind: 'open-mcp', serverId },
    });
  }
  if (server.oauthStatus === 'needs-auth' || server.oauthStatus === 'expired') {
    return blockItem({
      id: `${idPrefix}:oauth-${server.oauthStatus}`,
      title: 'MCP 授权已失效',
      message:
        server.oauthStatus === 'expired'
          ? `步骤「${label}」的 MCP 服务器「${server.name ?? serverId}」授权已过期，请到设置中心重新授权后再运行`
          : `步骤「${label}」的 MCP 服务器「${server.name ?? serverId}」需要重新授权，请到设置中心完成授权后再运行`,
      action: { kind: 'open-mcp', serverId },
    });
  }
  if ((server.missingEnvKeys?.length ?? 0) > 0) {
    return blockItem({
      id: `${idPrefix}:missing-env`,
      title: '缺少引用的敏感环境变量',
      message: `步骤「${label}」的 MCP 服务器缺少引用的敏感环境变量：${server.missingEnvKeys?.join('、')}，请到设置中心补齐后再运行`,
      action: { kind: 'open-mcp', serverId },
    });
  }
  if ((server.missingCredentialSlots?.length ?? 0) > 0) {
    return blockItem({
      id: `${idPrefix}:missing-credential`,
      title: '缺少 MCP 凭据',
      message: `步骤「${label}」的 MCP 服务器有凭据未就绪：${server.missingCredentialSlots?.join('、')}，请到设置中心补齐后再运行`,
      action: { kind: 'open-mcp', serverId },
    });
  }
  if (server.unreachable === true) {
    return blockItem({
      id: `${idPrefix}:server-unreachable`,
      title: 'MCP 服务器不可达',
      message:
        server.unreachableReason === undefined || server.unreachableReason === ''
          ? `步骤「${label}」的 MCP 服务器「${server.name ?? serverId}」探测不可达，请检查连接配置后再运行`
          : `步骤「${label}」的 MCP 服务器「${server.name ?? serverId}」不可达：${server.unreachableReason}`,
      action: { kind: 'open-mcp', serverId },
    });
  }
  return undefined;
}

/**
 * Turn the graph's MCP steps plus the current server/tool state and the frozen snapshot into
 * blocking `PreflightItem[]`. Availability problems are reported first (they make the tool
 * impossible to reach at all); only a reachable step is then checked for structural drift.
 */
export function evaluateMcpPreflight(input: McpPreflightInput): PreflightItem[] {
  const items: PreflightItem[] = [];
  const serverById = new Map(input.servers.map((entry) => [entry.serverId, entry] as const));
  const toolByKey = new Map(
    input.tools.map((entry) => [`${entry.serverId}\u0000${entry.toolName}`, entry] as const),
  );

  for (const step of input.steps) {
    const label = step.nodeLabel ?? step.nodeId;
    const server = serverById.get(step.serverId);

    // --- Availability (non-drift) -------------------------------------------------------
    const availability = serverAvailabilityItem({
      idPrefix: `block:mcp:${step.nodeId}`,
      label,
      serverId: step.serverId,
      server,
    });
    if (availability !== undefined) {
      items.push(availability);
      continue;
    }

    // --- Structural drift ---------------------------------------------------------------
    const toolState = toolByKey.get(`${step.serverId}\u0000${step.toolName}`);
    const snapshotTool = snapshotToolOf(input.snapshot, step.serverId, step.toolName);
    const classification = classifyMcpDrift(
      snapshotTool,
      toolState === undefined
        ? null
        : {
            ...(toolState.schemaHash === '' ? {} : { schemaHash: toolState.schemaHash }),
            ...(toolState.inputSchema === undefined
              ? {}
              : { inputSchema: toolState.inputSchema }),
            enabled: toolState.enabled,
          },
      step.arguments,
    );
    if (classification.kind === 'broken') {
      items.push(
        blockItem({
          id: `block:mcp:${step.nodeId}:drift-broken`,
          title: 'MCP 工具结构已变化 · 破坏性变更',
          message: `步骤「${label}」：${classification.reason}`,
          action: { kind: 'adapt-mcp-step', nodeId: step.nodeId },
        }),
      );
    }
  }

  return items;
}

/**
 * Availability-only preflight for a `kind:'skill'` step's dynamic MCP mounts (Issue #93).
 *
 * A skill that mounts servers composes tools at run time, so there is no frozen per-tool schema to
 * compare and — by design — structural drift is *not* classified here (a `toolListHash` change on
 * a whole-server mount must not block a run). This evaluator therefore produces only the
 * availability-class blocks — a deleted or disabled server, an expired / needs-auth OAuth
 * connection, a missing env var or credential slot, or an unreachable server — reusing the exact
 * copy and `open-mcp` action of {@link evaluateMcpPreflight}. A healthy mount contributes nothing.
 */
export function evaluateAgenticMcpAvailability(input: McpAgenticPreflightInput): PreflightItem[] {
  const items: PreflightItem[] = [];
  const serverById = new Map(input.servers.map((entry) => [entry.serverId, entry] as const));

  for (const mount of input.mounts) {
    const label = mount.nodeLabel ?? mount.nodeId;
    // Include the server id in the id prefix: one skill step may mount several servers, so two
    // failures of the same kind must not collapse into one id.
    const item = serverAvailabilityItem({
      idPrefix: `block:mcp:${mount.nodeId}:${mount.serverId}`,
      label,
      serverId: mount.serverId,
      server: serverById.get(mount.serverId),
    });
    if (item !== undefined) items.push(item);
  }

  return items;
}
