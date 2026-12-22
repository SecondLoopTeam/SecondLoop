import { describe, expect, it } from 'vitest';
import { classifyVisionProbe, visionStateForProbeError } from '../src/vision-probe.js';

/**
 * The vision verdict must never turn an unclassifiable error into a false "no vision"
 * (Issue #25 Cap1 / Issue #62 P1-3). This is the restored table from the pre-AI-SDK probe.
 */
describe('classifyVisionProbe', () => {
  it.each([
    [200, '', 'true'],
    [201, 'created', 'true'],
    [400, 'vision is not supported by this model', 'false'],
    [422, 'image input is not supported', 'false'],
    [400, 'Invalid content type image_url', 'false'],
    [400, 'unknown variant `image_url`, expected `text`', 'false'],
    [400, 'this model is text-only', 'false'],
    [400, '该模型不支持图片输入', 'false'],
    [400, '不支持视觉能力', 'false'],
    [400, 'Invalid image: exceeds 5MB limit', 'unknown'],
    [422, 'Invalid image format', 'unknown'],
    [400, 'Invalid image data', 'unknown'],
    [400, 'failed to download image: 404', 'unknown'],
    [400, 'image dimensions must be at most 2048x2048', 'unknown'],
    [400, 'maximum context length is 8192 tokens', 'unknown'],
    [422, 'temperature must be between 0 and 2', 'unknown'],
    [401, 'invalid api key', 'unknown'],
    [403, 'forbidden: vision not supported', 'unknown'],
    [429, 'rate limited', 'unknown'],
    [500, 'internal server error: image unsupported', 'unknown'],
    [503, 'service unavailable', 'unknown'],
  ] as const)('status %i detail %s -> %s', (status, detail, expected) => {
    expect(classifyVisionProbe(status, detail)).toBe(expected);
  });

  it('maps an SDK error with a response body through the same classifier', () => {
    const error = Object.assign(new Error('Bad Request'), {
      statusCode: 400,
      responseBody: 'image input is not supported',
    });
    expect(visionStateForProbeError(error)).toBe('false');
  });

  it('keeps a malformed-image 400 as unknown, never a false negative', () => {
    const error = Object.assign(new Error('Bad Request'), {
      statusCode: 400,
      responseBody: 'Invalid image format',
    });
    expect(visionStateForProbeError(error)).toBe('unknown');
  });
});
