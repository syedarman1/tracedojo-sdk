// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman

import { boundedJson, type Json } from './schema.js';
import { importLangSmithTrace } from './langsmith.js';
import {
  asInputs,
  finishDraft,
  MAX_TRACE_SPANS,
  parseMaybeJson,
  type ObservedCall,
  type TraceDraft,
  type TraceProvider,
} from './trace-draft.js';

export type { ObservedCall, TraceDraft, TraceProvider } from './trace-draft.js';
export { inferToolSignatures } from './langsmith.js';

export type TraceFormat = TraceProvider | 'auto';
export const traceFormats: readonly TraceFormat[] = [
  'auto',
  'langsmith',
  'otel',
  'json',
];

type Obj = Record<string, unknown>;
const isObj = (value: unknown): value is Obj =>
  !!value && typeof value === 'object' && !Array.isArray(value);

/** Imports one trace in any supported format into a redacted review draft. */
export function importTrace(
  input: unknown,
  format: TraceFormat = 'auto',
): TraceDraft {
  boundedJson(input);
  const chosen = format === 'auto' ? detectTraceFormat(input) : format;
  if (chosen === 'langsmith') return importLangSmithTrace(input);
  if (chosen === 'otel') return importOtelTrace(input);
  if (chosen === 'json') return importJsonTrace(input);
  throw new Error('Choose --format langsmith, otel, or json.');
}

/** Picks a format from the export's shape; ambiguous input is refused. */
export function detectTraceFormat(input: unknown): TraceProvider {
  const first = Array.isArray(input) ? input[0] : input;
  if (isObj(first)) {
    if ('resourceSpans' in first || 'batches' in first) return 'otel';
    if ('run_type' in first) return 'langsmith';
    if (Array.isArray(first.runs)) return 'langsmith';
    if (
      Array.isArray(first.calls) ||
      Array.isArray(first.messages) ||
      'role' in first ||
      'type' in first ||
      (Array.isArray(input) && 'name' in first)
    )
      return 'json';
  }
  throw new Error(
    'Could not tell the trace format. Pass --format langsmith, otel, or json.',
  );
}

// ---------------------------------------------------------------------------
// OpenTelemetry (OTLP JSON)

interface OtelSpan {
  traceId: string;
  spanId: string;
  parentSpanId: string;
  name: string;
  start?: bigint;
  attributes: Record<string, Json>;
  status?: { code?: unknown; message?: unknown };
}

/** OTLP AnyValue to plain JSON. int64 values arrive as strings in OTLP JSON. */
function otelValue(value: unknown): Json {
  if (!isObj(value)) return null;
  if ('stringValue' in value) return String(value.stringValue);
  if ('boolValue' in value) return Boolean(value.boolValue);
  if ('intValue' in value) {
    const n = Number(value.intValue);
    return Number.isSafeInteger(n) ? n : String(value.intValue);
  }
  if ('doubleValue' in value) return Number(value.doubleValue);
  if ('bytesValue' in value) return String(value.bytesValue);
  if (isObj(value.arrayValue))
    return ((value.arrayValue.values as unknown[]) ?? []).map(otelValue);
  if (isObj(value.kvlistValue))
    return otelAttributes(value.kvlistValue.values);
  return null;
}

function otelAttributes(list: unknown): Record<string, Json> {
  const out: Record<string, Json> = {};
  if (!Array.isArray(list)) return out;
  for (const item of list)
    if (isObj(item) && typeof item.key === 'string')
      out[item.key] = otelValue(item.value);
  return out;
}

const idText = (value: unknown, max = 100) =>
  typeof value === 'string' && value.length <= max ? value : '';

function collectOtelSpans(input: unknown): OtelSpan[] {
  const documents = Array.isArray(input) ? input : [input];
  const spans: OtelSpan[] = [];
  for (const doc of documents) {
    if (!isObj(doc))
      throw new Error('Choose an OTLP JSON export (resourceSpans).');
    const resources = doc.resourceSpans ?? doc.batches;
    if (!Array.isArray(resources))
      throw new Error('Choose an OTLP JSON export (resourceSpans).');
    for (const resource of resources) {
      if (!isObj(resource)) continue;
      const scopes =
        resource.scopeSpans ?? resource.instrumentationLibrarySpans;
      if (!Array.isArray(scopes)) continue;
      for (const scope of scopes) {
        if (!isObj(scope) || !Array.isArray(scope.spans)) continue;
        for (const raw of scope.spans) {
          if (spans.length >= MAX_TRACE_SPANS)
            throw new Error(
              `Import at most ${MAX_TRACE_SPANS} spans from one trace.`,
            );
          if (!isObj(raw)) throw new Error('The export contains a bad span.');
          const span: OtelSpan = {
            traceId: idText(raw.traceId),
            spanId: idText(raw.spanId),
            parentSpanId: idText(raw.parentSpanId),
            name: idText(raw.name, 200),
            attributes: otelAttributes(raw.attributes),
            ...(isObj(raw.status) ? { status: raw.status } : {}),
          };
          const start = raw.startTimeUnixNano;
          if (
            (typeof start === 'string' && /^\d{1,20}$/.test(start)) ||
            (typeof start === 'number' && Number.isSafeInteger(start))
          )
            span.start = BigInt(start);
          if (!span.traceId || !span.spanId || !span.name)
            throw new Error(
              'Every span needs a traceId, spanId, and name of at most 100 characters.',
            );
          spans.push(span);
        }
      }
    }
  }
  if (!spans.length) throw new Error('The export contains no spans.');
  return spans;
}

