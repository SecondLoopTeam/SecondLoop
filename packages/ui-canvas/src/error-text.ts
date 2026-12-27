/**
 * Turns the raw error a step recorded into something an operator can act on.
 *
 * A dead upstream surfaced as the literal Node error `fetch failed` on the card — accurate,
 * and useless to anyone who is not reading the stack. The shapes seen in practice are
 * translated; anything that still contains no Chinese after path hiding is an unknown raw
 * English error and is replaced with a safe generic Chinese hint. A message that already
 * reads as Chinese (even mixed with some English detail) is kept.
 *
 * Whatever comes out has local absolute paths hidden: the workdir prefix names the
 * operator's machine and no reader of the card can do anything with it.
 */
export function describeRunError(message: string): string {
  if (message === 'fetch failed' || message.startsWith('fetch failed:')) {
    return '连不上模型服务，请检查设置里的 Base URL 与网络';
  }
  // The manifest reader prefixes its message with the manifest path, so match the middle.
  if (message.includes('cannot read output manifest')) {
    return '这个节点没有产出约定的产物文件，请重跑一次';
  }
  if (message.startsWith('model returned an empty response')) {
    return '模型返回了空内容，这一步没有产生结果，请重试';
  }
  if (message.startsWith('LLM stream failed:')) {
    const upstream = message.slice('LLM stream failed:'.length).trim();
    return `模型流式调用失败，上游返回：${hideLocalPaths(upstream)}`;
  }
  const chatUpstream = /^llm upstream responded (\d+)/.exec(message);
  if (chatUpstream !== null) {
    return `模型服务返回 ${chatUpstream[1]}，请稍后重试或检查设置里的模型地址`;
  }
  const imageUpstream = /^image upstream responded (\d+)/.exec(message);
  if (imageUpstream !== null) {
    return `生图服务返回 ${imageUpstream[1]}，请稍后重试或检查设置里的生图通道`;
  }
  const budget = /exceeded (\d+)s budget/.exec(message);
  if (budget !== null) {
    return `这个节点运行超时，已超过 ${budget[1]} 秒的运行上限，请重试`;
  }
  if (/^node \S+ timed out/.test(message)) {
    return '这个节点运行超时，请重试';
  }
  if (message.includes('item is not awaiting approval')) {
    return '这一条已经不在待确认状态，请刷新后查看最新结果';
  }
  if (message.includes('browser session concurrency limit reached')) {
    return '同时运行的浏览器窗口已达上限，请稍后重试，或在设置里调高「浏览器同时运行上限」';
  }
  const browser = describeBrowserError(message);
  if (browser !== null) return browser;
  // A manifest media-type rejection names the slot and the kind that failed. It used to
  // reach the card untranslated (the manifest path prefix carries CJK, see the guard below),
  // so translate the frame to Chinese while keeping the slot, the offending kind and the
  // allowed set: those English identifiers are the diagnosis an operator needs.
  const mediaType =
    /(entry "[^"]+"|artifacts?\[\d+\]):\s*type must be one of (.*?), got "([^"]+)"/i.exec(
      message,
    );
  if (mediaType !== null) {
    const [, where, allowed, got] = mediaType;
    return `产物类型“${got}”不受支持（${where}），可选类型：${allowed}。请检查该入口或上游产物的媒体类型设置`;
  }
  const sanitized = hideLocalPaths(message);
  // Decide "does this already read as Chinese?" with the path placeholder removed: the
  // placeholder `[本机路径]` is itself Chinese, so testing the raw sanitized string let any
  // path-prefixed English error look localized and leak through untranslated. Without the
  // placeholder, pure English falls through to the generic hint and real Chinese is kept.
  const withoutPath = sanitized.split(LOCAL_PATH_PLACEHOLDER).join('');
  if (withoutPath.trim() !== '' && !/[\u4e00-\u9fff]/u.test(withoutPath)) {
    return '这一步运行没有成功，请重试';
  }
  return sanitized;
}

/**
 * The precise Chinese explanation for a failed browser tool call.
 *
 * The browser provider throws English diagnostics — the navigation gate rejects with
 * `navigation rejected (<reason>): <url>` and Playwright's `goto` fails with
 * `page.goto: net::ERR_*`. None of that reached an operator as anything but the generic
 * "检查模型设置" hint, so a blocked domain read exactly like a dead model. Each branch here
 * names the business cause. The output is a fixed Chinese sentence that never echoes the URL
 * or any browser token, so a Cookie/CDP credential can never leak through it.
 *
 * Returns `null` when the message is not a browser failure. A message that already contains
 * Chinese is not a raw browser error and is left for the caller's pass-through. Bare Node
 * tokens (`ENOTFOUND`, `ECONNREFUSED`, `ECONNRESET`, a naked `Timeout`) are deliberately NOT
 * matched: without a `net::`/`goto` context they are a `fetch` to the model provider and belong
 * to the model-configuration path, not to the browser.
 */
function describeBrowserError(message: string): string | null {
  // A click/fill action failure needs its own branch *before* the "already Chinese?" guard:
  // Playwright's call log echoes the element's visible text, which is often Chinese, so a
  // Chinese label inside the diagnostic must not make us skip the translation and leak the
  // raw `page.click: Timeout …` to the card.
  const elementAction = describeElementActionFailure(message);
  if (elementAction !== null) return elementAction;
  if (/[\u4e00-\u9fff]/u.test(message)) return null;
  // The navigation gate's own rejections, before Playwright's network errors.
  if (
    /domain_not_allowed|\bnot in\b.*allowlist|\boff the allowlist\b|\ballowlist\b/i.test(message)
  ) {
    return '目标网址不在允许访问的域名范围内，请为该步骤配置账号连接或允许域名';
  }
  if (/forbidden_protocol/i.test(message)) {
    return '该网址协议不允许，仅支持 http/https';
  }
  if (/blocked_(?:host|ip)\b|resolves to internal address/i.test(message)) {
    return '该网址指向不允许的地址';
  }
  if (/invalid_url/i.test(message)) {
    return '目标网址格式不正确，请检查后重试';
  }
  // Timeouts: Playwright raises `page.goto: Timeout 30000ms exceeded.` (the `goto` context) or a
  // `net::ERR_TIMED_OUT`. A bare `Timeout` has neither and falls through to the model path.
  if (/net::ERR_(?:CONNECTION_)?TIMED_OUT/i.test(message) || /goto.*timeout/i.test(message)) {
    return '网页打开超时，请稍后重试或检查目标网址';
  }
  // Chromium-specific connection failures. Bare `ENOTFOUND`/`ECONNREFUSED`/`ECONNRESET` are
  // deliberately not matched here — without the `net::` prefix they are Node `fetch` errors to
  // the model provider, which `errorLooksLikeModelConfig` classifies as a model problem.
  if (
    /net::ERR_(?:NAME_NOT_RESOLVED|CONNECTION_[A-Z_]+|INTERNET_DISCONNECTED)/i.test(message) ||
    /ERR_CONNECTION_/i.test(message)
  ) {
    return '网页连接失败，请检查目标网址或网络';
  }
  return null;
}

/**
 * A `page.click` / `locator.click` / `fill` / `hover` diagnostic, split into the two failures an
 * operator can actually act on. Both are timeouts, but the fix differs:
 *
 * - the target never appeared (`waiting for locator(…)`, `locator(…) not found`) → the model
 *   should take a fresh snapshot and retry;
 * - the target exists but cannot be interacted with (`locator resolved to …` followed by
 *   `element intercepts pointer events` / `not visible` / `not enabled` / `outside the viewport`)
 *   → a dialog or overlay is in the way.
 *
 * A strict-mode violation (the selector matched more than one element) is its own message too.
 * The output is a fixed Chinese sentence that never echoes a selector, a Playwright token or a
 * timeout duration, so a CSS selector or element text can never leak through it.
 */
function describeElementActionFailure(message: string): string | null {
  const isElementAction =
    /(?:page|locator|elementHandle|frame)\.(?:click|dblclick|fill|type|press|select|check|uncheck|tap|hover|setInputFiles|dragTo)\b/i.test(
      message,
    );
  const locatorNotFound =
    /locator\([^)]*\)\s*not found/i.test(message) ||
    (/locator/i.test(message) && /\bnot found\b/i.test(message));
  if (!isElementAction && !locatorNotFound) return null;

  if (/strict mode violation|resolved to \d+ elements?/i.test(message)) {
    return '页面上匹配到多个元素，请重新获取页面快照后再操作';
  }
  const blocked =
    /intercepts pointer events|not visible|not enabled|outside of the viewport|not attached|obscured|covered|element is not stable/i.test(
      message,
    ) || /locator resolved to/i.test(message);
  if (blocked) {
    return '目标元素被弹窗或遮罩遮挡，暂时无法点击，请稍后重试或重新获取页面快照';
  }
  const seconds = readTimeoutSeconds(message);
  return seconds === undefined
    ? '仍未找到页面上的目标元素，请重新获取页面快照后再试'
    : `等待 ${String(seconds)} 秒仍未找到页面上的目标元素，请重新获取页面快照后再试`;
}

/** The whole-second timeout Playwright prints as `Timeout <n>ms exceeded`, or `undefined`. */
function readTimeoutSeconds(message: string): number | undefined {
  const match = /timeout (\d+)\s*ms/i.exec(message);
  if (match === null) return undefined;
  const milliseconds = Number(match[1]);
  if (!Number.isFinite(milliseconds) || milliseconds <= 0) return undefined;
  return Math.round(milliseconds / 1000) || undefined;
}

/**
 * Browser failures that must never be offered the "去检查模型设置" shortcut.
 *
 * These are the browser-specific shapes (the navigation gate's reasons and Chromium's
 * `net::ERR_*` / `page.goto` diagnostics). A bare `ECONNREFUSED`/`ENOTFOUND` is deliberately
 * excluded: without the `net::` prefix it is a Node `fetch` to the model provider, which *is*
 * a model-configuration problem.
 */
const BROWSER_ERROR_PATTERNS: readonly RegExp[] = [
  /navigation rejected/i,
  /\boff the allowlist\b/i,
  /domain_not_allowed/i,
  /forbidden_protocol/i,
  /blocked_(?:host|ip)\b/i,
  /invalid_url/i,
  /net::ERR_/i,
  // A Playwright page/action diagnostic (`page.goto:`, `page.click: Timeout …`). The action
  // prefix keeps a bare element-action `Timeout` out of the model-settings path even though a
  // naked `Timeout` with no such prefix is treated as a model failure.
  /(?:page|elementHandle|locator|frame)\.[\w]+[.:]/i,
  // `locator('…') not found` / `locator(…): Timeout …` are element-action failures too,
  // never a model-configuration problem even when the message also says `timeout`.
  /\blocator\([^)]*\)/i,
  /ERR_CONNECTION_/i,
  /browser session concurrency limit reached/i,
  /item is not awaiting approval/i,
];

