import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { ArtifactDiffView, prettyJson, validateJson } from '@secondloop/ui-canvas';
import { diffJsonText, diffText } from '../../lib/textDiff.js';
import { JsonContentPanel } from './JsonContentPanel.js';
import { ReadOnlyNoticeBanner } from './ReadOnlyNoticeBanner.js';
import { FileBundleBody, ImageBody, MarkdownTextBody, MediaBody } from './bodies.js';
import type { ArtifactContentModel } from './model.js';

/**
 * The single body renderer for every artifact kind.
 *
 * Before this, each review modal drew its own body: `TextReviewModal` typeset markdown,
 * `JsonReviewModal` ran the structure editor, `ImageReviewModal` ran the zoom/album canvas,
 * `MediaReviewModal` the player, `FileReviewModal` the PDF frame. Wave 2 needs the *same*
 * bodies inside a wider multi-copy surface, so the bodies live in `bodies.tsx` and dispatch on
 * `media` alone. Each branch reuses a shared renderer the single-artifact modals also call,
 * never a bespoke copy.
 *
 * The 「对比 AI 原稿」 tab appears only when a real, media-appropriate baseline exists — a
 * relay artifact edited by hand has no original, an unparseable JSON original is not a
 * baseline, and an empty compare tab is a lie.
 */
export type ArtifactBodyTab = 'readable' | 'raw' | 'compare';

export interface ArtifactContentPanelProps {
  model: ArtifactContentModel;
  /** Disable every edit; view / expand / copy / page remain. */
  readOnly?: boolean;
  /** Emitted when an editable text / markdown / JSON body changes (raw source string). */
  onChange?(text: string): void;
  initialTab?: ArtifactBodyTab;
  /** Changes when the underlying artifact changes, to reset local tab / draft state. */
  resetKey?: string;
}

/** Whether a *text-like* compare baseline arrived (a non-empty string). */
export function aiBaselinePresent(ai: ArtifactContentModel['aiOriginal']): boolean {
  if (ai === null || ai === undefined) return false;
  if (ai.json !== undefined) return true;
  return typeof ai.text === 'string' && ai.text.trim() !== '';
}

/**
 * Whether a usable compare baseline exists *for this media*.
 *
 * JSON needs a parsed value (a `json` field, or `text` that parses — a legal `null` counts);
 * a raw JSON string that does not parse is not a baseline. Text-likes need a non-empty string.
 * This is stricter than the old `hasAiOriginal !== false` default, which made an empty compare
 * tab appear whenever the caller omitted the flag.
 */
