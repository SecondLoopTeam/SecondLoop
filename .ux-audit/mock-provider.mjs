#!/usr/bin/env node
/**
 * OpenAI-compatible stub for UX audits.
 *
 * A UX run should not spend real model or image quota: the point of the audit is the
 * interface, and a generation that takes 40 seconds makes the flow flaky. Point the
 * workbench's Agent / image channel at this server (设置 → Base URL) and every chat or image
 * call answers instantly with a fixed payload.
 *
 *   node .ux-audit/mock-provider.mjs            # listens on 127.0.0.1:4599
 *   PORT=5000 node .ux-audit/mock-provider.mjs
 *
 * What it can and cannot stand in for:
 * - Chat completions: any *fast* step (for example a light inline-prompt step) gets the canned note
 *   JSON below. Agentic image steps get the two tool rounds they ask for (render + manifest),
 *   and the streaming workflow agent gets inspect → propose → a closing sentence.
 * - Workflow generation: the one-shot `POST /workflows { seed: 'agent' }` prompt is
 *   recognised and answered with parseable `{summary, mutations}` JSON, so an empty
 *   workspace can be created from one sentence without spending real quota.
 * - Images: any caller of `POST /v1/images/generations` gets a 1×1 PNG, which is enough to
 *   prove the pipeline stores and serves a cover, not enough to judge the picture.
 */
import { createServer } from 'node:http';

const PORT = Number(process.env.PORT ?? 4599);

/** A note that satisfies the `xhs-note` artifact's required fields. */
const NOTE = {
  title: '冰箱里放一夜，早上直接喝',
  body: '冷萃咖啡液前一晚放进冰箱，第二天拎起就能喝。通勤路上不用等，也不用找店。',
  hashtags: ['#冷萃咖啡', '#通勤早餐', '#懒人咖啡'],
  coverPrompt: 'A glass of cold brew on a wooden desk by a window, morning light, shallow depth of field',
};

/** 1×1 transparent PNG. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

/**
 * A tiny, *legal* workflow the streaming agent can propose.
 *
 * The tool that receives it (`propose_workflow_changes`) validates against the live draft,
 * so this has to be a genuinely well-formed bipartite graph — a fixed fake that only looked
 * like JSON would land as a red validation card instead of a happy preview. Ids are prefixed
 * `ux-` so they do not collide with a real workflow's ids.
 */

/**
 * A rich proposal for the seeded `p0-diff` graph.
 *
 * The fixture graph is artifact → light step → artifact, plus a second light step that
 * produces the `旧版封面` leaf. The proposal exercises every diff shape the P0 preview has
 * to explain: a renamed step with a rewritten prompt and input port, an artifact whose
 * media changes markdown → text, a new step + artifact + two edges, and one removed leaf.
 * All ids and types are taken from `p0-fixtures.mjs`; drifting either side makes the
 * `propose_workflow_changes` tool reject the batch instead of opening a preview.
 */
const P0DIFF_PROPOSAL = {
  summary:
    '把「写初稿」改名为「写小红书初稿」并细化指令，选题简报改为纯文本，新增「合规润色」步骤与「最终文案」，移除旧版封面。',
  mutations: [
    {
      kind: 'updateStep',
      nodeId: 'p0d-draft',
      patch: {
        label: '写小红书初稿',
        lightPrompt: '把简报写成更有画面感的小红书种草文案，保留具体场景。',
        inputs: [
          {
            slot: 'brief',
            label: '简报',
            required: true,
            dataType: { media: 'text', cardinality: 'single' },
          },
        ],
      },
    },
    {
      kind: 'updateArtifactType',
      nodeId: 'p0d-brief',
      dataType: { media: 'text', cardinality: 'single' },
    },
    {
      kind: 'addStep',
      node: {
        id: 'p0d-polish',
        nodeType: 'step',
        label: '合规润色',
        kind: 'light',
        executionTier: 'fast',
        lightSpec: {
          mode: 'inline_prompt',
          prompt: '检查文案的事实与用词，整理成最终发布稿',
        },
        inputs: [
          {
            slot: 'draft',
            label: '初稿',
            required: true,
            dataType: { media: 'json', cardinality: 'single' },
          },
        ],
        outputs: [
          {
            slot: 'final',
            label: '终稿',
            required: true,
            dataType: { media: 'markdown', cardinality: 'single' },
          },
        ],
        config: {},
        budget: { maxSteps: 15, maxTokens: 8192, timeoutSec: 600 },
      },
    },
    {
      kind: 'addArtifact',
      node: {
        id: 'p0d-final',
        nodeType: 'artifact',
        label: '最终文案',
        dataType: { media: 'markdown', cardinality: 'single' },
        deliverable: true,
      },
    },
    { kind: 'connect', edge: { source: 'p0d-draft-note', target: 'p0d-polish', slot: 'draft' } },
    { kind: 'connect', edge: { source: 'p0d-polish', target: 'p0d-final', slot: 'final' } },
    { kind: 'removeNode', nodeId: 'p0d-old-cover' },
  ],
};

