import type { CSSProperties, ReactNode } from 'react';

interface GlyphProps {
  size?: number;
  className?: string;
  style?: CSSProperties;
}

/**
 * Small outline glyphs the environment-variable screens need but the shared canvas icon set
 * does not carry (search, lock, eye, person). They inherit `currentColor` so both themes
 * repaint through the semantic tokens, and stay `aria-hidden` because every caller pairs
 * them with a label or `aria-label`.
 */
function Glyph({
  size = 16,
  className,
  style,
  children,
}: GlyphProps & { children: ReactNode }) {
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      style={{ flexShrink: 0, display: 'inline-block', verticalAlign: 'middle', ...style }}
    >
      {children}
    </svg>
  );
}

export function SearchIcon(props: GlyphProps) {
  return (
    <Glyph {...props}>
      <circle cx="11" cy="11" r="6.5" />
      <path d="m16 16 4.5 4.5" />
    </Glyph>
  );
}

export function LockIcon(props: GlyphProps) {
  return (
    <Glyph {...props}>
      <rect x="5" y="10.5" width="14" height="10" rx="2" />
      <path d="M8.5 10.5V7.5a3.5 3.5 0 0 1 7 0v3" />
    </Glyph>
  );
}

export function EyeIcon(props: GlyphProps) {
  return (
    <Glyph {...props}>
      <path d="M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6Z" />
      <circle cx="12" cy="12" r="2.5" />
    </Glyph>
  );
}

export function EyeOffIcon(props: GlyphProps) {
  return (
    <Glyph {...props}>
      <path d="m3 3 18 18" />
      <path d="M10.6 6.1A10.8 10.8 0 0 1 12 6c6 0 9.5 6 9.5 6a17 17 0 0 1-2.4 3.2" />
      <path d="M6.2 7.7C4 9.4 2.5 12 2.5 12s3.5 6 9.5 6c1.6 0 3.1-.4 4.4-1" />
      <path d="M9.9 9.9a3 3 0 0 0 4.2 4.2" />
    </Glyph>
  );
}

export function PersonIcon(props: GlyphProps) {
  return (
    <Glyph {...props}>
      <circle cx="12" cy="8" r="3.5" />
      <path d="M5 20a7 7 0 0 1 14 0" />
    </Glyph>
  );
}
