/**
 * Render the model allow-list for the main agent's system prompt (Issue #62, frozen for #63).
 *
 * This is a pure text projector: the agent needs to know what models exist and what they are
 * good for, never where they live or how they are authenticated. The output is asserted to
 * contain no `apiKey`, `baseUrl` or `http` — the structural separation from credentials is the
 * whole point of a projection rather than passing the raw {@link ModelTarget}.
 */
import { REASONING_TIER_LABEL } from './reasoning-registry.js';
import type { ModelDescriptor, ModelKind, ModelTarget, VisionState } from './types.js';

/** Which models are the workspace defaults, for the "default" markers in the rendered text. */
export interface DescribeDefaults {
  llmModelId?: string;
  imageModelId?: string;
  ttsModelId?: string;
  asrModelId?: string;
  videoModelId?: string;
}

const KIND_LABEL: Record<ModelKind, string> = {
  llm: '语言模型',
  image: '生图模型',
  tts: '语音合成',
  asr: '语音识别',
  video: '视频模型',
};

function visionLabel(vision: VisionState): string {
  if (vision === 'true') return '支持';
  if (vision === 'false') return '不支持';
  return '未知';
}

function yesNo(value: boolean): string {
  return value ? '是' : '否';
}

function isDefaultFor(kind: ModelKind, modelId: string, defaults: DescribeDefaults): boolean {
  switch (kind) {
    case 'llm':
      return defaults.llmModelId === modelId;
    case 'image':
      return defaults.imageModelId === modelId;
    case 'tts':
      return defaults.ttsModelId === modelId;
    case 'asr':
      return defaults.asrModelId === modelId;
    case 'video':
      return defaults.videoModelId === modelId;
  }
}

/** One model's capability summary, purpose note and default marker. */
function describeOne(
  target: ModelTarget | ModelDescriptor,
  defaults: DescribeDefaults,
): string {
  const caps = target.capabilities;
  const parts: string[] = [
    `${target.displayName}（wire 名 ${target.modelKey}）`,
    `类型 ${KIND_LABEL[target.kind]}`,
    `渠道 ${target.providerName}`,
    `看图 ${visionLabel(caps.vision)}`,
    `工具调用 ${yesNo(caps.toolCall)}`,
  ];
  if (caps.reasoning.supported && caps.reasoning.tiers.length > 0) {
    parts.push(`思考档位 ${caps.reasoning.tiers.map((tier) => REASONING_TIER_LABEL[tier]).join('/')}`);
  } else {
    parts.push('无思考档位');
  }
  if (caps.contextWindow !== undefined) {
    parts.push(`上下文 ${caps.contextWindow} tokens`);
  }
  const purposeNote = 'purposeNote' in target ? target.purposeNote : undefined;
  if (purposeNote !== undefined && purposeNote !== '') {
    parts.push(`用途：${purposeNote}`);
  }
  if (isDefaultFor(target.kind, target.modelId, defaults)) {
    parts.push('（默认）');
  }
  const enabled = 'enabled' in target ? target.enabled : true;
  if (!enabled) parts.push('（已停用）');
  return `- ${parts.join('；')}`;
}

/**
 * Render the catalog as a multi-line block, one line per model.
 *
 * `targets` may be {@link ModelTarget} (resolved) or {@link ModelDescriptor} (projection); both
 * carry the same display metadata but neither carries credentials, so the output is safe to
 * inject verbatim. When `defaults` is omitted, no default markers are rendered.
 */
export function describeModelCatalog(
  targets: (ModelTarget | ModelDescriptor)[],
  defaults: DescribeDefaults = {},
): string {
  const lines: string[] = ['可用模型列表：'];
  if (targets.length === 0) {
    lines.push('- （当前没有可用模型）');
    return lines.join('\n');
  }
  for (const target of targets) {
    lines.push(describeOne(target, defaults));
  }
  return lines.join('\n');
}
