/**
 * Skill role classification (Issue #51).
 *
 * A skill's role decides how the workbench treats it when planning a workflow:
 * `business` is a public step that can be reused directly, `base` is a general-purpose
 * capability底板 that must be specialized into a draft-private variant, and `meta` is a
 * system skill (such as `skill-creator`) that stays out of ordinary step matching.
 *
 * Pure TypeScript only: no Node builtins, no external packages.
 */

export type SkillRole = 'business' | 'base' | 'meta';

/** The role of a skill, defaulting to `business` when the declaration omits it. */
export function skillRole(skill: { readonly role?: SkillRole } | undefined): SkillRole {
  return skill?.role ?? 'business';
}

export function isMetaSkill(skill: { readonly role?: SkillRole } | undefined): boolean {
  return skillRole(skill) === 'meta';
}

export function isBaseSkill(skill: { readonly role?: SkillRole } | undefined): boolean {
  return skillRole(skill) === 'base';
}

/**
 * Narrow intent match for explicit skill-package authoring requests.
 *
 * Meta skills are hidden from ordinary workflow generation unless the operator asks to
 * create or edit a skill package. The keyword list is deliberately conservative: a false
 * positive leaks `skill-creator` into a normal business workflow, which is the failure this
 * gate exists to prevent.
 */
const META_SKILL_PATTERNS: readonly RegExp[] = [
  /(?:创建|编辑|编写|新建|新增|制作|写)(?:一个|个)?(?:新的|新)?技能/u,
  /技能包/u,
  /skill\.md/iu,
  /skill package/iu,
  /skill-creator/iu,
  /\bcreate\s+(?:(?:a|an)\s+)?(?:new\s+)?skill\b/iu,
  /\bedit\s+(?:(?:a|the)\s+)?skill\b/iu,
];

/** Clause boundaries used to keep a negation in one clause from masking a positive request in another. */
const CLAUSE_BOUNDARY = /[，。；！？,;!?\n]+|\.\s+/u;
/**
 * A negation anywhere in the clause, e.g. 不要用 / 先不要创建 / 技能包不用创建 / 别用.
 * `别` only counts as negation when it is not part of 别的/别人/特别/区别/分别/类别 etc.
 */
const CHINESE_CLAUSE_NEGATION =
  /(?:不要|不用|不需要|无需|请勿|勿|禁止|不得|(?<![特区分类级性识告离差鉴辨派送传惜道个])别(?!的|人|处|样|说))/u;
const ENGLISH_CLAUSE_NEGATION = /\b(?:don['’]t|do\s+not|never|without)\b/iu;

function clauseHasNegation(clause: string): boolean {
  return CHINESE_CLAUSE_NEGATION.test(clause) || ENGLISH_CLAUSE_NEGATION.test(clause);
}

export function allowsMetaSkill(text: string): boolean {
  for (const clause of text.split(CLAUSE_BOUNDARY)) {
    const trimmed = clause.trim();
    if (trimmed === '') continue;
    if (clauseHasNegation(trimmed)) continue;
    for (const pattern of META_SKILL_PATTERNS) {
      pattern.lastIndex = 0;
      if (pattern.test(clause)) return true;
    }
  }
  return false;
}
