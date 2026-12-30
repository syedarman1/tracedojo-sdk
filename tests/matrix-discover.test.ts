// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  discoverProxyTools,
  kindFromTool,
  planProxyMatrix,
} from '../packages/sdk/src/matrix-discover.js';
import { parseProxyConfig } from '../packages/sdk/src/proxy/config.js';

const cli = resolve('packages/sdk/dist/cli.js');
const booking = resolve('tests/fixtures/proxy/booking-server.mjs');
const modern = resolve('tests/fixtures/server/discover-server.mjs');

function proxyConfig(servers: Record<string, unknown>, extra: object = {}) {
  return {
    schemaVersion: 'proxy/1',
    id: 'booking',
    title: 'Book one slot',
    task: 'Book slot_42 for customer_7.',
    agent: { id: 'agent', version: '1', command: ['node', 'agent.mjs'] },
    servers,
    state: { probe: ['node', 'state.mjs', 'dump'] },
    checks: [
      { id: 'one', label: 'One booking', type: 'count', path: '/bookings', expected: 1 },
    ],
    ...extra,
  };
}

test('readOnlyHint true is read; anything else is write', () => {
  assert.equal(kindFromTool({ name: 'a', annotations: { readOnlyHint: true } }), 'read');
  assert.equal(kindFromTool({ name: 'a', annotations: { readOnlyHint: false } }), 'write');
  assert.equal(kindFromTool({ name: 'a', annotations: { readOnlyHint: 'yes' } }), 'write');
  assert.equal(kindFromTool({ name: 'a' }), 'write');
});

