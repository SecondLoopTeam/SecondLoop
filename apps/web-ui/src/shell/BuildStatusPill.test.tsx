import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BuildStatusPill, buildStatusPillView } from './BuildStatusPill.js';

/**
 * The foreground pill must describe the real phase in every state — previously paused /
 * stopped / failed all fell through to "生成中". Each state also carries its semantic tone so
 * the pill agrees with the card below.
 */

describe('buildStatusPillView', () => {
  it('maps every live state to its own label and semantic tone', () => {
    expect(buildStatusPillView('running')).toMatchObject({
      label: '新建工作流 · 生成中',
      text: 'text-accent-ink',
      pulse: true,
    });
    expect(buildStatusPillView('repairing')).toMatchObject({
      label: '新建工作流 · 修复中',
      text: 'text-warning-ink',
      pulse: true,
    });
    expect(buildStatusPillView('paused')).toMatchObject({
      label: '新建工作流 · 已暂停',
      text: 'text-warning-ink',
      pulse: false,
    });
    expect(buildStatusPillView('stopped')).toMatchObject({
      label: '新建工作流 · 已停止',
      text: 'text-text-secondary',
      pulse: false,
    });
    expect(buildStatusPillView('failed')).toMatchObject({
      label: '新建工作流 · 生成失败',
      text: 'text-danger-ink',
      pulse: false,
    });
    expect(buildStatusPillView('settled')).toBeNull();
  });
});

describe('BuildStatusPill', () => {
  it('renders the state label and data hook', () => {
    const html = renderToStaticMarkup(
      React.createElement(BuildStatusPill, { status: 'paused' }),
    );
    expect(html).toContain('新建工作流 · 已暂停');
    expect(html).toContain('data-build-pill-status="paused"');
    expect(html).toContain('text-warning-ink');
  });

  it('renders nothing once settled', () => {
    const html = renderToStaticMarkup(
      React.createElement(BuildStatusPill, { status: 'settled' }),
    );
    expect(html).toBe('');
  });
});
