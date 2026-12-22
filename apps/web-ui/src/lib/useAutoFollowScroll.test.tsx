// @vitest-environment happy-dom
import React, { act, useCallback, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AUTO_FOLLOW_SLOP_PX,
  JUMP_TO_LATEST_HEIGHT_PX,
  JUMP_TO_LATEST_RESERVE_PX,
  JumpToLatestStrip,
  useAutoFollowScroll,
} from './useAutoFollowScroll.js';

/**
 * The seam is the hook's public result — `following`, `showJumpToBottom`, `jumpToBottom` and
 * the ref/observer it installs — driven through a real scroll container. happy-dom has no
 * layout engine, so the box model is stubbed per element: `scrollHeight` (content) and
 * `clientHeight` (viewport) are what a browser would report, and `scrollTop` is the real
 * writable property the hook and the operator both move.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const roots: Array<ReturnType<typeof createRoot>> = [];

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
});

/** The fake box model: content height and viewport height, mutated as a test needs. */
interface Box {
  contentHeight: number;
  viewportHeight: number;
}

interface Scene {
  lines: string[];
  box: Box;
  resetKey?: string;
  enabled?: boolean;
}

const SLOP = AUTO_FOLLOW_SLOP_PX;

function attachBox(node: HTMLElement, box: Box): void {
  Object.defineProperty(node, 'scrollHeight', {
    configurable: true,
    get: () => box.contentHeight,
  });
  Object.defineProperty(node, 'clientHeight', {
    configurable: true,
    get: () => box.viewportHeight,
  });
}

function Harness(props: Scene): React.ReactElement {
  const follow = useAutoFollowScroll({
    ...(props.resetKey === undefined ? {} : { resetKey: props.resetKey }),
    ...(props.enabled === undefined ? {} : { enabled: props.enabled }),
  });
  const { containerRef } = follow;
  // Kept stable across renders so React never detaches/reattaches the node (which would reset
  // the hook's observers on every line) while still seeing the test's live box values.
  const box = useRef(props.box);
  box.current = props.box;
  const attach = useCallback(
    (node: HTMLDivElement | null) => {
      if (node !== null) attachBox(node, box.current);
      containerRef(node);
    },
    [containerRef],
  );
  return (
    <div>
      <div ref={attach} data-scroll="true">
        {props.lines.map((line, index) => (
          <p key={index}>{line}</p>
        ))}
      </div>
      {follow.showJumpToBottom ? (
        // The shipped strip + pill, not a stand-in: the wheel forwarding it owns is the contract.
        <JumpToLatestStrip onClick={follow.jumpToBottom} onWheel={follow.wheelToScroll} />
      ) : null}
      <span data-following={String(follow.following)} />
    </div>
  );
}

interface SceneHandle {
  container: HTMLElement;
  node(): HTMLElement;
  following(): boolean;
  jumpButton(): HTMLButtonElement | null;
  /** Appends one line and grows the content box: exactly what a new log row does. */
  append(line: string): Promise<void>;
  resize(viewportHeight: number): Promise<void>;
  set(patch: Partial<Scene>): Promise<void>;
  operatorScroll(scrollTop: number): void;
  clickJumpButton(): void;
  /** A wheel gesture that lands on the pill itself, as a real one would. */
  wheelOverJumpButton(deltaY: number): void;
  /** A wheel gesture over the empty part of the reserved band (not the pill). */
  wheelOverStrip(deltaY: number, extra?: { deltaMode?: number }): void;
  /** A DOM append that React never re-renders: the streaming/observer growth path. */
  injectDomLine(line: string): Promise<void>;
}

