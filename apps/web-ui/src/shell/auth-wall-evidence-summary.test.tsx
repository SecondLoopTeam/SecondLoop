// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import type { AuthWallEvidence } from '@secondloop/core';
import {
  formatAuthWallEvidence,
  formatAuthWallEvidenceRows,
} from './authWallEvidenceFormat.js';
import { AuthWallEvidenceSummary } from './AuthWallEvidenceSummary.js';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function render(evidence: AuthWallEvidence | undefined, props: { defaultCollapsed?: boolean } = {}) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(<AuthWallEvidenceSummary evidence={evidence} {...props} />);
  });
  return container;
}

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

function baseEvidence(overrides: Partial<AuthWallEvidence> = {}): AuthWallEvidence {
  return {
    schemaVersion: 1,
    evaluatedAt: '2026-01-01T00:00:00.000Z',
    detector: 'rules+lazy',
    branch: 'login_modal',
    kind: 'login_modal',
    confidence: 'medium',
    signals: ['login'],
    ...overrides,
  } as AuthWallEvidence;
}

describe('Issue #112 authWallEvidenceFormat whitelist formatter', () => {
  it('renders Chinese labels for kind, detector, coverage, trigger, dismiss and vision', () => {
    const view = formatAuthWallEvidence(
      baseEvidence({
        candidate: {
          descriptor: 'div role=dialog',
          viewportRatio: 0.4,
          coveredRatio: 0.66,
          hasVisiblePassword: true,
          hasVisibleAuthControl: true,
          closable: true,
        },
        lazy: {
          deferred: true,
          triggers: ['obscured_action', 'extract_empty', 'auth_copy'],
          actionFailures: 2,
          obscuredInteractiveRatio: 0.75,
          extractEmpty: true,
          authCopyMatched: true,
        },
        dismiss: {
          attempted: true,
          clicked: true,
          clickMode: 'selector',
          outcome: 'still_present',
          reasonCode: 'unsafe_real_wall',
          attempts: 1,
        },
        vision: {
          requested: true,
          state: 'done',
          verdict: 'wall',
          confidence: 0.9,
          modelId: 'deepseek-chat',
          screenshotHash: 'a1b2c3d4e5f60718',
          latencyMs: 120,
        },
      }),
    );
    expect(view).not.toBeNull();
    const text = view!.rows.map((row) => `${row.label}：${row.value}`).join('\n');
    expect(text).toContain('登录浮层');
    expect(text).toContain('规则判定（动作受阻后复核）');
    expect(text).toContain('占视口 40%');
    expect(text).toContain('点击目标被遮挡');
    expect(text).toContain('页面抽取为空');
    expect(text).toContain('真实登录墙，禁止自动关闭');
    expect(text).toContain('确有阻断');
    expect(text).toContain('deepseek-chat');
    expect(text).toContain('a1b2c3d4e5f60718');
    expect(view!.alert).toBe(true);
    expect(view!.rows.length).toBeLessThanOrEqual(6);
  });

  it('never serialises raw evidence fields or unknown prose into output', () => {
    const raw = {
      ...baseEvidence({
        vision: {
          requested: true,
          state: 'done',
          verdict: 'wall',
          modelId: 'deepseek-flash',
          screenshotHash: 'a1b2c3d4e5f60718',
          errorKind: 'model_error',
        },
        dismiss: {
          attempted: true,
          outcome: 'blocked',
          reasonCode: 'unsafe_real_wall',
          controlDescriptor: 'button secret-token',
        },
      }),
      rawPageText: '保密正文 secret泄漏',
      inputValue: 'hunter2',
      signals: ['raw page secret text'],
    } as unknown as AuthWallEvidence;
    const view = formatAuthWallEvidence(raw);
    const renderedText = view!.rows.map((row) => `${row.label}：${row.value}`).join('\n');
    expect(renderedText).not.toContain('secret');
    expect(renderedText).not.toContain('hunter2');
    expect(renderedText).not.toContain('rawPageText');
    expect(renderedText).not.toContain('controlDescriptor');
    expect(renderedText).not.toContain('{');
    expect(renderedText).not.toContain('JSON');
    expect(formatAuthWallEvidenceRows(raw)?.length).toBeLessThanOrEqual(6);
  });

  it('P1-5: drops dirty modelId/screenshotHash tokens but keeps digit-free valid IDs and strict hex hashes', () => {
    const dirty = {
      ...baseEvidence({
        vision: {
          requested: true,
          state: 'done',
          verdict: 'wall',
          modelId: 'model 泄漏 secret-token',
          screenshotHash: 'zzzzzzzzzzzzzzzz',
        },
      }),
    } as AuthWallEvidence;
    const dirtyView = formatAuthWallEvidence(dirty);
    const dirtyText = dirtyView!.rows.map((row) => `${row.label}：${row.value}`).join('\n');
    expect(dirtyText).not.toContain('secret');
    expect(dirtyText).not.toContain('泄漏');
    expect(dirtyText).not.toContain('zzzzzzzz');
    expect(dirtyText).not.toContain('模型');
    expect(dirtyText).not.toContain('截图指纹');

    const shortHash = formatAuthWallEvidence(
      baseEvidence({
        vision: {
          requested: true,
          state: 'done',
          verdict: 'wall',
          modelId: 'o1',
          screenshotHash: 'abc123',
        },
      }),
    )!;
    const shortText = shortHash.rows.map((row) => `${row.label}：${row.value}`).join('\n');
    expect(shortText).toContain('模型 o1');
    expect(shortText).not.toContain('截图指纹');

    const valid = formatAuthWallEvidence(
      baseEvidence({
        vision: {
          requested: true,
          state: 'done',
          verdict: 'wall',
          modelId: 'deepseek-flash',
          screenshotHash: 'a1b2c3d4e5f60718',
        },
      }),
    )!;
    const validText = valid.rows.map((row) => `${row.label}：${row.value}`).join('\n');
    expect(validText).toContain('模型 deepseek-flash');
    expect(validText).toContain('截图指纹 a1b2c3d4e5f60718');
  });

  it('returns null without evidence', () => {
    expect(formatAuthWallEvidence(undefined)).toBeNull();
    expect(formatAuthWallEvidence(null)).toBeNull();
    expect(formatAuthWallEvidenceRows(undefined)).toBeNull();
  });
});

