import { describe, expect, it } from 'vitest';
import type {
  AccessAuditEvent,
  AccessAuditListParams,
  AccessAuditPort,
  AccessAuditRecordParams,
  BrowserAccountEnvironment,
  BrowserAccountEnvironmentPort,
  CreatePendingBrowserAccountParams,
  EnvironmentStorePort,
  EnvironmentVariableHistoryEntry,
  EnvironmentVariableMeta,
  GraphIR,
  GraphMutation,
  ProvenanceSkill,
  PutEnvironmentVariableParams,
  SkillSummary,
  StepNode,
} from '@secondloop/core';
import {
  bindStepEnvironment,
  buildSystemPrompt,
  createEnvironmentVariable,
  createWorkflowAgentTools,
  ENVIRONMENT_TOOL_NAMES,
  inspectWorkflow,
  listBrowserAccounts,
  listEnvironmentVariables,
  listSkillsForAgent,
  proposeWorkflowChanges,
  readEnvironmentVariable,
  requestBrowserAccountLogin,
  updateEnvironmentVariable,
  type ChatSnapshot,
  type WorkflowAgentToolRuntime,
} from '../src/agent-chat.js';
import {
  describeBrowserAccountEnvironments,
  describeEnvironmentVariables,
  sanitizeMutations,
  summarizeBrowserAccounts,
  summarizeEnvironmentVariables,
  type BrowserAccountSummary,
} from '../src/agent.js';

/* ------------------------------------------------------------------------------------------
 * Fakes for the WP1 ports
 * ---------------------------------------------------------------------------------------- */

const EMPTY_BLACKBOARD = { entries: {}, assetUris: {}, version: 1, contentHash: '' };
const EMPTY_GRAPH: GraphIR = {
  graphId: 'graph-test',
  version: 1,
  nodes: [],
  edges: [],
  blackboardSchemaVersion: 1,
};

function makeMeta(
  key: string,
  kind: 'plain' | 'secret',
  opts: {
    value?: string;
    description?: string;
    status?: 'ready' | 'pending';
    referencedWorkflows?: Array<{ id: string; name: string }>;
  } = {},
): EnvironmentVariableMeta {
  const status = opts.status ?? (opts.value !== undefined || kind === 'secret' ? 'ready' : 'pending');
  const filled = status === 'ready';
  return {
    key,
    scope: 'workspace',
    kind,
    ...(opts.description === undefined ? {} : { description: opts.description }),
    filled,
    status,
    ...(kind === 'plain' && opts.value !== undefined ? { plainValue: opts.value } : {}),
    deliveryMode: 'sandbox_env',
    version: 1,
    updatedAt: '2026-01-01T00:00:00.000Z',
    updatedBy: { type: 'user', actorId: 'operator' },
    ...(opts.referencedWorkflows === undefined ? {} : { referencedWorkflows: opts.referencedWorkflows }),
  };
}

function createEnvStore(initial: EnvironmentVariableMeta[] = []) {
  const rows = new Map(initial.map((row) => [row.key, { ...row }]));
  const puts: PutEnvironmentVariableParams[] = [];
  const histories = new Map<string, EnvironmentVariableHistoryEntry[]>();
  const port: EnvironmentStorePort = {
    list: async () => [...rows.values()].map((row) => ({ ...row })),
    describe: async (key) => {
      const row = rows.get(key);
      return row === undefined ? null : { ...row };
    },
    resolveForRun: async () => {
      throw new Error('resolveForRun must not be called by an agent tool');
    },
    revealSecretForUser: async () => {
      throw new Error('revealSecretForUser must not be called by an agent tool');
    },
    put: async (params) => {
      puts.push(params);
      const previous = rows.get(params.key);
      const version = (previous?.version ?? 0) + 1;
      const status = params.status ?? (params.value !== undefined ? 'ready' : 'pending');
      const next: EnvironmentVariableMeta = {
        key: params.key,
        scope: 'workspace',
        kind: params.kind,
        ...(params.description === undefined ? {} : { description: params.description }),
        filled: params.value !== undefined,
        status,
        ...(params.kind === 'plain' && params.value !== undefined ? { plainValue: params.value } : {}),
        deliveryMode: 'sandbox_env',
        version,
        updatedAt: '2026-01-01T00:00:00.000Z',
        updatedBy: params.source,
      };
      rows.set(params.key, next);
      const entry: EnvironmentVariableHistoryEntry = {
        change: previous === undefined ? 'created' : 'updated',
        ...(previous !== undefined && previous.kind === 'plain' && previous.plainValue !== undefined
          ? { beforeValue: previous.plainValue }
          : {}),
        ...(params.kind === 'plain' && params.value !== undefined ? { afterValue: params.value } : {}),
        source: params.source,
        at: '2026-01-01T00:00:00.000Z',
        version,
      };
      histories.set(params.key, [entry, ...(histories.get(params.key) ?? [])]);
      return { ...next };
    },
    remove: async () => {
      throw new Error('remove must not be called by an agent tool');
    },
    rollback: async () => {
      throw new Error('rollback must not be called by an agent tool');
    },
    history: async (key) => [...(histories.get(key) ?? [])],
  };
  return { port, puts, histories };
}

function createAudit() {
  const events: AccessAuditRecordParams[] = [];
  const audit: AccessAuditPort = {
    record: async (params) => {
      events.push(params);
      const event: AccessAuditEvent = {
        id: `audit-${String(events.length)}`,
        createdAt: '2026-01-01T00:00:00.000Z',
        ...params,
      };
      return event;
    },
    list: async (_params: AccessAuditListParams) => [],
  };
  return { audit, events };
}

