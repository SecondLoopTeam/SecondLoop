import { describe, expect, it } from 'vitest';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import {
  FOLDED_MARKER,
  foldOldToolOutputs,
  type FoldOldToolOutputsOptions,
} from './context-fold.js';

/** A minimal assistant turn that calls one tool. */
function assistantToolCall(id: string, name: string, args: Record<string, unknown> = {}): AgentMessage {
  return {
    role: 'assistant',
    content: [{ type: 'toolCall', id, name, arguments: args }],
    api: 'faux',
    provider: 'faux',
    model: 'faux-1',
    usage: {
      input: 100,
      output: 20,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 120,
      cost: { input: 0.001, output: 0.0005, cacheRead: 0, cacheWrite: 0, total: 0.0015 },
    },
    stopReason: 'toolUse',
    timestamp: 1,
  } as unknown as AgentMessage;
}

/** A tool result with one text block (and optional extra blocks). */
function toolResult(
  id: string,
  toolName: string,
  text: string,
  extra: {
    isError?: boolean;
    details?: Record<string, unknown>;
    imageData?: string;
    timestamp?: number;
  } = {},
): AgentMessage {
  const content: Array<Record<string, unknown>> = [{ type: 'text', text }];
  if (extra.imageData !== undefined) {
    content.push({ type: 'image', data: extra.imageData, mimeType: 'image/jpeg' });
  }
  return {
    role: 'toolResult',
    toolCallId: id,
    toolName,
    content,
    isError: extra.isError ?? false,
    timestamp: extra.timestamp ?? 2,
    ...(extra.details === undefined ? {} : { details: extra.details }),
  } as unknown as AgentMessage;
}

function systemMessage(text: string): AgentMessage {
  return { role: 'system', content: text, timestamp: 0 } as unknown as AgentMessage;
}

function userMessage(text: string): AgentMessage {
  return { role: 'user', content: text, timestamp: 0 } as unknown as AgentMessage;
}

/** An assistant turn that issues several parallel tool calls in one message. */
function assistantParallelToolCalls(ids: readonly string[], name: string): AgentMessage {
  return {
    role: 'assistant',
    content: ids.map((id) => ({ type: 'toolCall', id, name, arguments: {} })),
    api: 'faux',
    provider: 'faux',
    model: 'faux-1',
    usage: {
      input: 100,
      output: 20,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 120,
      cost: { input: 0.001, output: 0.0005, cacheRead: 0, cacheWrite: 0, total: 0.0015 },
    },
    stopReason: 'toolUse',
    timestamp: 1,
  } as unknown as AgentMessage;
}

/** Build `turns` assistant→toolResult pairs (one result per turn) for the given tool. */
function conversation(
  turns: number,
  makeText: (turn: number) => string,
  toolName = 'browser_extract',
): AgentMessage[] {
  const messages: AgentMessage[] = [systemMessage('system prompt'), userMessage('do it')];
  for (let turn = 1; turn <= turns; turn += 1) {
    messages.push(assistantToolCall(`call-${String(turn)}`, toolName));
    messages.push(toolResult(`call-${String(turn)}`, toolName, makeText(turn)));
  }
  return messages;
}

function textOf(message: AgentMessage): string {
  if (message.role !== 'toolResult') return '';
  return message.content
    .filter((block) => block.type === 'text')
    .map((block) => (block as { text: string }).text)
    .join('\n');
}

function bigExtract(turn: number): string {
  return JSON.stringify({
    url: `https://example.com/list?page=${String(turn)}`,
    title: `List ${String(turn)}`,
    content: `row-${String(turn)}-${'z'.repeat(2_500)}`,
    truncated: false,
  });
}

