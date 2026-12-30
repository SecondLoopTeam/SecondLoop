/**
 * Desktop shell <-> control-plane IPC contract (Wave 1 seam).
 *
 * Electron's main process owns the app lifecycle: it starts the control-plane server, reports
 * readiness, streams sandbox/browser image download progress, and coordinates a graceful exit.
 * The control plane reads and updates the same state document instead of reaching into Electron
 * APIs, so a local CLI/browser test can drive the bridge too.
 *
 * Pure TypeScript only.
 */
import type {
  MigrationChannelScope,
  MigrationChannelStatus,
  MigrationClipboardSecretImportRequest,
  MigrationClipboardSecretImportResult,
  MigrationDeepLinkPayload,
  MigrationEvent,
  MigrationStartResult,
} from '../contracts/migration.js';

export type DesktopLifecyclePhase =
  | 'starting'
  | 'ready'
  | 'degraded'
  | 'stopping'
  | 'stopped'
  | 'failed';

/** Startup readiness document. */
export interface DesktopStartupState {
  phase: DesktopLifecyclePhase;
  /** True only once the HTTP server is listening and the database is migrated. */
  ready: boolean;
  /** Loopback control-plane origin, e.g. `http://127.0.0.1:51234`. */
  controlPlaneUrl?: string;
  /** Bound port when `phase === 'ready'`. */
  port?: number;
  /** Host, always loopback in desktop mode. */
  host?: string;
  /** Data directory backing the embedded database/storage/key. */
  dataDir?: string;
  /** Last error message when `phase === 'failed'` or `'degraded'`. */
  error?: string;
  /** ISO-8601 timestamp of this state transition. */
  updatedAt?: string;
}

export type DesktopDownloadStatus =
  | 'pending'
  | 'downloading'
  | 'verifying'
  | 'extracting'
  | 'completed'
  | 'failed'
  | 'cancelled';

/** Progress of a local asset download (sandbox image, browser image, model, app update). */
export interface DesktopDownloadProgress {
  /** Stable resource id, e.g. `sandbox-image:<tag>` or `browser-image:<tag>`. */
  id: string;
  kind?:
    | 'sandbox-image'
    | 'browser-image'
    | 'browser-binary'
    | 'model'
    | 'update'
    | 'other'
    | (string & {});
  label?: string;
  status: DesktopDownloadStatus;
  /** Bytes received so far; `0` when unknown. */
  receivedBytes: number;
  /** Total bytes when the server advertised Content-Length. */
  totalBytes?: number;
  /** Fractional progress 0..1 when totalBytes is available. */
  fraction?: number;
  /** Human-readable error/failure reason for a failed/cancelled download. */
  error?: string;
  /** ISO-8601 timestamp of this update. */
  updatedAt?: string;
}

/** Exit request/state coordinated between the shell and the control plane. */
export interface DesktopExitState {
  requestedBy: 'user' | 'os' | 'signal' | 'error';
  reason?: string;
  /** Process exit code the shell should use. */
  exitCode?: number;
  graceful: boolean;
  /** True once the control plane has closed listeners/database and is safe to quit. */
  readyToExit: boolean;
  updatedAt?: string;
}

/** Aggregate snapshot broadcast over the IPC bridge. */
export interface DesktopBridgeSnapshot {
  startup: DesktopStartupState;
  downloads: readonly DesktopDownloadProgress[];
  exit: DesktopExitState | null;
}

/**
 * IPC state contract. Implementations may be synchronous (Electron main state) or async
 * (bridge over a child process); both shapes are accepted by the return types.
 */
export interface DesktopBridgePort {
  getStartupState(): DesktopStartupState | Promise<DesktopStartupState>;
  setStartupState(
    state: DesktopStartupState,
  ): void | Promise<void>;
  getDownloadProgress():
    | readonly DesktopDownloadProgress[]
    | Promise<readonly DesktopDownloadProgress[]>;
  reportDownloadProgress(
    progress: DesktopDownloadProgress,
  ): void | Promise<void>;
  clearDownloadProgress(id?: string): void | Promise<void>;
  getExitState(): DesktopExitState | null | Promise<DesktopExitState | null>;
  requestExit(state: DesktopExitState): void | Promise<void>;
  getSnapshot(): DesktopBridgeSnapshot | Promise<DesktopBridgeSnapshot>;
  subscribe(listener: (snapshot: DesktopBridgeSnapshot) => void): () => void;
}

export type IDesktopBridge = DesktopBridgePort;

/** Runtime facts about the desktop shell, surfaced for support and the management drawer. */
export interface DesktopSystemInfo {
  platform: string;
  arch: string;
  osLabel: string;
  appVersion: string;
  electronVersion: string;
  nodeVersion: string;
  userDataDir: string;
  controlPlaneUrl: string;
  isPackaged: boolean;
}

export type DesktopUpdateCheckStatus =
  | 'idle'
  | 'unconfigured'
  | 'checking'
  | 'up-to-date'
  | 'available'
  | 'downloading'
  | 'downloaded'
  | 'error';

