// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman
// What a newcomer hits when following "Test your MCP server" from an empty folder.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

const cli = resolve('packages/sdk/dist/cli.js');
const templates = resolve('packages/sdk/templates/server');

const run = (args: string[], cwd: string, env: Record<string, string> = {}) =>
  new Promise<{ code: number | null; out: string; err: string }>((done) => {
    const { STATE_FILE: _state, BUGGY: _buggy, ...clean } = process.env;
    const child = execFile(process.execPath, [cli, ...args], { cwd, env: { ...clean, ...env } }, (_error, stdout, stderr) =>
      done({ code: child.exitCode, out: stdout, err: stderr }),
    );
  });

async function copied(t: { after(fn: () => Promise<void>): void }) {
  const dir = await mkdtemp(join(tmpdir(), 'tracedojo-first-visit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await cp(templates, dir, { recursive: true });
  return dir;
}

/** The retry config in docs/WORKFLOWS.md, read from the page so the two cannot drift. */
async function docsRetryConfig(): Promise<string> {
  const docs = await readFile(resolve('docs/WORKFLOWS.md'), 'utf8');
  const block = docs.match(/`server\.json`, here for the payments server bundled with the package:\n\n```json\n([\s\S]*?)\n```/);
  assert.ok(block, 'the docs retry example is missing');
  return block[1]!;
}

test('the bundled server, copied into a folder, scans with no environment set', async (t) => {
  const dir = await copied(t);
  const result = await run(['server', 'scan', '--', 'node', 'payments-server.mjs'], dir);
  assert.doesNotMatch(result.out, /crash:/);
  assert.match(result.out, /0 failed/);
  assert.equal(result.code, 0, result.out + result.err);
});

test('the retry example from the docs runs on the copied server with no environment set', async (t) => {
  const dir = await copied(t);
  await writeFile(join(dir, 'server.json'), await docsRetryConfig());
  const fixed = await run(['server', 'retry', 'server.json'], dir);
  assert.match(fixed.out, /2 passed, 0 failed, 0 inconclusive/);
  assert.equal(fixed.code, 0);
  const buggy = await run(['server', 'retry', 'server.json'], dir, { BUGGY: '1' });
  assert.match(buggy.out, /0 passed, 2 failed, 0 inconclusive/);
  assert.equal(buggy.code, 1);
});

test('a crash verdict carries the error the server wrote before it died', async (t) => {
  const dir = await copied(t);
  await mkdir(join(dir, 'not-a-file'));
  const result = await run(['server', 'scan', '--', 'node', 'payments-server.mjs'], dir, {
    STATE_FILE: join(dir, 'not-a-file'),
  });
  assert.equal(result.code, 1);
  assert.match(result.out, /crash: The server process exited with code 1\. This input took the server down\. The server wrote: .*EISDIR/);
});

test('a server that cannot start shows its error line, not only the end of the stack', async (t) => {
  const dir = await copied(t);
  const result = await run(['server', 'scan', '--', 'node', 'missing-server.mjs'], dir);
  assert.equal(result.code, 2);
  assert.match(result.err, /Cannot find module/);
});

test('--help prints usage and exits 0 for server, scan and retry', async (t) => {
  const dir = await copied(t);
  for (const [args, expected] of [
    [['server', '--help'], /Use: tracedojo server <scan\|retry\|demo>/],
    [['server', 'scan', '--help'], /Use: tracedojo server scan <config\.json>/],
    [['server', 'scan', '-h'], /Use: tracedojo server scan <config\.json>/],
    [['server', 'retry', '--help'], /Use: tracedojo server retry config\.json/],
  ] as const) {
    const result = await run([...args], dir);
    assert.equal(result.code, 0, args.join(' '));
    assert.match(result.out, expected);
    assert.doesNotMatch(result.out + result.err, /Unknown option/);
  }
  assert.equal((await run(['server'], dir)).code, 2);
});

test('a config secret the server prints as it dies stays out of the terminal and the report', async (t) => {
  const dir = await copied(t);
  await writeFile(
    join(dir, 'leaky.mjs'),
    `import { createInterface } from 'node:readline';
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  const send = (result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\\n');
  if (process.env.FAIL_AT_START) throw new Error('bad url postgres://admin:' + process.env.DB_PASS + '@db/prod');
  if (m.method === 'initialize') send({ protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'leaky', version: '1' } });
  else if (m.method === 'tools/list') send({ tools: [{ name: 'get', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } }] });
  else if (m.method === 'tools/call') throw new Error('connect failed: postgres://admin:' + process.env.DB_PASS + '@db/prod');
});
`,
  );
  const config = (extra: object) =>
    JSON.stringify({
      schemaVersion: 'server/1',
      id: 'leaky',
      server: { command: ['node', 'leaky.mjs'], env: { DB_PASS: '${DB_PASS}', ...extra } },
    });
  await writeFile(join(dir, 'leaky.json'), config({}));
  const crashed = await run(['server', 'scan', 'leaky.json', '--out', 'report.json'], dir, { DB_PASS: 'hunter2secret' });
  assert.equal(crashed.code, 1);
  assert.match(crashed.out, /The server wrote: Error: connect failed: postgres:\/\/admin:\[DB_PASS\]@db\/prod/);
  assert.doesNotMatch(crashed.out + crashed.err, /hunter2secret/);
  assert.doesNotMatch(await readFile(join(dir, 'report.json'), 'utf8'), /hunter2secret/);

  await writeFile(join(dir, 'leaky.json'), config({ FAIL_AT_START: '1' }));
  const failed = await run(['server', 'scan', 'leaky.json'], dir, { DB_PASS: 'hunter2secret' });
  assert.equal(failed.code, 2);
  assert.match(failed.err, /bad url postgres:\/\/admin:\[DB_PASS\]@db\/prod/);
  assert.doesNotMatch(failed.out + failed.err, /hunter2secret/);
});