const WORKFLOW_PROPOSAL = {
  summary: '搭一条极简图文流水线：先定选题，再写文案，最后产出成稿。',
  mutations: [
    {
      kind: 'addArtifact',
      node: {
        id: 'ux-brief',
        nodeType: 'artifact',
        label: '选题简报',
        dataType: { media: 'markdown', cardinality: 'single' },
        sourceInput: { value: '冷萃咖啡液' },
      },
    },
    {
      kind: 'addStep',
      node: {
        id: 'ux-write',
        nodeType: 'step',
        label: '写文案',
        kind: 'light',
        executionTier: 'fast',
        lightSpec: { mode: 'inline_prompt', prompt: '把简报写成小红书文案' },
        inputs: [
          { slot: 'brief', label: 'Brief', required: true, dataType: { media: 'markdown', cardinality: 'single' } },
        ],
        outputs: [
          { slot: 'note', label: 'Note', required: true, dataType: { media: 'json', cardinality: 'single' } },
        ],
        config: {},
        budget: { maxSteps: 15, maxTokens: 8192, timeoutSec: 600 },
      },
    },
    {
      kind: 'addArtifact',
      node: { id: 'ux-note', nodeType: 'artifact', label: '成稿', dataType: { media: 'json', cardinality: 'single' } },
    },
    { kind: 'connect', edge: { source: 'ux-brief', target: 'ux-write', slot: 'brief' } },
    { kind: 'connect', edge: { source: 'ux-write', target: 'ux-note', slot: 'note' } },
  ],
};

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

function send(response, status, payload) {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
  });
  response.end(body);
}

/**
 * The cover step is agentic: it needs tool calls, not prose. Answering with text made the step
 * fail on a missing `/workspace/output/manifest.json`, which in turn meant no approval
 * checkpoint was ever emitted. These two rounds are the minimum the skill asks for — render one
 * image, then write the manifest — after which the loop gets a plain closing message.
 */
function agentToolCall(body, round) {
  if (round === 0) {
    return {
      id: 'call_img_1',
      type: 'function',
      function: {
        name: 'generate_image',
        arguments: JSON.stringify({ prompt: 'a glass of cold brew on a wooden desk, morning light' }),
      },
    };
  }
  if (round === 1) {
    return {
      id: 'call_manifest_1',
      type: 'function',
      function: {
        name: 'write_file',
        arguments: JSON.stringify({
          path: 'manifest.json',
          content: JSON.stringify({
            schemaVersion: 1,
            summary: 'cold brew on a wooden desk',
            artifacts: [
              {
                relativePath: 'generated.png',
                type: 'image',
                mimeType: 'image/png',
                previewMeta: { alt: 'cold brew coffee on a desk by the window' },
              },
            ],
          }),
        }),
      },
    };
  }
  return null;
}

function assistantToolRounds(messages) {
  return (messages ?? []).filter(
    (message) => message?.role === 'assistant' && Array.isArray(message.tool_calls),
  ).length;
}

/**
 * Decide one assistant turn for a tool-bearing request.
 *
 * Two very different callers send `tools`:
 * - a sandbox agentic step (image / manifest writer) that needs `generate_image` then
 *   `write_file`, and
 * - the workbench's streaming chat agent, whose tool set contains `inspect_workflow`.
 * The tool names are the only reliable discriminator, so both the tool call *and* the prose
 * are chosen here rather than in the route.
 */
function mockTurn(parsed, round, raw) {
  const names = (parsed.tools ?? []).map((tool) => tool?.function?.name);
  const isWorkflowAgent = names.includes('inspect_workflow');
  const wantsP0Diff = raw.includes('UXP0DIFF');

  if (isWorkflowAgent) {
    if (round === 0) {
      return {
        toolCall: { id: 'call_inspect_1', type: 'function', function: { name: 'inspect_workflow', arguments: '{}' } },
        content: '我先看看当前工作流的节点和连线，再给你一个方案。',
      };
    }
    if (round === 1) {
      return {
        toolCall: {
          id: 'call_propose_1',
          type: 'function',
          function: {
            name: 'propose_workflow_changes',
            arguments: JSON.stringify(wantsP0Diff ? P0DIFF_PROPOSAL : WORKFLOW_PROPOSAL),
          },
        },
        content: '',
      };
    }
    const proposal = wantsP0Diff ? P0DIFF_PROPOSAL : WORKFLOW_PROPOSAL;
    return { toolCall: null, content: `修改方案：${proposal.summary}` };
  }

  const toolCall = agentToolCall(parsed, round);
  return { toolCall, content: toolCall === null ? '封面与清单都已写好。' : '' };
}

