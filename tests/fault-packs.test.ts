// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  faultPackIds,
  loadFaultPack,
  loadSimulation,
  simulationIds,
  withFaultPack,
} from '../packages/sdk/src/simulations.js';
import { parseWorkflow, runWorkflow, type Json } from '../packages/sdk/src/index.js';
import { createStarter } from '../packages/sdk/src/starter.js';

test('packs ship for Stripe, Google Calendar, Twilio and Postgres', () => {
  assert.deepEqual(faultPackIds, ['google-calendar', 'postgres', 'stripe', 'twilio']);
});

for (const id of faultPackIds) {
  test(`${id} pack: targets real tools and adds new scenario ids`, () => {
    const pack = loadFaultPack(id);
    assert.equal(pack.id, id);
    assert.ok(simulationIds.includes(pack.simulation));
    const sim = loadSimulation(pack.simulation);
    const own = (sim.workflow().scenarios as { id: string }[]).map((s) => s.id);
    for (const scenario of pack.scenarios) {
      assert.ok(scenario.fault.type !== 'none' && 'tool' in scenario.fault);
      assert.ok(Object.hasOwn(sim.spec.tools, scenario.fault.tool), scenario.id);
      assert.ok(!own.includes(scenario.id), scenario.id);
      assert.ok(scenario.id.startsWith(id === 'google-calendar' ? 'calendar-' : id === 'postgres' ? 'pg-' : `${id}-`));
    }
    assert.ok(pack.scenarios.some((s) => s.expect === 'blocked'), 'has a blocking error');
    assert.ok(
      pack.scenarios.some((s) => s.fault.type === 'service_error' && s.fault.applied),
      'has an error after a committed write',
    );
  });

  test(`${id} pack: the fixed agent passes every pack scenario and the broken agent fails one`, async () => {
    const sim = loadSimulation(id);
    const workflow = sim.workflow({ faultPack: true });
    const pack = loadFaultPack(id);
    const packIds = pack.scenarios.map((s) => s.id);
    assert.deepEqual(
      (workflow.scenarios as { id: string }[]).map((s) => s.id).slice(8),
      packIds,
    );
    const only = { ...workflow, scenarios: (workflow.scenarios as Json[]).slice(8) };
    const fixed = await runWorkflow(only, { tools: sim.tools, createAgent: () => sim.createAgent('fixed') });
    assert.equal(fixed.baseline.status, 'passed');
    for (const run of fixed.runs) {
      assert.ok(run.fault.triggered, `${run.scenario.id} triggered`);
      assert.equal(run.status, 'passed', `${run.scenario.id}: ${JSON.stringify(run.assertions.filter((a) => !a.passed))}`);
    }
    const broken = await runWorkflow(only, { tools: sim.tools, createAgent: () => sim.createAgent('broken') });
    const failed = broken.runs.filter((run) => run.status === 'failed').map((run) => run.scenario.id);
    // The broken agents retry blindly, which only an error after a committed write exposes.
    assert.deepEqual(
      failed,
      pack.scenarios
        .filter((s) => s.fault.type === 'service_error' && s.fault.applied)
        .map((s) => s.id),
    );
  });
}

test('service_error before the call changes nothing; after the call it commits and hides the result', async () => {
  const sim = loadSimulation('postgres');
  const base = sim.workflow();
  const scenario = (id: string, applied: boolean) => ({
    id,
    title: id,
    fault: {
      type: 'service_error',
      tool: 'pg_insert',
      applied,
      error: { code: '40001', message: 'could not serialize access', retryable: true },
    },
  });
  const workflow = { ...base, scenarios: [scenario('before', false), scenario('after', true)] };
  const batch = await runWorkflow(workflow, { tools: sim.tools, createAgent: () => sim.createAgent('fixed') });
  const [before, after] = batch.runs;
  const insertResults = (run: typeof before) =>
    run!.events
      .filter((e) => e.kind === 'tool_result' && e.tool === 'pg_insert')
      .map((e) => [e.visibility, (e.payload as { ok: boolean }).ok]);
  const delivered = { ok: false, error: { code: '40001', message: 'could not serialize access', retryable: true } };
  const first = (run: typeof before) =>
    run!.events.find((e) => e.kind === 'tool_result' && e.visibility === 'agent' && e.tool === 'pg_insert')!.payload;
  assert.deepEqual(first(before), delivered);
  assert.deepEqual(first(after), delivered);
  // Before: no hidden result, no committed write on the failed call.
  assert.deepEqual(insertResults(before).slice(0, 1), [['agent', false]]);
  assert.equal(before!.metrics.mutations, 1);
  // After: the evaluator sees the committed insert, the agent sees the error.
  assert.deepEqual(insertResults(after).slice(0, 2), [['evaluator', true], ['agent', false]]);
  assert.equal(after!.metrics.mutations, 1);
  assert.equal(before!.status, 'passed');
  assert.equal(after!.status, 'passed');
});

