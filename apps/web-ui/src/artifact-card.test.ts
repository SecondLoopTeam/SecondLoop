import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * A signed image URL can fail long after the card rendered. The source guard pins the two
 * pieces that make the failure recoverable: the error state and the cache-busting retry.
 */
describe('artifact card image failure wiring', () => {
  const card = readFileSync(
    new URL('../../../packages/ui-canvas/src/ArtifactCard.tsx', import.meta.url),
    'utf8',
  );

  it('turns a broken image into a retryable failure view', () => {
    expect(card).toContain('const onImageError = (): void => setImageFailed(true);');
    expect(card).toContain("addEventListener('error', onImageError, true)");
    expect(card).toContain('withRetryParam(view.imageUrl, retryNonce)');
    expect(card).toContain('图片加载失败，请重试');
  });
});
