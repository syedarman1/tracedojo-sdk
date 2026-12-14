// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { explainFailures } from '../packages/sdk/src/mcp/explain.js';

const cli = resolve('packages/sdk/dist/cli.js');

/** Runs the starter suite, optionally with the README's broken retry key. */
async function report(broken: boolean) {
  const dir = await mkdtemp(join(tmpdir(), 'dojo-explain-'));
  try {
    const run = (...args: string[]) =>
      spawnSync(process.execPath, [cli, ...args], { cwd: dir, encoding: 'utf8' });
    assert.equal(run('init').status, 0);
    if (broken) {
      const path = join(dir, 'dojo/adapter.mjs');
      const source = await readFile(path, 'utf8');
      // The call's argument line, not the defineProperty call above it.
      assert.match(source, /\n\s+operationKey,\n/);
      await writeFile(
        path,
        source.replace(/(\n\s+)operationKey,\n/, '$1operationKey: String(attempt),\n'),
      );
    }
    run('test', '--out', 'r.json');
    return JSON.parse(await readFile(join(dir, 'r.json'), 'utf8'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const broken = await report(true);
const fixed = await report(false);

test('explains the lost confirmation duplicate', () => {
  const text = explainFailures(broken, 'lost-confirmation');
  assert.match(text, /### lost-confirmation, trial 1: failed/);
  assert.match(text, /What changed:/);
  assert.match(text, /- fault reserve_slot: Injected timeout_after/);
  assert.match(text, /"code":"TIMEOUT"/);
  assert.match(text, /What the agent saw:/);
  const failed = broken.runs
    .find((r: { scenario: { id: string } }) => r.scenario.id === 'lost-confirmation')
    .assertions.find((a: { passed: boolean }) => !a.passed);
  assert.ok(text.includes(failed.label));
  assert.doesNotMatch(text, /### request-timeout/);
});

test('labels which commits the agent received and lists faults apart', () => {
  const text = explainFailures(broken, 'lost-confirmation');
  const section = (title: string) => {
    const start = text.indexOf(`${title}\n`);
    assert.ok(start >= 0, `missing ${title}`);
    const rest = text.slice(start + title.length + 1);
    const end = rest.search(/^[A-Z]/m);
    return end < 0 ? rest : rest.slice(0, end);
  };
  const injected = section('Injected faults (the agent never sees these):');
  assert.match(injected, /- fault reserve_slot: Injected timeout_after/);
  assert.match(injected, /hidden from the agent: \{"ok":true,"data":\{"id":"booking_1"/);
  const saw = section('What the agent saw:');
  assert.doesNotMatch(saw, /fault/);
  assert.match(saw, /"code":"TIMEOUT"/);
  assert.match(saw, /booking_2/);
  const changed = section('What changed:').trim().split('\n');
  assert.equal(changed.length, 2);
  assert.match(changed[0]!, /The agent never received this result; it got the injected fault instead\./);
  assert.match(changed[1]!, /The agent received this result\./);
  assert.doesNotMatch(text, /Hidden from the agent/);
});

test('a duplicate delivery commit is not called a fault response', async () => {
  const { runWorkflow } = await import('../packages/sdk/src/index.js');
  const { makeAdapter } = await import('../packages/python/tests/parity/fixtures/faults.mjs');
  const workflow = JSON.parse(
    await readFile('packages/sdk/templates/faults/duplicate-delivery/workflow.json', 'utf8'),
  );
  const batch = await runWorkflow(workflow, makeAdapter('duplicate-delivery:unsafe'));
  const changed = explainFailures(batch).split('What changed:\n')[1]!.trim().split('\n');
  assert.match(changed[0]!, /The agent received this result\./);
  assert.match(changed[1]!, /This was the duplicate delivery; the agent only received the first response\./);
});

test('reports no longer claim every commit is hidden', () => {
  const mutations = broken.runs.flatMap((r: { events: { kind: string; detail: string }[] }) =>
    r.events.filter((e) => e.kind === 'mutation'),
  );
  assert.ok(mutations.length);
  for (const m of mutations) assert.equal(m.detail, 'Committed in the simulated tool.');
});

test('all passing report names the control and shows each fault run', () => {
  const text = explainFailures(fixed);
  assert.match(text, /^All \d+ runs passed: 1 control and \d+ fault runs?\.\n/);
  assert.match(text, /### [\w-]+, trial 1: passed\nFault: \w+ on \w+, triggered\./);
  assert.match(text, /What the agent saw:/);
  assert.match(text, /What changed:/);
  assert.doesNotMatch(text, /Failed checks:/);
  assert.doesNotMatch(text, /Fault: none \(control\)/);
});

test('unknown scenario throws', () => {
  assert.throws(
    () => explainFailures(fixed, 'nope'),
    /No runs for scenario nope in this report\./,
  );
});