export function aiBaselineForMedia(
  media: ArtifactContentModel['media'],
  ai: ArtifactContentModel['aiOriginal'],
): boolean {
  if (ai === null || ai === undefined) return false;
  if (media === 'json') {
    if (ai.json !== undefined) return true;
    if (typeof ai.text === 'string' && ai.text.trim() !== '') {
      try {
        JSON.parse(ai.text);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }
  return typeof ai.text === 'string' && ai.text.trim() !== '';
}

function initialDraft(model: ArtifactContentModel): string {
  if (model.media === 'json') {
    if (model.json !== undefined) return prettyJson(model.json);
    return model.text ?? '';
  }
  return model.text ?? '';
}

function resolveAiJson(ai: ArtifactContentModel['aiOriginal']): { present: boolean; value: unknown } {
  if (ai === null || ai === undefined) return { present: false, value: undefined };
  if (ai.json !== undefined) return { present: true, value: ai.json };
  if (typeof ai.text === 'string') {
    try {
      return { present: true, value: JSON.parse(ai.text) as unknown };
    } catch {
      return { present: false, value: undefined };
    }
  }
  return { present: false, value: undefined };
}

export function ArtifactContentPanel(props: ArtifactContentPanelProps) {
  const readOnly = props.readOnly === true;
  const { model } = props;
  const editable = !readOnly && props.onChange !== undefined;
  const hasBaseline = aiBaselineForMedia(model.media, model.aiOriginal);
  const textLike = model.media === 'markdown' || model.media === 'text';
  const isJson = model.media === 'json';
  const showTabs = textLike || isJson;

  const [tab, setTab] = useState<ArtifactBodyTab>(() =>
    props.initialTab === 'compare' && !hasBaseline ? 'readable' : props.initialTab ?? 'readable',
  );
  const [draft, setDraft] = useState<string>(() => initialDraft(model));

  // The server content the local draft was last synced from. Used to tell "the artifact changed
  // under us" (reset the draft) from "the operator is mid-edit" (never clobber their work).
  const appliedRef = useRef<string>(initialDraft(model));

  const resetRef = useRef<string | undefined>(props.resetKey);
  useEffect(() => {
    if (resetRef.current === props.resetKey) return;
    resetRef.current = props.resetKey;
    const next = initialDraft(model);
    appliedRef.current = next;
    setDraft(next);
    setTab(props.initialTab === 'compare' && !hasBaseline ? 'readable' : props.initialTab ?? 'readable');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.resetKey]);

  // Async body arrival (loading → real text / json) must seed the draft, but an external
  // re-render while the operator has unsaved edits must not clobber the dirty draft.
  useEffect(() => {
    const next = initialDraft(model);
    const previous = appliedRef.current;
    if (next === previous) return;
    appliedRef.current = next;
    setDraft((current) => (current === previous ? next : current));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [model.text, model.json]);

  // A compare tab requested without a real baseline falls back to normal reading.
  useEffect(() => {
    if (tab === 'compare' && !hasBaseline) setTab('readable');
  }, [tab, hasBaseline]);

  const report = (next: string): void => {
    setDraft(next);
    if (editable) props.onChange?.(next);
  };

  // The draft is the single source of truth for form / validation / diff — a value passed in
  // as `model.json` must not shadow the operator's edits, and a raw body edited into invalid
  // JSON must read as invalid, not as the stale valid parse.
  const parsedJson = useMemo(() => {
    if (!isJson) return null;
    try {
      return { ok: true as const, value: JSON.parse(draft) as unknown };
    } catch {
      return { ok: false as const };
    }
  }, [isJson, draft]);

  const jsonValid = isJson ? parsedJson?.ok === true : true;
  // Malformed JSON has only its raw text as a trustworthy view.
  const activeTab: ArtifactBodyTab = isJson && !jsonValid ? 'raw' : tab;

  const compareDiff = useMemo(() => {
    if (activeTab !== 'compare' || !hasBaseline) return null;
    if (isJson) {
      const original = resolveAiJson(model.aiOriginal);
      if (!original.present || !parsedJson?.ok) return null;
      return diffJsonText(original.value, parsedJson.value);
    }
    const aiText = model.aiOriginal?.text;
    if (typeof aiText !== 'string') return null;
    return diffText(aiText, draft);
  }, [activeTab, hasBaseline, isJson, model.aiOriginal, draft, parsedJson]);

  const tabs: Array<{ id: ArtifactBodyTab; label: string }> = [];
  if (showTabs) {
    tabs.push({ id: 'readable', label: isJson ? '字段表单' : '可读排版' });
    tabs.push({ id: 'raw', label: isJson ? '原始文本' : '原文编辑' });
    if (hasBaseline) tabs.push({ id: 'compare', label: '对比 AI 原稿' });
  }

  const renderTextLike = (): ReactNode => {
    if (activeTab === 'compare' && compareDiff !== null) {
      return <ArtifactDiffView mode="text" segments={compareDiff.segments} count={compareDiff.count} />;
    }
    if (activeTab === 'raw') {
      return (
        <textarea
          aria-label="原文编辑"
          data-artifact-raw-editor="true"
          readOnly={!editable}
          value={draft}
          spellCheck={false}
          onChange={(event) => report(event.target.value)}
          className="min-h-[320px] w-full flex-1 resize-none rounded-xl border border-border bg-surface p-4 font-body-md text-[14px] leading-[24px] text-text-primary focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15"
        />
      );
    }
    return <MarkdownTextBody media={model.media} text={draft} />;
  };

  const renderJson = (): ReactNode => {
    if (activeTab === 'compare' && compareDiff !== null) {
      return <ArtifactDiffView mode="text" segments={compareDiff.segments} count={compareDiff.count} />;
    }
    if (activeTab === 'raw' || !jsonValid) {
      const validation = validateJson(draft);
      return (
        <div className="flex w-full flex-col gap-2">
          {validation.ok ? null : (
            <p data-json-raw-error="true" className="rounded-lg border border-danger/40 bg-danger-soft/50 px-2.5 py-1.5 font-body-sm text-body-sm text-danger-ink">
              {validation.error}
            </p>
          )}
          <textarea
            aria-label="原始 JSON 文本"
            data-json-raw-editor="true"
            readOnly={!editable}
            value={draft}
            spellCheck={false}
            onChange={(event) => report(event.target.value)}
            className="min-h-[320px] w-full flex-1 resize-none rounded-xl border border-border bg-surface p-4 font-mono-md text-mono-md leading-[22px] text-text-primary focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/15"
          />
        </div>
      );
    }
    const value = parsedJson?.ok === true ? parsedJson.value : undefined;
    return (
      <JsonContentPanel
        value={value}
        readOnly={readOnly}
        resetKey={props.resetKey}
        onChange={(next) => report(prettyJson(next))}
      />
    );
  };

  const renderBody = (): ReactNode => {
    switch (model.media) {
      case 'json':
        return renderJson();
      case 'markdown':
      case 'text':
        return renderTextLike();
      case 'image': {
        // Prefer the album (`mediaUrls`), then named `items`, then the single primary URL.
        const itemUrls = (model.items ?? [])
          .map((item) => item.url)
          .filter((url): url is string => url !== undefined && url !== '');
        const urls = model.mediaUrls !== undefined && model.mediaUrls.length > 0
          ? model.mediaUrls
          : itemUrls.length > 0
            ? itemUrls
            : model.url === undefined
              ? []
              : [model.url];
        return <ImageBody urls={urls} label={model.fileName ?? '图片'} showCounter />;
      }
      case 'video':
      case 'audio':
        return <MediaBody media={model.media} url={model.url} downloadUrl={model.url} />;
      case 'bundle': {
        const primary = model.items?.[0];
        // Fall back to the first item's URL when the model has no primary `url`; otherwise a
        // bundle described only by `items` renders a download card with no download action.
        const url = model.url ?? primary?.url;
        return (
          <FileBundleBody
            {...(url === undefined ? {} : { url })}
            {...(model.fileName === undefined && primary?.name === undefined ? {} : { fileName: model.fileName ?? primary?.name })}
            {...(model.mimeType === undefined && primary?.mimeType === undefined ? {} : { mimeType: model.mimeType ?? primary?.mimeType })}
            {...(model.sizeBytes === undefined && primary?.sizeBytes === undefined ? {} : { sizeBytes: model.sizeBytes ?? primary?.sizeBytes })}
          />
        );
      }
      default:
        return null;
    }
  };

  return (
    <div className="flex h-full min-h-0 w-full flex-col" data-artifact-content-panel={model.media}>
      {readOnly ? <ReadOnlyNoticeBanner /> : null}
      {model.error === undefined ? null : (
        <div className="mb-space-md rounded-lg border border-danger/40 bg-danger-soft/50 px-2.5 py-2 font-body-sm text-body-sm text-danger-ink">
          <p className="font-label-sm text-label-sm">预览读取失败</p>
          <p className="mt-0.5 leading-snug">{model.error}</p>
        </div>
      )}
      {showTabs && tabs.length > 0 ? (
        <div className="mb-space-sm inline-flex shrink-0 items-center self-start rounded-lg border border-border/60 bg-surface-sunken p-0.5">
          {tabs.map((item) => (
            <button
              key={item.id}
              type="button"
              data-artifact-tab={item.id}
              data-active={activeTab === item.id ? 'true' : 'false'}
              onClick={() => setTab(item.id)}
              className={
                activeTab === item.id
                  ? 'rounded-md bg-surface px-2.5 py-1 font-label-md text-label-md text-text-primary shadow-sm'
                  : 'rounded-md px-2.5 py-1 font-label-md text-label-md text-text-secondary hover:text-text-primary'
              }
            >
              {item.label}
            </button>
          ))}
        </div>
      ) : null}
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">{renderBody()}</div>
    </div>
  );
}