function createBrowserAccountPort(initial: BrowserAccountEnvironment[] = []) {
  const accounts = initial.map((account) => ({ ...account }));
  const createCalls: CreatePendingBrowserAccountParams[] = [];
  const port: BrowserAccountEnvironmentPort = {
    list: async () => accounts.map((account) => ({ ...account })),
    describe: async (key) => accounts.find((account) => account.profileKey === key) ?? null,
    createPending: async (params) => {
      createCalls.push(params);
      const created: BrowserAccountEnvironment = {
        profileKey: `acct-created-${String(accounts.length + 1)}`,
        alias: params.alias,
        ...(params.description === undefined ? {} : { description: params.description }),
        workspaceId: 'ws-test',
        ownerActorId: 'operator',
        domainBindings: [...params.domainBindings],
        status: 'pending_login',
        loginMethod: 'interactive_local',
        legacyAuto: false,
        stateVersion: 0,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      };
      accounts.push(created);
      return created;
    },
    updateMetadata: async () => {
      throw new Error('Agent 不得调用 updateMetadata');
    },
    verify: async () => {
      throw new Error('Agent 不得调用 verify');
    },
    requestLogin: async () => {
      throw new Error('Agent 不得调用 requestLogin');
    },
    revoke: async () => {
      throw new Error('Agent 不得调用 revoke');
    },
    remove: async () => {
      throw new Error('Agent 不得调用 remove');
    },
  };
  return { port, accounts, createCalls };
}

