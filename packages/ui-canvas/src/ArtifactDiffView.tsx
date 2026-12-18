import type { CSSProperties } from 'react';
import { CardIcon } from './icons.js';

/**
 * 「对比 AI 原稿」的只读差异视图。
 *
 * 它是纯展示组件：差异由调用方（web-ui 的纯函数 `diffText` / `diffJson`）算好，这里只负责
 * 上色、留白与中文说明。之所以不在本包内算 diff，是因为差异引擎属于上层审校语义、需要独立
 * 单测，而这个包只依赖 core；把二者用「已算好的 segments / fields」解耦，谁都不用反向依赖谁。
 *
 * 色彩约定与全站一致：绿色 = 我的修改（新增/改写），红色删除线 = AI 原稿里被删掉的部分。
 * 行内 span 用 `box-decoration-break: clone`，这样一段跨行高亮也能在每行两端各带圆角，而不是
 * 只把整块的首尾磨圆。
 */

export interface TextDiffSegment {
  type: 'equal' | 'del' | 'ins';
  text: string;
}

export interface JsonDiffField {
  key: string;
  kind: 'equal' | 'changed';
  aiText?: string;
  curText?: string;
}

export type ArtifactDiffViewProps =
  | { mode: 'text'; segments: readonly TextDiffSegment[]; count: number }
  | { mode: 'json'; fields: readonly JsonDiffField[]; count: number };

/** 跨行高亮的圆角必须逐行重绘，不能只磨整块的首尾。 */
const CLONE_BREAK: CSSProperties = {
  boxDecorationBreak: 'clone',
  WebkitBoxDecorationBreak: 'clone',
} as CSSProperties;

function segmentClass(type: TextDiffSegment['type']): string | undefined {
  if (type === 'del') return 'rounded-[3px] bg-danger-soft text-danger-ink line-through';
  if (type === 'ins') return 'rounded-[3px] bg-success-soft text-success-ink';
  return undefined;
}

function DiffLegend() {
  return (
    <div
      data-diff-legend="true"
      className="flex flex-wrap items-center gap-x-3 gap-y-1 font-body-sm text-body-sm text-text-secondary"
    >
      <span className="inline-flex items-center gap-1.5">
        <span className="inline-block h-3 w-3 rounded-[3px] bg-danger-soft" aria-hidden="true" />
        <span className="text-danger-ink line-through">红删除线 = AI 原稿</span>
      </span>
      <span className="inline-flex items-center gap-1.5">
        <span className="inline-block h-3 w-3 rounded-[3px] bg-success-soft" aria-hidden="true" />
        <span className="text-success-ink">绿高亮 = 我的修改</span>
      </span>
    </div>
  );
}

export function ArtifactDiffView(props: ArtifactDiffViewProps) {
  const changed = props.count > 0;
  return (
    <div data-artifact-diff={props.mode} className="flex h-full w-full flex-col">
      <header className="mb-space-md flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <CardIcon name="swap_horiz" size={16} className="shrink-0 text-accent" />
          <span data-diff-count="true" className="font-title-md text-title-md text-text-primary">
            {changed ? `共修改 ${String(props.count)} 处` : '暂无改动'}
          </span>
        </div>
        <DiffLegend />
      </header>

      {changed ? null : (
        <div
          data-diff-empty="true"
          className="flex flex-1 flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-border/70 bg-surface-sunken/40 px-space-lg py-space-xl text-center"
        >
          <span className="h-2.5 w-2.5 rounded-full bg-success" aria-hidden="true" />
          <p className="font-body-md text-body-md text-text-secondary">
            当前内容与 AI 原稿一致，暂无改动差异
          </p>
        </div>
      )}

      {!changed ? null : props.mode === 'text' ? (
        <div
          data-diff-text="true"
          className="whitespace-pre-wrap break-words font-body-md text-[15px] leading-[26px] text-text-primary select-text"
        >
          {props.segments.map((segment, index) => {
            const className = segmentClass(segment.type);
            return (
              <span
                // 段顺序即阅读顺序，用下标作 key 稳定且无副作用。
                key={`${String(index)}-${segment.type}`}
                className={className}
                style={segment.type === 'equal' ? undefined : CLONE_BREAK}
              >
                {segment.text}
              </span>
            );
          })}
        </div>
      ) : (
        <ul data-diff-fields="true" className="min-h-0 flex-1 space-y-space-sm overflow-y-auto">
          {props.fields.map((field) => (
            <JsonFieldRow key={field.key} field={field} />
          ))}
        </ul>
      )}
    </div>
  );
}

function JsonFieldRow(props: { field: JsonDiffField }) {
  const { field } = props;
  return (
    <li
      data-diff-field={field.kind}
      className="rounded-xl border border-border/80 bg-surface-sunken/50 p-3"
    >
      <div className="mb-1 font-label-sm text-label-sm text-text-secondary">{field.key}</div>
      {field.kind === 'equal' ? (
        <div className="break-words font-body-sm text-body-sm text-text-secondary">
          {field.curText ?? field.aiText ?? '（相同）'}
        </div>
      ) : (
        <div className="flex flex-col gap-1">
          <span
            className="self-start break-words rounded-[3px] bg-danger-soft px-1 font-body-sm text-body-sm text-danger-ink line-through"
            style={CLONE_BREAK}
          >
            {field.aiText ?? '（无）'}
          </span>
          <span
            className="self-start break-words rounded-[3px] bg-success-soft px-1 font-body-sm text-body-sm text-success-ink"
            style={CLONE_BREAK}
          >
            {field.curText ?? '（无）'}
          </span>
        </div>
      )}
    </li>
  );
}
