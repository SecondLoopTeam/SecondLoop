import type {
  BlackboardSnapshot,
  BuildDraftSnapshot,
  BuildEvent,
  GraphIR,
  SourceAttachment,
} from '@secondloop/core';
import {
  applyMutationsLenient,
  computeBlackboardContentHash,
  MutationError,
} from '@secondloop/core';
import { scrubRunText, scrubRunValue } from '@secondloop/adapters-selfhost';
import { listSkills } from './skills.js';
import { mergeBlackboard, readBrowserProfiles } from './workbench-routes.js';
import { runBuildAgent } from './agent.js';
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

const TTL_MS = 24 * 60 * 60 * 1000;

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
 */
function attachmentBlackboard(attachments: readonly SourceAttachment[]): BlackboardSnapshot {
  const assets: Array<Record<string, unknown>> = [];
  const assetUris: Record<string, string> = {};
  for (const attachment of attachments) {
    const uri = typeof attachment.assetUri === 'string' ? attachment.assetUri.trim() : '';
    if (uri === '') continue;
    const tail = uri.split(/[?#]/u)[0]?.split('/').pop() ?? uri;
    const name = typeof attachment.name === 'string' && attachment.name !== '' ? attachment.name : tail;
    const asset: Record<string, unknown> = { slotId: name, name, uploaded: true, uri };
    if (attachment.mimeType !== undefined) asset['mimeType'] = attachment.mimeType;
    if (attachment.sizeBytes !== undefined) asset['sizeBytes'] = attachment.sizeBytes;
    assets.push(asset);
    assetUris[name] = uri;
  }
  if (assets.length === 0) return emptyBlackboard();
  return mergeBlackboard(emptyBlackboard(), [
    { kind: 'setBlackboard', assets, assetUris } as never,
  ]);
}

/** A human sentence for the operator; an English upstream error never reaches the UI verbatim. */
export function humanizeBuildError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (/[\u4e00-\u9fff]/u.test(message)) return message;
  return '模型服务调用失败，请检查模型配置或网络后重试';
}

function isAbort(error: unknown, controller: AbortController): boolean {
  if (controller.signal.aborted) return true;
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { name?: unknown }).name === 'AbortError'
  );
}

function stepCount(graph: GraphIR): number {
  return graph.nodes.filter((node) => node.nodeType === 'step').length;
}

/** Scrub a draft snapshot before it is stored: no plaintext may reach `last_valid_draft`. */
function scrubDraft(creationId: string, draft: BuildDraftSnapshot): BuildDraftSnapshot {
  return scrubRunValue(creationId, draft);
}

/**
 * Run one build job to a terminal state.
 *
 * `opts.initialRound` / `opts.initialRepair` are for `continue`: the runner keeps the persisted
 * round log and the last repair reason and hands them to a fresh {@link runBuildAgent} cycle.
 */