function isBrowserErrorMessage(message: string): boolean {
  return BROWSER_ERROR_PATTERNS.some((pattern) => pattern.test(message));
}

/**
 * An absolute POSIX path of at least two segments. The lookbehind keeps a path glued to a
 * word, `:` or `/` on its left — that is what leaves `https://host/a/b` and `src/index.ts`
 * alone. Single segments and relative paths stay too: they are as likely to be the
 * operator's own text as a machine path.
 */
const LOCAL_PATH = /(?<![:/\w])\/(?:[\w.@+-]+\/)+[\w.@+-]+/g;

/**
 * The Chinese marker that replaces a machine path. Defined once so the "is it already
 * Chinese?" check can strip it before testing: the marker itself is Chinese and must not be
 * mistaken for localized error text.
 */
const LOCAL_PATH_PLACEHOLDER = '[本机路径]';

function hideLocalPaths(message: string): string {
  return message.replace(LOCAL_PATH, LOCAL_PATH_PLACEHOLDER);
}

/**
 * Whether an error points at model / image-provider configuration or connectivity.
 *
 * The card and drawer offer a "去检查模型设置" shortcut only for these; business failures
 * (a missing output manifest, a step timing out) must not send the operator to credentials.
 */
const MODEL_CONFIG_PATTERNS: readonly RegExp[] = [
  /fetch failed/,
  /llm stream failed/,
  /llm upstream responded/,
  /image upstream responded/,
  /econnrefused/,
  /econnreset/,
  /etimedout/,
  /\btimeout\b/,
  /enotfound/,
  /model returned an empty response/,
  /unauthorized/,
  /invalid api key/,
  /api key/,
  /base url/,
  /连不上模型/,
  /模型服务/,
  /模型流式/,
  /模型返回了空内容/,
  /生图服务/,
  /模型地址/,
  /生图通道/,
  /密钥/,
  /凭据/,
];

export function errorLooksLikeModelConfig(message: string): boolean {
  // A browser/network failure must never surface the model-settings shortcut, however its
  // raw text happens to overlap a model pattern.
  if (isBrowserErrorMessage(message)) return false;
  const raw = message.toLowerCase();
  if (MODEL_CONFIG_PATTERNS.some((pattern) => pattern.test(raw))) return true;
  const described = describeRunError(message).toLowerCase();
  if (described === raw) return false;
  return MODEL_CONFIG_PATTERNS.some((pattern) => pattern.test(described));
}
