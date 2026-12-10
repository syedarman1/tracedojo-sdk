import Anthropic from '@anthropic-ai/sdk';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import test from 'node:test';
import OpenAI from 'openai';
import {
  protocolForPath,
  readRequest,
  writeResponse,
} from '../packages/sdk/src/model/protocols.js';
import { decideTurn, parseModelScript } from '../packages/sdk/src/model/script.js';

const script = parseModelScript({
  schemaVersion: 'model-script/1',
  steps: [{ id: 'book', tool: 'reserve_slot', args: { slot: 'slot_42', n: 2 } }],
  reply: { completed: 'Booked ${steps.book.result.data.id}.', blocked: 'Blocked: ${error}' },
});
const toolResult = JSON.stringify({ ok: true, data: { id: 'booking_1' } });

async function serve(): Promise<{ url: string; server: Server }> {
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const protocol = protocolForPath(req.method ?? 'GET', req.url ?? '/');
      if (!protocol) {
        res.writeHead(404).end();
        return;
      }
      const request = readRequest(protocol, JSON.parse(body));
      const turn = decideTurn(script, request.offeredTools, request.history);
      const out = writeResponse(protocol, turn, {
        model: request.model,
        stream: request.stream,
        id: 'id1',
      });
      res.writeHead(out.status, out.headers).end(out.body);
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no address');
  return { url: `http://127.0.0.1:${address.port}`, server };
}

test('protocolForPath recognises the three APIs with or without /v1 and a query', () => {
  assert.equal(protocolForPath('POST', '/v1/chat/completions'), 'openai-chat');
  assert.equal(protocolForPath('POST', '/chat/completions?x=1'), 'openai-chat');
  assert.equal(protocolForPath('POST', '/v1/responses'), 'openai-responses');
  assert.equal(protocolForPath('POST', '/v1/messages?beta=true'), 'anthropic-messages');
  assert.equal(protocolForPath('GET', '/v1/messages'), undefined);
  assert.equal(protocolForPath('POST', '/v1/embeddings'), undefined);
});

test('reads an OpenAI chat history with a call and its result', () => {
  const read = readRequest('openai-chat', {
    model: 'gpt-x',
    tools: [{ type: 'function', function: { name: 'reserve_slot', parameters: {} } }],
    messages: [
      { role: 'user', content: 'book' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'c1', type: 'function', function: { name: 'reserve_slot', arguments: '{"a":1}' } },
        ],
      },
      { role: 'tool', tool_call_id: 'c1', content: [{ type: 'text', text: 'TIMEOUT: x' }] },
    ],
  });
  assert.deepEqual(read, {
    model: 'gpt-x',
    stream: false,
    offeredTools: ['reserve_slot'],
    history: [{ name: 'reserve_slot', args: { a: 1 }, result: { text: 'TIMEOUT: x' } }],
  });
});

test('reads an OpenAI responses history with a call and its result', () => {
  const read = readRequest('openai-responses', {
    model: 'gpt-x',
    stream: true,
    tools: [{ type: 'function', name: 'reserve_slot', parameters: {} }],
    input: [
      { role: 'user', content: 'book' },
      { type: 'function_call', call_id: 'c1', name: 'reserve_slot', arguments: '{}' },
      { type: 'function_call_output', call_id: 'c1', output: 'ok' },
    ],
  });
  assert.deepEqual(read.history, [
    { name: 'reserve_slot', args: {}, result: { text: 'ok' } },
  ]);
  assert.equal(read.stream, true);
});

test('reads an Anthropic history and flattens array tool-result content with is_error', () => {
  const read = readRequest('anthropic-messages', {
    model: 'claude-x',
    max_tokens: 100,
    tools: [{ name: 'reserve_slot', input_schema: {} }],
    messages: [
      { role: 'user', content: 'book' },
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 't1', name: 'reserve_slot', input: { a: 1 } }],
      },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 't1',
            is_error: true,
            content: [
              { type: 'text', text: 'part one' },
              { type: 'text', text: 'part two' },
            ],
          },
        ],
      },
    ],
  });
  assert.deepEqual(read.history, [
    {
      name: 'reserve_slot',
      args: { a: 1 },
      result: { text: 'part one\npart two', isError: true },
    },
  ]);
});

