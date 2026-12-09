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

test('all passing report says so', () => {
  assert.match(explainFailures(fixed), /^All \d+ runs passed\.$/);
});

test('unknown scenario throws', () => {
  assert.throws(
    () => explainFailures(fixed, 'nope'),
    /No runs for scenario nope in this report\./,
  );
});
