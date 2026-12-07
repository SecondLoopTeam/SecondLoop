import { useEffect, useRef, useState } from 'react';
import type {
  CanvasStreamEvent,
  NodeTraceResponse,
  SkillDetailResponse,
  SkillSummary,
} from '@secondloop/core';
import { getNodeTrace } from '../api.js';
import { Icon } from '../icons/Icon.js';

/**
 * The second-level inspector drawer.
 *
 * "Second level" is a contract, not a size: this drawer is where read-only truth lives and
 * the first level is where editing lives. Four regions, in the design's order:
 *
 * 1. **Capabilities** — ports, tier, allowed tools. Facts about the skill, never editable.
 * 2. **The instruction body** — the `SKILL.md` text, rendered read-only. Editing it would
 *    mean editing a published skill, which is a promotion, not an edit; the door for that
 *    is the "定制指令" button, which forks a variant.
 * 3. **The trace** — folded, because it is diagnosis material and not something to read
 *    during normal operation.
 * 4. **The parameter block** — the same fields the first level edits, shown here because a
 *    reader comparing instruction to parameters needs both in one place.
 */

export interface SkillDrawerProps {
  skillId: string;
  /** The palette entry, for the ports and tier before the body has loaded. */
  summary: SkillSummary | undefined;
  detail: SkillDetailResponse | null;
  loading: boolean;
  error: string | null;
  onClose(): void;
  /** Fork a variant of this skill into the current graph. */
  onForkVariant(): void;
  /** The node this drawer was opened from, when it was opened from a step. */
  fromNodeLabel: string | null;
  /** The node whose trace the folded section reads, or null when there is no step. */
  traceNodeId: string | null;
  /** Only the identity is used: the view object is replaced on every refetch. */
  runId: string | null;
}

function Section(props: { title: string; children: React.ReactNode; hint?: string }) {
  return (
    <section className="border-t border-border/60 pt-space-md first:border-t-0 first:pt-0">
      <h3 className="mb-space-sm font-label-sm text-label-sm text-text-secondary">{props.title}</h3>
      {props.hint === undefined ? null : (
        <p className="mb-1.5 font-label-sm text-label-sm text-text-muted">{props.hint}</p>
      )}
      {props.children}
    </section>
  );
}

