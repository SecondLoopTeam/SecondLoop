import { describe, expect, it } from 'vitest';
import { describeRunError, errorLooksLikeModelConfig } from './error-text.js';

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

  it('translates a path-prefixed manifest type rejection instead of leaking the English', () => {
    // The real failure a step card showed: the manifest path prefix is replaced with a
    // Chinese placeholder, which then fooled the old "already Chinese?" check into returning
    // the raw English below. It must become a Chinese hint that still names the slot and kind.
    const raw = `${WORKDIR}/input/index.json: entry "target": type must be one of markdown, image, video, audio, json, bundle, got "text"`;

    const described = describeRunError(raw);

    expect(described).not.toBe(raw);
    expect(described).toMatch(/[\u4e00-\u9fff]/u);
    expect(described).not.toContain('type must be one of');
    // Diagnostic identifiers survive so the operator can act on them.
    expect(described).toContain('target');
    expect(described).toContain('text');
  });

  it('replaces a path-prefixed English error with the generic Chinese hint', () => {
    // Any other pure-English error behind a path prefix must also fall through to Chinese
    // rather than reach the card untranslated.
    expect(describeRunError(`write failed: ${MANIFEST_PATH}`)).toBe('这一步运行没有成功，请重试');
  });

  it('keeps genuinely Chinese text even when it embeds an absolute path', () => {
    const described = describeRunError(`读取 ${MANIFEST_PATH} 失败`);

    expect(described).toContain('读取');
    expect(described).toContain('失败');
    expect(described).not.toContain('/Volumes/');
  });

  it('leaves Chinese prose alone', () => {
    expect(describeRunError('请检查 src/index.ts 与 24/7 的运行比例')).toBe(
      '请检查 src/index.ts 与 24/7 的运行比例',
    );
  });

  it('replaces English-only prose with the generic hint', () => {
    expect(describeRunError('see https://example.com/docs/a/b for details')).toBe(
      '这一步运行没有成功，请重试',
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

  it('translates the server 409 approval race and browser concurrency limit errors', () => {
    expect(describeRunError('409 item is not awaiting approval')).toBe(
      '这一条已经不在待确认状态，请刷新后查看最新结果',
    );
    expect(describeRunError('browser session concurrency limit reached')).toContain(
      '同时运行的浏览器窗口已达上限',
    );
    expect(errorLooksLikeModelConfig('item is not awaiting approval')).toBe(false);
    expect(errorLooksLikeModelConfig('browser session concurrency limit reached')).toBe(false);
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

  it('replaces an unknown pure-English error with a generic Chinese hint', () => {
    const described = describeRunError(
      'TypeError: Cannot read properties of undefined (reading "foo")',
    );

    expect(described).toBe('这一步运行没有成功，请重试');
    expect(described).toMatch(/[\u4e00-\u9fff]/u);
    expect(described).not.toMatch(/[A-Za-z]/);
    // The generic fallback must not send the operator to model settings.
    expect(described).not.toContain('模型设置');
  });

  it('keeps a Chinese message unchanged', () => {
    expect(describeRunError('执行失败，请稍后重试')).toBe('执行失败，请稍后重试');
  });

  it('keeps a mixed-language message that already contains Chinese', () => {
    const mixed = '步骤执行失败: ECONNREFUSED 127.0.0.1';

    expect(describeRunError(mixed)).toBe(mixed);
  });
});


describe('describeRunError — browser failures', () => {
  it('explains a domain that is not on the allowlist', () => {
    const described = describeRunError(
      'navigation rejected (domain_not_allowed): https://www.douyin.com/',
    );
    expect(described).toBe('目标网址不在允许访问的域名范围内，请为该步骤配置账号连接或允许域名');
  });

  it('explains a redirect off the allowlist', () => {
    const described = describeRunError(
      'navigation redirected off the allowlist to https://evil.example/x (domain_not_allowed)',
    );
    expect(described).toContain('不在允许访问的域名范围内');
    expect(described).not.toContain('evil.example');
  });

  it('explains a forbidden protocol', () => {
    expect(describeRunError('navigation rejected (forbidden_protocol): file:///etc/passwd')).toBe(
      '该网址协议不允许，仅支持 http/https',
    );
  });

  it('explains a blocked host / private address', () => {
    expect(describeRunError('navigation rejected (blocked_host): http://169.254.169.254/')).toBe(
      '该网址指向不允许的地址',
    );
  });

  it('explains an invalid URL without echoing it', () => {
    const described = describeRunError('navigation rejected (invalid_url): not a url');
    expect(described).toBe('目标网址格式不正确，请检查后重试');
    expect(described).not.toContain('not a url');
  });

  it.each([
    'page.goto: net::ERR_TIMED_OUT at https://www.douyin.com/',
    'page.goto: Timeout 30000ms exceeded.',
    'net::ERR_CONNECTION_TIMED_OUT',
    'page.goto: net::ERR_CONNECTION_TIMED_OUT',
  ])('explains a page-open timeout: %s', (raw) => {
    expect(describeRunError(raw)).toBe('网页打开超时，请稍后重试或检查目标网址');
  });

  it('names an element that was never found as 未找到, not a page timeout', () => {
    const raw =
      "page.click: Timeout 10000ms exceeded.\nCall log:\n  - waiting for locator('button.close')";
    expect(describeRunError(raw)).toBe(
      '等待 10 秒仍未找到页面上的目标元素，请重新获取页面快照后再试',
    );
    // It must not be mistaken for the generic page-open timeout.
    expect(describeRunError(raw)).not.toContain('网页打开超时');
  });

  it('names a locator that is not present as 未找到 even without a timeout duration', () => {
    expect(describeRunError("locator('button.close') not found")).toBe(
      '仍未找到页面上的目标元素，请重新获取页面快照后再试',
    );
  });

  it.each([
    // Present but intercepted by an overlay (the Run #9 抖音 login modal).
    "page.click: Timeout 10000ms exceeded.\nCall log:\n  - waiting for locator('button.close')\n  - locator resolved to <button class=\"close\">×</button>\n  - attempting click action\n  - element intercepts pointer events",
    // Present but not visible.
    'page.click: Timeout 30000ms exceeded.\nCall log:\n  - locator resolved to <button>确认</button>\n  - element is not visible',
  ])('names an element that exists but is blocked as 被遮挡: %s', (raw) => {
    expect(describeRunError(raw)).toBe(
      '目标元素被弹窗或遮罩遮挡，暂时无法点击，请稍后重试或重新获取页面快照',
    );
  });

  it('explains a click that matched several elements without leaking engineering tokens', () => {
    const raw =
      "page.click: Error: strict mode violation: locator('a.item') resolved to 3 elements";
    const described = describeRunError(raw);
    expect(described).toContain('多个');
    expect(described).not.toContain('locator');
    expect(described).not.toContain('strict mode');
  });

  it('never leaks a selector, a pointer token or a timeout duration from a click failure', () => {
    const raw =
      "page.click: Timeout 10000ms exceeded.\nCall log:\n  - waiting for locator('button.close')\n  - locator resolved to <button class=\"close\">×</button>\n  - element intercepts pointer events";
    const described = describeRunError(raw);
    expect(described).not.toContain('locator');
    expect(described).not.toContain('pointer');
    expect(described).not.toContain('Timeout');
    expect(described).not.toMatch(/\d+\s*ms/u);
  });

  it.each([
    'page.goto: net::ERR_NAME_NOT_RESOLVED at https://www.douyin.com/',
    'net::ERR_CONNECTION_REFUSED',
    'net::ERR_CONNECTION_RESET',
  ])('explains a connection failure: %s', (raw) => {
    expect(describeRunError(raw)).toBe('网页连接失败，请检查目标网址或网络');
  });

  it.each(['ENOTFOUND', 'ECONNREFUSED', 'ECONNRESET', 'Timeout 5000ms'])(
    'does not turn the bare Node token into a browser failure: %s',
    (raw) => {
      const described = describeRunError(raw);
      expect(described).not.toBe('网页连接失败，请检查目标网址或网络');
      expect(described).not.toBe('网页打开超时，请稍后重试或检查目标网址');
      // A bare token is a `fetch` to the model provider: the model-settings path owns it.
      expect(errorLooksLikeModelConfig(raw)).toBe(true);
    },
  );

  it('never leaks a URL or a browser token from a rejection', () => {
    const described = describeRunError(
      'navigation rejected (domain_not_allowed): https://www.douyin.com/?cookie=abc&cdp=ws://127.0.0.1:9223/token-xyz',
    );
    expect(described).not.toContain('cookie');
    expect(described).not.toContain('cdp');
    expect(described).not.toContain('token-xyz');
    expect(described).not.toContain('9223');
  });
});


describe('errorLooksLikeModelConfig', () => {
  it.each([
    'fetch failed',
    'fetch failed: ECONNREFUSED 127.0.0.1:443',
    'LLM stream failed: 500 upstream connect error',
    'llm upstream responded 502: bad gateway',
    'image upstream responded 500: internal error',
    'connect ECONNREFUSED 127.0.0.1:443',
    'getaddrinfo ETIMEDOUT',
    'getaddrinfo ENOTFOUND api.example.com',
    'model returned an empty response (0 completion tokens)',
    '401 Unauthorized',
    'invalid API KEY',
    'API key is missing',
    'please check Base URL',
    '连不上模型，请检查网络',
    '模型服务返回 500',
    '生图服务暂时不可用',
    '请检查模型地址',
    '生图通道未配置',
    '密钥无效',
    '凭据缺失',
  ])('recognizes model configuration error: %s', (message) => {
    expect(errorLooksLikeModelConfig(message)).toBe(true);
  });

  it('recognizes the localized text produced by describeRunError', () => {
    for (const raw of [
      'fetch failed',
      'LLM stream failed: 500 upstream connect error',
      'llm upstream responded 500: failure',
      'image upstream responded 502: bad gateway',
      'model returned an empty response (0 completion tokens)',
    ]) {
      expect(errorLooksLikeModelConfig(describeRunError(raw)), raw).toBe(true);
    }
  });

  it('does not misclassify a browser or network failure as model config', () => {
    for (const message of [
      'navigation rejected (domain_not_allowed): https://www.douyin.com/',
      'navigation rejected (forbidden_protocol): file:///etc/passwd',
      'navigation rejected (blocked_host): http://169.254.169.254/',
      'navigation rejected (invalid_url): not a url',
      'navigation redirected off the allowlist to https://x (domain_not_allowed)',
      'page.goto: Timeout 30000ms exceeded.',
      'page.goto: net::ERR_TIMED_OUT at https://www.douyin.com/',
      'page.click: Timeout 10000ms exceeded.',
      'net::ERR_NAME_NOT_RESOLVED',
      'net::ERR_CONNECTION_REFUSED',
    ]) {
      expect(errorLooksLikeModelConfig(message), message).toBe(false);
    }
  });

  it('does not treat a locator-not-found error with a timeout as model config', () => {
    const raw = "locator('button.close') not found: Timeout 10000ms exceeded";
    expect(describeRunError(raw)).toBe(
      '等待 10 秒仍未找到页面上的目标元素，请重新获取页面快照后再试',
    );
    expect(errorLooksLikeModelConfig(raw)).toBe(false);
  });

  it('does not misclassify ordinary business or timeout errors', () => {
    for (const message of [
      'cannot read output manifest: ENOENT: no such file or directory',
      'exceeded 600s budget',
      'node 28d0e3fb-b589-467f-b104-b87e19b3d7ab timed out',
      'write failed: /a/b/c/output/manifest.json',
      '这个节点运行超时，请重试',
      '这个节点没有产出约定的产物文件，请重跑一次',
      '',
    ]) {
      expect(errorLooksLikeModelConfig(message), message).toBe(false);
    }
  });
});
