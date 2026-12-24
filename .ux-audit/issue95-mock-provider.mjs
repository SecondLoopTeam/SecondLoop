#!/usr/bin/env node
/**
 * Issue #95 WP6 isolated-stack mock provider (OpenAI-compatible, streaming).
 *
 * Separate from `.ux-audit/mock-provider.mjs` (left untouched) because the Issue #95 flows need
 * three deterministic answers the generic stub does not know about:
 *   1. failure triage (strict JSON with 2 repair directions),
 *   2. Phase C repair proposal (`{summary, mutations:[updateStep variant]}`),
 *   3. a plain-text workflow-agent reply so a chat card continuation / free-text interrupt
 *      completes without spending real model quota.
 *
 *   PORT=4597 node .ux-audit/issue95-mock-provider.mjs
 */
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..');
const PORT = Number(process.env.PORT ?? 4597);

const BASE_SKILL = readFileSync(join(REPO_ROOT, 'skills/browser-agent/SKILL.md'), 'utf8')
  // The upstream skill body mentions two forbidden URL schemes on one line; card validation
  // rejects those tokens, so the fixture variant keeps the contract but uses a neutral phrase.
  .replace(/javascript:/gi, 'unsafe-scheme')
  .replace(/data:/gi, 'unsafe-scheme');
const BEFORE_MARKER = '\n<!-- issue95: 修复前：按列表页直接提取，未说明 frontmatter 缩进约束 -->\n';
const AFTER_MARKER = '\n<!-- issue95: 修复后：已修正 frontmatter 缩进，并补齐 report 字段提取说明 -->\n';
const AFTER_SKILL = `${BASE_SKILL}${AFTER_MARKER}`;

const INPUT_PORTS = [
  { slot: 'target', label: '任务对象', required: true, dataType: { media: 'markdown', cardinality: 'single' } },
];

const REPORT_OUTPUTS = [
  {
    slot: 'report',
    label: 'Report',
    required: true,
    dataType: {
      media: 'json',
      cardinality: 'single',
      requiredFields: {
        target: 'string',
        summary: 'string',
        findings: 'array',
        citations: 'array',
      },
    },
  },
];

const AFTER_VARIANT = {
  baseSkillId: 'browser-agent',
  baseSkillVersion: '1.0.0',
  variantId: 'fix-variant-2',
  skillMarkdown: AFTER_SKILL,
  scripts: {},
  inputs: INPUT_PORTS,
  outputs: REPORT_OUTPUTS,
};

const TRIAGE = {
  failureClass: 'skill',
  rootCause: '步骤私有技能规范的 frontmatter 缩进损坏，导致技能清单解析失败。',
  summary: '修复 SKILL.md frontmatter 缩进，并补齐 report 字段提取说明。',
  directions: [
    {
      id: 'fix-fields',
      label: '修改提取字段规则',
      description: '修正 frontmatter 缩进并明确 report 字段提取规则。',
      recommended: true,
      instruction: '修正 SKILL.md frontmatter 缩进，并补充 report 的 target/summary/findings/citations 提取规则。',
    },
    {
      id: 'pagination',
      label: '改用翻页兜底',
      description: '在技能规范里增加列表页翻页兜底策略。',
      instruction: '在 SKILL.md 中增加列表页翻页兜底策略，并保留现有字段契约。',
    },
  ],
};

const REPAIR_PROPOSAL = {
  summary: '修正 SKILL.md frontmatter 缩进并补齐 report 字段提取说明。',
  mutations: [
    {
      kind: 'updateStep',
      nodeId: 'fix',
      patch: { variant: AFTER_VARIANT },
    },
  ],
};

function readBody(request) {
  return new Promise((resolvePromise, reject) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => resolvePromise(Buffer.concat(chunks).toString('utf8')));
    request.on('error', reject);
  });
}

function sendJson(response, status, payload) {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
  });
  response.end(body);
}

function sendStream(response, content) {
  response.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });
  const chunk = (delta, finish) =>
    `data: ${JSON.stringify({
      id: 'chatcmpl-issue95-mock',
      object: 'chat.completion.chunk',
      created: Math.floor(Date.now() / 1000),
      model: 'issue95-mock',
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`;
  response.write(chunk({ role: 'assistant', content }, null));
  response.write(chunk({}, 'stop'));
  response.write('data: [DONE]\n\n');
  response.end();
}

function reply(response, parsed, content) {
  if (parsed.stream === true) {
    sendStream(response, content);
    return;
  }
  sendJson(response, 200, {
    id: 'chatcmpl-issue95-mock',
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: 'issue95-mock',
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 40, total_tokens: 50 },
  });
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? '/', `http://127.0.0.1:${PORT}`);
  const raw = request.method === 'POST' ? await readBody(request) : '';
  process.stdout.write(`${request.method ?? 'GET'} ${url.pathname} ${raw.length}B\n`);

  if (url.pathname.endsWith('/chat/completions')) {
    let parsed = {};
    try {
      parsed = JSON.parse(raw || '{}');
    } catch {
      parsed = {};
    }
    if (raw.includes('步骤失败分诊专家')) {
      reply(response, parsed, JSON.stringify(TRIAGE));
      return;
    }
    if (raw.includes('You are editing a typed bipartite workflow graph')) {
      reply(response, parsed, JSON.stringify(REPAIR_PROPOSAL));
      return;
    }
    // Workflow-agent chat (and its continuation after answering a card): plain text is a valid
    // final assistant turn and needs no tool call.
    reply(response, parsed, '收到，我会按你的说明继续处理。');
    return;
  }

  if (url.pathname.endsWith('/images/generations')) {
    sendJson(response, 200, { created: Math.floor(Date.now() / 1000), data: [] });
    return;
  }

  if (url.pathname.endsWith('/models')) {
    sendJson(response, 200, {
      object: 'list',
      data: [{ id: 'issue95-mock-chat', object: 'model', owned_by: 'ux-audit' }],
    });
    return;
  }

  sendJson(response, 404, { error: { message: `no stub for ${url.pathname}` } });
});

server.listen(PORT, '127.0.0.1', () => {
  process.stdout.write(`issue95 mock provider on http://127.0.0.1:${PORT}/v1\n`);
});
