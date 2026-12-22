import type { PreviewDensity } from './artifact-preview.js';

/**
 * The picture, film or sound of an artifact — the one body three surfaces share.
 *
 * The three densities are not stylistic variants, they are the two readings the design
 * already had: the *card* crops an image to a 16:10 `object-cover` frame (a thumbnail is a
 * promise that there is more), while the *drawer* shows it whole with `object-contain`.
 * A video follows the same rule: its first frame on the card, a played frame in the drawer.
 * `reference` is the upstream card, so it crops like the canvas card and is simply shorter.
 *
 * Bytes are only ever shown by the browser (`img`/`video`/`audio`); nothing here fetches.
 */
export interface MediaFrameProps {
  kind: 'image' | 'video' | 'audio';
  imageUrl?: string;
  /** Video and audio sources. */
  mediaUrl?: string;
  density: PreviewDensity;
  /** Used as the image's alt text; the drawer has the artifact's readable name. */
  label?: string;
}

/** The cropped thumbnail frame used by the canvas card and the reference card. */
const CARD_FRAME =
  'relative aspect-[16/10] max-h-[156px] w-full overflow-hidden rounded-[4px] border border-border-step/60 bg-surface-sunken';

/** The reference card has less room than the canvas card, so its frame is shorter. */
const REFERENCE_FRAME =
  'relative aspect-[16/10] max-h-[96px] w-full overflow-hidden rounded-[4px] border border-border-step/60 bg-surface-sunken';

/** The drawer shows the whole image, uncropped, inside a real border. */
const DRAWER_FRAME = 'overflow-hidden rounded-xl border border-border bg-surface-sunken';

const EMPTY_FRAME = 'flex h-40 items-center justify-center font-body-sm text-body-sm text-text-muted';

/** The card's empty frame: the same geometry, no content, so the card keeps its height. */
function Missing({ density }: { density: PreviewDensity }) {
  return (
    <div
      className={density === 'reference' ? REFERENCE_FRAME : CARD_FRAME}
      data-media-empty="true"
    />
  );
}

function ImageFrame(props: { imageUrl?: string; density: PreviewDensity; label?: string }) {
  const { imageUrl, density, label } = props;
  if (density === 'drawer') {
    return (
      <div className={DRAWER_FRAME} data-media-frame="image">
        {imageUrl === undefined ? (
          <div className={EMPTY_FRAME}>暂无图片</div>
        ) : (
          <img alt={label ?? ''} className="max-h-[280px] w-full object-contain" src={imageUrl} />
        )}
      </div>
    );
  }
  return (
    <div
      className={density === 'reference' ? REFERENCE_FRAME : CARD_FRAME}
      data-media-frame="image"
    >
      {imageUrl === undefined ? (
        <Missing density={density} />
      ) : (
        <img alt={label ?? ''} className="h-full w-full object-cover" src={imageUrl} />
      )}
    </div>
  );
}

function VideoFrame(props: { mediaUrl?: string; density: PreviewDensity }) {
  const { mediaUrl, density } = props;
  if (density === 'drawer') {
    return (
      <div className={DRAWER_FRAME} data-media-frame="video">
        {mediaUrl === undefined ? (
          <div className={EMPTY_FRAME}>暂无视频</div>
        ) : (
          <video className="max-h-[280px] w-full object-contain" src={mediaUrl} controls preload="metadata" />
        )}
      </div>
    );
  }
  const frame = density === 'reference' ? REFERENCE_FRAME : CARD_FRAME;
  return (
    <div className={frame} data-media-frame="video">
      {mediaUrl === undefined ? null : (
        // The card draws a still first frame with no controls: a player inside a canvas card
        // would swallow the drag that is meant to move the card.
        <video className="h-full w-full object-cover" src={mediaUrl} muted playsInline />
      )}
      <span className="absolute inset-0 flex items-center justify-center text-2xl text-card-artifact/80">
        ▶
      </span>
    </div>
  );
}

function AudioFrame(props: { mediaUrl?: string; density: PreviewDensity }) {
  const { mediaUrl, density } = props;
  const ground =
    density === 'drawer'
      ? 'rounded-xl border border-border bg-surface-sunken p-3'
      : 'rounded-[4px] border border-border-step/60 bg-surface-sunken px-2 py-1.5';
  return (
    <div className={ground} data-media-frame="audio">
      {mediaUrl === undefined ? null : <audio className="w-full" src={mediaUrl} controls />}
    </div>
  );
}

export function MediaFrame(props: MediaFrameProps) {
  const { kind, imageUrl, mediaUrl, density, label } = props;
  const common = {
    ...(imageUrl === undefined ? {} : { imageUrl }),
    ...(mediaUrl === undefined ? {} : { mediaUrl }),
    ...(label === undefined ? {} : { label }),
    density,
  };
  switch (kind) {
    case 'image':
      return <ImageFrame {...common} />;
    case 'video':
      return <VideoFrame {...common} />;
    case 'audio':
      return <AudioFrame {...common} />;
  }
}