// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  detectTraceFormat,
  importJsonTrace,
  importOtelTrace,
  importTrace,
} from '../packages/sdk/src/traces.js';

const TRACE = '5b8efff798038103d269b633813fc60c';
const s = (value: string) => ({ stringValue: value });
const span = (
  spanId: string,
  name: string,
  attributes: Record<string, unknown>,
  extra: Record<string, unknown> = {},
) => ({
  traceId: TRACE,
  spanId,
  name,
  attributes: Object.entries(attributes).map(([key, value]) => ({
    key,
    value,
  })),
  ...extra,
});
const root = span(
  'r000000000000001',
  'invoke_agent booking',
  { 'tracedojo.task': s('Book a table for two at 7pm') },
  { startTimeUnixNano: '1000' },
);
// GenAI semantic conventions, recorded second but started first.
const reserve = span(
  't000000000000002',
  'execute_tool reserve_slot',
  {
    'gen_ai.operation.name': s('execute_tool'),
    'gen_ai.tool.name': s('reserve_slot'),
    'gen_ai.tool.call.arguments': s('{"time":"19:00","party":2}'),
    'gen_ai.tool.call.result': s('{"id":"r_1","email":"guest@company.com"}'),
  },
  { parentSpanId: root.spanId, startTimeUnixNano: '3000' },
);
// OpenInference conventions.
const find = span(
  't000000000000001',
  'find',
  {
    'openinference.span.kind': s('TOOL'),
    'tool.name': s('find_slots'),
    'input.value': s('{"date":"2026-12-10"}'),
    'output.value': s('["19:00"]'),
  },
  { parentSpanId: root.spanId, startTimeUnixNano: '2000' },
);
const llm = span(
  'l000000000000001',
  'chat',
  { 'gen_ai.operation.name': s('chat') },
  { parentSpanId: root.spanId, startTimeUnixNano: '1500' },
);
const otlp = (...spans: unknown[]) => ({
  resourceSpans: [{ scopeSpans: [{ scope: { name: 'agent' }, spans }] }],
});

test('OpenTelemetry GenAI and OpenInference tool spans become ordered, redacted calls', () => {
  const draft = importOtelTrace(otlp(root, reserve, llm, find));
  assert.equal(draft.source.provider, 'otel');
  assert.equal(draft.source.traceId, TRACE);
  assert.equal(draft.taskCandidate, 'Book a table for two at 7pm');
  assert.deepEqual(
    draft.observedCalls.map((c) => [c.name, c.inputs]),
    [
      ['find_slots', { date: '2026-12-10' }],
      ['reserve_slot', { time: '19:00', party: 2 }],
    ],
  );
  assert.deepEqual(draft.observedCalls[1]!.outputs, {
    id: 'r_1',
    email: 'redacted@private.invalid',
  });
  assert.equal(detectTraceFormat(otlp(root)), 'otel');
});

test('OpenTelemetry error status, JSON Lines documents and typed attributes are kept', () => {
  const failed = span(
    't000000000000003',
    'execute_tool charge',
    {
      'gen_ai.operation.name': s('execute_tool'),
      'gen_ai.tool.name': s('charge'),
      'gen_ai.tool.call.arguments': {
        kvlistValue: {
          values: [
            { key: 'amount', value: { intValue: '1200' } },
            { key: 'live', value: { boolValue: false } },
          ],
        },
      },
    },
    {
      parentSpanId: root.spanId,
      status: { code: 2, message: 'card_declined' },
    },
  );
  // One document per line, as the collector's file exporter writes them.
  const draft = importTrace([otlp(root), otlp(failed)]);
  assert.deepEqual(draft.observedCalls[0], {
    id: 't000000000000003',
    name: 'charge',
    inputs: { amount: 1200, live: false },
    error: 'card_declined',
  });
});

test('OpenTelemetry imports reject mixed, incomplete, duplicate and tool-less traces', () => {
  const other = { ...find, traceId: 'ffffffffffffffffffffffffffffffff' };
  const orphan = { ...find, parentSpanId: 'missing000000000' };
  for (const input of [
    otlp(root, other),
    otlp(root, orphan),
    otlp(root, find, find),
    otlp(root, llm),
    otlp(),
    { resourceSpans: 'nope' },
  ])
    assert.throws(() => importOtelTrace(input));
});

test('raw JSON call lists accept common field names and parse string arguments', () => {
  const draft = importJsonTrace({
    task: 'Update a contact',
    calls: [
      { name: 'lookup', arguments: '{"id":1}', result: '{"found":true}' },
      { id: 'x', name: 'upsert', input: { id: 1 }, output: 'ok' },
      { name: 'notify', args: 'hello', error: { message: 'rate limited' } },
    ],
  });
  assert.equal(draft.source.provider, 'json');
  assert.equal(draft.taskCandidate, 'Update a contact');
  assert.deepEqual(draft.observedCalls, [
    { id: 'call_1', name: 'lookup', inputs: { id: 1 }, outputs: { found: true } },
    { id: 'x', name: 'upsert', inputs: { id: 1 }, outputs: 'ok' },
    { id: 'call_3', name: 'notify', inputs: { value: 'hello' }, error: 'rate limited' },
  ]);
  assert.deepEqual(importTrace([{ name: 'lookup' }]).observedCalls[0]!.inputs, {});
  assert.throws(() => importJsonTrace({ calls: [{ arguments: {} }] }));
  assert.throws(() => importJsonTrace({ calls: [] }));
  assert.throws(() => importJsonTrace({ calls: [{ id: 'a', name: 'x' }, { id: 'a', name: 'y' }] }));
});