const str = (value: Json | undefined) =>
  typeof value === 'string' ? value : undefined;

/** GenAI semantic conventions first, then OpenInference. */
function isToolSpan(span: OtelSpan) {
  const a = span.attributes;
  return (
    a['gen_ai.operation.name'] === 'execute_tool' ||
    String(a['openinference.span.kind'] ?? '').toUpperCase() === 'TOOL'
  );
}

function toolName(span: OtelSpan) {
  const a = span.attributes;
  const name =
    str(a['gen_ai.tool.name']) ??
    str(a['tool.name']) ??
    span.name.replace(/^execute_tool\s+/, '');
  return name.slice(0, 200);
}

function isError(span: OtelSpan) {
  const code = span.status?.code;
  return code === 2 || code === 'STATUS_CODE_ERROR' || code === 'ERROR';
}

/** The user's request, from the root span or the first recorded user message. */
function otelTask(root: OtelSpan, spans: OtelSpan[]) {
  const a = root.attributes;
  const direct = str(a['tracedojo.task']);
  if (direct) return direct;
  const input = str(a['input.value']);
  if (input) {
    const parsed = parseMaybeJson(input);
    if (typeof parsed === 'string') return parsed;
    if (isObj(parsed)) {
      const found = [parsed.task, parsed.input, parsed.question].find(
        (v) => typeof v === 'string',
      );
      if (typeof found === 'string') return found;
    }
  }
  for (const span of [root, ...spans]) {
    const messages = span.attributes['gen_ai.input.messages'];
    const list =
      typeof messages === 'string' ? parseMaybeJson(messages) : messages;
    if (!Array.isArray(list)) continue;
    const user = list.find((m) => isObj(m) && m.role === 'user');
    const text = isObj(user) ? messageText(user) : '';
    if (text) return text;
  }
  return '';
}

/** Accepts an OTLP JSON export (or JSON Lines of them) holding one trace. */
export function importOtelTrace(input: unknown): TraceDraft {
  boundedJson(input);
  const spans = collectOtelSpans(input);
  const ids = new Set(spans.map((s) => s.spanId));
  if (ids.size !== spans.length)
    throw new Error(
      'The export contains duplicate spans. Export one complete trace.',
    );
  if (new Set(spans.map((s) => s.traceId)).size !== 1)
    throw new Error('The export mixes different traces.');
  const roots = spans.filter((s) => !s.parentSpanId);
  if (roots.length !== 1)
    throw new Error(
      roots.length
        ? 'Export one complete trace with exactly one root span.'
        : 'The trace is incomplete: its root span is missing.',
    );
  const root = roots[0]!;
  const byId = new Map(spans.map((s) => [s.spanId, s]));
  for (const span of spans) {
    const visited = new Set<string>();
    let current = span;
    while (current.parentSpanId) {
      if (visited.has(current.spanId))
        throw new Error('The trace contains a parent cycle.');
      visited.add(current.spanId);
      const parent = byId.get(current.parentSpanId);
      if (!parent)
        throw new Error('The trace is incomplete: a parent span is missing.');
      current = parent;
    }
  }
  const tools = spans.filter(isToolSpan);
  // With missing timestamps, retain export order.
  if (tools.every((s) => s.start !== undefined))
    tools.sort((x, y) => (x.start! < y.start! ? -1 : x.start! > y.start! ? 1 : 0));
  const calls: ObservedCall[] = tools.map((span) => {
    const a = span.attributes;
    const args = a['gen_ai.tool.call.arguments'] ?? a['input.value'];
    const result = a['gen_ai.tool.call.result'] ?? a['output.value'];
    const failed = isError(span);
    return {
      id: span.spanId,
      name: toolName(span),
      inputs: asInputs(args),
      ...(result !== undefined
        ? { outputs: typeof result === 'string' ? parseMaybeJson(result) : result }
        : {}),
      ...(failed
        ? {
            error:
              (typeof span.status?.message === 'string' &&
                span.status.message) ||
              str(a['error.type']) ||
              'Tool span recorded an error.',
          }
        : {}),
    };
  });
  return finishDraft(
    {
      provider: 'otel',
      traceId: root.traceId,
      rootRunId: root.spanId,
      name: root.name,
    },
    otelTask(root, spans),
    calls,
  );
}

// ---------------------------------------------------------------------------
// Raw JSON: a list of calls, or a chat transcript (OpenAI or Anthropic shapes)

/** Text of a message: a string, or the text parts of a content/parts array. */
function messageText(message: Obj): string {
  const content = message.content ?? message.parts;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) =>
      typeof part === 'string'
        ? part
        : isObj(part) &&
            ['text', 'input_text', 'output_text'].includes(String(part.type))
          ? String(part.text ?? part.content ?? '')
          : '',
    )
    .join('')
    .trim();
}

