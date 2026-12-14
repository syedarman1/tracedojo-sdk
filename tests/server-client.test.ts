// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman
import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { connectServer, type McpClient } from '../packages/sdk/src/server/client.js';
import { headerParams, paramHeaders } from '../packages/sdk/src/proxy/mcp.js';

const fixtures = resolve('tests/fixtures/server');
const servers = {
  legacy: join(fixtures, 'payments-server.mjs'),
  modern: join(fixtures, 'discover-server.mjs'),
} as const;
const stateScript = join(fixtures, 'state.mjs');

async function scratch() {
  const dir = await mkdtemp(join(tmpdir(), 'tracedojo-server-'));
  const file = join(dir, 'state.json');
  execFileSync(process.execPath, [stateScript, 'reset'], {
    env: { ...process.env, STATE_FILE: file },
  });
  return { dir, file };
}
const probe = (file: string) =>
  JSON.parse(
    execFileSync(process.execPath, [stateScript, 'probe'], {
      env: { ...process.env, STATE_FILE: file },
      encoding: 'utf8',
    }),
  );

/** Start a fixture in HTTP mode on a free port; resolves with its URL. */
async function startHttp(script: string, env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, [script, '--http', '0'], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const url = await new Promise<string>((done, fail) => {
    let text = '';
    child.stdout!.on('data', (chunk: Buffer) => {
      text += chunk.toString();
      const match = /listening (http:\S+)/.exec(text);
      if (match) done(match[1]!);
    });
    child.once('exit', () => fail(new Error('fixture exited')));
  });
  return { child, url };
}

type Mode = 'stdio' | 'http';
type Era = keyof typeof servers;

async function open(
  era: Era,
  mode: Mode,
  env: NodeJS.ProcessEnv,
  timeoutMs = 5000,
): Promise<{ client: McpClient; child?: ChildProcess }> {
  if (mode === 'stdio') {
    const client = await connectServer(
      { command: [process.execPath, servers[era]], env: env as Record<string, string> },
      { timeoutMs },
    );
    return { client };
  }
  const { child, url } = await startHttp(servers[era], env);
  const client = await connectServer({ url }, { timeoutMs });
  return { client, child };
}

const charge = (key: string) => ({
  customerId: 'cus_1',
  amount: 500,
  currency: 'usd',
  idempotencyKey: key,
});

for (const era of ['legacy', 'modern'] as const)
  for (const mode of ['stdio', 'http'] as const)
    test(`client speaks to the ${era} fixture over ${mode}`, async (t) => {
      const { dir, file } = await scratch();
      const env = { STATE_FILE: file };
      const { client, child } = await open(era, mode, env);
      t.after(async () => {
        await client.close();
        child?.kill();
        await rm(dir, { recursive: true, force: true });
      });

      assert.equal(client.era, era);
      assert.equal(
        client.protocolVersion,
        era === 'modern' ? '2026-07-28' : '2025-11-25',
      );

      const tools = await client.listTools();
      assert.deepEqual(
        tools.map((tool) => tool.name).sort(),
        ['audit_ping', 'charge', 'crash_on_bad_type', 'list_charges', 'refund'],
      );

      const first = await client.callTool('charge', charge('k1'));
      assert.equal(first.kind, 'reply');
      assert.ok(first.kind === 'reply' && 'result' in first.message);
      if (era === 'modern')
        assert.equal(
          (first.kind === 'reply' && (first.message.result as { resultType?: string }).resultType),
          'complete',
        );

      // A dropped reply: the server answered, the client reports it lost.
      const lost = await client.callTool('charge', charge('k2'), { dropReply: true });
      assert.equal(lost.kind, 'lost');
      assert.ok(lost.kind === 'lost' && lost.message && 'result' in lost.message);
      assert.equal(probe(file).charges.length, 2);

      // Close and reopen; the same key dedupes in the fixed server.
      await client.reconnect();
      assert.equal(client.era, era);
      const again = await client.callTool('charge', charge('k2'));
      assert.equal(again.kind, 'reply');
      assert.equal(probe(file).charges.length, 2);

      // Unknown method answers with an error, not a hang.
      const unknown = await client.request('no/such_method', {});
      assert.equal(unknown.kind, 'reply');
      assert.ok(unknown.kind === 'reply' && 'error' in unknown.message);
    });

