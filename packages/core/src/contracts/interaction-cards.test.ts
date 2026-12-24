import { describe, expect, it } from 'vitest';
import {
  INTERACTION_CARD_MAX_BYTES,
  INTERACTION_CARD_PARSE_ERROR,
  parseInteractionCardCandidate,
  summarizeInteractionAnswer,
  validateInteractionAnswer,
  validateInteractionCard,
} from './interaction-cards.js';
import type { InteractionCardV1 } from './interaction-cards.js';

const single: InteractionCardV1 = {
  version: 1,
  kind: 'single_choice',
  title: '选择修复方向',
  description: '请选择一个方向，我会据此修改技能。',
  allowOther: true,
  options: [
    { id: 'fix-fields', label: '修改提取字段规则', description: '调整返回字段', recommended: true },
    { id: 'fix-script', label: '修改伴随脚本' },
  ],
};

const multi: InteractionCardV1 = {
  version: 1,
  kind: 'multi_choice',
  title: '选择要保留的字段',
  options: [
    { id: 'likes', label: '点赞数' },
    { id: 'title', label: '标题' },
    { id: 'author', label: '作者' },
  ],
  minSelect: 1,
  maxSelect: 2,
};

const confirm: InteractionCardV1 = {
  version: 1,
  kind: 'confirm',
  title: '确认删除该步骤？',
  tone: 'danger',
};

const miniForm: InteractionCardV1 = {
  version: 1,
  kind: 'mini_form',
  title: '填写参数',
  fields: [
    { id: 'count', label: '数量', type: 'short_text', required: true, maxLength: 10 },
    { id: 'enabled', label: '启用', type: 'switch' },
    {
      id: 'mode',
      label: '模式',
      type: 'select',
      options: [
        { value: 'fast', label: '快速' },
        { value: 'deep', label: '深入' },
      ],
    },
  ],
};

const diff: InteractionCardV1 = {
  version: 1,
  kind: 'skill_diff_confirm',
  title: '技能改动确认',
  nodeId: 'node-1',
  stepLabel: '提取点赞',
  reason: '修正 frontmatter 字段类型',
  diff: {
    files: [
      { path: 'SKILL.md', change: 'modified', beforeExcerpt: 'a', afterExcerpt: 'b', byteDelta: 1 },
      { path: 'scripts/normalize.mjs', change: 'added', afterExcerpt: 'console.log(1)', byteDelta: 14 },
    ],
  },
  actions: ['apply_and_rerun', 'apply_only', 'discuss', 'skip'],
  defaultAction: 'apply_and_rerun',
};

function okCard(raw: unknown): InteractionCardV1 {
  const result = validateInteractionCard(raw);
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('unreachable');
  return result.card;
}

