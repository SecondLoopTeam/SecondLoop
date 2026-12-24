import { useState } from 'react';
import type { AuthWallEvidence } from '@secondloop/core';
import { formatAuthWallEvidence } from './authWallEvidenceFormat.js';

/**
 * Issue #112: compact, collapsible, whitelist-only summary of a sanitised auth-wall verdict.
 *
 * Reuses the existing light/dark semantic tokens only. Alert states (unsafe real wall, failed
 * close, vision-confirmed wall) accent with `text-danger-ink`; with no evidence the component
 * renders `null` so old records and non-auth-wall checkpoints stay unchanged.
 */
export interface AuthWallEvidenceSummaryProps {
  evidence?: AuthWallEvidence | null;
  className?: string;
  defaultCollapsed?: boolean;
}

export function AuthWallEvidenceSummary(props: AuthWallEvidenceSummaryProps) {
  const [expanded, setExpanded] = useState(props.defaultCollapsed !== true);
  const view = formatAuthWallEvidence(props.evidence);
  if (view === null) return null;
  const alertClass = view.alert ? 'text-danger-ink' : '';
  return (
    <section
      data-auth-wall-evidence="true"
      className={`rounded-xl border border-border bg-surface-raised p-3 modal-shadow ${
        view.alert ? 'border-danger/40 text-danger-ink' : ''
      } ${props.className ?? ''}`}
    >
      <div className="flex items-center justify-between gap-2">
        <span
          className={`font-label-md text-label-md ${
            view.alert ? 'text-danger-ink' : 'text-text-primary'
          }`}
        >
          拦截判定摘要
        </span>
        <button
          type="button"
          aria-expanded={expanded}
          aria-label={expanded ? '收起拦截判定摘要' : '展开拦截判定摘要'}
          onClick={() => setExpanded((value) => !value)}
          className="shrink-0 rounded-lg border border-border bg-surface px-2 py-0.5 font-label-sm text-label-sm text-text-secondary hover:bg-surface-sunken hover:text-text-primary"
        >
          {expanded ? '收起' : '展开'}
        </button>
      </div>
      {expanded ? (
        <dl
          aria-label="拦截判定摘要"
          className={`mt-2 flex max-h-48 flex-col gap-1 overflow-y-auto font-body-sm text-body-sm ${alertClass}`}
        >
          {view.rows.slice(0, 6).map((row) => (
            <div key={row.key} className="flex min-w-0 items-start gap-2">
              <dt className="w-16 shrink-0 text-text-secondary">{row.label}</dt>
              <dd
                className={`min-w-0 flex-1 break-words ${
                  row.alert || view.alert ? 'text-danger-ink' : 'text-text-primary'
                }`}
              >
                {row.value}
              </dd>
            </div>
          ))}
        </dl>
      ) : null}
    </section>
  );
}