function makeAccount(
  profileKey: string,
  alias: string,
  domainBindings: string[],
  status: 'active' | 'expired' | 'pending_login' = 'active',
  legacyAuto = false,
  description?: string,
): BrowserAccountEnvironment {
  return {
    profileKey,
    alias,
    ...(description === undefined ? {} : { description }),
    workspaceId: 'ws-test',
    ownerActorId: 'operator',
    domainBindings,
    status,
    ...(status === 'active' ? { lastVerifiedAt: '2026-02-01T00:00:00.000Z' } : {}),
    loginMethod: 'interactive_local',
    legacyAuto,
    stateVersion: 4,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function makeAccountSummary(
  ...args: Parameters<typeof makeAccount>
): BrowserAccountSummary {
  const summarized = summarizeBrowserAccounts([makeAccount(...args)])[0];
  if (summarized === undefined) throw new Error('summarizeBrowserAccounts returned no row');
  return summarized;
}

function makeSnapshot(overrides: Partial<ChatSnapshot> = {}): ChatSnapshot {
  return {
    graph: EMPTY_GRAPH,
    blackboard: EMPTY_BLACKBOARD,
    revision: 3,
    skills: [],
    scope: { kind: 'graph' },
    ...overrides,
  };
}

function makeRuntime(overrides: Partial<WorkflowAgentToolRuntime> = {}): WorkflowAgentToolRuntime {
  return {
    snapshot: makeSnapshot(),
    actorId: 'agent-1',
    workspaceId: 'ws-test',
    workflowId: 'graph-test',
    mode: 'builder',
    ...overrides,
  };
}

const BROWSER_SKILL: SkillSummary = {
  uri: 'skill://douyin-crawl',
  name: 'douyin-crawl',
  description: '采集抖音后台数据',
  role: 'business',
  allowedTools: ['browser_goto', 'browser_snapshot'],
  executionTier: 'agentic',
  inputs: [],
  outputs: [
    { slot: 'data', label: 'Data', required: true, dataType: { media: 'json', cardinality: 'single' } },
  ],
  configSchema: [],
};

function makeBrowserGraph(config: Record<string, unknown> = {}): { graph: GraphIR; step: StepNode } {
  const step: StepNode = {
    id: 'crawl',
    nodeType: 'step',
    label: '采集抖音',
    kind: 'skill',
    executionTier: 'agentic',
    skillRef: { skillId: 'douyin-crawl', skillVersion: '1.0.0' },
    inputs: [
      { slot: 'brief', label: 'Brief', required: true, dataType: { media: 'markdown', cardinality: 'single' } },
    ],
    outputs: [
      { slot: 'data', label: 'Data', required: true, dataType: { media: 'json', cardinality: 'single' } },
    ],
    config: { objective: '采集抖音后台数据 https://www.douyin.com', ...config },
    budget: { maxTokens: 8192 },
  };
  const graph: GraphIR = {
    graphId: 'graph-test',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [
      {
        id: 'brief',
        nodeType: 'artifact',
        label: '选题',
        dataType: { media: 'markdown', cardinality: 'single' },
        sourceInput: { value: '抖音' },
      },
      step,
      {
        id: 'data',
        nodeType: 'artifact',
        label: '数据',
        dataType: { media: 'json', cardinality: 'single' },
        deliverable: true,
      },
    ],
    edges: [
      { id: 'e1', source: 'brief', target: 'crawl', direction: 'artifact_to_step', slot: 'brief', kind: 'data' },
      { id: 'e2', source: 'crawl', target: 'data', direction: 'step_to_artifact', slot: 'data', kind: 'data' },
    ],
  };
  return { graph, step };
}

function makeLightGraph(config: Record<string, unknown> = {}): { graph: GraphIR; step: StepNode } {
  const step: StepNode = {
    id: 'write',
    nodeType: 'step',
    label: '写文案',
    kind: 'light',
    executionTier: 'fast',
    lightSpec: { mode: 'inline_prompt', prompt: '写一篇小红书文案' },
    inputs: [
      { slot: 'brief', label: 'Brief', required: true, dataType: { media: 'markdown', cardinality: 'single' } },
    ],
    outputs: [
      { slot: 'note', label: 'Note', required: true, dataType: { media: 'json', cardinality: 'single' } },
    ],
    config,
    budget: { maxTokens: 8192 },
  };
  const graph: GraphIR = {
    graphId: 'graph-test',
    version: 1,
    blackboardSchemaVersion: 1,
    nodes: [
      {
        id: 'brief',
        nodeType: 'artifact',
        label: '选题',
        dataType: { media: 'markdown', cardinality: 'single' },
        sourceInput: { value: '咖啡' },
      },
      step,
      {
        id: 'note',
        nodeType: 'artifact',
        label: '文案',
        dataType: { media: 'json', cardinality: 'single' },
        deliverable: true,
      },
    ],
    edges: [
      { id: 'e1', source: 'brief', target: 'write', direction: 'artifact_to_step', slot: 'brief', kind: 'data' },
      { id: 'e2', source: 'write', target: 'note', direction: 'step_to_artifact', slot: 'note', kind: 'data' },
    ],
  };
  return { graph, step };
}

/* ------------------------------------------------------------------------------------------
 * 1. Prompt / inspect_workflow / list_skills metadata injection (redacted)
 * ---------------------------------------------------------------------------------------- */

describe('环境变量与网站账号元数据注入（脱敏）', () => {
  const metas: EnvironmentVariableMeta[] = [
    makeMeta('FEISHU_GROUP_NAME', 'plain', {
      value: '研发群',
      description: '飞书群名',
      referencedWorkflows: [
        { id: 'g1', name: '日报' },
        { id: 'g2', name: '周报' },
      ],
    }),
    // Simulate a buggy adapter that left a plaintext on a secret row: the summary must drop it.
    { ...makeMeta('FEISHU_WEBHOOK_SECRET', 'secret', { status: 'ready', description: '飞书机器人密钥' }), plainValue: 'LEAK-SECRET' },
  ];
  const rawAccounts: BrowserAccountEnvironment[] = [
    makeAccount('acct-main', '抖音主号', ['douyin.com'], 'active', false, '主账号'),
  ];

  it('prompt sections carry key/kind/filled/description/count and alias/domain/status/verified, never values', () => {
    const summaries = summarizeEnvironmentVariables(metas);
    const accountSummaries = summarizeBrowserAccounts(rawAccounts);
    expect(JSON.stringify(summaries)).not.toContain('LEAK-SECRET');
    expect(JSON.stringify(summaries)).not.toContain('研发群');
    expect(summaries[0]).toMatchObject({
      key: 'FEISHU_GROUP_NAME',
      kind: 'plain',
      filled: true,
      description: '飞书群名',
      referencedWorkflowCount: 2,
    });
    expect(summaries[1]).not.toHaveProperty('plainValue');
    expect(accountSummaries[0]).toEqual({
      profileKey: 'acct-main',
      alias: '抖音主号',
      description: '主账号',
      domainBindings: ['douyin.com'],
      status: 'active',
      lastVerifiedAt: '2026-02-01T00:00:00.000Z',
      legacyAuto: false,
      referencedWorkflowCount: 0,
    });

    const envBlock = describeEnvironmentVariables(summaries);
    expect(envBlock).toContain('可用环境变量');
    expect(envBlock).toContain('FEISHU_GROUP_NAME');
    expect(envBlock).toContain('类型=普通');
    expect(envBlock).toContain('类型=敏感');
    expect(envBlock).toContain('状态=已填写');
    expect(envBlock).toContain('用途=飞书群名');
    expect(envBlock).toContain('引用工作流=2');
    expect(envBlock).not.toContain('LEAK-SECRET');
    expect(envBlock).not.toContain('研发群');

    const accountBlock = describeBrowserAccountEnvironments(accountSummaries);
    expect(accountBlock).toContain('抖音主号');
    expect(accountBlock).toContain('域名=douyin.com');
    expect(accountBlock).toContain('状态=有效');
    expect(accountBlock).toContain('最近验证=2026-02-01T00:00:00.000Z');
    expect(accountBlock).toContain('严禁自行猜测或静默选用最近/最新账号');

    const prompt = buildSystemPrompt({ kind: 'graph' }, [], undefined, summaries, accountSummaries);
    expect(prompt).toContain('可用环境变量');
    expect(prompt).toContain('FEISHU_GROUP_NAME');
    expect(prompt).toContain('用途=飞书群名');
    expect(prompt).toContain('抖音主号');
    expect(prompt).toContain('域名=douyin.com');
    expect(prompt).toContain('敏感变量明文与网站登录态');
    expect(prompt).toContain('敏感 + 空值');
    expect(prompt).toContain('同一网站有 2 个及以上账号时必须先让用户明确选择');
    expect(prompt).not.toContain('LEAK-SECRET');
    expect(prompt).not.toContain('研发群');
  });

  it('inspect_workflow and list_skills carry redacted accounts and env metadata', () => {
    const environment = summarizeEnvironmentVariables(metas);
    const accounts = summarizeBrowserAccounts(rawAccounts);
    const { graph } = makeLightGraph();
    const snapshot = makeSnapshot({ graph, skills: [BROWSER_SKILL], environment, accounts });
    const inspected = inspectWorkflow(snapshot) as {
      accounts: unknown[];
      browserAccounts: unknown[];
      environment: unknown[];
    };
    expect(inspected.environment).toEqual(environment);
    expect(inspected.browserAccounts).toEqual(accounts);
    expect(JSON.stringify(inspected)).not.toContain('LEAK-SECRET');
    expect(JSON.stringify(inspected)).not.toContain('研发群');
    const skillsResult = listSkillsForAgent(snapshot.skills, { environment, accounts }) as {
      skills: unknown[];
      accounts: unknown[];
      environment: unknown[];
    };
    expect(skillsResult.environment).toEqual(environment);
    expect(skillsResult.accounts).toEqual(accounts);
    expect(JSON.stringify(skillsResult)).not.toContain('LEAK-SECRET');
  });
});

/* ------------------------------------------------------------------------------------------
 * 2. List tools: metadata only + audit
 * ---------------------------------------------------------------------------------------- */

describe('list_environment_variables / list_browser_accounts（仅元数据）', () => {
  it('lists metadata without plain or secret values and writes audit events', async () => {
    const store = createEnvStore([
      makeMeta('BRAND_NAME', 'plain', { value: '默认品牌', description: '品牌名' }),
      { ...makeMeta('FEISHU_WEBHOOK_SECRET', 'secret', { status: 'ready' }), plainValue: 'LEAK-SECRET' },
    ]);
    const { audit, events } = createAudit();
    const runtime = makeRuntime({ environment: store.port, audit });
    const result = await listEnvironmentVariables(runtime, {});
    expect(result.ok).toBe(true);
    const payload = JSON.stringify(result);
    expect(payload).not.toContain('默认品牌');
    expect(payload).not.toContain('LEAK-SECRET');
    expect(payload).toContain('FEISHU_WEBHOOK_SECRET');
    expect(store.puts).toHaveLength(0);
    expect(events.at(-1)).toMatchObject({
      actorType: 'agent',
      actorId: 'agent-1',
      action: 'env.list',
      targetKind: 'env_var',
      targetKey: '*',
    });
  });

  it('lists account metadata only and writes an account.list audit event', async () => {
    const accounts = createBrowserAccountPort([
      makeAccount('acct-main', '抖音主号', ['douyin.com'], 'active'),
    ]);
    const { audit, events } = createAudit();
    const runtime = makeRuntime({ browserAccount: accounts.port, audit });
    const result = await listBrowserAccounts(runtime, {});
    expect(result.ok).toBe(true);
    const payload = JSON.stringify(result);
    expect(payload).toContain('抖音主号');
    expect(payload).not.toContain('stateVersion');
    expect(payload).not.toContain('ownerActorId');
    expect(events.at(-1)).toMatchObject({
      action: 'account.list',
      targetKind: 'browser_account',
      targetKey: '*',
    });
  });
});

/* ------------------------------------------------------------------------------------------
 * 3. Plain variables: write + history; secret: placeholder only
 * ---------------------------------------------------------------------------------------- */

describe('普通环境变量写入与变更历史', () => {
  it('creates a plain variable with a value, attributed to the agent workflow', async () => {
    const store = createEnvStore();
    const { audit, events } = createAudit();
    const runtime = makeRuntime({ environment: store.port, audit });
    const result = await createEnvironmentVariable(runtime, {
      key: 'LAST_SYNC_CURSOR',
      kind: 'plain',
      value: 'cursor-42',
      description: '最近同步游标',
    });
    expect(result.ok).toBe(true);
    expect(store.puts).toHaveLength(1);
    expect(store.puts[0]).toMatchObject({
      key: 'LAST_SYNC_CURSOR',
      kind: 'plain',
      value: 'cursor-42',
      status: 'ready',
      source: { type: 'agent', actorId: 'agent-1', workflowId: 'graph-test' },
    });
    expect(events.at(-1)).toMatchObject({
      action: 'env.create',
      targetKind: 'env_var',
      targetKey: 'LAST_SYNC_CURSOR',
      actorType: 'agent',
    });
    expect(JSON.stringify(events)).not.toContain('cursor-42');
  });

  it('updates a plain variable, passing expectedVersion and returning plain history', async () => {
    const store = createEnvStore([
      makeMeta('BRAND_NAME', 'plain', { value: '默认品牌', description: '品牌名' }),
    ]);
    const { audit, events } = createAudit();
    const runtime = makeRuntime({ environment: store.port, audit });
    const result = await updateEnvironmentVariable(runtime, {
      key: 'BRAND_NAME',
      value: '活动专版',
    });
    expect(result.ok).toBe(true);
    expect(store.puts).toHaveLength(1);
    expect(store.puts[0]).toMatchObject({
      key: 'BRAND_NAME',
      kind: 'plain',
      value: '活动专版',
      expectedVersion: 1,
      status: 'ready',
      source: { type: 'agent', actorId: 'agent-1', workflowId: 'graph-test' },
    });
    expect(result.history).toEqual([
      expect.objectContaining({
        change: 'updated',
        beforeValue: '默认品牌',
        afterValue: '活动专版',
        source: { type: 'agent', actorId: 'agent-1', workflowId: 'graph-test' },
      }),
    ]);
    expect(events.at(-1)).toMatchObject({
      action: 'env.update',
      targetKind: 'env_var',
      targetKey: 'BRAND_NAME',
    });
  });

  it('creates a secret only as an empty pending placeholder and guides the operator', async () => {
    const store = createEnvStore();
    const { audit, events } = createAudit();
    const runtime = makeRuntime({ environment: store.port, audit });
    const result = await createEnvironmentVariable(runtime, {
      key: 'FEISHU_WEBHOOK_SECRET',
      kind: 'secret',
      description: '飞书机器人密钥',
    });
    expect(result.ok).toBe(true);
    expect(result.placeholder).toBe(true);
    expect(result.guidance).toContain('设置中心');
    expect(store.puts).toHaveLength(1);
    expect(store.puts[0]).toMatchObject({ key: 'FEISHU_WEBHOOK_SECRET', kind: 'secret', status: 'pending' });
    expect(store.puts[0]?.value).toBeUndefined();
    expect(events.at(-1)).toMatchObject({
      action: 'env.create',
      targetKind: 'env_var',
      targetKey: 'FEISHU_WEBHOOK_SECRET',
    });
  });
});

describe('敏感环境变量红线（403 + 审计）', () => {
  it('rejects a secret with a value (403), calls no store write, and audits action/key only', async () => {
    const store = createEnvStore();
    const { audit, events } = createAudit();
    const runtime = makeRuntime({ environment: store.port, audit });
    const result = await createEnvironmentVariable(runtime, {
      key: 'FEISHU_WEBHOOK_SECRET',
      kind: 'secret',
      value: 'super-secret-password',
    });
    expect(result.ok).toBe(false);
    expect(result.statusCode).toBe(403);
    expect(result.code).toBe('environment_forbidden');
    expect(store.puts).toHaveLength(0);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      action: 'env.update',
      targetKind: 'env_var',
      targetKey: 'FEISHU_WEBHOOK_SECRET',
      actorType: 'agent',
    });
    expect(JSON.stringify(events)).not.toContain('super-secret-password');
  });

  it('refuses to overwrite an existing secret via update or create (403 + audit)', async () => {
    const store = createEnvStore([
      makeMeta('FEISHU_WEBHOOK_SECRET', 'secret', { status: 'ready' }),
    ]);
    const { audit, events } = createAudit();
    const runtime = makeRuntime({ environment: store.port, audit });
    const update = await updateEnvironmentVariable(runtime, {
      key: 'FEISHU_WEBHOOK_SECRET',
      value: 'new-secret',
    });
    expect(update.ok).toBe(false);
    expect(update.statusCode).toBe(403);
    expect(update.code).toBe('environment_forbidden');
    expect(store.puts).toHaveLength(0);
    expect(events.at(-1)).toMatchObject({
      action: 'env.update',
      targetKey: 'FEISHU_WEBHOOK_SECRET',
    });
    expect(JSON.stringify(events)).not.toContain('new-secret');

    const create = await createEnvironmentVariable(runtime, {
      key: 'FEISHU_WEBHOOK_SECRET',
      kind: 'plain',
      value: 'plain-overwrite',
    });
    expect(create.ok).toBe(false);
    expect(create.statusCode).toBe(403);
    expect(store.puts).toHaveLength(0);
    expect(events.at(-1)).toMatchObject({
      action: 'env.update',
      targetKey: 'FEISHU_WEBHOOK_SECRET',
    });
  });

  it('rejects update with a secret kind (403 + audit)', async () => {
    const store = createEnvStore([makeMeta('BRAND_NAME', 'plain', { value: '默认' })]);
    const { audit, events } = createAudit();
    const runtime = makeRuntime({ environment: store.port, audit });
    const result = await updateEnvironmentVariable(runtime, {
      key: 'BRAND_NAME',
      kind: 'secret',
      value: 'hidden',
    });
    expect(result.statusCode).toBe(403);
    expect(store.puts).toHaveLength(0);
    expect(events.at(-1)).toMatchObject({ action: 'env.update', targetKey: 'BRAND_NAME' });
  });
});

