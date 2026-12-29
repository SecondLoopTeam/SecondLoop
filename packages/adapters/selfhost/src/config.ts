/**
 * Shared configuration for the self-hosted adapter bundle.
 *
 * Every adapter module in this package takes a `SelfhostConfig` slice rather than
 * reading `process.env` itself: the control plane resolves the environment once,
 * so a misconfigured deployment fails at startup instead of mid-run.
 */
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
  /** Host directory holding per-job workdirs. */
  workdirRoot: string;
  /** Host directory backing IStorage. */
  storageRoot: string;
  /** Control-plane base URL a sandbox job calls back to. */
  publicBaseUrl: string;
  /** Root secret for upload/download/callback HMAC derivation. */
  signingSecret: string;
  sandboxLimits: SandboxLimits;
  llm: LlmConfig;
  /** How long a signed upload/download URL stays valid. */
  signedUrlTtlSec: number;
}