describe('foldOldToolOutputs', () => {
  it('folds old oversized browser outputs into a compact summary and keeps recent ones raw', async () => {
    const messages = conversation(8, bigExtract);
    const saved: string[] = [];
    const options: FoldOldToolOutputsOptions = {
      saveOutput: async (data, extension) => {
        const path = `/workspace/mcp-output/folded-${String(saved.length + 1)}${extension}`;
        saved.push(data);
        return path;
      },
      cache: new Map<string, string>(),
    };

    const folded = await foldOldToolOutputs(messages, options);

    // Last 4 turns and last 6 tool results are kept; the two oldest results fold.
    const foldedMessages = folded.filter(
      (message) => message.role === 'toolResult' && textOf(message).startsWith(FOLDED_MARKER),
    );
    expect(foldedMessages).toHaveLength(2);
    expect(textOf(folded[3] as AgentMessage)).toContain(FOLDED_MARKER);
    expect(textOf(folded[5] as AgentMessage)).toContain(FOLDED_MARKER);
    expect(textOf(folded[7] as AgentMessage)).toBe(bigExtract(3));
    expect(textOf(folded.at(-1) as AgentMessage)).toBe(bigExtract(8));

    const summary = textOf(folded[3] as AgentMessage);
    const original = bigExtract(1);
    expect(summary).toContain('tool: browser_extract');
    expect(summary).toContain('url: https://example.com/list?page=1');
    expect(summary).toContain('title: List 1');
    expect(summary).toContain(`原始长度: ${String(original.length)} 字符`);
    expect(summary).toContain(`首行: ${original.slice(0, 160)}…`);
    expect(summary).toContain('结构: url, title, content, truncated');
    expect(summary).toContain('/workspace/mcp-output/folded-1.txt');
    expect(summary.length).toBeLessThan(500);

    // The originals were saved for read_file read-back.
    expect(saved).toEqual([bigExtract(1), bigExtract(2)]);
  });

  it('keeps every result when there are no more than six tool results', async () => {
    const messages = conversation(5, bigExtract);
    const folded = await foldOldToolOutputs(messages, {
      saveOutput: async () => '/workspace/mcp-output/folded-1.txt',
    });

    expect(folded.map(textOf)).toEqual(messages.map(textOf));
  });

  it('keeps the last 4 turns raw even when their results fall outside the last 6', async () => {
    // 6 turns × 2 parallel tool results = 12 results. Last 6 = turns 4–6, so turns 1–2 are
    // old by both rules, while turn 3's results are old only by count and stay because the
    // turn window is the wider one.
    const messages: AgentMessage[] = [systemMessage('s'), userMessage('u')];
    for (let turn = 1; turn <= 6; turn += 1) {
      messages.push(
        assistantParallelToolCalls(
          [`call-${String(turn)}-a`, `call-${String(turn)}-b`],
          'browser_extract',
        ),
      );
      messages.push(toolResult(`call-${String(turn)}-a`, 'browser_extract', bigExtract(turn)));
      messages.push(toolResult(`call-${String(turn)}-b`, 'browser_extract', bigExtract(turn + 10)));
    }
    const folded = await foldOldToolOutputs(messages, {
      saveOutput: async () => '/workspace/mcp-output/folded.txt',
    });
    const foldedIds = folded
      .filter((message) => message.role === 'toolResult' && textOf(message).startsWith(FOLDED_MARKER))
      .map((message) => (message as { toolCallId: string }).toolCallId);
    expect(foldedIds).toEqual(['call-1-a', 'call-1-b', 'call-2-a', 'call-2-b']);
  });

  it('only replaces toolResult.content, preserving pairing fields and non-result messages', async () => {
    const messages = conversation(8, bigExtract);
    const firstResult = messages[3];
    expect(firstResult?.role).toBe('toolResult');
    if (firstResult?.role === 'toolResult') {
      (firstResult as { isError: boolean }).isError = false;
    }
    const folded = await foldOldToolOutputs(messages, {
      saveOutput: async () => '/workspace/mcp-output/folded.txt',
    });

    // system, user and every assistant toolCall block are untouched (same objects).
    expect(folded[0]).toBe(messages[0]);
    expect(folded[1]).toBe(messages[1]);
    for (let index = 2; index < messages.length; index += 1) {
      const original = messages[index];
      if (original?.role === 'assistant') expect(folded[index]).toBe(original);
    }

    const foldedResult = folded[3];
    expect(foldedResult?.role).toBe('toolResult');
    if (foldedResult?.role !== 'toolResult' || firstResult?.role !== 'toolResult') {
      throw new Error('expected toolResult messages');
    }
    expect(foldedResult.role).toBe('toolResult');
    expect(foldedResult.toolCallId).toBe(firstResult.toolCallId);
    expect(foldedResult.toolName).toBe(firstResult.toolName);
    expect(foldedResult.timestamp).toBe(firstResult.timestamp);
    expect(foldedResult.isError).toBe(firstResult.isError);
    expect(foldedResult.details).toEqual(firstResult.details);
    expect(foldedResult.content).toHaveLength(1);
    expect(foldedResult.content[0]?.type).toBe('text');
    expect(foldedResult.content[0]?.type === 'text' ? foldedResult.content[0].text : '').toContain(
      FOLDED_MARKER,
    );

    // Pairing: every assistant toolCall id still has exactly one toolResult with the same id.
    const callIds = folded
      .filter((message) => message.role === 'assistant')
      .flatMap((message) =>
        message.role === 'assistant'
          ? message.content.filter((block) => block.type === 'toolCall').map((block) => block.id)
          : [],
      );
    const resultIds = folded
      .filter((message) => message.role === 'toolResult')
      .map((message) => (message as { toolCallId: string }).toolCallId);
    expect(resultIds).toEqual(callIds);
  });

  it('drops image blocks from old screenshots and keeps recent ones', async () => {
    const messages: AgentMessage[] = [systemMessage('s'), userMessage('u')];
    for (let turn = 1; turn <= 8; turn += 1) {
      messages.push(assistantToolCall(`shot-${String(turn)}`, 'browser_screenshot'));
      messages.push(
        toolResult(`shot-${String(turn)}`, 'browser_screenshot', JSON.stringify({ url: 'https://example.com' }), {
          imageData: 'A'.repeat(400),
        }),
      );
    }
    const folded = await foldOldToolOutputs(messages, {
      saveOutput: async () => '/workspace/mcp-output/folded.txt',
    });

    const oldShot = folded[3];
    expect(oldShot?.role).toBe('toolResult');
    if (oldShot?.role !== 'toolResult') throw new Error('expected toolResult');
    expect(oldShot.content).toHaveLength(1);
    expect(oldShot.content.some((block) => block.type === 'image')).toBe(false);
    expect(textOf(oldShot)).toContain('图片: 已丢弃');

    const recentShot = folded.at(-1);
    expect(recentShot?.role).toBe('toolResult');
    if (recentShot?.role !== 'toolResult') throw new Error('expected toolResult');
    expect(recentShot.content.some((block) => block.type === 'image')).toBe(true);
  });

  it('folds old read_file outputs only past 4000 chars (and can be disabled)', async () => {
    const messages = conversation(8, (turn) => `file-${String(turn)}-${'r'.repeat(5_000)}`, 'read_file');
    const folded = await foldOldToolOutputs(messages, {
      saveOutput: async () => '/workspace/mcp-output/folded.txt',
    });
    expect(textOf(folded[3] as AgentMessage)).toContain(FOLDED_MARKER);

    const short = conversation(8, () => 'r'.repeat(3_000), 'read_file');
    const shortFolded = await foldOldToolOutputs(short, {
      saveOutput: async () => '/workspace/mcp-output/folded.txt',
    });
    expect(shortFolded.map(textOf)).toEqual(short.map(textOf));

    const disabled = await foldOldToolOutputs(messages, {
      foldReadFile: false,
      saveOutput: async () => '/workspace/mcp-output/folded.txt',
    });
    expect(disabled.map(textOf)).toEqual(messages.map(textOf));
  });

  it('is idempotent across repeated projections and skips already-folded content', async () => {
    const messages = conversation(8, bigExtract);
    let saves = 0;
    const options: FoldOldToolOutputsOptions = {
      saveOutput: async (_data, extension) => {
        saves += 1;
        return `/workspace/mcp-output/folded-${String(saves)}${extension}`;
      },
      cache: new Map<string, string>(),
    };

    const first = await foldOldToolOutputs(messages, options);
    expect(saves).toBe(2);
    const second = await foldOldToolOutputs(messages, options);
    expect(saves).toBe(2);
    expect(second).toEqual(first);

    const already = await foldOldToolOutputs(first, options);
    expect(saves).toBe(2);
    expect(already).toEqual(first);
  });

  it('reuses a fullOutputPath already saved by the MCP adapter instead of writing again', async () => {
    const messages: AgentMessage[] = [systemMessage('s'), userMessage('u')];
    for (let turn = 1; turn <= 8; turn += 1) {
      messages.push(assistantToolCall(`call-${String(turn)}`, 'browser_snapshot'));
      messages.push(
        toolResult(`call-${String(turn)}`, 'browser_snapshot', bigExtract(turn), {
          details: { fullOutputPath: `/workspace/mcp-output/mcp-output-${String(turn)}.txt` },
        }),
      );
    }
    let saves = 0;
    const folded = await foldOldToolOutputs(messages, {
      saveOutput: async () => {
        saves += 1;
        return '/workspace/mcp-output/folded.txt';
      },
    });
    expect(saves).toBe(0);
    expect(textOf(folded[3] as AgentMessage)).toContain(
      '/workspace/mcp-output/mcp-output-1.txt',
    );
  });

  it('degrades to a pointer-less summary when saving fails and never throws', async () => {
    const messages = conversation(8, bigExtract);
    const folded = await foldOldToolOutputs(messages, {
      saveOutput: async () => {
        throw new Error('disk full');
      },
    });
    const summary = textOf(folded[3] as AgentMessage);
    expect(summary).toContain(FOLDED_MARKER);
    expect(summary).not.toContain('全文:');
  });

  it('does not mutate inputs and leaves every metric derived from assistant usage unchanged', async () => {
    const messages = conversation(8, bigExtract);
    const snapshotBefore = JSON.stringify(messages);
    const usageBefore = messages
      .filter((message) => message.role === 'assistant')
      .map((message) => (message.role === 'assistant' ? message.usage : undefined));

    const folded = await foldOldToolOutputs(messages, {
      saveOutput: async () => '/workspace/mcp-output/folded.txt',
    });

    expect(JSON.stringify(messages)).toBe(snapshotBefore);
    expect(folded.filter((message) => message.role === 'assistant')).toEqual(
      messages.filter((message) => message.role === 'assistant'),
    );
    const usageAfter = folded
      .filter((message) => message.role === 'assistant')
      .map((message) => (message.role === 'assistant' ? message.usage : undefined));
    expect(usageAfter).toEqual(usageBefore);
  });

  // Issue #32 WP-C: the harness now passes tightened parameters. This pins that behaviour at
  // the fold seam: keep only the most recent 2 turns / 2 results raw, fold the rest, fold
  // browser text from 1,200 chars and read_file text from 1,500 chars, while staying
  // idempotent and preserving role/toolCallId/toolName/details and tool_use↔tool_result pairing.
  it('honours the tightened Issue #32 parameters (2 turns, 2 results, 1,200/1,500 chars)', async () => {
    const tightened: FoldOldToolOutputsOptions = {
      keepRecentTurns: 2,
      keepRecentToolResults: 2,
      browserMinChars: 1_200,
      readFileMinChars: 1_500,
      saveOutput: async (_data, extension) => `/workspace/mcp-output/folded${extension}`,
      cache: new Map<string, string>(),
    };

    // 8 browser_extract turns; only the last 2 results stay raw.
    const messages = conversation(8, bigExtract);
    const folded = await foldOldToolOutputs(messages, tightened);
    const foldedIds = folded
      .filter((message) => message.role === 'toolResult' && textOf(message).startsWith(FOLDED_MARKER))
      .map((message) => (message as { toolCallId: string }).toolCallId);
    expect(foldedIds).toEqual(['call-1', 'call-2', 'call-3', 'call-4', 'call-5', 'call-6']);

    // A middle result near the boundary keeps its pairing fields, first line and full-text path.
    const foldedResult = folded[3];
    const original = messages[3];
    if (foldedResult?.role !== 'toolResult' || original?.role !== 'toolResult') {
      throw new Error('expected toolResult messages');
    }
    expect(foldedResult.toolCallId).toBe(original.toolCallId);
    expect(foldedResult.toolName).toBe(original.toolName);
    expect(foldedResult.timestamp).toBe(original.timestamp);
    expect(foldedResult.isError).toBe(original.isError);
    expect(foldedResult.details).toEqual(original.details);
    const summary = textOf(foldedResult);
    const originalText = bigExtract(1);
    expect(summary).toContain(`首行: ${originalText.slice(0, 160)}…`);
    expect(summary).toContain('/workspace/mcp-output/folded.txt');

    // Pairing: every assistant toolCall id still has exactly one matching toolResult.
    const callIds = folded
      .filter((message) => message.role === 'assistant')
      .flatMap((message) =>
        message.role === 'assistant'
          ? message.content.filter((block) => block.type === 'toolCall').map((block) => block.id)
          : [],
      );
    const resultIds = folded
      .filter((message) => message.role === 'toolResult')
      .map((message) => (message as { toolCallId: string }).toolCallId);
    expect(resultIds).toEqual(callIds);

    // Idempotent: a second projection over the already-folded view is a no-op.
    const again = await foldOldToolOutputs(folded, tightened);
    expect(again).toEqual(folded);

    // The tightened browser threshold (1,200) folds a 1,500-char extract that the old 2,000
    // default would have kept raw.
    const midBrowser = conversation(8, () => 'b'.repeat(1_500), 'browser_extract');
    const midFolded = await foldOldToolOutputs(midBrowser, tightened);
    expect(textOf(midFolded[3] as AgentMessage)).toContain(FOLDED_MARKER);

    // The tightened read_file threshold (1,500) folds a 2,000-char output that the old 4,000
    // default would have kept raw.
    const midRead = conversation(8, () => 'r'.repeat(2_000), 'read_file');
    const readFolded = await foldOldToolOutputs(midRead, tightened);
    expect(textOf(readFolded[3] as AgentMessage)).toContain(FOLDED_MARKER);
  });
});