/* ------------------------------------------------------------------------------------------
 * 4. 3A multi-account selection vs single-account auto-inherit
 * ---------------------------------------------------------------------------------------- */

describe('3A 同站多账号要求显式选择', () => {
  const twoAccounts = [
    makeAccountSummary('acct-main', '抖音主号', ['douyin.com'], 'active'),
    // legacy `auto.<domain>` row counts towards the same-site total.
    makeAccountSummary('auto.douyin.com', '抖音自动会话', [], 'active', true),
  ];

  it('returns the candidate list instead of silently picking an account', async () => {
    const { graph, step } = makeBrowserGraph();
    const { audit } = createAudit();
    const runtime = makeRuntime({
      snapshot: makeSnapshot({ graph, skills: [BROWSER_SKILL], accounts: twoAccounts }),
      audit,
    });
    const result = await bindStepEnvironment(runtime, { nodeId: step.id });
    expect(result.ok).toBe(false);
    expect(result.code).toBe('account_selection_required');
    expect(result.choices).toHaveLength(2);
    const choices = result.choices as Array<{ profileKey: string; alias: string }>;
    expect(choices.map((choice) => choice.profileKey).sort()).toEqual(['acct-main', 'auto.douyin.com']);
    expect(result.error).toContain('抖音主号');
  });

  it('rejects an unbound proposal on a multi-account site but accepts an explicit binding', () => {
    const { graph, step } = makeBrowserGraph();
    const snapshot = makeSnapshot({ graph, skills: [BROWSER_SKILL], accounts: twoAccounts });
    const unbound = proposeWorkflowChanges(snapshot, '改配置', [
      { kind: 'updateStep', nodeId: step.id, patch: { config: { ...step.config } } },
    ]);
    expect(unbound.ok).toBe(false);
    expect(unbound.code).toBe('account_selection_required');
    expect(unbound.choices).toHaveLength(2);

    const bound = proposeWorkflowChanges(snapshot, '绑定抖音主号', [
      {
        kind: 'updateStep',
        nodeId: step.id,
        patch: { config: { ...step.config, browserProfileKey: 'acct-main' } },
      },
    ]);
    expect(bound.ok).toBe(true);
  });

  it('binds an explicit profileKey through mutation validation and rejects an unknown key', async () => {
    const { graph, step } = makeBrowserGraph();
    const { audit, events } = createAudit();
    const runtime = makeRuntime({
      snapshot: makeSnapshot({ graph, skills: [BROWSER_SKILL], accounts: twoAccounts }),
      audit,
    });
    const bound = await bindStepEnvironment(runtime, {
      nodeId: step.id,
      browserProfileKey: 'acct-main',
    });
    expect(bound.ok).toBe(true);
    expect(bound.mutation).toMatchObject({
      kind: 'updateStep',
      nodeId: step.id,
      patch: { config: { browserProfileKey: 'acct-main' } },
    });
    expect(events.at(-1)).toMatchObject({
      action: 'account.read',
      targetKind: 'browser_account',
      targetKey: 'acct-main',
    });

    const unknown = await bindStepEnvironment(runtime, {
      nodeId: step.id,
      browserProfileKey: 'ghost-account',
    });
    expect(unknown.ok).toBe(false);
    expect(unknown.code).toBe('not_found');
  });
});

