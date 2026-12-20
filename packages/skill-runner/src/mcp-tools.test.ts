import type { McpClient, Tool as McpToolDefinition } from '@earendil-works/pi-mcp';
import { describe, expect, it } from 'vitest';
import { toAgentTools, type McpServerConnection } from './mcp-tools.js';

/**
 * The adapter is the only place `pi-agent-core` and `pi-mcp` meet, so what is asserted here
 * is the translation itself: how names are formed and de-collided, how a malformed schema is
 * repaired, and that `allowedTools` removes a tool rather than merely hiding it.
 */

interface StubCall {
  tool: string;
  args: Record<string, unknown>;
}

function stubConnection(
  server: string,
  definitions: readonly Partial<McpToolDefinition>[],
  calls: StubCall[],
  result: unknown = { content: [{ type: 'text', text: 'ok' }] },
): McpServerConnection {
  const client = {
    callTool: async (tool: string, args: Record<string, unknown>) => {
      calls.push({ tool, args });
      return result;
    },
    close: async () => {},
  } as unknown as McpClient;

  const tools = definitions.map((definition, index) => ({
    name: definition.name ?? `tool_${index}`,
    description: definition.description,
    inputSchema: definition.inputSchema ?? {},
    outputSchema: definition.outputSchema,
  })) as McpToolDefinition[];

  return { server, client, tools };
}