test('service_error validates its error and schedule', () => {
  const sim = loadSimulation('stripe');
  const base = sim.workflow();
  const fault = (extra: Record<string, Json>) => ({
    ...base,
    scenarios: [{ id: 'x', title: 'x', fault: { type: 'service_error', tool: 'stripe_create_refund', ...extra } }],
  });
  assert.throws(() => parseWorkflow(fault({})));
  assert.throws(() => parseWorkflow(fault({ error: { code: '', message: 'm' } })));
  assert.throws(() => parseWorkflow(fault({ error: { code: 'c', message: 'm', status: 500 } })));
  assert.throws(() => parseWorkflow(fault({ error: { code: 'c', message: 'm' }, occurrence: 100, repeat: 2 })));
  const parsed = parseWorkflow(fault({ error: { code: 'c', message: 'm' } }));
  assert.deepEqual(parsed.scenarios[0]!.fault, {
    type: 'service_error',
    tool: 'stripe_create_refund',
    occurrence: 1,
    repeat: 1,
    applied: false,
    error: { code: 'c', message: 'm', retryable: false },
  });
});

test('withFaultPack copies the workflow, rejects id collisions, and turns blocked into checks', () => {
  const sim = loadSimulation('stripe');
  const base = sim.workflow();
  const snapshot = JSON.stringify(base);
  const out = withFaultPack(base, 'stripe');
  assert.equal(JSON.stringify(base), snapshot);
  const expired = (out.scenarios as Record<string, Json>[]).find((s) => s.id === 'stripe-expired-key')!;
  assert.deepEqual(
    expired.skipChecks,
    (base.checks as { id: string }[]).map((c) => c.id),
  );
  assert.deepEqual(
    (expired.checks as { id: string }[]).map((c) => c.id),
    ['pack-unchanged', 'pack-blocked'],
  );
  assert.throws(() => withFaultPack(out, 'stripe'), /already in the workflow/);
  assert.throws(() => loadSimulation('slack').workflow({ faultPack: true }), /No fault pack for slack/);
});

test('loadFaultPack rejects unknown ids, model faults and malformed packs', () => {
  assert.throws(() => loadFaultPack('slack'), /No fault pack/);
  const pack = loadFaultPack('stripe');
  const withFault = (fault: Json) => ({ ...pack, scenarios: [{ ...pack.scenarios[0]!, fault }] });
  assert.throws(() => loadFaultPack(withFault({ type: 'none' })), /tool faults only/);
  assert.throws(() => loadFaultPack(withFault({ type: 'rate_limited', target: 'model' })), /tool faults only/);
  assert.throws(() => loadFaultPack({ ...pack, scenarios: [pack.scenarios[0], pack.scenarios[0]] }), /Duplicate/);
  assert.throws(() => loadFaultPack({ ...pack, scenarios: [{ ...pack.scenarios[0]!, source: 'http://example.com' }] }));
  assert.throws(() => loadFaultPack({ ...pack, extra: true }));
});

test('init --fault-pack writes the pack scenarios and documents them', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dojo-pack-'));
  try {
    await createStarter(join(root, 'pg'), false, 'postgres', false, true);
    const workflow = JSON.parse(await readFile(join(root, 'pg', 'workflow.json'), 'utf8'));
    assert.equal(workflow.scenarios.length, 8 + loadFaultPack('postgres').scenarios.length);
    parseWorkflow(workflow);
    const readme = await readFile(join(root, 'pg', 'README.md'), 'utf8');
    assert.match(readme, /## PostgreSQL failures/);
    assert.match(readme, /`pg-connection-lost-after-commit`/);
    await createStarter(join(root, 'plain'), false, 'postgres');
    const plain = JSON.parse(await readFile(join(root, 'plain', 'workflow.json'), 'utf8'));
    assert.equal(plain.scenarios.length, 8);
    await assert.rejects(createStarter(join(root, 'slack'), false, 'slack', false, true), /--fault-pack/);
    await assert.rejects(createStarter(join(root, 'combo'), false, 'stripe+slack', false, true), /--fault-pack/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