describe('3A 单账号自动沿用', () => {
  it('auto-inherits the only account without error, for named and legacy accounts', async () => {
    const { graph, step } = makeBrowserGraph();
    for (const single of [
      makeAccountSummary('acct-main', '抖音主号', ['douyin.com'], 'active'),
      makeAccountSummary('auto.douyin.com', '抖音自动会话', [], 'active', true),
    ]) {
      const runtime = makeRuntime({
        snapshot: makeSnapshot({ graph, skills: [BROWSER_SKILL], accounts: [single] }),
      });
      const result = await bindStepEnvironment(runtime, { nodeId: step.id });
      expect(result.ok).toBe(true);
      expect(result.accountSelection).toMatchObject({
        selection: 'auto',
        profileKey: single.profileKey,
      });
      const proposal = proposeWorkflowChanges(
        makeSnapshot({ graph, skills: [BROWSER_SKILL], accounts: [single] }),
        '保持未绑定',
        [{ kind: 'updateStep', nodeId: step.id, patch: { config: { ...step.config } } }],
      );
      expect(proposal.ok).toBe(true);
    }
  });
});

/* ------------------------------------------------------------------------------------------
 * 5. bind_step_environment writes envBindings through mutation validation
 * ---------------------------------------------------------------------------------------- */

describe('bind_step_environment 环境变量绑定', () => {
  it('writes config.envBindings { kind, ref } while preserving existing config', async () => {
    const { graph, step } = makeLightGraph({ custom: 'keep' });
    const environment = summarizeEnvironmentVariables([
      makeMeta('BRAND_NAME', 'plain', { value: '默认品牌', description: '品牌名' }),
    ]);
    const { audit, events } = createAudit();
    const runtime = makeRuntime({
      snapshot: makeSnapshot({ graph, environment }),
      audit,
    });
    const result = await bindStepEnvironment(runtime, { nodeId: step.id, envKey: 'BRAND_NAME' });
    expect(result.ok).toBe(true);
    expect(result.mutation).toMatchObject({
      kind: 'updateStep',
      nodeId: step.id,
      patch: {
        config: {
          custom: 'keep',
          envBindings: { BRAND_NAME: { kind: 'plain', ref: 'BRAND_NAME' } },
        },
      },
    });
    expect(events.at(-1)).toMatchObject({
      action: 'env.update',
      targetKind: 'env_var',
      targetKey: 'BRAND_NAME',
    });
  });

  it('returns the full mutations list including an auto-derived forkSkillVariant for a base skill', async () => {
    const baseMarkdown = `---
name: browser-agent
description: 通用浏览器能力底板
role: base
allowedTools:
  - browser_goto
  - browser_snapshot
executionTier: agentic
inputs: []
outputs:
  - slot: data
    label: Data
    required: true
    dataType:
      media: json
      cardinality: single
configSchema:
  - key: objective
    label: Objective
    type: string
    required: false
---

# 底板
`;
    const baseSkill: SkillSummary = {
      uri: 'skill://browser-agent',
      name: 'browser-agent',
      description: '通用浏览器能力底板',
      role: 'base',
      allowedTools: ['browser_goto', 'browser_snapshot'],
      executionTier: 'agentic',
      inputs: [],
      outputs: BROWSER_SKILL.outputs,
      configSchema: BROWSER_SKILL.configSchema,
    };
    const { graph, step } = makeBrowserGraph();
    const baseStep: StepNode = {
      ...step,
      skillRef: { skillId: 'browser-agent', skillVersion: '1.0.0' },
    };
    const baseGraph: GraphIR = {
      ...graph,
      nodes: graph.nodes.map((node) => (node.id === step.id ? baseStep : node)),
    };
    const environment = summarizeEnvironmentVariables([
      makeMeta('BRAND_NAME', 'plain', { value: '默认品牌' }),
    ]);
    const provenance: ProvenanceSkill = {
      name: 'browser-agent',
      role: 'base',
      executionTier: 'agentic',
      skillMarkdown: baseMarkdown,
    };
    const runtime = makeRuntime({
      snapshot: makeSnapshot({
        graph: baseGraph,
        skills: [baseSkill],
        provenanceSkills: [provenance],
        environment,
      }),
    });

    const result = await bindStepEnvironment(runtime, { nodeId: step.id, envKey: 'BRAND_NAME' });

    expect(result.ok).toBe(true);
    expect(result.mutation).toMatchObject({ kind: 'updateStep', nodeId: step.id });
    const mutations = result.mutations as GraphMutation[];
    expect(mutations.map((mutation) => mutation.kind)).toEqual(['updateStep', 'forkSkillVariant']);
    const fork = mutations[1];
    expect(fork?.kind === 'forkSkillVariant' ? fork.skillMarkdown : '').toContain('browser_goto');
  });

  it('binds a secret by key without reading its value, and rejects an unknown key', async () => {
    const { graph, step } = makeLightGraph();
    const environment = summarizeEnvironmentVariables([
      makeMeta('FEISHU_WEBHOOK_SECRET', 'secret', { status: 'ready' }),
    ]);
    const runtime = makeRuntime({ snapshot: makeSnapshot({ graph, environment }) });
    const result = await bindStepEnvironment(runtime, {
      nodeId: step.id,
      envKey: 'FEISHU_WEBHOOK_SECRET',
    });
    expect(result.ok).toBe(true);
    expect(result.mutation).toMatchObject({
      patch: { config: { envBindings: { FEISHU_WEBHOOK_SECRET: { kind: 'secret', ref: 'FEISHU_WEBHOOK_SECRET' } } } },
    });
    const unknown = await bindStepEnvironment(runtime, { nodeId: step.id, envKey: 'MISSING_KEY' });
    expect(unknown.ok).toBe(false);
    expect(unknown.code).toBe('not_found');
  });
});

