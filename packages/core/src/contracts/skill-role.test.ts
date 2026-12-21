import { describe, expect, it } from 'vitest';
import { allowsMetaSkill, isBaseSkill, isMetaSkill, skillRole } from './skill-role.js';

describe('skillRole', () => {
  it('returns the declared role', () => {
    expect(skillRole({ role: 'base' })).toBe('base');
    expect(skillRole({ role: 'meta' })).toBe('meta');
    expect(skillRole({ role: 'business' })).toBe('business');
  });

  it('defaults to business when the role is absent', () => {
    expect(skillRole({})).toBe('business');
    expect(skillRole(undefined)).toBe('business');
  });
});

describe('isMetaSkill and isBaseSkill', () => {
  it('classifies only the matching role', () => {
    expect(isMetaSkill({ role: 'meta' })).toBe(true);
    expect(isMetaSkill({ role: 'base' })).toBe(false);
    expect(isMetaSkill({})).toBe(false);

    expect(isBaseSkill({ role: 'base' })).toBe(true);
    expect(isBaseSkill({ role: 'meta' })).toBe(false);
    expect(isBaseSkill({})).toBe(false);
  });
});

describe('allowsMetaSkill', () => {
  it.each([
    '帮我创建一个技能',
    '编辑技能包的说明',
    '编写技能 skill package',
    '更新 SKILL.md 的 frontmatter',
    '用 skill-creator 重做这个技能',
    'Create skill for xhs posts',
    'EDIT SKILL instructions',
    'author a Skill Package',
    '新建技能',
    '新增一个技能',
    '制作技能',
    '写一个技能',
    '帮我写新技能',
    '写技能',
    'create a skill for xhs posts',
    'create an skill for the workflow',
    'create new skill from this flow',
    'edit a skill',
    'edit the skill description',
    '创建一个新技能包',
    'create a new skill',
    '别的不说，创建技能包',
    '特别需要创建一个新技能包',
  ])('accepts an explicit skill-authoring request: %s', (text) => {
    expect(allowsMetaSkill(text)).toBe(true);
  });

  it.each([
    '给定一个抖音账号，从他主页获取最近 20 条视频的点赞数',
    '生成点赞统计表格',
    '写一篇小红书文案',
    'create a workflow for douyin likes',
  ])('stays out of the way for ordinary workflow requests: %s', (text) => {
    expect(allowsMetaSkill(text)).toBe(false);
  });

  it.each([
    '不要用 skill-creator',
    '别用 skill-creator',
    '不用 skill-creator',
    '不要创建技能',
    '不要编辑技能',
    '不要创建/编辑技能',
    '不要用 skill-creator，帮我生成抖音点赞表',
    '先不要创建技能包',
    '技能包不用创建',
    '这个技能包不要创建',
    'do not use skill-creator',
    "don't use skill-creator",
    'never use skill-creator',
    'without using skill-creator',
  ])('does not treat an explicit negation as a skill-authoring request: %s', (text) => {
    expect(allowsMetaSkill(text)).toBe(false);
  });

  it('still allows a later positive clause after a negated one', () => {
    expect(allowsMetaSkill('不要用 skill-creator，但帮我创建一个技能包')).toBe(true);
  });
});