/** A tool result's content: parsed JSON when it is JSON, else its text. */
function resultContent(content: unknown): Json {
  if (typeof content === 'string') return parseMaybeJson(content);
  if (Array.isArray(content)) {
    const text = messageText({ content });
    if (text) return parseMaybeJson(text);
  }
  return (content ?? null) as Json;
}

function callFromRecord(record: unknown, index: number): ObservedCall {
  if (!isObj(record) || typeof record.name !== 'string' || !record.name)
    throw new Error(`Call ${index + 1} needs a tool name.`);
  const output = record.output ?? record.result ?? record.outputs;
  const error =
    typeof record.error === 'string'
      ? record.error
      : isObj(record.error) && typeof record.error.message === 'string'
        ? record.error.message
        : undefined;
  return {
    id: typeof record.id === 'string' ? record.id.slice(0, 100) : `call_${index + 1}`,
    name: record.name.slice(0, 200),
    inputs: asInputs(record.arguments ?? record.input ?? record.inputs ?? record.args),
    ...(output !== undefined
      ? { outputs: typeof output === 'string' ? parseMaybeJson(output) : (output as Json) }
      : {}),
    ...(error ? { error } : {}),
  };
}

/** Pairs tool calls with their results across OpenAI, Responses and Anthropic shapes. */
function callsFromMessages(messages: unknown[]): ObservedCall[] {
  const calls: ObservedCall[] = [];
  const byId = new Map<string, ObservedCall>();
  const add = (id: unknown, name: unknown, args: unknown) => {
    if (typeof name !== 'string' || !name) return;
    const call: ObservedCall = {
      id:
        typeof id === 'string' && id
          ? id.slice(0, 100)
          : `call_${calls.length + 1}`,
      name: name.slice(0, 200),
      inputs: asInputs(args),
    };
    calls.push(call);
    byId.set(call.id, call);
  };
  const result = (id: unknown, content: unknown, failed: boolean) => {
    const call = typeof id === 'string' ? byId.get(id) : undefined;
    if (!call) return;
    const value = resultContent(content);
    if (failed)
      call.error = typeof value === 'string' ? value : JSON.stringify(value);
    else call.outputs = value;
  };
  for (const message of messages) {
    if (!isObj(message)) continue;
    // OpenAI Chat Completions
    if (Array.isArray(message.tool_calls))
      for (const tc of message.tool_calls)
        if (isObj(tc) && isObj(tc.function))
          add(tc.id, tc.function.name, tc.function.arguments);
    if (message.role === 'tool')
      result(message.tool_call_id, message.content, false);
    // OpenAI Responses API items
    if (message.type === 'function_call')
      add(message.call_id, message.name, message.arguments);
    if (message.type === 'function_call_output')
      result(message.call_id, message.output, false);
    // Anthropic Messages
    if (Array.isArray(message.content))
      for (const block of message.content) {
        if (!isObj(block)) continue;
        if (block.type === 'tool_use') add(block.id, block.name, block.input);
        if (block.type === 'tool_result')
          result(block.tool_use_id, block.content, block.is_error === true);
      }
  }
  return calls;
}

/** Accepts `{ task, calls }`, a bare array of calls, or `{ messages }` transcripts. */
export function importJsonTrace(input: unknown): TraceDraft {
  boundedJson(input);
  let task = '';
  let calls: ObservedCall[];
  const root: Obj = isObj(input) ? input : {};
  if (typeof root.task === 'string') task = root.task;
  if (Array.isArray(root.messages) || (Array.isArray(input) && input.some((m) => isObj(m) && ('role' in m || 'type' in m)))) {
    const messages = (Array.isArray(input) ? input : root.messages) as unknown[];
    if (messages.length > MAX_TRACE_SPANS * 2)
      throw new Error(`Import at most ${MAX_TRACE_SPANS * 2} messages.`);
    calls = callsFromMessages(messages);
    if (!task) {
      const user = messages.find(
        (m) => isObj(m) && m.role === 'user' && messageText(m),
      );
      if (isObj(user)) task = messageText(user);
    }
  } else {
    const list = Array.isArray(input) ? input : root.calls;
    if (!Array.isArray(list))
      throw new Error(
        'Choose a JSON trace with a calls array or a messages transcript.',
      );
    calls = list.map(callFromRecord);
  }
  if (calls.length > MAX_TRACE_SPANS)
    throw new Error(`Import at most ${MAX_TRACE_SPANS} tool calls from one trace.`);
  if (new Set(calls.map((c) => c.id)).size !== calls.length)
    throw new Error('The trace contains duplicate call ids.');
  const name =
    typeof root.name === 'string' && root.name
      ? root.name.slice(0, 200)
      : 'Imported JSON trace';
  const traceId =
    typeof root.id === 'string' && root.id ? root.id.slice(0, 100) : 'json-trace';
  return finishDraft(
    { provider: 'json', traceId, rootRunId: traceId, name },
    task,
    calls,
  );
}