/* ------------------------------------------------------------------------------------------
 * 6. request_browser_account_login: pending placeholder, no login state
 * ---------------------------------------------------------------------------------------- */

describe('request_browser_account_login', () => {
  it('creates a pending_login placeholder, returns the settings location, and audits it', async () => {
    const browserAccount = createBrowserAccountPort();
    const { audit, events } = createAudit();
    const runtime = makeRuntime({ browserAccount: browserAccount.port, audit });
    const result = await requestBrowserAccountLogin(runtime, {
      alias: '小红书品牌号',
      description: '品牌内容发布',
      domain: 'xiaohongshu.com',
    });
    expect(result.ok).toBe(true);
    expect(browserAccount.createCalls).toHaveLength(1);
    expect(browserAccount.createCalls[0]).toMatchObject({
      alias: '小红书品牌号',
      domainBindings: ['xiaohongshu.com'],
      loginMethod: 'interactive_local',
    });
    expect(result.account).toMatchObject({
      profileKey: 'acct-created-1',
      alias: '小红书品牌号',
      status: 'pending_login',
    });
    expect(result.account).not.toHaveProperty('stateVersion');
    expect(result.settings).toEqual({ section: 'accounts', profileKey: 'acct-created-1' });
    expect(result.hint).toContain('一键登录');
    expect(events.at(-1)).toMatchObject({
      action: 'account.login',
      targetKind: 'browser_account',
      targetKey: 'acct-created-1',
    });
  });
});

/* ------------------------------------------------------------------------------------------
 * 7. Runtime read_environment_variable + context permissions
 * ---------------------------------------------------------------------------------------- */