export async function runBuildJob(
  deps: Dependencies,
  creationId: string,
  opts: { initialRound?: number; initialRepair?: string } = {},
): Promise<void> {
  const job = await deps.buildJobs.get(creationId);
  if (job === null) return;
  if (['completed', 'stopped', 'failed', 'abandoned'].includes(job.status)) return;

  const controller = new AbortController();
  deps.buildJobs.registerAbortController(creationId, controller);

  const publish = (event: BuildEvent): Promise<number> => deps.buildEvents.append(creationId, event);

  let contentChars = 0;
  let reasoningChars = 0;
  let lastActivityAt = Date.now();
  let lastContentEmitAt = 0;
  let currentRound = opts.initialRound ?? 0;
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  const startedAt = Date.now();

  try {
    await deps.buildJobs.updateStatus(creationId, 'running', { failureReason: null, expiresAt: null });

    // --- Phase 1: read capabilities (honest, real counts) ---
    await publish({ kind: 'stage', phase: 'loading_capabilities', status: 'started' });
    const capStart = Date.now();
    const [skills, profiles] = await Promise.all([
      listSkills(deps.config.skillsRoot),
      readBrowserProfiles(deps),
    ]);
    const capDuration = Date.now() - capStart;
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

    // --- Heartbeat: 2s real-activity pulse, never a fake percentage/ETA ---
    heartbeat = setInterval(() => {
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

    const result = await runBuildAgent({
      llmGateway: deps.llmGateway,
      config: deps.config,
      graph: baseGraph,
      blackboard: baseBlackboard,
      skills,
      instruction: job.instruction,
      browserProfiles: profiles,
      signal: controller.signal,
      ...(opts.initialRound === undefined ? {} : { initialRound: opts.initialRound }),
      ...(opts.initialRepair === undefined ? {} : { initialRepair: opts.initialRepair }),
      onStage: async (phase, status, detail, durationMs) => {
        if (phase === 'drafting' && status === 'started') {
          await deps.buildJobs.updateStatus(creationId, 'drafting');
        } else if (phase === 'repairing' && status === 'started') {
          await deps.buildJobs.updateStatus(creationId, 'repairing');
          await publish({
            kind: 'repair_round',
            round: currentRound + 1,
            reason: detail ?? '正在自动修复上一轮校验问题',
          });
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
        reasoningChars += text.length;
        lastActivityAt = Date.now();
        await publish({ kind: 'reasoning_delta', text });
      },
      onDelta: async (chars) => {
        contentChars += chars;
        lastActivityAt = Date.now();
        // Throttle persisted content deltas so streaming is not slowed to the DB write rate;
        // the heartbeat still reports the honest running character count.
        const now = Date.now();
        if (now - lastContentEmitAt >= 200) {
          lastContentEmitAt = now;
          await publish({ kind: 'content_delta', chars });
        }
      },
      onDraft: async (mutations, round) => {
        currentRound = round;
        await publish({ kind: 'round_started', round });
        await publish({ kind: 'draft_ready', mutations, round });
      },
      onValidation: async (round, ok, conflicts, reason) => {
        await publish({
          kind: 'validation',
          round,
          ok,
          conflicts: conflicts.map((conflict) => scrubRunText(creationId, conflict)),
          ...(reason === undefined ? {} : { reason: scrubRunText(creationId, reason) }),
        });
      },
      onRoundResult: async (outcome) => {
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

    // --- Terminal handling ---
    if (result.status === 'completed') {
      // Anti-orphan guard: a stop/abandon that landed while the model was finishing must win —
      // never write a workflow for a job the operator killed.
      if (await shouldSkipPersistence(deps, creationId)) return;

      await publish({ kind: 'stage', phase: 'finalizing', status: 'started' });
      const mutations = result.finalMutations ?? [];
      let graph: GraphIR;
      try {
        graph = applyMutationsLenient(baseGraph, mutations).graph;
      } catch (error: unknown) {
        if (error instanceof MutationError) {
          const reason = `模型返回的方案无法应用，请调整需求后重试：${error.message}`;
          await failJob(deps, creationId, publish, reason);
          return;
        }
        throw error;
      }
      if (graph.nodes.length === 0) {
        await failJob(deps, creationId, publish, '模型没能生成可用的步骤，请补充更具体的需求后重试。');
        return;
      }

      let blackboard: BlackboardSnapshot;
      try {
        blackboard = mergeBlackboard(baseBlackboard, mutations);
      } catch (error: unknown) {
        if (error instanceof MutationError) {
          await failJob(deps, creationId, publish, `模型返回的共享设定无法应用：${error.message}`);
          return;
        }
        throw error;
      }

      // Re-check right before the write: the two statements below must not straddle a stop.
      if (await shouldSkipPersistence(deps, creationId)) return;
      const name = deriveName(job.instruction);
      await deps.workflows.create({ workspaceId: deps.config.workspaceId, graphId: job.graphId, name });
      await deps.workbench.save({
        workspaceId: deps.config.workspaceId,
        graphId: job.graphId,
        graph,
        blackboard,
        positions: {},
      });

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
        expiresAt: Date.now() + TTL_MS,
      });
      return;
    }

    if (result.status === 'paused_duplicate' || result.status === 'paused_max_rounds') {
      const reasonType = result.status === 'paused_duplicate' ? 'duplicate' : 'max_rounds';
      const reason =
        result.failureReason ??
        (reasonType === 'duplicate'
          ? '检测到相邻轮次重复的失败原因或变更集合，已暂停以免空耗轮次。'
          : '连续 3 轮自动修复仍未通过校验，已软暂停；可继续尝试修复或调整需求后重试。');
      await publish({
        kind: 'paused',
        round: Math.max(0, result.rounds - 1),
        reasonType,
        reason: scrubRunText(creationId, reason),
      });
      await deps.buildJobs.updateStatus(creationId, result.status, {
        round: Math.max(0, result.rounds - 1),
        failureReason: scrubRunText(creationId, reason),
        expiresAt: Date.now() + TTL_MS,
      });
      return;
    }

    // result.status === 'failed'
    await failJob(deps, creationId, publish, result.failureReason ?? '建流失败，请重试。');
  } catch (error: unknown) {
    if (isAbort(error, controller)) {
      const current = await deps.buildJobs.get(creationId).catch(() => null);
      // An abandon that raced the abort already put the job in `abandoned`; leave it there and
      // do not announce a `stopped` the UI never asked for.
      const abandoned = current !== null && current.status === 'abandoned';
      if (!abandoned) {
        await deps.buildJobs.updateStatus(creationId, 'stopped', {
          failureReason: '已手动停止生成',
          expiresAt: Date.now() + TTL_MS,
        });
        await publish({ kind: 'stopped' }).catch(() => undefined);
      }
      return;
    }
    const reason = humanizeBuildError(error);
    if (!/[\u4e00-\u9fff]/u.test(reason)) console.error('[build] run failed', { creationId, error });
    await failJob(deps, creationId, publish, reason).catch(() => undefined);
  } finally {
    if (heartbeat !== null) clearInterval(heartbeat);
    deps.buildJobs.releaseAbortController(creationId);
  }
}

async function failJob(
  deps: Dependencies,
  creationId: string,
  publish: (event: BuildEvent) => Promise<number>,
  reason: string,
): Promise<void> {
  await publish({ kind: 'failed', message: scrubRunText(creationId, reason) }).catch(() => undefined);
  await deps.buildJobs.updateStatus(creationId, 'failed', {
    failureReason: scrubRunText(creationId, reason),
    expiresAt: Date.now() + TTL_MS,
  });
}

async function shouldSkipPersistence(deps: Dependencies, creationId: string): Promise<boolean> {
  const current = await deps.buildJobs.get(creationId);
  if (current === null) return true;
  if (current.status === 'stopped' || current.status === 'abandoned') return true;
  return deps.buildJobs.wasAbortRequested(creationId);
}

function deriveName(instruction: string): string {
  const firstLine = instruction.trim().split('\n')[0]?.trim() ?? '';
  const name = firstLine.slice(0, 60);
  return name === '' ? '未命名工作流' : name;
}