describe('Issue #112 AuthWallEvidenceSummary component', () => {
  it('renders null when evidence is absent', () => {
    const el = render(undefined);
    expect(el.innerHTML).toBe('');
  });

  it('renders a compact semantic <dl aria-label="拦截判定摘要">, collapsible with <=6 rows', () => {
    const el = render(
      baseEvidence({
        lazy: { deferred: true, triggers: ['obscured_action'], actionFailures: 2 },
        dismiss: {
          attempted: true,
          clicked: true,
          outcome: 'blocked',
          reasonCode: 'unsafe_real_wall',
        },
        vision: {
          requested: true,
          state: 'done',
          verdict: 'wall',
          confidence: 0.9,
          modelId: 'deepseek-chat',
          screenshotHash: 'a1b2c3d4e5f60718',
        },
      }),
    );
    const dl = el.querySelector('dl[aria-label="拦截判定摘要"]');
    expect(dl).not.toBeNull();
    expect(dl!.querySelectorAll(':scope > div').length).toBeLessThanOrEqual(6);
    expect(el.textContent).toContain('真实登录墙，禁止自动关闭');
    expect(el.querySelector('.text-danger-ink')).not.toBeNull();

    const toggle = el.querySelector('button[aria-expanded]') as HTMLButtonElement;
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    act(() => {
      toggle.click();
    });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(el.querySelector('dl[aria-label="拦截判定摘要"]')).toBeNull();
    act(() => {
      toggle.click();
    });
    expect(el.querySelector('dl[aria-label="拦截判定摘要"]')).not.toBeNull();
  });

  it('supports defaultCollapsed and non-alert evidence without danger accent', () => {
    const el = render(
      baseEvidence({ detector: 'rules', confidence: 'high' }),
      { defaultCollapsed: true },
    );
    expect(el.querySelector('dl[aria-label="拦截判定摘要"]')).toBeNull();
    expect(el.querySelector('.text-danger-ink')).toBeNull();
  });
});