/** Result of one update check; `checkedAt` is an ISO-8601 timestamp. */
export interface DesktopUpdateCheckResult {
  status: DesktopUpdateCheckStatus;
  message: string;
  checkedAt: string;
  latestVersion?: string;
  /** Download progress 0–100 while `status === 'downloading'`. */
  downloadProgress?: number;
  /** Short plain-text summary of the release notes for the available update. */
  releaseNotesSummary?: string;
}

/** Locally persisted desktop preferences (stored in `desktop-prefs.json`). */
export interface DesktopPrefs {
  trustedLocalScriptsAccepted: boolean;
  trustedAcceptedAt: string | null;
  autoCheckUpdates: boolean;
  lastUpdateCheckAt: string | null;
  lastUpdateStatus: DesktopUpdateCheckStatus | null;
  lastUpdateMessage: string | null;
}

/** Outcome of the shell's "导出本地备份" save dialog + archive write. */
export interface DesktopBackupResult {
  ok: boolean;
  cancelled?: boolean;
  filePath?: string;
  bytes?: number;
  includedEntries?: string[];
  error?: string;
}

export interface DesktopBrowserInstallLogEntry {
  ts: string;
  message: string;
  level: 'info' | 'warn' | 'error';
}

/** Live snapshot of the managed Chromium download, streamed over the install SSE channel. */
export interface DesktopBrowserInstallSnapshot {
  active: boolean;
  progress: DesktopDownloadProgress | null;
  speedBytesPerSec: number | null;
  etaSeconds: number | null;
  mirrorLabel: string | null;
  logs: DesktopBrowserInstallLogEntry[];
  resumable: boolean;
  errorCode: string | null;
  errorMessage: string | null;
}

/** Local desktop browser availability + managed download state. */
export interface DesktopBrowserStatus {
  available: boolean;
  channel: 'chrome' | 'msedge' | 'cft' | null;
  source: string;
  version: string | null;
  detectedVersion: string | null;
  minSupportedVersion: number;
  executablePath: string | null;
  code: string | null;
  reason: string | null;
  canDownloadCfT: boolean;
  managedInstalled: boolean;
  managedExecutablePath: string | null;
  managedVersion: string | null;
  cacheBytes: number;
  downloadDirBytes: number;
  install: DesktopBrowserInstallSnapshot;
}

/**
 * Narrow IPC surface exposed by Electron's preload bridge to the desktop management drawer.
 * Kept free of Electron/Node types so renderer and control-plane code can depend on it.
 */
export interface DesktopBridgeApi {
  /**
   * Host platform reported synchronously by the sandboxed preload (`process.platform`).
   * Optional so older preload stubs and tests remain structurally compatible.
   */
  readonly platform?: string;
  getSystemInfo(): Promise<DesktopSystemInfo>;
  openDataDir(): Promise<{ ok: boolean; error?: string }>;
  copyDiagnostics(extraText?: string): Promise<{ ok: boolean; text?: string; error?: string }>;
  getPrefs(): Promise<DesktopPrefs>;
  updatePrefs(
    patch: Partial<Pick<DesktopPrefs, 'trustedLocalScriptsAccepted' | 'autoCheckUpdates'>>,
  ): Promise<DesktopPrefs>;
  exportLocalBackup(): Promise<DesktopBackupResult>;
  checkForUpdates(): Promise<DesktopUpdateCheckResult>;
  /** Start downloading an available update (optional until the updater drawer lands). */
  downloadUpdate?(): Promise<DesktopUpdateCheckResult>;
  /** Quit and install a downloaded update (optional until the updater drawer lands). */
  installUpdate?(): Promise<{ ok: boolean; message?: string }>;
  /** Subscribe to streamed update status changes; returns an unsubscribe function. */
  onUpdateStatus?(listener: (status: DesktopUpdateCheckResult) => void): () => void;
  /** Subscribe to main-window fullscreen transitions; returns an unsubscribe function. */
  onFullscreenChange?(listener: (fullscreen: boolean) => void): () => void;
  showMainWindow?(): Promise<void>;
  /** Read the current in-memory local migration channel status (never contains the token). */
  getMigrationStatus?(): Promise<MigrationChannelStatus>;
  /** Start (or reuse) the in-memory migration channel and return its one-time bearer token. */
  startMigrationChannel?(scope?: MigrationChannelScope): Promise<MigrationStartResult>;
  /** Stop the migration channel and revoke its token. */
  stopMigrationChannel?(): Promise<MigrationChannelStatus>;
  /** Reset the soft trial circuit breaker so the external assistant can continue. */
  resetMigrationTrialCircuit?(): Promise<MigrationChannelStatus>;
  /** Import one secret read once from the system clipboard into the workspace vault. */
  importMigrationSecretFromClipboard?(
    request: MigrationClipboardSecretImportRequest,
  ): Promise<MigrationClipboardSecretImportResult>;
  /** Subscribe to live migration channel events; returns an unsubscribe function. */
  onMigrationEvent?(listener: (event: MigrationEvent) => void): () => void;
  /** Subscribe to notification click deep links; returns an unsubscribe function. */
  onNotificationDeepLink?(listener: (payload: MigrationDeepLinkPayload) => void): () => void;
}
