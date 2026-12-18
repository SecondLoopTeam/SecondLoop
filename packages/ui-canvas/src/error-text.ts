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
  const sanitized = hideLocalPaths(message);
  if (sanitized !== '' && !/[\u4e00-\u9fff]/u.test(sanitized)) {
    return '这一步运行没有成功，请重试；若持续失败请检查模型设置';
  }
  return sanitized;
}

/**
 * An absolute POSIX path of at least two segments. The lookbehind keeps a path glued to a
 * word, `:` or `/` on its left — that is what leaves `https://host/a/b` and `src/index.ts`
 * alone. Single segments and relative paths stay too: they are as likely to be the
 * operator's own text as a machine path.
 */
const LOCAL_PATH = /(?<![:/\w])\/(?:[\w.@+-]+\/)+[\w.@+-]+/g;

function hideLocalPaths(message: string): string {
  return message.replace(LOCAL_PATH, '[本机路径]');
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
  /etimedout/,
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
  const raw = message.toLowerCase();
  if (MODEL_CONFIG_PATTERNS.some((pattern) => pattern.test(raw))) return true;
  const described = describeRunError(message).toLowerCase();
  if (described === raw) return false;
  return MODEL_CONFIG_PATTERNS.some((pattern) => pattern.test(described));
}
