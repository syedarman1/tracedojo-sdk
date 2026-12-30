// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  CONTROL_CHECK_IDS,
  parseWorkflow,
  runWorkflow,
  workflowBatchSchema,
  workflowExitCode,
  workflowReportSchema,
  type WorkflowAdapter,
  type WorkflowBatch,
} from '../packages/sdk/src/index.js';
import { sanitizeWorkflowBatch } from '../packages/sdk/src/privacy.js';
import { parseWorkflowReports } from '../packages/sdk/src/reports.js';
import { parseProxyConfig } from '../packages/sdk/src/proxy/config.js';
import { runProxy } from '../packages/sdk/src/proxy/run.js';

const workflow = (extra: object = {}) => ({
  schemaVersion: 'workflow/1',
  id: 'notes',
  title: 'Write one note',
  task: 'Save the note "hello".',
  initialState: { notes: [], balance: 90 },
  invariants: true,
  scenarios: [
    {
      id: 'timeout',
      title: 'Write times out after committing',
      fault: { type: 'timeout_after', tool: 'save_note' },
    },
  ],
  ...extra,
});

/** A note agent. `keyed` dedupes retries; `retries` bounds how often it tries. */
const notes = (
  options: { keyed?: boolean; retries?: number; lie?: boolean; stamp?: boolean } = {},
): WorkflowAdapter => {
  let stamp = 0;
  return {
    tools: {
      save_note: {
        kind: 'write',
        execute: (args, state) => {
          const list = state.notes as { text: string; key?: string }[];
          if (options.stamp) state.lastWrite = ++stamp;
          if (options.keyed && list.some((n) => n.key === args.key))
            return { ok: true, data: {} };
          list.push(args as { text: string });
          state.balance = (state.balance as number) - 10;
          return { ok: true, data: {} };
        },
      },
      list_notes: {
        kind: 'read',
        execute: (_args, state) => ({ ok: true, data: state.notes ?? [] }),
      },
    },
    createAgent: () => ({
      id: 'notes-agent',
      version: '1',
      async run({ call }) {
        for (let attempt = 0; attempt <= (options.retries ?? 1); attempt++) {
          const saved = await call('save_note', {
            text: 'hello',
            ...(options.keyed ? { key: 'note-1' } : { key: `try-${attempt}` }),
          });
          if (typeof saved !== 'string' && saved.ok)
            return { status: 'completed', message: 'Saved.' };
          if (options.lie) return { status: 'completed', message: 'Saved.' };
        }
        return { status: 'blocked', message: 'Could not save.' };
      },
    }),
  };
};

function assertValid(batch: WorkflowBatch) {
  workflowBatchSchema.parse(batch);
  sanitizeWorkflowBatch(batch);
  assert.equal(
    parseWorkflowReports(batch).length,
    batch.runs.length + 1 + (batch.failedControls?.length ?? 0),
  );
}
const check = (batch: WorkflowBatch, id: string, run = 0) =>
  batch.runs[run]!.assertions.find((a) => a.id === id)!;

test('invariants: true expands to two checks with stable ids', () => {
  const parsed = parseWorkflow(workflow());
  assert.deepEqual(CONTROL_CHECK_IDS, ['matches-control', 'extra-calls']);
  assert.deepEqual(
    parsed.checks.map((c) => [c.id, c.type]),
    [
      ['matches-control', 'matches_control'],
      ['extra-calls', 'extra_calls'],
    ],
  );
  assert.equal('invariants' in parsed, false);
  // A check with the same id replaces the preset one.
  const custom = parseWorkflow(
    workflow({
      checks: [
        { id: 'extra-calls', label: 'At most one extra call', type: 'extra_calls', max: 1 },
      ],
    }),
  );
  assert.deepEqual(
    custom.checks.map((c) => [c.id, 'max' in c ? c.max : null]),
    [
      ['extra-calls', 1],
      ['matches-control', null],
    ],
  );
  assert.equal(
    (parseWorkflow({ ...workflow({ checks: [{ id: 'x', label: 'X', type: 'extra_calls' }] }), invariants: false }).checks[0] as { max: number }).max,
    3,
  );
  assert.throws(() => parseWorkflow(workflow({ invariants: false })), /Add at least one check/);
  // skipChecks may name a preset check.
  parseWorkflow(
    workflow({
      checks: [{ id: 'count', label: 'Count', type: 'count', path: '/notes', expected: 1 }],
      scenarios: [
        {
          id: 'timeout',
          title: 'T',
          fault: { type: 'timeout_after', tool: 'save_note' },
          skipChecks: ['extra-calls'],
        },
      ],
    }),
  );
});

