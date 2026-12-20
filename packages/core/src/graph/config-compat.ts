/**
 * Read-time compatibility projection for pre-Issue-#30 browser configs.
 *
 * Old graphs and drafts store `targetUrl`, `maxPages` and `scope` alongside `objective`.
 * Issue #30 collapsed the browser skill surface to a single `objective` input, so this pure
 * function folds the legacy keys into `objective` (or drops them) at plan time, before the
 * input hash is computed. Nothing is written back to the database.
 *
 * Rules (idempotent):
 * - `targetUrl` becomes a `起始网址参考：…` line inside `objective`.
 * - `scope` (natural language or a domain array) becomes a
 *   `范围说明（仅作任务背景，不构成访问限制）：…` line inside `objective`; it is never
 *   converted into an `allowedDomains` navigation allowlist.
 * - `maxPages` is dropped (it was never enforced at runtime).
 * - When `objective` would be empty, a default task sentence is used instead.
 *
 * A config without any of the three legacy keys is returned unchanged (same reference), so
 * new graphs keep their exact input hash.
 */

export const LEGACY_BROWSER_CONFIG_KEYS = ['targetUrl', 'maxPages', 'scope'] as const;

const DEFAULT_OBJECTIVE = "Complete the operator's web task and organize the results.";

function scopeTextOf(scope: unknown): string {
  if (typeof scope === 'string') return scope.trim();
  if (Array.isArray(scope)) {
    return scope
      .map((entry) => {
        if (typeof entry === 'string') return entry.trim();
        if (entry === undefined) return '';
        try {
          return JSON.stringify(entry) ?? '';
        } catch {
          return '';
        }
      })
      .filter((entry) => entry !== '')
      .join('、');
  }
  if (scope !== null && typeof scope === 'object') {
    try {
      return JSON.stringify(scope) ?? '';
    } catch {
      return '';
    }
  }
  return '';
}

export function projectLegacyBrowserConfig(
  effectiveConfig: Record<string, unknown>,
): Record<string, unknown> {
  const { targetUrl, maxPages, scope, ...rest } = effectiveConfig;
  if (targetUrl === undefined && maxPages === undefined && scope === undefined) {
    return effectiveConfig;
  }

  const parts: string[] = [];
  const objective = typeof rest['objective'] === 'string' ? rest['objective'].trim() : '';
  if (objective !== '') parts.push(objective);

  const startUrl = typeof targetUrl === 'string' ? targetUrl.trim() : '';
  if (startUrl !== '') parts.push(`起始网址参考：${startUrl}`);

  const scopeText = scopeTextOf(scope);
  if (scopeText !== '') {
    parts.push(`范围说明（仅作任务背景，不构成访问限制）：${scopeText}`);
  }

  const projected = parts.join('\n');
  rest['objective'] = projected === '' ? DEFAULT_OBJECTIVE : projected;
  return rest;
}
