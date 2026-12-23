import { lowestTier, type ModelTarget, type VisionState } from '@secondloop/core';
import {
  upstreamErrorInfo,
  type ModelTransport,
  type TransportSecret,
} from './model-transport.js';

/**
 * The three-state vision probe (Issue #25 Cap1 / Issue #62 §3).
 *
 * "Can this model read images" must be answered with *evidence*, and the absence of evidence is
 * `unknown`, never `false`: a timeout, a 5xx or a 400 about an unrelated parameter says nothing
 * about vision, and recording it as "cannot read images" would permanently strip images from a
 * model that can. So only a successful answer proves `true` and only an explicit vision/`text-only`
 * rejection proves `false`; an image that was merely too large or malformed is bad input, not
 * "no vision".
 */

/** Ceiling for one probe; a settings-page test must finish while the operator is looking. */
export const VISION_PROBE_TIMEOUT_MS = 30_000;

/**
 * A 32×32 solid-colour PNG, base64.
 *
 * Deliberately larger than 1×1: several OpenAI-compatible gateways reject a 1×1 image as
 * malformed before the model ever sees it, which would look like "no vision" when it is really
 * "bad input". 32×32 is accepted by every gateway seen so far and still costs nothing.
 */
const PROBE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAJklEQVR42u3NMQ0AAAwDoEqv9KrYsQQMkB6LQCAQCAQCgUAg+BIMLd4AWwUPN68AAAAASUVORK5CYII=';

/** Text only an image-reading model can plausibly produce; used to sanity-check the answer. */
const VISION_PROBE_PROMPT = '这张图片是什么颜色？只回答颜色名称。';

/**
 * Does this error body say the model cannot read images?
 *
 * Deliberately narrow, and kept in lockstep with `isVisionUnsupportedErrorText` in
 * `@secondloop/skill-runner`'s proxy-stream: every pattern names an explicit capability
 * rejection. An image that was merely too large, malformed or unreadable (`Invalid image:
 * exceeds 5MB`, `Invalid image format/data`, a download error) is bad input, not "no vision",
 * and must never lock a multimodal model into plain-text mode.
 */
export function visionUnsupportedBody(detail: string): boolean {
  const lower = detail.toLowerCase();
  const mentionsVision = /(?:image|vision|multimodal|modality|图片|图像|视觉|看图)/u.test(lower);
  const textOnly = /text[\s_-]?only/u.test(lower);
  if (!mentionsVision && !textOnly) return false;
  const unsupported =
    /(?:unsupported|not\s+support(?:s|ed)?|doesn't\s+support|invalid[^\n]{0,25}content[\s_-]*type|unknown\s+variant[^\n]{0,80}image|only[^\n]{0,20}text|不支持(?:图片|图像|视觉|多模态)|无法识别(?:图片|图像))/u.test(
      lower,
    );
  return unsupported || textOnly;
}

/**
 * Classify a vision probe by its HTTP outcome (Issue #25 Cap1).
 *
 * - `2xx` → the model accepted an image, so it has vision.
 * - `400`/`422` whose body names an image/vision unsupported error → no vision.
 * - Everything else (an image-unrelated 400, 401/403/429/5xx, a timeout) → `unknown`,
 *   never a false negative. Network failures are handled by the caller and also map here.
 */
export function classifyVisionProbe(status: number, detail: string): VisionState {
  if (status >= 200 && status < 300) return 'true';
  if (status === 400 || status === 422) {
    return visionUnsupportedBody(detail) ? 'false' : 'unknown';
  }
  return 'unknown';
}

export interface VisionProbeOutcome {
  state: VisionState;
  message: string;
  latencyMs: number;
}

/** Map an arbitrary transport throw to a three-state verdict via its HTTP status + body. */
export function visionStateForProbeError(error: unknown): VisionProbeOutcome['state'] {
  const { statusCode, text } = upstreamErrorInfo(error);
  return classifyVisionProbe(statusCode ?? 0, text);
}

/**
 * Probe one target's image-reading ability.
 *
 * Never throws: the caller is a settings-page button, and an unclassifiable probe is a valid
 * `unknown` verdict rather than an error the operator has to interpret.
 */
export async function probeVision(
  transport: ModelTransport,
  target: ModelTarget,
  secret: TransportSecret,
): Promise<VisionProbeOutcome> {
  const startedAt = Date.now();
  try {
    let answered = false;
    for await (const frame of transport.stream(target, secret, {
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: VISION_PROBE_PROMPT },
            {
              type: 'image_url',
              image_url: { url: `data:image/png;base64,${PROBE_PNG_BASE64}` },
            },
          ],
        },
      ],
      reasoningEffort: lowestTier(target.capabilities.reasoning),
      timeoutMs: VISION_PROBE_TIMEOUT_MS,
    })) {
      if (frame.type === 'text' && frame.delta.trim() !== '') answered = true;
    }
    const latencyMs = Date.now() - startedAt;
    return answered
      ? { state: 'true', message: '模型能读取图片', latencyMs }
      : { state: 'unknown', message: '模型没有给出可用回答，无法判断看图能力', latencyMs };
  } catch (error) {
    const latencyMs = Date.now() - startedAt;
    const state = visionStateForProbeError(error);
    return state === 'false'
      ? { state, message: '模型明确拒绝图片输入（不支持看图）', latencyMs }
      : { state, message: '探测失败，看图能力未知', latencyMs };
  }
}
