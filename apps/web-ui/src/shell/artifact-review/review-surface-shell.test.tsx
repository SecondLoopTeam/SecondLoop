import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ReviewSurfaceShell } from '../ReviewModalShell.js';

/**
 * The shared overlay frame's two geometries (Issue #168): `centered` keeps the single centered
 * 1240px surface every existing review already uses, and `wide-centered` widens to 94vw /
 * 1480px x 90vh for the Wave 2 multi-copy review. Both share the mask, radius and Escape rule.
 */

const noop = (): void => undefined;

function render(variant?: 'centered' | 'wide-centered', maxWidthClass?: string) {
  return renderToStaticMarkup(
    <ReviewSurfaceShell
      icon="data_object"
      title="审校"
      dirty={false}
      onRequestClose={noop}
      {...(variant === undefined ? {} : { variant })}
      {...(maxWidthClass === undefined ? {} : { maxWidthClass })}
    >
      <div>body</div>
    </ReviewSurfaceShell>,
  );
}

describe('ReviewSurfaceShell variant geometry', () => {
  it('默认 centered：1240px 居中表面，向后兼容', () => {
    const html = render();
    expect(html).toContain('data-review-surface-shell="true"');
    expect(html).toContain('data-variant="centered"');
    expect(html).toContain('max-w-[1240px]');
    expect(html).toContain('max-h-[92vh]');
    expect(html).toContain('z-[65]');
  });

  it('wide-centered：94vw / 1480px x 90vh 加宽表面', () => {
    const html = render('wide-centered');
    expect(html).toContain('data-variant="wide-centered"');
    expect(html).toContain('w-[94vw]');
    expect(html).toContain('max-w-[1480px]');
    expect(html).toContain('h-[90vh]');
  });

  it('centered 可用 maxWidthClass 覆盖宽度（既有调用不变）', () => {
    const html = render('centered', 'max-w-[1100px]');
    expect(html).toContain('max-w-[1100px]');
    expect(html).not.toContain('max-w-[1240px]');
  });

  it('两种 variant 共用遮罩与圆角', () => {
    for (const html of [render('centered'), render('wide-centered')]) {
      expect(html).toContain('bg-text-primary/25');
      expect(html).toContain('rounded-full');
      expect(html).toContain('modal-shadow');
    }
  });
});
