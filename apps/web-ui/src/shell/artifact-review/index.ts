/**
 * The shared artifact-review base.
 *
 * T1c's four sub-modals import from here rather than reaching into individual files, so the
 * contract they build against is one stable entry point:
 *
 * - `ArtifactContentModel` / `ArtifactAiOriginal` — the content model a modal fills in.
 * - `ArtifactContentPanel` — the unified six-media body (readable / raw / compare for text &
 *   JSON; zoom canvas for image; native player for audio & video; PDF frame / download card
 *   for files). The 「对比 AI 原稿」 tab only appears when a real `aiOriginal` baseline exists.
 * - `JsonContentPanel` / `JSON_TABLE_PAGE_SIZE` — the editable JSON structure body.
 * - `ReadOnlyNoticeBanner` — the one read-only banner every surface drops at the top.
 * - `ReviewSurfaceShell` — lives in `../ReviewModalShell.tsx`; re-exported here for symmetry.
 */
export type { ArtifactAiOriginal, ArtifactContentItem, ArtifactContentModel } from './model.js';
export {
  ArtifactContentPanel,
  aiBaselinePresent,
  aiBaselineForMedia,
  type ArtifactBodyTab,
  type ArtifactContentPanelProps,
} from './ArtifactContentPanel.js';
export { JsonContentPanel, JSON_TABLE_PAGE_SIZE, type JsonContentPanelProps } from './JsonContentPanel.js';
export { FileBundleBody, ImageBody, MarkdownTextBody, MediaBody } from './bodies.js';
export { isInlinePdf, isSafeMediaUrl, isSameOriginUrl } from './media-safety.js';
export { ReadOnlyNoticeBanner, type ReadOnlyNoticeBannerProps } from './ReadOnlyNoticeBanner.js';
export {
  ReviewSurfaceShell,
  ReviewModalShell,
  type ReviewSurfaceShellProps,
  type ReviewModalShellProps,
} from '../ReviewModalShell.js';
