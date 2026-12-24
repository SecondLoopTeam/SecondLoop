import type { AgentTool, AgentToolResult } from '@earendil-works/pi-agent-core';
import {
  McpClient,
  createMcpResultSchema,
  createMcpToolName,
  limitMcpContent,
  normalizeMcpInputSchema,
  toMcpModelContent,
  type McpOutputSaver,
  type McpTransport,
  type Tool as McpToolDefinition,
} from '@earendil-works/pi-mcp';

/**
 * Wrap MCP server tools as `AgentTool`s.
 *
 * `pi-agent-core` and `pi-mcp` deliberately do not know about each other, so this adapter is
 * the only place the two contracts meet. Three properties are load-bearing:
 *
 * 1. Names are `mcp__<server>__<tool>`, sanitized and hash-suffixed past 64 characters. Two
 *    tools can sanitize onto the same name (`a-b` and `a_b`), so collisions are resolved
 *    across the whole set rather than per server.
 * 2. Input schemas are normalized to object schemas with `properties`. Servers do omit
 *    `type` or send `{}`, and some providers reject the result.
 * 3. A tool the Skill did not allow is not merely filtered out of the prompt — it is absent
 *    from the tool set, so the model cannot call it even if it guesses the name.
 */

/** One connected MCP server, ready to be turned into tools. */
export interface McpServerConnection {
  /** Server name as it appears in the tool namespace, e.g. `files`. */
  server: string;
  client: McpClient;
  tools: readonly McpToolDefinition[];
}

/**
 * Host environment / browser-account administration tools (Issue #47 WP3).
 *
 * These are builder / control-plane tools only. A sandboxed Skill must never be able to call
 * them — not even by listing one in `SKILL.md`'s `allowedTools` or if a compromised MCP server
 * advertises a tool with one of these names. Filtering happens on the bare tool name so both
 * `mcp__server__tool` and the bare browser-server form are covered.
 */
export const SKILL_FORBIDDEN_TOOL_NAMES: ReadonlySet<string> = new Set<string>([
  'list_environment_variables',
  'list_browser_accounts',
  'bind_step_environment',
  'create_environment_variable',
  'update_environment_variable',
  'request_browser_account_login',
  'read_environment_variable',
  'delete_environment_variable',
  'reveal_environment_variable',
]);

/** True when a tool name (bare or `mcp__<server>__<tool>`) may never reach a Skill. */
export function isSkillForbiddenToolName(name: string): boolean {
  const bare = name.startsWith('mcp__') ? name.slice(name.lastIndexOf('__') + 2) : name;
  return SKILL_FORBIDDEN_TOOL_NAMES.has(bare);
}

export interface McpToolAdapterOptions {
  /**
   * `SKILL.md` `allowedTools`. When present, only these names survive; a name may be the
   * fully qualified `mcp__server__tool` or the bare `tool` for any server.
   */
  allowedTools?: readonly string[];
  /**
   * Where to save output too large for the model to read inline. `pi-mcp` truncates the
   * model-facing text to a fixed budget regardless; this only decides whether the full text
   * stays reachable, so the workspace writer supplies it.
   */
  saveOutput?: McpOutputSaver;
}

/** A connected server plus the tools it contributes. */
export interface McpToolBundle {
  tools: AgentTool[];
  /** Server name to the tool names it contributed, for diagnostics and the system prompt. */
  contributed: Record<string, string[]>;
  /**
   * Server name to the `initialize.instructions` text the server advertised (Issue #30
   * §1.3-L2). Empty when no server sent instructions.
   */
  instructions: Record<string, string>;
  close: () => Promise<void>;
}

export async function connectMcpServer(
  server: string,
  transport: McpTransport,
  options: { requestTimeoutMs?: number } = {},
): Promise<McpServerConnection> {
  const client = new McpClient({
    name: 'secondloop-skill-runner',
    version: '0.1.0',
    requestTimeoutMs: options.requestTimeoutMs ?? 30_000,
  });
  await client.connect(transport);
  const tools = await client.listTools();
  return { server, client, tools };
}

/**
 * Turn connected servers into `AgentTool`s. Returns the tools plus a `close` that releases
 * every transport — the harness calls it in a `finally` so a crashed Skill cannot leak
 * server processes.
 */
