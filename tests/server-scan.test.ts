// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { parseServerConfig } from '../packages/sdk/src/server/config.js';
import { scanCases, scanServer } from '../packages/sdk/src/server/scan.js';

const fixtures = resolve('tests/fixtures/server');
const servers = {
  legacy: join(fixtures, 'payments-server.mjs'),
  modern: join(fixtures, 'discover-server.mjs'),
} as const;
const stateScript = join(fixtures, 'state.mjs');
const cli = resolve('packages/sdk/dist/cli.js');

async function scratch() {
  const dir = await mkdtemp(join(tmpdir(), 'tracedojo-scan-'));
  const file = join(dir, 'state.json');
  execFileSync(process.execPath, [stateScript, 'reset'], {
    env: { ...process.env, STATE_FILE: file },
  });
  return { dir, file };
}

function config(
  era: keyof typeof servers,
  file: string,
  extra: Record<string, unknown> = {},
  buggy = false,
) {
  return parseServerConfig({
    schemaVersion: 'server/1',
    id: 'payments',
    server: {
      command: [process.execPath, servers[era]],
      env: { STATE_FILE: file, ...(buggy ? { BUGGY: '1' } : {}) },
    },
    timeoutMs: 3000,
    ...extra,
  });
}

const probe = (file: string) => ({
  probe: [process.execPath, stateScript, 'probe'],
  env: { STATE_FILE: file },
});

const find = (
  cases: Awaited<ReturnType<typeof scanServer>>['cases'],
  tool: string,
  name: string,
) => {
  const found = cases.find((c) => c.tool === tool && c.case === name);
  assert.ok(found, `no case ${tool} ${name} in ${cases.map((c) => `${c.tool} ${c.case}`).join('; ')}`);
  return found;
};

test('scan builds bad inputs from an inputSchema', () => {
  const cases = scanCases({
    name: 'charge',
    inputSchema: {
      type: 'object',
      properties: {
        customerId: { type: 'string', minLength: 3 },
        amount: { type: 'integer', minimum: 1, maximum: 100 },
        currency: { type: 'string', enum: ['usd', 'eur'] },
      },
      required: ['customerId', 'amount'],
      additionalProperties: false,
    },
  });
  const byName = Object.fromEntries(cases.map((c) => [c.case, c.arguments]));
  assert.deepEqual(byName['missing required field customerId'], { amount: 1 });
  assert.deepEqual(byName['missing required field amount'], { customerId: 'xxx' });
  assert.deepEqual(byName['wrong type amount'], { customerId: 'xxx', amount: 'not-a-number' });
  assert.deepEqual(byName['wrong type customerId'], { customerId: 12345, amount: 1 });
  assert.deepEqual(byName['enum violation currency'], {
    customerId: 'xxx',
    amount: 1,
    currency: 'not-in-enum',
  });
  assert.deepEqual(byName['extra field'], {
    customerId: 'xxx',
    amount: 1,
    tracedojo_extra_field: true,
  });
  assert.deepEqual(byName['below minimum amount'], { customerId: 'xxx', amount: 0 });
  assert.deepEqual(byName['above maximum amount'], { customerId: 'xxx', amount: 101 });
  assert.deepEqual(byName['shorter than minLength customerId'], { customerId: 'xx', amount: 1 });
  // No extra-field case without additionalProperties: false.
  const open = scanCases({
    name: 'open',
    inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
  });
  assert.ok(!open.some((c) => c.case === 'extra field'));
});

