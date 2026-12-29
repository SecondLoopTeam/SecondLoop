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
