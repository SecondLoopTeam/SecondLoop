import { Hono } from 'hono';
import type {
  InteractionAnswerV1,
  InteractionCardRecord,
  InteractionCardScope,
  InteractionCardStatus,
  InteractionCardView,
} from '@secondloop/core';
import {
  validateInteractionAnswer,
  validateInteractionCard,
} from '@secondloop/core';
import { scrubRunText, scrubRunValue } from '@secondloop/adapters-selfhost';
import type { Dependencies } from './deps.js';
import { SkillFixApplyError } from './step-fix-apply.js';

/**
 * Issue #95 WP1: the interaction-card REST surface.
 *
 * A card is created by the chat agent (or, in WP2, the single-step diagnosis runner) and lives in
 * `agent_interaction_cards`; the browser only ever lists what is pending and responds to it. Every
 * card payload is re-validated on the way out (`validateInteractionCard`) so an old/hand-edited row
 * can never render, and every stored field is scrubbed with the same registry the runner uses.
 *
 * `scope='chat'` respond is fully implemented here (validate → CAS → settle → `chat_resume`).
 * `scope='step_edit'` respond defers to the injected {@link StepEditInteractionResponder} seam
 * (WP2): without it the route answers `step_edit_handler_unavailable` rather than crashing.
 */

const VALID_QUERY_STATUSES: readonly string[] = [
  'pending',
  'submitting',
  'answered',
  'applied',
  'skipped',
  'superseded',
  'expired',
  'active',
  'all',
];

/** Scrub scope key for a card (interaction cards are not per-run; the id is a stable scope). */
function scrubScope(record: InteractionCardRecord): string {
  return `interaction:${record.id}`;
}