describe('toAgentTools', () => {
  it('names tools mcp__<server>__<tool> and normalizes a schema that omits properties', () => {
    const bundle = toAgentTools([stubConnection('files', [{ name: 'read_file' }], [])]);

    expect(bundle.tools).toHaveLength(1);
    const tool = bundle.tools[0];
    expect(tool?.name).toBe('mcp__files__read_file');
    expect(bundle.contributed).toEqual({ files: ['mcp__files__read_file'] });

    // A provider rejects an object schema with no `properties`; the adapter must repair it.
    const parameters = tool?.parameters as { type?: string; properties?: unknown };
    expect(parameters.type).toBe('object');
    expect(parameters.properties).toEqual({});
  });

  it('registers bare tool names for a single browser server so SKILL.md prose matches', () => {
    // The controlled browser is one server (`browser`); its SKILL.md documents and the model
    // writes `browser_goto`, not `mcp__browser__browser_goto`. Register the bare name so the
    // schema and the prose agree and a prose-following call is not "Tool not found".
    const bundle = toAgentTools([
      stubConnection('browser', [{ name: 'browser_goto' }, { name: 'browser_snapshot' }], []),
    ]);

    expect(bundle.tools.map((tool) => tool.name)).toEqual(['browser_goto', 'browser_snapshot']);
    expect(bundle.contributed).toEqual({ browser: ['browser_goto', 'browser_snapshot'] });
  });

  it('falls back to qualified names when two browser servers would collide on the bare name', () => {
    // More than one browser server (or a taken bare name) must not silently shadow one tool
    // with another, so every tool keeps its qualified, de-collided name.
    const bundle = toAgentTools([
      stubConnection('browser', [{ name: 'browser_goto' }], []),
      stubConnection('browser', [{ name: 'browser_goto' }], []),
    ]);

    const names = bundle.tools.map((tool) => tool.name);
    expect(names).toHaveLength(2);
    expect(new Set(names).size).toBe(2);
    expect(names.every((name) => name.startsWith('mcp__browser__'))).toBe(true);
  });

  it('shortens a name past 64 characters instead of emitting an invalid one', () => {
    const longName = `read_${'x'.repeat(90)}`;
    const bundle = toAgentTools([stubConnection('server', [{ name: longName }], [])]);

    const name = bundle.tools[0]?.name ?? '';
    expect(name.length).toBeLessThanOrEqual(64);
    expect(name.startsWith('mcp__server__')).toBe(true);
  });

  it('keeps both tools when two names sanitize onto the same string', () => {
    const bundle = toAgentTools([
      stubConnection('server', [{ name: 'a-b' }, { name: 'a_b' }], []),
    ]);

    const names = bundle.tools.map((tool) => tool.name);
    expect(names).toHaveLength(2);
    expect(new Set(names).size).toBe(2);
  });

  it('omits a tool the Skill did not allow, so it cannot be called at all', () => {
    const calls: StubCall[] = [];
    const bundle = toAgentTools(
      [stubConnection('files', [{ name: 'read_file' }, { name: 'delete_file' }], calls)],
      { allowedTools: ['read_file'] },
    );

    expect(bundle.tools.map((tool) => tool.name)).toEqual(['mcp__files__read_file']);
    expect(bundle.contributed).toEqual({ files: ['mcp__files__read_file'] });
  });

  it('accepts a fully qualified name or a whole-server grant in allowedTools', () => {
    const byQualified = toAgentTools(
      [stubConnection('files', [{ name: 'read_file' }, { name: 'delete_file' }], [])],
      { allowedTools: ['mcp__files__delete_file'] },
    );
    expect(byQualified.tools.map((tool) => tool.name)).toEqual(['mcp__files__delete_file']);

    const byServer = toAgentTools(
      [stubConnection('files', [{ name: 'read_file' }, { name: 'delete_file' }], [])],
      { allowedTools: ['mcp__files'] },
    );
    expect(byServer.tools.map((tool) => tool.name)).toEqual([
      'mcp__files__read_file',
      'mcp__files__delete_file',
    ]);
  });

  it('still selects a browser tool a Skill declares under its qualified name', () => {
    // Bare registration must not drop a declaration written as `mcp__browser__browser_goto`.
    const bundle = toAgentTools([stubConnection('browser', [{ name: 'browser_goto' }], [])], {
      allowedTools: ['mcp__browser__browser_goto'],
    });
    expect(bundle.tools.map((tool) => tool.name)).toEqual(['browser_goto']);
  });

  it('passes the original MCP tool name to the server, not the namespaced one', async () => {
    const calls: StubCall[] = [];
    const bundle = toAgentTools(
      [stubConnection('files', [{ name: 'read_file' }], calls)],
    );

    await bundle.tools[0]?.execute('call-1', { path: '/workspace/input/a.txt' });

    expect(calls).toEqual([
      { tool: 'read_file', args: { path: '/workspace/input/a.txt' } },
    ]);
  });

  it('turns a non-object argument payload into empty arguments', async () => {
    const calls: StubCall[] = [];
    const bundle = toAgentTools([stubConnection('files', [{ name: 'read_file' }], calls)]);

    await bundle.tools[0]?.execute('call-1', 'not-an-object');

    expect(calls[0]?.args).toEqual({});
  });

  it('surfaces the MCP error flag instead of flattening it into text', async () => {
    const bundle = toAgentTools([
      stubConnection('files', [{ name: 'read_file' }], [], {
        content: [{ type: 'text', text: 'no such file' }],
        isError: true,
      }),
    ]);

    const result = await bundle.tools[0]?.execute('call-1', {});

    expect(result?.isError).toBe(true);
    expect(result?.content).toEqual([{ type: 'text', text: 'no such file' }]);
    expect((result?.details as { isError: boolean }).isError).toBe(true);
  });

  it('passes an MCP image block through untouched alongside text metadata', async () => {
    const bundle = toAgentTools([
      stubConnection('browser', [{ name: 'browser_screenshot' }], [], {
        content: [
          { type: 'text', text: '{"url":"https://example.com"}' },
          { type: 'image', data: 'aGVsbG8taW1hZ2U=', mimeType: 'image/jpeg' },
        ],
      }),
    ]);

    const result = await bundle.tools[0]?.execute('call-1', {});

    expect(result?.content).toEqual([
      { type: 'text', text: '{"url":"https://example.com"}' },
      { type: 'image', data: 'aGVsbG8taW1hZ2U=', mimeType: 'image/jpeg' },
    ]);
  });

  it('surfaces each server instructions and omits servers without any', () => {
    const withInstructions: McpServerConnection = {
      server: 'browser',
      client: {
        callTool: async () => ({ content: [] }),
        close: async () => {},
        instructions: '  Always snapshot before clicking.  ',
      } as unknown as McpClient,
      tools: [{ name: 'browser_goto', inputSchema: {} }] as McpToolDefinition[],
    };
    const withoutInstructions = stubConnection('files', [{ name: 'read_file' }], []);
    const blankInstructions: McpServerConnection = {
      server: 'empty',
      client: {
        callTool: async () => ({ content: [] }),
        close: async () => {},
        instructions: '   ',
      } as unknown as McpClient,
      tools: [{ name: 'read_file', inputSchema: {} }] as McpToolDefinition[],
    };

    const bundle = toAgentTools([withInstructions, withoutInstructions, blankInstructions]);

    expect(bundle.instructions).toEqual({ browser: 'Always snapshot before clicking.' });
  });

  it('closes every server transport it was given', async () => {
    const closed: string[] = [];
    const make = (server: string): McpServerConnection => ({
      server,
      client: { close: async () => void closed.push(server) } as unknown as McpClient,
      tools: [],
    });

    const bundle = toAgentTools([make('a'), make('b')]);
    await bundle.close();

    expect(closed.sort()).toEqual(['a', 'b']);
  });
});
