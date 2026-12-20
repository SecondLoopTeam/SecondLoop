import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import type {
  BrowserPageSnapshot,
  BrowserProviderPort,
  BrowserSessionHandle,
} from '@secondloop/core';
import {
  annotateScreenshotWithSom,
  clampUnit,
  denormalizeViewportPoint,
  ensureSomFont,
  isNormalizedCoordinate,
  isRectVisibleInViewport,
  isValidNormalizedPoint,
  layoutSomLabels,
  normalizeViewportPoint,
  overlapArea,
  resolveSomLabel,
  somLabelMeasurable,
  viewportRectToScreenshotPx,
  type ScreenshotTransform,
} from '../src/browser-som.js';
import { createBrowserMcpGateway } from '../src/browser-mcp-gateway.js';

const viewport = { width: 1280, height: 800 };

function transform(overrides: Partial<ScreenshotTransform> = {}): ScreenshotTransform {
  return {
    scale: 1,
    scroll: { x: 0, y: 0 },
    fullPage: false,
    viewport,
    ...overrides,
  };
}

async function blankJpegBase64(width: number, height: number): Promise<string> {
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);
  return Buffer.from(canvas.toBuffer('image/jpeg', 58)).toString('base64');
}

describe('screenshot coordinate transform', () => {
  it('maps a viewport-relative rect with no scroll at scale 1', () => {
    const box = viewportRectToScreenshotPx(
      { x: 100, y: 50, width: 200, height: 40 },
      transform(),
    );
    expect(box).toEqual({ x: 100, y: 50, width: 200, height: 40 });
  });

  it('applies the capture scale (max edge ≤ 1280, never enlarges)', () => {
    const box = viewportRectToScreenshotPx(
      { x: 100, y: 50, width: 200, height: 40 },
      transform({ scale: 0.5 }),
    );
    expect(box).toEqual({ x: 50, y: 25, width: 100, height: 20 });
  });

  it('adds the scroll offset for a full-page capture', () => {
    const box = viewportRectToScreenshotPx(
      { x: 100, y: 50, width: 200, height: 40 },
      transform({ fullPage: true, scroll: { x: 0, y: 600 }, scale: 0.5 }),
    );
    expect(box).toEqual({ x: 50, y: 325, width: 100, height: 20 });
  });

  it('uses the clip origin in document coordinates', () => {
    const box = viewportRectToScreenshotPx(
      { x: 100, y: 50, width: 200, height: 40 },
      transform({
        scroll: { x: 10, y: 700 },
        clip: { x: 60, y: 720, width: 400, height: 300 },
      }),
    );
    expect(box).toEqual({ x: 50, y: 30, width: 200, height: 40 });
  });

  it('judges viewport visibility from a rect', () => {
    expect(isRectVisibleInViewport({ x: -10, y: -10, width: 20, height: 20 }, viewport)).toBe(true);
    expect(isRectVisibleInViewport({ x: 1280, y: 0, width: 20, height: 20 }, viewport)).toBe(false);
    expect(isRectVisibleInViewport({ x: 0, y: 0, width: 0, height: 20 }, viewport)).toBe(false);
  });
});

describe('normalized viewport coordinates', () => {
  it('round-trips CSS points through 0..1 normalized coordinates', () => {
    const normalized = normalizeViewportPoint({ x: 320, y: 200 }, viewport);
    expect(normalized).toEqual({ nx: 0.25, ny: 0.25 });
    expect(denormalizeViewportPoint(normalized, viewport)).toEqual({ x: 320, y: 200 });
  });

  it('validates and clamps coordinates', () => {
    expect(isValidNormalizedPoint(0, 1)).toBe(true);
    expect(isValidNormalizedPoint(0.5, 0.25)).toBe(true);
    expect(isValidNormalizedPoint(-0.01, 0.5)).toBe(false);
    expect(isValidNormalizedPoint(0.5, 1.01)).toBe(false);
    expect(isValidNormalizedPoint(Number.NaN, 0.5)).toBe(false);
    expect(isNormalizedCoordinate('0.5')).toBe(false);
    expect(clampUnit(-2)).toBe(0);
    expect(clampUnit(2)).toBe(1);
    expect(clampUnit(0.4)).toBe(0.4);
  });
});