/**
 * Pick the workflow title a naming request (Issue #41) should answer with.
 *
 * The naming call carries a stable system marker (`工作流命名助手`). Markers in the requirement
 * pick a fixed title; otherwise the title follows the language of the user requirement (Han vs
 * Latin) so an English ask gets an English name. Kept short (<=14 Han / <=28 ASCII) so the
 * production `cleanNamingOutput` truncation is a no-op here and the flows assert the final text.
 */
function pickNamingTitle(parsed, raw) {
  if (raw.includes('UXNAME_14B')) return '小红书图文笔记封面制作流程图';
  if (raw.includes('UXNAME_UNIQUE')) return '季度运营数据总览';
  if (raw.includes('UXNAME_ALT')) return '每周销售数据汇总分析';
  const userMessage = (parsed.messages ?? []).find((message) => message?.role === 'user');
  const text = typeof userMessage?.content === 'string' ? userMessage.content : '';
  const han = (text.match(/\p{Script=Han}/gu) ?? []).length;
  const latin = (text.match(/\p{Script=Latin}/gu) ?? []).length;
  return han > latin ? '抖音账号视频点赞数据汇总整理' : 'Daily Douyin Likes Report';
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? '/', `http://127.0.0.1:${PORT}`);
  const raw = request.method === 'POST' ? await readBody(request) : '';

  // Every call is logged: when a flow fails it is usually because something reached the real
  // provider instead of this stub, and an empty log is the proof.
  process.stdout.write(`${request.method ?? 'GET'} ${url.pathname} ${raw.length}B\n`);

  if (url.pathname.endsWith('/chat/completions')) {
    // The app streams chat completions. Answering a `stream: true` request with a plain JSON
    // body reads as "model returned an empty response (0 completion tokens)", so the stub has
    // to speak SSE whenever the caller asks for it.
    // Issue #41 naming requests carry the `工作流命名助手` system marker. Naming answers fast
    // unless a flow asks for UXNAME_SLOW (delay ~7s) to exercise timing B; a build request with
    // UXBUILD_SLOW holds ~20s so the background badge stays on screen. UXSLOW keeps its 9s.
    const isNamingRequest = raw.includes('工作流命名助手');
    if (isNamingRequest && raw.includes('UXNAME_SLOW')) {
      await new Promise((resolve) => setTimeout(resolve, 7000));
    } else if (!isNamingRequest && raw.includes('UXBUILD_SLOW')) {
      await new Promise((resolve) => setTimeout(resolve, 20000));
    } else if (raw.includes('UXSLOW')) {
      await new Promise((resolve) => setTimeout(resolve, 9000));
    }

    // A run whose brief carries UXFAIL makes the stub answer 500, which is how the
    // degradation path (upstream 5xx) gets exercised without touching real credentials.
    if (raw.includes('UXFAIL')) {
      send(response, 500, { error: 'stub upstream failure' });
      return;
    }

    let parsed = {};
    try {
      parsed = JSON.parse(raw || '{}');
    } catch {
      parsed = {};
    }
    const wantsStream = parsed.stream === true;
    const hasTools = Array.isArray(parsed.tools) && parsed.tools.length > 0;
    const turn = hasTools ? mockTurn(parsed, assistantToolRounds(parsed.messages), raw) : null;

    // `POST /workflows { seed: 'agent' }` calls the one-shot proposer with no tools: a single
    // user message containing the GraphMutation contract and asking for {summary, mutations}.
    // Without this branch the stub answered with the note JSON, which parsed to no mutations
    // and created a workflow with an empty canvas.
    const wantsOneShotWorkflow =
      !hasTools &&
      (raw.includes('Mutation shapes you may use') ||
        raw.includes('GraphMutation') ||
        (raw.includes('"mutations"') && raw.includes('addArtifact')));
    if (wantsOneShotWorkflow) {
      const content = JSON.stringify({
        summary: WORKFLOW_PROPOSAL.summary,
        mutations: WORKFLOW_PROPOSAL.mutations,
      });
      if (wantsStream) {
        response.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        const chunk = (delta, finish) =>
          `data: ${JSON.stringify({
            id: 'chatcmpl-ux-mock',
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: 'ux-mock',
            choices: [{ index: 0, delta, finish_reason: finish }],
          })}\n\n`;
        response.write(chunk({ role: 'assistant', content }, null));
        response.write(chunk({}, 'stop'));
        response.write('data: [DONE]\n\n');
        response.end();
        return;
      }
      send(response, 200, {
        id: 'chatcmpl-ux-mock',
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: 'ux-mock',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 60, total_tokens: 70 },
      });
      return;
    }

    if (isNamingRequest) {
      // A naming 500 probe: the production path must swallow it and keep the heuristic name.
      if (raw.includes('UXNAME_FAIL')) {
        send(response, 500, { error: 'stub naming failure' });
        return;
      }
      const title = pickNamingTitle(parsed, raw);
      if (wantsStream) {
        response.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        const chunk = (delta, finish) =>
          `data: ${JSON.stringify({
            id: 'chatcmpl-ux-mock',
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: 'ux-mock',
            choices: [{ index: 0, delta, finish_reason: finish }],
          })}\n\n`;
        response.write(chunk({ role: 'assistant', content: title }, null));
        response.write(chunk({}, 'stop'));
        response.write('data: [DONE]\n\n');
        response.end();
        return;
      }
      send(response, 200, {
        id: 'chatcmpl-ux-mock',
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: 'ux-mock',
        choices: [
          { index: 0, message: { role: 'assistant', content: title }, finish_reason: 'stop' },
        ],
        usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 },
      });
      return;
    }

    if (hasTools && turn !== null) {
      const finish = turn.toolCall === null ? 'stop' : 'tool_calls';
      const message =
        turn.toolCall === null
          ? { role: 'assistant', content: turn.content }
          : { role: 'assistant', content: turn.content, tool_calls: [turn.toolCall] };
      if (wantsStream) {
        response.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        const chunk = (delta, finishReason) =>
          `data: ${JSON.stringify({
            id: 'chatcmpl-ux-mock',
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: 'ux-mock',
            choices: [{ index: 0, delta, finish_reason: finishReason }],
          })}\n\n`;
        const delta = turn.toolCall === null
          ? { role: 'assistant', content: turn.content }
          : {
              role: 'assistant',
              ...(turn.content === '' ? {} : { content: turn.content }),
              tool_calls: [{ index: 0, ...turn.toolCall }],
            };
        response.write(chunk(delta, null));
        response.write(chunk({}, finish));
        response.write('data: [DONE]\n\n');
        response.end();
        return;
      }
      send(response, 200, {
        id: 'chatcmpl-ux-mock',
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: 'ux-mock',
        choices: [{ index: 0, message, finish_reason: finish }],
        usage: { prompt_tokens: 10, completion_tokens: 40, total_tokens: 50 },
      });
      return;
    }
    if (wantsStream) {
      const content = JSON.stringify(NOTE);
      response.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      const chunk = (delta, finish) =>
        `data: ${JSON.stringify({
          id: 'chatcmpl-ux-mock',
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model: 'ux-mock',
          choices: [{ index: 0, delta, finish_reason: finish }],
        })}\n\n`;
      response.write(chunk({ role: 'assistant', content }, null));
      response.write(chunk({}, 'stop'));
      response.write('data: [DONE]\n\n');
      response.end();
      return;
    }
    send(response, 200, {
      id: 'chatcmpl-ux-mock',
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: 'ux-mock',
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: JSON.stringify(NOTE) },
          finish_reason: 'stop',
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 60, total_tokens: 70 },
    });
    return;
  }

  if (url.pathname.endsWith('/images/generations')) {
    send(response, 200, {
      created: Math.floor(Date.now() / 1000),
      data: [{ b64_json: PNG.toString('base64') }],
    });
    return;
  }

  if (url.pathname.endsWith('/models')) {
    send(response, 200, {
      object: 'list',
      data: [
        { id: 'ux-mock-chat', object: 'model', owned_by: 'ux-audit' },
        { id: 'ux-mock-image', object: 'model', owned_by: 'ux-audit' },
      ],
    });
    return;
  }

  send(response, 404, { error: { message: `no stub for ${url.pathname}` } });
});

server.listen(PORT, '127.0.0.1', () => {
  process.stdout.write(`ux mock provider on http://127.0.0.1:${PORT}/v1\n`);
});
