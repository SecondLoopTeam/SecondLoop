import type { DispatchSkillJobParams, DispatchSkillJobResult, SandboxPort } from './index.js';

/**
 * Local sandbox runtime seam (Wave 1).
 *
 * The Docker sandbox remains the default self-hosted implementation. The desktop shell may
 * run a local process sandbox instead; both must satisfy `SandboxPort` unchanged so the
 * interpreter/executors never branch on the backend. `skill-selftest` is abstracted here too
 * because the local runtime cannot reuse the Docker-only throwaway-container harness.
 *
 * Pure TypeScript only.
 */

export type SandboxRuntimeKind = 'docker' | 'local-process' | (string & {});

/** Real-run replay inputs for a skill self-test (aligned with the adapter's harness). */
export interface SkillSelfTestReplay {
  inputDir?: string;
  stdin?: string;
  args?: string[];
  baselineArtifacts?: Array<{ type: string; relativePath: string }>;
}

export interface SkillSelfTestRequest {
  skillMarkdown: string;
  scripts: Record<string, string>;
  replay?: SkillSelfTestReplay;
  requireManifest?: boolean;
}

export interface SkillSelfTestCheck {
  /** File name inside `scripts/` (or `SKILL.md` for the package check). */
  script: string;
  phase: 'package' | 'syntax' | 'smoke' | 'manifest';
  ok: boolean;
  exitCode?: number | null;
  signal?: string | null;
  timedOut?: boolean;
  degraded?: boolean;
  stdout?: string;
  stderr?: string;
  message?: string;
}

export interface SkillSelfTestResult {
  ok: boolean;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  checks: SkillSelfTestCheck[];
  degraded?: boolean;
  error?: string;
}

export interface SkillSelfTestRunner {
  run(request: SkillSelfTestRequest): Promise<SkillSelfTestResult>;
}

/**
 * A sandbox runtime extends `SandboxPort` with lifecycle cleanup and the self-test capability.
 *
 * `kind` lets diagnostics/UI report which backend is active without importing an adapter.
 * `skillSelfTest` is optional so a backend that has not implemented offline self-test keeps
 * satisfying the seam and callers can fail closed with a clear message.
 */
export interface SandboxRuntime extends SandboxPort {
  readonly kind: SandboxRuntimeKind;
  /** Dispose every live job/container/process. Idempotent. */
  cleanup(): Promise<void>;
  /** Offline candidate-skill self-test entrypoint (optional until implemented by the backend). */
  readonly skillSelfTest?: SkillSelfTestRunner;
  /** Optional readiness probe for desktop startup (`image present`, `binary available`). */
  ready?(): Promise<{ ok: boolean; reason?: string }>;
  /** Dispatch remains the canonical execution method; alias retained for narrow tooling. */
  dispatch?: (params: DispatchSkillJobParams) => Promise<DispatchSkillJobResult>;
}

export type ISandboxRuntime = SandboxRuntime;