for (const era of ['legacy', 'modern'] as const)
  for (const mode of ['stdio', 'http'] as const)
    test(`client reports a ${era} ${mode} crash and a hang`, async (t) => {
      const { dir, file } = await scratch();
      const env = { STATE_FILE: file, BUGGY: '1' };
      const { client, child } = await open(era, mode, env, 300);
      t.after(async () => {
        await client.close();
        child?.kill();
        await rm(dir, { recursive: true, force: true });
      });

      const hang = await client.callTool('crash_on_bad_type', { count: 1, hangMs: 2000 });
      assert.equal(hang.kind, 'hang');

      const crash = await client.callTool(
        'crash_on_bad_type',
        { count: 'one' },
        { timeoutMs: 3000 },
      );
      assert.equal(crash.kind, 'crash', JSON.stringify(crash));
      if (mode === 'stdio') assert.equal(client.exited, true);
    });

test('buggy charge double-charges a retried key; buggy refund half-writes', async (t) => {
  const { dir, file } = await scratch();
  const { client } = await open('legacy', 'stdio', { STATE_FILE: file, BUGGY: '1' });
  t.after(async () => {
    await client.close();
    await rm(dir, { recursive: true, force: true });
  });
  await client.callTool('charge', charge('same'));
  await client.callTool('charge', charge('same'));
  assert.equal(probe(file).charges.length, 2);

  const refund = await client.callTool('refund', { chargeId: 'ch_missing', amount: 1 });
  assert.ok(refund.kind === 'reply' && 'result' in refund.message);
  assert.equal((refund.message.result as { isError?: boolean }).isError, true);
  assert.equal(probe(file).refunds.length, 1);

  await client.callTool('audit_ping', {});
  assert.equal(probe(file).audit, 1);
});

test('fixed fixtures validate before writing and keep read-only tools honest', async (t) => {
  const { dir, file } = await scratch();
  const { client } = await open('modern', 'stdio', { STATE_FILE: file });
  t.after(async () => {
    await client.close();
    await rm(dir, { recursive: true, force: true });
  });
  const refund = await client.callTool('refund', { chargeId: 'ch_missing', amount: 1 });
  assert.ok(refund.kind === 'reply' && 'result' in refund.message);
  assert.equal((refund.message.result as { isError?: boolean }).isError, true);
  await client.callTool('audit_ping', {});
  const bad = await client.callTool('crash_on_bad_type', { count: 'one' });
  assert.ok(bad.kind === 'reply');
  const state = probe(file);
  assert.equal(state.refunds.length, 0);
  assert.equal(state.audit, 0);
  assert.equal(client.exited, false);
  assert.match(await readFile(file, 'utf8'), /charges/);
});

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test('a failed handshake stops the server process it started', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tracedojo-silent-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pidFile = join(dir, 'pid');
  await assert.rejects(
    connectServer(
      { command: [process.execPath, join(fixtures, 'silent-server.mjs')], env: { PID_FILE: pidFile } },
      { timeoutMs: 300 },
    ),
    /did not complete initialize/,
  );
  const pid = Number(await readFile(pidFile, 'utf8'));
  assert.equal(alive(pid), false, 'the silent server is still running');
});

