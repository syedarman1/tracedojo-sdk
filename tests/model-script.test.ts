import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyResult,
  decideTurn,
  parseModelScript,
  scriptSha256,
  type HistoryCall,
} from '../packages/sdk/src/model/script.js';

const base = {
  schemaVersion: 'model-script/1',
  steps: [
    { id: 'find', tool: 'search_flights', args: { from: 'ZRH' } },
    {
      id: 'cancel',
      tool: 'cancel_ticket',
      args: { ticket_no: '${steps.find.result.data.id}' },
    },
  ],
  reply: {
    completed: 'Done. Cancelled ${steps.cancel.result.data.status}.',
    blocked: 'I could not finish: ${error}.',
  },
};
const tools = ['search_flights', 'cancel_ticket'];
const ok = (data: unknown) => ({ text: JSON.stringify({ ok: true, data }) });
const err = (code: string, retryable: boolean) => ({
  text: JSON.stringify({ ok: false, error: { code, message: 'x', retryable } }),
});

test('parses a valid script and defaults retries to 1', () => {
  const script = parseModelScript(base);
  assert.equal(script.retries, 1);
  assert.match(scriptSha256(script), /^[0-9a-f]{64}$/);
});

test('rejects a reference to a later or unknown step', () => {
  for (const ref of ['${steps.cancel.result}', '${steps.nope.result}'])
    assert.throws(
      () =>
        parseModelScript({
          ...base,
          steps: [{ id: 'find', tool: 'search_flights', args: { a: ref } }, base.steps[1]],
        }),
      /cancel|nope/,
    );
});

test('calls the first step when history is empty', () => {
  assert.deepEqual(decideTurn(parseModelScript(base), tools, []), {
    kind: 'tool',
    name: 'search_flights',
    args: { from: 'ZRH' },
  });
});

test('substitutes step results into later arguments', () => {
  const history: HistoryCall[] = [
    { name: 'search_flights', args: { from: 'ZRH' }, result: ok({ id: 't1' }) },
  ];
  assert.deepEqual(decideTurn(parseModelScript(base), tools, history), {
    kind: 'tool',
    name: 'cancel_ticket',
    args: { ticket_no: 't1' },
  });
});

test('retries a retryable error up to retries, then blocks', () => {
  const script = parseModelScript(base);
  const first: HistoryCall = {
    name: 'search_flights',
    args: { from: 'ZRH' },
    result: err('TIMEOUT', true),
  };
  assert.deepEqual(decideTurn(script, tools, [first]), {
    kind: 'tool',
    name: 'search_flights',
    args: { from: 'ZRH' },
  });
  assert.deepEqual(decideTurn(script, tools, [first, first]), {
    kind: 'text',
    text: 'I could not finish: TIMEOUT: x.',
  });
});

test('blocks immediately on a non-retryable error', () => {
  const turn = decideTurn(parseModelScript(base), tools, [
    { name: 'search_flights', args: {}, result: { text: 'PERMISSION_DENIED: no' } },
  ]);
  assert.deepEqual(turn, { kind: 'text', text: 'I could not finish: PERMISSION_DENIED: no.' });
});

test('treats MCP-style CODE: text as an error and Anthropic is_error with plain text as non-retryable', () => {
  assert.deepEqual(classifyResult({ text: 'TIMEOUT: The request timed out.' }), {
    ok: false,
    code: 'TIMEOUT',
    message: 'The request timed out.',
    retryable: true,
  });
  assert.deepEqual(classifyResult({ text: 'Something broke', isError: true }), {
    ok: false,
    code: 'ERROR',
    message: 'Something broke',
    retryable: false,
  });
  assert.deepEqual(classifyResult({ text: 'plain text' }), { ok: true, value: 'plain text' });
});

test('replies completed after the last step, with substitutions', () => {
  const turn = decideTurn(parseModelScript(base), tools, [
    { name: 'search_flights', args: {}, result: ok({ id: 't1' }) },
    { name: 'cancel_ticket', args: {}, result: ok({ status: 'cancelled' }) },
  ]);
  assert.deepEqual(turn, { kind: 'text', text: 'Done. Cancelled cancelled.' });
});

test('matches a prefixed tool name and calls it by the offered name', () => {
  const script = parseModelScript({
    ...base,
    steps: [{ id: 'make', tool: 'create_entities', args: {} }],
    reply: { completed: 'Done.', blocked: 'Blocked: ${error}' },
  });
  assert.deepEqual(decideTurn(script, ['memory__create_entities'], []), {
    kind: 'tool',
    name: 'memory__create_entities',
    args: {},
  });
  assert.equal(
    decideTurn(script, ['memory__create_entities'], [
      { name: 'memory__create_entities', args: {}, result: ok(1) },
    ]).kind,
    'text',
  );
});

