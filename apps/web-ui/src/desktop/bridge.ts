import type {
  DesktopBridgeApi,
  EnvironmentVariableMeta,
  MigrationChannelScope,
  MigrationChannelStatus,
  MigrationClipboardSecretImportRequest,
  MigrationClipboardSecretImportResult,
  MigrationDeepLinkPayload,
  MigrationEvent,
  MigrationStartResult,
} from '@secondloop/core';
import { ApiRequestError } from '@secondloop/ui-canvas';
import {
  createEnvironmentVariable,
  getEnvironmentVariable,
  requestFailureCode,
  updateEnvironmentVariable,
} from '../api.js';

declare global {
  interface Window {
    /** Electron preload bridge, present only inside the packaged desktop shell. */
    secondloopDesktop?: DesktopBridgeApi;
  }
}

/**
 * The desktop shell's preload bridge, or `null` in a normal browser / test runtime.
 *
 * Read dynamically on every call rather than captured at module load: the desktop shell
 * attaches it before the renderer boots, while tests install a stub on `window` per case.
 */
export function getDesktopBridge(): DesktopBridgeApi | null {
  if (typeof window === 'undefined') return null;
  const bridge = window.secondloopDesktop;
  return bridge === undefined || bridge === null ? null : bridge;
}

/** True only when the preload bridge is present (desktop shell, not plain browser dev). */
export function isDesktopRuntime(): boolean {
  return getDesktopBridge() !== null;
}

/**
 * Marks the document root before first paint so macOS-only title-bar spacing, drag regions and
 * fullscreen compaction apply without a layout flash. No-op in ordinary web and Windows.
 */
export function syncDesktopPlatformRootAttributes(
  root: HTMLElement,
  bridge: DesktopBridgeApi | null = getDesktopBridge(),
): void {
  if (bridge?.platform === 'darwin') {
    root.dataset.desktopPlatform = 'darwin';
  } else {
    delete root.dataset.desktopPlatform;
  }
}

/**
 * Mirrors the macOS main window's fullscreen state onto the root element so the title-bar left
 * inset can be reclaimed in fullscreen and restored on exit.
 */
export function subscribeDesktopFullscreenState(
  root: HTMLElement,
  bridge: DesktopBridgeApi | null = getDesktopBridge(),
): () => void {
  if (bridge?.platform !== 'darwin' || typeof bridge.onFullscreenChange !== 'function') {
    return () => undefined;
  }
  return bridge.onFullscreenChange((fullscreen) => {
    if (fullscreen) root.dataset.desktopFullscreen = 'true';
    else delete root.dataset.desktopFullscreen;
  });
}

export type { DesktopBridgeApi };

// ---------------------------------------------------------------------------
// Migration channel bridge (Issue #206)
// ---------------------------------------------------------------------------

/**
 * True only when the preload bridge exposes the local migration-channel surface.
 * Plain browser dev and tests with an older preload stub get `false`, so the workflow
 * menu hides the entry and the shell never calls a missing method.
 */
export function hasDesktopMigrationCapability(
  bridge: DesktopBridgeApi | null = getDesktopBridge(),
): boolean {
  return (
    bridge !== null &&
    typeof bridge.getMigrationStatus === 'function' &&
    typeof bridge.startMigrationChannel === 'function' &&
    typeof bridge.stopMigrationChannel === 'function' &&
    typeof bridge.onMigrationEvent === 'function'
  );
}

/** Read the in-memory channel status; `null` when the desktop bridge is unavailable. */
export async function getMigrationChannelStatus(
  bridge: DesktopBridgeApi | null = getDesktopBridge(),
): Promise<MigrationChannelStatus | null> {
  if (bridge === null || typeof bridge.getMigrationStatus !== 'function') return null;
  return await bridge.getMigrationStatus();
}

/** Start (or restart) the local migration channel; `null` when unavailable. */
export async function startMigrationChannel(
  scope?: MigrationChannelScope,
  bridge: DesktopBridgeApi | null = getDesktopBridge(),
): Promise<MigrationStartResult | null> {
  if (bridge === null || typeof bridge.startMigrationChannel !== 'function') return null;
  return scope === undefined
    ? await bridge.startMigrationChannel()
    : await bridge.startMigrationChannel(scope);
}

/** Stop the channel and revoke its token; `null` when unavailable. */
export async function stopMigrationChannel(
  bridge: DesktopBridgeApi | null = getDesktopBridge(),
): Promise<MigrationChannelStatus | null> {
  if (bridge === null || typeof bridge.stopMigrationChannel !== 'function') return null;
  return await bridge.stopMigrationChannel();
}

/** Reset the soft trial circuit breaker; `null` when unavailable. */
export async function resetMigrationTrialCircuit(
  bridge: DesktopBridgeApi | null = getDesktopBridge(),
): Promise<MigrationChannelStatus | null> {
  if (bridge === null || typeof bridge.resetMigrationTrialCircuit !== 'function') return null;
  return await bridge.resetMigrationTrialCircuit();
}

/** Read the clipboard once and blind-import it as a secret; `null` when unavailable. */
export async function importMigrationSecretFromClipboard(
  request: MigrationClipboardSecretImportRequest,
  bridge: DesktopBridgeApi | null = getDesktopBridge(),
): Promise<MigrationClipboardSecretImportResult | null> {
  if (bridge === null || typeof bridge.importMigrationSecretFromClipboard !== 'function') {
    return null;
  }
  return await bridge.importMigrationSecretFromClipboard(request);
}

