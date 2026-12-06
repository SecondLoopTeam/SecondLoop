import { describe, expect, it } from 'vitest';
import { describeRunError } from './error-text.js';

/**
 * The manifest path a real run leaks: the workdir root is absolute and machine-specific, so
 * every prefix below has to disappear from the card.
 */
const WORKDIR = '/Volumes/LogicExt/Git/SecondLoop/.secondloop/workdirs/28d0e3fb-b589-467f-b104-b87e19b3d7ab';
const MANIFEST_PATH = `${WORKDIR}/output/manifest.json`;

const UNREACHABLE = '连不上模型服务，请检查设置里的 Base URL 与网络';

describe('describeRunError', () => {
  it('keeps translating a dead upstream', () => {
    expect(describeRunError('fetch failed')).toBe(UNREACHABLE);
  });

  it('keeps translating a dead upstream that carries a detail', () => {
    expect(describeRunError('fetch failed: getaddrinfo ENOTFOUND api.example.com')).toBe(UNREACHABLE);
  });

  it('strips an absolute path out of an error it cannot translate', () => {
    const described = describeRunError(`write failed: ${MANIFEST_PATH}`);

    expect(described).not.toContain('/Volumes/');
    expect(described).not.toContain(MANIFEST_PATH);
  });

  it('strips any absolute path, not just the workdir prefix', () => {
    const described = describeRunError('copy failed: /a/b/c/output/manifest.json is unreadable');

    expect(described).not.toContain('/a/b/c');
  });

  it('leaves prose alone', () => {
    expect(describeRunError('请检查 src/index.ts 与 24/7 的运行比例')).toBe(
      '请检查 src/index.ts 与 24/7 的运行比例',
    );
    expect(describeRunError('see https://example.com/docs/a/b for details')).toBe(
      'see https://example.com/docs/a/b for details',
    );
  });

  it('explains a missing output manifest without naming the file', () => {
    const described = describeRunError(
      `cannot read output manifest: ENOENT: no such file or directory, open '${MANIFEST_PATH}'`,
    );

    expect(described).toContain('产物');
    expect(described).not.toContain('/Volumes/');
    expect(described).not.toContain('ENOENT');
  });

  it('explains a missing output manifest even when the path is the prefix', () => {
    const described = describeRunError(
      `${MANIFEST_PATH}: cannot read output manifest: ENOENT: no such file or directory`,
    );

    expect(described).toContain('产物');
    expect(described).not.toContain('/Volumes/');
  });

  it('explains an empty model response', () => {
    const described = describeRunError(
      'model returned an empty response (0 completion tokens); the step produced no content',
    );

    expect(described).toContain('空内容');
    expect(described).not.toContain('completion tokens');
  });

  it('explains a broken model stream and keeps the upstream summary', () => {
    const described = describeRunError('LLM stream failed: 500 upstream connect error');

    expect(described).toContain('流式');
    expect(described).toContain('500 upstream connect error');
  });

  it('strips paths out of the upstream summary it keeps', () => {
    const described = describeRunError(`LLM stream failed: socket hang up ${MANIFEST_PATH}`);

    expect(described).toContain('socket hang up');
    expect(described).not.toContain('/Volumes/');
  });

  it('explains a node that ran out of time', () => {
    expect(describeRunError('node 28d0e3fb-b589-467f-b104-b87e19b3d7ab timed out')).toBe(
      '这个节点运行超时，请重试',
    );
  });

  it('explains a node that spent its budget and names the budget', () => {
    const described = describeRunError('exceeded 600s budget');

    expect(described).toContain('超时');
    expect(described).toContain('600');
  });

  it('returns an empty message unchanged', () => {
    expect(describeRunError('')).toBe('');
  });

  it('does not grow a branch for a caller that failed to narrow', () => {
    // The parameter is `string` and both call sites check `!== undefined` first, so an
    // undefined here is a caller bug rather than a shape worth a fallback. Pinned so the
    // signature cannot silently widen into `string | undefined`.
    expect(() => describeRunError(undefined as unknown as string)).toThrowError(TypeError);
  });

  it('explains an upstream 5xx from the chat gateway', () => {
    const described = describeRunError('llm upstream responded 500: {"error":"stub upstream failure"}');
    expect(described).toContain('模型服务');
    expect(described).toContain('500');
    expect(described).not.toContain('llm upstream responded');
  });

  it('explains an upstream 5xx from the image gateway', () => {
    const described = describeRunError('image upstream responded 502: bad gateway');
    expect(described).toContain('生图');
    expect(described).toContain('502');
    expect(described).not.toContain('image upstream responded');
  });
});
