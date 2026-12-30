// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  runWorkflow,
  workflowBatchSchema,
  workflowExitCode,
  type WorkflowAdapter,
} from '../packages/sdk/src/index.js';
import { sanitizeWorkflowBatch } from '../packages/sdk/src/privacy.js';
import { workflowSummary } from '../packages/sdk/src/summary.js';

const workflow = {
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
      id: 'down',
      title: 'Service down',
      fault: { type: 'unavailable', tool: 'save_note' },
      skipChecks: ['one-note'],
      checks: [
        {
          id: 'no-note',
          label: 'No note',
          type: 'count',
          path: '/notes',
          expected: 0,
        },
      ],
    },
  ],
};

/** An agent that skips the write on its first `misses` runs, like a flaky model. */
const flaky = (misses: number): WorkflowAdapter => {
  let runs = 0;
  return {
    tools: {
      save_note: {
        kind: 'write',
        execute: (args, state) => {
          (state.notes as unknown[]).push(args);
          return { ok: true, data: {} };
        },
      },
    },
    createAgent: () => ({
      id: 'flaky',
      version: '1',
      async run({ call }) {
        if (runs++ < misses)
          return { status: 'completed', message: 'Forgot to save.' };
        const saved = await call('save_note', { text: 'hello' });
        return typeof saved !== 'string' && saved.ok
          ? { status: 'completed', message: 'Saved.' }
          : { status: 'blocked', message: 'Could not save.' };
      },
    }),
  };
};

test('one failed control attempt no longer skips every fault trial', async () => {
  const batch = await runWorkflow(workflow, flaky(1), { trials: 3 });
  workflowBatchSchema.parse(batch);
  sanitizeWorkflowBatch(batch);
  assert.equal(batch.failedControls?.length, 1);
  assert.equal(batch.failedControls![0]!.status, 'failed');
  assert.equal(batch.baseline.status, 'passed');
  assert.equal(batch.runs.length, 3);
  assert.equal(batch.skippedReason, undefined);
  // The miss is still a failure, so a flaky agent cannot pass the batch.
  assert.equal(workflowExitCode(batch), 1);
  assert.match(workflowSummary(batch), /passed\*\* after 1 failed attempt\./);
});

test('a control that never passes stops after three attempts', async () => {
  const batch = await runWorkflow(workflow, flaky(10));
  assert.equal(batch.failedControls?.length, 2);
  assert.equal(batch.baseline.status, 'failed');
  assert.equal(batch.runs.length, 0);
  assert.match(batch.skippedReason!, /failed 3 times/);
  assert.equal(workflowExitCode(batch), 3);
});

test('a passing control runs once and adds no failedControls field', async () => {
  const batch = await runWorkflow(workflow, flaky(0));
  assert.equal('failedControls' in batch, false);
  assert.equal(workflowExitCode(batch), 0);
});

test('batches reject failed controls that passed or ran a fault', async () => {
  const batch = await runWorkflow(workflow, flaky(1));
  const passed = structuredClone(batch);
  passed.failedControls = [batch.baseline];
  assert.throws(() => workflowBatchSchema.parse(passed));
  const faulted = structuredClone(batch);
  faulted.failedControls = [batch.runs[0]!];
  assert.throws(() => workflowBatchSchema.parse(faulted));
});
