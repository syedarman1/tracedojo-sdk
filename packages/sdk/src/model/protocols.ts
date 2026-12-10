// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman

import type { Json } from '../schema.js';
import type { HistoryCall, Turn } from './script.js';

export type Protocol = 'openai-chat' | 'openai-responses' | 'anthropic-messages';

export interface ModelRequest {
  model: string;
  stream: boolean;
  offeredTools: string[];
  history: HistoryCall[];
}

export interface ModelResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

/** The chat API a request path belongs to, with or without the /v1 prefix. */
export function protocolForPath(method: string, path: string): Protocol | undefined {
  if (method !== 'POST') return undefined;
  const route = path.split('?')[0]!.replace(/\/+$/, '').replace(/^\/v1(?=\/)/, '');
  if (route === '/chat/completions') return 'openai-chat';
  if (route === '/responses') return 'openai-responses';
  if (route === '/messages') return 'anthropic-messages';
  return undefined;
}

type Obj = Record<string, unknown>;
const isObj = (value: unknown): value is Obj =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const str = (value: unknown): string => (typeof value === 'string' ? value : '');

/** Flatten string, part arrays and part objects to plain text. */
function flatten(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content))
    return content
      .map((part) =>
        typeof part === 'string'
          ? part
          : isObj(part) && typeof part.text === 'string'
            ? part.text
            : '',
      )
      .filter((part) => part !== '')
      .join('\n');
  if (isObj(content) && typeof content.text === 'string') return content.text;
  return content === undefined || content === null ? '' : JSON.stringify(content);
}

function parseArgs(raw: unknown): Json {
  if (typeof raw !== 'string') return (raw ?? {}) as Json;
  try {
    return JSON.parse(raw) as Json;
  } catch {
    return raw;
  }
}

class History {
  readonly calls: HistoryCall[] = [];
  private readonly byId = new Map<string, HistoryCall>();
  call(id: unknown, name: string, args: Json) {
    const call: HistoryCall = { name, args };
    this.calls.push(call);
    if (typeof id === 'string') this.byId.set(id, call);
  }
  result(id: unknown, text: string, isError = false) {
    const call =
      (typeof id === 'string' && this.byId.get(id)) ||
      this.calls.find((c) => c.result === undefined);
    if (call) call.result = isError ? { text, isError: true } : { text };
  }
}

/** Read the offered tools and the tool-call history from a chat request body. */
export function readRequest(protocol: Protocol, body: unknown): ModelRequest {
  const request = isObj(body) ? body : {};
  const history = new History();
  let offeredTools: string[] = [];
  if (protocol === 'openai-chat') {
    offeredTools = asArray(request.tools)
      .map((tool) => (isObj(tool) && isObj(tool.function) ? str(tool.function.name) : ''))
      .filter(Boolean);
    for (const message of asArray(request.messages)) {
      if (!isObj(message)) continue;
      if (message.role === 'assistant')
        for (const call of asArray(message.tool_calls))
          if (isObj(call) && isObj(call.function))
            history.call(call.id, str(call.function.name), parseArgs(call.function.arguments));
      if (message.role === 'tool') history.result(message.tool_call_id, flatten(message.content));
    }
  } else if (protocol === 'openai-responses') {
    offeredTools = asArray(request.tools)
      .map((tool) => (isObj(tool) && tool.type === 'function' ? str(tool.name) : ''))
      .filter(Boolean);
    for (const item of asArray(request.input)) {
      if (!isObj(item)) continue;
      if (item.type === 'function_call')
        history.call(item.call_id, str(item.name), parseArgs(item.arguments));
      if (item.type === 'function_call_output') history.result(item.call_id, flatten(item.output));
    }
  } else {
    offeredTools = asArray(request.tools)
      .map((tool) => (isObj(tool) ? str(tool.name) : ''))
      .filter(Boolean);
    for (const message of asArray(request.messages)) {
      if (!isObj(message)) continue;
      for (const block of asArray(message.content)) {
        if (!isObj(block)) continue;
        if (message.role === 'assistant' && block.type === 'tool_use')
          history.call(block.id, str(block.name), (block.input ?? {}) as Json);
        if (message.role === 'user' && block.type === 'tool_result')
          history.result(block.tool_use_id, flatten(block.content), block.is_error === true);
      }
    }
  }
  return {
    model: str(request.model) || 'tracedojo-scripted',
    stream: request.stream === true,
    offeredTools,
    history: history.calls,
  };
}

const json = (body: unknown): ModelResponse => ({
  status: 200,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});
const sse = (events: Array<{ event?: string; data: unknown }>, done = false): ModelResponse => ({
  status: 200,
  headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' },
  body:
    events
      .map(
        ({ event, data }) => `${event ? `event: ${event}\n` : ''}data: ${JSON.stringify(data)}\n\n`,
      )
      .join('') + (done ? 'data: [DONE]\n\n' : ''),
});

function chat(turn: Turn, model: string, stream: boolean, id: string): ModelResponse {
  const created = Math.floor(Date.now() / 1000);
  const head = { id: `chatcmpl-${id}`, created, model };
  const finish = turn.kind === 'tool' ? 'tool_calls' : 'stop';
  const args = turn.kind === 'tool' ? JSON.stringify(turn.args) : '';
  if (!stream)
    return json({
      ...head,
      object: 'chat.completion',
      choices: [
        {
          index: 0,
          finish_reason: finish,
          logprobs: null,
          message:
            turn.kind === 'tool'
              ? {
                  role: 'assistant',
                  content: null,
                  refusal: null,
                  tool_calls: [
                    { id: `call_${id}`, type: 'function', function: { name: turn.name, arguments: args } },
                  ],
                }
              : { role: 'assistant', content: turn.text, refusal: null },
        },
      ],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    });
  const chunk = (delta: Obj, finish_reason: string | null = null) => ({
    data: {
      ...head,
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta, finish_reason, logprobs: null }],
    },
  });
  return sse(
    [
      chunk({ role: 'assistant', content: turn.kind === 'tool' ? null : '' }),
      ...(turn.kind === 'tool'
        ? [
            chunk({
              tool_calls: [
                { index: 0, id: `call_${id}`, type: 'function', function: { name: turn.name, arguments: '' } },
              ],
            }),
            chunk({ tool_calls: [{ index: 0, function: { arguments: args } }] }),
          ]
        : [chunk({ content: turn.text })]),
      chunk({}, finish),
    ],
    true,
  );
}

