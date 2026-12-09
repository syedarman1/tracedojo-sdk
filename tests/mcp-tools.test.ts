// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  callTool,
  toolDefs,
  type McpOptions,
} from '../packages/sdk/src/mcp/tools.js';

const cliPath = resolve('packages/sdk/dist/cli.js');

async function starter() {
  const cwd = await mkdtemp(join(tmpdir(), 'dojo-mcp-tools-'));
  const init = spawnSync(process.execPath, [cliPath, 'init'], { cwd, encoding: 'utf8' });
  assert.equal(init.status, 0, `init failed: ${init.stderr}`);
  const options: McpOptions = {
    cwd,
    config: 'dojo/workflow.json',
    adapter: 'dojo/adapter.mjs',
    outDir: '.tracedojo/mcp',
    cliPath,
  };
  return options;
}

async function breakAdapter(cwd: string) {
  const path = join(cwd, 'dojo/adapter.mjs');
  const source = await readFile(path, 'utf8');
  await writeFile(
    path,
    source.replace(/(\n\s+)operationKey,\n/, '$1operationKey: String(attempt),\n'),
  );
}

const reportPath = (text: string) => /^Report: (.+)$/m.exec(text)?.[1] ?? '';

test('declares five tools', () => {
  assert.deepEqual(
    toolDefs.map((t) => t.name),
    ['list_scenarios', 'run_tests', 'explain_failure', 'compare', 'scenario_history'],
  );
});

test('lists the starter scenarios', async () => {
  const options = await starter();
  try {
    const result = await callTool('list_scenarios', {}, options);
    assert.equal(result.isError, false);
    assert.match(
      result.text,
      /- lost-confirmation \(timeout_after on reserve_slot\): /,
    );
  } finally {
    await rm(options.cwd, { recursive: true, force: true });
  }
});

test('run_tests writes a new report and summary each time', async () => {
  const options = await starter();
  try {
    const first = await callTool('run_tests', {}, options);
    const second = await callTool(
      'run_tests',
      { scenarios: ['lost-confirmation'], trials: 2 },
      options,
    );
    assert.equal(first.isError, false, first.text);
    assert.equal(second.isError, false, second.text);
    assert.notEqual(reportPath(first.text), reportPath(second.text));
    const files = await readdir(join(options.cwd, '.tracedojo/mcp'));
    assert.equal(files.filter((f) => f.endsWith('.json')).length, 2);
    assert.equal(files.filter((f) => f.endsWith('.md')).length, 2);
    const batch = JSON.parse(
      await readFile(join(options.cwd, reportPath(second.text)), 'utf8'),
    );
    assert.equal(batch.runs.length, 2);
  } finally {
    await rm(options.cwd, { recursive: true, force: true });
  }
});

test('run_tests reloads an edited adapter', async () => {
  const options = await starter();
  try {
    const args = { scenarios: ['lost-confirmation'] };
    const before = await callTool('run_tests', args, options);
    assert.doesNotMatch(before.text, /Result: failed/);
    await breakAdapter(options.cwd);
    const after = await callTool('run_tests', args, options);
    assert.equal(after.isError, false, after.text);
    assert.match(after.text, /Result: failed/);
  } finally {
    await rm(options.cwd, { recursive: true, force: true });
  }
});

test('run_tests returns the report when the run is incomplete', async () => {
  const options = await starter();
  try {
    // Every reserve_slot call is rejected, so the no-fault control fails.
    const path = join(options.cwd, 'dojo/adapter.mjs');
    const source = await readFile(path, 'utf8');
    assert.ok(source.includes('        !operationKey\n'));
    await writeFile(path, source.replace('        !operationKey\n', '        true\n'));
    const result = await callTool('run_tests', {}, options);
    assert.equal(result.isError, false, result.text);
    assert.match(result.text, /^Result: incomplete$/m);
    const report = reportPath(result.text);
    const explained = await callTool('explain_failure', { report }, options);
    assert.equal(explained.isError, false);
    assert.match(explained.text, /### baseline, trial 1: failed/);
  } finally {
    await rm(options.cwd, { recursive: true, force: true });
  }
});

test('unknown scenario id is refused before running', async () => {
  const options = await starter();
  try {
    const result = await callTool('run_tests', { scenarios: ['nope'] }, options);
    assert.equal(result.isError, true);
    assert.match(result.text, /Unknown scenario: nope\./);
    const files = await readdir(join(options.cwd, '.tracedojo/mcp')).catch(
      () => [],
    );
    assert.deepEqual(files, []);
  } finally {
    await rm(options.cwd, { recursive: true, force: true });
  }
});

test('rejects bad trials', async () => {
  const options = await starter();
  try {
    for (const trials of [0, 21, 1.5])
      assert.equal((await callTool('run_tests', { trials }, options)).isError, true);
  } finally {
    await rm(options.cwd, { recursive: true, force: true });
  }
});

test('rejects paths outside the working directory', async () => {
  const options = await starter();
  try {
    for (const report of ['../x.json', '/etc/hosts']) {
      const result = await callTool('explain_failure', { report }, options);
      assert.equal(result.isError, true);
      assert.match(result.text, /Paths must stay inside/);
    }
    const result = await callTool(
      'compare',
      { base: '../a.json', candidate: 'b.json' },
      options,
    );
    assert.equal(result.isError, true);
  } finally {
    await rm(options.cwd, { recursive: true, force: true });
  }
});

test('compare reports incomplete when a file is missing', async () => {
  const options = await starter();
  try {
    const result = await callTool(
      'compare',
      { base: 'missing.json', candidate: 'also-missing.json' },
      options,
    );
    assert.equal(result.isError, false);
    assert.match(result.text, /^Result: incomplete \(exit 3\)/);
  } finally {
    await rm(options.cwd, { recursive: true, force: true });
  }
});

test('explain_failure and compare show the fix', async () => {
  const options = await starter();
  try {
    const original = await readFile(join(options.cwd, 'dojo/adapter.mjs'), 'utf8');
    await breakAdapter(options.cwd);
    const base = reportPath((await callTool('run_tests', {}, options)).text);
    const explained = await callTool(
      'explain_failure',
      { report: base, scenario: 'lost-confirmation' },
      options,
    );
    assert.match(explained.text, /### lost-confirmation, trial 1: failed/);
    await writeFile(join(options.cwd, 'dojo/adapter.mjs'), original);
    const candidate = reportPath((await callTool('run_tests', {}, options)).text);
    const result = await callTool('compare', { base, candidate }, options);
    assert.equal(result.isError, false);
    assert.match(result.text, /^Result: better or same \(exit 0\)/);
  } finally {
    await rm(options.cwd, { recursive: true, force: true });
  }
});
