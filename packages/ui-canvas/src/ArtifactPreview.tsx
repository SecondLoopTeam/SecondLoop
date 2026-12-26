import { describeNode } from './json-shape.js';
import type { ArtifactPreviewView, PreviewDensity } from './artifact-preview.js';
import { describeRunError } from './error-text.js';
import { FileRow } from './FileRow.js';
import { JsonSummary } from './JsonSummary.js';
import { JsonTreeView } from './JsonTreeView.js';
import { MarkdownProse, useOverflowing } from './MarkdownProse.js';
import { MediaFrame } from './MediaFrame.js';

/**
 * One artifact preview, dispatched by kind and drawn at one of three densities.
 *
 * This is the seam the four surfaces share: the canvas card, the inspector drawer, the review
 * modal and the upstream reference card all hand it the same `ArtifactPreviewView` and pick a
 * density, so "what a markdown artifact looks like" is answered once. The component is
 * stateless — loading, error and content are all fields of the view — and it never fetches:
 * the view was built by `artifactPreviewView` from a preview the shell already loaded.
 *
 * JSON is the one kind whose body depends on density more than size: a card and a reference
 * row summarise (`JsonSummary`), and only the drawer has room for the full tree
 * (`JsonTreeView`). Markdown is typeset at every density; plain text is not, because a text
 * artifact's line breaks are its meaning.
 */
export interface ArtifactPreviewProps {
  view: ArtifactPreviewView;
  density: PreviewDensity;
}

const HEIGHT_ROOT: Record<PreviewDensity, string> = {
  card: 'max-h-[156px] overflow-hidden rounded-[4px] bg-surface-sunken/60 p-2',
  drawer: 'rounded-xl border border-border bg-surface-sunken p-3',
  reference: 'max-h-[96px] overflow-hidden',
};

const TEXT_ROOT: Record<PreviewDensity, string> = {
  card: 'whitespace-pre-line break-words font-body-sm text-body-sm leading-relaxed',
  drawer: 'whitespace-pre-wrap break-words font-body-md text-body-md leading-relaxed',
  reference: 'whitespace-pre-line break-words font-body-sm text-body-sm leading-snug',
};

const LOADING_ROOT: Record<PreviewDensity, string> = {
  card: 'flex h-10 items-center justify-center rounded-[4px] border border-border-step/60 bg-surface-sunken font-body-sm text-body-sm text-text-secondary',
  drawer:
    'flex h-24 items-center justify-center rounded-xl border border-border bg-surface-sunken font-body-sm text-body-sm text-text-muted',
  reference:
    'flex h-8 items-center justify-center rounded-[4px] bg-surface-sunken font-body-sm text-body-sm text-text-muted',
};

const ERROR_ROOT: Record<PreviewDensity, string> = {
  card: 'line-clamp-3 break-words rounded-[4px] border border-danger/40 bg-danger-soft px-2 py-1.5 font-body-sm text-body-sm leading-snug text-danger-ink',
  drawer:
    'break-words rounded-xl border border-danger/40 bg-danger-soft px-3 py-2 font-body-sm text-body-sm text-danger-ink',
  reference:
    'line-clamp-3 break-words rounded-[4px] border border-danger/40 bg-danger-soft px-2 py-1 font-body-sm text-body-sm leading-snug text-danger-ink',
};

function PlainText({ text, density }: { text: string; density: PreviewDensity }) {
  const { ref, overflowing } = useOverflowing([text, density]);
  if (text.trim().length === 0) {
    return (
      <p
        className={`${HEIGHT_ROOT[density]} font-body-sm text-body-sm text-text-muted`}
        data-artifact-empty="true"
      >
        暂无内容
      </p>
    );
  }
  const fade = density !== 'drawer' && overflowing ? 'card-text-fade' : '';
  return (
    <div
      ref={ref}
      className={`${HEIGHT_ROOT[density]} ${TEXT_ROOT[density]} text-text-primary ${fade}`}
      data-artifact-text="true"
    >
      {text}
    </div>
  );
}

