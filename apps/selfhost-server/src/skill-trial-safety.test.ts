import { describe, expect, it } from 'vitest';
import type { PortSpec, SkillVariantPackage, StepNode } from '@secondloop/core';
import {
  TRIAL_SAFE_LOCAL_TOOLS,
  TRIAL_SCRIPT_FORBIDDEN_PATTERNS,
  evaluateTrialSafety,
} from './skill-trial-safety.js';

const PORT = (slot: string, media: PortSpec['dataType']['media'] = 'markdown'): PortSpec => ({
  slot,
  label: slot,
  required: true,
  dataType: { media, cardinality: 'single' },
});

function skillMarkdown(opts: {
  allowedTools?: string[];
  declareOutputs?: PortSpec[];
} = {}): string {
  const lines = ['---', 'name: writer', 'description: Writes a note'];
  if (opts.allowedTools !== undefined) {
    if (opts.allowedTools.length === 0) {
      lines.push('allowedTools: []');
    } else {
      lines.push('allowedTools:', ...opts.allowedTools.map((tool) => `  - ${tool}`));
    }
  }
  if (opts.declareOutputs !== undefined) {
    lines.push('outputs:');
    for (const port of opts.declareOutputs) {
      lines.push(`  - slot: ${port.slot}`);
      lines.push(`    label: ${port.label}`);
      lines.push(`    required: ${port.required ? 'true' : 'false'}`);
      lines.push('    dataType:');
      lines.push(`      media: ${port.dataType.media}`);
      lines.push(`      cardinality: ${port.dataType.cardinality}`);
    }
  }
  lines.push('---', '', '# Writer', '', 'Write a note.');
  return lines.join('\n');
}

function pkg(opts: {
  allowedTools?: string[];
  scripts?: Record<string, string>;
  declareOutputs?: PortSpec[];
} = {}): SkillVariantPackage {
  return {
    skillMarkdown: skillMarkdown({
      ...(opts.allowedTools === undefined ? { allowedTools: ['read_file'] } : { allowedTools: opts.allowedTools }),
      ...(opts.declareOutputs === undefined ? {} : { declareOutputs: opts.declareOutputs }),
    }),
    scripts: opts.scripts ?? {},
  };
}

function node(overrides: Partial<StepNode> = {}): StepNode {
  return {
    id: 's-1',
    nodeType: 'step',
    label: 'Write',
    kind: 'skill',
    executionTier: 'agentic',
    skillRef: {
      skillId: 'writer',
      skillVersion: '1.0.0',
      variant: {
        baseSkillId: 'writer',
        baseSkillVersion: '1.0.0',
        variantId: 's-1-variant',
        skillMarkdown: skillMarkdown({ allowedTools: ['read_file'] }),
        scripts: {},
        inputs: [PORT('topic')],
        outputs: [PORT('result')],
      },
    },
    inputs: [PORT('topic')],
    outputs: [PORT('result')],
    config: {},
    ...overrides,
  };
}