function responses(turn: Turn, model: string, stream: boolean, id: string): ModelResponse {
  const item =
    turn.kind === 'tool'
      ? {
          type: 'function_call',
          id: `fc_${id}`,
          call_id: `call_${id}`,
          name: turn.name,
          arguments: JSON.stringify(turn.args),
          status: 'completed',
        }
      : {
          type: 'message',
          id: `msg_${id}`,
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: turn.text, annotations: [] }],
        };
  const response = (status: string, output: unknown[]) => ({
    id: `resp_${id}`,
    object: 'response',
    created_at: Math.floor(Date.now() / 1000),
    status,
    model,
    output,
    error: null,
    incomplete_details: null,
    instructions: null,
    metadata: {},
    parallel_tool_calls: true,
    temperature: 1,
    top_p: 1,
    tool_choice: 'auto',
    tools: [],
    usage: {
      input_tokens: 0,
      output_tokens: 0,
      total_tokens: 0,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens_details: { reasoning_tokens: 0 },
    },
  });
  if (!stream)
    return json({
      ...response('completed', [item]),
      ...(turn.kind === 'text' ? { output_text: turn.text } : {}),
    });
  let sequence = 0;
  const event = (type: string, data: Obj) => ({
    event: type,
    data: { type, sequence_number: sequence++, ...data },
  });
  const at = { item_id: item.id, output_index: 0 };
  const body =
    turn.kind === 'tool'
      ? [
          event('response.output_item.added', {
            output_index: 0,
            item: { ...item, arguments: '', status: 'in_progress' },
          }),
          event('response.function_call_arguments.delta', { ...at, delta: item.arguments }),
          event('response.function_call_arguments.done', {
            ...at,
            name: turn.name,
            arguments: item.arguments,
          }),
        ]
      : [
          event('response.output_item.added', {
            output_index: 0,
            item: { ...item, content: [], status: 'in_progress' },
          }),
          event('response.content_part.added', {
            ...at,
            content_index: 0,
            part: { type: 'output_text', text: '', annotations: [] },
          }),
          event('response.output_text.delta', {
            ...at,
            content_index: 0,
            delta: turn.text,
            logprobs: [],
          }),
          event('response.output_text.done', {
            ...at,
            content_index: 0,
            text: turn.text,
            logprobs: [],
          }),
          event('response.content_part.done', {
            ...at,
            content_index: 0,
            part: { type: 'output_text', text: turn.text, annotations: [] },
          }),
        ];
  return sse([
    event('response.created', { response: response('in_progress', []) }),
    event('response.in_progress', { response: response('in_progress', []) }),
    ...body,
    event('response.output_item.done', { output_index: 0, item }),
    event('response.completed', { response: response('completed', [item]) }),
  ]);
}

function anthropic(turn: Turn, model: string, stream: boolean, id: string): ModelResponse {
  const block =
    turn.kind === 'tool'
      ? { type: 'tool_use', id: `toolu_${id}`, name: turn.name, input: turn.args }
      : { type: 'text', text: turn.text };
  const stop = turn.kind === 'tool' ? 'tool_use' : 'end_turn';
  const message = {
    id: `msg_${id}`,
    type: 'message',
    role: 'assistant',
    model,
    stop_sequence: null,
  };
  const usage = { input_tokens: 0, output_tokens: 0 };
  if (!stream) return json({ ...message, content: [block], stop_reason: stop, usage });
  const event = (type: string, data: Obj) => ({ event: type, data: { type, ...data } });
  return sse([
    event('message_start', { message: { ...message, content: [], stop_reason: null, usage } }),
    event('content_block_start', {
      index: 0,
      content_block: turn.kind === 'tool' ? { ...block, input: {} } : { type: 'text', text: '' },
    }),
    event('content_block_delta', {
      index: 0,
      delta:
        turn.kind === 'tool'
          ? { type: 'input_json_delta', partial_json: JSON.stringify(turn.args) }
          : { type: 'text_delta', text: turn.text },
    }),
    event('content_block_stop', { index: 0 }),
    event('message_delta', {
      delta: { stop_reason: stop, stop_sequence: null },
      usage: { output_tokens: 0 },
    }),
    event('message_stop', {}),
  ]);
}

/** Render a turn as the provider's JSON response, or its full event stream. */
export function writeResponse(
  protocol: Protocol,
  turn: Turn,
  options: { model: string; stream: boolean; id: string },
): ModelResponse {
  const render =
    protocol === 'openai-chat' ? chat : protocol === 'openai-responses' ? responses : anthropic;
  return render(turn, options.model, options.stream, options.id);
}

/** An error body in the provider's own shape. */
export function errorResponse(protocol: Protocol | undefined, status: number, message: string): ModelResponse {
  const body =
    protocol === 'anthropic-messages'
      ? { type: 'error', error: { type: status === 404 ? 'not_found_error' : 'invalid_request_error', message } }
      : { error: { message, type: 'invalid_request_error', param: null, code: null } };
  return { status, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
}