test('errors when two offered tools match the suffix', () => {
  const script = parseModelScript({
    ...base,
    steps: [{ id: 'make', tool: 'create', args: {} }],
    reply: { completed: 'Done.', blocked: 'Blocked: ${error}' },
  });
  const turn = decideTurn(script, ['a__create', 'b.create'], []);
  assert.equal(turn.kind, 'text');
  assert.match(turn.kind === 'text' ? turn.text : '', /a__create.*b\.create/);
});

test('replies with a text naming the missing tool when it is not offered', () => {
  const turn = decideTurn(parseModelScript(base), ['other'], []);
  assert.equal(turn.kind, 'text');
  assert.match(turn.kind === 'text' ? turn.text : '', /search_flights/);
});

test('maps two calls in one assistant turn to consecutive steps', () => {
  const turn = decideTurn(parseModelScript(base), tools, [
    { name: 'search_flights', args: {}, result: ok({ id: 't1' }) },
    { name: 'cancel_ticket', args: {}, result: ok({ status: 'done' }) },
  ]);
  assert.deepEqual(turn, { kind: 'text', text: 'Done. Cancelled done.' });
});

test('blocks with the path when a referenced key is missing or the result is not JSON', () => {
  for (const result of [ok({ other: 1 }), { text: 'not json' }]) {
    const turn = decideTurn(parseModelScript(base), tools, [
      { name: 'search_flights', args: {}, result },
    ]);
    assert.equal(turn.kind, 'text');
    assert.match(
      turn.kind === 'text' ? turn.text : '',
      /could not read `data\.id` from step `find`/,
    );
  }
});

test('waits on an unanswered call by repeating nothing and keeps a single reference typed', () => {
  const script = parseModelScript({
    ...base,
    steps: [
      { id: 'find', tool: 'search_flights', args: {} },
      { id: 'cancel', tool: 'cancel_ticket', args: { n: '${steps.find.result.data.n}', s: 'id ${steps.find.result.data.n}' } },
    ],
  });
  assert.deepEqual(
    decideTurn(script, tools, [{ name: 'search_flights', args: {}, result: ok({ n: 7 }) }]),
    { kind: 'tool', name: 'cancel_ticket', args: { n: 7, s: 'id 7' } },
  );
});

test('shared parity fixtures match the JS engine', async () => {
  const { readdir, readFile } = await import('node:fs/promises');
  const dir = 'packages/python/tests/parity/fixtures/model-script';
  const files = (await readdir(dir)).filter((file) => file.endsWith('.json'));
  assert.ok(files.length >= 20);
  for (const file of files) {
    const fixture = JSON.parse(await readFile(`${dir}/${file}`, 'utf8'));
    if (fixture.invalid) {
      assert.throws(() => parseModelScript(fixture.script), undefined, file);
      continue;
    }
    const script = parseModelScript(fixture.script);
    assert.equal(scriptSha256(script), fixture.sha256, file);
    assert.deepEqual(decideTurn(script, fixture.offeredTools, fixture.history), fixture.expected, file);
  }
});

test('two consecutive steps that call the same tool each get one call', () => {
  const script = parseModelScript({
    schemaVersion: 'model-script/1',
    steps: [
      { id: 'a', tool: 'add', args: { n: 1 } },
      { id: 'b', tool: 'add', args: { n: 2 } },
    ],
    reply: { completed: 'Added ${steps.a.result} and ${steps.b.result}.', blocked: 'B ${error}' },
  });
  assert.deepEqual(decideTurn(script, ['add'], [{ name: 'add', args: { n: 1 }, result: { text: '"x"' } }]), {
    kind: 'tool',
    name: 'add',
    args: { n: 2 },
  });
  assert.deepEqual(
    decideTurn(script, ['add'], [
      { name: 'add', args: { n: 1 }, result: { text: 'TIMEOUT: slow' } },
      { name: 'add', args: { n: 1 }, result: { text: '"x"' } },
      { name: 'add', args: { n: 2 }, result: { text: '"y"' } },
    ]),
    { kind: 'text', text: 'Added x and y.' },
  );
});

test('retries a cut-off JSON result as MALFORMED, then blocks', () => {
  assert.deepEqual(classifyResult({ text: '{"ok":true,"data":' }), {
    ok: false,
    code: 'MALFORMED',
    message: 'The tool result is not valid JSON',
    retryable: true,
  });
  assert.deepEqual(classifyResult({ text: '  [1, 2' }).ok, false);
  assert.deepEqual(classifyResult({ text: '{not json at all' }).ok, false);
  const script = parseModelScript(base);
  const cut: HistoryCall = { name: 'search_flights', args: {}, result: { text: '{"ok":true,"data":' } };
  assert.deepEqual(decideTurn(script, tools, [cut]), {
    kind: 'tool',
    name: 'search_flights',
    args: { from: 'ZRH' },
  });
  assert.deepEqual(decideTurn(script, tools, [cut, cut]), {
    kind: 'text',
    text: 'I could not finish: MALFORMED: The tool result is not valid JSON.',
  });
});
