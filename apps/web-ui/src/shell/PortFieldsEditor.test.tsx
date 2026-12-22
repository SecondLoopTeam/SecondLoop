// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PortSpec } from '@secondloop/core';
import { PortFieldsEditor } from './PortFieldsEditor.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Array<ReturnType<typeof createRoot>> = [];

beforeEach(() => {
  document.body.innerHTML = '';
});

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

function makePorts(): PortSpec[] {
  return [
    {
      slot: 'report',
      label: '点赞数报告',
      required: true,
      dataType: {
        media: 'json',
        cardinality: 'single',
        semanticTag: 'likes-report',
        requiredFields: { videos: 'array', account: 'string' },
      },
    },
    {
      slot: 'account',
      label: '抖音账号',
      required: true,
      dataType: { media: 'text', cardinality: 'single' },
    },
  ];
}

async function mount(
  ports: PortSpec[],
  onChange: (next: PortSpec[]) => void = vi.fn(),
  disabled?: boolean,
): Promise<HTMLElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(
      <PortFieldsEditor
        ports={ports}
        onChange={onChange}
        {...(disabled === undefined ? {} : { disabled })}
      />,
    );
  });
  return container;
}

function row(container: HTMLElement, slot: string): HTMLElement {
  const match = container.querySelector<HTMLElement>(`[data-port-slot="${slot}"]`);
  if (match === null) throw new Error(`port row missing: ${slot}`);
  return match;
}

function control<T extends HTMLInputElement | HTMLSelectElement>(
  container: HTMLElement,
  selector: string,
): T {
  const match = container.querySelector<T>(selector);
  if (match === null) throw new Error(`control missing: ${selector}`);
  return match;
}

async function typeValue(element: HTMLInputElement | HTMLSelectElement, value: string) {
  const proto =
    element instanceof HTMLSelectElement
      ? HTMLSelectElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  await act(async () => {
    setter?.call(element, value);
    element.dispatchEvent(
      new Event(element instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }),
    );
  });
}