describe('SoM label layout', () => {
  it('numbers only visible viewport elements and keeps labels non-overlapping', () => {
    const elements = [
      { ref: 'g1:a-1', rect: { x: 10, y: 10, width: 80, height: 30 } },
      // Adjacent element whose default above-left slot would collide without layout search.
      { ref: 'g1:b-2', rect: { x: 12, y: 10, width: 80, height: 30 } },
      // Off-screen element must not be numbered.
      { ref: 'g1:c-3', rect: { x: 0, y: 900, width: 80, height: 30 }, inViewport: false },
      // Hidden/non-clickable elements are skipped too.
      { ref: 'g1:d-4', rect: { x: 300, y: 300, width: 80, height: 30 }, visible: false },
      { ref: 'g1:e-5', rect: { x: 300, y: 300, width: 80, height: 30 }, clickable: false },
    ];
    const placements = layoutSomLabels(elements, {
      transform: transform(),
      imageWidth: 1280,
      imageHeight: 800,
      measureLabel: (text) => text.length * 7,
    });
    expect(placements.map((placement) => placement.label)).toEqual(['e1', 'e2']);
    expect(placements.map((placement) => placement.ref)).toEqual(['g1:a-1', 'g1:b-2']);
    expect(placements.map((placement) => placement.text)).toEqual(['[e1]', '[e2]']);
    expect(overlapArea(placements[0]!.labelBox, placements[1]!.labelBox)).toBe(0);
    for (const placement of placements) {
      expect(placement.labelBox.x).toBeGreaterThanOrEqual(0);
      expect(placement.labelBox.y).toBeGreaterThanOrEqual(0);
      expect(placement.labelBox.x + placement.labelBox.width).toBeLessThanOrEqual(1280);
      expect(placement.labelBox.y + placement.labelBox.height).toBeLessThanOrEqual(800);
    }
  });

  it('skips a label rather than overlapping when no free slot exists', () => {
    // Same target repeated under different refs: every slot overlaps the first label.
    const rect = { x: 100, y: 100, width: 120, height: 40 };
    const placements = layoutSomLabels(
      [
        { ref: 'g1:a-1', rect },
        { ref: 'g1:b-2', rect },
      ],
      {
        transform: transform(),
        imageWidth: 400,
        imageHeight: 300,
        maxLabels: 1,
        measureLabel: () => 30,
      },
    );
    expect(placements).toHaveLength(1);
    expect(placements[0]?.label).toBe('e1');
  });

  it('deduplicates repeated refs', () => {
    const rect = { x: 20, y: 20, width: 60, height: 24 };
    const placements = layoutSomLabels(
      [
        { ref: 'g1:a-1', rect },
        { ref: 'g1:a-1', rect: { x: 200, y: 200, width: 60, height: 24 } },
      ],
      { transform: transform(), imageWidth: 800, imageHeight: 600, measureLabel: () => 30 },
    );
    expect(placements).toHaveLength(1);
  });

  it('uses the same scale/scroll transform as the screenshot', () => {
    const placements = layoutSomLabels(
      [{ ref: 'g1:a-1', rect: { x: 100, y: 100, width: 40, height: 20 } }],
      {
        transform: transform({ fullPage: true, scroll: { x: 0, y: 300 }, scale: 0.5 }),
        imageWidth: 640,
        imageHeight: 800,
        measureLabel: () => 30,
      },
    );
    expect(placements[0]?.elementBox).toEqual({ x: 50, y: 200, width: 20, height: 10 });
  });
});

describe('canvas SoM rasteriser smoke test', () => {
  it('draws labels onto the JPEG and preserves image dimensions', async () => {
    const shot = await blankJpegBase64(320, 200);
    const result = await annotateScreenshotWithSom(
      shot,
      [
        { ref: 'g1:a-1', rect: { x: 30, y: 30, width: 80, height: 30 } },
        { ref: 'g1:b-2', rect: { x: 180, y: 100, width: 60, height: 24 } },
      ],
      { transform: transform({ viewport: { width: 320, height: 200 } }) },
    );
    expect(result.labels.map((placement) => ({ label: placement.label, ref: placement.ref }))).toEqual([
      { label: 'e1', ref: 'g1:a-1' },
      { label: 'e2', ref: 'g1:b-2' },
    ]);
    expect(result.base64).not.toBe(shot);
    const decoded = await loadImage(Buffer.from(result.base64, 'base64'));
    expect(decoded.width).toBe(320);
    expect(decoded.height).toBe(200);
  });
});


describe('SoM label → ref mapping (P2-2)', () => {
  it('resolves an [eN] label through the persisted map and ignores real/unknown refs', () => {
    const labels = new Map([
      ['e1', 'gabc:foo-1'],
      ['e2', 'gabc:foo-2'],
    ]);
    expect(resolveSomLabel(labels, 'e1')).toBe('gabc:foo-1');
    expect(resolveSomLabel(labels, 'e2')).toBe('gabc:foo-2');
    // A real generation ref is NOT a label, an unknown label resolves to nothing, and an
    // absent map (before any annotate) never pretends to resolve.
    expect(resolveSomLabel(labels, 'gabc:foo-1')).toBeUndefined();
    expect(resolveSomLabel(labels, 'e9')).toBeUndefined();
    expect(resolveSomLabel(undefined, 'e1')).toBeUndefined();
  });
});