export function SkillDrawer(props: SkillDrawerProps) {
  // A panel that opens without taking focus is a panel a keyboard user has to hunt for.
  const panelRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const previous = document.activeElement;
    panelRef.current?.focus();
    return () => {
      if (previous instanceof HTMLElement) previous.focus();
    };
  }, []);

  const [traceOpen, setTraceOpen] = useState(false);
  const [trace, setTrace] = useState<NodeTraceResponse | null>(null);
  const [traceError, setTraceError] = useState<string | null>(null);
  const [traceLoading, setTraceLoading] = useState(false);

  useEffect(() => {
    setTraceOpen(false);
  }, [props.skillId]);

  // Fetched only once the section is unfolded. The trace is diagnosis material, so opening
  // the drawer alone must not cost a request; a reader who never unfolds it pays nothing.
  useEffect(() => {
    if (!traceOpen || props.runId === null || props.traceNodeId === null) return;
    let active = true;
    setTraceLoading(true);
    setTraceError(null);
    getNodeTrace(props.runId, props.traceNodeId)
      .then((next) => {
        if (active) setTrace(next);
      })
      .catch((cause: unknown) => {
        if (active) setTraceError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => {
        if (active) setTraceLoading(false);
      });
    return () => {
      active = false;
    };
  }, [traceOpen, props.runId, props.traceNodeId]);

  const traceEvents = trace?.events.slice(-VISIBLE_TRACE_EVENTS) ?? [];

  const summary = props.summary;

  return (
    <aside
      ref={panelRef}
      tabIndex={-1}
      aria-label="技能详情"
      className="z-30 flex h-full w-[360px] shrink-0 flex-col border-l border-border bg-surface outline-none"
    >
      <div className="flex shrink-0 items-start justify-between gap-2 border-b border-border/60 px-space-lg py-space-md">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <Icon name="assignment" size={15} className="text-text-secondary" />
            <span className="font-title-md text-title-md text-text-primary">
              {summary?.name ?? props.skillId}
            </span>
          </div>
          <p className="mt-1 truncate font-mono-sm text-mono-sm text-text-muted">
            {props.fromNodeLabel === null ? '公共技能' : `来自步骤 ${props.fromNodeLabel}`}
          </p>
        </div>
        <button
          type="button"
          aria-label="关闭技能详情"
          onClick={props.onClose}
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-text-secondary hover:bg-surface-sunken hover:text-text-primary"
        >
          <Icon name="close" size={16} />
        </button>
      </div>

      <div className="flex-1 space-y-space-md overflow-y-auto p-space-lg">
        {props.loading ? (
          <p className="font-body-sm text-body-sm text-text-secondary">读取技能正文…</p>
        ) : null}
        {props.error === null ? null : (
          <p className="rounded-lg bg-danger-soft/50 px-2.5 py-1.5 font-body-sm text-body-sm text-danger">
            {props.error}
          </p>
        )}

        {summary === undefined ? null : (
          <Section title="能力声明">
            <div className="space-y-1.5">
              <div className="rounded-lg border border-border/50 bg-surface-sunken px-2.5 py-1.5">
                <div className="font-label-sm text-label-sm text-text-secondary">输入</div>
                <div className="mt-0.5 font-body-sm text-body-sm text-text-primary">
                  {summary.inputs.length === 0
                    ? '无'
                    : summary.inputs.map((port) => `${port.slot}（${port.dataType.media}）`).join('、')}
                </div>
              </div>
              <div className="rounded-lg border border-border/50 bg-surface-sunken px-2.5 py-1.5">
                <div className="font-label-sm text-label-sm text-text-secondary">产出</div>
                <div className="mt-0.5 font-body-sm text-body-sm text-text-primary">
                  {summary.outputs.length === 0
                    ? '无'
                    : summary.outputs.map((port) => `${port.slot}（${port.dataType.media}）`).join('、')}
                </div>
              </div>
              <div className="flex items-center justify-between rounded-lg border border-border/50 bg-surface-sunken px-2.5 py-1.5">
                <span className="font-label-sm text-label-sm text-text-secondary">执行档位</span>
                <span className="font-mono-sm text-mono-sm text-text-primary">
                  {summary.executionTier}
                </span>
              </div>
            </div>
          </Section>
        )}

        {props.detail === null ? null : (
          <>
            <Section title="执行指令" hint="只读；要改动请派生本图变体">
              <pre className="max-h-64 overflow-auto whitespace-pre-wrap rounded-lg border border-border/50 bg-surface-sunken p-2.5 font-mono-sm text-mono-sm leading-relaxed text-text-primary">
                {props.detail.body}
              </pre>
            </Section>

            {props.detail.allowedTools.length === 0 ? null : (
              <Section title="允许的工具">
                <div className="flex flex-wrap gap-1">
                  {props.detail.allowedTools.map((tool) => (
                    <span
                      key={tool}
                      className="rounded bg-surface-sunken px-1.5 py-0.5 font-mono-sm text-mono-sm text-text-secondary"
                    >
                      {tool}
                    </span>
                  ))}
                </div>
              </Section>
            )}
          </>
        )}

        <Section title="排障日志">
          <button
            type="button"
            aria-expanded={traceOpen}
            onClick={() => setTraceOpen((open) => !open)}
            className="flex w-full items-center justify-between rounded-lg border border-border/50 bg-surface-sunken px-2.5 py-2 transition-colors hover:bg-surface-sunken/70"
          >
            <span className="font-body-sm text-body-sm text-text-secondary">
              {traceOpen ? '收起执行事件与模型调用' : '展开执行事件与模型调用'}
            </span>
            <Icon
              name={traceOpen ? 'expand_more' : 'chevron_right'}
              size={16}
              className="text-text-secondary"
            />
          </button>
          {traceOpen ? (
            <div className="mt-space-sm">
              {props.runId === null ? (
                <p className="font-body-sm text-body-sm text-text-muted">
                  这个节点还没有运行记录，日志会出现在第一次运行之后。
                </p>
              ) : traceLoading ? (
                <p className="font-body-sm text-body-sm text-text-muted">正在读取事件…</p>
              ) : traceError !== null ? (
                <p className="rounded-lg bg-danger-soft/50 px-2.5 py-1.5 font-body-sm text-body-sm text-danger">
                  {traceError}
                </p>
              ) : traceEvents.length === 0 ? (
                <p className="font-body-sm text-body-sm text-text-muted">
                  这个节点还没有记录任何事件。
                </p>
              ) : (
                <ol className="space-y-1">
                  {traceEvents.map((event) => (
                    <li
                      key={event.seq}
                      className="rounded-lg border border-border/60 bg-surface-sunken px-2 py-1.5"
                    >
                      <div className="flex items-center gap-1.5">
                        <span className="font-mono-sm text-mono-sm text-text-muted">
                          #{event.seq}
                        </span>
                        <span className="rounded bg-accent-soft/50 px-1 font-label-sm text-label-sm text-accent">
                          {event.kind}
                        </span>
                        <span className="font-mono-sm text-mono-sm text-text-muted">
                          a{event.attempt}
                        </span>
                      </div>
                      <pre className="mt-1 whitespace-pre-wrap break-words font-mono-sm text-mono-sm leading-relaxed text-text-secondary">
                        {describeTracePayload(event)}
                      </pre>
                    </li>
                  ))}
                </ol>
              )}
            </div>
          ) : null}
        </Section>
      </div>

      <div className="flex shrink-0 items-center gap-1.5 border-t border-border bg-surface-sunken/50 px-space-lg py-space-sm">
        <button
          type="button"
          onClick={props.onForkVariant}
          className="h-7 flex-1 rounded-lg bg-accent-solid px-2 font-label-md text-label-md text-white hover:bg-accent-solid-hover"
        >
          派生本图变体并改指令
        </button>
      </div>
    </aside>
  );
}

const VISIBLE_TRACE_EVENTS = 200;

/**
 * One event's payload as readable lines.
 *
 * The drawer prints this verbatim, so it has to survive payloads that `JSON.stringify`
 * cannot represent — the lib types say `string`, but `undefined` really comes back.
 */
function describeTracePayload(event: CanvasStreamEvent): string {
  const entries = Object.entries(event.payload);
  if (entries.length === 0) return '(无附加信息)';
  return entries
    .map(([key, value]) => {
      if (typeof value === 'string') {
        return `${key}: ${value.length > 400 ? `${value.slice(0, 400)}…` : value}`;
      }
      const encoded: string | undefined = JSON.stringify(value);
      return `${key}: ${encoded === undefined ? String(value) : encoded}`;
    })
    .join('\n');
}