test('OpenAI and Anthropic transcripts pair tool calls with their results', () => {
  const openai = importTrace([
    { role: 'user', content: 'Weather in Paris?' },
    {
      role: 'assistant',
      tool_calls: [
        { id: 'c1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Paris"}' } },
      ],
    },
    { role: 'tool', tool_call_id: 'c1', content: '{"sky":"clear"}' },
  ]);
  assert.equal(openai.taskCandidate, 'Weather in Paris?');
  assert.deepEqual(openai.observedCalls, [
    { id: 'c1', name: 'get_weather', inputs: { city: 'Paris' }, outputs: { sky: 'clear' } },
  ]);
  const responses = importTrace({
    messages: [
      { type: 'function_call', call_id: 'f1', name: 'lookup', arguments: '{}' },
      { type: 'function_call_output', call_id: 'f1', output: 'none' },
    ],
  });
  assert.deepEqual(responses.observedCalls[0]!.outputs, 'none');
  const anthropic = importTrace({
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Refund order 42' }] },
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'u1', name: 'get_order', input: { id: 42 } },
          { type: 'tool_use', id: 'u2', name: 'refund', input: { id: 42 } },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'u1', content: '{"total":10}' },
          { type: 'tool_result', tool_use_id: 'u2', content: [{ type: 'text', text: 'card declined' }], is_error: true },
        ],
      },
    ],
  });
  assert.equal(anthropic.taskCandidate, 'Refund order 42');
  assert.deepEqual(anthropic.observedCalls, [
    { id: 'u1', name: 'get_order', inputs: { id: 42 }, outputs: { total: 10 } },
    { id: 'u2', name: 'refund', inputs: { id: 42 }, error: 'card declined' },
  ]);
});

test('format detection keeps LangSmith exports on the LangSmith importer', () => {
  const run = { id: 'root', name: 'x', run_type: 'chain', inputs: {} };
  assert.equal(detectTraceFormat(run), 'langsmith');
  assert.equal(detectTraceFormat({ runs: [run] }), 'langsmith');
  assert.equal(detectTraceFormat({ calls: [] }), 'json');
  assert.throws(() => detectTraceFormat({ hello: 'world' }));
  assert.throws(() => detectTraceFormat(42));
});

test('CLI import and replay work for every format and keep evidence safe', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dojo-replay-'));
  const cli = resolve('packages/sdk/dist/cli.js');
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [cli, ...args], { cwd: dir, encoding: 'utf8' });
  try {
    await writeFile(join(dir, 'otel.json'), JSON.stringify(otlp(root, reserve, find)));
    await writeFile(
      join(dir, 'otel.jsonl'),
      [otlp(root), otlp(reserve), otlp(find)].map((d) => JSON.stringify(d)).join('\n'),
    );
    await writeFile(
      join(dir, 'calls.json'),
      JSON.stringify({ task: 'Look up', calls: [{ name: 'lookup', arguments: { id: 1 }, result: 'ok' }] }),
    );
    await writeFile(
      join(dir, 'blocked.json'),
      JSON.stringify({ calls: [{ name: 'refund', arguments: {}, error: 'declined' }] }),
    );

    const replayed = run('replay', 'otel.json', '--out', 'report.json', '--summary', 'summary.md');
    assert.equal(replayed.status, 0, replayed.stdout + replayed.stderr);
    assert.match(replayed.stdout, /2 recorded calls to 2 tools from the OpenTelemetry trace/);
    const report = JSON.parse(await readFile(join(dir, 'report.json'), 'utf8'));
    assert.equal(report.baseline.status, 'passed');
    assert.equal(report.runs[0].status, 'passed');
    assert.equal(report.runs[0].fault.triggered, true);
    assert.ok((await stat(join(dir, 'summary.md'))).size > 0);
    // The temporary scaffold is removed; only the report remains.
    assert.deepEqual(
      (await readdir(dir)).sort(),
      ['blocked.json', 'calls.json', 'otel.json', 'otel.jsonl', 'report.json', 'summary.md'],
    );
    // Reports are evidence and never overwritten.
    assert.equal(run('replay', 'otel.json', '--out', 'report.json').status, 2);

    assert.equal(run('replay', 'otel.jsonl', '--out', 'jsonl.json').status, 0);

    // A kept scaffold reruns with plain `tracedojo test` and the same result.
    assert.equal(run('replay', 'calls.json', '--dojo', 'kept', '--out', 'calls-report.json').status, 0);
    const rerun = run('test', '--config', 'kept/workflow.json', '--adapter', 'kept/adapter.mjs', '--out', 'rerun.json');
    assert.equal(rerun.status, 0, rerun.stdout + rerun.stderr);

    // A recorded error blocks playback instead of inventing a passing result.
    const blocked = run('replay', 'blocked.json', '--out', 'blocked-report.json');
    assert.equal(blocked.status, 3, blocked.stdout);
    assert.match(blocked.stdout, /--dojo DIR/);

    // import keeps the original demonstration: its injected timeout fails.
    assert.equal(run('import', 'otel.json', '--out', 'imported').status, 0);
    assert.equal(
      run('test', '--config', 'imported/workflow.json', '--adapter', 'imported/adapter.mjs', '--out', 'imported.json').status,
      1,
    );
    assert.equal(run('import', 'calls.json', '--draft-only', '--out', 'draft.json').status, 0);
    const draft = JSON.parse(await readFile(join(dir, 'draft.json'), 'utf8'));
    assert.equal(draft.source.provider, 'json');

    assert.equal(run('import', 'calls.json', '--format', 'otel', '--out', 'x').status, 2);
    assert.equal(run('import', 'calls.json', '--format', 'xml', '--out', 'x').status, 2);
    assert.equal(run('import-langsmith', 'calls.json', '--format', 'json', '--out', 'x').status, 2);
    assert.equal(run('replay', 'calls.json', '--adapter', 'a.mjs').status, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
