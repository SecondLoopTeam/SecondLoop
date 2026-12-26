// @vitest-environment happy-dom
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { StreamProgress } from './StreamProgress.js';
import type { NodeStream } from './run-state.js';

function stream(text: string): NodeStream {
  return {
    attempt: 1,
    text,
    tools: [],
    waiting: false,
    lastSeq: 1,
    fromCache: false,
    edited: false,
  };
}

function render(
  props: Partial<React.ComponentProps<typeof StreamProgress>> = {},
): string {
  return renderToStaticMarkup(
    React.createElement(StreamProgress, {
      stream: stream('第一行\n第二行\n第三行\n第四行\n第五行'),
      ...props,
    }),
  );
}

describe('StreamProgress', () => {
  it('uses a line-height that matches the maxHeight arithmetic so lines never clip', () => {
    const html = render();
    // Standard LOD shows 8 lines: 8 × 18px = 144px max-height, with leading-[18px].
    expect(html).toContain('leading-[18px]');
    expect(html).toContain('max-height:144px');
    expect(html).not.toContain('leading-relaxed');
    expect(html).toContain('data-stream-progress="true"');
  });

  it('scales the clamp to the requested line count and compact mode', () => {
    expect(render({ maxLines: 2 })).toContain('max-height:36px');
    expect(render({ maxLines: 2 })).toContain('leading-[18px]');
    // Compact defaults to 3 lines.
    const compact = render({ compact: true });
    expect(compact).toContain('max-height:54px');
    expect(compact).toContain('leading-[18px]');
  });

  it('keeps the fade class only when requested', () => {
    expect(render({ stream: stream('只有一行'), maxLines: 3 })).not.toContain('card-text-fade');
    expect(render({ stream: stream('只有一行'), maxLines: 3, fade: true })).toContain(
      'card-text-fade',
    );
  });

  it('renders nothing when maxLines is 0 and there is no other activity', () => {
    const html = renderToStaticMarkup(
      React.createElement(StreamProgress, {
        stream: stream('有内容但被隐藏'),
        maxLines: 0,
        showTools: false,
      }),
    );
    expect(html).toBe('');
  });
});