for (const era of ['legacy', 'modern'] as const) {
  test(`scan passes read-only tools on the fixed ${era} server and skips write tools`, async () => {
    const { dir, file } = await scratch();
    try {
      const report = await scanServer(config(era, file));
      assert.equal(report.server.era, era);
      assert.equal(report.server.name, 'payments');
      const failed = report.cases.filter((c) => c.verdict !== 'pass');
      assert.deepEqual(failed, []);
      const tools = new Set(report.cases.map((c) => c.tool));
      for (const tool of ['audit_ping', 'crash_on_bad_type', 'list_charges'])
        assert.ok(tools.has(tool), tool);
      assert.ok(!tools.has('charge') && !tools.has('refund'));
      assert.deepEqual(report.skipped.map((s) => s.tool).sort(), ['charge', 'refund']);
      const unknownTool = report.cases.find((c) => c.case === 'unknown tool');
      assert.ok(unknownTool && unknownTool.verdict === 'pass');
      const unknownMethod = report.cases.find((c) => c.case === 'unknown method');
      assert.ok(unknownMethod && unknownMethod.verdict === 'pass');
      assert.match(unknownMethod.reason, /-32601/);
      const missing = find(report.cases, 'crash_on_bad_type', 'missing required field count');
      assert.ok(missing.sent && JSON.stringify(missing.sent).includes('"arguments":{}'));
      assert.ok(missing.reply);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test(`scan catches a crash on bad input on the buggy ${era} server and keeps going`, async () => {
    const { dir, file } = await scratch();
    try {
      const report = await scanServer(config(era, file, {}, true));
      const crash = find(report.cases, 'crash_on_bad_type', 'wrong type count');
      assert.equal(crash.verdict, 'fail');
      assert.match(crash.reason, /^crash: .*exited with code 1/);
      assert.equal(crash.reply, undefined);
      assert.ok(crash.sent);
      // The scan restarts the server, so later tools still get checked.
      assert.equal(find(report.cases, 'list_charges', 'extra field').verdict, 'pass');
      assert.equal(report.cases.find((c) => c.case === 'unknown method')?.verdict, 'pass');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}

test('scan catches a write on rejected input only with allowWrites and a probe', async () => {
  const { dir, file } = await scratch();
  try {
    const withProbe = await scanServer(
      config('legacy', file, { allowWrites: true, state: probe(file) }, true),
    );
    const wrote = find(withProbe.cases, 'refund', 'missing required field amount');
    assert.equal(wrote.verdict, 'fail');
    assert.match(wrote.reason, /^wrote on rejected input: /);
    assert.deepEqual((wrote.stateBefore as { refunds: unknown[] }).refunds.length + 1,
      (wrote.stateAfter as { refunds: unknown[] }).refunds.length);

    // Without a probe nothing can see the write: the refund cases pass on the reply alone.
    const noProbe = await scanServer(config('legacy', file, { allowWrites: true }, true));
    assert.equal(find(noProbe.cases, 'refund', 'missing required field amount').verdict, 'pass');

    // Without allowWrites, refund is never called.
    const before = JSON.parse(await readFile(file, 'utf8'));
    const safe = await scanServer(config('legacy', file, { state: probe(file) }, true));
    assert.ok(!safe.cases.some((c) => c.tool === 'refund'));
    // No charge or refund was written. (The buggy read-only audit_ping still bumps audit; that case fails.)
    const now = JSON.parse(await readFile(file, 'utf8'));
    assert.deepEqual([now.charges, now.refunds], [before.charges, before.refunds]);
    assert.equal(find(safe.cases, 'audit_ping', 'valid input').verdict, 'fail');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('scan passes write tools on the fixed server with a probe', async () => {
  const { dir, file } = await scratch();
  try {
    const report = await scanServer(
      config('modern', file, { allowWrites: true, state: probe(file) }),
    );
    assert.deepEqual(report.cases.filter((c) => c.verdict !== 'pass'), []);
    const refund = find(report.cases, 'refund', 'below minimum amount');
    assert.deepEqual(refund.stateBefore, refund.stateAfter);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('scan flags accepted bad input and a hang', async () => {
  const { dir, file } = await scratch();
  try {
    // Declare a schema the server does not enforce: the fixture ignores maximum.
    const script = join(dir, 'lenient.mjs');
    await writeFile(
      script,
      `import { createInterface } from 'node:readline';
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
const tools = [
  { name: 'echo', inputSchema: { type: 'object', properties: { n: { type: 'integer', maximum: 5 } }, required: ['n'] }, annotations: { readOnlyHint: true } },
  { name: 'stall', inputSchema: { type: 'object', properties: { n: { type: 'integer' } }, required: ['n'] }, annotations: { readOnlyHint: true } },
];
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === 'initialize') return send({ jsonrpc: '2.0', id, result: { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'lenient' } } });
  if (method === 'tools/list') return send({ jsonrpc: '2.0', id, result: { tools } });
  if (method === 'tools/call' && params.name === 'echo') return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'ok' }] } });
  if (method === 'tools/call' && params.name === 'stall') return;
  send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
});
`,
    );
    const report = await scanServer(
      parseServerConfig({
        schemaVersion: 'server/1',
        id: 'lenient',
        server: { command: [process.execPath, script] },
        timeoutMs: 300,
      }),
    );
    const accepted = find(report.cases, 'echo', 'above maximum n');
    assert.equal(accepted.verdict, 'fail');
    assert.equal(
      accepted.reason,
      'accepted bad input: the server returned a success result for the "above maximum n" input.',
    );
    const hang = find(report.cases, 'stall', 'wrong type n');
    assert.equal(hang.verdict, 'fail');
    assert.match(hang.reason, /^hang: no reply within 300 ms/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

const run = (args: string[], env: NodeJS.ProcessEnv = {}) =>
  new Promise<{ code: number | null; out: string; err: string }>((done) => {
    const child = execFile(
      process.execPath,
      [cli, ...args],
      { env: { ...process.env, ...env } },
      (_error, stdout, stderr) => done({ code: child.exitCode, out: stdout, err: stderr }),
    );
  });

test('tracedojo server scan runs from a config, a command or a URL', async () => {
  const { dir, file } = await scratch();
  let http: ReturnType<typeof spawn> | undefined;
  try {
    // Config file: relative probe cwd and server command read against the config's folder.
    const path = join(dir, 'server.json');
    await writeFile(
      path,
      JSON.stringify({
        schemaVersion: 'server/1',
        id: 'payments',
        server: { command: [process.execPath, servers.legacy], env: { STATE_FILE: file, BUGGY: '1' } },
        allowWrites: true,
        state: { probe: [process.execPath, stateScript, 'probe'], env: { STATE_FILE: file } },
        timeoutMs: 3000,
      }),
    );
    const out = join(dir, 'report.json');
    const fromConfig = await run(['server', 'scan', path, '--out', out]);
    assert.equal(fromConfig.code, 1, fromConfig.err);
    assert.match(fromConfig.out, /FAIL\s+scan crash_on_bad_type wrong type count/);
    assert.match(fromConfig.out, /crash: /);
    assert.match(fromConfig.out, /wrote on rejected input: /);
    const saved = JSON.parse(await readFile(out, 'utf8'));
    assert.equal(saved.schemaVersion, 'server-report/1');
    assert.equal(saved.id, 'payments');

    // Quick start with no config: read-only tools only, writes skipped.
    const quick = await run(['server', 'scan', '--', process.execPath, servers.modern], {
      STATE_FILE: file,
    });
    assert.equal(quick.code, 0, quick.err + quick.out);
    assert.match(quick.out, /PASS\s+scan list_charges/);
    assert.match(quick.out, /Skipped write tools .*charge, refund/);
    // There is no config to edit yet, so the hint says to write one.
    assert.match(quick.out, /write a config with "allowWrites": true/);
    assert.doesNotMatch(quick.out, /set "allowWrites"/);

    // --url against the HTTP fixture.
    http = spawn(process.execPath, [servers.modern, '--http', '0'], {
      env: { ...process.env, STATE_FILE: file },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const url = await new Promise<string>((done) => {
      let text = '';
      http!.stdout!.on('data', (chunk: Buffer) => {
        text += chunk.toString();
        const match = /listening (http:\S+)/.exec(text);
        if (match) done(match[1]!);
      });
    });
    const remote = await run(['server', 'scan', '--url', url]);
    assert.equal(remote.code, 0, remote.err + remote.out);
    assert.match(remote.out, /\(modern, 2026-07-28\)/);

    const bad = await run(['server', 'scan']);
    assert.equal(bad.code, 2);

    // A server that cannot be reached is a setup error, as for server retry.
    const gone = await run(['server', 'scan', '--url', 'http://127.0.0.1:9/mcp']);
    assert.equal(gone.code, 2, gone.err + gone.out);
    assert.match(bad.err, /tracedojo server scan/);
  } finally {
    http?.kill();
    await rm(dir, { recursive: true, force: true });
  }
});

test('tracedojo server scan exits 2 and stops the server when it never answers', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tracedojo-silent-'));
  try {
    const pidFile = join(dir, 'pid');
    const path = join(dir, 'server.json');
    await writeFile(
      path,
      JSON.stringify({
        schemaVersion: 'server/1',
        id: 'silent',
        server: { command: [process.execPath, join(fixtures, 'silent-server.mjs')], env: { PID_FILE: pidFile } },
        timeoutMs: 400,
      }),
    );
    const started = Date.now();
    const result = await Promise.race([
      run(['server', 'scan', path]),
      new Promise<undefined>((done) => setTimeout(done, 8000)),
    ]);
    assert.ok(result, 'tracedojo server scan did not exit');
    assert.equal(result.code, 2, result.err + result.out);
    assert.match(result.err, /did not complete initialize/);
    // Discover (400 ms) and initialize (400 ms), plus the stop and node start-up.
    assert.ok(Date.now() - started < 5000, `took ${Date.now() - started} ms`);
    const pid = Number(await readFile(pidFile, 'utf8'));
    assert.throws(() => process.kill(pid, 0));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('scan counts only a real rejection of the input as a pass', async (t) => {
  const { createServer } = await import('node:http');
  let mode = '';
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      const { id, method, params } = JSON.parse(body);
      const reply = (status: number, message?: object, headers: Record<string, string> = {}) => {
        response.writeHead(status, { ...(message ? { 'content-type': 'application/json' } : {}), ...headers });
        response.end(message ? JSON.stringify({ jsonrpc: '2.0', id, ...message }) : undefined);
      };
      if (method === 'server/discover') return reply(400);
      if (method === 'initialize')
        return reply(200, { result: { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'refuser' } } });
      if (id === undefined) return reply(202);
      if (method === 'tools/list')
        return reply(200, {
          result: {
            tools: [{ name: 'echo', inputSchema: { type: 'object', properties: { n: { type: 'integer' } }, required: ['n'] }, annotations: { readOnlyHint: true } }],
          },
        });
      if (method !== 'tools/call') return reply(404, { error: { code: -32601, message: 'Method not found' } });
      if (mode === 'auth') return reply(401, { error: { code: -32001, message: 'Unauthorized' } });
      if (mode === 'rate') return reply(429);
      if (mode === 'forbidden') return reply(403);
      if (mode === 'header') return reply(400, { error: { code: -32020, message: 'Header mismatch' } });
      if (mode === 'no-method') return reply(200, { error: { code: -32601, message: 'Method not found' } });
      // A genuine validator: an integer n is the valid input it accepts.
      if (Number.isInteger(params?.arguments?.n)) return reply(200, { result: { content: [{ type: 'text', text: 'ok' }] } });
      return reply(200, { error: { code: -32602, message: 'Invalid params: n is required' } });
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`;
  const scan = async (next: string) => {
    mode = next;
    return scanServer(
      parseServerConfig({ schemaVersion: 'server/1', id: 'refuser', server: { url }, timeoutMs: 2000 }),
    );
  };

  const genuine = await scan('invalid');
  assert.equal(find(genuine.cases, 'echo', 'missing required field n').verdict, 'pass');
  assert.equal(find(genuine.cases, '(server)', 'unknown method').verdict, 'pass');

  for (const [next, reason] of [
    ['auth', /^the server refused for an unrelated reason: HTTP 401/],
    ['rate', /^the server refused for an unrelated reason: HTTP 429/],
    ['forbidden', /^the server refused for an unrelated reason: HTTP 403/],
    ['header', /^the server refused for an unrelated reason: error -32020/],
    ['no-method', /^the server refused for an unrelated reason: error -32601/],
  ] as const) {
    const report = await scan(next);
    const missing = find(report.cases, 'echo', 'missing required field n');
    assert.equal(missing.verdict, 'inconclusive', `${next}: ${missing.reason}`);
    assert.match(missing.reason, reason);
    // The unknown method case still passes on its -32601.
    assert.equal(find(report.cases, '(server)', 'unknown method').verdict, 'pass');
  }
});

for (const era of ['legacy', 'modern'] as const)
  test(`with a state probe, scan catches a read-only tool that writes on the ${era} server`, async () => {
    const { dir, file } = await scratch();
    try {
      // No allowWrites and no tool declarations: audit_ping is read-only by its readOnlyHint.
      const buggy = await scanServer(config(era, file, { state: probe(file) }, true));
      const ping = find(buggy.cases, 'audit_ping', 'valid input');
      assert.equal(ping.verdict, 'fail');
      assert.match(ping.reason, /^read-only tool changed state: /);
      assert.equal((ping.stateBefore as { audit: number }).audit + 1, (ping.stateAfter as { audit: number }).audit);

      const fixed = await scanServer(config(era, file, { state: probe(file) }));
      assert.deepEqual(fixed.cases.filter((c) => c.verdict !== 'pass'), []);
      assert.equal(find(fixed.cases, 'audit_ping', 'valid input').verdict, 'pass');
      assert.ok(find(fixed.cases, 'list_charges', 'extra field').stateBefore);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

const lax = join(fixtures, 'lax-server.mjs');
const laxConfig = (extra: Record<string, unknown> = {}, env: Record<string, string> = {}) =>
  parseServerConfig({
    schemaVersion: 'server/1',
    id: 'lax',
    server: { command: [process.execPath, lax], env },
    timeoutMs: 3000,
    ...extra,
  });

test('scan marks a read-only tool inconclusive when it refuses the base input', async () => {
  // lax checks only that email has an @. The base input's email is "x", so
  // every bad limit was refused for the email, never for the limit.
  const report = await scanServer(laxConfig());
  const lookup = report.cases.filter((c) => c.tool === 'lookup');
  assert.ok(lookup.length >= 4);
  for (const c of lookup) {
    assert.equal(c.verdict, 'inconclusive', `${c.case}: ${c.reason}`);
    assert.match(c.reason, /^could not build a valid input: lookup refused the base input .*bad email/);
  }
});

test('scan notes schema keywords the base input does not follow on write tools it does not call validly', async () => {
  const report = await scanServer(laxConfig({ allowWrites: true }, { READ_ONLY: '0' }));
  const passed = report.cases.filter((c) => c.tool === 'lookup' && c.verdict === 'pass');
  assert.ok(passed.length > 0);
  for (const c of passed) assert.match(c.reason, /Note: the schema uses format, /);
  assert.ok(!report.cases.some((c) => c.tool === 'lookup' && c.case === 'valid input'));
});

test('scan exits 3 and says so when no listed tool was scanned', async () => {
  const { dir } = await scratch();
  try {
    const path = join(dir, 'server.json');
    await writeFile(
      path,
      JSON.stringify({
        schemaVersion: 'server/1',
        id: 'lax',
        server: { command: [process.execPath, lax], env: { READ_ONLY: '0' } },
      }),
    );
    const result = await run(['server', 'scan', path]);
    assert.equal(result.code, 3, result.out + result.err);
    assert.match(result.out, /No listed tool was scanned: 1 skipped\./);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('scan runs state.reset once before scanning when it is configured', async () => {
  const { dir, file } = await scratch();
  try {
    const count = join(dir, 'resets');
    const reset = join(dir, 'reset.mjs');
    await writeFile(
      reset,
      `import { appendFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
appendFileSync(${JSON.stringify(count)}, 'x');
execFileSync(process.execPath, [${JSON.stringify(stateScript)}, 'reset'], { stdio: 'inherit' });
`,
    );
    // Leftovers from an earlier run that the reset must clear before the first case.
    const dirty = JSON.parse(await readFile(file, 'utf8'));
    dirty.charges.push({ id: 'ch_old', customerId: 'cus_9', amount: 1, currency: 'usd' });
    await writeFile(file, JSON.stringify(dirty));
    const report = await scanServer(
      config('legacy', file, { state: { ...probe(file), reset: [process.execPath, reset] } }),
    );
    assert.equal(await readFile(count, 'utf8'), 'x');
    const first = report.cases[0]!;
    assert.deepEqual((first.stateBefore as { charges: unknown[] }).charges, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the CLI exits promptly when an HTTP server never answers the session DELETE', async (t) => {
  const { createServer } = await import('node:http');
  // A legacy HTTP server with sessions whose DELETE never gets an answer.
  const server = createServer((request, response) => {
    if (request.method === 'DELETE') return;
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      const m = JSON.parse(body);
      const send = (status: number, o?: object) => {
        response.writeHead(status, { 'content-type': 'application/json', 'mcp-session-id': 's1' });
        response.end(o ? JSON.stringify(o) : undefined);
      };
      if (m.method === 'server/discover') return send(400, { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'no session' } });
      if (m.id === undefined) return send(202);
      if (m.method === 'initialize')
        return send(200, { jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-11-25', capabilities: {}, serverInfo: { name: 'h', version: '1' } } });
      if (m.method === 'tools/list') return send(200, { jsonrpc: '2.0', id: m.id, result: { tools: [] } });
      send(200, { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Method not found' } });
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`;
  const started = Date.now();
  const result = await Promise.race([
    run(['server', 'scan', '--url', url]),
    new Promise<undefined>((done) => setTimeout(done, 10000).unref()),
  ]);
  assert.ok(result, 'the CLI was still running after 10 seconds');
  assert.equal(result.code, 3, result.out + result.err);
  assert.ok(Date.now() - started < 8000);
});

test('server scan and retry create the --out folder and never overwrite a saved report', async () => {
  const { dir, file } = await scratch();
  try {
    const path = join(dir, 'server.json');
    await writeFile(
      path,
      JSON.stringify({
        schemaVersion: 'server/1',
        id: 'payments',
        server: { command: [process.execPath, servers.legacy], env: { STATE_FILE: file } },
        state: { reset: [process.execPath, stateScript, 'reset'], ...probe(file) },
        retry: { tools: { charge: { arguments: { customerId: 'cus_1', amount: 500, currency: 'usd', idempotencyKey: 'k' } } } },
        timeoutMs: 3000,
      }),
    );
    for (const command of ['scan', 'retry']) {
      const out = join(dir, 'nested', command, 'report.json');
      const first = await run(['server', command, path, '--out', out]);
      assert.equal(first.code, 0, first.out + first.err);
      const saved = await readFile(out, 'utf8');
      assert.equal(JSON.parse(saved).schemaVersion, 'server-report/1');
      const again = await run(['server', command, path, '--out', out]);
      assert.equal(again.code, 2, again.out + again.err);
      assert.match(again.err, /already exists, and TraceDojo never overwrites a saved report/);
      // Refused before anything ran: no report printed, the old file kept.
      assert.doesNotMatch(again.out, /passed/);
      assert.equal(await readFile(out, 'utf8'), saved);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('after a crash takes an HTTP server down, later cases are inconclusive, not more crashes', async (t) => {
  // TraceDojo did not start an HTTP server, so it cannot bring it back. On the
  // 2026-07-28 spec there is no handshake to notice it is gone.
  const { dir, file } = await scratch();
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const era of ['legacy', 'modern'] as const) {
    const child = spawn(process.execPath, [servers[era], '--http', '0'], {
      env: { ...process.env, STATE_FILE: file, BUGGY: '1' },
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    t.after(() => child.kill());
    const url = await new Promise<string>((done, fail) => {
      let text = '';
      child.stdout!.on('data', (chunk: Buffer) => {
        text += chunk.toString();
        const match = /listening (http:\S+)/.exec(text);
        if (match) done(match[1]!);
      });
      child.once('exit', () => fail(new Error('fixture exited')));
    });
    const report = await scanServer(
      parseServerConfig({ schemaVersion: 'server/1', id: 'payments', server: { url }, timeoutMs: 3000 }),
    );
    const crashes = report.cases.filter((c) => /^crash: /.test(c.reason));
    assert.equal(crashes.length, 1, `${era}: ${crashes.map((c) => c.case).join('; ')}`);
    const after = report.cases.slice(report.cases.indexOf(crashes[0]!) + 1);
    assert.ok(after.length > 0);
    for (const c of after) {
      assert.equal(c.verdict, 'inconclusive', `${era} ${c.tool} ${c.case}: ${c.reason}`);
      assert.match(c.reason, /TraceDojo did not start this server, so start it again and rerun/);
    }
  }
});

test('the scan output says a repeated reason once', async () => {
  const { formatServerReport } = await import('../packages/sdk/src/server/report.js');
  // lax refuses the base input, so every lookup case has the same reason.
  const report = await scanServer(laxConfig());
  const text = formatServerReport(report);
  assert.equal(text.match(/could not build a valid input/g)?.length, 1, text);
  assert.ok(text.includes('  Same reason as the case above.'), text);
  // The saved report still carries the reason on every case.
  for (const c of report.cases.filter((c) => c.tool === 'lookup'))
    assert.match(c.reason, /^could not build a valid input/);
});

test('scan.tools arguments give a tool a valid input to break', async () => {
  // lax needs a real email. With one, its limit cases mean something:
  // it accepts any limit, and it does refuse a bad email.
  const report = await scanServer(
    laxConfig({ scan: { tools: { lookup: { arguments: { email: 'a@b.co', limit: 5 } } } } }),
  );
  const above = find(report.cases, 'lookup', 'above maximum limit');
  assert.equal(above.verdict, 'fail', above.reason);
  assert.match(above.reason, /^accepted bad input: /);
  assert.deepEqual((above.sent as { params: { arguments: unknown } }).params.arguments, { email: 'a@b.co', limit: 11 });
  assert.equal(find(report.cases, 'lookup', 'wrong type email').verdict, 'pass');
  assert.equal(find(report.cases, 'lookup', 'missing required field email').verdict, 'pass');
  assert.ok(!report.cases.some((c) => c.verdict === 'inconclusive'));

  // Without them, the refusal says where to put a valid input.
  const bare = await scanServer(laxConfig());
  assert.match(
    find(bare.cases, 'lookup', 'wrong type email').reason,
    /Give lookup a valid input in "scan": \{ "tools": \{ "lookup": \{ "arguments": \{\.\.\.\} \} \} \}\.$/,
  );
  // Arguments for a tool the server does not list are a config mistake.
  await assert.rejects(
    scanServer(laxConfig({ scan: { tools: { nope: { arguments: {} } } } })),
    /scan\.tools names nope, which the server does not list/,
  );
});

test('scanCases keeps optional arguments you give and only drops required fields', () => {
  const cases = scanCases(
    {
      name: 'read',
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string' }, head: { type: 'integer', minimum: 1 } },
        required: ['path'],
      },
    },
    { path: '/tmp/a.txt', head: 3 },
  );
  const by = Object.fromEntries(cases.map((c) => [c.case, c.arguments]));
  assert.deepEqual(by['missing required field path'], { head: 3 });
  assert.ok(!('missing required field head' in by));
  assert.deepEqual(by['below minimum head'], { path: '/tmp/a.txt', head: 0 });
  assert.deepEqual(by['wrong type path'], { path: 12345, head: 3 });
});

test('a valid call that outlasts timeoutMs is inconclusive, not a hang', async () => {
  const { dir } = await scratch();
  try {
    const script = join(dir, 'slow.mjs');
    await writeFile(
      script,
      `import { createInterface } from 'node:readline';
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
const tools = [{ name: 'report', inputSchema: { type: 'object', properties: { n: { type: 'integer' } }, required: ['n'] }, annotations: { readOnlyHint: true } }];
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === 'initialize') return send({ jsonrpc: '2.0', id, result: { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'slow' } } });
  if (method === 'tools/list') return send({ jsonrpc: '2.0', id, result: { tools } });
  if (method === 'tools/call' && params.name === 'report') {
    if (!Number.isInteger(params.arguments?.n)) return send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: 'n must be an integer' }] } });
    return void setTimeout(() => send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'done' }] } }), 900);
  }
  send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
});
`,
    );
    const report = await scanServer(
      parseServerConfig({ schemaVersion: 'server/1', id: 'slow', server: { command: [process.execPath, script] }, timeoutMs: 300 }),
    );
    const valid = find(report.cases, 'report', 'valid input');
    assert.equal(valid.verdict, 'inconclusive', valid.reason);
    assert.equal(
      valid.reason,
      'the valid call got no reply within 300 ms. If report is slow by design, raise "timeoutMs" and run again.',
    );
    assert.ok(!report.cases.some((c) => c.verdict === 'fail'), JSON.stringify(report.cases.map((c) => [c.case, c.verdict])));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