describe('runtime read_environment_variable 与上下文限权', () => {
  const runtimeSnapshot = (graph: GraphIR) =>
    makeSnapshot({
      graph,
      scope: { kind: 'node', nodeId: 'write', mode: 'runtime', runId: 'run-1' },
    });

  it('reads a plain variable in runtime mode and audits without the value', async () => {
    const store = createEnvStore([
      makeMeta('BRAND_NAME', 'plain', { value: '默认品牌', description: '品牌名' }),
    ]);
    const { audit, events } = createAudit();
    const { graph } = makeLightGraph();
    const runtime = makeRuntime({
      snapshot: runtimeSnapshot(graph),
      mode: 'runtime',
      environment: store.port,
      audit,
    });
    const result = await readEnvironmentVariable(runtime, { key: 'BRAND_NAME' });
    expect(result).toMatchObject({
      ok: true,
      key: 'BRAND_NAME',
      kind: 'plain',
      filled: true,
      value: '默认品牌',
    });
    expect(events.at(-1)).toMatchObject({
      action: 'env.read',
      targetKind: 'env_var',
      targetKey: 'BRAND_NAME',
      actorType: 'agent',
    });
    expect(JSON.stringify(events)).not.toContain('默认品牌');
  });

  it('refuses to read a secret in runtime mode (403 + audit, no value)', async () => {
    const store = createEnvStore([
      makeMeta('FEISHU_WEBHOOK_SECRET', 'secret', { status: 'ready' }),
    ]);
    const { audit, events } = createAudit();
    const { graph } = makeLightGraph();
    const runtime = makeRuntime({
      snapshot: runtimeSnapshot(graph),
      mode: 'runtime',
      environment: store.port,
      audit,
    });
    const result = await readEnvironmentVariable(runtime, { key: 'FEISHU_WEBHOOK_SECRET' });
    expect(result.ok).toBe(false);
    expect(result.statusCode).toBe(403);
    expect(result.code).toBe('environment_forbidden');
    expect(result).not.toHaveProperty('value');
    expect(events.at(-1)).toMatchObject({
      action: 'env.read',
      targetKind: 'env_var',
      targetKey: 'FEISHU_WEBHOOK_SECRET',
    });
  });

  it('refuses read_environment_variable in builder mode (403 + audit)', async () => {
    const store = createEnvStore([makeMeta('BRAND_NAME', 'plain', { value: '默认品牌' })]);
    const { audit, events } = createAudit();
    const { graph } = makeLightGraph();
    const runtime = makeRuntime({
      snapshot: makeSnapshot({ graph }),
      mode: 'builder',
      environment: store.port,
      audit,
    });
    const result = await readEnvironmentVariable(runtime, { key: 'BRAND_NAME' });
    expect(result.statusCode).toBe(403);
    expect(events.at(-1)).toMatchObject({
      action: 'env.read',
      targetKind: 'env_var',
      targetKey: 'BRAND_NAME',
    });
  });

  it('registers only runtime-permitted environment tools in runtime context', () => {
    const { graph } = makeLightGraph();
    const builderTools = createWorkflowAgentTools(makeSnapshot({ graph }), { mode: 'builder' });
    for (const name of ENVIRONMENT_TOOL_NAMES) {
      if (name === 'read_environment_variable') {
        expect(builderTools[name]).toBeUndefined();
      } else {
        expect(builderTools[name]).toBeDefined();
      }
    }
    const runtimeTools = createWorkflowAgentTools(runtimeSnapshot(graph), { mode: 'runtime' });
    expect(runtimeTools['bind_step_environment']).toBeUndefined();
    expect(runtimeTools['request_browser_account_login']).toBeUndefined();
    expect(runtimeTools['list_environment_variables']).toBeDefined();
    expect(runtimeTools['read_environment_variable']).toBeDefined();
  });
});

/* ------------------------------------------------------------------------------------------
 * 8. Security red lines: 403 + audit (action/key only)
 * ---------------------------------------------------------------------------------------- */

