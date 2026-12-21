import { describe, expect, it } from 'vitest';
import type { ArtifactNode, DataTypeSpec, GraphIR, PortSpec, StepNode } from '@secondloop/core';
import { checkConnection, connectionMutation, describeConnectionCheck } from './edge-check.js';

function port(slot: string, dataType: DataTypeSpec): PortSpec {
  return { slot, label: slot, required: true, dataType };
}

function artifact(id: string, dataType: DataTypeSpec): ArtifactNode {
  return { id, nodeType: 'artifact', label: id, dataType };
}

function step(id: string, overrides: Partial<StepNode> = {}): StepNode {
  return {
    id,
    nodeType: 'step',
    label: id,
    kind: 'skill',
    executionTier: 'agentic',
    skillRef: { skillId: `skill-${id}`, skillVersion: '1.0.0' },
    inputs: [],
    outputs: [],
    config: {},
    budget: { maxTokens: 100_000 },
    ...overrides,
  };
}

function graph(nodes: GraphIR['nodes'], edges: GraphIR['edges'] = []): GraphIR {
  return { graphId: 'g', version: 1, nodes, edges, blackboardSchemaVersion: 1 };
}

describe('checkConnection', () => {
  it('accepts a matching connection and names the port it binds', () => {
    const g = graph([
      artifact('note', { media: 'markdown', cardinality: 'single' }),
      step('writer', { inputs: [port('upstream', { media: 'markdown', cardinality: 'single' })] }),
    ]);
    const check = checkConnection(g, { source: 'note', target: 'writer' });
    expect(check.accepted).toBe(true);
    expect(check.state).toBe('valid');
    expect(check.slot).toBe('upstream');
    expect(connectionMutation({ source: 'note', target: 'writer' }, check)).toEqual({
      source: 'note',
      target: 'writer',
      slot: 'upstream',
    });
  });

  it('refuses an image into a markdown port and says why', () => {
    const g = graph([
      artifact('cover', { media: 'image', cardinality: 'single' }),
      step('writer', { inputs: [port('upstream', { media: 'markdown', cardinality: 'single' })] }),
    ]);
    const check = checkConnection(g, { source: 'cover', target: 'writer' });
    expect(check.accepted).toBe(false);
    expect(check.state).toBe('incompatible');
    expect(check.message).toContain('无法被接受');
    expect(connectionMutation({ source: 'cover', target: 'writer' }, check)).toBeNull();
  });

  it('accepts a missing-field connection as a warning rather than a refusal', () => {
    const g = graph([
      artifact('note', { media: 'json', cardinality: 'single' }),
      step('cover', {
        inputs: [
          port('note', {
            media: 'json',
            cardinality: 'single',
            requiredFields: { coverPrompt: 'string' },
          }),
        ],
      }),
    ]);
    const check = checkConnection(g, { source: 'note', target: 'cover' });
    expect(check.accepted).toBe(true);
    expect(check.state).toBe('warning');
    expect(check.diagnostics[0]?.missingFields).toEqual(['coverPrompt']);
  });

  it('binds the best of several ports instead of the first one', () => {
    const g = graph([
      artifact('cover', { media: 'image', cardinality: 'single' }),
      step('multi', {
        inputs: [
          port('copy', { media: 'markdown', cardinality: 'single' }),
          port('art', { media: 'image', cardinality: 'single' }),
        ],
      }),
    ]);
    const check = checkConnection(g, { source: 'cover', target: 'multi' });
    expect(check.accepted).toBe(true);
    expect(check.slot).toBe('art');
  });

  it('refuses two nodes of the same kind and a self-connection', () => {
    const g = graph([
      artifact('a', { media: 'text', cardinality: 'single' }),
      artifact('b', { media: 'text', cardinality: 'single' }),
      step('s'),
    ]);
    expect(checkConnection(g, { source: 'a', target: 'b' }).accepted).toBe(false);
    expect(checkConnection(g, { source: 'a', target: 'a' }).accepted).toBe(false);
  });

  it('refuses a connection whose edge already exists', () => {
    const g = graph(
      [
        artifact('note', { media: 'markdown', cardinality: 'single' }),
        step('writer', { inputs: [port('upstream', { media: 'markdown', cardinality: 'single' })] }),
      ],
      [
        {
          id: 'e-note-writer-upstream',
          source: 'note',
          target: 'writer',
          slot: 'upstream',
          kind: 'data',
          direction: 'artifact_to_step',
        },
      ],
    );
    expect(checkConnection(g, { source: 'note', target: 'writer' }).accepted).toBe(false);
  });

  it('accepts a step -> artifact connection when the step declares the output', () => {
    const g = graph([
      step('render', { outputs: [port('card', { media: 'image', cardinality: 'single' })] }),
      artifact('card', { media: 'image', cardinality: 'single' }),
    ]);
    const check = checkConnection(g, { source: 'render', target: 'card' });
    expect(check.accepted).toBe(true);
    expect(check.slot).toBe('card');
  });

  it('accepts a list artifact feeding a single port as a per-item element edge', () => {
    const g = graph([
      artifact('videos', {
        media: 'image',
        cardinality: 'list',
        elementType: { media: 'image', cardinality: 'single' },
      }),
      step('thumb', { inputs: [port('frame', { media: 'image', cardinality: 'single' })] }),
    ]);
    const check = checkConnection(g, { source: 'videos', target: 'thumb' });
    expect(check.accepted).toBe(true);
    expect(check.state).toBe('valid');
    expect(check.fanout).toBe('element');
    // The mutation carries the element intent, or the server would store a `whole` edge
    // that fails the strict cardinality check on the next render.
    expect(connectionMutation({ source: 'videos', target: 'thumb' }, check)).toEqual({
      source: 'videos',
      target: 'thumb',
      slot: 'frame',
      fanout: 'element',
    });
  });

  it('still refuses an element edge whose element media does not match', () => {
    const g = graph([
      artifact('videos', { media: 'image', cardinality: 'list' }),
      step('thumb', { inputs: [port('frame', { media: 'markdown', cardinality: 'single' })] }),
    ]);
    expect(checkConnection(g, { source: 'videos', target: 'thumb' }).accepted).toBe(false);
  });
});

