import type { SettingsResponse, SkillSummary, WorkflowTemplate } from '@secondloop/core';

/** One dependency a template needs that the workspace cannot satisfy right now. */
export type TemplateMissing = 'image' | 'agent' | 'fast_text' | 'skill';

export interface TemplateReadiness {
  state: 'ready' | 'missing' | 'unknown';
  label: string;
  missing: TemplateMissing[];
}

/**
 * The badge priority order. A template that needs both a cover image and a model should say
 * "缺生图渠道" first: that is the concrete, actionable gap, and the model key is usually
 * shared with the agent role the operator already configured.
 */
const ORDER: readonly TemplateMissing[] = ['image', 'agent', 'fast_text', 'skill'];

const LABELS: Record<TemplateMissing, string> = {
  image: '缺生图渠道',
  agent: '缺模型凭据',
  fast_text: '缺文本模型',
  skill: '技能不可用',
};

function roleMissing(settings: SettingsResponse, role: TemplateMissing): boolean {
  if (role === 'image') return settings.ready.image === false;
  if (role === 'agent') return settings.ready.agent === false;
  if (role === 'fast_text') return settings.ready.fastText === false;
  return false;
}

/**
 * Compute whether a ready-made template can run right now.
 *
 * `unknown` is deliberately distinct from `ready`: when settings or the skill catalogue have
 * not loaded yet, a green "就绪可用" badge would be a promise the page cannot keep. The card
 * stays clickable either way — the badge is information, not a gate.
 */
export function templateReadiness(
  template: WorkflowTemplate,
  input: {
    settings: SettingsResponse | null;
    skills: readonly SkillSummary[];
    skillsUnavailable?: boolean;
  },
): TemplateReadiness {
  if (input.settings === null || input.skillsUnavailable === true) {
    return { state: 'unknown', label: '依赖待确认', missing: [] };
  }

  const missingSet = new Set<TemplateMissing>();
  for (const role of template.requirements.roles) {
    if (roleMissing(input.settings, role)) missingSet.add(role);
  }

  const availableSkills = new Set(input.skills.map((skill) => skill.name));
  if (template.requirements.skills.some((name) => !availableSkills.has(name))) {
    missingSet.add('skill');
  }

  const missing = ORDER.filter((item) => missingSet.has(item));
  if (missing.length === 0) {
    return { state: 'ready', label: '就绪可用', missing: [] };
  }
  return { state: 'missing', label: LABELS[missing[0] as TemplateMissing], missing };
}