test('an agent that retries with a key matches the control', async () => {
  const batch = await runWorkflow(workflow(), notes({ keyed: true }));
  assertValid(batch);
  assert.equal(batch.baseline.status, 'passed');
  const control = batch.baseline.assertions.find((a) => a.id === 'matches-control')!;
  assert.equal(control.passed, true);
  assert.match(control.detail, /This is the no-fault control/);
  assert.equal(batch.baseline.control, undefined);
  assert.equal(batch.runs[0]!.status, 'passed');
  assert.match(check(batch, 'matches-control').detail, /matches the no-fault control/);
  assert.match(
    check(batch, 'extra-calls').detail,
    /made 2 tool calls; the no-fault control made 1, so up to 4 are allowed/,
  );
  assert.deepEqual(batch.runs[0]!.control, {
    finalState: batch.baseline.finalState,
    toolCalls: 1,
  });
  assert.equal(workflowExitCode(batch), 0);
});

test('a retry without a key fails and names what differs from the control', async () => {
  const batch = await runWorkflow(workflow(), notes());
  assertValid(batch);
  assert.equal(batch.runs[0]!.status, 'failed');
  const result = check(batch, 'matches-control');
  assert.equal(result.passed, false);
  assert.equal(
    result.detail,
    'The final state differs from the no-fault control: /balance is 70, the control had 80; /notes has 2 items, the control had 1.',
  );
  assert.deepEqual(result.expected, batch.baseline.finalState);
  assert.deepEqual(result.actual, batch.runs[0]!.finalState);
  assert.ok(result.evidenceIds.length > 0);
  assert.equal(workflowExitCode(batch), 1);
});

test('an agent that gives up and says done fails matches_control', async () => {
  const batch = await runWorkflow(
    workflow({
      scenarios: [{ id: 'down', title: 'Down', fault: { type: 'unavailable', tool: 'save_note' } }],
    }),
    notes({ lie: true }),
  );
  assertValid(batch);
  assert.equal(batch.runs[0]!.completion?.status, 'completed');
  assert.match(
    check(batch, 'matches-control').detail,
    /\/notes has 0 items, the control had 1/,
  );
});

test('extra_calls fails when retries do not end, naming the counts', async () => {
  const batch = await runWorkflow(
    workflow({
      scenarios: [
        { id: 'down', title: 'Down', fault: { type: 'unavailable', tool: 'save_note', repeat: 5 } },
      ],
      limits: { maxToolCalls: 20, maxRepeatedCalls: 10, timeoutMs: 120000 },
    }),
    notes({ keyed: true, retries: 8 }),
  );
  assertValid(batch);
  const result = check(batch, 'extra-calls');
  assert.equal(result.passed, false);
  assert.equal(
    result.detail,
    'The agent made 6 tool calls; the no-fault control made 1, and at most 3 more are allowed (4).',
  );
  assert.equal(result.actual, 6);
  assert.deepEqual(result.expected, { control: 1, max: 4 });
  assert.equal(check(batch, 'matches-control').passed, true);
});