/** Subscribe to live migration events; no-op unsubscribe when no bridge is present. */
export function subscribeMigrationEvents(
  listener: (event: MigrationEvent) => void,
  bridge: DesktopBridgeApi | null = getDesktopBridge(),
): () => void {
  if (bridge === null || typeof bridge.onMigrationEvent !== 'function') {
    return () => undefined;
  }
  try {
    const unsubscribe = bridge.onMigrationEvent(listener);
    return typeof unsubscribe === 'function' ? unsubscribe : () => undefined;
  } catch {
    return () => undefined;
  }
}

/** Subscribe to notification deep links; no-op unsubscribe when no bridge is present. */
export function subscribeNotificationDeepLinks(
  listener: (payload: MigrationDeepLinkPayload) => void,
  bridge: DesktopBridgeApi | null = getDesktopBridge(),
): () => void {
  if (bridge === null || typeof bridge.onNotificationDeepLink !== 'function') {
    return () => undefined;
  }
  try {
    const unsubscribe = bridge.onNotificationDeepLink(listener);
    return typeof unsubscribe === 'function' ? unsubscribe : () => undefined;
  } catch {
    return () => undefined;
  }
}

/** One pending/ready secret row rendered by the migration drawer. */
export interface MigrationSecretRow {
  key: string;
  description?: string;
  version?: number;
  graphId?: string;
  status?: 'pending' | 'ready';
}

/** Request to fill one existing pending secret through the operator environment API. */
export interface MigrationSecretSubmitInput {
  targetKey: string;
  value: string;
  expectedVersion?: number;
  description?: string;
  graphId?: string;
  /** Set only after the operator confirmed replacing an already-ready secret. */
  allowOverwrite?: boolean;
}

export type MigrationSecretSubmitResult =
  | { ok: true; variable: EnvironmentVariableMeta }
  | {
      ok: false;
      reason: 'exists' | 'conflict' | 'invalid' | 'unavailable' | 'failed';
      message: string;
      variable?: EnvironmentVariableMeta;
    };

/**
 * Fill one pending secret from the masked input.
 *
 * The Electron preload exposes the clipboard blind-import only; the operator-facing
 * `PUT/POST /environment-variables` API is the existing human-role path that can write a
 * secret value and enforce `expectedVersion`. An already-ready secret is never overwritten
 * silently: the helper answers `exists` so the drawer can ask for confirmation first, and a
 * stale version returns `conflict` with a clear retry sentence.
 */
export async function submitMigrationSecretValue(
  input: MigrationSecretSubmitInput,
): Promise<MigrationSecretSubmitResult> {
  const key = input.targetKey.trim();
  const value = input.value;
  if (key === '') {
    return { ok: false, reason: 'invalid', message: '密钥变量名不能为空。' };
  }
  if (value === '') {
    return { ok: false, reason: 'invalid', message: '请输入密钥内容后再提交。' };
  }
  let existing: EnvironmentVariableMeta | null = null;
  try {
    const described = await getEnvironmentVariable(key);
    existing = described.variable;
  } catch (cause) {
    if (!(cause instanceof ApiRequestError) || cause.status !== 404) {
      return {
        ok: false,
        reason: 'failed',
        message: cause instanceof Error && cause.message !== '' ? cause.message : '读取密钥状态失败，请重试。',
      };
    }
  }
  try {
    if (existing !== null) {
      if (existing.kind !== 'secret') {
        return {
          ok: false,
          reason: 'failed',
          message: '目标变量不是敏感密钥类型，无法以密钥方式写入。',
        };
      }
      if (existing.filled && existing.status === 'ready' && input.allowOverwrite !== true) {
        return {
          ok: false,
          reason: 'exists',
          message: '目标密钥已有值，是否覆盖？',
          variable: existing,
        };
      }
      const updated = await updateEnvironmentVariable(key, {
        value,
        status: 'ready',
        expectedVersion: input.expectedVersion ?? existing.version,
        ...(input.description === undefined ? {} : { description: input.description }),
        ...(input.graphId === undefined ? {} : { workflowId: input.graphId }),
      });
      return { ok: true, variable: updated.variable };
    }
    const created = await createEnvironmentVariable({
      key,
      kind: 'secret',
      value,
      status: 'ready',
      ...(input.description === undefined ? {} : { description: input.description }),
      ...(input.graphId === undefined ? {} : { workflowId: input.graphId }),
    });
    return { ok: true, variable: created.variable };
  } catch (cause) {
    if (cause instanceof ApiRequestError) {
      const code = requestFailureCode(cause);
      if (cause.status === 409) {
        if (code === 'environment_exists') {
          return { ok: false, reason: 'exists', message: '目标密钥已存在，是否覆盖？' };
        }
        return {
          ok: false,
          reason: 'conflict',
          message: '密钥已被其他操作更新（版本冲突），请刷新后确认最新状态再重试。',
        };
      }
      if (cause.status === 403) {
        return {
          ok: false,
          reason: 'failed',
          message: '当前身份无法写入密钥，请在桌面端由操作者本人确认后重试。',
        };
      }
      return {
        ok: false,
        reason: 'failed',
        message: cause.message !== '' ? cause.message : '密钥保存失败，请重试。',
      };
    }
    return {
      ok: false,
      reason: 'failed',
      message: cause instanceof Error && cause.message !== '' ? cause.message : '密钥保存失败，请重试。',
    };
  }
}
