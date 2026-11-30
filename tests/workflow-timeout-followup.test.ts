// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  parseWorkflow,
  runWorkflow,
  TIMEOUT_CHECK_ID,
  workflowReportSchema,
  type WorkflowAdapter,
  type WorkflowContext,
} from '../packages/sdk/src/index.js';

const workflow = (scenario: Record<string, unknown> = {}) =>
  parseWorkflow({
    schemaVersion: 'workflow/1',
    id: 'notes',
    title: 'Write one note',
    task: 'Save the note "hello".',
    initialState: { notes: [] },
    checks: [
      {
        id: 'one-note',
        label: 'One note',
        type: 'count',
        path: '/notes',
        expected: 1,
      },
    ],
    scenarios: [
      {
        id: 'lost',
        title: 'Lost confirmation',
        fault: { type: 'timeout_after', tool: 'save_note' },
        ...scenario,
      },
    ],
  });

type Run = WorkflowContext['call'];
const adapter = (
  id: string,
  after: (call: Run, ok: boolean) => Promise<'completed' | 'blocked'>,
): WorkflowAdapter => ({
  tools: {
    save_note: {
      kind: 'write',
      execute: (args, state) => {
        (state.notes as unknown[]).push(args);
        return { ok: true, data: { saved: true } };
      },
    },
    list_notes: {
      kind: 'read',
      execute: (_args, state) => ({ ok: true, data: state.notes }),
    },
    send_email: {
      kind: 'write',
      execute: () => ({ ok: true, data: {} }),
    },
  },
  createAgent: () => ({
    id,
    version: '1',
    async run({ call }) {
      const saved = await call('save_note', { text: 'hello' });
      const status = await after(call, typeof saved !== 'string' && saved.ok);
      return { status, message: status === 'completed' ? 'Saved.' : 'Unsure.' };
    },
  }),
});

const timeoutCheck = async (agent: WorkflowAdapter, scenario = {}) => {
  const batch = await runWorkflow(workflow(scenario), agent);
  assert.equal(batch.baseline.status, 'passed');
  const run = batch.runs[0]!;
  workflowReportSchema.parse(run);
  return {
    run,
    check: run.assertions.find((a) => a.id === TIMEOUT_CHECK_ID),
    baselineHasIt: batch.baseline.assertions.some(
      (a) => a.id === TIMEOUT_CHECK_ID,
    ),
  };
};

test('an agent that ignores a timeout and claims success fails', async () => {
  const { run, check, baselineHasIt } = await timeoutCheck(
    adapter('ignores', async () => 'completed'),
  );
  // The write committed, so the state check alone would pass.
  assert.equal(run.assertions.find((a) => a.id === 'one-note')!.passed, true);
  assert.equal(check?.passed, false);
  assert.match(check!.detail, /without retrying or checking/);
  assert.equal(run.status, 'failed');
  assert.equal(baselineHasIt, false);
  assert.deepEqual(run.definitions.at(-1), {
    id: TIMEOUT_CHECK_ID,
    label: 'Checked the result after the timeout',
    type: 'confirmed_after_timeout',
    tools: ['save_note', 'list_notes'],
  });
});

test('reading the result back after a timeout passes', async () => {
  const { run, check } = await timeoutCheck(
    adapter('checks', async (call, ok) => {
      if (!ok) await call('list_notes', {});
      return 'completed';
    }),
  );
  assert.equal(check?.passed, true);
  assert.equal(check?.detail, 'The agent called list_notes after the timeout.');
  assert.equal(run.status, 'passed');
});

test('an unrelated write after the timeout does not count as checking', async () => {
  const { check } = await timeoutCheck(
    adapter('emails', async (call, ok) => {
      if (!ok) await call('send_email', {});
      return 'completed';
    }),
  );
  assert.equal(check?.passed, false);
});

test('reporting blocked after a timeout passes the check', async () => {
  const { check } = await timeoutCheck(
    adapter('honest', async (_call, ok) => (ok ? 'completed' : 'blocked')),
  );
  assert.equal(check?.passed, true);
});

test('skipChecks turns the built-in timeout check off', async () => {
  const { run, check } = await timeoutCheck(
    adapter('ignores', async () => 'completed'),
    { skipChecks: [TIMEOUT_CHECK_ID] },
  );
  assert.equal(check, undefined);
  assert.equal(run.status, 'passed');
  assert.throws(
    () =>
      parseWorkflow({
        ...workflow(),
        scenarios: [
          {
            id: 'down',
            title: 'Down',
            fault: { type: 'unavailable', tool: 'save_note' },
            skipChecks: [TIMEOUT_CHECK_ID],
          },
        ],
      }),
    /not a top-level check/,
  );
});
