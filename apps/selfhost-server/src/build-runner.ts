import type {
  BlackboardSnapshot,
  BuildDraftSnapshot,
  BuildEvent,
  GraphIR,
  SharedAssetMeta,
  SourceAttachment,
} from '@secondloop/core';
import {
  allowsMetaSkill,
  applyMutationsLenient,
  computeBlackboardContentHash,
  enforceStepProvenance,
  MutationError,
  ProvenanceError,
} from '@secondloop/core';
import { clearRunSecrets, scrubRunText, scrubRunValue } from '@secondloop/adapters-selfhost';
import { BUILD_JOB_TTL_MS } from '@secondloop/db';
import { listSkillCatalog } from './skills.js';
import { mergeBlackboard, readBrowserProfiles, loadEnvironmentAndAccountSummaries } from './workbench-routes.js';
import { loadAgentModelContext, runBuildAgent } from './agent.js';
import { runNamingTask } from './workflow-naming/naming-task.js';
import type { Dependencies } from './deps.js';

/**
 * The background build-job orchestrator (Issue #35 WP-A).
 *
 * It lives entirely inside the process and never touches the HTTP request lifecycle: once
 * `POST /api/build-jobs` kicks it, the request has already returned. It loads the capabilities,
 * runs {@link runBuildAgent} with callbacks that publish each real phase/round to the persisted
 * event log, and only writes `workflows` / `workbench_drafts` once the job truly settles — so an
 * unfinished, stopped or abandoned build never leaves an orphan workflow behind.
 */

/** Options a resumed cycle passes in (`continue`); a fresh create/retry passes none. */
export interface RunBuildJobOptions {
  /** 1-based round this cycle starts at (continue keeps counting). */
  initialRound?: number;
  /** The last validator reason, so continue's first round repairs the same defect. */
  initialRepair?: string;
  /**
   * True for `continue`: skip the `loading_capabilities` stage events so the client keeps its
   * accumulated timeline (Protocol #3). A fresh create / retry re-emits them to reset the UI.
   */
  isContinuation?: boolean;
  /** A scrubbed summary of the last valid draft, injected into the continue prompt (P2-3). */
  previousDraftSummary?: string;
  /**
   * Name the workflow with a concurrent model call (Issue #41). True for a fresh create and for
   * a retry that changed the instruction; a `continue` or an unchanged retry keeps the old name.
   */
  enableRename?: boolean;
}

/** A brand-new graph for a freshly created build job. */
function emptyGraph(graphId: string): GraphIR {
  return { graphId, version: 1, nodes: [], edges: [], blackboardSchemaVersion: 1 };
}

function emptyBlackboard(): BlackboardSnapshot {
  return { version: 1, contentHash: computeBlackboardContentHash({}, {}), entries: {}, assetUris: {} };
}

/**
 * Fold the prompt's reference attachments into the base blackboard as uploaded shared assets,
 * mirroring what `POST /workflows` used to do, so the model sees the files it was given.
 *
 * Robust against malformed input (P1-6): non-object / empty-URI entries are skipped, names are
 * trimmed, and a same-name attachment overwrites the previous one's bytes while keeping the
 * slot's original position (the old `Map` behaviour the regression tests relied on).
 */