async function mountScene(scene: Scene): Promise<SceneHandle> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  const render = async (): Promise<void> => {
    await act(async () => {
      root.render(<Harness {...scene} />);
    });
  };
  await render();
  const node = (): HTMLElement => {
    const found = container.querySelector('[data-scroll="true"]');
    if (!(found instanceof HTMLElement)) throw new Error('scroll container missing');
    return found;
  };
  return {
    container,
    node,
    following: () => container.querySelector('[data-following]')?.getAttribute('data-following') === 'true',
    jumpButton: () => container.querySelector('[data-jump-to-latest="true"]'),
    append: async (line: string) => {
      scene.box.contentHeight += 40;
      scene.lines = [...scene.lines, line];
      await render();
    },
    resize: async (viewportHeight: number) => {
      scene.box.viewportHeight = viewportHeight;
      await render();
    },
    set: async (patch: Partial<Scene>) => {
      scene = { ...scene, ...patch };
      await render();
    },
    operatorScroll: (scrollTop: number) => {
      act(() => {
        node().scrollTop = scrollTop;
        node().dispatchEvent(new Event('scroll'));
      });
    },
    clickJumpButton: () => {
      jumpButtonEl();
      act(() => {
        jumpButtonEl().dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
    },
    wheelOverJumpButton: (deltaY: number) => {
      act(() => {
        jumpButtonEl().dispatchEvent(new WheelEvent('wheel', { deltaY, bubbles: true, cancelable: true }));
      });
    },
    wheelOverStrip: (deltaY: number, extra: { deltaMode?: number } = {}) => {
      act(() => {
        stripEl().dispatchEvent(
          new WheelEvent('wheel', {
            deltaY,
            ...(extra.deltaMode === undefined ? {} : { deltaMode: extra.deltaMode }),
            bubbles: true,
            cancelable: true,
          }),
        );
      });
    },
    injectDomLine: async (line: string) => {
      const paragraph = document.createElement('p');
      paragraph.textContent = line;
      node().appendChild(paragraph);
      scene.box.contentHeight += 40;
      // A MutationObserver callback is a microtask: flush it inside act.
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
    },
  };
}

function stripEl(): HTMLElement {
  const found = document.querySelector('[data-jump-to-latest-strip="true"]');
  if (!(found instanceof HTMLElement)) throw new Error('jump strip missing');
  return found;
}

function jumpButtonEl(): HTMLElement {
  const found = document.querySelector('[data-jump-to-latest="true"]');
  if (!(found instanceof HTMLElement)) throw new Error('jump button missing');
  return found;
}

function distanceFromBottom(node: HTMLElement): number {
  return node.scrollHeight - node.scrollTop - node.clientHeight;
}

function overflowLog(): Scene {
  return {
    lines: ['打开页面', '点击搜索框', '输入关键词', '等待结果'],
    box: { contentHeight: 1000, viewportHeight: 300 },
  };
}

describe('useAutoFollowScroll', () => {
  it('opens already pinned to the newest line when the log overflows', async () => {
    const scene = await mountScene(overflowLog());

    expect(distanceFromBottom(scene.node())).toBeLessThanOrEqual(SLOP);
    expect(scene.following()).toBe(true);
    expect(scene.jumpButton()).toBeNull();
  });

  it('stays on the newest line while the run keeps appending', async () => {
    const scene = await mountScene(overflowLog());

    await scene.append('点击第 3 个结果');
    await scene.append('滚动到详情页');

    expect(distanceFromBottom(scene.node())).toBeLessThanOrEqual(SLOP);
    expect(scene.following()).toBe(true);
  });

  it('pauses following the moment the operator scrolls up to read history', async () => {
    const scene = await mountScene(overflowLog());

    scene.operatorScroll(100);
    expect(scene.following()).toBe(false);
    expect(scene.jumpButton()).not.toBeNull();

    await scene.append('新的一条（不该把视图拽到底部）');
    expect(scene.node().scrollTop).toBe(100);
    expect(scene.following()).toBe(false);
  });

  it('resumes following once the operator scrolls back inside the tolerance', async () => {
    const scene = await mountScene(overflowLog());
    scene.operatorScroll(100);
    expect(scene.following()).toBe(false);

    // 20px above the bottom: inside the 24–40px allowance, so following must resume.
    scene.operatorScroll(1000 - 300 - 20);
    expect(scene.following()).toBe(true);
    expect(scene.jumpButton()).toBeNull();

    await scene.append('恢复跟随后的新一条');
    expect(distanceFromBottom(scene.node())).toBeLessThanOrEqual(SLOP);
  });

  it('offers 回到底部 only while the operator is away from the newest line, and returns on click', async () => {
    const scene = await mountScene(overflowLog());
    scene.operatorScroll(0);
    expect(scene.jumpButton()).not.toBeNull();

    scene.clickJumpButton();

    expect(distanceFromBottom(scene.node())).toBeLessThanOrEqual(SLOP);
    expect(scene.following()).toBe(true);
    expect(scene.jumpButton()).toBeNull();
  });

  it('restores follow-tail when the reset key changes (another step / session)', async () => {
    const scene = await mountScene(overflowLog());
    scene.operatorScroll(0);
    expect(scene.following()).toBe(false);

    await scene.set({ resetKey: 'step-2' });

    expect(scene.following()).toBe(true);
    expect(distanceFromBottom(scene.node())).toBeLessThanOrEqual(SLOP);
    expect(scene.jumpButton()).toBeNull();
  });

  it('keeps the newest line visible when the container resizes', async () => {
    const scene = await mountScene(overflowLog());

    await scene.resize(200);

    expect(distanceFromBottom(scene.node())).toBeLessThanOrEqual(SLOP);
  });

  it('scrolls the log when the wheel is turned over the pill itself', async () => {
    const scene = await mountScene(overflowLog());
    scene.operatorScroll(400);
    expect(scene.jumpButton()).not.toBeNull();
    const before = scene.node().scrollTop;

    // Down over the pill must move the log down toward the newest line…
    scene.wheelOverJumpButton(120);
    expect(scene.node().scrollTop).toBe(before + 120);

    // …and up over it must move it back, which is also how the operator re-pauses following.
    scene.wheelOverJumpButton(-200);
    expect(scene.node().scrollTop).toBe(before + 120 - 200);
    expect(scene.following()).toBe(false);
  });

  it('takes the pill height out of the log viewport while it shows, and gives it back', async () => {
    const scene = await mountScene(overflowLog());
    expect(scene.node().style.marginBottom).toBe('');

    scene.operatorScroll(0);
    const reserve = Number.parseFloat(scene.node().style.marginBottom);
    expect(reserve).toBeGreaterThanOrEqual(JUMP_TO_LATEST_HEIGHT_PX);
    // The reserved band and the strip the pill lives in are the same height by construction —
    // pairing them through the constant is what keeps the pill out of the log's visible rows.
    expect(reserve).toBe(JUMP_TO_LATEST_RESERVE_PX);
    expect(Number.parseFloat(stripEl().style.height)).toBe(reserve);

    scene.clickJumpButton();
    expect(scene.node().style.marginBottom).toBe('');
  });

  it('scrolls the log for a wheel over the empty part of the reserved band too', async () => {
    const scene = await mountScene(overflowLog());
    scene.operatorScroll(300);
    expect(scene.jumpButton()).not.toBeNull();

    scene.wheelOverStrip(90);
    expect(scene.node().scrollTop).toBe(390);

    scene.wheelOverStrip(-40);
    expect(scene.node().scrollTop).toBe(350);
  });

  it('converts line- and page-mode wheel deltas into pixels', async () => {
    const scene = await mountScene(overflowLog());
    scene.operatorScroll(300);

    // deltaMode 1 = lines: one line counts as 16px.
    scene.wheelOverStrip(3, { deltaMode: 1 });
    expect(scene.node().scrollTop).toBe(300 + 3 * 16);

    // deltaMode 2 = pages: one page is the container's viewport height.
    const beforePage = scene.node().scrollTop;
    scene.wheelOverStrip(1, { deltaMode: 2 });
    expect(scene.node().scrollTop).toBe(beforePage + scene.node().clientHeight);
  });

  it('pins on a DOM append that never re-renders (the streaming path)', async () => {
    const scene = await mountScene(overflowLog());
    expect(scene.following()).toBe(true);

    await scene.injectDomLine('流式追加，没有经过 React');

    expect(distanceFromBottom(scene.node())).toBeLessThanOrEqual(SLOP);
  });

  it('never offers 回到底部 when the log fits without overflow', async () => {
    const scene = await mountScene({ lines: ['一行'], box: { contentHeight: 120, viewportHeight: 300 } });

    scene.operatorScroll(0);
    expect(scene.following()).toBe(true);
    expect(scene.jumpButton()).toBeNull();
    expect(scene.node().style.marginBottom).toBe('');
  });

  it('does nothing while disabled (a tab that is not the 执行记录)', async () => {
    const scene = await mountScene({ ...overflowLog(), enabled: false });

    expect(scene.node().scrollTop).toBe(0);
    expect(scene.jumpButton()).toBeNull();
  });
});