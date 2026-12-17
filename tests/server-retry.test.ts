// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { parseServerConfig } from '../packages/sdk/src/server/config.js';
import { compareStates, differenceSentence, runRetryCheck } from '../packages/sdk/src/server/retry.js';
import type { ServerReport } from '../packages/sdk/src/server/report.js';

const fixtures = resolve('tests/fixtures/server');
const servers = {
  legacy: join(fixtures, 'payments-server.mjs'),
  modern: join(fixtures, 'discover-server.mjs'),
} as const;
const stateScript = join(fixtures, 'state.mjs');
const cli = resolve('packages/sdk/dist/cli.js');

const chargeArgs = { customerId: 'cus_1', amount: 500, currency: 'usd', idempotencyKey: 'order_1' };

async function scratch(t: { after(fn: () => Promise<void>): void }) {
  const dir = await mkdtemp(join(tmpdir(), 'tracedojo-retry-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, file: join(dir, 'state.json') };
}

/** Start a fixture in HTTP mode on a free port; resolves with its URL. */
async function startHttp(
  t: { after(fn: () => void): void },
  script: string,
  env: Record<string, string>,
  args: string[] = [],
) {
  const child = spawn(process.execPath, [script, ...args, '--http', '0'], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  t.after(() => child.kill());
  return new Promise<string>((done, fail) => {
    let text = '';
    child.stdout!.on('data', (chunk: Buffer) => {
      text += chunk.toString();
      const match = /listening (http:\S+)/.exec(text);
      if (match) done(match[1]!);
    });
    child.once('exit', () => fail(new Error('fixture exited')));
  });
}

function config(
  file: string,
  server: object,
  extra: { probe?: string[]; ignore?: string[]; state?: false } = {},
) {
  return parseServerConfig({
    schemaVersion: 'server/1',
    id: 'payments',
    server,
    timeoutMs: 5000,
    ...(extra.state === false
      ? {}
      : {
          state: {
            reset: [process.execPath, stateScript, 'reset'],
            probe: extra.probe ?? [process.execPath, stateScript, 'probe'],
            env: { STATE_FILE: file },
          },
        }),
    retry: {
      tools: {
        charge: { arguments: chargeArgs, ...(extra.ignore ? { ignore: extra.ignore } : {}) },
      },
    },
  });
}

const byCase = (report: ServerReport) =>
  Object.fromEntries(report.cases.map((c) => [c.case, c]));

for (const era of ['legacy', 'modern'] as const)
  for (const mode of ['stdio', 'http'] as const)
    test(`retry check catches a double charge on the ${era} fixture over ${mode}`, async (t) => {
      for (const buggy of [true, false]) {
        const { dir, file } = await scratch(t);
        const env = { STATE_FILE: file, ...(buggy ? { BUGGY: '1' } : {}) };
        const server =
          mode === 'stdio'
            ? { command: [process.execPath, servers[era]], env }
            : { url: await startHttp(t, servers[era], env) };
        const report = await runRetryCheck(config(file, server), { baseDir: dir });
        assert.equal(report.server.era, era);
        const cases = byCase(report);
        assert.deepEqual(Object.keys(cases), ['lost reply', 'dropped connection']);
        if (buggy) {
          assert.equal(cases['lost reply']!.verdict, 'fail');
          assert.equal(
            cases['lost reply']!.reason,
            'After one call /charges had 1 item. After a lost reply and a retry it had 2.',
          );
          assert.equal(cases['dropped connection']!.verdict, 'fail');
          assert.equal(
            cases['dropped connection']!.reason,
            'After one call /charges had 1 item. After a dropped connection and a retry it had 2.',
          );
        } else {
          for (const c of report.cases) assert.equal(c.verdict, 'pass', c.reason);
          assert.equal(
            cases['lost reply']!.reason,
            'After one call and after a lost reply and a retry, /charges had 1 item. All 4 values checked matched (array lengths and numbers). The probe showed: audit, charges, refunds. A write anywhere else is not seen.',
          );
        }
        // Each case keeps the evidence: the states compared and the exact messages.
        const lost = cases['lost reply']!;
        assert.ok(lost.stateBefore && lost.stateAfter && lost.sent && lost.reply);
      }
    });

test('without a state probe the retry check is inconclusive and exits 3', async (t) => {
  const { dir, file } = await scratch(t);
  const report = await runRetryCheck(
    config(file, { command: [process.execPath, servers.legacy], env: { STATE_FILE: file } }, { state: false }),
    { baseDir: dir },
  );
  assert.ok(report.cases.length > 0);
  for (const c of report.cases) {
    assert.equal(c.verdict, 'inconclusive');
    assert.match(c.reason, /state\.probe/);
  }

  const path = join(dir, 'server.json');
  await writeFile(
    path,
    JSON.stringify({
      schemaVersion: 'server/1',
      id: 'payments',
      server: { command: [process.execPath, servers.legacy], env: { STATE_FILE: file } },
      retry: { tools: { charge: { arguments: chargeArgs } } },
    }),
  );
  const { code, out } = await runCli(['server', 'retry', path]);
  assert.equal(code, 3, out);
  assert.match(out, /INCONCLUSIVE/);
});

test('ignore paths keep random ids and timestamps from raising false alarms', async (t) => {
  const { dir, file } = await scratch(t);
  // A probe that stamps every read with fresh numbers, like createdAt columns.
  const noisy = join(dir, 'noisy-probe.mjs');
  await writeFile(
    noisy,
    `import { execFileSync } from 'node:child_process';
const state = JSON.parse(execFileSync(process.execPath, [${JSON.stringify(stateScript)}, 'probe'], { encoding: 'utf8' }));
state.charges = state.charges.map((c) => ({ ...c, createdAt: Date.now() + Math.random() }));
state.probedAt = Date.now() + Math.random();
process.stdout.write(JSON.stringify(state));
`,
  );
  const server = { command: [process.execPath, servers.legacy], env: { STATE_FILE: file } };
  const probe = [process.execPath, noisy];

  const noisyReport = await runRetryCheck(config(file, server, { probe }), { baseDir: dir });
  assert.ok(noisyReport.cases.every((c) => c.verdict === 'fail'));
  assert.match(noisyReport.cases[0]!.reason, /\/probedAt|createdAt/);

  const quiet = await runRetryCheck(
    config(file, server, { probe, ignore: ['/probedAt', '/charges/*/createdAt'] }),
    { baseDir: dir },
  );
  for (const c of quiet.cases) assert.equal(c.verdict, 'pass', c.reason);

  // Ignoring noise does not hide the real bug.
  const buggy = await runRetryCheck(
    config(
      file,
      { ...server, env: { ...server.env, BUGGY: '1' } },
      { probe, ignore: ['/probedAt', '/charges/*/createdAt'] },
    ),
    { baseDir: dir },
  );
  assert.ok(buggy.cases.every((c) => c.verdict === 'fail'));
  assert.match(buggy.cases[0]!.reason, /\/charges had 1 item/);
});

test('a call that changes nothing the probe shows is inconclusive, not a pass', async (t) => {
  const { dir, file } = await scratch(t);
  const input = config(file, { command: [process.execPath, servers.legacy], env: { STATE_FILE: file } });
  input.retry = { tools: { list_charges: { arguments: {} } } };
  const report = await runRetryCheck(input, { baseDir: dir });
  for (const c of report.cases) {
    assert.equal(c.verdict, 'inconclusive');
    assert.match(c.reason, /changed nothing/);
  }
});

test('a first call that fails makes the tool inconclusive', async (t) => {
  const { dir, file } = await scratch(t);
  const input = config(file, { command: [process.execPath, servers.legacy], env: { STATE_FILE: file } });
  input.retry = { tools: { charge: { arguments: { amount: 'lots' } } } };
  const report = await runRetryCheck(input, { baseDir: dir });
  assert.equal(report.cases.length, 1);
  assert.equal(report.cases[0]!.case, 'once');
  assert.equal(report.cases[0]!.verdict, 'inconclusive');
  assert.match(report.cases[0]!.reason, /Invalid arguments/);
});

test('compareStates checks array lengths and numbers, skips ignore paths, and compares listed paths in full', () => {
  const once = { charges: [{ id: 'ch_a', amount: 5, status: 'paid' }], total: 5, note: 'x' };
  const same = { charges: [{ id: 'ch_b', amount: 5, status: 'paid' }], total: 5, note: 'y' };
  assert.deepEqual(compareStates(once, same, {}).differences, []);
  assert.equal(compareStates(once, same, {}).checked, 3);

  const doubled = { charges: [once.charges[0], once.charges[0]], total: 10, note: 'x' };
  const result = compareStates(once, doubled, {});
  assert.deepEqual(
    result.differences.map((d) => d.pointer),
    // Counts first, then the rest in document order.
    ['/charges', '/charges/1/amount', '/total'],
  );

  const refunded = { ...once, charges: [{ ...once.charges[0], status: 'refunded' }] };
  assert.deepEqual(compareStates(once, refunded, {}).differences, []);
  assert.deepEqual(
    compareStates(once, refunded, { compare: ['/charges/*/status'] }).differences,
    [{ pointer: '/charges/0/status', kind: 'value', once: 'paid', after: 'refunded' }],
  );
  assert.deepEqual(
    compareStates(once, { ...once, total: 6 }, { ignore: ['/total'] }).differences,
    [],
  );
  // Keys with / and ~ use JSON pointer escapes.
  assert.deepEqual(
    compareStates({ 'a/b': 1, 'c~d': ['x'] }, { 'a/b': 2, 'c~d': [] }, {}).differences.map(
      (d) => d.pointer,
    ),
    ['/c~0d', '/a~1b'],
  );
});

function runCli(args: string[]) {
  return new Promise<{ code: number | null; out: string; ms: number }>((done) => {
    const started = Date.now();
    const child = execFile(process.execPath, [cli, ...args], (_error, stdout, stderr) =>
      done({ code: child.exitCode, out: stdout + stderr, ms: Date.now() - started }),
    );
  });
}

test('tracedojo server retry exits 1 on a double charge and 0 when fixed', async (t) => {
  for (const buggy of [true, false]) {
    const { dir, file } = await scratch(t);
    const path = join(dir, 'server.json');
    await writeFile(
      path,
      JSON.stringify({
        schemaVersion: 'server/1',
        id: 'payments',
        server: {
          command: ['node', servers.legacy],
          env: { STATE_FILE: file, ...(buggy ? { BUGGY: '1' } : {}) },
        },
        state: {
          reset: ['node', stateScript, 'reset'],
          probe: ['node', stateScript, 'probe'],
          env: { STATE_FILE: 'state.json' },
        },
        retry: { tools: { charge: { arguments: chargeArgs } } },
      }),
    );
    const out = join(dir, 'report.json');
    const result = await runCli(['server', 'retry', path, '--out', out]);
    assert.equal(result.code, buggy ? 1 : 0, result.out);
    assert.match(result.out, buggy ? /it had 2\./ : /2 passed, 0 failed/);
    const saved = JSON.parse(await (await import('node:fs/promises')).readFile(out, 'utf8'));
    assert.equal(saved.schemaVersion, 'server-report/1');
  }
  const usage = await runCli(['server', 'retry']);
  assert.equal(usage.code, 2);
  assert.match(usage.out, /tracedojo server retry/);
  assert.match(usage.out, /https:\/\/tracedojo\.com\/docs#test-your-mcp-server/);
  assert.doesNotMatch(usage.out, /WORKFLOWS\.md/);
});

test('tracedojo server demo shows the double charge, then the fix, in under 10 seconds', async () => {
  const { code, out, ms } = await runCli(['server', 'demo']);
  assert.equal(code, 0, out);
  assert.ok(ms < 10_000, `took ${ms} ms`);
  const buggyAt = out.indexOf('After one call /charges had 1 item. After a lost reply and a retry it had 2.');
  const fixedAt = out.indexOf('exactly once');
  assert.ok(buggyAt > 0, out);
  assert.ok(fixedAt > buggyAt, out);
  assert.match(out, /FAIL/);
  assert.match(out, /2 passed, 0 failed/);
});

const slowReply = join(fixtures, 'slow-reply.mjs');
type Evidence = { firstReply?: { [key: string]: unknown }; stateReset?: { charges: unknown[] }; stateBeforeRetry?: { charges: unknown[] } };

for (const era of ['legacy', 'modern'] as const)
  for (const mode of ['stdio', 'http'] as const)
    test(`a dropped connection on the ${era} fixture over ${mode} closes before the reply comes`, async (t) => {
      const { dir, file } = await scratch(t);
      // The charge is written at once; its reply leaves 2 s later.
      const env = { STATE_FILE: file, REPLY_DELAY_MS: '2000' };
      const server =
        mode === 'stdio'
          ? { command: [process.execPath, slowReply, servers[era]], env }
          : { url: await startHttp(t, slowReply, env, [servers[era]]) };
      const input = config(file, server);
      input.timeoutMs = 5000;
      const report = await runRetryCheck(input, { baseDir: dir });
      const dropped = byCase(report)['dropped connection']! as ServerReport['cases'][number] & Evidence;
      assert.equal(dropped.verdict, 'pass', dropped.reason);
      // The client cut the connection before the reply: it holds no reply to the first call.
      assert.deepEqual(Object.keys(dropped.firstReply ?? {}), ['closed']);
      // The first call landed before the retry, and the reset state is in the report.
      assert.equal(dropped.stateReset?.charges.length, 0);
      assert.equal(dropped.stateBeforeRetry?.charges.length, 1);
      // A lost reply keeps the reply that was thrown away.
      const lost = byCase(report)['lost reply']! as ServerReport['cases'][number] & Evidence;
      assert.ok(lost.firstReply && 'result' in lost.firstReply, JSON.stringify(lost.firstReply));
    });

test('a dropped call that never lands is inconclusive, never a pass', async (t) => {
  const { dir, file } = await scratch(t);
  // A stdio server that applies a charge 300 ms after it reads it, and drops
  // pending work when its input ends, as a server that honours cancellation does.
  const script = join(dir, 'cancelling.mjs');
  await writeFile(
    script,
    `import { readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const file = process.env.STATE_FILE;
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
const tools = [{ name: 'charge', inputSchema: { type: 'object' } }];
process.stdin.on('end', () => process.exit(0));
createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === 'initialize') return send({ jsonrpc: '2.0', id, result: { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'cancelling' } } });
  if (method === 'tools/list') return send({ jsonrpc: '2.0', id, result: { tools } });
  if (method === 'tools/call') return setTimeout(() => {
    const state = JSON.parse(readFileSync(file, 'utf8'));
    if (!state.charges.some((c) => c.idempotencyKey === params.arguments.idempotencyKey))
      state.charges.push({ id: 'ch_' + (state.charges.length + 1), ...params.arguments });
    writeFileSync(file, JSON.stringify(state));
    send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'ok' }] } });
  }, 300);
  send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
});
`,
  );
  const input = config(file, { command: [process.execPath, script], env: { STATE_FILE: file } });
  input.timeoutMs = 1000;
  const report = await runRetryCheck(input, { baseDir: dir });
  const cases = byCase(report);
  assert.equal(cases['lost reply']!.verdict, 'pass', cases['lost reply']!.reason);
  assert.equal(cases['dropped connection']!.verdict, 'inconclusive');
  assert.match(cases['dropped connection']!.reason, /never showed in the state probe/);
});

test('each retry run starts from the reset state, after the old server has stopped', async (t) => {
  const { dir, file } = await scratch(t);
  const server = {
    command: [process.execPath, join(fixtures, 'dirty-exit.mjs'), servers.legacy],
    env: { STATE_FILE: file },
  };
  const report = await runRetryCheck(config(file, server), { baseDir: dir });
  // The dropped-connection run stops the server mid-run, so its stale write lands there; only the lost reply run is clean.
  assert.equal(byCase(report)['lost reply']!.verdict, 'pass', byCase(report)['lost reply']!.reason);
  for (const c of report.cases) {
    // The one-call state holds only the one charge, not the old server's stale one.
    assert.equal((c.stateBefore as { charges: unknown[] }).charges.length, 1, JSON.stringify(c.stateBefore));
  }
});

test('compareStates counts entries in maps keyed by generated ids instead of matching the ids', () => {
  const once = { charges: { ch_a1: { amount: 500, currency: 'usd' } }, total: 500 };
  const same = { charges: { ch_b2: { amount: 500, currency: 'usd' } }, total: 500 };
  assert.deepEqual(compareStates(once, same, {}).differences, []);

  const doubled = {
    charges: { ch_b2: { amount: 500, currency: 'usd' }, ch_c3: { amount: 500, currency: 'usd' } },
    total: 1000,
  };
  const result = compareStates(once, doubled, {});
  assert.deepEqual(result.differences[0], { pointer: '/charges', kind: 'size', once: 1, after: 2 });
  assert.equal(
    differenceSentence(result.differences[0]!, 'a lost reply'),
    'After one call /charges had 1 entry. After a lost reply and a retry it had 2.',
  );

  // Same number of entries, but a different amount, is still a difference.
  const changed = { charges: { ch_b2: { amount: 700, currency: 'usd' } }, total: 500 };
  assert.deepEqual(
    compareStates(once, changed, {}).differences.map((d) => d.pointer),
    ['/charges/*/amount'],
  );
  // ignore paths reach inside the entries.
  assert.deepEqual(compareStates(once, changed, { ignore: ['/charges/*/amount'] }).differences, []);
});

test('random ids as map keys raise no false alarm, and a real double charge in a map is caught', async (t) => {
  const { dir, file } = await scratch(t);
  // A probe that keys every charge by a fresh random id, as a database export might.
  const keyed = join(dir, 'keyed-probe.mjs');
  await writeFile(
    keyed,
    `import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
const state = JSON.parse(execFileSync(process.execPath, [${JSON.stringify(stateScript)}, 'probe'], { encoding: 'utf8' }));
state.charges = Object.fromEntries(state.charges.map((c) => ['ch_' + randomUUID(), c]));
process.stdout.write(JSON.stringify(state));
`,
  );
  const probe = [process.execPath, keyed];
  const server = { command: [process.execPath, servers.legacy], env: { STATE_FILE: file } };
  const fixed = await runRetryCheck(config(file, server, { probe }), { baseDir: dir });
  for (const c of fixed.cases) assert.equal(c.verdict, 'pass', c.reason);

  const buggy = await runRetryCheck(
    config(file, { ...server, env: { ...server.env, BUGGY: '1' } }, { probe }),
    { baseDir: dir },
  );
  for (const c of buggy.cases) {
    assert.equal(c.verdict, 'fail');
    assert.equal(
      c.reason,
      `After one call /charges had 1 entry. After ${c.case === 'lost reply' ? 'a lost reply' : 'a dropped connection'} and a retry it had 2.`,
    );
  }
});

test('a retry that is refused is inconclusive, never a pass', async (t) => {
  // The flaky server never dedupes, but its second call in one process fails
  // before writing. A refused retry leaves one charge, which proves nothing.
  const { dir, file } = await scratch(t);
  const input = config(file, {
    command: [process.execPath, join(fixtures, 'flaky-server.mjs')],
    env: { STATE_FILE: file },
  });
  input.retry = { tools: { charge: { arguments: {} } } };
  const cases = byCase(await runRetryCheck(input, { baseDir: dir }));
  assert.equal(cases['lost reply']!.verdict, 'inconclusive');
  assert.match(cases['lost reply']!.reason, /the retry was refused: error -32603: pool exhausted/);
  // A new process takes the retry after a dropped connection and charges again.
  assert.equal(cases['dropped connection']!.verdict, 'fail');
});

test('an error in one retry run is recorded as inconclusive and the check goes on', async (t) => {
  const { dir, file } = await scratch(t);
  const env = { STATE_FILE: file, COUNT_FILE: join(dir, 'count'), FAIL_AT: '4' };
  const path = join(dir, 'server.json');
  await writeFile(
    path,
    JSON.stringify({
      schemaVersion: 'server/1',
      id: 'payments',
      server: { command: ['node', servers.legacy], env: { STATE_FILE: file } },
      state: {
        reset: ['node', stateScript, 'reset'],
        // The fourth probe fails: the first probe of the lost-reply run's retry wait.
        probe: ['node', join(fixtures, 'counting-probe.mjs')],
        env,
      },
      retry: { tools: { charge: { arguments: chargeArgs } } },
    }),
  );
  const out = join(dir, 'report.json');
  const result = await runCli(['server', 'retry', path, '--out', out]);
  assert.equal(result.code, 3, result.out);
  const saved = JSON.parse(await (await import('node:fs/promises')).readFile(out, 'utf8')) as ServerReport;
  const cases = byCase(saved);
  assert.equal(cases['lost reply']!.verdict, 'inconclusive');
  assert.match(cases['lost reply']!.reason, /stopped with an error: State command failed: node .*connection to the test database was lost/);
  assert.equal(cases['dropped connection']!.verdict, 'pass', cases['dropped connection']!.reason);
});

const textServer = join(fixtures, 'text-server.mjs');
function textConfig(file: string, tools: Record<string, unknown>) {
  return parseServerConfig({
    schemaVersion: 'server/1',
    id: 'text',
    server: { command: [process.execPath, textServer], env: { STATE_FILE: file } },
    timeoutMs: 5000,
    state: {
      reset: [process.execPath, stateScript, 'reset'],
      probe: [process.execPath, stateScript, 'probe'],
      env: { STATE_FILE: file },
    },
    retry: { tools },
  });
}

test('a retry that only rewrote text is inconclusive, not a pass', async (t) => {
  // send_receipt writes only text, and sends the receipt again on the retry.
  // Array lengths and numbers show none of it, so there is nothing to pass on.
  const { dir, file } = await scratch(t);
  const report = await runRetryCheck(
    textConfig(file, { send_receipt: { arguments: { order: 'o1' } } }),
    { baseDir: dir },
  );
  assert.equal(report.cases.length, 2);
  for (const c of report.cases) {
    assert.equal(c.verdict, 'inconclusive', c.reason);
    assert.match(
      c.reason,
      /the retry changed text at \/emails, which the default comparison leaves out\. Add it to compare to check it, or to ignore if it changes on every call\./,
    );
  }
});

test('refusedIsDuplicate turns a refused retry that left one write into a pass', async (t) => {
  const { dir, file } = await scratch(t);
  const args = { arguments: { amount: 5, key: 'k1' } };
  const strict = await runRetryCheck(textConfig(file, { charge_once: args }), { baseDir: dir });
  for (const c of strict.cases) {
    assert.equal(c.verdict, 'inconclusive', c.reason);
    assert.match(c.reason, /refusedIsDuplicate/);
  }
  const report = await runRetryCheck(
    textConfig(file, { charge_once: { ...args, refusedIsDuplicate: true } }),
    { baseDir: dir },
  );
  for (const c of report.cases) {
    assert.equal(c.verdict, 'pass', c.reason);
    assert.match(c.reason, /The retry was refused \(result .*duplicate request.*\), which refusedIsDuplicate counts as the server's answer to a duplicate\./);
  }
});