for (const stream of [false, true]) {
  test(`round-trips through the real OpenAI chat client (stream: ${stream})`, async () => {
    const { url, server } = await serve();
    try {
      const client = new OpenAI({ apiKey: 'x', baseURL: `${url}/v1`, maxRetries: 0 });
      const tools = [
        {
          type: 'function' as const,
          function: { name: 'reserve_slot', parameters: { type: 'object', properties: {} } },
        },
      ];
      const messages: OpenAI.ChatCompletionMessageParam[] = [{ role: 'user', content: 'book' }];
      const first = stream
        ? await client.chat.completions.stream({ model: 'm', messages, tools }).finalChatCompletion()
        : await client.chat.completions.create({ model: 'm', messages, tools });
      const call = first.choices[0]!.message.tool_calls![0]!;
      assert.equal(first.choices[0]!.finish_reason, 'tool_calls');
      assert.equal(call.type, 'function');
      if (call.type !== 'function') return;
      assert.equal(call.function.name, 'reserve_slot');
      assert.deepEqual(JSON.parse(call.function.arguments), { slot: 'slot_42', n: 2 });
      messages.push(first.choices[0]!.message, {
        role: 'tool',
        tool_call_id: call.id,
        content: toolResult,
      });
      const second = stream
        ? await client.chat.completions.stream({ model: 'm', messages, tools }).finalChatCompletion()
        : await client.chat.completions.create({ model: 'm', messages, tools });
      assert.equal(second.choices[0]!.message.content, 'Booked booking_1.');
      assert.equal(second.choices[0]!.finish_reason, 'stop');
    } finally {
      server.close();
    }
  });

  test(`round-trips through the real OpenAI responses client (stream: ${stream})`, async () => {
    const { url, server } = await serve();
    try {
      const client = new OpenAI({ apiKey: 'x', baseURL: `${url}/v1`, maxRetries: 0 });
      const tools = [
        {
          type: 'function' as const,
          name: 'reserve_slot',
          parameters: { type: 'object', properties: {} },
          strict: false,
        },
      ];
      const input: OpenAI.Responses.ResponseInput = [{ role: 'user', content: 'book' }];
      const first = stream
        ? await client.responses.stream({ model: 'm', input, tools }).finalResponse()
        : await client.responses.create({ model: 'm', input, tools });
      const call = first.output.find((item) => item.type === 'function_call');
      assert.ok(call && call.type === 'function_call');
      assert.equal(call.name, 'reserve_slot');
      assert.deepEqual(JSON.parse(call.arguments), { slot: 'slot_42', n: 2 });
      input.push(call, { type: 'function_call_output', call_id: call.call_id, output: toolResult });
      const second = stream
        ? await client.responses.stream({ model: 'm', input, tools }).finalResponse()
        : await client.responses.create({ model: 'm', input, tools });
      assert.equal(second.output_text, 'Booked booking_1.');
    } finally {
      server.close();
    }
  });

  test(`round-trips through the real Anthropic client (stream: ${stream})`, async () => {
    const { url, server } = await serve();
    try {
      const client = new Anthropic({ apiKey: 'x', baseURL: url, maxRetries: 0 });
      const tools = [{ name: 'reserve_slot', input_schema: { type: 'object' as const, properties: {} } }];
      const messages: Anthropic.MessageParam[] = [{ role: 'user', content: 'book' }];
      const params = { model: 'claude-x', max_tokens: 100, tools };
      const first = stream
        ? await client.messages.stream({ ...params, messages }).finalMessage()
        : await client.messages.create({ ...params, messages });
      assert.equal(first.stop_reason, 'tool_use');
      const use = first.content.find((block) => block.type === 'tool_use');
      assert.ok(use && use.type === 'tool_use');
      assert.equal(use.name, 'reserve_slot');
      assert.deepEqual(use.input, { slot: 'slot_42', n: 2 });
      messages.push(
        { role: 'assistant', content: first.content },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: use.id, content: toolResult }] },
      );
      const second = stream
        ? await client.messages.stream({ ...params, messages }).finalMessage()
        : await client.messages.create({ ...params, messages });
      assert.equal(second.stop_reason, 'end_turn');
      const text = second.content.find((block) => block.type === 'text');
      assert.ok(text && text.type === 'text');
      assert.equal(text.text, 'Booked booking_1.');
    } finally {
      server.close();
    }
  });
}
