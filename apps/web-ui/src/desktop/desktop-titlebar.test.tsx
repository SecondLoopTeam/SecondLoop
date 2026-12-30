// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { Window } from 'happy-dom';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BlackboardSnapshot, DesktopBridgeApi } from '@secondloop/core';
import { TopBar, type TopBarProps } from '../shell/TopBar.js';
import { SettingsCenter, type SettingsCenterProps } from '../shell/SettingsCenter.js';
import { SharedSettingsRail, type SharedSettingsRailProps } from '../shell/SharedSettingsRail.js';
import {
  syncDesktopPlatformRootAttributes,
  subscribeDesktopFullscreenState,
} from './bridge.js';

function read(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), 'utf8');
}

function parseHtml(html: string): HTMLElement {
  const container = document.createElement('div');
  container.innerHTML = html;
  return container;
}

function createElement(tag: string, className = '', parent: Element = document.body): HTMLElement {
  const element = document.createElement(tag);
  element.className = className;
  parent.appendChild(element);
  return element;
}

function installMacStyles(): void {
  const css = read('../styles.css');
  const start = css.indexOf("html[data-desktop-platform='darwin'] {");
  expect(start).toBeGreaterThan(-1);
  const style = document.createElement('style');
  style.textContent = css.slice(start);
  document.head.appendChild(style);
  document.documentElement.dataset.desktopPlatform = 'darwin';
}

function appRegion(element: Element): string {
  return getComputedStyle(element).getPropertyValue('app-region').trim();
}

afterEach(() => {
  document.head.innerHTML = '';
  document.body.innerHTML = '';
  delete document.documentElement.dataset.desktopPlatform;
  delete document.documentElement.dataset.desktopFullscreen;
});

const noop = (): void => undefined;

function topBarProps(over: Partial<TopBarProps> = {}): TopBarProps {
  return {
    workflowName: 'P1 验收工作台',
    runLabel: '第 2 次',
    runTone: 'idle',
    warnings: 0,
    errors: 0,
    pendingApprovals: 0,
    pendingLogins: 0,
    deliverableCount: 0,
    canRun: true,
    isRunning: false,
    isDark: false,
    onOpenWorkflowMenu: noop,
    onOpenRunMenu: noop,
    onRun: noop,
    onStop: noop,
    onFocusApprovals: noop,
    onTidy: noop,
    onUndo: noop,
    onRedo: noop,
    canUndo: false,
    canRedo: false,
    onOpenDeliverables: noop,
    onToggleTheme: noop,
    onOpenSettings: noop,
    ...over,
  };
}

function settingsProps(over: Partial<SettingsCenterProps> = {}): SettingsCenterProps {
  return {
    section: 'env',
    onSectionChange: noop,
    onClose: noop,
    theme: 'system',
    onThemeChange: noop,
    browserProfiles: [],
    onReloadBrowserProfiles: noop,
    ...over,
  };
}

function railProps(over: Partial<SharedSettingsRailProps> = {}): SharedSettingsRailProps {
  return {
    blackboard: { params: [], assets: [], entries: {}, secretRefs: {} } as unknown as BlackboardSnapshot,
    onChange: noop,
    count: 0,
    expanded: false,
    onToggle: noop,
    onUploadAssets: noop,
    onRevealSecret: async () => '',
    onSaveSecret: async () => undefined,
    ...over,
  };
}

describe('desktop platform root attributes', () => {
  it('marks the document synchronously only for a macOS desktop bridge', () => {
    const root = document.createElement('html');
    syncDesktopPlatformRootAttributes(root, {
      platform: 'darwin',
    } as unknown as DesktopBridgeApi);
    expect(root.dataset.desktopPlatform).toBe('darwin');

    const windowsRoot = document.createElement('html');
    syncDesktopPlatformRootAttributes(windowsRoot, {
      platform: 'win32',
    } as unknown as DesktopBridgeApi);
    expect(windowsRoot.dataset.desktopPlatform).toBeUndefined();

    const webRoot = document.createElement('html');
    syncDesktopPlatformRootAttributes(webRoot, null);
    expect(webRoot.dataset.desktopPlatform).toBeUndefined();
  });

  it('toggles the fullscreen root flag from the macOS shell event and cleans up', () => {
    const root = document.createElement('html');
    const listeners: Array<(fullscreen: boolean) => void> = [];
    const unsubscribe = vi.fn();
    const bridge = {
      platform: 'darwin',
      onFullscreenChange: (next: (fullscreen: boolean) => void) => {
        listeners.push(next);
        return unsubscribe;
      },
    } as unknown as DesktopBridgeApi;

    const cleanup = subscribeDesktopFullscreenState(root, bridge);
    expect(listeners.length).toBe(1);
    listeners[0]?.(true);
    expect(root.dataset.desktopFullscreen).toBe('true');
    listeners[0]?.(false);
    expect(root.dataset.desktopFullscreen).toBeUndefined();
    cleanup();
    expect(unsubscribe).toHaveBeenCalledTimes(1);

    const webRoot = document.createElement('html');
    const webCleanup = subscribeDesktopFullscreenState(webRoot, null);
    expect(typeof webCleanup).toBe('function');
  });
});

