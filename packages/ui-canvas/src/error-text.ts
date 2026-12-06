/**
 * Turns the raw error a step recorded into something an operator can act on.
 *
 * A dead upstream surfaced as the literal Node error `fetch failed` on the card — accurate,
 * and useless to anyone who is not reading the stack. Everything else already reads as a
 * sentence, so only the shapes seen in practice are translated; an unknown error is passed
 * through untouched rather than replaced by a vague label.
 */
export function describeRunError(message: string): string {
  if (message === 'fetch failed' || message.startsWith('fetch failed:')) {
    return '连不上模型服务，请检查设置里的 Base URL 与网络';
  }
  return message;
}