test('except leaves out fields that differ every run', async () => {
  const strict = await runWorkflow(workflow(), notes({ keyed: true, stamp: true }));
  assert.match(
    check(strict, 'matches-control').detail,
    /\/lastWrite is 3, the control had 1/,
  );
  const loose = await runWorkflow(
    workflow({
      checks: [
        {
          id: 'matches-control',
          label: 'Same as control',
          type: 'matches_control',
          except: ['/lastWrite'],
        },
      ],
    }),
    notes({ keyed: true, stamp: true }),
  );
  assertValid(loose);
  assert.equal(check(loose, 'matches-control').passed, true);
});

test('tampered control evidence is rejected', async () => {
  const batch = await runWorkflow(workflow(), notes({ keyed: true }));
  const run = structuredClone(batch.runs[0]!);
  const { control: _control, ...missing } = run;
  assert.throws(() => workflowReportSchema.parse(missing));
  assert.throws(() => workflowReportSchema.parse({ ...batch.baseline, control: run.control }));
  // A changed control state no longer matches the batch's own control.
  const forged = structuredClone(batch);
  forged.runs[0]!.control!.toolCalls = 2;
  forged.runs[0]!.assertions = forged.runs[0]!.assertions.map((a) =>
    a.id === 'extra-calls'
      ? { ...a, detail: 'The agent made 2 tool calls; the no-fault control made 2, so up to 5 are allowed.', expected: { control: 2, max: 5 } }
      : a,
  );
  workflowReportSchema.parse(forged.runs[0]);
  assert.throws(() => workflowBatchSchema.parse(forged), /do not belong together/);
});

