// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { isEditableTarget } from './is-editable-target.js';

describe('isEditableTarget', () => {
  it('is false for a null target', () => {
    expect(isEditableTarget(null)).toBe(false);
  });

  it('is false for an ordinary, non-editable element', () => {
    const div = document.createElement('div');
    expect(isEditableTarget(div)).toBe(false);
  });

  it('is true for inputs, textareas and selects', () => {
    expect(isEditableTarget(document.createElement('input'))).toBe(true);
    expect(isEditableTarget(document.createElement('textarea'))).toBe(true);
    expect(isEditableTarget(document.createElement('select'))).toBe(true);
  });

  it('is true for a contenteditable region', () => {
    const div = document.createElement('div');
    div.setAttribute('contenteditable', 'true');
    expect(isEditableTarget(div)).toBe(true);
  });

  it('is true for a role="textbox" element', () => {
    const div = document.createElement('div');
    div.setAttribute('role', 'textbox');
    expect(isEditableTarget(div)).toBe(true);
  });

  it('works on plain objects with no DOM, without side effects', () => {
    expect(isEditableTarget({ tagName: 'TEXTAREA' } as unknown as EventTarget)).toBe(true);
    expect(isEditableTarget({ tagName: 'input' } as unknown as EventTarget)).toBe(true);
    expect(isEditableTarget({ isContentEditable: true } as unknown as EventTarget)).toBe(true);
    expect(
      isEditableTarget({
        getAttribute: (name: string) => (name === 'role' ? 'textbox' : null),
      } as unknown as EventTarget),
    ).toBe(true);
    expect(isEditableTarget({ tagName: 'DIV' } as unknown as EventTarget)).toBe(false);
    expect(isEditableTarget({} as unknown as EventTarget)).toBe(false);
  });
});
