// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const cli = resolve('packages/sdk/dist/cli.js');

async function starter() {
  const dir = await mkdtemp(join(tmpdir(), 'dojo-filter-'));
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [cli, ...args], { cwd: dir, encoding: 'utf8' });
  assert.equal(run('init').status, 0);
  return { dir, run };
}

test('filters to the named scenarios', async () => {
  const { dir, run } = await starter();
  try {
    const result = run(
      'test',
      '--scenarios',
      'lost-confirmation',
      '--trials',
      '2',
      '--out',
      'one.json',
    );
    assert.equal(result.status, 0, result.stderr);
    const batch = JSON.parse(await readFile(join(dir, 'one.json'), 'utf8'));
    assert.equal(batch.planned, 2);
    assert.equal(batch.runs.length, 2);
    for (const r of batch.runs) assert.equal(r.scenario.id, 'lost-confirmation');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('unknown scenario id is refused before running', async () => {
  const { dir, run } = await starter();
  try {
    const result = run('test', '--scenarios', 'nope', '--out', 'none.json');
    assert.equal(result.status, 2);
    assert.match(result.stderr, /Unknown scenario: nope\./);
    await assert.rejects(readFile(join(dir, 'none.json')));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
