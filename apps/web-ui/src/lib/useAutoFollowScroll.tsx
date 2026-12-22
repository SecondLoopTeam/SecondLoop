import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import { Icon } from '../icons/Icon.js';

/**
 * Auto-follow scrolling for the two execution-log surfaces (步骤的执行记录 and 浏览器实时画面的
 * 实时执行日志).
 *
 * The rule the whole file encodes: a log container follows its newest line *unless the operator
 * has taken the scrollbar*. Someone reading history must never be yanked back down by the next
 * line, and scrolling back inside {@link AUTO_FOLLOW_SLOP_PX} of the bottom hands the follow
 * back — no explicit "resume" gesture needed.
 *
 * Growth is detected three ways because a log grows three ways: a re-render (new entry), a DOM
 * mutation at a node we do not re-render (streaming text appended in place), and a layout change
 * that adds no DOM at all (an image finishing, a `<details>` opening, the container resizing).
 */

/** How far above the newest line still counts as "at the bottom" (spec: 24–40px). */
export const AUTO_FOLLOW_SLOP_PX = 32;

/** The pill's own height (`h-7`); the space reserved under the newest line must cover it. */
export const JUMP_TO_LATEST_HEIGHT_PX = 28;

/**
 * Height of the strip the pill lives in (pill plus breathing room). It is the single number
 * behind both halves of the trade: the hook takes this much off the log viewport's height
 * (`margin-bottom`) and {@link JumpToLatestStrip} is exactly this tall in the freed space, so
 * the two cannot drift apart.
 *
 * A bottom *padding* inside the scroller was not enough: it only empties the end of the
 * content, so a reader parked in the middle of the history still had a line under the pill.
 */
export const JUMP_TO_LATEST_RESERVE_PX = JUMP_TO_LATEST_HEIGHT_PX + 12;

/** One wheel notch in lines/pages, converted to the pixels `scrollTop` speaks. */
function wheelDeltaPx(event: { deltaMode: number; deltaY: number }, viewportHeight: number): number {
  if (event.deltaMode === 1) return event.deltaY * 16;
  if (event.deltaMode === 2) return event.deltaY * viewportHeight;
  return event.deltaY;
}

export interface AutoFollowScrollOptions {
  /**
   * Identity of what is being watched (step id, session id, open tab). Changing it restores
   * follow-tail, which is what "switching to another step's log" means for this hook.
   */
  resetKey?: string | number;
  /** When false the container is left completely alone (e.g. another drawer tab is showing). */
  enabled?: boolean;
}

export interface AutoFollowScroll {
  /** Attach to the scrolling element. Stable across renders. */
  containerRef(node: HTMLElement | null): void;
  /** True while the view is expected to stay on the newest line. */
  following: boolean;
  /** True only while the operator is away from the newest line *and* there is overflow. */
  showJumpToBottom: boolean;
  /** Return to the newest line and resume following. */
  jumpToBottom(): void;
  /**
   * Forward a wheel gesture that happened over the pill itself to the log container. The pill
   * sits outside the scrolling element (in the strip reserved below it), so without this the
   * wheel lands on a non-scrollable box and the log does not move.
   */
  wheelToScroll(event: { deltaMode: number; deltaY: number }): void;
}

