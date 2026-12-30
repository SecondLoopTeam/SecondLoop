function escapeHtml(value: string): string {
  return value
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;')
    .replace(/'/gu, '&#39;');
}

/**
 * Startup failure page. The non-macOS output must stay byte-for-byte identical to the original
 * template; macOS-only title-bar spacing and its drag strip are injected inside the isMac branch.
 */
export function buildErrorPageHtml(title: string, detail: string, isMac: boolean): string {
  const macCss = isMac
    ? `
  .sl-mac-error-drag { position: fixed; inset: 0 0 auto 0; height: 48px;
    -webkit-app-region: drag; app-region: drag; }
  main { padding-top: 104px; }`
    : '';
  const macDragStrip = isMac
    ? '<div class="sl-mac-error-drag" data-desktop-titlebar-drag-region="true"></div>\n'
    : '';
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)}</title>
<style>
  html, body { height: 100%; margin: 0; background: #0d1117; color: #e6edf3;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; }
  main { max-width: 720px; margin: 0 auto; padding: 96px 32px; }
  h1 { font-size: 24px; margin: 0 0 16px; }
  pre { white-space: pre-wrap; word-break: break-word; background: #161b22; border: 1px solid #30363d;
    border-radius: 12px; padding: 20px; line-height: 1.7; font-size: 14px; }
  p { color: #8b949e; line-height: 1.7; }${macCss}
</style>
</head>
<body>
${macDragStrip}<main>
  <h1>${escapeHtml(title)}</h1>
  <pre>${escapeHtml(detail)}</pre>
  <p>修复后请重新启动 SecondLoop。数据目录与现有文件不会因此被删除。</p>
</main>
</body>
</html>`;
}
