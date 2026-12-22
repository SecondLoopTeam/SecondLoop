import type {
  ModelKind,
  ProviderProtocol,
  ReasoningEffort,
  VisionState,
} from '@secondloop/core';

/**
 * The small vocabulary table the model-centre screens share: protocol labels, reasoning
 * labels, context formatting and the vendor presets. Nothing here is stateful or does IO, so
 * every screen renders the same words for the same value.
 */

export const PROTOCOL_LABEL: Record<ProviderProtocol, string> = {
  openai: 'OpenAI 兼容',
  anthropic: 'Anthropic',
  gemini: 'Gemini',
};

export const PROTOCOL_OPTIONS: Array<{ value: ProviderProtocol; label: string }> = [
  { value: 'openai', label: 'OpenAI 兼容' },
  { value: 'anthropic', label: 'Anthropic' },
  { value: 'gemini', label: 'Gemini' },
];

export const KIND_LABEL: Record<ModelKind, string> = {
  llm: '语言模型',
  image: '生图模型',
  tts: '语音合成',
  asr: '语音识别',
  video: '视频模型',
};

export const REASONING_LABEL: Record<ReasoningEffort, string> = {
  default: '模型默认',
  off: '关闭',
  low: '低',
  medium: '中',
  high: '高',
};

/** The order the S1B segmented control draws the tiers in. */
export const REASONING_TIERS: ReasoningEffort[] = ['default', 'off', 'low', 'medium', 'high'];

/** The common context-length presets the drawer offers beside a free-typed number. */
export const CONTEXT_PRESETS: Array<{ label: string; value: number }> = [
  { label: '8K', value: 8_192 },
  { label: '32K', value: 32_768 },
  { label: '128K', value: 131_072 },
  { label: '200K', value: 204_800 },
  { label: '1M', value: 1_000_000 },
];

/** `1000000` → `1M`, `200000` → `200K`, `131072` → `131072`. */
export function formatContext(tokens: number | undefined): string | undefined {
  if (tokens === undefined || tokens <= 0) return undefined;
  const preset = CONTEXT_PRESETS.find((entry) => entry.value === tokens);
  if (preset !== undefined) return preset.label;
  if (tokens % 1_000_000 === 0) return `${tokens / 1_000_000}M`;
  if (tokens % 1_000 === 0) return `${tokens / 1_000}K`;
  return `${tokens}`;
}

export const VISION_LABEL: Record<VisionState, string> = {
  true: '支持图片输入',
  false: '不支持图片',
  unknown: '识图待确认',
};

/**
 * Render a model's internal `reasoning.floorNote` marker as plain Chinese.
 *
 * The catalogue stores a compact token (`gemini-pro-min-128`, `gpt-5-minimal`) rather than a
 * sentence, so the drawer must not echo it verbatim. Unknown values are shown as-is so a new
 * marker still reaches the operator instead of disappearing.
 */
export function describeFloorNote(note: string): string {
  if (note === 'gemini-pro-min-128') return '该模型最低需 128 tokens 思考，无法完全关闭';
  if (note === 'gpt-5-minimal') return '该模型不支持关闭思考，最低为 minimal 档';
  return note;
}

export interface ProviderPreset {
  id: string;
  label: string;
  protocol: ProviderProtocol;
  baseUrl: string;
}

/** The one-click vendor presets the add-provider form offers. Base URL and protocol only. */
export const PROVIDER_PRESETS: ProviderPreset[] = [
  { id: 'openai', label: 'OpenAI 官方', protocol: 'openai', baseUrl: 'https://api.openai.com/v1' },
  {
    id: 'anthropic',
    label: 'Anthropic 官方',
    protocol: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
  },
  {
    id: 'gemini',
    label: 'Google Gemini',
    protocol: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com',
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    protocol: 'openai',
    baseUrl: 'https://openrouter.ai/api/v1',
  },
  {
    id: 'ollama',
    label: 'Ollama 本地',
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:11434/v1',
  },
];

/** A model kind can only be an image model when its protocol can actually generate images. */
export function imageSupportedByProtocol(protocol: ProviderProtocol): boolean {
  return protocol !== 'anthropic';
}
