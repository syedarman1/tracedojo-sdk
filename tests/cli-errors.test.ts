// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman
// Error messages say what is wrong, without echoing commands or input values.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const cli = resolve('packages/sdk/dist/cli.js');
const fixtures = resolve('tests/fixtures/server');

const run = (args: string[]) =>
  new Promise<{ code: number | null; out: string; err: string }>((done) => {
    const child = execFile(process.execPath, [cli, ...args], (_error, stdout, stderr) =>
      done({ code: child.exitCode, out: stdout, err: stderr }),
    );
  });

async function scratch(t: { after(fn: () => Promise<void>): void }) {
  const dir = await mkdtemp(join(tmpdir(), 'tracedojo-errors-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const workflow = (scenario: object) => ({
  schemaVersion: 'workflow/1',
  id: 'notes',
  title: 'Write one note',
  task: 'Save a note.',
  initialState: { notes: [] },
  checks: [{ id: 'one', label: 'One note', type: 'count', path: '/notes', expected: 1 }],
  scenarios: [{ id: 's', title: 'S', ...scenario }],
});

test('an invalid workflow names the field and the reason under the usual first line', async (t) => {
  const dir = await scratch(t);
  await writeFile(join(dir, 'adapter.mjs'), 'export const tools = {}; export const createAgent = () => ({});\n');
  for (const [scenario, expected] of [
    [{ fault: { type: 'bogus', tool: 'save' } }, /^ {2}scenarios\/0\/fault\/type: expected one of none, prompt_injection, timeout_before, timeout_after,/m],
    [{ skipChecks: ['zzz'], fault: { type: 'timeout_after', tool: 'save' } }, /^ {2}Scenario s skips zzz, which is not a top-level check\.$/m],
  ] as const) {
    await writeFile(join(dir, 'workflow.json'), JSON.stringify(workflow(scenario)));
    const result = await run(['test', '--config', join(dir, 'workflow.json'), '--adapter', join(dir, 'adapter.mjs'), '--out', join(dir, 'r.json')]);
    assert.equal(result.code, 2);
    assert.match(result.err, /^Invalid input or output\. Check the file paths, the JSON, and the workflow file's fields\.$/m);
    assert.match(result.err, expected);
  }
});

test('server config errors say what is wrong, not just where', async (t) => {
  const dir = await scratch(t);
  const path = join(dir, 'server.json');
  for (const [config, expected] of [
    [{ server: { command: ['node', 's.mjs'] }, bogus: 1 }, /Invalid server config: unknown field 'bogus'/],
    [{ server: { command: 'node s.mjs --token SECRET' } }, /Invalid server config: server\/command: command must be an array of strings/],
    [{ server: { command: ['node'] }, state: { probe: 'node probe.mjs' } }, /Invalid server config: state\/probe: probe must be an array of strings/],
  ] as const) {
    await writeFile(path, JSON.stringify({ schemaVersion: 'server/1', id: 'x', retry: { tools: { charge: { arguments: {} } } }, ...config }));
    for (const command of ['scan', 'retry']) {
      const result = await run(['server', command, path]);
      assert.equal(result.code, 2, result.err);
      assert.match(result.err, expected, `${command}: ${result.err}`);
      assert.doesNotMatch(result.err, /SECRET/);
    }
  }
});

test('a server that will not start says why: command not found, or its exit code and last stderr lines', async (t) => {
  const dir = await scratch(t);
  const missing = await run(['server', 'scan', '--', 'tracedojo-no-such-command', '--token', 'SECRET']);
  assert.equal(missing.code, 2);
  assert.match(missing.err, /tracedojo-no-such-command: command not found/);
  assert.doesNotMatch(missing.err, /SECRET/);

  const failing = join(dir, 'failing.mjs');
  await writeFile(failing, "console.error('loading config');\nconsole.error('DATABASE_URL is not set');\nprocess.exit(3);\n");
  const exited = await run(['server', 'scan', '--', process.execPath, failing, '--token', 'SECRET']);
  assert.equal(exited.code, 2);
  assert.match(exited.err, /exited with code 3/);
  assert.match(exited.err, /loading config\n.*DATABASE_URL is not set/);
  assert.doesNotMatch(exited.err, /SECRET/);
});

test('a failed state command gives its exit code and last stderr line, and only its program name', async (t) => {
  const dir = await scratch(t);
  const probe = join(dir, 'probe.mjs');
  await writeFile(probe, "console.error('first line');\nconsole.error('could not connect to the sandbox');\nprocess.exit(4);\n");
  const path = join(dir, 'server.json');
  await writeFile(
    path,
    JSON.stringify({
      schemaVersion: 'server/1',
      id: 'payments',
      server: { command: [process.execPath, join(fixtures, 'payments-server.mjs')], env: { STATE_FILE: join(dir, 'state.json') } },
      state: { probe: ['node', probe, '--password', 'SECRET'] },
      timeoutMs: 3000,
    }),
  );
  const result = await run(['server', 'scan', path]);
  const all = result.out + result.err;
  assert.match(all, /State command failed: node exited with code 4 \(could not connect to the sandbox\)/);
  assert.doesNotMatch(all, /SECRET|probe\.mjs/);
});