async function submit(rowElement: HTMLElement) {
  const form = rowElement.querySelector('form');
  if (form === null) throw new Error('add-field form missing');
  await act(async () => {
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
}

describe('PortFieldsEditor rendering and accessibility', () => {
  it('renders slots, labels, existing required fields and the advisory note', async () => {
    const container = await mount(makePorts());
    const report = row(container, 'report');
    expect(report.textContent).toContain('report');
    expect(report.textContent).toContain('点赞数报告');
    expect(report.querySelector('[data-field-key="videos"]')?.textContent).toContain('array');
    expect(report.querySelector('[data-field-key="account"]')?.textContent).toContain('string');
    expect(container.textContent).toContain(
      '字段缺口预警是提示性的，不阻断运行；两端都声明后才参与检查',
    );
  });

  it('labels the inputs and accessible names on action buttons', async () => {
    const container = await mount(makePorts());
    const report = row(container, 'report');
    const keyInput = control<HTMLInputElement>(report, 'input[data-field-input="key"]');
    const kindSelect = control<HTMLSelectElement>(report, 'select[data-field-input="kind"]');
    expect(keyInput.getAttribute('aria-label')).toContain('report');
    expect(keyInput.labels?.length).toBe(1);
    expect(kindSelect.getAttribute('aria-label')).toContain('report');
    expect(kindSelect.labels?.length).toBe(1);

    const addButton = report.querySelector<HTMLButtonElement>('button[data-field-action="add"]');
    expect(addButton?.textContent?.trim()).toBe('添加字段');
    const deleteButton = report.querySelector<HTMLButtonElement>(
      'button[data-field-action="delete"]',
    );
    expect(deleteButton?.getAttribute('aria-label')).toContain('videos');
    expect(deleteButton?.type).toBe('button');
  });

  it('shows both empty states', async () => {
    const noPorts = await mount([]);
    expect(noPorts.textContent).toContain('该步骤没有输入端口');
    expect(noPorts.textContent).toContain('字段缺口预警是提示性的');

    const ports = makePorts();
    const noFields = await mount([ports[1]!]);
    expect(noFields.textContent).toContain('尚未声明期望字段');
    expect(noFields.textContent).not.toContain('该步骤没有输入端口');
  });
});

describe('PortFieldsEditor add/remove immutability', () => {
  it('adds a valid path key as a new array without mutating or replacing untouched ports', async () => {
    const ports = makePorts();
    const onChange = vi.fn();
    const container = await mount(ports, onChange);
    const report = row(container, 'report');

    await typeValue(control<HTMLInputElement>(report, 'input[data-field-input="key"]'), 'videos[].link');
    await submit(report);

    expect(onChange).toHaveBeenCalledTimes(1);
    const next = onChange.mock.calls[0]?.[0] as PortSpec[];
    expect(next).not.toBe(ports);
    expect(next).toHaveLength(2);
    expect(next[1]).toBe(ports[1]);
    expect(next[0]).not.toBe(ports[0]);
    expect(next[0]?.dataType).not.toBe(ports[0]?.dataType);
    expect(next[0]?.dataType.requiredFields).not.toBe(ports[0]?.dataType.requiredFields);
    expect(next[0]?.dataType.requiredFields).toEqual({
      videos: 'array',
      account: 'string',
      'videos[].link': 'string',
    });
    expect(next[0]?.label).toBe('点赞数报告');
    expect(next[0]?.required).toBe(true);
    expect(next[0]?.dataType.media).toBe('json');
    expect(next[0]?.dataType.semanticTag).toBe('likes-report');
    expect(ports[0]?.dataType.requiredFields).toEqual({ videos: 'array', account: 'string' });
  });

  it('writes the selected FieldKind and creates requiredFields when the port had none', async () => {
    const ports = makePorts();
    const onChange = vi.fn();
    const container = await mount(ports, onChange);
    const account = row(container, 'account');

    await typeValue(control<HTMLInputElement>(account, 'input[data-field-input="key"]'), 'count');
    await typeValue(control<HTMLSelectElement>(account, 'select[data-field-input="kind"]'), 'number');
    await submit(account);

    expect(onChange).toHaveBeenCalledTimes(1);
    const next = onChange.mock.calls[0]?.[0] as PortSpec[];
    expect(next[0]).toBe(ports[0]);
    expect(next[1]).not.toBe(ports[1]);
    expect(next[1]?.dataType).not.toBe(ports[1]?.dataType);
    expect(next[1]?.dataType.requiredFields).toEqual({ count: 'number' });
    expect(next[1]?.dataType.media).toBe('text');
    expect(next[1]?.slot).toBe('account');
    expect(ports[1]?.dataType.requiredFields).toBeUndefined();
  });

  it('removes one entry without mutating the original port', async () => {
    const ports = makePorts();
    const onChange = vi.fn();
    const container = await mount(ports, onChange);
    const report = row(container, 'report');
    const deleteVideos = report.querySelector<HTMLButtonElement>(
      '[data-field-key="videos"] button[data-field-action="delete"]',
    );
    if (deleteVideos === null) throw new Error('delete button missing');

    await act(async () => {
      deleteVideos.click();
    });

    expect(onChange).toHaveBeenCalledTimes(1);
    const next = onChange.mock.calls[0]?.[0] as PortSpec[];
    expect(next).not.toBe(ports);
    expect(next[0]?.dataType.requiredFields).toEqual({ account: 'string' });
    expect(next[1]).toBe(ports[1]);
    expect(ports[0]?.dataType.requiredFields).toEqual({ videos: 'array', account: 'string' });
  });
});

describe('PortFieldsEditor rapid input (P2-7)', () => {
  it('locks add/delete while a write is pending and drops an in-flight repeat instead of losing the next edit', async () => {
    const ports = makePorts();
    const onChange = vi.fn();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push(root);
    const render = async (nextPorts: PortSpec[]) => {
      await act(async () => {
        root.render(<PortFieldsEditor ports={nextPorts} onChange={onChange} />);
      });
    };
    await render(ports);
    const report = row(container, 'report');
    const keyInput = control<HTMLInputElement>(report, 'input[data-field-input="key"]');

    await typeValue(keyInput, 'videos[].link');
    const form = report.querySelector('form');
    if (form === null) throw new Error('add-field form missing');
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-port-fields-editor="true"]')?.getAttribute('data-port-fields-applying')).toBe('true');
    const add = container.querySelector<HTMLButtonElement>('button[data-field-action="add"]');
    const del = container.querySelector<HTMLButtonElement>('[data-field-key="videos"] button[data-field-action="delete"]');
    expect(add?.disabled).toBe(true);
    expect(del?.disabled).toBe(true);

    // Clicking delete while the first write is in flight must not fire a colliding second write.
    await act(async () => {
      del?.click();
    });
    expect(onChange).toHaveBeenCalledTimes(1);

    // Parent confirmation delivers the updated ports; controls unlock for the next edit.
    const next = onChange.mock.calls[0]?.[0] as PortSpec[];
    await render(next);
    expect(container.querySelector('[data-port-fields-editor="true"]')?.getAttribute('data-port-fields-applying')).toBe('false');
    const nextAdd = container.querySelector<HTMLButtonElement>('button[data-field-action="add"]');
    expect(nextAdd?.disabled).toBe(false);
  });

  it('fires only one onChange when delete is double-clicked before the parent confirms', async () => {
    const ports = makePorts();
    const onChange = vi.fn();
    const container = await mount(ports, onChange);
    const report = row(container, 'report');
    const del = report.querySelector<HTMLButtonElement>(
      '[data-field-key="videos"] button[data-field-action="delete"]',
    );
    if (del === null) throw new Error('delete button missing');
    await act(async () => {
      del.click();
      del.click();
    });
    expect(onChange).toHaveBeenCalledTimes(1);
  });
});

describe('PortFieldsEditor validation', () => {
  it('rejects an invalid key with a Chinese inline message and does not call onChange', async () => {
    const onChange = vi.fn();
    const container = await mount(makePorts(), onChange);
    const report = row(container, 'report');

    await typeValue(
      control<HTMLInputElement>(report, 'input[data-field-input="key"]'),
      'videos..link',
    );
    await submit(report);

    expect(onChange).not.toHaveBeenCalled();
    const error = report.querySelector('[data-field-error="true"]');
    expect(error?.textContent).toContain('字段名格式不合法');
    expect(error?.textContent).toContain('videos[].link');
  });

  it('rejects an empty key', async () => {
    const onChange = vi.fn();
    const container = await mount(makePorts(), onChange);
    const report = row(container, 'report');
    await submit(report);
    expect(onChange).not.toHaveBeenCalled();
    expect(report.querySelector('[data-field-error="true"]')?.textContent).toContain('请输入字段名');
  });

  it('rejects a duplicate key, case-insensitively', async () => {
    const onChange = vi.fn();
    const container = await mount(makePorts(), onChange);
    const report = row(container, 'report');

    await typeValue(control<HTMLInputElement>(report, 'input[data-field-input="key"]'), 'Videos');
    await submit(report);

    expect(onChange).not.toHaveBeenCalled();
    expect(report.querySelector('[data-field-error="true"]')?.textContent).toContain('已存在');
  });
});

describe('PortFieldsEditor disabled state', () => {
  it('disables every control and ignores submissions', async () => {
    const onChange = vi.fn();
    const container = await mount(makePorts(), onChange, true);
    const report = row(container, 'report');
    const keyInput = control<HTMLInputElement>(report, 'input[data-field-input="key"]');
    const kindSelect = control<HTMLSelectElement>(report, 'select[data-field-input="kind"]');
    const addButton = report.querySelector<HTMLButtonElement>('button[data-field-action="add"]');
    const deleteButton = report.querySelector<HTMLButtonElement>(
      'button[data-field-action="delete"]',
    );

    expect(keyInput.disabled).toBe(true);
    expect(kindSelect.disabled).toBe(true);
    expect(addButton?.disabled).toBe(true);
    expect(deleteButton?.disabled).toBe(true);

    await submit(report);
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe('PortFieldsEditor theming', () => {
  it('uses only theme.css semantic tokens and no hardcoded color literals', () => {
    const source = readFileSync(resolve(process.cwd(), 'src/shell/PortFieldsEditor.tsx'), 'utf8');
    expect(source).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(source).not.toMatch(/\brgba?\(/);
    expect(source).not.toMatch(/\bhsla?\(/);
    expect(source).not.toContain('dark:');
    for (const token of [
      'bg-surface',
      'bg-surface-raised',
      'bg-surface-sunken',
      'border-border',
      'text-text-primary',
      'text-text-secondary',
      'text-text-muted',
      'bg-accent-soft',
      'text-accent-ink',
      'bg-danger-soft',
      'text-danger-ink',
      'focus-visible:ring-focus-ring',
    ]) {
      expect(source).toContain(token);
    }
  });
});