describe('viewport capture scroll origin (P1-2)', () => {
  it('does not add the scroll offset to a scrolled scale-only viewport capture (no clip)', () => {
    // A viewport capture on a scrolled page: the transform carries the scroll but NO clip, so
    // the origin is the scroll position and the box maps by rect*scale only. The old code
    // pinned a `{0,0}` clip and shifted every box by scroll*scale.
    const box = viewportRectToScreenshotPx(
      { x: 100, y: 50, width: 200, height: 40 },
      { scale: 0.5, scroll: { x: 0, y: 600 }, fullPage: false, viewport },
    );
    expect(box).toEqual({ x: 50, y: 25, width: 100, height: 20 });
  });
});

describe('SoM font availability (P1-6b)', () => {
  it('measures a chip label with a positive advance so it never renders blank', () => {
    const family = ensureSomFont();
    expect(family.length).toBeGreaterThan(0);
    expect(somLabelMeasurable(family)).toBe(true);
  });
});

interface GatewayCalls {
  screenshotOptions: Array<Record<string, unknown>>;
  clickAt: Array<{ sessionId: string; x: number; y: number }>;
  describePoint: Array<{ sessionId: string; x: number; y: number }>;
}

function gatewayProvider(calls: GatewayCalls, pointSummary = '画布按钮'): BrowserProviderPort {
  const handle: BrowserSessionHandle = {
    sessionId: 'sess-som',
    providerKind: 'selfhost_playwright',
    workspaceId: 'ws-1',
    ownerActorId: 'actor-1',
    mode: 'automation',
    status: 'active',
    allowedDomains: [],
    viewport: { width: 1280, height: 800 },
    providerSessionRef: 'container-1',
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  const snapshot: BrowserPageSnapshot = {
    url: 'https://example.com/',
    title: 'T',
    accessibilityTree: '',
    elements: [],
  };
  const provider = {
    async createSession() {
      return handle;
    },
    async getSession() {
      return handle;
    },
    async releaseSession() {},
    async setSessionStatus() {},
    async exportState() {
      return {
        schemaVersion: 1 as const,
        storageState: { cookies: [], origins: [] },
        sessionStorageByOrigin: {},
        capturedAt: new Date().toISOString(),
      };
    },
    async issueLiveViewTicket() {
      return {
        ticket: 't',
        sessionId: handle.sessionId,
        embedUrl: '/x',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        interactive: true,
      };
    },
    async goto() {
      return { url: snapshot.url, title: snapshot.title };
    },
    async snapshot() {
      return snapshot;
    },
    async click() {
      return { url: snapshot.url, title: snapshot.title };
    },
    async fill() {
      return { url: snapshot.url, title: snapshot.title };
    },
    async extract() {
      return { content: '', truncated: false, url: snapshot.url };
    },
    async currentUrl() {
      return snapshot.url;
    },
    async screenshot(_sessionId: string, options?: Record<string, unknown>) {
      calls.screenshotOptions.push(options ?? {});
      return {
        metadata: {
          url: snapshot.url,
          title: snapshot.title,
          viewport: { width: 1280, height: 800 },
          scroll: { x: 0, y: 0 },
          fullPage: false,
          mimeType: 'image/jpeg',
        },
        base64: 'SHOT',
      };
    },
    async clickAt(sessionId: string, x: number, y: number) {
      calls.clickAt.push({ sessionId, x, y });
      return { url: snapshot.url, title: snapshot.title };
    },
    async describePoint(sessionId: string, x: number, y: number) {
      calls.describePoint.push({ sessionId, x, y });
      return { summary: pointSummary, text: pointSummary, tag: 'div' };
    },
  };
  return provider as unknown as BrowserProviderPort;
}

function gatewayCall(
  gateway: ReturnType<typeof createBrowserMcpGateway>,
  token: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<Response> {
  return gateway.handleHttpRequest(
    new Request('http://gateway.local/mcp', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    }),
  );
}

function gatewayToken(
  gateway: ReturnType<typeof createBrowserMcpGateway>,
  supportsVision?: 'true' | 'false' | 'unknown',
): string {
  return gateway.issueToken({
    actorId: 'actor-1',
    workspaceId: 'ws-1',
    runId: 'run-1',
    nodeId: 'node-1',
    attempt: 1,
    allowedDomains: [],
    ...(supportsVision === undefined ? {} : { supportsVision }),
  }).token;
}

describe('vision gating & controlled coordinate click (gateway)', () => {
  it('hides browser_click_at, skips SoM and rejects coordinate click for supportsVision=false', async () => {
    const calls: GatewayCalls = { screenshotOptions: [], clickAt: [], describePoint: [] };
    const gateway = createBrowserMcpGateway({
      provider: gatewayProvider(calls),
      signingSecret: 'secret',
      supportsVision: 'false',
    });
    const token = gatewayToken(gateway);
    const listed = await gateway.handleHttpRequest(
      new Request('http://gateway.local/mcp', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      }),
    );
    const body = (await listed.json()) as { result: { tools: Array<{ name: string }> } };
    expect(body.result.tools.some((tool) => tool.name === 'browser_click_at')).toBe(false);
    expect(body.result.tools.some((tool) => tool.name === 'browser_screenshot')).toBe(true);

    const rejected = await gatewayCall(gateway, token, 'browser_click_at', { x: 0.5, y: 0.5 });
    const rejectedBody = (await rejected.json()) as {
      result: { isError: boolean; content: Array<{ text: string }> };
    };
    expect(rejectedBody.result.isError).toBe(true);
    expect(rejectedBody.result.content.map((b) => b.text).join(' ')).toContain('browser_click');

    const shot = await gatewayCall(gateway, token, 'browser_screenshot', { annotate: true });
    const shotBody = (await shot.json()) as { result: { content: Array<{ text: string }> } };
    expect(shotBody.result.content[0]?.text).toContain('annotationSkipped');
    expect(calls.screenshotOptions[0]?.['annotate']).toBeUndefined();
    expect(calls.clickAt).toHaveLength(0);
  });

  it('allows annotate and coordinate clicks when vision is true, without leaking coordinates', async () => {
    const calls: GatewayCalls = { screenshotOptions: [], clickAt: [], describePoint: [] };
    const gateway = createBrowserMcpGateway({
      provider: gatewayProvider(calls, '画布热区'),
      signingSecret: 'secret',
    });
    const token = gatewayToken(gateway, 'true');
    const shot = await gatewayCall(gateway, token, 'browser_screenshot', { annotate: true });
    expect((await shot.json()) as unknown).toBeTruthy();
    expect(calls.screenshotOptions[0]?.['annotate']).toBe(true);

    const click = await gatewayCall(gateway, token, 'browser_click_at', { x: 0.25, y: 0.75 });
    const clickBody = (await click.json()) as {
      result: { isError?: boolean; content: Array<{ text: string }> };
    };
    const text = clickBody.result.content.map((block) => block.text).join(' ');
    expect(clickBody.result.isError ?? false).toBe(false);
    expect(text).not.toContain('0.25');
    expect(text).not.toContain('0.75');
    expect(calls.describePoint[0]).toEqual({ sessionId: 'sess-som', x: 0.25, y: 0.75 });
    expect(calls.clickAt[0]).toEqual({ sessionId: 'sess-som', x: 0.25, y: 0.75 });
  });

  it('feeds describePoint into the same sensitive-action checkpoint for coordinate clicks', async () => {
    const calls: GatewayCalls = { screenshotOptions: [], clickAt: [], describePoint: [] };
    const checkpoints: Array<{
      checkpointKind: string;
      action?: string;
      browserSessionId?: string;
      checkpointId?: string;
    }> = [];
    const gateway = createBrowserMcpGateway({
      provider: gatewayProvider(calls, '立即支付'),
      signingSecret: 'secret',
      onCheckpointWaiting: async (checkpoint) => {
        checkpoints.push(
          checkpoint as unknown as {
            checkpointKind: string;
            action?: string;
            browserSessionId?: string;
            checkpointId?: string;
          },
        );
      },
    });
    const token = gatewayToken(gateway, 'true');
    const pending = gatewayCall(gateway, token, 'browser_click_at', { x: 0.5, y: 0.5 });
    const deadline = Date.now() + 2_000;
    while (checkpoints.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const checkpoint = checkpoints.find((c) => c.checkpointKind === 'sensitive_action');
    expect(checkpoint).toBeTruthy();
    expect(checkpoint?.action).toContain('支付');
    expect(
      gateway.resolveInterruption(
        checkpoint?.browserSessionId ?? '',
        checkpoint?.checkpointId,
        'cancel',
      ),
    ).toBe(true);
    const response = await pending;
    const body = (await response.json()) as {
      result: { isError?: boolean; content: Array<{ text: string }> };
    };
    expect(calls.clickAt).toHaveLength(0);
    expect(body.result.isError ?? false).toBe(false);
  });

  it('rejects out-of-range coordinates before any click', async () => {
    const calls: GatewayCalls = { screenshotOptions: [], clickAt: [], describePoint: [] };
    const gateway = createBrowserMcpGateway({
      provider: gatewayProvider(calls),
      signingSecret: 'secret',
    });
    const token = gatewayToken(gateway, 'true');
    const response = await gatewayCall(gateway, token, 'browser_click_at', { x: 1.2, y: -0.1 });
    const body = (await response.json()) as { result: { isError?: boolean } };
    expect(body.result.isError).toBe(true);
    expect(calls.clickAt).toHaveLength(0);
  });
});