export function useAutoFollowScroll(options: AutoFollowScrollOptions = {}): AutoFollowScroll {
  const { resetKey = '', enabled = true } = options;
  const nodeRef = useRef<HTMLElement | null>(null);
  const [node, setNode] = useState<HTMLElement | null>(null);
  const followingRef = useRef(true);
  const [following, setFollowingState] = useState(true);
  const [scrollable, setScrollable] = useState(false);

  const setFollowing = useCallback((next: boolean) => {
    followingRef.current = next;
    setFollowingState(next);
  }, []);

  /** Reads the container's current geometry: is there overflow, and is the view at the bottom? */
  const sync = useCallback(() => {
    const element = nodeRef.current;
    if (element === null) return;
    setScrollable(element.scrollHeight - element.clientHeight > 1);
    setFollowing(element.scrollHeight - element.scrollTop - element.clientHeight <= AUTO_FOLLOW_SLOP_PX);
  }, [setFollowing]);

  /** Lands on the newest line when following is still ours, then refreshes the button state. */
  const followNewest = useCallback(() => {
    const element = nodeRef.current;
    if (element === null) return;
    if (followingRef.current) element.scrollTop = element.scrollHeight;
    sync();
  }, [sync]);

  const containerRef = useCallback((next: HTMLElement | null) => {
    nodeRef.current = next;
    setNode(next);
  }, []);

  const showJumpToBottom = !following && scrollable;

  // Another step / another live session starts at the newest line again.
  useLayoutEffect(() => {
    if (!enabled) return;
    setFollowing(true);
  }, [enabled, resetKey, setFollowing]);

  // While the pill is showing, the log's viewport gives up the pill's height, so the pill sits
  // under the last visible line rather than on top of it — at every scroll position, not only
  // at the bottom. Declared before the pin effect so a hidden pill's margin is already gone when
  // the pin measures the container.
  useLayoutEffect(() => {
    const element = nodeRef.current;
    if (element === null) return;
    const reserve = enabled && showJumpToBottom ? `${String(JUMP_TO_LATEST_RESERVE_PX)}px` : '';
    if (element.style.marginBottom !== reserve) element.style.marginBottom = reserve;
  }, [enabled, showJumpToBottom, node]);

  // Runs before paint on every commit, so a new entry is rendered already in view instead of
  // flashing below the fold for a frame.
  useLayoutEffect(() => {
    if (enabled) followNewest();
  });

  useLayoutEffect(() => {
    if (node === null || !enabled) return;
    const onScroll = (): void => {
      sync();
    };
    node.addEventListener('scroll', onScroll, { passive: true });
    // An image finishing or a `<details>` opening changes height with no DOM mutation and no
    // re-render of this hook's consumer; these two events do not bubble, so capture them.
    const onLayoutShift = (): void => {
      followNewest();
    };
    node.addEventListener('load', onLayoutShift, true);
    node.addEventListener('toggle', onLayoutShift, true);
    const mutations =
      typeof MutationObserver === 'undefined'
        ? null
        : new MutationObserver(() => {
            followNewest();
          });
    mutations?.observe(node, { childList: true, subtree: true, characterData: true });
    const resizes =
      typeof ResizeObserver === 'undefined'
        ? null
        : new ResizeObserver(() => {
            followNewest();
          });
    resizes?.observe(node);
    followNewest();
    return () => {
      node.removeEventListener('scroll', onScroll);
      node.removeEventListener('load', onLayoutShift, true);
      node.removeEventListener('toggle', onLayoutShift, true);
      mutations?.disconnect();
      resizes?.disconnect();
    };
  }, [node, enabled, followNewest, sync]);

  const jumpToBottom = useCallback(() => {
    const element = nodeRef.current;
    setFollowing(true);
    if (element !== null) element.scrollTop = element.scrollHeight;
    sync();
  }, [setFollowing, sync]);

  const wheelToScroll = useCallback(
    (event: { deltaMode: number; deltaY: number }) => {
      const element = nodeRef.current;
      if (element === null) return;
      element.scrollTop += wheelDeltaPx(event, element.clientHeight);
    },
    [],
  );

  return {
    containerRef,
    following,
    showJumpToBottom,
    jumpToBottom,
    wheelToScroll,
  };
}

/**
 * The strip the pill lives in, plus the pill itself — the one "back to the newest line"
 * affordance both log surfaces use.
 *
 * The strip is the whole {@link JUMP_TO_LATEST_RESERVE_PX} band the hook frees below the log
 * viewport, and it comes *after* the scrolling element in the DOM, so wheel and pointer events
 * here never reach the log on their own: `onWheel` forwards the wheel to the log container. The
 * handler is on the strip, not just the pill, because the empty part of the band swallowed the
 * wheel too (the reviewer's P2). Pointer events stay on so the band is a normal hit target; the
 * only thing in it is the pill, and a click on the empty part does nothing.
 */
export function JumpToLatestStrip(props: {
  onClick(): void;
  onWheel(event: { deltaMode: number; deltaY: number }): void;
}): ReactElement {
  return (
    <div
      data-jump-to-latest-strip="true"
      onWheel={props.onWheel}
      style={{ height: JUMP_TO_LATEST_RESERVE_PX }}
      className="absolute inset-x-0 bottom-0 z-10 flex items-center justify-center"
    >
      <button
        type="button"
        data-jump-to-latest="true"
        onClick={props.onClick}
        title="回到最新日志"
        className="flex h-7 items-center gap-1 rounded-full border border-border bg-surface px-2.5 font-label-sm text-label-sm text-text-secondary floating-shadow transition-colors hover:bg-surface-sunken hover:text-text-primary"
      >
        <Icon name="keyboard_arrow_down" size={14} />
        回到底部
      </button>
    </div>
  );
}