/** The fixed notice a malformed JSON artifact shows above its raw body. */
const INVALID_JSON_NOTICE = 'JSON 格式异常，已切换原文显示';

/**
 * A JSON artifact whose preview carried raw text but no parsed value.
 *
 * Shown as the complete monospace body with `pre-wrap` so line breaks and indentation stay
 * readable; the card and reference clamp on height and fade only when the body overflows,
 * while the drawer shows all of it. The notice uses the existing warning tokens rather than
 * a literal colour so both themes stay legible.
 */
function InvalidJsonBody({ text, density }: { text: string; density: PreviewDensity }) {
  const { ref, overflowing } = useOverflowing([text, density]);
  const fade = density !== 'drawer' && overflowing ? 'card-text-fade' : '';
  return (
    <div
      ref={ref}
      className={`${HEIGHT_ROOT[density]} ${fade}`}
      data-artifact-json-invalid="true"
    >
      <p
        className="mb-1.5 rounded-[4px] border border-warning/40 bg-warning-soft px-2 py-1 font-body-sm text-body-sm leading-snug text-warning-ink"
        data-artifact-json-invalid-notice="true"
      >
        {INVALID_JSON_NOTICE}
      </p>
      <pre
        className="m-0 whitespace-pre-wrap break-words font-mono-sm text-mono-sm leading-relaxed text-text-primary"
        data-artifact-json-invalid-text="true"
      >
        {text}
      </pre>
    </div>
  );
}

export function ArtifactPreview({ view, density }: ArtifactPreviewProps) {
  if (view.loading) {
    return (
      <div className={LOADING_ROOT[density]} data-artifact-preview-loading="true">
        {density === 'card' ? '读取中…' : '读取内容中…'}
      </div>
    );
  }

  if (view.error !== undefined) {
    return (
      <div
        className={ERROR_ROOT[density]}
        data-artifact-preview-error="true"
        data-artifact-preview={density}
      >
        {describeRunError(view.error)}
      </div>
    );
  }

  switch (view.kind) {
    case 'image':
    case 'video':
    case 'audio':
      return (
        <MediaFrame
          kind={view.kind}
          density={density}
          {...(view.imageUrl === undefined ? {} : { imageUrl: view.imageUrl })}
          {...(view.mediaUrl === undefined ? {} : { mediaUrl: view.mediaUrl })}
          {...(view.fileName === undefined ? {} : { label: view.fileName })}
        />
      );
    case 'file':
      return (
        <FileRow
          sizeLabel={view.sizeLabel}
          {...(view.fileName === undefined ? {} : { fileName: view.fileName })}
        />
      );
    case 'json': {
      const invalidJson =
        view.jsonInvalid === true ||
        (view.jsonValue === undefined && view.content !== undefined);
      if (invalidJson) {
        return (
          <InvalidJsonBody
            text={view.content ?? (view.lines ?? []).join('\n')}
            density={density}
          />
        );
      }
      // A preview whose body did not parse has no value and no shape, only text.
      const shape =
        view.jsonShape ??
        (view.jsonValue === undefined ? undefined : describeNode(view.jsonValue));
      if (density === 'drawer' && view.jsonValue !== undefined) {
        return <JsonTreeView value={view.jsonValue} density="drawer" />;
      }
      if (shape !== undefined) {
        return (
          <JsonSummary
            shape={shape}
            density={density === 'drawer' ? 'card' : density}
            {...(view.jsonValue === undefined ? {} : { value: view.jsonValue })}
          />
        );
      }
      return (
        <PlainText
          text={view.content ?? (view.lines ?? []).join('\n')}
          density={density}
        />
      );
    }
    case 'text': {
      const text = view.content ?? (view.lines ?? []).join('\n');
      if (view.media === 'markdown') {
        return <MarkdownProse content={text} density={density} />;
      }
      return <PlainText text={text} density={density} />;
    }
  }
}