describe('安全红线：拒绝伪造登录态 / 删除 / profileKey / process.env / 密文写入', () => {
  it('rejects cookies and complete-login fields on request_browser_account_login (403 + audit)', async () => {
    const browserAccount = createBrowserAccountPort();
    const { audit, events } = createAudit();
    const runtime = makeRuntime({ browserAccount: browserAccount.port, audit });

    const withCookies = await requestBrowserAccountLogin(runtime, {
      alias: '抖音主号',
      domain: 'douyin.com',
      cookies: [{ name: 'sid', value: 'cookie-secret' }],
    });
    expect(withCookies.ok).toBe(false);
    expect(withCookies.statusCode).toBe(403);
    expect(withCookies.code).toBe('environment_forbidden');
    expect(browserAccount.createCalls).toHaveLength(0);
    expect(events.at(-1)).toMatchObject({
      action: 'account.login',
      targetKind: 'browser_account',
    });
    expect(JSON.stringify(events)).not.toContain('cookie-secret');

    const forced = await requestBrowserAccountLogin(runtime, {
      alias: '抖音主号',
      domain: 'douyin.com',
      completeLogin: true,
    });
    expect(forced.statusCode).toBe(403);
    expect(browserAccount.createCalls).toHaveLength(0);
    expect(events.at(-1)).toMatchObject({
      action: 'account.login',
      targetKind: 'browser_account',
      targetKey: '抖音主号',
    });

    const hijack = await requestBrowserAccountLogin(runtime, {
      alias: '抖音主号',
      domain: 'douyin.com',
      profileKey: 'evil-key',
    });
    expect(hijack.statusCode).toBe(403);
    expect(browserAccount.createCalls).toHaveLength(0);
    expect(events.at(-1)).toMatchObject({
      targetKind: 'browser_account',
    });
  });

  it('rejects delete intent on update (403 + audit, no store write)', async () => {
    const store = createEnvStore([makeMeta('BRAND_NAME', 'plain', { value: '默认' })]);
    const { audit, events } = createAudit();
    const runtime = makeRuntime({ environment: store.port, audit });
    const result = await updateEnvironmentVariable(runtime, {
      key: 'BRAND_NAME',
      value: 'x',
      delete: true,
    });
    expect(result.ok).toBe(false);
    expect(result.statusCode).toBe(403);
    expect(store.puts).toHaveLength(0);
    expect(events.at(-1)).toMatchObject({
      action: 'env.delete',
      targetKind: 'env_var',
      targetKey: 'BRAND_NAME',
    });
  });

  it('rejects writing encrypted_state_blob through a tool payload (403 + audit)', async () => {
    const store = createEnvStore();
    const { audit, events } = createAudit();
    const runtime = makeRuntime({ environment: store.port, audit });
    const result = await createEnvironmentVariable(runtime, {
      key: 'BRAND_NAME',
      kind: 'plain',
      value: 'ok',
      encrypted_state_blob: 'ciphertext',
    });
    expect(result.ok).toBe(false);
    expect(result.statusCode).toBe(403);
    expect(store.puts).toHaveLength(0);
    expect(events.at(-1)).toMatchObject({
      action: 'account.login',
      targetKind: 'browser_account',
      targetKey: 'BRAND_NAME',
    });
    expect(JSON.stringify(events)).not.toContain('ciphertext');
  });

  it('rejects process.env / host process env names as env keys (403 + audit)', async () => {
    const store = createEnvStore([makeMeta('BRAND_NAME', 'plain', { value: '默认' })]);
    const { audit, events } = createAudit();
    const runtime = makeRuntime({ environment: store.port, audit });
    const passthrough = await updateEnvironmentVariable(runtime, {
      key: 'process.env',
      value: 'leak',
    });
    expect(passthrough.statusCode).toBe(403);
    expect(store.puts).toHaveLength(0);
    expect(events.at(-1)).toMatchObject({ targetKind: 'env_var', targetKey: 'process.env' });

    const hostName = await createEnvironmentVariable(runtime, {
      key: 'DATABASE_URL',
      kind: 'plain',
      value: 'postgres://x',
    });
    expect(hostName.statusCode).toBe(403);
    expect(store.puts).toHaveLength(0);
    expect(events.at(-1)).toMatchObject({ targetKind: 'env_var', targetKey: 'DATABASE_URL' });
  });

  it('rejects profileKey attempts on bind_step_environment (403 + audit)', async () => {
    const { graph, step } = makeLightGraph();
    const environment = summarizeEnvironmentVariables([
      makeMeta('BRAND_NAME', 'plain', { value: '默认' }),
    ]);
    const { audit, events } = createAudit();
    const runtime = makeRuntime({
      snapshot: makeSnapshot({ graph, environment }),
      audit,
    });
    const result = await bindStepEnvironment(runtime, {
      nodeId: step.id,
      envKey: 'BRAND_NAME',
      profileKey: 'hijack',
    });
    expect(result.ok).toBe(false);
    expect(result.statusCode).toBe(403);
    expect(events.at(-1)).toMatchObject({ targetKind: 'browser_account', targetKey: 'hijack' });
  });

  it('rejects a runtime-context bind / login request with 403 + audit', async () => {
    const { graph, step } = makeLightGraph();
    const { audit, events } = createAudit();
    const runtime = makeRuntime({
      snapshot: makeSnapshot({
        graph,
        scope: { kind: 'node', nodeId: step.id, mode: 'runtime', runId: 'run-1' },
      }),
      mode: 'runtime',
      audit,
    });
    const bind = await bindStepEnvironment(runtime, { nodeId: step.id });
    expect(bind.statusCode).toBe(403);
    expect(events.at(-1)).toMatchObject({ targetKind: 'env_var', targetKey: step.id });

    const browserAccount = createBrowserAccountPort();
    const login = await requestBrowserAccountLogin(
      makeRuntime({ browserAccount: browserAccount.port, audit, mode: 'runtime' }),
      { alias: '抖音主号', domain: 'douyin.com' },
    );
    expect(login.statusCode).toBe(403);
    expect(browserAccount.createCalls).toHaveLength(0);
    expect(events.at(-1)).toMatchObject({
      action: 'account.login',
      targetKind: 'browser_account',
      targetKey: '抖音主号',
    });
  });

  it('rejects a mutation carrying login-state fields (403) and sanitizeMutations drops it', () => {
    const { graph } = makeLightGraph();
    const badMutation = {
      kind: 'updateStep',
      nodeId: 'write',
      patch: { config: { encrypted_state_blob: 'ciphertext' } },
    } as unknown as GraphMutation;
    const result = proposeWorkflowChanges(makeSnapshot({ graph }), '偷写登录态', [badMutation]);
    expect(result.ok).toBe(false);
    expect(result.statusCode).toBe(403);
    expect(result.code).toBe('environment_forbidden');
    expect(JSON.stringify(result)).not.toContain('ciphertext');
    expect(sanitizeMutations([badMutation], graph)).toEqual([]);
  });

  it('rejects a process.env envBindings key and malformed envBindings shapes', () => {
    const { graph, step } = makeLightGraph();
    const passthrough = proposeWorkflowChanges(makeSnapshot({ graph }), '透传', [
      {
        kind: 'updateStep',
        nodeId: step.id,
        patch: {
          config: {
            ...step.config,
            envBindings: { 'process.env': { kind: 'plain', ref: 'process.env' } },
          },
        },
      },
    ]);
    expect(passthrough.ok).toBe(false);
    expect(passthrough.statusCode).toBe(403);
    expect(passthrough.code).toBe('environment_forbidden');
    expect(passthrough.error).toContain('process.env');

    const malformed = proposeWorkflowChanges(makeSnapshot({ graph }), '形状错误', [
      {
        kind: 'updateStep',
        nodeId: step.id,
        patch: { config: { ...step.config, envBindings: { BRAND_NAME: 'not-an-object' } } },
      },
    ]);
    expect(malformed.ok).toBe(false);
    expect(malformed.error).toContain('envBindings');
  });
});
