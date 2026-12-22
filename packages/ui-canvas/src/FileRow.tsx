import { CardIcon } from './icons.js';

/**
 * A file or bundle artifact as the one attachment row the card already drew.
 *
 * A bundle is metadata, never bytes: its readable name and size are what an operator checks
 * before downloading, so the row is the whole body. Kept as a component of its own because
 * the same row is the deliverable list's row, and one copy of it is what keeps the two
 * surfaces' wording and spacing identical.
 */
export interface FileRowProps {
  fileName?: string;
  sizeLabel: string;
}

export function FileRow({ fileName, sizeLabel }: FileRowProps) {
  return (
    <div
      className="flex items-center gap-1.5 rounded-[4px] border border-border-step/60 bg-surface-sunken px-2 py-1 font-label-sm text-label-sm text-text-primary"
      data-file-row="true"
    >
      <CardIcon name="description" size={14} className="shrink-0 text-accent" />
      <span className="min-w-0 truncate">{fileName ?? '文件'}</span>
      <span className="shrink-0 font-mono-sm text-mono-sm text-text-secondary">{sizeLabel}</span>
    </div>
  );
}