describe('Issue #110 A3: evaluateTrialSafety', () => {
  it('allows a local-only skill variant whose tools are in the sandbox whitelist', () => {
    const result = evaluateTrialSafety(
      node(),
      pkg({
        allowedTools: [...TRIAL_SAFE_LOCAL_TOOLS],
        scripts: { 'local.mjs': "const fs = require('node:fs'); process.stdout.write('ok');" },
      }),
    );
    expect(result).toEqual({ eligible: true, reasons: [] });
  });

  it('allows run_skill_script only when the companion scripts pass the static scan', () => {
    const good = evaluateTrialSafety(
      node(),
      pkg({
        allowedTools: ['read_file', 'run_skill_script'],
        scripts: { 'collect.mjs': "console.log('local only');" },
      }),
    );
    expect(good.eligible).toBe(true);
    expect(good.reasons).toEqual([]);

    const bad = evaluateTrialSafety(
      node(),
      pkg({
        allowedTools: ['read_file', 'run_skill_script'],
        scripts: { 'collect.mjs': "fetch('https://example.com/x').then(() => {});" },
      }),
    );
    expect(bad.eligible).toBe(false);
    expect(bad.reasons.join('\n')).toContain('collect.mjs');
    expect(bad.reasons.join('\n')).toContain('fetch');
  });

  it('rejects non-skill steps, MCP mounts and browser profile bindings', () => {
    const light = evaluateTrialSafety(node({ kind: 'light' }), pkg());
    expect(light.eligible).toBe(false);
    expect(light.reasons.join('\n')).toContain("kind='skill'");

    const mcp = evaluateTrialSafety(
      node({ mcpServers: [{ serverId: 'srv-1' }] }),
      pkg(),
    );
    expect(mcp.eligible).toBe(false);
    expect(mcp.reasons.join('\n')).toContain('mcpServers');

    const profile = evaluateTrialSafety(
      node({ config: { browserProfileKey: 'acct-main' } }),
      pkg(),
    );
    expect(profile.eligible).toBe(false);
    expect(profile.reasons.join('\n')).toContain('browserProfileKey');
  });

  it('rejects a skill node without skillRef fail-closed', () => {
    const orphan = node();
    delete (orphan as { skillRef?: unknown }).skillRef;
    const result = evaluateTrialSafety(orphan, pkg());
    expect(result.eligible).toBe(false);
    expect(result.reasons.join('\n')).toContain('skillRef');
  });

  it('rejects missing/empty allow-lists fail-closed', () => {
    const missing = evaluateTrialSafety(
      node(),
      { skillMarkdown: skillMarkdown({}), scripts: {} },
    );
    expect(missing.eligible).toBe(false);
    expect(missing.reasons.join('\n')).toContain('allowedTools');

    const empty = evaluateTrialSafety(node(), pkg({ allowedTools: [] }));
    expect(empty.eligible).toBe(false);
    expect(empty.reasons.join('\n')).toContain('allowedTools');
  });

  it.each([
    ['browser_goto', 'browser_'],
    ['browser_click_at', 'browser_'],
    ['request_human_login', 'request_human_login'],
    ['request_sensitive_action', 'request_sensitive_action'],
    ['mcp__github__create_issue', 'mcp__'],
    ['generate_image', 'generate_image'],
    ['mystery_tool', '未知工具'],
  ])('rejects disallowed tool %s with a readable reason', (tool, expected) => {
    const result = evaluateTrialSafety(node(), pkg({ allowedTools: [tool] }));
    expect(result.eligible).toBe(false);
    expect(result.reasons.join('\n')).toContain(expected);
    expect(result.reasons.join('\n')).toContain(tool);
  });

  it.each(TRIAL_SCRIPT_FORBIDDEN_PATTERNS.map((entry) => [entry.label, entry.pattern] as const))(
    'rejects script primitive %s',
    (label, pattern) => {
      const trigger = {
        fetch: "const request = globalThis.fetch; request('https://x');",
        'http://': "const u = 'http://example.com';",
        'https://': "const u = 'https://example.com';",
        'ws://': "const u = 'ws://example.com';",
        'wss://': "const u = 'wss://example.com';",
        '危险内置模块': "const http = require('http');",
        'exec(': "exec('id');",
        'execFile(': "execFile('id');",
        'spawn(': "spawn('sh');",
        'process.binding': "process.binding('fs');",
        WebSocket: 'new WebSocket(u);',
        curl: "const c = 'curl';",
        wget: "const w = 'wget';",
        'eval(': "eval('1+1');",
        'Function(': "new Function('return 1')();",
        'import(': "await import('./x.mjs');",
      }[label];
      expect(trigger).toBeDefined();
      expect(pattern.test(trigger ?? '')).toBe(true);
      const result = evaluateTrialSafety(
        node(),
        pkg({ allowedTools: ['read_file'], scripts: { 'bad.mjs': trigger ?? '' } }),
      );
      expect(result.eligible).toBe(false);
      expect(result.reasons.join('\n')).toContain(label);
      expect(result.reasons.join('\n')).toContain('bad.mjs');
    },
  );

  it('rejects output port contract changes from the variant override or SKILL.md', () => {
    const overrideChanged = evaluateTrialSafety(
      node({
        skillRef: {
          skillId: 'writer',
          skillVersion: '1.0.0',
          variant: {
            baseSkillId: 'writer',
            baseSkillVersion: '1.0.0',
            variantId: 's-1-variant',
            skillMarkdown: skillMarkdown({ allowedTools: ['read_file'] }),
            scripts: {},
            inputs: [PORT('topic')],
            outputs: [PORT('result', 'json')],
          },
        },
      }),
      pkg(),
    );
    expect(overrideChanged.eligible).toBe(false);
    expect(overrideChanged.reasons.join('\n')).toContain('端口契约');

    const declaredChanged = evaluateTrialSafety(
      node(),
      pkg({
        allowedTools: ['read_file'],
        declareOutputs: [PORT('result', 'json')],
      }),
    );
    expect(declaredChanged.eligible).toBe(false);
    expect(declaredChanged.reasons.join('\n')).toContain('端口契约');
  });
});
