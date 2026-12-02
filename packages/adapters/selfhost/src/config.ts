/**
 * Shared configuration for the self-hosted adapter bundle.
 *
 * Every adapter module in this package takes a `SelfhostConfig` slice rather than
 * reading `process.env` itself: the control plane resolves the environment once,
 * so a misconfigured deployment fails at startup instead of mid-run.
 */
export interface InngestConfig {
  /** Base URL of the self-hosted Inngest server, e.g. http://localhost:8288. */
  baseUrl: string;
  /** Stable app id; must match the app registered with the server. */
  appId: string;
  /**
   * Event key the control plane uses to send events. Must equal the server's
   * `--event-key`, otherwise every send is rejected with 401 and runs hang in
   * `Running` with no other symptom.
   */
  eventKey: string;
  /**
   * Hex signing key shared by server and app. A mismatch shows up as a run stuck
   * in `Running` with a 401 in the server log, never as an explicit error.
   */
  signingKey: string;
  /** URL the Inngest server uses to reach this control plane's serve endpoint. */
  serveUrl: string;
}

export interface LlmConfig {
  /** OpenAI-compatible base URL, e.g. https://api.openai.com/v1. */
  baseUrl: string;
  /** Upstream credential. Never leaves the control plane. */
  apiKey: string;
  /** Model used when a node's config does not name one. */
  defaultModel: string;
}

export interface SandboxLimits {
  memoryMb: number;
  cpus: number;
  pidsLimit: number;
}

export interface SelfhostConfig {
  databaseUrl: string;
  /** Self-hosted deployments are single-workspace; this is that workspace. */
  workspaceId: string;
  /** Actor recorded for approvals issued by the local operator. */
  actorId: string;
  /**
   * Host directory holding per-job workdirs. Mounted into sandbox containers at
   * the identical absolute path so in-container and host paths never disagree.
   */
  workdirRoot: string;
  /** Host directory backing IStorage. */
  storageRoot: string;
  /** Control-plane base URL as seen from inside a sandbox container. */
  publicBaseUrl: string;
  /** Root secret for upload/download/callback HMAC derivation. */
  signingSecret: string;
  sandboxImage: string;
  sandboxLimits: SandboxLimits;
  inngest: InngestConfig;
  llm: LlmConfig;
  /** How long a signed upload/download URL stays valid. */
  signedUrlTtlSec: number;
}
