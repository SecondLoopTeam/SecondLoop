import { Menu, Tray, nativeImage } from 'electron';

/**
 * Built-in 16×16 monochrome PNG (black + alpha) used as the tray/menu-bar template icon.
 * Having it embedded means no external icon asset can go missing and headless/unsupported
 * environments simply degrade to no tray instead of crashing.
 */
export const TRAY_ICON_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAN0lEQVR4nGNgoCH4j4Yp0kySIbg0E2UIIc14DSGkiKAhxDhzJBlAViBiU0STtEAUoEgzLkNoAwC871+hUscm4gAAAABJRU5ErkJggg==';

export interface DesktopTrayHandlers {
  showMainWindow(): void;
  openDataDir(): void | Promise<unknown>;
  quit(): void;
}

export interface CreateDesktopTrayOptions {
  handlers: DesktopTrayHandlers;
  tooltip?: string;
  iconDataUrl?: string;
  platform?: NodeJS.Platform;
  logger?: (message: string) => void;
}

export interface DesktopTrayController {
  readonly tray: Tray | null;
  destroy(): void;
}

export interface TrayMenuItemTemplate {
  label: string;
  click: () => void;
}

/** Pure menu item template (kept separate so labels/actions stay easy to inspect). */
export function buildTrayMenuTemplate(
  handlers: DesktopTrayHandlers,
): TrayMenuItemTemplate[] {
  return [
    { label: '显示主窗口', click: () => handlers.showMainWindow() },
    { label: '打开数据目录', click: () => void handlers.openDataDir() },
    { label: '安全退出', click: () => handlers.quit() },
  ];
}

function noopController(): DesktopTrayController {
  return { tray: null, destroy: () => undefined };
}

/**
 * Create the system tray / menu-bar icon. Never throws: if there is no graphical session,
 * no tray support, or the icon cannot be created, returns an inert controller.
 */
export function createDesktopTray(
  options: CreateDesktopTrayOptions,
): DesktopTrayController {
  const platform = options.platform ?? process.platform;
  const log = (message: string): void => {
    try {
      options.logger?.(message);
    } catch {
      // ignore logger failures
    }
  };
  // Avoid trying to create a tray in a headless Linux session.
  if (
    platform === 'linux' &&
    process.env['DISPLAY'] === undefined &&
    process.env['WAYLAND_DISPLAY'] === undefined
  ) {
    log('tray skipped: headless Linux session');
    return noopController();
  }

  let tray: Tray | undefined;
  try {
    const icon = nativeImage.createFromDataURL(options.iconDataUrl ?? TRAY_ICON_DATA_URL);
    if (icon.isEmpty()) {
      log('tray skipped: built-in icon failed to decode');
      return noopController();
    }
    if (platform === 'darwin') icon.setTemplateImage(true);
    tray = new Tray(icon);
    tray.setToolTip(options.tooltip ?? 'SecondLoop');
    const template = buildTrayMenuTemplate(options.handlers);
    tray.setContextMenu(
      Menu.buildFromTemplate(
        template.map((item) => ({
          label: item.label,
          click: item.click,
        })),
      ),
    );
    tray.on('double-click', () => options.handlers.showMainWindow());
    if (platform === 'win32') {
      tray.on('click', () => options.handlers.showMainWindow());
    }
    const created = tray;
    return {
      tray: created,
      destroy: () => {
        try {
          if (!created.isDestroyed()) created.destroy();
        } catch (error: unknown) {
          log(`tray destroy failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      },
    };
  } catch (error: unknown) {
    log(`tray unavailable: ${error instanceof Error ? error.message : String(error)}`);
    if (tray !== undefined) {
      try {
        tray.destroy();
      } catch {
        // ignore
      }
    }
    return noopController();
  }
}