describe('validateInteractionCard', () => {
  it('accepts all five card kinds (golden samples)', () => {
    expect(okCard(single).kind).toBe('single_choice');
    expect(okCard(multi).kind).toBe('multi_choice');
    expect(okCard(confirm).kind).toBe('confirm');
    expect(okCard(miniForm).kind).toBe('mini_form');
    expect(okCard(diff).kind).toBe('skill_diff_confirm');
  });

  it('rejects an unknown kind and unknown version as unrecoverable', () => {
    const unknownKind = validateInteractionCard({ version: 1, kind: 'rating', title: 'x' });
    expect(unknownKind).toMatchObject({ ok: false, recoverable: false });
    const unknownVersion = validateInteractionCard({ version: 2, kind: 'confirm', title: 'x' });
    expect(unknownVersion).toMatchObject({ ok: false, recoverable: false });
  });

  it('rejects a non-object payload', () => {
    const result = validateInteractionCard('oops');
    expect(result).toMatchObject({ ok: false, recoverable: true });
  });

  it('enforces option count boundaries (single 2..5, multi 2..8)', () => {
    const oneOption = validateInteractionCard({
      version: 1,
      kind: 'single_choice',
      title: 'x',
      options: [{ id: 'a', label: 'A' }],
    });
    expect(oneOption.ok).toBe(false);

    const sixSingle = validateInteractionCard({
      version: 1,
      kind: 'single_choice',
      title: 'x',
      options: Array.from({ length: 6 }, (_, i) => ({ id: `o${i}`, label: `选项${i}` })),
    });
    expect(sixSingle).toMatchObject({ ok: false, recoverable: false });
  });

  it('enforces title length (80 ok, 81 rejected) and text limits', () => {
    expect(validateInteractionCard({ ...confirm, title: 'a'.repeat(80) }).ok).toBe(true);
    const tooLongTitle = validateInteractionCard({ ...confirm, title: 'a'.repeat(81) });
    expect(tooLongTitle).toMatchObject({ ok: false, recoverable: false });
  });

  it('enforces mini_form field count (0 rejected, 6 rejected)', () => {
    expect(validateInteractionCard({ ...miniForm, fields: [] }).ok).toBe(false);
    const sixFields = validateInteractionCard({
      ...miniForm,
      fields: Array.from({ length: 6 }, (_, i) => ({ id: `f${i}`, label: `字段${i}`, type: 'short_text' })),
    });
    expect(sixFields).toMatchObject({ ok: false, recoverable: false });
  });

  it('rejects a card whose serialized size exceeds 32 KiB', () => {
    const huge = validateInteractionCard({
      version: 1,
      kind: 'confirm',
      title: 'x',
      description: 'a'.repeat(INTERACTION_CARD_MAX_BYTES + 1),
    });
    expect(huge).toMatchObject({ ok: false, recoverable: false });
  });

  it('rejects unknown inner keys as recoverable', () => {
    const result = validateInteractionCard({
      version: 1,
      kind: 'confirm',
      title: 'x',
      bogus: 'nope',
    });
    expect(result).toMatchObject({ ok: false, recoverable: true });
  });

  it('rejects XSS / URL / control-character payloads', () => {
    for (const payload of ['<script>alert(1)</script>', '"><img onerror=alert(1)>', 'javascript:alert(1)']) {
      const result = validateInteractionCard({ version: 1, kind: 'confirm', title: payload });
      expect(result).toMatchObject({ ok: false, recoverable: false });
    }
    const control = validateInteractionCard({ version: 1, kind: 'confirm', title: 'a\u0000b' });
    expect(control).toMatchObject({ ok: false, recoverable: false });
  });

  it('accepts scheme words inside plain prose and skill-diff excerpts (not a URL field)', () => {
    const result = validateInteractionCard({
      ...diff,
      reason: '避免在技能文案里使用 javascript: 或 data: 开头的链接',
      diff: {
        files: [
          {
            path: 'SKILL.md',
            change: 'modified',
            beforeExcerpt: 'Never open javascript: or data: URLs.',
            afterExcerpt: '不要使用 javascript: 或 data: 链接；仅用 https 页面。',
          },
        ],
      },
    });
    expect(result.ok).toBe(true);
  });

  it('still rejects values that start with a dangerous URL scheme (trimmed, case-insensitive)', () => {
    for (const payload of [
      'javascript:alert(1)',
      '  JAVASCRIPT:alert(1)',
      'data:text/html,<h1>x</h1>',
      'vbscript:msgbox(1)',
    ]) {
      const result = validateInteractionCard({ version: 1, kind: 'confirm', title: payload });
      expect(result).toMatchObject({ ok: false, recoverable: false });
    }
  });

  it('rejects non-safe skill_diff paths', () => {
    const bad = validateInteractionCard({
      ...diff,
      diff: { files: [{ path: '../etc/passwd', change: 'added' }] },
    });
    expect(bad.ok).toBe(false);
  });
});