describe('describeConnectionCheck', () => {
  function labeledPort(slot: string, label: string, dataType: DataTypeSpec): PortSpec {
    return { slot, label, required: true, dataType };
  }
  const md = (): DataTypeSpec => ({ media: 'markdown', cardinality: 'single' });
  const img = (): DataTypeSpec => ({ media: 'image', cardinality: 'single' });

  // Every message the operator sees must be plain Chinese: no internal English vocabulary
  // (and no media enum) may leak through from `checkConnection`'s internal `message`.
  function expectChinese(text: string): void {
    expect(text).toMatch(/[\u4e00-\u9fff]/);
    expect(text).not.toMatch(/[A-Za-z]/);
  }

  it('says a card cannot connect to itself', () => {
    const g = graph([artifact('a', md()), step('s')]);
    const text = describeConnectionCheck(g, { source: 'a', target: 'a' });
    expectChinese(text);
    expect(text).toBe('不能连接到自身');
  });

  it('refuses a connection between two nodes of the same kind', () => {
    const g = graph([artifact('a', md()), artifact('b', md())]);
    const text = describeConnectionCheck(g, { source: 'a', target: 'b' });
    expectChinese(text);
    expect(text).toBe('连线只能在产物与步骤之间');
  });

  it('says the target step has no port to receive', () => {
    const g = graph([artifact('a', md()), step('s', { inputs: [] })]);
    const text = describeConnectionCheck(g, { source: 'a', target: 's' });
    expectChinese(text);
    expect(text).toBe('该步骤没有可接收的端口');
  });

  it('says the port is already connected', () => {
    const g = graph(
      [artifact('a', md()), step('s', { inputs: [labeledPort('upstream', '上游文案', md())] })],
      [
        {
          id: 'e-a-s-upstream',
          source: 'a',
          target: 's',
          slot: 'upstream',
          kind: 'data',
          direction: 'artifact_to_step',
        },
      ],
    );
    const text = describeConnectionCheck(g, { source: 'a', target: 's' });
    expectChinese(text);
    expect(text).toBe('该端口已经连过了');
  });

  it('explains an incompatible media pair with both media names in Chinese', () => {
    const g = graph([
      artifact('cover', img()),
      step('writer', { inputs: [labeledPort('copy', '文案端口', md())] }),
    ]);
    const text = describeConnectionCheck(g, { source: 'cover', target: 'writer' });
    expectChinese(text);
    expect(text).toBe('『图片』无法连入仅接收『文案』的步骤');
  });

  it('warns that a compatible connection needs a field check', () => {
    const g = graph([
      artifact('note', md()),
      step('polish', {
        inputs: [
          labeledPort('copy', '文案端口', {
            media: 'markdown',
            cardinality: 'single',
            requiredFields: { tone: 'string' },
          }),
        ],
      }),
    ]);
    const text = describeConnectionCheck(g, { source: 'note', target: 'polish' });
    expectChinese(text);
    expect(text).toBe('『文案』连入『文案端口』需检查字段');
  });

  it('accepts a valid connection and names the port in Chinese', () => {
    const g = graph([
      artifact('note', md()),
      step('polish', { inputs: [labeledPort('upstream', '上游文案', md())] }),
    ]);
    const text = describeConnectionCheck(g, { source: 'note', target: 'polish' });
    expectChinese(text);
    expect(text).toBe('连入『上游文案』');
  });
});