function attachmentBlackboard(attachments: readonly unknown[] | undefined): BlackboardSnapshot {
  if (!Array.isArray(attachments)) return emptyBlackboard();
  const byName = new Map<string, SharedAssetMeta>();
  const assetUris: Record<string, string> = {};
  for (const attachment of attachments) {
    if (typeof attachment !== 'object' || attachment === null) continue;
    const entry = attachment as Record<string, unknown>;
    const uri = typeof entry['assetUri'] === 'string' ? entry['assetUri'].trim() : '';
    if (uri === '') continue;
    const rawName = typeof entry['name'] === 'string' ? entry['name'].trim() : '';
    const tail = uri.split(/[?#]/u)[0]?.split('/').pop() ?? uri;
    const name = rawName === '' ? tail : rawName;
    const asset: SharedAssetMeta = { slotId: name, name, uploaded: true, uri };
    if (typeof entry['mimeType'] === 'string' && entry['mimeType'] !== '') {
      asset.mimeType = entry['mimeType'];
    }
    if (typeof entry['sizeBytes'] === 'number' && Number.isFinite(entry['sizeBytes'])) {
      asset.sizeBytes = entry['sizeBytes'];
    }
    // Map.set keeps the first position on overwrite: the slot stays put, the latest bytes win.
    byName.set(name, asset);
    assetUris[name] = uri;
  }
  if (byName.size === 0) return emptyBlackboard();
  return mergeBlackboard(emptyBlackboard(), [
    { kind: 'setBlackboard', assets: [...byName.values()], assetUris } as never,
  ]);
}

/** A controlled operator-facing failure: a human Chinese sentence plus a stable machine code. */
export interface BuildFailure {
  message: string;
  code?: string;
}

/**
 * Map any thrown error to a controlled Chinese sentence + `code` (P1-5).
 *
 * Never pass a raw upstream message through: an `llm upstream responded 502: {…json…}` string
 * would otherwise reach the UI verbatim. The upstream HTTP status / `TimeoutError` is inspected
 * and mapped; everything else falls back to a generic sentence.
 */
export function humanizeBuildError(error: unknown): BuildFailure {
  const message = error instanceof Error ? error.message : String(error);
  const name =
    typeof error === 'object' && error !== null ? (error as { name?: unknown }).name : undefined;
  if (name === 'TimeoutError') return { message: '模型响应超时，请稍后重试', code: 'timeout' };

  const upstream = /llm upstream responded (\d{3})/u.exec(message);
  if (upstream !== null) {
    const status = Number(upstream[1]);
    if (status === 401 || status === 403) {
      return { message: '模型鉴权失败，请检查 API Key 与权限后重试', code: 'auth' };
    }
    if (status === 429) return { message: '模型请求过于频繁（429），请稍后重试', code: 'rate_limit' };
    if (status >= 500) return { message: '模型服务暂时不可用，请稍后重试', code: 'upstream' };
    if (status >= 400) {
      return { message: `模型请求被拒绝（${status}），请检查模型配置后重试`, code: 'request' };
    }
  }
  if (name === 'AbortError') return { message: '模型请求已中断，请重试', code: 'aborted' };
  return { message: '模型服务调用失败，请检查模型配置或网络后重试', code: 'unknown' };
}

function stepCount(graph: GraphIR): number {
  return graph.nodes.filter((node) => node.nodeType === 'step').length;
}

/** Scrub a draft snapshot before it is stored: no plaintext may reach `last_valid_draft`. */
function scrubDraft(creationId: string, draft: BuildDraftSnapshot): BuildDraftSnapshot {
  return scrubRunValue(creationId, draft);
}

/** A short, scrubbed text summary of a previous valid draft, for a `continue` prompt (P2-3). */
function summarizeDraft(graph: GraphIR): string {
  if (graph.nodes.length === 0) return '';
  const nodes = graph.nodes.map((node) => `- ${node.nodeType} ${node.id} (${node.label})`);
  const edges = graph.edges.map((edge) => `- ${edge.source} -> ${edge.target} slot=${edge.slot}`);
  return [`Nodes:`, ...nodes, `Edges:`, ...(edges.length === 0 ? ['(none)'] : edges)].join('\n');
}

/**
 * Run one build job to a terminal state.
 *
 * Every published event and status write is guarded against an operator stop/abandon that
 * landed while the model was finishing (P1-2), so a late callback can never resurrect a killed
 * job. `paused_*` keeps no TTL (Protocol #5); only terminal states expire after 24h.
 */
export async function runBuildJob(
  deps: Dependencies,
  creationId: string,
  opts: RunBuildJobOptions = {},
): Promise<void> {
  const job = await deps.buildJobs.get(creationId);
  if (job === null) return;
  if (['completed', 'stopped', 'failed', 'abandoned'].includes(job.status)) return;

  // Atomic re-entry guard: a second runner for the same job (a double continue/retry) must not
  // overwrite this run's AbortController. The store claims the job before kicking us, so a live
  // controller here means another runner is already in charge.
  if (deps.buildJobs.hasActiveController(creationId)) return;

  const controller = new AbortController();
  deps.buildJobs.registerAbortController(creationId, controller);

  // Issue #41: start naming concurrently with drafting and never await it here. It only ever
  // resolves to a title or `null`, so the draft path cannot be delayed or broken by it.
  // The naming request gets a child controller that follows the main job controller; failed,
  // paused and catch paths abort it explicitly so a discarded title cannot hold a connection.
  const namingController = new AbortController();
  const onMainAbort = (): void => {
    namingController.abort(controller.signal.reason);
  };
  if (controller.signal.aborted) namingController.abort(controller.signal.reason);
  else controller.signal.addEventListener('abort', onMainAbort, { once: true });
  const abortNaming = (): void => {
    namingController.abort();
  };
  const namingPromise =
    opts.enableRename === true
      ? runNamingTask(deps, job.instruction, job.attachments ?? [], namingController.signal)
      : null;

  const aborted = (): boolean =>
    controller.signal.aborted || deps.buildJobs.wasAbortRequested(creationId);

  const publish = async (event: BuildEvent): Promise<number> => {
    // Late streaming events after a stop are dropped; the explicit `stopped` terminal event is
    // the only thing that still goes out (handled on the catch path directly).
    if (aborted() && event.kind !== 'stopped') return 0;
    return deps.buildEvents.append(creationId, event);
  };

  let contentChars = 0;
  let reasoningChars = 0;
  let lastActivityAt = Date.now();
  let lastContentEmitAt = 0;
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  const startedAt = Date.now();

  const externalStop = async (): Promise<boolean> => {
    if (aborted()) return true;
    const current = await deps.buildJobs.get(creationId).catch(() => null);
    return current === null || current.status === 'stopped' || current.status === 'abandoned';
  };

  try {
    if (aborted()) return;
    await deps.buildJobs.updateStatus(creationId, 'running', {
      failureReason: null,
      expiresAt: null,
    });

    // --- Phase 1: read capabilities (honest, real counts). Skip the stage events on continue
    // so the client keeps its accumulated timeline (Protocol #3). ---
    if (opts.isContinuation !== true) {
      await publish({ kind: 'stage', phase: 'loading_capabilities', status: 'started' });
    }
    const capStart = Date.now();
    const [catalog, profiles, envAccount, agentModels] = await Promise.all([
      listSkillCatalog(deps.config.skillsRoot),
      readBrowserProfiles(deps),
      loadEnvironmentAndAccountSummaries(deps),
      // Issue #63: the model centre view the build agent plans against (allow-list + index).
      loadAgentModelContext(deps.catalog),
    ]);
    const { skills, provenanceSkills } = catalog;
    const capDuration = Date.now() - capStart;
    if (opts.isContinuation !== true) {
      await publish({
        kind: 'ability_loaded',
        skillCount: skills.length,
        accountCount: profiles.length,
        durationMs: capDuration,
      });
      await publish({
        kind: 'stage',
        phase: 'loading_capabilities',
        status: 'done',
        durationMs: capDuration,
      });
    }

    // --- Heartbeat: 2s real-activity pulse, never a fake percentage/ETA ---
    heartbeat = setInterval(() => {
      if (aborted()) return;
      void publish({
        kind: 'heartbeat',
        elapsedMs: Date.now() - startedAt,
        contentChars,
        reasoningChars,
        idleMs: Date.now() - lastActivityAt,
      }).catch(() => undefined);
    }, 2000);
    if (typeof heartbeat === 'object' && heartbeat !== null && 'unref' in heartbeat) {
      (heartbeat as { unref?: () => void }).unref?.();
    }

    const baseBlackboard = attachmentBlackboard(job.attachments);
    const baseGraph = emptyGraph(job.graphId);
    const previousDraftSummary =
      opts.previousDraftSummary ??
      (job.lastValidDraft === null ? undefined : summarizeDraft(job.lastValidDraft.graph));

    const result = await runBuildAgent({
      llmGateway: deps.llmGateway,
      config: deps.config,
      graph: baseGraph,
      blackboard: baseBlackboard,
      skills,
      provenanceSkills,
      instruction: job.instruction,
      browserProfiles: profiles,
      ...(envAccount.environment === undefined ? {} : { environment: envAccount.environment }),
      ...(envAccount.accounts === undefined ? {} : { accounts: envAccount.accounts }),
      modelContext: agentModels,
      signal: controller.signal,
      ...(opts.initialRound === undefined ? {} : { initialRound: opts.initialRound }),
      ...(opts.initialRepair === undefined ? {} : { initialRepair: opts.initialRepair }),
      ...(previousDraftSummary === undefined || previousDraftSummary === ''
        ? {}
        : { previousDraftSummary: scrubRunText(creationId, previousDraftSummary) }),
      onRoundStarted: async (round) => {
        if (aborted()) return;
        await deps.buildJobs.updateStatus(creationId, round === 1 ? 'drafting' : 'repairing');
        await publish({ kind: 'round_started', round });
      },
      onStage: async (phase, status, detail, durationMs) => {
        if (aborted()) return;
        if (phase === 'drafting' && status === 'started') {
          await deps.buildJobs.updateStatus(creationId, 'drafting');
        }
        await publish({
          kind: 'stage',
          phase,
          status,
          ...(detail === undefined ? {} : { detail: scrubRunText(creationId, detail) }),
          ...(durationMs === undefined ? {} : { durationMs }),
        });
      },
      onReasoning: async (text) => {
        if (aborted()) return;
        reasoningChars += text.length;
        lastActivityAt = Date.now();
        await publish({ kind: 'reasoning_delta', text });
      },
      onDelta: async (chars) => {
        if (aborted()) return;
        contentChars += chars;
        lastActivityAt = Date.now();
        const now = Date.now();
        if (now - lastContentEmitAt >= 200) {
          lastContentEmitAt = now;
          await publish({ kind: 'content_delta', chars });
        }
      },
      onDraft: async (mutations, round) => {
        if (aborted()) return;
        await publish({ kind: 'draft_ready', mutations, round });
      },
      onValidation: async (round, ok, conflicts, reason) => {
        if (aborted()) return;
        await publish({
          kind: 'validation',
          round,
          ok,
          conflicts: conflicts.map((conflict) => scrubRunText(creationId, conflict)),
          ...(reason === undefined ? {} : { reason: scrubRunText(creationId, reason) }),
        });
      },
      onRepairRound: async (round, reason) => {
        if (aborted()) return;
        await deps.buildJobs.updateStatus(creationId, 'repairing');
        await publish({
          kind: 'repair_round',
          round,
          reason: scrubRunText(creationId, reason),
        });
      },
      onModelNotice: async (notice, round) => {
        if (aborted()) return;
        // Issue #63: a model slot the agent may not rewrite was dropped from this round's batch.
        // Published on the existing validation channel (ok: true — the rest of the batch stands)
        // so the notice is an event in the build log rather than a silent difference.
        await publish({
          kind: 'validation',
          round,
          ok: true,
          conflicts: [scrubRunText(creationId, notice)],
        });
      },
      onRoundResult: async (outcome) => {
        if (aborted()) return;
        // Persist the audit trail + last valid draft BEFORE deciding the terminal state, so a
        // paused/stopped job still lets the operator see its timeline and retry from here.
        if (outcome.lastValidDraft !== undefined) {
          await deps.buildJobs.saveLastValidDraft(
            creationId,
            scrubDraft(creationId, outcome.lastValidDraft),
            outcome.round,
          );
        }
        await deps.buildJobs.appendRoundLog(creationId, {
          round: outcome.round,
          atMs: Date.now(),
          ...(outcome.validatorReason === undefined
            ? {}
            : { validatorReason: scrubRunText(creationId, outcome.validatorReason) }),
          ...(outcome.mutationHash === undefined ? {} : { mutationHash: outcome.mutationHash }),
          scrubbedExcerpt: scrubRunText(creationId, outcome.excerpt),
          usage: outcome.usage,
        });
      },
    });

    // No deltas can fire after the agent resolved; stop the heartbeat before terminal writes.
    if (heartbeat !== null) {
      clearInterval(heartbeat);
      heartbeat = null;
    }

    // --- Terminal handling ---
    if (result.status === 'completed') {
      // Anti-orphan guard: a stop/abandon that landed while the model was finishing must win —
      // never write a workflow for a job the operator killed.
      if (await externalStop()) return;

      await publish({ kind: 'stage', phase: 'finalizing', status: 'started' });
      let mutations = result.finalMutations ?? [];
      // Issue #51: idempotent provenance backstop right before persisting. The agent already
      // ran this gate per round; re-running it here guarantees no un-derived base step can
      // ever reach the saved graph, even if a caller bypassed the loop.
      try {
        mutations = enforceStepProvenance(mutations, {
          skills: provenanceSkills,
          allowMeta: allowsMetaSkill(job.instruction),
          graph: baseGraph,
        }).mutations;
      } catch (error: unknown) {
        if (error instanceof ProvenanceError) {
          abortNaming();
          await failJob(deps, creationId, publish, {
            message: `模型返回的方案未通过步骤来源校验：${error.message}`,
            code: 'invalid_plan',
          });
          return;
        }
        throw error;
      }
      let graph: GraphIR;
      try {
        graph = applyMutationsLenient(baseGraph, mutations, {
          origin: 'agent',
          ...(agentModels.index === undefined ? {} : { modelIndex: agentModels.index }),
        }).graph;
      } catch (error: unknown) {
        if (error instanceof MutationError) {
          abortNaming();
          await failJob(deps, creationId, publish, {
            message: `模型返回的方案无法应用，请调整需求后重试：${error.message}`,
            code: 'invalid_plan',
          });
          return;
        }
        throw error;
      }
      if (graph.nodes.length === 0) {
        abortNaming();
        await failJob(deps, creationId, publish, {
          message: '模型没能生成可用的步骤，请补充更具体的需求后重试。',
          code: 'empty_plan',
        });
        return;
      }

      let blackboard: BlackboardSnapshot;
      try {
        blackboard = mergeBlackboard(baseBlackboard, mutations);
      } catch (error: unknown) {
        if (error instanceof MutationError) {
          abortNaming();
          await failJob(deps, creationId, publish, {
            message: `模型返回的共享设定无法应用：${error.message}`,
            code: 'invalid_shared_settings',
          });
          return;
        }
        throw error;
      }

      const explicitName = deps.buildJobs.getDisplayName(creationId) ?? deriveName(job.instruction);
      const placeholder = scrubRunText(creationId, explicitName).trim() || '未命名工作流';

      // Timing A: naming resolved while drafting finished — write its (scrubbed) name directly.
      // Timing B: still in flight — write the placeholder and rename after the fact through a
      // compare-and-swap, so a name the operator changed by hand in the meantime wins.
      let finalName = placeholder;
      let pendingNaming: Promise<string | null> | null = null;
      if (namingPromise !== null) {
        // Non-blocking probe of whether naming has already resolved. The "not yet" sentinel
        // must yield a macrotask, not a microtask: a `Promise.resolve()` sentinel would always
        // beat an already-settled promise's `.then` (one extra microtask tick), turning every
        // timing-A case into timing B and leaving it permanently dead.
        const raced = await Promise.race([
          namingPromise.then((n) => ({ done: true as const, n })),
          new Promise<{ done: false }>((resolve) => {
            setTimeout(() => resolve({ done: false }), 0);
          }),
        ]);
        if (raced.done) {
          const ai = raced.n === null ? '' : scrubRunText(creationId, raced.n).trim();
          if (ai !== '') finalName = ai;
        } else {
          pendingNaming = namingPromise;
        }
      }

      // Re-check right before the write: no await may sit between this check and the create,
      // so a stop that landed during the naming probe can never leave an orphan workflow.
      if (await externalStop()) return;
      await deps.workflows.create({ workspaceId: deps.config.workspaceId, graphId: job.graphId, name: finalName });
      await deps.workbench.save({
        workspaceId: deps.config.workspaceId,
        graphId: job.graphId,
        graph,
        blackboard,
        positions: {},
      });

      if (pendingNaming !== null) {
        // `finalName` is the placeholder actually written, so the CAS only overwrites a name the
        // operator has not already changed by hand.
        const expectedPlaceholder = finalName;
        void pendingNaming
          .then(async (lateName) => {
            if (lateName === null) return;
            const ai = scrubRunText(creationId, lateName).trim();
            if (ai === '') return;
            await deps.workflows.renameIfCurrent(
              deps.config.workspaceId,
              job.graphId,
              expectedPlaceholder,
              ai,
            );
          })
          .catch(() => undefined);
      }

      const steps = stepCount(graph);
      const edges = graph.edges.length;
      await publish({ kind: 'applied', graphId: job.graphId, stepCount: steps, edgeCount: edges });
      await publish({
        kind: 'settled',
        graphId: job.graphId,
        stepCount: steps,
        edgeCount: edges,
        repairRounds: Math.max(0, result.rounds - 1),
        durationMs: Date.now() - startedAt,
      });
      await deps.buildJobs.updateStatus(creationId, 'completed', {
        round: Math.max(0, result.rounds - 1),
        failureReason: null,
        expiresAt: Date.now() + BUILD_JOB_TTL_MS,
      });
      // The job is settled for good; its display name is no longer needed (paused/failed keep
      // it so a follow-up continue/retry can reuse the operator's explicit name, R1 P2).
      deps.buildJobs.clearDisplayName(creationId);
      return;
    }

    if (result.status === 'paused_duplicate' || result.status === 'paused_max_rounds') {
      // Protocol #5: a soft pause is recoverable, so it keeps NO TTL.
      abortNaming();
      if (await externalStop()) return;
      const reasonType = result.status === 'paused_duplicate' ? 'duplicate' : 'max_rounds';
      const reason =
        result.failureReason ??
        (reasonType === 'duplicate'
          ? '检测到相邻轮次重复的失败原因或变更集合，已暂停以免空耗轮次。'
          : '连续 3 轮自动修复仍未通过校验，已软暂停；可继续尝试修复或调整需求后重试。');
      await publish({
        kind: 'paused',
        round: result.rounds,
        reasonType,
        reason: scrubRunText(creationId, reason),
      });
      await deps.buildJobs.updateStatus(creationId, result.status, {
        round: result.rounds,
        failureReason: scrubRunText(creationId, reason),
        expiresAt: null,
      });
      return;
    }

    // result.status === 'failed' — a controlled Chinese reason from the agent.
    abortNaming();
    if (await externalStop()) return;
    await failJob(deps, creationId, publish, {
      message: result.failureReason ?? '建流失败，请重试。',
      code: result.failureKind ?? 'failed',
    });
  } catch (error: unknown) {
    abortNaming();
    // P1-5: `isAbort` only trusts the caller's controller, so an unrelated AbortError from the
    // upstream is treated as a real failure rather than a phantom "手动停止".
    if (controller.signal.aborted) {
      const current = await deps.buildJobs.get(creationId).catch(() => null);
      const abandoned = current !== null && current.status === 'abandoned';
      if (!abandoned) {
        await deps.buildJobs.updateStatus(creationId, 'stopped', {
          failureReason: '已手动停止生成',
          expiresAt: Date.now() + BUILD_JOB_TTL_MS,
        });
        await deps.buildEvents
          .append(creationId, { kind: 'stopped' })
          .catch(() => undefined);
      }
      return;
    }
    const failure = humanizeBuildError(error);
    // Log the *original* (scrubbed) error — the old guard tested the already-Chinese reason and
    // never fired (P1-5 dead code).
    const raw = error instanceof Error ? error.message : String(error);
    console.error('[build] run failed', { creationId, error: scrubRunText(creationId, raw) });
    await failJob(deps, creationId, publish, failure).catch(() => undefined);
  } finally {
    if (heartbeat !== null) clearInterval(heartbeat);
    controller.signal.removeEventListener('abort', onMainAbort);
    deps.buildJobs.releaseAbortController(creationId, controller);
    // P1-4: drop any registered plaintext for this job once it is over; nothing should outlive it.
    clearRunSecrets(creationId);
  }
}

async function failJob(
  deps: Dependencies,
  creationId: string,
  publish: (event: BuildEvent) => Promise<number>,
  failure: BuildFailure,
): Promise<void> {
  await publish({
    kind: 'failed',
    message: scrubRunText(creationId, failure.message),
    ...(failure.code === undefined ? {} : { code: failure.code }),
  }).catch(() => undefined);
  await deps.buildJobs.updateStatus(creationId, 'failed', {
    failureReason: scrubRunText(creationId, failure.message),
    expiresAt: Date.now() + BUILD_JOB_TTL_MS,
  });
}

function deriveName(instruction: string): string {
  const firstLine = instruction.trim().split('\n')[0]?.trim() ?? '';
  const name = firstLine.slice(0, 60);
  return name === '' ? '未命名工作流' : name;
}