describe('macOS inset title bar layout hooks', () => {
  it('marks the rendered TopBar header as drag while its scrolling action cluster is no-drag', () => {
    const container = parseHtml(renderToStaticMarkup(<TopBar {...topBarProps()} />));
    const header = container.querySelector('header');
    expect(header).not.toBeNull();
    expect(header?.classList.contains('sl-topbar')).toBe(true);
    expect(header?.classList.contains('sl-app-drag')).toBe(true);

    const actionCluster = header?.querySelector('.overflow-x-auto');
    expect(actionCluster).not.toBeNull();
    expect(actionCluster?.classList.contains('sl-app-no-drag')).toBe(true);
  });

  it('exposes semantic narrow-window brand and desktop label hooks with accessible fallbacks', () => {
    const container = parseHtml(
      renderToStaticMarkup(<TopBar {...topBarProps({ showDesktopButton: true })} />),
    );
    const brandIcon = container.querySelector('[aria-label="SecondLoop"]');
    expect(brandIcon).not.toBeNull();
    expect(brandIcon?.getAttribute('title')).toBe('SecondLoop');
    expect(brandIcon?.getAttribute('role')).toBe('img');
    expect(container.querySelector('.sl-topbar-brand-text')?.textContent?.trim()).toBe('SecondLoop');

    const desktopButton = container.querySelector('button[data-topbar-desktop="true"]');
    expect(desktopButton).not.toBeNull();
    expect(desktopButton?.getAttribute('aria-label')).toBe('打开桌面端管理');
    expect(desktopButton?.getAttribute('title')).toBe('桌面端管理');
    expect(desktopButton?.querySelector('.bg-success')).not.toBeNull();
    expect(desktopButton?.querySelector('.sl-topbar-desktop-text')?.textContent?.trim()).toBe(
      '桌面端',
    );
    expect(container.textContent).toContain('P1 验收工作台');
  });

  it('collapses only the narrow non-fullscreen macOS brand and desktop labels', () => {
    const css = read('../styles.css');
    const start = css.indexOf("html[data-desktop-platform='darwin'] {");
    expect(start).toBeGreaterThan(-1);
    const macCss = css.slice(start);
    const labelDisplay = (
      width: number,
      platform: string | null,
      fullscreen = false,
    ): { brand: string; desktop: string } => {
      const win = new Window({ width, height: 680 });
      const doc = win.document;
      if (platform !== null) doc.documentElement.dataset.desktopPlatform = platform;
      if (fullscreen) doc.documentElement.dataset.desktopFullscreen = 'true';
      const baseStyle = doc.createElement('style');
      baseStyle.textContent =
        '.sl-topbar-brand-text, .sl-topbar-desktop-text { display: inline; }';
      doc.head.appendChild(baseStyle);
      const style = doc.createElement('style');
      style.textContent = macCss;
      doc.head.appendChild(style);
      const brand = doc.createElement('span');
      brand.className = 'sl-topbar-brand-text';
      doc.body.appendChild(brand);
      const desktop = doc.createElement('span');
      desktop.className = 'sl-topbar-desktop-text';
      doc.body.appendChild(desktop);
      const result = {
        brand: win.getComputedStyle(brand).display,
        desktop: win.getComputedStyle(desktop).display,
      };
      win.close();
      return result;
    };

    expect(labelDisplay(1024, 'darwin')).toEqual({ brand: 'none', desktop: 'none' });
    expect(labelDisplay(1180, 'darwin')).toEqual({ brand: 'none', desktop: 'none' });
    expect(labelDisplay(1181, 'darwin')).toEqual({ brand: 'inline', desktop: 'inline' });
    expect(labelDisplay(1280, 'darwin')).toEqual({ brand: 'inline', desktop: 'inline' });
    expect(labelDisplay(1440, 'darwin')).toEqual({ brand: 'inline', desktop: 'inline' });
    expect(labelDisplay(1024, 'darwin', true)).toEqual({ brand: 'inline', desktop: 'inline' });
    expect(labelDisplay(1024, 'win32')).toEqual({ brand: 'inline', desktop: 'inline' });
    expect(labelDisplay(1024, null)).toEqual({ brand: 'inline', desktop: 'inline' });
  });

  it('marks the rendered SettingsCenter header as drag and its back button as no-drag', () => {
    const container = parseHtml(
      renderToStaticMarkup(<SettingsCenter {...settingsProps()} />),
    );
    const header = container.querySelector('header');
    expect(header).not.toBeNull();
    expect(header?.classList.contains('sl-settings-header')).toBe(true);
    expect(header?.classList.contains('sl-app-drag')).toBe(true);

    const backButton = header?.querySelector('button');
    expect(backButton).not.toBeNull();
    expect(backButton?.classList.contains('sl-app-no-drag')).toBe(true);
  });

  it('keeps drag surfaces draggable while fixed non-modal panels and their content are no-drag', () => {
    installMacStyles();

    const topbar = createElement(
      'header',
      'sl-topbar sl-app-drag fixed z-40 flex h-12 items-center',
    );
    expect(appRegion(topbar)).toBe('drag');

    const settingsHeader = createElement(
      'header',
      'sl-settings-header sl-app-drag fixed flex h-12 items-center',
    );
    expect(appRegion(settingsHeader)).toBe('drag');

    const dragStrip = createElement('div', 'sl-titlebar-drag-strip fixed');
    expect(appRegion(dragStrip)).toBe('drag');

    const fixedPanel = createElement(
      'div',
      'fixed z-50 w-[300px] rounded-lg border border-border bg-surface-raised floating-shadow',
    );
    fixedPanel.setAttribute('role', 'dialog');
    const panelTitle = createElement('h2', 'px-2 py-1', fixedPanel);
    const panelPadding = createElement('div', 'h-4', fixedPanel);
    expect(appRegion(fixedPanel)).toBe('no-drag');
    expect(appRegion(panelTitle)).toBe('no-drag');
    expect(appRegion(panelPadding)).toBe('no-drag');

    const onboardingRoot = createElement('div', 'sl-onboarding-root fixed inset-0');
    expect(appRegion(onboardingRoot)).not.toBe('no-drag');
    const onboardingStrip = createElement('div', 'sl-titlebar-drag-strip', onboardingRoot);
    expect(appRegion(onboardingStrip)).toBe('drag');
  });

  it('keeps the SettingsCenter drag header draggable inside its fixed overlay wrapper', () => {
    installMacStyles();
    const wrapper = createElement('div', 'fixed inset-0 z-50 flex flex-col');
    expect(appRegion(wrapper)).toBe('no-drag');
    const header = createElement('header', 'sl-settings-header sl-app-drag', wrapper);
    const backButton = createElement('button', 'sl-app-no-drag', header);
    expect(appRegion(header)).toBe('drag');
    expect(appRegion(backButton)).toBe('no-drag');
  });

  it('disables title-bar dragging while a modal or expanded live-watch overlay is present', () => {
    installMacStyles();
    const topbar = createElement('header', 'sl-topbar sl-app-drag');
    expect(appRegion(topbar)).toBe('drag');

    const modal = createElement('div', 'fixed inset-0');
    const card = createElement('div', '', modal);
    card.setAttribute('aria-modal', 'true');
    expect(appRegion(topbar)).toBe('no-drag');
    modal.remove();
    expect(appRegion(topbar)).toBe('drag');

    const liveWatch = createElement('div');
    liveWatch.dataset.liveWatch = 'true';
    liveWatch.dataset.liveWatchExpanded = 'true';
    expect(appRegion(topbar)).toBe('no-drag');
  });

  it('leaves fixed layers and drag strips untouched outside the macOS desktop root', () => {
    const css = read('../styles.css');
    const start = css.indexOf("html[data-desktop-platform='darwin'] {");
    expect(start).toBeGreaterThan(-1);
    const style = document.createElement('style');
    style.textContent = css.slice(start);
    document.head.appendChild(style);

    const fixedPanel = createElement('div', 'fixed z-50');
    const title = createElement('h2', '', fixedPanel);
    const topbar = createElement('header', 'sl-topbar sl-app-drag');
    const strip = createElement('div', 'sl-titlebar-drag-strip fixed');
    expect(appRegion(fixedPanel)).not.toBe('no-drag');
    expect(appRegion(title)).not.toBe('no-drag');
    expect(appRegion(topbar)).not.toBe('drag');
    expect(appRegion(strip)).not.toBe('drag');
  });

  it('never renders the shared settings rail trigger or expanded rail as a drag region', () => {
    installMacStyles();
    const trigger = parseHtml(
      renderToStaticMarkup(<SharedSettingsRail {...railProps()} />),
    ).firstElementChild;
    expect(trigger).not.toBeNull();
    expect(trigger?.classList.contains('sl-app-drag')).toBe(false);
    expect(trigger?.hasAttribute('data-desktop-titlebar-drag-region')).toBe(false);
    document.body.appendChild(trigger as Element);
    expect(appRegion(trigger as Element)).not.toBe('drag');

    const expanded = parseHtml(
      renderToStaticMarkup(<SharedSettingsRail {...railProps({ expanded: true })} />),
    ).firstElementChild;
    expect(expanded).not.toBeNull();
    expect(expanded?.classList.contains('sl-app-drag')).toBe(false);
    expect(expanded?.querySelector('.sl-app-drag')).toBeNull();
    expect(expanded?.hasAttribute('data-desktop-titlebar-drag-region')).toBe(false);
  });

  it('keeps overlay, drawer and menu surfaces explicitly no-drag', () => {
    for (const file of [
      '../shell/SideFormDrawer.tsx',
      '../shell/ReviewModalShell.tsx',
      '../shell/CommandPalette.tsx',
      '../shell/BrowserLoginDrawer.tsx',
      '../shell/LiveWatchOverlay.tsx',
      '../shell/ShellMenus.tsx',
    ]) {
      expect(read(file), file).toMatch(/\bsl-app-no-drag\b/u);
    }
  });

  it('wraps every pre-workbench early return with a safe top area and drag strip', () => {
    const app = read('../App.tsx');
    const mains = Array.from(app.matchAll(/<main\b([^>]*)>([\s\S]*?)<\/main>/gu));
    const earlyReturns = mains.filter(([, attrs = '', body = '']) => {
      const combined = `${attrs}\n${body}`;
      return (
        combined.includes('data-bootstrap-recovery="true"') ||
        combined.includes('data-bootstrap-progress="true"') ||
        combined.includes('正在读取画布…') ||
        combined.includes('该工作流不存在或已被删除') ||
        combined.includes('还没有任何工作流') ||
        combined.includes('画布打不开')
      );
    });
    expect(earlyReturns).toHaveLength(6);
    for (const [, attrs = '', body = ''] of earlyReturns) {
      expect(attrs).toMatch(/\bsl-titlebar-safe-top\b/u);
      const stripTag = Array.from(body.matchAll(/<div\b([^>]*)>/gu))
        .map((match) => match[1] ?? '')
        .find((tagAttrs) => tagAttrs.includes('data-desktop-titlebar-drag-region="true"'));
      expect(stripTag).toBeDefined();
      expect(stripTag).toMatch(/\bclassName="[^"]*\bsl-titlebar-drag-strip\b/u);
    }
  });

  it('exposes a synchronous platform and fullscreen events from the desktop shell', () => {
    const preload = read('../../../desktop/src/preload.cjs');
    expect(preload).toContain("Object.defineProperty(api, 'platform'");
    expect(preload).toContain('value: process.platform');
    expect(preload).toContain('onFullscreenChange');
    const main = read('../../../desktop/src/main.ts');
    expect(main).toContain('enter-full-screen');
    expect(main).toContain('leave-full-screen');
    expect(main).toContain('trafficLightPosition');
  });
});