function answersEqual(a: InteractionAnswerV1 | null, b: InteractionAnswerV1): boolean {
  if (a === null) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Map a step-edit seam failure to its HTTP status + a human body (review P2-a).
 *
 * The WP2 seam throws {@link SkillFixApplyError} with an explicit `httpStatus` (400/409/422) and a
 * Chinese `message` that is already safe to show; an unexpected error stays a generic 500. Either
 * way the raw error/stack never reaches the client — only the curated `code`, `message` and the
 * optional structured gate failures are surfaced.
 */
function stepEditErrorResponse(
  error: unknown,
  fallbackMessage: string,
): { status: 400 | 404 | 409 | 422 | 500; body: Record<string, unknown> } {
  if (error instanceof SkillFixApplyError) {
    return {
      status: error.httpStatus,
      body: {
        error: error.code,
        message: error.message,
        ...(error.details?.failures === undefined ? {} : { failures: error.details.failures }),
        ...(error.details?.currentRevision === undefined
          ? {}
          : { currentRevision: error.details.currentRevision }),
      },
    };
  }
  return { status: 500, body: { error: 'step_edit_handler_failed', message: fallbackMessage } };
}

/** Project a persisted record into the public view, re-validating the payload on the way out. */
function toView(record: InteractionCardRecord): InteractionCardView {
  const validation = validateInteractionCard(record.payload);
  const base: InteractionCardView = {
    id: record.id,
    graphId: record.graphId,
    scope: record.scope,
    kind: record.kind,
    version: record.version,
    status: record.status,
    response: record.response,
    answerSummary:
      record.answerSummary === null ? null : scrubRunText(scrubScope(record), record.answerSummary),
    nodeId: record.nodeId,
    taskId: record.taskId,
    runId: record.runId,
    errorMessage: record.errorMessage,
    consumedAt: record.consumedAt,
    submittingAt: record.submittingAt,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
  // A payload that no longer validates (old data / hand edit) is NOT sent down; the caller still
  // gets the status/identity so the UI can render a mild "此卡片已失效，请重新提问" fallback.
  return validation.ok ? { ...base, card: validation.card } : base;
}

export function createInteractionCardRoutes(deps: Dependencies): Hono {
  const api = new Hono();

  const requireIdentity = async (context: {
    req: { raw: Request };
    json: (body: unknown, status?: 400 | 401 | 403 | 404 | 409 | 500 | 501) => Response;
  }) => {
    const identity = await deps.auth.verifyRequest(context.req.raw);
    if (identity === null) {
      return { identity: null, response: context.json({ error: 'unauthorized' }, 401) };
    }
    return { identity, response: null };
  };

  api.get('/workbench/interaction-cards', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const interactionCards = deps.interactionCards;
    if (interactionCards === undefined) {
      return c.json({ error: 'interaction_unavailable', message: '交互卡片功能暂不可用。' }, 501);
    }

    const graphId = (c.req.query('graphId') ?? '').trim();
    const taskId = (c.req.query('taskId') ?? '').trim();
    if (graphId === '' && taskId === '') {
      return c.json(
        { error: 'graph_or_task_required', message: '请提供 graphId 或 taskId。' },
        400,
      );
    }

    const scopeRaw = c.req.query('scope');
    let scope: InteractionCardScope | undefined;
    if (scopeRaw !== undefined && scopeRaw !== '') {
      if (scopeRaw !== 'chat' && scopeRaw !== 'step_edit') {
        return c.json({ error: 'invalid_scope', message: 'scope 只能是 chat 或 step_edit。' }, 400);
      }
      scope = scopeRaw;
    }

    const statusRaw = c.req.query('status');
    let status: InteractionCardStatus | 'active' | 'all' | undefined;
    if (statusRaw !== undefined && statusRaw !== '') {
      if (!VALID_QUERY_STATUSES.includes(statusRaw)) {
        return c.json({ error: 'invalid_status', message: 'status 取值不合法。' }, 400);
      }
      status = statusRaw as InteractionCardStatus | 'active' | 'all';
    }

    const conversationKeyRaw = c.req.query('conversationKey');
    const conversationKey =
      conversationKeyRaw !== undefined && conversationKeyRaw !== '' ? conversationKeyRaw : undefined;

    const limitRaw = c.req.query('limit');
    let limit: number | undefined;
    if (limitRaw !== undefined && limitRaw !== '') {
      const parsed = Number.parseInt(limitRaw, 10);
      if (Number.isFinite(parsed)) limit = parsed;
    }

    const records = await interactionCards.list({
      workspaceId: deps.config.workspaceId,
      ...(graphId === '' ? {} : { graphId }),
      ...(taskId === '' ? {} : { taskId }),
      ...(scope === undefined ? {} : { scope }),
      ...(conversationKey === undefined ? {} : { conversationKey }),
      ...(status === undefined ? {} : { status }),
      ...(limit === undefined ? {} : { limit }),
    });
    return c.json({ cards: records.map((record) => toView(record)) });
  });

  api.post('/workbench/interaction-cards/:id/respond', async (c) => {
    const guard = await requireIdentity(c);
    if (guard.response !== null) return guard.response;

    const interactionCards = deps.interactionCards;
    if (interactionCards === undefined) {
      return c.json({ error: 'interaction_unavailable', message: '交互卡片功能暂不可用。' }, 501);
    }

    const id = c.req.param('id');
    const card = await interactionCards.load(deps.config.workspaceId, id);
    // Cross-workspace and absent are indistinguishable: never leak that an id exists.
    if (card === null) {
      return c.json({ error: 'not_found', message: '交互卡片不存在或无权访问。' }, 404);
    }

    const body = (await c.req.json().catch(() => null)) as
      | { answer?: unknown; skip?: unknown }
      | null;
    if (body === null) {
      return c.json({ error: 'invalid_body', message: '请求体必须是 JSON 对象。' }, 400);
    }

    const nowMs = Date.now();

    // P2-4: never trust a persisted payload's structure for answer validation — a hand-edited or
    // pre-migration row could otherwise make `validateInteractionAnswer` throw and become a 500.
    const payloadValidation = validateInteractionCard(card.payload);
    if (!payloadValidation.ok) {
      return c.json(
        { error: 'interaction_invalid_payload', message: '该卡片已失效，请重新提问。' },
        409,
      );
    }
    const payload = payloadValidation.card;

    // ---- Universal skip ----
    if (body.skip === true) {
      if (card.status === 'skipped') {
        return c.json({ ok: true, replayed: true, card: toView(card) });
      }
      if (card.status !== 'pending' && card.status !== 'submitting') {
        return c.json(
          { error: 'interaction_already_settled', message: '该卡片已处理，无法再次跳过。' },
          409,
        );
      }

      // P1-1: a `scope='step_edit'` skip MUST go through the seam so WP2 can move the bound task
      // (awaiting_input→stopped for a direction card, keep ready for a diff card) and release the
      // single-active slot. Silently skipping the card would strand the task. WP1 sets the card
      // `skipped` only after the seam succeeds; without a seam it reverts to pending + 501.
      if (card.scope === 'step_edit') {
        const responder = deps.stepEditInteractionResponder;
        if (responder === undefined) {
          if (card.status === 'submitting') {
            await interactionCards
              .revertToPending(id, '该步骤编辑交互处理暂不可用，请稍后重试。', nowMs)
              .catch(() => undefined);
          }
          return c.json(
            {
              error: 'step_edit_handler_unavailable',
              message: '该步骤编辑交互处理暂不可用，请稍后重试。',
            },
            501,
          );
        }
        // Claim `pending → submitting` so exactly one skip runs the seam; a stale `submitting`
        // lease is accepted as-is (a human may be retrying a prior crashed attempt).
        let claimed = card;
        if (card.status === 'pending') {
          const acquired = await interactionCards.claimForSubmit(id, nowMs);
          if (acquired === null) {
            const current = await interactionCards.load(deps.config.workspaceId, id);
            if (current !== null && current.status === 'skipped') {
              return c.json({ ok: true, replayed: true, card: toView(current) });
            }
            return c.json(
              { error: 'interaction_already_settled', message: '该卡片刚刚已被处理，请刷新。' },
              409,
            );
          }
          claimed = acquired;
        }
        try {
          await responder({
            workspaceId: deps.config.workspaceId,
            action: 'skip',
            cardId: id,
            taskId: claimed.taskId,
            scope: 'step_edit',
            card: claimed,
            nowMs,
          });
        } catch (error: unknown) {
          const mapped = stepEditErrorResponse(error, '处理跳过时出错，请稍后重试。');
          await interactionCards
            .revertToPending(id, String(mapped.body['message']), nowMs)
            .catch(() => undefined);
          console.error('[interaction-card] step_edit skip responder failed', {
            id,
            error: error instanceof Error ? error.message : String(error),
          });
          return c.json(mapped.body, mapped.status);
        }
        const skipped = await interactionCards.skip(id, nowMs);
        if (skipped === null) {
          const current = await interactionCards.load(deps.config.workspaceId, id);
          if (current !== null) return c.json({ ok: true, card: toView(current) });
          return c.json(
            { error: 'interaction_already_settled', message: '该卡片刚刚已被处理，请刷新。' },
            409,
          );
        }
        return c.json({ ok: true, card: toView(skipped) });
      }

      // chat: keep the original universal-skip behaviour.
      const skipped = await interactionCards.skip(id, nowMs);
      if (skipped === null) {
        const current = await interactionCards.load(deps.config.workspaceId, id);
        if (current !== null && current.status === 'skipped') {
          return c.json({ ok: true, replayed: true, card: toView(current) });
        }
        return c.json(
          { error: 'interaction_already_settled', message: '该卡片刚刚已被处理，请刷新。' },
          409,
        );
      }
      return c.json({ ok: true, card: toView(skipped) });
    }

    if (body.answer === undefined) {
      return c.json({ error: 'invalid_request', message: '请提供 answer 或 skip:true。' }, 400);
    }

    // Validate the answer against the (re-validated) card before touching any state.
    const validation = validateInteractionAnswer(payload, body.answer);
    if (!validation.ok) {
      return c.json(
        {
          error: 'invalid_answer',
          message: '作答不合法，请检查后重试。',
          issues: validation.issues,
        },
        400,
      );
    }
    const answer = validation.answer;

    // Terminal / in-flight states: idempotent replay for the same answer, otherwise a 409.
    if (
      card.status === 'answered' ||
      card.status === 'applied' ||
      card.status === 'skipped' ||
      card.status === 'superseded' ||
      card.status === 'expired'
    ) {
      if ((card.status === 'answered' || card.status === 'applied') && answersEqual(card.response, answer)) {
        return c.json({
          ok: true,
          replayed: true,
          card: toView(card),
          ...(card.scope === 'chat'
            ? { continuation: { kind: 'chat_resume' as const, interactionId: card.id } }
            : {}),
        });
      }
      return c.json(
        { error: 'interaction_already_settled', message: '该卡片已处理，无法重复提交。' },
        409,
      );
    }
    if (card.status === 'submitting') {
      return c.json(
        { error: 'interaction_submitting', message: '该卡片正在提交中，请稍候。' },
        409,
      );
    }
    if (card.status !== 'pending') {
      return c.json({ error: 'interaction_not_pending', message: '该卡片当前不可作答。' }, 409);
    }

    // CAS pending → submitting.
    const claimed = await interactionCards.claimForSubmit(id, nowMs);
    if (claimed === null) {
      const current = await interactionCards.load(deps.config.workspaceId, id);
      if (current !== null && current.status === 'submitting') {
        return c.json(
          { error: 'interaction_submitting', message: '该卡片正在提交中，请稍候。' },
          409,
        );
      }
      if (current !== null && (current.status === 'answered' || current.status === 'applied')) {
        return c.json(
          { error: 'interaction_already_settled', message: '该卡片已被处理。' },
          409,
        );
      }
      return c.json({ error: 'interaction_not_pending', message: '该卡片当前不可作答。' }, 409);
    }

    if (claimed.scope === 'chat') {
      const summary = scrubRunText(scrubScope(claimed), validation.summary);
      const scrubbedAnswer = scrubRunValue(scrubScope(claimed), answer);
      const settled = await interactionCards.settleAnswer(
        id,
        { response: scrubbedAnswer, answerSummary: summary },
        nowMs,
      );
      if (settled === null) {
        return c.json(
          { error: 'interaction_already_settled', message: '该卡片刚刚已被处理，请刷新。' },
          409,
        );
      }
      return c.json({
        ok: true,
        card: toView(settled),
        continuation: { kind: 'chat_resume' as const, interactionId: id },
      });
    }

    // ---- scope='step_edit' → WP2 seam ----
    const responder = deps.stepEditInteractionResponder;
    if (responder === undefined) {
      // Put the card back so a retry after WP2 is wired can still be answered cleanly.
      await interactionCards
        .revertToPending(id, '该步骤编辑交互处理暂不可用，请稍后重试。', nowMs)
        .catch(() => undefined);
      return c.json(
        { error: 'step_edit_handler_unavailable', message: '该步骤编辑交互处理暂不可用，请稍后重试。' },
        501,
      );
    }

    let result: Awaited<ReturnType<typeof responder>>;
    try {
      result = await responder({
        workspaceId: deps.config.workspaceId,
        action: 'answer',
        cardId: id,
        taskId: claimed.taskId,
        scope: 'step_edit',
        answer,
        card: claimed,
        nowMs,
      });
    } catch (error: unknown) {
      const mapped = stepEditErrorResponse(error, '处理作答时出错，请稍后重试。');
      await interactionCards
        .revertToPending(id, String(mapped.body['message']), nowMs)
        .catch(() => undefined);
      console.error('[interaction-card] step_edit responder failed', {
        id,
        error: error instanceof Error ? error.message : String(error),
      });
      return c.json(mapped.body, mapped.status);
    }

    const finalCard = await interactionCards.load(deps.config.workspaceId, id);
    const view = toView(finalCard ?? claimed);
    return c.json({
      ok: true,
      card: view,
      ...(result.result === undefined ? {} : { result: result.result }),
      ...(finalCard !== null &&
      finalCard.taskId !== null &&
      (finalCard.status === 'applied' || finalCard.status === 'answered')
        ? { continuation: { kind: 'step_edit_resume' as const, taskId: finalCard.taskId } }
        : {}),
    });
  });

  return api;
}