describe('validateInteractionAnswer', () => {
  it('validates single_choice optionId and other', () => {
    const card = okCard(single);
    const chosen = validateInteractionAnswer(card, { kind: 'single_choice', optionId: 'fix-fields' });
    expect(chosen.ok).toBe(true);
    const other = validateInteractionAnswer(card, { kind: 'single_choice', other: '其它方案' });
    expect(other.ok).toBe(true);
    const empty = validateInteractionAnswer(card, { kind: 'single_choice' });
    expect(empty.ok).toBe(false);
    const unknownOption = validateInteractionAnswer(card, { kind: 'single_choice', optionId: 'nope' });
    expect(unknownOption.ok).toBe(false);
  });

  it('rejects other when the card does not allow it', () => {
    const card = okCard(multi);
    const result = validateInteractionAnswer(card, { kind: 'multi_choice', optionIds: ['likes'], other: 'x' });
    expect(result.ok).toBe(false);
  });

  it('validates multi_choice min/max and dedupe', () => {
    const card = okCard(multi);
    expect(validateInteractionAnswer(card, { kind: 'multi_choice', optionIds: ['likes', 'title'] }).ok).toBe(true);
    expect(validateInteractionAnswer(card, { kind: 'multi_choice', optionIds: [] }).ok).toBe(false);
    expect(
      validateInteractionAnswer(card, { kind: 'multi_choice', optionIds: ['likes', 'title', 'author'] }).ok,
    ).toBe(false);
    expect(validateInteractionAnswer(card, { kind: 'multi_choice', optionIds: ['likes', 'likes'] }).ok).toBe(true);
  });

  it('accepts only confirm|cancel for confirm cards', () => {
    const card = okCard(confirm);
    expect(validateInteractionAnswer(card, { kind: 'confirm', action: 'confirm' }).ok).toBe(true);
    expect(validateInteractionAnswer(card, { kind: 'confirm', action: 'maybe' }).ok).toBe(false);
  });

  it('validates mini_form values (required, select, switch, unknown keys)', () => {
    const card = okCard(miniForm);
    const good = validateInteractionAnswer(card, {
      kind: 'mini_form',
      values: { count: '3', enabled: true, mode: 'fast' },
    });
    expect(good.ok).toBe(true);
    expect(validateInteractionAnswer(card, { kind: 'mini_form', values: {} }).ok).toBe(false);
    expect(
      validateInteractionAnswer(card, { kind: 'mini_form', values: { count: '3', mode: 'nope' } }).ok,
    ).toBe(false);
    expect(
      validateInteractionAnswer(card, { kind: 'mini_form', values: { count: '3', enroll: true } }).ok,
    ).toBe(false);
  });

  it('rejects a skill_diff action outside the card whitelist but always allows skip', () => {
    const card = okCard(diff);
    expect(validateInteractionAnswer(card, { kind: 'skill_diff_confirm', action: 'apply_only' }).ok).toBe(true);
    expect(validateInteractionAnswer(card, { kind: 'skill_diff_confirm', action: 'skip' }).ok).toBe(true);
    expect(validateInteractionAnswer(card, { kind: 'skill_diff_confirm', action: 'apply_magic' }).ok).toBe(false);
  });

  it('produces a deterministic Chinese summary (golden)', () => {
    const card = okCard(single);
    expect(summarizeInteractionAnswer(card, { kind: 'single_choice', optionId: 'fix-fields' })).toBe(
      '已选择：修改提取字段规则',
    );
    const withOther = summarizeInteractionAnswer(card, {
      kind: 'single_choice',
      optionId: 'fix-script',
      other: '仅统计近 30 天',
    });
    expect(withOther).toBe('已选择：修改伴随脚本；补充：仅统计近 30 天');
  });
});

describe('parseInteractionCardCandidate', () => {
  it('returns objects unchanged', () => {
    const value = { a: 1 };
    expect(parseInteractionCardCandidate(value)).toBe(value);
  });

  it('strips a ```json code fence and parses the JSON', () => {
    const text = '```json\n{"version":1,"kind":"confirm","title":"x"}\n```';
    expect(parseInteractionCardCandidate(text)).toEqual({ version: 1, kind: 'confirm', title: 'x' });
  });

  it('returns a fixed Chinese hint on malformed JSON without leaking the raw error', () => {
    const parsed = parseInteractionCardCandidate('{ not valid json ');
    expect(parsed).toBe(INTERACTION_CARD_PARSE_ERROR);
    expect(String(parsed)).not.toContain('Unexpected');
  });
});

describe('validateInteractionCard · review P2 hardening', () => {
  it('rejects a missing version (not silently coerced to V1)', () => {
    const result = validateInteractionCard({ kind: 'confirm', title: 'x' });
    expect(result).toMatchObject({ ok: false, recoverable: false });
  });

  it('rejects control characters including carriage return', () => {
    const result = validateInteractionCard({ version: 1, kind: 'confirm', title: 'a\rb' });
    expect(result).toMatchObject({ ok: false, recoverable: false });
  });

  it('treats explicitly empty optional text as absent', () => {
    const result = validateInteractionCard({
      version: 1,
      kind: 'confirm',
      title: 'x',
      description: '',
      confirmLabel: '',
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.card.description).toBeUndefined();
      expect(result.card.kind === 'confirm' ? result.card.confirmLabel : 'wrong').toBeUndefined();
    }
  });

  it('rejects nesting deeper than 6 levels', () => {
    const deep = { version: 1, kind: 'confirm', title: 'x', junk: { a: { b: { c: { d: { e: { f: 1 } } } } } } };
    const result = validateInteractionCard(deep);
    expect(result).toMatchObject({ ok: false, recoverable: false });
  });

  it('rejects extensions larger than 2 KiB', () => {
    const result = validateInteractionCard({
      version: 1,
      kind: 'confirm',
      title: 'x',
      extensions: { blob: 'a'.repeat(3 * 1024) },
    });
    expect(result).toMatchObject({ ok: false, recoverable: false });
  });

  it('rejects non-scalar extensions values', () => {
    const result = validateInteractionCard({
      version: 1,
      kind: 'confirm',
      title: 'x',
      extensions: { nested: { a: 1 } as unknown as string },
    });
    expect(result).toMatchObject({ ok: false });
  });

  it('rejects a missing title', () => {
    const result = validateInteractionCard({ version: 1, kind: 'confirm' });
    expect(result.ok).toBe(false);
  });
});
