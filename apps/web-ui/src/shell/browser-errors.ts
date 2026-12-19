import { ApiRequestError } from '@secondloop/ui-canvas';

/**
 * Turn a browser-route failure into a sentence an operator can act on.
 *
 * The settings page used to print the raw English message, so a full concurrency ceiling
 * showed up as "Internal Server Error" with no hint that closing another login window would
 * fix it. Each status the routes actually return gets its own Chinese copy plus the next step;
 * anything unrecognised keeps the server's message so a real bug is still diagnosable.
 */
export function describeBrowserError(error: unknown): string {
  if (error instanceof ApiRequestError) {
    switch (error.status) {
      case 429:
        return '浏览器并发上限已满：请稍后重试，或先关闭已有登录窗口（每个登录窗口占用一个浏览器容器）。';
      case 409:
        return '该待处理事项已被处理过，请刷新页面后重试。';
      case 400:
        return error.message === '' ? '请求参数不合法，请检查后重试。' : `请求不合法：${error.message}`;
      case 401:
      case 403:
        return '没有权限访问该网站会话，请确认登录身份后重试。';
      case 404:
        return '网站会话或登录窗口已不存在，请刷新页面后重试。';
      case 503:
        return '服务端尚未启用浏览器能力，请联系管理员检查配置。';
      case 500:
        return '服务端处理登录窗口时出错，请稍后重试；若反复失败，请关闭已有登录窗口再试。';
      default:
        return `请求失败（HTTP ${String(error.status)}）：${error.message}`;
    }
  }
  return error instanceof Error ? error.message : String(error);
}
