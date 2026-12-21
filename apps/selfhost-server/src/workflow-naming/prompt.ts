import { truncateToCellWidth } from './width.js';

/**
 * Prompt construction for workflow auto-naming (Issue #41).
 *
 * The model returns a short title in the primary language of the user's requirement text. Only
 * attachment names and short summaries are sent — never attachment bodies — so the prompt stays
 * small and cannot leak a full file into the naming call.
 */
export type NamingLanguage = 'zh' | 'en';

export interface NamingPromptAttachment {
  name?: string;
  summary?: string;
  mimeType?: string;
}

export interface NamingPrompt {
  system: string;
  user: string;
}

const MAX_ATTACHMENT_TEXT_CELLS = 80;

/**
 * Classify the dominant language of a requirement text by Han vs Latin character counts.
 * Ties, empty text, punctuation/emoji-only and other scripts fall to `'en'`.
 */
export function detectPrimaryLanguage(text: string): NamingLanguage {
  const han = (text.match(/\p{Script=Han}/gu) ?? []).length;
  const latin = (text.match(/\p{Script=Latin}/gu) ?? []).length;
  return han > latin ? 'zh' : 'en';
}

function oneLine(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

function clampAttachmentText(text: string): string {
  return truncateToCellWidth(oneLine(text), MAX_ATTACHMENT_TEXT_CELLS);
}

function formatAttachment(attachment: NamingPromptAttachment): string | null {
  if (typeof attachment !== 'object' || attachment === null) return null;
  const name = typeof attachment.name === 'string' ? clampAttachmentText(attachment.name) : '';
  const summary =
    typeof attachment.summary === 'string' ? clampAttachmentText(attachment.summary) : '';
  if (name === '' && summary === '') return null;
  if (summary === '') return `- ${name}`;
  if (name === '') return `- ${summary}`;
  return `- ${name}：${summary}`;
}

export function buildNamingPrompt(
  instruction: string,
  attachments: readonly NamingPromptAttachment[] = [],
): NamingPrompt {
  const lang = detectPrimaryLanguage(instruction);
  const languageLine =
    lang === 'zh'
      ? '输出语言：简体中文（与用户需求文本的主语言一致）。'
      : 'Output language: English (match the primary language of the user requirement text).';

  const system = [
    '你是工作流命名助手。根据用户需求文本与附件名称/摘要，生成一个精炼的短标题。',
    languageLine,
    '要求：',
    '- 使用与用户需求文本相同的主语言。',
    '- 中文不超过 14 个汉字，英文不超过 28 个字符，中英混排视觉宽度不超过 28 格。',
    '- 只输出名称本身，不要加引号、标点、序号、前缀或任何解释。',
  ].join('\n');

  const parts = [`需求：\n${instruction.trim()}`];
  const list = Array.isArray(attachments) ? attachments : [];
  const lines = list
    .map(formatAttachment)
    .filter((line): line is string => line !== null);
  if (lines.length > 0) parts.push(`附件：\n${lines.join('\n')}`);

  return { system, user: parts.join('\n\n') };
}