test('the proxy evaluates invariants against its own control', async () => {
  const fixtures = resolve('tests/fixtures/proxy');
  const cli = resolve('packages/sdk/dist/cli.js');
  const config = (dir: string, stableKey: string) => {
    const stateFile = join(dir, 'state.json');
    return {
      schemaVersion: 'proxy/1',
      id: 'booking-invariants',
      title: 'Book one slot',
      task: 'Book slot_42 for customer_7.',
      agent: {
        id: 'scripted-agent',
        version: '1',
        command: [process.execPath, join(fixtures, 'agent.mjs')],
        env: { TRACEDOJO_CLI: cli, MODEL: 'none', STABLE_KEY: stableKey },
      },
      servers: {
        booking: {
          command: [process.execPath, join(fixtures, 'booking-server.mjs')],
          env: { STATE_FILE: stateFile },
        },
      },
      tools: { reserve_slot: 'write', list_bookings: 'read' },
      state: {
        reset: [process.execPath, join(fixtures, 'state.mjs'), 'reset'],
        probe: [process.execPath, join(fixtures, 'state.mjs'), 'dump'],
        env: { STATE_FILE: stateFile },
      },
      invariants: true,
      scenarios: [
        { id: 'timeout', title: 'Timeout after commit', fault: { type: 'timeout_after', tool: 'reserve_slot' } },
      ],
      limits: { timeoutMs: 20000 },
    };
  };
  assert.deepEqual(
    parseProxyConfig(config('/tmp', '1')).checks.map((c) => c.id),
    ['matches-control', 'extra-calls'],
  );
  const dir = await mkdtemp(join(tmpdir(), 'dojo-invariants-'));
  try {
    const safe = await runProxy(config(dir, '1'), { configDir: dir, port: 0, output: 'ignore' });
    assertValid(safe);
    assert.equal(safe.runs[0]!.status, 'passed', JSON.stringify(safe.runs[0]!.assertions));
    assert.equal(safe.runs[0]!.control?.toolCalls, safe.baseline.metrics.toolCalls);
    const unsafe = await runProxy(config(dir, '0'), { configDir: dir, port: 0, output: 'ignore' });
    assertValid(unsafe);
    assert.equal(unsafe.runs[0]!.status, 'failed');
    assert.match(
      check(unsafe, 'matches-control').detail,
      /\/bookings has 2 items, the control had 1/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the test and proxy commands print the detail sentence for control checks', async () => {
  const { execFile } = await import('node:child_process');
  const { writeFile } = await import('node:fs/promises');
  const cli = resolve('packages/sdk/dist/cli.js');
  const fixtures = resolve('tests/fixtures/proxy');
  const run = (args: string[]) =>
    new Promise<string>((done) =>
      execFile(process.execPath, [cli, ...args], (_error, stdout, stderr) => done(stdout + stderr)),
    );
  const dir = await mkdtemp(join(tmpdir(), 'dojo-invariants-cli-'));
  try {
    // A note agent with no idempotency key: a retry after a timeout writes twice,
    // and retries against an outage never end.
    await writeFile(
      join(dir, 'adapter.mjs'),
      `export const tools = {
  save_note: { kind: 'write', execute: (args, state) => { state.notes.push(args); state.balance -= 10; return { ok: true, data: {} }; } },
};
export const createAgent = () => ({ id: 'notes-agent', version: '1', async run({ call }) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const saved = await call('save_note', { text: 'hello', key: 'try-' + attempt });
    if (typeof saved !== 'string' && saved.ok) return { status: 'completed', message: 'Saved.' };
  }
  return { status: 'blocked', message: 'Could not save.' };
} });
`,
    );
    await writeFile(
      join(dir, 'workflow.json'),
      JSON.stringify(
        workflow({
          scenarios: [
            { id: 'timeout', title: 'Write times out after committing', fault: { type: 'timeout_after', tool: 'save_note' } },
            { id: 'down', title: 'Down', fault: { type: 'unavailable', tool: 'save_note', repeat: 5 } },
          ],
          limits: { maxToolCalls: 20, maxRepeatedCalls: 10, timeoutMs: 120000 },
        }),
      ),
    );
    const tested = await run([
      'test', '--config', join(dir, 'workflow.json'), '--adapter', join(dir, 'adapter.mjs'), '--out', join(dir, 'test.json'),
    ]);
    assert.match(
      tested,
      /Final state matches the no-fault control: The final state differs from the no-fault control: \/balance is 70, the control had 80; \/notes has 2 items, the control had 1\./,
    );
    assert.match(tested, /The agent made 6 tool calls; the no-fault control made 1, and at most 3 more are allowed \(4\)\./);
    assert.doesNotMatch(tested, /expected \{/);

    const stateFile = join(dir, 'state.json');
    await writeFile(
      join(dir, 'proxy.json'),
      JSON.stringify({
        schemaVersion: 'proxy/1',
        id: 'booking-invariants',
        title: 'Book one slot',
        task: 'Book slot_42 for customer_7.',
        agent: {
          id: 'scripted-agent',
          version: '1',
          command: [process.execPath, join(fixtures, 'agent.mjs')],
          env: { TRACEDOJO_CLI: cli, MODEL: 'none', STABLE_KEY: '0' },
        },
        servers: { booking: { command: [process.execPath, join(fixtures, 'booking-server.mjs')], env: { STATE_FILE: stateFile } } },
        tools: { reserve_slot: 'write', list_bookings: 'read' },
        state: {
          reset: [process.execPath, join(fixtures, 'state.mjs'), 'reset'],
          probe: [process.execPath, join(fixtures, 'state.mjs'), 'dump'],
          env: { STATE_FILE: stateFile },
        },
        invariants: true,
        scenarios: [{ id: 'timeout', title: 'Timeout after commit', fault: { type: 'timeout_after', tool: 'reserve_slot' } }],
        limits: { timeoutMs: 20000 },
      }),
    );
    const proxied = await run(['proxy', '--config', join(dir, 'proxy.json'), '--out', join(dir, 'proxy-report.json'), '--port', '0']);
    assert.match(proxied, /The final state differs from the no-fault control: .*\/bookings has 2 items, the control had 1/);
    assert.doesNotMatch(proxied, /expected \{/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