export function toAgentTools(
  connections: readonly McpServerConnection[],
  options: McpToolAdapterOptions = {},
): McpToolBundle {
  const taken = new Set<string>();
  const tools: AgentTool[] = [];
  const contributed: Record<string, string[]> = {};
  const instructions: Record<string, string> = {};
  const allow = options.allowedTools === undefined ? null : new Set(options.allowedTools);
  // There is normally exactly one controlled-browser server. When there is, its tools are
  // registered under their bare names (`browser_goto`) instead of the qualified
  // `mcp__browser__browser_goto`, because `SKILL.md` documents and the model writes the bare
  // form. Registering the bare name makes the prompt and the tool schema agree, so a model
  // that follows the prose no longer gets "Tool not found". A second browser server, or a
  // name already taken, falls back to the qualified (de-collided) form below.
  const soleBrowserServer =
    connections.filter((connection) => connection.server === 'browser').length === 1;

  for (const connection of connections) {
    const names: string[] = [];
    // The control plane injects the constant four-meta-tool gateway under the reserved
    // server name `mcp` (Issue #93). That connection is already scoped by the job token's
    // `claims.servers` and the gateway's fail-closed layers, and the model needs its
    // meta-tools to reach any mounted server at all — so a `SKILL.md` allow-list must not
    // filter it out. Forbidden admin tools are still dropped below.
    const isGatewayConnection = connection.server === 'mcp';
    for (const definition of connection.tools) {
      const qualified = createMcpToolName(connection.server, definition.name, (name) =>
        taken.has(name),
      );
      const bareName = definition.name.replace(/[^A-Za-z0-9_]/g, '_');
      const registered =
        soleBrowserServer &&
        connection.server === 'browser' &&
        bareName.length <= 64 &&
        !taken.has(bareName)
          ? bareName
          : qualified;
      // A sanitization collision means two MCP tools map to one name. The hash suffix from
      // `createMcpToolName` already separates them; if it still collides, drop the later one
      // rather than letting the model call whichever won.
      if (taken.has(registered)) continue;
      // Never expose a control-plane environment/account admin tool to a sandboxed Skill,
      // even if the server advertises it or `allowedTools` names it.
      if (isSkillForbiddenToolName(definition.name) || isSkillForbiddenToolName(registered)) {
        continue;
      }
      if (
        !isGatewayConnection &&
        allow !== null &&
        !isAllowed(allow, connection.server, definition.name, registered)
      ) {
        continue;
      }
      taken.add(registered);
      names.push(registered);
      tools.push(buildTool(connection, definition, registered, options));
    }
    if (names.length > 0) contributed[connection.server] = names;
    // `pi-mcp` exposes the server's `initialize.instructions` on the connected client.
    const serverInstructions = connection.client.instructions?.trim() ?? '';
    if (serverInstructions !== '') instructions[connection.server] = serverInstructions;
  }

  return {
    tools,
    contributed,
    instructions,
    close: async () => {
      await Promise.allSettled(connections.map((connection) => connection.client.close()));
    },
  };
}

function isAllowed(
  allow: ReadonlySet<string>,
  server: string,
  toolName: string,
  qualified: string,
): boolean {
  // `qualified` is the name the tool was registered under (bare for the single browser
  // server). A Skill may still declare the canonical `mcp__<server>__<tool>` form, so accept
  // that too — otherwise bare registration would silently drop a qualified declaration.
  return (
    allow.has(qualified) ||
    allow.has(toolName) ||
    allow.has(`mcp__${server}`) ||
    allow.has(`mcp__${server}__${toolName}`)
  );
}

function buildTool(
  connection: McpServerConnection,
  definition: McpToolDefinition,
  qualified: string,
  options: McpToolAdapterOptions,
): AgentTool {
  const server = connection.server;
  const client = connection.client;

  return {
    name: qualified,
    label: definition.title ?? `${server}: ${definition.name}`,
    description: definition.description ?? `MCP tool ${definition.name} on server ${server}.`,
    parameters: normalizeMcpInputSchema(definition.inputSchema ?? {}) as never,
    outputSchema: createMcpResultSchema(definition.outputSchema),
    execute: async (
      _toolCallId: string,
      params: unknown,
      signal?: AbortSignal,
    ): Promise<AgentToolResult> => {
      const result = await client.callTool(definition.name, asArguments(params), { signal });
      const modelContent = await toMcpModelContent(server, result);
      const limited = await limitMcpContent(modelContent, options.saveOutput);

      const content = limited.content.map((block) =>
        block.type === 'text'
          ? { type: 'text' as const, text: block.text }
          : { type: 'image' as const, data: block.data, mimeType: block.mimeType },
      );

      // `isError` is the MCP protocol's own failure flag. It must survive as an error result
      // rather than being flattened into text: the agent loop and the UI branch on it.
      return {
        content,
        details: {
          server,
          tool: definition.name,
          isError: result.isError === true,
          ...(limited.fullOutputPath === undefined
            ? {}
            : { fullOutputPath: limited.fullOutputPath }),
        },
        ...(result.isError === true ? { isError: true } : {}),
      };
    },
  };
}

/**
 * Tool arguments arrive as `unknown` because a model can emit anything. MCP requires an
 * object, so a non-object becomes empty arguments rather than a transport-level error the
 * server would report as a protocol violation.
 */
function asArguments(params: unknown): Record<string, unknown> {
  return typeof params === 'object' && params !== null && !Array.isArray(params)
    ? (params as Record<string, unknown>)
    : {};
}
