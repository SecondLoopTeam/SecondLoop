import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * Source-level wiring contracts for the unified drawer. These pin the decisions a rendered
 * snapshot cannot see: that the drawer is remounted per node (atomic form reset), that it is
 * the *only* right-hand column (the old 340+360 double drawer is gone), and that the two
 * docks are mutually exclusive.
 *
 * No DOM library exists in this package, so — like `overlay-layering.test.ts` — the rule is
 * locked at the source it must hold in.
 */
function read(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), 'utf8');
}

const app = read('../App.tsx');
const drawer = read('./NodeDetailDrawer.tsx');

describe('single-layer 400px drawer', () => {
  it('replaces the old step inspector, skill drawer and trace panel', () => {
    expect(app).not.toContain('SkillDrawer');
    expect(app).not.toContain('StepInspector');
    expect(app).not.toContain('TracePanel');
    expect(app).toContain('NodeDetailDrawer');
  });

  it('only renders one right-hand drawer at 400px', () => {
    expect(drawer).toContain('w-[400px]');
    // The old 340px inspector / 360px skill drawer widths must be gone from both files.
    expect(drawer).not.toContain('w-[340px]');
    expect(drawer).not.toContain('w-[360px]');
  });

  it('keys the drawer by node id so every local field resets on switch', () => {
    expect(app).toMatch(/key=\{selectedNode\.id\}/u);
    // Local form state is seeded from the node, so a fresh mount never carries an old value.
    expect(drawer).toContain('useState(node.label)');
    expect(drawer).toContain('useState(storedText)');
  });

  it('makes the drawer and the agent panel mutually exclusive', () => {
    // Selecting a node closes the agent panel.
    expect(app).toMatch(/onSelectNode=\{\(nodeId\) => \{[\s\S]*?if \(nodeId !== null\) setAgentPanelOpen\(false\);/u);
    // Opening the agent panel clears the node selection.
    expect(app).toMatch(/onOpen=\{\(\) => \{\s*setSelectedNodeId\(null\);\s*setAgentPanelOpen\(true\);/u);
  });
});

describe('step drawer settings', () => {
  it('writes a legal format_transform when switching to builtin', () => {
    expect(drawer).toContain('DEFAULT_TRANSFORM_OP');
    // The removed illegal default must not survive.
    expect(drawer).not.toContain("'to_markdown'");
  });

  it('forks a variant for instruction edits and updates skillId for switches', () => {
    expect(drawer).toContain('forkSkillVariant');
    expect(drawer).toContain('patch: { skillId: event.target.value }');
  });

  it('keeps parameter inputs in local drafts instead of controlled graph state', () => {
    expect(drawer).toContain('setDrafts');
    expect(drawer).toContain('parseConfigValue');
  });

  it('routes the manual 技能参数 / 账号连接 controls through the optional direct-write callback', () => {
    expect(drawer).toContain('onApplyDirect?(mutations: GraphMutation[], label: string): void;');
    expect(drawer).toContain('applySetting(');
    // The two manual settings entries must not fall back to the preview sheet by name.
    expect(drawer).toContain("'修改技能参数'");
    expect(drawer).toContain("'选择网站账号'");
  });
});

describe('entry drawer independence', () => {
  it('commits text and attachments as separate setSourceInput patches', () => {
    // Text edit: a value-only patch that keeps the attachment list.
    expect(drawer).toMatch(/kind: 'setSourceInput', nodeId: node\.id, value: next/u);
    // Removing one attachment: an explicit remaining list that keeps the text.
    expect(drawer).toMatch(/kind: 'setSourceInput', nodeId: node\.id, attachments: remaining/u);
  });
});