test('headerParams reads x-mcp-header paths and rejects invalid annotations', () => {
  assert.deepEqual(
    headerParams({
      type: 'object',
      properties: {
        region: { type: 'string', 'x-mcp-header': 'Region' },
        options: { type: 'object', properties: { shard: { type: 'integer', 'x-mcp-header': 'Shard' } } },
        query: { type: 'string' },
      },
    }),
    { params: [{ header: 'Region', path: ['region'] }, { header: 'Shard', path: ['options', 'shard'] }] },
  );
  const invalid = (schema: object) => {
    const parsed = headerParams(schema as never);
    assert.ok('error' in parsed, JSON.stringify(schema));
  };
  invalid({ properties: { a: { type: 'number', 'x-mcp-header': 'A' } } });
  invalid({ properties: { a: { type: 'string', 'x-mcp-header': 'Bad Name' } } });
  invalid({ properties: { a: { type: 'string', 'x-mcp-header': '' } } });
  invalid({ properties: { a: { type: 'string', 'x-mcp-header': 'X' }, b: { type: 'string', 'x-mcp-header': 'x' } } });
  invalid({ properties: { list: { type: 'array', items: { type: 'string', 'x-mcp-header': 'Item' } } } });
  invalid({ oneOf: [{ properties: { a: { type: 'string', 'x-mcp-header': 'A' } } }] });

  assert.deepEqual(
    paramHeaders({ properties: { region: { type: 'string', 'x-mcp-header': 'Region' }, n: { type: 'integer', 'x-mcp-header': 'N' }, on: { type: 'boolean', 'x-mcp-header': 'On' }, gone: { type: 'string', 'x-mcp-header': 'Gone' } } }, { region: 'Hello, 世界', n: -7, on: false, gone: null }),
    { 'mcp-param-region': '=?base64?SGVsbG8sIOS4lueVjA==?=', 'mcp-param-n': '-7', 'mcp-param-on': 'false' },
  );
});

test('over HTTP the client mirrors x-mcp-header arguments into Mcp-Param headers and drops invalid tools', async (t) => {
  const { dir, file } = await scratch();
  const { child, url } = await startHttp(servers.modern, { STATE_FILE: file });
  const client = await connectServer({ url }, { timeoutMs: 5000 });
  t.after(async () => {
    await client.close();
    child.kill();
    await rm(dir, { recursive: true, force: true });
  });
  // Without listing tools first: the client looks the schema up itself.
  const first = await client.callTool('charge', charge('k1'));
  assert.ok(first.kind === 'reply' && 'result' in first.message, JSON.stringify(first));
  const nonAscii = await client.callTool('charge', { ...charge('k2'), customerId: 'cus_ü' });
  assert.ok(nonAscii.kind === 'reply' && 'result' in nonAscii.message, JSON.stringify(nonAscii));
  assert.equal(probe(file).charges.length, 2);
});

test('the client leaves out a tool whose x-mcp-header is invalid and says why', async (t) => {
  const { createServer } = await import('node:http');
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      const { id, method } = JSON.parse(body);
      const result =
        method === 'server/discover'
          ? { supportedVersions: ['2026-07-28'], capabilities: { tools: {} } }
          : {
              tools: [
                { name: 'good', inputSchema: { type: 'object', properties: { a: { type: 'string', 'x-mcp-header': 'A' } } } },
                { name: 'bad', inputSchema: { type: 'object', properties: { a: { type: 'number', 'x-mcp-header': 'A' } } } },
              ],
            };
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ jsonrpc: '2.0', id, result: { resultType: 'complete', ...result } }));
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const client = await connectServer({ url: `http://127.0.0.1:${(server.address() as { port: number }).port}/mcp` });
  t.after(async () => {
    await client.close();
    server.close();
  });
  assert.deepEqual((await client.listTools()).map((tool) => tool.name), ['good']);
  assert.equal(client.rejectedTools.length, 1);
  assert.equal(client.rejectedTools[0]!.tool, 'bad');
  assert.match(client.rejectedTools[0]!.reason, /x-mcp-header/);
});

test('headerParams accepts a nullable header type and omits the header for null', () => {
  const schema = {
    type: 'object',
    properties: {
      region: { type: ['string', 'null'], 'x-mcp-header': 'Region' },
      n: { type: ['null', 'integer'], 'x-mcp-header': 'N' },
    },
  };
  assert.deepEqual(headerParams(schema as never), {
    params: [
      { header: 'Region', path: ['region'] },
      { header: 'N', path: ['n'] },
    ],
  });
  assert.deepEqual(paramHeaders(schema as never, { region: null, n: 3 }), { 'mcp-param-n': '3' });
  assert.deepEqual(paramHeaders(schema as never, { region: 'eu', n: null }), { 'mcp-param-region': 'eu' });
  // Two non-null types, or null alone, are still refused.
  assert.ok('error' in headerParams({ properties: { x: { type: ['string', 'integer'], 'x-mcp-header': 'X' } } } as never));
  assert.ok('error' in headerParams({ properties: { x: { type: ['null'], 'x-mcp-header': 'X' } } } as never));
});
