import type { CSSProperties } from 'react';
import { GLYPHS } from './icon-paths.js';
import type { IconName } from './icon-paths.js';

export type { IconName } from './icon-paths.js';

export interface IconProps {
  name: IconName;
  /** The pixel size the Stitch screen gave the glyph. Defaults to the 20px baseline. */
  size?: number;
  className?: string;
  style?: CSSProperties;
  /**
   * Draw the solid variant. Only `play_arrow` and `stop` have one — the two glyphs the
   * design sets `FILL 1` on. Requesting it for any other glyph falls back to the outline
   * rather than rendering nothing.
   */
  filled?: boolean;
}

/**
 * One Material Symbol, drawn from its path.
 *
 * The screens size glyphs with `text-[14px]` / `text-[15px]` on a ligature font. A path has
 * no font metrics to inherit, so the size is passed explicitly and set as `width`/`height`
 * — same number, same box, no dependence on a font file being reachable.
 */
export function Icon({ name, size = 20, className, style, filled = false }: IconProps) {
  const glyph = GLYPHS[name];
  const body = filled ? (glyph.dFilled ?? glyph.d) : glyph.d;
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      width={size}
      height={size}
      viewBox={glyph.viewBox}
      fill="currentColor"
      className={className}
      style={{ flexShrink: 0, display: 'inline-block', verticalAlign: 'middle', ...style }}
      dangerouslySetInnerHTML={{ __html: body }}
    />
  );
}
