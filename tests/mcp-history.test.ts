// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { callTool, type McpOptions } from '../packages/sdk/src/mcp/tools.js';

const cliPath = resolve('packages/sdk/dist/cli.js');
const scenario = 'lost-confirmation';

function git(cwd: string, ...args: string[]) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'author@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'author@example.com',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
    },
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

async function repo() {
  const cwd = await mkdtemp(join(tmpdir(), 'dojo-mcp-history-'));
  const init = spawnSync(process.execPath, [cliPath, 'init'], { cwd, encoding: 'utf8' });
  assert.equal(init.status, 0, `init failed: ${init.stderr}`);
  await writeFile(join(cwd, '.gitignore'), '.tracedojo/\n');
  git(cwd, 'init', '-q', '-b', 'main');
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-qm', 'Add the TraceDojo suite');
  const options: McpOptions = {
    cwd,
    config: 'dojo/workflow.json',
    adapter: 'dojo/adapter.mjs',
    outDir: '.tracedojo/mcp',
    cliPath,
  };
  return options;
}

async function commit(cwd: string, file: string, text: string, message: string) {
  await writeFile(join(cwd, file), text);
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-qm', message);
  return git(cwd, 'rev-parse', 'HEAD');
}

async function breakAdapter(cwd: string) {
  const path = join(cwd, 'dojo/adapter.mjs');
  const source = await readFile(path, 'utf8');
  return source.replace(/(\n\s+)operationKey,\n/, '$1operationKey: String(attempt),\n');
}

async function run(options: McpOptions) {
  const result = await callTool('run_tests', { scenarios: [scenario], trials: 2 }, options);
  assert.equal(result.isError, false, result.text);
  return result.text;
}

test('declares scenario_history', async () => {
  const { toolDefs } = await import('../packages/sdk/src/mcp/tools.js');
  assert.ok(toolDefs.some((t) => t.name === 'scenario_history'));
});

test('run_tests labels a clean tree with HEAD and a dirty tree with nothing', async () => {
  const options = await repo();
  try {
    const head = git(options.cwd, 'rev-parse', 'HEAD');
    const clean = await run(options);
    assert.match(clean, new RegExp(`^Commit: ${head}$`, 'm'));
    const batch = JSON.parse(
      await readFile(join(options.cwd, /^Report: (.+)$/m.exec(clean)![1]!), 'utf8'),
    );
    assert.equal(batch.baseline.execution.commitSha, head);

    await writeFile(join(options.cwd, 'dojo/adapter.mjs'), await breakAdapter(options.cwd));
    const dirty = await run(options);
    assert.match(dirty, /^Commit: none \(uncommitted changes\)/m);
  } finally {
    await rm(options.cwd, { recursive: true, force: true });
  }
});

test('scenario_history names the range and then the exact commit that broke a scenario', async () => {
  const options = await repo();
  try {
    const good = git(options.cwd, 'rev-parse', 'HEAD');
    await run(options);
    const docs = await commit(options.cwd, 'NOTES.md', 'notes\n', 'Write notes');
    const bad = await commit(
      options.cwd,
      'dojo/adapter.mjs',
      await breakAdapter(options.cwd),
      'Retry with a fresh operation key',
    );
    assert.match(await run(options), /^Result: failed$/m);
    await commit(options.cwd, 'NOTES.md', 'more notes\n', 'Write more notes');
    await run(options);

    let history = await callTool('scenario_history', { scenario }, options);
    assert.equal(history.isError, false, history.text);
    assert.match(
      history.text,
      new RegExp(`broke between ${good.slice(0, 7)} \\(last passing record\\) and ${bad.slice(0, 7)}`),
    );
    assert.match(history.text, new RegExp(`${docs.slice(0, 7)} "Write notes"`));
    assert.match(history.text, new RegExp(`${bad.slice(0, 7)} "Retry with a fresh operation key"`));
    assert.match(history.text, /: passed, 2 of 2 trials passed \(100%\)/);
    assert.match(history.text, /: failed, 0 of 2 trials passed \(0%\)/);

    // Evidence at the commit in between narrows it to one commit.
    git(options.cwd, 'checkout', '-q', docs);
    await run(options);
    git(options.cwd, 'checkout', '-q', 'main');
    history = await callTool('scenario_history', { scenario }, options);
    assert.match(
      history.text,
      new RegExp(`Verdict: broke at ${bad.slice(0, 7)} "Retry with a fresh operation key" \\(Test Author, `),
    );
    assert.match(history.text, new RegExp(`git show ${bad}`));

    const other = await callTool('scenario_history', { scenario: 'nope' }, options);
    assert.match(other.text, /No commit-labelled reports found for scenario nope\./);
  } finally {
    await rm(options.cwd, { recursive: true, force: true });
  }
});

test('scenario_history reads an exported project archive and refuses outside paths', async () => {
  const options = await repo();
  try {
    await run(options);
    const dir = join(options.cwd, '.tracedojo/mcp');
    const file = (await readdir(dir)).find((f) => f.endsWith('.json'))!;
    const batch = JSON.parse(await readFile(join(dir, file), 'utf8'));
    const reports = [batch.baseline, ...batch.runs];
    await rm(join(options.cwd, '.tracedojo'), { recursive: true, force: true });
    await mkdir(join(options.cwd, 'exports'));
    await writeFile(
      join(options.cwd, 'exports/project.jsonl'),
      [
        { type: 'manifest', schemaVersion: 'tracedojo-project/1', count: reports.length },
        ...reports.map((report) => ({ type: 'report', id: report.id, report })),
        { type: 'footer' },
      ]
        .map((record) => JSON.stringify(record))
        .join('\n') + '\n',
    );
    const empty = await callTool('scenario_history', {}, options);
    assert.match(empty.text, /No commit-labelled reports found\./);
    const history = await callTool('scenario_history', { paths: ['exports'] }, options);
    assert.match(history.text, /^Read 3 reports from 1 files\./);
    assert.match(history.text, /Verdict: passing at the newest recorded commit/);

    const outside = await callTool('scenario_history', { paths: ['../x'] }, options);
    assert.equal(outside.isError, true);
    assert.match(outside.text, /Paths must stay inside/);
  } finally {
    await rm(options.cwd, { recursive: true, force: true });
  }
});
