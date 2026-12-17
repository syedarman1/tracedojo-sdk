// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { runServerCli } from '../packages/sdk/src/server/cli.js';
import { parseServerConfig } from '../packages/sdk/src/server/config.js';
import { runRetryCheck } from '../packages/sdk/src/server/retry.js';

const server = resolve('tests/fixtures/server/sqlite-server.mjs');

async function scratch(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'tracedojo-init-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const printed: string[] = [];
  t.mock.method(console, 'log', (line: string) => void printed.push(line));
  t.mock.method(console, 'error', (line: string) => void printed.push(line));
  // The fixture reads DB_FILE; init starts the server with this process's environment.
  const before = process.env.DB_FILE;
  process.env.DB_FILE = join(dir, 'app.db');
  t.after(() => void (before === undefined ? delete process.env.DB_FILE : (process.env.DB_FILE = before)));
  return { dir, out: join(dir, 'dojo', 'server.json'), db: join(dir, 'app.db'), printed };
}
const start = ['--', process.execPath, '--no-warnings', server];

test('server init writes a config from the tools the server lists, ready for the retry check', async (t) => {
  const { out, db, printed } = await scratch(t);
  assert.equal(await runServerCli(['init', '--out', out, '--sqlite', db, ...start]), 0);
  const written = JSON.parse(await readFile(out, 'utf8'));
  assert.equal(written.id, 'task-app');
  assert.deepEqual(written.server, { command: [process.execPath, '--no-warnings', server] });
  // The database path is kept relative to the config, so the folder can move.
  assert.deepEqual(written.state, { sqlite: '../app.db' });
  // Write tools only, with arguments built from each schema.
  assert.deepEqual(written.retry.tools, {
    add_task: { arguments: { title: 'x' } },
    set_status: { arguments: { id: 1, status: 'todo' } },
    rename_task: { arguments: { id: 1, title: 'x' } },
  });
  const text = printed.join('\n');
  assert.match(text, /3 write tools/);
  assert.match(text, /server retry .*server\.json/);

  // The written config runs as it is and finds the duplicate.
  const report = await runRetryCheck(parseServerConfig(written), { baseDir: dirname(out) });
  const addTask = report.cases.filter((c) => c.tool === 'add_task').map((c) => c.verdict);
  assert.deepEqual(addTask, ['fail', 'fail']);
});

test('server init without --sqlite says a state is still needed', async (t) => {
  const { out, printed } = await scratch(t);
  assert.equal(await runServerCli(['init', '--out', out, ...start]), 0);
  const written = JSON.parse(await readFile(out, 'utf8'));
  assert.equal(written.state, undefined);
  assert.doesNotThrow(() => parseServerConfig(written));
  assert.match(printed.join('\n'), /"state"/);
});

test('server init never overwrites a config', async (t) => {
  const { dir, printed } = await scratch(t);
  const out = join(dir, 'server.json');
  await writeFile(out, 'mine');
  assert.equal(await runServerCli(['init', '--out', out, ...start]), 2);
  assert.equal(await readFile(out, 'utf8'), 'mine');
  assert.match(printed.join('\n'), /already exists/);
});

test('server init explains itself: --help exits 0, no server exits 2', async (t) => {
  const { out, printed } = await scratch(t);
  assert.equal(await runServerCli(['init', '--help']), 0);
  assert.match(printed.join('\n'), /tracedojo server init/);
  assert.equal(await runServerCli(['init', '--out', out]), 2);
});