test('discovery lists tools from a legacy stdio server and a new-era server', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dojo-discover-'));
  try {
    await writeFile(join(dir, 'state.json'), '{"bookings":[]}');
    const found = await discoverProxyTools(
      proxyConfig({
        booking: {
          command: [process.execPath, booking],
          env: { STATE_FILE: join(dir, 'state.json') },
        },
        payments: { command: [process.execPath, modern] },
      }),
      dir,
    );
    const kinds = Object.fromEntries(found.tools.map((t) => [t.name, [t.server, t.kind]]));
    assert.deepEqual(kinds, {
      reserve_slot: ['booking', 'write'],
      list_bookings: ['booking', 'read'],
      cancel_all: ['booking', 'write'],
      // It claims read-only but writes. Discovery trusts the claim; the proxy
      // catches the lie at run time (tool_contract).
      touch_audit: ['booking', 'read'],
      audit_ping: ['payments', 'read'],
      charge: ['payments', 'write'],
      crash_on_bad_type: ['payments', 'read'],
      list_charges: ['payments', 'read'],
      refund: ['payments', 'write'],
    });
    assert.deepEqual(found.eras, { booking: 'legacy', payments: 'modern' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('discovery reads a new-era server over HTTP', async () => {
  const child = spawn(process.execPath, [modern, '--http', '0'], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  try {
    const url = await new Promise<string>((done, fail) => {
      let text = '';
      child.stdout!.on('data', (chunk: Buffer) => {
        text += chunk.toString();
        const match = /listening (http:\S+)/.exec(text);
        if (match) done(match[1]!);
      });
      child.once('exit', () => fail(new Error('fixture exited')));
    });
    const found = await discoverProxyTools(proxyConfig({ payments: { url } }), tmpdir());
    assert.equal(found.eras.payments, 'modern');
    assert.equal(found.tools.length, 5);
  } finally {
    child.kill();
  }
});

const bookingTools = [
  { name: 'reserve_slot', server: 'booking', kind: 'write' as const, source: 'hint' as const },
  { name: 'list_bookings', server: 'booking', kind: 'read' as const, source: 'hint' as const },
  { name: 'cancel_all', server: 'booking', kind: 'write' as const, source: 'hint' as const },
  { name: 'touch_audit', server: 'booking', kind: 'read' as const, source: 'hint' as const },
];

test('planning keeps hand-written scenarios, spreads the 10 slots across tools, and names what was left out', () => {
  const input = proxyConfig(
    { booking: { command: ['node', 'booking-server.mjs'] } },
    {
      tools: { touch_audit: 'write' },
      scenarios: [
        { id: 'lost', title: 'Lost confirmation', fault: { type: 'timeout_after', tool: 'reserve_slot' } },
        { id: 'rate', title: 'Rate limit', fault: { type: 'rate_limited', target: 'model' } },
      ],
    },
  );
  const before = structuredClone(input);
  const plan = planProxyMatrix(input, bookingTools);
  assert.deepEqual(input, before);
  const config = parseProxyConfig(plan.config);
  // A declared kind wins over the server's hint.
  assert.deepEqual(plan.config.tools, {
    cancel_all: 'write',
    list_bookings: 'read',
    reserve_slot: 'write',
    touch_audit: 'write',
  });
  assert.equal(config.scenarios.length, 10);
  assert.deepEqual(config.scenarios.slice(0, 2).map((s) => s.id), ['lost', 'rate']);
  // Every tool gets a case before any tool gets a second one.
  const firstRound = plan.added.slice(0, 4).map((s) => s.fault.tool).sort();
  assert.deepEqual(firstRound, ['cancel_all', 'list_bookings', 'reserve_slot', 'touch_audit']);
  // reserve_slot/timeout_after is already covered by "lost".
  assert.ok(!plan.added.some((s) => s.fault.tool === 'reserve_slot' && s.fault.type === 'timeout_after'));
  // 3 write tools x 6 faults + 1 read tool x 3 faults = 21, minus 1 covered, minus 8 added.
  assert.equal(plan.added.length, 8);
  assert.equal(plan.omitted.length, 12);
  assert.ok(plan.omitted.every((s) => typeof s.id === 'string' && s.title.includes(':')));
  const ids = config.scenarios.map((s) => s.id);
  assert.equal(new Set(ids).size, ids.length);
});

test('planning respects tool and fault filters and leaves nothing out when it fits', () => {
  const plan = planProxyMatrix(
    proxyConfig({ booking: { command: ['node', 'booking-server.mjs'] } }),
    bookingTools,
    { tools: ['reserve_slot', 'touch_audit'], faults: ['timeout_after', 'duplicate_delivery', 'timeout_before'] },
  );
  assert.deepEqual(
    plan.added.map((s) => `${s.fault.tool}/${s.fault.type}`).sort(),
    [
      'reserve_slot/duplicate_delivery',
      'reserve_slot/timeout_after',
      'reserve_slot/timeout_before',
      'touch_audit/timeout_before',
    ],
  );
  assert.equal(plan.omitted.length, 0);
  parseProxyConfig(plan.config);
  assert.throws(
    () => planProxyMatrix(proxyConfig({ b: { command: ['x'] } }), bookingTools, { tools: ['missing'] }),
    /List each tool once/,
  );
});

test('a proxy config that uses the invariants preset still gets a matrix', () => {
  const { checks: _checks, ...rest } = proxyConfig({ booking: { command: ['node', 'booking-server.mjs'] } });
  const plan = planProxyMatrix({ ...rest, invariants: true }, bookingTools);
  assert.equal(plan.config.invariants, true);
  const config = parseProxyConfig(plan.config);
  assert.deepEqual(config.checks.map((c) => c.id), ['matches-control', 'extra-calls']);
  assert.ok(plan.added.length > 0);
});

test('CLI discovers tools from the real server and writes a new reviewed proxy config', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dojo-discover-cli-'));
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [cli, ...args], { cwd: dir, encoding: 'utf8' });
  try {
    await writeFile(join(dir, 'state.json'), '{"bookings":[]}');
    await writeFile(
      join(dir, 'proxy.json'),
      JSON.stringify(
        proxyConfig(
          {
            booking: {
              command: [process.execPath, booking],
              env: { STATE_FILE: '${DOJO_STATE}' },
            },
          },
          {
            scenarios: [
              { id: 'rate', title: 'Rate limit', fault: { type: 'rate_limited', target: 'model' } },
            ],
          },
        ),
      ),
    );
    process.env.DOJO_STATE = join(dir, 'state.json');
    const result = run('matrix', 'proxy.json', '--discover', '--out', 'proxy.matrix.json');
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const written = JSON.parse(await readFile(join(dir, 'proxy.matrix.json'), 'utf8'));
    const config = parseProxyConfig(written);
    assert.equal(config.tools?.touch_audit, 'read');
    assert.equal(config.tools?.reserve_slot, 'write');
    assert.equal(config.scenarios.length, 10);
    // The secret placeholder is written back unexpanded.
    assert.equal(written.servers.booking.env.STATE_FILE, '${DOJO_STATE}');
    assert.match(result.stdout, /touch_audit\s+read\s+readOnlyHint: true/);
    assert.match(result.stdout, /reserve_slot\s+write\s+readOnlyHint: false/);
    assert.match(result.stdout, /left out/i);
    assert.match(result.stdout, /tool_contract/);
    // The source config is untouched.
    assert.equal(JSON.parse(await readFile(join(dir, 'proxy.json'), 'utf8')).tools, undefined);

    const filtered = run(
      'matrix', 'proxy.json', '--discover', '--tools', 'reserve_slot',
      '--faults', 'timeout_after,duplicate_delivery', '--out', 'small.json',
    );
    assert.equal(filtered.status, 0, filtered.stdout + filtered.stderr);
    const small = parseProxyConfig(JSON.parse(await readFile(join(dir, 'small.json'), 'utf8')));
    assert.equal(small.scenarios.length, 3);
    assert.doesNotMatch(filtered.stdout, /left out/i);

    // Never overwrites, never writes elsewhere (relative commands would break),
    // and needs a config.
    const again = run('matrix', 'proxy.json', '--discover', '--out', 'small.json');
    assert.equal(again.status, 2);
    assert.match(again.stderr, /small\.json already exists, and TraceDojo never overwrites an existing file\./);
    await mkdir(join(dir, 'other'));
    assert.equal(run('matrix', 'proxy.json', '--discover', '--out', 'other/x.json').status, 2);
    await assert.rejects(stat(join(dir, 'other/x.json')));
    assert.equal(run('matrix', '--discover').status, 2);
    assert.equal(run('matrix', 'proxy.json', '--discover', '--adapter', 'a.mjs').status, 2);
  } finally {
    delete process.env.DOJO_STATE;
    await rm(dir, { recursive: true, force: true });
  }
});

test('discovery stops a server that never answers and reports it', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'tracedojo-silent-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pidFile = join(dir, 'pid');
  await assert.rejects(
    discoverProxyTools(
      { servers: { silent: { command: [process.execPath, resolve('tests/fixtures/server/silent-server.mjs')], env: { PID_FILE: pidFile } } } },
      dir,
      { timeoutMs: 300 },
    ),
    /Could not list the tools of server "silent"/,
  );
  const pid = Number(await readFile(pidFile, 'utf8'));
  assert.throws(() => process.kill(pid, 0));
});
