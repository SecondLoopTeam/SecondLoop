import { describe, expect, it } from 'vitest';
import { buildErrorPageHtml } from './error-page.js';

const TITLE = '<启动失败> & "诊断" \'xx\'';
const DETAIL = 'line1\n<detail>';
const ESCAPED_TITLE = '&lt;启动失败&gt; &amp; &quot;诊断&quot; &#39;xx&#39;';
const ESCAPED_DETAIL = 'line1\n&lt;detail&gt;';

const NON_MAC_ERROR_PAGE = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${ESCAPED_TITLE}</title>
<style>
  html, body { height: 100%; margin: 0; background: #0d1117; color: #e6edf3;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; }
  main { max-width: 720px; margin: 0 auto; padding: 96px 32px; }
  h1 { font-size: 24px; margin: 0 0 16px; }
  pre { white-space: pre-wrap; word-break: break-word; background: #161b22; border: 1px solid #30363d;
    border-radius: 12px; padding: 20px; line-height: 1.7; font-size: 14px; }
  p { color: #8b949e; line-height: 1.7; }
</style>
</head>
<body>
<main>
  <h1>${ESCAPED_TITLE}</h1>
  <pre>${ESCAPED_DETAIL}</pre>
  <p>修复后请重新启动 SecondLoop。数据目录与现有文件不会因此被删除。</p>
</main>
</body>
</html>`;

describe('desktop startup error page HTML', () => {
  it('keeps non-macOS output byte-for-byte identical to the original template', () => {
    expect(buildErrorPageHtml(TITLE, DETAIL, false)).toBe(NON_MAC_ERROR_PAGE);
    expect(buildErrorPageHtml(TITLE, DETAIL, false)).not.toContain('sl-mac-error-drag');
  });

  it('adds only the macOS title-bar drag strip and top padding when isMac is true', () => {
    const html = buildErrorPageHtml(TITLE, DETAIL, true);
    expect(html).toContain(
      '  p { color: #8b949e; line-height: 1.7; }\n' +
        '  .sl-mac-error-drag { position: fixed; inset: 0 0 auto 0; height: 48px;\n' +
        '    -webkit-app-region: drag; app-region: drag; }\n' +
        '  main { padding-top: 104px; }\n' +
        '</style>',
    );
    expect(html).toContain(
      '</head>\n<body>\n' +
        '<div class="sl-mac-error-drag" data-desktop-titlebar-drag-region="true"></div>\n<main>',
    );
  });
});
