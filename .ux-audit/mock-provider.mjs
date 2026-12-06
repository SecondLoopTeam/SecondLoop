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
 * - Chat completions: any *fast* step (for example `xhs-note-writer`) gets the canned note
 *   JSON below. Agentic steps that expect tool calls are not simulated — they need a real
 *   model, so keep those out of mock runs.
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
    // UXSLOW holds the answer back so the run can be watched while a step is in flight.
    if (raw.includes('UXSLOW')) {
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
    const toolCall = hasTools ? agentToolCall(parsed, assistantToolRounds(parsed.messages)) : null;

    if (hasTools) {
      const finish = toolCall === null ? 'stop' : 'tool_calls';
      const message =
        toolCall === null
          ? { role: 'assistant', content: '封面与清单都已写好。' }
          : { role: 'assistant', content: '', tool_calls: [toolCall] };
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
        const delta =
          toolCall === null
            ? { role: 'assistant', content: message.content }
            : {
                role: 'assistant',
                tool_calls: [{ index: 0, ...toolCall }],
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
